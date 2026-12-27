import crypto from 'node:crypto';
import { EventEmitter } from 'node:events';
import { DEFAULT_CONFIG, ErrorCode, LossAlert } from './constants.mjs';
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

    this.localFrame = 0;
    this.outboundQueue = [];
    this.localInputs = new Map(); // frame -> payload
    this.remoteInputs = new Map(); // sender -> Map<frame, payload>
    this.localChecksums = new Map(); // frame -> checksum
    this.expectedRemoteFrame = new Map(); // sender -> next frame
    this.receivedCount = 0;
    this.missingCount = 0;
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
        return { accepted: true, desync: record };
      }
    }

    return { accepted: true, desync: null };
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
