import { CREDIT_RESUME_INPUT_NOT_FOUND, CreditTaskRuntime, CreditTaskPausedError, currentCreditTask, findSavedCreditInput, isCatsCoCreditProvider, isManualCreditResume, runWithoutCreditTask } from './credit-task-runtime';
import type { SessionInputMetadata } from '../utils/session-log-schema';
import { Message } from '../types';
import type {
  ExecutionScope,
  ScopedDeviceGrant,
  ScopedDeviceSelection,
  ScopedLocalDeviceGrant,
  ScopedLocalFileGrant,
  SessionRoute,
  SkillConnectorGrant,
} from '../types/session-identity';
import * as fs from 'fs';
import * as path from 'path';
import { AIService } from '../utils/ai-service';
import type { CatsLogMemoryBackend } from '../utils/catslog-memory-provider';
import { ToolManager } from '../tools/tool-manager';
import { SkillManager } from '../skills/skill-manager';
import type { TurnSkillSnapshotStore } from '../skills/turn-skill-snapshot';
import {
  ChannelCallbacks,
  CurrentUserApprovalInput,
  DeviceRpcTransport,
  GroupRosterEntry,
  TargetRoutes,
  ThinToolRpcTransport,
  ToolExecutionConfirmationRequest,
  ToolExecutionConfirmationResult,
} from '../types/tool';
import {
  SessionSkillRuntime,
  SkillReloadHandler,
} from '../skills/session-skill-runtime';
import { PromptManager } from '../utils/prompt-manager';
import { Logger } from '../utils/logger';
import { SessionTurnLogger, type SessionLogAgentIdentity } from '../utils/session-turn-logger';
import { MetricsCollector } from '../utils/metrics';
import {
  RuntimeFeedbackInbox,
  RuntimeFeedbackInput,
  RuntimeFeedbackOptions,
} from './runtime-feedback-inbox';
import { TurnLogRecorder } from './turn-log-recorder';
import { TurnContextBuilder } from './turn-context-builder';
import { AgentTurnController, AgentTurnRunError, type MemoryBranchRuntime } from './agent-turn-controller';
import { SessionLifecycleManager } from './session-lifecycle-manager';
import { prepareForkMessages, truncateAtTurn } from './session-fork';
import { PlanRuntime } from './plan-runtime';
import { SubAgentManager } from './sub-agent-manager';
import type { PendingUserInputProvider, TaskFollowupProvider } from './conversation-runner';
import { resolveModelContextWindow } from '../utils/model-context-window';
import { parseSessionKeyV2 } from './session-router';
import {
  ensureIsolatedUnavailableDir,
  ensureIsolatedWorkspaceDirs,
  isDirectoryAllowedForIsolatedCwd,
  resolveIsolatedWorkspaceScope,
  type IsolatedWorkspaceResolution,
} from './workspace-isolation';
import {
  classifyModelError,
  isModelImageSafetyError,
  type ModelErrorCategory,
} from '../utils/model-error-classifier';
import {
  readModelErrorDiagnostics,
  type ModelErrorPhase,
} from '../utils/model-error-observability';
import { stripAssistantArtifactsFromMessages } from '../utils/transcript-artifacts';
import type { PromptTraceSnapshot } from '../utils/prompt-observability';
import { toPromptTurnMetadata } from '../utils/prompt-observability';
import type { StreamRetryInfo } from '../providers/provider';
import {
  reconcileCurrentBotPromptBeforeTurn,
  scheduleCurrentBotPromptReconcile,
} from '../bot-definition/prompt-sync';
import { collectRemoteContextWatermarks } from './remote-context-watermarks';
import {
  collectSentRemoteIds,
  isDuplicateDurableContextEntry,
  type DurableContextDedupState,
} from './durable-context-dedup';
import {
  CHECKPOINT_COMPACTION_COMPLETE_MESSAGE,
  CHECKPOINT_COMPACTION_ERROR_MESSAGE,
  CHECKPOINT_COMPACTION_START_MESSAGE,
  CheckpointCompactionCoordinator,
  CheckpointPersistenceError,
  resolveCheckpointInputLimitTokens,
  type CheckpointCompactionPhase,
  splitDurableAndTransient,
} from './checkpoint-compaction';
import { estimateToolsTokens } from './token-estimator';
import { fitMessagesToBudget } from './context-budget';
import {
  CHECKPOINT_CANDIDATE_DEADLINE_MS,
  CheckpointCandidate,
  createCheckpointSnapshot,
  hashMessages,
  hasCompleteToolExchanges,
  resolveCheckpointSummaryThresholds,
} from './checkpoint-candidate';
import type { SessionRuntimeLogEvent, TurnErrorPayload } from '../utils/session-log-schema';
import {
  isActivityCancellationError,
  type SessionActivitySink,
} from '../observability/session-activity';

export type { RuntimeFeedbackInput, RuntimeFeedbackOptions } from './runtime-feedback-inbox';

export interface DurableRemoteContextEntry {
  source: string;
  id: number;
  role?: 'user' | 'assistant';
  content: string;
}

/**
 * 群历史回填的来源键。回填游标与本运行体发出的 seq 都按它分组。
 */
export const REMOTE_CONTEXT_SOURCE = 'catscompany.agent_context';

export const BUSY_MESSAGE = '正在处理上一条消息，请稍候...';
export const ERROR_MESSAGE = '本次处理未能完成，请稍后再试。';
export const MODEL_TIMEOUT_MESSAGE = '模型响应超时，本轮上下文已保留，请稍后继续。';
export const MODEL_TRANSIENT_ERROR_MESSAGE = '模型服务暂时不可用，请稍后再试。';
export const EMPTY_MODEL_RESPONSE_MESSAGE = '模型本轮未返回有效内容，请重新发送上一条消息；若仍失败，请切换模型或稍后再试。';
export const MODEL_RECOVERY_FAILED_MESSAGE = '模型服务暂时不稳定，系统已尝试自动恢复但仍未成功，请稍后继续。';
export const MODEL_REQUEST_FAILED_MESSAGE = '模型服务暂时不稳定，本次处理未能完成，请稍后继续。';
export const CONTEXT_COMPACTION_START_MESSAGE = CHECKPOINT_COMPACTION_START_MESSAGE;
export const CONTEXT_COMPACTION_COMPLETE_MESSAGE = CHECKPOINT_COMPACTION_COMPLETE_MESSAGE;
export const CONTEXT_COMPACTION_ERROR_MESSAGE = CHECKPOINT_COMPACTION_ERROR_MESSAGE;
export const CONTEXT_CHECKPOINT_BLOCKED_MESSAGE = '上下文检查点创建失败，会话已冻结以保护完整历史。请清空会话或恢复模型配置后重试。';
const CONTEXT_CHECKPOINT_BLOCKED_ERROR = 'CONTEXT_CHECKPOINT_BLOCKED';
const CHECKPOINT_CANDIDATE_TTL_MS = CHECKPOINT_CANDIDATE_DEADLINE_MS;
const CHECKPOINT_PROVIDER_REQUEST_LIMIT = 18;

interface CheckpointContextUsage {
  usedTokens: number;
  toolTokens?: number;
  maxTokens: number;
  usagePercent: number;
}

type CheckpointUsageResolver = (messages: Message[]) => CheckpointContextUsage;

// ─── 接口定义 ───────────────────────────────────────────

/** 共享服务集合 */
export interface AgentServices {
  aiService: AIService;
  /** Dedicated runtime used only by the Memory Search Branch. */
  memoryBranch?: MemoryBranchRuntime;
  /** Device-bound CatsLog read capability used only by the memory branch. */
  catslogMemory?: CatsLogMemoryBackend;
  /** CatsCo MCP 工具桥（可选；把远端定制 Agent 暴露为本地一等工具）。 */
  mcpToolBridge?: import('../mcp/mcp-tool-bridge').CatsCoMcpToolBridge;
  toolManager: ToolManager;
  skillManager: SkillManager;
  /** Optional so tests and embedded legacy runtimes keep their existing path. */
  turnSkillSnapshotStore?: TurnSkillSnapshotStore;
  /** Optional opt-in metadata-only activity sink (main turns only). */
  activitySink?: SessionActivitySink;
}

export type SystemPromptProvider = () => Promise<string> | string;

/** 会话回调（由适配层提供） */
export interface SessionCallbacks {
  onWikiInjection?: (injection: import('./synthetic-observation').WikiInjectionDisplay) => void;
  onText?: (text: string) => void;
  onAssistantText?: (text: string) => void | Promise<void>;
  onThinking?: (thinking: string) => void | Promise<void>;
  onToolStart?: (name: string, toolUseId: string, input: any) => void;
  onToolEnd?: (name: string, toolUseId: string, result: string) => void;
  onToolDisplay?: (name: string, content: string) => void;
  onRetry?: (attempt: number, maxRetries: number, info?: StreamRetryInfo) => void | Promise<void>;
  confirmToolExecution?: (request: ToolExecutionConfirmationRequest) => Promise<ToolExecutionConfirmationResult>;
}

export interface InitSessionOptions {
  callbacks?: SessionCallbacks;
  signal?: AbortSignal;
}

/** 消息处理选项（由平台适配层传入） */
export interface HandleMessageOptions {
  callbacks?: SessionCallbacks;
  /** 平台通道回调，注入到 ToolExecutionContext 供工具使用 */
  channel?: ChannelCallbacks;
  /** 当前 turn 的会话路由快照，用于模型可见的结构化运行上下文 */
  sessionRoute?: SessionRoute;
  /** 当前 turn 的可信执行身份 */
  executionScope?: ExecutionScope;
  /** Trusted speaker metadata kept separate from user-controlled message text. */
  currentUserApprovalInputs?: CurrentUserApprovalInput[] | null;
  /** 当前 turn 的短期 Artifact context ref；不进入模型消息或持久历史。 */
  artifactContextRef?: string;
  resolveSidebarArtifact?: import('./sidebar-artifact-hint').SidebarArtifactResolver;
  /** 当前 turn 的短期 Artifact task ref；不进入模型消息或持久历史。 */
  artifactTaskRef?: string;
  /**
   * 本轮是「另一个 Agent 把这个 bot 当工具调」发起的（平台可信信封里的
   * catsco_bot_call）。只影响本轮注入的一句说明，不进模型历史。
   */
  dispatchedAsTool?: boolean;
  /** Current turn connector capabilities; private runtime state only. */
  skillConnectorGrants?: SkillConnectorGrant[];
  /** 当前本机运行体授权，例如 CatsCo body/device 绑定。 */
  localDeviceGrant?: ScopedLocalDeviceGrant;
  /** 当前 turn 已授权的用户设备资源。 */
  deviceGrants?: ScopedDeviceGrant[];
  /** 服务端为当前 turn 选定的用户设备。 */
  deviceSelection?: ScopedDeviceSelection;
  /** 当前 turn 可用的远程设备 RPC 通道。 */
  deviceRpc?: DeviceRpcTransport;
  thinToolRpc?: ThinToolRpcTransport;
  targetRoutes?: TargetRoutes;
  /**
   * 群成员名单，仅多 bot 群有。
   *
   * 它是状态而非历史：每轮重建、不落盘。写进历史的话，"谁在群里"会随着
   * 成员变动而过期。
   */
  groupRoster?: GroupRosterEntry[];
  /** 当前 turn 已授权的本地文件资源。 */
  localFileGrants?: ScopedLocalFileGrant[];
  /** 当前 turn 专属、给 agent 可见的运行时反馈 */
  runtimeFeedback?: RuntimeFeedbackInput[];
  /** Pulls user messages that arrived while this session was busy. */
  pendingUserInputProvider?: PendingUserInputProvider;
  /** Pulls explicit supplemental text admitted into this run by its channel. */
  taskFollowupProvider?: TaskFollowupProvider;
  transcriptInputIds?: string[];
  /** Optional frozen attribution scope ID for structured activity telemetry. */
  activityScopeId?: string;
  /** Optional opt-out for memory/wiki side-branches (used by external wakeups). */
  skipMemoryBranch?: boolean;
  /** Durable external wakeup inbox record ID for crash-idempotent recovery. */
  wakeupRecordId?: string;
  /** Session-scoped Watch Branch tool & urgent-observation runtime. */
  watchBranchRuntime?: import('../types/tool').WatchBranchToolRuntime;
  /** Trusted CatsCo sidebar UI Bridge runtime handle scoped to the active turn. */
  artifactUIBridge?: import('../types/tool').ArtifactUIBridgeRuntime;
}

export interface HandleExternalWakeupOptions extends HandleMessageOptions {
  /** External wakeup source tag (e.g. `cluster_watcher`). */
  source?: string;
  /** Suppress sending the final assistant text back to the channel. */
  suppressFinalResponse?: boolean;
}

export interface ExternalWakeupReadiness {
  busy: boolean;
  hasActiveSubAgents: boolean;
  checkpointBlocked: boolean;
  creditTaskState?: string;
  finishPending?: boolean;
  manualResumeGuard?: string;
  contextPersistencePending?: boolean;
  admissible: boolean;
  deferStatus?: 'deferred_busy' | 'deferred_paused';
  deferReason?: string;
}

export type ExternalWakeupResult =
  | { status: 'executed'; result: HandleMessageResult }
  | { status: 'deferred_busy'; reason: string }
  | { status: 'deferred_paused'; reason: string };

export interface HandleRuntimeObservationOptions extends HandleMessageOptions {
  /** 内部 observation 来源，例如 subagent_result */
  source?: string;
  /** 为 true 时，observation 仍进入主会话处理和历史，但本轮最终文本不外发给用户。 */
  suppressFinalResponse?: boolean;
  /**
   * 平台触发的系统事件（算力/服务终态回执）允许起**新的** credit 任务。
   *
   * 默认的防重逻辑把「上一个 credit 任务已 completed」时的 observation 当作已完成
   * 任务的回声直接丢弃——这对子智能体结果是对的，但回执总是晚于用户那一轮结束，
   * 于是被静默吃掉：用户永远等不到 agent 自己开口。外部唤醒走的也是这条放行。
   */
  allowNewRootCreditTask?: boolean;
}

/** 命令处理结果 */
export interface CommandResult {
  handled: boolean;
  reply?: string;
  clearRefused?: true;
}

export interface HandleMessageResult {
  text: string;
  visibleToUser: boolean;
  /** Explicit lifecycle result for adapters that expose per-turn task state. */
  taskOutcome?: 'completed' | 'failed' | 'cancelled';
  /** @internal True when the model turn itself completed but final context persistence failed. */
  contextPersistenceFailed?: boolean;
  /** code mode 过程数据（thinking / tool_use / tool_result） */
  newMessages?: import('../types').Message[];
}

export interface SessionCleanupOptions {
  stopSubAgents?: boolean;
  subAgentStopReason?: string;
}

// ─── AgentSession 核心类 ────────────────────────────────

/**
 * AgentSession - 统一的会话核心
 *
 * 持有独立的 messages[]，封装：
 * - 系统提示词构建（幂等）
 * - 记忆搜索 & 注入
 * - 完整消息处理管线（ConversationRunner）
 * - 内置命令 + skill 命令
 * - 并发保护（busy）
 * - session cleanup / reset / clear 调度
 */
