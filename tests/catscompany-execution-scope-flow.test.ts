import { describe, test } from 'node:test';
import * as assert from 'node:assert';
import * as fs from 'node:fs';
import {
  CatsCompanyBot,
  DEFAULT_CLOUD_RESTORE_TIMEOUT_MS,
  resolveCloudRestoreTimeoutMs,
} from '../src/catscompany';
import { createCatsCoMessageEnvelope, createExecutionScope } from '../src/catscompany/message-envelope';
import { SubAgentManager } from '../src/core/sub-agent-manager';
import { AgentSession } from '../src/core/agent-session';
import { MessageSessionManager } from '../src/core/message-session-manager';

function canonicalMetadata(actorUserId: string, topicId: string, agentId = 'usr43', bodyId = 'body-main') {
  return {
    catsco_identity: {
      actor: { user_id: actorUserId },
      agent: { agent_id: agentId, body_id: bodyId },
      topic: { topic_id: topicId, type: topicId.startsWith('grp_') ? 'group' : 'p2p', channel_seq: 12 },
      permissions: { source: 'server_canonical_message' },
    },
  };
}

function nativeFeishuMetadata(actorUserId: string, topicId: string, agentId = 'usr43') {
  return {
    ...canonicalMetadata(actorUserId, topicId, agentId),
    source_channel: 'feishu',
    channel_native_group_binding_id: 17,
    channel_native_group_triggered: true,
  };
}

// Keep the wire expectation independent of the production authorization helper.
function expectedCatsCoAuthorizationSessionKey(actorUserId: string, topicId: string, agentId = 'usr43') {
  const topicType = topicId.startsWith('grp_') ? 'group' : 'p2p';
  const authorizationTopic = topicType === 'group' ? `${topicId}:actor:${actorUserId}` : topicId;
  return `session:v2:catscompany:${topicType}:${encodeURIComponent(authorizationTopic)}:agent:${encodeURIComponent(agentId)}`;
}

function expectedCatsCoHistorySessionKey(actorUserId: string, topicId: string, agentId = 'usr43') {
  return topicId.startsWith('grp_')
    ? `cc_group:${topicId}`
    : expectedCatsCoAuthorizationSessionKey(actorUserId, topicId, agentId);
}

function deviceGrant(overrides: Record<string, unknown> = {}) {
  return {
    kind: 'user_device_grant',
    source: 'catscompany',
    grantId: 'device-grant-1',
    status: 'active',
    identityTrust: 'server_canonical',
    identitySource: 'metadata.catsco_identity',
    deviceId: 'alice-laptop',
    deviceDisplayName: 'Alice Laptop',
    deviceBodyId: 'body-device',
    deviceInstallationId: 'install-device',
    ownerUserId: 'usr7',
    sessionKey: 'session:v2:catscompany:p2p:p2p_7_43:agent:usr43',
    topicId: 'p2p_7_43',
    topicType: 'p2p',
    actorUserId: 'usr7',
    agentId: 'usr43',
    agentBodyId: 'body-main',
    operations: ['read_file', 'send_file'],
    createdAt: 1_000,
    expiresAt: 601_000,
    ...overrides,
  };
}

function skillConnectorGrant(provider: string, skillId: string, actorToken: string) {
  return {
    provider,
    skillId,
    connectorUrl: 'https://app.catsco.cc',
    actorToken,
    expiresAt: Date.now() + 60_000,
  };
}

function metadataWithDeviceGrants(actorUserId: string, topicId: string, grants: unknown[], agentId = 'usr43', bodyId = 'body-main') {
  const metadata = canonicalMetadata(actorUserId, topicId, agentId, bodyId);
  (metadata.catsco_identity as any).device_grants = grants;
  return metadata;
}

function metadataWithDeviceSelection(actorUserId: string, topicId: string, selection: Record<string, unknown>, agentId = 'usr43', bodyId = 'body-main') {
  const metadata = metadataWithDeviceGrants(actorUserId, topicId, [deviceGrant({
    sessionKey: expectedCatsCoAuthorizationSessionKey(actorUserId, topicId, agentId),
    topicId,
    topicType: topicId.startsWith('grp_') ? 'group' : 'p2p',
    actorUserId,
    ownerUserId: actorUserId,
    agentId,
    agentBodyId: bodyId,
  })], agentId, bodyId);
  (metadata.catsco_identity as any).device_selection = {
    kind: 'user_device_selection',
    source: 'catscompany',
    status: 'selected',
    sessionKey: expectedCatsCoAuthorizationSessionKey(actorUserId, topicId, agentId),
    topicId,
    topicType: topicId.startsWith('grp_') ? 'group' : 'p2p',
    actorUserId,
    agentId,
    selectedDevice: {
      deviceId: 'alice-laptop',
      displayName: 'Alice Laptop',
      bodyId: 'body-device',
      installationId: 'install-device',
      operations: ['read_file', 'send_file'],
    },
    ...selection,
  };
  return metadata;
}

function createHarness(options: {
  busy?: boolean;
  existingSession?: boolean;
  restoreStatus?: 'local_present' | 'restored' | 'empty' | 'skipped' | 'failed';
} = {}) {
  const bot = Object.create(CatsCompanyBot.prototype) as any;
  const handledTurns: Array<{ userMessage: unknown; options: any }> = [];
  const receipts: Array<{ content: unknown; metadata: any }> = [];
  const runtimeTurns: Array<{ observation: string; options: any }> = [];
  const sessionKeys: string[] = [];
  const sessionInputs: any[] = [];
  const replies: string[] = [];
  const progressEvents: string[] = [];
  const clearedSessionMarkers: string[] = [];
  const injectedContext: string[] = [];
  const contextEvents: string[] = [];
  const savedContextCursors: Array<[string, number]> = [];
  let busy = options.busy ?? false;
  let remoteContextCursor = 0;

  const session = {
    recordInputReceipt: (content: unknown, metadata: any) => {
      receipts.push({ content, metadata });
      return `receipt-${receipts.length}`;
    },
    isBusy: () => busy,
    requestInterrupt: () => undefined,
    setBusy: (next: boolean) => {
      busy = next;
    },
    handleMessage: async (userMessage: unknown, handleOptions: any) => {
      contextEvents.push('handle');
      handledTurns.push({ userMessage, options: handleOptions });
      return { visibleToUser: false, text: '' };
    },
    handleCommand: async (command: string) => command.toLowerCase() === 'clear'
      ? { handled: true, reply: '历史已清空' }
      : { handled: false },
    handleRuntimeObservation: async (observation: string, handleOptions: any) => {
      runtimeTurns.push({ observation, options: handleOptions });
      return { visibleToUser: false, text: '' };
    },
    injectContext: (text: string) => {
      contextEvents.push('inject');
      injectedContext.push(text);
    },
    appendDurableContext: async (entries: Array<string | { content: string }>, cursorUpdate?: { source: string; cursor: number }) => {
      contextEvents.push('inject');
      injectedContext.push(...entries.map(entry => typeof entry === 'string' ? entry : entry.content));
      if (cursorUpdate) {
        remoteContextCursor = cursorUpdate.cursor;
        savedContextCursors.push([cursorUpdate.source, cursorUpdate.cursor]);
      }
      return true;
    },
    getRemoteContextCursor: () => remoteContextCursor,
    saveRemoteContextCursor: (source: string, cursor: number) => {
      remoteContextCursor = cursor;
      savedContextCursors.push([source, cursor]);
      return true;
    },
  };
  bot.createInputReceiptLogger = () => session;

  bot.sessionManager = {
    getOrCreate: (input: any) => {
      sessionInputs.push(input);
      sessionKeys.push(typeof input === 'string' ? input : input.sessionKey);
      return session;
    },
    get: () => options.existingSession === false ? null : session,
  };
  bot.sender = {
    downloadFile: async () => null,
    sendTyping: () => undefined,
    reply: async (_topic: string, text: string) => { replies.push(text); },
    sendFile: async () => undefined,
    sendText: async () => undefined,
    sendThinking: async (_topic: string, text: string) => { progressEvents.push(`thinking:${text}`); },
    sendToolUse: async (_topic: string, toolUseId: string) => { progressEvents.push(`tool_start:${toolUseId}`); },
    sendToolResult: async (_topic: string, toolUseId: string) => { progressEvents.push(`tool_end:${toolUseId}`); },
  };
  bot.pendingAttachments = new Map();
  bot.messageQueue = new Map();
  bot.sessionExecutionReservations = new Set();
  bot.sessionClearGenerations = new Map();
  bot.botUid = 'usr43';
  bot.bot = {
    getSessionFork: async () => undefined,
    getAgentContextHistory: async () => ({
      messages: [],
      topic_id: 'grp_80',
      agent_uid: 43,
      has_more: false,
      next_before_id: 0,
    }),
  };
  bot.cloudSessionRestorePromises = new Map();
  bot.cloudSessionRestoreAbortControllers = new Map();
  bot.subAgentCompletionBatches = new Map();
  bot.cloudSessionRestorer = {
    restoreIfMissing: async () => ({
      status: options.restoreStatus || 'empty',
      restoredMessages: 0,
      fetchedMessages: 0,
      compressed: false,
    }),
    markLocalSessionCleared: (sessionKey: string) => {
      clearedSessionMarkers.push(sessionKey);
      return true;
    },
  };

  return {
    bot,
    handledTurns,
    receipts,
    runtimeTurns,
    sessionKeys,
    sessionInputs,
    session,
    replies,
    progressEvents,
    clearedSessionMarkers,
    injectedContext,
    contextEvents,
    savedContextCursors,
  };
}

