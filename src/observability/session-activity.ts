import * as fs from 'fs';
import * as path from 'path';
import { randomUUID } from 'crypto';
import { Logger } from '../utils/logger';

export const SESSION_ACTIVITY_SCHEMA = 'xiaoba.session_activity.v1';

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
  | 'service_run_receipt'
  | 'compute_task_receipt'
  | 'credit_resume_first_input'
  | 'branch_wakeup'
  | 'other';

/**
 * Strictly metadata-only activity record for main-turn observability.
 *
 * Intentionally excludes user prompts, assistant text, tool arguments, tool
 * stdout/stderr, and free-form error messages so sensitive payloads cannot
 * cross the observability boundary.
 */
export interface SessionActivityEventV1 {
  schema: typeof SESSION_ACTIVITY_SCHEMA;
  stream_instance_id: string;
  event_seq: number;
  session_key: string;
  turn_id: string;
  scope_id?: string;
  kind: SessionActivityKind;
  source?: SessionActivitySource;
  tool_use_id?: string;
  tool_name?: string;
  tool_category?: SessionActivityToolCategory;
  tool_outcome?: SessionActivityToolOutcome;
  error_code?: string;
  turn_outcome?: SessionActivityTurnOutcome;
  duration_ms?: number;
  ts: string;
}

export interface SessionActivitySink {
  emit(event: SessionActivityEventV1): void;
  flush?(): Promise<void>;
  close?(): Promise<void>;
}

/**
 * Per-turn observer passed explicitly into the main ConversationRunner.
 * Autonomous branches and sub-agents do not receive this observer.
 */
export interface TurnActivityObserver {
  onToolStart(toolUseId: string, toolName: string): void;
  onToolEnd(
    toolUseId: string,
    toolName: string,
    outcome: SessionActivityToolOutcome,
    durationMs: number,
    errorCode?: string,
  ): void;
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
  onError?: (error: unknown) => void;
}

export interface BoundedJsonlActivitySinkStats {
  enqueued: number;
  written: number;
  dropped: number;
  writeErrors: number;
  queueSize: number;
  closed: boolean;
}

const DEFAULT_FILE_NAME = 'activity.jsonl';
const DEFAULT_MAX_QUEUE_SIZE = 256;
const DEFAULT_MAX_FILE_BYTES = 2 * 1024 * 1024;
const DEFAULT_MAX_ROTATED_FILES = 4;
const MAX_IDENTIFIER_LEN = 128;
const MAX_ERROR_CODE_LEN = 64;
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
  'service_run_receipt',
  'compute_task_receipt',
  'credit_resume_first_input',
  'branch_wakeup',
  'other',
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

const sharedEnvSinks = new Map<string, BoundedJsonlActivitySink>();
const sinkRecorders = new WeakMap<SessionActivitySink, SessionActivityRecorder>();

export function normalizeActivitySource(runtimeObservationSource?: string): SessionActivitySource {
  if (!runtimeObservationSource) return 'user';
  const normalized = String(runtimeObservationSource).trim().toLowerCase();
  if (!normalized) return 'user';
  if (KNOWN_SOURCES.has(normalized as SessionActivitySource)) {
    return normalized as SessionActivitySource;
  }
  return 'other';
}