export class AgentSession {
  private messages: Message[] = [];
  private initialized = false;
  private busy = false;
  /** A manual checkpoint must share the same session mutation barrier as a turn. */
  private manualCompactionInFlight = false;
  private systemPromptOverride?: SystemPromptProvider;
  private promptTrace?: PromptTraceSnapshot;
  /** 外部请求中断当前 run（例如用户在 busy 时发送"停止"） */
  private interruptRequested = false;
  private activeAbortController: AbortController | null = null;
  private lifecycleGeneration = 0;
  lastActiveAt: number = Date.now();
  private sessionTurnLogger: SessionTurnLogger;
  private turnLogRecorder: TurnLogRecorder;
  private turnContextBuilder = new TurnContextBuilder();
  private turnController: AgentTurnController;
  private checkpointCompactionCoordinator: CheckpointCompactionCoordinator;
  private checkpointCandidateCoordinator: CheckpointCompactionCoordinator;
  private readonly useCheckpointCandidates: boolean;
  private readonly checkpointSummaryStartRatio: number;
  private readonly checkpointSummaryStopRatio: number;
  private checkpointCandidate: CheckpointCandidate | null = null;
  private checkpointCandidatePromise: Promise<boolean> | null = null;
  private checkpointCandidateAbortController: AbortController | null = null;
  private checkpointCandidateSuppressed = false;
  /** A failed candidate still requires serial fallback once the stop point is reached. */
  private checkpointCandidateFallbackRequired = false;
  private checkpointBlockedReason: string | null = null;
  private checkpointCandidateSequence = 0;
  /** Epoch for destructive transcript replacement; tail appends keep the same epoch. */
  private checkpointRevision = 0;
  private skillRuntime: SessionSkillRuntime;
  private runtimeFeedbackInbox = new RuntimeFeedbackInbox();
  private planRuntime = new PlanRuntime();
  private lifecycleManager: SessionLifecycleManager;
  private readonly defaultDirectory: string;
  private readonly metrics = new MetricsCollector();
  private resumeInFlight = false;
  private currentDirectory: string;
  private activeIsolatedWorkspaceResolution: IsolatedWorkspaceResolution = { active: false };
  private creditTask?: CreditTaskRuntime;
  private creditTurnInFlight = false;
  private creditResumeOptions?: HandleMessageOptions;

  constructor(
    public readonly key: string,
    private services: AgentServices,
    private sessionType?: string,
    private readonly sessionRoute?: SessionRoute,
    sessionTurnLogger?: SessionTurnLogger,
  ) {
    const type = sessionType || this.extractSessionType(key);
    this.sessionTurnLogger = sessionTurnLogger ?? new SessionTurnLogger(type, key, sessionLogAgentIdentity(sessionRoute));
    if (sessionTurnLogger) this.sessionTurnLogger.setAgentIdentity(sessionLogAgentIdentity(sessionRoute));
    this.turnLogRecorder = new TurnLogRecorder(this.sessionTurnLogger);
    const modelConfig = typeof (services.aiService as any).getConfig === 'function'
      ? (services.aiService as any).getConfig()
      : {};
    const contextWindow = resolveModelContextWindow(modelConfig);
    const checkpointInputLimit = resolveCheckpointInputLimitTokens(
      contextWindow.contextWindowTokens,
      contextWindow.promptBudgetTokens,
      contextWindow.maxOutputTokens,
    );
    const checkpointSummaryThresholds = resolveCheckpointSummaryThresholds(
      contextWindow.contextWindowTokens,
      checkpointInputLimit,
    );
    this.checkpointSummaryStartRatio = checkpointSummaryThresholds.startTokens
      / contextWindow.contextWindowTokens;
    this.checkpointSummaryStopRatio = checkpointSummaryThresholds.stopTokens
      / contextWindow.contextWindowTokens;
    Logger.info(
      `[${key}] 模型上下文: ${contextWindow.label} window=${contextWindow.contextWindowTokens}, `
      + `summaryStart=${checkpointSummaryThresholds.startTokens}, `
      + `checkpointLimit=${checkpointSummaryThresholds.stopTokens}, `
      + `promptBudget=${contextWindow.promptBudgetTokens}, `
      + `reserve=${contextWindow.safetyReserveTokens}`,
    );
    const checkpointCandidatesEnabled = process.env.XIAOBA_CHECKPOINT_CANDIDATES_ENABLED === 'true';
    this.checkpointCompactionCoordinator = new CheckpointCompactionCoordinator(
      services.aiService,
      {
        maxContextTokens: contextWindow.contextWindowTokens,
        compactionTriggerTokens: checkpointInputLimit,
      },
    );
    this.checkpointCandidateCoordinator = new CheckpointCompactionCoordinator(
      services.aiService,
      {
        maxContextTokens: contextWindow.contextWindowTokens,
        // Eligibility is decided by AgentSession using provider-calibrated
        // usage. Once a snapshot is accepted, this coordinator must summarize
        // it even when its local tokenizer underestimates the provider prompt.
        compactionTriggerTokens: 1,
      },
    );
    this.useCheckpointCandidates = checkpointCandidatesEnabled;
    this.skillRuntime = new SessionSkillRuntime(services.skillManager, key);
    this.lifecycleManager = new SessionLifecycleManager({
      sessionKey: key,
      legacySessionKey: sessionRoute?.legacySessionKey,
      legacyRestoreKey: sessionRoute?.legacyRestoreKey,
      legacyCleanupKey: sessionRoute?.legacyCleanupKey,
      allowLegacySessionFallback: this.shouldAllowLegacySessionFallback(sessionRoute),
      runtimeFeedbackInbox: this.runtimeFeedbackInbox,
    });
    const creditSnapshot = this.lifecycleManager.loadCreditTask();
    if (creditSnapshot && creditSnapshot.enabled !== false
      && (creditSnapshot.state !== 'completed' || creditSnapshot.finishPending) && isCatsCoCreditProvider(modelConfig)) {
      this.creditTask = this.createCreditTask(modelConfig, creditSnapshot);
      if (creditSnapshot.state === 'running') this.creditTask.pause('运行已中断，请手动恢复原任务');
    }
    this.defaultDirectory = this.resolveDefaultDirectory();
    this.currentDirectory = this.loadInitialCurrentDirectory();
    this.turnController = new AgentTurnController({
      sessionKey: key,
      sessionType,
      sessionRoute,
      services,
      skillRuntime: this.skillRuntime,
      planRuntime: this.planRuntime,
      turnContextBuilder: this.turnContextBuilder,
      turnLogRecorder: this.turnLogRecorder,
      workspaceRoot: this.defaultDirectory,
      getCurrentDirectory: () => this.currentDirectory,
      updateCurrentDirectory: directory => this.updateCurrentDirectory(directory),
      maxPromptTokens: checkpointInputLimit,
      checkpointCompactionCoordinator: this.checkpointCompactionCoordinator,
      metrics: this.metrics,
      persistCheckpoint: messages => {
        if (!this.persistCheckpoint(messages)) {
          throw new Error('Failed to persist continuation checkpoint');
        }
      },
      checkpointCandidateBoundary: checkpointCandidatesEnabled ? (messages, tools, promptOverheadTokens, finalizeOnly) => this.handleCheckpointCandidateBoundary(
          messages,
          this.lifecycleGeneration,
          'mid_turn',
          tools ? estimateToolsTokens(tools) : undefined,
          promptOverheadTokens,
          finalizeOnly,
        ) : undefined,
      beforeModelRequest: checkpointCandidatesEnabled ? (messages, tools, promptOverheadTokens = 0) => {
          if (this.checkpointBlockedReason) {
            throw new Error(CONTEXT_CHECKPOINT_BLOCKED_ERROR);
          }
          const toolTokens = estimateToolsTokens(tools);
          const usage = this.getContextUsageInfo(messages, toolTokens, promptOverheadTokens);
          if (usage.usedTokens + (usage.toolTokens || 0)
            > usage.maxTokens * this.checkpointSummaryStopRatio) {
            throw new Error(CONTEXT_CHECKPOINT_BLOCKED_ERROR);
          }
        } : undefined,
    });

    const runtimeFeedbackInbox = this.runtimeFeedbackInbox;
    const subAgentManager = SubAgentManager.getInstance();
    subAgentManager.registerPlatformCallbacks(key, {
      injectMessage: async (text: string) => {
        runtimeFeedbackInbox.enqueue('subagent_feedback', text, {
          maxLength: 2400,
        });
      },
    });
    if (typeof (subAgentManager as any).registerEventLogger === 'function') {
      subAgentManager.registerEventLogger(key, (event, info) => {
        this.sessionTurnLogger.logSubAgentEvent(event, info);
      });
    }
  }

  private resolveDefaultDirectory(): string {
    const toolManager = this.services.toolManager as any;
    const root = typeof toolManager.getWorkspaceRoot === 'function'
      ? toolManager.getWorkspaceRoot()
      : process.cwd();
    return path.resolve(root);
  }

  private loadInitialCurrentDirectory(): string {
    const stored = this.lifecycleManager.loadCurrentDirectory();
    if (stored) {
      const resolved = path.resolve(stored);
      if (this.isExistingDirectory(resolved)) {
        return resolved;
      }
    }
    this.lifecycleManager.saveCurrentDirectory(this.defaultDirectory);
    return this.defaultDirectory;
  }

  private shouldAllowLegacySessionFallback(route?: SessionRoute): boolean {
    // CatsCo legacy keys do not include enough topic/agent identity, so V2 sessions
    // must not restore them as if they were the same conversation.
    return route?.source !== 'catscompany';
  }

  private isExistingDirectory(directory: string): boolean {
    try {
      return fs.existsSync(directory) && fs.statSync(directory).isDirectory();
    } catch {
      return false;
    }
  }

  private updateCurrentDirectory(directory: string): void {
    const resolved = path.resolve(directory);
    if (!this.isExistingDirectory(resolved)) return;
    if (this.activeIsolatedWorkspaceResolution.active) {
      if (!this.activeIsolatedWorkspaceResolution.ok) {
        Logger.info(
          `[会话 ${this.key}] 多用户隔离处于 fail-closed 状态，拒绝持久化工作目录: ${resolved}`,
        );
        return;
      }
      if (!isDirectoryAllowedForIsolatedCwd(resolved, this.activeIsolatedWorkspaceResolution.scope)) {
        Logger.info(
          `[会话 ${this.key}] 拒绝持久化越界工作目录: ${resolved} (允许范围: ${this.activeIsolatedWorkspaceResolution.scope.workDir}, ${this.activeIsolatedWorkspaceResolution.scope.tmpDir})`,
        );
        return;
      }
    }
    if (resolved === this.currentDirectory) return;
    this.currentDirectory = resolved;
    this.lifecycleManager.saveCurrentDirectory(resolved);
  }

  private resetCurrentDirectory(): void {
    const target = this.activeIsolatedWorkspaceResolution.active
      ? (this.activeIsolatedWorkspaceResolution.ok
        ? this.activeIsolatedWorkspaceResolution.scope.workDir
        : ensureIsolatedUnavailableDir(this.defaultDirectory, this.key))
      : this.defaultDirectory;
    this.currentDirectory = target;
    if (!this.activeIsolatedWorkspaceResolution.active || this.activeIsolatedWorkspaceResolution.ok) {
      this.lifecycleManager.saveCurrentDirectory(target);
    }
  }

  private syncIsolatedWorkspaceForTurn(executionScope?: ExecutionScope): void {
    const surface = this.sessionRoute?.source
      || this.sessionType
      || (this.key.startsWith('cc_') ? 'catscompany' : this.extractSessionType(this.key));
    const resolution = resolveIsolatedWorkspaceScope(
      this.defaultDirectory,
      executionScope,
      this.key,
      process.env,
      surface,
    );
    this.activeIsolatedWorkspaceResolution = resolution;
    if (!resolution.active) {
      return;
    }
    if (!resolution.ok) {
      // Fail-closed: never fall back to the shared workspace root or keep a previous user's directory.
      this.currentDirectory = ensureIsolatedUnavailableDir(this.defaultDirectory, this.key);
      return;
    }
    ensureIsolatedWorkspaceDirs(resolution.scope);
    if (!this.isExistingDirectory(this.currentDirectory)
      || !isDirectoryAllowedForIsolatedCwd(this.currentDirectory, resolution.scope)) {
      this.currentDirectory = resolution.scope.workDir;
      this.lifecycleManager.saveCurrentDirectory(resolution.scope.workDir);
    }
  }

  private extractSessionType(key: string): string {
    const parsedV2 = parseSessionKeyV2(key);
    if (parsedV2) {
      if (parsedV2.source === 'catscompany') return 'catscompany';
      if (parsedV2.source === 'feishu') return 'feishu';
      if (parsedV2.source === 'weixin') return 'weixin';
    }
    if (key.startsWith('catscompany:')) return 'catscompany';
    if (key.startsWith('feishu:')) return 'feishu';
    if (key.startsWith('user:')) return 'weixin';
    return 'chat';
  }

  runWithLogContext<T>(fn: () => T): T {
    return Logger.withSessionContext(this.key, this.sessionTurnLogger, fn);
  }

  private withLogContext<T>(fn: () => T): T {
    return this.runWithLogContext(fn);
  }

  setSystemPromptProvider(provider: SystemPromptProvider): void {
    if (this.initialized) {
      throw new Error('Cannot set system prompt provider after session initialization');
    }
    this.systemPromptOverride = provider;
  }

  setSkillReloadHandler(handler: SkillReloadHandler): void {
    this.skillRuntime.setReloadHandler(handler);
  }

  // ─── 初始化 ─────────────────────────────────────────

  /** 构建系统提示词（幂等初始化；已初始化会话在下一轮开始前可热加载） */
  async init(options: InitSessionOptions = {}): Promise<void> {
    if (this.initialized) return;
    const lifecycleGeneration = this.lifecycleGeneration;
    const initSignal = options.signal ?? this.activeAbortController?.signal;
    const { systemPrompt, promptTrace } = await this.buildCurrentSystemPrompt();
    if (initSignal?.aborted || this.interruptRequested || lifecycleGeneration !== this.lifecycleGeneration) {
      Logger.info(`[会话 ${this.key}] 初始化期间会话已重置，忽略旧初始化结果`);
      return;
    }
    this.applyPromptTrace(promptTrace, 'init');
    this.initialized = true;
    const initialSystemMessages: Message[] = [];
    if (systemPrompt.trim()) {
      initialSystemMessages.push({ role: 'system', content: systemPrompt });
    }
    if (initialSystemMessages.length > 0) {
      this.messages.unshift(...initialSystemMessages);
    }
    const injectedContext = this.messages.filter(message => message.__injected);
    if (injectedContext.length > 0) {
      this.messages = this.messages.filter(message => !message.__injected);
    }

    // 加载上次会话摘要（本地文件兜底）
    // 已移除摘要机制

    // 从 DB 恢复未归档的消息
    const restoredMessages = this.lifecycleManager.consumePendingRestore();
    if (restoredMessages.length > 0) {
      this.messages.push(...restoredMessages);
      Logger.info(`[会话 ${this.key}] 已恢复 ${restoredMessages.length} 条消息`);

      const usage = this.getContextUsageInfo(this.messages);
      Logger.info(`[${this.key}] 恢复后上下文: ${usage.usedTokens}/${usage.maxTokens} tokens (${usage.usagePercent}%)`);

      const compactionSignal = initSignal;
      const messagesBeforeRestoreCompaction = stripAssistantArtifactsFromMessages(this.messages);
      const compactionResult = await this.compactContextIfNeeded(
        messagesBeforeRestoreCompaction,
        'restore',
        compactionSignal,
        options.callbacks,
        false,
        0,
      );
      if (compactionSignal?.aborted || this.interruptRequested || lifecycleGeneration !== this.lifecycleGeneration) {
        Logger.info(`[会话 ${this.key}] 当前请求已取消或会话已重置，忽略恢复压缩的旧结果`);
        return;
      }
      if (compactionResult.compacted) {
        if (this.persistCheckpoint(compactionResult.messages)) {
          this.messages = compactionResult.messages;
          await this.notifyContextCompaction(options.callbacks, CONTEXT_COMPACTION_COMPLETE_MESSAGE);
        } else {
          Logger.error(`[会话 ${this.key}] 恢复检查点持久化失败，停止初始化以保留原始上下文`);
          this.messages = messagesBeforeRestoreCompaction;
          await this.notifyContextCompaction(options.callbacks, CONTEXT_COMPACTION_ERROR_MESSAGE);
          throw new CheckpointPersistenceError();
        }
      } else {
        this.messages = compactionResult.messages;
      }
    }

    if (injectedContext.length > 0) {
      this.messages.push(...injectedContext);
    }
  }

