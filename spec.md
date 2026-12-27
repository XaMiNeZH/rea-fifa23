# Multiplayer Networking & Session Specification

## 1. Purpose & Scope

This specification defines the **behavior** of a multiplayer networking subsystem for a real-time competitive and cooperative sports game (supporting 1v1, multi-player co-op, and team-vs-team modes). It specifies what the system must do, what data it consumes and produces, how it handles faults and edge cases, and how to verify it.

A developer can implement this specification in any language, engine, or cloud stack without reference to any existing game or proprietary networking library.

### Modes Covered

- **Online Play (Core Scope):** Cloud-orchestrated multiplayer with endpoint discovery, account authentication, connection quality probing, matchmaking, session replication, real-time input synchronization, relay failover, optional voice chat, and post-match reporting.
- **Offline Single-Machine Play (Core Scope):** Local play with no backend dependency when the client is launched offline or cannot reach online services.
- **Local LAN Play (Core Mode — v2 Upgrade):** First-class peer discovery, manual IP:port join, and direct session hosting on a local subnet without requiring internet access, account login, or cloud matchmaking. Enables offline events and keeps the game playable if cloud servers are unreachable or retired.

---

## 2. System Components

```mermaid
flowchart TB
    Client["Game Client (UI + Simulation)"]
    WebUI["Embedded Web / Social View"]
    Dir["Directory Service"]
    Auth["Identity & Token Service"]
    QoS["Quality-of-Service & Ping-Site Service"]
    Match["Matchmaking & Session Service"]
    Transport["Match Transport Layer"]
    Relay["Relay Service (Failover)"]
    Dedi["Dedicated Game Server"]
    Voice["Voice Chat Service"]
    Report["Match Reporting & Stats Service"]
    Social["Social, Presence & Leaderboards"]
    LAN["Local LAN Discovery (Optional Extension)"]

    Client --> Dir
    Client --> Auth
    Client --> QoS
    Client --> Match
    Client --> Transport
    Client --> Voice
    Client --> Report
    Client --> Social
    Client --> WebUI
    WebUI --> Social
    Transport --> Dedi
    Transport --> Relay
    Transport -. "optional local subnet" .-> LAN
```

| Component | Responsibility |
| --- | --- |
| **Game Client** | Runs match simulation, collects local input, renders UI, and drives the multiplayer lifecycle. |
| **Embedded Web / Social View** | Optional isolated browser-like view using its own network stack for news, account screens, or rich social UI. |
| **Directory Service** | Front-door service returning the live backend address, port, and certificate matching constraints for a given environment (dev, staging, cert, production). |
| **Identity & Token Service** | Authenticates players, issues/refreshes access tokens, resolves personas, and stores cross-platform opt-in preferences. |
| **QoS & Ping-Site Service** | Measures latency to regional data centers, checks firewall/NAT behavior, and informs region selection and relay decisions. |
| **Matchmaking & Session Service** | Pairs players according to skill/mode/region/cross-platform rules, creates and tracks match rooms, and replicates room/roster state. |
| **Match Transport Layer** | Abstracts sockets, TLS/HTTPS control traffic, UPnP port mapping, peer-to-peer links, server connections, and encrypted tunneling. |
| **Dedicated Game Server** | Optional server-hosted match endpoint chosen for competitive or large-lobby modes. |
| **Relay Service** | Fallback packet forwarder used when direct peer-to-peer or peer-hosted connections cannot traverse NATs/firewalls. |
| **Voice Chat Service** | Separate audio channel with configurable topology (disabled, peer-to-peer, dedicated, or shared network). |
| **Match Reporting & Stats Service** | Accepts post-match outcomes and detailed statistics to update rankings, records, and leaderboards. |
| **Social, Presence & Leaderboards** | Provides friends lists, invites, groups/clubs, online presence, abuse reporting, and leaderboard queries. |
| **Local LAN Discovery (Optional)** | Broadcast/multicast announcement and direct join on a local subnet when operating without cloud services. |

---

## 3. Client Lifecycle State Machine

