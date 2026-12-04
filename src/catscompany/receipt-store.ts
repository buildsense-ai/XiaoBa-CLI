import * as fs from 'fs';
import * as path from 'path';
import { Logger } from '../utils/logger';

/**
 * 待回执登记的持久化接口。
 *
 * 按「一条一个文件」设计（upsert/remove 单条）：同一台机器上多个 bot 进程共用
 * 一个 data 目录时，各写各的文件，不会互相覆盖（单文件方案是最后写赢）。
 */
export interface ReceiptEntryStore<T> {
  load(): T[];
  upsert(entry: T): boolean | void;
  remove(id: string): void;
}

const FILE_VERSION = 1;

/** 把 id 收敛成安全文件名（平台给的是 `hpc_<hex>` / `run_<hex>`，这里只做兜底）。 */
export function receiptEntryFileName(id: string): string {
  return `${id.replace(/[^A-Za-z0-9_-]/g, '_').slice(0, 120)}.json`;
}

/**
 * 目录式登记存储：每个 id 一个 JSON 文件，tmp + rename 原子写。
 *
 * 读写失败只告警并降级（读成空表 / 丢掉这次写），回执路由不能因为一个状态文件
 * 出问题就拒绝工作。
 */
export class FileReceiptEntryStore<T> implements ReceiptEntryStore<T> {
  constructor(
    private readonly dir: string,
    private readonly idOf: (entry: T) => string,
    /** 日志里的名字，例如「待回执登记」「服务回执登记」。 */
    private readonly label: string,
  ) {}

  load(): T[] {
    let names: string[];
    try {
      names = fs.readdirSync(this.dir);
    } catch (err: any) {
      if (err?.code !== 'ENOENT') {
        Logger.warning(`[ReceiptStore] 读取${this.label}目录失败: ${err?.message || err}`);
      }
      return [];
    }
    const entries: T[] = [];
    for (const name of names) {
      if (!name.endsWith('.json')) continue;
      try {
        const parsed = JSON.parse(fs.readFileSync(path.join(this.dir, name), 'utf8')) as {
          version?: number;
          entry?: T;
        };
        if (parsed?.version !== FILE_VERSION) continue;
        const entry = parsed.entry;
        if (!entry || typeof this.idOf(entry) !== 'string' || this.idOf(entry).length === 0) continue;
        entries.push(entry);
      } catch (err: any) {
        Logger.warning(`[ReceiptStore] 读取${this.label}失败: ${name} ${err?.message || err}`);
      }
    }
    return entries;
  }

  upsert(entry: T): boolean {
    try {
      fs.mkdirSync(this.dir, { recursive: true });
      const file = path.join(this.dir, receiptEntryFileName(this.idOf(entry)));
      const tmp = `${file}.tmp-${process.pid}`;
      fs.writeFileSync(tmp, JSON.stringify({ version: FILE_VERSION, entry }), 'utf8');
      fs.renameSync(tmp, file);
      return true;
    } catch (err: any) {
      Logger.warning(`[ReceiptStore] 写入${this.label}失败: ${err?.message || err}`);
      return false;
    }
  }

  remove(id: string): void {
    try {
      fs.unlinkSync(path.join(this.dir, receiptEntryFileName(id)));
    } catch (err: any) {
      if (err?.code !== 'ENOENT') {
        Logger.warning(`[ReceiptStore] 删除${this.label}失败: ${err?.message || err}`);
      }
    }
  }
}
