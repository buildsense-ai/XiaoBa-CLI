import * as crypto from 'crypto';
import * as fs from 'fs';
import * as path from 'path';
import { Readable } from 'stream';
import { Logger } from '../utils/logger';
import { uploadDirectChatFile } from './chat-file-direct';
export { downloadMessage } from './chat-file-direct';

export type CatsUploadType = 'image' | 'file';

export const CHAT_ATTACHMENT_MAX = 2 * 1024 ** 3;
export const DELIVERY_MAX = 16 * 1024 ** 3;

export interface UploadResult {
  delivery?: 'chat_link';
  url: string;
  name: string;
  size: number;
  sha256?: string;
}

const MIME_BY_EXT: Record<string, string> = {
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.png': 'image/png',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.bmp': 'image/bmp',
  '.svg': 'image/svg+xml',
};

const IMAGE_EXTS = new Set(['.png', '.jpg', '.jpeg', '.gif', '.webp', '.bmp', '.svg']);

function limitLogText(value: string, maxLength = 500): string {
  return value.length > maxLength ? `${value.slice(0, maxLength)}...` : value;
}

function multipartSafeFilename(filename: string): string {
  return filename.replace(/[\r\n"]/g, '_');
}

function uploadSHA256(value: unknown): string | undefined {
  return typeof value === 'string' && /^[a-f0-9]{64}$/.test(value) ? value : undefined;
}

// Bound stalls (including waiting for the response), not time spent making progress.
const UPLOAD_IDLE_MS = 5 * 60_000;
// This bounds an individual HTTP request, not the size of the attachment.
const RAW_CHUNK_BYTES = 256 * 1024 ** 2;

export function isCatsImageFileName(fileName: string): boolean {
  return IMAGE_EXTS.has(path.extname(fileName).toLowerCase());
}

export function inferCatsUploadType(fileName: string): CatsUploadType {
  return isCatsImageFileName(fileName) ? 'image' : 'file';
}

// Match only explicit upload responses, never unconfirmed chat publication errors.
export function catsUploadRejection(error: unknown): 'type' | 'size' | undefined {
  if (!(error instanceof Error)) return undefined;
  const status = (error as Error & { status?: number }).status;
  const match = /^Upload failed: (?:Upload failed: )?(400|413) - ([\s\S]*)$/.exec(error.message);
  if (!match || status !== Number(match[1])) return undefined;
  if (status === 413) return 'size';
  try {
    const reason = JSON.parse(match[2])?.error;
    if (reason === 'file type not allowed' || reason === 'invalid image type') return 'type';
  } catch { /* Unrecognized response: do not retry. */ }
  return undefined;
}

export async function uploadCatsLocalFile(options: {
  httpBaseUrl: string;
  filePath: string;
  type?: CatsUploadType;
  authHeader: string;
  timeoutMs?: number;
  chatTopic?: string;
}): Promise<UploadResult> {
  const resolvedPath = path.resolve(options.filePath);
  const stat = fs.statSync(resolvedPath);
  if (!stat.isFile()) {
    throw new Error(`不是可上传的文件: ${resolvedPath}`);
  }

  const httpBaseUrl = options.httpBaseUrl.replace(/\/$/, '');
  const uploadType = options.type || inferCatsUploadType(resolvedPath);
  if (stat.size > DELIVERY_MAX) throw new Error('文件超过 16 GiB 交付上限');
  if (stat.size > CHAT_ATTACHMENT_MAX) {
    if (!options.chatTopic) throw new Error('大文件必须通过原会话的下载链接交付');
    return uploadDirectChatFile({
      httpBaseUrl, filePath: resolvedPath, stat, authHeader: options.authHeader,
      topic: options.chatTopic, timeoutMs: options.timeoutMs || UPLOAD_IDLE_MS,
    });
  }
  const url = `${httpBaseUrl}/api/upload?type=${uploadType}`;
  const filename = path.basename(resolvedPath);
  const mimeType = MIME_BY_EXT[path.extname(filename).toLowerCase()] || 'application/octet-stream';
  const boundary = `----CatsCoFormBoundary${crypto.randomBytes(16).toString('hex')}`;
  const head = Buffer.from(
    `--${boundary}\r\n` +
    `Content-Disposition: form-data; name="file"; filename="${multipartSafeFilename(filename)}"\r\n` +
    `Content-Type: ${mimeType}\r\n\r\n`,
  );
  const tail = Buffer.from(`\r\n--${boundary}--\r\n`);
  const contentLength = head.length + stat.size + tail.length;

  if (!Number.isSafeInteger(contentLength)) throw new Error('上传文件长度无效');
  const file = await fs.promises.open(resolvedPath, 'r');
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(new Error('文件上传超时')), options.timeoutMs || UPLOAD_IDLE_MS);
  timer.unref();
  const chunked = uploadType === 'file' && !isCatsImageFileName(filename) && stat.size > RAW_CHUNK_BYTES;
  let readOffset = 0;
  async function* requestBody(end: number) {
    if (!chunked) yield head;
    let remaining = end - readOffset;
    while (remaining > 0) {
      const chunk = Buffer.allocUnsafe(Math.min(remaining, 256 * 1024));
      const { bytesRead } = await file.read(chunk);
      if (!bytesRead) throw new Error('上传期间文件长度发生变化');
      remaining -= bytesRead;
      readOffset += bytesRead;
      if (!options.timeoutMs) timer.refresh();
      yield chunk.subarray(0, bytesRead);
    }
    if (!chunked) yield tail;
  }

  try {
    const opened = await file.stat();
    if (!opened.isFile() || opened.dev !== stat.dev || opened.ino !== stat.ino || opened.size !== stat.size) {
      throw new Error('待上传文件已变更');
    }
    Logger.info(`[CatsCompany] 开始上传文件: ${filename}, type=${uploadType}, size=${stat.size} bytes, mime=${mimeType}`);

    let uploadId: string | undefined;
    let start = 0;
    for (;;) {
      const end = chunked ? Math.min(start + RAW_CHUNK_BYTES, stat.size) : stat.size;
      const headers: Record<string, string> = { Authorization: options.authHeader };
      if (chunked) {
        headers['Content-Type'] = mimeType;
        headers['Content-Length'] = String(end - start);
        headers['Content-Range'] = `bytes ${start}-${end - 1}/${stat.size}`;
        headers['X-CatsCo-File-Name'] = encodeURIComponent(filename);
        // Legacy raw handlers check the *whole* length before persisting, so
        // they must never receive a first part labelled as a complete file.
        headers['X-CatsCo-File-Size'] = String(stat.size);
        if (uploadId) headers['X-CatsCo-Upload-Id'] = uploadId;
      } else {
        headers['Content-Type'] = `multipart/form-data; boundary=${boundary}`;
        headers['Content-Length'] = String(contentLength);
      }
      const body = Readable.from(requestBody(end), { highWaterMark: 1 });
      try {
        // Node fetch can tee the entire streaming body for redirect replay.
        const init: RequestInit & { duplex: 'half' } = {
          method: 'POST', redirect: 'error', headers, body: body as any, duplex: 'half', signal: controller.signal,
        };
        const res = await fetch(chunked ? `${url}&raw=1` : url, init);
        if (!res.ok) {
          const text = limitLogText(await res.text());
          // Only an explicit initial type rejection may trigger ECS ZIP fallback.
          if (start && res.status !== 413) throw new Error(`分块上传中断 (${res.status})，请核对服务端上传状态`);
          throw Object.assign(new Error(`Upload failed: ${res.status} - ${text}`), { status: res.status });
        }
        const result = await res.json() as UploadResult & { upload_id?: string; next_offset_bytes?: number; type?: string };
        if (chunked) {
          const current = await file.stat();
          if (readOffset !== end || current.size !== stat.size || current.mtimeMs !== opened.mtimeMs) {
            throw new Error('分块传输未完成或文件已变更');
          }
          if (end < stat.size) {
            const id = result?.upload_id;
            if (res.status !== 202 || typeof id !== 'string' || !/^[a-f0-9]{32}$/.test(id)
              || (uploadId && uploadId !== id) || result.next_offset_bytes !== end || result.url !== undefined) {
              throw new Error('分块上传进度不匹配，请确认服务端支持大文件上传');
            }
            uploadId = id;
            start = end;
            continue;
          }
          if (result?.name !== filename || result.size !== stat.size || result.type !== 'file'
            || result.upload_id !== undefined || result.next_offset_bytes !== undefined) {
            throw new Error('服务端未确认完整文件，请核对上传状态');
          }
        }
        if (res.status !== 200 || typeof result?.url !== 'string' || !result.url.trim()) {
          throw new Error('附件上传结果无效');
        }
        const sha256 = uploadSHA256(result.sha256);
        if (result.sha256 !== undefined && !sha256) throw new Error('附件上传结果无效');
        Logger.info(`[CatsCompany] 上传成功: ${result.name || filename}, size=${result.size || stat.size} bytes`);
        return {
          url: result.url,
          name: result.name || filename,
          size: result.size || stat.size,
          ...(sha256 ? { sha256 } : {}),
        };
      } finally {
        body.destroy();
      }
    }
  } catch (err: any) {
    Logger.error(`[CatsCompany] 上传异常: ${err.message || 'unknown error'}`);
    const error = new Error(`Upload failed: ${err.message || 'unknown error'}`);
    (error as any).status = err.status;
    throw error;
  } finally {
    clearTimeout(timer);
    await file.close();
  }
}
