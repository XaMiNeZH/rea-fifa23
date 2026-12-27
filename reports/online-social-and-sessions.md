# FIFA 23 Online Multiplayer, Social, Cross-Play, Reconnect, Reporting & EAWebKit Report

## Scope & Methodology

- **Target installation:** `/run/media/xaminezh/Windows/Games/FIFA 23`
- **Artifacts examined (read-only):**
  - `FIFA23.exe` — 529,263,104 bytes (`0x1f8bea00`), ImageBase `0x140000000`, PE64. Scanned **only** the `.rdata` section (file offset `0x07b37400`, size `0x01ab7e00`, VA `0x147b3a000`–`0x1495f1e00`, slice SHA-256 `e05f41660b4fd1b0f6d48c8300e779b498cfd1c74971bad8a619b5d9d18ef150`). Extracted `276,136` ASCII strings (`>= 4` chars) and `478` UTF-16LE strings (`>= 5` chars). **Did not** open `FIFA23.exe` in Ghidra.
  - `EAWebKit.dll` — 22,025,776 bytes, SHA-256 `2058c70f07de441a4a32651dfc84b481c042aa813db80ce541d9153f6c8b665a`. Analyzed via REA `inspect_native_exports` plus read-only ASCII string scan (`76,988` strings `>= 5` chars).
- **Explicit exclusions:** `anadius64.dll`, `anadius.cfg`, `FakeEAACLauncher`, `EAAntiCheat*`, DRM, `.anadius`/`.spfor` sections, and crack/emulator files were **not** inspected. No binaries were copied into the repository, and no git commits were made.
- **File-offset to VA conversion:** For `FIFA23.exe` `.rdata`, `VA = 0x140000000 + (file_offset - 0x07b37400) + 0x07b3a000 = 0x140000000 + file_offset + 0x2c00`.

### REA Evidence IDs Used

| Evidence ID | Operation | Subject | Key Result |
| --- | --- | --- | --- |
| `ev_cf4bdef8936f52169027a7f39d8595124f1f6c6a62730c869ba1b81fa72eaaf8` | `inspect_native_exports` (retained complete) | `EAWebKit.dll` | 1 PE export, 0 header anomalies, 0 issues |
| `ev_75b657cfa9b9d4936b3ebc6ed5759458c738a3faeb6d1b9edfc333bf8fb71ec9` | `inspect_analysis_view` (`summary`) | `EAWebKit.dll` | `amd64`, PE64, `image_base: 0x180000000`, `export_count: 1` |
| `ev_1970bfbed5bbddf9e21b2ebea2a5ac3841b0ab98f35231d23f9ecd18531335e5` | `inspect_analysis_view` (`native-exports`, page 0) | `EAWebKit.dll` | `CreateEAWebkitInstance`, ordinal `1`, RVA `0x9dba40`, VA `0x1809dba40`, `forwarder: null` |

---

## Confidence Tag Legend

- **CONFIRMED** — Directly observed in `.rdata` bytes (with exact file offset) or REA Evidence ID.
- **INFERRED** — Architectural relationship deduced from co-located names, RPC/message patterns, or naming conventions (not verified by control-flow decompilation).
- **UNKNOWN** — Runtime value, server-side behavior, or code path not present in the inspected static slices.

---

## 1. Social, Friends, Presence, Invites, Groups, Clubs & Co-op Lobby Reservation

### 1.1 Goji Client Orchestration Layer

- **CONFIRMED** — `EA::Goji::GojiCore` (`0x080114d8`) uses futex-guarded queues for event dispatchers, request IDs, request-flow factories, request handles, cancellation queue, request-flow interface queues, and connect identity state (`0x080114f8`–`0x08011620`, `0x08012800`), plus `EA::Goji::DataCache` (`0x08017478`–`0x080174c0`) and `GojiHandleManager::mFutex` (`0x080a2458`).
- **CONFIRMED** — HTTP retry configuration keys exist: `GOJI_HTTP_SERVICE_NUMBER_OF_RETRY_ATTEMPTS` (`0x08012190`), `GOJI_HTTP_SERVICE_RETRY_DELAY_IN_SECONDS` (`0x080121c0`), and `GOJI_USER_INFO_EXPIRY_TIME_IN_SEC` (`0x0801afb0`). Exact default numeric values are **UNKNOWN** (not stored adjacent to these keys in `.rdata`).
- **CONFIRMED** — 30 named Goji services appear contiguously at `0x08011638`–`0x08011948`:
  - Core/transport: `Goji Http Service`, `Goji Blaze Rpc Service`, `Goji Matchmaking Service`, `Goji Connection Service`, `Goji Nucleus Service`, `Goji Game Service`, `Goji External Service`, `Goji UserService`, `Goji MatchCodeGenService`, `Goji CensusDataService`, `Goji EconomyService`, `Goji WorldCupService`.
  - Social/groups/clubs: `Goji Gamegroup Service`, `Goji Club Service`, `Goji Messaging Service`, `Goji Profanity Service`, `Goji Abuse Reporting Service`, `Goji ThirdPartyOptIn Service`, `Goji UserActivityTracker Service`.
  - EADP services: `Goji EADP Groups Service`, `Goji EADP Stats Service`, `Goji EADP Friends Service`, `Goji EADPPlayerSearchService`, `Goji EADPPlayerCardService`, `Goji EADPPlatformFriends`, `Goji EADPGameInvites`, `Goji EADPNotifications`, `Goji EADPFoundationService`.
  - Overlay/telemetry: `Goji Photon`, `Goji AdeptTelemetryService`.

### 1.2 Blaze Components & RPC Surface

- **CONFIRMED** — Top-level `Blaze::*` namespace counts in `.rdata` include:
  - `Blaze::GameManager` (270), `Blaze::GameReporting` (145), `Blaze::Clubs` (136), `Blaze::proclubscustom` (49), `Blaze::VProGrowthUnlocks` (49), `Blaze::Stats` (47), `Blaze::OsdkWebOfferSurvey` (45), `Blaze::Authentication` (42), `Blaze::Economy` (36), `Blaze::Util` (31), `Blaze::FifaGroups` (29), `Blaze::SponsoredEvents` (24), `Blaze::FifaCups` (23), `Blaze::OSDKTournaments` (22), `Blaze::Association` (20), `Blaze::Redirector` (20), `Blaze::Messaging` (18), `Blaze::CoopSeason` (16), `Blaze::FifaStats` (15), `Blaze::CgdStats` (13), `Blaze::UserActivityTracker` (12), `Blaze::OAuth` (12), `Blaze::OSDKSettings` (10), `Blaze::ContentReporter` (8), `Blaze::WorldCup` (7), `Blaze::Nucleus` (7), `Blaze::RedirectorFramework` (7), `Blaze::EASFC` (5), `Blaze::Perf` (5), `Blaze::PlayTime` (5), `Blaze::CensusData` (5), `Blaze::MatchCodeGen` (4), `Blaze::EaAccess` (3), `Blaze::ClientState` (3), `Blaze::ThirdPartyOptIn` (1).
