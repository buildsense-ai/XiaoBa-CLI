import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import { createServer, type IncomingHttpHeaders } from 'node:http';
import { randomUUID } from 'node:crypto';
import { CreditTaskRuntime, CreditTaskPausedError, checkCreditTask, currentCreditTask, isCatsCoCreditProvider, LEGACY_CREDIT_GATE_PAUSE, CREDIT_ACCOUNTING_PAUSE } from '../src/core/credit-task-runtime';
import { AIService } from '../src/utils/ai-service';
import { AgentSession } from '../src/core/agent-session';
import { startMemorySidecarBranch } from '../src/core/sidecar-memory-branch';
import { InMemorySyntheticObservationQueue } from '../src/core/synthetic-observation';
import { SubAgentManager } from '../src/core/sub-agent-manager';
import { SessionStore } from '../src/utils/session-store';
import type { ChatConfig, Message } from '../src/types';

async function relay(t: TestContext) {
  const actions: Array<{ action: string; task_id: string; model?: string; headers: IncomingHttpHeaders }> = [];
  const calls: Array<{ path: string; headers: IncomingHttpHeaders; body: any; wireBytes: number }> = [];
  const control = { enabled: true, allowed: true, spendable: 10, debt: 0, status: 200,
    modelStatus: 200, finishStatus: 200, retained: '', reason: '余额不足', modelReply: undefined as any,
    respond: undefined as undefined | ((body: any, headers: IncomingHttpHeaders, res: import('node:http').ServerResponse) => boolean),
    decide: undefined as undefined | ((action: string, id: string) => Partial<Record<string, any>>) };
  const server = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk);
    const wire = Buffer.concat(chunks);
    const raw = wire.toString('utf8');
    const body = JSON.parse(raw || '{}');
    res.setHeader('Content-Type', 'application/json');
    if (req.url === '/v1/credit-tasks') {
      actions.push({ ...body, headers: req.headers });
      res.statusCode = body.action === 'finish' ? control.finishStatus : control.status;
      res.end(JSON.stringify({ enabled: control.enabled, allowed: control.allowed, task_id: body.task_id,
        state: body.action === 'finish' ? 'completed' : control.allowed ? 'running' : 'paused',
        retained_task_id: control.retained || undefined, reason: control.reason,
        spendable_units: control.spendable, debt_units: control.debt, ...control.decide?.(body.action, body.task_id) }));
      return;
    }
    calls.push({ path: req.url!, headers: req.headers, body, wireBytes: wire.length });
    if (control.respond?.(body, req.headers, res)) return;
    res.statusCode = control.modelStatus;
    if (control.modelStatus !== 200) { res.end(JSON.stringify({ error: { message: 'budget exceeded' } })); return; }
    const response = { id: 'resp-test', status: 'completed', output: [{ type: 'message', role: 'assistant',
      content: [{ type: 'output_text', text: 'done' }] }] };
    const anthropic = { id: 'msg_test', type: 'message', role: 'assistant', model: 'test-model',
      content: [{ type: 'text', text: 'done' }], stop_reason: 'end_turn', usage: { input_tokens: 1, output_tokens: 1 } };
    if (!body.stream) {
      res.end(JSON.stringify(req.url?.endsWith('/responses') ? response
        : req.url?.endsWith('/messages') ? anthropic
        : { choices: [{ message: { content: 'done' }, finish_reason: 'stop' }] }));
      return;
    }
    res.setHeader('Content-Type', 'text/event-stream');
    const event = (name: string, payload: any) => `event: ${name}\ndata: ${JSON.stringify(payload)}\n\n`;
    if (req.url?.endsWith('/responses')) res.end(event('response.completed', { type: 'response.completed', response }));
    else if (req.url?.endsWith('/messages')) {
      res.end(event('message_start', { type: 'message_start', message: { ...anthropic, content: [] } })
        + event('content_block_start', { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } })
        + event('content_block_delta', { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'done' } })
        + event('content_block_stop', { type: 'content_block_stop', index: 0 })
        + event('message_delta', { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 1 } })
        + event('message_stop', { type: 'message_stop' }));
    } else res.end(`data: ${JSON.stringify({ choices: [{ delta: control.modelReply || { content: 'done' }, finish_reason: 'stop' }] })}\n\ndata: [DONE]\n\n`);
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => { server.closeAllConnections(); server.close(); });
  const port = (server.address() as any).port;
  const config: ChatConfig = { apiUrl: `http://127.0.0.1:${port}/v1`, apiKey: 'test-relay-key',
    model: 'test-model', provider: 'openai', catsCoRelay: true };
  return { actions, calls, control, config };
}

function services(aiService: AIService, extra: any = {}): any {
  return { aiService, toolManager: { getToolDefinitions: () => [], executeTool: () => { throw Error('unexpected tool'); },
    getWorkspaceRoot: () => process.env.TEMP || process.cwd(), ...extra },
    skillManager: { getSkill: () => undefined, getUserInvocableSkills: () => [], getAutoInvocableSkills: () => [],
      findAutoInvocableSkillByText: () => undefined, loadSkills: async () => {} } };
}

function session(config: ChatConfig, key = `credit-task-${randomUUID()}`, extra: any = {}) {
  const instance = new AgentSession(key, services(new AIService(config), extra));
  instance.setSystemPromptProvider(() => 'Test system prompt');
  return instance;
}

for (const protocol of ['chat', 'responses', 'anthropic'] as const) {
  for (const stream of [false, true]) {
    test(`${protocol} ${stream ? 'stream' : 'nonstream'} sends the stable root header and authenticates the same origin gate`, async t => {
      const f = await relay(t);
      const config: ChatConfig = { ...f.config, apiUrl: f.config.apiUrl!.replace('/v1', protocol === 'anthropic' ? '/anthropic' : '/openai'),
        provider: protocol === 'anthropic' ? 'anthropic' : 'openai', openaiApiMode: protocol === 'responses' ? 'responses' : 'chat_completions' };
      const root = new CreditTaskRuntime(config);
      const ai = new AIService(config);
      await root.run(async () => {
        await Promise.all([root.start(), root.start()]);
        const messages = [{ role: 'user' as const, content: 'original task' }];
        assert.equal((await (stream ? ai.chatStream(messages) : ai.chat(messages))).content, 'done');
        assert.equal((await ai.chat(messages)).content, 'done');
        await Promise.all([root.complete(), root.complete()]);
      });
      assert.equal(f.actions.filter(a => a.action === 'start').length, 1);
      assert.equal(f.actions.find(a => a.action === 'start')?.model, config.model);
      assert.ok(f.actions.filter(a => a.action !== 'start').every(a => a.model === undefined));
      assert.equal(f.actions.filter(a => a.action === 'finish').length, 1);
      assert.equal(f.actions.filter(a => a.action === 'status').length, 2);
      for (const call of f.calls) assert.equal(call.headers['x-catsco-root-task-id'], root.snapshot.taskId);
      for (const action of f.actions) assert.equal(action.headers.authorization, 'Bearer test-relay-key');
    });
  }
}

function enableBillingDispatch(t: TestContext) {
  const key = 'CATSCO_RELAY_BILLING_DISPATCH';
  const previous = process.env[key];
  process.env[key] = '1';
  t.after(() => {
    if (previous === undefined) delete process.env[key];
    else process.env[key] = previous;
  });
}

for (const protocol of ['chat_completions', 'responses', 'anthropic'] as const) {
  test(`Relay billing dispatch sends ${protocol} directly with the root even without a local balance decision`, async t => {
    enableBillingDispatch(t);
    const f = await relay(t);
    const config: ChatConfig = { ...f.config, provider: protocol === 'anthropic' ? 'anthropic' : 'openai',
      openaiApiMode: protocol === 'responses' ? 'responses' : 'chat_completions' };
    Object.assign(f.control, { status: 503, enabled: false, spendable: 0, debt: 100 });
    const s = session(config);
    assert.equal((await s.handleMessage('plain chat')).text, 'done');
    assert.equal(f.calls.length, 1);
    const taskId = f.calls[0].headers['x-catsco-root-task-id'];
    assert.ok(taskId);
    assert.equal(f.calls[0].headers['x-catsco-billing-dispatch'], '1');
    assert.deepEqual(f.actions.map(a => [a.action, a.task_id, a.headers['x-catsco-billing-dispatch']]),
      [['finish', taskId, '1']]);
    assert.equal(SessionStore.getInstance().loadRuntimeState(s.key).creditTask?.finishPending, false);
  });
}

