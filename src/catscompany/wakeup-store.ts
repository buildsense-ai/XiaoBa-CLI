import * as fs from 'fs';
import * as path from 'path';
import { createHash, randomUUID } from 'node:crypto';
import { PathResolver } from '../utils/path-resolver';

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
  createdAt: string;
  updatedAt: string;
  deliveredAt?: string;
  nextAttemptAt?: number;
  lastError?: string;
}

export interface WakeupStoreStateV1 {
  version: 1;
  bindings: Record<string, WakeupBinding>;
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
  | { outcome: 'revoked_conflict'; binding: WakeupBinding }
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
  | { outcome: 'conflict'; existingRecord: WakeupInboxRecord }
  | { outcome: 'not_found' }
  | { outcome: 'revoked'; binding: WakeupBinding }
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
}

export const DEFAULT_MAX_ACTIVE_BINDINGS = 32;
export const DEFAULT_MAX_STORED_BINDINGS = 128;
export const DEFAULT_MAX_PENDING_INBOX = 256;
export const DEFAULT_MAX_HISTORY_INBOX = 512;
export const DEFAULT_MAX_DISPATCH_ATTEMPTS = 5;

const MAX_ID_LENGTH = 128;
const MAX_SUMMARY_LENGTH = 512;
const MAX_PROMPT_LENGTH = 16_384;
const MAX_METADATA_KEYS = 24;
const MAX_METADATA_STRING_LENGTH = 256;

const VALID_SEVERITIES = new Set<WakeupSeverity>(['info', 'warning', 'error']);

