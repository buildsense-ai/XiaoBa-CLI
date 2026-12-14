import * as fs from 'fs';
import * as path from 'path';
import { createHash, randomUUID } from 'crypto';
import { Logger } from '../utils/logger';
import type { ToolErrorCode } from '../types/tool';

export const SESSION_ACTIVITY_SCHEMA = 'xiaoba.session_activity.v1';

export const UNKNOWN_ACTIVITY_TOOL_NAME = '__unknown_tool__';
export const UNKNOWN_ACTIVITY_ERROR_CODE = 'UNKNOWN_TOOL_ERROR';

export type SessionActivityKind = 'turn_start' | 'tool_start' | 'tool_end' | 'turn_end';

export type SessionActivityToolCategory =
  | 'shell'
  | 'file'
  | 'network'
  | 'skill'
  | 'subagent'
  | 'other';

export type SessionActivityToolOutcome = 'ok' | 'error' | 'aborted';

export type SessionActivityTurnOutcome = 'completed' | 'cancelled' | 'failed';

export type SessionActivitySource =
  | 'user'
  | 'runtime_observation'
  | 'subagent_result'
  | 'subagent_result_batch'
  | 'service_run_receipt'
  | 'compute_task_receipt'
  | 'credit_resume'
  | 'credit_resume_first_input'
  | 'interrupted_turn_resume'
  | 'branch_wakeup'
  | 'other';

export type SessionActivityErrorCode =
  | ToolErrorCode
  | 'RATE_LIMIT_429'
  | 'MCP_TOOL_ERROR'
  | 'DEVICE_RPC_ERROR'
  | 'UNKNOWN_TOOL_ERROR';

/**
 * Strictly metadata-only activity record for main-turn observability.
 *
 * Intentionally excludes user prompts, assistant text, tool arguments, tool
 * stdout/stderr, raw provider tool call IDs, unregistered model tool names,
 * and arbitrary error strings so sensitive payloads cannot cross the boundary.
 */
export interface SessionActivityEventV1 {
  schema: typeof SESSION_ACTIVITY_SCHEMA;
  stream_instance_id: string;
  event_seq: number;
  /** Collision-free irreversible digest (`sha256:<hex>`) of the session key. */
  session_key_id: string;
  turn_id: string;
  /** Optional collision-free irreversible digest (`sha256:<hex>`) of the turn scope. */
  scope_id?: string;
  kind: SessionActivityKind;
  source?: SessionActivitySource;
  /** Runtime-generated monotonic tool call ID within the turn (never raw provider ID). */
  tool_use_id?: string;
  tool_name?: string;
  tool_category?: SessionActivityToolCategory;
  tool_outcome?: SessionActivityToolOutcome;
  error_code?: SessionActivityErrorCode;
  turn_outcome?: SessionActivityTurnOutcome;
  duration_ms?: number;
  ts: string;
}

export interface SessionActivitySink {
  emit(event: SessionActivityEventV1): void | Promise<void>;
  flush?(): Promise<void>;
  close?(): Promise<void>;
}

/**
 * Per-turn observer passed explicitly into the main ConversationRunner.
 * Autonomous branches and sub-agents do not receive this observer.
 */
export interface TurnActivityObserver {
  /** Registers a tool execution and returns a runtime-owned call token. */
  onToolStart(toolName: string): string | void | Promise<void>;
  onToolEnd(
    activityCallId: string,
    toolName: string,
    outcome: SessionActivityToolOutcome,
    durationMs: number,
    errorCode?: string,
  ): void | Promise<void>;
}

export interface TurnActivityHandle {
  readonly observer: TurnActivityObserver;
  finishTurn(outcome: SessionActivityTurnOutcome, durationMs: number): void;
}

export interface BeginTurnActivityParams {
  sessionKey: string;
  turnId: string;
  runtimeObservationSource?: string;
  scopeId?: string;
}

export interface BoundedJsonlActivitySinkOptions {
  dir: string;
  fileName?: string;
  maxQueueSize?: number;
  maxFileBytes?: number;
  maxRotatedFiles?: number;
  /** Optional cap on total per-process `activity.pid-*.jsonl` files in `dir`. */
  maxPerProcessFiles?: number;
  /** Cooldown (ms) before retrying admission after transient directory quota exhaustion. */
  quotaRetryMs?: number;
  /** Age (ms) after which an empty/unparseable lock file is treated as abandoned. */
  staleEmptyLockMs?: number;
  /** Timeout (ms) when acquiring the cross-process directory coordination lock. */
  lockTimeoutMs?: number;
  onError?: (error: unknown) => void | Promise<void>;
}

export interface BoundedJsonlActivitySinkStats {
  enqueued: number;
  written: number;
  dropped: number;
  writeErrors: number;
  queueSize: number;
  closed: boolean;
}

export class UnsafeActivityPathError extends Error {
  readonly code: string = 'ERR_UNSAFE_ACTIVITY_PATH';
  constructor(message: string) {
    super(message);
    this.name = 'UnsafeActivityPathError';
  }
}

export class ActivityQuotaExhaustedError extends UnsafeActivityPathError {
  override readonly code = 'ERR_ACTIVITY_QUOTA_EXHAUSTED';
  constructor(message: string) {
    super(message);
    this.name = 'ActivityQuotaExhaustedError';
  }
}

const DEFAULT_FILE_NAME = 'activity.jsonl';
const DEFAULT_MAX_QUEUE_SIZE = 256;
const MAX_ALLOWED_QUEUE_SIZE = 10_000;
const MIN_FILE_BYTES = 512;
const DEFAULT_MAX_FILE_BYTES = 2 * 1024 * 1024;
const MAX_ALLOWED_FILE_BYTES = 64 * 1024 * 1024;
const DEFAULT_MAX_ROTATED_FILES = 4;
const MAX_ALLOWED_ROTATED_FILES = 20;
const DEFAULT_MAX_CONCURRENT_PROCESSES = 4;
const MAX_ALLOWED_DIRECTORY_FILES = 200;
const DEFAULT_QUOTA_RETRY_MS = 250;
const DEFAULT_STALE_EMPTY_LOCK_MS = 1_000;
const DEFAULT_LOCK_TIMEOUT_MS = 1_500;
const MAX_LOCK_RECLAIM_GENERATIONS = 8;
const TAIL_REPAIR_WINDOW_BYTES = 64 * 1024;
const ERROR_LOG_THROTTLE_MS = 60_000;

const ALLOWED_KINDS = new Set<SessionActivityKind>([
  'turn_start',
  'tool_start',
  'tool_end',
  'turn_end',
]);

const ALLOWED_TOOL_CATEGORIES = new Set<SessionActivityToolCategory>([
  'shell',
  'file',
  'network',
  'skill',
  'subagent',
  'other',
]);

const ALLOWED_TOOL_OUTCOMES = new Set<SessionActivityToolOutcome>([
  'ok',
  'error',
  'aborted',
]);

const ALLOWED_TURN_OUTCOMES = new Set<SessionActivityTurnOutcome>([
  'completed',
  'cancelled',
  'failed',
]);

const KNOWN_SOURCES = new Set<SessionActivitySource>([
  'user',
  'runtime_observation',
  'subagent_result',
  'subagent_result_batch',
  'service_run_receipt',
  'compute_task_receipt',
  'credit_resume',
  'credit_resume_first_input',
  'interrupted_turn_resume',
  'branch_wakeup',
  'other',
]);

const ALLOWED_ERROR_CODES = new Set<SessionActivityErrorCode>([
  'TOOL_NOT_FOUND',
  'INVALID_TOOL_ARGUMENTS',
  'TOOL_EXECUTION_ERROR',
  'RATE_LIMIT',
  'RATE_LIMIT_429',
  'NEEDS_CONFIRMATION',
  'PERMISSION_DENIED',
  'FILE_NOT_FOUND',
  'SEARCH_TIMEOUT',
  'EXECUTION_TIMEOUT',
  'MCP_TOOL_ERROR',
  'DEVICE_RPC_ERROR',
  'UNKNOWN_TOOL_ERROR',
]);

const SHELL_TOOL_NAMES = new Set([
  'execute_shell',
  'execute_bash',
  'bash',
  'shell',
  'run_command',
  'run_shell',
]);

const FILE_TOOL_NAMES = new Set([
  'read_file',
  'write_file',
  'edit_file',
  'delete_file',
  'list_dir',
  'list_files',
  'glob',
  'grep',
  'search_files',
  'send_file',
  'import_file',
]);

const NETWORK_TOOL_NAMES = new Set([
  'web_search',
  'search_web',
  'web_fetch',
  'fetch_url',
  'http_request',
]);

const WINDOWS_RESERVED_BASENAMES = new Set([
  'CON', 'PRN', 'AUX', 'NUL',
  'COM1', 'COM2', 'COM3', 'COM4', 'COM5', 'COM6', 'COM7', 'COM8', 'COM9',
  'LPT1', 'LPT2', 'LPT3', 'LPT4', 'LPT5', 'LPT6', 'LPT7', 'LPT8', 'LPT9',
]);

interface SharedEnvSinkEntry {
  sink: BoundedJsonlActivitySink;
  closingPromise?: Promise<void>;
}

