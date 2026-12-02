import * as Lark from '@larksuiteoapi/node-sdk';
import * as fs from 'fs';
import * as path from 'path';
import { FeishuConfig, ParsedFeishuMessage } from './types';
import { MessageHandler } from './message-handler';
import { MessageSender } from './message-sender';
import { MessageSessionManager } from '../core/message-session-manager';
import { AgentServices, BUSY_MESSAGE, RuntimeFeedbackInput } from '../core/agent-session';
import { Logger } from '../utils/logger';
import { SubAgentManager } from '../core/sub-agent-manager';
import { shouldSuppressSubAgentObservationReply } from '../core/sub-agent-observation';
import { BridgeServer, GroupMessage } from '../bridge/bridge-server';
import { BridgeClient } from '../bridge/bridge-client';
import { ChimeInJudge } from '../bridge/chime-in-judge';
import { ChannelCallbacks } from '../types/tool';
import { AdapterRuntimeBundle, createAdapterRuntime } from '../runtime/adapter-runtime';
import { randomUUID } from 'crypto';
import {
  createExecutionScopeFromRoute,
  createFeishuBridgeSessionRoute,
  createFeishuSessionRoute,
  createSessionRoute,
  parseSessionKeyV2,
} from '../core/session-router';
import type { SessionRoute } from '../types/session-identity';

interface PendingAttachment {
  fileName: string;
  localPath: string;
  type: 'file' | 'image';
  receivedAt: number;
}

interface PendingAnswer {
  id: string;
  sessionKey: string;
  chatId: string;
  expectedSenderId: string;
  resolve: (text: string) => void;
  timeoutHandle: ReturnType<typeof setTimeout>;
}

interface QueuedMessage {
  userText: string;
  transcriptInputIds?: string[];
  chatId: string;
  senderId: string;
  sessionRoute: SessionRoute;
  source?: 'user' | 'subagent_feedback';
  runtimeFeedback?: RuntimeFeedbackInput[];
}

const PENDING_ANSWER_TIMEOUT_MS = 120_000;

export function createFeishuRuntime(sessionTTL?: number): AdapterRuntimeBundle {
  return createAdapterRuntime({
    surface: 'feishu',
    sessionTTL,
    promptSnapshotMode: 'fixed',
  });
}

/** 从 Group/*.md 解析同事档案 */
interface TeammateInfo { name: string; role: string; expertise: string }

function loadTeammateProfiles(): TeammateInfo[] {
  const groupDir = path.join(process.cwd(), 'Group');
  if (!fs.existsSync(groupDir)) return [];
  const teammates: TeammateInfo[] = [];
  for (const file of fs.readdirSync(groupDir).filter(f => f.endsWith('.md'))) {
    const content = fs.readFileSync(path.join(groupDir, file), 'utf-8');
    // 匹配表格行: | 名字 | open_id | 角色 | 擅长 |
    for (const match of content.matchAll(/^\|\s*(.+?)\s*\|\s*ou_\S+\s*\|\s*(.+?)\s*\|\s*(.+?)\s*\|$/gm)) {
      teammates.push({ name: match[1].trim(), role: match[2].trim(), expertise: match[3].trim() });
    }
  }
  return teammates;
}

function buildTeammateContext(teammates: TeammateInfo[]): string | null {
  if (teammates.length === 0) return null;
  const lines = teammates.map(t => `- ${t.name}（${t.role}）：擅长${t.expertise}`);
  return `[群聊同事档案]\n${lines.join('\n')}`;
}

/**
 * FeishuBot 主类
 * 初始化 SDK，注册事件，编排消息处理流程
 */