  // ─── 消息处理 ───────────────────────────────────────

  private static readonly MAX_INJECTED_CONTEXT = 30;

  /** 静默注入瞬时运行上下文，不触发 AI 推理。超过上限自动丢弃最早的注入消息。 */
  injectContext(text: string): void {
    this.messages.push({ role: 'user', content: text, __injected: true });
    this.lastActiveAt = Date.now();
    this.enforceInjectedContextLimit();
  }

  /**
   * 追加远端耐久会话历史。先恢复本地会话，再纳入统一 token 压缩并落盘；
   * 调用方只有在返回 true 后才能推进远端游标，避免崩溃或写盘失败造成永久漏历史。
   */
  async appendDurableContext(
    inputs: Array<string | DurableRemoteContextEntry>,
    cursorUpdate?: { source: string; cursor: number },
  ): Promise<boolean> {
    const lifecycleGeneration = this.lifecycleGeneration;
    await this.init();
    if (lifecycleGeneration !== this.lifecycleGeneration) return false;

    const knownRemoteIds = new Set(this.messages
      .filter(message => message.__remoteContextSource && Number(message.__remoteContextId) > 0)
      .map(message => `${message.__remoteContextSource}:${message.__remoteContextId}`));
    const dedupState: DurableContextDedupState = {
      knownRemoteIds,
      watermarks: collectRemoteContextWatermarks(this.messages),
      // 本运行体发出的 seq：本机那条落盘时还没有 id（saveContext 在 reply 之前
      // 就执行完了），发送成功后把 seq 记进运行态，这里才能认出远端副本。
      sentRemoteIds: collectSentRemoteIds(
        REMOTE_CONTEXT_SOURCE,
        this.lifecycleManager.loadSentRemoteIds(REMOTE_CONTEXT_SOURCE),
      ),
    };
    const durableEntries = inputs
      .map(input => typeof input === 'string'
        ? { content: input }
        : input)
      .filter(entry => typeof entry.content === 'string' && entry.content.trim())
      .filter(entry => !isDuplicateDurableContextEntry(entry, dedupState));
    if (durableEntries.length === 0) {
      return cursorUpdate
        ? this.lifecycleManager.saveRemoteContextCursor(cursorUpdate.source, cursorUpdate.cursor)
        : true;
    }
    const messagesBeforeAppend = [...this.messages];
    this.messages.push(...durableEntries.map(entry => ({
      role: 'role' in entry && entry.role === 'assistant' ? 'assistant' as const : 'user' as const,
      content: entry.content,
      ...('source' in entry && 'id' in entry ? {
        __remoteContextSource: entry.source,
        __remoteContextId: entry.id,
      } : {}),
    })));
    const messagesBeforeCompaction = stripAssistantArtifactsFromMessages(this.messages);
    const compactionResult = await this.compactContextIfNeeded(
      messagesBeforeCompaction,
      'restore',
      undefined,
      undefined,
      false,
      0,
    );
    if (lifecycleGeneration !== this.lifecycleGeneration) return false;
    this.messages = compactionResult.messages;
    this.lastActiveAt = Date.now();
    if (!this.lifecycleManager.saveContext(this.messages)) {
      this.messages = messagesBeforeAppend;
      return false;
    }
    if (!cursorUpdate) return true;
    if (this.lifecycleManager.saveRemoteContextCursor(cursorUpdate.source, cursorUpdate.cursor)) return true;

    this.messages = messagesBeforeAppend;
    if (!this.lifecycleManager.saveContext(this.messages)) {
      Logger.error(`[${this.key}] 远端游标落盘失败后，本地历史回滚也失败`);
    }
    return false;
  }

  getRemoteContextCursor(source: string): number {
    return this.lifecycleManager.loadRemoteContextCursor(source);
  }

  saveRemoteContextCursor(source: string, cursor: number): boolean {
    return this.lifecycleManager.saveRemoteContextCursor(source, cursor);
  }

  /**
   * 记下本运行体发出的消息 seq。
   *
   * 回填去重按 `source:id` 走，而本机发出的消息落盘时还没有 id——`saveContext`
   * 在 `reply` 之前就执行完了（见 conversation-runner 的最终消息入列与
   * index.ts 的发送顺序）。把发出的 seq 记在这里，回填时就能认出「远端那条就是
   * 我发的」，不必靠比对正文——正文会被拆段、剥前缀、被服务端改写，三种形态都
   * 比不上一个 id。
   */
  recordSentRemoteIds(source: string, ids: number[]): boolean {
    return this.lifecycleManager.recordSentRemoteIds(source, ids);
  }

  /**
   * 注入给 agent 可见的运行时反馈。
   * 反馈会暂存在 turn-scoped buffer，下一次真正执行 handleMessage 时才进入本轮上下文。
   */
  injectRuntimeFeedback(
    source: string,
    message: string,
    options: RuntimeFeedbackOptions = {},
  ): boolean {
    const enqueued = this.runtimeFeedbackInbox.enqueue(source, message, options);
    if (enqueued) {
      this.lastActiveAt = Date.now();
    }
    return enqueued;
  }

  /**
   * 完整消息处理管线：记忆搜索 → AI 推理 → 工具循环 → 同步历史
   *
   * @param text 用户消息文本
   * @param callbacksOrOptions 旧签名兼容 SessionCallbacks，新签名用 HandleMessageOptions
   */
  recordInputReceipt(content: string | import('../types').ContentBlock[], metadata?: SessionInputMetadata): string {
    return this.sessionTurnLogger.recordInputReceipt(content, metadata);
  }

  /**
   * 当前会话是否停在暂停态（额度/402 暂停，或结算未完成）。
   *
   * 暂停态下 runtime observation 一律返回暂停提示而不执行，平台回执
   * （算力/服务 run）因此拿不到模型回合。调用方据此改成直接给用户一条
   * 可读摘要，既不打断暂停中的任务，也不把回执悄悄丢掉。
   */
  isCreditTaskPaused(): boolean {
    const snapshot = this.creditTask?.snapshot;
    return !!snapshot && (snapshot.state === 'paused' || snapshot.finishPending === true);
  }
  async handleMessage(
    text: string | import('../types').ContentBlock[],
    callbacksOrOptions?: SessionCallbacks | HandleMessageOptions,
  ): Promise<HandleMessageResult> {
    return this.handleInput(text, callbacksOrOptions);
  }

  /**
   * 处理 runtime observation（例如子 agent 完成结果）。
   *
   * 对外部模型 API 来说它仍是 role=user 的一轮输入；CatsCo 内部保留
   * __runtimeObservation/runtimeObservationSource 标记，避免和真实用户追加消息混淆。
   */
  async handleRuntimeObservation(
    text: string,
    options: HandleRuntimeObservationOptions = {},
  ): Promise<HandleMessageResult> {
    const { source = 'runtime_observation', ...handleOptions } = options;
    return this.handleInput(
      text,
      handleOptions,
      source,
      options.suppressFinalResponse === true,
      undefined,
      options.allowNewRootCreditTask === true,
    );
  }

  /**
   * Checks whether a durable external wakeup record ID has already been persisted
   * in this session's durable message history (preventing duplicate model/tool
   * execution if the process crashed after `saveContext` but before inbox ack).
   */
  hasPersistedWakeupRecord(recordId: string): boolean {
    const id = String(recordId || '').trim();
    if (!id) return false;
    const inMemory = this.messages.some(m => m.__wakeupRecordId === id);
    if (inMemory) return true;
    const persisted = this.lifecycleManager.loadContextForResume();
    return persisted.some(m => m.__wakeupRecordId === id);
  }

  /**
   * Read-only inspection of whether this session can currently accept an external wakeup turn.
   * Never mutates `lastActiveAt` or credit task state.
   */
  getExternalWakeupReadiness(): ExternalWakeupReadiness {
    const hasActiveSubAgents = SubAgentManager.getInstance().hasActiveForParent(this.key);
    const busy = this.busy || this.creditTurnInFlight || this.manualCompactionInFlight;
    const checkpointBlocked = Boolean(this.checkpointBlockedReason);
    const snap = this.creditTask?.snapshot;
    const creditTaskState = snap?.state;
    const finishPending = snap?.finishPending;
    const manualResumeGuard = snap?.manualResumeGuard;
    const contextPersistencePending = snap?.contextPersistencePending;

    if (busy || hasActiveSubAgents) {
      return {
        busy,
        hasActiveSubAgents,
        checkpointBlocked,
        creditTaskState,
        finishPending,
        manualResumeGuard,
        contextPersistencePending,
        admissible: false,
        deferStatus: 'deferred_busy',
        deferReason: hasActiveSubAgents ? 'active_subagents' : 'session_busy',
      };
    }
    if (checkpointBlocked) {
      return {
        busy,
        hasActiveSubAgents,
        checkpointBlocked,
        creditTaskState,
        finishPending,
        manualResumeGuard,
        contextPersistencePending,
        admissible: false,
        deferStatus: 'deferred_paused',
        deferReason: 'checkpoint_blocked',
      };
    }
    if (snap) {
      if (snap.state === 'running') {
        return {
          busy,
          hasActiveSubAgents,
          checkpointBlocked,
          creditTaskState,
          finishPending,
          manualResumeGuard,
          contextPersistencePending,
          admissible: false,
          deferStatus: 'deferred_busy',
          deferReason: 'credit_task_running',
        };
      }
      if (
        snap.state === 'paused'
        || snap.finishPending
        || snap.manualResumeGuard === 'review'
        || snap.contextPersistencePending
      ) {
        return {
          busy,
          hasActiveSubAgents,
          checkpointBlocked,
          creditTaskState,
          finishPending,
          manualResumeGuard,
          contextPersistencePending,
          admissible: false,
          deferStatus: 'deferred_paused',
          deferReason: snap.finishPending
            ? 'credit_task_finish_pending'
            : snap.contextPersistencePending
              ? 'credit_task_context_persistence_pending'
              : 'credit_task_paused',
        };
      }
    }
    return {
      busy,
      hasActiveSubAgents,
      checkpointBlocked,
      creditTaskState,
      finishPending,
      manualResumeGuard,
      contextPersistencePending,
      admissible: true,
    };
  }

  /**
   * Idle-safe external wakeup entry point.
   *
   * Always detaches from any outer CreditTask AsyncLocalStorage scope, enforces
   * strict 5-state pre-admission checks so paused/running tasks are never clobbered,
   * allows opening a fresh root credit task when the previous task is `completed`,
   * and disables unnecessary memory/wiki side-branches by default.
   */
  async handleExternalWakeup(
    text: string,
    options: HandleExternalWakeupOptions = {},
  ): Promise<ExternalWakeupResult> {
    return runWithoutCreditTask(async () => {
      const readiness = this.getExternalWakeupReadiness();
      if (!readiness.admissible) {
        if (readiness.deferStatus === 'deferred_paused') {
          return { status: 'deferred_paused', reason: readiness.deferReason || 'credit_task_paused' };
        }
        return { status: 'deferred_busy', reason: readiness.deferReason || 'session_busy' };
      }
      const {
        source = 'external_wakeup',
        suppressFinalResponse = false,
        skipMemoryBranch = true,
        ...handleOptions
      } = options;
      const normalizedSource = source.startsWith('external_wakeup:') ? source : `external_wakeup:${source}`;
      const result = await this.handleInput(
        text,
        { ...handleOptions, skipMemoryBranch },
        normalizedSource,
        suppressFinalResponse === true,
        undefined,
        true,
      );
      return { status: 'executed', result };
    });
  }

  private createCreditTask(
    config: import('../types').ChatConfig,
    snapshot?: import('./credit-task-runtime').CreditTaskSnapshot,
  ): CreditTaskRuntime {
    return new CreditTaskRuntime(config, snapshot, state => this.lifecycleManager.saveCreditTask(state));
  }

  private async handleInput(
    text: string | import('../types').ContentBlock[],
    callbacksOrOptions?: SessionCallbacks | HandleMessageOptions,
    runtimeObservationSource?: string,
    suppressFinalResponse = false,
    resumeTask?: CreditTaskRuntime,
    allowNewRootCreditTask = false,
  ): Promise<HandleMessageResult> {
    const config = this.services.aiService.getConfig?.() ?? {};
    const creditProvider = isCatsCoCreditProvider(config);
    const inherited = currentCreditTask();
    const newUserInput = !resumeTask && !runtimeObservationSource && !inherited
      && (callbacksOrOptions as HandleMessageOptions | undefined)?.dispatchedAsTool !== true;
    if (this.busy || this.creditTurnInFlight || this.manualCompactionInFlight) {
      return { text: BUSY_MESSAGE, visibleToUser: true };
    }
    if (newUserInput && this.checkpointBlockedReason) {
      return this.executeInput(text, callbacksOrOptions);
    }
    const previous = this.creditTask;
    if (previous && (previous.snapshot.state === 'paused' || previous.snapshot.finishPending) && !resumeTask) {
      if (!newUserInput || SubAgentManager.getInstance().hasActiveForParent(this.key)) {
        return { text: previous.pauseMessage, visibleToUser: true, taskOutcome: 'failed' };
      }
      if (!this.lifecycleManager.parkCreditTask(previous.snapshot.taskId)) {
        return { text: '会话状态保存失败，本次消息未执行。', visibleToUser: true, taskOutcome: 'failed' };
      }
      this.creditTask = undefined;
      this.creditResumeOptions = undefined;
    }
    if (!creditProvider) {
      return this.executeInput(text, callbacksOrOptions, runtimeObservationSource, suppressFinalResponse);
    }
    if (runtimeObservationSource && !resumeTask && !allowNewRootCreditTask
      && (inherited?.snapshot.state === 'completed' || this.creditTask?.snapshot.state === 'completed')) {
      return { text: '', visibleToUser: false, taskOutcome: 'completed' };
    }
    if (!resumeTask && !runtimeObservationSource && this.creditTask?.snapshot.state === 'running' && !inherited) {
      return { text: '原任务的子步骤仍在执行，请等待结束后再启动新任务。', visibleToUser: true, taskOutcome: 'failed' };
    }
    const task = resumeTask ?? inherited
      ?? (runtimeObservationSource && this.creditTask?.snapshot.state === 'running' ? this.creditTask : undefined)
      ?? this.createCreditTask(config);
    if (callbacksOrOptions && !resumeTask) {
      const { resolveSidebarArtifact: _episodeOnly, ...resumeOptions } = callbacksOrOptions as HandleMessageOptions;
      this.creditResumeOptions = resumeOptions;
    }
    this.creditTask = task;
    this.creditTurnInFlight = true;
    this.interruptRequested = false;
    const ownsParentTurn = !inherited || Boolean(resumeTask);
    const admissionGeneration = this.lifecycleGeneration;
    const execute = async (): Promise<HandleMessageResult> => {
      const releaseParentTurn = task.enterParentTurn({ resetCompleted: ownsParentTurn });
      const settleParentTurn = async (): Promise<void> => {
        releaseParentTurn();
        if (ownsParentTurn) await task.complete();
        else await task.settleIfComplete();
      };
      try {
        if (resumeTask) {
          if (task.snapshot.manualResumeGuard === 'budget' && !isManualCreditResume(this.key)) {
            throw task.pause('无法校验原任务的会话上下文，请检查原模型和会话状态');
          }
          await task.resume();
          if (this.checkpointBlockedReason && !await this.resumeCheckpoint()) {
            throw task.pause('检查点尚未恢复，请稍后手动执行 /resume');
          }
        }
        else {
          if (allowNewRootCreditTask) {
            // External wakeups own crash retries in WakeupInbox (deduplicated via
            // `__wakeupRecordId`). Leave `pendingInput` unset so manual `/resume`
            // after a quota/402 pause continues from saved progress without
            // re-submitting `credit_resume_first_input`, and never deadlocks `/resume`.
            task.snapshot.pendingInput = undefined;
          } else if (!task.snapshot.startSent) {
            task.snapshot.pendingInput = text;
          }
          await task.start();
          await task.status();
        }
        if (this.interruptRequested || admissionGeneration !== this.lifecycleGeneration) {
          await settleParentTurn();
          return { text: '已停止当前请求。', visibleToUser: true, taskOutcome: 'cancelled' };
        }
        const result = await this.executeInput(text, callbacksOrOptions, runtimeObservationSource, suppressFinalResponse);
        if (result.contextPersistenceFailed) {
          // Model/tools already executed: purge replayable pendingInput and lock manual
          // resume against re-submitting `credit_resume_first_input` before settling.
          // Do NOT clear these guards until `finish()` itself confirms Relay settlement
          // (so in-flight SubAgents keep the anti-replay lock intact across restarts).
          task.snapshot.pendingInput = undefined;
          task.snapshot.manualResumeGuard = 'review';
          task.snapshot.contextPersistencePending = true;
          task.persist();
          if (ownsParentTurn) {
            releaseParentTurn();
            try {
              await task.complete();
            } catch {
              Logger.warning('会话历史持久化失败后，任务结束确认待同步，已锁定防重放保护。');
              if (!task.snapshot.finishPending) {
                task.markContextPersistenceFailed();
              }
            }
          } else {
            task.markContextPersistenceFailed();
          }
          return result;
        }
        if (task.snapshot.state !== 'paused') {
          if (result.taskOutcome === 'completed' || result.taskOutcome === 'cancelled' || task.snapshot.enabled === false) {
            try { await settleParentTurn(); }
            catch { Logger.warning('任务结束确认待同步，保留本轮回复。'); }
          } else {
            task.pause(result.text || '本次消息处理失败，已保留进度。');
          }
        }
        return result;
      } catch (error) {
        if (this.messages.length) this.lifecycleManager.saveContext(this.messages);
        return { text: error instanceof CreditTaskPausedError ? error.message : String((error as Error).message || error),
          visibleToUser: true, taskOutcome: 'failed' };
      } finally {
        releaseParentTurn();
        this.creditTurnInFlight = false;
      }
    };
    return task.run(() => resumeTask && !this.checkpointBlockedReason
      && config.model === 'deepseek-flash' && config.openaiApiMode === 'responses'
      ? task.runManualResume(this.key, this.messages.length ? this.messages : this.lifecycleManager.loadContextForResume(), execute)
      : execute());
  }

