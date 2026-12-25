import { test } from 'node:test';
import * as assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { ecsZipSize } from '../src/catscompany/ecs-artifact-zip';
import { basename, dirname } from 'node:path';
import { buffer } from 'node:stream/consumers';
import * as yauzl from 'yauzl';
import { uploadCatsLocalFile } from '../src/catscompany/upload';
import { Logger } from '../src/utils/logger';
import { checkEcsReceiptCall, deliverEcsArtifact, withEcsReceipt } from '../src/catscompany/ecs-receipt-turn';
import type { McpBridgeClient } from '../src/mcp/mcp-tool-bridge';

const args = { mode: 'ecs', action: 'get_artifact', quote_id: 'q', job_id: 'j', artifact_id: 'f', deliver_to_chat: true };
const binding = { quoteId: 'q', jobId: 'j', machineIndex: 0, sessionKey: 's', topic: 't', isCurrent: () => true,
  channel: { chatId: 't', reply: async () => {}, sendFile: async () => {} } };

test('ECS receipt scope expires for detached calls and cannot cross sessions, topics, jobs or machines', async () => {
  const allowed = (overrides = {}, session = 's', topic = 't') => checkEcsReceiptCall('catsco_compute', { ...args, ...overrides }, session, topic);
  assert.equal(allowed(), false);
  let detached!: Promise<boolean>;
  await withEcsReceipt(binding, async () => {
    assert.equal(allowed(), true);
    assert.equal(allowed({}, 'wrong'), false);
    assert.equal(allowed({}, 's', 'wrong'), false);
    for (const invalid of [{ machine_index: 1 }, { job_id: 'other' }, { quote_id: 'other' }, { mode: 'slurm' }]) assert.equal(allowed(invalid), false);
    detached = new Promise(resolve => setImmediate(() => resolve(allowed())));
  });
  assert.equal(await detached, false);
  assert.equal(checkEcsReceiptCall('catsco_compute', { mode: 'slurm', action: 'confirm' }), true);
});

test('ECS receipt turn can follow up jobs it launched without gaining unrelated job access', async () => {
  const allowed = (overrides = {}) => checkEcsReceiptCall('catsco_compute', {
    mode: 'ecs', action: 'exec_status', quote_id: 'q', job_id: 'other', ...overrides,
  }, 's', 't');
  let detached!: Promise<boolean>;
  await withEcsReceipt(binding, async () => {
    assert.equal(allowed(), false);
    assert.equal(allowed({ action: 'exec', job_id: 'deliver01', background: true, command: 'true' }), true);
    for (const action of ['exec_status', 'exec_logs', 'list_artifacts', 'get_artifact']) {
      assert.equal(allowed({ action, job_id: 'deliver01', artifact_id: 'f' }), true);
    }
    assert.equal(allowed({ action: 'collect', job_id: 'deliver01', result_dirs: ['/out'] }), true);
    assert.equal(allowed({ action: 'get_artifact', job_id: 'deliver01', artifact_id: 'f', deliver_to_chat: true }), false);
    assert.equal(allowed({ action: 'exec_status', job_id: 'other' }), false);
    assert.equal(allowed({ action: 'exec', job_id: 'deliver02', background: false, command: 'true' }), true);
    assert.equal(allowed({ action: 'exec_status', job_id: 'deliver02' }), false);
    assert.equal(allowed({ action: 'exec', job_id: 'deliver03', background: true, command: 'true', machine_index: 1 }), false);
    assert.equal(allowed({ action: 'exec_status', job_id: 'deliver03' }), false);
    detached = new Promise(resolve => setImmediate(() => resolve(allowed({ job_id: 'deliver01' }))));
  });
  assert.equal(await detached, false);
});

const sha = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');

