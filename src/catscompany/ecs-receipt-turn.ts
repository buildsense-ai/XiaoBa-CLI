import { AsyncLocalStorage } from 'node:async_hooks';
import { createHash } from 'node:crypto';
import { mkdtemp, open, rename, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { McpBridgeClient } from '../mcp/mcp-tool-bridge';
import type { ChannelCallbacks, ToolExecutionResult } from '../types/tool';

interface EcsReceiptTurn {
  quoteId: string;
  jobId?: string;
  machineIndex?: number;
  sessionKey: string;
  topic: string;
  channel: ChannelCallbacks;
  isCurrent: () => boolean;
  active: boolean;
}

// Bind the dispatcher's original route, never an identifier parsed from log text.
const turns = new AsyncLocalStorage<EcsReceiptTurn>();
export async function withEcsReceipt<T>(binding: Omit<EcsReceiptTurn, 'active'>, run: () => Promise<T>): Promise<T> {
  const turn = { ...binding, active: true };
  try { return await turns.run(turn, run); } finally { turn.active = false; }
}

export function checkEcsReceiptCall(tool: string, args: Record<string, unknown>, sessionKey?: string, topic?: string): boolean {
  const turn = turns.getStore();
  if (!turn) return tool !== 'catsco_compute' || !args.deliver_to_chat;
  if (!turn.active || !turn.isCurrent() || tool !== 'catsco_compute' || args.mode !== 'ecs'
    || args.quote_id !== turn.quoteId || sessionKey !== turn.sessionKey || topic !== turn.topic
    || (turn.machineIndex !== undefined && args.machine_index !== undefined && args.machine_index !== turn.machineIndex)) return false;
  if (args.deliver_to_chat && (args.action !== 'get_artifact' || !turn.jobId || turn.jobId !== args.job_id)) return false;
  switch (args.action) {
    case 'status': case 'exec': case 'put_file': case 'get_file': case 'release': case 'bill_evidence': return true;
    case 'exec_logs': case 'exec_status': case 'collect': case 'list_artifacts': case 'get_artifact':
      return !turn.jobId || args.job_id === turn.jobId;
    default: return false;
  }
}

export async function deliverEcsArtifact(client: McpBridgeClient, args: Record<string, unknown>): Promise<ToolExecutionResult> {
  const turn = turns.getStore();
  const failed: ToolExecutionResult = { ok: false, errorCode: 'ecs_delivery_failed', message: '未确认附件交付，请核对原任务和聊天记录，勿重复发送。' };
  if (!turn?.active || !turn.jobId || args.job_id !== turn.jobId || args.quote_id !== turn.quoteId
    || args.action !== 'get_artifact' || typeof args.artifact_id !== 'string') return failed;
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
        if (!turn.active || !turn.isCurrent()) return failed;
        const reply = await client.callTool('catsco_compute', {
          mode: 'ecs', action: 'get_artifact', quote_id: turn.quoteId, job_id: turn.jobId,
          artifact_id: args.artifact_id, offset_bytes: offset, max_bytes: limit,
        });
        const data = reply.structured as Record<string, unknown> | undefined;
        if (reply.isError || !data || data.artifact_id !== args.artifact_id || data.offset_bytes !== offset
          || typeof data.content_base64 !== 'string' || data.content_base64.length > 4 * Math.ceil(limit / 3)) return failed;
        if (offset === 0) {
          if (typeof data.size !== 'number' || !Number.isSafeInteger(data.size) || data.size < 0 || data.size > 256 * limit
            || typeof data.sha256 !== 'string' || !/^[a-f0-9]{64}$/.test(data.sha256)
            || typeof data.name !== 'string' || !/^[^/\\:\x00-\x1f\x7f]{1,255}$/.test(data.name) || /[. ]$/.test(data.name)) return failed;
          size = data.size;
          sha = data.sha256;
          name = data.name;
        }
        const bytes = Buffer.from(data.content_base64, 'base64');
        if (data.sha256 !== sha || data.size !== size || data.name !== name || bytes.length !== Math.min(limit, size - offset)
          || bytes.toString('base64') !== data.content_base64) return failed;
        offset += bytes.length;
        if (data.next_offset_bytes !== (offset < size ? offset : undefined)) return failed;
        await handle.writeFile(bytes);
        hash.update(bytes);
      } while (offset < size);
    } finally { await handle.close(); }
    if (hash.digest('hex') !== sha) return failed;
    const target = join(dir, name);
    if (file !== target) await rename(file, target);
    if (!turn.active || !turn.isCurrent()) return failed;
    await turn.channel.sendFile(turn.topic, target, name);
    return { ok: true, content: JSON.stringify({ delivered: true, name, size, sha256: sha }) };
  } catch { return failed; } finally {
    if (dir) await rm(dir, { recursive: true, force: true, maxRetries: 3 });
  }
}
