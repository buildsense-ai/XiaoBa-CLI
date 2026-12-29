import { parseSidebarArtifactIdentity } from './sidebar-artifact-context';
import type { ExecutionScope, IdentityTrustLevel, MessageEnvelope, MessageTopicType } from '../types/session-identity';
import {
  buildCatsCoSessionTopicId,
  buildLegacyCatsCoSessionKey,
  createSessionRoute,
} from '../core/session-router';
import { normalizeArtifactContextRef } from '../utils/artifact-context-ref';
import { normalizeArtifactTaskRef } from '../utils/artifact-task-ref';

type UnknownRecord = Record<string, unknown>;

export interface CatsCoEnvelopeInput {
  topic: string;
  isGroup?: boolean;
  senderId: string;
  seq?: number;
  text: string;
  metadata?: Record<string, unknown>;
  botUid?: string | null;
}

export function createCatsCoMessageEnvelope(input: CatsCoEnvelopeInput): MessageEnvelope {
  const topicId = safeString(input.topic) || 'unknown_topic';
  const senderId = safeString(input.senderId) || 'unknown';
  const topicType = inferTopicType(topicId, input.isGroup);
  const metadata = input.metadata;
  const catscoIdentity = asRecord(metadata?.catsco_identity);
  const warnings: string[] = [];

  const actor = asRecord(catscoIdentity?.actor);
  const agent = asRecord(catscoIdentity?.agent);
  const identityTopic = asRecord(catscoIdentity?.topic);
  const permissions = asRecord(catscoIdentity?.permissions);

  const canonicalActorId = stringField(actor, 'user_id');
  const canonicalAgentId = stringField(agent, 'agent_id');
  const canonicalTopicId = stringField(identityTopic, 'topic_id');
  const canonicalTopicType = normalizeTopicType(stringField(identityTopic, 'type'));
  const permissionsSource = stringField(permissions, 'source');
  const canonicalChannelSeq = numberField(identityTopic, 'channel_seq');
  const metadataLooksCanonical = permissionsSource === 'server_canonical_message';

  if (catscoIdentity && !metadataLooksCanonical) {
    warnings.push('catsco_identity permissions.source is not server_canonical_message');
  }
  if (metadataLooksCanonical && canonicalTopicId && canonicalTopicId !== topicId) {
    warnings.push('catsco_identity topic_id does not match message topic');
  }
  const senderMatchesCanonicalActor = senderId === 'unknown'
    || sameCatsCoUserId(canonicalActorId, senderId);

  if (metadataLooksCanonical && canonicalActorId && !senderMatchesCanonicalActor) {
    warnings.push('catsco_identity actor.user_id does not match message sender');
  }

  const isCanonicalTrusted = Boolean(
    catscoIdentity
    && metadataLooksCanonical
    && canonicalActorId
    && canonicalTopicId === topicId
    && senderMatchesCanonicalActor,
  );

  const actorUserId = isCanonicalTrusted ? canonicalActorId! : senderId;
  const resolvedTopicType = isCanonicalTrusted && canonicalTopicType !== 'unknown'
    ? canonicalTopicType
    : topicType;
  // The locally selected bot UID is the stable runtime identity. A server
  // envelope may carry a display label in `agent.agent_id`; never let that
  // label replace the configured UID when both are present. Normalize the
  // numeric UID at this boundary so CatsLog receives one canonical spelling.
  const configuredAgentId = normalizeCatsCoAgentId(safeString(input.botUid));
  const agentId = normalizeCatsCoAgentId(isCanonicalTrusted
    ? firstNonEmpty(configuredAgentId, canonicalAgentId)
    : configuredAgentId);
  const agentBodyId = isCanonicalTrusted ? stringField(agent, 'body_id') : undefined;
  const deviceOwnerUserId = isCanonicalTrusted
    ? stringField(permissions, 'device_owner_user_id')
    : undefined;
  const deviceOwnerSource = isCanonicalTrusted
    ? stringField(permissions, 'device_owner_source')
    : undefined;
  const channelSource = isCanonicalTrusted
    ? firstNonEmpty(
      stringField(metadata, 'source_channel'),
      stringField(metadata, 'channel_source'),
      stringField(metadata, 'channel'),
    )
    : undefined;
  const channelSeq = isCanonicalTrusted
    ? canonicalChannelSeq ?? normalizeSeq(input.seq)
    : normalizeSeq(input.seq);
  const identityTrust: IdentityTrustLevel = isCanonicalTrusted
    ? 'server_canonical'
    : catscoIdentity
      ? 'untrusted'
      : 'legacy_context';
  const artifactContextRef = isCanonicalTrusted
    && sameCatsCoUserId(canonicalAgentId, safeString(input.botUid))
    ? normalizeArtifactContextRef(metadata?.artifact_context_ref)
    : undefined;
  const sidebarArtifact = isCanonicalTrusted
    && sameCatsCoUserId(canonicalAgentId, safeString(input.botUid))
    ? parseSidebarArtifactIdentity(metadata?.artifact_sidebar)
    : undefined;
  const artifactTaskRef = isCanonicalTrusted
    && sameCatsCoUserId(canonicalAgentId, safeString(input.botUid))
    ? normalizeArtifactTaskRef(metadata?.artifact_task_ref)
    : undefined;
  const legacyCleanupKey = buildCatsCoSessionKey(resolvedTopicType, topicId, actorUserId);
  const legacyRestoreKey = legacyCleanupKey;
  // 平台派活的会话 id：只在可信信封下采纳（否则任何人都能用自己的 metadata
  // 给 bot 凭空开出任意多「新会话」）。
  const botSessionId = isCanonicalTrusted
    ? stringField(metadata, 'catsco_bot_session_id')
    : undefined;
  // 「另一个 Agent 把这个 bot 当工具调」：同样只在可信信封下采纳。
  // 伪造这个标记的后果不是提升权限，而是让 bot 以为对话对象是 Agent 而不是人
  // —— 它会改变回答的语气和交付方式，同样不该由客户端自报。
  const dispatchedAsTool = isCanonicalTrusted
    && (metadata?.catsco_bot_call === true || metadata?.catsco_bot_call === 'true');
  const personalTide = isCanonicalTrusted && !dispatchedAsTool && permissions?.replay !== true
    // Personal tasks are two-member groups, verified by the server.
    && topicType !== 'unknown' && canonicalTopicType === topicType
    && actor?.account_type === 'human' && sameCatsCoUserId(canonicalActorId, senderId)
    && sameCatsCoUserId(canonicalAgentId, safeString(input.botUid))
    && catscoIdentity?.conversation_style === 'tide-v1';
  const route = createSessionRoute({
    source: 'catscompany',
    topicId,
    sessionTopicId: buildCatsCoSessionTopicId(resolvedTopicType, topicId, actorUserId, botSessionId),
    topicType: resolvedTopicType,
    actorUserId,
    agentId,
    agentBodyId,
    messageId: buildMessageId(topicId, channelSeq, metadata),
    channelSeq,
    identityTrust,
    identitySource: isCanonicalTrusted ? 'metadata.catsco_identity' : undefined,
    legacyRestoreKey,
    legacyCleanupKey,
  });
  const sessionKey = resolvedTopicType === 'group'
    ? legacyCleanupKey
    : route.sessionKey;

  return {
    source: 'catscompany',
    sessionKey,
    legacySessionKey: legacyRestoreKey,
    legacyRestoreKey,
    legacyCleanupKey,
    messageId: route.messageId,
    topicId,
    topicType: resolvedTopicType,
    actorUserId,
    botSessionId,
    dispatchedAsTool,
    ...(personalTide ? { conversationStyle: 'tide-v1' as const } : {}),
    agentId,
    agentBodyId,
    channelSeq,
    rawText: input.text,
    rawMetadata: metadata,
    permissionsSource: isCanonicalTrusted ? permissionsSource : undefined,
    deviceOwnerUserId,
    deviceOwnerSource,
    channelSource,
    identityTrust,
    identitySource: isCanonicalTrusted ? 'metadata.catsco_identity' : undefined,
    warnings: warnings.length > 0 ? warnings : undefined,
    artifactContextRef,
    sidebarArtifact,
    artifactTaskRef,
  };
}