const sharedEnvSinks = new Map<string, SharedEnvSinkEntry>();
const activeFileClaims = new Set<string>();
const sinkRecorders = new WeakMap<SessionActivitySink, SessionActivityRecorder>();

function isProcessAliveSafe(pid: number): boolean {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false;
  if (pid === process.pid) return true;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error: any) {
    // EPERM means the process exists under another user; ESRCH means it is gone.
    return error?.code === 'EPERM';
  }
}

const SHA256_DIGEST_PATTERN = /^sha256:[0-9a-f]{64}$/;

function isPromiseLike(value: unknown): value is PromiseLike<unknown> {
  return (typeof value === 'object' || typeof value === 'function')
    && value !== null
    && typeof (value as PromiseLike<unknown>).then === 'function';
}

function swallowAsyncError(result: unknown, onError?: (err: unknown) => void): void {
  if (!isPromiseLike(result)) return;
  Promise.resolve(result).catch(err => {
    if (!onError) return;
    try {
      const inner = onError(err);
      if (isPromiseLike(inner)) {
        Promise.resolve(inner).catch(() => undefined);
      }
    } catch {
      // Never propagate observer error.
    }
  });
}

/**
 * Shared cancellation classifier aligned with AgentSession.isAbortError so
 * tool outcomes, turn_end outcomes, and session taskOutcome never disagree.
 */
export function isActivityCancellationError(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false;
  const err = error as { name?: unknown; code?: unknown; message?: unknown };
  const name = typeof err.name === 'string' ? err.name : '';
  const code = typeof err.code === 'string' ? err.code : '';
  const message = typeof err.message === 'string' ? err.message : '';
  // Node's HTTP stream emits Error('aborted') with ECONNRESET on a peer
  // disconnect. The Responses adapter keeps that message as stream_read_error.
  if (name === 'AbortError' || name === 'CanceledError' || code === 'ERR_CANCELED' || code === 'ABORT_ERR') {
    return true;
  }
  if (code === 'ECONNRESET' || code === 'ECONNABORTED' || code.toUpperCase() === 'STREAM_READ_ERROR') {
    return false;
  }
  return /请求已取消|aborted|aborterror|canceled|cancelled/i.test(message);
}

/**
 * Collision-free, irreversible digest for session keys and attribution scopes.
 * Always hashes the full raw string without format bypasses, so literal
 * `"sha256:..."` inputs never collide with digests of other values.
 */
export function hashActivityKey(rawValue: string): string {
  return `sha256:${createHash('sha256').update(String(rawValue), 'utf8').digest('hex')}`;
}

export function normalizeActivitySource(runtimeObservationSource?: string): SessionActivitySource {
  if (!runtimeObservationSource) return 'user';
  const normalized = String(runtimeObservationSource).trim().toLowerCase();
  if (!normalized) return 'user';
  if (normalized === 'external_wakeup:watch_branch') {
    return 'branch_wakeup';
  }
  if (KNOWN_SOURCES.has(normalized as SessionActivitySource)) {
    return normalized as SessionActivitySource;
  }
  return 'other';
}

export function classifyActivityToolCategory(toolName: string): SessionActivityToolCategory {
  const normalized = String(toolName || '').trim().toLowerCase();
  if (!normalized || normalized === UNKNOWN_ACTIVITY_TOOL_NAME) return 'other';
  if (SHELL_TOOL_NAMES.has(normalized) || normalized.includes('shell') || normalized.includes('exec_command')) {
    return 'shell';
  }
  if (FILE_TOOL_NAMES.has(normalized) || normalized.endsWith('_file')) {
    return 'file';
  }
  if (normalized.includes('subagent') || normalized.includes('sub_agent')) {
    return 'subagent';
  }
  if (normalized.includes('skill')) {
    return 'skill';
  }
  if (NETWORK_TOOL_NAMES.has(normalized) || normalized.startsWith('web_') || normalized.startsWith('http_')) {
    return 'network';
  }
  return 'other';
}

function sanitizeDigestField(value: unknown): string | undefined {
  if (typeof value !== 'string' || value.length === 0) return undefined;
  // Serialized events already carry `sha256:<64hex>` produced by hashActivityKey().
  // Raw caller identifiers must always pass through hashActivityKey() directly
  // at turn admission so literal `"sha256:..."` inputs never bypass hashing.
  if (SHA256_DIGEST_PATTERN.test(value)) return value;
  return hashActivityKey(value);
}

function sanitizeBoundedToken(value: unknown, maxLen: number): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  if (!trimmed) return undefined;
  if (/^[A-Za-z0-9:._-]{1,64}$/.test(trimmed) && trimmed.length <= maxLen) {
    return trimmed;
  }
  return hashActivityKey(trimmed);
}

export function sanitizeActivityToolName(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  if (!trimmed) return undefined;
  if (trimmed === UNKNOWN_ACTIVITY_TOOL_NAME) return UNKNOWN_ACTIVITY_TOOL_NAME;
  if (/^[A-Za-z0-9_.:/-]{1,128}$/.test(trimmed)) {
    return trimmed;
  }
  return UNKNOWN_ACTIVITY_TOOL_NAME;
}

/**
 * Value-level allowlist for error codes: arbitrary MCP error text or custom
 * strings never pass through; unknown non-empty values collapse to
 * UNKNOWN_TOOL_ERROR.
 */
export function sanitizeActivityErrorCode(value: unknown): SessionActivityErrorCode | undefined {
  if (typeof value !== 'string') return undefined;
  const cleaned = value.trim().toUpperCase();
  if (!cleaned) return undefined;
  if (ALLOWED_ERROR_CODES.has(cleaned as SessionActivityErrorCode)) {
    return cleaned as SessionActivityErrorCode;
  }
  return UNKNOWN_ACTIVITY_ERROR_CODE;
}

function sanitizeDurationMs(value: unknown): number | undefined {
  if (typeof value !== 'number' || !Number.isFinite(value)) return undefined;
  return Math.max(0, Math.round(value));
}

function sanitizeTimestamp(value: unknown): string {
  if (typeof value === 'string') {
    const parsed = Date.parse(value);
    if (Number.isFinite(parsed)) {
      return new Date(parsed).toISOString();
    }
  }
  return new Date().toISOString();
}

/**
 * Explicitly constructs a whitelist-only JSON object so accidental extra fields
 * or raw untrusted strings can never leak into serialized output.
 */
export function sanitizeSessionActivityEvent(
  event: SessionActivityEventV1,
): SessionActivityEventV1 {
  const kind: SessionActivityKind = ALLOWED_KINDS.has(event.kind) ? event.kind : 'turn_end';
  const out: SessionActivityEventV1 = {
    schema: SESSION_ACTIVITY_SCHEMA,
    stream_instance_id: sanitizeBoundedToken(event.stream_instance_id, 64) ?? 'unknown',
    event_seq:
      typeof event.event_seq === 'number' && Number.isSafeInteger(event.event_seq) && event.event_seq > 0
        ? event.event_seq
        : 1,
    session_key_id: sanitizeDigestField(event.session_key_id) ?? hashActivityKey('unknown'),
    turn_id: sanitizeBoundedToken(event.turn_id, 64) ?? 'unknown',
    kind,
    ts: sanitizeTimestamp(event.ts),
  };

  const scopeId = sanitizeDigestField(event.scope_id);
  if (scopeId) out.scope_id = scopeId;

  if (event.source && KNOWN_SOURCES.has(event.source)) {
    out.source = event.source;
  }

  const toolUseId = sanitizeBoundedToken(event.tool_use_id, 64);
  if (toolUseId) out.tool_use_id = toolUseId;

  const toolName = sanitizeActivityToolName(event.tool_name);
  if (toolName) out.tool_name = toolName;

  if (event.tool_category && ALLOWED_TOOL_CATEGORIES.has(event.tool_category)) {
    out.tool_category = event.tool_category;
  }

  if (event.tool_outcome && ALLOWED_TOOL_OUTCOMES.has(event.tool_outcome)) {
    out.tool_outcome = event.tool_outcome;
  }

  if (event.error_code !== undefined) {
    const errorCode = sanitizeActivityErrorCode(event.error_code);
    if (errorCode) out.error_code = errorCode;
  }

  if (event.turn_outcome && ALLOWED_TURN_OUTCOMES.has(event.turn_outcome)) {
    out.turn_outcome = event.turn_outcome;
  }

  const durationMs = sanitizeDurationMs(event.duration_ms);
  if (durationMs !== undefined) out.duration_ms = durationMs;

  return out;
}

export function serializeSessionActivityEvent(event: SessionActivityEventV1): string {
  return JSON.stringify(sanitizeSessionActivityEvent(event));
}

function validateSafeFileName(fileName: string): string {
  const trimmed = String(fileName || '').trim();
  if (
    !trimmed
    || trimmed.length > 128
    || trimmed.includes('/')
    || trimmed.includes('\\')
    || trimmed.includes('..')
    || trimmed.endsWith('.')
    || trimmed.endsWith(' ')
    || !/^[A-Za-z0-9._-]+$/.test(trimmed)
  ) {
    throw new UnsafeActivityPathError(`Invalid activity sink fileName: ${fileName}`);
  }
  const baseWithoutExt = trimmed.split('.')[0].toUpperCase();
  if (WINDOWS_RESERVED_BASENAMES.has(baseWithoutExt)) {
    throw new UnsafeActivityPathError(`Reserved device fileName rejected: ${fileName}`);
  }
  return trimmed;
}

