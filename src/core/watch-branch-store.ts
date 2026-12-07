import * as fs from 'fs';
import * as path from 'path';
import * as crypto from 'crypto';
import { Logger } from '../utils/logger';
import { PathResolver } from '../utils/path-resolver';

export type WatchBranchStatus = 'active' | 'completed' | 'stopped' | 'expired' | 'failed';
export type WatchBranchUrgency = 'normal' | 'urgent';
export type WatchBranchBoardAttention = 'none' | 'info' | 'warning' | 'error';

export interface WatchBranchBoardStatus {
  phase?: string;
  headline: string;
  currentStep?: string;
  parentState?: string;
  attention?: WatchBranchBoardAttention;
  details?: string[];
  targetRef?: string;
  updatedAt: number;
}

export interface WatchBranchPendingNotification {
  eventId: string;
  urgency: WatchBranchUrgency;
  kind: 'notify' | 'expired' | 'failed';
  summary: string;
  prompt: string;
  observationSummary: string;
  targetStatus: WatchBranchStatus;
  createdAt: number;
  retryCount: number;
  nextRetryAt?: number;
}

export interface WatchBranchRecord {
  version: 1;
  configVersion: number;
  branchId: string;
  sessionKey: string;
  /** Initiator's server-canonical device authorization session key (actor-scoped in group chats); never mutated across actors. */
  deviceGrantSessionKey?: string;
  topic: string;
  workingDirectory: string;
  goal: string;
  wakeCondition: string;
  memo: string;
  lastStatusSummary: string;
  targetRef?: string;
  /** Optional explicit remote target device (canonical deviceId, or displayName when bound offline) pinned for session_device probes. */
  targetDeviceId?: string;
  /** Optional canonical ownerUserId paired with targetDeviceId when resolved at bind time. */
  targetDeviceOwnerId?: string;
  boardStatus?: WatchBranchBoardStatus;
  intervalMs: number;
  nextCheckAt: number;
  createdAt: number;
  updatedAt: number;
  expiresAt: number;
  maxChecks: number;
  checkCount: number;
  skippedCount: number;
  consecutiveFailures: number;
  maxConsecutiveFailures: number;
  watchPaths: string[];
  /** True when the branch explicitly requested probing an external system (bypasses local-disk-only skip while probes are configured). */
  externalPoll?: boolean;
  lastFingerprint?: string;
  wakeupBindingId: string;
  status: WatchBranchStatus;
  stopReason?: string;
  lastCheckAt?: number;
  lastError?: string;
  pendingNotification?: WatchBranchPendingNotification;
}

export interface WatchBranchStoreStateV1 {
  version: 1;
  branches: Record<string, WatchBranchRecord>;
}

export interface WatchBranchStoreOptions {
  filePath?: string;
  summaryFilePath?: string;
  maxActivePerSession?: number;
  maxActiveGlobal?: number;
  maxTerminalHistory?: number;
}

export interface WatchBranchLiveSummaryItem {
  branchId: string;
  sessionKeyHash: string;
  status: WatchBranchStatus;
  checkCount: number;
  maxChecks: number;
  lastCheckAt?: number;
  nextCheckAt?: number;
  expiresAt: number;
  hasPendingNotification: boolean;
  lastStatusSummary: string;
  targetRef?: string;
  boardStatus?: WatchBranchBoardStatus;
  updatedAt: number;
}

export interface WatchBranchLiveSummaryFilter {
  status?: string;
  targetRef?: string;
  limit?: number;
}

export interface WatchBranchLiveSummarySnapshot {
  schema: 'xiaoba.watch_branches.v1';
  updatedAt: string;
  activeCount: number;
  matchingActiveCount?: number;
  branches: WatchBranchLiveSummaryItem[];
}

export const DEFAULT_MAX_ACTIVE_WATCH_BRANCHES_PER_SESSION = 8;
export const DEFAULT_MAX_ACTIVE_WATCH_BRANCHES_GLOBAL = 32;
export const DEFAULT_MAX_TERMINAL_WATCH_BRANCH_HISTORY = 100;
export const MIN_WATCH_INTERVAL_MS = 15_000;
export const MAX_WATCH_INTERVAL_MS = 3_600_000;
export const DEFAULT_WATCH_INTERVAL_MS = 60_000;
export const DEFAULT_WATCH_DURATION_HOURS = 12;
export const MAX_WATCH_DURATION_HOURS = 72;
export const DEFAULT_WATCH_MAX_CHECKS = 120;
export const MAX_WATCH_CHECKS = 500;
export const DEFAULT_MAX_CONSECUTIVE_FAILURES = 5;
export const MAX_WATCH_PATHS = 10;