export class FeishuBot {
  private client: Lark.Client;
  private wsClient: Lark.WSClient;
  private handler: MessageHandler;
  private sender: MessageSender;
  private sessionManager: MessageSessionManager;
  private agentServices: AgentServices;
  private runtime: AdapterRuntimeBundle;
  private bridgeServer: BridgeServer | null = null;
  private bridgeClient: BridgeClient | null = null;
  private bridgeConfig: FeishuConfig['bridge'] | undefined;
  private chimeInJudge: ChimeInJudge | null = null;
  /** 已知的群聊 chat_id（从 Group/*.md 读取），用于校验广播来源 */
  private knownChatIds = new Set<string>();
  /** 已处理的消息 ID，用于去重 */
  private processedMsgIds = new Set<string>();
  /** key = pendingAnswerId */
  private pendingAnswers = new Map<string, PendingAnswer>();
  /** key = sessionKey, value = pendingAnswerId */
  private pendingAnswerBySession = new Map<string, string>();
  /** 等待用户后续指令的附件队列，key 为 sessionKey */
  private pendingAttachments = new Map<string, PendingAttachment[]>();
  /** 主会话忙时的消息队列，key = sessionKey */
  private messageQueue = new Map<string, QueuedMessage[]>();
  /** 停机准入屏障与在飞任务追踪 */
  private shuttingDown = false;
  private activeTasks?: Set<Promise<void>>;

  constructor(config: FeishuConfig) {
    const baseConfig = {
      appId: config.appId,
      appSecret: config.appSecret,
    };

    this.client = new Lark.Client(baseConfig);
    this.wsClient = new Lark.WSClient({
      ...baseConfig,
      loggerLevel: Lark.LoggerLevel.info,
    });

    this.handler = new MessageHandler();
    if (config.botOpenId) {
      this.handler.setBotOpenId(config.botOpenId);
      Logger.info(`飞书 @匹配已启用 open_id 精确模式: ${config.botOpenId}`);
    } else {
      const aliases = (config.botAliases && config.botAliases.length > 0)
        ? config.botAliases
        : ['CatsCo', 'catsco', '小八', 'xiaoba'];
      this.handler.setMentionAliases(aliases);
      Logger.warning(`未配置 FEISHU_BOT_OPEN_ID，群聊 @ 将使用别名匹配: ${aliases.join(', ')}`);
    }
    this.sender = new MessageSender(this.client);

    const runtime = createFeishuRuntime(config.sessionTTL);
    this.runtime = runtime;
    this.agentServices = runtime.services;
    const { toolManager } = this.agentServices;

    // 加载同事档案 + 已知 chat_id（供 bridge 和 session 使用）
    const teammates = loadTeammateProfiles();
    this.loadKnownChatIds();

    // 初始化 Bot Bridge（群聊广播模式）
    if (config.bridge) {
      this.bridgeConfig = config.bridge;
      this.bridgeClient = new BridgeClient(config.bridge.peers);
      this.chimeInJudge = new ChimeInJudge({
        botName: config.bridge.name,
        botExpertise: process.env.BOT_EXPERTISE || '论文阅读、代码编写、任务执行',
        teammates: teammates
          .filter(t => t.name !== config.bridge!.name)
          .map(t => ({ name: t.name, expertise: t.expertise })),
      });
      Logger.info(`Bot Bridge 已配置: peers=${this.bridgeClient.getPeerNames().join(', ')}`);
    }

    Logger.info(`已注册 ${toolManager.getToolCount()} 个基础工具 (message mode)`);
    Logger.info(`运行时可用工具数量将根据 skill toolPolicy 动态过滤`);

    this.sessionManager = new MessageSessionManager(
      this.agentServices,
      'feishu',
      runtime.sessionManagerOptions,
    );

    // H1: 注入同事档案到 session
    const teammateCtx = buildTeammateContext(teammates);
    if (teammateCtx) {
      this.sessionManager.setContextInjector(session => session.injectContext(teammateCtx));
      Logger.info(`已加载同事档案: ${teammates.map(t => t.name).join(', ')}`);
    }
  }