export function classifyActivityToolCategory(toolName: string): SessionActivityToolCategory {
  const normalized = String(toolName || '').trim().toLowerCase();
  if (!normalized) return 'other';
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

function sanitizeIdentifier(value: unknown, maxLen = MAX_IDENTIFIER_LEN): string | undefined {
  if (typeof value !== 'string') return undefined;
  const cleaned = value.trim().replace(/[^A-Za-z0-9_.:/@-]/g, '_');
  if (!cleaned) return undefined;
  return cleaned.length <= maxLen ? cleaned : cleaned.slice(0, maxLen);
}

export function sanitizeActivityErrorCode(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const cleaned = value.trim().toUpperCase();
  if (!cleaned || cleaned.length > MAX_ERROR_CODE_LEN) return undefined;
  if (!/^[A-Z0-9_]+$/.test(cleaned)) return undefined;
  return cleaned;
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
 * on caller objects can never leak into serialized output.
 */
export function sanitizeSessionActivityEvent(
  event: SessionActivityEventV1,
): SessionActivityEventV1 {
  const kind: SessionActivityKind = ALLOWED_KINDS.has(event.kind) ? event.kind : 'turn_end';
  const out: SessionActivityEventV1 = {
    schema: SESSION_ACTIVITY_SCHEMA,
    stream_instance_id: sanitizeIdentifier(event.stream_instance_id) ?? 'unknown',
    event_seq:
      typeof event.event_seq === 'number' && Number.isInteger(event.event_seq) && event.event_seq > 0
        ? event.event_seq
        : 1,
    session_key: sanitizeIdentifier(event.session_key) ?? 'unknown',
    turn_id: sanitizeIdentifier(event.turn_id) ?? 'unknown',
    kind,
    ts: sanitizeTimestamp(event.ts),
  };

  const scopeId = sanitizeIdentifier(event.scope_id);
  if (scopeId) out.scope_id = scopeId;

  if (event.source && KNOWN_SOURCES.has(event.source)) {
    out.source = event.source;
  }

  const toolUseId = sanitizeIdentifier(event.tool_use_id);
  if (toolUseId) out.tool_use_id = toolUseId;

  const toolName = sanitizeIdentifier(event.tool_name);
  if (toolName) out.tool_name = toolName;

  if (event.tool_category && ALLOWED_TOOL_CATEGORIES.has(event.tool_category)) {
    out.tool_category = event.tool_category;
  }

  if (event.tool_outcome && ALLOWED_TOOL_OUTCOMES.has(event.tool_outcome)) {
    out.tool_outcome = event.tool_outcome;
  }

  const errorCode = sanitizeActivityErrorCode(event.error_code);
  if (errorCode) out.error_code = errorCode;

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
  if (!trimmed || trimmed.includes('/') || trimmed.includes('\\') || trimmed.includes('..')) {
    throw new Error(`Invalid activity sink fileName: ${fileName}`);
  }
  return trimmed;
}

function rotatedPathFor(baseFilePath: string, index: number): string {
  const ext = path.extname(baseFilePath);
  const stem = ext ? baseFilePath.slice(0, -ext.length) : baseFilePath;
  return `${stem}.${index}${ext}`;
}

/**
 * Bounded, rotating, single-writer local JSONL sink.
 *
 * - Never throws synchronously from emit().
 * - Never leaks unhandled rejections.
 * - Bounds both in-memory queue length and on-disk total rotated bytes.
 */
export class BoundedJsonlActivitySink implements SessionActivitySink {
  private readonly dir: string;
  private readonly filePath: string;
  private readonly maxQueueSize: number;
  private readonly maxFileBytes: number;
  private readonly maxRotatedFiles: number;
  private readonly onError?: (error: unknown) => void;

  private readonly queue: string[] = [];
  private drainPromise: Promise<void> | null = null;
  private dirReady = false;
  private sizeInitialized = false;
  private currentBytes = 0;
  private closed = false;
  private enqueuedCount = 0;
  private writtenCount = 0;
  private droppedCount = 0;
  private writeErrorCount = 0;
  private lastErrorLogAt = 0;

  constructor(options: BoundedJsonlActivitySinkOptions) {
    const resolvedDir = path.resolve(String(options.dir || '').trim());
    if (!options.dir || !String(options.dir).trim()) {
      throw new Error('BoundedJsonlActivitySink requires a non-empty dir');
    }
    const safeFileName = validateSafeFileName(options.fileName ?? DEFAULT_FILE_NAME);
    this.dir = resolvedDir;
    this.filePath = path.join(this.dir, safeFileName);
    this.maxQueueSize = Math.max(1, Math.floor(options.maxQueueSize ?? DEFAULT_MAX_QUEUE_SIZE));
    this.maxFileBytes = Math.max(512, Math.floor(options.maxFileBytes ?? DEFAULT_MAX_FILE_BYTES));
    this.maxRotatedFiles = Math.min(20, Math.max(0, Math.floor(options.maxRotatedFiles ?? DEFAULT_MAX_ROTATED_FILES)));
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
      if (this.closed) {
        this.droppedCount += 1;
        return;
      }
      const line = `${serializeSessionActivityEvent(event)}\n`;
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

  async close(): Promise<void> {
    this.closed = true;
    await this.flush();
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
        this.writeErrorCount += 1;
        this.reportError(error);
      }
    }
  }

  private async writeLine(line: string): Promise<void> {
    if (!this.dirReady) {
      await fs.promises.mkdir(this.dir, { recursive: true, mode: 0o700 });
      this.dirReady = true;
    }
    if (!this.sizeInitialized) {
      try {
        const stat = await fs.promises.stat(this.filePath);
        this.currentBytes = stat.size;
      } catch (error: any) {
        if (error?.code !== 'ENOENT') throw error;
        this.currentBytes = 0;
      }
      this.sizeInitialized = true;
    }

    const lineBytes = Buffer.byteLength(line, 'utf8');
    if (this.currentBytes > 0 && this.currentBytes + lineBytes > this.maxFileBytes) {
      await this.rotate();
    }

    await fs.promises.appendFile(this.filePath, line, { encoding: 'utf8', mode: 0o600 });
    this.currentBytes += lineBytes;
  }

  private async rotate(): Promise<void> {
    if (this.maxRotatedFiles === 0) {
      await this.unlinkIfExists(this.filePath);
      this.currentBytes = 0;
      return;
    }

    await this.unlinkIfExists(rotatedPathFor(this.filePath, this.maxRotatedFiles));
    for (let i = this.maxRotatedFiles - 1; i >= 1; i -= 1) {
      await this.renameIfExists(
        rotatedPathFor(this.filePath, i),
        rotatedPathFor(this.filePath, i + 1),
      );
    }
    await this.renameIfExists(this.filePath, rotatedPathFor(this.filePath, 1));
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
        this.onError(error);
        return;
      }
      const now = Date.now();
      if (now - this.lastErrorLogAt >= ERROR_LOG_THROTTLE_MS) {
        this.lastErrorLogAt = now;
        const msg = error instanceof Error ? error.message : String(error);
        Logger.warning(`[SessionActivitySink] write failed (errors=${this.writeErrorCount}): ${msg}`);
      }
    } catch {
      // Best-effort observer: never throw into caller.
    }
  }
}