const MAX_GOAL_CHARS = 4000;
const MAX_WAKE_CONDITION_CHARS = 2000;
const MAX_MEMO_CHARS = 4000;
const MAX_STATUS_SUMMARY_CHARS = 500;
const MAX_ERROR_CHARS = 512;
const MAX_TARGET_REF_CHARS = 128;
const MAX_BOARD_HEADLINE_CHARS = 240;
const MAX_BOARD_LABEL_CHARS = 64;
const MAX_BOARD_DETAILS = 6;
const MAX_BOARD_DETAIL_CHARS = 200;

function createEmptyState(): WatchBranchStoreStateV1 {
  return {
    version: 1,
    branches: {},
  };
}

function cloneBoardStatus(status: WatchBranchBoardStatus): WatchBranchBoardStatus {
  return {
    ...status,
    ...(status.details ? { details: [...status.details] } : {}),
  };
}

function cloneRecord(record: WatchBranchRecord): WatchBranchRecord {
  return {
    ...record,
    watchPaths: [...record.watchPaths],
    ...(record.boardStatus ? { boardStatus: cloneBoardStatus(record.boardStatus) } : {}),
    ...(record.pendingNotification
      ? { pendingNotification: { ...record.pendingNotification } }
      : {}),
  };
}

function cloneState(state: WatchBranchStoreStateV1): WatchBranchStoreStateV1 {
  const branches: Record<string, WatchBranchRecord> = {};
  for (const [id, rec] of Object.entries(state.branches)) {
    branches[id] = cloneRecord(rec);
  }
  return { version: 1, branches };
}

function assertNotSymlink(targetPath: string, label: string): void {
  try {
    const stat = fs.lstatSync(targetPath);
    if (stat.isSymbolicLink()) {
      throw new Error(`Refusing symlink for ${label}: ${targetPath}`);
    }
  } catch (err: any) {
    if (err?.code === 'ENOENT') return;
    throw err;
  }
}

function ensurePrivateDir(dirPath: string): void {
  assertNotSymlink(dirPath, 'watch-branch directory');
  fs.mkdirSync(dirPath, { recursive: true, mode: 0o700 });
  assertNotSymlink(dirPath, 'watch-branch directory');
  try {
    fs.chmodSync(dirPath, 0o700);
  } catch {
    // Ignore on platforms that do not enforce POSIX mode bits (Windows).
  }
}

function atomicWriteJson(filePath: string, payload: unknown): void {
  const dir = path.dirname(filePath);
  ensurePrivateDir(dir);
  assertNotSymlink(filePath, 'watch-branch state file');
  const tmpPath = `${filePath}.${process.pid}.${Date.now()}.${crypto.randomBytes(4).toString('hex')}.tmp`;
  const text = `${JSON.stringify(payload, null, 2)}\n`;
  fs.writeFileSync(tmpPath, text, { encoding: 'utf-8', mode: 0o600 });
  try {
    fs.chmodSync(tmpPath, 0o600);
  } catch {
    // Ignore on Windows.
  }
  try {
    fs.renameSync(tmpPath, filePath);
  } catch (err: any) {
    // Windows rename fallback when destination exists and is temporarily locked.
    if (err?.code === 'EPERM' || err?.code === 'EEXIST') {
      try {
        fs.copyFileSync(tmpPath, filePath);
        fs.unlinkSync(tmpPath);
      } catch (copyErr) {
        try { fs.unlinkSync(tmpPath); } catch { /* best effort */ }
        throw copyErr;
      }
    } else {
      try { fs.unlinkSync(tmpPath); } catch { /* best effort */ }
      throw err;
    }
  }
  try {
    fs.chmodSync(filePath, 0o600);
  } catch {
    // Ignore on Windows.
  }
}

export function clampWatchIntervalMs(rawMs: number | undefined): number {
  if (typeof rawMs !== 'number' || !Number.isFinite(rawMs)) return DEFAULT_WATCH_INTERVAL_MS;
  return Math.max(MIN_WATCH_INTERVAL_MS, Math.min(MAX_WATCH_INTERVAL_MS, Math.floor(rawMs)));
}

