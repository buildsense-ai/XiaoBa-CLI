import { describe, test } from 'node:test';
import * as assert from 'node:assert';
import { ToolManager } from '../src/tools/tool-manager';
import { LocalComputeResourcesTool } from '../src/tools/local-compute-resources-tool';
import {
  CatsCoMcpToolBridge,
  type McpBridgeCallResult,
  type McpBridgeClient,
  type McpBridgeEndpoint,
  type McpBridgeToolInfo,
} from '../src/mcp/mcp-tool-bridge';
import { mapToolErrorMessage, parseComputeTaskQuoteId } from '../src/mcp/mcp-tool-bridge';
import { Logger } from '../src/utils/logger';
import {
  __resetMachineResourceCacheForTest,
  setMachineResourceSnapshotForTest,
} from '../src/utils/machine-resources';
import type { ToolExecutionContext } from '../src/types/tool';
import { BotCallReplyTracker } from '../src/catscompany/bot-call-reply-tracker';
// Match the bridge's static imports: Node 20 + tsx can otherwise load a second
// receipt module with a different AsyncLocalStorage for the same test turn.
import { withEcsReceipt } from '../src/catscompany/ecs-receipt-turn';
import { ConversationRunner } from '../src/core/conversation-runner';

class FakeClient implements McpBridgeClient {
  closed = false;
  calls: Array<{ name: string; args: Record<string, unknown> }> = [];
  readonly endpoints: McpBridgeEndpoint[] = [];

  constructor(
    private readonly listToolsFn: () => McpBridgeToolInfo[] | Promise<McpBridgeToolInfo[]>,
    private readonly callToolFn: (name: string, args: Record<string, unknown>) => McpBridgeCallResult,
  ) {}

  async listTools(): Promise<McpBridgeToolInfo[]> {
    return this.listToolsFn();
  }

  async callTool(name: string, args: Record<string, unknown>): Promise<McpBridgeCallResult> {
    this.calls.push({ name, args });
    return this.callToolFn(name, args);
  }

  async close(): Promise<void> {
    this.closed = true;
  }
}

function toolInfo(name: string, description?: string): McpBridgeToolInfo {
  return {
    name,
    description: description ?? `${name} 的描述`,
    inputSchema: {
      type: 'object',
      properties: {
        input: { type: 'object', description: '输入' },
        session_id: { type: 'string', description: '续聊会话 id' },
      },
      required: ['input'],
    },
  };
}

interface HarnessOptions {
  listTools?: () => McpBridgeToolInfo[] | Promise<McpBridgeToolInfo[]>;
  callTool?: (name: string, args: Record<string, unknown>) => McpBridgeCallResult;
  resolveEndpoint?: () => McpBridgeEndpoint | null;
  resolveAgentSlugs?: () => string[] | undefined;
  resolveBotUid?: () => number | undefined;
  refreshIntervalMs?: number;
  onComputeTaskPending?: (info: any) => void;
  runPollTimeoutMs?: number;
  runPollIntervalMs?: number;
  now?: () => number;
  resumeTtlMs?: number;
}

function createHarness(options: HarnessOptions = {}) {
  const manager = new ToolManager(process.cwd(), {}, { enabledToolNames: [] });
  const clients: FakeClient[] = [];
  const bridge = new CatsCoMcpToolBridge({
    toolManager: manager,
    createClient: endpoint => {
      const client = new FakeClient(
        options.listTools ?? (() => []),
        options.callTool ?? (() => ({ isError: false, contentText: '' })),
      );
      client.endpoints.push(endpoint);
      clients.push(client);
      return client;
    },
    resolveEndpoint: options.resolveEndpoint ?? (() => ({ url: 'https://app.catsco.cc/api/mcp', token: 'test-token' })),
    ...(options.resolveAgentSlugs ? { resolveAgentSlugs: options.resolveAgentSlugs } : {}),
    ...(options.resolveBotUid ? { resolveBotUid: options.resolveBotUid } : {}),
    refreshIntervalMs: options.refreshIntervalMs ?? 0,
    runPollTimeoutMs: options.runPollTimeoutMs ?? 0,
    runPollIntervalMs: options.runPollIntervalMs ?? 1,
    now: options.now,
    resumeTtlMs: options.resumeTtlMs,
    ...(options.onComputeTaskPending ? { onComputeTaskPending: options.onComputeTaskPending } : {}),
    sleep: async () => {},
  });
  return { bridge, manager, clients };
}

const context = {} as ToolExecutionContext;