```mermaid
stateDiagram-v2
    [*] --> Boot
    Boot --> Offline : "Offline flag or user chooses offline"
    Boot --> ResolvingDirectory : "Online requested"
    ResolvingDirectory --> Authenticating : "Backend endpoint + cert ok"
    ResolvingDirectory --> Error : "Unreachable or TLS mismatch"
    Authenticating --> ProbingNetwork : "Token + persona issued"
    Authenticating --> Error : "Auth rejected / expired"
    ProbingNetwork --> Ready : "Adapters, NAT & ping sites measured"
    ProbingNetwork --> Ready : "Degraded probe (non-fatal)"
    Ready --> Matchmaking : "Start search / create room"
    Matchmaking --> Ready : "Cancelled or timed out"
    Matchmaking --> Connecting : "Match room assigned"
    Connecting --> RelayFallback : "Direct link failed & failover allowed"
    RelayFallback --> InMatch : "Relay tunnel established"
    Connecting --> InMatch : "Direct or dedicated link ready"
    Connecting --> Ready : "All paths failed"
    InMatch --> HostMigration : "Peer host dropped (if supported)"
    HostMigration --> InMatch : "New host elected"
    HostMigration --> Reporting : "Migration failed"
    InMatch --> Reporting : "Match ended / forfeited / desync"
    Reporting --> Ready : "Report sent or queued"
    Error --> Offline : "Fallback to offline"
    Error --> ResolvingDirectory : "User retries"
```

---

## 4. Functional Requirements

### 4.1 Bootstrapping & Endpoint Resolution

- **FR-01:** On startup, if the client is configured for offline mode, it must skip all backend discovery, authentication, and probing and enter `Offline`.
- **FR-02:** When connecting online, the client must query the **Directory Service** over TLS using the configured environment (e.g., production vs. staging) and client identity fields.
- **FR-03:** The Directory Service response must supply the target backend host/IP, port, instance metadata, and optional certificate-verification criteria.
- **FR-04:** The client must support server-supplied address/name remaps and sunset/maintenance notices returned by the Directory Service.
- **FR-05:** All control-plane HTTP/HTTPS and RPC connections must use TLS with strict certificate validation (against bundled/trusted roots and any directory-supplied certificate criteria). Unencrypted fallback is forbidden.
- **FR-06:** Control-plane RPC must run over a framing protocol supporting request/response, server-push notifications, metadata flags, and cancellation.

### 4.2 Authentication & Identity

- **FR-07:** After connecting to the resolved backend, the client must authenticate using platform/account credentials and retrieve an access token, account record, and player persona.
- **FR-08:** If the game runs on multiple platforms, the client must be able to exchange or carry third-party platform tokens and look up users both within the same platform and cross-platform.
- **FR-09:** The client must fetch and cache the player's cross-platform opt-in setting and expose status updates when it changes.
- **FR-10:** The client must refresh expired access tokens transparently where possible, or transition cleanly to re-authentication without crashing an active offline view.

### 4.3 Local Network Probing, NAT Handling & Region Selection

- **FR-11:** Before matchmaking, the client must inspect available local network adapters (IPv4/IPv6, active interface status) without requiring administrator privileges.
- **FR-12:** Unless disabled by a user/launch flag (e.g., disable-UPnP), the client should send local SSDP discovery queries to locate a gateway router and attempt UPnP port mapping for its chosen game port, incrementing the local port on bind conflict when configured.
- **FR-13:** The client must query **QoS** endpoints to determine:
  - Reachable regional data centers ("ping sites") and measured round-trip latency (via UDP/HTTP probes and/or ICMP echo where permitted).
  - Firewall/NAT classification (e.g., open, moderate, strict/symmetric).
  - Observed public IP and port.
- **FR-14:** The client must compute and select a preferred regional ping site based on lowest latency, subject to any allowlist, override, or mode-specific rule (e.g., team/club region override).
- **FR-15:** The client must support periodic QoS refresh bounded by configurable refresh frequency, refresh count limit, and latency-change threshold.
- **FR-16:** The client must retain a restore mechanism for original measured latencies when a temporary override (such as a club/group match) ends.
- **FR-17:** Probe failure must emit a telemetry/error event without blocking offline play or forcing a hard crash; if ping-site data is missing, the client may proceed in a degraded state (e.g., wider region matching or server-side default).

### 4.4 Matchmaking & Session Lifecycle

