import { EventEmitter } from 'node:events';
import { ControlPlaneState, DEFAULT_CONFIG } from './constants.mjs';

/**
 * Isolated control-plane stream auto-reconnect manager (FR-66).
 * Handles presence, social push streams, and RPC reconnects with bounded
 * exponential backoff, retry limits, idle/non-resumable timeout scaling,
 * and clean abort of temporary reconnect streams without touching match-plane state.
 */
export class ControlPlaneReconnectManager extends EventEmitter {
  constructor({
    maxAttempts = DEFAULT_CONFIG.controlPlaneMaxReconnectAttempts,
    baseBackoffMs = DEFAULT_CONFIG.controlPlaneBaseBackoffMs,
    maxBackoffMs = DEFAULT_CONFIG.controlPlaneMaxBackoffMs,
    idleTimeoutScale = DEFAULT_CONFIG.controlPlaneIdleTimeoutScale,
    sleepFn = (ms, signal) => new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        signal?.removeEventListener('abort', onAbort);
        resolve();
      }, ms);
      const onAbort = () => {
        clearTimeout(timer);
        reject(new Error('Reconnect aborted'));
      };
      signal?.addEventListener('abort', onAbort, { once: true });
    }),
  } = {}) {
    super();
    this.maxAttempts = maxAttempts;
    this.baseBackoffMs = baseBackoffMs;
    this.maxBackoffMs = maxBackoffMs;
    this.idleTimeoutScale = idleTimeoutScale;
    this.sleepFn = sleepFn;

    this.state = ControlPlaneState.CONNECTED;
    this.attemptCount = 0;
    this.backoffDelaysMs = [];
    this.activeControllers = new Set();
    this.abortedTempStreams = 0;
    this.inFlight = false;
  }

  computeBackoffMs(attempt, { idleOrNonResumable = false } = {}) {
    const raw = Math.min(this.maxBackoffMs, this.baseBackoffMs * (2 ** Math.max(0, attempt - 1)));
    return Math.round(idleOrNonResumable ? raw * this.idleTimeoutScale : raw);
  }

  abortAllTempStreams() {
    for (const controller of this.activeControllers) {
      if (!controller.signal.aborted) {
        controller.abort();
        this.abortedTempStreams += 1;
      }
    }
    this.activeControllers.clear();
  }

  reset() {
    this.abortAllTempStreams();
    this.state = ControlPlaneState.CONNECTED;
    this.attemptCount = 0;
    this.inFlight = false;
    this.emit('state', this.state);
  }

  /**
   * Execute bounded auto-reconnect attempts.
   * Never throws into match-plane simulation; returns a structured outcome.
   */
  async reconnect(connectFn, { idleOrNonResumable = false } = {}) {
    if (this.inFlight) {
      return { ok: false, state: this.state, reason: 'already_reconnecting', attempts: this.attemptCount };
    }
    this.inFlight = true;
    this.state = ControlPlaneState.RECONNECTING;
    this.attemptCount = 0;
    this.backoffDelaysMs = [];
    this.emit('state', this.state);

    try {
      for (let attempt = 1; attempt <= this.maxAttempts; attempt += 1) {
        this.attemptCount = attempt;
        const delayMs = this.computeBackoffMs(attempt, { idleOrNonResumable });
        this.backoffDelaysMs.push(delayMs);

        const controller = new AbortController();
        this.activeControllers.add(controller);

        try {
          if (delayMs > 0) {
            await this.sleepFn(delayMs, controller.signal);
          }
          const result = await connectFn({ attempt, delayMs, signal: controller.signal });
          this.activeControllers.delete(controller);
          this.state = ControlPlaneState.CONNECTED;
          this.inFlight = false;
          this.emit('reconnected', { attempt, result });
          this.emit('state', this.state);
          return { ok: true, state: this.state, attempts: attempt, backoff_delays_ms: [...this.backoffDelaysMs], result };
        } catch (err) {
          // Cleanly abort temporary reconnect stream on failure
          if (!controller.signal.aborted) {
            controller.abort();
            this.abortedTempStreams += 1;
          }
          this.activeControllers.delete(controller);
          this.emit('attempt_failed', { attempt, delayMs, error: err?.message ?? String(err) });
        }
      }

      this.abortAllTempStreams();
      this.state = ControlPlaneState.DEGRADED_OFFLINE;
      this.inFlight = false;
      this.emit('degraded_offline', { attempts: this.attemptCount, backoff_delays_ms: [...this.backoffDelaysMs] });
      this.emit('state', this.state);
      return {
        ok: false,
        state: this.state,
        reason: 'max_attempts_exhausted',
        attempts: this.attemptCount,
        backoff_delays_ms: [...this.backoffDelaysMs],
        aborted_temp_streams: this.abortedTempStreams,
      };
    } finally {
      this.inFlight = false;
    }
  }

  getStatus() {
    return {
      state: this.state,
      attempt_count: this.attemptCount,
      backoff_delays_ms: [...this.backoffDelaysMs],
      active_temp_streams: this.activeControllers.size,
      aborted_temp_streams: this.abortedTempStreams,
    };
  }
}
