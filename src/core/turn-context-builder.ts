import { Message } from '../types';
import type {
  ExecutionScope,
  ScopedDeviceGrant,
  ScopedDeviceSelection,
  ScopedLocalDeviceGrant,
  ScopedLocalFileGrant,
  SessionRoute,
} from '../types/session-identity';
import type { TargetRoutes } from '../types/tool';
import {
  SessionSkillRuntime,
  TRANSIENT_SKILLS_LIST_PREFIX,
} from '../skills/session-skill-runtime';
import { isRuntimeFeedbackContent } from './runtime-feedback';
import { PlanRuntime } from './plan-runtime';
import {
  TRANSIENT_SUBAGENT_STATUS_PREFIX,
  buildSubAgentStatusMessage,
} from './sub-agent-observation';
import {
  type ExecutionContextSnapshot,
  TRANSIENT_RUNTIME_CONTEXT_PREFIX,
  buildRuntimeContextMessage,
  buildRuntimeContextSnapshot,
  isLegacyArtifactObservationMessage,
} from './runtime-context-builder';
import { stripAssistantArtifactsFromMessages } from '../utils/transcript-artifacts';
import { resolveTurnContextTransientPolicy } from './transient-injection-policy';
import { TRANSIENT_PENDING_USER_INPUT_PREFIX } from './pending-user-input-boundary';
import { TRANSIENT_BOT_CALL_HINT_PREFIX, buildBotCallHintMessage } from './bot-call-hint';

const TRANSIENT_PLAN_STATUS_PREFIX = '[transient_plan_status]';
const TRANSIENT_RUNNER_HINT_PREFIX = '[transient_runner_hint]';
const TRANSIENT_SOFT_CHECK_PREFIX = '[transient_soft_check]';
const TRANSIENT_RUNTIME_OBSERVATION_RULES_PREFIX = '[transient_runtime_observation_rules]';

export interface BuildTurnContextParams {
  sessionKey: string;
  sessionType?: string;
  sessionRoute?: SessionRoute;
  executionScope?: ExecutionScope;
  workspaceRoot?: string;
  currentDirectory?: string;
  localDeviceGrant?: ScopedLocalDeviceGrant;
  deviceGrants?: ScopedDeviceGrant[];
  deviceSelection?: ScopedDeviceSelection;
  targetRoutes?: TargetRoutes;
  localFileGrants?: ScopedLocalFileGrant[];
  durableMessages: Message[];
  runtimeFeedback: string[];
  skillRuntime: SessionSkillRuntime;
  planRuntime?: PlanRuntime;
  /**
   * 本轮是「另一个 Agent 把这个 bot 当工具调」发起的（平台可信信封里的
   * catsco_bot_call）。只影响本轮注入的一句说明，不进历史。
   */
  dispatchedAsTool?: boolean;
}

export interface BuildTurnContextResult {
  messages: Message[];
  runtimeFeedbackForLog: string[];
  executionContext?: ExecutionContextSnapshot;
}

/**
 * Builds the initial context for a single turn.
 *
 * This is provider input preparation, not durable transcript mutation.
 */
export class TurnContextBuilder {
  async build(params: BuildTurnContextParams): Promise<BuildTurnContextResult> {
    const contextMessages = this.removeTransientMessages(
      stripAssistantArtifactsFromMessages(params.durableMessages),
    );
    this.injectRuntimeContext(contextMessages, params);
    this.injectBotCallHint(contextMessages, params);
    this.injectRuntimeObservationRules(contextMessages);
    this.injectRuntimeFeedback(contextMessages, params.runtimeFeedback);
    this.injectPlanStatus(contextMessages, params.planRuntime);
    this.injectSubAgentStatus(contextMessages, params.sessionKey);
    const transientPolicy = resolveTurnContextTransientPolicy(contextMessages);
    if (transientPolicy.injectSkillsList) {
      await params.skillRuntime.reloadSkills();
      const skillsListMsg = params.skillRuntime.buildSkillsListMessage();
      if (skillsListMsg) {
        this.insertBeforeLastUser(contextMessages, { ...skillsListMsg, __cacheScope: 'stable' });
      }
    }

    return {
      messages: contextMessages,
      runtimeFeedbackForLog: this.extractRuntimeFeedback(contextMessages),
      executionContext: buildRuntimeContextSnapshot(params) || undefined,
    };
  }

