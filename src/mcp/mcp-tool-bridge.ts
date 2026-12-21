/**
 * CatsCo MCP 工具桥：把平台 MCP 端点（`<httpBaseUrl>/api/mcp`）上的远端工具
 * （`catsco_<slug>` 定制 Agent 与 `catsco_run_status`）注册为本地一等工具，
 * 让本地对话模型像调用内置工具一样调用定制 Agent。
 *
 * 与平台契约对齐（catsco.service-run-result.v1）：
 * - completed：`output.text` 为答复正文；
 * - awaiting_input：`output.question` 为返问，携带同一 `session_id` 再次调用即续跑；
 * - running：句柄交付；本桥接会自动轮询 `catsco_run_status` 至终态或超时，再决定返回内容。
 *
 * 刷新策略：fire-and-forget 后台同步（绝不阻塞对话轮次），按 diff 注册/注销远端工具。
 */
import { defaultBotCallWindow, type BotCallWindow } from './bot-call-window';
import { isEcsComputeQuoteId } from '../catscompany/compute-task-receipts';
import { getMachineResourceSnapshot, isMachineResourcesDisabled } from '../utils/machine-resources';
import { Logger } from '../utils/logger';
import { checkEcsReceiptCall, deliverEcsArtifact } from '../catscompany/ecs-receipt-turn';
import { isEcsSoftwareAction, RESOLVE_FIELDS, SOFTWARE_RUNTIME_GUIDANCE } from '../catscompany/ecs-software';
import type { Tool, ToolDefinition, ToolExecutionContext, ToolExecutionResult, ToolParameter } from '../types/tool';

export interface McpBridgeToolInfo {
  name: string;
  description?: string;
  inputSchema?: unknown;
}

export interface McpBridgeCallResult {
  isError: boolean;
  /** 远端文本摘要（run=.. session=.. status=..）。 */
  contentText: string;
  /** structuredContent（平台 envelope），若有。 */
  structured?: unknown;
}

export interface McpBridgeClient {
  listTools(): Promise<McpBridgeToolInfo[]>;
  callTool(name: string, args: Record<string, unknown>): Promise<McpBridgeCallResult>;
  close(): Promise<void>;
}

export interface McpBridgeEndpoint {
  url: string;
  token: string;
}

export type McpBridgeClientFactory = (endpoint: McpBridgeEndpoint) => McpBridgeClient;

export interface BridgeRefreshResult {
  registered: string[];
  unregistered: string[];
}

/** 平台 run 结果 envelope 的可读视图（仅取桥接需要的字段）。 */
export interface ServiceRunEnvelopeView {
  contract_version?: string;
  status?: string;
  run_id?: string;
  session_id?: string;
  output?: { text?: string; question?: string } | null;
  files?: string[];
  error?: string;
}

export interface McpToolBridgeOptions {
  toolManager: {
    registerTool(tool: Tool): void;
    unregisterTool(name: string): void;
  };
  createClient: McpBridgeClientFactory;
  /** 懒解析端点：未登录/未配置时返回 null。 */
  resolveEndpoint: () => McpBridgeEndpoint | null;
  /** 仅桥接此前缀的远端工具（默认 catsco_）。 */
  toolNamePrefix?: string;
  /**
   * 当前 Agent 的工具清单（service agent slug 列表）。
   * undefined = 不过滤（账号可见全部，兼容旧行为）；[] = 仅保留 catsco_run_status。
   */
  resolveAgentSlugs?: () => string[] | undefined;
  /**
   * 当前 Agent 的平台 bot_uid（调用时随参数上报，平台据此做归属/清单校验并落会话）。
   * 返回 undefined / 0 = 不带 bot_uid（账号级调用，兼容旧服务端）。
   */
  resolveBotUid?: () => number | undefined;
  /** 最小刷新间隔（默认 30s），避免密集轮次反复打端点。 */
  refreshIntervalMs?: number;
  runStatusToolName?: string;
  shareSelfToolName?: string;
  /** run 句柄轮询总时长（默认 90s）；<=0 关闭自动轮询。 */
  runPollTimeoutMs?: number;
  runPollIntervalMs?: number;
  /** 「返问待补充」的有效期（默认 30 分钟）。 */
  resumeTtlMs?: number;
  /**
   * 「放弃轮询后」的待补登记回调（设计 §19）：任务仍 running 时调用，
   * 宿主把 run 记入回执路由器；平台推达终态回执时可唤醒下一回合。
   */
  onRunPending?: (info: {
    runId: string;
    serviceSessionId: string;
    toolName: string;
    conversationSessionKey?: string;
    conversationTopic?: string;
    /** 触发本次调用的真人 uid（回执唤醒回合时作为消息发送者）。 */
    actorUserId?: string;
  }) => void;
  /** 算力报价进入后台执行后，记录 quote_id 对应的原对话路由。 */
  onComputeTaskPending?: (info: {
    quoteId: string;
    toolName: string;
    conversationSessionKey?: string;
    conversationTopic?: string;
    actorUserId?: string;
    ecsConfirmed?: true;
  }) => void;
  now?: () => number;
  /**
   * 调用窗口（可注入，测试用）：调用进行中，那个会话里的消息不算新任务。
   * 默认用进程内单例。
   */
  callWindow?: BotCallWindow;
  sleep?: (ms: number) => Promise<void>;
}

const DEFAULT_TOOL_PREFIX = 'catsco_';
const DEFAULT_REFRESH_INTERVAL_MS = 30_000;
const DEFAULT_RUN_STATUS_TOOL = 'catsco_run_status';
const DEFAULT_SHARE_SELF_TOOL = 'catsco_share_self';
const COMPUTE_TOOLS = new Set(['catsco_compute', 'catsco_compute_preview', 'catsco_compute_task_quote', 'catsco_compute_task_status']);
export const DEFAULT_RUN_POLL_TIMEOUT_MS = 90_000;

/**
 * 连续轮询失败多少次才判定「状态查询通道坏了」。
 *
 * 取 3：单次抖动（TLS 重连、服务端一瞬间 502）不该影响结论，但连续三次都失败就说明
 * 拿不到真相了 —— 这时候还装作「仍在运行」是骗模型。
 */
const MAX_RUN_POLL_FAILURES = 3;
const DEFAULT_RUN_POLL_INTERVAL_MS = 5_000;
/**
 * 「返问待补充」的有效期。
 *
 * 取 30 分钟：用户看到「Agent 返问」之后可能过一会儿才回，但太长的窗口会把
 * 「第二天开的新任务」接到昨天那条会话上 —— 那比不带 session_id 更糟。
 */
const DEFAULT_RESUME_TTL_MS = 30 * 60 * 1000;