describe('CatsCo MCP 工具桥', () => {
  test('refresh 只注册 catsco_ 前缀工具，并按下线 diff 注销', async () => {
    const state = { tools: [toolInfo('catsco_hello'), toolInfo('catsco_run_status'), toolInfo('github_search')] };
    const { bridge, manager } = createHarness({ listTools: () => state.tools });

    const first = await bridge.refresh();
    assert.ok(first);
    assert.deepStrictEqual(first.registered.sort(), ['catsco_hello', 'catsco_run_status']);
    assert.equal(manager.getTool('catsco_hello') !== undefined, true);
    assert.equal(manager.getTool('github_search'), undefined);

    const second = await bridge.refresh();
    assert.deepStrictEqual(second, { registered: [], unregistered: [] });

    state.tools = [toolInfo('catsco_world'), toolInfo('catsco_run_status')];
    const third = await bridge.refresh();
    assert.deepStrictEqual(third, { registered: ['catsco_world'], unregistered: ['catsco_hello'] });
    assert.equal(manager.getTool('catsco_hello'), undefined);
    assert.equal(manager.getTool('catsco_world') !== undefined, true);
  });

  test('completed：output.text 作为工具结果，附产物文件', async () => {
    const executedArgs: Array<Record<string, unknown>> = [];
    const { bridge, manager, clients } = createHarness({
      listTools: () => [toolInfo('catsco_hello')],
      callTool: (_name, args) => {
        executedArgs.push(args);
        return {
          isError: false,
          contentText: 'run=r1 session=s1 status=completed',
          structured: {
            contract_version: 'catsco.service-run-result.v1',
            status: 'completed',
            run_id: 'r1',
            session_id: 's1',
            output: { text: '你好，我是 hello agent' },
            files: ['https://app.catsco.cc/f/1'],
          },
        };
      },
    });
    await bridge.refresh();

    const tool = manager.getTool('catsco_hello');
    assert.ok(tool);
    const result = await tool.execute({ input: { text: 'hi' }, session_id: 's0' }, context);
    assert.equal(result.ok, true);
    const content = (result as { content: string }).content;
    assert.match(content, /你好，我是 hello agent/);
    assert.match(content, /https:\/\/app\.catsco\.cc\/f\/1/);
    // 产物文件要让模型知道怎么处理：链接必须原样转给用户。
    assert.match(content, /产物文件/);
    assert.match(content, /原样转给用户/);
    // 续聊凭据：completed 也给出 session_id、区分后续追问与新任务。
    assert.match(content, /续聊凭据 session_id=s1/);
    assert.match(content, /同一任务的后续追问请携带此 id 再次调用「catsco_hello」/);
    assert.match(content, /新任务请勿携带/);
    assert.match(content, /不要在回复中提及本行/);
    assert.deepStrictEqual(executedArgs, [{ input: { text: 'hi' }, session_id: 's0' }]);
    // 执行客户端（refresh 之后创建的那一个）必须被 close，释放平台会话。
    assert.equal(clients[clients.length - 1].closed, true);
    assert.equal(clients[0].closed, true);
  });

  test('completed 无 session_id：不输出续聊凭据行', async () => {
    const { bridge, manager } = createHarness({
      listTools: () => [toolInfo('catsco_hello')],
      callTool: () => ({
        isError: false,
        contentText: 'run=r0 status=completed',
        structured: { status: 'completed', run_id: 'r0', output: { text: '纯文本结果' } },
      }),
    });
    await bridge.refresh();

    const result = await manager.getTool('catsco_hello')!.execute({ input: {} }, context);
    assert.equal(result.ok, true);
    const content = (result as { content: string }).content;
    assert.match(content, /纯文本结果/);
    assert.doesNotMatch(content, /续聊凭据/);
  });

  test('awaiting_input：返问文本 + session_id 续聊指引', async () => {
    const { bridge, manager } = createHarness({
      listTools: () => [toolInfo('catsco_hello')],
      callTool: () => ({
        isError: false,
        contentText: 'run=r2 session=s2 status=awaiting_input question=请补充邮箱',
        structured: {
          status: 'awaiting_input',
          run_id: 'r2',
          session_id: 's2',
          output: { question: '请补充邮箱' },
        },
      }),
    });
    await bridge.refresh();

    const result = await manager.getTool('catsco_hello')!.execute({ input: {} }, context);
    assert.equal(result.ok, true);
    const content = (result as { content: string }).content;
    assert.match(content, /请补充邮箱/);
    assert.match(content, /s2/);
    assert.match(content, /catsco_hello/);
  });

  test('running 句柄：自动轮询 catsco_run_status 至终态', async () => {
    const callLog: string[] = [];
    const { bridge, manager } = createHarness({
      listTools: () => [toolInfo('catsco_hello'), toolInfo('catsco_run_status')],
      callTool: (name, args) => {
        callLog.push(name);
        if (name === 'catsco_hello') {
          return {
            isError: false,
            contentText: 'run=r3 session=s3 status=running',
            structured: { status: 'running', run_id: 'r3', session_id: 's3' },
          };
        }
        assert.deepStrictEqual(args, { run_id: 'r3' });
        return {
          isError: false,
          contentText: 'run=r3 session=s3 status=completed',
          structured: { status: 'completed', run_id: 'r3', session_id: 's3', output: { text: '最终答复' } },
        };
      },
      runPollTimeoutMs: 500,
      runPollIntervalMs: 1,
    });
    await bridge.refresh();

    const result = await manager.getTool('catsco_hello')!.execute({ input: {} }, context);
    assert.equal(result.ok, true);
    assert.match((result as { content: string }).content, /最终答复/);
    assert.deepStrictEqual(callLog, ['catsco_hello', 'catsco_run_status']);
  });

  test('running 超时：登记待补 run，带对话路由（onRunPending）', async () => {
    const pending: Array<Record<string, unknown>> = [];
    const manager = new ToolManager(process.cwd(), {}, { enabledToolNames: [] });
    const bridge = new CatsCoMcpToolBridge({
      toolManager: manager,
      createClient: () =>
        new FakeClient(
          () => [toolInfo('catsco_hello')],
          () => ({
            isError: false,
            contentText: 'run=r7 session=s7 status=running',
            structured: { status: 'running', run_id: 'r7', session_id: 's7' },
          }),
        ),
      resolveEndpoint: () => ({ url: 'https://app.catsco.cc/api/mcp', token: 't' }),
      refreshIntervalMs: 0,
      runPollTimeoutMs: 1,
      runPollIntervalMs: 1,
      sleep: async () => {},
      onRunPending: info => pending.push(info),
    });
    await bridge.refresh();

    const routedContext = {
      sessionId: 'catscompany:p2p_7_43',
      channel: { chatId: 'p2p_7_43', reply: async () => {} },
    } as unknown as ToolExecutionContext;
    const result = await manager.getTool('catsco_hello')!.execute({ input: {} }, routedContext);
    assert.equal(result.ok, true);
    // 轮询超时仍 running：登记一条待补（含本地会话路由 + 平台 session）。
    assert.equal(pending.length, 1);
    assert.deepStrictEqual(pending[0], {
      runId: 'r7',
      serviceSessionId: 's7',
      toolName: 'catsco_hello',
      conversationSessionKey: 'catscompany:p2p_7_43',
      conversationTopic: 'p2p_7_43',
    });
  });

  test('completed 不触发 onRunPending（只有仍在运行才登记）', async () => {
    const pending: Array<Record<string, unknown>> = [];
    const manager = new ToolManager(process.cwd(), {}, { enabledToolNames: [] });
    const bridge = new CatsCoMcpToolBridge({
      toolManager: manager,
      createClient: () =>
        new FakeClient(
          () => [toolInfo('catsco_hello')],
          () => ({
            isError: false,
            contentText: 'run=r8 session=s8 status=completed',
            structured: { status: 'completed', run_id: 'r8', session_id: 's8', output: { text: '好' } },
          }),
        ),
      resolveEndpoint: () => ({ url: 'https://app.catsco.cc/api/mcp', token: 't' }),
      refreshIntervalMs: 0,
      runPollTimeoutMs: 0,
      onRunPending: info => pending.push(info),
    });
    await bridge.refresh();

    await manager.getTool('catsco_hello')!.execute({ input: {} }, context);
    assert.equal(pending.length, 0);
  });

  test('catsco_run_status 自身不做轮询（避免自旋）', async () => {
    const callLog: string[] = [];
    const { bridge, manager } = createHarness({
      listTools: () => [toolInfo('catsco_run_status')],
      callTool: name => {
        callLog.push(name);
        return {
          isError: false,
          contentText: 'run=r9 session=s9 status=running',
          structured: { status: 'running', run_id: 'r9', session_id: 's9' },
        };
      },
      runPollTimeoutMs: 500,
      runPollIntervalMs: 1,
    });
    await bridge.refresh();

    const result = await manager.getTool('catsco_run_status')!.execute({ run_id: 'r9' }, context);
    assert.equal(result.ok, true);
    assert.match((result as { content: string }).content, /仍在运行/);
    assert.deepStrictEqual(callLog, ['catsco_run_status']);
  });

  test('isError 结果映射为 ok:false 并附可读信息', async () => {
    const { bridge, manager } = createHarness({
      listTools: () => [toolInfo('catsco_hello')],
      callTool: () => ({ isError: true, contentText: 'subscription_required' }),
    });
    await bridge.refresh();

    const result = await manager.getTool('catsco_hello')!.execute({ input: {} }, context);
    assert.equal(result.ok, false);
    const failure = result as { errorCode: string; message: string };
    assert.equal(failure.errorCode, 'subscription_required');
    assert.match(failure.message, /未添加该 Agent 工具/);
  });

  test('isError「码: 中文说明」（session_busy）：errorCode 取裸码，message 走策展文案', async () => {
    const { bridge, manager } = createHarness({
      listTools: () => [toolInfo('catsco_hello')],
      callTool: () => ({
        isError: true,
        contentText: 'session_busy: 同会话已有进行中的 run（可先查询 catsco_run_status）',
      }),
    });
    await bridge.refresh();

    const result = await manager.getTool('catsco_hello')!.execute({ input: {} }, context);
    assert.equal(result.ok, false);
    const failure = result as { errorCode: string; message: string };
    assert.equal(failure.errorCode, 'session_busy');
    assert.match(failure.message, /已有进行中的运行/);
    assert.doesNotMatch(failure.message, /^远端工具返回错误/);
  });

  test('isError「码: 中文说明」（agent_not_subscribed）：映射为可操作的重新添加指引', async () => {
    const { bridge, manager } = createHarness({
      listTools: () => [toolInfo('catsco_hello')],
      callTool: () => ({
        isError: true,
        contentText: 'agent_not_subscribed: 该应用已从你的清单中移除（可在应用目录重新添加后再调用）',
      }),
    });
    await bridge.refresh();

    const result = await manager.getTool('catsco_hello')!.execute({ input: {} }, context);
    assert.equal(result.ok, false);
    const failure = result as { errorCode: string; message: string };
    assert.equal(failure.errorCode, 'agent_not_subscribed');
    assert.match(failure.message, /重新添加/);
  });

  test('isError 未知码带说明：errorCode 取裸码，message 保留码与说明', async () => {
    const { bridge, manager } = createHarness({
      listTools: () => [toolInfo('catsco_hello')],
      callTool: () => ({ isError: true, contentText: 'some_new_code: 请稍后再试' }),
    });
    await bridge.refresh();

    const result = await manager.getTool('catsco_hello')!.execute({ input: {} }, context);
    assert.equal(result.ok, false);
    const failure = result as { errorCode: string; message: string };
    assert.equal(failure.errorCode, 'some_new_code');
    assert.match(failure.message, /some_new_code/);
    assert.match(failure.message, /请稍后再试/);
  });

  test('协议级 unknown tool（-32602，工具被撤订阅/下线）：映射为可操作的重新添加指引，而非"无法连接"', async () => {
    const { bridge, manager } = createHarness({
      listTools: () => [toolInfo('catsco_hello')],
      callTool: () => {
        const error = Object.assign(new Error('MCP error -32602: unknown tool "catsco_hello"'), { code: -32602 });
        throw error;
      },
    });
    await bridge.refresh();

    const result = await manager.getTool('catsco_hello')!.execute({ input: {} }, context);
    assert.equal(result.ok, false);
    const failure = result as { errorCode: string; message: string };
    assert.equal(failure.errorCode, 'catsco_mcp_tool_unlisted');
    assert.match(failure.message, /订阅清单/);
    assert.match(failure.message, /重新添加/);
    assert.doesNotMatch(failure.message, /无法连接/);
  });

  test('协议级 unknown tool（仅 message 无 code）：同样映射为重新添加指引', async () => {
    const { bridge, manager } = createHarness({
      listTools: () => [toolInfo('catsco_hello')],
      callTool: () => {
        throw new Error('MCP error -32602: unknown tool "catsco_hello"');
      },
    });
    await bridge.refresh();

    const result = await manager.getTool('catsco_hello')!.execute({ input: {} }, context);
    assert.equal(result.ok, false);
    const failure = result as { errorCode: string; message: string };
    assert.equal(failure.errorCode, 'catsco_mcp_tool_unlisted');
  });

  test('failed 状态映射为 ok:false，携带 error 明细', async () => {
    const { bridge, manager } = createHarness({
      listTools: () => [toolInfo('catsco_hello')],
      callTool: () => ({
        isError: false,
        contentText: 'run=r4 session=s4 status=failed error=boom',
        structured: { status: 'failed', run_id: 'r4', session_id: 's4', error: 'boom' },
      }),
    });
    await bridge.refresh();

    const result = await manager.getTool('catsco_hello')!.execute({ input: {} }, context);
    assert.equal(result.ok, false);
    const failure = result as { errorCode: string; message: string };
    assert.equal(failure.errorCode, 'catsco_run_failed');
    assert.equal(failure.message, 'boom');
  });

  test('未登录（端点为 null）：刷新跳过、执行给出明确错误', async () => {
    const { bridge, clients } = createHarness({
      resolveEndpoint: () => null,
      listTools: () => [toolInfo('catsco_hello')],
    });
    assert.equal(await bridge.refresh(), null);
    assert.equal(clients.length, 0);
    assert.deepStrictEqual(bridge.getBridgedToolNames(), []);

    const result = await bridge.executeRemoteTool('catsco_hello', {});
    assert.equal(result.ok, false);
    assert.equal((result as { errorCode: string }).errorCode, 'catsco_mcp_not_configured');
  });

  test('刷新失败静默（后台不抛错），恢复后照常注册', async () => {
    let failing = true;
    const { bridge, manager } = createHarness({
      listTools: () => {
        if (failing) throw new Error('offline');
        return [toolInfo('catsco_hello')];
      },
    });
    bridge.refreshInBackground();
    await new Promise<void>(resolve => setTimeout(resolve, 20));
    assert.deepStrictEqual(bridge.getBridgedToolNames(), []);

    failing = false;
    const recovered = await bridge.refresh();
    assert.deepStrictEqual(recovered, { registered: ['catsco_hello'], unregistered: [] });
    assert.equal(manager.getTool('catsco_hello') !== undefined, true);
  });

  test('工具定义：描述补充用法指引，parameters 映射远端 inputSchema', async () => {
    const { bridge, manager } = createHarness({
      listTools: () => [toolInfo('catsco_hello')],
    });
    await bridge.refresh();

    const definition = manager.getTool('catsco_hello')!.definition;
    assert.match(definition.description, /用法：input 传发给该 Agent 的输入/);
    // 委托偏向（dogfood A/B 实验入）：匹配领域时优先调用、不本地另做。
    assert.match(definition.description, /应优先调用本工具完成并以返回结果为准/);
    assert.match(definition.description, /不要用本地通用能力另做一份同类成品/);
    assert.match(definition.description, /同一任务的后续追问（含 awaiting_input 的补充、completed 之后的追问）/);
    assert.match(definition.description, /新任务不要携带 session_id/);
    assert.deepStrictEqual(definition.parameters, {
      type: 'object',
      properties: {
        input: { type: 'object', description: '输入' },
        session_id: { type: 'string', description: '续聊会话 id' },
      },
      required: ['input'],
    });
  });

  test('未登录不消耗刷新间隔：登录后立即刷新可完成同步', async () => {
    let endpoint: McpBridgeEndpoint | null = null;
    let listCalls = 0;
    const { bridge, manager } = createHarness({
      resolveEndpoint: () => endpoint,
      listTools: () => {
        listCalls += 1;
        return [toolInfo('catsco_hello')];
      },
      refreshIntervalMs: 60_000,
    });

    assert.equal(await bridge.refresh(), null);
    assert.equal(listCalls, 0);
    assert.equal(manager.getTool('catsco_hello'), undefined);

    // 同一节流窗口内登录：必须立即同步（不能因为未登录时的那次空转被节流）
    endpoint = { url: 'https://app.catsco.cc/api/mcp', token: 'fresh-token' };
    const synced = await bridge.refresh();
    assert.deepStrictEqual(synced?.registered, ['catsco_hello']);
    assert.equal(listCalls, 1);
    assert.equal(manager.getTool('catsco_hello') !== undefined, true);
  });

  test('并发 refresh 单飞：只发一次 listTools，返回同一结果', async () => {
    let release!: () => void;
    const gate = new Promise<void>(resolve => {
      release = resolve;
    });
    let listCalls = 0;
    const { bridge } = createHarness({
      listTools: async () => {
        listCalls += 1;
        await gate;
        return [toolInfo('catsco_hello')];
      },
      refreshIntervalMs: 0,
    });

    const first = bridge.refresh();
    const second = bridge.refresh();
    release();
    const [a, b] = await Promise.all([first, second]);
    assert.equal(listCalls, 1);
    assert.strictEqual(a, b);
    assert.deepStrictEqual(a?.registered, ['catsco_hello']);
  });

  test('ensureReady：未登录时立即返回，不阻塞首轮', async () => {
    const { bridge } = createHarness({ resolveEndpoint: () => null });
    const started = Date.now();
    await bridge.ensureReady(3000);
    assert.ok(Date.now() - started < 500, '未登录时 ensureReady 应立即返回');
  });

  test('远端定义变化：同名工具按新描述/参数替换注册', async () => {
    const state = { description: '第一版描述' };
    const { bridge, manager } = createHarness({
      listTools: () => [{ ...toolInfo('catsco_hello'), description: state.description }],
    });

    await bridge.refresh();
    assert.match(String(manager.getTool('catsco_hello')?.definition.description), /第一版描述/);

    state.description = '第二版描述';
    const changed = await bridge.refresh();
    assert.deepStrictEqual(changed?.registered, ['catsco_hello']);
    assert.deepStrictEqual(changed?.unregistered, []);
    assert.match(String(manager.getTool('catsco_hello')?.definition.description), /第二版描述/);
  });

  test('run 轮询关闭（timeout<=0）：running 立即返回句柄，不查 run_status', async () => {
    let statusCalls = 0;
    const { bridge } = createHarness({
      listTools: () => [toolInfo('catsco_hello'), toolInfo('catsco_run_status')],
      callTool: name => {
        if (name === 'catsco_run_status') {
          statusCalls += 1;
          return { isError: false, contentText: '', structured: { status: 'completed', run_id: 'r1' } };
        }
        return {
          isError: false,
          contentText: '',
          structured: { status: 'running', run_id: 'r1', session_id: 's1' },
        };
      },
      runPollTimeoutMs: 0,
    });
    await bridge.refresh();

    const result = await bridge.executeRemoteTool('catsco_hello', { input: {} });
    assert.equal(result.ok, true);
    assert.match(String(result.content), /仍在运行/);
    assert.equal(statusCalls, 0);
  });

  test('端点解析抛错（本地配置损坏）：refresh 返回 null 不抛，执行给明确错误', async () => {
    const { bridge } = createHarness({
      resolveEndpoint: () => {
        throw new Error('catsco.json 损坏');
      },
    });

    assert.equal(await bridge.refresh(), null);
    await bridge.ensureReady(500);
    const result = await bridge.executeRemoteTool('catsco_hello', { input: {} });
    assert.equal(result.ok, false);
    assert.equal(result.errorCode, 'catsco_mcp_not_configured');
  });

  test('刷新间隔守卫：未到间隔直接跳过（不发网络请求）', async () => {    const { bridge, clients } = createHarness({
      listTools: () => [toolInfo('catsco_hello')],
      refreshIntervalMs: 60_000,
    });
    const first = await bridge.refresh();
    assert.ok(first);
    assert.equal(await bridge.refresh(), null);
    assert.equal(clients.length, 1);
  });

  test('run_status 描述注明 run_id 用法', async () => {
    const { bridge, manager } = createHarness({
      listTools: () => [toolInfo('catsco_run_status')],
    });
    await bridge.refresh();
    const definition = manager.getTool('catsco_run_status')!.definition;
    assert.match(definition.description, /run_id 传 catsco_<slug> 返回的 run_id/);
  });

  test('ensureReady：等待在途刷新完成后再返回（首轮工具可见）', async () => {
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const { bridge, manager } = createHarness({
      listTools: () => gate.then(() => [toolInfo('catsco_hello')]),
    });

    bridge.refreshInBackground(); // 模拟 prewarm 在途
    let settled = false;
    const ready = bridge.ensureReady(2000).then(() => { settled = true; });
    await new Promise<void>(resolve => setTimeout(resolve, 20));
    assert.equal(settled, false, 'ensureReady 不应在刷新完成前返回');

    release();
    await ready;
    assert.equal(settled, true);
    assert.deepStrictEqual(bridge.getBridgedToolNames(), ['catsco_hello']);
    assert.equal(manager.getTool('catsco_hello') !== undefined, true);
  });

  test('ensureReady：已同步完成后立即返回且不发新请求', async () => {
    const { bridge, clients } = createHarness({
      listTools: () => [toolInfo('catsco_hello')],
      refreshIntervalMs: 60_000,
    });
    await bridge.refresh();
    const started = Date.now();
    await bridge.ensureReady(2000);
    assert.ok(Date.now() - started < 500, 'ensureReady 应立即返回');
    assert.equal(clients.length, 1, '不应发起新的网络请求');
  });

  test('ensureReady：刷新超时则放弃等待，不阻塞首轮', async () => {
    const { bridge } = createHarness({
      // 200ms 后才失败：ensureReady(30) 应早于它返回。
      listTools: () => new Promise<McpBridgeToolInfo[]>((_resolve, reject) => {
        setTimeout(() => reject(new Error('slow network')), 200);
      }),
    });
    const started = Date.now();
    await bridge.ensureReady(30);
    const elapsed = Date.now() - started;
    assert.ok(elapsed < 150, `ensureReady 应在上限内返回（实测 ${elapsed}ms）`);
    await new Promise<void>(resolve => setTimeout(resolve, 250));
    assert.deepStrictEqual(bridge.getBridgedToolNames(), []);
    // bootstrap 已结算：后续调用不再挂等
    const second = Date.now();
    await bridge.ensureReady(2000);
    assert.ok(Date.now() - second < 100);
  });

  test('工具清单：只注册清单内的 agent + run_status', async () => {
    const tools = [
      toolInfo('catsco_codex'),
      toolInfo('catsco_claude'),
      toolInfo('catsco_hello'),
      toolInfo('catsco_run_status'),
    ];
    const { bridge, manager } = createHarness({
      listTools: () => tools,
      resolveAgentSlugs: () => ['codex', 'claude'],
    });
    const result = await bridge.refresh();
    assert.deepStrictEqual(result?.registered.sort(), ['catsco_claude', 'catsco_codex', 'catsco_run_status']);
    assert.ok(manager.getTool('catsco_codex'));
    assert.ok(manager.getTool('catsco_claude'));
    assert.ok(manager.getTool('catsco_run_status'));
    assert.equal(manager.getTool('catsco_hello'), undefined);
  });

  test('工具清单：空清单只剩 run_status（已注册的其他工具被注销）', async () => {
    const tools = [toolInfo('catsco_codex'), toolInfo('catsco_run_status')];
    const { bridge, manager } = createHarness({
      listTools: () => tools,
      resolveAgentSlugs: () => ['codex'],
    });
    await bridge.refresh();
    assert.ok(manager.getTool('catsco_codex'));

    // 清单变空：本轮 diff 应注销 codex，仅保留 run_status
    const scoped = createHarness({
      listTools: () => tools,
      resolveAgentSlugs: () => [],
    });
    await scoped.bridge.refresh();
    assert.equal(scoped.manager.getTool('catsco_codex'), undefined);
    assert.ok(scoped.manager.getTool('catsco_run_status'));
  });

  test('工具清单：resolveAgentSlugs 返回 undefined = 不过滤（兼容旧行为）', async () => {
    const tools = [toolInfo('catsco_codex'), toolInfo('catsco_hello'), toolInfo('catsco_run_status')];
    const { bridge, manager } = createHarness({ listTools: () => tools, resolveAgentSlugs: () => undefined });
    const result = await bridge.refresh();
    assert.deepStrictEqual(result?.registered.sort(), ['catsco_codex', 'catsco_hello', 'catsco_run_status']);
    assert.ok(manager.getTool('catsco_hello'));
  });

  // ---- bot 身份（设计 P1b）：调用类工具随参数上报 bot_uid ----

  test('bot 身份：调用类工具注入 bot_uid', async () => {
    const executedArgs: Array<Record<string, unknown>> = [];
    const { bridge, manager } = createHarness({
      listTools: () => [toolInfo('catsco_hello')],
      resolveBotUid: () => 1619,
      callTool: (_name, args) => {
        executedArgs.push(args);
        return {
          isError: false,
          contentText: 'ok',
          structured: {
            contract_version: 'catsco.service-run-result.v1',
            status: 'completed',
            run_id: 'r1',
            session_id: 's1',
            output: { text: '好' },
          },
        };
      },
    });
    await bridge.refresh();
    const tool = manager.getTool('catsco_hello');
    assert.ok(tool);
    await tool.execute({ input: { text: 'hi' } }, context);
    assert.deepStrictEqual(executedArgs, [{ input: { text: 'hi' }, bot_uid: 1619 }]);
  });

  test('bot 身份：run_status 查询不带 bot_uid', async () => {
    const executedArgs: Array<Record<string, unknown>> = [];
    const { bridge, manager } = createHarness({
      listTools: () => [toolInfo('catsco_run_status')],
      resolveBotUid: () => 1619,
      callTool: (_name, args) => {
        executedArgs.push(args);
        return {
          isError: false,
          contentText: 'ok',
          structured: {
            contract_version: 'catsco.service-run-result.v1',
            status: 'completed',
            run_id: 'r1',
            session_id: 's1',
          },
        };
      },
    });
    await bridge.refresh();
    const tool = manager.getTool('catsco_run_status');
    assert.ok(tool);
    await tool.execute({ run_id: 'r1' }, context);
    assert.deepStrictEqual(executedArgs, [{ run_id: 'r1' }]);
  });

  // 算力工具是系统工具（不产生 run），但回执要靠 bot_uid 投给发起报价的 bot，
  // 否则平台只能推给用户账号的网页连接，bot 永远收不到任务结束。
  test('算力工具：随参数上报 bot_uid（回执投给发起报价的 bot）', async () => {
    const executed: Array<{ name: string; args: Record<string, unknown> }> = [];
    const { bridge, manager } = createHarness({
      listTools: () => [toolInfo('catsco_compute')],
      resolveBotUid: () => 982,
      callTool: (name, args) => {
        executed.push({ name, args });
        return { isError: false, contentText: 'ok', structured: { skus: [] } };
      },
    });
    await bridge.refresh();
    const tool = manager.getTool('catsco_compute');
    assert.ok(tool);
    await tool.execute({ action: 'catalog' }, context);
    assert.deepStrictEqual(executed, [{ name: 'catsco_compute', args: { action: 'catalog', bot_uid: 982 } }]);
  });

  test('算力工具：拿不到 bot 身份时保持账号级调用（不带字段）', async () => {
    const executed: Array<Record<string, unknown>> = [];
    const { bridge, manager } = createHarness({
      listTools: () => [toolInfo('catsco_compute')],
      resolveBotUid: () => undefined,
      callTool: (_name, args) => {
        executed.push(args);
        return { isError: false, contentText: 'ok', structured: { skus: [] } };
      },
    });
    await bridge.refresh();
    const tool = manager.getTool('catsco_compute');
    assert.ok(tool);
    await tool.execute({ action: 'catalog' }, context);
    assert.deepStrictEqual(executed, [{ action: 'catalog' }]);
  });

  test('bot 身份：显式传入的 bot_uid 不被覆盖', async () => {
    const executedArgs: Array<Record<string, unknown>> = [];
    const { bridge, manager } = createHarness({
      listTools: () => [toolInfo('catsco_hello')],
      resolveBotUid: () => 1619,
      callTool: (_name, args) => {
        executedArgs.push(args);
        return { isError: true, contentText: 'agent_not_enabled_for_bot' };
      },
    });
    await bridge.refresh();
    const tool = manager.getTool('catsco_hello');
    assert.ok(tool);
    await tool.execute({ input: {}, bot_uid: 42 }, context);
    assert.deepStrictEqual(executedArgs, [{ input: {}, bot_uid: 42 }]);
  });

  test('bot 身份：拿不到 bot_uid 时保持账号级调用（不带字段）', async () => {
    const executedArgs: Array<Record<string, unknown>> = [];
    const { bridge, manager } = createHarness({
      listTools: () => [toolInfo('catsco_hello')],
      resolveBotUid: () => undefined,
      callTool: (_name, args) => {
        executedArgs.push(args);
        return {
          isError: false,
          contentText: 'ok',
          structured: {
            contract_version: 'catsco.service-run-result.v1',
            status: 'completed',
            run_id: 'r1',
            session_id: 's1',
          },
        };
      },
    });
    await bridge.refresh();
    const tool = manager.getTool('catsco_hello');
    assert.ok(tool);
    await tool.execute({ input: {} }, context);
    assert.deepStrictEqual(executedArgs, [{ input: {} }]);
  });

  // 设备连接器模式下没有本地 Agent 回合，刷新原先只发生在启动那一刻；
  // 结果是「面板上新发布的 Agent 必须重启客户端才能看到」。这条钉死定时刷新。
  test('定时刷新：新发布的 Agent 无需重启即可注册进本地工具面', async () => {
    const state = { tools: [toolInfo('catsco_run_status')] };
    const { bridge, manager } = createHarness({
      listTools: () => state.tools,
      resolveAgentSlugs: () => undefined,
    });

    await bridge.refresh();
    assert.equal(manager.getTool('catsco_my_pc_clock'), undefined);

    // 模拟用户在面板发布了新应用（远端多了一个工具）。
    state.tools = [toolInfo('catsco_run_status'), toolInfo('catsco_my_pc_clock')];

    bridge.startAutoRefresh(1);
    try {
      await new Promise(resolve => setTimeout(resolve, 40));
    } finally {
      bridge.stopAutoRefresh();
    }

    assert.equal(
      manager.getTool('catsco_my_pc_clock') !== undefined,
      true,
      '定时刷新应把新工具注册进来（否则用户必须重启客户端）',
    );
  });

  test('stopAutoRefresh 之后不再刷新（避免进程退出后被定时器拖住）', async () => {
    let listCalls = 0;
    const { bridge } = createHarness({
      listTools: () => {
        listCalls += 1;
        return [toolInfo('catsco_run_status')];
      },
    });

    bridge.startAutoRefresh(1);
    await new Promise(resolve => setTimeout(resolve, 40));
    bridge.stopAutoRefresh();
    const settled = listCalls;
    assert.ok(settled > 0, '开启后应该至少刷新过一次');

    await new Promise(resolve => setTimeout(resolve, 60));
    assert.equal(listCalls, settled, 'stopAutoRefresh 之后不应再有刷新');
  });

  test('产物文件：正文里已经写了的地址不再重复列一遍', async () => {
    // 平台新版把「📎 附件：名字，N 字节，位置 <地址>」直接写进了 output.text。
    // 再原样列一遍会让模型把同一个链接说两次 —— 用户看到两条一模一样的话。
    const attachmentURL = 'https://app.catsco.cc/uploads/files/abc.txt';
    const { bridge, manager } = createHarness({
      listTools: () => [toolInfo('catsco_hello')],
      callTool: () => ({
        isError: false,
        contentText: 'run=r1 session=s1 status=completed',
        structured: {
          contract_version: 'catsco.service-run-result.v1',
          status: 'completed',
          run_id: 'r1',
          session_id: 's1',
          output: { text: `清单存好了。\n📎 附件：abc.txt，430 字节，位置 ${attachmentURL}` },
          files: [attachmentURL],
          attachments: [{ name: 'abc.txt', url: attachmentURL, size: 430, kind: 'file' }],
        },
      }),
    });
    await bridge.refresh();

    const tool = manager.getTool('catsco_hello');
    assert.ok(tool);
    const result = await tool.execute({ input: { text: 'hi' } }, context);
    const content = (result as { content: string }).content;

    assert.equal(
      content.split(attachmentURL).length - 1,
      1,
      `同一个地址只能出现一次：${content}`,
    );
    assert.doesNotMatch(content, /产物文件/);
  });

  test('轮询连续失败：不把「仍在运行」当结论，明确告知轮询已中断', async () => {
    const { bridge, manager } = createHarness({
      listTools: () => [toolInfo('catsco_hello'), toolInfo('catsco_run_status')],
      callTool: name => {
        if (name === 'catsco_hello') {
          return {
            isError: false,
            contentText: 'run=r9 session=s9 status=running',
            structured: { status: 'running', run_id: 'r9', session_id: 's9' },
          };
        }
        throw new Error('socket hang up');
      },
      runPollTimeoutMs: 5_000,
      runPollIntervalMs: 1,
    });
    await bridge.refresh();

    const result = await manager.getTool('catsco_hello')!.execute({ input: {} }, context);
    const content = (result as { content: string }).content;

    // 轮询通道坏了 ≠ 任务还在推进：结果文本必须把原因说出来，并指向 catsco_run_status。
    assert.equal(result.ok, true);
    assert.match(content, /自动轮询已中断/);
    assert.match(content, /socket hang up/);
    assert.match(content, /catsco_run_status/);
  });

  test('单次抖动不算通道坏：重试后仍能拿到终态', async () => {
    let polls = 0;
    const { bridge, manager } = createHarness({
      listTools: () => [toolInfo('catsco_hello'), toolInfo('catsco_run_status')],
      callTool: name => {
        if (name === 'catsco_hello') {
          return {
            isError: false,
            contentText: 'run=r10 session=s10 status=running',
            structured: { status: 'running', run_id: 'r10', session_id: 's10' },
          };
        }
        polls += 1;
        if (polls === 1) throw new Error('transient 502');
        return {
          isError: false,
          contentText: 'run=r10 status=completed',
          structured: { status: 'completed', run_id: 'r10', session_id: 's10', output: { text: '最终答复' } },
        };
      },
      runPollTimeoutMs: 5_000,
      runPollIntervalMs: 1,
    });
    await bridge.refresh();

    const result = await manager.getTool('catsco_hello')!.execute({ input: {} }, context);
    const content = (result as { content: string }).content;

    assert.equal(result.ok, true);
    assert.match(content, /最终答复/);
    assert.doesNotMatch(content, /自动轮询已中断/);
    assert.equal(polls, 2);
  });

  test('无结构化结果且正文为空：报失败，不当成「成功但没内容」', async () => {
    const { bridge, manager } = createHarness({
      listTools: () => [toolInfo('catsco_hello')],
      callTool: () => ({ isError: false, contentText: '   ' }),
    });
    await bridge.refresh();

    const result = await manager.getTool('catsco_hello')!.execute({ input: {} }, context);

    assert.equal(result.ok, false);
    assert.equal((result as { errorCode: string }).errorCode, 'catsco_empty_result');
  });

  test('返问续聊：模型没带 session_id 时，桥自动补上一轮的会话（只补一次）', async () => {
    const calls: Array<Record<string, unknown>> = [];
    const { bridge, manager } = createHarness({
      listTools: () => [toolInfo('catsco_hello')],
      callTool: (_name, args) => {
        calls.push(args);
        if (calls.length === 1) {
          return {
            isError: false,
            contentText: 'status=awaiting_input question=要哪个分支？',
            structured: { status: 'awaiting_input', run_id: 'r1', session_id: 's1', output: { question: '要哪个分支？' } },
          };
        }
        if (calls.length === 2) {
          return {
            isError: false,
            contentText: 'status=awaiting_input question=要哪个环境？',
            structured: { status: 'awaiting_input', run_id: 'r2', session_id: 's1', output: { question: '要哪个环境？' } },
          };
        }
        return { isError: false, contentText: 'status=completed', structured: { status: 'completed', run_id: 'r3', session_id: 's1', output: { text: '好了' } } };
      },
      runPollTimeoutMs: 0,
    });
    await bridge.refresh();
    const ctx = { sessionId: 'local-session-1' } as ToolExecutionContext;
    const tool = manager.getTool('catsco_hello')!;

    await tool.execute({ input: { text: '部署' } }, ctx);
    await tool.execute({ input: { text: 'main' } }, ctx);
    await tool.execute({ input: { text: '预发' } }, ctx);

    assert.equal(calls[0].session_id, undefined);
    // 用户回的是那句返问：模型没感知，桥补上。
    assert.equal(calls[1].session_id, 's1');
    assert.equal(calls[2].session_id, 's1');
  });

  test('返问续聊：模型自己带了 session_id 就以它为准；那一单收尾后不再硬塞旧的', async () => {
    const calls: Array<Record<string, unknown>> = [];
    const { bridge, manager } = createHarness({
      listTools: () => [toolInfo('catsco_hello')],
      callTool: (_name, args) => {
        calls.push(args);
        // 第一次返问；第二次（模型自带 session）直接完成。
        if (calls.length === 1) {
          return {
            isError: false,
            contentText: 'status=awaiting_input',
            structured: { status: 'awaiting_input', run_id: 'r1', session_id: 's1', output: { question: '要哪个分支？' } },
          };
        }
        return {
          isError: false,
          contentText: 'status=completed',
          structured: { status: 'completed', run_id: 'r2', session_id: 's-explicit', output: { text: '好了' } },
        };
      },
      runPollTimeoutMs: 0,
    });
    await bridge.refresh();
    const ctx = { sessionId: 'local-session-1' } as ToolExecutionContext;
    const tool = manager.getTool('catsco_hello')!;

    await tool.execute({ input: { text: '部署' } }, ctx);
    await tool.execute({ input: { text: '我自己指定的' }, session_id: 's-explicit' } as any, ctx);
    await tool.execute({ input: { text: '再问一句' } }, ctx);

    assert.equal(calls[1].session_id, 's-explicit', '模型显式指定的会话必须原样透传，不能被桥改写');
    // 上一单已经 completed，返问线索结束：下一单不能再被接回 s1。
    assert.equal(calls[2].session_id, undefined);
  });

  test('返问续聊：超过 TTL 就不再自动补（避免把新任务接到旧会话上）', async () => {
    const calls: Array<Record<string, unknown>> = [];
    let clock = 0;
    const { bridge, manager } = createHarness({
      listTools: () => [toolInfo('catsco_hello')],
      callTool: (_name, args) => {
        calls.push(args);
        return {
          isError: false,
          contentText: 'status=awaiting_input',
          structured: { status: 'awaiting_input', run_id: 'r1', session_id: 's1', output: { question: '要哪个分支？' } },
        };
      },
      runPollTimeoutMs: 0,
      now: () => clock,
      resumeTtlMs: 1000,
    });
    await bridge.refresh();
    const ctx = { sessionId: 'local-session-1' } as ToolExecutionContext;
    const tool = manager.getTool('catsco_hello')!;

    await tool.execute({ input: { text: '部署' } }, ctx);
    clock = 5000;
    await tool.execute({ input: { text: '过了很久的新任务' } }, ctx);

    assert.equal(calls[1].session_id, undefined);
  });
});

