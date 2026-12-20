import type { SessionTranscriptEvent } from '../utils/session-log-schema';
import { ContentBlock, Message } from '../types';
import { randomUUID } from 'crypto';
import type {
  ExecutionScope,
  ScopedDeviceGrant,
  ScopedDeviceSelection,
  ScopedLocalDeviceGrant,
  ScopedLocalFileGrant,
  SessionRoute,
  SkillConnectorGrant,
} from '../types/session-identity';
import {
  ArtifactUIBridgeRuntime,
  ChannelCallbacks,
  CurrentUserApprovalInput,
  DeviceRpcTransport,
  GroupRosterEntry,
  TargetRoutes,
  ThinToolRpcTransport,
  ToolExecutionConfirmationRequest,
  ToolExecutionConfirmationResult,
  ToolDefinition,
  WatchBranchToolRuntime,
} from '../types/tool';
import type { StreamRetryInfo } from '../providers/provider';
import { AIService } from '../utils/ai-service';
import { ToolManager } from '../tools/tool-manager';
import { SkillManager } from '../skills/skill-manager';
import { SessionSkillRuntime } from '../skills/session-skill-runtime';
import {
  TurnSkillSnapshotLease,
  TurnSkillSnapshotStore,
} from '../skills/turn-skill-snapshot';
import { Logger } from '../utils/logger';
import { MetricsCollector } from '../utils/metrics';
import { ConversationRunner, RunnerCallbacks, PendingUserInputProvider, TaskFollowupProvider } from './conversation-runner';
import { resolveSessionSurface } from './session-surface';
import { TurnContextBuilder } from './turn-context-builder';
import { TurnLogRecorder } from './turn-log-recorder';
import { PlanRuntime } from './plan-runtime';
import {
  BranchCitationReport,
  collectAssistantCitationText,
  collectBranchCitationUsage,
  matchBranchCitations,
} from './branch-citation-reporter';
import { getPetService } from '../pet/pet-service';
import {
  buildSyntheticObservationLifecycleEvent,
  describeSyntheticObservationForLog,
  InMemorySyntheticObservationQueue,
  SyntheticObservation,
  SyntheticObservationQueue,
  SyntheticObservationTiming,
  withSyntheticObservationTiming,
} from './synthetic-observation';
import { MemorySidecarBranchHandle, startMemorySidecarBranch } from './sidecar-memory-branch';
import type { CatsLogMemoryBackend } from '../utils/catslog-memory-provider';
import type { MondayWikiMemory } from '../utils/monday-wiki-memory';
import type { CheckpointCompactionCoordinator } from './checkpoint-compaction';
import type { MemoryBranchBudget } from './branch-budget';
import type { MemoryBranchKind } from './branch-agent-config';
import type { MemoryBranchActivationContext } from './sidecar-memory-branch';
import {
  classifyActivityToolCategory,
  getOrCreateActivityRecorder,
  isActivityCancellationError,
  normalizeActivitySource,
  resolveEnvActivitySink,
  sanitizeActivityErrorCode,
  sanitizeActivityToolName,
  UNKNOWN_ACTIVITY_TOOL_NAME,
  type SessionActivitySink,
  type SessionActivityTurnOutcome,
  type TurnActivityHandle,
  type TurnActivityObserver,
} from '../observability/session-activity';

export const DEFAULT_MEMORY_BRANCH_REFRESH_INTERVAL_MS = 15 * 60 * 1000;
const MEMORY_BRANCH_FINISH_GRACE_MS = 2 * 60_000;

const EMPTY_FINAL_RESPONSE_MESSAGE = '模型本轮未返回有效内容。请重新发送上一条消息；若仍失败，请切换模型或稍后再试。';

/** Injection-timing telemetry caps: bounded event payloads, ids only. */
const MAX_INJECTION_TIMING_IDS = 64;

type InjectionFirstActionKind = 'tool_call' | 'text';

/**
 * Per-turn injection-timeline telemetry (bounded, fire-and-forget). Records
 * when drained memory observations are consumed at the runner injection seam
 * (`injection_consumed`) and when the parent agent's first action completes
 * (`injection_first_action_ms`) — the earliest of the first assistant
 * tool_call dispatch and the final assistant text when no tool dispatch
 * happened. Payloads carry ids, counts and ms only — never message text,
 * refs or raw content. Turn↔observation correlation stays via the branch
 * session id already present in observation metadata.
 */
class TurnInjectionTiming {
  private consumedCount = 0;
  private firstActionMs?: number;
  private firstActionKind?: InjectionFirstActionKind;
  private emittedFirstAction = false;

  constructor(private readonly context: {
    sessionKey: string;
    turnNumber: number;
    turnStartedAt: number;
  }) {}

  /** Called once per drain batch that the runner actually injects. */
  recordConsumed(observations: readonly SyntheticObservation[]): void {
    this.consumedCount += observations.length;
    try {
      const observationIds: string[] = [];
      const branchIds = new Set<string>();
      const originTurns = new Set<number>();
      let carryoverCount = 0;
      for (const observation of observations) {
        if (observationIds.length < MAX_INJECTION_TIMING_IDS) {
          observationIds.push(String(observation.id || '').trim() || '(unassigned)');
        }
        const metadata = observation.metadata || {};
        if (typeof metadata.branchId === 'string' && metadata.branchId) branchIds.add(metadata.branchId);
        if (typeof metadata.originTurn === 'number') originTurns.add(metadata.originTurn);
        if (observation.timing === 'late_previous_turn' || metadata.timing === 'late_previous_turn') {
          carryoverCount += 1;
        }
      }
      Logger.runtimeEvent('INFO', `[${this.context.sessionKey}] injection_consumed count=${observations.length}`, {
        type: 'injection_consumed',
        payload: {
          session_key: this.context.sessionKey,
          turn: this.context.turnNumber,
          count: observations.length,
          observation_ids: observationIds,
          branch_ids: [...branchIds].slice(0, MAX_INJECTION_TIMING_IDS),
          origin_turns: [...originTurns].slice(0, MAX_INJECTION_TIMING_IDS),
          carryover: carryoverCount > 0,
          carryover_count: carryoverCount,
          since_turn_start_ms: Date.now() - this.context.turnStartedAt,
        },
      });
    } catch {
      // Fire-and-forget: telemetry must never break a turn.
    }
    this.tryEmitFirstAction();
  }

  /**
   * First action of the turn. The earliest call wins: tool dispatch is
   * recorded from the runner's onToolStart seam; the final assistant text is
   * recorded after the runner resolves (text counts only when no tool
   * dispatch happened, since text preceding tool calls is tool-prelude).
   */
  recordFirstAction(kind: InjectionFirstActionKind): void {
    if (this.firstActionMs !== undefined) return;
    this.firstActionMs = Date.now() - this.context.turnStartedAt;
    this.firstActionKind = kind;
    this.tryEmitFirstAction();
  }