const TOOL_ERROR_MESSAGES: Record<string, string> = {
  unauthorized: 'CatsCo 登录态无效或已过期，请在 CatsCo 面板重新登录后重试。',
  subscription_required: '当前账号尚未添加该 Agent 工具，请先在「Agent 工具」面板添加后重试。',
  agent_not_subscribed: '该 Agent 已从当前账号清单中移除，请先在「Agent 工具」面板重新添加后再调用。',
  agent_not_enabled_for_bot: '这个 Agent 没启用给当前 bot：请先在「Agent 工具」面板勾选启用后重试。',
  bot_not_owned: '当前登录账号不是这个 bot 的拥有者，无法代其调用。',
  bot_not_found: '上报的 bot 不存在或已删除。',
  bot_identity_unavailable: '服务端尚未开启 bot 身份校验，本次调用未上报 bot 身份。',
  session_busy: '该会话已有进行中的运行：请等待其完成，或先用「catsco_run_status」查询进度；若是新任务，请不带 session_id 重新调用。',
  run_id_required: '缺少 run_id 参数。',
  run_not_found: '未找到该 run（可能已过期，或不属于当前账号）。',
  // —— Cats 算力（catsco_compute）——
  // 平台把码和说明分开给（「码: 说明」）；这里只负责「码」的兜底话术，
  // 说明里更精确的字段级信息由 mapToolErrorMessage 追加。
  invalid_compute_task: '报价参数不合法：先用 action=catalog 查规格和 max_nodes_per_task，wall_seconds 必须是 60 的整数倍；workload.command 不能为空，image 只能取 catalog.images 里的引用或共享盘上预置的 .sif。',
  invalid_compute_arguments: '算力工具参数不合法，请按 mode 和对应操作的工具参数填写。',
  compute_quote_mismatch: '确认参数与报价不一致：confirm 必须回传 quote 结果里的 max_units，同一笔报价只能确认一次。',
  no_priced_compute_shape: '当前 catalog 里没有能满足这个需求的规格：先 action=catalog 看可用规格的 CPU/内存上限，再按规格重新报价。',
  compute_quote_unavailable: '暂时无法生成报价（平台侧写入失败）。稍等重试；连续失败就告诉用户暂不可用。',
  compute_quote_expired: '报价已过期，未下单，不代表资源不可用。仍有需求时按原配置重新 action=quote，展示新费用上限和到期时间，须由用户重新确认，不要用旧 quote_id 重试 confirm。',
  // 平台对 preview 的参数校验只回裸码，说不出是哪一项；所以这里给的是**清单**，
  // 不假装知道具体原因（早先写成「logical_cpus 必须大于 0」时，真正的原因是漏了 topology）。
  invalid_compute_requirements: 'preview 的资源需求写法不合法：topology 只能是 independent_shards 或 distributed（independent_shards 用 shards，distributed 用 nodes），logical_cpus / memory_mib 必须大于 0。',
  compute_task_not_found: '找不到这个报价或任务：请核对账号和 quote_id。过期报价可能已清理，不代表资源不可用。仅在确定未下单且仍有需求时重新报价并请用户确认；受理不明只核对原单，勿重复下单。',
  compute_task_unavailable: '算力服务当前不可用（平台侧未就绪或未配置）。告诉用户稍后再试，不要反复重试。',
  compute_credit_insufficient: '积分不足，无法按报价上限预占。可缩短使用时长，按任务需求减少机器台数或作业节点数，再重新报价。',
  compute_action_required: '请指定 action。算力任务和按量云主机支持 catalog、preview、quote、confirm、status，按量云主机还支持 release 和 credentials。',
  compute_rental_unavailable: '按量云主机暂不可用，请稍后再试。',
  invalid_compute_rental: '云主机租用参数不合法。先用 mode=ecs、action=catalog 查询选项，再按任务需求填写配置。',
  compute_rental_not_ready: '云主机尚未就绪，请查询租用状态或等待就绪通知。',
  compute_rental_credentials_unavailable: '当前无法获取云主机登录凭据，请查询租用状态。',
  compute_software_resolve_invalid: '解析参数无效。请按目录核对受信仓库、公开包名、精确版本、平台和可选文件名，不传 URL、路径或命令。',
  compute_software_resolve_unavailable: '公开仓库暂无法解析此包，请核对版本和平台，勿擅自联网。',
  compute_software_resolve_busy: '仓库解析繁忙，按剩余预算稍后再试，不要连续重试。',
  compute_software_lock_expired: '软件包锁定已过期，请按原精确版本和文件重新解析，核对哈希后用新 software_id 取包。',
  compute_software_region_unavailable: '该地域内网库未覆盖此包，不自动转公网。请按授权核对其他来源。',
  compute_software_not_found: '软件库未收录此包，请核对目录版本和架构，或按授权改用受信包管理器。',
  compute_software_unavailable: '软件库暂不可用，请评估其他已授权来源及剩余租期。',
  compute_software_fetch_failed: '取包失败，请核对软件版本、地域、可用空间和剩余租期，勿反复重试。',
  compute_software_runtime_bundle_failed: '依赖包获取或校验失败，不要改用公网或启动正式作业。',
  compute_software_runtime_unpack_failed: '运行时解包失败，核对磁盘空间和软件版本，不要执行残留文件。',
  compute_software_runtime_dependencies_failed: '运行时动态库缺失或 ABI 不兼容，不要绕过依赖检查。',
  compute_software_runtime_probe_failed: '启动或微型计算自检失败，不要启动正式作业。',
  compute_software_runtime_invalid: '运行时回执不完整或与原机、软件不一致，不能确认自检通过，不要启动正式作业。',
  compute_software_mirrors_unavailable: '该包暂无可用的受信公网镜像，请检查其他已授权来源。',
  compute_software_mirrors_exhausted: '受信镜像均不可用或过慢，停止盲目重试，评估已有环境或兼容版本及剩余预算。',
  compute_software_integrity_failed: '软件包完整性校验失败，禁止安装或执行，勿跳过校验。',
  compute_software_budget_exhausted: '本次取包时间不足或到时，未确认有新进展。停止重复取包，核对总准备预算，不足则保存回传并及时退机。',
  compute_software_partial_progress: '本次取包到时，有新增分段数据但尚未校验。仅总准备预算仍足且预计可完成时，在原机用相同软件和来源续传，按剩余预算缩短时限；否则止损退机。',
  compute_software_invalid_request: '请核对原 ready 回执的 quote_id、machine_index 和目录 software_id。取包可选 software_source 仅 internal 或 mirrors，timeout_seconds 为 10–120 的整数；旧服务省略新字段。',
  bot_not_owned_by_caller: '上报的 bot 不属于当前登录账号，平台拒绝了这次调用。',
};

export class CatsCoMcpToolBridge {
  private readonly toolManager: McpToolBridgeOptions['toolManager'];
  private readonly createClient: McpBridgeClientFactory;
  private readonly resolveEndpoint: () => McpBridgeEndpoint | null;
  private readonly resolveAgentSlugs?: () => string[] | undefined;
  private readonly resolveBotUid?: () => number | undefined;
  private readonly onComputeTaskPending?: McpToolBridgeOptions['onComputeTaskPending'];
  private readonly toolNamePrefix: string;
  private readonly refreshIntervalMs: number;
  private readonly runStatusToolName: string;
  private readonly shareSelfToolName: string;
  private readonly runPollTimeoutMs: number;
  private readonly runPollIntervalMs: number;
  private readonly onRunPending?: McpToolBridgeOptions['onRunPending'];
  private readonly now: () => number;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly callWindow: BotCallWindow;
  /** 「返问待补充」的有效期：超过就当用户已经走开了，别把新任务接到旧会话上。 */
  private readonly resumeTtlMs: number;
  /** 待补充的返问会话：resumeKey → { sessionId, at }。 */
  private readonly pendingResume = new Map<string, { sessionId: string; at: number }>();

  private readonly bridged = new Map<string, { definition: ToolDefinition }>();
  private refreshInFlight: Promise<BridgeRefreshResult | null> | null = null;
  private lastRefreshAt = 0;
  private bootstrapSettled = false;
  private failureStreak = 0;
  private disabledReason: string | null = null;
  private autoRefreshTimer: ReturnType<typeof setInterval> | null = null;