test('Relay billing dispatch resumes a saved root with its full tool context and no control admission', async t => {
  enableBillingDispatch(t);
  const f = await relay(t);
  const config: ChatConfig = { ...f.config, model: 'deepseek-flash', openaiApiMode: 'responses',
    maxTokens: 24_000, contextWindowTokens: 1_000_000 };
  Object.assign(f.control, { status: 503, spendable: 0, debt: 100 });
  const key = `credit-task-${randomUUID()}`;
  const pending = 'continue original request';
  const root = randomUUID();
  const store = SessionStore.getInstance();
  const previousResult = 'Saved result must be retained';
  assert.ok(store.saveContext(key, [
    { role: 'user', content: pending, __episodeId: 'old-root', __episodeInputKind: 'root' },
    { role: 'assistant', content: '', __episodeId: 'old-root', tool_calls: [{ id: 'old-tool', type: 'function',
      function: { name: 'noop', arguments: '{}' } }] },
    { role: 'tool', content: previousResult, __episodeId: 'old-root', tool_call_id: 'old-tool', name: 'noop' },
  ]));
  assert.ok(store.saveRuntimeState(key, { creditTask: { state: 'paused', enabled: true,
    taskId: root, pendingInput: pending, startSent: true, manualResumeGuard: 'budget' } }));
  const s = session(config, key);
  s.restoreFromStore();
  assert.equal((await s.handleCommand('resume', [])).reply, 'done');
  assert.equal(f.calls.length, 1);
  assert.equal(f.calls[0].headers['x-catsco-root-task-id'], root);
  assert.equal(f.calls[0].headers['x-catsco-billing-dispatch'], '1');
  assert.ok(f.calls[0].body.input.some((item: any) => item.type === 'function_call_output' && item.output === previousResult));
  assert.equal(f.calls[0].body.max_output_tokens, 24_000);
  assert.deepEqual(f.actions.map(a => [a.action, a.task_id]), [['finish', root]]);
});

test('ordinary providers never call the gate; lookalike host names do not establish CatsCo identity', async t => {
  const f = await relay(t);
  const config = { ...f.config, catsCoRelay: false };
  await new AIService(config).chat([{ role: 'user', content: 'hello' }]);
  assert.equal(f.actions.length, 0);
  assert.equal(f.calls[0].headers['x-catsco-root-task-id'], undefined);
  assert.equal(isCatsCoCreditProvider({ apiUrl: 'https://relay.catsco.cn.attacker.example/v1' }), false);
  assert.equal(isCatsCoCreditProvider({ apiUrl: 'https://relay.catsco.cn/anthropic' }), true);
});

test('explicit enabled:false keeps legacy budget behavior and skips per-call credit checks', async t => {
  const f = await relay(t);
  f.control.enabled = false;
  const root = new CreditTaskRuntime(f.config);
  const ai = new AIService(f.config);
  await root.run(async () => {
    await root.start();
    await ai.chat([{ role: 'user', content: 'legacy' }]);
    f.control.modelStatus = 402;
    await assert.rejects(ai.chat([{ role: 'user', content: 'legacy' }]), /402/);
    assert.equal(root.snapshot.state, 'running');
    await root.complete();
  });
  assert.deepEqual(f.actions.map(a => a.action), ['start']);
  assert.equal(f.actions[0].model, f.config.model);
  assert.ok(f.calls.every(call => call.headers['x-catsco-root-task-id'] === undefined));
});

for (const status of [404, 500, 503]) {
  test(`gate HTTP ${status} fails closed without a paid model request`, async t => {
    const f = await relay(t);
    f.control.status = status;
    const s = session(f.config);
    assert.match((await s.handleMessage('new goal')).text, /Relay 任务检查失败/);
    assert.equal(f.calls.length, 0);
    assert.deepEqual(f.actions.map(a => a.action), ['start']);
  });
}

test('network errors, malformed decisions and cross-origin redirects cannot enable credit bypass', async () => {
  for (const fetchImpl of [
    async () => { throw new Error('ECONNRESET'); },
    async () => new Response('{}'),
    async () => new Response('', { status: 302, headers: { Location: 'https://attacker.example/v1/credit-tasks' } }),
  ]) {
    const root = new CreditTaskRuntime({ apiUrl: 'https://relay.catsco.cn/v1', apiKey: 'key' }, undefined, undefined, fetchImpl as typeof fetch);
    await assert.rejects(root.start(), CreditTaskPausedError);
    assert.equal(root.snapshot.state, 'paused');
  }
});

test('invalid unit counts and a denied legacy decision fail closed', async () => {
  for (const invalid of [{ spendable_units: -1 }, { spendable_units: 1.5 }, { debt_units: -1 },
    { debt_units: Number.MAX_SAFE_INTEGER + 1 }, { enabled: false, allowed: false }]) {
    const root = new CreditTaskRuntime({ apiUrl: 'https://relay.catsco.cn/v1', apiKey: 'key' }, undefined,
      undefined, (async (_url, init) => new Response(JSON.stringify({ enabled: true, allowed: true,
        task_id: JSON.parse(init!.body as string).task_id, state: 'running', spendable_units: 10,
        debt_units: 0, ...invalid }))) as typeof fetch);
    await assert.rejects(root.start(), CreditTaskPausedError);
    assert.equal(root.snapshot.state, 'paused');
  }
});

test('parallel original tasks use distinct roots and obey server retained selection; no automatic reassignment', async t => {
  const f = await relay(t);
  const first = new CreditTaskRuntime(f.config);
  const second = new CreditTaskRuntime(f.config);
  await Promise.all([first.start(), second.start()]);
  assert.notEqual(first.snapshot.taskId, second.snapshot.taskId);
  f.control.decide = (action, id) => action === 'status' && id === first.snapshot.taskId
    ? { allowed: false, state: 'paused', reason: 'retained_task_other', retained_task_id: second.snapshot.taskId } : {};
  await assert.rejects(first.status(), CreditTaskPausedError);
  assert.match(first.pauseMessage, /只允许已获准继续的任务/);
  assert.equal(first.snapshot.retainedTaskId, second.snapshot.taskId);
  await second.status();
  await second.complete();
  const count = f.actions.length;
  await assert.rejects(first.status(), CreditTaskPausedError);
  await first.complete();
  assert.equal(f.actions.length, count);
});

test('a stale concurrent status cannot undo a local budget pause', async () => {
  let resolve!: (response: Response) => void;
  const root = new CreditTaskRuntime({ apiUrl: 'https://relay.catsco.cn/v1', apiKey: 'key' },
    { taskId: randomUUID(), state: 'running', enabled: true, startSent: true }, undefined,
    (() => new Promise<Response>(r => { resolve = r; })) as typeof fetch);
  const check = root.status();
  root.pause('额度不足');
  resolve(new Response(JSON.stringify({ enabled: true, allowed: true, task_id: root.snapshot.taskId, state: 'running', spendable_units: 0, debt_units: 10 })));
  await assert.rejects(check, CreditTaskPausedError);
  assert.equal(root.snapshot.state, 'paused');
});

test('402 preserves the root across restart and resume follows the Relay decision', async t => {
  const f = await relay(t);
  f.control.modelStatus = 402;
  const original = session(f.config);
  const paused = await original.handleMessage('original task');
  assert.match(paused.text, /点数检查未通过/);
  const snapshot = SessionStore.getInstance().loadRuntimeState(original.key).creditTask!;
  assert.equal(snapshot.state, 'paused');
  assert.equal(f.calls.length, 1);
  assert.equal(f.actions.some(a => a.action === 'finish'), false);
  f.control.modelStatus = 200;
  const restored = session(f.config, original.key);
  restored.restoreFromStore();
  assert.match((await restored.handleMessage('tool dispatch', { dispatchedAsTool: true })).text, /点数检查未通过/);
  assert.equal(f.calls.length, 1);
  Object.assign(f.control, { debt: 5, spendable: 0, allowed: false });
  assert.match((await restored.handleCommand('resume', [])).reply!, /余额不足/);
  assert.equal(f.calls.length, 1);
  f.control.allowed = true;
  assert.equal((await restored.handleCommand('resume', [])).reply, 'done');
  assert.equal(f.actions.filter(a => a.action === 'start').length, 1);
  assert.equal(f.actions.filter(a => a.action === 'resume').length, 2);
  assert.equal(f.actions.filter(a => a.action === 'finish').length, 1);
  for (const action of f.actions) assert.equal(action.task_id, snapshot.taskId);
  for (const call of f.calls) assert.equal(call.headers['x-catsco-root-task-id'], snapshot.taskId);
  const history = (restored as any).messages;
  assert.equal(history.filter((m: any) => m.content === 'original task').length, 1);
  assert.equal(history.some((m: any) => /switch_model/.test(String(m.content))), false);
});

