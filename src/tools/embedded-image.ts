import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { createHash, randomUUID } from 'crypto';
import type { ContentBlock } from '../types';

/**
 * Tools such as `catsco_compute get_file` can return image bytes as a JSON
 * `content_base64` field (sometimes repeated) or as a data URL. Those payloads
 * are useful to a vision model, but as plain text they explode the context
 * window: base64 tokenizes much denser than normal English and providers count
 * it as input tokens. Keep the capability, but convert the bytes to a real
 * image file/attachment and replace the inline blob with a short path pointer.
 */

export const EMBEDDED_IMAGE_MIN_BASE64_CHARS = 4_096;
export const EMBEDDED_IMAGE_MAX_BYTES = 20 * 1024 * 1024;
export const EMBEDDED_IMAGE_MAX_COUNT = 8;

export interface EmbeddedImageAsset {
  filePath: string;
  mediaType: string;
  byteLength: number;
  extension: string;
}

export interface EmbeddedImageExtraction {
  text: string;
  assets: EmbeddedImageAsset[];
  removedChars: number;
}

export interface ExtractEmbeddedImageOptions {
  spillDir?: string;
  minBase64Chars?: number;
  maxBytes?: number;
  maxImages?: number;
}

export interface NormalizeEmbeddedImageOptions extends ExtractEmbeddedImageOptions {
  attachImages?: boolean;
  prepareImageBlock?: (filePath: string) => Promise<ContentBlock | null>;
}

export interface NormalizedEmbeddedImageContent {
  content: string | ContentBlock[];
  text: string;
  assets: EmbeddedImageAsset[];
  removedChars: number;
}

type ImageKind = { extension: string; mediaType: string };

const EMBEDDED_IMAGE_MARKER = /"content_(?:base64|Base64)"\s*:\s*"|data:image\//i;
const EMBEDDED_IMAGE_PATTERN = /"(content_base64|contentBase64)"\s*:\s*"([A-Za-z0-9+/=\r\n]+)"|data:image\/(png|jpe?g|gif|webp|bmp);base64,([A-Za-z0-9+/=\r\n]+)/gi;

export function hasEmbeddedImagePayload(content: string): boolean {
  return typeof content === 'string' && content.length > 0 && EMBEDDED_IMAGE_MARKER.test(content);
}

function detectImageKind(buffer: Buffer): ImageKind | null {
  if (buffer.length >= 8 && buffer[0] === 0x89 && buffer[1] === 0x50 && buffer[2] === 0x4e && buffer[3] === 0x47) {
    return { extension: 'png', mediaType: 'image/png' };
  }
  if (buffer.length >= 3 && buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff) {
    return { extension: 'jpg', mediaType: 'image/jpeg' };
  }
  if (buffer.length >= 6) {
    const header = buffer.subarray(0, 6).toString('ascii');
    if (header === 'GIF87a' || header === 'GIF89a') {
      return { extension: 'gif', mediaType: 'image/gif' };
    }
  }
  if (buffer.length >= 12 && buffer.subarray(0, 4).toString('ascii') === 'RIFF'
    && buffer.subarray(8, 12).toString('ascii') === 'WEBP') {
    return { extension: 'webp', mediaType: 'image/webp' };
  }
  if (buffer.length >= 2 && buffer[0] === 0x42 && buffer[1] === 0x4d) {
    return { extension: 'bmp', mediaType: 'image/bmp' };
  }
  return null;
}

/**
 * Extract inline image blobs and return a text-safe copy plus saved image files.
 * Invalid/non-image blobs are left untouched so no bytes or diagnostics are lost.
 */