  constructor(options: McpToolBridgeOptions) {
    this.toolManager = options.toolManager;
    this.createClient = options.createClient;
    this.resolveEndpoint = options.resolveEndpoint;
    this.resolveAgentSlugs = options.resolveAgentSlugs;
    this.resolveBotUid = options.resolveBotUid;
    this.toolNamePrefix = options.toolNamePrefix ?? DEFAULT_TOOL_PREFIX;
    this.refreshIntervalMs = options.refreshIntervalMs ?? DEFAULT_REFRESH_INTERVAL_MS;
    this.runStatusToolName = options.runStatusToolName ?? DEFAULT_RUN_STATUS_TOOL;
    this.shareSelfToolName = options.shareSelfToolName ?? DEFAULT_SHARE_SELF_TOOL;
    this.runPollTimeoutMs = options.runPollTimeoutMs ?? DEFAULT_RUN_POLL_TIMEOUT_MS;
    this.runPollIntervalMs = options.runPollIntervalMs ?? DEFAULT_RUN_POLL_INTERVAL_MS;
    this.callWindow = options.callWindow ?? defaultBotCallWindow;
    this.onRunPending = options.onRunPending;
    this.onComputeTaskPending = options.onComputeTaskPending;
    this.now = options.now ?? Date.now;
    this.sleep = options.sleep ?? ((ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms)));
    this.resumeTtlMs = options.resumeTtlMs ?? DEFAULT_RESUME_TTL_MS;
  }

  /**
   * 返问续聊的键：同一**对话**里的同一**工具**。
   *
   * 「这句用户输入是不是在回答上一轮返问」这件事，模型没有感知（它是被主动调用的），
   * 服务端也看不到（它只收到 input），只有客户端知道「上一轮我们把什么问题抛给了用户」。
   * 所以把状态放在这里：收到 awaiting_input 就记下会话，下一次同一工具、同一对话、
   * 模型没带 session_id 时补上（一次性）。
   */
  private resumeKey(toolName: string, route?: { conversationSessionKey?: string }): string {
    return `${route?.conversationSessionKey ?? ''}\u0000${toolName}`;
  }

  /** 模型没带 session_id 时补上上一轮返问的会话；模型自己带了就以它为准。 */
  private withResumeSession(
    toolName: string,
    args: Record<string, unknown>,
    resumeKey: string,
  ): Record<string, unknown> {
    if (this.isSystemTool(toolName)) return args;
    if (typeof args.session_id === 'string' && args.session_id) {
      // 模型自己带了会话：以它为准，顺手丢掉待补登记（说明它没在用我们那条）。
      this.pendingResume.delete(resumeKey);
      return args;
    }
    const armed = this.pendingResume.get(resumeKey);
    if (!armed) return args;
    // 一次性：用过就丢。真继续不下去时，对方的 awaiting_input 会再把它挂回来。
    this.pendingResume.delete(resumeKey);
    if (this.now() - armed.at > this.resumeTtlMs) return args;
    Logger.info(`CatsCo 工具桥：自动续上上一轮返问的会话（${toolName} session_id=${armed.sessionId}）`);
    return { ...args, session_id: armed.sessionId };
  }

  /** 记住/清除「待补充」的返问会话。 */
  private trackResume(resumeKey: string, envelope: ServiceRunEnvelopeView | null, toolName: string): void {
    if (this.isSystemTool(toolName)) return;
    if (envelope?.status === 'awaiting_input' && envelope.session_id) {
      this.pendingResume.set(resumeKey, { sessionId: envelope.session_id, at: this.now() });
      return;
    }
    this.pendingResume.delete(resumeKey);
  }

  /**
   * 平台自带工具（不属于任何 agent）。
   *
   * 它们和 `catsco_<slug>` 共用一张工具面，但语义完全不同：不接受 `bot_uid`、不产生 run、
   * 也不是「另一个 Agent」。以前只按 `run_status` 特判，结果 `catsco_share_self` 被塞了一个
   * 服务端根本不认的 `bot_uid`，描述还被写成「这是另一个 Agent」——误导模型去当 agent 调。
   */
  private isSystemTool(toolName: string): boolean {
    return toolName === this.runStatusToolName || toolName === this.shareSelfToolName || COMPUTE_TOOLS.has(toolName);
  }

  /** 当前已桥接的远端工具名（诊断/测试用）。 */
  getBridgedToolNames(): string[] {
    return [...this.bridged.keys()];
  }

  /** 后台刷新（fire-and-forget）：任何失败只记录日志，绝不抛给调用方。 */
  refreshInBackground(): void {
    void this.refresh().catch(() => {});
  }

  /**
   * 开启定时后台刷新：远端新增/下架的工具无需重启客户端就能同步到本地工具面。
   *
   * 为什么必须有：刷新原先只在「本地 Agent 回合开始」与「调用 unknown tool」时触发。
   * 但设备连接器模式（云端 Bot + 本机设备）里根本没有本地回合，于是发布新应用后
   * 工具面永远停在启动那一刻的快照——用户只能重启客户端才能看到新工具。
   *
   * 定时器 unref()：不因为它让进程无法退出。
   */
  startAutoRefresh(intervalMs = this.refreshIntervalMs): void {
    if (this.autoRefreshTimer) return;
    // 定时器是「时间到了就该刷」的确定性节拍，所以要绕过 refresh() 里的回合节流
    // （否则两个 30s 撞在一起时会被吞掉一次，实际间隔变成 60s）。
    const tick = Math.max(1, Math.floor(intervalMs));
    this.autoRefreshTimer = setInterval(() => {
      void this.refresh(true).catch(() => {});
    }, tick);
    this.autoRefreshTimer.unref?.();
  }

  /** 停止定时刷新（进程收尾/测试用）。 */
  stopAutoRefresh(): void {
    if (!this.autoRefreshTimer) return;
    clearInterval(this.autoRefreshTimer);
    this.autoRefreshTimer = null;
  }

  /**
   * 首轮有界就绪：工具清单在每次对话 run 开始时只快照一次，而首次同步是异步的
   * （prewarm 在途）——首发消息若不等待，整轮对话都会看不到远端工具。
   * 仅在「从未结算过一次同步尝试」时等待在途/新发起的刷新（上限 timeoutMs，
   * 典型 ~1s）；已同步完成或已尝试过（含失败）则立即返回，绝不阻塞后续轮次。
   */
  async ensureReady(timeoutMs = 3000): Promise<void> {
    if (this.bootstrapSettled) return;
    const refresh = this.refresh();
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        refresh.then(() => undefined, () => undefined),
        new Promise<void>(resolve => {
          timer = setTimeout(resolve, Math.max(1, timeoutMs));
        }),
      ]);
    } finally {
      if (timer !== undefined) clearTimeout(timer);
      this.bootstrapSettled = true;
    }
  }

  /**
   * 同步远端工具清单：新增注册、下线注销、定义变化时替换。
   * 端点为 null（未登录）时直接跳过；force=false 时还受最小刷新间隔节流。
   */
  async refresh(force = false): Promise<BridgeRefreshResult | null> {
    if (this.refreshInFlight) return this.refreshInFlight;
    const nowMs = this.now();
    if (!force && this.lastRefreshAt !== 0 && nowMs - this.lastRefreshAt < this.refreshIntervalMs) {
      return null;
    }
    const endpoint = this.resolveEndpointSafely();
    if (!endpoint) {
      // 未登录不算一次同步尝试：**不能消耗最小刷新间隔**——否则「启动 → 登录 →
      // 立即对话」会因节流在首轮看不到远端工具（lazy 端点变可用后要能立即同步）。
      this.noteDisabled('未配置 CatsCo 登录态');
      return null;
    }
    const run = this.doRefresh(endpoint).finally(() => {
      this.lastRefreshAt = this.now();
      this.refreshInFlight = null;
    });
    this.refreshInFlight = run;
    return run;
  }

  private async doRefresh(endpoint: McpBridgeEndpoint): Promise<BridgeRefreshResult | null> {
    const client = this.createClient(endpoint);
    try {
      const infos = await client.listTools();
      const seen = new Set<string>();
      const registered: string[] = [];
      const unregistered: string[] = [];
      const scopedSlugs = this.resolveAgentSlugs?.();
      const allowedNames = Array.isArray(scopedSlugs)
        ? new Set(scopedSlugs.map((slug) => `${this.toolNamePrefix}${slug}`))
        : null;

      for (const info of infos) {
        if (!info?.name || !info.name.startsWith(this.toolNamePrefix)) continue;
        // 当前 Agent 的工具清单：清单内 + run_status（轮询/查询依赖）；清单外直接跳过（既不注册也不进 diff）。
        // 平台自带工具（run_status / share_self）永远注册：它们不是这个 agent 清单里的条目。
        if (allowedNames && !this.isSystemTool(info.name) && !allowedNames.has(info.name)) continue;
        seen.add(info.name);
        const definition = this.buildDefinition(info);
        const existing = this.bridged.get(info.name);
        if (existing && sameDefinition(existing.definition, definition)) continue;
        const adapter = this.createRemoteTool(definition);
        this.bridged.set(info.name, { definition });
        this.toolManager.registerTool(adapter);
        registered.push(info.name);
      }

      for (const name of [...this.bridged.keys()]) {
        if (seen.has(name)) continue;
        this.toolManager.unregisterTool(name);
        this.bridged.delete(name);
        unregistered.push(name);
      }

      this.failureStreak = 0;
      this.disabledReason = null;
      if (registered.length > 0 || unregistered.length > 0) {
        Logger.info(`CatsCo Agent 工具桥已同步: +[${registered.join(',')}] -[${unregistered.join(',')}]`);
      }
      return { registered, unregistered };
    } catch (error: any) {
      this.failureStreak += 1;
      // 首次与每 10 次失败留痕，避免离线场景刷屏。
      if (this.failureStreak === 1 || this.failureStreak % 10 === 0) {
        Logger.warning(`CatsCo Agent 工具桥刷新失败（第 ${this.failureStreak} 次）: ${error?.message ?? error}`);
      }
      return null;
    } finally {
      await client.close().catch(() => {});
    }
  }

  private noteDisabled(reason: string): void {
    if (this.disabledReason !== reason) {
      this.disabledReason = reason;
      Logger.info(`CatsCo Agent 工具桥未启用: ${reason}`);
    }
  }

  /** 解析端点；本地登录配置损坏时返回 null（不得阻断对话/工具执行）。 */
  private resolveEndpointSafely(): McpBridgeEndpoint | null {
    try {
      return this.resolveEndpoint();
    } catch (error: any) {
      this.noteDisabled(`登录态读取失败: ${error?.message ?? error}`);
      return null;
    }
  }

  private supportsResolve(parameters?: ToolDefinition['parameters']): boolean {
    const fields = parameters?.properties;
    return !!fields?.mode?.enum?.includes('ecs') && fields.action?.type === 'string'
      && (!fields.action.enum || fields.action.enum.includes('software_resolve'))
      && RESOLVE_FIELDS.every(key => fields[key]?.type === 'string');
  }

  private computeDescription(raw: string | undefined, parameters: ToolDefinition['parameters']): string {
    const { software_source: source, software_filename } = parameters.properties;
    const canResolve = this.supportsResolve(parameters);
    const resolveGuidance = canResolve
      ? '已有环境和内网包都不满足时，租前或已确认订单原机、同会话的有效 ready 回执中，可用 action=software_resolve 查受信公开仓库，不是新增付费授权。' +
        '仅传 mode=ecs、action 和必填 software_repo（以 software_catalog 的 repositories 字符串数组为准，如 pypi/npm/blender/node/conda）、software_name、software_version（尽量精确，部分源支持 latest）、software_platform（linux-x64 或 linux-arm64）' +
        (software_filename?.type === 'string' ? '，可选 software_filename 精确选文件' : '') +
        '；不传 quote_id、机器参数、URL、路径、命令或其他字段。只查公开包名，不上传私有依赖或秘密。' +
        '核对来源和包名防混淆，按实际平台、ABI 从 packages 选单个文件，核对 name、version、platform、filename、bytes、sha256 或 sha512，锁定精确版本，原样使用其 software_id。' +
        'regions 仅表示该文件已同步的内网热门缓存地域，未命中不能擅自联网。仅机器已联网且用户允许才用公网。' +
        '动态包取包不自动安装或解析依赖；一般依赖树优先用受信包管理器和锁文件，校验签名和哈希，按系统和任务自主选择 apt、conda、PyTorch 官方源等。'
      : '';
    const guidance = parameters.properties.mode?.enum?.includes('ecs')
      ? '评估计算耗时、成本或赶工方案，本轮先调用 local_compute_resources 核实本机；能可靠完成的小任务无需询价。' +
        '批量加速、规模不明、缺资源/依赖/安装权限或预计超期时，无需用户先提租机：在允许范围内同轮用 mode=ecs action=catalog 选型，按需查 stock，逐个可行方案独立调用 action=preview 免费试算，与本机比较。' +
        '即使未读到输入也可按明确假设试算租期；规模或样本代表性未核实，不从小样外推全量工期或承诺交付。目录不代表库存，库存提示不保证数量和交付。' +
        '按剩余时间算理论最少并发（立即 ready）和保守并发（扣 startup.max_wait_seconds），均扣准备、回传和余量，按可并行度整批向上取整。截止时间减去准备、计算、回传和余量即最迟 ready；完整窗口超时不代表必然失败，不承诺按时。' +
        '试跑反复失败或时间不足及时重估，区分算法错误与资源瓶颈。' +
        '租前清点自有已安装环境及获准迁移的无秘密软件包，核对版本、架构、系统依赖和许可；用户文件经同意才可预传。' +
        '租前先核对工程字节数和 SHA-256，确认传输可行再下单。' +
        (parameters.properties.content_base64?.type === 'string'
          ? 'put_file 需要 content_base64，不接受本地路径，不要手抄大段 Base64。' : '') +
        '优先私有任务输入。仅用户明确授权的非敏感原会话附件可从平台 HTTPS 取回，不带凭据、不跟随跳转，限时并校验大小及摘要；不可擅自公开文件。' +
        '按实测带宽、磁盘、安装权限等限制估算准备、计算、归档和回传的总耗时与成本；未实测须标明假设。' +
        '先核对工程，支持时再查 action=software_catalog 的兼容版本并立即用结果回答或选包；regions 仅指私有内网覆盖，优先同地域，不据此限定选机。' +
        SOFTWARE_RUNTIME_GUIDANCE + resolveGuidance +
        '机器就绪后 action=software_fetch 显式传原 quote_id、machine_index、software_id，不传 URL、命令或附件。' +
        (source && (!source.enum || source.enum.includes('mirrors'))
          ? '不传 software_source 或传 internal 只走内网，不自动转公网。缺包且 mirror_count>0、已获联网授权并确认无离线限制，仅原机 ready 回执可显式 software_source=mirrors 用平台受信公网镜像。单次 timeout_seconds 为 10–120 的整数；超时仅确认有新增进展且总准备预算允许才续传，给计算、归档、回传和退机留足预算。'
          : '仅用同地域内网库，不自动转公网，不传新版取包参数。') +
        '目录中 rental_enabled=false 仅发现、平台未开放，不能查库存、试算或下单；true 仍需核对兼容镜像和库存。region_ids 不是可售地域，discovery_partial=true 或未翻完页不能断言没有某型号；显存未知不猜。' +
        '仅 mode=ecs：对用户按平台方案说明硬件、租期和进度，不透露供应商、专属型号、地域 ID 或接口限制。结算用订单 action=status 核对预占、实扣和退回，未知不猜；仅用户明确要求查账时按可用能力调用 bill_evidence。' +
        '确认有延迟先查 status，以服务端 quote_expired 为准。未确认报价过期不代表云机不可用，仍需租用则按原配置重新 quote 并请用户重新确认。已确认看租单状态和 due_at，不按 quote_expires_at 重开；受理不明只核对原单。' +
        '租期从 ready 起至少覆盖准备、计算和回传。只评估时有可比的 preview 即止，预占不是实扣。未经本次授权不得正式报价；未经用户明确同意本次正式报价不得 confirm。\n'
      : '';
    return `${guidance}${raw ?? ''}\n仅 mode=ecs：正式报价时展示配置和费用上限，获本次正式报价明确授权后只 confirm 一次。` +
      '等 ready 回执后在原会话自动继续，无需再问是否开始。回执不是新的付费授权，新报价必须另获用户确认。' +
      '用原 quote_id、action=exec 自行检查并安装环境。长任务用 background=true，传 command、timeout_seconds 和由你生成的必填 job_id（1-48 位字母数字或 _-，同一作业重试复用幂等键），不传 stdin_base64。' +
      '默认收集 $CATS_OUTPUT_DIR；exec 或 collect 可指定 result_files、result_dirs（绝对路径数组）。' +
      'wake_on_finish 默认 true，wake_instruction 写明后续核验交付步骤；按需设 remind_after_seconds、remind_every_seconds（各至少 60 秒）。提交后等回执，不循环轮询。' +
      'exec_status、exec_logs、list_artifacts、collect、get_artifact 都传 quote_id 和 job_id。get_artifact 另传 artifact_id。作业回执中选定要交付的文件后用 deliver_to_chat=true 直接发附件，检查 delivered。结果保存后及时 release。';
  }

  private buildDefinition(info: McpBridgeToolInfo): ToolDefinition {
    const parameters = toToolParameters(info.inputSchema);
    if (info.name === 'catsco_compute') {
      const { mode, rental, catalog_query, stock_query } = parameters.properties;
      if (mode?.enum?.includes('ecs')) {
        if (catalog_query) catalog_query.description = 'catalog_query.limit 每页 1–50，翻页用 next_offset 填 offset。' + (catalog_query.description ?? '');
        if (stock_query) stock_query.description = 'stock 必须传顶层 provider=aliyun 和 stock_query.flavor。' + (stock_query.description ?? '');
        const machines = rental?.properties?.machines;
        if (machines) {
          machines.description = '只放同一方案同时需要的机器，可混配，整批合计。互斥备选每个方案单独调用一次 preview，不合并。' + (machines.description ?? '');
          // 与 validateEcsEstimate 的逐机校验一致，不给旧版或精简 schema 增造字段。
          const required = ['flavor', 'duration_seconds', 'bandwidth_mbps', 'egress_budget_gb'];
          const item = machines.items;
          if (machines.type === 'array' && item?.type === 'object' && required.every(key => item.properties?.[key])) {
            // sanitizeParameter 不透传嵌套 required；只在这里恢复服务端声明过的逐机约束。
            const rawRequired: unknown = isRecord(info.inputSchema)
              ? info.inputSchema.properties?.rental?.properties?.machines?.items?.required : undefined;
            const declared = Array.isArray(rawRequired) ? rawRequired.filter((key): key is string =>
              typeof key === 'string' && Object.prototype.hasOwnProperty.call(item.properties, key)) : [];
            machines.items = { ...item, required: [...new Set([...required, ...declared])] };
          }
          rental.description = 'preview / quote：rental.machines 是非空数组，单机也用数组。provider 逐机优先或与 mode 同级，不放在 rental 下。' +
            '每台必填 flavor、duration_seconds（从 ready 起至少 60 秒）、bandwidth_mbps（1–300）、egress_budget_gb（1–10000）；按目录选 image_id、disk_type、disk_gib（provider=ctyun 必填）。' + (rental.description ?? '');
        }
      }
      parameters.properties.deliver_to_chat = { type: 'boolean', description: '仅 ECS 作业回执中 get_artifact：校验并发送指定产物到原会话，无需手动分块。' };
    }
    return {
      name: info.name,
      // run_status 仍要补那句 run_id 用法（轮询入口）；share_self 是平台系统工具，
      // 不该套「这是另一个 Agent」的用法指引——那会诱导模型把它当 agent 调。
      description: this.isSystemTool(info.name) && info.name !== this.runStatusToolName
        ? (info.name === 'catsco_compute' ? this.computeDescription(info.description, parameters) : info.description ?? '')
        : buildBridgeDescription(info.name, info.description, this.runStatusToolName),
      parameters,
    };
  }

  private createRemoteTool(definition: ToolDefinition): Tool {
    return {
      definition,
      // 把本机对话路由（本地会话 key / 平台 topic）透传到执行链，供「放弃轮询后的
      // 待补登记」使用——回执到达时才能把唤醒注记放回正确的会话。
      execute: (args: any, context?: ToolExecutionContext) =>
        this.executeRemoteTool(definition.name, toArgsRecord(args), {
          ...(context?.sessionId ? { conversationSessionKey: context.sessionId } : {}),
          ...(context?.channel?.chatId ? { conversationTopic: context.channel.chatId } : {}),
          ...(context?.executionScope?.actorUserId
            ? { actorUserId: String(context.executionScope.actorUserId) }
            : {}),
        }),
    };
  }

  /**
   * 给平台算力工具补上 bot_uid。
   *
   * 算力工具是「系统工具」，不走 Agent 调用那条注入路径；但任务结束回执要投给
   * **发起报价的 bot**，而 MCP 调用用的是用户账号的 token——不显式上报 bot
   * 身份，平台只能把回执推给用户的网页连接，bot 进程永远收不到，用户就得自己
   * 跑去问「任务怎么样了」。所以只对 COMPUTE_TOOLS 补这一个字段。
   */
  private withComputeBotUid(toolName: string, args: Record<string, unknown>): Record<string, unknown> {
    if (!COMPUTE_TOOLS.has(toolName)) return args;
    if (toolName === 'catsco_compute' && args.mode === 'ecs' && args.action !== 'quote') return args;
    if (!this.resolveBotUid) return args;
    if (args.bot_uid !== undefined) return args;
    let botUid: number | undefined;
    try {
      botUid = this.resolveBotUid();
    } catch {
      return args;
    }
    if (typeof botUid !== 'number' || !Number.isFinite(botUid) || botUid <= 0) return args;
    return { ...args, bot_uid: botUid };
  }
  /**
   * 给 `catsco_compute action=preview` 补上本机采样（agent_runtime）。
   *
   * preview 的价值就是「本机 vs 云算力」的比较，但平台侧只能看到调用方传进来的
   * 采样结果。之前的链路要求模型先调 `local_compute_resources`、再把结果塞进
   * `agent_runtime` —— 模型漏一步，preview 就退化成只看 catalog 的静态比较，
   * 而用户拿到的是一份「看起来比过了」的结论。本机采样在这里是现成的，桥自己补。
   *
   * 不覆盖调用方显式给的值；`XIAOBA_MACHINE_RESOURCES=off` 时不注入（尊重关闭开关）。
   */
  private withComputeAgentRuntime(toolName: string, args: Record<string, unknown>): Record<string, unknown> {
    if (toolName !== 'catsco_compute') return args;
    if (args.mode !== undefined && args.mode !== 'slurm') return args;
    if (String(args.action || '').trim() !== 'preview') return args;
    if (args.agent_runtime !== undefined) return args;
    if (isMachineResourcesDisabled()) return args;
    try {
      const snapshot = getMachineResourceSnapshot();
      return {
        ...args,
        agent_runtime: {
          scope: 'agent_runtime',
          platform: snapshot.platform,
          cpuLogicalCount: snapshot.cpuCount,
          ...(typeof snapshot.totalMemoryBytes === 'number' ? { totalMemoryBytes: snapshot.totalMemoryBytes } : {}),
          ...(typeof snapshot.availableMemoryBytes === 'number' ? { availableMemoryBytes: snapshot.availableMemoryBytes } : {}),
          sampledAt: new Date(snapshot.sampledAt).toISOString(),
        },
      };
    } catch (error: any) {
      Logger.warning(`算力 preview 注入本机采样失败，按未采样处理: ${error?.message ?? error}`);
      return args;
    }
  }


  /**
   * 给远端 Agent 工具补上 bot_uid（设计 P1b）：
   * 只对本桥接前缀的「调用类」工具注入（run_status 查询不需要，也不该多传字段）；
   * 调用方显式带了 bot_uid 则不覆盖；拿不到 bot 身份则保持账号级调用（兼容旧服务端）。
   */
  private withBotIdentity(toolName: string, args: Record<string, unknown>): Record<string, unknown> {
    if (!this.resolveBotUid) return args;
    if (this.isSystemTool(toolName)) return args;
    if (!toolName.startsWith(this.toolNamePrefix)) return args;
    if (args.bot_uid !== undefined) return args;
    let botUid: number | undefined;
    try {
      botUid = this.resolveBotUid();
    } catch {
      return args;
    }
    if (typeof botUid !== 'number' || !Number.isFinite(botUid) || botUid <= 0) return args;
    return { ...args, bot_uid: botUid };
  }

  /**
   * 进入「调用窗口」：只有**调用类**远端工具才开（`catsco_run_status` 这类系统工具
   * 不开 —— 它不产生会话消息，开了只会误伤正常对话）。
   *
   * 拿不到会话 topic 时返回 undefined：那种调用没有「同一个会话」可言，
   * 也就没有需要屏蔽的进度消息。
   */
  private openCallWindow(
    toolName: string,
    route?: { conversationTopic?: string },
  ): (() => void) | undefined {
    const topic = route?.conversationTopic;
    if (!topic) return undefined;
    if (this.isSystemTool(toolName)) return undefined;
    if (!toolName.startsWith(this.toolNamePrefix)) return undefined;
    return this.callWindow.enter(topic);
  }

  /** 执行远端工具的完整链路：连接 → call →（running 时轮询）→ 映射结果。 */
  async executeRemoteTool(    toolName: string,
    args: Record<string, unknown>,
    route?: {
      conversationSessionKey?: string;
      conversationTopic?: string;
      actorUserId?: string;
    },
  ): Promise<ToolExecutionResult> {
    const isEcs = toolName === 'catsco_compute' && args.mode === 'ecs';
    if (!checkEcsReceiptCall(toolName, args, route?.conversationSessionKey, route?.conversationTopic)) {
      const attachment = isEcs && (args.action === 'get_artifact' || args.action === 'list_artifacts');
      return { ok: false, errorCode: 'ecs_receipt_scope', message: attachment
        ? '当前回合无权读取或发送该作业的附件。请等原会话中对应作业的回执再核对交付，不要重试跨作业读取。此限制不代表产物丢失或永久不可取。'
        : '回执只能继续原会话已确认的 ECS 任务，不能新增付费或跨任务交付。' };
    }
    if (isEcs) {
      if (args.action === 'software_resolve') {
        const parameters = this.bridged.get(toolName)?.definition.parameters;
        const fields = parameters?.properties;
        if (!this.supportsResolve(parameters)
          || ('software_filename' in args && fields?.software_filename?.type !== 'string')
          || RESOLVE_FIELDS.some(key => fields?.[key]?.enum && !fields[key].enum!.includes(String(args[key])))) {
          return { ok: false, sensitiveContent: true, errorCode: 'compute_software_resolve_invalid',
            message: TOOL_ERROR_MESSAGES.compute_software_resolve_invalid };
        }
      }
      const invalid = validateEcsEstimate(args);
      if (invalid) return invalid;
    }
    if (toolName === 'catsco_compute' && args.deliver_to_chat === false) {
      args = { ...args };
      delete args.deliver_to_chat;
    }
    const isCredentials = toolName === 'catsco_compute' && args.action === 'credentials';
    const isSoftware = isEcs && isEcsSoftwareAction(args.action);
    const isEcsBill = isEcs && args.action === 'bill_evidence';
    const endpoint = this.resolveEndpointSafely();
    if (!endpoint) {
      return {
        ok: false,
        errorCode: 'catsco_mcp_not_configured',
        message: '未配置 CatsCo 登录态（缺少 token 或服务地址），无法调用远端 Agent 工具。',
      };
    }
    let client: McpBridgeClient | undefined;
    // 调用窗口：从发出 prompt 到拿到终态（含自动轮询）这段时间，这个会话里出现的
    // 消息都是执行过程。消息入口据此丢弃它们，避免「目标 bot 的进度被当成新指令」
    // 把两个 bot 带进互刷（见 bot-call-window.ts 里的实测记录）。
    const leaveCallWindow = this.openCallWindow(toolName, route);
    try {
      client = this.createClient(endpoint);
      // 返问续聊：上一轮以 awaiting_input 收尾、用户又刚补充了一句时，模型这一轮很可能
      // 忘了带 session_id —— 由桥补上（模型没有感知也没关系），而不是靠提示词求它记住。
      const resumeKey = this.resumeKey(toolName, route);
      const callArgs = this.withResumeSession(
        toolName,
        this.withComputeAgentRuntime(
          toolName,
          this.withComputeBotUid(toolName, this.withBotIdentity(toolName, args)),
        ),
        resumeKey,
      );
      if (isEcs && args.deliver_to_chat === true) return await deliverEcsArtifact(client, args);
      const first = await client.callTool(toolName, callArgs);
      if (first.isError) {
        // 服务端 isError 文本有两种形态：裸码（如 unauthorized）或「码: 说明」
        // （如 session_busy: …）。拆出裸码做程序化匹配，说明文本兜底展示。
        const parsed = splitToolErrorText(first.contentText);
        // 查账失败的原文可能包含供应商接口限制；只回传已知的公开错误，未知原因不猜。
        const knownCode = Object.prototype.hasOwnProperty.call(TOOL_ERROR_MESSAGES, parsed.code);
        if (isSoftware && !knownCode) {
          return { ok: false, errorCode: 'ecs_software_unavailable', message: '软件库请求失败，请核对软件版本、地域及剩余租期。' };
        }
        if (isEcsBill && !knownCode) {
          return { ok: false, errorCode: 'ecs_bill_evidence_unavailable', message: '未取得账单明细，结算请核对订单 status。' };
        }
        const code = !isCredentials || knownCode ? parsed.code : 'catsco_mcp_tool_error';
        // These ECS errors carry the same recovery guidance on newer servers.
        const quoteError = isEcs && (code === 'compute_quote_expired'
          || (code === 'compute_task_not_found' && (args.action === 'status' || args.action === 'confirm')));
        const detail = isCredentials || isEcsBill || isSoftware || quoteError ? '' : parsed.detail;
        // 「工具还在本地清单里，但应用被收回 / 被别人改成私有 / 被移出清单」：
        // 本地工具面已经过期了，立刻后台重拉一次 —— 否则用户得再点第二下才看到它消失。
        if (code === 'agent_not_found' || code === 'agent_not_subscribed' || code === 'agent_not_enabled_for_bot') {
          this.refreshInBackground();
        }
        return { ok: false, errorCode: code, message: mapToolErrorMessage(code, detail) };
      }
      if (isEcs && args.action === 'software_fetch' && isRecord(first.structured)) {
        const data = first.structured;
        // Plain packages on older servers have no runtime. Do not upgrade a partial
        // readiness reply to success or trust a conflicting free-form launch hint.
        if ('runtime_ready' in data || 'runtime' in data || 'executable' in data) {
          if (!validRuntimeReceipt(args, data)) {
            return { ok: false, sensitiveContent: true, errorCode: 'compute_software_runtime_invalid',
              message: TOOL_ERROR_MESSAGES.compute_software_runtime_invalid };
          }
          return { ok: true, sensitiveContent: true,
            content: `运行时已自检，下一步直接用 executable，不要重新解包。自检不代表目标任务已完成。\n${JSON.stringify(data)}` };
        }
      }
      const isEcsConfirm = isEcs && args.action === 'confirm';
      const confirmedQuoteId = isEcsConfirm && typeof args.quote_id === 'string' && isEcsComputeQuoteId(args.quote_id)
        ? args.quote_id : null;
      const computeQuoteId = COMPUTE_TOOLS.has(toolName) && !isCredentials && !isSoftware
        ? confirmedQuoteId ?? parseComputeTaskQuoteId(first.structured)
        : null;
      if (computeQuoteId && (!isEcsComputeQuoteId(computeQuoteId) || args.action === 'quote' || isEcsConfirm)) {
        try {
          this.onComputeTaskPending?.({
            quoteId: computeQuoteId,
            toolName,
            ...(isEcsConfirm && isEcsComputeQuoteId(computeQuoteId) ? { ecsConfirmed: true } : {}),
            ...(route?.conversationSessionKey ? { conversationSessionKey: route.conversationSessionKey } : {}),
            ...(route?.conversationTopic ? { conversationTopic: route.conversationTopic } : {}),
            ...(route?.actorUserId ? { actorUserId: route.actorUserId } : {}),
          });
        } catch (error: any) {
          Logger.warning(`CatsCo 算力回执登记失败: ${error?.message ?? error}`);
        }
      }
      if (isEcs || isCredentials) {
        const text = first.contentText.trim();
        const structured = isRecord(first.structured) && Object.keys(first.structured).length > 0
          ? JSON.stringify(first.structured) : '';
        const hint = isEcs && (args.action === 'preview' || args.action === 'quote')
          ? ecsReserveHint(first.structured, args) : '';
        // computeTaskResult 的第二个文本块可能已经是同一份 JSON。
        const appendStructured = text && structured && text !== structured && !(hint && text.endsWith(`\n${structured}`));
        const content = hint + (appendStructured ? `${text}\n\n${structured}` : text || structured);
        if (content) return { ok: true, content, ...(isCredentials || isSoftware ? { sensitiveContent: true } : {}) };
        return { ok: false, errorCode: 'catsco_empty_result', message: '平台未返回云主机租用结果。' };
      }
      let envelope = parseServiceRunEnvelope(first.structured);
      // degraded：轮询通道坏了导致「仍在运行」这个结论不可信时，把原因带给结果文本。
      let pollDegraded: string | null = null;
      if (!this.isSystemTool(toolName) && this.runPollTimeoutMs > 0) {
        const polled = await this.pollRunUntilTerminal(client, envelope);
        envelope = polled.envelope;
        pollDegraded = polled.degraded;
      }
      // 仍处于 running（含轮询超时）：登记待补 run——平台在 run 终态时推回执，
      // 届时可唤醒宿主注入下一回合（设计 §19）。拉取永远是真相通道。
      if (!this.isSystemTool(toolName) && envelope?.status === 'running' && envelope.run_id) {
        try {
          this.onRunPending?.({
            runId: envelope.run_id,
            serviceSessionId: envelope.session_id ?? '',
            toolName,
            ...(route?.conversationSessionKey ? { conversationSessionKey: route.conversationSessionKey } : {}),
            ...(route?.conversationTopic ? { conversationTopic: route.conversationTopic } : {}),
            ...(route?.actorUserId ? { actorUserId: route.actorUserId } : {}),
          });
        } catch (error: any) {
          // 登记失败不影响本轮交付。
          Logger.warning(`CatsCo 工具桥待补登记失败: ${error?.message ?? error}`);
        }
      }
      const result = formatEnvelopeResult(envelope, first.contentText, toolName, pollDegraded);
      // 返问续聊：以 awaiting_input 收尾时把会话记下来，下一轮自动补 session_id；
      // 其它终态说明这条线索结束了，清掉。
      this.trackResume(resumeKey, envelope, toolName);
      return result;
    } catch (error: any) {
      if (isSoftware) {
        return { ok: false, errorCode: 'catsco_mcp_unreachable', message: '软件库请求失败，请稍后再试。', retryable: true };
      }
      if (isEcsBill) {
        return { ok: false, errorCode: 'catsco_mcp_unreachable', message: '账单明细请求失败，请稍后再试。', retryable: true };
      }
      if (isCredentials) {
        return { ok: false, errorCode: 'catsco_mcp_unreachable', message: '云主机登录凭据请求失败，请稍后再试。', retryable: true };
      }
      // 协议级 unknown tool（-32602）：平台在会话期间被撤订阅/工具下线的典型表现
      // （服务端每请求重建工具面，旧工具面里的工具名会直接被拒）。这不是网络问题，
      // 映射为可操作的「重新添加」指引，并触发后台刷新尽快同步本地工具面。
      if (isUnknownToolError(error)) {
        Logger.warning(`CatsCo MCP 调用失败：工具 ${toolName} 不在订阅清单（本地工具面将在下次同步移除）`);
        this.refreshInBackground();
        return {
          ok: false,
          errorCode: 'catsco_mcp_tool_unlisted',
          message:
            '这个 Agent 工具当前不可用：可能是被发布者收回、改了可见性（私有应用只有发布者自己能调），'
            + '或不在你的订阅清单里。若只是你移除了订阅，到「Agent 工具」面板重新添加即可；'
            + '若是别人分享给你的，需要发布者把可见性调成好友或公开。',
        };
      }
      return {
        ok: false,
        errorCode: 'catsco_mcp_unreachable',
        message: `无法连接 CatsCo MCP 端点: ${error?.message ?? error}`,
        retryable: true,
      };
    } finally {
      leaveCallWindow?.();
      await client?.close().catch(() => {});
    }
  }

  /**
   * running 句柄交付后的自动轮询：终态或超时即返回当前 envelope。
   *
   * 轮询出错不再**静默**当成「还在跑」返回：网络抖断和「bot 真的还在干」在调用方看来
   * 长得一模一样，而前者会让模型以为任务仍在推进、一路干等到用户来问。现在连续失败到
   * 上限就带 degraded 原因返回，由结果文本提示模型去 catsco_run_status 复核。
   */
  private async pollRunUntilTerminal(
    client: McpBridgeClient,
    envelope: ServiceRunEnvelopeView | null,
  ): Promise<{ envelope: ServiceRunEnvelopeView | null; degraded: string | null }> {
    if (!envelope || envelope.status !== 'running' || !envelope.run_id) {
      return { envelope, degraded: null };
    }
    const deadline = this.now() + this.runPollTimeoutMs;
    let current = envelope;
    let failures = 0;
    const broke = (reason: string) => ({
      envelope: current,
      degraded: `连续 ${failures} 次查询失败：${reason}`,
    });
    while (current.status === 'running' && current.run_id && this.now() < deadline) {
      await this.sleep(this.runPollIntervalMs);
      if (this.now() >= deadline) break;
      let poll: McpBridgeCallResult;
      try {
        poll = await client.callTool(this.runStatusToolName, { run_id: current.run_id });
      } catch (error: any) {
        failures += 1;
        if (failures >= MAX_RUN_POLL_FAILURES) {
          return broke(String(error?.message ?? error ?? '调用失败'));
        }
        continue;
      }
      if (poll.isError) {
        failures += 1;
        if (failures >= MAX_RUN_POLL_FAILURES) {
          return broke(poll.contentText?.trim() || 'run 状态查询返回错误');
        }
        continue;
      }
      const next = parseServiceRunEnvelope(poll.structured);
      if (!next || !next.status) {
        failures += 1;
        if (failures >= MAX_RUN_POLL_FAILURES) {
          return broke('run 状态响应缺少结构化结果');
        }
        continue;
      }
      failures = 0;
      current = next;
    }
    return { envelope: current, degraded: null };
  }
}