export function createExecutionScope(envelope: MessageEnvelope): ExecutionScope {
  return {
    source: envelope.source,
    sessionKey: envelope.sessionKey,
    legacySessionKey: envelope.legacySessionKey,
    legacyRestoreKey: envelope.legacyRestoreKey,
    legacyCleanupKey: envelope.legacyCleanupKey,
    topicId: envelope.topicId,
    topicType: envelope.topicType,
    actorUserId: envelope.actorUserId,
    agentId: envelope.agentId,
    agentBodyId: envelope.agentBodyId,
    channelSeq: envelope.channelSeq,
    permissionsSource: envelope.permissionsSource,
    deviceOwnerUserId: envelope.deviceOwnerUserId,
    deviceOwnerSource: envelope.deviceOwnerSource,
    channelSource: envelope.channelSource,
    identityTrust: envelope.identityTrust,
    isTrusted: envelope.identityTrust === 'server_canonical',
  };
}

export function buildCatsCoSessionKey(
  topicType: MessageTopicType,
  topicId: string,
  actorUserId: string,
): string {
  return buildLegacyCatsCoSessionKey(topicType, topicId, actorUserId);
}

function buildMessageId(
  topicId: string,
  channelSeq: number | undefined,
  metadata?: UnknownRecord,
): string | undefined {
  const clientMessageId = firstNonEmpty(
    stringField(metadata, 'client_msg_id'),
    stringField(metadata, 'clientMessageId'),
    stringField(metadata, 'client_message_id'),
  );
  if (clientMessageId) return clientMessageId;
  if (channelSeq && channelSeq > 0) return `${topicId}:${channelSeq}`;
  return undefined;
}