describe('CatsCo 回复归属（群会话）', () => {
  test('同一群会话共用一个 sessionKey：多单共存，按到达顺序认领，互不覆盖', () => {
    const tracker = new BotCallReplyTracker(() => 0, 60_000);
    const groupKey = 'catscompany:group:6393:actor:38';

    tracker.note(groupKey, 'bot-session-A', 11);
    tracker.note(groupKey, 'bot-session-B', 22);
    assert.equal(tracker.size(groupKey), 2, '两单必须都在，后到的不能把先到的顶掉');

    // 中间叙述只读队首，不消费。
    assert.deepStrictEqual(tracker.forReply(groupKey, { progress: true }), { replyTo: 11, turnProgress: true });
    assert.equal(tracker.size(groupKey), 2);

    // A 的最终回复：带走自己的 turnDone，并消费掉自己那条。
    assert.deepStrictEqual(tracker.forReply(groupKey), { replyTo: 11, turnDone: 'bot-session-A' });
    // B 还在，拿到的是自己的。
    assert.deepStrictEqual(tracker.forReply(groupKey), { replyTo: 22, turnDone: 'bot-session-B' });
    assert.equal(tracker.forReply(groupKey), undefined);
  });

  test('真人消息清空登记；过期登记不猜', () => {
    let clock = 0;
    const tracker = new BotCallReplyTracker(() => clock, 1000);

    tracker.note('k', 'bot-session-A', 11);
    tracker.clear('k');
    assert.equal(tracker.forReply('k'), undefined, '真人回合不该带上平台派活的标记');

    tracker.note('k', 'bot-session-A', 12);
    clock = 2000;
    assert.equal(tracker.forReply('k'), undefined, '过期就宁可什么都不带');
  });

  test('同一 bot 会话重复登记不产生重复条目', () => {
    const tracker = new BotCallReplyTracker(() => 0, 60_000);
    tracker.note('k', 'bot-session-A', 11);
    tracker.note('k', 'bot-session-A', 11);
    assert.equal(tracker.size('k'), 1);
  });
});

  // —— 系统工具（run_status / share_self）不是「另一个 Agent」——
  test('catsco_share_self：不注入 bot_uid（服务端参数里没有这个字段）', async () => {
    const executed: Array<Record<string, unknown>> = [];
    const { bridge, manager } = createHarness({
      listTools: () => [toolInfo('catsco_share_self')],
      resolveBotUid: () => 1619,
      callTool: (_name, args) => {
        executed.push(args);
        return { isError: false, contentText: 'ok', structured: { action: 'publish', slug: 'jack-ops', active: true } };
      },
    });
    await bridge.refresh();

    await manager.getTool('catsco_share_self')!.execute({ action: 'publish', name: 'x' }, context);

    assert.equal(executed[0].bot_uid, undefined, '平台自带工具不该被塞 bot_uid');
  });

  test('系统工具：显式 agent 清单过滤不掉它们', async () => {
    const { bridge, manager } = createHarness({
      listTools: () => [toolInfo('catsco_hello'), toolInfo('catsco_run_status'), toolInfo('catsco_share_self')],
      resolveAgentSlugs: () => ['hello'],
    });
    await bridge.refresh();

    assert.ok(manager.getTool('catsco_hello'), '清单内的 agent 工具要注册');
    assert.ok(manager.getTool('catsco_run_status'), 'run_status 必须留着（轮询依赖）');
    assert.ok(
      manager.getTool('catsco_share_self'),
      'share_self 不是 agent 清单里的条目，scope 过滤不该把它排除',
    );
  });

  for (const [name, args, text] of [
    ['catsco_compute_preview', { task: { topology: 'independent_shards', shards: 8, logical_cpus: 2, memory_mib: 1024 } },
      '| 运行位置 | 费用上限 |\n| --- | --- |\n| 云集群 | 待报价 |'],
    ['catsco_compute_task_quote', { nodes: 2, logical_cpus: 2, memory_mib: 1024, wall_seconds: 60 },
      '请本人确认报价'],
    ['catsco_compute_task_status', { quote_id: 'hpc_abcd' }, 'Cats 算力任务状态：active'],
  ] as const) {
    test(`${name} 保留服务端描述及参数`, async () => {
      const { bridge, manager } = createHarness({
        listTools: () => [toolInfo(name, '算力工具')],
        resolveAgentSlugs: () => [],
        resolveBotUid: () => 1619,
        callTool: (toolName, input) => {
          assert.equal(toolName, name);
          // 算力工具额外带上 bot_uid：任务结束回执要投给发起报价的 bot。
          assert.deepEqual(input, { ...args, bot_uid: 1619 });
          return { isError: false, contentText: text };
        },
      });
      await bridge.refresh();
      const tool = manager.getTool(name)!;
      assert.equal(tool.definition.description, '算力工具');
      assert.deepEqual(await tool.execute(args, context), { ok: true, content: text });
    });
  }

  test('系统工具的描述不套「这是另一个 Agent」的用法指引', async () => {
    const { bridge, manager } = createHarness({
      listTools: () => [toolInfo('catsco_share_self', '把自己分享成可被调用的工具')],
    });
    await bridge.refresh();

    const description = manager.getTool('catsco_share_self')!.definition.description;
    assert.equal(description, '把自己分享成可被调用的工具');
    assert.doesNotMatch(description, /另一个 Agent/);
  });

  // 长任务（渲染/转码）是常态：结果文本必须说清「别重发、别假定完成」。
  test('running 且轮询超时：明确告诉模型这是长任务，不要重复发起', async () => {
    const { bridge, manager } = createHarness({
      listTools: () => [toolInfo('catsco_hello')],
      callTool: () => ({
        isError: false,
        contentText: 'status=running',
        structured: { status: 'running', run_id: 'r1', session_id: 's1' },
      }),
      runPollTimeoutMs: 1,
      runPollIntervalMs: 1,
    });
    await bridge.refresh();

    const result = await manager.getTool('catsco_hello')!.execute({ input: {} }, context);
    const content = (result as { content: string }).content;

    assert.match(content, /长任务/);
    assert.match(content, /不要重复发起/);
    assert.match(content, /catsco_run_status/);
  });

  // 应用被收回后，本地工具面要立刻收敛（不用等 30s 定时刷新，更不该让用户点第二下）。
  test('调到一个已被收回的应用：立刻后台重拉并移除该工具', async () => {
    let tools = [toolInfo('catsco_gone')];
    const { bridge, manager, clients } = createHarness({
      listTools: () => tools,
      callTool: () => ({ isError: true, contentText: 'agent_not_found: 该应用已被发布者收回' }),
      refreshIntervalMs: 0,
    });
    await bridge.refresh();
    const before = clients.length;

    // 服务端那边已经没有了
    tools = [];
    const result = await manager.getTool('catsco_gone')!.execute({ input: {} }, context);
    assert.equal(result.ok, false);
    assert.equal((result as { errorCode: string }).errorCode, 'agent_not_found');

    await new Promise(resolve => setTimeout(resolve, 100));
    assert.ok(clients.length > before, '收到 agent_not_found 后应当立刻重拉工具面');
    assert.equal(
      bridge.getBridgedToolNames().includes('catsco_gone'),
      false,
      '被收回的工具应当从本地工具面移除',
    );
  });

