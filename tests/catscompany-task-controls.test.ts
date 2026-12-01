import { describe, test } from 'node:test';
import * as assert from 'node:assert';
import { CatsCompanyBot } from '../src/catscompany';
import type { MessageContext } from '../src/catscompany/client';
import {
  buildTaskControlResultMetadata,
  isTaskControlMessage,
  parseTaskControlCommand,
  TASK_CONTROL_CAPABILITY,
  TASK_FOLLOWUP_MAX_BYTES,
  TASK_FOLLOWUP_TTL_MS,
} from '../src/catscompany/task-controls';
import { ConversationRunner } from '../src/core/conversation-runner';
import { Message } from '../src/types';
import { ToolDefinition, ToolExecutor, ToolResult } from '../src/types/tool';

const usage = { promptTokens: 1, completionTokens: 1, totalTokens: 2 };
const SESSION_KEY = 'cc_user:usr7';
const TOPIC = 'p2p_7_43';
const RUN_ID = 'xiaoba-run-1';
const REQUEST_ID = 'req-1';

function controlContext(
  overrides: Partial<MessageContext> = {},
  metadata: Record<string, unknown> = {},
): MessageContext {
  return {
    topic: TOPIC,
    senderId: 'usr7',
    text: '',
    type: 'stream_delta',
    isGroup: false,
    seq: 0,
    metadata: {
      stream_event: 'task_control',
      control: 'stop_task',
      stream_id: REQUEST_ID,
      run_id: RUN_ID,
      target_bot_uid: 43,
      ...metadata,
    },
    ...overrides,
  };
}

interface Receipt {
  topic: string;
  streamId: string;
  runId: string;
  requesterUid: string;
  result: string;
}

interface Harness {
  bot: any;
  receipts: Receipt[];
  task: any;
  stopGenerations: Map<string, number>;
  statuses: string[];
  interrupts: number;
}

function createConnector(options: {
  taskOverrides?: Record<string, unknown>;
  queue?: Array<Record<string, unknown>>;
  retiredRunIds?: string[];
} = {}): Harness {
  const bot = Object.create(CatsCompanyBot.prototype) as any;
  bot.botUid = 'usr43';
  bot.shuttingDown = false;
  bot.messageQueue = new Map<string, unknown[]>();
  if (options.queue?.length) bot.messageQueue.set(SESSION_KEY, [...options.queue]);
  bot.subAgentCompletionBatches = new Map();
  bot.sessionStopGenerations = new Map<string, number>();
  bot.sessionClearGenerations = new Map<string, number>();
  bot.taskControlFollowUps = new Map();
  bot.retiredRunIDs = new Set<string>(options.retiredRunIds ?? []);
  bot.retiredRunOrder = [...(options.retiredRunIds ?? [])];
  bot.activeSessionMessageHandlers = new Map<string, number>();
  bot.activeConversationTasks = new Map<string, any>();

  const task = {
    runID: RUN_ID,
    topic: TOPIC,
    finished: false,
    originatingSenderId: 'usr7',
    artifactTaskRef: undefined,
    dispatchedAsTool: false,
    ...options.taskOverrides,
  };
  bot.activeConversationTasks.set(SESSION_KEY, task);

  const receipts: Receipt[] = [];
  const statuses: string[] = [];
  const harness: Harness = {
    bot,
    receipts,
    task,
    stopGenerations: bot.sessionStopGenerations,
    statuses,
    interrupts: 0,
  };
  bot.sender = {
    sendTaskControlResult: async (topic: string, receipt: any) => {
      receipts.push({ topic, ...receipt });
    },
    reply: async () => 0,
  };
  bot.sessionManager = {
    get: () => ({
      requestInterrupt: () => { harness.interrupts += 1; },
      isBusy: () => true,
    }),
    getOrCreate: () => ({ requestInterrupt: () => { harness.interrupts += 1; } }),
  };
  // Task status publication and the durable interruption marker are not what
  // these tests assert; keep them off the wire and off the filesystem.
  bot.enqueueConversationTaskStatus = () => { statuses.push('status'); };
  bot.clearInterruptedTurn = () => undefined;
  return harness;
}