  private async executeInput(
    text: string | import('../types').ContentBlock[],
    callbacksOrOptions?: SessionCallbacks | HandleMessageOptions,
    runtimeObservationSource?: string,
    suppressFinalResponse = false,
  ): Promise<HandleMessageResult> {
    return this.withLogContext(async () => {
      // 兼容旧签名：如果传入的对象有 onText/onToolStart 等字段，视为 SessionCallbacks
      let callbacks: SessionCallbacks | undefined;
      let channel: ChannelCallbacks | undefined;
      let sessionRoute: SessionRoute | undefined;
      let executionScope: ExecutionScope | undefined;
      let currentUserApprovalInputs: CurrentUserApprovalInput[] | null | undefined;
      let artifactContextRef: string | undefined;
      let resolveSidebarArtifact: HandleMessageOptions['resolveSidebarArtifact'];
      let artifactTaskRef: string | undefined;
      let skillConnectorGrants: SkillConnectorGrant[] | undefined;
      let localDeviceGrant: ScopedLocalDeviceGrant | undefined;
      let deviceGrants: ScopedDeviceGrant[] | undefined;
      let deviceSelection: ScopedDeviceSelection | undefined;
      let deviceRpc: DeviceRpcTransport | undefined;
      let thinToolRpc: ThinToolRpcTransport | undefined;
      let targetRoutes: TargetRoutes | undefined;
      let groupRoster: GroupRosterEntry[] | undefined;
      let dispatchedAsTool: boolean | undefined;
      let localFileGrants: ScopedLocalFileGrant[] | undefined;
      let runtimeFeedbackInputs: RuntimeFeedbackInput[] = [];
      let pendingUserInputProvider: PendingUserInputProvider | undefined;
      let taskFollowupProvider: TaskFollowupProvider | undefined;
      let transcriptInputIds: string[] | undefined;
      let activityScopeId: string | undefined;
      let skipMemoryBranch: boolean | undefined;
      let wakeupRecordId: string | undefined;
      let watchBranchRuntime: import('../types/tool').WatchBranchToolRuntime | undefined;
      let artifactUIBridge: import('../types/tool').ArtifactUIBridgeRuntime | undefined;

      if (callbacksOrOptions) {
        if (
          'channel' in callbacksOrOptions
          || 'sessionRoute' in callbacksOrOptions
          || 'executionScope' in callbacksOrOptions
          || 'currentUserApprovalInputs' in callbacksOrOptions
          || 'artifactContextRef' in callbacksOrOptions
          || 'resolveSidebarArtifact' in callbacksOrOptions
          || 'artifactTaskRef' in callbacksOrOptions
          || 'skillConnectorGrants' in callbacksOrOptions
          || 'localDeviceGrant' in callbacksOrOptions
          || 'deviceGrants' in callbacksOrOptions
          || 'deviceSelection' in callbacksOrOptions
          || 'deviceRpc' in callbacksOrOptions
          || 'thinToolRpc' in callbacksOrOptions
          || 'targetRoutes' in callbacksOrOptions
          || 'localFileGrants' in callbacksOrOptions
          || 'callbacks' in callbacksOrOptions
          || 'runtimeFeedback' in callbacksOrOptions
          || 'pendingUserInputProvider' in callbacksOrOptions
          || 'taskFollowupProvider' in callbacksOrOptions
          || 'transcriptInputIds' in callbacksOrOptions
          || 'activityScopeId' in callbacksOrOptions
          || 'skipMemoryBranch' in callbacksOrOptions
          || 'wakeupRecordId' in callbacksOrOptions
          || 'watchBranchRuntime' in callbacksOrOptions
          || 'artifactUIBridge' in callbacksOrOptions
        ) {
          // 新签名 HandleMessageOptions
          const opts = callbacksOrOptions as HandleMessageOptions;
          callbacks = opts.callbacks;
          channel = opts.channel;
          sessionRoute = opts.sessionRoute;
          executionScope = opts.executionScope;
          currentUserApprovalInputs = opts.currentUserApprovalInputs;
          artifactContextRef = opts.artifactContextRef;
          resolveSidebarArtifact = opts.resolveSidebarArtifact;
          artifactTaskRef = opts.artifactTaskRef;
          skillConnectorGrants = opts.skillConnectorGrants;
          localDeviceGrant = opts.localDeviceGrant;
          deviceGrants = opts.deviceGrants;
          deviceSelection = opts.deviceSelection;
          deviceRpc = opts.deviceRpc;
          thinToolRpc = opts.thinToolRpc;
          targetRoutes = opts.targetRoutes;
          groupRoster = opts.groupRoster;
          dispatchedAsTool = opts.dispatchedAsTool;
          localFileGrants = opts.localFileGrants;
          runtimeFeedbackInputs = opts.runtimeFeedback || [];
          // Queued user goals must reach their own start gate after this task ends.
          pendingUserInputProvider = this.creditTask?.snapshot.enabled === true ? undefined : opts.pendingUserInputProvider;
          taskFollowupProvider = opts.taskFollowupProvider;
          transcriptInputIds = opts.transcriptInputIds;
          activityScopeId = opts.activityScopeId;
          skipMemoryBranch = opts.skipMemoryBranch;
          wakeupRecordId = opts.wakeupRecordId;
          watchBranchRuntime = opts.watchBranchRuntime;
          artifactUIBridge = opts.artifactUIBridge;
        } else {
          // 旧签名 SessionCallbacks
          callbacks = callbacksOrOptions as SessionCallbacks;
        }
      }

      // A few compatibility paths create a session from a legacy string key
      // before the first routed message arrives. Enrich the logger at the
      // turn boundary so those sessions still emit the PR391 envelope; a
      // conflicting route is retained as a warning and never relabels the
      // existing stream.
      if (sessionRoute) {
        const accepted = this.sessionTurnLogger.setAgentIdentity(sessionLogAgentIdentity(sessionRoute));
        if (!accepted) {
          Logger.warning(`[会话 ${this.key}] 忽略与既有日志流冲突的 Agent identity`);
        }
      }

      if (!runtimeObservationSource && !transcriptInputIds?.length) {
        transcriptInputIds = [this.recordInputReceipt(text)];
      }

      if (this.busy || this.manualCompactionInFlight) {
        return { text: BUSY_MESSAGE, visibleToUser: true };
      }
      if (this.checkpointBlockedReason) {
        return {
          text: CONTEXT_CHECKPOINT_BLOCKED_MESSAGE,
          visibleToUser: true,
          taskOutcome: 'failed',
        };
      }
      const lifecycleGeneration = this.lifecycleGeneration;

      const runtimeFeedback = this.consumeRuntimeFeedback(runtimeFeedbackInputs);

      // 按"单次消息"统计 metrics，避免跨轮次累积导致定位困难
      this.metrics.reset();

      this.busy = true;
      this.interruptRequested = false;
      this.activeAbortController = new AbortController();
      this.lastActiveAt = Date.now();
      const turnStartedAt = Date.now();
      let failurePhase: ModelErrorPhase = 'pre_turn_compaction';

      try {
        await reconcileCurrentBotPromptBeforeTurn();
        await this.refreshSystemPromptIfNeeded(lifecycleGeneration, this.activeAbortController.signal);
      } catch (error: any) {
        Logger.warning(`[会话 ${this.key}] Prompt 热加载失败，继续使用上一版: ${error?.message || error}`);
      }

      try {
        const messagesBeforeCompaction = stripAssistantArtifactsFromMessages(this.messages);
        const messagesForCompaction = await this.handleCheckpointCandidateBoundary(
          messagesBeforeCompaction,
          lifecycleGeneration,
          'pre_turn',
          0,
        );
        const compactionResult = this.useCheckpointCandidates
          ? { messages: messagesForCompaction, compacted: false }
          : await this.compactContextIfNeeded(
            messagesForCompaction,
            'pre_turn',
            this.activeAbortController.signal,
            callbacks,
          );
        if (this.interruptRequested || this.activeAbortController.signal.aborted) {
          Logger.info(`[会话 ${this.key}] 当前请求已取消，忽略压缩在中断后的返回`);
          this.saveInterruptedContextIfCurrent(lifecycleGeneration);
          return { text: '已停止当前请求。', visibleToUser: true, taskOutcome: 'cancelled' };
        }
        if (compactionResult.compacted) {
          if (this.persistCheckpoint(compactionResult.messages)) {
            this.checkpointRevision++;
            this.messages = compactionResult.messages;
            await this.notifyContextCompaction(callbacks, CONTEXT_COMPACTION_COMPLETE_MESSAGE);
          } else {
            Logger.error(`[会话 ${this.key}] 处理前检查点持久化失败，停止本轮以保留原始上下文`);
            this.messages = messagesBeforeCompaction;
            await this.notifyContextCompaction(callbacks, CONTEXT_COMPACTION_ERROR_MESSAGE);
            throw new CheckpointPersistenceError();
          }
        } else {
          this.messages = compactionResult.messages;
        }
        if (this.useCheckpointCandidates && this.isCheckpointCandidateSerialThresholdReached(
            this.getContextUsageInfo(
              this.messages,
              this.useCheckpointCandidates ? 0 : this.getToolDefinitionTokens(),
            ),
          )) {
          throw new Error(CONTEXT_CHECKPOINT_BLOCKED_ERROR);
        }

        failurePhase = 'session_init';
        this.syncIsolatedWorkspaceForTurn(executionScope);
        await this.init({
          callbacks,
          signal: this.activeAbortController.signal,
        });
        if (this.interruptRequested || this.activeAbortController.signal.aborted) {
          Logger.info(`[会话 ${this.key}] 当前请求已取消，不再启动模型回合`);
          this.saveInterruptedContextIfCurrent(lifecycleGeneration);
          return { text: '已停止当前请求。', visibleToUser: true, taskOutcome: 'cancelled' };
        }
        failurePhase = 'agent_turn';
        let finishDeferredActivityTurn: ((outcome: 'completed' | 'cancelled' | 'failed') => void) | undefined;
        try {
          const result = await this.turnController.run({
            input: text,
            messages: this.messages,
            runtimeFeedback,
            runtimeObservationSource,
            suppressFinalResponse,
            transcriptInputIds,
            callbacks,
            channel,
            sessionRoute,
            executionScope,
            currentUserApprovalInputs,
            artifactContextRef,
            resolveSidebarArtifact,
            artifactTaskRef,
            skillConnectorGrants,
            localDeviceGrant,
            deviceGrants,
            deviceSelection,
            deviceRpc,
            thinToolRpc,
            targetRoutes,
            groupRoster,
            dispatchedAsTool,
            localFileGrants,
            pendingUserInputProvider,
            taskFollowupProvider,
            abortSignal: this.activeAbortController.signal,
            shouldContinue: () => !this.interruptRequested,
            activityScopeId,
            skipMemoryBranch,
            wakeupRecordId,
            watchBranchRuntime,
            artifactUIBridge,
            deferActivityTurnEnd: true,
          });
          finishDeferredActivityTurn = result.finishActivityTurn;
          if (this.interruptRequested || this.activeAbortController.signal.aborted) {
            Logger.info(`[会话 ${this.key}] 当前请求已取消，忽略模型在中断后的返回`);
            if (lifecycleGeneration === this.lifecycleGeneration) this.messages = result.messages;
            this.messages = this.turnContextBuilder.removeTransientMessages(this.messages);
            this.saveInterruptedContextIfCurrent(lifecycleGeneration);
            finishDeferredActivityTurn?.('cancelled');
            finishDeferredActivityTurn = undefined;
            return { text: '已停止当前请求。', visibleToUser: true, taskOutcome: 'cancelled' };
          }
          this.messages = result.messages;
          failurePhase = 'result_persistence';
          const contextSaved = this.lifecycleManager.saveContext(this.messages);
          const { finishActivityTurn: _ignoreFinish, ...publicResult } = result;
          if (contextSaved === false) {
            Logger.warning(`[会话 ${this.key}] 会话历史持久化失败，本次回合按 failed 记录`);
            finishDeferredActivityTurn?.('failed');
            finishDeferredActivityTurn = undefined;
            return { ...publicResult, taskOutcome: 'failed', contextPersistenceFailed: true };
          }
          finishDeferredActivityTurn?.('completed');
          finishDeferredActivityTurn = undefined;
          return { ...publicResult, taskOutcome: 'completed' };
        } catch (turnOrPersistErr) {
          if (finishDeferredActivityTurn) {
            const finalOutcome = this.isAbortError(turnOrPersistErr)
              || this.interruptRequested
              || this.activeAbortController.signal.aborted
              ? 'cancelled'
              : 'failed';
            finishDeferredActivityTurn(finalOutcome);
            finishDeferredActivityTurn = undefined;
          }
          throw turnOrPersistErr;
        }
      } catch (err: any) {
        this.cancelCheckpointCandidate();
        if (this.isAbortError(err) || this.interruptRequested || this.activeAbortController.signal.aborted) {
          Logger.info(`[会话 ${this.key}] 当前请求已取消`);
          if (lifecycleGeneration === this.lifecycleGeneration) {
            this.messages = this.getPartialMessagesFromError(err) ?? this.messages;
          }
          this.messages = this.turnContextBuilder.removeTransientMessages(this.messages);
          this.saveInterruptedContextIfCurrent(lifecycleGeneration);
          return { text: '已停止当前请求。', visibleToUser: true, taskOutcome: 'cancelled' };
        }

        if (String(err?.message || err) === CONTEXT_CHECKPOINT_BLOCKED_ERROR
          || String(err?.cause?.message || '') === CONTEXT_CHECKPOINT_BLOCKED_ERROR) {
          this.checkpointBlockedReason ??= CONTEXT_CHECKPOINT_BLOCKED_ERROR;
          const blockedMessages = this.getPartialMessagesFromError(err) || this.messages;
          this.messages = stripAssistantArtifactsFromMessages(
            this.turnContextBuilder.removeTransientMessages(blockedMessages),
          );
          this.lifecycleManager.saveContext(this.messages);
          Logger.error(`[会话 ${this.key}] 上下文检查点失败，会话已冻结并保留完整历史`);
          return {
            text: CONTEXT_CHECKPOINT_BLOCKED_MESSAGE,
            visibleToUser: true,
            taskOutcome: 'failed',
          };
        }

        const recoveredMessages = this.getPartialMessagesFromError(err);
        const partialProgressPreserved = recoveredMessages
          ? this.hasRecoverablePartialProgress(recoveredMessages)
          : false;
        if (recoveredMessages) {
          this.messages = recoveredMessages;
        }
        if (this.creditTask?.snapshot.state === 'paused' || err instanceof CreditTaskPausedError) {
          this.messages = stripAssistantArtifactsFromMessages(this.turnContextBuilder.removeTransientMessages(this.messages));
          this.lifecycleManager.saveContext(this.messages);
          const text = (this.creditTask?.snapshot.state === 'paused' || this.creditTask?.snapshot.finishPending)
            ? this.creditTask.pauseMessage
            : String(err.message);
          return { text, visibleToUser: true, taskOutcome: 'failed' };
        }

        const isImageSafetyError = isModelImageSafetyError(err);
        const isModelTimeoutError = this.isModelTimeoutError(err);
        const isTransientProviderError = this.isTransientProviderError(err);
        const isEmptyModelResponseError = this.isEmptyModelResponseError(err);
        const isRelayBudgetError = this.isRelayBudgetError(err);
        const closestDiagnostics = readModelErrorDiagnostics(err);
        const classified = classifyModelError(err, {
          isImageSafetyError,
          isRelayBudgetError,
          isTimeout: isModelTimeoutError,
          isEmptyResponse: isEmptyModelResponseError,
          isTransient: isTransientProviderError,
        }, {
          provider: this.currentProviderName() ?? undefined,
          model: this.currentModelName() ?? undefined,
          phase: closestDiagnostics?.phase ?? failurePhase,
        });
        const diagnostics = classified.diagnostics;
        const retry = diagnostics.retry;
        const errorPayload: TurnErrorPayload = {
          error_code: classified.error_code,
          category: classified.category,
          classification_confidence: classified.confidence,
          outcome: 'conversation_interrupted',
          phase: diagnostics.phase ?? failurePhase,
          error_origin: diagnostics.origin,
          recovery_action: classified.recovery_action,
          retry_strategy: classified.retry_strategy,
          model: diagnostics.model ?? this.currentModelName(),
          provider: diagnostics.provider ?? this.currentProviderName(),
          http_status: diagnostics.http_status ?? this.extractErrorStatus(err),
          provider_code: diagnostics.provider_code,
          provider_type: diagnostics.provider_type,
          provider_request_id: diagnostics.request_id,
          provider_response_id: diagnostics.response_id,
          terminal_event: diagnostics.terminal_event,
          provider_failure_phase: diagnostics.failure_phase,
          error_fingerprint: diagnostics.fingerprint,
          stack_fingerprint: diagnostics.stack_fingerprint,
          top_frame: diagnostics.top_frame,
          error_summary: diagnostics.error_summary,
          attempt_count: retry?.attempt_count ?? 1,
          retry_count: retry?.retry_count ?? 0,
          retry_stop_reason: retry?.stop_reason ?? 'unknown',
          retry_elapsed_ms: retry?.elapsed_ms ?? 0,
          turn_elapsed_ms: Date.now() - turnStartedAt,
          partial_progress_preserved: partialProgressPreserved,
          episode_id: diagnostics.attempt?.episode_id,
          model_call_id: diagnostics.attempt?.call_id,
          model_attempt_id: diagnostics.attempt?.attempt_id,
          model_attempt_number: diagnostics.attempt?.attempt_number,
        };

        // 只有真正退出本轮并返回 taskOutcome=failed 的路径才写 turn_error。
        Logger.error(
          `[会话 ${this.key}] 处理中断: ${diagnostics.error_summary}`,
          {
            type: 'turn_error',
            payload: errorPayload as unknown as Record<string, unknown>,
          } as SessionRuntimeLogEvent,
        );

        const errorReply = this.formatClassifiedErrorReply(
          classified.category,
          classified.user_message,
          retry?.retry_count ?? 0,
        );

        // 添加错误回复到上下文，保持对话连贯性
        this.messages.push({
          role: 'assistant',
          content: this.formatErrorContextMessage(err, {
            isModelTimeoutError,
            isImageSafetyError,
            isTransientProviderError,
            isEmptyModelResponseError,
          }),
          __internalErrorArtifact: true,
        });
        this.messages = stripAssistantArtifactsFromMessages(this.turnContextBuilder.removeTransientMessages(this.messages));
        this.lifecycleManager.saveContext(this.messages);

        return { text: errorReply, visibleToUser: true, taskOutcome: 'failed' };
      } finally {
        if (this.interruptRequested || lifecycleGeneration !== this.lifecycleGeneration) {
          this.cancelCheckpointCandidate();
        }
        this.planRuntime.clear();
        scheduleCurrentBotPromptReconcile();
        this.busy = false;
        this.activeAbortController = null;
      }
    });
  }