- **FR-18:** The client must support both:
  - **Automated matchmaking** using structured criteria (mode, skill/division, team size, latency/ping-site rule, expanded-region fallback, and cross-platform requirement).
  - **Direct room creation and joining** (e.g., friendlies, invites, co-op squads, private lobbies, join-by-user-list).
- **FR-19:** Cross-platform matching must enforce compatibility rules (e.g., `must_match` when either participant disables cross-play), returning a specific error code when incompatible players try to join each other.
- **FR-20:** Once a match room is assigned, the session service must replicate canonical room state to all members, including game state, attributes, settings, capacity, team/role slot assignments, player roster, reporting ID, and host identity (if peer-hosted).
- **FR-21:** All mutations (player join/leave, team change, slot change, attribute/settings change, state transition, room destruction) must be delivered as incremental notifications so clients stay consistent without polling.
- **FR-22:** Players must be able to cancel an active matchmaking search or pending join cleanly; late server responses for a canceled request must be ignored or closed without leaving orphan sessions.
- **FR-23:** Support persistent **groups/clubs/co-op squads** that reserve seats and move together into matchmaking and match sessions.

### 4.5 Transport Topology & Relay Failover

- **FR-24:** The session assignment must declare the network topology for the match, supporting all of the following modes:
  - `dedicated_server`: all clients connect to a central server.
  - `peer_hosted`: one client acts as host; others connect to it.
  - `peer_to_peer_full_mesh`: every client connects directly to every other client.
  - `peer_to_peer_partial_mesh`: clients connect to a subset of peers (e.g., squad/team leaders) as assigned.
  - `disabled`: no live match network (local/offline).
- **FR-25:** Each connection group must be identified by distinct local and remote connection-group IDs so multiple logical links and optional tunnels can be tracked independently.
- **FR-26:** When `peer_to_peer_*` or `peer_hosted` is selected and direct connectivity fails within the connection timeout, the client must automatically attempt **relay failover** through the configured Relay Service (if failover is enabled for that topology/mode).
- **FR-27:** The transport layer must support encrypted tunneling between peers/relays when assigned.
- **FR-28:** Connection quality settings (topology, tunnel options, timeouts, and relay policy) should be server-driven and overridable by configuration for testing.

### 4.6 Real-Time Match Synchronization & Quality Monitoring

- **FR-29:** During an active match, each client must transmit compact, sequenced player **controller-input packets** via a bounded outgoing/incoming queue with configurable frame delay (`input_delay` / `frame_delay`) and optional input repetition to mask brief packet loss.
- **FR-30:** Clients must simulate deterministically at a target tick rate (Hz) and advance simulation frames only when all required inputs for that frame (local and remote, or server-confirmed) are available, or as governed by the mode's buffering policy.
- **FR-31:** If the outbound or inbound input queue approaches or exceeds capacity, the client must report a buffer-overflow condition and trigger throttling, stall recovery, or clean session termination rather than corrupting memory or state.
- **FR-32:** The client must continuously measure and expose match quality metrics:
  - Round-trip latency / ping
  - Upstream and downstream packet-loss ratios (local and remote views)
  - Observed server/peer tick rate (Hz)
  - Warning and critical packet-loss thresholds (driving optional UI quality indicators)
- **FR-33:** The client must detect simulation divergence (**desync**) across participants (e.g., via periodic state checksums), record diagnostic artifacts (match ID, desync group ID, callstack/log snapshots when enabled), upload them when reporting is permitted, and end the match with an explicit `desync` outcome rather than letting players silently see different games.

### 4.7 Host Migration (Peer-Hosted Modes)

- **FR-34:** When a host disconnects during a `peer_hosted` session and host migration is enabled, the session service must notify remaining clients and coordinate election/promotion of a replacement host.
- **FR-35:** Clients must report migration status updates back to the session service and resume play if a new host succeeds; otherwise, the match ends gracefully and reports the outcome.

### 4.8 Optional Voice Chat

- **FR-36:** Voice chat must operate as an independent subsystem with configurable topology: `disabled`, `peer_to_peer`, `dedicated_server`, or `shared_network`.
- **FR-37:** Clients must support mute toggling, volume adjustment, headset connection status events, and start/end transmission notifications.
- **FR-38:** Voice failure or missing headset must never interrupt match gameplay or control-plane networking.

### 4.9 Post-Match Reporting & Social Features

