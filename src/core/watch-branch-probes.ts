import * as fs from 'fs';
import * as path from 'path';
import { Logger } from '../utils/logger';
import { normalizeBoundedText } from './watch-branch-store';

export type WatchBranchProbeExecutionMode = 'session_device' | 'local';

export interface WatchBranchProbeParameterSpec {
  description?: string;
  required: boolean;
  pattern?: string;
  maxLength: number;
}

export interface WatchBranchProbeTemplate {
  id: string;
  description: string;
  execution: WatchBranchProbeExecutionMode;
  timeoutSec: number;
  maxOutputBytes: number;
  parameters: Record<string, WatchBranchProbeParameterSpec>;
  commandTemplate: string;
}

export interface WatchBranchProbeConfigV1 {
  version: 1;
  probes: WatchBranchProbeTemplate[];
}

export interface WatchBranchProbeExecutionRequest {
  branchId: string;
  sessionKey: string;
  deviceGrantSessionKey?: string;
  /** Optional disambiguation hint passed by watch_run_probe when the branch is unpinned and no session default device is selected. */
  targetDeviceId?: string;
  probe: WatchBranchProbeTemplate;
  command: string;
  params: Record<string, string>;
  timeoutMs: number;
  signal?: AbortSignal;
}

export interface WatchBranchProbeExecutionResult {
  ok: boolean;
  output: string;
  errorCode?: string;
  truncated?: boolean;
}

export type WatchBranchProbeExecutor = (
  req: WatchBranchProbeExecutionRequest,
) => Promise<WatchBranchProbeExecutionResult>;

export type WatchBranchProbeRenderResult =
  | { ok: true; command: string; params: Record<string, string> }
  | { ok: false; errorCode: string; message: string };

const MAX_CONFIG_FILE_BYTES = 64 * 1024;
const MAX_PROBES = 16;
const MAX_PARAMS_PER_PROBE = 12;
const MAX_COMMAND_TEMPLATE_CHARS = 4000;
const MIN_TIMEOUT_SEC = 5;
const MAX_TIMEOUT_SEC = 60;
const DEFAULT_TIMEOUT_SEC = 30;
const MIN_OUTPUT_BYTES = 512;
const MAX_OUTPUT_BYTES = 16 * 1024;
const DEFAULT_OUTPUT_BYTES = 12 * 1024;
const MAX_PARAM_VALUE_LEN = 200;
const MAX_PARAM_PATTERN_LEN = 160;

const SAFE_PROBE_ID_RE = /^[A-Za-z0-9._:-]{1,48}$/;
const SAFE_PARAM_NAME_RE = /^[A-Za-z][A-Za-z0-9_]{0,31}$/;
// Strictly prohibits leading dashes (blocks CLI option/flag injection like -rf or --force),
// spaces, quotes, colons (URLs/PS providers), shell metacharacters, control chars, and backticks.
// Permits safe identifiers, numeric IDs, and POSIX relative/absolute paths without traversal.
const SAFE_PROBE_PARAM_VALUE_RE = /^[A-Za-z0-9._/][A-Za-z0-9._/-]{0,199}$/;
const PLACEHOLDER_RE = /\{\{([A-Za-z][A-Za-z0-9_]{0,31})\}\}/g;
const MAX_NFA_STATES = 1024;
const MAX_QUANTIFIER_BOUND = 200;
const COMPILED_REGEX_CACHE = new Map<string, LinearRegexMatcher>();
const MAX_COMPILED_REGEX_CACHE = 128;

type CharPred = (code: number) => boolean;

type RegexAst =
  | { kind: 'empty' }
  | { kind: 'anchor'; anchor: 'start' | 'end' }
  | { kind: 'char'; pred: CharPred }
  | { kind: 'concat'; items: RegexAst[] }
  | { kind: 'alt'; branches: RegexAst[] }
  | { kind: 'repeat'; node: RegexAst; min: number; max: number | null };

interface NfaState {
  kind: 'epsilon' | 'anchor_start' | 'anchor_end' | 'char' | 'accept';
  out1: number;
  out2: number;
  pred?: CharPred;
}

export interface LinearRegexMatcher {
  test(input: string): boolean;
}

