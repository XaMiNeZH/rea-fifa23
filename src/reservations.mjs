import crypto from 'node:crypto';
import { DEFAULT_CONFIG, ErrorCode, LeaseState, LeaseType } from './constants.mjs';
import { MultiplayerError } from './errors.mjs';

const HOLDING_STATES = new Set([LeaseState.ACTIVE, LeaseState.TRANSFERRED]);

/**
 * Atomic ReservationLease manager for party/club/co-op join seats and
 * dropped-player disconnect grace reservations (FR-60, spec §5.10).
 */
export class ReservationLeaseManager {
  constructor({
    clock = () => Date.now(),
    sessionValidator = null,
    defaultJoinTtlMs = DEFAULT_CONFIG.joinLeaseTtlMs,
    defaultDisconnectTtlMs = DEFAULT_CONFIG.disconnectLeaseTtlMs,
    onExpired = null,
  } = {}) {
    this.clock = clock;
    this.sessionValidator = sessionValidator;
    this.defaultJoinTtlMs = defaultJoinTtlMs;
    this.defaultDisconnectTtlMs = defaultDisconnectTtlMs;
    this.onExpired = onExpired;
    this.leases = new Map(); // lease_id -> ReservationLease
  }

  _assertSessionValid(sessionId) {
    if (!sessionId || typeof sessionId !== 'string') {
      throw new MultiplayerError(ErrorCode.LEASE_INVALID_SESSION, 'Invalid session ID for reservation lease', { session_id: sessionId });
    }
    if (this.sessionValidator && !this.sessionValidator(sessionId)) {
      throw new MultiplayerError(ErrorCode.LEASE_INVALID_SESSION, `Session does not exist: ${sessionId}`, { session_id: sessionId });
    }
  }

  _snapshot(lease) {
    return { ...lease };
  }

  _findHoldingByOwner(sessionId, ownerPlayerId) {
    for (const lease of this.leases.values()) {
      if (
        lease.session_id === sessionId
        && lease.owner_player_id === ownerPlayerId
        && HOLDING_STATES.has(lease.status)
      ) {
        return lease;
      }
    }
    return null;
  }

  _findHoldingBySlot(sessionId, seatSlot) {
    if (seatSlot == null) return null;
    for (const lease of this.leases.values()) {
      if (
        lease.session_id === sessionId
        && lease.seat_slot === seatSlot
        && HOLDING_STATES.has(lease.status)
      ) {
        return lease;
      }
    }
    return null;
  }

  expireStale(now = this.clock()) {
    const expired = [];
    for (const lease of this.leases.values()) {
      if (HOLDING_STATES.has(lease.status) && now >= lease.expires_at_utc) {
        lease.status = LeaseState.EXPIRED;
        const copy = this._snapshot(lease);
        expired.push(copy);
        this.onExpired?.(copy);
      }
    }
    return expired;
  }

  createJoinLease({
    session_id,
    owner_player_id,
    seat_slot,
    group_id = null,
    join_ttl_ms = this.defaultJoinTtlMs,
    disconnect_ttl_ms = this.defaultDisconnectTtlMs,
    max_players = null,
    occupied_count = 0,
  }) {
    const now = this.clock();
    this.expireStale(now);
    this._assertSessionValid(session_id);

    if (this._findHoldingByOwner(session_id, owner_player_id)) {
      throw new MultiplayerError(
        ErrorCode.LEASE_ALREADY_EXISTS,
        `Active reservation already exists for player ${owner_player_id} in session ${session_id}`,
        { session_id, owner_player_id },
      );
    }

    if (this._findHoldingBySlot(session_id, seat_slot)) {
      throw new MultiplayerError(
        ErrorCode.LEASE_ALREADY_EXISTS,
        `Seat slot ${seat_slot} is already reserved in session ${session_id}`,
        { session_id, seat_slot },
      );
    }

    if (max_players != null) {
      const held = this.getActiveCapacityCount(session_id, now);
      if (occupied_count + held >= max_players) {
        throw new MultiplayerError(
          ErrorCode.LEASE_TRANSFER_REJECTED,
          `Session ${session_id} has no available capacity for reservation`,
          { session_id, max_players, occupied_count, reserved_count: held },
        );
      }
    }

    const lease = {
      lease_id: `lse_${crypto.randomBytes(6).toString('hex')}`,
      session_id,
      reservation_type: LeaseType.JOIN,
      owner_player_id,
      seat_slot,
      group_id: group_id ?? null,
      status: LeaseState.ACTIVE,
      created_at_utc: now,
      expires_at_utc: now + join_ttl_ms,
      transferred_from_player_id: null,
      transferred_to_player_id: null,
      join_ttl_ms,
      disconnect_ttl_ms,
    };

    this.leases.set(lease.lease_id, lease);
    return this._snapshot(lease);
  }

