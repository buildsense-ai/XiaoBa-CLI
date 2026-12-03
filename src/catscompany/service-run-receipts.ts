import { Logger } from '../utils/logger';
import { PathResolver } from '../utils/path-resolver';
import { FileReceiptEntryStore, type ReceiptEntryStore } from './receipt-store';

/**
 * 服务 run 回执路由（设计 §19 / 平台 catsco.service-run-receipt.v1）。
 *
 * 背景：MCP 工具调用可能超过同步等待窗口（平台返回 running 句柄），宿主在
 * `CatsCoMcpToolBridge.onRunPending` 里把 run 登记到本路由；平台在 run 终态时
 * 通过 WS 推送回执（至少一次投递 + receipt_id 幂等），本路由据此找出它属于哪个
 * 会话（sessionKey / topic / 调用它的工具），让宿主唤醒下一回合。
 *
 * 关键约束：
 * - **进程级单例**：桥接在 runtime-factory 创建，WS 客户端在 CatsCompany 服务里，
 *   两者不在同一对象树上 —— 共享本模块导出的单例。
 * - **幂等**：receipt_id 24h 内只消费一次（平台可能重投）；run_id 一次只被登记一次。
 * - **有界**：条目与去重表都有 TTL + 上限，不会无限增长。
 * - **认领不删除**：回执到手但模型回合还没跑完时登记留在磁盘上（`claimed`），
 *   进程重启后能补说一次；回合真的跑完才由 `complete()` 删掉。
 */
export interface PendingServiceRun {
  runId: string;
  serviceSessionId: string;
  toolName: string;
  /** 本机会话 key（= executionScope.sessionKey，消息队列的键）。 */
  conversationSessionKey?: string;
  /** 平台 topic（p2p_xxx / grp_xxx）。 */
  conversationTopic?: string;
  /** 触发本次调用的真人 uid（唤醒回合时的 senderId）。 */
  actorUserId?: string;
  trackedAt: number;
  /** 回执已认领、模型回合还没跑完（回执本体一起落盘，供重启后重放）。 */
  claimed?: ServiceRunClaim;
}

export interface ServiceRunClaim {
  receipt: ServiceRunReceipt;
  claimedAt: number;
}

export interface ServiceRunReceipt {
  contract_version?: string;
  receipt_id?: string;
  run_id?: string;
  session_id?: string;
  status?: string;
  question?: string;
  error?: string;
  created_at?: string;
}

export interface ConsumedServiceRunReceipt {
  receipt: ServiceRunReceipt;
  run: PendingServiceRun;
}

/** 服务回执登记的持久化接口（一条一个文件，见 receipt-store.ts）。 */
export type PendingServiceRunStore = ReceiptEntryStore<PendingServiceRun>;

export class FilePendingServiceRunStore extends FileReceiptEntryStore<PendingServiceRun> {
  constructor(dir?: string) {
    super(
      dir || PathResolver.getDataPath('catscompany-service-run-receipts', 'pending'),
      entry => entry.runId,
      '服务回执登记',
    );
  }
}

const DEFAULT_RECEIPT_TTL_MS = 24 * 60 * 60 * 1000;
const DEFAULT_MAX_ENTRIES = 4096;

export class ServiceRunReceiptRouter {
  private readonly pending = new Map<string, PendingServiceRun>();
  private readonly seenReceipts = new Map<string, number>();
  private store: PendingServiceRunStore | null = null;
  private loaded = false;

  constructor(
    private readonly ttlMs = DEFAULT_RECEIPT_TTL_MS,
    private readonly maxEntries = DEFAULT_MAX_ENTRIES,
    private readonly now: () => number = Date.now,
    private readonly storeFactory: () => PendingServiceRunStore | null = () => null,
  ) {}

  /**
   * 首次使用时把磁盘上的登记读回来（过期条目在这里丢弃，顺手删文件）。
   *
   * 载入失败一律降级成纯内存：回执路由不能因为一个状态文件读不出来就拒绝工作。
   */
  private ensureLoaded(): void {
    if (this.loaded) return;
    this.loaded = true;
    try {
      this.store = this.storeFactory();
    } catch (err: any) {
      Logger.warning(`[ServiceRunReceipt] 回执登记持久化不可用: ${err?.message || err}`);
      this.store = null;
    }
    if (!this.store) return;
    const now = this.now();
    let restored = 0;
    for (const entry of this.store.load()) {
      if (!entry || typeof entry.runId !== 'string' || entry.runId.length === 0) continue;
      if (typeof entry.trackedAt !== 'number' || now - entry.trackedAt >= this.ttlMs) {
        this.store.remove(entry.runId);
        continue;
      }
      if (this.pending.size >= this.maxEntries) break;
      this.pending.set(entry.runId, entry);
      restored += 1;
    }
    if (restored > 0) {
      Logger.info(`[ServiceRunReceipt] 载入 ${restored} 条服务回执登记（重启前登记的 run）`);
    }
  }