- **CONFIRMED** — Key social/group/club/co-op Blaze contracts:
  - `Blaze::Clubs` (`0x08422bb0`–`0x08429388`): club settings, news/localized news, memberships, `MemberOnlineStatus`, `UpdateMemberOnlineStatusRequest`, invitations/petitions, rivalries (`ClubRival`), records, awards, `ClubGameSummary`, plus `OSDK_CLUBS_*` rules and error codes (`0x080d1bb8`–`0x080f0ff0`, e.g., club jumping checks, max clubs, GM/creator checks, password/ban/petition rules).
  - `Blaze::proclubscustom` (`0x07f8aee8`–`0x07f8c370`): `customizationSettings`, `CustomTactics`, `FormationData`, `TacticPresetsProfileData`, `DropInSettings`, `AvatarData`, `GrowthCapInfo`, `grantMatchAwardsRequest`, `SkillGameAwardBreakdown`.
  - `Blaze::CoopSeason` (`0x07f78500`–`0x07f79550`): `ReservedCoopId`, `CoopPairData`, `GetAllCoopIds`, `GetCoopIdData`, `SetCoopIdData`, `RemoveCoopIdData`.
  - `Blaze::FifaGroups` (`0x07f7fc88`–`0x07f80710`): `CreateInstance`, `DeleteInstance`, `DeleteMember`, `JoinGroup`, `SetInstanceAttribute`, `SetMultipleInstanceAttributes`, `RenameGroupInstance`, `MergeGroupInstances`, `MergeNotification`.
  - `Blaze::Association` (`0x080db5c8`–`0x0843cee8`): user list/friend/block-style lists (`UpdateListsRequest`, `UpdateListMembersRequest`, `GetMemberHashRequest`, `CheckListMembershipRequest`, `CheckListContainsMembersRequest`).
  - `Blaze::Messaging` (`0x0842b5d0`–`0x0842ba10`): `ClientMessage`, `SendGlobalMessageRequest`, `FetchMessageRequest`, `PurgeMessageRequest`, `TouchMessageRequest`, `SendSourceMessageRequest`.
  - `Blaze::ContentReporter` (`0x07f78258`–`0x07f78480`): `FileReportRequest`, `FileOnlineReportRequest`, `FileFUTReportRequest`, `FileSSFReportRequest`, `CommonAbuseReport`.
  - `Blaze::UserActivityTracker` (`0x07f8e558`–`0x07f8e930`): `SubmitUserActivityRequest`, `InitializeUserActivityTrackerRequest`, `IncrementMatchPlayedResponse`, `GetMatchMakingPlatformPriorityResponse`.
  - `Blaze::GameManager` incremental notifications (`0x084074f0`–`0x0840f4d0`): `NotifyGameSetup`, `NotifyPlayerJoining`, `NotifyPlayerJoinCompleted`, `NotifyPlayerRemoved`, `NotifyGameAttribChange`, `NotifyGameSettingsChange`, `NotifyGameCapacityChange`, `NotifyPlayerAttribChange`, `NotifyGameStateChange`, `NotifyGameReset`, `NotifyGameReportingIdChange`, `NotifyGameRemoved`, `NotifyGamePlayerStateChange`, `NotifyGamePlayerTeamRoleSlotChange`, `NotifyGameTeamIdChange`, `NotifyGameNameChange`, `NotifyMatchmakingAsyncStatus`, `NotifyMatchmakingFinished`, `NotifyMatchmakingSessionConnectionValidated`, `NotifyMatchmakingReservedExternalPlayers`, `NotifyMatchmakingPseudoSuccess`, `NotifyGameListUpdate`.

### 1.3 Co-op Lobby, Gamegroup & Reservation Architecture

- **CONFIRMED** — Gamegroup lifecycle: `FifaOnline::GamegroupClientManager` (`0x07f9bb78`), `FifaOnline::GamegroupInviteHelper` (`0x07f9bba0`), `CreateOrJoinGamegroupResponse` (`0x08012e70`), `LeaveGamegroupResponse` (`0x08012ed8`), `SetGamegroupAttribute` (`0x080ce898`), `LeaveGamegroup` (`0x080d0628`), `GamegroupGameDestructingEvent` (`0x08012f90`), and events `EVENT_GAMEGROUP_ENTER/LEAVE/LOCK/UNLOCK_SUCCESS/FAILURE`, `EVENT_GAMEGROUP_USER_JOINED/REMOVED` (`0x080e5450`–`0x080e57a0`).
- **CONFIRMED** — Club lobby hooks: `FifaOnline::mClubLobbyObserver` (`0x07f98d20`), `FifaOnline::mClubLobbySendChatCallback` (`0x07f98d40`), `ClubsLobbyTacticPresets` (`0x0850c880`), `CLUB_LOBBY_ARBITRATOR_DP` (`0x084ba518`).
- **CONFIRMED** — FUT Co-op lobby entity/UI flow: `FUTCoopLobbyEntity` (`0x07fbeec0`), `FUTCoopLobbyUpdateEvent` (`0x07e6cf78`, `0x07fc0c00`), `ONLINE/COOP_LOBBY_USE_TEMPLATE` (`0x084be6d0`), and UI actions `futCoopLobbyOpen/Close/Hide/Unhide/ReportPlayer/OverlayExit/InviteSent/InviteCancelled/LeaveGame/LeaveOverlay/LeaveGameSession/SublevelReady/PlayersLoaded` (`0x084fb900`–`0x084fbaa0`).
- **CONFIRMED** — Reservation primitives: `InitialReservationSize` (`0x07d001c8`), `coreReservationSize` (`0x08066cc8`), `DisconnectReservation` (`0x083fed60`), `HasDisconnectReservation` (`0x083ff770`), `onPlayerJoinedFromReservation` (`0x08420b90`), `NotifyPlayerClaimingReservation` (`0x08433920`), `PLAYER_RESERVATION_TIMEOUT` (`0x07f826f0`), `RESERVATION_TRANSFER_TO_NEW_USER` (`0x07f82760`), `DISCONNECT_RESERVATION_TIMEOUT` (`0x083ff478`), `GAMEMANAGER_ERR_RESERVED_GAME_ID_INVALID` (`0x084325b0`), `GAMEMANAGER_ERR_RESERVATION_ALREADY_EXISTS` (`0x08432c18`), `GAMEMANAGER_ERR_NO_RESERVATION_FOUND` (`0x08432c48`).
- **CONFIRMED** — Pre-game lobby arbitration: `EVENT_PREGAME_ARBITRATOR_IS_READY`, `EVENT_PREGAME_GROUP_ATTRIBUTE_ARBITRATION_REQUEST`, `EVENT_PREGAME_GROUP_FOR_PLAYER_ARBITRATION_REQUEST`, `EVENT_PREGAME_PLAYER_ATTRIBUTE_ARBITRATION_REQUEST`, `EVENT_PREGAME_SESSION_ATTRIBUTE_ARBITRATION_REQUEST` (`0x080e3cf0`–`0x080e3e88`), `Arbitrator:SetLobbyDefaultFormation` (`0x0850c898`), `Arbitrator:RequestLobbyTacticPresetData` (`0x0850c8e8`).
- **INFERRED** — Clubs and Co-op use Blaze `Gamegroup` membership plus `DisconnectReservation`/`ClaimingReservation` seats so a party stays atomically grouped across lobby lock, matchmaking, and match entry.

