import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { createServer } from 'node:http';
import { randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';

// Self-contained test runtime data root isolation (M8) before loading SessionStore / PathResolver.
const ISOLATED_TEST_DATA_ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'xiaoba-wakeup-test-root-'));
const PREV_XIAOBA_USER_DATA_DIR = process.env.XIAOBA_USER_DATA_DIR;
process.env.XIAOBA_USER_DATA_DIR = ISOLATED_TEST_DATA_ROOT;

const require = createRequire(import.meta.url);
const { AgentSession } = require('../src/core/agent-session') as typeof import('../src/core/agent-session');
const { CreditTaskRuntime, currentCreditTask } = require('../src/core/credit-task-runtime') as typeof import('../src/core/credit-task-runtime');
const { MessageSessionManager } = require('../src/core/message-session-manager') as typeof import('../src/core/message-session-manager');
const {
  collectInterruptedTurns,
  markInterruptedTurn,
  markInterruptedTurnManualReview,
} = require('../src/core/interrupted-turn-recovery') as typeof import('../src/core/interrupted-turn-recovery');
const { AIService } = require('../src/utils/ai-service') as typeof import('../src/utils/ai-service');
const { Logger } = require('../src/utils/logger') as typeof import('../src/utils/logger');
const { PathResolver } = require('../src/utils/path-resolver') as typeof import('../src/utils/path-resolver');
const { SessionStore } = require('../src/utils/session-store') as typeof import('../src/utils/session-store');
const { SkillManager } = require('../src/skills/skill-manager') as typeof import('../src/skills/skill-manager');
const { ToolManager } = require('../src/tools/tool-manager') as typeof import('../src/tools/tool-manager');
const { CatsCompanyBot } = require('../src/catscompany') as typeof import('../src/catscompany');
const { WakeupStore } = require('../src/catscompany/wakeup-store') as typeof import('../src/catscompany/wakeup-store');
const { WakeupDispatcher } = require('../src/catscompany/wakeup-dispatcher') as typeof import('../src/catscompany/wakeup-dispatcher');
const { LocalControlServer, resolveLocalControlEnvConfig } = require('../src/catscompany/local-control-server') as typeof import('../src/catscompany/local-control-server');

after(() => {
  Logger.closeLogFile();
  if (PREV_XIAOBA_USER_DATA_DIR === undefined) {
    delete process.env.XIAOBA_USER_DATA_DIR;
  } else {
    process.env.XIAOBA_USER_DATA_DIR = PREV_XIAOBA_USER_DATA_DIR;
  }
  fs.rmSync(ISOLATED_TEST_DATA_ROOT, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
});

function makeTempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

async function waitUntil(predicate: () => boolean, timeoutMs = 3000, intervalMs = 15): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise(resolve => setTimeout(resolve, intervalMs));
  }
  assert.equal(predicate(), true, 'Timed out waiting for condition');
}

function createStubServices(aiService?: any, extra?: Record<string, unknown>) {
  return {
    aiService: aiService ?? {
      getConfig: () => ({ model: 'test-model', provider: 'custom' }),
      isToolCallingSupported: () => false,
      chatStream: async () => ({
        content: [{ type: 'text', text: 'stub-ok' }],
        stopReason: 'end_turn',
        usage: { inputTokens: 1, outputTokens: 1 },
      }),
    },
    toolManager: new ToolManager(),
    skillManager: new SkillManager(),
    ...extra,
  } as any;
}

function createFakeBotHarness(storeFilePath: string, tokenFilePath: string) {
  const replies: Array<{ topic: string; text: string }> = [];
  const taskStatuses: Array<{ topic: string; status: any }> = [];
  const bot = Object.create(CatsCompanyBot.prototype) as any;
  bot.shuttingDown = false;
  bot.connectorReady = true;
  bot.activeMessageHandlers = 0;
  bot.activeSessionMessageHandlers = new Map();
  bot.sessionExecutionReservations = new Set();
  bot.sessionClearGenerations = new Map();
  bot.sessionStopGenerations = new Map();
  bot.activeConversationTasks = new Map();
  bot.taskStatusTasks = new Map();
  bot.messageQueue = new Map();
  bot.pendingAttachments = new Map();
  bot.cloudSessionRestoreAbortControllers = new Map();
  bot.cloudSessionRestorePromises = new Map();
  bot.subAgentEventRoutes = new Map();
  bot.subAgentCompletionBatches = new Map();
  bot.retiredRunIDs = new Set();
  bot.retiredRunOrder = [];
  bot.wakeupStartupRecovered = false;
  bot.localControlConfig = {
    enabled: true,
    port: 0,
    storeFilePath,
    tokenFilePath,
    deferRetryMs: 40,
  };
  bot.sessionManager = new MessageSessionManager(
    createStubServices(),
    'catscompany_test_' + randomUUID().slice(0, 8),
  );
  bot.sender = {
    reply: async (topic: string, text: string) => {
      replies.push({ topic, text });
    },
    sendTyping: () => undefined,
    sendConversationTaskStatus: async (topic: string, status: any) => {
      taskStatuses.push({ topic, status });
    },
    sendTaskStatus: async (topic: string, status: any) => {
      taskStatuses.push({ topic, status });
    },
    sendTaskControlResult: async () => undefined,
  };
  bot.bot = {
    disconnect: () => undefined,
  };
  bot.stopDeviceRegistrationRefresh = () => undefined;
  bot.buildSessionCallbacks = () => ({});
  bot.buildChannel = () => ({
    sendText: async () => undefined,
  });
  return { bot, replies, taskStatuses };
}

test('resolveLocalControlEnvConfig is opt-in and validates port bounds', () => {
  assert.deepEqual(resolveLocalControlEnvConfig({}), { enabled: false });
  assert.deepEqual(resolveLocalControlEnvConfig({ XIAOBA_LOCAL_CONTROL_PORT: '18999' }), {
    enabled: true,
    port: 18999,
    token: undefined,
    tokenFilePath: undefined,
    storeFilePath: undefined,
    deferRetryMs: undefined,
    maxDispatchAttempts: undefined,
    maxDeferrals: undefined,
  });
  assert.throws(() => resolveLocalControlEnvConfig({ XIAOBA_LOCAL_CONTROL_PORT: '70000' }));
  assert.throws(() => resolveLocalControlEnvConfig({ XIAOBA_LOCAL_CONTROL_PORT: 'abc' }));
});