  // ─── 命令处理 ───────────────────────────────────────

  /** 内置命令 + skill 命令统一入口 */
  async handleCommand(
    command: string,
    args: string[],
    callbacks?: SessionCallbacks,
    resumeOptions?: HandleMessageOptions,
  ): Promise<CommandResult> {
    return this.withLogContext(async () => {
      const commandName = command.toLowerCase();

      const config = this.services.aiService.getConfig?.() ?? {};
      if ((commandName === 'resume' || commandName === 'compact') && this.creditTask?.snapshot.finishPending) {
        if (this.isBusy()) return { handled: true, reply: BUSY_MESSAGE };
        if (commandName !== 'resume') return { handled: true, reply: this.creditTask.pauseMessage };
        this.creditTurnInFlight = true;
        try {
          await this.creditTask.finish();
          return { handled: true, reply: '原任务已完成，结束状态已同步。' };
        } catch {
          return { handled: true, reply: this.creditTask.pauseMessage };
        } finally { this.creditTurnInFlight = false; }
      }
      if (!currentCreditTask() && isCatsCoCreditProvider(config)
        && (commandName === 'compact' || (commandName === 'resume'
          && (this.creditTask?.snapshot.pendingCommand
            || (this.checkpointBlockedReason && this.creditTask?.snapshot.state !== 'paused'))))) {
        return this.handleCreditCheckpointCommand(commandName as 'compact' | 'resume', args, callbacks, resumeOptions);
      }

      // /stop - 中断当前正在运行的请求
      if (commandName === 'stop') {
        this.requestInterrupt({ keepMemory: true });
        return { handled: true, reply: '已停止当前请求。' };
      }

      // /compact - explicitly create one checkpoint without creating a user turn.
      if (commandName === 'compact') {
        if (this.busy || (this.creditTurnInFlight && !currentCreditTask()) || this.manualCompactionInFlight) {
          return {
            handled: true,
            reply: '当前会话正在处理中，请等待本轮结束后再使用 /compact。',
          };
        }

        this.manualCompactionInFlight = true;
        this.busy = true;
        this.interruptRequested = false;
        const compactAbortController = new AbortController();
        this.activeAbortController = compactAbortController;
        this.cancelCheckpointCandidate();
        Logger.info(`[会话 ${this.key}] 收到 /compact，开始手动 checkpoint 压缩`);
        try {
          const sourceMessages = stripAssistantArtifactsFromMessages(this.messages);
          const compactCallbacks = callbacks
            ? {
              ...callbacks,
              // The final command reply is the completion notice. The callback
              // only drives the Working-style in-progress indicator.
              onThinking: async (thinking: string) => {
                if (thinking === CONTEXT_COMPACTION_START_MESSAGE) {
                  await callbacks.onThinking?.(thinking);
                }
              },
            }
            : undefined;
          const result = await this.compactContextIfNeeded(
            sourceMessages,
            'manual',
            compactAbortController.signal,
            compactCallbacks,
            true,
          );
          if (!result.compacted) {
            Logger.info(`[会话 ${this.key}] /compact 没有可缩减的上下文`);
            return { handled: true, reply: '当前上下文无需压缩，已保留原记录。' };
          }
          if (!this.persistCheckpoint(result.messages)) {
            Logger.error(`[会话 ${this.key}] /compact 检查点持久化失败，保留原上下文`);
            return { handled: true, reply: CONTEXT_COMPACTION_ERROR_MESSAGE };
          }
          this.messages = result.messages;
          this.checkpointRevision++;
          this.checkpointBlockedReason = null;
          this.checkpointCandidateFallbackRequired = false;
          Logger.info(`[会话 ${this.key}] /compact 完成，检查点已保存`);
          return { handled: true, reply: CHECKPOINT_COMPACTION_COMPLETE_MESSAGE };
        } catch (error) {
          const stopped = this.interruptRequested || compactAbortController.signal.aborted;
          Logger.warning(
            `[会话 ${this.key}] /compact ${stopped ? '被停止' : '失败'}: ${error instanceof Error ? error.message : String(error)}`,
          );
          return {
            handled: true,
            reply: stopped
              ? '压缩已停止，原上下文已保留。'
              : this.creditTask?.snapshot.state === 'paused' ? this.creditTask.pauseMessage : CONTEXT_COMPACTION_ERROR_MESSAGE,
          };
        } finally {
          this.manualCompactionInFlight = false;
          this.busy = false;
          this.activeAbortController = null;
        }
      }

      // /resume - retry a recoverable checkpoint without deleting history
      if (commandName === 'resume') {
        if (this.busy || this.creditTurnInFlight) return { handled: true, reply: BUSY_MESSAGE };
        if (this.creditTask?.snapshot.state === 'paused') {
          const task = this.creditTask;
          if (SubAgentManager.getInstance().hasActiveForParent(this.key)) {
            return { handled: true, reply: '子步骤正在保存进度，请稍后手动执行 /resume。' };
          }
          const pending = task.snapshot.pendingInput;
          const stored = this.messages.length ? this.messages : this.lifecycleManager.loadContextForResume();
          const submitted = findSavedCreditInput(stored, pending) >= 0;
          if (task.snapshot.manualResumeGuard === 'review' || task.snapshot.contextPersistencePending) {
            return { handled: true, reply: task.pauseMessage };
          }
          if (!submitted && task.snapshot.manualResumeGuard === 'budget') {
            return { handled: true, reply: task.pause(CREDIT_RESUME_INPUT_NOT_FOUND).message };
          }
          const childProgress = task.snapshot.subagentProgress;
          const input = childProgress && Object.keys(childProgress).length
            ? `请继续原任务，保留以下子步骤已完成的工作，避免重复执行已成功的操作。\n${JSON.stringify(childProgress)}`
            : !submitted && pending != null ? pending : '请从已保存的进度继续完成原任务，不启动新目标。';
          const firstSubmission = !submitted && pending != null && !Object.keys(childProgress ?? {}).length;
          const result = await this.handleInput(input, { ...this.creditResumeOptions, ...resumeOptions, callbacks },
            firstSubmission ? 'credit_resume_first_input' : 'credit_resume', false, task);
          return { handled: true, reply: result.text };
        }
        const parked = this.lifecycleManager.loadParkedCreditTasks();
        const unsettled = parked.filter(task => task.finishPending);
        if (unsettled.length && isCatsCoCreditProvider(config)) {
          this.creditTurnInFlight = true;
          try {
            for (const snapshot of unsettled) await this.createCreditTask(config, snapshot).finish();
          } catch {
            return { handled: true, reply: '原任务的结束状态尚未同步。' };
          } finally { this.creditTurnInFlight = false; }
          return { handled: true, reply: '原任务已完成，结束状态已同步。' };
        }
        if (parked.length && !this.checkpointBlockedReason) {
          return { handled: true, reply: '旧任务的检查点已保留。继续对话后，无法在当前上下文安全重放旧任务。' };
        }
        const resumed = await this.resumeCheckpoint();
        return {
          handled: true,
          reply: resumed
            ? '会话已恢复，完整历史已保留，可以继续对话。'
            : CONTEXT_CHECKPOINT_BLOCKED_MESSAGE,
        };
      }

      // /clear
      if (commandName === 'clear') {
        const parked = this.lifecycleManager.loadParkedCreditTasks();
        const active = this.creditTask;
        const unfinished = active && active.snapshot.enabled !== false
          && (active.snapshot.state !== 'completed' || active.snapshot.finishPending);
        if (unfinished || parked.length) {
          const refuse = (reply: string): CommandResult => ({ handled: true, clearRefused: true, reply });
          if (!args.includes('--abandon')) {
            return refuse('原任务尚未结束，历史已保留。可用 /resume 恢复，或确认放弃后执行 /clear --abandon。');
          }
          if (this.isBusy() || SubAgentManager.getInstance().hasActiveForParent(this.key)) {
            return refuse('原任务仍在执行或保存进度，历史已保留。请等待结束后再清空。');
          }
          this.creditTurnInFlight = true;
          try {
            if (!isCatsCoCreditProvider(config)) return refuse('当前模型服务无法确认旧任务结束，历史已保留。');
            if (unfinished) await active.finish(true);
            for (const snapshot of parked) await this.createCreditTask(config, snapshot).finish(true);
          } catch {
            return refuse('原任务结束状态未确认，历史已保留。请重试 /clear --abandon。');
          } finally {
            this.creditTurnInFlight = false;
          }
        }
        this.creditResumeOptions = undefined;
        this.requestInterrupt();
        if (args.includes('--all')) {
          const persisted = this.clear();
          return {
            handled: true,
            reply: persisted
              ? '历史已清空，文件已删除'
              : '历史已在当前进程清空，但文件删除失败，请重试 /clear --all。',
          };
        }
        this.reset();
        return { handled: true, reply: '历史已清空' };
      }

      // /skills
      if (commandName === 'skills') {
        return this.skillRuntime.handleSkillsCommand();
      }

      // /history
      if (commandName === 'history') {
        return {
          handled: true,
          reply: `对话历史信息:\n当前历史长度: ${this.messages.length} 条消息\n上下文压缩: 由 checkpoint 压缩自动管理`,
        };
      }

      // /exit
      if (commandName === 'exit') {
        await this.summarizeAndDestroy();
        return { handled: true, reply: '再见！期待下次与你对话。' };
      }


      return { handled: false };
    });
  }