test('a concurrent reserve 409 preserves the root as paused without retry or finish', async t => {
  const f = await relay(t);
  f.control.modelStatus = 409;
  const original = session(f.config);
  assert.match((await original.handleMessage('original task')).text, /点数检查未通过/);
  const snapshot = SessionStore.getInstance().loadRuntimeState(original.key).creditTask!;
  assert.equal(snapshot.state, 'paused');
  assert.equal(f.calls.length, 1);
  assert.equal(f.actions.some(a => a.action === 'finish'), false);
  assert.match((await original.handleMessage('tool dispatch', { dispatchedAsTool: true })).text, /点数检查未通过/);
  assert.equal(f.calls.length, 1);
});

test('denied new task preserves pending input for manual resume and never auto-starts another root', async t => {
  const f = await relay(t);
  f.control.allowed = false;
  const s = session(f.config);
  await s.handleMessage('queued original goal');
  assert.equal(f.calls.length, 0);
  f.control.allowed = true;
  assert.equal((await s.handleCommand('resume', [])).reply, 'done');
  assert.equal(f.actions.filter(a => a.action === 'start').length, 1);
  assert.ok(JSON.stringify(f.calls[0].body).includes('queued original goal'));
  const original = SessionStore.getInstance().loadContext(s.key)
    .find(message => message.content === 'queued original goal');
  assert.equal(original?.role, 'user');
  assert.equal(original?.__episodeInputKind, 'root');
  assert.equal(original?.__runtimeObservation, undefined);
});

test('nested async scopes cannot replace root; finish waits for actual SubAgentManager children', async t => {
  const f = await relay(t);
  const root = new CreditTaskRuntime(f.config);
  const impostor = new CreditTaskRuntime(f.config);
  const manager = SubAgentManager.getInstance();
  const key = `credit-parent-${randomUUID()}`;
  manager.registerPlatformCallbacks(key, { injectMessage: async () => {} });
  let release!: () => void;
  const gate = new Promise<void>(r => { release = r; });
  const ids: string[] = [];
  const ai: any = { getConfig: () => f.config, chatStream: async () => {
    ids.push(currentCreditTask()!.snapshot.taskId);
    await gate;
    await checkCreditTask(f.config);
    return { content: 'child done' };
  } };
  await root.run(async () => {
    await root.start();
    await impostor.run(async () => assert.equal(currentCreditTask(), root));
    await manager.spawn(key, { agentType: 'explorer', taskDescription: 'necessary child', userMessage: 'read state', allowedTools: [] },
      process.env.TEMP!, ai, { getSkill: () => undefined, loadSkills: async () => {} } as any);
    for (let i = 0; !ids.length && i < 100; i++) await new Promise(r => setTimeout(r, 10));
    assert.deepEqual(ids, [root.snapshot.taskId]);
    await root.complete();
    assert.equal(f.actions.some(a => a.action === 'finish'), false);
  });
  release();
  for (let i = 0; (root.snapshot.state !== 'completed' || root.snapshot.finishPending) && i < 100; i++) await new Promise(r => setTimeout(r, 10));
  assert.equal(root.snapshot.state, 'completed');
  assert.equal(f.actions.filter(a => a.action === 'start').length, 1);
  assert.equal(f.actions.filter(a => a.action === 'finish').length, 1);
  manager.unregisterPlatformCallbacks(key);
});

test('credit queued inputs stay queued and each subsequent user goal starts a fresh UUID', async t => {
  const f = await relay(t);
  let consumed = 0;
  const s = session(f.config);
  const first = await s.handleMessage('first goal', { pendingUserInputProvider: () => { consumed++; return []; } });
  assert.equal(first.taskOutcome, 'completed');
  assert.equal(consumed, 0);
  assert.equal((await s.handleMessage('second goal')).taskOutcome, 'completed');
  const starts = f.actions.filter(a => a.action === 'start');
  assert.equal(starts.length, 2);
  assert.notEqual(starts[0].task_id, starts[1].task_id);
});

for (const allowed of [true, false]) {
  test(`explicit follow-up ${allowed ? 'uses the current root' : 'expires without entering history'} at the next credit gate`, async t => {
    const f = await relay(t);
    f.control.decide = action => action === 'status' && f.calls.length === 1 && !allowed
      ? { allowed: false, state: 'paused' }
      : {};
    const s = session(f.config);
    let staged = false;
    let consumed = 0;
    let rejected = 0;
    const text = 'append this run constraint';
    const result = await s.handleMessage('original task', {
      pendingUserInputProvider: () => assert.fail('ordinary queued input must keep its own admission'),
      taskFollowupProvider: () => {
        if (staged) return null;
        staged = true;
        return {
          content: text,
          onConsumed: () => { consumed++; },
          onRejected: () => { rejected++; },
        };
      },
    });
    const starts = f.actions.filter(action => action.action === 'start');
    assert.equal(starts.length, 1);
    assert.equal(consumed, allowed ? 1 : 0);
    assert.equal(rejected, allowed ? 0 : 1);
    assert.equal(f.calls.length, allowed ? 2 : 1);
    assert.ok(f.calls.every(call => call.headers['x-catsco-root-task-id'] === starts[0].task_id));
    assert.equal(f.calls.some(call => JSON.stringify(call.body).includes(text)), allowed);
    assert.equal(SessionStore.getInstance().loadContext(s.key).some(message => message.content === text), allowed);
    if (allowed) assert.equal(result.taskOutcome, 'completed');
    else assert.equal(result.text, '余额不足');
  });
}

test('a Wiki-only Relay rejection finishes its own task and leaves the foreground running', async t => {
  const f = await relay(t);
  const root = new CreditTaskRuntime(f.config);
  const primary = new AIService(f.config);
  const wiki = new AIService({ ...f.config, model: 'wiki-model', modelCapabilities: { toolCalling: true } });
  f.control.respond = (body, _headers, res) => {
    if (body.model !== 'wiki-model') return false;
    res.statusCode = 403;
    res.end(JSON.stringify({ error: { message: 'Wiki model forbidden' } }));
    return true;
  };
  const queue = new InMemorySyntheticObservationQueue();
  await root.run(async () => {
    await root.start();
    await startMemorySidecarBranch({
      kind: 'wiki', sessionKey: 'wiki-credit-isolation', input: 'Find history', recentMessages: [],
      aiService: wiki, queue, logEnabled: false, workingDirectory: process.env.TEMP || process.cwd(),
      wikiMemory: {
        search: async () => assert.fail('Unexpected memory query'),
        read: async () => assert.fail('Unexpected Wiki read'),
        source: async () => assert.fail('Unexpected source read'),
      },
    }).done;
    assert.equal(root.snapshot.state, 'running');
    assert.equal((await primary.chat([{ role: 'user', content: 'Continue the foreground task' }])).content, 'done');
    await root.complete();
  });
  const wikiCall = f.calls.find(call => call.body.model === 'wiki-model');
  const wikiTask = wikiCall?.headers['x-catsco-root-task-id'];
  assert.ok(wikiTask);
  assert.notEqual(wikiTask, root.snapshot.taskId);
  assert.ok(f.actions.some(action => action.task_id === wikiTask && action.action === 'finish'));
  assert.deepEqual(queue.drain(), []);
});

