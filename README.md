# Multiplayer Networking & Session Engine

Clean-room Node.js (v24+, zero external dependencies) implementation of the behavioral specification in [spec.md](./spec.md).

## Modules

- `src/directory-service.mjs` — Strict TLS Directory Service and endpoint resolver.
- `src/identity-service.mjs` — Account login, access/refresh tokens, expiry, cross-play opt-in, persona lookup.
- `src/qos-service.mjs` & `src/network-prober.mjs` — Local adapter inspection, SSDP/UPnP discovery & port mapping (with opt-out), port conflict auto-increment, ping-site latency selection, temporary override/restore.
- `src/matchmaking-service.mjs` — Automated matchmaking, room creation/join, cross-play policy checks, incremental push notifications, cancel-race cleanup, host migration, idempotent match reporting, leaderboards, and telemetry.
- `src/dedicated-server.mjs`, `src/relay-service.mjs`, `src/transport.mjs` — UDP transport supporting `dedicated_server`, `peer_hosted`, `peer_to_peer_full_mesh`, `peer_to_peer_partial_mesh`, `disabled`, AES-256-GCM tunneling, and automatic relay failover.
- `src/input-sync.mjs` — Bounded input queues, frame delay, redundant frames, packet-loss alert thresholds, overflow detection, and checksum desync detection.
- `src/voice-service.mjs` — Isolated voice chat state and fault handling.
- `src/lan-discovery.mjs` — Optional Local LAN discovery beacons, TTL expiry, direct IP:port join, and strict build-hash handshake check.
- `src/client.mjs` — Orchestrates the full client lifecycle state machine.

## Run Tests

Requires Node.js >= 22 and `openssl` (used by test helpers to generate temporary TLS certificates).

```bash
npm run test:verbose
```
