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
// Strictly prohibits spaces, quotes, colons (URLs/PS providers), shell metacharacters, control chars, and backticks.
// Permits safe identifiers, numeric IDs, and POSIX relative/absolute paths without traversal.
const SAFE_PROBE_PARAM_VALUE_RE = /^[A-Za-z0-9._/-]{1,200}$/;
const PLACEHOLDER_RE = /\{\{([A-Za-z][A-Za-z0-9_]{0,31})\}\}/g;

function clampInt(raw: unknown, fallback: number, min: number, max: number): number {
  if (typeof raw !== 'number' || !Number.isFinite(raw)) return fallback;
  return Math.max(min, Math.min(max, Math.round(raw)));
}

function compileSafeRegex(pattern: string): RegExp | null {
  if (!pattern || pattern.length > MAX_PARAM_PATTERN_LEN) return null;
  // Reject obvious nested quantifier constructs that could trigger catastrophic backtracking.
  if (/\([^)]*[+*][^)]*\)[+*?]|\{[0-9]{3,}/.test(pattern)) {
    return null;
  }
  try {
    return new RegExp(pattern);
  } catch {
    return null;
  }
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
      if (!compileSafeRegex(pattern)) {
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
      const re = compileSafeRegex(spec.pattern);
      if (!re || !re.test(strVal)) {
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
  const sliced = buf.subarray(0, limit).toString('utf-8');
  return {
    output: `${sliced}\n... [truncated ${buf.length - limit} bytes]`,
    truncated: true,
  };
}