test('WakeupStore enforces caps, SHA-256 idempotency/conflict, rebind/revocation, and crash recovery across restart', async (t) => {
  const dir = makeTempDir('xiaoba-wakeup-store-');
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const filePath = path.join(dir, 'state.json');

  const store = new WakeupStore({
    filePath,
    maxActiveBindings: 2,
    maxPendingInbox: 2,
    maxDispatchAttempts: 3,
  });

  // Register two active bindings; 3rd exceeds cap
  const b1 = await store.registerBinding({
    bindingId: 'bind-1',
    sessionKey: 'cc_group:g1',
    topic: 'grp_1',
    source: 'cluster_watcher',
    metadata: { runId: 'run-a' },
  });
  assert.equal(b1.outcome, 'created');

  const b2 = await store.registerBinding({
    bindingId: 'bind-2',
    sessionKey: 'cc_group:g2',
    topic: 'grp_2',
    source: 'cluster_watcher',
  });
  assert.equal(b2.outcome, 'created');

  const b3 = await store.registerBinding({
    bindingId: 'bind-3',
    sessionKey: 'cc_group:g3',
    topic: 'grp_3',
    source: 'cluster_watcher',
  });
  assert.equal(b3.outcome, 'limit_exceeded');

  // Enqueue wakeup + duplicate idempotency + payload hash conflict
  const e1 = await store.enqueueWakeup({
    bindingId: 'bind-1',
    eventId: 'evt-1',
    kind: 'stage_done',
    severity: 'info',
    summary: 'Stage 1 complete',
    prompt: 'Cluster stage 1 finished. Proceed to stage 2.',
    metadata: { stage: 1 },
  });
  assert.equal(e1.outcome, 'accepted');

  const e1Dup = await store.enqueueWakeup({
    bindingId: 'bind-1',
    eventId: 'evt-1',
    kind: 'stage_done',
    severity: 'info',
    summary: 'Stage 1 complete',
    prompt: 'Cluster stage 1 finished. Proceed to stage 2.',
    metadata: { stage: 1 },
  });
  assert.equal(e1Dup.outcome, 'duplicate');
  if (e1.outcome === 'accepted' && e1Dup.outcome === 'duplicate') {
    assert.equal(e1Dup.record.id, e1.record.id);
  }

  const e1Conflict = await store.enqueueWakeup({
    bindingId: 'bind-1',
    eventId: 'evt-1',
    kind: 'stage_done',
    severity: 'warning',
    summary: 'Stage 1 altered',
    prompt: 'Different prompt for same eventId',
  });
  assert.equal(e1Conflict.outcome, 'conflict');

  // Enqueue 2nd event (reaches cap=2), 3rd returns queue_full
  const e2 = await store.enqueueWakeup({
    bindingId: 'bind-1',
    eventId: 'evt-2',
    summary: 'Stage 2 complete',
    prompt: 'Stage 2 done.',
  });
  assert.equal(e2.outcome, 'accepted');

  const e3 = await store.enqueueWakeup({
    bindingId: 'bind-1',
    eventId: 'evt-3',
    summary: 'Stage 3 complete',
    prompt: 'Stage 3 done.',
  });
  assert.equal(e3.outcome, 'queue_full');

  // Claim evt-1 -> dispatching, then simulate process crash and reload from disk
  const claimed = await store.claimNextReadyForSession('cc_group:g1');
  assert.ok(claimed);
  assert.equal(claimed.eventId, 'evt-1');
  assert.equal(claimed.status, 'dispatching');

  // Reload in a brand-new WakeupStore instance (simulating restart)
  const reloaded = new WakeupStore({
    filePath,
    maxActiveBindings: 2,
    maxPendingInbox: 2,
    maxDispatchAttempts: 3,
  });
  const recovered = await reloaded.recoverInFlightOnStartup();
  assert.deepEqual(recovered, { recovered: 1, failed: 0 });

  // Ordered delivery: evt-1 first, then evt-2
  const firstAfterRestart = await reloaded.claimNextReadyForSession('cc_group:g1');
  assert.ok(firstAfterRestart);
  assert.equal(firstAfterRestart.eventId, 'evt-1');
  await reloaded.markDelivered(firstAfterRestart.id);

  // Re-sending delivered evt-1 returns duplicate and does NOT re-trigger
  const replayDup = await reloaded.enqueueWakeup({
    bindingId: 'bind-1',
    eventId: 'evt-1',
    kind: 'stage_done',
    severity: 'info',
    summary: 'Stage 1 complete',
    prompt: 'Cluster stage 1 finished. Proceed to stage 2.',
    metadata: { stage: 1 },
  });
  assert.equal(replayDup.outcome, 'duplicate');
  if (replayDup.outcome === 'duplicate') {
    assert.equal(replayDup.record.status, 'delivered');
  }

  // Rebind revokes bind-1 and drops remaining pending evt-2
  const rebindRes = await reloaded.registerBinding({
    bindingId: 'bind-1-v2',
    sessionKey: 'cc_group:g1',
    topic: 'grp_1',
    source: 'cluster_watcher',
    rebind: true,
  });
  assert.equal(rebindRes.outcome, 'created');
  if (rebindRes.outcome === 'created') {
    assert.deepEqual(rebindRes.revokedBindingIds, ['bind-1']);
  }
  assert.equal(reloaded.getBinding('bind-1')?.status, 'revoked');
  assert.equal(reloaded.getBinding('bind-1')?.revokeReason, 'rebind');
  assert.equal(reloaded.getBindingCounts('bind-1').droppedRevoked, 1);

  // Cannot reactivate revoked bindingId
  const reactivate = await reloaded.registerBinding({
    bindingId: 'bind-1',
    sessionKey: 'cc_group:g1',
    topic: 'grp_1',
    source: 'cluster_watcher',
  });
  assert.equal(reactivate.outcome, 'revoked_conflict');

  // New event against revoked binding is rejected with revoked
  const afterRevoke = await reloaded.enqueueWakeup({
    bindingId: 'bind-1',
    eventId: 'evt-after-revoke',
    summary: 'Late event',
    prompt: 'Should not enqueue',
  });
  assert.equal(afterRevoke.outcome, 'revoked');
});

test('LocalControlServer enforces loopback bearer auth, 64KiB body cap, status codes, and read-only peek without refreshing lastActiveAt', async (t) => {
  const dir = makeTempDir('xiaoba-local-ctrl-');
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const store = new WakeupStore({ filePath: path.join(dir, 'state.json') });
  const tokenFilePath = path.join(dir, 'control.token');
  const manager = new MessageSessionManager(
    createStubServices(),
    'catscompany_peek_' + randomUUID().slice(0, 8),
  );
  t.after(() => manager.destroy());

  const session = manager.getOrCreate('cc_user:peek_u1');
  const frozenLastActive = Date.now() - 120_000;
  session.lastActiveAt = frozenLastActive;

  const acceptedEvents: string[] = [];
  const server = new LocalControlServer({
    port: 0,
    store,
    tokenFilePath,
    getSessionStatus: (sessionKey) => {
      const peeked = manager.peek(sessionKey);
      return {
        loaded: Boolean(peeked),
        busy: peeked?.isBusy() ?? false,
        connectorReady: true,
      };
    },
    onWakeupAccepted: (_binding, record) => acceptedEvents.push(record.eventId),
  });
  const addr = await server.start();
  t.after(() => server.close());

  assert.equal(addr.host, '127.0.0.1');
  assert.ok(addr.port > 0);
  const token = fs.readFileSync(tokenFilePath, 'utf8').trim();
  assert.ok(token.length >= 64);
  if (process.platform !== 'win32') {
    assert.equal(fs.statSync(tokenFilePath).mode & 0o777, 0o600);
  }

  const baseUrl = `http://${addr.host}:${addr.port}`;
  const authHeaders = {
    Authorization: `Bearer ${token}`,
    'Content-Type': 'application/json',
  };

  // Unauthorized without/with wrong token
  const unauthRes = await fetch(`${baseUrl}/v1/bindings`, { method: 'POST', body: '{}' });
  assert.equal(unauthRes.status, 401);
  const badAuthRes = await fetch(`${baseUrl}/v1/bindings`, {
    method: 'POST',
    headers: { Authorization: 'Bearer wrong-token', 'Content-Type': 'application/json' },
    body: '{}',
  });
  assert.equal(badAuthRes.status, 401);

  // Oversized payload > 64 KiB -> 413
  const hugeRes = await fetch(`${baseUrl}/v1/wakeup`, {
    method: 'POST',
    headers: authHeaders,
    body: JSON.stringify({ padding: 'x'.repeat(70 * 1024) }),
  });
  assert.equal(hugeRes.status, 413);

  // Register binding
  const regRes = await fetch(`${baseUrl}/v1/bindings`, {
    method: 'POST',
    headers: authHeaders,
    body: JSON.stringify({
      bindingId: 'b-peek',
      sessionKey: 'cc_user:peek_u1',
      topic: 'p2p_1',
      source: 'cluster_watcher',
    }),
  });
  assert.equal(regRes.status, 201);

  // Read-only status polling MUST NOT bump session.lastActiveAt or load absent sessions
  const statusRes = await fetch(`${baseUrl}/v1/bindings/b-peek/status`, {
    headers: { Authorization: `Bearer ${token}` },
  });
  assert.equal(statusRes.status, 200);
  const statusBody = await statusRes.json() as any;
  assert.equal(statusBody.ok, true);
  assert.equal(statusBody.session.loaded, true);
  assert.equal(session.lastActiveAt, frozenLastActive);
  assert.equal(manager.peek('cc_user:never_created'), undefined);

  // Accept wakeup -> 202
  const w1 = await fetch(`${baseUrl}/v1/wakeup`, {
    method: 'POST',
    headers: authHeaders,
    body: JSON.stringify({
      bindingId: 'b-peek',
      eventId: 'e-1',
      summary: 'Job done',
      prompt: 'Analyze outputs.',
    }),
  });
  assert.equal(w1.status, 202);
  const w1Body = await w1.json() as any;
  assert.equal(w1Body.duplicate, false);
  assert.deepEqual(acceptedEvents, ['e-1']);

  // Duplicate -> 202 duplicate:true (does not re-fire callback)
  const w1Dup = await fetch(`${baseUrl}/v1/wakeup`, {
    method: 'POST',
    headers: authHeaders,
    body: JSON.stringify({
      bindingId: 'b-peek',
      eventId: 'e-1',
      summary: 'Job done',
      prompt: 'Analyze outputs.',
    }),
  });
  assert.equal(w1Dup.status, 202);
  assert.equal((await w1Dup.json() as any).duplicate, true);
  assert.deepEqual(acceptedEvents, ['e-1']);

  // Conflict -> 409
  const w1Conflict = await fetch(`${baseUrl}/v1/wakeup`, {
    method: 'POST',
    headers: authHeaders,
    body: JSON.stringify({
      bindingId: 'b-peek',
      eventId: 'e-1',
      summary: 'Different summary',
      prompt: 'Different prompt',
    }),
  });
  assert.equal(w1Conflict.status, 409);

  // Revoke -> 200, then wakeup -> 410 Gone
  const delRes = await fetch(`${baseUrl}/v1/bindings/b-peek`, {
    method: 'DELETE',
    headers: { Authorization: `Bearer ${token}` },
  });
  assert.equal(delRes.status, 200);
  const afterDel = await fetch(`${baseUrl}/v1/wakeup`, {
    method: 'POST',
    headers: authHeaders,
    body: JSON.stringify({
      bindingId: 'b-peek',
      eventId: 'e-2',
      summary: 'Too late',
      prompt: 'Should be 410',
    }),
  });
  assert.equal(afterDel.status, 410);
});

