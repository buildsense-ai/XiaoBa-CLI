# Changelog

All notable changes to **CatsCo Desktop & Worker CLI** (`buildsense-ai/XiaoBa-CLI`, formerly **XiaoBa**) are documented here.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [1.8.6] — 2026-12-30

### Security & Fixed
- Upgraded `ws` to `^8.23.4` to address memory-exhaustion DoS advisories (`#759`) and patched transitive dependency advisories (`#757`).
- Passed through and clarified server content-review rejection messages (`#758`), and retargeted relay URLs for per-session OpenAI Responses models (`#755`).

## [1.8.5] — 2026-12-29

### Added
- Enabled per-conversation model switching at episode boundaries (`#752`) and adapted personal conversation tone and pre-tool lead-ins (`#751`).

### Fixed
- Normalized bot UIDs before conversation model lookups (`#753`).

## [1.8.0 – 1.8.4] — 2026-12-23 to 2026-12-25

### Fixed
- Owned task status lifecycles across receipt continuation turns (`#749`) and avoided `SIGPIPE` false rollbacks during worker update heartbeat checks (`1.8.4`).
- Allowed compute receipt turns to follow up launched jobs (`1.8.3`), included attachment `sha256` digests in chat payloads and pinned Intel runners for macOS `x64` builds (`1.8.2`), handled two-stage Slurm receipts (`1.8.1`), and extracted embedded tool images while budgeting dense Base64 context (`1.8.0`).

## [1.7.3 – 1.7.10] — 2026-12-15 to 2026-12-21

### Added
- Wired the `artifact_webmcp` WebSocket client with static `sidebar_ui_*` tools (`#732`), autonomous ECS software environment provisioning and version locking (`#733`, `#734`), per-user and `topicId`-scoped isolated cloud bot workspaces (`#727`, `#728`), direct ZOS large-file transfers (`1.7.5`), and send-time sidebar Artifact resolution (`#715`).

### Fixed
- Streamed audio/video `read_file` URLs directly to disk past the 20 MB document cap (`#735`), nudged ECS ready receipts when models reply with text only (`#737`), added chunked large-file uploads, ZIP64 ECS receipt delivery, and `>2 GiB` single-link downloads (`#723`, `#724`), separated GPU discovery from rental eligibility (`#718`), and kept busy sessions reachable for `/stop` past the idle TTL (`#710`).

## [1.7.0 – 1.7.2] — 2026-11-30 to 2026-12-14

### Added
- Added persistent long-lived Watch Branch Agent runtime with `target_device_id` pinning (`#688`, `#701`, `#705`), durable loopback wakeup channels (`#686`), original-chat ECS job resumption (`#708`), unified compute tool routing and quote/status tools (`#667`, `#668`), group device sharing (`#662`), and Wiki memory timeline integration (`#663`, `#666`).

### Fixed
- Persisted replayable platform/service run receipts so paused or busy sessions never drop completed results (`#690`–`#693`), spilled oversized shell outputs to disk with head/tail previews (`#707`), restored original remote devices on interrupted turns, and retried desktop release uploads on stalled `PUT`s (`#681`).

## [1.6.9] — 2026-11-19

### Added
- Supported HTTPS memory ingress with dataset-safe endpoint fallback and bounded manual credit-task resume without replaying uncertain work.

### Fixed
- Validated staged bundled Node on Windows before packaging, retried failed Windows runtime ZIP extraction with `tar`, and isolated desktop smoke-test Windows shortcuts.

## [1.6.8] — 2026-11-14

### Added
- Enforced persistent root-task credit admission (`#645`).

## [1.6.7] — 2026-11-12

### Fixed
- Delivered and retried terminal status receipts for abandoned CatsCo turns (`#640`), stopped retrying TLS-failed domain families (`#637`), preserved complete session transcripts for memory ingestion, and maintained mixed session-log compatibility while redacting attachment URLs in logs.

## [1.6.6] — 2026-11-11

### Fixed
- Retried transient network fetches during cloud session restore (`#635`), reported effective shared worker resource quotas, and terminated corrupted SkillHub archive intake with cancellation support.

## [1.6.5] — 2026-11-06

### Fixed
- Automatically re-materialized revoked cached relay keys on startup (`#620`) and hardened SkillHub publication description approval validation (`#619`).

## [1.6.4] — 2026-10-27

### Added
- Supported branching compacted conversations from their retained window (`session-fork`).

### Fixed
- Scoped platform-dispatched jobs into per-invocation sessions with `reply_to` propagation on final replies (`#573`, `#574`), stripped internal `[续聊凭据 …]` markers from user-visible replies (`#571`), and aligned the CatsLog uploader with the runtime log root.

## [1.6.2 – 1.6.3] — 2026-10-20 to 2026-10-22