  private async handleCreditCheckpointCommand(
    command: 'compact' | 'resume', args: string[], callbacks?: SessionCallbacks, options?: HandleMessageOptions,
  ): Promise<CommandResult> {
    if (this.isBusy() || this.manualCompactionInFlight) return { handled: true, reply: BUSY_MESSAGE };
    const existing = this.creditTask;
    if (existing?.snapshot.state === 'paused' && command !== 'resume') {
      return { handled: true, reply: existing.pauseMessage };
    }
    if (existing?.snapshot.state === 'running') return { handled: true, reply: BUSY_MESSAGE };
    const task = existing?.snapshot.state === 'paused'
      ? existing : this.createCreditTask(this.services.aiService.getConfig());
    this.creditTask = task;
    const operation = task.snapshot.pendingCommand ?? command;
    task.snapshot.pendingCommand = operation;
    this.creditTurnInFlight = true;
    this.interruptRequested = false;
    const generation = this.lifecycleGeneration;
    return task.run(async () => {
      try {
        if (task.snapshot.state === 'paused') await task.resume();
        else await task.start();
        await task.status();
        if (this.interruptRequested || generation !== this.lifecycleGeneration) {
          await task.complete();
          return { handled: true, reply: '已停止当前请求。' };
        }
        const result = await this.handleCommand(operation, args, callbacks, options);
        if (task.snapshot.state === 'paused') return { handled: true, reply: task.pauseMessage };
        if (result.reply === CONTEXT_COMPACTION_ERROR_MESSAGE || result.reply === CONTEXT_CHECKPOINT_BLOCKED_MESSAGE) {
          throw task.pause('检查点尚未完成，请稍后手动执行 /resume');
        }
        await task.complete();
        return result;
      } catch (error) {
        return { handled: true, reply: error instanceof CreditTaskPausedError ? error.message
          : task.pause(error instanceof Error ? error.message : String(error)).message };
      } finally { this.creditTurnInFlight = false; }
    });
  }

  // ─── 生命周期 ──────────────────────────────────────

  /** Retry a blocked checkpoint using the latest transcript without clearing it. */
  async resumeCheckpoint(): Promise<boolean> {
    if (this.busy || this.resumeInFlight) return false;
    this.resumeInFlight = true;
    this.busy = true;
    const resumeAbortController = new AbortController();
    this.activeAbortController = resumeAbortController;
    try {
      const generation = this.lifecycleGeneration;
      if (!this.checkpointBlockedReason) return true;
      const source = stripAssistantArtifactsFromMessages(
        this.turnContextBuilder.removeTransientMessages(this.messages),
      );
      // Recovery is deliberately synchronous; it must not launch another candidate.
      const coordinator = this.checkpointCompactionCoordinator;
      let result;
      try {
        result = await coordinator.compactIfNeeded(source, {
          sessionKey: this.key,
          phase: 'restore',
          signal: resumeAbortController.signal,
          toolTokens: this.getToolDefinitionTokens(),
          providerRequestBudget: { maxRequests: CHECKPOINT_PROVIDER_REQUEST_LIMIT, usedRequests: 0 },
          recordMetrics: true,
          metricsScope: 'background',
          metricsContext: { sessionKey: this.key, phase: 'restore' },
          metrics: this.metrics,
        });
      } catch (error) {
        if (generation === this.lifecycleGeneration) {
          this.checkpointBlockedReason = CONTEXT_CHECKPOINT_BLOCKED_ERROR;
        }
        Logger.warning(`[会话 ${this.key}] resume checkpoint failed closed: ${String((error as any)?.message || error)}`);
        return false;
      }
      if (generation !== this.lifecycleGeneration || resumeAbortController.signal.aborted) return false;
      if (result.compacted) {
        if (this.isCheckpointCandidateSerialThresholdReached(this.getContextUsageInfo(result.messages))
          || !this.persistCheckpoint(result.messages)) {
          this.checkpointBlockedReason = CONTEXT_CHECKPOINT_BLOCKED_ERROR;
          return false;
        }
        this.checkpointRevision++;
        this.messages = result.messages;
      } else if (this.isCheckpointCandidateSerialThresholdReached(this.getContextUsageInfo(source))) {
        this.checkpointBlockedReason = CONTEXT_CHECKPOINT_BLOCKED_ERROR;
        return false;
      }
      this.checkpointBlockedReason = null;
      this.checkpointCandidateFallbackRequired = false;
      this.checkpointCandidateSuppressed = false;
      return true;
    } finally {
      this.resumeInFlight = false;
      this.busy = false;
      if (this.activeAbortController === resumeAbortController) this.activeAbortController = null;
    }
  }

  /** 重置会话状态（仅清内存，保留历史文件） */
  reset(): void {
    this.lifecycleGeneration++;
    this.activeAbortController?.abort();
    this.turnController.clearMemoryBranches();
    this.checkpointRevision++;
    this.cancelCheckpointCandidate();
    this.checkpointCandidateFallbackRequired = false;
    this.checkpointBlockedReason = null;
    this.planRuntime.clear();
    this.stopSubAgents('父会话 reset');
    this.messages = [];
    this.resetCurrentDirectory();
    const state = this.lifecycleManager.reset();
    this.initialized = state.initialized;
    this.promptTrace = undefined;
    this.turnLogRecorder.setPromptMetadata(undefined);
    this.lastActiveAt = state.lastActiveAt;
  }

  /** 清空历史（同时删除文件），返回本地文件与状态是否都删除成功。 */
  clear(): boolean {
    this.lifecycleGeneration++;
    this.activeAbortController?.abort();
    this.turnController.clearMemoryBranches();
    this.checkpointRevision++;
    this.cancelCheckpointCandidate();
    this.checkpointCandidateFallbackRequired = false;
    this.checkpointBlockedReason = null;
    this.planRuntime.clear();
    this.stopSubAgents('父会话 clear');
    this.messages = [];
    const state = this.lifecycleManager.clear();
    this.activeIsolatedWorkspaceResolution = { active: false };
    this.currentDirectory = this.defaultDirectory;
    this.initialized = state.initialized;
    this.promptTrace = undefined;
    this.turnLogRecorder.setPromptMetadata(undefined);
    this.lastActiveAt = state.lastActiveAt;
    return state.persisted;
  }

  async summarizeAndDestroy(): Promise<boolean> {
    this.lifecycleGeneration++;
    this.checkpointRevision++;
    this.turnController.clearMemoryBranches();
    return this.withLogContext(async () => {
      this.planRuntime.clear();
      this.cancelCheckpointCandidate();
      this.stopSubAgents('父会话退出');
      if (this.messages.length === 0) return false;
      this.messages = [];
      return true;
    });
  }

  /** 过期或退出时清理内存（保存完整 context） */
  async cleanup(options: SessionCleanupOptions = {}): Promise<void> {
    this.lifecycleGeneration++;
    this.checkpointRevision++;
    this.turnController.clearMemoryBranches();
    return this.withLogContext(async () => {
      this.cancelCheckpointCandidate();
      if (options.stopSubAgents) {
        this.stopSubAgents(options.subAgentStopReason || '父会话清理');
      }
      const subAgentManager = SubAgentManager.getInstance();
      if (typeof (subAgentManager as any).unregisterEventLogger === 'function') {
        subAgentManager.unregisterEventLogger(this.key);
      }
      subAgentManager.unregisterPlatformCallbacks(this.key);
      if (this.messages.length === 0) return;

      try {
        const persistResult = this.lifecycleManager.persistAndClear(this.messages);
        if (persistResult.saved) {
          Logger.info(`会话已保存: ${this.key}, ${persistResult.savedCount} 条消息`);
        }
        this.messages = persistResult.messages;
      } catch (error) {
        Logger.error(`清理会话失败: ${error}`);
      }
    });
  }

  // ─── 查询方法 ──────────────────────────────────────

  isBusy(): boolean {
    return this.busy || this.creditTurnInFlight;
  }

  /** Current AI service, used by the connector to compare/rebuild a session model. */
  getAiService(): AIService {
    return this.services.aiService;
  }

  /**
   * Persists the current context and detaches callbacks before an idle session
   * is rebuilt with a different model. Returns false when the swap must be
   * deferred because the session is busy, has active subagents, or its context
   * could not be persisted.
   */
  async prepareForModelSwap(): Promise<boolean> {
    if (this.isBusy() || SubAgentManager.getInstance().hasActiveForParent(this.key)) {
      return false;
    }
    return this.withLogContext(async () => {
      if (this.messages.length > 0) {
        try {
          const persistResult = this.lifecycleManager.persistAndClear(this.messages);
          if (!persistResult.saved) {
            Logger.warning(`[${this.key}] 模型切换前保存会话失败，保持当前模型`);
            return false;
          }
          this.messages = persistResult.messages;
        } catch (error) {
          Logger.error(`[${this.key}] 模型切换前保存会话失败: ${error}`);
          return false;
        }
      }
      this.lifecycleGeneration++;
      this.checkpointRevision++;
      this.turnController.clearMemoryBranches();
      this.cancelCheckpointCandidate();
      const subAgentManager = SubAgentManager.getInstance();
      if (typeof (subAgentManager as any).unregisterEventLogger === 'function') {
        subAgentManager.unregisterEventLogger(this.key);
      }
      subAgentManager.unregisterPlatformCallbacks(this.key);
      return true;
    });
  }

  /** Snapshot only: no init, compaction, tool execution, or source mutation. */
  exportForkContext(idMap: Record<string, number>, turnCount?: number, totalTurns?: number): { messages: Message[]; currentDirectory: string } {
    if (this.busy || this.resumeInFlight || SubAgentManager.getInstance().hasActiveForParent(this.key)) {
      throw new Error('Source session is busy');
    }
    const durable = this.lifecycleManager.snapshotForFork();
    const messages = this.initialized ? this.messages : durable;
    // Bound before remapping: the server counted turns over the copied range, so
    // the same transcript has to be cut first for both sides to agree.
    return { messages: prepareForkMessages(truncateAtTurn(messages, turnCount, totalTurns), idMap), currentDirectory: this.currentDirectory };
  }

  /** 请求中断当前运行中的对话回合 */
  requestInterrupt({ keepMemory = false }: { keepMemory?: boolean } = {}): void {
    if (this.resumeInFlight) {
      this.lifecycleGeneration++;
      this.checkpointRevision++;
    }
    this.stopSubAgents('用户请求中止');
    this.cancelCheckpointCandidate();
    if (keepMemory) this.turnController.allowMemoryCarryoverOnStop();
    else this.turnController.clearMemoryBranches();
    if (!this.busy && !this.creditTurnInFlight) return;
    this.interruptRequested = true;
    this.activeAbortController?.abort();
  }

  private saveInterruptedContextIfCurrent(lifecycleGeneration: number): void {
    if (lifecycleGeneration !== this.lifecycleGeneration) return;
    this.lifecycleManager.saveContext(this.messages);
  }

  /** 从 DB 恢复消息（进程重启后调用） */
  restoreFromStore(): boolean {
    return this.withLogContext(() => {
      return this.lifecycleManager.markRestoreFromStore();
    });
  }

  // ─── 私有方法 ──────────────────────────────────────

  private commitReadyCheckpointCandidate(
    messages: Message[],
    resolveUsage: CheckpointUsageResolver = candidateMessages => this.getContextUsageInfo(candidateMessages),
  ): Message[] | null {
    const candidate = this.checkpointCandidate;
    if (!candidate || candidate.status !== 'ready') return null;
    const { durable, transient } = splitDurableAndTransient(messages);
    const boundaryMessages = durable.slice(0, candidate.snapshot.boundaryMessageCount);
    const boundaryEpisodeId = [...boundaryMessages].reverse()
      .find(message => message.__episodeId)?.__episodeId;
    const prepared = candidate.prepareCommit(
      durable,
      this.checkpointRevision,
      boundaryEpisodeId,
    );
    if (!prepared.messages) {
      if (prepared.status === 'stale') {
        this.checkpointCandidateFallbackRequired = true;
        this.logCheckpointCandidateEvent(candidate, 'stale', 'async_candidate');
        this.clearCheckpointCandidateSlot(candidate);
      }
      return null;
    }
    const committedMessages = [...prepared.messages, ...transient];
    if (this.isCheckpointCandidateSerialThresholdReached(
      resolveUsage(committedMessages),
    )) {
      this.checkpointCandidateFallbackRequired = true;
      this.cancelCheckpointCandidate();
      return null;
    }
    if (!hasCompleteToolExchanges(committedMessages)) {
      this.checkpointCandidateFallbackRequired = true;
      this.cancelCheckpointCandidate();
      return null;
    }
    if (!this.persistCheckpoint(committedMessages)) {
      this.checkpointCandidateFallbackRequired = true;
      this.cancelCheckpointCandidate();
      Logger.warning(`[会话 ${this.key}] 异步检查点持久化失败，保留原始上下文`);
      return null;
    }
    if (!candidate.confirmCommit()) {
      // Persistence succeeded, so keep memory aligned with the durable projection.
      candidate.cancel();
      this.checkpointRevision++;
      this.checkpointCandidateFallbackRequired = false;
      this.checkpointCandidate = null;
      this.checkpointCandidateAbortController = null;
      this.checkpointCandidatePromise = null;
      return committedMessages;
    }
    this.checkpointRevision++;
    this.checkpointCandidateFallbackRequired = false;
    this.checkpointCandidate = null;
    this.checkpointCandidateAbortController = null;
    this.checkpointCandidatePromise = null;
    this.logCheckpointCandidateEvent(candidate, 'committed', 'async_candidate');
    return committedMessages;
  }

  private async handleCheckpointCandidateBoundary(
    messages: Message[],
    lifecycleGeneration: number,
    phase: CheckpointCompactionPhase = 'mid_turn',
    toolTokens = this.getToolDefinitionTokens(),
    promptOverheadTokens = 0,
    finalizeOnly = false,
  ): Promise<Message[]> {
    if (isManualCreditResume(this.key)) return messages;
    const messagesBeforeCompaction = stripAssistantArtifactsFromMessages(messages);
    const getBoundaryUsage = (candidateMessages: Message[]) => this.getContextUsageInfo(
      candidateMessages,
      toolTokens,
      promptOverheadTokens,
    );
    // A completed Episode must never be turned into a failure by background
    // summary state. Finalization may publish an already-ready candidate only;
    // any block is enforced before the next parent-model request.
    if (finalizeOnly) {
      if (!this.useCheckpointCandidates) {
        return messagesBeforeCompaction;
      }
      this.coordinateCheckpointCandidate(messagesBeforeCompaction, getBoundaryUsage);
      return this.commitReadyCheckpointCandidate(messagesBeforeCompaction, getBoundaryUsage)
        ?? messagesBeforeCompaction;
    }
    if (this.checkpointBlockedReason) {
      throw new Error(CONTEXT_CHECKPOINT_BLOCKED_ERROR);
    }
    if (!this.useCheckpointCandidates) {
      return messagesBeforeCompaction;
    }
    const stopPointReached = this.isCheckpointCandidateSerialThresholdReached(
      getBoundaryUsage(messagesBeforeCompaction),
    );
    this.coordinateCheckpointCandidate(messagesBeforeCompaction, getBoundaryUsage);
    await this.waitForCheckpointCandidateAtStopPoint(messagesBeforeCompaction, getBoundaryUsage);
    if (this.interruptRequested || this.activeAbortController?.signal.aborted
      || lifecycleGeneration !== this.lifecycleGeneration) return messagesBeforeCompaction;
    this.coordinateCheckpointCandidate(messagesBeforeCompaction, getBoundaryUsage);
    const committed = this.commitReadyCheckpointCandidate(messagesBeforeCompaction, getBoundaryUsage);
    if (committed) return committed;
    if (this.checkpointBlockedReason === 'checkpoint_authentication') {
      throw new Error(CONTEXT_CHECKPOINT_BLOCKED_ERROR);
    }

    if (stopPointReached) {
      const fallback = await this.runSerialCheckpointFallback(
        messagesBeforeCompaction,
        phase,
        getBoundaryUsage,
        toolTokens,
      );
      if (fallback) return fallback;
      if (this.activeAbortController?.signal.aborted) return messagesBeforeCompaction;
      this.checkpointCandidateFallbackRequired = true;
      throw new Error(CONTEXT_CHECKPOINT_BLOCKED_ERROR);
    }

    this.startCheckpointCandidateIfEligible(
      lifecycleGeneration,
      messagesBeforeCompaction,
      phase,
      getBoundaryUsage,
      toolTokens,
    );
    return messagesBeforeCompaction;
  }