function normalizeBoundedInt(
  value: unknown,
  fallback: number,
  min: number,
  max: number,
): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return fallback;
  const floored = Math.floor(value);
  if (floored < min) return min;
  if (floored > max) return max;
  return floored;
}

function rotatedPathFor(baseFilePath: string, index: number): string {
  const ext = path.extname(baseFilePath);
  const stem = ext ? baseFilePath.slice(0, -ext.length) : baseFilePath;
  return `${stem}.${index}${ext}`;
}

function rotatedIndexFromName(baseFileName: string, candidateName: string): number | null {
  const ext = path.extname(baseFileName);
  const stem = ext ? baseFileName.slice(0, -ext.length) : baseFileName;
  if (!candidateName.startsWith(`${stem}.`)) return null;
  if (ext && !candidateName.endsWith(ext)) return null;
  const middle = ext
    ? candidateName.slice(stem.length + 1, candidateName.length - ext.length)
    : candidateName.slice(stem.length + 1);
  if (!/^[1-9][0-9]*$/.test(middle)) return null;
  const parsed = Number.parseInt(middle, 10);
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : null;
}

function canonicalizeDirectoryKey(dir: string): string {
  const resolved = path.resolve(dir);
  const pendingSegments: string[] = [];
  let probe = resolved;
  while (true) {
    try {
      const real = fs.realpathSync(probe);
      const joined = pendingSegments.length > 0
        ? path.join(real, ...pendingSegments.reverse())
        : real;
      return process.platform === 'win32' ? joined.toLowerCase() : joined;
    } catch {
      const parent = path.dirname(probe);
      if (parent === probe) {
        return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
      }
      pendingSegments.push(path.basename(probe));
      probe = parent;
    }
  }
}

function isPathInsideDir(realDir: string, realTarget: string): boolean {
  const normDir = process.platform === 'win32' ? realDir.toLowerCase() : realDir;
  const normTarget = process.platform === 'win32' ? realTarget.toLowerCase() : realTarget;
  const rel = path.relative(normDir, normTarget);
  return Boolean(rel) && !rel.startsWith('..') && !path.isAbsolute(rel);
}

interface ActiveLeaseRecord {
  instanceId?: string;
  pid: number;
  reservedSlots: number;
  updatedAt: number;
}

interface ClosedLeaseRecord {
  instanceId?: string;
  pid: number;
  closedAt: number;
}

interface DirectoryLeaseRegistry {
  active: Record<string, ActiveLeaseRecord>;
  closed: Record<string, ClosedLeaseRecord>;
}

const MAX_CLOSED_LEASE_RECORDS = 200;

/**
 * Bounded, rotating, single-writer local JSONL sink.
 *
 * - Never throws synchronously from emit().
 * - Never leaks unhandled rejections (including async onError callbacks).
 * - Rejects symlinks / NTFS junctions / reserved device names and tightens
 *   pre-existing file permissions on POSIX.
 * - Strictly bounds queue size, per-record bytes, per-file bytes, and archive count.
 * - Repairs torn trailing lines before appending after an unclean exit.
 */
export class BoundedJsonlActivitySink implements SessionActivitySink {
  private readonly dir: string;
  private readonly fileName: string;
  private readonly filePath: string;
  private readonly instanceId: string = randomUUID();
  private readonly maxQueueSize: number;
  private readonly maxFileBytes: number;
  private readonly maxRotatedFiles: number;
  private readonly maxPerProcessFiles?: number;
  private readonly quotaRetryMs: number;
  private readonly staleEmptyLockMs: number;
  private readonly lockTimeoutMs: number;
  private readonly onError?: (error: unknown) => void | Promise<void>;

  private readonly fileClaimKeys: string[];
  private readonly ownClaimSet: Set<string>;
  private readonly queue: string[] = [];
  private drainPromise: Promise<void> | null = null;
  private closePromise: Promise<void> | null = null;
  private dirReady = false;
  private realDir: string | null = null;
  private dirDev: bigint | null = null;
  private dirIno: bigint | null = null;
  private leaseRegistered = false;
  private quotaExhaustedUntil = 0;
  private disabledReason: string | null = null;
  private sizeInitialized = false;
  private currentBytes = 0;
  private closed = false;
  private claimReleased = false;
  private enqueuedCount = 0;
  private writtenCount = 0;
  private droppedCount = 0;
  private writeErrorCount = 0;
  private lastErrorLogAt = 0;

  constructor(options: BoundedJsonlActivitySinkOptions) {
    if (!options.dir || !String(options.dir).trim()) {
      throw new UnsafeActivityPathError('BoundedJsonlActivitySink requires a non-empty dir');
    }
    const resolvedDir = path.resolve(String(options.dir).trim());
    const safeFileName = validateSafeFileName(options.fileName ?? DEFAULT_FILE_NAME);
    this.maxQueueSize = normalizeBoundedInt(
      options.maxQueueSize,
      DEFAULT_MAX_QUEUE_SIZE,
      1,
      MAX_ALLOWED_QUEUE_SIZE,
    );
    this.maxFileBytes = normalizeBoundedInt(
      options.maxFileBytes,
      DEFAULT_MAX_FILE_BYTES,
      MIN_FILE_BYTES,
      MAX_ALLOWED_FILE_BYTES,
    );
    this.maxRotatedFiles = normalizeBoundedInt(
      options.maxRotatedFiles,
      DEFAULT_MAX_ROTATED_FILES,
      0,
      MAX_ALLOWED_ROTATED_FILES,
    );
    if (options.maxPerProcessFiles !== undefined) {
      this.maxPerProcessFiles = normalizeBoundedInt(
        options.maxPerProcessFiles,
        (this.maxRotatedFiles + 1) * DEFAULT_MAX_CONCURRENT_PROCESSES,
        1,
        MAX_ALLOWED_DIRECTORY_FILES,
      );
    }
    this.quotaRetryMs = normalizeBoundedInt(
      options.quotaRetryMs,
      DEFAULT_QUOTA_RETRY_MS,
      10,
      60_000,
    );
    this.staleEmptyLockMs = normalizeBoundedInt(
      options.staleEmptyLockMs,
      DEFAULT_STALE_EMPTY_LOCK_MS,
      10,
      60_000,
    );
    this.lockTimeoutMs = normalizeBoundedInt(
      options.lockTimeoutMs,
      DEFAULT_LOCK_TIMEOUT_MS,
      100,
      60_000,
    );

    const canonDir = canonicalizeDirectoryKey(resolvedDir);
    const makeClaimKey = (name: string) =>
      path.join(canonDir, process.platform === 'win32' ? name.toLowerCase() : name);
    const claimKeys = [makeClaimKey(safeFileName)];
    for (let i = 1; i <= this.maxRotatedFiles; i += 1) {
      claimKeys.push(makeClaimKey(path.basename(rotatedPathFor(safeFileName, i))));
    }
    for (const key of claimKeys) {
      if (activeFileClaims.has(key)) {
        throw new UnsafeActivityPathError(`Activity file or rotation slot is already owned by an active sink: ${safeFileName}`);
      }
    }
    for (const key of claimKeys) {
      activeFileClaims.add(key);
    }
    this.fileClaimKeys = claimKeys;
    this.ownClaimSet = new Set(claimKeys);
    this.dir = resolvedDir;
    this.fileName = safeFileName;
    this.filePath = path.join(this.dir, safeFileName);
    this.onError = options.onError;
  }

  getFilePath(): string {
    return this.filePath;
  }

  getStats(): BoundedJsonlActivitySinkStats {
    return {
      enqueued: this.enqueuedCount,
      written: this.writtenCount,
      dropped: this.droppedCount,
      writeErrors: this.writeErrorCount,
      queueSize: this.queue.length,
      closed: this.closed,
    };
  }

  emit(event: SessionActivityEventV1): void {
    try {
      if (this.closed || this.disabledReason || Date.now() < this.quotaExhaustedUntil) {
        this.droppedCount += 1;
        return;
      }
      const line = `${serializeSessionActivityEvent(event)}\n`;
      if (Buffer.byteLength(line, 'utf8') > this.maxFileBytes) {
        this.droppedCount += 1;
        return;
      }
      if (this.queue.length >= this.maxQueueSize) {
        this.queue.shift();
        this.droppedCount += 1;
      }
      this.queue.push(line);
      this.enqueuedCount += 1;
      this.ensureDrain();
    } catch (error) {
      this.reportError(error);
    }
  }

  async flush(): Promise<void> {
    while (this.drainPromise || this.queue.length > 0) {
      if (!this.drainPromise) {
        this.ensureDrain();
      }
      const current = this.drainPromise;
      if (current) {
        await current;
      } else {
        break;
      }
    }
  }