  /**
   * 启动 WebSocket 长连接，开始监听消息
   */
  async start(): Promise<void> {
    Logger.openLogFile('feishu');
    Logger.info('正在启动飞书机器人...');

    // 加载 skills
    await this.runtime.loadSkills();

    // 启动 Bridge Server（群聊广播模式）
    if (this.bridgeConfig) {
      this.bridgeServer = new BridgeServer(this.bridgeConfig.port);
      this.bridgeServer.onGroupMessage(async (msg) => {
        await this.trackTask(() => this.onGroupBroadcast(msg));
      });
      await this.bridgeServer.start();
    }

    this.wsClient.start({
      eventDispatcher: new Lark.EventDispatcher({}).register({
        'im.message.receive_v1': async (data: any) => {
          await this.trackTask(() => this.onMessage(data));
        },
      }),
    });

    Logger.success('飞书机器人已启动，等待消息...');
  }

  // ─── 构建 ChannelCallbacks ──────────────────────

  /**
   * 为指定 chatId 构建平台通道回调对象。
   * 传入 handleMessage 的 options.channel，工具从 context 中读取。
   */
  private buildChannel(
    chatId: string,
    opts?: {
      sessionKey?: string;
      senderId?: string;
      isGroup?: boolean;
      /** 可选的 reply 拦截器（如 bridge 场景需要收集回复文本） */
      replyInterceptor?: (text: string) => void;
    },
  ): ChannelCallbacks {
    const channel: ChannelCallbacks = {
      chatId,
      reply: async (targetChatId: string, text: string) => {
        opts?.replyInterceptor?.(text);
        await this.sender.reply(targetChatId, text);
        // 广播给所有 bridge peer（仅群聊）
        const parsedRoute = opts?.sessionKey ? parseSessionKeyV2(opts.sessionKey) : undefined;
        const inferredGroup = parsedRoute
          ? parsedRoute.topicType === 'group'
          : (!opts?.sessionKey || opts.sessionKey.startsWith('group:'));
        const isGroupChat = opts?.isGroup ?? inferredGroup;
        if (isGroupChat && this.bridgeClient && this.bridgeConfig) {
          this.bridgeClient.broadcast({
            from: this.bridgeConfig.name,
            chat_id: targetChatId,
            content: text,
          });
        }
      },
      sendFile: async (targetChatId: string, filePath: string, fileName: string) => {
        await this.sender.sendFile(targetChatId, filePath, fileName);
      },
    };

    return channel;
  }

  // ─── 消息处理 ─────────────────────────────────────────