async function deliver(bytes: Buffer, options: {
  name?: string;
  request?: Record<string, unknown>;
  change?: (offset: number) => Record<string, unknown>;
  send?: (path: string, attempt: number) => Promise<void>;
  isCurrent?: () => boolean;
} = {}) {
  const sha256 = sha(bytes);
  const attempts: { topic: string; path: string; name: string; bytes: Buffer }[] = [];
  const offsets: number[] = [];
  const client: McpBridgeClient = { close: async () => {}, listTools: async () => [], callTool: async (_, request) => {
    const offset = Number(request.offset_bytes);
    offsets.push(offset);
    const next = offset + 1024 * 1024;
    return { isError: false, contentText: '', structured: { artifact_id: 'f', size: bytes.length, sha256, name: options.name ?? 'out.bin',
      offset_bytes: offset, content_base64: bytes.subarray(offset, next).toString('base64'),
      next_offset_bytes: next < bytes.length ? next : undefined, ...options.change?.(offset) } };
  } };
  const channel = { ...binding.channel, sendFile: async (topic: string, path: string, name: string) => {
    attempts.push({ topic, path, name, bytes: readFileSync(path) });
    await options.send?.(path, attempts.length);
  } };
  const result = await withEcsReceipt({ ...binding, channel, isCurrent: options.isCurrent ?? binding.isCurrent },
    () => deliverEcsArtifact(client, { ...args, ...options.request }));
  for (const { topic, path, name } of attempts) {
    assert.equal(topic, binding.topic);
    assert.equal(basename(path), name);
    assert.equal(existsSync(dirname(path)), false);
  }
  if (!result.ok) {
    assert.equal(result.retryable, false);
    assert.doesNotMatch(JSON.stringify(result), /secret|ecs-result-|content_base64/);
  }
  return { attempts, offsets, error: result.ok ? undefined : result.errorCode,
    content: result.ok ? JSON.parse(String(result.content)) : undefined };
}

function unzip(bytes: Buffer) {
  return new Promise<{ entry: yauzl.Entry; bytes: Buffer }>((resolve, reject) => {
    yauzl.fromBuffer(bytes, { lazyEntries: true, strictFileNames: true }, (err, zip) => {
      if (err) return reject(err);
      if (zip.entryCount !== 1) return reject(new Error('Expected one entry'));
      zip.on('error', reject);
      zip.once('entry', (entry: yauzl.Entry) => zip.openReadStream(entry, (err, stream) => {
        if (err) return reject(err);
        buffer(stream).then(bytes => resolve({ entry, bytes }), reject).finally(() => zip.close());
      }));
      zip.readEntry();
    });
  });
}

const rejected = (reason = 'file type not allowed', status = 400) =>
  Object.assign(new Error(`Upload failed: Upload failed: ${status} - ${JSON.stringify({ error: reason })}`), { status });

test('ECS delivery requires the exact job, machine, action and explicit opt-in before reading', async () => {
  for (const request of [{ deliver_to_chat: false }, { deliver_to_chat: 'true' }, { mode: 'slurm' },
    { action: 'get_file' }, { machine_index: 1 }, { quote_id: 'other' }, { job_id: 'other' }]) {
    const { error, offsets } = await deliver(Buffer.alloc(0), { request });
    assert.equal(error, 'ecs_receipt_scope');
    assert.deepEqual(offsets, []);
  }
});

test('ECS sends accepted attachments unchanged, including newly supported extensions', async () => {
  for (const [name, bytes] of [['空.txt', Buffer.alloc(0)], ['data.bin', Buffer.alloc(1024 * 1024 + 9, 42)]] as const) {
    const { attempts, content } = await deliver(bytes, { name });
    assert.deepEqual(content, { delivered: true, name, size: bytes.length, sha256: sha(bytes) });
    assert.equal(attempts.length, 1);
    assert.equal(attempts[0].name, name);
    assert.deepEqual(attempts[0].bytes, bytes);
  }
});

test('actual Cats upload rejection yields one lossless Unicode ZIP without fetching any chunk twice', async t => {
  const name = '实验 结果🧪.npy';
  const bytes = Buffer.alloc(1024 * 1024 + 9, 0xff);
  t.mock.method(Logger, 'info', () => {});
  t.mock.method(Logger, 'error', () => {});
  let uploads = 0;
  t.mock.method(globalThis, 'fetch', async (_url: string, init: { body: NodeJS.ReadableStream }) => {
    await buffer(init.body);
    uploads++;
    return uploads === 1 ? Response.json({ error: 'file type not allowed' }, { status: 400 })
      : Response.json({ name: `${name}.zip`, url: '/uploads/files/result.zip?token=secret' });
  });
  const { attempts, content, offsets } = await deliver(bytes, { name, send: async filePath => {
    await uploadCatsLocalFile({ filePath, authHeader: 'secret', httpBaseUrl: 'https://platform.example' });
  } });
  assert.deepEqual(offsets, [0, 1024 * 1024]);
  assert.equal(uploads, 2);
  assert.deepEqual(attempts.map(a => a.name), [name, `${name}.zip`]);
  assert.deepEqual(attempts[0].bytes, bytes);
  const archive = attempts[1].bytes;
  const unpacked = await unzip(archive);
  assert.equal(unpacked.entry.fileName, name);
  assert.deepEqual(unpacked.bytes, bytes);
  assert.deepEqual(content, { delivered: true, name, size: bytes.length, sha256: sha(unpacked.bytes),
    packaging: 'zip', reason: 'unsupported_file_type', attachment: { name: `${name}.zip`, size: archive.length, sha256: sha(archive) } });
});

