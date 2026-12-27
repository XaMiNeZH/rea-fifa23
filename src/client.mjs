import { EventEmitter } from 'node:events';
import tls from 'node:tls';
import { LobbyArbitratorManager } from './arbitrator.mjs';
import {
  ClientState,
  ControlPlaneState,
  DEFAULT_CONFIG,
  ErrorCode,
  TerminationReason,
  VoipTopology,
} from './constants.mjs';
import { ControlPlaneReconnectManager } from './control-plane.mjs';
import { resolveDirectoryEndpoint } from './directory-service.mjs';
import { buildRedactedDiagnosticBundle } from './diagnostics.mjs';
import { SingleSinkTelemetry } from './endpoint-policy.mjs';
import { MultiplayerError } from './errors.mjs';
import { InputSynchronizer } from './input-sync.mjs';
import { NetworkQualityIndicatorEngine } from './network-indicator.mjs';
import { NetworkProber } from './network-prober.mjs';
import { buildMatchReportEnvelope, OfflineReportQueue } from './offline-report-queue.mjs';
import { RpcConnection } from './protocol.mjs';
import { MatchTransport } from './transport.mjs';
import { VoiceService } from './voice-service.mjs';

/**
 * MultiplayerClient orchestrating the full lifecycle state machine from spec §3.
 */
export class MultiplayerClient extends EventEmitter {
  constructor({
    clientVersion = '1.0.0',
    platform = 'pc',
    environment = 'production',
    locale = 'en-US',
    productId = 'sports-game',
    offline = false,
    disableUpnp = false,
    preferredPort = 0,
    autoIncrementPort = true,
    directoryConfig = null,
    qosBaseUrl = null,
    ca = null,
    tlsServername = null,
    expectedCertSubject = null,
    ssdpAddress = '239.255.255.250',
    ssdpPort = 1900,
    simulateSymmetricNat = false,
    simulatePacketLossRatio = 0,
    directConnectTimeoutMs = DEFAULT_CONFIG.directConnectTimeoutMs,
    relayConnectTimeoutMs = DEFAULT_CONFIG.relayConnectTimeoutMs,
    maxInputQueueSize = DEFAULT_CONFIG.maxInputQueueSize,
    highPacketLossRatio = DEFAULT_CONFIG.highPacketLossRatio,
    criticalPacketLossRatio = DEFAULT_CONFIG.criticalPacketLossRatio,
    checksumIntervalFrames = DEFAULT_CONFIG.checksumIntervalFrames,
    inputDelayFrames = DEFAULT_CONFIG.inputDelayFrames,
    telemetryOptIn = DEFAULT_CONFIG.telemetryOptIn,
    buildHash = '1.0.0',
  } = {}) {
    super();
    this.clientVersion = clientVersion;
    this.platform = platform;
    this.environment = environment;
    this.locale = locale;
    this.productId = productId;
    this.offline = offline;
    this.preferredPort = preferredPort;
    this.autoIncrementPort = autoIncrementPort;
    this.directoryConfig = directoryConfig;
    this.ca = ca;
    this.tlsServername = tlsServername;
    this.expectedCertSubject = expectedCertSubject;

    this.state = ClientState.BOOT;
    this.stateHistory = [ClientState.BOOT];
    this.lastError = null;
    this.directoryInfo = null;
    this.identity = null;
    this.networkProfile = null;
    this.rpc = null;
    this.currentSession = null;
    this.searchActive = false;
    this.searchCancelled = false;
    this.telemetryOptIn = Boolean(telemetryOptIn);
    this.buildHash = buildHash;
    this.errorCodes = [];
    this.telemetryQueue = [];
    this.socialOnline = false;
    this.arbitratorCache = new LobbyArbitratorManager();

    this.telemetrySink = new SingleSinkTelemetry({
      telemetryAllowed: this.telemetryOptIn,
      environment: this.environment,
      allowLoopback: true,
    });

    this.networkIndicator = new NetworkQualityIndicatorEngine();
    this.controlPlane = new ControlPlaneReconnectManager();
    this.controlPlane.on('state', (cpState) => {
      this.socialOnline = cpState === ControlPlaneState.CONNECTED;
      this.emit('control_plane_state', cpState);
    });
    this.offlineReportQueue = new OfflineReportQueue();

    this.prober = new NetworkProber({
      qosBaseUrl,
      ca,
      servername: tlsServername,
      disableUpnp,
      ssdpAddress,
      ssdpPort,
      onTelemetry: (evt) => {
        if (evt?.error_code) this.errorCodes.push(evt.error_code);
        if (this.telemetryOptIn) {
          this.telemetryQueue.push(evt);
          this.telemetrySink.emit(evt?.event ?? 'qos_event', evt, 'qos');
        }
      },
    });

    this.transport = new MatchTransport({
      connGroupId: `cg_init_${Math.random().toString(16).slice(2, 8)}`,
      directConnectTimeoutMs,
      relayConnectTimeoutMs,
      simulateSymmetricNat,
      simulatePacketLossRatio,
    });

    this.transport.on('relay_fallback', () => {
      if (this.state === ClientState.CONNECTING) {
        this._setState(ClientState.RELAY_FALLBACK);
      }
    });

    this.voice = new VoiceService({ topology: VoipTopology.DISABLED });
    this.sync = null;
    this.syncOptions = {
      inputDelayFrames,
      maxQueueSize: maxInputQueueSize,
      highPacketLossRatio,
      criticalPacketLossRatio,
      checksumIntervalFrames,
    };
  }

