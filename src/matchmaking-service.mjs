import crypto from 'node:crypto';
import tls from 'node:tls';
import { LobbyArbitratorManager } from './arbitrator.mjs';
import {
  CrossplayPolicy,
  DEFAULT_CONFIG,
  ErrorCode,
  SOCIAL_CONTRACT_VERSION,
  TerminationReason,
  Topology,
  VerificationStatus,
  VoipTopology,
} from './constants.mjs';
import { checkPreInviteCompatibility, createCrossplayDescriptor } from './crossplay-policy.mjs';
import { MultiplayerError } from './errors.mjs';
import { RpcConnection } from './protocol.mjs';
import { ReservationLeaseManager } from './reservations.mjs';

/**
 * Cloud Matchmaking, Session, Social, Host Migration & Idempotent Reporting Backend.
 * Serves length-prefixed JSON RPC over strict TLS.
 */
export class MatchmakingBackend {
  constructor({
    tlsOptions,
    identityService,
    dedicatedServer = null,
    relayService = null,
    host = '127.0.0.1',
    port = 0,
    dedicatedServerAvailable = true,
  }) {
    this.tlsOptions = tlsOptions;
    this.identityService = identityService;
    this.dedicatedServer = dedicatedServer;
    this.relayService = relayService;
    this.host = host;
    this.port = port;
    this.dedicatedServerAvailable = dedicatedServerAvailable;

    this.server = null;
    this.connections = new Map(); // account_id -> RpcConnection
    this.allRpcs = new Set();
    this.sessions = new Map(); // session_id -> session
    this.searchQueue = []; // { account_id, criteria, conn_group_id, rpc, cancelled, delaySetupMs }
    this.groups = new Map(); // group_id -> { group_id, members: Set }
    this.friends = new Map(); // account_id -> Set<friend_id>
    this.presence = new Map(); // account_id -> status
    this.reports = new Map(); // `${reporting_id}:${player_id}` -> report
    this.reportGroups = new Map(); // reporting_id -> { reports: Map<player_id, report>, status, credited }
    this.resumeTokens = new Map(); // resume_token -> { session_id, player_id, expires_at_utc, used }
    this.sessionSnapshots = new Map(); // session_id -> { snapshot_frame, snapshot_checksum, snapshot_bytes, trailing_inputs }
    this.telemetryEvents = [];
    this.desyncRecords = [];
    this.leaderboards = new Map(); // mode_id -> Map<player_id, score>
    this.reservations = new ReservationLeaseManager({
      sessionValidator: (sessionId) => this.sessions.has(sessionId),
    });
    this.arbitrators = new LobbyArbitratorManager();
  }

  async start() {
    return new Promise((resolve, reject) => {
      this.server = tls.createServer(this.tlsOptions, (socket) => {
        const rpc = new RpcConnection(socket);
        let sessionAuth = null;
        this.allRpcs.add(rpc);

        rpc.on('error', () => {});
        rpc.on('close', () => {
          this.allRpcs.delete(rpc);
          if (sessionAuth) {
            this.connections.delete(sessionAuth.account_id);
            this._removeFromQueue(sessionAuth.account_id);
          }
        });

        rpc.on('request', async (msg) => {
          try {
            const result = await this._dispatch(msg, rpc, () => sessionAuth, (val) => { sessionAuth = val; });
            rpc.respond(msg.id, result);
          } catch (err) {
            rpc.respondError(msg.id, err);
          }
        });
      });

      this.server.once('error', reject);
      this.server.listen(this.port, this.host, () => {
        this.port = this.server.address().port;
        resolve({ host: this.host, port: this.port });
      });
    });
  }

  async stop() {
    for (const rpc of this.allRpcs) rpc.close();
    this.allRpcs.clear();
    this.connections.clear();
    if (!this.server) return;
    await new Promise((resolve) => this.server.close(() => resolve()));
    this.server = null;
  }

