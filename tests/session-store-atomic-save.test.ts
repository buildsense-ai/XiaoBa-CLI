import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { createRequire } from 'node:module';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'xiaoba-session-atomic-'));
process.env.XIAOBA_USER_DATA_DIR = root;
const require = createRequire(import.meta.url);
const cjsFs = require('fs') as typeof fs;
const { SessionStore } = require('../src/utils/session-store');

after(() => fs.rmSync(root, { recursive: true, force: true }));

test('saveContext preserves existing session history when disk write fails with ENOSPC', (t) => {
  const store = new SessionStore();
  const sessionKey = 'cc_group:grp_7348';
  const originalMessages = [
    { role: 'user', content: '易拉宝跟邀请函的地点跟时间改下' },
    { role: 'assistant', content: '收到，易拉宝和邀请函都按 12 月 19 日改好。' },
  ];
  assert.equal(store.saveContext(sessionKey, originalMessages), true);

  const sessionsDir = path.join(root, 'data', 'sessions');
  const targetFile = path.join(sessionsDir, 'cc_group_grp_7348.jsonl');
  const beforeBytes = fs.readFileSync(targetFile, 'utf8');

  const originalWriteFileSync = cjsFs.writeFileSync;
  t.after(() => {
    cjsFs.writeFileSync = originalWriteFileSync;
  });

  // Faithfully simulate O_TRUNC + ENOSPC on any write attempt (whether directly
  // targeting the live .jsonl file as in a non-atomic write, or a .tmp file).
  (cjsFs as any).writeFileSync = (file: fs.PathOrFileDescriptor, data: any, options?: any) => {
    const fileStr = String(file);
    if (fileStr.includes('cc_group_grp_7348.jsonl')) {
      originalWriteFileSync.call(cjsFs, file, '', options);
      const err: NodeJS.ErrnoException = new Error('ENOSPC: no space left on device, write');
      err.code = 'ENOSPC';
      throw err;
    }
    return originalWriteFileSync.call(cjsFs, file, data, options);
  };

  const saved = store.saveContext(sessionKey, [
    ...originalMessages,
    { role: 'user', content: '再加一条消息' },
  ]);
  assert.equal(saved, false);

  cjsFs.writeFileSync = originalWriteFileSync;
  // Original transcript must remain completely intact (never truncated to 0 bytes).
  assert.equal(fs.readFileSync(targetFile, 'utf8'), beforeBytes);
  assert.deepEqual(
    store.loadContext(sessionKey).map((m: any) => ({ role: m.role, content: m.content })),
    originalMessages,
  );
  // Temp file must have been cleaned up.
  const leftoverTmp = fs.readdirSync(sessionsDir).filter(name => name.endsWith('.tmp'));
  assert.deepEqual(leftoverTmp, []);
});

test('loadContext still returns loaded history and keeps file intact when migration write fails with ENOSPC', (t) => {
  const store = new SessionStore();
  const sessionKey = 'cc_group:grp_legacy_migrate';
  const sessionsDir = path.join(root, 'data', 'sessions');
  fs.mkdirSync(sessionsDir, { recursive: true });
  const targetFile = path.join(sessionsDir, 'cc_group_grp_legacy_migrate.jsonl');

  // Legacy transcript containing providerState that triggers in-place sanitization migration.
  const legacyContent = [
    JSON.stringify({ role: 'user', content: '保留我的历史' }),
    JSON.stringify({ role: 'assistant', content: '好的', providerState: { legacy: true } }),
  ].join('\n') + '\n';
  fs.writeFileSync(targetFile, legacyContent, 'utf8');

  const originalWriteFileSync = cjsFs.writeFileSync;
  t.after(() => {
    cjsFs.writeFileSync = originalWriteFileSync;
  });

  (cjsFs as any).writeFileSync = (file: fs.PathOrFileDescriptor, data: any, options?: any) => {
    if (String(file).includes('cc_group_grp_legacy_migrate.jsonl')) {
      originalWriteFileSync.call(cjsFs, file, '', options);
      const err: NodeJS.ErrnoException = new Error('ENOSPC: no space left on device, write');
      err.code = 'ENOSPC';
      throw err;
    }
    return originalWriteFileSync.call(cjsFs, file, data, options);
  };

  const loaded = store.loadContext(sessionKey);
  assert.equal(loaded.length, 2);
  assert.equal(loaded[0].content, '保留我的历史');
  assert.equal(loaded[1].content, '好的');
  cjsFs.writeFileSync = originalWriteFileSync;
  assert.equal(fs.readFileSync(targetFile, 'utf8'), legacyContent);
  const leftoverTmp = fs.readdirSync(sessionsDir).filter(name => name.endsWith('.tmp'));
  assert.deepEqual(leftoverTmp, []);
});

test('saveContext preserves existing POSIX file mode across atomic replacement', { skip: process.platform === 'win32' }, () => {
  const store = new SessionStore();
  const sessionKey = 'cc_group:grp_mode_preserve';
  assert.equal(store.saveContext(sessionKey, [{ role: 'user', content: 'first' }]), true);

  const targetFile = path.join(root, 'data', 'sessions', 'cc_group_grp_mode_preserve.jsonl');
  fs.chmodSync(targetFile, 0o600);
  assert.equal(fs.statSync(targetFile).mode & 0o777, 0o600);

  assert.equal(store.saveContext(sessionKey, [
    { role: 'user', content: 'first' },
    { role: 'assistant', content: 'second' },
  ]), true);
  assert.equal(fs.statSync(targetFile).mode & 0o777, 0o600);
});
