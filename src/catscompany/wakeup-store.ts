import * as fs from 'fs';
import * as path from 'path';
import { createHash, randomUUID } from 'node:crypto';
import { Logger } from '../utils/logger';
import { PathResolver } from '../utils/path-resolver';
import { parseSessionKeyV2 } from '../core/session-router';

export type WakeupBindingStatus = 'active' | 'revoked';
export type WakeupRevokeReason = 'stop_task' | 'clear_session' | 'rebind' | 'manual' | 'expired';
export type WakeupSeverity = 'info' | 'warning' | 'error';
export type WakeupInboxStatus =
  | 'pending'
  | 'dispatching'
  | 'delivered'
  | 'deferred'
  | 'dropped_revoked'
  | 'failed';

export type WakeupScalarValue = string | number | boolean;

export interface WakeupBinding {
  bindingId: string;
  sessionKey: string;
  topic: string;
  source: string;
  status: WakeupBindingStatus;
  revokeReason?: WakeupRevokeReason;
  createdAt: string;
  updatedAt: string;
  revokedAt?: string;
  metadata?: Record<string, WakeupScalarValue>;
}

export interface WakeupRevokedTombstone {
  revokedAt: string;
  reason: WakeupRevokeReason;
}

export interface WakeupInboxRecord {
  id: string;
  bindingId: string;
  eventId: string;
  payloadHash: string;
  sessionKey: string;
  topic: string;
  source: string;
  kind: string;
  severity: WakeupSeverity;
  summary: string;
  prompt: string;
  metadata?: Record<string, WakeupScalarValue>;
  status: WakeupInboxStatus;
  attempts: number;
  deferrals?: number;
  createdAt: string;
  updatedAt: string;
  deliveredAt?: string;
  nextAttemptAt?: number;
  lastError?: string;
}

export interface WakeupStoreStateV1 {
  version: 1;
  bindings: Record<string, WakeupBinding>;
  revokedIds: Record<string, WakeupRevokedTombstone>;
  inbox: WakeupInboxRecord[];
}

export interface RegisterWakeupBindingInput {
  bindingId: string;
  sessionKey: string;
  topic: string;
  source: string;
  metadata?: Record<string, unknown>;
  rebind?: boolean;
}

export type RegisterWakeupBindingResult =
  | { outcome: 'created' | 'updated'; binding: WakeupBinding; revokedBindingIds: string[] }
  | { outcome: 'revoked_conflict'; binding?: WakeupBinding; revokeReason?: WakeupRevokeReason }
  | { outcome: 'binding_conflict'; binding: WakeupBinding }
  | { outcome: 'limit_exceeded'; maxActiveBindings: number };

export interface WakeupAcceptRequest {
  bindingId: string;
  eventId: string;
  kind?: string;
  severity?: WakeupSeverity;
  summary: string;
  prompt: string;
  metadata?: Record<string, unknown>;
}

export type EnqueueWakeupResult =
  | { outcome: 'accepted'; record: WakeupInboxRecord }
  | { outcome: 'duplicate'; record: WakeupInboxRecord }
  | { outcome: 'terminal_duplicate'; record: WakeupInboxRecord }
  | { outcome: 'conflict'; existingRecord: WakeupInboxRecord }
  | { outcome: 'not_found' }
  | { outcome: 'revoked'; binding?: WakeupBinding; revokeReason?: WakeupRevokeReason }
  | { outcome: 'queue_full'; maxPendingInbox: number };

export interface WakeupBindingCounts {
  pending: number;
  dispatching: number;
  deferred: number;
  delivered: number;
  droppedRevoked: number;
  failed: number;
}

export interface WakeupStoreOptions {
  filePath?: string;
  maxActiveBindings?: number;
  maxStoredBindings?: number;
  maxPendingInbox?: number;
  maxHistoryInbox?: number;
  maxDispatchAttempts?: number;
  maxDeferrals?: number;
  maxRevokedTombstones?: number;
}

export const DEFAULT_MAX_ACTIVE_BINDINGS = 32;
export const DEFAULT_MAX_STORED_BINDINGS = 128;
export const DEFAULT_MAX_PENDING_INBOX = 256;
export const DEFAULT_MAX_HISTORY_INBOX = 512;
export const DEFAULT_MAX_DISPATCH_ATTEMPTS = 5;
export const DEFAULT_MAX_DEFERRALS = 120;
export const DEFAULT_MAX_REVOKED_TOMBSTONES = 4096;

const MAX_ID_LENGTH = 128;
const MAX_SUMMARY_LENGTH = 512;
const MAX_PROMPT_LENGTH = 16_384;
const MAX_METADATA_KEYS = 24;
const MAX_METADATA_STRING_LENGTH = 256;

const VALID_SEVERITIES = new Set<WakeupSeverity>(['info', 'warning', 'error']);

function normalizeUidToken(raw: string | null | undefined): string {
  const s = String(raw ?? '').trim();
  if (!s) return '';
  return s.replace(/^usr/i, '');
}

/**
 * Validates that a CatsCompany `sessionKey` and outbound `topic` belong to the
 * same conversation (and current bot UID when known) so a binding cannot read
 * history from session A while posting replies into topic B.
 *
 * Returns `null` when valid, or a descriptive error message when invalid.
 */