describe('CatsCompany execution scope flow', () => {
  test('canonical Bot turn forwards renewable grants through real AgentSession and controller into Runner', async () => {
    const harness = createHarness();
    const now = Date.now();
    const grant = deviceGrant({ createdAt: now - 300_000, expiresAt: now + 300_000 });
    let renewals = 0;
    Object.assign(harness.bot.bot, {
      supportsThinToolRpc: true,
      supportsDeviceGrantRenewal: true,
      renewDeviceGrant: async (original: any) => {
        renewals++;
        assert.equal(original.grantId, 'device-grant-1');
        assert.equal(original.deviceId, 'alice-laptop');
        return { ...original, grantId: 'integration-renewed', expiresAt: Date.now() + 600_000 };
      },
    });
    let forwarded: any;
    const realSession = new AgentSession('renewal-integration', {
      aiService: { async chatStream() { return { content: 'done', toolCalls: [] }; } } as any,
      toolManager: { getToolDefinitions: () => [], executeTool: () => { throw new Error('not expected'); },
        getWorkspaceRoot: () => process.cwd() } as any,
      skillManager: { getSkill: () => undefined, getUserInvocableSkills: () => [], getAutoInvocableSkills: () => [],
        findAutoInvocableSkillByText: () => undefined, loadSkills: async () => {} } as any,
    }, 'catscompany');
    realSession.setSystemPromptProvider(() => 'integration prompt');
    harness.session.handleMessage = async (message: any, options: any) => {
      forwarded = options;
      return realSession.handleMessage(message, options);
    };
    await harness.bot.onMessage({
      topic: 'p2p_7_43', senderId: 'usr7', text: 'long task', content: 'long task', isGroup: false, seq: 12,
      metadata: metadataWithDeviceGrants('usr7', 'p2p_7_43', [grant]),
    });
    assert.equal(renewals, 1, 'renewable grant or transport was dropped before the real Runner');
    assert.equal(forwarded.deviceGrants[0].grantId, 'integration-renewed');
    assert.equal(typeof forwarded.thinToolRpc.renewGrant, 'function');
    assert.equal(realSession.isBusy(), false);
  });

  test('feeds a two-member web task follow-up into the active pending-input provider', async () => {
    const harness = createHarness();
    const topic = 'grp_80';
    let started!: () => void;
    let release!: () => void;
    const startedPromise = new Promise<void>(resolve => { started = resolve; });
    const gate = new Promise<void>(resolve => { release = resolve; });
    let consume!: () => unknown;
    harness.session.handleMessage = async (userMessage: unknown, options: any) => {
      harness.handledTurns.push({userMessage, options});
      consume = options.pendingUserInputProvider;
      started();
      await gate;
      return {visibleToUser: false, text: ''};
    };
    const message = (text: string, seq: number) => ({
      topic, senderId: 'usr7', text, content: text, isGroup: true, memberCount: 2, seq,
      metadata: canonicalMetadata('usr7', topic),
    });
    const original = harness.bot.onMessage(message('original task', 20));
    await startedPromise;
    try {
      await harness.bot.onMessage(message('web task follow-up', 21));
      const pending: any = consume();
      assert.match(String(pending?.content ?? pending), /web task follow-up/);
      assert.equal(harness.session.getRemoteContextCursor(), 21);
      assert.equal(harness.bot.messageQueue.has(expectedCatsCoHistorySessionKey('usr7',topic)), false);
    } finally {
      release();
      await original;
    }
    assert.equal(harness.handledTurns.length, 1);
  });

  test('Tide follows a personal task delivery through the queue, without sticking to the session', async () => {
    for (const busy of [false, true]) {
      const { bot, session, handledTurns } = createHarness({ busy });
      const topic = 'grp_80';
      const key = expectedCatsCoHistorySessionKey('usr7', topic);
      const identity = canonicalMetadata('usr7', topic).catsco_identity;
      const live = { ...identity, actor: { ...identity.actor, account_type: 'human' }, conversation_style: 'tide-v1' };
      const input = { topic, senderId: 'usr7', text: '今天', content: '今天', isGroup: true, memberCount: 2, seq: 12 };
      await bot.onMessage({ ...input, metadata: { catsco_identity: live } });
      if (busy) {
        session.setBusy(false);
        await bot.drainMessageQueue(key);
      }
      assert.equal(handledTurns[0]?.options.channel.conversationStyle, 'tide-v1');
      await bot.onMessage({ ...input, seq: 13, text: '明天', content: '明天',
        metadata: { catsco_identity: identity, conversation_style: 'tide-v1' } });
      assert.equal(handledTurns.length, 2);
      assert.equal(handledTurns[1].options.channel.conversationStyle, undefined);
      for (const metadata of [
        { catsco_identity: { ...live, permissions: { ...identity.permissions, replay: true } } },
        { catsco_identity: { ...live, permissions: { source: 'unknown' } } },
        { catsco_identity: { ...live, agent: { agent_id: 'usr44' } } },
        { catsco_identity: { ...live, actor: { user_id: 'usr8', account_type: 'human' } } },
        { catsco_identity: live, catsco_bot_call: true },
      ]) {
        assert.equal(createCatsCoMessageEnvelope({ ...input, metadata, botUid: 'usr43' }).conversationStyle, undefined);
      }
    }
  });

  test('retains pending web task input when its context cursor cannot be saved', async () => {
    const harness = createHarness({busy: true});
    const topic = 'grp_80';
    const key = expectedCatsCoHistorySessionKey('usr7',topic);
    await harness.bot.onMessage({
      topic, senderId: 'usr7', text: 'queued follow-up', content: 'queued follow-up',
      isGroup: true, memberCount: 2, seq: 21, metadata: canonicalMetadata('usr7', topic),
    });
    harness.session.saveRemoteContextCursor = () => false;
    const queued = harness.bot.messageQueue.get(key)[0];
    assert.equal(harness.bot.consumeQueuedUserInput(key, queued.executionScope), null);
    assert.equal(harness.bot.messageQueue.get(key).length, 1);
    harness.session.saveRemoteContextCursor = () => true;
    const pending = harness.bot.consumeQueuedUserInput(key, queued.executionScope);
    assert.match(String(pending?.content ?? pending), /queued follow-up/);
  });

  test('keeps web groups with other or unknown members behind history hydration', async () => {
    for (const memberCount of [3, undefined]) {
      const harness = createHarness({busy: true});
      const topic = 'grp_80';
      const key = expectedCatsCoHistorySessionKey('usr7',topic);
      await harness.bot.onMessage({
        topic, senderId: 'usr7', text: 'group follow-up', content: 'group follow-up',
        isGroup: true, memberCount, mentions: ['usr43'], seq: 21, metadata: canonicalMetadata('usr7', topic),
      });
      const queued = harness.bot.messageQueue.get(key)[0];
      assert.equal(harness.bot.consumeQueuedUserInput(key, queued.executionScope), null);
      assert.equal(harness.bot.messageQueue.get(key).length, 1);
    }
  });

  test('/stop discards queued follow-ups and permits only new work afterwards', async () => {
    const harness = createHarness({ busy: true });
    const topic = 'p2p_7_43';
    const key = expectedCatsCoHistorySessionKey('usr7', topic);
    const message = (text: string, seq: number) => ({
      topic, senderId: 'usr7', text, content: text, isGroup: false, seq,
      metadata: canonicalMetadata('usr7', topic),
    });
    let interrupts = 0;
    (harness.session as any).requestInterrupt = () => { interrupts++; };
    harness.session.handleCommand = async () => {
      (harness.session as any).requestInterrupt();
      return { handled: true, reply: '已停止当前请求。' };
    };
    await harness.bot.onMessage(message('follow-up before stop', 20));
    assert.equal(harness.bot.messageQueue.get(key)?.length, 1);
    await harness.bot.onMessage(message('/stop', 21));
    assert.deepEqual(harness.replies, ['已停止当前请求。']);
    harness.session.setBusy(false);
    await harness.bot.drainMessageQueue(key);
    assert.equal(interrupts, 1);
    assert.equal(harness.handledTurns.length, 0);
    assert.equal(harness.bot.messageQueue.has(key), false);
    await harness.bot.onMessage(message('fresh request after stop', 22));
    assert.equal(harness.handledTurns.length, 1);
    assert.match(String(harness.handledTurns[0].userMessage), /fresh request/);
  });

  test('/stop interrupts without waiting for cloud history restoration', async () => {
    const harness = createHarness({ busy: true });
    let interrupts = 0;
    (harness.session as any).requestInterrupt = () => { interrupts++; };
    harness.bot.ensureCloudSessionRestored = async () => {
      throw new Error('stop must not restore history');
    };
    await harness.bot.onMessage({
      topic: 'p2p_7_43', senderId: 'usr7', text: '/stop', content: '/stop',
      isGroup: false, seq: 21, metadata: canonicalMetadata('usr7', 'p2p_7_43'),
    });
    assert.equal(interrupts, 1);
    assert.equal(harness.handledTurns.length, 0);
  });

  test('stop fences late text and progress callbacks but allows fresh callbacks', async () => {
    const harness = createHarness();
    const topic = 'p2p_7_43';
    const key = expectedCatsCoHistorySessionKey('usr7', topic);
    (harness.session as any).requestInterrupt = () => {};
    const callbacks = harness.bot.buildSessionCallbacks(topic, { sessionKey: key });
    harness.bot.handleCancelMessage({ topic, senderId: 'usr7', isGroup: false });
    await callbacks.onAssistantText('stale reply after stop');
    await callbacks.onThinking('stale thinking after stop');
    await callbacks.onToolStart('read_file', 'old-tool', {});
    await callbacks.onToolEnd('read_file', 'old-tool', 'old result');
    assert.deepEqual(harness.replies, []);
    assert.deepEqual(harness.progressEvents, []);
    const fresh = harness.bot.buildSessionCallbacks(topic, { sessionKey: key });
    await fresh.onAssistantText('fresh reply');
    assert.deepEqual(harness.replies, ['fresh reply']);
  });

  test('cancelled root work cannot deliver a late final reply or consume post-stop input', async () => {
    const harness = createHarness();
    const topic = 'p2p_7_43';
    let started!: () => void;
    let release!: () => void;
    const startedPromise = new Promise<void>(resolve => { started = resolve; });
    const gate = new Promise<void>(resolve => { release = resolve; });
    let oldPending: (() => unknown) | undefined;
    harness.session.handleMessage = async (userMessage: unknown, options: any) => {
      harness.handledTurns.push({ userMessage, options });
      if (harness.handledTurns.length === 1) {
        oldPending = options.pendingUserInputProvider;
        started();
        await gate;
        return { visibleToUser: true, text: 'late old final reply' };
      }
      return { visibleToUser: true, text: 'fresh final reply' };
    };
    (harness.session as any).requestInterrupt = () => {};
    const message = (text: string, seq: number) => ({
      topic, senderId: 'usr7', text, content: text, isGroup: false, seq,
      metadata: canonicalMetadata('usr7', topic),
    });
    const original = harness.bot.onMessage(message('original task', 20));
    await startedPromise;
    await harness.bot.onMessage(message('old queued input', 21));
    await harness.bot.onMessage({ ...message('', 0), type: 'stream_cancel' });
    await harness.bot.onMessage(message('new input after stop', 22));
    assert.equal(oldPending?.(), null);
    release();
    await original;
    assert.equal(harness.handledTurns.length, 2);
    assert.match(String(harness.handledTurns[1].userMessage), /new input after stop/);
    assert.deepEqual(harness.replies, ['fresh final reply']);
  });

  test('drops an unmentioned large-group message before cloud restore or session creation', async () => {
    const { bot, handledTurns, sessionKeys } = createHarness();
    let restoreCalls = 0;
    bot.ensureCloudSessionRestored = async () => {
      restoreCalls++;
      return { status: 'local_present', fetched: 0, restored: 0, compressed: false };
    };

    await bot.onMessage({
      topic: 'grp_80',
      senderId: 'usr7',
      text: '@usr43 只是正文，不是结构化 mention',
      content: '@usr43 只是正文，不是结构化 mention',
      metadata: canonicalMetadata('usr7', 'grp_80'),
      isGroup: true,
      mentions: [],
      memberCount: 4,
      seq: 11,
    });

    assert.equal(restoreCalls, 0);
    assert.deepEqual(sessionKeys, []);
    assert.deepEqual(handledTurns, []);
  });

  test('does not create a blank session when first cloud recovery fails', async () => {
    const { bot, handledTurns, sessionKeys, replies } = createHarness({
      existingSession: false,
      restoreStatus: 'failed',
    });

    await (bot as any).onMessage({
      topic: 'p2p_7_43',
      senderId: 'usr7',
      text: '继续之前的工作',
      content: '继续之前的工作',
      metadata: canonicalMetadata('usr7', 'p2p_7_43'),
      isGroup: false,
      seq: 12,
    });

    assert.deepEqual(sessionKeys, []);
    assert.equal(handledTurns.length, 0);
    assert.match(replies[0] || '', /没有新建空白上下文/);
  });

  test('a trigger waiting on another initial cloud restore performs incremental hydration later', async () => {
    const harness = createHarness({ existingSession: false });
    let finishRestore!: (result: any) => void;
    const restore = new Promise<any>(resolve => { finishRestore = resolve; });
    harness.bot.cloudSessionRestorePromises.set('cc_group:grp_80', restore);

    const waiting = harness.bot.ensureCloudSessionRestored({} as any, {
      sessionKey: 'cc_group:grp_80',
      topicType: 'group',
    } as any);
    finishRestore({
      status: 'restored',
      restoredMessages: 3,
      fetchedMessages: 3,
      compressed: false,
    });

    assert.deepEqual(await waiting, {
      status: 'local_present',
      restoredMessages: 0,
      fetchedMessages: 0,
      compressed: false,
    });
  });

  test('clear cancels an older initial cloud restore before the old trigger can run', async () => {
    for (const clearCommand of ['/clear', '/clear --all']) {
      const harness = createHarness({ existingSession: false });
      let finishRestore!: () => void;
      let restoreStarted!: () => void;
      let restoreSignal: AbortSignal | undefined;
      const restoreStartedPromise = new Promise<void>(resolve => { restoreStarted = resolve; });
      const restoreGate = new Promise<void>(resolve => { finishRestore = resolve; });
      harness.bot.cloudSessionRestorer.restoreIfMissing = async (request: { signal?: AbortSignal }) => {
        restoreSignal = request.signal;
        restoreStarted();
        await restoreGate;
        return {
          status: 'restored',
          restoredMessages: 3,
          fetchedMessages: 3,
          compressed: false,
        };
      };

      const oldTrigger = harness.bot.onMessage({
        topic: 'grp_80',
        senderId: 'usr8',
        text: '@usr43 old trigger',
        content: '@usr43 old trigger',
        metadata: nativeFeishuMetadata('usr8', 'grp_80'),
        isGroup: true,
        seq: 20,
      });
      await restoreStartedPromise;
      await harness.bot.onMessage({
        topic: 'grp_80',
        senderId: 'usr8',
        text: clearCommand,
        content: clearCommand,
        metadata: nativeFeishuMetadata('usr8', 'grp_80'),
        isGroup: true,
        seq: 21,
      });
      finishRestore();
      await oldTrigger;

      assert.equal(restoreSignal?.aborted, true, clearCommand);
      assert.equal(harness.receipts.length, 1, 'clear must preserve the older input receipt');
      assert.equal(harness.receipts[0].content, '@usr43 old trigger');
      assert.equal(harness.handledTurns.length, 0, clearCommand);
    }
  });

  test('cloud restore timeout honors CATSCO_CLOUD_RESTORE_TIMEOUT_MS', async () => {
    const previous = process.env.CATSCO_CLOUD_RESTORE_TIMEOUT_MS;
    process.env.CATSCO_CLOUD_RESTORE_TIMEOUT_MS = '50';
    try {
      const harness = createHarness({ existingSession: false });
      let restoreSignal: AbortSignal | undefined;
      harness.bot.cloudSessionRestorer.restoreIfMissing = async (request: { signal?: AbortSignal }) => {
        restoreSignal = request.signal;
        await new Promise(resolve => setTimeout(resolve, 150));
        return {
          status: 'empty',
          restoredMessages: 0,
          fetchedMessages: 0,
          compressed: false,
        };
      };

      await harness.bot.onMessage({
        topic: 'p2p_7_43',
        senderId: 'usr7',
        text: 'hello',
        content: 'hello',
        metadata: canonicalMetadata('usr7', 'p2p_7_43'),
        isGroup: false,
        seq: 30,
      });

      assert.equal(restoreSignal?.aborted, true);
      assert.equal((restoreSignal?.reason as any)?.name, 'TimeoutError');
    } finally {
      if (previous === undefined) delete process.env.CATSCO_CLOUD_RESTORE_TIMEOUT_MS;
      else process.env.CATSCO_CLOUD_RESTORE_TIMEOUT_MS = previous;
    }
  });

  test('cloud restore timeout parsing ignores invalid values and clamps overflow', () => {
    assert.equal(resolveCloudRestoreTimeoutMs({}), DEFAULT_CLOUD_RESTORE_TIMEOUT_MS);
    assert.equal(resolveCloudRestoreTimeoutMs({ CATSCO_CLOUD_RESTORE_TIMEOUT_MS: 'abc' }), DEFAULT_CLOUD_RESTORE_TIMEOUT_MS);
    assert.equal(resolveCloudRestoreTimeoutMs({ CATSCO_CLOUD_RESTORE_TIMEOUT_MS: '0' }), DEFAULT_CLOUD_RESTORE_TIMEOUT_MS);
    assert.equal(resolveCloudRestoreTimeoutMs({ CATSCO_CLOUD_RESTORE_TIMEOUT_MS: '1e3' }), 1000);
    assert.equal(resolveCloudRestoreTimeoutMs({ CATSCO_CLOUD_RESTORE_TIMEOUT_MS: '999999999999' }), 900_000);
  });

  test('cloud restore default timeout is sized for large-history compaction', () => {
    assert.ok(DEFAULT_CLOUD_RESTORE_TIMEOUT_MS >= 120_000);
  });

  test('a message after clear starts a fresh restore without waiting for the aborted promise', async () => {
    const harness = createHarness({ existingSession: false });
    const restoreResolvers: Array<(result: any) => void> = [];
    harness.bot.cloudSessionRestorer.restoreIfMissing = async () => await new Promise(resolve => {
      restoreResolvers.push(resolve);
    });
    const route = {
      sessionKey: 'session:v2:catscompany:p2p:p2p_7_43:agent:usr43',
      topicId: 'p2p_7_43',
      topicType: 'p2p',
      agentId: 'usr43',
    };

    const oldRestore = harness.bot.ensureCloudSessionRestored({ topic: 'p2p_7_43', seq: 12 } as any, route as any);
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(restoreResolvers.length, 1);

    await harness.bot.onMessage({
      topic: 'p2p_7_43',
      senderId: 'usr7',
      text: '/clear',
      content: '/clear',
      metadata: canonicalMetadata('usr7', 'p2p_7_43'),
      isGroup: false,
      seq: 13,
    });

    const newRestore = harness.bot.ensureCloudSessionRestored({ topic: 'p2p_7_43', seq: 14 } as any, route as any);
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(restoreResolvers.length, 2);

    restoreResolvers[0]({ status: 'failed', restoredMessages: 0, fetchedMessages: 0, compressed: false });
    await oldRestore;
    assert.equal(harness.bot.cloudSessionRestorePromises.has(route.sessionKey), true);

    restoreResolvers[1]({ status: 'restored', restoredMessages: 2, fetchedMessages: 2, compressed: false });
    assert.equal((await newRestore).status, 'restored');
    assert.equal(harness.bot.cloudSessionRestorePromises.has(route.sessionKey), false);
  });

  test('clear discards a pending subagent completion batch', async () => {
    const harness = createHarness();
    const sessionKey = 'session:v2:catscompany:p2p:p2p_7_43:agent:usr43';
    const timer = setTimeout(() => assert.fail('cleared batch timer must not fire'), 10_000);
    timer.unref?.();
    harness.bot.subAgentCompletionBatches.set(sessionKey, {
      topic: 'p2p_7_43',
      senderId: 'usr7',
      firstAt: Date.now(),
      clearGeneration: 0,
      items: new Map([['old', { observation: 'old result' }]]),
      timer,
    });

    await harness.bot.onMessage({
      topic: 'p2p_7_43',
      senderId: 'usr7',
      text: '/clear',
      content: '/clear',
      metadata: canonicalMetadata('usr7', 'p2p_7_43'),
      isGroup: false,
      seq: 12,
    });

    assert.equal(harness.bot.subAgentCompletionBatches.has(sessionKey), false);
  });

  test('regular clear writes an empty sentinel while clear --all keeps files deleted', async () => {
    const regular = createHarness();
    await (regular.bot as any).onMessage({
      topic: 'p2p_7_43',
      senderId: 'usr7',
      text: '/clear',
      content: '/clear',
      metadata: canonicalMetadata('usr7', 'p2p_7_43'),
      isGroup: false,
      seq: 12,
    });
    assert.deepEqual(regular.clearedSessionMarkers, [
      'session:v2:catscompany:p2p:p2p_7_43:agent:usr43',
    ]);

    const all = createHarness();
    await (all.bot as any).onMessage({
      topic: 'p2p_7_43',
      senderId: 'usr7',
      text: '/clear --all',
      content: '/clear --all',
      metadata: canonicalMetadata('usr7', 'p2p_7_43'),
      isGroup: false,
      seq: 13,
    });
    assert.deepEqual(all.clearedSessionMarkers, []);
  });

  test('regular clear reports a durable persistence failure instead of claiming success', async () => {
    const harness = createHarness();
    harness.bot.cloudSessionRestorer.markLocalSessionCleared = () => false;

    await (harness.bot as any).onMessage({
      topic: 'p2p_7_43',
      senderId: 'usr7',
      text: '/clear',
      content: '/clear',
      metadata: canonicalMetadata('usr7', 'p2p_7_43'),
      isGroup: false,
      seq: 12,
    });

    assert.match(harness.replies.at(-1) || '', /持久化失败.*重试 \/clear/);
  });

  test('/compact uses the normal command reply path and exposes Working progress without clear cleanup', async () => {
    const harness = createHarness();
    let receivedCommand = '';
    let receivedCallbacks: any;
    harness.session.handleCommand = async (command: string, _args: string[], callbacks: any) => {
      receivedCommand = command;
      receivedCallbacks = callbacks;
      await callbacks?.onThinking?.('正在压缩上下文，整理较早的对话内容。');
      return { handled: true, reply: '上下文已压缩，检查点已保存。' };
    };

    await (harness.bot as any).onMessage({
      topic: 'p2p_7_43',
      senderId: 'usr7',
      text: '/compact',
      content: '/compact',
      metadata: canonicalMetadata('usr7', 'p2p_7_43'),
      isGroup: false,
      seq: 12,
    });

    assert.equal(receivedCommand, 'compact');
    assert.equal(typeof receivedCallbacks?.onThinking, 'function');
    assert.deepEqual(harness.progressEvents, ['thinking:正在压缩上下文，整理较早的对话内容。']);
    assert.deepEqual(harness.replies, ['上下文已压缩，检查点已保存。']);
    assert.deepEqual(harness.clearedSessionMarkers, []);
    assert.equal(harness.bot.messageQueue.has('session:v2:catscompany:p2p:p2p_7_43:agent:usr43'), false);
  });

  test('text that only resembles a clear command remains a normal user message', async () => {
    const { bot, handledTurns, clearedSessionMarkers } = createHarness();

    await (bot as any).onMessage({
      topic: 'p2p_7_43',
      senderId: 'usr7',
      text: ' /clear',
      content: ' /clear',
      metadata: canonicalMetadata('usr7', 'p2p_7_43'),
      isGroup: false,
      seq: 14,
    });

    assert.equal(handledTurns.length, 1);
    assert.deepEqual(clearedSessionMarkers, []);
  });

  test('passes canonical execution scope from websocket message into session turn', async () => {
    const { bot, handledTurns, sessionKeys, sessionInputs } = createHarness();

    await (bot as any).onMessage({
      topic: 'p2p_7_43',
      senderId: 'usr7',
      text: '查合同',
      content: '查合同',
      metadata: canonicalMetadata('usr7', 'p2p_7_43'),
      isGroup: false,
      seq: 12,
    });

    assert.deepEqual(sessionKeys, ['session:v2:catscompany:p2p:p2p_7_43:agent:usr43']);
    assert.equal(sessionInputs[0].version, 2);
    assert.equal(sessionInputs[0].legacySessionKey, 'cc_user:usr7');
    assert.equal(sessionInputs[0].legacyRestoreKey, 'cc_user:usr7');
    assert.equal(sessionInputs[0].legacyCleanupKey, 'cc_user:usr7');
    assert.equal(handledTurns.length, 1);
    assert.equal(handledTurns[0].options.sessionRoute.sessionKey, 'session:v2:catscompany:p2p:p2p_7_43:agent:usr43');
    assert.equal(handledTurns[0].options.executionScope.sessionKey, 'session:v2:catscompany:p2p:p2p_7_43:agent:usr43');
    assert.equal(handledTurns[0].options.executionScope.legacySessionKey, 'cc_user:usr7');
    assert.equal(handledTurns[0].options.executionScope.legacyRestoreKey, 'cc_user:usr7');
    assert.equal(handledTurns[0].options.executionScope.legacyCleanupKey, 'cc_user:usr7');
    assert.equal(handledTurns[0].options.executionScope.actorUserId, 'usr7');
    assert.equal(handledTurns[0].options.executionScope.agentId, 'usr43');
    assert.equal(handledTurns[0].options.executionScope.agentBodyId, 'body-main');
    assert.equal(handledTurns[0].options.executionScope.isTrusted, true);
  });

  test('keeps execution scope and the Wiki injection reply target when a queued turn is drained', async () => {
    const { bot, handledTurns, sessionKeys, session } = createHarness({ busy: true });
    const ref = `acr_${'c'.repeat(43)}`;

    await (bot as any).onMessage({
      topic: 'p2p_8_43',
      senderId: 'usr8',
      text: '继续查',
      content: '继续查',
      metadata: {
        ...canonicalMetadata('usr8', 'p2p_8_43'),
        artifact_context_ref: ref,
      },
      isGroup: false,
      seq: 12,
    });

    assert.equal(handledTurns.length, 0);
    session.setBusy(false);
    await (bot as any).drainMessageQueue('session:v2:catscompany:p2p:p2p_8_43:agent:usr43');

    assert.deepEqual(sessionKeys, [
      'session:v2:catscompany:p2p:p2p_8_43:agent:usr43',
      'session:v2:catscompany:p2p:p2p_8_43:agent:usr43',
    ]);
    assert.equal(handledTurns.length, 1);
    assert.equal(handledTurns[0].options.executionScope.actorUserId, 'usr8');
    assert.equal(handledTurns[0].options.executionScope.topicId, 'p2p_8_43');
    assert.equal(handledTurns[0].options.executionScope.isTrusted, true);
    assert.equal(handledTurns[0].options.artifactContextRef, ref);
    const injection = {
      event_id: 'stream:7', timestamp: '2026-11-24T01:00:00Z', kind: 'previous',
      summary: 'Use the existing script.', references: [],
    };
    const deliveries: unknown[][] = [];
    bot.sender.sendWikiInjection = async (...args: unknown[]) => { deliveries.push(args); };
    handledTurns[0].options.callbacks.onWikiInjection(injection);
    assert.deepEqual(deliveries, [['p2p_8_43', injection, 12]]);
  });

  test('keeps a drained user message queued when the session call rejects once', async () => {
    const harness = createHarness({ busy: true });
    let calls = 0;
    harness.session.handleMessage = async (userMessage: unknown, options: any) => {
      calls++;
      if (calls === 1) throw new Error('transient session failure');
      harness.handledTurns.push({ userMessage, options });
      return { visibleToUser: false, text: '' };
    };

    await harness.bot.onMessage({
      topic: 'p2p_8_43',
      senderId: 'usr8',
      text: '不能丢失的消息',
      content: '不能丢失的消息',
      metadata: canonicalMetadata('usr8', 'p2p_8_43'),
      isGroup: false,
      seq: 12,
    });
    harness.session.setBusy(false);
    const sessionKey = 'session:v2:catscompany:p2p:p2p_8_43:agent:usr43';
    await harness.bot.drainMessageQueue(sessionKey);
    assert.equal(harness.bot.messageQueue.get(sessionKey)?.length, 1);

    await harness.bot.drainMessageQueue(sessionKey);
    assert.equal(calls, 2);
    assert.equal(harness.handledTurns.length, 1);
    assert.equal(harness.bot.messageQueue.has(sessionKey), false);
  });

  test('retries direct subagent feedback through the queue after a rejected call', async () => {
    const harness = createHarness();
    let calls = 0;
    harness.session.handleRuntimeObservation = async () => {
      calls++;
      if (calls === 1) throw new Error('transient observation failure');
      return { visibleToUser: false, text: '' };
    };

    await harness.bot.handleSubAgentFeedback(
      'cc_group:grp_80',
      'grp_80',
      'usr8',
      '需要回流的普通 observation',
      createExecutionScope(createCatsCoMessageEnvelope({ topic: 'grp_80', senderId: 'usr8', text: 'observation' })),
    );

    assert.equal(calls, 2);
    assert.equal(harness.bot.messageQueue.has('cc_group:grp_80'), false);
  });

  test('falls back to a user-visible subagent result after model injection retries are exhausted', async () => {
    const harness = createHarness();
    let calls = 0;
    harness.session.handleRuntimeObservation = async () => {
      calls++;
      throw new Error('persistent observation failure');
    };
    const sessionKey = 'cc_group:grp_80';

    await harness.bot.handleSubAgentFeedback(
      sessionKey,
      'grp_80',
      'usr8',
      '需要保留的普通 observation',
      createExecutionScope(createCatsCoMessageEnvelope({ topic: 'grp_80', senderId: 'usr8', text: 'observation' })),
    );
    await harness.bot.drainMessageQueue(sessionKey);
    await harness.bot.drainMessageQueue(sessionKey);

    assert.equal(calls, 3);
    assert.match(harness.replies.at(-1) || '', /需要保留的普通 observation/);
    assert.equal(harness.bot.messageQueue.has(sessionKey), false);
  });

  test('bounds delivery-only subagent fallback retries when replies keep failing', async () => {
    const harness = createHarness();
    const sessionKey = 'cc_group:grp_80';
    let deliveryCalls = 0;
    harness.bot.sender.reply = async () => {
      deliveryCalls++;
      throw new Error('persistent delivery failure');
    };
    harness.bot.messageQueue.set(sessionKey, [{
      userMessage: '无法发送的子任务结果',
      topic: 'grp_80',
      senderId: 'usr8',
      seq: 0,
      executionScope: createExecutionScope(createCatsCoMessageEnvelope({
        topic: 'grp_80',
        senderId: 'usr8',
        text: 'observation',
      })),
      receivedAt: Date.now(),
      source: 'subagent_feedback',
      deliveryOnly: true,
    }]);

    await harness.bot.drainMessageQueue(sessionKey);
    await harness.bot.drainMessageQueue(sessionKey);
    await harness.bot.drainMessageQueue(sessionKey);

    assert.equal(deliveryCalls, 3);
    assert.equal(harness.bot.messageQueue.has(sessionKey), false);
  });

  test('notifies the user when direct incremental group history recovery fails', async () => {
    const harness = createHarness();
    harness.bot.bot.getAgentContextHistory = async () => {
      throw new Error('history unavailable');
    };

    await harness.bot.onMessage({
      topic: 'grp_80',
      senderId: 'usr8',
      text: '@usr43 回答上面的问题',
      content: '@usr43 回答上面的问题',
      metadata: nativeFeishuMetadata('usr8', 'grp_80'),
      isGroup: true,
      seq: 20,
    });

    assert.equal(harness.handledTurns.length, 0);
    assert.equal(harness.replies.length, 1);
    assert.match(harness.replies[0] || '', /历史暂时恢复失败.*重新发送/);
  });

  test('notifies the user when queued incremental group history recovery fails', async () => {
    const harness = createHarness({ busy: true });
    harness.bot.bot.getAgentContextHistory = async () => {
      throw new Error('history unavailable');
    };

    await harness.bot.onMessage({
      topic: 'grp_80',
      senderId: 'usr8',
      text: '@usr43 回答上面的问题',
      content: '@usr43 回答上面的问题',
      metadata: nativeFeishuMetadata('usr8', 'grp_80'),
      isGroup: true,
      seq: 20,
    });
    assert.deepEqual(harness.replies, []);

    harness.session.setBusy(false);
    await harness.bot.drainMessageQueue('cc_group:grp_80');

    assert.equal(harness.handledTurns.length, 0);
    assert.equal(harness.replies.length, 1);
    assert.match(harness.replies[0] || '', /历史暂时恢复失败.*重新发送/);
    assert.equal(harness.bot.messageQueue.has('cc_group:grp_80'), false);
  });

  test('hydrates a busy native Feishu trigger only when its queued turn executes', async () => {
    const harness = createHarness({ busy: true });
    let historyFetches = 0;
    harness.bot.bot.getAgentContextHistory = async (_topic: string, options: { beforeId?: number }) => {
      historyFetches++;
      assert.equal(options.beforeId, 20);
      return {
        messages: [{
          id: 19,
          seq_id: 19,
          from_uid: 8,
          content: '上面那句普通群消息',
          context_eligible: true,
          context_role: 'user',
          context_reason: 'participant_message',
          agent_uid: 43,
          agent_id: 'usr43',
          metadata: {
            catsco_identity: { actor: { display_name: '林益', user_id: 'usr8' } },
          },
        }],
        topic_id: 'grp_80',
        agent_uid: 43,
        has_more: false,
        next_before_id: 0,
      };
    };

    await harness.bot.onMessage({
      topic: 'grp_80',
      senderId: 'usr8',
      text: '@usr43 回答上面的问题',
      content: '@usr43 回答上面的问题',
      metadata: nativeFeishuMetadata('usr8', 'grp_80'),
      isGroup: true,
      seq: 20,
    });

    assert.equal(historyFetches, 0);
    assert.deepEqual(harness.injectedContext, []);
    assert.deepEqual(harness.savedContextCursors, []);
    assert.equal(harness.handledTurns.length, 0);

    harness.session.setBusy(false);
    await harness.bot.drainMessageQueue('cc_group:grp_80');

    assert.equal(historyFetches, 1);
    assert.deepEqual(harness.injectedContext, ['[发言人: 林益]\n上面那句普通群消息']);
    assert.deepEqual(harness.savedContextCursors, [['catscompany.agent_context', 20]]);
    assert.deepEqual(harness.contextEvents, ['inject', 'handle']);
    assert.equal(harness.handledTurns.length, 1);
  });

  test('serializes native history hydration with subagent feedback for the same session', async () => {
    const harness = createHarness();
    let releaseHistory!: () => void;
    let historyStarted!: () => void;
    const historyStartedPromise = new Promise<void>(resolve => { historyStarted = resolve; });
    const historyGate = new Promise<void>(resolve => { releaseHistory = resolve; });
    harness.bot.bot.getAgentContextHistory = async () => {
      historyStarted();
      await historyGate;
      return {
        messages: [{
          id: 19,
          seq_id: 19,
          from_uid: 8,
          content: '群里的普通发言',
          context_eligible: true,
          context_role: 'user',
          context_reason: 'participant_message',
          agent_uid: 43,
          agent_id: 'usr43',
        }],
        topic_id: 'grp_80',
        agent_uid: 43,
        has_more: false,
        next_before_id: 0,
      };
    };
    harness.session.handleRuntimeObservation = async () => {
      harness.contextEvents.push('observation');
      return { visibleToUser: false, text: '' };
    };

    const trigger = harness.bot.onMessage({
      topic: 'grp_80',
      senderId: 'usr8',
      text: '@usr43 总结一下',
      content: '@usr43 总结一下',
      metadata: nativeFeishuMetadata('usr8', 'grp_80'),
      isGroup: true,
      seq: 20,
    });
    await historyStartedPromise;

    await harness.bot.handleSubAgentFeedback(
      'cc_group:grp_80',
      'grp_80',
      'usr8',
      '子任务补充结果',
      createExecutionScope(createCatsCoMessageEnvelope({ topic: 'grp_80', senderId: 'usr8', text: '子任务补充结果' })),
    );
    assert.deepEqual(harness.contextEvents, []);

    releaseHistory();
    await trigger;

    assert.deepEqual(harness.contextEvents, ['inject', 'handle', 'observation']);
  });

  test('does not let pending user input consume a queued native Feishu trigger', async () => {
    const harness = createHarness();
    let releaseFirstTurn!: () => void;
    let firstTurnStarted!: () => void;
    const firstTurnStartedPromise = new Promise<void>(resolve => { firstTurnStarted = resolve; });
    const firstTurnGate = new Promise<void>(resolve => { releaseFirstTurn = resolve; });
    let pendingInputProvider: (() => unknown) | undefined;
    harness.session.handleMessage = async (userMessage: unknown, options: any) => {
      harness.contextEvents.push('handle');
      harness.handledTurns.push({ userMessage, options });
      if (harness.handledTurns.length === 1) {
        pendingInputProvider = options.pendingUserInputProvider;
        firstTurnStarted();
        await firstTurnGate;
      }
      return { visibleToUser: false, text: '' };
    };

    const firstTurn = harness.bot.onMessage({
      topic: 'grp_80',
      senderId: 'usr8',
      text: '先处理这个任务',
      content: '先处理这个任务',
      metadata: canonicalMetadata('usr8', 'grp_80'),
      isGroup: true,
      memberCount: 2,
      seq: 19,
    });
    await firstTurnStartedPromise;

    await harness.bot.onMessage({
      topic: 'grp_80',
      senderId: 'usr8',
      text: '@usr43 回答群里的讨论',
      content: '@usr43 回答群里的讨论',
      metadata: nativeFeishuMetadata('usr8', 'grp_80'),
      isGroup: true,
      seq: 20,
    });

    assert.equal(pendingInputProvider?.(), null);
    assert.equal(harness.bot.messageQueue.get('cc_group:grp_80')?.length, 1);
    releaseFirstTurn();
    await firstTurn;

    assert.equal(harness.handledTurns.length, 2);
    assert.equal(harness.bot.messageQueue.has('cc_group:grp_80'), false);
  });

  test('clear and clear --all discard queued native triggers before they can hydrate', async () => {
    for (const clearCommand of ['/clear', '/clear --all']) {
      const harness = createHarness({ busy: true });
      let historyFetches = 0;
      harness.bot.bot.getAgentContextHistory = async () => {
        historyFetches++;
        throw new Error('cleared trigger must not fetch history');
      };

      await harness.bot.onMessage({
        topic: 'grp_80',
        senderId: 'usr8',
        text: '@usr43 old trigger',
        content: '@usr43 old trigger',
        metadata: nativeFeishuMetadata('usr8', 'grp_80'),
        isGroup: true,
        seq: 20,
      });
      await harness.bot.onMessage({
        topic: 'grp_80',
        senderId: 'usr8',
        text: clearCommand,
        content: clearCommand,
        metadata: nativeFeishuMetadata('usr8', 'grp_80'),
        isGroup: true,
        seq: 21,
      });

      harness.session.setBusy(false);
      await harness.bot.drainMessageQueue('cc_group:grp_80');
      assert.equal(historyFetches, 0, clearCommand);
      assert.equal(harness.handledTurns.length, 0, clearCommand);
      assert.equal(harness.bot.messageQueue.has('cc_group:grp_80'), false, clearCommand);
    }
  });

  test('clear prevents an already drained failing message from re-entering the queue', async () => {
    const harness = createHarness({ busy: true });
    let executionStarted!: () => void;
    let releaseExecution!: () => void;
    const executionStartedPromise = new Promise<void>(resolve => { executionStarted = resolve; });
    const executionGate = new Promise<void>(resolve => { releaseExecution = resolve; });
    harness.session.handleMessage = async () => {
      executionStarted();
      await executionGate;
      throw new Error('old turn failed after clear');
    };

    await harness.bot.onMessage({
      topic: 'grp_80',
      senderId: 'usr8',
      text: '@usr43 old queued trigger',
      content: '@usr43 old queued trigger',
      metadata: nativeFeishuMetadata('usr8', 'grp_80'),
      isGroup: true,
      seq: 20,
    });

    harness.session.setBusy(false);
    const drain = harness.bot.drainMessageQueue('cc_group:grp_80');
    await executionStartedPromise;
    await harness.bot.onMessage({
      topic: 'grp_80',
      senderId: 'usr8',
      text: '/clear',
      content: '/clear',
      metadata: nativeFeishuMetadata('usr8', 'grp_80'),
      isGroup: true,
      seq: 21,
    });
    releaseExecution();
    await drain;

    assert.equal(harness.bot.messageQueue.has('cc_group:grp_80'), false);
    assert.deepEqual(harness.replies, ['历史已清空']);
  });

  test('clear keeps a stale turn from consuming new input or emitting callbacks after reset', async () => {
    const harness = createHarness();
    let oldTurnStarted!: () => void;
    let releaseOldTurn!: () => void;
    const oldTurnStartedPromise = new Promise<void>(resolve => { oldTurnStarted = resolve; });
    const oldTurnGate = new Promise<void>(resolve => { releaseOldTurn = resolve; });
    let oldPendingInputProvider: (() => unknown) | undefined;
    let handleCalls = 0;
    harness.session.handleMessage = async (userMessage: unknown, options: any) => {
      handleCalls++;
      harness.handledTurns.push({ userMessage, options });
      if (handleCalls === 1) {
        oldPendingInputProvider = options.pendingUserInputProvider;
        oldTurnStarted();
        await oldTurnGate;
        await options.callbacks.onRetry(1, 2, {});
        await options.callbacks.onAssistantText('stale tool prelude after clear');
        await options.callbacks.onThinking('stale thinking after clear');
        await options.callbacks.onToolStart('execute_shell', 'stale-tool', {});
        await options.callbacks.onToolEnd('execute_shell', 'stale-tool', 'stale result');
        return { visibleToUser: true, text: 'stale reply after clear' };
      }
      return { visibleToUser: false, text: '' };
    };

    const oldTurn = harness.bot.onMessage({
      topic: 'grp_80', senderId: 'usr8', text: '@usr43 old turn', content: '@usr43 old turn',
      metadata: nativeFeishuMetadata('usr8', 'grp_80'), isGroup: true, seq: 20,
    });
    await oldTurnStartedPromise;
    await harness.bot.onMessage({
      topic: 'grp_80', senderId: 'usr8', text: '/clear', content: '/clear',
      metadata: nativeFeishuMetadata('usr8', 'grp_80'), isGroup: true, seq: 21,
    });
    await harness.bot.onMessage({
      topic: 'grp_80', senderId: 'usr8', text: '@usr43 new turn', content: '@usr43 new turn',
      metadata: nativeFeishuMetadata('usr8', 'grp_80'), isGroup: true, seq: 22,
    });

    assert.equal(oldPendingInputProvider?.(), null);
    assert.equal(harness.bot.messageQueue.get('cc_group:grp_80')?.length, 1);
    releaseOldTurn();
    await oldTurn;

    assert.deepEqual(harness.replies, ['历史已清空']);
    assert.deepEqual(harness.progressEvents, []);
    assert.equal(harness.handledTurns.length, 2);
    assert.match(String(harness.handledTurns[1].userMessage), /new turn/);
    assert.equal(harness.bot.messageQueue.has('cc_group:grp_80'), false);
  });

  test('clear prevents stale subagent feedback from being requeued after failure', async () => {
    const harness = createHarness();
    let feedbackStarted!: () => void;
    let releaseFeedback!: () => void;
    const feedbackStartedPromise = new Promise<void>(resolve => { feedbackStarted = resolve; });
    const feedbackGate = new Promise<void>(resolve => { releaseFeedback = resolve; });
    harness.session.handleRuntimeObservation = async () => {
      feedbackStarted();
      await feedbackGate;
      throw new Error('stale subagent feedback failed after clear');
    };

    const feedback = harness.bot.handleSubAgentFeedback(
      'cc_group:grp_80', 'grp_80', 'usr8', 'old feedback',
      createExecutionScope(createCatsCoMessageEnvelope({ topic: 'grp_80', senderId: 'usr8', text: 'old feedback' })),
    );
    await feedbackStartedPromise;
    await harness.bot.onMessage({
      topic: 'grp_80', senderId: 'usr8', text: '/clear', content: '/clear',
      metadata: nativeFeishuMetadata('usr8', 'grp_80'), isGroup: true, seq: 21,
    });
    releaseFeedback();
    await feedback;

    assert.equal(harness.bot.messageQueue.has('cc_group:grp_80'), false);
    assert.deepEqual(harness.replies, ['历史已清空']);
  });

  test('clear rejects a subagent callback registered by the previous generation', async () => {
    const harness = createHarness();
    const sessionKey = 'cc_group:grp_80';
    harness.bot.registerSubAgentPlatformCallbacks(
      sessionKey,
      'grp_80',
      'usr8',
      createExecutionScope(createCatsCoMessageEnvelope({ topic: 'grp_80', senderId: 'usr8', text: 'parent turn' })),
    );
    const callbacks = (SubAgentManager.getInstance() as any).platformCallbacks.get(sessionKey);
    assert.ok(callbacks?.injectMessage);

    await harness.bot.onMessage({
      topic: 'grp_80', senderId: 'usr8', text: '/clear', content: '/clear',
      metadata: nativeFeishuMetadata('usr8', 'grp_80'), isGroup: true, seq: 21,
    });
    await callbacks.injectMessage('late result from cleared subagent');

    assert.equal(harness.bot.messageQueue.has(sessionKey), false);
    assert.equal(harness.handledTurns.length, 0);
    assert.deepEqual(harness.replies, ['历史已清空']);
  });

  test('clear invalidates an in-flight hydration and lets a newer trigger run', async () => {
    const harness = createHarness();
    let releaseOldHistory!: () => void;
    let oldHistoryStarted!: () => void;
    const oldHistoryStartedPromise = new Promise<void>(resolve => { oldHistoryStarted = resolve; });
    const oldHistoryGate = new Promise<void>(resolve => { releaseOldHistory = resolve; });
    let releaseClearReply!: () => void;
    let clearReplyStarted!: () => void;
    const clearReplyStartedPromise = new Promise<void>(resolve => { clearReplyStarted = resolve; });
    const clearReplyGate = new Promise<void>(resolve => { releaseClearReply = resolve; });
    const fetchedBeforeIds: number[] = [];
    harness.bot.sender.reply = async (_topic: string, text: string) => {
      if (text === '历史已清空') {
        clearReplyStarted();
        await clearReplyGate;
      }
    };
    harness.bot.bot.getAgentContextHistory = async (_topic: string, options: { beforeId: number }) => {
      fetchedBeforeIds.push(options.beforeId);
      if (options.beforeId === 20) {
        oldHistoryStarted();
        await oldHistoryGate;
        return {
          messages: [{
            id: 19,
            seq_id: 19,
            from_uid: 8,
            content: 'must not be injected after clear',
            context_eligible: true,
            context_role: 'user',
            context_reason: 'participant_message',
            agent_uid: 43,
            agent_id: 'usr43',
          }],
          topic_id: 'grp_80',
          agent_uid: 43,
          has_more: false,
          next_before_id: 0,
        };
      }
      return {
        messages: [],
        topic_id: 'grp_80',
        agent_uid: 43,
        has_more: false,
        next_before_id: 0,
      };
    };

    const oldTrigger = harness.bot.onMessage({
      topic: 'grp_80',
      senderId: 'usr8',
      text: '@usr43 old trigger',
      content: '@usr43 old trigger',
      metadata: nativeFeishuMetadata('usr8', 'grp_80'),
      isGroup: true,
      seq: 20,
    });
    await oldHistoryStartedPromise;
    const clear = harness.bot.onMessage({
      topic: 'grp_80',
      senderId: 'usr8',
      text: '/clear',
      content: '/clear',
      metadata: nativeFeishuMetadata('usr8', 'grp_80'),
      isGroup: true,
      seq: 21,
    });
    await clearReplyStartedPromise;
    await harness.bot.onMessage({
      topic: 'grp_80',
      senderId: 'usr8',
      text: '@usr43 new trigger',
      content: '@usr43 new trigger',
      metadata: nativeFeishuMetadata('usr8', 'grp_80'),
      isGroup: true,
      seq: 22,
    });

    releaseOldHistory();
    await oldTrigger;
    releaseClearReply();
    await clear;

    assert.deepEqual(fetchedBeforeIds, [20, 22]);
    assert.deepEqual(harness.injectedContext, []);
    assert.equal(harness.handledTurns.length, 1);
    assert.match(String(harness.handledTurns[0].userMessage), /new trigger/);
  });

  test('group turn uses legacy group session key while preserving actor in scope', async () => {
    const { bot, handledTurns, sessionKeys } = createHarness();

    await (bot as any).onMessage({
      topic: 'grp_80',
      senderId: 'usr7',
      text: '@usr43 看一下',
      content: '@usr43 看一下',
      metadata: canonicalMetadata('usr7', 'grp_80'),
      isGroup: true,
      mentions: ['usr43'],
      memberCount: 3,
      seq: 12,
    });

    assert.deepEqual(sessionKeys, ['cc_group:grp_80']);
    assert.equal(handledTurns.length, 1);
    assert.equal(handledTurns[0].options.sessionRoute.sessionKey, 'cc_group:grp_80');
    assert.equal(handledTurns[0].options.sessionRoute.legacySessionKey, 'cc_group:grp_80');
    assert.equal(handledTurns[0].options.sessionRoute.legacyRestoreKey, 'cc_group:grp_80');
    assert.equal(handledTurns[0].options.sessionRoute.legacyCleanupKey, 'cc_group:grp_80');
    assert.equal(handledTurns[0].options.executionScope.sessionKey, 'cc_group:grp_80');
    assert.equal(handledTurns[0].options.executionScope.legacySessionKey, 'cc_group:grp_80');
    assert.equal(handledTurns[0].options.executionScope.legacyRestoreKey, 'cc_group:grp_80');
    assert.equal(handledTurns[0].options.executionScope.legacyCleanupKey, 'cc_group:grp_80');
    assert.equal(handledTurns[0].options.executionScope.topicType, 'group');
    assert.equal(handledTurns[0].options.executionScope.topicId, 'grp_80');
    assert.equal(handledTurns[0].options.executionScope.actorUserId, 'usr7');
  });

  test('passes server canonical device grants into CatsCompany session turn', async () => {
    const { bot, handledTurns } = createHarness();

    await (bot as any).onMessage({
      topic: 'p2p_7_43',
      senderId: 'usr7',
      text: '读一下本机文件',
      content: '读一下本机文件',
      metadata: metadataWithDeviceGrants('usr7', 'p2p_7_43', [deviceGrant()]),
      isGroup: false,
      seq: 12,
    });

    assert.equal(handledTurns.length, 1);
    assert.equal(handledTurns[0].options.deviceGrants?.length, 1);
    assert.equal(handledTurns[0].options.deviceGrants[0].deviceId, 'alice-laptop');
    assert.deepEqual(handledTurns[0].options.deviceGrants[0].operations, ['read_file', 'send_file']);
  });

  test('passes group device grants into CatsCompany session turn', async () => {
    const { bot, handledTurns } = createHarness();

    await (bot as any).onMessage({
      topic: 'grp_80',
      senderId: 'usr7',
      text: '在我的桌面创建文件夹',
      content: '在我的桌面创建文件夹',
      metadata: metadataWithDeviceGrants('usr7', 'grp_80', [
        deviceGrant({
          sessionKey: expectedCatsCoAuthorizationSessionKey('usr7', 'grp_80'),
          topicId: 'grp_80',
          topicType: 'group',
        }),
      ]),
      isGroup: true,
      memberCount: 2,
      seq: 12,
    });

    assert.equal(handledTurns.length, 1);
    assert.equal(handledTurns[0].options.executionScope.sessionKey, expectedCatsCoHistorySessionKey('usr7', 'grp_80'));
    assert.equal(handledTurns[0].options.executionScope.topicId, 'grp_80');
    assert.equal(handledTurns[0].options.deviceGrants?.length, 1);
    assert.equal(handledTurns[0].options.deviceGrants[0].sessionKey, expectedCatsCoAuthorizationSessionKey('usr7', 'grp_80'));
    assert.equal(handledTurns[0].options.deviceGrants[0].topicId, 'grp_80');
    assert.equal(handledTurns[0].options.deviceGrants[0].actorUserId, 'usr7');
  });

  test('passes actor-scoped group device selection while keeping shared history', async () => {
    const { bot, handledTurns, sessionKeys } = createHarness();

    await (bot as any).onMessage({
      topic: 'grp_80', senderId: 'usr7', text: '读一下本机文件', content: '读一下本机文件',
      metadata: metadataWithDeviceSelection('usr7', 'grp_80', {}),
      isGroup: true, memberCount: 2, seq: 12,
    });

    assert.deepEqual(sessionKeys, ['cc_group:grp_80']);
    assert.equal(handledTurns.length, 1);
    assert.equal(handledTurns[0].options.executionScope.sessionKey, 'cc_group:grp_80');
    assert.equal(handledTurns[0].options.deviceSelection?.sessionKey,
      'session:v2:catscompany:group:grp_80%3Aactor%3Ausr7:agent:usr43');
    assert.equal(handledTurns[0].options.deviceSelection?.selectedDeviceId, 'alice-laptop');
    assert.equal(handledTurns[0].options.deviceGrants?.length, 1);
    assert.equal(handledTurns[0].options.deviceGrants[0].sessionKey,
      handledTurns[0].options.deviceSelection.sessionKey);
  });

  test('drops group device authorization using the shared history key', async () => {
    const { bot, handledTurns, sessionKeys } = createHarness();
    const metadata = metadataWithDeviceSelection('usr7', 'grp_80', { sessionKey: 'cc_group:grp_80' });
    (metadata.catsco_identity as any).device_grants = [deviceGrant({
      sessionKey: 'cc_group:grp_80', topicId: 'grp_80', topicType: 'group',
    })];

    await (bot as any).onMessage({
      topic: 'grp_80', senderId: 'usr7', text: '读一下本机文件', content: '读一下本机文件',
      metadata, isGroup: true, memberCount: 2, seq: 12,
    });

    assert.deepEqual(sessionKeys, ['cc_group:grp_80']);
    assert.equal(handledTurns.length, 1);
    assert.deepEqual(handledTurns[0].options.deviceGrants, []);
    assert.equal(handledTurns[0].options.deviceSelection, undefined);
  });

  test('passes server canonical device selection into CatsCompany session turn', async () => {
    const { bot, handledTurns } = createHarness();

    await (bot as any).onMessage({
      topic: 'p2p_7_43',
      senderId: 'usr7',
      text: '读一下本机文件',
      content: '读一下本机文件',
      metadata: metadataWithDeviceSelection('usr7', 'p2p_7_43', {
        selectionSource: 'explicit_mention',
      }),
      isGroup: false,
      seq: 12,
    });

    assert.equal(handledTurns.length, 1);
    assert.equal(handledTurns[0].options.deviceSelection?.status, 'selected');
    assert.equal(handledTurns[0].options.deviceSelection?.selectionSource, 'explicit_mention');
    assert.equal(handledTurns[0].options.deviceSelection?.selectedDeviceId, 'alice-laptop');
    assert.equal(handledTurns[0].options.deviceSelection?.selectedDeviceDisplayName, 'Alice Laptop');
    assert.equal(handledTurns[0].options.deviceSelection?.selectedDeviceBodyId, 'body-device');
    assert.deepEqual(handledTurns[0].options.deviceSelection?.selectedDeviceOperations, ['read_file', 'send_file']);
  });

  test('drops device selection that does not match the canonical execution scope', async () => {
    const { bot, handledTurns } = createHarness();

    await (bot as any).onMessage({
      topic: 'p2p_7_43',
      senderId: 'usr7',
      text: '读一下本机文件',
      content: '读一下本机文件',
      metadata: metadataWithDeviceSelection('usr7', 'p2p_7_43', {
        actorUserId: 'usr8',
      }),
      isGroup: false,
      seq: 12,
    });

    assert.equal(handledTurns.length, 1);
    assert.equal(handledTurns[0].options.deviceSelection, undefined);
  });

  test('drops device grants that do not match the canonical execution scope', async () => {
    const { bot, handledTurns } = createHarness();

    await (bot as any).onMessage({
      topic: 'p2p_7_43',
      senderId: 'usr7',
      text: '读一下本机文件',
      content: '读一下本机文件',
      metadata: metadataWithDeviceGrants('usr7', 'p2p_7_43', [
        deviceGrant({ actorUserId: 'usr8' }),
        deviceGrant({ agentBodyId: 'body-other' }),
      ]),
      isGroup: false,
      seq: 12,
    });

    assert.equal(handledTurns.length, 1);
    assert.deepEqual(handledTurns[0].options.deviceGrants, []);
  });

  test('forwards a trusted Artifact context ref only through current turn options', async () => {
    const { bot, handledTurns } = createHarness();
    const ref = `acr_${'a'.repeat(43)}`;
    const metadata = {
      ...canonicalMetadata('usr7', 'p2p_7_43'),
      artifact_context_ref: ref,
    };

    await (bot as any).onMessage({
      topic: 'p2p_7_43',
      senderId: 'usr7',
      text: '分析这些',
      content: '分析这些',
      metadata,
      isGroup: false,
      seq: 12,
    });

    assert.equal(handledTurns.length, 1);
    assert.equal(handledTurns[0].options.artifactContextRef, ref);
    assert.equal('artifactContextRef' in handledTurns[0].options.executionScope, false);
    assert.doesNotMatch(JSON.stringify(handledTurns[0].userMessage), /acr_[A-Za-z0-9_-]{43}/);
  });

  test('forwards a trusted Artifact task ref only through current turn options', async () => {
    const { bot, handledTurns } = createHarness();
    const ref = `atr_${'t'.repeat(43)}`;
    const metadata = {
      ...canonicalMetadata('usr7', 'p2p_7_43'),
      artifact_task_ref: ref,
    };

    await (bot as any).onMessage({
      topic: 'p2p_7_43',
      senderId: 'usr7',
      text: '来自「项目风险台账」：分析选中的风险',
      content: '来自「项目风险台账」：分析选中的风险',
      metadata,
      isGroup: false,
      seq: 12,
    });

    assert.equal(handledTurns.length, 1);
    assert.equal(handledTurns[0].options.artifactTaskRef, ref);
    assert.equal('artifactTaskRef' in handledTurns[0].options.executionScope, false);
    assert.doesNotMatch(JSON.stringify(handledTurns[0].userMessage), /atr_[A-Za-z0-9_-]{43}/);
  });

  test('executes a replayed Artifact task ref only once', async () => {
    const { bot, handledTurns } = createHarness();
    const ref = `atr_${'r'.repeat(43)}`;
    const message = {
      topic: 'p2p_7_43',
      senderId: 'usr7',
      text: '来自「项目风险台账」：分析选中的风险',
      content: '来自「项目风险台账」：分析选中的风险',
      metadata: {
        ...canonicalMetadata('usr7', 'p2p_7_43'),
        artifact_task_ref: ref,
      },
      isGroup: false,
      seq: 12,
    };

    await (bot as any).onMessage(message);
    await (bot as any).onMessage({ ...message, seq: 12 });

    assert.equal(handledTurns.length, 1);
    assert.equal(handledTurns[0].options.artifactTaskRef, ref);
  });

  test('deduplicates an Artifact task replay while its first turn is still running', async () => {
    const harness = createHarness();
    const ref = `atr_${'s'.repeat(43)}`;
    let releaseTurn!: () => void;
    let turnStarted!: () => void;
    const turnStartedPromise = new Promise<void>(resolve => { turnStarted = resolve; });
    const turnGate = new Promise<void>(resolve => { releaseTurn = resolve; });
    harness.session.handleMessage = async (userMessage: unknown, options: any) => {
      harness.handledTurns.push({ userMessage, options });
      turnStarted();
      await turnGate;
      return { visibleToUser: false, text: '' };
    };
    const message = {
      topic: 'p2p_7_43',
      senderId: 'usr7',
      text: '来自「项目风险台账」：分析选中的风险',
      content: '来自「项目风险台账」：分析选中的风险',
      metadata: {
        ...canonicalMetadata('usr7', 'p2p_7_43'),
        artifact_task_ref: ref,
      },
      isGroup: false,
      seq: 12,
    };

    const first = (harness.bot as any).onMessage(message);
    await turnStartedPromise;
    await (harness.bot as any).onMessage({ ...message, seq: 12 });
    assert.equal(harness.handledTurns.length, 1);

    releaseTurn();
    await first;
    assert.equal(harness.handledTurns.length, 1);
  });

  test('keeps ordinary queued input out of an active Artifact task turn', async () => {
    const harness = createHarness();
    const taskRef = `atr_${'u'.repeat(43)}`;
    const taskStatuses: any[] = [];
    let releaseTaskTurn!: () => void;
    let taskTurnStarted!: () => void;
    const taskTurnStartedPromise = new Promise<void>(resolve => { taskTurnStarted = resolve; });
    const taskTurnGate = new Promise<void>(resolve => { releaseTaskTurn = resolve; });
    let pendingInputProvider: (() => unknown) | undefined;

    harness.bot.sender.sendTaskStatus = async (_topic: string, status: any) => {
      taskStatuses.push(status);
    };
    harness.session.handleMessage = async (userMessage: unknown, options: any) => {
      harness.handledTurns.push({ userMessage, options });
      if (harness.handledTurns.length === 1) {
        pendingInputProvider = options.pendingUserInputProvider;
        taskTurnStarted();
        await taskTurnGate;
      }
      return { visibleToUser: false, text: '' };
    };

    const taskTurn = harness.bot.onMessage({
      topic: 'p2p_7_43',
      senderId: 'usr7',
      text: '来自「项目风险台账」：分析选中的风险',
      content: '来自「项目风险台账」：分析选中的风险',
      metadata: {
        ...canonicalMetadata('usr7', 'p2p_7_43'),
        artifact_task_ref: taskRef,
      },
      isGroup: false,
      seq: 12,
    });
    await taskTurnStartedPromise;

    await harness.bot.onMessage({
      topic: 'p2p_7_43',
      senderId: 'usr7',
      text: '顺便再检查一下普通风险项',
      content: '顺便再检查一下普通风险项',
      metadata: canonicalMetadata('usr7', 'p2p_7_43'),
      isGroup: false,
      seq: 13,
    });

    assert.equal(pendingInputProvider?.(), null);
    const queued = harness.bot.messageQueue.get(expectedCatsCoHistorySessionKey('usr7', 'p2p_7_43'));
    assert.equal(queued?.length, 1);
    assert.equal(queued?.[0].artifactTaskRef, undefined);

    releaseTaskTurn();
    await taskTurn;
    await Promise.all(Array.from(harness.bot.taskStatusTasks?.values?.() || []));

    assert.equal(harness.handledTurns.length, 2);
    assert.equal(harness.handledTurns[0].options.artifactTaskRef, taskRef);
    assert.equal(harness.handledTurns[1].options.artifactTaskRef, undefined);
    assert.equal('artifactTaskRef' in harness.handledTurns[1].options.executionScope, false);
    assert.match(String(harness.handledTurns[1].userMessage), /普通风险项/);
    assert.equal(harness.bot.messageQueue.has(expectedCatsCoHistorySessionKey('usr7', 'p2p_7_43')), false);

    const taskRunIDs = new Set(taskStatuses
      .filter(status => status.artifact_task_ref === taskRef)
      .map(status => status.run_id));
    const ordinaryRunIDs = new Set(taskStatuses
      .filter(status => !status.artifact_task_ref)
      .map(status => status.run_id));
    assert.equal(taskRunIDs.size, 1);
    assert.equal(ordinaryRunIDs.size, 1);
    assert.notEqual([...taskRunIDs][0], [...ordinaryRunIDs][0]);
  });

  test('does not merge queued CatsCo group input from another actor into the current actor scope', () => {
    const { bot } = createHarness();
    const aliceScope = createExecutionScope(createCatsCoMessageEnvelope({
      topic: 'grp_80',
      isGroup: true,
      senderId: 'alice',
      text: 'alice asks',
      metadata: canonicalMetadata('alice', 'grp_80'),
      botUid: 'usr43',
    }));
    const bobScope = createExecutionScope(createCatsCoMessageEnvelope({
      topic: 'grp_80',
      isGroup: true,
      senderId: 'bob',
      text: 'bob asks',
      metadata: canonicalMetadata('bob', 'grp_80'),
      botUid: 'usr43',
    }));

    assert.equal(aliceScope.sessionKey, bobScope.sessionKey);

    bot.messageQueue.set(bobScope.sessionKey, [{
      userMessage: 'bob follow-up',
      topic: 'grp_80',
      senderId: 'bob',
      seq: 13,
      executionScope: bobScope,
      receivedAt: Date.now(),
      source: 'user',
    }]);

    assert.equal((bot as any).consumeQueuedUserInput(aliceScope.sessionKey, aliceScope), null);
    assert.equal(bot.messageQueue.get(bobScope.sessionKey)?.length, 1);

    const pendingForBob = (bot as any).consumeQueuedUserInput(bobScope.sessionKey, bobScope);
    assert.equal(pendingForBob.content, 'bob follow-up');
    assert.equal(bot.messageQueue.has(bobScope.sessionKey), false);
  });

  test('keeps a queued Artifact task for its own run instead of merging it into active input', () => {
    const { bot } = createHarness();
    const scope = createExecutionScope(createCatsCoMessageEnvelope({
      topic: 'p2p_7_43',
      senderId: 'usr7',
      text: 'first',
      metadata: canonicalMetadata('usr7', 'p2p_7_43'),
      botUid: 'usr43',
    }));
    const taskRef = `atr_${'q'.repeat(43)}`;

    bot.messageQueue.set(scope.sessionKey, [{
      userMessage: '来自「项目风险台账」：生成处理方案',
      topic: 'p2p_7_43',
      senderId: 'usr7',
      seq: 13,
      executionScope: scope,
      artifactTaskRef: taskRef,
      receivedAt: Date.now(),
      source: 'user',
    }]);

    assert.equal((bot as any).consumeQueuedUserInput(scope.sessionKey, scope), null);
    assert.equal(bot.messageQueue.get(scope.sessionKey)?.[0].artifactTaskRef, taskRef);
  });

  test('preserves device grants when queued CatsCompany user input is merged', () => {
    const { bot } = createHarness();
    const scope = createExecutionScope(createCatsCoMessageEnvelope({
      topic: 'p2p_7_43',
      senderId: 'usr7',
      text: 'first',
      metadata: canonicalMetadata('usr7', 'p2p_7_43'),
      botUid: 'usr43',
    }));

    bot.messageQueue.set(scope.sessionKey, [{
      userMessage: '补充读取文件',
      topic: 'p2p_7_43',
      senderId: 'usr7',
      seq: 13,
      executionScope: scope,
      deviceGrants: [deviceGrant()],
      receivedAt: Date.now(),
      source: 'user',
    }]);

    const pending = (bot as any).consumeQueuedUserInput(scope.sessionKey, scope);
    assert.equal(typeof pending, 'object');
    assert.equal(pending.content, '补充读取文件');
    assert.equal(pending.deviceGrants.length, 1);
    assert.equal(pending.deviceGrants[0].deviceId, 'alice-laptop');
  });

  for (const lists of [[['old'],['new']],[['old'],[]],[[],['new']],[['old'],undefined]] as const) {
    test(`takes newest queued device list including empty: ${JSON.stringify(lists)}`, () => {
      const {bot}=createHarness();
      const scope=createExecutionScope(createCatsCoMessageEnvelope({topic:'p2p_7_43',senderId:'usr7',text:'update',metadata:canonicalMetadata('usr7','p2p_7_43'),botUid:'usr43'}));
      bot.messageQueue.set(scope.sessionKey,lists.map((ids,index)=>({
        userMessage:'update '+index,topic:'p2p_7_43',senderId:'usr7',seq:13+index,
        executionScope:scope,deviceGrants:ids?.map(id=>deviceGrant({grantId:id})),receivedAt:Date.now()+index,source:'user',
      })));
      const pending=(bot as any).consumeQueuedUserInput(scope.sessionKey,scope);
      const expected=lists[1]===undefined?lists[0]:lists[1];
      assert.deepEqual(pending.deviceGrants.map((grant:any)=>grant.grantId),expected);
    });
  }

  test('merges Skill connector grants across a queued CatsCompany batch', () => {
    const { bot } = createHarness();
    const scope = createExecutionScope(createCatsCoMessageEnvelope({
      topic: 'p2p_7_43',
      senderId: 'usr7',
      text: 'first',
      metadata: canonicalMetadata('usr7', 'p2p_7_43'),
      botUid: 'usr43',
    }));

    bot.messageQueue.set(scope.sessionKey, [{
      userMessage: '先读石墨',
      topic: 'p2p_7_43',
      senderId: 'usr7',
      seq: 13,
      executionScope: scope,
      skillConnectorGrants: [skillConnectorGrant('shimo', 'catsco/shimo-reader', 'token-1')],
      receivedAt: Date.now(),
      source: 'user',
    }, {
      userMessage: '再读第二张表',
      topic: 'p2p_7_43',
      senderId: 'usr7',
      seq: 14,
      executionScope: scope,
      skillConnectorGrants: [
        skillConnectorGrant('shimo', 'catsco/shimo-reader', 'token-2'),
        skillConnectorGrant('shimo', 'catsco/project-table', 'token-3'),
      ],
      receivedAt: Date.now() + 1,
      source: 'user',
    }]);

    const pending = (bot as any).consumeQueuedUserInput(scope.sessionKey, scope);
    assert.equal(typeof pending, 'object');
    // The second message refreshes shimo-reader and adds project-table; the
    // first message's grant must not win merely because it arrived earlier.
    assert.deepEqual(
      pending.skillConnectorGrants.map((grant: any) => [grant.skillId, grant.actorToken]),
      [['catsco/shimo-reader', 'token-2'], ['catsco/project-table', 'token-3']],
    );
  });

  test('batches only a FIFO prefix of matching sidebar Apps and senders', () => {
    const { bot } = createHarness();
    const topic = 'p2p_7_43';
    const scope = createExecutionScope(createCatsCoMessageEnvelope({
      topic, senderId: 'usr7', text: 'first', metadata: canonicalMetadata('usr7', topic), botUid: 'usr43',
    }));
    const a = 'app-a';
    const b = 'app-b';
    const add = (seq: number, id?: string, senderId = 'usr7') => ({
      userMessage: `input ${seq}`, topic, senderId, seq, sidebarArtifact: id ? { id, title: id } : undefined, source: 'user', receivedAt: seq,
    });
    const queue = [add(1, a), add(2, a), add(3, b), add(4, a), add(5), add(6, undefined, 'usr8'), add(7)];
    bot.messageQueue.set(scope.sessionKey, queue);
    const take = (current?: string, senderId = 'usr7') => bot.consumeQueuedUserInput(
      scope.sessionKey, scope, undefined, undefined, undefined, { sidebarArtifact: current ? { id: current, title: current } : undefined, senderId },
    );
    assert.equal(take(), null);
    assert.equal(take(a, 'usr8'), null);
    const merged = take(a);
    assert.equal(merged.artifactContextRef, undefined);
    assert.match(merged.content, /input 1[\s\S]*input 2/);
    assert.doesNotMatch(merged.content, /acr_|input [34567]/);
    assert.deepEqual(bot.messageQueue.get(scope.sessionKey), queue.slice(2));
    assert.equal(take(a), null); // Do not skip B to merge the later A.
    assert.match(take(b).content, /input 3/);
    assert.match(take(a).content, /input 4/);
    assert.match(take().content, /input 5/);
    assert.equal(take(), null); // Fallback scope may be missing; sender still gates.
    assert.match(take(undefined, 'usr8').content, /input 6/);
    assert.match(take().content, /input 7/);
    assert.equal(bot.messageQueue.has(scope.sessionKey), false);
  });

  test('preserves latest device selection when queued CatsCompany user input is merged', () => {
    const { bot } = createHarness();
    const scope = createExecutionScope(createCatsCoMessageEnvelope({
      topic: 'p2p_7_43',
      senderId: 'usr7',
      text: 'first',
      metadata: canonicalMetadata('usr7', 'p2p_7_43'),
      botUid: 'usr43',
    }));

    const selection = {
      kind: 'user_device_selection',
      source: 'catscompany',
      status: 'selected',
      sessionKey: scope.sessionKey,
      topicId: scope.topicId,
      topicType: scope.topicType,
      actorUserId: scope.actorUserId,
      agentId: scope.agentId,
      identityTrust: 'server_canonical',
      selectedDeviceId: 'alice-laptop',
      selectedDeviceDisplayName: 'Alice Laptop',
    };

    bot.messageQueue.set(scope.sessionKey, [{
      userMessage: '补充读取文件',
      topic: 'p2p_7_43',
      senderId: 'usr7',
      seq: 13,
      executionScope: scope,
      deviceSelection: selection,
      receivedAt: Date.now(),
      source: 'user',
    }]);

    const pending = (bot as any).consumeQueuedUserInput(scope.sessionKey, scope);
    assert.equal(typeof pending, 'object');
    assert.equal(pending.content, '补充读取文件');
    assert.equal(pending.deviceSelection.selectedDeviceId, 'alice-laptop');
  });

  test('ignores legacy Artifact page metadata instead of forwarding it into a turn', async () => {
    const { bot, handledTurns } = createHarness();
    const sentinel = 'LEGACY_ARTIFACT_PAGE_SENTINEL_7f31c2';
    const metadata = {
      ...canonicalMetadata('usr7', 'p2p_7_43'),
      artifact_context: {
        contract_version: 'catsco.artifact-context.v1',
        id: 'lesson-game',
        agent_uid: '43',
        title: 'Lesson game',
        kind: 'mini_app',
        url: 'https://agent-43.artifacts.catsco.fun/artifacts/lesson-game/latest/',
        topic_id: 'p2p_7_43',
        currently_visible: true,
        displayed_version: 2,
        latest_version: 3,
        page_context: {
          contract_version: 'catsco.artifact-page-context.v1',
          observed_at: '2026-08-14T03:00:00Z',
          selected_text: sentinel,
          semantic_context: { note: sentinel },
        },
      },
      artifact_page_context: {
        contract_version: 'catsco.artifact-page-context.v1',
        observed_at: '2026-08-14T03:00:00Z',
        selected_text: sentinel,
      },
    };

    await bot.onMessage({
      topic: 'p2p_7_43',
      senderId: 'usr7',
      text: '分析右边这些',
      content: '分析右边这些',
      metadata,
      isGroup: false,
      seq: 31,
    });

    assert.equal(handledTurns.length, 1);
    assert.equal(Object.prototype.hasOwnProperty.call(handledTurns[0].options, 'artifactContext'), false);
    assert.equal(JSON.stringify(handledTurns[0].options).includes(sentinel), false);
  });
});

