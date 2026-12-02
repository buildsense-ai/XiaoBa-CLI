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
  classifyActivityToolCategory,
  closeSharedEnvActivitySinks,
  getOrCreateActivityRecorder,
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
      input_schema: { type: 'object', properties: { command: { type: 'string' } } },
    }],
  ) {}

  getToolDefinitions(): ToolDefinition[] {
    return this.definitions;
  }

  async executeTool(call: ToolCall): Promise<ToolResult> {
    return this.handler(call);
  }
}

function scriptedAI(responses: ChatResponse[]) {
  let index = 0;
  return {
    getConfig: () => ({
      provider: 'openai',
      model: 'gpt-test',
      openaiApiMode: 'responses',
      contextWindowTokens: 32000,
    }),
    isToolCallingSupported: () => true,
    async chat(): Promise<ChatResponse> {
      return responses[Math.min(index++, responses.length - 1)];
    },
    async chatStream(): Promise<ChatResponse> {
      return responses[Math.min(index++, responses.length - 1)];
    },
  };
}

test('resolveEnvActivitySink is opt-in and shares one writer per resolved directory', async () => {
  await closeSharedEnvActivitySinks();
  assert.equal(resolveEnvActivitySink({}), undefined);
  assert.equal(resolveEnvActivitySink({ XIAOBA_ACTIVITY_JSONL_DIR: '   ' }), undefined);

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'xiaoba-activity-env-'));
  try {
    const a = resolveEnvActivitySink({ XIAOBA_ACTIVITY_JSONL_DIR: dir });
    const b = resolveEnvActivitySink({ XIAOBA_ACTIVITY_JSONL_DIR: path.join(dir, '.') });
    assert.ok(a);
    assert.strictEqual(a, b);
    const recA = getOrCreateActivityRecorder(a);
    const recB = getOrCreateActivityRecorder(b);
    assert.strictEqual(recA, recB);
  } finally {
    await closeSharedEnvActivitySinks();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('serializeSessionActivityEvent enforces strict metadata whitelist with zero body leakage', () => {
  const dirty = {
    schema: SESSION_ACTIVITY_SCHEMA,
    stream_instance_id: 'stream-1\nINJECTED',
    event_seq: 7,
    session_key: 'cc_group:grp_1\r\nSECRET',
    turn_id: 'episode:1:abcd',
    scope_id: 'run:Mini2Sample_01',
    kind: 'tool_end' as const,
    source: 'user' as const,
    tool_use_id: 'call_1',
    tool_name: 'execute_shell',
    tool_category: 'shell' as const,
    tool_outcome: 'error' as const,
    error_code: 'TOOL_EXECUTION_ERROR',
    duration_ms: 123.7,
    ts: '2026-12-02T03:00:00.000Z',
    // Extra fields that must never survive serialization
    input: 'sshpass -p SUPER_SECRET_PASSWORD',
    content: 'raw prompt body',
    result: 'stdout secret data',
    message: 'free form stack trace',
  } as unknown as SessionActivityEventV1;

  const json = serializeSessionActivityEvent(dirty);
  assert.equal(json.includes('\n'), false);
  assert.equal(json.includes('SUPER_SECRET_PASSWORD'), false);
  assert.equal(json.includes('raw prompt body'), false);
  assert.equal(json.includes('stdout secret data'), false);
  assert.equal(json.includes('free form stack trace'), false);

  const parsed = JSON.parse(json);
  assert.equal(parsed.schema, SESSION_ACTIVITY_SCHEMA);
  assert.equal(parsed.duration_ms, 124);
  assert.equal(parsed.error_code, 'TOOL_EXECUTION_ERROR');
  assert.equal('input' in parsed, false);
  assert.equal('content' in parsed, false);
  assert.equal('result' in parsed, false);
  assert.equal('message' in parsed, false);

  assert.equal(sanitizeActivityErrorCode('free form error text'), undefined);
  assert.equal(sanitizeActivityErrorCode('RATE_LIMIT_429'), 'RATE_LIMIT_429');
  assert.equal(classifyActivityToolCategory('execute_shell'), 'shell');
  assert.equal(classifyActivityToolCategory('read_file'), 'file');
  assert.equal(classifyActivityToolCategory('search_web'), 'network');
  assert.equal(classifyActivityToolCategory('load_skill'), 'skill');
  assert.equal(classifyActivityToolCategory('spawn_subagent'), 'subagent');
  assert.equal(classifyActivityToolCategory('custom_bio_tool'), 'other');
  assert.equal(normalizeActivitySource(undefined), 'user');
  assert.equal(normalizeActivitySource('branch_wakeup'), 'branch_wakeup');
  assert.equal(normalizeActivitySource('untrusted arbitrary text'), 'other');
});

test('ConversationRunner emits paired tool_start/tool_end with real outcome and zero payload leakage', async () => {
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
          id: 'call_ok',
          type: 'function',
          function: { name: 'execute_shell', arguments: JSON.stringify({ command: 'echo TOP_SECRET_CMD_111' }) },
        },
        {
          id: 'call_err',
          type: 'function',
          function: { name: 'read_file', arguments: JSON.stringify({ path: '/secret/token.txt' }) },
        },
      ],
    },
    { content: 'FINAL_SECRET_ASSISTANT_REPLY_222', toolCalls: [] },
  ]);

  const executor = new MockToolExecutor(async call => {
    if (call.id === 'call_ok') {
      return { tool_call_id: call.id, role: 'tool', name: call.function.name, ok: true, content: 'TOP_SECRET_STDOUT_333' };
    }
    return {
      tool_call_id: call.id,
      role: 'tool',
      name: call.function.name,
      ok: false,
      errorCode: 'FILE_NOT_FOUND',
      content: 'SECRET_ERROR_BODY_444',
    };
  }, [
    { name: 'execute_shell', description: 'shell', input_schema: { type: 'object', properties: {} } },
    { name: 'read_file', description: 'read', input_schema: { type: 'object', properties: {} } },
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
      ['tool_start', 'call_ok', 'execute_shell', undefined, undefined, undefined],
      ['tool_end', 'call_ok', 'execute_shell', 'ok', undefined, undefined],
      ['tool_start', 'call_err', 'read_file', undefined, undefined, undefined],
      ['tool_end', 'call_err', 'read_file', 'error', 'FILE_NOT_FOUND', undefined],
      ['turn_end', undefined, undefined, undefined, undefined, 'completed'],
    ],
  );

  // Strict monotonic sequence and frozen attribution
  assert.deepEqual(sink.events.map(e => e.event_seq), [1, 2, 3, 4, 5, 6]);
  for (const ev of sink.events) {
    assert.equal(ev.stream_instance_id, 'stream-runner-test');
    assert.equal(ev.scope_id, 'run:mini');
  }

  const serializedAll = JSON.stringify(sink.events);
  assert.equal(serializedAll.includes('USER_SECRET_PROMPT_000'), false);
  assert.equal(serializedAll.includes('TOP_SECRET_CMD_111'), false);
  assert.equal(serializedAll.includes('FINAL_SECRET_ASSISTANT_REPLY_222'), false);
  assert.equal(serializedAll.includes('TOP_SECRET_STDOUT_333'), false);
  assert.equal(serializedAll.includes('SECRET_ERROR_BODY_444'), false);
});

