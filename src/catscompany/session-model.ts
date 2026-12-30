import { AIService } from '../utils/ai-service';
import type { AgentServices } from '../core/agent-session';
import { buildCatsCoSessionTopicId } from '../core/session-router';
import type { ChatConfig } from '../types';
import type { MessageEnvelope } from '../types/session-identity';
import type { CloudBotModelSelection, CloudConversationModelSelection } from '../bot-definition/cloud-client';

/** Conservative default for dynamic catalog models without a static profile. */
export const DEFAULT_SESSION_MODEL_CONTEXT_WINDOW_TOKENS = 128_000;

export function conversationTopicIdFromEnvelope(
  envelope?: Pick<MessageEnvelope, 'topicId' | 'topicType' | 'actorUserId' | 'botSessionId'>,
): string {
  if (!envelope?.topicId) return '';
  if (envelope.topicType === 'group') return envelope.topicId;
  return buildCatsCoSessionTopicId(
    envelope.topicType,
    envelope.topicId,
    envelope.actorUserId,
    envelope.botSessionId,
  );
}

export function shouldApplyConversationModelSelection(
  selection: CloudConversationModelSelection | undefined,
): selection is CloudConversationModelSelection & { selection: CloudBotModelSelection } {
  return Boolean(
    selection
    && selection.sessionModelSwitchingEnabled
    && selection.source === 'conversation'
    && !selection.conversationBindingUnavailable
    && selection.selection,
  );
}

/**
 * Builds a per-session AgentServices clone for the Responses-only model chosen
 * for one conversation. Tool/skill managers stay shared; only AIService and its
 * model-specific config are replaced. A CatsCo relay base URL is retargeted to
 * the Responses endpoint while keeping the bot's relay credential.
 */
function conversationRelayApiUrl(baseConfig: Partial<ChatConfig>): string | undefined {
  if (baseConfig.catsCoRelay !== true) return baseConfig.apiUrl;
  const raw = String(baseConfig.apiUrl || '').trim();
  if (!raw) return baseConfig.apiUrl;
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    return baseConfig.apiUrl;
  }
  if (
    !['http:', 'https:'].includes(parsed.protocol)
    || parsed.username || parsed.password || parsed.search || parsed.hash
  ) {
    return baseConfig.apiUrl;
  }
  const path = parsed.pathname.replace(/\/+$/, '');
  if (/\/anthropic$/i.test(path)) {
    parsed.pathname = path.replace(/\/anthropic$/i, '/v1');
    return parsed.toString().replace(/\/+$/, '');
  }
  if (path === '') {
    parsed.pathname = '/v1';
    return parsed.toString().replace(/\/+$/, '');
  }
  return raw.replace(/\/+$/, '');
}

export function buildConversationModelServices(
  baseServices: AgentServices,
  selection: CloudBotModelSelection | undefined,
): AgentServices | undefined {
  if (!selection || selection.kind !== 'catalog') return undefined;
  const runtime = selection.catalogRuntime;
  if (runtime && runtime.provider !== 'openai') return undefined;
  if (runtime && runtime.openaiApiMode && runtime.openaiApiMode !== 'responses') return undefined;
  const model = String(runtime?.model || selection.modelId || '').trim();
  if (!model) return undefined;

  const baseConfig = baseServices.aiService.getConfig();
  const contextWindowTokens = selection.contextWindowTokens
    ?? runtime?.contextWindowTokens
    ?? baseConfig.contextWindowTokens
    ?? DEFAULT_SESSION_MODEL_CONTEXT_WINDOW_TOKENS;
  const reasoningEffort = selection.reasoningEffort && selection.reasoningEffort !== 'default'
    ? selection.reasoningEffort
    : undefined;
  const relayApiUrl = conversationRelayApiUrl(baseConfig);
  const nextConfig: Partial<ChatConfig> = {
    ...baseConfig,
    ...(relayApiUrl ? { apiUrl: relayApiUrl } : {}),
    provider: 'openai',
    model,
    openaiApiMode: 'responses',
    contextWindowTokens,
    reasoningEffort,
    modelCapabilities: runtime?.capabilities
      ? {
        vision: runtime.capabilities.vision,
        toolCalling: runtime.capabilities.toolCalling,
        streaming: runtime.capabilities.streaming,
      }
      : undefined,
  };
  return {
    ...baseServices,
    aiService: new AIService(nextConfig),
  };
}

export function sessionModelConfigSignature(config: Partial<ChatConfig>): string {
  return JSON.stringify({
    provider: config.provider || '',
    apiUrl: String(config.apiUrl || '').trim().replace(/\/+$/, ''),
    model: String(config.model || '').trim(),
    openaiApiMode: config.openaiApiMode || '',
    reasoningEffort: config.reasoningEffort || '',
    contextWindowTokens: config.contextWindowTokens || 0,
    catsCoRelay: Boolean(config.catsCoRelay),
  });
}
