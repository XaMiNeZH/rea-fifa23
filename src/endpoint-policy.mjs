import { ErrorCode } from './constants.mjs';
import { MultiplayerError } from './errors.mjs';

const NON_PROD_HOST_PATTERN = /(?:^|[.-])(dev|staging|stg|integration|int|loadtest|load-test|qa|sandbox|localtest|legacy)(?:[.-]|$)/i;
const LEGACY_COLLECTOR_PATTERN = /(?:legacy|deprecated)[-/_.a-z0-9]*(?:collector|telemetry|metrics|analytics)/i;
const ALLOWED_SCHEMA_FAMILIES = new Set([
  'qos',
  'matchmaking',
  'session',
  'network',
  'report',
  'control_plane',
  'error',
  'queue',
  'desync',
]);

/**
 * Validate a single endpoint URL for TLS/HTTPS enforcement and release hygiene (FR-69).
 */
export function validateEndpointUrl(
  urlString,
  { environment = 'production', isReleaseBuild = environment === 'production' || environment === 'release', allowLoopback = false } = {},
) {
  if (typeof urlString !== 'string' || !urlString.trim()) {
    return {
      valid: false,
      error_code: ErrorCode.RELEASE_ENDPOINT_INVALID,
      reason: 'Endpoint URL is missing or empty',
      url: urlString,
    };
  }

  let parsed;
  try {
    parsed = new URL(urlString);
  } catch {
    return {
      valid: false,
      error_code: ErrorCode.RELEASE_ENDPOINT_INVALID,
      reason: `Malformed endpoint URL: ${urlString}`,
      url: urlString,
    };
  }

  const protocol = parsed.protocol.toLowerCase();
  if (protocol === 'http:' || protocol === 'ws:') {
    return {
      valid: false,
      error_code: ErrorCode.TELEMETRY_ENDPOINT_INSECURE,
      reason: `Plaintext endpoint scheme "${protocol}" is forbidden`,
      url: urlString,
    };
  }
  if (protocol !== 'https:' && protocol !== 'wss:') {
    return {
      valid: false,
      error_code: ErrorCode.RELEASE_ENDPOINT_INVALID,
      reason: `Unsupported endpoint scheme "${protocol}" (must be https: or wss:)`,
      url: urlString,
    };
  }

  if (isReleaseBuild) {
    const hostname = parsed.hostname.toLowerCase();
    const isLoopback = hostname === '127.0.0.1' || hostname === 'localhost' || hostname === '::1';
    if (isLoopback && !allowLoopback) {
      return {
        valid: false,
        error_code: ErrorCode.RELEASE_ENDPOINT_INVALID,
        reason: `Loopback endpoint "${hostname}" is not permitted in release configuration`,
        url: urlString,
      };
    }
    if (NON_PROD_HOST_PATTERN.test(hostname)) {
      return {
        valid: false,
        error_code: ErrorCode.RELEASE_ENDPOINT_INVALID,
        reason: `Non-production endpoint host "${hostname}" is not permitted in release configuration`,
        url: urlString,
      };
    }
    if (LEGACY_COLLECTOR_PATTERN.test(parsed.hostname) || LEGACY_COLLECTOR_PATTERN.test(parsed.pathname)) {
      return {
        valid: false,
        error_code: ErrorCode.RELEASE_ENDPOINT_INVALID,
        reason: `Legacy collector endpoint "${urlString}" is not permitted in release configuration`,
        url: urlString,
      };
    }
  }

  return { valid: true, error_code: null, reason: null, url: urlString };
}

/**
 * Validate a map of named endpoints for release packaging hygiene (FR-69).
 */
export function validateReleaseEndpoints(endpoints = {}, options = {}) {
  const violations = [];
  for (const [name, url] of Object.entries(endpoints)) {
    if (url == null) continue;
    const verdict = validateEndpointUrl(url, { environment: 'release', isReleaseBuild: true, ...options });
    if (!verdict.valid) {
      violations.push({ name, ...verdict });
    }
  }
  return {
    valid: violations.length === 0,
    violations,
  };
}

export function assertReleaseEndpoints(endpoints = {}, options = {}) {
  const result = validateReleaseEndpoints(endpoints, options);
  if (!result.valid) {
    const first = result.violations[0];
    throw new MultiplayerError(
      first.error_code,
      `Release endpoint validation failed for "${first.name}": ${first.reason}`,
      { violations: result.violations },
    );
  }
  return result;
}

/**
 * Single-sink, consent-gated telemetry emitter (FR-69).
 * Emits zero packets when `telemetryAllowed` is false and refuses plaintext HTTP
 * endpoints regardless of consent flag.
 */
export class SingleSinkTelemetry {
  constructor({
    endpointUrl = null,
    telemetryAllowed = false,
    environment = 'production',
    allowLoopback = true,
    clock = () => Date.now(),
  } = {}) {
    this.clock = clock;
    this.telemetryAllowed = Boolean(telemetryAllowed);
    this.environment = environment;
    this.allowLoopback = allowLoopback;
    this.endpointUrl = null;
    this.queue = [];
    this.emittedCount = 0;
    this.suppressedCount = 0;

    if (endpointUrl !== null) {
      this.setEndpointUrl(endpointUrl);
    }
  }

  setEndpointUrl(endpointUrl) {
    const check = validateEndpointUrl(endpointUrl, {
      environment: this.environment,
      isReleaseBuild: this.environment === 'production' || this.environment === 'release',
      allowLoopback: this.allowLoopback,
    });
    if (!check.valid) {
      throw new MultiplayerError(check.error_code, check.reason, { endpoint_url: endpointUrl });
    }
    this.endpointUrl = endpointUrl;
    return this.endpointUrl;
  }

  setConsent(allowed) {
    this.telemetryAllowed = Boolean(allowed);
    if (!this.telemetryAllowed) {
      this.queue = [];
    }
  }

  emit(eventType, payload = {}, schemaFamily = 'network') {
    if (!this.telemetryAllowed) {
      this.suppressedCount += 1;
      return false;
    }
    const family = ALLOWED_SCHEMA_FAMILIES.has(schemaFamily) ? schemaFamily : 'network';
    const envelope = {
      sink_version: 3,
      schema_family: family,
      event_type: eventType,
      timestamp_utc: this.clock(),
      payload: { ...payload },
    };
    this.queue.push(envelope);
    this.emittedCount += 1;
    return true;
  }

  async flush(sendFn) {
    if (!this.telemetryAllowed) {
      return { accepted: 0, skipped: 'opt_out' };
    }
    if (this.endpointUrl) {
      const check = validateEndpointUrl(this.endpointUrl, {
        environment: this.environment,
        isReleaseBuild: this.environment === 'production' || this.environment === 'release',
        allowLoopback: this.allowLoopback,
      });
      if (!check.valid) {
        throw new MultiplayerError(check.error_code, check.reason, { endpoint_url: this.endpointUrl });
      }
    }
    if (!this.queue.length) {
      return { accepted: 0 };
    }
    const batch = this.queue.splice(0, this.queue.length);
    if (typeof sendFn !== 'function') {
      return { accepted: batch.length, events: batch };
    }
    return sendFn(batch, this.endpointUrl);
  }
}
