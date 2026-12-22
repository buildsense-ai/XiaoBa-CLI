import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import type { ContentBlock } from '../src/types';
import {
  extractEmbeddedImageAssets,
  hasEmbeddedImagePayload,
  normalizeEmbeddedImageToolContent,
} from '../src/tools/embedded-image';
import { estimateMessageTokens, estimateTokens } from '../src/core/token-estimator';

function pngBuffer(size = 256): Buffer {
  const buffer = Buffer.alloc(size);
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(buffer, 0);
  for (let i = 8; i < size; i++) buffer[i] = i % 251;
  return buffer;
}

test('embedded JSON image is saved and attached instead of entering context as base64', async () => {
  const spillDir = fs.mkdtempSync(path.join(os.tmpdir(), 'xiaoba-embedded-image-'));
  try {
    const bytes = pngBuffer(512);
    const base64 = bytes.toString('base64');
    const content = `已读取云主机图片：\n{"bytes":${bytes.length},"content_base64":"${base64}"}`;
    assert.equal(hasEmbeddedImagePayload(content), true);

    const normalized = await normalizeEmbeddedImageToolContent(content, {
      spillDir,
      minBase64Chars: 64,
      attachImages: true,
      prepareImageBlock: async (filePath): Promise<ContentBlock> => ({
        type: 'image',
        source: {
          type: 'base64',
          media_type: 'image/png',
          data: fs.readFileSync(filePath).toString('base64'),
        },
        filePath,
      } as ContentBlock),
    });

    assert.ok(normalized);
    assert.equal(normalized!.assets.length, 1);
    assert.equal(normalized!.assets[0].mediaType, 'image/png');
    assert.deepEqual(fs.readFileSync(normalized!.assets[0].filePath), bytes);
    assert.ok(Array.isArray(normalized!.content));
    const blocks = normalized!.content as ContentBlock[];
    assert.equal(blocks[0].type, 'text');
    assert.equal(blocks[0].type === 'text' ? blocks[0].text.includes(base64) : true, false);
    assert.match(blocks[0].type === 'text' ? blocks[0].text : '', /embedded-image-.*\.png/);
    assert.equal(blocks.filter(block => block.type === 'image').length, 1);
    assert.ok(normalized!.removedChars > 0);
  } finally {
    fs.rmSync(spillDir, { recursive: true, force: true });
  }
});

test('duplicate embedded image blobs share one decoded file', () => {
  const spillDir = fs.mkdtempSync(path.join(os.tmpdir(), 'xiaoba-embedded-image-'));
  try {
    const base64 = pngBuffer(384).toString('base64');
    const content = `{"a":{"content_base64":"${base64}"},"contentBase64":"${base64}"}`;
    const extracted = extractEmbeddedImageAssets(content, { spillDir, minBase64Chars: 64 });
    assert.equal(extracted.assets.length, 1);
    assert.equal(extracted.text.includes(base64), false);
    const savedName = path.basename(extracted.assets[0].filePath);
    assert.equal(extracted.text.split(savedName).length - 1, 2);
    assert.ok(extracted.removedChars > 0);
  } finally {
    fs.rmSync(spillDir, { recursive: true, force: true });
  }
});

test('embedded data URL image becomes a path reference for non-vision models', async () => {
  const spillDir = fs.mkdtempSync(path.join(os.tmpdir(), 'xiaoba-embedded-image-'));
  try {
    const bytes = pngBuffer(320);
    const base64 = bytes.toString('base64');
    const content = `look: data:image/png;base64,${base64}`;
    const normalized = await normalizeEmbeddedImageToolContent(content, {
      spillDir,
      minBase64Chars: 64,
      attachImages: false,
    });
    assert.ok(normalized);
    assert.equal(typeof normalized!.content, 'string');
    assert.equal((normalized!.content as string).includes(base64), false);
    assert.match(normalized!.content as string, /embedded-image-.*\.png/);
    assert.deepEqual(fs.readFileSync(normalized!.assets[0].filePath), bytes);
  } finally {
    fs.rmSync(spillDir, { recursive: true, force: true });
  }
});

test('non-image base64 payload is left untouched', async () => {
  const spillDir = fs.mkdtempSync(path.join(os.tmpdir(), 'xiaoba-embedded-image-'));
  try {
    const base64 = Buffer.from('not an image but still text '.repeat(100)).toString('base64');
    const content = `{"content_base64":"${base64}"}`;
    const normalized = await normalizeEmbeddedImageToolContent(content, { spillDir, minBase64Chars: 64 });
    assert.equal(normalized, null);
    assert.equal(extractEmbeddedImageAssets(content, { spillDir, minBase64Chars: 64 }).text, content);
  } finally {
    fs.rmSync(spillDir, { recursive: true, force: true });
  }
});