  convertToDisconnectLease({
    lease_id = null,
    session_id,
    player_id,
    seat_slot = 0,
    group_id = null,
    join_ttl_ms = this.defaultJoinTtlMs,
    disconnect_ttl_ms = this.defaultDisconnectTtlMs,
  }) {
    const now = this.clock();
    this.expireStale(now);
    this._assertSessionValid(session_id);

    let existing = lease_id ? this.leases.get(lease_id) : null;
    if (!existing) {
      for (const candidate of this.leases.values()) {
        if (
          candidate.session_id === session_id
          && candidate.owner_player_id === player_id
          && (HOLDING_STATES.has(candidate.status) || candidate.status === LeaseState.CLAIMED)
        ) {
          existing = candidate;
          break;
        }
      }
    }

    if (existing) {
      if (existing.session_id !== session_id) {
        throw new MultiplayerError(ErrorCode.LEASE_INVALID_SESSION, 'Lease does not belong to session', {
          lease_id: existing.lease_id,
          session_id,
        });
      }
      existing.reservation_type = LeaseType.DISCONNECT;
      existing.status = LeaseState.ACTIVE;
      existing.disconnect_ttl_ms = disconnect_ttl_ms;
      existing.expires_at_utc = now + disconnect_ttl_ms;
      return this._snapshot(existing);
    }

    if (this._findHoldingBySlot(session_id, seat_slot)) {
      throw new MultiplayerError(
        ErrorCode.LEASE_ALREADY_EXISTS,
        `Seat slot ${seat_slot} is already reserved in session ${session_id}`,
        { session_id, seat_slot },
      );
    }

    const lease = {
      lease_id: `lse_${crypto.randomBytes(6).toString('hex')}`,
      session_id,
      reservation_type: LeaseType.DISCONNECT,
      owner_player_id: player_id,
      seat_slot,
      group_id: group_id ?? null,
      status: LeaseState.ACTIVE,
      created_at_utc: now,
      expires_at_utc: now + disconnect_ttl_ms,
      transferred_from_player_id: null,
      transferred_to_player_id: null,
      join_ttl_ms,
      disconnect_ttl_ms,
    };

    this.leases.set(lease.lease_id, lease);
    return this._snapshot(lease);
  }

  claimLease({ lease_id, session_id = null, player_id }) {
    const now = this.clock();
    this.expireStale(now);

    const lease = this.leases.get(lease_id);
    if (!lease) {
      throw new MultiplayerError(ErrorCode.LEASE_NOT_FOUND, `Reservation lease not found: ${lease_id}`, { lease_id });
    }
    if (session_id && lease.session_id !== session_id) {
      throw new MultiplayerError(ErrorCode.LEASE_INVALID_SESSION, 'Reservation lease session mismatch', {
        lease_id,
        expected_session_id: lease.session_id,
        session_id,
      });
    }
    if (lease.status === LeaseState.EXPIRED) {
      throw new MultiplayerError(ErrorCode.LEASE_EXPIRED, `Reservation lease expired: ${lease_id}`, { lease_id });
    }
    if (!HOLDING_STATES.has(lease.status)) {
      throw new MultiplayerError(ErrorCode.LEASE_NOT_FOUND, `Reservation lease is no longer claimable (status=${lease.status})`, {
        lease_id,
        status: lease.status,
      });
    }
    if (lease.owner_player_id !== player_id) {
      throw new MultiplayerError(ErrorCode.LEASE_TRANSFER_REJECTED, 'Reservation lease belongs to another player', {
        lease_id,
        owner_player_id: lease.owner_player_id,
        player_id,
      });
    }

    lease.status = LeaseState.CLAIMED;
    return this._snapshot(lease);
  }