### 1.4 EADP gRPC Social/Presence/Invite Endpoints & `PhotonJsBindings`

- **CONFIRMED** — 110 unique `/eadp.*` gRPC method paths are embedded in `.rdata`, including:
  - Friends (`0x0846fab0`–`0x08471098`): `FriendListNotifications/SubscribeToFriendListNotifications`, `Friends/{ListFriends,BatchVerifyFriends,ListPlatformFriends,DeleteFriend,ListMutualFriends}`, `InviteListNotifications/SubscribeTo{Sent,Received}InviteListNotifications`, `Invites/{ListSent,ListReceived,BatchSend,CancelSent,AcceptReceived,DeclineReceived}FriendInvite*`.
  - Privacy (`0x08472510`–`0x08473488`): `BlockListNotifications`, `Block/{BlockPlayer,UnblockPlayer,BatchVerifyBlockedPlayers,ListBlockedPlayers}`, `MuteListNotifications`, `Mute/{MutePlayer,UnmutePlayer,BatchVerifyMutedPlayers,ListMutedPlayers}`.
  - Game invites (`0x08474e00`–`0x084754b0`): `GameInviteService/{SubscribeToReceivedGameInviteNotifications,SendGameInvite,GetReceivedGameInvites,GetGameJoinTokens,AcceptGameInvite,RejectGameInvite,RevokeGameInvites}`.
  - Player card & search (`0x08476370`–`0x08476f50`): `PlayerCardService/{BatchGetPlayerCards,BatchGetFriendsPlayerCards,BatchGetPlayerCardsByFirstPartyIds,BatchGetFirstPartyIds,BatchGetFriendsFirstPartyIds,BatchGetPrivacySettings}`, `PlayerSearch/SearchPlayers`.
  - Presence (`0x08478eb0`–`0x0847a098`): `PresenceService/{Create,Delete,Update,PartialUpdate,ConnectTo}PresenceSession`, `Get{Player,Friends}Presence`, `{Subscribe,Unsubscribe}To{Player,Players,Friends}Presence`, `GetPresenceSubscriptions`, `GetDirectJoinTokens`.
  - Auth/tokens (`0x0845b410`–`0x0845fd08`): `AuthService/GetAuthFor*` (PC, Steam, Epic, PS4, PS4CrossGen, PS5, Xone, Xbsx, Stadia, Switch/Nx, MobileXplay), `JwkService/GetJwk`, `TokenInfoService/GetTokenInfo`, `TokenService/GrantTokenBy*` & `DeleteToken`.
- **CONFIRMED** — Base URLs embedded in `.rdata` (production alongside integration/load-test/dev hosts):
  - Prod: `https://friends.social.ea.com:443` (`0x08466288`), `https://fns.social.ea.com` (`0x084662b0`), `https://presence-prod.k.social.ea.com` (`0x08466530`), `https://groups.social.ea.com` (`0x08466588`), `https://content-mart-prod.k.social.ea.com` (`0x08466558`), `https://gateway.grpc.ea.com:443` (`0x084662d0`), `https://accounts.grpc.ea.com` (`0x08466090`), `https://stats.gameservices.ea.com:11000` (`0x08466150`), `https://leaderboards.gameservices.ea.com:11000` (`0x08466188`), `https://leaderboards-api-ext.leaderboards.ea.com:443` (`0x084661d0`), `https://pn.tnt-ea.com` (`0x08466220`), `https://rtm.tnt-ea.com:9000` (`0x08466250`), `https://api.mcr.ea.com:4430` (`0x08466500`), `https://gcs.ea.com` (`0x084635a8`).
  - Non-prod/legacy hosts also shipped in retail `.rdata`: `friends-e2e.social.ea.com`, `fns-e2e.dev.social.ea.com`, `presence-e2e.k.dev.social.ea.com`, `content-mart-e2e.k.dev.social.ea.com`, `groups.integration.gameservices.ea.com:443/group`, `gateway.grpc.lt.ea.com`, `gateway.grpc.int.ea.com`, `stats.int.gameservices.ea.com:11000`, `https://fifa22.service.easports.com/xmshd_collector/v1/` (`0x080862c0`), `http://89.234.41.144:8080/onlineAssets/2012/fut` (`0x07f9b1b0`), `http://ac863523c383e45249e7a38e32f02e72-bccd6b0e2731e46a.elb.us-east-1.amazonaws.com` (`0x084667d0`), `<URL:https://ps3.scedev.net/>` (`0x07d9f06d`).
  - Internal REST path patterns (`/sf/*`, `0x080879b0`–`0x08098108`): `/sf/coop/v2/stats`, `/sf/coop/rewards`, `/sf/user/friends`, `/sf/clubinfo`, `/sf/match`, `/sf/match/ready`, `/sf/match/end`, `/sf/match/reset`, `/sf/match/expresspass`, `/sf/tournament/match`.
- **CONFIRMED** — `PhotonJsBindings.*` spans 30 JS-binding namespaces in `FIFA23.exe` `.rdata`, led by `PlayerCardService` (144), `PresenceSession` (110), `GameInvite` (70), `DeepLink` (44), `PlatformFriends` (38), `InviteListNotifications` (37), `Party` (35), `Lobby` (31), `Invites` (30), `Friends` (29), `Voip` (26), `FriendListNotifications` (22), `BlockService` (21), `MuteService` (21), `ContentMart` (20), `Telemetry` (15), `InputBindings` (13), `Moderation` (12), `Performance` (11), `Notifications` (10), `Identity` (10), `StateApi` (9), `Accessibility` (8), `RecentlyMet` (7), `EadpCommon` (7), `Badging` (6), `PlayerSearch` (6), `PlatformPresence` (5), `UserExperience` (4), `GoogleProtobuf` (1).
  - `PhotonJsBindings.Party`: `getParty`, `createParty`, `joinParty`, `leaveParty`, `setPartyLeader`, `kickPartyMember`, `getLeavePartyOverlay`, plus `onLeaderChanged`, `onMemberKicked/Left/Joined`, `onLeavePartyOverlayChanged`.
  - `PhotonJsBindings.Lobby`: `getLobby`, `joinLobby`, `filterUninvitablePlayers`, `prepareInvite`, `sendEaInviteResponse`, plus `onLobbyChanged`, `onUninvitablePlayersChanged`, `onMemberLeft/Joined`, `onFirstPartyInviteAccepted`, `onSendEaInvite`.
  - `PhotonJsBindings.GameInvite`: client-side caching (`enable/disableCacheGameInvites`, `setCacheGameInvitesLimit`, `getCacheGameInvitesKeys/Value`, `onCacheGameInvitesLimitReached`) wrapping `SubscribeToReceivedGameInviteNotifications` and `GetReceivedGameInvites`.
- **INFERRED** — `Goji Photon` (`0x080117d0`) bridges EA's embedded/external Photon social overlay UI (protobuf-serialized JSON requests via `PhotonJsBindings.*`) onto the EADP gRPC services and Blaze session layer, independently of `EAWebKit.dll`.

---

## 2. Cross-Play Settings, Platform Priority, Opt-In Notifications & Compatibility Errors

