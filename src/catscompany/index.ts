import {
  CatsClient,
  MessageContext,
  type CatsAgentContextMessage,
  type CatsDeviceRpcMessage,
  type CatsSkillMutationGrantMessage,
  type CatsComputeTaskReceipt,
  type CatsSkillMutationGrantRequest,
  type CatsThinToolRpcMessage,
  type CatsSessionForkControl,
} from './client';
import { CatsSessionForkController } from './session-fork';
import { SessionStore } from '../utils/session-store';
import { CatsCompanyConfig, ParsedCatsMessage, CatsFileInfo, type CatsCompanyRuntimeRole, type CatsGroupRosterMember } from './types';
import { MessageSender, type ConversationTaskStatusInput } from './message-sender';
import { extractContentBlocks, SoftwareToolDisplay } from './content-blocks';
import { createCatsCoMessageEnvelope, createExecutionScope, buildCatsCoSessionKey } from './message-envelope';
import { logCatsCoExecutionContextDiagnostics } from './execution-context-diagnostics';
import { defaultBotCallWindow, isSelfAuthoredBotCallPrompt } from '../mcp/bot-call-window';
import { createCatsCoAttachmentGrant, createCatsCoLocalDeviceGrant } from './local-file-grants';
import { extractCatsCoDeviceGrants } from './device-grants';
import { extractCatsCoDeviceSelection } from './device-selection';
import { buildTargetRoutes, extractCatsCoRuntimeContext } from './runtime-context';
import { extractCatsCoSkillConnectorGrants, mergeSkillConnectorGrants } from './skill-connector-grants';
import { MessageSessionManager, type SessionKeyInput } from '../core/message-session-manager';
import { pullCloudConversationModelSelection, type CloudConversationModelSelection } from '../bot-definition/cloud-client';
import { buildConversationModelServices, conversationTopicIdFromEnvelope, sessionModelConfigSignature, shouldApplyConversationModelSelection } from './session-model';
import {
  LocalControlServer,
  resolveLocalControlEnvConfig,
  type LocalControlSessionStatus,
} from './local-control-server';
import { WakeupDispatcher, type WakeupDispatchOutcome } from './wakeup-dispatcher';
import { createSidebarUITools } from '../tools/sidebar-ui-tools';
import { WakeupStore, validateCatsCoWakeupRoute, type WakeupInboxRecord, type WakeupRevokeReason } from './wakeup-store';
import { WatchBranchManager, type WatchBranchWakeupBridge } from '../core/watch-branch-manager';
import { normalizeTargetDeviceId, parseExplicitTargetDeviceId, WatchBranchStore } from '../core/watch-branch-store';
import {
  loadWatchBranchAutoStartConfig,
  matchWatchBranchAutoStartRules,
  resolveEnvWatchBranchAutoStartRules,
  type WatchBranchAutoStartRule,
} from '../core/watch-branch-auto-start';
import {
  loadWatchBranchProbeConfig,
  resolveEnvWatchBranchProbeConfig,
  type WatchBranchProbeExecutionRequest,
  type WatchBranchProbeExecutionResult,
  type WatchBranchProbeTemplate,
} from '../core/watch-branch-probes';
import { DEVICE_GRANT_HEARTBEAT_MS, DeviceGrantLease, DeviceGrantRenewalError } from '../core/device-grant-lease';
import { getDeviceAuthorizationSessionKey, validateDeviceGrant } from '../core/device-grants';
import { spawn } from 'child_process';
import {
  clearInterruptedTurn as clearInterruptedTurnMarker,
  classifyShutdownReason,
  collectInterruptedTurns,
  markInterruptedTurn as markInterruptedTurnMarker,
  markInterruptedTurnManualReview,
  noteResumeAttempt,
  parseOomKillCount,
  sanitizeDeviceContext,
  stopResumingInterruptedTurn,
  type InterruptedTurnCandidate,
  type InterruptedTurnDeviceContext,
  type InterruptedTurnRemoteTarget,
} from '../core/interrupted-turn-recovery';
import {
  AgentSession,
  AgentServices,
  BUSY_MESSAGE,
  type DurableRemoteContextEntry,
  REMOTE_CONTEXT_SOURCE,
  RuntimeFeedbackInput,
  SessionCallbacks,
} from '../core/agent-session';
import { Logger } from '../utils/logger';
import { withEcsReceipt } from './ecs-receipt-turn';
import { SessionTurnLogger } from '../utils/session-turn-logger';
import { SubAgentManager } from '../core/sub-agent-manager';
import { currentCreditTask } from '../core/credit-task-runtime';
import { shouldSuppressSubAgentObservationReply } from '../core/sub-agent-observation';
import type { SubAgentInfo } from '../core/sub-agent-session';
import { ChannelCallbacks, CurrentUserApprovalInput, DeviceRpcTransport, GroupRosterEntry, TargetRoutes, ThinToolRpcTransport, ToolErrorCode, ToolExecutionConfirmationRequest, ToolExecutionConfirmationResult, ToolExecutionContext, ToolExecutionResult, WatchBranchToolRuntime } from '../types/tool';
import { ContentBlock } from '../types';
import type { PendingUserInput, TaskFollowupProvider } from '../core/conversation-runner';
import type { StreamRetryInfo } from '../providers/provider';
import type { DeviceGrantOperation, ExecutionScope, ScopedDeviceGrant, ScopedDeviceSelection, ScopedLocalDeviceGrant, ScopedLocalFileGrant, SkillConnectorGrant } from '../types/session-identity';
import { AdapterRuntimeBundle, createAdapterRuntime } from '../runtime/adapter-runtime';
import { randomUUID } from 'crypto';
import { hostname, platform } from 'os';
import * as fs from 'fs';
import { ConfigManager } from '../utils/config';
import { resolvePrimaryModelVisionCapability } from '../utils/model-capabilities';
import { createCatsCoSessionRoute, parseSessionKeyV2 } from '../core/session-router';
import { ReadTool } from '../tools/read-tool';
import { GlobTool } from '../tools/glob-tool';
import { GrepTool } from '../tools/grep-tool';
import { WriteTool } from '../tools/write-tool';
import { EditTool } from '../tools/edit-tool';
import { ShellTool } from '../tools/bash-tool';
import { uploadImportFileSource } from '../tools/import-file-tool';
import { resolveCommonDirectoryToolArgs } from '../tools/common-directory-tool';
import { inferCatsUploadType } from './upload';
import { RpcToolTelemetrySpan, toolResultContentChars } from './rpc-tool-telemetry';
import {
  isRemoteDeviceRpcTool,
  isRemoteReadonlyTool,
  normalizeDeviceRpcToolResultForTransport,
  normalizeDeviceRpcToolResultPayload,
  remoteRpcOutcomeError,
  unknownRemoteMutationResult,
} from '../tools/device-rpc-tool';
import {
  annotateToolExecutionResultWithTargetContext,
  stripToolTargetContextForDisplay,
} from '../tools/tool-target-context';
import { formatPathForLog } from '../utils/log-redaction';
import { resolveCatsDeviceModelStatus } from './model-status';
import { resolveActiveBotLLMConfig } from '../bot-definition/llm-config-resolver';
import { createBotDefinitionSyncService } from '../bot-definition/service';
import { prepareBoundBotSkills, syncCurrentBotSkillRevocationsNow } from '../bot-skills/runtime';
import { readPendingBotSkillRevocations } from '../bot-skills/revocation';
import {
  createCatsCoLocalConfigService,
  isActiveDeviceConnectorMode,
} from './local-config';
import { PathResolver } from '../utils/path-resolver';
import {
  buildCatsCoAttachmentCachePath,
  scheduleCatsCoAttachmentCacheCleanup,
} from './attachment-cache';
import {
  agentContextMessageSeq,
  isNativeFeishuGroupTrigger,
  findLastAppliedClearBoundaryIndex,
  selectNativeFeishuGroupContextEntries,
} from './agent-context-history';
import {
  CatsCompanyCloudSessionRestorer,
  type CloudSessionRestoreResult,
} from './cloud-session-restore';
import { formatSpeakerLabel } from './speaker-label';
import { mergeQueuedMessageContents } from './queued-message-merge';
import { BotCallReplyTracker } from './bot-call-reply-tracker';
import {
  isTaskControlMessage,
  parseTaskControlCommand,
  TASK_FOLLOWUP_MAX_BYTES,
  TASK_FOLLOWUP_TTL_MS,
  type TaskControlCommand,
  type TaskControlOutcome,
  type TaskControlResultReceipt,
} from './task-controls';
import {
  buildServiceRunReceiptBusySummary,
  buildServiceRunReceiptPrompt,
  buildServiceRunReceiptSummary,
  serviceRunReceiptRouter,
  type ConsumedServiceRunReceipt,
  type ServiceRunReceipt,
} from './service-run-receipts';
import {
  ECS_READY_NO_TOOL_CORRECTION,
  buildComputeTaskReceiptBusySummary,
  buildComputeTaskReceiptPrompt,
  buildComputeTaskReceiptSummary,
  computeTaskReceiptRouter,
  type ConsumedComputeTaskReceipt,
} from './compute-task-receipts';
import {
  SkillHubThinRpcError,
  SkillHubThinRpcHandler,
  SKILLHUB_THIN_RPC_TOOLS,
  SKILLHUB_WORKSPACE_PAGINATION_CAPABILITY,
} from './skillhub-rpc';
import { PUBLICATION_SOURCE_PROBE, publicationSourceProbeEnabled } from '../skillhub/publication-source';
import { PUBLICATION_CAPTURE, PUBLICATION_REPAIR_SOURCE, publicationCaptureEnabled, publicationRepairSourceEnabled } from '../skillhub/publication-capture';
import { PUBLICATION_UPLOAD, publicationUploadEnabled } from '../skillhub/publication-upload';
import { locateSidebarArtifactProject } from './sidebar-artifact-context';
import type { SidebarArtifactResolver } from '../core/sidebar-artifact-hint';

interface PendingAttachment {
  fileName: string;
  localPath: string;
  type: 'file' | 'image';
  receivedAt: number;
  localFileGrant?: ScopedLocalFileGrant;
}

type NativeFeishuGroupTriggerMessage = Pick<ParsedCatsMessage, 'topic' | 'chatType' | 'seq' | 'metadata' | 'mentions' | 'memberCount'>;

interface NativeFeishuContextHydration {
  message: NativeFeishuGroupTriggerMessage;
  cloudRestoreStatus?: CloudSessionRestoreResult['status'];
  clearGeneration: number;
  stopGeneration?: number;
}

interface QueuedMessage {
  userMessage: string | ContentBlock[];
  transcriptInputIds?: string[];
  approvalInput?: CurrentUserApprovalInput;
  topic: string;
  conversationTopicId?: string;
  senderId: string;
  seq: number;
  executionScope: ParsedCatsMessage['executionScope'];
  artifactContextRef?: string;
  sidebarArtifact?: ParsedCatsMessage['sidebarArtifact'];
  artifactTaskRef?: string;
  skillConnectorGrants?: SkillConnectorGrant[];
  deviceGrants?: ScopedDeviceGrant[];
  deviceSelection?: ScopedDeviceSelection;
  targetRoutes?: TargetRoutes;
  /** 群成员名单；随队列入队，出队时注入每轮临时上下文。 */
  roster?: CatsGroupRosterMember[];
  /** 这条消息是平台派活来的（另一个 Agent 在等结果）；随队列入队，出队时注入本轮说明。 */
  dispatchedAsTool?: boolean;
  conversationStyle?: ChannelCallbacks['conversationStyle'];
  localFileGrants?: ScopedLocalFileGrant[];
  /** Device metadata for the interrupted-turn marker if this queued work is running at shutdown. */
  deviceContext?: InterruptedTurnDeviceContext;
  receivedAt: number;
  source?: 'user' | 'subagent_feedback' | 'service_run_receipt' | 'compute_task_receipt';
  runtimeFeedback?: RuntimeFeedbackInput[];
  nativeFeishuContext?: NativeFeishuContextHydration;
  clearGeneration?: number;
  /** Invalidated when the user presses stop; prevents pre-stop work from being drained. */
  stopGeneration?: number;
  attempts?: number;
  deliveryOnly?: boolean;
  deliveryAttempts?: number;
  /**
   * 平台回执消息的用户可读摘要：会话忙碌起不了回合时直接投这段，
   * 而不是把回执重新排队（回执不能像用户消息那样无限重试）。
   */
  fallbackSummary?: string;
  /** 算力回执对应的报价及 ECS 回执 ID，用于在回合结束后逐条确认。 */
  computeQuoteId?: string;
  computeReceiptId?: string;
  ecsReceipt?: Extract<CatsComputeTaskReceipt, { kind: 'ecs' }>;
  /** 服务 run 回执对应的 run；回合真正跑完后据此删除磁盘登记。 */
  serviceRunId?: string;
}

function hasEcsToolActivity(messages: import('../types').Message[] | undefined): boolean {
  return Boolean(messages?.some(message => message.role === 'tool'
    || (message.role === 'assistant' && (message.tool_calls?.length ?? 0) > 0)));
}

/**
 * Keep the live Shimo capability handoff observable without ever logging the
 * connector URL, actor token, or any other credential material. This is
 * intentionally limited to messages that mention Shimo or carry the
 * connector envelope, so ordinary CatsCo traffic is not noisy.
 */
function logCatsCoSkillConnectorMetadata(
  context: MessageContext,
  scope: ExecutionScope,
  accepted: SkillConnectorGrant[],
): void {
  const metadata = context.metadata;
  const container = metadata && typeof metadata === 'object' && !Array.isArray(metadata)
    ? (metadata as Record<string, unknown>).catsco_skill_connectors
    : undefined;
  const mentionsShimo = /石墨|shimo/i.test(String(context.text || ''));
  if (container === undefined && !mentionsShimo) return;

  const record = container && typeof container === 'object' && !Array.isArray(container)
    ? container as Record<string, unknown>
    : undefined;
  const rawGrants = Array.isArray(record?.grants) ? record.grants.length : 0;
  const schema = typeof record?.schema === 'string' ? record.schema : 'missing';
  Logger.info(
    `[CatsCompany][shimo_connector] grant handoff: topic=${context.topic || '-'} `
      + `sender=${context.senderId || '-'} scope_trusted=${scope.isTrusted} `
      + `identity_trust=${scope.identityTrust} agent=${scope.agentId || '-'} `
      + `container=${container === undefined ? 'missing' : 'present'} schema=${schema} `
      + `raw_grants=${rawGrants} accepted=${accepted.length}`,
  );
}

interface ActiveConversationTask {
  runID: string;
  topic: string;
  artifactTaskRef?: string;
  finished: boolean;
  followUpsClosed?: boolean;
  /** External wakeup turns rely on durable WakeupInbox instead of interrupted-turn recovery. */
  skipInterruptedTurnRecovery?: boolean;
  /**
   * Device metadata captured when the turn started.
   *
   * A resume is a runtime observation rather than a user message, so it has no
   * metadata of its own; without this the resumed turn cannot reach the user's
   * computer. Captured here (not read later) because the originating message is
   * gone by the time shutdown runs.
   */
  deviceContext?: InterruptedTurnDeviceContext;
  /**
   * Normalized uid of the human who started this run.
   *
   * A follow-up is only ever the continuation of the same person's episode, so
   * the control path compares the authenticated sender against this and not
   * against whatever the session key happens to encode.
   */
  originatingSenderId?: string;
  /** Platform tool dispatch: another Agent is waiting, so this is not a human episode. */
  dispatchedAsTool?: boolean;
  /** A run-scoped stop was accepted; the run's own unwind publishes the terminal. */
  stopRequested?: { requestId: string; receivedAt: number };
}
/**
 * One bounded, run-scoped follow-up waiting inside the active turn.
 *
 * Kept out of `messageQueue` on purpose: the ordinary queue is drained into a
 * separate turn with its own scope and admission rules, while this text belongs
 * to the run the user pressed the button on and must reach that run's next model
 * boundary (or expire with it).
 */
interface TaskControlFollowUp {
  sessionKey: string;
  runId: string;
  streamId: string;
  /** Normalized requester uid, so the result reaches the person who asked. */
  requesterUid: string;
  topic: string;
  text: string;
  transcriptInputId: string;
  createdAt: number;
  expiresAt: number;
  /** Taken by the runner once; a second hand-off would duplicate the text. */
  taken: boolean;
  /** A receipt has been sent (or the record was dropped); never taken twice. */
  settled: boolean;
  timer?: ReturnType<typeof setTimeout>;
}

type DeviceCallGuard = (target: InterruptedTurnRemoteTarget, toolName: string, grant?: ScopedDeviceGrant) =>
  Extract<ToolExecutionResult, { ok: false }> | undefined;

function captureInterruptedDeviceTarget(task: ActiveConversationTask | undefined): DeviceCallGuard | undefined {
  if (!task) return undefined;
  return target => {
    const context = task.deviceContext ??= {};
    const previous = context.remoteTarget;
    if (!previous) context.remoteTarget = target;
    else if (previous !== 'multiple' && (previous.ownerUserId !== target.ownerUserId || previous.deviceId !== target.deviceId)) {
      context.remoteTarget = 'multiple';
    }
    return undefined;
  };
}

interface SubAgentEventRoute {
  topic: string;
  channelSource?: string;
}

interface BackgroundSubAgentCompletionItem {
  id?: string;
  displayName: string;
  statusLabel: string;
  task: string;
  summary: string;
  outputFiles: string[];
  observation: string;
}

interface BackgroundSubAgentCompletionBatch {
  topic: string;
  senderId: string;
  channelSource?: string;
  executionScope?: ParsedCatsMessage['executionScope'];
  firstAt: number;
  clearGeneration: number;
  stopGeneration: number;
  items: Map<string, BackgroundSubAgentCompletionItem>;
  timer?: ReturnType<typeof setTimeout>;
}

interface SessionWatchDeviceContextEntry {
  sessionKey: string;
  grantSessionKey: string;
  topic: string;
  executionScope: ExecutionScope;
  deviceGrants: ScopedDeviceGrant[];
  deviceSelection?: ScopedDeviceSelection;
  targetRoutes?: TargetRoutes;
  lease: DeviceGrantLease;
  leaseTimer?: ReturnType<typeof setInterval>;
  updatedAt: number;
}

interface WatchBranchWakeupDeviceContext {
  executionScope: ExecutionScope;
  deviceGrants: ScopedDeviceGrant[];
  deviceSelection?: ScopedDeviceSelection;
  targetRoutes?: TargetRoutes;
  deviceRpc: DeviceRpcTransport;
  thinToolRpc?: ThinToolRpcTransport;
}

const TYPING_HEARTBEAT_INTERVAL_MS = 5_000;
const BACKGROUND_SUBAGENT_COMPLETION_DEBOUNCE_MS = 1_500;
const BACKGROUND_SUBAGENT_COMPLETION_MAX_DELAY_MS = 15_000;
const SUBAGENT_FALLBACK_MAX_DELIVERY_ATTEMPTS = 3;
const NATIVE_FEISHU_CONTEXT_PAGE_SIZE = 100;
const BACKGROUND_SUBAGENT_COMPLETION_MAX_ITEMS = 6;
const DEVICE_REGISTRATION_REFRESH_MS = 120_000;
const DEVICE_RPC_DEFAULT_TTL_MS = 60_000;
const ARTIFACT_TASK_RECEIPT_TTL_MS = 24 * 60 * 60 * 1_000;
const ARTIFACT_TASK_RECEIPT_MAX_ENTRIES = 4_096;
/**
 * How many ended runs stay recognizable. A control that arrives after its run
 * finished (the common stop/answer race) must answer `expired` rather than
 * `rejected` -- "there was nothing left to stop" and "that run was never yours"
 * are different answers, and only a bounded window of run ids can tell them apart.
 */
const TASK_CONTROL_RETIRED_RUN_LIMIT = 256;

/**
 * Auto-resume bounds for turns killed mid-flight. The window keeps a restart
 * from replaying a conversation the user has long moved on from, and the
 * attempt budget stops a crash loop (e.g. a task that reliably exhausts
 * memory) from resuming forever.
 */
const INTERRUPTED_TURN_MAX_AGE_MS = 30 * 60 * 1_000;
const INTERRUPTED_TURN_MAX_RESUME_ATTEMPTS = 2;
// 恢复预算同时覆盖云端历史分页与检查点压缩的摘要调用。大会话的摘要本身就可能超过
// 30s（实测 122K token 输入约 34s），一旦超时被打断，恢复会降级为“截断保留最近
// 上下文”并丢掉旧历史摘要，所以这里保持充裕上限并支持环境变量调优；
// clear/中断仍通过 clearSignal 提前取消。
export const DEFAULT_CLOUD_RESTORE_TIMEOUT_MS = 180_000;
const MAX_CLOUD_RESTORE_TIMEOUT_MS = 900_000;

export function resolveCloudRestoreTimeoutMs(env: NodeJS.ProcessEnv = process.env): number {
  const raw = Number(env.CATSCO_CLOUD_RESTORE_TIMEOUT_MS);
  if (!Number.isFinite(raw) || raw <= 0) return DEFAULT_CLOUD_RESTORE_TIMEOUT_MS;
  return Math.min(Math.floor(raw), MAX_CLOUD_RESTORE_TIMEOUT_MS);
}

/** Human-readable cause shown to the user and the model on auto-resume. */
function interruptedTurnReasonLabel(reason: string): string {
  switch (String(reason || '').trim()) {
    case 'oom-kill':
      return '进程内存不足被系统终止';
    case 'connector-shutdown':
      return '服务重启';
    default:
      return '进程异常退出';
  }
}

const HIDDEN_CATS_TOOL_PROGRESS = new Set([
  'send_text',
  'send_file',
  'spawn_subagent',
]);
const STRUCTURED_TOOL_PROGRESS_UNSUPPORTED_CHANNELS = new Set([
  'clawbot',
  'mobile',
  'wechat_clawbot',
  'wechat',
  'weixin_clawbot',
  'weixin',
  'wx',
]);
const SUBAGENT_TERMINAL_EVENTS = new Set(['agent_completed', 'agent_failed', 'agent_stopped']);
export const CATSCOMPANY_SERVER_RUNTIME_DEVICE_CAPABILITIES: DeviceGrantOperation[] = [
  'read_file',
  'resolve_common_directory',
  'glob',
  'grep',
  'write_file',
  'edit_file',
  'send_file',
  'execute_shell',
  SKILLHUB_THIN_RPC_TOOLS.workspace,
  SKILLHUB_THIN_RPC_TOOLS.applyDefinition,
  SKILLHUB_WORKSPACE_PAGINATION_CAPABILITY,
  SKILLHUB_THIN_RPC_TOOLS.syncWorkspace,
  SKILLHUB_THIN_RPC_TOOLS.share,
  SKILLHUB_THIN_RPC_TOOLS.finalize,
  SKILLHUB_THIN_RPC_TOOLS.delete,
  SKILLHUB_THIN_RPC_TOOLS.knowledgeList,
  SKILLHUB_THIN_RPC_TOOLS.knowledgeRead,
];

export const CATSCOMPANY_DESKTOP_RUNTIME_DEVICE_CAPABILITIES: DeviceGrantOperation[] = [
  ...CATSCOMPANY_SERVER_RUNTIME_DEVICE_CAPABILITIES,
  SKILLHUB_THIN_RPC_TOOLS.switchBot,
];

/** @deprecated Prefer capabilitiesForCatsCompanyRuntimeRole. */
export const CATSCOMPANY_FULL_RUNTIME_DEVICE_CAPABILITIES = CATSCOMPANY_DESKTOP_RUNTIME_DEVICE_CAPABILITIES;

export function capabilitiesForCatsCompanyRuntimeRole(
  runtimeRole: CatsCompanyRuntimeRole,
): DeviceGrantOperation[] {
  const capabilities = runtimeRole === 'desktop'
    ? [...CATSCOMPANY_DESKTOP_RUNTIME_DEVICE_CAPABILITIES]
    : [...CATSCOMPANY_SERVER_RUNTIME_DEVICE_CAPABILITIES];
  if (publicationSourceProbeEnabled()) capabilities.push(PUBLICATION_SOURCE_PROBE);
  if (publicationCaptureEnabled()) capabilities.push(PUBLICATION_CAPTURE);
  if (publicationRepairSourceEnabled()) capabilities.push(PUBLICATION_REPAIR_SOURCE);
  if (publicationUploadEnabled()) capabilities.push(PUBLICATION_UPLOAD);
  return capabilities;
}

function currentRuntimeOS(): 'windows' | 'macos' | 'linux' | 'unknown' {
  switch (platform()) {
    case 'win32':
      return 'windows';
    case 'darwin':
      return 'macos';
    case 'linux':
      return 'linux';
    default:
      return 'unknown';
  }
}

function summarizeThinToolRpcArgs(args: any): string {
  const input = args && typeof args === 'object' ? args : {};
  const summary: Record<string, unknown> = {};
  for (const key of ['target', 'directory', 'path', 'file_path', 'cwd', 'command', 'pattern', 'limit']) {
    if (Object.prototype.hasOwnProperty.call(input, key)) {
      const value = input[key];
      summary[key] = typeof value === 'string' && value.length > 180
        ? `${value.slice(0, 177)}...`
        : value;
    }
  }
  try {
    return JSON.stringify(summary);
  } catch {
    return String(summary);
  }
}

/**
 * 把服务端下发的群成员名单转成每轮临时上下文用的形状。
 *
 * 字段名不同（服务端 snake_case，本地 camelCase），所以需要转换——而且只在这里
 * 转一次，不在每个使用点各转一遍。
 */
function toGroupRosterEntries(roster: CatsGroupRosterMember[] | undefined): GroupRosterEntry[] | undefined {
  if (!Array.isArray(roster) || roster.length === 0) return undefined;
  return roster.map(member => ({
    uid: member.uid,
    name: member.name,
    isBot: member.is_bot,
    muted: member.muted,
  }));
}

function speakerNameFromMetadata(msg: Pick<ParsedCatsMessage, 'metadata' | 'senderId'>): string {
  const metadata = asRecord(msg.metadata);
  const identity = asRecord(metadata?.catsco_identity);
  // 带上（人）/（bot）标记：判定判据要区分人在提问还是同伴在汇报，只靠名字分不出来。
  return formatSpeakerLabel({ actor: identity?.actor, fallbackUid: msg.senderId });
}

function currentUserApprovalInputFromCatsMessage(msg: ParsedCatsMessage): CurrentUserApprovalInput {
  const identity = asRecord(msg.metadata?.catsco_identity);
  const actor = asRecord(identity?.actor);
  // Legacy/untrusted envelopes cannot authorize a publication, even when the rendered speaker label looks human.
  const isBot = msg.envelope?.identityTrust === 'server_canonical'
    && typeof actor?.is_bot === 'boolean'
    ? actor.is_bot
    : null;
  return { text: msg.text, isBot };
}

function prefixCatsUserMessage(name: string, content: string | ContentBlock[]): string | ContentBlock[] {
  const prefix = `[发言人: ${name}]\n`;
  if (typeof content === 'string') return `${prefix}${content}`;
  const blocks = [...content];
  const firstTextIndex = blocks.findIndex(block => block.type === 'text');
  if (firstTextIndex >= 0) {
    const textBlock = blocks[firstTextIndex];
    if (textBlock.type !== 'text') return blocks;
    blocks[firstTextIndex] = {
      ...textBlock,
      text: `${prefix}${textBlock.text}`,
    };
    return blocks;
  }
  return [{ type: 'text', text: prefix.trimEnd() }, ...blocks];
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function isCatsCoAttachmentSummaryText(text: string, files: CatsFileInfo[]): boolean {
  const trimmed = String(text || '').trim();
  if (!trimmed || files.length === 0) return false;

  let remainder = trimmed.replace(/\[(?:附件|图片|文件)\]/g, '');
  for (const file of files) {
    const fileName = String(file.fileName || '').trim();
    if (!fileName) continue;
    remainder = remainder.replace(new RegExp(escapeRegExp(fileName), 'g'), '');
  }

  return remainder.replace(/[\s,，、;；\r\n]+/g, '').length === 0;
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
  return value as Record<string, unknown>;
}

function stringField(record: Record<string, unknown> | undefined, key: string): string | undefined {
  const value = record?.[key];
  if (typeof value !== 'string') return undefined;
  const text = value.trim();
  return text || undefined;
}

function shouldHideCatsToolProgress(toolName: string): boolean {
  return HIDDEN_CATS_TOOL_PROGRESS.has(toolName);
}

function shouldSuppressStructuredToolProgress(channelSource?: string): boolean {
  const normalized = String(channelSource || '').trim().toLowerCase();
  if (!normalized) return false;
  return STRUCTURED_TOOL_PROGRESS_UNSUPPORTED_CHANNELS.has(normalized);
}

function formatModelRetryThinking(attempt: number, maxRetries: number, info?: StreamRetryInfo): string {
  const retryIn = info && info.delayMs >= 1000
    ? `，约 ${Math.ceil(info.delayMs / 1000)} 秒后继续`
    : '';
  return `模型连接不稳定，正在自动恢复 ${attempt}/${maxRetries}${retryIn}...`;
}

function isActiveSubAgentStatusForUi(status?: SubAgentInfo['status']): boolean {
  return status === 'running' || status === 'waiting_for_input';
}

export function isCatsCompanyPassiveAcknowledgement(text: string): boolean {
  const compact = String(text || '')
    .toLowerCase()
    .replace(/[\s。.!！,，、~～]+/g, '');
  if (!compact || compact.length > 18) return false;
  if (/[?？]/.test(text)) return false;

  const ack = '(?:嗯|嗯嗯|收到|明白|懂了)';
  const thanks = '(?:谢谢|谢了|谢谢啦|辛苦了|感谢|thx|thanks)';
  return new RegExp(`^(?:${ack}|${thanks}|${ack}${thanks}|${thanks}${ack})$`, 'i').test(compact);
}

function isClearCommand(text: string): boolean {
  return /^\/clear(?:\s|$)/i.test(String(text || ''));
}

function compactCatsSubAgentSummary(text: string, maxLength = 4000): string {
  const normalized = text.replace(/\s+\n/g, '\n').trim();
  if (normalized.length <= maxLength) return normalized;
  return `${normalized.slice(0, maxLength)}\n\n[内容较长，已截断；完整内容请查看本地日志]`;
}

function normalizeCatsUid(value: unknown): string {
  const raw = String(value ?? '').trim();
  const numeric = raw.match(/^(?:usr)?(\d+)$/i);
  return numeric ? `usr${numeric[1]}` : raw;
}

function combineAbortSignals(signals: AbortSignal[]): AbortSignal {
  const controller = new AbortController();
  const listeners = new Map<AbortSignal, () => void>();
  const onAbort = (signal: AbortSignal) => {
    for (const candidate of signals) {
      const listener = listeners.get(candidate);
      if (listener) candidate.removeEventListener('abort', listener);
    }
    controller.abort(signal.reason);
  };

  for (const signal of signals) {
    if (signal.aborted) {
      for (const [candidate, listener] of listeners) {
        candidate.removeEventListener('abort', listener);
      }
      controller.abort(signal.reason);
      return controller.signal;
    }
    const listener = () => onAbort(signal);
    listeners.set(signal, listener);
    signal.addEventListener('abort', listener, { once: true });
  }
  return controller.signal;
}

export function createCatsCompanyRuntime(sessionTTL?: number): AdapterRuntimeBundle {
  const bundle = createAdapterRuntime({
    surface: 'catscompany',
    sessionTTL,
    promptSnapshotMode: 'mutable-identity',
  });
  // CatsCo sidebar UI Bridge tools are channel-native static capabilities; ensure
  // older saved runtime-profile.json `tools.enabled` lists do not silently drop them.
  for (const tool of createSidebarUITools()) {
    if (!bundle.services.toolManager.hasTool(tool.definition.name)) {
      bundle.services.toolManager.registerTool(tool);
    }
  }
  return bundle;
}

export function shouldActivateCatsCompanyMessage(
  message: Pick<MessageContext, 'isGroup' | 'metadata' | 'mentions' | 'memberCount' | 'botCount' | 'activated'>,
  botUid: string | null | undefined,
): boolean {
  if (!message.isGroup) return true;

  const metadata = message.metadata && typeof message.metadata === 'object' ? message.metadata : {};
  const sourceChannel = typeof metadata.source_channel === 'string'
    ? metadata.source_channel.trim()
    : '';
  if (sourceChannel) {
    return metadata.channel_native_group_triggered === true
      || metadata.channel_native_group_triggered === 1
      || metadata.channel_native_group_triggered === '1'
      || metadata.channel_native_group_triggered === 'true';
  }

  // A room with fewer than two agents needs no coordination: every message is
  // for the one agent that is there. botCount is the count that answers this;
  // memberCount cannot, because one agent plus three people and two agents plus
  // one person both have more than two members.
  //
  // botCount is only trusted from 1 upward. A count of 0 cannot be true for a
  // message that was delivered to an agent, so it means the server did not
  // compute it — and treating a bad value as "this is a single-agent room" would
  // make the client answer every message in a busy room.
  const botCount = message.botCount;
  if (typeof botCount === 'number' && Number.isSafeInteger(botCount) && botCount >= 1) {
    if (botCount === 1) return true;
    // A multi-agent room is decided by the server, which holds the roster, the
    // agent identities and the transcript. Read its verdict rather than
    // re-deriving one here.
    return message.activated === true;
  }

  // No usable botCount (older server, or a value that cannot be right): fall
  // back to the behaviour this client has always had rather than guessing.
  const memberCount = message.memberCount;
  if (typeof memberCount === 'number'
    && Number.isSafeInteger(memberCount)
    && memberCount > 0
    && memberCount <= 2) return true;

  const targetUid = normalizeCatsUid(botUid);
  if (!targetUid) return false;
  return Array.isArray(message.mentions)
    && message.mentions.some(mention => normalizeCatsUid(mention) === targetUid);
}

function shouldHydrateCatsCompanyGroupContext(
  message: Pick<ParsedCatsMessage, 'chatType' | 'metadata' | 'seq'>,
): boolean {
  if (message.chatType !== 'group' || message.seq <= 0) return false;
  const metadata = message.metadata && typeof message.metadata === 'object' ? message.metadata : {};
  const sourceChannel = typeof metadata.source_channel === 'string'
    ? metadata.source_channel.trim()
    : '';
  return !sourceChannel || isNativeFeishuGroupTrigger(message);
}

function isTwoMemberWebGroup(message: Pick<ParsedCatsMessage, 'chatType' | 'metadata' | 'memberCount'>): boolean {
  const memberCount = Number(message.memberCount);
  return message.chatType === 'group'
    && !String(message.metadata?.source_channel || '').trim()
    && Number.isSafeInteger(memberCount) && memberCount > 0 && memberCount <= 2;
}

/**
 * CatsCompanyBot 主类
 * 初始化官方 SDK，注册事件，编排消息处理流程
 * 连接、握手、重连与连接层错误处理都归 SDK 负责，runtime 不在这里兜底。
 * 结构与 FeishuBot 对齐
 */
export class CatsCompanyBot {
  private bot: CatsClient;
  private sender: MessageSender;
  private sessionManager: MessageSessionManager;
  private agentServices: AgentServices;
  private cloudSessionRestorer: CatsCompanyCloudSessionRestorer;
  private cloudSessionRestorePromises = new Map<string, Promise<CloudSessionRestoreResult>>();
  private sessionClearCommands?: Map<string, Promise<void>>;
  /** 等待用户后续指令的附件队列，key 为 sessionKey */
  private pendingAttachments = new Map<string, PendingAttachment[]>();
  /** 主会话忙时的消息队列，key = sessionKey */
  private messageQueue = new Map<string, QueuedMessage[]>();
  /** Serializes history hydration and all model turns for one CatsCo session. */
  private sessionExecutionReservations = new Set<string>();
  /** Serializes auxiliary status events so a terminal state cannot overtake its running state. */
  private taskStatusTasks = new Map<string, Promise<void>>();
  // A terminal task status is the only signal that ends the conversation's
  // running indicator, so it is retried briefly after a socket blip.
  private taskStatusRetryDelaysMs = [1_000, 3_000];
  /** Tracks the visible user turn for cancellation and retry handling. */
  private activeConversationTasks = new Map<string, ActiveConversationTask>();
  /**
   * At most one run-scoped follow-up per session, and it only ever belongs to
   * the run named on the control. This is deliberately not `messageQueue`: the
   * ordinary queue starts a separate turn with its own scope/admission, while
   * this text must stay inside the episode the user pressed the button on.
   */
  private taskControlFollowUps = new Map<string, TaskControlFollowUp>();
  /** Ended run ids, so a late control can answer `expired` instead of `rejected`. */
  private retiredRunIDs = new Set<string>();
  private retiredRunOrder: string[] = [];
  /** Bounds one-shot Artifact task receipts so server recovery can safely replay a turn. */
  private artifactTaskReceipts = new Map<string, number>();
  /**
   * 平台派活的回复归属（`reply_to` / `turnDone`）。
   *
   * 按 (sessionKey, botSessionId) 记、按到达顺序认领。为什么不能只按 sessionKey 存一个槽：
   * 私聊里 sessionKey 就含 bot 会话 id，一单一个键；**群聊里 sessionKey 是折叠的**
   * （群 + 发言账号一个键，因为群历史必须连续），多单共用一个键，单槽会被后到的覆盖，
   * 先跑完的那单就带着别人的 turnDone 回话，平台认领不到只能等超时。
   * 实现见 bot-call-reply-tracker.ts。
   *
   * 惰性初始化：有些宿主/测试只拼装部分成员，字段可能还没建（旧实现用 `??=` 兜的正是这个）。
   */
  private botCallReplies?: BotCallReplyTracker;

  private replyTracker(): BotCallReplyTracker {
    return (this.botCallReplies ??= new BotCallReplyTracker());
  }
  /** Last cgroup oom_kill count seen, so a fresh kill can be told from an old one. */
  private lastObservedOomKills?: number;
  /** One interrupted-turn scan per process; reconnects fire 'ready' again. */
  private interruptedTurnScanDone = false;
  /** Sessions already auto-resumed in this process, so a crash cannot loop. */
  private resumedInterruptedTurns = new Set<string>();
  /** Covers message parsing, cloud restore, attachment download, commands, and the model turn. */
  private activeMessageHandlers = 0;
  private activeSessionMessageHandlers = new Map<string, number>();
  private sessionForkController?: CatsSessionForkController;
  /** Invalidates queued or in-flight pre-turn hydration after /clear. */
  private sessionClearGenerations = new Map<string, number>();
  /** Separately invalidates queued work on stop without clearing durable history. */
  private sessionStopGenerations = new Map<string, number>();
  /** Lets /clear cancel an initial cloud restore before it can recreate old history. */
  private cloudSessionRestoreAbortControllers = new Map<string, AbortController>();
  /** 子 Agent 事件应沿用 spawn 时的通道能力，不能被同 session 后续消息覆盖 */
  private subAgentEventRoutes = new Map<string, SubAgentEventRoute>();
  /** no-wait 子 Agent 完成后的批量回流，避免逐条唤醒主模型刷屏 */
  private subAgentCompletionBatches = new Map<string, BackgroundSubAgentCompletionBatch>();
  /** Bot 自身的 uid，用于过滤自己发出的消息 */
  private botUid: string | null = null;
  private connectorReady = false;
  private shuttingDown = false;
  private skillReconnectReconcileInFlight = false;
  // 同类连接错误的连续计数：业务层拒绝（如 409 Body 绑定冲突）会以固定节奏
  // 长期重试，只保留首条与每 30 条抽样，避免云 worker 日志刷屏。
  private repeatedConnectorError = '';
  private repeatedConnectorErrorCount = 0;
  private runtime: AdapterRuntimeBundle;
  private runtimeProfile: AdapterRuntimeBundle['profile'];
  private localDeviceGrant?: ScopedLocalDeviceGrant;
  private deviceRegistrationTimer?: ReturnType<typeof setInterval>;
  private readonly deviceRegistration?: {
    device_id: string;
    display_name?: string;
    body_id?: string;
    installation_id?: string;
    os?: 'windows' | 'macos' | 'linux' | 'unknown';
    status: 'online';
    capabilities: string[];
    model_status?: ReturnType<typeof resolveCatsDeviceModelStatus>;
  };
  private readonly skillHubThinRpc: SkillHubThinRpcHandler;
  private readonly localControlConfig?: CatsCompanyConfig['localControl'];
  private readonly watchBranchAutoStartConfigPath?: string;
  private readonly watchBranchProbeConfigPath?: string;
  private readonly modelApiKey?: string;
  private readonly modelServerUrl: string;
  private watchBranchAutoStartRules: WatchBranchAutoStartRule[] = [];
  private watchBranchProbes: WatchBranchProbeTemplate[] = [];
  private sessionWatchDeviceContexts?: Map<string, SessionWatchDeviceContextEntry> = new Map();
  private wakeupStore?: WakeupStore;
  private wakeupDispatcher?: WakeupDispatcher;
  private localControlServer?: LocalControlServer;
  private wakeupStartupRecovered = false;
  private watchBranchManager?: WatchBranchManager;
  private watchBranchStartupRecovered = false;

  constructor(config: CatsCompanyConfig) {
    this.localControlConfig = config.localControl;
    this.watchBranchAutoStartConfigPath = config.watchBranchAutoStartConfigPath;
    this.watchBranchProbeConfigPath = config.watchBranchProbeConfigPath;
    this.modelApiKey = config.apiKey;
    this.modelServerUrl = config.serverUrl;
    this.botUid = String(config.botUid || '').trim() || null;
    const runtimeRole: CatsCompanyRuntimeRole = config.runtimeRole === 'desktop' ? 'desktop' : 'server';
    const deviceCapabilities = capabilitiesForCatsCompanyRuntimeRole(runtimeRole);
    const localDeviceId = config.installationId || config.bodyId;
    const deviceRegistration = localDeviceId
      ? {
          device_id: localDeviceId,
          display_name: config.deviceName || process.env.COMPUTERNAME || process.env.HOSTNAME || hostname() || localDeviceId,
          body_id: config.bodyId,
          installation_id: config.installationId || config.bodyId,
          owner_user_id: config.ownerUserId,
          os: currentRuntimeOS(),
          status: 'online' as const,
          runtime_role: runtimeRole,
          capabilities: deviceCapabilities,
        }
      : undefined;

    this.bot = new CatsClient({
      serverUrl: config.serverUrl,
      apiKey: config.apiKey,
      connectorToken: config.connectorToken,
      connectorTokenExpiresAt: config.connectorTokenExpiresAt,
      botUid: config.botUid,
      bodyId: config.bodyId,
      installationId: config.installationId,
      runtimeCredential: config.runtimeCredential,
      runtimeCredentialExpiresAt: config.runtimeCredentialExpiresAt,
      deviceRegistration,
      httpBaseUrl: config.httpBaseUrl,
      preferredDomainFamily: config.preferredDomainFamily,
      onEndpointReady: config.onEndpointReady,
    });

    this.sender = new MessageSender(this.bot, undefined, config.apiKey);
    // 服务器连续拒绝发送（403/404，例如已被移出群或群已删除）说明该会话
    // 已不可写。触发熔断并停止对应会话的循环工作，避免消息发不出去时
    // 仍持续空转（每轮全量推理、发送再被拒）。
    this.sender.onTopicSendBlocked = (topic, code) => this.handleTopicSendBlockedNotice(topic, code);
    // 持久消息发送成功后记账，供回填去重认出「远端那条就是我发的」。挂在 send()
    // 里而不是让调用方各自记得：文本走 reply、附件走 sendFile，两条路径都经过
    // send()，漏掉附件同样会在回填时重复插入。
    this.sender.onDurableMessageSent = (topic, seqs) => this.recordSentRemoteIdsForTopic(topic, seqs);
    this.localDeviceGrant = createCatsCoLocalDeviceGrant({
      bodyId: config.bodyId,
      installationId: config.installationId,
      deviceId: config.installationId || config.bodyId,
      ownerUserId: config.ownerUserId,
      capabilities: deviceCapabilities,
    });
    this.deviceRegistration = deviceRegistration;
    this.skillHubThinRpc = new SkillHubThinRpcHandler({
      getHttpBaseUrl: () => this.bot.getHttpBaseUrl(),
      getAiService: () => this.agentServices?.aiService,
      isShuttingDown: () => this.shuttingDown,
      allowBotSwitch: runtimeRole === 'desktop',
      isRuntimeIdle: () => this.isIdleForSkillHubApply(),
      waitForRuntimeIdle: (timeoutMs, checkOperational) => (
        this.waitForSkillHubRuntimeIdle(timeoutMs, checkOperational)
      ),
      applyCurrentBotDefinition: botUid => this.applySkillHubBotDefinition(botUid),
    });

    const runtime = createCatsCompanyRuntime(config.sessionTTL);
    this.runtime = runtime;
    this.runtimeProfile = runtime.profile;
    this.agentServices = runtime.services;
    this.cloudSessionRestorer = new CatsCompanyCloudSessionRestorer(this.bot, this.agentServices.aiService);
    const { toolManager } = this.agentServices;

    Logger.info(`已注册 ${toolManager.getToolCount()} 个基础工具 (message mode)`);
    Logger.info(`运行时可用工具数量将根据 skill toolPolicy 动态过滤`);

    this.sessionManager = new MessageSessionManager(
      this.agentServices,
      'catscompany',
      runtime.sessionManagerOptions,
    );
  }

  /**
   * 启动 WebSocket 连接，开始监听消息
   */
  /**
   * Pulls the canonical Skill references and atomically applies them to the
   * active workspace without restarting the connector. The thin RPC handler
   * enforces the owner/device scope and idle fence before entering here.
   */
  private async applySkillHubBotDefinition(botUid: string): Promise<Record<string, unknown>> {
    const runtimeRoot = PathResolver.getRuntimeDataRoot();
    const configService = createCatsCoLocalConfigService({ runtimeRoot });
    const definitionService = createBotDefinitionSyncService({ runtimeRoot });
    const prepared = await prepareBoundBotSkills({
      runtimeRoot,
      botId: botUid,
      auth: configService.getAuthState(),
      definitionService,
      requireActiveWorkspace: true,
      deviceConnectorMode: isActiveDeviceConnectorMode(configService.load()),
    });
    const sync = prepared.sync;
    if (!sync) throw new Error('Skill workspace synchronization did not return an apply result.');
    const applyStatus = sync.applyStatus || 'deferred';
    if (applyStatus === 'applied' || applyStatus === 'already_applied' || applyStatus === 'degraded') {
      // The workspace files are the durable source of truth, but the running
      // process also keeps a SkillManager snapshot in memory. Refresh it only
      // after the atomic workspace apply has completed, so the next turn sees
      // the new Skill without restarting the connector.
      await this.agentServices.skillManager.loadSkills();
    }
    return {
      cloud_revision: sync.cloudRevision ?? null,
      direction: sync.direction,
      apply_status: applyStatus,
      applied_revision: sync.appliedRevision ?? sync.cloudRevision ?? null,
      synced_skills: sync.skills.length,
      ...(sync.degradedSkills?.length
        ? {
            degraded_skills: sync.degradedSkills.map(item => ({
              reason: item.reason,
              source: item.reference.source,
              skill_id: item.reference.skillId,
              version: item.reference.version,
              content_hash: item.reference.contentHash,
            })),
          }
        : {}),
    };
  }

  async start(): Promise<void> {
    Logger.openLogFile('catscompany');
    scheduleCatsCoAttachmentCacheCleanup();
    Logger.info('正在启动 CatsCompany connector...');

    // Baseline before any work runs, so shutdown can attribute an OOM kill to
    // this process rather than to the host's history (the worker host keeps a
    // cumulative count across every restart).
    this.captureOomKillBaseline();

    // 加载 skills
    await this.runtime.loadSkills();
    await this.startLocalControlIfConfigured();
    this.initWatchBranchManager();

    // 注册事件
    this.bot.on('ready', (info: { uid: string; name: string }) => {
      this.connectorReady = true;
      this.repeatedConnectorError = '';
      this.repeatedConnectorErrorCount = 0;
      this.botUid = String(info.uid || '').trim() || this.botUid;
      const botName = info.name.trim() || '(未设置)';
      this.runtimeProfile.displayName = botName;
      this.runtimeProfile.prompt.displayName = botName;
      process.env.CURRENT_AGENT_DISPLAY_NAME = botName;
      Logger.success(`CatsCo agent 已连接，uid=${info.uid}, name=${botName}`);
      this.reconcileSkillDefinitionAfterReconnect(this.botUid || info.uid);
      this.registerCurrentDevice().catch((err: any) => {
        Logger.warning(`CatsCo 设备注册失败，继续保持聊天连接: ${err?.message || err}`);
      });
      this.startDeviceRegistrationRefresh();
      // Resume turns the previous process died in the middle of (OOM killer,
      // host reboot). Runs after 'ready' so the resume notice has a live
      // connection, and off the ready handler's stack so reconnects stay fast.
      void this.resumeInterruptedTurns().catch((error: any) => {
        // The connector has no global unhandledRejection handler, and Node
        // exits on one. A throw here would kill the worker, the shutdown path
        // would write a fresh marker, and the next start() would resume the
        // same turn into the same crash -- a reboot loop built out of the very
        // recovery meant to prevent one.
        Logger.warning(`中断任务扫描失败: ${error?.message || error}`);
      });
      // 重启前已经拿到回执、但还没把结果说出去的那几步，连上后再补说一次。
      // 放在 ready 之后：补说要往对话里发消息，没有连接就没意义。
      void this.replayPendingReceipts().catch((error: any) => {
        Logger.warning(`待回执重放失败: ${error?.message || error}`);
      });
      void this.recoverAndScheduleExternalWakeups().catch((error: any) => {
        Logger.warning(`外部唤醒队列恢复失败: ${error?.message || error}`);
      });
      void this.recoverAndScheduleWatchBranches().catch((error: any) => {
        Logger.warning(`长周期 Watch Branch 恢复失败: ${error?.message || error}`);
      });
    });

    this.bot.on('message', async (ctx: MessageContext) => {
      if (this.shuttingDown) return;
      await this.onMessage(ctx).catch((error: any) => {
        Logger.warning(`[CatsCompany] Message processing failed: ${error?.message || error}`);
      });
    });

    this.bot.on('session_fork', (control: CatsSessionForkControl) => {
      if (this.shuttingDown) return;
      void this.runTrackedConversationWork(() => this.getSessionForkController().handle(control))
        .catch((error: any) => {
          Logger.warning(`[CatsCompany] Fork completion uncertain; retry the same request: ${error?.message || error}`);
        })
        .finally(() => {
          if (!this.shuttingDown) {
            this.wakeupDispatcher?.scheduleAllReady();
          }
        });
    });

    this.bot.on('member_kicked', (payload: { topic?: string; userId?: string }) => {
      this.handleMemberKickedNotice(payload);
    });

    this.bot.on('group_disbanded', (payload: { topic?: string }) => {
      this.handleGroupDisbandedNotice(payload);
    });

    this.bot.on('device_rpc_request', async (request: CatsDeviceRpcMessage) => {
      // Shutdown fence: destroy() 开始后拒绝新的设备 RPC，避免在销毁窗口内
      // 继续执行本地 write_file/edit_file/execute_shell 等副作用工具。
      // runTrackedConversationWork 让已进入的 RPC 工作计入 in-flight 计数，
      // destroy() 的 quiesce 会等待它完成（review 2026-08-06）。
      if (this.shuttingDown) return;
      await this.runTrackedConversationWork(() => this.handleDeviceRpcRequest(request));
    });

    this.bot.on('thin_tool_rpc_request', async (request: CatsThinToolRpcMessage) => {
      // Shutdown fence: 与 device_rpc_request 一致，拒绝销毁窗口内的新
      // thin-tool RPC，并将已进入的工作纳入 quiescence 等待。
      if (this.shuttingDown) return;
      await this.runTrackedConversationWork(() => this.handleThinToolRpcRequest(request));
    });

    // 生命周期回执（平台 service_run_receipts）：长任务终态时唤醒原会话。
    this.bot.on('service_run_receipt', (receipt: ServiceRunReceipt) => {
      if (this.shuttingDown) return;
      void this.runTrackedConversationWork(() => this.handleServiceRunReceipt(receipt)).catch((error: any) => {
        Logger.warning(`[CatsCompany] 处理服务回执失败: ${error?.message || error}`);
      });
    });
    // 算力任务回执：资源释放和实扣完成后唤醒原会话。
    this.bot.on('compute_task_receipt', (receipt: CatsComputeTaskReceipt) => {
      if (this.shuttingDown) return;
      void this.runTrackedConversationWork(() => this.handleComputeTaskReceipt(receipt)).catch((error: any) => {
        Logger.warning(`[CatsCompany] 处理算力回执失败: ${error?.message || error}`);
      });
    });

    this.bot.on('error', (err: Error) => {
      const message = String(err?.message || '');
      if (message && message === this.repeatedConnectorError) {
        this.repeatedConnectorErrorCount += 1;
        if (this.repeatedConnectorErrorCount % 30 !== 0) return;
        Logger.error(`CatsCo 连接错误: ${message}（同类错误已连续 ${this.repeatedConnectorErrorCount} 次，日志已降频）`);
        return;
      }
      this.repeatedConnectorError = message;
      this.repeatedConnectorErrorCount = 1;
      Logger.error(`CatsCo 连接错误: ${message}`);
    });

    this.bot.connect();
    Logger.success('CatsCo agent 已启动，等待消息...');
  }

  /**
   * Reconcile the active Bot's cloud Skill references whenever CatsCo becomes
   * ready (including reconnect). This is best-effort and idle-fenced: a cloud
   * failure never blocks chat or changes the existing local Skill workspace.
   */
  private reconcileSkillDefinitionAfterReconnect(botUid: string): void {
    const targetBotUid = String(botUid || '').trim();
    if (!targetBotUid || this.shuttingDown || this.skillReconnectReconcileInFlight) return;
    this.skillReconnectReconcileInFlight = true;
    void this.runTrackedConversationWork(async () => {
      try {
        const idle = await this.waitForSkillHubRuntimeIdle(30_000, () => {
          if (this.shuttingDown) throw new Error('CatsCo Runtime is shutting down.');
        });
        if (!idle || this.shuttingDown || String(this.botUid || '').trim() !== targetBotUid) {
          Logger.info('CatsCo 重连后的 Skill Definition 同步延后；Runtime 暂不空闲或 Bot 已切换。');
          return;
        }
        const pendingRevocations = readPendingBotSkillRevocations(targetBotUid);
        if (pendingRevocations?.length) {
          // An owner-confirmed local deletion is an explicit intent, unlike an
          // arbitrary dirty workspace. Retry its narrow Local/Base/Cloud sync
          // before applying the Cloud workspace, or the old package could be
          // restored ahead of the pending revoke.
          await syncCurrentBotSkillRevocationsNow();
          if (readPendingBotSkillRevocations(targetBotUid)?.length) {
            throw new Error('Owner Skill revocation is still pending; Cloud apply was skipped to avoid restoring it.');
          }
        }
        if (this.shuttingDown || String(this.botUid || '').trim() !== targetBotUid) return;
        const result = await this.applySkillHubBotDefinition(targetBotUid);
        const applied = result.apply_status === 'applied'
          || result.apply_status === 'already_applied'
          || result.apply_status === 'degraded';
        if (applied) {
          Logger.info(`CatsCo 重连后已校验 Skill Definition，revision=${result.cloud_revision ?? 'unknown'}`);
        } else {
          Logger.warning(`CatsCo 重连后的 Skill Definition 尚未应用: ${String(result.apply_status || 'deferred')}`);
        }
      } catch (error: any) {
        // Reconciliation is deliberately not a prerequisite for ordinary chat.
        // Formal Skill script execution remains guarded by the accepted local
        // BotDefinition, while the next reconnect/manual apply can retry sync.
        Logger.warning(`CatsCo 重连后的 Skill Definition 同步失败，保留现有运行状态: ${error?.message || error}`);
      }
    }).catch((error: any) => {
      Logger.warning(`CatsCo 重连后的 Skill Definition 同步任务失败: ${error?.message || error}`);
    }).finally(() => {
      this.skillReconnectReconcileInFlight = false;
    });
  }

  async waitUntilReady(timeoutMs = 30_000): Promise<void> {
    if (this.connectorReady) return;
    await new Promise<void>((resolve, reject) => {
      const onReady = () => {
        clearTimeout(timer);
        resolve();
      };
      const timer = setTimeout(() => {
        this.bot.off('ready', onReady);
        reject(new Error(`CatsCo connector handshake timed out after ${timeoutMs}ms`));
      }, timeoutMs);
      this.bot.once('ready', onReady);
    });
  }

  /** Runtime model reloads must not interrupt a turn, queued message, restore, or child result. */
  isIdleForRuntimeReload(): boolean {
    return this.activeMessageHandlers === 0
      && this.sessionExecutionReservations.size === 0
      && Array.from(this.messageQueue.values()).every(queue => queue.length === 0)
      && this.cloudSessionRestorePromises.size === 0
      && this.subAgentCompletionBatches.size === 0
      && !this.wakeupDispatcher?.isActive()
      && this.sessionManager.isIdle();
  }

  /** Same idle fence as a connector reload, excluding the in-flight thin RPC. */
  private isIdleForSkillHubApply(): boolean {
    return this.activeMessageHandlers <= 1
      && this.sessionExecutionReservations.size === 0
      && Array.from(this.messageQueue.values()).every(queue => queue.length === 0)
      && this.cloudSessionRestorePromises.size === 0
      && this.subAgentCompletionBatches.size === 0
      && this.sessionManager.isIdle();
  }

  private async waitForSkillHubRuntimeIdle(
    timeoutMs: number,
    checkOperational?: () => void,
  ): Promise<boolean> {
    const deadline = Date.now() + Math.max(0, timeoutMs);
    while (!this.isIdleForSkillHubApply()) {
      checkOperational?.();
      if (Date.now() >= deadline) return false;
      await new Promise(resolve => setTimeout(resolve, 100));
    }
    checkOperational?.();
    return true;
  }

  /**
   * Internal SDK boundary for the future dedicated mutation tool. This does
   * not expose a model tool or write a Skill by itself; it only requests the
   * candidate-bound authorization established by CatsCo.
   */
  requestSkillMutationGrant(
    request: CatsSkillMutationGrantRequest,
    timeoutMs?: number,
  ): Promise<CatsSkillMutationGrantMessage> {
    if (this.shuttingDown) {
      return Promise.reject(new Error('CatsCo Runtime is shutting down'));
    }
    return this.bot.requestSkillMutationGrant(request, timeoutMs);
  }

  private async registerCurrentDevice(): Promise<void> {
    if (!this.deviceRegistration?.device_id) return;
    const registration = {
      ...this.deviceRegistration,
      model_status: this.resolveCurrentDeviceModelStatus(),
    };
    await this.bot.registerDevice(registration);
    const modelStatus = registration.model_status
      ? `, model=${registration.model_status.source}/${registration.model_status.model}`
      : '';
    Logger.info(`[CatsCompany] 已注册本机设备能力: device=${registration.device_id}, capabilities=${registration.capabilities.join(',')}${modelStatus}`);
  }

  private resolveCurrentDeviceModelStatus(): ReturnType<typeof resolveCatsDeviceModelStatus> {
    const getConfig = (this.agentServices.aiService as any).getConfig;
    const config = typeof getConfig === 'function'
      ? getConfig.call(this.agentServices.aiService)
      : undefined;
    const activeBotConfig = resolveActiveBotLLMConfig();
    const source = activeBotConfig?.source === 'custom_definition'
      ? 'custom' as const
      : activeBotConfig?.source === 'catalog_runtime'
        ? 'relay' as const
        : undefined;
    return resolveCatsDeviceModelStatus({ config, source });
  }

  private startDeviceRegistrationRefresh(): void {
    if (!this.deviceRegistration?.device_id) return;
    this.stopDeviceRegistrationRefresh();
    this.deviceRegistrationTimer = setInterval(() => {
      this.registerCurrentDevice().catch((err: any) => {
        Logger.warning(`CatsCo 设备状态刷新失败: ${err?.message || err}`);
      });
    }, DEVICE_REGISTRATION_REFRESH_MS);
    (this.deviceRegistrationTimer as any).unref?.();
  }

  private stopDeviceRegistrationRefresh(): void {
    if (!this.deviceRegistrationTimer) return;
    clearInterval(this.deviceRegistrationTimer);
    this.deviceRegistrationTimer = undefined;
  }

  private buildDeviceRpcTransport(guard?: DeviceCallGuard, remoteOnly = false): DeviceRpcTransport {
    return {
      remoteOnly,
      executeTool: async ({
        toolName,
        operation,
        args,
        grant,
        targetScope,
        targetDeviceId,
        targetDeviceDisplayName: _targetDeviceDisplayName,
        targetDeviceBodyId,
        targetDeviceInstallationId,
        timeoutMs,
      }) => {
        if (targetScope !== grant?.targetScope) {
          return { ok: false, errorCode: 'PERMISSION_DENIED', message: '设备目标类型与当前授权不一致。', retryable: false };
        }
        const deviceId = grant?.deviceId || targetDeviceId;
        if (!deviceId) {
          return {
            ok: false,
            errorCode: 'PERMISSION_DENIED',
            message: 'Device RPC target is missing.',
          };
        }
        const sessionKey = grant?.sessionKey || '';
        const topicId = grant?.topicId || '';
        const topicType = grant?.topicType || 'unknown';
        const actorUserId = grant?.actorUserId || '';
        const ownerUserId = grant?.ownerUserId || actorUserId;
        const blocked = guard?.({ ownerUserId, deviceId }, toolName, grant);
        if (blocked) return blocked;
        const response = await this.bot.sendDeviceRpcRequest({
          request_id: `device_rpc_${randomUUID()}`,
          grant_id: grant?.grantId || `lightweight_${randomUUID()}`,
          target_scope: targetScope,
          session_key: sessionKey,
          topic_id: topicId,
          topic_type: topicType,
          actor_user_id: actorUserId,
          owner_user_id: ownerUserId,
          identity_source: grant?.identitySource || 'lightweight_execution_router',
          agent_id: grant?.agentId,
          agent_body_id: grant?.agentBodyId,
          device_id: deviceId,
          device_display_name: grant?.deviceDisplayName || _targetDeviceDisplayName,
          device_body_id: grant?.deviceBodyId || targetDeviceBodyId,
          device_installation_id: grant?.deviceInstallationId || targetDeviceInstallationId || deviceId,
          operation,
          tool_name: toolName,
          payload: { args },
          expires_at: grant?.expiresAt || Date.now() + DEVICE_RPC_DEFAULT_TTL_MS,
        }, timeoutMs);

        if (response.error) {
          const uncertain = unknownRemoteMutationResult(toolName, remoteRpcOutcomeError(response.error.code));
          if (uncertain) return uncertain;
          return {
            ok: false,
            errorCode: this.mapDeviceRpcToolErrorCode(response.error.code),
            message: response.error.message || response.error.code || '远程设备工具执行失败。',
            retryable: this.isRetryableDeviceRpcError(response.error.code),
          };
        }
        return normalizeDeviceRpcToolResultPayload(response.result, { toolName });
      },
    };
  }

  private buildThinToolRpcTransport(guard?: DeviceCallGuard): ThinToolRpcTransport {
    const client = this.bot;
    return {
      // Re-read capabilities after reconnect/downgrade, not just at turn start.
      get renewGrant() { return client?.supportsDeviceGrantRenewal ? (grant: ScopedDeviceGrant) => client.renewDeviceGrant(grant) : undefined; },
      get supportsRemoteShellTimeout() { return client?.supportsRemoteShellTimeout === true; },
      executeTool: async ({
        targetOwnerUserId,
        targetDeviceId,
        toolName,
        args,
        grant,
        targetScope,
        timeoutMs = DEVICE_RPC_DEFAULT_TTL_MS,
      }) => {
        if (targetScope !== grant?.targetScope || !grant?.grantId || grant.identityTrust !== 'server_canonical'
          || grant.status !== 'active' || !Number.isFinite(grant.expiresAt) || grant.expiresAt <= Date.now()
          || grant.deviceId !== targetDeviceId || grant.ownerUserId !== targetOwnerUserId
          || !grant.operations.includes(toolName === 'import_file' ? 'send_file' : toolName as DeviceGrantOperation)) {
          return { ok: false, errorCode: 'PERMISSION_DENIED', message: '当前设备操作缺少有效会话授权，请重新发送请求获取授权。', retryable: false };
        }
        if (!targetOwnerUserId || !targetDeviceId || !toolName) {
          return {
            ok: false,
            errorCode: 'TOOL_EXECUTION_ERROR',
            message: 'Thin tool RPC target is missing targetOwnerUserId, targetDeviceId, or toolName.',
            retryable: false,
          };
        }
        const blocked = guard?.({ ownerUserId: targetOwnerUserId, deviceId: targetDeviceId }, toolName, grant);
        if (blocked) return blocked;
        const requestID = `thin_tool_rpc_${randomUUID()}`;
        Logger.info(`[CatsCompany][thin_tool_rpc] executeTool request: request=${requestID}, tool=${toolName}, targetOwner=${targetOwnerUserId}, targetDevice=${targetDeviceId}, args=${summarizeThinToolRpcArgs(args)}`);
        const response = await this.bot.sendThinToolRpcRequest({
          request_id: requestID,
          grant_id: grant.grantId,
          target_scope: targetScope,
          session_key: grant.sessionKey,
          actor_user_id: grant.actorUserId,
          target_owner_user_id: targetOwnerUserId,
          target_device_id: targetDeviceId,
          tool_name: toolName,
          payload: { args },
          expires_at: Math.min(grant.expiresAt, Date.now() + timeoutMs),
        }, timeoutMs);
        Logger.info(`[CatsCompany][thin_tool_rpc] executeTool response: request=${requestID}, tool=${toolName}, hasError=${Boolean(response.error)}, hasResult=${Boolean(response.result)}`);

        if (response.error) {
          const uncertain = unknownRemoteMutationResult(toolName, remoteRpcOutcomeError(response.error.code));
          if (uncertain) return uncertain;
          return {
            ok: false,
            errorCode: this.mapDeviceRpcToolErrorCode(response.error.code),
            message: response.error.message || response.error.code || 'Thin tool RPC failed.',
            retryable: this.isRetryableDeviceRpcError(response.error.code),
          };
        }
        return normalizeDeviceRpcToolResultPayload(response.result);
      },
    };
  }

  private maybeBuildThinToolRpcTransport(guard?: DeviceCallGuard): ThinToolRpcTransport | undefined {
    return this.bot?.supportsThinToolRpc ? this.buildThinToolRpcTransport(guard) : undefined;
  }

  private async handleThinToolRpcRequest(request: CatsThinToolRpcMessage): Promise<void> {
    // Shutdown fence: destroy() 开始后不再执行新的 thin-tool RPC 工具。
    if (this.shuttingDown) return;
    const requestID = request.request_id;
    if (!requestID) return;
    // Upload grants are private bearer material. Bypass generic telemetry,
    // argument summarization and tool fallback even when this capability is off.
    if (request.tool_name === PUBLICATION_UPLOAD) {
      await this.handleSkillHubThinToolRpcRequest(request);
      return;
    }
    Logger.info(`[CatsCompany][thin_tool_rpc] target received request: request=${requestID}, tool=${request.tool_name || ''}, targetOwner=${request.target_owner_user_id || ''}, targetDevice=${request.target_device_id || ''}, device=${request.device_id || ''}`);

    // Telemetry（仅 grep）：按 request 关联 start → execute-end → result-sent，
    // 区分工具执行耗时与结果回传传输耗时。只记录清洗后的 request ID、工具
    // 枚举、时序、ok/errorCode 与长度聚合，不记录 pattern/路径/参数/消息体。
    const rpcTelemetry = RpcToolTelemetrySpan.begin({
      channel: 'thin_tool_rpc',
      requestId: requestID,
      toolName: request.tool_name,
    });
    if (rpcTelemetry) Logger.info(rpcTelemetry.received());

    if (request.tool_name === PUBLICATION_SOURCE_PROBE || request.tool_name === PUBLICATION_CAPTURE ||
      request.tool_name === PUBLICATION_REPAIR_SOURCE ||
      this.skillHubThinRpc.supports(String(request.tool_name || ''))) {
      await this.handleSkillHubThinToolRpcRequest(request);
      return;
    }

    let result: ToolExecutionResult;
    try {
      result = await this.executeLocalThinToolRpcTool(request);
      Logger.info(`[CatsCompany][thin_tool_rpc] target executed request: request=${requestID}, tool=${request.tool_name || ''}, ok=${result.ok}, errorCode=${result.ok ? '' : (result.errorCode || '')}`);
    } catch (error: any) {
      result = {
        ok: false,
        errorCode: 'TOOL_EXECUTION_ERROR',
        message: `Thin tool RPC execution error: ${error?.message || error || 'unknown error'}`,
        retryable: false,
      };
      Logger.warning(`[CatsCompany][thin_tool_rpc] target execution threw: request=${requestID}, tool=${request.tool_name || ''}, error=${error?.message || error}`);
    }

    const error = result.ok
      ? undefined
      : {
          code: result.errorCode || 'TOOL_EXECUTION_ERROR',
          message: result.message,
        };

    // Telemetry：执行结束点（含异常合成的失败结果，时间线始终配对）。
    if (rpcTelemetry) {
      Logger.info(rpcTelemetry.executeEnd({
        ok: result.ok,
        errorCode: result.ok ? undefined : (result.errorCode || 'TOOL_EXECUTION_ERROR'),
      }));
    }

    // Shutdown fence: 工具执行期间 destroy() 可能已开始（quiesce 超时后继续），
    // 此时连接即将断开，不再发送迟到结果（review 2026-08-06）。
    if (this.shuttingDown) {
      Logger.info(`[CatsCompany][thin_tool_rpc] destroy 已开始，丢弃 RPC 结果: request=${requestID}`);
      if (rpcTelemetry) Logger.info(rpcTelemetry.dropped());
      return;
    }
    try {
      await this.bot.sendThinToolRpcResult({
        request_id: requestID,
        target_owner_user_id: request.target_owner_user_id,
        target_device_id: request.target_device_id,
        device_id: this.localDeviceGrant?.deviceId || request.device_id || request.target_device_id,
        tool_name: request.tool_name,
        result: error ? undefined : normalizeDeviceRpcToolResultForTransport(result),
        error,
      });
      Logger.info(`[CatsCompany][thin_tool_rpc] target sent result: request=${requestID}, tool=${request.tool_name || ''}, ok=${result.ok}`);
      if (rpcTelemetry) {
        Logger.info(rpcTelemetry.resultSent({
          ok: result.ok,
          errorCode: error?.code,
          resultChars: toolResultContentChars(result),
        }));
      }
    } catch (err: any) {
      Logger.warning(`[CatsCompany] Thin Tool RPC result send failed: request=${requestID}, error=${err?.message || err}`);
      if (rpcTelemetry) {
        Logger.info(rpcTelemetry.resultSent({
          ok: result.ok,
          errorCode: error?.code,
          resultChars: toolResultContentChars(result),
          sendFailed: true,
        }));
      }
    }
  }

  private async handleSkillHubThinToolRpcRequest(request: CatsThinToolRpcMessage): Promise<void> {
    let result: Record<string, unknown> | undefined;
    let error: { code: string; message: string } | undefined;
    try {
      result = await this.skillHubThinRpc.execute(request);
    } catch (caught: any) {
      error = {
        code: caught instanceof SkillHubThinRpcError ? caught.code : 'SKILLHUB_OPERATION_FAILED',
        message: caught?.message || 'SkillHub device operation failed.',
      };
    }
    if (this.shuttingDown) {
      Logger.info(`[CatsCompany][thin_tool_rpc] destroy started, dropping SkillHub RPC result: request=${request.request_id}`);
      return;
    }
    try {
      await this.bot.sendThinToolRpcResult({
        request_id: request.request_id,
        target_owner_user_id: request.target_owner_user_id,
        target_device_id: request.target_device_id,
        device_id: this.localDeviceGrant?.deviceId || request.device_id || request.target_device_id,
        tool_name: request.tool_name,
        result: error ? undefined : result,
        error,
      });
    } catch (caught: any) {
      Logger.warning(`[CatsCompany] SkillHub Thin Tool RPC result send failed: request=${request.request_id}, error=${caught?.message || caught}`);
    }
  }

  private async executeLocalThinToolRpcTool(request: CatsThinToolRpcMessage): Promise<ToolExecutionResult> {
    const toolName = String(request.tool_name || '').trim();
    if (!toolName) {
      return { ok: false, errorCode: 'TOOL_NOT_FOUND', message: 'Thin tool RPC request missing tool_name.' };
    }
    const sharedError = this.validateSharedDeviceRpcRequest(request, request.target_owner_user_id, request.target_device_id);
    if (sharedError) return { ok: false, errorCode: 'PERMISSION_DENIED', message: sharedError.message };
    const context = this.buildThinToolRpcToolContext(request);
    const args = this.extractDeviceRpcToolArgs(request.payload);
    let result: ToolExecutionResult;
    switch (toolName) {
      case 'read_file':
        result = await new ReadTool().execute(args, context);
        break;
      case 'resolve_common_directory':
        result = resolveCommonDirectoryToolArgs(args);
        break;
      case 'glob':
        result = await new GlobTool().execute(args, context);
        break;
      case 'grep':
        result = await new GrepTool().execute(args, context);
        break;
      case 'write_file':
        result = await new WriteTool().execute(args, context);
        break;
      case 'edit_file':
        result = await new EditTool().execute(args, context);
        break;
      case 'import_file':
        result = await this.executeRemoteImportFileUpload(args, context);
        break;
      case 'execute_shell':
        result = await new ShellTool().execute(args, context);
        break;
      default:
        result = {
          ok: false,
          errorCode: 'TOOL_NOT_FOUND',
          message: `Thin tool RPC target runtime does not have tool: ${toolName}`,
        };
    }
    return annotateToolExecutionResultWithTargetContext(result, context, {
      toolName,
      operation: this.normalizeDeviceRpcOperation(toolName) || 'read_file',
      cwd: this.resolveDeviceRpcTargetContextCwd(this.normalizeDeviceRpcOperation(toolName) || 'read_file', args, context.workingDirectory),
    });
  }

  private buildThinToolRpcToolContext(request: CatsThinToolRpcMessage): ToolExecutionContext {
    const workingDirectory = this.runtimeProfile?.workingDirectory || this.runtime?.profile?.workingDirectory || process.cwd();
    return {
      workingDirectory,
      workspaceRoot: workingDirectory,
      conversationHistory: [],
      surface: 'catscompany',
      permissionProfile: 'relaxed',
      localDeviceGrant: this.localDeviceGrant,
      deviceRpcReceiver: true,
      executionContext: {
        schema: 'xiaoba.execution_context.v1',
        conversation: {
          type: request.topic_type === 'group' ? 'group' : 'p2p',
          currentSpeaker: { id: String(request.actor_user_id || request.target_owner_user_id || 'remote_user'), role: 'user' },
          participants: [],
        },
        executionTargets: [{
          id: 'agent_self',
          label: this.localDeviceGrant?.deviceId || this.localDeviceGrant?.bodyId || 'current thin tool RPC receiver',
          kind: 'agent_self',
          status: 'ready',
          cwd: workingDirectory,
        }],
        defaultTarget: 'agent_self',
      },
    };
  }

  private async handleDeviceRpcRequest(request: CatsDeviceRpcMessage): Promise<void> {
    // Shutdown fence: destroy() 开始后不再执行新的设备 RPC 工具。
    if (this.shuttingDown) return;
    const requestID = request.request_id;
    if (!requestID) return;

    // Telemetry（仅 grep）：与 thin_tool_rpc 接收端同一套 request 关联时序，
    // 区分工具执行耗时与结果回传传输耗时。只记录清洗后的 request ID、工具
    // 枚举、时序、ok/errorCode 与长度聚合；被校验拒绝的请求记 ok=false。
    const rpcTelemetry = RpcToolTelemetrySpan.begin({
      channel: 'device_rpc',
      requestId: requestID,
      toolName: request.tool_name || request.operation,
    });
    if (rpcTelemetry) Logger.info(rpcTelemetry.received());

    const validationError = this.validateDeviceRpcToolRequest(request);
    let result: ToolExecutionResult | undefined;
    if (!validationError) {
      try {
        result = await this.executeLocalDeviceRpcTool(request);
      } catch (error: any) {
        result = {
          ok: false,
          errorCode: 'TOOL_EXECUTION_ERROR',
          message: `Device RPC tool execution error: ${error?.message || error || 'unknown error'}`,
          retryable: false,
        };
      }
    }
    const error = validationError || (!result || result.ok
      ? undefined
      : {
          code: result.errorCode || 'tool_execution_error',
          message: result.message,
        });

    // Telemetry：执行结束点。校验拒绝（result 为空）同样记 ok=false，
    // 绝不把被拒绝的 RPC 记成成功执行。
    if (rpcTelemetry) {
      if (validationError) {
        Logger.info(rpcTelemetry.executeEnd({ ok: false, errorCode: validationError.code }));
      } else if (result) {
        Logger.info(rpcTelemetry.executeEnd({
          ok: result.ok,
          errorCode: result.ok ? undefined : (result.errorCode || 'tool_execution_error'),
        }));
      }
    }

    // Shutdown fence: 工具执行期间 destroy() 可能已开始（quiesce 超时后继续），
    // 此时连接即将断开，不再发送迟到结果（review 2026-08-06）。
    if (this.shuttingDown) {
      Logger.info(`[CatsCompany] destroy 已开始，丢弃 Device RPC 结果: request=${requestID}`);
      if (rpcTelemetry) Logger.info(rpcTelemetry.dropped());
      return;
    }
    try {
      await this.bot.sendDeviceRpcResult({
        request_id: requestID,
        grant_id: request.grant_id,
        session_key: request.session_key,
        topic_id: request.topic_id,
        topic_type: request.topic_type,
        actor_user_id: request.actor_user_id,
        owner_user_id: request.owner_user_id,
        identity_source: request.identity_source,
        agent_id: request.agent_id,
        agent_body_id: request.agent_body_id,
        device_id: this.localDeviceGrant?.deviceId || request.device_id,
        device_body_id: this.localDeviceGrant?.bodyId || request.device_body_id,
        device_installation_id: this.localDeviceGrant?.installationId || request.device_installation_id,
        operation: request.operation,
        tool_name: request.tool_name,
        result: error || !result ? undefined : normalizeDeviceRpcToolResultForTransport(result, { toolName: request.tool_name }),
        error,
      });
      if (rpcTelemetry) {
        Logger.info(rpcTelemetry.resultSent({
          ok: Boolean(result?.ok) && !error,
          errorCode: error?.code,
          resultChars: !error && result?.ok ? toolResultContentChars(result) : undefined,
        }));
      }
    } catch (err: any) {
      Logger.warning(`[CatsCompany] Device RPC result 发送失败: request=${requestID}, error=${err?.message || err}`);
      if (rpcTelemetry) {
        Logger.info(rpcTelemetry.resultSent({
          ok: Boolean(result?.ok) && !error,
          errorCode: error?.code,
          resultChars: !error && result?.ok ? toolResultContentChars(result) : undefined,
          sendFailed: true,
        }));
      }
    }
  }

  private async executeLocalDeviceRpcTool(request: CatsDeviceRpcMessage): Promise<ToolExecutionResult> {
    const operation = this.normalizeDeviceRpcOperation(request.operation);
    const toolName = String(request.tool_name || operation || '').trim();
    if (!operation || !isRemoteDeviceRpcTool(toolName, operation)) {
      return {
        ok: false,
        errorCode: 'PERMISSION_DENIED',
        message: `Device RPC 不允许执行 ${toolName || request.operation || 'unknown'}。`,
      };
    }

    const context = this.buildDeviceRpcToolContext(request, operation);
    const args = this.extractDeviceRpcToolArgs(request.payload);
    let result: ToolExecutionResult;
    switch (operation) {
      case 'read_file':
        result = await new ReadTool().execute(args, context);
        break;
      case 'resolve_common_directory':
        result = resolveCommonDirectoryToolArgs(args);
        break;
      case 'glob':
        result = await new GlobTool().execute(args, context);
        break;
      case 'grep':
        result = await new GrepTool().execute(args, context);
        break;
      case 'write_file':
        result = await new WriteTool().execute(args, context);
        break;
      case 'edit_file':
        result = await new EditTool().execute(args, context);
        break;
      case 'send_file':
        result = await this.executeRemoteImportFileUpload(args, context);
        break;
      case 'execute_shell':
        result = await new ShellTool().execute(args, context);
        break;
      default:
        result = {
          ok: false,
          errorCode: 'PERMISSION_DENIED',
          message: `Device RPC 不允许执行 ${operation}。`,
        };
    }

    return annotateToolExecutionResultWithTargetContext(result, context, {
      toolName,
      operation,
      cwd: this.resolveDeviceRpcTargetContextCwd(operation, args, context.workingDirectory),
    });
  }

  private async executeRemoteImportFileUpload(
    args: Record<string, unknown>,
    context: ToolExecutionContext,
  ): Promise<ToolExecutionResult> {
    return uploadImportFileSource(args, context, async (filePath, fileName) => {
      const type = inferCatsUploadType(fileName);
      const upload = await this.bot.uploadFile(filePath, type);
      return {
        url: upload.url,
        name: fileName,
        size: upload.size,
        type,
      };
    });
  }

  private resolveDeviceRpcTargetContextCwd(
    operation: DeviceGrantOperation,
    args: Record<string, unknown>,
    fallback: string,
  ): string {
    if (operation !== 'execute_shell') return fallback;
    const cwd = args.cwd;
    return typeof cwd === 'string' && cwd.trim() ? cwd.trim() : fallback;
  }

  private buildDeviceRpcToolContext(
    request: CatsDeviceRpcMessage,
    operation: DeviceGrantOperation,
  ): ToolExecutionContext {
    const topicType = request.topic_type === 'group' || request.topic_type === 'p2p'
      ? request.topic_type
      : 'unknown';
    const executionScope: ExecutionScope = {
      source: 'catscompany',
      sessionKey: String(request.session_key || ''),
      topicId: String(request.topic_id || ''),
      topicType,
      actorUserId: String(request.actor_user_id || ''),
      agentId: request.agent_id,
      agentBodyId: request.agent_body_id,
      permissionsSource: 'device_rpc_forward',
      identityTrust: 'server_canonical',
      isTrusted: true,
    };
    const now = Date.now();
    const grant: ScopedDeviceGrant = {
      kind: 'user_device_grant',
      source: 'catscompany',
      grantId: String(request.grant_id || ''),
      status: 'active',
      identityTrust: 'server_canonical',
      identitySource: String(request.identity_source || 'device_rpc_forward'),
      shareId: request.share_id, shareRevision: request.share_revision,
      deviceId: String(request.device_id || this.localDeviceGrant?.deviceId || ''),
      deviceBodyId: request.device_body_id || this.localDeviceGrant?.bodyId,
      deviceInstallationId: request.device_installation_id || this.localDeviceGrant?.installationId,
      ownerUserId: String(request.owner_user_id || executionScope.actorUserId || ''),
      sessionKey: executionScope.sessionKey,
      topicId: executionScope.topicId,
      topicType,
      actorUserId: executionScope.actorUserId,
      agentId: executionScope.agentId,
      agentBodyId: executionScope.agentBodyId,
      operations: [operation],
      createdAt: typeof request.created_at === 'number' ? request.created_at : now,
      expiresAt: typeof request.expires_at === 'number' ? request.expires_at : now + DEVICE_RPC_DEFAULT_TTL_MS,
    };
    const deviceSelection: ScopedDeviceSelection = {
      kind: 'user_device_selection',
      source: 'catscompany',
      status: 'selected',
      selectionSource: 'device_rpc_forward',
      sessionKey: executionScope.sessionKey,
      topicId: executionScope.topicId,
      topicType,
      actorUserId: executionScope.actorUserId,
      agentId: executionScope.agentId,
      identityTrust: 'server_canonical',
      identitySource: 'device_rpc_forward',
      selectedDeviceId: grant.deviceId,
      selectedDeviceDisplayName: request.device_display_name,
      selectedDeviceBodyId: grant.deviceBodyId,
      selectedDeviceInstallationId: grant.deviceInstallationId,
      selectedDeviceOperations: [operation],
      createdAt: now,
    };
    const workingDirectory = this.runtimeProfile?.workingDirectory || this.runtime?.profile?.workingDirectory || process.cwd();
    return {
      workingDirectory,
      workspaceRoot: workingDirectory,
      conversationHistory: [],
      sessionId: executionScope.sessionKey,
      surface: 'catscompany',
      permissionProfile: 'relaxed',
      executionScope,
      localDeviceGrant: this.localDeviceGrant,
      deviceGrants: [grant],
      deviceSelection,
      deviceRpcReceiver: true,
    };
  }

  private validateSharedDeviceRpcRequest(
    request: CatsDeviceRpcMessage | CatsThinToolRpcMessage,
    owner: string | undefined,
    deviceId: string | undefined,
  ): { code: string; message: string } | undefined {
    if (request.identity_source !== 'group_device_share' && request.share_id === undefined && request.share_revision === undefined) return undefined;
    if (request.identity_source !== 'group_device_share' || !request.share_id || !Number.isSafeInteger(request.share_revision) || Number(request.share_revision) <= 0
      || request.topic_type !== 'group' || !String(request.topic_id || '').trim()
      || !String(request.actor_user_id || '').trim() || !String(request.agent_id || '').trim()
      || !String(request.grant_id || '').trim() || !String(request.session_key || '').trim()
      || !String(owner || '').trim() || owner === request.actor_user_id
      || !this.localDeviceGrant?.ownerUserId || owner !== this.localDeviceGrant.ownerUserId
      || !deviceId || deviceId !== this.localDeviceGrant.deviceId
      || !Number.isFinite(request.expires_at) || Number(request.expires_at) <= Date.now()) {
      return { code: 'invalid_shared_authorization', message: '共享设备请求缺少完整授权，或与本机所有者、设备不一致。' };
    }
    return undefined;
  }

  private validateDeviceRpcToolRequest(request: CatsDeviceRpcMessage): { code: string; message: string } | undefined {
    const sharedError = this.validateSharedDeviceRpcRequest(request, request.owner_user_id, request.device_id);
    if (sharedError) return sharedError;
    const targetError = this.validateDeviceRpcTarget(request);
    if (targetError) return targetError;

    const operation = this.normalizeDeviceRpcOperation(request.operation);
    const toolName = String(request.tool_name || operation || '').trim();
    if (!operation || !isRemoteDeviceRpcTool(toolName, operation)) {
      return { code: 'unsupported_operation', message: 'Device RPC only allows read_file, resolve_common_directory, glob, grep, write_file, edit_file, import_file, and execute_shell.' };
    }

    const requiredFields: Array<[keyof CatsDeviceRpcMessage, string]> = [
      ['device_id', 'device_id'],
    ];
    for (const [field, label] of requiredFields) {
      if (!String(request[field] || '').trim()) {
        return { code: 'invalid_request', message: `Device RPC request missing ${label}.` };
      }
    }
    if (typeof request.expires_at === 'number' && Date.now() > request.expires_at) {
      return { code: 'request_expired', message: 'Device RPC request has expired.' };
    }
    return undefined;
  }

  private normalizeDeviceRpcOperation(value: unknown): DeviceGrantOperation | undefined {
    const operation = String(value || '').trim();
    if (operation === 'import_file') return 'send_file';
    if (
      operation === 'read_file'
      || operation === 'resolve_common_directory'
      || operation === 'glob'
      || operation === 'grep'
      || operation === 'write_file'
      || operation === 'edit_file'
      || operation === 'send_file'
      || operation === 'execute_shell'
    ) {
      return operation;
    }
    return undefined;
  }

  private extractDeviceRpcToolArgs(payload: unknown): Record<string, unknown> {
    if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return {};
    const record = payload as Record<string, unknown>;
    if (record.args && typeof record.args === 'object' && !Array.isArray(record.args)) {
      const { target: _target, ...args } = record.args as Record<string, unknown>;
      return args;
    }
    const { target: _target, ...args } = record;
    return args;
  }

  private mapDeviceRpcToolErrorCode(code: unknown): ToolErrorCode {
    const text = String(code || '').toLowerCase();
    if (text.includes('permission') || text.includes('forbidden') || text.includes('mismatch') || text.includes('unsupported') || text === 'device_authorization_required') {
      return 'PERMISSION_DENIED';
    }
    if (text.includes('timeout') || text.includes('expired')) {
      return 'EXECUTION_TIMEOUT';
    }
    if (text.includes('not_found') || text.includes('offline') || text.includes('unavailable')) {
      return 'TOOL_EXECUTION_ERROR';
    }
    return 'TOOL_EXECUTION_ERROR';
  }

  private isRetryableDeviceRpcError(code: unknown): boolean {
    const text = String(code || '').toLowerCase();
    return text.includes('timeout') || text.includes('offline') || text.includes('unavailable');
  }

  private validateDeviceRpcTarget(request: CatsDeviceRpcMessage): { code: string; message: string } | undefined {
    if (!this.localDeviceGrant) {
      return { code: 'device_not_bound', message: 'Current runtime is not bound to a CatsCo local device.' };
    }
    const checks: Array<[unknown, unknown, string]> = [
      [request.device_id, this.localDeviceGrant.deviceId, 'device_id'],
      [request.device_installation_id, this.localDeviceGrant.installationId, 'installation_id'],
      [request.device_body_id, this.localDeviceGrant.bodyId, 'body_id'],
    ];
    let matchedAny = false;
    for (const [requested, local, label] of checks) {
      const requestedText = String(requested || '').trim();
      if (!requestedText) continue;
      const localText = String(local || '').trim();
      if (!localText || requestedText !== localText) {
        return { code: 'target_device_mismatch', message: `Device RPC target ${label} does not match this local runtime.` };
      }
      matchedAny = true;
    }
    return matchedAny
      ? undefined
      : { code: 'target_device_mismatch', message: 'Device RPC target does not match this local runtime.' };
  }

  // ─── 构建 ChannelCallbacks ──────────────────────

  /**
   * 记下刚发出的消息 seq，供回填去重认领。
   *
   * 回填按 `source:id` 去重，而本机那条落盘时还没有 id（saveContext 在 reply
   * 之前就执行完了）。发出后把 seq 记进运行态，下次回填就能认出「远端那条就是
   * 我发的」，不必比对正文——正文会被拆段、剥前缀、被服务端改写。
   *
   * 只记群会话：回填只发生在群（`shouldHydrateCatsCompanyGroupContext`），p2p
   * 没有这段历史，记了也永远不会被读到。
   */
  private recordSentRemoteIdsForTopic(topic: string, seqs: number[]): void {
    if (!topic.startsWith('grp_') || seqs.length === 0) return;
    const session = this.sessionManager.get(
      buildCatsCoSessionKey('group', topic, String(this.botUid || this.bot?.uid || '')),
    );
    if (!session?.recordSentRemoteIds) {
      // 记不上就是去重失效：远端副本下次会被重复插入。静默跳过与正常记账在
      // 日志上必须能区分，否则线上出现重复时无从查起。
      //
      // 措辞刻意保持中性：会话有 60 分钟 TTL，而 lastActiveAt 只在几个离散点
      // 刷新，跑得比 TTL 还长的回合会被回收——那属于已知的记账盲区，不是配置错误。
      Logger.warning(
        `[${topic}] 会话不在内存中（可能已过期回收），本次 ${seqs.length} 条 seq 未记账，回填可能重复`,
      );
      return;
    }
    try {
      session.recordSentRemoteIds(REMOTE_CONTEXT_SOURCE, seqs);
    } catch (err: any) {
      // 记不上只会让回填多插一次自己的回复，不该影响发送本身。
      Logger.warning(`记录已发送消息 seq 失败 (topic=${topic}): ${err?.message || err}`);
    }
  }

  /**
   * 为指定 topic 构建通道回调对象。
   * CatsCo webapp 复用 ChannelCallbacks 接口，chatId 对应 topic。
   */
  private buildChannel(
    topic: string,
    opts?: {
      conversationStyle?: ChannelCallbacks['conversationStyle'];
      sessionKey?: string;
      senderId?: string;
      channelSource?: string;
    },
  ): ChannelCallbacks & { hasOutbound: boolean } {
    let _hasOutbound = false;
    const suppressStructuredProgress = shouldSuppressStructuredToolProgress(opts?.channelSource);
    const channel: ChannelCallbacks & { hasOutbound: boolean } = {
      chatId: topic,
      conversationStyle: opts?.conversationStyle,
      get hasOutbound() { return _hasOutbound; },
      createFollowUp: () => {
        const replyTo = this.replyOptionsFor(opts?.sessionKey, { progress: true })?.replyTo;
        const clearGeneration = this.getSessionClearGeneration(opts?.sessionKey || '');
        const stopGeneration = this.getSessionStopGeneration(opts?.sessionKey || '');
        return async (text: string) => {
          if (this.shuttingDown || this.getSessionClearGeneration(opts?.sessionKey || '') !== clearGeneration
            || this.getSessionStopGeneration(opts?.sessionKey || '') !== stopGeneration) {
            throw new Error('The originating conversation was cleared or stopped.');
          }
          // This is a standalone result notice, not progress or a later turn's
          // terminal response. Freeze reply_to and never consult the tracker later.
          await this.sender.reply(topic, text, replyTo ? { replyTo } : undefined);
        };
      },
      reply: async (_targetTopic: string, text: string) => {
        _hasOutbound = true;
        try {
          // 这条是模型主动外发（send_text 工具走的就是它），不是本轮的最终答案。
          //
          // 平台派活的会话里，最终答案由框架自己发（带着 session_id 的「说完了」）。
          // 所以模型在本轮中途 push 出来的任何文本，按定义都是**过程话** —— 必须
          // 自报「还没干完」，否则平台按静默窗口收尾，把「收到，我先写脚本」当结果
          // 交付，而真正的产物还在半路上。
          //
          // 生产实例：bot 用 send_text 说「收到。本机写 probe-notes.txt…」，然后真去
          // 执行 7 秒，平台 5 秒后收尾，调用方只拿到那句承诺。
          await this.sender.reply(topic, text, this.replyOptionsFor(opts?.sessionKey, { progress: true }));
        } catch (err: any) {
          Logger.warning(`消息发送失败 (reply): ${err.message}`);
          throw err;
        }
      },
      sendDownloadLink: async (target: string, text: string) => {
        if (target !== topic) throw new Error('原会话不匹配');
        const replyTo = this.replyOptionsFor(opts?.sessionKey)?.replyTo;
        await this.sender.sendText(topic, text, replyTo ? { replyTo } : undefined);
        _hasOutbound = true;
      },
      sendFile: async (_targetTopic: string, filePath: string, fileName: string) => {
        try {
          // 附件也要指回触发本次回复的那条 prompt：它是独立的一条消息，
          // 不带 reply_to 的话平台分不出归属，会当成过程记录丢掉。
          // 只取 replyTo —— 回合结束/还在干是**文字**的表态，附件不该替这一轮表态。
          const replyTo = this.replyOptionsFor(opts?.sessionKey)?.replyTo;
          const result = await this.sender.sendFile(topic, filePath, fileName, replyTo ? { replyTo } : undefined);
          _hasOutbound = true;
          return result;
        } catch (err: any) {
          Logger.warning(`文件发送失败 (sendFile): ${err.message}`);
          throw err;
        }
      },
      receiveUploadedFile: async (file) => {
        if (!file.url.startsWith('/uploads/')) {
          throw new Error(`远程文件上传结果不是受信任的 CatsCo 上传地址: ${file.name}`);
        }
        const targetPath = buildCatsCoAttachmentCachePath(opts?.sessionKey, file.name);
        const localPath = await this.sender.downloadFile(file.url, file.name, { targetPath });
        if (!localPath) {
          throw new Error(`无法把上传文件保存到当前运行体: ${file.name}`);
        }
        scheduleCatsCoAttachmentCacheCleanup();
        return localPath;
      },
      sendRuntimePlan: async (_targetTopic, snapshot) => {
        if (suppressStructuredProgress) {
          return;
        }
        try {
          await this.sender.sendRuntimePlan(topic, snapshot);
        } catch (err: any) {
          Logger.warning(`计划卡片发送失败 (sendRuntimePlan): ${err.message}`);
          throw err;
        }
      },
    };

    return channel;
  }

  private buildSessionCallbacks(
    topic: string,
    opts?: {
      sessionKey?: string;
      senderId?: string;
      channelSource?: string;
      clearGeneration?: number;
      promptSeq?: number;
    },
  ): SessionCallbacks {
    const suppressToolProgress = shouldSuppressStructuredToolProgress(opts?.channelSource);
    const software = new SoftwareToolDisplay();
    // 平台派活的回复要指回它那条 prompt（一个 topic 上可能同时有几单在等）。
    // 按 sessionKey 取而不是「topic 上最近一条」：现在一次调用一个会话，
    // 同一个 topic 上的多单是真的并发的，「最近一条」会张冠李戴。
    // 取这一步统一在 replyOptionsFor 里做，这里不再另存一份，免得两处口径漂移。
    const callbackGeneration = opts?.sessionKey
      ? opts.clearGeneration ?? this.getSessionClearGeneration(opts.sessionKey)
      : undefined;
    const callbackStopGeneration = opts?.sessionKey
      ? this.getSessionStopGeneration(opts.sessionKey)
      : undefined;
    const isStaleCallback = (): boolean => Boolean(
      this.shuttingDown
      || (opts?.sessionKey
        && (callbackGeneration !== this.getSessionClearGeneration(opts.sessionKey)
          || callbackStopGeneration !== this.getSessionStopGeneration(opts.sessionKey))),
    );
    return {
      onWikiInjection: injection => {
        if (isStaleCallback() || suppressToolProgress) return;
        void this.sender.sendWikiInjection(topic, injection, opts?.promptSeq || this.replyOptionsFor(opts?.sessionKey)?.replyTo)
          .catch(error => Logger.warning(`记忆注入详情发送失败: ${error instanceof Error ? error.message : String(error)}`));
      },
      onRetry: async (attempt, maxRetries, info) => {
        if (isStaleCallback() || suppressToolProgress) {
          return;
        }
        try {
          await this.sender.sendThinking(topic, formatModelRetryThinking(attempt, maxRetries, info), {
            model_retry: true,
            attempt,
            max_retries: maxRetries,
            delay_ms: info?.delayMs,
            status: info?.status,
          });
        } catch (err: any) {
          Logger.warning(`重试提示发送失败: ${err.message}`);
        }
      },
      onAssistantText: async (text: string) => {
        if (isStaleCallback()) return;
        try {
          // 中间叙述：明说「这一轮还没完」。平台收到这个标记就不会再按静默窗口
          // 把它当最终答案交出去 —— 实测工具阶段能静默 14 秒，靠猜必错。
          await this.sender.reply(topic, text, this.replyOptionsFor(opts?.sessionKey, { progress: true }));
        } catch (err: any) {
          Logger.warning(`前端通知发送失败 (assistant_text): ${err.message}`);
        }
      },
      onThinking: async (thinking: string) => {
        if (isStaleCallback() || suppressToolProgress) {
          return;
        }
        try {
          await this.sender.sendThinking(topic, thinking);
        } catch (err: any) {
          Logger.warning(`前端通知发送失败 (thinking): ${err.message}`);
        }
      },
      onToolStart: async (toolName: string, toolUseId: string, input: any) => {
        // 跳过输出型工具的 WORKING 消息
        if (isStaleCallback() || suppressToolProgress || shouldHideCatsToolProgress(toolName)) {
          return;
        }
        try {
          await this.sender.sendToolUse(topic, toolUseId, toolName, software.input(toolName, toolUseId, input));
        } catch (err: any) {
          Logger.warning(`前端通知发送失败 (tool_use): ${err.message}`);
        }
      },
      onToolEnd: async (toolName: string, toolUseId: string, result: string) => {
        // 跳过输出型工具的 WORKING 消息
        if (isStaleCallback() || suppressToolProgress || shouldHideCatsToolProgress(toolName)) {
          return;
        }
        try {
          let content = software.result(toolUseId) ?? stripToolTargetContextForDisplay(result);

          // 清理 execute_shell 的格式化前缀
          if (content.startsWith('命令执行成功:') || content.startsWith('命令执行失败:')) {
            const lines = content.split('\n');
            content = lines.slice(5).join('\n').trim();
          }

          // 清理 read_file 的格式化前缀
          if (content.startsWith('文件:')) {
            const lines = content.split('\n');
            const contentStart = lines.findIndex(line => line.match(/^\s+\d+→/));
            if (contentStart > 0) {
              content = lines.slice(contentStart).join('\n');
            }
          }

          // 清理 glob 的格式化前缀
          if (content.startsWith('找到') && content.includes('个匹配文件:')) {
            const lines = content.split('\n');
            const listStart = lines.findIndex((line, idx) => idx > 0 && line.match(/^\s+\d+\./));
            if (listStart > 0) {
              content = lines.slice(listStart).join('\n').trim();
            }
          }

          await this.sender.sendToolResult(topic, toolUseId, content);
        } catch (err: any) {
          Logger.warning(`前端通知发送失败 (tool_result): ${err.message}`);
        }
      },
    };
  }

  // ─── 消息处理 ─────────────────────────────────────────

  /**
   * 处理收到的消息
   */
  private getSessionForkController(): CatsSessionForkController {
    return this.sessionForkController ??= new CatsSessionForkController({
      agentUid: () => this.botUid,
      store: SessionStore.getInstance(),
      getSession: route => this.sessionManager.get(route),
      isIdle: key => !this.shuttingDown
        && !(this.activeSessionMessageHandlers?.get(key) || 0)
        && !this.sessionExecutionReservations?.has(key)
        && !this.messageQueue?.get(key)?.length
        && !this.pendingAttachments?.get(key)?.length
        && !this.cloudSessionRestorePromises?.has(key)
        && !this.subAgentCompletionBatches?.has(key)
        && !this.activeConversationTasks?.has(key)
        && !this.sessionManager.get(key)?.isBusy()
        && !SubAgentManager.getInstance().hasActiveForParent(key),
      complete: input => this.bot.completeSessionFork(input),
    });
  }

  private async onMessage(ctx: MessageContext): Promise<void> {
    // Run-scoped task controls are transient signals, not chat: seq 0, empty
    // content, and no legitimate read of anything except the run they name.
    // They are answered here, before the bot-call channel note, the self-sender
    // filter, the envelope reconstruction, queueing and turn admission -- a
    // control must never be able to start, join or pollute a model turn.
    if (isTaskControlMessage(ctx)) {
      await this.handleTaskControlMessage(ctx);
      return;
    }
    // 平台代调用方写进来的 prompt（`catsco_bot_call` + `catsco_caller_uid` 等于自己是
    // 「平台在拿我当工具通道」的确凿信号）。这条消息本身按「自己发的」忽略，但会话要
    // 记下来：之后目标 bot 在这个会话里的进度/答复都不是给我的新任务。
    // 不记就会互刷 —— 它回一句我回一句，两边上下文一起被刷乱，平台最后拿到的「答案」
    // 是一句回环碎片（实测 70 秒互刷 18 条）。
    this.noteBotCallChannel(ctx);
    if (this.botUid && normalizeCatsUid(ctx.senderId) === normalizeCatsUid(this.botUid)) return;
    const key = createCatsCoMessageEnvelope({ topic: ctx.topic, isGroup: ctx.isGroup,
      senderId: ctx.senderId, seq: ctx.seq, text: ctx.text || '', metadata: ctx.metadata, botUid: this.botUid }).sessionKey;
    const handlers = this.activeSessionMessageHandlers ??= new Map<string, number>();
    handlers.set(key, (handlers.get(key) || 0) + 1);
    try {
      const barrier = this.sessionForkController?.waitForSession(key);
      if (barrier) await barrier;
      if (this.shuttingDown) return;
      await this.onMessageInner(ctx);
    } finally {
      const remaining = (handlers.get(key) || 1) - 1;
      if (remaining) handlers.set(key, remaining);
      else handlers.delete(key);
    }
  }

  private async onMessageInner(ctx: MessageContext): Promise<void> {
    if (this.isCancelMessage(ctx)) {
      this.handleCancelMessage(ctx);
      return;
    }

    // 过滤 bot 自己发出的消息，防止循环。
    if (this.botUid && normalizeCatsUid(ctx.senderId) === normalizeCatsUid(this.botUid)) return;
    // 平台 bot 调用通道：这里面的进度/答复是执行过程，不是给我的新任务。
    if (defaultBotCallWindow.isInCall(ctx.topic)) {
      Logger.info(`[CatsCompany] bot 调用通道内的消息，忽略: topic=${ctx.topic}`);
      return;
    }


    // 群聊激活门控必须发生在 parse 后续的云恢复和 session 创建之前。
    if (!shouldActivateCatsCompanyMessage(ctx, this.botUid)) {
      Logger.info(`[CatsCompany] 群消息未命中当前 AI 的结构化 mention，跳过: topic=${ctx.topic}, seq=${ctx.seq || 0}`);
      return;
    }

    const msg = this.parseMessage(ctx);
    if (!msg) return;

    if (!this.acceptArtifactTaskReceipt(msg.artifactTaskRef)) {
      Logger.info(`[CatsCompany] 忽略重复 Artifact task 投递: topic=${msg.topic}, seq=${msg.seq || 0}`);
      return;
    }

    const key = msg.envelope.sessionKey;
    this.noteBotCallReplyTarget(key, msg.envelope);

    this.activeMessageHandlers += 1;
    try {
      await this.processParsedMessage(msg, key);
    } finally {
      this.activeMessageHandlers = Math.max(0, this.activeMessageHandlers - 1);
    }
  }

  /**
   * 收到「平台代我写进来的调用 prompt」时，把这个会话记成 bot 调用通道。
   *
   * 判据是消息自己的 metadata：`catsco_bot_call` 为真，且 `catsco_caller_uid` 就是我。
   * 那说明平台在拿我当工具通道往这个 p2p 会话里派活 —— 于是目标 bot 随后在这里说的
   * 每一句（进度、答复、闲话）都是执行过程，不是给我的新任务。
   */
  private noteBotCallChannel(ctx: MessageContext): void {
    if (!this.botUid) return;
    // 必须是「我自己发出去的那条」：平台代调用方写 prompt，from_uid 就是调用方本人。
    // 加这一条是为了别被第三方伪造的 metadata 封住会话（伪造要能冒充我发消息才行）。
    if (normalizeCatsUid(ctx.senderId) !== normalizeCatsUid(this.botUid)) return;
    if (!isSelfAuthoredBotCallPrompt(ctx.metadata as Record<string, unknown> | undefined, this.botUid)) return;
    defaultBotCallWindow.mark(ctx.topic);
    Logger.info(`[CatsCompany] 记为 bot 调用通道，窗口内不再起新回合: topic=${ctx.topic}`);
  }

  /**
   * 记下「这个会话的回复要指回哪条消息」。
   *
   * 只在平台派活时记（信封带 catsco_bot_session_id）：真人聊天也回填 reply_to
   * 会变成引用回复，那是另一种观感，不该被顺手改掉。
   */
  private noteBotCallReplyTarget(sessionKey: string, envelope?: ParsedCatsMessage['envelope']): void {
    if (!sessionKey || !envelope) return;
    const seq = envelope.channelSeq;
    const usable = Boolean(envelope.botSessionId)
      && typeof seq === 'number'
      && Number.isSafeInteger(seq)
      && seq > 0;
    if (!usable) {
      // 真人消息：这批平台派活的「当前回合」结束了，标记作废（否则群里的普通回复
      // 会被回填成对某条 prompt 的引用，观感完全不同）。
      this.replyTracker().clear(sessionKey);
      return;
    }
    this.replyTracker().note(sessionKey, envelope.botSessionId as string, seq as number);
  }

  /**
   * 本轮回复要指回的那条消息（平台派活时才有）。
   *
   * 交付最终答复的路径有好几条（直接回合、中断恢复、队列出队、子智能体回执），
   * 每一条都是「这个会话的答案」，所以都要带上 —— 漏掉任一条，那条路径上的
   * 回复就归不到具体的调用上。
   */
  private replyOptionsFor(
    sessionKey?: string,
    opts?: { progress?: boolean },
  ): { replyTo?: number; turnDone?: string; turnProgress?: boolean } | undefined {
    if (!sessionKey) return undefined;
    // 没有可信登记就等于不是平台派活，一律不加标记（否则每条消息都多背一个
    // 对平台毫无意义的字段）。拿不准时不猜：认错会把 A 的结果交付给 B。
    return this.replyTracker().forReply(sessionKey, opts);
  }

  private acceptArtifactTaskReceipt(taskRef?: string, now = Date.now()): boolean {
    if (!taskRef) return true;
    const receipts = this.artifactTaskReceipts ??= new Map<string, number>();
    const receivedAt = receipts.get(taskRef);
    if (receivedAt !== undefined && now - receivedAt < ARTIFACT_TASK_RECEIPT_TTL_MS) {
      return false;
    }
    for (const [ref, seenAt] of receipts) {
      if (now - seenAt >= ARTIFACT_TASK_RECEIPT_TTL_MS) receipts.delete(ref);
    }
    receipts.set(taskRef, now);
    while (receipts.size > ARTIFACT_TASK_RECEIPT_MAX_ENTRIES) {
      const oldest = receipts.keys().next().value as string | undefined;
      if (!oldest) break;
      receipts.delete(oldest);
    }
    return true;
  }

  private registerSubAgentPlatformCallbacks(
    sessionKey: string,
    topic: string,
    senderId: string,
    executionScope?: ParsedCatsMessage['executionScope'],
    clearGeneration = this.getSessionClearGeneration(sessionKey),
    stopGeneration = this.getSessionStopGeneration(sessionKey),
  ): void {
    SubAgentManager.getInstance().registerPlatformCallbacks(sessionKey, {
      injectMessage: async (text: string) => {
        if (clearGeneration !== this.getSessionClearGeneration(sessionKey)
          || stopGeneration !== this.getSessionStopGeneration(sessionKey)) return;
        await this.handleSubAgentFeedback(sessionKey, topic, senderId, text, executionScope, clearGeneration, stopGeneration);
      },
      onSubAgentEvent: async (event: any, info?: SubAgentInfo) => {
        if (clearGeneration !== this.getSessionClearGeneration(sessionKey)
          || stopGeneration !== this.getSessionStopGeneration(sessionKey)) return;
        await this.handleSubAgentRuntimeEvent(topic, event, info, executionScope?.channelSource, sessionKey);
      },
    } as any);
  }

  private createInputReceiptLogger(
    sessionKey: string,
    route?: ReturnType<typeof createCatsCoSessionRoute>,
  ): Pick<SessionTurnLogger, 'recordInputReceipt'> {
    return this.sessionManager.getInputReceiptRecorder(
      route?.sessionKey === sessionKey ? route : sessionKey,
    );
  }

  private async loadConversationModelSelection(
    topicId: string,
  ): Promise<CloudConversationModelSelection | undefined> {
    // The WebSocket handshake reports the bot as `usr<N>`, while the cloud
    // conversation-model endpoint and its identity check use the numeric UID.
    const botId = String(this.botUid || '').trim().replace(/^usr(?=\d+$)/i, '');
    const apiKey = String(this.modelApiKey || '').trim();
    if (!botId || !apiKey || !topicId) return undefined;
    try {
      return await pullCloudConversationModelSelection({
        botId,
        topicId,
        auth: {
          apiKey,
          httpBaseUrl: this.bot.getHttpBaseUrl(),
          serverUrl: this.modelServerUrl,
          botUid: botId,
        },
        timeoutMs: 3000,
      });
    } catch (error) {
      Logger.warning(
        `[CatsCompany] 会话模型读取失败，保持当前模型: topic=${topicId} `
        + `${error instanceof Error ? error.message : String(error)}`,
      );
      return undefined;
    }
  }

  /**
   * Applies the cloud conversation model at an episode boundary. The session
   * is rebuilt only when idle; a busy turn or active subagent keeps the current
   * model and the next episode retries.
   */
  private async prepareSessionForTurn(
    sessionInput: SessionKeyInput,
    conversationTopicId: string,
    existingSession?: AgentSession,
  ): Promise<AgentSession | undefined> {
    if (!this.sessionManager || !conversationTopicId) return existingSession;
    const selection = await this.loadConversationModelSelection(conversationTopicId);
    if (!selection) return existingSession;
    let desiredServices: AgentServices;
    if (shouldApplyConversationModelSelection(selection)) {
      const built = buildConversationModelServices(this.agentServices, selection.selection);
      if (!built) {
        Logger.warning(
          `[CatsCompany] 会话模型不受支持，保持当前模型: topic=${conversationTopicId} `
          + `model=${selection.selection.modelId}`,
        );
        return existingSession;
      }
      desiredServices = built;
    } else {
      if (selection.conversationBindingUnavailable) {
        Logger.info(`[CatsCompany] 会话模型绑定不可用，回退 bot 默认模型: topic=${conversationTopicId}`);
      }
      desiredServices = this.agentServices;
    }
    const desiredSignature = sessionModelConfigSignature(desiredServices.aiService.getConfig());
    if (!existingSession) {
      return this.sessionManager.getOrCreateWithServices(sessionInput, desiredServices);
    }
    const currentSignature = sessionModelConfigSignature(existingSession.getAiService().getConfig());
    if (currentSignature === desiredSignature) return existingSession;
    const result = await this.sessionManager.replaceSessionWithServicesIfIdle(sessionInput, desiredServices);
    if (result.replaced) {
      const activeModel = selection.selection?.modelId
        || String(desiredServices.aiService.getConfig().model || '');
      Logger.info(
        `[CatsCompany] 会话模型已切换到 ${activeModel}，topic=${conversationTopicId} `
        + `revision=${selection.conversationRevision}`,
      );
    } else if (result.session.isBusy()) {
      Logger.info(`[CatsCompany] 会话正忙，模型切换延后到下一个 episode: topic=${conversationTopicId}`);
    }
    return result.session;
  }

  private async processParsedMessage(msg: ParsedCatsMessage, key: string): Promise<void> {
    if (!isClearCommand(msg.text)) return this.processSessionMessage(msg, key);

    const commands = this.sessionClearCommands ??= new Map();
    const previous = commands.get(key);
    let resolve!: () => void;
    const decision = new Promise<void>(done => { resolve = done; });
    commands.set(key, decision);
    const release = () => {
      if (commands.get(key) === decision) commands.delete(key);
      resolve();
    };
    try {
      await previous;
      await this.processSessionMessage(msg, key, release);
    } finally {
      release();
    }
  }

  private async processSessionMessage(msg: ParsedCatsMessage, key: string, clearDecided?: () => void): Promise<void> {
    const clearCommand = isClearCommand(msg.text);
    // Any real user message supersedes an interrupted turn: they either
    // already retried by hand or moved on. Dropping the marker here also keeps
    // the startup scan from replaying a turn the user has visibly taken over.
    if (!clearCommand && msg.senderId && normalizeCatsUid(msg.senderId) !== normalizeCatsUid(this.botUid)) {
      this.clearInterruptedTurn(key);
    }
    // Stop is control input: it must reach the same boundary as the web button
    // before any asynchronous history restore or ordinary message queueing.
    if (/^\/stop(?:\s|$)/i.test(msg.text)) {
      this.stopSessionExecution(key, { keepMemory: true });
      const wakeupRevoked = await this.revokeSessionWakeupBindings(key, 'stop_task');
      const stopReply = wakeupRevoked
        ? '已停止当前请求。'
        : '已停止当前请求，但外部唤醒绑定撤销持久化失败，请重试 /stop。';
      await this.sender.reply(msg.topic, stopReply).catch((err: any) => {
        Logger.warning(`停止提示发送失败: ${err?.message || err}`);
      });
      return;
    }
    // 我们正在把这个 bot 当工具调用：这个会话里出现的消息是**执行过程**（进度、闲话、
    // 答案的回声），不是新任务。以前它们会进队列，工具返回后被当成用户指令再跑一轮 ——
    // 调用方也是 bot 时就成了互刷：A 回 B 的进度、B 再回 A 的回应，双方上下文一起被刷乱，
    // 平台最后拿到的「答案」是一句回环碎片（实测 70 秒互刷 18 条）。
    // 放在 /stop 之后：停止是控制输入，任何时候都得能生效。
    if (defaultBotCallWindow.isInCall(msg.topic)) {
      Logger.info(`[${key}] 会话处于 bot 工具调用窗口，忽略该消息: ${msg.topic}`);
      return;
    }
    const entryClearGeneration = this.getSessionClearGeneration(key);
    const entryStopGeneration = this.getSessionStopGeneration(key);
    const nativeFeishuTrigger = shouldHydrateCatsCompanyGroupContext(msg);
    const sessionRoute = msg.envelope ? createCatsCoSessionRoute(msg.envelope) : undefined;
    const conversationTopicId = conversationTopicIdFromEnvelope(msg.envelope);
    const messageFiles = msg.files && msg.files.length > 0 ? msg.files : (msg.file ? [msg.file] : []);
    const hasPendingAttachments = (this.pendingAttachments.get(key)?.length || 0) > 0;
    if (isCatsCompanyPassiveAcknowledgement(msg.text) && messageFiles.length === 0 && !hasPendingAttachments) {
      Logger.info(`[${key}] 收到纯确认/感谢消息，已静默跳过推理`);
      return;
    }

    // Receipts must survive failed/cancelled restores without materializing an
    // empty AgentSession that would bypass the cloud/fork recovery guards.
    const transcriptInputIds = /^\/(?:clear|compact|resume|skills|history|exit)(?:\s|$)/i.test(msg.text)
      ? []
      : [this.createInputReceiptLogger(key, sessionRoute).recordInputReceipt(msg.text, {
        source: msg.executionScope?.channelSource || 'catscompany',
        messageId: String(msg.seq),
        senderId: msg.senderId,
        attachments: messageFiles.map(file => ({ name: file.fileName, type: file.type, url: file.url })),
      })];

    let cloudRestoreResult: CloudSessionRestoreResult | undefined;
    if (sessionRoute && clearCommand) {
      try {
        await this.assertForkLocalContextAvailable(sessionRoute);
      } catch (error: any) {
        Logger.warning(`[${key}] Missing fork context; clear refused: ${error?.message || error}`);
        clearDecided?.();
        await this.sender.reply(msg.topic, '本机缺少可验证的分叉上下文，历史已保留。', { replyTo: msg.seq }).catch(() => undefined);
        return;
      }
    }
    if (sessionRoute && !clearCommand) {
      cloudRestoreResult = await this.ensureCloudSessionRestored(msg, sessionRoute);
      // A restore may finish while /clear is awaiting provenance or task finish.
      // Wait for the decision, so a refused clear can let the original input continue.
      while (this.sessionClearCommands?.has(key)) {
        await this.sessionClearCommands.get(key)?.catch(() => undefined);
      }
      if (entryClearGeneration !== this.getSessionClearGeneration(key)
        || entryStopGeneration !== this.getSessionStopGeneration(key)) return;
      if (cloudRestoreResult.status === 'failed' || cloudRestoreResult.status === 'skipped') {
        await this.sender.reply(
          msg.topic,
          '这台设备暂时没能恢复这段会话，我没有新建空白上下文。请稍后再发一次。',
        ).catch((error: any) => {
          Logger.warning(`云端会话恢复失败提示发送失败: ${error?.message || error}`);
        });
        return;
      }
    }
    let session = this.sessionManager.getOrCreate(sessionRoute && sessionRoute.sessionKey === key ? sessionRoute : key);

    // 处理斜杠命令
    if (typeof msg.text === 'string' && msg.text.startsWith('/')) {
      const parts = msg.text.slice(1).split(/\s+/);
      const command = parts[0];
      const args = parts.slice(1);
      const isClear = command.toLowerCase() === 'clear';
      const isCompact = command.toLowerCase() === 'compact';

      // /compact follows the normal slash-command/reply path, with the
      // existing Working-style thinking callback for checkpoint progress. It
      // deliberately does not inherit /clear's destructive cleanup.
      const commandCallbacks = isCompact || command.toLowerCase() === 'resume'
        ? this.buildSessionCallbacks(msg.topic, {
          sessionKey: key,
          senderId: msg.senderId,
          channelSource: msg.executionScope?.channelSource,
          clearGeneration: entryClearGeneration,
        })
        : undefined;
      const result = await session.handleCommand(command, args, commandCallbacks, command.toLowerCase() === 'resume' ? {
        channel: this.buildChannel(msg.topic, { sessionKey: key, senderId: msg.senderId, channelSource: msg.executionScope?.channelSource }),
        sessionRoute,
        executionScope: msg.executionScope,
        currentUserApprovalInputs: [currentUserApprovalInputFromCatsMessage(msg)],
        artifactContextRef: msg.artifactContextRef,
        artifactTaskRef: msg.artifactTaskRef,
        skillConnectorGrants: msg.skillConnectorGrants,
        localDeviceGrant: this.localDeviceGrant,
        deviceGrants: msg.deviceGrants,
        deviceSelection: msg.deviceSelection,
        targetRoutes: msg.targetRoutes,
        groupRoster: toGroupRosterEntries(msg.roster),
        deviceRpc: this.buildDeviceRpcTransport(),
        thinToolRpc: this.maybeBuildThinToolRpcTransport(),
      } : undefined);
      // 普通 /clear 会被拒绝（例如信用任务未结束时历史必须保留，需显式 --abandon）。
      // 只有真正执行了清空的命令才允许销毁队列、附件、中断标记、运行中的回合
      // 以及本地的空历史哨兵；拒绝路径必须原样保留。
      const clearApplied = isClear && result.handled && result.clearRefused !== true;
      if (clearApplied) {
        this.pendingAttachments.delete(key);
        for (const queued of this.messageQueue.get(key) ?? []) {
          if (queued.computeReceiptId) this.finishReceiptTurn(queued);
        }
        this.messageQueue.delete(key);
        this.bumpSessionClearGeneration(key);
        const completionBatch = this.subAgentCompletionBatches.get(key);
        if (completionBatch?.timer) clearTimeout(completionBatch.timer);
        this.subAgentCompletionBatches.delete(key);
        this.cloudSessionRestoreAbortControllers?.get(key)?.abort();
        this.cloudSessionRestorePromises.delete(key);
        // /clear means the user wants this conversation empty. Leaving the
        // interruption marker behind would auto-resume a turn into the very
        // history they just wiped, so retire it here as well.
        this.clearInterruptedTurn(key);
        session.requestInterrupt?.();
        this.cancelConversationTask(key);
      }
      let commandReply = result.reply;
      if (clearApplied) {
        const wakeupRevoked = await this.revokeSessionWakeupBindings(key, 'clear_session');
        if (!wakeupRevoked) {
          commandReply = '历史已在当前进程清空，但外部唤醒绑定撤销持久化失败，请立即重试 /clear。';
          Logger.error(`[${key}] /clear 外部唤醒绑定撤销持久化失败，禁止误报完全清空成功`);
        }
      }
      if (clearApplied && !args.includes('--all')) {
        const clearPersisted = this.cloudSessionRestorer.markLocalSessionCleared(sessionRoute?.sessionKey || key);
        if (!clearPersisted) {
          commandReply = '历史已在当前进程清空，但本地持久化失败，请立即重试 /clear。';
          Logger.error(`[${key}] /clear 哨兵连续两次落盘失败，禁止误报持久清空成功`);
        }
      }
      clearDecided?.();
      if (result.handled && commandReply) {
        try {
          await this.sender.reply(msg.topic, commandReply, isClear ? { replyTo: msg.seq } : undefined);
        } catch (err: any) {
          Logger.warning(`命令回复发送失败: ${err.message}`);
        }
      }
      if (result.handled) {
        if (command.toLowerCase() === 'resume' && !this.shuttingDown) {
          this.wakeupDispatcher?.notifySessionReady(key);
        }
        return;
      }
    }

    Logger.info(`[${key}] 收到消息: ${msg.text.slice(0, 50)}...`);
    logCatsCoExecutionContextDiagnostics({
      sessionKey: key,
      topic: msg.topic,
      senderId: msg.senderId,
      text: msg.text,
      executionScope: msg.executionScope,
      deviceSelection: msg.deviceSelection,
      deviceGrants: msg.deviceGrants,
    });

    let userMessage: string | import('../types').ContentBlock[] = msg.text;
    const runtimeFeedback: RuntimeFeedbackInput[] = [];
    let localFileGrants: ScopedLocalFileGrant[] = [];

    if (messageFiles.length > 0) {
      const attachments: PendingAttachment[] = [];
      for (const file of messageFiles) {
        const targetPath = buildCatsCoAttachmentCachePath(key, file.fileName);
        const localPath = await this.sender.downloadFile(file.url, file.fileName, { targetPath });
        if (!localPath) {
          runtimeFeedback.push({
            source: 'catscompany.file_download',
            message: `文件下载失败: ${file.fileName}`,
            actionHint: '请告知用户该附件没有成功读取，并让用户重试上传或改用文字说明。',
          });
          continue;
        }
        attachments.push({
          fileName: file.fileName,
          localPath,
          type: file.type,
          receivedAt: Date.now(),
          localFileGrant: createCatsCoAttachmentGrant(msg.executionScope, this.localDeviceGrant, {
            localPath,
            fileName: file.fileName,
            type: file.type,
            workspaceRoot: process.cwd(),
          }),
        });
        scheduleCatsCoAttachmentCacheCleanup();
      }

      if (attachments.length > 0) {
        localFileGrants = this.collectLocalFileGrants(attachments);
        userMessage = await this.buildMultimodalMessage(msg.text, attachments);
        Logger.info(`[${key}] 原子附件消息（attachments=${attachments.length})`);
      } else {
        userMessage = `[用户上传了 ${messageFiles.length} 个附件，但平台未能下载这些附件]`;
      }
    } else {
      const queuedAttachments = this.consumePendingAttachments(key);
      if (queuedAttachments.length > 0) {
        localFileGrants = this.collectLocalFileGrants(queuedAttachments);
        userMessage = await this.buildMultimodalMessage(msg.text, queuedAttachments);
        Logger.info(`[${key}] 追加 ${queuedAttachments.length} 个附件`);
      }
    }

    // 并发保护：忙时消息静默入队，空闲后自动处理
    if (entryClearGeneration !== this.getSessionClearGeneration(key)
      || entryStopGeneration !== this.getSessionStopGeneration(key)) return;
    userMessage = prefixCatsUserMessage(speakerNameFromMetadata(msg), userMessage);
    const nativeFeishuContext: NativeFeishuContextHydration | undefined = nativeFeishuTrigger
      ? {
        message: {
          topic: msg.topic,
          chatType: msg.chatType,
          seq: msg.seq,
          metadata: msg.metadata,
          mentions: msg.mentions,
          memberCount: msg.memberCount,
        },
        cloudRestoreStatus: cloudRestoreResult?.status,
        clearGeneration: entryClearGeneration,
        stopGeneration: entryStopGeneration,
      }
      : undefined;

    // Shutdown barrier after pre-turn awaits (cloud restore / attachment
    // download / hydration): if destroy() started meanwhile, drop this turn and
    // never enter the model path (review 2026-08-05).
    if (this.shuttingDown) return;
    if (!session.isBusy?.() && !this.sessionExecutionReservations?.has(key)) {
      const syncedSession = await this.prepareSessionForTurn(
        sessionRoute && sessionRoute.sessionKey === key ? sessionRoute : key,
        conversationTopicId,
        session,
      );
      if (syncedSession) session = syncedSession;
      if (
        this.shuttingDown
        || entryClearGeneration !== this.getSessionClearGeneration(key)
        || entryStopGeneration !== this.getSessionStopGeneration(key)
      ) return;
    }

    if (!this.tryReserveSessionExecution(key, session)) {
      const queue = this.messageQueue.get(key) ?? [];
      queue.push({
        userMessage,
        transcriptInputIds,
        approvalInput: currentUserApprovalInputFromCatsMessage(msg),
        topic: msg.topic,
        conversationTopicId,
        senderId: msg.senderId,
        seq: msg.seq,
        executionScope: msg.executionScope,
        artifactContextRef: msg.artifactContextRef,
        sidebarArtifact: msg.sidebarArtifact,
        artifactTaskRef: msg.artifactTaskRef,
        skillConnectorGrants: msg.skillConnectorGrants,
        deviceGrants: msg.deviceGrants,
        deviceSelection: msg.deviceSelection,
        targetRoutes: msg.targetRoutes,
        roster: msg.roster,
        dispatchedAsTool: msg.envelope?.dispatchedAsTool === true,
        conversationStyle: msg.envelope?.conversationStyle,
        localFileGrants,
        deviceContext: sanitizeDeviceContext(msg.metadata, msg.executionScope),
        receivedAt: Date.now(),
        source: 'user',
        runtimeFeedback,
        nativeFeishuContext,
        clearGeneration: entryClearGeneration,
        stopGeneration: entryStopGeneration,
      });
      this.messageQueue.set(key, queue);
      Logger.info(`[${key}] 主会话忙，消息已入队 (队列长度: ${queue.length})`);
      return;
    }

    this.registerSubAgentPlatformCallbacks(key, msg.topic, msg.senderId, msg.executionScope, entryClearGeneration, entryStopGeneration);

    // 构建通道回调，通过 context 传递给工具（替代 bind/unbind）
    const channel = this.buildChannel(msg.topic, {
      sessionKey: key,
      conversationStyle: msg.envelope?.conversationStyle,
      senderId: msg.senderId,
      channelSource: msg.executionScope?.channelSource,
    });

    const stopTypingHeartbeat = this.startTypingHeartbeat(msg.topic);
    let task: ActiveConversationTask | undefined;

    try {
      let shouldProcess = true;
      if (nativeFeishuContext) {
        shouldProcess = await this.hydrateNativeFeishuGroupContext(
          session,
          nativeFeishuContext,
          key,
        );
      }
      if (shouldProcess && entryStopGeneration === this.getSessionStopGeneration(key)) {
        task = this.beginConversationTask(
          key,
          msg.topic,
          msg.artifactTaskRef,
          sanitizeDeviceContext(msg.metadata, msg.executionScope),
        );
        if (!task) {
          // Shutdown barrier at the call site: never start the model after
          // destroy() even when a pre-turn await resumed afterwards.
          return;
        }
        const activeTask = task;
        // Attribution for run-scoped controls: a follow-up belongs to the person
        // who started this run, and a platform tool dispatch is not a human
        // episode at all.
        activeTask.originatingSenderId = normalizeCatsUid(msg.senderId);
        activeTask.dispatchedAsTool = msg.envelope?.dispatchedAsTool === true;
        this.recordSessionWatchDeviceContext(key, msg.topic, {
          executionScope: msg.executionScope,
          deviceGrants: msg.deviceGrants,
          deviceSelection: msg.deviceSelection,
          targetRoutes: msg.targetRoutes,
        });
        const trustedWatchGrantSessionKey = this.getTrustedWatchDeviceGrantSessionKey(msg.executionScope);
        await this.maybeAutoStartWatchBranches({
          sessionKey: key,
          topic: msg.topic,
          userMessage,
          artifactContextRef: msg.artifactContextRef,
          artifactTaskRef: msg.artifactTaskRef,
          dispatchedAsTool: msg.envelope?.dispatchedAsTool === true,
          deviceGrantSessionKey: trustedWatchGrantSessionKey,
          clearGeneration: entryClearGeneration,
          stopGeneration: entryStopGeneration,
          runtimeFeedback,
        });
        if (
          this.shuttingDown
          || entryClearGeneration !== this.getSessionClearGeneration(key)
          || entryStopGeneration !== this.getSessionStopGeneration(key)
        ) {
          return;
        }
        const captureTarget = captureInterruptedDeviceTarget(activeTask);
        const result = await session.handleMessage(userMessage, {
          transcriptInputIds,
          channel,
          sessionRoute,
          executionScope: msg.executionScope,
          currentUserApprovalInputs: [currentUserApprovalInputFromCatsMessage(msg)],
          artifactContextRef: msg.artifactContextRef,
          resolveSidebarArtifact: this.createSidebarArtifactResolver(msg),
          artifactUIBridge: this.bot?.getArtifactUIBridgeRuntime?.(),
          artifactTaskRef: msg.artifactTaskRef,
          skillConnectorGrants: msg.skillConnectorGrants,
          localDeviceGrant: this.localDeviceGrant,
          watchBranchRuntime: this.buildWatchBranchToolRuntime(key, msg.topic, trustedWatchGrantSessionKey),
          deviceGrants: msg.deviceGrants,
          deviceSelection: msg.deviceSelection,
          targetRoutes: msg.targetRoutes,
          groupRoster: toGroupRosterEntries(msg.roster),
          // 平台把这个 bot 当工具调（另一个 Agent 在另一台机器上等结果）。
          // 只影响本轮注入的一句说明，不进历史：同一会话里人可以接着聊同样的活。
          dispatchedAsTool: msg.envelope?.dispatchedAsTool === true,
          deviceRpc: this.buildDeviceRpcTransport(captureTarget),
          thinToolRpc: this.maybeBuildThinToolRpcTransport(captureTarget),
          localFileGrants,
          runtimeFeedback,
          taskFollowupProvider: this.createTaskFollowupProvider(key, activeTask),
          pendingUserInputProvider: () => this.consumeQueuedUserInput(
            key, msg.executionScope, entryClearGeneration, msg.artifactTaskRef, entryStopGeneration,
            msg,
          ),
          callbacks: this.buildSessionCallbacks(msg.topic, {
            sessionKey: key,
            senderId: msg.senderId,
            channelSource: msg.executionScope?.channelSource,
            clearGeneration: entryClearGeneration,
            promptSeq: msg.seq,
          }),
        });

        if (entryClearGeneration === this.getSessionClearGeneration(key)
          && entryStopGeneration === this.getSessionStopGeneration(key)) {
          // Shutdown fence: destroy() may have timed out its quiesce wait and
          // returned while this model turn was still in flight. Never deliver a
          // late user reply after the connector is gone.
          if (this.shuttingDown) {
            Logger.info(`[${key}] destroy 已开始，丢弃迟到的用户回合结果`);
            return;
          }
          // 最终文本回复
          let replyDelivered = true;
          if (result.visibleToUser && result.text) {
            try {
              await this.sender.reply(msg.topic, result.text, this.replyOptionsFor(key));
            } catch (err: any) {
              replyDelivered = false;
              Logger.warning(`前端通知发送失败 (text): ${err.message}`);
            }
          }
          this.finishConversationTask(key, task, this.taskStatusForResult(result, replyDelivered));
        } else {
          // The turn was superseded by /clear or /stop. Those paths publish a
          // terminal for the run they interrupt, but a clear that lands between
          // beginConversationTask() and here outruns it, and then nothing else
          // ever ends the run: the platform keeps the conversation "running"
          // until the six-hour lease expires. finishConversationTask() is a
          // no-op once the run is retired, so this cannot double-publish.
          this.finishConversationTask(key, task, {
            state: 'cancelled',
            summary: '任务已停止',
          });
          Logger.info(`[${key}] clear/stop 后忽略旧 turn 的返回`);
        }
      }
    } catch (err: any) {
      if (entryClearGeneration === this.getSessionClearGeneration(key)
        && entryStopGeneration === this.getSessionStopGeneration(key)) {
        this.finishConversationTask(key, task, {
          state: 'failed',
          summary: '任务执行失败',
          error: '任务执行失败',
        });
        throw err;
      }
      Logger.info(`[${key}] clear/stop 后忽略旧 turn 的异常`);
      this.finishConversationTask(key, task, {
        state: 'cancelled',
        summary: '任务已停止',
      });
    } finally {
      this.releaseSessionExecution(key);
      stopTypingHeartbeat();
    }

    // 处理忙时排队的消息
    await this.drainMessageQueue(key);
  }

  private async hydrateNativeFeishuGroupContext(
    session: {
      appendDurableContext(
        messages: Array<string | DurableRemoteContextEntry>,
        cursorUpdate?: { source: string; cursor: number },
      ): Promise<boolean>;
      getRemoteContextCursor(source: string): number;
      saveRemoteContextCursor(source: string, cursor: number): boolean;
    },
    hydration: NativeFeishuContextHydration,
    sessionKey: string,
  ): Promise<boolean> {
    const { message: msg, cloudRestoreStatus, clearGeneration } = hydration;
    if (!shouldHydrateCatsCompanyGroupContext(msg)) return true;
    if (clearGeneration !== this.getSessionClearGeneration(sessionKey)) return false;
    const cursorKey = 'catscompany.agent_context';
    try {
      const previousCursor = session.getRemoteContextCursor(cursorKey);
      const nextCursor = Math.max(previousCursor, msg.seq);
      const cursorUpdate = { source: cursorKey, cursor: nextCursor };
      if (isTwoMemberWebGroup(msg)) {
        if (!session.saveRemoteContextCursor(cursorKey, nextCursor)) {
          throw new Error('remote context cursor could not be persisted');
        }
        return true;
      }
      if (cloudRestoreStatus === 'restored' || cloudRestoreStatus === 'empty') {
        if (clearGeneration !== this.getSessionClearGeneration(sessionKey)) return false;
        if (!session.saveRemoteContextCursor(cursorKey, nextCursor)) {
          throw new Error('remote context cursor could not be persisted after cloud restore');
        }
        return true;
      }

      const history = await this.fetchNativeFeishuGroupContextHistory(msg.topic, msg.seq, previousCursor);
      if (clearGeneration !== this.getSessionClearGeneration(sessionKey)) return false;
      const contextEntries = selectNativeFeishuGroupContextEntries(history, previousCursor, msg.seq);
      const persisted = await session.appendDurableContext(contextEntries, cursorUpdate);
      if (clearGeneration !== this.getSessionClearGeneration(sessionKey)) return false;
      if (!persisted) throw new Error('durable group context and cursor could not be persisted');
      if (contextEntries.length > 0) {
        Logger.info(`[${sessionKey}] 已补入 ${contextEntries.length} 条完整群聊消息上下文`);
      }
      return true;
    } catch (err: any) {
      if (clearGeneration !== this.getSessionClearGeneration(sessionKey)) return false;
      Logger.warning(`[${sessionKey}] 群聊历史上下文恢复失败，本次消息不执行: ${err?.message || err}`);
      if (this.sender?.reply) {
        await this.sender.reply(
          msg.topic,
          '群聊历史暂时恢复失败，当前消息尚未处理。请稍后重新发送这条消息。',
        ).catch((replyError: any) => {
          Logger.warning(`[${sessionKey}] 群聊历史恢复失败提示发送失败: ${replyError?.message || replyError}`);
        });
      }
      return false;
    }
  }

  private async fetchNativeFeishuGroupContextHistory(
    topic: string,
    beforeId: number,
    afterSeq: number,
  ): Promise<CatsAgentContextMessage[]> {
    const messagesBySeq = new Map<number, CatsAgentContextMessage>();
    let pageBeforeId = beforeId;
    const signal = AbortSignal.timeout(10_000);

    for (;;) {
      const page = await this.bot.getAgentContextHistory(topic, {
        beforeId: pageBeforeId,
        limit: NATIVE_FEISHU_CONTEXT_PAGE_SIZE,
        signal,
      });
      if (page.topic_id !== topic) {
        throw new Error(`agent context topic mismatch: ${page.topic_id}`);
      }
      if (normalizeCatsUid(page.agent_uid) !== normalizeCatsUid(this.botUid)) {
        throw new Error(`agent context identity mismatch: ${page.agent_uid}`);
      }
      for (const message of page.messages || []) {
        const seq = agentContextMessageSeq(message);
        if (seq > 0 && !messagesBySeq.has(seq)) messagesBySeq.set(seq, message);
      }

      const pageMessages = page.messages || [];
      const reachedPreviousCursor = afterSeq > 0
        && pageMessages.some(message => agentContextMessageSeq(message) <= afterSeq);
      const ordered = [...messagesBySeq.values()]
        .sort((left, right) => agentContextMessageSeq(left) - agentContextMessageSeq(right));
      const reachedClearBoundary = findLastAppliedClearBoundaryIndex(ordered, 'group', this.botUid ?? undefined) >= 0;
      if (
        reachedPreviousCursor
        || reachedClearBoundary
        || !page.has_more
        || page.next_before_id <= 0
      ) {
        return ordered;
      }
      if (page.next_before_id >= pageBeforeId) {
        throw new Error(`agent context pagination did not advance: ${page.next_before_id}`);
      }
      pageBeforeId = page.next_before_id;
    }
  }

  private tryReserveSessionExecution(
    sessionKey: string,
    session: { isBusy?: () => boolean },
  ): boolean {
    const reservations = this.sessionExecutionReservations ??= new Set<string>();
    if (this.sessionForkController?.isLocked(sessionKey) || reservations.has(sessionKey) || session.isBusy?.()) return false;
    reservations.add(sessionKey);
    return true;
  }

  private beginConversationTask(
    sessionKey: string,
    topic: string,
    artifactTaskRef?: string,
    deviceContext?: InterruptedTurnDeviceContext,
  ): ActiveConversationTask | undefined {
    // Shutdown barrier: shutdown 开始后禁止创建新任务（不发 running），
    // 避免 shutdown snapshot 之后出现孤儿任务（排队消息在 drain 中被丢弃而非留下无终态任务）。
    if (this.shuttingDown) return undefined;
    const tasks = this.activeConversationTasks ??= new Map<string, ActiveConversationTask>();
    const active = tasks.get(sessionKey);
    if (active && !active.finished) {
      // The running turn's context is the one the interruption will need, but a
      // newer message may carry a fresher grant (the user connected a device
      // mid-turn), so upgrade rather than ignore it.
      if (deviceContext) active.deviceContext = { ...deviceContext, remoteTarget: active.deviceContext?.remoteTarget };
      return active;
    }

    const task: ActiveConversationTask = {
      runID: `xiaoba-${Date.now().toString(36)}-${randomUUID().slice(0, 8)}`,
      topic,
      artifactTaskRef,
      finished: false,
      ...(deviceContext ? { deviceContext } : {}),
    };
    tasks.set(sessionKey, task);
    this.enqueueConversationTaskStatus(task, {
      state: 'running',
      summary: '正在处理请求',
    });
    return task;
  }

  private finishConversationTask(
    sessionKey: string,
    task: ActiveConversationTask | undefined,
    status: Omit<ConversationTaskStatusInput, 'run_id'>,
    options: { preserveInterruptedTurn?: boolean } = {},
  ): void {
    if (!task || task.finished) return;
    task.finished = true;
    // Any terminal outcome retires the interruption marker: the turn either
    // finished, failed on its own, or the user asked it to stop. Only a
    // process death may leave a marker behind for the next start() to resume.
    //
    // A failed *automatic resume* is the exception, which is why callers can opt
    // out. That failure is not the user's turn ending, it is the recovery of a
    // turn that never ended: retiring the marker there deleted the only record
    // that work was still owed, so the task disappeared without a trace. The
    // marker is kept instead, and the startup scan's existing age window and
    // attempt budget still bound how often it can be retried.
    if (!options.preserveInterruptedTurn) this.clearInterruptedTurn(sessionKey);
    const tasks = this.activeConversationTasks ??= new Map<string, ActiveConversationTask>();
    if (tasks.get(sessionKey) === task) {
      tasks.delete(sessionKey);
    }
    // A control that arrives after this run ends (the classic stop/answer race)
    // must answer `expired`, so the id stays recognizable for a bounded window.
    this.rememberRetiredRun(task.runID);
    // A follow-up that never reached the model boundary dies with its run. This
    // is the primary bound on task-scoped pending text: it survives exactly as
    // long as the episode the user pressed the button on.
    this.expireTaskControlFollowUpForRun(sessionKey, task.runID, 'run_finished');
    if (task.stopRequested) {
      Logger.info(
        `[${sessionKey}] 任务控制 stop 已退出: run=${task.runID}, request=${task.stopRequested.requestId}, `
        + `state=${status.state}, elapsedMs=${Date.now() - task.stopRequested.receivedAt}`,
      );
    }
    this.enqueueConversationTaskStatus(task, status);
  }

  /**
   * Durable per-session helpers for the interrupted-turn marker. Writes go
   * straight to SessionStore because destroy() tears sessions down before the
   * shutdown task sweep runs; both are best-effort so bookkeeping can never
   * break the reply path.
   */
  private markInterruptedTurn(
    sessionKey: string,
    topic: string,
    reason: string,
    deviceContext?: InterruptedTurnDeviceContext,
  ): void {
    try {
      markInterruptedTurnMarker(sessionKey, { topic, reason, ...(deviceContext ? { deviceContext } : {}) });
    } catch (error: any) {
      Logger.warning(`[${sessionKey}] 记录中断标记失败: ${error?.message || error}`);
    }
  }

  private clearInterruptedTurn(sessionKey: string): void {
    try {
      clearInterruptedTurnMarker(sessionKey);
    } catch (error: any) {
      Logger.warning(`[${sessionKey}] 清除中断标记失败: ${error?.message || error}`);
    }
  }

  /**
   * Distinguishes a memory kill from an ordinary restart so the resume notice
   * can tell the user why their task stopped. The kernel does not hand the
   * process a signal before SIGKILL, but the kill is counted in /proc/vmstat,
   * which is readable from the worker and cumulative for the host.
   *
   * The ownership rule lives in classifyShutdownReason() because a single
   * reading cannot answer it -- the counter is cumulative.
   */
  private shutdownInterruptReason(): string {
    return classifyShutdownReason(this.readOomKillCount(), this.lastObservedOomKills);
  }

  /**
   * Captures the host's OOM counter at startup so a later shutdown can tell a
   * kill that happened under this process from one left over in the host's
   * history. Best-effort: no /proc means the reason stays generic.
   */
  private captureOomKillBaseline(): void {
    const oomKills = this.readOomKillCount();
    if (oomKills !== undefined) this.lastObservedOomKills = oomKills;
  }

  private readOomKillCount(): number | undefined {
    // /proc/vmstat is system-wide, cumulative, and readable by an unprivileged
    // process. The cgroup counter is NOT usable here: the deployed unit has
    // MemoryMax=infinity, so the cgroup can never trigger an OOM and
    // memory.events.oom_kill stays 0 forever even when the host OOM killer
    // reaps a 3.4GB python child (verified on worker-bot-bot-bot-9308:
    // memory.max=max, cgroup oom_kill=0, /proc/vmstat oom_kill=3 after three
    // real kills). dmesg would say the same but needs privileges.
    try {
      return parseOomKillCount(fs.readFileSync('/proc/vmstat', 'utf-8'));
    } catch {
      // Not Linux, or /proc is unavailable; the reason stays generic.
      return undefined;
    }
  }

  /**
   * Resumes turns whose previous process died before a terminal state.
   *
   * The marker is written on shutdown, so seeing one after a restart means the
   * worker was killed (the OOM killer gave the process just enough time to run
   * its shutdown path) rather than the user stopping the turn. Recovery is
   * deliberately conservative: only recent interruptions resume, each one is
   * bounded by an attempt budget, and the user always gets a notice first so
   * the conversation never silently continues without them.
   */
  private async resumeInterruptedTurns(): Promise<void> {
    if (this.shuttingDown) return;
    // One scan per process: 'ready' fires again on every reconnect, and a
    // reconnect loop must not replay the same interruption each time.
    if (this.interruptedTurnScanDone) {
      Logger.info('中断任务扫描已执行过，跳过重连触发的重复扫描');
      return;
    }
    this.interruptedTurnScanDone = true;
    let candidates: InterruptedTurnCandidate[] = [];
    try {
      candidates = collectInterruptedTurns({
        stateDir: PathResolver.getDataPath('session-state'),
        maxAgeMs: INTERRUPTED_TURN_MAX_AGE_MS,
        maxAttempts: INTERRUPTED_TURN_MAX_RESUME_ATTEMPTS,
      });
    } catch (error: any) {
      Logger.warning(`扫描中断任务失败: ${error?.message || error}`);
      return;
    }
    if (candidates.length === 0) return;

    Logger.info(`发现 ${candidates.length} 个中断任务，准备自动继续`);
    for (const candidate of candidates) {
      if (this.shuttingDown) return;
      if (!this.connectorReady) return;
      // One resume per session per process: a turn that dies again leaves a
      // fresh marker for the *next* start(), which keeps a crash inside this
      // process from re-entering the resume path in a tight loop.
      if (this.resumedInterruptedTurns.has(candidate.sessionKey)) {
        Logger.info(`[${candidate.sessionKey}] 中断任务本次进程内已恢复过，跳过`);
        continue;
      }
      // A user message received in the meantime means they already took over;
      // finishing their turn beats replaying the interrupted one.
      if (this.activeConversationTasks.has(candidate.sessionKey)) {
        Logger.info(`[${candidate.sessionKey}] 中断任务跳过：会话已有新任务在跑`);
        continue;
      }
      // Isolated per conversation: one session that throws must not cost the
      // others their recovery, and it must not abort the scan loop midway.
      try {
        await this.resumeOneInterruptedTurn(candidate);
      } catch (error: any) {
        Logger.warning(`[${candidate.sessionKey}] 中断任务自动继续失败: ${error?.message || error}`);
      }
    }
  }

  private async resumeOneInterruptedTurn(candidate: InterruptedTurnCandidate): Promise<void> {
    const { sessionKey, topic } = candidate;
    if (this.shuttingDown || !this.connectorReady) return;
    const clearGeneration = this.getSessionClearGeneration(sessionKey);
    const stopGeneration = this.getSessionStopGeneration(sessionKey);
    await this.assertForkLocalContextAvailable({ sessionKey, topicId: topic }, true);
    if (this.shuttingDown || !this.connectorReady
      || clearGeneration !== this.getSessionClearGeneration(sessionKey)
      || stopGeneration !== this.getSessionStopGeneration(sessionKey)
      || this.activeConversationTasks.has(sessionKey)
      || this.activeSessionMessageHandlers?.get(sessionKey)
      || this.sessionForkController?.isLocked(sessionKey)) return;
    // Register only after preflight; rejected missing-context checks must not consume a resume.
    this.resumedInterruptedTurns.add(sessionKey);

    // Claim the session before spending anything. Doing this after the notice
    // would let a user message win the race and leave the user reading
    // "正在自动继续" for a turn that never starts. A busy session is deferred
    // with its marker (and attempt count) intact, so a later start() resumes it
    // with a full budget: /compact or an in-flight turn blocks the resume, it
    // does not cancel it.
    if (this.shuttingDown || !this.connectorReady) return;
    const session = this.sessionManager.getOrCreate(sessionKey);
    if (!this.tryReserveSessionExecution(sessionKey, session)) {
      Logger.info(`[${sessionKey}] 中断任务暂缓：会话正忙，保留标记等待下次启动`);
      return;
    }

    try {
      const attempts = noteResumeAttempt(sessionKey);
      if (attempts === 0 || attempts > INTERRUPTED_TURN_MAX_RESUME_ATTEMPTS) {
        Logger.info(`[${sessionKey}] 中断任务标记已失效或已达自动继续上限，不再重试`);
        return;
      }

      const reason = interruptedTurnReasonLabel(candidate.reason);
      try {
        await this.sender.reply(
          topic,
          `上一轮任务被系统中断（${reason}，不是你的操作），正在自动继续…（第 ${attempts} 次）`,
        );
      } catch (error: any) {
        Logger.warning(`[${sessionKey}] 自动继续提示发送失败: ${error?.message || error}`);
      }

      // The model only sees history, not why its process disappeared, so the
      // notice has to say what happened and where to pick up. Without it the
      // model restarts the work and burns tokens redoing finished steps.
      const notice = [
        `[系统] 上一轮任务被中断（${reason}，非用户取消），进程已重启。`,
        '请从中断处继续：先检查已完成的进度和已生成的文件，不要重复已执行的步骤；',
        '远程电脑上的操作只能在原设备上只读核对。不要补跑远程命令或写入，也不要换到其他设备或 Bot 宿主机。',
        '如果上一轮的目标已经达成，直接给出结论即可。',
      ].join('');

      // The resume turn must not travel the sub-agent feedback path: that path
      // suppresses replies built for sub-agent observations and would swallow the
      // answer the user is still waiting for.
      await this.runTrackedConversationWork(() =>
        this.runInterruptedTurnResume(
          sessionKey,
          topic,
          notice,
          candidate.deviceContext,
          clearGeneration,
          stopGeneration,
          attempts,
        ));
    } finally {
      // Release before draining, matching every other session work path.
      this.releaseSessionExecution(sessionKey);
      // Same contract as those paths: anything the user sent while the resume
      // held the session was queued, and releasing the claim without draining
      // left it unanswered forever -- the user would see the bot go quiet right
      // after it announced it was continuing. This lives in the finally so the
      // exhausted-budget early return hands the session back too.
      try {
        await this.drainMessageQueue(sessionKey);
      } catch (error: any) {
        // A throw from a finally block would replace the original outcome and
        // escape into the unawaited scan task, so it is contained here.
        Logger.warning(`[${sessionKey}] 中断续跑后排空消息队列失败: ${error?.message || error}`);
      }
    }
  }

  /**
   * Recreates the execution identity, device grants and target routes an
   * interrupted turn was running with.
   *
   * The extraction functions are the same ones the normal message path uses,
   * so a resumed turn sees exactly the capabilities the original message
   * carried rather than a parallel interpretation of them. Expired grants are
   * dropped by the extractors themselves.
   */
  private rebuildDeviceContext(sessionKey: string, topic: string, deviceContext?: InterruptedTurnDeviceContext): {
    executionScope?: ExecutionScope;
    deviceGrants?: ScopedDeviceGrant[];
    deviceSelection?: ScopedDeviceSelection;
    targetRoutes?: TargetRoutes;
    remoteOnly?: boolean;
    guard?: DeviceCallGuard;
  } {
    const scope = deviceContext?.executionScope;
    if (!scope || scope.sessionKey !== sessionKey || scope.topicId !== topic) {
      // Nothing was captured (an older marker, or a turn with no device
      // metadata). The resume still runs; it simply has no device access.
      return { remoteOnly: Boolean(deviceContext?.remoteTarget) };
    }
    // The stored scope is a primitive-only copy that matches the ExecutionScope
    // shape (sanitizeExecutionScope validated every required field). The
    // extractors independently require a trusted server-canonical scope, so an
    // untrusted copy yields no grants rather than a forged capability.
    const executionScope = scope as unknown as ExecutionScope;
    const metadata: Record<string, unknown> = {};
    if (deviceContext?.catscoIdentity) metadata.catsco_identity = deviceContext.catscoIdentity;
    if (deviceContext?.xiaobaRuntime) metadata.xiaoba_runtime = deviceContext.xiaobaRuntime;
    if (!executionScope.isTrusted || executionScope.identityTrust !== 'server_canonical' || executionScope.source !== 'catscompany') {
      return { remoteOnly: Boolean(deviceContext?.remoteTarget) };
    }
    const routes = extractCatsCoRuntimeContext(metadata, executionScope)?.routes ?? [];
    const grants = extractCatsCoDeviceGrants(metadata, executionScope) ?? [];
    const selection = extractCatsCoDeviceSelection(metadata, executionScope);
    const recorded = deviceContext?.remoteTarget;
    const sameTarget = (left: InterruptedTurnRemoteTarget, right: InterruptedTurnRemoteTarget) =>
      left.ownerUserId === right.ownerUserId && left.deviceId === right.deviceId;
    // Older markers have no dispatch record. Only infer a target if the
    // original authorization context could address exactly one device.
    const first = grants[0];
    const pinned = recorded === 'multiple' ? undefined : recorded
      ?? (first && grants.every(grant => sameTarget(first, grant)) ? first : undefined);
    const targetRoutes = pinned ? buildTargetRoutes(routes.filter(route => sameTarget(route, pinned))) : undefined;
    const deviceGrants = targetRoutes && pinned ? grants.filter(grant => sameTarget(grant, pinned)) : [];
    const deviceSelection = targetRoutes && selection ? {
      ...selection,
      candidates: selection.candidates?.filter(candidate => candidate.deviceId === pinned?.deviceId
        && (candidate.ownerUserId || selection.actorUserId) === pinned?.ownerUserId),
    } : undefined;
    const guard: DeviceCallGuard = (target, toolName, grant) => {
      if (!isRemoteReadonlyTool(toolName, toolName as DeviceGrantOperation)) {
        return { ok: false, errorCode: 'PERMISSION_DENIED', retryable: false,
          message: '中断前远程操作的结果可能未知。自动续跑只允许在原设备上读取核对，执行命令或写入需要新的用户请求。' };
      }
      if (!targetRoutes || !pinned || !sameTarget(pinned, target) || !grant?.grantId) {
        return { ok: false, errorCode: 'PERMISSION_DENIED', retryable: false,
          message: '自动续跑无法确认原设备及其授权，请重新发送请求。' };
      }
      // The normal RPC path checks current platform authorization, device
      // instance and online status before forwarding, even for permanent grants.
      return undefined;
    };
    return {
      executionScope,
      deviceGrants,
      ...(deviceSelection ? { deviceSelection } : {}),
      ...(targetRoutes ? { targetRoutes } : {}),
      remoteOnly: Boolean(recorded),
      guard,
    };
  }

  private async runInterruptedTurnResume(
    sessionKey: string,
    topic: string,
    notice: string,
    deviceContext?: InterruptedTurnDeviceContext,
    clearGeneration = this.getSessionClearGeneration(sessionKey),
    stopGeneration = this.getSessionStopGeneration(sessionKey),
    attempt = 1,
  ): Promise<void> {
    await this.assertForkLocalContextAvailable({ sessionKey, topicId: topic }, true);
    if (this.shuttingDown || !this.connectorReady
      || clearGeneration !== this.getSessionClearGeneration(sessionKey)
      || stopGeneration !== this.getSessionStopGeneration(sessionKey)
      || this.sessionForkController?.isLocked(sessionKey)) return;
    // The session was claimed by resumeOneInterruptedTurn() before any
    // user-visible side effect; this only runs the turn.
    let session = this.sessionManager.getOrCreate(sessionKey);
    {
      const synced = await this.prepareSessionForTurn(sessionKey, topic, session);
      if (synced) session = synced;
      if (
        this.shuttingDown
        || clearGeneration !== this.getSessionClearGeneration(sessionKey)
        || stopGeneration !== this.getSessionStopGeneration(sessionKey)
      ) return;
    }
    // A resume is a real turn, so it needs its own run. It used to run with no
    // ActiveConversationTask at all: the platform then kept whatever terminal
    // the previous process published (stale) for the whole resume, so the user
    // watched a dead run while the agent worked, and no end of the resume could
    // ever be reported. beginConversationTask() mints a fresh run and publishes
    // running; it also refuses once destroy() has begun, which is the reason the
    // marker is left alone there instead of being cleared.
    const task = this.beginConversationTask(sessionKey, topic, undefined, deviceContext);
    if (!task) {
      Logger.info(`[${sessionKey}] 中断恢复未开始：connector 正在 shutdown，保留中断标记`);
      return;
    }
    const stopTypingHeartbeat = this.startTypingHeartbeat(topic);
    // Rebuild the device access the interrupted turn had. A resume carries no
    // metadata of its own, so without this the turn has no execution scope,
    // no device grants and no target routes: the user-device tools are denied
    // and the model is told "No user computer targets are currently
    // available", stranding exactly the tasks this feature rescues.
    const resumedContext = this.rebuildDeviceContext(sessionKey, topic, deviceContext);
    try {
      let result: {
        text?: string;
        visibleToUser?: boolean;
        taskOutcome?: 'completed' | 'failed' | 'cancelled';
        contextPersistenceFailed?: boolean;
      };
      try {
        result = await session.handleRuntimeObservation(notice, {
          // senderId is not read by either builder (both key off topic and
          // channelSource), so it is omitted rather than filled with a
          // placeholder that implies semantics it does not have.
          channel: this.buildChannel(topic, { sessionKey }),
          callbacks: this.buildSessionCallbacks(topic, { sessionKey }),
          source: 'interrupted_turn_resume',
          executionScope: resumedContext.executionScope,
          deviceGrants: resumedContext.deviceGrants,
          deviceSelection: resumedContext.deviceSelection,
          targetRoutes: resumedContext.targetRoutes,
          localDeviceGrant: this.localDeviceGrant,
          deviceRpc: this.buildDeviceRpcTransport(resumedContext.guard, resumedContext.remoteOnly),
          thinToolRpc: this.maybeBuildThinToolRpcTransport(resumedContext.guard),
        });
      } catch (error: any) {
        if (this.shuttingDown) {
          // destroy() owns this run from here on: its sweep can see the task
          // (registered above), publishes stale for it and rewrites the marker.
          // Finishing it here would beat the sweep to the terminal and drop the
          // record that the interrupted work is still owed.
          Logger.info(`[${sessionKey}] destroy 已开始，丢弃迟到的中断恢复失败结果`);
          return;
        }
        if (clearGeneration !== this.getSessionClearGeneration(sessionKey)
          || stopGeneration !== this.getSessionStopGeneration(sessionKey)) {
          // /clear or /stop already published this run's terminal.
          this.finishConversationTask(sessionKey, task, {
            state: 'cancelled',
            summary: '任务已停止',
          });
          Logger.info(`[${sessionKey}] clear/stop 后忽略中断恢复的异常`);
          return;
        }
        // The resume turn is an internal observation, so it produces no reply of
        // its own. Logging the failure left the user reading "正在自动继续…"
        // forever, with no way to tell whether to wait or resend.
        await this.reportInterruptedResumeFailure(sessionKey, topic, attempt, error);
        this.finishConversationTask(sessionKey, task, {
          state: 'failed',
          summary: '中断任务自动继续失败',
          error: '中断任务自动继续失败',
        }, { preserveInterruptedTurn: true });
        Logger.warning(
          `[${sessionKey}] 中断恢复回合失败（第 ${attempt} 次），已保留中断标记: ${error?.message || error}`,
        );
        return;
      }
      if (this.shuttingDown) {
        Logger.info(`[${sessionKey}] destroy 已开始，丢弃迟到的中断恢复结果`);
        return;
      }
      if (clearGeneration !== this.getSessionClearGeneration(sessionKey)
        || stopGeneration !== this.getSessionStopGeneration(sessionKey)) {
        // The interrupting path already published cancelled for this run.
        // finishConversationTask() is a no-op on a retired run, so this can only
        // race a clear that landed without one -- never revive the run.
        this.finishConversationTask(sessionKey, task, {
          state: 'cancelled',
          summary: '任务已停止',
        });
        Logger.info(`[${sessionKey}] clear/stop 后忽略中断恢复的返回`);
        return;
      }
      let replyDelivered = true;
      if (result.visibleToUser && result.text) {
        try {
          await this.sender.reply(topic, result.text, this.replyOptionsFor(sessionKey));
        } catch (error: any) {
          replyDelivered = false;
          Logger.warning(`[${sessionKey}] 中断恢复回复发送失败: ${error?.message || error}`);
        }
      }
      const status = this.taskStatusForResult(result, replyDelivered);
      // A resumed turn that ran and reported failure (provider error, credit
      // pause, undelivered reply) is still an unfinished interruption from the
      // user's point of view, so its marker survives for one more bounded
      // attempt. completed/cancelled end the work and retire it.
      // However, if the turn itself executed and only final context persistence
      // failed, lock the marker into manualReviewRequired so startup scan skips
      // auto-replaying already-executed side-effecting operations.
      if (result.contextPersistenceFailed) {
        this.finishConversationTask(sessionKey, task, status, { preserveInterruptedTurn: true });
        markInterruptedTurnManualReview(sessionKey, {
          topic,
          reason: 'context_persistence_failed',
          deviceContext,
        });
      } else {
        this.finishConversationTask(sessionKey, task, status, {
          preserveInterruptedTurn: status.state === 'failed',
        });
      }
    } finally {
      stopTypingHeartbeat();
      // Last-resort fence: an unexpected throw between begin and finish must not
      // leave the run published as running until the six-hour lease expires.
      // finishConversationTask() is a no-op on a retired run, so the explicit
      // outcomes above still win.
      if (!task.finished && !this.shuttingDown) {
        this.finishConversationTask(sessionKey, task, {
          state: 'failed',
          summary: '中断任务自动继续失败',
          error: '中断任务自动继续失败',
        }, { preserveInterruptedTurn: true });
      }
    }
  }

  /**
   * Tells the user that the automatic resume of their interrupted turn failed.
   *
   * The resume runs as an internal runtime observation, so the only reply the
   * user would ever see is the one this method sends. It also states whether an
   * automatic retry is still possible: "下次启动会再试" and "请重新发送" are
   * very different instructions, and the attempt budget is invisible otherwise.
   */
  private async reportInterruptedResumeFailure(
    sessionKey: string,
    topic: string,
    attempt: number,
    error: any,
  ): Promise<void> {
    const detail = String(error?.message || error || '未知错误')
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, 200) || '未知错误';
    const remaining = Math.max(0, INTERRUPTED_TURN_MAX_RESUME_ATTEMPTS - attempt);
    const nextStep = remaining > 0
      ? '已保留中断记录，下次启动会再自动继续一次。'
      : '自动继续次数已用完，请重新发送任务。';
    try {
      await this.sender.reply(
        topic,
        `自动继续上一轮任务失败（第 ${attempt}/${INTERRUPTED_TURN_MAX_RESUME_ATTEMPTS} 次）：${detail}。${nextStep}`,
        this.replyOptionsFor(sessionKey),
      );
    } catch (replyError: any) {
      Logger.warning(`[${sessionKey}] 中断恢复失败提示发送失败: ${replyError?.message || replyError}`);
    }
  }

  private cancelConversationTask(sessionKey: string, summary = '任务已停止'): void {
    this.finishConversationTask(sessionKey, this.activeConversationTasks?.get(sessionKey), {
      state: 'cancelled',
      summary,
    });
  }

  private enqueueConversationTaskStatus(
    task: ActiveConversationTask,
    status: Omit<ConversationTaskStatusInput, 'run_id'>,
  ): void {
    const payload: ConversationTaskStatusInput = {
      run_id: task.runID,
      ...(task.artifactTaskRef ? { artifact_task_ref: task.artifactTaskRef } : {}),
      ...status,
    };
    const statusTasks = this.taskStatusTasks ??= new Map<string, Promise<void>>();
    const previous = statusTasks.get(task.topic) ?? Promise.resolve();
    const next = previous
      .catch(() => undefined)
      .then(() => this.sendConversationTaskStatus(task.topic, payload))
      .catch((error: any) => {
        // Task status is supplementary. A connectivity problem must not affect the reply path.
        Logger.warning(`[${task.topic}] 任务状态上报失败: ${error?.message || error}`);
      });

    statusTasks.set(task.topic, next);
    void next.finally(() => {
      if (statusTasks.get(task.topic) === next) {
        statusTasks.delete(task.topic);
      }
    }).catch(() => undefined);
  }

  /**
   * Publishes one task status, retrying a terminal one a couple of times.
   *
   * The terminal status is the only signal that ends the platform's running
   * indicator for the run, and it used to be sent exactly once: a socket blip
   * lost it for good, the warning was logged, and the conversation stayed
   * "running" until the six-hour lease expired. Retries stay inside the same
   * per-topic queue, so running → terminal is never reordered. A long outage
   * is still handled by the platform's disconnected-bot recovery.
   */
  private async sendConversationTaskStatus(
    topic: string,
    status: ConversationTaskStatusInput,
  ): Promise<void> {
    const terminal = ['completed', 'failed', 'cancelled', 'stale'].includes(status.state);
    const delays = terminal ? this.taskStatusRetryDelaysMs : [];
    for (let attempt = 0; ; attempt += 1) {
      try {
        await this.sender.sendTaskStatus(topic, status);
        return;
      } catch (error) {
        if (attempt >= delays.length) throw error;
        await new Promise(resolve => setTimeout(resolve, delays[attempt]));
      }
    }
  }

  private taskStatusForResult(
    result: { text?: string; taskOutcome?: 'completed' | 'failed' | 'cancelled'; contextPersistenceFailed?: boolean },
    replyDelivered: boolean,
  ): Omit<ConversationTaskStatusInput, 'run_id'> {
    const text = String(result.text || '');
    if (result.taskOutcome === 'cancelled' || text.startsWith('已停止当前请求')) {
      return { state: 'cancelled', summary: '任务已停止' };
    }
    if (result.contextPersistenceFailed) {
      return { state: 'failed', summary: '会话历史保存失败，需人工核验产物', error: '会话历史保存失败，需人工核验产物' };
    }
    if (result.taskOutcome === 'failed' || text.startsWith('处理消息时出错:')) {
      return { state: 'failed', summary: '任务执行失败', error: '任务执行失败' };
    }
    if (!replyDelivered) {
      return { state: 'failed', summary: '回复发送失败', error: '回复发送失败' };
    }
    return { state: 'completed', summary: '任务已完成' };
  }

  private async finishActiveConversationTasksForShutdown(timeoutMs = 3_000): Promise<void> {
    const activeTasks = Array.from(this.activeConversationTasks.entries());
    for (const [sessionKey, task] of activeTasks) {
      // The marker is preserved across the terminal on purpose: the sweep always
      // rewrites it right after, and a clear-then-write pair reset the resumption
      // budget to zero every restart. That turned a resume which keeps dying into
      // an unbounded kill-resume-kill loop -- exactly what the attempt budget
      // exists to stop. markInterruptedTurn() keeps the stored attempt count.
      //
      // Order still matters: this is the durable record that the next start()
      // resumes instead of leaving the conversation looking dead (2026-09-29: the
      // model was killed mid-turn and the user had to type "继续" by hand), and the
      // rewrite also refreshes topic/reason/startedAt for this shutdown.
      this.finishConversationTask(sessionKey, task, {
        state: 'stale',
        summary: 'Agent 正在重启，本次任务已自动中止，可重新发送',
        error: 'connector shutdown before terminal task status',
      }, { preserveInterruptedTurn: true });
      if (!task.skipInterruptedTurnRecovery) {
        this.markInterruptedTurn(sessionKey, task.topic, this.shutdownInterruptReason(), task.deviceContext);
      }
    }

    const pending = Array.from(this.taskStatusTasks.values());
    if (pending.length === 0) return;

    let timeout: NodeJS.Timeout | undefined;
    await Promise.race([
      Promise.allSettled(pending),
      new Promise<void>(resolve => {
        timeout = setTimeout(resolve, Math.max(1, timeoutMs));
      }),
    ]);
    if (timeout) clearTimeout(timeout);
  }

  private releaseSessionExecution(
    sessionKey: string,
    options?: { fromExternalWakeup?: boolean },
  ): void {
    this.sessionExecutionReservations?.delete(sessionKey);
    if (!this.shuttingDown && this.wakeupDispatcher) {
      const fromExternalWakeup = options?.fromExternalWakeup === true;
      queueMicrotask(() => {
        if (!this.shuttingDown) {
          if (fromExternalWakeup) {
            this.wakeupDispatcher?.scheduleSession(sessionKey);
          } else {
            this.wakeupDispatcher?.notifySessionReady(sessionKey);
          }
        }
      });
    }
  }

  private getSessionClearGeneration(sessionKey: string): number {
    return this.sessionClearGenerations?.get(sessionKey) ?? 0;
  }

  private bumpSessionClearGeneration(sessionKey: string): void {
    const generations = this.sessionClearGenerations ??= new Map<string, number>();
    generations.set(sessionKey, this.getSessionClearGeneration(sessionKey) + 1);
  }

  private getSessionStopGeneration(sessionKey: string): number {
    return this.sessionStopGenerations?.get(sessionKey) ?? 0;
  }

  private bumpSessionStopGeneration(sessionKey: string): number {
    const next = this.getSessionStopGeneration(sessionKey) + 1;
    const generations = this.sessionStopGenerations ??= new Map<string, number>();
    generations.set(sessionKey, next);
    return next;
  }

  private async assertForkLocalContextAvailable(
    sessionRoute: { sessionKey: string; topicId: string }, requireDurable = false,
  ): Promise<void> {
    const store = SessionStore.getInstance();
    if (store.getForkIdentity(sessionRoute.sessionKey)) {
      store.readContextForFork(sessionRoute.sessionKey);
      return;
    }
    if (store.hasSession(sessionRoute.sessionKey)
      || (!requireDurable && this.sessionManager.get(sessionRoute.sessionKey))) return;
    const status = await this.bot.getSessionFork(sessionRoute.topicId);
    if (status) throw new Error(`session_fork_local_context_missing:${status.state}`);
  }

  private async ensureCloudSessionRestored(
    msg: ParsedCatsMessage,
    sessionRoute: ReturnType<typeof createCatsCoSessionRoute>,
  ): Promise<CloudSessionRestoreResult> {
    if (this.sessionManager.get(sessionRoute)) {
      return {
        status: 'local_present',
        restoredMessages: 0,
        fetchedMessages: 0,
        compressed: false,
      };
    }
    if (sessionRoute.topicType !== 'p2p' && sessionRoute.topicType !== 'group') {
      return {
        status: 'skipped',
        restoredMessages: 0,
        fetchedMessages: 0,
        compressed: false,
      };
    }
    // 平台派活的会话不拉云端历史：
    //
    //  1. **隔离**：一次调用一个会话，就该从干净上下文开始。云端历史是按 topic
    //     取的，而 tool 调用的 topic 就是主人和这个 bot 的私聊 —— 拉进来等于把
    //     上一个任务的判断（甚至主人和 bot 的私人聊天）灌进这次调用的上下文。
    //  2. **自足**：平台已经把这次要干的活放进消息里了，不需要历史兜底。
    //  3. **可续**：同一个 session_id 的追问走本地会话（上面 local_present 那条），
    //     不依赖云端。
    //
    // 注意不能用 `skipped`：调用方把 skipped 当「恢复失败」会回一句失败提示，
    // 而这里是有意不恢复，应该直接继续往下跑。
    if (msg.envelope?.botSessionId) {
      return {
        status: 'local_present',
        restoredMessages: 0,
        fetchedMessages: 0,
        compressed: false,
      };
    }

    const key = sessionRoute.sessionKey;
    const existing = this.cloudSessionRestorePromises.get(key);
    if (existing) {
      const result = await existing;
      if (result.status === 'restored' || result.status === 'empty' || result.status === 'local_present') {
        return {
          status: 'local_present',
          restoredMessages: 0,
          fetchedMessages: 0,
          compressed: false,
        };
      }
      return result;
    }

    const abortController = new AbortController();
    (this.cloudSessionRestoreAbortControllers ??= new Map()).set(key, abortController);
    const restore = this.assertForkLocalContextAvailable(sessionRoute)
      .then(() => {
        abortController.signal.throwIfAborted();
        return this.restoreCloudSessionWithStatus(msg, sessionRoute, abortController.signal);
      })
      .catch((error): CloudSessionRestoreResult => ({ status: 'failed', restoredMessages: 0,
        fetchedMessages: 0, compressed: false, error }))
      .finally(() => {
        if (this.cloudSessionRestorePromises.get(key) === restore) {
          this.cloudSessionRestorePromises.delete(key);
        }
        if (this.cloudSessionRestoreAbortControllers?.get(key) === abortController) {
          this.cloudSessionRestoreAbortControllers.delete(key);
        }
      });
    this.cloudSessionRestorePromises.set(key, restore);
    return restore;
  }

  private async restoreCloudSessionWithStatus(
    msg: ParsedCatsMessage,
    sessionRoute: ReturnType<typeof createCatsCoSessionRoute>,
    clearSignal?: AbortSignal,
  ): Promise<CloudSessionRestoreResult> {
    let statusTimer: ReturnType<typeof setTimeout> | undefined;
    try {
      statusTimer = setTimeout(() => {
        void this.sender.sendThinking(msg.topic, '正在恢复并整理这段对话的云端上下文...').catch((error: any) => {
          Logger.warning(`云端会话恢复提示发送失败: ${error?.message || error}`);
        });
      }, 800);

      const timeoutSignal = AbortSignal.timeout(resolveCloudRestoreTimeoutMs());
      const signal = clearSignal
        ? combineAbortSignals([clearSignal, timeoutSignal])
        : timeoutSignal;
      return await this.cloudSessionRestorer.restoreIfMissing({
        sessionKey: sessionRoute.sessionKey,
        topicId: sessionRoute.topicId,
        topicType: sessionRoute.topicType === 'group' ? 'group' : 'p2p',
        agentId: sessionRoute.agentId || this.botUid || '',
        currentSeq: Number(msg.seq || sessionRoute.channelSeq || 0),
        signal,
      });
    } finally {
      if (statusTimer) clearTimeout(statusTimer);
    }
  }

  /**
   * 从 MessageContext 解析为 ParsedCatsMessage
   */
  private parseMessage(ctx: MessageContext): ParsedCatsMessage | null {
    const text = typeof ctx.text === 'string' ? ctx.text : '';
    const chatType = ctx.isGroup ? 'group' : 'p2p';

    // 检测 rich content 中的文件/图片
    let file: CatsFileInfo | undefined;
    const files: CatsFileInfo[] = [];
    const blockTextParts: string[] = [];
    let content = ctx.content;
    const seenFileUrls = new Set<string>();
    const appendFile = (candidate: CatsFileInfo) => {
      if (typeof candidate.url !== 'string') return;
      const url = candidate.url.trim();
      if (!url || seenFileUrls.has(url)) return;
      seenFileUrls.add(url);
      const normalized = { ...candidate, url };
      files.push(normalized);
      if (!file) file = normalized;
    };

    if (Array.isArray(ctx.content_blocks)) {
      for (const block of ctx.content_blocks) {
        if (!block || typeof block !== 'object') continue;
        const typedBlock = block as any;
        if (typedBlock.type === 'text' && typeof typedBlock.text === 'string' && typedBlock.text.trim()) {
          blockTextParts.push(typedBlock.text);
          continue;
        }
        if ((typedBlock.type === 'file' || typedBlock.type === 'image') && typedBlock.payload) {
          const payload = typedBlock.payload;
          const url = typeof payload.url === 'string' ? payload.url : '';
          if (!url) continue;
          appendFile({
            url,
            fileName: payload.name || payload.file_name || (typedBlock.type === 'image' ? 'image.png' : 'unknown'),
            type: typedBlock.type === 'image' ? 'image' : 'file',
          });
        }
      }
    }

    // 如果 content 是 JSON 字符串，先解析
    if (typeof content === 'string') {
      try {
        content = JSON.parse(content);
      } catch {
        // 解析失败，保持原样
      }
    }

    if (typeof content === 'object' && content !== null) {
      const rich = content as any;
      if (rich.type === 'file' && rich.payload) {
        appendFile({
          url: rich.payload.url,
          fileName: rich.payload.name || 'unknown',
          type: 'file',
        });
      } else if (rich.type === 'image' && rich.payload) {
        appendFile({
          url: rich.payload.url,
          fileName: rich.payload.name || 'image.png',
          type: 'image',
        });
      }
    }

    // content_blocks 里的 text block 是新协议的 canonical 用户文本；
    // 顶层 content 可能只是附件摘要，因此只作为没有 text block 时的 fallback。
    const blockText = blockTextParts.join('\n\n');
    const mergedText = blockText || text;
    const userText = isCatsCoAttachmentSummaryText(mergedText, files) ? '' : mergedText;
    if (!userText && files.length === 0) return null;
    const messageText = userText;
    const envelope = createCatsCoMessageEnvelope({
      topic: ctx.topic,
      isGroup: ctx.isGroup,
      senderId: ctx.senderId,
      seq: ctx.seq,
      text: messageText,
      metadata: ctx.metadata,
      botUid: this.botUid,
    });
    const executionScope = createExecutionScope(envelope);
    const targetRoutes = extractCatsCoRuntimeContext(ctx.metadata, executionScope);
    if (targetRoutes?.routes?.length) {
      Logger.info(`[CatsCompany][xiaoba_runtime] parsed target routes: topic=${ctx.topic}, sender=${ctx.senderId}, routes=${targetRoutes.routes.map(route => `${route.userName || route.userId || '?'}:${route.ownerUserId}/${route.deviceId}/${route.os}`).join(', ')}`);
    } else {
      Logger.info(`[CatsCompany][xiaoba_runtime] no target routes parsed: topic=${ctx.topic}, sender=${ctx.senderId}`);
    }

    const skillConnectorGrants = extractCatsCoSkillConnectorGrants(ctx.metadata, executionScope);
    logCatsCoSkillConnectorMetadata(ctx, executionScope, skillConnectorGrants);

    return {
      topic: ctx.topic,
      chatType,
      senderId: ctx.senderId,
      seq: ctx.seq ?? 0,
      text: messageText,
      mentions: ctx.mentions,
      memberCount: ctx.memberCount,
      botCount: ctx.botCount,
      roster: ctx.roster,
      activated: ctx.activated,
      rawContent: ctx.content,
      metadata: ctx.metadata,
      envelope,
      executionScope,
      artifactContextRef: envelope.artifactContextRef,
      sidebarArtifact: envelope.sidebarArtifact,
      artifactTaskRef: envelope.artifactTaskRef,
      skillConnectorGrants,
      deviceGrants: extractCatsCoDeviceGrants(ctx.metadata, executionScope),
      deviceSelection: extractCatsCoDeviceSelection(ctx.metadata, executionScope),
      targetRoutes,
      file: files[0],
      files,
    };
  }

  /**
   * 处理子智能体反馈注入。
   *
   * 入口统一收口到 shutdown fence + in-flight 计数：子智能体完成回调可能在
   * destroy() 开始后才触发，这里必须保证它既不能启动新的模型回合，也要被
   * destroy() 的 quiesce 等待（见 runTrackedConversationWork）。
   */
  private async handleSubAgentFeedback(
    sessionKey: string,
    topic: string,
    senderId: string,
    text: string,
    executionScope?: ParsedCatsMessage['executionScope'],
    clearGeneration = this.getSessionClearGeneration(sessionKey),
    stopGeneration = this.getSessionStopGeneration(sessionKey),
  ): Promise<void> {
    const barrier = this.sessionForkController?.waitForSession(sessionKey);
    if (barrier) await barrier;
    await this.runTrackedConversationWork(() =>
      this.handleSubAgentFeedbackInner(sessionKey, topic, senderId, text, executionScope, clearGeneration, stopGeneration));
  }

  private async handleSubAgentFeedbackInner(
    sessionKey: string,
    topic: string,
    senderId: string,
    text: string,
    executionScope?: ParsedCatsMessage['executionScope'],
    clearGeneration = this.getSessionClearGeneration(sessionKey),
    stopGeneration = this.getSessionStopGeneration(sessionKey),
  ): Promise<void> {
    if (clearGeneration !== this.getSessionClearGeneration(sessionKey)
      || stopGeneration !== this.getSessionStopGeneration(sessionKey)) return;
    const subAgentManager = SubAgentManager.getInstance();
    const resultObservationHandling = subAgentManager.getResultObservationHandlingForParent(sessionKey, text);
    if (resultObservationHandling === 'drop') {
      Logger.info(`[${sessionKey}] 子智能体完成 observation 已由 wait_subagents 消费，跳过回流处理`);
      return;
    }

    let session = this.sessionManager.getOrCreate(sessionKey);
    if (!session.isBusy?.()) {
      const synced = await this.prepareSessionForTurn(sessionKey, topic, session);
      if (synced) session = synced;
      if (
        clearGeneration !== this.getSessionClearGeneration(sessionKey)
        || stopGeneration !== this.getSessionStopGeneration(sessionKey)
      ) return;
    }

    this.registerSubAgentPlatformCallbacks(sessionKey, topic, senderId, executionScope, clearGeneration, stopGeneration);

    const channel = this.buildChannel(topic, {
      sessionKey,
      senderId,
      channelSource: executionScope?.channelSource,
    });

    const suppressFinalResponse = resultObservationHandling !== 'notify'
      && shouldSuppressSubAgentObservationReply(text);
    const creditRoot = currentCreditTask();
    const creditEnabled = creditRoot?.snapshot.enabled === true;
    if (suppressFinalResponse && !creditEnabled) {
      this.scheduleSubAgentCompletionBatch(sessionKey, topic, senderId, text, executionScope);
      await this.drainMessageQueue(sessionKey);
      return;
    }

    if (creditEnabled) {
      // Await delivery in the child's root scope so finish cannot precede result processing.
      while (!this.tryReserveSessionExecution(sessionKey, session)) {
        if (this.shuttingDown || creditRoot.snapshot.state !== 'running'
          || clearGeneration !== this.getSessionClearGeneration(sessionKey)
          || stopGeneration !== this.getSessionStopGeneration(sessionKey)) return;
        await new Promise(resolve => setTimeout(resolve, 50));
      }
    } else if (!this.tryReserveSessionExecution(sessionKey, session)) {
      this.enqueueSubAgentFeedback(sessionKey, topic, senderId, text, executionScope, 0, clearGeneration, stopGeneration);
      Logger.info(`[${sessionKey}] 主会话忙，子智能体反馈已入队`);
      return;
    }

    const stopTypingHeartbeat = suppressFinalResponse ? () => undefined : this.startTypingHeartbeat(topic);
    let typingHeartbeatStopped = false;
    const stopTypingHeartbeatOnce = () => {
      if (typingHeartbeatStopped) return;
      typingHeartbeatStopped = true;
      stopTypingHeartbeat();
    };

    try {
      const result = await session.handleRuntimeObservation(text, {
        channel,
        callbacks: suppressFinalResponse ? undefined : this.buildSessionCallbacks(topic, {
          sessionKey,
          senderId,
          channelSource: executionScope?.channelSource,
          clearGeneration,
        }),
        source: 'subagent_result',
        suppressFinalResponse,
        executionScope,
        localDeviceGrant: this.localDeviceGrant,
        deviceRpc: this.buildDeviceRpcTransport(),
        thinToolRpc: this.maybeBuildThinToolRpcTransport(),
      });
      if (clearGeneration !== this.getSessionClearGeneration(sessionKey)) {
        Logger.info(`[${sessionKey}] clear 后忽略旧子智能体反馈结果`);
      } else if (this.shuttingDown) {
        // Shutdown fence: destroy() may have timed out its quiesce wait and
        // returned while this sub-agent feedback model turn was still in
        // flight. Do not deliver a reply, do not requeue, do not mark handled.
        Logger.info(`[${sessionKey}] destroy 已开始，丢弃迟到的子智能体反馈结果`);
      } else if (result.text === BUSY_MESSAGE) {
        this.enqueueSubAgentFeedback(sessionKey, topic, senderId, text, executionScope, 0, clearGeneration, stopGeneration);
        Logger.info(`[${sessionKey}] 主会话竞态忙碌，子智能体反馈已入队`);
      } else {
        subAgentManager.markResultObservationHandledForParent(sessionKey, text);
        if (result.text.startsWith('处理消息时出错:')) {
          try {
            await this.sender.reply(topic, result.text, this.replyOptionsFor(sessionKey));
          } catch (err: any) {
            Logger.warning(`错误消息发送失败: ${err.message}`);
          }
        } else if (result.visibleToUser && result.text) {
          try {
            await this.sender.reply(topic, result.text, this.replyOptionsFor(sessionKey));
          } catch (err: any) {
            Logger.warning(`子智能体结果回复发送失败: ${err.message}`);
          }
        }
      }
    } catch (err: any) {
      if (clearGeneration === this.getSessionClearGeneration(sessionKey)) {
        // Shutdown fence: destroy() 已开始时不再入队重试，避免在已清空/销毁的
        // 队列中留下不可消费的内存条目（与 batch/queue 的 catch 对齐）。
        if (this.shuttingDown) {
          Logger.info(`[${sessionKey}] destroy 已开始，跳过子智能体反馈失败重试`);
        } else {
          this.enqueueSubAgentFeedback(sessionKey, topic, senderId, text, executionScope, 1, clearGeneration, stopGeneration);
          Logger.warning(`[${sessionKey}] 子智能体反馈执行异常，已入队重试: ${err?.message || err}`);
        }
      }

    } finally {
      this.releaseSessionExecution(sessionKey);
      stopTypingHeartbeatOnce();
    }

    await this.drainMessageQueue(sessionKey);
  }

  private enqueueSubAgentFeedback(
    sessionKey: string,
    topic: string,
    senderId: string,
    text: string,
    executionScope?: ParsedCatsMessage['executionScope'],
    attempts = 0,
    clearGeneration = this.getSessionClearGeneration(sessionKey),
    stopGeneration = this.getSessionStopGeneration(sessionKey),
  ): void {    const queue = this.messageQueue.get(sessionKey) ?? [];
    queue.push({
      userMessage: text,
      topic,
      senderId,
      seq: 0,
      executionScope: executionScope ?? createExecutionScope(createCatsCoMessageEnvelope({
        topic,
        senderId,
        text,
      })),
      receivedAt: Date.now(),
      source: 'subagent_feedback',
      clearGeneration,
      stopGeneration,
      attempts,
    });
    this.messageQueue.set(sessionKey, queue);
  }

  /**
   * 处理平台服务 run 回执（设计 §19）：命中登记项 → 把结果作为一轮上下文唤醒原会话。
   * 幂等由路由保证（receipt_id 24h 去重 + run 只消费一次）；未登记/重复回执直接忽略。
   */
  private async handleServiceRunReceipt(receipt: ServiceRunReceipt): Promise<void> {
    const consumed = serviceRunReceiptRouter.consume(receipt);
    if (!consumed) {
      Logger.info(`[CatsCompany] 忽略服务回执（未登记或重复投递）: run=${receipt?.run_id || '-'}`);
      return;
    }
    await this.deliverServiceRunReceipt(consumed);
  }

  /**
   * 把已认领的服务 run 回执投出去：暂停态直接给用户摘要，否则排队唤醒原会话。
   * 完成语义与算力回执一致：回合真的跑完才由 `finishReceiptTurn()` 删掉磁盘登记。
   */
  private async deliverServiceRunReceipt(
    consumed: ConsumedServiceRunReceipt,
    options: { replayed?: boolean } = {},
  ): Promise<void> {
    const { run, receipt } = consumed;
    const sessionKey = run.conversationSessionKey;
    const topic = run.conversationTopic || '';
    const senderId = run.actorUserId;
    const label = `run=${run.runId}`;
    if (!sessionKey || !senderId || !topic) {
      Logger.warning(
        `[CatsCompany] 服务回执缺少会话/发送者，无法唤醒: ${label} ` +
        `session=${sessionKey || '-'} sender=${senderId || '-'}`,
      );
      serviceRunReceiptRouter.complete(run.runId);
      return;
    }
    const summary = buildServiceRunReceiptSummary(consumed);
    if (await this.replyReceiptWhilePaused(sessionKey, topic, summary, label)) {
      serviceRunReceiptRouter.complete(run.runId);
      return;
    }
    Logger.info(
      `[CatsCompany] 服务回执唤醒会话${options.replayed ? '（重启后重放）' : ''}: ${label} ` +
      `status=${receipt.status || '-'} tool=${run.toolName || '-'}`,
    );
    this.enqueueServiceRunReceiptTurn(sessionKey, topic, senderId, buildServiceRunReceiptPrompt(consumed), 'service_run_receipt', {
      fallbackSummary: buildServiceRunReceiptBusySummary(consumed),
      serviceRunId: run.runId,
    });
    await this.drainMessageQueue(sessionKey);
  }

  private async handleComputeTaskReceipt(receipt: CatsComputeTaskReceipt): Promise<void> {
    const consumed: ConsumedComputeTaskReceipt | null = computeTaskReceiptRouter.consume(receipt);
    if (!consumed) {
      Logger.info(`[CatsCompany] 忽略算力回执（未登记或重复投递）: quote=${receipt?.quote_id || '-'}`);
      return;
    }
    await this.deliverComputeTaskReceipt(consumed);
  }

  /**
   * 把已认领的算力回执投出去：暂停态直接给用户摘要，否则排队唤醒原会话。
   *
   * 登记（磁盘上的 pending 文件）只有在「回合真的跑完」或「明显投不出去」时才由
   * `complete()` 删除；`drainMessageQueue` 里的各条丢弃路径负责调用它，进程中途死掉
   * 则留给下次启动的 `replayPendingReceipts()`。
   */
  private async deliverComputeTaskReceipt(
    consumed: ConsumedComputeTaskReceipt,
    options: { replayed?: boolean } = {},
  ): Promise<void> {
    const { task, receipt } = consumed;
    const sessionKey = task.conversationSessionKey;
    const topic = task.conversationTopic || '';
    const senderId = task.actorUserId;
    const receiptId = typeof receipt.receipt_id === 'string' && receipt.receipt_id.trim()
      ? receipt.receipt_id.trim()
      : undefined;
    if (receipt.kind === 'ecs' && receiptId && !computeTaskReceiptRouter.beginEcsDelivery(task.quoteId, receiptId)) return;
    const label = `quote=${task.quoteId}`;
    if (!sessionKey || !senderId || !topic) {
      Logger.warning(`[CatsCompany] 算力回执缺少会话/发送者，无法唤醒: ${label}`);
      computeTaskReceiptRouter.discard(task.quoteId);
      return;
    }
    const summary = buildComputeTaskReceiptSummary(consumed);
    const resumable = receipt.kind === 'ecs' && receipt.event !== 'settled' && receipt.event !== 'failed';
    if (!resumable && await this.replyReceiptWhilePaused(sessionKey, topic, summary, label)) {
      computeTaskReceiptRouter.complete(task.quoteId, receiptId);
      return;
    }
    Logger.info(
      `[CatsCompany] 算力回执唤醒会话${options.replayed ? '（重启后重放）' : ''}: ${label} ` +
      `status=${receipt.kind === 'ecs' ? receipt.event : receipt.status || receipt.state || '-'}`,
    );
    this.enqueueServiceRunReceiptTurn(sessionKey, topic, senderId, buildComputeTaskReceiptPrompt(consumed), 'compute_task_receipt', {
      fallbackSummary: buildComputeTaskReceiptBusySummary(consumed),
      computeQuoteId: task.quoteId,
      computeReceiptId: receiptId,
      ecsReceipt: receipt.kind === 'ecs' ? receipt : undefined,
    });
    await this.drainMessageQueue(sessionKey);
  }

  /**
   * 重启后把「结果已经到手、话还没说出去」的回执补说一次。
   *
   * 两种回执（算力 / 服务 run）共用同一套 claim 语义：只处理 claimed 的登记，
   * 跑完或判定投不出去的登记已经被 `complete()` 删掉。
   * 重复风险：进程在「回复已发出、complete 还没执行」的瞬间死掉，这里会补说一次。
   * 宁可重复一句结果，也不让用户永远等不到。
   */
  private async replayPendingReceipts(): Promise<void> {
    const compute = computeTaskReceiptRouter.claimedTasks();
    const service = serviceRunReceiptRouter.claimedTasks();
    if (compute.length > 0) {
      Logger.info(`[CatsCompany] 有 ${compute.length} 条算力回执在重启前没说完，开始重放`);
    }
    if (service.length > 0) {
      Logger.info(`[CatsCompany] 有 ${service.length} 条服务回执在重启前没说完，开始重放`);
    }
    for (const consumed of compute) {
      if (this.shuttingDown) return;
      try {
        await this.deliverComputeTaskReceipt(consumed, { replayed: true });
      } catch (err: any) {
        Logger.warning(
          `[CatsCompany] 重放算力回执失败: quote=${consumed.task.quoteId} err=${err?.message || err}`,
        );
      }
    }
    for (const consumed of service) {
      if (this.shuttingDown) return;
      try {
        await this.deliverServiceRunReceipt(consumed, { replayed: true });
      } catch (err: any) {
        Logger.warning(
          `[CatsCompany] 重放服务回执失败: run=${consumed.run.runId} err=${err?.message || err}`,
        );
      }
    }
  }

  /**
   * 暂停态下不唤醒回合，直接把可读摘要发给用户，并把事实塞进运行时反馈，
   * 让恢复后的第一轮就知道这单已经结束。
   *
   * @returns true 表示已经按暂停态处理（调用方不要再排队回合）
   */
  private async replyReceiptWhilePaused(
    sessionKey: string,
    topic: string,
    summary: string,
    label: string,
  ): Promise<boolean> {
    let session: ReturnType<MessageSessionManager['getOrCreate']> | undefined;
    try {
      session = this.sessionManager.getOrCreate(sessionKey);
    } catch (err: any) {
      // 判定不了就按「未暂停」处理：让回执走正常唤醒路径。
      Logger.warning(`[${sessionKey}] 检查会话暂停态失败，按未暂停处理: ${err?.message || err}`);
      return false;
    }
    if (!session?.isCreditTaskPaused()) return false;
    Logger.info(`[CatsCompany] 会话处于暂停态，回执改为直接投递摘要: ${label}`);
    try {
      session.injectRuntimeFeedback('platform_receipt', summary);
    } catch (err: any) {
      Logger.warning(`[${sessionKey}] 暂停态回执写入运行时反馈失败: ${label} ${err?.message || err}`);
    }
    await this.sendReceiptSummary(topic, summary, label);
    return true;
  }

  /** 直接发给用户的回执摘要；失败只告警，不影响收尾。 */
  private async sendReceiptSummary(topic: string, summary: string, label: string): Promise<void> {
    try {
      await this.sender.reply(topic, summary);
    } catch (err: any) {
      Logger.warning(`[CatsCompany] 回执摘要投递失败: ${label} err=${err?.message || err}`);
    }
  }

  /**
   * 这条队列消息如果是平台回执，回合已经跑完 → 删掉磁盘登记，避免重启后重放。
   * 关机/销毁导致的丢弃不要调用：那种情况要留着，下次启动补说。
   */
  private finishReceiptTurn(msg: QueuedMessage): void {
    if (msg.computeQuoteId) computeTaskReceiptRouter.complete(msg.computeQuoteId, msg.computeReceiptId);
    if (msg.serviceRunId) serviceRunReceiptRouter.complete(msg.serviceRunId);
  }

  private buildReceiptExecutionScope(
    sessionKey: string,
    topic: string,
    senderId: string,
    text: string,
    source: QueuedMessage['source'],
  ): ExecutionScope {
    const parsedV2 = parseSessionKeyV2(sessionKey);
    const trimmedTopic = topic.trim();
    const isGroup = parsedV2?.topicType === 'group'
      || sessionKey.startsWith('cc_group:')
      || sessionKey.startsWith('cc_group_')
      || trimmedTopic.startsWith('grp_');
    const isP2p = parsedV2?.topicType === 'p2p'
      || sessionKey.startsWith('cc_user:')
      || sessionKey.startsWith('cc_p2p_')
      || trimmedTopic.startsWith('p2p_');
    const envelope = createCatsCoMessageEnvelope({
      topic,
      senderId,
      text,
      isGroup,
      botUid: this.botUid,
    });
    const baseScope = createExecutionScope(envelope);
    const resolvedTopicType = isGroup ? 'group' : (isP2p ? 'p2p' : baseScope.topicType);
    const receiptPermissionsSource = source === 'service_run_receipt' || source === 'compute_task_receipt'
      ? source
      : baseScope.permissionsSource;
    return {
      ...baseScope,
      sessionKey: sessionKey || baseScope.sessionKey,
      topicType: resolvedTopicType,
      // Keep identityTrust as 'legacy_context' / isTrusted=false so platform receipt
      // turns never escalate into server_canonical human-turn privileges; workspace
      // isolation explicitly recognizes locally tracked receipt registrations via
      // permissionsSource (which wire messages cannot forge in message-envelope.ts).
      permissionsSource: receiptPermissionsSource,
    };
  }

  private enqueueServiceRunReceiptTurn(
    sessionKey: string,
    topic: string,
    senderId: string,
    text: string,
    source: QueuedMessage['source'] = 'service_run_receipt',
    extras: Pick<QueuedMessage, 'fallbackSummary' | 'computeQuoteId' | 'computeReceiptId' | 'ecsReceipt' | 'serviceRunId'> = {},
  ): void {
    const queue = this.messageQueue.get(sessionKey) ?? [];
    queue.push({
      userMessage: text,
      topic,
      senderId,
      seq: 0,
      executionScope: this.buildReceiptExecutionScope(sessionKey, topic, senderId, text, source),
      receivedAt: Date.now(),
      source,
      ...(extras.fallbackSummary ? { fallbackSummary: extras.fallbackSummary } : {}),
      ...(extras.computeQuoteId ? { computeQuoteId: extras.computeQuoteId } : {}),
      ...(extras.computeReceiptId ? { computeReceiptId: extras.computeReceiptId } : {}),
      ...(extras.ecsReceipt ? { ecsReceipt: extras.ecsReceipt } : {}),
      ...(extras.serviceRunId ? { serviceRunId: extras.serviceRunId } : {}),
      clearGeneration: this.getSessionClearGeneration(sessionKey),
      stopGeneration: this.getSessionStopGeneration(sessionKey),
    });
    this.messageQueue.set(sessionKey, queue);
  }
  private scheduleSubAgentCompletionBatch(
    sessionKey: string,
    topic: string,
    senderId: string,
    observation: string,
    executionScope?: ParsedCatsMessage['executionScope'],
  ): void {
    const item = this.parseSubAgentCompletionObservation(sessionKey, observation);
    if (!item) return;

    const now = Date.now();
    const clearGeneration = this.getSessionClearGeneration(sessionKey);
    const stopGeneration = this.getSessionStopGeneration(sessionKey);
    let existing = this.subAgentCompletionBatches.get(sessionKey);
    if (existing && existing.clearGeneration !== clearGeneration) {
      if (existing.timer) clearTimeout(existing.timer);
      this.subAgentCompletionBatches.delete(sessionKey);
      existing = undefined;
    }
    const batch: BackgroundSubAgentCompletionBatch = existing ?? {
      topic,
      senderId,
      channelSource: executionScope?.channelSource,
      executionScope,
      firstAt: now,
      clearGeneration,
      stopGeneration,
      items: new Map(),
    };
    batch.topic = topic;
    batch.senderId = senderId;
    batch.channelSource = executionScope?.channelSource ?? batch.channelSource;
    batch.executionScope = executionScope ?? batch.executionScope;
    batch.stopGeneration = stopGeneration;
    batch.items.set(item.id || `${item.displayName}:${item.task}:${batch.items.size}`, item);

    if (batch.timer) clearTimeout(batch.timer);
    batch.timer = setTimeout(() => {
      void this.flushSubAgentCompletionBatch(sessionKey);
    }, BACKGROUND_SUBAGENT_COMPLETION_DEBOUNCE_MS);
    batch.timer.unref?.();
    this.subAgentCompletionBatches.set(sessionKey, batch);
  }

  /**
   * 批量回流子智能体完成结果。同样经统一 shutdown fence + in-flight 计数收口：
   * completion-batch timer 可能在 destroy() 开始后才触发，这里必须保证既不能
   * 启动新的模型回合，也要被 destroy() 的 quiesce 等待。
   */
  private async flushSubAgentCompletionBatch(sessionKey: string, force = false): Promise<void> {
    await this.runTrackedConversationWork(() =>
      this.flushSubAgentCompletionBatchInner(sessionKey, force));
  }

  private async flushSubAgentCompletionBatchInner(sessionKey: string, force = false): Promise<void> {
    const batch = this.subAgentCompletionBatches.get(sessionKey);
    if (!batch || batch.items.size === 0) return;
    if (batch.clearGeneration !== this.getSessionClearGeneration(sessionKey)) {
      if (batch.timer) clearTimeout(batch.timer);
      this.subAgentCompletionBatches.delete(sessionKey);
      return;
    }
    if ((batch.stopGeneration ?? this.getSessionStopGeneration(sessionKey)) !== this.getSessionStopGeneration(sessionKey)) {
      if (batch.timer) clearTimeout(batch.timer);
      this.subAgentCompletionBatches.delete(sessionKey);
      return;
    }

    const session = this.sessionManager.get?.(sessionKey) || this.sessionManager.getOrCreate(sessionKey);

    const manager = SubAgentManager.getInstance();
    const activeSubAgents = manager
      .listByParent(sessionKey)
      .filter(info => isActiveSubAgentStatusForUi(info.status));
    const elapsed = Date.now() - batch.firstAt;
    if (!force && activeSubAgents.length > 0 && elapsed < BACKGROUND_SUBAGENT_COMPLETION_MAX_DELAY_MS) {
      this.rescheduleSubAgentCompletionBatch(sessionKey, batch);
      return;
    }

    if (!this.tryReserveSessionExecution(sessionKey, session)) {
      this.rescheduleSubAgentCompletionBatch(sessionKey, batch);
      return;
    }

    const items = [...batch.items.values()];
    let stopTypingHeartbeat: () => void = () => undefined;

    try {
      this.subAgentCompletionBatches.delete(sessionKey);
      if (batch.timer) clearTimeout(batch.timer);

      const observation = this.formatSubAgentCompletionBatchObservation(items, activeSubAgents.length);
      if (!observation) return;

      this.registerSubAgentPlatformCallbacks(sessionKey, batch.topic, batch.senderId, batch.executionScope, batch.clearGeneration);
      const channel = this.buildChannel(batch.topic, {
        sessionKey,
        senderId: batch.senderId,
        channelSource: batch.channelSource,
      });
      stopTypingHeartbeat = this.startTypingHeartbeat(batch.topic);

      const result = await session.handleRuntimeObservation(observation, {
        channel,
        callbacks: this.buildSessionCallbacks(batch.topic, {
          sessionKey,
          senderId: batch.senderId,
          channelSource: batch.channelSource,
          clearGeneration: batch.clearGeneration,
        }),
        source: 'subagent_result_batch',
        suppressFinalResponse: false,
        executionScope: batch.executionScope,
        localDeviceGrant: this.localDeviceGrant,
        deviceRpc: this.buildDeviceRpcTransport(),
        thinToolRpc: this.maybeBuildThinToolRpcTransport(),
      });
      if (batch.clearGeneration !== this.getSessionClearGeneration(sessionKey)) {
        Logger.info(`[${sessionKey}] clear 后忽略旧批量子任务回流结果`);
      } else if (this.shuttingDown) {
        // Shutdown fence: destroy() may have timed out its quiesce wait and
        // returned while this completion-batch model turn was still in flight.
        // Do not deliver a reply, do not requeue, do not mark handled.
        Logger.info(`[${sessionKey}] destroy 已开始，丢弃迟到的批量回流结果`);
      } else if (result.text === BUSY_MESSAGE) {
        const pendingBatch = this.subAgentCompletionBatches.get(sessionKey);
        if (pendingBatch && pendingBatch !== batch) {
          for (const [itemKey, item] of batch.items) pendingBatch.items.set(itemKey, item);
          pendingBatch.firstAt = Math.min(pendingBatch.firstAt, batch.firstAt);
          this.rescheduleSubAgentCompletionBatch(sessionKey, pendingBatch);
        } else {
          this.subAgentCompletionBatches.set(sessionKey, batch);
          this.rescheduleSubAgentCompletionBatch(sessionKey, batch);
        }
      } else {
        for (const item of items) {
          manager.markResultObservationHandledForParent(sessionKey, item.observation);
        }

        if (result.text.startsWith('处理消息时出错:')) {
          await this.sender.reply(batch.topic, result.text, this.replyOptionsFor(sessionKey));
        } else if (result.visibleToUser && result.text) {
          await this.sender.reply(batch.topic, result.text, this.replyOptionsFor(sessionKey));
        }
      }
    } catch (err: any) {
      Logger.warning(`后台子任务批量回流失败: ${err.message}`);
      if (batch.clearGeneration !== this.getSessionClearGeneration(sessionKey)) return;
      // Shutdown fence: destroy() 已开始时不发兜底通知、不重试入队，避免越过
      // 销毁边界继续产生副作用。
      if (this.shuttingDown) {
        Logger.info(`[${sessionKey}] destroy 已开始，跳过批量回流失败兜底`);
        return;
      }
      const fallback = this.formatSubAgentCompletionNotice(items, activeSubAgents.length);
      let fallbackDelivered = false;
      if (fallback) {
        try {
          await this.sender.reply(batch.topic, fallback);
          for (const item of items) {
            manager.markResultObservationHandledForParent(sessionKey, item.observation);
          }
          fallbackDelivered = true;
        } catch (sendErr: any) {
          Logger.warning(`后台子任务兜底通知发送失败: ${sendErr.message}`);
        }
      }
      if (!fallbackDelivered && batch.clearGeneration === this.getSessionClearGeneration(sessionKey)) {
        const pendingBatch = this.subAgentCompletionBatches.get(sessionKey);
        if (pendingBatch && pendingBatch !== batch) {
          for (const [itemKey, item] of batch.items) pendingBatch.items.set(itemKey, item);
          pendingBatch.firstAt = Math.min(pendingBatch.firstAt, batch.firstAt);
          this.rescheduleSubAgentCompletionBatch(sessionKey, pendingBatch);
        } else {
          this.subAgentCompletionBatches.set(sessionKey, batch);
          this.rescheduleSubAgentCompletionBatch(sessionKey, batch);
        }
      }
    } finally {
      this.releaseSessionExecution(sessionKey);
      stopTypingHeartbeat();
    }

    await this.drainMessageQueue(sessionKey);
  }

  private rescheduleSubAgentCompletionBatch(
    sessionKey: string,
    batch: BackgroundSubAgentCompletionBatch,
  ): void {
    if (batch.timer) clearTimeout(batch.timer);
    batch.timer = setTimeout(() => {
      void this.flushSubAgentCompletionBatch(sessionKey);
    }, BACKGROUND_SUBAGENT_COMPLETION_DEBOUNCE_MS);
    batch.timer.unref?.();
  }

  private parseSubAgentCompletionObservation(
    sessionKey: string,
    observation: string,
  ): BackgroundSubAgentCompletionItem | null {
    const text = String(observation || '').trim();
    const firstLine = text.split(/\r?\n/, 1)[0] || '';
    const headingMatch = firstLine.match(/^\[([^\]]+?)\s+(已完成|失败|已停止)\]/)
      || firstLine.match(/^\[(子智能体(?:已)?(?:完成|失败|停止))\]/);
    if (!headingMatch) return null;

    const id = text.match(/\bID[：:]\s*(sub-[0-9a-f-]+)/i)?.[1];
    const info = id ? SubAgentManager.getInstance().getInfoForParent(sessionKey, id) : undefined;
    const statusLabel = info?.status
      ? this.subAgentStatusLabel(info.status)
      : (headingMatch[2] || (firstLine.includes('失败') ? '失败' : firstLine.includes('停止') ? '已停止' : '已完成'));

    return {
      id,
      displayName: info?.displayName || (headingMatch[1] || '子任务').trim(),
      statusLabel,
      task: info?.taskDescription || this.extractSubAgentObservationField(text, '任务') || '后台子任务',
      summary: info?.resultSummary || this.extractSubAgentObservationField(text, '结果摘要') || statusLabel,
      outputFiles: info?.outputFiles?.length ? info.outputFiles : this.extractSubAgentOutputFiles(text),
      observation: text,
    };
  }

  private formatSubAgentCompletionBatchObservation(
    items: BackgroundSubAgentCompletionItem[],
    activeCount: number,
  ): string {
    if (items.length === 0) return '';
    const summary = this.formatSubAgentCompletionNotice(items, activeCount);
    const rawResults = items.map((item, index) => [
      `结果 ${index + 1}:`,
      item.observation,
    ].join('\n')).join('\n\n');

    return [
      '[后台子任务批量回流]',
      '这些是后台子 agent 的完成结果。用户没有显式等待这些结果，但可能需要你基于结果做一条简短补充。',
      '请判断是否需要回复用户：如果结果完成了用户关心的后台事项，简短说明；如果没有新增价值，可以不回复。不要逐条复述内部过程。',
      '',
      '批量摘要：',
      summary,
      '',
      '原始结果：',
      rawResults,
    ].join('\n');
  }

  private formatSubAgentCompletionNotice(
    items: BackgroundSubAgentCompletionItem[],
    activeCount: number,
  ): string {
    if (items.length === 0) return '';
    const groups = this.groupSubAgentCompletionItems(items);
    const completedCount = items.filter(item => item.statusLabel === '已完成').length;
    const failedCount = items.filter(item => item.statusLabel === '失败').length;
    const stoppedCount = items.filter(item => item.statusLabel === '已停止').length;
    const statusBits = [
      completedCount ? `${completedCount} 条已完成` : '',
      failedCount ? `${failedCount} 条失败` : '',
      stoppedCount ? `${stoppedCount} 条已停止` : '',
    ].filter(Boolean).join('，');
    const groupHint = groups.length < items.length
      ? `，涉及 ${groups.length} 个产出/任务`
      : '';
    const header = activeCount > 0
      ? `后台子任务更新：${statusBits || `${items.length} 条结果`}${groupHint}，还有 ${activeCount} 个仍在运行。`
      : `后台子任务已回传：${statusBits || `${items.length} 条结果`}${groupHint}。`;

    const shown = groups.slice(0, BACKGROUND_SUBAGENT_COMPLETION_MAX_ITEMS);
    const lines = shown.map(group => this.formatSubAgentCompletionGroupLine(group));
    if (groups.length > shown.length) {
      lines.push(`- 另外 ${groups.length - shown.length} 组结果也已回传。`);
    }

    return [
      header,
      ...lines,
      '结果已保留；需要我继续检查、合并或调整，直接说就行。',
    ].join('\n');
  }

  private groupSubAgentCompletionItems(
    items: BackgroundSubAgentCompletionItem[],
  ): BackgroundSubAgentCompletionItem[][] {
    const grouped = new Map<string, BackgroundSubAgentCompletionItem[]>();
    for (const item of items) {
      const key = this.subAgentCompletionGroupKey(item);
      const group = grouped.get(key) || [];
      group.push(item);
      grouped.set(key, group);
    }
    return [...grouped.values()];
  }

  private formatSubAgentCompletionGroupLine(items: BackgroundSubAgentCompletionItem[]): string {
    const first = items[0];
    const fileHint = first.outputFiles.length
      ? `；产出 ${first.outputFiles.slice(0, 2).map(file => this.basenameForNotice(file)).join('、')}`
      : '';
    const statusText = this.subAgentCompletionGroupStatusText(items);
    if (items.length === 1) {
      return `- ${first.displayName}：${this.compactNoticeText(first.task, 42)}（${statusText}）${fileHint}`;
    }
    return `- ${this.compactNoticeText(first.task, 42)}（${statusText}，${items.length} 条回传）${fileHint}`;
  }

  private subAgentCompletionGroupStatusText(items: BackgroundSubAgentCompletionItem[]): string {
    const counts = new Map<string, number>();
    for (const item of items) {
      counts.set(item.statusLabel, (counts.get(item.statusLabel) || 0) + 1);
    }
    if (counts.size === 1) return items[0].statusLabel;
    return [...counts.entries()]
      .map(([label, count]) => `${count} 条${label}`)
      .join('，');
  }

  private subAgentCompletionGroupKey(item: BackgroundSubAgentCompletionItem): string {
    const outputKey = item.outputFiles
      .map(file => this.basenameForNotice(file).toLowerCase())
      .filter(Boolean)
      .sort()
      .join('|');
    if (outputKey) return `files:${outputKey}`;

    const taskKey = String(item.task || '')
      .replace(/\s+/g, ' ')
      .trim()
      .toLowerCase();
    return `task:${taskKey || item.displayName}`;
  }

  private extractSubAgentObservationField(text: string, label: string): string | undefined {
    const escaped = label.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const pattern = new RegExp(`^${escaped}[：:]\\s*([\\s\\S]*?)(?=\\n(?:ID|任务|结果摘要|说明|产出文件)[：:]|\\n说明：|\\n产出文件：|$)`, 'm');
    const value = text.match(pattern)?.[1]?.trim();
    return value || undefined;
  }

  private extractSubAgentOutputFiles(text: string): string[] {
    const section = text.match(/(?:^|\n)产出文件[：:]\s*\n([\s\S]*)/m)?.[1];
    if (!section) return [];
    return section
      .split(/\r?\n/)
      .map(line => line.match(/^\s*-\s*(.+?)\s*$/)?.[1]?.trim())
      .filter((file): file is string => Boolean(file))
      .slice(0, 6);
  }

  private subAgentStatusLabel(status: SubAgentInfo['status']): string {
    switch (status) {
      case 'completed':
        return '已完成';
      case 'failed':
        return '失败';
      case 'stopped':
        return '已停止';
      case 'waiting_for_input':
        return '等待回复';
      default:
        return '运行中';
    }
  }

  private compactNoticeText(text: string, maxLength: number): string {
    const normalized = String(text || '').replace(/\s+/g, ' ').trim();
    if (normalized.length <= maxLength) return normalized;
    return `${normalized.slice(0, maxLength)}...`;
  }

  private basenameForNotice(filePath: string): string {
    return String(filePath || '').split(/[\\/]/).filter(Boolean).pop() || String(filePath || '');
  }

  private async handleSubAgentRuntimeEvent(
    topic: string,
    event: any,
    info?: SubAgentInfo,
    channelSource?: string,
    sessionKey?: string,
  ): Promise<void> {
    // Shutdown fence: destroy() 开始后不再向外部发送子智能体运行时事件。
    if (this.shuttingDown) return;
    const subAgentId = String(event?.subAgentId || info?.id || '');
    if (!subAgentId) return;

    const eventType = String(event?.type || '');
    if (eventType === 'agent_spawned') {
      this.subAgentEventRoutes.set(subAgentId, { topic, channelSource });
    }
    const route = this.subAgentEventRoutes.get(subAgentId);
    const eventTopic = route?.topic || topic;
    const eventChannelSource = route ? route.channelSource : channelSource;
    const isTerminalEvent = SUBAGENT_TERMINAL_EVENTS.has(eventType);
    const displayName = String(event?.subAgentName || (info as any)?.displayName || subAgentId.slice(0, 12));
    const toolUseId = `subagent:${subAgentId}`;
    const status = info?.status || 'running';
    const isInactiveStatus = !isActiveSubAgentStatusForUi(status);

    if (sessionKey) {
      const manager = SubAgentManager.getInstance();
      const parentSession = this.sessionManager.get?.(sessionKey) || this.sessionManager.getOrCreate(sessionKey);
      const shouldShowTerminalForWait = isTerminalEvent
        && manager.isResultWaitClaimedForParent(sessionKey, subAgentId);
      const shouldSuppressForSession = (parentSession && !parentSession.isBusy())
        || (isTerminalEvent ? !shouldShowTerminalForWait : isInactiveStatus);
      if (shouldSuppressForSession) {
        if (isTerminalEvent || isInactiveStatus) {
          this.subAgentEventRoutes.delete(subAgentId);
        }
        return;
      }
    }

    if (shouldSuppressStructuredToolProgress(eventChannelSource)) {
      if (isTerminalEvent) {
        this.subAgentEventRoutes.delete(subAgentId);
      }
      return;
    }

    try {
      if (event?.type === 'agent_spawned') {
        await this.sender.sendToolUse(eventTopic, toolUseId, displayName, {
          kind: 'subagent',
          subagent_id: subAgentId,
          display_name: displayName,
          agent_type: (info as any)?.agentType || info?.skillName || '',
          status,
          task: info?.taskDescription || event?.summary || '',
        }, this.subAgentEventMetadata(event, info, status));
        return;
      }

      if (SUBAGENT_TERMINAL_EVENTS.has(String(event?.type))) {
        const statusLabel = event.type === 'agent_completed'
          ? '已完成'
          : event.type === 'agent_stopped'
            ? '已停止'
            : '失败';
        const summary = [
          `${displayName} ${statusLabel}`,
          `任务: ${info?.taskDescription || event?.summary || '（未知）'}`,
          `结果摘要: ${compactCatsSubAgentSummary(info?.resultSummary || event?.summary || '（无结果）')}`,
          info?.outputFiles?.length ? `产出文件:\n${info.outputFiles.map(file => `- ${file}`).join('\n')}` : '',
        ].filter(Boolean).join('\n');
        await this.sender.sendToolResult(
          eventTopic,
          toolUseId,
          summary,
          event.type === 'agent_failed',
          this.subAgentEventMetadata(event, info, status),
        );
        this.subAgentEventRoutes.delete(subAgentId);
        return;
      }

      if (event?.type === 'agent_waiting') {
        return;
      }

      if (event?.summary) {
        await this.sender.sendThinking(
          eventTopic,
          `[${displayName}] ${event.summary}`,
          this.subAgentEventMetadata(event, info, status),
        );
      }
    } catch (err: any) {
      Logger.warning(`子智能体状态通知发送失败: ${err.message}`);
    }
  }

  private subAgentEventMetadata(event: any, info?: SubAgentInfo, status?: SubAgentInfo['status']): Record<string, unknown> {
    return {
      kind: 'subagent_event',
      subagent_id: event?.subAgentId || info?.id,
      subagent_name: event?.subAgentName || (info as any)?.displayName,
      display_name: event?.subAgentName || (info as any)?.displayName,
      subagent_event_type: event?.type,
      agent_type: (info as any)?.agentType || info?.skillName,
      status,
      task: info?.taskDescription,
      summary: event?.summary,
      step_count: info?.progressLog?.length,
    };
  }

  /** CatsCompany 网页停止按钮发来的轻量取消事件，不落历史消息 */
  private isCancelMessage(ctx: MessageContext): boolean {
    const type = String(ctx.type || ctx.msg_type || '').trim();
    const streamEvent = String(ctx.metadata?.stream_event || '').trim();
    const control = String(ctx.metadata?.control || '').trim();
    return type === 'stream_cancel' || streamEvent === 'cancel' || control === 'interrupt';
  }

  /**
   * 服务器把成员移出群时，会显式通知被踢者本人（pres.user_id 指向被踢
   * 成员）。若被踢的是本机 bot，立即停止该群会话的所有循环工作；否则仅
   * 记录日志。没有这一步的话，被踢后仍在跑的回合会不断尝试发送消息、
   * 反复收到 403，却没有任何机制知道应该停下来。
   */
  private handleMemberKickedNotice(payload: { topic?: string; userId?: string }): void {
    const topic = String(payload?.topic || '').trim();
    const kickedUserId = String(payload?.userId || '').trim();
    if (!topic) return;
    if (!kickedUserId) {
      Logger.info(`[CatsCompany] 收到成员被移出群通知: topic=${topic}（事件未携带 user_id，忽略）`);
      return;
    }
    // 服务器 pres.user_id 是裸数字（如 407），而握手 uid 是 "usr<N>" 形式
    // （如 usr407）。两边归一化后再比较，避免格式差异导致漏判。
    const selfUid = String(this.botUid || this.bot?.uid || '').trim();
    if (!selfUid || normalizeCatsUid(kickedUserId) !== normalizeCatsUid(selfUid)) {
      if (selfUid) {
        this.clearSessionWatchDeviceContextsForActor(
          buildCatsCoSessionKey('group', topic, selfUid),
          kickedUserId,
        );
      }
      Logger.info(
        `[CatsCompany] 收到成员被移出群通知: topic=${topic}, user_id=${kickedUserId}（非本机 bot ${selfUid || '-'}，忽略）`
      );
      return;
    }
    Logger.warning(
      `[CatsCompany] 本机 bot (uid=${selfUid}) 已被移出群 ${topic}，停止该群会话循环`
    );
    this.stopSessionExecution(buildCatsCoSessionKey('group', topic, selfUid));
  }

  /**
   * 群解散后该群所有在跑的工作都不再有意义，停止该群会话循环。
   */
  private handleGroupDisbandedNotice(payload: { topic?: string }): void {
    const topic = String(payload?.topic || '').trim();
    if (!topic) return;
    Logger.warning(`[CatsCompany] 群 ${topic} 已解散，停止该群会话循环`);
    this.stopSessionExecution(
      buildCatsCoSessionKey('group', topic, String(this.botUid || this.bot?.uid || ''))
    );
  }

  /**
   * 发送熔断回调：topic 连续被 403/404 拒绝后停止对应会话的循环。
   * 群会话映射到 cc_group:<topic>；其它 topic 仅告警，避免误停私聊。
   */
  private handleTopicSendBlockedNotice(topic: string, code?: number): void {
    Logger.warning(
      `[CatsCompany] topic ${topic} 连续发送被拒（HTTP ${code ?? '-'}），停止该会话的循环工作`
    );
    if (topic.startsWith('grp_')) {
      this.stopSessionExecution(buildCatsCoSessionKey('group', topic, this.botUid || ''));
    } else {
      Logger.warning(`[CatsCompany] topic ${topic} 不是群会话，暂不自动停止，请检查账号权限或凭据`);
    }
  }

  private handleCancelMessage(ctx: MessageContext): void {
    const envelope = createCatsCoMessageEnvelope({
      topic: ctx.topic,
      isGroup: ctx.isGroup,
      senderId: ctx.senderId,
      seq: ctx.seq,
      text: '',
      metadata: ctx.metadata,
      botUid: this.botUid,
    });
    const key = envelope.sessionKey;
    this.stopSessionExecution(key, { keepMemory: true });
  }

  private stopSessionExecution(key: string, options?: { keepMemory: boolean }): void {
    const stopGeneration = this.bumpSessionStopGeneration(key);
    // Stop is a boundary for queued input. Messages received afterwards get
    // the new generation and can start a fresh turn normally.
    this.messageQueue?.delete(key);
    const completionBatch = this.subAgentCompletionBatches?.get(key);
    if (completionBatch?.timer) clearTimeout(completionBatch.timer);
    this.subAgentCompletionBatches?.delete(key);
    // A blocked, kicked or disbanded conversation must never be auto-resumed:
    // the group may be gone, so replaying the turn would post into a dead
    // topic forever. stopSessionExecution() is the shared boundary for every
    // one of those paths (user /stop, kick notice, disband notice, send
    // blocked), which makes it the right place to retire the marker.
    try {
      stopResumingInterruptedTurn(key);
    } catch (error: any) {
      Logger.warning(`[${key}] 清除中断标记失败: ${error?.message || error}`);
    }
    void this.revokeSessionWakeupBindings(key, 'stop_task');
    Logger.info(`[${key}] 停止边界已推进至 ${stopGeneration}，丢弃停止前排队消息`);
    const session = (this.sessionManager as any).get?.(key) ?? null;
    if (!session) {
      Logger.info(`[${key}] 收到取消事件，但会话不存在`);
      return;
    }

    session.requestInterrupt(options);
    this.cancelConversationTask(key);
    Logger.info(`[${key}] 收到 CatsCompany 取消事件，已请求中断当前回合`);
  }

  /**
   * Resolves one transient task control against the run it names.
   *
   * Everything here is run-scoped. The run id identifies the work, so the
   * active task's own session key is used instead of rebuilding a DM key from
   * the frame: a group topic, a tool-dispatched turn and an auto-resume all
   * derive different keys, and a rebuilt key could address another session.
   */
  private async handleTaskControlMessage(ctx: MessageContext): Promise<void> {
    const command = parseTaskControlCommand(ctx);
    // Not a well-formed command: the server rejects these before delivery, and a
    // frame without a run/request id cannot be matched or answered.
    if (!command) return;
    const requesterUid = normalizeCatsUid(ctx.senderId);
    const reply = (result: TaskControlOutcome) => this.publishTaskControlResult(ctx.topic, {
      streamId: command.streamId,
      runId: command.runId,
      requesterUid,
      result,
    });
    // Shutdown: no receipt can be delivered and no run survives this process.
    if (this.shuttingDown) return;
    const selfUid = normalizeCatsUid(this.botUid);
    if (!selfUid || !command.targetBotUid || normalizeCatsUid(command.targetBotUid) !== selfUid) {
      // Addressed to another Agent sharing the link: not this bot's answer to give.
      Logger.warning(
        `[CatsCompany] 忽略非本机 bot 的任务控制: control=${command.control}, run=${command.runId}, `
        + `request=${command.streamId}, target=${command.targetBotUid || '-'}, self=${selfUid || '-'}`,
      );
      return;
    }
    // Only an authenticated human sender may act on a run; the server enforces
    // the same rule and sends that account as the frame's sender.
    if (!requesterUid || requesterUid === selfUid) {
      Logger.warning(
        `[CatsCompany] 忽略缺少可信请求人的任务控制: run=${command.runId}, request=${command.streamId}`,
      );
      return;
    }

    const active = this.findActiveConversationTaskByRun(command.runId);
    if (!active) {
      // A run that already ended answers 'expired' (the press raced the answer);
      // an unknown run id answers 'rejected'.
      const expired = (this.retiredRunIDs ??= new Set<string>()).has(command.runId);
      Logger.info(
        `[CatsCompany] 任务控制未命中活动任务: control=${command.control}, run=${command.runId}, `
        + `request=${command.streamId}, result=${expired ? 'expired' : 'rejected'}`,
      );
      await reply(expired ? 'expired' : 'rejected');
      return;
    }

    const { sessionKey, task } = active;
    if (task.topic !== ctx.topic) {
      // The run id is unique per turn: a frame whose topic disagrees with the run
      // it names is misrouted or forged and must not touch that run.
      Logger.warning(
        `[${sessionKey}] 任务控制与目标运行不匹配: control=${command.control}, run=${command.runId}, `
        + `request=${command.streamId}, topic=${ctx.topic || '-'}, runTopic=${task.topic || '-'}`,
      );
      await reply('rejected');
      return;
    }

    if (command.control === 'stop_task') {
      const accepted = this.acceptTaskControlStop(sessionKey, task, command);
      Logger.info(
        `[${sessionKey}] 任务控制 stop: run=${command.runId}, request=${command.streamId}, `
        + `result=${accepted ? 'accepted' : 'rejected'}`,
      );
      await reply(accepted ? 'accepted' : 'rejected');
      return;
    }

    const rejection = this.taskControlFollowUpRejection(sessionKey, task, command, requesterUid);
    if (rejection) {
      Logger.info(
        `[${sessionKey}] 任务控制 follow-up 被拒绝: run=${command.runId}, request=${command.streamId}, `
        + `reason=${rejection}`,
      );
      await reply('rejected');
      return;
    }
    this.queueTaskControlFollowUp(sessionKey, task, command, requesterUid, ctx.topic);
    Logger.info(
      `[${sessionKey}] 任务控制 follow-up 已受理: run=${command.runId}, request=${command.streamId}, `
      + `chars=${command.followupText?.length ?? 0}, ttlMs=${TASK_FOLLOWUP_TTL_MS}`,
    );
    await reply('accepted');
  }

  /** Looks up the active run by id; run ids are minted per turn and never reused. */
  private findActiveConversationTaskByRun(
    runId: string,
  ): { sessionKey: string; task: ActiveConversationTask } | undefined {
    const tasks = this.activeConversationTasks;
    if (!tasks || !runId) return undefined;
    for (const [sessionKey, task] of tasks) {
      if (task.runID === runId && !task.finished) return { sessionKey, task };
    }
    return undefined;
  }

  /**
   * Accepts a stop for exactly one run.
   *
   * The terminal `cancelled` is deliberately NOT published here. The run's own
   * unwind owns it: when the turn returns it sees a stale stop generation, drops
   * the reply and publishes cancelled for that run. Publishing now would claim
   * the work had ended while the model or a tool was still running, and the real
   * terminal would then race it (or never arrive if the run hung).
   */
  private acceptTaskControlStop(
    sessionKey: string,
    task: ActiveConversationTask,
    command: TaskControlCommand,
  ): boolean {
    if (this.shuttingDown || task.finished) return false;
    if (task.stopRequested) return true;
    const startedAt = Date.now();
    task.stopRequested = { requestId: command.streamId, receivedAt: startedAt };
    const stopGeneration = this.bumpSessionStopGeneration(sessionKey);
    // Ordinary user messages still own their next turn. Drop runtime feedback
    // for the stopped run and carry independent messages across the stop fence.
    const queuedUserMessages = (this.messageQueue?.get(sessionKey) ?? [])
      .filter(item => item.source === 'user' && (item.stopGeneration ?? stopGeneration - 1) === stopGeneration - 1);
    if (queuedUserMessages.length) {
      this.messageQueue.set(sessionKey, queuedUserMessages.map(item => ({ ...item, stopGeneration })));
    } else {
      this.messageQueue?.delete(sessionKey);
    }
    this.expireTaskControlFollowUpForRun(sessionKey, task.runID, 'stop_accepted');
    const completionBatch = this.subAgentCompletionBatches?.get(sessionKey);
    if (completionBatch?.timer) clearTimeout(completionBatch.timer);
    this.subAgentCompletionBatches?.delete(sessionKey);
    // A stopped run is the user's decision, so it must never be auto-resumed.
    try {
      stopResumingInterruptedTurn(sessionKey);
    } catch (error: any) {
      Logger.warning(`[${sessionKey}] 任务控制 stop 清除中断标记失败: ${error?.message || error}`);
    }
    void this.revokeSessionWakeupBindings(sessionKey, 'stop_task');
    const session = (this.sessionManager as any)?.get?.(sessionKey) ?? null;
    session?.requestInterrupt?.({ keepMemory: true });
    Logger.info(
      `[${sessionKey}] 任务控制 stop 已接受: run=${task.runID}, request=${command.streamId}, `
      + `generation=${stopGeneration}, sessionBusy=${session?.isBusy?.() === true}, `
      + `elapsedMs=${Date.now() - startedAt}`,
    );
    return true;
  }

  /**
   * Why a follow-up may not join this run, or undefined when it may.
   *
   * Each rejection is a boundary the text must not cross: another person's
   * episode, an Artifact task's one-shot context, a platform tool dispatch, a
   * bot-call channel, a run that is already stopping, or an internal (non-user)
   * turn sitting ahead in the queue.
   */
  private taskControlFollowUpRejection(
    sessionKey: string,
    task: ActiveConversationTask,
    command: TaskControlCommand,
    requesterUid: string,
  ): string | undefined {
    const text = String(command.followupText ?? '').trim();
    if (!text) return 'empty_text';
    if (Buffer.byteLength(text, 'utf8') > TASK_FOLLOWUP_MAX_BYTES) return 'text_too_long';
    if (task.stopRequested) return 'stop_in_progress';
    if (task.followUpsClosed) return 'runner_finished';
    // A follow-up continues the same person's episode; it never injects someone
    // else's input into it.
    if (!task.originatingSenderId || task.originatingSenderId !== requesterUid) return 'sender_mismatch';
    if (task.artifactTaskRef) return 'artifact_task';
    if (task.dispatchedAsTool) return 'dispatched_as_tool';
    if (defaultBotCallWindow.isInCall(task.topic)) return 'bot_call_channel';
    const existing = this.taskControlFollowUps?.get(sessionKey);
    if (existing && !existing.settled) return 'already_pending';
    const queue = this.messageQueue?.get(sessionKey) || [];
    if (queue.some(item => item.source !== 'user' || item.artifactTaskRef || item.nativeFeishuContext)) {
      return 'queue_boundary';
    }
    return undefined;
  }

  private queueTaskControlFollowUp(
    sessionKey: string,
    task: ActiveConversationTask,
    command: TaskControlCommand,
    requesterUid: string,
    topic: string,
  ): void {
    // Trimmed once, at admission, so what the runner later receives is exactly
    // the text that was measured against the limit.
    const text = String(command.followupText ?? '').trim();
    const now = Date.now();
    const followUp: TaskControlFollowUp = {
      sessionKey,
      runId: task.runID,
      streamId: command.streamId,
      requesterUid,
      topic,
      text,
      transcriptInputId: randomUUID(),
      createdAt: now,
      expiresAt: now + TASK_FOLLOWUP_TTL_MS,
      taken: false,
      settled: false,
    };
    const timer = setTimeout(
      () => this.expireTaskControlFollowUp(followUp, 'ttl'),
      TASK_FOLLOWUP_TTL_MS,
    );
    timer.unref?.();
    followUp.timer = timer;
    const followUps = this.taskControlFollowUps ??= new Map<string, TaskControlFollowUp>();
    followUps.set(sessionKey, followUp);
  }

  private createTaskFollowupProvider(sessionKey: string, task: ActiveConversationTask): TaskFollowupProvider {
    const take: TaskFollowupProvider = () => this.takeTaskControlFollowUp(sessionKey, task.runID);
    take.close = () => {
      task.followUpsClosed = true;
      this.expireTaskControlFollowUpForRun(sessionKey, task.runID, 'runner_finished');
    };
    return take;
  }

  /**
   * Hands the pending follow-up to the runner when it belongs to this run.
   *
   * Callers use this *before* the ordinary queue consumer, which is exactly the
   * precedence the contract asks for: explicit task-scoped text first, queued
   * messages second. The input carries text only, so a follow-up can never
   * introduce a new execution scope, grant, route or approval input.
   */
  private takeTaskControlFollowUp(sessionKey: string, runId: string): PendingUserInput | null {
    if (this.shuttingDown) return null;
    const followUp = this.taskControlFollowUps?.get(sessionKey);
    if (!followUp || followUp.settled || followUp.taken || followUp.runId !== runId) return null;
    if (Date.now() >= followUp.expiresAt) {
      this.expireTaskControlFollowUp(followUp, 'expired_before_handoff');
      return null;
    }
    followUp.taken = true;
    return {
      content: followUp.text,
      transcriptInputIds: [followUp.transcriptInputId],
      // 'consumed' is only truthful once the runner released the text to the
      // model boundary with its credit gate already passed (see onConsumed).
      canConsume: () => !followUp.settled && Date.now() < followUp.expiresAt,
      onConsumed: () => this.markTaskControlFollowUpConsumed(followUp),
      onRejected: () => this.expireTaskControlFollowUp(followUp, 'handoff_cancelled'),
    };
  }

  private markTaskControlFollowUpConsumed(followUp: TaskControlFollowUp): void {
    if (followUp.settled) return;
    this.settleTaskControlFollowUp(followUp);
    Logger.info(
      `[${followUp.sessionKey}] 任务控制 follow-up 已进入模型上下文: run=${followUp.runId}, `
      + `request=${followUp.streamId}, pendingMs=${Date.now() - followUp.createdAt}`,
    );
    void this.publishTaskControlResult(followUp.topic, {
      streamId: followUp.streamId,
      runId: followUp.runId,
      requesterUid: followUp.requesterUid,
      result: 'consumed',
    });
  }

  // Drops one follow-up and reports it as expired. The text never reaches a log:
  // only the ids, the reason, and how long it waited.
  private expireTaskControlFollowUp(followUp: TaskControlFollowUp, reason: string): void {
    if (followUp.settled) return;
    this.settleTaskControlFollowUp(followUp);
    Logger.info(
      `[${followUp.sessionKey}] 任务控制 follow-up 已过期: run=${followUp.runId}, `
      + `request=${followUp.streamId}, reason=${reason}, pendingMs=${Date.now() - followUp.createdAt}`,
    );
    void this.publishTaskControlResult(followUp.topic, {
      streamId: followUp.streamId,
      runId: followUp.runId,
      requesterUid: followUp.requesterUid,
      result: 'expired',
    });
  }

  /** Marks the record terminal and forgets it. Safe to call more than once. */
  private settleTaskControlFollowUp(followUp: TaskControlFollowUp): void {
    followUp.settled = true;
    if (followUp.timer) clearTimeout(followUp.timer);
    followUp.timer = undefined;
    const followUps = this.taskControlFollowUps;
    if (followUps?.get(followUp.sessionKey) === followUp) followUps.delete(followUp.sessionKey);
  }

  /** Expires the follow-up that belongs to one run, if any. */
  private expireTaskControlFollowUpForRun(sessionKey: string, runId: string, reason: string): void {
    const followUp = this.taskControlFollowUps?.get(sessionKey);
    if (!followUp || followUp.runId !== runId) return;
    this.expireTaskControlFollowUp(followUp, reason);
  }

  /**
   * Best-effort receipt for one control. It is a UI signal, so a failed send is
   * logged (without the text) and never retried into the reply path.
   */
  private async publishTaskControlResult(
    topic: string,
    receipt: TaskControlResultReceipt,
  ): Promise<void> {
    const startedAt = Date.now();
    try {
      await this.sender.sendTaskControlResult(topic, receipt);
      Logger.info(
        `[CatsCompany] 任务控制结果已上报: run=${receipt.runId}, request=${receipt.streamId}, `
        + `result=${receipt.result}, elapsedMs=${Date.now() - startedAt}`,
      );
    } catch (error: any) {
      Logger.warning(
        `[CatsCompany] 任务控制结果上报失败: run=${receipt.runId}, request=${receipt.streamId}, `
        + `result=${receipt.result}, elapsedMs=${Date.now() - startedAt}: ${error?.message || error}`,
      );
    }
  }

  /** Bounded record of ended runs, so a late control can answer `expired`. */
  private rememberRetiredRun(runId: string): void {
    if (!runId) return;
    const set = this.retiredRunIDs ??= new Set<string>();
    const order = this.retiredRunOrder ??= [];
    if (!set.has(runId)) {
      order.push(runId);
      set.add(runId);
    }
    while (order.length > TASK_CONTROL_RETIRED_RUN_LIMIT) {
      const oldest = order.shift();
      if (oldest) set.delete(oldest);
    }
  }

  private startTypingHeartbeat(topic: string, intervalMs = TYPING_HEARTBEAT_INTERVAL_MS): () => void {
    let stopped = false;
    const send = () => {
      if (!stopped) {
        this.sender.sendTyping(topic);
      }
    };

    send();
    const interval = setInterval(send, intervalMs);
    (interval as any).unref?.();

    return () => {
      stopped = true;
      clearInterval(interval);
    };
  }

  /**
   * 排空消息队列：将忙时积压的消息合并为一条，一次性处理
   */
  private scheduleEcsReceiptRetry(sessionKey: string, msg: QueuedMessage & { retryScheduled?: boolean }): void {
    if (msg.retryScheduled || this.shuttingDown) return;
    msg.retryScheduled = true;
    const delay = Math.min(100 * 2 ** (msg.deliveryAttempts ?? 0), 5000);
    msg.deliveryAttempts = (msg.deliveryAttempts ?? 0) + 1;
    const timer = setTimeout(() => {
      msg.retryScheduled = false;
      if (!this.messageQueue.get(sessionKey)?.includes(msg)) return;
      void this.drainMessageQueue(sessionKey).catch(error => {
        Logger.warning(`[${sessionKey}] ECS 回执重试失败: ${error}`);
      });
    }, delay);
    timer.unref?.();
  }

  private async drainMessageQueue(sessionKey: string): Promise<void> {
    // Shutdown barrier: destroy() 开始后禁止消费队列，排队用户工作不得再启动新任务。
    if (this.shuttingDown) return;
    const queue = this.messageQueue.get(sessionKey);
    if (!queue || queue.length === 0) return;

    const msg = queue[0];
    const clearGeneration = msg.clearGeneration ?? this.getSessionClearGeneration(sessionKey);
    const stopGeneration = msg.stopGeneration ?? this.getSessionStopGeneration(sessionKey);
    if (stopGeneration !== this.getSessionStopGeneration(sessionKey)) {
      queue.shift();
      if (queue.length === 0) this.messageQueue.delete(sessionKey);
      Logger.info(`[${sessionKey}] 丢弃 stop 前已入队的旧消息`);
      // 用户按了 stop / clear：这条回执不再补说，删掉磁盘登记，别在重启后再冒出来。
      this.finishReceiptTurn(msg);
      await this.drainMessageQueue(sessionKey);
      return;
    }
    if (clearGeneration !== this.getSessionClearGeneration(sessionKey)) {
      queue.shift();
      if (queue.length === 0) this.messageQueue.delete(sessionKey);
      Logger.info(`[${sessionKey}] 丢弃 clear 前已入队的旧消息`);
      // 用户按了 clear：这条回执不再补说，删掉磁盘登记。
      this.finishReceiptTurn(msg);
      await this.drainMessageQueue(sessionKey);
      return;
    }

    const subAgentManager = SubAgentManager.getInstance();
    const queuedResultObservationHandling = msg.source === 'subagent_feedback'
      ? subAgentManager.getResultObservationHandlingForParent(sessionKey, msg.userMessage as string)
      : 'silent';
    if (queuedResultObservationHandling === 'drop') {
      queue.shift();
      if (queue.length === 0) this.messageQueue.delete(sessionKey);
      Logger.info(`[${sessionKey}] 队列中的子智能体完成 observation 已由 wait_subagents 消费，跳过回流处理`);
      await this.drainMessageQueue(sessionKey);
      return;
    }

    let session = this.sessionManager.getOrCreate(sessionKey);
    const suppressSubAgentFinalResponse = msg.source === 'subagent_feedback'
      && queuedResultObservationHandling !== 'notify'
      && shouldSuppressSubAgentObservationReply(msg.userMessage as string);
    if (suppressSubAgentFinalResponse) {
      queue.shift();
      if (queue.length === 0) this.messageQueue.delete(sessionKey);
      this.scheduleSubAgentCompletionBatch(
        sessionKey,
        msg.topic,
        msg.senderId,
        msg.userMessage as string,
        msg.executionScope,
      );
      await this.drainMessageQueue(sessionKey);
      return;
    }

    if (msg.source === 'subagent_feedback' && msg.deliveryOnly) {
      queue.shift();
      if (queue.length === 0) this.messageQueue.delete(sessionKey);
      const fallback = `后台子任务已完成，但暂时无法写入主会话上下文：\n\n${String(msg.userMessage)}`;
      try {
        await this.sender.reply(msg.topic, fallback);
        subAgentManager.markResultObservationHandledForParent(sessionKey, msg.userMessage as string);
        await this.drainMessageQueue(sessionKey);
      } catch (err: any) {
        const deliveryAttempts = (msg.deliveryAttempts ?? 0) + 1;
        if (deliveryAttempts < SUBAGENT_FALLBACK_MAX_DELIVERY_ATTEMPTS
          && clearGeneration === this.getSessionClearGeneration(sessionKey)
          && stopGeneration === this.getSessionStopGeneration(sessionKey)) {
          const pending = this.messageQueue.get(sessionKey) ?? [];
          pending.unshift({ ...msg, deliveryAttempts });
          this.messageQueue.set(sessionKey, pending);
          const retryDelay = BACKGROUND_SUBAGENT_COMPLETION_DEBOUNCE_MS * (2 ** (deliveryAttempts - 1));
          Logger.warning(`[${sessionKey}] 子智能体结果兜底通知发送失败，将在 ${retryDelay}ms 后重试: ${err?.message || err}`);
          const timer = setTimeout(() => void this.drainMessageQueue(sessionKey), retryDelay);
          timer.unref?.();
        } else {
          Logger.error(`[${sessionKey}] 子智能体结果兜底通知连续失败 ${deliveryAttempts} 次，已停止重试: ${err?.message || err}`);
        }
      }
      return;
    }

    if (msg.ecsReceipt) {
      const prompt = computeTaskReceiptRouter.prepareEcsTurn(msg.ecsReceipt);
      if (prompt === null) {
        queue.shift();
        if (!queue.length) this.messageQueue.delete(sessionKey);
        this.finishReceiptTurn(msg);
        await this.drainMessageQueue(sessionKey);
        return;
      }
      msg.userMessage = prompt;
    }
    if (!session.isBusy?.() && !this.sessionExecutionReservations?.has(sessionKey)) {
      const syncedSession = await this.prepareSessionForTurn(
        sessionKey,
        msg.conversationTopicId || msg.topic,
        session,
      );
      if (syncedSession) session = syncedSession;
      if (this.shuttingDown) return;
      if (
        clearGeneration !== this.getSessionClearGeneration(sessionKey)
        || stopGeneration !== this.getSessionStopGeneration(sessionKey)
      ) {
        await this.drainMessageQueue(sessionKey);
        return;
      }
    }
    if (msg.ecsReceipt && session.isCreditTaskPaused?.()) {
      this.scheduleEcsReceiptRetry(sessionKey, msg);
      const next = queue.findIndex(item => !item.ecsReceipt);
      if (next > 0) {
        queue.unshift(...queue.splice(next, 1));
        await this.drainMessageQueue(sessionKey);
      }
      return;
    }
    if (!this.tryReserveSessionExecution(sessionKey, session)) {
      const receipt = queue.find(item => item.ecsReceipt);
      if (receipt) this.scheduleEcsReceiptRetry(sessionKey, receipt);
      return;
    }

    queue.shift();
    if (queue.length === 0) this.messageQueue.delete(sessionKey);

    this.registerSubAgentPlatformCallbacks(sessionKey, msg.topic, msg.senderId, msg.executionScope, clearGeneration, stopGeneration);
    const channel = this.buildChannel(msg.topic, {
      sessionKey,
      conversationStyle: msg.source === 'user' ? msg.conversationStyle : undefined,
      senderId: msg.senderId,
      channelSource: msg.executionScope?.channelSource,
    });
    const stopTypingHeartbeat = suppressSubAgentFinalResponse ? () => undefined : this.startTypingHeartbeat(msg.topic);

    let retryLater = false;
    let task: ActiveConversationTask | undefined;
    try {
      let shouldProcess = true;
      if (msg.nativeFeishuContext) {
        shouldProcess = await this.hydrateNativeFeishuGroupContext(
          session,
          msg.nativeFeishuContext,
          sessionKey,
        );
      }
      if (stopGeneration !== this.getSessionStopGeneration(sessionKey)) {
        if (msg.computeReceiptId) this.finishReceiptTurn(msg);
        return;
      }
      if (shouldProcess) {
        // Shutdown barrier: destroy() may have started while queued work ran.
        if (this.shuttingDown) {
          Logger.info(`[${sessionKey}] destroy 已开始，丢弃已出队的 ${msg.source} 消息（未执行）`);
          return;
        }
        const turnRuntimeFeedback: RuntimeFeedbackInput[] = [...(msg.runtimeFeedback ?? [])];
        task = this.beginConversationTask(
          sessionKey,
          msg.topic,
          msg.artifactTaskRef,
          msg.deviceContext,
        );
        if (!task) return;
        // Attribution for run-scoped controls; a queued tool dispatch keeps the
        // dispatch marker so it can never receive a human follow-up.
        task.originatingSenderId = normalizeCatsUid(msg.senderId);
        task.dispatchedAsTool = msg.dispatchedAsTool === true;
        // Internal observation turns have their own replay paths (receipts /
        // subagent delivery); shutdown must not turn them into interrupted user turns.
        if (msg.source !== 'user') task.skipInterruptedTurnRecovery = true;
        Logger.info(`[${sessionKey}] 队列任务已启动: run=${task.runID}, source=${msg.source || 'user'}, queueWaitMs=${Date.now() - msg.receivedAt}`);
        if (msg.source === 'user') {
          this.recordSessionWatchDeviceContext(sessionKey, msg.topic, {
            executionScope: msg.executionScope,
            deviceGrants: msg.deviceGrants,
            deviceSelection: msg.deviceSelection,
            targetRoutes: msg.targetRoutes,
          });
          const queuedTrustedWatchGrantSessionKey = this.getTrustedWatchDeviceGrantSessionKey(msg.executionScope);
          await this.maybeAutoStartWatchBranches({
            sessionKey,
            topic: msg.topic,
            userMessage: msg.userMessage,
            artifactContextRef: msg.artifactContextRef,
            artifactTaskRef: msg.artifactTaskRef,
            dispatchedAsTool: msg.dispatchedAsTool === true,
            deviceGrantSessionKey: queuedTrustedWatchGrantSessionKey,
            clearGeneration,
            stopGeneration,
            runtimeFeedback: turnRuntimeFeedback,
          });
          if (
            this.shuttingDown
            || clearGeneration !== this.getSessionClearGeneration(sessionKey)
            || stopGeneration !== this.getSessionStopGeneration(sessionKey)
          ) {
            return;
          }
        }
        const activeTask = task;
        const captureTarget = captureInterruptedDeviceTarget(activeTask);
        const queuedWatchGrantKey = msg.source === 'user'
          ? this.getTrustedWatchDeviceGrantSessionKey(msg.executionScope)
          : undefined;
        const observe = (text: string = msg.userMessage as string) =>
          session.handleRuntimeObservation(text, {
            channel,
            callbacks: suppressSubAgentFinalResponse ? undefined : this.buildSessionCallbacks(msg.topic, {
              sessionKey,
              senderId: msg.senderId,
              channelSource: msg.executionScope?.channelSource,
              clearGeneration,
            }),
            source: msg.source === 'service_run_receipt' || msg.source === 'compute_task_receipt'
              ? msg.source
              : 'subagent_result',
            suppressFinalResponse: suppressSubAgentFinalResponse,
            // 平台回执总是晚于用户那一轮结束。不放行「新的 credit 任务」的话，
            // session 会把它当作已完成任务的 observation 回声静默丢弃（子智能体
            // 去重逻辑），用户在对话里永远等不到 agent 自己开口。
            allowNewRootCreditTask: msg.source === 'compute_task_receipt'
              || msg.source === 'service_run_receipt',
            executionScope: msg.executionScope,
            localDeviceGrant: this.localDeviceGrant,
            watchBranchRuntime: this.buildWatchBranchToolRuntime(sessionKey, msg.topic),
            deviceSelection: msg.deviceSelection,
            targetRoutes: msg.targetRoutes,
            deviceRpc: this.buildDeviceRpcTransport(),
            thinToolRpc: this.maybeBuildThinToolRpcTransport(),
          });
        const receiptStillCurrent = () => !this.shuttingDown
          && clearGeneration === this.getSessionClearGeneration(sessionKey)
          && stopGeneration === this.getSessionStopGeneration(sessionKey);
        const canFetchSoftware = () => msg.ecsReceipt
          ? computeTaskReceiptRouter.canFetchEcsSoftware(msg.ecsReceipt, sessionKey, msg.topic) : false;
        const observeEcsReceipt = async () => {
          let result = await observe();
          if (msg.ecsReceipt?.event !== 'ready' || !receiptStillCurrent() || !canFetchSoftware()
            || result.text === BUSY_MESSAGE || result.text.startsWith('处理消息时出错:')
            || !Array.isArray(result.newMessages) || hasEcsToolActivity(result.newMessages)) return result;
          Logger.warning(`[${sessionKey}] ECS ready 回执只产生文字、未执行工具，纠偏一次并继续原回合`);
          result = await observe(ECS_READY_NO_TOOL_CORRECTION);
          return result;
        };
        const result = msg.source !== 'user'
          ? msg.ecsReceipt && msg.computeQuoteId
            ? await withEcsReceipt({
              quoteId: msg.computeQuoteId, sessionKey, topic: msg.topic, channel,
              jobId: msg.ecsReceipt.job_id, machineIndex: msg.ecsReceipt.machine_index,
              canFetchSoftware,
              isCurrent: receiptStillCurrent,
            }, observeEcsReceipt)
            : await observe()
          : await session.handleMessage(msg.userMessage, {
            transcriptInputIds: msg.transcriptInputIds,
            channel,
            executionScope: msg.executionScope,
            currentUserApprovalInputs: msg.approvalInput ? [msg.approvalInput] : null,
            artifactContextRef: msg.artifactContextRef,
            resolveSidebarArtifact: this.createSidebarArtifactResolver(msg),
            artifactUIBridge: this.bot?.getArtifactUIBridgeRuntime?.(),
            artifactTaskRef: msg.artifactTaskRef,
            skillConnectorGrants: msg.skillConnectorGrants,
            localDeviceGrant: this.localDeviceGrant,
            watchBranchRuntime: this.buildWatchBranchToolRuntime(sessionKey, msg.topic, queuedWatchGrantKey),
            deviceGrants: msg.deviceGrants,
            deviceSelection: msg.deviceSelection,
            targetRoutes: msg.targetRoutes,
            groupRoster: toGroupRosterEntries(msg.roster),
            dispatchedAsTool: msg.dispatchedAsTool === true,
            deviceRpc: this.buildDeviceRpcTransport(captureTarget),
            thinToolRpc: this.maybeBuildThinToolRpcTransport(captureTarget),
            runtimeFeedback: turnRuntimeFeedback,
            localFileGrants: msg.localFileGrants,
            taskFollowupProvider: activeTask ? this.createTaskFollowupProvider(sessionKey, activeTask) : undefined,
            pendingUserInputProvider: () => this.consumeQueuedUserInput(
              sessionKey, msg.executionScope, clearGeneration, msg.artifactTaskRef, stopGeneration,
              msg,
            ),
            callbacks: this.buildSessionCallbacks(msg.topic, {
              sessionKey,
              senderId: msg.senderId,
              channelSource: msg.executionScope?.channelSource,
              clearGeneration,
              promptSeq: msg.seq,
            }),
          });
        if (clearGeneration !== this.getSessionClearGeneration(sessionKey)
          || stopGeneration !== this.getSessionStopGeneration(sessionKey)) {
          Logger.info(`[${sessionKey}] clear/stop 后忽略已出队旧消息的返回`);
          this.finishConversationTask(sessionKey, task, {
            state: 'cancelled',
            summary: '任务已停止',
          }, { preserveInterruptedTurn: msg.source !== 'user' });
          if (msg.computeReceiptId) this.finishReceiptTurn(msg);
        } else if (this.shuttingDown) {
          // Shutdown fence: destroy() may have timed out its quiesce wait and
          // returned while this queued model turn was still in flight. Do not
          // deliver a reply or requeue after the connector is gone.
          Logger.info(`[${sessionKey}] destroy 已开始，丢弃迟到出队消息的结果`);
        } else if (result.text === BUSY_MESSAGE) {
          if (msg.ecsReceipt) {
            // ECS 需要继续原任务；忙碌不是交付成功，保留同一份 claim。
            const pending = this.messageQueue.get(sessionKey) ?? [];
            pending.push(msg);
            this.messageQueue.set(sessionKey, pending);
            this.scheduleEcsReceiptRetry(sessionKey, msg);
            return;
          }
          if (msg.source === 'compute_task_receipt' || msg.source === 'service_run_receipt') {
            // Slurm 和服务回执保持原有摘要兜底。
            Logger.info(`[${sessionKey}] 回执回合遇到竞态忙碌，改投摘要: source=${msg.source}`);
            if (msg.fallbackSummary) {
              await this.sendReceiptSummary(msg.topic, msg.fallbackSummary, `source=${msg.source}`);
            } else {
              Logger.warning(`[${sessionKey}] 回执缺少摘要兜底文本，放弃本次唤醒: source=${msg.source}`);
            }
            this.finishConversationTask(sessionKey, task, {
              state: 'completed',
              summary: '任务已完成',
            }, { preserveInterruptedTurn: true });
            this.finishReceiptTurn(msg);
          } else {
            const pending = this.messageQueue.get(sessionKey) ?? [];
            pending.unshift(msg);
            this.messageQueue.set(sessionKey, pending);
            retryLater = true;
            Logger.info(`[${sessionKey}] 队列执行遇到竞态忙碌，消息保留等待重试`);
          }
        } else {
          let replyDelivered = true;
          if (result.text.startsWith('处理消息时出错:')) {
            try {
              await this.sender.reply(msg.topic, result.text, this.replyOptionsFor(sessionKey));
            } catch (err: any) {
              replyDelivered = false;
              Logger.warning(`错误消息发送失败: ${err.message}`);
            }
          } else if (result.visibleToUser && result.text) {
            try {
              await this.sender.reply(msg.topic, result.text, this.replyOptionsFor(sessionKey));
            } catch (err: any) {
              replyDelivered = false;
              Logger.warning(`队列消息回复发送失败: ${err.message}`);
            }
          } else {
            // 平台事件（回执）被 session 判为“已完成”时曾经完全静默地消失，
            // 排查时只能靠猜。这里至少留下一条可检索的记录；有摘要兜底的话
            // 就顺手把结果发给用户——静默是最后一种不该出现的结果。
            Logger.info(`[${sessionKey}] 队列消息未产生可见回复: source=${msg.source || 'user'}`);
            if (msg.fallbackSummary
              && (msg.source === 'compute_task_receipt' || msg.source === 'service_run_receipt')) {
              Logger.warning(`[${sessionKey}] 回执回合没有可见回复，改投摘要: source=${msg.source}`);
              await this.sendReceiptSummary(msg.topic, msg.fallbackSummary, `source=${msg.source}`);
            }
          }
          this.finishConversationTask(sessionKey, task, this.taskStatusForResult(result, replyDelivered), { preserveInterruptedTurn: msg.source !== 'user' });
          // 回合真的跑完了（哪怕 session 静默丢弃、回复失败），登记可以删了。
          this.finishReceiptTurn(msg);
          if (msg.source === 'subagent_feedback') {
            subAgentManager.markResultObservationHandledForParent(sessionKey, msg.userMessage as string);
          }
        }
      }
    } catch (err: any) {
      const attempts = (msg.attempts ?? 0) + 1;
      if (clearGeneration !== this.getSessionClearGeneration(sessionKey)
        || stopGeneration !== this.getSessionStopGeneration(sessionKey)) {
        Logger.info(`[${sessionKey}] clear/stop 后不再重试已出队的旧消息`);
        this.finishConversationTask(sessionKey, task, {
          state: 'cancelled',
          summary: '任务已停止',
        }, { preserveInterruptedTurn: msg.source !== 'user' });
        this.finishReceiptTurn(msg);
      } else if (this.shuttingDown) {
        // Shutdown fence: destroy() 已开始时不再重试或发送错误提示，避免越过
        // 销毁边界继续产生副作用。
        Logger.info(`[${sessionKey}] destroy 已开始，跳过队列消息失败重试`);
      } else if (attempts <= 2) {
        const pending = this.messageQueue.get(sessionKey) ?? [];
        pending.unshift({ ...msg, attempts });
        this.messageQueue.set(sessionKey, pending);
        retryLater = true;
        Logger.warning(`[${sessionKey}] 队列消息执行异常，保留等待重试: ${err?.message || err}`);
      } else {
          this.finishConversationTask(sessionKey, task, {
            state: 'failed',
            summary: '任务执行失败',
            error: '任务执行失败',
          }, { preserveInterruptedTurn: msg.source !== 'user' });
          Logger.error(`[${sessionKey}] 队列消息连续执行失败，停止重试: ${err?.message || err}`);
        // 连续失败已放弃：删掉磁盘登记，避免下次启动重放同一条失败回执。
        this.finishReceiptTurn(msg);
        if (msg.source === 'subagent_feedback') {
          const pending = this.messageQueue.get(sessionKey) ?? [];
          pending.unshift({ ...msg, attempts, deliveryOnly: true });
          this.messageQueue.set(sessionKey, pending);
          retryLater = true;
        } else if (clearGeneration === this.getSessionClearGeneration(sessionKey)
          && stopGeneration === this.getSessionStopGeneration(sessionKey)) {
          await this.sender.reply(msg.topic, '处理消息时出错，请稍后重试。').catch(() => undefined);
        }
      }
    } finally {
      this.releaseSessionExecution(sessionKey);
      stopTypingHeartbeat();
    }

    if (retryLater) {
      const timer = setTimeout(() => void this.drainMessageQueue(sessionKey), 100);
      timer.unref?.();
      return;
    }
    await this.drainMessageQueue(sessionKey);
  }

  private createSidebarArtifactResolver(msg: Pick<QueuedMessage, 'sidebarArtifact' | 'topic' | 'senderId' | 'executionScope'>): SidebarArtifactResolver | undefined {
    const { sidebarArtifact, topic, executionScope } = msg;
    const agentUid = normalizeCatsUid(this.botUid);
    if (!agentUid || executionScope?.source !== 'catscompany'
      || executionScope.identityTrust !== 'server_canonical' || !executionScope.isTrusted
      || executionScope.topicId !== topic || normalizeCatsUid(executionScope.agentId) !== agentUid
      || !msg.senderId || normalizeCatsUid(executionScope.actorUserId) !== normalizeCatsUid(msg.senderId)) return;
    const actorUid = normalizeCatsUid(executionScope.actorUserId);
    const uiBridgeToolsAvailable = !this.agentServices?.toolManager
      || this.agentServices.toolManager.hasTool('sidebar_ui_snapshot');
    const initialBridge = uiBridgeToolsAvailable
      ? this.bot?.getActiveArtifactUIBridge?.(topic, actorUid)
      : undefined;
    if (!sidebarArtifact && !initialBridge) return;
    return async (workspaceRoot, signal) => {
      if (normalizeCatsUid(this.botUid) !== agentUid || this.shuttingDown) return;
      if (signal?.aborted) return;
      const liveBridge = uiBridgeToolsAvailable
        ? this.bot?.getActiveArtifactUIBridge?.(topic, actorUid)
        : undefined;
      if (sidebarArtifact) {
        const location = await locateSidebarArtifactProject(sidebarArtifact, workspaceRoot);
        if (signal?.aborted || this.shuttingDown || normalizeCatsUid(this.botUid) !== agentUid) return;
        const resolvedLiveBridge = uiBridgeToolsAvailable
          ? (this.bot?.getActiveArtifactUIBridge?.(topic, actorUid) ?? liveBridge)
          : undefined;
        if (!resolvedLiveBridge) {
          return { ...sidebarArtifact, ...location };
        }
        const bridgeTitle = resolvedLiveBridge.title
          || (!resolvedLiveBridge.appId || resolvedLiveBridge.appId === sidebarArtifact.id ? sidebarArtifact.title : undefined)
          || resolvedLiveBridge.appId;
        return {
          ...sidebarArtifact,
          ...location,
          uiBridge: {
            bridgeId: resolvedLiveBridge.bridgeId,
            appId: resolvedLiveBridge.appId || sidebarArtifact.id,
            title: bridgeTitle,
          },
        };
      }
      if (!liveBridge) return;
      const appId = liveBridge.appId || liveBridge.bridgeId;
      const title = liveBridge.title || liveBridge.appId || 'Sidebar App';
      return {
        id: appId,
        title,
        uiBridge: {
          bridgeId: liveBridge.bridgeId,
          appId: liveBridge.appId || undefined,
          title: liveBridge.title || title,
        },
      };
    };
  }

  private consumeQueuedUserInput(
    sessionKey: string,
    currentScope?: ParsedCatsMessage['executionScope'],
    expectedClearGeneration = this.getSessionClearGeneration(sessionKey),
    currentArtifactTaskRef?: string,
    expectedStopGeneration = this.getSessionStopGeneration(sessionKey),
    currentMessage?: Pick<QueuedMessage, 'artifactContextRef' | 'sidebarArtifact' | 'senderId'>,
  ): PendingUserInput | null {
    const queue = this.messageQueue.get(sessionKey);
    if (!queue || queue.length === 0) return null;

    if (expectedClearGeneration !== this.getSessionClearGeneration(sessionKey)) return null;
    if (expectedStopGeneration !== this.getSessionStopGeneration(sessionKey)) return null;
    if (this.shuttingDown) return null;
    // Artifact tasks own a one-shot ToolExecutionContext. Ordinary input must
    // remain queued until that task turn releases its run/task correlation.
    if (currentArtifactTaskRef) return null;
    const userMessages: QueuedMessage[] = [];
    let firstRemainingIndex = 0;
    for (; firstRemainingIndex < queue.length; firstRemainingIndex++) {
      const item = queue[firstRemainingIndex];
      if ((item.clearGeneration ?? expectedClearGeneration) !== expectedClearGeneration) break;
      if ((item.stopGeneration ?? expectedStopGeneration) !== expectedStopGeneration) break;
      if (item.source !== 'user') break;
      // A one-user/one-bot web task has no external group history to hydrate.
      // Keep its follow-ups in the active episode, while native/large groups
      // still wait for the separate durable-context hydration boundary.
      if (item.nativeFeishuContext && !isTwoMemberWebGroup(item.nativeFeishuContext.message)) break;
      // An Artifact task owns a distinct run/task correlation. Do not fold it
      // into the currently executing turn as ordinary follow-up text.
      if (item.artifactTaskRef) break;
      // Different sidebar Apps must not retarget the current episode.
      // Check the transport sender as well as scope (some legacy inputs have no scope).
      const activeSender = normalizeCatsUid(currentMessage?.senderId ?? currentScope?.actorUserId);
      if (item.sidebarArtifact?.id !== currentMessage?.sidebarArtifact?.id
        || item.artifactContextRef !== currentMessage?.artifactContextRef
        || (activeSender && activeSender !== normalizeCatsUid(item.senderId))) break;
      if (!this.canMergeQueuedMessage(currentScope, item.executionScope)) break;
      userMessages.push(item);
    }
    const pendingGroupMessages = userMessages.filter(item => item.nativeFeishuContext);
    if (pendingGroupMessages.length > 0) {
      const session = this.sessionManager.get(sessionKey);
      const cursorKey = 'catscompany.agent_context';
      const nextCursor = Math.max(session?.getRemoteContextCursor(cursorKey) || 0,
        ...pendingGroupMessages.map(item => item.seq));
      if (!session?.saveRemoteContextCursor(cursorKey, nextCursor)) {
        Logger.warning(`[${sessionKey}] 追加消息的群上下文游标未能持久化，保留排队输入`);
        return null;
      }
    }
    const remainingMessages = queue.slice(firstRemainingIndex);
    if (remainingMessages.length > 0) {
      this.messageQueue.set(sessionKey, remainingMessages);
    } else {
      this.messageQueue.delete(sessionKey);
    }
    if (userMessages.length === 0) return null;

    const messages = [...userMessages].sort((a, b) => {
      if (a.seq > 0 && b.seq > 0 && a.seq !== b.seq) return a.seq - b.seq;
      return a.receivedAt - b.receivedAt;
    });

    Logger.info(`[${sessionKey}] 合并 ${messages.length} 条处理期间新到的用户消息`);
    const content = this.mergeQueuedMessages(messages);
    const currentUserApprovalInputs = messages
      .map(item => item.approvalInput)
      .filter((item): item is CurrentUserApprovalInput => item !== undefined);
    const localFileGrants = messages.flatMap(item => item.localFileGrants || []);
    // Each message holds a complete list. The newest supplied list wins,
    // including []; a message without device metadata makes no update.
    const deviceGrants = [...messages].reverse().find(item => Array.isArray(item.deviceGrants))?.deviceGrants;
    const deviceSelection = [...messages].reverse().find(item => item.deviceSelection)?.deviceSelection;
    const targetRoutes = [...messages].reverse().find(item => item.targetRoutes)?.targetRoutes;
    // Union the whole batch so two grants arriving together both survive; a
    // later grant for the same provider + Skill still supersedes an earlier one.
    const skillConnectorGrants = mergeSkillConnectorGrants(
      messages.flatMap(item => item.skillConnectorGrants || []),
    );
    const artifactContextMessage = [...messages]
      .reverse()
      .find(item => Object.prototype.hasOwnProperty.call(item, 'artifactContextRef'));
    let rejected = false;
    const pending: PendingUserInput = {
      content,
      transcriptInputIds: messages.flatMap(item => item.transcriptInputIds || []),
      onRejected: () => {
        if (rejected) return;
        rejected = true;
        if (this.shuttingDown
          || expectedClearGeneration !== this.getSessionClearGeneration(sessionKey)
          || expectedStopGeneration !== this.getSessionStopGeneration(sessionKey)) return;
        // Restore the original arrival order, before any inputs that arrived
        // after this batch was handed to the runner.
        this.messageQueue.set(sessionKey, [...userMessages, ...(this.messageQueue.get(sessionKey) || [])]);
      },
    };
    if (localFileGrants.length === 0 && deviceGrants === undefined && !deviceSelection && !targetRoutes && !artifactContextMessage && !skillConnectorGrants?.length && currentUserApprovalInputs.length === 0) return pending;
    return {
      ...pending,
      currentUserApprovalInputs,
      localFileGrants: localFileGrants.length > 0 ? localFileGrants : undefined,
      deviceGrants,
      deviceSelection,
      targetRoutes,
      artifactContextRef: artifactContextMessage?.artifactContextRef,
      skillConnectorGrants: skillConnectorGrants.length > 0 ? skillConnectorGrants : undefined,
    };
  }

  private canMergeQueuedMessage(
    currentScope: ParsedCatsMessage['executionScope'] | undefined,
    queuedScope: ParsedCatsMessage['executionScope'] | undefined,
  ): boolean {
    if (!currentScope || !queuedScope) return true;
    return currentScope.sessionKey === queuedScope.sessionKey
      && currentScope.topicId === queuedScope.topicId
      && currentScope.topicType === queuedScope.topicType
      && currentScope.actorUserId === queuedScope.actorUserId
      && currentScope.agentId === queuedScope.agentId
      && currentScope.agentBodyId === queuedScope.agentBodyId
      && currentScope.identityTrust === queuedScope.identityTrust;
  }

  private mergeQueuedMessages(messages: QueuedMessage[]): string | ContentBlock[] {
    return mergeQueuedMessageContents(messages);
  }

  /**
   * Optional loopback-only local control plane address (null when disabled or not started).
   */
  getLocalControlAddress(): { host: string; port: number } | null {
    return this.localControlServer?.address ?? null;
  }

  /**
   * Returns the active durable WakeupStore when local control or Watch Branch runtime is initialized.
   */
  getWakeupStore(): WakeupStore | undefined {
    return this.wakeupStore;
  }

  /**
   * Returns the active persistent WatchBranchManager when initialized.
   */
  getWatchBranchManager(): WatchBranchManager | undefined {
    return this.watchBranchManager;
  }

  private getLocalControlSessionStatus(sessionKey: string): LocalControlSessionStatus {
    const peeked = this.sessionManager.peek(sessionKey);
    const readiness = peeked?.getExternalWakeupReadiness();
    return {
      loaded: Boolean(peeked),
      busy: readiness?.busy ?? false,
      ...(readiness?.creditTaskState ? { creditTaskState: readiness.creditTaskState } : {}),
      ...(readiness?.finishPending !== undefined ? { finishPending: readiness.finishPending } : {}),
      ...(readiness?.manualResumeGuard ? { manualResumeGuard: readiness.manualResumeGuard } : {}),
      forkLocked: this.sessionForkController?.isLocked(sessionKey) ?? false,
      queuedUserMessages: this.messageQueue?.get(sessionKey)?.length ?? 0,
      connectorReady: this.connectorReady,
    };
  }

  private async revokeSessionWakeupBindings(
    sessionKey: string,
    reason: WakeupRevokeReason,
  ): Promise<boolean> {
    let ok = true;
    this.clearSessionWatchDeviceContextsForSession(sessionKey);
    if (this.watchBranchManager) {
      try {
        await this.watchBranchManager.stopAllForSession(
          sessionKey,
          reason === 'clear_session' ? 'clear_session' : 'stop_task',
        );
      } catch (error: any) {
        ok = false;
        Logger.warning(`[${sessionKey}] 停止长周期 Watch Branch 失败 (${reason}): ${error?.message || error}`);
      }
    }
    if (this.wakeupStore) {
      try {
        await this.wakeupStore.revokeBindingsForSession(sessionKey, reason);
      } catch (error: any) {
        ok = false;
        Logger.warning(`[${sessionKey}] 撤销外部唤醒绑定持久化失败 (${reason}): ${error?.message || error}`);
      }
    }
    return ok;
  }

  private createWakeupDispatcher(store: WakeupStore, deferRetryMs?: number): WakeupDispatcher {
    return new WakeupDispatcher({
      store,
      isOperational: () => !this.shuttingDown && this.connectorReady,
      isSessionBlocked: (sessionKey) => (
        Boolean(this.sessionForkController?.isLocked(sessionKey))
        || (this.messageQueue?.get(sessionKey)?.length ?? 0) > 0
      ),
      dispatchRecord: (record) => this.dispatchExternalWakeupRecord(record),
      defaultDeferRetryMs: deferRetryMs,
      onError: (error: any) => {
        Logger.warning(`[CatsCompany] 外部唤醒调度异常: ${error?.message || error}`);
      },
      onRecordSettled: async (record) => {
        await this.watchBranchManager?.reconcileTerminalBindings(record);
      },
    });
  }

  private createWatchBranchWakeupBridge(): WatchBranchWakeupBridge {
    return {
      registerBinding: async (input) => {
        if (!this.wakeupStore) {
          return { ok: false, code: 'WAKEUP_UNAVAILABLE', error: 'WakeupStore 未初始化' };
        }
        const res = await this.wakeupStore.registerBinding({
          bindingId: input.bindingId,
          sessionKey: input.sessionKey,
          topic: input.topic,
          source: input.source,
          metadata: input.metadata,
        });
        if (res.outcome === 'created' || res.outcome === 'updated') {
          return { ok: true };
        }
        if (res.outcome === 'limit_exceeded') {
          return {
            ok: false,
            code: 'LIMIT_EXCEEDED',
            error: `共享唤醒绑定数已达上限 (${res.maxActiveBindings})`,
          };
        }
        if (res.outcome === 'revoked_conflict') {
          return {
            ok: false,
            code: 'BINDING_REVOKED',
            error: `唤醒绑定 ${input.bindingId} 已被撤销 (${res.revokeReason || 'revoked'})`,
          };
        }
        return {
          ok: false,
          code: 'BINDING_CONFLICT',
          error: `唤醒绑定 ${input.bindingId} 与其他会话路由冲突`,
        };
      },
      revokeBinding: async (bindingId, reason) => {
        if (!this.wakeupStore) return;
        await this.wakeupStore.revokeBinding(bindingId, reason);
      },
      isBindingRevoked: (bindingId) => {
        if (!this.wakeupStore) return false;
        return this.wakeupStore.isBindingRevoked(bindingId);
      },
      getBindingState: (bindingId) => {
        if (!this.wakeupStore) return null;
        const binding = this.wakeupStore.getBinding(bindingId);
        if (!binding) return null;
        return {
          active: binding.status === 'active' && !this.wakeupStore.isBindingRevoked(bindingId),
          counts: this.wakeupStore.getBindingCounts(bindingId),
        };
      },
      listActiveBindingsBySource: (source, sessionKey) => {
        if (!this.wakeupStore) return [];
        const store = this.wakeupStore;
        return store.listBindings(sessionKey)
          .filter((binding) => (
            binding.status === 'active'
            && !store.isBindingRevoked(binding.bindingId)
            && binding.source === source
          ))
          .map((binding) => ({
            bindingId: binding.bindingId,
            sessionKey: binding.sessionKey,
            branchId: typeof binding.metadata?.branch_id === 'string' ? binding.metadata.branch_id : undefined,
          }));
      },
      enqueueWakeup: async (input) => {
        if (!this.wakeupStore) {
          return { status: 'binding_not_found', error: 'WakeupStore 未初始化' };
        }
        const res = await this.wakeupStore.enqueueWakeup({
          bindingId: input.bindingId,
          eventId: input.eventId,
          kind: input.kind,
          severity: input.severity,
          summary: input.summary,
          prompt: input.prompt,
          metadata: input.metadata,
        });
        switch (res.outcome) {
          case 'accepted':
            return { status: 'accepted' };
          case 'duplicate':
            return { status: 'duplicate' };
          case 'not_found':
            return { status: 'binding_not_found', error: 'binding_not_found' };
          case 'revoked':
            return { status: 'binding_revoked', error: res.revokeReason || 'binding_revoked' };
          case 'queue_full':
            return { status: 'queue_full', error: `inbox full (${res.maxPendingInbox})` };
          case 'terminal_duplicate':
            return { status: 'conflict', error: `event_id already terminal (${res.record.status})` };
          case 'conflict':
            return { status: 'conflict', error: 'event_id payload conflict' };
        }
      },
      scheduleSession: (sessionKey) => {
        if (!this.shuttingDown && this.connectorReady) {
          this.wakeupDispatcher?.scheduleSession(sessionKey);
        }
      },
    };
  }

  private initWatchBranchManager(options?: { storeFilePath?: string }): void {
    if (this.watchBranchManager) return;
    try {
      if (!this.wakeupStore || !this.wakeupDispatcher) {
        const envCfg = (() => {
          try {
            return resolveLocalControlEnvConfig();
          } catch {
            return { enabled: false };
          }
        })();
        const store = new WakeupStore({
          filePath: this.localControlConfig?.storeFilePath ?? envCfg.storeFilePath,
          ...(typeof (this.localControlConfig?.maxDispatchAttempts ?? envCfg.maxDispatchAttempts) === 'number'
            ? { maxDispatchAttempts: this.localControlConfig?.maxDispatchAttempts ?? envCfg.maxDispatchAttempts }
            : {}),
          ...(typeof (this.localControlConfig?.maxDeferrals ?? envCfg.maxDeferrals) === 'number'
            ? { maxDeferrals: this.localControlConfig?.maxDeferrals ?? envCfg.maxDeferrals }
            : {}),
        });
        const dispatcher = this.createWakeupDispatcher(
          store,
          this.localControlConfig?.deferRetryMs ?? envCfg.deferRetryMs,
        );
        this.wakeupStore = store;
        this.wakeupDispatcher = dispatcher;
      }

      const branchStore = new WatchBranchStore({
        ...(options?.storeFilePath ? { filePath: options.storeFilePath } : {}),
      });
      this.watchBranchProbes = this.watchBranchProbeConfigPath
        ? loadWatchBranchProbeConfig(this.watchBranchProbeConfigPath)
        : resolveEnvWatchBranchProbeConfig();
      if (this.watchBranchProbes.length > 0) {
        Logger.info(`[CatsCompany] 已加载 ${this.watchBranchProbes.length} 条 Watch Branch 受控只读探针模板`);
      }
      this.watchBranchManager = new WatchBranchManager({
        store: branchStore,
        wakeupBridge: this.createWatchBranchWakeupBridge(),
        resolveAiService: () => {
          const branchAi = this.runtime?.services?.memoryBranch?.aiService;
          if (branchAi && typeof branchAi.isToolCallingSupported === 'function' && branchAi.isToolCallingSupported()) {
            return branchAi;
          }
          return this.runtime?.services?.aiService;
        },
        isOperational: () => !this.shuttingDown && this.connectorReady,
        validateRoute: ({ sessionKey, topic }) => validateCatsCoWakeupRoute(sessionKey, topic, this.botUid),
        getParentSessionStatus: (sessionKey) => this.getLocalControlSessionStatus(sessionKey),
        probes: this.watchBranchProbes,
        probeExecutor: this.watchBranchProbes.length > 0
          ? (req) => this.executeWatchBranchProbe(req)
          : undefined,
        resolveTargetDevice: (ctx, rawTargetDevice) => this.resolveWatchBranchTargetDevice(ctx, rawTargetDevice),
        onActiveCountChange: (sessionKey) => {
          this.syncSessionWatchDeviceLeaseTimersForSession(sessionKey);
        },
      });
      this.watchBranchAutoStartRules = this.watchBranchAutoStartConfigPath
        ? loadWatchBranchAutoStartConfig(this.watchBranchAutoStartConfigPath)
        : resolveEnvWatchBranchAutoStartRules();
      if (this.watchBranchAutoStartRules.length > 0) {
        Logger.info(`[CatsCompany] 已加载 ${this.watchBranchAutoStartRules.length} 条 Watch Branch 入口自动挂载规则`);
      }
    } catch (error: any) {
      Logger.warning(`[CatsCompany] 初始化 WatchBranchManager 失败，已降级关闭长周期巡检分支: ${error?.message || error}`);
      this.watchBranchManager = undefined;
      this.watchBranchAutoStartRules = [];
      this.watchBranchProbes = [];
    }
  }

  private getSessionWatchDeviceContexts(): Map<string, SessionWatchDeviceContextEntry> {
    if (!this.sessionWatchDeviceContexts) {
      this.sessionWatchDeviceContexts = new Map();
    }
    return this.sessionWatchDeviceContexts;
  }

  private getTrustedWatchDeviceGrantSessionKey(scope?: ExecutionScope): string | undefined {
    if (
      !scope
      || !scope.isTrusted
      || scope.identityTrust !== 'server_canonical'
      || scope.source !== 'catscompany'
    ) {
      return undefined;
    }
    return getDeviceAuthorizationSessionKey(scope);
  }

  private clearSessionWatchDeviceContext(grantSessionKey: string): void {
    const map = this.sessionWatchDeviceContexts;
    if (!map) return;
    const existing = map.get(grantSessionKey);
    if (!existing) return;
    existing.lease.stop();
    if (existing.leaseTimer) {
      clearInterval(existing.leaseTimer);
      existing.leaseTimer = undefined;
    }
    map.delete(grantSessionKey);
  }

  private clearSessionWatchDeviceContextsForSession(sessionKey: string): void {
    const map = this.sessionWatchDeviceContexts;
    if (!map) return;
    for (const [grantKey, entry] of [...map.entries()]) {
      if (entry.sessionKey === sessionKey) {
        this.clearSessionWatchDeviceContext(grantKey);
      }
    }
  }

  private clearSessionWatchDeviceContextsForActor(sessionKey: string, actorUserId: string): void {
    const map = this.sessionWatchDeviceContexts;
    if (!map) return;
    const normalizedActor = normalizeCatsUid(actorUserId);
    if (!normalizedActor) return;
    for (const [grantKey, entry] of [...map.entries()]) {
      if (
        entry.sessionKey === sessionKey
        && normalizeCatsUid(entry.executionScope.actorUserId) === normalizedActor
      ) {
        this.clearSessionWatchDeviceContext(grantKey);
      }
    }
  }

  private clearAllSessionWatchDeviceContexts(): void {
    const map = this.sessionWatchDeviceContexts;
    if (!map) return;
    for (const key of [...map.keys()]) {
      this.clearSessionWatchDeviceContext(key);
    }
  }

  private invalidateWatchDeviceGrant(
    grantSessionKey: string,
    deviceId: string,
    ownerUserId?: string,
  ): void {
    const map = this.sessionWatchDeviceContexts;
    if (!map) return;
    const entry = map.get(grantSessionKey);
    if (!entry) return;
    const remaining = entry.deviceGrants.filter(
      g => !(g.deviceId === deviceId && (!ownerUserId || g.ownerUserId === ownerUserId)),
    );
    if (remaining.length === entry.deviceGrants.length) return;
    entry.deviceGrants = remaining;
    if (remaining.length === 0) {
      this.clearSessionWatchDeviceContext(grantSessionKey);
    }
  }

  private isExplicitDeviceRevocationError(result: {
    ok: boolean;
    errorCode?: string;
    message?: string;
    retryable?: boolean;
  }): boolean {
    if (result.ok || result.retryable) return false;
    if (result.errorCode === 'PERMISSION_DENIED') return true;
    const text = String(result.message || '');
    return /device_not_found|device_removed|device_revoked|grant_revoked|grant_not_found|device_not_bound|unregistered|revoked|removed|deleted/i.test(text);
  }

  private buildRenewalAwareThinToolRpcForWatchLease(grantSessionKey: string): ThinToolRpcTransport | undefined {
    const base = this.maybeBuildThinToolRpcTransport();
    if (!base) return undefined;
    const baseRenew = base.renewGrant;
    return {
      get supportsRemoteShellTimeout() { return base.supportsRemoteShellTimeout; },
      executeTool: base.executeTool,
      ...(baseRenew
        ? {
            renewGrant: async (grant: ScopedDeviceGrant) => {
              try {
                return await baseRenew(grant);
              } catch (err: any) {
                if (
                  (err instanceof DeviceGrantRenewalError || err?.name === 'DeviceGrantRenewalError')
                  && err?.reason === 'denied'
                ) {
                  this.invalidateWatchDeviceGrant(grantSessionKey, grant.deviceId, grant.ownerUserId);
                }
                throw err;
              }
            },
          }
        : {}),
    };
  }

  private buildNonRenewingThinToolRpcForWakeup(grantSessionKey: string): ThinToolRpcTransport | undefined {
    const base = this.maybeBuildThinToolRpcTransport();
    if (!base) return undefined;
    return {
      // Renewal is exclusively owned by the active-branch-gated session lease so a terminal
      // wakeup with zero active branches never triggers renewal inside ConversationRunner.
      get supportsRemoteShellTimeout() { return base.supportsRemoteShellTimeout; },
      executeTool: async (request) => {
        const res = await base.executeTool(request);
        if (this.isExplicitDeviceRevocationError(res)) {
          this.invalidateWatchDeviceGrant(grantSessionKey, request.targetDeviceId, request.targetOwnerUserId);
        }
        return res;
      },
    };
  }

  private syncSessionWatchDeviceLeaseTimer(grantSessionKey: string): void {
    const entry = this.sessionWatchDeviceContexts?.get(grantSessionKey);
    if (!entry) return;
    const hasActive = Boolean(
      this.watchBranchManager?.hasActiveBranchesForGrantSession(entry.sessionKey, grantSessionKey),
    );
    if (hasActive && !this.shuttingDown) {
      if (!entry.leaseTimer) {
        const timer = setInterval(() => {
          if (
            this.shuttingDown
            || !this.watchBranchManager?.hasActiveBranchesForGrantSession(entry.sessionKey, grantSessionKey)
          ) {
            this.syncSessionWatchDeviceLeaseTimer(grantSessionKey);
            return;
          }
          void entry.lease.refresh().catch(() => {});
        }, DEVICE_GRANT_HEARTBEAT_MS);
        timer.unref?.();
        entry.leaseTimer = timer;
      }
    } else if (entry.leaseTimer) {
      clearInterval(entry.leaseTimer);
      entry.leaseTimer = undefined;
    }
  }

  private syncSessionWatchDeviceLeaseTimersForSession(sessionKey: string): void {
    const map = this.sessionWatchDeviceContexts;
    if (!map) return;
    for (const [grantKey, entry] of map.entries()) {
      if (entry.sessionKey === sessionKey) {
        this.syncSessionWatchDeviceLeaseTimer(grantKey);
      }
    }
  }

  private recordSessionWatchDeviceContext(
    sessionKey: string,
    topic: string,
    input: {
      executionScope?: ExecutionScope;
      deviceGrants?: ScopedDeviceGrant[];
      deviceSelection?: ScopedDeviceSelection;
      targetRoutes?: TargetRoutes;
    },
  ): void {
    const scope = input.executionScope;
    if (
      !scope
      || !scope.isTrusted
      || scope.identityTrust !== 'server_canonical'
      || scope.source !== 'catscompany'
      || scope.sessionKey !== sessionKey
      || scope.topicId !== topic
    ) {
      return;
    }
    const grantSessionKey = getDeviceAuthorizationSessionKey(scope);
    const grantsProvided = input.deviceGrants !== undefined;
    const validGrants = (input.deviceGrants || [])
      .filter(g => g && g.status === 'active' && g.identityTrust === 'server_canonical' && g.sessionKey === grantSessionKey && g.topicId === topic)
      .map(g => ({ ...g, operations: [...g.operations] }));
    if (validGrants.length === 0) {
      // Explicit empty list (`[]`) is a server-canonical revocation signal ("keep previous authority" is forbidden).
      // Omitted (`undefined`) indicates a turn with no device grant metadata, so preserve active Watch Branch context.
      if (grantsProvided || !this.watchBranchManager?.hasActiveBranchesForGrantSession(sessionKey, grantSessionKey)) {
        this.clearSessionWatchDeviceContext(grantSessionKey);
      }
      return;
    }

    this.clearSessionWatchDeviceContext(grantSessionKey);
    const map = this.getSessionWatchDeviceContexts();
    // Bound in-memory session grant map to avoid unbounded growth on multi-tenant bots.
    if (map.size >= 64) {
      let oldestKey: string | undefined;
      let oldestTs = Number.POSITIVE_INFINITY;
      for (const [k, v] of map.entries()) {
        if (this.watchBranchManager?.hasActiveBranchesForGrantSession(v.sessionKey, k)) continue;
        if (v.updatedAt < oldestTs) {
          oldestTs = v.updatedAt;
          oldestKey = k;
        }
      }
      if (oldestKey) {
        this.clearSessionWatchDeviceContext(oldestKey);
      }
    }

    const entry = {
      sessionKey,
      grantSessionKey,
      topic,
      executionScope: scope,
      deviceGrants: validGrants,
      deviceSelection: input.deviceSelection,
      targetRoutes: input.targetRoutes,
      lease: null as unknown as DeviceGrantLease,
      leaseTimer: undefined as ReturnType<typeof setInterval> | undefined,
      updatedAt: Date.now(),
    };
    entry.lease = new DeviceGrantLease(
      () => ({
        surface: 'catscompany',
        executionScope: entry.executionScope,
        deviceGrants: entry.deviceGrants,
        deviceSelection: entry.deviceSelection,
        thinToolRpc: this.buildRenewalAwareThinToolRpcForWatchLease(grantSessionKey),
      }),
      () => !this.shuttingDown
        && this.connectorReady
        && Boolean(this.watchBranchManager?.hasActiveBranchesForGrantSession(sessionKey, grantSessionKey)),
    );
    map.set(grantSessionKey, entry);
    this.syncSessionWatchDeviceLeaseTimer(grantSessionKey);
  }

  private async resolveWakeupDeviceContextForWatchBranch(
    sessionKey: string,
    topic: string,
    grantSessionKey?: string,
    branchId?: string,
  ): Promise<WatchBranchWakeupDeviceContext | undefined> {
    const normalizedGrantKey = String(grantSessionKey || '').trim();
    if (!normalizedGrantKey) {
      return undefined;
    }
    if (branchId && this.watchBranchManager) {
      const stored = this.watchBranchManager.getStore().get(branchId);
      if (
        stored
        && (
          stored.sessionKey !== sessionKey
          || stored.topic !== topic
          || stored.deviceGrantSessionKey !== normalizedGrantKey
        )
      ) {
        return undefined;
      }
    }
    const entry = this.sessionWatchDeviceContexts?.get(normalizedGrantKey);
    if (
      !entry
      || entry.sessionKey !== sessionKey
      || entry.grantSessionKey !== normalizedGrantKey
      || entry.topic !== topic
      || entry.executionScope.sessionKey !== sessionKey
      || entry.executionScope.topicId !== topic
      || !entry.executionScope.isTrusted
      || entry.executionScope.identityTrust !== 'server_canonical'
    ) {
      return undefined;
    }
    try {
      await entry.lease.refresh();
    } catch {
      // Best-effort refresh; expired/revoked grants are filtered out below.
    }
    if (
      this.shuttingDown
      || !this.connectorReady
      || this.sessionWatchDeviceContexts?.get(normalizedGrantKey) !== entry
    ) {
      return undefined;
    }
    const now = Date.now();
    const activeGrants = entry.deviceGrants.filter(
      g => g.status === 'active'
        && g.identityTrust === 'server_canonical'
        && g.sessionKey === normalizedGrantKey
        && g.topicId === topic
        && Number.isFinite(g.expiresAt)
        && g.expiresAt > now,
    );
    if (activeGrants.length === 0) {
      return undefined;
    }
    return {
      executionScope: entry.executionScope,
      deviceGrants: activeGrants,
      ...(entry.deviceSelection ? { deviceSelection: entry.deviceSelection } : {}),
      ...(entry.targetRoutes ? { targetRoutes: entry.targetRoutes } : {}),
      deviceRpc: this.buildDeviceRpcTransport(),
      thinToolRpc: this.buildNonRenewingThinToolRpcForWakeup(normalizedGrantKey),
    };
  }

  private killLocalProbeProcessTree(child: ReturnType<typeof spawn>): void {
    const pid = child.pid;
    if (!pid) {
      try { child.kill('SIGKILL'); } catch {}
      return;
    }
    if (process.platform === 'win32') {
      try {
        const killer = spawn('taskkill', ['/pid', String(pid), '/t', '/f'], { stdio: 'ignore' });
        killer.on('error', () => {
          try { child.kill('SIGKILL'); } catch {}
        });
      } catch {
        try { child.kill('SIGKILL'); } catch {}
      }
      return;
    }
    try {
      process.kill(-pid, 'SIGTERM');
      const escalation = setTimeout(() => {
        try { process.kill(-pid, 'SIGKILL'); } catch {}
      }, 1500);
      escalation.unref?.();
    } catch {
      try { child.kill('SIGKILL'); } catch {}
    }
  }

  private dedupeWatchShellGrantsByTarget(grants: readonly ScopedDeviceGrant[]): ScopedDeviceGrant[] {
    const byKey = new Map<string, ScopedDeviceGrant>();
    for (const grant of grants) {
      const key = `${grant.ownerUserId}\u0000${grant.deviceId}`;
      const existing = byKey.get(key);
      if (!existing || grant.expiresAt > existing.expiresAt) {
        byKey.set(key, grant);
      }
    }
    return Array.from(byKey.values());
  }

  private formatWatchGrantCandidates(grants: readonly ScopedDeviceGrant[]): string {
    return this.dedupeWatchShellGrantsByTarget(grants)
      .slice(0, 8)
      .map(g => (g.deviceDisplayName ? `${g.deviceDisplayName} [${g.deviceId}]` : g.deviceId))
      .join(', ');
  }

  private matchWatchProbeShellGrant(
    allShellGrants: readonly ScopedDeviceGrant[],
    targetDevice: string,
    now: number,
    options?: { requiredOwnerId?: string; preferredOwnerId?: string; allowDisplayName?: boolean },
  ): { ok: true; grant: ScopedDeviceGrant } | { ok: false; errorCode: 'DEVICE_AMBIGUOUS' | 'DEVICE_UNAVAILABLE'; output: string } {
    const raw = targetDevice.trim();
    const lower = raw.toLowerCase();
    const activeGrants = allShellGrants.filter(g => Number.isFinite(g.expiresAt) && g.expiresAt > now);
    const candidatesText = this.formatWatchGrantCandidates(activeGrants);
    const availableSuffix = candidatesText ? `可用设备：${candidatesText}。` : '';

    const requiredOwner = options?.requiredOwnerId;
    const preferredOwner = options?.preferredOwnerId;
    const ownerFilter = (g: ScopedDeviceGrant) => !requiredOwner || g.ownerUserId === requiredOwner;

    const exactActive = this.dedupeWatchShellGrantsByTarget(activeGrants.filter(g => g.deviceId === raw && ownerFilter(g)));
    if (exactActive.length === 1) {
      return { ok: true, grant: exactActive[0] };
    }
    if (exactActive.length > 1) {
      const owned = preferredOwner ? exactActive.filter(g => g.ownerUserId === preferredOwner) : [];
      if (owned.length === 1) return { ok: true, grant: owned[0] };
      return {
        ok: false,
        errorCode: 'DEVICE_AMBIGUOUS',
        output: `目标设备 "${raw}" 匹配到多位所有者的授权，拒绝模糊路由探针。${availableSuffix}`,
      };
    }

    // Preserve explicit DEVICE_GRANT_EXPIRED when an exact deviceId only has expired grants.
    const exactAny = this.dedupeWatchShellGrantsByTarget(allShellGrants.filter(g => g.deviceId === raw && ownerFilter(g)));
    if (exactAny.length === 1) {
      return { ok: true, grant: exactAny[0] };
    }

    if (options?.allowDisplayName !== false && !requiredOwner) {
      const displayMatches = this.dedupeWatchShellGrantsByTarget(
        activeGrants.filter(g => (g.deviceDisplayName || '').trim().toLowerCase() === lower),
      );
      if (displayMatches.length === 1) {
        return { ok: true, grant: displayMatches[0] };
      }
      if (displayMatches.length > 1) {
        return {
          ok: false,
          errorCode: 'DEVICE_AMBIGUOUS',
          output: `目标设备名 "${raw}" 匹配到多台设备，请改传精确 device_id：${this.formatWatchGrantCandidates(displayMatches)}。`,
        };
      }
    }

    return {
      ok: false,
      errorCode: 'DEVICE_UNAVAILABLE',
      output: `当前会话授权中未找到目标设备 "${raw}"，拒绝跨设备回退执行探针。${availableSuffix}`,
    };
  }

  private resolveWatchBranchTargetDevice(
    ctx: { sessionKey: string; deviceGrantSessionKey?: string },
    rawTargetDevice: string,
  ): { ok: true; deviceId: string; ownerUserId?: string } | { ok: false; code: string; error: string } {
    const grantSessionKey = String(ctx.deviceGrantSessionKey || '').trim();
    if (!grantSessionKey) {
      return { ok: true, deviceId: rawTargetDevice };
    }
    const entry = this.sessionWatchDeviceContexts?.get(grantSessionKey);
    if (!entry || entry.sessionKey !== ctx.sessionKey || entry.grantSessionKey !== grantSessionKey) {
      return { ok: true, deviceId: rawTargetDevice };
    }
    const now = Date.now();
    const allShellGrants = entry.deviceGrants.filter(
      g => g.status === 'active'
        && g.identityTrust === 'server_canonical'
        && g.sessionKey === grantSessionKey
        && g.operations.includes('execute_shell'),
    );
    const preferredOwnerId = entry.deviceSelection?.selectedOwnerUserId || entry.deviceSelection?.actorUserId;
    const matched = this.matchWatchProbeShellGrant(allShellGrants, rawTargetDevice, now, { preferredOwnerId });
    if (!matched.ok) {
      return { ok: false, code: matched.errorCode, error: matched.output };
    }
    if (!Number.isFinite(matched.grant.expiresAt) || matched.grant.expiresAt <= now) {
      return {
        ok: false,
        code: 'DEVICE_GRANT_EXPIRED',
        error: `目标设备 "${rawTargetDevice}" 的授权已过期，请在会话中重新授权后再绑定。`,
      };
    }
    return {
      ok: true,
      deviceId: matched.grant.deviceId,
      ownerUserId: matched.grant.ownerUserId,
    };
  }

  private async executeWatchBranchProbe(
    req: WatchBranchProbeExecutionRequest,
  ): Promise<WatchBranchProbeExecutionResult> {
    if (this.shuttingDown || !this.connectorReady) {
      return { ok: false, errorCode: 'RUNTIME_NOT_READY', output: '当前运行体正在关闭或未连接，无法执行探针。' };
    }
    if (req.signal?.aborted) {
      return { ok: false, errorCode: 'PROBE_ABORTED', output: '探针执行已取消。' };
    }
    const branchId = String(req.branchId || '').trim();
    if (!branchId) {
      return {
        ok: false,
        errorCode: 'BRANCH_NOT_ACTIVE',
        output: '缺少有效的巡检分支标识，拒绝执行探针。',
      };
    }
    if (this.watchBranchManager) {
      const stored = this.watchBranchManager.getStore().get(branchId);
      if (!stored || stored.status !== 'active' || stored.sessionKey !== req.sessionKey) {
        return {
          ok: false,
          errorCode: 'BRANCH_NOT_ACTIVE',
          output: '巡检分支不存在、已结束或不属于当前会话，拒绝执行探针。',
        };
      }
    }
    if (req.probe.execution === 'local') {
      return new Promise<WatchBranchProbeExecutionResult>((resolve) => {
        const isWin = process.platform === 'win32';
        const bin = isWin ? 'powershell.exe' : '/bin/sh';
        const args = isWin
          ? ['-NoProfile', '-NonInteractive', '-Command', req.command]
          : ['-c', req.command];
        const child = spawn(bin, args, {
          stdio: ['ignore', 'pipe', 'pipe'],
          ...(isWin ? {} : { detached: true }),
        });
        const maxBytes = 128 * 1024;
        const chunks: Buffer[] = [];
        let collectedBytes = 0;
        let outputTruncated = false;
        let settled = false;

        const collectOutput = (): string => Buffer.concat(chunks).toString('utf-8').trim();
        const pushChunk = (buf: Buffer) => {
          if (collectedBytes >= maxBytes) {
            outputTruncated = true;
            return;
          }
          const remaining = maxBytes - collectedBytes;
          if (buf.length > remaining) {
            chunks.push(buf.subarray(0, remaining));
            collectedBytes += remaining;
            outputTruncated = true;
          } else {
            chunks.push(buf);
            collectedBytes += buf.length;
          }
        };

        child.stdout?.on('data', pushChunk);
        child.stderr?.on('data', pushChunk);

        const cleanup = () => {
          clearTimeout(timer);
          req.signal?.removeEventListener('abort', onAbort);
        };
        const finish = (result: WatchBranchProbeExecutionResult) => {
          if (settled) return;
          settled = true;
          cleanup();
          resolve(result);
        };

        const onAbort = () => {
          this.killLocalProbeProcessTree(child);
          finish({
            ok: false,
            errorCode: 'PROBE_ABORTED',
            output: collectOutput() || '本地探针已取消。',
            ...(outputTruncated ? { truncated: true } : {}),
          });
        };
        const timer = setTimeout(() => {
          this.killLocalProbeProcessTree(child);
          finish({
            ok: false,
            errorCode: 'PROBE_TIMEOUT',
            output: collectOutput() || `本地探针执行超时 (${req.timeoutMs}ms)。`,
            ...(outputTruncated ? { truncated: true } : {}),
          });
        }, req.timeoutMs);
        timer.unref?.();

        if (req.signal) {
          if (req.signal.aborted) {
            onAbort();
            return;
          }
          req.signal.addEventListener('abort', onAbort, { once: true });
        }

        child.on('error', (err) => {
          finish({
            ok: false,
            errorCode: 'PROBE_EXECUTION_FAILED',
            output: collectOutput() || err.message || 'Local probe failed',
            ...(outputTruncated ? { truncated: true } : {}),
          });
        });
        child.on('close', (code) => {
          const out = collectOutput();
          if (code === 0) {
            finish({ ok: true, output: out, ...(outputTruncated ? { truncated: true } : {}) });
          } else {
            finish({
              ok: false,
              errorCode: 'PROBE_EXECUTION_FAILED',
              output: out || `Local probe exited with code ${code ?? 'unknown'}`,
              ...(outputTruncated ? { truncated: true } : {}),
            });
          }
        });
      });
    }

    // session_device execution: strictly bound to the active branch initiator's server-canonical device authorization session.
    const grantSessionKey = String(req.deviceGrantSessionKey || '').trim();
    if (!grantSessionKey) {
      return {
        ok: false,
        errorCode: 'DEVICE_UNAVAILABLE',
        output: '当前巡检分支未绑定可验证的设备授权主体，远程设备探针保持关闭。',
      };
    }
    if (this.watchBranchManager) {
      const stored = this.watchBranchManager.getStore().get(branchId);
      if (!stored || stored.status !== 'active' || stored.deviceGrantSessionKey !== grantSessionKey) {
        return {
          ok: false,
          errorCode: 'DEVICE_UNAVAILABLE',
          output: '巡检分支与设备授权主体不匹配，拒绝执行 session_device 探针。',
        };
      }
    }
    const entry = this.sessionWatchDeviceContexts?.get(grantSessionKey);
    if (
      !entry
      || entry.sessionKey !== req.sessionKey
      || entry.grantSessionKey !== grantSessionKey
      || entry.executionScope.sessionKey !== req.sessionKey
    ) {
      return {
        ok: false,
        errorCode: 'DEVICE_UNAVAILABLE',
        output: '当前会话未绑定已授权的远程设备，无法执行 session_device 探针。',
      };
    }
    try {
      await entry.lease.refresh();
    } catch {
      // Continue to explicit post-await liveness & grant validation below.
    }
    const postAwaitBranch = this.watchBranchManager?.getStore().get(branchId);
    if (
      this.shuttingDown
      || !this.connectorReady
      || req.signal?.aborted
      || this.sessionWatchDeviceContexts?.get(grantSessionKey) !== entry
      || (this.watchBranchManager && (!postAwaitBranch || postAwaitBranch.status !== 'active'))
    ) {
      return {
        ok: false,
        errorCode: 'PROBE_ABORTED',
        output: '会话已停止、清空或设备授权已失效，已取消探针执行。',
      };
    }

    const parsedReqTarget = parseExplicitTargetDeviceId(req.targetDeviceId);
    if (parsedReqTarget.kind === 'invalid' || parsedReqTarget.kind === 'clear') {
      return {
        ok: false,
        errorCode: 'INVALID_PROBE_PARAMS',
        output: parsedReqTarget.kind === 'invalid' ? parsedReqTarget.error : 'target_device_id 不能为空字符串。',
      };
    }

    const now = Date.now();
    const allShellGrants = entry.deviceGrants.filter(
      g => g.status === 'active'
        && g.identityTrust === 'server_canonical'
        && g.sessionKey === grantSessionKey
        && g.operations.includes('execute_shell'),
    );
    const activeShellGrants = allShellGrants.filter(g => Number.isFinite(g.expiresAt) && g.expiresAt > now);

    let selectedGrant: ScopedDeviceGrant | undefined;
    const pinnedTargetDevice = normalizeTargetDeviceId(postAwaitBranch?.targetDeviceId);
    const pinnedTargetOwner = normalizeTargetDeviceId(postAwaitBranch?.targetDeviceOwnerId);
    const selectedDeviceId = entry.deviceSelection?.selectedDeviceId;
    const selectedOwnerId = entry.deviceSelection?.selectedOwnerUserId || entry.deviceSelection?.actorUserId;
    const requestedTargetDevice = parsedReqTarget.kind === 'valid' ? parsedReqTarget.value : undefined;

    if (pinnedTargetDevice) {
      // Main-agent pin on the Watch Branch is authoritative and cannot be overridden by an untrusted branch pass.
      const resolved = this.matchWatchProbeShellGrant(allShellGrants, pinnedTargetDevice, now, {
        ...(pinnedTargetOwner ? { requiredOwnerId: pinnedTargetOwner, allowDisplayName: false } : {}),
        preferredOwnerId: selectedOwnerId,
      });
      if (!resolved.ok) {
        return resolved;
      }
      selectedGrant = resolved.grant;
    } else if (selectedDeviceId) {
      const selectedActive = this.dedupeWatchShellGrantsByTarget(activeShellGrants.filter(g => g.deviceId === selectedDeviceId));
      const selectedPool = selectedActive.length > 0
        ? selectedActive
        : this.dedupeWatchShellGrantsByTarget(allShellGrants.filter(g => g.deviceId === selectedDeviceId));
      selectedGrant = selectedPool.find(
        g => !selectedOwnerId || g.ownerUserId === selectedOwnerId,
      ) || selectedPool[0];
    } else if (requestedTargetDevice) {
      // Unpinned branch in a multi-device session without a session default: disambiguate strictly within initiator's own shellGrants.
      const resolved = this.matchWatchProbeShellGrant(allShellGrants, requestedTargetDevice, now, {
        preferredOwnerId: selectedOwnerId,
      });
      if (!resolved.ok) {
        return resolved;
      }
      selectedGrant = resolved.grant;
    } else if (activeShellGrants.length > 0) {
      const uniqueTargets = this.dedupeWatchShellGrantsByTarget(activeShellGrants);
      if (uniqueTargets.length > 1) {
        return {
          ok: false,
          errorCode: 'DEVICE_AMBIGUOUS',
          output: `当前会话存在多个远程设备且未指定默认设备，拒绝模糊路由探针。可用设备：${this.formatWatchGrantCandidates(uniqueTargets)}。可在 start_watch_branch 或 watch_run_probe 中传入 target_device_id，或在当前会话选定默认设备。`,
        };
      }
      selectedGrant = uniqueTargets[0];
    } else if (allShellGrants.length > 0) {
      const uniqueExpired = this.dedupeWatchShellGrantsByTarget(allShellGrants);
      if (uniqueExpired.length === 1) {
        selectedGrant = uniqueExpired[0];
      }
    }
    if (!selectedGrant) {
      return {
        ok: false,
        errorCode: 'DEVICE_UNAVAILABLE',
        output: '当前会话缺少支持只读探针执行的有效远程设备授权。',
      };
    }

    const validation = validateDeviceGrant(
      {
        executionScope: entry.executionScope,
      },
      selectedGrant,
      { deviceId: selectedGrant.deviceId, operation: 'execute_shell', now },
    );
    if (!validation.ok) {
      return {
        ok: false,
        errorCode: selectedGrant.expiresAt <= now ? 'DEVICE_GRANT_EXPIRED' : 'PERMISSION_DENIED',
        output: validation.message || '当前会话设备授权已失效或过期，需要用户在会话中重新授权。',
      };
    }

    const thinToolRpc = this.maybeBuildThinToolRpcTransport();
    if (!thinToolRpc) {
      return {
        ok: false,
        errorCode: 'DEVICE_RPC_UNAVAILABLE',
        output: '当前连接不支持 Thin Tool RPC，无法调用会话设备执行只读探针。',
      };
    }

    const remainingMs = selectedGrant.expiresAt - now;
    const rpcTimeoutMs = Math.min(req.timeoutMs + 10_000, Math.max(5_000, remainingMs));
    try {
      const result = await thinToolRpc.executeTool({
        targetOwnerUserId: selectedGrant.ownerUserId,
        targetScope: selectedGrant.targetScope,
        grant: selectedGrant,
        targetDeviceId: selectedGrant.deviceId,
        toolName: 'execute_shell',
        args: {
          command: req.command,
          description: `Watch Branch read-only probe: ${req.probe.id}`,
          timeout: req.timeoutMs,
        },
        timeoutMs: rpcTimeoutMs,
      });
      if (!result.ok) {
        if (this.isExplicitDeviceRevocationError(result)) {
          this.invalidateWatchDeviceGrant(grantSessionKey, selectedGrant.deviceId, selectedGrant.ownerUserId);
        }
        return {
          ok: false,
          errorCode: result.errorCode || 'PROBE_EXECUTION_FAILED',
          output: result.message || '远程设备探针执行失败。',
        };
      }
      const outputText = typeof result.content === 'string'
        ? result.content
        : this.extractPlainTextForWatchAutoStart(result.content || []);
      return {
        ok: true,
        output: outputText,
      };
    } catch (error: any) {
      return {
        ok: false,
        errorCode: 'PROBE_EXECUTION_FAILED',
        output: error?.message || String(error),
      };
    }
  }

  private extractPlainTextForWatchAutoStart(userMessage: string | ContentBlock[]): string {
    if (typeof userMessage === 'string') return userMessage;
    if (!Array.isArray(userMessage)) return '';
    return userMessage
      .filter((block): block is Extract<ContentBlock, { type: 'text' }> => (
        Boolean(block && block.type === 'text' && typeof (block as any).text === 'string')
      ))
      .map(block => block.text)
      .join('\n');
  }

  private async maybeAutoStartWatchBranches(params: {
    sessionKey: string;
    topic: string;
    userMessage: string | ContentBlock[];
    artifactContextRef?: string;
    artifactTaskRef?: string;
    dispatchedAsTool?: boolean;
    deviceGrantSessionKey?: string;
    clearGeneration: number;
    stopGeneration: number;
    runtimeFeedback: RuntimeFeedbackInput[];
  }): Promise<void> {
    if (!this.watchBranchManager || this.watchBranchAutoStartRules.length === 0 || this.shuttingDown) {
      return;
    }
    const userText = this.extractPlainTextForWatchAutoStart(params.userMessage);
    const matched = matchWatchBranchAutoStartRules(this.watchBranchAutoStartRules, {
      userText,
      sessionKey: params.sessionKey,
      artifactContextRef: params.artifactContextRef,
      artifactTaskRef: params.artifactTaskRef,
      dispatchedAsTool: params.dispatchedAsTool,
    });
    if (matched.length === 0) return;

    const store = this.watchBranchManager.getStore();
    const workingDirectory = this.runtime?.profile?.workingDirectory || process.cwd();
    for (const item of matched) {
      if (
        this.shuttingDown
        || params.clearGeneration !== this.getSessionClearGeneration(params.sessionKey)
        || params.stopGeneration !== this.getSessionStopGeneration(params.sessionKey)
      ) {
        return;
      }

      // Resolve idempotent active branch or re-arm suffix (`-r2`..`-r100`) if a previous run ended in a terminal state.
      let targetBranchId: string | null = null;
      let existingActiveId: string | null = null;
      let rearmedFromTerminal = false;
      for (let attempt = 1; attempt <= 100; attempt += 1) {
        const candidateId = attempt === 1 ? item.branchId : `${item.branchId}-r${attempt}`;
        const existing = store.get(candidateId);
        if (!existing) {
          targetBranchId = candidateId;
          rearmedFromTerminal = attempt > 1;
          break;
        }
        if (
          existing.sessionKey === params.sessionKey
          && existing.status === 'active'
          && (!existing.deviceGrantSessionKey || existing.deviceGrantSessionKey === params.deviceGrantSessionKey)
        ) {
          existingActiveId = candidateId;
          break;
        }
        // Terminal record (same session) or rare cross-session collision: keep scanning for an active match or fresh slot.
      }

      if (existingActiveId) {
        params.runtimeFeedback.push({
          source: 'watch_branch.auto_start',
          message: `长周期监督分支 ${existingActiveId}（规则=${item.ruleId}${item.targetRef ? `, target_ref=${item.targetRef}` : ''}）已在后台运行中。`,
          actionHint: `请直接复用该 branch_id="${existingActiveId}"，如已生成具体案例或输出目录可调用 start_watch_branch 收窄 watch_paths 并更新 target_ref，无需新建重复分支。`,
        });
        continue;
      }
      if (!targetBranchId) {
        Logger.warning(
          `[${params.sessionKey}] 入口自动挂载 Watch Branch 超过重挂上限，已跳过 (rule=${item.ruleId}, base=${item.branchId})`,
        );
        params.runtimeFeedback.push({
          source: 'watch_branch.auto_start',
          message: `规则 ${item.ruleId} 的历史监督分支已达重挂上限，本次未自动挂载新的 Watch Branch。`,
          actionHint: '如需后台长周期监督，请手动调用 start_watch_branch 并指定新的 branch_id。',
        });
        continue;
      }

      let res: Awaited<ReturnType<WatchBranchManager['startOrUpdateBranch']>>;
      try {
        res = await this.watchBranchManager.startOrUpdateBranch(
          {
            sessionKey: params.sessionKey,
            topic: params.topic,
            workingDirectory,
            ...(params.deviceGrantSessionKey ? { deviceGrantSessionKey: params.deviceGrantSessionKey } : {}),
          },
          {
            branchId: targetBranchId,
            goal: item.goal,
            wakeCondition: item.wakeCondition,
            intervalSec: item.intervalSec,
            initialDelaySec: item.initialDelaySec,
            maxDurationHours: item.maxDurationHours,
            maxChecks: item.maxChecks,
            watchPaths: item.watchPaths,
            replaceExisting: item.replaceExisting,
            targetRef: item.targetRef,
            initialBoardStatus: item.initialBoardStatus,
          },
        );
      } catch (error: any) {
        Logger.warning(
          `[${params.sessionKey}] 入口自动挂载 Watch Branch 异常，已降级继续主回合 (rule=${item.ruleId}, branch=${targetBranchId}): ${error?.message || error}`,
        );
        continue;
      }
      if (!res.ok) {
        Logger.warning(
          `[${params.sessionKey}] 入口自动挂载 Watch Branch 失败 (rule=${item.ruleId}, branch=${targetBranchId}): ${res.code} ${res.error}`,
        );
        continue;
      }
      if (
        this.shuttingDown
        || params.clearGeneration !== this.getSessionClearGeneration(params.sessionKey)
        || params.stopGeneration !== this.getSessionStopGeneration(params.sessionKey)
      ) {
        await this.watchBranchManager.stopBranch(params.sessionKey, targetBranchId, 'cancelled_during_auto_start').catch(() => {});
        return;
      }
      Logger.info(
        `[${params.sessionKey}] 已同步自动挂载 Watch Branch ${targetBranchId} (rule=${item.ruleId}${item.targetRef ? `, target_ref=${item.targetRef}` : ''}${rearmedFromTerminal ? ', rearmed=true' : ''})`,
      );
      params.runtimeFeedback.push({
        source: 'watch_branch.auto_start',
        message: rearmedFromTerminal
          ? `检测到上次同目标监督分支已结束，系统已同步重挂新的长周期监督分支 ${targetBranchId}（规则=${item.ruleId}${item.targetRef ? `, target_ref=${item.targetRef}` : ''}）。`
          : `系统已同步启动长周期监督分支 ${targetBranchId}（规则=${item.ruleId}${item.targetRef ? `, target_ref=${item.targetRef}` : ''}），正在后台持续监督当前会话执行进展与关联目录。`,
        actionHint: `后续若创建了更具体的案例或输出目录，请直接复用 branch_id="${targetBranchId}" 调用 start_watch_branch 收窄 watch_paths 并更新 target_ref，无需新建重复分支。`,
      });
    }
  }

  private buildWatchBranchToolRuntime(
    sessionKey: string,
    topic: string,
    deviceGrantSessionKey?: string,
  ): WatchBranchToolRuntime | undefined {
    const manager = this.watchBranchManager;
    if (!manager) return undefined;
    const resolveWorkingDir = () => (
      this.runtime?.profile?.workingDirectory || process.cwd()
    );
    return {
      startOrUpdate: (input, workingDirectory) => manager.startOrUpdateBranch(
        {
          sessionKey,
          topic,
          workingDirectory: workingDirectory || resolveWorkingDir(),
          ...(deviceGrantSessionKey ? { deviceGrantSessionKey } : {}),
        },
        input,
      ),
      list: (includeRecent) => manager.listBranches(sessionKey, includeRecent),
      stop: (branchId, reason) => manager.stopBranch(sessionKey, branchId, reason),
      stopAll: (reason) => manager.stopAllForSession(sessionKey, (reason as any) || 'manual_stop'),
      beginParentTurn: (meta) => manager.beginParentTurn(sessionKey, meta),
      endParentTurn: (meta) => manager.endParentTurn(sessionKey, meta),
      recordParentToolEvent: (event) => manager.recordParentToolEvent(sessionKey, event),
      drainObservations: () => manager.drainSessionObservations(sessionKey),
      acknowledgeObservations: (observationIds) => manager.acknowledgeDeliveredObservations(sessionKey, observationIds),
      flushUnconsumedObservations: (options) => manager.flushUnconsumedObservationsForSession(sessionKey, options),
    };
  }

  private async recoverAndScheduleWatchBranches(): Promise<void> {
    if (!this.watchBranchManager || this.shuttingDown) return;
    if (!this.watchBranchStartupRecovered) {
      this.watchBranchStartupRecovered = true;
      const stats = await this.watchBranchManager.recoverOnStartup();
      if (stats.recoveredActive > 0 || stats.replayedNotifications > 0 || stats.reconciledBindings > 0) {
        Logger.info(
          `[CatsCompany] 启动恢复长周期 Watch Branch: active=${stats.recoveredActive}, replayed=${stats.replayedNotifications}, reconciled=${stats.reconciledBindings}`,
        );
      }
      return;
    }
    this.watchBranchManager.scheduleAllActive();
  }

  private async startLocalControlIfConfigured(): Promise<void> {
    if (this.localControlServer) return;
    let enabled = false;
    let port: number | undefined;
    let storeFilePath: string | undefined;
    let token: string | undefined;
    let tokenFilePath: string | undefined;
    let deferRetryMs: number | undefined;
    let maxDispatchAttempts: number | undefined;
    let maxDeferrals: number | undefined;
    const explicit = this.localControlConfig;
    try {
      const envCfg = resolveLocalControlEnvConfig();
      enabled = explicit
        ? (explicit.enabled !== false && typeof explicit.port === 'number')
        : envCfg.enabled;
      if (!enabled) return;
      port = explicit?.port ?? envCfg.port!;
      storeFilePath = explicit?.storeFilePath ?? envCfg.storeFilePath;
      token = explicit?.token ?? envCfg.token;
      tokenFilePath = explicit?.tokenFilePath ?? envCfg.tokenFilePath;
      deferRetryMs = explicit?.deferRetryMs ?? envCfg.deferRetryMs;
      maxDispatchAttempts = explicit?.maxDispatchAttempts ?? envCfg.maxDispatchAttempts;
      maxDeferrals = explicit?.maxDeferrals ?? envCfg.maxDeferrals;
    } catch (error: any) {
      Logger.warning(`[CatsCompany] 本地唤醒控制面配置无效，已跳过启动: ${error?.message || error}`);
      return;
    }

    try {
      const store = new WakeupStore({
        filePath: storeFilePath,
        ...(typeof maxDispatchAttempts === 'number' ? { maxDispatchAttempts } : {}),
        ...(typeof maxDeferrals === 'number' ? { maxDeferrals } : {}),
      });
      const dispatcher = this.createWakeupDispatcher(store, deferRetryMs);

      const server = new LocalControlServer({
        port: port!,
        store,
        token,
        tokenFilePath,
        validateBindingRoute: ({ sessionKey, topic }) => validateCatsCoWakeupRoute(sessionKey, topic, this.botUid),
        getSessionStatus: (sessionKey) => this.getLocalControlSessionStatus(sessionKey),
        getWatchBranchesSummary: (filter) => this.watchBranchManager?.getStore().buildLiveSummarySnapshot(undefined, filter) ?? null,
        onWakeupAccepted: (binding) => {
          if (!this.shuttingDown && this.connectorReady) {
            this.wakeupDispatcher?.scheduleSession(binding.sessionKey);
          }
        },
      });
      const addr = await server.start();
      this.wakeupStore = store;
      this.wakeupDispatcher = dispatcher;
      this.localControlServer = server;
      Logger.info(`[CatsCompany] 本地唤醒控制面已监听 http://${addr.host}:${addr.port}`);
    } catch (error: any) {
      this.wakeupStore = undefined;
      this.wakeupDispatcher = undefined;
      this.localControlServer = undefined;
      Logger.warning(
        `[CatsCompany] 本地唤醒控制面启动失败 (port=${port})，已降级关闭唤醒通道，不影响正常聊天连接: ${error?.message || error}`,
      );
    }
  }

  private async recoverAndScheduleExternalWakeups(): Promise<void> {
    if (!this.wakeupStore || !this.wakeupDispatcher || this.shuttingDown) return;
    if (!this.wakeupStartupRecovered) {
      this.wakeupStartupRecovered = true;
      const recovered = await this.wakeupStore.recoverInFlightOnStartup();
      if (recovered.recovered > 0 || recovered.failed > 0) {
        Logger.info(
          `[CatsCompany] 启动恢复外部唤醒队列: recovered=${recovered.recovered}, failed=${recovered.failed}`,
        );
      }
    }
    this.wakeupDispatcher.scheduleAllReady();
  }

  private async dispatchExternalWakeupRecord(record: WakeupInboxRecord): Promise<WakeupDispatchOutcome> {
    let shouldDrainUserQueue = false;
    const outcome = await this.runTrackedConversationWork<WakeupDispatchOutcome>(async () => {
      if (this.shuttingDown || !this.connectorReady) {
        return { status: 'deferred', reason: 'not_operational' };
      }
      const binding = this.wakeupStore?.getBinding(record.bindingId);
      if (!binding || binding.status !== 'active' || this.wakeupStore?.isBindingRevoked(record.bindingId)) {
        return { status: 'dropped_revoked', reason: 'binding_revoked' };
      }
      const routeError = validateCatsCoWakeupRoute(record.sessionKey, record.topic, this.botUid);
      if (routeError || binding.sessionKey !== record.sessionKey || binding.topic !== record.topic) {
        return { status: 'failed', error: routeError || 'binding_route_mismatch' };
      }
      const { sessionKey, topic } = record;
      if (
        this.sessionForkController?.isLocked(sessionKey)
        || (this.messageQueue?.get(sessionKey)?.length ?? 0) > 0
      ) {
        return { status: 'deferred', reason: 'session_blocked' };
      }

      const peeked = this.sessionManager.peek(sessionKey);
      if (peeked) {
        const preReadiness = peeked.getExternalWakeupReadiness();
        if (!preReadiness.admissible) {
          return { status: 'deferred', reason: preReadiness.deferReason || 'session_not_ready' };
        }
      }

      const existingSession = this.sessionManager.peek?.(sessionKey)
        ?? this.sessionManager.get?.(sessionKey)
        ?? undefined;
      const syncedSession = await this.prepareSessionForTurn(sessionKey, topic, existingSession);
      const session = syncedSession ?? this.sessionManager.getOrCreate(sessionKey);
      if (this.shuttingDown) {
        return { status: 'deferred', reason: 'not_operational' };
      }
      if (!this.tryReserveSessionExecution(sessionKey, session)) {
        return { status: 'deferred', reason: 'execution_reserved' };
      }

      const startStopGen = this.getSessionStopGeneration(sessionKey);
      const startClearGen = this.getSessionClearGeneration(sessionKey);
      let task: ActiveConversationTask | undefined;
      let stopTypingHeartbeat: (() => void) | undefined;
      let taskFinished = false;

      try {
        const readiness = session.getExternalWakeupReadiness();
        if (!readiness.admissible) {
          return { status: 'deferred', reason: readiness.deferReason || 'session_not_ready' };
        }

        const latestBinding = this.wakeupStore?.getBinding(record.bindingId);
        if (!latestBinding || latestBinding.status !== 'active' || this.wakeupStore?.isBindingRevoked(record.bindingId)) {
          return { status: 'dropped_revoked', reason: 'binding_revoked' };
        }

        // Crash-idempotency guard: if a previous process crashed after persisting this
        // wakeup turn into durable session history but before marking the inbox delivered,
        // settle the inbox record without re-executing the model/tools.
        if (session.hasPersistedWakeupRecord?.(record.id)) {
          Logger.info(`[${sessionKey}] 外部唤醒记录 ${record.id} 已持久化于会话历史，跳过重复执行`);
          return { status: 'delivered' };
        }

        task = this.beginConversationTask(sessionKey, topic);
        if (!task) {
          return { status: 'deferred', reason: 'shutting_down' };
        }
        task.skipInterruptedTurnRecovery = true;
        stopTypingHeartbeat = this.startTypingHeartbeat(topic);

        const callbacks = this.buildSessionCallbacks(topic, {
          sessionKey,
          clearGeneration: startClearGen,
        });
        const wakeupBranchId = typeof record.metadata?.branch_id === 'string'
          ? record.metadata.branch_id.trim()
          : undefined;
        const rawWakeupGrantKey = typeof record.metadata?.device_grant_session_key === 'string'
          ? record.metadata.device_grant_session_key.trim()
          : undefined;
        let verifiedWakeupGrantKey = rawWakeupGrantKey;
        if (record.source === 'watch_branch' && wakeupBranchId && this.watchBranchManager) {
          const stored = this.watchBranchManager.getStore().get(wakeupBranchId);
          if (stored) {
            verifiedWakeupGrantKey = (
              stored.sessionKey === sessionKey
              && stored.topic === topic
              && stored.deviceGrantSessionKey
              && (!rawWakeupGrantKey || stored.deviceGrantSessionKey === rawWakeupGrantKey)
            ) ? stored.deviceGrantSessionKey : undefined;
          }
        }
        const watchBranchDeviceContext = record.source === 'watch_branch'
          ? await this.resolveWakeupDeviceContextForWatchBranch(
              sessionKey,
              topic,
              verifiedWakeupGrantKey,
              wakeupBranchId,
            )
          : undefined;
        const preTurnBinding = this.wakeupStore?.getBinding(record.bindingId);
        if (
          this.shuttingDown
          || !preTurnBinding
          || preTurnBinding.status !== 'active'
          || this.wakeupStore?.isBindingRevoked(record.bindingId)
          || startStopGen !== this.getSessionStopGeneration(sessionKey)
          || startClearGen !== this.getSessionClearGeneration(sessionKey)
        ) {
          this.finishConversationTask(sessionKey, task, {
            state: 'cancelled',
            summary: '外部唤醒在进入回合前因会话已停止或清空而丢弃',
          }, { preserveInterruptedTurn: true });
          taskFinished = true;
          return { status: 'dropped_revoked', reason: 'invalidated_before_turn' };
        }
        const wakeupResult = await session.handleExternalWakeup(record.prompt, {
          source: record.source,
          wakeupRecordId: record.id,
          callbacks,
          channel: this.buildChannel(topic, { sessionKey }),
          localDeviceGrant: this.localDeviceGrant,
          currentUserApprovalInputs: null,
          watchBranchRuntime: this.buildWatchBranchToolRuntime(
            sessionKey,
            topic,
            record.source === 'watch_branch' ? verifiedWakeupGrantKey : undefined,
          ),
          ...(watchBranchDeviceContext
            ? {
                executionScope: watchBranchDeviceContext.executionScope,
                deviceGrants: watchBranchDeviceContext.deviceGrants,
                ...(watchBranchDeviceContext.deviceSelection ? { deviceSelection: watchBranchDeviceContext.deviceSelection } : {}),
                ...(watchBranchDeviceContext.targetRoutes ? { targetRoutes: watchBranchDeviceContext.targetRoutes } : {}),
                deviceRpc: watchBranchDeviceContext.deviceRpc,
                thinToolRpc: watchBranchDeviceContext.thinToolRpc,
              }
            : {}),
        });

        if (wakeupResult.status === 'deferred_busy' || wakeupResult.status === 'deferred_paused') {
          this.finishConversationTask(sessionKey, task, {
            state: 'cancelled',
            summary: '外部唤醒已延后等待会话空闲',
          }, { preserveInterruptedTurn: true });
          taskFinished = true;
          return { status: 'deferred', reason: wakeupResult.reason };
        }

        const postBinding = this.wakeupStore?.getBinding(record.bindingId);
        const invalidated = !postBinding
          || postBinding.status !== 'active'
          || this.wakeupStore?.isBindingRevoked(record.bindingId)
          || startStopGen !== this.getSessionStopGeneration(sessionKey)
          || startClearGen !== this.getSessionClearGeneration(sessionKey);
        if (invalidated) {
          this.finishConversationTask(sessionKey, task, {
            state: 'cancelled',
            summary: '外部唤醒因会话已停止或清空而丢弃',
          }, { preserveInterruptedTurn: true });
          taskFinished = true;
          return { status: 'dropped_revoked', reason: 'invalidated_during_turn' };
        }

        if (this.shuttingDown) {
          this.finishConversationTask(sessionKey, task, {
            state: 'stale',
            summary: 'Agent 正在重启，外部唤醒将自动重试',
          }, { preserveInterruptedTurn: true });
          taskFinished = true;
          return { status: 'deferred', reason: 'shutting_down' };
        }

        const result = wakeupResult.result;
        const wantsReply = result.visibleToUser !== false && Boolean(result.text && result.text.trim());
        let replyDelivered = !wantsReply;
        let replySendError: string | undefined;
        if (wantsReply) {
          try {
            await this.sender.reply(topic, result.text);
            replyDelivered = true;
          } catch (sendErr: any) {
            replySendError = sendErr?.message || String(sendErr);
            Logger.warning(`[${sessionKey}] 外部唤醒回复发送失败: ${replySendError}`);
          }
        }
        const status = replySendError
          ? { state: 'failed' as const, summary: '外部唤醒回复发送失败', error: replySendError }
          : this.taskStatusForResult(result, replyDelivered);
        // External wakeup completion must never clear an unrelated user turn's interrupted marker.
        this.finishConversationTask(sessionKey, task, status, { preserveInterruptedTurn: true });
        taskFinished = true;

        if (result.contextPersistenceFailed) {
          return { status: 'failed', error: 'context_persistence_failed' };
        }
        if (result.taskOutcome === 'cancelled') {
          return { status: 'dropped_revoked', reason: 'turn_cancelled' };
        }
        if (result.taskOutcome === 'failed') {
          return { status: 'failed', error: 'turn_failed' };
        }
        if (replySendError) {
          return { status: 'failed', error: `reply_delivery_failed:${replySendError}` };
        }
        return { status: 'delivered' };
      } catch (error: any) {
        if (task && !taskFinished) {
          this.finishConversationTask(sessionKey, task, {
            state: 'failed',
            summary: '外部唤醒执行失败',
            error: error?.message || String(error),
          }, { preserveInterruptedTurn: true });
          taskFinished = true;
        }
        return { status: 'failed', error: error?.message || String(error) };
      } finally {
        stopTypingHeartbeat?.();
        if (task && !taskFinished) {
          this.finishConversationTask(sessionKey, task, {
            state: 'failed',
            summary: '外部唤醒异常中止',
          }, { preserveInterruptedTurn: true });
        }
        this.releaseSessionExecution(sessionKey, { fromExternalWakeup: true });
        shouldDrainUserQueue = !this.shuttingDown && (this.messageQueue?.get(sessionKey)?.length ?? 0) > 0;
      }
    });

    if (shouldDrainUserQueue && !this.shuttingDown) {
      await this.drainMessageQueue(record.sessionKey).catch((error: any) => {
        Logger.warning(`[${record.sessionKey}] 外部唤醒结束后排空用户队列失败: ${error?.message || error}`);
      });
    }

    return outcome ?? { status: 'deferred', reason: 'shutting_down' };
  }

  /**
   * 停止机器人
   */
  async destroy(): Promise<void> {
    if (this.shuttingDown) return;
    this.shuttingDown = true;
    this.connectorReady = false;
    // 先停止长周期 Watch Branch、本地唤醒控制面与调度器，拒绝新外部唤醒进入后再排空在飞任务。
    this.clearAllSessionWatchDeviceContexts();
    const watchBranchClosePromise = this.watchBranchManager?.destroy(2000).catch((error: any) => {
      Logger.warning(`关闭长周期 Watch Branch 管理器失败: ${error?.message || error}`);
    });
    this.wakeupDispatcher?.stop();
    const controlClosePromise = this.localControlServer?.close().catch((error: any) => {
      Logger.warning(`关闭本地唤醒控制面失败: ${error?.message || error}`);
    });
    this.localControlServer = undefined;
    this.stopDeviceRegistrationRefresh();
    // 原子停止：在第一个 await 之前显式取消排队用户工作、子任务批量定时器与云恢复，
    // 保证 shutdown 开始后 drainMessageQueue / beginConversationTask 不再消费或新建任务。
    this.pendingAttachments.clear();
    this.messageQueue.clear();
    this.sessionExecutionReservations?.clear();
    this.sessionClearGenerations?.clear();
    for (const controller of this.cloudSessionRestoreAbortControllers?.values() ?? []) controller.abort();
    this.cloudSessionRestoreAbortControllers?.clear();
    this.subAgentEventRoutes.clear();
    for (const batch of this.subAgentCompletionBatches.values()) {
      if (batch.timer) clearTimeout(batch.timer);
    }
    this.subAgentCompletionBatches.clear();
    // Interrupt every busy session before quiescing. requestInterrupt() aborts
    // the session's active model turn (AbortController), so an in-flight
    // handleMessage / handleRuntimeObservation returns a cancellation instead of
    // running past the 3s quiesce budget and delivering side effects after the
    // connector is gone (review 2026-08-05).
    (this.sessionManager as any)?.interruptAll?.('connector shutdown');
    // Quiesce in-flight handlers so pre-turn awaits (attachment download /
    // cloud restore / hydration) that resume after shutdown cannot start the
    // model (review 2026-08-05).
    await this.waitForActiveHandlersToQuiesce();
    await watchBranchClosePromise;
    await this.wakeupDispatcher?.waitForIdle(1500);
    await controlClosePromise;
    await this.wakeupStore?.flush().catch(() => undefined);
    // Stop any still-running sub-agents up front. Their own model turns do not
    // pass through runTrackedConversationWork (they run inside the agent
    // session), so an active sub-agent could otherwise keep calling the model
    // during the destroy window until sessionManager.destroy() cascades a stop.
    SubAgentManager.getInstance().shutdown('connector shutdown');
    await this.sessionManager.destroy();
    await this.finishActiveConversationTasksForShutdown();
    this.bot.disconnect();
    // 兜底重扫：在飞 handler quiesce 后再扫一次，捕获 snapshot 之后才注册的孤儿任务（幂等）。
    for (const [sessionKey, task] of Array.from(this.activeConversationTasks.entries())) {
      this.finishConversationTask(sessionKey, task, {
        state: 'stale',
        summary: 'Agent 正在重启，本次任务已自动中止，可重新发送',
        error: 'connector shutdown before terminal task status',
      }, { preserveInterruptedTurn: !task.skipInterruptedTurnRecovery });
      if (!task.skipInterruptedTurnRecovery) {
        this.markInterruptedTurn(sessionKey, task.topic, this.shutdownInterruptReason(), task.deviceContext);
      }
    }
    Logger.info('CatsCo agent 已停止');
  }

  /**
   * Waits (with a bounded timeout) for in-flight message handlers to finish so
   * destroy() can take a final snapshot after pre-turn awaits have quiesced.
   */
  private async waitForActiveHandlersToQuiesce(timeoutMs = 3000): Promise<void> {
    if (this.activeMessageHandlers <= 0) return;
    const deadline = Date.now() + timeoutMs;
    while (this.activeMessageHandlers > 0 && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
  }

  /**
   * Runs a unit of conversation work under the shutdown fence and the shared
   * in-flight handler count, so destroy() both fences new work and quiesces
   * work that already started. Every path that can start a model turn (user
   * turns, queued drains, sub-agent completion feedback and completion-batch
   * flushes) must enter through here; destroy() waits for this counter.
   */
  private async runTrackedConversationWork<T>(work: () => Promise<T>): Promise<T | undefined> {
    // Shutdown fence: no new model work may start after destroy() begins.
    if (this.shuttingDown) return undefined;
    this.activeMessageHandlers += 1;
    try {
      return await work();
    } finally {
      this.activeMessageHandlers = Math.max(0, this.activeMessageHandlers - 1);
    }
  }

  private enqueuePendingAttachment(sessionKey: string, attachment: PendingAttachment): number {
    const queue = this.pendingAttachments.get(sessionKey) ?? [];
    queue.push(attachment);
    const trimmed = queue.slice(-5);
    this.pendingAttachments.set(sessionKey, trimmed);
    return trimmed.length;
  }

  private consumePendingAttachments(sessionKey: string): PendingAttachment[] {
    const queue = this.pendingAttachments.get(sessionKey) ?? [];
    this.pendingAttachments.delete(sessionKey);
    return queue;
  }

  private collectLocalFileGrants(attachments: PendingAttachment[]): ScopedLocalFileGrant[] {
    return attachments
      .map(attachment => attachment.localFileGrant)
      .filter((grant): grant is ScopedLocalFileGrant => Boolean(grant));
  }

  private async buildMultimodalMessage(text: string, attachments: PendingAttachment[]): Promise<import('../types').ContentBlock[]> {
    const { createImageBlock } = require('../utils/image-utils');
    const blocks: import('../types').ContentBlock[] = [];
    const config = ConfigManager.getConfigReadonly();
    const visionState = await resolvePrimaryModelVisionCapability(config);
    const primaryModelCanSeeImages = visionState === 'supported';
    const modelName = config.model || 'unknown';
    const currentImageRefs: string[] = [];

    if (text) {
      blocks.push({ type: 'text', text });
    }

    for (const att of attachments) {
      const attachmentReference = this.formatAttachmentReferenceForModel(att);
      if (att.type === 'image') {
        if (!primaryModelCanSeeImages) {
          currentImageRefs.push(attachmentReference);
          continue;
        }

        blocks.push({ type: 'text', text: attachmentReference });
        const imgBlock = await createImageBlock(att.localPath);
        const logFile = formatPathForLog(att.localPath || att.fileName);
        if (imgBlock) {
          blocks.push({
            ...imgBlock,
            filePath: att.localPath || `[CatsCo attachment: ${att.fileName}]`,
          } as any);
          Logger.info(`[CatsCo] vision_direct model=${modelName} file=${logFile} bytes_base64=${((imgBlock as any).source as any)?.data?.length || 0}`);
        } else {
          currentImageRefs.push(attachmentReference);
          Logger.warning(`[CatsCo] vision_fallback_read_file model=${modelName} file=${logFile} reason=image_block_create_failed`);
        }
      } else {
        blocks.push({ type: 'text', text: attachmentReference });
      }
    }

    Logger.info(`[多模态] 构建完成，共 ${blocks.length} 个块: ${blocks.map(b => b.type).join(', ')}`);
    if (currentImageRefs.length > 0) {
      blocks.push({
          type: 'text',
          text: [
            '[Current user turn contains image attachments]',
            'The primary model cannot directly inspect image pixels in this runtime.',
            'If the user request depends on image content, call read_file with file_path set to the local cache path below.',
            'Use the local cache path shown here. Do not use old tmp/downloads paths, old image URLs, old filenames, or prior image descriptions.',
            currentImageRefs.join('\n\n'),
          ].join('\n'),
        });
      Logger.info(`[CatsCo] vision_fallback_read_file model=${modelName} images=${currentImageRefs.length} reason=${primaryModelCanSeeImages ? 'image_block_create_failed' : visionState === 'unsupported' ? 'model_not_vision_capable' : 'model_capability_unknown'}`);
    }

    return blocks;
  }

  private formatAttachmentReferenceForModel(attachment: PendingAttachment): string {
    const label = attachment.type === 'image' ? '图片' : '文件';
    return [
      `[${label}] ${attachment.fileName}`,
      `本地缓存路径: ${attachment.localPath}`,
      '读取方式: 如需查看该附件，调用 read_file，file_path 使用上面的本地缓存路径。',
    ].join('\n');
  }

  private formatAttachmentContext(attachments: PendingAttachment[]): string {
    const lines = attachments.map((attachment, index) => {
      return `[附件${index + 1}]\n${this.formatAttachmentReferenceForModel(attachment)}`;
    });
    return `[用户已上传附件]\n${lines.join('\n')}`;
  }

  private buildAttachmentOnlyPrompt(attachments: PendingAttachment[]): string {
    return [
      '[用户仅上传了附件，暂未给出明确任务]',
      '[当前会话是 CatsCo 聊天：给用户可见的文本会自动发送；如需发送文件，使用当前可用的发送文件工具]',
      '请你先判断最合理的下一步，不要默认进入任何特定 skill（例如 paper-analysis）。',
      '如果任务不明确，先提出一个最小澄清问题；如果任务足够明确，再自行执行。',
      this.formatAttachmentContext(attachments),
    ].join('\n');
  }

}