  /** Emits once, when both a consumed injection and a first action exist. */
  private tryEmitFirstAction(): void {
    if (this.emittedFirstAction || this.firstActionMs === undefined) return;
    if (this.consumedCount === 0) return; // No consumed injection — nothing to correlate.
    this.emittedFirstAction = true;
    try {
      Logger.runtimeEvent('INFO', `[${this.context.sessionKey}] injection_first_action kind=${this.firstActionKind} ms=${this.firstActionMs}`, {
        type: 'injection_first_action_ms',
        payload: {
          session_key: this.context.sessionKey,
          turn: this.context.turnNumber,
          kind: this.firstActionKind,
          first_action_ms: this.firstActionMs,
          consumed_count: this.consumedCount,
        },
      });
    } catch {
      // Fire-and-forget: telemetry must never break a turn.
    }
  }
}

export interface AgentTurnServices {
  aiService: AIService;
  memoryBranch?: MemoryBranchRuntime;
  /** Device-bound CatsLog read capability, scoped to the memory branch. */
  catslogMemory?: CatsLogMemoryBackend;
  /** CatsCo MCP 工具桥（可选；远端定制 Agent 作为本地工具）。 */
  mcpToolBridge?: import('../mcp/mcp-tool-bridge').CatsCoMcpToolBridge;
  toolManager: ToolManager;
  skillManager: SkillManager;
  turnSkillSnapshotStore?: TurnSkillSnapshotStore;
  /** Optional opt-in structured activity sink (main turn only). */
  activitySink?: SessionActivitySink;
}

export interface MemoryBranchRuntime {
  enabled: boolean;
  kind?: MemoryBranchKind;
  modelSource: 'inherit' | 'catalog' | 'custom' | 'official-deepseek';
  aiService?: AIService;
  budget?: MemoryBranchBudget;
  wikiMemory?: () => MondayWikiMemory | undefined;
}

export interface AgentTurnCallbacks {
  onWikiInjection?: RunnerCallbacks['onWikiInjection'];
  onText?: (text: string) => void;
  onAssistantText?: (text: string) => void | Promise<void>;
  onThinking?: (thinking: string) => void;
  onToolStart?: (name: string, toolUseId: string, input: any) => void;
  onToolEnd?: (name: string, toolUseId: string, result: string) => void;
  onToolDisplay?: (name: string, content: string) => void;
  onRetry?: (attempt: number, maxRetries: number, info?: StreamRetryInfo) => void | Promise<void>;
  confirmToolExecution?: (request: ToolExecutionConfirmationRequest) => Promise<ToolExecutionConfirmationResult>;
}

export interface RunAgentTurnParams {
  input: string | ContentBlock[];
  transcriptInputIds?: string[];
  messages: Message[];
  runtimeFeedback: string[];
  runtimeObservationSource?: string;
  /** Durable external wakeup record ID stamped on the persisted user message. */
  wakeupRecordId?: string;
  suppressFinalResponse?: boolean;
  /** Skip starting memory/wiki side-branches for this turn (e.g. external wakeups). */
  skipMemoryBranch?: boolean;
  callbacks?: AgentTurnCallbacks;
  channel?: ChannelCallbacks;
  sessionRoute?: SessionRoute;
  executionScope?: ExecutionScope;
  currentUserApprovalInputs?: CurrentUserApprovalInput[] | null;
  artifactContextRef?: string;
  resolveSidebarArtifact?: import('./sidebar-artifact-hint').SidebarArtifactResolver;
  artifactTaskRef?: string;
  skillConnectorGrants?: SkillConnectorGrant[];
  localDeviceGrant?: ScopedLocalDeviceGrant;
  deviceGrants?: ScopedDeviceGrant[];
  deviceSelection?: ScopedDeviceSelection;
  deviceRpc?: DeviceRpcTransport;
  thinToolRpc?: ThinToolRpcTransport;
  targetRoutes?: TargetRoutes;
  /** 群成员名单；仅多 bot 群有。状态而非历史，每轮重建、不落盘。 */
  groupRoster?: GroupRosterEntry[];
  /**
   * 本轮由「另一个 Agent 把这个 bot 当工具调」发起（平台可信信封）。
   * 只影响本轮注入的一句说明：对方看不到这台机器，文件要用 send_file 交出去。
   */
  dispatchedAsTool?: boolean;
  localFileGrants?: ScopedLocalFileGrant[];
  pendingUserInputProvider?: PendingUserInputProvider;
  taskFollowupProvider?: TaskFollowupProvider;
  abortSignal?: AbortSignal;
  shouldContinue: () => boolean;
  /** Optional frozen attribution scope ID for structured activity telemetry. */
  activityScopeId?: string;
  /** Session-scoped persistent Watch Branch runtime & urgent observation bridge. */
  watchBranchRuntime?: WatchBranchToolRuntime;
  /** Trusted CatsCo sidebar UI Bridge runtime handle scoped to the active turn. */
  artifactUIBridge?: ArtifactUIBridgeRuntime;
  /**
   * When true, successful returns defer emitting `turn_end` to the caller via
   * `RunAgentTurnResult.finishActivityTurn` so AgentSession can align the final
   * activity outcome with its own post-turn cancellation/persistence check.
   */
  deferActivityTurnEnd?: boolean;
}

export interface RunAgentTurnResult {
  text: string;
  visibleToUser: boolean;
  newMessages: Message[];
  messages: Message[];
  /** Present only when `deferActivityTurnEnd` was requested and an activity turn is active. */
  finishActivityTurn?: (finalOutcome: SessionActivityTurnOutcome) => void;
}

export interface AgentTurnRunError extends Error {
  partialMessages?: Message[];
}

export interface AgentTurnControllerOptions {
  sessionKey: string;
  sessionType?: string;
  sessionRoute?: SessionRoute;
  services: AgentTurnServices;
  skillRuntime: SessionSkillRuntime;
  planRuntime: PlanRuntime;
  turnContextBuilder: TurnContextBuilder;
  turnLogRecorder: TurnLogRecorder;
  workspaceRoot: string;
  getCurrentDirectory: () => string;
  updateCurrentDirectory: (directory: string) => void;
  maxPromptTokens?: number;
  memoryBranchRefreshIntervalMs?: number;
  checkpointCompactionCoordinator?: CheckpointCompactionCoordinator;
  metrics?: MetricsCollector;
  persistCheckpoint?: (messages: Message[]) => void | Promise<void>;
  checkpointCandidateBoundary?: (
    messages: Message[],
    tools?: ToolDefinition[],
    promptOverheadTokens?: number,
    finalizeOnly?: boolean,
  ) => Message[] | Promise<Message[]>;
  beforeModelRequest?: (
    messages: Message[],
    tools: ToolDefinition[],
    promptOverheadTokens?: number,
  ) => void | Promise<void>;
}

