import { after, test, type TestContext } from 'node:test';
import * as assert from 'node:assert';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { CatsCompanyBot } from '../src/catscompany';
import { CatsClient, type CatsComputeTaskReceipt } from '../src/catscompany/client';
import { BUSY_MESSAGE } from '../src/core/agent-session';
import { computeTaskReceiptRouter } from '../src/catscompany/compute-task-receipts';
import { serviceRunReceiptRouter } from '../src/catscompany/service-run-receipts';

// 回执单例第一次用到登记时才解析数据目录，所以这里必须在任何 track() 之前设好，
// 免得测试把 pending 文件写进仓库。
const dataRoot = fs.mkdtempSync(path.join(process.env.PI_SCRATCH_DIR ?? os.tmpdir(), 'xiaoba-compute-receipts-'));
process.env.XIAOBA_USER_DATA_DIR = dataRoot;
after(() => fs.rmSync(dataRoot, { recursive: true, force: true }));

const TOPIC = 'p2p_38_982';
const SESSION_KEY = `session:test:${TOPIC}`;
interface Harness {
  bot: any;
  replies: string[];
  feedback: Array<{ source: string; message: string }>;
  queue: () => any[];
}

/**
 * 用原型对象手搭 bot：只填 drainMessageQueue / 回执投递真正会碰到的成员。
 * 这样测的是真实分支逻辑，不需要拉起连接器和模型。
 */
function harness(
  t: TestContext,
  options: { paused?: boolean; observation?: any } = {},
): Harness {
  const replies: string[] = [];
  const feedback: Array<{ source: string; message: string }> = [];
  const bot = Object.create(CatsCompanyBot.prototype) as any;
  const session = {
    recordInputReceipt: () => 'receipt-test',
    isBusy: () => false,
    isCreditTaskPaused: () => options.paused === true,
    injectRuntimeFeedback: (source: string, message: string) => {
      feedback.push({ source, message });
      return true;
    },
    handleRuntimeObservation: async () =>
      options.observation ?? { text: '模型已经总结完毕', visibleToUser: true, taskOutcome: 'completed' },
    handleMessage: async () => ({ text: '模型已经总结完毕', visibleToUser: true, taskOutcome: 'completed' }),
  };
  bot.botUid = '982';
  bot.shuttingDown = false;
  bot.activeMessageHandlers = 0;
  bot.sessionManager = {
    getInputReceiptRecorder: () => session,
    get: () => session,
    getOrCreate: () => session,
  };
  bot.sender = {
    reply: async (_topic: string, text: string) => { replies.push(text); },
    sendTaskStatus: async () => undefined,
  };
  bot.messageQueue = new Map();
  bot.sessionExecutionReservations = new Set();
  bot.sessionClearGenerations = new Map();
  bot.sessionStopGenerations = new Map();
  bot.subAgentCompletionBatches = new Map();
  bot.activeConversationTasks = new Map();
  bot.taskStatusTasks = new Map();
  bot.registerSubAgentPlatformCallbacks = () => undefined;
  bot.buildChannel = () => ({});
  bot.buildSessionCallbacks = () => ({});
  bot.buildDeviceRpcTransport = () => undefined;
  bot.maybeBuildThinToolRpcTransport = () => undefined;
  bot.startTypingHeartbeat = () => () => undefined;
  t.after(() => {
    // 别让 100ms 重试定时器在测试收尾后继续跑。
    bot.shuttingDown = true;
  });
  return { bot, replies, feedback, queue: () => bot.messageQueue.get(SESSION_KEY) ?? [] };
}

function trackQuote(quoteId: string): void {
  computeTaskReceiptRouter.track({
    quoteId,
    toolName: 'catsco_compute',
    conversationSessionKey: SESSION_KEY,
    conversationTopic: TOPIC,
    actorUserId: '38',
  });
}

test('暂停态收到算力回执：直接给用户摘要、写运行时反馈、不起回合', async (t) => {
  const { bot, replies, feedback } = harness(t, { paused: true });
  const quoteId = 'hpc_paused_1';
  trackQuote(quoteId);

  await (bot as any).handleComputeTaskReceipt({
    receipt_id: 'rcp_paused_1',
    quote_id: quoteId,
    status: 'completed',
    charged_units: 65_866_667,
    progress: { output: 'matrix done in 4s' },
  });

  assert.equal(replies.length, 1);
  assert.match(replies[0], /算力任务结束：已完成（completed）/);
  assert.match(replies[0], /实际扣费 65\.87 积分/);
  assert.match(replies[0], /matrix done in 4s/);
  assert.match(replies[0], /暂停状态/);
  // 模型指令原文绝不能发给用户。
  assert.doesNotMatch(replies[0], /请把最终结果和实际扣费简要告知用户/);
  // 恢复会话后要能知道这单已经结束。
  assert.equal(feedback.length, 1);
  assert.equal(feedback[0].source, 'platform_receipt');
  assert.match(feedback[0].message, /已完成（completed）/);
  // 没有排队、也没有残留登记。
  assert.equal(bot.messageQueue.size, 0);
  assert.equal(computeTaskReceiptRouter.pendingCount, 0);
});