export function clampWatchDurationMs(rawHours: number | undefined): number {
  const hours = typeof rawHours === 'number' && Number.isFinite(rawHours) && rawHours > 0
    ? Math.min(MAX_WATCH_DURATION_HOURS, Math.max(0.05, rawHours))
    : DEFAULT_WATCH_DURATION_HOURS;
  return Math.floor(hours * 3_600_000);
}

export function clampWatchMaxChecks(rawChecks: number | undefined): number {
  if (typeof rawChecks !== 'number' || !Number.isFinite(rawChecks) || rawChecks <= 0) {
    return DEFAULT_WATCH_MAX_CHECKS;
  }
  return Math.max(1, Math.min(MAX_WATCH_CHECKS, Math.floor(rawChecks)));
}

export function sanitizeBranchId(raw: string | undefined): string {
  const trimmed = String(raw || '').trim();
  if (!trimmed) {
    return `wb-${crypto.randomBytes(6).toString('hex')}`;
  }
  if (!/^[A-Za-z0-9._:-]{1,64}$/.test(trimmed)) {
    throw new Error('branch_id 仅允许 1-64 位字母、数字及 . _ : - 字符');
  }
  return trimmed;
}

export function normalizeBoundedText(value: unknown, maxLen: number): string {
  const text = String(value ?? '').trim();
  if (text.length <= maxLen) return text;
  return `${text.slice(0, Math.max(0, maxLen - 1))}…`;
}

export function hashSessionKeyForSummary(sessionKey: string): string {
  return `sha256:${crypto.createHash('sha256').update(sessionKey).digest('hex').slice(0, 16)}`;
}

export function normalizeTargetRef(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = normalizeBoundedText(value, MAX_TARGET_REF_CHARS);
  return trimmed || undefined;
}

export type ParsedTargetDeviceId =
  | { kind: 'omitted' }
  | { kind: 'clear' }
  | { kind: 'valid'; value: string }
  | { kind: 'invalid'; error: string };

export function parseExplicitTargetDeviceId(raw: unknown): ParsedTargetDeviceId {
  if (raw === undefined) return { kind: 'omitted' };
  if (typeof raw !== 'string') {
    return { kind: 'invalid', error: 'target_device_id 必须为字符串。' };
  }
  if (/[\u0000-\u001f\u007f]/.test(raw)) {
    return { kind: 'invalid', error: 'target_device_id 不可包含控制字符或换行符。' };
  }
  if (raw.length === 0) return { kind: 'clear' };
  const trimmed = raw.trim();
  if (!trimmed) {
    return { kind: 'invalid', error: 'target_device_id 不能仅包含空白字符；如需清除绑定请传空字符串 ""。' };
  }
  if (trimmed.length > MAX_TARGET_REF_CHARS) {
    return { kind: 'invalid', error: `target_device_id 长度不能超过 ${MAX_TARGET_REF_CHARS} 字符。` };
  }
  return { kind: 'valid', value: trimmed };
}

export function normalizeTargetDeviceId(value: unknown): string | undefined {
  const parsed = parseExplicitTargetDeviceId(value);
  return parsed.kind === 'valid' ? parsed.value : undefined;
}