function inferTopicType(topicId: string, isGroup?: boolean): MessageTopicType {
  if (isGroup || topicId.startsWith('grp_')) return 'group';
  if (topicId.startsWith('p2p_')) return 'p2p';
  return 'unknown';
}

function normalizeTopicType(value?: string): MessageTopicType {
  if (value === 'p2p' || value === 'group') return value;
  return 'unknown';
}

function asRecord(value: unknown): UnknownRecord | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
  return value as UnknownRecord;
}

function stringField(record: UnknownRecord | undefined, key: string): string | undefined {
  const value = record?.[key];
  if (typeof value !== 'string') return undefined;
  const text = value.trim();
  return text || undefined;
}

function numberField(record: UnknownRecord | undefined, key: string): number | undefined {
  const value = record?.[key];
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value === 'string') {
    const parsed = Number(value);
    if (Number.isFinite(parsed)) return parsed;
  }
  return undefined;
}

function normalizeSeq(value: unknown): number | undefined {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) return undefined;
  return value;
}

function safeString(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const text = value.trim();
  return text || undefined;
}

function firstNonEmpty(...values: Array<string | undefined>): string | undefined {
  for (const value of values) {
    if (value) return value;
  }
  return undefined;
}

function sameCatsCoUserId(left: string | undefined, right: string | undefined): boolean {
  const normalizedLeft = normalizeCatsCoUserId(left);
  const normalizedRight = normalizeCatsCoUserId(right);
  return Boolean(normalizedLeft && normalizedRight && normalizedLeft === normalizedRight);
}

function normalizeCatsCoUserId(value: string | undefined): string {
  const text = String(value || '').trim();
  if (!text) return '';
  return /^\d+$/.test(text) ? `usr${text}` : text;
}

function normalizeCatsCoAgentId(value: string | undefined): string | undefined {
  const normalized = normalizeCatsCoUserId(value);
  return normalized || undefined;
}
