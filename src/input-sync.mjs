import crypto from 'node:crypto';
import { EventEmitter } from 'node:events';
import { DEFAULT_CONFIG, ErrorCode, LossAlert, SyncMode } from './constants.mjs';
import { MultiplayerError } from './errors.mjs';

/**
 * Deterministic input synchronization engine with:
 * - bounded input queues + overflow detection
 * - frame delay & redundant frame repetition
 * - packet-loss ratios & alert threshold events
 * - periodic state checksums & desync detection
 */
export class InputSynchronizer extends EventEmitter {
  constructor({
    sessionId,
    connGroupId,
    inputDelayFrames = DEFAULT_CONFIG.inputDelayFrames,
    maxQueueSize = DEFAULT_CONFIG.maxInputQueueSize,
    redundantFramesCount = DEFAULT_CONFIG.redundantFramesCount,
    highPacketLossRatio = DEFAULT_CONFIG.highPacketLossRatio,
    criticalPacketLossRatio = DEFAULT_CONFIG.criticalPacketLossRatio,
    checksumIntervalFrames = DEFAULT_CONFIG.checksumIntervalFrames,
    tickRateHz = DEFAULT_CONFIG.tickRateHz,
    syncMode = DEFAULT_CONFIG.syncMode,
    minDelayFrames = DEFAULT_CONFIG.minDelayFrames,
    maxDelayFrames = DEFAULT_CONFIG.maxDelayFrames,
    maxRollbackFrames = DEFAULT_CONFIG.maxRollbackFrames,
    jitterWindowSamples = DEFAULT_CONFIG.jitterWindowSamples,
    safeDelayChangeIntervalFrames = DEFAULT_CONFIG.safeDelayChangeIntervalFrames,
  } = {}) {
    super();
    this.sessionId = sessionId;
    this.connGroupId = connGroupId;
    this.inputDelayFrames = inputDelayFrames;
    this.maxQueueSize = maxQueueSize;
    this.redundantFramesCount = redundantFramesCount;
    this.highPacketLossRatio = highPacketLossRatio;
    this.criticalPacketLossRatio = criticalPacketLossRatio;
    this.checksumIntervalFrames = checksumIntervalFrames;
    this.tickRateHz = tickRateHz;
    this.syncMode = syncMode;
    this.minDelayFrames = minDelayFrames;
    this.maxDelayFrames = maxDelayFrames;
    this.maxRollbackFrames = maxRollbackFrames;
    this.jitterWindowSamples = jitterWindowSamples;
    this.safeDelayChangeIntervalFrames = safeDelayChangeIntervalFrames;

    this.localFrame = 0;
    this.outboundQueue = [];
    this.localInputs = new Map(); // frame -> payload
    this.remoteInputs = new Map(); // sender -> Map<frame, payload>
    this.predictedRemoteInputs = new Map(); // sender -> Map<frame, payload>
    this.snapshots = new Map(); // frame -> { state, checksum }
    this.localChecksums = new Map(); // frame -> checksum
    this.expectedRemoteFrame = new Map(); // sender -> next frame
    this.jitterSamples = [];
    this.receivedCount = 0;
    this.missingCount = 0;
    this.rollbackCount = 0;
    this.lastLossAlert = LossAlert.NONE;
    this.overflowed = false;
  }

