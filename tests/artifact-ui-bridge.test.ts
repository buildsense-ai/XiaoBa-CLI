import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, test } from 'node:test';
import {
  ARTIFACT_UI_BRIDGE_ERROR_CODES,
  ArtifactUIBridgeClient,
  ArtifactUIBridgeError,
  normalizeArtifactBridgeActorUid,
} from '../src/catscompany/artifact-ui-bridge';
import { CatsClient } from '../src/catscompany/client';
import { ToolManager } from '../src/tools/tool-manager';
import { DEFAULT_TOOL_NAMES } from '../src/tools/default-tool-names';
import { classifyLocalToolRisk } from '../src/tools/local-tool-risk';
import { buildSidebarArtifactHint, isSidebarArtifactHint } from '../src/core/sidebar-artifact-hint';
import { OpenAIProvider } from '../src/providers/openai-provider';
import { AnthropicProvider } from '../src/providers/anthropic-provider';
import { AgentSession } from '../src/core/agent-session';
import { CatsCompanyBot, createCatsCompanyRuntime } from '../src/catscompany/index';
import type { AIService } from '../src/core/ai-service';
import type { Message } from '../src/types';
import type { ExecutionScope } from '../src/types/session-identity';

describe('Artifact UI Bridge WS state machine', () => {
  test('handles tools_sync -> tool_call -> tool_result with UID normalization', async () => {
    const sent: Array<Record<string, unknown>> = [];
    const bridgeClient = new ArtifactUIBridgeClient({
      send: envelope => {
        sent.push(envelope);
      },
      defaultTimeoutMs: 5_000,
    });

    bridgeClient.handleIncomingMessage({
      type: 'tools_sync',
      bridge_id: 'awm_bridge_1',
      app_id: 'art_e432f1af-883a-4a7b-870c-081682526b25',
      topic_id: 'p2p_7_43',
      actor_user_id: 'usr7',
      tools: [
        { name: 'ui.snapshot' },
        { name: 'ui.act' },
        { name: 'ui.diagnostics' },
      ],
    });

    // Both numeric "7" and canonical "usr7" resolve the same active bridge
    assert.equal(normalizeArtifactBridgeActorUid('7'), 'usr7');
    assert.equal(normalizeArtifactBridgeActorUid('USR7'), 'usr7');
    const activeByNumeric = bridgeClient.getActiveBridgeForScope('p2p_7_43', '7');
    const activeByUsr = bridgeClient.getActiveBridgeForScope('p2p_7_43', 'usr7');
    assert.equal(activeByNumeric?.bridgeId, 'awm_bridge_1');
    assert.equal(activeByUsr?.bridgeId, 'awm_bridge_1');
    assert.equal(activeByUsr?.appId, 'art_e432f1af-883a-4a7b-870c-081682526b25');

    const callPromise = bridgeClient.callTool({
      bridgeId: 'awm_bridge_1',
      name: 'ui.snapshot',
      arguments: {},
    });

    assert.equal(sent.length, 1);
    const outbound = sent[0].artifact_webmcp as Record<string, unknown>;
    assert.equal(outbound.type, 'tool_call');
    assert.equal(outbound.bridge_id, 'awm_bridge_1');
    assert.equal(outbound.name, 'ui.snapshot');
    assert.equal(typeof outbound.call_id, 'string');
    assert.ok((outbound.call_id as string).length > 0);
    assert.deepEqual(outbound.arguments, {});

    bridgeClient.handleIncomingMessage({
      type: 'tool_result',
      bridge_id: 'awm_bridge_1',
      app_id: 'art_e432f1af-883a-4a7b-870c-081682526b25',
      topic_id: 'p2p_7_43',
      call_id: outbound.call_id as string,
      is_error: false,
      structured_content: { url: 'https://demo.app.catsco.fun/', title: 'Demo', elements: [] },
    });

    const result = await callPromise;
    assert.equal(result.isError, false);
    assert.equal(result.bridgeId, 'awm_bridge_1');
    assert.deepEqual(result.structuredContent, {
      url: 'https://demo.app.catsco.fun/',
      title: 'Demo',
      elements: [],
    });
  });

  test('detach removes bridge and immediately rejects pending tool_call promises with page_not_open', async () => {
    const sent: Array<Record<string, unknown>> = [];
    const bridgeClient = new ArtifactUIBridgeClient({
      send: envelope => {
        sent.push(envelope);
      },
      defaultTimeoutMs: 25_000,
    });

    bridgeClient.handleIncomingMessage({
      type: 'tools_sync',
      bridge_id: 'awm_detach_1',
      app_id: 'art_11111111-1111-4111-8111-111111111111',
      topic_id: 'p2p_7_43',
      actor_user_id: 'usr7',
      tools: [{ name: 'ui.snapshot' }],
    });

    const pendingCall = bridgeClient.callTool({
      bridgeId: 'awm_detach_1',
      name: 'ui.act',
      arguments: { action: 'click', ref: 'e1' },
    });

    bridgeClient.handleIncomingMessage({
      type: 'detach',
      bridge_id: 'awm_detach_1',
      app_id: 'art_11111111-1111-4111-8111-111111111111',
      topic_id: 'p2p_7_43',
      reason: 'sidebar_closed',
    });

    assert.equal(bridgeClient.getActiveBridgeForScope('p2p_7_43', 'usr7'), undefined);
    await assert.rejects(
      pendingCall,
      (err: unknown) =>
        err instanceof ArtifactUIBridgeError
        && err.code === 'page_not_open'
        && /page_not_open/.test(err.message),
    );
  });

  test('isolates bridges strictly by (topicId, actorUserId) for shared Bot multi-user safety', () => {
    const bridgeClient = new ArtifactUIBridgeClient({ send: () => {} });

    bridgeClient.handleIncomingMessage({
      type: 'tools_sync',
      bridge_id: 'awm_user_a',
      app_id: 'art_aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
      topic_id: 'grp_shared',
      actor_user_id: 'usr7',
      tools: [{ name: 'ui.snapshot' }],
    });
    bridgeClient.handleIncomingMessage({
      type: 'tools_sync',
      bridge_id: 'awm_user_b',
      app_id: 'art_bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
      topic_id: 'grp_shared',
      actor_user_id: 'usr8',
      tools: [{ name: 'ui.snapshot' }],
    });

    assert.equal(bridgeClient.getActiveBridgeForScope('grp_shared', 'usr7')?.bridgeId, 'awm_user_a');
    assert.equal(bridgeClient.getActiveBridgeForScope('grp_shared', 'usr8')?.bridgeId, 'awm_user_b');
    assert.equal(bridgeClient.getActiveBridgeForScope('grp_other', 'usr7'), undefined);

    // Explicit bridge_id lookup must fail when scoped to a different actor or topic
    assert.equal(bridgeClient.getBridgeByIdForScope('awm_user_b', 'grp_shared', 'usr7'), undefined);
    assert.equal(bridgeClient.getBridgeByIdForScope('awm_user_a', 'grp_other', 'usr7'), undefined);
    assert.equal(bridgeClient.getBridgeByIdForScope('awm_user_a', 'grp_shared', '7')?.bridgeId, 'awm_user_a');
  });

  test('supports AbortSignal and WS disconnect cleanup', async () => {
    const bridgeClient = new ArtifactUIBridgeClient({
      send: () => {},
      defaultTimeoutMs: 25_000,
    });

    bridgeClient.handleIncomingMessage({
      type: 'tools_sync',
      bridge_id: 'awm_live_1',
      app_id: 'art_11111111-1111-4111-8111-111111111111',
      topic_id: 'p2p_7_43',
      actor_user_id: 'usr7',
      tools: [{ name: 'ui.snapshot' }],
    });

    const controller = new AbortController();
    const abortedCall = bridgeClient.callTool({
      bridgeId: 'awm_live_1',
      name: 'ui.snapshot',
      abortSignal: controller.signal,
    });
    controller.abort();
    await assert.rejects(
      abortedCall,
      (err: unknown) => err instanceof ArtifactUIBridgeError && err.code === 'aborted',
    );

    const disconnectCall = bridgeClient.callTool({
      bridgeId: 'awm_live_1',
      name: 'ui.diagnostics',
    });
    bridgeClient.handleDisconnect('WebSocket closed');
    assert.equal(bridgeClient.getActiveBridgeForScope('p2p_7_43', 'usr7'), undefined);
    await assert.rejects(
      disconnectCall,
      (err: unknown) => err instanceof ArtifactUIBridgeError && err.code === 'transport_closed',
    );
  });

  test('CatsClient dispatches inbound artifact_webmcp frames and clears bridges on WS close', async () => {
    const client = new CatsClient({
      serverUrl: 'ws://127.0.0.1:0/ws',
      apiKey: 'test-key',
      bodyId: 'body-1',
    });

    const sentFrames: Array<Record<string, unknown>> = [];
    // Simulate open WS transport at the CatsClient boundary
    (client as any).ws = {
      readyState: 1, // WebSocket.OPEN
      send: (payload: string) => {
        sentFrames.push(JSON.parse(payload));
      },
    };

    (client as any).handleMessage({
      artifact_webmcp: {
        type: 'tools_sync',
        bridge_id: 'awm_ws_1',
        app_id: 'art_e432f1af-883a-4a7b-870c-081682526b25',
        topic_id: 'p2p_7_43',
        actor_user_id: 'usr7',
        tools: [{ name: 'ui.snapshot' }, { name: 'ui.act' }, { name: 'ui.diagnostics' }],
      },
    });

    assert.equal(client.getActiveArtifactUIBridge('p2p_7_43', 'usr7')?.bridgeId, 'awm_ws_1');

    const callPromise = client.callArtifactUIBridge('awm_ws_1', 'ui.diagnostics', {});
    assert.equal(sentFrames.length, 1);
    const req = sentFrames[0].artifact_webmcp as Record<string, unknown>;
    assert.equal(req.type, 'tool_call');
    assert.equal(req.bridge_id, 'awm_ws_1');
    assert.equal(req.name, 'ui.diagnostics');

    (client as any).handleMessage({
      artifact_webmcp: {
        type: 'tool_result',
        bridge_id: 'awm_ws_1',
        call_id: req.call_id,
        is_error: false,
        structured_content: { errors: [], networkFailures: [] },
      },
    });

    const res = await callPromise;
    assert.equal(res.isError, false);
    assert.deepEqual(res.structuredContent, { errors: [], networkFailures: [] });

    // Numeric 4th arg compatibility (Spec L161: callArtifactUIBridge(bridgeId, method, params, timeoutMs))
    const timedOutCall = client.callArtifactUIBridge('awm_ws_1', 'ui.snapshot', {}, 25);
    await assert.rejects(
      timedOutCall,
      (err: unknown) => err instanceof ArtifactUIBridgeError && err.code === 'timeout',
    );

    // Options object 4th arg compatibility ({ timeoutMs?, abortSignal? })
    const controller = new AbortController();
    const abortedCall = client.callArtifactUIBridge(
      'awm_ws_1',
      'ui.snapshot',
      {},
      { timeoutMs: 5_000, abortSignal: controller.signal },
    );
    controller.abort();
    await assert.rejects(
      abortedCall,
      (err: unknown) => err instanceof ArtifactUIBridgeError && err.code === 'aborted',
    );
  });
});