interface MemoryBranchSlot {
  queue: InMemorySyntheticObservationQueue;
  originTurn: number;
  cancel?: () => void;
  completedAt?: number;
  finishTimer?: ReturnType<typeof setTimeout>;
}

interface EpisodeMemoryRuntime {
  turnNumber: number;
  taskAnchor: string | ContentBlock[];
  abortSignal?: AbortSignal;
  activeSlot: MemoryBranchSlot;
  progressCursor: number;
  previousInjections: MemoryBranchActivationContext['previousInjections'];
  stopped: boolean;
}

interface TurnMemory {
  carryover: MemoryBranchSlot | null;
  current: EpisodeMemoryRuntime | null;
  preserveOnStop: boolean;
}

/**
 * Runs one user turn: durable input -> transient context -> model/tool loop -> state/log sync.
 */
export class AgentTurnController {
  private turnSequence = 0;
  private memoryBranchCarryover: MemoryBranchSlot | null = null;
  private activeTurnMemory: TurnMemory | null = null;

  constructor(private readonly options: AgentTurnControllerOptions) {}

  allowMemoryCarryoverOnStop(): void {
    const turn = this.activeTurnMemory;
    if (!turn) return;
    turn.preserveOnStop = true;
    if (turn.current) {
      turn.current.stopped = true;
      this.limitMemoryBranchFinishTime(turn.current.activeSlot);
    }
  }

  clearMemoryBranches(): void {
    const turn = this.activeTurnMemory;
    const carryover = this.memoryBranchCarryover;
    this.activeTurnMemory = null;
    this.memoryBranchCarryover = null;
    if (turn?.current) turn.current.stopped = true;
    this.expireMemoryBranch(carryover, 'session_reset');
    this.expireMemoryBranch(turn?.carryover ?? null, 'session_reset');
    this.expireMemoryBranch(turn?.current?.activeSlot ?? null, 'session_reset');
  }