test('a follow-up turn can run while the previous Wiki model call is still pending', { timeout: 10_000 }, async t => {
  const f = await relay(t);
  const wiki = new AIService({ ...f.config, model: 'wiki-model', modelCapabilities: { toolCalling: true } });
  const memory = {
    search: async () => assert.fail('Unexpected memory query'),
    read: async () => assert.fail('Unexpected Wiki read'),
    source: async () => assert.fail('Unexpected source read'),
  };
  let signalWikiStarted!: () => void;
  const wikiStarted = new Promise<void>(resolve => { signalWikiStarted = resolve; });
  let wikiCalls = 0;
  let finishFirstWiki: (() => void) | undefined;
  f.control.respond = (body, _headers, res) => {
    if (body.model !== 'wiki-model') return false;
    const finish = () => res.end(JSON.stringify({ choices: [{ message: {
      content: null, tool_calls: [{ type: 'function', id: 'wiki-finish', function: {
        name: 'finish_wiki_search', arguments: '{"summary":"","evidence":[]}',
      } }],
    }, finish_reason: 'tool_calls' }] }));
    if (++wikiCalls === 1) {
      finishFirstWiki = finish;
      signalWikiStarted();
    } else {
      finish();
    }
    return true;
  };
  const s = new AgentSession(`wiki-carryover-${randomUUID()}`, {
    ...services(new AIService(f.config)),
    memoryBranch: { enabled: true, kind: 'wiki', modelSource: 'official-deepseek', aiService: wiki, wikiMemory: () => memory },
  });
  s.setSystemPromptProvider(() => 'Test system prompt');
  try {
    const first = s.handleMessage('first goal');
    await Promise.race([
      wikiStarted,
      new Promise<never>((_, reject) => {
        AbortSignal.timeout(2_000).addEventListener('abort', () => reject(new Error(
          `Wiki request did not start: ${JSON.stringify({ actions: f.actions.map(({ action, model }) => ({ action, model })), models: f.calls.map(call => call.body.model) })}`,
        )));
      }),
    ]);
    assert.equal((await first).taskOutcome, 'completed');
    const firstWikiTask = f.calls.find(call => call.body.model === 'wiki-model')?.headers['x-catsco-root-task-id'];
    assert.ok(firstWikiTask);
    assert.equal(f.actions.some(action => action.task_id === firstWikiTask && action.action === 'finish'), false);

    assert.equal((await s.handleMessage('follow-up goal')).taskOutcome, 'completed');
    const foregroundCalls = f.calls.filter(call => call.body.model === f.config.model);
    assert.equal(foregroundCalls.length, 2);
    assert.ok(foregroundCalls.every(call => call.headers['x-catsco-root-task-id'] !== firstWikiTask));
  } finally {
    finishFirstWiki?.();
    s.requestInterrupt();
    await s.cleanup();
  }
});

test('iteration gate saves successful tool progress and blocks the next model call until manual resume', async t => {
  const f = await relay(t);
  f.control.modelReply = { tool_calls: [{ index: 0, id: 'tool-credit', type: 'function', function: { name: 'noop', arguments: '{}' } }] };
  const s = session(f.config, undefined, {
    getToolDefinitions: () => [{ name: 'noop', description: 'Record progress', parameters: { type: 'object', properties: {} } }],
    executeTool: async (call: any) => {
      f.control.allowed = false;
      return { role: 'tool', tool_call_id: call.id, name: 'noop', content: 'durable success', ok: true };
    },
  });
  assert.match((await s.handleMessage('multi-step goal')).text, /余额不足/);
  assert.equal(f.calls.length, 1);
  assert.ok(JSON.stringify(SessionStore.getInstance().loadContext(s.key)).includes('durable success'));
  assert.equal(f.actions.some(a => a.action === 'finish'), false);
  f.control.allowed = true;
  f.control.modelReply = undefined;
  assert.equal((await s.handleCommand('resume', [])).reply, 'done');
  assert.ok(JSON.stringify(f.calls[1].body).includes('durable success'));
});

test('a paused child saves its transcript in the root snapshot and never retries or finishes the root', async t => {
  const f = await relay(t);
  f.control.modelStatus = 402;
  const root = new CreditTaskRuntime(f.config);
  const manager = SubAgentManager.getInstance();
  const key = `credit-child-pause-${randomUUID()}`;
  manager.registerPlatformCallbacks(key, { injectMessage: async () => {} });
  await root.run(async () => {
    await root.start();
    await manager.spawn(key, { agentType: 'explorer', taskDescription: 'necessary paused step', userMessage: 'keep child input', allowedTools: [] },
      process.env.TEMP!, new AIService(f.config), { getSkill: () => undefined, loadSkills: async () => {} } as any);
  });
  for (let i = 0; manager.hasActiveForParent(key) && i < 100; i++) await new Promise(r => setTimeout(r, 10));
  assert.equal(root.snapshot.state, 'paused');
  assert.ok(JSON.stringify(root.snapshot.subagentProgress).includes('keep child input'));
  assert.equal(f.calls.length, 1);
  await root.complete();
  assert.equal(f.actions.some(a => a.action === 'finish'), false);
  manager.unregisterPlatformCallbacks(key);
});

test('stop during admission cannot start the model after the gate returns', async t => {
  const f = await relay(t);
  const s = session(f.config);
  const running = s.handleMessage('will be cancelled');
  assert.equal(s.isBusy(), true);
  s.requestInterrupt();
  assert.equal((await running).taskOutcome, 'cancelled');
  assert.equal(f.calls.length, 0);
  assert.equal(f.actions.filter(a => a.action === 'finish').length, 1);
});

test('standalone compact has admission and persists its command across a credit pause and restart', async t => {
  const f = await relay(t);
  f.control.modelStatus = 402;
  const first = session(f.config);
  const installCheckpoint = (s: AgentSession) => {
    (s as any).checkpointCompactionCoordinator.compactIfNeeded = async (messages: any[]) => {
      await (s as any).services.aiService.chat([{ role: 'user', content: 'summarize checkpoint' }]);
      return { messages, compacted: false };
    };
  };
  installCheckpoint(first);
  assert.match((await first.handleCommand('compact', [])).reply!, /点数检查未通过/);
  const snapshot = SessionStore.getInstance().loadRuntimeState(first.key).creditTask!;
  assert.equal(snapshot.pendingCommand, 'compact');
  assert.equal(f.actions.some(a => a.action === 'finish'), false);
  f.control.modelStatus = 200;
  const restored = session(f.config, first.key);
  installCheckpoint(restored);
  assert.match((await restored.handleCommand('compact', [])).reply!, /点数检查未通过/);
  assert.equal(f.calls.length, 1);
  assert.match((await restored.handleCommand('resume', [])).reply!, /无需压缩/);
  assert.equal(f.actions.filter(a => a.action === 'start').length, 1);
  assert.equal(f.actions.filter(a => a.action === 'resume').length, 1);
  assert.equal(f.actions.filter(a => a.action === 'finish').length, 1);
  for (const a of f.actions) assert.equal(a.task_id, snapshot.taskId);
  for (const call of f.calls) assert.equal(call.headers['x-catsco-root-task-id'], snapshot.taskId);
});

test('manual resume repairs a blocked checkpoint inside the original task before continuing', async t => {
  const f = await relay(t);
  f.control.allowed = false;
  const s = session(f.config);
  await s.handleMessage('original goal with checkpoint');
  (s as any).checkpointBlockedReason = 'checkpoint_authentication';
  (s as any).checkpointCompactionCoordinator.compactIfNeeded = async (messages: any[]) => {
    await (s as any).services.aiService.chat([{ role: 'user', content: 'recover checkpoint' }]);
    return { messages, compacted: false };
  };
  f.control.allowed = true;
  assert.equal((await s.handleCommand('resume', [])).reply, 'done');
  assert.equal((s as any).checkpointBlockedReason, null);
  assert.equal(f.actions.filter(a => a.action === 'start').length, 1);
  assert.equal(f.actions.filter(a => a.action === 'resume').length, 1);
  assert.ok(f.calls.length >= 2);
  const id = f.actions[0].task_id;
  for (const call of f.calls) assert.equal(call.headers['x-catsco-root-task-id'], id);
});

test('history hydration defers paid checkpoint work until a user task passes admission', async t => {
  const f = await relay(t);
  const s = session(f.config);
  let checkpoints = 0;
  (s as any).checkpointCompactionCoordinator.compactIfNeeded = async (messages: any[]) => {
    checkpoints++;
    await (s as any).services.aiService.chat([{ role: 'user', content: 'checkpoint' }]);
    return { messages, compacted: false };
  };
  assert.equal(await s.appendDurableContext(['remote history']), true);
  assert.equal(checkpoints, 0);
  assert.equal(f.actions.length, 0);
  assert.equal(f.calls.length, 0);
  assert.equal((await s.handleMessage('new goal')).taskOutcome, 'completed');
  assert.ok(checkpoints > 0);
});