  close(): Promise<void> {
    if (this.closePromise) return this.closePromise;
    this.closed = true;
    let current!: Promise<void>;
    current = (async () => {
      try {
        await this.flush();
        if (this.leaseRegistered && this.realDir) {
          try {
            await this.releaseDirectoryLease(this.realDir);
          } catch (err) {
            this.writeErrorCount += 1;
            this.reportError(err);
          }
        }
      } finally {
        if (!this.claimReleased && !this.leaseRegistered) {
          this.claimReleased = true;
          for (const key of this.fileClaimKeys) {
            activeFileClaims.delete(key);
          }
        }
        if (this.closePromise === current) {
          this.closePromise = null;
        }
      }
    })();
    this.closePromise = current;
    return current;
  }

  private ensureDrain(): void {
    if (this.drainPromise || this.queue.length === 0) return;
    this.drainPromise = this.drainLoop()
      .catch(error => {
        this.reportError(error);
      })
      .finally(() => {
        this.drainPromise = null;
        if (this.queue.length > 0) {
          this.ensureDrain();
        }
      });
  }

  private async drainLoop(): Promise<void> {
    while (this.queue.length > 0) {
      const line = this.queue.shift();
      if (line === undefined) break;
      try {
        await this.writeLine(line);
        this.writtenCount += 1;
      } catch (error) {
        // Force fresh size/tail verification after any write failure so partial
        // writes cannot corrupt byte accounting or subsequent lines.
        this.sizeInitialized = false;
        this.writeErrorCount += 1;
        this.reportError(error);
        if (error instanceof ActivityQuotaExhaustedError && this.queue.length > 0) {
          this.droppedCount += this.queue.length;
          this.queue.length = 0;
          break;
        }
      }
    }
  }

  private async publishLockFileAtomically(
    lockPath: string,
    payload: string,
  ): Promise<'acquired' | 'exists'> {
    const tmpPath = `${lockPath}.${process.pid}.${randomUUID().slice(0, 8)}.tmp`;
    await fs.promises.writeFile(tmpPath, payload, { encoding: 'utf8', mode: 0o600 });
    try {
      await fs.promises.link(tmpPath, lockPath);
      return 'acquired';
    } catch (error: any) {
      if (error?.code === 'EEXIST') {
        return 'exists';
      }
      if (
        error?.code !== 'EXDEV'
        && error?.code !== 'ENOTSUP'
        && error?.code !== 'ENOSYS'
        && error?.code !== 'EPERM'
      ) {
        throw error;
      }
      // Fallback for filesystems that do not support hard links:
      // Verify opened handle identity matches the directory entry both during and
      // after writing the holder payload so a slow writer can never claim (or unlink)
      // a directory lock that was reclaimed and replaced while its write stalled.
      let fh: fs.promises.FileHandle | null = null;
      let openedSt: fs.BigIntStats | null = null;
      let cleanupIfSameInode = false;
      try {
        fh = await fs.promises.open(
          lockPath,
          fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_WRONLY,
          0o600,
        );
        cleanupIfSameInode = true;
        openedSt = await fh.stat({ bigint: true });
        await fh.writeFile(payload, 'utf8');
        await fh.close();
        fh = null;

        let pathSt: fs.BigIntStats;
        try {
          pathSt = await fs.promises.lstat(lockPath, { bigint: true });
        } catch (lstatErr: any) {
          if (lstatErr?.code === 'ENOENT') {
            cleanupIfSameInode = false;
            return 'exists';
          }
          throw lstatErr;
        }
        if (pathSt.isSymbolicLink() || pathSt.dev !== openedSt.dev || pathSt.ino !== openedSt.ino) {
          cleanupIfSameInode = false;
          return 'exists';
        }
        cleanupIfSameInode = false;
        return 'acquired';
      } catch (openErr: any) {
        if (openErr?.code === 'EEXIST') {
          return 'exists';
        }
        throw openErr;
      } finally {
        if (fh) {
          await fh.close().catch(() => undefined);
        }
        if (cleanupIfSameInode && openedSt) {
          try {
            const curSt = await fs.promises.lstat(lockPath, { bigint: true });
            if (!curSt.isSymbolicLink() && curSt.dev === openedSt.dev && curSt.ino === openedSt.ino) {
              await this.unlinkIfExists(lockPath).catch(() => undefined);
            }
          } catch {
            // Vanished already.
          }
        }
      }
    } finally {
      await this.unlinkIfExists(tmpPath).catch(() => undefined);
    }
  }

  private async inspectLockFile(
    targetLockPath: string,
  ): Promise<
    | { state: 'missing' }
    | { state: 'alive'; pid: number; lockId: string }
    | { state: 'pending_write' }
    | { state: 'stale'; lockId?: string; dev: bigint; ino: bigint }
  > {
    let st: fs.BigIntStats;
    try {
      st = await fs.promises.lstat(targetLockPath, { bigint: true });
    } catch (error: any) {
      if (error?.code === 'ENOENT') return { state: 'missing' };
      throw error;
    }
    if (st.isSymbolicLink() || !st.isFile()) {
      throw new UnsafeActivityPathError(`Unsafe non-regular directory lock: ${path.basename(targetLockPath)}`);
    }
    let raw = '';
    try {
      raw = await fs.promises.readFile(targetLockPath, 'utf8');
    } catch (error: any) {
      if (error?.code === 'ENOENT') return { state: 'missing' };
      throw error;
    }
    try {
      const parsed = JSON.parse(raw);
      const ownerPid = typeof parsed?.pid === 'number' ? parsed.pid : -1;
      const lockId = typeof parsed?.lockId === 'string' && parsed.lockId ? parsed.lockId : undefined;
      if (ownerPid > 0 && lockId) {
        if (isProcessAliveSafe(ownerPid)) {
          return { state: 'alive', pid: ownerPid, lockId };
        }
        return { state: 'stale', lockId, dev: st.dev, ino: st.ino };
      }
    } catch {
      // Unparseable / torn / empty lock handled below by mtime age check.
    }
    if (Date.now() - Number(st.mtimeMs) >= this.staleEmptyLockMs) {
      return { state: 'stale', dev: st.dev, ino: st.ino };
    }
    return { state: 'pending_write' };
  }

  private async releaseOwnedLock(targetLockPath: string, expectedLockId: string): Promise<void> {
    try {
      const raw = await fs.promises.readFile(targetLockPath, 'utf8');
      const parsed = JSON.parse(raw);
      if (parsed?.pid === process.pid && parsed?.lockId === expectedLockId) {
        await this.unlinkIfExists(targetLockPath);
      }
    } catch {
      // Lock vanished or is no longer owned by this lockId.
    }
  }

  private computeLockObservationKey(observed: { lockId?: string; dev: bigint; ino: bigint }): string {
    if (observed.lockId) {
      return `id_${createHash('sha256').update(observed.lockId).digest('hex').slice(0, 16)}`;
    }
    return `ino_${observed.dev.toString(16)}_${observed.ino.toString(16)}`;
  }

  private async cleanupStaleReclaimArtifacts(realDir: string): Promise<void> {
    let entries: string[];
    try {
      entries = await fs.promises.readdir(realDir);
    } catch {
      return;
    }
    for (const name of entries) {
      if (!name.startsWith('.activity.lock.claim.')) continue;
      const target = path.join(realDir, name);
      try {
        const info = await this.inspectLockFile(target);
        if (info.state === 'stale') {
          await this.unlinkIfExists(target).catch(() => undefined);
        }
      } catch {
        // Ignore foreign/transient lock probe errors during best-effort GC.
      }
    }
  }

  /**
   * Monotonic-generation stale lock reclamation:
   * - Never unlinks another process's active claim file in place.
   * - Uses `.activity.lock.claim.<obsKey>.<gen>` tied strictly to the observed
   *   dead lock's identity (`lockId` or `dev_ino`), advancing generation only when
   *   a previous generation's owner is confirmed dead/abandoned.
   * - Re-verifies `.activity.lock` still holds the exact observed dead lock
   *   before unlinking it, preventing delayed peers from deleting a newly
   *   acquired lock.
   */
  private async tryReclaimStaleLock(
    realDir: string,
    lockPath: string,
    observed: { lockId?: string; dev: bigint; ino: bigint },
    deadline: number,
  ): Promise<boolean> {
    const obsKey = this.computeLockObservationKey(observed);
    const reclaimId = randomUUID();
    const payload = JSON.stringify({ pid: process.pid, lockId: reclaimId, ts: Date.now() });

    let acquiredPath: string | null = null;
    const staleGenPaths: string[] = [];

    // Advance past any pre-existing dead claim generations so stale 0..7 files
    // left by crashed predecessors cannot wedge recovery permanently.
    let startGen = 0;
    try {
      const prefix = `.activity.lock.claim.${obsKey}.`;
      const existingClaims = (await fs.promises.readdir(realDir))
        .filter(name => name.startsWith(prefix))
        .map(name => ({ name, gen: Number.parseInt(name.slice(prefix.length), 10) }))
        .filter(item => Number.isSafeInteger(item.gen) && item.gen >= 0 && `${prefix}${item.gen}` === item.name)
        .sort((a, b) => a.gen - b.gen);

      if (existingClaims.length > 0) {
        const highest = existingClaims[existingClaims.length - 1];
        const highestPath = path.join(realDir, highest.name);
        const highestInfo = await this.inspectLockFile(highestPath);
        if (highestInfo.state === 'alive' || highestInfo.state === 'pending_write') {
          return false;
        }
        for (const item of existingClaims) {
          staleGenPaths.push(path.join(realDir, item.name));
        }
        startGen = highest.gen + 1;
      }
    } catch {
      // Fall back to gen 0 scan.
    }

    for (let offset = 0; offset < MAX_LOCK_RECLAIM_GENERATIONS; offset += 1) {
      if (Date.now() >= deadline) return false;
      const gen = startGen + offset;
      const claimPath = path.join(realDir, `.activity.lock.claim.${obsKey}.${gen}`);
      const status = await this.publishLockFileAtomically(claimPath, payload);
      if (status === 'acquired') {
        acquiredPath = claimPath;
        break;
      }
      const claimInfo = await this.inspectLockFile(claimPath);
      if (claimInfo.state === 'missing') {
        return false;
      }
      if (claimInfo.state === 'stale') {
        staleGenPaths.push(claimPath);
        continue;
      }
      return false;
    }

    if (!acquiredPath) return false;
    let reclaimed = false;
    try {
      const current = await this.inspectLockFile(lockPath);
      if (current.state === 'stale' && this.computeLockObservationKey(current) === obsKey) {
        const sameObservedLock = observed.lockId
          ? current.lockId === observed.lockId
          : (current.dev === observed.dev && current.ino === observed.ino);
        if (sameObservedLock) {
          await this.unlinkIfExists(lockPath);
          reclaimed = true;
        }
      }
      for (const deadGenPath of staleGenPaths) {
        // Re-verify still stale before cleanup so an active peer's claim is never unlinked.
        const deadInfo = await this.inspectLockFile(deadGenPath).catch(() => ({ state: 'missing' as const }));
        if (deadInfo.state === 'stale') {
          await this.unlinkIfExists(deadGenPath).catch(() => undefined);
        }
      }
      return reclaimed;
    } finally {
      await this.releaseOwnedLock(acquiredPath, reclaimId).catch(() => undefined);
    }
  }