  private persist(entry: PendingServiceRun): void {
    this.store?.upsert(entry);
  }

  private forget(runId: string): void {
    this.store?.remove(runId);
  }

  /** 登记一个「已放弃轮询、等平台回执」的 run（同 run 重复登记只保留最新一条）。 */
  track(info: {
    runId: string;
    serviceSessionId?: string;
    toolName?: string;
    conversationSessionKey?: string;
    conversationTopic?: string;
    actorUserId?: string;
  }): void {
    const runId = String(info.runId || '').trim();
    if (!runId) return;
    this.ensureLoaded();
    this.prune();
    const entry: PendingServiceRun = {
      runId,
      serviceSessionId: info.serviceSessionId ?? '',
      toolName: info.toolName ?? '',
      ...(info.conversationSessionKey ? { conversationSessionKey: info.conversationSessionKey } : {}),
      ...(info.conversationTopic ? { conversationTopic: info.conversationTopic } : {}),
      ...(info.actorUserId ? { actorUserId: info.actorUserId } : {}),
      trackedAt: this.now(),
    };
    this.pending.set(runId, entry);
    this.persist(entry);
    while (this.pending.size > this.maxEntries) {
      const oldest = this.pending.keys().next().value as string | undefined;
      if (oldest === undefined) break;
      this.pending.delete(oldest);
      this.forget(oldest);
    }
  }

  /**
   * 认领一条回执：命中未过期且未被认领的登记项，标记 claimed 并写回磁盘。
   *
   * 重复 receipt_id / 未登记的 run / 已认领过的 run → null。认领后登记留在磁盘上，
   * 直到 `complete()`；这是崩溃后能补说的前提。
   */
  consume(receipt: ServiceRunReceipt | null | undefined): ConsumedServiceRunReceipt | null {
    if (!receipt) return null;
    const receiptId = String(receipt.receipt_id || '').trim();
    const runId = String(receipt.run_id || '').trim();
    if (!runId) return null;
    this.ensureLoaded();
    const now = this.now();
    this.prune(now);

    if (receiptId) {
      const seenAt = this.seenReceipts.get(receiptId);
      if (seenAt !== undefined && now - seenAt < this.ttlMs) return null;
      this.seenReceipts.set(receiptId, now);
    }

    const run = this.pending.get(runId);
    if (!run || run.claimed) return null;
    run.claimed = { receipt, claimedAt: now };
    this.persist(run);
    return { receipt, run };
  }

  /** 这条回执的回合已经跑完（不论成败），删除登记。 */
  complete(runId: string): void {
    const key = String(runId || '').trim();
    if (!key) return;
    this.pending.delete(key);
    this.forget(key);
  }

  /** 已认领但没跑完的登记（按认领时间升序），供启动时补说结果。 */
  claimedTasks(): ConsumedServiceRunReceipt[] {
    this.ensureLoaded();
    this.prune();
    return [...this.pending.values()]
      .filter((entry): entry is PendingServiceRun & { claimed: ServiceRunClaim } => !!entry.claimed)
      .sort((a, b) => a.claimed.claimedAt - b.claimed.claimedAt)
      .map(entry => ({ receipt: entry.claimed.receipt, run: entry }));
  }

  /** 待唤醒 run 数（诊断）。 */
  get pendingCount(): number {
    this.ensureLoaded();
    this.prune();
    return this.pending.size;
  }

  /** 测试用：清空内存状态（不动磁盘，避免误删真实登记）。 */
  reset(): void {
    this.pending.clear();
    this.seenReceipts.clear();
  }