test('a stale status cannot reopen an already finished root', async () => {
  let release!: (response: Response) => void;
  const root = new CreditTaskRuntime({ apiUrl: 'https://relay.catsco.cn/v1', apiKey: 'key' },
    { taskId: randomUUID(), state: 'running', enabled: true, startSent: true }, undefined,
    (async (_url: any, init: any) => {
      const { action } = JSON.parse(init.body);
      if (action === 'status') return new Promise<Response>(r => { release = r; });
      return new Response(JSON.stringify({ enabled: true, allowed: true, task_id: root.snapshot.taskId,
        state: 'completed', spendable_units: 0, debt_units: 10 }));
    }) as typeof fetch);
  const status = root.status();
  await root.complete();
  release(new Response(JSON.stringify({ enabled: true, allowed: true, task_id: root.snapshot.taskId,
    state: 'running', spendable_units: 0, debt_units: 10 })));
  await assert.rejects(status, CreditTaskPausedError);
  assert.equal(root.snapshot.state, 'completed');
});

test('CatsCo child result processing waits for the original session and completes before finish', async t => {
  const { CatsCompanyBot } = await import('../src/catscompany');
  const f = await relay(t);
  const root = new CreditTaskRuntime(f.config);
  const s = session(f.config);
  const bot: any = Object.create(CatsCompanyBot.prototype);
  let available = false;
  let released = false;
  Object.assign(bot, {
    sessionManager: { getOrCreate: () => s },
    getSessionClearGeneration: () => 0, getSessionStopGeneration: () => 0,
    registerSubAgentPlatformCallbacks: () => {}, buildChannel: () => ({}),
    tryReserveSessionExecution: () => available,
    releaseSessionExecution: () => { released = true; },
    drainMessageQueue: async () => {}, buildSessionCallbacks: () => ({}),
    startTypingHeartbeat: () => () => {}, sender: { reply: async () => {} },
    scheduleSubAgentCompletionBatch: () => { throw new Error('credit result must retain its root until processed'); },
    enqueueSubAgentFeedback: () => { throw new Error('credit result must not detach into another task'); },
  });
  await root.run(async () => {
    await root.start();
    const observation = root.child(() => bot.handleSubAgentFeedbackInner(s.key, 'topic', 'sender',
      '[子agent1 已完成]\nID：sa-credit-result\n任务：necessary step\n结果摘要：child progress', undefined, 0, 0));
    await root.complete();
    assert.equal(f.actions.some(a => a.action === 'finish'), false);
    assert.equal(f.calls.length, 0);
    available = true;
    await observation;
  });
  assert.equal(released, true);
  assert.equal(f.actions.filter(a => a.action === 'start').length, 1);
  assert.equal(f.actions.filter(a => a.action === 'finish').length, 1);
  assert.equal(f.calls.length, 1);
  assert.equal(f.calls[0].headers['x-catsco-root-task-id'], root.snapshot.taskId);
  assert.equal(root.snapshot.state, 'completed');
});

for (const stream of [false, true]) {
  test(`Anthropic ${stream ? 'stream' : 'nonstream'} retries return through status admission`, async t => {
    const f = await relay(t);
    const config: ChatConfig = { ...f.config, provider: 'anthropic' };
    const root = new CreditTaskRuntime(config);
    const ai = new AIService(config);
    (ai as any).sleepWithAbort = async () => {};
    f.control.modelStatus = 500;
    f.control.decide = action => action === 'status' && f.calls.length > 0
      ? { allowed: false, state: 'paused' } : {};
    await root.run(async () => {
      await root.start();
      await assert.rejects(stream ? ai.chatStream([{ role: 'user', content: 'goal' }])
        : ai.chat([{ role: 'user', content: 'goal' }]), CreditTaskPausedError);
    });
    assert.equal(f.calls.length, 1);
    assert.equal(root.snapshot.state, 'paused');
    assert.equal(f.actions.filter(a => a.action === 'status').length, 2);
  });
}

test('finish acknowledgement failures persist separately and retry idempotently without rerunning work', async t => {
  const f = await relay(t);
  f.control.finishStatus = 503;
  const ended = new Set<string>();
  f.control.decide = (action, id) => {
    if (action === 'finish') ended.add(id);
    return {};
  };
  const first = session(f.config);
  assert.equal((await first.handleMessage('one original goal')).text, 'done');
  const snapshot = SessionStore.getInstance().loadRuntimeState(first.key).creditTask!;
  assert.equal(snapshot.state, 'completed');
  assert.equal(snapshot.finishPending, true);
  assert.equal(f.calls.length, 1);
  const restored = session(f.config, first.key);
  assert.match((await restored.handleCommand('compact', [])).reply!, /结束状态尚未同步/);
  f.control.finishStatus = 200;
  f.control.decide = (action, id) => {
    if (action === 'finish') ended.add(id);
    return action === 'finish' ? { state: 'completed', allowed: false, spendable_units: 0, debt_units: 10 } : {};
  };
  assert.equal((await restored.handleMessage('new goal before old sync')).text, 'done');
  assert.equal(f.calls.length, 2);
  const nextRoot = f.calls[1].headers['x-catsco-root-task-id'];
  assert.notEqual(nextRoot, snapshot.taskId);
  const store = SessionStore.getInstance();
  assert.deepEqual(store.loadRuntimeState(first.key).parkedCreditTasks, [snapshot]);
  assert.match((await restored.handleCommand('resume', [])).reply!, /结束状态已同步/);
  assert.equal(ended.size, 2);
  assert.equal(f.calls.length, 2);
  assert.deepEqual(f.actions.filter(a => a.task_id === snapshot.taskId && a.action !== 'status').map(a => a.action),
    ['start', 'finish', 'finish']);
  assert.equal(store.loadRuntimeState(first.key).creditTask!.taskId, nextRoot);
  assert.deepEqual(store.loadRuntimeState(first.key).parkedCreditTasks, []);
});

test('lost budget resume context preserves the old checkpoint and allows new chat on a fresh root', async t => {
  const f = await relay(t);
  const config: ChatConfig = { ...f.config, model: 'deepseek-flash', openaiApiMode: 'responses', maxTokens: 24_000 };
  const first = session(config);
  const store = SessionStore.getInstance();
  const root = randomUUID();
  const pending = 'original request';
  const history: Message[] = [
    ...[pending, 'continue the original task'].map((content, index): Message => ({
      role: 'user', content, __episodeId: `resume-${index}`, __episodeInputKind: 'root',
      __runtimeObservation: true, runtimeObservationSource: 'credit_resume',
    })),
    { role: 'user', content: pending, __remoteContextSource: 'catscompany.agent_context' },
  ];
  store.saveContext(first.key, history);
  const savedHistory = store.loadContext(first.key);
  store.saveRuntimeState(first.key, { creditTask: { taskId: root, enabled: true, state: 'paused',
    startSent: true, pendingInput: pending, manualResumeGuard: 'budget' } });
  for (const spendable of [23_000_000, 1_000_000_000]) {
    f.control.spendable = spendable;
    const restored = session(config, first.key);
    assert.match((await restored.handleCommand('resume', [])).reply!, /无法在保存的会话中定位原输入/);
    assert.match((await restored.handleMessage('tool dispatch', { dispatchedAsTool: true })).text, /无法在保存的会话中定位原输入/);
    assert.deepEqual(store.loadContext(first.key), savedHistory);
  }
  assert.equal(f.actions.length, 0);
  assert.equal(f.calls.length, 0);
  const saved = store.loadRuntimeState(first.key).creditTask!;
  assert.equal(saved.taskId, root);
  assert.equal(saved.pendingInput, pending);
  assert.equal(saved.state, 'paused');
  assert.equal(saved.manualResumeGuard, 'budget');
  const restored = session(config, first.key);
  restored.restoreFromStore();
  assert.equal((await restored.handleMessage('new request', { dispatchedAsTool: false })).text, 'done');
  assert.equal(f.calls.length, 1);
  assert.ok(f.actions.every(a => a.task_id !== root));
  assert.ok(f.actions.some(a => a.action === 'start'));
  assert.ok(f.actions.some(a => a.action === 'finish'));
  assert.deepEqual(store.loadRuntimeState(first.key).parkedCreditTasks, [saved]);
  const restarted = session(config, first.key);
  assert.equal((await restarted.handleCommand('clear', [])).clearRefused, true);
  assert.match((await restarted.handleCommand('resume', [])).reply!, /检查点已保留/);
  assert.equal(f.calls.length, 1);
});