### Added
- Ported the CatsCo MCP tool bridge exposing remote custom agents as local tools (`#544`) with `definition.serviceAgents` allowlist filtering (`#548`), and wired cross-repo CatsCompany protocol compatibility preflight checks into CI and CD (`1.6.3`).

### Fixed
- Contained file-log write errors so a full disk cannot crash the agent, and prevented legacy Skill sync bases from blocking model switches (`#559`).

## [1.6.0 – 1.6.1] — 2026-09-23 to 2026-10-08

### Changed
- Unified conversation compaction onto checkpoint compaction (`1.6.1`) with concise capped delivery summaries and remote branch tail trimming.

### Fixed
- Prevented restore budgets from aborting large-history compaction, stabilized Anthropic-compatible system prefix caching, and supported content-hash fallback for withdrawn public Skill entries (`1.6.0`).

## [1.5.5 – 1.5.9] — 2026-09-03 to 2026-09-21

### Added
- Added sticky `.cc` / `.cn` endpoint failover (`1.5.5`, `1.5.9`) and stale bot-binding owner transfer flows (`1.5.7`).

### Fixed
- Hardened `TERM → KILL` helper process escalation, added a cloud model runtime convergence watchdog (`1.5.8`), preserved local and operator-managed Skill workspaces across offline startup and `BotDefinition` hot reloads (`1.5.6`–`1.5.7`), and prevented queued input from reviving cancelled episodes (`1.5.5`).

## [1.5.0 – 1.5.4] — 2026-08-20 to 2026-09-01

### Added
- Made the desktop connector tray-first (`1.5.0`), paginated SkillHub runtime workspaces and turn-scoped Artifact task references (`1.5.1`), automated cloud worker CD (`1.5.2`), and bound dynamic cloud catalog descriptors (`1.5.3`).

### Fixed
- Made cloud worker updates atomic (`#434`), deduplicated recovered artifact task deliveries (`#437`), and stopped repeated checkpoint retries after terminal failure (`1.5.4`).

## [1.4.0 – 1.4.9] — 2026-07-02 to 2026-08-18

### Added
- Added OpenAI Responses API & prompt caching (`1.4.3`), CatsCompany cloud session context recovery (`1.4.4`), persistent CatsCo desktop login & user-managed runtime skills (`1.4.6`), macOS signing/notarization config (`1.4.7`), automated Tianyi worker images (`1.4.8`), and release retention planning (`1.4.9`).

### Fixed
- Restored branch agent lifecycle & CatsCo group session routing (`1.4.0`), enhanced PDF/scanned-document `read_file` fallbacks (`1.4.1`), converged background subagent completion events (`1.4.2`), isolated custom bot model profiles (`1.4.5`), and gated Electron renderer auto-reload budgets (`1.4.8`).

## [1.2.0 – 1.3.0] — 2026-06-03 to 2026-07-01

### Added
- Connected SkillHub directly with CatsCo login, separated the Dashboard SkillHub skills page, improved relay model activation and tool replay (`1.2.0`), and restored Dashboard split-shell and custom-model context controls (`1.3.0`).

## [1.1.0 – 1.1.5] — 2026-04-24 to 2026-05-18

### Added
- Completed **CatsCo** desktop rebranding, Dashboard upgrade, slimmed runtime profiles (`1.1.1`), atomic CatsCompany attachments (`1.1.3`), refactored Skill invocation without the 150-turn tool cap (`1.1.4`), and improved Windows shell execution and workspace status indicators (`1.1.5`).

## [0.1.0 – 1.0.3] — 2026-03-23 to 2026-04-13

### Added
- Initial **XiaoBa** cross-platform Electron desktop app and CLI worker (`v0.1.0`), WeChat IM & bot workspace isolation, Code Mode execution display, automatic Skill dependency installation, Apache-2.0 licensing, streaming context compaction (`v1.0.1`), multi-platform CD (`v1.0.2`), and file-delivery error propagation (`v1.0.3`).

[1.8.6]: https://github.com/buildsense-ai/XiaoBa-CLI/compare/v1.8.5...v1.8.6
[1.8.5]: https://github.com/buildsense-ai/XiaoBa-CLI/compare/v1.8.4...v1.8.5
[1.6.9]: https://github.com/buildsense-ai/XiaoBa-CLI/compare/v1.6.8...v1.6.9
[1.6.8]: https://github.com/buildsense-ai/XiaoBa-CLI/compare/v1.6.7...v1.6.8
[1.6.7]: https://github.com/buildsense-ai/XiaoBa-CLI/compare/v1.6.6...v1.6.7
[1.6.6]: https://github.com/buildsense-ai/XiaoBa-CLI/compare/v1.6.5...v1.6.6
[1.6.5]: https://github.com/buildsense-ai/XiaoBa-CLI/compare/v1.6.4...v1.6.5
[1.6.4]: https://github.com/buildsense-ai/XiaoBa-CLI/compare/v1.6.3...v1.6.4
