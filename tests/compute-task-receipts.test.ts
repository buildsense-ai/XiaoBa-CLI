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
  type ConsumedComputeTaskReceipt,
  type EcsComputeTaskReceipt,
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

test('历史 Slurm 回执保留作业结果与小额扣费，隐藏内部操作信息', () => {
  const consumed: ConsumedComputeTaskReceipt = {
    receipt: {
      status: 'failed', charged_units: 120, error: 'EOP request ID private-request',
      progress: {
        slurm_job_id: '42', slurm_state: 'FAILED', slurm_exit_code: '1:0',
        released_at: '2026-12-07T00:00:00Z', output: 'job output',
        master_order_id: 'private-order', instance_ids: ['private-instance'],
        problem: 'Slurm ended in FAILED with exit code 1:0',
      },
    },
    task: { quoteId: 'hpc_legacy', toolName: 'catsco_compute', trackedAt: 0 },
  };
  const prompt = buildComputeTaskReceiptPrompt(consumed);
  assert.match(prompt, /"slurm_job_id":"42"/);
  assert.match(prompt, /"released_at"/);
  for (const text of [prompt, buildComputeTaskReceiptSummary(consumed)]) {
    assert.match(text, /job output/);
    assert.match(text, /Slurm ended in FAILED with exit code 1:0/);
    assert.match(text, /实际扣费 0\.00012 积分/);
    assert.doesNotMatch(text, /private-|master_order_id|instance_ids|EOP/);
  }
  const zero = buildComputeTaskReceiptSummary({ ...consumed, receipt: { ...consumed.receipt, charged_units: 0 } });
  assert.match(zero, /实际扣费 0\.00 积分/);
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

test('ECS 逐条落盘认领和确认，重启后继续用原会话投递直到终态', (t) => {
  const dir = fs.mkdtempSync(path.join(process.env.PI_SCRATCH_DIR ?? os.tmpdir(), 'xiaoba-ecs-receipts-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const quoteId = `ecs_${'a'.repeat(32)}`;
  const otherQuote = `ecs_${'b'.repeat(32)}`;
  const origin = { conversationSessionKey: 'original-session', conversationTopic: 'original-topic', actorUserId: '42' };
  let now = 100;
  const open = () => new ComputeTaskReceiptRouter(100, 1, () => now, () => new FilePendingComputeTaskStore(dir));
  const ready: EcsComputeTaskReceipt = { kind: 'ecs', event: 'ready', quote_id: quoteId, receipt_id: 'r1', machine_index: 0 };
  const anotherReady = { ...ready, receipt_id: 'r2', machine_index: 1 };
  const expiring: EcsComputeTaskReceipt = { ...ready, event: 'expiring', receipt_id: 'r3' };
  const settled: EcsComputeTaskReceipt = { ...ready, event: 'settled', receipt_id: 'r4', charged_units: 2_500_000 };

  const first = open();
  first.track({ quoteId, ...origin });
  assert.equal(first.consume({ quote_id: quoteId, receipt_id: 'no-kind' }), null);
  assert.equal(first.consume({ ...ready, receipt_id: '' }), null);
  assert.ok(first.consume(ready));
  assert.ok(first.consume(anotherReady));
  first.complete(quoteId, ready.receipt_id);
  first.track({ quoteId: otherQuote, ...origin });
  first.track({ quoteId: otherQuote, ecsConfirmed: true, conversationTopic: 'confirm-topic' });

  now += 250;
  const restarted = open();
  assert.deepEqual(restarted.claimedTasks().map(item => item.receipt.receipt_id), ['r2']);
  assert.equal(restarted.claimedTasks()[0].task.conversationTopic, origin.conversationTopic);
  assert.equal(restarted.consume(ready), null);
  assert.equal(restarted.consume({ ...ready, quote_id: otherQuote }), null);
  restarted.track({ quoteId, conversationTopic: 'new-topic' });
  const expiringNotice = restarted.consume(expiring);
  assert.equal(expiringNotice?.task.conversationSessionKey, origin.conversationSessionKey);
  assert.equal(expiringNotice?.task.conversationTopic, origin.conversationTopic);
  assert.equal(expiringNotice?.task.actorUserId, origin.actorUserId);
  const settledNotice = restarted.consume(settled)!;
  assert.match(buildComputeTaskReceiptSummary(settledNotice), /实际扣费 2\.50 积分/);
  assert.doesNotMatch(buildComputeTaskReceiptSummary(settledNotice), /bill_evidence|action=status/);
  const settlement = buildComputeTaskReceiptPrompt(settledNotice);
  assert.match(settlement, /实际扣费 2\.50 积分/);
  assert.match(settlement, /原 quote_id.*action=status.*预占、实扣和退回.*不猜.*不主动查 bill_evidence.*结算不代表作业成功/);
  restarted.complete(quoteId, settled.receipt_id);
  assert.deepEqual(open().claimedTasks().map(item => item.receipt.receipt_id), ['r2', 'r3']);
  restarted.complete(quoteId, anotherReady.receipt_id);
  restarted.complete(quoteId, expiring.receipt_id);

  const afterSettlement = open();
  assert.equal(afterSettlement.pendingCount, 1);
  assert.equal(afterSettlement.consume({ ...expiring, receipt_id: 'late' }), null);
  assert.equal(afterSettlement.consume({ ...settled, quote_id: otherQuote }), null);
  const failed = { ...ready, event: 'failed' as const, quote_id: otherQuote, receipt_id: 'r5' };
  assert.ok(afterSettlement.consume(failed));
  assert.equal(afterSettlement.claimedTasks()[0].task.conversationTopic, origin.conversationTopic);
  afterSettlement.complete(otherQuote, failed.receipt_id);
  assert.equal(open().pendingCount, 0);
  const late: EcsComputeTaskReceipt = { ...ready, event: 'job_completed', receipt_id: 'late-job',
    progress: { output: 'job_id=job-a wake_instruction=检查产物', password: 'not-for-model' } };
  const result = afterSettlement.consume(late)!;
  assert.equal(result.task.conversationSessionKey, origin.conversationSessionKey);
  const replay = open();
  const prompt = buildComputeTaskReceiptPrompt(replay.claimedTasks()[0]);
  assert.match(prompt, /job_id=job-a wake_instruction=检查产物/);
  assert.match(prompt, /平台方案.*不透露供应商.*专属型号.*地域 ID.*接口限制/);
  assert.doesNotMatch(prompt, /not-for-model/);
  assert.equal(replay.consume(late), null);
  replay.complete(quoteId, late.receipt_id);
  assert.equal(open().consume(late), null);
  now += 101;
  assert.equal(open().pendingCount, 0);
  assert.deepEqual(new FilePendingComputeTaskStore(dir).load(), []);
});

test('ECS 落盘失败时同一回执可重试，确认失败后保留重放记录', () => {
  const store = new MemoryPendingStore();
  let writable = true;
  const router = new ComputeTaskReceiptRouter(100, 2, () => 0, () => ({
    load: () => store.load(),
    remove: id => store.remove(id),
    upsert: entry => {
      if (!writable) return false;
      store.upsert(entry);
      return true;
    },
  }));
  const quoteId = `ecs_${'c'.repeat(32)}`;
  const receipt: EcsComputeTaskReceipt = { kind: 'ecs', event: 'ready', quote_id: quoteId, receipt_id: 'write-retry' };
  router.track({ quoteId });
  writable = false;
  assert.equal(router.consume(receipt), null);
  writable = true;
  assert.ok(router.consume(receipt));
  writable = false;
  router.complete(quoteId, receipt.receipt_id);
  assert.equal(router.claimedTasks().length, 1);
  writable = true;
  router.complete(quoteId, receipt.receipt_id);
  assert.equal(router.claimedTasks().length, 0);
  assert.equal(router.pendingCount, 1);
});

test('ECS 未确认报价按容量和 TTL 回收，已确认租用直到结算都保留原对话', () => {
  const store = new MemoryPendingStore();
  let now = 0;
  const open = () => new ComputeTaskReceiptRouter(100, 1, () => now, () => store);
  const confirmed = `ecs_${'1'.repeat(32)}`;
  const evicted = `ecs_${'2'.repeat(32)}`;
  const expired = `ecs_${'3'.repeat(32)}`;
  const router = open();
  router.track({ quoteId: confirmed, conversationTopic: 'quote-topic' });
  router.track({ quoteId: confirmed, ecsConfirmed: true, conversationTopic: 'confirm-topic' });
  router.track({ quoteId: evicted });
  router.track({ quoteId: expired });
  assert.equal(router.pendingCount, 2);
  assert.equal(store.entries.has(evicted), false);

  now = 101;
  const restarted = open();
  assert.equal(restarted.pendingCount, 1);
  assert.equal(store.entries.has(expired), false);
  const receipt: EcsComputeTaskReceipt = { kind: 'ecs', event: 'settled', quote_id: confirmed, receipt_id: 'settled-later' };
  assert.equal(restarted.consume(receipt)?.task.conversationTopic, 'quote-topic');
  restarted.complete(confirmed, receipt.receipt_id);
  assert.equal(open().pendingCount, 0);
});

test('ECS 不同作业和提醒逐条确认，作业失败不结束租用，结算认领不阻止在途作业结果', () => {
  const router = new ComputeTaskReceiptRouter();
  const quoteId = `ecs_${'4'.repeat(32)}`;
  router.track({ quoteId });
  const send = (event: EcsComputeTaskReceipt['event'], id: string) => router.consume({
    kind: 'ecs', quote_id: quoteId, event, receipt_id: id, message: 'job_id=job-b',
  });
  for (const [event, expected] of [
    ['job_failed', /exec_logs/], ['job_reminder', /exec_status/], ['job_reminder', /exec_status/],
    ['expiring_soon', /不自动续费/], ['job_completed', /get_artifact/],
  ] as const) {
    const id = `${event}-${Date.now()}-${Math.random()}`;
    const notice = send(event, id)!;
    assert.match(buildComputeTaskReceiptPrompt(notice), expected);
    assert.doesNotMatch(buildComputeTaskReceiptSummary(notice), /wake_instruction|exec_status|exec_logs/);
    router.complete(quoteId, id);
    assert.equal(send(event, id), null);
    assert.equal(router.pendingCount, 1);
  }
  assert.ok(send('settled', 'lease-end'));
  assert.ok(send('job_failed', 'job-c'));
  router.complete(quoteId, 'lease-end');
  assert.equal(router.pendingCount, 1);
  router.complete(quoteId, 'job-c');
  assert.equal(router.pendingCount, 0);
});

test('Slurm 两阶段回执：settled 后保留登记等 final，重投/重启/重登记边界正确', () => {
  const store = new MemoryPendingStore();
  let now = 100;
  const open = () => new ComputeTaskReceiptRouter(1_000, 4_096, () => now, () => store);
  const router = open();
  router.track({ quoteId: 'hpc_stage', conversationSessionKey: 'session:stage', conversationTopic: 'p2p_1_2', actorUserId: '1' });
  const settled = { receipt_id: 'ctr_stage', quote_id: 'hpc_stage', event: 'settled', status: 'completed', charged_units: 1_000_000 };
  assert.ok(router.consume(settled));
  assert.equal(router.consume(settled), null);
  // 两阶段登记必须按 receipt_id 确认；无 id 的旧调用不能清掉等待 final 的登记。
  router.complete('hpc_stage');
  assert.equal(router.pendingCount, 1);
  router.complete('hpc_stage', settled.receipt_id);
  assert.equal(router.pendingCount, 1);
  assert.equal(store.entries.get('hpc_stage')?.slurm?.settledSeenAt, 100);
  // 同一任务的后续 status/confirm 工具调用会重复 track；不能覆盖已认领/等待状态。
  now = 110;
  router.track({ quoteId: 'hpc_stage' });
  const restarted = open();
  assert.equal(restarted.claimedTasks().length, 0);
  assert.equal(restarted.pendingCount, 1);
  const final = { receipt_id: 'ctr_stage_final', quote_id: 'hpc_stage', event: 'final', status: 'completed', charged_units: 1_000_000 };
  const consumed = restarted.consume(final);
  assert.ok(consumed);
  assert.equal(restarted.consume(final), null);
  const prompt = buildComputeTaskReceiptPrompt(consumed!);
  assert.match(prompt, /资源回收完成回执/);
  assert.match(prompt, /不重复完整结果/);
  restarted.complete('hpc_stage', final.receipt_id);
  assert.equal(restarted.pendingCount, 0);
  assert.equal(open().pendingCount, 0);
  // 迟到/重复的 settled 或 final 都不会复活登记。
  assert.equal(restarted.consume({ ...settled, receipt_id: 'ctr_stage_late' }), null);
  assert.equal(restarted.consume(final), null);
});

test('Slurm 两阶段回执：final 先到、并发认领和乱序完成都能收敛', () => {
  const router = new ComputeTaskReceiptRouter();
  router.track({ quoteId: 'hpc_concurrent' });
  const settled = router.consume({ receipt_id: 's1', quote_id: 'hpc_concurrent', event: 'settled', status: 'completed' });
  const final = router.consume({ receipt_id: 'f1', quote_id: 'hpc_concurrent', event: 'final', status: 'completed' });
  assert.ok(settled);
  assert.ok(final);
  assert.equal(router.claimedTasks().length, 2);
  router.complete('hpc_concurrent', 's1');
  assert.equal(router.pendingCount, 1);
  assert.equal(router.claimedTasks().length, 1);
  router.complete('hpc_concurrent', 'f1');
  assert.equal(router.pendingCount, 0);

  router.track({ quoteId: 'hpc_final_first' });
  assert.ok(router.consume({ receipt_id: 'f2', quote_id: 'hpc_final_first', event: 'final', status: 'failed', error: 'Slurm job failed' }));
  assert.equal(router.consume({ receipt_id: 's2', quote_id: 'hpc_final_first', event: 'settled', status: 'failed' }), null);
  const finalFirst = router.claimedTasks().find(item => item.task.quoteId === 'hpc_final_first')!;
  assert.match(buildComputeTaskReceiptPrompt(finalFirst), /最终回收回执/);
  router.complete('hpc_final_first', 'f2');
  assert.equal(router.pendingCount, 0);
});

test('Slurm 未知 event 与缺少 receipt_id 的事件被拒绝，旧版无 event 回执仍一次终结', () => {
  const router = new ComputeTaskReceiptRouter();
  router.track({ quoteId: 'hpc_legacy_guard' });
  assert.equal(router.consume({ receipt_id: 'bad', quote_id: 'hpc_legacy_guard', event: 'unknown' }), null);
  assert.equal(router.consume({ quote_id: 'hpc_legacy_guard', event: 'settled' }), null);
  assert.equal(router.pendingCount, 1);
  const legacy = router.consume({ receipt_id: 'legacy', quote_id: 'hpc_legacy_guard', status: 'completed' });
  assert.ok(legacy);
  router.complete('hpc_legacy_guard');
  assert.equal(router.pendingCount, 0);
});

test('Slurm settled 提示词说明节点后台回收，最终回执独立提示', () => {
  const prompt = buildComputeTaskReceiptPrompt({
    receipt: { receipt_id: 's', quote_id: 'hpc_prompt', event: 'settled', status: 'completed', charged_units: 500_000 },
    task: { quoteId: 'hpc_prompt', toolName: 'catsco_compute', trackedAt: 0 },
  });
  assert.match(prompt, /节点仍由平台在后台回收/);
  assert.match(prompt, /自动更新一次/);
  const summary = buildComputeTaskReceiptSummary({
    receipt: { receipt_id: 'f', quote_id: 'hpc_prompt', event: 'final', status: 'completed', charged_units: 500_000 },
    task: { quoteId: 'hpc_prompt', toolName: 'catsco_compute', trackedAt: 0, slurm: { claims: [], acknowledgedIds: ['s'], settledSeenAt: 1, settledAcknowledgedAt: 2 } },
  });
  assert.match(summary, /资源回收完成/);
  assert.match(summary, /此前已发送/);
});

test('Slurm 两阶段回执：final 早于 settled 确认时给完整结果，终态墓碑跨重启去重并在 TTL 后清理', () => {
  const store = new MemoryPendingStore();
  let now = 100;
  const open = () => new ComputeTaskReceiptRouter(1_000, 4_096, () => now, () => store);
  const router = open();
  router.track({ quoteId: 'hpc_race', conversationSessionKey: 'session:race', conversationTopic: 'p2p_1_2', actorUserId: '1' });
  const settled = { receipt_id: 's_race', quote_id: 'hpc_race', event: 'settled', status: 'completed', charged_units: 1_000_000 };
  const final = { receipt_id: 'f_race', quote_id: 'hpc_race', event: 'final', status: 'completed', charged_units: 1_000_000, progress: { output: 'done' } };
  assert.ok(router.consume(settled));
  assert.ok(router.consume(final));
  const claims = router.claimedTasks();
  const finalConsumed = claims.find(item => item.receipt.receipt_id === 'f_race')!;
  // settled 还没确认，final 先到不能谎称“此前已发送”；必须带完整最终结果。
  assert.match(buildComputeTaskReceiptPrompt(finalConsumed), /这是最终回收回执/);
  assert.match(buildComputeTaskReceiptPrompt(finalConsumed), /最终结果（若有）/);
  assert.match(buildComputeTaskReceiptSummary(finalConsumed), /实际扣费 1\.00 积分/);
  assert.doesNotMatch(buildComputeTaskReceiptSummary(finalConsumed), /此前已发送/);
  // final 确认先完成：清掉未完成 settled 认领，保留带 TTL 的墓碑。
  router.complete('hpc_race', 'f_race');
  assert.equal(router.pendingCount, 0);
  assert.equal(router.claimedTasks().length, 0);
  assert.equal(store.entries.get('hpc_race')?.slurm?.finalAcknowledgedAt, 100);
  router.complete('hpc_race', 's_race');
  // 重启后墓碑仍在：迟到 track 不会重开，重复 final/settled 被拒。
  const restarted = open();
  assert.equal(restarted.pendingCount, 0);
  now = 150;
  restarted.track({ quoteId: 'hpc_race', conversationTopic: 'p2p_9_9' });
  assert.equal(store.entries.get('hpc_race')?.conversationTopic, 'p2p_9_9');
  assert.equal(store.entries.get('hpc_race')?.slurm?.finalAcknowledgedAt, 100);
  assert.equal(restarted.consume(final), null);
  assert.equal(restarted.consume({ ...settled, receipt_id: 's_late' }), null);
  // TTL 从 finalAcknowledgedAt 起算，不被迟到 track 无限续命。
  now = 1_100;
  assert.equal(open().pendingCount, 0);
  assert.equal(store.entries.has('hpc_race'), false);
});

test('Slurm 等待 final 按最近活动过期，损坏的 slurm 落盘登记不拖垮加载', () => {
  const store = new MemoryPendingStore();
  let now = 0;
  const open = () => new ComputeTaskReceiptRouter(100, 8, () => now, () => store);
  const router = open();
  router.track({ quoteId: 'hpc_wait_ttl' });
  now = 80;
  assert.ok(router.consume({ receipt_id: 's_ttl', quote_id: 'hpc_wait_ttl', event: 'settled', status: 'completed' }));
  router.complete('hpc_wait_ttl', 's_ttl');
  // trackedAt 已过 100，但 settled 活动在 80，等待 final 不应被提前删掉。
  now = 150;
  assert.equal(open().pendingCount, 1);
  now = 181;
  assert.equal(open().pendingCount, 0);
  assert.equal(store.entries.has('hpc_wait_ttl'), false);

  store.entries.set('hpc_corrupt', {
    quoteId: 'hpc_corrupt', toolName: 'catsco_compute', trackedAt: now,
    slurm: { claims: 'bad', acknowledgedIds: [] },
  } as any);
  store.entries.set('hpc_good', { quoteId: 'hpc_good', toolName: 'catsco_compute', trackedAt: now });
  const restored = open();
  assert.equal(restored.pendingCount, 1);
  assert.equal(restored.consume({ receipt_id: 'g1', quote_id: 'hpc_good', status: 'completed' })?.task.quoteId, 'hpc_good');
});
