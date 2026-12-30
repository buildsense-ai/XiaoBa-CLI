import { afterEach, beforeEach, describe, test } from 'node:test';
import * as assert from 'node:assert';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { createRequire } from 'node:module';
import {
  attachModelErrorDiagnostics,
  attachRetrySummary,
  captureModelErrorDiagnostics,
} from '../src/utils/model-error-observability';

const require = createRequire(import.meta.url);

describe('AgentSession lifecycle', () => {
  let testRoot: string;
  let originalCwd: string;

  beforeEach(() => {
    originalCwd = process.cwd();
    testRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'xiaoba-session-lifecycle-'));
    process.chdir(testRoot);
  });

  afterEach(async () => {
    process.chdir(originalCwd);
    if (testRoot && fs.existsSync(testRoot)) {
      await fs.promises.rm(testRoot, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    }
  });

  test('fork exports cold durable context without initializing or consuming the source', () => {
    const { AgentSession, SessionStore } = loadSessionModules();
    const key = 'user:fork-cold';
    SessionStore.getInstance().saveContext(key, [
      { role: 'user', content: 'approved design' },
      { role: 'assistant', content: 'agreed', __checkpointSummary: true },
    ]);
    const session = new AgentSession(key, buildMockServices({ aiService: {
      chat() { throw new Error('fork must not call model'); },
      chatStream() { throw new Error('fork must not call model'); },
    } }), 'catscompany');
    session.restoreFromStore();
    session.injectContext('temporary runtime hint');
    const snapshot = session.exportForkContext({});
    assert.deepStrictEqual(snapshot.messages.map((m: any) => m.content), ['approved design', 'agreed']);
    assert.equal((session as any).initialized, false);
    assert.equal((session as any).lifecycleManager.hasPendingRestore(), true);
    snapshot.messages[0].content = 'mutated branch';
    assert.equal(session.exportForkContext({}).messages[0].content, 'approved design');
  });

  test('fork exports live context but rejects running and recovering sessions', async () => {
    const { AgentSession, SessionStore } = loadSessionModules();
    const session = new AgentSession('user:fork-live', buildMockServices(), 'catscompany');
    session.setSystemPromptProvider(() => 'system');
    await session.init();
    (session as any).messages.push({ role: 'user', content: 'live message' });
    SessionStore.getInstance().saveContext('user:fork-live', (session as any).messages);
    assert.equal(session.exportForkContext({}).messages[0].content, 'live message');
    (session as any).busy = true;
    assert.throws(() => session.exportForkContext({}), /busy/i);
    (session as any).busy = false;
    (session as any).resumeInFlight = true;
    assert.throws(() => session.exportForkContext({}), /busy/i);
  });

  test('fork refuses missing or corrupt backing context even when it is cached or initialized', async () => {
    const { AgentSession, SessionStore } = loadSessionModules();
    for (const initialized of [false, true]) {
      const key = `fork-validated-${initialized}`;
      SessionStore.getInstance().saveContext(key, [{ role: 'user', content: 'valid' }]);
      const session = new AgentSession(key, buildMockServices(), 'catscompany');
      session.setSystemPromptProvider(() => 'system');
      session.restoreFromStore();
      if (initialized) await session.init();
      const file = path.join(testRoot, 'data', 'sessions', `${key}.jsonl`);
      fs.appendFileSync(file, '{corrupt\n');
      assert.throws(() => session.exportForkContext({}));
      fs.unlinkSync(file);
      assert.throws(() => session.exportForkContext({}), /unavailable/i);
    }
  });

  test('restores persisted history before injected context', async () => {
    const { AgentSession, SessionStore } = loadSessionModules();
    SessionStore.getInstance().saveContext('user:lifecycle-restore', [
      { role: 'system', content: 'stale system should not persist' },
      { role: 'user', content: 'old user message' },
      { role: 'assistant', content: 'old assistant message' },
      { role: 'user', content: 'old injected message', __injected: true },
    ]);

    const session = new AgentSession('user:lifecycle-restore', buildMockServices(), 'feishu');
    session.setSystemPromptProvider(() => 'system prompt');

    assert.equal(session.restoreFromStore(), true);
    session.injectContext('adapter context');
    await session.init();

    const messages = (session as any).messages;
    assert.deepStrictEqual(
      messages.map((message: any) => message.content),
      [
        'system prompt',
        'old user message',
        'old assistant message',
        'adapter context',
      ],
    );
    assert.equal(messages[3].__injected, true);
  });

  test('AgentSession keeps a safe request budget outside the 256K+ 85% policy', () => {
    const { AgentSession } = loadSessionModules();
    const cases = [
      {
        key: 'user:budget-minimax-m27',
        config: {
          model: 'MiniMax-M2.7',
          provider: 'anthropic',
          contextWindowTokens: 204_800,
        },
        expectedLimit: 137_216,
      },
      {
        key: 'user:budget-custom-128k',
        config: {
          model: 'custom-128k',
          provider: 'openai',
          contextWindowTokens: 128_000,
          maxTokens: 32_000,
        },
        expectedLimit: 84_224,
      },
      {
        key: 'user:budget-custom-256k-high-output',
        config: {
          model: 'custom-256k',
          provider: 'openai',
          contextWindowTokens: 256_000,
          maxTokens: 64_000,
        },
        expectedLimit: 172_544,
      },
    ];

    for (const item of cases) {
      const session = new AgentSession(item.key, buildMockServices({
        aiService: {
          getConfig() { return item.config; },
        },
      }), 'feishu');
      assert.equal((session as any).turnController.options.maxPromptTokens, item.expectedLimit);
      assert.equal(
        (session as any).checkpointCompactionCoordinator.compactionTriggerTokens,
        item.expectedLimit,
      );
      assert.ok(item.expectedLimit + (item.config.maxTokens ?? 51_200)
        <= item.config.contextWindowTokens);
    }
  });

  test('reset and clear discard pending restored history before initialization', async () => {
    const { AgentSession, SessionStore } = loadSessionModules();
    SessionStore.getInstance().saveContext('user:lifecycle-reset', [
      { role: 'user', content: 'restored before reset' },
    ]);
    const resetSession = new AgentSession('user:lifecycle-reset', buildMockServices(), 'feishu');
    resetSession.setSystemPromptProvider(() => 'system prompt');
    assert.equal(resetSession.restoreFromStore(), true);
    resetSession.reset();
    await resetSession.init();
    assert.equal(
      (resetSession as any).messages.some((message: any) => message.content === 'restored before reset'),
      false,
    );

    SessionStore.getInstance().saveContext('user:lifecycle-clear', [
      { role: 'user', content: 'restored before clear' },
    ]);
    const clearSession = new AgentSession('user:lifecycle-clear', buildMockServices(), 'feishu');
    clearSession.setSystemPromptProvider(() => 'system prompt');
    assert.equal(clearSession.restoreFromStore(), true);
    clearSession.clear();
    await clearSession.init();
    assert.equal(
      (clearSession as any).messages.some((message: any) => message.content === 'restored before clear'),
      false,
    );
    assert.equal(SessionStore.getInstance().hasSession('user:lifecycle-clear'), false);
  });

  test('current directory is persisted per session and reset clears it to default directory', async () => {
    const { AgentSession, SessionStore } = loadSessionModules();
    const defaultDir = fs.mkdtempSync(path.join(testRoot, 'default-'));
    const nestedDir = path.join(defaultDir, 'nested');
    fs.mkdirSync(nestedDir);
    const services = buildMockServices({
      toolManager: {
        getWorkspaceRoot() { return defaultDir; },
        getToolDefinitions() { return []; },
        executeTool() { throw new Error('not expected'); },
      },
    });

    const session = new AgentSession('user:lifecycle-cwd', services, 'feishu');
    (session as any).updateCurrentDirectory(nestedDir);

    const restored = new AgentSession('user:lifecycle-cwd', services, 'feishu');
    assert.equal((restored as any).currentDirectory, nestedDir);

    restored.reset();
    assert.equal((restored as any).currentDirectory, defaultDir);
    assert.equal(SessionStore.getInstance().loadRuntimeState('user:lifecycle-cwd').currentDirectory, defaultDir);
  });

  test('remote context cursor survives restart without overwriting current directory', async () => {
    const { AgentSession } = loadSessionModules();
    const defaultDir = fs.mkdtempSync(path.join(testRoot, 'cursor-default-'));
    const nestedDir = path.join(defaultDir, 'nested');
    fs.mkdirSync(nestedDir);
    const services = buildMockServices({
      toolManager: {
        getWorkspaceRoot() { return defaultDir; },
        getToolDefinitions() { return []; },
        executeTool() { throw new Error('not expected'); },
      },
    });

    const session = new AgentSession('cc_group:cursor-test', services, 'catscompany');
    (session as any).updateCurrentDirectory(nestedDir);
    session.saveRemoteContextCursor('catscompany.agent_context', 88);

    const restored = new AgentSession('cc_group:cursor-test', services, 'catscompany');
    assert.equal(restored.getRemoteContextCursor('catscompany.agent_context'), 88);
    assert.equal((restored as any).currentDirectory, nestedDir);
  });

  test('current directory inside Electron userData is preserved when explicitly persisted', async () => {
    const { AgentSession, SessionStore } = loadSessionModules();
    const originalUserDataDir = process.env.XIAOBA_USER_DATA_DIR;
    const defaultDir = fs.mkdtempSync(path.join(testRoot, 'workspace-'));
    const userDataDir = fs.mkdtempSync(path.join(testRoot, 'user-data-'));
    const storedDir = path.join(userDataDir, 'nested');
    fs.mkdirSync(storedDir);
    const services = buildMockServices({
      toolManager: {
        getWorkspaceRoot() { return defaultDir; },
        getToolDefinitions() { return []; },
        executeTool() { throw new Error('not expected'); },
      },
    });

    try {
      process.env.XIAOBA_USER_DATA_DIR = userDataDir;
      SessionStore.getInstance().saveRuntimeState('user:lifecycle-user-data-cwd', { currentDirectory: storedDir });

      const session = new AgentSession('user:lifecycle-user-data-cwd', services, 'feishu');

      assert.equal((session as any).currentDirectory, storedDir);
      assert.equal(
        SessionStore.getInstance().loadRuntimeState('user:lifecycle-user-data-cwd').currentDirectory,
        storedDir,
      );
    } finally {
      if (originalUserDataDir === undefined) delete process.env.XIAOBA_USER_DATA_DIR;
      else process.env.XIAOBA_USER_DATA_DIR = originalUserDataDir;
    }
  });

  test('CatsCo group uses the legacy key as its primary session', async () => {
    const { AgentSession, SessionStore, createCatsCoSessionRoute } = loadSessionModules();
    const defaultDir = fs.mkdtempSync(path.join(testRoot, 'default-'));
    const legacyDir = fs.mkdtempSync(path.join(testRoot, 'legacy-'));
    const store = SessionStore.getInstance();
    store.saveContext('cc_group:grp_80', [
      { role: 'user', content: 'legacy group history' },
    ]);
    store.saveRuntimeState('cc_group:grp_80', { currentDirectory: legacyDir });

    const route = createCatsCoSessionRoute({
      source: 'catscompany',
      sessionKey: 'cc_group:grp_80',
      topicType: 'group',
      topicId: 'grp_80',
      rawText: 'hello',
      actorUserId: 'alice',
      agentId: 'usr43',
      identityTrust: 'server_canonical',
      identitySource: 'test',
      legacyRestoreKey: 'cc_group:grp_80',
      legacyCleanupKey: 'cc_group:grp_80',
    });
    assert.equal(route.sessionKey, 'cc_group:grp_80');
    assert.equal(route.legacySessionKey, 'cc_group:grp_80');
    assert.equal(route.legacyRestoreKey, 'cc_group:grp_80');
    assert.equal(route.legacyCleanupKey, 'cc_group:grp_80');

    const session = new AgentSession(route.sessionKey, buildMockServices({
      toolManager: {
        getWorkspaceRoot() { return defaultDir; },
        getToolDefinitions() { return []; },
        executeTool() { throw new Error('not expected'); },
      },
    }), 'catscompany', route);
    session.setSystemPromptProvider(() => 'system prompt');

    assert.equal(session.restoreFromStore(), true);
    assert.equal((session as any).currentDirectory, legacyDir);
    await session.init();
    assert.equal(
      (session as any).messages.some((message: any) => message.content === 'legacy group history'),
      true,
    );

    session.clear();
    assert.equal(store.hasSession('cc_group:grp_80'), false);
  });

  test('CatsCo route writes agent provenance without changing its legacy group key', () => {
    const { AgentSession, createCatsCoSessionRoute } = loadSessionModules();
    const route = createCatsCoSessionRoute({
      source: 'catscompany',
      sessionKey: 'cc_group:grp_80',
      topicType: 'group',
      topicId: 'grp_80',
      rawText: 'hello',
      actorUserId: 'alice',
      agentId: 'usr407',
      agentBodyId: 'body-main',
      identityTrust: 'server_canonical',
      identitySource: 'metadata.catsco_identity',
      legacyRestoreKey: 'cc_group:grp_80',
      legacyCleanupKey: 'cc_group:grp_80',
    });
    const session = new AgentSession(route.sessionKey, buildMockServices(), 'catscompany', route);
    const sessionLogger = (session as any).sessionTurnLogger;
    sessionLogger.logRuntime('INFO', 'identity test');

    const entry = fs.readFileSync(sessionLogger.getLogFilePath(), 'utf8')
      .trim()
      .split('\n')
      .map(line => JSON.parse(line))
      .at(-1);
    assert.equal(route.sessionKey, 'cc_group:grp_80');
    assert.deepEqual(entry.agent_identity, {
      agent_id: 'usr407',
      agent_body_id: 'body-main',
      trust: 'server_canonical',
      source: 'metadata.catsco_identity',
    });
  });

  test('CatsCo group migrates actor-v2 and topic-v2 session files to the legacy key', async () => {
    const { SessionStore } = loadSessionModules();
    const sessionsDir = path.join(testRoot, 'data', 'sessions');
    const stateDir = path.join(testRoot, 'data', 'session-state');
    fs.mkdirSync(sessionsDir, { recursive: true });
    fs.mkdirSync(stateDir, { recursive: true });

    const encodedActorV2File = path.join(sessionsDir, 'session_v2_catscompany_group_grp_80_3Aactor_3Ausr7_agent_usr43.jsonl');
    const plainActorV2File = path.join(sessionsDir, 'session_v2_catscompany_group_grp_80_actor_usr8_agent_usr43.jsonl');
    const topicV2File = path.join(sessionsDir, 'session_v2_catscompany_group_grp_80_agent_usr43.jsonl');
    fs.writeFileSync(topicV2File, `${JSON.stringify({ role: 'user', content: 'topic v2 history' })}\n`, 'utf-8');
    fs.writeFileSync(plainActorV2File, `${JSON.stringify({ role: 'user', content: 'plain actor v2 history' })}\n`, 'utf-8');
    fs.writeFileSync(encodedActorV2File, `${JSON.stringify({ role: 'user', content: 'encoded actor v2 history' })}\n`, 'utf-8');
    fs.writeFileSync(
      path.join(stateDir, 'session_v2_catscompany_group_grp_80_3Aactor_3Ausr7_agent_usr43.json'),
      JSON.stringify({ currentDirectory: 'D:\\actor-v2' }),
      'utf-8',
    );

    const store = SessionStore.getInstance();
    assert.equal(store.hasSession('cc_group:grp_80'), true);
    assert.deepEqual(
      store.loadContext('cc_group:grp_80').map((message: any) => message.content),
      ['encoded actor v2 history'],
    );
    assert.equal(
      fs.existsSync(path.join(sessionsDir, 'cc_group_grp_80.jsonl')),
      true,
    );
    assert.deepEqual(store.loadRuntimeState('cc_group:grp_80').currentDirectory, 'D:\\actor-v2');
  });

  test('CatsCo group migrates topic-v2 files when no actor-v2 file exists', async () => {
    const { SessionStore } = loadSessionModules();
    const sessionsDir = path.join(testRoot, 'data', 'sessions');
    const stateDir = path.join(testRoot, 'data', 'session-state');
    fs.mkdirSync(sessionsDir, { recursive: true });
    fs.mkdirSync(stateDir, { recursive: true });

    fs.writeFileSync(
      path.join(sessionsDir, 'session_v2_catscompany_group_grp_80_agent_usr43.jsonl'),
      `${JSON.stringify({ role: 'user', content: 'topic v2 history' })}\n`,
      'utf-8',
    );
    fs.writeFileSync(
      path.join(stateDir, 'session_v2_catscompany_group_grp_80_agent_usr43.json'),
      JSON.stringify({ currentDirectory: 'D:\\topic-v2' }),
      'utf-8',
    );

    const store = SessionStore.getInstance();
    assert.equal(store.hasSession('cc_group:grp_80'), true);
    assert.deepEqual(
      store.loadContext('cc_group:grp_80').map((message: any) => message.content),
      ['topic v2 history'],
    );
    assert.deepEqual(store.loadRuntimeState('cc_group:grp_80').currentDirectory, 'D:\\topic-v2');
  });

  test('CatsCo group migrates plain actor-v2 files before topic-v2 files', async () => {
    const { SessionStore } = loadSessionModules();
    const sessionsDir = path.join(testRoot, 'data', 'sessions');
    fs.mkdirSync(sessionsDir, { recursive: true });

    fs.writeFileSync(
      path.join(sessionsDir, 'session_v2_catscompany_group_grp_80_agent_usr43.jsonl'),
      `${JSON.stringify({ role: 'user', content: 'topic v2 history' })}\n`,
      'utf-8',
    );
    fs.writeFileSync(
      path.join(sessionsDir, 'session_v2_catscompany_group_grp_80_actor_usr7_agent_usr43.jsonl'),
      `${JSON.stringify({ role: 'user', content: 'plain actor v2 history' })}\n`,
      'utf-8',
    );

    const store = SessionStore.getInstance();
    assert.equal(store.hasSession('cc_group:grp_80'), true);
    assert.deepEqual(
      store.loadContext('cc_group:grp_80').map((message: any) => message.content),
      ['plain actor v2 history'],
    );
  });

  test('reset and clear discard pending runtime feedback', async () => {
    const { AgentSession } = loadSessionModules();
    const resetSession = new AgentSession('user:lifecycle-feedback-reset', buildMockServices(), 'feishu');

    assert.equal(resetSession.injectRuntimeFeedback('test.source', 'reset me'), true);
    assert.equal((resetSession as any).runtimeFeedbackInbox.getPendingCount(), 1);
    resetSession.reset();
    assert.equal((resetSession as any).runtimeFeedbackInbox.getPendingCount(), 0);

    const clearSession = new AgentSession('user:lifecycle-feedback-clear', buildMockServices(), 'feishu');
    assert.equal(clearSession.injectRuntimeFeedback('test.source', 'clear me'), true);
    assert.equal((clearSession as any).runtimeFeedbackInbox.getPendingCount(), 1);
    clearSession.clear();
    assert.equal((clearSession as any).runtimeFeedbackInbox.getPendingCount(), 0);
  });

  test('cleanup persists durable context only and keeps clear from overwriting old file', async () => {
    const { AgentSession, SessionStore } = loadSessionModules();
    const session = new AgentSession('user:lifecycle-cleanup', buildMockServices(), 'feishu');
    session.setSystemPromptProvider(() => 'system prompt');
    await session.init();
    (session as any).messages.push(
      { role: 'user', content: 'durable user' },
      { role: 'assistant', content: 'durable assistant' },
      { role: 'user', content: 'injected context', __injected: true },
    );

    await session.cleanup();
    const restored = SessionStore.getInstance().loadContext('user:lifecycle-cleanup');
    assert.deepStrictEqual(
      restored.map(message => message.content),
      ['durable user', 'durable assistant'],
    );

    const resetSession = new AgentSession('user:lifecycle-cleanup', buildMockServices(), 'feishu');
    resetSession.restoreFromStore();
    resetSession.reset();
    await resetSession.cleanup();

    const restoredAfterReset = SessionStore.getInstance().loadContext('user:lifecycle-cleanup');
    assert.deepStrictEqual(
      restoredAfterReset.map(message => message.content),
      ['durable user', 'durable assistant'],
    );
  });

  test('session persistence strips provider replay hidden thinking from restored history', async () => {
    const { SessionStore } = loadSessionModules();
    SessionStore.getInstance().saveContext('user:lifecycle-provider-replay', [
      { role: 'user', content: '需要读文件' },
      {
        role: 'assistant',
        content: null,
        tool_calls: [{
          id: 'toolu_1',
          type: 'function',
          function: { name: 'read_file', arguments: '{"path":"notes.md"}' },
        }],
        providerContent: [
          { type: 'thinking', thinking: 'hidden chain text', signature: 'sig_secret' },
          { type: 'tool_use', id: 'toolu_1', name: 'read_file', input: { path: 'notes.md' } },
        ],
        providerState: {
          schema: 'xiaoba.provider_state.v1',
          apiType: 'anthropic-messages',
          model: 'secret-model-scope',
          endpointFingerprint: 'abcdef1234567890',
        },
      },
      { role: 'tool', content: 'private tool result', tool_call_id: 'toolu_1', name: 'read_file' },
      { role: 'assistant', content: '读完了' },
    ]);

    const restored = SessionStore.getInstance().loadContext('user:lifecycle-provider-replay');
    const raw = fs.readFileSync(
      path.join(testRoot, 'data', 'sessions', 'user_lifecycle-provider-replay.jsonl'),
      'utf-8',
    );

    assert.deepStrictEqual(
      restored.map((message: any) => message.content),
      ['需要读文件', null, '[历史工具结果已省略；read_file 已完成。]', '读完了'],
    );
    assert.equal(restored.some((message: any) => Array.isArray(message.providerContent)), false);
    assert.equal(restored.some((message: any) => message.providerState), false);
    assert.equal(restored.some((message: any) => message.role === 'tool'), true);
    assert.equal(restored.some((message: any) => message.tool_calls?.length), true);
    assert.equal(
      restored.some((message: any) => message.role === 'tool' && message.tool_call_id === 'toolu_1'),
      true,
    );
    assert.equal(restored.some((message: any) => String(message.content || '').includes('provider replay 隐藏内容')), false);
    assert.equal(restored.some((message: any) => String(message.content || '').includes('private tool result')), false);
    assert.doesNotMatch(raw, /hidden chain text/);
    assert.doesNotMatch(raw, /sig_secret/);
    assert.doesNotMatch(raw, /secret-model-scope|providerState/);
    assert.doesNotMatch(raw, /provider replay 隐藏内容/);
    assert.doesNotMatch(raw, /private tool result/);
  });

  test('session persistence treats OpenAI reasoning replay as hidden provider state', async () => {
    const { SessionStore } = loadSessionModules();
    SessionStore.getInstance().saveContext('user:lifecycle-openai-provider-replay', [
      { role: 'user', content: '需要查资料' },
      {
        role: 'assistant',
        content: null,
        tool_calls: [{
          id: 'call_openai_1',
          type: 'function',
          function: { name: 'read_file', arguments: '{"path":"notes.md"}' },
        }],
        providerContent: [
          { type: 'openai_reasoning', reasoning_content: 'hidden OpenAI reasoning' },
          { type: 'tool_use', id: 'call_openai_1', name: 'read_file', input: { path: 'notes.md' } },
        ],
      },
      { role: 'tool', content: 'private openai tool result', tool_call_id: 'call_openai_1', name: 'read_file' },
    ]);

    const restored = SessionStore.getInstance().loadContext('user:lifecycle-openai-provider-replay');
    const raw = fs.readFileSync(
      path.join(testRoot, 'data', 'sessions', 'user_lifecycle-openai-provider-replay.jsonl'),
      'utf-8',
    );

    assert.deepStrictEqual(
      restored.map((message: any) => message.content),
      ['需要查资料', null, '[历史工具结果已省略；read_file 已完成。]'],
    );
    assert.equal(restored.some((message: any) => Array.isArray(message.providerContent)), false);
    assert.doesNotMatch(raw, /hidden OpenAI reasoning/);
    assert.doesNotMatch(raw, /private openai tool result/);
  });

  test('loading legacy sessions migrates provider replay hidden thinking off disk', async () => {
    const { SessionStore } = loadSessionModules();
    const sessionFile = path.join(testRoot, 'data', 'sessions', 'user_lifecycle-legacy-provider-replay.jsonl');
    fs.mkdirSync(path.dirname(sessionFile), { recursive: true });
    fs.writeFileSync(sessionFile, [
      JSON.stringify({ role: 'user', content: '旧历史' }),
      JSON.stringify({
        role: 'assistant',
        content: null,
        tool_calls: [{
          id: 'toolu_legacy',
          type: 'function',
          function: { name: 'read_file', arguments: '{"path":"legacy.md"}' },
        }],
        providerContent: [
          { type: 'thinking', thinking: 'legacy hidden chain', signature: 'legacy_sig' },
          { type: 'tool_use', id: 'toolu_legacy', name: 'read_file', input: { path: 'legacy.md' } },
        ],
      }),
      JSON.stringify({ role: 'tool', content: 'legacy tool result', tool_call_id: 'toolu_legacy', name: 'read_file' }),
    ].join('\n') + '\n', 'utf-8');

    const restored = SessionStore.getInstance().loadContext('user:lifecycle-legacy-provider-replay');
    const migratedRaw = fs.readFileSync(sessionFile, 'utf-8');

    assert.deepStrictEqual(
      restored.map((message: any) => message.content),
      ['旧历史', null, '[历史工具结果已省略；read_file 已完成。]'],
    );
    assert.equal(restored.some((message: any) => Array.isArray(message.providerContent)), false);
    assert.equal(restored.some((message: any) => message.role === 'tool'), true);
    assert.equal(restored.some((message: any) => message.tool_calls?.length), true);
    assert.equal(
      restored.some((message: any) => message.role === 'tool' && message.tool_call_id === 'toolu_legacy'),
      true,
    );
    assert.doesNotMatch(migratedRaw, /legacy tool result/);
    assert.doesNotMatch(migratedRaw, /legacy hidden chain/);
    assert.doesNotMatch(migratedRaw, /legacy_sig/);
    assert.doesNotMatch(migratedRaw, /provider replay 隐藏内容/);
  });

  test('loading already-migrated provider replay placeholders strips them from assistant text', async () => {
    const { SessionStore } = loadSessionModules();
    const sessionFile = path.join(testRoot, 'data', 'sessions', 'user_lifecycle-placeholder-leak.jsonl');
    fs.mkdirSync(path.dirname(sessionFile), { recursive: true });
    fs.writeFileSync(sessionFile, [
      JSON.stringify({ role: 'user', content: '旧会话继续' }),
      JSON.stringify({
        role: 'assistant',
        content: '[历史工具调用已完成；provider replay 隐藏内容未写入本地会话。 工具调用: write_file。]\n[历史工具结果摘要]\n[工具 write_file] 写入了 report.md',
      }),
      JSON.stringify({
        role: 'assistant',
        content: '保留这句公开回复\n[历史工具调用已完成；provider replay 隐藏内容未写入本地会话。 工具调用: read_file。]\n继续保留这句',
      }),
    ].join('\n') + '\n', 'utf-8');

    const restored = SessionStore.getInstance().loadContext('user:lifecycle-placeholder-leak');
    const migratedRaw = fs.readFileSync(sessionFile, 'utf-8');

    assert.deepStrictEqual(
      restored.map((message: any) => message.content),
      ['旧会话继续', '保留这句公开回复\n继续保留这句'],
    );
    assert.doesNotMatch(migratedRaw, /历史工具调用已完成/);
    assert.doesNotMatch(migratedRaw, /历史工具结果摘要/);
    assert.doesNotMatch(migratedRaw, /写入了 report\.md/);
  });

  test('loading legacy sessions strips internal runtime error placeholders from assistant text', async () => {
    const { SessionStore } = loadSessionModules();
    const sessionFile = path.join(testRoot, 'data', 'sessions', 'user_lifecycle-runtime-error-leak.jsonl');
    fs.mkdirSync(path.dirname(sessionFile), { recursive: true });
    fs.writeFileSync(sessionFile, [
      JSON.stringify({ role: 'user', content: '继续处理' }),
      JSON.stringify({
        role: 'assistant',
        content: '[处理失败: API错误 (500): 500 {"type":"error","error":{"message":"anthropic: MaxRetriesExceededError: HTTPSConnectionPool(host=\'api.anthropic.com\')"}}]',
      }),
      JSON.stringify({ role: 'assistant', content: '[处理失败: unknown provider failure]' }),
      JSON.stringify({
        role: 'assistant',
        content: '[处理中断: 模型中转请求超时。错误摘要: request timed out]',
      }),
      JSON.stringify({
        role: 'assistant',
        content: '保留公开说明\n继续保留说明',
      }),
    ].join('\n') + '\n', 'utf-8');

    const restored = SessionStore.getInstance().loadContext('user:lifecycle-runtime-error-leak');
    const migratedRaw = fs.readFileSync(sessionFile, 'utf-8');

    assert.deepStrictEqual(
      restored.map((message: any) => message.content),
      ['继续处理', '保留公开说明\n继续保留说明'],
    );
    assert.doesNotMatch(migratedRaw, /处理失败/);
    assert.doesNotMatch(migratedRaw, /处理中断/);
    assert.doesNotMatch(migratedRaw, /api\.anthropic\.com/);
    assert.doesNotMatch(migratedRaw, /MaxRetriesExceededError/);
  });

  test('loading sessions preserves ordinary assistant text that only resembles an error note', async () => {
    const { SessionStore } = loadSessionModules();
    const sessionFile = path.join(testRoot, 'data', 'sessions', 'user_lifecycle-error-looking-text.jsonl');
    fs.mkdirSync(path.dirname(sessionFile), { recursive: true });
    fs.writeFileSync(sessionFile, [
      JSON.stringify({ role: 'user', content: '解释这段日志格式' }),
      JSON.stringify({
        role: 'assistant',
        content: '这是一段普通说明：\n[处理失败: 这是用户文档里的示例文本]\n它不应该被删除。',
      }),
      JSON.stringify({
        role: 'assistant',
        content: '这也是普通说明：\n[处理失败: API错误 (500): 用户文档里的示例文本]\n[历史工具结果摘要]\n这里是文档摘录。',
      }),
      JSON.stringify({
        role: 'assistant',
        content: '[历史工具结果摘要]\n这是用户文档标题，不是 provider replay。',
      }),
      JSON.stringify({
        role: 'assistant',
        content: '错误排查说明：\n[处理失败: API错误 (500): anthropic: MaxRetriesExceededError 是用户粘贴的日志示例]\n保留分析。',
      }),
      JSON.stringify({ role: 'user', content: '[处理失败: API错误 (500): 用户自己发来的文本也要保留]' }),
    ].join('\n') + '\n', 'utf-8');

    const restored = SessionStore.getInstance().loadContext('user:lifecycle-error-looking-text');

    assert.deepStrictEqual(
      restored.map((message: any) => message.content),
      [
        '解释这段日志格式',
        '这是一段普通说明：\n[处理失败: 这是用户文档里的示例文本]\n它不应该被删除。',
        '这也是普通说明：\n[处理失败: API错误 (500): 用户文档里的示例文本]\n[历史工具结果摘要]\n这里是文档摘录。',
        '[历史工具结果摘要]\n这是用户文档标题，不是 provider replay。',
        '错误排查说明：\n[处理失败: API错误 (500): anthropic: MaxRetriesExceededError 是用户粘贴的日志示例]\n保留分析。',
        '[处理失败: API错误 (500): 用户自己发来的文本也要保留]',
      ],
    );
  });

  test('handleMessage persists each completed turn before cleanup', async () => {
    const { AgentSession, SessionStore } = loadSessionModules();
    const session = new AgentSession('catscompany:lifecycle-autosave', buildMockServices(), 'catscompany');
    session.setSystemPromptProvider(() => 'system prompt');

    const result = await session.handleMessage('autosave user');

    assert.equal(result.text, 'ok');
    const restored = SessionStore.getInstance().loadContext('catscompany:lifecycle-autosave');
    assert.deepStrictEqual(
      restored.map(message => message.content),
      ['autosave user', 'ok'],
    );
  });

  test('stop after a persisted mid-turn checkpoint cannot overwrite it with pre-turn memory', async () => {
    const { AgentSession, SessionStore } = loadSessionModules();
    const key = 'user:lifecycle-stop-checkpoint';
    let session: any;
    session = new AgentSession(key, buildMockServices({ aiService: {
      async chatStream() {
        session.requestInterrupt();
        throw Object.assign(new Error('cancelled'), { name: 'AbortError' });
      },
    } }), 'cli');
    session.setSystemPromptProvider(() => 'system prompt');
    session.checkpointCompactionCoordinator.compactIfNeeded = async (messages: any[], options: any) => ({
      compacted: options.phase === 'mid_turn',
      messages: options.phase === 'mid_turn'
        ? [{ role: 'user', content: 'VERIFIED_CHECKPOINT: files 1 through 80 complete; audit.md still required.', __checkpointSummary: true }]
        : messages,
    });
    const result = await session.handleMessage('Read all 160 files and create audit.md.');
    assert.equal(result.taskOutcome, 'cancelled');
    const saved = SessionStore.getInstance().loadContext(key);
    assert.ok(saved.some(message => message.__checkpointSummary && String(message.content).includes('VERIFIED_CHECKPOINT')));
    const fresh = new AgentSession(key, buildMockServices(), 'cli');
    fresh.setSystemPromptProvider(() => 'system prompt');
    assert.equal(fresh.restoreFromStore(), true);
    await fresh.init();
    assert.ok((fresh as any).messages.some((message: any) => message.__checkpointSummary));
  });

  test('reset during checkpoint generation rejects a late summary instead of restoring cleared history', async () => {
    const { AgentSession, SessionStore } = loadSessionModules();
    const key = 'user:lifecycle-late-checkpoint';
    const session: any = new AgentSession(key, buildMockServices(), 'cli');
    session.setSystemPromptProvider(() => 'system prompt');
    session.checkpointCompactionCoordinator.compactIfNeeded = async (messages: any[], options: any) => {
      if (options.phase !== 'mid_turn') return { compacted: false, messages };
      session.reset();
      return { compacted: true, messages: [{ role: 'user', content: 'LATE_CHECKPOINT', __checkpointSummary: true }] };
    };
    await session.handleMessage('Start an old task.');
    assert.equal(SessionStore.getInstance().loadContext(key).some(message => String(message.content).includes('LATE_CHECKPOINT')), false);
    assert.equal(session.messages.some((message: any) => String(message.content).includes('LATE_CHECKPOINT')), false);
  });

  for (const action of ['continue', 'stop', 'reset', 'clear', 'timeout'] as const) {
    for (const boundary of ['summary_pending', 'checkpoint_persisted'] as const) {
      test(`real checkpoint lifecycle: ${action} at ${boundary}`, { timeout: 15000 }, async () => {
        const { AgentSession, SessionStore } = loadSessionModules();
        const key = `user:real-checkpoint-${action}-${boundary}`;
        let enter!: () => void;
        let release!: () => void;
        const entered = new Promise<void>(resolve => { enter = resolve; });
        const gate = new Promise<void>(resolve => { release = resolve; });
        let mainCalls = 0;
        let summaries = 0;
        let toolExecutions = 0;
        const requests: any[][] = [];
        const services = buildMockServices({
          aiService: {
            getConfig() { return { contextWindowTokens: 32000, maxTokens: 1024 }; },
            async chatStream(messages: any[], _tools: any, callbacks: any, options: any) {
              if (options?.retryProfile === 'checkpoint_summary') {
                summaries++;
                if (boundary === 'summary_pending') { enter(); await gate; }
                if (action === 'timeout' && boundary === 'summary_pending') {
                  throw Object.assign(new Error('request timed out'), { code: 'ETIMEDOUT', status: 504 });
                }
                callbacks?.onText?.('VERIFIED_CHECKPOINT: the effect already ran once; report its result without repeating it.');
                return { content: 'VERIFIED_CHECKPOINT: effect completed once.', toolCalls: [] };
              }
              requests.push(messages.map(message => ({ ...message })));
              if (++mainCalls === 1) return { content: '', toolCalls: [{
                id: 'effect-once', type: 'function', function: { name: 'inspect_once', arguments: '{}' },
              }] };
              if (boundary === 'checkpoint_persisted') { enter(); await gate; }
              if (action === 'timeout') throw Object.assign(new Error('request timed out'), { code: 'ETIMEDOUT', status: 504 });
              // Even an uncooperative provider returning a late tool call must not execute after cancellation.
              if (action !== 'continue') return { content: '', toolCalls: [{
                id: 'late-effect', type: 'function', function: { name: 'inspect_once', arguments: '{}' },
              }] };
              return { content: 'Verified effect complete.', toolCalls: [] };
            },
          },
          toolManager: {
            getToolDefinitions() { return [{ name: 'inspect_once', description: 'Inspect once', parameters: { type: 'object', properties: {} } }]; },
            async executeTool(call: any) {
              toolExecutions++;
              return { role: 'tool', tool_call_id: call.id, name: 'inspect_once', ok: true, content: 'Verified evidence. '.repeat(20000) };
            },
          },
        });
        const session: any = new AgentSession(key, services, 'cli');
        session.setSystemPromptProvider(() => 'Follow the task and do not repeat completed effects.');
        const pending = session.handleMessage('Inspect once, then report the verified result.');
        try {
          await Promise.race([entered, pending.then(() => { throw new Error('turn ended before checkpoint barrier'); })]);
          if (boundary === 'checkpoint_persisted') {
            assert.ok(SessionStore.getInstance().loadContext(key).some((message: any) => message.__checkpointSummary));
          }
          if (action === 'stop') session.requestInterrupt();
          if (action === 'reset') session.reset();
          if (action === 'clear') session.clear();
        } finally { release(); }
        const result = await pending;
        assert.equal(summaries, 1);
        assert.equal(toolExecutions, 1);
        assert.equal(result.taskOutcome, action === 'continue' ? 'completed' : action === 'timeout' ? 'failed' : 'cancelled');
        await session.cleanup();
        const saved = SessionStore.getInstance().loadContext(key);
        const hasCheckpoint = saved.some((message: any) => message.__checkpointSummary);
        if (action === 'clear') assert.equal(saved.length, 0);
        if (boundary === 'summary_pending' && action !== 'continue') assert.equal(hasCheckpoint, false);
        if (boundary === 'checkpoint_persisted' && action !== 'clear' || action === 'continue') assert.equal(hasCheckpoint, true);
        if (action === 'reset' || action === 'clear') assert.equal(session.messages.length, 0);
        if (action === 'continue') {
          assert.equal(mainCalls, 2);
          const rootEpisode = requests[0].find(message => message.role === 'user' && message.__episodeId)?.__episodeId;
          assert.ok(rootEpisode);
          assert.ok(requests[1].some(message => message.__checkpointSummary && message.__episodeId === rootEpisode));
          const fresh: any = new AgentSession(key, buildMockServices(), 'cli');
          fresh.setSystemPromptProvider(() => 'system prompt');
          assert.equal(fresh.restoreFromStore(), true);
          await fresh.init();
          assert.ok(fresh.messages.some((message: any) => message.__checkpointSummary));
        }
      });
    }
  }

  for (const boundary of ['between_tools', 'rate_limit_backoff', 'tool_abort'] as const) {
    test(`stop preserves completed tool evidence at ${boundary}`, { timeout: 10000 }, async () => {
      const { AgentSession, SessionStore } = loadSessionModules();
      const key = `user:completed-effect-${boundary}`;
      let session: any;
      let firstCalls = 0;
      let secondCalls = 0;
      let cancelTimer: ReturnType<typeof setTimeout> | undefined;
      session = new AgentSession(key, buildMockServices({
        aiService: { async chatStream() { return { content: '', toolCalls: ['first', 'second'].map(name => ({
          id: name, type: 'function', function: { name, arguments: '{}' },
        })) }; } },
        toolManager: {
          getToolDefinitions() { return ['first', 'second'].map(name => ({ name, description: name, parameters: { type: 'object', properties: {} } })); },
          async executeTool(call: any) {
            if (call.id === 'first') {
              firstCalls++;
              if (boundary === 'between_tools') session.requestInterrupt();
              return { role: 'tool', tool_call_id: call.id, name: 'first', content: 'FIRST_SIDE_EFFECT_COMPLETED', ok: true };
            }
            secondCalls++;
            if (boundary === 'tool_abort') {
              session.requestInterrupt();
              throw Object.assign(new Error('cancelled'), { name: 'AbortError' });
            }
            cancelTimer = setTimeout(() => session.requestInterrupt(), 50);
            return { role: 'tool', tool_call_id: call.id, name: 'second', content: 'rate limited', ok: false, errorCode: 'HTTP_429' };
          },
        },
      }), 'cli');
      session.setSystemPromptProvider(() => 'Follow the task.');
      try {
        const result = await session.handleMessage('Run first, then second.');
        assert.equal(result.taskOutcome, 'cancelled');
        assert.equal(firstCalls, 1);
        assert.equal(secondCalls, boundary === 'between_tools' ? 0 : 1);
        await session.cleanup();
        const saved = SessionStore.getInstance().loadContext(key);
        assert.ok(saved.some((message: any) => message.role === 'tool' && message.tool_call_id === 'first' && message.content.includes('FIRST_SIDE_EFFECT_COMPLETED')));
        const fresh: any = new AgentSession(key, buildMockServices(), 'cli');
        fresh.setSystemPromptProvider(() => 'Follow the task.');
        assert.equal(fresh.restoreFromStore(), true);
        await fresh.init();
        assert.ok(JSON.stringify(fresh.messages).includes('FIRST_SIDE_EFFECT_COMPLETED'));
      } finally { clearTimeout(cancelTimer); }
    });
  }

  test('handleMessage surfaces restored-history compaction as thinking status', async () => {
    const {
      AgentSession,
      SessionStore,
      CONTEXT_COMPACTION_START_MESSAGE,
      CONTEXT_COMPACTION_COMPLETE_MESSAGE,
    } = loadSessionModules();
    SessionStore.getInstance().saveContext('catscompany:lifecycle-compact-status', [
      { role: 'user', content: 'old user message' },
      { role: 'assistant', content: 'old assistant message' },
    ]);

    const session = new AgentSession('catscompany:lifecycle-compact-status', buildMockServices(), 'catscompany');
    session.setSystemPromptProvider(() => 'system prompt');
    assert.equal(session.restoreFromStore(), true);

    const compactReasons: string[] = [];
    (session as any).checkpointCompactionCoordinator.compactIfNeeded = async (messages: any[], options: any) => {
      compactReasons.push(options.phase || '');
      if (options.phase === 'restore') {
        await options.onStatus?.({
          status: 'start',
          sessionKey: 'catscompany:lifecycle-compact-status',
          phase: options.phase,
          usedTokens: 900,
          maxTokens: 1000,
          usagePercent: 90,
        });
        await options.onStatus?.({
          status: 'complete',
          sessionKey: 'catscompany:lifecycle-compact-status',
          phase: options.phase,
          usedTokens: 900,
          maxTokens: 1000,
          usagePercent: 90,
          messageCount: messages.length,
        });
      }
      return {
        compacted: options.phase === 'restore',
        messages,
      };
    };

    const thinking: string[] = [];
    await session.handleMessage('new user message', {
      callbacks: {
        onThinking: text => {
          thinking.push(text);
        },
      },
    });

    assert.deepStrictEqual(compactReasons, ['pre_turn', 'restore', 'mid_turn']);
    // One start notice from the compaction event and one completion notice
    // after the checkpoint is persisted: no "generated" intermediate line.
    assert.deepStrictEqual(thinking, [
      CONTEXT_COMPACTION_START_MESSAGE,
      CONTEXT_COMPACTION_COMPLETE_MESSAGE,
    ]);
  });

  test('compaction error status renders the unified Chinese error copy', () => {
    const {
      AgentSession,
      CONTEXT_COMPACTION_ERROR_MESSAGE,
    } = loadSessionModules();
    const session = new AgentSession('catscompany:lifecycle-compact-error-status', buildMockServices(), 'catscompany');

    assert.equal(
      (session as any).formatContextCompactionStatus({ status: 'error' }),
      CONTEXT_COMPACTION_ERROR_MESSAGE,
    );
    assert.equal(
      (session as any).formatContextCompactionStatus({ status: 'skipped' }),
      '',
    );
  });

  test('handleMessage strips internal error artifacts before context compaction sees them', async () => {
    const { AgentSession } = loadSessionModules();
    const session = new AgentSession('catscompany:lifecycle-precompact-sanitize', buildMockServices(), 'catscompany');
    session.setSystemPromptProvider(() => 'system prompt');
    (session as any).messages.push(
      { role: 'user', content: '旧问题' },
      { role: 'assistant', content: '[处理失败: API错误 (500): 500 {"type":"error"}]' },
      { role: 'assistant', content: '普通回复保留' },
    );

    let preCompactMessages: any[] = [];
    (session as any).checkpointCompactionCoordinator.compactIfNeeded = async (messages: any[], options: any) => {
      if (options.phase === 'pre_turn') {
        preCompactMessages = messages.map(message => ({ ...message }));
      }
      return { compacted: false, messages };
    };

    await session.handleMessage('继续');

    assert.equal(preCompactMessages.some(message =>
      typeof message.content === 'string' && message.content.includes('处理失败')
    ), false);
    assert.equal(preCompactMessages.some(message => message.content === '普通回复保留'), true);
  });

  test('handleMessage preserves completed tool context when model relay times out', async () => {
    const { AgentSession, SessionStore } = loadSessionModules();
    let aiCalls = 0;
    const toolCall = {
      id: 'call_read',
      type: 'function',
      function: {
        name: 'read_file',
        arguments: JSON.stringify({ file_path: 'notes.txt' }),
      },
    };
    const session = new AgentSession('catscompany:lifecycle-timeout-recovery', buildMockServices({
      aiService: {
        async chatStream() {
          aiCalls++;
          if (aiCalls === 1) {
            return {
              content: null,
              toolCalls: [toolCall],
              usage: { promptTokens: 10, completionTokens: 2, totalTokens: 12 },
            };
          }
          throw new Error('API错误 (504): 504 {"type":"error","error":{"type":"request_timed_out","message":"request timed out (default is 30 seconds)"}}');
        },
      },
      toolManager: {
        getToolDefinitions() {
          return [{
            name: 'read_file',
            description: 'read file',
            parameters: {
              type: 'object',
              properties: {
                file_path: { type: 'string' },
              },
              required: ['file_path'],
            },
          }];
        },
        async executeTool() {
          return {
            tool_call_id: 'call_read',
            role: 'tool',
            name: 'read_file',
            content: 'notes content',
            ok: true,
          };
        },
      },
    }), 'catscompany');
    session.setSystemPromptProvider(() => 'system prompt');

    const result = await session.handleMessage('read notes then continue');

    assert.equal(result.text, '模型服务暂时不稳定，本次处理未能完成，请稍后继续。');
    assert.equal(aiCalls, 2);

    const retainedMessages = (session as any).messages as any[];
    assert.equal(retainedMessages.some(message => message.content === 'notes content'), true);
    assert.equal(retainedMessages.some(message =>
      message.role === 'assistant'
      && message.tool_calls?.[0]?.id === 'call_read'
    ), true);
    assert.equal(retainedMessages.some(message =>
      message.role === 'tool'
      && message.tool_call_id === 'call_read'
      && message.content === 'notes content'
    ), true);
    assert.equal(retainedMessages.some(message =>
      typeof message.content === 'string'
      && message.content.includes('模型中转请求超时')
    ), false);

    const restored = SessionStore.getInstance().loadContext('catscompany:lifecycle-timeout-recovery');
    assert.equal(restored.some(message => message.content === 'notes content'), true);
    assert.equal(restored.some(message =>
      typeof message.content === 'string'
      && message.content.includes('避免重复已经完成的工具步骤')
    ), false);
  });

  test('handleMessage surfaces relay budget exhaustion without leaking raw provider errors', async () => {
    const { AgentSession } = loadSessionModules();
    const session = new AgentSession('catscompany:lifecycle-model-budget', buildMockServices({
      aiService: {
        getConfig() {
          return { model: 'MiniMax-M3' };
        },
        async chatStream() {
          throw new Error('API错误 (402): {"type":"error","error":{"message":"model budget exceeded"}}');
        },
      },
    }), 'catscompany');
    session.setSystemPromptProvider(() => 'system prompt');

    const result = await session.handleMessage('continue');

    assert.equal(result.text, '模型服务暂时不稳定，本次处理未能完成，请稍后继续。');
    assert.doesNotMatch(result.text, /model budget exceeded|API错误/i);
  });

  test('handleMessage surfaces account budget exhaustion when model config is unavailable', async () => {
    const { AgentSession } = loadSessionModules();
    const session = new AgentSession('catscompany:lifecycle-account-budget', buildMockServices({
      aiService: {
        async chatStream() {
          throw new Error('Request failed: Payment Required: monthly budget exceeded');
        },
      },
    }), 'catscompany');
    session.setSystemPromptProvider(() => 'system prompt');

    const result = await session.handleMessage('continue');

    assert.equal(result.text, '模型服务暂时不稳定，本次处理未能完成，请稍后继续。');
  });

  test('handleMessage surfaces content inspection rejection as a content review notice', async () => {
    const { AgentSession } = loadSessionModules();
    const session = new AgentSession('catscompany:lifecycle-content-review', buildMockServices({
      aiService: {
        async chatStream() {
          throw new Error(
            'API错误 (400): {"error":{"code":"server_error","message":"Input text data may contain inappropriate content."}}',
          );
        },
      },
    }), 'catscompany');
    session.setSystemPromptProvider(() => 'system prompt');

    const result = await session.handleMessage('continue');

    assert.equal(result.text, '当前内容未通过模型服务的内容安全审核，请调整内容后重试。');
    assert.doesNotMatch(result.text, /模型服务暂时不稳定/);
  });

  test('handleMessage does not treat unrelated 402 text as relay budget exhaustion', async () => {
    const { AgentSession } = loadSessionModules();
    const session = new AgentSession('catscompany:lifecycle-nonbudget-402', buildMockServices({
      aiService: {
        async chatStream() {
          throw new Error('API错误 (400): request body mentions 402 tokens but schema is invalid');
        },
      },
    }), 'catscompany');
    session.setSystemPromptProvider(() => 'system prompt');

    const result = await session.handleMessage('continue');

    assert.equal(result.text, '模型服务暂时不稳定，本次处理未能完成，请稍后继续。');
  });

  test('handleMessage surfaces transient provider failures without leaking raw upstream payload', async () => {
    const { AgentSession } = loadSessionModules();
    const session = new AgentSession('catscompany:lifecycle-transient-provider', buildMockServices({
      aiService: {
        getConfig() {
          return { model: 'MiniMax-M3' };
        },
        async chatStream() {
          throw new Error('API错误 (500): 500 {"type":"error","error":{"type":"api_error","message":"unknown error, 520 (1000)"},"request_id":"req_123"}');
        },
      },
    }), 'catscompany');
    session.setSystemPromptProvider(() => 'system prompt');

    const result = await session.handleMessage('continue');

    assert.equal(result.text, '模型服务暂时不稳定，本次处理未能完成，请稍后继续。');
    assert.doesNotMatch(result.text, /unknown error|request_id|API错误|520/);
  });
  test('handleMessage explains temporary image processing failures and relay route denials', async () => {
    const { AgentSession } = loadSessionModules();
    const cases = [
      {
        id: 'image-download-failure',
        message: 'API错误 (400): <400> InternalError.Algo: An error occurred in model serving, error message is: [Temporary multimodal download failure]',
        expected: /模型暂时未能处理图片。请稍后重试/,
      },
      {
        id: 'relay-route-denial',
        message: 'API错误 (403): model routing unavailable',
        expected: /请联系管理员核对模型权限/,
      },
      {
        id: 'vision-unsupported',
        message: 'API错误 (400): This model does not support image inputs.',
        expected: /当前模型不支持图片识别/,
      },
    ];

    for (const { id, message, expected } of cases) {
      const session = new AgentSession(`catscompany:lifecycle-${id}`, buildMockServices({
        aiService: { async chatStream() { throw new Error(message); } },
      }), 'catscompany');
      session.setSystemPromptProvider(() => 'system prompt');

      const result = await session.handleMessage('继续');

      assert.equal(result.taskOutcome, 'failed');
      assert.match(result.text, expected);
      assert.doesNotMatch(result.text, /API错误|InternalError\.Algo|model routing unavailable/);
    }
  });

  test('handleMessage maps rate limits to a user-facing message without exposing status codes', async () => {
    const { AgentSession } = loadSessionModules();
    const session = new AgentSession('catscompany:lifecycle-rate-limit', buildMockServices({
      aiService: {
        async chatStream() {
          throw Object.assign(new Error('Request failed with status code 429'), { status: 429 });
        },
      },
    }), 'catscompany');
    session.setSystemPromptProvider(() => 'system prompt');

    const result = await session.handleMessage('继续');

    assert.equal(result.text, '模型服务暂时不稳定，本次处理未能完成，请稍后继续。');
    assert.doesNotMatch(result.text, /429|状态码|错误编号/);
  });

  test('handleMessage mentions an automatic retry only when retry metadata confirms one occurred', async () => {
    const { AgentSession } = loadSessionModules();
    const providerError = Object.assign(new Error('Request failed with status code 503'), { status: 503 });
    attachRetrySummary(providerError, {
      attempt_count: 2,
      retry_count: 1,
      max_retries: 2,
      elapsed_ms: 1200,
      max_elapsed_ms: 30000,
      stop_reason: 'retry_limit_exhausted',
    });
    const session = new AgentSession('catscompany:lifecycle-transient-retried', buildMockServices({
      aiService: {
        async chatStream() {
          throw providerError;
        },
      },
    }), 'catscompany');
    session.setSystemPromptProvider(() => 'system prompt');

    const result = await session.handleMessage('继续');

    assert.equal(result.text, '模型服务暂时不稳定，系统已尝试自动恢复但仍未成功，请稍后继续。');
    assert.doesNotMatch(result.text, /503|状态码|错误编号/);
  });

  test('handleMessage tells the user how to recover after empty model responses are exhausted', async () => {
    const { AgentSession } = loadSessionModules();
    const session = new AgentSession('catscompany:lifecycle-empty-model-response', buildMockServices({
      aiService: {
        async chatStream() {
          throw Object.assign(
            new Error('请求失败: 模型未返回有效内容（没有正文或工具调用）'),
            { code: 'EMPTY_MODEL_RESPONSE' },
          );
        },
      },
    }), 'catscompany');
    session.setSystemPromptProvider(() => 'system prompt');

    const result = await session.handleMessage('继续上一条');

    assert.equal(result.text, '模型服务暂时不稳定，本次处理未能完成，请稍后继续。');
    assert.doesNotMatch(result.text, /EMPTY_MODEL_RESPONSE|请求失败/);
  });

  test('handleMessage treats wrapped 503 request errors as transient provider failures', async () => {
    const { AgentSession } = loadSessionModules();
    const session = new AgentSession('catscompany:lifecycle-transient-503', buildMockServices({
      aiService: {
        getConfig() {
          return { model: 'gpt-5.5' };
        },
        async chatStream() {
          throw new Error('API错误 (503): 503 请求错误(状态码: 503)');
        },
      },
    }), 'catscompany');
    session.setSystemPromptProvider(() => 'system prompt');

    const result = await session.handleMessage('继续');

    assert.equal(result.text, '模型服务暂时不稳定，本次处理未能完成，请稍后继续。');
    assert.doesNotMatch(result.text, /API错误|状态码|503/);
  });

  test('handleMessage logs one structured event only when an error interrupts the conversation', async () => {
    const { AgentSession } = loadSessionModules();
    const providerError = Object.assign(new Error('Request failed with status code 400'), {
      status: 400,
    });
    const diagnostics = captureModelErrorDiagnostics(providerError, {
      provider: 'openai',
      model: 'deepseek-v4-flash',
      phase: 'model_request',
    });
    attachModelErrorDiagnostics(providerError, diagnostics);
    attachRetrySummary(providerError, {
      attempt_count: 3,
      retry_count: 2,
      max_retries: 2,
      elapsed_ms: 3100,
      max_elapsed_ms: 15000,
      stop_reason: 'retry_limit_exhausted',
    }, {
      call_id: 'call-interrupted',
      attempt_id: 'call-interrupted:3',
      attempt_number: 3,
      episode_id: 'episode-interrupted',
    });
    const session = new AgentSession('catscompany:lifecycle-turn-error-event', buildMockServices({
      aiService: {
        getConfig() {
          return { provider: 'openai', model: 'deepseek-v4-flash' };
        },
        async chatStream() {
          throw providerError;
        },
      },
    }), 'catscompany');
    session.setSystemPromptProvider(() => 'system prompt');

    const result = await session.handleMessage('继续');

    assert.equal(result.taskOutcome, 'failed');
    assert.equal(result.text, '模型服务暂时不稳定，系统已尝试自动恢复但仍未成功，请稍后继续。');
    const logPath = (session as any).sessionTurnLogger.getLogFilePath();
    const entries = fs.readFileSync(logPath, 'utf8')
      .split(/\r?\n/)
      .filter(Boolean)
      .map(line => JSON.parse(line));
    const turnErrors = entries.filter(entry => entry?.event?.type === 'turn_error');
    assert.equal(turnErrors.length, 1);
    assert.equal(turnErrors[0].event.payload.outcome, 'conversation_interrupted');
    assert.equal(turnErrors[0].event.payload.category, 'provider_rejected');
    assert.equal(turnErrors[0].event.payload.classification_confidence, 'low');
    assert.equal(turnErrors[0].event.payload.http_status, 400);
    assert.equal(turnErrors[0].event.payload.error_origin, 'provider');
    assert.equal(turnErrors[0].event.payload.phase, 'model_request');
    assert.equal(turnErrors[0].event.payload.retry_count, 2);
    assert.equal(turnErrors[0].event.payload.attempt_count, 3);
    assert.equal(turnErrors[0].event.payload.retry_stop_reason, 'retry_limit_exhausted');
    assert.equal(turnErrors[0].event.payload.model_call_id, 'call-interrupted');
    assert.equal(turnErrors[0].event.payload.model_attempt_id, 'call-interrupted:3');
    assert.equal(turnErrors[0].event.payload.model_attempt_number, 3);
    assert.equal(turnErrors[0].event.payload.episode_id, 'episode-interrupted');
    assert.match(turnErrors[0].event.payload.error_fingerprint, /^[a-f0-9]{16}$/);
    assert.equal(typeof turnErrors[0].event.payload.partial_progress_preserved, 'boolean');
  });

  test('cleanup persists without invoking hidden AI wakeup checks', async () => {
    const { AgentSession, SessionStore } = loadSessionModules();
    let aiCalls = 0;
    const session = new AgentSession('user:lifecycle-cleanup-no-wakeup', buildMockServices({
      aiService: {
        async chat() {
          aiCalls++;
          throw new Error('cleanup should not call AI');
        },
      },
    }), 'feishu');
    (session as any).messages.push(
      { role: 'user', content: 'cleanup user' },
      { role: 'assistant', content: 'cleanup assistant' },
    );

    await session.cleanup();

    assert.equal(aiCalls, 0);
    assert.deepStrictEqual(
      SessionStore.getInstance().loadContext('user:lifecycle-cleanup-no-wakeup').map(message => message.content),
      ['cleanup user', 'cleanup assistant'],
    );
    assert.equal((session as any).messages.length, 0);
  });

  test('summarizeAndDestroy clears conversation without AI summary', async () => {
    const { AgentSession } = loadSessionModules();
    let aiCalls = 0;
    const session = new AgentSession('user:lifecycle-exit-simple', buildMockServices({
      aiService: {
        async chat() {
          aiCalls++;
          throw new Error('exit should not call AI');
        },
      },
    }), 'feishu');
    (session as any).messages.push(
      { role: 'user', content: 'exit user message' },
      { role: 'assistant', content: 'exit assistant message' },
    );

    assert.equal(await session.summarizeAndDestroy(), true);
    assert.equal(aiCalls, 0);
    assert.equal((session as any).messages.length, 0);
  });

  test('durable remote context persists beyond the transient 30-message injection cap', async () => {
    const { AgentSession, SessionStore } = loadSessionModules();
    const sessionKey = 'cc_group:durable-remote-context';
    const session = new AgentSession(sessionKey, buildMockServices(), 'catscompany');
    session.setSystemPromptProvider(() => 'system prompt');
    const history = Array.from({ length: 31 }, (_, index) => `remote group history ${index + 1}`);

    assert.equal(await session.appendDurableContext(history), true);
    const inMemory = (session as any).messages as any[];
    assert.equal(inMemory.filter(message => history.includes(message.content)).length, 31);
    assert.equal(inMemory.some(message => message.__injected), false);

    const persisted = SessionStore.getInstance().loadContext(sessionKey);
    assert.deepStrictEqual(persisted.map(message => message.content), history);

    const restored = new AgentSession(sessionKey, buildMockServices(), 'catscompany');
    restored.setSystemPromptProvider(() => 'system prompt');
    assert.equal(restored.restoreFromStore(), true);
    await restored.init();
    assert.equal((restored as any).messages.filter((message: any) => history.includes(message.content)).length, 31);
  });

  test('durable remote context preserves the restored assistant role', async () => {
    const { AgentSession, SessionStore } = loadSessionModules();
    const sessionKey = 'cc_group:remote-assistant-role';
    const entry = {
      source: 'catscompany.agent_context',
      id: 81,
      role: 'assistant' as const,
      content: '上一轮由当前 Agent 发出的回复',
    };
    const session = new AgentSession(sessionKey, buildMockServices(), 'catscompany');
    session.setSystemPromptProvider(() => 'system prompt');

    assert.equal(await session.appendDurableContext([entry]), true);
    assert.equal(
      (session as any).messages.find((message: any) => message.content === entry.content)?.role,
      'assistant',
    );
    assert.equal(
      SessionStore.getInstance().loadContext(sessionKey)
        .find(message => message.content === entry.content)?.role,
      'assistant',
    );
  });

  test('compacted remote context stays idempotent if the process exits before cursor commit', async () => {
    const { AgentSession } = loadSessionModules();
    const sessionKey = 'cc_group:remote-compaction-crash';
    const entry = {
      source: 'catscompany.agent_context',
      id: 401,
      content: 'remote history payload '.repeat(25_000),
    };
    let summaryCalls = 0;
    const services = buildMockServices({
      aiService: {
        async chatStream(_messages: any, _tools: any, callbacks: any) {
          summaryCalls++;
          callbacks?.onText?.('compacted remote history');
          return { content: 'compacted remote history', toolCalls: [] };
        },
      },
    });
    const interrupted = new AgentSession(sessionKey, services, 'catscompany');
    interrupted.setSystemPromptProvider(() => 'system prompt');
    const interruptedLifecycle = (interrupted as any).lifecycleManager;
    interruptedLifecycle.saveRemoteContextCursor = () => {
      throw new Error('simulated process exit before cursor commit');
    };

    await assert.rejects(
      interrupted.appendDurableContext([entry], { source: entry.source, cursor: 402 }),
      /simulated process exit/,
    );
    assert.equal(summaryCalls, 1);

    const restored = new AgentSession(sessionKey, services, 'catscompany');
    restored.setSystemPromptProvider(() => 'system prompt');
    assert.equal(restored.restoreFromStore(), true);
    assert.equal(
      await restored.appendDurableContext([entry], { source: entry.source, cursor: 402 }),
      true,
    );

    assert.equal(summaryCalls, 1);
    assert.equal(restored.getRemoteContextCursor(entry.source), 402);
  });

  test('durable remote context rolls back on cursor failure and deduplicates after restart', async () => {
    const { AgentSession, SessionStore } = loadSessionModules();
    const sessionKey = 'cc_group:remote-cursor-transaction';
    const entry = { source: 'catscompany.agent_context', id: 91, content: '[发言人: Alice]\nremote message' };
    const session = new AgentSession(sessionKey, buildMockServices(), 'catscompany');
    session.setSystemPromptProvider(() => 'system prompt');
    const lifecycle = (session as any).lifecycleManager;
    let cursorWrites = 0;
    const originalSaveCursor = lifecycle.saveRemoteContextCursor.bind(lifecycle);
    lifecycle.saveRemoteContextCursor = () => {
      cursorWrites++;
      return false;
    };

    assert.equal(await session.appendDurableContext([entry], { source: entry.source, cursor: 92 }), false);
    assert.equal((session as any).messages.some((message: any) => message.content === entry.content), false);
    assert.equal(SessionStore.getInstance().loadContext(sessionKey).some(message => message.content === entry.content), false);

    lifecycle.saveRemoteContextCursor = originalSaveCursor;
    assert.equal(await session.appendDurableContext([entry], { source: entry.source, cursor: 92 }), true);
    assert.equal((session as any).messages.filter((message: any) => message.content === entry.content).length, 1);

    const restored = new AgentSession(sessionKey, buildMockServices(), 'catscompany');
    restored.setSystemPromptProvider(() => 'system prompt');
    assert.equal(restored.restoreFromStore(), true);
    await restored.init();
    assert.equal(await restored.appendDurableContext([entry], { source: entry.source, cursor: 93 }), true);
    assert.equal((restored as any).messages.filter((message: any) => message.content === entry.content).length, 1);
    assert.equal(cursorWrites, 1);
  });

  test('cold-start durable append restores before deduplicating remote entries', async () => {
    const { AgentSession, SessionStore } = loadSessionModules();
    const sessionKey = 'cc_group:cold-start-remote-dedup';
    const entry = { source: 'catscompany.agent_context', id: 101, content: '[发言人: Alice]\nalready persisted' };
    SessionStore.getInstance().saveContext(sessionKey, [{
      role: 'user',
      content: entry.content,
      __remoteContextSource: entry.source,
      __remoteContextId: entry.id,
    }]);

    const session = new AgentSession(sessionKey, buildMockServices(), 'catscompany');
    session.setSystemPromptProvider(() => 'system prompt');
    assert.equal(session.restoreFromStore(), true);

    assert.equal(await session.appendDurableContext([entry], { source: entry.source, cursor: 102 }), true);
    assert.equal((session as any).messages.filter((message: any) => message.content === entry.content).length, 1);
    assert.equal(SessionStore.getInstance().loadContext(sessionKey).filter(message => message.content === entry.content).length, 1);
    assert.equal(session.getRemoteContextCursor(entry.source), 102);
  });

  test('clear --all reports local deletion failure instead of claiming files were deleted', async () => {
    const { AgentSession } = loadSessionModules();
    const session = new AgentSession('cc_group:clear-all-failure', buildMockServices(), 'catscompany');
    (session as any).lifecycleManager.clear = () => ({
      initialized: false,
      lastActiveAt: Date.now(),
      persisted: false,
    });

    const result = await session.handleCommand('clear', ['--all']);

    assert.equal(result.handled, true);
    assert.match(result.reply || '', /文件删除失败.*重试 \/clear --all/);
  });

  test('summarizeAndDestroy returns false for an already empty session', async () => {
    const { AgentSession } = loadSessionModules();
    const session = new AgentSession('user:lifecycle-exit-empty', buildMockServices(), 'feishu');

    assert.equal(await session.summarizeAndDestroy(), false);
    assert.equal((session as any).messages.length, 0);
  });
});