test('AgentSession.handleExternalWakeup opens a fresh root credit task after completed, detaches ALS, skips memory branch, and defers on paused/running', async (t) => {
  const actions: Array<{ action: string; task_id: string }> = [];
  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', chunk => chunks.push(chunk));
    req.on('end', () => {
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
      actions.push({ action: body.action, task_id: body.task_id });
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        enabled: true,
        allowed: true,
        task_id: body.task_id,
        state: body.action === 'finish' ? 'completed' : 'running',
        spendable_units: 10,
        debt_units: 0,
      }));
    });
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());
  const port = (server.address() as any).port;

  const creditConfig = {
    catsCoRelay: true,
    apiUrl: `http://127.0.0.1:${port}/v1`,
    apiKey: 'cc-test-key',
    model: 'test-model',
  };

  let startMemoryBranchCalls = 0;
  let observedSources: string[] = [];
  const sessionKey = `cc_group:wakeup-credit-${randomUUID()}`;
  const aiService = new AIService(creditConfig as any);
  (aiService as any).chatStream = async () => ({
    text: 'turn-ok',
    toolCalls: [],
    stopReason: 'end_turn',
    usage: { promptTokens: 5, completionTokens: 3, totalTokens: 8 },
  });

  const session = new AgentSession(sessionKey, createStubServices(aiService));
  const origStartMemory = (session as any).turnController.startEpisodeMemoryRuntime.bind((session as any).turnController);
  (session as any).turnController.startEpisodeMemoryRuntime = (...args: any[]) => {
    startMemoryBranchCalls += 1;
    return origStartMemory(...args);
  };
  t.after(() => {
    SessionStore.getInstance().deleteSession(sessionKey);
  });

  // 1. Initial user turn completes credit task #1
  const first = await session.handleMessage('submit cluster job');
  assert.equal(first.taskOutcome, 'completed');
  assert.equal(startMemoryBranchCalls, 1);
  const firstTaskId = actions.find(a => a.action === 'start')?.task_id;
  assert.ok(firstTaskId);
  assert.equal(
    actions.filter(a => a.task_id === firstTaskId && (a.action === 'start' || a.action === 'finish')).map(a => a.action).join(','),
    'start,finish',
  );
  assert.equal((session as any).creditTask?.snapshot?.state, 'completed');

  // 2. External wakeup runs inside an outer ALS credit task scope -> MUST detach & start fresh root credit task #2
  const outerTask = new CreditTaskRuntime(creditConfig as any);
  const wakeupRes = await outerTask.run(async () => {
    assert.equal(currentCreditTask(), outerTask);
    return session.handleExternalWakeup('Cluster job finished cleanly.', {
      source: 'cluster_watcher',
    });
  });
  assert.equal(wakeupRes.status, 'executed');
  if (wakeupRes.status === 'executed') {
    assert.equal(wakeupRes.result.taskOutcome, 'completed');
  }
  const startTaskIds = actions.filter(a => a.action === 'start').map(a => a.task_id);
  assert.equal(startTaskIds.length, 2);
  assert.notEqual(startTaskIds[1], firstTaskId);
  assert.notEqual(startTaskIds[1], outerTask.snapshot.taskId);
  assert.equal(
    actions.filter(a => a.task_id === startTaskIds[1] && (a.action === 'start' || a.action === 'finish')).map(a => a.action).join(','),
    'start,finish',
  );
  // Memory branch was skipped for external wakeup (still 1 from initial user turn)
  assert.equal(startMemoryBranchCalls, 1);
  // Persisted message carries external_wakeup runtime observation tag
  observedSources = (session as any).messages
    .filter((m: any) => m.runtimeObservationSource)
    .map((m: any) => m.runtimeObservationSource);
  assert.ok(observedSources.includes('external_wakeup:cluster_watcher'));

  // 3. When credit task is paused, handleExternalWakeup defers WITHOUT clobbering or parking it
  const pausedTask = new CreditTaskRuntime(creditConfig as any);
  pausedTask.pause('quota_exhausted');
  (session as any).creditTask = pausedTask;
  const pausedRes = await session.handleExternalWakeup('Should defer while paused', { source: 'cluster_watcher' });
  assert.equal(pausedRes.status, 'deferred_paused');
  assert.equal((session as any).creditTask, pausedTask);
  assert.equal(pausedTask.snapshot.state, 'paused');
  // 平台回执靠这个判据决定「不唤醒、直接投摘要」，所以要能随状态收放：
  // 暂停或结算未完成时为 true，恢复执行后必须回到 false。
  assert.equal(session.isCreditTaskPaused(), true);
  pausedTask.snapshot.state = 'running';
  pausedTask.snapshot.finishPending = true;
  assert.equal(session.isCreditTaskPaused(), true);
  pausedTask.snapshot.finishPending = false;
  assert.equal(session.isCreditTaskPaused(), false);

  // 4. When credit task is running, handleExternalWakeup defers as deferred_busy
  const runningTask = new CreditTaskRuntime(creditConfig as any);
  runningTask.snapshot.state = 'running';
  (session as any).creditTask = runningTask;
  const runningRes = await session.handleExternalWakeup('Should defer while running', { source: 'cluster_watcher' });
  assert.equal(runningRes.status, 'deferred_busy');
});