test('ZIP supports empty files, image type rejection and standard CRC-32', async () => {
  for (const bytes of [Buffer.alloc(0), Buffer.from('123456789')]) {
    const { attempts, content } = await deliver(bytes, { name: 'diagram.svg', send: async (_, attempt) => {
      if (attempt === 1) throw rejected('invalid image type');
    } });
    assert.equal(content.packaging, 'zip');
    const unpacked = await unzip(attempts[1].bytes);
    assert.equal(unpacked.entry.crc32, bytes.length ? 0xcbf43926 : 0);
    assert.deepEqual(unpacked.bytes, bytes);
  }
});

test('ECS keeps 2 GiB as an attachment and rejects oversized unsigned results', async () => {
  const size = 2 * 1024 ** 3;
  const first = Buffer.alloc(1024 ** 2);
  const interrupted = await deliver(first, { change: offset => ({ size, next_offset_bytes: offset ? 1 : first.length }) });
  assert.deepEqual(interrupted.offsets, [0, first.length]);
  assert.equal(interrupted.error, 'ecs_artifact_read_failed');
  assert.deepEqual(interrupted.attempts, []);
  const noSpace = await deliver(first, { change: () => ({ size: Number.MAX_SAFE_INTEGER }) });
  assert.equal(noSpace.error, 'ecs_link_failed');
  assert.deepEqual(noSpace.attempts, []);
});

test('ZIP64 starts at the reserved directory offset, including UTF-8 filename bytes', () => {
  const name = '结果.npy';
  const bytes = Buffer.byteLength(name);
  const boundary = 0xffffffff - 30 - bytes;
  assert.equal(ecsZipSize(name, boundary - 1), boundary - 1 + 98 + 2 * bytes);
  for (const size of [boundary, 0xffffffff, 2 ** 32, 16 * 1024 ** 3]) {
    assert.equal(ecsZipSize(name, size), size + 214 + 2 * bytes);
  }
  for (const size of [-1, 1.5, Number.MAX_SAFE_INTEGER]) assert.equal(ecsZipSize(name, size), undefined);
});

