import * as fs from 'fs';
import * as path from 'path';
import { Logger } from '../utils/logger';
import { PathResolver } from '../utils/path-resolver';

/**
 * Cats HPC 后台任务回执路由。
 *
 * 算力报价不是 service_run，因此单独按 quote_id 关联原对话。平台在资源释放、
 * 实际计量和积分结算完成后投递一次终态回执，客户端据此唤醒原 Agent。
 */
export interface PendingComputeTask {
  quoteId: string;
  toolName: string;
  conversationSessionKey?: string;
  conversationTopic?: string;
  actorUserId?: string;
  trackedAt: number;
  /**
   * 回执已认领、模型回合还没跑完。
   *
   * 认领后不立刻删登记，而是连同回执一起留在磁盘上：进程在这一步之后崩溃，
   * 重启时 `claimedTasks()` 能把「结果已经到手、话还没说出去」的回执补说一次。
   * 回合真的跑完（不论成败）才由 `complete()` 删除。
   */
  claimed?: ComputeTaskClaim;
}

export interface ComputeTaskClaim {
  receipt: ComputeTaskReceipt;
  claimedAt: number;
}

export interface ComputeTaskReceipt {
  contract_version?: string;
  receipt_id?: string;
  quote_id?: string;
  status?: string;
  state?: string;
  charged_units?: number;
  progress?: unknown;
  error?: string;
  created_at?: string;
}

export interface ConsumedComputeTaskReceipt {
  receipt: ComputeTaskReceipt;
  task: PendingComputeTask;
}

/**
 * 待回执登记的持久化接口。
 *
 * 登记只活在内存里时，进程在「报价之后、回执之前」重启，就会把回执当成未登记丢掉，
 * 只在日志里留一行「忽略算力回执」。落盘让重启后仍能认领；过期条目加载时直接丢弃。
 *
 * 接口按「一条一个文件」设计（upsert/remove 单条），这样同一台机器上多个 bot 进程
 * 共用一个 data 目录也不会互相覆盖对方的登记。
 */
export interface PendingComputeTaskStore {
  load(): PendingComputeTask[];
  upsert(entry: PendingComputeTask): void;
  remove(quoteId: string): void;
}

const PENDING_STATE_VERSION = 1;

/** 把 quote_id 收敛成安全文件名（平台给的是 `hpc_<hex>`，这里只做兜底）。 */
function pendingFileName(quoteId: string): string {
  return `${quoteId.replace(/[^A-Za-z0-9_-]/g, '_').slice(0, 120)}.json`;
}

export class FilePendingComputeTaskStore implements PendingComputeTaskStore {
  private readonly dir: string;

  constructor(dir?: string) {
    this.dir = dir || PathResolver.getDataPath('catscompany-compute-receipts', 'pending');
  }

  load(): PendingComputeTask[] {
    let names: string[];
    try {
      names = fs.readdirSync(this.dir);
    } catch (err: any) {
      if (err?.code !== 'ENOENT') {
        Logger.warning(`[ComputeReceipt] 读取待回执登记目录失败: ${err?.message || err}`);
      }
      return [];
    }
    const entries: PendingComputeTask[] = [];
    for (const name of names) {
      if (!name.endsWith('.json')) continue;
      try {
        const parsed = JSON.parse(fs.readFileSync(path.join(this.dir, name), 'utf8')) as {
          version?: number;
          entry?: PendingComputeTask;
        };
        if (parsed?.version !== PENDING_STATE_VERSION) continue;
        const entry = parsed.entry;
        if (!entry || typeof entry.quoteId !== 'string' || entry.quoteId.length === 0) continue;
        entries.push(entry);
      } catch (err: any) {
        Logger.warning(`[ComputeReceipt] 读取待回执登记失败: ${name} ${err?.message || err}`);
      }
    }
    return entries;
  }

  upsert(entry: PendingComputeTask): void {
    try {
      fs.mkdirSync(this.dir, { recursive: true });
      const file = path.join(this.dir, pendingFileName(entry.quoteId));
      const tmp = `${file}.tmp-${process.pid}`;
      fs.writeFileSync(tmp, JSON.stringify({ version: PENDING_STATE_VERSION, entry }), 'utf8');
      fs.renameSync(tmp, file);
    } catch (err: any) {
      Logger.warning(`[ComputeReceipt] 写入待回执登记失败: ${err?.message || err}`);
    }
  }

  remove(quoteId: string): void {
    try {
      fs.unlinkSync(path.join(this.dir, pendingFileName(quoteId)));
    } catch (err: any) {
      if (err?.code !== 'ENOENT') {
        Logger.warning(`[ComputeReceipt] 删除待回执登记失败: ${err?.message || err}`);
      }
    }
  }
}

