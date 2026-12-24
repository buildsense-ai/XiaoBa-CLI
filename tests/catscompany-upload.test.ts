import { test } from 'node:test';
import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { createHash } from 'node:crypto';
import { uploadDirectChatFile } from '../src/catscompany/chat-file-direct';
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
  const result = { name, size: part + 1, type: 'file', url: '/uploads/files/test.csv', sha256: 'a'.repeat(64) };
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
    if (scenario.success) assert.deepEqual(await bot.uploadFile(file), { url: result.url, name, size, sha256: result.sha256 });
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
  const logs: string[] = [];
  t.mock.method(Logger, 'info', (line: string) => logs.push(line));
  t.mock.method(Logger, 'error', (line: string) => logs.push(line));
  const id = 'ab'.repeat(16);
  const signed = 'https://storage.example/object?signature=secret';
  const zeros = Buffer.alloc(1024 ** 2);
  const digest = (data: Buffer, count: number) => {
    const hashes = [createHash('md5'), createHash('sha256')];
    for (let i = 0; i < count; i++) hashes.forEach(hash => hash.update(data));
    return hashes.map(hash => hash.digest('hex')).join('');
  };
  const digests = [...Array(16).fill(digest(zeros, 128)), digest(Buffer.from('!'), 1)];
  let size = 0;
  let calls = 0;
  let part = 0;
  let complete = 0;
  t.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
    const headers = new Headers(init.headers);
    assert.equal(init.redirect, 'error');
    if (init.method === 'PUT') {
      assert.equal(url, `${signed}&part=${part + 1}`);
      const length = part === 16 ? 1 : 128 * 1024 ** 2;
      const md5 = digests[part].slice(0, 32);
      assert.deepEqual(Object.fromEntries(headers), {
        'content-length': String(length), 'content-md5': Buffer.from(md5, 'hex').toString('base64'),
      });
      let received = 0;
      for await (const block of init.body as any) {
        assert.ok(block.length <= zeros.length);
        assert.ok(block.equals(part === 16 ? Buffer.from('!') : zeros.subarray(0, block.length)));
        received += block.length;
      }
      assert.equal(received, length);
      part++;
      return new Response(null, { headers: { ETag: `"${md5}"` } });
    }
    assert.equal(init.method, 'POST');
    assert.equal(headers.get('authorization'), 'ApiKey synthetic');
    if (size > 2 ** 31) {
      assert.equal(url, 'https://platform.example/api/chat-files/direct');
      assert.equal(headers.get('x-catsco-topic'), topic);
      assert.equal(headers.get('content-type'), 'application/json');
      const payload = JSON.parse(String(init.body));
      if (calls++ === 0) {
        assert.deepEqual(payload, { action: 'create', name: 'result.csv', size, digests });
        return Response.json({ id });
      }
      if (part < 17) {
        assert.deepEqual(payload, { action: 'put', id, part: part + 1 });
        return Response.json({ url: `${signed}&part=${part + 1}` });
      }
      assert.deepEqual(payload, { action: 'complete', id });
      complete++;
      return Response.json({ name: 'result.csv', size, type: 'chat_link', url: link });
    }
    assert.equal(url, 'https://platform.example/api/upload?type=file&raw=1');
    assert.equal(headers.get('x-catsco-topic'), null);
    let next = calls++ * 256 * 1024 ** 2;
    for await (const bytes of init.body as any) next += bytes.length;
    if (next < size) return Response.json({ upload_id: 'b'.repeat(32), next_offset_bytes: next }, { status: 202 });
    return Response.json({ name: 'result.csv', size, type: 'file', url: '/uploads/files/ordinary.csv' });
  });
  for (size of [2 ** 31, 2 ** 31 + 1]) {
    if (size === 2 ** 31) fs.truncateSync(file, size);
    else fs.appendFileSync(file, '!');
    calls = 0;
    const result = await sender.sendFile(topic, file, 'result.csv', { replyTo: 42 });
    assert.equal(sent.length, 1);
    const [target, type, content, , options] = sent.pop();
    assert.equal(target, topic);
    assert.equal(options.replyTo, 42);
    assert.equal(type, size === 2 ** 31 ? 'file' : 'text');
    if (type === 'text') { assert.ok(content.endsWith(link)); assert.equal(result.url, undefined); }
  }
  assert.equal(part, 17);
  assert.equal(complete, 1);
  assert.equal(calls, 19);
  assert.doesNotMatch(logs.join('\n'), /signature|synthetic|storage\.example/);
  await assert.rejects(bot.uploadFile(file), /原会话/);
  fs.truncateSync(file, 16 * 1024 ** 3 + 1);
  await assert.rejects(sender.sendFile(topic, file, 'result.csv'), /16 GiB/);
  assert.equal(sent.length, 0);
});