export function normalizeWatchBranchBoardStatus(
  raw: unknown,
  fallbackUpdatedAt: number = Date.now(),
  fallbackHeadline?: string,
): WatchBranchBoardStatus | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const obj = raw as Record<string, unknown>;
  const headline = normalizeBoundedText(obj.headline ?? fallbackHeadline ?? '', MAX_BOARD_HEADLINE_CHARS);
  if (!headline) return undefined;
  const phase = typeof obj.phase === 'string' && obj.phase.trim()
    ? normalizeBoundedText(obj.phase, MAX_BOARD_LABEL_CHARS)
    : undefined;
  const currentStep = typeof (obj.currentStep ?? obj.current_step) === 'string'
    && String(obj.currentStep ?? obj.current_step).trim()
    ? normalizeBoundedText(obj.currentStep ?? obj.current_step, MAX_BOARD_LABEL_CHARS)
    : undefined;
  const parentState = typeof (obj.parentState ?? obj.parent_state) === 'string'
    && String(obj.parentState ?? obj.parent_state).trim()
    ? normalizeBoundedText(obj.parentState ?? obj.parent_state, MAX_BOARD_LABEL_CHARS)
    : undefined;
  const rawAttention = obj.attention;
  const attention: WatchBranchBoardAttention | undefined =
    rawAttention === 'none'
    || rawAttention === 'info'
    || rawAttention === 'warning'
    || rawAttention === 'error'
      ? rawAttention
      : undefined;
  const details = Array.isArray(obj.details)
    ? obj.details
      .map(item => normalizeBoundedText(item, MAX_BOARD_DETAIL_CHARS))
      .filter(Boolean)
      .slice(0, MAX_BOARD_DETAILS)
    : undefined;
  const targetRef = normalizeTargetRef(obj.targetRef ?? obj.target_ref);
  const updatedAt = typeof obj.updatedAt === 'number' && Number.isFinite(obj.updatedAt)
    ? obj.updatedAt
    : fallbackUpdatedAt;

  return {
    ...(phase ? { phase } : {}),
    headline,
    ...(currentStep ? { currentStep } : {}),
    ...(parentState ? { parentState } : {}),
    ...(attention ? { attention } : {}),
    ...(details && details.length > 0 ? { details } : {}),
    ...(targetRef ? { targetRef } : {}),
    updatedAt,
  };
}

function isValidStatus(value: unknown): value is WatchBranchStatus {
  return value === 'active'
    || value === 'completed'
    || value === 'stopped'
    || value === 'expired'
    || value === 'failed';
}

function normalizePendingNotification(raw: unknown): WatchBranchPendingNotification | undefined {
  if (!raw || typeof raw !== 'object') return undefined;
  const obj = raw as Record<string, unknown>;
  const eventId = String(obj.eventId || '').trim();
  const prompt = String(obj.prompt || '');
  const summary = String(obj.summary || '').trim();
  if (!eventId || !prompt) return undefined;
  const urgency: WatchBranchUrgency = obj.urgency === 'urgent' ? 'urgent' : 'normal';
  const kind = obj.kind === 'expired' || obj.kind === 'failed' ? obj.kind : 'notify';
  const targetStatus: WatchBranchStatus = isValidStatus(obj.targetStatus) ? obj.targetStatus : 'active';
  return {
    eventId,
    urgency,
    kind,
    summary: normalizeBoundedText(summary, MAX_STATUS_SUMMARY_CHARS),
    prompt,
    observationSummary: normalizeBoundedText(obj.observationSummary ?? summary, MAX_STATUS_SUMMARY_CHARS),
    targetStatus,
    createdAt: typeof obj.createdAt === 'number' && Number.isFinite(obj.createdAt) ? obj.createdAt : Date.now(),
    retryCount: typeof obj.retryCount === 'number' && Number.isFinite(obj.retryCount) && obj.retryCount >= 0
      ? Math.floor(obj.retryCount)
      : 0,
    ...(typeof obj.nextRetryAt === 'number' && Number.isFinite(obj.nextRetryAt) ? { nextRetryAt: obj.nextRetryAt } : {}),
  };
}