function isDigit(c: number): boolean { return c >= 48 && c <= 57; }
function isWord(c: number): boolean {
  return (c >= 48 && c <= 57) || (c >= 65 && c <= 90) || (c >= 97 && c <= 122) || c === 95;
}
function isSpace(c: number): boolean {
  return c === 32 || c === 9 || c === 10 || c === 13 || c === 12 || c === 11;
}

function parseLinearRegexAst(pattern: string): RegexAst | null {
  let pos = 0;
  const len = pattern.length;

  const parseEscapePred = (inClass: boolean): { pred?: CharPred; charCode?: number } | null => {
    if (pos >= len) return null;
    const ch = pattern[pos++];
    // Reject backreferences (\1..\9) and word-boundary/named-ref assertions (\b, \B, \k, \p, \P).
    if (ch >= '1' && ch <= '9') return null;
    if (ch === 'b' || ch === 'B' || ch === 'k' || ch === 'p' || ch === 'P' || ch === 'u' || ch === 'x' || ch === 'c') {
      return null;
    }
    if (ch === 'd') return { pred: isDigit };
    if (ch === 'D') return { pred: (c) => !isDigit(c) };
    if (ch === 'w') return { pred: isWord };
    if (ch === 'W') return { pred: (c) => !isWord(c) };
    if (ch === 's') return { pred: isSpace };
    if (ch === 'S') return { pred: (c) => !isSpace(c) };
    if (ch === 'n') return { charCode: 10, pred: (c) => c === 10 };
    if (ch === 'r') return { charCode: 13, pred: (c) => c === 13 };
    if (ch === 't') return { charCode: 9, pred: (c) => c === 9 };
    const code = ch.charCodeAt(0);
    if (!inClass && /[A-Za-z]/.test(ch)) {
      return null;
    }
    return { charCode: code, pred: (c) => c === code };
  };

  const parseCharClass = (): RegexAst | null => {
    pos++; // consume '['
    let negated = false;
    if (pos < len && pattern[pos] === '^') {
      negated = true;
      pos++;
    }
    const preds: CharPred[] = [];
    // Reject empty/leading-']' character classes ([] / [^]) fail-closed to match JS semantics strictly.
    if (pos >= len || pattern[pos] === ']') return null;
    while (pos < len && pattern[pos] !== ']') {
      let startCode: number | undefined;
      let startPred: CharPred | undefined;
      if (pattern[pos] === '\\') {
        pos++;
        const esc = parseEscapePred(true);
        if (!esc) return null;
        startCode = esc.charCode;
        startPred = esc.pred;
      } else {
        startCode = pattern.charCodeAt(pos++);
        const fixed = startCode;
        startPred = (c) => c === fixed;
      }
      if (startCode !== undefined && pos + 1 < len && pattern[pos] === '-' && pattern[pos + 1] !== ']') {
        pos++; // consume '-'
        let endCode: number | undefined;
        if (pattern[pos] === '\\') {
          pos++;
          const esc = parseEscapePred(true);
          if (!esc || esc.charCode === undefined) return null;
          endCode = esc.charCode;
        } else {
          endCode = pattern.charCodeAt(pos++);
        }
        if (endCode < startCode) return null;
        const lo = startCode;
        const hi = endCode;
        preds.push((c) => c >= lo && c <= hi);
      } else if (startPred) {
        preds.push(startPred);
      }
    }
    if (pos >= len || pattern[pos] !== ']' || preds.length === 0) return null;
    pos++; // consume ']'
    const pred: CharPred = (c) => {
      let matched = false;
      for (let i = 0; i < preds.length; i += 1) {
        if (preds[i](c)) {
          matched = true;
          break;
        }
      }
      return negated ? !matched : matched;
    };
    return { kind: 'char', pred };
  };

  const parseAtom = (): RegexAst | null => {
    if (pos >= len) return null;
    const ch = pattern[pos];
    if (ch === '^') {
      pos++;
      return { kind: 'anchor', anchor: 'start' };
    }
    if (ch === '$') {
      pos++;
      return { kind: 'anchor', anchor: 'end' };
    }
    if (ch === '.') {
      pos++;
      return { kind: 'char', pred: (c) => c !== 10 && c !== 13 };
    }
    if (ch === '[') {
      return parseCharClass();
    }
    if (ch === '(') {
      pos++;
      if (pos < len && pattern[pos] === '?') {
        if (pattern[pos + 1] !== ':') {
          // Reject lookarounds (?=, (?!, (?<=, (?<! and named groups (?<...) fail-closed.
          return null;
        }
        pos += 2;
      }
      const inner = parseAlt();
      if (!inner || pos >= len || pattern[pos] !== ')') return null;
      pos++;
      return inner;
    }
    if (ch === '\\') {
      pos++;
      const esc = parseEscapePred(false);
      if (!esc || !esc.pred) return null;
      return { kind: 'char', pred: esc.pred };
    }
    if (ch === '*' || ch === '+' || ch === '?' || ch === '{' || ch === '}' || ch === ')' || ch === '|') {
      return null;
    }
    const code = pattern.charCodeAt(pos++);
    return { kind: 'char', pred: (c) => c === code };
  };

  const parseRepeat = (): RegexAst | null => {
    const atom = parseAtom();
    if (!atom) return null;
    if (pos >= len) return atom;
    const q = pattern[pos];
    if (q !== '?' && q !== '*' && q !== '+' && q !== '{') {
      return atom;
    }
    if (atom.kind === 'anchor') {
      return null;
    }
    let min = 0;
    let max: number | null = null;
    if (q === '?') {
      pos++;
      min = 0;
      max = 1;
    } else if (q === '*') {
      pos++;
      min = 0;
      max = null;
    } else if (q === '+') {
      pos++;
      min = 1;
      max = null;
    } else {
      const m = /^\{(\d+)(?:,(\d*))?\}/.exec(pattern.slice(pos));
      if (!m) return null;
      pos += m[0].length;
      min = Number(m[1]);
      if (m[2] === undefined) {
        max = min;
      } else if (m[2] === '') {
        max = null;
      } else {
        max = Number(m[2]);
      }
      if (!Number.isSafeInteger(min) || min < 0 || min > MAX_QUANTIFIER_BOUND) return null;
      if (max !== null && (!Number.isSafeInteger(max) || max < min || max > MAX_QUANTIFIER_BOUND)) return null;
    }
    // Accept optional lazy marker '?' (no-op for boolean matching) and reject chained quantifiers like a++ or a*+.
    if (pos < len && pattern[pos] === '?') {
      pos++;
    }
    if (pos < len && (pattern[pos] === '?' || pattern[pos] === '*' || pattern[pos] === '+' || pattern[pos] === '{')) {
      return null;
    }
    return { kind: 'repeat', node: atom, min, max };
  };

  const parseConcat = (): RegexAst | null => {
    const items: RegexAst[] = [];
    while (pos < len && pattern[pos] !== '|' && pattern[pos] !== ')') {
      const item = parseRepeat();
      if (!item) return null;
      items.push(item);
    }
    if (items.length === 0) return { kind: 'empty' };
    if (items.length === 1) return items[0];
    return { kind: 'concat', items };
  };

  const parseAlt = (): RegexAst | null => {
    const first = parseConcat();
    if (!first) return null;
    const branches: RegexAst[] = [first];
    while (pos < len && pattern[pos] === '|') {
      pos++;
      const next = parseConcat();
      if (!next) return null;
      branches.push(next);
    }
    if (branches.length === 1) return branches[0];
    return { kind: 'alt', branches };
  };

  const ast = parseAlt();
  if (!ast || pos !== len) return null;
  return ast;
}