describe('CatsCo input receipts', () => {
  const message = (text: string, seq: number) => ({
    topic: 'p2p_7_43', senderId: 'usr7', text, content: text, isGroup: false, seq,
    metadata: canonicalMetadata('usr7', 'p2p_7_43'),
  });

  for (const status of ['failed', 'skipped']) {
    test(`records accepted input before a ${status} restore without creating a session`, async () => {
      const h = createHarness({ existingSession: false });
      h.bot.ensureCloudSessionRestored = async () => {
        assert.equal(h.receipts.length, 1, 'receipt must precede the restore await');
        assert.deepEqual(h.sessionKeys, []);
        return { status, restoredMessages: 0, fetchedMessages: 0, compressed: false };
      };
      await h.bot.onMessage(message('  preserve original input\nplease  ', 51));
      assert.deepEqual(h.receipts, [{ content: '  preserve original input\nplease  ', metadata: {
        source: 'catscompany', messageId: '51', senderId: 'usr7', attachments: [],
      } }]);
      assert.deepEqual(h.sessionKeys, []);
      assert.deepEqual(h.handledTurns, []);
    });
  }

  test('receipt-only logging retains the route key and Agent identity on failed recovery', async () => {
    const h = createHarness({ existingSession: false, restoreStatus: 'failed' });
    const loggers: any[] = [];
    const manager = new MessageSessionManager({} as any, 'catscompany');
    h.bot.sessionManager = manager;
    h.bot.createInputReceiptLogger = (key: string, route: any) => {
      const logger = (CatsCompanyBot.prototype as any).createInputReceiptLogger.call(h.bot, key, route);
      loggers.push(logger);
      return logger;
    };
    const text = `failed restore receipt ${Date.now()}`;
    try {
      await h.bot.onMessage({ ...message(text, 52),
        metadata: canonicalMetadata('usr7', 'p2p_7_43', '43', 'receipt-body'),
      });
    } finally {
      await manager.destroy();
    }
    const entries = fs.readFileSync(loggers[0].getLogFilePath(), 'utf8').trim().split('\n').map(line => JSON.parse(line));
    const receipt = entries.find(entry => entry.event?.type === 'input_received' && entry.event.text === text);
    assert.ok(receipt);
    assert.equal(receipt.session_id, expectedCatsCoHistorySessionKey('usr7', 'p2p_7_43'));
    assert.equal(receipt.session_type, 'catscompany');
    assert.deepEqual(receipt.agent_identity, {
      agent_id: 'usr43', agent_body_id: 'receipt-body', trust: 'server_canonical', source: 'metadata.catsco_identity',
    });
    assert.deepEqual(h.sessionKeys, []);
  });

  test('retains accepted input when stop interrupts a pending restore', async () => {
    const h = createHarness({ existingSession: false });
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    h.bot.ensureCloudSessionRestored = async () => {
      assert.equal(h.receipts.length, 1);
      await gate;
      return { status: 'restored', restoredMessages: 1, fetchedMessages: 1, compressed: false };
    };
    const pending = h.bot.onMessage(message('accepted before stop', 53));
    assert.equal(h.receipts.length, 1);
    await h.bot.onMessage(message('/stop', 54));
    release();
    await pending;
    assert.equal(h.receipts.length, 1);
    assert.equal(h.receipts[0].content, 'accepted before stop');
    assert.deepEqual(h.sessionKeys, []);
    assert.deepEqual(h.handledTurns, []);
  });

  test('records unknown slash input while filtering built-in commands and passive acknowledgements', async () => {
    const h = createHarness({ busy: true });
    await h.bot.onMessage(message('/unknown do the task', 55));
    await h.bot.onMessage(message('/clear', 56));
    await h.bot.onMessage(message('谢谢', 57));
    assert.equal(h.receipts.length, 1);
    assert.equal(h.receipts[0].content, '/unknown do the task');
  });

  for (const source of ['service_run_receipt', 'subagent_feedback']) {
    test(`drains ${source} as a runtime observation with distinct attribution`, async () => {
      const h = createHarness({ busy: true });
      const key = expectedCatsCoHistorySessionKey('usr7', 'p2p_7_43');
      if (source === 'service_run_receipt') {
        h.bot.enqueueServiceRunReceiptTurn(key, 'p2p_7_43', 'usr7', 'service completed');
      } else {
        h.bot.enqueueSubAgentFeedback(key, 'p2p_7_43', 'usr7', 'child completed');
      }
      h.session.setBusy(false);
      try {
        await h.bot.drainMessageQueue(key);
        assert.equal(h.handledTurns.length, 0);
        assert.equal(h.runtimeTurns.length, 1);
        assert.equal(h.runtimeTurns[0].options.source,
          source === 'service_run_receipt' ? 'service_run_receipt' : 'subagent_result');
        assert.equal(h.runtimeTurns[0].observation, source === 'service_run_receipt' ? 'service completed' : 'child completed');
        assert.deepEqual(h.receipts, []);
      } finally {
        SubAgentManager.getInstance().unregisterPlatformCallbacks(key);
      }
    });

    test(`stops user batching at ${source} and leaves later user input queued`, async () => {
      const h = createHarness({ busy: true });
      await h.bot.onMessage(message('before runtime', 60));
      const key = h.sessionKeys[0];
      const scope = h.bot.messageQueue.get(key)[0].executionScope;
      if (source === 'service_run_receipt') {
        h.bot.enqueueServiceRunReceiptTurn(key, 'p2p_7_43', 'usr7', 'service completed');
      } else {
        h.bot.enqueueSubAgentFeedback(key, 'p2p_7_43', 'usr7', 'child completed', scope);
      }
      await h.bot.onMessage(message('after runtime', 61));
      const first = h.bot.consumeQueuedUserInput(key, scope);
      assert.deepEqual(first.transcriptInputIds, ['receipt-1']);
      assert.match(first.content, /before runtime/);
      assert.doesNotMatch(first.content, /completed|after runtime/);
      assert.deepEqual(h.bot.messageQueue.get(key).map((item: any) => item.source), [source, 'user']);
      assert.equal(h.bot.consumeQueuedUserInput(key, scope), null);
      h.session.setBusy(false);
      try {
        await h.bot.drainMessageQueue(key);
        assert.equal(h.runtimeTurns.length, 1);
        assert.equal(h.handledTurns.length, 1);
        assert.deepEqual(h.handledTurns[0].options.transcriptInputIds, ['receipt-2']);
        assert.match(String(h.handledTurns[0].userMessage), /after runtime/);
        assert.equal(h.receipts.length, 2);
      } finally {
        SubAgentManager.getInstance().unregisterPlatformCallbacks(key);
      }
    });
  }

  test('records complete text and attachment references before a failed download', async () => {
    const h = createHarness();
    const text = `  original task\n${'detail '.repeat(2000)}  `;
    h.bot.sender.downloadFile = async () => {
      assert.equal(h.receipts.length, 1, 'receipt must precede download');
      return null;
    };
    try {
      await h.bot.onMessage({ ...message(text, 41), content_blocks: [
        { type: 'text', text },
        { type: 'file', payload: { name: 'source.txt', url: '/uploads/source.txt' } },
      ] });
      assert.deepEqual(h.receipts, [{ content: text, metadata: {
        source: 'catscompany', messageId: '41', senderId: 'usr7',
        attachments: [{ name: 'source.txt', type: 'file', url: '/uploads/source.txt' }],
      } }]);
      assert.deepEqual(h.handledTurns[0].options.transcriptInputIds, ['receipt-1']);
      assert.match(String(h.handledTurns[0].userMessage), /未能下载/);
    } finally {
      SubAgentManager.getInstance().unregisterPlatformCallbacks(h.sessionKeys[0]);
    }
  });

  test('keeps every receipt through merge and restores original entries once at the queue head', async () => {
    const h = createHarness({ busy: true });
    await h.bot.onMessage(message('second in source order', 22));
    await h.bot.onMessage(message('first in source order', 21));
    const key = h.sessionKeys[0];
    const original = [...h.bot.messageQueue.get(key)];
    const pending = h.bot.consumeQueuedUserInput(key, original[0].executionScope);
    assert.deepEqual(pending.transcriptInputIds, ['receipt-2', 'receipt-1']);
    assert.ok(pending.content.indexOf('first in source order') < pending.content.indexOf('second in source order'));
    assert.equal(h.bot.messageQueue.has(key), false);
    await h.bot.onMessage(message('later arrival', 23));
    const later = h.bot.messageQueue.get(key)[0];
    pending.onRejected();
    pending.onRejected();
    assert.deepEqual(h.bot.messageQueue.get(key), [...original, later]);
    assert.strictEqual(h.bot.messageQueue.get(key)[0], original[0]);
    h.session.setBusy(false);
    try {
      await h.bot.drainMessageQueue(key);
      assert.deepEqual(h.handledTurns.map(turn => turn.options.transcriptInputIds), [
        ['receipt-1'], ['receipt-2'], ['receipt-3'],
      ]);
      assert.equal(h.receipts.length, 3, 'restoring and draining must reuse arrival receipts');
    } finally {
      SubAgentManager.getInstance().unregisterPlatformCallbacks(key);
    }
  });

  for (const boundary of ['stop', 'clear', 'shutdown']) {
    test(`does not restore rejected pending input after ${boundary}`, async () => {
      const h = createHarness({ busy: true });
      await h.bot.onMessage(message('accepted follow-up', 20));
      const key = h.sessionKeys[0];
      const pending = h.bot.consumeQueuedUserInput(key, h.bot.messageQueue.get(key)[0].executionScope);
      assert.deepEqual(pending.transcriptInputIds, ['receipt-1']);
      if (boundary === 'shutdown') h.bot.shuttingDown = true;
      else await h.bot.onMessage(message(`/${boundary}`, 21));
      pending.onRejected();
      assert.equal(h.bot.messageQueue.has(key), false);
      assert.equal(h.receipts.length, 1, 'control boundaries must retain the arrival receipt');
    });
  }

  test('leaves synthetic subagent feedback outside user receipts', async () => {
    const h = createHarness({ busy: true });
    await h.bot.handleSubAgentFeedback('cc_user:usr7', 'p2p_7_43', 'usr7', '[子agent1 已完成]\n结果摘要：done');
    assert.deepEqual(h.receipts, []);
  });
});