test('direct upload fails closed and aborts only validated sessions without leaking secrets', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cats-direct-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const name = 'report.txt';
  const filePath = path.join(dir, name);
  const id = 'fa'.repeat(16);
  const url = 'https://storage.example/object?sig=secret';
  const authHeader = 'DeviceConnector connector-secret';
  const topic = 'p2p_38_57';
  const httpBaseUrl = 'https://platform.example';
  const success = { name, size: 3, type: 'chat_link', url: 'https://app.example/api/chat-download/' + 'a'.repeat(64) };
  const etag = createHash('md5').update('abc').digest('hex');
  const cases = [
    ['invalid id', 'create'], ['create 503', 'create'],
    ['http', 'create put abort'], ['bad json', 'create put abort'], ['put 202', 'create put abort'],
    ['changed', 'create put abort'], ['timeout', 'create put PUT abort'], ['transport', 'create put PUT abort'],
    ['early', 'create put PUT abort'], ['wrong etag', 'create put PUT abort'], ['redirect', 'create put PUT abort'],
    ['signature', 'create put PUT complete abort'], ['wrong size', 'create put PUT complete abort'],
    ['progress', 'create put PUT complete abort'], ['complete 201', 'create put PUT complete abort'],
  ];
  for (const [failure, expected] of cases) {
    await t.test(failure, async sub => {
      fs.writeFileSync(filePath, 'abc');
      const actions: string[] = [];
      const controls: unknown[] = [];
      sub.mock.method(globalThis, 'fetch', async (target: string, init: RequestInit) => {
        if (init.method === 'PUT') {
          actions.push('PUT');
          if (failure === 'transport') throw new Error(`${url} ${authHeader}`);
          if (failure === 'timeout') return new Promise<Response>((_, reject) => {
            init.signal!.addEventListener('abort', () => reject(new Error(url)), { once: true });
          });
          if (failure !== 'early') for await (const _ of init.body as any) { /* drain */ }
          return new Response(url, { status: failure === 'redirect' ? 307 : 200,
            headers: { etag: failure === 'wrong etag' ? '0'.repeat(32) : etag } });
        }
        const payload = JSON.parse(String(init.body));
        actions.push(payload.action);
        const headers = new Headers(init.headers);
        controls.push([target, init.method, init.redirect, headers.get('authorization'), headers.get('x-catsco-topic'),
          init.signal?.aborted, payload.action === 'abort' ? payload : undefined]);
        if (payload.action === 'create') {
          if (failure === 'create 503') return new Response(url, { status: 503 });
          return Response.json({ id: failure === 'invalid id' ? id.toUpperCase() : id });
        }
        if (payload.action === 'put') {
          if (failure === 'changed') fs.appendFileSync(filePath, 'd');
          if (failure === 'bad json') return new Response(`${url} ${authHeader}`);
          return Response.json({ url: failure === 'http' ? url.replace('https:', 'http:') : url },
            { status: failure === 'put 202' ? 202 : 200 });
        }
        if (payload.action === 'abort') throw new Error(`${url} ${authHeader}`);
        const fields = failure === 'signature' ? { url } : failure === 'wrong size' ? { size: 2 }
          : failure === 'progress' ? { next_offset_bytes: 3 } : {};
        return Response.json({ ...success, ...fields }, { status: failure === 'complete 201' ? 201 : 200 });
      });
      await assert.rejects(uploadDirectChatFile({ httpBaseUrl, authHeader, topic, filePath, stat: fs.statSync(filePath),
        timeoutMs: failure === 'timeout' ? 100 : 5000 }), (err: Error) => {
        assert.doesNotMatch(String(err.stack), /storage\.example|secret|sig=/);
        assert.equal(err.cause, undefined);
        if (failure === 'timeout') assert.match(err.message, /超时/);
        if (failure === 'create 503') assert.match(err.message, /503/);
        return true;
      });
      assert.equal(actions.join(' '), expected);
      assert.deepEqual(controls, actions.filter(action => action !== 'PUT').map(action => [
        `${httpBaseUrl}/api/chat-files/direct`, 'POST', 'error', authHeader, topic, false,
        action === 'abort' ? { action, id } : undefined,
      ]));
    });
  }
});

test('local upload returns only a valid server sha256 and rejects a malformed digest', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cats-upload-sha-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'result.txt');
  fs.writeFileSync(file, 'abc');
  const sha = 'a'.repeat(64);
  const bot = new CatsClient({ serverUrl: 'wss://platform.example', httpBaseUrl: 'https://platform.example', apiKey: 'synthetic' });
  t.mock.method(Logger, 'info', () => {});
  t.mock.method(globalThis, 'fetch', async () => Response.json({ url: '/uploads/files/result.txt', name: 'result.txt', size: 3, sha256: sha }));
  assert.deepEqual(await bot.uploadFile(file), { url: '/uploads/files/result.txt', name: 'result.txt', size: 3, sha256: sha });
  t.mock.method(globalThis, 'fetch', async () => Response.json({ url: '/uploads/files/result.txt', name: 'result.txt', size: 3, sha256: 'bad' }));
  await assert.rejects(bot.uploadFile(file), /上传结果无效/);
});