- **CONFIRMED** — Service & config keys:
  - `GameServices::Online::CrossPlay::CrossPlaySettingsService` (`0x08089ab8`), `CrossPlaySettingsServiceSC` (`0x08089a98`).
  - `CrossPlayOptIn` (`0x0820a400`), `firstPartyCrossPlayOptIn` (`0x084f2000`), `opt_out_crossplay_flag` (`0x080899c8`), `opt_out_crossplay_first_party_flag` (`0x080899e0`).
  - `COMMON_BLAZESERVER_CROSSPLAY_GAMEMODES` (`0x08089a18`), `COMMON_BLAZESERVER_CROSSPLAY_GAMEMODES_CONTEXT` (`0x08089a50`), `CROSSPLAY_ENABLED` (`0x08089a80`), `CROSSPLAY_MUST_MATCH` (`0x07e67068`), `crossplayMustMatch` (`0x083fbc78`), `crossplay_enabled` (`0x07f9d378`), `is_crossplay_game` (`0x07f9d390`), `pINIsCrossplayGame` (`0x083fd198`), `crossplayDisabled` (`0x080fd198`), `LOCAL_XPLAY_OPTIN` (`0x084cc900`), `XPLAY_MATCH` (`0x084cc8f0`).
  - Mode-specific XPlay matchmaking/playlist keys: `fifaFriendliesXPlay` (`0x0808b950`), `fifaFriendliesWorldCupXPlay` (`0x0808b968`), `futFriendliesXPlay` (`0x0808b998`).
- **CONFIRMED** — Hardcoded platform restriction enums (`0x08016160`–`0x080161d8`): `XPLAY_RESTRICT_PS5`, `XPLAY_RESTRICT_PS4`, `XPLAY_RESTRICT_XONE`, `XPLAY_RESTRICT_XBSX`, `XPLAY_RESTRICT_STADIA`, `XPLAY_RESTRICT_PC`.
- **CONFIRMED** — Platform priority RPC response: `Blaze::UserActivityTracker::GetMatchMakingPlatformPriorityResponse` (`0x07f8e930`). Exact priority ordering/weights are **UNKNOWN** (server-supplied).
- **CONFIRMED** — Cross-play metadata gRPC service: `eadp.crossplaycontentmart.v1.CrossplayContentMartService` (`0x084623a0`–`0x08462b90`) exposing `/GetProduct`, `/GetPlayerNetwork`, and `/GetInputMethod`.
- **CONFIRMED** — JS/DeepLink bindings: `PhotonJsBindings.DeepLink.isCrossPlayEnabled` (`0x08101be0`), `getCrossPlayPlatformCompatibility` (`0x08101c78`), and event `onCrossPlayStatusChanged` (`0x081087c0`).
- **CONFIRMED** — Opt-in notifications & UI strings: `ShowCrossPlayNotification` (`0x08087838`), `isUseCrossPlayPlatformIcons` (`0x084bd310`), `CROSSPLAY_PLATFORM_ID_DP` (`0x084ba6f8`), `CROSSPLAY_SEARCH_RESULTS`, `CROSSPLAY_NOTIFICATION_TITLE0/1/2`, `CROSSPLAY_PENDING_INVITE`, `CROSSPLAY_PENDING_FRIEND_REQ`, `CROSSPLAY_PENDING_INVITE_WITH_USER`, `CROSSPLAY_PENDING_FRIEND_REQ_WITH_USER`, `CROSSPLAY_OPEN_WIDGET`, `CROSSPLAY_DISABLE`, `CROSSPLAY_DISABLE_DESC` (`0x084d60d0`–`0x084d6210`).
- **CONFIRMED** — Compatibility errors:
  - `GAMEMANAGER_ERR_CROSSPLAY_DISABLED` (`0x08432840`)
  - `GAMEMANAGER_ERR_CROSSPLAY_DISABLED_USER` (`0x08432868`)
  - `crossplay_game_join_failed_mismatch` (`0x07f9a720`)
  - `TXT_MISMATCHED_CROSSPLAY_SETTING` (`0x080cfb00`)
  - `gameSessionFailXplaySetting` (`0x084bd7e8`)
- **INFERRED** — Cross-play enforcement differentiates *global/game-level* disablement (`GAMEMANAGER_ERR_CROSSPLAY_DISABLED`) from *individual user opt-out* (`GAMEMANAGER_ERR_CROSSPLAY_DISABLED_USER`), and combines EA-account opt-in with first-party platform opt-in (`firstPartyCrossPlayOptIn`).

---

## 3. Reconnect, Session Extension, Host Migration, QoS Refresh & Timeouts

### 3.1 Reconnect & Session Extension

- **CONFIRMED** — Blaze control-plane auto-reconnect settings & callbacks (`0x0843a8f8`–`0x0843a9c0`): `onReconnectionStart`, `onReconnectionFinish`, `retrieveUpnpStatus`, `pingPeriod`, `defaultRequestTimeout`, `connIdleTimeout`, `nonResumableTimeoutScale`, `autoReconnectEnabled`, `maxReconnectAttempts`.
- **CONFIRMED** — HTTP/2 / gRPC & Presence reconnection logs:
  - `Reconnection stream %d aborted.` (`0x0846c7a8`), `Reconnecting - No more retry left.` (`0x0846c7c8`), `Reconnecting - to service with temporary stream %d.` (`0x0846c7f0`), `Reconnecting - calling ProtoHttp2RequestCb2 failed with result %d.` (`0x0846c830`), `Reconnecting idle - reconnection request failed.` (`0x0846c878`).
  - `Presence connection has unexpectedly shut down for user index: %u. Attempting to reconnect gracefully.` (`0x084788c0`).
  - Heartbeats & misc: `Blaze::HeartbeatNotification` (`0x08416170`), `CGD/MASSVIEWING_PIN_HEARTBEAT_INTERVAL` (`0x0850b520`), `retryReconnect` (`0x0850b570`), `RECONNECTED_EVENT` (`0x087c4b68`), `ReconnectDelayMs` (`0x07c6e6b8`).
- **CONFIRMED** — User session extension data: `Blaze::UserSessionExtendedData` (`0x084178d8`), `Blaze::UserSessionExtendedDataUpdate` (`0x08417910`), `EXT_SESSION_DATA` (`0x07f9bc30`), and `FifaOnline::PreGameHelper::OTPSessionShareExtension` (`0x07f9e5c0`).
- **INFERRED** — Reconnection logic in FIFA 23 is focused on Blaze/HTTP2/Presence control-plane streams and reservation claiming, rather than mid-match simulation state resync.

### 3.2 Topology, Host Migration & Arbitration

