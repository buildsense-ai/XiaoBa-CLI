import type { MessageContext } from './client';

/**
 * CatsCo task controls: run-scoped Stop and same-episode follow-up.
 *
 * Wire contract (server -> Agent), a transient frame that is never stored as a
 * chat message:
 *   data.type = 'stream_delta', seq = 0, content = ''
 *   metadata.stream_event = 'task_control'
 *   metadata.control      = 'stop_task' | 'followup_task'
 *   metadata.stream_id    = request id minted by the web client
 *   metadata.run_id       = the run the user acted on
 *   metadata.target_bot_uid  = this Agent
 *   metadata.followup_text   = follow-up text (followup_task only)
 * `data.from` is the authenticated human who pressed the button, so
 * `ctx.senderId` is the only sender identity a control may trust.
 *
 * Wire contract (Agent -> server), also a transient frame:
 *   type = 'stream_delta', content = ''
 *   metadata.control = 'task_control_result'
 *   metadata.stream_id, metadata.run_id, metadata.requester_uid, metadata.result
 * The server relays it to that requester only; older servers ignore the frame.
 */

/** Additive handshake capability. A server that does not know it ignores it. */
export const TASK_CONTROL_CAPABILITY = 'task-control.v1';
export const TASK_CONTROL_STREAM_EVENT = 'task_control';
export const TASK_CONTROL_RESULT_CONTROL = 'task_control_result';

export const TASK_FOLLOWUP_MAX_BYTES = 8192;

/**
 * Upper bound on how long one follow-up may sit inside a run. The primary
 * bound is the run itself (the record dies when the turn ends); this only
 * keeps a stuck run from holding text forever.
 */
export const TASK_FOLLOWUP_TTL_MS = 5 * 60 * 1_000;

export type TaskControlAction = 'stop_task' | 'followup_task';
export type TaskControlOutcome = 'accepted' | 'consumed' | 'expired' | 'rejected';

export interface TaskControlCommand {
  control: TaskControlAction;
  /** Request id from the web client; echoed in every result. */
  streamId: string;
  /** Run id the user acted on. Unique per turn, never reused. */
  runId: string;
  /** Raw `target_bot_uid` metadata value (numeric uid or `usr` form). */
  targetBotUid: string;
  followupText?: string;
}

export interface TaskControlResultReceipt {
  streamId: string;
  runId: string;
  /** Normalized human uid (`usr<N>`) of the requester. */
  requesterUid: string;
  result: TaskControlOutcome;
}

function metadataRecord(metadata: unknown): Record<string, unknown> | undefined {
  if (!metadata || typeof metadata !== 'object' || Array.isArray(metadata)) return undefined;
  return metadata as Record<string, unknown>;
}

function metadataString(metadata: Record<string, unknown> | undefined, key: string): string {
  const value = metadata?.[key];
  if (typeof value === 'string') return value.trim();
  // Numeric ids arrive as JSON numbers (target_bot_uid is an int64 on the wire).
  if (typeof value === 'number' && Number.isSafeInteger(value)) return String(value);
  return '';
}

function isTaskControlAction(value: string): value is TaskControlAction {
  return value === 'stop_task' || value === 'followup_task';
}

/**
 * True for a task-control frame. Callers must check this before any normal
 * message handling: these frames carry no user text, no seq, and must never be
 * parsed, queued, or turned into a model turn.
 */
export function isTaskControlMessage(
  ctx: Pick<MessageContext, 'type' | 'msg_type' | 'metadata'> | undefined,
): boolean {
  if (!ctx) return false;
  const type = String(ctx.type || ctx.msg_type || '').trim();
  if (type !== 'stream_delta') return false;
  const metadata = metadataRecord(ctx.metadata);
  if (!metadata) return false;
  if (metadataString(metadata, 'stream_event') !== TASK_CONTROL_STREAM_EVENT) return false;
  return isTaskControlAction(metadataString(metadata, 'control'));
}

/**
 * Parses a control frame, or returns null when it is not a well-formed command.
 * A frame without a run id or request id cannot be answered or matched, so it
 * is dropped instead of guessed at (the server rejects those before sending).
 */
export function parseTaskControlCommand(
  ctx: Pick<MessageContext, 'type' | 'msg_type' | 'metadata'> | undefined,
): TaskControlCommand | null {
  if (!isTaskControlMessage(ctx)) return null;
  const metadata = metadataRecord(ctx?.metadata);
  if (!metadata) return null;
  const control = metadataString(metadata, 'control');
  if (!isTaskControlAction(control)) return null;
  const streamId = metadataString(metadata, 'stream_id');
  const runId = metadataString(metadata, 'run_id');
  if (!streamId || !runId) return null;
  const targetBotUid = metadataString(metadata, 'target_bot_uid');
  const followupText = control === 'followup_task'
    ? metadataString(metadata, 'followup_text')
    : undefined;
  return {
    control,
    streamId,
    runId,
    targetBotUid,
    ...(followupText ? { followupText } : {}),
  };
}

/**
 * The server parses `requester_uid` as an integer, so a normalized `usr<N>` uid
 * is sent as a number. Anything else keeps its raw spelling; the server then
 * rejects it rather than delivering the receipt to the wrong person.
 */
export function requesterUidMetadataValue(requesterUid: string): number | string {
  const numeric = /^(?:usr)?(\d+)$/i.exec(String(requesterUid || '').trim());
  if (!numeric) return String(requesterUid || '').trim();
  const parsed = Number.parseInt(numeric[1], 10);
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : String(requesterUid).trim();
}

/**
 * Minimal receipt metadata. The server only reads stream_id, run_id,
 * requester_uid and result here, and it rebuilds the fields it relays, so
 * anything else would only add noise to the wire.
 */
export function buildTaskControlResultMetadata(
  receipt: TaskControlResultReceipt,
): Record<string, unknown> {
  return {
    control: TASK_CONTROL_RESULT_CONTROL,
    stream_id: receipt.streamId,
    run_id: receipt.runId,
    requester_uid: requesterUidMetadataValue(receipt.requesterUid),
    result: receipt.result,
  };
}