function loadSessionModules(): any {
  for (const modulePath of [
    '../src/core/agent-session',
    '../src/core/session-lifecycle-manager',
    '../src/utils/session-store',
    '../src/core/session-router',
  ]) {
    delete require.cache[require.resolve(modulePath)];
  }
  return {
    AgentSession: require('../src/core/agent-session').AgentSession,
    ERROR_MESSAGE: require('../src/core/agent-session').ERROR_MESSAGE,
    MODEL_TIMEOUT_MESSAGE: require('../src/core/agent-session').MODEL_TIMEOUT_MESSAGE,
    MODEL_TRANSIENT_ERROR_MESSAGE: require('../src/core/agent-session').MODEL_TRANSIENT_ERROR_MESSAGE,
    EMPTY_MODEL_RESPONSE_MESSAGE: require('../src/core/agent-session').EMPTY_MODEL_RESPONSE_MESSAGE,
    CONTEXT_COMPACTION_START_MESSAGE: require('../src/core/agent-session').CONTEXT_COMPACTION_START_MESSAGE,
    CONTEXT_COMPACTION_COMPLETE_MESSAGE: require('../src/core/agent-session').CONTEXT_COMPACTION_COMPLETE_MESSAGE,
    CONTEXT_COMPACTION_ERROR_MESSAGE: require('../src/core/agent-session').CONTEXT_COMPACTION_ERROR_MESSAGE,
    SessionStore: require('../src/utils/session-store').SessionStore,
    createSessionRoute: require('../src/core/session-router').createSessionRoute,
    createCatsCoSessionRoute: require('../src/core/session-router').createCatsCoSessionRoute,
  };
}

function buildMockServices(overrides: any = {}): any {
  return {
    aiService: {
      async chat() {
        return { content: 'summary' };
      },
      async chatStream() {
        return { content: 'ok', toolCalls: [] };
      },
      ...(overrides.aiService || {}),
    },
    toolManager: overrides.toolManager ?? {
      getToolDefinitions() { return []; },
      executeTool() { throw new Error('not expected'); },
    },
    skillManager: {
      getSkill() { return undefined; },
      getUserInvocableSkills() { return []; },
      getAutoInvocableSkills() { return []; },
      findAutoInvocableSkillByText() { return undefined; },
      loadSkills: async () => {},
    },
  };
}
