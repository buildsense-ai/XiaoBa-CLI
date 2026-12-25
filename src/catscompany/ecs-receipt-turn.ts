import { AsyncLocalStorage } from 'node:async_hooks';
import { createHash } from 'node:crypto';
import { mkdtemp, open, rename, rm, statfs } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { McpBridgeClient } from '../mcp/mcp-tool-bridge';
import type { ChannelCallbacks, ToolExecutionResult } from '../types/tool';
import { ecsZipSize, packEcsArtifact } from './ecs-artifact-zip';
import { validSoftwareResolve } from './ecs-software';
import { catsUploadRejection, CHAT_ATTACHMENT_MAX, DELIVERY_MAX, downloadMessage } from './upload';

interface EcsReceiptTurn {
  quoteId: string;
  jobId?: string;
  jobIds: Set<string>;
  machineIndex?: number;
  sessionKey: string;
  topic: string;
  channel: ChannelCallbacks;
  isCurrent: () => boolean;
  canFetchSoftware?: () => boolean;
  active: boolean;
}

// Bind the dispatcher's original route, never an identifier parsed from log text.
const turns = new AsyncLocalStorage<EcsReceiptTurn>();
export async function withEcsReceipt<T>(binding: Omit<EcsReceiptTurn, 'active' | 'jobIds'>, run: () => Promise<T>): Promise<T> {
  const turn = { ...binding, jobIds: new Set(binding.jobId ? [binding.jobId] : []), active: true };
  try { return await turns.run(turn, run); } finally { turn.active = false; }
}

// A platform observation has no canonical user message. Keep local send_file out of
// its tool list and handle stale calls without inspecting the requested local path.
export function ecsReceiptSendFileBlock(): string | undefined {
  const turn = turns.getStore();
  if (!turn) return undefined;
  if (!turn.active || !turn.isCurrent()) return '原回执回合已失效，停止交付。';
  const reason = 'ECS 回执不能用 send_file 发送本地文件。不要重复调用或要求用户回复以解锁。';
  return reason + (turn.jobId
    ? '本轮用 catsco_compute mode=ecs 和原 quote_id、job_id 查 list_artifacts，选定未交付的 artifact_id 后用 action=get_artifact deliver_to_chat=true 发到原会话，核实 delivered=true。'
    : '本轮没有绑定作业，等待对应的作业回执交付已保存的产物。');
}

export function checkEcsReceiptCall(tool: string, args: Record<string, unknown>, sessionKey?: string, topic?: string): boolean {
  const turn = turns.getStore();
  if (tool === 'catsco_compute') {
    if (args.action === 'software_resolve' && !validSoftwareResolve(args)) return false;
    // Ordinary turns retain same-region fetches; only a bound ready receipt
    // may opt into public mirrors. Validate the same closed shape in both.
    if (args.action === 'software_fetch') {
      if (args.mode !== 'ecs' || typeof args.quote_id !== 'string' || !args.quote_id
        || ((turn || 'machine_index' in args) && (typeof args.machine_index !== 'number'
          || !Number.isSafeInteger(args.machine_index) || args.machine_index < 0))
        || typeof args.software_id !== 'string'
        || !/^[a-z0-9][a-z0-9._-]{0,47}@[a-z0-9][a-z0-9._-]{0,47}\/linux-(x64|arm64)$/.test(args.software_id)
        || ('software_source' in args && args.software_source !== 'internal' && !(turn && args.software_source === 'mirrors'))
        || ('timeout_seconds' in args && (typeof args.timeout_seconds !== 'number'
          || !Number.isSafeInteger(args.timeout_seconds) || args.timeout_seconds < 10 || args.timeout_seconds > 120))
        || !Object.keys(args).every(key => ['mode', 'action', 'quote_id', 'machine_index', 'software_id',
          'software_source', 'timeout_seconds'].includes(key))) return false;
    }
    if (args.action !== 'software_fetch' && 'software_source' in args) return false;
    if (args.action === 'software_catalog' && (args.mode !== 'ecs'
      || !Object.keys(args).every(key => ['mode', 'action', 'quote_id'].includes(key)))) return false;
  }
  if (!turn) return tool !== 'catsco_compute' || !args.deliver_to_chat;
  if (!turn.active || !turn.isCurrent() || tool !== 'catsco_compute' || args.mode !== 'ecs'
    || sessionKey !== turn.sessionKey || topic !== turn.topic
    || (turn.machineIndex !== undefined && args.machine_index !== undefined && args.machine_index !== turn.machineIndex)) return false;
  // Resolve takes no quote or machine fields, but still requires the live ready
  // claim for this machine. A catalog lookup retains its old read-only scope.
  if (args.action === 'software_resolve') {
    return turn.machineIndex !== undefined && Number.isSafeInteger(turn.machineIndex)
      && turn.machineIndex >= 0 && turn.canFetchSoftware?.() === true;
  }
  if (args.action === 'software_catalog') {
    return args.quote_id === undefined || args.quote_id === turn.quoteId;
  }
  if (args.quote_id !== turn.quoteId) return false;
  if (args.action === 'exec' && args.background === true && typeof args.job_id === 'string'
    && /^[a-zA-Z0-9_-]{1,48}$/.test(args.job_id)) turn.jobIds.add(args.job_id);
  if (args.action === 'software_fetch') {
    return turn.machineIndex !== undefined && turn.canFetchSoftware?.() === true;
  }
  if (args.deliver_to_chat && (args.action !== 'get_artifact' || !turn.jobId || turn.jobId !== args.job_id)) return false;
  switch (args.action) {
    case 'status': case 'exec': case 'put_file': case 'get_file': case 'release': case 'bill_evidence': return true;
    case 'exec_logs': case 'exec_status': case 'collect': case 'list_artifacts': case 'get_artifact':
      return !turn.jobId || (typeof args.job_id === 'string' && turn.jobIds.has(args.job_id));
    default: return false;
  }
}