test('clear keeps the paused task until explicit abandonment is acknowledged for its original root', async t => {
  const f = await relay(t);
  f.control.modelStatus = 402;
  const first = session(f.config);
  await first.handleMessage('original request');
  const store = SessionStore.getInstance();
  const oldRoot = store.loadRuntimeState(first.key).creditTask!.taskId;
  const history = store.loadContext(first.key);
  assert.ok(history?.some(message => message.content === 'original request'));
  const actionsBefore = f.actions.length;
  for (const args of [[], ['--all']]) {
    assert.equal((await first.handleCommand('clear', args)).clearRefused, true);
    assert.deepEqual(store.loadContext(first.key), history);
  }
  assert.equal(f.actions.length, actionsBefore);
  f.control.finishStatus = 503;
  assert.equal((await first.handleCommand('clear', ['--abandon'])).clearRefused, true);
  assert.deepEqual(store.loadContext(first.key), history);
  const saved = store.loadRuntimeState(first.key).creditTask!;
  assert.equal(saved.finishPending, true);
  assert.equal(saved.pendingInput, 'original request');
  const restored = session(f.config, first.key);
  assert.match((await restored.handleMessage('tool dispatch', { dispatchedAsTool: true })).text, /结束状态尚未同步/);
  f.control.finishStatus = 200;
  f.control.modelStatus = 200;
  assert.equal((await restored.handleCommand('clear', ['--all', '--abandon'])).reply, '历史已清空，文件已删除');
  assert.equal((await restored.handleMessage('new request')).text, 'done');
  assert.equal(f.calls.length, 2);
  assert.deepEqual(f.actions.filter(action => action.task_id === oldRoot && action.action === 'finish').length, 2);
  assert.equal(f.actions.filter(action => action.action === 'resume').length, 0);
  assert.notEqual(f.calls[1].headers['x-catsco-root-task-id'], oldRoot);
});

test('explicit Relay balance error is reported and stops model retries', async t => {
  const f = await relay(t);
  f.control.respond = (_body, _headers, res) => {
    res.statusCode = 402;
    res.end(JSON.stringify({ error: { code: 'insufficient_balance', message: 'insufficient credit' } }));
    return true;
  };
  const s = session(f.config, `credit-task-${randomUUID()}`);
  assert.equal((await s.handleMessage('test balance gate')).text, '余额不足');
  assert.equal(f.calls.length, 1);
});

const relayAccountingError = { error: { type: 'api_error', param: null, code: 'credit_request_failed',
  message: 'credit request could not be accounted' } };

for (const outcome of ['success', 'restored duplicate input', 'unpaired historical episode', 'gate recovers after reload',
  'required too large', 'unclosed legacy turn', 'missing tool result', 'repeated tool', 'textual replay',
  'partial stream', 'accounting 402', 'ordinary 402', 'ordinary 409'] as const) {
  test(`manual resume keeps the original context: ${outcome}`, async t => {
    const f = await relay(t);
    const config: ChatConfig = { ...f.config, model: 'deepseek-flash', openaiApiMode: 'responses',
      maxTokens: 24_000, contextWindowTokens: 1_000_000 };
    const root = `saved-${randomUUID()}`;
    const pending = outcome === 'required too large' ? '现'.repeat(22_000) : 'Continue the original goal unchanged';
    const old = '合'.repeat(Math.ceil(519 * 1024 / 3)); // Synthetic fixture; UTF-8 bytes, not JS code units.
    const structured = outcome === 'restored duplicate input' || outcome === 'unpaired historical episode';
    const denseHistory = outcome === 'restored duplicate input';
    const historicalToolCall = (id: string) => ({ id, type: 'function' as const,
      function: { name: 'noop', arguments: '{}' } });
    const historical: Message[] = structured ? [
      { role: 'user', content: 'Earlier continuity checkpoint\n' + '摘'.repeat(1770),
        __checkpointSummary: true, __episodeId: 'checkpoint' },
      ...Array.from({ length: denseHistory ? 36 : 1 }, (_, index): Message[] => {
        const id = `checkpoint-tool-${index}`;
        return [
          { role: 'assistant', content: 'Historical operation ' + 'a'.repeat(650), __episodeId: 'checkpoint',
            tool_calls: [historicalToolCall(id)] },
          { role: 'tool', content: '旧'.repeat(denseHistory ? 1100 : 40_000), __episodeId: 'checkpoint', tool_call_id: id, name: 'noop' },
        ];
      }).flat(),
      ...Array.from({ length: denseHistory ? 41 : 2 }, (_, index): Message[] => {
        const id = `old-${index}`;
        const pairs = Array.from({ length: denseHistory ? (index < 35 ? 4 : 2) : 1 }, (_, pair) => `${id}-call-${pair}`);
        const batches = denseHistory && index < 35 ? [pairs.slice(0, 2), ...pairs.slice(2).map(call => [call])] : pairs.map(call => [call]);
        return [
          { role: 'user', content: index === 10 || index === 23 || !denseHistory ? pending : 'Earlier request',
            __episodeId: id, __episodeInputKind: 'root' },
          ...(denseHistory && index < 11 ? [{ role: 'user' as const, content: 'Earlier turn follow-up',
            __episodeId: id, __episodeInputKind: 'pending' as const }] : []),
          ...batches.flatMap((calls): Message[] => [
            { role: 'assistant', content: 'Historical operation', __episodeId: id, tool_calls: calls.map(historicalToolCall) },
            ...(denseHistory ? calls.map(call => ({ role: 'tool' as const, content: '合'.repeat(980),
              __episodeId: id, tool_call_id: call, name: 'noop' })) : []),
          ]),
          { role: 'assistant', content: denseHistory ? 'Prior reply' : old, __episodeId: id },
        ];
      }).flat(),
    ] : [
      { role: 'user', content: 'Prior completed text-only discussion' },
      { role: 'assistant', content: old },
    ];
    const active = structured ? { __episodeId: 'active' } : {};
    const history: Message[] = [
      { role: 'system', content: 'Test system prompt' },
      ...historical,
      ...(outcome === 'unclosed legacy turn' ? [{ role: 'assistant' as const, content: 'Still working on that turn' }] : []),
      { role: 'user', content: pending, ...active, ...(structured ? { __episodeInputKind: 'root' as const } : {}) },
      { role: 'assistant', content: 'Saving progress', ...active, tool_calls: [{ id: 'saved-tool', type: 'function',
        function: { name: 'noop', arguments: '{"a":1,"b":2}' } }] },
      ...(outcome === 'missing tool result' ? [] : [{ role: 'tool' as const,
        tool_call_id: 'saved-tool', name: 'noop', content: 'Saved, do not repeat', ...active }]),
      ...Array.from({ length: denseHistory ? 7 : structured ? 1 : 0 }, (_, index): Message => ({
        role: 'user', content: `Saved runtime observation ${index} ${'示'.repeat(60)}`, __runtimeObservation: true,
        __episodeInputKind: 'root', __episodeId: `observation-${index}`,
      })),
    ];
    if (denseHistory) {
      assert.equal(history.length - 1, 445); // Exclude the separately supplied system prompt.
      const savedBytes = Buffer.byteLength(JSON.stringify(history));
      assert.ok(savedBytes >= 600_000 && savedBytes <= 670_000, `saved bytes: ${savedBytes}`);
    }
    const key = `credit-task-${randomUUID()}`;
    const store = SessionStore.getInstance();
    const reason = outcome === 'ordinary 409' || outcome === 'ordinary 402' || outcome === 'accounting 402'
      ? '模型请求的额度或权限门禁未通过，需手动恢复' : LEGACY_CREDIT_GATE_PAUSE;
    assert.ok(store.saveContext(key, history));
    assert.ok(store.saveRuntimeState(key, { creditTask: { taskId: root, enabled: true, startSent: true, state: 'paused',
      reason, pendingInput: pending, ...(structured ? { manualResumeGuard: 'budget' as const } : {}) } }));
    let dispatched = 0;
    const createSession = () => session(config, key, {
      getToolDefinitions: () => [
        { name: 'noop', description: 'Save progress', parameters: { type: 'object', properties: {} } },
        { name: 'send_file', description: 'Send a file', parameters: { type: 'object', properties: {} }, transcriptMode: 'outbound_file' },
      ],
      executeTool: async () => { dispatched++; throw Error('must not execute twice'); },
    });
    let s = createSession();
    s.restoreFromStore();
    f.control.spendable = 1;
    f.control.decide = () => ({ plan_tier: 1 });
    let legacyCalls = 0;
    f.control.respond = (body, headers, res) => {
      // This fake user has legacy entitlement, but a supplied root always
      // uses the credit ledger and its original task binding.
      if (!headers['x-catsco-root-task-id']) { legacyCalls++; return false; }
      if (headers['x-catsco-root-task-id'] !== root) { res.statusCode = 403; res.end('{}'); return true; }
      if (outcome === 'ordinary 409' || outcome === 'ordinary 402' || (outcome === 'accounting 402' && f.calls.length === 1)) {
        res.statusCode = outcome === 'ordinary 409' ? 409 : 402;
        res.end(JSON.stringify(outcome === 'ordinary 402' ? { error: { message: 'model forbidden' } } : relayAccountingError));
        return true;
      }
      if (!['repeated tool', 'partial stream', 'textual replay'].includes(outcome)) return false;
      res.setHeader('Content-Type', 'text/event-stream');
      const event = (type: string, payload: any) => `event: ${type}\ndata: ${JSON.stringify({ type, ...payload })}\n\n`;
      if (outcome === 'partial stream') {
        res.end(event('response.output_text.delta', { delta: 'partial' }) + event('response.failed', {
          response: { status: 'failed', error: relayAccountingError.error },
        }));
      } else if (outcome === 'textual replay') {
        const replay = '[历史工具调用已转为摘要：DeepSeek thinking replay 缓存缺失，工具=send_file，id=saved-file，参数={"file_name":"old.txt","file_path":"old.txt"}]';
        res.end(event('response.completed', { response: { status: 'completed', output: [
          { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: replay }] },
        ] } }));
      } else {
        res.end(event('response.completed', { response: { id: 'repeat-response', status: 'completed', output: [
          { type: 'function_call', call_id: 'new-tool-id', name: 'noop',
            arguments: '{"b":2,"a":1}' },
        ] } }));
      }
      return true;
    };
    assert.match((await s.handleMessage('tool dispatch', { dispatchedAsTool: true })).text, /点数账务未通过/);
    assert.equal(f.calls.length, 0);
    if (outcome === 'gate recovers after reload') {
      f.control.allowed = false;
      assert.match((await s.handleCommand('resume', [])).reply!, /余额不足/);
      assert.equal(f.calls.length, 0);
      assert.equal(store.loadRuntimeState(key).creditTask!.manualResumeGuard, 'budget');
      assert.notEqual(store.loadRuntimeState(key).creditTask!.reason, LEGACY_CREDIT_GATE_PAUSE);
      s = createSession();
      s.restoreFromStore();
      f.control.allowed = true;
    }
    if (outcome === 'accounting 402') {
      assert.match((await s.handleCommand('resume', [])).reply!, /点数账务未通过/);
      assert.equal(f.calls.length, 1); // No automatic resize on the ambiguous Relay 402.
      assert.ok(f.calls[0].wireBytes >= 519 * 1024);
      assert.equal(store.loadRuntimeState(s.key).creditTask!.reason, CREDIT_ACCOUNTING_PAUSE);
    }
    const { reply } = await s.handleCommand('resume', []);
    assert.equal(dispatched, 0);
    assert.equal(legacyCalls, 0);
    assert.ok(f.actions.length > 0 && f.actions.every(action => action.task_id === root));
    assert.equal(f.actions.some(action => action.action === 'start'), false);
    const snapshot = store.loadRuntimeState(s.key).creditTask!;
    const retained = store.loadContext(s.key)!;
    for (const original of history.slice(1)) {
      assert.ok(retained.some(message => message.role === original.role && message.content === original.content), original.role);
    }
    assert.equal(retained.filter(message => message.content === pending).length, structured ? 3 : 1);
    const blocked = ['missing tool result', 'unpaired historical episode'].includes(outcome);
    const failed = blocked || ['repeated tool', 'textual replay', 'partial stream', 'ordinary 402', 'ordinary 409'].includes(outcome);
    if (!failed) {
      assert.equal(reply, 'done');
      assert.equal(snapshot.state, 'completed');
      assert.equal(snapshot.manualResumeGuard, undefined);
      assert.equal(f.actions.filter(action => action.action === 'finish').length, 1);
    } else {
      assert.equal(snapshot.state, 'paused');
      assert.equal(snapshot.pendingInput, pending);
      assert.equal(f.actions.some(action => action.action === 'finish'), false);
      if (blocked) assert.match(snapshot.reason!, /完整保留工具结果/);
      if (outcome === 'repeated tool') assert.match(snapshot.reason!, /重复了已保存的工具调用/);
      if (outcome === 'textual replay') assert.match(snapshot.reason!, /文本形式的工具回放/);
      if (outcome === 'ordinary 409' || outcome === 'ordinary 402') assert.notEqual(snapshot.reason, CREDIT_ACCOUNTING_PAUSE);
    }
    if (blocked) {
      assert.equal(f.calls.length, 0);
    } else {
      assert.equal(f.calls.length, outcome === 'accounting 402' ? 2 : 1);
      const { body, wireBytes, headers } = f.calls.at(-1)!;
      assert.equal(headers.authorization, 'Bearer test-relay-key');
      assert.equal(body.model, 'deepseek-flash');
      assert.equal(body.max_output_tokens, 24_000);
      assert.ok(wireBytes >= 519 * 1024);
      assert.match(body.instructions, /^Test system prompt\b/);
      assert.match(body.instructions, /transient_runtime_observation_rules/);
      assert.ok(JSON.stringify(body).includes(pending));
      assert.ok(body.tools.some((tool: any) => tool.name === 'noop'));
      const exchange = body.input.filter((item: any) => item.call_id === 'saved-tool');
      assert.deepEqual(exchange.map((item: any) => item.type), ['function_call', 'function_call_output']);
      assert.equal(exchange[1].output, 'Saved, do not repeat');
      if (denseHistory) {
        const checkpointOutputs = body.input.filter((item: any) => item.type === 'function_call_output'
          && item.call_id?.startsWith('checkpoint-tool-'));
        assert.equal(checkpointOutputs.length, 36);
        assert.ok(checkpointOutputs.every((item: any) => item.output === '旧'.repeat(1100)));
        assert.ok(body.input.some((item: any) => item.call_id?.startsWith('old-')));
      }
    }
  });
}