test('算力报价返回合法 quote_id：登记原对话路由，非法 quote_id 忽略', async () => {
  const pending: Array<Record<string, unknown>> = [];
  const { bridge, manager } = createHarness({
    listTools: () => [toolInfo('catsco_compute')],
    callTool: (_name, args) => {
      assert.deepStrictEqual(args, { input: { action: 'quote', task: { nodes: 1 } } });
      return {
        isError: false,
        contentText: 'quote',
        structured: { quote_id: 'hpc_0123456789abcdef0123456789abcdef' },
      };
    },
    onComputeTaskPending: info => pending.push(info),
  });
  await bridge.refresh();

  const routedContext = {
    sessionId: 'catscompany:p2p_441_1619',
    channel: { chatId: 'p2p_441_1619', reply: async () => {} },
    executionScope: { actorUserId: 'usr441' },
  } as unknown as ToolExecutionContext;
  const result = await manager.getTool('catsco_compute')!.execute({ input: { action: 'quote', task: { nodes: 1 } } }, routedContext);
  assert.equal(result.ok, true);
  assert.deepStrictEqual(pending, [{
    quoteId: 'hpc_0123456789abcdef0123456789abcdef',
    toolName: 'catsco_compute',
    conversationSessionKey: 'catscompany:p2p_441_1619',
    conversationTopic: 'p2p_441_1619',
    actorUserId: 'usr441',
  }]);
});