test('ConversationRunner emits tool_end when tool throws or aborts and isolates failing observer', async () => {
  // 1. Throwing tool still gets matching tool_end('error')
  const sink = new RecordingSink();
  const turn = new SessionActivityRecorder(sink, 'stream-throw').beginTurn({
    sessionKey: 'sess-throw',
    turnId: 'ep-throw',
  });

  const runnerThrow = new ConversationRunner(
    scriptedAI([{
      content: '',
      toolCalls: [{ id: 'c_boom', type: 'function', function: { name: 'execute_shell', arguments: '{}' } }],
    }]) as any,
    new MockToolExecutor(async () => { throw new Error('unexpected crash'); }),
    { stream: false, activityObserver: turn.observer },
  );

  await assert.rejects(() => runnerThrow.run([{ role: 'user', content: 'hi' }]), /unexpected crash/);
  turn.finishTurn('failed', 10);
  const endEv = sink.events.find(e => e.kind === 'tool_end');
  assert.equal(endEv?.tool_use_id, 'c_boom');
  assert.equal(endEv?.tool_outcome, 'error');
  assert.equal(sink.events.at(-1)?.turn_outcome, 'failed');

  // 2. Aborted tool records tool_end('aborted')
  const abortSink = new RecordingSink();
  const abortTurn = new SessionActivityRecorder(abortSink, 'stream-abort').beginTurn({
    sessionKey: 'sess-abort',
    turnId: 'ep-abort',
  });
  const ac = new AbortController();
  const runnerAbort = new ConversationRunner(
    scriptedAI([{
      content: '',
      toolCalls: [{ id: 'c_abort', type: 'function', function: { name: 'execute_shell', arguments: '{}' } }],
    }]) as any,
    new MockToolExecutor(async () => {
      ac.abort();
      const err = new Error('aborted');
      err.name = 'AbortError';
      throw err;
    }),
    {
      stream: false,
      toolExecutionContext: { abortSignal: ac.signal },
      activityObserver: abortTurn.observer,
    },
  );
  await assert.rejects(() => runnerAbort.run([{ role: 'user', content: 'hi' }]), /aborted/);
  abortTurn.finishTurn('cancelled', 5);
  assert.equal(abortSink.events.find(e => e.kind === 'tool_end')?.tool_outcome, 'aborted');

  // 3. Throwing observer must never break tool execution or final reply
  const runnerBrokenObserver = new ConversationRunner(
    scriptedAI([
      {
        content: '',
        toolCalls: [{ id: 'c_safe', type: 'function', function: { name: 'execute_shell', arguments: '{}' } }],
      },
      { content: 'still succeeded', toolCalls: [] },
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
        onToolStart() { throw new Error('observer start crash'); },
        onToolEnd() { throw new Error('observer end crash'); },
      },
    },
  );
  const safeRes = await runnerBrokenObserver.run([{ role: 'user', content: 'hi' }]);
  assert.equal(safeRes.response, 'still succeeded');
});