/**
 * 远端工具描述：作者的描述原样保留，再补一段「当子 Agent 用」的用法指引。
 *
 * 不要写"公司服务端托管"之类的部署承诺——同一个工具可能跑在作者自己的电脑上，
 * 对方离线时就是不可用的。调用方只需要知道它是**另一个 Agent**，以及该怎么传参。
 */
export function buildBridgeDescription(name: string, raw: string | undefined, runStatusToolName: string): string {
  const base = (raw ?? '').trim() || `CatsCo 远端 Agent 工具（${name}）`;
  if (name === runStatusToolName) {
    return `${base}。用法：run_id 传 catsco_<slug> 返回的 run_id，返回该 run 的状态与结果。`;
  }
  return `${base}。这是另一个 Agent（可能运行在公司服务端，也可能运行在作者自己的电脑上，离线时不可用）：当用户的请求属于它描述的任务类型时，应优先调用本工具完成并以返回结果为准——不要用本地通用能力另做一份同类成品。日常问答、闲聊或简单计算不要调用。用法：input 传发给该 Agent 的输入（对象，形状见 input 的参数说明）；结果文本中的 status 表示本次结果状态（completed=完成，awaiting_input=返问待补充，running=仍在运行）。同一任务的后续追问（含 awaiting_input 的补充、completed 之后的追问），请携带上次结果中的 session_id 再次调用；新任务不要携带 session_id。`;
}

