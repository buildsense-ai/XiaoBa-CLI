import * as fs from 'fs';
import * as http from 'http';
import * as path from 'path';
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { PathResolver } from '../utils/path-resolver';
import {
  type WakeupBinding,
  type WakeupBindingCounts,
  type WakeupInboxRecord,
  type WakeupStore,
} from './wakeup-store';
import type {
  WatchBranchLiveSummaryFilter,
  WatchBranchLiveSummarySnapshot,
} from '../core/watch-branch-store';

const MAX_BODY_BYTES = 64 * 1024;
const LOOPBACK_HOST = '127.0.0.1';

export interface LocalControlSessionStatus {
  loaded: boolean;
  busy: boolean;
  creditTaskState?: string;
  finishPending?: boolean;
  manualResumeGuard?: string;
  forkLocked?: boolean;
  queuedUserMessages?: number;
  connectorReady: boolean;
}

export interface LocalControlServerOptions {
  port: number;
  store: WakeupStore;
  token?: string;
  tokenFilePath?: string;
  validateBindingRoute?: (input: { sessionKey: string; topic: string }) => string | null;
  getSessionStatus?: (sessionKey: string) => LocalControlSessionStatus;
  getWatchBranchesSummary?: (filter?: WatchBranchLiveSummaryFilter) => WatchBranchLiveSummarySnapshot | null;
  onWakeupAccepted?: (binding: WakeupBinding, record: WakeupInboxRecord) => void;
  onBindingChanged?: (binding: WakeupBinding) => void;
}

export interface ResolvedLocalControlEnvConfig {
  enabled: boolean;
  port?: number;
  token?: string;
  tokenFilePath?: string;
  storeFilePath?: string;
  deferRetryMs?: number;
  maxDispatchAttempts?: number;
  maxDeferrals?: number;
}

function parseOptionalPositiveIntEnv(
  env: NodeJS.ProcessEnv,
  name: string,
  minValue = 1,
): number | undefined {
  const raw = String(env[name] ?? '').trim();
  if (!raw) return undefined;
  const parsed = Number.parseInt(raw, 10);
  if (!Number.isInteger(parsed) || parsed < minValue || String(parsed) !== raw) {
    throw new Error(`Invalid ${name}: ${raw}`);
  }
  return parsed;
}

export function resolveLocalControlEnvConfig(
  env: NodeJS.ProcessEnv = process.env,
): ResolvedLocalControlEnvConfig {
  const rawPort = String(env.XIAOBA_LOCAL_CONTROL_PORT ?? '').trim();
  if (!rawPort) {
    return { enabled: false };
  }
  const parsed = Number.parseInt(rawPort, 10);
  if (!Number.isInteger(parsed) || parsed < 0 || parsed > 65535 || String(parsed) !== rawPort) {
    throw new Error(`Invalid XIAOBA_LOCAL_CONTROL_PORT: ${rawPort}`);
  }
  const token = String(env.XIAOBA_LOCAL_CONTROL_TOKEN ?? '').trim() || undefined;
  const tokenFilePath = String(env.XIAOBA_LOCAL_CONTROL_TOKEN_FILE ?? '').trim() || undefined;
  const storeFilePath = String(env.XIAOBA_WAKEUP_STORE_PATH ?? '').trim() || undefined;
  const deferRetryMs = parseOptionalPositiveIntEnv(env, 'XIAOBA_WAKEUP_DEFER_RETRY_MS', 50);
  const maxDispatchAttempts = parseOptionalPositiveIntEnv(env, 'XIAOBA_WAKEUP_MAX_DISPATCH_ATTEMPTS', 1);
  const maxDeferrals = parseOptionalPositiveIntEnv(env, 'XIAOBA_WAKEUP_MAX_DEFERRALS', 1);
  return {
    enabled: true,
    port: parsed,
    token,
    tokenFilePath,
    storeFilePath,
    deferRetryMs,
    maxDispatchAttempts,
    maxDeferrals,
  };
}

function safeCompareSecret(a: string, b: string): boolean {
  const ha = createHash('sha256').update(a, 'utf8').digest();
  const hb = createHash('sha256').update(b, 'utf8').digest();
  return timingSafeEqual(ha, hb);
}

