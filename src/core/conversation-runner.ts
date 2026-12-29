import { ecsReceiptSendFileBlock } from '../catscompany/ecs-receipt-turn';
import { softwareDisplayInput, softwareHistorySummary } from '../catscompany/ecs-software';
import { checkCreditTask, currentCreditTask, isManualCreditResume } from './credit-task-runtime';
import { randomUUID } from 'crypto';
import { isDeepStrictEqual } from 'node:util';
import type { SessionTranscriptEvent } from '../utils/session-log-schema';
import { sessionTranscriptContent, sessionToolTranscriptContent } from '../utils/session-transcript-content';
import { setTimeout as abortableDelay } from 'node:timers/promises';
import { DeviceGrantLease, DEVICE_GRANT_HEARTBEAT_MS } from './device-grant-lease';
import { Message, ContentBlock, ChatConfig, ChatResponse } from '../types';
import type { ScopedDeviceGrant, ScopedDeviceSelection, ScopedLocalFileGrant } from '../types/session-identity';
import type { CurrentUserApprovalInput, GroupRosterEntry, TargetRoutes } from '../types/tool';
import { AIService } from '../utils/ai-service';
import { ToolCall, ToolDefinition, ToolExecutionContext, ToolExecutor, ToolResult, ToolTranscriptMode } from '../types/tool';
import { AIRequestOptions, StreamCallbacks, StreamRetryInfo } from '../providers/provider';
import { Logger } from '../utils/logger';
import { isRateLimitErrorCode } from '../utils/rate-limit-error';
import { MetricsCollector } from '../utils/metrics';
import {
  CHECKPOINT_COMPACTION_COMPLETE_MESSAGE,
  CHECKPOINT_COMPACTION_ERROR_MESSAGE,
  CHECKPOINT_COMPACTION_START_MESSAGE,
  CheckpointPersistenceError,
  splitDurableAndTransient,
  type CheckpointCompactionCoordinator,
} from './checkpoint-compaction';
import { estimateMessagesTokens, estimateToolsTokens } from './token-estimator';
import {
  buildExplicitPlanRequestHintIfUseful,
  buildInitialDecisionHintIfUseful,
  buildPerTurnRunnerHint,
  buildPlanSoftNudge,
  buildSubagentSoftNudge,
  nextPlanNudgeToolCount,
  nextSubagentNudgeToolCount,
  PLAN_TOOL_NAME,
  RECORD_DECISION_TOOL_NAME,
  shouldAddPlanSoftNudge,
  shouldAddSubagentSoftNudge,
  SUBAGENT_TOOL_NAME,
  TRANSIENT_RUNNER_HINT_PREFIX,
} from './runner-orchestration-policy';
import {
  TRANSIENT_RUNTIME_CONTEXT_PREFIX,
  buildRuntimeContextMessage,
  isLegacyArtifactObservationMessage,
} from './runtime-context-builder';
import { buildPendingUserInputBoundaryMessage } from './pending-user-input-boundary';
import { mergeSkillConnectorGrants } from '../catscompany/skill-connector-grants';
import {
  TRANSIENT_CURRENT_DIRECTORY_PREFIX,
  buildTransientEnvironmentHint,
} from './transient-environment';
import { resolveProviderTransientPolicy } from './transient-injection-policy';
import { buildSidebarArtifactHint, type SidebarArtifactHint } from './sidebar-artifact-hint';
import { calculateSummaryBudgetTokens, resolveModelPromptBudgetTokens } from '../utils/model-context-window';
import { MODEL_IMAGE_SAFETY_MESSAGE, isModelImageSafetyError } from '../utils/model-error-classifier';
import { formatProviderErrorForLog } from '../utils/provider-error-log-sanitizer';
import { renderRequiredDefaultPromptFile } from '../utils/prompt-template';
import { PromptTraceLogger } from '../utils/prompt-trace-logger';
import { ContextDebugLogger } from '../utils/context-debug-logger';
import { CacheTraceObserver, type CacheTraceSink } from '../observability/cache-trace';
import {
  isActivityCancellationError,
  UNKNOWN_ACTIVITY_TOOL_NAME,
  type SessionActivityToolOutcome,
  type TurnActivityObserver,
} from '../observability/session-activity';
import { resolveToolName } from '../tools/tool-manager';
import { PathResolver } from '../utils/path-resolver';
import {
  restoreProviderReplayToolCalls,
  stripAssistantArtifactsFromMessages,
  stripAssistantTranscriptArtifacts,
} from '../utils/transcript-artifacts';
import { hasToolTargetContext, prependToolTargetContext } from '../tools/tool-target-context';
import {
  hasEmbeddedImagePayload,
  normalizeEmbeddedImageToolContent,
} from '../tools/embedded-image';
import { createImageBlock } from '../utils/image-utils';
import { isPrimaryModelVisionCapable } from '../utils/model-capabilities';
import {
  buildSyntheticObservationLifecycleEvent,
  buildSyntheticObservationMessages,
  describeSyntheticObservationForLog,
  SyntheticObservation,
  type WikiInjectionDisplay,
} from './synthetic-observation';
import * as fs from 'fs';
import * as path from 'path';

function contentToString(content: string | ContentBlock[] | null): string {
  if (!content) return '';
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '[图片]';
  return content.map(block => block.type === 'text' ? block.text : '[图片]').join('');
}

const TOOL_NAME_ALIASES: Record<string, string> = {
  Bash: 'execute_shell',
  bash: 'execute_shell',
  Shell: 'execute_shell',
  shell: 'execute_shell',
  execute_bash: 'execute_shell',
};

function normalizeToolName(name: string): string {
  return TOOL_NAME_ALIASES[name] ?? name;
}

function sameToolArguments(a: string, b: string): boolean {
  try { return isDeepStrictEqual(JSON.parse(a), JSON.parse(b)); }
  catch { return a === b; }
}

const MIN_MESSAGE_BUDGET = 2000;
const OVERFLOW_REDUCTION_RATIO = 0.6;
const MAX_EMPTY_MAX_TOKEN_RECOVERIES = 1;
const EMPTY_MAX_TOKENS_MESSAGE = '模型这轮输出达到了 max_tokens 上限，但没有生成可见回复或工具调用。已保留当前上下文；请回复“继续”，我会从刚才的位置继续推进。';
const REPLAY_ARTIFACT_ONLY_MESSAGE = '模型工具调用回放异常，这轮没有生成可见回复。上下文已保留；你可以直接说“继续”，我会从这里接上。';
export const PROMPT_BUDGET_TRIM_MESSAGE = '当前上下文超过模型窗口，已裁剪较早的历史内容以继续处理。';
export const PROMPT_TOOLS_DISABLED_MESSAGE = '当前模型上下文不足以加载全部工具，本轮已先按纯文本继续处理。';
const MAX_VISIBLE_TOOL_PRELUDE_CHARS = 180;
const MAX_VISIBLE_TOOL_PRELUDE_LINES = 3;

const TOOL_PRELUDE_INTERNAL_PATTERNS = [
  /\bmemory\b/i,
  /\bobservation\b/i,
  /\bsynthetic\b/i,
  /\bdebug\b/i,
  /\bdbg\b/i,
  /\bFAIL\b/,
  /\bfail(?:ed|ing|s)?\b/i,
  /\bpass(?:ed|ing|es)?\b/i,
  /\bactual=/i,
  /\bexpected=/i,
  /\b\d+\s*\/\s*\d+\b/,
  /根因|原因|问题|诊断|bug|报错|错误|异常|失败|断言|调试|正则|期望|实际|可能是|应该|测试要求|代码块被切|硬切|贪心/,
];