  /**
   * The stop point is a safety barrier, not a second summary design. Reuse the
   * same candidate/retry/CAS path against the latest durable transcript while
   * the parent Agent is paused.
   */
  private async runSerialCheckpointFallback(
    messages: Message[],
    phase: CheckpointCompactionPhase,
    resolveUsage: CheckpointUsageResolver = candidateMessages => this.getContextUsageInfo(candidateMessages),
    toolTokens = this.getToolDefinitionTokens(),
  ): Promise<Message[] | null> {
    const { durable, transient } = splitDurableAndTransient(messages);
    const episodeId = [...durable].reverse().find(message => message.__episodeId)?.__episodeId;
    const candidate = new CheckpointCandidate(
      `checkpoint:${this.key}:serial:${++this.checkpointCandidateSequence}`,
      createCheckpointSnapshot(durable, {
        revision: this.checkpointRevision,
        episodeId,
      }),
    );
    candidate.markStopReached();
    this.logCheckpointCandidateEvent(candidate, 'started', 'serial_fallback');

    const abortController = new AbortController();
    const parentSignal = this.activeAbortController?.signal;
    const abortFromParent = () => abortController.abort();
    if (parentSignal?.aborted) abortController.abort();
    else parentSignal?.addEventListener('abort', abortFromParent, { once: true });
    const deadlineTimer = setTimeout(
      () => abortController.abort(),
      CHECKPOINT_CANDIDATE_TTL_MS,
    );
    deadlineTimer.unref?.();

    try {
      const generated = await candidate.generate(this.checkpointCandidateCoordinator, {
        sessionKey: this.key,
        phase,
        episodeId,
        toolTokens,
        signal: abortController.signal,
        providerRequestBudget: {
          maxRequests: CHECKPOINT_PROVIDER_REQUEST_LIMIT,
          usedRequests: 0,
        },
        recordMetrics: true,
        metricsScope: 'turn',
        metrics: this.metrics,
        metricsContext: {
          sessionKey: this.key,
          candidateId: candidate.id,
          episodeId,
          phase,
        },
      });
      if (!generated) {
        this.logCheckpointCandidateEvent(candidate, 'failed', 'serial_fallback');
        if (candidate.failureReason === 'authentication') {
          this.checkpointBlockedReason = 'checkpoint_authentication';
          this.lifecycleManager.saveContext(this.messages);
        }
        return null;
      }

      const prepared = candidate.prepareCommit(
        durable,
        this.checkpointRevision,
        episodeId,
      );
      if (!prepared.messages) {
        this.logCheckpointCandidateEvent(candidate, candidate.status, 'serial_fallback');
        return null;
      }
      const committedMessages = [...prepared.messages, ...transient];
      if (this.isCheckpointCandidateSerialThresholdReached(
        resolveUsage(committedMessages),
      ) || !hasCompleteToolExchanges(committedMessages)) {
        candidate.cancel();
        this.logCheckpointCandidateEvent(candidate, 'failed', 'serial_fallback');
        return null;
      }
      if (!this.persistCheckpoint(committedMessages)) {
        candidate.cancel();
        this.logCheckpointCandidateEvent(candidate, 'failed', 'serial_fallback');
        Logger.warning(`[会话 ${this.key}] 串行检查点持久化失败，保留原始上下文`);
        return null;
      }
      candidate.confirmCommit();
      this.checkpointRevision++;
      this.checkpointCandidateFallbackRequired = false;
      this.checkpointCandidateSuppressed = false;
      this.logCheckpointCandidateEvent(candidate, 'committed', 'serial_fallback');
      return committedMessages;
    } finally {
      clearTimeout(deadlineTimer);
      parentSignal?.removeEventListener('abort', abortFromParent);
    }
  }

  private async waitForCheckpointCandidateAtStopPoint(
    messages: Message[],
    resolveUsage: CheckpointUsageResolver = candidateMessages => this.getContextUsageInfo(candidateMessages),
  ): Promise<void> {
    if (!this.checkpointCandidate || !this.checkpointCandidatePromise) return;
    const usage = resolveUsage(messages);
    if (!this.isCheckpointCandidateSerialThresholdReached(usage)) return;
    const candidate = this.checkpointCandidate;
    const generation = this.checkpointCandidatePromise;
    candidate.markStopReached();
    const remainingMs = Math.max(
      0,
      CHECKPOINT_CANDIDATE_TTL_MS - (Date.now() - candidate.snapshot.startedAt),
    );
    let deadlineTimer: NodeJS.Timeout | undefined;
    const candidateSignal = this.checkpointCandidateAbortController?.signal;
    let notifyAbort: () => void = () => undefined;
    const cancelled = new Promise<'cancelled'>(resolve => {
      notifyAbort = () => resolve('cancelled');
      if (candidateSignal?.aborted) notifyAbort();
      else candidateSignal?.addEventListener('abort', notifyAbort, { once: true });
    });
    const deadline = new Promise<'deadline'>(resolve => {
      deadlineTimer = setTimeout(() => resolve('deadline'), remainingMs);
      deadlineTimer.unref?.();
    });
    const outcome = await Promise.race([
      generation.then(() => 'settled' as const),
      deadline,
      cancelled,
    ]);
    if (deadlineTimer) clearTimeout(deadlineTimer);
    candidateSignal?.removeEventListener('abort', notifyAbort);
    if ((outcome === 'deadline' || outcome === 'cancelled')
      && candidate.status === 'running' && this.checkpointCandidate === candidate) {
      this.checkpointCandidateAbortController?.abort();
      candidate.fail('deadline');
      this.logCheckpointCandidateEvent(candidate, 'failed', 'async_candidate');
      if (this.checkpointCandidate === candidate) {
        this.checkpointCandidateFallbackRequired = true;
        this.checkpointCandidate = null;
        this.checkpointCandidateAbortController = null;
        this.checkpointCandidatePromise = null;
        this.checkpointCandidateSuppressed = true;
      }
    }
  }

  private coordinateCheckpointCandidate(
    messages: Message[],
    resolveUsage: CheckpointUsageResolver = candidateMessages => this.getContextUsageInfo(candidateMessages),
  ): void {
    if (!this.checkpointCandidate) return;
    if (this.checkpointCandidate.status === 'running'
      && Date.now() - this.checkpointCandidate.snapshot.startedAt >= CHECKPOINT_CANDIDATE_TTL_MS) {
      this.checkpointCandidateFallbackRequired = true;
      this.cancelCheckpointCandidate();
      return;
    }
    const usage = resolveUsage(messages);
    if (this.isCheckpointCandidateSerialThresholdReached(usage)) {
      return;
    }
    if (this.checkpointCandidate.status === 'ready') {
      const durable = splitDurableAndTransient(messages).durable;
      const boundary = this.checkpointCandidate.snapshot.boundaryMessageCount;
      const currentBoundary = durable.slice(0, boundary);
      if (currentBoundary.length !== boundary
        || this.checkpointCandidate.snapshot.durableHash !== hashMessages(currentBoundary)) {
        this.checkpointCandidateFallbackRequired = true;
        this.cancelCheckpointCandidate();
      }
    }
  }

  private startCheckpointCandidateIfEligible(
    lifecycleGeneration: number,
    messages: Message[] = this.messages,
    phase: CheckpointCompactionPhase = 'pre_turn',
    resolveUsage: CheckpointUsageResolver = candidateMessages => this.getContextUsageInfo(candidateMessages),
    toolTokens = this.getToolDefinitionTokens(),
  ): void {
    if (
      !this.useCheckpointCandidates
      || this.checkpointCandidate
      || this.checkpointCandidateFallbackRequired
    ) return;
    const usage = resolveUsage(messages);
    if (this.checkpointCandidateSuppressed && !this.isCheckpointCandidateTriggerReached(usage)) {
      this.checkpointCandidateSuppressed = false;
    }
    if (this.checkpointCandidateSuppressed) return;
    if (!this.isCheckpointCandidateTriggerReached(usage)
      || this.isCheckpointCandidateSerialThresholdReached(usage)) return;

    const durableMessages = splitDurableAndTransient(
      this.turnContextBuilder.removeTransientMessages(stripAssistantArtifactsFromMessages(messages)),
    ).durable;
    const episodeId = [...durableMessages].reverse().find(message => message.__episodeId)?.__episodeId;
    const candidate = new CheckpointCandidate(
      `checkpoint:${this.key}:${++this.checkpointCandidateSequence}`,
      createCheckpointSnapshot(
        durableMessages,
        {
          revision: this.checkpointRevision,
          episodeId,
        },
      ),
    );
    const abortController = new AbortController();
    this.checkpointCandidate = candidate;
    this.checkpointCandidateAbortController = abortController;
    this.logCheckpointCandidateEvent(candidate, 'started', 'async_candidate');

    const deadlineTimer = setTimeout(() => abortController.abort(), CHECKPOINT_CANDIDATE_TTL_MS);
    deadlineTimer.unref?.();
    const generation = candidate.generate(this.checkpointCandidateCoordinator, {
      sessionKey: this.key,
      phase,
      episodeId,
      toolTokens,
      signal: abortController.signal,
      providerRequestBudget: {
        maxRequests: CHECKPOINT_PROVIDER_REQUEST_LIMIT,
        usedRequests: 0,
      },
      recordMetrics: true,
      metricsScope: 'background',
      metrics: this.metrics,
      metricsContext: {
        sessionKey: this.key,
        candidateId: candidate.id,
        episodeId,
        phase,
      },
    });
    this.checkpointCandidatePromise = generation;
    void generation.finally(() => {
      clearTimeout(deadlineTimer);
      if (lifecycleGeneration !== this.lifecycleGeneration
        || this.checkpointCandidate !== candidate) {
        return;
      }
      this.checkpointCandidateAbortController = null;
      this.checkpointCandidatePromise = null;
      this.logCheckpointCandidateEvent(candidate, candidate.status, 'async_candidate');
      if (candidate.status === 'failed') {
        this.checkpointCandidateSuppressed = true;
        if (candidate.failureReason !== 'authentication') {
          this.checkpointCandidateFallbackRequired = true;
        }
        if (candidate.failureReason === 'authentication') {
          this.checkpointBlockedReason = 'checkpoint_authentication';
          this.lifecycleManager.saveContext(this.messages);
        }
        this.checkpointCandidate = null;
      }
    });
  }

  private isCheckpointCandidateSerialThresholdReached(usage: {
    usedTokens: number;
    toolTokens?: number;
    maxTokens: number;
  }): boolean {
    return usage.usedTokens + (usage.toolTokens || 0)
      > usage.maxTokens * this.checkpointSummaryStopRatio;
  }

  private isCheckpointCandidateTriggerReached(usage: {
    usedTokens: number;
    toolTokens?: number;
    maxTokens: number;
  }): boolean {
    return usage.usedTokens + (usage.toolTokens || 0)
      > usage.maxTokens * this.checkpointSummaryStartRatio;
  }

  private logCheckpointCandidateEvent(
    candidate: CheckpointCandidate,
    outcome: string,
    mode: 'async_candidate' | 'serial_fallback',
  ): void {
    const config = typeof (this.services.aiService as any).getConfig === 'function'
      ? (this.services.aiService as any).getConfig()
      : {};
    const endedAt = candidate.settledAt || candidate.readyAt || Date.now();
    const terminalTimestamp = candidate.settledAt || endedAt;
    Logger.runtimeEvent(
      outcome === 'failed' ? 'WARN' : 'INFO',
      `[${this.key}] checkpoint_summary mode=${mode} outcome=${outcome} candidate=${candidate.id}`,
      {
        type: 'checkpoint_summary',
        payload: {
          category: 'checkpoint_summary',
          mode,
          outcome,
          failure_reason: candidate.failureReason,
          candidate_id: candidate.id,
          model: config.model,
          provider: config.provider,
          snapshot_tokens: candidate.snapshot.usedTokens,
          started_at: candidate.snapshot.startedAt,
          ready_at: candidate.readyAt,
          settled_at: candidate.settledAt,
          committed_at: outcome === 'committed' ? terminalTimestamp : undefined,
          stale_at: outcome === 'stale' ? terminalTimestamp : undefined,
          cancelled_at: outcome === 'cancelled' ? terminalTimestamp : undefined,
          failed_at: outcome === 'failed' ? terminalTimestamp : undefined,
          duration_ms: Math.max(0, endedAt - candidate.snapshot.startedAt),
          summary_duration_ms: candidate.readyAt === undefined
            ? undefined
            : Math.max(0, candidate.readyAt - candidate.snapshot.startedAt),
          trigger_to_stop_duration_ms: candidate.stopReachedAt === undefined
            ? undefined
            : Math.max(0, candidate.stopReachedAt - candidate.snapshot.startedAt),
          stop_wait_duration_ms: candidate.stopReachedAt === undefined
            ? undefined
            : Math.max(0, endedAt - candidate.stopReachedAt),
          attempts: candidate.attempts,
          provider_requests: candidate.providerRequestBudget?.usedRequests || 0,
          provider_request_limit: candidate.providerRequestBudget?.maxRequests
            || CHECKPOINT_PROVIDER_REQUEST_LIMIT,
          summary_attempts: candidate.summaryAttempts,
          summary_input_tokens: candidate.summaryUsage.promptTokens,
          summary_output_tokens: candidate.summaryUsage.completionTokens,
          cache_read_tokens: candidate.summaryUsage.cachedReadTokens || 0,
          cache_write_tokens: candidate.summaryUsage.cachedWriteTokens || 0,
        },
      },
    );
  }

  private clearCheckpointCandidateSlot(candidate: CheckpointCandidate): void {
    if (this.checkpointCandidate !== candidate) return;
    this.checkpointCandidateAbortController?.abort();
    this.checkpointCandidate = null;
    this.checkpointCandidatePromise = null;
    this.checkpointCandidateAbortController = null;
  }

  private cancelCheckpointCandidate(): void {
    const candidate = this.checkpointCandidate;
    candidate?.cancel();
    if (candidate) {
      this.logCheckpointCandidateEvent(candidate, candidate.status, 'async_candidate');
      if (candidate.status === 'failed') this.checkpointCandidateSuppressed = true;
      this.clearCheckpointCandidateSlot(candidate);
      return;
    }
    this.checkpointCandidateAbortController?.abort();
    this.checkpointCandidatePromise = null;
    this.checkpointCandidateAbortController = null;
  }

  private consumeRuntimeFeedback(inputs: RuntimeFeedbackInput[] = []): string[] {
    return this.runtimeFeedbackInbox.consume(inputs);
  }

  private async buildCurrentSystemPrompt(): Promise<{ systemPrompt: string; promptTrace: PromptTraceSnapshot }> {
    const systemPrompt = this.systemPromptOverride
      ? await this.systemPromptOverride()
      : await PromptManager.buildSystemPrompt();
    const promptTrace = PromptManager.buildPromptTraceSnapshot(systemPrompt, {
      source: this.systemPromptOverride ? 'session-provider' : 'prompt-manager',
    });
    return { systemPrompt, promptTrace };
  }