function assertNotSymlinkIfExists(targetPath: string): void {
  try {
    const st = fs.lstatSync(targetPath);
    if (st.isSymbolicLink()) {
      throw new Error(`Refusing symlink path for local control token: ${targetPath}`);
    }
  } catch (error: any) {
    if (error?.code === 'ENOENT') return;
    throw error;
  }
}

function loadOrCreateControlToken(tokenFilePath: string): string {
  const resolved = path.resolve(tokenFilePath);
  const dir = path.dirname(resolved);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  assertNotSymlinkIfExists(dir);
  assertNotSymlinkIfExists(resolved);

  if (fs.existsSync(resolved)) {
    const existing = fs.readFileSync(resolved, 'utf8').trim();
    if (existing.length >= 32) {
      if (process.platform !== 'win32') {
        try { fs.chmodSync(resolved, 0o600); } catch { /* ignore */ }
      }
      return existing;
    }
  }

  const generated = randomBytes(32).toString('hex');
  const tmpPath = `${resolved}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`;
  let fd: number | null = null;
  try {
    fd = fs.openSync(tmpPath, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL, 0o600);
    fs.writeFileSync(fd, `${generated}\n`, 'utf8');
    fs.closeSync(fd);
    fd = null;
    fs.renameSync(tmpPath, resolved);
    if (process.platform !== 'win32') {
      try { fs.chmodSync(resolved, 0o600); } catch { /* ignore */ }
    }
  } finally {
    if (fd !== null) {
      try { fs.closeSync(fd); } catch { /* ignore */ }
    }
    try {
      if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath);
    } catch { /* ignore */ }
  }
  return generated;
}

function sendJson(res: http.ServerResponse, statusCode: number, body: Record<string, unknown>): void {
  if (res.writableEnded) return;
  const payload = JSON.stringify(body);
  res.writeHead(statusCode, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(payload, 'utf8'),
    'Cache-Control': 'no-store',
  });
  res.end(payload);
}

class RequestBodyError extends Error {
  readonly statusCode: number;
  readonly code: string;
  constructor(statusCode: number, code: string, message: string) {
    super(message);
    this.statusCode = statusCode;
    this.code = code;
  }
}

async function readJsonBody(req: http.IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += buf.length;
    if (total > MAX_BODY_BYTES) {
      throw new RequestBodyError(413, 'PAYLOAD_TOO_LARGE', `Request body exceeds ${MAX_BODY_BYTES} bytes`);
    }
    chunks.push(buf);
  }
  const raw = Buffer.concat(chunks).toString('utf8').trim();
  if (!raw) {
    throw new RequestBodyError(400, 'EMPTY_BODY', 'Request body must be a JSON object');
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new RequestBodyError(400, 'INVALID_JSON', 'Request body is not valid JSON');
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new RequestBodyError(400, 'INVALID_BODY', 'Request body must be a JSON object');
  }
  return parsed as Record<string, unknown>;
}

export class LocalControlServer {
  private readonly store: WakeupStore;
  private readonly requestedPort: number;
  private readonly token: string;
  readonly tokenFilePath: string;
  private readonly validateBindingRoute?: (input: { sessionKey: string; topic: string }) => string | null;
  private readonly getSessionStatus?: (sessionKey: string) => LocalControlSessionStatus;
  private readonly getWatchBranchesSummary?: (filter?: WatchBranchLiveSummaryFilter) => WatchBranchLiveSummarySnapshot | null;
  private readonly onWakeupAccepted?: (binding: WakeupBinding, record: WakeupInboxRecord) => void;
  private readonly onBindingChanged?: (binding: WakeupBinding) => void;

  private server: http.Server | null = null;
  private boundPort: number | null = null;
  private closing = false;
  private activeRequests = 0;
  private idleWaiters: Array<() => void> = [];

