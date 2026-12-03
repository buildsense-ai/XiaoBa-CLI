import { describe, test } from 'node:test';
import * as assert from 'node:assert';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import {
  ComputeTaskReceiptRouter,
  FilePendingComputeTaskStore,
  buildComputeTaskReceiptBusySummary,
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
    // 已认领但回合还没跑完：登记仍在（这样崩溃后能重放），但不会被再次认领。
    assert.equal(router.pendingCount, 1);
    router.complete('hpc_quote_1');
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

/** 用内存 Map 模拟「一条一个文件」的落盘状态，便于验证重启后的加载与认领。 */
class MemoryPendingStore implements PendingComputeTaskStore {
  readonly entries = new Map<string, PendingComputeTask>();

  constructor(initial: PendingComputeTask[] = []) {
    for (const entry of initial) this.entries.set(entry.quoteId, { ...entry });
  }

  load(): PendingComputeTask[] {
    return [...this.entries.values()].map(entry => ({ ...entry }));
  }

  upsert(entry: PendingComputeTask): void {
    this.entries.set(entry.quoteId, { ...entry });
  }

  remove(quoteId: string): void {
    this.entries.delete(quoteId);
  }
}

describe('待回执登记持久化', () => {
  test('认领后登记留在磁盘上，重启能重放，complete() 才删', () => {
    const store = new MemoryPendingStore();
    const before = new ComputeTaskReceiptRouter(1_000, 4_096, () => 100, () => store);
    before.track({
      quoteId: 'hpc_restart',
      conversationSessionKey: 'catscompany:p2p_38_982',
      conversationTopic: 'p2p_38_982',
      actorUserId: '38',
    });
    assert.equal(store.entries.size, 1);

    const consumed = before.consume({
      receipt_id: 'ctr_restart',
      quote_id: 'hpc_restart',
      status: 'completed',
      charged_units: 42,
    });
    assert.ok(consumed);
    // 认领不删登记，而且回执本体一起落盘 —— 这是崩溃后能补说的前提。
    assert.equal(store.entries.size, 1);
    assert.equal(store.entries.get('hpc_restart')?.claimed?.receipt.receipt_id, 'ctr_restart');

    // 新进程：内存为空，只能靠磁盘找回。
    const after = new ComputeTaskReceiptRouter(1_000, 4_096, () => 200, () => store);
    const replay = after.claimedTasks();
    assert.equal(replay.length, 1);
    assert.equal(replay[0].receipt.receipt_id, 'ctr_restart');
    assert.equal(replay[0].task.conversationTopic, 'p2p_38_982');
    assert.equal(replay[0].task.actorUserId, '38');

    after.complete('hpc_restart');
    assert.equal(store.entries.size, 0);
    assert.equal(new ComputeTaskReceiptRouter(1_000, 4_096, () => 300, () => store).claimedTasks().length, 0);
  });

  test('同一条回执只认领一次，未认领的登记不进重放列表', () => {
    const store = new MemoryPendingStore();
    const router = new ComputeTaskReceiptRouter(1_000, 4_096, () => 100, () => store);
    router.track({ quoteId: 'hpc_once' });
    router.track({ quoteId: 'hpc_untouched' });
    assert.ok(router.consume({ receipt_id: 'r_once', quote_id: 'hpc_once' }));
    assert.equal(router.consume({ receipt_id: 'r_again', quote_id: 'hpc_once' }), null);
    const replay = router.claimedTasks();
    assert.deepEqual(replay.map(item => item.task.quoteId), ['hpc_once']);
  });

  test('加载时丢弃过期登记，并把它的文件删掉', () => {
    const store = new MemoryPendingStore([
      { quoteId: 'hpc_stale', toolName: 'catsco_compute', trackedAt: 10 },
      { quoteId: 'hpc_fresh', toolName: 'catsco_compute', trackedAt: 450 },
    ]);
    const router = new ComputeTaskReceiptRouter(100, 4_096, () => 500, () => store);
    assert.equal(router.pendingCount, 1);
    assert.equal(store.entries.has('hpc_stale'), false);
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

  test('FilePendingComputeTaskStore 一条一个文件：多进程共目录不互相覆盖，坏文件只跳过自己', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'xiaoba-compute-receipts-'));
    try {
      const store = new FilePendingComputeTaskStore(dir);
      const a: PendingComputeTask = { quoteId: 'hpc_a', toolName: 'catsco_compute', trackedAt: 5 };
      const b: PendingComputeTask = { quoteId: 'hpc_b', toolName: 'catsco_compute', trackedAt: 6 };
      store.upsert(a);
      store.upsert(b);
      // tmp 文件必须已经 rename 掉，不留在目录里。
      assert.deepEqual(fs.readdirSync(dir).sort(), ['hpc_a.json', 'hpc_b.json']);
      assert.deepEqual(store.load().map(entry => entry.quoteId).sort(), ['hpc_a', 'hpc_b']);

      // 模拟同一台机器上的另一个 bot 进程：它写自己的登记，不会覆盖别人的。
      const other = new FilePendingComputeTaskStore(dir);
      other.upsert({ quoteId: 'hpc_c', toolName: 'catsco_compute', trackedAt: 7 });
      assert.deepEqual(fs.readdirSync(dir).sort(), ['hpc_a.json', 'hpc_b.json', 'hpc_c.json']);
      assert.equal(store.load().length, 3);

      store.remove('hpc_a');
      assert.equal(fs.existsSync(path.join(dir, 'hpc_a.json')), false);
      assert.doesNotThrow(() => store.remove('hpc_missing'));

      const warnings: string[] = [];
      const original = Logger.warning;
      Logger.warning = (message: string) => { warnings.push(message); };
      try {
        fs.writeFileSync(path.join(dir, 'hpc_bad.json'), '{not json', 'utf8');
        const loaded = store.load();
        assert.deepEqual(loaded.map(entry => entry.quoteId).sort(), ['hpc_b', 'hpc_c']);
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

describe('buildComputeTaskReceiptBusySummary', () => {
  test('会话忙碌兜底：给结果但不提暂停，也不会带上模型指令', () => {
    const text = buildComputeTaskReceiptBusySummary({
      receipt: {
        quote_id: 'hpc_busy',
        status: 'completed',
        charged_units: 2_000_000,
        progress: { output: 'done' },
      },
      task: { quoteId: 'hpc_busy', toolName: 'catsco_compute', trackedAt: 0 },
    });
    assert.match(text, /已完成（completed）/);
    assert.match(text, /实际扣费 2\.00 积分/);
    assert.match(text, /done/);
    assert.match(text, /会话正忙/);
    assert.doesNotMatch(text, /暂停/);
    assert.doesNotMatch(text, /请把最终结果和实际扣费简要告知用户/);
  });
});

describe('buildComputeTaskReceiptPrompt 的扣费口径', () => {
  test('把 charged_units 换算成积分，并明确不要原样当积分数报给用户', () => {
    const text = buildComputeTaskReceiptPrompt({
      receipt: { quote_id: 'hpc_units', status: 'completed', charged_units: 65_866_667 },
      task: { quoteId: 'hpc_units', toolName: 'catsco_compute', trackedAt: 0 },
    });
    assert.match(text, /实际扣费 65\.87 积分/);
    assert.match(text, /charged_units=65866667 是平台单位/);
    assert.match(text, /1 积分 = 1,000,000 units/);
    assert.match(text, /不要把 charged_units 原样当成积分数报给用户/);
  });

  test('回执没带 charged_units 时明说没有数额，不留空口', () => {
    const text = buildComputeTaskReceiptPrompt({
      receipt: { quote_id: 'hpc_none', status: 'failed', error: 'boom' },
      task: { quoteId: 'hpc_none', toolName: 'catsco_compute', trackedAt: 0 },
    });
    assert.match(text, /平台没有给出实际扣费数额/);
  });
});