test('回执回合遇到竞态忙碌：改投摘要而不是重新排队', async (t) => {
  const { bot, replies, queue } = harness(t, {
    observation: { text: BUSY_MESSAGE, visibleToUser: true },
  });
  const quoteId = 'hpc_busy_1';
  trackQuote(quoteId);

  await (bot as any).handleComputeTaskReceipt({
    receipt_id: 'rcp_busy_1',
    quote_id: quoteId,
    status: 'completed',
    charged_units: 2_000_000,
  });

  assert.equal(replies.length, 1);
  assert.match(replies[0], /已完成（completed）/);
  assert.match(replies[0], /实际扣费 2\.00 积分/);
  assert.match(replies[0], /会话正忙/);
  assert.doesNotMatch(replies[0], /暂停/);
  assert.equal(queue().length, 0, '回执不该留在队列里等重试');
  assert.equal(computeTaskReceiptRouter.pendingCount, 0);
});

test('回执回合正常跑完：由模型回复用户，登记随之删除', async (t) => {
  const { bot, replies, queue } = harness(t);
  const quoteId = 'hpc_ok_1';
  trackQuote(quoteId);

  await (bot as any).handleComputeTaskReceipt({
    receipt_id: 'rcp_ok_1',
    quote_id: quoteId,
    status: 'completed',
    charged_units: 1_000_000,
  });

  assert.deepEqual(replies, ['模型已经总结完毕']);
  assert.equal(queue().length, 0);
  assert.equal(computeTaskReceiptRouter.pendingCount, 0);
});

test('认领之后进程死掉：新进程能列出待补说的回执', async () => {
  const quoteId = 'hpc_crash_1';
  trackQuote(quoteId);
  const consumed = computeTaskReceiptRouter.consume({
    receipt_id: 'rcp_crash_1',
    quote_id: quoteId,
    status: 'failed',
    error: 'Slurm job failed',
  });
  assert.ok(consumed);

  // 认领了但没 complete：登记仍在，重启后能补说。
  const replay = computeTaskReceiptRouter.claimedTasks();
  assert.equal(replay.length, 1);
  assert.equal(replay[0].receipt.error, 'Slurm job failed');
  assert.equal(replay[0].task.conversationTopic, TOPIC);

  computeTaskReceiptRouter.complete(quoteId);
  assert.equal(computeTaskReceiptRouter.claimedTasks().length, 0);
});

test('重启后重放已认领但没跑完的回执，说完就删登记', async (t) => {
  const { bot, replies } = harness(t);
  const quoteId = 'hpc_replay_1';
  trackQuote(quoteId);
  computeTaskReceiptRouter.consume({
    receipt_id: 'rcp_replay_1',
    quote_id: quoteId,
    status: 'completed',
    charged_units: 1_000_000,
  });
  assert.equal(computeTaskReceiptRouter.claimedTasks().length, 1);

  await (bot as any).replayPendingReceipts();

  assert.deepEqual(replies, ['模型已经总结完毕']);
  assert.equal(computeTaskReceiptRouter.claimedTasks().length, 0);
});

test('回执回合被判为「没有可见回复」时补投摘要，不留静默', async (t) => {
  const { bot, replies } = harness(t, {
    observation: { text: '', visibleToUser: false, taskOutcome: 'completed' },
  });
  const quoteId = 'hpc_silent_1';
  trackQuote(quoteId);

  await (bot as any).handleComputeTaskReceipt({
    receipt_id: 'rcp_silent_1',
    quote_id: quoteId,
    status: 'completed',
    charged_units: 3_000_000,
  });

  assert.equal(replies.length, 1);
  assert.match(replies[0], /算力任务结束：已完成（completed）/);
  assert.equal(computeTaskReceiptRouter.pendingCount, 0);
});