  /**
   * Atomically transfers an active lease to a replacement player.
   * On any validation or eligibility failure, the original lease remains intact.
   */
  transferLease({
    lease_id,
    to_player_id,
    eligibilityCheck = null,
    releaseOnIneligible = false,
  }) {
    const now = this.clock();
    this.expireStale(now);

    const lease = this.leases.get(lease_id);
    if (!lease) {
      throw new MultiplayerError(ErrorCode.LEASE_NOT_FOUND, `Reservation lease not found: ${lease_id}`, { lease_id });
    }
    if (lease.status === LeaseState.EXPIRED) {
      throw new MultiplayerError(ErrorCode.LEASE_EXPIRED, `Reservation lease expired: ${lease_id}`, { lease_id });
    }
    if (!HOLDING_STATES.has(lease.status)) {
      throw new MultiplayerError(
        ErrorCode.LEASE_TRANSFER_REJECTED,
        `Cannot transfer lease in status=${lease.status}`,
        { lease_id, status: lease.status },
      );
    }
    if (!to_player_id || typeof to_player_id !== 'string') {
      throw new MultiplayerError(ErrorCode.LEASE_TRANSFER_REJECTED, 'Invalid transfer target player ID', { lease_id });
    }
    if (this._findHoldingByOwner(lease.session_id, to_player_id)) {
      throw new MultiplayerError(
        ErrorCode.LEASE_ALREADY_EXISTS,
        `Target player ${to_player_id} already holds an active lease in session ${lease.session_id}`,
        { lease_id, session_id: lease.session_id, to_player_id },
      );
    }

    if (typeof eligibilityCheck === 'function') {
      const verdict = eligibilityCheck(to_player_id, this._snapshot(lease));
      const allowed = typeof verdict === 'boolean' ? verdict : Boolean(verdict?.allowed);
      if (!allowed) {
        if (releaseOnIneligible) {
          lease.status = LeaseState.RELEASED;
        }
        throw new MultiplayerError(
          ErrorCode.LEASE_TRANSFER_REJECTED,
          verdict?.reason ?? `Target player ${to_player_id} is not eligible for lease transfer`,
          {
            lease_id,
            to_player_id,
            reason: verdict?.reason ?? 'ineligible',
            compatibility_result: verdict?.compatibility_result ?? null,
          },
        );
      }
    }

    // Atomic owner swap
    lease.transferred_from_player_id = lease.owner_player_id;
    lease.transferred_to_player_id = to_player_id;
    lease.owner_player_id = to_player_id;
    lease.status = LeaseState.TRANSFERRED;
    return this._snapshot(lease);
  }

  releaseLease(lease_id) {
    const now = this.clock();
    this.expireStale(now);

    const lease = this.leases.get(lease_id);
    if (!lease) {
      throw new MultiplayerError(ErrorCode.LEASE_NOT_FOUND, `Reservation lease not found: ${lease_id}`, { lease_id });
    }
    if (lease.status !== LeaseState.EXPIRED) {
      lease.status = LeaseState.RELEASED;
    }
    return this._snapshot(lease);
  }

  getLease(lease_id) {
    this.expireStale();
    const lease = this.leases.get(lease_id);
    return lease ? this._snapshot(lease) : null;
  }

  getSessionLeases(session_id, { includeInactive = false } = {}) {
    this.expireStale();
    const out = [];
    for (const lease of this.leases.values()) {
      if (lease.session_id !== session_id) continue;
      if (includeInactive || HOLDING_STATES.has(lease.status)) {
        out.push(this._snapshot(lease));
      }
    }
    return out;
  }

  getActiveCapacityCount(session_id, now = this.clock()) {
    this.expireStale(now);
    let count = 0;
    for (const lease of this.leases.values()) {
      if (lease.session_id === session_id && HOLDING_STATES.has(lease.status)) {
        count += 1;
      }
    }
    return count;
  }
}