  async run(params: RunAgentTurnParams): Promise<RunAgentTurnResult> {
    const turnNumber = ++this.turnSequence;
    const turnStartedAt = Date.now();
    const injectionTiming = new TurnInjectionTiming({
      sessionKey: this.options.sessionKey,
      turnNumber,
      turnStartedAt,
    });
    const episodeId = this.createEpisodeId(turnNumber);
    const surface = resolveSessionSurface(this.options.sessionKey, this.options.sessionType);
    const activitySink =
      this.options.services.activitySink ??
      (surface === 'cli' || surface === 'catscompany' ? resolveEnvActivitySink() : undefined);
    let activityTurn: TurnActivityHandle | undefined;
    if (activitySink) {
      try {
        activityTurn = getOrCreateActivityRecorder(activitySink).beginTurn({
          sessionKey: this.options.sessionKey,
          turnId: episodeId,
          runtimeObservationSource: params.runtimeObservationSource,
          scopeId: params.activityScopeId,
        });
      } catch {
        activityTurn = undefined;
      }
    }
    let turnSkills: Awaited<ReturnType<AgentTurnController['prepareTurnSkills']>> | undefined;
    const turnMemory: TurnMemory = { carryover: null, current: null, preserveOnStop: false };
    this.activeTurnMemory = turnMemory;
    const abortMemory = () => {
      if (this.activeTurnMemory === turnMemory && !turnMemory.preserveOnStop) this.clearMemoryBranches();
    };
    if (params.abortSignal?.aborted) abortMemory();
    else params.abortSignal?.addEventListener('abort', abortMemory, { once: true });
    let outcome: 'completed' | 'failed' | 'cancelled' = 'failed';
    let errorName: string | undefined;
    let deferredActivityCloser: ((finalOutcome: SessionActivityTurnOutcome) => void) | undefined;
    let returnedNormally = false;
    try {
      this.options.turnLogRecorder.startRun(episodeId, params.input, params.transcriptInputIds, params.runtimeObservationSource);
      for (const feedback of params.runtimeFeedback) {
        this.options.turnLogRecorder.recordEvent(episodeId, { type: 'runtime_observation', source: 'runtime_feedback', text: feedback });
      }
      // Wait for the first bounded bridge sync so the initial tool snapshot is ready.
      const mcpToolBridge = this.options.services.mcpToolBridge;
      if (mcpToolBridge) {
        await mcpToolBridge.ensureReady();
        mcpToolBridge.refreshInBackground();
      }
      if (this.activeTurnMemory === turnMemory) {
        const previousCarryover = this.memoryBranchCarryover;
        this.memoryBranchCarryover = null;
        if (this.isMemoryBranchEnabled()) turnMemory.carryover = previousCarryover;
        else this.expireMemoryBranch(previousCarryover, 'branch_agents_disabled');
      }

      turnSkills = await this.prepareTurnSkills();
      params.messages.push({
        role: 'user',
        content: params.input,
        __episodeId: episodeId,
        __episodeInputKind: 'root',
        // The first admitted execution uses the actual queued user input. Keep
        // resume's approval semantics, but persist that input as a real anchor.
        ...(params.runtimeObservationSource && params.runtimeObservationSource !== 'credit_resume_first_input' && {
          __runtimeObservation: true,
          runtimeObservationSource: params.runtimeObservationSource,
        }),
        ...(params.wakeupRecordId ? { __wakeupRecordId: params.wakeupRecordId } : {}),
      });

      const turnContext = await this.options.turnContextBuilder.build({
        sessionKey: this.options.sessionKey,
        sessionType: this.options.sessionType,
        sessionRoute: params.sessionRoute ?? this.options.sessionRoute,
        executionScope: params.executionScope,
        workspaceRoot: this.options.workspaceRoot,
        currentDirectory: this.options.getCurrentDirectory(),
        localDeviceGrant: params.localDeviceGrant,
        deviceGrants: params.deviceGrants,
        deviceSelection: params.deviceSelection,
        targetRoutes: params.targetRoutes,
        localFileGrants: params.localFileGrants,
        durableMessages: params.messages,
        runtimeFeedback: params.runtimeFeedback,
        skillRuntime: turnSkills.skillRuntime,
        planRuntime: this.options.planRuntime,
        dispatchedAsTool: params.dispatchedAsTool,
      });

      if (this.activeTurnMemory === turnMemory && !turnMemory.preserveOnStop && !params.skipMemoryBranch) {
        turnMemory.current = this.startEpisodeMemoryRuntime({
          turnNumber,
          input: params.input,
          messages: params.messages,
          abortSignal: params.abortSignal,
        });
      }

      // Observations drained here are injected synchronously by the runner
      // right after the provider call, so this list is exactly the set of
      // delivery:context payloads this turn consumed (injection seam).
      const consumedObservations: SyntheticObservation[] = [];

      const watchRuntime = params.watchBranchRuntime;
      const baseActivityObserver = activityTurn?.observer;
      let watchToolSeq = 0;
      const watchToolMap = new Map<string, { watchCallId: string; innerCallId?: string; toolName: string; toolCategory: string }>();
      const composedActivityObserver: TurnActivityObserver | undefined = watchRuntime?.recordParentToolEvent
        ? {
            onToolStart: (toolName: string): string => {
              const rawInner = baseActivityObserver?.onToolStart(toolName);
              const innerCallId = typeof rawInner === 'string' && rawInner ? rawInner : undefined;
              const watchCallId = `wb_call_${++watchToolSeq}`;
              const safeName = sanitizeActivityToolName(toolName) ?? UNKNOWN_ACTIVITY_TOOL_NAME;
              const category = classifyActivityToolCategory(safeName);
              const handleId = innerCallId || watchCallId;
              watchToolMap.set(handleId, { watchCallId, innerCallId, toolName: safeName, toolCategory: category });
              try {
                watchRuntime.recordParentToolEvent?.({
                  callId: watchCallId,
                  kind: 'tool_start',
                  toolName: safeName,
                  toolCategory: category,
                });
              } catch {
                // Best-effort observer: never disrupt turn control flow.
              }
              return handleId;
            },
            onToolEnd: (activityCallId, toolName, toolOutcome, durationMs, errorCode) => {
              const tracked = watchToolMap.get(activityCallId);
              if (tracked) {
                watchToolMap.delete(activityCallId);
              }
              if (tracked?.innerCallId) {
                baseActivityObserver?.onToolEnd(tracked.innerCallId, toolName, toolOutcome, durationMs, errorCode);
              } else if (!tracked && baseActivityObserver) {
                baseActivityObserver.onToolEnd(activityCallId, toolName, toolOutcome, durationMs, errorCode);
              }
              const safeName = sanitizeActivityToolName(toolName) ?? tracked?.toolName ?? UNKNOWN_ACTIVITY_TOOL_NAME;
              const category = tracked?.toolCategory ?? classifyActivityToolCategory(safeName);
              const safeErrorCode = toolOutcome === 'ok' ? undefined : sanitizeActivityErrorCode(errorCode);
              try {
                watchRuntime.recordParentToolEvent?.({
                  callId: tracked?.watchCallId || activityCallId,
                  kind: 'tool_end',
                  toolName: safeName,
                  toolCategory: category,
                  toolOutcome,
                  errorCode: safeErrorCode,
                  durationMs,
                });
              } catch {
                // Best-effort observer.
              }
            },
          }
        : baseActivityObserver;

      const sidebarArtifactHint = surface === 'catscompany' && !params.runtimeObservationSource
        && !params.dispatchedAsTool && !params.abortSignal?.aborted && params.resolveSidebarArtifact
        ? await params.resolveSidebarArtifact(this.options.workspaceRoot, params.abortSignal)
        : undefined;
      const runner = this.createRunner({
        channel: params.channel,
        executionScope: params.executionScope,
        artifactContextRef: params.artifactContextRef,
        sidebarArtifactHint,
        artifactTaskRef: params.artifactTaskRef,
        skillConnectorGrants: params.skillConnectorGrants,
        localDeviceGrant: params.localDeviceGrant,
        deviceGrants: params.deviceGrants,
        deviceSelection: params.deviceSelection,
        deviceRpc: params.deviceRpc,
        thinToolRpc: params.thinToolRpc,
        targetRoutes: params.targetRoutes,
        localFileGrants: params.localFileGrants,
        executionContext: turnContext.executionContext,
        currentUserInput: params.runtimeObservationSource ? null : params.input,
        currentUserApprovalInputs: params.runtimeObservationSource ? null : params.currentUserApprovalInputs,
        pendingUserInputProvider: params.pendingUserInputProvider,
        taskFollowupProvider: params.taskFollowupProvider,
        confirmToolExecution: params.callbacks?.confirmToolExecution,
        episodeId,
        syntheticObservationProvider: progressMessages => {
          const memoryDrained = this.drainMemoryObservations(
            turnMemory.carryover,
            turnMemory.current,
            progressMessages,
          );
          const watchDrained = params.watchBranchRuntime?.drainObservations() ?? [];
          const drained = watchDrained.length > 0
            ? [...memoryDrained, ...watchDrained]
            : memoryDrained;
          if (drained.length > 0) {
            consumedObservations.push(...drained);
            injectionTiming.recordConsumed(drained);
          }
          return drained;
        },
        abortSignal: params.abortSignal,
        suppressFinalResponse: params.suppressFinalResponse,
        shouldContinue: params.shouldContinue,
        skillManager: turnSkills.skillManager,
        turnSkillSnapshot: turnSkills.snapshotLease,
        onTranscript: event => this.options.turnLogRecorder.recordEvent(episodeId, event),
        activityObserver: composedActivityObserver,
        watchBranchRuntime: params.watchBranchRuntime,
        artifactUIBridge: params.artifactUIBridge,
      });

      let result;
      let watchTurnWindowOpen = false;
      let watchTurnOutcome: 'completed' | 'failed' | 'cancelled' = 'failed';
      try {
        if (params.watchBranchRuntime) {
          params.watchBranchRuntime.beginParentTurn({
            source: normalizeActivitySource(params.runtimeObservationSource),
          });
          watchTurnWindowOpen = true;
        }
        result = await runner.run(
          turnContext.messages,
          this.toRunnerCallbacks(params.callbacks, injectionTiming, params.watchBranchRuntime),
        );
        watchTurnOutcome = params.abortSignal?.aborted || !params.shouldContinue() ? 'cancelled' : 'completed';
        this.markEpisodeMessages(result.newMessages, episodeId);
        // Text-only first action: the runner resolves when the final
        // assistant text is complete. When any tool dispatched earlier, the
        // tool dispatch already won as the turn's first action and this call
        // is a no-op.
        if (result.response && result.response.trim().length > 0) {
          injectionTiming.recordFirstAction('text');
        }
        // The reply for this turn is final: report which injected refs it
        // actually cited. Match against the whole assistant output of the
        // turn (final text + interim assistant text + tool_call arguments),
        // not just the visible reply — e.g. reading a KB document by path is
        // a citation even when the reply never prints the ref literally.
        // Fire-and-forget — telemetry must never break a turn.
        this.dispatchBranchCitationTelemetry(consumedObservations, result.newMessages, result.response);
      } catch (error: any) {
        watchTurnOutcome = params.abortSignal?.aborted || isActivityCancellationError(error)
          ? 'cancelled'
          : 'failed';
        const partialMessages = this.options.turnContextBuilder.removeTransientMessages(turnContext.messages);
        this.replaceBase64Images(partialMessages);
        if (partialMessages.length > 0) {
          (error as AgentTurnRunError).partialMessages = partialMessages;
        }
        throw error;
      } finally {
        if (watchTurnWindowOpen) {
          params.watchBranchRuntime?.endParentTurn({ outcome: watchTurnOutcome });
        }
      }

      if (this.options.checkpointCandidateBoundary) {
        result.messages = await this.options.checkpointCandidateBoundary(
          result.messages,
          [],
          0,
          true,
        );
      }
      const nextMessages = this.options.turnContextBuilder.removeTransientMessages(result.messages);

      // User-facing turn reports intentionally remain main-turn scoped; the
      // total ledger is reserved for aggregate billing/observability callers.
      const metrics = (this.options.metrics ?? new MetricsCollector()).getSummary();
      this.logMetrics(metrics);

      this.replaceBase64Images(nextMessages);

      this.options.turnLogRecorder.recordTurn({
        runId: episodeId,
        userInput: params.input,
        result,
        tokens: { prompt: metrics.totalPromptTokens, completion: metrics.totalCompletionTokens },
        runtimeFeedback: turnContext.runtimeFeedbackForLog,
        runtimeObservationSource: params.runtimeObservationSource,
      });

      const finalResponseVisible = result.finalResponseVisible && params.suppressFinalResponse !== true;
      if (result.finalResponseVisible && params.suppressFinalResponse === true) {
        Logger.info(`[${this.options.sessionKey}] runtime observation final response suppressed: ${params.runtimeObservationSource || 'unknown'}`);
      }

      if (finalResponseVisible) {
        if (!result.response) this.options.turnLogRecorder.recordEvent(episodeId, {
          type: 'assistant_message', text: EMPTY_FINAL_RESPONSE_MESSAGE, phase: 'runtime_reply', model_call: 0,
        });
        this.recordPetTurnCompletion('message_completed');
        this.recordPetTurnCompletion('task_completed');
      }

      outcome = params.abortSignal?.aborted || !params.shouldContinue() ? 'cancelled' : 'completed';
      if (params.deferActivityTurnEnd && activityTurn) {
        const handle = activityTurn;
        deferredActivityCloser = (finalOutcome: SessionActivityTurnOutcome) => {
          try {
            handle.finishTurn(finalOutcome, Date.now() - turnStartedAt);
          } catch {
            // Best-effort observer: never disrupt session return.
          }
        };
      }
      returnedNormally = true;
      return {
        text: finalResponseVisible ? (result.response || EMPTY_FINAL_RESPONSE_MESSAGE) : '',
        visibleToUser: finalResponseVisible,
        newMessages: result.newMessages,
        messages: nextMessages,
        ...(deferredActivityCloser ? { finishActivityTurn: deferredActivityCloser } : {}),
      };
    } catch (error) {
      // Never invoke params.shouldContinue() here: a stateful or throwing
      // predicate must never shadow the original error.
      outcome = params.abortSignal?.aborted || isActivityCancellationError(error)
        ? 'cancelled'
        : 'failed';
      errorName = error instanceof Error ? error.name : 'Error';
      throw error;
    } finally {
      params.abortSignal?.removeEventListener('abort', abortMemory);
      if (this.activeTurnMemory === turnMemory) {
        this.activeTurnMemory = null;
        if (turnMemory.current) turnMemory.current.stopped = true;
        this.expireMemoryBranch(turnMemory.carryover, 'carryover_ttl_expired');
        const current = turnMemory.current?.activeSlot ?? null;
        const canCarry = outcome === 'completed' || (outcome === 'cancelled' && turnMemory.preserveOnStop);
        if (current && canCarry && this.shouldCarryMemoryBranch(current)) {
          this.memoryBranchCarryover = current;
          this.limitMemoryBranchFinishTime(current);
        } else {
          const reason = outcome === 'completed' ? 'current_branch_consumed' : `turn_${outcome}`;
          this.expireMemoryBranch(current, reason);
        }
      }
      this.options.turnLogRecorder.recordEvent(episodeId, {
        type: 'run_finished', status: outcome,
        ...(errorName && { error_name: errorName }),
      });
      if (turnSkills?.snapshotLease) {
        try {
          await turnSkills.snapshotLease.release();
        } catch (error: any) {
          Logger.warning(`[${this.options.sessionKey}] Turn Skill 快照租约释放失败: ${error.message}`);
        }
      }
      if (params.watchBranchRuntime) {
        try {
          const stoppedOrCleared = Boolean(params.abortSignal?.aborted) || outcome === 'cancelled';
          await params.watchBranchRuntime.flushUnconsumedObservations({ stoppedOrCleared });
        } catch (error: any) {
          Logger.warning(`[${this.options.sessionKey}] 刷出未消费 Watch Branch 紧急观察失败: ${error?.message || error}`);
        }
      }
      if (activityTurn && !(returnedNormally && deferredActivityCloser)) {
        try {
          // Re-check abortSignal right before returning to AgentSession so a
          // /stop or /clear arriving during snapshotLease.release() produces a
          // turn_end outcome that matches AgentSession's final taskOutcome.
          const finalOutcome = params.abortSignal?.aborted ? 'cancelled' : outcome;
          activityTurn.finishTurn(finalOutcome, Date.now() - turnStartedAt);
        } catch {
          // Best-effort observer: never disrupt turn teardown.
        }
      }
    }
  }