function isSafeFilename(name: string): boolean {
  return name.length > 0 && Buffer.byteLength(name) <= 255
    && !/[/\\:*?"<>|\x00-\x1f\x7f\u202a-\u202e\u2066-\u2069\ud800-\udfff]/u.test(name)
    && !/[. ]$/.test(name) && !/^(con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³]) *(\.|$)/i.test(name);
}

// Leave headroom on the temporary volume. The upload policy belongs to the server.
async function hasStagingSpace(dir: string, bytes: number): Promise<boolean> {
  const volume = await statfs(dir);
  return bytes <= volume.bavail * volume.bsize * 0.95;
}

function isStorageFull(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException | undefined)?.code;
  return code === 'ENOSPC' || code === 'EDQUOT';
}

const failureMessages = {
  ecs_link_failed: '未取得可用的私有 ZOS 下载链接，请检查服务端和会话权限，未发送大附件。',
  ecs_receipt_scope: '仅可在对应 ECS 作业的有效回执中交付附件。',
  ecs_delivery_cancelled: '原会话回合已失效，已停止交付附件。',
  ecs_artifact_read_failed: '无法完整读取产物，未发送附件。请用 list_artifacts 核对本作业已保存的文件。',
  ecs_staging_full: '本地临时空间不足，未发送。请释放空间或选择本作业已保存的较小结果。',
  ecs_chat_too_large: '服务端拒绝了此附件的大小，未发送。请从 list_artifacts 选取本作业已保存的精简结果；如需完整文件，请先与用户确认其他交付方式，勿重复上传。',
  ecs_artifact_hash_mismatch: '产物 SHA-256 校验不一致，未发送附件。',
  ecs_zip_failed: '原格式不受支持，无法打包为 ZIP，未发送。请从本作业已保存的产物中选取较小或其他格式的结果。',
  ecs_type_unsupported: '聊天不支持此 ZIP，未发送。请改选本作业已保存的其他格式，勿重复套包。',
  ecs_chat_send_failed: '聊天附件发送失败或未确认，请核对原聊天记录，勿重复发送。',
};

function fail(errorCode: keyof typeof failureMessages): ToolExecutionResult {
  return { ok: false, errorCode, message: failureMessages[errorCode], retryable: false };
}

