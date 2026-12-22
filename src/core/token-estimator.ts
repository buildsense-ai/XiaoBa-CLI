import { Message } from '../types';
import { ToolDefinition } from '../types/tool';

/**
 * Token 估算器
 *
 * 不追求精确（精确需要 tiktoken 等库，增加依赖），
 * 只需要量级正确，用于判断"是否该压缩了"。
 *
 * 估算规则（基于 cl100k_base tokenizer 实测）：
 * - 英文/代码：~4 chars/token
 * - CJK（中日韩）：~1.5 chars/token（一个汉字通常独占 1 token）
 * - 分开统计，避免中文场景下严重低估
 */

/** 匹配 CJK 统一表意文字 + 常用标点 */
const CJK_REGEX = /[\u4e00-\u9fff\u3400-\u4dbf\u3000-\u303f\uff00-\uffef]/g;

const ENGLISH_CHARS_PER_TOKEN = 4;
const CJK_CHARS_PER_TOKEN = 1.5;
const JSON_CHARS_PER_TOKEN = 3.5;
// Dense base64 (inline images, data URLs, binary tool output) tokenizes much
// worse than ordinary English. Provider tokenizers are typically ~1.3-1.5
// chars/token on random base64; using 1.25 stays conservative so the
// pre-request context guard does not under-count a huge image blob.
const BASE64_RUN_MIN_CHARS = 1_024;
const BASE64_CHARS_PER_TOKEN = 1.25;
const BASE64_RUN_REGEX = /[A-Za-z0-9+/]{1024,}={0,2}/g;

/**
 * Long repeated runs (`xxxx...`, `aaaa...`) are ordinary prose fixtures and
 * tokenize normally. Real base64/binary payloads have a diverse alphabet.
 */
function isDenseBase64Run(run: string): boolean {
  if (run.length < BASE64_RUN_MIN_CHARS) return false;
  const sample = run.length > 4_096 ? run.slice(0, 4_096) : run;
  return new Set(sample).size >= 12;
}

/**
 * Estimate tokens for one text segment.
 */
export function estimateTokens(text: string): number {
  if (!text) return 0;

  let base64Tokens = 0;
  let textForCounting = text;
  if (text.length >= BASE64_RUN_MIN_CHARS) {
    BASE64_RUN_REGEX.lastIndex = 0;
    const runs = text.match(BASE64_RUN_REGEX);
    if (runs && runs.length > 0) {
      let base64Chars = 0;
      let denseRunCount = 0;
      for (const run of runs) {
        if (!isDenseBase64Run(run)) continue;
        base64Chars += run.length;
        denseRunCount += 1;
      }
      if (denseRunCount > 0) {
        base64Tokens = Math.ceil(base64Chars / BASE64_CHARS_PER_TOKEN);
        textForCounting = text.replace(BASE64_RUN_REGEX, run => (
          isDenseBase64Run(run) ? '' : run
        ));
      }
    }
  }

  const cjkMatches = textForCounting.match(CJK_REGEX);
  const cjkCount = cjkMatches ? cjkMatches.length : 0;
  const nonCjkCount = textForCounting.length - cjkCount;

  return base64Tokens + Math.ceil(
    cjkCount / CJK_CHARS_PER_TOKEN + nonCjkCount / ENGLISH_CHARS_PER_TOKEN
  );
}

/**
 * 估算单条消息的 token 数（含 role、content、tool_calls）
 */
export function estimateMessageTokens(message: Message): number {
  let tokens = 4;

  if (message.content) {
    if (typeof message.content === 'string') {
      tokens += estimateTokens(message.content);
    } else if (Array.isArray(message.content)) {
      for (const block of message.content) {
        if (block.type === 'text') {
          tokens += estimateTokens(block.text);
        } else {
          tokens += estimateImageTokens(block);
        }
      }
    } else {
      tokens += estimateTokens('[图片]');
    }
  }

  if (message.tool_calls) {
    for (const tc of message.tool_calls) {
      tokens += estimateTokens(tc.function.name);
      tokens += estimateTokens(tc.function.arguments);
      tokens += 4; // tool_call 结构开销
    }
  }

  tokens += estimateProviderContentTokens(message);

  if (message.name) {
    tokens += estimateTokens(message.name);
  }

  return tokens;
}

function estimateProviderContentTokens(message: Message): number {
  const blocks = message.providerContent;
  if (!Array.isArray(blocks) || blocks.length === 0) return 0;

  const existingToolCallIds = new Set((message.tool_calls || []).map(toolCall => toolCall.id));
  const hasStringContent = typeof message.content === 'string' && message.content.length > 0;
  let tokens = 2;

  for (const block of blocks) {
    if (!block || typeof block !== 'object') continue;
    const type = typeof block.type === 'string' ? block.type : '';
    tokens += estimateTokens(type) + 2;

    if (type === 'text' && typeof block.text === 'string') {
      if (!hasStringContent) tokens += estimateTokens(block.text);
      continue;
    }

    if (type === 'thinking' && typeof block.thinking === 'string') {
      tokens += estimateTokens(block.thinking);
      if (typeof block.signature === 'string') {
        tokens += estimateTokens(block.signature);
      }
      continue;
    }

    if (type === 'redacted_thinking') {
      tokens += estimateJsonTokens(block);
      continue;
    }

    if (type === 'tool_use') {
      const id = typeof block.id === 'string' ? block.id : '';
      if (existingToolCallIds.has(id)) {
        continue;
      }
      tokens += estimateTokens(id);
      tokens += estimateTokens(typeof block.name === 'string' ? block.name : '');
      tokens += estimateJsonTokens(block.input);
      continue;
    }

    tokens += estimateJsonTokens(block);
  }

  return tokens;
}

function estimateImageTokens(block: Extract<Message['content'], any[]>[number]): number {
  if (block?.type !== 'image') return estimateTokens('[图片]');
  const data = String(block.source?.data || '');
  if (!data) return estimateTokens('[图片]');
  return Math.max(estimateTokens('[图片]'), Math.ceil(data.length * 0.125));
}

/**
 * 估算整个消息数组的 token 数
 */
export function estimateMessagesTokens(messages: Message[]): number {
  return messages.reduce((sum, msg) => sum + estimateMessageTokens(msg), 0);
}

/**
 * 估算 JSON 结构的 token 数
 */
export function estimateJsonTokens(value: unknown): number {
  try {
    const json = JSON.stringify(value ?? {});
    if (!json) return 0;
    return Math.ceil(json.length / JSON_CHARS_PER_TOKEN);
  } catch {
    return 0;
  }
}

/**
 * 估算单个工具定义的 token 数
 */
export function estimateToolTokens(tool: ToolDefinition): number {
  const nameTokens = estimateTokens(tool.name || '');
  const descriptionTokens = estimateTokens(tool.description || '');
  const schemaTokens = estimateJsonTokens(tool.parameters);

  // 工具定义在不同 provider 有额外结构化开销，留 10% 安全余量
  const raw = nameTokens + descriptionTokens + schemaTokens + 12;
  return Math.ceil(raw * 1.1);
}

/**
 * 估算所有工具定义的 token 数
 */
export function estimateToolsTokens(tools: ToolDefinition[]): number {
  return tools.reduce((sum, tool) => sum + estimateToolTokens(tool), 0);
}