function normalizePersistedRecord(raw: unknown): WatchBranchRecord | null {
  if (!raw || typeof raw !== 'object') return null;
  const obj = raw as Record<string, unknown>;
  const branchId = String(obj.branchId || '').trim();
  const sessionKey = String(obj.sessionKey || '').trim();
  const topic = String(obj.topic || '').trim();
  const workingDirectory = String(obj.workingDirectory || '').trim();
  const goal = normalizeBoundedText(obj.goal, MAX_GOAL_CHARS);
  if (!branchId || !sessionKey || !topic || !workingDirectory || !goal) return null;
  const status: WatchBranchStatus = isValidStatus(obj.status) ? obj.status : 'stopped';
  const now = Date.now();
  const createdAt = typeof obj.createdAt === 'number' && Number.isFinite(obj.createdAt) ? obj.createdAt : now;
  const updatedAt = typeof obj.updatedAt === 'number' && Number.isFinite(obj.updatedAt) ? obj.updatedAt : createdAt;
  const intervalMs = clampWatchIntervalMs(typeof obj.intervalMs === 'number' ? obj.intervalMs : undefined);
  const nextCheckAt = typeof obj.nextCheckAt === 'number' && Number.isFinite(obj.nextCheckAt)
    ? obj.nextCheckAt
    : now + intervalMs;
  const expiresAt = typeof obj.expiresAt === 'number' && Number.isFinite(obj.expiresAt)
    ? obj.expiresAt
    : createdAt + DEFAULT_WATCH_DURATION_HOURS * 3_600_000;
  const watchPaths = Array.isArray(obj.watchPaths)
    ? obj.watchPaths.map(item => String(item || '').trim()).filter(Boolean).slice(0, MAX_WATCH_PATHS)
    : [];
  const pendingNotification = normalizePendingNotification(obj.pendingNotification);
  const targetRef = normalizeTargetRef(obj.targetRef);
  const targetDeviceId = normalizeTargetDeviceId(obj.targetDeviceId);
  const targetDeviceOwnerId = normalizeTargetDeviceId(obj.targetDeviceOwnerId);
  const boardStatus = normalizeWatchBranchBoardStatus(obj.boardStatus, updatedAt);

  return {
    version: 1,
    configVersion: typeof obj.configVersion === 'number' && Number.isFinite(obj.configVersion) && obj.configVersion >= 1
      ? Math.floor(obj.configVersion)
      : 1,
    branchId,
    sessionKey,
    ...(typeof obj.deviceGrantSessionKey === 'string' && obj.deviceGrantSessionKey.trim()
      ? { deviceGrantSessionKey: normalizeBoundedText(obj.deviceGrantSessionKey, 256) }
      : {}),
    topic,
    workingDirectory,
    goal,
    wakeCondition: normalizeBoundedText(obj.wakeCondition, MAX_WAKE_CONDITION_CHARS),
    memo: normalizeBoundedText(obj.memo, MAX_MEMO_CHARS),
    lastStatusSummary: normalizeBoundedText(obj.lastStatusSummary, MAX_STATUS_SUMMARY_CHARS),
    ...(targetRef ? { targetRef } : {}),
    ...(targetDeviceId ? { targetDeviceId } : {}),
    ...(targetDeviceId && targetDeviceOwnerId ? { targetDeviceOwnerId } : {}),
    ...(boardStatus ? { boardStatus } : {}),
    intervalMs,
    nextCheckAt,
    createdAt,
    updatedAt,
    expiresAt,
    maxChecks: clampWatchMaxChecks(typeof obj.maxChecks === 'number' ? obj.maxChecks : undefined),
    checkCount: typeof obj.checkCount === 'number' && Number.isFinite(obj.checkCount) && obj.checkCount >= 0
      ? Math.floor(obj.checkCount)
      : 0,
    skippedCount: typeof obj.skippedCount === 'number' && Number.isFinite(obj.skippedCount) && obj.skippedCount >= 0
      ? Math.floor(obj.skippedCount)
      : 0,
    consecutiveFailures: typeof obj.consecutiveFailures === 'number' && Number.isFinite(obj.consecutiveFailures) && obj.consecutiveFailures >= 0
      ? Math.floor(obj.consecutiveFailures)
      : 0,
    maxConsecutiveFailures: typeof obj.maxConsecutiveFailures === 'number' && Number.isFinite(obj.maxConsecutiveFailures) && obj.maxConsecutiveFailures >= 1
      ? Math.floor(obj.maxConsecutiveFailures)
      : DEFAULT_MAX_CONSECUTIVE_FAILURES,
    watchPaths,
    ...(obj.externalPoll === true ? { externalPoll: true } : {}),
    ...(typeof obj.lastFingerprint === 'string' && obj.lastFingerprint ? { lastFingerprint: obj.lastFingerprint } : {}),
    wakeupBindingId: String(obj.wakeupBindingId || `wb:${branchId}`).trim(),
    status,
    ...(typeof obj.stopReason === 'string' && obj.stopReason ? { stopReason: normalizeBoundedText(obj.stopReason, 200) } : {}),
    ...(typeof obj.lastCheckAt === 'number' && Number.isFinite(obj.lastCheckAt) ? { lastCheckAt: obj.lastCheckAt } : {}),
    ...(typeof obj.lastError === 'string' && obj.lastError ? { lastError: normalizeBoundedText(obj.lastError, MAX_ERROR_CHARS) } : {}),
    ...(pendingNotification ? { pendingNotification } : {}),
  };
}

