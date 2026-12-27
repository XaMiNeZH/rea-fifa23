import crypto from 'node:crypto';
import {
  ErrorCode,
  UI_BRIDGE_ABI_VERSION,
  UI_BRIDGE_HEADER_VERSION,
  UiBridgeError,
} from './constants.mjs';
import { MultiplayerError } from './errors.mjs';

const VALID_DIRECTIONS = new Set(['host_to_ui', 'ui_to_host']);
const STALE_UA_PATTERN = /\b(?:MSIE|Trident|Chrome\/(?:[1-7]?\d)\.|Firefox\/(?:[1-6]?\d)\.)/i;

export function createUiBridgeMessage({
  abi_version = UI_BRIDGE_ABI_VERSION,
  message_id = `uim_${crypto.randomBytes(6).toString('hex')}`,
  correlation_id = null,
  channel,
  direction = 'ui_to_host',
  payload_type = 'json',
  payload_json = '{}',
  source_thread_safe = true,
  timestamp_utc = Date.now(),
  error_code = null,
}) {
  return {
    abi_version,
    message_id,
    correlation_id,
    channel,
    direction,
    payload_type,
    payload_json: typeof payload_json === 'string' ? payload_json : JSON.stringify(payload_json),
    source_thread_safe,
    timestamp_utc,
    error_code,
  };
}

function validateMessage(msg, expectedAbiVersion) {
  if (!msg || typeof msg !== 'object') {
    return { valid: false, error_code: UiBridgeError.INVALID_MESSAGE, reason: 'Message must be an object' };
  }
  if (msg.abi_version !== expectedAbiVersion) {
    return {
      valid: false,
      error_code: UiBridgeError.ABI_VERSION_MISMATCH,
      reason: `Message abi_version ${msg.abi_version} does not match ${expectedAbiVersion}`,
    };
  }
  if (msg.source_thread_safe !== true) {
    return {
      valid: false,
      error_code: UiBridgeError.OFF_THREAD_VIOLATION,
      reason: 'Bridge message rejected: direct non-thread-safe invocation is forbidden',
    };
  }
  if (!msg.channel || typeof msg.channel !== 'string') {
    return { valid: false, error_code: UiBridgeError.INVALID_MESSAGE, reason: 'Message channel is required' };
  }
  if (!VALID_DIRECTIONS.has(msg.direction)) {
    return {
      valid: false,
      error_code: UiBridgeError.INVALID_MESSAGE,
      reason: `Invalid message direction: ${msg.direction}`,
    };
  }
  if (typeof msg.payload_json !== 'string') {
    return { valid: false, error_code: UiBridgeError.INVALID_MESSAGE, reason: 'payload_json must be a string' };
  }
  try {
    JSON.parse(msg.payload_json);
  } catch {
    return { valid: false, error_code: UiBridgeError.INVALID_MESSAGE, reason: 'payload_json must be valid JSON' };
  }
  return { valid: true, error_code: null, reason: null };
}

class UiBridgeHandle {
  constructor({ abiVersion, headerVersion, userAgent = null }) {
    this.abiVersion = abiVersion;
    this.headerVersion = headerVersion;
    this.userAgent = userAgent;
    this.initialized = true;
    this.handlers = new Map();
    this.processed = [];
    this.queueTail = Promise.resolve();
  }

  registerHandler(channel, handler) {
    if (!this.initialized) {
      throw new MultiplayerError(ErrorCode.UI_BRIDGE_NOT_INITIALIZED, 'UI bridge is closed');
    }
    this.handlers.set(channel, handler);
  }

  /**
   * Enqueues a UiBridgeMessage for serialized asynchronous dispatch.
   * Safe for concurrent invocations from multiple threads/workers.
   */
  sendMessage(rawMessage) {
    if (!this.initialized) {
      return Promise.reject(new MultiplayerError(ErrorCode.UI_BRIDGE_NOT_INITIALIZED, 'UI bridge is not initialized'));
    }
    const validation = validateMessage(rawMessage, this.abiVersion);
    if (!validation.valid) {
      return Promise.reject(new MultiplayerError(validation.error_code, validation.reason, {
        message_id: rawMessage?.message_id ?? null,
      }));
    }

    const msg = createUiBridgeMessage(rawMessage);
    const task = this.queueTail.then(async () => {
      const handler = this.handlers.get(msg.channel);
      const parsedPayload = JSON.parse(msg.payload_json);
      let replyPayload = { ok: true, unhandled: !handler };
      let errorCode = null;
      if (handler) {
        try {
          replyPayload = await handler(parsedPayload, msg);
        } catch (err) {
          errorCode = err?.code ?? UiBridgeError.INVALID_MESSAGE;
          replyPayload = { ok: false, error: err?.message ?? String(err) };
        }
      }
      const response = createUiBridgeMessage({
        abi_version: this.abiVersion,
        correlation_id: msg.message_id,
        channel: msg.channel,
        direction: msg.direction === 'ui_to_host' ? 'host_to_ui' : 'ui_to_host',
        payload_type: 'json',
        payload_json: JSON.stringify(replyPayload ?? { ok: true }),
        source_thread_safe: true,
        error_code: errorCode,
      });
      this.processed.push({ request: msg, response });
      return response;
    });

    this.queueTail = task.then(() => undefined, () => undefined);
    return task;
  }

  getInfo() {
    return {
      abi_version: this.abiVersion,
      header_version: this.headerVersion,
      user_agent: this.userAgent,
      initialized: this.initialized,
      processed_count: this.processed.length,
    };
  }

  close() {
    this.initialized = false;
    this.handlers.clear();
  }
}

/**
 * Single factory entry point for initializing an optional embedded UI bridge (FR-70).
 * Verifies ABI and header versions before returning a bridge handle, failing cleanly on mismatch.
 */
export function createUiBridge({
  abi_version = UI_BRIDGE_ABI_VERSION,
  header_version = UI_BRIDGE_HEADER_VERSION,
  user_agent = null,
} = {}) {
  if (abi_version !== UI_BRIDGE_ABI_VERSION) {
    return {
      ok: false,
      error_code: UiBridgeError.ABI_VERSION_MISMATCH,
      reason: `UI bridge ABI mismatch: received ${abi_version}, expected ${UI_BRIDGE_ABI_VERSION}`,
      handle: null,
    };
  }
  if (header_version !== UI_BRIDGE_HEADER_VERSION) {
    return {
      ok: false,
      error_code: UiBridgeError.HEADER_VERSION_MISMATCH,
      reason: `UI bridge header version mismatch: received ${header_version}, expected ${UI_BRIDGE_HEADER_VERSION}`,
      handle: null,
    };
  }
  if (user_agent && STALE_UA_PATTERN.test(user_agent)) {
    return {
      ok: false,
      error_code: UiBridgeError.INVALID_MESSAGE,
      reason: `Stale or conflicting embedded user-agent string rejected: ${user_agent}`,
      handle: null,
    };
  }

  const handle = new UiBridgeHandle({
    abiVersion: abi_version,
    headerVersion: header_version,
    userAgent: user_agent,
  });

  return {
    ok: true,
    error_code: null,
    reason: null,
    handle,
  };
}