  constructor(options: LocalControlServerOptions) {
    this.requestedPort = options.port;
    this.store = options.store;
    this.tokenFilePath = path.resolve(
      options.tokenFilePath || PathResolver.getDataPath('catscompany-wakeup', 'control.token'),
    );
    this.token = options.token?.trim() || loadOrCreateControlToken(this.tokenFilePath);
    this.validateBindingRoute = options.validateBindingRoute;
    this.getSessionStatus = options.getSessionStatus;
    this.getWatchBranchesSummary = options.getWatchBranchesSummary;
    this.onWakeupAccepted = options.onWakeupAccepted;
    this.onBindingChanged = options.onBindingChanged;
  }

  get address(): { host: string; port: number } | null {
    if (this.boundPort === null) return null;
    return { host: LOOPBACK_HOST, port: this.boundPort };
  }

  get authToken(): string {
    return this.token;
  }

  async start(): Promise<{ host: string; port: number }> {
    if (this.server) {
      return { host: LOOPBACK_HOST, port: this.boundPort ?? this.requestedPort };
    }
    this.closing = false;
    const server = http.createServer((req, res) => {
      void this.handleRequest(req, res);
    });
    this.server = server;

    await new Promise<void>((resolve, reject) => {
      const onError = (err: Error) => {
        server.off('listening', onListening);
        this.server = null;
        reject(err);
      };
      const onListening = () => {
        server.off('error', onError);
        const addr = server.address();
        this.boundPort = typeof addr === 'object' && addr ? addr.port : this.requestedPort;
        resolve();
      };
      server.once('error', onError);
      server.once('listening', onListening);
      server.listen(this.requestedPort, LOOPBACK_HOST);
    });

    return { host: LOOPBACK_HOST, port: this.boundPort! };
  }

  async close(timeoutMs = 2000): Promise<void> {
    this.closing = true;
    const server = this.server;
    this.server = null;
    this.boundPort = null;
    if (!server) return;

    const closePromise = new Promise<void>(resolve => {
      server.close(() => resolve());
    });
    (server as any).closeIdleConnections?.();

    if (this.activeRequests > 0) {
      await Promise.race([
        new Promise<void>(resolve => this.idleWaiters.push(resolve)),
        new Promise<void>(resolve => {
          const timer = setTimeout(resolve, timeoutMs);
          timer.unref?.();
        }),
      ]);
    }
    (server as any).closeAllConnections?.();
    await Promise.race([
      closePromise,
      new Promise<void>(resolve => {
        const timer = setTimeout(resolve, 250);
        timer.unref?.();
      }),
    ]);
  }

  private authorize(req: http.IncomingMessage): boolean {
    const header = req.headers.authorization;
    if (typeof header !== 'string') return false;
    const match = header.match(/^Bearer\s+(\S+)$/i);
    if (!match) return false;
    return safeCompareSecret(match[1], this.token);
  }

  private async handleRequest(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    if (this.closing) {
      sendJson(res, 503, { ok: false, code: 'SHUTTING_DOWN', error: 'Local control server is shutting down' });
      return;
    }

    this.activeRequests += 1;
    try {
      if (!this.authorize(req)) {
        sendJson(res, 401, { ok: false, code: 'UNAUTHORIZED', error: 'Missing or invalid bearer token' });
        return;
      }

      const method = (req.method || 'GET').toUpperCase();
      const url = new URL(req.url || '/', `http://${LOOPBACK_HOST}`);
      const pathname = url.pathname;

      if (method === 'POST' && pathname === '/v1/bindings') {
        await this.handleRegisterBinding(req, res);
        return;
      }

      if (method === 'POST' && pathname === '/v1/wakeup') {
        await this.handleAcceptWakeup(req, res);
        return;
      }

      if (method === 'GET' && pathname === '/v1/watch-branches') {
        this.handleGetWatchBranches(url.searchParams, res);
        return;
      }

      const statusMatch = pathname.match(/^\/v1\/bindings\/([^/]+)\/status$/);
      if (method === 'GET' && statusMatch) {
        const bindingId = decodeURIComponent(statusMatch[1]);
        this.handleGetBindingStatus(bindingId, res);
        return;
      }

      const deleteMatch = pathname.match(/^\/v1\/bindings\/([^/]+)$/);
      if (method === 'DELETE' && deleteMatch) {
        const bindingId = decodeURIComponent(deleteMatch[1]);
        await this.handleDeleteBinding(bindingId, res);
        return;
      }

      sendJson(res, 404, { ok: false, code: 'NOT_FOUND', error: 'Unknown endpoint' });
    } catch (error: any) {
      if (error instanceof RequestBodyError) {
        sendJson(res, error.statusCode, { ok: false, code: error.code, error: error.message });
        return;
      }
      const message = error?.message || 'Internal error';
      const isValidation = typeof message === 'string' && message.startsWith('Invalid ');
      sendJson(res, isValidation ? 400 : 500, {
        ok: false,
        code: isValidation ? 'VALIDATION_ERROR' : 'INTERNAL_ERROR',
        error: message,
      });
    } finally {
      this.activeRequests = Math.max(0, this.activeRequests - 1);
      if (this.activeRequests === 0 && this.idleWaiters.length > 0) {
        const waiters = this.idleWaiters.splice(0, this.idleWaiters.length);
        for (const resolve of waiters) resolve();
      }
    }
  }

