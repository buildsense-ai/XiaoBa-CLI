import fs from 'fs';
import os from 'os';
import path from 'path';

/**
 * Tool output can be arbitrarily large (a single `sed` over minified HTML once
 * produced 1.36M characters), and one oversized message is enough to push every
 * later model request past the upstream input limit. Clamping to a small fixed
 * number would throw the data away, so the full text is spilled to a file and
 * the model gets a head + tail preview that points at it.
 *
 * The preview budget is configurable instead of hard-coded, and callers that
 * already have a budget (the device RPC path) pass theirs in.
 */
export const DEFAULT_PREVIEW_CHARS = 24_000;
export const PREVIEW_BUDGET_ENV = 'XIAOBA_TOOL_OUTPUT_PREVIEW_CHARS';

const HEAD_RATIO = 0.8;

export interface PreviewLongOutputOptions {
  /** Total characters kept in the preview, head + tail. */
  budgetChars?: number;
  /** Where the full text is written. Defaults to the system temp directory. */
  spillDir?: string;
  /** Short label used in the spill file name and the preview note. */
  label?: string;
  /** Clock override for deterministic tests. */
  now?: () => Date;
}

export interface PreviewedOutput {
  text: string;
  /** Characters removed from the middle, 0 when the text fit the budget. */
  omittedChars: number;
  /** Absolute path of the spill file, when one was written. */
  spillPath?: string;
}

export function resolvePreviewBudget(value?: number): number {
  if (Number.isFinite(value) && (value as number) > 0) return Math.floor(value as number);
  const fromEnv = Number(process.env[PREVIEW_BUDGET_ENV]);
  if (Number.isFinite(fromEnv) && fromEnv > 0) return Math.floor(fromEnv);
  return DEFAULT_PREVIEW_CHARS;
}

function safeLabel(label?: string): string {
  const cleaned = String(label || 'tool-output').replace(/[^a-zA-Z0-9_.-]+/g, '-').slice(0, 40);
  return cleaned || 'tool-output';
}

function spill(text: string, directory: string, label: string, now: () => Date): string | undefined {
  try {
    fs.mkdirSync(directory, { recursive: true });
    const stamp = now().toISOString().replace(/[:.]/g, '-');
    const file = path.join(directory, `${safeLabel(label)}-${stamp}.txt`);
    fs.writeFileSync(file, text, 'utf-8');
    return file;
  } catch {
    // Losing the spill file must not lose the answer: the preview still goes out.
    return undefined;
  }
}

export function previewLongOutput(text: string, options: PreviewLongOutputOptions = {}): PreviewedOutput {
  const value = typeof text === 'string' ? text : String(text ?? '');
  const budget = resolvePreviewBudget(options.budgetChars);
  if (value.length <= budget) {
    return { text: value, omittedChars: 0 };
  }

  const label = safeLabel(options.label);
  const now = options.now ?? (() => new Date());
  const spillDir = options.spillDir ?? path.join(os.tmpdir(), 'xiaoba-tool-output');
  const spillPath = spill(value, spillDir, label, now);

  const headChars = Math.max(0, Math.floor(budget * HEAD_RATIO));
  const tailChars = Math.max(0, budget - headChars);
  const head = value.slice(0, headChars);
  const tail = tailChars > 0 ? value.slice(value.length - tailChars) : '';
  const omitted = value.length - head.length - tail.length;

  const where = spillPath
    ? `完整内容已保存到 ${spillPath}，可用 read_file 分段读取`
    : '完整内容未能落盘，如需原样请缩小命令输出范围后重试';
  const note = [
    '',
    `…[已省略 ${omitted} 字符 / 共 ${value.length} 字符，保留开头 ${head.length} 与结尾 ${tail.length}]`,
    `${where}`,
    '',
  ].join('\n');

  return { text: `${head}${note}${tail}`, omittedChars: omitted, spillPath };
}