describe('CatsCompany task control wire contract', () => {
  test('advertises the capability the server gates delivery on', () => {
    assert.equal(TASK_CONTROL_CAPABILITY, 'task-control.v1');
  });

  test('parses a stop control and normalizes the numeric target bot uid', () => {
    assert.deepEqual(parseTaskControlCommand(controlContext()), {
      control: 'stop_task',
      streamId: REQUEST_ID,
      runId: RUN_ID,
      targetBotUid: '43',
    });
  });

  test('parses a follow-up control with its text', () => {
    const command = parseTaskControlCommand(controlContext({}, {
      control: 'followup_task',
      followup_text: '继续第二页',
    }));
    assert.equal(command?.control, 'followup_task');
    assert.equal(command?.followupText, '继续第二页');
  });

  test('leaves ordinary chat, other stream events and legacy cancel shapes alone', () => {
    assert.equal(isTaskControlMessage(controlContext({ type: 'text', metadata: {} })), false);
    // The legacy stop path keys off `stream_cancel` / control=interrupt.
    assert.equal(isTaskControlMessage(controlContext({ type: 'stream_cancel' })), false);
    assert.equal(isTaskControlMessage(controlContext({}, { control: 'interrupt' })), false);
    assert.equal(isTaskControlMessage(controlContext({}, { stream_event: 'delta' })), false);
    // A frame without its identifiers cannot be matched or answered.
    assert.equal(parseTaskControlCommand(controlContext({}, { stream_id: '' })), null);
    assert.equal(parseTaskControlCommand(controlContext({}, { run_id: '' })), null);
  });

  test('receipt metadata stays minimal and normalizes the requester uid', () => {
    assert.deepEqual(
      buildTaskControlResultMetadata({
        streamId: REQUEST_ID,
        runId: RUN_ID,
        requesterUid: 'usr407',
        result: 'accepted',
      }),
      {
        control: 'task_control_result',
        stream_id: REQUEST_ID,
        run_id: RUN_ID,
        // The server parses this as an integer and compares it to the bot uid.
        requester_uid: 407,
        result: 'accepted',
      },
    );
  });
});

