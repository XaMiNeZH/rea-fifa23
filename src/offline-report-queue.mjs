import crypto from 'node:crypto';
import {
  DEFAULT_CONFIG,
  MATCH_REPORT_SCHEMA_VERSION,
  TerminationReason,
} from './constants.mjs';

/**
 * Build a versioned extensible match report envelope (FR-67, spec §5.10).
 * Keeps common settlement fields in `common_envelope` and mode-specific fields in `mode_extension`.
 */
export function buildMatchReportEnvelope({
  reporting_id,
  player_id,
  schema_version = MATCH_REPORT_SCHEMA_VERSION,
  mode_schema_type = 'standard',
  termination_reason = TerminationReason.COMPLETED,
  match_duration_s = 0,
  roster = [],
  player_reports = [],
  base_player_metrics = {},
  mode_extension = {},
  desync_id = null,
  checkpoint_hash = null,
  priority = 1,
}) {
  const common_envelope = {
    schema_version,
    reporting_id,
    mode_schema_type,
    termination_reason,
    match_duration_s,
    roster: [...roster],
    player_reports: [...player_reports],
    base_player_metrics: { ...base_player_metrics },
    desync_id,
    checkpoint_hash,
    priority,
  };
  return {
    reporting_id,
    player_id,
    schema_version,
    mode_schema_type,
    common_envelope,
    mode_extension: { ...mode_extension },
    idempotency_key: `${reporting_id}:${player_id}`,
  };
}

function byteLengthOf(obj) {
  return Buffer.byteLength(JSON.stringify(obj), 'utf8');
}

/**
 * Bounded local offline match report queue with deterministic eviction,
 * corrupt-entry quarantine, and idempotent replay (FR-68, spec §5.10).
 */
export class OfflineReportQueue {
  constructor({
    maxEntries = DEFAULT_CONFIG.offlineReportMaxEntries,
    maxBytes = DEFAULT_CONFIG.offlineReportMaxBytes,
    maxAttempts = DEFAULT_CONFIG.offlineReportMaxAttempts,
    retryBaseDelayMs = 50,
    clock = () => Date.now(),
    onOverflow = null,
  } = {}) {
    this.maxEntries = maxEntries;
    this.maxBytes = maxBytes;
    this.maxAttempts = maxAttempts;
    this.retryBaseDelayMs = retryBaseDelayMs;
    this.clock = clock;
    this.onOverflow = onOverflow;

    this.entries = []; // OfflineQueuedReport[]
    this.quarantined = [];
    this.evictedCount = 0;
    this.corruptDroppedCount = 0;
    this.replayedCount = 0;
    this.deduplicatedCount = 0;
    this.overflowEvents = [];
  }

  getTotalBytes() {
    let total = 0;
    for (const entry of this.entries) total += entry.payload_bytes;
    return total;
  }

  _pickEvictionIndex() {
    // Deterministic eviction: lowest priority first, tie-break oldest enqueued_at_utc, then lowest queue index.
    let victimIdx = 0;
    for (let i = 1; i < this.entries.length; i += 1) {
      const a = this.entries[victimIdx];
      const b = this.entries[i];
      const prioA = a.common_envelope?.priority ?? 1;
      const prioB = b.common_envelope?.priority ?? 1;
      if (prioB < prioA || (prioB === prioA && b.enqueued_at_utc < a.enqueued_at_utc)) {
        victimIdx = i;
      }
    }
    return victimIdx;
  }

  _enforceBounds(incomingBytes = 0) {
    while (
      this.entries.length > 0
      && (this.entries.length >= this.maxEntries || (this.getTotalBytes() + incomingBytes) > this.maxBytes)
    ) {
      const idx = this._pickEvictionIndex();
      const [evicted] = this.entries.splice(idx, 1);
      this.evictedCount += 1;
      const evt = {
        reason: this.entries.length + 1 >= this.maxEntries ? 'max_entries' : 'max_bytes',
        evicted_queue_id: evicted.queue_id,
        evicted_idempotency_key: evicted.idempotency_key,
        priority: evicted.common_envelope?.priority ?? 1,
        timestamp_utc: this.clock(),
      };
      this.overflowEvents.push(evt);
      this.onOverflow?.(evt);
    }
  }