  private async handleRegisterBinding(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    const body = await readJsonBody(req);
    const sessionKey = typeof body.sessionKey === 'string' ? body.sessionKey.trim() : '';
    const topic = typeof body.topic === 'string' ? body.topic.trim() : '';
    if (this.validateBindingRoute && sessionKey && topic) {
      const routeError = this.validateBindingRoute({ sessionKey, topic });
      if (routeError) {
        sendJson(res, 400, {
          ok: false,
          code: 'INVALID_BINDING_ROUTE',
          error: routeError,
        });
        return;
      }
    }
    const result = await this.store.registerBinding({
      bindingId: body.bindingId as string,
      sessionKey: body.sessionKey as string,
      topic: body.topic as string,
      source: body.source as string,
      metadata: body.metadata as Record<string, unknown> | undefined,
      rebind: body.rebind === true,
    });
    if (result.outcome === 'revoked_conflict') {
      sendJson(res, 409, {
        ok: false,
        code: 'BINDING_REVOKED',
        revokeReason: result.revokeReason,
        error: 'Cannot reactivate a revoked bindingId; create a new bindingId with rebind',
        ...(result.binding ? { binding: result.binding } : {}),
      });
      return;
    }
    if (result.outcome === 'binding_conflict') {
      sendJson(res, 409, {
        ok: false,
        code: 'BINDING_CONFLICT',
        error: 'bindingId is already bound to a different session/topic/source',
        binding: result.binding,
      });
      return;
    }
    if (result.outcome === 'limit_exceeded') {
      sendJson(res, 429, {
        ok: false,
        code: 'BINDING_LIMIT_EXCEEDED',
        error: `Active wakeup binding cap (${result.maxActiveBindings}) reached`,
      });
      return;
    }
    this.onBindingChanged?.(result.binding);
    sendJson(res, result.outcome === 'created' ? 201 : 200, {
      ok: true,
      outcome: result.outcome,
      binding: result.binding,
      revokedBindingIds: result.revokedBindingIds,
    });
  }

  private async handleDeleteBinding(bindingId: string, res: http.ServerResponse): Promise<void> {
    const result = await this.store.revokeBinding(bindingId, 'manual');
    if (!result.found) {
      sendJson(res, 404, { ok: false, code: 'BINDING_NOT_FOUND', error: 'Unknown bindingId' });
      return;
    }
    if (result.binding) {
      this.onBindingChanged?.(result.binding);
    }
    sendJson(res, 200, {
      ok: true,
      binding: result.binding,
      droppedCount: result.droppedCount,
    });
  }