test('AgentTurnController emits turn_start/tool/turn_end only when opt-in sink is present and closes dangling tools', async () => {
  const sink = new RecordingSink();
  const ai = scriptedAI([
    {
      content: '',
      toolCalls: [{ id: 't1', type: 'function', function: { name: 'execute_shell', arguments: '{}' } }],
    },
    { content: 'done reply', toolCalls: [] },
  ]);
  const toolManager = new MockToolExecutor(async call => ({
    tool_call_id: call.id,
    role: 'tool',
    name: call.function.name,
    ok: true,
    content: 'secret output',
  }));
  const skillManager = {
    loadSkills: async () => [],
    getUserInvocableSkills: () => [],
    getAllSkills: () => [],
    getSkillMetadataList: () => [],
    getSystemPromptAddition: () => '',
  } as any;
  const turnLogRecorder = {
    startRun: () => undefined,
    recordEvent: () => undefined,
    recordTurn: () => undefined,
  } as any;

  const controller = new AgentTurnController({
    sessionKey: 'cc_group:grp_bio',
    sessionType: 'catscompany',
    services: {
      aiService: ai as any,
      toolManager: toolManager as any,
      skillManager,
      activitySink: sink,
    },
    skillRuntime: new SessionSkillRuntime(skillManager, 'cc_group:grp_bio'),
    planRuntime: new PlanRuntime(),
    turnContextBuilder: new TurnContextBuilder(),
    turnLogRecorder,
    workspaceRoot: os.tmpdir(),
    getCurrentDirectory: () => os.tmpdir(),
    updateCurrentDirectory: () => undefined,
  });

  const messages: Message[] = [];
  const res = await controller.run({
    input: 'SENSITIVE_USER_PROMPT',
    messages,
    runtimeFeedback: [],
    activityScopeId: 'run:Mini2Sample_2612020059',
    shouldContinue: () => true,
  });

  assert.equal(res.text, 'done reply');
  assert.deepEqual(
    sink.events.map(e => e.kind),
    ['turn_start', 'tool_start', 'tool_end', 'turn_end'],
  );
  assert.equal(sink.events[0].scope_id, 'run:Mini2Sample_2612020059');
  assert.equal(sink.events[3].turn_outcome, 'completed');
  assert.equal(JSON.stringify(sink.events).includes('SENSITIVE_USER_PROMPT'), false);
  assert.equal(JSON.stringify(sink.events).includes('done reply'), false);

  // Dangling open tool gets synthetic closure before turn_end
  const danglingSink = new RecordingSink();
  const handle = new SessionActivityRecorder(danglingSink, 'stream-dangling').beginTurn({
    sessionKey: 's1',
    turnId: 'ep-1',
  });
  handle.observer.onToolStart('orphan_call', 'execute_shell');
  handle.finishTurn('cancelled', 25);
  // Second finishTurn is idempotent
  handle.finishTurn('failed', 99);
  assert.deepEqual(
    danglingSink.events.map(e => [e.kind, e.tool_use_id, e.tool_outcome, e.turn_outcome]),
    [
      ['turn_start', undefined, undefined, undefined],
      ['tool_start', 'orphan_call', undefined, undefined],
      ['tool_end', 'orphan_call', 'aborted', undefined],
      ['turn_end', undefined, undefined, 'cancelled'],
    ],
  );
});