- **CONFIRMED** — Network topology enums (`Blaze::GameNetworkTopology`, `0x080c46c0`–`0x080c4728`): `CLIENT_SERVER_PEER_HOSTED`, `CLIENT_SERVER_DEDICATED`, `PEER_TO_PEER_FULL_MESH`, `NETWORK_DISABLED`. VoIP topology enums (`Blaze::VoipTopology`, `0x07f825c8`–`0x07f98ed0`, `0x083fc598`): `VOIP_DISABLED`, `VOIP_PEER_TO_PEER`, `VOIP_NETWORK`, `VOIP_DEDICATED_SERVER`.
- **CONFIRMED** — Host migration types (`Blaze::GameManager::HostMigrationType`, `0x083ff5a0`–`0x083ff5f8`): `TOPOLOGY_HOST_MIGRATION`, `PLATFORM_HOST_MIGRATION`, `TOPOLOGY_PLATFORM_HOST_MIGRATION`.
- **CONFIRMED** — Host migration RPCs, notifications, selectors & telemetry:
  - `MigrateHostRequest` (`0x08407308`), `UpdateGameHostMigrationStatusRequest` (`0x08406248`), `updateGameHostMigrationStatus` (`0x08432370`).
  - `NotifyHostMigrationStart` (`0x08407628`), `NotifyHostMigrationFinished` (`0x08407678`), `onHostMigrationStarted` (`0x08420b20`), `onHostMigrationEnded` (`0x08420b38`), `onTopologyHostInjectionStarted` / `onTopologyHostInjected` (`0x08421458`, `0x084214a8`).
  - `HostmigrationSelector` (`0x080c3d18`), `HostMigratable` (`0x083fec40`), `newHostPlayer` / `newHostConnectionSlotId` / `newHostId` / `newHostSlotId` (`0x083fb950`–`0x083fbc58`), `migratedTopologyHost` / `migratedPlatformHost` (`0x0843b0f0`, `0x0843b108`).
  - Failures & exits: `MIGRATION_FAILED` (`0x07f82650`), `ExitToMenuReason_HostMigrationFailed` (`0x07fe8200`), `SecureReason_PlayerRemovedMigrationFailed` (`0x0807cdf8`), `GAMEMANAGER_ERR_NOT_TOPOLOGY_HOST` (`0x08432650`), `GAMEMANAGER_ERR_TOPOLOGY_NOT_SUPPORTED` (`0x08432678`), `GAMEMANAGER_ERR_INVALID_NEWHOST` (`0x08433500`), `GAMEMANAGER_ERR_NO_HOSTS_AVAILABLE_FOR_INJECTION` (`0x08433298`).
  - Telemetry: `TelemetrySdkPinHostMigrationEvent` (`0x081d8c70`).
  - Arbitration events: `EVENT_BECOME_NEW_HOST` (`0x080e5378`), `EVENT_ARBITRATOR_READY` (`0x080e5270`), `arbitrationTimeout` (`0x084103c8`).

### 3.3 QoS Refresh Limits, Thresholds & Ping-Site APIs

- **CONFIRMED** — Extended QoS refresh keys (`0x080a7800`–`0x080a7838`): `EXT_QOS_REFRESH_LIMIT`, `EXT_QOS_LATENCY_THRESHOLD`, `EXT_QOS_REFRESH_FREQUENCY`. Numeric values are **UNKNOWN** (not adjacent in `.rdata`; expected to be server/config driven).
- **CONFIRMED** — Blaze QoS configuration fields (`0x083fbab0`–`0x08411c38`): `performQosValidation`, `validateQosForJoiningPlayer`, `qosValidationPerformed`, `qosTelemetryInterval`, `clientQosRefreshRate`, `clientQosFailureRefreshRate`, `serverQosRefreshRate`, `checkQosProfileVersion`, `qosProfileVersion`, `pingSiteSelectionMethod`, `pingSiteWhitelist`, `ExpandedPingSiteRuleCriteria`, `ExpandedPingSiteRuleStatus`, `getQosPingSites`, `fetchQosConfig`, `NotifyQosSettingsUpdated`, `SESSION_QOS_VALIDATION_FAILED`, `INVALID_PING_SITE_SELECTION_METHOD`.
- **CONFIRMED** — DirtySDK `qosapi` HTTP probe paths (`0x08048fd0`–`0x080490f8`): `%s/qos/qos`, `%s/qos/firewall`, `%s/qos/firetype` with query parameters `?vers=`, `&qtyp=`, `&nint=`, `&rqid=`, `&rqsc=`, `&inip=`, `&inpt=`, plus gRPC endpoint `/eadp.qoscoordinator.QOSCoordinator/ClientCall` (`0x08449a18`).
- **CONFIRMED** — NAT enum (`Blaze::QosUtil::NatType`, `0x084115a8`–`0x08411640`): `NAT_TYPE_OPEN`, `NAT_TYPE_MODERATE`, `NAT_TYPE_STRICT_SEQUENTIAL`, `NAT_TYPE_STRICT`, `NAT_TYPE_UNKNOWN`, `NAT_TYPE_NONE`, `NAT_TYPE_PENDING`.
- **CONFIRMED** — Override & restore APIs: `SetPingSiteLatency` (`0x080ca208`), `GetBestPingSiteAlias` (`0x080e9e08`), `RestorePingSiteLatencyValues` (`0x080e9e30`), `GetBestPingSiteAliasForClubs` (`0x080eee98`), `GetPingSiteAliasForMyClub` (`0x080eeeb8`), `OSDK_CLUBS_PING_SITE_BASED_REGIONS_ENABLED` (`0x080d1d50`).
- **CONFIRMED** — In-match connection quality icon & threshold keys (`0x080a6130`–`0x080a62b8`): `NETWORK_ICONS_PING_THRESHOLDS`, `NETWORK_ICONS_LATENCY_THRESHOLDS`, `NETWORK_ICONS_PACKET_LOSS_THRESHOLDS`, `NETWORK_ICONS_NETWORK_INSTABILITY_THRESHOLDS`, `NETWORK_ICONS_WINDOW_RANGE`, `NETWORK_ICONS_SLIDING_WINDOW`, `NETWORK_ICONS_SAFE_ZONE_METRIC`, `NETWORK_ICONS_MODE_DISABLED`, `NETWORK_ICONS_KILLSWITCH`, plus telemetry channels `match_qos`, `input_qos`, `net_qos`, `net_qos_summary`, `rmpt_qos`, `scu_qos` (`0x080a4fa0`–`0x080a50d8`, `0x08511438`). Numeric threshold values are **UNKNOWN** in `.rdata`.
- **CONFIRMED** — Checkpoint warning/disconnect timeout keys (`0x081cd428`–`0x081cd4a0`): `ONLINE/CHECKPOINT_MSG_YELLOW_TIMEOUT`, `ONLINE/CHECKPOINT_MSG_RED_TIMEOUT`, `ONLINE/CHECKPOINT_MSG_FINAL_TIMEOUT`, `ONLINE/CHECKPOINT_MSG_PRINT_OUT_TIME`.

### 3.4 Key Network Error & Timeout Strings

