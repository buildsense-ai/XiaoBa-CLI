import { Logger } from '../utils/logger';
import { ConfigManager } from '../utils/config';
import { CatsCompanyBot } from '../catscompany';
import { CatsCompanyConfig } from '../catscompany/types';
import { startRuntimeCommandSupport, stopRuntimeCommandSupport } from '../utils/runtime-command-support';
import { closeSharedEnvActivitySinksWithTimeout } from '../observability/session-activity';
import { ChatConfig } from '../types';
import { resolveCatsCoRuntimeConfig } from '../catscompany/runtime-config';
import { CatsCoConnectorLock, acquireCatsCoConnectorLock, isProcessAlive } from '../catscompany/connector-lock';
import { PathResolver } from '../utils/path-resolver';
import { prepareBoundBotDefinition } from '../bot-definition/activation';
import { createCatsCoLocalConfigService, resolveCatsCoRuntimeMode, type CatsCoAuthSnapshot } from '../catscompany/local-config';
import {
  ensureCatsCoServiceWorker,
  resetCatsCoServiceWorkerForTests,
} from '../catscompany/service-worker-runtime';
import {
  acknowledgeCloudBotModelSelection,
  pullCloudBotModelSelection,
  redactCloudBotModelError,
  type CloudBotModelSelection,
} from '../bot-definition/cloud-client';
import { CloudBotModelRuntimeReloadController } from '../bot-definition/runtime-reload';
import { isTransientCloudError } from '../bot-definition/transient-error';
import { CloudBotModelAckRetry } from '../bot-definition/ack-retry';
import { createBotDefinitionSyncService } from '../bot-definition/service';
import { resolveRunnableCloudDefinition } from '../bot-definition/cloud-sync';
import { getPromptReconcileCoordinator } from '../bot-definition/prompt-sync';
import {
  CATSCO_RUNTIME_ACTIVATION_ACK_SCOPE,
  CATSCO_RUNTIME_MUTATION_GRANT_SCOPE,
  getUsableCatsCoRuntimeActivationAckCredential,
  provisionCatsCoRuntimeCredential,
} from '../catscompany/runtime-credential';
import {
  BotSkillActivationAckWorker,
  isBotSkillActivationAckWorkerEnabled,
  type BotSkillActivationAckWarningCode,
} from '../bot-skills/activation-ack-worker';
import {
  assertOperatorManagedSkillWorkspaceBinding,
  preserveOperatorManagedSkills,
} from '../bot-skills/preservation';
import { botSkillRefsEqual } from '../bot-skills/canonical';
import { startSkillTrashGarbageCollector, type SkillTrashGarbageCollectorHandle } from '../bot-skills/deleted-skill-trash';

const CONNECTOR_OWNER_POLL_MS = 2000;
const CLOUD_MODEL_POLL_MS = 5000;
const CLOUD_MODEL_HEALTHCHECK_MS = 30_000;
const CLOUD_MODEL_POLL_STALE_MS = 45_000;
const CLOUD_MODEL_PENDING_STALE_MS = 120_000;
const CLOUD_MODEL_HEALTH_WARNING_REPEAT_MS = 300_000;
// A switch that keeps being deferred used to be silent: the platform showed the
// new model as saved while the bot kept running the old one. Report the stall so
// the owner can see it, then cross the idle fence if it still has not landed.
// The fence protects a live turn, but a model that answers with errors keeps
// sessions busy, so waiting for idle can never converge in that state.
const CLOUD_MODEL_DEFERRED_STALL_MS = 5 * 60_000;
const CLOUD_MODEL_FORCE_APPLY_MS = 30 * 60_000;

export interface CatsCoCommandConfigResolution {
  config?: CatsCompanyConfig;
  missing: Array<'serverUrl' | 'apiKey' | 'bodyId'>;
}
export function resolveCatsCoCommandConfig(
  config: ChatConfig,
  env: NodeJS.ProcessEnv = process.env,
): CatsCoCommandConfigResolution {
  const resolved = resolveCatsCoRuntimeConfig({ runtimeRoot: PathResolver.getRuntimeDataRoot(), env, config });
  return {
    missing: resolved.missing,
    config: resolved.connector,
  };
}

/**
 * CLI 命令：catsco connect / catsco catscompany / xiaoba catscompany
 * 启动 CatsCompany WebSocket connector
 */