  _setState(next) {
    this.state = next;
    this.stateHistory.push(next);
    this.emit('state', next);
  }

  _authHeaders() {
    if (!this.identity?.access_token) return {};
    return { authorization: `Bearer ${this.identity.access_token}` };
  }

  async _rpcAuthed(method, params = {}) {
    try {
      return await this.rpc.request(method, params, { metadata: this._authHeaders() });
    } catch (err) {
      if (err instanceof MultiplayerError && err.code === ErrorCode.TOKEN_EXPIRED && this.identity?.refresh_token) {
        const refreshed = await this.rpc.request('auth.refresh', {
          refresh_token: this.identity.refresh_token,
        });
        this.identity = refreshed;
        this.emit('token_refreshed', refreshed);
        return await this.rpc.request(method, params, { metadata: this._authHeaders() });
      }
      throw err;
    }
  }

  async connectOnline(credentials) {
    if (this.offline) {
      this._setState(ClientState.OFFLINE);
      return { state: this.state };
    }

    // 1. Directory resolution over strict TLS
    this._setState(ClientState.RESOLVING_DIRECTORY);
    try {
      if (!this.directoryConfig) {
        throw new MultiplayerError(ErrorCode.DIRECTORY_UNREACHABLE, 'No directory configuration provided');
      }
      this.directoryInfo = await resolveDirectoryEndpoint({
        host: this.directoryConfig.host,
        port: this.directoryConfig.port,
        servername: this.tlsServername ?? this.directoryConfig.servername ?? this.directoryConfig.host,
        ca: this.ca,
        expectedCertSubject: this.expectedCertSubject,
        request: {
          client_version: this.clientVersion,
          platform: this.platform,
          environment: this.environment,
          locale: this.locale,
          product_id: this.productId,
        },
      });
    } catch (err) {
      this.lastError = err;
      this._setState(ClientState.ERROR);
      throw err;
    }

    // 2. Connect to resolved backend over strict TLS and authenticate
    this._setState(ClientState.AUTHENTICATING);
    try {
      await this._connectBackendSocket(this.directoryInfo.backend_host, this.directoryInfo.backend_port);
      this.identity = await this.rpc.request('auth.login', {
        account_id: credentials.account_id,
        credential: credentials.credential,
        platform_id: this.platform,
        token_ttl_ms: credentials.token_ttl_ms,
      });
      this.transport.connGroupId = `cg_${this.identity.account_id}`;
    } catch (err) {
      this.lastError = err;
      this._setState(ClientState.ERROR);
      throw err;
    }

    // 3. Bind local UDP port & run network/QoS probe (non-fatal degradation)
    this._setState(ClientState.PROBING_NETWORK);
    const bound = await this.transport.bind({
      preferredPort: this.preferredPort,
      autoIncrement: this.autoIncrementPort,
    });
    this.networkProfile = await this.prober.probe({ localPort: bound.port, force: true });
    this.socialOnline = true;
    this.controlPlane.reset();

    this._setState(ClientState.READY);
    return {
      state: this.state,
      directory: this.directoryInfo,
      identity: this.identity,
      networkProfile: this.networkProfile,
      boundPort: bound.port,
    };
  }