- **CONFIRMED** — Blaze SDK errors (`SDK_ERR_*`, 46 unique at `0x0841f5c8`–`0x0841fb58`), notable timeout/connection/session codes: `SDK_ERR_RPC_TIMEOUT`, `SDK_ERR_RPC_CANCELED`, `SDK_ERR_SERVER_DISCONNECT`, `SDK_ERR_DISCONNECT_OVERFLOW`, `SDK_ERR_QOS_PINGSITE_NOT_INITIALIZED`, `SDK_ERR_DS_VERSION_MISMATCH`, `SDK_ERR_NETWORK_CONN_TIMEOUT`, `SDK_ERR_NETWORK_DISCONNECTED`, `SDK_ERR_RESOLVER_TIMEOUT`, `SDK_ERR_BLAZE_CONN_TIMEOUT`, `SDK_ERR_FIRST_PARTY_REQUEST_TIMEOUT`, `SDK_ERR_INVALID_SESSION`, `SDK_ERR_INACTIVITY_TIMEOUT`, `SDK_ERR_INACTIVITY_TIMEOUT_NON_RESUMABLE`.
- **CONFIRMED** — General/gRPC errors (`0x083fa5b0`–`0x0841f578`): `ERR_CONNECTION_FAILED`, `ERR_CANNOT_INIT_NETWORK`, `ERR_TIMEOUT`, `ERR_DISCONNECTED`, `ERR_UNAVAILABLE`, `ERR_COULDNT_CONNECT`, `ERR_COULDNT_RESOLVE_HOST`, `ERR_GRPC_FAILED_PRECONDITION`, `ERR_GRPC_UNAVAILABLE`.
- **CONFIRMED** — Mode/matchmaking timeouts: `PLAYER_JOIN_TIMEOUT` (`0x07f82608`), `PLAYER_RESERVATION_TIMEOUT` (`0x07f826f0`), `MAX_PREGAME_TIMEOUT` (`0x07f9ef58`), `REMATCH_SERVER_TIMEOUT` (`0x07f9fee8`), `OSDK_REMATCH_ACCEPT_TIMEOUT` (`0x080c1488`), `OSDK_REMATCH_SERVER_RPT_TIMEOUT` (`0x080c14a8`), `OSDK_MATCHUP_TIMEOUT` (`0x080c4930`), `JOIN_GAME_TIMEOUT` (`0x080c4990`), `JOIN_TIMEOUT` (`0x080cfeb8`), `OSDK_CLUBS_QUICK_MATCH_TIMEOUT` (`0x080d1c08`), `OSDK_TOURNAMENT_QUICKMATCH_TIMEOUT` (`0x080db768`), `matchmakingTimeoutDuration` (`0x083faed0`), `scenarioTimeoutDuration` (`0x083fb328`), `disconnectReservationTimeout` (`0x083fd0a0`), `playerReservationTimeout` (`0x083fd288`), `SESSION_TIMED_OUT` (`0x083fd818`), `forfeitTimeout` (`0x084103e8`), `VOLTA_LOBBY_FLOW_TIMEOUT_DURATION_MILLIS` (`0x082240e8`), `WEBVIEW_ERR_TIMEOUT` (`0x0822b7d8`).

---

## 4. GameReporting Schemas & Telemetry / PIN Event Pipelines

### 4.1 Blaze GameReporting Schemas & RPCs

- **CONFIRMED** — RPCs (`0x08433a08`–`0x08433b98`): `submitGameReport`, `submitOfflineGameReport`, `updateMetric`, `getGameReportTypes`, `getGameReportQueriesList`, `getGameReportQuery`, `getGameReports`, `getGameReportViewInfoList`, `getGameReportViewInfo`, `getGameReportView`, `getGameReportColumnInfo`, `getGameReportColumnValues`.
- **CONFIRMED** — Mode-specific report schemas under `Blaze::GameReporting::*` (`0x07f80e40`–`0x07f87e60`):
  - Shared base: `Fifa::CommonGameReport`, `CommonDetailReport`, `ObjectiveStatsReport`, `CommonPlayerReport`, `Substitution`, `SeasonalPlayData`, `GameEndedReason`, plus `OSDKGameReportBase` (5) and `OSDKClubGameReportBase` (4).
  - Head-to-head: `Fifa::H2HGameReport`, `H2HPlayerReport`, `H2HCustomPlayerData`, `H2HCollationPlayerData`, `H2HNotificationCustomGameData`.
  - Clubs & OTP: `FifaClubReportBase::FifaClubsGameReport`, `FifaClubsPlayerReport`, `FifaClubsClubReport`, `FifaClubAwards::{Growth,SeasonalEvent}` (27 types incl. `MatchXPAward`, `GrowthCapInfo`, `TierInfo`), `FifaOTPReportBase::GameReport`, `Fifa::ClubSkillGameReport`.
  - Co-op: `FifaCoopReportBase::FifaCoopGameReportBase`, `FifaCoopSquadDetailsReportBase`, `FifaCoopSeasonsReport::FifaCoopSeasonsGameReport`.
  - FUT: `Fifa::FutH2HFriendlyCompetitiveGameReport`, `FutH2HFriendlyCompetitiveMatchSettings`, `FutOTPReportBase::FutOTPGameReport`, `FutOTPTeamReport`, `FutOTPTeamSummaryReport`.
  - Solo & Skill Games: `Fifa::SoloGameReport`, `Fifa::SkillGameReport`.
  - VOLTA / SSF: `SSF::CommonGameReport`, `SSFSeasonsReportBase::SSFSeasonsGameReport` (incl. `GoalEvent`, `PowerUsedEvent`, `SkillEvent`, `TimeBucket`, `AvatarEntry`), `SSFMinigamesReportBase::GameReport` (incl. `ArcadeObjectiveEvent`).
- **CONFIRMED** — Client report generation & disconnect handling (`0x07f9d1d8`–`0x07fa3da8`): `GameReportGenerator::Generate H2HGameReport`, `EnhancedGameReportObserver`, `SuspendObserver`, `FUT/ENABLE_FRRB_MATCH_REPORTS`, `ENABLE_WAIT_FOR_COOP_GAMEREPORT_DISC`, `ENABLE_WAIT_FOR_GAMEREPORT_DISC`, `OnlineAutoMatchReport`, `DeltaGameReports`, `SsfCoreService::mGameReportCache` (`0x08093920`).
- **INFERRED** — The `ENABLE_WAIT_FOR_*_GAMEREPORT_DISC` flags exist to wait briefly for a disconnecting peer's final report before concluding match settlement.

### 4.2 Telemetry & PIN Event Pipelines

- **CONFIRMED** — Multiple parallel ingestion pipelines coexist in `.rdata`:
  1. **PIN River (gRPC & HTTPS):** `https://pin-river-grpc.data.ea.com:443` (`0x08466408`), `https://pin-river-test-grpc.data.ea.com:443` (`0x08466a58`), `https://river-grpc-lt.eadpdata.ddns.ea.com:443` (`0x08466798`), `https://freeform-river.data.ea.com` (`0x08466068`).
  2. **Adept Telemetry (gRPC):** `Goji AdeptTelemetryService` (`0x08011948`), `GameServices::AdeptTelemetry` (`0x080a3f48`), `ADEPT_TELEMETRY_ENABLED` (`0x080a3ef8`), `/eadp.adept.v1.core.grpc.AdeptIngestionService/PublishAdeptEnvelopes` (`0x08452410`), `eadp.adept.v1.core.AdeptEnvelope` (`0x084520f8`).
  3. **Blaze Util Telemetry:** `Blaze::Util::GetTelemetryServerRequest/Response` (`0x0843a028`, `0x0843a0b0`), `FifaTelemetryTransportShared` (`0x07fbe0e8`).
  4. **Experimentation (gRPC):** `https://experimentation-runtime-grpc.data.ea.com` (`0x08466440`), `https://experimentation-tracking-grpc.data.ea.com` (`0x084664a0`).
  5. **Legacy file collector:** `https://fifa22.service.easports.com/xmshd_collector/v1/file/doupload.json?` (`0x08086300`).