- **FR-39:** When a match finishes (normal completion, forfeit, disconnect, or desync), the client (and/or dedicated server) must submit a structured **match report** tagged with the session's reporting ID and mode-specific schema (solo, head-to-head, co-op, club/team, friendly/competitive).
- **FR-40:** The client must support ancillary online services over HTTPS/gRPC: friends lists, presence updates, game invites, player search, groups/clubs, leaderboards, stats queries, abuse/content reporting, and runtime feature flags/experiments.
- **FR-41:** Telemetry events (QoS errors, matchmaking lifecycle, session extensions, packet-loss summaries, desync summaries) should be batched and sent asynchronously without blocking frame rendering.

### 4.10 Local LAN Discovery *(Optional Design Extension)*

- **FR-42:** When the user selects **Local LAN**, the client may skip the Directory, Identity, and Matchmaking services and bind a UDP discovery socket on a documented local port.
- **FR-43:** A LAN host broadcasts/multicasts periodic presence announcements (containing session ID, host name, mode, current/max players, game version/build hash, and listen port) on the local subnet.
- **FR-44:** Browsing clients collect announcements, expire entries that miss consecutive beacons (e.g., 3× beacon interval), and allow direct join over the host's IP/port using the same **Input Synchronization** layer (FR-29–FR-33).
- **FR-45:** A LAN joiner must also support direct IP:port entry in case subnet broadcast/multicast is blocked.
- **FR-46:** Version/build hash must match strictly before admitting a LAN player; LAN matches use local display names and do not submit online match reports.

### 4.11 Reliability, Responsiveness & Player Control *(v2 Upgrades)*

- **FR-47 (First-Class Offline & LAN Endurance):** Local LAN play must require zero cloud credentials, tokens, or directory resolution. When the Directory Service reports a sunset/maintenance status or prolonged outage, the client must present a one-click fallback to **Offline** or **Local LAN**.
- **FR-48 (Dual-Stack & Subnet Portability):** LAN discovery should support IPv4 broadcast/multicast alongside optional IPv6 link-local discovery, falling back cleanly to manual `host:port` entry when multicast/broadcast is blocked by routers or guest Wi-Fi.
- **FR-49 (Hybrid Delay + Bounded Rollback Sync):** In addition to `delay_only` input sync, the client must support a `rollback_assisted` mode that predicts missing remote inputs, executes within a bounded rollback window (e.g., 4–8 frames) using deterministic state snapshots, and caps misprediction corrections to keep controls responsive without visual warping.
- **FR-50 (Adaptive Jitter & Delay Smoothing):** Rather than locking a fixed frame delay for the entire match, the sync engine must monitor rolling jitter (variance in arrival times) and adjust delay smoothly within configured min/max bounds (e.g., 1–6 frames), changing delay only at safe frame boundaries.
- **FR-51 (Mid-Match Reconnect Grace Window):** When a player's connection drops transiently during a match, the session must pause or enter a grace window (default 15 seconds) instead of forfeiting immediately. The reconnecting client authenticates with a single-use, session-bound **resume token**.
- **FR-52 (State-Snapshot Resync):** Upon valid reconnect, the host or dedicated server transmits a compressed, integrity-checked deterministic state snapshot (plus trailing buffered inputs) so the returning player resumes from the exact authoritative frame without restarting the match.
- **FR-53 (Pre-Match Network Transparency):** Before confirming match entry, the client must surface exact connection facts: assigned topology (`dedicated_server`, `direct_p2p`, `relayed`, or `lan`), selected regional ping site, estimated RTT, jitter, packet loss, and NAT type.
- **FR-54 (User Latency Cap & Region Preference):** Players must be able to set an optional **maximum acceptable RTT**, preferred region(s), and an explicit preference to avoid relayed matches when a lower-latency option is available; the UI must warn when relaxing constraints.
- **FR-55 (Signed Checkpoints & Replay Auditability):** During competitive matches, clients and/or dedicated servers must emit periodic input-hash checkpoints and retain a compact deterministic replay log of inputs and seeds so desyncs or disputed outcomes can be replayed and verified objectively.
- **FR-56 (Server-Assisted Match Result Verification):** Competitive rankings should treat client-submitted match reports as advisory unless corroborated by matching peer hashes, dedicated-server authority, or verified replay replayability.
- **FR-57 (Opt-In Telemetry):** Non-essential performance/usage telemetry must be strictly opt-in and off by default in privacy-sensitive regions; disabling telemetry must never affect matchmaking, gameplay, or QoS probing.
- **FR-58 (One-Click Redacted Diagnostic Export):** The client must allow players to export a local troubleshooting bundle (connection timeline, ping/jitter/loss summary, NAT/UPnP status, topology, and error codes) with tokens, credentials, and raw IP addresses redacted by default.

