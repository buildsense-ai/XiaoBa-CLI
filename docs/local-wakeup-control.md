# CatsCompany Local Wakeup Control Plane

Opt-in loopback-only HTTP control plane enabling local external monitors (e.g. long-running HPC/cluster watchers) to wake idle or completed CatsCompany sessions without in-memory callbacks or breaking CreditTask, `/stop`, or `/clear` invariants.

## Configuration (Opt-in, Disabled by Default)

| Environment Variable | Default | Description |
| --- | --- | --- |
| `XIAOBA_LOCAL_CONTROL_PORT` | *(unset / disabled)* | Loopback port on `127.0.0.1` (`1..65535`, or `0` for ephemeral test port). If binding fails (e.g. `EADDRINUSE`), the wakeup control plane degrades with a warning and the CatsCompany chat connector still starts normally. |
| `XIAOBA_LOCAL_CONTROL_TOKEN` | *(auto-generated)* | Optional explicit Bearer token. If unset, a 32-byte random hex token is generated and persisted with mode `0600`. |
| `XIAOBA_LOCAL_CONTROL_TOKEN_FILE` | `<data>/catscompany-wakeup/control.token` | Path where the auto-generated Bearer token is stored (`0600`, symlink-rejected). |
| `XIAOBA_WAKEUP_STORE_PATH` | `<data>/catscompany-wakeup/state.json` | Path to the transactional wakeup bindings & inbox state file. Corrupt files are logged and moved aside to `*.corrupt-<ts>` before re-initializing. |
| `XIAOBA_WAKEUP_DEFER_RETRY_MS` | `5000` | Initial backoff delay in ms (`>= 50`) when a wakeup is temporarily deferred while the session is busy or paused (exponentially backed off up to `60000` ms). |
| `XIAOBA_WAKEUP_MAX_DEFERRALS` | `120` | Maximum temporary deferrals per record (`>= 1`) before transitioning to `failed` (`max_deferrals_exceeded`). With default backoff (`5s -> 60s`), `120` deferrals provide ~2 hours of tolerance for long user turns while keeping permanently paused sessions bounded. |
| `XIAOBA_WAKEUP_MAX_DISPATCH_ATTEMPTS` | `5` | Maximum crash-recovery dispatch attempts (`>= 1`) for records interrupted while `dispatching`. Temporary deferrals before execution do not consume this budget. |

Programmatic startup is also supported via `CatsCompanyConfig.localControl`.

## Security & Limits

- **Loopback only**: strictly binds `127.0.0.1` (never `0.0.0.0` or `::`).
- **Authentication**: every endpoint requires `Authorization: Bearer <token>`, verified using SHA-256 + `crypto.timingSafeEqual`. Missing/invalid tokens return `401`.
- **Body limit**: JSON request bodies are capped at `64 KiB` (`413 Payload Too Large`).
- **Route binding isolation**: `sessionKey` and `topic` must belong to the same CatsCompany conversation and current bot UID (`400 INVALID_BINDING_ROUTE`).
- **Capacity caps**: at most `32` active bindings (`429 BINDING_LIMIT_EXCEEDED`) and `256` pending/deferred/dispatching inbox records (`429 INBOX_FULL`).
- **Revocation tombstones**: revoked `bindingId`s are recorded in `revokedIds` tombstones that survive binding-detail pruning and restarts so old IDs can never be reactivated (`409 BINDING_REVOKED`).

## HTTP Endpoints

### `POST /v1/bindings`
Register or update an external wakeup binding.

- Body: `{ bindingId, sessionKey, topic, source, metadata?, rebind? }`
- `rebind: true` revokes other active bindings sharing the same `(sessionKey, source)` and drops their pending inbox items.
- Responses: `201 Created` / `200 OK`, `400 INVALID_BINDING_ROUTE`, `409 BINDING_REVOKED` or `BINDING_CONFLICT`, `429 BINDING_LIMIT_EXCEEDED`.

### `DELETE /v1/bindings/:bindingId`
Revoke a binding and drop its pending/deferred inbox records.

- Responses: `200 OK`, `404 BINDING_NOT_FOUND`.

### `GET /v1/bindings/:bindingId/status`
Read-only status check using `MessageSessionManager.peek()` (never creates a session or refreshes `lastActiveAt`).

- Responses: `200 OK` `{ ok, binding, counts, session }`, `404 BINDING_NOT_FOUND`.

### `POST /v1/wakeup`
Enqueue an external wakeup event into the durable `WakeupInbox`.

- Body: `{ bindingId, eventId, kind?, severity?, summary, prompt, metadata? }`
- **Precedence & idempotency rules** (evaluated in order, keyed by `(bindingId, eventId)` + SHA-256 payload hash):
  1. Unknown binding -> `404 Not Found` (`BINDING_NOT_FOUND`).
  2. Revoked binding (including tombstones) -> `410 Gone` (`BINDING_REVOKED`, `revokeReason`), regardless of whether `eventId` was seen before revocation.
  3. Existing `(bindingId, eventId)` with same payload while `pending`/`deferred`/`dispatching`/`delivered` -> `202 Accepted` `{ ok: true, accepted: true, duplicate: true, recordId, status }`.
  4. Existing `(bindingId, eventId)` with same payload when already `failed` or `dropped_revoked` on an active binding -> `409 Conflict` `{ ok: false, code: "EVENT_ID_TERMINAL", existingRecordId, status, lastError }` (caller must use a fresh `eventId` to retry).
  5. Existing `(bindingId, eventId)` with different payload -> `409 Conflict` `{ ok: false, code: "EVENT_ID_CONFLICT" }`.
  6. Queue at capacity -> `429 Too Many Requests` (`INBOX_FULL`).
  7. New event on active binding -> `202 Accepted` `{ ok: true, accepted: true, duplicate: false, recordId, status: "pending" }`.

## Runtime Semantics

- **Idle-safe CreditTask admission**: `AgentSession.handleExternalWakeup()` detaches from any outer CreditTask ALS scope, defers when the session is busy / has active sub-agents / has a `running` or `paused` / `finishPending` credit task, and opens a fresh root credit task when the prior task is settled (`completed`).
- **Strict per-session FIFO ordering**: records for the same `sessionKey` are dispatched strictly in enqueue order; a later `pending` record never overtakes an earlier `deferred` head-of-line record waiting for backoff.
- **Separated deferral vs. crash-attempt budgets**: temporary deferrals (session busy, queued user messages, credit paused, connector not ready) refund the pre-execution `attempts` counter and track `deferrals` against `maxDeferrals` (default `120`, exponential backoff `5s -> 60s`, ~2h window) before settling to `failed` (`max_deferrals_exceeded`). When a user turn or `/resume` completes, the dispatcher immediately wakes the head-of-line deferred record without waiting out the remaining backoff timer. `maxDispatchAttempts` (default `5`) bounds crash recovery of records stuck in `dispatching`.
- **User priority & stop/clear boundaries**: queued human messages always drain before external wakeups; `/stop`, `stream_cancel`, task-control stop, and `/clear` permanently revoke session bindings.
- **No interrupted-turn pollution**: external wakeups rely on durable `WakeupInbox` + `__wakeupRecordId` deduplication; they neither create nor clear unrelated user `interruptedTurn` markers.
- **Memory/wiki side-branch**: `skipMemoryBranch` defaults to `true` on external wakeups to avoid redundant background retrieval overhead.