- **CONFIRMED** — Telemetry consent controls: `Blaze::Util::TelemetryOpt` with `TELEMETRY_OPT_OUT` (`0x0843a188`) and `TELEMETRY_OPT_IN` (`0x0843a1a0`), `IS_TELEMETRY_ENABLED` (`0x080bf370`), `ONLINE/ENABLE_INPUT_QOS_TELEMETRY` (`0x0806a0c0`), `FUT_ENABLE_INPUT_QOS_TELEMETRY` (`0x080a4e88`), and `PhotonJsBindings.Telemetry.{getTelemetryAllowed,onTelemetryAllowChanged,getSessionHeaderInfo,onBootStart,onBootEnd}` (`0x08102258`–`0x08108c68`).
- **CONFIRMED** — 261 unique PIN event matches in `.rdata`, including:
  - Session/network/QoS: `TelemetrySDKPinSessionHeaderConfig`, `TelemetrySdkPinBootStartEvent`, `TelemetrySdkPinBootEndEvent`, `TelemetrySdkPinPlaySessionStartEvent`, `TelemetrySdkPinPlaySessionEndEvent`, `TelemetrySdkPinGameStartEvent`, `TelemetrySdkPinGameEndEvent`, `TelemetrySdkPinMatchInfoEvent`, `TelemetrySdkPinMatchJoinEvent`, `TelemetrySdkPinMatchEndStatsEvent`, `TelemetrySdkPinConnectionEvent`, `TelemetrySdkPinHostMigrationEvent`, `PinQosError_ReferenceEvent` (`0x07ee01c8`), `PinQosErrorCustomEvent` (`0x081d6028`), `matchPerfTelemetry01`–`06` (`0x0808ec20`–`0x0808ec98`).
  - Football gameplay: `TelemetrySdkPinPassEvent`, `ShotEvent`, `SaveEvent`, `FoulEvent`, `TackleEvent`, `InjuryEvent`, `PossessionChangeEvent`, `PlayerSubEvent`, `PlayerTacticEvent`.
  - Shared EA/Frostbite non-football schema baggage compiled into the retail binary: `TelemetrySdkPinPlayerWeapSmryEvent`, `VehicleDestructionEvent`, `VehicleHealthEvent`, `VehicleSpawnEvent`, `NpcDeathEvent`, `NpcPartyEvent`, `NpcRelationshipEvent`, `PlayerDeathEvent`, `TelemetrySdkPinTransctionEvent` (typo preserved).

---

## 5. `EAWebKit.dll` Exports & JS Bridge Assessment

- **CONFIRMED** (`ev_cf4bdef8936f52169027a7f39d8595124f1f6c6a62730c869ba1b81fa72eaaf8`, `ev_75b657cfa9b9d4936b3ebc6ed5759458c738a3faeb6d1b9edfc333bf8fb71ec9`, `ev_1970bfbed5bbddf9e21b2ebea2a5ac3841b0ab98f35231d23f9ecd18531335e5`):
  - `EAWebKit.dll` (`amd64`, PE64, `image_base: 0x180000000`, `export_directory.dll_name: "EAWebkit.dll"`, `rva: 20509776`, `size: 88`, `ordinal_base: 1`, `timestamp: 4294967295`) has **exactly 1 PE export**:
    - Name: `CreateEAWebkitInstance`
    - Ordinal: `1`
    - RVA: `10336832` (`0x9dba40`)
    - VA: `0x1809dba40`
    - Forwarder: `null`
  - **Does `EAWebKit.dll` export JS bridge hooks or generic WebKit symbols?** **NO.** Neither generic WebKit/JSC symbols nor JS bridge hooks appear in the PE export directory.
- **CONFIRMED** (internal string scan of `EAWebKit.dll`):
  - Version & build identity: `Mozilla/5.0 (Windows NT 6.1; Win64; x64) AppleWebKit/602.1 (KHTML, like Gecko) WebKit/188436 EAWebKit/16.4.2.0.0`, PDB path `D:\EAWebkitBuilds\Win64\EAWebKit\16.4.2.0.0\pc64-vc-opt\bin\EAWebKit.pdb`.
  - Transport & TLS: `EAWebKit/TransportHandlerDirtySDK`, `EAWebKit/TransportHandlerDiskCache`, `EAWebKit/TransportHandlerFileScheme`, `ProtoSSL Secure State`, `TLS 1.3, %s CertificateVerify`, `GOS 2015 Certificate Authority`, `Gameplay Services 2019 Certificate Authority`, `Navigation won't succeed. SSL processing error on %s, DirtySDK error code is %d`.
  - Internal JS/threading markers: `EAWebKit: JS -`, `EAWebKit: JS Error -`, `EAWebKit: JS Warning - `, `JSC::DFG::SpeculativeJIT::fillJSValue`, `Error: This API should be called on the same thread as EAWebKit thread.`
  - `EAWebKit.dll` contains **0** references to `Photon` or `funcaptcha`/`arkose`/`oauth`/`signin.ea`.
- **CONFIRMED** (`FIFA23.exe` `.rdata`):
  - Host loader strings (`0x0848a7a0`–`0x0848a8a0`): `EAWebKit: header version - 16.4.2.0.0`, `EAWebKit: EAWebKitUtil version - 16.4.2.0.0`, `EAWebKit: Error- EAWebKit DLL and header version don't match.`, `TransportHanderInstance` / `SocketTransportHanderInstance` (typos preserved), `EAWebKit/TransportHandlerDirtySDK`.
  - Login/captcha usage: `IdentityWebKitStartLoginEvent` (`0x08017e68`), `IdentityWebKitCancelLoginEvent` (`0x08012b10`), `file:///webkit/funcaptcha.html` (`0x084c0538`).
  - Stale UA fragment in `FIFA23.exe`: ` WebKit/535.3 EAWebKit/` (`0x0822b130`), contradicting `EAWebKit.dll`'s `AppleWebKit/602.1 ... WebKit/188436`.
- **INFERRED** — JS-to-C++ bridging inside EAWebKit is exposed through virtual methods on the object returned by `CreateEAWebkitInstance` (standard factory/interface pattern) rather than DLL exports. `PhotonJsBindings.*` lives on a separate overlay/UI runtime outside `EAWebKit.dll`.

---

## 6. Bounded Negative Searches

