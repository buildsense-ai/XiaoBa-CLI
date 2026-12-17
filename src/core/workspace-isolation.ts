import * as crypto from 'crypto';
import * as fs from 'fs';
import * as path from 'path';
import type { ExecutionScope } from '../types/session-identity';
import type { ToolExecutionContext } from '../types/tool';

export const MULTI_USER_WORKSPACE_ISOLATION_ENV = 'XIAOBA_MULTI_USER_WORKSPACE_ISOLATION';

export type IsolatedWorkspaceScopeKind = 'user' | 'group';

export interface IsolatedWorkspaceScope {
  kind: IsolatedWorkspaceScopeKind;
  baseRoot: string;
  userId: string;
  topicId?: string;
  sessionKey: string;
  workDir: string;
  tmpDir: string;
}

export type IsolatedWorkspaceResolution =
  | { active: false }
  | { active: true; ok: true; scope: IsolatedWorkspaceScope }
  | { active: true; ok: false; reason: string };

export type IsolatedSendFileDecision =
  | { ok: true }
  | { ok: false; errorCode: 'PERMISSION_DENIED'; message: string };

const SAFE_SEGMENT_RE = /^[a-z0-9][a-z0-9._-]{0,63}$/;
const INVALID_ACTOR_IDS = new Set(['unknown', 'unknown_actor']);
const INVALID_TOPIC_IDS = new Set(['unknown', 'unknown_topic']);
const TRUSTED_RECEIPT_PERMISSIONS_SOURCES = new Set([
  'service_run_receipt',
  'compute_task_receipt',
]);

export function isMultiUserWorkspaceIsolationEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  const raw = String(env[MULTI_USER_WORKSPACE_ISOLATION_ENV] ?? '').trim().toLowerCase();
  return raw === '1' || raw === 'true';
}

export function sanitizeWorkspaceScopeSegment(raw: string | undefined): string | null {
  const trimmed = String(raw ?? '').trim();
  if (!trimmed) return null;
  if (trimmed !== '.' && trimmed !== '..' && SAFE_SEGMENT_RE.test(trimmed)) {
    return trimmed;
  }
  const hash = crypto.createHash('sha256').update(trimmed).digest('hex').slice(0, 12);
  const cleaned = trimmed
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, '_')
    .replace(/^[._-]+|[._-]+$/g, '')
    .slice(0, 48);
  return cleaned ? `${cleaned}-${hash}` : `id-${hash}`;
}

export function getIsolatedUnavailableDir(baseRoot: string, sessionKey?: string): string {
  const segment = sanitizeWorkspaceScopeSegment(sessionKey) || 'unknown';
  return path.join(path.resolve(baseRoot || process.cwd()), 'tmp', 'isolated-unavailable', segment);
}

