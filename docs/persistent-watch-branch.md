# Persistent Watch Branch (Long-Lived Background Branch Agent)

Native, general-purpose long-lived branch runtime for monitoring hours-long external work (HPC jobs, file outputs, async pipelines) without keeping an LLM loop alive or hardcoding domain-specific file schemas.

## Architecture Overview

1. **Sleep Zero-Cost + Short Fresh AI Pass (`src/core/watch-branch-session.ts`)**
   - Extends `BranchSession` (`maxPasses: 1`, `reservedTailPasses(): 1`, `maxTurnsPerPass: 8`, `deadlineMs: 90_000`, `parallelToolExecution: false`).
   - Every wake-up pass starts with a fresh short context (`goal`, `wakeCondition`, previous `memo`, progress budget, optional `watch_paths` change hint) — preventing transcript snowballing.
   - Runs inside an independent `CreditTaskRuntime.runIndependent(...)` when using CatsCo credit providers.
   - Uses lightweight branch model (`memoryBranch.aiService` when tool-calling-capable) with fallback to primary `aiService`.

2. **Realpath Sandbox & Read-Only Guard (`WatchReadScope`)**
   - Branch-internal tools (`watch_read_file`, `watch_glob`, `watch_grep`, `branch_sleep`, `branch_notify_parent`) are strictly scoped to `WatchBranchSession` and registered in `LOW_RISK_TOOLS`. Arbitrary shell execution is intentionally omitted in v1 so Watch Branches remain strictly read-only file/log observers.
   - All file reads, directory traversals, grep scans, and change-fingerprint prechecks use non-blocking `fs.promises` with `AbortSignal` and per-scan deadlines so large directories never freeze the main event loop.
   - All file/glob/grep accesses and change-fingerprint scans resolve `fs.promises.realpath` against authorized roots `[workingDirectory, ...watchPaths]`, rejecting URLs, symlink escapes, CatsCo managed attachment/download caches (`tmp/downloads`, `data/attachments`, `PathResolver.getAttachmentsPath('catscompany')`), and sensitive credential/state files (`.env*`, `control.token`, `.ssh/*`, private keys, internal `catscompany-wakeup` / `watch-branches` state).
   - On CLI/strict surfaces, `start_watch_branch` classifies `watch_paths` via `classifyReadTargetsRisk` (matching `read_file`: workspace-local is `low`, out-of-workspace requires confirmation as `medium`, sensitive paths are `high`), while CatsCo virtual employee surfaces remain frictionless.

3. **Transactional Outbox & Dual-Channel Delivery (`src/core/watch-branch-store.ts`, `src/core/watch-branch-manager.ts`)**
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
- Interval clamped to `[15s, 3600s]` (default `60s`); wall-clock budget default `12h` (max `72h`); max AI checks default `120` (max `500`); consecutive failure circuit breaker default `5`.
- Test/override env var: `XIAOBA_WATCH_BRANCH_STORE_PATH`.