  enterOfflineMode() {
    this._setState(ClientState.OFFLINE);
    return { state: this.state };
  }

  async _connectBackendSocket(host, port) {
    await new Promise((resolve, reject) => {
      const socket = tls.connect({
        host,
        port,
        servername: this.tlsServername ?? host,
        ca: this.ca,
        rejectUnauthorized: true,
      });
      socket.once('error', (err) => {
        const isTls = /cert|tls|ssl|self.?signed|expired|mismatch/i.test(err.message || err.code || '');
        reject(new MultiplayerError(
          isTls ? ErrorCode.TLS_VALIDATION_FAILED : ErrorCode.DIRECTORY_UNREACHABLE,
          err.message,
        ));
      });
      socket.once('secureConnect', () => {
        this.rpc = new RpcConnection(socket);
        this.rpc.on('error', () => {});
        this.rpc.on('notification', (msg) => this._handleNotification(msg));
        resolve();
      });
    });
  }

  async _handleNotification(msg) {
    const { event, data } = msg;
    this.emit('notification', msg);

    if (event === 'session.setup') {
      if (this.searchCancelled) {
        // Race-condition cleanup: immediately leave the late-assigned session
        try {
          await this._rpcAuthed('session.leave', { session_id: data.session.session_id });
        } catch {
          // ignore cleanup failure
        }
        this.emit('late_setup_cleaned', data.session.session_id);
        return;
      }
      this.searchActive = false;
      this.currentSession = data.session;
      this.emit('session_assigned', data.session);
      return;
    }

    if (event === 'session.hostMigration') {
      if (this.state === ClientState.IN_MATCH) {
        this._setState(ClientState.HOST_MIGRATION);
      }
      if (this.currentSession) {
        this.currentSession.host_player_id = data.new_host_id;
        this.currentSession.players = data.players;
      }
      this.emit('host_migration', data);
      await this._rpcAuthed('session.migrationStatus', {
        session_id: data.session_id,
        status: 'promoted',
        new_host_id: data.new_host_id,
      }).catch(() => {});
      if (this.state === ClientState.HOST_MIGRATION) {
        this._setState(ClientState.IN_MATCH);
      }
      return;
    }

    if (event === 'arbitrator.updated' && data?.arbitrator_state) {
      const applied = this.arbitratorCache.applyIncomingState(data.arbitrator_state);
      if (applied.accepted) {
        this.emit('arbitrator_updated', applied.state);
      } else {
        this.emit('arbitrator_stale_discarded', applied);
      }
      return;
    }

    if (event === 'arbitrator.handoff' && data?.arbitrator_state) {
      const applied = this.arbitratorCache.applyIncomingState(data.arbitrator_state);
      if (applied.accepted) {
        if (this.currentSession) {
          this.currentSession.host_player_id = applied.state.arbitrator_player_id;
        }
        this.emit('arbitrator_handoff', data);
      }
      return;
    }

    if (event === 'session.ended') {
      if (this.state === ClientState.IN_MATCH || this.state === ClientState.HOST_MIGRATION) {
        this._setState(ClientState.REPORTING);
        this.emit('match_ended', data);
        this._setState(ClientState.READY);
      }
    }
  }

  async startMatchmaking(criteria = {}, { delaySetupMs = 0 } = {}) {
    this.searchCancelled = false;
    this.searchActive = true;
    this._setState(ClientState.MATCHMAKING);
    const endpoint = this.transport.boundPort ? { host: '127.0.0.1', port: this.transport.boundPort } : null;
    const res = await this._rpcAuthed('matchmaking.start', {
      criteria: {
        ping_site_alias: this.networkProfile?.selected_ping_site ?? null,
        ...criteria,
      },
      conn_group_id: this.transport.connGroupId,
      endpoint,
      delay_setup_ms: delaySetupMs,
    });
    return res;
  }