  private prune(now = this.now()): void {
    for (const [runId, entry] of this.pending) {
      if (now - entry.trackedAt >= this.ttlMs) {
        this.pending.delete(runId);
        this.forget(runId);
      }
    }
    for (const [receiptId, seenAt] of this.seenReceipts) {
      if (now - seenAt >= this.ttlMs) this.seenReceipts.delete(receiptId);
    }
    while (this.seenReceipts.size > this.maxEntries) {
      const oldest = this.seenReceipts.keys().next().value as string | undefined;
      if (oldest === undefined) break;
      this.seenReceipts.delete(oldest);
    }
  }
}

/** 进程级单例（桥接与 CatsCompany 服务共用）。 */
export const serviceRunReceiptRouter = new ServiceRunReceiptRouter(
  DEFAULT_RECEIPT_TTL_MS,
  DEFAULT_MAX_ENTRIES,
  Date.now,
  () => new FilePendingServiceRunStore(),
);

/**
 * 把回执渲染成「唤醒回合」的提示文本。
 * 明确标注这是后台任务结果，避免模型把它当成新的用户诉求。
 */
export function buildServiceRunReceiptPrompt(consumed: ConsumedServiceRunReceipt): string {
  const { receipt, run } = consumed;
  const status = String(receipt.status || 'unknown');
  const tool = run.toolName || 'catsco_agent';
  const head = `（后台任务回执：工具 ${tool}，run ${run.runId}，状态 ${status}）`;
  if (status === 'completed') {
    // 回执只带状态，不带结果正文（平台 §生命周期回执：payload 里只有 status/question/error）。
    // 早先这里写「结果如下：」后面却什么都没有，模型会照着编一段总结。
    return `${head}\n后台任务已经完成，但回执里没有结果正文。` +
      `请调用 catsco_run_status（run_id 用上面的 ${run.runId}）取回结果，再向用户简要说明结论。`;
  }
  if (status === 'awaiting_input') {
    const question = String(receipt.question || '').trim();
    return `${head}\n后台任务需要用户补充信息：${question || '（对方未给出具体问题）'}\n请把这个问题转述给用户。`;
  }
  if (status === 'failed') {
    return `${head}\n后台任务失败：${String(receipt.error || '未知原因')}\n请告知用户失败原因，并给出是否重试的建议。`;
  }
  return `${head}\n请结合该状态向用户说明当前进展。`;
}

const SERVICE_RUN_STATUS_TEXT: Record<string, string> = {
  completed: '已完成',
  awaiting_input: '需要你补充信息',
  failed: '失败',
  cancelled: '已取消',
  canceled: '已取消',
};

/** 状态的中英对照标签，用户可读。 */
export function serviceRunStatusLabel(status: string): string {
  return SERVICE_RUN_STATUS_TEXT[status] ? `${SERVICE_RUN_STATUS_TEXT[status]}（${status}）` : status;
}

/**
 * 用户可读的回执摘要：会话处于暂停态、或回合被占用时直接投递。
 *
 * 和算力回执不同，服务 run 的终态正文不在回执里，摘要只能给状态和错误；
 * 绝不能把 buildServiceRunReceiptPrompt 的模型指令原文发给用户。
 */
export function buildServiceRunReceiptSummary(consumed: ConsumedServiceRunReceipt): string {
  const { receipt, run } = consumed;
  const status = String(receipt.status || 'unknown').trim() || 'unknown';
  const lines: string[] = [`后台任务结束：${serviceRunStatusLabel(status)}（run ${run.runId}）。`];
  const question = String(receipt.question || '').trim();
  if (question) lines.push(`需要你补充：${question.length > 500 ? `${question.slice(0, 500)}…` : question}`);
  const error = String(receipt.error || '').trim();
  if (error) lines.push(`错误：${error.length > 500 ? `${error.slice(0, 500)}…` : error}`);
  if (status === 'completed') {
    lines.push('回执不包含结果正文，恢复会话后我可以把结果取回来。');
  }
  lines.push('会话现在是暂停状态，原任务没有被唤醒。要继续的话，恢复会话后再问我。');
  return lines.join('\n');
}

/** 会话没被暂停、但这一轮被告知「忙碌」时用的摘要：去掉「暂停」那句。 */
export function buildServiceRunReceiptBusySummary(consumed: ConsumedServiceRunReceipt): string {
  const lines = buildServiceRunReceiptSummary(consumed)
    .split('\n')
    .filter(line => !line.includes('恢复会话后再问我'));
  lines.push('原任务这一轮没被唤醒（会话正忙）。要看结果的话，直接问我。');
  return lines.join('\n');
}