/**
 * Opt-in env resolver: returns undefined unless XIAOBA_ACTIVITY_JSONL_DIR is
 * explicitly set. Multiple sessions in one process share one writer per path
 * so rotation stays strictly serialized.
 */
export function resolveEnvActivitySink(
  env: NodeJS.ProcessEnv = process.env,
): SessionActivitySink | undefined {
  const rawDir = String(env.XIAOBA_ACTIVITY_JSONL_DIR || '').trim();
  if (!rawDir) return undefined;

  const resolvedDir = path.resolve(rawDir);
  const existing = sharedEnvSinks.get(resolvedDir);
  if (existing && !existing.getStats().closed) {
    return existing;
  }

  const maxQueueSize = parseOptionalPositiveInt(env.XIAOBA_ACTIVITY_MAX_QUEUE_SIZE);
  const maxFileBytes = parseOptionalPositiveInt(env.XIAOBA_ACTIVITY_MAX_FILE_BYTES);
  const maxRotatedFiles = parseOptionalNonNegativeInt(env.XIAOBA_ACTIVITY_MAX_ROTATED_FILES);

  const sink = new BoundedJsonlActivitySink({
    dir: resolvedDir,
    maxQueueSize,
    maxFileBytes,
    maxRotatedFiles,
  });
  sharedEnvSinks.set(resolvedDir, sink);
  return sink;
}

export async function flushSharedEnvActivitySinks(): Promise<void> {
  const sinks = [...sharedEnvSinks.values()];
  await Promise.allSettled(sinks.map(sink => sink.flush()));
}