---

## 5. Data Requirements

All field names below are generic contracts.

### 5.1 Directory Request & Response
- **Request:** `client_version`, `platform`, `environment`, `locale`, `product_id`, optional `first_party_id`.
- **Response:** `backend_host`, `backend_port`, `instance_type`, `address_remaps[]`, `name_remaps[]`, `ca_cert_match_criteria[]`, `sunset_notices[]`.

### 5.2 Identity & Session Profile
- `account_id`, `persona_id`, `display_name`, `platform_id`, `access_token`, `token_type`, `token_expiry_utc`, `entitlement_status`, `crossplay_opt_in` (`enabled` | `disabled`).

### 5.3 Local Network & QoS Profile
- `local_interfaces[]` (`ip`, `family`, `up`, `mtu`)
- `upnp_status` (`disabled` | `not_found` | `mapped` | `failed`, `external_ip`, `external_port`, `local_port`)
- `nat_type` (`open` | `moderate` | `strict` | `unknown`)
- `ping_sites[]` (`alias`, `region`, `latency_ms`, `packet_loss_pct`, `measured_at_utc`)
- `selected_ping_site`, `selection_method`, `override_ping_site` (nullable)

### 5.4 Matchmaking Criteria & Session State
- **Search Request:** `mode_id`, `matchmaking_type`, `skill_rating`, `team_size`, `crossplay_policy` (`must_match` | `allow_cross`), `ping_site_alias`, `expanded_ping_site_rules`, `custom_attributes{}`.
- **Session State:** `session_id`, `reporting_id`, `state`, `topology` (`dedicated_server` | `peer_hosted` | `peer_to_peer_full_mesh` | `peer_to_peer_partial_mesh` | `disabled`), `host_player_id`, `max_players`, `entry_criteria{}`, `settings{}`, `attributes{}`, `players[]` (`player_id`, `persona_id`, `platform_id`, `team_id`, `role_slot`, `conn_group_id`, `connection_state`), `relay_endpoint` (nullable), `tunnel_config` (nullable).

### 5.5 Real-Time Input Packet & Quality Metrics
- **Input Packet:** `session_id`, `sender_conn_group_id`, `frame_number`, `ack_frame`, `input_delay_frames`, `input_payload_bytes`, `redundant_frames[]` (optional), optional `state_checksum`.
- **Quality Snapshot:** `rtt_ms`, `down_packet_loss`, `up_packet_loss`, `local_loss_alert` (`none` | `high` | `critical`), `remote_loss_alert`, `effective_tick_rate_hz`, `frame_delay_applied`.
- **Desync Record:** `session_id`, `desync_id`, `desync_group`, `frame_number`, `local_checksum`, `remote_checksum`, `diagnostic_log_ref` (nullable).

### 5.6 Voice State
- `voip_topology`, `local_mute`, `output_volume`, `headset_connected`, `remote_peers[]` (`player_id`, `speaking`, `muted`).

### 5.7 Post-Match Report
- `reporting_id`, `mode_schema_type`, `termination_reason` (`completed` | `forfeit` | `disconnect` | `desync` | `host_failed`), `match_duration_s`, `player_reports[]` (`player_id`, `team_id`, `score`, `stats{}`), `squad_details` (nullable), `desync_id` (nullable).

### 5.8 Optional LAN Beacon Packet
- `magic`, `protocol_version`, `build_hash`, `session_id`, `host_name`, `mode_id`, `current_players`, `max_players`, `game_port`, `timestamp_ms`.

