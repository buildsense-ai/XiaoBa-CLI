import * as readline from 'readline';
import inquirer from 'inquirer';
import ora from 'ora';
import { Logger } from '../utils/logger';
import { CommandOptions } from '../types';
import { styles } from '../theme/colors';
import { AgentSession, SessionCallbacks } from '../core/agent-session';
import type { ToolExecutionConfirmationRequest, ToolExecutionConfirmationResult } from '../types/tool';
import { startRuntimeCommandSupport, stopRuntimeCommandSupport } from '../utils/runtime-command-support';
import { closeSharedEnvActivitySinksWithTimeout } from '../observability/session-activity';
import { RuntimeFactory } from '../runtime/runtime-factory';
import { resolveRuntimeProfileFromConfig } from '../runtime/runtime-profile-config';

export async function chatCommand(options: CommandOptions): Promise<void> {
  Logger.openLogFile('cli', undefined, true);
  await startRuntimeCommandSupport();

  const runtime = await RuntimeFactory.createSession({
    profile: resolveRuntimeProfileFromConfig({
      surface: 'cli',
      workingDirectory: process.cwd(),
    }).profile,
    sessionKey: 'cli',
    sessionType: 'cli',
    loadSkills: false,
  });
  const { session, services } = runtime;
  const { toolManager } = services;

  Logger.info(`已注册 ${toolManager.getToolCount()} 个基础工具 (message mode)`);
  Logger.info(`运行时可用工具数量将根据 skill toolPolicy 动态过滤`);
  if (runtime.profile.skills.enabled) {
    await RuntimeFactory.loadSkills(services.skillManager);
  }

  if (options.skill) {
    Logger.warning('--skill 启动绑定已停用；请在对话中让 agent 通过 skill 工具调用对应 skill。');
  }

  // 单条消息模式
  if (options.message) {
    await runSingleMessageWithShutdown(session, options.message);
    return;
  }

  // 交互式对话模式（默认）
  await interactiveChat(session);
}

/**
 * 创建支持流式输出的 ConversationRunner 回调
 * spinner 在首个文本片段到达时自动停止，文本直接写入 stdout
 */
function createStreamingCallbacks(spinner: ora.Ora): { callbacks: SessionCallbacks; didStream: () => boolean } {
  let streaming = false;
  let streamed = false;

  const callbacks: SessionCallbacks = {
    onText: (text: string) => {
      if (!streaming) {
        spinner.stop();
        process.stdout.write('\n');
        streaming = true;
        streamed = true;
      }
      process.stdout.write(text);
    },
    onToolStart: (name: string, toolUseId: string, input: any) => {
      // 如果上一轮有流式输出，先换行
      if (streaming) {
        process.stdout.write('\n');
        streaming = false;
      }
      spinner.stop();
      Logger.info(`执行工具: ${name}`);
      spinner.start();
      spinner.text = styles.text('执行工具...');
    },
    onToolEnd: () => {
      spinner.text = styles.text('思考中...');
    },
    onToolDisplay: (_name: string, content: string) => {
      spinner.stop();
      console.log(content);
      spinner.start();
    },
    confirmToolExecution: async (request) => confirmCliToolExecution(request, spinner),
  };

  return { callbacks, didStream: () => streamed };
}

async function confirmCliToolExecution(
  request: ToolExecutionConfirmationRequest,
  spinner: ora.Ora,
): Promise<ToolExecutionConfirmationResult> {
  spinner.stop();
  const riskLabel = request.risk === 'high' ? '高风险' : request.risk === 'medium' ? '需要确认' : '低风险';
  console.log('');
  Logger.warning(`${riskLabel}工具操作: ${request.toolName}`);
  Logger.info(request.reason);
  if (request.workingDirectory) {
    Logger.info(`当前目录: ${request.workingDirectory}`);
  }
  const argsPreview = JSON.stringify(request.args ?? {}, null, 2);
  if (argsPreview && argsPreview !== '{}') {
    Logger.info(`参数: ${argsPreview.length > 800 ? `${argsPreview.slice(0, 800)}...` : argsPreview}`);
  }

  if (!process.stdin.isTTY) {
    spinner.start();
    return { approved: false, reason: '当前环境无法显示确认提示，已取消该工具调用。' };
  }

  const { approved } = await inquirer.prompt([
    {
      type: 'confirm',
      name: 'approved',
      message: `允许执行 ${request.toolName} 吗？`,
      default: request.risk !== 'high',
    },
  ]);
  spinner.start();
  return approved
    ? { approved: true }
    : { approved: false, reason: `用户取消了 ${request.toolName}。` };
}