/**
 * Compiles a regular pattern into a bounded linear-time Thompson NFA (O(|states| * |input|)).
 * Eliminates all catastrophic backtracking / ReDoS regardless of operator regex structure.
 * Rejects unsupported non-regular constructs (lookarounds, backreferences) and state explosion.
 */
export function compileLinearRegex(pattern: string): LinearRegexMatcher | null {
  if (!pattern || pattern.length > MAX_PARAM_PATTERN_LEN) return null;
  const cached = COMPILED_REGEX_CACHE.get(pattern);
  if (cached) return cached;
  const ast = parseLinearRegexAst(pattern);
  if (!ast) return null;

  const states: NfaState[] = [];
  const addState = (state: NfaState): number => {
    if (states.length >= MAX_NFA_STATES) {
      throw new Error('NFA_STATE_LIMIT');
    }
    const id = states.length;
    states.push(state);
    return id;
  };

  const build = (node: RegexAst, next: number): number => {
    switch (node.kind) {
      case 'empty':
        return next;
      case 'anchor':
        return addState({
          kind: node.anchor === 'start' ? 'anchor_start' : 'anchor_end',
          out1: next,
          out2: -1,
        });
      case 'char':
        return addState({ kind: 'char', pred: node.pred, out1: next, out2: -1 });
      case 'concat': {
        let cur = next;
        for (let i = node.items.length - 1; i >= 0; i -= 1) {
          cur = build(node.items[i], cur);
        }
        return cur;
      }
      case 'alt': {
        let cur = build(node.branches[node.branches.length - 1], next);
        for (let i = node.branches.length - 2; i >= 0; i -= 1) {
          const left = build(node.branches[i], next);
          cur = addState({ kind: 'epsilon', out1: left, out2: cur });
        }
        return cur;
      }
      case 'repeat': {
        let tail = next;
        if (node.max === null) {
          // Tail is zero-or-more copies of node.node.
          const split = addState({ kind: 'epsilon', out1: -1, out2: tail });
          const body = build(node.node, split);
          states[split].out1 = body;
          tail = split;
        } else {
          // Optional tail: (max - min) optional copies.
          for (let i = 0; i < node.max - node.min; i += 1) {
            const body = build(node.node, tail);
            tail = addState({ kind: 'epsilon', out1: body, out2: tail });
          }
        }
        // Required prefix: min mandatory copies.
        for (let i = 0; i < node.min; i += 1) {
          tail = build(node.node, tail);
        }
        return tail;
      }
    }
  };

  let startState: number;
  let acceptState: number;
  try {
    acceptState = addState({ kind: 'accept', out1: -1, out2: -1 });
    startState = build(ast, acceptState);
  } catch {
    return null;
  }

  const matcher: LinearRegexMatcher = {
    test(input: string): boolean {
      const n = states.length;
      const seen = new Int32Array(n);
      let gen = 0;
      let current: number[] = [];
      let nextList: number[] = [];

      const addClosure = (initialStates: number[], pos: number): boolean => {
        gen += 1;
        const stack = [...initialStates];
        current.length = 0;
        while (stack.length > 0) {
          const id = stack.pop()!;
          if (id < 0 || seen[id] === gen) continue;
          seen[id] = gen;
          const st = states[id];
          if (st.kind === 'accept') return true;
          if (st.kind === 'epsilon') {
            if (st.out2 >= 0) stack.push(st.out2);
            if (st.out1 >= 0) stack.push(st.out1);
          } else if (st.kind === 'anchor_start') {
            if (pos === 0 && st.out1 >= 0) stack.push(st.out1);
          } else if (st.kind === 'anchor_end') {
            if (pos === input.length && st.out1 >= 0) stack.push(st.out1);
          } else {
            current.push(id);
          }
        }
        return false;
      };

      const seed: number[] = [startState];
      for (let pos = 0; pos <= input.length; pos += 1) {
        if (pos > 0) {
          seed.push(startState);
        }
        if (addClosure(seed, pos)) {
          return true;
        }
        if (pos === input.length) break;
        const code = input.charCodeAt(pos);
        nextList.length = 0;
        for (let i = 0; i < current.length; i += 1) {
          const st = states[current[i]];
          if (st.pred && st.pred(code) && st.out1 >= 0) {
            nextList.push(st.out1);
          }
        }
        seed.length = 0;
        for (let i = 0; i < nextList.length; i += 1) {
          seed.push(nextList[i]);
        }
      }
      return false;
    },
  };
  if (COMPILED_REGEX_CACHE.size >= MAX_COMPILED_REGEX_CACHE) {
    const oldest = COMPILED_REGEX_CACHE.keys().next().value;
    if (oldest !== undefined) COMPILED_REGEX_CACHE.delete(oldest);
  }
  COMPILED_REGEX_CACHE.set(pattern, matcher);
  return matcher;
}