test('暂停态收到服务 run 回执：摘要 + 运行时反馈，登记清掉', async (t) => {
  const { bot, replies, feedback } = harness(t, { paused: true });
  const runId = 'run_paused_1';
  serviceRunReceiptRouter.track({
    runId,
    serviceSessionId: 'svc',
    toolName: 'catsco_codex',
    conversationSessionKey: SESSION_KEY,
    conversationTopic: TOPIC,
    actorUserId: '38',
  });

  await (bot as any).handleServiceRunReceipt({ receipt_id: 'srcp_paused_1', run_id: runId, status: 'completed' });

  assert.equal(replies.length, 1);
  assert.match(replies[0], /后台任务结束：已完成（completed）/);
  // 摘要不能把「去调 catsco_run_status」这句模型指令发给用户。
  assert.doesNotMatch(replies[0], /catsco_run_status/);
  assert.equal(feedback.length, 1);
  assert.equal(feedback[0].source, 'platform_receipt');
  assert.equal(serviceRunReceiptRouter.pendingCount, 0);
});

test('重启后重放已认领的服务回执，说完就删登记', async (t) => {
  const { bot, replies } = harness(t);
  const runId = 'run_replay_1';
  serviceRunReceiptRouter.track({
    runId,
    serviceSessionId: 'svc',
    toolName: 'catsco_codex',
    conversationSessionKey: SESSION_KEY,
    conversationTopic: TOPIC,
    actorUserId: '38',
  });
  serviceRunReceiptRouter.consume({ receipt_id: 'srcp_replay_1', run_id: runId, status: 'completed' });
  assert.equal(serviceRunReceiptRouter.claimedTasks().length, 1);

  await (bot as any).replayPendingReceipts();

  assert.deepEqual(replies, ['模型已经总结完毕']);
  assert.equal(serviceRunReceiptRouter.claimedTasks().length, 0);
});

test('ECS WebSocket 就绪、到期和结算回执各自确认，摘要不带登录凭据', async t => {
  const { bot, replies, feedback } = harness(t, { paused: true });
  const quoteId = `ecs_${'d'.repeat(32)}`;
  trackQuote(quoteId);
  const client = new CatsClient({ serverUrl: 'ws://127.0.0.1:1', apiKey: 'test-key' });
  const deliveries: Promise<void>[] = [];
  client.on('message', () => assert.fail('租用回执不应发出普通消息事件'));
  client.on('compute_task_receipt', (receipt: CatsComputeTaskReceipt) => {
    deliveries.push(bot.handleComputeTaskReceipt(receipt));
  });
  const ready = { kind: 'ecs', event: 'ready', receipt_id: 'ecs-ready', quote_id: quoteId, machine_index: 0,
    progress: { password: 'synthetic password phrase' } };
  const emitReceipt = async (receipt: object): Promise<void> => {
    (client as any).handleMessage({ compute_task_receipt: receipt });
    await deliveries.at(-1);
  };
  await emitReceipt(ready);
  await emitReceipt(ready);
  await emitReceipt({ ...ready, event: 'expiring', receipt_id: 'ecs-expiring' });
  assert.equal(computeTaskReceiptRouter.pendingCount, 1);
  await emitReceipt({ ...ready, event: 'settled', receipt_id: 'ecs-settled', charged_units: 3_000_000 });
  assert.equal(deliveries.length, 4);
  assert.equal(replies.length, 3);
  assert.match(replies[0], /ECS 租用已就绪.*机器编号 0/);
  assert.match(replies[1], /ECS 租用即将到期/);
  assert.match(replies[2], /ECS 租用已结算.*实际扣费 3\.00 积分/);
  assert.doesNotMatch(JSON.stringify({ replies, feedback }), /synthetic password phrase|Slurm/);
  assert.equal(computeTaskReceiptRouter.pendingCount, 0);
  assert.equal(computeTaskReceiptRouter.claimedTasks().length, 0);
});

test('ECS 重连不会重放正在投递的回执', async t => {
  const { bot, replies } = harness(t, { paused: true });
  const quoteId = `ecs_${'e'.repeat(32)}`;
  trackQuote(quoteId);
  const receipt: CatsComputeTaskReceipt = { kind: 'ecs', event: 'failed', quote_id: quoteId, receipt_id: 'ecs-reconnecting' };
  let releaseReply!: () => void;
  const replyInProgress = new Promise<void>(resolve => { releaseReply = resolve; });
  let replyStarted!: () => void;
  const started = new Promise<void>(resolve => { replyStarted = resolve; });
  bot.sender.reply = async (_topic: string, text: string) => {
    replies.push(text);
    if (replies.length === 1) {
      replyStarted();
      await replyInProgress;
    }
  };
  const delivery = bot.handleComputeTaskReceipt(receipt);
  await started;
  try {
    await bot.replayPendingReceipts();
    assert.equal(replies.length, 1);
  } finally {
    releaseReply();
    await delivery;
  }
  assert.equal(computeTaskReceiptRouter.claimedTasks().length, 0);
});