  /**
   * 处理收到的消息事件
   */
  private async onMessage(data: any): Promise<void> {
    if (this.shuttingDown) return;
    const msg = this.handler.parse(data);
    if (!msg) return;

    // 消息去重：跳过已处理的 messageId
    if (this.processedMsgIds.has(msg.messageId)) return;
    this.processedMsgIds.add(msg.messageId);

    // 防止 Set 无限增长，超过 1000 条时清理旧记录
    if (this.processedMsgIds.size > 1000) {
      const ids = Array.from(this.processedMsgIds);
      this.processedMsgIds = new Set(ids.slice(-500));
    }


    const route = createFeishuSessionRoute(msg);
    const key = route.sessionKey;
    const isGroup = msg.chatType === 'group';

    // ── 拦截：如果当前 session 正在等待回答，按 sender 精确匹配 ──
    const pendingId = this.pendingAnswerBySession.get(key);
    if (pendingId) {
      const pending = this.pendingAnswers.get(pendingId);
      if (!pending) {
        this.pendingAnswerBySession.delete(key);
      } else if (msg.senderId === pending.expectedSenderId) {
        this.recordMessageReceipt(this.sessionManager.getOrCreate(route), msg, data, 'feishu.ask_question.answer');
        this.clearPendingAnswerById(pending.id);
        Logger.info(`[${key}] 收到用户对提问的回复: ${msg.text.slice(0, 50)}...`);
        pending.resolve(msg.text);
        return;
      } else {
        Logger.info(`[${key}] 忽略非提问发起人的回复: ${msg.senderId}`);
        return;
      }
    }

    // 获取或创建会话（传入 chatId 用于过期时主动唤醒）
    const session = this.sessionManager.getOrCreate(route);

    // 注册持久化平台回调到 SubAgentManager
    // 子智能体完成后通过 injectMessage 通知主 Agent
    const subAgentManager = SubAgentManager.getInstance();
    subAgentManager.registerPlatformCallbacks(key, {
      injectMessage: async (text: string) => {
        await this.trackTask(() => this.handleSubAgentFeedback(key, msg.chatId, msg.senderId, text, route));
      },
    });

    // 处理斜杠命令
    if (msg.text.startsWith('/')) {
      const parts = msg.text.slice(1).split(/\s+/);
      const command = parts[0];
      const args = parts.slice(1);

      const result = await session.handleCommand(command, args);
      if (result.handled && result.reply) {
        await this.sender.reply(msg.chatId, result.reply);
        Logger.info(`[feishu_command_reply] 已发送: ${result.reply.slice(0, 80)}...`);
      }
      if (result.handled && command.toLowerCase() === 'clear') {
        this.pendingAttachments.delete(key);
      }
      if (result.handled) return;
    }

    const transcriptInputIds = [this.recordMessageReceipt(session, msg, data, 'feishu')];

    Logger.info(`[${key}] 收到消息: ${msg.text.slice(0, 50)}...`);

    let userText = msg.text;
    const runtimeFeedback: RuntimeFeedbackInput[] = [];
    // 合并转发消息：拉取子消息内容拼接为文本
    if (msg.mergeForwardIds && msg.mergeForwardIds.length > 0) {
      Logger.info(`[${key}] 合并转发消息，拉取 ${msg.mergeForwardIds.length} 条子消息...`);
      const mergedText = await this.sender.fetchMergeForwardTexts(msg.mergeForwardIds);
      userText = `[以下是用户转发的合并消息，共${msg.mergeForwardIds.length}条]\n${mergedText}`;
      Logger.info(`[${key}] 合并转发内容已拼接（${mergedText.length}字符）`);
    } else if (msg.file) {
      // 文件/图片消息：交给 Agent 自主判断下一步，不在平台层强制回复
      const localPath = await this.sender.downloadFile(
        msg.messageId,
        msg.file.fileKey,
        msg.file.fileName,
      );
      if (!localPath) {
        runtimeFeedback.push({
          source: 'feishu.file_download',
          message: `文件下载失败: ${msg.file.fileName}`,
          actionHint: '请告知用户该附件没有成功读取，并让用户重试上传或改用文字说明。',
        });
        userText = `[用户上传了文件：${msg.file.fileName}，但平台未能下载该附件]`;
      } else {
        this.enqueuePendingAttachment(key, {
          fileName: msg.file.fileName,
          localPath,
          type: msg.file.type,
          receivedAt: Date.now(),
        });
        const queuedAttachments = this.consumePendingAttachments(key);
        userText = this.buildAttachmentOnlyPrompt(queuedAttachments);
        Logger.info(`[${key}] 附件消息已交给 Agent 自主判断（attachments=${queuedAttachments.length})`);
      }
    } else {
      // 普通文本消息：若有待处理附件，拼接上下文后一并交给 Agent
      const queuedAttachments = this.consumePendingAttachments(key);
      if (queuedAttachments.length > 0) {
        userText = `${msg.text}\n${this.formatAttachmentContext(queuedAttachments)}`;
        Logger.info(`[${key}] 追加 ${queuedAttachments.length} 个待处理附件到用户指令`);
      }
    }

    // 异步附件/合并转发拉取完成后，进入会话前再次核验停机屏障。
    if (this.shuttingDown) return;

    // 并发保护：忙时消息静默入队，空闲后自动处理
    if (session.isBusy()) {
      if (this.isInterruptMessage(userText)) {
        session.requestInterrupt({ keepMemory: true });
        Logger.warning(`[${key}] 检测到用户中断请求，已请求中止当前回合`);
      }
      const queue = this.messageQueue.get(key) ?? [];
      queue.push({ userText, transcriptInputIds, chatId: msg.chatId, senderId: msg.senderId, sessionRoute: route, source: 'user', runtimeFeedback });
      this.messageQueue.set(key, queue);
      Logger.info(`[${key}] 主会话忙，消息已入队 (队列长度: ${queue.length})`);
      return;
    }

    // 构建平台通道回调，通过 context 传递给工具（替代 bind/unbind）
    const channel = this.buildChannel(msg.chatId, {
      sessionKey: key,
      senderId: msg.senderId,
      isGroup,
    });

    try {
      const result = await session.handleMessage(userText, {
        transcriptInputIds,
        channel,
        sessionRoute: route,
        executionScope: createExecutionScopeFromRoute(route),
        runtimeFeedback,
      });
      if (result.text === BUSY_MESSAGE || result.taskOutcome === 'failed') {
        await this.sender.reply(msg.chatId, result.text);
      }
    } finally {
      this.clearPendingAnswerBySession(key);
    }

    // 处理忙时排队的消息
    await this.drainMessageQueue(key);
  }