async function waitForActiveTurnsWithTimeout(
  activeTurns: Iterable<Promise<unknown>>,
  timeoutMs = 2000,
): Promise<void> {
  const pending = new Set<Promise<unknown>>(activeTurns);
  if (pending.size === 0) return;
  const deadline = Date.now() + timeoutMs;
  while (pending.size > 0 && Date.now() < deadline) {
    const remaining = Math.max(10, deadline - Date.now());
    let waitTimer: ReturnType<typeof setTimeout> | undefined;
    await Promise.race([
      Promise.allSettled(Array.from(pending)),
      new Promise<void>(resolve => {
        waitTimer = setTimeout(resolve, remaining);
        waitTimer.unref?.();
      }),
    ]);
    if (waitTimer) clearTimeout(waitTimer);
    break;
  }
}

export async function runSingleMessageWithShutdown(
  session: AgentSession,
  message: string,
  hooks?: {
    runMessage?: (session: AgentSession, message: string) => Promise<void>;
    exit?: (code: number) => void;
    stopSupport?: () => Promise<void>;
    closeActivitySinks?: () => Promise<void>;
    closeLogFile?: () => void;
  },
): Promise<void> {
  const runMessage = hooks?.runMessage ?? sendSingleMessage;
  const exitFn = hooks?.exit ?? ((code: number) => process.exit(code));
  const stopSupport = hooks?.stopSupport ?? stopRuntimeCommandSupport;
  const closeActivitySinks = hooks?.closeActivitySinks ?? (() => closeSharedEnvActivitySinksWithTimeout());
  const closeLogFile = hooks?.closeLogFile ?? (() => Logger.closeLogFile());

  let finalizePromise: Promise<void> | null = null;
  let signalExitCode: number | null = null;
  let activeTurn: Promise<void> | null = null;

  const cleanupListeners = () => {
    process.off('SIGINT', onSigInt);
    process.off('SIGTERM', onSigTerm);
  };

  const beginFinalize = (reason: 'normal' | 'signal', code?: number): Promise<void> => {
    if (reason === 'signal') {
      if (signalExitCode === null && typeof code === 'number') {
        signalExitCode = code;
      }
      session.requestInterrupt();
    }
    if (finalizePromise) return finalizePromise;

    const keepAliveTimer = reason === 'signal' ? setInterval(() => {}, 100) : undefined;
    finalizePromise = (async () => {
      try {
        if (reason === 'signal') {
          if (activeTurn) {
            await waitForActiveTurnsWithTimeout([activeTurn], 2000);
          }
          await session.cleanup().catch(() => undefined);
        }
        await stopSupport().catch(() => undefined);
      } finally {
        await closeActivitySinks().catch(() => undefined);
        closeLogFile();
        if (keepAliveTimer) clearInterval(keepAliveTimer);
        cleanupListeners();
        if (signalExitCode !== null) {
          exitFn(signalExitCode);
        }
      }
    })();
    return finalizePromise;
  };

  const onSigInt = () => { void beginFinalize('signal', 130); };
  const onSigTerm = () => { void beginFinalize('signal', 143); };
  process.prependListener('SIGINT', onSigInt);
  process.prependListener('SIGTERM', onSigTerm);

  try {
    activeTurn = runMessage(session, message);
    await activeTurn;
  } finally {
    await beginFinalize('normal');
  }
}