const DEFAULT_RECEIPT_TTL_MS = 24 * 60 * 60 * 1000;
const DEFAULT_MAX_ENTRIES = 4096;

export class ComputeTaskReceiptRouter {
  private readonly pending = new Map<string, PendingComputeTask>();
  private readonly seenReceipts = new Map<string, number>();
  private store: PendingComputeTaskStore | null = null;
  private loaded = false;

  constructor(
    private readonly ttlMs = DEFAULT_RECEIPT_TTL_MS,
    private readonly maxEntries = DEFAULT_MAX_ENTRIES,
    private readonly now: () => number = Date.now,
    private readonly storeFactory: () => PendingComputeTaskStore | null = () => null,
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
      Logger.warning(`[ComputeReceipt] 待回执登记持久化不可用: ${err?.message || err}`);
      this.store = null;
    }
    if (!this.store) return;
    const now = this.now();
    let restored = 0;
    for (const entry of this.store.load()) {
      if (!entry || typeof entry.quoteId !== 'string' || entry.quoteId.length === 0) continue;
      if (typeof entry.trackedAt !== 'number' || now - entry.trackedAt >= this.ttlMs) {
        this.store.remove(entry.quoteId);
        continue;
      }
      if (this.pending.size >= this.maxEntries) break;
      this.pending.set(entry.quoteId, entry);
      restored += 1;
    }
    if (restored > 0) {
      Logger.info(`[ComputeReceipt] 载入 ${restored} 条待回执登记（重启前登记的报价）`);
    }
  }

  /** 写回一条登记；失败只告警，不影响回执投递。 */
  private persist(entry: PendingComputeTask): void {
    this.store?.upsert(entry);
  }

  /** 从磁盘删掉一条登记（内存由调用方处理）。 */
  private forget(quoteId: string): void {
    this.store?.remove(quoteId);
  }

  track(info: {
    quoteId: string;
    toolName?: string;
    conversationSessionKey?: string;
    conversationTopic?: string;
    actorUserId?: string;
  }): void {
    const quoteId = String(info.quoteId || '').trim();
    if (!quoteId) return;
    this.ensureLoaded();
    this.prune();
    const entry: PendingComputeTask = {
      quoteId,
      toolName: info.toolName ?? 'catsco_compute',
      ...(info.conversationSessionKey ? { conversationSessionKey: info.conversationSessionKey } : {}),
      ...(info.conversationTopic ? { conversationTopic: info.conversationTopic } : {}),
      ...(info.actorUserId ? { actorUserId: info.actorUserId } : {}),
      trackedAt: this.now(),
    };
    this.pending.set(quoteId, entry);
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
   * 重复 receipt_id、未登记的 quote、已经认领过的 quote 一律返回 null。
   * 认领后登记留在磁盘上，直到 `complete()`；这是崩溃后能补说的前提。
   */
  consume(receipt: ComputeTaskReceipt | null | undefined): ConsumedComputeTaskReceipt | null {
    if (!receipt) return null;
    const receiptId = String(receipt.receipt_id || '').trim();
    const quoteId = String(receipt.quote_id || '').trim();
    if (!quoteId) return null;
    this.ensureLoaded();
    const now = this.now();
    this.prune(now);
    if (receiptId) {
      const seenAt = this.seenReceipts.get(receiptId);
      if (seenAt !== undefined && now - seenAt < this.ttlMs) return null;
      this.seenReceipts.set(receiptId, now);
    }
    const task = this.pending.get(quoteId);
    if (!task || task.claimed) return null;
    task.claimed = { receipt, claimedAt: now };
    this.persist(task);
    return { receipt, task };
  }

  /**
   * 这条回执的回合已经跑完（不论成败、是否真的回复了用户），删除登记。
   *
   * 回合没跑完就不要调用：留着才能在重启后重放。
   */
  complete(quoteId: string): void {
    const key = String(quoteId || '').trim();
    if (!key) return;
    this.pending.delete(key);
    this.forget(key);
  }

  /** 已认领但没跑完的登记（按认领时间升序），供启动时补说结果。 */
  claimedTasks(): ConsumedComputeTaskReceipt[] {
    this.ensureLoaded();
    this.prune();
    return [...this.pending.values()]
      .filter((entry): entry is PendingComputeTask & { claimed: ComputeTaskClaim } => !!entry.claimed)
      .sort((a, b) => a.claimed.claimedAt - b.claimed.claimedAt)
      .map(entry => ({ receipt: entry.claimed.receipt, task: entry }));
  }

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
    for (const [quoteId, entry] of this.pending) {
      if (now - entry.trackedAt >= this.ttlMs) {
        this.pending.delete(quoteId);
        this.forget(quoteId);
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

/**
 * 全局单例使用文件登记：进程重启后仍能认领重启前发出的报价回执。
 * 首次真正用到登记时才创建文件 store（懒加载），创建或读写失败自动降级为纯内存。
 */
export const computeTaskReceiptRouter = new ComputeTaskReceiptRouter(
  DEFAULT_RECEIPT_TTL_MS,
  DEFAULT_MAX_ENTRIES,
  Date.now,
  () => new FilePendingComputeTaskStore(),
);

export function buildComputeTaskReceiptPrompt(consumed: ConsumedComputeTaskReceipt): string {
  const { receipt, task } = consumed;
  const status = String(receipt.status || receipt.state || 'unknown');
  const evidence = JSON.stringify({
    quote_id: receipt.quote_id || task.quoteId,
    status,
    charged_units: receipt.charged_units,
    progress: receipt.progress,
    error: receipt.error,
  });
  return `（算力后台任务回执：工具 ${task.toolName}，quote_id ${task.quoteId}，状态 ${status}）\n` +
    `平台已经根据 Slurm 终态、资源释放证据和实际占用完成结算。完整回执：${evidence}\n` +
    (status === 'completed'
      ? '请把最终结果和实际扣费简要告知用户，然后结束当前回合。不要重复提交同一算力任务。'
      : '请把失败原因、资源回收状态和实际扣费简要告知用户，然后结束当前回合。不要重复提交同一算力任务。');
}

const RECEIPT_STATUS_TEXT: Record<string, string> = {
  completed: '已完成',
  failed: '失败',
  cancelled: '已取消',
  canceled: '已取消',
  expired: '已过期',
  timeout: '超时',
};

/** 从 progress 里取作业输出末尾（worker 只回传最后 4KB）。 */
export function readComputeTaskOutput(progress: unknown): string {
  if (!progress || typeof progress !== 'object') return '';
  const output = (progress as { output?: unknown }).output;
  return typeof output === 'string' ? output.trim() : '';
}

/** 状态的中英对照标签，用户可读。 */
export function computeTaskStatusLabel(status: string): string {
  return RECEIPT_STATUS_TEXT[status] ? `${RECEIPT_STATUS_TEXT[status]}（${status}）` : status;
}

/**
 * 用户可读的回执摘要：会话处于暂停态、或回合被自己的回合占用（BUSY）时直接投递。
 *
 * 这里绝不能复用 buildComputeTaskReceiptPrompt —— 那段文本是给模型看的指令，
 * 直接发给用户既像系统提示又不像回答。
 */
export function buildComputeTaskReceiptSummary(consumed: ConsumedComputeTaskReceipt): string {
  const { receipt, task } = consumed;
  const status = String(receipt.status || receipt.state || 'unknown').trim() || 'unknown';
  const lines: string[] = [`算力任务结束：${computeTaskStatusLabel(status)}（quote ${task.quoteId}）。`];

  const units = Number(receipt.charged_units);
  if (Number.isFinite(units) && units >= 0) {
    lines.push(`实际扣费 ${(units / 1_000_000).toFixed(2)} 积分。`);
  }
  const output = readComputeTaskOutput(receipt.progress);
  if (output) {
    const tail = output.length > 1200 ? `…${output.slice(-1200)}` : output;
    lines.push(`作业输出（末尾）：\n${tail}`);
  }
  const error = typeof receipt.error === 'string' ? receipt.error.trim() : '';
  if (error) {
    lines.push(`错误：${error.length > 500 ? `${error.slice(0, 500)}…` : error}`);
  }
  lines.push('会话现在是暂停状态，原任务没有被唤醒。要继续分析结果的话，恢复会话后再问我。');
  return lines.join('\n');
}

/**
 * 会话没被暂停、但这一轮被告知「忙碌」时用的摘要：去掉「暂停」那句，换成通用说明。
 * 先落成摘要再由调用方决定投给谁，避免把模型指令原文发给用户。
 */
export function buildComputeTaskReceiptBusySummary(consumed: ConsumedComputeTaskReceipt): string {
  const lines = buildComputeTaskReceiptSummary(consumed)
    .split('\n')
    .filter(line => !line.includes('恢复会话后再问我'));
  lines.push('原任务这一轮没被唤醒（会话正忙）。要看结果的话，直接问我。');
  return lines.join('\n');
}