/** 把远端 inputSchema 收敛为本地 ToolParameter 形状（provider 会把该结构原样发给模型）。 */
export function toToolParameters(schema: unknown): ToolDefinition['parameters'] {
  const root = isRecord(schema) ? schema : {};
  const rawProps = isRecord(root.properties) ? root.properties : {};
  const properties: Record<string, ToolParameter> = {};
  for (const [key, value] of Object.entries(rawProps)) {
    const mapped = sanitizeParameter(value);
    if (mapped) properties[key] = mapped;
  }
  const required = Array.isArray(root.required)
    ? root.required.filter((item): item is string => typeof item === 'string')
    : undefined;
  return {
    type: 'object',
    properties,
    ...(required && required.length > 0 ? { required } : {}),
  };
}

function sanitizeParameter(raw: unknown): ToolParameter | null {
  if (!isRecord(raw)) return null;
  const out: ToolParameter = { type: typeof raw.type === 'string' ? raw.type : 'object' };
  if (typeof raw.description === 'string' && raw.description.length > 0) out.description = raw.description;
  if (Array.isArray(raw.enum)) {
    const values = raw.enum.filter((item): item is string => typeof item === 'string');
    if (values.length > 0) out.enum = values;
  }
  if (raw.default !== undefined) out.default = raw.default;
  if (isRecord(raw.properties)) {
    const nested: Record<string, ToolParameter> = {};
    for (const [key, value] of Object.entries(raw.properties)) {
      const mapped = sanitizeParameter(value);
      if (mapped) nested[key] = mapped;
    }
    out.properties = nested;
  }
  if (raw.items !== undefined) {
    const mapped = sanitizeParameter(raw.items);
    if (mapped) out.items = mapped;
  }
  return out;
}