export async function closeSharedEnvActivitySinks(): Promise<void> {
  const sinks = [...sharedEnvSinks.values()];
  sharedEnvSinks.clear();
  await Promise.allSettled(sinks.map(sink => sink.close()));
}

function parseOptionalPositiveInt(raw?: string): number | undefined {
  if (!raw) return undefined;
  const parsed = Number.parseInt(raw.trim(), 10);
  return Number.isInteger(parsed) && parsed > 0 ? parsed : undefined;
}

function parseOptionalNonNegativeInt(raw?: string): number | undefined {
  if (!raw) return undefined;
  const parsed = Number.parseInt(raw.trim(), 10);
  return Number.isInteger(parsed) && parsed >= 0 ? parsed : undefined;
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
 * Coordinates strictly monotonic sequencing and frozen per-turn metadata for a
 * single SessionActivitySink.
 */
export class SessionActivityRecorder {
  private readonly streamInstanceId: string;
  private eventSeq = 0;

  constructor(
    private readonly sink: SessionActivitySink,
    streamInstanceId: string = randomUUID(),
  ) {
    this.streamInstanceId = streamInstanceId;
  }

  getStreamInstanceId(): string {
    return this.streamInstanceId;
  }

  beginTurn(params: BeginTurnActivityParams): TurnActivityHandle {
    // Freeze attribution metadata at turn admission so mid-turn rebinds or
    // mutations cannot split events across owners.
    const frozenSessionKey = sanitizeIdentifier(params.sessionKey) ?? 'unknown';
    const frozenTurnId = sanitizeIdentifier(params.turnId) ?? 'unknown';
    const frozenSource = normalizeActivitySource(params.runtimeObservationSource);
    const frozenScopeId = sanitizeIdentifier(params.scopeId);

    const openTools = new Map<string, { toolName: string; startedAt: number }>();
    let finished = false;

    const emitSafe = (fields: Omit<SessionActivityEventV1, 'schema' | 'stream_instance_id' | 'event_seq' | 'session_key' | 'turn_id' | 'scope_id' | 'ts'>): void => {
      try {
        const event: SessionActivityEventV1 = {
          schema: SESSION_ACTIVITY_SCHEMA,
          stream_instance_id: this.streamInstanceId,
          event_seq: ++this.eventSeq,
          session_key: frozenSessionKey,
          turn_id: frozenTurnId,
          ...(frozenScopeId ? { scope_id: frozenScopeId } : {}),
          ...fields,
          ts: new Date().toISOString(),
        };
        this.sink.emit(event);
      } catch {
        // Best-effort observer: never affect turn control flow.
      }
    };

    emitSafe({
      kind: 'turn_start',
      source: frozenSource,
    });

    const observer: TurnActivityObserver = {
      onToolStart: (toolUseId: string, toolName: string) => {
        if (finished) return;
        const safeUseId = sanitizeIdentifier(toolUseId) ?? `call_${this.eventSeq + 1}`;
        const safeName = sanitizeIdentifier(toolName) ?? 'unknown';
        openTools.set(safeUseId, { toolName: safeName, startedAt: Date.now() });
        emitSafe({
          kind: 'tool_start',
          source: frozenSource,
          tool_use_id: safeUseId,
          tool_name: safeName,
          tool_category: classifyActivityToolCategory(safeName),
        });
      },
      onToolEnd: (
        toolUseId: string,
        toolName: string,
        outcome: SessionActivityToolOutcome,
        durationMs: number,
        errorCode?: string,
      ) => {
        const safeUseId = sanitizeIdentifier(toolUseId) ?? '';
        const tracked = safeUseId ? openTools.get(safeUseId) : undefined;
        if (finished && !tracked) return;
        if (safeUseId) {
          if (!tracked) return;
          openTools.delete(safeUseId);
        }
        const safeName = sanitizeIdentifier(toolName) ?? tracked?.toolName ?? 'unknown';
        const safeErrorCode = outcome === 'ok' ? undefined : sanitizeActivityErrorCode(errorCode);
        emitSafe({
          kind: 'tool_end',
          source: frozenSource,
          ...(safeUseId ? { tool_use_id: safeUseId } : {}),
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