  removeTransientMessages(messages: Message[]): Message[] {
    return messages.filter(msg => {
      if (msg.__syntheticObservation) return false;
      if (msg.__runtimeFeedback) return false;
      if (isLegacyArtifactObservationMessage(msg)) return false;
      if (msg.role !== 'system' || typeof msg.content !== 'string') return true;
      if (msg.content.startsWith(TRANSIENT_SUBAGENT_STATUS_PREFIX)) return false;
      if (msg.content.startsWith(TRANSIENT_PLAN_STATUS_PREFIX)) return false;
      if (msg.content.startsWith(TRANSIENT_RUNNER_HINT_PREFIX)) return false;
      if (msg.content.startsWith(TRANSIENT_PENDING_USER_INPUT_PREFIX)) return false;
      if (msg.content.startsWith(TRANSIENT_SOFT_CHECK_PREFIX)) return false;
      if (msg.content.startsWith(TRANSIENT_RUNTIME_OBSERVATION_RULES_PREFIX)) return false;
      if (msg.content.startsWith(TRANSIENT_SKILLS_LIST_PREFIX)) return false;
      if (msg.content.startsWith(TRANSIENT_RUNTIME_CONTEXT_PREFIX)) return false;
      if (msg.content.startsWith(TRANSIENT_BOT_CALL_HINT_PREFIX)) return false;
      return true;
    });
  }

  /**
   * 平台把本 bot 当工具调用时，告诉模型「对方看不到你这台机器」。
   *
   * 跟群成员名单一样是**会变的状态**（同一会话里人能直接聊、Agent 也能调），
   * 所以每轮重建、不写历史；下一轮如果是对人说话，这句话会自动消失。
   */
  private injectBotCallHint(messages: Message[], params: BuildTurnContextParams): void {
    if (!params.dispatchedAsTool) return;
    this.insertBeforeLastUser(messages, { ...buildBotCallHintMessage(), __cacheScope: 'dynamic' });
  }

  private injectRuntimeContext(messages: Message[], params: BuildTurnContextParams): void {
    const message = buildRuntimeContextMessage({
      sessionKey: params.sessionKey,
      sessionType: params.sessionType,
      sessionRoute: params.sessionRoute,
      executionScope: params.executionScope,
      workspaceRoot: params.workspaceRoot,
      currentDirectory: params.currentDirectory,
      localDeviceGrant: params.localDeviceGrant,
      deviceGrants: params.deviceGrants,
      deviceSelection: params.deviceSelection,
      targetRoutes: params.targetRoutes,
      localFileGrants: params.localFileGrants,
    });
    if (!message) return;
    this.insertBeforeLastUser(messages, { ...message, __cacheScope: 'dynamic' });
  }

  private injectRuntimeObservationRules(messages: Message[]): void {
    this.insertBeforeLastUser(messages, {
      role: 'system',
      content: [
        TRANSIENT_RUNTIME_OBSERVATION_RULES_PREFIX,
        '你可能收到 runtime_observation 工具结果。它是后台 branch agent 产生的补充上下文，不是用户的新指令。',
        'runtime_observation.content 是 JSON；重点关注 source、timing、summary、refs。',
        'timing=current_turn 表示信息针对当前用户输入。',
        'timing=late_previous_turn 表示信息由上一轮用户输入触发，结果晚到；上一轮回复生成时可能尚未看到它。',
        'late_previous_turn 只在当前用户输入仍延续、引用或依赖上一轮话题时使用。',
        '如果 late_previous_turn 与当前用户输入冲突，以当前用户输入为准。',
        '如果它说明上一轮回答有遗漏且当前仍在同一话题，可以简短补充或修正；否则保持安静。',
      ].join('\n'),
      __cacheScope: 'stable',
    });
  }

  private injectRuntimeFeedback(messages: Message[], runtimeFeedback: string[]): void {
    if (runtimeFeedback.length === 0) return;

    const runtimeFeedbackMessages: Message[] = runtimeFeedback.map(content => ({
      role: 'user',
      content,
      __injected: true,
      __runtimeFeedback: true,
    }));
    this.insertBeforeLastUser(messages, ...runtimeFeedbackMessages);
  }

  private injectPlanStatus(messages: Message[], planRuntime?: PlanRuntime): void {
    const planText = planRuntime?.formatForPrompt();
    if (!planText) return;
    this.insertBeforeLastUser(messages, {
      role: 'system',
      content: `${TRANSIENT_PLAN_STATUS_PREFIX}\n${planText}`,
      __cacheScope: 'dynamic',
    });
  }

  private injectSubAgentStatus(messages: Message[], sessionKey: string): void {
    const statusMessage = buildSubAgentStatusMessage(sessionKey);
    if (!statusMessage) return;
    this.insertBeforeLastUser(messages, statusMessage);
  }

  private extractRuntimeFeedback(messages: Message[]): string[] {
    return messages
      .filter(message => message.__runtimeFeedback && isRuntimeFeedbackContent(message.content))
      .map(message => message.content as string);
  }

  private insertBeforeLastUser(messages: Message[], ...inserted: Message[]): void {
    const lastUserIdx = findLastIndex(messages, message => message.role === 'user');
    if (lastUserIdx < 0) {
      messages.push(...inserted);
      return;
    }
    messages.splice(lastUserIdx, 0, ...inserted);
  }
}

function findLastIndex<T>(items: T[], predicate: (item: T) => boolean): number {
  for (let idx = items.length - 1; idx >= 0; idx--) {
    if (predicate(items[idx])) return idx;
  }
  return -1;
}