export async function deliverEcsArtifact(client: McpBridgeClient, args: Record<string, unknown>): Promise<ToolExecutionResult> {
  const turn = turns.getStore();
  if (!turn || args.deliver_to_chat !== true || typeof args.artifact_id !== 'string' || !args.artifact_id
    || !checkEcsReceiptCall('catsco_compute', args, turn.sessionKey, turn.topic)) return fail('ecs_receipt_scope');
  const isCurrent = () => turn.active && turn.isCurrent();
  const readFailed = fail('ecs_artifact_read_failed');
  const cancelled = fail('ecs_delivery_cancelled');
  let dir: string | undefined;
  try {
    dir = await mkdtemp(join(tmpdir(), 'ecs-result-'));
    const hash = createHash('sha256');
    const file = join(dir, 'data');
    const handle = await open(file, 'wx', 0o600);
    let offset = 0;
    let size = 0;
    let sha = '';
    let name = '';
    const limit = 1024 * 1024;
    try {
      do {
        if (!isCurrent()) return cancelled;
        const reply = await client.callTool('catsco_compute', {
          mode: 'ecs', action: 'get_artifact', quote_id: turn.quoteId, job_id: turn.jobId,
          artifact_id: args.artifact_id, offset_bytes: offset, max_bytes: limit,
          ...(offset === 0 ? { chat_link_topic: turn.topic } : {}),
        });
        if (!isCurrent()) return cancelled;
        const data = reply.structured as Record<string, unknown> | undefined;
        if (offset === 0 && !reply.isError && data?.artifact_id === args.artifact_id
          && typeof data.size === 'number' && data.size > CHAT_ATTACHMENT_MAX) {
          if (!Number.isSafeInteger(data.size) || data.size > DELIVERY_MAX || typeof data.name !== 'string'
            || typeof data.sha256 !== 'string' || !/^[a-f0-9]{64}$/.test(data.sha256)
            || data.content_base64 !== undefined || !turn.channel.sendDownloadLink) return fail('ecs_link_failed');
          let text: string;
          try { text = downloadMessage(data.chat_link); } catch { return fail('ecs_link_failed'); }
          if (!isCurrent()) return cancelled;
          try { await turn.channel.sendDownloadLink(turn.topic, text); } catch { return fail('ecs_chat_send_failed'); }
          return { ok: true, content: JSON.stringify({ delivered: true, delivery: 'chat_link', name: data.name,
            size: data.size, sha256: data.sha256 }) };
        }
        if (reply.isError || !data || data.artifact_id !== args.artifact_id || data.offset_bytes !== offset
          || typeof data.content_base64 !== 'string' || data.content_base64.length > 4 * Math.ceil(limit / 3)) return readFailed;
        if (offset === 0) {
          if (typeof data.size !== 'number' || !Number.isSafeInteger(data.size) || data.size < 0
            || typeof data.sha256 !== 'string' || !/^[a-f0-9]{64}$/.test(data.sha256)
            || typeof data.name !== 'string' || !isSafeFilename(data.name)) return readFailed;
          if (!await hasStagingSpace(dir, data.size)) return fail('ecs_staging_full');
          size = data.size;
          sha = data.sha256;
          name = data.name;
        }
        const bytes = Buffer.from(data.content_base64, 'base64');
        if (data.sha256 !== sha) return fail('ecs_artifact_hash_mismatch');
        if (data.size !== size || data.name !== name || bytes.length !== Math.min(limit, size - offset)
          || bytes.toString('base64') !== data.content_base64) return readFailed;
        offset += bytes.length;
        if (data.next_offset_bytes !== (offset < size ? offset : undefined)) return readFailed;
        await handle.writeFile(bytes);
        hash.update(bytes);
      } while (offset < size);
    } finally { await handle.close(); }
    if (hash.digest('hex') !== sha) return fail('ecs_artifact_hash_mismatch');
    const target = join(dir, name);
    if (file !== target) await rename(file, target);
    if (!isCurrent()) return cancelled;
    const original = { name, size, sha256: sha };
    try {
      await turn.channel.sendFile(turn.topic, target, name);
      return { ok: true, content: JSON.stringify({ delivered: true, ...original }) };
    } catch (error) {
      const rejection = catsUploadRejection(error);
      if (rejection === 'size') return fail('ecs_chat_too_large');
      if (rejection !== 'type') return fail('ecs_chat_send_failed');
      if (/\.zip$/i.test(name)) return fail('ecs_type_unsupported');
    }
    if (!isCurrent()) return cancelled;
    const zipSize = ecsZipSize(name, size);
    if (zipSize === undefined) return fail('ecs_zip_failed');
    if (!await hasStagingSpace(dir, zipSize)) return fail('ecs_staging_full');
    const attachment = await packEcsArtifact(dir, original, isCurrent).catch(error => {
      if (isStorageFull(error)) throw error;
      return null;
    });
    if (!isCurrent()) return cancelled;
    if (attachment === null) return fail('ecs_zip_failed');
    if (!attachment) return fail('ecs_artifact_hash_mismatch');
    try {
      await turn.channel.sendFile(turn.topic, join(dir, attachment.name), attachment.name);
    } catch (error) {
      const rejection = catsUploadRejection(error);
      if (rejection === 'size') return fail('ecs_chat_too_large');
      return fail(rejection === 'type' ? 'ecs_type_unsupported' : 'ecs_chat_send_failed');
    }
    return { ok: true, content: JSON.stringify({ delivered: true, ...original, packaging: 'zip',
      reason: 'unsupported_file_type', attachment }) };
  } catch (error) {
    return isStorageFull(error) ? fail('ecs_staging_full') : readFailed;
  } finally {
    // Cleanup must not turn a confirmed send into a retry or expose the temporary path.
    if (dir) await rm(dir, { recursive: true, force: true, maxRetries: 3 }).catch(() => {});
  }
}