  async cancelMatchmaking() {
    this.searchCancelled = true;
    this.searchActive = false;
    if (this.rpc) {
      await this._rpcAuthed('matchmaking.cancel', {}).catch(() => {});
    }
    this._setState(ClientState.READY);
  }

  async createSession(params = {}) {
    const endpoint = this.transport.boundPort ? { host: '127.0.0.1', port: this.transport.boundPort } : null;
    const res = await this._rpcAuthed('session.create', {
      ...params,
      conn_group_id: this.transport.connGroupId,
      endpoint,
    });
    this.currentSession = res.session;
    return res.session;
  }

  async joinSession(sessionId, extra = {}) {
    const endpoint = this.transport.boundPort ? { host: '127.0.0.1', port: this.transport.boundPort } : null;
    const res = await this._rpcAuthed('session.join', {
      session_id: sessionId,
      conn_group_id: this.transport.connGroupId,
      endpoint,
      ...extra,
    });
    this.currentSession = res.session;
    return res.session;
  }

  async connectToCurrentSession() {
    if (!this.currentSession) {
      throw new MultiplayerError(ErrorCode.INVALID_STATE, 'No current session assigned');
    }
    this._setState(ClientState.CONNECTING);
    try {
      const conn = await this.transport.connect(this.currentSession);
      this.voice.configure(this.currentSession.voip_topology ?? VoipTopology.DISABLED);
      this.sync = new InputSynchronizer({
        sessionId: this.currentSession.session_id,
        connGroupId: this.transport.connGroupId,
        ...this.syncOptions,
      });

      this.transport.removeAllListeners('message');
      this.transport.on('message', (pkt) => {
        const res = this.sync?.receivePacket(pkt);
        if (res?.desync) {
          this._handleDesync(res.desync);
        }
      });

      this._setState(ClientState.IN_MATCH);
      return conn;
    } catch (err) {
      // Cleanup sockets and leave session so no ghost seat remains
      if (this.currentSession && this.rpc) {
        await this._rpcAuthed('session.leave', { session_id: this.currentSession.session_id }).catch(() => {});
      }
      await this.transport.close();
      this.currentSession = null;
      this.lastError = err;
      this._setState(ClientState.READY);
      throw err;
    }
  }

  async _handleDesync(record) {
    this.emit('desync', record);
    if (this.rpc) {
      await this.rpc.request('desync.upload', { record }).catch(() => {});
    }
    await this.finishMatch({
      termination_reason: TerminationReason.DESYNC,
      desync_id: record.desync_id,
      player_reports: [],
    });
  }

  sendInput(inputPayload, opts = {}) {
    if (!this.sync) throw new MultiplayerError(ErrorCode.INVALID_STATE, 'Match synchronizer not active');
    const pkt = this.sync.queueLocalInput(inputPayload, opts);
    for (const out of this.sync.drainOutbound()) {
      this.transport.send(out);
    }
    return pkt;
  }

  async finishMatch({ termination_reason = TerminationReason.COMPLETED, player_reports = [], desync_id = null } = {}) {
    if (!this.currentSession) return null;
    this._setState(ClientState.REPORTING);
    const report = {
      reporting_id: this.currentSession.reporting_id,
      mode_schema_type: this.currentSession.mode_id ?? 'standard',
      termination_reason,
      match_duration_s: 90,
      player_reports,
      squad_details: null,
      desync_id,
    };
    let result = null;
    if (this.rpc) {
      result = await this._rpcAuthed('report.submit', { report });
      await this._rpcAuthed('session.leave', { session_id: this.currentSession.session_id }).catch(() => {});
    }
    this.currentSession = null;
    this.sync = null;
    this.voice.configure(VoipTopology.DISABLED);
    this._setState(ClientState.READY);
    return result;
  }

  async flushTelemetry() {
    this.telemetrySink.setConsent(this.telemetryOptIn);
    if (!this.telemetryOptIn) return { accepted: 0, skipped: 'opt_out' };
    if (!this.rpc || !this.telemetryQueue.length) return { accepted: 0 };
    const batch = this.telemetryQueue.splice(0, this.telemetryQueue.length);
    return this.rpc.request('telemetry.upload', { events: batch });
  }