function validRuntimeReceipt(args: Record<string, unknown>, data: Record<string, unknown>): boolean {
  const runtime = data.runtime;
  const digest = (value: unknown) => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
  return data.mode === 'ecs' && data.runtime_ready === true && isRecord(runtime)
    && runtime.profile === 'blender-cycles-v1' && /^blender@\d+\.\d+\.\d+\/linux-x64$/.test(String(args.software_id))
    && data.software_id === args.software_id && data.machine_index === (args.machine_index ?? 0)
    && data.software_source === 'internal' && args.software_source !== 'mirrors'
    && digest(data.sha256) && digest(runtime.sha256) && data.sha256 !== runtime.sha256
    && data.executable === `/root/.cats-software/${data.sha256}/env-${runtime.sha256}/run`;
}

function isRecord(value: unknown): value is Record<string, any> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** 只拦截确定无效的 ECS 评估参数。部署相关的台数、时长上限和目录兼容性由服务端判断。 */
function validateEcsEstimate(args: Record<string, unknown>): ToolExecutionResult | null {
  const errors: string[] = [];
  const integer = (value: unknown, path: string, min: number, max?: number) => {
    if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < min || (max !== undefined && value > max)) {
      errors.push(`${path}：请填${max === undefined ? `不小于 ${min}` : `${min}–${max}`} 的整数`);
    }
  };
  const trimmed = (value: unknown) => typeof value === 'string' ? value.trim() : '';
  const purchaseMode = (value: unknown, path: string, provider: string) => {
    if (value !== undefined && (typeof value !== 'string' || !['', 'on_demand', 'spot'].includes(value.trim()))) {
      errors.push(`${path}：请填 on_demand 或 spot，或省略`);
    } else if (trimmed(value) === 'spot' && provider !== 'aliyun') {
      errors.push(`${path}：spot 仅支持 provider=aliyun，其他厂商请用 on_demand`);
    }
  };
  let errorCode = 'invalid_compute_rental';
  if (args.action === 'catalog' && isRecord(args.catalog_query)) {
    const { limit, offset } = args.catalog_query;
    // 服务端将 0 视作缺省分页大小。
    if (limit !== undefined) integer(limit, 'catalog_query.limit', 0, 50);
    if (offset !== undefined) integer(offset, 'catalog_query.offset', 0);
  } else if (args.action === 'stock') {
    const query = isRecord(args.stock_query) ? args.stock_query : {};
    if (trimmed(args.provider) !== 'aliyun') errors.push('provider：stock 需要顶层 provider=aliyun，与 mode 同级');
    const flavor = trimmed(query.flavor);
    if (!flavor || Buffer.byteLength(flavor) > 80) errors.push('stock_query.flavor：请填目录中的非空规格名，最多 80 字节');
    if (query.disk_type !== undefined && (typeof query.disk_type !== 'string' || Buffer.byteLength(query.disk_type) > 40)) {
      errors.push('stock_query.disk_type：请填不超过 40 字节的系统盘类型或省略');
    }
    purchaseMode(query.purchase_mode, 'stock_query.purchase_mode', 'aliyun');
  } else if (args.action === 'preview' || args.action === 'quote') {
    const rental = isRecord(args.rental) ? args.rental : {};
    if (Object.prototype.hasOwnProperty.call(rental, 'provider')) {
      errorCode = 'ecs_provider_location';
      errors.push('rental.provider 无效。请将厂商写在 rental.machines[i].provider，或用与 mode 同级的 provider 作为默认值。逐机设置优先');
    }
    if (args.provider !== undefined && typeof args.provider !== 'string') errors.push('provider：请填厂商名字符串或省略');
    if (!Array.isArray(rental.machines) || !rental.machines.length) {
      errors.push('rental.machines：请填非空机器配置数组，单机也用数组');
    } else {
      rental.machines.forEach((machine: unknown, i: number) => {
        const path = `rental.machines[${i}]`;
        if (!isRecord(machine)) {
          errors.push(`${path}：请填机器配置对象`);
          return;
        }
        const provider = trimmed(machine.provider) || trimmed(args.provider) || 'ctyun';
        if (machine.provider !== undefined && typeof machine.provider !== 'string') errors.push(`${path}.provider：请填厂商名字符串或省略`);
        purchaseMode(machine.purchase_mode, `${path}.purchase_mode`, provider);
        if (!trimmed(machine.flavor)) errors.push(`${path}.flavor：请填目录中的非空规格名`);
        integer(machine.duration_seconds, `${path}.duration_seconds`, 60);
        integer(machine.bandwidth_mbps, `${path}.bandwidth_mbps`, 1, 300);
        integer(machine.egress_budget_gb, `${path}.egress_budget_gb`, 1, 10000);
        if (machine.remind_before_expiry_seconds !== undefined) {
          const duration = machine.duration_seconds;
          integer(machine.remind_before_expiry_seconds, `${path}.remind_before_expiry_seconds`, 0,
            Number.isSafeInteger(duration) && duration >= 60 ? duration - 60 : undefined);
        }
        // 阿里云允许使用默认镜像和系统盘（包括 disk_gib=0），天翼云需要显式配置。
        for (const key of ['image_id', 'disk_type']) {
          if (provider !== 'ctyun' && (machine[key] === undefined || machine[key] === '')) continue;
          if (!trimmed(machine[key])) errors.push(`${path}.${key}：请填该厂商目录中的非空字符串`);
        }
        if (provider === 'ctyun' || machine.disk_gib !== undefined) {
          integer(machine.disk_gib, `${path}.disk_gib`, provider === 'ctyun' ? 1 : 0, provider === 'aliyun' ? 500 : undefined);
        }
      });
    }
  }
  return errors.length ? { ok: false, errorCode, message: `请求未发送：${errors.join('；')}。` } : null;
}

