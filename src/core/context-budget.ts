import { Message } from '../types';
import { estimateMessageTokens } from './token-estimator';
import { previewLongOutput } from '../tools/long-output';

/**
 * Keeps one conversation inside the model's context window without cutting the
 * tail off a single message: cheap losses first, expensive losses last.
 *
 * The order mirrors what mature agents do (Claude Code, Codex CLI, Cline):
 *
 *   1. older tool results are replaced by a stub that points at the spilled
 *      file — the model can read the detail back with read_file when it needs it;
 *   2. the middle of the history is summarised by the caller (optional hook);
 *   3. a single oversized message is trimmed head + tail with a pointer;
 *   4. only then are the oldest turns dropped, newest kept verbatim.
 *
 * Nothing here is a fixed byte limit: the budget comes from the model's own
 * context window, and it is only applied when the conversation exceeds it.
 */

/** CJK is ~1.5 chars per token in the estimator, so use the tighter ratio. */
const CHARS_PER_TOKEN = 1.5;

export interface ContextBudgetOptions {
  /** Model context window in tokens. */
  contextWindowTokens: number;
  /** Tokens kept free for the answer; defaults to 20% of the window. */
  reserveTokens?: number;
  /** Fraction of the window the conversation may use; defaults to 0.8. */
  ratio?: number;
  /** Keep this many of the newest tool results untouched. */
  keepToolResults?: number;
  /**
   * Drop the oldest turns when trimming is not enough. This is the only lossy
   * step, so callers that persist the result turn it off. Defaults to true.
   */
  dropOldestTurns?: boolean;
  /** Optional summariser; receives the messages it should collapse. */
  summarize?: (messages: Message[]) => Promise<Message[]> | Message[];
}

export interface ContextBudgetResult {
  messages: Message[];
  /** Characters removed by trimming a single oversized message. */
  trimmedChars: number;
  /** Tool results replaced with a stub. */
  stubbedToolResults: number;
  /** Turns dropped from the front. */
  droppedMessages: number;
  /** True when nothing had to change. */
  untouched: boolean;
}

export function contextBudgetChars(
  contextWindowTokens: number,
  options: Pick<ContextBudgetOptions, 'reserveTokens' | 'ratio'> = {},
): number {
  const window = Math.max(1, Math.floor(contextWindowTokens));
  const reserve = Number.isFinite(options.reserveTokens)
    ? Math.max(0, Math.floor(options.reserveTokens as number))
    : Math.floor(window * 0.2);
  const ratio = Number.isFinite(options.ratio) ? Math.min(1, Math.max(0.1, options.ratio as number)) : 0.8;
  const usableTokens = Math.max(1, Math.floor(window * ratio) - reserve);
  return Math.floor(usableTokens * CHARS_PER_TOKEN);
}

function contentText(message: Message): string {
  const value = (message as { content?: unknown }).content;
  return typeof value === 'string' ? value : '';
}

function messageChars(message: Message): number {
  return estimateMessageTokens(message) * CHARS_PER_TOKEN;
}

function totalChars(messages: Message[]): number {
  return messages.reduce((sum, message) => sum + messageChars(message), 0);
}

function isToolResult(message: Message): boolean {
  const blocks = (message as { contentBlocks?: unknown }).contentBlocks;
  if (Array.isArray(blocks) && blocks.some((block) => (block as { type?: string })?.type === 'tool_result')) {
    return true;
  }
  return contentText(message).startsWith('[tool_target]');
}

function stubToolResult(message: Message): Message {
  const preview = previewLongOutput(contentText(message), { budgetChars: 2_000, label: 'tool-result-stub' });
  return { ...message, content: `[旧工具输出已折叠]\n${preview.text.slice(0, 2_000)}` } as Message;
}

export async function fitMessagesToBudget(
  messages: Message[],
  options: ContextBudgetOptions,
): Promise<ContextBudgetResult> {
  const budget = contextBudgetChars(options.contextWindowTokens, options);
  if (totalChars(messages) <= budget) {
    return { messages, trimmedChars: 0, stubbedToolResults: 0, droppedMessages: 0, untouched: true };
  }

  let working = [...messages];
  let stubbed = 0;

  // Tier 1 — fold older tool results, newest ones stay intact.
  const keep = Math.max(0, options.keepToolResults ?? 6);
  const toolIndexes = working.map((message, index) => (isToolResult(message) ? index : -1)).filter((index) => index >= 0);
  const protectedIndexes = new Set(toolIndexes.slice(-keep));
  for (const index of toolIndexes) {
    if (totalChars(working) <= budget) break;
    if (protectedIndexes.has(index)) continue;
    working[index] = stubToolResult(working[index]);
    stubbed += 1;
  }
  if (stubbed > 0 && totalChars(working) <= budget) {
    return { messages: working, trimmedChars: 0, stubbedToolResults: stubbed, droppedMessages: 0, untouched: false };
  }

  // Tier 2 — let the caller summarise the middle instead of losing it.
  if (options.summarize && working.length > 4) {
    const cut = Math.floor(working.length / 2);
    const summarized = await options.summarize(working.slice(0, cut));
    if (Array.isArray(summarized) && summarized.length > 0) {
      working = [...summarized, ...working.slice(cut)];
      if (totalChars(working) <= budget) {
        return { messages: working, trimmedChars: 0, stubbedToolResults: stubbed, droppedMessages: 0, untouched: false };
      }
    }
  }

  // Tier 3 — a single message larger than the whole budget is trimmed first:
  // dropping the history around it would answer with no context at all. Every
  // trimmed message keeps its head and tail plus the path of the spilled file,
  // so the detail survives even though callers persist this result.
  let trimmed = 0;
  const perMessageBudget = Math.max(2_000, Math.floor(budget / 8));
  const bySize = working
    .map((message, index) => ({ index, chars: messageChars(message) }))
    .sort((left, right) => right.chars - left.chars);
  for (const entry of bySize) {
    if (totalChars(working) <= budget) break;
    const target = working[entry.index];
    const text = contentText(target);
    if (text.length <= perMessageBudget) continue;
    const preview = previewLongOutput(text, { budgetChars: perMessageBudget, label: 'message-trim' });
    working[entry.index] = { ...target, content: preview.text } as Message;
    trimmed += Math.max(0, text.length - preview.text.length);
  }

  // Tier 4 — still over: drop the oldest turns, always keeping the newest one.
  // This is the only lossy step, so callers whose result is persisted pass
  // `dropOldestTurns: false`: history is never deleted behind the user's back.
  let dropped = 0;
  if (options.dropOldestTurns !== false) {
    while (working.length > 1 && totalChars(working) > budget) {
      working.shift();
      dropped += 1;
    }
  }

  return {
    messages: working,
    trimmedChars: trimmed,
    stubbedToolResults: stubbed,
    droppedMessages: dropped,
    untouched: false,
  };
}
