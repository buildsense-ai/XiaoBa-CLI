import { createHash } from 'crypto';
import { promises as fs, Stats } from 'fs';
import { basename } from 'path';
import { Readable } from 'stream';
import type { UploadResult } from './upload';

const PART_BYTES = 128 * 1024 ** 2;
const BLOCK_BYTES = 256 * 1024;

// Only a CatsCo access ticket belongs in chat, never a storage signature.
export function downloadMessage(link: unknown): string {
  if (typeof link !== 'string' || !/^https:\/\/[a-zA-Z0-9.-]+(?::[0-9]+)?\/api\/chat-download\/[A-Za-z0-9_-]{32,2048}$/.test(link)) {
    throw new Error('未收到有效的会话下载链接，已停止发送');
  }
  return `大文件下载（请使用原会话账号，24 小时内有效）：\n${link}`;
}

// Never propagate transport/JSON exceptions: even their messages can contain a signed URL or credentials.
class DirectError extends Error {}

async function controlResult(response: Response): Promise<Record<string, unknown>> {
  if (response.status !== 200 || !response.body) {
    await response.body?.cancel();
    throw new DirectError(`私有 ZOS 大文件上传失败 (${response.status})`);
  }
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let length = 0;
  for (;;) {
    const { value, done } = await reader.read();
    if (done) break;
    length += value.length;
    if (length > 64 * 1024) {
      await reader.cancel();
      throw new DirectError('大文件上传响应过长');
    }
    chunks.push(value);
  }
  return JSON.parse(Buffer.concat(chunks).toString('utf8'));
}

export async function uploadDirectChatFile(options: {
  httpBaseUrl: string;
  authHeader: string;
  topic: string;
  filePath: string;
  stat: Stats;
  timeoutMs: number;
}): Promise<UploadResult> {
  const { filePath, stat, timeoutMs } = options;
  const name = basename(filePath);
  const { size } = stat;
  const file = await fs.open(filePath, 'r');
  const controller = new AbortController();
  const { signal } = controller;
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  let id: string | undefined;

  async function checkFile() {
    for (const current of [await file.stat(), await fs.stat(filePath)]) {
      if (!current.isFile() || current.dev !== stat.dev || current.ino !== stat.ino || current.size !== size
        || current.mtimeMs !== stat.mtimeMs || current.ctimeMs !== stat.ctimeMs) {
        throw new DirectError('待上传文件已变更');
      }
    }
    signal.throwIfAborted();
  }

  function post(payload: object, requestSignal = signal) {
    return fetch(`${options.httpBaseUrl}/api/chat-files/direct`, {
      method: 'POST', redirect: 'error', signal: requestSignal,
      headers: { Authorization: options.authHeader, 'X-CatsCo-Topic': options.topic, 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    });
  }

  // Read from the same handle twice, with explicit offsets. Hashing is progress too, even before create.
  async function* blocks(start: number, length: number) {
    const end = start + length;
    while (start < end) {
      const buffer = Buffer.allocUnsafe(Math.min(BLOCK_BYTES, end - start));
      const { bytesRead } = await file.read(buffer, 0, buffer.length, start);
      signal.throwIfAborted();
      if (!bytesRead) throw new DirectError('上传期间文件长度发生变化');
      start += bytesRead;
      timer.refresh();
      yield buffer.subarray(0, bytesRead);
    }
  }

  async function put(url: unknown, start: number, digest: string) {
    if (typeof url !== 'string' || !/^https:\/\/[^/]/i.test(url) || /[\s\\#]/.test(url)) {
      throw new DirectError('无效的 ZOS 上传地址');
    }
    const target = new URL(url);
    if (target.username || target.password) throw new DirectError('无效的 ZOS 上传地址');
    const length = Math.min(PART_BYTES, size - start);
    const md5 = digest.slice(0, 32);
    const sha256 = createHash('sha256');
    let read = 0;
    async function* bodyBytes() {
      for await (const block of blocks(start, length)) {
        read += block.length;
        sha256.update(block);
        yield block;
      }
    }
    const body = Readable.from(bodyBytes(), { highWaterMark: 1 });
    try {
      const init: RequestInit & { duplex: 'half' } = {
        method: 'PUT', redirect: 'error', credentials: 'omit', signal,
        headers: { 'Content-Length': String(length), 'Content-MD5': Buffer.from(md5, 'hex').toString('base64') },
        body: body as any, duplex: 'half',
      };
      const res = await fetch(url, init);
      await res.body?.cancel();
      if (res.status !== 200) throw new DirectError(`私有 ZOS 分片上传失败 (${res.status})`);
      const etag = res.headers.get('etag')?.toLowerCase();
      if (etag !== md5 && etag !== `"${md5}"`) throw new DirectError('ZOS 分片 ETag 校验失败');
      if (read !== length || sha256.digest('hex') !== digest.slice(32)) throw new DirectError('分片传输未完成或文件已变更');
    } finally {
      body.destroy();
    }
  }

  try {
    await checkFile();
    const digests: string[] = [];
    for (let start = 0; start < size; start += PART_BYTES) {
      const md5 = createHash('md5');
      const sha256 = createHash('sha256');
      for await (const block of blocks(start, Math.min(PART_BYTES, size - start))) {
        md5.update(block);
        sha256.update(block);
      }
      digests.push(md5.digest('hex') + sha256.digest('hex'));
    }
    await checkFile();
    const created = await controlResult(await post({ action: 'create', name, size, digests }));
    if (typeof created?.id !== 'string' || !/^[a-f0-9]{32}$/.test(created.id)) throw new DirectError('大文件上传会话无效');
    id = created.id;
    for (const [index, digest] of digests.entries()) {
      timer.refresh();
      const part = await controlResult(await post({ action: 'put', id, part: index + 1 }));
      await checkFile();
      timer.refresh();
      await put(part?.url, index * PART_BYTES, digest);
      await checkFile();
    }
    timer.refresh();
    const result = await controlResult(await post({ action: 'complete', id }));
    await checkFile();
    if (result?.type !== 'chat_link' || result.name !== name || result.size !== size || typeof result.url !== 'string'
      || result.upload_id !== undefined || result.next_offset_bytes !== undefined) {
      throw new DirectError('服务端未确认完整文件，请核对上传状态');
    }
    downloadMessage(result.url);
    return { url: result.url, size, name, delivery: 'chat_link' };
  } catch (err) {
    clearTimeout(timer);
    if (id) {
      try {
        const res = await post({ action: 'abort', id }, AbortSignal.timeout(Math.min(timeoutMs, 10_000)));
        await res.body?.cancel();
      } catch { /* Best effort, including after the upload signal timed out. */ }
    }
    if (signal.aborted) throw new Error('大文件上传超时');
    if (err instanceof DirectError) throw err;
    throw new Error('私有 ZOS 大文件上传失败，未发送附件');
  } finally {
    clearTimeout(timer);
    await file.close();
  }
}
