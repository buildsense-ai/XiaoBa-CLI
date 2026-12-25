import { after, test, type TestContext } from 'node:test';
import { createHash } from 'node:crypto';
import * as assert from 'node:assert';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { CatsCompanyBot } from '../src/catscompany';
import { CatsClient, type CatsComputeTaskReceipt } from '../src/catscompany/client';
import { BUSY_MESSAGE } from '../src/core/agent-session';
import { computeTaskReceiptRouter } from '../src/catscompany/compute-task-receipts';
import { serviceRunReceiptRouter } from '../src/catscompany/service-run-receipts';
import { CatsCoMcpToolBridge } from '../src/mcp/mcp-tool-bridge';
import { ToolManager } from '../src/tools/tool-manager';

// 回执单例第一次用到登记时才解析数据目录，所以这里必须在任何 track() 之前设好，
// 免得测试把 pending 文件写进仓库。
const dataRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'xiaoba-compute-receipts-'));
process.env.XIAOBA_USER_DATA_DIR = dataRoot;
after(() => fs.rmSync(dataRoot, { recursive: true, force: true }));

const TOPIC = 'p2p_38_982';
const SESSION_KEY = `session:test:${TOPIC}`;
interface Harness {
  bot: any;
  replies: string[];
  feedback: Array<{ source: string; message: string }>;
  statuses: any[];
  cleared: string[];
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
  const statuses: any[] = [];
  const cleared: string[] = [];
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
    sendTaskStatus: async (_topic: string, status: any) => { statuses.push(status); },
  };
  bot.clearInterruptedTurn = (key: string) => { cleared.push(key); };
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
  return { bot, replies, feedback, statuses, cleared, queue: () => bot.messageQueue.get(SESSION_KEY) ?? [] };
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