  private async withDirectoryLock<T>(realDir: string, fn: () => Promise<T>): Promise<T> {
    const lockPath = path.join(realDir, '.activity.lock');
    const lockId = randomUUID();
    const deadline = Date.now() + this.lockTimeoutMs;

    while (true) {
      if (Date.now() >= deadline) {
        throw new UnsafeActivityPathError('Timed out acquiring activity directory coordination lock');
      }
      const payload = JSON.stringify({ pid: process.pid, lockId, ts: Date.now() });
      const status = await this.publishLockFileAtomically(lockPath, payload);
      if (status === 'acquired') {
        break;
      }

      let shouldSleep = true;
      const inspected = await this.inspectLockFile(lockPath);
      if (inspected.state === 'missing') {
        shouldSleep = false;
      } else if (inspected.state === 'stale') {
        const reclaimed = await this.tryReclaimStaleLock(realDir, lockPath, inspected, deadline);
        if (reclaimed) {
          shouldSleep = false;
        }
      }

      if (Date.now() >= deadline) {
        throw new UnsafeActivityPathError('Timed out acquiring activity directory coordination lock');
      }
      if (shouldSleep) {
        const remaining = Math.max(1, deadline - Date.now());
        await new Promise(resolve => setTimeout(resolve, Math.min(remaining, 15 + Math.floor(Math.random() * 20))));
      }
    }

    try {
      await this.cleanupStaleReclaimArtifacts(realDir).catch(() => undefined);
      return await fn();
    } finally {
      await this.releaseOwnedLock(lockPath, lockId);
    }
  }

