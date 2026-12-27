import { DEFAULT_CONFIG, NetworkIndicatorLevel } from './constants.mjs';

const LEVEL_RANK = Object.freeze({
  [NetworkIndicatorLevel.GOOD]: 0,
  [NetworkIndicatorLevel.WARN]: 1,
  [NetworkIndicatorLevel.CRITICAL]: 2,
});

function median(values) {
  if (!values.length) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

export function createNetworkIndicatorConfig(input = {}) {
  return {
    sliding_window_samples: input.sliding_window_samples ?? DEFAULT_CONFIG.indicatorSlidingWindowSamples,
    window_range_ms: input.window_range_ms ?? DEFAULT_CONFIG.indicatorWindowRangeMs,
    ping_thresholds_ms: [...(input.ping_thresholds_ms ?? DEFAULT_CONFIG.indicatorPingThresholdsMs)],
    latency_variance_thresholds_ms: [...(input.latency_variance_thresholds_ms ?? DEFAULT_CONFIG.indicatorLatencyVarianceThresholdsMs)],
    packet_loss_thresholds_pct: [...(input.packet_loss_thresholds_pct ?? DEFAULT_CONFIG.indicatorPacketLossThresholdsPct)],
    instability_thresholds: [...(input.instability_thresholds ?? DEFAULT_CONFIG.indicatorInstabilityThresholds)],
    safe_zone_recovery_ratio: input.safe_zone_recovery_ratio ?? DEFAULT_CONFIG.indicatorSafeZoneRecoveryRatio,
    cooldown_ms: input.cooldown_ms ?? DEFAULT_CONFIG.indicatorCooldownMs,
    mode_disabled: Boolean(input.mode_disabled ?? false),
    killswitch_active: Boolean(input.killswitch_active ?? false),
    refresh_limit: input.refresh_limit ?? DEFAULT_CONFIG.qosRefreshLimit,
    refresh_frequency_s: input.refresh_frequency_s ?? Math.round(DEFAULT_CONFIG.qosRefreshFrequencyMs / 1000),
    latency_delta_threshold_ms: input.latency_delta_threshold_ms ?? DEFAULT_CONFIG.qosLatencyThresholdMs,
  };
}

/**
 * Hysteresis-aware sliding-window network quality indicator engine (FR-65, spec §5.10).
 * Suppresses brief single-sample spikes, enforces safe-zone recovery bands and cooldown
 * intervals between state transitions, and honors mode disable / remote killswitch flags
 * without interrupting underlying telemetry measurement.
 */
export class NetworkQualityIndicatorEngine {
  constructor(config = {}, { clock = () => Date.now() } = {}) {
    this.clock = clock;
    this.config = createNetworkIndicatorConfig(config);
    this.samples = [];
    this.underlyingLevel = NetworkIndicatorLevel.GOOD;
    this.lastTransitionMs = null;
    this.transitionCount = 0;
    this.lastMetrics = {
      ping_ms: 0,
      latency_variance_ms: 0,
      packet_loss_pct: 0,
      instability: 0,
    };
    this.telemetryHistory = [];
  }

  _prune(now) {
    const minTs = now - this.config.window_range_ms;
    this.samples = this.samples.filter((s) => s.timestamp_ms >= minTs);
    if (this.samples.length > this.config.sliding_window_samples) {
      this.samples = this.samples.slice(this.samples.length - this.config.sliding_window_samples);
    }
  }

  _computeWindowMetrics() {
    if (!this.samples.length) {
      return { ping_ms: 0, latency_variance_ms: 0, packet_loss_pct: 0, instability: 0 };
    }
    return {
      ping_ms: median(this.samples.map((s) => s.ping_ms)),
      latency_variance_ms: median(this.samples.map((s) => s.latency_variance_ms)),
      packet_loss_pct: median(this.samples.map((s) => s.packet_loss_pct)),
      instability: median(this.samples.map((s) => s.instability)),
    };
  }

  _metricSeverity(value, [warnThreshold, criticalThreshold], scale = 1) {
    if (value >= criticalThreshold * scale) return NetworkIndicatorLevel.CRITICAL;
    if (value >= warnThreshold * scale) return NetworkIndicatorLevel.WARN;
    return NetworkIndicatorLevel.GOOD;
  }

  _evaluateTargetLevel(metrics, scale = 1) {
    const levels = [
      this._metricSeverity(metrics.ping_ms, this.config.ping_thresholds_ms, scale),
      this._metricSeverity(metrics.latency_variance_ms, this.config.latency_variance_thresholds_ms, scale),
      this._metricSeverity(metrics.packet_loss_pct, this.config.packet_loss_thresholds_pct, scale),
      this._metricSeverity(metrics.instability, this.config.instability_thresholds, scale),
    ];
    let worst = NetworkIndicatorLevel.GOOD;
    for (const lvl of levels) {
      if (LEVEL_RANK[lvl] > LEVEL_RANK[worst]) worst = lvl;
    }
    return worst;
  }

  _elevatedCount(level) {
    let count = 0;
    for (const s of this.samples) {
      const sampleLevel = this._evaluateTargetLevel(s, 1);
      if (LEVEL_RANK[sampleLevel] >= LEVEL_RANK[level]) count += 1;
    }
    return count;
  }

  recordSample({
    ping_ms = 0,
    latency_variance_ms = 0,
    packet_loss_pct = 0,
    instability = 0,
    timestamp_ms = this.clock(),
  }) {
    const sample = { ping_ms, latency_variance_ms, packet_loss_pct, instability, timestamp_ms };
    this.samples.push(sample);
    this._prune(timestamp_ms);

    const metrics = this._computeWindowMetrics();
    this.lastMetrics = metrics;
    this.telemetryHistory.push({ ...metrics, timestamp_ms });

    const escalationCandidate = this._evaluateTargetLevel(metrics, 1);
    const cooldownElapsed = this.lastTransitionMs === null
      || (timestamp_ms - this.lastTransitionMs) >= this.config.cooldown_ms;

    if (LEVEL_RANK[escalationCandidate] > LEVEL_RANK[this.underlyingLevel]) {
      // Suppress isolated 1-sample spikes even with small windows
      if (this._elevatedCount(escalationCandidate) >= 2 && cooldownElapsed) {
        this.underlyingLevel = escalationCandidate;
        this.lastTransitionMs = timestamp_ms;
        this.transitionCount += 1;
      }
    } else if (LEVEL_RANK[this.underlyingLevel] > LEVEL_RANK[NetworkIndicatorLevel.GOOD]) {
      // Safe-zone recovery: must drop below threshold * safe_zone_recovery_ratio AND respect cooldown
      const ratio = this.config.safe_zone_recovery_ratio;
      const recoveryCandidate = this._evaluateTargetLevel(metrics, ratio);
      if (LEVEL_RANK[recoveryCandidate] < LEVEL_RANK[this.underlyingLevel] && cooldownElapsed) {
        this.underlyingLevel = recoveryCandidate;
        this.lastTransitionMs = timestamp_ms;
        this.transitionCount += 1;
      }
    }

    return this.getSnapshot();
  }

  setKillswitch(active) {
    this.config.killswitch_active = Boolean(active);
    return this.getSnapshot();
  }

  setModeDisabled(disabled) {
    this.config.mode_disabled = Boolean(disabled);
    return this.getSnapshot();
  }

  updateConfig(partial = {}) {
    this.config = createNetworkIndicatorConfig({ ...this.config, ...partial });
    return this.getSnapshot();
  }

  getSnapshot() {
    const suppressed = this.config.killswitch_active || this.config.mode_disabled;
    const suppression_reason = this.config.killswitch_active
      ? 'killswitch'
      : (this.config.mode_disabled ? 'mode_disabled' : null);

    return {
      level: suppressed ? NetworkIndicatorLevel.HIDDEN : this.underlyingLevel,
      underlying_level: this.underlyingLevel,
      visible: !suppressed && this.underlyingLevel !== NetworkIndicatorLevel.GOOD,
      suppressed,
      suppression_reason,
      window_count: this.samples.length,
      metrics: { ...this.lastMetrics },
      last_transition_ms: this.lastTransitionMs,
      transition_count: this.transitionCount,
      config: createNetworkIndicatorConfig(this.config),
    };
  }
}