// Opt in for the real disk and loopback transfer; the default suite only needs two chunks.
for (const zip64 of [false, true]) test(`ECS streams ${zip64 ? 'a ZIP fallback below 2 GiB' : 'a 2 GiB artifact'} on loopback`, {
  skip: process.env.XIAOBA_TEST_LARGE_UPLOAD !== '1',
}, async t => {
  const originalSize = zip64 ? 257 * 1024 ** 2 : 2 * 1024 ** 3;
  const block = Buffer.alloc(1024 ** 2, 42);
  const content_base64 = block.toString('base64');
  const hash = createHash('sha256');
  for (let n = 0; n < originalSize; n += block.length) hash.update(block);
  const sha256 = hash.digest('hex');
  const originalName = zip64 ? '结果 + 100%.npy' : '结果 + 100%.csv';
  const name = zip64 ? `${originalName}.zip` : originalName;
  const size = zip64 ? ecsZipSize(originalName, originalSize)! : originalSize;
  let offset = 0;
  const client: McpBridgeClient = { close: async () => {}, listTools: async () => [], callTool: async (_, request) => {
    assert.equal(request.offset_bytes, offset);
    assert.equal(request.max_bytes, block.length);
    const offset_bytes = offset;
    offset += block.length;
    return { isError: false, contentText: '', structured: { artifact_id: 'f', size: originalSize, sha256, name: originalName, offset_bytes,
      content_base64, next_offset_bytes: offset < originalSize ? offset : undefined } };
  } };
  const upload_id = 'ab'.repeat(16);
  const digest = createHash('sha256');
  let requests = 0;
  let received = 0;
  const server = createServer((req, res) => {
    const length = Number(req.headers['content-length']);
    const end = received + length;
    assert.equal(req.method, 'POST');
    assert.equal(req.url, '/api/upload?type=file&raw=1');
    assert.equal(req.headers.authorization, 'synthetic');
    assert.equal(req.headers['content-type'], 'application/octet-stream');
    assert.equal(req.headers['x-catsco-file-size'], String(size));
    assert.equal(req.headers['x-catsco-file-name'], encodeURIComponent(name));
    assert.equal(req.headers['x-catsco-upload-id'], requests++ ? upload_id : undefined);
    assert.ok(length > 0 && length <= 256 * 1024 ** 2 && end <= size);
    assert.equal(req.headers['content-range'], `bytes ${received}-${end - 1}/${size}`);
    req.on('data', chunk => { received += chunk.length; digest.update(chunk); });
    req.on('end', () => {
      assert.equal(received, end);
      res.statusCode = received < size ? 202 : 200;
      res.end(JSON.stringify(received < size ? { upload_id, next_offset_bytes: end }
        : { name, size, type: 'file', url: `/uploads/files/${encodeURIComponent(name)}` }));
    });
  });
  server.listen(0, '127.0.0.1');
  t.after(() => server.close());
  await once(server, 'listening');
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  const httpBaseUrl = `http://127.0.0.1:${address.port}`;
  let staged = '';
  let attempts = 0;
  const channel = { ...binding.channel, sendFile: async (_topic: string, filePath: string) => {
    staged = dirname(filePath);
    if (++attempts === 1 && zip64) throw rejected();
    if (zip64) {
      // Read through an independent ZIP implementation, never buffering the payload.
      const zip = await new Promise<yauzl.ZipFile>((resolve, reject) => {
        yauzl.open(filePath, { lazyEntries: true }, (err, archive) => err ? reject(err) : resolve(archive));
      });
      try {
        const next = once(zip, 'entry');
        zip.readEntry();
        const [entry] = await next;
        assert.equal(zip.entryCount, 1);
        assert.equal(entry.fileName, originalName);
        assert.equal(entry.uncompressedSize, originalSize);
        const stream = await new Promise<NodeJS.ReadableStream>((resolve, reject) => {
          zip.openReadStream(entry, (err, input) => err ? reject(err) : resolve(input));
        });
        const unpacked = createHash('sha256');
        for await (const chunk of stream) unpacked.update(chunk);
        assert.equal(unpacked.digest('hex'), sha256);
      } finally { zip.close(); }
    }
    await uploadCatsLocalFile({ filePath, httpBaseUrl, authHeader: 'synthetic' });
  } };
  const result = await withEcsReceipt({ ...binding, channel }, () => deliverEcsArtifact(client, args));
  assert.ok(result.ok, JSON.stringify(result));
  const content = JSON.parse(String(result.content));
  assert.equal(attempts, zip64 ? 2 : 1);
  assert.equal(content.delivered, true);
  assert.equal(content.sha256, sha256);
  assert.equal(offset, originalSize);
  assert.equal(received, size);
  assert.deepEqual(content.attachment ?? content, { ...(!zip64 && { delivered: true }), name, size, sha256: digest.digest('hex') });
  assert.equal(existsSync(staged), false);
  const { maxRSS } = process.resourceUsage();
  t.diagnostic(`chunks=${offset / block.length}, requests=${requests}, bytes=${received}, peak RSS=${maxRSS} KiB`);
  assert.ok(maxRSS < 512 * 1024);
});

test('ECS stops on 413 on the original or ZIP upload without retrying', async () => {
  for (const rejectAt of [1, 2]) {
    const result = await deliver(Buffer.from('42'), { send: async (_, attempt) => {
      throw attempt === rejectAt ? rejected('secret', 413) : rejected();
    } });
    assert.equal(result.error, 'ecs_chat_too_large');
    assert.equal(result.attempts.length, rejectAt);
  }
});

test('ECS rejects corrupt chunks and unsafe filenames before upload, separately from SHA-256 failures', async () => {
  for (const change of [{ size: 1 }, { size: -1 }, { offset_bytes: 1 }, { next_offset_bytes: 2 },
    { content_base64: 'NDI=!' }, { artifact_id: 'wrong' }, ...['../file', 'a\\b', 'a:b', 'x\0y', 'NUL.csv',
      'foo.', 'bad\ud800', 'x\u202ey', 'x'.repeat(256)].map(name => ({ name }))]) {
    const { error, attempts } = await deliver(Buffer.from('42'), { change: () => change });
    assert.equal(error, 'ecs_artifact_read_failed');
    assert.deepEqual(attempts, []);
  }
  for (const change of [() => ({ sha256: '0'.repeat(64) }), () => ({ content_base64: 'NDM=' })]) {
    const { error, attempts } = await deliver(Buffer.from('42'), { change });
    assert.equal(error, 'ecs_artifact_hash_mismatch');
    assert.deepEqual(attempts, []);
  }
  const broken = await deliver(Buffer.alloc(1024 * 1024 + 1), { change: offset => {
    if (offset) throw new Error('secret');
    return {};
  } });
  assert.equal(broken.error, 'ecs_artifact_read_failed');
  assert.deepEqual(broken.attempts, []);
});

