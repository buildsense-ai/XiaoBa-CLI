# CatsCompany Local Wakeup Control Plane

Opt-in loopback-only HTTP control plane enabling local external monitors (e.g. long-running HPC/cluster watchers) to wake idle or completed CatsCompany sessions without in-memory callbacks or breaking CreditTask, `/stop`, or `/clear` invariants.

## Configuration (Opt-in, Disabled by Default)

| Environment Variable | Default | Description |
| --- | --- | --- |
| `XIAOBA_LOCAL_CONTROL_PORT` | *(unset / disabled)* | Loopback port on `127.0.0.1` (`1..65535`, or `0` for ephemeral test port). If binding fails (e.g. `EADDRINUSE`), the wakeup control plane degrades with a warning and the CatsCompany chat connector still starts normally. |
| `XIAOBA_LOCAL_CONTROL_TOKEN` | *(auto-generated)* | Optional explicit Bearer token. If unset, a 32-byte random hex token is generated and persisted with mode `0600`. |
| `XIAOBA_LOCAL_CONTROL_TOKEN_FILE` | `<data>/catscompany-wakeup/control.token` | Path where the auto-generated Bearer token is stored (`0600`, symlink-rejected). |
| `XIAOBA_WAKEUP_STORE_PATH` | `<data>/catscompany-wakeup/state.json` | Path to the transactional wakeup bindings & inbox state file. Corrupt files are logged and moved aside to `*.corrupt-<ts>` before re-initializing. |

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
- **Idempotency & terminal conflict rules** (keyed by `(bindingId, eventId)` + SHA-256 payload hash):
  - New event on active binding -> `202 Accepted` `{ ok: true, accepted: true, duplicate: false, recordId, status: "pending" }`.
  - Same `eventId` + same payload while `pending`/`deferred`/`dispatching`/`delivered` -> `202 Accepted` `{ ok: true, accepted: true, duplicate: true, recordId, status }`.
  - Same `eventId` + same payload when already `failed` or `dropped_revoked` -> `409 Conflict` `{ ok: false, code: "EVENT_ID_TERMINAL", existingRecordId, status, lastError }` (caller must use a fresh `eventId` to retry).
  - Same `eventId` + different payload -> `409 Conflict` `{ ok: false, code: "EVENT_ID_CONFLICT" }`.
  - Revoked binding -> `410 Gone` `{ ok: false, code: "BINDING_REVOKED", revokeReason }`.
  - Unknown binding -> `404 Not Found`; full queue -> `429 Too Many Requests`.

## Runtime Semantics

- **Idle-safe CreditTask admission**: `AgentSession.handleExternalWakeup()` detaches from any outer CreditTask ALS scope, defers when the session is busy / has active sub-agents / has a `running` or `paused` / `finishPending` credit task, and opens a fresh root credit task when the prior task is settled (`completed`).
- **Bounded deferred retries**: deferred records retain their `attempts` count with exponential backoff and transition to `failed` once `maxDispatchAttempts` (default `5`) is exhausted.
- **User priority & stop/clear boundaries**: queued human messages always drain before external wakeups; `/stop`, `stream_cancel`, task-control stop, and `/clear` permanently revoke session bindings.
- **No interrupted-turn pollution**: external wakeups rely on durable `WakeupInbox` + `__wakeupRecordId` deduplication; they neither create nor clear unrelated user `interruptedTurn` markers.
- **Memory/wiki side-branch**: `skipMemoryBranch` defaults to `true` on external wakeups to avoid redundant background retrieval overhead.