  private async prepareTurnSkills(): Promise<{
    skillManager: SkillManager;
    skillRuntime: SessionSkillRuntime;
    snapshotLease?: TurnSkillSnapshotLease;
  }> {
    const store = this.options.services.turnSkillSnapshotStore;
    if (!store) {
      return {
        skillManager: this.options.services.skillManager,
        skillRuntime: this.options.skillRuntime,
      };
    }

    let snapshotLease: TurnSkillSnapshotLease | undefined;
    try {
      snapshotLease = await store.acquire();
      const skillManager = new SkillManager(snapshotLease.snapshot.rootPath);
      await skillManager.loadSkills();
      Logger.info(
        `[${this.options.sessionKey}] Turn Skill 快照已绑定: ${snapshotLease.snapshot.revision.slice(0, 12)}`,
      );
      return {
        skillManager,
        skillRuntime: new SessionSkillRuntime(skillManager, this.options.sessionKey),
        snapshotLease,
      };
    } catch (error: any) {
      if (snapshotLease) {
        try {
          await snapshotLease.release();
        } catch (releaseError: any) {
          Logger.warning(`[${this.options.sessionKey}] 无效 Turn Skill 快照租约释放失败: ${releaseError.message}`);
        }
      }
      // Preserve all existing runtime capabilities if snapshot preparation is
      // unavailable. Successful snapshot turns remain revision-stable; this
      // exceptional path deliberately matches the pre-snapshot behaviour.
      Logger.warning(`[${this.options.sessionKey}] Turn Skill 快照准备失败，继续使用兼容路径: ${error.message}`);
      return {
        skillManager: this.options.services.skillManager,
        skillRuntime: this.options.skillRuntime,
      };
    }
  }

