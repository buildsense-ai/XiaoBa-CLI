import { test } from 'node:test';
import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { CatsClient } from '../src/catscompany/client';
import { Logger } from '../src/utils/logger';

for (const connectorToken of [undefined, 'connector-secret']) {
  test(`rollback retains authenticated multipart uploads (${connectorToken ? 'connector' : 'API key'})`, async t => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cats-upload-rollback-'));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const file = path.join(dir, 'attachment.txt');
    fs.writeFileSync(file, 'attachment bytes');
    const logs: string[] = [];
    t.mock.method(Logger, 'info', (message: string) => { logs.push(message); });
    const result = { url: '/uploads/files/attachment.txt?token=do-not-log', name: 'attachment.txt', size: 16 };
    let requests = 0;
    t.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
      requests++;
      assert.equal(url, 'https://platform.example/api/upload?type=file');
      assert.equal(init.method, 'POST');
      assert.equal(init.redirect, 'error', 'never buffer an authenticated upload for redirect replay');
      const headers = new Headers(init.headers);
      assert.equal(headers.get('authorization'), connectorToken ? 'DeviceConnector connector-secret' : 'ApiKey api-secret');
      assert.match(headers.get('content-type')!, /^multipart\/form-data; boundary=/);
      const chunks: Buffer[] = [];
      for await (const chunk of init.body as any) chunks.push(Buffer.from(chunk));
      const body = Buffer.concat(chunks);
      assert.equal(body.length, Number(headers.get('content-length')));
      assert.match(body.toString(), /filename="attachment.txt"/);
      assert.match(body.toString(), /attachment bytes/);
      return Response.json(result);
    });
    const bot = new CatsClient({
      serverUrl: 'wss://platform.example',
      httpBaseUrl: 'https://platform.example',
      apiKey: 'api-secret',
      connectorToken,
    });
    assert.deepEqual(await bot.uploadFile(file), result);
    assert.equal(requests, 1);
    assert.ok(logs.every(line => !line.includes('do-not-log') && !line.includes(result.url)));
  });
}

test('large file uploads stop on an early success, bad progress, changed session or incomplete final result', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cats-upload-session-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const name = 'results.csv';
  const file = path.join(dir, name);
  const part = 256 * 1024 ** 2;
  fs.writeFileSync(file, '');
  const bot = new CatsClient({ serverUrl: 'wss://platform.example', httpBaseUrl: 'https://platform.example',
    apiKey: 'synthetic', connectorToken: 'connector' });
  const id = 'ad'.repeat(16);
  const ack = (next: number, upload_id = id) => Response.json({ upload_id, next_offset_bytes: next }, { status: 202 });
  const result = { name, size: part + 1, type: 'file', url: '/uploads/files/test.csv' };
  const cases = [
    { replies: [Response.json(result)] },
    { replies: [ack(part - 1)] },
    { replies: [ack(part, '')] },
    { replies: [ack(part), ack(2 * part, 'ba'.repeat(16))], size: 2 * part + 1 },
    { replies: [ack(part), Response.json({ ...result, size: 1 })] },
    { replies: [ack(part), Response.json(result, { status: 202 })] },
    { replies: [ack(part), Response.json(result)], success: true },
  ];
  let replies: Response[] = [];
  let requests = 0;
  let size = 0;
  t.mock.method(Logger, 'info', () => {});
  t.mock.method(Logger, 'error', () => {});
  t.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
    const start = requests++ * part;
    const length = Math.min(part, size - start);
    const headers = new Headers(init.headers);
    assert.equal(url, 'https://platform.example/api/upload?type=file&raw=1');
    assert.equal(init.redirect, 'error');
    assert.equal(headers.get('authorization'), 'DeviceConnector connector');
    assert.equal(headers.get('x-catsco-file-size'), String(size));
    assert.equal(headers.get('x-catsco-upload-id'), start ? id : null);
    assert.equal(headers.get('content-range'), `bytes ${start}-${start + length - 1}/${size}`);
    let received = 0;
    for await (const chunk of init.body as any) received += chunk.length;
    assert.equal(received, length);
    return replies.shift()!;
  });
  for (const scenario of cases) {
    replies = [...scenario.replies];
    requests = 0;
    size = scenario.size ?? result.size;
    fs.truncateSync(file, size);
    if (scenario.success) assert.deepEqual(await bot.uploadFile(file), { url: result.url, name, size });
    else await assert.rejects(bot.uploadFile(file), /进度不匹配|未确认完整文件|上传结果无效/);
    assert.equal(requests, scenario.replies.length);
  }
});

test('local send_file publishes one text link in the original topic only above 2 GiB', async t => {
  const { MessageSender } = await import('../src/catscompany/message-sender');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cats-delivery-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'result.csv');
  fs.writeFileSync(file, '');
  const topic = 'p2p_38_57';
  const link = 'https://app.example/api/chat-download/' + 'a'.repeat(64);
  const bot = new CatsClient({ serverUrl: 'wss://platform.example', httpBaseUrl: 'https://platform.example', apiKey: 'synthetic' });
  const sender = new MessageSender(bot);
  const sent: any[] = [];
  t.mock.method(sender as any, 'send', async (...args: any[]) => { sent.push(args); return { seq_id: 1 }; });
  t.mock.method(Logger, 'info', () => {});
  t.mock.method(Logger, 'error', () => {});
  let size = 0;
  let calls = 0;
  let unavailable = false;
  t.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
    const large = size > 2 ** 31;
    assert.equal(url, large ? 'https://platform.example/api/chat-files' : 'https://platform.example/api/upload?type=file&raw=1');
    const headers = new Headers(init.headers);
    assert.equal(headers.get('x-catsco-topic'), large ? topic : null);
    assert.equal(headers.get('authorization'), 'ApiKey synthetic');
    const start = calls++ * 256 * 1024 ** 2;
    if (unavailable) return new Response(null, { status: 503 });
    let next = start;
    for await (const bytes of init.body as any) next += bytes.length;
    if (next < size) return Response.json({ upload_id: 'b'.repeat(32), next_offset_bytes: next }, { status: 202 });
    return Response.json({ name: 'result.csv', size, type: large ? 'chat_link' : 'file', url: large ? link : '/uploads/files/ordinary.csv' });
  });
  for (size of [2 ** 31, 2 ** 31 + 1]) {
    fs.truncateSync(file, size);
    calls = 0;
    const result = await sender.sendFile(topic, file, 'result.csv', { replyTo: 42 });
    assert.equal(sent.length, 1);
    const [target, type, content, , options] = sent.pop();
    assert.equal(target, topic);
    assert.equal(options.replyTo, 42);
    assert.equal(type, size === 2 ** 31 ? 'file' : 'text');
    if (type === 'text') { assert.ok(content.endsWith(link)); assert.equal(result.url, undefined); }
  }
  unavailable = true;
  await assert.rejects(sender.sendFile(topic, file, 'result.csv'), /503/);
  await assert.rejects(bot.uploadFile(file), /原会话/);
  fs.truncateSync(file, 16 * 1024 ** 3 + 1);
  await assert.rejects(sender.sendFile(topic, file, 'result.csv'), /16 GiB/);
  assert.equal(sent.length, 0);
});