describe('CatsCompany task control routing', () => {
  test('runs before normal handling: the frame never becomes queued work', async () => {
    const harness = createConnector();
    await harness.bot.onMessage(controlContext());

    assert.deepEqual(harness.receipts.map(entry => entry.result), ['accepted']);
    assert.equal(harness.bot.messageQueue.size, 0, 'a control must never enter the ordinary queue');
    assert.equal(harness.bot.activeSessionMessageHandlers.size, 0, 'a control must not open a handler slot');
  });

  test('stop is accepted for the named run and publishes no terminal before the turn unwinds', async () => {
    const harness = createConnector({ queue: [
      { source: 'user', receivedAt: Date.now(), stopGeneration: 0 },
      { source: 'subagent_feedback', receivedAt: Date.now(), stopGeneration: 0 },
    ] });
    await harness.bot.onMessage(controlContext());

    assert.deepEqual(harness.receipts, [{
      topic: TOPIC,
      streamId: REQUEST_ID,
      runId: RUN_ID,
      requesterUid: 'usr7',
      result: 'accepted',
    }]);
    assert.equal(harness.stopGenerations.get(SESSION_KEY), 1, 'the stop boundary must advance');
    assert.equal(harness.interrupts, 1, 'the running turn must be interrupted');
    const queue = harness.bot.messageQueue.get(SESSION_KEY);
    assert.deepEqual(queue.map((item: { source: string; stopGeneration: number }) => [item.source, item.stopGeneration]), [['user', 1]]);
    assert.equal(harness.task.stopRequested?.requestId, REQUEST_ID);
    assert.equal(harness.task.finished, false, 'the control itself never finishes the run');
    assert.deepEqual(harness.statuses, [], 'cancelled is published by the run unwind, not by the control');
  });

  test('a stop retry waits for the same run without interrupting it again', async () => {
    const harness = createConnector();
    await harness.bot.onMessage(controlContext());
    await harness.bot.onMessage(controlContext());
    assert.deepEqual(harness.receipts.map(entry => entry.result), ['accepted', 'accepted']);
    assert.equal(harness.interrupts, 1);
    assert.deepEqual(harness.statuses, []);
  });

  test('stop for an unknown run is rejected and for a retired run is expired', async () => {
    const unknown = createConnector({ taskOverrides: { runID: 'other-run' } });
    await unknown.bot.onMessage(controlContext());
    assert.deepEqual(unknown.receipts.map(entry => entry.result), ['rejected']);

    const retired = createConnector({ retiredRunIds: [RUN_ID], taskOverrides: { runID: 'other-run' } });
    await retired.bot.onMessage(controlContext());
    assert.deepEqual(retired.receipts.map(entry => entry.result), ['expired']);
  });

  test('a control addressed to another Agent gets no receipt from this one', async () => {
    const harness = createConnector();
    await harness.bot.onMessage(controlContext({}, { target_bot_uid: 99 }));
    assert.deepEqual(harness.receipts, []);
    assert.equal(harness.stopGenerations.size, 0);
  });

  test('a control whose topic disagrees with the named run is rejected', async () => {
    const harness = createConnector();
    await harness.bot.onMessage(controlContext({ topic: 'grp_9', isGroup: true }));
    assert.deepEqual(harness.receipts.map(entry => entry.result), ['rejected']);
    assert.equal(harness.interrupts, 0);
  });

  test('follow-up is accepted only from the human who started the run', async () => {
    const harness = createConnector();
    await harness.bot.onMessage(controlContext(
      { senderId: 'usr8' },
      { control: 'followup_task', followup_text: 'hi' },
    ));
    assert.deepEqual(harness.receipts.map(entry => entry.result), ['rejected']);

    await harness.bot.onMessage(controlContext({}, { control: 'followup_task', followup_text: '继续' }));
    assert.deepEqual(harness.receipts.map(entry => entry.result), ['rejected', 'accepted']);
    const pending = harness.bot.taskControlFollowUps.get(SESSION_KEY);
    assert.equal(pending.text, '继续');
    assert.equal(pending.taken, false);
    assert.equal(harness.bot.messageQueue.size, 0, 'follow-up text must never use the ordinary queue');
  });

  test('follow-up is rejected at boundaries it cannot preserve', async () => {
    for (const [reason, overrides] of [
      ['artifact task', { artifactTaskRef: 'atr_1' }],
      ['platform tool dispatch', { dispatchedAsTool: true }],
      ['no originating sender', { originatingSenderId: undefined }],
      ['stop already accepted', { stopRequested: { requestId: REQUEST_ID, receivedAt: Date.now() } }],
    ] as const) {
      const harness = createConnector({ taskOverrides: overrides as Record<string, unknown> });
      await harness.bot.onMessage(controlContext({}, { control: 'followup_task', followup_text: '继续' }));
      assert.deepEqual(harness.receipts.map(entry => entry.result), ['rejected'], reason);
      assert.equal(harness.bot.taskControlFollowUps.size, 0, reason);
    }
  });

  test('follow-up rejects empty and oversized text', async () => {
    const empty = createConnector();
    await empty.bot.onMessage(controlContext({}, { control: 'followup_task', followup_text: '   ' }));
    assert.deepEqual(empty.receipts.map(entry => entry.result), ['rejected']);

    const huge = createConnector();
    await huge.bot.onMessage(controlContext({}, {
      control: 'followup_task',
      followup_text: '补'.repeat(Math.ceil(TASK_FOLLOWUP_MAX_BYTES / 3)),
    }));
    assert.deepEqual(huge.receipts.map(entry => entry.result), ['rejected']);
  });

  test('follow-up rejects a second pending text for the same run', async () => {
    const harness = createConnector();
    await harness.bot.onMessage(controlContext({}, { control: 'followup_task', followup_text: 'first' }));
    await harness.bot.onMessage(controlContext({}, { control: 'followup_task', followup_text: 'second' }));
    assert.deepEqual(harness.receipts.map(entry => entry.result), ['accepted', 'rejected']);
    assert.equal(harness.bot.taskControlFollowUps.get(SESSION_KEY).text, 'first');
  });

  test('follow-up rejects an internal (non-user) turn ahead in the queue', async () => {
    const harness = createConnector({
      queue: [{ source: 'subagent_feedback', senderId: 'usr7', receivedAt: Date.now() }],
    });
    await harness.bot.onMessage(controlContext({}, { control: 'followup_task', followup_text: '继续' }));
    assert.deepEqual(harness.receipts.map(entry => entry.result), ['rejected']);
  });
});