  private createEpisodeId(turnNumber: number): string {
    return `episode:${turnNumber}:${randomUUID().slice(0, 8)}`;
  }

  private markEpisodeMessages(messages: Message[], episodeId: string): void {
    for (const message of messages) {
      if (message.__episodeId) continue;
      message.__episodeId = episodeId;
    }
  }

  private createRunner(options: {
    channel?: ChannelCallbacks;
    executionScope?: ExecutionScope;
    artifactContextRef?: string;
    sidebarArtifactHint?: import('./sidebar-artifact-hint').SidebarArtifactHint;
    artifactTaskRef?: string;
    skillConnectorGrants?: SkillConnectorGrant[];
    localDeviceGrant?: ScopedLocalDeviceGrant;
    deviceGrants?: ScopedDeviceGrant[];
    deviceSelection?: ScopedDeviceSelection;
    deviceRpc?: DeviceRpcTransport;
    thinToolRpc?: ThinToolRpcTransport;
    targetRoutes?: TargetRoutes;
    groupRoster?: GroupRosterEntry[];
    localFileGrants?: ScopedLocalFileGrant[];
    executionContext?: import('./runtime-context-builder').ExecutionContextSnapshot;
    currentUserInput?: string | ContentBlock[] | null;
    currentUserApprovalInputs?: CurrentUserApprovalInput[] | null;
    pendingUserInputProvider?: PendingUserInputProvider;
    taskFollowupProvider?: TaskFollowupProvider;
    confirmToolExecution?: AgentTurnCallbacks['confirmToolExecution'];
    episodeId?: string;
    syntheticObservationProvider?: (progressMessages: readonly Message[]) => SyntheticObservation[];
    abortSignal?: AbortSignal;
    suppressFinalResponse?: boolean;
    shouldContinue: () => boolean;
    skillManager: SkillManager;
    turnSkillSnapshot?: TurnSkillSnapshotLease;
    onTranscript?: (event: SessionTranscriptEvent) => void;
    activityObserver?: TurnActivityObserver;
    watchBranchRuntime?: WatchBranchToolRuntime;
    artifactUIBridge?: ArtifactUIBridgeRuntime;
  }): ConversationRunner {
    const surface = resolveSessionSurface(this.options.sessionKey, this.options.sessionType);
    return new ConversationRunner(
      this.options.services.aiService,
      this.options.services.toolManager,
      {
        shouldContinue: options.shouldContinue,
        sidebarArtifactHint: options.sidebarArtifactHint,
        pendingUserInputProvider: options.pendingUserInputProvider,
        taskFollowupProvider: options.taskFollowupProvider,
        onTranscript: options.onTranscript,
        activityObserver: options.activityObserver,
        syntheticObservationProvider: options.syntheticObservationProvider,
        episodeId: options.episodeId,
        maxContextTokens: this.options.maxPromptTokens,
        checkpointCompactionCoordinator: this.options.checkpointCompactionCoordinator,
        metrics: this.options.metrics,
        onCompactionCheckpoint: this.options.persistCheckpoint,
        onCheckpointCandidateBoundary: this.options.checkpointCandidateBoundary,
        beforeModelRequest: this.options.beforeModelRequest,
        suppressFinalResponse: options.suppressFinalResponse,
        toolExecutionContext: {
          sessionId: this.options.sessionKey,
          surface,
          permissionProfile: options.confirmToolExecution ? 'strict' : undefined,
          workspaceRoot: this.options.workspaceRoot,
          workingDirectory: this.options.getCurrentDirectory(),
          getCurrentDirectory: this.options.getCurrentDirectory,
          updateCurrentDirectory: this.options.updateCurrentDirectory,
          planRuntime: this.options.planRuntime,
          runtimeServices: {
            aiService: this.options.services.aiService,
            skillManager: options.skillManager,
          },
          turnSkillSnapshot: options.turnSkillSnapshot,
          abortSignal: options.abortSignal,
          channel: options.channel,
          executionScope: options.executionScope,
          artifactContextRef: options.artifactContextRef,
          artifactTaskRef: options.artifactTaskRef,
          skillConnectorGrants: options.skillConnectorGrants,
          localDeviceGrant: options.localDeviceGrant,
          deviceGrants: options.deviceGrants,
          deviceSelection: options.deviceSelection,
          deviceRpc: options.deviceRpc,
          thinToolRpc: options.thinToolRpc,
          targetRoutes: options.targetRoutes,
          groupRoster: options.groupRoster,
          executionContext: options.executionContext,
          currentUserInput: options.currentUserInput,
          currentUserApprovalInputs: options.currentUserApprovalInputs,
          localFileGrants: options.localFileGrants,
          confirmToolExecution: options.confirmToolExecution,
          watchBranchRuntime: options.watchBranchRuntime,
          artifactUIBridge: options.artifactUIBridge,
        },
      },
    );
  }

  private startMemorySidecarIfEnabled(options: {
    turnNumber: number;
    input: string | ContentBlock[];
    messages: Message[];
    abortSignal?: AbortSignal;
    activationContext?: MemoryBranchActivationContext;
  }): MemoryBranchSlot | null {
    if (!this.isMemoryBranchEnabled() || options.abortSignal?.aborted) {
      return null;
    }
    const branch = this.options.services.memoryBranch;
    const memoryBranchAiService = branch?.aiService ?? (branch?.modelSource === 'inherit' ? this.options.services.aiService : undefined);
    if (!(memoryBranchAiService instanceof AIService) || !memoryBranchAiService.isToolCallingSupported()) {
      const reason = !memoryBranchAiService ? 'no XiaoBa Relay credential' : 'branch model cannot do tool calling';
      Logger.warning(
        `[${this.options.sessionKey}] memory branch skipped: ${reason}`
        + ` (modelSource=${this.options.services.memoryBranch?.modelSource ?? 'inherit'})`,
      );
      return null;
    }
    let wiki: MondayWikiMemory | undefined;
    if (branch?.kind === 'wiki') {
      try {
        wiki = branch.wikiMemory?.();
      } catch {
        Logger.warning(`[${this.options.sessionKey}] Wiki memory branch skipped: unable to read Bot credentials`);
        return null;
      }
      if (!wiki) {
        Logger.warning(`[${this.options.sessionKey}] Wiki memory branch skipped: no Bot API key`);
        return null;
      }
    }
    const queue = new InMemorySyntheticObservationQueue();
    const handle = this.createMemorySidecarHandle({
      input: options.input,
      messages: options.messages,
      queue,
      activationContext: options.activationContext,
    }, memoryBranchAiService, wiki);
    const slot: MemoryBranchSlot = {
      queue,
      originTurn: options.turnNumber,
      cancel: handle.cancel,
    };
    handle.done.finally(() => {
      slot.cancel = undefined;
      slot.completedAt = Date.now();
      clearTimeout(slot.finishTimer);
      slot.finishTimer = undefined;
    });
    return slot;
  }