test('BoundedJsonlActivitySink enforces queue cap, bounded rotation, async error isolation, and close()', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'xiaoba-activity-sink-'));
  try {
    // 1. Bounded queue & rotation
    const sink = new BoundedJsonlActivitySink({
      dir,
      maxQueueSize: 4,
      maxFileBytes: 512,
      maxRotatedFiles: 2,
    });
    const recorder = new SessionActivityRecorder(sink, 'stream-rot');

    // Flood synchronously to exercise maxQueueSize drop behavior
    for (let i = 0; i < 12; i += 1) {
      const h = recorder.beginTurn({ sessionKey: 'grp_rot', turnId: `t_${i}` });
      h.finishTurn('completed', i);
    }
    await sink.flush();
    const floodStats = sink.getStats();
    assert.ok(floodStats.dropped > 0, 'expected bounded queue to drop overflow events');
    assert.equal(floodStats.queueSize, 0);
    assert.equal(floodStats.writeErrors, 0);

    // Emit paced events to force multiple rotations
    for (let i = 0; i < 15; i += 1) {
      const h = recorder.beginTurn({ sessionKey: 'grp_rot_paced', turnId: `p_${i}` });
      h.finishTurn('completed', i);
      await sink.flush();
    }

    assert.equal(fs.existsSync(path.join(dir, 'activity.jsonl')), true);
    assert.equal(fs.existsSync(path.join(dir, 'activity.1.jsonl')), true);
    assert.equal(fs.existsSync(path.join(dir, 'activity.2.jsonl')), true);
    assert.equal(fs.existsSync(path.join(dir, 'activity.3.jsonl')), false);

    // Every line in every rotated file is valid single-line JSON with schema
    for (const name of ['activity.jsonl', 'activity.1.jsonl', 'activity.2.jsonl']) {
      const lines = fs.readFileSync(path.join(dir, name), 'utf8').trim().split('\n');
      assert.ok(lines.length > 0);
      for (const line of lines) {
        const parsed = JSON.parse(line);
        assert.equal(parsed.schema, SESSION_ACTIVITY_SCHEMA);
      }
    }

    // Close prevents subsequent writes and is idempotent
    await sink.close();
    await sink.close();
    const beforeDrop = sink.getStats().dropped;
    sink.emit({
      schema: SESSION_ACTIVITY_SCHEMA,
      stream_instance_id: 's',
      event_seq: 999,
      session_key: 'k',
      turn_id: 't',
      kind: 'turn_start',
      ts: new Date().toISOString(),
    });
    assert.equal(sink.getStats().dropped, beforeDrop + 1);
    assert.equal(sink.getStats().closed, true);

    // 2. Async fs error isolation (target dir is actually a file)
    const blockerFile = path.join(dir, 'not-a-directory');
    fs.writeFileSync(blockerFile, 'x', 'utf8');
    const capturedErrors: unknown[] = [];
    const failingSink = new BoundedJsonlActivitySink({
      dir: blockerFile,
      onError: err => { capturedErrors.push(err); },
    });
    const failRec = new SessionActivityRecorder(failingSink, 'stream-fail');
    failRec.beginTurn({ sessionKey: 's', turnId: 't' }).finishTurn('completed', 1);
    await failingSink.flush();
    assert.ok(failingSink.getStats().writeErrors >= 2);
    assert.ok(capturedErrors.length >= 2);
    await failingSink.close();
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