  async checkPreInviteCrossplay(targetDescriptor, localDescriptor = {}, { targetAccountId = null, globalEnabled = true } = {}) {
    return this._rpcAuthed('crossplay.checkInvite', {
      local_descriptor: localDescriptor,
      target_descriptor: targetDescriptor,
      target_account_id: targetAccountId,
      global_enabled: globalEnabled,
    });
  }

  /**
   * Isolated control-plane auto-reconnect (FR-66).
   * Never mutates match-plane state (state, sync, transport, or currentSession).
   */
  async handleControlPlaneDisconnect(connectFn, { idleOrNonResumable = false } = {}) {
    this.socialOnline = false;
    const outcome = await this.controlPlane.reconnect(connectFn, { idleOrNonResumable });
    this.socialOnline = outcome.ok;
    return outcome;
  }

  queueOfflineReport(reportInput) {
    return this.offlineReportQueue.enqueue(reportInput);
  }

  async flushOfflineReports() {
    if (!this.rpc) return [];
    return this.offlineReportQueue.replay(
      (entry) => this._rpcAuthed('report.submit', { report: entry }),
    );
  }

  async submitMatchReportEnvelope(opts = {}) {
    const envelope = buildMatchReportEnvelope({
      reporting_id: opts.reporting_id ?? this.currentSession?.reporting_id,
      player_id: opts.player_id ?? this.identity?.account_id,
      mode_schema_type: opts.mode_schema_type ?? this.currentSession?.mode_id ?? 'standard',
      termination_reason: opts.termination_reason ?? TerminationReason.COMPLETED,
      match_duration_s: opts.match_duration_s ?? 0,
      roster: opts.roster ?? [],
      player_reports: opts.player_reports ?? [],
      base_player_metrics: opts.base_player_metrics ?? {},
      mode_extension: opts.mode_extension ?? {},
      desync_id: opts.desync_id ?? null,
      checkpoint_hash: opts.checkpoint_hash ?? null,
      priority: opts.priority ?? 1,
    });
    if (!this.rpc) {
      return { queued: true, entry: this.offlineReportQueue.enqueue(envelope) };
    }
    return this._rpcAuthed('report.submit', { report: envelope });
  }

  getFallbackOptions() {
    const hasSunset = Boolean(this.directoryInfo?.sunset_notices?.length);
    const isUnreachable = this.lastError?.code === ErrorCode.DIRECTORY_UNREACHABLE;
    if (hasSunset || isUnreachable) {
      return {
        offline: true,
        lan: true,
        reason: hasSunset ? 'sunset' : 'outage',
        notices: this.directoryInfo?.sunset_notices ?? [],
      };
    }
    return { offline: true, lan: true, reason: null, notices: [] };
  }

  async issueResumeToken(ttlMs = DEFAULT_CONFIG.reconnectGraceWindowMs) {
    if (!this.currentSession) {
      throw new MultiplayerError(ErrorCode.INVALID_STATE, 'No active session for resume token');
    }
    return this._rpcAuthed('session.issueResumeToken', {
      session_id: this.currentSession.session_id,
      ttl_ms: ttlMs,
    });
  }

  async reconnectWithToken(sessionId, resumeToken, expectedChecksum = null) {
    const res = await this._rpcAuthed('session.reconnect', {
      session_id: sessionId,
      resume_token: resumeToken,
      expected_checksum: expectedChecksum,
    });
    this.currentSession = res.session;
    this._setState(ClientState.IN_MATCH);
    return res;
  }

  exportDiagnostics() {
    return buildRedactedDiagnosticBundle({
      clientVersion: this.clientVersion,
      buildHash: this.buildHash,
      stateTransitions: this.stateHistory,
      networkProfile: this.networkProfile,
      qualityTimeline: this.sync ? [this.sync.getQualitySnapshot()] : [],
      errorCodes: this.errorCodes,
      rawContext: {
        identity: this.identity,
        directory: this.directoryInfo,
        lastError: this.lastError ? this.lastError.toJSON() : null,
      },
    });
  }

  async close() {
    await this.transport.close();
    if (this.rpc) {
      this.rpc.close();
      this.rpc = null;
    }
  }
}