/**
 * Single-process transactional JSON store for persistent Watch Branches.
 *
 * Mirrors WakeupStore safety guarantees:
 * - Rejects symlinked state files and directories.
 * - Uses temp-file + atomic rename with 0600 permissions.
 * - Moves corrupt state files aside to `*.corrupt-<ts>` before re-initializing.
 * - Serializes all state mutations through an internal promise chain.
 */
export class WatchBranchStore {
  readonly filePath: string;
  readonly summaryFilePath: string;
  readonly maxActivePerSession: number;
  readonly maxActiveGlobal: number;
  readonly maxTerminalHistory: number;

  private state: WatchBranchStoreStateV1;
  private mutationTail: Promise<void> = Promise.resolve();

  constructor(options: WatchBranchStoreOptions = {}) {
    const envPath = String(process.env.XIAOBA_WATCH_BRANCH_STORE_PATH || '').trim();
    this.filePath = path.resolve(
      options.filePath
      || envPath
      || PathResolver.getDataPath('watch-branches', 'state.json'),
    );
    this.summaryFilePath = path.resolve(
      options.summaryFilePath
      || path.join(path.dirname(this.filePath), 'live-summary.json'),
    );
    this.maxActivePerSession = Math.max(1, options.maxActivePerSession ?? DEFAULT_MAX_ACTIVE_WATCH_BRANCHES_PER_SESSION);
    this.maxActiveGlobal = Math.max(1, options.maxActiveGlobal ?? DEFAULT_MAX_ACTIVE_WATCH_BRANCHES_GLOBAL);
    this.maxTerminalHistory = Math.max(10, options.maxTerminalHistory ?? DEFAULT_MAX_TERMINAL_WATCH_BRANCH_HISTORY);
    this.state = this.loadInitialState();
  }

  private loadInitialState(): WatchBranchStoreStateV1 {
    if (!fs.existsSync(this.filePath)) {
      return createEmptyState();
    }
    assertNotSymlink(this.filePath, 'watch-branch state file');
    try {
      const raw = fs.readFileSync(this.filePath, 'utf-8');
      const parsed = JSON.parse(raw);
      if (!parsed || typeof parsed !== 'object' || parsed.version !== 1 || !parsed.branches || typeof parsed.branches !== 'object') {
        throw new Error('Unexpected watch-branch state schema');
      }
      const next = createEmptyState();
      for (const value of Object.values(parsed.branches as Record<string, unknown>)) {
        const record = normalizePersistedRecord(value);
        if (record) {
          next.branches[record.branchId] = record;
        }
      }
      return next;
    } catch (error: any) {
      const backupPath = `${this.filePath}.corrupt-${Date.now()}`;
      try {
        fs.renameSync(this.filePath, backupPath);
        Logger.warning(`[WatchBranchStore] 状态文件损坏，已备份至 ${backupPath} 并重建: ${error?.message || error}`);
      } catch (backupErr: any) {
        Logger.warning(`[WatchBranchStore] 状态文件损坏且备份失败，已重置内存状态: ${backupErr?.message || backupErr}`);
      }
      return createEmptyState();
    }
  }

  get(branchId: string): WatchBranchRecord | undefined {
    const rec = this.state.branches[branchId];
    return rec ? cloneRecord(rec) : undefined;
  }

  listAll(): WatchBranchRecord[] {
    return Object.values(this.state.branches)
      .map(cloneRecord)
      .sort((a, b) => b.updatedAt - a.updatedAt);
  }

  listActive(): WatchBranchRecord[] {
    return Object.values(this.state.branches)
      .filter(rec => rec.status === 'active')
      .map(cloneRecord)
      .sort((a, b) => a.nextCheckAt - b.nextCheckAt);
  }

  listWithPendingNotification(): WatchBranchRecord[] {
    return Object.values(this.state.branches)
      .filter(rec => Boolean(rec.pendingNotification))
      .map(cloneRecord)
      .sort((a, b) => (a.pendingNotification!.createdAt) - (b.pendingNotification!.createdAt));
  }

  listForSession(sessionKey: string, includeRecent = false): WatchBranchRecord[] {
    return Object.values(this.state.branches)
      .filter(rec => rec.sessionKey === sessionKey && (includeRecent || rec.status === 'active'))
      .map(cloneRecord)
      .sort((a, b) => b.updatedAt - a.updatedAt);
  }

  getActiveCount(): number {
    let count = 0;
    for (const rec of Object.values(this.state.branches)) {
      if (rec.status === 'active') count += 1;
    }
    return count;
  }