  queueLocalInput(inputPayload, { checksumFn = null } = {}) {
    if (this.outboundQueue.length >= this.maxQueueSize) {
      this.overflowed = true;
      const err = new MultiplayerError(
        ErrorCode.INPUT_QUEUE_OVERFLOW,
        `Input queue overflow (${this.outboundQueue.length}/${this.maxQueueSize})`,
        { queue_size: this.outboundQueue.length, max_queue_size: this.maxQueueSize },
      );
      this.emit('overflow', err);
      throw err;
    }

    const frame = this.localFrame + this.inputDelayFrames;
    this.localFrame += 1;
    this.localInputs.set(frame, inputPayload);

    const redundant = [];
    for (let f = frame - this.redundantFramesCount; f < frame; f++) {
      if (f >= 0 && this.localInputs.has(f)) {
        redundant.push({ frame: f, payload: this.localInputs.get(f) });
      }
    }

    let stateChecksum = null;
    if (checksumFn && frame % this.checksumIntervalFrames === 0) {
      stateChecksum = checksumFn(frame);
      this.localChecksums.set(frame, stateChecksum);
    }

    const packet = {
      type: 'input.frame',
      session_id: this.sessionId,
      sender_conn_group_id: this.connGroupId,
      frame_number: frame,
      ack_frame: Math.max(0, frame - 1),
      input_delay_frames: this.inputDelayFrames,
      input_payload_bytes: inputPayload,
      redundant_frames: redundant,
      state_checksum: stateChecksum,
    };

    this.outboundQueue.push(packet);
    return packet;
  }

  drainOutbound(limit = this.maxQueueSize) {
    return this.outboundQueue.splice(0, limit);
  }

  receivePacket(packet) {
    if (packet.type !== 'input.frame') return { accepted: false };
    const sender = packet.sender_conn_group_id;
    if (!this.remoteInputs.has(sender)) {
      this.remoteInputs.set(sender, new Map());
    }
    const store = this.remoteInputs.get(sender);

    const prevExpected = this.expectedRemoteFrame.get(sender);
    if (prevExpected !== undefined && packet.frame_number > prevExpected) {
      // Check if redundant frames recover skipped ones
      const recovered = new Set((packet.redundant_frames ?? []).map((r) => r.frame));
      let missed = 0;
      for (let f = prevExpected; f < packet.frame_number; f++) {
        if (!store.has(f) && !recovered.has(f)) missed += 1;
      }
      this.missingCount += missed;
    }

    for (const rf of packet.redundant_frames ?? []) {
      if (!store.has(rf.frame)) {
        store.set(rf.frame, rf.payload);
      }
    }

    store.set(packet.frame_number, packet.input_payload_bytes);
    this.receivedCount += 1;

    // Hybrid rollback reconciliation when a delayed packet contradicts a predicted frame
    let rollback = null;
    if (this.syncMode === SyncMode.ROLLBACK_ASSISTED) {
      const predStore = this.predictedRemoteInputs.get(sender);
      const predicted = predStore?.get(packet.frame_number);
      if (predicted !== undefined && predicted !== packet.input_payload_bytes) {
        const rawDepth = Math.max(1, this.localFrame - packet.frame_number);
        const depth = Math.min(rawDepth, this.maxRollbackFrames);
        const clamped = rawDepth > this.maxRollbackFrames;
        this.rollbackCount += 1;
        rollback = {
          sender,
          to_frame: packet.frame_number,
          from_frame: this.localFrame,
          depth,
          clamped,
        };
        predStore.delete(packet.frame_number);
        this.emit('rollback', rollback);
      }
    }

    this.expectedRemoteFrame.set(sender, Math.max(prevExpected ?? 0, packet.frame_number + 1));

    this._evaluateLossAlert();

    // Checksum comparison for desync detection
    if (packet.state_checksum && this.localChecksums.has(packet.frame_number)) {
      const localChecksum = this.localChecksums.get(packet.frame_number);
      if (localChecksum !== packet.state_checksum) {
        const record = {
          session_id: this.sessionId,
          desync_id: `dsy_${crypto.randomBytes(4).toString('hex')}`,
          desync_group: `${this.connGroupId}:${sender}`,
          frame_number: packet.frame_number,
          local_checksum: localChecksum,
          remote_checksum: packet.state_checksum,
          diagnostic_log_ref: null,
        };
        this.emit('desync', record);
        return { accepted: true, desync: record, rollback };
      }
    }

    return { accepted: true, desync: null, rollback };
  }

  saveSnapshot(frame, state, checksum) {
    this.snapshots.set(frame, { state: structuredClone(state), checksum });
    // Retain bounded history
    if (this.snapshots.size > this.maxRollbackFrames + 4) {
      const oldest = Math.min(...this.snapshots.keys());
      this.snapshots.delete(oldest);
    }
  }