test('算力报价没有合法 quote_id：不登记回执路由', async () => {
  const pending: Array<Record<string, unknown>> = [];
  const { bridge, manager } = createHarness({
    listTools: () => [toolInfo('catsco_compute')],
    callTool: () => ({
      isError: false,
      contentText: 'quote',
      structured: { quote_id: 'hpc_invalid' },
    }),
    onComputeTaskPending: info => pending.push(info),
  });
  await bridge.refresh();
  await manager.getTool('catsco_compute')!.execute({ input: { action: 'quote' } }, context);
  assert.deepStrictEqual(pending, []);
});

test('parseComputeTaskQuoteId 接受 HPC 和精确长度的小写 ECS quote_id', () => {
  assert.equal(parseComputeTaskQuoteId({ quote_id: 'hpc_0123456789abcdef0123456789abcdef' }), 'hpc_0123456789abcdef0123456789abcdef');
  assert.equal(parseComputeTaskQuoteId({ quote_id: 'hpc_invalid' }), null);
  assert.equal(parseComputeTaskQuoteId({ quote_id: 123 }), null);
  const ecsId = 'ecs_0123456789abcdef0123456789abcdef';
  assert.equal(parseComputeTaskQuoteId({ quote_id: ecsId }), ecsId);
  for (const invalid of [ecsId.slice(0, -1), `${ecsId}0`, `${ecsId}\n`, ` ${ecsId}`, ecsId.toUpperCase()]) {
    assert.equal(parseComputeTaskQuoteId({ quote_id: invalid }), null);
  }
});

test('算力错误码 + 服务端说明：两句都要，不能把字段级原因吞掉', () => {
  const bare = mapToolErrorMessage('invalid_compute_task');
  assert.match(bare, /报价参数不合法/);
  assert.match(bare, /catalog/);

  const withDetail = mapToolErrorMessage('invalid_compute_task', 'wall_seconds 必须是 60 的整数倍（收到 90）');
  assert.match(withDetail, /报价参数不合法/);
  assert.match(withDetail, /服务端说明：wall_seconds 必须是 60 的整数倍（收到 90）/);

  // 老行为不变：没映射的码照样带码和说明。
  assert.equal(mapToolErrorMessage('weird_code'), '远端工具返回错误：weird_code');
  assert.match(mapToolErrorMessage('weird_code', '细节'), /weird_code.*细节/);
});

test('ECS 区分报价过期与受理不明，只提示重新报价，不代为下单', async () => {
  const sent: unknown[] = [];
  const pending: unknown[] = [];
  const { bridge } = createHarness({ onComputeTaskPending: info => pending.push(info), callTool: (_, args) => {
    sent.push(args);
    return { isError: true, contentText: args.action === 'confirm'
      ? 'compute_quote_expired: 旧说明' : 'compute_task_not_found' };
  } });
  const base = { mode: 'ecs', quote_id: 'ecs_' + 'a'.repeat(32) };
  const expired = await bridge.executeRemoteTool('catsco_compute', { ...base, action: 'confirm', max_units: 1 });
  assert.equal(expired.errorCode, 'compute_quote_expired');
  assert.match(expired.message!, /未下单.*不代表资源不可用.*action=quote.*重新确认/);
  assert.doesNotMatch(expired.message!, /5 分钟|旧说明/);
  const missing = await bridge.executeRemoteTool('catsco_compute', { ...base, action: 'status' });
  assert.equal(missing.errorCode, 'compute_task_not_found');
  assert.match(missing.message!, /可能已清理.*确定未下单.*受理不明.*勿重复下单/);
  assert.equal(sent.length, 2);
  assert.deepEqual(pending, []);
});

test('算力错误码覆盖：确认/过期/积分不足都有可操作话术', () => {
  for (const code of [
    'compute_quote_expired',
    'compute_quote_mismatch',
    'compute_credit_insufficient',
    'compute_task_not_found',
    'compute_task_unavailable',
    'no_priced_compute_shape',
    'bot_not_owned_by_caller',
    'compute_rental_unavailable',
    'invalid_compute_rental',
    'compute_rental_not_ready',
    'compute_rental_credentials_unavailable',
  ]) {
    const text = mapToolErrorMessage(code);
    assert.doesNotMatch(text, /^远端工具返回错误/, `${code} 没有策展文案`);
  }
});

test('quote_id 形状不符时留日志，不静默失去认领能力', () => {
  const warnings: string[] = [];
  const original = Logger.warning;
  Logger.warning = (message: string) => { warnings.push(message); };
  try {
    assert.equal(parseComputeTaskQuoteId({ quote_id: 'hpc_invalid' }), null);
    assert.equal(parseComputeTaskQuoteId({ quote_id: 'hpc_0123456789abcdef0123456789abcdef' }),
      'hpc_0123456789abcdef0123456789abcdef');
    assert.equal(warnings.length, 1);
    assert.match(warnings[0], /id 形状与约定不符/);
  } finally {
    Logger.warning = original;
  }
});

const baseMachine = { flavor: 'cpu', duration_seconds: 60, bandwidth_mbps: 1, egress_budget_gb: 1 };
const ecsRental = { machines: [{ ...baseMachine, image_id: 'image', disk_type: 'system', disk_gib: 80 }] };

test('算力选型提示只在服务端声明 ECS 时前置，保留原描述和交付规则', async () => {
  for (const modes of [['slurm'], ['slurm', 'ecs']]) {
    const { bridge, manager } = createHarness({
      resolveEndpoint: () => ({ url: 'https://mock.example.test/api/mcp', token: 'test-token' }),
      listTools: () => [{ name: 'catsco_compute', description: '服务端计费规则', inputSchema: {
        properties: {
          mode: { type: 'string', enum: modes },
          catalog_query: { type: 'object', description: '目录原文' },
          stock_query: { type: 'object', description: '库存原文' },
        },
      } }],
    });
    await bridge.refresh();
    const { description, parameters } = manager.getTool('catsco_compute')!.definition;
    assert.match(description, /服务端计费规则/);
    assert.match(description, /deliver_to_chat=true/);
    assert.doesNotMatch(description, /算力卡片|\d+\s*字|逐方案给出/);
    const prefix = description.split('服务端计费规则')[0];
    if (modes.includes('ecs')) {
      assert.match(prefix, /local_compute_resources.*小任务无需询价/);
      assert.match(prefix, /同轮.*mode=ecs.*独立调用 action=preview.*免费/);
      assert.match(prefix, /未读到输入.*假设.*未核实.*不从小样外推/);
      assert.match(prefix, /安装权限.*预计超期.*catalog.*preview/);
      assert.match(prefix, /反复失败.*资源瓶颈.*不得 confirm/);
      assert.match(prefix, /剩余时间.*理论最少并发.*保守并发.*startup\.max_wait_seconds.*截止时间减去准备、计算、回传和余量.*最迟 ready.*不代表必然失败/);
      assert.match(prefix, /库存提示不保证数量和交付/);
      assert.match(prefix, /rental_enabled=false.*平台未开放.*不能查库存、试算或下单.*兼容镜像.*region_ids.*discovery_partial=true.*未翻完页.*显存未知不猜/);
      assert.match(prefix, /租期从 ready 起至少覆盖准备、计算和回传.*预占不是实扣.*不得正式报价.*不得 confirm/);
      assert.match(prefix, /平台方案.*硬件.*租期.*不透露供应商.*专属型号.*地域 ID.*接口限制/);
      assert.match(prefix, /订单 action=status.*预占、实扣和退回.*仅用户明确要求查账.*bill_evidence/);
      assert.match(prefix, /租前清点.*迁移.*无秘密.*版本、架构、系统依赖和许可.*用户文件经同意.*实测.*总耗时与成本/);
      assert.match(prefix, /software_catalog.*兼容版本.*regions.*内网覆盖.*不据此限定选机.*不自动转公网/);
      assert.doesNotMatch(prefix, /software_source|mirror_count/);
      assert.equal(parameters.properties.software_source, undefined);
      assert.doesNotMatch(prefix, /阿里云|天翼云/);
      assert.match(parameters.properties.catalog_query.description!, /limit.*50.*next_offset.*目录原文/);
      assert.match(parameters.properties.stock_query.description!, /顶层 provider=aliyun.*stock_query.flavor.*库存原文/);
    } else {
      assert.equal(prefix, '');
      assert.doesNotMatch(description, /bill_evidence/);
      assert.doesNotMatch(description, /software_catalog|software_fetch/);
      assert.equal(parameters.properties.catalog_query.description, '目录原文');
      assert.equal(parameters.properties.stock_query.description, '库存原文');
    }
  }
});

test('ECS 仅在 schema 支持时引导按目录解析公开包、检查缓存并复用原取包权限', async () => {
  const name = 'catsco_compute';
  const field = { type: 'string' };
  const properties = {
    mode: { ...field, enum: ['ecs'] }, action: { ...field, enum: ['software_catalog', 'software_resolve', 'software_fetch'] },
    software_repo: field, software_name: field, software_version: field, software_platform: { ...field, enum: ['linux-x64', 'linux-arm64'] },
    software_filename: field, software_source: { ...field, enum: ['internal', 'mirrors'] }, software_id: field,
  };
  const define = async (overrides = {}) => {
    const { manager, bridge } = createHarness({ listTools: () => [{ name, description: '原始规则',
      inputSchema: { properties: { ...properties, ...overrides } } }] });
    await bridge.refresh();
    return manager.getTool(name)!.definition;
  };
  for (const overrides of [{ mode: { ...field, enum: ['slurm'] } }, { action: { ...field, enum: ['software_catalog', 'software_fetch'] } },
    { software_platform: undefined }, { software_name: { type: 'object' } }]) {
    assert.doesNotMatch((await define(overrides)).description, /software_resolve|repositories|software_filename|热门缓存/);
  }
  const partial = await define({ software_filename: undefined, software_source: undefined });
  assert.match(partial.description, /software_resolve/);
  assert.doesNotMatch(partial.description, /software_filename|software_source|mirror_count/);
  const { description, parameters } = await define();
  for (const [key, schema] of Object.entries(properties)) assert.deepEqual(parameters.properties[key], schema);
  assert.match(description, /租前清点.*software_catalog.*内网包.*同会话.*ready.*software_resolve.*不是新增付费授权/);
  assert.match(description, /software_repo.*repositories.*pypi.*npm.*blender.*node.*conda.*software_name.*software_version.*latest.*software_platform.*linux-x64.*linux-arm64.*software_filename/);
  assert.match(description, /不传 quote_id.*URL.*路径.*命令.*公开包名.*私有依赖.*秘密.*混淆.*ABI.*packages.*sha256.*sha512.*锁定精确版本.*software_id/);
  assert.match(description, /regions.*内网热门缓存.*未命中不能擅自联网.*机器已联网.*用户允许.*不自动安装或解析依赖.*包管理器.*锁文件.*签名.*哈希.*apt.*conda.*PyTorch/);
  assert.match(description, /software_fetch.*只走内网.*不自动转公网.*mirror_count>0.*原机 ready.*software_source=mirrors/);
  assert.match(description, /原始规则/);
});