  /**
   * Safely parse and ingest a raw JSON string from persistent storage.
   * Corrupt/unparseable entries are quarantined without throwing or blocking boot.
   */
  ingestRaw(rawJson) {
    try {
      const parsed = JSON.parse(rawJson);
      if (!parsed || typeof parsed !== 'object' || !parsed.reporting_id || !parsed.player_id) {
        throw new Error('Missing required report envelope identifiers');
      }
      return { ok: true, entry: this.enqueue(parsed) };
    } catch (err) {
      this.corruptDroppedCount += 1;
      const record = { raw: String(rawJson), error: err.message, quarantined_at_utc: this.clock() };
      this.quarantined.push(record);
      return { ok: false, quarantined: true, error: err.message };
    }
  }

  enqueue(input) {
    const now = this.clock();
    const reporting_id = input.reporting_id;
    const player_id = input.player_id;
    if (!reporting_id || !player_id) {
      this.corruptDroppedCount += 1;
      this.quarantined.push({ raw: input, error: 'Missing reporting_id or player_id', quarantined_at_utc: now });
      return null;
    }

    const idempotency_key = input.idempotency_key ?? `${reporting_id}:${player_id}`;
    const existing = this.entries.find((e) => e.idempotency_key === idempotency_key);
    if (existing) {
      this.deduplicatedCount += 1;
      return { ...existing };
    }

    const schema_version = input.schema_version ?? MATCH_REPORT_SCHEMA_VERSION;
    const mode_schema_type = input.mode_schema_type ?? input.common_envelope?.mode_schema_type ?? 'standard';
    const common_envelope = input.common_envelope
      ? { ...input.common_envelope }
      : {
          schema_version,
          reporting_id,
          mode_schema_type,
          termination_reason: input.termination_reason ?? TerminationReason.COMPLETED,
          match_duration_s: input.match_duration_s ?? 0,
          roster: [...(input.roster ?? [])],
          player_reports: [...(input.player_reports ?? [])],
          base_player_metrics: { ...(input.base_player_metrics ?? {}) },
          desync_id: input.desync_id ?? null,
          checkpoint_hash: input.checkpoint_hash ?? null,
          priority: input.priority ?? 1,
        };
    const mode_extension = { ...(input.mode_extension ?? {}) };

    const record = {
      queue_id: input.queue_id ?? `qr_${crypto.randomBytes(6).toString('hex')}`,
      reporting_id,
      player_id,
      schema_version,
      mode_schema_type,
      common_envelope,
      mode_extension,
      enqueued_at_utc: input.enqueued_at_utc ?? now,
      attempt_count: input.attempt_count ?? 0,
      max_attempts: input.max_attempts ?? this.maxAttempts,
      next_retry_at_utc: input.next_retry_at_utc ?? now,
      payload_bytes: 0,
      idempotency_key,
    };
    record.payload_bytes = byteLengthOf(record);

    if (record.payload_bytes > this.maxBytes) {
      this.evictedCount += 1;
      const evt = {
        reason: 'entry_exceeds_max_bytes',
        evicted_queue_id: record.queue_id,
        evicted_idempotency_key: record.idempotency_key,
        priority: common_envelope.priority ?? 1,
        timestamp_utc: now,
      };
      this.overflowEvents.push(evt);
      this.onOverflow?.(evt);
      return null;
    }

    this._enforceBounds(record.payload_bytes);
    this.entries.push(record);
    return { ...record };
  }