function clampInt(raw: unknown, fallback: number, min: number, max: number): number {
  if (typeof raw !== 'number' || !Number.isFinite(raw)) return fallback;
  return Math.max(min, Math.min(max, Math.round(raw)));
}

function extractPlaceholders(template: string): { names: string[]; hasInvalidBrace: boolean } {
  const names = new Set<string>();
  let hasInvalidBrace = false;
  let match: RegExpExecArray | null;
  PLACEHOLDER_RE.lastIndex = 0;
  while ((match = PLACEHOLDER_RE.exec(template)) !== null) {
    names.add(match[1]);
  }
  // Check for malformed `{{...}}` tokens that did not match SAFE_PARAM_NAME_RE.
  const stripped = template.replace(PLACEHOLDER_RE, '');
  if (stripped.includes('{{') || stripped.includes('}}')) {
    hasInvalidBrace = true;
  }
  return { names: [...names], hasInvalidBrace };
}

function normalizeProbeTemplate(raw: unknown): WatchBranchProbeTemplate | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const obj = raw as Record<string, unknown>;
  const id = String(obj.id || '').trim();
  const description = normalizeBoundedText(obj.description, 400);
  const executionRaw = String(obj.execution || '').trim();
  const commandTemplate = typeof obj.commandTemplate === 'string' ? obj.commandTemplate.trim() : '';

  if (!SAFE_PROBE_ID_RE.test(id) || !description || !commandTemplate || commandTemplate.length > MAX_COMMAND_TEMPLATE_CHARS) {
    return null;
  }
  if (executionRaw !== 'session_device' && executionRaw !== 'local') {
    return null;
  }
  if (commandTemplate.includes('\0')) {
    return null;
  }

  if (obj.timeoutSec !== undefined && (typeof obj.timeoutSec !== 'number' || !Number.isFinite(obj.timeoutSec))) {
    return null;
  }
  if (obj.maxOutputBytes !== undefined && (typeof obj.maxOutputBytes !== 'number' || !Number.isFinite(obj.maxOutputBytes))) {
    return null;
  }
  if (obj.parameters !== undefined && (!obj.parameters || typeof obj.parameters !== 'object' || Array.isArray(obj.parameters))) {
    return null;
  }
  const rawParams = obj.parameters ? (obj.parameters as Record<string, unknown>) : {};
  const paramEntries = Object.entries(rawParams);
  if (paramEntries.length > MAX_PARAMS_PER_PROBE) {
    return null;
  }

  const parameters: Record<string, WatchBranchProbeParameterSpec> = {};
  for (const [paramName, specRaw] of paramEntries) {
    if (!SAFE_PARAM_NAME_RE.test(paramName)) return null;
    if (!specRaw || typeof specRaw !== 'object' || Array.isArray(specRaw)) return null;
    const specObj = specRaw as Record<string, unknown>;
    if (specObj.required !== undefined && typeof specObj.required !== 'boolean') {
      return null;
    }
    if (specObj.maxLength !== undefined && (typeof specObj.maxLength !== 'number' || !Number.isFinite(specObj.maxLength))) {
      return null;
    }
    let pattern: string | undefined;
    if (specObj.pattern !== undefined) {
      if (typeof specObj.pattern !== 'string' || !specObj.pattern.trim()) {
        return null;
      }
      pattern = specObj.pattern.trim();
      if (!compileLinearRegex(pattern)) {
        Logger.warning(
          `[WatchBranchProbes] 探针 ${id} 参数 ${paramName} 的正则未通过线性 NFA 校验（不支持 lookaround/反向引用/空字符类或状态数超过 ${MAX_NFA_STATES} 上限）`,
        );
        return null;
      }
    }
    const specDescription = normalizeBoundedText(specObj.description, 200);
    parameters[paramName] = {
      ...(specDescription ? { description: specDescription } : {}),
      required: specObj.required !== false,
      ...(pattern ? { pattern } : {}),
      maxLength: clampInt(specObj.maxLength, MAX_PARAM_VALUE_LEN, 1, MAX_PARAM_VALUE_LEN),
    };
  }

  const { names: placeholders, hasInvalidBrace } = extractPlaceholders(commandTemplate);
  if (hasInvalidBrace) return null;
  for (const placeholder of placeholders) {
    if (!Object.prototype.hasOwnProperty.call(parameters, placeholder)) {
      return null;
    }
  }

  return {
    id,
    description,
    execution: executionRaw,
    timeoutSec: clampInt(obj.timeoutSec, DEFAULT_TIMEOUT_SEC, MIN_TIMEOUT_SEC, MAX_TIMEOUT_SEC),
    maxOutputBytes: clampInt(obj.maxOutputBytes, DEFAULT_OUTPUT_BYTES, MIN_OUTPUT_BYTES, MAX_OUTPUT_BYTES),
    parameters,
    commandTemplate,
  };
}