test('images beyond the per-result cap are omitted instead of left inline', async () => {
  const spillDir = fs.mkdtempSync(path.join(os.tmpdir(), 'xiaoba-embedded-image-'));
  try {
    const first = pngBuffer(320).toString('base64');
    const second = pngBuffer(384).toString('base64');
    const content = `first: data:image/png;base64,${first}\nsecond: data:image/png;base64,${second}`;
    const normalized = await normalizeEmbeddedImageToolContent(content, {
      spillDir,
      minBase64Chars: 64,
      attachImages: false,
      maxImages: 1,
    });
    assert.ok(normalized);
    assert.equal(normalized!.assets.length, 1);
    const text = normalized!.content as string;
    assert.equal(text.includes(first), false);
    assert.equal(text.includes(second), false);
    assert.match(text, /embedded-image-.*\.png/);
    assert.match(text, /omitted: 384 bytes; max 1 images per tool result/);
  } finally {
    fs.rmSync(spillDir, { recursive: true, force: true });
  }
});

test('oversized embedded image is omitted instead of left inline', async () => {
  const spillDir = fs.mkdtempSync(path.join(os.tmpdir(), 'xiaoba-embedded-image-'));
  try {
    const base64 = pngBuffer(512).toString('base64');
    const content = `{"content_base64":"${base64}"}`;
    const normalized = await normalizeEmbeddedImageToolContent(content, {
      spillDir,
      minBase64Chars: 64,
      maxBytes: 300,
    });
    assert.ok(normalized);
    assert.equal(normalized!.assets.length, 0);
    const text = normalized!.content as string;
    assert.equal(text.includes(base64), false);
    assert.match(text, /omitted: \d+ bytes exceeds the 300-byte extraction limit/);
  } finally {
    fs.rmSync(spillDir, { recursive: true, force: true });
  }
});

test('base64 runs use a conservative token estimate', () => {
  const base64 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/'.repeat(6_250);
  const tokens = estimateMessageTokens({
    role: 'tool',
    tool_call_id: 'call_1',
    name: 'catsco_compute',
    content: `{"content_base64":"${base64}"}`,
  });
  assert.ok(tokens >= 320_000, `expected base64 to count heavily, got ${tokens}`);

  const prose = 'ordinary prose words with spaces '.repeat(10_000);
  assert.ok(estimateTokens(prose) < 100_000);

  const repeated = estimateTokens('x'.repeat(400_000));
  assert.ok(repeated < 110_000, `repeated text should not be counted as base64, got ${repeated}`);
});

test('conversation runner converts embedded image tool output before the next model call', async () => {
  const { randomBytes } = await import('node:crypto');
  const sharpModule = await import('sharp');
  const sharp = sharpModule.default;
  const { ConversationRunner } = await import('../src/core/conversation-runner');
  const spillDir = path.join(os.tmpdir(), 'xiaoba-tool-output');
  const before = new Set(fs.existsSync(spillDir) ? fs.readdirSync(spillDir) : []);
  try {
    const raw = randomBytes(128 * 128 * 3);
    const png = await sharp(raw, { raw: { width: 128, height: 128, channels: 3 } }).png().toBuffer();
    assert.ok(png.length >= 4_096);
    const base64 = png.toString('base64');
    const toolResult = `image result:\n{"bytes":${png.length},"content_base64":"${base64}"}`;
    const requests: Array<Array<{ role: string; content: unknown }>> = [];
    const aiService = {
      getConfig: () => ({ modelCapabilities: { vision: true } }),
      async chat(messages: any[]) {
        requests.push(messages);
        if (requests.length === 1) {
          return {
            content: '',
            toolCalls: [{
              id: 'call_img',
              type: 'function',
              function: { name: 'catsco_compute', arguments: '{"action":"get_file"}' },
            }],
            usage: { promptTokens: 1, completionTokens: 1, totalTokens: 2 },
          };
        }
        return {
          content: 'done',
          toolCalls: [],
          usage: { promptTokens: 1, completionTokens: 1, totalTokens: 2 },
        };
      },
    };
    const executor = {
      getToolDefinitions: () => [{
        name: 'catsco_compute',
        description: 'compute',
        parameters: { type: 'object', properties: {} },
      }],
      executeTool: async () => ({
        tool_call_id: 'call_img',
        role: 'tool',
        name: 'catsco_compute',
        ok: true,
        content: toolResult,
      }),
    };
    const runner = new ConversationRunner(aiService as any, executor as any, { stream: false });
    const result = await runner.run([{ role: 'user', content: 'view this image' }]);
    assert.equal(result.response, 'done');
    const toolMessage = requests[1].find(message => message.role === 'tool');
    assert.ok(toolMessage);
    assert.ok(Array.isArray(toolMessage!.content));
    const blocks = toolMessage!.content as ContentBlock[];
    assert.equal(blocks.some(block => block.type === 'image'), true);
    const text = blocks
      .filter((block): block is Extract<ContentBlock, { type: 'text' }> => block.type === 'text')
      .map(block => block.text)
      .join('\n');
    assert.equal(text.includes(base64), false);
    assert.match(text, /embedded-image-.*\.png/);
  } finally {
    const after = fs.existsSync(spillDir) ? fs.readdirSync(spillDir) : [];
    for (const name of after) {
      if (!before.has(name)) fs.rmSync(path.join(spillDir, name), { force: true });
    }
  }
});
