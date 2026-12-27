import assert from 'node:assert/strict';
import dgram from 'node:dgram';
import { setTimeout as delay } from 'node:timers/promises';
import { after, before, describe, test } from 'node:test';
import {
  ClientState,
  CrossplayPolicy,
  DedicatedGameServer,
  DirectoryService,
  ErrorCode,
  IdentityService,
  InputSynchronizer,
  LanBrowser,
  LanHost,
  LossAlert,
  MatchmakingBackend,
  MultiplayerClient,
  NatType,
  NetworkProber,
  QosService,
  RelayService,
  SyncMode,
  TerminationReason,
  Topology,
  VerificationStatus,
  VoipTopology,
  bindUdpPortWithRetry,
} from '../src/index.mjs';
import { createTestCertificates } from './helpers/certs.mjs';
import { MockUpnpGateway } from './helpers/mock-upnp.mjs';

let certs;
let directory;
let identity;
let qos;
let relay;
let dedicated;
let backend;
let upnp;

let dirAddr;
let qosAddr;
let backendAddr;
let upnpAddr;

function makeClient(overrides = {}) {
  return new MultiplayerClient({
    directoryConfig: { host: '127.0.0.1', port: dirAddr.port, servername: 'localhost' },
    qosBaseUrl: `https://localhost:${qosAddr.port}`,
    ca: certs.ca,
    tlsServername: 'localhost',
    ssdpAddress: upnpAddr.ssdpAddress,
    ssdpPort: upnpAddr.ssdpPort,
    disableUpnp: true,
    directConnectTimeoutMs: 250,
    relayConnectTimeoutMs: 250,
    ...overrides,
  });
}

function waitForEvent(emitter, eventName, timeoutMs = 2000) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`Timed out waiting for event: ${eventName}`)), timeoutMs);
    emitter.once(eventName, (payload) => {
      clearTimeout(timer);
      resolve(payload);
    });
  });
}

before(async () => {
  certs = createTestCertificates();
  identity = new IdentityService({ defaultTokenTtlMs: 60_000 });
  identity.registerAccount({ account_id: 'alice', persona_id: 'p_alice', display_name: 'Alice', platform_id: 'pc', credential: 'pw1', crossplay_opt_in: 'enabled' });
  identity.registerAccount({ account_id: 'bob', persona_id: 'p_bob', display_name: 'Bob', platform_id: 'pc', credential: 'pw2', crossplay_opt_in: 'enabled' });
  identity.registerAccount({ account_id: 'carol', persona_id: 'p_carol', display_name: 'Carol', platform_id: 'console', credential: 'pw3', crossplay_opt_in: 'enabled' });
  identity.registerAccount({ account_id: 'dave', persona_id: 'p_dave', display_name: 'Dave', platform_id: 'pc', credential: 'pw4', crossplay_opt_in: 'disabled' });

  relay = new RelayService();
  await relay.start();

  dedicated = new DedicatedGameServer({ tickRateHz: 60 });
  await dedicated.start();

  backend = new MatchmakingBackend({
    tlsOptions: certs.valid,
    identityService: identity,
    dedicatedServer: dedicated,
    relayService: relay,
  });
  backendAddr = await backend.start();

  directory = new DirectoryService({ tlsOptions: certs.valid });
  directory.registerEnvironment('production', { host: '127.0.0.1', port: backendAddr.port, instance_type: 'production' });
  directory.registerEnvironment('staging', { host: '127.0.0.1', port: backendAddr.port, instance_type: 'staging' });
  dirAddr = await directory.start();

  qos = new QosService({
    tlsOptions: certs.valid,
    defaultNatType: NatType.OPEN,
    pingSites: [
      { alias: 'eu-west', region: 'EU', simulated_latency_ms: 20, packet_loss_pct: 0 },
      { alias: 'ap-east', region: 'AP', simulated_latency_ms: 120, packet_loss_pct: 1 },
    ],
  });
  qosAddr = await qos.start();

  upnp = new MockUpnpGateway({ externalIp: '203.0.113.42' });
  upnpAddr = await upnp.start();
});

after(async () => {
  await upnp.stop();
  await qos.stop();
  await directory.stop();
  await backend.stop();
  await dedicated.stop();
  await relay.stop();
  certs.cleanup();
});