describe('CatsCompany task-scoped pending follow-up', () => {
  test('is taken once and reports consumed only when the runner accepts it', async () => {
    const harness = createConnector();
    await harness.bot.onMessage(controlContext({}, { control: 'followup_task', followup_text: '继续第二页' }));

    const pending = harness.bot.takeTaskControlFollowUp(SESSION_KEY, RUN_ID);
    assert.equal(pending?.content, '继续第二页');
    assert.equal(harness.bot.takeTaskControlFollowUp(SESSION_KEY, RUN_ID), null, 'never handed out twice');
    assert.equal(harness.bot.takeTaskControlFollowUp(SESSION_KEY, 'other-run'), null, 'never crosses runs');

    pending.onConsumed();
    await Promise.resolve();
    assert.deepEqual(harness.receipts.map(entry => entry.result), ['accepted', 'consumed']);
    assert.equal(harness.bot.taskControlFollowUps.size, 0);
  });

  test('expires with its run when the turn ends before the model saw it', async () => {
    const harness = createConnector();
    await harness.bot.onMessage(controlContext({}, { control: 'followup_task', followup_text: '继续' }));
    harness.bot.takeTaskControlFollowUp(SESSION_KEY, RUN_ID);

    harness.bot.finishConversationTask(SESSION_KEY, harness.task, { state: 'completed', summary: 'ok' });
    await Promise.resolve();

    assert.deepEqual(harness.receipts.map(entry => entry.result), ['accepted', 'expired']);
    assert.equal(harness.bot.taskControlFollowUps.size, 0);
    // The id stays recognizable so a late stop answers `expired`, not `rejected`.
    assert.equal(harness.bot.retiredRunIDs.has(RUN_ID), true);
  });

  test('expires when its bounded window passes without a model boundary', async () => {
    const harness = createConnector();
    await harness.bot.onMessage(controlContext({}, { control: 'followup_task', followup_text: '继续' }));
    const record = harness.bot.taskControlFollowUps.get(SESSION_KEY);
    record.expiresAt = Date.now() - 1;

    assert.equal(harness.bot.takeTaskControlFollowUp(SESSION_KEY, RUN_ID), null);
    await Promise.resolve();
    assert.deepEqual(harness.receipts.map(entry => entry.result), ['accepted', 'expired']);
    assert.ok(TASK_FOLLOWUP_TTL_MS > 0);
  });

  test('a stop accepted while text is pending expires that text', async () => {
    const harness = createConnector();
    await harness.bot.onMessage(controlContext({}, { control: 'followup_task', followup_text: '继续' }));
    await harness.bot.onMessage(controlContext());
    await Promise.resolve();

    assert.deepEqual(harness.receipts.map(entry => entry.result), ['accepted', 'expired', 'accepted']);
    assert.equal(harness.bot.taskControlFollowUps.size, 0);
    assert.equal(harness.bot.takeTaskControlFollowUp(SESSION_KEY, RUN_ID), null);
  });
});

function createNoopToolExecutor(): ToolExecutor {
  const noopTool: ToolDefinition = {
    name: 'noop',
    description: 'noop',
    parameters: { type: 'object', properties: {} },
  };
  return {
    getToolDefinitions: () => [noopTool],
    executeTool: async (toolCall): Promise<ToolResult> => ({
      tool_call_id: toolCall.id,
      role: 'tool',
      name: toolCall.function.name,
      content: 'ok',
      ok: true,
    }),
  };
}

describe('ConversationRunner consumed acknowledgement', () => {
  test('releases it once the text reached a credit-gated model boundary', async () => {
    const events: string[] = [];
    const requests: Message[][] = [];
    const aiService = {
      chat: async (messages: Message[]) => {
        requests.push(messages.map(message => ({ ...message })));
        events.push(`model:${requests.length}`);
        return requests.length === 1
          ? { content: 'first reply', toolCalls: [], usage }
          : { content: 'merged reply', toolCalls: [], usage };
      },
    } as any;
    let ackCalls = 0;
    let pendingUsed = false;
    const runner = new ConversationRunner(aiService, createNoopToolExecutor(), {
      stream: false,
      pendingUserInputProvider: () => {
        if (pendingUsed) return null;
        pendingUsed = true;
        return {
          content: 'task follow-up',
          onConsumed: () => {
            ackCalls += 1;
            events.push('consumed');
          },
        };
      },
    });

    const result = await runner.run([{ role: 'user', content: 'root task' }]);

    assert.equal(result.response, 'merged reply');
    assert.equal(ackCalls, 1);
    assert.deepEqual(events, ['model:1', 'consumed', 'model:2']);
    assert.ok(requests[1].some(message => message.role === 'user' && message.content === 'task follow-up'));
  });

  test('withholds it when the credit gate rejects the next step', async () => {
    const requests: Message[][] = [];
    // The gate only turns into a Relay task after the first model attempt, so the
    // follow-up is admitted and then blocked by the very next per-step check --
    // exactly the boundary that must not be reported as delivery.
    let relay = false;
    const aiService = {
      getConfig: () => (relay
        ? { apiUrl: 'https://relay.catsco.cc/v1', apiKey: 'k' }
        : {}),
      chat: async (messages: Message[]) => {
        requests.push(messages.map(message => ({ ...message })));
        relay = true;
        return { content: 'first reply', toolCalls: [], usage };
      },
    } as any;
    let ackCalls = 0;
    let pendingUsed = false;
    const runner = new ConversationRunner(aiService, createNoopToolExecutor(), {
      stream: false,
      pendingUserInputProvider: () => {
        if (pendingUsed) return null;
        pendingUsed = true;
        return { content: 'task follow-up', onConsumed: () => { ackCalls += 1; } };
      },
    });

    await assert.rejects(() => runner.run([{ role: 'user', content: 'root task' }]));
    assert.equal(ackCalls, 0, 'a credit rejection must not report the text as consumed');
    assert.equal(requests.length, 1, 'the follow-up never reached a model attempt');
  });
});