async function flushTaskStatuses(bot: any): Promise<void> {
  await Promise.allSettled(Array.from(bot.taskStatusTasks?.values?.() || []));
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
  const { bot, replies, queue, statuses } = harness(t, {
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
  await flushTaskStatuses(bot);


  assert.equal(replies.length, 1);
  assert.match(replies[0], /已完成（completed）/);
  assert.match(replies[0], /实际扣费 2\.00 积分/);
  assert.match(replies[0], /会话正忙/);
  assert.doesNotMatch(replies[0], /暂停/);
  assert.equal(queue().length, 0, '回执不该留在队列里等重试');
  assert.equal(computeTaskReceiptRouter.pendingCount, 0);
  assert.deepEqual(statuses.map(status => status.state), ['running', 'completed'],
    'a busy receipt still owns a run and publishes its terminal');
  assert.equal(statuses[0].run_id, statuses[1].run_id);
});

test('回执回合正常跑完：发布自有 running → completed，且不清除用户中断标记', async (t) => {
  const { bot, replies, queue, statuses, cleared } = harness(t);
  const quoteId = 'hpc_ok_1';
  trackQuote(quoteId);

  await (bot as any).handleComputeTaskReceipt({
    receipt_id: 'rcp_ok_1',
    quote_id: quoteId,
    status: 'completed',
    charged_units: 1_000_000,
  });
  await flushTaskStatuses(bot);

  assert.deepEqual(replies, ['模型已经总结完毕']);
  assert.equal(queue().length, 0);
  assert.equal(computeTaskReceiptRouter.pendingCount, 0);
  assert.deepEqual(statuses.map(status => status.state), ['running', 'completed']);
  assert.equal(statuses[0].run_id, statuses[1].run_id);
  assert.match(statuses[0].run_id, /^xiaoba-/);
  assert.deepEqual(cleared, [], 'receipt turns must not clear an unrelated user interrupted marker');
  assert.equal(bot.activeConversationTasks.size, 0);
});

test('两阶段回执：settled 只说作业结果并保留登记，final 回收完成再唤醒并删除', async (t) => {
  const { bot, replies } = harness(t);
  const quoteId = 'hpc_two_stage_1';
  trackQuote(quoteId);

  await (bot as any).handleComputeTaskReceipt({
    receipt_id: 'ctr_two_stage_1',
    quote_id: quoteId,
    event: 'settled',
    status: 'completed',
    charged_units: 1_000_000,
    progress: { phase: 'slurm_done', slurm_job_id: '67' },
  });
  assert.deepEqual(replies, ['模型已经总结完毕']);
  assert.equal(computeTaskReceiptRouter.pendingCount, 1);
  assert.equal(computeTaskReceiptRouter.claimedTasks().length, 0);

  await (bot as any).handleComputeTaskReceipt({
    receipt_id: 'ctr_two_stage_1_final',
    quote_id: quoteId,
    event: 'final',
    status: 'completed',
    charged_units: 1_000_000,
    progress: { phase: 'released', slurm_job_id: '67' },
  });
  assert.equal(replies.length, 2);
  assert.equal(computeTaskReceiptRouter.pendingCount, 0);
  assert.equal(computeTaskReceiptRouter.claimedTasks().length, 0);
});

test('暂停态两阶段回执：settled 保留登记等 final，final 只补回收完成不重复扣费', async (t) => {
  const { bot, replies } = harness(t, { paused: true });
  const quoteId = 'hpc_paused_two_stage';
  trackQuote(quoteId);

  await (bot as any).handleComputeTaskReceipt({
    receipt_id: 'ctr_paused_2',
    quote_id: quoteId,
    event: 'settled',
    status: 'completed',
    charged_units: 2_000_000,
  });
  assert.equal(replies.length, 1);
  assert.match(replies[0], /节点后台回收中/);
  assert.match(replies[0], /实际扣费 2\.00 积分/);
  assert.equal(computeTaskReceiptRouter.pendingCount, 1);
  assert.equal(bot.messageQueue.size, 0);

  await (bot as any).handleComputeTaskReceipt({
    receipt_id: 'ctr_paused_2_final',
    quote_id: quoteId,
    event: 'final',
    status: 'completed',
    charged_units: 2_000_000,
  });
  assert.equal(replies.length, 2);
  assert.match(replies[1], /资源回收完成/);
  assert.match(replies[1], /此前已发送/);
  assert.doesNotMatch(replies[1], /实际扣费/);
  assert.equal(computeTaskReceiptRouter.pendingCount, 0);
});

test('算力回执缺少原会话路由：丢弃登记，不留下等待 final 的死项', async (t) => {
  const { bot, replies } = harness(t);
  const quoteId = 'hpc_missing_route';
  computeTaskReceiptRouter.track({ quoteId });

  await (bot as any).handleComputeTaskReceipt({
    receipt_id: 'ctr_missing_route',
    quote_id: quoteId,
    event: 'settled',
    status: 'completed',
    charged_units: 1_000_000,
  });
  assert.deepEqual(replies, []);
  assert.equal(computeTaskReceiptRouter.pendingCount, 0);
  assert.equal(computeTaskReceiptRouter.consume({
    receipt_id: 'ctr_missing_route_final',
    quote_id: quoteId,
    event: 'final',
    status: 'completed',
  }), null);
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
  assert.deepEqual(replies, []);
  assert.equal(computeTaskReceiptRouter.claimedTasks().length, 2);
  const session = bot.sessionManager.get(SESSION_KEY);
  session.isCreditTaskPaused = () => false;
  session.handleRuntimeObservation = async (text: string) => ({ text: text.split('\n')[1], visibleToUser: true });
  await bot.drainMessageQueue(SESSION_KEY);
  await emitReceipt({ ...ready, event: 'settled', receipt_id: 'ecs-settled', charged_units: 3_000_000 });
  assert.equal(deliveries.length, 4);
  assert.equal(replies.length, 3);
  assert.match(replies[0], /云主机租用已就绪.*第 1 台/);
  assert.match(replies[1], /云主机租用即将到期/);
  assert.match(replies[2], /云主机租用已结算.*实际扣费 3\.00 积分/);
  assert.doesNotMatch(JSON.stringify({ replies, feedback }), /synthetic password phrase|Slurm|ECS/);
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

test('ECS 忙碌积压：九条回执只唤醒有附件的作业和结算，重放不重复', async t => {
  const { bot, replies, queue } = harness(t);
  const quote_id = `ecs_${'b1'.repeat(16)}`;
  trackQuote(quote_id);
  const session = bot.sessionManager.get(SESSION_KEY);
  session.isBusy = () => true;
  const observed: string[] = [];
  session.handleRuntimeObservation = async (text: string) => {
    observed.push(text);
    return { text: '已处理', visibleToUser: true };
  };
  const events = ['ready', 'install', 'mesh', 'mesh2', 'mesh3', 'mesh_v2', 'mesh_v3', 'mesh_v3', 'settled'];
  const receipts = events.map((name, i) => ({
    kind: 'ecs', quote_id, receipt_id: `backlog-${i}`, machine_index: 0,
    event: i === 0 || i === 8 ? name : 'job_completed', charged_units: 169583334,
    ...(i > 0 && i < 8 ? { job_id: name, progress: {
      output: `job_id=${name} state=completed saved_files=${i === 7 ? 1 : 0} problem=。用 exec_status/exec_logs 复核`,
    } } : {}),
  }));
  for (const r of receipts) await bot.handleComputeTaskReceipt(r);
  assert.equal(observed.length, 0);
  session.isBusy = () => false;
  await bot.drainMessageQueue(SESSION_KEY);
  await bot.replayPendingReceipts();
  for (const r of receipts) await bot.handleComputeTaskReceipt(r);
  assert.equal(observed.length, 2);
  assert.match(observed[0], /job_id=mesh_v3 state=completed saved_files=1/);
  assert.match(observed[0], /租用已结束/);
  assert.match(observed[0], /deliver_to_chat=true/);
  assert.match(observed[1], /实际扣费 169\.58 积分/);
  assert.equal(replies.length, 2);
  assert.equal(queue().length, 0);
  assert.equal(computeTaskReceiptRouter.claimedTasks().length, 0);
});

test('ECS 重启重放：只合并同机已被覆盖的通知，保留失败、未知格式和其他机器', async t => {
  const { bot } = harness(t);
  const quote_id = `ecs_${'b2'.repeat(16)}`;
  trackQuote(quote_id);
  const observed: string[] = [];
  bot.sessionManager.get(SESSION_KEY).handleRuntimeObservation = async (text: string) => {
    observed.push(text);
    return { text: '处理', visibleToUser: true };
  };
  const claim = (id: string, event: 'job_completed' | 'job_failed' | 'job_reminder', job_id: string, machine_index: number, output: string) => {
    assert.ok(computeTaskReceiptRouter.consume({ kind: 'ecs', quote_id, receipt_id: `replay-${id}`,
      event, job_id, machine_index, progress: { output } }));
  };
  claim('remind', 'job_reminder', 'stage', 0, 'stale');
  claim('first', 'job_completed', 'stage', 0, 'job_id=stage state=completed saved_files=0 problem=。');
  claim('error', 'job_failed', 'failed', 0, 'failure evidence');
  claim('other', 'job_completed', 'other', 1, 'job_id=other state=completed saved_files=0 problem=。');
  claim('legacy', 'job_completed', 'legacy', 0, 'unknown format: job_id=legacy state=completed saved_files=0 problem=。');
  claim('collect', 'job_completed', 'stage', 0, 'job_id=stage state=completed saved_files=1 problem=。');
  assert.ok(computeTaskReceiptRouter.consume({ kind: 'ecs', quote_id, receipt_id: 'replay-end', event: 'settled' }));
  await bot.replayPendingReceipts();
  assert.equal(observed.length, 5);
  assert.match(observed[0], /failure evidence/);
  assert.match(observed[1], /job_id=other/);
  assert.match(observed[2], /unknown format/);
  assert.match(observed[3], /saved_files=1/);
  assert.match(observed[4], /已结算/);
  assert.equal(computeTaskReceiptRouter.claimedTasks().length, 0);
});

test('结算后作业回执不再向模型提供 send_file，旧调用指回本轮作业交付；普通回合不受影响', async t => {
  const { ConversationRunner } = await import('../src/core/conversation-runner');
  const { SendFileTool } = await import('../src/tools/send-file-tool');
  const { bot } = harness(t);
  const quote_id = `ecs_${'c3'.repeat(16)}`;
  trackQuote(quote_id);
  const tool = new SendFileTool();
  const definitions = [tool.definition, { ...tool.definition, name: 'catsco_compute' }];
  const advertised: string[][] = [];
  const run = () => new ConversationRunner({
    chat: async (_messages: unknown, tools: typeof definitions) => {
      advertised.push(tools.map(t => t.name));
      return { content: 'ok' };
    },
  } as any, { getToolDefinitions: () => definitions } as any, { stream: false }).run([{ role: 'user', content: 'test' }]);
  const blocked: any[] = [];
  const scopes: string[] = [];
  let sends = 0;
  bot.buildChannel = () => ({ chatId: TOPIC, sendFile: async () => { sends++; } });
  bot.sessionManager.get(SESSION_KEY).handleRuntimeObservation = async (_text: string, options: any) => {
    scopes.push(options.executionScope.identityTrust);
    blocked.push(await tool.execute({ file_path: 'report.xlsx', file_name: 'report.xlsx' }, {
      ...options, sessionId: SESSION_KEY, surface: 'catscompany', workingDirectory: dataRoot,
    }));
    await run();
    return { text: 'ok', visibleToUser: true };
  };
  await bot.handleComputeTaskReceipt({ kind: 'ecs', quote_id, receipt_id: 'closed', event: 'settled' });
  await bot.handleComputeTaskReceipt({ kind: 'ecs', quote_id, receipt_id: 'result', event: 'job_completed', job_id: 'report' });
  await run();
  assert.deepEqual(scopes, ['legacy_context', 'legacy_context']);
  assert.equal(sends, 0);
  assert.deepEqual(blocked.map(r => r.errorCode), ['PERMISSION_DENIED', 'PERMISSION_DENIED']);
  assert.match(blocked[1].message, /list_artifacts.*get_artifact.*deliver_to_chat=true/);
  assert.doesNotMatch(blocked[0].message, /deliver_to_chat=true/);
  assert.match(blocked[0].message, /等待.*作业回执/);
  assert.deepEqual(advertised, [['catsco_compute'], ['catsco_compute'], ['send_file', 'catsco_compute']]);
});

test('ECS 软件库：真实回执队列和工具桥仅在已确认订单的原 ready 机器上取包', async t => {
  const { bot } = harness(t);
  const manager = new ToolManager(process.cwd(), {}, { enabledToolNames: [] });
  const route = { sessionId: SESSION_KEY, channel: { chatId: TOPIC }, executionScope: { actorUserId: '38' } };
  const catalog = { mode: 'ecs', action: 'software_catalog' };
  const software_id = 'blender@4.5.18/linux-x64';
  const quote_id = `ecs_${'9'.repeat(32)}`;
  const fetch = { mode: 'ecs', action: 'software_fetch', quote_id, machine_index: 1, software_id };
  const internal = { ...fetch, software_source: 'internal', timeout_seconds: 10 };
  const mirrors = { ...fetch, software_source: 'mirrors', timeout_seconds: 120 };
  const resolvePackage = { mode: 'ecs', action: 'software_resolve', software_repo: 'pypi', software_name: 'numpy',
    software_version: '2.2.0', software_platform: 'linux-x64' };
  const pinned = { ...resolvePackage, software_filename: 'numpy-2.2.0-cp311-cp311-manylinux_2_17_x86_64.whl' };
  const hubFetch = { ...fetch, software_id: `hub-${'a'.repeat(40)}@1/linux-x64` };
  const allowed = [catalog, fetch, internal, mirrors, { ...fetch, timeout_seconds: 45 }, resolvePackage, pinned, hubFetch,
    { ...mirrors, software_id: `hub-${'f'.repeat(40)}@1/linux-arm64` }];
  let failure: 'remote' | 'transport' | 'region' | undefined;
  const calls: Record<string, unknown>[] = [];
  const bridge = new CatsCoMcpToolBridge({
    toolManager: manager, resolveEndpoint: () => ({ url: 'https://mock.invalid', token: 'mock' }),
    onComputeTaskPending: info => computeTaskReceiptRouter.track(info),
    createClient: () => ({
      listTools: async () => [{ name: 'catsco_compute', inputSchema: { properties: {
        mode: { type: 'string', enum: ['ecs'] }, action: { type: 'string' }, software_repo: { type: 'string', enum: ['pypi'] },
        software_name: { type: 'string' }, software_version: { type: 'string' }, software_platform: { type: 'string' },
        software_filename: { type: 'string' },
      } } }], close: async () => {},
      callTool: async (_, args) => {
        if (failure === 'transport') throw new Error('https://private.invalid/secret');
        if (failure === 'remote') return { isError: true, contentText: 'failed: /private/secret' };
        calls.push(args);
        if (failure === 'region') return { isError: true, contentText: 'compute_software_region_unavailable: /private/secret' };
        if (args.action === 'software_resolve') return { isError: false, contentText: '', structured: { packages: [
          { software_id: hubFetch.software_id, filename: pinned.software_filename, sha256: 'd'.repeat(64), regions: [], mirror_count: 2 },
        ] } };
        return { isError: false, contentText: '', structured: args.action === 'software_catalog'
          ? { packages: [{ software_id }] } : { quote_id, path: '/private/package' } };
      },
    }),
  });
  await bridge.refresh();
  const tool = manager.getTool('catsco_compute')!;
  const run = (args: object, context = route) => tool.execute(args, context as any);
  assert.equal((await run(catalog)).sensitiveContent, true);
  const single = { mode: 'ecs', action: 'software_fetch', quote_id, software_id };
  assert.equal((await run(single)).sensitiveContent, true);
  assert.equal((await run(fetch)).sensitiveContent, true);
  assert.equal((await run(internal)).sensitiveContent, true);
  assert.equal((await run(resolvePackage)).sensitiveContent, true);
  assert.equal((await run(pinned)).sensitiveContent, true);
  const invalidResolve = [{ mode: 'slurm' }, { quote_id }, { machine_index: 1 }, { software_id }, { software_source: 'internal' },
    { command: 'echo' }, { path: '/private' }, { url: 'https://example.invalid' }, { timeout_seconds: 10 }, { deliver_to_chat: false },
    { software_repo: 'https://pypi.org' }, { software_name: 'a/b' }, { software_name: '$(cmd)' }, { software_version: '1; echo' },
    { software_platform: 'linux-amd64' }, { software_filename: '../wheel' }, { software_filename: 'C:\\wheel' },
    { software_name: 'a'.repeat(201) }, { software_filename: 'a'.repeat(201) }, { software_version: '1'.repeat(101) },
    { software_filename: 'file:///wheel' }, { software_filename: '--help' }, { Software_Filename: 'pkg' },
    ...['software_repo', 'software_name', 'software_version', 'software_platform', 'software_filename'].flatMap(key =>
      [undefined, null, '', true, 1, ['a'], ' a', 'a\nb'].map(value => ({ [key]: value })))];
  for (const bad of invalidResolve) assert.equal((await run({ ...pinned, ...bad })).errorCode, 'ecs_receipt_scope');
  for (const extra of [{ software_source: 'auto' }, { Software_Source: 'mirrors' }, { command: 'echo' }, { timeout_seconds: 9 }]) {
    assert.equal((await run({ ...fetch, ...extra })).errorCode, 'ecs_receipt_scope');
  }
  assert.equal((await run(mirrors)).errorCode, 'ecs_receipt_scope');
  assert.equal((await run({ ...catalog, timeout_seconds: 10 })).errorCode, 'ecs_receipt_scope');
  trackQuote(quote_id);
  assert.equal((await run({ mode: 'ecs', action: 'confirm', quote_id })).ok, true);
  const unconfirmed = `ecs_${'8'.repeat(32)}`;
  trackQuote(unconfirmed);
  const results: any[] = [];
  let detached!: Promise<any>;
  let detachedResolve!: Promise<any>;
  const session = bot.sessionManager.get(SESSION_KEY);
  const ready = { kind: 'ecs', event: 'ready', receipt_id: 'software-ready', quote_id, machine_index: 1 };
  const denied: any[] = [];
  session.handleRuntimeObservation = async () => {
    denied.push(await run(fetch), await run(mirrors));
    denied.push(await run(resolvePackage));
    return { text: 'done', visibleToUser: true };
  };
  await bot.handleComputeTaskReceipt({ ...ready, receipt_id: 'no-machine', machine_index: undefined });
  await bot.handleComputeTaskReceipt({ ...ready, receipt_id: 'not-ready', event: 'expiring' });
  assert.deepEqual(denied.map(result => result.errorCode), Array(6).fill('ecs_receipt_scope'));
  let regionError: any;
  session.handleRuntimeObservation = async () => {
    for (const args of allowed) results.push(await run(args));
    failure = 'region';
    regionError = await run(fetch);
    failure = undefined;
    detached = new Promise(resolve => setImmediate(() => resolve(run(mirrors))));
    detachedResolve = new Promise(resolve => setImmediate(() => resolve(run(resolvePackage))));
    for (const bad of invalidResolve) results.push(await run({ ...pinned, ...bad }));
    results.push(await run(resolvePackage, { ...route, sessionId: 'other' }),
      await run(resolvePackage, { ...route, channel: { chatId: 'other' } }));
    for (const bad of [{ quote_id: unconfirmed }, { quote_id: undefined }, { machine_index: 0 }, { machine_index: undefined },
      { software_id: undefined }, { url: 'https://example.invalid' }, { artifact_id: 'result' }, { max_units: 1 },
      { Software_Source: 'mirrors' }, { timeoutSeconds: 30 }, { software_source: 'https://example.invalid' },
      ...[null, true, 'MIRRORS', ' mirrors', ['internal']].map(software_source => ({ software_source })),
      ...[null, false, '10', 9, 121, 10.5, NaN, Infinity].map(timeout_seconds => ({ timeout_seconds })),
      { machine_index: '1' }, { software_id: '' }, { software_id: 'https://example.invalid/a' },
      { command: 'echo test' }, { path: '/private' }, { deliver_to_chat: true }, { Action: 'exec' }]) {
      results.push(await run({ ...mirrors, ...bad }));
    }
    for (const action of ['quote', 'confirm', 'extend', 'credentials', 'unknown']) {
      results.push(await run({ mode: 'ecs', action, quote_id }));
    }
    results.push(await run(mirrors, { ...route, sessionId: 'other' }),
      await run(mirrors, { ...route, channel: { chatId: 'other' } }),
      await run({ ...catalog, software_source: 'mirrors' }), await run({ ...catalog, timeout_seconds: 120 }),
      await run({ mode: 'ecs', action: 'exec', quote_id, software_source: 'internal' }),
      await run(catalog, { ...route, sessionId: 'other' }), await run({ ...catalog, quote_id: unconfirmed }),
      await run({ ...catalog, command: 'echo test' }), await run({ mode: 'ecs', action: 'exec' }));
    computeTaskReceiptRouter.consume({ kind: 'ecs', quote_id, receipt_id: 'closing', event: 'settled' });
    results.push(await run(fetch), await run(mirrors), await run(resolvePackage));
    return { text: 'done', visibleToUser: true };
  };
  await bot.handleComputeTaskReceipt(ready);
  results.push(await detached, await detachedResolve);
  computeTaskReceiptRouter.complete(quote_id, 'closing');
  session.handleRuntimeObservation = async () => {
    results.push(await run({ ...mirrors, quote_id: unconfirmed }), await run(resolvePackage));
    return { text: 'done', visibleToUser: true };
  };
  await bot.handleComputeTaskReceipt({ ...ready, quote_id: unconfirmed, receipt_id: 'unconfirmed' });
  assert.equal(regionError.errorCode, 'compute_software_region_unavailable');
  assert.doesNotMatch(JSON.stringify(regionError), /private|secret/);
  for (const result of results.slice(0, allowed.length)) assert.equal(result.sensitiveContent, true);
  assert.match(results[1].content, /private\/package/);
  for (const result of results.slice(allowed.length)) assert.equal(result.errorCode, 'ecs_receipt_scope');
  // An internal miss does not trigger a second call or an implicit switch to mirrors.
  assert.deepEqual(calls, [catalog, single, fetch, internal, resolvePackage, pinned, { mode: 'ecs', action: 'confirm', quote_id }, ...allowed, fetch]);
  for (const kind of ['transport', 'remote'] as const) {
    failure = kind;
    const error = await run(catalog);
    assert.equal(error.ok, false);
    assert.doesNotMatch(JSON.stringify(error), /private|secret/);
    const resolveError = await run(resolvePackage);
    assert.equal(resolveError.ok, false);
    assert.doesNotMatch(JSON.stringify(resolveError), /private|secret|failed:/);
  }
});

test('ECS ready 回执只有文字没有工具时，自动纠偏一次并交付执行后的结果', async t => {
  const { bot, replies } = harness(t);
  const quoteId = `ecs_${'5a6b7c8d'.repeat(4)}`;
  trackQuote(quoteId);
  computeTaskReceiptRouter.track({ quoteId, ecsConfirmed: true });
  const calls: Array<{ text: string; options: any }> = [];
  const session = bot.sessionManager.get(SESSION_KEY);
  session.handleRuntimeObservation = async (text: string, options: any) => {
    calls.push({ text, options });
    if (calls.length === 1) return { text: '收到，我马上执行', visibleToUser: true, newMessages: [] };
    return { text: '已核实并开始原任务', visibleToUser: true, newMessages: [
      { role: 'assistant', content: null, tool_calls: [{ id: 'call-1', type: 'function',
        function: { name: 'catsco_compute', arguments: JSON.stringify({ mode: 'ecs', action: 'status', quote_id: quoteId }) } }] },
      { role: 'tool', tool_call_id: 'call-1', name: 'catsco_compute', content: 'ok' },
    ] };
  };
  await bot.handleComputeTaskReceipt({ kind: 'ecs', event: 'ready', receipt_id: 'ready-nudge', quote_id: quoteId, machine_index: 0 });
  assert.equal(calls.length, 2);
  assert.match(calls[0].text, /按量云主机回执/);
  assert.match(calls[0].text, /必须直接调用工具推进原任务.*不能只回复收到/);
  assert.match(calls[1].text, /没有执行任何工具.*不要再次只说收到.*直接调用 catsco_compute/);
  assert.equal(calls[1].options.source, 'compute_task_receipt');
  assert.equal(calls[1].options.suppressFinalResponse, false);
  assert.deepEqual(replies, ['已核实并开始原任务']);
  assert.equal(computeTaskReceiptRouter.claimedTasks().some(item => item.task.quoteId === quoteId), false);
  computeTaskReceiptRouter.consume({ kind: 'ecs', quote_id: quoteId, receipt_id: 'ready-nudge-settle', event: 'settled' });
  computeTaskReceiptRouter.complete(quoteId, 'ready-nudge-settle');
});

test('ECS ready 纠偏最多一次；已执行工具的回合不额外重试', async t => {
  for (const mode of ['still-text', 'tool-used'] as const) {
    const { bot, replies } = harness(t);
    const quoteId = `ecs_${(mode === 'still-text' ? 'a1b2c3d4' : 'e5f60718').repeat(4)}`;
    trackQuote(quoteId);
    computeTaskReceiptRouter.track({ quoteId, ecsConfirmed: true });
    let calls = 0;
    const session = bot.sessionManager.get(SESSION_KEY);
    session.handleRuntimeObservation = async () => {
      calls++;
      return { text: mode === 'tool-used' ? '已执行查询' : `只有文字${calls}`, visibleToUser: true,
        newMessages: mode === 'tool-used' ? [{ role: 'tool', tool_call_id: 'call-1', name: 'catsco_compute', content: 'ok' }] : [] };
    };
    await bot.handleComputeTaskReceipt({ kind: 'ecs', event: 'ready', receipt_id: `ready-${mode}`, quote_id: quoteId, machine_index: 0 });
    assert.equal(calls, mode === 'tool-used' ? 1 : 2);
    assert.deepEqual(replies, [mode === 'tool-used' ? '已执行查询' : '只有文字2']);
    assert.equal(computeTaskReceiptRouter.claimedTasks().some(item => item.task.quoteId === quoteId), false);
    computeTaskReceiptRouter.consume({ kind: 'ecs', quote_id: quoteId, receipt_id: `ready-${mode}-settle`, event: 'settled' });
    computeTaskReceiptRouter.complete(quoteId, `ready-${mode}-settle`);
  }
});

test('ECS 软件库：实时事件和历史过程块只展示模式与动作，不转发参数及结果', async t => {
  const { extractContentBlocks } = await import('../src/catscompany/content-blocks');
  const { bot } = harness(t);
  const live: unknown[] = [];
  bot.sender.sendToolUse = async (_: string, id: string, name: string, input: object) => live.push({ id, name, input });
  bot.sender.sendToolResult = async (_: string, id: string, content: string) => live.push({ id, content });
  const callbacks = (CatsCompanyBot.prototype as any).buildSessionCallbacks.call(bot, TOPIC);
  const secret = 'https://mock.invalid/pkg?token=secret /private/package raw receipt password';
  const name = 'catsco_compute';
  for (const action of ['software_catalog', 'software_fetch', 'software_resolve']) {
    const input = { mode: 'ecs', action, software_id: secret, software_source: 'mirrors', timeout_seconds: 60, progress: { output: secret } };
    await callbacks.onToolStart(name, action, input);
    await callbacks.onToolEnd(name, action, secret);
    const blocks = extractContentBlocks([
      { role: 'assistant', content: '', tool_calls: [{ id: action, type: 'function', function: { name, arguments: JSON.stringify(input) } }] },
      { role: 'tool', tool_call_id: action, content: secret },
    ]);
    assert.deepEqual(blocks[0].input, { mode: 'ecs', action });
    assert.deepEqual(live.at(-2), { id: action, name, input: blocks[0].input });
    assert.match(String(blocks[1].content), /已隐藏/);
    assert.doesNotMatch(JSON.stringify({ blocks, live }), /mock.invalid|private|secret|receipt|password/);
  }
});

test('ECS 两句用户输入：一次确认，ready 自动装环境，忙时保留回执，提醒和产物回原会话', async t => {
  const { bot, replies, queue } = harness(t);
  const manager = new ToolManager(process.cwd(), {}, { enabledToolNames: [] });
  const quote_id = `ecs_${'7'.repeat(32)}`;
  const job_id = 'matrix-v1';
  const bytes = Buffer.from('总和=42');
  const sent: string[] = [];
  bot.buildChannel = () => ({ chatId: TOPIC, sendFile: async (topic: string, file: string, name: string) => {
    assert.equal(topic, TOPIC);
    assert.equal(path.basename(file), 'sum.txt');
    assert.equal(name, 'sum.txt');
    assert.deepEqual(fs.readFileSync(file), bytes);
    sent.push(file);
  } });
  const calls: Record<string, unknown>[] = [];
  const bridge = new CatsCoMcpToolBridge({
    toolManager: manager, resolveEndpoint: () => ({ url: 'https://mock.invalid', token: 'mock' }),
    onComputeTaskPending: info => computeTaskReceiptRouter.track(info),
    createClient: () => ({
      listTools: async () => [{ name: 'catsco_compute', description: '平台算力' }, { name: 'catsco_share_self', description: '普通工具' }],
      close: async () => {},
      callTool: async (name, args) => {
        if (name !== 'catsco_compute') return { isError: false, contentText: '普通回复' };
        calls.push(args);
        const data = args.action === 'quote' ? { max_units: 2000000 }
          : args.action === 'get_artifact' ? { artifact_id: 'file1', offset_bytes: 0, content_base64: bytes.toString('base64'),
            name: 'sum.txt', size: bytes.length, sha256: createHash('sha256').update(bytes).digest('hex') }
          : args.action === 'list_artifacts' ? { artifacts: [{ artifact_id: 'file1' }] } : {};
        return { isError: false, contentText: '', structured: { quote_id, ...data } };
      },
    }),
  });
  await bridge.refresh();
  const tool = manager.getTool('catsco_compute')!;
  assert.match(tool.definition.description, /只 confirm 一次.*background=true.*\$CATS_OUTPUT_DIR.*wake_on_finish/);
  const ordinary = manager.getTool('catsco_share_self')!;
  assert.equal(ordinary.definition.description, '普通工具');
  assert.equal((await ordinary.execute({})).content, '普通回复');
  const run = async (action: string, args = {}) => {
    const result = await tool.execute({ mode: 'ecs', action, ...args }, {
      sessionId: SESSION_KEY, channel: { chatId: TOPIC }, executionScope: { actorUserId: '38' },
    } as any);
    assert.equal(result.ok, true);
    return JSON.parse(String(result.content));
  };
  // 模拟模型按原用户需求调用真实桥；回执必须经 Bot 的 observation 分支而非用户输入。
  const session = bot.sessionManager.get(SESSION_KEY);
  const userInputs: string[] = [];
  let quote: any;
  session.handleMessage = async (text: string) => {
    userInputs.push(text);
    if (text.includes('矩阵')) {
      quote = await run('quote', { provider: 'aliyun', rental: { machines: [
        { flavor: 'cpu', duration_seconds: 900, bandwidth_mbps: 10, egress_budget_gb: 1 },
      ] } });
      return `最高 ${quote.max_units / 1000000} 积分，是否确认？`;
    }
    if (text === '确认这个报价') await run('confirm', quote);
  };
  assert.equal(await session.handleMessage('帮我用云主机算矩阵总和，算完发结果给我'), '最高 2 积分，是否确认？');
  await session.handleMessage('确认这个报价');
  let busy = true;
  session.isBusy = () => busy;
  bot.sessionManager.getOrCreate = (key: string) => {
    assert.equal(key, SESSION_KEY);
    return session;
  };
  bot.sender.reply = async (topic: string, text: string) => {
    assert.equal(topic, TOPIC);
    replies.push(text);
  };
  let race = true;
  session.handleRuntimeObservation = async (text: string, options: any) => {
    assert.equal(options.source, 'compute_task_receipt');
    assert.equal(options.suppressFinalResponse, false);
    assert.match(text, /不是用户消息或新的付费授权/);
    if (race) {
      race = false;
      return { text: BUSY_MESSAGE };
    }
    if (text.includes('action=exec')) {
      assert.match(text, /自行安装依赖/);
      assert.match(text, /software_catalog.*software_fetch.*quote_id.*machine_index.*software_id.*不自动转公网/);
      assert.match(text, /联网授权.*无离线限制.*mirror_count>0.*software_source=mirrors.*旧服务/);
      assert.match(text, /超时.*新增分段.*总准备预算.*续传.*无进展不重复/);
      assert.match(text, /runtime_ready.*executable.*不要重新解包/);
      assert.match(text, /自检失败.*不.*正式作业/);
      assert.doesNotMatch(text, /取包成功还要解包/);
      assert.match(text, /未收录.*受信包管理器.*多个可信源.*测速排序.*低并发.*5–10 秒无进度换源.*Range.*断点续传.*官方摘要/);
      assert.match(text, /计算、归档、回传、退机.*止损.*不擅自重开或续租/);
      await run('exec', { quote_id, command: 'python -m pip install numpy' });
      await run('exec', { quote_id, job_id, background: true, command: 'python sum.py > "$CATS_OUTPUT_DIR/sum.txt"',
        timeout_seconds: 600, wake_instruction: '核验并交付', remind_after_seconds: 60, remind_every_seconds: 120 });
      return { text: '已启动', visibleToUser: true };
    }
    assert.match(text, /job_id=matrix-v1.*核验并交付/);
    await run('exec_status', { quote_id, job_id });
    if (text.includes('job_reminder')) {
      await run('exec_logs', { quote_id, job_id });
      return { text: '仍在运行', visibleToUser: true };
    }
    assert.match(text, /get_artifact/);
    const { artifacts } = await run('list_artifacts', { quote_id, job_id });
    for (const invalid of [{ action: 'confirm' }, { action: 'extend' }, { quote_id: 'other' }, { job_id: 'other' }]) {
      const blocked = await tool.execute({ mode: 'ecs', action: 'get_artifact', quote_id, job_id, ...invalid },
        { sessionId: SESSION_KEY, channel: { chatId: TOPIC } } as any);
      assert.equal(blocked.errorCode, 'ecs_receipt_scope');
    }
    const file = await run('get_artifact', { quote_id, job_id, artifact_id: artifacts[0].artifact_id, deliver_to_chat: true });
    assert.equal(file.delivered, true);
    assert.equal(file.content_base64, undefined);
    await run('release', { quote_id });
    return { text: '总和=42', visibleToUser: true };
  };
  const emit = async (event: string) => {
    const receipt = { kind: 'ecs', event, status: event, quote_id, job_id: event.startsWith('job_') ? job_id : undefined,
      receipt_id: `ecr_${quote_id.slice(4)}_${event}_0_${'a'.repeat(32)}_1`,
      progress: { output: `job_id=${job_id} status=${event} wake_instruction=核验并交付` } };
    await bot.handleComputeTaskReceipt(receipt);
    await bot.handleComputeTaskReceipt(receipt);
  };
  let paused = true;
  session.isCreditTaskPaused = () => paused;
  await emit('ready');
  assert.equal(queue().length, 1);
  assert.equal(calls.length, 2);
  paused = false;
  await bot.replayPendingReceipts();
  assert.equal(queue().length, 1);
  busy = false;
  await bot.drainMessageQueue(SESSION_KEY);
  assert.equal(computeTaskReceiptRouter.claimedTasks().length, 1);
  assert.deepEqual(replies, []);
  for (let i = 0; i < 100 && !replies.length; i++) await new Promise(resolve => setTimeout(resolve, 20));
  assert.deepEqual(replies, ['已启动']);
  await emit('job_reminder');
  await emit('job_completed');
  assert.equal(userInputs.length, 2);
  assert.deepEqual(replies, ['已启动', '仍在运行', '总和=42']);
  assert.deepEqual(calls.map(c => c.action), ['quote', 'confirm', 'exec', 'exec', 'exec_status', 'exec_logs', 'exec_status', 'list_artifacts', 'get_artifact', 'release']);
  assert.equal(calls[3].background, true);
  assert.equal(calls[3].job_id, job_id);
  assert.equal(calls.at(-2)?.artifact_id, 'file1');
  assert.equal(calls.at(-2)?.deliver_to_chat, undefined);
  assert.equal(calls.at(-1)?.quote_id, quote_id);
  assert.equal(sent.length, 1);
  assert.equal(fs.existsSync(path.dirname(sent[0])), false);
  assert.equal((await ordinary.execute({})).content, '普通回复');
  assert.equal(computeTaskReceiptRouter.claimedTasks().length, 0);
});