  private async readLeases(realDir: string): Promise<DirectoryLeaseRegistry> {
    const leasePath = path.join(realDir, '.activity.leases.json');
    try {
      const lst = await this.assertSafeRegularFileIfExists(leasePath, realDir);
      if (!lst) return { active: {}, closed: {} };
      const raw = await fs.promises.readFile(leasePath, 'utf8');
      const parsed = JSON.parse(raw);
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        return { active: {}, closed: {} };
      }
      if (
        ('active' in parsed || 'closed' in parsed)
        && typeof parsed.active === 'object' && parsed.active && !Array.isArray(parsed.active)
      ) {
        return {
          active: parsed.active as Record<string, ActiveLeaseRecord>,
          closed: parsed.closed && typeof parsed.closed === 'object' && !Array.isArray(parsed.closed)
            ? (parsed.closed as Record<string, ClosedLeaseRecord>)
            : {},
        };
      }
      // Backward compatibility for flat legacy lease maps.
      return {
        active: parsed as Record<string, ActiveLeaseRecord>,
        closed: {},
      };
    } catch {
      return { active: {}, closed: {} };
    }
  }

  private async writeLeases(realDir: string, leases: DirectoryLeaseRegistry): Promise<void> {
    const leasePath = path.join(realDir, '.activity.leases.json');
    const tmpPath = path.join(realDir, `.activity.leases.${process.pid}.${randomUUID().slice(0, 8)}.tmp`);
    await fs.promises.writeFile(tmpPath, JSON.stringify(leases), { encoding: 'utf8', mode: 0o600 });
    await fs.promises.rename(tmpPath, leasePath);
  }

  private async releaseDirectoryLease(realDir: string): Promise<void> {
    await this.withDirectoryLock(realDir, async () => {
      const registry = await this.readLeases(realDir);
      const current = registry.active[this.fileName];
      const ownedByThisInstance = current && (
        current.instanceId ? current.instanceId === this.instanceId : current.pid === process.pid
      );
      if (ownedByThisInstance) {
        delete registry.active[this.fileName];
        registry.closed[this.fileName] = {
          instanceId: this.instanceId,
          pid: process.pid,
          closedAt: Date.now(),
        };
        const closedEntries = Object.entries(registry.closed);
        if (closedEntries.length > MAX_CLOSED_LEASE_RECORDS) {
          closedEntries.sort((a, b) => (a[1]?.closedAt ?? 0) - (b[1]?.closedAt ?? 0));
          registry.closed = Object.fromEntries(closedEntries.slice(-MAX_CLOSED_LEASE_RECORDS));
        }
        await this.writeLeases(realDir, registry);
      }
      this.leaseRegistered = false;
    });
  }

  private async repairFileTailIfNeeded(targetPath: string, realDir: string): Promise<number> {
    const pre = await this.assertSafeRegularFileIfExists(targetPath, realDir);
    if (!pre) return 0;
    const { fh, st } = await this.openSafeFileHandle(targetPath, realDir, fs.constants.O_RDWR);
    try {
      if (st.size === 0) return 0;
      const lastByte = Buffer.alloc(1);
      await fh.read(lastByte, 0, 1, st.size - 1);
      if (lastByte[0] === 0x0a) return st.size;

      let scanEnd = st.size;
      let foundNewlineOffset = -1;
      while (scanEnd > 0) {
        const chunkSize = Math.min(scanEnd, TAIL_REPAIR_WINDOW_BYTES);
        const chunkStart = scanEnd - chunkSize;
        const buf = Buffer.alloc(chunkSize);
        const { bytesRead } = await fh.read(buf, 0, chunkSize, chunkStart);
        const idx = buf.subarray(0, bytesRead).lastIndexOf(0x0a);
        if (idx >= 0) {
          foundNewlineOffset = chunkStart + idx + 1;
          break;
        }
        scanEnd = chunkStart;
      }
      const repairedSize = foundNewlineOffset >= 0 ? foundNewlineOffset : 0;
      await fh.truncate(repairedSize);
      return repairedSize;
    } finally {
      await fh.close();
    }
  }

  private async ensureSafeDirectory(): Promise<string> {
    if (this.disabledReason) {
      throw new UnsafeActivityPathError(`Activity sink permanently disabled: ${this.disabledReason}`);
    }
    if (this.quotaExhaustedUntil > Date.now()) {
      throw new ActivityQuotaExhaustedError('Activity directory quota cooldown active');
    }
    if (this.dirReady && this.realDir) {
      // Re-verify target dir identity and type; any drift permanently disables this sink.
      const st = await fs.promises.lstat(this.dir, { bigint: true });
      if (st.isSymbolicLink() || !st.isDirectory()) {
        this.disabledReason = 'DIR_TYPE_DRIFT';
        throw new UnsafeActivityPathError(`Activity directory is not a safe directory: ${this.dir}`);
      }
      if (
        this.dirDev !== null
        && this.dirIno !== null
        && (st.dev !== this.dirDev || st.ino !== this.dirIno)
      ) {
        this.disabledReason = 'DIR_IDENTITY_DRIFT';
        throw new UnsafeActivityPathError(`Activity directory identity changed: ${this.dir}`);
      }
      const currentReal = await fs.promises.realpath(this.dir);
      const sameReal = process.platform === 'win32'
        ? currentReal.toLowerCase() === this.realDir.toLowerCase()
        : currentReal === this.realDir;
      if (!sameReal) {
        this.disabledReason = 'DIR_REALPATH_DRIFT';
        throw new UnsafeActivityPathError(`Activity directory realpath changed: ${this.dir}`);
      }
      return this.realDir;
    }

    let existingStat: fs.BigIntStats | null = null;
    try {
      existingStat = await fs.promises.lstat(this.dir, { bigint: true });
    } catch (error: any) {
      if (error?.code !== 'ENOENT') throw error;
    }

    let createdDir = false;
    if (existingStat) {
      if (existingStat.isSymbolicLink() || !existingStat.isDirectory()) {
        this.disabledReason = 'UNSAFE_DIR';
        throw new UnsafeActivityPathError(`Activity directory is symlink or non-directory: ${this.dir}`);
      }
    } else {
      const parentDir = path.dirname(this.dir);
      if (parentDir && parentDir !== this.dir) {
        await fs.promises.mkdir(parentDir, { recursive: true, mode: 0o700 });
      }
      try {
        await fs.promises.mkdir(this.dir, { mode: 0o700 });
        createdDir = true;
      } catch (mkdirErr: any) {
        if (mkdirErr?.code !== 'EEXIST') throw mkdirErr;
        // Another process created the final directory between lstat and mkdir.
        createdDir = false;
      }
      existingStat = await fs.promises.lstat(this.dir, { bigint: true });
      if (existingStat.isSymbolicLink() || !existingStat.isDirectory()) {
        this.disabledReason = 'UNSAFE_DIR';
        throw new UnsafeActivityPathError(`Created activity directory is unsafe: ${this.dir}`);
      }
    }

    if (process.platform !== 'win32') {
      if (typeof process.getuid === 'function' && Number(existingStat.uid) !== process.getuid()) {
        this.disabledReason = 'UNSAFE_DIR_OWNER';
        throw new UnsafeActivityPathError(`Activity directory is not owned by current user: ${this.dir}`);
      }
      if (createdDir) {
        if ((Number(existingStat.mode) & 0o077) !== 0) {
          try {
            await fs.promises.chmod(this.dir, 0o700);
          } catch {
            this.disabledReason = 'UNSAFE_DIR_MODE';
            throw new UnsafeActivityPathError(`Unable to enforce private permissions on activity dir: ${this.dir}`);
          }
        }
      } else if ((Number(existingStat.mode) & 0o022) !== 0) {
        // Pre-existing directory: never rewrite permissions; reject group-write or world-write modes.
        this.disabledReason = 'UNSAFE_DIR_MODE';
        throw new UnsafeActivityPathError(
          `Pre-existing activity directory has unsafe write permissions (mode=${(Number(existingStat.mode) & 0o777).toString(8)}): ${this.dir}`,
        );
      }
    }

    const realDir = await fs.promises.realpath(this.dir);
    // Bind realDir strictly to the exact validated directory identity before any cleanup/write.
    const postDirStat = await fs.promises.lstat(this.dir, { bigint: true });
    if (
      postDirStat.isSymbolicLink()
      || !postDirStat.isDirectory()
      || postDirStat.dev !== existingStat.dev
      || postDirStat.ino !== existingStat.ino
    ) {
      this.disabledReason = 'DIR_IDENTITY_DRIFT';
      throw new UnsafeActivityPathError(`Activity directory identity changed before admission: ${this.dir}`);
    }
    const realDirStat = await fs.promises.lstat(realDir, { bigint: true });
    if (
      realDirStat.isSymbolicLink()
      || !realDirStat.isDirectory()
      || realDirStat.dev !== existingStat.dev
      || realDirStat.ino !== existingStat.ino
    ) {
      this.disabledReason = 'DIR_REALPATH_DRIFT';
      throw new UnsafeActivityPathError(`Resolved activity directory does not match checked directory identity: ${this.dir}`);
    }
    if (process.platform !== 'win32') {
      if (typeof process.getuid === 'function' && Number(realDirStat.uid) !== process.getuid()) {
        this.disabledReason = 'UNSAFE_DIR_OWNER';
        throw new UnsafeActivityPathError(`Resolved activity directory is not owned by current user: ${this.dir}`);
      }
      if ((Number(realDirStat.mode) & 0o022) !== 0) {
        this.disabledReason = 'UNSAFE_DIR_MODE';
        throw new UnsafeActivityPathError(`Resolved activity directory has unsafe write permissions: ${this.dir}`);
      }
    }

    await this.admitAndPruneDirectory(realDir);
    this.quotaExhaustedUntil = 0;
    this.realDir = realDir;
    this.dirDev = existingStat.dev;
    this.dirIno = existingStat.ino;
    this.dirReady = true;
    return realDir;
  }

  private async assertSafeRegularFileIfExists(targetPath: string, realDir: string): Promise<fs.BigIntStats | null> {
    let lst: fs.BigIntStats;
    try {
      lst = await fs.promises.lstat(targetPath, { bigint: true });
    } catch (error: any) {
      if (error?.code === 'ENOENT') return null;
      throw error;
    }
    if (lst.isSymbolicLink() || !lst.isFile()) {
      throw new UnsafeActivityPathError(`Unsafe non-regular or symlink activity file: ${path.basename(targetPath)}`);
    }
    if (lst.nlink > 1n) {
      throw new UnsafeActivityPathError(`Hard-linked activity file rejected: ${path.basename(targetPath)}`);
    }
    const realTarget = await fs.promises.realpath(targetPath);
    if (!isPathInsideDir(realDir, realTarget)) {
      throw new UnsafeActivityPathError(`Activity file escaped configured directory: ${path.basename(targetPath)}`);
    }
    return lst;
  }

  /**
   * Opens a file handle with platform link protection and verifies handle
   * identity (`dev`/`ino` match against pre-open lstat), regular-file type,
   * single hard-link (`nlink === 1`), directory containment, and POSIX owner /
   * `0600` permissions before any truncate, chmod, or append occurs.
   */
  private async openSafeFileHandle(
    targetPath: string,
    realDir: string,
    flags: number,
  ): Promise<{ fh: fs.promises.FileHandle; st: fs.Stats }> {
    const preStat = await this.assertSafeRegularFileIfExists(targetPath, realDir);
    const noFollow = process.platform !== 'win32' && typeof fs.constants.O_NOFOLLOW === 'number'
      ? fs.constants.O_NOFOLLOW
      : 0;
    const fh = await fs.promises.open(targetPath, flags | noFollow, 0o600);
    try {
      const bigSt = await fh.stat({ bigint: true });
      if (!bigSt.isFile()) {
        throw new UnsafeActivityPathError('Opened activity handle is not a regular file');
      }
      if (bigSt.nlink > 1n) {
        throw new UnsafeActivityPathError('Opened activity handle is hard-linked (nlink > 1)');
      }
      if (preStat && (bigSt.dev !== preStat.dev || bigSt.ino !== preStat.ino)) {
        throw new UnsafeActivityPathError('Activity file identity changed during open');
      }
      const postLstat = await fs.promises.lstat(targetPath, { bigint: true });
      if (postLstat.isSymbolicLink() || postLstat.dev !== bigSt.dev || postLstat.ino !== bigSt.ino) {
        throw new UnsafeActivityPathError('Opened activity handle does not match directory entry');
      }
      const realTarget = await fs.promises.realpath(targetPath);
      if (!isPathInsideDir(realDir, realTarget)) {
        throw new UnsafeActivityPathError('Opened activity file escaped configured directory');
      }
      if (process.platform !== 'win32') {
        if (typeof process.getuid === 'function' && Number(bigSt.uid) !== process.getuid()) {
          throw new UnsafeActivityPathError('Opened activity file is not owned by current user');
        }
        if ((Number(bigSt.mode) & 0o077) !== 0) {
          await fh.chmod(0o600);
        }
      }
      const st = await fh.stat();
      return { fh, st };
    } catch (error) {
      await fh.close().catch(() => undefined);
      throw error;
    }
  }

  private async openSafeActiveHandle(
    realDir: string,
    flags: number,
  ): Promise<{ fh: fs.promises.FileHandle; st: fs.Stats }> {
    return this.openSafeFileHandle(this.filePath, realDir, flags);
  }

  private async admitAndPruneDirectory(realDir: string): Promise<void> {
    const runCleanup = async (): Promise<void> => {
      let entries: string[];
      try {
        entries = await fs.promises.readdir(realDir);
      } catch {
        return;
      }

      // 1. Prune archives for our own fileName exceeding maxRotatedFiles or maxFileBytes,
      //    never unlinking a file currently owned by another active sink in this process.
      const canonDir = canonicalizeDirectoryKey(this.dir);
      for (const name of entries) {
        const index = rotatedIndexFromName(this.fileName, name);
        if (index === null) continue;
        const claimKey = path.join(canonDir, process.platform === 'win32' ? name.toLowerCase() : name);
        if (activeFileClaims.has(claimKey) && !this.ownClaimSet.has(claimKey)) {
          continue;
        }
        const candidate = path.join(realDir, name);
        try {
          const lst = await this.assertSafeRegularFileIfExists(candidate, realDir);
          if (lst && (index > this.maxRotatedFiles || Number(lst.size) > this.maxFileBytes)) {
            await this.unlinkIfExists(candidate);
          }
        } catch {
          // Leave unsafe foreign entry untouched rather than unlinking arbitrary targets.
        }
      }

      // 2. Cross-process directory quota reservation, closed-stream & dead-stream maintenance.
      if (this.maxPerProcessFiles !== undefined) {
        const registry = await this.readLeases(realDir);
        const liveActive: Record<string, ActiveLeaseRecord> = {};
        let otherReservedSlots = 0;
        const leasedLiveStreams = new Set<string>();
        for (const [streamName, info] of Object.entries(registry.active)) {
          if (streamName === this.fileName) continue;
          if (info && typeof info.pid === 'number' && isProcessAliveSafe(info.pid)) {
            const slots = Math.max(1, Math.floor(Number(info.reservedSlots) || 1));
            liveActive[streamName] = {
              ...(info.instanceId ? { instanceId: info.instanceId } : {}),
              pid: info.pid,
              reservedSlots: slots,
              updatedAt: info.updatedAt || Date.now(),
            };
            otherReservedSlots += slots;
            leasedLiveStreams.add(streamName);
          }
        }

        const closedStreams: Record<string, ClosedLeaseRecord> = { ...registry.closed };
        delete closedStreams[this.fileName];

        const reclaimableFiles: Array<{ path: string; baseStream: string; mtimeMs: number; size: number }> = [];
        const presentClosedStreams = new Set<string>();
        let unleasedLiveFiles = 0;

        for (const name of entries) {
          if (name === this.fileName || rotatedIndexFromName(this.fileName, name) !== null) continue;
          const envMatch = /^activity\.pid-(\d+)-[A-Za-z0-9_-]+(?:\.\d+)?\.jsonl$/.exec(name);
          const baseMatch = /^(.+?)(?:\.\d+)?\.jsonl$/.exec(name);
          const baseStream = baseMatch ? `${baseMatch[1]}.jsonl` : name;
          const isExplicitClosed = Object.prototype.hasOwnProperty.call(closedStreams, baseStream);
          if (!envMatch && !isExplicitClosed) continue;

          const ownerPid = envMatch ? Number.parseInt(envMatch[1], 10) : (closedStreams[baseStream]?.pid ?? -1);
          const candidate = path.join(realDir, name);
          try {
            const lst = await this.assertSafeRegularFileIfExists(candidate, realDir);
            if (!lst) continue;

            if (leasedLiveStreams.has(baseStream)) {
              // Actively leased stream: never count twice or prune.
              continue;
            }

            if (isExplicitClosed || ownerPid <= 0 || !isProcessAliveSafe(ownerPid)) {
              // Closed stream (even if host process remains alive) or dead process stream:
              // eligible for archival pruning so it never blocks new active processes.
              if (Number(lst.size) > this.maxFileBytes) {
                await this.unlinkIfExists(candidate).catch(() => undefined);
              } else {
                reclaimableFiles.push({
                  path: candidate,
                  baseStream,
                  mtimeMs: Number(lst.mtimeMs),
                  size: Number(lst.size),
                });
                if (isExplicitClosed) presentClosedStreams.add(baseStream);
              }
            } else {
              unleasedLiveFiles += 1;
            }
          } catch {
            // Skip unsafe entries.
          }
        }

        const myBudget = this.maxRotatedFiles + 1;
        const otherLiveTotal = otherReservedSlots + unleasedLiveFiles;
        const allowedHistorical = Math.max(0, this.maxPerProcessFiles - myBudget - otherLiveTotal);
        if (reclaimableFiles.length > allowedHistorical) {
          reclaimableFiles.sort((a, b) => a.mtimeMs - b.mtimeMs);
          const toDelete = reclaimableFiles.slice(0, reclaimableFiles.length - allowedHistorical);
          for (const item of toDelete) {
            await this.unlinkIfExists(item.path).catch(() => undefined);
          }
          reclaimableFiles.splice(0, toDelete.length);
        }

        presentClosedStreams.clear();
        for (const kept of reclaimableFiles) {
          await this.repairFileTailIfNeeded(kept.path, realDir).catch(() => undefined);
          if (Object.prototype.hasOwnProperty.call(closedStreams, kept.baseStream)) {
            presentClosedStreams.add(kept.baseStream);
          }
        }

        const nextClosed: Record<string, ClosedLeaseRecord> = {};
        for (const streamName of presentClosedStreams) {
          nextClosed[streamName] = closedStreams[streamName];
        }

        if (otherLiveTotal + myBudget > this.maxPerProcessFiles) {
          await this.writeLeases(realDir, { active: liveActive, closed: nextClosed }).catch(() => undefined);
          this.quotaExhaustedUntil = Date.now() + this.quotaRetryMs;
          throw new ActivityQuotaExhaustedError('Activity directory quota exhausted by active processes');
        }

        liveActive[this.fileName] = {
          instanceId: this.instanceId,
          pid: process.pid,
          reservedSlots: myBudget,
          updatedAt: Date.now(),
        };
        await this.writeLeases(realDir, { active: liveActive, closed: nextClosed });
        this.leaseRegistered = true;
      }
    };

    if (this.maxPerProcessFiles !== undefined) {
      await this.withDirectoryLock(realDir, runCleanup);
    } else {
      await runCleanup();
    }
  }

  private async initializeAndRepairActiveFile(realDir: string): Promise<void> {
    const existing = await this.assertSafeRegularFileIfExists(this.filePath, realDir);
    if (!existing) {
      this.currentBytes = 0;
      this.sizeInitialized = true;
      return;
    }

    let effectiveSize = await this.repairFileTailIfNeeded(this.filePath, realDir);
    if (effectiveSize > this.maxFileBytes) {
      const { fh } = await this.openSafeActiveHandle(realDir, fs.constants.O_RDWR);
      try {
        await fh.truncate(0);
        effectiveSize = 0;
      } finally {
        await fh.close();
      }
    }
    this.currentBytes = effectiveSize;
    this.sizeInitialized = true;
  }

  private async writeLine(line: string): Promise<void> {
    const realDir = await this.ensureSafeDirectory();
    if (!this.sizeInitialized) {
      await this.initializeAndRepairActiveFile(realDir);
    }

    const lineBuf = Buffer.from(line, 'utf8');
    if (lineBuf.length > this.maxFileBytes) {
      this.droppedCount += 1;
      return;
    }

    if (this.currentBytes > 0 && this.currentBytes + lineBuf.length > this.maxFileBytes) {
      await this.rotate(realDir);
    }

    const appendFlags = fs.constants.O_WRONLY | fs.constants.O_APPEND | fs.constants.O_CREAT;
    let opened = await this.openSafeActiveHandle(realDir, appendFlags);
    try {
      // Authoritative disk size check on the opened descriptor before writing.
      if (opened.st.size > 0 && opened.st.size + lineBuf.length > this.maxFileBytes) {
        await opened.fh.close();
        await this.rotate(realDir);
        opened = await this.openSafeActiveHandle(realDir, appendFlags);
      }

      let offset = 0;
      while (offset < lineBuf.length) {
        const { bytesWritten } = await opened.fh.write(lineBuf, offset, lineBuf.length - offset);
        if (bytesWritten <= 0) {
          throw new Error('Zero bytes written to activity file');
        }
        offset += bytesWritten;
      }
      this.currentBytes = opened.st.size + lineBuf.length;
    } finally {
      await opened.fh.close().catch(() => undefined);
    }
  }

  private async rotate(realDir: string): Promise<void> {
    if (this.maxRotatedFiles === 0) {
      const active = await this.assertSafeRegularFileIfExists(this.filePath, realDir);
      if (active) {
        await this.unlinkIfExists(this.filePath);
      }
      this.currentBytes = 0;
      return;
    }

    const oldestPath = rotatedPathFor(this.filePath, this.maxRotatedFiles);
    if (await this.assertSafeRegularFileIfExists(oldestPath, realDir)) {
      await this.unlinkIfExists(oldestPath);
    }

    for (let i = this.maxRotatedFiles - 1; i >= 1; i -= 1) {
      const src = rotatedPathFor(this.filePath, i);
      const dst = rotatedPathFor(this.filePath, i + 1);
      await this.assertSafeRegularFileIfExists(dst, realDir);
      if (await this.assertSafeRegularFileIfExists(src, realDir)) {
        await this.renameIfExists(src, dst);
      }
    }

    const firstArchive = rotatedPathFor(this.filePath, 1);
    await this.assertSafeRegularFileIfExists(firstArchive, realDir);
    if (await this.assertSafeRegularFileIfExists(this.filePath, realDir)) {
      await this.renameIfExists(this.filePath, firstArchive);
    }
    this.currentBytes = 0;
  }

  private async unlinkIfExists(target: string): Promise<void> {
    try {
      await fs.promises.unlink(target);
    } catch (error: any) {
      if (error?.code !== 'ENOENT') throw error;
    }
  }

  private async renameIfExists(from: string, to: string): Promise<void> {
    try {
      await fs.promises.rename(from, to);
    } catch (error: any) {
      if (error?.code !== 'ENOENT') throw error;
    }
  }

  private reportError(error: unknown): void {
    try {
      if (this.onError) {
        const res = this.onError(error);
        swallowAsyncError(res);
        return;
      }
      const now = Date.now();
      if (now - this.lastErrorLogAt >= ERROR_LOG_THROTTLE_MS) {
        this.lastErrorLogAt = now;
        const category = error instanceof UnsafeActivityPathError
          ? error.code
          : (error as any)?.code || (error instanceof Error ? error.name : 'IO_ERROR');
        Logger.warning(`[SessionActivitySink] write failed (errors=${this.writeErrorCount}, code=${category})`);
      }
    } catch {
      // Best-effort observer: never throw into caller.
    }
  }
}