describe('ConversationRunner active-task steering', () => {
  for (const arrival of ['model response', 'running tool', 'final reply', 'final reply with queued input'] as const) {
    const atFinalReply = arrival.startsWith('final reply');
    const hasQueuedInput = arrival === 'final reply with queued input';
    test(`discards stale output when a correction arrives during ${arrival}`, async () => {
      const harness = createConnector();
      const submitFollowup = () => harness.bot.onMessage(controlContext({}, {
        control: 'followup_task', followup_text: '改用算力工具，取消本地方案。',
      }));
      const call = (id: string) => ({ id, type: 'function' as const, function: { name: 'noop', arguments: '{}' } });
      const staleCalls = [call('local-preparation'), call('publish-old-file')];
      const executed: string[] = [];
      const requests: Message[][] = [];
      const executor = createNoopToolExecutor();
      const execute = executor.executeTool;
      executor.executeTool = async (...args) => {
        executed.push(args[0].id);
        if (arrival === 'running tool' && args[0].id === 'local-preparation') await submitFollowup();
        return execute(...args);
      };
      const aiService = {
        chat: async (messages: Message[]) => {
          requests.push(messages.map(message => ({ ...message })));
          if (requests.length === 1) {
            if (arrival === 'model response') await submitFollowup();
            return { content: '旧方案', toolCalls: atFinalReply ? [] : staleCalls, usage };
          }
          return { content: '按新指令执行', toolCalls: [], usage };
        },
      } as any;
      const runner = new ConversationRunner(aiService, executor, {
        stream: false,
        pendingUserInputProvider: async () => {
          if (atFinalReply && requests.length === 1) {
            await submitFollowup();
            if (hasQueuedInput) return { content: '普通排队消息' };
          }
          return null;
        },
        taskFollowupProvider: harness.bot.createTaskFollowupProvider(SESSION_KEY, harness.task),
      });

      const result = await runner.run([{ role: 'user', content: '先在本机执行' }]);

      assert.equal(result.response, '按新指令执行');
      assert.deepEqual(executed, arrival === 'running tool' ? ['local-preparation'] : []);
      assert.equal(requests.length, 2);
      assert.ok(requests[1].some(message => message.role === 'user' && message.content === '改用算力工具，取消本地方案。'));
      if (hasQueuedInput) {
        const userInputs = requests[1].filter(message => message.role === 'user').map(message => message.content);
        assert.deepEqual(userInputs.slice(-2), ['普通排队消息', '改用算力工具，取消本地方案。']);
      }
      if (arrival !== 'running tool') {
        assert.ok(result.newMessages.every(message => message.content !== '旧方案'));
        assert.ok(requests[1].every(message => message.content !== '旧方案'));
      }
      assert.deepEqual(requests[1].flatMap(message => message.tool_calls ?? []).map(call => call.id), executed);
      assert.deepEqual(requests[1].flatMap(message => message.tool_call_id ?? []), executed);
      assert.deepEqual(harness.receipts.map(receipt => receipt.result), ['accepted', 'consumed']);
      await harness.bot.onMessage(controlContext({}, {
        control: 'followup_task', stream_id: 'req-after-reply', followup_text: 'late correction',
      }));
      assert.equal(harness.receipts.at(-1)?.result, 'rejected');
    });
  }
});