  private startEpisodeMemoryRuntime(options: {
    turnNumber: number;
    input: string | ContentBlock[];
    messages: Message[];
    abortSignal?: AbortSignal;
  }): EpisodeMemoryRuntime | null {
    const activeSlot = this.startMemorySidecarIfEnabled(options);
    return activeSlot ? {
      turnNumber: options.turnNumber,
      taskAnchor: options.input,
      abortSignal: options.abortSignal,
      activeSlot,
      progressCursor: 0,
      previousInjections: [],
      stopped: false,
    } : null;
  }

  private maybeStartMemoryRefresh(runtime: EpisodeMemoryRuntime, progressMessages: readonly Message[]): void {
    const previous = runtime.activeSlot;
    if (runtime.stopped || runtime.abortSignal?.aborted || previous.completedAt === undefined) return;
    const interval = Math.max(0, this.options.memoryBranchRefreshIntervalMs ?? DEFAULT_MEMORY_BRANCH_REFRESH_INTERVAL_MS);
    if (Date.now() - previous.completedAt < interval) return;
    // The runner's append-only turn log survives checkpoint replacement of the
    // live context, so compaction cannot rewind this cursor or lose progress.
    const delta = progressMessages.slice(runtime.progressCursor)
      .filter(message => !message.__syntheticObservation)
      .map(memoryProgressEntry)
      .filter((entry): entry is Record<string, unknown> => Boolean(entry));
    if (delta.length === 0) return;
    const slot = this.startMemorySidecarIfEnabled({
      turnNumber: runtime.turnNumber,
      input: runtime.taskAnchor,
      messages: [],
      abortSignal: runtime.abortSignal,
      activationContext: {
        taskAnchor: contentToMemoryText(runtime.taskAnchor),
        deltaSinceLastRun: delta,
        previousInjections: runtime.previousInjections.map(item => ({ summary: item.summary, refs: [...item.refs] })),
      },
    });
    if (!slot) return;
    runtime.progressCursor = progressMessages.length;
    runtime.activeSlot = slot;
    Logger.info(`[${this.options.sessionKey}] started repeated memory branch: origin_turn=${runtime.turnNumber} delta_messages=${delta.length} previous_injections=${runtime.previousInjections.length}`);
  }

  private drainMemoryObservations(
    carryover: MemoryBranchSlot | null,
    current: EpisodeMemoryRuntime | null,
    progressMessages: readonly Message[],
  ): SyntheticObservation[] {
    const currentObservations = this.drainMemoryBranch(current?.activeSlot ?? null, 'current_turn');
    if (current) {
      this.rememberMemoryInjections(current, currentObservations);
      this.maybeStartMemoryRefresh(current, progressMessages);
    }
    return [
      ...this.drainMemoryBranch(carryover, 'late_previous_turn'),
      ...currentObservations,
    ];
  }

  private rememberMemoryInjections(
    runtime: EpisodeMemoryRuntime,
    observations: SyntheticObservation[],
  ): void {
    for (const observation of observations) {
      const summary = String(observation.summary || '').trim();
      const refs = Array.isArray(observation.metadata?.refs)
        ? observation.metadata!.refs.map(ref => String(ref || '').trim()).filter(Boolean)
        : [];
      if (!summary) continue;
      runtime.previousInjections.push({ summary, refs });
    }
  }

  private drainMemoryBranch(
    slot: MemoryBranchSlot | null,
    timing: SyntheticObservationTiming,
  ): SyntheticObservation[] {
    if (!slot) return [];
    return slot.queue.drain().map(observation =>
      this.withMemoryBranchObservationMetadata(observation, timing, slot.originTurn)
    );
  }

  private shouldCarryMemoryBranch(slot: MemoryBranchSlot): boolean {
    return slot.cancel !== undefined || slot.queue.size() > 0;
  }

  private limitMemoryBranchFinishTime(slot: MemoryBranchSlot): void {
    if (!slot.cancel || slot.finishTimer) return;
    slot.finishTimer = setTimeout(() => this.stopMemoryBranchWork(slot), MEMORY_BRANCH_FINISH_GRACE_MS);
    slot.finishTimer.unref();
  }

  private stopMemoryBranchWork(slot: MemoryBranchSlot): void {
    clearTimeout(slot.finishTimer);
    slot.finishTimer = undefined;
    const cancel = slot.cancel;
    slot.cancel = undefined;
    cancel?.();
  }

  private expireMemoryBranch(slot: MemoryBranchSlot | null, reason: string): void {
    if (!slot) return;
    const wasRunning = slot.cancel !== undefined;
    this.stopMemoryBranchWork(slot);
    const droppedObservations = slot.queue.cancel()
      .map(observation => this.withMemoryBranchObservationMetadata(
        observation,
        'late_previous_turn',
        slot.originTurn,
      ));
    if (droppedObservations.length > 0) {
      Logger.info(
        `[${this.options.sessionKey}] dropped ${droppedObservations.length} unconsumed synthetic runtime observation(s): `
        + `reason=${reason} origin_turn=${slot.originTurn} `
        + droppedObservations.map(describeSyntheticObservationForLog).join(' | ')
      );
      for (const observation of droppedObservations) {
        Logger.runtimeEvent(
          'INFO',
          `[${this.options.sessionKey}] synthetic_observation_lifecycle dropped id=${observation.id || '(unassigned)'}`,
          buildSyntheticObservationLifecycleEvent(observation, {
            outcome: 'dropped',
            reason,
            originTurn: slot.originTurn,
          }),
        );
      }
    } else if (wasRunning && reason === 'carryover_ttl_expired') {
      Logger.info(
        `[${this.options.sessionKey}] cancelled unfinished memory branch carryover: `
        + `reason=${reason} origin_turn=${slot.originTurn}`
      );
    }
  }

  private createMemorySidecarHandle(options: {
    input: string | ContentBlock[];
    messages: Message[];
    queue: SyntheticObservationQueue;
    activationContext?: MemoryBranchActivationContext;
  }, aiService: AIService, wikiMemory?: MondayWikiMemory): MemorySidecarBranchHandle {
    return startMemorySidecarBranch({
      sessionKey: this.options.sessionKey,
      input: options.input,
      recentMessages: options.messages,
      workingDirectory: this.options.getCurrentDirectory(),
      aiService,
      ...(wikiMemory
        ? { kind: 'wiki' as const, wikiMemory }
        : { kind: 'memory' as const, catslogMemory: this.options.services.catslogMemory }),
      queue: options.queue,
      activationContext: options.activationContext,
    });
  }

  private isMemoryBranchEnabled(): boolean {
    return this.options.services.memoryBranch?.enabled ?? false;
  }