describe('Spec Verification Suite (TC-01 to TC-33)', () => {
  test('TC-01: Boot / Offline enters Offline immediately with no network calls', async () => {
    const client = makeClient({ offline: true, directoryConfig: null });
    const res = await client.connectOnline({ account_id: 'alice', credential: 'pw1' });
    assert.equal(res.state, ClientState.OFFLINE);
    assert.equal(client.state, ClientState.OFFLINE);
    assert.equal(client.rpc, null);
    assert.equal(client.transport.socket, null);
    await client.close();
  });

  test('TC-02: Directory / TLS resolves backend with valid certificate', async () => {
    const client = makeClient({ environment: 'staging', expectedCertSubject: 'localhost' });
    const res = await client.connectOnline({ account_id: 'alice', credential: 'pw1' });
    assert.equal(res.state, ClientState.READY);
    assert.equal(res.directory.backend_port, backendAddr.port);
    assert.equal(res.directory.verified_cn, 'localhost');
    assert.ok(client.stateHistory.includes(ClientState.RESOLVING_DIRECTORY));
    assert.ok(client.stateHistory.includes(ClientState.AUTHENTICATING));
    await client.close();
  });

  test('TC-03: TLS Security rejects mismatched certificate with no plaintext fallback', async () => {
    const badDir = new DirectoryService({ tlsOptions: certs.mismatched });
    badDir.registerEnvironment('production', { host: '127.0.0.1', port: backendAddr.port });
    const badAddr = await badDir.start();
    const client = makeClient({
      directoryConfig: { host: '127.0.0.1', port: badAddr.port, servername: 'localhost' },
    });
    try {
      await assert.rejects(
        () => client.connectOnline({ account_id: 'alice', credential: 'pw1' }),
        (err) => err.code === ErrorCode.TLS_VALIDATION_FAILED,
      );
      assert.equal(client.state, ClientState.ERROR);
      assert.equal(client.rpc, null);
    } finally {
      await client.close();
      await badDir.stop();
    }
  });

  test('TC-04: Auth & Token Refresh transparently refreshes expired access token', async () => {
    const client = makeClient();
    await client.connectOnline({ account_id: 'alice', credential: 'pw1', token_ttl_ms: 40 });
    const oldToken = client.identity.access_token;
    let refreshedEvent = false;
    client.once('token_refreshed', () => { refreshedEvent = true; });
    await delay(70);
    const users = await client._rpcAuthed('social.lookupUsers', { query: 'bob' });
    assert.equal(refreshedEvent, true);
    assert.notEqual(client.identity.access_token, oldToken);
    assert.equal(users.length, 1);
    assert.equal(users[0].account_id, 'bob');
    await client.close();
  });

  test('TC-05: UPnP Mapping discovers gateway and maps game port', async () => {
    upnp.ssdpQueriesReceived = 0;
    upnp.mappings = [];
    const client = makeClient({ disableUpnp: false });
    const res = await client.connectOnline({ account_id: 'alice', credential: 'pw1' });
    assert.ok(upnp.ssdpQueriesReceived >= 1);
    assert.equal(res.networkProfile.upnp_status.status, 'mapped');
    assert.equal(res.networkProfile.upnp_status.external_ip, '203.0.113.42');
    assert.equal(res.networkProfile.upnp_status.external_port, res.boundPort);
    assert.equal(upnp.mappings.at(-1).internal_port, res.boundPort);
    await client.close();
  });

  test('TC-06: UPnP Opt-Out sends zero SSDP discovery packets', async () => {
    upnp.ssdpQueriesReceived = 0;
    const client = makeClient({ disableUpnp: true });
    const res = await client.connectOnline({ account_id: 'alice', credential: 'pw1' });
    assert.equal(upnp.ssdpQueriesReceived, 0);
    assert.equal(res.networkProfile.upnp_status.status, 'disabled');
    assert.equal(res.networkProfile.upnp_status.packets_sent, 0);
    await client.close();
  });

  test('TC-07: Port Conflict auto-increments to next available UDP port', async () => {
    const blocker = dgram.createSocket('udp4');
    await new Promise((resolve) => blocker.bind(0, '127.0.0.1', resolve));
    const occupiedPort = blocker.address().port;
    try {
      const bound = await bindUdpPortWithRetry({
        preferredPort: occupiedPort,
        autoIncrement: true,
        maxRetries: 5,
      });
      assert.ok(bound.boundPort > occupiedPort);
      assert.ok(bound.attempts >= 2);
      await new Promise((resolve) => bound.socket.close(() => resolve()));
    } finally {
      await new Promise((resolve) => blocker.close(() => resolve()));
    }
  });

  test('TC-08: Ping-Site Selection picks lowest latency and restores after temporary override', async () => {
    const prober = new NetworkProber({
      qosBaseUrl: `https://localhost:${qosAddr.port}`,
      ca: certs.ca,
      servername: 'localhost',
      disableUpnp: true,
    });
    const profile = await prober.probe({ localPort: 0, force: true });
    assert.equal(profile.selected_ping_site, 'eu-west');
    assert.equal(profile.selection_method, 'lowest_latency');

    prober.applyPingSiteOverride('ap-east');
    assert.equal(prober.profile.selected_ping_site, 'ap-east');
    assert.equal(prober.profile.selection_method, 'override');

    prober.restorePingSiteLatencies();
    assert.equal(prober.profile.selected_ping_site, 'eu-west');
    assert.equal(prober.profile.selection_method, 'lowest_latency');
  });

  test('TC-09: QoS Failure Tolerance emits telemetry and degrades without crashing', async () => {
    const client = makeClient({ qosBaseUrl: 'https://127.0.0.1:1', telemetryOptIn: true });
    const res = await client.connectOnline({ account_id: 'alice', credential: 'pw1' });
    assert.equal(res.state, ClientState.READY);
    assert.equal(res.networkProfile.degraded, true);
    assert.equal(res.networkProfile.nat_type, NatType.UNKNOWN);
    assert.ok(client.telemetryQueue.some((e) => e.type === 'qos_error'));
    const uploaded = await client.flushTelemetry();
    assert.ok(uploaded.accepted >= 1);
    await client.close();
  });

  test('TC-10: Matchmaking Happy Path pairs two clients with shared session and roster', async () => {
    const a = makeClient();
    const b = makeClient();
    await a.connectOnline({ account_id: 'alice', credential: 'pw1' });
    await b.connectOnline({ account_id: 'bob', credential: 'pw2' });

    const assignedA = waitForEvent(a, 'session_assigned');
    const assignedB = waitForEvent(b, 'session_assigned');

    await a.startMatchmaking({ mode_id: 'h2h', topology: Topology.PEER_TO_PEER_FULL_MESH });
    await b.startMatchmaking({ mode_id: 'h2h', topology: Topology.PEER_TO_PEER_FULL_MESH });

    const [sessA, sessB] = await Promise.all([assignedA, assignedB]);
    assert.equal(sessA.session_id, sessB.session_id);
    assert.equal(sessA.reporting_id, sessB.reporting_id);
    assert.equal(sessA.players.length, 2);
    assert.deepEqual(sessA.players.map((p) => p.team_id).sort(), [0, 1]);

    await a.finishMatch({ player_reports: [] });
    await b.close();
    await a.close();
  });

  test('TC-11: Matchmaking Cancel Race cleans up late session setup notification', async () => {
    const a = makeClient();
    const b = makeClient();
    await a.connectOnline({ account_id: 'alice', credential: 'pw1' });
    await b.connectOnline({ account_id: 'bob', credential: 'pw2' });

    const cleanedPromise = waitForEvent(a, 'late_setup_cleaned');
    await a.startMatchmaking({ mode_id: 'race_test' }, { delaySetupMs: 80 });
    await b.startMatchmaking({ mode_id: 'race_test' }, { delaySetupMs: 80 });
    await a.cancelMatchmaking();

    const cleanedSessionId = await cleanedPromise;
    assert.ok(cleanedSessionId);
    assert.equal(a.state, ClientState.READY);
    assert.equal(a.currentSession, null);
    const sess = backend.sessions.get(cleanedSessionId);
    assert.ok(!sess || !sess.players.some((p) => p.player_id === 'alice'));

    await a.close();
    await b.close();
  });

  test('TC-12: Cross-Play Enforcement rejects incompatible platform join', async () => {
    const dave = makeClient({ platform: 'pc' });
    const carol = makeClient({ platform: 'console' });
    await dave.connectOnline({ account_id: 'dave', credential: 'pw4' });
    await carol.connectOnline({ account_id: 'carol', credential: 'pw3' });

    const session = await dave.createSession({ mode_id: 'friendly', topology: Topology.PEER_TO_PEER_FULL_MESH });
    await assert.rejects(
      () => carol.joinSession(session.session_id, { crossplay_policy: CrossplayPolicy.ALLOW_CROSS }),
      (err) => err.code === ErrorCode.CROSSPLAY_MISMATCH,
    );

    await dave.finishMatch();
    await dave.close();
    await carol.close();
  });

  test('TC-13: Dedicated Server Match exchanges inputs via server with tick rate metadata', async () => {
    const a = makeClient();
    const b = makeClient();
    await a.connectOnline({ account_id: 'alice', credential: 'pw1' });
    await b.connectOnline({ account_id: 'bob', credential: 'pw2' });

    const sessA = waitForEvent(a, 'session_assigned');
    const sessB = waitForEvent(b, 'session_assigned');
    await a.startMatchmaking({ mode_id: 'dedi', topology: Topology.DEDICATED_SERVER });
    await b.startMatchmaking({ mode_id: 'dedi', topology: Topology.DEDICATED_SERVER });
    await Promise.all([sessA, sessB]);

    await Promise.all([a.connectToCurrentSession(), b.connectToCurrentSession()]);
    const gotInput = waitForEvent(b.transport, 'message');
    a.sendInput('move:right');
    const pkt = await gotInput;
    assert.equal(pkt.input_payload_bytes, 'move:right');
    assert.equal(pkt.relayed_by, 'dedicated_server');
    assert.equal(pkt.server_tick_rate_hz, 60);

    await a.finishMatch();
    await b.close();
    await a.close();
  });

  test('TC-14: Direct P2P Match connects peers directly without relay traffic', async () => {
    const relayBefore = relay.relayedPackets;
    const a = makeClient();
    const b = makeClient();
    await a.connectOnline({ account_id: 'alice', credential: 'pw1' });
    await b.connectOnline({ account_id: 'bob', credential: 'pw2' });

    const sessA = waitForEvent(a, 'session_assigned');
    const sessB = waitForEvent(b, 'session_assigned');
    await a.startMatchmaking({ mode_id: 'p2p_direct', topology: Topology.PEER_TO_PEER_FULL_MESH, enable_tunnel: true });
    await b.startMatchmaking({ mode_id: 'p2p_direct', topology: Topology.PEER_TO_PEER_FULL_MESH, enable_tunnel: true });
    await Promise.all([sessA, sessB]);

    const [connA, connB] = await Promise.all([a.connectToCurrentSession(), b.connectToCurrentSession()]);
    assert.equal(connA.usingRelay, false);
    assert.equal(connB.usingRelay, false);

    const gotInput = waitForEvent(b.transport, 'message');
    a.sendInput('shoot:power');
    const pkt = await gotInput;
    assert.equal(pkt.input_payload_bytes, 'shoot:power');
    assert.equal(relay.relayedPackets, relayBefore);

    await a.finishMatch();
    await b.close();
    await a.close();
  });

  test('TC-15: Relay Failover transparently routes symmetric NAT peers through Relay Service', async () => {
    const relayBefore = relay.relayedPackets;
    const a = makeClient({ simulateSymmetricNat: true });
    const b = makeClient({ simulateSymmetricNat: true });
    await a.connectOnline({ account_id: 'alice', credential: 'pw1' });
    await b.connectOnline({ account_id: 'bob', credential: 'pw2' });

    const sessA = waitForEvent(a, 'session_assigned');
    const sessB = waitForEvent(b, 'session_assigned');
    await a.startMatchmaking({ mode_id: 'p2p_relay', topology: Topology.PEER_TO_PEER_FULL_MESH, allow_relay: true });
    await b.startMatchmaking({ mode_id: 'p2p_relay', topology: Topology.PEER_TO_PEER_FULL_MESH, allow_relay: true });
    await Promise.all([sessA, sessB]);

    const [connA, connB] = await Promise.all([a.connectToCurrentSession(), b.connectToCurrentSession()]);
    assert.equal(connA.usingRelay, true);
    assert.equal(connB.usingRelay, true);
    assert.ok(a.stateHistory.includes(ClientState.RELAY_FALLBACK));

    const gotInput = waitForEvent(b.transport, 'message');
    a.sendInput('pass:through');
    const pkt = await gotInput;
    assert.equal(pkt.input_payload_bytes, 'pass:through');
    assert.ok(relay.relayedPackets > relayBefore);

    await a.finishMatch();
    await b.close();
    await a.close();
  });

  test('TC-16: All Paths Failed cleans up sockets, leaves session, returns to Ready', async () => {
    const a = makeClient({ simulateSymmetricNat: true });
    const b = makeClient({ simulateSymmetricNat: true });
    await a.connectOnline({ account_id: 'alice', credential: 'pw1' });
    await b.connectOnline({ account_id: 'bob', credential: 'pw2' });

    const sessA = waitForEvent(a, 'session_assigned');
    const sessB = waitForEvent(b, 'session_assigned');
    await a.startMatchmaking({ mode_id: 'p2p_norly', topology: Topology.PEER_TO_PEER_FULL_MESH, allow_relay: false });
    await b.startMatchmaking({ mode_id: 'p2p_norly', topology: Topology.PEER_TO_PEER_FULL_MESH, allow_relay: false });
    const [session] = await Promise.all([sessA, sessB]);

    await assert.rejects(
      () => a.connectToCurrentSession(),
      (err) => err.code === ErrorCode.CONNECTION_FAILED,
    );
    assert.equal(a.state, ClientState.READY);
    assert.equal(a.currentSession, null);
    assert.equal(a.transport.socket, null);
    assert.ok(!backend.sessions.get(session.session_id)?.players.some((p) => p.player_id === 'alice'));

    await a.close();
    await b.close();
  });

  test('TC-17: Packet Loss & Smoothing triggers high then critical loss alerts', () => {
    const sync = new InputSynchronizer({
      sessionId: 's_loss',
      connGroupId: 'cg_a',
      highPacketLossRatio: 0.04,
      criticalPacketLossRatio: 0.12,
      redundantFramesCount: 2,
    });
    const alerts = [];
    sync.on('loss_alert', (evt) => alerts.push(evt.alert));

    // Receive 19 valid frames
    for (let i = 0; i < 19; i++) {
      sync.receivePacket({
        type: 'input.frame',
        sender_conn_group_id: 'cg_b',
        frame_number: i,
        input_payload_bytes: `f${i}`,
        redundant_frames: [],
      });
    }
    // 1/20 = 5% -> HIGH
    sync.recordSimulatedLoss(1);
    assert.equal(sync.getQualitySnapshot().local_loss_alert, LossAlert.HIGH);

    // 3/22 = 13.6% -> CRITICAL
    sync.recordSimulatedLoss(2);
    assert.equal(sync.getQualitySnapshot().local_loss_alert, LossAlert.CRITICAL);
    assert.deepEqual(alerts, [LossAlert.HIGH, LossAlert.CRITICAL]);
  });

  test('TC-18: Input Queue Overflow throws and emits overflow without corrupting state', () => {
    const sync = new InputSynchronizer({
      sessionId: 's_ovf',
      connGroupId: 'cg_a',
      maxQueueSize: 3,
    });
    sync.queueLocalInput('a');
    sync.queueLocalInput('b');
    sync.queueLocalInput('c');

    let emitted = false;
    sync.once('overflow', () => { emitted = true; });
    assert.throws(
      () => sync.queueLocalInput('d'),
      (err) => err.code === ErrorCode.INPUT_QUEUE_OVERFLOW,
    );
    assert.equal(emitted, true);
    assert.equal(sync.outboundQueue.length, 3);
  });

  test('TC-19: Desync Detection uploads desync record and ends match with desync reason', async () => {
    const a = makeClient({ checksumIntervalFrames: 1, inputDelayFrames: 0 });
    const b = makeClient({ checksumIntervalFrames: 1, inputDelayFrames: 0 });
    await a.connectOnline({ account_id: 'alice', credential: 'pw1' });
    await b.connectOnline({ account_id: 'bob', credential: 'pw2' });

    const sessA = waitForEvent(a, 'session_assigned');
    const sessB = waitForEvent(b, 'session_assigned');
    await a.startMatchmaking({ mode_id: 'desync_mode', topology: Topology.PEER_TO_PEER_FULL_MESH });
    await b.startMatchmaking({ mode_id: 'desync_mode', topology: Topology.PEER_TO_PEER_FULL_MESH });
    await Promise.all([sessA, sessB]);
    await Promise.all([a.connectToCurrentSession(), b.connectToCurrentSession()]);

    const desyncPromise = waitForEvent(b, 'desync');
    b.sendInput('ok', { checksumFn: () => 'hash_valid' });
    a.sendInput('bad', { checksumFn: () => 'hash_diverged' });

    const record = await desyncPromise;
    assert.ok(record.desync_id);
    assert.equal(record.local_checksum, 'hash_valid');
    assert.equal(record.remote_checksum, 'hash_diverged');
    await delay(50);
    assert.ok(backend.desyncRecords.some((r) => r.desync_id === record.desync_id));
    assert.equal(b.state, ClientState.READY);

    await a.close();
    await b.close();
  });

  test('TC-20: Host Migration elects replacement host when peer host drops', async () => {
    const a = makeClient();
    const b = makeClient();
    const c = makeClient({ platform: 'console' });
    await a.connectOnline({ account_id: 'alice', credential: 'pw1' });
    await b.connectOnline({ account_id: 'bob', credential: 'pw2' });
    await c.connectOnline({ account_id: 'carol', credential: 'pw3' });

    const session = await a.createSession({ mode_id: 'coop', topology: Topology.PEER_HOSTED, max_players: 4 });
    await b.joinSession(session.session_id);
    await c.joinSession(session.session_id);

    const migB = waitForEvent(b, 'host_migration');
    const migC = waitForEvent(c, 'host_migration');
    const dropRes = await a.rpc.request('session.hostDropped', { session_id: session.session_id, allow_migration: true });
    assert.equal(dropRes.migrated, true);
    assert.equal(dropRes.new_host_id, 'bob');

    const [evtB, evtC] = await Promise.all([migB, migC]);
    assert.equal(evtB.new_host_id, 'bob');
    assert.equal(evtC.new_host_id, 'bob');

    await b.finishMatch();
    await a.close();
    await b.close();
    await c.close();
  });

  test('TC-21: Voice Isolation keeps match transport active on headset disconnect / voice fault', async () => {
    const a = makeClient();
    const b = makeClient();
    await a.connectOnline({ account_id: 'alice', credential: 'pw1' });
    await b.connectOnline({ account_id: 'bob', credential: 'pw2' });

    const sessA = waitForEvent(a, 'session_assigned');
    const sessB = waitForEvent(b, 'session_assigned');
    await a.startMatchmaking({ mode_id: 'voip_test', topology: Topology.PEER_TO_PEER_FULL_MESH, voip_topology: VoipTopology.PEER_TO_PEER });
    await b.startMatchmaking({ mode_id: 'voip_test', topology: Topology.PEER_TO_PEER_FULL_MESH, voip_topology: VoipTopology.PEER_TO_PEER });
    await Promise.all([sessA, sessB]);
    await Promise.all([a.connectToCurrentSession(), b.connectToCurrentSession()]);

    a.voice.setHeadsetConnected(false);
    a.voice.handleFault('audio_device_lost');
    assert.equal(a.voice.getState().degraded, true);
    assert.equal(a.voice.getState().voip_topology, VoipTopology.DISABLED);
    assert.equal(a.state, ClientState.IN_MATCH);

    const gotInput = waitForEvent(b.transport, 'message');
    a.sendInput('still_playing');
    assert.equal((await gotInput).input_payload_bytes, 'still_playing');

    await a.finishMatch();
    await b.close();
    await a.close();
  });

  test('TC-22: Post-Match Idempotency deduplicates repeated reporting_id submissions', async () => {
    const a = makeClient();
    await a.connectOnline({ account_id: 'alice', credential: 'pw1' });
    const session = await a.createSession({ mode_id: 'ranked_idemp', topology: Topology.DISABLED });

    const report = {
      reporting_id: session.reporting_id,
      mode_schema_type: 'ranked_idemp',
      termination_reason: TerminationReason.COMPLETED,
      match_duration_s: 90,
      player_reports: [{ player_id: 'alice', team_id: 0, score: 3, stats: {} }],
    };
    const first = await a._rpcAuthed('report.submit', { report });
    const second = await a._rpcAuthed('report.submit', { report });
    assert.equal(first.status, 'accepted');
    assert.equal(second.status, 'duplicate_ignored');

    const board = await a._rpcAuthed('social.getLeaderboard', { mode_id: 'ranked_idemp' });
    const aliceEntry = board.find((e) => e.player_id === 'alice');
    assert.equal(aliceEntry.score, 3);

    await a.finishMatch();
    await a.close();
  });

  test('TC-23: LAN Discovery finds host via beacon and allows direct join', async () => {
    const browser = new LanBrowser({ host: '127.0.0.1', listenPort: 0, beaconIntervalMs: 60, expiryMultiplier: 3 });
    const bAddr = await browser.start();

    const host = new LanHost({
      sessionId: 'lan_sess_1',
      hostName: 'LivingRoomHost',
      buildHash: 'build_abc123',
      gamePort: 0,
      discoveryTargetHost: '127.0.0.1',
      discoveryPort: bAddr.port,
      beaconIntervalMs: 60,
    });
    const hAddr = await host.start();

    try {
      const found = await waitForEvent(browser, 'lobby_found', 1000);
      assert.equal(found.session_id, 'lan_sess_1');
      assert.equal(found.host_name, 'LivingRoomHost');
      const joinRes = await browser.joinDirect({
        host: found.host_ip,
        port: hAddr.game_port,
        buildHash: 'build_abc123',
      });
      assert.equal(joinRes.type, 'lan.join_accepted');
      assert.equal(joinRes.session_id, 'lan_sess_1');
    } finally {
      await host.stop();
      await browser.stop();
    }
  });

  test('TC-24: LAN Version Check rejects mismatched build_hash on join', async () => {
    const browser = new LanBrowser({ host: '127.0.0.1', listenPort: 0, beaconIntervalMs: 60 });
    const bAddr = await browser.start();
    const host = new LanHost({
      sessionId: 'lan_sess_ver',
      hostName: 'HostV2',
      buildHash: 'build_v2',
      gamePort: 0,
      discoveryPort: bAddr.port,
      beaconIntervalMs: 60,
    });
    const hAddr = await host.start();

    try {
      await assert.rejects(
        () => browser.joinDirect({ host: '127.0.0.1', port: hAddr.game_port, buildHash: 'build_v1' }),
        (err) => err.code === ErrorCode.LAN_VERSION_MISMATCH,
      );
    } finally {
      await host.stop();
      await browser.stop();
    }
  });

  test('TC-25: LAN Host Exit expires lobby entry after missed beacons', async () => {
    const browser = new LanBrowser({ host: '127.0.0.1', listenPort: 0, beaconIntervalMs: 50, expiryMultiplier: 3 });
    const bAddr = await browser.start();
    const host = new LanHost({
      sessionId: 'lan_sess_exp',
      hostName: 'TempHost',
      buildHash: 'build_v1',
      gamePort: 0,
      discoveryPort: bAddr.port,
      beaconIntervalMs: 50,
    });
    await host.start();

    try {
      await waitForEvent(browser, 'lobby_found', 1000);
      assert.equal(browser.listLobbies().length, 1);

      const expiredPromise = waitForEvent(browser, 'lobby_expired', 1000);
      await host.stop();
      const expired = await expiredPromise;
      assert.equal(expired.session_id, 'lan_sess_exp');
      assert.equal(browser.listLobbies().length, 0);
    } finally {
      await browser.stop();
    }
  });

  test('TC-26: Sunset / Outage LAN Fallback exposes one-click offline and LAN options', async () => {
    const sunsetDir = new DirectoryService({ tlsOptions: certs.valid });
    sunsetDir.registerEnvironment('production', {
      host: '127.0.0.1',
      port: backendAddr.port,
      sunset_notices: [{ message: 'online service retiring soon' }],
    });
    const sunsetAddr = await sunsetDir.start();
    const client = makeClient({
      directoryConfig: { host: '127.0.0.1', port: sunsetAddr.port, servername: 'localhost' },
    });
    try {
      await client.connectOnline({ account_id: 'alice', credential: 'pw1' });
      const opts = client.getFallbackOptions();
      assert.equal(opts.offline, true);
      assert.equal(opts.lan, true);
      assert.equal(opts.reason, 'sunset');
      assert.equal(opts.notices.length, 1);
    } finally {
      await client.close();
      await sunsetDir.stop();
    }
  });

  test('TC-27: Hybrid Rollback Sync predicts, rolls back within window, and reconciles', () => {
    const sync = new InputSynchronizer({
      sessionId: 's_rb',
      connGroupId: 'cg_a',
      syncMode: SyncMode.ROLLBACK_ASSISTED,
      maxRollbackFrames: 6,
      inputDelayFrames: 0,
    });
    const rollbacks = [];
    sync.on('rollback', (evt) => rollbacks.push(evt));

    sync.saveSnapshot(0, { x: 0 }, 'h0');
    sync.queueLocalInput('right');
    sync.queueLocalInput('right');
    sync.queueLocalInput('right');
    sync.predictRemoteInput('cg_b', 1); // predicts 'idle'

    const res = sync.receivePacket({
      type: 'input.frame',
      sender_conn_group_id: 'cg_b',
      frame_number: 1,
      input_payload_bytes: 'left',
      redundant_frames: [],
    });
    assert.ok(res.rollback);
    assert.equal(rollbacks.length, 1);
    assert.equal(rollbacks[0].to_frame, 1);
    assert.ok(rollbacks[0].depth <= 6);
    assert.equal(rollbacks[0].clamped, false);

    const recon = sync.reconcileRollback({
      toFrame: 1,
      applyInput: (st, _f, input) => ({ x: st.x + (input === 'right' ? 1 : 0) }),
      computeChecksum: (st) => `x_${st.x}`,
    });
    assert.ok(recon);
    assert.equal(recon.checksum, 'x_1');
  });

  test('TC-28: Adaptive Jitter Delay adjusts smoothly at safe frame boundaries', () => {
    const sync = new InputSynchronizer({
      sessionId: 's_jit',
      connGroupId: 'cg_a',
      tickRateHz: 60,
      inputDelayFrames: 1,
      minDelayFrames: 1,
      maxDelayFrames: 6,
      jitterWindowSamples: 4,
      safeDelayChangeIntervalFrames: 10,
    });
    const changes = [];
    sync.on('delay_adjusted', (evt) => changes.push(evt));

    // Not on boundary -> unchanged
    const mid = sync.recordArrivalSample(50, { currentFrame: 5 });
    assert.equal(mid.changed, false);

    // On boundary with high jitter -> steps up smoothly by +1
    sync.recordArrivalSample(50, { currentFrame: 9 });
    const up = sync.recordArrivalSample(50, { currentFrame: 10 });
    assert.equal(up.changed, true);
    assert.equal(up.delay, 2);

    // Low jitter samples -> steps back down smoothly by -1 on boundary
    for (let i = 0; i < 4; i++) sync.recordArrivalSample(4, { currentFrame: 11 + i });
    const down = sync.recordArrivalSample(4, { currentFrame: 20 });
    assert.equal(down.changed, true);
    assert.equal(down.delay, 1);
    assert.equal(changes.length, 2);
  });

  test('TC-29: Mid-Match Reconnect restores session from verified snapshot', async () => {
    const a = makeClient();
    const b = makeClient();
    await a.connectOnline({ account_id: 'alice', credential: 'pw1' });
    await b.connectOnline({ account_id: 'bob', credential: 'pw2' });

    const session = await a.createSession({ mode_id: 'resume_test', topology: Topology.PEER_HOSTED });
    await b.joinSession(session.session_id);
    await Promise.all([a.connectToCurrentSession(), b.connectToCurrentSession()]);

    const tokenInfo = await b.issueResumeToken(5000);
    await a._rpcAuthed('session.saveSnapshot', {
      session_id: session.session_id,
      snapshot_frame: 120,
      snapshot_checksum: 'snap_abc',
      snapshot_bytes: 'eyJzY29yZSI6MX0=',
      trailing_inputs: ['pass'],
    });

    const restored = await b.reconnectWithToken(session.session_id, tokenInfo.resume_token, 'snap_abc');
    assert.equal(restored.snapshot.snapshot_frame, 120);
    assert.equal(restored.snapshot.snapshot_checksum, 'snap_abc');
    assert.equal(b.state, ClientState.IN_MATCH);

    await a.finishMatch();
    await a.close();
    await b.close();
  });

  test('TC-30: Resume Token Security rejects reused or expired resume tokens', async () => {
    const a = makeClient();
    await a.connectOnline({ account_id: 'alice', credential: 'pw1' });
    const session = await a.createSession({ mode_id: 'rsm_sec', topology: Topology.DISABLED });

    const singleUse = await a.issueResumeToken(5000);
    await a.reconnectWithToken(session.session_id, singleUse.resume_token);
    await assert.rejects(
      () => a.reconnectWithToken(session.session_id, singleUse.resume_token),
      (err) => err.code === ErrorCode.RESUME_TOKEN_INVALID,
    );

    const shortLived = await a.issueResumeToken(25);
    await delay(45);
    await assert.rejects(
      () => a.reconnectWithToken(session.session_id, shortLived.resume_token),
      (err) => err.code === ErrorCode.RESUME_TOKEN_INVALID,
    );

    await a.finishMatch();
    await a.close();
  });

  test('TC-31: Pre-Match Preview & Ping Cap refuses pairing above user max_rtt_ms', async () => {
    const a = makeClient();
    const b = makeClient();
    await a.connectOnline({ account_id: 'alice', credential: 'pw1' });
    await b.connectOnline({ account_id: 'bob', credential: 'pw2' });

    // b has 110ms RTT; a caps at 50ms -> must NOT pair
    await a.startMatchmaking({ mode_id: 'cap_test', max_rtt_ms: 50, estimated_rtt_ms: 30 });
    const resFar = await b.startMatchmaking({ mode_id: 'cap_test', estimated_rtt_ms: 110 });
    assert.equal(resFar.status, 'searching');
    await b.cancelMatchmaking();

    // Now pair with a 30ms opponent -> matches and includes pre_match_preview
    const assignedA = waitForEvent(a, 'session_assigned');
    const resNear = await b.startMatchmaking({ mode_id: 'cap_test', estimated_rtt_ms: 30, ping_site_alias: 'eu-west' });
    assert.equal(resNear.status, 'matched');
    const sess = await assignedA;
    assert.equal(sess.pre_match_preview.estimated_rtt_ms, 30);
    assert.equal(sess.pre_match_preview.meets_user_ping_cap, true);
    assert.equal(sess.pre_match_preview.topology, 'direct_p2p');

    await a.finishMatch();
    await a.close();
    await b.close();
  });

  test('TC-32: Report Verification & Disputes flags conflicting scores and rolls back provisional credit', async () => {
    const a = makeClient();
    const b = makeClient();
    await a.connectOnline({ account_id: 'alice', credential: 'pw1' });
    await b.connectOnline({ account_id: 'bob', credential: 'pw2' });

    const session = await a.createSession({ mode_id: 'dispute_mode', topology: Topology.DISABLED });
    const rA = await a._rpcAuthed('report.submit', {
      report: {
        reporting_id: session.reporting_id,
        mode_schema_type: 'dispute_mode',
        termination_reason: TerminationReason.COMPLETED,
        checkpoint_hash: 'hash_A',
        player_reports: [{ player_id: 'alice', team_id: 0, score: 3 }, { player_id: 'bob', team_id: 1, score: 0 }],
      },
    });
    assert.equal(rA.verification_status, VerificationStatus.PENDING);

    const rB = await b._rpcAuthed('report.submit', {
      report: {
        reporting_id: session.reporting_id,
        mode_schema_type: 'dispute_mode',
        termination_reason: TerminationReason.COMPLETED,
        checkpoint_hash: 'hash_B',
        player_reports: [{ player_id: 'alice', team_id: 0, score: 0 }, { player_id: 'bob', team_id: 1, score: 3 }],
      },
    });
    assert.equal(rB.verification_status, VerificationStatus.DISPUTED);

    const board = await a._rpcAuthed('social.getLeaderboard', { mode_id: 'dispute_mode' });
    const aliceScore = board.find((e) => e.player_id === 'alice')?.score ?? 0;
    assert.equal(aliceScore, 0);

    await a.close();
    await b.close();
  });

  test('TC-33: Opt-In Telemetry & Redacted Export skips telemetry and strips secrets/IPs', async () => {
    const client = makeClient({ qosBaseUrl: 'https://127.0.0.1:1', telemetryOptIn: false, buildHash: 'b_999' });
    await client.connectOnline({ account_id: 'alice', credential: 'pw1' });

    assert.equal(client.telemetryQueue.length, 0);
    const flush = await client.flushTelemetry();
    assert.equal(flush.accepted, 0);
    assert.equal(flush.skipped, 'opt_out');

    const bundle = client.exportDiagnostics();
    assert.equal(bundle.redacted, true);
    assert.equal(bundle.build_hash, 'b_999');
    const serialized = JSON.stringify(bundle);
    assert.ok(!serialized.includes(client.identity.access_token));
    assert.ok(!serialized.includes(client.identity.refresh_token));
    assert.ok(!/\b127\.0\.0\.1\b/.test(serialized));

    await client.close();
  });
});
