import * as crypto from 'crypto';
import * as fs from 'fs';
import * as path from 'path';
import { Readable } from 'stream';
import { Logger } from '../utils/logger';

export type CatsUploadType = 'image' | 'file';

export interface UploadResult {
  url: string;
  name: string;
  size: number;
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

// Bound stalls (including waiting for the response), not time spent making progress.
const UPLOAD_IDLE_MS = 5 * 60_000;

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
}): Promise<UploadResult> {
  const resolvedPath = path.resolve(options.filePath);
  const stat = fs.statSync(resolvedPath);
  if (!stat.isFile()) {
    throw new Error(`不是可上传的文件: ${resolvedPath}`);
  }

  const httpBaseUrl = options.httpBaseUrl.replace(/\/$/, '');
  const uploadType = options.type || inferCatsUploadType(resolvedPath);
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
  async function* multipartBody() {
    yield head;
    // Pin the opened file and never stream appended bytes beyond the advertised length.
    let remaining = stat.size;
    while (remaining > 0) {
      const chunk = Buffer.allocUnsafe(Math.min(remaining, 256 * 1024));
      const { bytesRead } = await file.read(chunk);
      if (!bytesRead) throw new Error('上传期间文件长度发生变化');
      remaining -= bytesRead;
      if (!options.timeoutMs) timer.refresh();
      yield chunk.subarray(0, bytesRead);
    }
    yield tail;
  }
  const body = Readable.from(multipartBody(), { highWaterMark: 1 });

  try {
    const opened = await file.stat();
    if (!opened.isFile() || opened.dev !== stat.dev || opened.ino !== stat.ino || opened.size !== stat.size) {
      throw new Error('待上传文件已变更');
    }
    Logger.info(`[CatsCompany] 开始上传文件: ${filename}, type=${uploadType}, size=${stat.size} bytes, mime=${mimeType}`);

    const requestInit: RequestInit & { duplex?: 'half' } = {
      method: 'POST',
      // Node fetch can tee the entire streaming body for redirect replay. Keep the
      // authenticated file on the configured endpoint and do not buffer a copy.
      redirect: 'error',
      headers: {
        Authorization: options.authHeader,
        'Content-Type': `multipart/form-data; boundary=${boundary}`,
        'Content-Length': String(contentLength),
      },
      body: body as any,
      duplex: 'half',
      signal: controller.signal,
    };
    const res = await fetch(url, requestInit);

    if (!res.ok) {
      const errorText = await res.text();
      Logger.error(`[CatsCompany] 上传失败: status=${res.status}, body=${limitLogText(errorText)}`);
      const error = new Error(`Upload failed: ${res.status} - ${errorText}`);
      (error as any).status = res.status;
      throw error;
    }

    const result = await res.json() as UploadResult;
    Logger.info(`[CatsCompany] 上传成功: ${result.name || filename}, size=${result.size || stat.size} bytes`);
    return {
      url: result.url,
      name: result.name || filename,
      size: result.size || stat.size,
    };
  } catch (err: any) {
    Logger.error(`[CatsCompany] 上传异常: ${err.message || 'unknown error'}`);
    const error = new Error(`Upload failed: ${err.message || 'unknown error'}`);
    (error as any).status = err.status;
    throw error;
  } finally {
    clearTimeout(timer);
    body.destroy();
    await file.close();
  }
}
