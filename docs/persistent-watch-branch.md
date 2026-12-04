# Persistent Watch Branch (Long-Lived Background Branch Agent)

Native, general-purpose long-lived branch runtime for monitoring hours-long external work (HPC jobs, file outputs, async pipelines) without keeping an LLM loop alive or hardcoding domain-specific file schemas.

## Architecture Overview

1. **Sleep Zero-Cost + Short Fresh AI Pass (`src/core/watch-branch-session.ts`)**
   - Extends `BranchSession` (`maxPasses: 1`, `reservedTailPasses(): 1`, `maxTurnsPerPass: 8`, `deadlineMs: 90_000`, `parallelToolExecution: false`).
   - Every wake-up pass starts with a fresh short context (`goal`, `wakeCondition`, previous `memo`, progress budget, optional `watch_paths` change hint) — preventing transcript snowballing.
   - Runs inside an independent `CreditTaskRuntime.runIndependent(...)` when using CatsCo credit providers.
   - Uses lightweight branch model (`memoryBranch.aiService` when tool-calling-capable) with fallback to primary `aiService`.

2. **Realpath Sandbox, Read-Only Guard (`WatchReadScope`) & Opt-In Parameterized Probes (`src/core/watch-branch-probes.ts`)**
   - Branch-internal tools (`watch_read_file`, `watch_glob`, `watch_grep`, `watch_parent_status`, optional `watch_run_probe`, `branch_sleep`, `branch_notify_parent`) are strictly scoped to `WatchBranchSession` and registered in `LOW_RISK_TOOLS`. Arbitrary shell execution is intentionally omitted.
   - `watch_run_probe` is disabled by default (fail-closed) and only exposed when the operator provides `XIAOBA_WATCH_BRANCH_PROBE_CONFIG` defining named, parameterized read-only probe templates (`execution: "session_device" | "local"`). Every parameter value is strictly validated against both a global safe-token invariant (`^[A-Za-z0-9._/-]{1,200}$`, rejecting whitespace, quotes, colons, shell metacharacters, and `..` traversal) and the template's per-parameter regex before single-pass rendering. Calls are capped at 4 per pass, outputs are truncated and framed inside `<watch_branch_probe_output untrusted="true">`.
   - For `execution: "session_device"` probes and `watch_branch` wakeups, `CatsCompanyBot` binds strictly to the owning session's server-canonical `ScopedDeviceGrant` captured on authenticated user turns, renews active grants via `DeviceGrantLease` only while that session has active Watch Branches, and revokes/clears the grant cache immediately on `/clear`, `/stop`, device removal, or shutdown.
   - When polling an external system whose state does not mutate local disk, a probe-enabled branch may pass `external_poll: true` to `branch_sleep` so the next scheduled pass runs its probe instead of skipping on unchanged local disk fingerprints; omitting `external_poll` preserves default zero-token skip.
   - `watch_parent_status` exposes strictly same-session, metadata-only runtime state (`busy`, `in_parent_turn`, `idle_sec`, `last_turn_outcome`, active tool names/categories, and a bounded ring buffer of sanitized tool events reusing PR `#685` redaction; zero raw prompts/args/outputs). Parent turn transitions are folded into the precheck signature so observed busy-to-idle completions (`1 -> 0`) and abnormal failures/cancellations surface a `changeHint` even when disk files are unchanged or `watch_paths` is empty/truncated.
   - All file reads, directory traversals, grep scans, and change-fingerprint prechecks use non-blocking `fs.promises` with `AbortSignal` and per-scan deadlines so large directories never freeze the main event loop.
   - `watch_glob` matches while walking (bounded by `maxVisitedEntries: 5000`) so large sibling trees never crowd out target files. `computeWatchPathsFingerprintAsync` fails open (`null`) if a watched tree exceeds `1000` entries so changes in later entries are never falsely skipped; note that fail-open disables zero-token skip for broad roots, so callers should narrow `watch_paths` to a specific run/case directory once created.
   - All file/glob/grep accesses and change-fingerprint scans resolve `fs.promises.realpath` against authorized roots `[workingDirectory, ...watchPaths]`, rejecting URLs, symlink escapes, CatsCo managed attachment/download caches (`tmp/downloads`, `data/attachments`, `PathResolver.getAttachmentsPath('catscompany')`), and sensitive credential/state files (`.env*`, `control.token`, `.ssh/*`, private keys, internal `catscompany-wakeup` / `watch-branches` state).
   - On CLI/strict surfaces, `start_watch_branch` classifies `watch_paths` via `classifyReadTargetsRisk` (matching `read_file`: workspace-local is `low`, out-of-workspace requires confirmation as `medium`, sensitive paths are `high`), while CatsCo virtual employee surfaces remain frictionless.