export function ensureIsolatedUnavailableDir(baseRoot: string, sessionKey?: string): string {
  const dir = getIsolatedUnavailableDir(baseRoot, sessionKey);
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

export function resolveIsolatedWorkspaceScope(
  baseRoot: string,
  executionScope?: ExecutionScope,
  fallbackSessionKey?: string,
  env: NodeJS.ProcessEnv = process.env,
  surface?: string,
): IsolatedWorkspaceResolution {
  if (!isMultiUserWorkspaceIsolationEnabled(env)) {
    return { active: false };
  }

  const isCatsCo = surface === 'catscompany' || executionScope?.source === 'catscompany';
  if (!isCatsCo) {
    return { active: false };
  }

  if (!executionScope || executionScope.source !== 'catscompany') {
    return {
      active: true,
      ok: false,
      reason: '多用户工作区隔离已开启，但当前请求缺少 CatsCo 执行身份，已拒绝访问本地工作区。',
    };
  }

  const isTrustedReceiptScope = TRUSTED_RECEIPT_PERMISSIONS_SOURCES.has(
    String(executionScope.permissionsSource ?? '').trim(),
  );
  const isTrustedScope = (executionScope.identityTrust === 'server_canonical' && executionScope.isTrusted)
    || isTrustedReceiptScope;
  if (!isTrustedScope) {
    return {
      active: true,
      ok: false,
      reason: '多用户工作区隔离已开启，当前消息身份未通过服务端可信校验，已拒绝访问本地工作区。',
    };
  }

  const rawActorUserId = String(executionScope.actorUserId ?? '').trim();
  const userSegment = INVALID_ACTOR_IDS.has(rawActorUserId.toLowerCase())
    ? null
    : sanitizeWorkspaceScopeSegment(rawActorUserId);
  if (!userSegment) {
    return {
      active: true,
      ok: false,
      reason: '多用户工作区隔离已开启，但当前请求缺少有效的 actorUserId，已拒绝访问本地工作区。',
    };
  }

  const rawSessionKey = executionScope.sessionKey || fallbackSessionKey;
  const sessionSegment = sanitizeWorkspaceScopeSegment(rawSessionKey);
  if (!sessionSegment) {
    return {
      active: true,
      ok: false,
      reason: '多用户工作区隔离已开启，但当前请求缺少有效的 sessionKey，已拒绝访问本地工作区。',
    };
  }

  const resolvedBaseRoot = path.resolve(baseRoot || process.cwd());
  const tmpDir = path.join(resolvedBaseRoot, 'tmp', 'sessions', sessionSegment);

  if (executionScope.topicType === 'p2p') {
    const trimmedTopicId = String(executionScope.topicId ?? '').trim();
    return {
      active: true,
      ok: true,
      scope: {
        kind: 'user',
        baseRoot: resolvedBaseRoot,
        userId: rawActorUserId,
        topicId: trimmedTopicId || undefined,
        sessionKey: String(rawSessionKey).trim(),
        workDir: path.join(resolvedBaseRoot, 'work', 'users', userSegment),
        tmpDir,
      },
    };
  }

  if (executionScope.topicType === 'group') {
    const rawTopicId = String(executionScope.topicId ?? '').trim();
    const topicSegment = INVALID_TOPIC_IDS.has(rawTopicId.toLowerCase())
      ? null
      : sanitizeWorkspaceScopeSegment(rawTopicId);
    if (!topicSegment) {
      return {
        active: true,
        ok: false,
        reason: '多用户工作区隔离已开启，但当前群聊请求缺少有效的 topicId，已拒绝访问本地工作区。',
      };
    }
    return {
      active: true,
      ok: true,
      scope: {
        kind: 'group',
        baseRoot: resolvedBaseRoot,
        userId: rawActorUserId,
        topicId: rawTopicId,
        sessionKey: String(rawSessionKey).trim(),
        workDir: path.join(resolvedBaseRoot, 'work', 'groups', topicSegment),
        tmpDir,
      },
    };
  }

  return {
    active: true,
    ok: false,
    reason: '多用户工作区隔离已开启，但当前请求缺少有效的会话类型（p2p/group），已拒绝访问本地工作区。',
  };
}

export function ensureIsolatedWorkspaceDirs(scope: IsolatedWorkspaceScope): void {
  fs.mkdirSync(scope.workDir, { recursive: true });
  fs.mkdirSync(scope.tmpDir, { recursive: true });
}

/**
 * Resolves symlinks for `targetPath` even when the leaf file or nested parent
 * directories do not exist yet, by climbing to the nearest existing ancestor.
 */
export function resolveSafeRealPath(targetPath: string): string {
  const absolute = path.resolve(targetPath);
  const pending: string[] = [];
  let cursor = absolute;

  while (true) {
    try {
      const realAncestor = fs.realpathSync(cursor);
      return pending.length > 0 ? path.join(realAncestor, ...pending) : realAncestor;
    } catch {
      const parent = path.dirname(cursor);
      if (parent === cursor) {
        return absolute;
      }
      pending.unshift(path.basename(cursor));
      cursor = parent;
    }
  }
}

export function isPathWithinDirectory(candidatePath: string, rootDirectory: string): boolean {
  const candidate = normalizeForCompare(resolveSafeRealPath(candidatePath));
  const root = normalizeForCompare(resolveSafeRealPath(rootDirectory));
  if (candidate === root) return true;
  const prefix = root.endsWith(path.sep) ? root : `${root}${path.sep}`;
  return candidate.startsWith(prefix);
}

export function isDirectoryAllowedForIsolatedCwd(
  directory: string,
  scope: IsolatedWorkspaceScope,
): boolean {
  return isPathWithinDirectory(directory, scope.workDir)
    || isPathWithinDirectory(directory, scope.tmpDir);
}

export function resolveContextIsolatedWorkspace(
  context: Pick<
    ToolExecutionContext,
    'workspaceRoot' | 'workingDirectory' | 'executionScope' | 'sessionId' | 'surface' | 'deviceRpcReceiver'
  >,
  env: NodeJS.ProcessEnv = process.env,
): IsolatedWorkspaceResolution {
  // Explicit-device RPC receivers (thin_tool_rpc / device_rpc) execute already-authorized
  // remote tool calls on the target device's own working directory, not inside a shared
  // cloud bot's agent_self multi-user workspace.
  if (context.deviceRpcReceiver) {
    return { active: false };
  }
  const baseRoot = context.workspaceRoot || context.workingDirectory || process.cwd();
  return resolveIsolatedWorkspaceScope(
    baseRoot,
    context.executionScope,
    context.executionScope?.sessionKey || context.sessionId,
    env,
    context.surface,
  );
}

export function validateIsolatedSendFilePath(
  absolutePath: string,
  context: Pick<
    ToolExecutionContext,
    'workspaceRoot' | 'workingDirectory' | 'executionScope' | 'sessionId' | 'surface' | 'deviceRpcReceiver'
  >,
  env: NodeJS.ProcessEnv = process.env,
): IsolatedSendFileDecision {
  const resolution = resolveContextIsolatedWorkspace(context, env);
  if (!resolution.active) return { ok: true };
  if (!resolution.ok) {
    return {
      ok: false,
      errorCode: 'PERMISSION_DENIED',
      message: resolution.reason,
    };
  }

  const { scope } = resolution;
  if (isPathWithinDirectory(absolutePath, scope.workDir) || isPathWithinDirectory(absolutePath, scope.tmpDir)) {
    return { ok: true };
  }

  if (scope.kind === 'group') {
    return {
      ok: false,
      errorCode: 'PERMISSION_DENIED',
      message: [
        '该文件不在当前群聊的隔离工作区或当前会话临时目录内，已阻止通过 send_file 外发。',
        `当前群聊共享目录: ${scope.workDir}`,
        `当前会话临时目录: ${scope.tmpDir}`,
        '如属于其他群聊、用户私聊目录或历史归档目录的文件，请勿发送；如为本群协作所需文件，请确认其位于当前群聊共享目录或让成员重新上传。',
      ].join('\n'),
    };
  }

  return {
    ok: false,
    errorCode: 'PERMISSION_DENIED',
    message: [
      '该文件不在当前用户的隔离工作区或当前会话临时目录内，已阻止通过 send_file 外发。',
      `当前用户专属目录: ${scope.workDir}`,
      `当前会话临时目录: ${scope.tmpDir}`,
      '如属于其他用户、群聊目录或历史归档目录的文件，请勿发送；如为当前用户自己的文件，请确认其位于当前专属目录或让用户重新上传。',
    ].join('\n'),
  };
}

export function withIsolatedTempEnvironment(
  env: NodeJS.ProcessEnv,
  context: Pick<
    ToolExecutionContext,
    'workspaceRoot' | 'workingDirectory' | 'executionScope' | 'sessionId' | 'surface' | 'deviceRpcReceiver'
  >,
  flagEnv: NodeJS.ProcessEnv = process.env,
): NodeJS.ProcessEnv {
  const resolution = resolveContextIsolatedWorkspace(context, flagEnv);
  if (!resolution.active || !resolution.ok) {
    return env;
  }
  ensureIsolatedWorkspaceDirs(resolution.scope);
  return {
    ...env,
    TMPDIR: resolution.scope.tmpDir,
    TEMP: resolution.scope.tmpDir,
    TMP: resolution.scope.tmpDir,
  };
}

function normalizeForCompare(filePath: string): string {
  const resolved = path.resolve(filePath);
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}