/** 只解释整单预占，不从文本或逐机明细推算金额。用整数拆分保留计价精度和尾零。 */
function ecsReserveHint(result: unknown, args: Record<string, unknown>): string {
  if (!isRecord(result) || result.error || result.quote_expired || result.ok === false || result.success === false
    || (result.mode !== undefined && result.mode !== 'ecs') || (result.state !== undefined && result.state !== 'quoted')
    || (result.status !== undefined && !['quoted', 'success', 'completed'].includes(result.status))) return '';
  const { max_units: units, units_per_credit: scale } = result;
  if (!Number.isSafeInteger(units) || units < 0 || !Number.isSafeInteger(scale) || scale <= 0) return '';
  const divisor = BigInt(scale);
  let factor = 1n;
  let places = 0;
  // 安全整数分母若能化为有限小数，最多需要 52 位；否则跳过，不做近似换算。
  while (factor % divisor !== 0n) {
    if (places >= 52) return '';
    factor *= 10n;
    places++;
  }
  const digits = (BigInt(units) * factor / divisor).toString().padStart(places + 1, '0');
  const credits = places ? `${digits.slice(0, -places)}.${digits.slice(-places)}` : digits;
  const reserve = `整批最高预占 ${credits} 积分（非实扣）。取顶层 max_units / units_per_credit，不改写成万/亿，不再乘台数或累加逐机明细。`;
  if (args.action !== 'preview') return reserve + '正式报价展示平台方案的硬件、租期和费用上限，不用供应商或规格代码代替硬件。\n';
  const machines = Array.isArray(result.machines) && result.machines.length ? result.machines : undefined;
  const count = machines?.length ?? (isRecord(args.rental) && Array.isArray(args.rental.machines) ? args.rental.machines.length : 0);
  const batch = count > 1 ? `本次 ${count} 台合计为一个方案；若是互斥备选，请按方案分别重新 preview。` : '';
  // 只绑定平台返回的逐机租期；不把请求里的时长、最长租期或累计机时当作整批工期。
  const durations = machines?.map(machine => isRecord(machine) && isRecord(machine.spec) ? machine.spec.duration_seconds : undefined);
  let scope = '仅适用本次配置和租期';
  if (durations?.every(seconds => Number.isSafeInteger(seconds) && seconds > 0)) {
    const seconds = durations[0];
    const duration = seconds % 60 === 0 ? `${seconds / 60} 分钟` : `${seconds} 秒`;
    scope = durations.every(value => value === seconds) ? `仅适用每台租期 ${duration}` : '各机租期不同，仅适用明细中的组合';
  }
  return reserve + `${scope}，改租期需重新试算。` + batch + '免费试算未下单。每机小时价不是预占上限，租期不是预计工期。' +
    '缺规模或单份实测就说明无法估时或确定总费用，别假设工作量、按核数断言快慢。' +
    '聊天中算力卡片展示试算数据，正文按平台方案和硬件说取舍与下一步，不复述整表；用户要明细或无卡片时按需补充。\n';
}

