import crypto from 'node:crypto';
import { EventEmitter } from 'node:events';
import { ErrorCode, LAN_MAGIC } from './constants.mjs';
import { MultiplayerError } from './errors.mjs';

const MAX_FRAME_BYTES = 4 * 1024 * 1024;

/**
 * Length-prefixed JSON framing decoder for TCP/TLS RPC streams.
 */
export class FrameDecoder {
  constructor(onMessage, onError) {
    this.buffer = Buffer.alloc(0);
    this.onMessage = onMessage;
    this.onError = onError;
  }

  push(chunk) {
    this.buffer = Buffer.concat([this.buffer, chunk]);
    while (this.buffer.length >= 4) {
      const length = this.buffer.readUInt32BE(0);
      if (length > MAX_FRAME_BYTES) {
        this.onError?.(new Error(`RPC frame exceeds maximum size: ${length}`));
        this.buffer = Buffer.alloc(0);
        return;
      }
      if (this.buffer.length < 4 + length) return;
      const body = this.buffer.subarray(4, 4 + length);
      this.buffer = this.buffer.subarray(4 + length);
      try {
        const msg = JSON.parse(body.toString('utf8'));
        this.onMessage(msg);
      } catch (err) {
        this.onError?.(err);
      }
    }
  }
}

export function encodeFrame(obj) {
  const payload = Buffer.from(JSON.stringify(obj), 'utf8');
  const frame = Buffer.allocUnsafe(4 + payload.length);
  frame.writeUInt32BE(payload.length, 0);
  payload.copy(frame, 4);
  return frame;
}

/**
 * Bidirectional RPC connection over a TLS socket supporting:
 * - request/response with correlation IDs
 * - server-push notifications
 * - metadata flags
 * - request cancellation
 */
export class RpcConnection extends EventEmitter {
  constructor(socket) {
    super();
    this.socket = socket;
    this.nextId = 1;
    this.pending = new Map();
    this.closed = false;

    this.decoder = new FrameDecoder(
      (msg) => this._handleMessage(msg),
      (err) => this.emit('error', err),
    );

    socket.on('data', (chunk) => this.decoder.push(chunk));
    socket.on('error', (err) => this.emit('error', err));
    socket.on('close', () => {
      this.closed = true;
      for (const [, entry] of this.pending) {
        clearTimeout(entry.timer);
        entry.reject(new MultiplayerError(ErrorCode.CONNECTION_FAILED, 'RPC connection closed'));
      }
      this.pending.clear();
      this.emit('close');
    });
  }

  _handleMessage(msg) {
    if (msg.type === 'response') {
      const entry = this.pending.get(msg.id);
      if (!entry) return;
      this.pending.delete(msg.id);
      clearTimeout(entry.timer);
      if (msg.error) {
        entry.reject(new MultiplayerError(msg.error.code, msg.error.message, msg.error.details));
      } else {
        entry.resolve(msg.result);
      }
      return;
    }
    if (msg.type === 'request') {
      this.emit('request', msg);
      return;
    }
    if (msg.type === 'notification') {
      this.emit('notification', msg);
      return;
    }
    if (msg.type === 'cancel') {
      this.emit('cancel', msg);
    }
  }

  sendRaw(msg) {
    if (this.closed || this.socket.destroyed) return false;
    this.socket.write(encodeFrame(msg));
    return true;
  }