### 5.9 Upgrade Data Contracts *(v2)*
- **Sync Policy & Rollback Config:** `sync_mode` (`delay_only` | `rollback_assisted`), `min_delay_frames`, `max_delay_frames`, `max_rollback_frames`, `snapshot_interval_frames`, `jitter_window_samples`.
- **Resume Token & Snapshot:** `resume_token`, `session_id`, `player_id`, `expires_at_utc`, `snapshot_frame`, `snapshot_checksum`, `snapshot_bytes`, `trailing_inputs[]`.
- **Pre-Match Network Preview:** `topology` (`dedicated_server` | `direct_p2p` | `relayed` | `lan`), `ping_site_alias`, `region`, `estimated_rtt_ms`, `jitter_ms`, `packet_loss_pct`, `nat_type`, `meets_user_ping_cap` (`boolean`).
- **Matchmaking User Preferences:** `max_rtt_ms` (nullable), `preferred_regions[]`, `avoid_relay` (`boolean`), `telemetry_opt_in` (`boolean`).
- **Checkpoint / Dispute Record:** `session_id`, `reporting_id`, `checkpoint_frame`, `seed`, `input_log_digest`, `state_checksum`, `replay_ref` (nullable), `verification_status` (`verified` | `pending` | `disputed`).
- **Redacted Diagnostic Bundle:** `exported_at_utc`, `client_version`, `build_hash`, `state_transitions[]`, `nat_type`, `upnp_status` (IPs stripped), `selected_ping_site`, `quality_timeline[]`, `error_codes[]`, `redacted` (`true`).

---

## 6. Edge Cases & Error Handling

| Scenario | Required Behavior |
| --- | --- |
| **Directory unreachable / DNS failure** | Retry with bounded backoff; if still unreachable, show a clear network error and offer retry or Offline mode. |
| **TLS certificate mismatch or expired cert** | Abort connection immediately (no plaintext fallback); log error code and notify user. |
| **Access token expired mid-session** | Attempt silent refresh; if refresh fails while in menu, return to login/offline; do not drop an active local/offline match. |
| **No network adapter active** | Report offline state immediately without hanging on DNS or socket timeouts. |
| **UPnP disabled (`-no-upnp`), absent, or router returns error** | Skip mapping silently, continue with QoS probe and NAT classification; rely on relay failover if direct connection fails. |
| **Local game port already bound** | If port auto-increment is enabled, try the next port up to a bounded retry count; otherwise surface bind error. |
| **Strict / symmetric NAT between two peers** | Detect failed direct handshake before timeout expires; automatically promote the link to the Relay Service when failover is enabled. |
| **Relay failover also fails** | Abort session setup, release all sockets/tunnels, notify matchmaking/session service so no ghost seat remains, return user to `Ready` with a clear connection error. |
| **Ping-site probe fails or times out** | Record a QoS error event; allow matchmaking using last known valid latencies or server-default expansion rules (if permitted by mode). |
| **User cancels matchmaking while match is being finalized** | Send cancel request; if a late session-setup notification arrives afterward, immediately issue leave/destroy for that session and remain in `Ready`. |
| **Cross-play mismatch** | Reject join/invite with a distinct cross-play-disabled error code and show an explanatory message naming the setting mismatch. |
| **Dedicated server unavailable** | Matchmaking service returns capacity/unavailable error; client retries or surfaces temporary outage without corrupting UI state. |
| **Peer disconnect mid-match** | Wait for brief reconnect grace window; if unrecovered, finalize with `disconnect` reason and submit report containing known partial data. |
| **Peer host disconnects (`peer_hosted`)** | Trigger host migration if enabled; if no eligible replacement or migration times out, terminate gracefully with `host_failed` outcome. |
| **Input queue overflow** | Emit overflow warning, pause local frame advancement briefly to drain/resync; if overflow persists beyond timeout, cleanly end the match with connection error. |
| **High / critical packet loss** | Raise UI quality warning indicator; apply configured input repetition/delay smoothing; never drop simulation determinism silently. |
| **Simulation desync detected** | Capture checksum + optional logs, send desync report (if enabled), terminate match with `desync` outcome, and do not award false win/loss from corrupted state. |
| **Duplicate or late post-match report** | Reporting service must treat `reporting_id` + `player_id` submissions as idempotent; client discards failed telemetry uploads after bounded retries. |
| **Voice subsystem error / headset unplugged** | Transition voice to degraded/disabled state, fire status event, and keep match audio/input running normally. |
| **Embedded web view unreachable** | Display inline error/retry inside the web view without blocking core game navigation. |
| **LAN: broadcast blocked or different subnet** | Allow manual IP:port direct join; validate build hash and show clear mismatch or unreachable error. |
| **LAN: host exits while clients are in lobby/match** | Stop beacon emission immediately; clients time out after missed heartbeats and return cleanly to lobby browser. |
| **LAN: build/version mismatch** | Reject join during handshake before entering session state, displaying both versions. |
| **Backend sunset / prolonged outage *(v2)*** | Surface maintenance/sunset notice immediately and offer one-click launch into **Offline** or **Local LAN** mode with no login wall. |
| **Max-ping cap yields no matches *(v2)*** | Keep searching within cap; offer a clear user prompt to relax the RTT cap or add regions rather than silently connecting to a high-ping match. |
| **Transient mid-match drop *(v2)*** | Enter 15 s reconnect grace window; if client returns with valid resume token, transfer verified snapshot and resume; otherwise finalize as `disconnect`. |
| **Expired or reused resume token *(v2)*** | Reject reconnect cleanly without altering the running match; finalize departed slot as disconnected when grace window expires. |
| **Snapshot checksum mismatch on reconnect *(v2)*** | Abort resume, log integrity error, and end match with `desync` outcome rather than entering a diverged state. |
| **Rollback window exceeded *(v2)*** | Clamp rollback depth to `max_rollback_frames`, briefly increase adaptive delay toward safe ceiling, and surface a network warning. |
| **Conflicting client match reports *(v2)*** | Mark report `disputed`, retain checkpoint/replay digest, and withhold automatic rank/leaderboard update until resolved. |
| **Diagnostic export with secrets present *(v2)*** | Strip access tokens, refresh tokens, credentials, and raw IP addresses before writing the bundle; mark `redacted: true`. |