/**
 * Load operator-configured read-only probe templates for Watch Branches from a local JSON file.
 * Fails closed (returns empty array with warning) on missing, symlinked, oversized, or invalid configs.
 */
export function loadWatchBranchProbeConfig(filePath: string): WatchBranchProbeTemplate[] {
  const trimmed = String(filePath || '').trim();
  if (!trimmed) return [];
  const resolved = path.resolve(trimmed);

  try {
    const stat = fs.lstatSync(resolved);
    if (stat.isSymbolicLink()) {
      Logger.warning(`[WatchBranchProbes] 拒绝加载软链配置文件: ${resolved}`);
      return [];
    }
    if (!stat.isFile()) {
      Logger.warning(`[WatchBranchProbes] 配置文件不是普通文件: ${resolved}`);
      return [];
    }
    if (stat.size <= 0 || stat.size > MAX_CONFIG_FILE_BYTES) {
      Logger.warning(`[WatchBranchProbes] 配置文件大小超限 (${stat.size}B): ${resolved}`);
      return [];
    }
    const raw = fs.readFileSync(resolved, 'utf-8');
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || parsed.version !== 1 || !Array.isArray(parsed.probes)) {
      Logger.warning(`[WatchBranchProbes] 配置文件格式无效 (需 version=1 且包含 probes 数组): ${resolved}`);
      return [];
    }
    const rawProbes = parsed.probes as unknown[];
    if (rawProbes.length > MAX_PROBES) {
      Logger.warning(
        `[WatchBranchProbes] 探针模板数量 (${rawProbes.length}) 超过上限 (${MAX_PROBES})，已忽略超出部分 (${resolved})`,
      );
    }
    const probes: WatchBranchProbeTemplate[] = [];
    const seenIds = new Set<string>();
    for (const candidate of rawProbes.slice(0, MAX_PROBES)) {
      const probe = normalizeProbeTemplate(candidate);
      if (!probe) {
        Logger.warning(`[WatchBranchProbes] 跳过无效探针模板项 (${resolved})`);
        continue;
      }
      if (seenIds.has(probe.id)) continue;
      seenIds.add(probe.id);
      probes.push(probe);
    }
    return probes;
  } catch (error: any) {
    if (error?.code !== 'ENOENT') {
      Logger.warning(`[WatchBranchProbes] 加载配置失败 (${resolved}): ${error?.message || error}`);
    }
    return [];
  }
}

