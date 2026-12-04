import { describe, test, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { buildRuntimeContextMessage, buildRuntimeContextText } from '../src/core/runtime-context-builder';
import { clearActiveCommandsForTest, registerActiveCommand } from '../src/utils/active-commands';
import {
  setMachineResourceSnapshotForTest,
  __resetMachineResourceCacheForTest,
} from '../src/utils/machine-resources';

const GIB = 1024 ** 3;

function injectSnapshot(): void {
  setMachineResourceSnapshotForTest({
    platform: 'linux',
    cpuCount: 2,
    totalMemoryBytes: 3.6 * GIB,
    availableMemoryBytes: 1.2 * GIB,
    swapTotalBytes: 10 * GIB,
    swapFreeBytes: 8 * GIB,
    load1: 0.4,
    sampledAt: Date.now(),
  });
}

afterEach(() => {
  delete process.env.XIAOBA_MACHINE_RESOURCES;
  clearActiveCommandsForTest();
  __resetMachineResourceCacheForTest();
});

describe('runtime context machine resources', () => {
  test('injects the live machine resource section into the transient runtime context', () => {
    injectSnapshot();
    const text = buildRuntimeContextText(undefined, '/tmp/xiaoba-attachments');
    assert.ok(text.startsWith('[transient_runtime_context]'));
    assert.ok(text.includes('[本机资源]'));
    assert.ok(text.includes('CPU 2 核'));
    assert.ok(text.includes('内存 3.6G（可用 1.2G）'));
    assert.ok(text.endsWith('[/transient_runtime_context]'));
  });

  test('omits the machine resource section when disabled via env', () => {
    process.env.XIAOBA_MACHINE_RESOURCES = 'off';
    injectSnapshot();
    const text = buildRuntimeContextText();
    assert.ok(!text.includes('[本机资源]'));
    assert.ok(text.includes('[/transient_runtime_context]'));
  });

  test('does not leak another session active command label into a different session runtime context', () => {
    injectSnapshot();
    registerActiveCommand({
      pid: 80661,
      label: '生成冷链航空主题版 · node /srv/catsco-agent/tmp/zj-poster/image_gen.mjs',
      startedAt: Date.now() - 37_000,
      platform: 'linux',
      sessionKey: 'cc_group:grp_8066',
    });

    const otherMsg = buildRuntimeContextMessage({
      sessionKey: 'cc_group:grp_7348',
      sessionType: 'catscompany',
    });
    assert.ok(otherMsg && typeof otherMsg.content === 'string');
    assert.ok(otherMsg.content.includes('同机另有 1 条其他会话命令在运行'));
    assert.ok(!otherMsg.content.includes('冷链航空'));
    assert.ok(!otherMsg.content.includes('zj-poster'));

    const ownerMsg = buildRuntimeContextMessage({
      sessionKey: 'cc_group:grp_8066',
      sessionType: 'catscompany',
    });
    assert.ok(ownerMsg && typeof ownerMsg.content === 'string');
    assert.ok(ownerMsg.content.includes('当前会话正在运行 1 条命令'));
    assert.ok(ownerMsg.content.includes('生成冷链航空主题版'));
  });
});