3. **Structured Board Status, Control Query & Ingress Auto-Attach**
   - `branch_sleep` and `branch_notify_parent` accept an optional `board_status` payload (`phase`, `headline`, `current_step`, `parent_state`, `attention`, `details`, `target_ref`) persisted on `WatchBranchRecord` and exported in `<data>/watch-branches/live-summary.json` (active branches sorted ahead of terminal history).
   - `LocalControlServer` exposes authenticated read-only `GET /v1/watch-branches` (supporting `?status=`, `?target_ref=`, and `?limit=1..200`, filtered before slicing and never leaking raw `sessionKey`/`topic`).
   - `CatsCompanyBot` supports opt-in T=0 ingress auto-attach via `XIAOBA_WATCH_BRANCH_AUTO_START_CONFIG` (`src/core/watch-branch-auto-start.ts`), spawning/reusing session-scoped deterministic Watch Branches right before authenticated human user turns (with safe single-segment `{{target_ref}}` path substitution, terminal `-r<N>` re-arming, `/stop`/`/clear` race guards, failure isolation, and `runtimeFeedback` carrying `branch_id`).

4. **Transactional Outbox & Dual-Channel Delivery (`src/core/watch-branch-store.ts`, `src/core/watch-branch-manager.ts`)**
   - State persists atomically to `<data>/watch-branches/state.json` (`0600`, symlink-rejected, corrupt-file backup) with redacted summary snapshot `<data>/watch-branches/live-summary.json`.
   - `pendingNotification` outbox is committed atomically with the check pass result:
     - **Normal (or idle/post-turn parent)**: enqueues into shared durable `WakeupStore` + `WakeupDispatcher` (PR `#686`), respecting shared 32-binding quota, strict per-session FIFO, human-message priority, bounded retry on `queue_full` or transient store persistence errors, and `/stop`/`/clear` tombstones.
     - **Urgent while parent `ConversationRunner` turn is actively open (`beginParentTurn`/`endParentTurn`)**: injects a `SyntheticObservation` via `AgentTurnController` and confirms ONLY when `ConversationRunner` completes a successful model request containing that observation; the turn window closes immediately after `runner.run(...)` (before post-turn settlement) and any unconsumed or crashed urgent event falls back to `WakeupStore` with the exact persisted `eventId` and payload.
   - Mid-pass `start_watch_branch` updates increment `configVersion` and abort any in-flight check pass so stale results never overwrite updated `goal`/`wakeCondition`/`interval`/`watchPaths`.
   - Untrusted external report data is always wrapped inside `<watch_branch_untrusted_report>` by the runtime, and wakeup turns run with `currentUserApprovalInputs: null`.
   - `reconcileTerminalBindings()` runs on `WakeupDispatcher.onRecordSettled` and startup recovery, and startup recovery also revokes orphaned `watch_branch` bindings left behind by partial crashes or corrupt-state resets. `stop_watch_branch(stop_all=true)` revokes any still-active `watch_branch` bindings for the session, including terminal branches with still-queued final wakeups.

## Main-Agent Native Tools (`src/tools/watch-branch-tools.ts`)

- `start_watch_branch`: create or update a session-scoped Watch Branch (route strictly sourced from trusted `context.watchBranchRuntime`).
- `list_watch_branches`: list active (and optionally recent terminal) Watch Branches for the current session.
- `stop_watch_branch`: stop one or all Watch Branches for the current session, immediately cancelling timers/in-flight passes, purging queued urgent observations, and revoking wakeup bindings.

## Caps & Configuration

- Per-session active cap: `8`; global active cap: `32` (bounded by shared `WakeupStore` active binding cap).
- Interval clamped to `[15s, 3600s]` (default `60s`); wall-clock budget default `12h` (max `72h`); max AI checks default `120` (max `500`; note that `external_poll: true` and observed mid-turn busy-to-idle completions consume `maxChecks`, so size `maxChecks` accordingly for long active runs); consecutive failure circuit breaker default `5`.
- Test/override env vars: `XIAOBA_WATCH_BRANCH_STORE_PATH`, `XIAOBA_WATCH_BRANCH_AUTO_START_CONFIG`, `XIAOBA_WATCH_BRANCH_PROBE_CONFIG`.
