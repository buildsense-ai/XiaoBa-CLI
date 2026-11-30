import { afterEach, beforeEach, describe, test } from 'node:test';
import * as assert from 'node:assert';
import { createServer, type Server as HttpServer } from 'node:http';
import { createServer as createNetServer, type Server as NetServer, type Socket } from 'node:net';
import type { AddressInfo } from 'node:net';
import { WebSocketServer } from 'ws';
import { CatsClient, type CatsDeviceRpcMessage } from '../src/catscompany/client';
import { MessageSender } from '../src/catscompany/message-sender';
import { parseTaskControlCommand } from '../src/catscompany/task-controls';

describe('CatsCompany client body identity', () => {
  const servers: WebSocketServer[] = [];
  const httpServers: HttpServer[] = [];
  const netServers: NetServer[] = [];
  const netSockets: Socket[] = [];
  const identityEnvKeys = [
    'CATSCO_BODY_ID',
    'CATSCOMPANY_BODY_ID',
    'CATSCO_DEVICE_ID',
    'CATSCOMPANY_DEVICE_ID',
    'CATSCO_INSTALLATION_ID',
    'CATSCOMPANY_INSTALLATION_ID',
    'CATSCO_RUNTIME_CREDENTIAL',
    'CATSCOMPANY_RUNTIME_CREDENTIAL',
  ];
  const originalEnv: Record<string, string | undefined> = {};

  beforeEach(() => {
    for (const key of identityEnvKeys) {
      originalEnv[key] = process.env[key];
    }
  });

  afterEach(() => {
    for (const server of servers.splice(0)) {
      server.close();
    }
    for (const server of httpServers.splice(0)) {
      server.close();
    }
    for (const socket of netSockets.splice(0)) {
      socket.destroy();
    }
    for (const server of netServers.splice(0)) {
      server.close();
    }
    for (const key of identityEnvKeys) {
      if (originalEnv[key] === undefined) delete process.env[key];
      else process.env[key] = originalEnv[key];
    }
  });

  function clearIdentityEnv(): void {
    for (const key of identityEnvKeys) {
      delete process.env[key];
    }
  }

  async function withTimeout<T>(promise: Promise<T>, timeoutMs = 1000): Promise<T> {
    let timer: NodeJS.Timeout | undefined;
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error(`Timed out after ${timeoutMs}ms`)), timeoutMs);
    });
    try {
      return await Promise.race([promise, timeout]);
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  test('sends body identity headers during websocket connect', async () => {
    const server = new WebSocketServer({ host: '127.0.0.1', port: 0 });
    servers.push(server);
    await new Promise<void>(resolve => server.once('listening', resolve));

    let resolveHello: (value: any) => void;
    const helloPromise = new Promise<any>(resolve => { resolveHello = resolve; });
    const headersPromise = new Promise<Record<string, string | string[] | undefined>>(resolve => {
      server.once('connection', (socket, request) => {
        resolve(request.headers);
        socket.once('message', data => {
          resolveHello(JSON.parse(data.toString()));
          socket.close();
        });
      });
    });

    const address = server.address() as AddressInfo;
    const client = new CatsClient({
      serverUrl: `ws://127.0.0.1:${address.port}`,
      apiKey: 'cc-test-key',
      bodyId: 'body-test',
      installationId: 'install-test',
      runtimeCredential: 'runtime-credential-test',
    });
    client.on('error', () => undefined);

    client.connect();
    const headers = await headersPromise;
    const hello = await helloPromise;
    client.disconnect();

    assert.equal(headers['x-api-key'], 'cc-test-key');
    assert.equal(headers['x-catsco-body-id'], 'body-test');
    assert.equal(headers['x-catsco-installation-id'], 'install-test');
    assert.equal(headers['x-catsco-runtime-credential'], 'runtime-credential-test');
    // `task-control.v1` gates the transient run-scoped stop/follow-up frames.
    assert.deepEqual(
      hello.hi.runtime_capabilities,
      ['device-targets.v1', 'group-device-share.v1', 'task-control.v1'],
    );
  });

  test('receives a transient task control and sends a matching WebSocket receipt', async t => {
    clearIdentityEnv();
    const server = new WebSocketServer({ host: '127.0.0.1', port: 0 });
    servers.push(server);
    await new Promise<void>(resolve => server.once('listening', resolve));
    const topic = 'p2p_7_42';
    const command = { control: 'stop_task', run_id: 'run-a', stream_id: 'request-a', target_bot_uid: 42 };
    const publication = new Promise<any>(resolve => {
      server.once('connection', socket => {
        socket.on('message', payload => {
          const message = JSON.parse(payload.toString());
          if (message.hi) {
            socket.send(JSON.stringify({ ctrl: { code: 200, params: { build: 'catscompany', uid: 42, name: 'Bot' } } }));
            socket.send(JSON.stringify({ data: {
              topic, from: 'usr7', type: 'stream_delta', content: '', seq: 0,
              metadata: { ...command, stream_event: 'task_control' },
            } }));
          } else if (message.pub) {
            resolve(message.pub);
            socket.send(JSON.stringify({ ctrl: { id: message.pub.id, code: 200 } }));
          }
        });
      });
    });
    const client = new CatsClient({
      serverUrl: `ws://127.0.0.1:${(server.address() as AddressInfo).port}`,
      apiKey: 'cc-test-key', botUid: '42', bodyId: 'body-test', installationId: 'install-test',
    });
    t.after(() => client.disconnect());
    client.on('error', () => undefined);
    const delivery = new Promise<Parameters<typeof parseTaskControlCommand>[0] & {
      seq: number; text: string; senderId: string;
    }>(resolve => client.once('message', resolve));
    client.connect();
    const frame = await withTimeout(delivery);
    const parsed = parseTaskControlCommand(frame);
    assert.ok(parsed);
    assert.equal(frame.seq, 0);
    assert.equal(frame.text, '');
    assert.equal(parsed.control, 'stop_task');
    await new MessageSender(client).sendTaskControlResult(topic, {
      streamId: parsed.streamId, runId: parsed.runId, requesterUid: frame.senderId, result: 'accepted',
    });
    const pub = await withTimeout(publication);
    assert.equal(pub.topic, topic);
    assert.equal(pub.type, 'stream_delta');
    assert.equal(pub.content, '');
    const { client_msg_id: _, ...metadata } = pub.metadata;
    assert.deepEqual(metadata, {
      control: 'task_control_result', run_id: 'run-a', stream_id: 'request-a', requester_uid: 7, result: 'accepted',
    });
  });

  test('does not send the privileged Runtime header when no credential is configured', async () => {
    clearIdentityEnv();
    const server = new WebSocketServer({ host: '127.0.0.1', port: 0 });
    servers.push(server);
    await new Promise<void>(resolve => server.once('listening', resolve));
    const headersPromise = new Promise<Record<string, string | string[] | undefined>>(resolve => {
      server.once('connection', (socket, request) => {
        resolve(request.headers);
        socket.close();
      });
    });
    const address = server.address() as AddressInfo;
    const client = new CatsClient({
      serverUrl: `ws://127.0.0.1:${address.port}`,
      apiKey: 'cc-test-key',
      botUid: '42',
      bodyId: 'body-test',
      installationId: 'install-test',
    });
    client.on('error', () => undefined);
    client.connect();
    const headers = await headersPromise;
    client.disconnect();
    assert.equal(headers['x-catsco-runtime-credential'], undefined);
  });

  test('does not let an expired auto-provisioned credential take ordinary chat offline', async () => {
    clearIdentityEnv();
    const server = new WebSocketServer({ host: '127.0.0.1', port: 0 });
    servers.push(server);
    await new Promise<void>(resolve => server.once('listening', resolve));
    const headersPromise = new Promise<Record<string, string | string[] | undefined>>(resolve => {
      server.once('connection', (socket, request) => {
        resolve(request.headers);
        socket.close();
      });
    });
    const address = server.address() as AddressInfo;
    const client = new CatsClient({
      serverUrl: `ws://127.0.0.1:${address.port}`,
      apiKey: 'cc-test-key',
      bodyId: 'body-test',
      installationId: 'install-test',
      runtimeCredential: 'expired-runtime-credential',
      runtimeCredentialExpiresAt: Date.now() - 1,
    });
    client.on('error', () => undefined);
    client.connect();
    const headers = await headersPromise;
    client.disconnect();
    assert.equal(headers['x-api-key'], 'cc-test-key');
    assert.equal(headers['x-catsco-runtime-credential'], undefined);
  });

  test('requests a candidate-bound Skill mutation grant and matches the server result', async () => {
    clearIdentityEnv();
    const server = new WebSocketServer({ host: '127.0.0.1', port: 0 });
    servers.push(server);
    await new Promise<void>(resolve => server.once('listening', resolve));
    const requestPromise = new Promise<any>(resolve => {
      server.once('connection', socket => {
        socket.on('message', data => {
          const message = JSON.parse(data.toString());
          if (message.hi) {
            socket.send(JSON.stringify({
              ctrl: { code: 200, params: { build: 'catscompany', uid: 42, name: 'Bot' } },
            }));
            return;
          }
          if (!message.skill_mutation_grant) return;
          resolve(message.skill_mutation_grant);
          socket.send(JSON.stringify({
            skill_mutation_grant: {
              id: message.skill_mutation_grant.id,
              type: 'result',
              request_id: message.skill_mutation_grant.request_id,
              client_request_id: message.skill_mutation_grant.client_request_id,
              grant: 'candidate-bound-grant',
              expires_at: Date.now() + 60_000,
              actor_user_id: 'usr7',
              agent_id: 'usr42',
              runtime_body_id: 'body-test',
            },
          }));
        });
      });
    });
    const address = server.address() as AddressInfo;
    const client = new CatsClient({
      serverUrl: `ws://127.0.0.1:${address.port}`,
      apiKey: 'cc-test-key',
      botUid: '42',
      bodyId: 'body-test',
      installationId: 'install-test',
      runtimeCredential: 'runtime-credential-test',
    });
    client.on('error', () => undefined);
    const ready = new Promise<void>(resolve => client.once('ready', () => resolve()));
    client.connect();
    await withTimeout(ready);

    const resultPromise = client.requestSkillMutationGrant({
      client_request_id: 'candidate-request-1',
      source_topic_id: 'p2p_7_42',
      source_message_id: 101,
      local_skill_id: 'review-pr',
      operation: 'replace',
      candidate_content_hash: 'a'.repeat(64),
      candidate_size_bytes: 2048,
      expected_definition_revision: 9,
      expected_previous_content_hash: 'b'.repeat(64),
      before_reference: {
        source: 'skillhub',
        skillId: 'private-review-pr',
        version: '1.0.0',
        contentHash: 'b'.repeat(64),
      },
    });
    const request = await withTimeout(requestPromise);
    const result = await withTimeout(resultPromise);
    client.disconnect();

    assert.equal(request.type, 'request');
    assert.equal(request.client_request_id, 'candidate-request-1');
    assert.equal(request.runtime_body_id, undefined);
    assert.equal(request.actor_user_id, undefined);
    assert.equal(result.grant, 'candidate-bound-grant');
    assert.equal(result.actor_user_id, 'usr7');
    assert.equal(result.agent_id, 'usr42');
    assert.equal(result.runtime_body_id, 'body-test');
  });

  test('does not forward server-issued identity fields from an untyped request', async () => {
    clearIdentityEnv();
    const server = new WebSocketServer({ host: '127.0.0.1', port: 0 });
    servers.push(server);
    await new Promise<void>(resolve => server.once('listening', resolve));
    const requestPromise = new Promise<any>(resolve => {
      server.once('connection', socket => {
        socket.on('message', data => {
          const message = JSON.parse(data.toString());
          if (message.hi) {
            socket.send(JSON.stringify({
              ctrl: { code: 200, params: { build: 'catscompany', uid: 42, name: 'Bot' } },
            }));
            return;
          }
          if (!message.skill_mutation_grant) return;
          resolve(message.skill_mutation_grant);
          socket.send(JSON.stringify({
            skill_mutation_grant: {
              id: message.skill_mutation_grant.id,
              type: 'result',
              request_id: message.skill_mutation_grant.request_id,
              client_request_id: message.skill_mutation_grant.client_request_id,
              grant: 'candidate-bound-grant',
              expires_at: Date.now() + 60_000,
              actor_user_id: 'usr7',
              agent_id: 'usr42',
              runtime_body_id: 'body-test',
            },
          }));
        });
      });
    });
    const address = server.address() as AddressInfo;
    const client = new CatsClient({
      serverUrl: `ws://127.0.0.1:${address.port}`,
      apiKey: 'cc-test-key',
      botUid: '42',
      bodyId: 'body-test',
      installationId: 'install-test',
      runtimeCredential: 'runtime-credential-test',
    });
    client.on('error', () => undefined);
    const ready = new Promise<void>(resolve => client.once('ready', () => resolve()));
    client.connect();
    await withTimeout(ready);

    const resultPromise = client.requestSkillMutationGrant({
      client_request_id: 'candidate-request-2',
      source_topic_id: 'p2p_7_42',
      source_message_id: 102,
      local_skill_id: 'review-pr',
      operation: 'replace',
      candidate_content_hash: 'c'.repeat(64),
      candidate_size_bytes: 1024,
      expected_definition_revision: 10,
      ...( {
        actor_user_id: 'forged-actor',
        agent_id: 'forged-agent',
        runtime_body_id: 'forged-body',
        grant: 'forged-grant',
        expires_at: Date.now() + 86_400_000,
      } as any),
    } as any);
    const request = await withTimeout(requestPromise);
    await withTimeout(resultPromise);
    client.disconnect();

    assert.equal(request.actor_user_id, undefined);
    assert.equal(request.agent_id, undefined);
    assert.equal(request.runtime_body_id, undefined);
    assert.equal(request.grant, undefined);
    assert.equal(request.expires_at, undefined);
  });

  test('fails before connecting when body id is missing', () => {
    clearIdentityEnv();
    const client = new CatsClient({
      serverUrl: 'ws://127.0.0.1:1',
      apiKey: 'cc-test-key',
    });

    assert.throws(() => client.connect(), /bodyId missing/);
  });

  test('retries when websocket upgrade handshake stalls', async () => {
    let connections = 0;
    const server = createNetServer(socket => {
      connections++;
      netSockets.push(socket);
      socket.on('error', () => undefined);
    });
    netServers.push(server);
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));

    const secondConnection = new Promise<void>(resolve => {
      server.on('connection', () => {
        if (connections >= 2) resolve();
      });
    });

    const address = server.address() as AddressInfo;
    const client = new CatsClient({
      serverUrl: `ws://127.0.0.1:${address.port}`,
      apiKey: 'cc-test-key',
      bodyId: 'body-test',
      connectTimeoutMs: 30,
      reconnectBaseDelayMs: 10,
      reconnectMaxDelayMs: 10,
    });
    client.on('error', () => undefined);

    try {
      client.connect();
      await withTimeout(secondConnection);
      assert.ok(connections >= 2);
    } finally {
      client.disconnect();
    }
  });

  test('reconnects when CatsCompany ready handshake is not received', async () => {
    const server = new WebSocketServer({ host: '127.0.0.1', port: 0 });
    servers.push(server);
    await new Promise<void>(resolve => server.once('listening', resolve));

    let connections = 0;
    const socketClosed = new Promise<void>(resolve => {
      server.on('connection', socket => {
        connections++;
        if (connections === 1) {
          socket.once('close', () => resolve());
        }
      });
    });
    const secondConnection = new Promise<void>(resolve => {
      server.on('connection', () => {
        if (connections >= 2) resolve();
      });
    });

    const address = server.address() as AddressInfo;
    const client = new CatsClient({
      serverUrl: `ws://127.0.0.1:${address.port}`,
      apiKey: 'cc-test-key',
      bodyId: 'body-test',
      readyTimeoutMs: 30,
      reconnectBaseDelayMs: 10,
      reconnectMaxDelayMs: 10,
    });
    client.on('error', () => undefined);
    client.connect();

    await withTimeout(socketClosed);
    await withTimeout(secondConnection);
    assert.ok(connections >= 2);
    client.disconnect();
  });

  test('keeps the process alive while waiting to reconnect', () => {
    const client = new CatsClient({
      serverUrl: 'ws://127.0.0.1:1',
      apiKey: 'cc-test-key',
      bodyId: 'body-test',
      reconnectBaseDelayMs: 1000,
      reconnectMaxDelayMs: 1000,
    });

    const internal = client as any;
    internal.scheduleReconnect();

    try {
      assert.equal(internal.reconnectTimer?.hasRef?.(), true);
    } finally {
      client.disconnect();
    }
  });

  test('includes local device registration in websocket hi', async () => {
    const server = new WebSocketServer({ host: '127.0.0.1', port: 0 });
    servers.push(server);
    await new Promise<void>(resolve => server.once('listening', resolve));

    const hiPromise = new Promise<any>(resolve => {
      server.once('connection', socket => {
        socket.once('message', data => {
          resolve(JSON.parse(data.toString()));
          socket.close();
        });
      });
    });

    const address = server.address() as AddressInfo;
    const client = new CatsClient({
      serverUrl: `ws://127.0.0.1:${address.port}`,
      apiKey: 'cc-test-key',
      bodyId: 'body-test',
      installationId: 'install-test',
      deviceRegistration: {
        device_id: 'install-test',
        display_name: 'Test Device',
        body_id: 'body-test',
        installation_id: 'install-test',
        runtime_role: 'desktop',
        status: 'online',
        capabilities: ['read_file'],
      },
    });
    client.on('error', () => undefined);
    client.connect();

    const hi = await hiPromise;
    client.disconnect();

    assert.deepEqual(hi.hi.device, {
      device_id: 'install-test',
      display_name: 'Test Device',
      body_id: 'body-test',
      installation_id: 'install-test',
      runtime_role: 'desktop',
      status: 'online',
      capabilities: ['read_file'],
    });
  });

  test('registers device capabilities through CatsCompany HTTP API', async () => {
    const requestPromise = new Promise<{ url?: string; method?: string; headers: Record<string, string | string[] | undefined>; body: any }>((resolve, reject) => {
      const server = createServer((req, res) => {
        const chunks: Buffer[] = [];
        req.on('data', chunk => chunks.push(Buffer.from(chunk)));
        req.on('end', () => {
          const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
          resolve({ url: req.url, method: req.method, headers: req.headers, body });
          res.setHeader('Content-Type', 'application/json');
          res.end(JSON.stringify({ device: { deviceId: body.device_id } }));
        });
      });
      httpServers.push(server);
      server.listen(0, '127.0.0.1', () => {
        void (async () => {
          const address = server.address() as AddressInfo;
          const client = new CatsClient({
            serverUrl: 'ws://127.0.0.1:1/v0/channels',
            httpBaseUrl: `http://127.0.0.1:${address.port}`,
            apiKey: 'cc-test-key',
            bodyId: 'body-test',
            installationId: 'install-test',
          });
          await client.registerDevice({
            device_id: 'install-test',
            display_name: 'Test Device',
            body_id: 'body-test',
            installation_id: 'install-test',
            runtime_role: 'server',
            status: 'online',
            capabilities: ['read_file', 'send_file'],
            model_status: {
              source: 'relay',
              model: 'MiniMax-M3',
              updated_at: 1782790000000,
            },
          });
        })().catch(reject);
      });
    });

    const request = await requestPromise;
    assert.equal(request.method, 'POST');
    assert.equal(request.url, '/api/devices/register');
    assert.equal(request.headers.authorization, 'ApiKey cc-test-key');
    assert.equal(request.headers['content-type'], 'application/json');
    assert.deepEqual(request.body, {
      device_id: 'install-test',
      display_name: 'Test Device',
      body_id: 'body-test',
      installation_id: 'install-test',
      runtime_role: 'server',
      status: 'online',
      capabilities: ['read_file', 'send_file'],
      model_status: {
        source: 'relay',
        model: 'MiniMax-M3',
        updated_at: 1782790000000,
      },
    });
    assert.equal(request.body.apiUrl, undefined);
    assert.equal(request.body.apiKey, undefined);
  });

  test('loads agent context history with bot auth and a stable cursor', async () => {
    const requestPromise = new Promise<{ url?: string; headers: Record<string, string | string[] | undefined> }>((resolve, reject) => {
      const server = createServer((req, res) => {
        resolve({ url: req.url, headers: req.headers });
        res.setHeader('Content-Type', 'application/json');
        res.end(JSON.stringify({
          messages: [{
            seq: 41,
            topic_id: 'grp-test',
            content: 'hello',
            context_role: 'user',
            context_eligible: true,
          }],
          topic_id: 'grp-test',
          agent_uid: 63,
          has_more: true,
          next_before_id: 41,
        }));
      });
      httpServers.push(server);
      server.listen(0, '127.0.0.1', () => {
        void (async () => {
          const address = server.address() as AddressInfo;
          const client = new CatsClient({
            serverUrl: 'ws://127.0.0.1:1/v0/channels',
            httpBaseUrl: `http://127.0.0.1:${address.port}`,
            apiKey: 'cc-test-key',
            bodyId: 'body-test',
          });
          const page = await client.getAgentContextHistory('grp-test', { beforeId: 88, limit: 25 });
          assert.equal(page.agent_uid, 63);
          assert.equal(page.has_more, true);
          assert.equal(page.next_before_id, 41);
          assert.equal(page.messages[0]?.context_role, 'user');
        })().catch(reject);
      });
    });

    const request = await requestPromise;
    const url = new URL(request.url || '/', 'http://localhost');
    assert.equal(url.pathname, '/api/messages');
    assert.equal(url.searchParams.get('topic_id'), 'grp-test');
    assert.equal(url.searchParams.get('agent_context'), '1');
    assert.equal(url.searchParams.get('latest'), '1');
    assert.equal(url.searchParams.get('limit'), '25');
    assert.equal(url.searchParams.get('before_id'), '88');
    assert.equal(request.headers.authorization, 'ApiKey cc-test-key');
  });

  test('rejects message history from servers without the safe agent context contract', async () => {
    const server = createServer((_req, res) => {
      res.setHeader('Content-Type', 'application/json');
      res.end(JSON.stringify({ messages: [{ seq: 1, content: 'legacy history' }] }));
    });
    httpServers.push(server);
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));

    const address = server.address() as AddressInfo;
    const client = new CatsClient({
      serverUrl: 'ws://127.0.0.1:1/v0/channels',
      httpBaseUrl: `http://127.0.0.1:${address.port}`,
      apiKey: 'cc-test-key',
      bodyId: 'body-test',
    });

    await assert.rejects(
      client.getAgentContextHistory('usr-test'),
      /does not support safe agent context history/,
    );
  });

  test('emits device rpc requests outside the regular message stream', async () => {
    const server = new WebSocketServer({ host: '127.0.0.1', port: 0 });
    servers.push(server);
    await new Promise<void>(resolve => server.once('listening', resolve));

    server.once('connection', socket => {
      socket.once('message', () => {
        socket.send(JSON.stringify({
          device_rpc: {
            type: 'request',
            request_id: 'rpc-inbound-1',
            grant_id: 'grant-1',
            device_id: 'install-test',
            operation: 'ping',
          },
        }));
      });
    });

    const address = server.address() as AddressInfo;
    const client = new CatsClient({
      serverUrl: `ws://127.0.0.1:${address.port}`,
      apiKey: 'cc-test-key',
      bodyId: 'body-test',
      installationId: 'install-test',
    });
    client.on('error', () => undefined);

    let regularMessageSeen = false;
    client.on('message', () => {
      regularMessageSeen = true;
    });
    const requestPromise = new Promise<CatsDeviceRpcMessage>(resolve => {
      client.once('device_rpc_request', resolve);
    });

    client.connect();
    const request = await requestPromise;
    client.disconnect();

    assert.equal(request.request_id, 'rpc-inbound-1');
    assert.equal(request.operation, 'ping');
    assert.equal(regularMessageSeen, false);
  });

  test('sends device rpc requests and resolves matching results', async () => {
    const server = new WebSocketServer({ host: '127.0.0.1', port: 0 });
    servers.push(server);
    await new Promise<void>(resolve => server.once('listening', resolve));

    const requestPromise = new Promise<any>(resolve => {
      server.once('connection', socket => {
        socket.on('message', data => {
          const msg = JSON.parse(data.toString());
          if (msg.hi) {
            socket.send(JSON.stringify({
              ctrl: {
                id: msg.hi.id,
                code: 200,
                params: {
                  build: 'catscompany',
                  ver: '0.1.0',
                  features: ['client_msg_id', 'device_rpc'],
                  uid: 'usr42',
                  name: 'Agent',
                },
              },
            }));
            return;
          }
          if (msg.device_rpc?.type === 'request') {
            resolve(msg.device_rpc);
            socket.send(JSON.stringify({ ctrl: { id: msg.device_rpc.id, code: 200, text: 'ok' } }));
            socket.send(JSON.stringify({
              device_rpc: {
                type: 'result',
                request_id: msg.device_rpc.request_id,
                result: { ok: true },
              },
            }));
          }
        });
      });
    });

    const address = server.address() as AddressInfo;
    const client = new CatsClient({
      serverUrl: `ws://127.0.0.1:${address.port}`,
      apiKey: 'cc-test-key',
      bodyId: 'body-agent',
      installationId: 'install-agent',
    });
    client.on('error', () => undefined);
    await new Promise<void>(resolve => {
      client.once('ready', () => resolve());
      client.connect();
    });

    const result = await client.sendDeviceRpcRequest({
      request_id: 'rpc-outbound-1',
      grant_id: 'grant-1',
      device_id: 'install-test',
      operation: 'ping',
      payload: { value: 1 },
    });
    const request = await requestPromise;
    client.disconnect();

    assert.equal(request.request_id, 'rpc-outbound-1');
    assert.equal(request.grant_id, 'grant-1');
    assert.equal(request.operation, 'ping');
    assert.deepEqual(result.result, { ok: true });
  });

  test('rejects device rpc request when ack fails after an early result', async () => {
    const server = new WebSocketServer({ host: '127.0.0.1', port: 0 });
    servers.push(server);
    await new Promise<void>(resolve => server.once('listening', resolve));

    server.once('connection', socket => {
      socket.on('message', data => {
        const msg = JSON.parse(data.toString());
        if (msg.hi) {
          socket.send(JSON.stringify({
            ctrl: {
              id: msg.hi.id,
              code: 200,
              params: {
                build: 'catscompany',
                ver: '0.1.0',
                features: ['client_msg_id', 'device_rpc'],
                uid: 'usr42',
                name: 'Agent',
              },
            },
          }));
          return;
        }
        if (msg.device_rpc?.type === 'request') {
          socket.send(JSON.stringify({
            device_rpc: {
              type: 'result',
              request_id: msg.device_rpc.request_id,
              result: { ok: true },
            },
          }));
          socket.send(JSON.stringify({ ctrl: { id: msg.device_rpc.id, code: 500, text: 'nack after result' } }));
        }
      });
    });

    const address = server.address() as AddressInfo;
    const client = new CatsClient({
      serverUrl: `ws://127.0.0.1:${address.port}`,
      apiKey: 'cc-test-key',
      bodyId: 'body-agent',
      installationId: 'install-agent',
    });
    client.on('error', () => undefined);
    await new Promise<void>(resolve => {
      client.once('ready', () => resolve());
      client.connect();
    });

    await assert.rejects(
      () => client.sendDeviceRpcRequest({
        request_id: 'rpc-early-result-nack',
        grant_id: 'grant-1',
        device_id: 'install-test',
        operation: 'ping',
      }),
      /ack 500/
    );
    client.disconnect();
  });

  test('rejects device rpc results whose scope does not match the pending request', async () => {
    const server = new WebSocketServer({ host: '127.0.0.1', port: 0 });
    servers.push(server);
    await new Promise<void>(resolve => server.once('listening', resolve));

    server.once('connection', socket => {
      socket.on('message', data => {
        const msg = JSON.parse(data.toString());
        if (msg.hi) {
          socket.send(JSON.stringify({
            ctrl: {
              id: msg.hi.id,
              code: 200,
              params: {
                build: 'catscompany',
                ver: '0.1.0',
                features: ['client_msg_id', 'device_rpc'],
                uid: 'usr42',
                name: 'Agent',
              },
            },
          }));
          return;
        }
        if (msg.device_rpc?.type === 'request') {
          socket.send(JSON.stringify({ ctrl: { id: msg.device_rpc.id, code: 200, text: 'ok' } }));
          socket.send(JSON.stringify({
            device_rpc: {
              type: 'result',
              request_id: msg.device_rpc.request_id,
              grant_id: 'wrong-grant',
              device_id: msg.device_rpc.device_id,
              operation: msg.device_rpc.operation,
              tool_name: msg.device_rpc.tool_name,
              result: { ok: true },
            },
          }));
        }
      });
    });

    const address = server.address() as AddressInfo;
    const client = new CatsClient({
      serverUrl: `ws://127.0.0.1:${address.port}`,
      apiKey: 'cc-test-key',
      bodyId: 'body-agent',
      installationId: 'install-agent',
    });
    client.on('error', () => undefined);
    await new Promise<void>(resolve => {
      client.once('ready', () => resolve());
      client.connect();
    });

    await assert.rejects(
      () => client.sendDeviceRpcRequest({
        request_id: 'rpc-scope-mismatch',
        grant_id: 'grant-1',
        device_id: 'install-test',
        operation: 'read_file',
        tool_name: 'read_file',
      }),
      /scope does not match/
    );
    client.disconnect();
  });

  test('rejects thin tool rpc results whose scope does not match the pending request', async () => {
    const server = new WebSocketServer({ host: '127.0.0.1', port: 0 });
    servers.push(server);
    await new Promise<void>(resolve => server.once('listening', resolve));

    server.once('connection', socket => {
      socket.on('message', data => {
        const msg = JSON.parse(data.toString());
        if (msg.hi) {
          socket.send(JSON.stringify({
            ctrl: {
              id: msg.hi.id,
              code: 200,
              params: {
                build: 'catscompany',
                ver: '0.1.0',
                features: ['client_msg_id', 'thin_tool_rpc'],
                uid: 'usr42',
                name: 'Agent',
              },
            },
          }));
          return;
        }
        if (msg.thin_tool_rpc?.type === 'request') {
          socket.send(JSON.stringify({ ctrl: { id: msg.thin_tool_rpc.id, code: 200, text: 'ok' } }));
          socket.send(JSON.stringify({
            thin_tool_rpc: {
              type: 'result',
              request_id: msg.thin_tool_rpc.request_id,
              target_owner_user_id: msg.thin_tool_rpc.target_owner_user_id,
              target_device_id: msg.thin_tool_rpc.target_device_id,
              device_id: msg.thin_tool_rpc.target_device_id,
              tool_name: 'write_file',
              result: { ok: true },
            },
          }));
        }
      });
    });

    const address = server.address() as AddressInfo;
    const client = new CatsClient({
      serverUrl: `ws://127.0.0.1:${address.port}`,
      apiKey: 'cc-test-key',
      bodyId: 'body-agent',
      installationId: 'install-agent',
    });
    client.on('error', () => undefined);
    await new Promise<void>(resolve => {
      client.once('ready', () => resolve());
      client.connect();
    });

    await assert.rejects(
      () => client.sendThinToolRpcRequest({
        request_id: 'thin-scope-mismatch',
        target_owner_user_id: 'usr7',
        target_device_id: 'install-test',
        tool_name: 'read_file',
        payload: { args: { file_path: '/tmp/a.txt' } },
      }),
      /scope does not match/
    );
    client.disconnect();
  });

  test('rejects thin tool rpc results that omit pending request scope fields', async () => {
    const server = new WebSocketServer({ host: '127.0.0.1', port: 0 });
    servers.push(server);
    await new Promise<void>(resolve => server.once('listening', resolve));

    server.once('connection', socket => {
      socket.on('message', data => {
        const msg = JSON.parse(data.toString());
        if (msg.hi) {
          socket.send(JSON.stringify({
            ctrl: {
              id: msg.hi.id,
              code: 200,
              params: {
                build: 'catscompany',
                ver: '0.1.0',
                features: ['client_msg_id', 'thin_tool_rpc'],
                uid: 'usr42',
                name: 'Agent',
              },
            },
          }));
          return;
        }
        if (msg.thin_tool_rpc?.type === 'request') {
          socket.send(JSON.stringify({ ctrl: { id: msg.thin_tool_rpc.id, code: 200, text: 'ok' } }));
          socket.send(JSON.stringify({
            thin_tool_rpc: {
              type: 'result',
              request_id: msg.thin_tool_rpc.request_id,
              result: { ok: true },
            },
          }));
        }
      });
    });

    const address = server.address() as AddressInfo;
    const client = new CatsClient({
      serverUrl: `ws://127.0.0.1:${address.port}`,
      apiKey: 'cc-test-key',
      bodyId: 'body-agent',
      installationId: 'install-agent',
    });
    client.on('error', () => undefined);
    await new Promise<void>(resolve => {
      client.once('ready', () => resolve());
      client.connect();
    });

    await assert.rejects(
      () => client.sendThinToolRpcRequest({
        request_id: 'thin-missing-scope',
        target_owner_user_id: 'usr7',
        target_device_id: 'install-test',
        tool_name: 'read_file',
        payload: { args: { file_path: '/tmp/a.txt' } },
      }),
      /scope does not match/
    );
    client.disconnect();
  });

  test('rejects pending thin tool rpc when websocket closes before result', async () => {
    const server = new WebSocketServer({ host: '127.0.0.1', port: 0 });
    servers.push(server);
    await new Promise<void>(resolve => server.once('listening', resolve));

    server.once('connection', socket => {
      socket.on('message', data => {
        const msg = JSON.parse(data.toString());
        if (msg.hi) {
          socket.send(JSON.stringify({
            ctrl: {
              id: msg.hi.id,
              code: 200,
              params: {
                build: 'catscompany',
                ver: '0.1.0',
                features: ['client_msg_id', 'thin_tool_rpc'],
                uid: 'usr42',
                name: 'Agent',
              },
            },
          }));
          return;
        }
        if (msg.thin_tool_rpc?.type === 'request') {
          socket.send(JSON.stringify({ ctrl: { id: msg.thin_tool_rpc.id, code: 200, text: 'ok' } }));
          socket.close();
        }
      });
    });

    const address = server.address() as AddressInfo;
    const client = new CatsClient({
      serverUrl: `ws://127.0.0.1:${address.port}`,
      apiKey: 'cc-test-key',
      bodyId: 'body-agent',
      installationId: 'install-agent',
    });
    client.on('error', () => undefined);
    await new Promise<void>(resolve => {
      client.once('ready', () => resolve());
      client.connect();
    });

    await assert.rejects(
      () => client.sendThinToolRpcRequest({
        request_id: 'thin-close-before-result',
        target_owner_user_id: 'usr7',
        target_device_id: 'install-test',
        tool_name: 'read_file',
        payload: { args: { file_path: '/tmp/a.txt' } },
      }, 30000),
      /closed before receiving Thin Tool RPC result/
    );
    client.disconnect();
  });

  test('sends device rpc results with websocket ack', async () => {
    const server = new WebSocketServer({ host: '127.0.0.1', port: 0 });
    servers.push(server);
    await new Promise<void>(resolve => server.once('listening', resolve));

    const resultPromise = new Promise<any>(resolve => {
      server.once('connection', socket => {
        socket.on('message', data => {
          const msg = JSON.parse(data.toString());
          if (msg.hi) {
            socket.send(JSON.stringify({
              ctrl: {
                id: msg.hi.id,
                code: 200,
                params: { build: 'catscompany', features: ['client_msg_id', 'device_rpc'], uid: 'usr7', name: 'Device' },
              },
            }));
            return;
          }
          if (msg.device_rpc?.type === 'result') {
            resolve(msg.device_rpc);
            socket.send(JSON.stringify({ ctrl: { id: msg.device_rpc.id, code: 200, text: 'ok' } }));
          }
        });
      });
    });

    const address = server.address() as AddressInfo;
    const client = new CatsClient({
      serverUrl: `ws://127.0.0.1:${address.port}`,
      apiKey: 'cc-test-key',
      bodyId: 'body-device',
      installationId: 'install-device',
    });
    client.on('error', () => undefined);
    await new Promise<void>(resolve => {
      client.once('ready', () => resolve());
      client.connect();
    });

    await client.sendDeviceRpcResult({
      request_id: 'rpc-result-1',
      result: { ok: true },
    });
    const result = await resultPromise;
    client.disconnect();

    assert.equal(result.request_id, 'rpc-result-1');
    assert.deepEqual(result.result, { ok: true });
  });
});