test('公开仓库解析透传平台目录和多个精确候选，不登记付费回执或自动取包', async () => {
  const name = 'catsco_compute';
  const repositories = ['pypi', 'npm', 'blender', 'node', 'conda', 'future-index'];
  const software_id = `hub-${'0a'.repeat(20)}@1/linux-arm64`;
  const pkg = { name: '@scope/tool', version: '1.2.3', platform: 'linux-arm64', filename: 'tool-1.2.3.tgz',
    bytes: 123, software_id, regions: ['cached'], mirror_count: 2 };
  const packages = [{ ...pkg, sha512: 'a'.repeat(128) }, { ...pkg, filename: 'tool-1.2.3.tar.gz',
    software_id: `hub-${'b'.repeat(40)}@1/linux-arm64`, regions: [], sha256: 'c'.repeat(64) }];
  const pending: unknown[] = [];
  const sent: unknown[] = [];
  const { bridge } = createHarness({ resolveBotUid: () => 42, onComputeTaskPending: info => pending.push(info),
    listTools: () => [{ name, inputSchema: { properties: {
      mode: { type: 'string', enum: ['ecs'] }, action: { type: 'string' }, software_repo: { type: 'string', enum: repositories },
      software_name: { type: 'string' }, software_version: { type: 'string' }, software_platform: { type: 'string' },
    } } }],
    callTool: (_, args) => {
      sent.push(args);
      return { isError: false, contentText: '', structured: args.action === 'software_catalog' ? { repositories } : { packages } };
    } });
  const catalog = { mode: 'ecs', action: 'software_catalog' };
  const lookup = { mode: 'ecs', action: 'software_resolve', software_repo: 'npm', software_name: pkg.name,
    software_version: 'latest', software_platform: pkg.platform };
  const future = { ...lookup, software_repo: 'future-index', software_name: 'tool', software_version: '1.2.3+cpu' };
  const denied = async (args: object) => assert.equal((await bridge.executeRemoteTool(name, { ...args })).errorCode,
    'compute_software_resolve_invalid');
  await denied(lookup);
  await bridge.refresh();
  await denied({ ...lookup, software_filename: pkg.filename });
  await denied({ ...lookup, software_repo: 'unsupported', software_name: 'demo' });
  assert.deepEqual(sent, []);
  for (const args of [catalog, lookup, future]) {
    const result = await bridge.executeRemoteTool(name, args);
    assert.ok(result.ok && result.sensitiveContent);
    assert.deepEqual(JSON.parse(result.content as string), args === catalog ? { repositories } : { packages });
  }
  assert.deepEqual(sent, [catalog, lookup, future]);
  assert.deepEqual(pending, []);
});

test('ECS 软件目录和取包结果只进入紧接的模型请求，历史与进度不含私有结果', async () => {
  const name = 'catsco_compute';
  const quote_id = `ecs_${'b'.repeat(32)}`;
  const software_id = 'solver@2/linux-arm64';
  const source = { type: 'string', enum: ['internal', 'mirrors'] };
  const { manager, bridge } = createHarness({
    listTools: () => [{ name, inputSchema: { properties: {
      mode: { type: 'string', enum: ['ecs'] }, action: { type: 'string', enum: ['software_catalog', 'software_fetch'] },
      software_source: source, software_id: { type: 'string' }, quote_id: { type: 'string' },
      machine_index: { type: 'integer' }, timeout_seconds: { type: 'integer' },
    } } }],
    callTool: (_, args) => ({ isError: false, contentText: '', structured: args.action === 'software_catalog'
      ? { packages: [{ software_id, regions: ['private-region'], mirror_count: 2 }] } : { path: '/private/package' } }),
  });
  await bridge.refresh();
  const definition = manager.getTool(name)!.definition;
  assert.deepEqual(definition.parameters.properties.software_source, source);
  assert.match(definition.description, /internal.*只走内网.*mirror_count>0.*联网授权.*无离线限制.*software_source=mirrors.*timeout_seconds.*10–120/);
  const channel = { chatId: 'topic' } as any;
  const calls = [{ mode: 'ecs', action: 'software_catalog' },
    { mode: 'ecs', action: 'software_fetch', quote_id, machine_index: 0, software_id, software_source: 'mirrors' }];
  const inputs: string[] = [];
  const progress: string[] = [];
  const runner = new ConversationRunner({
    chat: async (messages: unknown) => {
      const args = calls[inputs.length];
      inputs.push(JSON.stringify(messages));
      if (!args) return { content: 'done' };
      return { content: '', toolCalls: [{ id: args.action, type: 'function', function: { name, arguments: JSON.stringify(args) } }] };
    },
  } as any, manager, { stream: false, toolExecutionContext: { sessionId: 'session', workingDirectory: process.cwd(), channel } });
  const result = await withEcsReceipt({ quoteId: quote_id, machineIndex: 0, sessionKey: 'session', topic: 'topic',
    channel, isCurrent: () => true, canFetchSoftware: () => true }, () => runner.run([{ role: 'user', content: 'test' }], {
    onToolEnd: (_name, _id, text) => { progress.push(text); },
  }));
  assert.match(inputs[1], /private-region.*mirror_count.*2/);
  assert.doesNotMatch(inputs[2], /private-region/);
  assert.match(inputs[2], /private\/package/);
  assert.doesNotMatch(JSON.stringify({ progress, messages: result.newMessages }), /private-region|private\/package/);
  assert.doesNotMatch(JSON.stringify(result.newMessages), /solver@2/);
});

test('目录后核验工程：后续模型能区分成功、失败和隐藏，历史不留明细', async () => {
  for (const failed of [false, true]) {
    const name = 'catsco_compute';
    const { manager, bridge } = createHarness({
      listTools: () => [{ name, inputSchema: { properties: {
        mode: { type: 'string', enum: ['ecs'] }, action: { type: 'string', enum: ['software_catalog', 'status'] },
      } } }],
      callTool: (_, args) => args.action === 'software_catalog'
        ? { isError: failed, contentText: failed ? 'compute_software_unavailable: private-cause' : '',
          structured: { packages: [{ runtime: { profile: 'private-runtime' } }] } }
        : { isError: false, contentText: 'checked' },
    });
    await bridge.refresh();
    const seen: string[] = [];
    const runner = new ConversationRunner({ chat: async (messages: unknown) => {
      const action = ['software_catalog', 'status'][seen.length];
      seen.push(JSON.stringify(messages));
      return action ? { content: '', toolCalls: [{ id: action, type: 'function', function: {
        name, arguments: JSON.stringify({ mode: 'ecs', action }),
      } }] } : { content: 'done' };
    } } as any, manager, { stream: false });
    const result = await runner.run([{ role: 'user', content: 'check' }]);
    assert.match(seen[1], failed ? /软件库暂不可用/ : /private-runtime/);
    for (const history of [seen[2], JSON.stringify(result.newMessages)]) {
      assert.doesNotMatch(history, /private-runtime|private-cause/);
      assert.match(history, failed ? /软件目录查询失败/ : /软件目录查询成功.*已隐藏.*重新查询/);
      assert.doesNotMatch(history, failed ? /目录查询成功/ : /目录查询失败/);
    }
  }
});

test('ECS 工程输入与运行时：先核对授权和传输，受控入口不再解包', async () => {
  const name = 'catsco_compute';
  const { manager, bridge } = createHarness({ listTools: () => [{ name, inputSchema: { properties: {
    mode: { type: 'string', enum: ['ecs'] }, action: { type: 'string' }, content_base64: { type: 'string' },
  } } }] });
  await bridge.refresh();
  const hint = manager.getTool(name)!.definition.description;
  assert.match(hint, /租前.*字节数.*SHA-256.*put_file.*content_base64.*本地路径.*手抄/);
  assert.match(hint, /授权.*原会话.*不带凭据.*不跟随跳转.*校验/);
  assert.match(hint, /software_catalog.*仅.*下一.*明细.*不代表失败/);
  assert.match(hint, /runtime_ready.*executable.*不.*重新解包/);
});

test('受控取包仅接受同机同包、已自检的内网入口，保留旧包协议', async () => {
  const args = { mode: 'ecs', action: 'software_fetch', quote_id: `ecs_${'a'.repeat(32)}`,
    software_id: 'blender@4.5.18/linux-x64', machine_index: 0 };
  const sha256 = 'a'.repeat(64);
  const runtime = { profile: 'blender-cycles-v1', sha256: 'b'.repeat(64) };
  const ready = { mode: 'ecs', software_source: 'internal', machine_index: 0, software_id: args.software_id,
    runtime, sha256, runtime_ready: true, executable: `/root/.cats-software/${sha256}/env-${runtime.sha256}/run` };
  const fetch = (structured: unknown) => createHarness({
    callTool: () => ({ isError: false, contentText: 'conflicting-hint', structured }),
  }).bridge.executeRemoteTool('catsco_compute', args);
  const good = await fetch(ready);
  assert.ok(good.ok && good.sensitiveContent);
  assert.ok(String(good.content).includes(ready.executable));
  assert.doesNotMatch(String(good.content), /conflicting-hint/);
  for (const change of [{ machine_index: 1 }, { software_id: 'other@1/linux-x64' }, { runtime_ready: false },
    { runtime_ready: undefined }, { runtime: null }, { software_source: 'mirrors' }, { executable: undefined },
    { executable: '/tmp/other' }, { runtime: { ...runtime, sha256: 'f'.repeat(64) } }]) {
    const bad = await fetch({ ...ready, ...change });
    assert.equal(bad.ok, false);
    assert.equal(bad.errorCode, 'compute_software_runtime_invalid');
    assert.doesNotMatch(JSON.stringify(bad), /conflicting-hint|cats-software|tmp\/other/);
  }
  assert.equal((await fetch({ path: '/legacy/package' })).ok, true);
});

test('软件库错误只发送本地文案，不拼接服务端错误和原始结构', async () => {
  const detail = 'https://private.invalid/token /secret';
  for (const [suffix, hint] of Object.entries({
    mirrors_unavailable: /暂无.*镜像/, mirrors_exhausted: /镜像.*停止/, integrity_failed: /禁止安装/,
    budget_exhausted: /未确认.*停止.*总准备预算/, partial_progress: /新增分段.*尚未校验.*总准备预算.*续传/,
    invalid_request: /timeout_seconds/, region_unavailable: /内网.*不自动/,
    not_found: /未收录/, unavailable: /暂不可用/, fetch_failed: /取包失败/,
    runtime_bundle_failed: /依赖包.*校验/, runtime_unpack_failed: /解包.*磁盘/,
    runtime_dependencies_failed: /动态库.*ABI/, runtime_probe_failed: /自检.*正式作业/,
    resolve_invalid: /公开包名.*精确版本/, resolve_unavailable: /公开仓库.*勿擅自联网/,
    resolve_busy: /繁忙.*稍后再试/, lock_expired: /已过期.*重新解析.*哈希.*software_id/,
  })) {
    const code = `compute_software_${suffix}`;
    const { bridge } = createHarness({ callTool: () => ({ isError: true, contentText: `${code}: ${detail}`, structured: { detail } }) });
    const result = await bridge.executeRemoteTool('catsco_compute', { mode: 'ecs', action: 'software_catalog' });
    assert.equal(result.ok, false);
    assert.equal(result.errorCode, code);
    assert.match(result.message, hint);
    assert.equal(result.message, mapToolErrorMessage(code, detail));
    assert.doesNotMatch(JSON.stringify(result), /private|secret/);
  }
});

test('SDK 只为 ECS 取包在 120 秒服务端预算外留出传输余量', async t => {
  const { createSdkMcpBridgeClientFactory, MCP_BRIDGE_CALL_TIMEOUT_MS } = await import('../src/mcp/mcp-sdk-client');
  const client = createSdkMcpBridgeClientFactory()({ url: 'https://mock.invalid', token: 'test' });
  const sdk = (client as any).client;
  const timeouts: number[] = [];
  t.mock.method(sdk, 'connect', async () => {});
  t.mock.method(sdk, 'callTool', async (_params, _schema, options) => {
    timeouts.push(options.timeout);
    return { content: [] };
  });
  for (const action of ['software_fetch', 'software_catalog', 'exec', 'software_resolve']) {
    await client.callTool('catsco_compute', { mode: 'ecs', action });
  }
  await client.close();
  assert.ok(timeouts[0] > 120_000 && timeouts[0] <= 150_000);
  assert.deepEqual(timeouts.slice(1), [MCP_BRIDGE_CALL_TIMEOUT_MS, MCP_BRIDGE_CALL_TIMEOUT_MS, MCP_BRIDGE_CALL_TIMEOUT_MS]);
});