export async function catscompanyCommand(): Promise<void> {
  const runtimeRoot = PathResolver.getRuntimeDataRoot();
  const preserveSkills = preserveOperatorManagedSkills();
  const config = ConfigManager.getConfig();
  const resolvedRuntime = resolveCatsCoRuntimeConfig({ runtimeRoot, env: process.env, config });
  const deviceConnectorMode = Boolean(resolvedRuntime.connector?.connectorToken);
  let preparedBot: Awaited<ReturnType<typeof prepareBoundBotDefinition>> | undefined;
  if (!deviceConnectorMode) {
    preparedBot = await prepareBoundBotDefinition({
      runtimeRoot,
      acknowledgeCloudSelection: false,
      preserveSkills,
    });
    if (preserveSkills && preparedBot?.botId) {
      assertOperatorManagedSkillWorkspaceBinding(runtimeRoot, preparedBot.botId);
    }
    if (preparedBot?.cloudRevision !== undefined) {
      Logger.info(`CatsCo bot ${preparedBot.botId} 已准备云端模型配置 revision=${preparedBot.cloudRevision}。`);
    } else if (preparedBot?.initializedDefault) {
      Logger.info(`CatsCo bot ${preparedBot.botId} 已自动初始化默认模型 MiniMax M3。`);
    } else if (preparedBot?.materializedCatalogRuntime) {
      Logger.info(`CatsCo bot ${preparedBot.botId} 已在当前设备准备 ${preparedBot.definition.model.kind === 'catalog' ? preparedBot.definition.model.modelId : '模型'} 的运行材料。`);
    }
  } else {
    Logger.info('CatsCo device connector 模式：不创建、不选择本地 Bot，仅等待云端设备 RPC。');
  }
  Object.assign(process.env, resolvedRuntime.envOverlay);
  // A retained device credential may still exist in the runtime .env for
  // migration. It must never be available as a fallback while this process
  // is explicitly running a legacy/local Bot, otherwise CatsClient can pick
  // the Connector token after dotenv or another compatibility reader loads
  // the environment and silently use the wrong identity.
  if (resolveCatsCoRuntimeMode(
    resolvedRuntime.localConfig,
    resolvedRuntime.runtimeRole,
    resolvedRuntime.auth.uid,
  ) === 'local_bot') {
    delete process.env.CATSCO_CONNECTOR_TOKEN;
    delete process.env.CATSCO_CONNECTOR_TOKEN_EXPIRES_AT;
    delete process.env.CATSCOMPANY_CONNECTOR_TOKEN;
    delete process.env.CATSCOMPANY_CONNECTOR_TOKEN_EXPIRES_AT;
  }
  const resolved: CatsCoCommandConfigResolution = {
    missing: resolvedRuntime.missing,
    config: resolvedRuntime.connector,
  };
  const activationAckWorkerEnabled = isBotSkillActivationAckWorkerEnabled(process.env);

  let connectorConfig = resolved.config;
  if (!connectorConfig) {
    Logger.error(`CatsCo 配置缺失：${resolved.missing.join(', ') || 'unknown'}。`);
    Logger.error('请先在 Dashboard 登录 CatsCo 并选择/绑定机器人，或设置兼容环境变量。');
    process.exit(1);
  }

  const bodyId = connectorConfig.bodyId;
  if (!bodyId) {
    Logger.error('CatsCo connector missing bodyId; cannot start.');
    process.exit(1);
  }

  const configuredOwnerPid = Number(process.env.CATSCO_CONNECTOR_OWNER_PID);
  const ownerPid = Number.isInteger(configuredOwnerPid) && configuredOwnerPid > 0 && configuredOwnerPid !== process.pid
    ? configuredOwnerPid
    : undefined;
  const connectorLock = acquireCatsCoConnectorLock({
    runtimeRoot,
    bodyId,
    command: process.argv.join(' '),
    ownerPid,
  });
  if (!connectorLock.acquired) {
    Logger.error(
      `CatsCo connector 已由另一个进程运行，无法重复启动。bodyId=${bodyId}, pid=${connectorLock.existing.pid}`,
    );
    Logger.warning('已跳过第二条 CatsCo WebSocket 连接，避免同一设备重复连接互相挤下线。');
    process.exitCode = 2;
    return;
  }

  try {
    const hadGrantCredential = Boolean(String(connectorConfig.runtimeCredential || '').trim());
    const hadActivationAckCredential = Boolean(
      getUsableCatsCoRuntimeActivationAckCredential(connectorConfig),
    );
    const provisioned = await provisionCatsCoRuntimeCredential(connectorConfig, resolvedRuntime.auth, {
      ...(activationAckWorkerEnabled ? {
        scopes: [CATSCO_RUNTIME_MUTATION_GRANT_SCOPE, CATSCO_RUNTIME_ACTIVATION_ACK_SCOPE],
      } : {}),
    });
    if (
      activationAckWorkerEnabled
      && !hadActivationAckCredential
      && getUsableCatsCoRuntimeActivationAckCredential(provisioned)
    ) {
      Logger.info('CatsCo Runtime 已取得独立的 Skill activation ACK 凭证。');
    } else if (!hadGrantCredential && provisioned.runtimeCredential) {
      Logger.info('CatsCo Runtime 已取得受限 Skill mutation grant 凭证。');
    }
    connectorConfig = provisioned;
  } catch (error) {
    // Backward compatibility is intentional: an old/unavailable CatsCo server
    // must not take ordinary chat offline. Without the separate credential the
    // connection remains unable to request a Skill mutation grant.
    Logger.warning(`CatsCo Runtime 凭证暂不可用，继续以只读 Skill 权限连接: ${errorMessage(error)}`);
  }

  let bot = new CatsCompanyBot(connectorConfig);
  let lock: CatsCoConnectorLock | null = connectorLock;
  let ownerWatchTimer: NodeJS.Timeout | null = null;
  let cloudModelWatchTimer: NodeJS.Timeout | null = null;
  let cloudModelHealthTimer: NodeJS.Timeout | null = null;
  let cloudModelReloadPromise: Promise<void> | null = null;
  let skillActivationAckWorker: BotSkillActivationAckWorker | null = null;
  const skillTrashGc: SkillTrashGarbageCollectorHandle = startSkillTrashGarbageCollector({ runtimeRoot });
  let shuttingDown = false;
  let shutdownPromise: Promise<void> | null = null;

  // 优雅退出
  const shutdown = (): Promise<void> => {
    if (shutdownPromise) return shutdownPromise;
    shuttingDown = true;
    shutdownPromise = (async () => {
      if (ownerWatchTimer) {
        clearInterval(ownerWatchTimer);
        ownerWatchTimer = null;
      }
      if (cloudModelWatchTimer) {
        clearInterval(cloudModelWatchTimer);
        cloudModelWatchTimer = null;
      }
      if (cloudModelHealthTimer) {
        clearInterval(cloudModelHealthTimer);
        cloudModelHealthTimer = null;
      }
      skillTrashGc.stop();
      try {
        await cloudModelReloadPromise;
        await skillActivationAckWorker?.stop();
        await stopRuntimeCommandSupport();
        // 先停内嵌 worker：避免正在跑的 run 在上报时撞上已关闭的连接。
        resetCatsCoServiceWorkerForTests();
        await bot.destroy();
      } finally {
        await closeSharedEnvActivitySinksWithTimeout().catch(() => undefined);
        lock?.release();
        lock = null;
        process.exit(0);
      }
    })();
    return shutdownPromise;
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
  process.on('exit', () => {
    lock?.release();
    lock = null;
  });

  if (ownerPid) {
    ownerWatchTimer = setInterval(() => {
      if (isProcessAlive(ownerPid)) return;
      Logger.warning(`CatsCo Connector owner process 已退出，正在关闭孤儿 connector。ownerPid=${ownerPid}`);
      void shutdown();
    }, CONNECTOR_OWNER_POLL_MS);
  }

  try {
    await bot.start();
    await startRuntimeCommandSupport();
    // 内嵌 service worker：连上平台后就开始替「我的电脑」上的应用接单。
    // 用的是本进程已有的账号登录态（内存换短期券），用户不需要任何密钥或额外命令。
    try {
      ensureCatsCoServiceWorker({ runtimeRoot });
    } catch (error: any) {
      // 增量能力：起不来不影响 connector 主流程。
      Logger.warning(`CatsCo 内嵌 worker 启动失败，已跳过: ${error?.message ?? error}`);
    }
    if (deviceConnectorMode) {
      Logger.success('CatsCo 本机设备已连接，等待云端 Bot 的设备请求...');
      return;
    }
    const auth = createCatsCoLocalConfigService({ runtimeRoot }).getAuthState();
    const modelBotId = String(preparedBot?.botId || connectorConfig.botUid || '').trim();
    const ackRetry = new CloudBotModelAckRetry({
      isActive: () => !shuttingDown,
      send: (selection, applyError) => acknowledgeCloudBotModelSelection({ botId: modelBotId, auth }, selection, applyError),
      onError: (error, selection) => Logger.warning(
        `CatsCo 云端模型 revision=${selection.revision} 状态回报仍在重试: ${errorMessage(error)}`,
      ),
    });
    if (activationAckWorkerEnabled) {
      const activationAckCredential = getUsableCatsCoRuntimeActivationAckCredential(connectorConfig);
      const connectorBotId = String(connectorConfig.botUid || '').trim();
      const installationId = String(connectorConfig.installationId || connectorConfig.bodyId || '').trim();
      if (!activationAckCredential) {
        Logger.warning('Skill activation ACK worker 未启动：当前 Runtime 没有可用的专用 ACK 凭据；不会复用旧 grant-only 凭据，普通聊天继续可用。');
      } else if (!connectorBotId || (modelBotId && modelBotId !== connectorBotId)) {
        Logger.warning('Skill activation ACK worker 未启动：本地 BotDefinition 与连接 Bot 身份不一致；普通聊天继续可用。');
      } else {
        try {
          skillActivationAckWorker = new BotSkillActivationAckWorker({
            runtimeRoot,
            skillsRoot: PathResolver.getSkillsPath(),
            botId: connectorBotId,
            bodyId: connectorConfig.bodyId || '',
            installationId,
            activationAckCredential,
            httpBaseUrl: connectorConfig.httpBaseUrl || resolvedRuntime.auth.httpBaseUrl,
            onWarning: code => Logger.warning(skillActivationAckWarning(code)),
          });
          skillActivationAckWorker.start();
          Logger.info('Skill activation ACK worker 已按灰度开关启动；仅处理 E1 locally_applied journal。');
        } catch {
          skillActivationAckWorker = null;
          Logger.warning('Skill activation ACK worker 配置无效，已保持关闭；普通聊天继续可用。');
        }
      }
    }
    if (preparedBot?.cloudSelection && !preparedBot.cloudApplyRetryable) {
      const initialApplyError = preparedBot.cloudApplyError || '';
      try {
        await acknowledgeCloudBotModelSelection(
          { botId: modelBotId, auth },
          preparedBot.cloudSelection,
          initialApplyError,
        );
      } catch (error) {
        ackRetry.schedule(preparedBot.cloudSelection, initialApplyError);
        Logger.warning(`CatsCo 启动模型状态回报失败，将自动重试: ${errorMessage(error)}`);
      }
    } else if (preparedBot?.cloudSelection) {
      Logger.warning(
        `CatsCo BotDefinition revision=${preparedBot.cloudSelection.revision} preparation is temporarily unavailable; will retry automatically.`,
      );
    }
    let lastCloudPollWarningAt = 0;
    const reloadController = new CloudBotModelRuntimeReloadController({
      initialRevision: preparedBot?.cloudApplyRetryable
        ? preparedBot.appliedCloudRevision
        : preparedBot?.cloudSelection?.revision,
      initialPendingRevision: preparedBot?.cloudApplyRetryable ? preparedBot.cloudSelection?.revision : undefined,
      isActive: () => !shuttingDown,
      pullSelection: async () => {
        const selection = await pullCloudBotModelSelection({ botId: modelBotId, auth });
        if (shuttingDown) return undefined;
        ackRetry.observe(selection);
        await ackRetry.retry();
        return selection;
      },
      isIdle: () => !shuttingDown && bot.isIdleForRuntimeReload(),
      deferredStallMs: CLOUD_MODEL_DEFERRED_STALL_MS,
      forceApplyAfterMs: CLOUD_MODEL_FORCE_APPLY_MS,
      onDeferredStalled: (selection, info) => {
        const waited = Math.round(info.deferredMs / 1000);
        const message = info.idle
          ? `模型切换已等待 ${waited} 秒仍未完成（已重试 ${info.attempts} 次）`
          : `模型切换已等待 ${waited} 秒：运行时持续繁忙，无法安全重启（已重试 ${info.attempts} 次）`;
        Logger.warning(`CatsCo ${message}，revision=${selection.revision}`);
        // The platform records this as last_error for the revision without
        // marking it applied, so the switch stays pending and visible.
        void acknowledgeCloudBotModelSelection({ botId: modelBotId, auth }, selection, message)
          .catch(error => Logger.warning(`CatsCo 模型切换停滞状态回报失败: ${errorMessage(error)}`));
      },
      onForcedApply: (selection, info) => {
        Logger.warning(
          `CatsCo 模型 revision=${selection.revision} 已等待 ${Math.round(info.deferredMs / 1000)} 秒，`
            + '超过强制切换上限，将中断当前对话以应用新模型。',
        );
      },
      applySelection: async (selection, applyOptions) => applyCloudModelRuntimeSelection({
        runtimeRoot,
        // The connector cannot be absent here: startup exits before the watcher is created.
        connectorConfig: connectorConfig!,
        currentBot: () => bot,
        replaceBot: next => { bot = next; },
        botId: modelBotId,
        canApply: () => !shuttingDown,
        scheduleAckRetry: (selection, applyError) => {
          ackRetry.schedule(selection, applyError);
        },
        clearAckRetry: selection => {
          ackRetry.clear(selection);
        },
        selection,
        auth,
        ...(applyOptions?.force ? { force: true } : {}),
      }),
      onError: (error, selection) => {
        const now = Date.now();
        if (selection || now - lastCloudPollWarningAt >= 60_000) {
          lastCloudPollWarningAt = now;
          Logger.warning(
            selection
              ? `CatsCo 云端模型 revision=${selection.revision} 运行时切换失败: ${errorMessage(error)}`
              : `CatsCo 云端模型轮询失败，继续使用当前模型: ${errorMessage(error)}`,
          );
        }
      },
    });
    const triggerCloudModelPoll = (): boolean => {
      if (cloudModelReloadPromise || shuttingDown) return false;
      const run = reloadController.pollOnce();
      cloudModelReloadPromise = run;
      void run.finally(() => {
        if (cloudModelReloadPromise === run) cloudModelReloadPromise = null;
      });
      return true;
    };
    cloudModelWatchTimer = setInterval(triggerCloudModelPoll, CLOUD_MODEL_POLL_MS);

    let lastHealthWarningAt = 0;
    let lastHealthWarningKey = '';
    cloudModelHealthTimer = setInterval(() => {
      if (shuttingDown) return;
      const now = Date.now();
      const health = reloadController.getHealth(now);
      const pollStalled = health.pollAgeMs >= CLOUD_MODEL_POLL_STALE_MS;
      const pendingStale = health.pendingAgeMs !== undefined
        && health.pendingAgeMs >= CLOUD_MODEL_PENDING_STALE_MS;
      if (!pollStalled && !pendingStale) {
        lastHealthWarningKey = '';
        return;
      }

      const warningKey = [
        pollStalled ? 'poll' : '',
        pendingStale ? `pending:${health.pendingRevision}` : '',
        health.polling ? 'running' : 'idle',
      ].join(':');
      if (
        warningKey !== lastHealthWarningKey
        || now - lastHealthWarningAt >= CLOUD_MODEL_HEALTH_WARNING_REPEAT_MS
      ) {
        lastHealthWarningKey = warningKey;
        lastHealthWarningAt = now;
        if (health.polling) {
          Logger.warning(
            `CatsCo 模型同步健康检查发现轮询任务已持续 ${Math.round(health.pollAgeMs / 1000)} 秒；`
              + '不会并发启动第二次切换，当前模型继续可用。',
          );
        } else if (pendingStale) {
          Logger.warning(
            `CatsCo 模型 revision=${health.pendingRevision} 已等待应用 ${Math.round((health.pendingAgeMs ?? 0) / 1000)} 秒；`
              + '将在 Agent 空闲时继续重试，不会中断当前对话。',
          );
        } else {
          Logger.warning(
            `CatsCo 模型轮询已 ${Math.round(health.pollAgeMs / 1000)} 秒未完成；正在执行一次安全自愈轮询。`,
          );
        }
      }

      if (!health.polling) triggerCloudModelPoll();
    }, CLOUD_MODEL_HEALTHCHECK_MS);
  } catch (error) {
    if (ownerWatchTimer) {
      clearInterval(ownerWatchTimer);
      ownerWatchTimer = null;
    }
    skillTrashGc.stop();
    lock?.release();
    lock = null;
    throw error;
  }
}

interface ApplyCloudModelRuntimeSelectionOptions {
  runtimeRoot: string;
  env?: NodeJS.ProcessEnv;
  connectorConfig: CatsCompanyConfig;
  currentBot(): CatsCompanyBot;
  replaceBot(bot: CatsCompanyBot): void;
  botId: string;
  canApply(): boolean;
  scheduleAckRetry(selection: CloudBotModelSelection, applyError: string): void;
  clearAckRetry(selection: CloudBotModelSelection): void;
  selection: CloudBotModelSelection;
  auth: CatsCoAuthSnapshot;
  /**
   * Set when the reload controller decided the pending revision has waited long
   * enough to cross the idle fence. A model that answers with errors keeps
   * sessions busy, and a busy runtime blocks the switch that would replace it,
   * so waiting for idle can never converge in that state.
   */
  force?: boolean;
}

function runtimeReloadIdle(options: ApplyCloudModelRuntimeSelectionOptions, bot: CatsCompanyBot): boolean {
  return Boolean(options.force) || bot.isIdleForRuntimeReload();
}

function skillActivationAckWarning(code: BotSkillActivationAckWarningCode): string {
  switch (code) {
  case 'CREDENTIAL_REJECTED':
    return 'Skill activation ACK 凭据未被 CatsCo 接受，将退避重试；普通聊天不受影响。';
  case 'ACK_NOT_AVAILABLE':
    return 'CatsCo 尚未为当前 Bot 开放 Skill activation ACK，将退避重试；普通聊天不受影响。';
  case 'ACK_RETRYABLE':
    return 'Skill activation ACK 暂时无法送达，将退避重试；本地已应用能力保持不变。';
  case 'ACTIVATION_FACT_CONFLICT':
    return 'Skill activation ACK 与服务端 mutation 事实冲突，已停止快速重试并保留 journal。';
  case 'RUNTIME_IDENTITY_MISMATCH':
    return 'Skill activation journal 不属于当前 Runtime body，已拒绝上报并保留证据。';
  case 'MUTATION_ID_INVALID':
    return 'Skill activation journal 缺少有效 MutationID，已拒绝上报并保留证据。';
  case 'STATE_INVALID':
    return 'Skill activation journal、applied marker 或正式工作区验证失败，已拒绝上报并保留证据。';
  case 'ACK_RESPONSE_INVALID':
    return 'Skill activation ACK 响应与本地事实不一致，已拒绝确认并保留 journal。';
  }
}

/**
 * A model or prompt change must land even when one Skill package cannot be
 * represented locally. Without this, a single package the runtime cannot
 * re-verify blocks every retry of an unrelated model switch: the runtime
 * isolates that package (reported as degraded) and applies the rest. A pure
 * Skill change keeps the fail-closed path, so an operator still sees a broken
 * package instead of silently losing a Skill.
 */
export function degradeInvalidSkillsOnApply(modelOrPromptChanged: boolean): boolean {
  return Boolean(modelOrPromptChanged);
}

export async function applyCloudModelRuntimeSelection(
  options: ApplyCloudModelRuntimeSelectionOptions,
): Promise<'applied' | 'deferred'> {
  const botId = options.botId;
  if (!botId || !options.canApply()) return 'deferred';
  if (options.selection.definition) {
    return applyCloudBotDefinitionSelection(options);
  }
  const definitionService = createBotDefinitionSyncService({ runtimeRoot: options.runtimeRoot });
  definitionService.pullOrBootstrap(botId);
  const previousCloudDefinition = definitionService.readCloudModelOverride(botId);
  const previousCloudRuntime = definitionService.readCloudCatalogRuntime(botId);
  const restorePreviousModelFiles = () => {
    if (previousCloudDefinition) definitionService.acceptCloud(botId, previousCloudDefinition.model);
    else definitionService.clearCloudModelOverride(botId);
    if (previousCloudRuntime) definitionService.storeCloudCatalogRuntime(previousCloudRuntime);
  };

  let prepared: Awaited<ReturnType<typeof prepareBoundBotDefinition>>;
  try {
    prepared = await prepareBoundBotDefinition({
      runtimeRoot: options.runtimeRoot,
      botId,
      auth: options.auth,
      cloudSelection: options.selection,
      acknowledgeCloudSelection: false,
      prepareSkills: false,
    });
  } catch (error) {
    restorePreviousModelFiles();
    const message = redactCloudBotModelError(error, options.selection);
    await acknowledgeCloudModelApply(options, message);
    throw new Error(message);
  }
  if (!prepared || prepared.cloudRevision !== options.selection.revision || prepared.cloudApplyError) {
    const message = prepared?.cloudApplyError || '云端模型运行材料未能完成准备。';
    restorePreviousModelFiles();
    await acknowledgeCloudModelApply(options, message);
    throw new Error(message);
  }

  let latestSelection: CloudBotModelSelection | undefined;
  try {
    latestSelection = await pullCloudBotModelSelection({ botId, auth: options.auth });
  } catch (error) {
    restorePreviousModelFiles();
    Logger.warning(`CatsCo 模型切换复核失败，已延后本次切换: ${errorMessage(error)}`);
    return 'deferred';
  }
  if (!cloudSelectionsMatch(latestSelection, options.selection)) {
    restorePreviousModelFiles();
    return 'deferred';
  }

  if (options.selection.kind === 'local' && !previousCloudDefinition) {
    await acknowledgeCloudModelApply(options);
    return 'applied';
  }

  const previousBot = options.currentBot();
  if (!options.canApply() || !runtimeReloadIdle(options, previousBot)) {
    restorePreviousModelFiles();
    return 'deferred';
  }

  let nextBot: CatsCompanyBot | undefined;
  try {
    await previousBot.destroy();
    if (!options.canApply()) { restorePreviousModelFiles(); return 'deferred'; }
    nextBot = new CatsCompanyBot(options.connectorConfig);
    await nextBot.start();
    await nextBot.waitUntilReady();
    if (!options.canApply()) {
      await nextBot.destroy();
      restorePreviousModelFiles();
      return 'deferred';
    }
    options.replaceBot(nextBot);
  } catch (error) {
    if (nextBot) {
      await nextBot.destroy().catch(cleanupError => {
        Logger.warning(`CatsCo 未启动的新 connector 清理失败: ${errorMessage(cleanupError)}`);
      });
    }
    restorePreviousModelFiles();
    const safeMessage = redactCloudBotModelError(error, options.selection);
    await acknowledgeCloudModelApply(options, safeMessage);
    await recoverCloudModelFallbackConnector({
      canApply: options.canApply,
      createBot: () => new CatsCompanyBot(options.connectorConfig),
      replaceBot: options.replaceBot,
    });
    throw new Error(safeMessage);
  }

  await acknowledgeCloudModelApply(options);
  Logger.success(
    `CatsCo 已在线切换模型到 ${options.selection.modelId}`
      + `${options.selection.reasoningEffort ? ` (${options.selection.reasoningEffort})` : ''}`
      + `，revision=${options.selection.revision}。`,
  );
  return 'applied';
}

async function applyCloudBotDefinitionSelection(
  options: ApplyCloudModelRuntimeSelectionOptions,
): Promise<'applied' | 'deferred'> {
  const incoming = options.selection.definition!;
  const preserveSkills = preserveOperatorManagedSkills(options.env);
  const definitionService = createBotDefinitionSyncService({ runtimeRoot: options.runtimeRoot });
  const previousDefinition = definitionService.read(options.botId)
    ?? definitionService.pullOrBootstrap(options.botId)?.definition;
  const previousCatalogRuntime = definitionService.readCatalogRuntime(options.botId);
  const promptCoordinator = getPromptReconcileCoordinator({
    runtimeRoot: options.runtimeRoot,
    definitionService,
  });
  const previousPrompt = promptCoordinator.captureActiveSnapshot();
  const effectiveIncoming = resolveRunnableCloudDefinition(incoming, previousDefinition);
  const reuseAppliedSkills = Boolean(
    previousDefinition
    && effectiveIncoming
    && effectiveIncoming.skills !== undefined
    && botSkillRefsEqual(previousDefinition.skills, effectiveIncoming.skills)
  );
  const modelOrPromptChanged = Boolean(
    previousDefinition
    && effectiveIncoming
    && (
      JSON.stringify(previousDefinition.model) !== JSON.stringify(effectiveIncoming.model)
      || JSON.stringify(previousDefinition.prompt) !== JSON.stringify(effectiveIncoming.prompt)
    )
  );
  const preserveLocalOnlySkills = Boolean(
    previousDefinition
    && previousDefinition.skills !== undefined
    && effectiveIncoming?.skills
    && effectiveIncoming.skills.length === 0
    && botSkillRefsEqual(previousDefinition.skills, effectiveIncoming.skills)
  );
  const queuedModelChanged = !previousDefinition
    || !effectiveIncoming
    || JSON.stringify(previousDefinition.model) !== JSON.stringify(effectiveIncoming.model);

  if (queuedModelChanged && (!options.canApply() || !runtimeReloadIdle(options, options.currentBot()))) {
    return 'deferred';
  }

  try {
    const latestSelection = await pullCloudBotModelSelection({
      botId: options.botId,
      auth: options.auth,
    });
    if (!cloudSelectionsMatch(latestSelection, options.selection)) return 'deferred';
  } catch (error) {
    Logger.warning(`CatsCo BotDefinition revision check failed; applying it was deferred: ${errorMessage(error)}`);
    return 'deferred';
  }

  const restorePreviousRuntime = (preservePreparedSkills = false) => {
    if (previousDefinition) {
      const activeSkills = preservePreparedSkills
        ? definitionService.read(options.botId)?.skills
        : undefined;
      definitionService.acceptCanonical({
        ...previousDefinition,
        ...(preservePreparedSkills && activeSkills !== undefined ? { skills: activeSkills } : {}),
      });
    }
    if (previousCatalogRuntime) definitionService.storeCatalogRuntime(previousCatalogRuntime);
    promptCoordinator.restoreActiveSnapshot(previousPrompt);
  };

  let prepared: Awaited<ReturnType<typeof prepareBoundBotDefinition>>;
  let appliedSelection = options.selection;
  if (!options.canApply()) return 'deferred';
  try {
    if (effectiveIncoming) definitionService.acceptCanonical(effectiveIncoming);
    prepared = await prepareBoundBotDefinition({
      runtimeRoot: options.runtimeRoot,
      env: options.env,
      botId: options.botId,
      auth: options.auth,
      acknowledgeCloudSelection: false,
      preserveSkills,
      reuseAppliedSkills,
      degradeInvalidSkills: degradeInvalidSkillsOnApply(modelOrPromptChanged),
      preserveLocalOnlySkills,
      requireCloud: true,
    });
  } catch (error) {
    restorePreviousRuntime();
    if (!options.canApply() || isTransientCloudError(error)) return 'deferred';
    const message = redactCloudBotModelError(error, options.selection);
    await acknowledgeCloudModelApply(options, message);
    throw new Error(message);
  }

  if (!options.canApply()) {
    restorePreviousRuntime(true);
    return 'deferred';
  }

  if (
    !prepared
    || prepared.cloudRevision === undefined
    || prepared.cloudRevision < options.selection.revision
    || prepared.cloudApplyError
  ) {
    const message = prepared?.cloudApplyError || 'Cloud BotDefinition runtime preparation did not complete.';
    restorePreviousRuntime();
    if (prepared?.cloudApplyRetryable) {
      Logger.warning(
        `CatsCo BotDefinition revision=${options.selection.revision} preparation is temporarily unavailable; will retry automatically.`,
      );
      return 'deferred';
    }
    await acknowledgeCloudModelApply(options, message);
    throw new Error(message);
  }
  appliedSelection = {
    ...options.selection,
    revision: prepared.cloudRevision,
    definition: prepared.definition,
  };

  const appliedModelChanged = !previousDefinition
    || JSON.stringify(previousDefinition.model) !== JSON.stringify(prepared.definition.model);
  if (!appliedModelChanged) {
    await acknowledgeCloudModelApply(options, '', appliedSelection);
    Logger.success(`CatsCo applied BotDefinition revision=${appliedSelection.revision} without restarting the connector.`);
    return 'applied';
  }

  const previousBot = options.currentBot();
  if (!options.canApply() || !runtimeReloadIdle(options, previousBot)) {
    restorePreviousRuntime(true);
    return 'deferred';
  }
  let nextBot: CatsCompanyBot | undefined;
  try {
    await previousBot.destroy();
    if (!options.canApply()) { restorePreviousRuntime(true); return 'deferred'; }
    nextBot = new CatsCompanyBot(options.connectorConfig);
    await nextBot.start();
    await nextBot.waitUntilReady();
    if (!options.canApply()) {
      await nextBot.destroy();
      restorePreviousRuntime(true);
      return 'deferred';
    }
    options.replaceBot(nextBot);
  } catch (error) {
    if (nextBot) {
      await nextBot.destroy().catch(cleanupError => {
        Logger.warning(`Failed to clean up an unstarted CatsCo connector: ${errorMessage(cleanupError)}`);
      });
    }
    restorePreviousRuntime(true);
    const message = redactCloudBotModelError(error, options.selection);
    await acknowledgeCloudModelApply(options, message, appliedSelection);
    await recoverCloudModelFallbackConnector({
      canApply: options.canApply,
      createBot: () => new CatsCompanyBot(options.connectorConfig),
      replaceBot: options.replaceBot,
    });
    throw new Error(message);
  }

  await acknowledgeCloudModelApply(options, '', appliedSelection);
  const appliedModelId = prepared.definition.model.kind === 'custom'
    ? prepared.definition.model.model
    : prepared.definition.model.modelId;
  Logger.success(
    `CatsCo applied BotDefinition model ${appliedModelId}, revision=${appliedSelection.revision}.`,
  );
  return 'applied';
}

interface RecoverCloudModelFallbackConnectorOptions {
  canApply(): boolean;
  createBot(): CatsCompanyBot;
  replaceBot(bot: CatsCompanyBot): void;
  retryDelayMs?: number;
}

export async function recoverCloudModelFallbackConnector(
  options: RecoverCloudModelFallbackConnectorOptions,
): Promise<void> {
  let attempt = 0;
  while (options.canApply()) {
    attempt += 1;
    let fallbackBot: CatsCompanyBot | undefined;
    try {
      fallbackBot = options.createBot();
      await fallbackBot.start();
      options.replaceBot(fallbackBot);
      try {
        await fallbackBot.waitUntilReady();
      } catch (error) {
        Logger.error(`CatsCo 模型切换回滚后握手仍未恢复，connector 将继续自动重连: ${errorMessage(error)}`);
      }
      return;
    } catch (error) {
      if (fallbackBot) await fallbackBot.destroy().catch(() => undefined);
      Logger.error(`CatsCo 模型切换回滚后 connector 第 ${attempt} 次启动失败，将自动重试: ${errorMessage(error)}`);
      if (!options.canApply()) break;
      await delay(options.retryDelayMs ?? Math.min(30_000, attempt * 5_000));
    }
  }
  throw new Error('CatsCo connector fallback recovery was cancelled.');
}

function delay(ms: number): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, Math.max(0, ms)));
}

async function acknowledgeCloudModelApply(
  options: ApplyCloudModelRuntimeSelectionOptions,
  applyError = '',
  selection: CloudBotModelSelection = options.selection,
): Promise<void> {
  if (!options.canApply()) return;
  try {
    await acknowledgeCloudBotModelSelection({
      botId: options.botId,
      auth: options.auth,
    }, selection, applyError);
    if (options.canApply()) options.clearAckRetry(selection);
  } catch (error) {
    if (!options.canApply()) return;
    options.scheduleAckRetry(selection, applyError);
    Logger.warning(`CatsCo 云端模型应用状态回报失败: ${errorMessage(error)}`);
  }
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function cloudSelectionsMatch(
  current: CloudBotModelSelection | undefined,
  expected: CloudBotModelSelection,
): boolean {
  if (current?.definition || expected.definition) {
    return current?.revision === expected.revision
      && JSON.stringify(current?.definition) === JSON.stringify(expected.definition);
  }
  return current?.revision === expected.revision
    && (current.kind || 'catalog') === (expected.kind || 'catalog')
    && current.modelId === expected.modelId
    && (current.reasoningEffort || '') === (expected.reasoningEffort || '');
}
