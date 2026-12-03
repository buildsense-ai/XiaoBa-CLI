import * as fs from 'fs';
import * as path from 'path';
import * as crypto from 'crypto';
import { Logger } from '../utils/logger';
import {
  MAX_WATCH_PATHS,
  normalizeBoundedText,
  sanitizeBranchId,
  type WatchBranchBoardStatus,
} from './watch-branch-store';

export interface WatchBranchAutoStartRule {
  id: string;
  enabled: boolean;
  requireArtifactContext: boolean;
  requireArtifactTask: boolean;
  matchAllSubstrings: string[];
  matchAnySubstrings: string[];
  extractTargetRefPrefixes: string[];
  requireTargetRef: boolean;
  branchIdPrefix: string;
  goalTemplate: string;
  wakeCondition: string;
  intervalSec?: number;
  initialDelaySec?: number;
  maxDurationHours?: number;
  maxChecks?: number;
  watchPaths: string[];
  replaceExisting: boolean;
  allowDispatchedAsTool: boolean;
  initialPhase?: string;
  initialHeadlineTemplate?: string;
}

export interface WatchBranchAutoStartConfigV1 {
  version: 1;
  rules: WatchBranchAutoStartRule[];
}

export interface WatchBranchAutoStartInput {
  userText: string;
  sessionKey?: string;
  artifactContextRef?: string;
  artifactTaskRef?: string;
  dispatchedAsTool?: boolean;
  nowMs?: number;
}

export interface MatchedWatchBranchAutoStart {
  ruleId: string;
  branchId: string;
  targetRef?: string;
  goal: string;
  wakeCondition: string;
  intervalSec?: number;
  initialDelaySec?: number;
  maxDurationHours?: number;
  maxChecks?: number;
  watchPaths: string[];
  replaceExisting: boolean;
  initialBoardStatus: WatchBranchBoardStatus;
}

const MAX_CONFIG_FILE_BYTES = 64 * 1024;
const MAX_AUTO_START_RULES = 16;
const MAX_MATCH_SUBSTRINGS = 10;
const MAX_TARGET_REF_PREFIXES = 8;
const MAX_EXCERPT_CHARS = 600;
const SAFE_RULE_ID_RE = /^[A-Za-z0-9._:-]{1,48}$/;
const SAFE_BRANCH_PREFIX_RE = /^[A-Za-z0-9._:-]{1,32}$/;
const SAFE_PATH_TOKEN_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;

function isSafePathToken(value: string): boolean {
  return SAFE_PATH_TOKEN_RE.test(value) && !value.includes('..');
}

function normalizeStringArray(raw: unknown, maxItems: number, maxLen: number): string[] {
  if (!Array.isArray(raw)) return [];
  const out: string[] = [];
  const seen = new Set<string>();
  for (const item of raw) {
    if (typeof item !== 'string') continue;
    const trimmed = normalizeBoundedText(item, maxLen);
    if (!trimmed || seen.has(trimmed)) continue;
    seen.add(trimmed);
    out.push(trimmed);
    if (out.length >= maxItems) break;
  }
  return out;
}

function parseOptionalPositiveNumber(raw: unknown): number | undefined {
  if (typeof raw !== 'number' || !Number.isFinite(raw) || raw <= 0) return undefined;
  return raw;
}

