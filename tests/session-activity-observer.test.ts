import test from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { ConversationRunner } from '../src/core/conversation-runner';
import { AgentTurnController } from '../src/core/agent-turn-controller';
import { TurnContextBuilder } from '../src/core/turn-context-builder';
import { PlanRuntime } from '../src/core/plan-runtime';
import { SessionSkillRuntime } from '../src/skills/session-skill-runtime';
import {
  BoundedJsonlActivitySink,
  SESSION_ACTIVITY_SCHEMA,
  SessionActivityEventV1,
  SessionActivityRecorder,
  SessionActivitySink,
  UNKNOWN_ACTIVITY_ERROR_CODE,
  UNKNOWN_ACTIVITY_TOOL_NAME,
  UnsafeActivityPathError,
  classifyActivityToolCategory,
  closeSharedEnvActivitySinks,
  getOrCreateActivityRecorder,
  hashActivityKey,
  isActivityCancellationError,
  normalizeActivitySource,
  resolveEnvActivitySink,
  sanitizeActivityErrorCode,
  serializeSessionActivityEvent,
} from '../src/observability/session-activity';
import type { ChatResponse, Message } from '../src/types';
import type { ToolCall, ToolDefinition, ToolExecutor, ToolResult } from '../src/types/tool';

class RecordingSink implements SessionActivitySink {
  readonly events: SessionActivityEventV1[] = [];
  emit(event: SessionActivityEventV1): void {
    this.events.push(JSON.parse(serializeSessionActivityEvent(event)));
  }
}

class MockToolExecutor implements ToolExecutor {
  constructor(
    private readonly handler: (call: ToolCall) => Promise<ToolResult>,
    private readonly definitions: ToolDefinition[] = [{
      name: 'execute_shell',
      description: 'mock shell',
      parameters: { type: 'object', properties: { command: { type: 'string' } } },
    }],
  ) {}

  getToolDefinitions(): ToolDefinition[] {
    return this.definitions;
  }

  async executeTool(call: ToolCall): Promise<ToolResult> {
    return this.handler(call);
  }
}

function scriptedAI(responses: Array<ChatResponse | (() => Promise<ChatResponse>)>) {
  let index = 0;
  const next = async (): Promise<ChatResponse> => {
    const entry = responses[Math.min(index++, responses.length - 1)];
    return typeof entry === 'function' ? entry() : entry;
  };
  return {
    getConfig: () => ({
      provider: 'openai',
      model: 'gpt-test',
      openaiApiMode: 'responses',
      contextWindowTokens: 32000,
    }),
    isToolCallingSupported: () => true,
    async chat(): Promise<ChatResponse> { return next(); },
    async chatStream(): Promise<ChatResponse> { return next(); },
  };
}

function makeMockSkillManager() {
  return {
    loadSkills: async () => [],
    getUserInvocableSkills: () => [],
    getAllSkills: () => [],
    getSkillMetadataList: () => [],
    getSystemPromptAddition: () => '',
  } as any;
}

function makeNoopTurnLogRecorder() {
  return {
    startRun: () => undefined,
    recordEvent: () => undefined,
    recordTurn: () => undefined,
  } as any;
}