test('enterParentTurn keeps a re-entered root task running when a background child finishes mid-turn', async t => {
  const f = await relay(t);
  const root = new CreditTaskRuntime(f.config);
  let releaseChild!: () => void;
  const childGate = new Promise<void>(resolve => { releaseChild = resolve; });
  let childPromise!: Promise<void>;

  await root.run(async () => {
    const releaseFirst = root.enterParentTurn({ resetCompleted: true });
    await root.start();
    childPromise = root.child(async () => {
      await childGate;
    });
    // While the parent lease is still held, complete() must NOT finish even with 0 children;
    // release first so complete() leaves parentCompleted=true while child is still active.
    releaseFirst();
    await root.complete();
  });

  // First parent turn completed while child is still active; task must remain running.
  assert.equal(root.snapshot.state, 'running');
  assert.equal(f.actions.filter(action => action.action === 'finish').length, 0);

  // Default enterParentTurn() (resetCompleted=false) keeps parentCompleted=true yet still
  // blocks child completion AND explicit complete()/settleIfComplete() until released.
  const releaseFollowUp = root.enterParentTurn();
  releaseChild();
  await childPromise;
  await root.complete();

  assert.equal(root.snapshot.state, 'running');
  assert.equal(f.actions.filter(action => action.action === 'finish').length, 0);
  await root.status();

  // Releasing twice is idempotent; settling after release finishes the task cleanly once.
  releaseFollowUp();
  releaseFollowUp();
  await root.settleIfComplete();
  assert.equal(root.snapshot.state, 'completed');
  assert.equal(f.actions.filter(action => action.action === 'finish').length, 1);
});

test('sync throw before execute() in manual resume does not leak activeParents lease', async t => {
  const f = await relay(t);
  const config: ChatConfig = {
    ...f.config,
    model: 'deepseek-flash',
    openaiApiMode: 'responses',
  };
  const s = session(config);
  const pausedTask = new CreditTaskRuntime(config, {
    taskId: randomUUID(),
    state: 'paused',
    enabled: true,
    startSent: true,
    pendingInput: 'original input',
    manualResumeGuard: 'budget',
  });
  (s as any).creditTask = pausedTask;
  (s as any).lifecycleManager.loadContextForResume = () => {
    throw new Error('fork snapshot unreadable');
  };

  await assert.rejects(
    () => (s as any).handleInput('original input', undefined, 'credit_resume_first_input', false, pausedTask),
    /fork snapshot unreadable/,
  );
  // Because enterParentTurn() now runs inside execute(), activeParents must stay 0 (no lease leak).
  assert.equal((pausedTask as any).activeParents, 0);
  await pausedTask.complete();
  assert.equal(pausedTask.snapshot.state, 'paused');
});