export function extractEmbeddedImageAssets(
  content: string,
  options: ExtractEmbeddedImageOptions = {},
): EmbeddedImageExtraction {
  if (typeof content !== 'string' || !hasEmbeddedImagePayload(content)) {
    return { text: content, assets: [], removedChars: 0 };
  }

  const minBase64Chars = Math.max(4, Math.floor(options.minBase64Chars ?? EMBEDDED_IMAGE_MIN_BASE64_CHARS));
  const maxBytes = Math.max(1, Math.floor(options.maxBytes ?? EMBEDDED_IMAGE_MAX_BYTES));
  const maxImages = Math.max(1, Math.floor(options.maxImages ?? EMBEDDED_IMAGE_MAX_COUNT));
  const spillDir = options.spillDir ?? path.join(os.tmpdir(), 'xiaoba-tool-output');
  const pattern = new RegExp(EMBEDDED_IMAGE_PATTERN.source, EMBEDDED_IMAGE_PATTERN.flags);
  const replacements: Array<{ start: number; end: number; text: string }> = [];
  const assets: EmbeddedImageAsset[] = [];
  const byDigest = new Map<string, EmbeddedImageAsset>();
  let removedChars = 0;
  let match: RegExpExecArray | null;

  const addReplacement = (match: RegExpExecArray, jsonKey: string | undefined, pointer: string): void => {
    const replacement = jsonKey
      ? `"${jsonKey}":"${pointer.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`
      : pointer;
    removedChars += Math.max(0, match[0].length - replacement.length);
    replacements.push({ start: match.index, end: match.index + match[0].length, text: replacement });
  };

  while ((match = pattern.exec(content)) !== null) {
    const jsonKey = match[1];
    const dataSubtype = match[3];
    const base64 = match[2] ?? match[4] ?? '';
    if (base64.length < minBase64Chars) continue;
    const approximateBytes = Math.floor((base64.length * 3) / 4);
    if (approximateBytes > maxBytes) {
      const headerKind = detectImageKind(Buffer.from(base64.slice(0, 96), 'base64'));
      if (headerKind) {
        addReplacement(
          match,
          jsonKey,
          `[embedded ${headerKind.mediaType} omitted: ${approximateBytes} bytes exceeds the ${maxBytes}-byte extraction limit]`,
        );
      }
      continue;
    }

    let buffer: Buffer;
    try {
      buffer = Buffer.from(base64, 'base64');
    } catch {
      continue;
    }
    if (buffer.length === 0) continue;
    if (buffer.length > maxBytes) {
      const kind = detectImageKind(buffer);
      if (kind) {
        addReplacement(
          match,
          jsonKey,
          `[embedded ${kind.mediaType} omitted: ${buffer.length} bytes exceeds the ${maxBytes}-byte extraction limit]`,
        );
      }
      continue;
    }
    const kind = detectImageKind(buffer);
    if (!kind) continue;

    const digest = createHash('sha256').update(buffer).digest('hex');
    let asset = byDigest.get(digest);
    if (!asset && assets.length >= maxImages) {
      addReplacement(
        match,
        jsonKey,
        `[embedded ${kind.mediaType} omitted: ${buffer.length} bytes; max ${maxImages} images per tool result]`,
      );
      continue;
    }
    if (!asset) {
      try {
        fs.mkdirSync(spillDir, { recursive: true });
        const filePath = path.join(
          spillDir,
          `embedded-image-${Date.now()}-${randomUUID().slice(0, 8)}.${kind.extension}`,
        );
        fs.writeFileSync(filePath, buffer);
        asset = {
          filePath,
          mediaType: kind.mediaType,
          byteLength: buffer.length,
          extension: kind.extension,
        };
        byDigest.set(digest, asset);
        assets.push(asset);
      } catch {
        addReplacement(
          match,
          jsonKey,
          `[embedded ${kind.mediaType} omitted: failed to save ${buffer.length}-byte image]`,
        );
        continue;
      }
    }

    const pointer = `[image decoded to ${asset.filePath} (${asset.byteLength} bytes${dataSubtype ? `, ${kind.mediaType}` : ''})]`;
    addReplacement(match, jsonKey, pointer);
  }

  if (replacements.length === 0) {
    return { text: content, assets: [], removedChars: 0 };
  }

  const parts: string[] = [];
  let cursor = 0;
  for (const replacement of replacements) {
    if (replacement.start < cursor) continue;
    parts.push(content.slice(cursor, replacement.start), replacement.text);
    cursor = replacement.end;
  }
  parts.push(content.slice(cursor));
  return { text: parts.join(''), assets, removedChars };
}

/**
 * Normalize a tool result string for the conversation context. When the model
 * supports vision, images are attached as real image blocks (reusing the same
 * downscaling path as read_file). Otherwise the model gets the cleaned text and
 * the saved path so it can call read_file later.
 */
export async function normalizeEmbeddedImageToolContent(
  content: string,
  options: NormalizeEmbeddedImageOptions = {},
): Promise<NormalizedEmbeddedImageContent | null> {
  const extracted = extractEmbeddedImageAssets(content, options);
  if (extracted.assets.length === 0 && extracted.removedChars === 0) return null;

  const imageBlocks: ContentBlock[] = [];
  if (options.attachImages && options.prepareImageBlock) {
    for (const asset of extracted.assets) {
      try {
        const block = await options.prepareImageBlock(asset.filePath);
        if (block) imageBlocks.push(block);
      } catch {
        // Keep the path-only text fallback if this image cannot be prepared.
      }
    }
  }

  const textBlock: ContentBlock = { type: 'text', text: extracted.text };
  return {
    content: imageBlocks.length > 0 ? [textBlock, ...imageBlocks] : extracted.text,
    text: extracted.text,
    assets: extracted.assets,
    removedChars: extracted.removedChars,
  };
}