  private async refreshSystemPromptIfNeeded(
    lifecycleGeneration: number,
    signal?: AbortSignal,
  ): Promise<void> {
    if (!this.initialized || !this.promptTrace) return;

    const { systemPrompt, promptTrace } = await this.buildCurrentSystemPrompt();
    if (signal?.aborted || this.interruptRequested || lifecycleGeneration !== this.lifecycleGeneration) {
      Logger.info(`[会话 ${this.key}] Prompt 热加载期间会话已重置，忽略旧热加载结果`);
      return;
    }
    const changed = this.diffPromptTrace(promptTrace);
    if (!changed.any) return;

    if (changed.system) {
      this.replacePrimarySystemPrompt(systemPrompt);
    }
    this.applyPromptTrace(promptTrace, 'reload');

    const changedParts = [
      changed.system ? 'system' : '',
      changed.bundle ? 'bundle' : '',
      changed.version ? 'version' : '',
      changed.promptsDir ? 'prompts_dir' : '',
    ].filter(Boolean).join(',');
    Logger.info(`[会话 ${this.key}] Prompt 热加载: changed=${changedParts || 'unknown'}`);
  }

  private diffPromptTrace(next: PromptTraceSnapshot): {
    any: boolean;
    system: boolean;
    bundle: boolean;
    version: boolean;
    promptsDir: boolean;
  } {
    const current = this.promptTrace;
    if (!current) {
      return { any: true, system: true, bundle: true, version: true, promptsDir: true };
    }
    const system = current.system.sha256 !== next.system.sha256;
    const bundle = current.bundle.sha256 !== next.bundle.sha256;
    const version = current.prompt_version !== next.prompt_version;
    const promptsDir = current.prompts_dir !== next.prompts_dir;
    return {
      any: system || bundle || version || promptsDir,
      system,
      bundle,
      version,
      promptsDir,
    };
  }

  private replacePrimarySystemPrompt(systemPrompt: string): void {
    const nextPrompt = systemPrompt.trim();
    const existingIndex = this.messages.findIndex(message => (
      message.role === 'system'
      && !message.__injected
    ));

    if (!nextPrompt) {
      if (existingIndex >= 0) {
        this.messages.splice(existingIndex, 1);
      }
      return;
    }

    const nextMessage: Message = { role: 'system', content: systemPrompt };
    if (existingIndex >= 0) {
      this.messages[existingIndex] = nextMessage;
      return;
    }
    this.messages.unshift(nextMessage);
  }

  private applyPromptTrace(promptTrace: PromptTraceSnapshot, reason: 'init' | 'reload'): void {
    this.promptTrace = promptTrace;
    this.sessionTurnLogger.logPromptTrace(promptTrace);
    this.turnLogRecorder.setPromptMetadata(toPromptTurnMetadata(promptTrace));
    const label = reason === 'reload' ? 'Prompt trace reload' : 'Prompt trace';
    Logger.info(
      `[会话 ${this.key}] ${label}: system=${promptTrace.system.short_hash}, bundle=${promptTrace.bundle.short_hash}, files=${promptTrace.bundle.file_count}, version=${promptTrace.prompt_version}`,
    );
  }

  private getContextUsageInfo(
    messages: Message[],
    toolTokens = this.getToolDefinitionTokens(),
    promptOverheadTokens = 0,
  ): {
    usedTokens: number;
    toolTokens?: number;
    maxTokens: number;
    usagePercent: number;
  } {
    return this.checkpointCompactionCoordinator.getUsageInfo(
      messages,
      toolTokens,
      promptOverheadTokens,
    );
  }

  private async compactContextIfNeeded(
    messages: Message[],
    phase: CheckpointCompactionPhase,
    signal?: AbortSignal,
    callbacks?: SessionCallbacks,
    force = false,
    toolTokens = this.getToolDefinitionTokens(),
  ): Promise<{ messages: Message[]; compacted: boolean }> {
    if (isManualCreditResume(this.key)) return { messages, compacted: false };
    // Restore/history hydration is not a user goal. Defer paid compaction until admission.
    if (phase === 'restore' && !currentCreditTask()
      && isCatsCoCreditProvider(this.services.aiService.getConfig?.() ?? {})) {
      return this.fitMessagesForSend({ messages, compacted: false });
    }
    const compacted = await this.checkpointCompactionCoordinator.compactIfNeeded(messages, {
      sessionKey: this.key,
      phase,
      force,
      toolTokens,
      signal,
      onStatus: this.createContextCompactionNotifier(callbacks),
      metrics: this.metrics,
    });
    return this.fitMessagesForSend(compacted);
  }

  /**
   * Final guard between the transcript and the request that leaves the process.
   *
   * Checkpoint compaction is best effort by design: it is skipped for unchanged
   * transcripts, and it keeps the original transcript whenever the summary is
   * missing or is not actually smaller. Neither case bounds the payload, and a
   * single oversized tool result - one `sed -n` over a minified HTML file is
   * enough - makes the provider reject the whole request with a 400 before the
   * turn even starts.
   *
   * Callers assign the result back to `this.messages` and persist it, so every
   * step here has to be lossless: folded tool results point at the spill file,
   * trimmed messages keep their head, their tail and that path, and dropping the
   * oldest turns is disabled. A 400 is cheaper than a silently shortened
   * conversation, but not cheaper than a pointer the model can read back.
   */
  private async fitMessagesForSend<T extends { messages: Message[] }>(
    compacted: T,
  ): Promise<T> {
    try {
      const modelConfig = typeof (this.services.aiService as any).getConfig === 'function'
        ? (this.services.aiService as any).getConfig()
        : {};
      const window = resolveModelContextWindow(modelConfig);
      const budgeted = await fitMessagesToBudget(compacted.messages, {
        contextWindowTokens: window.contextWindowTokens,
        dropOldestTurns: false,
      });
      if (budgeted.untouched) return compacted;
      Logger.info(
        `[会话 ${this.key}] 发送前上下文兜底裁剪: 消息 ${compacted.messages.length}->${budgeted.messages.length}, `
        + `截断 ${budgeted.trimmedChars} 字符, 折叠工具结果 ${budgeted.stubbedToolResults} 条, `
        + `丢弃最早 ${budgeted.droppedMessages} 条`,
      );
      return { ...compacted, messages: budgeted.messages };
    } catch (err) {
      Logger.warning(`[会话 ${this.key}] 发送前上下文兜底裁剪失败，按原样发送: ${err}`);
      return compacted;
    }
  }

  private getToolDefinitionTokens(): number {
    return estimateToolsTokens(this.services.toolManager.getToolDefinitions());
  }

  private persistCheckpoint(messages: Message[]): boolean {
    const durable = this.turnContextBuilder.removeTransientMessages(
      stripAssistantArtifactsFromMessages(messages),
    );
    if (!this.lifecycleManager.saveContext(durable)) return false;
    // Cancellation/error cleanup saves session-owned memory. Publish a saved
    // mid-turn checkpoint here so cleanup cannot overwrite it with pre-turn data.
    this.messages = durable;
    return true;
  }

  private createContextCompactionNotifier(
    callbacks: SessionCallbacks | undefined,
  ): ((event: {
    status: 'start' | 'complete' | 'skipped' | 'error';
  }) => Promise<void>) | undefined {
    if (!callbacks?.onThinking) return undefined;
    return async (event) => {
      const message = this.formatContextCompactionStatus(event);
      if (!message) return;
      await this.notifyContextCompaction(callbacks, message);
    };
  }

  private formatContextCompactionStatus(event: {
    status: 'start' | 'complete' | 'skipped' | 'error';
  }): string {
    switch (event.status) {
      case 'start':
        return CHECKPOINT_COMPACTION_START_MESSAGE;
      case 'error':
        return CHECKPOINT_COMPACTION_ERROR_MESSAGE;
      // Success and no-op are not reported here: the single completion notice is
      // emitted after the checkpoint is durably persisted, so the user never
      // sees a "generated" and a "saved" message for the same compaction.
      case 'complete':
      case 'skipped':
      default:
        return '';
    }
  }

  private async notifyContextCompaction(
    callbacks: SessionCallbacks | undefined,
    message: string,
  ): Promise<void> {
    try {
      await callbacks?.onThinking?.(message);
    } catch (err) {
      Logger.warning(`[会话 ${this.key}] 上下文压缩提示发送失败: ${err}`);
    }
  }

  private stopSubAgents(reason: string): void {
    const result = SubAgentManager.getInstance().stopAllForParent(this.key, reason);
    if (result.stopped > 0) {
      Logger.info(`[会话 ${this.key}] ${reason}，已停止 ${result.stopped} 个后台子任务`);
    }
  }

  private enforceInjectedContextLimit(): void {
    const injectedCount = this.messages.filter(m => m.__injected).length;
    if (injectedCount <= AgentSession.MAX_INJECTED_CONTEXT) return;
    const idx = this.messages.findIndex(m => m.__injected);
    if (idx >= 0) this.messages.splice(idx, 1);
  }

  private isAbortError(error: any): boolean {
    return isActivityCancellationError(error);
  }

  private getPartialMessagesFromError(error: AgentTurnRunError): Message[] | null {
    const partialMessages = error?.partialMessages;
    if (!Array.isArray(partialMessages) || partialMessages.length === 0) {
      return null;
    }
    return this.turnContextBuilder.removeTransientMessages(partialMessages);
  }

  private hasRecoverablePartialProgress(messages: Message[]): boolean {
    let rootIndex = -1;
    for (let index = messages.length - 1; index >= 0; index--) {
      if (messages[index].__episodeInputKind === 'root') {
        rootIndex = index;
        break;
      }
    }
    if (rootIndex < 0) return false;
    const episodeId = messages[rootIndex].__episodeId;
    return messages.slice(rootIndex + 1).some(message =>
      (!episodeId || message.__episodeId === episodeId)
      && (message.role === 'tool' || message.role === 'assistant')
    );
  }

  private isModelTimeoutError(error: any): boolean {
    const text = String(error?.message || error || '');
    return /API错误\s*\(504\)|request_timed_out|request timed out|default_request_timeout_in_seconds|upstream request timeout|gateway timeout/i.test(text);
  }

  private isTransientProviderError(error: any): boolean {
    const status = this.extractErrorStatus(error);
    if (status && [500, 502, 503, 504, 520, 524, 529].includes(status)) {
      return true;
    }

    const text = String(error?.message || error || '');
    return /unknown error,\s*520|overloaded_error|service unavailable|bad gateway|gateway timeout|upstream (?:error|timeout)|MaxRetriesExceededError|Connection error|ECONNRESET|ETIMEDOUT|EAI_AGAIN|fetch failed|socket hang up|network error|premature close/i.test(text);
  }

  private isEmptyModelResponseError(error: any): boolean {
    const code = String(error?.code || error?.cause?.code || '').toUpperCase();
    if (code === 'EMPTY_MODEL_RESPONSE') {
      return true;
    }
    return /模型未返回有效内容|模型返回了空响应/i.test(String(error?.message || error || ''));
  }

  private isRelayBudgetError(error: any): boolean {
    const text = String(error?.message || error || '');
    const status = this.extractErrorStatus(error);
    return (
      status === 402
      || /api错误\s*\(402\)|status(?:\s*code)?\s*[:=]?\s*402\b|http(?:\s*status)?\s*[:=]?\s*402\b|payment[_\s-]?required/i.test(text)
      || /budget exceeded|quota exceeded|insufficient quota|insufficient balance|credits? exhausted|monthly budget|model budget|relay budget/i.test(text)
      || /额度.{0,12}(不足|用完|耗尽|超限|达到上限|已用尽)|余额不足|已达.*额度上限/.test(text)
    );
  }

  private extractErrorStatus(error: any): number | null {
    const status = error?.status || error?.response?.status || error?.error?.status;
    if (typeof status === 'number') return status;

    const text = String(error?.message || error || '');
    const match = text.match(/(?:API错误|HTTP|status(?:\s*code)?)\s*[\(:= ]\s*(\d{3})\b/i);
    if (!match) return null;
    const parsed = Number(match[1]);
    return Number.isFinite(parsed) ? parsed : null;
  }

  private currentModelName(): string | null {
    const config = typeof (this.services.aiService as any).getConfig === 'function'
      ? (this.services.aiService as any).getConfig()
      : {};
    const model = String(config?.model || '').trim();
    return model || null;
  }

  private currentProviderName(): string | null {
    const config = typeof (this.services.aiService as any).getConfig === 'function'
      ? (this.services.aiService as any).getConfig()
      : {};
    const provider = String(config?.provider || '').trim();
    return provider || null;
  }

  private formatClassifiedErrorReply(
    category: ModelErrorCategory,
    fallback: string,
    retryCount: number,
  ): string {
    if (
      category === 'image_safety'
      || category === 'content_review'
      || category === 'image_processing_temporary'
      || category === 'relay_route_denied'
      || category === 'vision_unsupported'
      || category === 'input_too_large'
    ) {
      return fallback;
    }
    return retryCount > 0
      ? MODEL_RECOVERY_FAILED_MESSAGE
      : MODEL_REQUEST_FAILED_MESSAGE;
  }

  private formatErrorContextMessage(
    error: any,
    flags: {
      isModelTimeoutError?: boolean;
      isImageSafetyError?: boolean;
      isTransientProviderError?: boolean;
      isEmptyModelResponseError?: boolean;
    },
  ): string {
    const detail = this.sanitizeErrorMessage(error?.message || String(error));
    if (flags.isModelTimeoutError) {
      return `[处理中断: 模型中转请求超时。已保留本轮已完成的工具结果和上下文；如果用户要求继续，请基于当前上下文继续，避免重复已经完成的工具步骤。错误摘要: ${detail}]`;
    }
    if (flags.isImageSafetyError) {
      return `[处理中断: 上游模型拒绝了当前对话中的图片。已保留本轮已完成的上下文；如果用户要求继续，请提示用户删除或更换相关图片，或新开对话后继续。错误摘要: ${detail}]`;
    }
    if (flags.isTransientProviderError) {
      return `[处理中断: 模型服务临时异常或上游网关错误。已保留本轮上下文；如果用户要求继续，请从当前状态继续，不要重复已经完成的工具步骤。错误摘要: ${detail}]`;
    }
    if (flags.isEmptyModelResponseError) {
      return `[处理中断: 模型未返回正文或工具调用，自动重试后仍未恢复。已保留本轮上下文；如果用户重试，请正常处理上一条请求。错误摘要: ${detail}]`;
    }
    return `[处理失败: ${detail}]`;
  }

  private sanitizeErrorMessage(message: string): string {
    const normalized = String(message || 'unknown error')
      .replace(/Bearer\s+[A-Za-z0-9._-]+/gi, 'Bearer [redacted]')
      .replace(/\bsk-[A-Za-z0-9_-]{8,}\b/g, 'sk-[redacted]')
      .replace(/("?api_?key"?\s*[:=]\s*)"?[^"\s,}]+/gi, '$1[redacted]')
      .replace(/("?authorization"?\s*[:=]\s*)"?[^"\s,}]+/gi, '$1[redacted]')
      .replace(/\s+/g, ' ')
      .trim();
    const maxLength = 600;
    if (normalized.length <= maxLength) {
      return normalized;
    }
    return `${normalized.slice(0, maxLength)}...(已截断)`;
  }

}

export function sessionLogAgentIdentity(route: SessionRoute | undefined): SessionLogAgentIdentity | undefined {
  if (!route) return undefined;
  const rawAgentId = route.agentId?.trim();
  const agentId = rawAgentId && route.source === 'catscompany' && /^\d+$/.test(rawAgentId)
    ? `usr${rawAgentId}`
    : rawAgentId;
  if (!agentId) return undefined;
  return {
    agent_id: agentId,
    ...(route.agentBodyId?.trim() && { agent_body_id: route.agentBodyId.trim() }),
    trust: route.identityTrust,
    ...(route.identitySource?.trim() && { source: route.identitySource.trim() }),
  };
}