/**
 * Opt-in env resolver: returns undefined unless XIAOBA_ACTIVITY_JSONL_DIR is
 * explicitly set.
 *
 * - Auto-attaches via AgentTurnController only on surfaces wired with graceful
 *   shutdown draining (`cli` and `catscompany`); explicit `services.activitySink`
 *   injection remains available to any surface.
 * - Deduplicates ownership by canonical real physical directory path (including
 *   symlink aliases and case-insensitive Windows paths).
 * - Uses a per-process file name (`activity.pid-<pid>-<shortId>.jsonl`) so
 *   concurrent CLI processes targeting the same directory never corrupt each
 *   other's byte counters or rotations.
 * - Fails closed (returns undefined) while a previous shared sink for the same
 *   directory is still draining during closeSharedEnvActivitySinks().
 */
export function resolveEnvActivitySink(
  env: NodeJS.ProcessEnv = process.env,
): SessionActivitySink | undefined {
  const rawDir = String(env.XIAOBA_ACTIVITY_JSONL_DIR || '').trim();
  if (!rawDir) return undefined;

  const resolvedDir = path.resolve(rawDir);
  const canonicalKey = canonicalizeDirectoryKey(resolvedDir);
  const existing = sharedEnvSinks.get(canonicalKey);
  if (existing) {
    if (existing.closingPromise || existing.sink.getStats().closed) {
      return undefined;
    }
    return existing.sink;
  }

  const maxQueueSize = parseOptionalPositiveInt(env.XIAOBA_ACTIVITY_MAX_QUEUE_SIZE);
  const maxFileBytes = parseOptionalPositiveInt(env.XIAOBA_ACTIVITY_MAX_FILE_BYTES);
  const maxRotatedFiles = parseOptionalNonNegativeInt(env.XIAOBA_ACTIVITY_MAX_ROTATED_FILES);

  const shortToken = randomUUID().slice(0, 8);
  const perProcessFileName = `activity.pid-${process.pid}-${shortToken}.jsonl`;
  const effectiveRotatedFiles = Math.min(MAX_ALLOWED_ROTATED_FILES, maxRotatedFiles ?? DEFAULT_MAX_ROTATED_FILES);

  const sink = new BoundedJsonlActivitySink({
    dir: resolvedDir,
    fileName: perProcessFileName,
    maxQueueSize,
    maxFileBytes,
    maxRotatedFiles,
    maxPerProcessFiles: Math.min(
      MAX_ALLOWED_DIRECTORY_FILES,
      (effectiveRotatedFiles + 1) * DEFAULT_MAX_CONCURRENT_PROCESSES,
    ),
  });
  sharedEnvSinks.set(canonicalKey, { sink });
  return sink;
}

