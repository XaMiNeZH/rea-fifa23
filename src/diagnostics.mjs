const IPV4_REGEX = /\b(?:\d{1,3}\.){3}\d{1,3}\b/g;
const IPV6_REGEX = /\b(?:[0-9a-fA-F]{1,4}:){2,7}[0-9a-fA-F]{1,4}\b/g;
const SECRET_KEYS = new Set(['access_token', 'refresh_token', 'credential', 'password', 'resume_token', 'key_hex', 'authorization']);

/**
 * Recursively redact credentials, tokens, and raw IP addresses from diagnostic objects (FR-58).
 */
export function redactValue(value) {
  if (typeof value === 'string') {
    if (value.startsWith('at_') || value.startsWith('rt_') || value.startsWith('rsm_')) {
      return '[REDACTED_TOKEN]';
    }
    return value.replace(IPV4_REGEX, '[REDACTED_IP]').replace(IPV6_REGEX, '[REDACTED_IP]');
  }
  if (Array.isArray(value)) {
    return value.map((item) => redactValue(item));
  }
  if (value && typeof value === 'object') {
    const out = {};
    for (const [k, v] of Object.entries(value)) {
      if (SECRET_KEYS.has(k.toLowerCase())) {
        out[k] = '[REDACTED]';
      } else {
        out[k] = redactValue(v);
      }
    }
    return out;
  }
  return value;
}

export function buildRedactedDiagnosticBundle({
  clientVersion,
  buildHash = 'unknown',
  stateTransitions = [],
  networkProfile = null,
  qualityTimeline = [],
  errorCodes = [],
  rawContext = {},
}) {
  return {
    exported_at_utc: Date.now(),
    client_version: clientVersion,
    build_hash: buildHash,
    state_transitions: [...stateTransitions],
    nat_type: networkProfile?.nat_type ?? 'unknown',
    upnp_status: redactValue(networkProfile?.upnp_status ?? null),
    selected_ping_site: networkProfile?.selected_ping_site ?? null,
    quality_timeline: redactValue(qualityTimeline),
    error_codes: [...errorCodes],
    context: redactValue(rawContext),
    redacted: true,
  };
}