  private recordMessageReceipt(
    session: ReturnType<MessageSessionManager['getOrCreate']>,
    msg: ParsedFeishuMessage,
    data: any,
    source: string,
  ): string {
    let text = msg.text;
    try {
      const content = JSON.parse(data?.message?.content || '{}');
      if (typeof content.text === 'string') text = content.text;
    } catch {
      // Parsed messages remain usable when the original event has no JSON text.
    }
    return session.recordInputReceipt(text, {
      source,
      messageId: msg.messageId,
      senderId: msg.senderId,
      attachments: msg.file
        ? [{ name: msg.file.fileName, type: msg.file.type, reference: msg.file.fileKey }]
        : msg.mergeForwardIds?.map(id => ({ name: id, type: 'message', reference: id })),
    });
  }

  /**
   * 处理子智能体反馈注入：触发主 agent 新一轮推理。
   * 等待主会话空闲后再注入，避免并发冲突。
   */
  private async handleSubAgentFeedback(
    sessionKey: string,
    chatId: string,
    senderId: string,
    text: string,
    sessionRoute?: SessionRoute,
  ): Promise<void> {
    if (this.shuttingDown) return;
    const session = this.sessionManager.getOrCreate(sessionKey);
    const route = sessionRoute ?? this.createRouteFromSessionKey(sessionKey, senderId);

    if (session.isBusy()) {
      this.enqueueSubAgentFeedback(sessionKey, chatId, senderId, text, route);
      Logger.info(`[${sessionKey}] 主会话忙，子智能体反馈已入队`);
      return;
    }

    const channel = this.buildChannel(chatId, {
      sessionKey,
      senderId,
    });

    try {
      const result = await session.handleRuntimeObservation(text, {
        channel,
        sessionRoute: route,
        executionScope: createExecutionScopeFromRoute(route),
        source: 'subagent_result',
        suppressFinalResponse: shouldSuppressSubAgentObservationReply(text),
      });
      if (result.text === BUSY_MESSAGE) {
        this.enqueueSubAgentFeedback(sessionKey, chatId, senderId, text, route);
        Logger.info(`[${sessionKey}] 主会话竞态忙碌，子智能体反馈已入队`);
        return;
      }
      if (result.taskOutcome === 'failed') {
        await this.sender.reply(chatId, result.text);
      }
      await this.drainMessageQueue(sessionKey);
    } finally {
      this.clearPendingAnswerBySession(sessionKey);
    }
  }

  private enqueueSubAgentFeedback(
    sessionKey: string,
    chatId: string,
    senderId: string,
    text: string,
    sessionRoute?: SessionRoute,
  ): void {
    const route = sessionRoute ?? this.createRouteFromSessionKey(sessionKey, senderId);
    const queue = this.messageQueue.get(sessionKey) ?? [];
    queue.push({
      userText: text,
      chatId,
      senderId,
      sessionRoute: route,
      source: 'subagent_feedback',
    });
    this.messageQueue.set(sessionKey, queue);
  }

