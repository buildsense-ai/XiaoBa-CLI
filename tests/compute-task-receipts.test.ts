import { describe, test } from 'node:test';
import * as assert from 'node:assert';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import {
  ComputeTaskReceiptRouter,
  FilePendingComputeTaskStore,
  buildComputeTaskReceiptPrompt,
  buildComputeTaskReceiptSummary,
  type PendingComputeTask,
  type PendingComputeTaskStore,
} from '../src/catscompany/compute-task-receipts';
import { Logger } from '../src/utils/logger';

describe('ComputeTaskReceiptRouter', () => {
  test('登记后消费回执，带出原对话路由并只消费一次', () => {
    const router = new ComputeTaskReceiptRouter();
    router.track({
      quoteId: 'hpc_quote_1',
      toolName: 'catsco_compute',
      conversationSessionKey: 'catscompany:p2p_441_1619',
      conversationTopic: 'p2p_441_1619',
      actorUserId: 'usr441',
    });

    const consumed = router.consume({
      receipt_id: 'ctr_1',
      quote_id: 'hpc_quote_1',
      status: 'completed',
      charged_units: 120,
    });
    assert.ok(consumed);
    assert.equal(consumed!.task.conversationSessionKey, 'catscompany:p2p_441_1619');
    assert.equal(consumed!.task.conversationTopic, 'p2p_441_1619');
    assert.equal(consumed!.task.actorUserId, 'usr441');
    assert.equal(consumed!.receipt.charged_units, 120);

    assert.equal(router.consume({
      receipt_id: 'ctr_1',
      quote_id: 'hpc_quote_1',
      status: 'completed',
    }), null);
    assert.equal(router.pendingCount, 0);
  });

  test('重复 receipt_id 幂等，且不会吞掉其他 quote 的回执', () => {
    const router = new ComputeTaskReceiptRouter();
    router.track({ quoteId: 'hpc_quote_a' });
    router.track({ quoteId: 'hpc_quote_b' });

    assert.ok(router.consume({ receipt_id: 'dup', quote_id: 'hpc_quote_a', status: 'completed' }));
    assert.equal(router.consume({ receipt_id: 'dup', quote_id: 'hpc_quote_b', status: 'completed' }), null);
    assert.ok(router.consume({ receipt_id: 'other', quote_id: 'hpc_quote_b', status: 'failed' }));
  });

  test('未登记 quote、空回执和缺少 quote_id 都被忽略', () => {
    const router = new ComputeTaskReceiptRouter();
    assert.equal(router.consume(null), null);
    assert.equal(router.consume({ receipt_id: 'missing-quote' }), null);
    assert.equal(router.consume({ receipt_id: 'unknown', quote_id: 'hpc_unknown' }), null);
  });

  test('待处理项和已见回执按 TTL 过期，容量超限淘汰最旧项', () => {
    let now = 1_000;
    const router = new ComputeTaskReceiptRouter(100, 2, () => now);
    router.track({ quoteId: 'hpc_old' });
    now += 10;
    router.track({ quoteId: 'hpc_two' });
    router.track({ quoteId: 'hpc_three' });
    assert.equal(router.pendingCount, 2);
    assert.equal(router.consume({ receipt_id: 'old', quote_id: 'hpc_old' }), null);

    assert.ok(router.consume({ receipt_id: 'seen', quote_id: 'hpc_two' }));
    now += 101;
    router.track({ quoteId: 'hpc_fresh' });
    assert.equal(router.pendingCount, 1);
    assert.ok(router.consume({ receipt_id: 'seen', quote_id: 'hpc_fresh' }));
  });
});

describe('buildComputeTaskReceiptPrompt', () => {
  test('完成回执提示词包含状态、计量和结束要求', () => {
    const text = buildComputeTaskReceiptPrompt({
      receipt: {
        receipt_id: 'ctr_1',
        quote_id: 'hpc_quote_1',
        status: 'completed',
        charged_units: 120,
        progress: { slurm_job_id: '16', released: true },
      },
      task: {
        quoteId: 'hpc_quote_1',
        toolName: 'catsco_compute',
        trackedAt: 0,
      },
    });
    assert.match(text, /算力后台任务回执/);
    assert.match(text, /hpc_quote_1/);
    assert.match(text, /120/);
    assert.match(text, /最终结果和实际扣费/);
    assert.match(text, /不要重复提交同一算力任务/);
  });

  test('失败回执提示词要求报告失败原因和资源回收状态', () => {
    const text = buildComputeTaskReceiptPrompt({
      receipt: { quote_id: 'hpc_quote_2', status: 'failed', error: 'Slurm job failed' },
      task: { quoteId: 'hpc_quote_2', toolName: 'catsco_compute', trackedAt: 0 },
    });
    assert.match(text, /失败原因/);
    assert.match(text, /资源回收状态/);
    assert.match(text, /Slurm job failed/);
  });
});

/** 用内存数组模拟落盘状态，便于验证「重启后重新加载」。 */
class MemoryPendingStore implements PendingComputeTaskStore {
  constructor(public entries: PendingComputeTask[] = []) {}

  load(): PendingComputeTask[] {
    return this.entries.map(entry => ({ ...entry }));
  }

  save(entries: PendingComputeTask[]): void {
    this.entries = entries.map(entry => ({ ...entry }));
  }
}