test('CatsCompanyBot defers wakeups while busy, revokes on stop/clear, never writes interrupted-turn markers, and drains cleanly on destroy', async (t) => {
  const dir = makeTempDir('xiaoba-bot-wakeup-');
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const storeFilePath = path.join(dir, 'wakeup.json');
  const tokenFilePath = path.join(dir, 'control.token');
  const { bot, replies } = createFakeBotHarness(storeFilePath, tokenFilePath);
  t.after(async () => {
    await bot.destroy().catch(() => undefined);
  });
  await bot.startLocalControlIfConfigured();
  const addr = bot.getLocalControlAddress();
  assert.ok(addr);
  const token = fs.readFileSync(tokenFilePath, 'utf8').trim();
  const baseUrl = `http://${addr.host}:${addr.port}`;
  const headers = { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' };

  const topic = `grp_bio_${randomUUID().slice(0, 8)}`;
  const sessionKey = `cc_group:${topic}`;
  const session = bot.sessionManager.getOrCreate(sessionKey);
  t.after(() => {
    SessionStore.getInstance().deleteSession(sessionKey);
  });

  let modelInvocations = 0;
  let releaseTurnGate: (() => void) | null = null;
  session.handleExternalWakeup = async (prompt: string) => {
    modelInvocations += 1;
    if (releaseTurnGate) {
      await new Promise<void>(resolve => {
        const prev = releaseTurnGate!;
        releaseTurnGate = () => {
          prev();
          resolve();
        };
      });
    }
    return {
      status: 'executed',
      result: { text: `ACK:${prompt}`, visibleToUser: true, taskOutcome: 'completed' },
    };
  };

  // Register binding
  const reg = await fetch(`${baseUrl}/v1/bindings`, {
    method: 'POST',
    headers,
    body: JSON.stringify({ bindingId: 'bio-run-1', sessionKey, topic, source: 'cluster_watcher' }),
  });
  assert.equal(reg.status, 201);

  // Hold session execution reservation (simulate active user turn)
  assert.equal(bot.tryReserveSessionExecution(sessionKey, session), true);

  const w1 = await fetch(`${baseUrl}/v1/wakeup`, {
    method: 'POST',
    headers,
    body: JSON.stringify({
      bindingId: 'bio-run-1',
      eventId: 'evt-busy-1',
      summary: 'Stage finished while busy',
      prompt: 'stage-1-ready',
    }),
  });
  assert.equal(w1.status, 202);

  // Wait briefly: must stay deferred while reserved
  await new Promise(r => setTimeout(r, 60));
  assert.equal(modelInvocations, 0);
  assert.equal(bot.getWakeupStore().getBindingCounts('bio-run-1').deferred, 1);

  // Release session execution -> WakeupDispatcher delivers automatically once idle
  bot.releaseSessionExecution(sessionKey);
  await waitUntil(() => replies.length === 1);
  assert.equal(replies[0].topic, topic);
  assert.equal(replies[0].text, 'ACK:stage-1-ready');
  assert.equal(bot.getWakeupStore().getBindingCounts('bio-run-1').delivered, 1);

  // Simulate stop_task revocation -> permanently revokes binding and blocks future wakeups
  const fakeTask = { runID: 'run-stop-1', topic, finished: false };
  bot.acceptTaskControlStop(sessionKey, fakeTask, { streamId: 'req-1', runId: 'run-stop-1', command: 'stop' });
  await bot.getWakeupStore().flush();
  assert.equal(bot.getWakeupStore().getBinding('bio-run-1')?.status, 'revoked');
  assert.equal(bot.getWakeupStore().getBinding('bio-run-1')?.revokeReason, 'stop_task');

  const blockedAfterStop = await fetch(`${baseUrl}/v1/wakeup`, {
    method: 'POST',
    headers,
    body: JSON.stringify({
      bindingId: 'bio-run-1',
      eventId: 'evt-after-stop',
      summary: 'Should fail',
      prompt: 'nope',
    }),
  });
  assert.equal(blockedAfterStop.status, 410);

  // Rebind new binding, start an in-flight wakeup, then trigger destroy():
  // verify NO interrupted-turn marker is written for external wakeups!
  const reg2 = await fetch(`${baseUrl}/v1/bindings`, {
    method: 'POST',
    headers,
    body: JSON.stringify({ bindingId: 'bio-run-2', sessionKey, topic, source: 'cluster_watcher', rebind: true }),
  });
  assert.equal(reg2.status, 201);

  let inFlightStarted = false;
  let releaseInFlight!: () => void;
  session.handleExternalWakeup = async () => {
    inFlightStarted = true;
    await new Promise<void>(resolve => { releaseInFlight = resolve; });
    return {
      status: 'executed',
      result: { text: 'late-shutdown-reply', visibleToUser: true, taskOutcome: 'cancelled' },
    };
  };

  const w2 = await fetch(`${baseUrl}/v1/wakeup`, {
    method: 'POST',
    headers,
    body: JSON.stringify({
      bindingId: 'bio-run-2',
      eventId: 'evt-shutdown-1',
      summary: 'Running when shutdown hits',
      prompt: 'in-flight',
    }),
  });
  assert.equal(w2.status, 202);
  await waitUntil(() => inFlightStarted);

  const destroyPromise = bot.destroy();
  // Release in-flight turn shortly after destroy starts
  setTimeout(() => releaseInFlight(), 30);
  await destroyPromise;

  // Verify no interrupted-turn recovery marker was created for this external wakeup session,
  // using both runtimeState inspection and collectInterruptedTurns with a positive control.
  const stateDir = PathResolver.getDataPath('session-state');
  const controlKey = `cc_group:grp_ctrl_${randomUUID().slice(0, 8)}`;
  markInterruptedTurn(controlKey, { topic: controlKey.slice('cc_group:'.length), reason: 'sigterm' });
  t.after(() => SessionStore.getInstance().deleteSession(controlKey));
  assert.equal(SessionStore.getInstance().loadRuntimeState(sessionKey).interruptedTurn, undefined);
  const interrupted = collectInterruptedTurns({ stateDir, maxAgeMs: 24 * 60 * 60 * 1000, maxAttempts: 2 });
  assert.equal(interrupted.some(item => item.sessionKey === controlKey), true);
  assert.equal(interrupted.some(item => item.sessionKey === sessionKey), false);
  // Local control server is stopped
  assert.equal(bot.getLocalControlAddress(), null);
});

test('PR-2 P1 regressions: route validation, transactional write rollback, tombstone pruning, shared stop, queued user drain, failure mapping, and crash dedupe', async (t) => {
  const dir = makeTempDir('xiaoba-wakeup-p1-');
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  // P1-7: Revoked bindingId tombstone survives maxStoredBindings pruning across restart
  const pruneStorePath = path.join(dir, 'prune.json');
  const pruneStore = new WakeupStore({ filePath: pruneStorePath, maxActiveBindings: 2, maxStoredBindings: 2 });
  await pruneStore.registerBinding({ bindingId: 'old-revoked', sessionKey: 'cc_group:grp_p1', topic: 'grp_p1', source: 'watcher' });
  await pruneStore.revokeBinding('old-revoked', 'stop_task');
  await pruneStore.registerBinding({ bindingId: 'new-1', sessionKey: 'cc_group:grp_p2', topic: 'grp_p2', source: 'watcher' });
  await pruneStore.registerBinding({ bindingId: 'new-2', sessionKey: 'cc_group:grp_p3', topic: 'grp_p3', source: 'watcher' });
  assert.equal(pruneStore.getBinding('old-revoked'), undefined);
  const reloadedPrune = new WakeupStore({ filePath: pruneStorePath, maxActiveBindings: 2, maxStoredBindings: 2 });
  const reactivatePruned = await reloadedPrune.registerBinding({
    bindingId: 'old-revoked',
    sessionKey: 'cc_group:grp_p1',
    topic: 'grp_p1',
    source: 'watcher',
  });
  assert.equal(reactivatePruned.outcome, 'revoked_conflict');

  // P1-5: Disk write failure rolls back in-memory draft so retry succeeds and does NOT falsely return duplicate
  const txStorePath = path.join(dir, 'tx.json');
  const txStore = new WakeupStore({ filePath: txStorePath });
  await txStore.registerBinding({ bindingId: 'b-tx', sessionKey: 'cc_group:grp_tx', topic: 'grp_tx', source: 'watcher' });
  const origPersist = (txStore as any).persistStateToDiskSync.bind(txStore);
  let failOnce = true;
  (txStore as any).persistStateToDiskSync = (draft: any) => {
    if (failOnce) {
      failOnce = false;
      throw new Error('ENOSPC simulated');
    }
    return origPersist(draft);
  };
  await assert.rejects(
    () => txStore.enqueueWakeup({ bindingId: 'b-tx', eventId: 'evt-tx-1', summary: 's', prompt: 'p' }),
    /ENOSPC/,
  );
  assert.equal(txStore.listInbox('b-tx').length, 0);
  const retryAccepted = await txStore.enqueueWakeup({ bindingId: 'b-tx', eventId: 'evt-tx-1', summary: 's', prompt: 'p' });
  assert.equal(retryAccepted.outcome, 'accepted');

  // Bot-level tests: P1-1, P1-2, P1-3, P1-4, P1-6
  const botStorePath = path.join(dir, 'bot-p1.json');
  const botTokenPath = path.join(dir, 'bot-p1.token');
  const { bot, replies, taskStatuses } = createFakeBotHarness(botStorePath, botTokenPath);
  bot.botUid = 'usr43';
  t.after(async () => {
    await bot.destroy().catch(() => undefined);
  });
  await bot.startLocalControlIfConfigured();
  const addr = bot.getLocalControlAddress();
  assert.ok(addr);
  const token = fs.readFileSync(botTokenPath, 'utf8').trim();
  const baseUrl = `http://${addr.host}:${addr.port}`;
  const headers = { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' };

  // P1-3: Cross-session route mismatch rejected with 400
  const badRoute = await fetch(`${baseUrl}/v1/bindings`, {
    method: 'POST',
    headers,
    body: JSON.stringify({
      bindingId: 'bad-route',
      sessionKey: 'cc_group:grp_A',
      topic: 'grp_B',
      source: 'cluster_watcher',
    }),
  });
  assert.equal(badRoute.status, 400);
  assert.equal((await badRoute.json() as any).code, 'INVALID_BINDING_ROUTE');

  // P1-2: Shared stopSessionExecution revokes binding even when session is NOT loaded in memory
  const stopTopic = `grp_stop_${randomUUID().slice(0, 8)}`;
  const stopSessionKey = `cc_group:${stopTopic}`;
  const regStop = await fetch(`${baseUrl}/v1/bindings`, {
    method: 'POST',
    headers,
    body: JSON.stringify({ bindingId: 'bind-stop-unloaded', sessionKey: stopSessionKey, topic: stopTopic, source: 'cluster_watcher' }),
  });
  assert.equal(regStop.status, 201);
  assert.equal(bot.sessionManager.peek(stopSessionKey), undefined);
  bot.stopSessionExecution(stopSessionKey, { keepMemory: true });
  await bot.getWakeupStore().flush();
  assert.equal(bot.getWakeupStore().getBinding('bind-stop-unloaded')?.status, 'revoked');

  // P1-1: User message queued during active wakeup drains automatically when wakeup ends
  const drainTopic = `grp_drain_${randomUUID().slice(0, 8)}`;
  const drainKey = `cc_group:${drainTopic}`;
  const drainSession = bot.sessionManager.getOrCreate(drainKey);
  t.after(() => SessionStore.getInstance().deleteSession(drainKey));

  let drainedUserCount = 0;
  bot.drainMessageQueue = async (key: string) => {
    if (key === drainKey && (bot.messageQueue.get(key)?.length ?? 0) > 0) {
      drainedUserCount += bot.messageQueue.get(key).length;
      bot.messageQueue.delete(key);
    }
  };

  let wakeupInProgress!: () => void;
  const wakeupStartedPromise = new Promise<void>(r => { wakeupInProgress = r; });
  let finishWakeup!: () => void;
  const finishWakeupPromise = new Promise<void>(r => { finishWakeup = r; });

  drainSession.handleExternalWakeup = async () => {
    wakeupInProgress();
    await finishWakeupPromise;
    return { status: 'executed', result: { text: 'wakeup-done', visibleToUser: true, taskOutcome: 'completed' } };
  };

  const regDrain = await fetch(`${baseUrl}/v1/bindings`, {
    method: 'POST',
    headers,
    body: JSON.stringify({ bindingId: 'bind-drain', sessionKey: drainKey, topic: drainTopic, source: 'cluster_watcher' }),
  });
  assert.equal(regDrain.status, 201);

  await fetch(`${baseUrl}/v1/wakeup`, {
    method: 'POST',
    headers,
    body: JSON.stringify({ bindingId: 'bind-drain', eventId: 'evt-drain', summary: 's', prompt: 'run' }),
  });
  await wakeupStartedPromise;
  // Queue a human message while wakeup holds the session
  bot.messageQueue.set(drainKey, [{ topic: drainTopic, text: 'human followup', source: 'user' }]);
  finishWakeup();
  await waitUntil(() => drainedUserCount === 1);
  assert.equal(drainedUserCount, 1);

  // P1-6: Model failure, reply failure, and silent completion map accurately
  drainSession.handleExternalWakeup = async () => ({
    status: 'executed',
    result: { text: 'error text', visibleToUser: true, taskOutcome: 'failed' },
  });
  await fetch(`${baseUrl}/v1/wakeup`, {
    method: 'POST',
    headers,
    body: JSON.stringify({ bindingId: 'bind-drain', eventId: 'evt-model-fail', summary: 's', prompt: 'fail' }),
  });
  await waitUntil(() => bot.getWakeupStore().getBindingCounts('bind-drain').failed === 1);

  const origReply = bot.sender.reply;
  bot.sender.reply = async () => { throw new Error('network down'); };
  drainSession.handleExternalWakeup = async () => ({
    status: 'executed',
    result: { text: 'must deliver', visibleToUser: true, taskOutcome: 'completed' },
  });
  await fetch(`${baseUrl}/v1/wakeup`, {
    method: 'POST',
    headers,
    body: JSON.stringify({ bindingId: 'bind-drain', eventId: 'evt-reply-fail', summary: 's', prompt: 'reply-fail' }),
  });
  await waitUntil(() => bot.getWakeupStore().getBindingCounts('bind-drain').failed === 2);
  bot.sender.reply = origReply;

  // Silent completion -> task completed + inbox delivered
  const beforeStatuses = taskStatuses.length;
  drainSession.handleExternalWakeup = async () => ({
    status: 'executed',
    result: { text: '', visibleToUser: false, taskOutcome: 'completed' },
  });
  await fetch(`${baseUrl}/v1/wakeup`, {
    method: 'POST',
    headers,
    body: JSON.stringify({ bindingId: 'bind-drain', eventId: 'evt-silent-ok', summary: 's', prompt: 'silent' }),
  });
  await waitUntil(() => bot.getWakeupStore().getBindingCounts('bind-drain').delivered === 2);
  const silentTerminal = taskStatuses.slice(beforeStatuses).find((s: any) => s.status?.state === 'completed');
  assert.ok(silentTerminal);

  // P1-4: Already-persisted wakeupRecordId skips duplicate model execution after crash recovery
  let dedupeExecs = 0;
  drainSession.handleExternalWakeup = async () => {
    dedupeExecs += 1;
    return { status: 'executed', result: { text: 'should not run', visibleToUser: true, taskOutcome: 'completed' } };
  };
  const dedupeRes = await bot.getWakeupStore().enqueueWakeup({
    bindingId: 'bind-drain',
    eventId: 'evt-crash-dedupe',
    summary: 'already saved before crash',
    prompt: 'no replay',
  });
  assert.equal(dedupeRes.outcome, 'accepted');
  if (dedupeRes.outcome === 'accepted') {
    (drainSession as any).messages.push({
      role: 'user',
      content: 'no replay',
      __runtimeObservation: true,
      __wakeupRecordId: dedupeRes.record.id,
    });
    const out = await bot.dispatchExternalWakeupRecord(dedupeRes.record);
    assert.deepEqual(out, { status: 'delivered' });
    assert.equal(dedupeExecs, 0);
  }
  assert.ok(replies.length >= 1);
});

test('WakeupDispatcher serializes per-session drains strictly in FIFO order across deferred retries', async (t) => {
  // Run multiple iterations to verify there is zero millisecond-race overtaking (N2).
  for (let round = 0; round < 10; round += 1) {
    const dir = makeTempDir(`xiaoba-dispatcher-${round}-`);
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const store = new WakeupStore({ filePath: path.join(dir, 'state.json') });
    await store.registerBinding({
      bindingId: 'b-disp',
      sessionKey: 'cc_user:disp1',
      topic: 'p2p_disp',
      source: 'cluster_watcher',
    });
    await store.enqueueWakeup({ bindingId: 'b-disp', eventId: 'd1', summary: 's1', prompt: 'p1' });
    await store.enqueueWakeup({ bindingId: 'b-disp', eventId: 'd2', summary: 's2', prompt: 'p2' });

    let attempts = 0;
    const delivered: string[] = [];
    const dispatcher = new WakeupDispatcher({
      store,
      isOperational: () => true,
      isSessionBlocked: () => false,
      defaultDeferRetryMs: 50,
      dispatchRecord: async (record) => {
        attempts += 1;
        if (attempts === 1) {
          return { status: 'deferred', retryDelayMs: 50, reason: 'busy_once' };
        }
        delivered.push(record.eventId);
        return { status: 'delivered' };
      },
    });
    t.after(() => dispatcher.stop());

    dispatcher.scheduleAllReady();
    await waitUntil(() => delivered.length === 2);
    assert.deepEqual(delivered, ['d1', 'd2'], `round ${round} violated FIFO order`);
    dispatcher.stop();
  }
});

test('Monday review regressions: bounded defer retries (P1), terminal eventId 409 (P2), preserve interrupted marker (P3), quota pause /resume recovery (P4), EADDRINUSE degrade (M5), and corrupt state backup (M6)', async (t) => {
  const dir = makeTempDir('xiaoba-wakeup-monday-');
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  // P1: Deferred records MUST stop after maxDeferrals (no unbounded retry loop)
  const deferStore = new WakeupStore({
    filePath: path.join(dir, 'defer-bounded.json'),
    maxDeferrals: 3,
  });
  await deferStore.registerBinding({
    bindingId: 'b-defer',
    sessionKey: 'cc_group:grp_defer_cap',
    topic: 'grp_defer_cap',
    source: 'cluster_watcher',
  });
  const deferEnq = await deferStore.enqueueWakeup({
    bindingId: 'b-defer',
    eventId: 'evt-defer-cap',
    summary: 'paused session',
    prompt: 'wait',
  });
  assert.equal(deferEnq.outcome, 'accepted');
  let deferCalls = 0;
  const deferDispatcher = new WakeupDispatcher({
    store: deferStore,
    isOperational: () => true,
    isSessionBlocked: () => false,
    defaultDeferRetryMs: 50,
    dispatchRecord: async () => {
      deferCalls += 1;
      return { status: 'deferred', retryDelayMs: 50, reason: 'credit_task_paused' };
    },
  });
  t.after(() => deferDispatcher.stop());
  deferDispatcher.scheduleAllReady();
  await waitUntil(() => deferStore.getBindingCounts('b-defer').failed === 1, 4000);
  await new Promise(r => setTimeout(r, 150));
  assert.equal(deferCalls, 3);
  if (deferEnq.outcome === 'accepted') {
    const rec = deferStore.getRecord(deferEnq.record.id);
    assert.equal(rec?.status, 'failed');
    assert.equal(rec?.attempts, 0);
    assert.equal(rec?.deferrals, 3);
    assert.match(rec?.lastError || '', /max_deferrals_exceeded/);
  }

  // P2: Re-submitting an eventId whose record ended in `failed` returns 409 EVENT_ID_TERMINAL (not 202)
  const p2TokenFile = path.join(dir, 'p2.token');
  const p2Server = new LocalControlServer({
    port: 0,
    store: deferStore,
    tokenFilePath: p2TokenFile,
  });
  const p2Addr = await p2Server.start();
  t.after(() => p2Server.close());
  const p2Token = fs.readFileSync(p2TokenFile, 'utf8').trim();
  const p2Retry = await fetch(`http://${p2Addr.host}:${p2Addr.port}/v1/wakeup`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${p2Token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      bindingId: 'b-defer',
      eventId: 'evt-defer-cap',
      summary: 'paused session',
      prompt: 'wait',
    }),
  });
  assert.equal(p2Retry.status, 409);
  const p2Body = await p2Retry.json() as any;
  assert.equal(p2Body.code, 'EVENT_ID_TERMINAL');
  assert.equal(p2Body.status, 'failed');
  assert.ok(p2Body.existingRecordId);

  // P3: External wakeup completion MUST preserve unrelated user interruptedTurn & manualReviewRequired markers
  const p3StorePath = path.join(dir, 'p3.json');
  const p3TokenPath = path.join(dir, 'p3.token');
  const { bot: p3Bot } = createFakeBotHarness(p3StorePath, p3TokenPath);
  t.after(async () => {
    await p3Bot.destroy().catch(() => undefined);
  });
  await p3Bot.startLocalControlIfConfigured();
  const p3Addr = p3Bot.getLocalControlAddress();
  assert.ok(p3Addr);
  const p3Tok = fs.readFileSync(p3TokenPath, 'utf8').trim();
  const p3Topic = `grp_preserve_${randomUUID().slice(0, 8)}`;
  const p3Key = `cc_group:${p3Topic}`;
  const p3Session = p3Bot.sessionManager.getOrCreate(p3Key);
  t.after(() => SessionStore.getInstance().deleteSession(p3Key));

  markInterruptedTurnManualReview(p3Key, { topic: p3Topic, reason: 'context_persistence_failed' });
  assert.equal(SessionStore.getInstance().loadRuntimeState(p3Key).interruptedTurn?.manualReviewRequired, true);

  p3Session.handleExternalWakeup = async () => ({
    status: 'executed',
    result: { text: 'wakeup-ok', visibleToUser: true, taskOutcome: 'completed' },
  });
  const p3Headers = { Authorization: `Bearer ${p3Tok}`, 'Content-Type': 'application/json' };
  await fetch(`http://${p3Addr.host}:${p3Addr.port}/v1/bindings`, {
    method: 'POST',
    headers: p3Headers,
    body: JSON.stringify({ bindingId: 'b-p3', sessionKey: p3Key, topic: p3Topic, source: 'cluster_watcher' }),
  });
  await fetch(`http://${p3Addr.host}:${p3Addr.port}/v1/wakeup`, {
    method: 'POST',
    headers: p3Headers,
    body: JSON.stringify({ bindingId: 'b-p3', eventId: 'evt-p3', summary: 'done', prompt: 'run' }),
  });
  await waitUntil(() => p3Bot.getWakeupStore().getBindingCounts('b-p3').delivered === 1);
  // Pre-existing user interruptedTurn marker MUST still exist intact
  const preservedState = SessionStore.getInstance().loadRuntimeState(p3Key);
  assert.equal(preservedState.interruptedTurn?.manualReviewRequired, true);
  assert.equal(preservedState.interruptedTurn?.reason, 'context_persistence_failed');

  // P4: Quota pause mid-wakeup MUST allow user `/resume` instead of deadlocking on manualResumeGuard='review'
  let allowRelayStatus = false;
  const relaySrv = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', chunk => chunks.push(chunk));
    req.on('end', () => {
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
      res.writeHead(200, { 'Content-Type': 'application/json' });
      if (body.action === 'status' && !allowRelayStatus) {
        res.end(JSON.stringify({
          enabled: true,
          allowed: false,
          task_id: body.task_id,
          state: 'paused',
          reason: 'quota_exhausted',
          spendable_units: 0,
          debt_units: 1,
        }));
        return;
      }
      res.end(JSON.stringify({
        enabled: true,
        allowed: true,
        task_id: body.task_id,
        state: body.action === 'finish' ? 'completed' : 'running',
        spendable_units: 10,
        debt_units: 0,
      }));
    });
  });
  await new Promise<void>(resolve => relaySrv.listen(0, '127.0.0.1', resolve));
  t.after(() => relaySrv.close());
  const relayPort = (relaySrv.address() as any).port;
  const p4Key = `cc_group:grp_quota_${randomUUID().slice(0, 8)}`;
  const p4Ai = new AIService({
    catsCoRelay: true,
    apiUrl: `http://127.0.0.1:${relayPort}/v1`,
    apiKey: 'cc-test-key',
    model: 'test-model',
  } as any);
  (p4Ai as any).chatStream = async () => ({
    text: 'resumed-ok',
    toolCalls: [],
    stopReason: 'end_turn',
    usage: { promptTokens: 4, completionTokens: 2, totalTokens: 6 },
  });
  const p4Session = new AgentSession(p4Key, createStubServices(p4Ai));
  t.after(() => SessionStore.getInstance().deleteSession(p4Key));

  const pausedWakeup = await p4Session.handleExternalWakeup('cluster done', { source: 'cluster_watcher' });
  assert.equal(pausedWakeup.status, 'executed');
  assert.equal((p4Session as any).creditTask?.snapshot?.state, 'paused');
  assert.equal((p4Session as any).creditTask?.snapshot?.manualResumeGuard, undefined);
  assert.equal((p4Session as any).creditTask?.snapshot?.pendingInput, undefined);

  // Credits restored -> user runs `/resume` -> MUST succeed (not deadlocked!)
  allowRelayStatus = true;
  const resumeRes = await p4Session.handleCommand('resume', []);
  assert.equal(resumeRes.handled, true);
  assert.equal((p4Session as any).creditTask?.snapshot?.state, 'completed');

  // M5: Occupied port degrades gracefully without throwing or leaving half-initialized wakeupStore
  const blocker = createServer((_req, res) => { res.end('busy'); });
  await new Promise<void>(resolve => blocker.listen(0, '127.0.0.1', resolve));
  t.after(() => blocker.close());
  const occupiedPort = (blocker.address() as any).port;
  const { bot: m5Bot } = createFakeBotHarness(path.join(dir, 'm5.json'), path.join(dir, 'm5.token'));
  m5Bot.localControlConfig = {
    enabled: true,
    port: occupiedPort,
    storeFilePath: path.join(dir, 'm5.json'),
    tokenFilePath: path.join(dir, 'm5.token'),
  };
  t.after(async () => {
    await m5Bot.destroy().catch(() => undefined);
  });
  await m5Bot.startLocalControlIfConfigured();
  assert.equal(m5Bot.getLocalControlAddress(), null);
  assert.equal(m5Bot.getWakeupStore(), undefined);

  // M6: Corrupt state.json is moved aside as *.corrupt-* backup instead of silently wiped
  const corruptPath = path.join(dir, 'corrupt-state.json');
  fs.writeFileSync(corruptPath, '{not valid json', 'utf8');
  const recoveredStore = new WakeupStore({ filePath: corruptPath });
  assert.deepEqual(recoveredStore.listBindings(), []);
  const backups = fs.readdirSync(dir).filter(f => f.startsWith('corrupt-state.json.corrupt-'));
  assert.equal(backups.length, 1);
  assert.equal(fs.readFileSync(path.join(dir, backups[0]), 'utf8'), '{not valid json');
});