  /**
   * 排空消息队列：将忙时积压的消息合并为一条，一次性处理
   */
  private async drainMessageQueue(sessionKey: string): Promise<void> {
    if (this.shuttingDown) return;
    const queue = this.messageQueue.get(sessionKey);
    if (!queue || queue.length === 0) return;

    const msg = queue.shift()!;
    if (queue.length === 0) {
      this.messageQueue.delete(sessionKey);
    }

    const session = this.sessionManager.getOrCreate(sessionKey);
    const channel = this.buildChannel(msg.chatId, {
      sessionKey,
      senderId: msg.senderId,
      isGroup: msg.sessionRoute.topicType === 'group',
    });
    const executionScope = createExecutionScopeFromRoute(msg.sessionRoute);

    try {
      const result = msg.source === 'subagent_feedback'
        ? await session.handleRuntimeObservation(msg.userText, {
          channel,
          sessionRoute: msg.sessionRoute,
          executionScope,
          source: 'subagent_result',
          suppressFinalResponse: shouldSuppressSubAgentObservationReply(msg.userText),
        })
        : await session.handleMessage(msg.userText, {
          transcriptInputIds: msg.transcriptInputIds,
          channel,
          sessionRoute: msg.sessionRoute,
          executionScope,
          runtimeFeedback: msg.runtimeFeedback,
        });
      if (result.taskOutcome === 'failed') {
        await this.sender.reply(msg.chatId, result.text);
      }
    } finally {
      this.clearPendingAnswerBySession(sessionKey);
    }

    // 处理期间可能又有新消息入队，递归排空
    await this.drainMessageQueue(sessionKey);
  }

  private createRouteFromSessionKey(sessionKey: string, senderId: string): SessionRoute {
    const parsed = parseSessionKeyV2(sessionKey);
    const legacyGroupId = sessionKey.startsWith('group:') ? sessionKey.slice('group:'.length) : '';
    const legacyUserId = sessionKey.startsWith('user:') ? sessionKey.slice('user:'.length) : '';
    return createSessionRoute({
      source: parsed?.source || 'feishu',
      topicId: parsed?.topicId || legacyGroupId || legacyUserId || senderId || 'unknown_chat',
      topicType: parsed?.topicType || (legacyGroupId ? 'group' : legacyUserId ? 'p2p' : 'unknown'),
      actorUserId: senderId || legacyUserId || 'unknown_actor',
      agentId: parsed?.agentId,
      identityTrust: 'legacy_context',
      identitySource: 'feishu.runtime',
      legacySessionKey: parsed ? undefined : sessionKey,
    });
  }

  /** 从 Group/*.md 读取已知 chat_id */
  private loadKnownChatIds(): void {
    const groupDir = path.join(process.cwd(), 'Group');
    if (!fs.existsSync(groupDir)) return;
    for (const file of fs.readdirSync(groupDir).filter(f => f.endsWith('.md'))) {
      const content = fs.readFileSync(path.join(groupDir, file), 'utf-8');
      const match = content.match(/chat_id:\s*(oc_\w+)/);
      if (match) this.knownChatIds.add(match[1]);
    }
    if (this.knownChatIds.size > 0) {
      Logger.info(`[Bridge] 已加载 ${this.knownChatIds.size} 个已知 chat_id`);
    }
  }

  /**
   * 处理来自其他 bot 的群聊广播消息
   * P0 优化：被@直接触发推理；未被@时用轻量 LLM 判断"该不该插嘴"
   */
  private trackTask(task: () => Promise<void>): Promise<void> {
    if (this.shuttingDown) return Promise.resolve();
    const tasks = (this.activeTasks ??= new Set());
    const p = task().finally(() => {
      tasks.delete(p);
    });
    tasks.add(p);
    return p;
  }