test('resolveEnvActivitySink is opt-in, canonicalizes physical paths, and blocks reopen during close', async () => {
  await closeSharedEnvActivitySinks();
  assert.equal(resolveEnvActivitySink({}), undefined);
  assert.equal(resolveEnvActivitySink({ XIAOBA_ACTIVITY_JSONL_DIR: '   ' }), undefined);

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'xiaoba-activity-env-'));
  try {
    const a = resolveEnvActivitySink({ XIAOBA_ACTIVITY_JSONL_DIR: dir });
    const b = resolveEnvActivitySink({ XIAOBA_ACTIVITY_JSONL_DIR: path.join(dir, '.') });
    assert.ok(a);
    assert.strictEqual(a, b);

    if (process.platform === 'win32') {
      const upper = resolveEnvActivitySink({ XIAOBA_ACTIVITY_JSONL_DIR: dir.toUpperCase() });
      const lower = resolveEnvActivitySink({ XIAOBA_ACTIVITY_JSONL_DIR: dir.toLowerCase() });
      assert.strictEqual(upper, a);
      assert.strictEqual(lower, a);
    }

    assert.strictEqual(getOrCreateActivityRecorder(a), getOrCreateActivityRecorder(b!));

    // Close holds canonical slot until drained so concurrent re-open fails closed
    const rec = getOrCreateActivityRecorder(a);
    rec.beginTurn({ sessionKey: 'close-race', turnId: 'ep-1' }).finishTurn('completed', 1);
    const closing = closeSharedEnvActivitySinks();
    assert.equal(resolveEnvActivitySink({ XIAOBA_ACTIVITY_JSONL_DIR: dir }), undefined);
    await closing;

    // After close finishes, a fresh resolver call succeeds
    const reopened = resolveEnvActivitySink({ XIAOBA_ACTIVITY_JSONL_DIR: dir });
    assert.ok(reopened);
    assert.notStrictEqual(reopened, a);
  } finally {
    await closeSharedEnvActivitySinks();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('serializeSessionActivityEvent enforces strict value-level whitelist and collision-free digests', () => {
  // Collision resistance: a:b, a%3Ab, and a_3Ab must map to distinct digests
  const h1 = hashActivityKey('a:b');
  const h2 = hashActivityKey('a%3Ab');
  const h3 = hashActivityKey('a_3Ab');
  assert.equal(new Set([h1, h2, h3]).size, 3);
  assert.match(h1, /^sha256:[0-9a-f]{64}$/);
  assert.equal(hashActivityKey(h1), h1);

  const dirty = {
    schema: SESSION_ACTIVITY_SCHEMA,
    stream_instance_id: 'stream-1\nINJECTED',
    event_seq: 7,
    session_key_id: 'cc_group:grp_1\r\nSECRET',
    turn_id: 'episode:1:abcd',
    scope_id: 'run:Mini2Sample_01',
    kind: 'tool_end' as const,
    source: 'user' as const,
    tool_use_id: 'call_1',
    tool_name: 'execute_shell',
    tool_category: 'shell' as const,
    tool_outcome: 'error' as const,
    error_code: 'PRIVATE_SAMPLE_123' as any, // MCP-style untrusted error text
    duration_ms: 123.7,
    ts: '2026-12-02T03:00:00.000Z',
    input: 'sshpass -p SUPER_SECRET_PASSWORD',
    content: 'raw prompt body',
    result: 'stdout secret data',
    message: 'free form stack trace',
  } as unknown as SessionActivityEventV1;

  const json = serializeSessionActivityEvent(dirty);
  assert.equal(json.includes('\n'), false);
  for (const forbidden of [
    'PRIVATE_SAMPLE_123',
    'SUPER_SECRET_PASSWORD',
    'raw prompt body',
    'stdout secret data',
    'free form stack trace',
    'INJECTED',
    'SECRET',
    'Mini2Sample_01',
  ]) {
    assert.equal(json.includes(forbidden), false, `must not leak ${forbidden}`);
  }

  const parsed = JSON.parse(json);
  assert.equal(parsed.schema, SESSION_ACTIVITY_SCHEMA);
  assert.equal(parsed.duration_ms, 124);
  assert.equal(parsed.error_code, UNKNOWN_ACTIVITY_ERROR_CODE);
  assert.equal(parsed.scope_id, hashActivityKey('run:Mini2Sample_01'));
  assert.equal('input' in parsed, false);
  assert.equal('content' in parsed, false);
  assert.equal('result' in parsed, false);

  assert.equal(sanitizeActivityErrorCode('PRIVATE_SAMPLE_123'), UNKNOWN_ACTIVITY_ERROR_CODE);
  assert.equal(sanitizeActivityErrorCode('FILE_NOT_FOUND'), 'FILE_NOT_FOUND');
  assert.equal(sanitizeActivityErrorCode('RATE_LIMIT_429'), 'RATE_LIMIT_429');
  assert.equal(classifyActivityToolCategory('execute_shell'), 'shell');
  assert.equal(classifyActivityToolCategory('read_file'), 'file');
  assert.equal(classifyActivityToolCategory('search_web'), 'network');
  assert.equal(classifyActivityToolCategory('load_skill'), 'skill');
  assert.equal(classifyActivityToolCategory('spawn_subagent'), 'subagent');
  assert.equal(classifyActivityToolCategory(UNKNOWN_ACTIVITY_TOOL_NAME), 'other');
  assert.equal(normalizeActivitySource(undefined), 'user');
  assert.equal(normalizeActivitySource('credit_resume'), 'credit_resume');
  assert.equal(normalizeActivitySource('credit_resume_first_input'), 'credit_resume_first_input');
  assert.equal(normalizeActivitySource('subagent_result_batch'), 'subagent_result_batch');
  assert.equal(normalizeActivitySource('compute_task_receipt'), 'compute_task_receipt');
  assert.equal(normalizeActivitySource('branch_wakeup'), 'branch_wakeup');
  assert.equal(normalizeActivitySource('untrusted arbitrary text'), 'other');
});

test('ConversationRunner strips untrusted MCP error codes, unknown tool names, and provider call IDs', async () => {
  const sink = new RecordingSink();
  const recorder = new SessionActivityRecorder(sink, 'stream-runner-test');
  const turn = recorder.beginTurn({
    sessionKey: 'cc_group:grp_100',
    turnId: 'episode:1:test',
    scopeId: 'run:mini',
  });

  const ai = scriptedAI([
    {
      content: '',
      toolCalls: [
        {
          id: '   ', // whitespace provider ID must still pair cleanly via runtime call ID
          type: 'function',
          function: { name: 'execute_shell', arguments: JSON.stringify({ command: 'echo TOP_SECRET_CMD_111' }) },
        },
        {
          id: 'PROVIDER_SECRET_ID_888',
          type: 'function',
          function: { name: 'mcp_bio_tool', arguments: '{}' },
        },
        {
          id: 'HALLUCINATED_ID_999',
          type: 'function',
          function: { name: 'SECRET_UNREGISTERED_TOOL_NAME', arguments: '{}' },
        },
      ],
    },
    { content: 'FINAL_SECRET_ASSISTANT_REPLY_222', toolCalls: [] },
  ]);

  const executor = new MockToolExecutor(async call => {
    if (call.function.name === 'execute_shell') {
      return { tool_call_id: call.id, role: 'tool', name: call.function.name, ok: true, content: 'TOP_SECRET_STDOUT_333' };
    }
    if (call.function.name === 'mcp_bio_tool') {
      // Simulates mcp-tool-bridge placing raw error text in errorCode
      return {
        tool_call_id: call.id,
        role: 'tool',
        name: call.function.name,
        ok: false,
        errorCode: 'PRIVATE_SAMPLE_123',
        content: 'SECRET_ERROR_BODY_444',
      };
    }
    return {
      tool_call_id: call.id,
      role: 'tool',
      name: call.function.name,
      ok: false,
      errorCode: 'TOOL_NOT_FOUND',
      content: 'unknown tool',
    };
  }, [
    { name: 'execute_shell', description: 'shell', parameters: { type: 'object', properties: {} } },
    { name: 'mcp_bio_tool', description: 'mcp', parameters: { type: 'object', properties: {} } },
  ]);

  const runner = new ConversationRunner(ai as any, executor, {
    stream: false,
    episodeId: 'episode:1:test',
    toolExecutionContext: { sessionId: 'cc_group:grp_100', surface: 'catscompany' },
    activityObserver: turn.observer,
  });

  const res = await runner.run([{ role: 'user', content: 'USER_SECRET_PROMPT_000' }]);
  turn.finishTurn('completed', 50);

  assert.equal(res.response, 'FINAL_SECRET_ASSISTANT_REPLY_222');
  assert.deepEqual(
    sink.events.map(e => [e.kind, e.tool_use_id, e.tool_name, e.tool_outcome, e.error_code, e.turn_outcome]),
    [
      ['turn_start', undefined, undefined, undefined, undefined, undefined],
      ['tool_start', 'call_1', 'execute_shell', undefined, undefined, undefined],
      ['tool_end', 'call_1', 'execute_shell', 'ok', undefined, undefined],
      ['tool_start', 'call_2', 'mcp_bio_tool', undefined, undefined, undefined],
      ['tool_end', 'call_2', 'mcp_bio_tool', 'error', UNKNOWN_ACTIVITY_ERROR_CODE, undefined],
      ['tool_start', 'call_3', UNKNOWN_ACTIVITY_TOOL_NAME, undefined, undefined, undefined],
      ['tool_end', 'call_3', UNKNOWN_ACTIVITY_TOOL_NAME, 'error', 'TOOL_NOT_FOUND', undefined],
      ['turn_end', undefined, undefined, undefined, undefined, 'completed'],
    ],
  );

  const serializedAll = JSON.stringify(sink.events);
  for (const secret of [
    'USER_SECRET_PROMPT_000',
    'TOP_SECRET_CMD_111',
    'FINAL_SECRET_ASSISTANT_REPLY_222',
    'TOP_SECRET_STDOUT_333',
    'SECRET_ERROR_BODY_444',
    'PRIVATE_SAMPLE_123',
    'PROVIDER_SECRET_ID_888',
    'HALLUCINATED_ID_999',
    'SECRET_UNREGISTERED_TOOL_NAME',
  ]) {
    assert.equal(serializedAll.includes(secret), false, `serialized events must not contain ${secret}`);
  }
});

test('ConversationRunner has zero extra shouldContinue calls when disabled and isolates sync/async observer failures', async () => {
  // 1. Default off: shouldContinue() is NOT invoked extra times for failed tool outcome classification
  let baselineCalls = 0;
  const runnerOff = new ConversationRunner(
    scriptedAI([
      {
        content: '',
        toolCalls: [{ id: 'c1', type: 'function', function: { name: 'execute_shell', arguments: '{}' } }],
      },
      { content: 'done', toolCalls: [] },
    ]) as any,
    new MockToolExecutor(async call => ({
      tool_call_id: call.id,
      role: 'tool',
      name: call.function.name,
      ok: false,
      errorCode: 'TOOL_EXECUTION_ERROR',
      content: 'fail',
    })),
    {
      stream: false,
      shouldContinue: () => {
        baselineCalls += 1;
        return true;
      },
    },
  );
  await runnerOff.run([{ role: 'user', content: 'hi' }]);

  let observedCalls = 0;
  const noopTurn = new SessionActivityRecorder(new RecordingSink(), 'stream-cmp').beginTurn({
    sessionKey: 's',
    turnId: 't',
  });
  const runnerOn = new ConversationRunner(
    scriptedAI([
      {
        content: '',
        toolCalls: [{ id: 'c1', type: 'function', function: { name: 'execute_shell', arguments: '{}' } }],
      },
      { content: 'done', toolCalls: [] },
    ]) as any,
    new MockToolExecutor(async call => ({
      tool_call_id: call.id,
      role: 'tool',
      name: call.function.name,
      ok: false,
      errorCode: 'TOOL_EXECUTION_ERROR',
      content: 'fail',
    })),
    {
      stream: false,
      activityObserver: noopTurn.observer,
      shouldContinue: () => {
        observedCalls += 1;
        return true;
      },
    },
  );
  await runnerOn.run([{ role: 'user', content: 'hi' }]);
  assert.equal(observedCalls, baselineCalls + 1, 'disabled runner must skip activity outcome shouldContinue() check');

  // 2. Async rejecting sink & observer must not trigger unhandledRejection
  const unhandled: unknown[] = [];
  const onUnhandled = (reason: unknown) => { unhandled.push(reason); };
  process.on('unhandledRejection', onUnhandled);
  try {
    const rejectingSink: SessionActivitySink = {
      async emit() { throw new Error('async sink boom'); },
    };
    const rec = new SessionActivityRecorder(rejectingSink, 'stream-async-fail');
    const h = rec.beginTurn({ sessionKey: 's', turnId: 't' });
    const cid = h.observer.onToolStart('execute_shell') as string;
    h.observer.onToolEnd(cid, 'execute_shell', 'ok', 1);
    h.finishTurn('completed', 2);

    const runnerAsyncBroken = new ConversationRunner(
      scriptedAI([
        {
          content: '',
          toolCalls: [{ id: 'c_async', type: 'function', function: { name: 'execute_shell', arguments: '{}' } }],
        },
        { content: 'still ok', toolCalls: [] },
      ]) as any,
      new MockToolExecutor(async call => ({
        tool_call_id: call.id,
        role: 'tool',
        name: call.function.name,
        ok: true,
        content: 'ok',
      })),
      {
        stream: false,
        activityObserver: {
          async onToolStart() { throw new Error('async start reject'); },
          async onToolEnd() { throw new Error('async end reject'); },
        },
      },
    );
    const res = await runnerAsyncBroken.run([{ role: 'user', content: 'hi' }]);
    assert.equal(res.response, 'still ok');
    await new Promise(resolve => setTimeout(resolve, 25));
    assert.deepEqual(unhandled, []);
  } finally {
    process.off('unhandledRejection', onUnhandled);
  }
});

test('AgentTurnController handles disabled mode, opt-in mode, and ERR_CANCELED alignment', async () => {
  // 1. Disabled mode (no sink, no env) runs cleanly without writing anything
  const prevEnv = process.env.XIAOBA_ACTIVITY_JSONL_DIR;
  delete process.env.XIAOBA_ACTIVITY_JSONL_DIR;
  try {
    const controllerOff = new AgentTurnController({
      sessionKey: 'cc_group:grp_off',
      sessionType: 'catscompany',
      services: {
        aiService: scriptedAI([{ content: 'plain reply', toolCalls: [] }]) as any,
        toolManager: new MockToolExecutor(async () => { throw new Error('unused'); }) as any,
        skillManager: makeMockSkillManager(),
      },
      skillRuntime: new SessionSkillRuntime(makeMockSkillManager(), 'cc_group:grp_off'),
      planRuntime: new PlanRuntime(),
      turnContextBuilder: new TurnContextBuilder(),
      turnLogRecorder: makeNoopTurnLogRecorder(),
      workspaceRoot: os.tmpdir(),
      getCurrentDirectory: () => os.tmpdir(),
      updateCurrentDirectory: () => undefined,
    });
    const offRes = await controllerOff.run({
      input: 'hello',
      messages: [],
      runtimeFeedback: [],
      shouldContinue: () => true,
    });
    assert.equal(offRes.text, 'plain reply');
  } finally {
    if (prevEnv !== undefined) process.env.XIAOBA_ACTIVITY_JSONL_DIR = prevEnv;
  }

  // 2. Adapter CanceledError (ERR_CANCELED) with non-aborted signal aligns to turn_outcome='cancelled'
  const cancelSink = new RecordingSink();
  const canceledErr = Object.assign(new Error('request canceled by provider'), {
    name: 'CanceledError',
    code: 'ERR_CANCELED',
  });
  assert.equal(isActivityCancellationError(canceledErr), true);

  const controllerCancel = new AgentTurnController({
    sessionKey: 'cc_group:grp_cancel',
    sessionType: 'catscompany',
    services: {
      aiService: scriptedAI([async () => { throw canceledErr; }]) as any,
      toolManager: new MockToolExecutor(async () => { throw new Error('unused'); }) as any,
      skillManager: makeMockSkillManager(),
      activitySink: cancelSink,
    },
    skillRuntime: new SessionSkillRuntime(makeMockSkillManager(), 'cc_group:grp_cancel'),
    planRuntime: new PlanRuntime(),
    turnContextBuilder: new TurnContextBuilder(),
    turnLogRecorder: makeNoopTurnLogRecorder(),
    workspaceRoot: os.tmpdir(),
    getCurrentDirectory: () => os.tmpdir(),
    updateCurrentDirectory: () => undefined,
  });

  await assert.rejects(
    () => controllerCancel.run({
      input: 'cancel me',
      messages: [],
      runtimeFeedback: [],
      shouldContinue: () => true,
    }),
    /canceled/,
  );
  assert.deepEqual(
    cancelSink.events.map(e => [e.kind, e.turn_outcome]),
    [
      ['turn_start', undefined],
      ['turn_end', 'cancelled'],
    ],
  );
});

test('BoundedJsonlActivitySink enforces hard byte limits, archive pruning, tail repair, path safety, and NaN config guards', async () => {
  // 1. Reserved Windows device names and traversal rejected
  assert.throws(() => new BoundedJsonlActivitySink({ dir: os.tmpdir(), fileName: 'NUL' }), UnsafeActivityPathError);
  assert.throws(() => new BoundedJsonlActivitySink({ dir: os.tmpdir(), fileName: 'nul.jsonl' }), UnsafeActivityPathError);
  assert.throws(() => new BoundedJsonlActivitySink({ dir: os.tmpdir(), fileName: 'COM1.log' }), UnsafeActivityPathError);
  assert.throws(() => new BoundedJsonlActivitySink({ dir: os.tmpdir(), fileName: '../escape.jsonl' }), UnsafeActivityPathError);

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'xiaoba-activity-hardened-'));
  try {
    // 2. NaN / Infinity configs safely fall back to finite bounds & single oversized record is dropped
    const sinkBounds = new BoundedJsonlActivitySink({
      dir,
      fileName: 'bounds.jsonl',
      maxQueueSize: Number.NaN,
      maxFileBytes: 512,
      maxRotatedFiles: 1,
    });

    // Oversized single event (>512 bytes: 128-char tool_name + two sha256 digests + metadata)
    const oversized: SessionActivityEventV1 = {
      schema: SESSION_ACTIVITY_SCHEMA,
      stream_instance_id: 'a'.repeat(64),
      event_seq: 1,
      session_key_id: hashActivityKey('sess'),
      turn_id: 'b'.repeat(64),
      scope_id: hashActivityKey('scope'),
      kind: 'tool_end',
      source: 'credit_resume_first_input',
      tool_use_id: 'c'.repeat(64),
      tool_name: 't'.repeat(128),
      tool_category: 'other',
      tool_outcome: 'error',
      error_code: 'INVALID_TOOL_ARGUMENTS',
      duration_ms: 99999,
      ts: '2026-12-02T03:00:00.000Z',
    };
    const oversizedBytes = Buffer.byteLength(`${serializeSessionActivityEvent(oversized)}\n`, 'utf8');
    assert.ok(oversizedBytes > 512, `expected oversized event > 512 bytes, got ${oversizedBytes}`);

    sinkBounds.emit(oversized);
    await sinkBounds.flush();
    assert.equal(sinkBounds.getStats().dropped, 1);
    assert.equal(sinkBounds.getStats().written, 0);

    // Emit valid events and verify every single file strictly obeys <= maxFileBytes
    const rec = new SessionActivityRecorder(sinkBounds, 's1');
    for (let i = 0; i < 8; i += 1) {
      rec.beginTurn({ sessionKey: 's', turnId: `t${i}` }).finishTurn('completed', i);
      await sinkBounds.flush();
    }
    for (const name of ['bounds.jsonl', 'bounds.1.jsonl']) {
      const p = path.join(dir, name);
      if (fs.existsSync(p)) {
        const size = fs.statSync(p).size;
        assert.ok(size <= 512, `${name} exceeded maxFileBytes: ${size}`);
      }
    }
    assert.equal(fs.existsSync(path.join(dir, 'bounds.2.jsonl')), false);
    await sinkBounds.close();

    // 3. Lowering maxRotatedFiles to 0 prunes pre-existing archives on startup
    fs.writeFileSync(path.join(dir, 'prune.jsonl'), '', 'utf8');
    fs.writeFileSync(path.join(dir, 'prune.1.jsonl'), '{"old":1}\n', 'utf8');
    fs.writeFileSync(path.join(dir, 'prune.2.jsonl'), '{"old":2}\n', 'utf8');
    const sinkPrune = new BoundedJsonlActivitySink({
      dir,
      fileName: 'prune.jsonl',
      maxFileBytes: 1024,
      maxRotatedFiles: 0,
    });
    new SessionActivityRecorder(sinkPrune, 's-prune')
      .beginTurn({ sessionKey: 's', turnId: 'p1' })
      .finishTurn('completed', 1);
    await sinkPrune.flush();
    assert.equal(fs.existsSync(path.join(dir, 'prune.1.jsonl')), false);
    assert.equal(fs.existsSync(path.join(dir, 'prune.2.jsonl')), false);
    await sinkPrune.close();

    // 4. Torn trailing partial line is repaired before appending
    const tornPath = path.join(dir, 'torn.jsonl');
    const validFirstLine = serializeSessionActivityEvent({
      schema: SESSION_ACTIVITY_SCHEMA,
      stream_instance_id: 'prev',
      event_seq: 1,
      session_key_id: hashActivityKey('prev'),
      turn_id: 'ep-0',
      kind: 'turn_start',
      ts: '2026-12-02T03:00:00.000Z',
    });
    fs.writeFileSync(tornPath, `${validFirstLine}\n{"schema":"xiaoba.session_activity.v1","truncated`, 'utf8');
    const sinkTorn = new BoundedJsonlActivitySink({
      dir,
      fileName: 'torn.jsonl',
      maxFileBytes: 4096,
    });
    new SessionActivityRecorder(sinkTorn, 's-repaired')
      .beginTurn({ sessionKey: 's', turnId: 'ep-1' })
      .finishTurn('completed', 5);
    await sinkTorn.flush();
    await sinkTorn.close();

    const repairedLines = fs.readFileSync(tornPath, 'utf8').trim().split('\n');
    assert.equal(repairedLines.length, 3);
    for (const line of repairedLines) {
      const obj = JSON.parse(line);
      assert.equal(obj.schema, SESSION_ACTIVITY_SCHEMA);
    }

    // 5. Async onError rejection is swallowed and never triggers unhandledRejection
    const blockerFile = path.join(dir, 'not-a-dir');
    fs.writeFileSync(blockerFile, 'x', 'utf8');
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => { unhandled.push(reason); };
    process.on('unhandledRejection', onUnhandled);
    try {
      const failSink = new BoundedJsonlActivitySink({
        dir: blockerFile,
        onError: async () => { throw new Error('async onError boom'); },
      });
      new SessionActivityRecorder(failSink, 's-err')
        .beginTurn({ sessionKey: 's', turnId: 'e1' })
        .finishTurn('completed', 1);
      await failSink.flush();
      await new Promise(resolve => setTimeout(resolve, 25));
      assert.ok(failSink.getStats().writeErrors >= 2);
      assert.deepEqual(unhandled, []);
      await failSink.close();
    } finally {
      process.off('unhandledRejection', onUnhandled);
    }

    // 6. Symlink/junction safety check (best effort where OS allows link creation)
    const outsideFile = path.join(dir, 'outside-target.txt');
    fs.writeFileSync(outsideFile, 'DO_NOT_TOUCH', 'utf8');
    const linkSubdir = path.join(dir, 'link-dir');
    fs.mkdirSync(linkSubdir);
    let linkCreated = false;
    try {
      fs.symlinkSync(outsideFile, path.join(linkSubdir, 'activity.jsonl'), 'file');
      linkCreated = true;
    } catch {
      // Unprivileged Windows without Developer Mode may disallow file symlinks; try directory junction
    }
    if (linkCreated) {
      const errors: unknown[] = [];
      const linkSink = new BoundedJsonlActivitySink({
        dir: linkSubdir,
        onError: err => { errors.push(err); },
      });
      new SessionActivityRecorder(linkSink, 's-link')
        .beginTurn({ sessionKey: 's', turnId: 'l1' })
        .finishTurn('completed', 1);
      await linkSink.flush();
      await linkSink.close();
      assert.equal(fs.readFileSync(outsideFile, 'utf8'), 'DO_NOT_TOUCH');
      assert.ok(errors.some(e => e instanceof UnsafeActivityPathError));
    }

    if (process.platform === 'win32') {
      const realSubdir = path.join(dir, 'real-sub');
      const junctionDir = path.join(dir, 'junction-sub');
      fs.mkdirSync(realSubdir);
      try {
        fs.symlinkSync(realSubdir, junctionDir, 'junction');
        const errors: unknown[] = [];
        const jSink = new BoundedJsonlActivitySink({
          dir: junctionDir,
          onError: err => { errors.push(err); },
        });
        new SessionActivityRecorder(jSink, 's-junc')
          .beginTurn({ sessionKey: 's', turnId: 'j1' })
          .finishTurn('completed', 1);
        await jSink.flush();
        await jSink.close();
        assert.equal(fs.readdirSync(realSubdir).length, 0);
        assert.ok(errors.some(e => e instanceof UnsafeActivityPathError));
      } catch {
        // Ignore if junction creation is blocked in restricted sandbox.
      }
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('test-environment strips XIAOBA_ACTIVITY_* write path variables from child test processes', async () => {
  const { buildIsolatedTestEnvironment } = await import('../scripts/test-environment.mjs');
  const env = buildIsolatedTestEnvironment({
    XIAOBA_ACTIVITY_JSONL_DIR: '/tmp/live-production-activity',
    XIAOBA_ACTIVITY_MAX_QUEUE_SIZE: '500',
    XIAOBA_ACTIVITY_MAX_FILE_BYTES: '1048576',
    XIAOBA_ACTIVITY_MAX_ROTATED_FILES: '10',
    KEEP_ME: 'yes',
  });
  assert.equal('XIAOBA_ACTIVITY_JSONL_DIR' in env, false);
  assert.equal('XIAOBA_ACTIVITY_MAX_QUEUE_SIZE' in env, false);
  assert.equal('XIAOBA_ACTIVITY_MAX_FILE_BYTES' in env, false);
  assert.equal('XIAOBA_ACTIVITY_MAX_ROTATED_FILES' in env, false);
  assert.equal(env.KEEP_ME, 'yes');
});