  request(method, params = {}, { metadata = {}, timeoutMs = 5000, signal = null } = {}) {
    if (this.closed || this.socket.destroyed) {
      return Promise.reject(new MultiplayerError(ErrorCode.CONNECTION_FAILED, 'RPC connection is closed'));
    }
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        if (!this.pending.has(id)) return;
        this.pending.delete(id);
        this.sendRaw({ type: 'cancel', id });
        reject(new MultiplayerError(ErrorCode.CONNECTION_FAILED, `RPC timeout for ${method}`));
      }, timeoutMs);

      const onAbort = () => {
        if (!this.pending.has(id)) return;
        this.pending.delete(id);
        clearTimeout(timer);
        this.sendRaw({ type: 'cancel', id });
        reject(new MultiplayerError(ErrorCode.REQUEST_CANCELLED, `RPC cancelled for ${method}`));
      };

      if (signal) {
        if (signal.aborted) {
          clearTimeout(timer);
          return reject(new MultiplayerError(ErrorCode.REQUEST_CANCELLED, `RPC cancelled for ${method}`));
        }
        signal.addEventListener('abort', onAbort, { once: true });
      }

      this.pending.set(id, {
        resolve: (val) => {
          signal?.removeEventListener('abort', onAbort);
          resolve(val);
        },
        reject: (err) => {
          signal?.removeEventListener('abort', onAbort);
          reject(err);
        },
        timer,
      });

      this.sendRaw({ type: 'request', id, method, params, metadata });
    });
  }

  respond(id, result) {
    this.sendRaw({ type: 'response', id, result });
  }

  respondError(id, err) {
    const payload = err instanceof MultiplayerError
      ? err.toJSON()
      : { code: 'INTERNAL_ERROR', message: String(err?.message ?? err), details: {} };
    this.sendRaw({ type: 'response', id, error: payload });
  }

  notify(event, data = {}, metadata = {}) {
    this.sendRaw({ type: 'notification', event, data, metadata });
  }

  close() {
    if (this.closed) return;
    this.closed = true;
    this.socket.end();
    this.socket.destroy();
  }
}

/**
 * Optional AES-256-GCM tunnel wrapper for UDP payloads.
 */
export function encryptTunnelPayload(plainBuffer, keyBuffer) {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', keyBuffer, iv);
  const encrypted = Buffer.concat([cipher.update(plainBuffer), cipher.final()]);
  const tag = cipher.getAuthTag();
  // Layout: [1 byte flag=1][12 bytes iv][16 bytes tag][ciphertext]
  return Buffer.concat([Buffer.from([1]), iv, tag, encrypted]);
}

export function decryptTunnelPayload(packet, keyBuffer) {
  if (packet.length < 29 || packet[0] !== 1) {
    throw new Error('Invalid encrypted tunnel packet');
  }
  const iv = packet.subarray(1, 13);
  const tag = packet.subarray(13, 29);
  const ciphertext = packet.subarray(29);
  const decipher = crypto.createDecipheriv('aes-256-gcm', keyBuffer, iv);
  decipher.setAuthTag(tag);
  return Buffer.concat([decipher.update(ciphertext), decipher.final()]);
}

export function encodeUdpMessage(obj, tunnelKey = null) {
  const plain = Buffer.from(JSON.stringify(obj), 'utf8');
  if (tunnelKey) return encryptTunnelPayload(plain, tunnelKey);
  return Buffer.concat([Buffer.from([0]), plain]);
}

export function decodeUdpMessage(buf, tunnelKey = null) {
  if (!buf.length) throw new Error('Empty UDP packet');
  if (buf[0] === 1) {
    if (!tunnelKey) throw new Error('Encrypted packet received without tunnel key');
    const plain = decryptTunnelPayload(buf, tunnelKey);
    return JSON.parse(plain.toString('utf8'));
  }
  if (buf[0] === 0) {
    return JSON.parse(buf.subarray(1).toString('utf8'));
  }
  throw new Error(`Unknown UDP packet framing byte: ${buf[0]}`);
}

export function encodeLanBeacon(beacon) {
  const payload = {
    magic: LAN_MAGIC,
    protocol_version: beacon.protocol_version,
    build_hash: beacon.build_hash,
    session_id: beacon.session_id,
    host_name: beacon.host_name,
    mode_id: beacon.mode_id,
    current_players: beacon.current_players,
    max_players: beacon.max_players,
    game_port: beacon.game_port,
    timestamp_ms: beacon.timestamp_ms ?? Date.now(),
  };
  return Buffer.from(JSON.stringify(payload), 'utf8');
}

export function decodeLanBeacon(buf) {
  const obj = JSON.parse(buf.toString('utf8'));
  if (obj.magic !== LAN_MAGIC) return null;
  return obj;
}
