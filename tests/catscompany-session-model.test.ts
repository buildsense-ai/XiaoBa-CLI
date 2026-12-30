import * as assert from 'node:assert';
import { describe, test } from 'node:test';
import {
  pullCloudConversationModelSelection,
  pullLegacyCloudBotModelSelection,
} from '../src/bot-definition/cloud-client';
import {
  buildConversationModelServices,
  conversationTopicIdFromEnvelope,
  sessionModelConfigSignature,
  shouldApplyConversationModelSelection,
} from '../src/catscompany/session-model';
import { MessageSessionManager } from '../src/core/message-session-manager';
import { CatsCompanyBot } from '../src/catscompany';

const BASE_CONFIG = {
  apiKey: 'sk-test',
  apiUrl: 'https://relay.example/v1',
  catsCoRelay: true,
  provider: 'openai' as const,
  model: 'deepseek-flash',
  openaiApiMode: 'responses' as const,
  contextWindowTokens: 1_000_000,
  reasoningEffort: 'high' as const,
};

function fakeServices(model = 'deepseek-flash', overrides: Record<string, unknown> = {}): any {
  const config = { ...BASE_CONFIG, model, ...overrides };
  return {
    aiService: {
      getConfig: () => ({ ...config }),
      isToolCallingSupported: () => true,
    },
    toolManager: {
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

function conversationSelection(overrides: Record<string, unknown> = {}): any {
  return {
    topicId: 'p2p_7_43#bot:session-2',
    source: 'conversation',
    sessionModelSwitchingEnabled: true,
    conversationOverride: true,
    conversationRevision: 3,
    selection: {
      kind: 'catalog',
      modelId: 'gpt-6.2-sol',
      revision: 3,
      contextWindowTokens: 256_000,
      reasoningEffort: 'medium',
      catalogRuntime: {
        catalogModelId: 'gpt-6.2-sol',
        model: 'gpt-6.2-sol',
        provider: 'openai',
        contextWindowTokens: 256_000,
        openaiApiMode: 'responses',
        capabilities: { vision: true, toolCalling: true, streaming: true },
      },
    },
    ...overrides,
  };
}

function fakeResponse(status: number, body?: unknown): any {
  return {
    status,
    ok: status >= 200 && status < 300,
    text: async () => (body === undefined ? '' : JSON.stringify(body)),
  };
}

describe('CatsCo conversation session model', () => {
  test('reads the per-conversation model endpoint and validates identity/topic', async () => {
    let requestedUrl = '';
    let authorization = '';
    const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
      requestedUrl = String(input);
      authorization = String((init?.headers as Record<string, string>)?.Authorization || '');
      return fakeResponse(200, {
        uid: '43',
        topic_id: 'p2p_7_43#bot:session-2',
        configured: true,
        source: 'conversation',
        session_model_switching_enabled: true,
        conversation_override: true,
        conversation_revision: 3,
        desired: {
          kind: 'catalog',
          model_id: 'gpt-6.2-sol',
          reasoning_effort: 'medium',
          revision: 3,
          context_window_tokens: 256_000,
          runtime: {
            catalogModelId: 'gpt-6.2-sol',
            model: 'gpt-6.2-sol',
            provider: 'openai',
            contextWindowTokens: 256_000,
            openaiApiMode: 'responses',
            vision: true,
            toolCalling: true,
            streaming: true,
          },
        },
      });
    }) as typeof fetch;


    let calls = 0;
    const fallback = await pullCloudConversationModelSelection({
      botId: '43',
      topicId: 'p2p_7_43',
      auth: { apiKey: 'sk-test', httpBaseUrl: 'https://cats.example', serverUrl: 'wss://cats.example/ws' },
      fetchImpl: (async (url: string | URL | Request) => {
        calls += 1;
        if (String(url).includes('/api/bot/conversation-model')) return fakeResponse(404);
        return fakeResponse(200, {
          uid: '43',
          configured: true,
          desired: { kind: 'catalog', model_id: 'deepseek-flash', reasoning_effort: 'high', revision: 4 },
        });
      }) as typeof fetch,
    });
    assert.equal(calls, 2);
    assert.equal(fallback?.source, 'bot');
    assert.equal(fallback?.sessionModelSwitchingEnabled, false);
    assert.equal(fallback?.selection?.modelId, 'deepseek-flash');
    assert.equal(fallback?.selection?.revision, 4);
    const result = await pullCloudConversationModelSelection({
      botId: '43',
      topicId: 'p2p_7_43#bot:session-2',
      auth: { apiKey: 'sk-test', httpBaseUrl: 'https://cats.example', serverUrl: 'wss://cats.example/ws' },
      fetchImpl,
      timeoutMs: 1000,
    });
    assert.match(requestedUrl, /\/api\/bot\/conversation-model\?topic_id=p2p_7_43%23bot%3Asession-2$/);
    assert.equal(authorization, 'ApiKey sk-test');
    assert.equal(result?.source, 'conversation');
    assert.equal(result?.sessionModelSwitchingEnabled, true);
    assert.equal(result?.conversationRevision, 3);
    assert.equal(result?.selection?.modelId, 'gpt-6.2-sol');
    assert.equal(result?.selection?.reasoningEffort, 'medium');
    assert.equal(result?.selection?.contextWindowTokens, 256_000);
    assert.equal(result?.selection?.catalogRuntime?.model, 'gpt-6.2-sol');
    assert.equal(result?.selection?.catalogRuntime?.openaiApiMode, 'responses');

    await assert.rejects(
      () => pullCloudConversationModelSelection({
        botId: '43',
        topicId: 'p2p_7_43',
        auth: { apiKey: 'sk-test', httpBaseUrl: 'https://cats.example', serverUrl: 'wss://cats.example/ws' },
        fetchImpl: (async () => fakeResponse(200, { uid: '999', topic_id: 'p2p_7_43' })) as typeof fetch,
      }),
      /invalid conversation model identity/,
    );
    await assert.rejects(
      () => pullCloudConversationModelSelection({
        botId: '43',
        topicId: 'p2p_7_43',
        auth: { apiKey: 'sk-test', httpBaseUrl: 'https://cats.example', serverUrl: 'wss://cats.example/ws' },
        fetchImpl: (async () => fakeResponse(200, {
          uid: '43', topic_id: 'p2p_7_99', configured: true,
          desired: { kind: 'catalog', model_id: 'deepseek-flash', revision: 1 },
        })) as typeof fetch,
      }),
      /invalid conversation model topic/,
    );
  });

  test('old cats 404 falls back without breaking legacy model config', async () => {
    const missing = await pullCloudConversationModelSelection({
      botId: '43',
      topicId: 'p2p_7_43',
      auth: { apiKey: 'sk-test', httpBaseUrl: 'https://cats.example', serverUrl: 'wss://cats.example/ws' },
      fetchImpl: (async () => fakeResponse(404)) as typeof fetch,
    });
    assert.equal(missing, undefined);

    const legacy = await pullLegacyCloudBotModelSelection({
      botId: '43',
      auth: { apiKey: 'sk-test', httpBaseUrl: 'https://cats.example', serverUrl: 'wss://cats.example/ws' },
      fetchImpl: (async () => fakeResponse(200, {
        uid: '43',
        configured: true,
        desired: {
          kind: 'catalog',
          model_id: 'deepseek-flash',
          reasoning_effort: 'high',
          revision: 4,
          context_window_tokens: 1_000_000,
          runtime: {
            catalogModelId: 'deepseek-flash',
            model: 'deepseek-flash',
            provider: 'openai',
            contextWindowTokens: 1_000_000,
            openaiApiMode: 'responses',
            vision: true,
            toolCalling: true,
            streaming: true,
          },
        },
      })) as typeof fetch,
    });
    assert.equal(legacy?.modelId, 'deepseek-flash');
    assert.equal(legacy?.revision, 4);
  });

  test('old plans report switching disabled and keep the bot source', async () => {
    const result = await pullCloudConversationModelSelection({
      botId: '43',
      topicId: 'p2p_7_43',
      auth: { apiKey: 'sk-test', httpBaseUrl: 'https://cats.example', serverUrl: 'wss://cats.example/ws' },
      fetchImpl: (async () => fakeResponse(200, {
        uid: '43',
        topic_id: 'p2p_7_43',
        configured: true,
        source: 'bot',
        session_model_switching_enabled: false,
        conversation_override: false,
        conversation_revision: 0,
        desired: { kind: 'catalog', model_id: 'deepseek-flash', reasoning_effort: 'high', revision: 1 },
      })) as typeof fetch,
    });
    assert.equal(result?.source, 'bot');
    assert.equal(result?.sessionModelSwitchingEnabled, false);
    assert.equal(shouldApplyConversationModelSelection(result), false);
  });

  test('builds a Responses-only per-session service preserving relay credentials and sharing tools', () => {
    const base = fakeServices('minimax-m3', { provider: 'anthropic', openaiApiMode: undefined });
    const built = buildConversationModelServices(base, conversationSelection().selection);
    assert.ok(built);
    const config = built!.aiService.getConfig();
    assert.equal(config.provider, 'openai');
    assert.equal(config.model, 'gpt-6.2-sol');
    assert.equal(config.openaiApiMode, 'responses');
    assert.equal(config.contextWindowTokens, 256_000);
    assert.equal(config.reasoningEffort, 'medium');
    assert.equal(config.apiUrl, BASE_CONFIG.apiUrl);
    assert.equal(config.apiKey, BASE_CONFIG.apiKey);
    assert.equal(config.catsCoRelay, true);
    assert.strictEqual(built!.toolManager, base.toolManager);
    assert.strictEqual(built!.skillManager, base.skillManager);
    assert.equal(base.aiService.getConfig().model, 'minimax-m3');
    assert.notEqual(
      sessionModelConfigSignature(config),
      sessionModelConfigSignature(base.aiService.getConfig()),
    );

    const dynamic = buildConversationModelServices(base, {
      kind: 'catalog',
      modelId: 'gpt-6.3-dynamic',
      revision: 1,
      contextWindowTokens: 128_000,
      reasoningEffort: 'high',
      catalogRuntime: {
        catalogModelId: 'gpt-6.3-dynamic',
        model: 'gpt-6.3-upstream',
        provider: 'openai',
        contextWindowTokens: 128_000,
        openaiApiMode: 'responses',
        capabilities: { vision: false, toolCalling: true, streaming: true },
      },
    });
    assert.equal(dynamic?.aiService.getConfig().model, 'gpt-6.3-upstream');
    assert.equal(dynamic?.aiService.getConfig().contextWindowTokens, 128_000);
    assert.equal(dynamic?.aiService.getConfig().modelCapabilities?.vision, false);

    assert.equal(buildConversationModelServices(base, {
      kind: 'catalog', modelId: 'minimax-m3', revision: 1,
      catalogRuntime: {
        catalogModelId: 'minimax-m3', model: 'MiniMax-M3', provider: 'anthropic',
        contextWindowTokens: 1_000_000,
        capabilities: { vision: true, toolCalling: true, streaming: true },
      },
    }), undefined);
    assert.equal(buildConversationModelServices(base, {
      kind: 'catalog', modelId: 'legacy-chat', revision: 1,
      catalogRuntime: {
        catalogModelId: 'legacy-chat', model: 'legacy-chat', provider: 'openai',
        contextWindowTokens: 128_000, openaiApiMode: 'chat_completions',
        capabilities: { vision: false, toolCalling: true, streaming: true },
      },
    }), undefined);
  });

  test('retargets a CatsCo relay endpoint to Responses for per-session models', () => {
    const anthropicBase = fakeServices('minimax-m3', {
      provider: 'anthropic',
      openaiApiMode: undefined,
      apiUrl: 'https://relay.catsco.cn/anthropic',
    });
    const built = buildConversationModelServices(anthropicBase, conversationSelection().selection);
    assert.ok(built);
    const config = built!.aiService.getConfig();
    assert.equal(config.apiUrl, 'https://relay.catsco.cn/v1');
    assert.equal(config.provider, 'openai');
    assert.equal(config.openaiApiMode, 'responses');
    assert.equal(config.apiKey, BASE_CONFIG.apiKey);
    assert.equal(config.catsCoRelay, true);

    const rootBase = fakeServices('minimax-m3', {
      provider: 'anthropic',
      openaiApiMode: undefined,
      apiUrl: 'https://relay.catsco.cn',
    });
    assert.equal(
      buildConversationModelServices(rootBase, conversationSelection().selection)?.aiService.getConfig().apiUrl,
      'https://relay.catsco.cn/v1',
    );

    const customBase = fakeServices('custom', {
      provider: 'anthropic',
      openaiApiMode: undefined,
      catsCoRelay: false,
      apiUrl: 'https://api.example.com/anthropic',
    });
    assert.equal(
      buildConversationModelServices(customBase, conversationSelection().selection)?.aiService.getConfig().apiUrl,
      'https://api.example.com/anthropic',
    );
  });

  test('derives the conversation topic id with bot-session suffix and group base', () => {
    assert.equal(conversationTopicIdFromEnvelope({
      topicId: 'p2p_7_43', topicType: 'p2p', actorUserId: 'usr7', botSessionId: undefined,
    }), 'p2p_7_43');
    assert.equal(conversationTopicIdFromEnvelope({
      topicId: 'p2p_7_43', topicType: 'p2p', actorUserId: 'usr7', botSessionId: 'session-2',
    }), 'p2p_7_43#bot:session-2');
    assert.equal(conversationTopicIdFromEnvelope({
      topicId: 'grp_88', topicType: 'group', actorUserId: 'usr7', botSessionId: 'session-2',
    }), 'grp_88');
  });

  test('replaces an idle session, preserves its context, and defers while busy', async () => {
    const key = 'session:v2:catscompany:p2p:p2p_7_43';
    const base = fakeServices('deepseek-flash');
    const manager = new MessageSessionManager(base, 'catscompany-session-model-test', {
      systemPromptProviderFactory: () => () => 'system prompt',
    });
    try {
      const original = manager.getOrCreate(key);
      (original as any).messages = [
        { role: 'user', content: 'durable question' },
        { role: 'assistant', content: 'durable answer' },
      ];

      // Busy sessions are never interrupted or swapped.
      (original as any).busy = true;
      const deferred = await manager.replaceSessionWithServicesIfIdle(key, fakeServices('gpt-6.2-sol'));
      assert.equal(deferred.replaced, false);
      assert.strictEqual(deferred.session, original);
      assert.equal(manager.get(key), original);

      (original as any).busy = false;
      const nextServices = fakeServices('gpt-6.2-sol');
      const swapped = await manager.replaceSessionWithServicesIfIdle(key, nextServices);
      assert.equal(swapped.replaced, true);
      assert.notStrictEqual(swapped.session, original);
      assert.strictEqual(manager.get(key), swapped.session);
      assert.equal((swapped.session as any).getAiService(), nextServices.aiService);
      assert.equal((swapped.session as any).getAiService().getConfig().model, 'gpt-6.2-sol');
      const restored = (swapped.session as any).lifecycleManager.loadContextForResume();
      assert.deepEqual(
        restored.map((message: any) => ({ role: message.role, content: message.content })),
        [
          { role: 'user', content: 'durable question' },
          { role: 'assistant', content: 'durable answer' },
        ],
      );
    } finally {
      await manager.destroy();
    }
  });

  test('loadConversationModelSelection accepts the handshake usr-prefixed bot uid', async () => {
    const bot = Object.create(CatsCompanyBot.prototype) as any;
    bot.botUid = 'usr1614';
    bot.modelApiKey = 'sk-test';
    bot.modelServerUrl = 'wss://cats.example/ws';
    bot.bot = { getHttpBaseUrl: () => 'https://cats.example' };
    const originalFetch = globalThis.fetch;
    let requestedUrl = '';
    globalThis.fetch = (async (input: string | URL | Request) => {
      requestedUrl = String(input);
      return fakeResponse(200, {
        uid: '1614',
        topic_id: 'grp_9401',
        configured: true,
        source: 'conversation',
        session_model_switching_enabled: true,
        conversation_override: true,
        conversation_revision: 1,
        desired: {
          kind: 'catalog',
          model_id: 'gpt-6.2-sol',
          reasoning_effort: 'medium',
          revision: 1,
          context_window_tokens: 256_000,
          runtime: {
            catalogModelId: 'gpt-6.2-sol',
            model: 'gpt-6.2-sol',
            provider: 'openai',
            contextWindowTokens: 256_000,
            openaiApiMode: 'responses',
            toolCalling: true,
            streaming: true,
          },
        },
      });
    }) as typeof fetch;
    try {
      const selection = await bot.loadConversationModelSelection('grp_9401');
      assert.match(requestedUrl, /\/api\/bot\/conversation-model\?topic_id=grp_9401$/);
      assert.equal(selection?.conversationOverride, true);
      assert.equal(selection?.selection?.modelId, 'gpt-6.2-sol');
      assert.equal(selection?.selection?.contextWindowTokens, 256_000);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  test('prepareSessionForTurn applies conversation override and falls back to bot services on inherit', async () => {
    const key = 'session:v2:catscompany:p2p:p2p_7_43#bot:session-2';
    const base = fakeServices('deepseek-flash');
    const manager = new MessageSessionManager(base, 'catscompany-session-model-bot-test', {
      systemPromptProviderFactory: () => () => 'system prompt',
    });
    const bot = Object.create(CatsCompanyBot.prototype) as any;
    try {
      let selection: any = conversationSelection();
      bot.botUid = '43';
      bot.modelApiKey = 'sk-test';
      bot.modelServerUrl = 'wss://cats.example/ws';
      bot.bot = { getHttpBaseUrl: () => 'https://cats.example' };
      bot.agentServices = base;
      bot.sessionManager = manager;
      bot.loadConversationModelSelection = async () => selection;

      const first = manager.getOrCreate(key);
      const switched = await bot.prepareSessionForTurn(key, 'p2p_7_43#bot:session-2', first);
      assert.ok(switched);
      assert.notStrictEqual(switched, first);
      assert.equal(switched.getAiService().getConfig().model, 'gpt-6.2-sol');
      assert.equal(switched.getAiService().getConfig().openaiApiMode, 'responses');
      assert.equal(manager.get(key), switched);

      // Reset to inherit: the next episode returns to bot-level services.
      selection = conversationSelection({
        source: 'bot',
        conversationOverride: false,
        conversationRevision: 0,
        selection: undefined,
      });
      const inherited = await bot.prepareSessionForTurn(key, 'p2p_7_43#bot:session-2', switched);
      assert.ok(inherited);
      assert.notStrictEqual(inherited, switched);
      assert.strictEqual(inherited.getAiService(), base.aiService);
      assert.equal(inherited.getAiService().getConfig().model, 'deepseek-flash');

      // A busy session keeps its current model until the next episode.
      (inherited as any).busy = true;
      selection = conversationSelection();
      const deferred = await bot.prepareSessionForTurn(key, 'p2p_7_43#bot:session-2', inherited);
      assert.strictEqual(deferred, inherited);
      assert.equal(manager.get(key), inherited);

      // Old cats (undefined endpoint result) also leaves the current session alone.
      (inherited as any).busy = false;
      selection = undefined;
      const unchanged = await bot.prepareSessionForTurn(key, 'p2p_7_43#bot:session-2', inherited);
      assert.strictEqual(unchanged, inherited);
    } finally {
      await manager.destroy();
    }
  });
});
