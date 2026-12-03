# Persistent Watch Branch (Long-Lived Background Branch Agent)

Native, general-purpose long-lived branch runtime for monitoring hours-long external work (HPC jobs, file outputs, async pipelines) without keeping an LLM loop alive or hardcoding domain-specific file schemas.

## Architecture Overview

1. **Sleep Zero-Cost + Short Fresh AI Pass (`src/core/watch-branch-session.ts`)**
   - Extends `BranchSession` (`maxPasses: 1`, `reservedTailPasses(): 1`, `maxTurnsPerPass: 8`, `deadlineMs: 90_000`, `parallelToolExecution: false`).
   - Every wake-up pass starts with a fresh short context (`goal`, `wakeCondition`, previous `memo`, progress budget, optional `watch_paths` change hint) — preventing transcript snowballing.
   - Runs inside an independent `CreditTaskRuntime.runIndependent(...)` when using CatsCo credit providers.
   - Uses lightweight branch model (`memoryBranch.aiService` when tool-calling-capable) with fallback to primary `aiService`.

2. **Realpath Sandbox & Read-Only Guard (`WatchReadScope` / `evaluateWatchShellCommand`)**
   - Branch-internal tools (`watch_read_file`, `watch_glob`, `watch_grep`, opt-in `watch_shell`, `branch_sleep`, `branch_notify_parent`) are strictly scoped to `WatchBranchSession` and registered in `LOW_RISK_TOOLS`.
   - All file/glob/grep accesses resolve `fs.realpathSync` against authorized roots `[workingDirectory, ...watchPaths]`, rejecting URLs, symlink escapes, local cache writes, and sensitive credential files (`.env*`, `control.token`, `.ssh/*`, private keys, internal wakeup/watch state files).
   - `allow_shell` defaults to `false`; when opted in, `watch_shell` blocks destructive/mutating/submission/redirection/inline-script commands and enforces a `<= 30s` timeout.

3. **Transactional Outbox & Dual-Channel Delivery (`src/core/watch-branch-store.ts`, `src/core/watch-branch-manager.ts`)**
   - State persists atomically to `<data>/watch-branches/state.json` (`0600`, symlink-rejected, corrupt-file backup) with redacted summary snapshot `<data>/watch-branches/live-summary.json`.
   - `pendingNotification` outbox is committed atomically with the check pass result:
     - **Normal (or idle parent)**: enqueues into shared durable `WakeupStore` + `WakeupDispatcher` (PR `#686`), respecting shared 32-binding quota, strict per-session FIFO, human-message priority, and `/stop`/`/clear` tombstones.
     - **Urgent while parent turn is actively running**: injects a `SyntheticObservation` via `AgentTurnController` and confirms ONLY when `ConversationRunner` completes a successful model request containing that observation; any unconsumed or crashed urgent event falls back to `WakeupStore` with the exact persisted `eventId` and payload.
   - Untrusted external report data is always wrapped inside `<watch_branch_untrusted_report>` by the runtime, and wakeup turns run with `currentUserApprovalInputs: null`.
   - `reconcileTerminalBindings()` runs on `WakeupDispatcher.onRecordSettled` and startup recovery so terminal branches always release their shared wakeup binding once in-flight records settle.

## Main-Agent Native Tools (`src/tools/watch-branch-tools.ts`)

- `start_watch_branch`: create or update a session-scoped Watch Branch (route strictly sourced from trusted `context.watchBranchRuntime`).
- `list_watch_branches`: list active (and optionally recent terminal) Watch Branches for the current session.
- `stop_watch_branch`: stop one or all Watch Branches for the current session, immediately cancelling timers/in-flight passes, purging queued urgent observations, and revoking wakeup bindings.

## Caps & Configuration

- Per-session active cap: `8`; global active cap: `32` (bounded by shared `WakeupStore` active binding cap).
- Interval clamped to `[15s, 3600s]` (default `60s`); wall-clock budget default `12h` (max `72h`); max AI checks default `120` (max `500`); consecutive failure circuit breaker default `5`.
- Test/override env var: `XIAOBA_WATCH_BRANCH_STORE_PATH`.