export function validateCatsCoWakeupRoute(
  sessionKey: string,
  topic: string,
  botUid?: string | null,
): string | null {
  const key = String(sessionKey || '').trim();
  const targetTopic = String(topic || '').trim();
  if (!key || !targetTopic) {
    return 'sessionKey and topic must be non-empty';
  }

  const normalizedBotUid = normalizeUidToken(botUid);
  const v2 = parseSessionKeyV2(key);
  if (v2) {
    if (v2.source !== 'catscompany') {
      return `Unsupported sessionKey source "${v2.source}" for CatsCompany wakeup binding`;
    }
    if (v2.topicId.includes('#bot:')) {
      return 'Bot-call sub-session keys cannot host persistent external wakeup bindings';
    }
    if (v2.topicId !== targetTopic) {
      return `sessionKey topic "${v2.topicId}" does not match target topic "${targetTopic}"`;
    }
    if (normalizedBotUid && v2.agentId) {
      const keyAgent = normalizeUidToken(v2.agentId);
      if (keyAgent && keyAgent !== normalizedBotUid) {
        return `sessionKey agent "${v2.agentId}" does not match current bot "${botUid}"`;
      }
    }
    return null;
  }

  if (key.startsWith('cc_group:')) {
    const groupTopic = key.slice('cc_group:'.length).trim();
    if (!groupTopic) {
      return 'Invalid cc_group sessionKey: empty group topic';
    }
    if (groupTopic !== targetTopic) {
      return `cc_group sessionKey topic "${groupTopic}" does not match target topic "${targetTopic}"`;
    }
    return null;
  }

  if (key.startsWith('cc_user:')) {
    const userRaw = key.slice('cc_user:'.length).trim();
    const userNorm = normalizeUidToken(userRaw);
    if (!userNorm) {
      return 'Invalid cc_user sessionKey: empty user id';
    }
    if (!targetTopic.startsWith('p2p_')) {
      return `cc_user sessionKey requires a p2p_* topic, got "${targetTopic}"`;
    }
    const peerParts = targetTopic.slice('p2p_'.length).split('_').map(normalizeUidToken).filter(Boolean);
    if (peerParts.length < 2 || !peerParts.includes(userNorm)) {
      return `cc_user sessionKey "${key}" does not match p2p topic "${targetTopic}"`;
    }
    if (normalizedBotUid && !peerParts.includes(normalizedBotUid)) {
      return `p2p topic "${targetTopic}" does not include current bot "${botUid}"`;
    }
    return null;
  }

  return `Unsupported CatsCompany sessionKey format: "${key}"`;
}

function createEmptyState(): WakeupStoreStateV1 {
  return {
    version: 1,
    bindings: {},
    revokedIds: {},
    inbox: [],
  };
}

function normalizeRequiredString(value: unknown, field: string, maxLen: number): string {
  if (typeof value !== 'string') {
    throw new Error(`Invalid ${field}: expected string`);
  }
  const trimmed = value.trim();
  if (!trimmed) {
    throw new Error(`Invalid ${field}: must be non-empty`);
  }
  if (trimmed.length > maxLen) {
    throw new Error(`Invalid ${field}: exceeds max length ${maxLen}`);
  }
  return trimmed;
}