function createEmptyState(): WakeupStoreStateV1 {
  return {
    version: 1,
    bindings: {},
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
 * All state mutations are serialized through an in-process promise chain and flushed
 * atomically via temp-file + fsync + rename so crashes never corrupt the store.
 */
export class WakeupStore {
  readonly filePath: string;
  private readonly maxActiveBindings: number;
  private readonly maxStoredBindings: number;
  private readonly maxPendingInbox: number;
  private readonly maxHistoryInbox: number;
  private readonly maxDispatchAttempts: number;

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
        return createEmptyState();
      }
      const bindings: Record<string, WakeupBinding> = {};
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
              attempts: Number.isFinite(item.attempts) ? Number(item.attempts) : 0,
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
      return { version: 1, bindings, inbox };
    } catch {
      return createEmptyState();
    }
  }

  private persistToDiskSync(): void {
    const dir = path.dirname(this.filePath);
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    assertNotSymlinkIfExists(dir);
    assertNotSymlinkIfExists(this.filePath);

    const payload = JSON.stringify(this.state, null, 2);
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
            // Brief spin on transient Windows AV/rename contention.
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

  private pruneState(): void {
    // Prune oldest revoked bindings when total bindings exceed maxStoredBindings.
    const allBindings = Object.values(this.state.bindings);
    if (allBindings.length > this.maxStoredBindings) {
      const revoked = allBindings
        .filter(b => b.status === 'revoked')
        .sort((a, b) => Date.parse(a.updatedAt) - Date.parse(b.updatedAt));
      let excess = allBindings.length - this.maxStoredBindings;
      for (const b of revoked) {
        if (excess <= 0) break;
        delete this.state.bindings[b.bindingId];
        excess -= 1;
      }
    }

    // Keep all pending-like inbox records plus bounded historical tail.
    const activeRecords = this.state.inbox.filter(r => isPendingLike(r.status));
    const terminalRecords = this.state.inbox.filter(r => !isPendingLike(r.status));
    if (terminalRecords.length > this.maxHistoryInbox) {
      const keptTerminal = terminalRecords.slice(-this.maxHistoryInbox);
      const keepIds = new Set([...activeRecords.map(r => r.id), ...keptTerminal.map(r => r.id)]);
      this.state.inbox = this.state.inbox.filter(r => keepIds.has(r.id));
    }
  }

  private runSerialized<T>(fn: () => T): Promise<T> {
    const next = this.mutationChain.then(() => fn());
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
    return this.runSerialized(() => {
      const now = new Date().toISOString();
      let recovered = 0;
      let failed = 0;
      let mutated = false;
      for (const record of this.state.inbox) {
        if (record.status !== 'dispatching') continue;
        mutated = true;
        const binding = this.state.bindings[record.bindingId];
        if (!binding || binding.status !== 'active') {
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
      if (mutated) {
        this.pruneState();
        this.persistToDiskSync();
      }
      return { recovered, failed };
    });
  }

  async registerBinding(input: RegisterWakeupBindingInput): Promise<RegisterWakeupBindingResult> {
    const bindingId = normalizeRequiredString(input.bindingId, 'bindingId', MAX_ID_LENGTH);
    const sessionKey = normalizeRequiredString(input.sessionKey, 'sessionKey', MAX_ID_LENGTH);
    const topic = normalizeRequiredString(input.topic, 'topic', MAX_ID_LENGTH);
    const source = normalizeRequiredString(input.source, 'source', 64);
    const metadata = normalizeOptionalMetadata(input.metadata);
    const rebind = input.rebind === true;

    return this.runSerialized(() => {
      const now = new Date().toISOString();
      const existing = this.state.bindings[bindingId];
      if (existing) {
        if (existing.status === 'revoked') {
          return { outcome: 'revoked_conflict', binding: cloneBinding(existing) };
        }
        if (existing.sessionKey !== sessionKey || existing.topic !== topic || existing.source !== source) {
          return { outcome: 'binding_conflict', binding: cloneBinding(existing) };
        }
        existing.updatedAt = now;
        if (metadata !== undefined) {
          existing.metadata = metadata;
        }
        this.persistToDiskSync();
        return { outcome: 'updated', binding: cloneBinding(existing), revokedBindingIds: [] };
      }

      const revokedBindingIds: string[] = [];
      if (rebind) {
        for (const candidate of Object.values(this.state.bindings)) {
          if (
            candidate.status === 'active'
            && candidate.sessionKey === sessionKey
            && candidate.source === source
            && candidate.bindingId !== bindingId
          ) {
            candidate.status = 'revoked';
            candidate.revokeReason = 'rebind';
            candidate.revokedAt = now;
            candidate.updatedAt = now;
            revokedBindingIds.push(candidate.bindingId);
            this.dropInboxForBindingInternal(candidate.bindingId, 'rebind', now);
          }
        }
      }

      const activeCount = Object.values(this.state.bindings).filter(b => b.status === 'active').length;
      if (activeCount >= this.maxActiveBindings) {
        if (revokedBindingIds.length > 0) {
          this.persistToDiskSync();
        }
        return { outcome: 'limit_exceeded', maxActiveBindings: this.maxActiveBindings };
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
      this.state.bindings[bindingId] = created;
      this.pruneState();
      this.persistToDiskSync();
      return { outcome: 'created', binding: cloneBinding(created), revokedBindingIds };
    });
  }

  private dropInboxForBindingInternal(bindingId: string, reason: WakeupRevokeReason, nowIso: string): number {
    let dropped = 0;
    for (const record of this.state.inbox) {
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
    return this.runSerialized(() => {
      const binding = this.state.bindings[normalizedId];
      if (!binding) {
        return { found: false, droppedCount: 0 };
      }
      const now = new Date().toISOString();
      const wasActive = binding.status === 'active';
      if (wasActive) {
        binding.status = 'revoked';
        binding.revokeReason = reason;
        binding.revokedAt = now;
        binding.updatedAt = now;
      }
      const droppedCount = this.dropInboxForBindingInternal(normalizedId, reason, now);
      if (wasActive || droppedCount > 0) {
        this.pruneState();
        this.persistToDiskSync();
      }
      return { found: true, binding: cloneBinding(binding), droppedCount };
    });
  }

  async revokeBindingsForSession(
    sessionKey: string,
    reason: WakeupRevokeReason,
  ): Promise<{ revokedBindingIds: string[]; droppedCount: number }> {
    const key = String(sessionKey || '').trim();
    if (!key) return { revokedBindingIds: [], droppedCount: 0 };
    return this.runSerialized(() => {
      const now = new Date().toISOString();
      const revokedBindingIds: string[] = [];
      let droppedCount = 0;
      for (const binding of Object.values(this.state.bindings)) {
        if (binding.sessionKey !== key) continue;
        if (binding.status === 'active') {
          binding.status = 'revoked';
          binding.revokeReason = reason;
          binding.revokedAt = now;
          binding.updatedAt = now;
          revokedBindingIds.push(binding.bindingId);
        }
        droppedCount += this.dropInboxForBindingInternal(binding.bindingId, reason, now);
      }
      if (revokedBindingIds.length > 0 || droppedCount > 0) {
        this.pruneState();
        this.persistToDiskSync();
      }
      return { revokedBindingIds, droppedCount };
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

    return this.runSerialized(() => {
      const binding = this.state.bindings[bindingId];
      if (!binding) {
        return { outcome: 'not_found' };
      }

      // Check idempotency/conflict against existing records for this binding+eventId first,
      // except if the binding is revoked and this is a brand-new eventId.
      const existing = this.state.inbox.find(r => r.bindingId === bindingId && r.eventId === eventId);
      if (existing) {
        if (existing.payloadHash === payloadHash) {
          return { outcome: 'duplicate', record: cloneRecord(existing) };
        }
        return { outcome: 'conflict', existingRecord: cloneRecord(existing) };
      }

      if (binding.status !== 'active') {
        return { outcome: 'revoked', binding: cloneBinding(binding) };
      }

      const pendingCount = this.state.inbox.filter(r => isPendingLike(r.status)).length;
      if (pendingCount >= this.maxPendingInbox) {
        return { outcome: 'queue_full', maxPendingInbox: this.maxPendingInbox };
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
        createdAt: now,
        updatedAt: now,
      };
      this.state.inbox.push(record);
      this.pruneState();
      this.persistToDiskSync();
      return { outcome: 'accepted', record: cloneRecord(record) };
    });
  }

  getBinding(bindingId: string): WakeupBinding | undefined {
    const binding = this.state.bindings[String(bindingId || '').trim()];
    return binding ? cloneBinding(binding) : undefined;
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

  listSessionsWithReadyInbox(nowMs = Date.now()): string[] {
    const sessions = new Set<string>();
    for (const record of this.state.inbox) {
      if (record.status !== 'pending' && record.status !== 'deferred') continue;
      if (record.status === 'deferred' && record.nextAttemptAt && record.nextAttemptAt > nowMs) continue;
      const binding = this.state.bindings[record.bindingId];
      if (!binding || binding.status !== 'active') continue;
      sessions.add(record.sessionKey);
    }
    return Array.from(sessions);
  }

  getNextDeferredRetryAt(): number | null {
    let earliest: number | null = null;
    for (const record of this.state.inbox) {
      if (record.status !== 'deferred' || typeof record.nextAttemptAt !== 'number') continue;
      const binding = this.state.bindings[record.bindingId];
      if (!binding || binding.status !== 'active') continue;
      if (earliest === null || record.nextAttemptAt < earliest) {
        earliest = record.nextAttemptAt;
      }
    }
    return earliest;
  }

  async claimNextReadyForSession(
    sessionKey: string,
    nowMs = Date.now(),
  ): Promise<WakeupInboxRecord | undefined> {
    const key = String(sessionKey || '').trim();
    if (!key) return undefined;
    return this.runSerialized(() => {
      const nowIso = new Date(nowMs).toISOString();
      // Never claim a second record if this session already has one dispatching.
      if (this.state.inbox.some(r => r.sessionKey === key && r.status === 'dispatching')) {
        return undefined;
      }
      let mutated = false;
      for (const record of this.state.inbox) {
        if (record.sessionKey !== key) continue;
        if (record.status !== 'pending' && record.status !== 'deferred') continue;
        const binding = this.state.bindings[record.bindingId];
        if (!binding || binding.status !== 'active') {
          record.status = 'dropped_revoked';
          record.updatedAt = nowIso;
          record.nextAttemptAt = undefined;
          record.lastError = 'binding_revoked';
          mutated = true;
          continue;
        }
        if (record.status === 'deferred' && record.nextAttemptAt && record.nextAttemptAt > nowMs) {
          continue;
        }
        record.status = 'dispatching';
        record.attempts += 1;
        record.updatedAt = nowIso;
        record.nextAttemptAt = undefined;
        this.persistToDiskSync();
        return cloneRecord(record);
      }
      if (mutated) {
        this.persistToDiskSync();
      }
      return undefined;
    });
  }

  async markDelivered(recordId: string): Promise<WakeupInboxRecord | undefined> {
    return this.runSerialized(() => {
      const record = this.state.inbox.find(r => r.id === recordId);
      if (!record) return undefined;
      if (record.status === 'dropped_revoked') return cloneRecord(record);
      const now = new Date().toISOString();
      record.status = 'delivered';
      record.deliveredAt = now;
      record.updatedAt = now;
      record.nextAttemptAt = undefined;
      record.lastError = undefined;
      this.pruneState();
      this.persistToDiskSync();
      return cloneRecord(record);
    });
  }

  async markDeferred(
    recordId: string,
    retryDelayMs: number,
    reason?: string,
  ): Promise<WakeupInboxRecord | undefined> {
    return this.runSerialized(() => {
      const record = this.state.inbox.find(r => r.id === recordId);
      if (!record) return undefined;
      if (record.status === 'dropped_revoked') return cloneRecord(record);
      const binding = this.state.bindings[record.bindingId];
      const nowMs = Date.now();
      const nowIso = new Date(nowMs).toISOString();
      if (!binding || binding.status !== 'active') {
        record.status = 'dropped_revoked';
        record.updatedAt = nowIso;
        record.nextAttemptAt = undefined;
        record.lastError = 'binding_revoked';
      } else {
        record.status = 'deferred';
        // Deferrals due to busy/paused sessions should not consume crash-retry attempts.
        record.attempts = Math.max(0, record.attempts - 1);
        record.nextAttemptAt = nowMs + Math.max(50, retryDelayMs);
        record.updatedAt = nowIso;
        record.lastError = reason;
      }
      this.persistToDiskSync();
      return cloneRecord(record);
    });
  }

  async markDroppedRevoked(recordId: string, reason = 'revoked_during_dispatch'): Promise<WakeupInboxRecord | undefined> {
    return this.runSerialized(() => {
      const record = this.state.inbox.find(r => r.id === recordId);
      if (!record) return undefined;
      record.status = 'dropped_revoked';
      record.updatedAt = new Date().toISOString();
      record.nextAttemptAt = undefined;
      record.lastError = reason;
      this.pruneState();
      this.persistToDiskSync();
      return cloneRecord(record);
    });
  }

  async markFailed(recordId: string, errorMessage: string): Promise<WakeupInboxRecord | undefined> {
    return this.runSerialized(() => {
      const record = this.state.inbox.find(r => r.id === recordId);
      if (!record) return undefined;
      if (record.status === 'dropped_revoked') return cloneRecord(record);
      record.status = 'failed';
      record.updatedAt = new Date().toISOString();
      record.nextAttemptAt = undefined;
      record.lastError = errorMessage.slice(0, 512);
      this.pruneState();
      this.persistToDiskSync();
      return cloneRecord(record);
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
