import { ArbitratorPhase, DEFAULT_CONFIG, ErrorCode, TerminationReason } from './constants.mjs';
import { MultiplayerError } from './errors.mjs';

function cloneState(state) {
  return {
    ...state,
    group_attributes: { ...state.group_attributes },
    player_attributes: structuredClone(state.player_attributes),
    session_attributes: { ...state.session_attributes },
  };
}

/**
 * Deterministic pre-game LobbyArbitrator state machine with monotonic epochs
 * and host-migration handoff (FR-61, FR-62, spec §5.10).
 */
export class LobbyArbitratorManager {
  constructor({
    clock = () => Date.now(),
    defaultTimeoutMs = DEFAULT_CONFIG.arbitrationTimeoutMs,
  } = {}) {
    this.clock = clock;
    this.defaultTimeoutMs = defaultTimeoutMs;
    this.states = new Map(); // session_id -> LobbyArbitratorState
  }

  initialize({
    session_id,
    arbitrator_player_id,
    arbitration_timeout_ms = this.defaultTimeoutMs,
    group_attributes = {},
    player_attributes = {},
    session_attributes = {},
    default_formation_id = null,
    tactic_preset_id = null,
  }) {
    const state = {
      session_id,
      arbitrator_player_id,
      state_epoch: 1,
      status: ArbitratorPhase.NEGOTIATING,
      arbitration_timeout_ms,
      group_attributes: { ...group_attributes },
      player_attributes: structuredClone(player_attributes),
      session_attributes: { ...session_attributes },
      default_formation_id,
      tactic_preset_id,
      previous_arbitrator_player_id: null,
      updated_at_utc: this.clock(),
    };
    this.states.set(session_id, state);
    return cloneState(state);
  }

  getState(session_id) {
    const state = this.states.get(session_id);
    return state ? cloneState(state) : null;
  }

  /**
   * Apply an authoritative arbitrator update for the session.
   * Rejects stale epochs (< current state_epoch) and unauthorized senders.
   */
  applyUpdate({
    session_id,
    sender_player_id = null,
    state_epoch = null,
    group_attributes = null,
    player_attributes = null,
    session_attributes = null,
    default_formation_id = undefined,
    tactic_preset_id = undefined,
    status = null,
  }) {
    const state = this.states.get(session_id);
    if (!state) {
      throw new MultiplayerError(ErrorCode.SESSION_NOT_FOUND, `No arbitrator state for session ${session_id}`, { session_id });
    }
    if (state_epoch != null && state_epoch < state.state_epoch) {
      throw new MultiplayerError(
        ErrorCode.ARBITRATOR_STALE_EPOCH,
        `Rejected stale arbitrator update (received epoch=${state_epoch}, current=${state.state_epoch})`,
        { session_id, received_epoch: state_epoch, current_epoch: state.state_epoch },
      );
    }
    if (sender_player_id && state.arbitrator_player_id && sender_player_id !== state.arbitrator_player_id) {
      throw new MultiplayerError(
        ErrorCode.ARBITRATOR_UNAUTHORIZED,
        `Player ${sender_player_id} is not the active LobbyArbitrator (${state.arbitrator_player_id})`,
        { session_id, sender_player_id, arbitrator_player_id: state.arbitrator_player_id },
      );
    }

    const nextEpoch = state_epoch != null
      ? Math.max(state.state_epoch + 1, state_epoch)
      : state.state_epoch + 1;

    if (group_attributes && typeof group_attributes === 'object') {
      state.group_attributes = { ...state.group_attributes, ...group_attributes };
    }
    if (player_attributes && typeof player_attributes === 'object') {
      for (const [playerId, attrs] of Object.entries(player_attributes)) {
        state.player_attributes[playerId] = {
          ...(state.player_attributes[playerId] ?? {}),
          ...attrs,
        };
      }
    }
    if (session_attributes && typeof session_attributes === 'object') {
      state.session_attributes = { ...state.session_attributes, ...session_attributes };
    }
    if (default_formation_id !== undefined) {
      state.default_formation_id = default_formation_id;
    }
    if (tactic_preset_id !== undefined) {
      state.tactic_preset_id = tactic_preset_id;
    }
    if (status && Object.values(ArbitratorPhase).includes(status)) {
      state.status = status;
    }

    state.state_epoch = nextEpoch;
    state.updated_at_utc = this.clock();
    return cloneState(state);
  }

  /**
   * Client-side monotonic replication helper: discards updates older than current state_epoch.
   */
  applyIncomingState(incomingState) {
    if (!incomingState?.session_id) {
      return { accepted: false, discarded: true, reason: 'invalid_state', state: null };
    }
    const current = this.states.get(incomingState.session_id);
    if (current && incomingState.state_epoch < current.state_epoch) {
      return {
        accepted: false,
        discarded: true,
        reason: 'stale_epoch',
        current_epoch: current.state_epoch,
        incoming_epoch: incomingState.state_epoch,
        state: cloneState(current),
      };
    }
    const stored = cloneState(incomingState);
    this.states.set(incomingState.session_id, stored);
    return { accepted: true, discarded: false, reason: null, state: cloneState(stored) };
  }

  /**
   * Promotes an eligible successor host to LobbyArbitrator during peer-hosted migration (FR-62).
   * Fails gracefully with TerminationReason.HOST_FAILED when no candidate exists or timeout expires.
   */
  handoff({
    session_id,
    candidates = [],
    elapsed_ms = 0,
    preferred_successor_id = null,
  }) {
    const state = this.states.get(session_id);
    if (!state) {
      return {
        handed_off: false,
        reason: TerminationReason.HOST_FAILED,
        error_code: ErrorCode.SESSION_NOT_FOUND,
        state: null,
      };
    }

    const previousId = state.arbitrator_player_id;
    state.previous_arbitrator_player_id = previousId;
    state.status = ArbitratorPhase.MIGRATING;

    const eligible = candidates.filter((id) => id && id !== previousId);
    if (eligible.length === 0) {
      state.status = ArbitratorPhase.TIMED_OUT;
      state.updated_at_utc = this.clock();
      return {
        handed_off: false,
        reason: TerminationReason.HOST_FAILED,
        error_code: ErrorCode.HOST_MIGRATION_FAILED,
        state: cloneState(state),
      };
    }

    if (elapsed_ms > state.arbitration_timeout_ms) {
      state.status = ArbitratorPhase.TIMED_OUT;
      state.updated_at_utc = this.clock();
      return {
        handed_off: false,
        reason: TerminationReason.HOST_FAILED,
        error_code: ErrorCode.ARBITRATOR_TIMEOUT,
        state: cloneState(state),
      };
    }

    const successorId = preferred_successor_id && eligible.includes(preferred_successor_id)
      ? preferred_successor_id
      : eligible[0];

    state.arbitrator_player_id = successorId;
    state.state_epoch += 1;
    state.status = ArbitratorPhase.READY;
    state.updated_at_utc = this.clock();

    const snapshot = cloneState(state);
    return {
      handed_off: true,
      reason: null,
      error_code: null,
      handoff_event: {
        session_id,
        previous_arbitrator_player_id: previousId,
        new_arbitrator_player_id: successorId,
        state_epoch: snapshot.state_epoch,
        arbitrator_state: snapshot,
      },
      state: snapshot,
    };
  }

  delete(session_id) {
    this.states.delete(session_id);
  }
}