function normalizeOptionalMetadata(raw: unknown): Record<string, WakeupScalarValue> | undefined {
  if (raw === undefined || raw === null) return undefined;
  if (typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error('Invalid metadata: expected plain object');
  }
  const entries = Object.entries(raw as Record<string, unknown>);
  if (entries.length > MAX_METADATA_KEYS) {
    throw new Error(`Invalid metadata: exceeds max ${MAX_METADATA_KEYS} keys`);
  }
  const out: Record<string, WakeupScalarValue> = {};
  for (const [k, v] of entries) {
    const key = k.trim();
    if (!key || key.length > 64) {
      throw new Error(`Invalid metadata key: ${k}`);
    }
    if (typeof v === 'string') {
      out[key] = v.length > MAX_METADATA_STRING_LENGTH ? v.slice(0, MAX_METADATA_STRING_LENGTH) : v;
    } else if (typeof v === 'number' && Number.isFinite(v)) {
      out[key] = v;
    } else if (typeof v === 'boolean') {
      out[key] = v;
    } else if (v === undefined || v === null) {
      continue;
    } else {
      throw new Error(`Invalid metadata value for key "${key}": expected string, number, or boolean`);
    }
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

function canonicalizeMetadata(metadata?: Record<string, WakeupScalarValue>): Record<string, WakeupScalarValue> | undefined {
  if (!metadata) return undefined;
  const sorted: Record<string, WakeupScalarValue> = {};
  for (const key of Object.keys(metadata).sort()) {
    sorted[key] = metadata[key];
  }
  return sorted;
}

export function computeWakeupPayloadHash(input: {
  bindingId: string;
  kind: string;
  severity: WakeupSeverity;
  summary: string;
  prompt: string;
  metadata?: Record<string, WakeupScalarValue>;
}): string {
  const canonical = JSON.stringify({
    bindingId: input.bindingId,
    kind: input.kind,
    severity: input.severity,
    summary: input.summary,
    prompt: input.prompt,
    metadata: canonicalizeMetadata(input.metadata) ?? null,
  });
  return createHash('sha256').update(canonical, 'utf8').digest('hex');
}

function isPendingLike(status: WakeupInboxStatus): boolean {
  return status === 'pending' || status === 'deferred' || status === 'dispatching';
}

function assertNotSymlinkIfExists(targetPath: string): void {
  try {
    const st = fs.lstatSync(targetPath);
    if (st.isSymbolicLink()) {
      throw new Error(`Refusing symlink path in WakeupStore: ${targetPath}`);
    }
  } catch (error: any) {
    if (error?.code === 'ENOENT') return;
    throw error;
  }
}

function cloneBinding(binding: WakeupBinding): WakeupBinding {
  return {
    ...binding,
    ...(binding.metadata ? { metadata: { ...binding.metadata } } : {}),
  };
}

function cloneRecord(record: WakeupInboxRecord): WakeupInboxRecord {
  return {
    ...record,
    ...(record.metadata ? { metadata: { ...record.metadata } } : {}),
  };
}

/**
 * Zero-native-dependency durable persistence for external wakeup bindings and inbox records.
 *
 * All state mutations are serialized and transactional: candidate state is cloned,
 * pruned, and atomically persisted via temp-file + fsync + rename BEFORE committing
 * to in-memory state, so a disk write failure never diverges memory from disk.
 */
export class WakeupStore {
  readonly filePath: string;
  private readonly maxActiveBindings: number;
  private readonly maxStoredBindings: number;
  private readonly maxPendingInbox: number;
  private readonly maxHistoryInbox: number;
  private readonly maxDispatchAttempts: number;
  private readonly maxDeferrals: number;
  private readonly maxRevokedTombstones: number;

  private state: WakeupStoreStateV1;
  private mutationChain: Promise<void> = Promise.resolve();

  constructor(options: WakeupStoreOptions = {}) {
    this.filePath = path.resolve(
      options.filePath || PathResolver.getDataPath('catscompany-wakeup', 'state.json'),
    );
    this.maxActiveBindings = Math.max(1, options.maxActiveBindings ?? DEFAULT_MAX_ACTIVE_BINDINGS);
    this.maxStoredBindings = Math.max(this.maxActiveBindings, options.maxStoredBindings ?? DEFAULT_MAX_STORED_BINDINGS);
    this.maxPendingInbox = Math.max(1, options.maxPendingInbox ?? DEFAULT_MAX_PENDING_INBOX);
    this.maxHistoryInbox = Math.max(16, options.maxHistoryInbox ?? DEFAULT_MAX_HISTORY_INBOX);
    this.maxDispatchAttempts = Math.max(1, options.maxDispatchAttempts ?? DEFAULT_MAX_DISPATCH_ATTEMPTS);
    this.maxDeferrals = Math.max(1, options.maxDeferrals ?? DEFAULT_MAX_DEFERRALS);
    this.maxRevokedTombstones = Math.max(
      this.maxStoredBindings,
      options.maxRevokedTombstones ?? DEFAULT_MAX_REVOKED_TOMBSTONES,
    );
    this.state = this.loadFromDisk();
  }

  private loadFromDisk(): WakeupStoreStateV1 {
    assertNotSymlinkIfExists(this.filePath);
    if (!fs.existsSync(this.filePath)) {
      return createEmptyState();
    }
    try {
      const raw = fs.readFileSync(this.filePath, 'utf8');
      const parsed = JSON.parse(raw);
      if (!parsed || typeof parsed !== 'object' || parsed.version !== 1) {
        this.backupCorruptStoreFile('invalid schema version');
        return createEmptyState();
      }
      const bindings: Record<string, WakeupBinding> = {};
      const revokedIds: Record<string, WakeupRevokedTombstone> = {};
      if (parsed.revokedIds && typeof parsed.revokedIds === 'object' && !Array.isArray(parsed.revokedIds)) {
        for (const [id, entry] of Object.entries(parsed.revokedIds as Record<string, any>)) {
          if (entry && typeof entry === 'object' && typeof entry.revokedAt === 'string') {
            revokedIds[id] = {
              revokedAt: entry.revokedAt,
              reason: (typeof entry.reason === 'string' ? entry.reason : 'manual') as WakeupRevokeReason,
            };
          }
        }
      }
      if (parsed.bindings && typeof parsed.bindings === 'object' && !Array.isArray(parsed.bindings)) {
        for (const [id, entry] of Object.entries(parsed.bindings as Record<string, any>)) {
          if (
            entry
            && typeof entry === 'object'
            && typeof entry.bindingId === 'string'
            && typeof entry.sessionKey === 'string'
            && typeof entry.topic === 'string'
            && typeof entry.source === 'string'
            && (entry.status === 'active' || entry.status === 'revoked')
          ) {
            bindings[id] = {
              bindingId: entry.bindingId,
              sessionKey: entry.sessionKey,
              topic: entry.topic,
              source: entry.source,
              status: entry.status,
              ...(typeof entry.revokeReason === 'string' ? { revokeReason: entry.revokeReason as WakeupRevokeReason } : {}),
              createdAt: typeof entry.createdAt === 'string' ? entry.createdAt : new Date().toISOString(),
              updatedAt: typeof entry.updatedAt === 'string' ? entry.updatedAt : new Date().toISOString(),
              ...(typeof entry.revokedAt === 'string' ? { revokedAt: entry.revokedAt } : {}),
              ...(entry.metadata && typeof entry.metadata === 'object' && !Array.isArray(entry.metadata)
                ? { metadata: entry.metadata as Record<string, WakeupScalarValue> }
                : {}),
            };
            if (entry.status === 'revoked' && !revokedIds[id]) {
              revokedIds[id] = {
                revokedAt: bindings[id].revokedAt || bindings[id].updatedAt,
                reason: bindings[id].revokeReason || 'manual',
              };
            }
          }
        }
      }
      const inbox: WakeupInboxRecord[] = [];
      if (Array.isArray(parsed.inbox)) {
        for (const item of parsed.inbox) {
          if (
            item
            && typeof item === 'object'
            && typeof item.id === 'string'
            && typeof item.bindingId === 'string'
            && typeof item.eventId === 'string'
            && typeof item.payloadHash === 'string'
            && typeof item.sessionKey === 'string'
            && typeof item.topic === 'string'
            && typeof item.source === 'string'
            && typeof item.prompt === 'string'
          ) {
            inbox.push({
              id: item.id,
              bindingId: item.bindingId,
              eventId: item.eventId,
              payloadHash: item.payloadHash,
              sessionKey: item.sessionKey,
              topic: item.topic,
              source: item.source,
              kind: typeof item.kind === 'string' ? item.kind : 'custom',
              severity: VALID_SEVERITIES.has(item.severity) ? item.severity : 'info',
              summary: typeof item.summary === 'string' ? item.summary : '',
              prompt: item.prompt,
              ...(item.metadata && typeof item.metadata === 'object' && !Array.isArray(item.metadata)
                ? { metadata: item.metadata as Record<string, WakeupScalarValue> }
                : {}),
              status: (
                item.status === 'pending'
                || item.status === 'dispatching'
                || item.status === 'delivered'
                || item.status === 'deferred'
                || item.status === 'dropped_revoked'
                || item.status === 'failed'
              ) ? item.status : 'failed',
              attempts: Number.isFinite(item.attempts) ? Math.max(0, Math.floor(Number(item.attempts))) : 0,
              deferrals: Number.isFinite(item.deferrals) ? Math.max(0, Math.floor(Number(item.deferrals))) : 0,
              createdAt: typeof item.createdAt === 'string' ? item.createdAt : new Date().toISOString(),
              updatedAt: typeof item.updatedAt === 'string' ? item.updatedAt : new Date().toISOString(),
              ...(typeof item.deliveredAt === 'string' ? { deliveredAt: item.deliveredAt } : {}),
              ...(typeof item.nextAttemptAt === 'number' && Number.isFinite(item.nextAttemptAt)
                ? { nextAttemptAt: item.nextAttemptAt }
                : {}),
              ...(typeof item.lastError === 'string' ? { lastError: item.lastError } : {}),
            });
          }
        }
      }
      return { version: 1, bindings, revokedIds, inbox };
    } catch (error: any) {
      this.backupCorruptStoreFile(error?.message || String(error));
      return createEmptyState();
    }
  }

  private backupCorruptStoreFile(reason: string): void {
    const backupPath = `${this.filePath}.corrupt-${Date.now()}`;
    try {
      if (fs.existsSync(this.filePath)) {
        fs.renameSync(this.filePath, backupPath);
      }
      Logger.error(
        `[WakeupStore] 持久化状态文件损坏 (${reason})，已备份至 ${backupPath} 并以空状态初始化`,
      );
    } catch (renameErr: any) {
      Logger.error(
        `[WakeupStore] 持久化状态文件损坏 (${reason}) 且备份失败 (${renameErr?.message || renameErr})`,
      );
    }
  }

  private persistStateToDiskSync(candidate: WakeupStoreStateV1): void {
    const dir = path.dirname(this.filePath);
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    assertNotSymlinkIfExists(dir);
    assertNotSymlinkIfExists(this.filePath);

    const payload = JSON.stringify(candidate, null, 2);
    const tmpPath = path.join(
      dir,
      `.${path.basename(this.filePath)}.${process.pid}.${randomUUID().slice(0, 8)}.tmp`,
    );
    let fd: number | null = null;
    try {
      fd = fs.openSync(tmpPath, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL, 0o600);
      fs.writeFileSync(fd, payload, 'utf8');
      try {
        fs.fsyncSync(fd);
      } catch {
        // Best-effort fsync for filesystems that do not support it.
      }
      fs.closeSync(fd);
      fd = null;

      let renamed = false;
      for (let attempt = 0; attempt < 5; attempt += 1) {
        try {
          fs.renameSync(tmpPath, this.filePath);
          renamed = true;
          break;
        } catch (err: any) {
          if (process.platform === 'win32' && (err?.code === 'EPERM' || err?.code === 'EACCES') && attempt < 4) {
            const until = Date.now() + 10 * (attempt + 1);
            while (Date.now() < until) {
              // intentional short wait
            }
            continue;
          }
          throw err;
        }
      }
      if (!renamed) {
        throw new Error(`Failed to atomically replace ${this.filePath}`);
      }
    } finally {
      if (fd !== null) {
        try { fs.closeSync(fd); } catch { /* ignore */ }
      }
      try {
        if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath);
      } catch { /* ignore */ }
    }
  }

  private pruneState(draft: WakeupStoreStateV1): void {
    // Prune oldest revoked binding detail records when total bindings exceed maxStoredBindings;
    // their tombstones remain in draft.revokedIds so old bindingIds can never be reactivated.
    const allBindings = Object.values(draft.bindings);
    if (allBindings.length > this.maxStoredBindings) {
      const revoked = allBindings
        .filter(b => b.status === 'revoked')
        .sort((a, b) => Date.parse(a.updatedAt) - Date.parse(b.updatedAt));
      let excess = allBindings.length - this.maxStoredBindings;
      for (const b of revoked) {
        if (excess <= 0) break;
        if (!draft.revokedIds[b.bindingId]) {
          draft.revokedIds[b.bindingId] = {
            revokedAt: b.revokedAt || b.updatedAt,
            reason: b.revokeReason || 'manual',
          };
        }
        delete draft.bindings[b.bindingId];
        excess -= 1;
      }
    }

    const tombstoneEntries = Object.entries(draft.revokedIds);
    if (tombstoneEntries.length > this.maxRevokedTombstones) {
      tombstoneEntries.sort((a, b) => Date.parse(a[1].revokedAt) - Date.parse(b[1].revokedAt));
      draft.revokedIds = Object.fromEntries(tombstoneEntries.slice(-this.maxRevokedTombstones));
    }

    // Keep all pending-like inbox records plus bounded historical tail.
    const activeRecords = draft.inbox.filter(r => isPendingLike(r.status));
    const terminalRecords = draft.inbox.filter(r => !isPendingLike(r.status));
    if (terminalRecords.length > this.maxHistoryInbox) {
      const keptTerminal = terminalRecords.slice(-this.maxHistoryInbox);
      const keepIds = new Set([...activeRecords.map(r => r.id), ...keptTerminal.map(r => r.id)]);
      draft.inbox = draft.inbox.filter(r => keepIds.has(r.id));
    }
  }

  private mutateState<T>(fn: (draft: WakeupStoreStateV1) => { result: T; persist: boolean }): Promise<T> {
    const next = this.mutationChain.then(() => {
      const draft = structuredClone(this.state);
      const { result, persist } = fn(draft);
      if (persist) {
        this.pruneState(draft);
        this.persistStateToDiskSync(draft);
        this.state = draft;
      }
      return result;
    });
    this.mutationChain = next.then(() => undefined, () => undefined);
    return next;
  }

  async flush(): Promise<void> {
    await this.mutationChain;
  }

  /**
   * Startup recovery: any record left in `dispatching` by a previous crashed process
   * is returned to `pending` (if below max attempts) or marked `failed`.
   */
  async recoverInFlightOnStartup(): Promise<{ recovered: number; failed: number }> {
    return this.mutateState((draft) => {
      const now = new Date().toISOString();
      let recovered = 0;
      let failed = 0;
      let mutated = false;
      for (const record of draft.inbox) {
        if (record.status !== 'dispatching') continue;
        mutated = true;
        const binding = draft.bindings[record.bindingId];
        if (!binding || binding.status !== 'active' || draft.revokedIds[record.bindingId]) {
          record.status = 'dropped_revoked';
          record.updatedAt = now;
          record.lastError = 'binding_revoked_before_recovery';
          continue;
        }
        if (record.attempts >= this.maxDispatchAttempts) {
          record.status = 'failed';
          record.updatedAt = now;
          record.lastError = 'max_dispatch_attempts_exceeded_after_crash';
          failed += 1;
        } else {
          record.status = 'pending';
          record.nextAttemptAt = undefined;
          record.updatedAt = now;
          recovered += 1;
        }
      }
      return { result: { recovered, failed }, persist: mutated };
    });
  }

  async registerBinding(input: RegisterWakeupBindingInput): Promise<RegisterWakeupBindingResult> {
    const bindingId = normalizeRequiredString(input.bindingId, 'bindingId', MAX_ID_LENGTH);
    const sessionKey = normalizeRequiredString(input.sessionKey, 'sessionKey', MAX_ID_LENGTH);
    const topic = normalizeRequiredString(input.topic, 'topic', MAX_ID_LENGTH);
    const source = normalizeRequiredString(input.source, 'source', 64);
    const metadata = normalizeOptionalMetadata(input.metadata);
    const rebind = input.rebind === true;

    return this.mutateState<RegisterWakeupBindingResult>((draft) => {
      const now = new Date().toISOString();
      const tombstone = draft.revokedIds[bindingId];
      const existing = draft.bindings[bindingId];
      if (tombstone || existing?.status === 'revoked') {
        return {
          result: {
            outcome: 'revoked_conflict',
            ...(existing ? { binding: cloneBinding(existing) } : {}),
            revokeReason: tombstone?.reason ?? existing?.revokeReason,
          },
          persist: false,
        };
      }
      if (existing) {
        if (existing.sessionKey !== sessionKey || existing.topic !== topic || existing.source !== source) {
          return {
            result: { outcome: 'binding_conflict', binding: cloneBinding(existing) },
            persist: false,
          };
        }
        existing.updatedAt = now;
        if (metadata !== undefined) {
          existing.metadata = metadata;
        }
        return {
          result: { outcome: 'updated', binding: cloneBinding(existing), revokedBindingIds: [] },
          persist: true,
        };
      }

      const revokedBindingIds: string[] = [];
      if (rebind) {
        for (const candidate of Object.values(draft.bindings)) {
          if (
            candidate.status === 'active'
            && candidate.sessionKey === sessionKey
            && candidate.source === source
            && candidate.bindingId !== bindingId
          ) {
            this.revokeBindingInternal(draft, candidate, 'rebind', now);
            revokedBindingIds.push(candidate.bindingId);
          }
        }
      }

      const activeCount = Object.values(draft.bindings).filter(b => b.status === 'active').length;
      if (activeCount >= this.maxActiveBindings) {
        return {
          result: { outcome: 'limit_exceeded', maxActiveBindings: this.maxActiveBindings },
          persist: revokedBindingIds.length > 0,
        };
      }

      const created: WakeupBinding = {
        bindingId,
        sessionKey,
        topic,
        source,
        status: 'active',
        createdAt: now,
        updatedAt: now,
        ...(metadata ? { metadata } : {}),
      };
      draft.bindings[bindingId] = created;
      return {
        result: { outcome: 'created', binding: cloneBinding(created), revokedBindingIds },
        persist: true,
      };
    });
  }

  private revokeBindingInternal(
    draft: WakeupStoreStateV1,
    binding: WakeupBinding,
    reason: WakeupRevokeReason,
    nowIso: string,
  ): number {
    if (binding.status === 'active') {
      binding.status = 'revoked';
      binding.revokeReason = reason;
      binding.revokedAt = nowIso;
      binding.updatedAt = nowIso;
    }
    draft.revokedIds[binding.bindingId] = {
      revokedAt: binding.revokedAt || nowIso,
      reason: binding.revokeReason || reason,
    };
    return this.dropInboxForBindingInternal(draft, binding.bindingId, reason, nowIso);
  }

  private dropInboxForBindingInternal(
    draft: WakeupStoreStateV1,
    bindingId: string,
    reason: WakeupRevokeReason,
    nowIso: string,
  ): number {
    let dropped = 0;
    for (const record of draft.inbox) {
      if (record.bindingId !== bindingId) continue;
      if (record.status === 'pending' || record.status === 'deferred' || record.status === 'dispatching') {
        record.status = 'dropped_revoked';
        record.updatedAt = nowIso;
        record.nextAttemptAt = undefined;
        record.lastError = `revoked:${reason}`;
        dropped += 1;
      }
    }
    return dropped;
  }

  async revokeBinding(
    bindingId: string,
    reason: WakeupRevokeReason = 'manual',
  ): Promise<{ found: boolean; binding?: WakeupBinding; droppedCount: number }> {
    const normalizedId = normalizeRequiredString(bindingId, 'bindingId', MAX_ID_LENGTH);
    return this.mutateState<{ found: boolean; binding?: WakeupBinding; droppedCount: number }>((draft) => {
      const binding = draft.bindings[normalizedId];
      if (!binding) {
        return { result: { found: false, droppedCount: 0 }, persist: false };
      }
      const now = new Date().toISOString();
      const wasActive = binding.status === 'active';
      const droppedCount = this.revokeBindingInternal(draft, binding, reason, now);
      return {
        result: { found: true, binding: cloneBinding(binding), droppedCount },
        persist: wasActive || droppedCount > 0,
      };
    });
  }

  async revokeBindingsForSession(
    sessionKey: string,
    reason: WakeupRevokeReason,
  ): Promise<{ revokedBindingIds: string[]; droppedCount: number }> {
    const key = String(sessionKey || '').trim();
    if (!key) return { revokedBindingIds: [], droppedCount: 0 };
    return this.mutateState((draft) => {
      const now = new Date().toISOString();
      const revokedBindingIds: string[] = [];
      let droppedCount = 0;
      for (const binding of Object.values(draft.bindings)) {
        if (binding.sessionKey !== key) continue;
        if (binding.status === 'active') {
          revokedBindingIds.push(binding.bindingId);
        }
        droppedCount += this.revokeBindingInternal(draft, binding, reason, now);
      }
      return {
        result: { revokedBindingIds, droppedCount },
        persist: revokedBindingIds.length > 0 || droppedCount > 0,
      };
    });
  }

  async enqueueWakeup(req: WakeupAcceptRequest): Promise<EnqueueWakeupResult> {
    const bindingId = normalizeRequiredString(req.bindingId, 'bindingId', MAX_ID_LENGTH);
    const eventId = normalizeRequiredString(req.eventId, 'eventId', MAX_ID_LENGTH);
    const kind = req.kind === undefined ? 'custom' : normalizeRequiredString(req.kind, 'kind', 64);
    const severity: WakeupSeverity = req.severity ?? 'info';
    if (!VALID_SEVERITIES.has(severity)) {
      throw new Error(`Invalid severity: ${String(req.severity)}`);
    }
    const summary = normalizeRequiredString(req.summary, 'summary', MAX_SUMMARY_LENGTH);
    const prompt = normalizeRequiredString(req.prompt, 'prompt', MAX_PROMPT_LENGTH);
    const metadata = normalizeOptionalMetadata(req.metadata);
    const payloadHash = computeWakeupPayloadHash({ bindingId, kind, severity, summary, prompt, metadata });

    return this.mutateState<EnqueueWakeupResult>((draft) => {
      const tombstone = draft.revokedIds[bindingId];
      const binding = draft.bindings[bindingId];
      if (!binding && !tombstone) {
        return { result: { outcome: 'not_found' }, persist: false };
      }

      if (tombstone || !binding || binding.status !== 'active') {
        return {
          result: {
            outcome: 'revoked',
            ...(binding ? { binding: cloneBinding(binding) } : {}),
            revokeReason: tombstone?.reason ?? binding?.revokeReason,
          },
          persist: false,
        };
      }

      const existing = draft.inbox.find(r => r.bindingId === bindingId && r.eventId === eventId);
      if (existing) {
        if (existing.payloadHash === payloadHash) {
          if (existing.status === 'failed' || existing.status === 'dropped_revoked') {
            return { result: { outcome: 'terminal_duplicate', record: cloneRecord(existing) }, persist: false };
          }
          return { result: { outcome: 'duplicate', record: cloneRecord(existing) }, persist: false };
        }
        return { result: { outcome: 'conflict', existingRecord: cloneRecord(existing) }, persist: false };
      }

      const pendingCount = draft.inbox.filter(r => isPendingLike(r.status)).length;
      if (pendingCount >= this.maxPendingInbox) {
        return {
          result: { outcome: 'queue_full', maxPendingInbox: this.maxPendingInbox },
          persist: false,
        };
      }

      const now = new Date().toISOString();
      const record: WakeupInboxRecord = {
        id: randomUUID(),
        bindingId,
        eventId,
        payloadHash,
        sessionKey: binding.sessionKey,
        topic: binding.topic,
        source: binding.source,
        kind,
        severity,
        summary,
        prompt,
        ...(metadata ? { metadata } : {}),
        status: 'pending',
        attempts: 0,
        deferrals: 0,
        createdAt: now,
        updatedAt: now,
      };
      draft.inbox.push(record);
      return { result: { outcome: 'accepted', record: cloneRecord(record) }, persist: true };
    });
  }

  getBinding(bindingId: string): WakeupBinding | undefined {
    const binding = this.state.bindings[String(bindingId || '').trim()];
    return binding ? cloneBinding(binding) : undefined;
  }

  isBindingRevoked(bindingId: string): boolean {
    const id = String(bindingId || '').trim();
    return Boolean(this.state.revokedIds[id] || this.state.bindings[id]?.status === 'revoked');
  }

  listBindings(sessionKey?: string): WakeupBinding[] {
    const filterKey = sessionKey?.trim();
    return Object.values(this.state.bindings)
      .filter(b => !filterKey || b.sessionKey === filterKey)
      .map(cloneBinding);
  }

  getBindingCounts(bindingId: string): WakeupBindingCounts {
    const counts: WakeupBindingCounts = {
      pending: 0,
      dispatching: 0,
      deferred: 0,
      delivered: 0,
      droppedRevoked: 0,
      failed: 0,
    };
    for (const r of this.state.inbox) {
      if (r.bindingId !== bindingId) continue;
      switch (r.status) {
        case 'pending': counts.pending += 1; break;
        case 'dispatching': counts.dispatching += 1; break;
        case 'deferred': counts.deferred += 1; break;
        case 'delivered': counts.delivered += 1; break;
        case 'dropped_revoked': counts.droppedRevoked += 1; break;
        case 'failed': counts.failed += 1; break;
      }
    }
    return counts;
  }

  hasActionableInboxForSession(sessionKey: string): boolean {
    const key = String(sessionKey || '').trim();
    if (!key) return false;
    for (const record of this.state.inbox) {
      if (record.sessionKey !== key) continue;
      if (record.status !== 'pending' && record.status !== 'deferred') continue;
      const binding = this.state.bindings[record.bindingId];
      if (!binding || binding.status !== 'active' || this.state.revokedIds[record.bindingId]) continue;
      return true;
    }
    return false;
  }

  listSessionsWithReadyInbox(nowMs = Date.now()): string[] {
    const dispatchingSessions = new Set<string>();
    for (const record of this.state.inbox) {
      if (record.status === 'dispatching') {
        dispatchingSessions.add(record.sessionKey);
      }
    }
    const decidedSessions = new Set<string>();
    const readySessions = new Set<string>();
    for (const record of this.state.inbox) {
      if (record.status !== 'pending' && record.status !== 'deferred') continue;
      const binding = this.state.bindings[record.bindingId];
      if (!binding || binding.status !== 'active' || this.state.revokedIds[record.bindingId]) continue;
      if (dispatchingSessions.has(record.sessionKey) || decidedSessions.has(record.sessionKey)) continue;
      decidedSessions.add(record.sessionKey);
      if (record.status === 'deferred' && typeof record.nextAttemptAt === 'number' && record.nextAttemptAt > nowMs) {
        continue;
      }
      readySessions.add(record.sessionKey);
    }
    return Array.from(readySessions);
  }

  getNextDeferredRetryAt(): number | null {
    let earliest: number | null = null;
    for (const record of this.state.inbox) {
      if (record.status !== 'deferred' || typeof record.nextAttemptAt !== 'number') continue;
      const binding = this.state.bindings[record.bindingId];
      if (!binding || binding.status !== 'active' || this.state.revokedIds[record.bindingId]) continue;
      if (earliest === null || record.nextAttemptAt < earliest) {
        earliest = record.nextAttemptAt;
      }
    }
    return earliest;
  }

  async claimNextReadyForSession(
    sessionKey: string,
    nowMs = Date.now(),
    options?: { ignoreBackoff?: boolean },
  ): Promise<WakeupInboxRecord | undefined> {
    const key = String(sessionKey || '').trim();
    if (!key) return undefined;
    return this.mutateState((draft) => {
      const nowIso = new Date(nowMs).toISOString();
      if (draft.inbox.some(r => r.sessionKey === key && r.status === 'dispatching')) {
        return { result: undefined, persist: false };
      }
      let mutated = false;
      for (const record of draft.inbox) {
        if (record.sessionKey !== key) continue;
        if (record.status !== 'pending' && record.status !== 'deferred') continue;
        const binding = draft.bindings[record.bindingId];
        if (!binding || binding.status !== 'active' || draft.revokedIds[record.bindingId]) {
          record.status = 'dropped_revoked';
          record.updatedAt = nowIso;
          record.nextAttemptAt = undefined;
          record.lastError = 'binding_revoked';
          mutated = true;
          continue;
        }
        // Strict per-session FIFO: do not skip a deferred head-of-line record
        // whose backoff window has not elapsed yet.
        if (
          !options?.ignoreBackoff
          && record.status === 'deferred'
          && typeof record.nextAttemptAt === 'number'
          && record.nextAttemptAt > nowMs
        ) {
          break;
        }
        record.status = 'dispatching';
        record.attempts += 1;
        record.updatedAt = nowIso;
        record.nextAttemptAt = undefined;
        return { result: cloneRecord(record), persist: true };
      }
      return { result: undefined, persist: mutated };
    });
  }

  async markDelivered(recordId: string): Promise<WakeupInboxRecord | undefined> {
    return this.mutateState((draft) => {
      const record = draft.inbox.find(r => r.id === recordId);
      if (!record) return { result: undefined, persist: false };
      if (record.status === 'dropped_revoked') return { result: cloneRecord(record), persist: false };
      const now = new Date().toISOString();
      record.status = 'delivered';
      record.deliveredAt = now;
      record.updatedAt = now;
      record.nextAttemptAt = undefined;
      record.lastError = undefined;
      return { result: cloneRecord(record), persist: true };
    });
  }

  async markDeferred(
    recordId: string,
    retryDelayMs: number,
    reason?: string,
  ): Promise<WakeupInboxRecord | undefined> {
    return this.mutateState((draft) => {
      const record = draft.inbox.find(r => r.id === recordId);
      if (!record) return { result: undefined, persist: false };
      if (record.status === 'dropped_revoked') return { result: cloneRecord(record), persist: false };
      const binding = draft.bindings[record.bindingId];
      const nowMs = Date.now();
      const nowIso = new Date(nowMs).toISOString();
      if (!binding || binding.status !== 'active' || draft.revokedIds[record.bindingId]) {
        record.status = 'dropped_revoked';
        record.updatedAt = nowIso;
        record.nextAttemptAt = undefined;
        record.lastError = 'binding_revoked';
      } else {
        // Temporary deferrals happen before LLM execution starts, so refund the
        // pre-incremented dispatch attempt and track deferrals on their own
        // bounded budget (`maxDeferrals`).
        record.attempts = Math.max(0, record.attempts - 1);
        const nextDeferrals = (record.deferrals ?? 0) + 1;
        record.deferrals = nextDeferrals;
        if (nextDeferrals >= this.maxDeferrals) {
          record.status = 'failed';
          record.updatedAt = nowIso;
          record.nextAttemptAt = undefined;
          record.lastError = reason
            ? `max_deferrals_exceeded:${reason}`.slice(0, 512)
            : 'max_deferrals_exceeded';
        } else {
          record.status = 'deferred';
          const backoffMultiplier = 2 ** Math.min(4, Math.max(0, nextDeferrals - 1));
          const cappedDelay = Math.min(60_000, Math.max(50, retryDelayMs) * backoffMultiplier);
          record.nextAttemptAt = nowMs + cappedDelay;
          record.updatedAt = nowIso;
          record.lastError = reason;
        }
      }
      return { result: cloneRecord(record), persist: true };
    });
  }

  async markDroppedRevoked(recordId: string, reason = 'revoked_during_dispatch'): Promise<WakeupInboxRecord | undefined> {
    return this.mutateState((draft) => {
      const record = draft.inbox.find(r => r.id === recordId);
      if (!record) return { result: undefined, persist: false };
      record.status = 'dropped_revoked';
      record.updatedAt = new Date().toISOString();
      record.nextAttemptAt = undefined;
      record.lastError = reason;
      return { result: cloneRecord(record), persist: true };
    });
  }

  async markFailed(recordId: string, errorMessage: string): Promise<WakeupInboxRecord | undefined> {
    return this.mutateState((draft) => {
      const record = draft.inbox.find(r => r.id === recordId);
      if (!record) return { result: undefined, persist: false };
      if (record.status === 'dropped_revoked') return { result: cloneRecord(record), persist: false };
      record.status = 'failed';
      record.updatedAt = new Date().toISOString();
      record.nextAttemptAt = undefined;
      record.lastError = errorMessage.slice(0, 512);
      return { result: cloneRecord(record), persist: true };
    });
  }

  getRecord(recordId: string): WakeupInboxRecord | undefined {
    const found = this.state.inbox.find(r => r.id === recordId);
    return found ? cloneRecord(found) : undefined;
  }

  listInbox(bindingId?: string): WakeupInboxRecord[] {
    return this.state.inbox
      .filter(r => !bindingId || r.bindingId === bindingId)
      .map(cloneRecord);
  }
}
