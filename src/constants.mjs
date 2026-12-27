export const ClientState = Object.freeze({
  BOOT: 'Boot',
  OFFLINE: 'Offline',
  RESOLVING_DIRECTORY: 'ResolvingDirectory',
  AUTHENTICATING: 'Authenticating',
  PROBING_NETWORK: 'ProbingNetwork',
  READY: 'Ready',
  MATCHMAKING: 'Matchmaking',
  CONNECTING: 'Connecting',
  RELAY_FALLBACK: 'RelayFallback',
  IN_MATCH: 'InMatch',
  HOST_MIGRATION: 'HostMigration',
  REPORTING: 'Reporting',
  ERROR: 'Error',
});

export const Topology = Object.freeze({
  DEDICATED_SERVER: 'dedicated_server',
  PEER_HOSTED: 'peer_hosted',
  PEER_TO_PEER_FULL_MESH: 'peer_to_peer_full_mesh',
  PEER_TO_PEER_PARTIAL_MESH: 'peer_to_peer_partial_mesh',
  DISABLED: 'disabled',
});

export const VoipTopology = Object.freeze({
  DISABLED: 'disabled',
  PEER_TO_PEER: 'peer_to_peer',
  DEDICATED_SERVER: 'dedicated_server',
  SHARED_NETWORK: 'shared_network',
});

export const CrossplayPolicy = Object.freeze({
  MUST_MATCH: 'must_match',
  ALLOW_CROSS: 'allow_cross',
});

export const NatType = Object.freeze({
  OPEN: 'open',
  MODERATE: 'moderate',
  STRICT: 'strict',
  UNKNOWN: 'unknown',
});

export const LossAlert = Object.freeze({
  NONE: 'none',
  HIGH: 'high',
  CRITICAL: 'critical',
});

export const TerminationReason = Object.freeze({
  COMPLETED: 'completed',
  FORFEIT: 'forfeit',
  DISCONNECT: 'disconnect',
  DESYNC: 'desync',
  HOST_FAILED: 'host_failed',
});

export const SyncMode = Object.freeze({
  DELAY_ONLY: 'delay_only',
  ROLLBACK_ASSISTED: 'rollback_assisted',
});

export const VerificationStatus = Object.freeze({
  VERIFIED: 'verified',
  PENDING: 'pending',
  DISPUTED: 'disputed',
});

export const LeaseType = Object.freeze({
  JOIN: 'join',
  DISCONNECT: 'disconnect',
});

export const LeaseState = Object.freeze({
  ACTIVE: 'active',
  CLAIMED: 'claimed',
  TRANSFERRED: 'transferred',
  EXPIRED: 'expired',
  RELEASED: 'released',
});

export const ArbitratorPhase = Object.freeze({
  NEGOTIATING: 'negotiating',
  READY: 'ready',
  MIGRATING: 'migrating',
  TIMED_OUT: 'timed_out',
});

export const CrossplayInputClass = Object.freeze({
  CONTROLLER: 'controller',
  KEYBOARD_MOUSE: 'keyboard_mouse',
  TOUCH: 'touch',
  HYBRID: 'hybrid',
});

export const CrossplayCompatibility = Object.freeze({
  ALLOWED: 'allowed',
  DISABLED_GLOBAL: 'crossplay_disabled_global',
  DISABLED_SELF: 'crossplay_disabled_self',
  DISABLED_PEER: 'crossplay_disabled_peer',
  PARENTAL_RESTRICTED: 'parental_restricted',
  INPUT_CLASS_MISMATCH: 'input_class_mismatch',
  REGION_MISMATCH: 'region_mismatch',
  PLATFORM_INCOMPATIBLE: 'platform_incompatible',
});

export const NetworkIndicatorLevel = Object.freeze({
  GOOD: 'good',
  WARN: 'warn',
  CRITICAL: 'critical',
  HIDDEN: 'hidden',
});

export const ControlPlaneState = Object.freeze({
  CONNECTED: 'connected',
  RECONNECTING: 'reconnecting',
  DEGRADED_OFFLINE: 'degraded_offline',
});

export const UiBridgeError = Object.freeze({
  ABI_VERSION_MISMATCH: 'UI_BRIDGE_ABI_MISMATCH',
  HEADER_VERSION_MISMATCH: 'UI_BRIDGE_HEADER_MISMATCH',
  INVALID_MESSAGE: 'UI_BRIDGE_INVALID_MESSAGE',
  NOT_INITIALIZED: 'UI_BRIDGE_NOT_INITIALIZED',
  OFF_THREAD_VIOLATION: 'UI_BRIDGE_OFF_THREAD_VIOLATION',
});