  _requireAuth(rpc, getAuth, msg) {
    const token = msg.metadata?.authorization?.replace(/^Bearer\s+/i, '');
    if (token) {
      const acct = this.identityService.validateToken(token);
      return acct;
    }
    const auth = getAuth();
    if (!auth) throw new MultiplayerError(ErrorCode.AUTH_FAILED, 'Not authenticated');
    return this.identityService.validateToken(auth.access_token);
  }

  _removeFromQueue(accountId) {
    this.searchQueue = this.searchQueue.filter((item) => item.account_id !== accountId);
  }

  _areCrossplayCompatible(acctA, policyA, acctB, policyB) {
    if (acctA.platform_id === acctB.platform_id) return true;
    const effectiveA = acctA.crossplay_opt_in === 'enabled' && policyA !== CrossplayPolicy.MUST_MATCH;
    const effectiveB = acctB.crossplay_opt_in === 'enabled' && policyB !== CrossplayPolicy.MUST_MATCH;
    return effectiveA && effectiveB;
  }

  _notifySession(session, event, data) {
    for (const p of session.players) {
      const rpc = this.connections.get(p.player_id);
      if (rpc) rpc.notify(event, { session_id: session.session_id, ...data });
    }
  }

  _buildSession(params) {
    const session_id = `sess_${crypto.randomBytes(6).toString('hex')}`;
    const reporting_id = `rep_${crypto.randomBytes(6).toString('hex')}`;
    const topology = params.topology ?? Topology.PEER_TO_PEER_FULL_MESH;
    const tunnelKeyHex = params.enable_tunnel ? crypto.randomBytes(32).toString('hex') : null;

    if (topology === Topology.DEDICATED_SERVER && (!this.dedicatedServerAvailable || !this.dedicatedServer)) {
      throw new MultiplayerError(ErrorCode.DEDICATED_SERVER_UNAVAILABLE, 'No dedicated server capacity available');
    }

    const session = {
      session_id,
      reporting_id,
      mode_id: params.mode_id ?? 'standard',
      state: 'assigned',
      topology,
      voip_topology: params.voip_topology ?? VoipTopology.DISABLED,
      host_player_id: params.host_player_id ?? null,
      max_players: params.max_players ?? 2,
      entry_criteria: params.entry_criteria ?? {},
      settings: params.settings ?? {},
      attributes: params.attributes ?? {},
      players: params.players ?? [],
      dedicated_endpoint: topology === Topology.DEDICATED_SERVER ? this.dedicatedServer.getEndpoint() : null,
      relay_endpoint: params.allow_relay !== false && this.relayService ? this.relayService.getEndpoint() : null,
      allow_relay: params.allow_relay !== false,
      tunnel_config: tunnelKeyHex ? { cipher: 'aes-256-gcm', key_hex: tunnelKeyHex } : null,
    };
    this.sessions.set(session_id, session);
    return session;
  }