export function resolveEnvWatchBranchProbeConfig(
  env: NodeJS.ProcessEnv = process.env,
): WatchBranchProbeTemplate[] {
  const configPath = String(env.XIAOBA_WATCH_BRANCH_PROBE_CONFIG || '').trim();
  if (!configPath) return [];
  return loadWatchBranchProbeConfig(configPath);
}

/**
 * Strictly validates parameter names and values against both the global anti-injection
 * safe-token invariant and the probe's per-parameter schema, then performs single-pass rendering.
 */
export function validateAndRenderWatchBranchProbe(
  probe: WatchBranchProbeTemplate,
  rawParams: unknown,
): WatchBranchProbeRenderResult {
  if (rawParams !== undefined && (typeof rawParams !== 'object' || rawParams === null || Array.isArray(rawParams))) {
    return {
      ok: false,
      errorCode: 'INVALID_PROBE_PARAMS',
      message: 'params 必须是键值对对象。',
    };
  }
  const input = (rawParams ?? {}) as Record<string, unknown>;
  const declaredKeys = new Set(Object.keys(probe.parameters));

  for (const key of Object.keys(input)) {
    if (!declaredKeys.has(key)) {
      return {
        ok: false,
        errorCode: 'UNKNOWN_PROBE_PARAM',
        message: `探针 ${probe.id} 不接受未声明参数: ${key}`,
      };
    }
  }

  const validated: Record<string, string> = {};
  for (const [paramName, spec] of Object.entries(probe.parameters)) {
    const rawVal = input[paramName];
    if (rawVal === undefined || rawVal === null || rawVal === '') {
      if (spec.required) {
        return {
          ok: false,
          errorCode: 'MISSING_PROBE_PARAM',
          message: `探针 ${probe.id} 缺少必填参数: ${paramName}`,
        };
      }
      validated[paramName] = '';
      continue;
    }
    if (typeof rawVal !== 'string' && typeof rawVal !== 'number') {
      return {
        ok: false,
        errorCode: 'INVALID_PROBE_PARAM',
        message: `探针 ${probe.id} 参数 ${paramName} 必须是字符串或数字。`,
      };
    }
    const strVal = String(rawVal).trim();
    if (!strVal) {
      if (spec.required) {
        return {
          ok: false,
          errorCode: 'MISSING_PROBE_PARAM',
          message: `探针 ${probe.id} 缺少必填参数: ${paramName}`,
        };
      }
      validated[paramName] = '';
      continue;
    }
    if (strVal.length > spec.maxLength) {
      return {
        ok: false,
        errorCode: 'INVALID_PROBE_PARAM',
        message: `探针 ${probe.id} 参数 ${paramName} 长度超出上限 (${spec.maxLength})。`,
      };
    }
    if (strVal.includes('..') || !SAFE_PROBE_PARAM_VALUE_RE.test(strVal)) {
      return {
        ok: false,
        errorCode: 'UNSAFE_PROBE_PARAM',
        message: `探针 ${probe.id} 参数 ${paramName} 包含不允许的字符或路径穿越序列。`,
      };
    }
    if (spec.pattern) {
      const matcher = compileLinearRegex(spec.pattern);
      if (!matcher || !matcher.test(strVal)) {
        return {
          ok: false,
          errorCode: 'PROBE_PARAM_PATTERN_MISMATCH',
          message: `探针 ${probe.id} 参数 ${paramName} 不符合模板校验规则 (${spec.pattern})。`,
        };
      }
    }
    validated[paramName] = strVal;
  }

  // Single-pass template replacement prevents secondary placeholder expansion from param values.
  const command = probe.commandTemplate.replace(PLACEHOLDER_RE, (_full, key: string) => validated[key] ?? '');
  return { ok: true, command, params: validated };
}

export function truncateProbeOutput(raw: string, maxBytes: number): { output: string; truncated: boolean } {
  const limit = clampInt(maxBytes, DEFAULT_OUTPUT_BYTES, MIN_OUTPUT_BYTES, MAX_OUTPUT_BYTES);
  const buf = Buffer.from(raw || '', 'utf-8');
  if (buf.length <= limit) {
    return { output: raw || '', truncated: false };
  }
  // Walk back from `limit` so we never slice in the middle of a multi-byte UTF-8 character.
  let end = limit;
  while (end > 0 && (buf[end] & 0xc0) === 0x80) {
    end -= 1;
  }
  if (end < limit) {
    const lead = buf[end];
    const seqLen = (lead & 0x80) === 0 ? 1
      : (lead & 0xe0) === 0xc0 ? 2
      : (lead & 0xf0) === 0xe0 ? 3
      : (lead & 0xf8) === 0xf0 ? 4
      : 1;
    if (end + seqLen <= limit) {
      end += seqLen;
    }
  }
  const sliced = buf.subarray(0, end).toString('utf-8');
  return {
    output: `${sliced}\n... [truncated ${buf.length - end} bytes]`,
    truncated: true,
  };
}