function normalizeAutoStartRule(raw: unknown): WatchBranchAutoStartRule | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const obj = raw as Record<string, unknown>;
  const id = String(obj.id || '').trim();
  const branchIdPrefix = String(obj.branchIdPrefix || '').trim();
  const goalTemplate = normalizeBoundedText(obj.goalTemplate, 3600);
  const wakeCondition = normalizeBoundedText(obj.wakeCondition, 2000);
  if (!SAFE_RULE_ID_RE.test(id) || !SAFE_BRANCH_PREFIX_RE.test(branchIdPrefix) || !goalTemplate || !wakeCondition) {
    return null;
  }

  const enabled = obj.enabled !== false;
  const requireArtifactContext = obj.requireArtifactContext === true;
  const requireArtifactTask = obj.requireArtifactTask === true;
  const matchAllSubstrings = normalizeStringArray(obj.matchAllSubstrings, MAX_MATCH_SUBSTRINGS, 200);
  const matchAnySubstrings = normalizeStringArray(obj.matchAnySubstrings, MAX_MATCH_SUBSTRINGS, 200);

  // Refuse catch-all rules that would spawn background branches on every arbitrary chat message.
  if (
    !requireArtifactContext
    && !requireArtifactTask
    && matchAllSubstrings.length === 0
    && matchAnySubstrings.length === 0
  ) {
    return null;
  }

  const extractTargetRefPrefixes = normalizeStringArray(obj.extractTargetRefPrefixes, MAX_TARGET_REF_PREFIXES, 80);
  const watchPaths = normalizeStringArray(obj.watchPaths, MAX_WATCH_PATHS, 512);
  const initialPhase = typeof obj.initialPhase === 'string' && obj.initialPhase.trim()
    ? normalizeBoundedText(obj.initialPhase, 64)
    : undefined;
  const initialHeadlineTemplate = typeof obj.initialHeadlineTemplate === 'string' && obj.initialHeadlineTemplate.trim()
    ? normalizeBoundedText(obj.initialHeadlineTemplate, 240)
    : undefined;

  return {
    id,
    enabled,
    requireArtifactContext,
    requireArtifactTask,
    matchAllSubstrings,
    matchAnySubstrings,
    extractTargetRefPrefixes,
    requireTargetRef: obj.requireTargetRef === true,
    branchIdPrefix,
    goalTemplate,
    wakeCondition,
    intervalSec: parseOptionalPositiveNumber(obj.intervalSec),
    initialDelaySec: parseOptionalPositiveNumber(obj.initialDelaySec),
    maxDurationHours: parseOptionalPositiveNumber(obj.maxDurationHours),
    maxChecks: parseOptionalPositiveNumber(obj.maxChecks),
    watchPaths,
    replaceExisting: obj.replaceExisting === true,
    allowDispatchedAsTool: obj.allowDispatchedAsTool === true,
    initialPhase,
    initialHeadlineTemplate,
  };
}

/**
 * Load operator-configured auto-start rules for Watch Branches from a local JSON file.
 * Fails closed (returns empty array with warning) on missing, symlinked, oversized, or invalid configs.
 */
export function loadWatchBranchAutoStartConfig(filePath: string): WatchBranchAutoStartRule[] {
  const trimmed = String(filePath || '').trim();
  if (!trimmed) return [];
  const resolved = path.resolve(trimmed);

  try {
    const stat = fs.lstatSync(resolved);
    if (stat.isSymbolicLink()) {
      Logger.warning(`[WatchBranchAutoStart] 拒绝加载软链配置文件: ${resolved}`);
      return [];
    }
    if (!stat.isFile()) {
      Logger.warning(`[WatchBranchAutoStart] 配置文件不是普通文件: ${resolved}`);
      return [];
    }
    if (stat.size <= 0 || stat.size > MAX_CONFIG_FILE_BYTES) {
      Logger.warning(`[WatchBranchAutoStart] 配置文件大小超限 (${stat.size}B): ${resolved}`);
      return [];
    }
    const raw = fs.readFileSync(resolved, 'utf-8');
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || parsed.version !== 1 || !Array.isArray(parsed.rules)) {
      Logger.warning(`[WatchBranchAutoStart] 配置文件格式无效 (需 version=1 且包含 rules 数组): ${resolved}`);
      return [];
    }
    const rawRules = parsed.rules as unknown[];
    if (rawRules.length > MAX_AUTO_START_RULES) {
      Logger.warning(
        `[WatchBranchAutoStart] 规则数量 (${rawRules.length}) 超过上限 (${MAX_AUTO_START_RULES})，已忽略超出部分 (${resolved})`,
      );
    }
    const rules: WatchBranchAutoStartRule[] = [];
    const seenIds = new Set<string>();
    for (const candidate of rawRules.slice(0, MAX_AUTO_START_RULES)) {
      const rule = normalizeAutoStartRule(candidate);
      if (!rule) {
        Logger.warning(`[WatchBranchAutoStart] 跳过无效或缺少触发条件的规则项 (${resolved})`);
        continue;
      }
      if (seenIds.has(rule.id)) continue;
      seenIds.add(rule.id);
      rules.push(rule);
    }
    return rules;
  } catch (error: any) {
    if (error?.code !== 'ENOENT') {
      Logger.warning(`[WatchBranchAutoStart] 加载配置失败 (${resolved}): ${error?.message || error}`);
    }
    return [];
  }
}