---

## 7. Verification Test Cases

| ID | Category | Preconditions | Steps | Expected Result |
| --- | --- | --- | --- | --- |
| **TC-01** | Boot / Offline | Offline flag set (or internet disconnected) | Launch game client | Enters `Offline` immediately with zero blocking network calls or crashes. |
| **TC-02** | Directory / TLS | Staging directory up with valid cert | Launch online | Resolves backend host/port, validates cert, proceeds to `Authenticating`. |
| **TC-03** | TLS Security | Directory presents mismatched/expired cert | Launch online | Connection aborted immediately; no plaintext fallback; clear error shown. |
| **TC-04** | Auth & Token Refresh | Valid account, short-lived token | Authenticate, wait past expiry, trigger RPC | Token refreshes transparently (or prompts re-auth cleanly) without crashing. |
| **TC-05** | UPnP Mapping | Router with UPnP enabled | Run network probe | Discovers gateway, maps game port, records external IP/port. |
| **TC-06** | UPnP Opt-Out | Launch with disable-UPnP flag | Run network probe | Sends zero SSDP discovery packets; probe completes using direct/QoS checks only. |
| **TC-07** | Port Conflict | Configured local port occupied by another process | Start client with auto-increment enabled | Automatically binds next available port and records it. |
| **TC-08** | Ping-Site Selection | Two mock ping sites: 20 ms and 120 ms | Run QoS probe | Selects the 20 ms site; after a temporary override ends, restores 20 ms value. |
| **TC-09** | QoS Failure Tolerance | QoS endpoint unreachable | Run network probe | Emits QoS error telemetry; does not crash; degrades per policy. |
| **TC-10** | Matchmaking Happy Path | Two authenticated clients, compatible region/mode | Both start matchmaking | Both receive matching `session_id`, `reporting_id`, replicated roster, and team slots. |
| **TC-11** | Matchmaking Cancel Race | Client A cancels just as match is assigned | Simulate delayed setup notification | Client A leaves/cleans up the assigned room and returns cleanly to `Ready`; no orphan session. |
| **TC-12** | Cross-Play Enforcement | Client A cross-play off, Client B on different platform | Client A invites/matches Client B | Rejected with cross-play mismatch error code; clear user message shown. |
| **TC-13** | Dedicated Server Match | Session assigned `dedicated_server` | Connect both clients and play full match | Both exchange inputs via server, observe server tick rate, and finish cleanly. |
| **TC-14** | Direct P2P Match | Session assigned `peer_to_peer_full_mesh`, open NATs | Connect and play | Direct link established without relay traffic; inputs remain synchronized. |
| **TC-15** | Relay Failover | Two clients behind simulated symmetric NATs | Start `peer_to_peer` match with failover on | Direct handshake times out, client transparently fails over to Relay Service, match proceeds. |
| **TC-16** | All Paths Failed | Symmetric NAT + Relay unreachable | Start match | Setup aborts cleanly, sockets released, session closed, user returned to `Ready`. |
| **TC-17** | Packet Loss & Smoothing | Inject 5% and 15% packet loss on test link | Play 2-minute match | Quality alerts cross warning then critical thresholds; UI indicator updates; match stays in sync within delay budget. |
| **TC-18** | Input Queue Overflow | Stall remote consumer past queue limit | Continue sending inputs | Overflow detected and reported; no crash/corruption; session stalls or closes cleanly. |
| **TC-19** | Desync Detection | Force diverging state checksum on one client | Play until checksum interval | Desync detected, `desync_id` logged/uploaded, match ends with `desync` reason (no corrupt result submitted). |
| **TC-20** | Host Migration | `peer_hosted` 3+ player match | Kill host process mid-match | Remaining players receive migration notice; new host promoted or graceful `host_failed` exit occurs. |
| **TC-21** | Voice Isolation | Match active with voice enabled | Unplug headset / block voice port | Voice reports degraded/disabled; match gameplay and input transport continue unaffected. |
| **TC-22** | Post-Match Idempotency | Completed match | Submit same `reporting_id` report twice | Backend accepts once and deduplicates the second submission without double-crediting stats. |
| **TC-23** | LAN Discovery *(Optional)* | Two clients on same subnet, no internet | Host starts LAN lobby; client browses | Client discovers host via beacon, joins directly, and plays using identical input-sync layer. |
| **TC-24** | LAN Version Check *(Optional)* | Two clients with different `build_hash` | Client attempts direct IP join | Rejected during handshake with version-mismatch message before entering match. |
| **TC-25** | LAN Host Exit *(Optional)* | Active LAN lobby/match | Close host process | Lobby entry expires after missed beacons; connected client returns cleanly to lobby browser. |
| **TC-26** | Sunset / Outage LAN Fallback *(v2)* | Directory returns sunset notice or times out | Launch client | Shows sunset/outage banner and allows one-click switch to **Offline** or **Local LAN** with zero login required. |
| **TC-27** | Hybrid Rollback Sync *(v2)* | `rollback_assisted` mode, `max_rollback_frames = 6` | Drop 3 consecutive remote input packets, then deliver delayed frame | Client predicts locally, rolls back and replays cleanly within window, and matches peer checksum after reconciliation. |
| **TC-28** | Adaptive Jitter Delay *(v2)* | Simulated jitter rising from 5 ms to 45 ms | Run match for 60 s | Applied frame delay increases smoothly within `[min_delay_frames, max_delay_frames]` only at safe boundaries; decreases gradually after link stabilizes. |
| **TC-29** | Mid-Match Reconnect *(v2)* | Active match with grace window enabled | Drop client B for 3 s, reconnect with valid resume token | Client B receives verified snapshot + trailing inputs, checksums match, and match resumes seamlessly. |
| **TC-30** | Resume Token Security *(v2)* | Expired or already-used resume token | Attempt reconnect | Rejected with auth/expired error; active session remains protected. |
| **TC-31** | Pre-Match Preview & Ping Cap *(v2)* | User sets `max_rtt_ms = 50`; match candidates at 30 ms and 110 ms | Start matchmaking | Shows exact topology, region, RTT, jitter, and NAT before join; never silently assigns the 110 ms match without user approval. |
| **TC-32** | Report Verification & Disputes *(v2)* | Peer A reports 3–0, Peer B reports 0–3 with mismatched checkpoint hashes | Submit both reports | Backend marks outcome `disputed`, stores checkpoint digests, and does not blindly update leaderboard rankings. |
| **TC-33** | Opt-In Telemetry & Redacted Export *(v2)* | Telemetry disabled; session contains tokens and IPs | Play and export diagnostic bundle | Zero non-essential telemetry packets sent; exported JSON contains timeline/metrics/errors with tokens and raw IPs redacted (`redacted: true`). |