async function sendSingleMessage(
  session: AgentSession,
  message: string,
): Promise<void> {
  const spinner = ora({ text: styles.text('思考中...'), discardStdin: false }).start();

  const { callbacks, didStream } = createStreamingCallbacks(spinner);
  let result: Awaited<ReturnType<AgentSession['handleMessage']>>;
  try {
    result = await session.handleMessage(message, callbacks);
  } finally {
    spinner.stop();
  }

  if (didStream()) {
    process.stdout.write('\n\n');
  } else {
    // 没有流式输出（如错误信息），直接打印返回值
    console.log('\n' + result.text + '\n');
  }
}

async function interactiveChat(session: AgentSession): Promise<void> {
  // 保存原始的 process.exit 函数
  const originalExit = process.exit.bind(process);
  let exitPromise: Promise<void> | null = null;
  const activeTurns = new Set<Promise<unknown>>();
  let rl: readline.Interface | null = null;

  const trackActiveTurn = <T>(promise: Promise<T>): Promise<T> => {
    activeTurns.add(promise);
    return promise.finally(() => {
      activeTurns.delete(promise);
    });
  };

  /**
   * 统一的退出清理逻辑：
   * 1) 先同步登记唯一的 exitPromise 再关闭 readline，彻底防止 rl.on('close') 重入；
   * 2) 先中断并有界等待全部在飞回合收尾（确保保存进度并写出 turn_end），再执行会话销毁/收尾；
   * 3) 最后排空并关闭活动观测 Sink。
   */
  const runUnifiedExit = (
    code: number,
    options: { mode?: 'cleanup' | 'slash_exit' | 'summarize' } = {},
  ): Promise<void> => {
    if (exitPromise) return exitPromise;
    const mode = options.mode ?? 'cleanup';

    const keepAliveTimer = setInterval(() => {}, 100);
    exitPromise = (async () => {
      try {
        if (session.isBusy()) {
          session.requestInterrupt();
        }
        if (activeTurns.size > 0) {
          const deadline = Date.now() + 2000;
          while (activeTurns.size > 0 && Date.now() < deadline) {
            const remaining = Math.max(10, deadline - Date.now());
            let waitTimer: ReturnType<typeof setTimeout> | undefined;
            await Promise.race([
              Promise.allSettled(Array.from(activeTurns)),
              new Promise<void>(resolve => {
                waitTimer = setTimeout(resolve, remaining);
                waitTimer.unref?.();
              }),
            ]);
            if (waitTimer) clearTimeout(waitTimer);
          }
        }

        if (mode === 'slash_exit') {
          const result = await session.handleCommand('exit', []).catch(() => undefined);
          if (result?.reply) {
            console.log('\n' + styles.text(result.reply) + '\n');
          }
        } else if (mode === 'summarize') {
          await session.summarizeAndDestroy().catch(() => undefined);
          console.log('\n' + styles.text('再见！期待下次与你对话。') + '\n');
        } else {
          console.log('\n');
          await session.cleanup().catch(() => undefined);
          Logger.info('已保存对话历史');
          console.log(styles.text('再见！期待下次与你对话。\n'));
        }
        await stopRuntimeCommandSupport().catch(() => undefined);
      } finally {
        await closeSharedEnvActivitySinksWithTimeout().catch(() => undefined);
        Logger.closeLogFile();
        clearInterval(keepAliveTimer);
        originalExit(code);
      }
    })();

    // Register exitPromise BEFORE closing readline so synchronous 'close' events see it.
    rl?.close();
    return exitPromise;
  };

  // 覆盖 process.exit，确保在任何退出情况下都能保存记忆与排空活动队列
  (process.exit as any) = (code?: number) => {
    void runUnifiedExit(code ?? 0);
  };

  // 使用 prependListener 确保我们的处理器优先执行
  process.prependListener('SIGINT', () => { void runUnifiedExit(0); });
  process.prependListener('SIGTERM', () => { void runUnifiedExit(0); });

  console.log(
    styles.text('开始对话吧！输入消息后按回车发送。\n输入 ') +
    styles.highlight('/exit') + styles.text(' 退出对话，输入 ') +
    styles.highlight('/stop') + styles.text(' 暂停会话，输入 ') +
    styles.highlight('/clear') + styles.text(' 清空历史，输入 ') +
    styles.highlight('/clear --all') + styles.text(' 清空历史并删除文件，输入 ') +
    styles.highlight('/compact') + styles.text(' 手动压缩当前会话，输入 ') +
    styles.highlight('/skills') + styles.text(' 查看可用技能。\n输入 ') +
    styles.highlight('/history') + styles.text(' 查看历史信息。\n'),
  );

  // 创建 readline 接口
  rl = readline.createInterface({
    input: process.stdin,
    output: process.stdout,
    prompt: styles.highlight('> '),
  });

  // 处理每一行输入
  rl.on('line', async (message: string) => {
    if (exitPromise) return;
    if (!message.trim()) {
      rl?.prompt();
      return;
    }

    // 处理斜杠命令
    if (message.startsWith('/')) {
      const parts = message.slice(1).split(/\s+/);
      const command = parts[0];
      const args = parts.slice(1);
      const cmdName = command.toLowerCase();

      // /exit：先统一停收、中断等待在飞回合，再由统一退出流程执行 /exit 收尾
      if (cmdName === 'exit') {
        await runUnifiedExit(0, { mode: 'slash_exit' });
        return;
      }

      // 简单内置命令：不需要 spinner，但也纳入退出等待（如 /clear --abandon）
      if (['clear', 'skills', 'history'].includes(cmdName)) {
        const result = await trackActiveTurn(session.handleCommand(command, args));
        if (result.handled && result.reply) {
          console.log('\n' + result.reply);
        }
        if (!exitPromise) rl?.prompt();
        return;
      }

      // 可能涉及 AI 的命令（skill 等）
      const spinner = ora({ text: styles.text('思考中...'), color: 'yellow', discardStdin: false }).start();
      const { callbacks, didStream } = createStreamingCallbacks(spinner);

      const result = await trackActiveTurn(session.handleCommand(command, args, callbacks));
      spinner.stop();
      process.stdin.resume();
      if (process.stdin.isTTY) process.stdin.setRawMode(true);

      if (result.handled) {
        if (didStream()) {
          process.stdout.write('\n\n');
        } else if (result.reply) {
          console.log('\n' + result.reply);
        }
        if (!exitPromise) rl?.prompt();
        return;
      }

      // 未知斜杠命令回落到普通消息前复查退出状态，避免在退出流程启动后再开新回合。
      if (exitPromise) return;
    }

    // 处理退出命令（向后兼容）
    if (message.toLowerCase() === 'exit' || message.toLowerCase() === 'quit') {
      await runUnifiedExit(0, { mode: 'summarize' });
      return;
    }

    if (exitPromise) return;

    // 普通消息
    const spinner = ora({ text: styles.text('思考中...'), color: 'yellow', discardStdin: false }).start();
    const { callbacks, didStream } = createStreamingCallbacks(spinner);

    const result = await trackActiveTurn(session.handleMessage(message, callbacks));

    spinner.stop();
    process.stdin.resume();
    if (process.stdin.isTTY) process.stdin.setRawMode(true);
    if (didStream()) {
      process.stdout.write('\n\n');
    } else {
      console.log('\n' + result.text + '\n');
    }

    if (!exitPromise) {
      rl?.prompt();
    }
  });

  // 处理 Ctrl+C
  rl.on('SIGINT', () => {
    rl?.pause();
    void runUnifiedExit(0);
  });

  // 处理 readline 关闭
  rl.on('close', () => {
    if (!exitPromise) {
      void runUnifiedExit(0);
    }
  });

  // 显示第一个提示符
  rl.prompt();
}