  private handleGetWatchBranches(searchParams: URLSearchParams, res: http.ServerResponse): void {
    const statusFilter = (searchParams.get('status') || '').trim().toLowerCase();
    const targetRefFilter = (searchParams.get('target_ref') || '').trim();
    const rawLimit = (searchParams.get('limit') || '').trim();
    let limit: number | undefined;
    if (rawLimit) {
      const parsed = Number.parseInt(rawLimit, 10);
      if (!Number.isInteger(parsed) || parsed < 1 || parsed > 200 || String(parsed) !== rawLimit) {
        sendJson(res, 400, { ok: false, code: 'VALIDATION_ERROR', error: 'Invalid limit (expected integer 1..200)' });
        return;
      }
      limit = parsed;
    }
    const filter: WatchBranchLiveSummaryFilter = {
      ...(statusFilter ? { status: statusFilter } : {}),
      ...(targetRefFilter ? { targetRef: targetRefFilter } : {}),
      ...(limit !== undefined ? { limit } : {}),
    };
    const snapshot = this.getWatchBranchesSummary?.(filter);
    if (!snapshot) {
      sendJson(res, 200, {
        ok: true,
        schema: 'xiaoba.watch_branches.v1',
        updatedAt: new Date().toISOString(),
        activeCount: 0,
        matchingActiveCount: 0,
        branches: [],
      });
      return;
    }
    const matchingActiveCount = typeof snapshot.matchingActiveCount === 'number'
      ? snapshot.matchingActiveCount
      : snapshot.branches.filter(b => b.status === 'active').length;
    sendJson(res, 200, {
      ok: true,
      schema: snapshot.schema,
      updatedAt: snapshot.updatedAt,
      activeCount: snapshot.activeCount,
      matchingActiveCount,
      branches: snapshot.branches,
    });
  }

  private handleGetBindingStatus(bindingId: string, res: http.ServerResponse): void {
    const binding = this.store.getBinding(bindingId);
    if (!binding) {
      sendJson(res, 404, { ok: false, code: 'BINDING_NOT_FOUND', error: 'Unknown bindingId' });
      return;
    }
    const counts: WakeupBindingCounts = this.store.getBindingCounts(bindingId);
    const session = this.getSessionStatus?.(binding.sessionKey);
    sendJson(res, 200, {
      ok: true,
      binding,
      counts,
      ...(session ? { session } : {}),
    });
  }

  private async handleAcceptWakeup(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    const body = await readJsonBody(req);
    const result = await this.store.enqueueWakeup({
      bindingId: body.bindingId as string,
      eventId: body.eventId as string,
      kind: body.kind as string | undefined,
      severity: body.severity as any,
      summary: body.summary as string,
      prompt: body.prompt as string,
      metadata: body.metadata as Record<string, unknown> | undefined,
    });

    switch (result.outcome) {
      case 'not_found':
        sendJson(res, 404, { ok: false, code: 'BINDING_NOT_FOUND', error: 'Unknown bindingId' });
        return;
      case 'revoked':
        sendJson(res, 410, {
          ok: false,
          code: 'BINDING_REVOKED',
          revokeReason: result.revokeReason ?? result.binding?.revokeReason,
          error: 'Wakeup binding has been revoked',
        });
        return;
      case 'conflict':
        sendJson(res, 409, {
          ok: false,
          code: 'EVENT_ID_CONFLICT',
          error: 'eventId already exists for this binding with a different payload',
          existingRecordId: result.existingRecord.id,
        });
        return;
      case 'queue_full':
        sendJson(res, 429, {
          ok: false,
          code: 'INBOX_FULL',
          error: `Wakeup inbox cap (${result.maxPendingInbox}) reached`,
        });
        return;
      case 'terminal_duplicate':
        sendJson(res, 409, {
          ok: false,
          code: 'EVENT_ID_TERMINAL',
          error: 'eventId already ended in a terminal failed or revoked state; supply a new eventId to retry',
          existingRecordId: result.record.id,
          status: result.record.status,
          ...(result.record.lastError ? { lastError: result.record.lastError } : {}),
        });
        return;
      case 'duplicate':
        sendJson(res, 202, {
          ok: true,
          accepted: true,
          duplicate: true,
          recordId: result.record.id,
          status: result.record.status,
        });
        return;
      case 'accepted': {
        const binding = this.store.getBinding(result.record.bindingId);
        if (binding) {
          this.onWakeupAccepted?.(binding, result.record);
        }
        sendJson(res, 202, {
          ok: true,
          accepted: true,
          duplicate: false,
          recordId: result.record.id,
          status: result.record.status,
        });
        return;
      }
    }
  }
}