describe('待回执登记持久化', () => {
  test('登记落盘后进程重启仍能认领，消费后立即从磁盘移除', () => {
    const store = new MemoryPendingStore();
    const before = new ComputeTaskReceiptRouter(1_000, 4_096, () => 100, () => store);
    before.track({
      quoteId: 'hpc_restart',
      conversationSessionKey: 'catscompany:p2p_38_982',
      conversationTopic: 'p2p_38_982',
      actorUserId: '38',
    });
    assert.equal(store.entries.length, 1);

    // 新进程：内存登记为空，只能靠磁盘找回。
    const after = new ComputeTaskReceiptRouter(1_000, 4_096, () => 200, () => store);
    const consumed = after.consume({ receipt_id: 'ctr_restart', quote_id: 'hpc_restart', status: 'completed' });
    assert.ok(consumed);
    assert.equal(consumed!.task.conversationTopic, 'p2p_38_982');
    assert.equal(consumed!.task.actorUserId, '38');
    assert.deepEqual(store.entries, []);
  });

  test('加载时直接丢弃已过期的登记', () => {
    const store = new MemoryPendingStore([
      { quoteId: 'hpc_stale', toolName: 'catsco_compute', trackedAt: 10 },
      { quoteId: 'hpc_fresh', toolName: 'catsco_compute', trackedAt: 450 },
    ]);
    const router = new ComputeTaskReceiptRouter(100, 4_096, () => 500, () => store);
    assert.equal(router.pendingCount, 1);
    assert.equal(router.consume({ receipt_id: 'r_stale', quote_id: 'hpc_stale' }), null);
    assert.ok(router.consume({ receipt_id: 'r_fresh', quote_id: 'hpc_fresh' }));
  });

  test('持久化不可用时降级为纯内存，回执照常投递', () => {
    const warnings: string[] = [];
    const original = Logger.warning;
    Logger.warning = (message: string) => { warnings.push(message); };
    try {
      const router = new ComputeTaskReceiptRouter(1_000, 4_096, () => 100, () => {
        throw new Error('disk broken');
      });
      router.track({ quoteId: 'hpc_memory_only' });
      assert.equal(router.pendingCount, 1);
      assert.ok(router.consume({ receipt_id: 'ctr_mem', quote_id: 'hpc_memory_only' }));
      assert.ok(warnings.some(line => line.includes('持久化不可用')));
    } finally {
      Logger.warning = original;
    }
  });

  test('FilePendingComputeTaskStore 原子写往返，坏文件读成空表不抛错', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'xiaoba-compute-receipts-'));
    try {
      const file = path.join(dir, 'pending.json');
      const store = new FilePendingComputeTaskStore(file);
      const entry: PendingComputeTask = { quoteId: 'hpc_file', toolName: 'catsco_compute', trackedAt: 5 };
      store.save([entry]);
      assert.deepEqual(store.load(), [entry]);
      // tmp 文件必须已经 rename 掉，不留在目录里。
      assert.deepEqual(fs.readdirSync(dir), ['pending.json']);

      const warnings: string[] = [];
      const original = Logger.warning;
      Logger.warning = (message: string) => { warnings.push(message); };
      try {
        fs.writeFileSync(file, '{not json', 'utf8');
        assert.deepEqual(store.load(), []);
        assert.ok(warnings.some(line => line.includes('读取待回执登记失败')));
      } finally {
        Logger.warning = original;
      }
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('buildComputeTaskReceiptSummary', () => {
  const task: PendingComputeTask = {
    quoteId: 'hpc_872f9430',
    toolName: 'catsco_compute',
    trackedAt: 0,
  };

  test('暂停态摘要是给用户看的结果，不含模型指令原文', () => {
    const text = buildComputeTaskReceiptSummary({
      receipt: {
        receipt_id: 'ctr_1',
        quote_id: 'hpc_872f9430',
        status: 'completed',
        charged_units: 65_866_667,
        progress: { output: 'OMP_NUM_THREADS=128\nmatrix done in 4s' },
      },
      task,
    });
    assert.match(text, /算力任务结束：已完成（completed）/);
    assert.match(text, /hpc_872f9430/);
    assert.match(text, /实际扣费 65\.87 积分/);
    assert.match(text, /matrix done in 4s/);
    assert.match(text, /暂停状态/);
    // 绝不能把 buildComputeTaskReceiptPrompt 的模型指令发给用户。
    assert.doesNotMatch(text, /请把最终结果和实际扣费简要告知用户/);
    assert.doesNotMatch(text, /不要重复提交同一算力任务/);
    assert.doesNotMatch(text, /完整回执/);
  });

  test('失败回执摘要带上错误，输出过长时只保留末尾', () => {
    const longOutput = `${'x'.repeat(2_000)}TAIL_MARKER`;
    const text = buildComputeTaskReceiptSummary({
      receipt: {
        quote_id: 'hpc_failed',
        status: 'failed',
        error: 'Slurm job failed',
        progress: { output: longOutput },
      },
      task: { ...task, quoteId: 'hpc_failed' },
    });
    assert.match(text, /失败（failed）/);
    assert.match(text, /错误：Slurm job failed/);
    assert.match(text, /TAIL_MARKER/);
    assert.ok(text.length < 2_000, `摘要不该原样带出 2KB 输出，实际 ${text.length} 字`);
  });
});