export const ErrorCode = Object.freeze({
  DIRECTORY_UNREACHABLE: 'DIRECTORY_UNREACHABLE',
  TLS_VALIDATION_FAILED: 'TLS_VALIDATION_FAILED',
  AUTH_FAILED: 'AUTH_FAILED',
  TOKEN_EXPIRED: 'TOKEN_EXPIRED',
  NO_NETWORK_ADAPTER: 'NO_NETWORK_ADAPTER',
  PORT_BIND_FAILED: 'PORT_BIND_FAILED',
  QOS_FAILED: 'QOS_FAILED',
  CROSSPLAY_MISMATCH: 'CROSSPLAY_MISMATCH',
  DEDICATED_SERVER_UNAVAILABLE: 'DEDICATED_SERVER_UNAVAILABLE',
  CONNECTION_FAILED: 'CONNECTION_FAILED',
  RELAY_UNAVAILABLE: 'RELAY_UNAVAILABLE',
  INPUT_QUEUE_OVERFLOW: 'INPUT_QUEUE_OVERFLOW',
  DESYNC_DETECTED: 'DESYNC_DETECTED',
  HOST_MIGRATION_FAILED: 'HOST_MIGRATION_FAILED',
  SESSION_NOT_FOUND: 'SESSION_NOT_FOUND',
  LAN_VERSION_MISMATCH: 'LAN_VERSION_MISMATCH',
  LAN_UNREACHABLE: 'LAN_UNREACHABLE',
  REQUEST_CANCELLED: 'REQUEST_CANCELLED',
  INVALID_STATE: 'INVALID_STATE',
  UNKNOWN_METHOD: 'UNKNOWN_METHOD',
  RESUME_TOKEN_INVALID: 'RESUME_TOKEN_INVALID',
  SNAPSHOT_CHECKSUM_MISMATCH: 'SNAPSHOT_CHECKSUM_MISMATCH',
  BACKEND_SUNSET: 'BACKEND_SUNSET',
  PING_CAP_EXCEEDED: 'PING_CAP_EXCEEDED',
  LEASE_ALREADY_EXISTS: 'LEASE_ALREADY_EXISTS',
  LEASE_INVALID_SESSION: 'LEASE_INVALID_SESSION',
  LEASE_NOT_FOUND: 'LEASE_NOT_FOUND',
  LEASE_EXPIRED: 'LEASE_EXPIRED',
  LEASE_TRANSFER_REJECTED: 'LEASE_TRANSFER_REJECTED',
  ARBITRATOR_STALE_EPOCH: 'ARBITRATOR_STALE_EPOCH',
  ARBITRATOR_TIMEOUT: 'ARBITRATOR_TIMEOUT',
  ARBITRATOR_UNAUTHORIZED: 'ARBITRATOR_UNAUTHORIZED',
  RELEASE_ENDPOINT_INVALID: 'RELEASE_ENDPOINT_INVALID',
  TELEMETRY_ENDPOINT_INSECURE: 'TELEMETRY_ENDPOINT_INSECURE',
  UI_BRIDGE_ABI_MISMATCH: 'UI_BRIDGE_ABI_MISMATCH',
  UI_BRIDGE_HEADER_MISMATCH: 'UI_BRIDGE_HEADER_MISMATCH',
  UI_BRIDGE_INVALID_MESSAGE: 'UI_BRIDGE_INVALID_MESSAGE',
  UI_BRIDGE_NOT_INITIALIZED: 'UI_BRIDGE_NOT_INITIALIZED',
  UI_BRIDGE_OFF_THREAD_VIOLATION: 'UI_BRIDGE_OFF_THREAD_VIOLATION',
  REPORT_QUEUE_INVALID_ENTRY: 'REPORT_QUEUE_INVALID_ENTRY',
  CONTROL_PLANE_UNAVAILABLE: 'CONTROL_PLANE_UNAVAILABLE',
});

export const LAN_MAGIC = 'MPNLAN01';
export const LAN_PROTOCOL_VERSION = 1;
export const UI_BRIDGE_ABI_VERSION = 3;
export const UI_BRIDGE_HEADER_VERSION = '3.0';
export const MATCH_REPORT_SCHEMA_VERSION = 3;
export const SOCIAL_CONTRACT_VERSION = '3.0';

export const DEFAULT_CONFIG = Object.freeze({
  tickRateHz: 60,
  inputDelayFrames: 2,
  maxInputQueueSize: 32,
  redundantFramesCount: 2,
  highPacketLossRatio: 0.04,
  criticalPacketLossRatio: 0.12,
  checksumIntervalFrames: 30,
  directConnectTimeoutMs: 400,
  relayConnectTimeoutMs: 400,
  hostMigrationTimeoutMs: 500,
  portBindMaxRetries: 5,
  qosRefreshFrequencyMs: 60_000,
  qosRefreshLimit: 5,
  qosLatencyThresholdMs: 25,
  lanBeaconIntervalMs: 120,
  lanExpiryMultiplier: 3,
  maxTelemetryRetries: 2,
  syncMode: 'delay_only',
  minDelayFrames: 1,
  maxDelayFrames: 6,
  maxRollbackFrames: 6,
  snapshotIntervalFrames: 30,
  jitterWindowSamples: 10,
  safeDelayChangeIntervalFrames: 10,
  reconnectGraceWindowMs: 15_000,
  telemetryOptIn: false,
  socialContractVersion: '3.0',
  socialMaxRetries: 3,
  socialRetryDelayMs: 50,
  joinLeaseTtlMs: 30_000,
  disconnectLeaseTtlMs: 15_000,
  arbitrationTimeoutMs: 500,
  indicatorSlidingWindowSamples: 5,
  indicatorWindowRangeMs: 5_000,
  indicatorPingThresholdsMs: Object.freeze([80, 150]),
  indicatorLatencyVarianceThresholdsMs: Object.freeze([20, 50]),
  indicatorPacketLossThresholdsPct: Object.freeze([4, 12]),
  indicatorInstabilityThresholds: Object.freeze([0.2, 0.5]),
  indicatorSafeZoneRecoveryRatio: 0.75,
  indicatorCooldownMs: 250,
  controlPlaneMaxReconnectAttempts: 3,
  controlPlaneBaseBackoffMs: 40,
  controlPlaneMaxBackoffMs: 400,
  controlPlaneIdleTimeoutScale: 1.5,
  offlineReportMaxEntries: 10,
  offlineReportMaxBytes: 64 * 1024,
  offlineReportMaxAttempts: 5,
  disconnectReportWaitMs: 300,
});