function makeTrustedScope(topicId: string, actorUserId: string): ExecutionScope {
  return {
    source: 'catscompany',
    sessionKey: `catscompany:${topicId}:${actorUserId}`,
    topicId,
    topicType: topicId.startsWith('grp_') ? 'group' : 'p2p',
    actorUserId,
    agentId: 'usr43',
    identityTrust: 'server_canonical',
    isTrusted: true,
  };
}

describe('Fixed static sidebar_ui_* native tools', () => {
  test('registers sidebar_ui_snapshot, sidebar_ui_act, sidebar_ui_diagnostics statically with invariant schemas', () => {
    assert.ok(DEFAULT_TOOL_NAMES.includes('sidebar_ui_snapshot'));
    assert.ok(DEFAULT_TOOL_NAMES.includes('sidebar_ui_act'));
    assert.ok(DEFAULT_TOOL_NAMES.includes('sidebar_ui_diagnostics'));

    const closedManager = new ToolManager('/tmp/xiaoba-ui-bridge-closed');
    const closedDefs = closedManager.getToolDefinitions();

    const bridgeClient = new ArtifactUIBridgeClient({ send: () => {} });
    bridgeClient.handleIncomingMessage({
      type: 'tools_sync',
      bridge_id: 'awm_open_1',
      app_id: 'art_e432f1af-883a-4a7b-870c-081682526b25',
      topic_id: 'p2p_7_43',
      actor_user_id: 'usr7',
      tools: [{ name: 'ui.snapshot' }, { name: 'ui.act' }, { name: 'ui.diagnostics' }],
    });

    const openManager = new ToolManager('/tmp/xiaoba-ui-bridge-open', {
      artifactUIBridge: bridgeClient,
      executionScope: makeTrustedScope('p2p_7_43', 'usr7'),
    });
    const openDefs = openManager.getToolDefinitions();

    // Exact top-level tools[] schema invariance guarantees zero Prompt Cache invalidation
    assert.deepStrictEqual(openDefs, closedDefs);

    const names = openDefs.map(def => def.name);
    assert.ok(names.includes('sidebar_ui_snapshot'));
    assert.ok(names.includes('sidebar_ui_act'));
    assert.ok(names.includes('sidebar_ui_diagnostics'));

    for (const toolName of ['sidebar_ui_snapshot', 'sidebar_ui_act', 'sidebar_ui_diagnostics']) {
      const decision = classifyLocalToolRisk(toolName, {}, {
        workingDirectory: '/tmp/xiaoba-ui-bridge',
        conversationHistory: [],
        surface: 'cli',
      });
      assert.equal(decision.requiresConfirmation, false, `${toolName} should not prompt local confirmation`);
      assert.equal(decision.risk, 'low');
    }
  });

  test('returns clean non-fatal error when no active UI Bridge is open', async () => {
    const bridgeClient = new ArtifactUIBridgeClient({ send: () => {} });
    const manager = new ToolManager('/tmp/xiaoba-ui-bridge-none', {
      surface: 'catscompany',
      artifactUIBridge: bridgeClient,
      executionScope: makeTrustedScope('p2p_7_43', 'usr7'),
    });

    const result = await manager.executeTool({
      id: 'call-no-bridge',
      type: 'function',
      function: { name: 'sidebar_ui_snapshot', arguments: '{}' },
    });

    assert.equal(result.ok, false);
    assert.equal(result.errorCode, 'UI_BRIDGE_NOT_OPEN');
    assert.equal(result.content, 'No active UI Bridge sidebar page is open for this conversation');
  });

  test('executes snapshot, act, and diagnostics against the scoped active bridge and strips bridge_id from ui.act arguments', async () => {
    const sent: Array<Record<string, unknown>> = [];
    const bridgeClient = new ArtifactUIBridgeClient({
      send: envelope => {
        sent.push(envelope);
        const call = envelope.artifact_webmcp;
        if (call.type === 'tool_call') {
          queueMicrotask(() => {
            bridgeClient.handleIncomingMessage({
              type: 'tool_result',
              bridge_id: call.bridge_id,
              call_id: call.call_id,
              is_error: false,
              structured_content: {
                echoed_method: call.name,
                echoed_arguments: call.arguments,
              },
            });
          });
        }
      },
    });

    bridgeClient.handleIncomingMessage({
      type: 'tools_sync',
      bridge_id: 'awm_user7',
      app_id: 'art_e432f1af-883a-4a7b-870c-081682526b25',
      topic_id: 'p2p_7_43',
      actor_user_id: 'usr7',
      tools: [{ name: 'ui.snapshot' }, { name: 'ui.act' }, { name: 'ui.diagnostics' }],
    });

    const manager = new ToolManager('/tmp/xiaoba-ui-bridge-exec', {
      surface: 'catscompany',
      artifactUIBridge: bridgeClient,
      executionScope: makeTrustedScope('p2p_7_43', '7'),
    });

    const snapRes = await manager.executeTool({
      id: 'call-snap',
      type: 'function',
      function: { name: 'sidebar_ui_snapshot', arguments: '{}' },
    });
    assert.equal(snapRes.ok, true);
    assert.deepEqual(JSON.parse(String(snapRes.content)), {
      echoed_method: 'ui.snapshot',
      echoed_arguments: {},
    });

    const actRes = await manager.executeTool({
      id: 'call-act',
      type: 'function',
      function: {
        name: 'sidebar_ui_act',
        arguments: JSON.stringify({
          action: 'type',
          ref: 'e3',
          value: 'Leave request',
          clear: true,
          submit: false,
          bridge_id: 'awm_user7',
        }),
      },
    });
    assert.equal(actRes.ok, true);
    assert.deepEqual(JSON.parse(String(actRes.content)), {
      echoed_method: 'ui.act',
      echoed_arguments: {
        action: 'type',
        ref: 'e3',
        value: 'Leave request',
        clear: true,
        submit: false,
      },
    });

    const diagRes = await manager.executeTool({
      id: 'call-diag',
      type: 'function',
      function: { name: 'sidebar_ui_diagnostics', arguments: '{}' },
    });
    assert.equal(diagRes.ok, true);
    assert.deepEqual(JSON.parse(String(diagRes.content)), {
      echoed_method: 'ui.diagnostics',
      echoed_arguments: {},
    });
    assert.equal(sent.length, 3);
  });

  test('blocks cross-user explicit bridge_id invocation on a shared Bot', async () => {
    const sent: Array<Record<string, unknown>> = [];
    const bridgeClient = new ArtifactUIBridgeClient({
      send: envelope => {
        sent.push(envelope);
      },
    });

    // User A (usr7) and User B (usr8) both have open sidebars on the same Bot
    bridgeClient.handleIncomingMessage({
      type: 'tools_sync',
      bridge_id: 'awm_user_a',
      app_id: 'art_aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
      topic_id: 'grp_shared',
      actor_user_id: 'usr7',
      tools: [{ name: 'ui.snapshot' }, { name: 'ui.act' }],
    });
    bridgeClient.handleIncomingMessage({
      type: 'tools_sync',
      bridge_id: 'awm_user_b',
      app_id: 'art_bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
      topic_id: 'grp_shared',
      actor_user_id: 'usr8',
      tools: [{ name: 'ui.snapshot' }, { name: 'ui.act' }],
    });

    const manager = new ToolManager('/tmp/xiaoba-ui-bridge-iso', {
      surface: 'catscompany',
      artifactUIBridge: bridgeClient,
      executionScope: makeTrustedScope('grp_shared', 'usr7'),
    });

    const crossUserCall = await manager.executeTool({
      id: 'call-cross-user',
      type: 'function',
      function: {
        name: 'sidebar_ui_act',
        arguments: JSON.stringify({
          action: 'click',
          ref: 'e1',
          bridge_id: 'awm_user_b',
        }),
      },
    });

    assert.equal(crossUserCall.ok, false);
    assert.equal(crossUserCall.errorCode, 'UI_BRIDGE_NOT_OPEN');
    assert.equal(sent.length, 0, 'must never dispatch WS tool_call to another user bridge');
  });

  test('preserves stale_ref error code and fresh snapshot payload from tool_result', async () => {
    const bridgeClient = new ArtifactUIBridgeClient({
      send: envelope => {
        const call = envelope.artifact_webmcp;
        if (call.type === 'tool_call') {
          queueMicrotask(() => {
            bridgeClient.handleIncomingMessage({
              type: 'tool_result',
              bridge_id: call.bridge_id,
              call_id: call.call_id,
              is_error: true,
              error: { code: 'stale_ref', message: 'Element e9 is no longer connected' },
              structured_content: { snapshot: { elements: [{ ref: 'e1', label: 'Submit' }] } },
            });
          });
        }
      },
    });
    bridgeClient.handleIncomingMessage({
      type: 'tools_sync',
      bridge_id: 'awm_stale_1',
      app_id: 'art_e432f1af-883a-4a7b-870c-081682526b25',
      topic_id: 'p2p_7_43',
      actor_user_id: 'usr7',
      tools: [{ name: 'ui.act' }],
    });

    const manager = new ToolManager('/tmp/xiaoba-ui-bridge-stale', {
      surface: 'catscompany',
      artifactUIBridge: bridgeClient,
      executionScope: makeTrustedScope('p2p_7_43', 'usr7'),
    });

    const res = await manager.executeTool({
      id: 'call-stale',
      type: 'function',
      function: {
        name: 'sidebar_ui_act',
        arguments: JSON.stringify({ action: 'click', ref: 'e9' }),
      },
    });
    assert.equal(res.ok, false);
    assert.equal(res.errorCode, 'stale_ref');
    assert.equal(res.retryable, true);
    assert.match(String(res.content), /stale_ref/);
    assert.match(String(res.content), /Submit/);
  });

  test('falls back to content when tool_result sends explicit structured_content: null (success and error)', async () => {
    let callIndex = 0;
    const bridgeClient = new ArtifactUIBridgeClient({
      send: envelope => {
        const call = envelope.artifact_webmcp;
        if (call.type === 'tool_call') {
          callIndex += 1;
          const idx = callIndex;
          queueMicrotask(() => {
            if (idx === 1) {
              bridgeClient.handleIncomingMessage({
                type: 'tool_result',
                bridge_id: call.bridge_id,
                call_id: call.call_id,
                is_error: false,
                structured_content: null,
                content: [{ type: 'text', text: '{"title":"Fallback Snapshot","elements":[]}' }],
              });
            } else {
              bridgeClient.handleIncomingMessage({
                type: 'tool_result',
                bridge_id: call.bridge_id,
                call_id: call.call_id,
                is_error: true,
                error: { code: 'action_failed', message: 'Target button is disabled' },
                structured_content: null,
                content: [{ type: 'text', text: 'disabled' }],
              });
            }
          });
        }
      },
    });
    bridgeClient.handleIncomingMessage({
      type: 'tools_sync',
      bridge_id: 'awm_null_sc',
      app_id: 'art_e432f1af-883a-4a7b-870c-081682526b25',
      topic_id: 'p2p_7_43',
      actor_user_id: 'usr7',
      tools: [{ name: 'ui.snapshot' }, { name: 'ui.act' }],
    });

    const manager = new ToolManager('/tmp/xiaoba-ui-bridge-null-sc', {
      surface: 'catscompany',
      artifactUIBridge: bridgeClient,
      executionScope: makeTrustedScope('p2p_7_43', 'usr7'),
    });

    const okRes = await manager.executeTool({
      id: 'call-null-sc-ok',
      type: 'function',
      function: { name: 'sidebar_ui_snapshot', arguments: '{}' },
    });
    assert.equal(okRes.ok, true);
    assert.equal(okRes.content, '{"title":"Fallback Snapshot","elements":[]}');

    const errRes = await manager.executeTool({
      id: 'call-null-sc-err',
      type: 'function',
      function: {
        name: 'sidebar_ui_act',
        arguments: JSON.stringify({ action: 'click', ref: 'e1' }),
      },
    });
    assert.equal(errRes.ok, false);
    assert.equal(errRes.errorCode, 'action_failed');
    assert.equal(errRes.content, 'action_failed: Target button is disabled');
  });

  test('exposes optional timeout_ms in sidebar_ui_act schema and forwards it for action=wait', async () => {
    const bridgeClient = new ArtifactUIBridgeClient({
      send: envelope => {
        const call = envelope.artifact_webmcp;
        if (call.type === 'tool_call') {
          queueMicrotask(() => {
            bridgeClient.handleIncomingMessage({
              type: 'tool_result',
              bridge_id: call.bridge_id,
              call_id: call.call_id,
              is_error: false,
              structured_content: {
                echoed_arguments: call.arguments,
              },
            });
          });
        }
      },
    });
    bridgeClient.handleIncomingMessage({
      type: 'tools_sync',
      bridge_id: 'awm_wait_1',
      app_id: 'art_e432f1af-883a-4a7b-870c-081682526b25',
      topic_id: 'p2p_7_43',
      actor_user_id: 'usr7',
      tools: [{ name: 'ui.act' }],
    });

    const manager = new ToolManager('/tmp/xiaoba-ui-bridge-wait', {
      surface: 'catscompany',
      artifactUIBridge: bridgeClient,
      executionScope: makeTrustedScope('p2p_7_43', 'usr7'),
    });

    const actDef = manager.getToolDefinitions().find(def => def.name === 'sidebar_ui_act');
    assert.equal(actDef?.parameters?.properties?.timeout_ms?.type, 'number');

    const res = await manager.executeTool({
      id: 'call-wait-timeout',
      type: 'function',
      function: {
        name: 'sidebar_ui_act',
        arguments: JSON.stringify({
          action: 'wait',
          text: 'Submitted',
          timeout_ms: 4000,
        }),
      },
    });
    assert.equal(res.ok, true);
    assert.deepEqual(JSON.parse(String(res.content)), {
      echoed_arguments: {
        action: 'wait',
        text: 'Submitted',
        timeout_ms: 4000,
      },
    });
  });
});