  private async onGroupBroadcast(msg: GroupMessage): Promise<void> {
    if (this.shuttingDown) return;
    if (this.bridgeConfig && msg.from === this.bridgeConfig.name) return;

    // C3: 校验 chat_id 是否属于已知群聊
    if (this.knownChatIds.size > 0 && !this.knownChatIds.has(msg.chat_id)) {
      Logger.warning(`[Bridge] 忽略未知 chat_id 的广播: ${msg.chat_id}, from=${msg.from}`);
      return;
    }

    const route = createFeishuBridgeSessionRoute({
      chatId: msg.chat_id,
      from: msg.from,
    });
    const sessionKey = route.sessionKey;
    const session = this.sessionManager.getOrCreate(route);
    const text = `${msg.from}: ${msg.content}`;

    // 记录到 chime-in judge 的上下文（无论是否触发推理）
    this.chimeInJudge?.recordMessage(text);

    // 被@了 → 直接触发推理
    const mentionsMe = this.bridgeConfig && msg.content.includes(this.bridgeConfig.name);

    // 没被@ → 用轻量 LLM 判断该不该主动插嘴
    if (!mentionsMe) {
      session.injectContext(text);

      if (this.chimeInJudge) {
        const shouldChimeIn = await this.chimeInJudge.shouldChimeIn(text);
        if (!shouldChimeIn) {
          Logger.info(`[Bridge] 广播上下文已注入(不插嘴): session=${sessionKey}, from=${msg.from}`);
          return;
        }
        // 判断为"该插嘴"：加随机延迟（1-3秒），降低两个 bot 同时说话的概率
        const beforeDelay = Date.now();
        const delay = 1000 + Math.random() * 2000;
        Logger.info(`[Bridge] 判断应插嘴，延迟 ${Math.round(delay)}ms: session=${sessionKey}`);
        await new Promise(resolve => setTimeout(resolve, delay));
        // 延迟后检查：如果期间有新广播消息（别的 bot 已经回复了），放弃插嘴
        if (this.chimeInJudge.hasNewMessageSince(beforeDelay)) {
          Logger.info(`[Bridge] 延迟期间已有其他 bot 回复，放弃插嘴: session=${sessionKey}`);
          return;
        }
      } else {
        Logger.info(`[Bridge] 广播上下文已注入: session=${sessionKey}, from=${msg.from}`);
        return;
      }
    } else {
      Logger.info(`[Bridge] 广播中被@，触发推理: session=${sessionKey}, from=${msg.from}`);
    }

    // H3: 插嘴时注入语感提示，让回复更简短自然
    let messageText: string;
    if (mentionsMe) {
      messageText = text;
    } else {
      const recent = this.chimeInJudge?.getRecentMessages() ?? [];
      const contextHint = recent.length > 0
        ? `[你刚才旁听了以下讨论:\n${recent.join('\n')}\n你现在主动加入讨论，请自然地接着说，不要重复已有观点，保持简短]`
        : `[你是主动插嘴参与讨论，不是被直接提问，请保持简短自然]`;
      messageText = `${contextHint}\n${text}`;
    }

    if (this.shuttingDown) return;
    if (session.isBusy()) {
      const queue = this.messageQueue.get(sessionKey) ?? [];
      queue.push({ userText: messageText, chatId: msg.chat_id, senderId: msg.from || '', sessionRoute: route, source: 'user' });
      this.messageQueue.set(sessionKey, queue);
      return;
    }
    const channel = this.buildChannel(msg.chat_id, {
      sessionKey,
      senderId: msg.from || '',
      isGroup: true,
    });
    try {
      await session.handleMessage(messageText, {
        channel,
        sessionRoute: route,
        executionScope: createExecutionScopeFromRoute(route),
      });
    } finally {
      this.clearPendingAnswerBySession(sessionKey);
    }
    await this.drainMessageQueue(sessionKey);
  }