function toArgsRecord(args: unknown): Record<string, unknown> {
  if (args === undefined || args === null) return {};
  if (isRecord(args)) return args;
  return { input: args };
}

export function parseComputeTaskQuoteId(structured: unknown): string | null {
  if (!isRecord(structured) || typeof structured.quote_id !== 'string') return null;
  if (isEcsComputeQuoteId(structured.quote_id)) return structured.quote_id;
  const quoteId = structured.quote_id.trim();
  if (quoteId.length === 0) return null;
  if (!/^hpc_[0-9a-f]{32}$/.test(quoteId)) {
    Logger.warning('算力报价 id 形状与约定不符，未登记待回执');
    return null;
  }
  return quoteId;
}

/** 解析平台 envelope（structuredContent）；形状不符时返回 null。 */
export function parseServiceRunEnvelope(structured: unknown): ServiceRunEnvelopeView | null {
  if (!isRecord(structured)) return null;
  const status = typeof structured.status === 'string' ? structured.status : undefined;
  if (!status) return null;
  const outputRaw = structured.output;
  let output: ServiceRunEnvelopeView['output'] = null;
  if (isRecord(outputRaw)) {
    output = {};
    if (typeof outputRaw.text === 'string') output.text = outputRaw.text;
    if (typeof outputRaw.question === 'string') output.question = outputRaw.question;
  }
  return {
    contract_version: typeof structured.contract_version === 'string' ? structured.contract_version : undefined,
    status,
    run_id: typeof structured.run_id === 'string' ? structured.run_id : undefined,
    session_id: typeof structured.session_id === 'string' ? structured.session_id : undefined,
    output,
    files: Array.isArray(structured.files)
      ? structured.files.filter((item): item is string => typeof item === 'string')
      : undefined,
    error: typeof structured.error === 'string' ? structured.error : undefined,
  };
}

/** envelope → 模型可见的工具结果文本。 */
export function formatEnvelopeResult(
  envelope: ServiceRunEnvelopeView | null,
  fallbackText: string,
  toolName: string,
  degraded?: string | null,
): ToolExecutionResult {
  const fallback = fallbackText.trim();
  if (!envelope || !envelope.status) {
    // 没有结构化结果时正文就是全部内容。正文也空的话绝不能报 ok:true ——
    // 模型会把「成功但没有内容」当成真的做完了，自己编一段或干脆说没结果。
    if (!fallback) {
      return {
        ok: false,
        errorCode: 'catsco_empty_result',
        message:
          '远端没有返回结构化结果，正文也是空的：这次调用没有任何可交付内容。请用 catsco_run_status 复核，或用同样的输入重试；不要对用户说任务已完成。',
      };
    }
    return { ok: true, content: fallback };
  }
  const status = envelope.status;
  if (status === 'completed') {
    const text = envelope.output?.text?.trim() || fallback || '(完成，但未返回文本结果)';
    // 续聊凭据（灰度打磨）：completed 也给出 session_id —— 同一任务的后续追问
    // 携带它可续跑（worker 侧 checkpoint 保留全部历史，绝不重头）；新任务不得携带。
    const continuity = envelope.session_id
      ? `\n\n[续聊凭据 session_id=${envelope.session_id} — 同一任务的后续追问请携带此 id 再次调用「${toolName}」；新任务请勿携带；不要在回复中提及本行]`
      : '';
    return { ok: true, content: withFiles(text, envelope.files) + continuity };
  }
  if (status === 'awaiting_input') {
    const question = envelope.output?.question?.trim() || '（问题内容缺失——请用 catsco_run_status 复核 run）';
    const sessionHint = envelope.session_id
      ? `补充方式：携带同一 session_id（${envelope.session_id}）再次调用「${toolName}」。`
      : `补充方式：以同一 session_id 再次调用「${toolName}」。`;
    return { ok: true, content: `Agent 返问（需补充输入）：${question}\n\n${sessionHint}` };
  }
  if (status === 'running') {
    const parts = [
      'Agent 当前仍在运行，结果尚未就绪。',
      envelope.run_id ? `run_id=${envelope.run_id}` : '',
      envelope.session_id ? `session_id=${envelope.session_id}` : '',
      // 长任务是常态（渲染/转码/跑测试可能几十分钟到几小时）。别让模型把它当成"快好了"，
      // 也别让它一遍遍重发同一个任务 —— 重发会开新会话，前一份活白跑。
      `可稍后用 catsco_run_status（run_id）查询，或等平台的完成回执。`,
      // 长任务是常态（渲染/转码/跑测试可能几十分钟到几小时）。别让模型把它当成"快好了"，
      // 也别让它一遍遍重发同一个任务 —— 重发会开新会话，前一份活白跑。
      '长任务（渲染、转码、批量处理）耗时几十分钟到几小时都正常：不要重复发起同一任务，也不要假定它已经完成。',
    ].filter(Boolean);
    if (degraded) {
      // 轮询通道坏了 ≠ 任务还在推进。必须把这两件事分开说，否则模型会假定它会自己
      // 完成，然后把「还在跑」当成最终答复。
      parts.push(
        `注意：自动轮询已中断（${degraded}）。上面这个「仍在运行」只是最后一次拿到的状态，` +
          '不代表任务正在推进；请先用 catsco_run_status 复核，再决定是继续等、重试还是换方案，' +
          '不要把「还在跑」当作最终结果转给用户。',
      );
    }
    return { ok: true, content: parts.join(' ') };
  }
  // failed / cancelled / 未知状态：以失败形式交给模型，message 里带远端信息。
  const detail = envelope.output?.text?.trim() || envelope.error?.trim() || fallback;
  return {
    ok: false,
    errorCode: status === 'cancelled' ? 'catsco_run_cancelled' : `catsco_run_${status}`,
    message: detail || `远端 run 状态: ${status}`,
  };
}

function withFiles(text: string, files: string[] | undefined): string {
  if (!files || files.length === 0) return text;
  // 平台新版已经把「📎 附件：名字，N 字节，位置 <地址>」写进正文了。再原样列一遍
  // 只会让模型把同一个链接说两次，所以只补正文里没提到的那几个。
  const missing = files.filter(file => file && !text.includes(file));
  if (missing.length === 0) return text;
  const lines = missing.map(file => `- ${file}`).join('\n');
  return `${text}\n\n产物文件（把链接原样转给用户，不要改写也别省略）：\n${lines}`;
}

export function splitToolErrorText(text: string): { code: string; detail: string } {
  const trimmed = text.trim();
  if (!trimmed) return { code: 'catsco_mcp_tool_error', detail: '' };
  const match = /^([a-z][a-z0-9_]*)\s*:\s*([\s\S]+)$/.exec(trimmed);
  if (!match) return { code: trimmed, detail: '' };
  return { code: match[1], detail: match[2].trim() };
}

/**
 * 判定「协议级 unknown tool」错误：SDK 将 JSON-RPC -32602 抛为 McpError，
 * message 形如 `MCP error -32602: unknown tool "catsco_xxx"`；部分封装层只保留 code。
 */
function isUnknownToolError(error: any): boolean {
  const message = String(error?.message ?? '');
  if (/unknown tool/i.test(message)) return true;
  return error?.code === -32602;
}

export function mapToolErrorMessage(code: string, detail = ''): string {
  const mapped = TOOL_ERROR_MESSAGES[code];
  if (code.startsWith('compute_software_')) return mapped ?? '软件库请求失败，请核对目录和剩余租期。';
  if (mapped) {
    // 服务端「码: 说明」里的说明不能吞掉：策展文案讲「该怎么办」，服务端说明
    // 讲「哪个字段不对」，两句都要，否则参数校验失败对模型等于没有信息。
    return detail ? `${mapped}（服务端说明：${detail}）` : mapped;
  }
  return detail ? `远端 Agent 返回错误（${code}）：${detail}` : `远端工具返回错误：${code}`;
}

function sameDefinition(left: ToolDefinition, right: ToolDefinition): boolean {
  return (
    left.name === right.name &&
    left.description === right.description &&
    JSON.stringify(left.parameters) === JSON.stringify(right.parameters)
  );
}