  async _dispatch(msg, rpc, getAuth, setAuth) {
    const { method, params = {} } = msg;

    switch (method) {
      case 'auth.login': {
        const issued = this.identityService.authenticate(params);
        setAuth(issued);
        this.connections.set(issued.account_id, rpc);
        this.presence.set(issued.account_id, 'online');
        return issued;
      }

      case 'auth.refresh': {
        const refreshed = this.identityService.refreshToken(params.refresh_token, params.token_ttl_ms);
        setAuth(refreshed);
        this.connections.set(refreshed.account_id, rpc);
        return refreshed;
      }

      case 'auth.setCrossplay': {
        const acct = this._requireAuth(rpc, getAuth, msg);
        const updated = this.identityService.setCrossplayOptIn(acct.account_id, params.crossplay_opt_in);
        rpc.notify('identity.crossplayUpdated', updated);
        return updated;
      }

      case 'social.lookupUsers': {
        this._requireAuth(rpc, getAuth, msg);
        return this.identityService.lookupUsers(params);
      }

      case 'social.setPresence': {
        const acct = this._requireAuth(rpc, getAuth, msg);
        this.presence.set(acct.account_id, params.status ?? 'online');
        return { account_id: acct.account_id, status: this.presence.get(acct.account_id) };
      }

      case 'social.getLeaderboard': {
        this._requireAuth(rpc, getAuth, msg);
        const board = this.leaderboards.get(params.mode_id ?? 'standard') ?? new Map();
        return [...board.entries()]
          .map(([player_id, score]) => ({ player_id, score }))
          .sort((a, b) => b.score - a.score);
      }

      case 'social.contractInfo': {
        this._requireAuth(rpc, getAuth, msg);
        return {
          contract_version: SOCIAL_CONTRACT_VERSION,
          capabilities: ['friends', 'presence', 'privacy', 'invites', 'groups', 'coop_lobby'],
          retry_policy: {
            max_retries: DEFAULT_CONFIG.socialMaxRetries,
            retry_delay_ms: DEFAULT_CONFIG.socialRetryDelayMs,
          },
        };
      }

      case 'crossplay.checkInvite': {
        const acct = this._requireAuth(rpc, getAuth, msg);
        const localDesc = createCrossplayDescriptor({
          platform_family: acct.platform_id,
          crossplay_opt_in: acct.crossplay_opt_in,
          ...(params.local_descriptor ?? {}),
        });
        let targetInput = params.target_descriptor ?? {};
        if (params.target_account_id) {
          const targetAcct = this.identityService.accounts.get(params.target_account_id);
          if (targetAcct) {
            targetInput = {
              platform_family: targetAcct.platform_id,
              crossplay_opt_in: targetAcct.crossplay_opt_in,
              ...targetInput,
            };
          }
        }
        return checkPreInviteCompatibility(localDesc, targetInput, {
          globalEnabled: params.global_enabled !== false,
        });
      }

      case 'reservation.createJoin': {
        const acct = this._requireAuth(rpc, getAuth, msg);
        const session = this.sessions.get(params.session_id);
        return this.reservations.createJoinLease({
          session_id: params.session_id,
          owner_player_id: params.owner_player_id ?? acct.account_id,
          seat_slot: params.seat_slot,
          group_id: params.group_id ?? null,
          join_ttl_ms: params.join_ttl_ms,
          disconnect_ttl_ms: params.disconnect_ttl_ms,
          max_players: session?.max_players ?? null,
          occupied_count: session?.players.length ?? 0,
        });
      }

      case 'reservation.convertDisconnect': {
        const acct = this._requireAuth(rpc, getAuth, msg);
        return this.reservations.convertToDisconnectLease({
          lease_id: params.lease_id ?? null,
          session_id: params.session_id,
          player_id: params.player_id ?? acct.account_id,
          seat_slot: params.seat_slot ?? 0,
          group_id: params.group_id ?? null,
          disconnect_ttl_ms: params.disconnect_ttl_ms,
        });
      }

      case 'reservation.claim': {
        const acct = this._requireAuth(rpc, getAuth, msg);
        return this.reservations.claimLease({
          lease_id: params.lease_id,
          session_id: params.session_id ?? null,
          player_id: params.player_id ?? acct.account_id,
        });
      }

      case 'reservation.transfer': {
        this._requireAuth(rpc, getAuth, msg);
        const eligibilityCheck = params.eligibility_check_policy
          ? (toPlayerId) => {
              const targetAcct = this.identityService.accounts.get(toPlayerId);
              if (!targetAcct) return { allowed: false, reason: 'Target account not found' };
              return checkPreInviteCompatibility(params.eligibility_check_policy, {
                platform_family: targetAcct.platform_id,
                crossplay_opt_in: targetAcct.crossplay_opt_in,
              });
            }
          : null;
        return this.reservations.transferLease({
          lease_id: params.lease_id,
          to_player_id: params.to_player_id,
          eligibilityCheck,
          releaseOnIneligible: Boolean(params.release_on_ineligible),
        });
      }

      case 'reservation.release': {
        this._requireAuth(rpc, getAuth, msg);
        return this.reservations.releaseLease(params.lease_id);
      }

      case 'reservation.list': {
        this._requireAuth(rpc, getAuth, msg);
        return this.reservations.getSessionLeases(params.session_id, {
          includeInactive: Boolean(params.include_inactive),
        });
      }

      case 'reservation.expire': {
        this._requireAuth(rpc, getAuth, msg);
        return { expired: this.reservations.expireStale(params.now ?? Date.now()) };
      }

      case 'arbitrator.init': {
        const acct = this._requireAuth(rpc, getAuth, msg);
        const session = this.sessions.get(params.session_id);
        if (!session) throw new MultiplayerError(ErrorCode.SESSION_NOT_FOUND, 'Session not found');
        const arbState = this.arbitrators.initialize({
          session_id: session.session_id,
          arbitrator_player_id: params.arbitrator_player_id ?? session.host_player_id ?? acct.account_id,
          arbitration_timeout_ms: params.arbitration_timeout_ms,
          group_attributes: params.group_attributes,
          player_attributes: params.player_attributes,
          session_attributes: params.session_attributes,
          default_formation_id: params.default_formation_id ?? null,
          tactic_preset_id: params.tactic_preset_id ?? null,
        });
        this._notifySession(session, 'arbitrator.updated', { arbitrator_state: arbState });
        return arbState;
      }

      case 'arbitrator.update': {
        const acct = this._requireAuth(rpc, getAuth, msg);
        const session = this.sessions.get(params.session_id);
        if (!session) throw new MultiplayerError(ErrorCode.SESSION_NOT_FOUND, 'Session not found');
        const arbState = this.arbitrators.applyUpdate({
          ...params,
          sender_player_id: params.sender_player_id ?? acct.account_id,
        });
        this._notifySession(session, 'arbitrator.updated', { arbitrator_state: arbState });
        return arbState;
      }

      case 'arbitrator.get': {
        this._requireAuth(rpc, getAuth, msg);
        return this.arbitrators.getState(params.session_id);
      }

      case 'arbitrator.handoff': {
        this._requireAuth(rpc, getAuth, msg);
        const session = this.sessions.get(params.session_id);
        if (!session) throw new MultiplayerError(ErrorCode.SESSION_NOT_FOUND, 'Session not found');
        const handoff = this.arbitrators.handoff({
          session_id: session.session_id,
          candidates: params.candidates ?? session.players.map((p) => p.player_id),
          elapsed_ms: params.elapsed_ms ?? 0,
          preferred_successor_id: params.preferred_successor_id ?? null,
        });
        if (handoff.handed_off) {
          session.host_player_id = handoff.state.arbitrator_player_id;
          this._notifySession(session, 'arbitrator.handoff', handoff.handoff_event);
        } else {
          session.state = TerminationReason.HOST_FAILED;
          this._notifySession(session, 'session.ended', {
            reason: TerminationReason.HOST_FAILED,
            error_code: handoff.error_code,
          });
          this.sessions.delete(session.session_id);
          this.arbitrators.delete(session.session_id);
        }
        return handoff;
      }

      case 'group.create': {
        const acct = this._requireAuth(rpc, getAuth, msg);
        const group_id = `grp_${crypto.randomBytes(4).toString('hex')}`;
        const members = new Set([acct.account_id, ...(params.member_ids ?? [])]);
        this.groups.set(group_id, { group_id, members });
        return { group_id, members: [...members] };
      }

      case 'matchmaking.start': {
        const acct = this._requireAuth(rpc, getAuth, msg);
        const criteria = params.criteria ?? {};
        const connGroupId = params.conn_group_id ?? `cg_${acct.account_id}`;
        const endpoint = params.endpoint ?? null;
        const policy = criteria.crossplay_policy ?? (acct.crossplay_opt_in === 'enabled' ? CrossplayPolicy.ALLOW_CROSS : CrossplayPolicy.MUST_MATCH);

        // Try pairing with an existing queued player respecting crossplay + user ping caps (FR-54)
        const userMaxRtt = criteria.max_rtt_ms ?? null;
        const estimatedRtt = params.estimated_rtt_ms ?? criteria.estimated_rtt_ms ?? 25;
        const idx = this.searchQueue.findIndex((cand) => {
          if (cand.cancelled) return false;
          if ((cand.criteria.mode_id ?? 'standard') !== (criteria.mode_id ?? 'standard')) return false;
          const candAcct = this.identityService.accounts.get(cand.account_id);
          if (!candAcct) return false;
          const candPolicy = cand.criteria.crossplay_policy ?? (candAcct.crossplay_opt_in === 'enabled' ? CrossplayPolicy.ALLOW_CROSS : CrossplayPolicy.MUST_MATCH);
          if (!this._areCrossplayCompatible(acct, policy, candAcct, candPolicy)) return false;
          const pairRtt = Math.max(estimatedRtt, cand.estimatedRtt ?? 25);
          if (userMaxRtt !== null && pairRtt > userMaxRtt) return false;
          if (cand.criteria.max_rtt_ms != null && pairRtt > cand.criteria.max_rtt_ms) return false;
          return true;
        });

        if (idx === -1) {
          this.searchQueue.push({
            account_id: acct.account_id,
            criteria: { ...criteria, crossplay_policy: policy },
            conn_group_id: connGroupId,
            endpoint,
            estimatedRtt,
            rpc,
            cancelled: false,
            delaySetupMs: params.delay_setup_ms ?? 0,
          });
          return {
            status: 'searching',
            ping_cap_respected: userMaxRtt !== null,
            max_rtt_ms: userMaxRtt,
          };
        }

        const [opponent] = this.searchQueue.splice(idx, 1);
        const oppAcct = this.identityService.accounts.get(opponent.account_id);
        const topology = criteria.topology ?? opponent.criteria.topology ?? Topology.PEER_TO_PEER_FULL_MESH;
        const pairRtt = Math.max(estimatedRtt, opponent.estimatedRtt ?? 25);

        const session = this._buildSession({
          mode_id: criteria.mode_id ?? 'standard',
          topology,
          voip_topology: criteria.voip_topology ?? VoipTopology.DISABLED,
          host_player_id: topology === Topology.PEER_HOSTED ? opponent.account_id : null,
          max_players: criteria.team_size ? criteria.team_size * 2 : 2,
          allow_relay: criteria.allow_relay !== false,
          enable_tunnel: Boolean(criteria.enable_tunnel),
          players: [
            {
              player_id: oppAcct.account_id,
              persona_id: oppAcct.persona_id,
              platform_id: oppAcct.platform_id,
              team_id: 0,
              role_slot: 0,
              conn_group_id: opponent.conn_group_id,
              endpoint: opponent.endpoint,
              connection_state: 'connecting',
            },
            {
              player_id: acct.account_id,
              persona_id: acct.persona_id,
              platform_id: acct.platform_id,
              team_id: 1,
              role_slot: 0,
              conn_group_id: connGroupId,
              endpoint,
              connection_state: 'connecting',
            },
          ],
        });

        session.pre_match_preview = {
          topology: session.topology === Topology.PEER_TO_PEER_FULL_MESH || session.topology === Topology.PEER_TO_PEER_PARTIAL_MESH
            ? 'direct_p2p'
            : session.topology,
          ping_site_alias: criteria.ping_site_alias ?? opponent.criteria.ping_site_alias ?? 'default',
          region: criteria.region ?? 'default',
          estimated_rtt_ms: pairRtt,
          jitter_ms: criteria.jitter_ms ?? 5,
          packet_loss_pct: criteria.packet_loss_pct ?? 0,
          nat_type: criteria.nat_type ?? 'unknown',
          meets_user_ping_cap: userMaxRtt === null || pairRtt <= userMaxRtt,
        };

        const setupDelay = Math.max(opponent.delaySetupMs, params.delay_setup_ms ?? 0);
        if (setupDelay > 0) {
          setTimeout(() => {
            this._notifySession(session, 'session.setup', { session });
          }, setupDelay);
        } else {
          this._notifySession(session, 'session.setup', { session });
        }

        return { status: 'matched', session_id: session.session_id };
      }

      case 'matchmaking.cancel': {
        const acct = this._requireAuth(rpc, getAuth, msg);
        this._removeFromQueue(acct.account_id);
        return { status: 'cancelled' };
      }

      case 'session.create': {
        const acct = this._requireAuth(rpc, getAuth, msg);
        const session = this._buildSession({
          ...params,
          host_player_id: params.topology === Topology.PEER_HOSTED ? acct.account_id : null,
          players: [
            {
              player_id: acct.account_id,
              persona_id: acct.persona_id,
              platform_id: acct.platform_id,
              team_id: 0,
              role_slot: 0,
              conn_group_id: params.conn_group_id ?? `cg_${acct.account_id}`,
              endpoint: params.endpoint ?? null,
              connection_state: 'connected',
            },
          ],
        });
        return { session };
      }

      case 'session.join': {
        const acct = this._requireAuth(rpc, getAuth, msg);
        const session = this.sessions.get(params.session_id);
        if (!session) throw new MultiplayerError(ErrorCode.SESSION_NOT_FOUND, 'Session not found');
        if (session.players.length >= session.max_players) {
          throw new MultiplayerError(ErrorCode.CONNECTION_FAILED, 'Session is full');
        }
        // Check cross-play compatibility against all existing members
        for (const existing of session.players) {
          const existingAcct = this.identityService.accounts.get(existing.player_id);
          if (!existingAcct) continue;
          const compatible = this._areCrossplayCompatible(
            acct,
            params.crossplay_policy ?? (acct.crossplay_opt_in === 'enabled' ? CrossplayPolicy.ALLOW_CROSS : CrossplayPolicy.MUST_MATCH),
            existingAcct,
            existingAcct.crossplay_opt_in === 'enabled' ? CrossplayPolicy.ALLOW_CROSS : CrossplayPolicy.MUST_MATCH,
          );
          if (!compatible) {
            throw new MultiplayerError(
              ErrorCode.CROSSPLAY_MISMATCH,
              'Cannot join session due to cross-platform setting mismatch',
              { joiner_platform: acct.platform_id, host_platform: existingAcct.platform_id },
            );
          }
        }
        const player = {
          player_id: acct.account_id,
          persona_id: acct.persona_id,
          platform_id: acct.platform_id,
          team_id: session.players.length % 2,
          role_slot: Math.floor(session.players.length / 2),
          conn_group_id: params.conn_group_id ?? `cg_${acct.account_id}`,
          endpoint: params.endpoint ?? null,
          connection_state: 'connecting',
        };
        session.players.push(player);
        this._notifySession(session, 'session.playerJoined', { player, players: session.players });
        return { session };
      }

      case 'session.leave': {
        const acct = this._requireAuth(rpc, getAuth, msg);
        const session = this.sessions.get(params.session_id);
        if (!session) return { status: 'gone' };
        session.players = session.players.filter((p) => p.player_id !== acct.account_id);
        if (session.players.length === 0) {
          this.sessions.delete(session.session_id);
          this.arbitrators.delete(session.session_id);
          return { status: 'destroyed' };
        }
        this._notifySession(session, 'session.playerLeft', { player_id: acct.account_id, players: session.players });
        return { status: 'left' };
      }

      case 'session.hostDropped': {
        const session = this.sessions.get(params.session_id);
        if (!session) throw new MultiplayerError(ErrorCode.SESSION_NOT_FOUND, 'Session not found');
        const oldHost = session.host_player_id;
        session.players = session.players.filter((p) => p.player_id !== oldHost);
        const hasArbitrator = Boolean(this.arbitrators.getState(session.session_id));
        if (session.topology === Topology.PEER_HOSTED && session.players.length > 0 && params.allow_migration !== false) {
          if (hasArbitrator) {
            const handoff = this.arbitrators.handoff({
              session_id: session.session_id,
              candidates: session.players.map((p) => p.player_id),
              elapsed_ms: params.handoff_elapsed_ms ?? 0,
              preferred_successor_id: params.preferred_successor_id ?? null,
            });
            if (!handoff.handed_off) {
              session.state = TerminationReason.HOST_FAILED;
              this._notifySession(session, 'session.ended', {
                reason: TerminationReason.HOST_FAILED,
                error_code: handoff.error_code,
              });
              this.sessions.delete(session.session_id);
              this.arbitrators.delete(session.session_id);
              return {
                migrated: false,
                reason: TerminationReason.HOST_FAILED,
                error_code: handoff.error_code,
                arbitrator_state: handoff.state,
              };
            }
            const newHostId = handoff.state.arbitrator_player_id;
            session.host_player_id = newHostId;
            this._notifySession(session, 'arbitrator.handoff', handoff.handoff_event);
            this._notifySession(session, 'session.hostMigration', {
              old_host_id: oldHost,
              new_host_id: newHostId,
              players: session.players,
              arbitrator_handoff: handoff.handoff_event,
            });
            return {
              migrated: true,
              new_host_id: newHostId,
              arbitrator_handoff: handoff.handoff_event,
            };
          }

          const newHost = session.players[0];
          session.host_player_id = newHost.player_id;
          this._notifySession(session, 'session.hostMigration', {
            old_host_id: oldHost,
            new_host_id: newHost.player_id,
            players: session.players,
          });
          return { migrated: true, new_host_id: newHost.player_id };
        }
        session.state = TerminationReason.HOST_FAILED;
        this._notifySession(session, 'session.ended', { reason: TerminationReason.HOST_FAILED });
        this.sessions.delete(session.session_id);
        this.arbitrators.delete(session.session_id);
        return { migrated: false, reason: TerminationReason.HOST_FAILED };
      }

      case 'session.migrationStatus': {
        this._requireAuth(rpc, getAuth, msg);
        const session = this.sessions.get(params.session_id);
        if (!session) return { ok: false };
        this._notifySession(session, 'session.migrationUpdated', params);
        return { ok: true };
      }

      case 'session.issueResumeToken': {
        const acct = this._requireAuth(rpc, getAuth, msg);
        const session = this.sessions.get(params.session_id);
        if (!session) throw new MultiplayerError(ErrorCode.SESSION_NOT_FOUND, 'Session not found');
        const resume_token = `rsm_${crypto.randomBytes(12).toString('hex')}`;
        const ttl = params.ttl_ms ?? DEFAULT_CONFIG.reconnectGraceWindowMs;
        const expires_at_utc = Date.now() + ttl;
        this.resumeTokens.set(resume_token, {
          session_id: session.session_id,
          player_id: acct.account_id,
          expires_at_utc,
          used: false,
        });
        return { resume_token, session_id: session.session_id, expires_at_utc };
      }

      case 'session.saveSnapshot': {
        this._requireAuth(rpc, getAuth, msg);
        const session = this.sessions.get(params.session_id);
        if (!session) throw new MultiplayerError(ErrorCode.SESSION_NOT_FOUND, 'Session not found');
        this.sessionSnapshots.set(session.session_id, {
          snapshot_frame: params.snapshot_frame,
          snapshot_checksum: params.snapshot_checksum,
          snapshot_bytes: params.snapshot_bytes,
          trailing_inputs: params.trailing_inputs ?? [],
        });
        return { saved: true, snapshot_frame: params.snapshot_frame };
      }

      case 'session.reconnect': {
        const acct = this._requireAuth(rpc, getAuth, msg);
        const entry = this.resumeTokens.get(params.resume_token);
        if (!entry || entry.used || entry.player_id !== acct.account_id || entry.session_id !== params.session_id) {
          throw new MultiplayerError(ErrorCode.RESUME_TOKEN_INVALID, 'Resume token is invalid or already used');
        }
        if (Date.now() >= entry.expires_at_utc) {
          throw new MultiplayerError(ErrorCode.RESUME_TOKEN_INVALID, 'Resume token has expired');
        }
        const session = this.sessions.get(params.session_id);
        if (!session) throw new MultiplayerError(ErrorCode.SESSION_NOT_FOUND, 'Session no longer exists');
        const snapshot = this.sessionSnapshots.get(session.session_id) ?? null;
        if (params.expected_checksum && snapshot && snapshot.snapshot_checksum !== params.expected_checksum) {
          throw new MultiplayerError(ErrorCode.SNAPSHOT_CHECKSUM_MISMATCH, 'Snapshot checksum mismatch');
        }
        entry.used = true;
        return { session, snapshot };
      }

      case 'report.submit': {
        const acct = this._requireAuth(rpc, getAuth, msg);
        const rawReport = params.report;
        const env = rawReport.common_envelope ?? null;
        const report = env
          ? {
              ...rawReport,
              reporting_id: rawReport.reporting_id ?? env.reporting_id,
              mode_schema_type: rawReport.mode_schema_type ?? env.mode_schema_type ?? 'standard',
              termination_reason: rawReport.termination_reason ?? env.termination_reason ?? TerminationReason.COMPLETED,
              player_reports: rawReport.player_reports ?? env.player_reports ?? [],
              checkpoint_hash: rawReport.checkpoint_hash ?? env.checkpoint_hash ?? null,
              desync_id: rawReport.desync_id ?? env.desync_id ?? null,
            }
          : rawReport;
        const key = `${report.reporting_id}:${acct.account_id}`;
        if (this.reports.has(key)) {
          return { status: 'duplicate_ignored', reporting_id: report.reporting_id };
        }
        const stored = { ...report, submitted_by: acct.account_id, received_at_utc: Date.now() };
        this.reports.set(key, stored);

        if (!this.reportGroups.has(report.reporting_id)) {
          this.reportGroups.set(report.reporting_id, {
            reports: new Map(),
            verification_status: VerificationStatus.PENDING,
            credited: false,
            mode_id: report.mode_schema_type ?? 'standard',
            player_scores: new Map(),
          });
        }
        const group = this.reportGroups.get(report.reporting_id);
        group.reports.set(acct.account_id, stored);

        // Compare peer reports & checkpoint hashes for disputes (FR-55, FR-56)
        const allReports = [...group.reports.values()];
        const hasConflict = allReports.length >= 2 && allReports.some((r) => {
          const scoreSigA = JSON.stringify((r.player_reports ?? []).map((p) => [p.player_id, p.score]).sort());
          const scoreSigB = JSON.stringify((allReports[0].player_reports ?? []).map((p) => [p.player_id, p.score]).sort());
          const hashConflict = r.checkpoint_hash && allReports[0].checkpoint_hash && r.checkpoint_hash !== allReports[0].checkpoint_hash;
          return scoreSigA !== scoreSigB || hashConflict;
        });

        const modeId = report.mode_schema_type ?? 'standard';
        if (!this.leaderboards.has(modeId)) this.leaderboards.set(modeId, new Map());
        const board = this.leaderboards.get(modeId);

        if (hasConflict) {
          // Roll back any provisional credit and mark disputed
          if (group.credited) {
            for (const [pid, delta] of group.player_scores.entries()) {
              board.set(pid, (board.get(pid) ?? 0) - delta);
            }
            group.credited = false;
          }
          group.verification_status = VerificationStatus.DISPUTED;
          return {
            status: VerificationStatus.DISPUTED,
            verification_status: VerificationStatus.DISPUTED,
            reporting_id: report.reporting_id,
          };
        }

        if (report.termination_reason !== TerminationReason.DESYNC) {
          if (!group.credited) {
            for (const pr of report.player_reports ?? []) {
              const delta = pr.score ?? 0;
              board.set(pr.player_id, (board.get(pr.player_id) ?? 0) + delta);
              group.player_scores.set(pr.player_id, delta);
            }
            group.credited = true;
          }
          group.verification_status = allReports.length >= 2
            ? VerificationStatus.VERIFIED
            : VerificationStatus.PENDING;
        }
        return {
          status: 'accepted',
          verification_status: group.verification_status,
          reporting_id: report.reporting_id,
        };
      }

      case 'telemetry.upload': {
        this.telemetryEvents.push(...(params.events ?? []));
        return { accepted: (params.events ?? []).length };
      }

      case 'desync.upload': {
        this.desyncRecords.push(params.record);
        return { status: 'recorded', desync_id: params.record?.desync_id };
      }

      default:
        throw new MultiplayerError(ErrorCode.UNKNOWN_METHOD, `Unknown RPC method: ${method}`);
    }
  }
}
