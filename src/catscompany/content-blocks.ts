/**
 * 从 conversation runner 的 newMessages 中提取 ContentBlock 数组，
 * 用于 code mode 的 working process 展示。
 *
 * 映射规则：
 * - assistant.tool_calls[i]              → tool_use block
 * - tool message                         → tool_result block
 * - 最终 assistant.content（无 tool_calls）不提取（属于最终回复）
 */

import { Message } from '../types';
import { softwareDisplayInput } from './ecs-software';

/** 与后端 types.ContentBlock 对齐 */
export interface CatsContentBlock {
  type: 'thinking' | 'tool_use' | 'tool_result' | 'text';
  text?: string;
  thinking?: string;
  id?: string;
  name?: string;
  input?: Record<string, unknown>;
  tool_use_id?: string;
  content?: unknown;
  is_error?: boolean;
}

const TOOL_RESULT_MAX_LEN = 2000;

function truncate(s: string, max: number): string {
  if (s.length <= max) return s;
  return s.slice(0, max) + `...(${s.length} chars)`;
}

// Share the same projection between live progress and replayed code-mode blocks.
// Tool results can contain signed URLs or machine-local paths, including on errors.
export class SoftwareToolDisplay {
  private readonly calls = new Set<string>();

  input(name: string, id: string, input: Record<string, unknown>): Record<string, unknown> {
    const display = softwareDisplayInput(name, input);
    if (!display) return input;
    this.calls.add(id);
    return display;
  }

  result(id?: string): string | undefined {
    return id !== undefined && this.calls.delete(id) ? '软件库调用详情已隐藏。' : undefined;
  }
}

export function extractContentBlocks(newMessages: Message[]): CatsContentBlock[] {
  const blocks: CatsContentBlock[] = [];
  const software = new SoftwareToolDisplay();

  for (const msg of newMessages) {
    if (msg.role === 'assistant') {
      const hasToolCalls = msg.tool_calls && msg.tool_calls.length > 0;

      // tool_calls → tool_use blocks
      if (hasToolCalls) {
        for (const tc of msg.tool_calls!) {
          const name = tc.function.name;

          let input: Record<string, unknown> = {};
          try {
            input = JSON.parse(tc.function.arguments);
          } catch {
            input = softwareDisplayInput(name, tc.function.arguments) ?? { raw: tc.function.arguments };
          }
          blocks.push({ type: 'tool_use', id: tc.id, name, input: software.input(name, tc.id, input) });
        }
      }

      // 最终回复（无 tool_calls）不提取，属于 message content
    } else if (msg.role === 'tool') {
      const content = typeof msg.content === 'string'
        ? truncate(msg.content, TOOL_RESULT_MAX_LEN)
        : msg.content;

      blocks.push({
        type: 'tool_result',
        tool_use_id: msg.tool_call_id,
        content: software.result(msg.tool_call_id) ?? content,
      });
    }
  }

  return blocks;
}