  predictRemoteInput(sender, frame) {
    const store = this.remoteInputs.get(sender);
    let lastKnown = 'idle';
    if (store?.size) {
      const prevFrames = [...store.keys()].filter((f) => f < frame).sort((a, b) => b - a);
      if (prevFrames.length) lastKnown = store.get(prevFrames[0]);
    }
    if (!this.predictedRemoteInputs.has(sender)) {
      this.predictedRemoteInputs.set(sender, new Map());
    }
    this.predictedRemoteInputs.get(sender).set(frame, lastKnown);
    return lastKnown;
  }

  reconcileRollback({ toFrame, applyInput, computeChecksum }) {
    const snapFrame = [...this.snapshots.keys()]
      .filter((f) => f <= toFrame)
      .sort((a, b) => b - a)[0];
    if (snapFrame === undefined) return null;
    const base = structuredClone(this.snapshots.get(snapFrame).state);
    const startFrame = Math.max(snapFrame + 1, this.localFrame - this.maxRollbackFrames);
    let state = base;
    for (let f = startFrame; f <= toFrame; f++) {
      const localIn = this.localInputs.get(f) ?? 'idle';
      state = applyInput(state, f, localIn);
    }
    const checksum = computeChecksum ? computeChecksum(state) : null;
    this.saveSnapshot(toFrame, state, checksum);
    return { frame: toFrame, state, checksum };
  }

  recordArrivalSample(jitterMs, { currentFrame = this.localFrame } = {}) {
    this.jitterSamples.push(Math.max(0, jitterMs));
    if (this.jitterSamples.length > this.jitterWindowSamples) {
      this.jitterSamples.shift();
    }
    if (currentFrame % this.safeDelayChangeIntervalFrames !== 0) {
      return { changed: false, delay: this.inputDelayFrames };
    }
    const avgJitter = this.jitterSamples.reduce((a, b) => a + b, 0) / this.jitterSamples.length;
    const frameMs = 1000 / this.tickRateHz;
    const targetDelay = Math.max(
      this.minDelayFrames,
      Math.min(this.maxDelayFrames, Math.ceil(avgJitter / frameMs)),
    );
    if (targetDelay === this.inputDelayFrames) {
      return { changed: false, delay: this.inputDelayFrames, avg_jitter_ms: avgJitter };
    }
    const step = targetDelay > this.inputDelayFrames ? 1 : -1;
    const previous = this.inputDelayFrames;
    this.inputDelayFrames += step;
    this.emit('delay_adjusted', { previous, next: this.inputDelayFrames, avg_jitter_ms: avgJitter });
    return { changed: true, previous, delay: this.inputDelayFrames, avg_jitter_ms: avgJitter };
  }

  recordSimulatedLoss(droppedPackets = 1) {
    this.missingCount += droppedPackets;
    this._evaluateLossAlert();
  }

  _evaluateLossAlert() {
    const ratio = this.getPacketLossRatio();
    let alert = LossAlert.NONE;
    if (ratio >= this.criticalPacketLossRatio) alert = LossAlert.CRITICAL;
    else if (ratio >= this.highPacketLossRatio) alert = LossAlert.HIGH;

    if (alert !== this.lastLossAlert) {
      this.lastLossAlert = alert;
      this.emit('loss_alert', { alert, ratio });
    }
  }

  getPacketLossRatio() {
    const total = this.receivedCount + this.missingCount;
    if (total === 0) return 0;
    return this.missingCount / total;
  }

  getQualitySnapshot({ rttMs = 0, effectiveTickRateHz = this.tickRateHz, remoteLossAlert = LossAlert.NONE } = {}) {
    return {
      rtt_ms: rttMs,
      down_packet_loss: this.getPacketLossRatio(),
      up_packet_loss: 0,
      local_loss_alert: this.lastLossAlert,
      remote_loss_alert: remoteLossAlert,
      effective_tick_rate_hz: effectiveTickRateHz,
      frame_delay_applied: this.inputDelayFrames,
    };
  }
}