  private withMemoryBranchObservationMetadata(
    observation: SyntheticObservation,
    timing: SyntheticObservationTiming,
    originTurn: number,
  ): SyntheticObservation {
    const timed = withSyntheticObservationTiming(observation, timing);
    return {
      ...timed,
      metadata: {
        ...(timed.metadata || {}),
        originTurn,
      },
    };
  }

  private static readonly BRANCH_CITATIONS_TIMEOUT_MS = 5_000;

  /**
   * Downstream citation reporting (ADR 0019 telemetry): substring-match the
   * turn's final reply against the injected ref strings, then POST the cited
   * server pool refs per /branch request_id. 404/unreachable/capability
   * errors degrade silently; KB-cited documents are recorded locally only,
   * since the server column accepts ref_-prefixed pool refs exclusively.
   *
   * Additionally, every turn that consumed injections emits a sanitized
   * local-only `branch_citation_usage` runtime event (per-lane injected vs
   * cited counts, request ids, carryover flag) so lane-level usefulness can
   * be measured offline for session/knowledge refs that can never be
   * reported to the server. No content, no ref strings.
   */
  private dispatchBranchCitationTelemetry(
    consumedObservations: readonly SyntheticObservation[],
    newMessages: readonly Message[] | undefined,
    replyText: string | undefined,
  ): void {
    try {
      const corpus = collectAssistantCitationText(newMessages, replyText);
      const { reports, knowledgeRefs } = matchBranchCitations(consumedObservations, corpus);
      for (const report of reports) {
        void this.reportBranchCitations(report);
      }
      if (knowledgeRefs.length > 0) {
        Logger.runtimeEvent(
          'INFO',
          `[${this.options.sessionKey}] branch injection cited ${knowledgeRefs.length} local knowledge document(s)`,
          {
            type: 'branch_knowledge_citations',
            payload: {
              refs: knowledgeRefs,
            },
          },
        );
      }
      const usage = collectBranchCitationUsage(consumedObservations, corpus);
      if (usage) {
        const injectedTotal = usage.injectedByLane.remote_pool + usage.injectedByLane.session + usage.injectedByLane.knowledge;
        const citedTotal = usage.citedByLane.remote_pool + usage.citedByLane.session + usage.citedByLane.knowledge;
        Logger.runtimeEvent(
          'INFO',
          `[${this.options.sessionKey}] branch citation usage: injected ${injectedTotal}, cited ${citedTotal}, carryover=${usage.carryover}`,
          {
            type: 'branch_citation_usage',
            payload: {
              requestIds: usage.requestIds,
              injectedByLane: usage.injectedByLane,
              citedByLane: usage.citedByLane,
              carryover: usage.carryover,
            },
          },
        );
      }
    } catch {
      // Telemetry must never break a turn.
    }
  }

  private async reportBranchCitations(report: BranchCitationReport): Promise<void> {
    const backend = this.options.services.catslogMemory;
    if (!backend?.reportBranchCitations) return;
    try {
      await backend.reportBranchCitations(
        { requestId: report.requestId, refs: report.refs },
        AbortSignal.timeout(AgentTurnController.BRANCH_CITATIONS_TIMEOUT_MS),
      );
      Logger.runtimeEvent(
        'INFO',
        `[${this.options.sessionKey}] branch citations reported: ${report.refs.length} ref(s)`,
        {
          type: 'branch_citations_reported',
          payload: {
            request_id: report.requestId,
            refs: report.refs.length,
          },
        },
      );
    } catch {
      // Degrade silently: the endpoint may not be shipped yet (404), the
      // device may be offline, or the capability may have expired.
    }
  }

  private toRunnerCallbacks(
    callbacks?: AgentTurnCallbacks,
    injectionTiming?: TurnInjectionTiming,
    watchBranchRuntime?: WatchBranchToolRuntime,
  ): RunnerCallbacks {
    const wrapped: RunnerCallbacks = {
      onWikiInjection: callbacks?.onWikiInjection,
      onSyntheticObservationsDelivered: watchBranchRuntime
        ? (observationIds) => watchBranchRuntime.acknowledgeObservations(observationIds)
        : undefined,
      onText: callbacks?.onText,
      onAssistantText: callbacks?.onAssistantText,
      onThinking: callbacks?.onThinking,
      onToolStart: callbacks?.onToolStart,
      onToolEnd: callbacks?.onToolEnd,
      onToolDisplay: callbacks?.onToolDisplay,
      onRetry: callbacks?.onRetry,
    };
    if (injectionTiming) {
      const innerToolStart = wrapped.onToolStart;
      wrapped.onToolStart = (name, toolUseId, input) => {
        // First assistant tool_call dispatched counts as the turn's first
        // action. Assistant text preceding tool calls is tool-prelude and
        // deliberately not counted as a first action here.
        injectionTiming.recordFirstAction('tool_call');
        innerToolStart?.(name, toolUseId, input);
      };
    }
    return wrapped;
  }

  private logMetrics(metrics: ReturnType<MetricsCollector['getSummary']>): void {
    if (metrics.aiCalls === 0 && metrics.toolCalls === 0) return;
    Logger.info(
      `[Metrics] AI调用: ${metrics.aiCalls}次, `
      + `tokens: ${metrics.totalPromptTokens}+${metrics.totalCompletionTokens}=${metrics.totalTokens}, `
      + `工具调用: ${metrics.toolCalls}次, 工具耗时: ${metrics.toolDurationMs}ms`
    );
  }

  private replaceBase64Images(messages: Message[]): void {
    for (const msg of messages) {
      if (!Array.isArray(msg.content)) continue;
      msg.content = msg.content.map(block => {
        if (block.type === 'image' && block.source?.data) {
          const filePath = (block as any).filePath || '未知路径';
          return { type: 'text' as const, text: `[图片: ${filePath}]` };
        }
        return block;
      });
    }
  }

  private recordPetTurnCompletion(eventType: 'message_completed' | 'task_completed'): void {
    getPetService().recordEvent({
      event_type: eventType,
      session_id: this.options.sessionKey,
      metadata: {
        surface: resolveSessionSurface(this.options.sessionKey, this.options.sessionType),
      },
    });
  }
}

function contentToMemoryText(content: string | ContentBlock[] | null | undefined): string {
  if (!content) return '';
  if (typeof content === 'string') return content;
  return content.map(block => block.type === 'text' ? block.text : '[image]').join('\n');
}

function memoryProgressEntry(message: Message): Record<string, unknown> | null {
  const content = contentToMemoryText(message.content);
  const toolCalls = message.tool_calls?.map(call => ({
    name: call.function.name,
    arguments: call.function.arguments,
  }));
  if (!content.trim() && (!toolCalls || toolCalls.length === 0)) return null;
  return {
    role: message.role,
    ...(message.name ? { name: message.name } : {}),
    ...(content.trim() ? { content } : {}),
    ...(toolCalls?.length ? { tool_calls: toolCalls } : {}),
  };
}