test('Monday round-2 regressions: busy deferrals do not burn dispatch attempts & wake immediately on idle (N1), strict head-of-line FIFO (N2), and revoked 410 precedes terminal_duplicate 409 (N3)', async (t) => {
  const dir = makeTempDir('xiaoba-wakeup-monday-r2-');
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  // N1a: Repeated temporary deferrals (> maxDispatchAttempts) do NOT fail the event and leave attempts === 0
  const n1Store = new WakeupStore({
    filePath: path.join(dir, 'n1.json'),
    maxDispatchAttempts: 2,
    maxDeferrals: 10,
  });
  await n1Store.registerBinding({
    bindingId: 'b-n1',
    sessionKey: 'cc_group:grp_n1',
    topic: 'grp_n1',
    source: 'cluster_watcher',
  });
  const n1Enq = await n1Store.enqueueWakeup({
    bindingId: 'b-n1',
    eventId: 'evt-long-busy',
    summary: 'stage done during long turn',
    prompt: 'proceed',
  });
  assert.equal(n1Enq.outcome, 'accepted');
  for (let i = 0; i < 6; i += 1) {
    const claimed = await n1Store.claimNextReadyForSession('cc_group:grp_n1', Date.now(), { ignoreBackoff: true });
    assert.ok(claimed, `iteration ${i} should claim`);
    const deferred = await n1Store.markDeferred(claimed.id, 50, 'execution_reserved');
    assert.equal(deferred?.status, 'deferred');
    assert.equal(deferred?.attempts, 0);
    assert.equal(deferred?.deferrals, i + 1);
  }
  const finalClaim = await n1Store.claimNextReadyForSession('cc_group:grp_n1', Date.now(), { ignoreBackoff: true });
  assert.ok(finalClaim);
  assert.equal(finalClaim.attempts, 1);
  await n1Store.markDelivered(finalClaim.id);
  assert.equal(n1Store.getBindingCounts('b-n1').delivered, 1);

  // N1b: Real bot path - long backoff (5000ms) is bypassed immediately once user turn releases session execution
  const n1BotStorePath = path.join(dir, 'n1-bot.json');
  const n1BotTokenPath = path.join(dir, 'n1-bot.token');
  const { bot: n1Bot, replies: n1Replies } = createFakeBotHarness(n1BotStorePath, n1BotTokenPath);
  n1Bot.localControlConfig = {
    enabled: true,
    port: 0,
    storeFilePath: n1BotStorePath,
    tokenFilePath: n1BotTokenPath,
    deferRetryMs: 5000,
    maxDispatchAttempts: 2,
    maxDeferrals: 120,
  };
  t.after(async () => {
    await n1Bot.destroy().catch(() => undefined);
  });
  await n1Bot.startLocalControlIfConfigured();
  const n1Addr = n1Bot.getLocalControlAddress();
  assert.ok(n1Addr);
  const n1Token = fs.readFileSync(n1BotTokenPath, 'utf8').trim();
  const n1Headers = { Authorization: `Bearer ${n1Token}`, 'Content-Type': 'application/json' };
  const n1Topic = `grp_n1_bot_${randomUUID().slice(0, 8)}`;
  const n1Key = `cc_group:${n1Topic}`;
  const n1Session = n1Bot.sessionManager.getOrCreate(n1Key);
  t.after(() => SessionStore.getInstance().deleteSession(n1Key));
  n1Session.handleExternalWakeup = async () => ({
    status: 'executed',
    result: { text: 'woke-immediately', visibleToUser: true, taskOutcome: 'completed' },
  });

  await fetch(`http://${n1Addr.host}:${n1Addr.port}/v1/bindings`, {
    method: 'POST',
    headers: n1Headers,
    body: JSON.stringify({ bindingId: 'b-n1-bot', sessionKey: n1Key, topic: n1Topic, source: 'cluster_watcher' }),
  });
  // Hold session busy so the wakeup enters a 5000ms deferred backoff
  assert.equal(n1Bot.tryReserveSessionExecution(n1Key, n1Session), true);
  await fetch(`http://${n1Addr.host}:${n1Addr.port}/v1/wakeup`, {
    method: 'POST',
    headers: n1Headers,
    body: JSON.stringify({ bindingId: 'b-n1-bot', eventId: 'evt-immediate-idle', summary: 's', prompt: 'p' }),
  });
  await waitUntil(() => n1Bot.getWakeupStore().getBindingCounts('b-n1-bot').deferred === 1);
  // Release session after 40ms -> must wake well before the 5000ms backoff expires
  const releaseStart = Date.now();
  n1Bot.releaseSessionExecution(n1Key);
  await waitUntil(() => n1Replies.length === 1, 1500);
  assert.ok(Date.now() - releaseStart < 1500, 'Expected immediate wakeup on session idle without waiting 5s backoff');
  assert.equal(n1Replies[0].text, 'woke-immediately');

  // N1c: Env config parsing exposes deferRetryMs, maxDeferrals, maxDispatchAttempts and rejects invalid values
  const parsedEnv = resolveLocalControlEnvConfig({
    XIAOBA_LOCAL_CONTROL_PORT: '19001',
    XIAOBA_WAKEUP_DEFER_RETRY_MS: '2500',
    XIAOBA_WAKEUP_MAX_DEFERRALS: '240',
    XIAOBA_WAKEUP_MAX_DISPATCH_ATTEMPTS: '8',
  });
  assert.equal(parsedEnv.enabled, true);
  assert.equal(parsedEnv.deferRetryMs, 2500);
  assert.equal(parsedEnv.maxDeferrals, 240);
  assert.equal(parsedEnv.maxDispatchAttempts, 8);
  assert.throws(() => resolveLocalControlEnvConfig({
    XIAOBA_LOCAL_CONTROL_PORT: '19001',
    XIAOBA_WAKEUP_MAX_DEFERRALS: '0',
  }), /Invalid XIAOBA_WAKEUP_MAX_DEFERRALS/);
  assert.throws(() => resolveLocalControlEnvConfig({
    XIAOBA_LOCAL_CONTROL_PORT: '19001',
    XIAOBA_WAKEUP_DEFER_RETRY_MS: '10',
  }), /Invalid XIAOBA_WAKEUP_DEFER_RETRY_MS/);

  // N2: Strict per-session FIFO — a pending d2 MUST NOT overtake a deferred head-of-line d1
  const fifoStore = new WakeupStore({ filePath: path.join(dir, 'fifo.json') });
  await fifoStore.registerBinding({
    bindingId: 'b-fifo',
    sessionKey: 'cc_group:grp_fifo',
    topic: 'grp_fifo',
    source: 'cluster_watcher',
  });
  await fifoStore.enqueueWakeup({ bindingId: 'b-fifo', eventId: 'stage-1', summary: 's1', prompt: 'p1' });
  await fifoStore.enqueueWakeup({ bindingId: 'b-fifo', eventId: 'stage-2', summary: 's2', prompt: 'p2' });
  const c1 = await fifoStore.claimNextReadyForSession('cc_group:grp_fifo');
  assert.equal(c1?.eventId, 'stage-1');
  const d1 = await fifoStore.markDeferred(c1!.id, 5000, 'busy');
  assert.equal(d1?.status, 'deferred');
  const beforeDue = (d1!.nextAttemptAt!) - 100;
  assert.deepEqual(fifoStore.listSessionsWithReadyInbox(beforeDue), []);
  assert.equal(await fifoStore.claimNextReadyForSession('cc_group:grp_fifo', beforeDue), undefined);
  const afterDue = (d1!.nextAttemptAt!) + 10;
  assert.deepEqual(fifoStore.listSessionsWithReadyInbox(afterDue), ['cc_group:grp_fifo']);
  const c1Retry = await fifoStore.claimNextReadyForSession('cc_group:grp_fifo', afterDue);
  assert.equal(c1Retry?.eventId, 'stage-1');
  await fifoStore.markDelivered(c1Retry!.id);
  const c2 = await fifoStore.claimNextReadyForSession('cc_group:grp_fifo', afterDue);
  assert.equal(c2?.eventId, 'stage-2');

  // N3: Revoked binding MUST return 410 BINDING_REVOKED even when re-submitting a previously dropped_revoked eventId
  const n3Store = new WakeupStore({ filePath: path.join(dir, 'n3.json') });
  const n3TokenFile = path.join(dir, 'n3.token');
  const n3Server = new LocalControlServer({ port: 0, store: n3Store, tokenFilePath: n3TokenFile });
  const n3Addr = await n3Server.start();
  t.after(() => n3Server.close());
  const n3Token = fs.readFileSync(n3TokenFile, 'utf8').trim();
  const n3Headers = { Authorization: `Bearer ${n3Token}`, 'Content-Type': 'application/json' };
  const n3Base = `http://${n3Addr.host}:${n3Addr.port}`;
  await fetch(`${n3Base}/v1/bindings`, {
    method: 'POST',
    headers: n3Headers,
    body: JSON.stringify({ bindingId: 'b-n3', sessionKey: 'cc_group:grp_n3', topic: 'grp_n3', source: 'cluster_watcher' }),
  });
  const n3First = await fetch(`${n3Base}/v1/wakeup`, {
    method: 'POST',
    headers: n3Headers,
    body: JSON.stringify({ bindingId: 'b-n3', eventId: 'evt-rev-same', summary: 's', prompt: 'p' }),
  });
  assert.equal(n3First.status, 202);
  // Revoke binding (marks evt-rev-same as dropped_revoked)
  await n3Store.revokeBinding('b-n3', 'stop_task');
  assert.equal(n3Store.getBindingCounts('b-n3').droppedRevoked, 1);
  // Re-submitting the SAME eventId must immediately get 410 BINDING_REVOKED (not 409 EVENT_ID_TERMINAL)
  const n3RetrySame = await fetch(`${n3Base}/v1/wakeup`, {
    method: 'POST',
    headers: n3Headers,
    body: JSON.stringify({ bindingId: 'b-n3', eventId: 'evt-rev-same', summary: 's', prompt: 'p' }),
  });
  assert.equal(n3RetrySame.status, 410);
  const n3Body = await n3RetrySame.json() as any;
  assert.equal(n3Body.code, 'BINDING_REVOKED');
  assert.equal(n3Body.revokeReason, 'stop_task');
});