  /**
   * Replay eligible queued reports once online using idempotent submission.
   */
  async replay(submitFn, { now = this.clock(), ignoreBackoff = false } = {}) {
    const remaining = [];
    const results = [];

    for (const entry of this.entries) {
      if (!ignoreBackoff && now < entry.next_retry_at_utc) {
        remaining.push(entry);
        continue;
      }

      entry.attempt_count += 1;
      try {
        const res = await submitFn({ ...entry });
        this.replayedCount += 1;
        if (res?.status === 'duplicate_ignored') {
          this.deduplicatedCount += 1;
        }
        results.push({ queue_id: entry.queue_id, idempotency_key: entry.idempotency_key, ok: true, result: res });
      } catch (err) {
        if (entry.attempt_count < entry.max_attempts) {
          entry.next_retry_at_utc = now + this.retryBaseDelayMs * (2 ** (entry.attempt_count - 1));
          remaining.push(entry);
        } else {
          this.evictedCount += 1;
        }
        results.push({ queue_id: entry.queue_id, idempotency_key: entry.idempotency_key, ok: false, error: err.message });
      }
    }

    this.entries = remaining;
    return results;
  }

  getStats() {
    return {
      queued_count: this.entries.length,
      total_bytes: this.getTotalBytes(),
      max_entries: this.maxEntries,
      max_bytes: this.maxBytes,
      evicted_count: this.evictedCount,
      corrupt_dropped_count: this.corruptDroppedCount,
      replayed_count: this.replayedCount,
      deduplicated_count: this.deduplicatedCount,
      quarantined_count: this.quarantined.length,
      overflow_events: [...this.overflowEvents],
    };
  }
}

/**
 * Bounded disconnect-report wait timer for settlement near match end (FR-68).
 * Settles with available reports when the timer expires, and still reconciles
 * late-arriving peer reports idempotently by (reporting_id, player_id).
 */
export class DisconnectReportWaitTracker {
  constructor({ waitMs = DEFAULT_CONFIG.disconnectReportWaitMs, clock = () => Date.now() } = {}) {
    this.waitMs = waitMs;
    this.clock = clock;
    this.timer = null;
    this.reportingId = null;
    this.expectedPlayers = new Set();
    this.reports = new Map(); // `${reporting_id}:${player_id}` -> report
    this.settled = false;
    this.settledAtUtc = null;
    this.settlementReason = null;
    this.onSettle = null;
    this.lateReports = [];
  }

  start({ reporting_id, expected_players = [], initial_reports = [], onSettle = null }) {
    this.cancel();
    this.reportingId = reporting_id;
    this.expectedPlayers = new Set(expected_players);
    this.reports.clear();
    this.lateReports = [];
    this.settled = false;
    this.settledAtUtc = null;
    this.settlementReason = null;
    this.onSettle = onSettle;

    for (const r of initial_reports) {
      if (r?.player_id) {
        this.reports.set(`${reporting_id}:${r.player_id}`, r);
      }
    }

    if (this.expectedPlayers.size > 0 && this.reports.size >= this.expectedPlayers.size) {
      return this.settleNow('all_reports_received');
    }

    this.timer = setTimeout(() => {
      this.timer = null;
      this.settleNow('wait_timer_expired');
    }, this.waitMs);
    this.timer.unref?.();
    return { status: 'waiting', reporting_id, wait_ms: this.waitMs };
  }

  submitReport(report) {
    const key = `${report.reporting_id}:${report.player_id}`;
    if (this.reports.has(key)) {
      return { status: 'duplicate_ignored', idempotency_key: key, settled: this.settled };
    }
    this.reports.set(key, report);

    if (this.settled) {
      this.lateReports.push(report);
      return { status: 'late_reconciled', idempotency_key: key, settled: true };
    }

    if (this.expectedPlayers.size > 0 && this.reports.size >= this.expectedPlayers.size) {
      this.settleNow('all_reports_received');
    }
    return { status: 'accepted', idempotency_key: key, settled: this.settled };
  }

  settleNow(reason = 'manual') {
    if (this.settled) return this.getSummary();
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    this.settled = true;
    this.settledAtUtc = this.clock();
    this.settlementReason = reason;
    const summary = this.getSummary();
    this.onSettle?.(summary);
    return summary;
  }

  getSummary() {
    return {
      reporting_id: this.reportingId,
      settled: this.settled,
      settled_at_utc: this.settledAtUtc,
      settlement_reason: this.settlementReason,
      report_count: this.reports.size,
      late_report_count: this.lateReports.length,
      reports: [...this.reports.values()],
    };
  }

  cancel() {
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
  }
}