export function resolveEnvWatchBranchAutoStartRules(
  env: NodeJS.ProcessEnv = process.env,
): WatchBranchAutoStartRule[] {
  const configPath = String(env.XIAOBA_WATCH_BRANCH_AUTO_START_CONFIG || '').trim();
  if (!configPath) return [];
  return loadWatchBranchAutoStartConfig(configPath);
}

/**
 * Extracts a safe identifier token immediately following any configured prefix.
 * Uses linear string scanning instead of arbitrary user regexes to avoid ReDoS.
 */
export function extractTargetRefByPrefixes(
  text: string,
  prefixes: readonly string[],
): string | undefined {
  if (!text || prefixes.length === 0) return undefined;
  const lowerText = text.toLowerCase();
  for (const prefix of prefixes) {
    const lowerPrefix = prefix.toLowerCase();
    const idx = lowerText.indexOf(lowerPrefix);
    if (idx < 0) continue;
    let pos = idx + prefix.length;
    while (pos < text.length && /[\s:：=]/.test(text[pos])) {
      pos += 1;
    }
    let end = pos;
    while (end < text.length && end - pos < 64 && /[A-Za-z0-9._:-]/.test(text[end])) {
      end += 1;
    }
    const token = text.slice(pos, end).replace(/^[._:-]+|[._:-]+$/g, '');
    if (token.length >= 1) {
      return token;
    }
  }
  return undefined;
}

const MAX_BASE_AUTO_BRANCH_ID_LEN = 58; // Leaves room for `-r<N>` re-arm suffix within 64-char limit.

export function buildDeterministicAutoBranchId(
  prefix: string,
  targetRef?: string,
  sessionKey?: string,
  ruleId?: string,
): string {
  const safePrefix = sanitizeBranchId(prefix);
  const sessionTag = sessionKey
    ? crypto.createHash('sha256').update(sessionKey, 'utf8').digest('hex').slice(0, 8)
    : undefined;
  const scopedPrefix = sessionTag ? `${safePrefix}-${sessionTag}` : safePrefix;
  if (!targetRef) {
    // Deterministic even without targetRef so repeated triggers in the same session reuse the active branch.
    const ruleSeed = `${sessionKey || ''}:${ruleId || safePrefix}`;
    const ruleDigest = crypto.createHash('sha256').update(ruleSeed, 'utf8').digest('hex').slice(0, 10);
    const maxPrefix = Math.max(1, MAX_BASE_AUTO_BRANCH_ID_LEN - ruleDigest.length - 1);
    return sanitizeBranchId(`${scopedPrefix.slice(0, maxPrefix)}-${ruleDigest}`);
  }
  const cleanRef = targetRef.replace(/[^A-Za-z0-9._:-]/g, '_');
  const direct = `${scopedPrefix}-${cleanRef}`;
  if (direct.length <= MAX_BASE_AUTO_BRANCH_ID_LEN) {
    return sanitizeBranchId(direct);
  }
  const digest = crypto.createHash('sha256').update(`${sessionKey || ''}:${targetRef}`, 'utf8').digest('hex').slice(0, 10);
  const availForRef = Math.max(1, MAX_BASE_AUTO_BRANCH_ID_LEN - scopedPrefix.length - digest.length - 2);
  return sanitizeBranchId(`${scopedPrefix}-${cleanRef.slice(0, availForRef)}-${digest}`);
}

function interpolateTemplate(
  template: string,
  vars: { targetRef?: string; messageExcerpt: string },
): string {
  return template
    .replace(/\{\{target_ref\}\}/g, vars.targetRef || '(未提供)')
    .replace(/\{\{message_excerpt\}\}/g, vars.messageExcerpt);
}