const TOOL_PRELUDE_PROGRESS_PATTERN =
  /^(?:先|我先|开始|准备|正在|继续|建|创建|写|生成|跑|执行|检查|验证|清理|上传|发送|重试|修复|已|完成|稍等|马上|接着)[^：:\n`]{0,160}(?:[。！？.!?]|$)/;

/**
 * 对话运行回调
 */
export interface RunnerCallbacks {
  onWikiInjection?: (injection: WikiInjectionDisplay) => void;
  /** Called right after a model request containing synthetic observations succeeds. */
  onSyntheticObservationsDelivered?: (observationIds: string[]) => void | Promise<void>;
  /** 流式文本片段 */
  onText?: (text: string) => void;
  /** 模型在工具调用前给出的用户可见中途文本 */
  onAssistantText?: (text: string) => void | Promise<void>;
  /** 运行状态提示，例如压缩、裁剪、工具不可用 */
  onThinking?: (thinking: string) => void;
  /** 工具开始执行 */
  onToolStart?: (name: string, toolUseId: string, input: any) => void;
  /** 工具执行完成 */
  onToolEnd?: (name: string, toolUseId: string, result: string) => void;
  /** 需要显示工具输出（如 task_planner） */
  onToolDisplay?: (name: string, content: string) => void;
  /** 重试通知 */
  onRetry?: (attempt: number, maxRetries: number, info?: StreamRetryInfo) => void | Promise<void>;
}

/**
 * 对话运行结果
 */
export interface RunResult {
  /** 最终文本回复 */
  response: string;
  /** 最终文本是否代表用户可见输出 */
  finalResponseVisible: boolean;
  /** session 消息列表 */
  messages: Message[];
  /** 本次 run() 期间新增的消息（不含最终纯文本回复） */
  newMessages: Message[];
}

export interface PendingUserInput {
  content: string | ContentBlock[];
  transcriptInputIds?: string[];
  /** Restore a dequeued batch when cancellation wins the asynchronous handoff. */
  onRejected?: () => void;
  /** Rechecks a run-scoped input after the next model step passes its credit gate. */
  canConsume?: () => boolean;
  /** Runs after a gated input is added to the model context. */
  onConsumed?: () => void;
  currentUserApprovalInputs?: CurrentUserApprovalInput[] | null;
  /** Replaces the current turn's short-lived Artifact context ref when present, including explicit undefined. */
  artifactContextRef?: string;
  skillConnectorGrants?: import('../types/session-identity').SkillConnectorGrant[];
  /** Latest complete device authorization list for this scope. [] clears it; undefined means no update. */
  deviceGrants?: ScopedDeviceGrant[];
  deviceSelection?: ScopedDeviceSelection;
  targetRoutes?: TargetRoutes;
  localFileGrants?: ScopedLocalFileGrant[];
}

export type PendingUserInputProvider = () =>
  | string
  | ContentBlock[]
  | PendingUserInput
  | null
  | undefined
  | Promise<string | ContentBlock[] | PendingUserInput | null | undefined>;

/** Takes a text correction for the current run without reading the ordinary queue. */
export interface TaskFollowupProvider {
  (): PendingUserInput | null | undefined;
  close?: () => void;
}

function isPendingUserInput(value: string | ContentBlock[] | PendingUserInput): value is PendingUserInput {
  return Boolean(value)
    && typeof value === 'object'
    && !Array.isArray(value)
    && 'content' in value;
}

export type SyntheticObservationProvider = (progressMessages: readonly Message[]) => SyntheticObservation[];
export type RuntimeTransientProvider = () => Message[];

interface ToolExecutionRecord {
  toolCall: ToolCall;
  toolName: string;
  toolContent: string | ContentBlock[];
  result: ToolResult;
  newMessages?: Message[];
}

/** Result of executing one tool call, including its batch-level signals. */
interface ToolExecutionOutcome {
  record: ToolExecutionRecord;
  /** The tool asked to end the turn after this call (finish/pause semantics). */
  pause: boolean;
  /** The call completed an outbound message/file delivery for this run. */
  deliveredOutbound: boolean;
}

/** ConversationRunner 构造选项 */
export interface RunnerOptions {
  onTranscript?: (event: SessionTranscriptEvent) => { event_id: string; timestamp: string } | void;
  /** Optional safety cap for autonomous tool loops. Undefined means no runner-level cap. */
  maxTurns?: number;
  maxContextTokens?: number;
  /** false 时用 aiService.chat() 代替 chatStream()（默认 true） */
  stream?: boolean;
  /** 供 agent 检查 stop 状态，返回 false 时提前退出循环 */
  shouldContinue?: () => boolean;
  /** True when the caller wants the model turn to update state/history but never auto-send a final message. */
  suppressFinalResponse?: boolean;
  /** 透传给 ToolExecutor 的执行上下文（session/run/surface 等） */
  toolExecutionContext?: Partial<ToolExecutionContext>;
  /** Pulls user messages that arrived while the current run was busy. */
  pendingUserInputProvider?: PendingUserInputProvider;
  taskFollowupProvider?: TaskFollowupProvider;
  sidebarArtifactHint?: SidebarArtifactHint;
  /** Non-blocking runtime observations produced by sidecar branches. */
  syntheticObservationProvider?: SyntheticObservationProvider;
  /** Non-durable runtime system context produced by sidecar branches. */
  runtimeTransientProvider?: RuntimeTransientProvider;
  /** Internal id that ties all messages created by one externally visible user turn together. */
  episodeId?: string;
  /** Main-Agent-only continuation compaction. Branch and subagent runners omit it. */
  checkpointCompactionCoordinator?: CheckpointCompactionCoordinator;
  /** Persists a successful continuation checkpoint before execution resumes. */
  onCompactionCheckpoint?: (messages: Message[]) => void | Promise<void>;
  /** Coordinates an asynchronous checkpoint only after a complete tool batch. */
  onCheckpointCandidateBoundary?: (
    messages: Message[],
    tools?: ToolDefinition[],
    promptOverheadTokens?: number,
    finalizeOnly?: boolean,
  ) => Message[] | Promise<Message[]>;
  /** Rejects a provider request when the complete provider prompt remains over budget. */
  beforeModelRequest?: (
    messages: Message[],
    tools: ToolDefinition[],
    promptOverheadTokens?: number,
  ) => void | Promise<void>;
  /** Best-effort observer. Its result never participates in reply control flow. */
  cacheTraceSink?: CacheTraceSink;
  /**
   * Main-Agent-only opt-in structured activity observer.
   * Autonomous branch and subagent runners omit this so activity stays scoped
   * to the primary turn.
   */
  activityObserver?: TurnActivityObserver;
  /**
   * Execute multiple tool calls emitted in one assistant turn concurrently
   * instead of serially. Opt-in for autonomous branches whose tools are
   * read-only and independent; results are mapped back to their tool_use ids
   * in request order regardless of completion order. Default false.
   */
  parallelToolExecution?: boolean;
  metrics?: MetricsCollector;
}

/**
 * 重新落位 transient runtime context 块。
 *
 * 这份文本每轮都会重建（设备授权、群成员名单、本机资源等），但多数时候内容
 * 完全没变。旧实现是无条件"删掉旧的那份、再追加到末尾"：内容不变也要动一次
 * 位置，等于每轮重新洗一遍尾部前缀，这一段永远进不了缓存。这里改成内容相同
 * 就原位保留，只在真变化时才搬动。
 *
 * 只做位置决策：不改写内容，也不减少任何给模型的信息。
 */
export function refreshTransientRuntimeContext(
  messages: Message[],
  next: Message | null,
): void {
  // 旧版 artifact observation 与本次刷新无关，始终清掉（保持原行为）。
  for (let index = messages.length - 1; index >= 0; index--) {
    if (isLegacyArtifactObservationMessage(messages[index])) messages.splice(index, 1);
  }

  // 只保留最后一份 runtime context，多余的历史副本去掉。
  let keptIndex = -1;
  for (let index = messages.length - 1; index >= 0; index--) {
    const message = messages[index];
    if (message.role !== 'system' || typeof message.content !== 'string') continue;
    if (!message.content.startsWith(TRANSIENT_RUNTIME_CONTEXT_PREFIX)) continue;
    if (keptIndex === -1) {
      keptIndex = index;
    } else {
      messages.splice(index, 1);
      // 删除更靠前的副本会让保留项整体前移，索引要跟着调整
      if (index < keptIndex) keptIndex -= 1;
    }
  }

  const nextContent = next && typeof next.content === 'string' ? next.content : null;
  if (keptIndex >= 0 && nextContent !== null) {
    const current = messages[keptIndex];
    if (typeof current.content === 'string' && current.content === nextContent) {
      return; // 内容一致：原位保留，避免尾部重排
    }
  }

  if (keptIndex >= 0) messages.splice(keptIndex, 1);
  if (next) messages.push(next);
}

/**
 * ConversationRunner - 核心对话循环
 *
 * 封装 "发送消息 → 检查工具调用 → 执行工具 → 回传结果 → 继续推理" 的循环。
 * 依赖 ToolExecutor 抽象，同时支持 ToolManager（主会话）和 AgentToolExecutor（子 agent）。
 */
export class ConversationRunner {
  private stream: boolean;
  private shouldContinue?: () => boolean;
  private toolExecutionContext?: Partial<ToolExecutionContext>;
  private readonly inheritedTargetResolutionState?: object;
  private maxPromptTokens: number;
  private maxTurns?: number;
  private sessionLabel: string;
  private pendingUserInputProvider?: PendingUserInputProvider;
  private taskFollowupProvider?: TaskFollowupProvider;
  private sidebarArtifactMessage?: Message;
  private readonly sidebarArtifactTokens: number;
  private stagedPendingInput?: PendingUserInput;
  private stagedTaskFollowup?: PendingUserInput;
  private readonly onTranscript?: (event: SessionTranscriptEvent) => { event_id: string; timestamp: string } | void;
  private promptTraceLogger: PromptTraceLogger;
  private cacheTraceSink?: CacheTraceSink;
  private readonly activityObserver?: TurnActivityObserver;
  private syntheticObservationProvider?: SyntheticObservationProvider;
  private runtimeTransientProvider?: RuntimeTransientProvider;
  private episodeId?: string;
  private suppressFinalResponse: boolean;
  private parallelToolExecution: boolean;
  private checkpointCompactionCoordinator?: CheckpointCompactionCoordinator;
  private onCompactionCheckpoint?: (messages: Message[]) => void | Promise<void>;
  private onCheckpointCandidateBoundary?: (
    messages: Message[],
    tools?: ToolDefinition[],
    promptOverheadTokens?: number,
    finalizeOnly?: boolean,
  ) => Message[] | Promise<Message[]>;
  private beforeModelRequest?: (
    messages: Message[],
    tools: ToolDefinition[],
    promptOverheadTokens?: number,
  ) => void | Promise<void>;
  private metrics: MetricsCollector;

  /** 截断字符串用于日志输出，避免日志过大 */
  private static truncateForLog(text: any, maxLen = 200): string {
    if (!text) return '(empty)';
    if (typeof text !== 'string') {
      text = JSON.stringify(text);
    }
    const oneLine = text.replace(/\n/g, '\\n');
    if (oneLine.length <= maxLen) return oneLine;
    return oneLine.slice(0, maxLen) + `...(${text.length}字符)`;
  }

  constructor(
    private aiService: AIService,
    private toolExecutor: ToolExecutor,
    options?: RunnerOptions,
  ) {
    this.stream = options?.stream ?? true;
    this.shouldContinue = options?.shouldContinue;
    this.onTranscript = options?.onTranscript;
    this.toolExecutionContext = options?.toolExecutionContext;
    this.inheritedTargetResolutionState = options?.toolExecutionContext?.targetResolutionState;
    this.pendingUserInputProvider = options?.pendingUserInputProvider;
    this.taskFollowupProvider = options?.taskFollowupProvider;
    this.sidebarArtifactMessage = options?.sidebarArtifactHint && buildSidebarArtifactHint(options.sidebarArtifactHint);
    this.sidebarArtifactTokens = this.sidebarArtifactMessage ? estimateMessagesTokens([this.sidebarArtifactMessage]) : 0;
    this.syntheticObservationProvider = options?.syntheticObservationProvider;
    this.runtimeTransientProvider = options?.runtimeTransientProvider;
    this.episodeId = options?.episodeId;
    this.checkpointCompactionCoordinator = options?.checkpointCompactionCoordinator;
    this.onCompactionCheckpoint = options?.onCompactionCheckpoint;
    this.onCheckpointCandidateBoundary = options?.onCheckpointCandidateBoundary;
    this.beforeModelRequest = options?.beforeModelRequest;
    this.maxTurns = options?.maxTurns;
    this.suppressFinalResponse = options?.suppressFinalResponse === true;
    this.parallelToolExecution = options?.parallelToolExecution === true;
    this.metrics = options?.metrics ?? new MetricsCollector();
    this.activityObserver = options?.activityObserver;

    this.maxPromptTokens = this.resolvePromptBudget(options?.maxContextTokens);
    this.sessionLabel = this.toolExecutionContext?.sessionId
      ? `${this.toolExecutionContext.sessionId} `
      : '';
    this.promptTraceLogger = new PromptTraceLogger({
      sessionId: this.toolExecutionContext?.sessionId,
      surface: this.toolExecutionContext?.surface,
      modelConfig: this.resolveModelConfig(),
    });
    try {
      if (options?.cacheTraceSink) {
        this.cacheTraceSink = options.cacheTraceSink;
      } else {
        const observer = new CacheTraceObserver({
          sessionId: this.toolExecutionContext?.sessionId,
          surface: this.toolExecutionContext?.surface,
          episodeId: this.episodeId,
        });
        this.cacheTraceSink = observer.enabled ? observer : undefined;
      }
    } catch {
      this.cacheTraceSink = undefined;
    }
  }

  private observeTranscript(event: SessionTranscriptEvent) {
    try { return this.onTranscript?.(event); } catch { /* Observability must never affect a reply. */ }
  }

  private runObservation(action: () => void): void {
    try { action(); } catch { /* Observability must never affect a reply. */ }
  }

  /**
   * 执行对话循环
   * @param messages 当前消息列表（会被原地修改，追加工具调用中间消息）
   * @param callbacks 可选的 UI 回调
   * @returns 最终文本回复和完整消息列表
   */
  private deviceGrantLease?: DeviceGrantLease;

  async run(messages: Message[], callbacks?: RunnerCallbacks): Promise<RunResult> {
    const lease = new DeviceGrantLease(() => this.toolExecutionContext, () => this.shouldContinue?.() !== false);
    this.deviceGrantLease = lease;
    const timer = setInterval(() => { void lease.refresh(); }, DEVICE_GRANT_HEARTBEAT_MS);
    timer.unref?.();
    try {
      await lease.refresh();
      return await this.runEpisode(messages, callbacks);
    } finally {
      lease.stop();
      clearInterval(timer);
      this.deviceGrantLease = undefined;
      this.stagedPendingInput?.onRejected?.();
      this.stagedPendingInput = undefined;
      this.stagedTaskFollowup?.onRejected?.();
      this.stagedTaskFollowup = undefined;
      this.taskFollowupProvider?.close?.();
    }
  }

  private async runEpisode(messages: Message[], callbacks?: RunnerCallbacks): Promise<RunResult> {
    if (this.toolExecutionContext) {
      this.toolExecutionContext = {
        ...this.toolExecutionContext,
        targetResolutionState: this.inheritedTargetResolutionState || {},
      };
    }
    this.removeLegacyArtifactObservations(messages);
    // Per delivery, never part of the stored transcript or base persona.
    const tide = this.toolExecutionContext?.surface === 'catscompany'
      && this.toolExecutionContext.channel?.conversationStyle === 'tide-v1';
    const chatStyle: Message | undefined = tide ? {
      role: 'system',
      content: `${TRANSIENT_RUNNER_HINT_PREFIX}\n${renderRequiredDefaultPromptFile('transient/tide-conversation.md', {})}`,
      __cacheScope: 'dynamic',
    } : undefined;
    const availableTools = this.toolExecutor.getToolDefinitions();
    const allTools = ecsReceiptSendFileBlock()
      ? availableTools.filter(tool => tool.name !== 'send_file')
      : availableTools;
    const supportsToolCalling = (this.aiService as any).isToolCallingSupported?.() !== false;
    const activeTools = supportsToolCalling ? allTools : [];
    if (activeTools.length === 0 && allTools.length > 0) {
      Logger.warning(`[${this.sessionLabel}] 当前模型/中转暂不启用工具调用，已按纯文本模型运行`);
    }
    const toolDefinitions = new Map(allTools.map(tool => [tool.name, tool]));
    const newMessages: Message[] = [];
    const sensitiveToolResults = new Map<string, Message['content']>();
    const privateSoftwareCalls = new Map<ToolCall, ToolCall>();
    let privateSoftwareReplay: Pick<Message, 'providerContent' | 'providerState'> | undefined;
    const pendingWiki = new Map<string, WikiInjectionDisplay>();
    let nextTurnTransientHints: Message[] = [];
    let hasDeliveredMessageOutThisRun = false;
    let lastOutboundContent: string | null = null;
    let observationSinceLastOutbound = false;
    let turns = 0;
    let executedToolCalls = 0;
    let hasUpdatedPlan = false;
    let hasSpawnedSubagent = false;
    let hasRecordedDecision = false;
    let planSoftNudgeCount = 0;
    let subagentSoftNudgeCount = 0;
    let nextPlanNudgeAt = nextPlanNudgeToolCount(0);
    let nextSubagentNudgeAt = nextSubagentNudgeToolCount(0);
    let emptyMaxTokenRecoveries = 0;
    let notifiedToolBudgetDisabled = false;

    while (true) {
      turns++;
      if (this.toolExecutionContext?.abortSignal?.aborted) break;
      if (this.shouldContinue && !this.shouldContinue()) {
        break;
      }
      await checkCreditTask(this.aiService.getConfig?.() ?? {});
      if (this.maxTurns && turns > this.maxTurns) {
        Logger.warning(`[${this.sessionLabel}] 已达到最大推理轮次 ${this.maxTurns}，正在收束`);
        this.observeTranscript({ type: 'assistant_message',
          text: `已达到本次后台任务的轮次预算（${this.maxTurns} 轮），我先基于已完成的信息收束。`,
          phase: 'runtime_reply', model_call: turns });
        return {
          response: `已达到本次后台任务的轮次预算（${this.maxTurns} 轮），我先基于已完成的信息收束。`,
          finalResponseVisible: true,
          messages,
          newMessages,
        };
      }
      if (this.toolExecutionContext?.abortSignal?.aborted || this.shouldContinue?.() === false) break;
      const pendingInput = this.stagedPendingInput;
      const followup = this.stagedTaskFollowup ?? (turns > 1 ? this.taskFollowupProvider?.() : undefined);
      this.stagedPendingInput = undefined;
      this.stagedTaskFollowup = undefined;
      for (const staged of [pendingInput, followup]) {
        if (!staged) continue;
        if (staged.canConsume?.() === false) staged.onRejected?.();
        else this.commitPendingUserInput(staged, messages, newMessages, turns);
      }
      this.injectSyntheticObservations(messages, turns, newMessages, pendingWiki);
      const manualCreditResume = isManualCreditResume(this.toolExecutionContext?.sessionId);
      const runtimeTransientHints = this.drainRuntimeTransientMessages(turns);
      const requestTools = this.fitToolsToPromptBudget(activeTools);
      if (this.onCheckpointCandidateBoundary) {
        const nextMessages = await this.onCheckpointCandidateBoundary(messages, requestTools, 0);
        if (nextMessages !== messages) {
          messages.splice(0, messages.length, ...nextMessages);
          this.refreshRuntimeContextForPendingInput(messages);
        }
      }
      // Includes the incoming root/pending input, which was not yet present in
      // AgentSession's pre-turn check. Compact before mechanical budget trimming.
      if (!manualCreditResume) await this.compactMidTurnIfNeeded(messages, requestTools, turns, callbacks);
      if (requestTools.length < activeTools.length && !notifiedToolBudgetDisabled) {
        notifiedToolBudgetDisabled = true;
        if (callbacks?.onThinking) {
          await callbacks.onThinking(PROMPT_TOOLS_DISABLED_MESSAGE);
        }
      }

      const orchestrationHints: Message[] = [];
      const explicitPlanHint = buildExplicitPlanRequestHintIfUseful(messages, requestTools);
      const decisionHint = buildInitialDecisionHintIfUseful(messages, requestTools);
      if (explicitPlanHint) orchestrationHints.push(explicitPlanHint);
      if (decisionHint) orchestrationHints.push(decisionHint);
      if (shouldAddPlanSoftNudge(requestTools, turns, executedToolCalls, hasUpdatedPlan || hasRecordedDecision, nextPlanNudgeAt)) {
        orchestrationHints.push(buildPlanSoftNudge(turns, executedToolCalls, planSoftNudgeCount));
        planSoftNudgeCount++;
        nextPlanNudgeAt = nextPlanNudgeToolCount(executedToolCalls);
      }
      if (shouldAddSubagentSoftNudge(requestTools, turns, executedToolCalls, hasSpawnedSubagent || hasRecordedDecision, nextSubagentNudgeAt)) {
        orchestrationHints.push(buildSubagentSoftNudge(turns, executedToolCalls, subagentSoftNudgeCount));
        subagentSoftNudgeCount++;
        nextSubagentNudgeAt = nextSubagentNudgeToolCount(executedToolCalls);
      }

      const currentDirectory = this.getCurrentDirectoryForHint();
      const transientPolicy = resolveProviderTransientPolicy({
        messages,
        tools: requestTools,
        turn: turns,
        executedToolCalls,
        surface: this.toolExecutionContext?.surface,
        currentDirectory,
        orchestrationHintCount: orchestrationHints.length,
      });
      const perTurnRunnerHint = transientPolicy.injectRunnerHint
        ? buildPerTurnRunnerHint(requestTools)
        : null;
      const providerTransientHints = [
        ...runtimeTransientHints,
        ...(chatStyle ? [chatStyle] : []),
        ...(perTurnRunnerHint ? [perTurnRunnerHint] : []),
        ...nextTurnTransientHints,
        ...orchestrationHints,
      ];
      let requestMessages = this.buildProviderInputMessages(messages, providerTransientHints, {
        includeCurrentDirectoryHint: transientPolicy.injectEnvironment,
        currentDirectory,
      });
      nextTurnTransientHints = [];
      let promptOverheadTokens = estimateMessagesTokens(
        splitDurableAndTransient(requestMessages).transient,
      ) + this.sidebarArtifactTokens;
      if (this.onCheckpointCandidateBoundary) {
        const nextMessages = await this.onCheckpointCandidateBoundary(
          messages,
          requestTools,
          promptOverheadTokens,
        );
        if (nextMessages !== messages) {
          messages.splice(0, messages.length, ...nextMessages);
          this.refreshRuntimeContextForPendingInput(messages);
          requestMessages = this.buildProviderInputMessages(messages, providerTransientHints, {
            includeCurrentDirectoryHint: transientPolicy.injectEnvironment,
            currentDirectory,
          });
          promptOverheadTokens = estimateMessagesTokens(
            splitDurableAndTransient(requestMessages).transient,
          ) + this.sidebarArtifactTokens;
        }
      }
      const needsPromptOverheadCompaction = this.checkpointCompactionCoordinator
        ?.needsCompaction;
      if (
        !manualCreditResume &&
        promptOverheadTokens > 0
        && typeof needsPromptOverheadCompaction === 'function'
        && needsPromptOverheadCompaction.call(
          this.checkpointCompactionCoordinator,
          messages,
          estimateToolsTokens(requestTools),
          promptOverheadTokens,
        )
      ) {
        const compactedForPromptOverhead = await this.compactMidTurnIfNeeded(
          messages,
          requestTools,
          turns,
          callbacks,
          promptOverheadTokens,
        );
        if (compactedForPromptOverhead) {
          requestMessages = this.buildProviderInputMessages(messages, providerTransientHints, {
            includeCurrentDirectoryHint: transientPolicy.injectEnvironment,
            currentDirectory,
          });
        }
      }
      await this.beforeModelRequest?.(messages, requestTools, promptOverheadTokens);
      if (this.beforeModelRequest
        && estimateMessagesTokens(requestMessages) + estimateToolsTokens(requestTools) + this.sidebarArtifactTokens > this.maxPromptTokens) {
        throw new Error('CONTEXT_CHECKPOINT_BLOCKED');
      }
      const promptTrimmed = this.ensurePromptBudget(requestMessages, requestTools);
      if (promptTrimmed && callbacks?.onThinking) {
        await callbacks.onThinking(PROMPT_BUDGET_TRIM_MESSAGE);
      }
      if (manualCreditResume && (promptTrimmed || requestTools.length < activeTools.length)) {
        throw currentCreditTask()!.pause('恢复请求无法完整保留必要上下文，需手动检查原任务');
      }
      this.logProviderMessagesForDebug(requestMessages, requestTools, turns);
      this.runObservation(() => this.promptTraceLogger.recordRequest(turns, requestMessages, requestTools));
      const aiStartTime = Date.now();
      Logger.info(`[${this.sessionLabel}Turn ${turns}] 调用AI推理 (可用工具: ${requestTools.length}个)`);

      let response: ChatResponse;
      const hasSoftwareCalls = privateSoftwareCalls.size > 0;
      const hasSensitiveToolResults = sensitiveToolResults.size > 0 || hasSoftwareCalls;
      try {
        for (const message of requestMessages) {
          if (message.role !== 'tool' || !message.syntheticObservationId) continue;
          const injection = pendingWiki.get(message.syntheticObservationId);
          if (!injection) continue;
          pendingWiki.delete(message.syntheticObservationId);
          this.runObservation(() => callbacks?.onWikiInjection?.(injection));
        }
        // Restore private results only at the live provider boundary, after logging and checkpointing.
        const modelMessages = hasSensitiveToolResults ? requestMessages.map(message => {
          if (hasSoftwareCalls && message.tool_calls?.some(call => privateSoftwareCalls.has(call))) {
            const calls = message.tool_calls.map(call => privateSoftwareCalls.get(call) ?? call);
            const replay = this.filterProviderContentForTranscript({ ...message, ...privateSoftwareReplay }, calls);
            return { ...message, tool_calls: calls, providerContent: replay, providerState: privateSoftwareReplay?.providerState };
          }
          const content = message.role === 'tool' && message.tool_call_id
            ? sensitiveToolResults.get(message.tool_call_id) : undefined;
          return content === undefined ? message : { ...message, content };
        }) : requestMessages;
        sensitiveToolResults.clear();
        privateSoftwareCalls.clear();
        privateSoftwareReplay = undefined;
        const request = () => this.requestModelResponse(modelMessages, requestTools, turns, callbacks);
        response = await (hasSensitiveToolResults || this.sidebarArtifactMessage
          ? ContextDebugLogger.withoutSdkDumps(request) : request());
        if (callbacks?.onSyntheticObservationsDelivered) {
          const deliveredObservationIds = requestMessages
            .filter(m => m.role === 'tool' && typeof m.syntheticObservationId === 'string' && m.syntheticObservationId)
            .map(m => m.syntheticObservationId as string);
          if (deliveredObservationIds.length > 0) {
            try {
              await callbacks.onSyntheticObservationsDelivered(deliveredObservationIds);
            } catch (obsErr: any) {
              Logger.warning(`[${this.sessionLabel}Turn ${turns}] synthetic observation ack failed: ${obsErr?.message || obsErr}`);
            }
          }
        }
        if (manualCreditResume) {
          if (restoreProviderReplayToolCalls(response.content || '', this.buildRestorableReplayToolNameSet(requestTools)).toolCalls.length) {
            throw currentCreditTask()!.pause('恢复请求返回了文本形式的工具回放，未执行');
          }
          const savedCalls = messages.flatMap(message => message.tool_calls ?? []);
          if (response.toolCalls?.some(call => savedCalls.some(prior => prior.id === call.id || (
            normalizeToolName(prior.function.name) === normalizeToolName(call.function.name)
            && sameToolArguments(prior.function.arguments, call.function.arguments)
          )))) throw currentCreditTask()!.pause('恢复请求重复了已保存的工具调用，未执行');
        }
      } catch (error: any) {
        this.observeTranscript({ type: 'model_failed', model_call: turns, error_name: error?.name || 'Error' });
        this.runObservation(() => this.promptTraceLogger.recordError(turns,
          hasSensitiveToolResults || this.sidebarArtifactMessage ? '含私有上下文的模型请求失败' : error));
        if (this.isMessageSurface() && isModelImageSafetyError(error)) {
          this.observeTranscript({ type: 'assistant_message', text: MODEL_IMAGE_SAFETY_MESSAGE,
            phase: 'runtime_reply', model_call: turns });
          if (!this.suppressFinalResponse && this.toolExecutionContext?.channel && this.toolExecutionContext?.surface !== 'catscompany') {
            try {
              await this.toolExecutionContext.channel.reply(
                this.toolExecutionContext.channel.chatId,
                MODEL_IMAGE_SAFETY_MESSAGE,
              );
            } catch (err: any) {
              Logger.error(`[${this.sessionLabel}Turn ${turns}] 图片安全提示发送失败: ${err.message}`);
            }
          }
          const assistantMessage: Message = {
            role: 'assistant',
            content: MODEL_IMAGE_SAFETY_MESSAGE,
            ...(this.episodeId ? { __episodeId: this.episodeId } : {}),
          };
          messages.push(assistantMessage);
          newMessages.push(assistantMessage);
          Logger.warning(`[${this.sessionLabel}Turn ${turns}] 图片被模型安全策略拒绝，已发送可见收束提示: ${formatProviderErrorForLog(error)}`);
          return {
            response: MODEL_IMAGE_SAFETY_MESSAGE,
            finalResponseVisible: true,
            messages,
            newMessages,
          };
        }
        if (hasDeliveredMessageOutThisRun && this.isMessageSurface()) {
          Logger.warning(`[${this.sessionLabel}Turn ${turns}] 已有外发消息送达，后续推理失败后直接收束: ${formatProviderErrorForLog(error)}`);
          return {
            response: '',
            finalResponseVisible: false,
            messages,
            newMessages,
          };
        }
        throw error;
      }

      // Providers may resolve successfully after cancellation (including reset/clear).
      // Never turn a late response into another tool execution or final reply.
      this.toolExecutionContext?.abortSignal?.throwIfAborted();
      const aiDuration = Date.now() - aiStartTime;
      // Keep raw software arguments only for dispatch and the next live model request.
      // Native provider replay blocks may duplicate them, even in a mixed tool batch.
      const displayCalls = response.toolCalls?.map(call => {
        const input = softwareDisplayInput(call.function.name, call.function.arguments);
        if (!input) return call;
        const display = { ...call, function: { ...call.function, arguments: JSON.stringify(input) } };
        privateSoftwareCalls.set(display, call);
        return display;
      });
      if (privateSoftwareCalls.size) {
        privateSoftwareReplay = { providerContent: response.providerContent, providerState: response.providerState };
      }
      // The follow-up's hidden replay can also quote the package metadata.
      if (privateSoftwareCalls.size || hasSoftwareCalls) {
        response = { ...response, toolCalls: displayCalls, providerContent: undefined, providerState: undefined };
      }
      this.runObservation(() => this.promptTraceLogger.recordResponse(turns, response, aiDuration, hasSensitiveToolResults));
      Logger.info(`[${this.sessionLabel}Turn ${turns}] AI推理完成，耗时: ${aiDuration}ms`);

      if (response.usage) {
        this.metrics.recordAICall(this.stream ? 'stream' : 'chat', response.usage);
        Logger.info(`[${this.sessionLabel}Turn ${turns}] AI返回 tokens: ${response.usage.promptTokens}+${response.usage.completionTokens}=${response.usage.totalTokens}`);
        const observeProviderPromptUsage = this.checkpointCompactionCoordinator
          ?.observeProviderPromptUsage;
        if (typeof observeProviderPromptUsage === 'function') {
          observeProviderPromptUsage.call(
            this.checkpointCompactionCoordinator,
            response.usage.promptTokens,
            messages,
            requestMessages,
            estimateToolsTokens(requestTools),
          );
        }
      }

      // This response was generated before the user's correction. Keep its
      // usage, but discard its text and tool calls before they can be shown or run.
      if (this.stageTaskFollowup()) continue;

      const transcriptText = stripAssistantTranscriptArtifacts(response.content || '');
      const transcriptPhase = response.toolCalls?.length ? 'tool_prelude' : 'reply';

      if ((!response.toolCalls || response.toolCalls.length === 0) && response.content) {
        const restored = restoreProviderReplayToolCalls(
          response.content,
          this.buildRestorableReplayToolNameSet(requestTools),
        );
        if (restored.toolCalls.length > 0) {
          const restoredToolCalls = restored.toolCalls
            .map(toolCall => ({
              ...toolCall,
              function: {
                ...toolCall.function,
                name: normalizeToolName(toolCall.function.name),
              },
            }))
            .filter(toolCall => this.isRestoredReplayToolCallSafe(toolCall, currentDirectory));
          if (restoredToolCalls.length > 0) {
            Logger.warning(
              `[${this.sessionLabel}Turn ${turns}] 已将模型内部 replay 摘要恢复为工具调用: `
              + restoredToolCalls.map(toolCall => toolCall.function.name).join(', ')
            );
            response = {
              ...response,
              content: restored.visibleText || null,
              toolCalls: restoredToolCalls,
              providerContent: undefined,
              providerState: undefined,
            };
          }
        }
      }

      if (!response.toolCalls || response.toolCalls.length === 0) {
        if (this.isEmptyMaxTokensResponse(response)) {
          Logger.warning(`[${this.sessionLabel}Turn ${turns}] 模型输出达到 max_tokens 且没有可见内容或工具调用`);
          if (emptyMaxTokenRecoveries < MAX_EMPTY_MAX_TOKEN_RECOVERIES) {
            emptyMaxTokenRecoveries++;
            nextTurnTransientHints = [this.buildEmptyMaxTokensRecoveryHint()];
            continue;
          }

          response = { ...response, content: EMPTY_MAX_TOKENS_MESSAGE, toolCalls: [] };
        }

        const pending = await this.readPendingUserInput();
        if (this.stageTaskFollowup()) {
          this.appendPendingUserInput(pending, messages, newMessages, turns);
          continue;
        }
        if (transcriptText) this.observeTranscript({
          type: 'assistant_message', text: transcriptText, phase: transcriptPhase, model_call: turns,
        });

        let visibleContent = stripAssistantTranscriptArtifacts(response.content || '');
        if ((response.content || '') && visibleContent !== (response.content || '')) {
          Logger.warning(`[${this.sessionLabel}Turn ${turns}] 已过滤模型返回的内部历史回放占位文本`);
        }
        if ((response.content || '') && !visibleContent) {
          visibleContent = REPLAY_ARTIFACT_ONLY_MESSAGE;
        }
        if (visibleContent && visibleContent !== transcriptText) {
          this.observeTranscript({ type: 'assistant_message', text: visibleContent,
            phase: 'runtime_reply', model_call: turns });
        }

        Logger.info(`[${this.sessionLabel}Turn ${turns}] AI最终回复: ${ConversationRunner.truncateForLog(visibleContent, 300)}`);

        if (visibleContent) {
          const finalAssistantMessage: Message = {
            role: 'assistant',
            content: visibleContent,
            // Private provider replay stays separate from user-visible content.
            providerContent: response.providerContent,
            providerState: response.providerState,
            ...(this.episodeId ? { __episodeId: this.episodeId } : {}),
          };
          messages.push(finalAssistantMessage);
          newMessages.push(finalAssistantMessage);
        }

        if (this.appendPendingUserInput(pending, messages, newMessages, turns)) continue;

        if (this.isMessageSurface()) {
          let finalText = visibleContent;
          finalText = finalText.replace(/^\[已发送信息\]\s*/, '');
          finalText = finalText.replace(/^\[已发送文件\]\s*/, '');

          // CatsCo 使用 Code Mode API，不自动转发，由上层统一处理
          const surface = this.toolExecutionContext?.surface;
          if (finalText && !this.suppressFinalResponse && this.toolExecutionContext?.channel && surface !== 'catscompany') {
            try {
              await this.toolExecutionContext.channel.reply(
                this.toolExecutionContext.channel.chatId,
                finalText
              );
              const preview = finalText.length > 100 ? finalText.slice(0, 100) + '...' : finalText;
              Logger.info(`[${this.sessionLabel}Turn ${turns}] Message模式：已自动转发 "${preview}"`);
            } catch (err: any) {
              Logger.error(`[${this.sessionLabel}Turn ${turns}] Message模式发送失败: ${err.message}`);
            }
          }

          return {
            response: finalText,
            finalResponseVisible: true,
            messages,
            newMessages,
          };
        }

        let cleanedResponse = visibleContent;
        cleanedResponse = cleanedResponse.replace(/^\[已发送信息\]\s*/, '');
        cleanedResponse = cleanedResponse.replace(/^\[已发送文件\]\s*/, '');

        return {
          response: cleanedResponse,
          finalResponseVisible: true,
          messages,
          newMessages,
        };
      }

      if (transcriptText) this.observeTranscript({
        type: 'assistant_message', text: transcriptText, phase: transcriptPhase, model_call: turns,
      });
      if (response.content) {
        const visiblePrelude = stripAssistantTranscriptArtifacts(response.content);
        if (visiblePrelude !== response.content) {
          Logger.warning(`[${this.sessionLabel}Turn ${turns}] 已过滤工具前文本里的内部历史回放占位文本`);
        }
        Logger.info(`[${this.sessionLabel}Turn ${turns}] AI文本: ${ConversationRunner.truncateForLog(visiblePrelude, 300)}`);
        const shouldSurfacePrelude = this.shouldSurfaceToolPrelude(visiblePrelude, tide);
        if (callbacks?.onAssistantText && shouldSurfacePrelude) {
          await callbacks.onAssistantText(visiblePrelude);
        } else if (!callbacks?.onAssistantText && callbacks?.onThinking && shouldSurfacePrelude) {
          await callbacks.onThinking(visiblePrelude);
        } else {
          Logger.info(`[${this.sessionLabel}Turn ${turns}] 工具前文本已作为内部进度保留，未发送给用户`);
        }
      }
      const toolNames = response.toolCalls.map(tc => tc.function.name).join(', ');
      Logger.info(`[${this.sessionLabel}Turn ${turns}] AI选择工具: [${toolNames}]`);

      const assistantMsg: Message = {
        role: 'assistant',
        content: stripAssistantTranscriptArtifacts(response.content || ''),
        tool_calls: response.toolCalls,
        providerContent: response.providerContent,
        providerState: response.providerState,
      };
      const executionRecords: ToolExecutionRecord[] = [];
      let shouldPauseTurn = false;

      const dispatchOne = async (toolCall: ToolCall): Promise<ToolExecutionOutcome | undefined> => {
        await checkCreditTask(this.aiService.getConfig?.() ?? {});
        if (this.stageTaskFollowup()) return;
        return this.executeAndRecordToolCall({
          toolCall,
          privateCall: privateSoftwareCalls.get(toolCall),
          messages,
          turns,
          callbacks,
          toolDefinitions,
        });
      };

      if (this.parallelToolExecution && response.toolCalls.length > 1) {
        // Concurrent dispatch for autonomous branches (read-only, independent
        // tools). Every result maps back to its tool_use id in request order
        // regardless of completion order; the shared abortSignal cancels all
        // in-flight calls together.
        const settled = await Promise.all(response.toolCalls.map(toolCall =>
          dispatchOne(toolCall).then(
            outcome => ({ ok: true as const, outcome }),
            error => ({ ok: false as const, error }),
          ),
        ));
        let firstError: { error: unknown } | undefined;
        for (const entry of settled) {
          if (!entry.ok) {
            firstError = firstError ?? { error: entry.error };
            continue;
          }
          if (!entry.outcome) continue;
          executedToolCalls++;
          if (entry.outcome.record.toolName === PLAN_TOOL_NAME) {
            hasUpdatedPlan = true;
          } else if (entry.outcome.record.toolName === SUBAGENT_TOOL_NAME) {
            hasSpawnedSubagent = true;
          } else if (entry.outcome.record.toolName === RECORD_DECISION_TOOL_NAME) {
            hasRecordedDecision = true;
          }
          if (entry.outcome.deliveredOutbound) {
            hasDeliveredMessageOutThisRun = true;
          }
          executionRecords.push(entry.outcome.record);
          if (entry.outcome.pause) {
            shouldPauseTurn = true;
          }
        }
        if (firstError) {
          // Preserve completed results before propagating, mirroring the
          // serial failure semantics of keeping earlier successful calls.
          const completed = this.buildTurnMessages(assistantMsg, executionRecords, toolDefinitions);
          messages.push(...completed);
          newMessages.push(...completed);
          throw firstError.error;
        }
      } else {
        for (const toolCall of response.toolCalls) {
          // Flush already completed records below before leaving a cancelled batch.
          if (this.toolExecutionContext?.abortSignal?.aborted) break;
          if (this.shouldContinue && !this.shouldContinue()) {
            break;
          }

          let outcome: ToolExecutionOutcome | undefined;
          try {
            outcome = await dispatchOne(toolCall);
          } catch (error) {
            // Preserve earlier successful calls if a later tool fails or aborts.
            const completed = this.buildTurnMessages(assistantMsg, executionRecords, toolDefinitions);
            messages.push(...completed);
            newMessages.push(...completed);
            throw error;
          }
          if (!outcome) break;
          executedToolCalls++;
          if (outcome.record.toolName === PLAN_TOOL_NAME) {
            hasUpdatedPlan = true;
          } else if (outcome.record.toolName === SUBAGENT_TOOL_NAME) {
            hasSpawnedSubagent = true;
          } else if (outcome.record.toolName === RECORD_DECISION_TOOL_NAME) {
            hasRecordedDecision = true;
          }
          if (outcome.deliveredOutbound) {
            hasDeliveredMessageOutThisRun = true;
          }
          executionRecords.push(outcome.record);

          if (outcome.pause) {
            shouldPauseTurn = true;
            break;
          }
        }
      }

      const turnMessages = this.buildTurnMessages(
        assistantMsg,
        executionRecords,
        toolDefinitions,
      );
      messages.push(...turnMessages);
      newMessages.push(...turnMessages);

      for (const record of executionRecords) {
        if (record.result.sensitiveContent) {
          sensitiveToolResults.set(record.result.tool_call_id,
            prependToolTargetContext(record.result.content, record.result.targetContext));
        }
        const transcriptMode = this.getToolTranscriptMode(record.toolName, toolDefinitions);
        if (this.shouldNormalizeOutboundRecord(record, transcriptMode)) {
          const outbound = this.buildOutboundAssistantMessage(record, toolDefinitions);
          const content = typeof outbound?.content === 'string' ? outbound.content : '';
          if (content) {
            if (lastOutboundContent === content && !observationSinceLastOutbound) {
              nextTurnTransientHints = [this.buildDuplicateOutboundHint(content)];
            }
            lastOutboundContent = content;
            observationSinceLastOutbound = false;
          }
          continue;
        }

        if (transcriptMode !== 'suppress' || record.result.errorCode || record.result.ok === false) {
          observationSinceLastOutbound = true;
        }
      }

      if (shouldPauseTurn) {
        Logger.info(`[${this.sessionLabel}Turn ${turns}] pause_turn 已触发，本轮收束`);
        return {
          response: '',
          finalResponseVisible: false,
          messages,
          newMessages,
        };
      }

      if (this.stageTaskFollowup()) continue;

      await this.coordinateCheckpointCandidateAtBoundary(messages, requestTools);
      await this.compactMidTurnIfNeeded(messages, requestTools, turns, callbacks);
      this.appendPendingUserInput(await this.readPendingUserInput(), messages, newMessages, turns);
    }

    return {
      response: '',
      finalResponseVisible: false,
      messages,
      newMessages,
    };
  }

  private stageTaskFollowup(): boolean {
    if (this.stagedTaskFollowup) return true;
    const followup = this.taskFollowupProvider?.();
    if (!followup) return false;
    this.stagedTaskFollowup = followup;
    return true;
  }

  private readPendingUserInput(): ReturnType<PendingUserInputProvider> {
    if (this.shouldContinue?.() === false || this.toolExecutionContext?.abortSignal?.aborted) return;
    return this.pendingUserInputProvider?.();
  }

  private appendPendingUserInput(
    pending: Awaited<ReturnType<PendingUserInputProvider>>,
    messages: Message[],
    newMessages: Message[],
    turns: number,
  ): boolean {
    if (!pending) return false;
    if (isPendingUserInput(pending) && pending.onConsumed) {
      if (this.shouldContinue?.() === false || this.toolExecutionContext?.abortSignal?.aborted) {
        pending.onRejected?.();
        return false;
      }
      this.stagedPendingInput = pending;
      return true;
    }
    return this.commitPendingUserInput(pending, messages, newMessages, turns);
  }

  private commitPendingUserInput(
    pending: string | ContentBlock[] | PendingUserInput,
    messages: Message[],
    newMessages: Message[],
    turns: number,
  ): boolean {
    const inputIds = isPendingUserInput(pending) ? pending.transcriptInputIds || [] : [];
    const content = isPendingUserInput(pending) ? pending.content : pending;
    if (!inputIds.length) {
      const inputId = randomUUID();
      inputIds.push(inputId);
      this.observeTranscript({ type: 'input_received', input_id: inputId, ...sessionTranscriptContent(content) });
    }
    if (this.shouldContinue?.() === false || this.toolExecutionContext?.abortSignal?.aborted) {
      this.observeTranscript({ type: 'input_deferred', input_ids: inputIds, reason: 'cancelled_during_handoff' });
      if (isPendingUserInput(pending)) pending.onRejected?.();
      return false;
    }

    this.observeTranscript({
      type: 'input_consumed', kind: 'pending', input_ids: inputIds,
      ...sessionTranscriptContent(content),
    });
    this.toolExecutionContext = {
      ...(this.toolExecutionContext || {}),
      currentUserInput: content,
      ...(isPendingUserInput(pending) && Object.prototype.hasOwnProperty.call(pending, 'currentUserApprovalInputs')
        ? { currentUserApprovalInputs: pending.currentUserApprovalInputs }
        : { currentUserApprovalInputs: null }),
    };
    let shouldRefreshRuntimeContext = false;
    if (isPendingUserInput(pending) && Object.prototype.hasOwnProperty.call(pending, 'artifactContextRef')) {
      this.toolExecutionContext = {
        ...(this.toolExecutionContext || {}),
        artifactContextRef: pending.artifactContextRef,
      };
    }
    if (isPendingUserInput(pending) && Array.isArray(pending.deviceGrants)) {
      this.toolExecutionContext = {
        ...(this.toolExecutionContext || {}),
        deviceGrants: pending.deviceGrants.filter(grant => grant.status === 'active'),
        // A newly authoritative list can restore a previously unavailable
        // target. Do not retain failures from the superseded list.
        targetResolutionState: {},
      };
      shouldRefreshRuntimeContext = true;
    }
    if (isPendingUserInput(pending) && pending.skillConnectorGrants?.length) {
      // Union with the live turn's grants so a mid-turn message for one Skill
      // does not drop a still-valid grant for another; the fresher grant wins
      // for the same provider + Skill.
      this.toolExecutionContext = {
        ...(this.toolExecutionContext || {}),
        skillConnectorGrants: mergeSkillConnectorGrants([
          ...(this.toolExecutionContext?.skillConnectorGrants || []),
          ...pending.skillConnectorGrants,
        ]),
      };
    }
    if (isPendingUserInput(pending) && pending.deviceSelection) {
      this.toolExecutionContext = {
        ...(this.toolExecutionContext || {}),
        deviceSelection: pending.deviceSelection,
      };
      shouldRefreshRuntimeContext = true;
    }
    if (isPendingUserInput(pending) && pending.targetRoutes) {
      this.toolExecutionContext = {
        ...(this.toolExecutionContext || {}),
        targetRoutes: pending.targetRoutes,
      };
      shouldRefreshRuntimeContext = true;
    }
    if (isPendingUserInput(pending) && pending.localFileGrants?.length) {
      this.toolExecutionContext = {
        ...(this.toolExecutionContext || {}),
        localFileGrants: [
          ...(this.toolExecutionContext?.localFileGrants || []),
          ...pending.localFileGrants,
        ],
      };
      shouldRefreshRuntimeContext = true;
    }
    if (shouldRefreshRuntimeContext) {
      this.refreshRuntimeContextForPendingInput(messages);
    }

    messages.push(buildPendingUserInputBoundaryMessage());
    const userMessage: Message = {
      role: 'user',
      content,
      ...(this.episodeId ? {
        __episodeId: this.episodeId,
        __episodeInputKind: 'pending' as const,
      } : {}),
    };
    messages.push(userMessage);
    newMessages.push(userMessage);
    if (isPendingUserInput(pending) && pending.onConsumed) {
      pending.onConsumed();
      return true;
    }

    const preview = typeof content === 'string'
      ? content
      : content.map(block => block.type === 'text' ? block.text : '[image]').join('');
    Logger.info(
      `[${this.sessionLabel}Turn ${turns}] 已合并处理期间新到的用户消息: ` +
      ConversationRunner.truncateForLog(preview, 240)
    );

    return true;
  }

  private async coordinateCheckpointCandidateAtBoundary(
    messages: Message[],
    tools?: ToolDefinition[],
  ): Promise<void> {
    if (!this.onCheckpointCandidateBoundary) return;
    const nextMessages = await this.onCheckpointCandidateBoundary(messages, tools, 0);
    if (nextMessages === messages) return;
    messages.splice(0, messages.length, ...nextMessages);
    this.refreshRuntimeContextForPendingInput(messages);
  }

  private async compactMidTurnIfNeeded(
    messages: Message[],
    tools: ToolDefinition[],
    turns: number,
    callbacks?: RunnerCallbacks,
    promptOverheadTokens = 0,
  ): Promise<boolean> {
    if (!this.checkpointCompactionCoordinator) return false;
    const result = await this.checkpointCompactionCoordinator.compactIfNeeded(messages, {
      sessionKey: this.toolExecutionContext?.sessionId || this.sessionLabel.trim() || 'runner',
      phase: 'mid_turn',
      episodeId: this.episodeId,
      toolTokens: estimateToolsTokens(tools),
      promptOverheadTokens,
      signal: this.toolExecutionContext?.abortSignal,
      metrics: this.metrics,
      onStatus: callbacks?.onThinking
        ? async event => {
          if (event.status === 'start') {
            await callbacks.onThinking?.(CHECKPOINT_COMPACTION_START_MESSAGE);
          } else if (event.status === 'error') {
            await callbacks.onThinking?.(CHECKPOINT_COMPACTION_ERROR_MESSAGE);
          }
          // `complete` is announced once the checkpoint is persisted below, and
          // `skipped` changed nothing for the user. Both stay in the
          // checkpoint_compaction log instead of the transcript.
        }
        : undefined,
    });
    if (!result.compacted) return false;
    this.toolExecutionContext?.abortSignal?.throwIfAborted();

    try {
      await this.onCompactionCheckpoint?.(result.messages);
    } catch (error) {
      Logger.error(
        `[${this.sessionLabel}Turn ${turns}] continuation checkpoint persistence failed; `
        + `stopping before another model turn: ${error instanceof Error ? error.message : String(error)}`,
      );
      try {
        await callbacks?.onThinking?.(CHECKPOINT_COMPACTION_ERROR_MESSAGE);
      } catch {
        // Thinking callbacks are observational and must not replace the persistence error.
      }
      throw new CheckpointPersistenceError(error);
    }

    messages.splice(0, messages.length, ...result.messages);
    this.refreshRuntimeContextForPendingInput(messages);
    try {
      await callbacks?.onThinking?.(CHECKPOINT_COMPACTION_COMPLETE_MESSAGE);
    } catch {
      // Thinking callbacks are best-effort after durable persistence.
    }
    Logger.info(
      `[${this.sessionLabel}Turn ${turns}] durable mid-turn checkpoint persisted; continuing same episode`,
    );
    return true;
  }

  private refreshRuntimeContextForPendingInput(messages: Message[]): void {
    const sessionKey = this.toolExecutionContext?.sessionId
      || this.toolExecutionContext?.executionScope?.sessionKey;
    if (!sessionKey) return;

    const runtimeContext = buildRuntimeContextMessage({
      sessionKey,
      sessionType: this.toolExecutionContext?.surface,
      executionScope: this.toolExecutionContext?.executionScope,
      workspaceRoot: this.toolExecutionContext?.workspaceRoot,
      currentDirectory: this.toolExecutionContext?.getCurrentDirectory?.() || this.toolExecutionContext?.workingDirectory,
      localDeviceGrant: this.toolExecutionContext?.localDeviceGrant,
      deviceGrants: this.toolExecutionContext?.deviceGrants,
      deviceSelection: this.toolExecutionContext?.deviceSelection,
      targetRoutes: this.toolExecutionContext?.targetRoutes,
      groupRoster: this.toolExecutionContext?.groupRoster,
      localFileGrants: this.toolExecutionContext?.localFileGrants,
    });
    refreshTransientRuntimeContext(messages, runtimeContext);
  }

  private removeLegacyArtifactObservations(messages: Message[]): void {
    for (let index = messages.length - 1; index >= 0; index--) {
      if (isLegacyArtifactObservationMessage(messages[index])) messages.splice(index, 1);
    }
  }

  private injectSyntheticObservations(
    messages: Message[], turn: number, progressMessages: readonly Message[], pendingWiki: Map<string, WikiInjectionDisplay>,
  ): void {
    if (!this.syntheticObservationProvider) return;
    let observations: SyntheticObservation[] = [];
    try {
      observations = this.syntheticObservationProvider(progressMessages);
    } catch (error: any) {
      Logger.warning(`[${this.sessionLabel}Turn ${turn}] synthetic observation drain failed: ${error.message}`);
      return;
    }
    if (observations.length === 0) return;

    const syntheticMessages = buildSyntheticObservationMessages(observations);
    messages.push(...syntheticMessages);
    const wikiObservations = new Map(observations.filter(observation => observation.metadata?.wiki)
      .map(observation => [observation.id, observation]));
    for (const message of syntheticMessages) {
      if (message.role !== 'tool') continue;
      const receipt = this.observeTranscript({
        type: 'runtime_observation', source: 'synthetic_observation', text: contentToString(message.content),
      });
      const id = message.syntheticObservationId;
      const observation = wikiObservations.get(id);
      const wiki = observation?.metadata?.wiki;
      if (id && receipt && observation && wiki) {
        pendingWiki.set(id, {
          ...receipt,
          kind: observation.timing === 'late_previous_turn' ? 'previous' : wiki.refresh ? 'refresh' : 'initial',
          summary: observation.summary,
          references: wiki.citations.map(({ wiki_id, evidence_level, contribution }) => ({ wiki_id, evidence_level, contribution })),
        });
      }
    }
    Logger.info(
      `[${this.sessionLabel}Turn ${turn}] injected ${observations.length} synthetic runtime observation(s): `
      + observations.map(describeSyntheticObservationForLog).join(' | ')
    );
    for (const observation of observations) {
      Logger.runtimeEvent(
        'INFO',
        `[${this.sessionLabel}Turn ${turn}] synthetic_observation_lifecycle injected id=${observation.id || '(unassigned)'}`,
        buildSyntheticObservationLifecycleEvent(observation, {
          outcome: 'injected',
          reason: 'provider_call_drain',
        }),
      );
    }
  }

  /**
   * 处理需要显示输出的工具
   */
  private handleToolDisplay(toolCall: ToolCall, content: string, callbacks?: RunnerCallbacks): void {
    if (toolCall.function.name === 'task_planner' && callbacks?.onToolDisplay) {
      try {
        const args = JSON.parse(toolCall.function.arguments);
        if (args.action === 'create' || args.action === 'update') {
          callbacks.onToolDisplay(toolCall.function.name, content);
        }
      } catch {
        callbacks.onToolDisplay(toolCall.function.name, content);
      }
    }
  }

  private buildTurnMessages(
    assistantMsg: Message,
    executionRecords: ToolExecutionRecord[],
    toolDefinitions: Map<string, ToolDefinition>,
  ): Message[] {
    const messages: Message[] = [];
    const transcriptRecords: ToolExecutionRecord[] = [];
    const outboundMessages: Message[] = [];
    const hasTranscriptRecord = executionRecords.some(record => {
      const transcriptMode = this.getToolTranscriptMode(record.toolName, toolDefinitions);
      if (this.shouldNormalizeOutboundRecord(record, transcriptMode)) {
        return false;
      }
      return transcriptMode !== 'suppress' || record.result.errorCode || record.result.ok === false;
    });

    for (const record of executionRecords) {
      const transcriptMode = this.getToolTranscriptMode(record.toolName, toolDefinitions);
      if (!hasTranscriptRecord && this.shouldNormalizeOutboundRecord(record, transcriptMode)) {
        const outbound = this.buildOutboundAssistantMessage(record, toolDefinitions);
        if (outbound) {
          outboundMessages.push(outbound);
        }
        continue;
      }
      if (transcriptMode === 'suppress' && !record.result.errorCode && record.result.ok !== false) {
        continue;
      }
      transcriptRecords.push(record);
    }

    const transcriptToolCalls = this.filterToolCallsForTranscript(assistantMsg, transcriptRecords);
    const providerContent = this.filterProviderContentForTranscript(assistantMsg, transcriptToolCalls);
    const assistant: Message = {
      role: 'assistant',
      content: this.shouldKeepAssistantDraft(assistantMsg, outboundMessages)
        ? assistantMsg.content
        : null,
      ...(transcriptToolCalls?.length
        ? { tool_calls: transcriptToolCalls }
        : {}),
      ...(providerContent?.length
        ? { providerContent, providerState: assistantMsg.providerState }
        : {}),
      ...(this.episodeId ? { __episodeId: this.episodeId } : {}),
    };

    if (assistant.content || assistant.tool_calls?.length) {
      messages.push(assistant);
    }

    messages.push(...outboundMessages);

    for (const record of transcriptRecords) {
      const transcriptMode = this.getToolTranscriptMode(record.toolName, toolDefinitions);
      if (transcriptMode === 'suppress' && !record.result.errorCode) {
        continue;
      }

      // 检测图片读取结果的特殊标记
      if (typeof record.toolContent === 'object' && record.toolContent && '_imageForNewMessage' in record.toolContent) {
        const imageData = record.toolContent as any;
        // tool result 包含文本 + 图片（避免产生连续的 user 消息）
        messages.push({
          role: 'tool',
          content: [
            {
              type: 'text',
              text: [
                `Image file read: ${imageData.filePath}`,
                'Use only the image attached in this same tool result.',
                'Do not describe old images, file names, or prior conversation context.',
                'If visual details are unclear, say you are not sure.',
              ].join('\n'),
            },
            imageData.imageBlock,
          ],
          tool_call_id: record.result.tool_call_id,
          name: record.result.name,
          ...(this.episodeId ? { __episodeId: this.episodeId } : {}),
        });
      } else {
        // 正常的 tool result
        messages.push({
          role: 'tool',
          content: record.toolContent,
          tool_call_id: record.result.tool_call_id,
          name: record.result.name,
          ...(this.episodeId ? { __episodeId: this.episodeId } : {}),
        });

        // 插入额外消息（如图片）
        if (record.newMessages) {
          messages.push(...record.newMessages.map(message => ({
            ...message,
            ...(message.__episodeId || !this.episodeId ? {} : { __episodeId: this.episodeId }),
          })));
        }
      }
    }

    if (this.episodeId) {
      for (const message of messages) {
        if (!message.__episodeId) message.__episodeId = this.episodeId;
      }
    }
    return messages;
  }

  private filterToolCallsForTranscript(
    assistantMsg: Message,
    transcriptRecords: ToolExecutionRecord[],
  ): Message['tool_calls'] {
    if (!assistantMsg.tool_calls?.length) return undefined;
    const transcriptToolCallIds = new Set(transcriptRecords.map(record => record.toolCall.id));
    return assistantMsg.tool_calls.filter(toolCall => transcriptToolCallIds.has(toolCall.id));
  }

  private filterProviderContentForTranscript(
    assistantMsg: Message,
    transcriptToolCalls: Message['tool_calls'],
  ): Message['providerContent'] {
    if (!Array.isArray(assistantMsg.providerContent) || !transcriptToolCalls?.length) {
      return undefined;
    }

    const transcriptToolCallIds = new Set(transcriptToolCalls.map(toolCall => toolCall.id));
    const blocks: NonNullable<Message['providerContent']> = [];
    let hasMatchingToolCall = false;

    for (const block of assistantMsg.providerContent) {
      if (!block || typeof block !== 'object') continue;
      if (block.type === 'tool_use') {
        const id = typeof block.id === 'string' ? block.id : '';
        if (!transcriptToolCallIds.has(id)) continue;
        hasMatchingToolCall = true;
      }
      if (block.type === 'function_call') {
        const callId = typeof block.call_id === 'string' ? block.call_id : '';
        if (!transcriptToolCallIds.has(callId)) continue;
        hasMatchingToolCall = true;
      }
      blocks.push(block);
    }

    return hasMatchingToolCall ? blocks : undefined;
  }

  private shouldKeepAssistantDraft(
    assistantMsg: Message,
    outboundMessages: Message[],
  ): boolean {
    if (!assistantMsg.content || typeof assistantMsg.content !== 'string') {
      return Array.isArray(assistantMsg.content);
    }
    return !outboundMessages.some(message => message.content === assistantMsg.content);
  }

  private buildProviderInputMessages(
    messages: Message[],
    transientHints: Message[],
    options: {
      includeCurrentDirectoryHint?: boolean;
      currentDirectory?: string;
    } = {},
  ): Message[] {
    const sanitizedBase = messages.filter(message => {
      if (typeof message.content !== 'string') {
        return true;
      }
      if (message.content.startsWith(TRANSIENT_CURRENT_DIRECTORY_PREFIX)) {
        return false;
      }
      if (message.role !== 'system') {
        return true;
      }
      return !message.content.startsWith(TRANSIENT_RUNNER_HINT_PREFIX)
        && !message.content.startsWith(TRANSIENT_CURRENT_DIRECTORY_PREFIX);
    });

    const repairedBase = this.repairToolExchangeMessages(stripAssistantArtifactsFromMessages(sanitizedBase));
    const collapsed: Message[] = [];
    for (const message of repairedBase) {
      const previous = collapsed[collapsed.length - 1];
      if (
        previous
        && previous.role === 'assistant'
        && message.role === 'assistant'
        && !previous.tool_calls?.length
        && !message.tool_calls?.length
        && typeof previous.content === 'string'
        && typeof message.content === 'string'
        && previous.content.trim()
        && previous.content === message.content
      ) {
        continue;
      }
      collapsed.push(message);
    }

    const currentDirectoryHint = options.includeCurrentDirectoryHint
      ? this.buildCurrentDirectoryHint(options.currentDirectory)
      : null;
    return this.insertProviderTransientHints(
      collapsed,
      [
        ...(currentDirectoryHint ? [currentDirectoryHint] : []),
        ...transientHints,
      ],
    );
  }

  private buildRestorableReplayToolNameSet(tools: ToolDefinition[]): Set<string> {
    const allowed = new Set<string>();
    for (const tool of tools) {
      if (tool.transcriptMode !== 'outbound_file' || normalizeToolName(tool.name) !== 'send_file') {
        continue;
      }
      allowed.add(tool.name);
      allowed.add(normalizeToolName(tool.name));
    }
    for (const [alias, normalized] of Object.entries(TOOL_NAME_ALIASES)) {
      if (allowed.has(normalized)) {
        allowed.add(alias);
      }
    }
    return allowed;
  }

  private isRestoredReplayToolCallSafe(toolCall: ToolCall, currentDirectory?: string): boolean {
    const toolName = normalizeToolName(toolCall.function.name);
    if (toolName !== 'send_file') {
      return false;
    }
    return this.isRestoredSendFilePathInsideCurrentDirectory(
      toolCall.function.arguments,
      currentDirectory || this.toolExecutionContext?.workingDirectory,
    );
  }

  private isRestoredSendFilePathInsideCurrentDirectory(argumentsJson: string, currentDirectory?: string): boolean {
    if (!currentDirectory) return false;
    let args: unknown;
    try {
      args = JSON.parse(argumentsJson);
    } catch {
      return false;
    }
    if (!args || typeof args !== 'object' || Array.isArray(args)) return false;
    const filePath = (args as Record<string, unknown>).file_path;
    if (typeof filePath !== 'string' || !filePath.trim()) return false;

    if (this.isWindowsPathLike(currentDirectory) || this.isWindowsPathLike(filePath)) {
      if (!this.isWindowsPathLike(currentDirectory)) {
        return false;
      }
      const base = path.win32.resolve(currentDirectory);
      const resolved = path.win32.resolve(base, filePath);
      return this.isPathInside(base, resolved, path.win32.sep, true);
    }

    const base = path.resolve(currentDirectory);
    const resolved = path.resolve(base, filePath);
    return this.isPathInside(base, resolved, path.sep, process.platform === 'win32');
  }

  private isWindowsPathLike(value: string): boolean {
    return /^[a-zA-Z]:[\\/]/.test(value) || /^[\\/]{2}[^\\/]/.test(value);
  }

  private isPathInside(base: string, resolved: string, separator: string, caseInsensitive: boolean): boolean {
    const normalizedBase = caseInsensitive ? base.toLowerCase() : base;
    const normalizedResolved = caseInsensitive ? resolved.toLowerCase() : resolved;
    return normalizedResolved === normalizedBase
      || normalizedResolved.startsWith(normalizedBase + separator);
  }

  private insertProviderTransientHints(messages: Message[], hints: Message[]): Message[] {
    if (hints.length === 0) return messages;

    const insertIndex = this.findCurrentDirectoryHintInsertIndex(messages);
    return [
      ...messages.slice(0, insertIndex),
      ...hints,
      ...messages.slice(insertIndex),
    ];
  }

  private findCurrentDirectoryHintInsertIndex(messages: Message[]): number {
    for (let i = messages.length - 1; i >= 0; i--) {
      const message = messages[i];
      if (message.role !== 'assistant' || !message.tool_calls?.length) {
        continue;
      }

      const suffix = messages.slice(i + 1);
      const suffixBelongsToToolExchange = suffix.length > 0 && suffix.every(item => {
        if (item.role === 'tool') return true;
        return this.isTransientRunnerHint(item);
      });

      if (suffixBelongsToToolExchange) {
        return i;
      }
    }

    for (let i = messages.length - 1; i >= 0; i--) {
      if (
        messages[i].role === 'user'
        && !messages[i].__injected
        && !this.isCurrentDirectoryHint(messages[i])
      ) {
        return i;
      }
    }

    return messages.length;
  }

  private isTransientRunnerHint(message: Message): boolean {
    return message.role === 'system'
      && typeof message.content === 'string'
      && message.content.startsWith(TRANSIENT_RUNNER_HINT_PREFIX);
  }

  private drainRuntimeTransientMessages(turn: number): Message[] {
    if (!this.runtimeTransientProvider) return [];
    try {
      return this.runtimeTransientProvider();
    } catch (error: any) {
      Logger.warning(`[${this.sessionLabel}Turn ${turn}] runtime transient drain failed: ${error.message}`);
      return [];
    }
  }

  private isCurrentDirectoryHint(message: Message): boolean {
    return typeof message.content === 'string'
      && message.content.startsWith(TRANSIENT_CURRENT_DIRECTORY_PREFIX);
  }

  private getCurrentDirectoryForHint(): string | undefined {
    return this.toolExecutionContext?.getCurrentDirectory?.()
      || this.toolExecutionContext?.workingDirectory;
  }

  private buildCurrentDirectoryHint(currentDirectory?: string): Message | null {
    const modelConfig = (this.aiService as any).getConfig?.();
    return buildTransientEnvironmentHint({
      currentDirectory,
      provider: modelConfig?.provider,
      model: modelConfig?.model,
    });
  }

  private isMessageSurface(): boolean {
    const surface = this.toolExecutionContext?.surface;
    return surface === 'catscompany' || surface === 'feishu' || surface === 'weixin';
  }

  private getToolTranscriptMode(
    toolName: string,
    toolDefinitions: Map<string, ToolDefinition>,
  ): ToolTranscriptMode {
    const exact = toolDefinitions.get(toolName);
    if (exact) return exact.transcriptMode ?? 'default';
    return toolDefinitions.get(normalizeToolName(toolName))?.transcriptMode ?? 'default';
  }

  private shouldNormalizeOutboundRecord(
    record: ToolExecutionRecord,
    transcriptMode: ToolTranscriptMode,
  ): boolean {
    if (record.result.errorCode || record.result.ok === false) {
      return false;
    }

    return transcriptMode === 'outbound_message';
  }

  private buildOutboundAssistantMessage(
    record: ToolExecutionRecord,
    toolDefinitions: Map<string, ToolDefinition>,
  ): Message | null {
    const transcriptMode = this.getToolTranscriptMode(record.toolName, toolDefinitions);
    let args: Record<string, unknown> = {};

    try {
      args = JSON.parse(record.toolCall.function.arguments || '{}');
    } catch {
      return null;
    }

    if (transcriptMode === 'outbound_message') {
      const text = this.extractOutboundMessage(record.toolName, args);
      if (!text) {
        return null;
      }
      return {
        role: 'assistant',
        content: text,
      };
    }

    return null;
  }

  private extractOutboundMessage(
    toolName: string,
    args: Record<string, unknown>,
  ): string | null {
    if (normalizeToolName(toolName) === 'send_text') {
      const text = typeof args.text === 'string' ? args.text.trim() : '';
      return text || null;
    }

    if (toolName === 'feishu_mention') {
      const message = typeof args.message === 'string' ? args.message.trim() : '';
      const mentions = Array.isArray(args.mentions)
        ? args.mentions
          .map(item => typeof item === 'object' && item && typeof (item as { name?: unknown }).name === 'string'
            ? `@${String((item as { name: string }).name).trim()}`
            : '')
          .filter(Boolean)
        : [];
      const prefix = mentions.join(' ').trim();
      const combined = [prefix, message].filter(Boolean).join(' ').trim();
      return combined || null;
    }

    return null;
  }

  private shouldSurfaceToolPrelude(content: string, tide: boolean): boolean {
    const text = content.trim();
    if (!text) return false;
    if (text.length > MAX_VISIBLE_TOOL_PRELUDE_CHARS) return false;

    const lines = text.split(/\r?\n/).map(line => line.trim()).filter(Boolean);
    if (lines.length > MAX_VISIBLE_TOOL_PRELUDE_LINES) return false;
    if (lines.some(line => line.length > MAX_VISIBLE_TOOL_PRELUDE_CHARS)) return false;
    if (text.includes('```')) return false;
    if (/^\s*#{1,6}\s/m.test(text) || /^\s*\|.+\|\s*$/m.test(text)) return false;
    if (TOOL_PRELUDE_INTERNAL_PATTERNS.some(pattern => pattern.test(text))) return false;

    // A small closed set of acknowledgements. Do not admit free-form reasoning
    // after an acknowledgement, even when it starts on the same line.
    return TOOL_PRELUDE_PROGRESS_PATTERN.test(text)
      || (tide && /^(?:嗯，)?我(?:看一下|看看|查一下|查查|对一下|核对一下|试一下|试试)[。！.…]?$/.test(text));
  }

  private buildDuplicateOutboundHint(content: string): Message {
    return {
      role: 'system',
      content: `${TRANSIENT_RUNNER_HINT_PREFIX}\n${renderRequiredDefaultPromptFile('transient/runner-duplicate-outbound.md', { content })}`,
      __cacheScope: 'dynamic',
    };
  }

  private isEmptyMaxTokensResponse(response: ChatResponse): boolean {
    const stopReason = String(response.stopReason || '').toLowerCase();
    const content = typeof response.content === 'string' ? response.content.trim() : '';
    return !content
      && (!response.toolCalls || response.toolCalls.length === 0)
      && (stopReason === 'max_tokens' || stopReason === 'length');
  }

  private buildEmptyMaxTokensRecoveryHint(): Message {
    return {
      role: 'system',
      content: [
        TRANSIENT_RUNNER_HINT_PREFIX,
        renderRequiredDefaultPromptFile('transient/runner-empty-max-tokens.md', {}),
      ].join('\n'),
      __cacheScope: 'dynamic',
    };
  }

  private logProviderMessagesForDebug(
    messages: Message[],
    activeTools: ToolDefinition[],
    turn: number,
  ): void {
    if (!/^(1|true|yes)$/i.test(process.env.XIAOBA_DEBUG_PROVIDER_MESSAGES || '')) {
      return;
    }

    const entries = messages.map((message, index) => {
      const content = contentToString(message.content);
      const toolCalls = message.tool_calls
        ?.map(call => `${call.function.name}(${ConversationRunner.truncateForLog(call.function.arguments, 180)})`)
        .join(', ');
      const markers = [
        message.role === 'system' && content.includes('[skill:') ? 'contains_skill_system_marker' : '',
        message.role === 'system' && content.includes('SKILL.md') ? 'system_mentions_skill_md' : '',
        message.role === 'tool' && message.name === 'skill' ? 'skill_tool_result' : '',
      ].filter(Boolean).join(',');

      return {
        index,
        role: message.role,
        name: message.name,
        tool_call_id: message.tool_call_id,
        tool_calls: toolCalls,
        length: content.length,
        markers: markers ? markers.split(',') : [],
        content,
      };
    });

    Logger.info(`[${this.sessionLabel}Turn ${turn}] Provider input debug: messages=${messages.length}, tools=${activeTools.length}`);
    for (const entry of entries) {
      Logger.info(
        `[${this.sessionLabel}Turn ${turn}] provider[${entry.index}] role=${entry.role}`
        + `${entry.name ? ` name=${entry.name}` : ''}`
        + `${entry.tool_call_id ? ` tool_call_id=${entry.tool_call_id}` : ''}`
        + `${entry.tool_calls ? ` tool_calls=${entry.tool_calls}` : ''}`
        + ` len=${entry.length}`
        + `${entry.markers.length ? ` markers=${entry.markers.join(',')}` : ''}`
        + ` content=${ConversationRunner.truncateForLog(entry.content, 800)}`
      );
    }

    this.writeProviderMessagesDebugFile(turn, activeTools, entries);
  }

  private writeProviderMessagesDebugFile(
    turn: number,
    activeTools: ToolDefinition[],
    entries: Array<{
      index: number;
      role: Message['role'];
      name?: string;
      tool_call_id?: string;
      tool_calls?: string;
      length: number;
      markers: string[];
      content: string;
    }>,
  ): void {
    try {
      const date = new Date();
      const dateStr = `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`;
      const dir = PathResolver.getLogsPath('provider-messages', dateStr);
      fs.mkdirSync(dir, { recursive: true });
      const safeSession = (this.toolExecutionContext?.sessionId || 'unknown').replace(/[:<>"|?*]/g, '_');
      const filePath = path.join(dir, `${safeSession}.jsonl`);
      fs.appendFileSync(filePath, JSON.stringify({
        entry_type: 'provider_messages',
        timestamp: date.toISOString(),
        session_id: this.toolExecutionContext?.sessionId,
        surface: this.toolExecutionContext?.surface,
        turn,
        tool_count: activeTools.length,
        messages: entries,
      }) + '\n', 'utf-8');
    } catch (error: any) {
      Logger.warning(`[${this.sessionLabel}Turn ${turn}] provider debug file write failed: ${error.message}`);
    }
  }

  private async requestModelResponse(
    messages: Message[],
    activeTools: ToolDefinition[],
    episodeNumber: number,
    callbacks?: RunnerCallbacks,
  ) {
    let streamedText = '';
    const onTextObserved = (text: string) => { streamedText += text; };
    const onRetry: NonNullable<StreamCallbacks['onRetry']> = (attempt, maxRetries, info) => {
      if (streamedText) {
        this.observeTranscript({ type: 'assistant_message', text: streamedText, phase: 'partial', model_call: episodeNumber });
        streamedText = '';
      }
      return callbacks?.onRetry?.(attempt, maxRetries, info);
    };
    const requestOptions: AIRequestOptions = {
      signal: this.toolExecutionContext?.abortSignal,
      ...(this.cacheTraceSink ? {
        modelAttemptSink: this.cacheTraceSink,
        modelAttemptContext: {
          sessionId: this.toolExecutionContext?.sessionId,
          surface: this.toolExecutionContext?.surface,
          episodeId: this.episodeId,
          episodeNumber,
        },
      } : {}),
      promptCacheContext: {
        sessionKey: this.toolExecutionContext?.sessionId || 'unknown',
        ...(this.episodeId ? { currentEpisodeId: this.episodeId } : {}),
        phase: 'normal' as const,
        explicitCaching: true,
      },
      streamOutputMode: callbacks?.onText ? 'live' as const : 'buffered' as const,
    };
    // Project only at the live boundary, including an overflow retry after trimming.
    const project = () => this.sidebarArtifactMessage ? [...messages, this.sidebarArtifactMessage] : messages;
    try {
      if (this.stream) {
        const streamCallbacks: StreamCallbacks = {
          onRetry,
          onTextObserved,
          ...(callbacks?.onText ? { onText: callbacks.onText } : {}),
        };
        return await this.aiService.chatStream(project(), activeTools, streamCallbacks, requestOptions);
      }
      return await this.aiService.chat(project(), activeTools, requestOptions);
    } catch (error: any) {
      if (streamedText) {
        this.observeTranscript({ type: 'assistant_message', text: streamedText, phase: 'partial', model_call: episodeNumber });
        streamedText = '';
      }
      if (!this.isPromptTooLongError(error)) {
        throw error;
      }
      if (this.beforeModelRequest) {
        const guardedError = new Error('CONTEXT_CHECKPOINT_BLOCKED');
        (guardedError as Error & { cause?: unknown }).cause = error;
        throw guardedError;
      }

      Logger.warning('检测到提示词超长，执行紧急上下文裁剪后重试一次');
      this.forceTrimForOverflow(messages);
      const promptTrimmed = this.ensurePromptBudget(messages, activeTools);
      if (promptTrimmed && callbacks?.onThinking) {
        await callbacks.onThinking(PROMPT_BUDGET_TRIM_MESSAGE);
      }

      if (this.stream) {
        const streamCallbacks: StreamCallbacks = {
          onRetry,
          onTextObserved,
          ...(callbacks?.onText ? { onText: callbacks.onText } : {}),
        };
        try {
          return await this.aiService.chatStream(project(), activeTools, streamCallbacks, requestOptions);
        } catch (retryError) {
          if (streamedText) this.observeTranscript({ type: 'assistant_message', text: streamedText, phase: 'partial', model_call: episodeNumber });
          throw retryError;
        }
      }
      return await this.aiService.chat(project(), activeTools, requestOptions);
    }
  }

  private ensurePromptBudget(messages: Message[], tools: ToolDefinition[]): boolean {
    const toolTokens = estimateToolsTokens(tools);
    const messageBudget = Math.max(1, this.maxPromptTokens - toolTokens - this.sidebarArtifactTokens);
    let messageTokens = estimateMessagesTokens(messages);

    if (messageTokens <= messageBudget) {
      return false;
    }

    Logger.warning(
      `[上下文守门] 估算超预算: messages=${messageTokens}, tools=${toolTokens}, budget=${this.maxPromptTokens}`
    );

    // 纯机械裁剪（同步，不调用 AI）
    for (let pass = 0; pass < 3 && messageTokens > messageBudget; pass++) {
      const trimmed = this.hardTrimMessages(messages, messageBudget);
      this.replaceMessages(messages, trimmed);
      messageTokens = estimateMessagesTokens(messages);
    }

    if (messageTokens > messageBudget) {
      const minimal = this.buildMinimalFallback(messages, messageBudget);
      this.replaceMessages(messages, minimal);
      messageTokens = estimateMessagesTokens(messages);
    }

    Logger.info(
      `[上下文守门] 裁剪后: messages=${messageTokens}, tools=${toolTokens}, budget=${this.maxPromptTokens}`
    );
    return true;
  }

  private fitToolsToPromptBudget(tools: ToolDefinition[]): ToolDefinition[] {
    if (tools.length === 0) {
      return tools;
    }

    const toolTokens = estimateToolsTokens(tools);
    const toolBudget = Math.max(1, this.maxPromptTokens - MIN_MESSAGE_BUDGET);
    if (toolTokens <= toolBudget) {
      return tools;
    }

    Logger.warning(
      `[上下文守门] 工具定义超预算: tools=${toolTokens}, toolBudget=${toolBudget}, promptBudget=${this.maxPromptTokens}; 本轮禁用工具定义`
    );
    return [];
  }

  private forceTrimForOverflow(messages: Message[]): void {
    const before = estimateMessagesTokens(messages);
    const target = Math.max(MIN_MESSAGE_BUDGET, Math.floor(before * OVERFLOW_REDUCTION_RATIO));
    const trimmed = this.hardTrimMessages(messages, target);
    this.replaceMessages(messages, trimmed);
  }

  private hardTrimMessages(messages: Message[], targetTokens: number): Message[] {
    const system = messages.filter(msg => msg.role === 'system');
    const nonSystem = messages.filter(msg => msg.role !== 'system');

    const recentCount = Math.min(8, nonSystem.length);
    const old = nonSystem.slice(0, -recentCount).map(msg => this.shrinkMessage(msg, true));
    const recent = nonSystem.slice(-recentCount).map(msg => this.shrinkMessage(msg, false));

    let candidate = [...system, ...old, ...recent];

    while (estimateMessagesTokens(candidate) > targetTokens && old.length > 0) {
      old.shift();
      candidate = [...system, ...old, ...recent];
    }

    while (estimateMessagesTokens(candidate) > targetTokens && recent.length > 2) {
      recent.shift();
      candidate = [...system, ...old, ...recent];
    }

    if (estimateMessagesTokens(candidate) > targetTokens && system.length > 1) {
      const trimmedSystem = [
        system[0],
        ...system.slice(1).map(msg => this.shrinkMessage(msg, true)),
      ];
      candidate = [...trimmedSystem, ...old, ...recent];
    }

    return this.repairToolExchangeMessages(candidate);
  }

  private buildMinimalFallback(messages: Message[], targetTokens: number): Message[] {
    const system = messages.find(msg => msg.role === 'system');
    const nonSystem = messages.filter(msg => msg.role !== 'system');
    const tail = nonSystem.slice(-2).map(msg => this.shrinkMessage(msg, true));

    const result: Message[] = [];
    if (system) {
      result.push(this.shrinkMessage(system, true));
    }
    result.push(...tail);

    return this.fitMessagesToBudget(result, targetTokens);
  }

  private fitMessagesToBudget(messages: Message[], targetTokens: number): Message[] {
    let candidate = this.repairToolExchangeMessages(messages);
    const caps = [600, 320, 160, 80];

    for (const cap of caps) {
      if (estimateMessagesTokens(candidate) <= targetTokens) {
        return candidate;
      }
      candidate = candidate.map((message, index) => (
        this.truncateMessageContent(message, index === 0 ? cap * 2 : cap)
      ));
      candidate = this.repairToolExchangeMessages(candidate);
    }

    while (estimateMessagesTokens(candidate) > targetTokens && candidate.length > 1) {
      candidate.splice(1, 1);
    }

    if (estimateMessagesTokens(candidate) > targetTokens && candidate.length > 0) {
      candidate = [this.truncateMessageContent(candidate[0], 80)];
    }

    return this.repairToolExchangeMessages(candidate);
  }

  private repairToolExchangeMessages(messages: Message[]): Message[] {
    const toolResultIds = new Set(
      messages
        .filter(message => message.role === 'tool' && message.tool_call_id)
        .map(message => message.tool_call_id as string),
    );
    const retainedToolCallIds = new Set<string>();
    const repaired: Message[] = [];

    for (const message of messages) {
      if (message.role !== 'assistant' || !message.tool_calls?.length) {
        repaired.push(message);
        continue;
      }

      const toolCalls = message.tool_calls.filter(toolCall => toolResultIds.has(toolCall.id));
      for (const toolCall of toolCalls) {
        retainedToolCallIds.add(toolCall.id);
      }

      if (toolCalls.length > 0) {
        const providerContent = this.filterProviderContentForTranscript(message, toolCalls);
        repaired.push({
          ...message,
          tool_calls: toolCalls,
          providerContent,
          providerState: providerContent ? message.providerState : undefined,
        });
        continue;
      }

      const content = contentToString(message.content).trim();
      if (content) {
        repaired.push({
          ...message,
          tool_calls: undefined,
          providerContent: undefined,
          providerState: undefined,
        });
      }
    }

    return repaired.filter(message => {
      if (message.role !== 'tool') return true;
      return Boolean(message.tool_call_id && retainedToolCallIds.has(message.tool_call_id));
    });
  }

  private truncateMessageContent(message: Message, maxChars: number): Message {
    const content = contentToString(message.content);
    if (content.length <= maxChars) {
      return message;
    }
    return {
      ...message,
      content: `${content.slice(0, maxChars)}\n...[已截断以适配模型上下文预算，原始 ${content.length} 字符]`,
      tool_calls: undefined,
      providerContent: undefined,
      providerState: undefined,
    };
  }

  private shrinkMessage(message: Message, aggressive: boolean): Message {
    const maxChars = this.resolveMessageCharLimit(message, aggressive);
    const content = contentToString(message.content);
    let nextContent = message.content;

    if (content.length > maxChars) {
      nextContent = content.slice(0, maxChars) + `\n...[已截断，原始 ${content.length} 字符]`;
    }

    if (message.role === 'tool') {
      const toolName = message.name || 'unknown';
      nextContent = `[tool:${toolName}] 历史输出已省略`;
    }

    const next: Message = {
      ...message,
      content: nextContent,
    };

    if (aggressive && next.tool_calls) {
      delete next.tool_calls;
    }

    if (content.length > maxChars || aggressive) {
      delete next.providerContent;
      delete next.providerState;
    }

    return next;
  }

  private resolveMessageCharLimit(message: Message, aggressive: boolean): number {
    if (message.role === 'system') return aggressive ? 1200 : 2400;
    if (message.role === 'user') return aggressive ? 600 : 1200;
    if (message.role === 'assistant') return aggressive ? 400 : 900;
    return aggressive ? 120 : 240;
  }

  private replaceMessages(target: Message[], next: Message[]): void {
    target.length = 0;
    target.push(...next);
  }

  private resolvePromptBudget(maxContextTokens?: number): number {
    if (maxContextTokens && maxContextTokens > 0) {
      return maxContextTokens;
    }

    return resolveModelPromptBudgetTokens(this.resolveModelConfig());
  }

  private resolveModelConfig(): Pick<ChatConfig, 'apiUrl' | 'model' | 'provider' | 'maxTokens' | 'contextWindowTokens'> {
    const serviceConfig = typeof (this.aiService as any).getConfig === 'function'
      ? (this.aiService as any).getConfig()
      : undefined;
    if (serviceConfig && typeof serviceConfig === 'object') {
      return serviceConfig;
    }

    return {};
  }

  private isPromptTooLongError(error: any): boolean {
    const text = String(error?.message || error || '').toLowerCase();
    return (
      text.includes('prompt is too long') ||
      text.includes('maximum context length') ||
      text.includes('context_length_exceeded') ||
      text.includes('input is too long') ||
      text.includes('premature close') ||
      text.includes('exceed the model context limit') ||
      text.includes('exceeds the model context limit') ||
      text.includes('exceed the context limit') ||
      text.includes('exceeds the context limit') ||
      (text.includes('context limit') && text.includes('exceed')) ||
      (text.includes('context window') && (text.includes('exceed') || text.includes('too large') || text.includes('too long')))
    );
  }

  // ─── 429 重试逻辑 ──────────────────────────────────

  private static readonly MAX_RETRIES = 2;
  private static readonly RETRY_BASE_DELAY_MS = 5000;
  /** 检测工具结果是否为 429 限流错误；正文和通用 retryable 标记都不能驱动限流退避。 */
  private static isRateLimitError(result: ToolResult): boolean {
    return isRateLimitErrorCode(result.errorCode);
  }

  /** 带 429 重试的工具执行 */
  /**
   * Execute one tool call with its full observability side effects. Shared by
   * the serial and parallel dispatch paths; throws only when the underlying
   * execution fails — the caller decides how much of the batch to keep.
   */
  private async executeAndRecordToolCall(args: {
    toolCall: ToolCall;
    privateCall?: ToolCall;
    messages: Message[];
    turns: number;
    callbacks?: RunnerCallbacks;
    toolDefinitions: Map<string, ToolDefinition>;
  }): Promise<ToolExecutionOutcome | undefined> {
    const { toolCall, messages, turns, callbacks, toolDefinitions } = args;
    await this.deviceGrantLease?.refresh();
    if (this.stageTaskFollowup()) return;
    const toolName = toolCall.function.name;
    const toolUseId = toolCall.id;
    // Parsing errors must reach the tool executor's recoverable argument handler.
    let toolInput: unknown;
    try { toolInput = JSON.parse(toolCall.function.arguments); } catch { toolInput = toolCall.function.arguments; }
    const transcriptMode = this.getToolTranscriptMode(toolName, toolDefinitions);
    this.observeTranscript({ type: 'tool_started', call_id: toolUseId, name: toolName, arguments: toolCall.function.arguments });
    callbacks?.onToolStart?.(toolName, toolUseId, toolInput);
    Logger.info(`[${this.sessionLabel}Turn ${turns}] 执行工具: ${toolName} | 参数: ${ConversationRunner.truncateForLog(toolCall.function.arguments, 500)}`);
    const toolStart = Date.now();
    // Resolve executor aliases (e.g. Bash -> execute_shell, Read -> read_file)
    // before checking registered definitions so valid aliases are classified
    // accurately while hallucinated names collapse to UNKNOWN_ACTIVITY_TOOL_NAME.
    const resolvedToolName = resolveToolName(toolName);
    const registeredToolName = toolDefinitions.has(resolvedToolName)
      ? resolvedToolName
      : UNKNOWN_ACTIVITY_TOOL_NAME;
    const activityCallId = this.activityObserver
      ? this.emitActivityToolStart(registeredToolName)
      : '';
    let result: ToolResult;
    let abortedByStop = false;
    try {
      const execOutcome = await this.executeToolWithRetry(
        args.privateCall ?? toolCall, messages, this.toolExecutionContext || {}, turns,
      );
      // A rejected call (including malformed JSON) can echo part of the input.
      result = args.privateCall ? { ...execOutcome.result, sensitiveContent: true } : execOutcome.result;
      result = await this.normalizeToolResultImages(result);
      abortedByStop = execOutcome.abortedByStop === true;
    } catch (error) {
      if (this.activityObserver && activityCallId) {
        this.emitActivityToolEndFromError(activityCallId, registeredToolName, error, Date.now() - toolStart);
      }
      throw error;
    }
    const toolDuration = Date.now() - toolStart;
    const reportContent = !result.sensitiveContent ? result.content : softwareHistorySummary(
      args.privateCall && softwareDisplayInput(toolName, toolCall.function.arguments)?.action,
      result.ok === true && !result.errorCode,
    );
    const reportText = contentToString(reportContent);
    if (this.activityObserver && activityCallId) {
      this.emitActivityToolEndFromResult(
        activityCallId,
        registeredToolName,
        result,
        toolDuration,
        abortedByStop,
      );
    }
    if (this.onTranscript) this.runObservation(() => {
      const transcriptResult = sessionToolTranscriptContent(reportContent);
      this.observeTranscript({ type: 'tool_finished', call_id: toolUseId, name: toolName,
        result: transcriptResult.text, ...(transcriptResult.attachments && { attachments: transcriptResult.attachments }), duration_ms: toolDuration });
    });
    this.metrics.recordToolCall(toolName, toolDuration);
    this.promptTraceLogger.recordToolResult(turns, toolCall, { ...result, content: reportContent }, toolDuration);
    Logger.info(`[${this.sessionLabel}Turn ${turns}] 工具完成: ${toolName} | 耗时: ${toolDuration}ms | 结果: ${ConversationRunner.truncateForLog(reportText, 300)}`);
    callbacks?.onToolEnd?.(toolName, toolUseId, reportText);

    const deliveredOutbound = (
      (transcriptMode === 'outbound_message' || transcriptMode === 'outbound_file')
      && result.ok === true
      && !result.errorCode
    );

    const toolContent = prependToolTargetContext(reportContent, result.targetContext);
    this.handleToolDisplay(toolCall, reportText, callbacks);
    return {
      record: {
        toolCall,
        toolName,
        toolContent,
        result,
        newMessages: (result as any).newMessages, // 保存图片等额外消息
      },
      pause: result.controlSignal === 'pause_turn' && !result.errorCode,
      deliveredOutbound,
    };
  }
  private async normalizeToolResultImages(result: ToolResult): Promise<ToolResult> {
    if (result.sensitiveContent || result.errorCode || typeof result.content !== 'string') {
      return result;
    }
    if (!hasEmbeddedImagePayload(result.content)) return result;

    let attachImages = false;
    try {
      const config = typeof (this.aiService as any).getConfig === 'function'
        ? (this.aiService as any).getConfig()
        : {};
      attachImages = isPrimaryModelVisionCapable(config);
    } catch (error: any) {
      Logger.warning(`[上下文守门] 检查读图能力失败，按路径引用处理: ${error?.message ?? error}`);
    }

    try {
      const normalized = await normalizeEmbeddedImageToolContent(result.content, {
        attachImages,
        prepareImageBlock: createImageBlock,
      });
      if (!normalized) return result;

      let content: string | ContentBlock[] = normalized.content;
      if (Array.isArray(content) && result.targetContext && !hasToolTargetContext(normalized.text)) {
        content = content.map((block, index) => (
          index === 0 && block.type === 'text'
            ? { ...block, text: `${result.targetContext}\n\n${block.text}` }
            : block
        ));
      }
      const attached = Array.isArray(content)
        ? content.filter(block => block.type === 'image').length
        : 0;
      Logger.info(
        `[上下文守门] 工具结果内嵌图片已转为附件: images=${normalized.assets.length}, `
        + `removed_chars=${normalized.removedChars}, attached=${attached}`,
      );
      return { ...result, content };
    } catch (error: any) {
      Logger.warning(`[上下文守门] 工具结果内嵌图片转换失败，保留原文: ${error?.message ?? error}`);
      return result;
    }
  }


  private async executeToolWithRetry(
    toolCall: ToolCall,
    messages: Message[],
    context: Partial<ToolExecutionContext>,
    turn: number,
  ): Promise<{ result: ToolResult; abortedByStop?: boolean }> {
    context.abortSignal?.throwIfAborted();
    if (this.shouldContinue?.() === false) {
      return {
        result: {
          tool_call_id: toolCall.id, role: 'tool', name: toolCall.function.name,
          ok: false, content: '任务已停止，操作未派发。', errorCode: 'TOOL_EXECUTION_ERROR', retryable: false,
        },
        abortedByStop: true,
      };
    }
    let lastResult = await this.toolExecutor.executeTool(toolCall, messages, context);

    for (let attempt = 1; attempt <= ConversationRunner.MAX_RETRIES; attempt++) {
      if (!ConversationRunner.isRateLimitError(lastResult)) {
        return { result: lastResult };
      }
      if (context.abortSignal?.aborted) return { result: lastResult, abortedByStop: true };
      if (this.shouldContinue && !this.shouldContinue()) return { result: lastResult, abortedByStop: true };
      if (this.stageTaskFollowup()) return { result: lastResult };
      const delay = ConversationRunner.RETRY_BASE_DELAY_MS * attempt;
      Logger.warning(`[${this.sessionLabel}Turn ${turn}] ${toolCall.function.name} 触发限流 (429)，${delay}ms 后重试 (${attempt}/${ConversationRunner.MAX_RETRIES})`);
      try {
        await abortableDelay(delay, undefined, { signal: context.abortSignal });
      } catch (error) {
        if (!context.abortSignal?.aborted) throw error;
        return { result: lastResult, abortedByStop: true };
      }
      if (context.abortSignal?.aborted) return { result: lastResult, abortedByStop: true };
      if (this.shouldContinue && !this.shouldContinue()) return { result: lastResult, abortedByStop: true };
      if (this.stageTaskFollowup()) return { result: lastResult };
      lastResult = await this.toolExecutor.executeTool(toolCall, messages, context);
    }

    return { result: lastResult };
  }

  private emitActivityToolStart(toolName: string): string {
    if (!this.activityObserver) return '';
    try {
      const result = this.activityObserver.onToolStart(toolName);
      if (typeof result === 'string') return result;
      if (result && typeof (result as PromiseLike<unknown>).then === 'function') {
        Promise.resolve(result).catch(() => undefined);
      }
      return '';
    } catch {
      // Best-effort observer: never alter tool execution control flow.
      return '';
    }
  }

  private emitActivityToolEndFromResult(
    activityCallId: string,
    toolName: string,
    result: ToolResult,
    durationMs: number,
    abortedByStop: boolean,
  ): void {
    if (!this.activityObserver) return;
    try {
      const isOk = result.ok === true && !result.errorCode;
      const outcome: SessionActivityToolOutcome = isOk
        ? 'ok'
        : (abortedByStop || Boolean(this.toolExecutionContext?.abortSignal?.aborted))
          ? 'aborted'
          : 'error';
      const res = this.activityObserver.onToolEnd(
        activityCallId,
        toolName,
        outcome,
        durationMs,
        outcome === 'ok' ? undefined : result.errorCode,
      );
      if (res && typeof (res as PromiseLike<unknown>).then === 'function') {
        Promise.resolve(res).catch(() => undefined);
      }
    } catch {
      // Best-effort observer: never alter tool execution control flow or shadow tool results.
    }
  }

  private emitActivityToolEndFromError(
    activityCallId: string,
    toolName: string,
    error: unknown,
    durationMs: number,
  ): void {
    if (!this.activityObserver) return;
    try {
      const isAbort = Boolean(
        this.toolExecutionContext?.abortSignal?.aborted
        || isActivityCancellationError(error),
      );
      const res = this.activityObserver.onToolEnd(
        activityCallId,
        toolName,
        isAbort ? 'aborted' : 'error',
        durationMs,
      );
      if (res && typeof (res as PromiseLike<unknown>).then === 'function') {
        Promise.resolve(res).catch(() => undefined);
      }
    } catch {
      // Best-effort observer: never shadow the original thrown error.
    }
  }
}