  /**
   * 停止机器人
   */
  async destroy(): Promise<void> {
    this.shuttingDown = true;
    this.messageQueue.clear();
    if (this.bridgeServer) {
      this.bridgeServer.stop();
    }
    try {
      const closeWs = (this.wsClient as any)?.close;
      if (typeof closeWs === 'function') {
        await Promise.resolve(closeWs.call(this.wsClient)).catch(() => undefined);
      }
    } catch {
      // Best-effort WS shutdown.
    }
    this.sessionManager.interruptAll('feishu shutdown');
    const tasks = this.activeTasks;
    if (tasks && tasks.size > 0) {
      const deadline = Date.now() + 2000;
      while (tasks.size > 0 && Date.now() < deadline) {
        const remaining = Math.max(10, deadline - Date.now());
        let timer: ReturnType<typeof setTimeout> | undefined;
        await Promise.race([
          Promise.allSettled(Array.from(tasks)),
          new Promise<void>(resolve => {
            timer = setTimeout(resolve, remaining);
            timer.unref?.();
          }),
        ]);
        if (timer) clearTimeout(timer);
      }
    }
    await this.sessionManager.destroy();
    for (const pendingId of Array.from(this.pendingAnswers.keys())) {
      this.clearPendingAnswerById(pendingId);
    }
    this.pendingAnswerBySession.clear();
    this.pendingAttachments.clear();
    this.messageQueue.clear();
    Logger.info('飞书机器人已停止');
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

  private formatAttachmentContext(attachments: PendingAttachment[]): string {
    const lines = attachments.map((attachment, index) => {
      return `[附件${index + 1}] ${attachment.fileName} (${attachment.type})\n[附件路径] ${attachment.localPath}`;
    });

    return `[用户已上传附件]\n${lines.join('\n')}`;
  }

  private buildAttachmentOnlyPrompt(attachments: PendingAttachment[]): string {
    return [
      '[用户仅上传了附件，暂未给出明确任务]',
      '[当前会话是飞书聊天：给老师可见的文本会自动发送；如需发送文件，使用当前可用的发送文件工具]',
      '请你先判断最合理的下一步，不要默认进入任何特定 skill（例如 paper-analysis）。',
      '如果任务不明确，先提出一个最小澄清问题；如果任务足够明确，再自行执行。',
      this.formatAttachmentContext(attachments),
    ].join('\n');
  }

  private registerPendingAnswer(
    sessionKey: string,
    chatId: string,
    expectedSenderId: string,
    resolve: (text: string) => void,
  ): void {
    const existingId = this.pendingAnswerBySession.get(sessionKey);
    if (existingId) {
      const existing = this.pendingAnswers.get(existingId);
      this.clearPendingAnswerById(existingId);
      existing?.resolve('（提问已更新，请回答最新问题）');
    }

    const id = randomUUID();
    const timeoutHandle = setTimeout(() => {
      const pending = this.pendingAnswers.get(id);
      if (!pending) return;
      this.clearPendingAnswerById(id);
      pending.resolve('（用户未在120秒内回复）');
    }, PENDING_ANSWER_TIMEOUT_MS);

    this.pendingAnswers.set(id, {
      id,
      sessionKey,
      chatId,
      expectedSenderId,
      resolve,
      timeoutHandle,
    });
    this.pendingAnswerBySession.set(sessionKey, id);
  }

  private clearPendingAnswerBySession(sessionKey: string): void {
    const pendingId = this.pendingAnswerBySession.get(sessionKey);
    if (!pendingId) return;
    this.clearPendingAnswerById(pendingId);
  }

  private clearPendingAnswerById(pendingId: string): void {
    const pending = this.pendingAnswers.get(pendingId);
    if (!pending) return;

    clearTimeout(pending.timeoutHandle);
    this.pendingAnswers.delete(pendingId);

    const mappedId = this.pendingAnswerBySession.get(pending.sessionKey);
    if (mappedId === pendingId) {
      this.pendingAnswerBySession.delete(pending.sessionKey);
    }
  }

  /** 判断消息是否在请求“立即停下当前行为” */
  private isInterruptMessage(text: string): boolean {
    const normalized = (text || '').trim().toLowerCase();
    if (!normalized) return false;

    const patterns = [
      /^(stop|halt|cancel)\b/i,
      /停止|停下|别发|别刷|别刷屏|住手|够了|打住/,
    ];
    return patterns.some(p => p.test(normalized));
  }
}
