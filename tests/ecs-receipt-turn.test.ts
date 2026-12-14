import { test } from 'node:test';
import * as assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { checkEcsReceiptCall, deliverEcsArtifact, withEcsReceipt } from '../src/catscompany/ecs-receipt-turn';
import type { McpBridgeClient } from '../src/mcp/mcp-tool-bridge';

const args = { mode: 'ecs', action: 'get_artifact', quote_id: 'q', job_id: 'j', artifact_id: 'f', deliver_to_chat: true };
const binding = { quoteId: 'q', jobId: 'j', machineIndex: 0, sessionKey: 's', topic: 't', isCurrent: () => true,
  channel: { chatId: 't', reply: async () => {}, sendFile: async () => {} } };

test('ECS receipt scope expires for detached calls and cannot cross sessions, topics, jobs or machines', async () => {
  const allowed = (overrides = {}, session = 's', topic = 't') => checkEcsReceiptCall('catsco_compute', { ...args, ...overrides }, session, topic);
  assert.equal(allowed(), false);
  let detached!: Promise<boolean>;
  await withEcsReceipt(binding, async () => {
    assert.equal(allowed(), true);
    assert.equal(allowed({}, 'wrong'), false);
    assert.equal(allowed({}, 's', 'wrong'), false);
    for (const invalid of [{ machine_index: 1 }, { job_id: 'other' }, { quote_id: 'other' }, { mode: 'slurm' }]) assert.equal(allowed(invalid), false);
    detached = new Promise(resolve => setImmediate(() => resolve(allowed())));
  });
  assert.equal(await detached, false);
  assert.equal(checkEcsReceiptCall('catsco_compute', { mode: 'slurm', action: 'confirm' }), true);
});

test('ECS attachment verifies chunks, cleans up on send errors and rejects corrupt results before sending', async () => {
  async function deliver(bytes: Buffer, change = {}, failSend = false) {
    const sha256 = createHash('sha256').update(bytes).digest('hex');
    const paths: string[] = [];
    const client: McpBridgeClient = { close: async () => {}, listTools: async () => [], callTool: async (_, request) => {
      const offset = Number(request.offset_bytes);
      const next = offset + 1024 * 1024;
      return { isError: false, contentText: '', structured: { artifact_id: 'f', size: bytes.length, sha256, name: 'out.bin',
        offset_bytes: offset, content_base64: bytes.subarray(offset, next).toString('base64'),
        next_offset_bytes: next < bytes.length ? next : undefined, ...change } };
    } };
    const channel = { ...binding.channel, sendFile: async (_: string, path: string) => {
      paths.push(path);
      assert.deepEqual(readFileSync(path), bytes);
      if (failSend) throw new Error('disconnected');
    } };
    const result = await withEcsReceipt({ ...binding, channel }, () => deliverEcsArtifact(client, args));
    for (const path of paths) assert.equal(existsSync(dirname(path)), false);
    return [result.ok, paths.length];
  }
  assert.deepEqual(await deliver(Buffer.alloc(0)), [true, 1]);
  assert.deepEqual(await deliver(Buffer.alloc(1024 * 1024 + 9, 42)), [true, 1]);
  assert.deepEqual(await deliver(Buffer.from('42'), {}, true), [false, 1]);
  for (const change of [{ sha256: '0'.repeat(64) }, { size: 1 }, { size: 268435457 }, { name: '../file' },
    { offset_bytes: 1 }, { next_offset_bytes: 2 }, { content_base64: 'NDI=!' }, { artifact_id: 'wrong' }]) {
    assert.deepEqual(await deliver(Buffer.from('42'), change), [false, 0]);
  }
});