  getActiveCountForSession(sessionKey: string): number {
    let count = 0;
    for (const rec of Object.values(this.state.branches)) {
      if (rec.status === 'active' && rec.sessionKey === sessionKey) count += 1;
    }
    return count;
  }

  async mutate<T>(
    fn: (draft: WatchBranchStoreStateV1) => { result: T; persist: boolean },
  ): Promise<T> {
    let result!: T;
    const op = this.mutationTail.then(() => {
      const draft = cloneState(this.state);
      const outcome = fn(draft);
      result = outcome.result;
      if (outcome.persist) {
        this.pruneTerminalHistory(draft);
        atomicWriteJson(this.filePath, draft);
        this.state = draft;
        this.writeLiveSummaryBestEffort(draft);
      }
    });
    this.mutationTail = op.catch(() => {});
    await op;
    return result;
  }

  buildLiveSummarySnapshot(
    state: WatchBranchStoreStateV1 = this.state,
    filter?: WatchBranchLiveSummaryFilter,
  ): WatchBranchLiveSummarySnapshot {
    const allRecords = Object.values(state.branches);
    const activeCount = allRecords.filter(r => r.status === 'active').length;
    const statusFilter = (filter?.status || '').trim().toLowerCase();
    const targetRefFilter = (filter?.targetRef || '').trim();
    const limit = typeof filter?.limit === 'number' && Number.isFinite(filter.limit) && filter.limit > 0
      ? Math.min(200, Math.floor(filter.limit))
      : 50;

    const filtered = allRecords.filter((rec) => {
      if (statusFilter && rec.status !== statusFilter) return false;
      if (targetRefFilter && rec.targetRef !== targetRefFilter && rec.boardStatus?.targetRef !== targetRefFilter) {
        return false;
      }
      return true;
    });
    const matchingActiveCount = filtered.filter(r => r.status === 'active').length;

    // Sort active branches ahead of terminal history so active watchers are never crowded out by recent terminal records.
    const sorted = filtered.sort((a, b) => {
      const aActive = a.status === 'active' ? 1 : 0;
      const bActive = b.status === 'active' ? 1 : 0;
      if (aActive !== bActive) return bActive - aActive;
      return b.updatedAt - a.updatedAt;
    });

    const items: WatchBranchLiveSummaryItem[] = sorted
      .slice(0, limit)
      .map(rec => ({
        branchId: rec.branchId,
        sessionKeyHash: hashSessionKeyForSummary(rec.sessionKey),
        status: rec.status,
        checkCount: rec.checkCount,
        maxChecks: rec.maxChecks,
        ...(typeof rec.lastCheckAt === 'number' ? { lastCheckAt: rec.lastCheckAt } : {}),
        ...(rec.status === 'active' ? { nextCheckAt: rec.nextCheckAt } : {}),
        expiresAt: rec.expiresAt,
        hasPendingNotification: Boolean(rec.pendingNotification),
        lastStatusSummary: rec.lastStatusSummary,
        ...(rec.targetRef ? { targetRef: rec.targetRef } : {}),
        ...(rec.boardStatus ? { boardStatus: cloneBoardStatus(rec.boardStatus) } : {}),
        updatedAt: rec.updatedAt,
      }));
    return {
      schema: 'xiaoba.watch_branches.v1',
      updatedAt: new Date().toISOString(),
      activeCount,
      ...(filter ? { matchingActiveCount } : {}),
      branches: items,
    };
  }

  private writeLiveSummaryBestEffort(state: WatchBranchStoreStateV1): void {
    try {
      atomicWriteJson(this.summaryFilePath, this.buildLiveSummarySnapshot(state));
    } catch (error: any) {
      Logger.warning(`[WatchBranchStore] 写入 live-summary 快照失败: ${error?.message || error}`);
    }
  }

  private pruneTerminalHistory(draft: WatchBranchStoreStateV1): void {
    const terminalEligible = Object.values(draft.branches)
      .filter(rec => rec.status !== 'active' && !rec.pendingNotification)
      .sort((a, b) => b.updatedAt - a.updatedAt);
    if (terminalEligible.length <= this.maxTerminalHistory) return;
    for (const stale of terminalEligible.slice(this.maxTerminalHistory)) {
      delete draft.branches[stale.branchId];
    }
  }
}