test('ECS stops on cancellation during download or packaging and verifies the bytes being packed', async () => {
  let active = true;
  const cancelled = await deliver(Buffer.alloc(1024 * 1024 + 1), { isCurrent: () => active,
    change: () => { active = false; return {}; } });
  assert.equal(cancelled.error, 'ecs_delivery_cancelled');
  assert.deepEqual(cancelled.offsets, [0]);
  assert.deepEqual(cancelled.attempts, []);
  let checks = 0;
  let packing = false;
  const stopped = await deliver(Buffer.alloc(1024 * 1024), { isCurrent: () => !packing || ++checks < 3,
    send: async () => { packing = true; throw rejected(); } });
  assert.equal(stopped.error, 'ecs_delivery_cancelled');
  assert.equal(stopped.attempts.length, 1);
  const corrupt = await deliver(Buffer.from('42'), { send: async path => { writeFileSync(path, '43'); throw rejected(); } });
  assert.equal(corrupt.error, 'ecs_artifact_hash_mismatch');
  assert.equal(corrupt.attempts.length, 1);
});

test('ECS never repeats a send on ambiguous failures, authorization errors or ZIP rejection', async () => {
  for (const err of [new Error('secret: disconnected'), new Error('file type not allowed'), rejected('secret'),
    rejected('file type not allowed', 403), rejected('file type not allowed', 500)]) {
    const { attempts, error } = await deliver(Buffer.alloc(0), { send: async () => { throw err; } });
    assert.equal(error, 'ecs_chat_send_failed');
    assert.equal(attempts.length, 1);
  }
  for (const name of ['a.ZIP', 'a.npy']) {
    const { attempts, error } = await deliver(Buffer.alloc(0), { name, send: async () => { throw rejected(); } });
    assert.equal(error, 'ecs_type_unsupported');
    assert.equal(attempts.length, name === 'a.ZIP' ? 1 : 2);
  }
  const lost = await deliver(Buffer.alloc(0), { send: async (_, attempt) => {
    throw attempt === 1 ? rejected() : new Error('secret: lost acknowledgement');
  } });
  assert.equal(lost.error, 'ecs_chat_send_failed');
  assert.equal(lost.attempts.length, 2);
});

test('ECS reports packaging errors without leaking paths or sending another attachment', async () => {
  const { error, attempts } = await deliver(Buffer.from('42'), { send: async path => {
    writeFileSync(`${path}.zip`, 'secret'); // exclusive archive creation must fail
    throw rejected();
  } });
  assert.equal(error, 'ecs_zip_failed');
  assert.equal(attempts.length, 1);
});

const ticketURL = 'https://app.example/api/chat-download/' + 'a'.repeat(64);

test('ECS > 2 GiB obtains a topic-bound ticket and sends one durable link without reading bytes', async () => {
  for (const size of [2 ** 31 + 1, 3 * 1024 ** 3, 16 * 1024 ** 3]) {
    const messages: string[] = [];
    let calls = 0;
    const client = { callTool: async (_: string, request: Record<string, unknown>) => {
      calls++;
      assert.equal(request.chat_link_topic, binding.topic);
      assert.equal(request.offset_bytes, 0);
      return { structured: { artifact_id: 'f', name: 'result.bin', size, sha256: 'a'.repeat(64), chat_link: ticketURL } };
    } } as unknown as McpBridgeClient;
    const channel = { ...binding.channel, sendFile: async () => assert.fail('large attachment'),
      sendDownloadLink: async (topic: string, text: string) => { assert.equal(topic, binding.topic); messages.push(text); } };
    const result = await withEcsReceipt({ ...binding, channel }, () => deliverEcsArtifact(client, { ...args, chat_link_topic: 'foreign' }));
    assert.equal(result.ok, true);
    assert.equal(calls, 1);
    assert.equal(messages.length, 1);
    assert.ok(messages[0].endsWith(ticketURL));
    assert.ok(!JSON.stringify(result).includes(ticketURL));
  }
});

test('ECS link errors never fall back to uploading the object or publishing a storage signature', async () => {
  for (const chat_link of [undefined, 'https://example.test/file?X-Amz-Signature=secret', ticketURL]) {
    let sends = 0;
    const client = { callTool: async () => ({ structured: { artifact_id: 'f', name: 'result.bin', size: 2 ** 31 + 1,
      sha256: 'a'.repeat(64), chat_link } }) } as unknown as McpBridgeClient;
    const channel = { ...binding.channel, sendFile: async () => assert.fail('large attachment'),
      sendDownloadLink: async () => { sends++; throw Error('unconfirmed'); } };
    const result = await withEcsReceipt({ ...binding, channel }, () => deliverEcsArtifact(client, args));
    assert.equal(result.ok, false);
    assert.equal(sends, chat_link === ticketURL ? 1 : 0);
  }
});