test('算力回执可以起新的 credit 任务（completed 后不再静默丢弃）', async (t) => {
  const actions: Array<{ action: string; task_id: string }> = [];
  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', chunk => chunks.push(chunk));
    req.on('end', () => {
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
      actions.push({ action: body.action, task_id: body.task_id });
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        enabled: true,
        allowed: true,
        task_id: body.task_id,
        state: body.action === 'finish' ? 'completed' : 'running',
        spendable_units: 10,
        debt_units: 0,
      }));
    });
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());
  const port = (server.address() as any).port;
  const creditConfig = {
    catsCoRelay: true,
    apiUrl: `http://127.0.0.1:${port}/v1`,
    apiKey: 'cc-test-key',
    model: 'test-model',
  };

  const sessionKey = `cc_group:compute-receipt-${randomUUID()}`;
  const aiService = new AIService(creditConfig as any);
  (aiService as any).chatStream = async () => ({
    text: 'task-finished',
    toolCalls: [],
    stopReason: 'end_turn',
    usage: { promptTokens: 5, completionTokens: 3, totalTokens: 8 },
  });
  const session = new AgentSession(sessionKey, createStubServices(aiService));
  t.after(() => {
    SessionStore.getInstance().deleteSession(sessionKey);
  });

  // 用户那一轮先跑完，credit 任务进入 completed —— 回执总是晚于这一步。
  const first = await session.handleMessage('提交算力任务');
  assert.equal(first.taskOutcome, 'completed');
  assert.equal((session as any).creditTask?.snapshot?.state, 'completed');

  // 不带放行时保持子智能体去重语义：当作已完成任务的回声丢弃。
  const dropped = await session.handleRuntimeObservation('算力任务 hpc_test 已完成', {
    source: 'compute_task_receipt',
  });
  assert.equal(dropped.text, '');
  assert.equal(dropped.visibleToUser, false);

  // 平台回执放行后必须起一个新的 credit 任务并产出可见回复。
  const woken = await session.handleRuntimeObservation('算力任务 hpc_test 已完成', {
    source: 'compute_task_receipt',
    allowNewRootCreditTask: true,
  });
  assert.equal(woken.taskOutcome, 'completed');
  assert.equal(woken.visibleToUser, true);
  // 正文取决于模型桩，关键是「有可见输出」且确实开了新任务。
  assert.ok(woken.text.length > 0);
  const starts = actions.filter(a => a.action === 'start').map(a => a.task_id);
  assert.equal(starts.length, 2);
  assert.notEqual(starts[0], starts[1]);
});