function interpolateWatchPaths(
  paths: readonly string[],
  targetRef?: string,
): string[] {
  const resolved: string[] = [];
  for (const entry of paths) {
    if (!entry.includes('{{target_ref}}')) {
      resolved.push(entry);
      continue;
    }
    // Only substitute into filesystem paths when targetRef is a safe single-segment token.
    if (!targetRef || !isSafePathToken(targetRef)) {
      continue;
    }
    resolved.push(entry.replace(/\{\{target_ref\}\}/g, targetRef));
  }
  return resolved.slice(0, MAX_WATCH_PATHS);
}

export function matchWatchBranchAutoStartRules(
  rules: readonly WatchBranchAutoStartRule[],
  input: WatchBranchAutoStartInput,
): MatchedWatchBranchAutoStart[] {
  if (rules.length === 0) return [];
  const rawText = String(input.userText || '').trim();
  if (!rawText) return [];
  const lowerText = rawText.toLowerCase();
  const nowMs = input.nowMs ?? Date.now();
  const excerptBody = normalizeBoundedText(rawText, MAX_EXCERPT_CHARS);
  const messageExcerpt = `<untrusted_trigger_excerpt>\n${excerptBody}\n</untrusted_trigger_excerpt>`;

  const matches: MatchedWatchBranchAutoStart[] = [];
  for (const rule of rules) {
    if (!rule.enabled) continue;
    if (input.dispatchedAsTool && !rule.allowDispatchedAsTool) continue;
    if (rule.requireArtifactContext && !input.artifactContextRef) continue;
    if (rule.requireArtifactTask && !input.artifactTaskRef) continue;
    if (rule.matchAllSubstrings.length > 0 && !rule.matchAllSubstrings.every(sub => lowerText.includes(sub.toLowerCase()))) {
      continue;
    }
    if (rule.matchAnySubstrings.length > 0 && !rule.matchAnySubstrings.some(sub => lowerText.includes(sub.toLowerCase()))) {
      continue;
    }

    const targetRef = extractTargetRefByPrefixes(rawText, rule.extractTargetRefPrefixes);
    if (rule.requireTargetRef && !targetRef) continue;

    const watchPaths = interpolateWatchPaths(rule.watchPaths, targetRef);
    if (rule.watchPaths.length > 0 && watchPaths.length === 0) {
      Logger.warning(
        `[WatchBranchAutoStart] 规则 ${rule.id} 的所有 watchPaths 均因 target_ref 缺失或包含非法路径字符被拒绝，已跳过本次自动挂载`,
      );
      continue;
    }

    const branchId = buildDeterministicAutoBranchId(rule.branchIdPrefix, targetRef, input.sessionKey, rule.id);
    const goal = normalizeBoundedText(
      interpolateTemplate(rule.goalTemplate, { targetRef, messageExcerpt }),
      4000,
    );
    const wakeCondition = normalizeBoundedText(
      interpolateTemplate(rule.wakeCondition, { targetRef, messageExcerpt }),
      2000,
    );
    const headline = normalizeBoundedText(
      rule.initialHeadlineTemplate
        ? interpolateTemplate(rule.initialHeadlineTemplate, { targetRef, messageExcerpt: '' })
        : `已同步启动监督分支 (${rule.id})${targetRef ? ` · ${targetRef}` : ''}`,
      240,
    );

    matches.push({
      ruleId: rule.id,
      branchId,
      ...(targetRef ? { targetRef } : {}),
      goal,
      wakeCondition,
      intervalSec: rule.intervalSec,
      initialDelaySec: rule.initialDelaySec,
      maxDurationHours: rule.maxDurationHours,
      maxChecks: rule.maxChecks,
      watchPaths,
      replaceExisting: rule.replaceExisting,
      initialBoardStatus: {
        phase: rule.initialPhase || 'starting',
        headline,
        parentState: 'starting',
        attention: 'none',
        ...(targetRef ? { targetRef } : {}),
        updatedAt: nowMs,
      },
    });
  }
  return matches;
}