test('ECS 只对完整逐机 schema 标明通用必填项，保留平台参数和混配语义', async () => {
  const fields = { flavor: { type: 'string' }, duration_seconds: { type: 'integer' }, bandwidth_mbps: { type: 'integer' },
    egress_budget_gb: { type: 'integer' }, image_id: { type: 'string' } };
  for (const [mode, properties] of [['ecs', fields], ['ecs', { flavor: fields.flavor }], ['slurm', fields]] as const) {
    const machines = { type: 'array', description: '平台台数限制', items: { type: 'object', properties } };
    const { bridge, manager } = createHarness({ listTools: () => [{ name: 'catsco_compute', inputSchema: { properties: {
      mode: { type: 'string', enum: [mode] }, rental: { type: 'object', properties: { machines } },
    } } }] });
    await bridge.refresh();
    const schema = manager.getTool('catsco_compute')!.definition.parameters.properties.rental.properties!.machines;
    if (mode === 'slurm') assert.deepStrictEqual(schema, machines);
    else assert.match(schema.description!, /同时需要.*混配.*互斥.*单独调用.*preview.*平台台数限制/);
    assert.deepStrictEqual(schema.items?.properties, properties);
    assert.deepStrictEqual(schema.items?.required, mode === 'ecs' && properties === fields ? Object.keys(baseMachine) : undefined);
  }
});

test('ECS 合并平台额外逐机必填项，过滤重复、未声明和非法项，不改原 schema', async () => {
  const properties = { flavor: { type: 'string' }, duration_seconds: { type: 'integer' }, bandwidth_mbps: { type: 'integer' },
    egress_budget_gb: { type: 'integer' }, image_id: { type: 'string' }, disk_type: { type: 'string' } };
  const required = ['image_id', 'flavor', 'image_id', 'unknown', 'toString', null, 5];
  const machines = { type: 'array', items: { type: 'object', properties, required } };
  const original = structuredClone(machines);
  const { bridge, manager } = createHarness({ listTools: () => [{ name: 'catsco_compute', inputSchema: { properties: {
    mode: { type: 'string', enum: ['slurm', 'ecs'] }, rental: { type: 'object', properties: { machines } },
  } } }] });
  await bridge.refresh();
  const definition = manager.getTool('catsco_compute')!.definition;
  assert.deepStrictEqual(definition.parameters.properties.rental.properties!.machines.items?.required,
    [...Object.keys(baseMachine), 'image_id']);
  assert.deepStrictEqual(machines, original);
});

test('同轮本机采样和各 ECS 方案独立返回原调用 ID；混配只发送一批，提示不拆单', async () => {
  const { bridge, manager, clients } = createHarness({
    listTools: () => [{ name: 'catsco_compute', inputSchema: { properties: { mode: { type: 'string', enum: ['ecs'] } } } }],
    callTool: () => ({ isError: false, contentText: '每机小时价 99 积分', structured: { max_units: 125, units_per_credit: 100 } }),
  });
  manager.registerTool(new LocalComputeResourcesTool());
  await bridge.refresh();
  const execute = (id: string, name: string, args: object) => manager.executeTool({
    id, type: 'function', function: { name, arguments: JSON.stringify(args) },
  }, [], { sessionId: 'evaluation' });
  const local = await execute('local', 'local_compute_resources', { command: '{}' });
  assert.ok(local.ok && local.tool_call_id === 'local');
  assert.equal(JSON.parse(String(local.content)).scope, 'agent_runtime');
  const gpu = { ...baseMachine, provider: 'aliyun', flavor: 'gpu' };
  const plans = [ecsRental.machines, [gpu], [...ecsRental.machines, gpu]]
    .map(machines => ({ mode: 'ecs', action: 'preview', rental: { machines } }));
  for (const [index, plan] of plans.entries()) {
    const id = `preview-${index}`;
    const result = await execute(id, 'catsco_compute', plan);
    assert.ok(result.ok && result.tool_call_id === id);
    const text = String(result.content);
    assert.match(text, /^整批最高预占 1\.25 积分（非实扣）。.*每机小时价不是预占上限.*租期不是预计工期.*缺规模或单份实测.*无法估时/);
    assert.match(text, /每机小时价 99 积分/);
    if (plan.rental.machines.length > 1) assert.match(text, /2 台合计为一个方案.*若是互斥备选.*分别重新 preview/);
    else assert.doesNotMatch(text, /重新 preview/);
  }
  assert.deepStrictEqual(clients.flatMap(client => client.calls), plans.map(args => ({ name: 'catsco_compute', args })));
});

describe('算力 preview 的本机采样', () => {
  test('preview 自动带上 agent_runtime，不用模型先去调 local_compute_resources', async () => {
    setMachineResourceSnapshotForTest({
      platform: 'linux',
      cpuCount: 8,
      totalMemoryBytes: 16 * 1024 ** 3,
      availableMemoryBytes: 9 * 1024 ** 3,
      sampledAt: 1_700_000_000_000,
    });
    const executed: Array<Record<string, unknown>> = [];
    const { bridge, manager } = createHarness({
      listTools: () => [toolInfo('catsco_compute')],
      resolveBotUid: () => 982,
      callTool: (_name, args) => {
        executed.push(args);
        return { isError: false, contentText: 'ok', structured: { skus: [] } };
      },
    });
    try {
      await bridge.refresh();
      const tool = manager.getTool('catsco_compute');
      assert.ok(tool);
      await tool.execute({ action: 'preview', task: { logical_cpus: 4, memory_mib: 8192 } }, context);
      const args = executed[0] as any;
      assert.equal(args.action, 'preview');
      assert.equal(args.bot_uid, 982);
      assert.deepStrictEqual(args.agent_runtime, {
        scope: 'agent_runtime',
        platform: 'linux',
        cpuLogicalCount: 8,
        totalMemoryBytes: 16 * 1024 ** 3,
        availableMemoryBytes: 9 * 1024 ** 3,
        sampledAt: new Date(1_700_000_000_000).toISOString(),
      });
      await tool.execute({ mode: 'slurm', action: 'preview' }, context);
      await tool.execute({ mode: 'ecs', action: 'preview', rental: ecsRental }, context);
      assert.deepStrictEqual(executed[1].agent_runtime, args.agent_runtime);
      assert.equal(executed[2].agent_runtime, undefined);
    } finally {
      __resetMachineResourceCacheForTest();
    }
  });

  test('调用方显式给了 agent_runtime 就不覆盖；quote 不注入', async () => {
    setMachineResourceSnapshotForTest({
      platform: 'linux',
      cpuCount: 8,
      totalMemoryBytes: 16 * 1024 ** 3,
      availableMemoryBytes: 9 * 1024 ** 3,
      sampledAt: 1_700_000_000_000,
    });
    const executed: Array<Record<string, unknown>> = [];
    const { bridge, manager } = createHarness({
      listTools: () => [toolInfo('catsco_compute')],
      resolveBotUid: () => 982,
      callTool: (_name, args) => {
        executed.push(args);
        return { isError: false, contentText: 'ok', structured: { skus: [] } };
      },
    });
    try {
      await bridge.refresh();
      const tool = manager.getTool('catsco_compute');
      assert.ok(tool);
      const explicit = { scope: 'agent_runtime', cpuLogicalCount: 64, platform: 'linux' };
      await tool.execute({ action: 'preview', agent_runtime: explicit, task: { logical_cpus: 4 } }, context);
      assert.deepStrictEqual((executed[0] as any).agent_runtime, explicit);
      await tool.execute({ action: 'quote', task: { nodes: 1, wall_seconds: 600 } }, context);
      assert.equal((executed[1] as any).agent_runtime, undefined);
    } finally {
      __resetMachineResourceCacheForTest();
    }
  });

  test('关了本机采样开关就不注入', async () => {
    const previous = process.env.XIAOBA_MACHINE_RESOURCES;
    process.env.XIAOBA_MACHINE_RESOURCES = 'off';
    const executed: Array<Record<string, unknown>> = [];
    const { bridge, manager } = createHarness({
      listTools: () => [toolInfo('catsco_compute')],
      resolveBotUid: () => 982,
      callTool: (_name, args) => {
        executed.push(args);
        return { isError: false, contentText: 'ok', structured: { skus: [] } };
      },
    });
    try {
      await bridge.refresh();
      const tool = manager.getTool('catsco_compute');
      assert.ok(tool);
      await tool.execute({ action: 'preview', task: { logical_cpus: 4 } }, context);
      assert.equal((executed[0] as any).agent_runtime, undefined);
    } finally {
      if (previous === undefined) delete process.env.XIAOBA_MACHINE_RESOURCES;
      else process.env.XIAOBA_MACHINE_RESOURCES = previous;
    }
  });
});
test('ECS 试算和报价拒绝 rental.provider，保留顶层默认值和逐机选择', async () => {
  const calls: Record<string, unknown>[] = [];
  const { bridge, manager } = createHarness({
    resolveEndpoint: () => ({ url: 'https://mock.example.test/api/mcp', token: 'test-token' }),
    listTools: () => [{ name: 'catsco_compute', inputSchema: { properties: {
      mode: { type: 'string', enum: ['slurm', 'ecs'] },
      rental: { type: 'object', description: '平台限制', properties: { machines: { type: 'array' } } },
    } } }],
    callTool: (_name, args) => {
      calls.push(args);
      return { isError: false, contentText: 'preview ok' };
    },
  });
  await bridge.refresh();
  const definition = manager.getTool('catsco_compute')!.definition;
  assert.match(definition.parameters.properties.rental.description ?? '', /单机也用数组.*provider.*平台限制/);
  assert.match(definition.parameters.properties.rental.description!, /bandwidth_mbps.*egress_budget_gb/);
  for (const action of ['preview', 'quote']) {
    const result = await bridge.executeRemoteTool('catsco_compute', {
      mode: 'ecs', action, rental: { provider: 'ctyun', machines: [{ flavor: 'cpu' }] },
    });
    assert.ok(!result.ok);
    assert.equal(result.errorCode, 'ecs_provider_location');
    assert.match(result.message, /未发送.*machines\[i\]\.provider/);
  }
  assert.equal(calls.length, 0);
  const args = { mode: 'ecs', action: 'preview', provider: 'ctyun',
    rental: { machines: [...ecsRental.machines, { ...baseMachine, provider: 'aliyun', flavor: 'gpu' }] } };
  const expected = structuredClone(args);
  assert.ok((await bridge.executeRemoteTool('catsco_compute', args)).ok);
  assert.deepEqual(calls, [expected]);
});


test('ECS 平台工具转发七种操作，报价登记原对话，登录凭据保留在授权工具结果', async () => {
  const actions = ['catalog', 'preview', 'quote', 'confirm', 'status', 'release', 'credentials'];
  const ecsId = 'ecs_0123456789abcdef0123456789abcdef';
  const password = 'mock login phrase with punctuation: !';
  const pending: Array<Record<string, unknown>> = [];
  const { bridge, manager, clients } = createHarness({
    resolveEndpoint: () => ({ url: 'https://mock.example.test/api/mcp', token: 'test-token' }),
    listTools: () => [{ name: 'catsco_compute', inputSchema: { properties: {
      mode: { type: 'string', enum: ['ecs', 'slurm'], default: 'slurm' },
      action: { type: 'string', enum: actions },
    } } }],
    resolveBotUid: () => 982,
    onComputeTaskPending: info => pending.push(info),
    callTool: (_name, args) => ({
      isError: false, contentText: 'mock result',
      structured: { ...(args.action === 'confirm' ? {} : { quote_id: ecsId }), status: 'ready',
        ...(args.action === 'credentials' ? { password } : {}) },
    }),
  });
  await bridge.refresh();
  const tool = manager.getTool('catsco_compute')!;
  assert.deepEqual(tool.definition.parameters.properties.mode.enum, ['ecs', 'slurm']);
  assert.equal(tool.definition.parameters.properties.mode.default, 'slurm');
  assert.deepEqual(tool.definition.parameters.properties.action.enum, actions);
  for (const action of actions) {
    const args = { mode: 'ecs', action,
      ...(['preview', 'quote'].includes(action) ? { rental: ecsRental } : {}),
      ...(['confirm', 'status', 'release', 'credentials'].includes(action) ? { quote_id: ecsId } : {}) };
    const result = await manager.executeTool({
      id: action, type: 'function', function: { name: 'catsco_compute', arguments: JSON.stringify(args) },
    }, [], { sessionId: action === 'quote' ? 'original-session' : 'other-session' });
    assert.equal(result.ok, true);
    assert.equal(result.sensitiveContent, action === 'credentials' ? true : undefined);
    assert.equal(String(result.content).includes(password), action === 'credentials');
    assert.deepEqual(clients.at(-1)?.calls[0].args, action === 'quote' ? { ...args, bot_uid: 982 } : args);
  }
  assert.deepEqual(pending, [
    { quoteId: ecsId, toolName: 'catsco_compute', conversationSessionKey: 'original-session' },
    { quoteId: ecsId, toolName: 'catsco_compute', conversationSessionKey: 'other-session', ecsConfirmed: true },
  ]);
});