| Target & Scope | Search Pattern (regex) | Hits | Boundary Note |
| --- | --- | --- | --- |
| `FIFA23.exe` `.rdata` (`0x07b37400`, `0x01ab7e00` bytes) | `(?i)createeawebkitinstance` | 0 | May be resolved by ordinal 1, dynamically constructed, or placed outside `.rdata`. |
| `FIFA23.exe` `.rdata` | `(?i)bind(?:javascript)?object` | 0 | Does not prove absence of differently named vtable bridge methods. |
| `FIFA23.exe` `.rdata` (UTF-16LE `>= 5` chars) | `(?i)(cross.?play\|xplay)` | 0 | Cross-play strings in `.rdata` are ASCII only. |
| `FIFA23.exe` `.rdata` | `(?i)(rollback.*frame\|ggpo\|netcode.*rollback\|prediction.*rollback)` | 0 | Bounded to `.rdata`; no evidence of rollback netcode labels. |
| `FIFA23.exe` `.rdata` | `(?i)\b(quic\|http/3\|http3)\b` | 0 | Bounded to `.rdata`; control-plane uses HTTP/2 (`ProtoHttp2RequestCb2`) / gRPC / Blaze Fire2. |
| `FIFA23.exe` `.rdata` | `(?i)\b(webrtc\|turnserver\|turn:\|stun:)\b` | 0 | Bounded to `.rdata`; relay/NAT uses DirtySDK QoS & Blaze tunnels. |
| `FIFA23.exe` `.rdata` | `(?i)(hostmigrationtimeout\|reconnectgrace\|resumetoken\|resume_token\|grace.?window)` | 0 | Bounded to `.rdata`; no single-use mid-match resume token strings found. |
| `FIFA23.exe` `.rdata` | `(?i)(statesnapshot\|resyncsnapshot\|snapshotresync)` | 0 | Bounded to `.rdata`. |
| `FIFA23.exe` `.rdata` | `(?i)(landiscovery\|lan_discovery\|lanbeacon\|directipjoin)` | 0 | Bounded to `.rdata`. |
| `EAWebKit.dll` (full file, ASCII `>= 5` chars) | `(?i)photon` | 0 | Confirms `PhotonJsBindings` strings are not inside `EAWebKit.dll`. |
| `EAWebKit.dll` (full file, ASCII `>= 5` chars) | `(?i)(funcaptcha\|arkose\|oauth\|signin\.ea)` | 0 | Auth/captcha HTML/flows are host-provided (`FIFA23.exe`). |
| `EAWebKit.dll` PE Export Directory (REA) | All exports | 0 non-factory exports | Only `CreateEAWebkitInstance` (ordinal 1) is exported. |

---

## 7. Summary: Strengths, Weaknesses & Concrete v3 Upgrade Ideas

### Things It Does Well Worth Keeping
- **Clean Goji service-broker architecture** with futex-guarded request/cancel queues, typed event dispatchers, `DataCache`, and configurable HTTP retries.
- **Dual-plane separation** between persistent social/presence/privacy services (EADP gRPC) and real-time match/session orchestration (Blaze `GameManager`).
- **First-class seat & disconnect reservations** (`DisconnectReservation`, `HasDisconnectReservation`, `NotifyPlayerClaimingReservation`, `RESERVATION_TRANSFER_TO_NEW_USER`) keeping squads/clubs intact across transitions.
- **Hysteresis-aware QoS & network quality monitoring** (`EXT_QOS_REFRESH_*`, `NETWORK_ICONS_SLIDING_WINDOW`, `NETWORK_ICONS_SAFE_ZONE_METRIC`, `NETWORK_ICONS_KILLSWITCH`, `RestorePingSiteLatencyValues`).
- **Granular cross-play separation** distinguishing global/mode disablement from user opt-out and EA vs first-party opt-in, plus pre-check compatibility APIs (`getCrossPlayPlatformCompatibility`).
- **Minimal DLL export boundary** on `EAWebKit.dll` (single factory `CreateEAWebkitInstance`) and mode-specific typed post-match reporting schemas with `submitOfflineGameReport` and disconnect-report waiting flags.

### Weaknesses, Frustrations & Missing Pieces
- **Three overlapping social/invite/telemetry stacks** (legacy Blaze `Clubs`/`Messaging`/`Association`, EADP gRPC, and `PhotonJsBindings.*`) plus 4+ parallel telemetry sinks (`pin-river-grpc`, `freeform-river`, `AdeptIngestionService`, legacy `xmshd_collector`).
- **Retail `.rdata` hygiene issues:** stale/dev/e2e/load-test URLs, plaintext HTTP AWS ELB URL, legacy FIFA 22 collector URL, PS3 doc URL, typos (`TransportHanderInstance`, `SsfGojiHandleManger`, `TelemetrySdkPinTransctionEvent`), stale `WebKit/535.3` UA string vs `EAWebKit.dll`'s `602.1`, and unrelated shooter/vehicle `TelemetrySdkPin*` schemas compiled into a football game.
- **No rollback netcode, mid-match snapshot resync, resume tokens, or LAN discovery** (0 hits in `.rdata`). Auto-reconnect covers control-plane/HTTP2/presence streams, not seamless in-match recovery.
- **Hardcoded platform restriction enums** (`XPLAY_RESTRICT_*`, still listing defunct Stadia) instead of dynamic capability flags.
- **Opaque, fragmented config & single-thread UI constraint:** numeric QoS/checkpoint thresholds live outside `.rdata`, and `EAWebKit.dll` enforces single-thread API access.

### Concrete v3 Upgrade Ideas for Our Clean-Room Rebuild (`spec.md` / `src/`)
1. **Unified Social & Reservation Plane:** Consolidate Blaze/EADP/Photon duplication into one versioned RPC + push-stream API with atomic `ReservationLease` objects (`disconnect_reservation_timeout_ms`, `transfer_to_new_user`) shared by clubs, parties, and co-op lobbies.
2. **Orthogonal Cross-Play Policy Engine:** Replace hardcoded `XPLAY_RESTRICT_*` enums with capability descriptors (`account_opt_in`, `platform_parental_opt_in`, `mode_allowed`, `input_class`) and pre-invite compatibility checks returning typed reasons (`crossplay_disabled_self`, `crossplay_disabled_peer`, `platform_incompatible`).
3. **Hysteresis QoS & Quality Icon Config Contract:** Add sliding-window alert config (`window_range`, `sliding_window`, `safe_zone_metric`, `killswitch`) and bounded refresh controls (`refresh_limit`, `refresh_frequency_s`, `latency_delta_threshold_ms`) plus automatic `restorePingSiteLatencies()` to `src/qos-service.mjs` / `src/input-sync.mjs`.
4. **Separate Control-Plane Auto-Reconnect from Match-Plane Resume:** Implement bounded exponential-backoff stream reconnection (`non_resumable_timeout_scale`, `max_reconnect_attempts`) for presence/RPC channels independently from the v2 single-use `resume_token` + compressed state-snapshot match recovery.
5. **Typed Extensible Report Envelope + Disconnect-Report Grace Window:** Keep a shared `common_report` base plus mode extensions (`h2h`, `coop`, `club`, `solo`, `minigame`), offline queueing, idempotent `reporting_id`, and a short bounded wait timer for a disconnecting peer's final report before settling.
6. **Single-Sink, Consent-Gated Telemetry:** Replace 4+ parallel pipelines with one batched async envelope endpoint, build-time stripping of dev/staging/plaintext-HTTP URLs, domain-only event schemas, and a single enforceable `telemetry_allowed` gate.
7. **Message-Passing UI Bridge ABI:** When embedding a web/social view, keep the single version-verified factory entry point (like `CreateEAWebkitInstance`) with strict version negotiation, async thread-safe message passing, and zero hardcoded legacy UA strings.
8. **Arbitrated Pre-Game Lobby State Machine:** Standardize pre-game team/formation/tactic/ready negotiation behind a single `LobbyArbitrator` role with deterministic handoff on host migration (`become_new_host`).