for (const creditEnabled of [false, true]) {
  test(`queued runtime observation re-entering a running creditTask survives a sibling child finishing mid-turn (enabled=${creditEnabled})`, async t => {
    const f = await relay(t);
    f.control.enabled = creditEnabled;

    let releaseSiblingChild!: () => void;
    const siblingChildGate = new Promise<void>(resolve => { releaseSiblingChild = resolve; });
    let siblingChildDone!: Promise<void>;
    let followUpModelCalls = 0;
    let followUpToolExecuted = false;

    const s = session(f.config, undefined, {
      getToolDefinitions: () => [
        { name: 'spawn_sibling', description: 'Spawn background sibling child', parameters: { type: 'object', properties: {} } },
        { name: 'check_sibling', description: 'Check sibling result', parameters: { type: 'object', properties: {} } },
      ],
      executeTool: async (call: any) => {
        const toolName = call.function?.name ?? call.name;
        if (toolName === 'spawn_sibling') {
          const activeTask = currentCreditTask();
          assert.ok(activeTask, 'tool execution must run inside the active root credit task');
          siblingChildDone = activeTask.child(async () => {
            await siblingChildGate;
          });
          return { role: 'tool', tool_call_id: call.id, name: toolName, content: 'spawned', ok: true };
        }
        followUpToolExecuted = true;
        return { role: 'tool', tool_call_id: call.id, name: toolName, content: 'sibling ok', ok: true };
      },
    });

    // Turn 1 of the initial user message requests spawn_sibling, Turn 2 finishes initial user message
    // while siblingChild is still active (leaving parentCompleted=true, children=1, state='running').
    let initialCalls = 0;
    f.control.respond = (_body, _headers, res) => {
      if (initialCalls === 0) {
        initialCalls++;
        res.setHeader('Content-Type', 'text/event-stream');
        res.end(`data: ${JSON.stringify({ choices: [{ delta: { tool_calls: [{ index: 0, id: 'call-spawn', type: 'function', function: { name: 'spawn_sibling', arguments: '{}' } }] }, finish_reason: 'tool_calls' }] })}\n\ndata: [DONE]\n\n`);
        return true;
      }
      if (initialCalls === 1) {
        initialCalls++;
        return false; // default 'done'
      }
      // Follow-up runtime observation turn:
      // Call 1 returns a tool_call, and BEFORE returning it we let siblingChild finish!
      // On buggy base, siblingChild's finally marks the task 'completed' mid-turn and
      // the pre-tool checkCreditTask throws CreditTaskPausedError.
      if (followUpModelCalls === 0) {
        followUpModelCalls++;
        releaseSiblingChild();
        void siblingChildDone.then(() => {
          res.setHeader('Content-Type', 'text/event-stream');
          res.end(`data: ${JSON.stringify({ choices: [{ delta: { tool_calls: [{ index: 0, id: 'call-check', type: 'function', function: { name: 'check_sibling', arguments: '{}' } }] }, finish_reason: 'tool_calls' }] })}\n\ndata: [DONE]\n\n`);
        });
        return true;
      }
      followUpModelCalls++;
      return false; // default 'done'
    };

    const firstResult = await s.handleMessage('run parallel work');
    assert.equal(firstResult.taskOutcome, 'completed');
    const rootTask = (s as any).creditTask as CreditTaskRuntime;
    assert.equal(rootTask.snapshot.state, 'running');

    // Now drain a queued observation outside any child() scope (re-entering this.creditTask).
    const obsResult = await s.handleRuntimeObservation('子agent1 完成，继续处理');
    assert.equal(obsResult.taskOutcome, 'completed');
    assert.equal(obsResult.text, 'done');
    assert.equal(followUpToolExecuted, true);
    assert.equal(rootTask.snapshot.state, 'completed');
    assert.equal(f.actions.filter(action => action.action === 'finish').length, creditEnabled ? 1 : 0);
  });
}

test('inherited-context observation timer firing after first child exits survives last sibling child finishing mid-turn', async t => {
  const f = await relay(t);
  f.control.enabled = false;

  let releaseSecondChild!: () => void;
  const secondChildGate = new Promise<void>(resolve => { releaseSecondChild = resolve; });
  let firstChildDone!: Promise<void>;
  let secondChildDone!: Promise<void>;
  let timerResultPromise!: Promise<any>;
  let followUpCalls = 0;
  let followUpToolExecuted = false;

  const s = session(f.config, undefined, {
    getToolDefinitions: () => [
      { name: 'spawn_two', description: 'Spawn two children', parameters: { type: 'object', properties: {} } },
      { name: 'check_second', description: 'Check second child', parameters: { type: 'object', properties: {} } },
    ],
    executeTool: async (call: any) => {
      const toolName = call.function?.name ?? call.name;
      if (toolName === 'spawn_two') {
        const activeTask = currentCreditTask()!;
        // First child schedules a deferred timer (capturing AsyncLocalStorage) and exits its child() scope.
        let triggerTimer!: () => void;
        const timerGate = new Promise<void>(resolve => { triggerTimer = resolve; });
        firstChildDone = activeTask.child(async () => {
          timerResultPromise = timerGate.then(() => s.handleRuntimeObservation('批量汇总：子agent1 已完成'));
        });
        secondChildDone = activeTask.child(async () => {
          await secondChildGate;
        });
        (s as any).__triggerBatchTimer = triggerTimer;
        return { role: 'tool', tool_call_id: call.id, name: toolName, content: 'spawned two', ok: true };
      }
      followUpToolExecuted = true;
      return { role: 'tool', tool_call_id: call.id, name: toolName, content: 'second ok', ok: true };
    },
  });

  let initialCalls = 0;
  f.control.respond = (_body, _headers, res) => {
    if (initialCalls === 0) {
      initialCalls++;
      res.setHeader('Content-Type', 'text/event-stream');
      res.end(`data: ${JSON.stringify({ choices: [{ delta: { tool_calls: [{ index: 0, id: 'call-spawn-two', type: 'function', function: { name: 'spawn_two', arguments: '{}' } }] }, finish_reason: 'tool_calls' }] })}\n\ndata: [DONE]\n\n`);
      return true;
    }
    if (initialCalls === 1) {
      initialCalls++;
      return false;
    }
    if (followUpCalls === 0) {
      followUpCalls++;
      releaseSecondChild();
      void secondChildDone.then(() => {
        res.setHeader('Content-Type', 'text/event-stream');
        res.end(`data: ${JSON.stringify({ choices: [{ delta: { tool_calls: [{ index: 0, id: 'call-check-second', type: 'function', function: { name: 'check_second', arguments: '{}' } }] }, finish_reason: 'tool_calls' }] })}\n\ndata: [DONE]\n\n`);
      });
      return true;
    }
    followUpCalls++;
    return false;
  };

  assert.equal((await s.handleMessage('run batch observation race')).taskOutcome, 'completed');
  await firstChildDone;
  const rootTask = (s as any).creditTask as CreditTaskRuntime;
  assert.equal(rootTask.snapshot.state, 'running');

  // Fire deferred callback inside inherited AsyncLocalStorage after firstChild has already exited child().
  (s as any).__triggerBatchTimer();
  const obsResult = await timerResultPromise;
  assert.equal(obsResult.taskOutcome, 'completed');
  assert.equal(obsResult.text, 'done');
  assert.equal(followUpToolExecuted, true);
  assert.equal(rootTask.snapshot.state, 'completed');
});

test('executeInput preserves CreditTaskPausedError message instead of falling back to pauseMessage when task is not paused', async t => {
  const f = await relay(t);
  const s = session(f.config);
  const completedTask = new CreditTaskRuntime(f.config, {
    taskId: randomUUID(),
    state: 'completed',
    startSent: true,
    enabled: false,
    finishPending: false,
  });
  (s as any).creditTask = completedTask;
  // Simulate a runner throwing CreditTaskPausedError when the creditTask is already completed (not paused).
  (s as any).turnController = {
    run: async () => {
      throw new CreditTaskPausedError('原任务已结束，不能附着新步骤继续调用。');
    },
  };

  const result = await (s as any).executeInput('继续');
  assert.equal(result.taskOutcome, 'failed');
  assert.equal(result.text, '原任务已结束，不能附着新步骤继续调用。');
});