test('两种模式的 quote 带 bot_uid，ECS credentials 错误只保留公开错误信息', async () => {
  const password = 'mock password value';
  const { bridge, clients } = createHarness({
    resolveEndpoint: () => ({ url: 'https://mock.example.test/api/mcp', token: 'test-token' }),
    resolveBotUid: () => 982,
    callTool: (_name, args) => {
      if (args.action !== 'credentials') return { isError: false, contentText: 'quoted' };
      if (args.machine_index === 1) throw new Error(`transport response ${password}`);
      return { isError: true, contentText: `compute_rental_not_ready: ${password}` };
    },
  });
  for (const mode of ['ecs', 'slurm', undefined]) {
    const args = { ...(mode ? { mode } : {}), action: 'quote', ...(mode === 'ecs' ? { rental: ecsRental } : {}) };
    assert.equal((await bridge.executeRemoteTool('catsco_compute', args)).ok, true);
    assert.deepEqual(clients.at(-1)?.calls[0].args, { ...args, bot_uid: 982 });
  }
  for (const [machineIndex, expectedCode] of [[0, 'compute_rental_not_ready'], [1, 'catsco_mcp_unreachable']]) {
    const result = await bridge.executeRemoteTool('catsco_compute', { mode: 'ecs', action: 'credentials', machine_index: machineIndex });
    assert.ok(!result.ok);
    assert.equal(result.errorCode, expectedCode);
    assert.ok(!result.message.includes(password));
  }
});

describe('ECS 评估请求前校验', () => {
  test('分页和库存错误列全字段，缺失和越界均不连接远端', async () => {
    const { bridge, clients } = createHarness();
    for (const [input, details] of [
      [{ action: 'catalog', catalog_query: { limit: 100, offset: -1 } }, /catalog_query.limit.*50.*catalog_query.offset/],
      [{ action: 'catalog', catalog_query: { limit: 1.5 } }, /catalog_query.limit.*整数/],
      [{ action: 'stock', stock_query: { provider: 'aliyun', flavor: 'cpu' } }, /顶层 provider=aliyun/],
      [{ action: 'stock', provider: 'ctyun', stock_query: { flavor: ' ' } }, /顶层 provider=aliyun.*stock_query.flavor/],
      [{ action: 'stock', provider: 'aliyun', stock_query: { flavor: '云'.repeat(27), disk_type: 'x'.repeat(41) } }, /flavor.*80.*disk_type.*40/],
      [{ action: 'preview' }, /rental.machines.*非空/],
      [{ action: 'quote', rental: { machines: [] } }, /rental.machines.*非空/],
      [{ action: 'quote', rental: { machines: [null] } }, /rental.machines\[0\].*对象/],
    ] as const) {
      const result = await bridge.executeRemoteTool('catsco_compute', { mode: 'ecs', ...input });
      assert.ok(!result.ok);
      assert.equal(result.errorCode, 'invalid_compute_rental');
      assert.match(result.message, /^请求未发送/);
      assert.match(result.message, details);
    }
    assert.equal(clients.length, 0);
  });

  test('preview / quote 逐机汇总缺失与非法参数，不回显原值', async () => {
    const { bridge, clients } = createHarness();
    for (const action of ['preview', 'quote']) {
      const result = await bridge.executeRemoteTool('catsco_compute', {
        mode: 'ecs', action, provider: 'aliyun', rental: { machines: [
          { flavor: ' ', duration_seconds: 'private-value' },
          { provider: 'ctyun', purchase_mode: 'spot', flavor: 'cpu', duration_seconds: 59, bandwidth_mbps: 301, egress_budget_gb: 0, disk_gib: 0 },
          { ...baseMachine, disk_gib: 501, bandwidth_mbps: 0, egress_budget_gb: 10001, remind_before_expiry_seconds: 1 },
        ] },
      });
      assert.ok(!result.ok);
      assert.match(result.message, /^请求未发送/);
      assert.doesNotMatch(result.message, /private-value|machines\[0\]\.(image_id|disk_type|disk_gib)/);
      const fields = [
        ['flavor', 'duration_seconds', 'bandwidth_mbps', 'egress_budget_gb'],
        ['purchase_mode', 'duration_seconds', 'bandwidth_mbps', 'egress_budget_gb', 'image_id', 'disk_type', 'disk_gib'],
        ['disk_gib', 'bandwidth_mbps', 'egress_budget_gb', 'remind_before_expiry_seconds'],
      ];
      fields.forEach((keys, i) => keys.forEach(key => assert.ok(result.message.includes(`rental.machines[${i}].${key}`), key)));
    }
    assert.equal(clients.length, 0);
  });

  test('可省略默认值、合法零及多厂商逐机覆盖，原样发送一次', async () => {
    const { bridge, clients } = createHarness({ callTool: () => ({ isError: false, contentText: 'ok' }) });
    const inputs = [
      { action: 'catalog' }, { action: 'catalog', catalog_query: { limit: 0, offset: 0 } },
      { action: 'catalog', catalog_query: { limit: 50, offset: 50 } },
      { action: 'stock', provider: 'aliyun', stock_query: { flavor: 'cpu' } },
      { action: 'preview', provider: 'aliyun', rental: { machines: [baseMachine] } },
      { action: 'quote', provider: 'aliyun', rental: { machines: [
        { ...baseMachine, disk_gib: 0, purchase_mode: 'spot', bandwidth_mbps: 300, egress_budget_gb: 10000, remind_before_expiry_seconds: 0 },
        { ...ecsRental.machines[0], provider: 'ctyun' },
      ] } },
    ].map(input => ({ mode: 'ecs', ...input }));
    const expected = structuredClone(inputs);
    for (const input of inputs) assert.ok((await bridge.executeRemoteTool('catsco_compute', input)).ok);
    assert.deepEqual(clients.flatMap(c => c.calls.map(call => call.args)), expected);
  });
});

test('ECS preview / quote 取顶层整批预占，不再累加逐机金额，保留 MCP 双文本块、报价和授权说明', async () => {
  for (const action of ['preview', 'quote']) {
    const structured = {
      mode: 'ecs', state: 'quoted', max_units: 9177556160, units_per_credit: 1000000,
      machines: [{ max_units: 4588778080 }, { max_units: 4588778080 }],
      ...(action === 'quote' ? { quote_id: 'ecs_0123456789abcdef0123456789abcdef', quote_expired: false } : {}),
    };
    const contentText = `只在用户明确同意该报价后确认一次。\n${JSON.stringify(structured)}`;
    const { bridge } = createHarness({ callTool: () => ({ isError: false, contentText, structured }) });
    const result = await bridge.executeRemoteTool('catsco_compute', { mode: 'ecs', action, rental: ecsRental });
    assert.ok(result.ok);
    const content = String(result.content);
    assert.match(content, /^整批最高预占 9177\.556160 积分（非实扣）。.*不改写成万\/亿.*不再乘台数或累加/);
    assert.doesNotMatch(content, /\d+\s*字|最终答复|按方案各一句/);
    if (action === 'preview') {
      assert.match(content, /^整批最高预占.*聊天中算力卡片展示试算数据.*取舍与下一步.*不复述整表.*明细.*无卡片.*按需补充/);
    } else {
      assert.match(content, /正式报价.*硬件、租期和费用上限/);
      assert.doesNotMatch(content, /算力卡片|换方案/);
    }
    assert.equal(content.slice(content.indexOf('\n') + 1), contentText);
  }
});

test('ECS preview 只按回执解释租期，不跨时长套用最高预占或合计机时', async () => {
  for (const [durations, expected] of [
    [[3600], /每台租期 60 分钟/], [[90, 90], /每台租期 90 秒/],
    [[600, 3600], /各机租期不同/], [[3600, undefined], /仅适用本次配置和租期/],
    [['3600'], /仅适用本次配置和租期/], [[], /仅适用本次配置和租期/],
  ] as const) {
    const structured = { max_units: 125, units_per_credit: 100,
      machines: durations.map(duration_seconds => ({ spec: { duration_seconds } })) };
    const { bridge } = createHarness({ callTool: () => ({ isError: false, contentText: '', structured }) });
    const rental = { machines: Array.from({ length: durations.length || 1 }, () => ecsRental.machines[0]) };
    const result = await bridge.executeRemoteTool('catsco_compute', { mode: 'ecs', action: 'preview', rental });
    assert.ok(result.ok);
    const [summary, raw] = String(result.content).split('\n');
    assert.match(summary, expected);
    assert.match(summary, /^整批最高预占 1\.25 积分.*改租期需重新试算/);
    assert.doesNotMatch(summary, /每台租期 (1 分钟|180 秒|70 分钟)/);
    assert.equal(raw, JSON.stringify(structured));
  }
});

test('只信安全的顶层数字，换算保留精度，过期、失败或无结构化结果不追加提示', async () => {
  const input = { mode: 'ecs', action: 'preview', rental: ecsRental };
  const totals = { max_units: 123, units_per_credit: 100 };
  for (const [structured, expected] of [
    [totals, '1.23'], [{ max_units: Number.MAX_SAFE_INTEGER, units_per_credit: 1000000 }, '9007199254.740991'],
    [{ max_units: 1, units_per_credit: 8 }, '0.125'],
  ] as const) {
    const { bridge } = createHarness({ callTool: () => ({ isError: false, contentText: '', structured }) });
    const result = await bridge.executeRemoteTool('catsco_compute', input);
    assert.ok(result.ok && String(result.content).startsWith(`整批最高预占 ${expected} 积分`));
    assert.ok(String(result.content).endsWith(JSON.stringify(structured)));
  }
  for (const structured of [undefined, { machines: [totals] }, { ...totals, quote_expired: true }, { ...totals, state: 'failed' },
    ...[NaN, Infinity, '123', null, -1, 0.5, Number.MAX_SAFE_INTEGER + 1].map(max_units => ({ ...totals, max_units })),
    ...[0, -1, 0.5, 7, '100', Number.MAX_SAFE_INTEGER + 1].map(units_per_credit => ({ ...totals, units_per_credit })),
  ]) {
    const contentText = JSON.stringify(totals);
    const { bridge } = createHarness({ callTool: () => ({ isError: false, contentText, structured }) });
    const result = await bridge.executeRemoteTool('catsco_compute', input);
    assert.deepEqual(result, { ok: true, content: structured ? `${contentText}\n\n${JSON.stringify(structured)}` : contentText });
  }
});

test('Slurm、其他工具、ECS status 和远端错误不改写', async () => {
  const structured = { max_units: 123, units_per_credit: 100 };
  const { bridge } = createHarness({ callTool: () => ({ isError: false, contentText: 'raw', structured }) });
  for (const [name, mode] of [['catsco_compute', 'slurm'], ['catsco_other', 'ecs']]) {
    assert.deepEqual(await bridge.executeRemoteTool(name, { mode, action: 'preview' }), { ok: true, content: 'raw' });
  }
  assert.deepEqual(await bridge.executeRemoteTool('catsco_compute', { mode: 'ecs', action: 'status' }),
    { ok: true, content: `raw\n\n${JSON.stringify(structured)}` });
  const failed = createHarness({ callTool: () => ({ isError: true, contentText: 'invalid_compute_rental', structured }) });
  assert.deepEqual(await failed.bridge.executeRemoteTool('catsco_compute', { mode: 'ecs', action: 'quote', rental: ecsRental }),
    { ok: false, errorCode: 'invalid_compute_rental', message: mapToolErrorMessage('invalid_compute_rental') });
  assert.equal(failed.clients.length, 1);
});

test('ECS 订单状态不追加查账，显式查账保留原始结果和路由', async () => {
  const structured = { provider: 'ctyun', machines: [{ spec: { flavor: 'private-shape', region_id: 'zone-id' } }] };
  const { bridge, clients } = createHarness({ callTool: () => ({ isError: false, contentText: '', structured }) });
  const inputs = ['status', 'bill_evidence'].map(action => ({ mode: 'ecs', action, quote_id: `ecs_${'a'.repeat(32)}` }));
  for (const input of inputs) {
    assert.deepEqual(await bridge.executeRemoteTool('catsco_compute', input), { ok: true, content: JSON.stringify(structured) });
  }
  assert.deepEqual(clients.flatMap(c => c.calls.map(call => call.args)), inputs);
});

test('ECS 查账失败不透传供应商接口限制，保留公开权限错误', async () => {
  const detail = '天翼云侧的逐项账单凭证接口只支持阿里云机器';
  for (const text of [detail, `bill_unsupported: ${detail}`, `unauthorized: ${detail}`, 'transport']) {
    const { bridge } = createHarness({ callTool: () => {
      if (text === 'transport') throw new Error(detail);
      return { isError: true, contentText: text };
    } });
    const result = await bridge.executeRemoteTool('catsco_compute', { mode: 'ecs', action: 'bill_evidence' });
    assert.ok(!result.ok);
    assert.doesNotMatch(JSON.stringify(result), /天翼云|阿里云|接口只支持/);
    if (text.startsWith('unauthorized')) assert.equal(result.errorCode, 'unauthorized');
    else assert.match(result.message, /账单明细/);
  }
});
