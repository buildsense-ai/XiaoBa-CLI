import test from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { createHash, randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import { spawn, spawnSync } from 'node:child_process';
import { ConversationRunner } from '../src/core/conversation-runner';
import { AgentSession } from '../src/core/agent-session';
import { AgentTurnController } from '../src/core/agent-turn-controller';
import { TurnContextBuilder } from '../src/core/turn-context-builder';
import { PlanRuntime } from '../src/core/plan-runtime';
import { SessionSkillRuntime } from '../src/skills/session-skill-runtime';
import { runSingleMessageWithShutdown } from '../src/commands/chat';
import {
  ActivityQuotaExhaustedError,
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

/** Stores raw events emitted directly by the recorder without re-serializing. */
class RawRecordingSink implements SessionActivitySink {
  readonly events: SessionActivityEventV1[] = [];
  emit(event: SessionActivityEventV1): void {
    this.events.push(event);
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

test('hashActivityKey and serializeSessionActivityEvent prevent collisions, bypasses, and body leaks', () => {
  // Collision resistance: a:b, a%3Ab, and a_3Ab produce distinct digests
  const h1 = hashActivityKey('a:b');
  const h2 = hashActivityKey('a%3Ab');
  const h3 = hashActivityKey('a_3Ab');
  assert.equal(new Set([h1, h2, h3]).size, 3);
  assert.match(h1, /^sha256:[0-9a-f]{64}$/);

  // No format bypass: hashing a literal sha256 string produces a distinct digest
  const rawScope = 'scope-a';
  const digestOfRaw = hashActivityKey(rawScope);
  const digestOfLiteralDigest = hashActivityKey(digestOfRaw);
  assert.notEqual(digestOfRaw, digestOfLiteralDigest);

  // Recorder hashes raw scope/session inputs unconditionally
  const rawSink = new RawRecordingSink();
  const rec = new SessionActivityRecorder(rawSink, 's-hash');
  rec.beginTurn({ sessionKey: rawScope, turnId: 'ep-1', scopeId: rawScope }).finishTurn('completed', 1);
  rec.beginTurn({ sessionKey: digestOfRaw, turnId: 'ep-2', scopeId: digestOfRaw }).finishTurn('completed', 1);
  assert.notEqual(rawSink.events[0].session_key_id, rawSink.events[2].session_key_id);
  assert.notEqual(rawSink.events[0].scope_id, rawSink.events[2].scope_id);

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
    error_code: 'PRIVATE_SAMPLE_123' as any,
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

  assert.equal(sanitizeActivityErrorCode('PRIVATE_SAMPLE_123'), UNKNOWN_ACTIVITY_ERROR_CODE);
  assert.equal(sanitizeActivityErrorCode('FILE_NOT_FOUND'), 'FILE_NOT_FOUND');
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
  assert.equal(normalizeActivitySource('interrupted_turn_resume'), 'interrupted_turn_resume');
  assert.equal(normalizeActivitySource('branch_wakeup'), 'branch_wakeup');
  assert.equal(normalizeActivitySource('untrusted arbitrary text'), 'other');
});

test('ConversationRunner resolves tool aliases, blocks untrusted MCP/provider fields, and handles throw/abort', async () => {
  const sink = new RawRecordingSink();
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
          id: '   ', // whitespace provider ID
          type: 'function',
          function: { name: 'Bash', arguments: JSON.stringify({ command: 'echo TOP_SECRET_CMD_111' }) },
        },
        {
          id: 'PROVIDER_SECRET_ID_READ',
          type: 'function',
          function: { name: 'Read', arguments: '{}' },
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
    if (call.function.name === 'Bash' || call.function.name === 'Read') {
      return { tool_call_id: call.id, role: 'tool', name: call.function.name, ok: true, content: 'TOP_SECRET_STDOUT_333' };
    }
    if (call.function.name === 'mcp_bio_tool') {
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
    { name: 'read_file', description: 'read', parameters: { type: 'object', properties: {} } },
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
    sink.events.map(e => [e.kind, e.tool_use_id, e.tool_name, e.tool_category, e.tool_outcome, e.error_code]),
    [
      ['turn_start', undefined, undefined, undefined, undefined, undefined],
      ['tool_start', 'call_1', 'execute_shell', 'shell', undefined, undefined],
      ['tool_end', 'call_1', 'execute_shell', 'shell', 'ok', undefined],
      ['tool_start', 'call_2', 'read_file', 'file', undefined, undefined],
      ['tool_end', 'call_2', 'read_file', 'file', 'ok', undefined],
      ['tool_start', 'call_3', 'mcp_bio_tool', 'other', undefined, undefined],
      ['tool_end', 'call_3', 'mcp_bio_tool', 'other', 'error', UNKNOWN_ACTIVITY_ERROR_CODE],
      ['tool_start', 'call_4', UNKNOWN_ACTIVITY_TOOL_NAME, 'other', undefined, undefined],
      ['tool_end', 'call_4', UNKNOWN_ACTIVITY_TOOL_NAME, 'other', 'error', 'TOOL_NOT_FOUND'],
      ['turn_end', undefined, undefined, undefined, undefined, undefined],
    ],
  );

  // Inspect raw events received by sink directly (not re-serialized)
  const rawSerialized = JSON.stringify(sink.events);
  for (const secret of [
    'USER_SECRET_PROMPT_000',
    'TOP_SECRET_CMD_111',
    'FINAL_SECRET_ASSISTANT_REPLY_222',
    'TOP_SECRET_STDOUT_333',
    'SECRET_ERROR_BODY_444',
    'PRIVATE_SAMPLE_123',
    'PROVIDER_SECRET_ID_888',
    'PROVIDER_SECRET_ID_READ',
    'HALLUCINATED_ID_999',
    'SECRET_UNREGISTERED_TOOL_NAME',
  ]) {
    assert.equal(rawSerialized.includes(secret), false, `raw sink events must not contain ${secret}`);
  }

  // Tool throw and abort still emit paired tool_end
  const errSink = new RawRecordingSink();
  const errTurn = new SessionActivityRecorder(errSink, 's-err').beginTurn({ sessionKey: 's', turnId: 't-err' });
  const runnerThrow = new ConversationRunner(
    scriptedAI([{ content: '', toolCalls: [{ id: 'c', type: 'function', function: { name: 'execute_shell', arguments: '{}' } }] }]) as any,
    new MockToolExecutor(async () => { throw new Error('boom'); }),
    { stream: false, activityObserver: errTurn.observer },
  );
  await assert.rejects(() => runnerThrow.run([{ role: 'user', content: 'hi' }]), /boom/);
  errTurn.finishTurn('failed', 10);
  assert.equal(errSink.events.find(e => e.kind === 'tool_end')?.tool_outcome, 'error');

  const abortSink = new RawRecordingSink();
  const abortTurn = new SessionActivityRecorder(abortSink, 's-abort').beginTurn({ sessionKey: 's', turnId: 't-abort' });
  const ac = new AbortController();
  const runnerAbort = new ConversationRunner(
    scriptedAI([{ content: '', toolCalls: [{ id: 'c', type: 'function', function: { name: 'execute_shell', arguments: '{}' } }] }]) as any,
    new MockToolExecutor(async () => {
      ac.abort();
      const err = new Error('aborted');
      err.name = 'AbortError';
      throw err;
    }),
    { stream: false, toolExecutionContext: { abortSignal: ac.signal }, activityObserver: abortTurn.observer },
  );
  await assert.rejects(() => runnerAbort.run([{ role: 'user', content: 'hi' }]), /aborted/);
  abortTurn.finishTurn('cancelled', 5);
  assert.equal(abortSink.events.find(e => e.kind === 'tool_end')?.tool_outcome, 'aborted');

  // Dangling open tool gets synthetic closure and duplicate finishTurn is idempotent
  const dangleSink = new RawRecordingSink();
  const dangle = new SessionActivityRecorder(dangleSink, 's-dangle').beginTurn({ sessionKey: 's', turnId: 't-d' });
  dangle.observer.onToolStart('execute_shell');
  dangle.finishTurn('cancelled', 12);
  dangle.finishTurn('failed', 99);
  assert.deepEqual(
    dangleSink.events.map(e => [e.kind, e.tool_use_id, e.tool_outcome, e.turn_outcome]),
    [
      ['turn_start', undefined, undefined, undefined],
      ['tool_start', 'call_1', undefined, undefined],
      ['tool_end', 'call_1', 'aborted', undefined],
      ['turn_end', undefined, undefined, 'cancelled'],
    ],
  );
});

test('ConversationRunner never adds extra shouldContinue calls and swallows async onToolStart & onToolEnd rejections', async () => {
  let offCalls = 0;
  const runFailedTool = async (withObserver: boolean) => {
    let calls = 0;
    const turn = withObserver
      ? new SessionActivityRecorder(new RawRecordingSink(), 's-pred').beginTurn({ sessionKey: 's', turnId: 't' })
      : undefined;
    const runner = new ConversationRunner(
      scriptedAI([
        { content: '', toolCalls: [{ id: 'c1', type: 'function', function: { name: 'execute_shell', arguments: '{}' } }] },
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
        activityObserver: turn?.observer,
        shouldContinue: () => {
          calls += 1;
          return true;
        },
      },
    );
    await runner.run([{ role: 'user', content: 'hi' }]);
    return calls;
  };
  offCalls = await runFailedTool(false);
  const onCalls = await runFailedTool(true);
  assert.equal(onCalls, offCalls, 'activity observer must not consume extra shouldContinue() calls');

  // Both async onToolStart rejection AND async onToolEnd rejection must be swallowed
  const unhandled: unknown[] = [];
  const onUnhandled = (reason: unknown) => { unhandled.push(reason); };
  process.on('unhandledRejection', onUnhandled);
  try {
    let endCalled = false;
    const runnerEndReject = new ConversationRunner(
      scriptedAI([
        { content: '', toolCalls: [{ id: 'c1', type: 'function', function: { name: 'execute_shell', arguments: '{}' } }] },
        { content: 'ok-after-end-reject', toolCalls: [] },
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
          onToolStart: () => 'call_async_end',
          async onToolEnd() {
            endCalled = true;
            throw new Error('async onToolEnd reject');
          },
        },
      },
    );
    const res1 = await runnerEndReject.run([{ role: 'user', content: 'hi' }]);
    assert.equal(res1.response, 'ok-after-end-reject');
    assert.equal(endCalled, true);

    const runnerStartReject = new ConversationRunner(
      scriptedAI([
        { content: '', toolCalls: [{ id: 'c1', type: 'function', function: { name: 'execute_shell', arguments: '{}' } }] },
        { content: 'ok-after-start-reject', toolCalls: [] },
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
          async onToolStart() { throw new Error('async onToolStart reject'); },
          onToolEnd() { return undefined; },
        },
      },
    );
    const res2 = await runnerStartReject.run([{ role: 'user', content: 'hi' }]);
    assert.equal(res2.response, 'ok-after-start-reject');

    await new Promise(resolve => setTimeout(resolve, 25));
    assert.deepEqual(unhandled, []);
  } finally {
    process.off('unhandledRejection', onUnhandled);
  }
});

test('AgentTurnController preserves original error, aligns ERR_CANCELED, and captures abort during snapshot release', async () => {
  // 1. Throwing shouldContinue after model fails must never shadow original model error
  const errSink = new RawRecordingSink();
  let modelThrew = false;
  const controllerErr = new AgentTurnController({
    sessionKey: 'cc_group:grp_err',
    sessionType: 'catscompany',
    services: {
      aiService: scriptedAI([async () => {
        modelThrew = true;
        throw new Error('ORIGINAL_PROVIDER_FAIL');
      }]) as any,
      toolManager: new MockToolExecutor(async () => { throw new Error('unused'); }) as any,
      skillManager: makeMockSkillManager(),
      activitySink: errSink,
    },
    skillRuntime: new SessionSkillRuntime(makeMockSkillManager(), 'cc_group:grp_err'),
    planRuntime: new PlanRuntime(),
    turnContextBuilder: new TurnContextBuilder(),
    turnLogRecorder: makeNoopTurnLogRecorder(),
    workspaceRoot: os.tmpdir(),
    getCurrentDirectory: () => os.tmpdir(),
    updateCurrentDirectory: () => undefined,
  });

  await assert.rejects(
    () => controllerErr.run({
      input: 'trigger error',
      messages: [],
      runtimeFeedback: [],
      shouldContinue: () => {
        if (modelThrew) throw new Error('PREDICATE_EXPLODED');
        return true;
      },
    }),
    /ORIGINAL_PROVIDER_FAIL/,
  );
  assert.equal(errSink.events.at(-1)?.turn_outcome, 'failed');

  // 2. Abort arriving during snapshotLease.release() still records turn_end='cancelled'
  const leaseAbort = new AbortController();
  const leaseSink = new RawRecordingSink();
  const emptySkillsDir = fs.mkdtempSync(path.join(os.tmpdir(), 'xiaoba-empty-skills-'));
  const fakeSnapshotStore = {
    async acquire() {
      return {
        snapshot: { revision: 'rev1234567890', rootPath: emptySkillsDir },
        async release() {
          leaseAbort.abort();
        },
      };
    },
  } as any;

  const controllerLease = new AgentTurnController({
    sessionKey: 'cc_group:grp_lease',
    sessionType: 'catscompany',
    services: {
      aiService: scriptedAI([{ content: 'ok', toolCalls: [] }]) as any,
      toolManager: new MockToolExecutor(async () => { throw new Error('unused'); }) as any,
      skillManager: makeMockSkillManager(),
      turnSkillSnapshotStore: fakeSnapshotStore,
      activitySink: leaseSink,
    },
    skillRuntime: new SessionSkillRuntime(makeMockSkillManager(), 'cc_group:grp_lease'),
    planRuntime: new PlanRuntime(),
    turnContextBuilder: new TurnContextBuilder(),
    turnLogRecorder: makeNoopTurnLogRecorder(),
    workspaceRoot: os.tmpdir(),
    getCurrentDirectory: () => os.tmpdir(),
    updateCurrentDirectory: () => undefined,
  });

  try {
    await controllerLease.run({
      input: 'hello',
      messages: [],
      runtimeFeedback: [],
      abortSignal: leaseAbort.signal,
      shouldContinue: () => !leaseAbort.signal.aborted,
    });
  } finally {
    fs.rmSync(emptySkillsDir, { recursive: true, force: true });
  }
  assert.equal(leaseSink.events.at(-1)?.turn_outcome, 'cancelled');

  // 3. ERR_CANCELED aligns to cancelled
  const canceledErr = Object.assign(new Error('canceled'), { name: 'CanceledError', code: 'ERR_CANCELED' });
  assert.equal(isActivityCancellationError(canceledErr), true);
});

test('BoundedJsonlActivitySink enforces hard links, single ownership, live-process quota, >64KiB tail repair, and byte ceiling', async () => {
  assert.throws(() => new BoundedJsonlActivitySink({ dir: os.tmpdir(), fileName: 'NUL' }), UnsafeActivityPathError);
  assert.throws(() => new BoundedJsonlActivitySink({ dir: os.tmpdir(), fileName: 'nul.jsonl' }), UnsafeActivityPathError);
  assert.throws(() => new BoundedJsonlActivitySink({ dir: os.tmpdir(), fileName: 'COM1.log' }), UnsafeActivityPathError);
  assert.throws(() => new BoundedJsonlActivitySink({ dir: os.tmpdir(), fileName: '../escape.jsonl' }), UnsafeActivityPathError);

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'xiaoba-activity-hardened-'));
  try {
    // 1. Duplicate active sink ownership on same file OR overlapping rotation slot is rejected until close()
    const owner1 = new BoundedJsonlActivitySink({ dir, fileName: 'single.jsonl', maxQueueSize: 3, maxRotatedFiles: 2 });
    assert.throws(
      () => new BoundedJsonlActivitySink({ dir, fileName: 'single.jsonl' }),
      UnsafeActivityPathError,
    );
    assert.throws(
      () => new BoundedJsonlActivitySink({ dir, fileName: 'single.1.jsonl' }),
      UnsafeActivityPathError,
    );
    // Queue overflow drops excess synchronously
    const qRec = new SessionActivityRecorder(owner1, 's-q');
    for (let i = 0; i < 8; i += 1) {
      qRec.beginTurn({ sessionKey: 's', turnId: `q_${i}` }).finishTurn('completed', i);
    }
    await owner1.close();
    assert.ok(owner1.getStats().dropped > 0);
    // After close, ownership is released
    const owner2 = new BoundedJsonlActivitySink({ dir, fileName: 'single.jsonl' });
    await owner2.close();

    // 2. Hard-linked target file is rejected without mutating or truncating it
    const victimDir = fs.mkdtempSync(path.join(os.tmpdir(), 'xiaoba-activity-victim-'));
    try {
      const victimFile = path.join(victimDir, 'victim.txt');
      fs.writeFileSync(victimFile, 'ORIGINAL_NO_NEWLINE', 'utf8');
      const hardlinkPath = path.join(dir, 'hardlink.jsonl');
      fs.linkSync(victimFile, hardlinkPath);

      const hlErrors: unknown[] = [];
      const hlSink = new BoundedJsonlActivitySink({
        dir,
        fileName: 'hardlink.jsonl',
        onError: err => { hlErrors.push(err); },
      });
      new SessionActivityRecorder(hlSink, 's-hl').beginTurn({ sessionKey: 's', turnId: 'hl1' }).finishTurn('completed', 1);
      await hlSink.flush();
      await hlSink.close();

      assert.equal(fs.readFileSync(victimFile, 'utf8'), 'ORIGINAL_NO_NEWLINE');
      assert.ok(hlErrors.some(e => e instanceof UnsafeActivityPathError));
    } finally {
      fs.rmSync(victimDir, { recursive: true, force: true });
    }

    // 3. >64 KiB torn trailing line is fully scanned & truncated cleanly without corrupt archive
    const longTornPath = path.join(dir, 'long-torn.jsonl');
    const validLine = serializeSessionActivityEvent({
      schema: SESSION_ACTIVITY_SCHEMA,
      stream_instance_id: 'prev',
      event_seq: 1,
      session_key_id: hashActivityKey('prev'),
      turn_id: 'ep-0',
      kind: 'turn_start',
      ts: '2026-12-02T03:00:00.000Z',
    });
    fs.writeFileSync(longTornPath, `${validLine}\n${'X'.repeat(70 * 1024)}`, 'utf8');
    const longTornSink = new BoundedJsonlActivitySink({
      dir,
      fileName: 'long-torn.jsonl',
      maxFileBytes: 4096,
      maxRotatedFiles: 1,
    });
    new SessionActivityRecorder(longTornSink, 's-lt').beginTurn({ sessionKey: 's', turnId: 'ep-1' }).finishTurn('completed', 2);
    await longTornSink.flush();
    await longTornSink.close();

    assert.equal(fs.existsSync(path.join(dir, 'long-torn.1.jsonl')), false, 'corrupt tail must not be rotated as archive');
    const repairedLines = fs.readFileSync(longTornPath, 'utf8').trim().split('\n');
    assert.equal(repairedLines.length, 3);
    for (const line of repairedLines) {
      assert.equal(JSON.parse(line).schema, SESSION_ACTIVITY_SCHEMA);
    }

    // 4. Lowering maxFileBytes on restart prunes pre-existing oversized archives & resets oversized active file
    fs.writeFileSync(path.join(dir, 'shrink.jsonl'), `${'a'.repeat(1000)}\n`, 'utf8');
    fs.writeFileSync(path.join(dir, 'shrink.1.jsonl'), `${'b'.repeat(1000)}\n`, 'utf8');
    const shrinkSink = new BoundedJsonlActivitySink({
      dir,
      fileName: 'shrink.jsonl',
      maxFileBytes: 512,
      maxRotatedFiles: 2,
    });
    new SessionActivityRecorder(shrinkSink, 's-sh').beginTurn({ sessionKey: 's', turnId: 'sh1' }).finishTurn('completed', 1);
    await shrinkSink.flush();
    await shrinkSink.close();
    assert.ok(fs.statSync(path.join(dir, 'shrink.jsonl')).size <= 512);
    if (fs.existsSync(path.join(dir, 'shrink.1.jsonl'))) {
      const archiveContent = fs.readFileSync(path.join(dir, 'shrink.1.jsonl'), 'utf8');
      assert.equal(archiveContent.includes('bbbb'), false, 'oversized old archive must be pruned');
      assert.ok(fs.statSync(path.join(dir, 'shrink.1.jsonl')).size <= 512);
    }

    // 5. Cross-process retention NEVER deletes files owned by a live PID and fails closed when quota is full
    const quotaDir = fs.mkdtempSync(path.join(os.tmpdir(), 'xiaoba-activity-quota-'));
    try {
      const livePeer1 = path.join(quotaDir, `activity.pid-${process.pid}-live1.jsonl`);
      const livePeer2 = path.join(quotaDir, `activity.pid-${process.pid}-live2.jsonl`);
      const deadPeer = path.join(quotaDir, 'activity.pid-99999999-dead1.jsonl');
      fs.writeFileSync(livePeer1, '{"live":1}\n', 'utf8');
      fs.writeFileSync(livePeer2, '{"live":2}\n', 'utf8');
      fs.writeFileSync(deadPeer, '{"dead":1}\n', 'utf8');

      // maxPerProcessFiles=2 with maxRotatedFiles=0 -> allowedOtherTotal = 1, but 2 live files exist -> fail closed & preserve live files!
      const quotaErrors: unknown[] = [];
      const quotaSink = new BoundedJsonlActivitySink({
        dir: quotaDir,
        fileName: `activity.pid-${process.pid}-newone.jsonl`,
        maxRotatedFiles: 0,
        maxPerProcessFiles: 2,
        onError: err => { quotaErrors.push(err); },
      });
      new SessionActivityRecorder(quotaSink, 's-q2').beginTurn({ sessionKey: 's', turnId: 'q1' }).finishTurn('completed', 1);
      await quotaSink.flush();
      await quotaSink.close();

      assert.equal(fs.existsSync(livePeer1), true, 'live peer 1 must NOT be deleted');
      assert.equal(fs.existsSync(livePeer2), true, 'live peer 2 must NOT be deleted');
      assert.equal(fs.existsSync(deadPeer), false, 'dead peer should be pruned');
      assert.ok(quotaErrors.some(e => e instanceof UnsafeActivityPathError));
    } finally {
      fs.rmSync(quotaDir, { recursive: true, force: true });
    }

    // 6. Windows junction safety (assertions strictly outside link-creation try/catch)
    if (process.platform === 'win32') {
      const realSubdir = path.join(dir, 'real-sub');
      const junctionDir = path.join(dir, 'junction-sub');
      fs.mkdirSync(realSubdir);
      let junctionCreated = false;
      try {
        fs.symlinkSync(realSubdir, junctionDir, 'junction');
        junctionCreated = true;
      } catch {
        // Ignore if junction creation is restricted in sandbox.
      }
      if (junctionCreated) {
        const errors: unknown[] = [];
        const jSink = new BoundedJsonlActivitySink({
          dir: junctionDir,
          onError: err => { errors.push(err); },
        });
        new SessionActivityRecorder(jSink, 's-junc').beginTurn({ sessionKey: 's', turnId: 'j1' }).finishTurn('completed', 1);
        await jSink.flush();
        await jSink.close();
        assert.equal(fs.readdirSync(realSubdir).length, 0);
        assert.ok(errors.some(e => e instanceof UnsafeActivityPathError));
      }
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('test-environment strips mixed-case XIAOBA_ACTIVITY_* variables in real child processes', async () => {
  const { buildIsolatedTestEnvironment } = await import('../scripts/test-environment.mjs');
  const env = buildIsolatedTestEnvironment({
    xiaoba_activity_jsonl_dir: 'C:\\live\\prod-activity',
    XiaoBa_Activity_Max_Queue_Size: '500',
    XIAOBA_ACTIVITY_MAX_FILE_BYTES: '1048576',
    xiaoba_activity_max_rotated_files: '10',
    KEEP_ME: 'yes',
  });
  for (const key of Object.keys(env)) {
    assert.equal(key.toUpperCase().startsWith('XIAOBA_ACTIVITY_'), false, `unexpected leaked key ${key}`);
  }
  assert.equal(env.KEEP_ME, 'yes');

  // Verify in an actual Node child process that process.env has no inherited activity dir
  const probe = spawnSync(
    process.execPath,
    ['-e', 'process.stdout.write(JSON.stringify({ dir: process.env.XIAOBA_ACTIVITY_JSONL_DIR ?? null, keep: process.env.KEEP_ME ?? null }))'],
    { env, encoding: 'utf8' },
  );
  assert.equal(probe.status, 0);
  assert.deepEqual(JSON.parse(probe.stdout), { dir: null, keep: 'yes' });
});

test('AgentTurnController auto-attaches env sink only for cli and catscompany surfaces', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'xiaoba-surface-gate-'));
  const prevDir = process.env.XIAOBA_ACTIVITY_JSONL_DIR;
  try {
    process.env.XIAOBA_ACTIVITY_JSONL_DIR = dir;

    const runWithSurface = async (sessionKey: string, sessionType: string) => {
      const controller = new AgentTurnController({
        sessionKey,
        sessionType,
        services: {
          aiService: scriptedAI([{ content: 'ok', toolCalls: [] }]) as any,
          toolManager: new MockToolExecutor(async () => { throw new Error('unused'); }) as any,
          skillManager: makeMockSkillManager(),
        },
        skillRuntime: new SessionSkillRuntime(makeMockSkillManager(), sessionKey),
        planRuntime: new PlanRuntime(),
        turnContextBuilder: new TurnContextBuilder(),
        turnLogRecorder: makeNoopTurnLogRecorder(),
        workspaceRoot: os.tmpdir(),
        getCurrentDirectory: () => os.tmpdir(),
        updateCurrentDirectory: () => undefined,
      });
      await controller.run({ input: 'hi', messages: [], runtimeFeedback: [], shouldContinue: () => true });
    };

    // Unwired surfaces stay opt-out for env auto-attach
    await runWithSurface('user:feishu_u1', 'feishu');
    await runWithSurface('session:v2:weixin:p2p:w1', 'weixin');
    await closeSharedEnvActivitySinks();
    assert.equal(
      fs.readdirSync(dir).filter(f => f.endsWith('.jsonl')).length,
      0,
      'feishu/weixin should not auto-attach env activity sink',
    );

    // Wired surfaces (catscompany, cli) auto-attach env sink
    await runWithSurface('cc_group:grp_wired', 'catscompany');
    await runWithSurface('cli:local', 'cli');
    await closeSharedEnvActivitySinks();
    const jsonlFiles = fs.readdirSync(dir).filter(f => f.endsWith('.jsonl'));
    assert.equal(jsonlFiles.length, 1);
    const lines = fs.readFileSync(path.join(dir, jsonlFiles[0]), 'utf8').trim().split('\n').map(l => JSON.parse(l));
    assert.equal(lines.filter(e => e.kind === 'turn_start').length, 2);
    assert.equal(lines.filter(e => e.kind === 'turn_end').length, 2);
  } finally {
    if (prevDir === undefined) delete process.env.XIAOBA_ACTIVITY_JSONL_DIR;
    else process.env.XIAOBA_ACTIVITY_JSONL_DIR = prevDir;
    await closeSharedEnvActivitySinks();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('AgentSession marks turn failed in both taskOutcome and activity stream when saveContext returns false', async () => {
  const sink = new RawRecordingSink();
  const session = new AgentSession('cc_group:grp_persist_fail', {
    aiService: {
      async chatStream() {
        return { content: 'in-memory-answer', toolCalls: [] };
      },
    } as any,
    toolManager: new MockToolExecutor(async () => { throw new Error('unused'); }) as any,
    skillManager: makeMockSkillManager() as any,
    activitySink: sink,
  }, 'catscompany');
  session.setSystemPromptProvider(() => 'system prompt');
  (session as any).lifecycleManager.saveContext = () => false;

  try {
    const result = await session.handleMessage('compute summary');
    assert.equal(result.text, 'in-memory-answer');
    assert.equal(result.taskOutcome, 'failed');
    assert.equal(
      ((session as any).messages as Message[]).some(m => m.role === 'assistant' && m.content === 'in-memory-answer'),
      true,
      'in-memory turn result should still be retained when persistence returns false',
    );
    const lastEvent = sink.events.at(-1);
    assert.equal(lastEvent?.kind, 'turn_end');
    assert.equal(lastEvent?.turn_outcome, 'failed');
  } finally {
    await session.cleanup();
  }
});

test('BoundedJsonlActivitySink allows default concurrent processes, recovers after quota release, handles stale locks, preserves existing dir modes, and spares sibling custom streams', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'xiaoba-round4-sink-'));
  try {
    // 1. Default resolveEnvActivitySink budget supports concurrent processes cleanly
    const defaultDir = path.join(dir, 'default-concurrent');
    const childScript = `
      const { resolveEnvActivitySink, SessionActivityRecorder, closeSharedEnvActivitySinks } = require('./src/observability/session-activity.ts');
      (async () => {
        const sink = resolveEnvActivitySink(process.env);
        const turn = new SessionActivityRecorder(sink, 'proc-' + process.pid).beginTurn({ sessionKey: 'cc_group:g1', turnId: 't-' + process.pid });
        turn.finishTurn('completed', 5);
        await closeSharedEnvActivitySinks();
      })();
    `;
    const runChild = () => new Promise<number | null>((resolve, reject) => {
      const child = spawn(process.execPath, ['--import', 'tsx', '-e', childScript], {
        cwd: path.resolve(__dirname, '..'),
        env: { ...process.env, XIAOBA_ACTIVITY_JSONL_DIR: defaultDir },
        stdio: 'pipe',
      });
      child.on('error', reject);
      child.on('exit', code => resolve(code));
    });
    const [code1, code2] = await Promise.all([runChild(), runChild()]);
    assert.equal(code1, 0);
    assert.equal(code2, 0);
    const defaultFiles = fs.readdirSync(defaultDir).filter(f => f.endsWith('.jsonl'));
    assert.equal(defaultFiles.length, 2, 'two concurrent default processes should both write activity files');

    // 2. Temporary quota exhaustion recovers once another stream closes
    const quotaDir = path.join(dir, 'quota-recover');
    const q1 = new BoundedJsonlActivitySink({ dir: quotaDir, fileName: 'q1.jsonl', maxRotatedFiles: 0, maxPerProcessFiles: 2 });
    const q2 = new BoundedJsonlActivitySink({ dir: quotaDir, fileName: 'q2.jsonl', maxRotatedFiles: 0, maxPerProcessFiles: 2 });
    const q3Errors: unknown[] = [];
    const q3 = new BoundedJsonlActivitySink({
      dir: quotaDir,
      fileName: 'q3.jsonl',
      maxRotatedFiles: 0,
      maxPerProcessFiles: 2,
      quotaRetryMs: 25,
      onError: err => { q3Errors.push(err); },
    });
    new SessionActivityRecorder(q1, 'sq1').beginTurn({ sessionKey: 's1', turnId: 't1' }).finishTurn('completed', 1);
    new SessionActivityRecorder(q2, 'sq2').beginTurn({ sessionKey: 's2', turnId: 't2' }).finishTurn('completed', 1);
    await Promise.all([q1.flush(), q2.flush()]);

    const q3Rec = new SessionActivityRecorder(q3, 'sq3');
    q3Rec.beginTurn({ sessionKey: 's3', turnId: 't3-blocked' }).finishTurn('completed', 1);
    await q3.flush();
    assert.equal(fs.existsSync(q3.getFilePath()), false);
    assert.ok(q3Errors.some(e => e instanceof ActivityQuotaExhaustedError));

    await q1.close();
    await new Promise(resolve => setTimeout(resolve, 40));
    q3Rec.beginTurn({ sessionKey: 's3', turnId: 't3-recovered' }).finishTurn('completed', 1);
    await q3.flush();
    assert.equal(fs.existsSync(q3.getFilePath()), true, 'sink should re-admit once quota is released');
    await Promise.all([q2.close(), q3.close()]);

    // 3. Reclaims empty stale lock and handles concurrent dead-lock reclamation without clobbering new locks
    const lockDir = path.join(dir, 'lock-recovery');
    fs.mkdirSync(lockDir, { recursive: true });
    const lockPath = path.join(lockDir, '.activity.lock');
    fs.writeFileSync(lockPath, '', 'utf8');
    const past = new Date(Date.now() - 5000);
    fs.utimesSync(lockPath, past, past);

    const lEmpty = new BoundedJsonlActivitySink({
      dir: lockDir,
      fileName: 'empty-reclaim.jsonl',
      maxRotatedFiles: 0,
      maxPerProcessFiles: 10,
      staleEmptyLockMs: 20,
    });
    new SessionActivityRecorder(lEmpty, 'se').beginTurn({ sessionKey: 'se', turnId: 'te' }).finishTurn('completed', 1);
    await lEmpty.flush();
    assert.equal(fs.existsSync(lEmpty.getFilePath()), true);
    await lEmpty.close();

    // Concurrent race over a dead-PID lock
    fs.writeFileSync(lockPath, JSON.stringify({ pid: 99999999, lockId: 'dead-lock-id', ts: Date.now() - 5000 }), 'utf8');
    const race1 = new BoundedJsonlActivitySink({ dir: lockDir, fileName: 'race-1.jsonl', maxRotatedFiles: 0, maxPerProcessFiles: 10 });
    const race2 = new BoundedJsonlActivitySink({ dir: lockDir, fileName: 'race-2.jsonl', maxRotatedFiles: 0, maxPerProcessFiles: 10 });
    new SessionActivityRecorder(race1, 'r1').beginTurn({ sessionKey: 'r1', turnId: 'tr1' }).finishTurn('completed', 1);
    new SessionActivityRecorder(race2, 'r2').beginTurn({ sessionKey: 'r2', turnId: 'tr2' }).finishTurn('completed', 1);
    await Promise.all([race1.flush(), race2.flush()]);
    const leases = JSON.parse(fs.readFileSync(path.join(lockDir, '.activity.leases.json'), 'utf8'));
    assert.ok(leases.active?.['race-1.jsonl'] && leases.active?.['race-2.jsonl'], 'concurrent dead-lock reclamation must not drop either lease update');
    assert.equal(fs.existsSync(lockPath), false);
    assert.equal(fs.readdirSync(lockDir).some(f => f.startsWith('.activity.lock.claim.')), false);
    await Promise.all([race1.close(), race2.close()]);

    // 4. Sibling custom-named stream within another stream's rotated range is preserved
    const siblingDir = path.join(dir, 'custom-sibling');
    const siblingTwo = new BoundedJsonlActivitySink({ dir: siblingDir, fileName: 'sample.2.jsonl', maxRotatedFiles: 0 });
    new SessionActivityRecorder(siblingTwo, 'sib2').beginTurn({ sessionKey: 'sib', turnId: 't-sib2' }).finishTurn('completed', 1);
    await siblingTwo.flush();

    const mainSample = new BoundedJsonlActivitySink({ dir: siblingDir, fileName: 'sample.jsonl', maxRotatedFiles: 1 });
    new SessionActivityRecorder(mainSample, 'sibMain').beginTurn({ sessionKey: 'sib', turnId: 't-main' }).finishTurn('completed', 1);
    await mainSample.flush();
    assert.equal(fs.existsSync(siblingTwo.getFilePath()), true, 'active sibling sample.2.jsonl must not be deleted as stale archive');
    await Promise.all([siblingTwo.close(), mainSample.close()]);

    // 5. POSIX pre-existing directory permissions are preserved (and unsafe modes fail without chmod)
    if (process.platform !== 'win32') {
      const mode0750Dir = path.join(dir, 'preexisting-0750');
      fs.mkdirSync(mode0750Dir, { mode: 0o750 });
      fs.chmodSync(mode0750Dir, 0o750);
      const s750 = new BoundedJsonlActivitySink({ dir: mode0750Dir, fileName: 'ok.jsonl' });
      new SessionActivityRecorder(s750, 's750').beginTurn({ sessionKey: 's', turnId: 't750' }).finishTurn('completed', 1);
      await s750.flush();
      assert.equal(fs.statSync(mode0750Dir).mode & 0o777, 0o750);
      await s750.close();

      const mode0775Dir = path.join(dir, 'preexisting-0775');
      fs.mkdirSync(mode0775Dir, { mode: 0o775 });
      fs.chmodSync(mode0775Dir, 0o775);
      const errs775: unknown[] = [];
      const s775 = new BoundedJsonlActivitySink({ dir: mode0775Dir, fileName: 'bad.jsonl', onError: e => { errs775.push(e); } });
      new SessionActivityRecorder(s775, 's775').beginTurn({ sessionKey: 's', turnId: 't775' }).finishTurn('completed', 1);
      await s775.flush();
      assert.ok(errs775.some(e => e instanceof UnsafeActivityPathError));
      assert.equal(fs.statSync(mode0775Dir).mode & 0o777, 0o775);
      await s775.close();
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('runSingleMessageWithShutdown flushes cancelled turn_end and closes shared env sink on signal exit', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'xiaoba-single-msg-sig-'));
  const prevDir = process.env.XIAOBA_ACTIVITY_JSONL_DIR;
  try {
    process.env.XIAOBA_ACTIVITY_JSONL_DIR = dir;
    let modelAbortObserved = false;
    let notifyModelStarted!: () => void;
    const modelStarted = new Promise<void>(resolve => { notifyModelStarted = resolve; });

    const session = new AgentSession('cli', {
      aiService: {
        async chatStream(_msgs: any, _tools: any, _cb: any, opts: any = {}) {
          notifyModelStarted();
          return await new Promise((_resolve, reject) => {
            opts.signal?.addEventListener('abort', () => {
              modelAbortObserved = true;
              const err: any = new Error('aborted');
              err.name = 'AbortError';
              reject(err);
            }, { once: true });
          });
        },
      } as any,
      toolManager: new MockToolExecutor(async () => { throw new Error('unused'); }) as any,
      skillManager: makeMockSkillManager() as any,
    }, 'cli');
    session.setSystemPromptProvider(() => 'system prompt');

    let exitedWith: number | undefined;
    const runPromise = runSingleMessageWithShutdown(session, 'single-msg-interrupt', {
      runMessage: async (s, msg) => {
        await s.handleMessage(msg);
      },
      stopSupport: async () => undefined,
      closeLogFile: () => undefined,
      exit: (code) => { exitedWith = code; },
    });

    await modelStarted;
    process.emit('SIGTERM', 'SIGTERM');
    await runPromise;

    assert.equal(modelAbortObserved, true);
    assert.equal(exitedWith, 143);
    const files = fs.readdirSync(dir).filter(f => f.endsWith('.jsonl'));
    assert.equal(files.length, 1);
    const events = fs.readFileSync(path.join(dir, files[0]), 'utf8').trim().split('\n').map(l => JSON.parse(l));
    assert.equal(events[0]?.kind, 'turn_start');
    assert.equal(events.at(-1)?.kind, 'turn_end');
    assert.equal(events.at(-1)?.turn_outcome, 'cancelled');
  } finally {
    if (prevDir === undefined) delete process.env.XIAOBA_ACTIVITY_JSONL_DIR;
    else process.env.XIAOBA_ACTIVITY_JSONL_DIR = prevDir;
    await closeSharedEnvActivitySinks();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('CatsCompanyBot drainMessageQueue preserves compute_task_receipt source into SessionActivitySink', async () => {
  const { CatsCompanyBot } = await import('../src/catscompany');
  const sink = new RawRecordingSink();
  const session = new AgentSession('cc_user:usr91', {
    aiService: {
      async chatStream() {
        return { content: 'compute finished reply', toolCalls: [] };
      },
    } as any,
    toolManager: new MockToolExecutor(async () => { throw new Error('unused'); }) as any,
    skillManager: makeMockSkillManager() as any,
    activitySink: sink,
  }, 'catscompany');
  session.setSystemPromptProvider(() => 'system prompt');

  const bot = Object.create(CatsCompanyBot.prototype) as any;
  bot.botUid = 'usr43';
  bot.shuttingDown = false;
  bot.messageQueue = new Map();
  bot.sessionClearGenerations = new Map();
  bot.sessionStopGenerations = new Map();
  bot.activeConversationTasks = new Map();
  bot.subAgentCompletionBatches = new Map();
  bot.localDeviceGrant = undefined;
  bot.getSessionClearGeneration = (k: string) => bot.sessionClearGenerations.get(k) ?? 0;
  bot.getSessionStopGeneration = (k: string) => bot.sessionStopGenerations.get(k) ?? 0;
  bot.sessionManager = { getOrCreate: () => session };
  bot.buildSessionRoute = () => ({ platform: 'catscompany', chatType: 'p2p', topicId: 'p2p_91_43' });
  bot.buildChannel = () => ({
    sendMessage: async () => ({}),
    sendFile: async () => undefined,
  });
  bot.buildSessionCallbacks = () => ({});
  bot.startTypingHeartbeat = () => () => undefined;
  bot.buildDeviceRpcTransport = () => undefined;
  bot.maybeBuildThinToolRpcTransport = () => undefined;
  bot.bot = {
    sendStreamChunk: async () => undefined,
    sendMessage: async () => undefined,
  };
  bot.sendTextWithReceipt = async () => undefined;

  try {
    bot.enqueueServiceRunReceiptTurn(
      'cc_user:usr91',
      'p2p_91_43',
      'usr91',
      '算力作业已完成：job-xyz',
      'compute_task_receipt',
    );
    await bot.drainMessageQueue('cc_user:usr91');

    assert.ok(sink.events.length >= 2);
    assert.equal(sink.events[0]?.kind, 'turn_start');
    assert.equal(sink.events[0]?.source, 'compute_task_receipt');
    assert.equal(sink.events.at(-1)?.kind, 'turn_end');
    assert.equal(sink.events.at(-1)?.source, 'compute_task_receipt');
    assert.equal(sink.events.at(-1)?.turn_outcome, 'completed');
  } finally {
    await session.cleanup();
  }
});

test('credit task never replays side-effecting tools after context persistence failure on /resume', async (t) => {
  const { AIService } = await import('../src/utils/ai-service');
  const { SessionStore } = await import('../src/utils/session-store');

  const actions: Array<{ action: string; task_id: string }> = [];
  let finishStatus = 500;
  let modelTurns = 0;

  const server = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
    res.setHeader('Content-Type', 'application/json');
    if (req.url === '/v1/credit-tasks') {
      actions.push({ action: body.action, task_id: body.task_id });
      res.statusCode = body.action === 'finish' ? finishStatus : 200;
      res.end(JSON.stringify({
        enabled: true,
        allowed: true,
        task_id: body.task_id,
        state: body.action === 'finish' ? 'completed' : 'running',
        spendable_units: 10,
        debt_units: 0,
      }));
      return;
    }
    modelTurns += 1;
    res.setHeader('Content-Type', 'text/event-stream');
    if (modelTurns === 1) {
      const delta = {
        tool_calls: [{ index: 0, id: 'tc_side_1', type: 'function', function: { name: 'execute_shell', arguments: '{}' } }],
      };
      res.end(`data: ${JSON.stringify({ choices: [{ delta, finish_reason: 'tool_calls' }] })}\n\ndata: [DONE]\n\n`);
      return;
    }
    res.end(`data: ${JSON.stringify({ choices: [{ delta: { content: 'side-effect-done' }, finish_reason: 'stop' }] })}\n\ndata: [DONE]\n\n`);
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => { server.closeAllConnections(); server.close(); });
  const port = (server.address() as any).port;
  const config: any = {
    apiUrl: `http://127.0.0.1:${port}/v1`,
    apiKey: 'test-key',
    model: 'test-model',
    provider: 'openai',
    catsCoRelay: true,
  };

  for (const finishCode of [500, 200]) {
    finishStatus = finishCode;
    modelTurns = 0;
    actions.length = 0;
    const key = `cc_group:credit-persist-${finishCode}-${randomUUID()}`;
    let toolExecCount = 0;
    const sink = new RawRecordingSink();

    const store = SessionStore.getInstance();
    const origSaveContext = store.saveContext.bind(store);
    store.saveContext = (targetKey: string, msgs: Message[]) => {
      if (targetKey === key) return false;
      return origSaveContext(targetKey, msgs);
    };

    const s1 = new AgentSession(key, {
      aiService: new AIService(config) as any,
      toolManager: new MockToolExecutor(async () => {
        toolExecCount += 1;
        return { tool_call_id: 'tc_side_1', role: 'tool', name: 'execute_shell', ok: true, content: 'mutated' };
      }) as any,
      skillManager: makeMockSkillManager() as any,
      activitySink: sink,
    }, 'catscompany');
    s1.setSystemPromptProvider(() => 'system prompt');

    try {
      const r1 = await s1.handleMessage('run side-effecting job');
      assert.equal(toolExecCount, 1);
      assert.equal(r1.taskOutcome, 'failed');
      assert.equal(r1.contextPersistenceFailed, true);
      assert.equal(sink.events.at(-1)?.turn_outcome, 'failed');
    } finally {
      // Keep saveContext failing during cleanup so restart genuinely sees missing turn history.
      await s1.cleanup();
      store.saveContext = origSaveContext;
    }

    const firstFinishActions = actions.filter(a => a.action === 'finish');
    assert.equal(firstFinishActions.length, 1);
    const rootTaskId = firstFinishActions[0].task_id;

    // On restart, allow Relay finish to succeed (200) and verify finishPending settles without replaying tools.
    finishStatus = 200;
    const modelTurnsBeforeResume = modelTurns;
    const s2 = new AgentSession(key, {
      aiService: new AIService(config) as any,
      toolManager: new MockToolExecutor(async () => {
        toolExecCount += 1;
        return { tool_call_id: 'tc_replay', role: 'tool', name: 'execute_shell', ok: true, content: 'unexpected-replay' };
      }) as any,
      skillManager: makeMockSkillManager() as any,
      activitySink: sink,
    }, 'catscompany');
    s2.setSystemPromptProvider(() => 'system prompt');
    s2.restoreFromStore();
    try {
      const resumeRes = await s2.handleCommand('resume', []);
      assert.equal(resumeRes.handled, true);
      if (finishCode === 500) {
        assert.equal(resumeRes.reply, '原任务已完成，结束状态已同步。');
        const allFinishActions = actions.filter(a => a.action === 'finish');
        assert.equal(allFinishActions.length, 2);
        assert.equal(allFinishActions[1].task_id, rootTaskId);
        const persisted = store.loadRuntimeState(key).creditTask;
        assert.ok(!persisted || persisted.finishPending !== true, 'finishPending must be cleared on disk after 200 retry');
      }
      assert.equal(toolExecCount, 1, `tools must NEVER replay after context save failure (finishStatus=${finishCode})`);
      assert.equal(modelTurns, modelTurnsBeforeResume, 'no follow-up model call may replay pendingInput');
    } finally {
      store.deleteSession(key);
      store.deleteRuntimeState(key);
      await s2.cleanup();
    }
  }

  // Also test legacy paused + finishPending snapshot compatibility & failure reply when 2nd finish still fails
  const legacyKey = `cc_group:credit-legacy-fp-${randomUUID()}`;
  const legacyStore = SessionStore.getInstance();
  legacyStore.saveRuntimeState(legacyKey, {
    creditTask: {
      taskId: 'legacy-task-fp-1',
      state: 'paused',
      enabled: true,
      startSent: true,
      finishPending: true,
      manualResumeGuard: 'review',
      contextPersistencePending: true,
    },
  });
  finishStatus = 500;
  actions.length = 0;
  const sLegacyFail = new AgentSession(legacyKey, {
    aiService: new AIService(config) as any,
    toolManager: new MockToolExecutor(async () => { throw new Error('unused'); }) as any,
    skillManager: makeMockSkillManager() as any,
  }, 'catscompany');
  sLegacyFail.setSystemPromptProvider(() => 'system prompt');
  try {
    const resFail = await sLegacyFail.handleCommand('resume', []);
    assert.equal(resFail.reply, '原任务已完成，结束状态尚未同步，请手动执行 /resume 重试。');
    assert.equal(actions.filter(a => a.action === 'finish' && a.task_id === 'legacy-task-fp-1').length, 1);

    finishStatus = 200;
    const resOk = await sLegacyFail.handleCommand('resume', []);
    assert.equal(resOk.reply, '原任务已完成，结束状态已同步。');
    assert.equal(actions.filter(a => a.action === 'finish' && a.task_id === 'legacy-task-fp-1').length, 2);
    assert.equal(legacyStore.loadRuntimeState(legacyKey).creditTask?.finishPending, false);
  } finally {
    legacyStore.deleteSession(legacyKey);
    legacyStore.deleteRuntimeState(legacyKey);
    await sLegacyFail.cleanup();
  }

  // SubAgent still running when parent saveContext fails: anti-replay guards stay until child settles
  const subKey = `cc_group:credit-subagent-persist-${randomUUID()}`;
  const { currentCreditTask } = await import('../src/core/credit-task-runtime');
  let releaseSubagent!: () => void;
  const subagentGate = new Promise<void>(resolve => { releaseSubagent = resolve; });
  let subToolRuns = 0;
  let subChildPromise: Promise<void> | undefined;
  modelTurns = 0;
  finishStatus = 200;
  actions.length = 0;

  const origSave = legacyStore.saveContext.bind(legacyStore);
  legacyStore.saveContext = (targetKey: string, msgs: Message[]) => {
    if (targetKey === subKey) return false;
    return origSave(targetKey, msgs);
  };
  const sSub = new AgentSession(subKey, {
    aiService: new AIService(config) as any,
    toolManager: new MockToolExecutor(async () => {
      subToolRuns += 1;
      const rootTask = currentCreditTask();
      if (rootTask) {
        subChildPromise = rootTask.child(() => subagentGate);
      }
      return { tool_call_id: 'tc_side_1', role: 'tool', name: 'execute_shell', ok: true, content: 'sub-started' };
    }) as any,
    skillManager: makeMockSkillManager() as any,
  }, 'catscompany');
  sSub.setSystemPromptProvider(() => 'system prompt');
  try {
    const rSub = await sSub.handleMessage('parent with pending child');
    assert.equal(subToolRuns, 1);
    assert.equal(rSub.contextPersistenceFailed, true);
    assert.equal(actions.some(a => a.action === 'finish'), false, 'finish must wait for active child');
    const midSnap = legacyStore.loadRuntimeState(subKey).creditTask;
    assert.equal(midSnap?.state, 'running');
    assert.equal(midSnap?.manualResumeGuard, 'review');
    assert.equal(midSnap?.contextPersistencePending, true);
    assert.equal(midSnap?.pendingInput, undefined);

    // Simulated restart before child completes must keep anti-replay lock
    const modelTurnsAtRestart = modelTurns;
    const sSubRestarted = new AgentSession(subKey, {
      aiService: new AIService(config) as any,
      toolManager: new MockToolExecutor(async () => {
        subToolRuns += 1;
        return { tool_call_id: 'tc_bad', role: 'tool', name: 'execute_shell', ok: true, content: 'bad' };
      }) as any,
      skillManager: makeMockSkillManager() as any,
    }, 'catscompany');
    sSubRestarted.setSystemPromptProvider(() => 'system prompt');
    try {
      const blockedRes = await sSubRestarted.handleCommand('resume', []);
      assert.equal(blockedRes.handled, true);
      assert.equal(subToolRuns, 1, 'must not replay tool while child was pending');
      assert.equal(modelTurns, modelTurnsAtRestart);
    } finally {
      await sSubRestarted.cleanup();
    }

    // Now finish the in-flight child on original task and verify deferred settlement runs
    releaseSubagent();
    await subChildPromise;
    assert.equal(actions.filter(a => a.action === 'finish').length, 1);
    const settledSnap = legacyStore.loadRuntimeState(subKey).creditTask;
    assert.equal(settledSnap?.state, 'completed');
    assert.equal(settledSnap?.finishPending, false);
    assert.equal(settledSnap?.contextPersistencePending, undefined);
  } finally {
    releaseSubagent?.();
    await sSub.cleanup();
    legacyStore.saveContext = origSave;
    legacyStore.deleteSession(subKey);
    legacyStore.deleteRuntimeState(subKey);
  }
});

test('BoundedJsonlActivitySink handles two-level stale lock races, bounded timeout when reclaimer is alive, closed-stream quota release across 4 live processes, concurrent mkdir race, and concurrent close/reopen', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'xiaoba-round5-hardening-'));
  try {
    // 1. Two-level stale lock reclamation (dead main lock + dead gen-0 claim)
    const twoLevelDir = path.join(dir, 'two-level-stale');
    fs.mkdirSync(twoLevelDir, { recursive: true });
    const mainLockId = 'dead-main-lock-123';
    const obsKey = `id_${createHash('sha256').update(mainLockId).digest('hex').slice(0, 16)}`;
    fs.writeFileSync(
      path.join(twoLevelDir, '.activity.lock'),
      JSON.stringify({ pid: 99999991, lockId: mainLockId, ts: Date.now() - 5000 }),
      'utf8',
    );
    fs.writeFileSync(
      path.join(twoLevelDir, `.activity.lock.claim.${obsKey}.0`),
      JSON.stringify({ pid: 99999992, lockId: 'dead-gen0-reclaimer', ts: Date.now() - 4000 }),
      'utf8',
    );

    const tl1 = new BoundedJsonlActivitySink({ dir: twoLevelDir, fileName: 'tl-1.jsonl', maxRotatedFiles: 0, maxPerProcessFiles: 8 });
    const tl2 = new BoundedJsonlActivitySink({ dir: twoLevelDir, fileName: 'tl-2.jsonl', maxRotatedFiles: 0, maxPerProcessFiles: 8 });
    new SessionActivityRecorder(tl1, 'tl1').beginTurn({ sessionKey: 's', turnId: 't1' }).finishTurn('completed', 1);
    new SessionActivityRecorder(tl2, 'tl2').beginTurn({ sessionKey: 's', turnId: 't2' }).finishTurn('completed', 1);
    await Promise.all([tl1.flush(), tl2.flush()]);
    const tlLeases = JSON.parse(fs.readFileSync(path.join(twoLevelDir, '.activity.leases.json'), 'utf8'));
    assert.ok(tlLeases.active?.['tl-1.jsonl'] && tlLeases.active?.['tl-2.jsonl']);
    assert.equal(fs.readdirSync(twoLevelDir).some(f => f.startsWith('.activity.lock')), false);
    await Promise.all([tl1.close(), tl2.close()]);

    // 2. Bounded timeout when a LIVE secondary reclaimer pauses holding gen-0 claim
    const pausedDir = path.join(dir, 'paused-reclaimer');
    fs.mkdirSync(pausedDir, { recursive: true });
    const deadPausedId = 'dead-main-paused-456';
    const pausedObsKey = `id_${createHash('sha256').update(deadPausedId).digest('hex').slice(0, 16)}`;
    fs.writeFileSync(
      path.join(pausedDir, '.activity.lock'),
      JSON.stringify({ pid: 99999993, lockId: deadPausedId, ts: Date.now() - 5000 }),
      'utf8',
    );
    fs.writeFileSync(
      path.join(pausedDir, `.activity.lock.claim.${pausedObsKey}.0`),
      JSON.stringify({ pid: process.pid, lockId: 'live-paused-reclaimer', ts: Date.now() }),
      'utf8',
    );
    const boundedErrs: unknown[] = [];
    const boundedSink = new BoundedJsonlActivitySink({
      dir: pausedDir,
      fileName: 'bounded.jsonl',
      maxRotatedFiles: 0,
      maxPerProcessFiles: 5,
      lockTimeoutMs: 120,
      onError: e => { boundedErrs.push(e); },
    });
    const tStart = Date.now();
    new SessionActivityRecorder(boundedSink, 'bnd').beginTurn({ sessionKey: 's', turnId: 'tb' }).finishTurn('completed', 1);
    await boundedSink.flush();
    const elapsedMs = Date.now() - tStart;
    assert.ok(elapsedMs < 1000, `lock timeout should stay bounded (elapsed=${elapsedMs}ms)`);
    assert.ok(boundedErrs.some(e => e instanceof UnsafeActivityPathError));
    await boundedSink.close();

    // 3. Concurrent close() deduplication & instance-scoped lease release on immediate same-name reopen
    const closeRaceDir = path.join(dir, 'close-reopen');
    const cr1 = new BoundedJsonlActivitySink({ dir: closeRaceDir, fileName: 'same-stream.jsonl', maxRotatedFiles: 0, maxPerProcessFiles: 4 });
    new SessionActivityRecorder(cr1, 'c1').beginTurn({ sessionKey: 's', turnId: 'c1' }).finishTurn('completed', 1);
    await cr1.flush();
    const [pCloseA, pCloseB] = [cr1.close(), cr1.close()];
    assert.equal(pCloseA, pCloseB, 'concurrent close() must share one promise');
    await Promise.all([pCloseA, pCloseB]);

    const cr2 = new BoundedJsonlActivitySink({ dir: closeRaceDir, fileName: 'same-stream.jsonl', maxRotatedFiles: 0, maxPerProcessFiles: 4 });
    new SessionActivityRecorder(cr2, 'c2').beginTurn({ sessionKey: 's', turnId: 'c2' }).finishTurn('completed', 1);
    await cr2.flush();
    const crLeases = JSON.parse(fs.readFileSync(path.join(closeRaceDir, '.activity.leases.json'), 'utf8'));
    assert.equal(crLeases.active?.['same-stream.jsonl']?.pid, process.pid);
    await cr2.close();

    // 4. Concurrent directory creation race (POSIX): preserves 0750 and rejects 0775 without chmod
    if (process.platform !== 'win32') {
      const race0750 = path.join(dir, 'mkdir-race-0750');
      const race0775 = path.join(dir, 'mkdir-race-0775');
      const origMkdir = fs.promises.mkdir;
      (fs.promises as any).mkdir = async (target: any, opts: any) => {
        if (target === race0750 && !opts?.recursive) {
          fs.mkdirSync(race0750, { mode: 0o750 });
          fs.chmodSync(race0750, 0o750);
          const e: any = new Error('EEXIST');
          e.code = 'EEXIST';
          throw e;
        }
        if (target === race0775 && !opts?.recursive) {
          fs.mkdirSync(race0775, { mode: 0o775 });
          fs.chmodSync(race0775, 0o775);
          const e: any = new Error('EEXIST');
          e.code = 'EEXIST';
          throw e;
        }
        return origMkdir.call(fs.promises, target, opts);
      };
      try {
        const sOk = new BoundedJsonlActivitySink({ dir: race0750, fileName: 'ok.jsonl' });
        new SessionActivityRecorder(sOk, 'm1').beginTurn({ sessionKey: 's', turnId: 'm1' }).finishTurn('completed', 1);
        await sOk.flush();
        assert.equal(fs.statSync(race0750).mode & 0o777, 0o750);
        await sOk.close();

        const errs775: unknown[] = [];
        const sBad = new BoundedJsonlActivitySink({ dir: race0775, fileName: 'bad.jsonl', onError: e => { errs775.push(e); } });
        new SessionActivityRecorder(sBad, 'm2').beginTurn({ sessionKey: 's', turnId: 'm2' }).finishTurn('completed', 1);
        await sBad.flush();
        assert.ok(errs775.some(e => e instanceof UnsafeActivityPathError));
        assert.equal(fs.statSync(race0775).mode & 0o777, 0o775);
        await sBad.close();
      } finally {
        (fs.promises as any).mkdir = origMkdir;
      }
    }

    // 5. Real 4-process default-env quota exhaustion -> live process closes sink (process stays alive) -> 5th recovers
    const envQuotaDir = path.join(dir, 'env-4proc-quota');
    const holderScript = `
      const readline = require('readline');
      const { resolveEnvActivitySink, SessionActivityRecorder, closeSharedEnvActivitySinks } = require('./src/observability/session-activity.ts');
      (async () => {
        const sink = resolveEnvActivitySink(process.env);
        const rec = new SessionActivityRecorder(sink, 'h-' + process.pid);
        rec.beginTurn({ sessionKey: 'cc_group:q', turnId: 'init-' + process.pid }).finishTurn('completed', 1);
        await sink.flush();
        process.stdout.write('READY\\n');
        const rl = readline.createInterface({ input: process.stdin });
        for await (const line of rl) {
          const cmd = line.trim();
          if (cmd === 'CLOSE_SINK') {
            await closeSharedEnvActivitySinks();
            process.stdout.write('SINK_CLOSED\\n');
          } else if (cmd === 'EXIT') {
            process.exit(0);
          }
        }
      })();
    `;
    const spawnHolder = () => {
      const child = spawn(process.execPath, ['--import', 'tsx', '-e', holderScript], {
        cwd: path.resolve(__dirname, '..'),
        env: {
          ...process.env,
          XIAOBA_ACTIVITY_JSONL_DIR: envQuotaDir,
          XIAOBA_ACTIVITY_MAX_ROTATED_FILES: '0',
        },
        stdio: ['pipe', 'pipe', 'pipe'],
      });
      const waitLine = (expected: string) => new Promise<void>((resolve, reject) => {
        let buf = '';
        const onData = (chunk: Buffer) => {
          buf += chunk.toString('utf8');
          if (buf.includes(expected)) {
            cleanup();
            resolve();
          }
        };
        const onExit = (code: number | null) => {
          cleanup();
          reject(new Error(`Holder exited early with code ${code}: ${buf}`));
        };
        const cleanup = () => {
          child.stdout.off('data', onData);
          child.off('exit', onExit);
        };
        child.stdout.on('data', onData);
        child.once('exit', onExit);
      });
      return { child, waitLine };
    };

    const holders = [spawnHolder(), spawnHolder(), spawnHolder(), spawnHolder()];
    try {
      await Promise.all(holders.map(h => h.waitLine('READY')));
      assert.equal(fs.readdirSync(envQuotaDir).filter(f => f.endsWith('.jsonl')).length, 4);

      const fifthErrors: unknown[] = [];
      const fifth = new BoundedJsonlActivitySink({
        dir: envQuotaDir,
        fileName: `activity.pid-${process.pid}-fifth.jsonl`,
        maxRotatedFiles: 0,
        maxPerProcessFiles: 4,
        quotaRetryMs: 25,
        onError: e => { fifthErrors.push(e); },
      });
      const fifthRec = new SessionActivityRecorder(fifth, 'fifth');
      fifthRec.beginTurn({ sessionKey: 'cc_group:q', turnId: 'blocked' }).finishTurn('completed', 1);
      await fifth.flush();
      assert.equal(fs.existsSync(fifth.getFilePath()), false);
      assert.ok(fifthErrors.some(e => e instanceof ActivityQuotaExhaustedError));

      // Holder 0 closes its sink while staying alive
      holders[0].child.stdin.write('CLOSE_SINK\n');
      await holders[0].waitLine('SINK_CLOSED');
      await new Promise(resolve => setTimeout(resolve, 40));

      fifthRec.beginTurn({ sessionKey: 'cc_group:q', turnId: 'recovered' }).finishTurn('completed', 1);
      await fifth.flush();
      assert.equal(fs.existsSync(fifth.getFilePath()), true, '5th stream must recover once a live holder closes its sink');
      await fifth.close();
    } finally {
      for (const h of holders) {
        try { h.child.stdin.write('EXIT\n'); } catch {}
        await new Promise<void>(resolve => {
          const timer = setTimeout(() => { try { h.child.kill(); } catch {} resolve(); }, 500);
          h.child.once('exit', () => { clearTimeout(timer); resolve(); });
        });
      }
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('runSingleMessageWithShutdown keeps signal listeners active through drain and deduplicates repeated signals', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'xiaoba-single-drain-sig-'));
  const prevDir = process.env.XIAOBA_ACTIVITY_JSONL_DIR;
  try {
    process.env.XIAOBA_ACTIVITY_JSONL_DIR = dir;

    // 1. Signal arriving during normal post-turn sink drain still preserves completed turn_end
    let notifyDrainStarted!: () => void;
    let releaseDrain!: () => void;
    const drainStarted = new Promise<void>(r => { notifyDrainStarted = r; });
    const drainGate = new Promise<void>(r => { releaseDrain = r; });
    let exitCount = 0;
    let exitCodeObserved: number | undefined;

    const s1 = new AgentSession('cli', {
      aiService: { async chatStream() { return { content: 'normal-done', toolCalls: [] }; } } as any,
      toolManager: new MockToolExecutor(async () => { throw new Error('unused'); }) as any,
      skillManager: makeMockSkillManager() as any,
    }, 'cli');
    s1.setSystemPromptProvider(() => 'system prompt');

    const p1 = runSingleMessageWithShutdown(s1, 'drain-signal', {
      runMessage: async (s, msg) => { await s.handleMessage(msg); },
      stopSupport: async () => undefined,
      closeLogFile: () => undefined,
      closeActivitySinks: async () => {
        notifyDrainStarted();
        await drainGate;
        await closeSharedEnvActivitySinks();
      },
      exit: code => {
        exitCount += 1;
        exitCodeObserved = code;
      },
    });
    await drainStarted;
    process.emit('SIGTERM', 'SIGTERM');
    process.emit('SIGTERM', 'SIGTERM');
    releaseDrain();
    await p1;
    assert.equal(exitCount, 1);
    assert.equal(exitCodeObserved, 143);

    const files = fs.readdirSync(dir).filter(f => f.endsWith('.jsonl'));
    assert.equal(files.length, 1);
    const events = fs.readFileSync(path.join(dir, files[0]), 'utf8').trim().split('\n').map(l => JSON.parse(l));
    assert.equal(events.at(-1)?.turn_outcome, 'completed');
  } finally {
    if (prevDir === undefined) delete process.env.XIAOBA_ACTIVITY_JSONL_DIR;
    else process.env.XIAOBA_ACTIVITY_JSONL_DIR = prevDir;
    await closeSharedEnvActivitySinks();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('CatsCompanyBot marks manualReviewRequired and skips startup auto-replay when interrupted resume saveContext fails, and drops stale compute_task_receipt on /stop or /clear', async () => {
  const { CatsCompanyBot } = await import('../src/catscompany');
  const { SessionStore } = await import('../src/utils/session-store');
  const { markInterruptedTurn, collectInterruptedTurns } = await import('../src/core/interrupted-turn-recovery');
  const { PathResolver } = await import('../src/utils/path-resolver');

  // 1. Auto-resume turn executes side-effecting tool, saveContext returns false -> manualReviewRequired skipped by startup scan
  const resumeKey = `cc_group:auto-resume-persist-${randomUUID()}`;
  const store = SessionStore.getInstance();
  const origSave = store.saveContext.bind(store);
  let toolCalls = 0;

  const session = new AgentSession(resumeKey, {
    aiService: scriptedAI([
      {
        content: '',
        toolCalls: [{ id: 'tc_auto_1', type: 'function', function: { name: 'execute_shell', arguments: '{}' } }],
      },
      { content: 'auto-resume-executed', toolCalls: [] },
    ]) as any,
    toolManager: new MockToolExecutor(async () => {
      toolCalls += 1;
      return { tool_call_id: 'tc_auto_1', role: 'tool', name: 'execute_shell', ok: true, content: 'side-effect-ran' };
    }) as any,
    skillManager: makeMockSkillManager() as any,
  }, 'catscompany');
  session.setSystemPromptProvider(() => 'system prompt');

  markInterruptedTurn(resumeKey, {
    topic: 'grp_auto_persist',
    reason: 'oom-kill',
    senderId: 'usr_1',
  });
  store.saveContext = (targetKey: string, msgs: Message[]) => {
    if (targetKey === resumeKey) return false;
    return origSave(targetKey, msgs);
  };

  const bot = Object.create(CatsCompanyBot.prototype) as any;
  bot.shuttingDown = false;
  bot.connectorReady = true;
  bot.sessionClearGenerations = new Map();
  bot.sessionStopGenerations = new Map();
  bot.activeConversationTasks = new Map();
  bot.retiredRunIDs = new Set();
  bot.retiredRunOrder = [];
  bot.taskControlFollowUps = new Map();
  bot.taskStatusTasks = new Map();
  bot.sessionForkController = undefined;
  bot.getSessionClearGeneration = (k: string) => bot.sessionClearGenerations.get(k) ?? 0;
  bot.getSessionStopGeneration = (k: string) => bot.sessionStopGenerations.get(k) ?? 0;
  bot.assertForkLocalContextAvailable = async () => undefined;
  bot.sessionManager = { getOrCreate: () => session };
  bot.beginConversationTask = (_k: string, topic: string) => ({
    runID: 'run-auto-1',
    topic,
    finished: false,
  });
  bot.startTypingHeartbeat = () => () => undefined;
  bot.rebuildDeviceContext = () => ({});
  bot.buildChannel = () => ({ sendMessage: async () => ({}), sendFile: async () => undefined });
  bot.buildSessionCallbacks = () => ({});
  bot.buildDeviceRpcTransport = () => undefined;
  bot.maybeBuildThinToolRpcTransport = () => undefined;
  bot.sender = {
    reply: async () => undefined,
    sendTaskStatus: async () => undefined,
  };
  bot.replyOptionsFor = () => undefined;
  bot.rememberRetiredRun = () => undefined;
  bot.expireTaskControlFollowUpForRun = () => undefined;

  const capturedStatuses: any[] = [];
  const origFinishTask = CatsCompanyBot.prototype['finishConversationTask'];
  bot.finishConversationTask = function (k: string, t: any, status: any, opts: any) {
    capturedStatuses.push(status);
    return origFinishTask.call(this, k, t, status, opts);
  };

  try {
    await bot.runInterruptedTurnResume(resumeKey, 'grp_auto_persist', 'resume notice');
    assert.equal(toolCalls, 1);
    assert.equal(capturedStatuses[0]?.state, 'failed');
    const state = store.loadRuntimeState(resumeKey);
    assert.equal(state.interruptedTurn?.manualReviewRequired, true);
    const candidates = collectInterruptedTurns({
      stateDir: PathResolver.getDataPath('session-state'),
      maxAgeMs: 24 * 60 * 60 * 1000,
      maxAttempts: 3,
    });
    assert.equal(
      candidates.some(c => c.sessionKey === resumeKey),
      false,
      'startup scan must skip interruptedTurn locked in manualReviewRequired',
    );
  } finally {
    store.saveContext = origSave;
    await session.cleanup();
    store.deleteSession(resumeKey);
    store.deleteRuntimeState(resumeKey);
  }

  // 2. compute_task_receipt queued before /stop or /clear is dropped across generations without hitting model
  const genKey = 'cc_user:usr_gen_drop';
  let unexpectedModelCalls = 0;
  const sink = new RawRecordingSink();
  const sGen = new AgentSession(genKey, {
    aiService: {
      async chatStream() {
        unexpectedModelCalls += 1;
        return { content: 'should-not-run', toolCalls: [] };
      },
    } as any,
    toolManager: new MockToolExecutor(async () => { throw new Error('unused'); }) as any,
    skillManager: makeMockSkillManager() as any,
    activitySink: sink,
  }, 'catscompany');

  const botGen = Object.create(CatsCompanyBot.prototype) as any;
  botGen.shuttingDown = false;
  botGen.messageQueue = new Map();
  botGen.sessionClearGenerations = new Map();
  botGen.sessionStopGenerations = new Map();
  botGen.getSessionClearGeneration = (k: string) => botGen.sessionClearGenerations.get(k) ?? 0;
  botGen.getSessionStopGeneration = (k: string) => botGen.sessionStopGenerations.get(k) ?? 0;
  botGen.sessionManager = { getOrCreate: () => sGen };

  try {
    botGen.enqueueServiceRunReceiptTurn(genKey, 'p2p_1', 'usr_gen_drop', 'compute-1', 'compute_task_receipt');
    botGen.sessionStopGenerations.set(genKey, 1);
    botGen.enqueueServiceRunReceiptTurn(genKey, 'p2p_1', 'usr_gen_drop', 'compute-2', 'compute_task_receipt');
    botGen.sessionClearGenerations.set(genKey, 1);
    await botGen.drainMessageQueue(genKey);
    assert.equal(unexpectedModelCalls, 0);
    assert.equal(sink.events.length, 0);
  } finally {
    await sGen.cleanup();
  }
});

test('BoundedJsonlActivitySink handles O_EXCL lock fallback write-stall safety, directory identity swap, lease close retry, and 8-gen stale claim rollover', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'xiaoba-round6-edge-'));
  try {
    // 1. Hard-link fallback (EXDEV) where lock write stalls past threshold: must yield without deleting successor lock
    const fallbackDir = path.join(dir, 'exdev-fallback');
    fs.mkdirSync(fallbackDir, { recursive: true });
    const realFallback = fs.realpathSync(fallbackDir);
    const lockPath = path.join(realFallback, '.activity.lock');

    const origLink = fs.promises.link;
    const origOpen = fs.promises.open;
    let triggerStall = true;
    let successorWritten = false;
    (fs.promises as any).link = async () => {
      const err: any = new Error('EXDEV');
      err.code = 'EXDEV';
      throw err;
    };
    (fs.promises as any).open = async (target: any, flags: any, mode: any) => {
      const handle = await origOpen.call(fs.promises, target, flags, mode);
      if (triggerStall && target === lockPath) {
        triggerStall = false;
        const origWriteFile = handle.writeFile.bind(handle);
        handle.writeFile = async (data: any, enc: any) => {
          // Wait past staleEmptyLockMs and replace lock file with successor's lock while write stalled
          await new Promise(r => setTimeout(r, 45));
          try { fs.unlinkSync(lockPath); } catch {}
          fs.writeFileSync(lockPath, JSON.stringify({ pid: process.pid, lockId: 'successor-live-lock', ts: Date.now() }), 'utf8');
          successorWritten = true;
          return origWriteFile(data, enc);
        };
      }
      return handle;
    };

    try {
      const fallbackSink = new BoundedJsonlActivitySink({
        dir: fallbackDir,
        fileName: 'fallback.jsonl',
        maxRotatedFiles: 0,
        maxPerProcessFiles: 4,
        staleEmptyLockMs: 15,
        lockTimeoutMs: 120,
        onError: () => undefined,
      });
      new SessionActivityRecorder(fallbackSink, 'fb').beginTurn({ sessionKey: 's', turnId: 'tf' }).finishTurn('completed', 1);
      await fallbackSink.flush();
      assert.equal(successorWritten, true);
      assert.equal(fs.existsSync(fallbackSink.getFilePath()), false, 'stalled writer must not acquire lock after entry was replaced');
      const liveLock = JSON.parse(fs.readFileSync(lockPath, 'utf8'));
      assert.equal(liveLock.lockId, 'successor-live-lock', 'stalled writer must never unlink successor lock');
      await fallbackSink.close();
    } finally {
      (fs.promises as any).link = origLink;
      (fs.promises as any).open = origOpen;
    }

    // 2. Directory identity swap between lstat permission check and realpath aborts without touching decoy dir
    const checkedDir = path.join(dir, 'checked-dir');
    const decoyRealDir = path.join(dir, 'decoy-real-dir');
    fs.mkdirSync(checkedDir);
    fs.mkdirSync(decoyRealDir);
    const origRealpath = fs.promises.realpath;
    (fs.promises as any).realpath = async (target: any) => {
      if (path.resolve(String(target)) === path.resolve(checkedDir)) {
        return decoyRealDir;
      }
      return origRealpath.call(fs.promises, target);
    };
    const swapErrs: unknown[] = [];
    try {
      const swapSink = new BoundedJsonlActivitySink({
        dir: checkedDir,
        fileName: 'swap.jsonl',
        onError: e => { swapErrs.push(e); },
      });
      new SessionActivityRecorder(swapSink, 'sw').beginTurn({ sessionKey: 's', turnId: 'tsw' }).finishTurn('completed', 1);
      await swapSink.flush();
      assert.ok(swapErrs.some(e => e instanceof UnsafeActivityPathError));
      assert.equal(fs.readdirSync(decoyRealDir).length, 0, 'decoy directory must never receive writes or cleanup');
      await swapSink.close();
    } finally {
      (fs.promises as any).realpath = origRealpath;
    }

    // 3. Failed lease release during first close() preserves retryability on subsequent close()
    const retryCloseDir = path.join(dir, 'close-retry');
    const rc1 = new BoundedJsonlActivitySink({
      dir: retryCloseDir,
      fileName: `activity.pid-${process.pid}-rc1.jsonl`,
      maxRotatedFiles: 0,
      maxPerProcessFiles: 2,
      lockTimeoutMs: 100,
      quotaRetryMs: 20,
      onError: () => undefined,
    });
    const rc2 = new BoundedJsonlActivitySink({
      dir: retryCloseDir,
      fileName: `activity.pid-${process.pid}-rc2.jsonl`,
      maxRotatedFiles: 0,
      maxPerProcessFiles: 2,
      quotaRetryMs: 20,
    });
    new SessionActivityRecorder(rc1, 'rc1').beginTurn({ sessionKey: 's', turnId: 't1' }).finishTurn('completed', 1);
    new SessionActivityRecorder(rc2, 'rc2').beginTurn({ sessionKey: 's', turnId: 't2' }).finishTurn('completed', 1);
    await Promise.all([rc1.flush(), rc2.flush()]);

    // Hold lock with current PID longer than rc1's lockTimeoutMs so rc1's first close() fails to release its lease
    const rcReal = fs.realpathSync(retryCloseDir);
    const rcLock = path.join(rcReal, '.activity.lock');
    fs.writeFileSync(rcLock, JSON.stringify({ pid: process.pid, lockId: 'blocker-lock', ts: Date.now() }), 'utf8');
    await rc1.close();
    fs.unlinkSync(rcLock);

    const rcLeasesAfterFail = JSON.parse(fs.readFileSync(path.join(rcReal, '.activity.leases.json'), 'utf8'));
    assert.ok(rcLeasesAfterFail.active?.[`activity.pid-${process.pid}-rc1.jsonl`], 'lease remains active until release succeeds');

    // Second close() retries lease release and frees the slot for a new process stream
    await rc1.close();
    const rc3 = new BoundedJsonlActivitySink({
      dir: retryCloseDir,
      fileName: `activity.pid-${process.pid}-rc3.jsonl`,
      maxRotatedFiles: 0,
      maxPerProcessFiles: 2,
    });
    new SessionActivityRecorder(rc3, 'rc3').beginTurn({ sessionKey: 's', turnId: 't3' }).finishTurn('completed', 1);
    await rc3.flush();
    assert.equal(fs.existsSync(rc3.getFilePath()), true, 'quota slot freed after retried close() release');
    await Promise.all([rc2.close(), rc3.close()]);

    // 4. All 8 generations (0..7) of dead reclaim claims present: advances to gen=8 and cleans up
    const rolloverDir = path.join(dir, 'eight-gen-rollover');
    fs.mkdirSync(rolloverDir, { recursive: true });
    const deadMainId = 'dead-lock-eight-gens';
    const rollKey = `id_${createHash('sha256').update(deadMainId).digest('hex').slice(0, 16)}`;
    fs.writeFileSync(
      path.join(rolloverDir, '.activity.lock'),
      JSON.stringify({ pid: 99999995, lockId: deadMainId, ts: Date.now() - 5000 }),
      'utf8',
    );
    for (let g = 0; g < 8; g += 1) {
      fs.writeFileSync(
        path.join(rolloverDir, `.activity.lock.claim.${rollKey}.${g}`),
        JSON.stringify({ pid: 99999996 + g, lockId: `dead-gen-${g}`, ts: Date.now() - 4000 }),
        'utf8',
      );
    }
    const rollSink = new BoundedJsonlActivitySink({
      dir: rolloverDir,
      fileName: 'rollover.jsonl',
      maxRotatedFiles: 0,
      maxPerProcessFiles: 4,
    });
    new SessionActivityRecorder(rollSink, 'roll').beginTurn({ sessionKey: 's', turnId: 'tr' }).finishTurn('completed', 1);
    await rollSink.flush();
    assert.equal(fs.existsSync(rollSink.getFilePath()), true, 'sink must roll past 8 dead claim generations');
    assert.equal(fs.readdirSync(rolloverDir).some(f => f.startsWith('.activity.lock')), false);
    await rollSink.close();
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