export async function flushSharedEnvActivitySinks(): Promise<void> {
  const entries = [...sharedEnvSinks.values()];
  await Promise.allSettled(entries.map(entry => entry.sink.flush()));
}

/**
 * Drains and closes all shared env sinks while keeping each canonical key
 * occupied until its drain finishes, preventing concurrent re-open races.
 */
export async function closeSharedEnvActivitySinks(): Promise<void> {
  const entries = [...sharedEnvSinks.entries()];
  const promises: Promise<void>[] = [];
  for (const [key, entry] of entries) {
    if (!entry.closingPromise) {
      entry.closingPromise = entry.sink
        .close()
        .catch(() => undefined)
        .finally(() => {
          if (sharedEnvSinks.get(key) === entry) {
            sharedEnvSinks.delete(key);
          }
        });
    }
    promises.push(entry.closingPromise);
  }
  await Promise.allSettled(promises);
}

/**
 * Bounded shutdown helper for CLI exit paths so slow/broken filesystems never
 * block process exit indefinitely.
 */
export async function closeSharedEnvActivitySinksWithTimeout(timeoutMs = 2000): Promise<void> {
  if (sharedEnvSinks.size === 0) return;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      closeSharedEnvActivitySinks(),
      new Promise<void>(resolve => {
        timer = setTimeout(resolve, Math.max(50, timeoutMs));
        timer.unref?.();
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

function parseOptionalPositiveInt(raw?: string): number | undefined {
  if (!raw) return undefined;
  const parsed = Number.parseInt(raw.trim(), 10);
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : undefined;
}

function parseOptionalNonNegativeInt(raw?: string): number | undefined {
  if (!raw) return undefined;
  const parsed = Number.parseInt(raw.trim(), 10);
  return Number.isSafeInteger(parsed) && parsed >= 0 ? parsed : undefined;
}

export function getOrCreateActivityRecorder(
  sink: SessionActivitySink,
): SessionActivityRecorder {
  let recorder = sinkRecorders.get(sink);
  if (!recorder) {
    recorder = new SessionActivityRecorder(sink);
    sinkRecorders.set(sink, recorder);
  }
  return recorder;
}

/**
 * Coordinates strictly monotonic sequencing, runtime-owned tool call IDs, and
 * frozen collision-free attribution metadata for a single SessionActivitySink.
 */
export class SessionActivityRecorder {
  private readonly streamInstanceId: string;
  private eventSeq = 0;

  constructor(
    private readonly sink: SessionActivitySink,
    streamInstanceId: string = randomUUID(),
  ) {
    this.streamInstanceId = sanitizeBoundedToken(streamInstanceId, 64) ?? randomUUID();
  }

  getStreamInstanceId(): string {
    return this.streamInstanceId;
  }

  beginTurn(params: BeginTurnActivityParams): TurnActivityHandle {
    const frozenSessionKeyId = hashActivityKey(params.sessionKey || 'unknown');
    const frozenTurnId = sanitizeBoundedToken(params.turnId, 64) ?? 'unknown';
    const frozenSource = normalizeActivitySource(params.runtimeObservationSource);
    const frozenScopeId = params.scopeId ? hashActivityKey(params.scopeId) : undefined;

    const openTools = new Map<string, { toolName: string; startedAt: number }>();
    let turnCallSeq = 0;
    let finished = false;

    const emitSafe = (
      fields: Omit<
        SessionActivityEventV1,
        'schema' | 'stream_instance_id' | 'event_seq' | 'session_key_id' | 'turn_id' | 'scope_id' | 'ts'
      >,
    ): void => {
      try {
        const event = sanitizeSessionActivityEvent({
          schema: SESSION_ACTIVITY_SCHEMA,
          stream_instance_id: this.streamInstanceId,
          event_seq: ++this.eventSeq,
          session_key_id: frozenSessionKeyId,
          turn_id: frozenTurnId,
          ...(frozenScopeId ? { scope_id: frozenScopeId } : {}),
          ...fields,
          ts: new Date().toISOString(),
        });
        const maybePromise = this.sink.emit(event);
        swallowAsyncError(maybePromise);
      } catch {
        // Best-effort observer: never affect turn control flow.
      }
    };

    emitSafe({
      kind: 'turn_start',
      source: frozenSource,
    });

    const observer: TurnActivityObserver = {
      onToolStart: (toolName: string): string => {
        if (finished) return '';
        const callId = `call_${++turnCallSeq}`;
        const safeName = sanitizeActivityToolName(toolName) ?? UNKNOWN_ACTIVITY_TOOL_NAME;
        openTools.set(callId, { toolName: safeName, startedAt: Date.now() });
        emitSafe({
          kind: 'tool_start',
          source: frozenSource,
          tool_use_id: callId,
          tool_name: safeName,
          tool_category: classifyActivityToolCategory(safeName),
        });
        return callId;
      },
      onToolEnd: (
        activityCallId: string,
        toolName: string,
        outcome: SessionActivityToolOutcome,
        durationMs: number,
        errorCode?: string,
      ) => {
        if (!activityCallId) return;
        const tracked = openTools.get(activityCallId);
        if (!tracked) return;
        openTools.delete(activityCallId);
        const safeName = sanitizeActivityToolName(toolName) ?? tracked.toolName;
        const safeErrorCode = outcome === 'ok' ? undefined : sanitizeActivityErrorCode(errorCode);
        emitSafe({
          kind: 'tool_end',
          source: frozenSource,
          tool_use_id: activityCallId,
          tool_name: safeName,
          tool_category: classifyActivityToolCategory(safeName),
          tool_outcome: outcome,
          ...(safeErrorCode ? { error_code: safeErrorCode } : {}),
          duration_ms: sanitizeDurationMs(durationMs),
        });
      },
    };

    return {
      observer,
      finishTurn: (outcome: SessionActivityTurnOutcome, durationMs: number) => {
        if (finished) return;
        finished = true;
        const fallbackToolOutcome: SessionActivityToolOutcome =
          outcome === 'cancelled' ? 'aborted' : 'error';
        for (const [toolUseId, info] of openTools.entries()) {
          emitSafe({
            kind: 'tool_end',
            source: frozenSource,
            tool_use_id: toolUseId,
            tool_name: info.toolName,
            tool_category: classifyActivityToolCategory(info.toolName),
            tool_outcome: fallbackToolOutcome,
            duration_ms: Math.max(0, Date.now() - info.startedAt),
          });
        }
        openTools.clear();
        emitSafe({
          kind: 'turn_end',
          source: frozenSource,
          turn_outcome: outcome,
          duration_ms: sanitizeDurationMs(durationMs),
        });
      },
    };
  }
}