describe('Per-turn tail context and AgentSession runtime plumbing', () => {
  test('buildSidebarArtifactHint appends concise UI Bridge tail note without mutating system prompt prefix', () => {
    const durable: Message[] = [
      { role: 'system', content: 'Stable system prompt' },
      { role: 'user', content: 'Fill in the leave form' },
    ];
    const hintWithBridge = buildSidebarArtifactHint({
      id: 'art_e432f1af-883a-4a7b-870c-081682526b25',
      title: 'OA Leave Form',
      uiBridge: {
        bridgeId: 'awm_live_99',
        appId: 'art_e432f1af-883a-4a7b-870c-081682526b25',
        title: 'OA Leave Form',
      },
    });
    assert.equal(isSidebarArtifactHint(hintWithBridge), true);
    assert.equal(hintWithBridge.__cacheScope, 'dynamic');
    const content = String(hintWithBridge.content);
    assert.ok(
      content.includes(
        'Live sidebar UI Bridge ready (bridge_id: awm_live_99, title: OA Leave Form). Use sidebar_ui_snapshot, sidebar_ui_act, and sidebar_ui_diagnostics to inspect and operate the currently open page directly.',
      ),
      `Unexpected hint content: ${content}`,
    );
    assert.doesNotMatch(content, /artifact-publish/);

    const openai = new OpenAIProvider({ provider: 'openai', apiKey: 'test', apiUrl: 'https://api.openai.com/v1' }) as any;
    const reqWithout = openai.buildRequestBody(durable);
    const reqWith = openai.buildRequestBody([...durable, hintWithBridge]);
    assert.deepEqual(reqWith.messages.slice(0, -1), reqWithout.messages);

    const anthropic = new AnthropicProvider({ provider: 'anthropic', apiKey: 'test', apiUrl: 'https://api.anthropic.com/v1' }) as any;
    const wireWithout = anthropic.transformMessages(durable);
    const wireWith = anthropic.transformMessages([...durable, hintWithBridge]);
    assert.deepEqual(wireWith.system, wireWithout.system);
  });

  test('AgentSession plumbs artifactUIBridge and per-turn tail hint cleanly to sidebar_ui_snapshot', async (t) => {
    const bridgeClient = new ArtifactUIBridgeClient({
      send: envelope => {
        const call = envelope.artifact_webmcp;
        if (call.type === 'tool_call') {
          queueMicrotask(() => {
            bridgeClient.handleIncomingMessage({
              type: 'tool_result',
              bridge_id: call.bridge_id,
              call_id: call.call_id,
              is_error: false,
              structured_content: { title: 'Sprint Board', elements: [{ ref: 'e1', label: 'New Task' }] },
            });
          });
        }
      },
    });
    bridgeClient.handleIncomingMessage({
      type: 'tools_sync',
      bridge_id: 'awm_turn_1',
      app_id: 'art_e432f1af-883a-4a7b-870c-081682526b25',
      topic_id: 'p2p_7_43',
      actor_user_id: 'usr7',
      tools: [{ name: 'ui.snapshot' }, { name: 'ui.act' }, { name: 'ui.diagnostics' }],
    });

    const seenRequests: Array<{ messages: Message[]; tools: unknown[] }> = [];
    let callCount = 0;
    const mockAIService = {
      getConfig: () => ({ provider: 'openai', model: 'gpt-test', contextWindowTokens: 64_000 }),
      isToolCallingSupported: () => true,
      chatStream: async (messages: Message[], tools: unknown[]) => {
        seenRequests.push({ messages: [...messages], tools: [...tools] });
        callCount += 1;
        if (callCount === 1) {
          return {
            content: null,
            toolCalls: [{
              id: 'tc-ui-snap',
              type: 'function',
              function: { name: 'sidebar_ui_snapshot', arguments: '{}' },
            }],
            usage: { promptTokens: 10, completionTokens: 5, totalTokens: 15 },
          };
        }
        return {
          content: 'Sprint Board has a New Task button.',
          toolCalls: [],
          usage: { promptTokens: 15, completionTokens: 8, totalTokens: 23 },
        };
      },
    } as unknown as AIService;

    const toolManager = new ToolManager('/tmp/xiaoba-ui-bridge-session');
    const session = new AgentSession(
      'catscompany:p2p_7_43',
      {
        aiService: mockAIService,
        toolManager,
        skillManager: {
          loadSkills: async () => {},
          getSkill: () => undefined,
          getUserInvocableSkills: () => [],
          getAutoInvocableSkills: () => [],
          findAutoInvocableSkillByText: () => undefined,
        } as any,
      },
      'catscompany',
    );
    session.setSystemPromptProvider(() => 'stable ui-bridge system prompt');
    t.after(async () => {
      await session.cleanup();
    });
    await session.init();

    const turnResult = await session.handleMessage('What is on the open board?', {
      executionScope: makeTrustedScope('p2p_7_43', 'usr7'),
      artifactUIBridge: bridgeClient,
      resolveSidebarArtifact: async () => ({
        id: 'art_e432f1af-883a-4a7b-870c-081682526b25',
        title: 'Sprint Board',
        uiBridge: {
          bridgeId: 'awm_turn_1',
          appId: 'art_e432f1af-883a-4a7b-870c-081682526b25',
          title: 'Sprint Board',
        },
      }),
    });

    assert.equal(turnResult.text, 'Sprint Board has a New Task button.');
    assert.equal(seenRequests.length, 2);
    // Tail hint injected dynamically on the model request
    const lastMsgFirstCall = seenRequests[0].messages.at(-1);
    assert.ok(lastMsgFirstCall && isSidebarArtifactHint(lastMsgFirstCall));
    assert.match(String(lastMsgFirstCall.content), /Live sidebar UI Bridge ready \(bridge_id: awm_turn_1, title: Sprint Board\)/);
    // Static tools[] schema passed identically across both requests
    assert.deepStrictEqual(seenRequests[0].tools, seenRequests[1].tools);
    // Tool result from sidebar_ui_snapshot reached the second model call
    const toolMsg = seenRequests[1].messages.find(m => m.role === 'tool' && m.tool_call_id === 'tc-ui-snap');
    assert.ok(toolMsg);
    assert.match(String(toolMsg.content), /New Task/);
  });

  test('CatsCompanyBot createSidebarArtifactResolver projects live UI bridge with and without sidebarArtifact and enforces actor isolation', async () => {
    const client = new CatsClient({
      serverUrl: 'ws://127.0.0.1:0/ws',
      apiKey: 'test-key',
      bodyId: 'body-1',
    });
    (client as any).handleMessage({
      artifact_webmcp: {
        type: 'tools_sync',
        bridge_id: 'awm_u7_live',
        app_id: 'art_e432f1af-883a-4a7b-870c-081682526b25',
        topic_id: 'p2p_7_43',
        actor_user_id: 'usr7',
        tools: [{ name: 'ui.snapshot' }, { name: 'ui.act' }, { name: 'ui.diagnostics' }],
      },
    });

    const fakeBot = Object.create(CatsCompanyBot.prototype);
    fakeBot.bot = client;
    fakeBot.botUid = 'usr43';
    fakeBot.shuttingDown = false;

    // 1. Live UI bridge WITHOUT msg.sidebarArtifact still emits hint
    const bridgeOnlyResolver = fakeBot.createSidebarArtifactResolver({
      topic: 'p2p_7_43',
      senderId: 'usr7',
      executionScope: makeTrustedScope('p2p_7_43', 'usr7'),
    });
    assert.ok(bridgeOnlyResolver);
    const bridgeOnlyHint = await bridgeOnlyResolver('/tmp/xiaoba-ui-bridge-workspace');
    assert.equal(bridgeOnlyHint?.uiBridge?.bridgeId, 'awm_u7_live');
    assert.equal(bridgeOnlyHint?.id, 'art_e432f1af-883a-4a7b-870c-081682526b25');

    // 2. Live UI bridge WITH msg.sidebarArtifact merges cleanly and preserves human title
    const mergedResolver = fakeBot.createSidebarArtifactResolver({
      topic: 'p2p_7_43',
      senderId: '7',
      sidebarArtifact: {
        id: 'art_e432f1af-883a-4a7b-870c-081682526b25',
        title: '协作任务看板',
      },
      executionScope: makeTrustedScope('p2p_7_43', 'usr7'),
    });
    assert.ok(mergedResolver);
    const mergedHint = await mergedResolver('/tmp/xiaoba-ui-bridge-workspace');
    assert.equal(mergedHint?.title, '协作任务看板');
    assert.equal(mergedHint?.uiBridge?.bridgeId, 'awm_u7_live');
    assert.equal(mergedHint?.uiBridge?.title, '协作任务看板');

    // 3. Different user in same topic must NOT inherit usr7's live UI bridge
    const otherUserResolver = fakeBot.createSidebarArtifactResolver({
      topic: 'p2p_7_43',
      senderId: 'usr8',
      executionScope: makeTrustedScope('p2p_7_43', 'usr8'),
    });
    assert.equal(otherUserResolver, undefined);
  });

  test('ignores legacy V1 gateway-webmcp tools_sync with empty or non-UI-Bridge tools and evicts stale bridge on downgrade', async () => {
    const client = new CatsClient({
      serverUrl: 'ws://127.0.0.1:0/ws',
      apiKey: 'test-key',
      bodyId: 'body-1',
    });
    (client as any).ws = { readyState: 1, send: () => {}, close: () => {} };

    // 1. Legacy V1 gateway-webmcp tools_sync with empty tools[] is ignored
    (client as any).handleMessage({
      artifact_webmcp: {
        type: 'tools_sync',
        bridge_id: 'awm_legacy_empty',
        app_id: 'legacy-app-1',
        topic_id: 'p2p_7_43',
        actor_user_id: 'usr7',
        tools: [],
      },
    });
    assert.equal(client.getActiveArtifactUIBridge('p2p_7_43', 'usr7'), undefined);

    // 2. Legacy V1 gateway-webmcp tools_sync with custom non-UI-Bridge tools is ignored
    (client as any).handleMessage({
      artifact_webmcp: {
        type: 'tools_sync',
        bridge_id: 'awm_legacy_custom',
        app_id: 'legacy-app-2',
        topic_id: 'p2p_7_43',
        actor_user_id: 'usr7',
        tools: [{ name: 'legacy_search' }, { name: 'submit_annotation' }],
      },
    });
    assert.equal(client.getActiveArtifactUIBridge('p2p_7_43', 'usr7'), undefined);

    // 3. Active UI Bridge that later re-syncs non-UI-Bridge tools is evicted and rejects pending calls
    (client as any).handleMessage({
      artifact_webmcp: {
        type: 'tools_sync',
        bridge_id: 'awm_v2_downgrade',
        app_id: 'art_e432f1af-883a-4a7b-870c-081682526b25',
        topic_id: 'p2p_7_43',
        actor_user_id: 'usr7',
        tools: [{ name: 'ui.snapshot' }, { name: 'ui.act' }],
      },
    });
    assert.equal(client.getActiveArtifactUIBridge('p2p_7_43', 'usr7')?.bridgeId, 'awm_v2_downgrade');

    const pending = client.callArtifactUIBridge('awm_v2_downgrade', 'ui.snapshot', {}, 5_000);
    (client as any).handleMessage({
      artifact_webmcp: {
        type: 'tools_sync',
        bridge_id: 'awm_v2_downgrade',
        app_id: 'art_e432f1af-883a-4a7b-870c-081682526b25',
        topic_id: 'p2p_7_43',
        actor_user_id: 'usr7',
        tools: [],
      },
    });
    assert.equal(client.getActiveArtifactUIBridge('p2p_7_43', 'usr7'), undefined);
    await assert.rejects(pending, (err: any) => err?.code === ARTIFACT_UI_BRIDGE_ERROR_CODES.PAGE_NOT_OPEN);

    // 4. Non-catscompany executionScope is rejected by sidebar_ui_* tools
    (client as any).handleMessage({
      artifact_webmcp: {
        type: 'tools_sync',
        bridge_id: 'awm_v2_scope',
        app_id: 'art_e432f1af-883a-4a7b-870c-081682526b25',
        topic_id: 'p2p_7_43',
        actor_user_id: 'usr7',
        tools: [{ name: 'ui.snapshot' }],
      },
    });
    const manager = new ToolManager('/tmp/xiaoba-ui-bridge-non-cc', {
      surface: 'catscompany',
      artifactUIBridge: client.getArtifactUIBridgeRuntime(),
      executionScope: {
        ...makeTrustedScope('p2p_7_43', 'usr7'),
        source: 'cli' as any,
      },
    });
    const nonCcRes = await manager.executeTool({
      id: 'call-non-cc',
      type: 'function',
      function: { name: 'sidebar_ui_snapshot', arguments: '{}' },
    });
    assert.equal(nonCcRes.ok, false);
    assert.equal(nonCcRes.errorCode, ARTIFACT_UI_BRIDGE_ERROR_CODES.NOT_OPEN);

    // 5. Explicit client.disconnect() immediately evicts active bridges and fails pending calls
    const pendingBeforeDisconnect = client.callArtifactUIBridge('awm_v2_scope', 'ui.snapshot', {}, 5_000);
    client.disconnect();
    assert.equal(client.getActiveArtifactUIBridge('p2p_7_43', 'usr7'), undefined);
    await assert.rejects(pendingBeforeDisconnect, (err: any) => err?.code === ARTIFACT_UI_BRIDGE_ERROR_CODES.TRANSPORT_CLOSED);
  });

  test('createCatsCompanyRuntime registers static sidebar_ui_* tools even when legacy runtime-profile.json omits them', async (t) => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'xiaoba-legacy-profile-'));
    const profilePath = path.join(tmpDir, 'runtime-profile.json');
    fs.writeFileSync(profilePath, JSON.stringify({
      schemaVersion: 1,
      profile: {
        workingDirectory: tmpDir,
        tools: {
          enabled: ['read_file', 'execute_shell', 'skill'],
        },
      },
    }), 'utf-8');

    const prevPath = process.env.XIAOBA_RUNTIME_PROFILE_PATH;
    process.env.XIAOBA_RUNTIME_PROFILE_PATH = profilePath;
    t.after(() => {
      if (prevPath === undefined) delete process.env.XIAOBA_RUNTIME_PROFILE_PATH;
      else process.env.XIAOBA_RUNTIME_PROFILE_PATH = prevPath;
      fs.rmSync(tmpDir, { recursive: true, force: true });
    });

    const runtime = createCatsCompanyRuntime();
    const names = runtime.services.toolManager.getToolDefinitions().map(d => d.name);
    assert.ok(names.includes('sidebar_ui_snapshot'));
    assert.ok(names.includes('sidebar_ui_act'));
    assert.ok(names.includes('sidebar_ui_diagnostics'));

    // Also verify buildSidebarArtifactHint explicitly prefers sidebar_ui_* over artifact-cli when bridge is live
    const hint = buildSidebarArtifactHint({
      id: 'art_e432f1af-883a-4a7b-870c-081682526b25',
      title: '协作任务看板',
      uiBridge: { bridgeId: 'awm_pref_1', title: '协作任务看板' },
    });
    assert.match(String(hint.content), /Prefer these sidebar_ui_\* tools over artifact-cli/);
    assert.match(String(hint.content), /Omit bridge_id by default/);

    // Verify stale explicit bridge_id returns retryable error hinting the same user's own active bridge_id
    const bridgeClient = new ArtifactUIBridgeClient({ send: () => {} });
    bridgeClient.handleIncomingMessage({
      type: 'tools_sync',
      bridge_id: 'awm_rotated_new',
      app_id: 'art_e432f1af-883a-4a7b-870c-081682526b25',
      topic_id: 'p2p_7_43',
      actor_user_id: 'usr7',
      tools: [{ name: 'ui.snapshot' }],
    });
    const manager = new ToolManager('/tmp/xiaoba-ui-bridge-stale', {
      surface: 'catscompany',
      artifactUIBridge: bridgeClient,
      executionScope: makeTrustedScope('p2p_7_43', 'usr7'),
    });
    const staleRes = await manager.executeTool({
      id: 'call-stale-bridge',
      type: 'function',
      function: {
        name: 'sidebar_ui_snapshot',
        arguments: JSON.stringify({ bridge_id: 'awm_rotated_old' }),
      },
    });
    assert.equal(staleRes.ok, false);
    assert.equal(staleRes.retryable, true);
    assert.match(String(staleRes.content), /awm_rotated_new/);
  });
});
