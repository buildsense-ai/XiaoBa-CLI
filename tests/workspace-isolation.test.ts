import { describe, test, beforeEach, afterEach } from 'node:test';
import * as assert from 'node:assert';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import {
  MULTI_USER_WORKSPACE_ISOLATION_ENV,
  ensureIsolatedWorkspaceDirs,
  getIsolatedUnavailableDir,
  isDirectoryAllowedForIsolatedCwd,
  isMultiUserWorkspaceIsolationEnabled,
  isPathWithinDirectory,
  resolveIsolatedWorkspaceScope,
  resolveSafeRealPath,
  sanitizeWorkspaceScopeSegment,
  validateIsolatedSendFilePath,
  withIsolatedTempEnvironment,
} from '../src/core/workspace-isolation';
import { buildRuntimeContextMessage, buildRuntimeContextSnapshot } from '../src/core/runtime-context-builder';
import { ConversationRunner } from '../src/core/conversation-runner';
import { SendFileTool } from '../src/tools/send-file-tool';
import { ShellTool } from '../src/tools/bash-tool';
import { AgentSession } from '../src/core/agent-session';
import { SessionStore } from '../src/utils/session-store';
import type { ExecutionScope, ScopedLocalDeviceGrant, ScopedLocalFileGrant } from '../src/types/session-identity';
import type { ToolExecutionContext } from '../src/types/tool';

describe('Multi-user workspace isolation (Strategy Y + Plan 1)', () => {
  let testRoot: string;
  let prevFlag: string | undefined;

  beforeEach(() => {
    prevFlag = process.env[MULTI_USER_WORKSPACE_ISOLATION_ENV];
    delete process.env[MULTI_USER_WORKSPACE_ISOLATION_ENV];
    testRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'workspace-isolation-test-'));
  });

  afterEach(() => {
    if (prevFlag === undefined) {
      delete process.env[MULTI_USER_WORKSPACE_ISOLATION_ENV];
    } else {
      process.env[MULTI_USER_WORKSPACE_ISOLATION_ENV] = prevFlag;
    }
    if (testRoot && fs.existsSync(testRoot)) {
      fs.rmSync(testRoot, { recursive: true, force: true });
    }
  });

  function makeScope(overrides: Partial<ExecutionScope> = {}): ExecutionScope {
    return {
      source: 'catscompany',
      sessionKey: 'cc_group_grp_8920',
      topicId: 'grp_8920',
      topicType: 'group',
      actorUserId: '614',
      agentId: '407',
      agentBodyId: 'body-main',
      permissionsSource: 'server_canonical_message',
      identityTrust: 'server_canonical',
      isTrusted: true,
      ...overrides,
    };
  }

  function makeLocalDeviceGrant(): ScopedLocalDeviceGrant {
    return {
      kind: 'catscompany_body',
      source: 'catscompany',
      ownerUserId: '407',
      bodyId: 'body-main',
      installationId: 'install-main',
      deviceId: 'install-main',
      createdAt: Date.now(),
    };
  }

  test('feature flag defaults to OFF and leaves resolution inactive', () => {
    assert.strictEqual(isMultiUserWorkspaceIsolationEnabled({}), false);
    assert.strictEqual(isMultiUserWorkspaceIsolationEnabled({ [MULTI_USER_WORKSPACE_ISOLATION_ENV]: '0' }), false);
    assert.strictEqual(isMultiUserWorkspaceIsolationEnabled({ [MULTI_USER_WORKSPACE_ISOLATION_ENV]: '1' }), true);
    assert.strictEqual(isMultiUserWorkspaceIsolationEnabled({ [MULTI_USER_WORKSPACE_ISOLATION_ENV]: 'true' }), true);

    const res = resolveIsolatedWorkspaceScope(testRoot, makeScope(), 'cc_group_grp_8920', {});
    assert.deepStrictEqual(res, { active: false });
  });

  test('resolves per-user workDir and per-session tmpDir when enabled for CatsCo', () => {
    const env = { [MULTI_USER_WORKSPACE_ISOLATION_ENV]: '1' };
    const res = resolveIsolatedWorkspaceScope(testRoot, makeScope({ actorUserId: '614', sessionKey: 'cc_group_grp_8920' }), undefined, env);
    assert.strictEqual(res.active, true);
    assert.strictEqual(res.ok, true);
    if (!res.active || !res.ok) throw new Error('expected ok');

    assert.strictEqual(res.scope.workDir, path.join(path.resolve(testRoot), 'work', 'users', '614'));
    assert.strictEqual(res.scope.tmpDir, path.join(path.resolve(testRoot), 'tmp', 'sessions', 'cc_group_grp_8920'));
  });

  test('non-CatsCo sources stay inactive even when flag is ON', () => {
    const env = { [MULTI_USER_WORKSPACE_ISOLATION_ENV]: '1' };
    const cliRes = resolveIsolatedWorkspaceScope(testRoot, makeScope({ source: 'cli' }), 'cli:main', env, 'cli');
    assert.deepStrictEqual(cliRes, { active: false });
    const feishuRes = resolveIsolatedWorkspaceScope(testRoot, makeScope({ source: 'feishu' }), 'feishu:1', env, 'feishu');
    assert.deepStrictEqual(feishuRes, { active: false });
  });

  test('fails closed on untrusted or incomplete CatsCo executionScope', () => {
    const env = { [MULTI_USER_WORKSPACE_ISOLATION_ENV]: '1' };

    const missingScope = resolveIsolatedWorkspaceScope(testRoot, undefined, 'cc_group_grp_8920', env, 'catscompany');
    assert.strictEqual(missingScope.active, true);
    assert.strictEqual(missingScope.ok, false);

    const untrusted = resolveIsolatedWorkspaceScope(testRoot, makeScope({ isTrusted: false }), undefined, env);
    assert.strictEqual(untrusted.active, true);
    assert.strictEqual(untrusted.ok, false);

    const legacyTrust = resolveIsolatedWorkspaceScope(testRoot, makeScope({ identityTrust: 'legacy_context' }), undefined, env);
    assert.strictEqual(legacyTrust.active, true);
    assert.strictEqual(legacyTrust.ok, false);

    const emptyActor = resolveIsolatedWorkspaceScope(testRoot, makeScope({ actorUserId: '   ' }), undefined, env);
    assert.strictEqual(emptyActor.active, true);
    assert.strictEqual(emptyActor.ok, false);

    const emptySession = resolveIsolatedWorkspaceScope(testRoot, makeScope({ sessionKey: '' }), '', env);
    assert.strictEqual(emptySession.active, true);
    assert.strictEqual(emptySession.ok, false);
  });

  test('sanitizes unsafe segments without path traversal or collisions', () => {
    assert.strictEqual(sanitizeWorkspaceScopeSegment('614'), '614');
    assert.strictEqual(sanitizeWorkspaceScopeSegment('cc_group_grp_8920'), 'cc_group_grp_8920');
    assert.strictEqual(sanitizeWorkspaceScopeSegment('   '), null);

    const traversal = sanitizeWorkspaceScopeSegment('../etc/passwd');
    assert.ok(traversal && !traversal.includes('..') && !traversal.includes('/') && !traversal.includes('\\'));

    const a = sanitizeWorkspaceScopeSegment('user/a');
    const b = sanitizeWorkspaceScopeSegment('user_a');
    assert.notStrictEqual(a, b);

    const upper = sanitizeWorkspaceScopeSegment('User1');
    const lower = sanitizeWorkspaceScopeSegment('user1');
    assert.notStrictEqual(upper?.toLowerCase(), lower?.toLowerCase());
  });

  test('resolveSafeRealPath handles non-existent nested paths without ENOENT', () => {
    const nested = path.join(testRoot, 'work', 'users', '614', 'nonexistent-dir', 'report.xlsx');
    const resolved = resolveSafeRealPath(nested);
    assert.strictEqual(
      isPathWithinDirectory(nested, path.join(testRoot, 'work', 'users', '614')),
      true,
    );
    assert.ok(resolved.endsWith(path.join('nonexistent-dir', 'report.xlsx')));
  });

  test('SendFileTool blocks cross-user, legacy work, data/sessions, and symlink escapes when enabled', async () => {
    process.env[MULTI_USER_WORKSPACE_ISOLATION_ENV] = '1';

    const scopeA = makeScope({ actorUserId: '614', sessionKey: 'cc_group_grp_8920' });
    const resolvedA = resolveIsolatedWorkspaceScope(testRoot, scopeA);
    assert.ok(resolvedA.active && resolvedA.ok);
    ensureIsolatedWorkspaceDirs(resolvedA.scope);

    // Prepare files in A's workspace, A's session tmp, B's workspace, legacy work/, and data/sessions/
    const ownWorkFile = path.join(resolvedA.scope.workDir, 'my-report.xlsx');
    const ownTmpFile = path.join(resolvedA.scope.tmpDir, 'draft.png');
    const otherUserDir = path.join(testRoot, 'work', 'users', '100');
    const legacyDir = path.join(testRoot, 'work', 'reimbursement');
    const sessionsDir = path.join(testRoot, 'data', 'sessions');
    fs.mkdirSync(otherUserDir, { recursive: true });
    fs.mkdirSync(legacyDir, { recursive: true });
    fs.mkdirSync(sessionsDir, { recursive: true });

    const otherUserFile = path.join(otherUserDir, 'secret.xlsx');
    const legacyFile = path.join(legacyDir, '未报销台账.xlsx');
    const sessionLogFile = path.join(sessionsDir, 'cc_group_grp_5358.jsonl');

    fs.writeFileSync(ownWorkFile, 'own-work');
    fs.writeFileSync(ownTmpFile, 'own-tmp');
    fs.writeFileSync(otherUserFile, 'other-user');
    fs.writeFileSync(legacyFile, 'legacy-reimbursement');
    fs.writeFileSync(sessionLogFile, '{"secret":true}');

    const sentFiles: string[] = [];
    const context: ToolExecutionContext = {
      workingDirectory: resolvedA.scope.workDir,
      workspaceRoot: testRoot,
      conversationHistory: [],
      surface: 'catscompany',
      executionScope: scopeA,
      localDeviceGrant: makeLocalDeviceGrant(),
      channel: {
        chatId: 'grp_8920',
        sendText: async () => {},
        sendFile: async (_chatId, filePath) => {
          sentFiles.push(filePath);
        },
      },
    };

    const tool = new SendFileTool();

    // 1. Own workDir file allowed
    const okWork = await tool.execute({ file_path: 'my-report.xlsx', file_name: 'my-report.xlsx' }, context);
    assert.strictEqual(okWork.ok, true);

    // 2. Own session tmpDir file allowed
    const okTmp = await tool.execute({ file_path: ownTmpFile, file_name: 'draft.png' }, context);
    assert.strictEqual(okTmp.ok, true);

    // 3. Other user's file blocked
    const blockedOther = await tool.execute({ file_path: otherUserFile, file_name: 'secret.xlsx' }, context);
    assert.strictEqual(blockedOther.ok, false);
    assert.strictEqual(blockedOther.errorCode, 'PERMISSION_DENIED');

    // 4. Legacy shared work/reimbursement file blocked
    const blockedLegacy = await tool.execute({ file_path: legacyFile, file_name: '未报销台账.xlsx' }, context);
    assert.strictEqual(blockedLegacy.ok, false);
    assert.strictEqual(blockedLegacy.errorCode, 'PERMISSION_DENIED');

    // 5. Traversal via ../ blocked
    const blockedTraversal = await tool.execute(
      { file_path: '../../reimbursement/未报销台账.xlsx', file_name: '未报销台账.xlsx' },
      context,
    );
    assert.strictEqual(blockedTraversal.ok, false);
    assert.strictEqual(blockedTraversal.errorCode, 'PERMISSION_DENIED');

    // 6. data/sessions/ blocked
    const blockedSession = await tool.execute({ file_path: sessionLogFile, file_name: 'log.jsonl' }, context);
    assert.strictEqual(blockedSession.ok, false);
    assert.strictEqual(blockedSession.errorCode, 'PERMISSION_DENIED');

    // 7. Symlink inside user's workDir pointing outside must be blocked
    const symlinkPath = path.join(resolvedA.scope.workDir, 'escape-link.xlsx');
    let symlinkCreated = false;
    try {
      fs.symlinkSync(otherUserFile, symlinkPath);
      symlinkCreated = true;
    } catch {
      // Windows without Developer Mode / admin privilege may refuse symlink creation.
    }
    if (symlinkCreated) {
      const blockedSymlink = await tool.execute({ file_path: symlinkPath, file_name: 'escape-link.xlsx' }, context);
      assert.strictEqual(blockedSymlink.ok, false);
      assert.strictEqual(blockedSymlink.errorCode, 'PERMISSION_DENIED');
    }

    // 8. Authorized current-session CatsCo attachment grant still allowed
    const attachmentDir = path.join(testRoot, 'tmp', 'downloads', 'cc_group_grp_8920');
    fs.mkdirSync(attachmentDir, { recursive: true });
    const attachmentFile = path.join(attachmentDir, 'uploaded.pdf');
    fs.writeFileSync(attachmentFile, 'pdf-bytes');
    const stat = fs.statSync(attachmentFile);
    const now = Date.now();
    const localGrant: ScopedLocalFileGrant = {
      kind: 'catscompany_attachment',
      source: 'catscompany',
      attachmentRef: 'catsco_attachment:att-1',
      filePath: attachmentFile,
      fileName: 'uploaded.pdf',
      fileType: 'file',
      size: stat.size,
      mtimeMs: stat.mtimeMs,
      sessionKey: scopeA.sessionKey,
      topicId: scopeA.topicId,
      topicType: scopeA.topicType,
      actorUserId: scopeA.actorUserId,
      agentId: scopeA.agentId,
      agentBodyId: scopeA.agentBodyId,
      deviceBodyId: 'body-main',
      deviceInstallationId: 'install-main',
      identityTrust: 'server_canonical',
      operations: ['read_file', 'send_file'],
      createdAt: now,
      expiresAt: now + 60_000,
    };
    const okAttachment = await tool.execute(
      { file_path: attachmentFile, file_name: 'uploaded.pdf' },
      { ...context, localFileGrants: [localGrant] },
    );
    assert.strictEqual(okAttachment.ok, true);
    assert.strictEqual(sentFiles.length, 3);
  });

  test('SendFileTool preserves legacy behavior when isolation flag is OFF', async () => {
    const legacyDir = path.join(testRoot, 'work', 'reimbursement');
    fs.mkdirSync(legacyDir, { recursive: true });
    const legacyFile = path.join(legacyDir, 'table.xlsx');
    fs.writeFileSync(legacyFile, 'data');

    const context: ToolExecutionContext = {
      workingDirectory: testRoot,
      workspaceRoot: testRoot,
      conversationHistory: [],
      surface: 'catscompany',
      executionScope: makeScope(),
      localDeviceGrant: makeLocalDeviceGrant(),
      channel: {
        chatId: 'grp_8920',
        sendText: async () => {},
        sendFile: async () => {},
      },
    };

    const res = await new SendFileTool().execute({ file_path: legacyFile, file_name: 'table.xlsx' }, context);
    assert.strictEqual(res.ok, true);
  });

  test('withIsolatedTempEnvironment injects per-session TMPDIR and creates dirs only when enabled', () => {
    const scope = makeScope();
    const context = {
      workingDirectory: testRoot,
      workspaceRoot: testRoot,
      surface: 'catscompany' as const,
      executionScope: scope,
    };

    const baseEnv = { PATH: process.env.PATH, TMPDIR: '/original-tmp' };
    const offEnv = withIsolatedTempEnvironment(baseEnv, context, {});
    assert.strictEqual(offEnv.TMPDIR, '/original-tmp');

    const onEnv = withIsolatedTempEnvironment(baseEnv, context, { [MULTI_USER_WORKSPACE_ISOLATION_ENV]: '1' });
    const expectedTmp = path.join(path.resolve(testRoot), 'tmp', 'sessions', 'cc_group_grp_8920');
    assert.strictEqual(onEnv.TMPDIR, expectedTmp);
    assert.strictEqual(onEnv.TEMP, expectedTmp);
    assert.strictEqual(onEnv.TMP, expectedTmp);
    assert.strictEqual(fs.existsSync(expectedTmp), true);
  });

  test('BashTool rejects persisting out-of-scope cwd changes when isolation is enabled', () => {
    process.env[MULTI_USER_WORKSPACE_ISOLATION_ENV] = '1';

    const scope = makeScope();
    const resolved = resolveIsolatedWorkspaceScope(testRoot, scope);
    assert.ok(resolved.active && resolved.ok);
    ensureIsolatedWorkspaceDirs(resolved.scope);

    const ownSubdir = path.join(resolved.scope.workDir, 'sub');
    const outsideDir = path.join(testRoot, 'work', 'reimbursement');
    fs.mkdirSync(ownSubdir, { recursive: true });
    fs.mkdirSync(outsideDir, { recursive: true });

    const persisted: string[] = [];
    const context: ToolExecutionContext = {
      workingDirectory: resolved.scope.workDir,
      workspaceRoot: testRoot,
      conversationHistory: [],
      surface: 'catscompany',
      executionScope: scope,
      updateCurrentDirectory: (dir) => persisted.push(dir),
    };

    const bashTool = new ShellTool() as any;
    const rejected = bashTool.updateCurrentDirectory(outsideDir, context, resolved.scope.workDir);
    assert.strictEqual(rejected, undefined);
    assert.deepStrictEqual(persisted, []);

    const accepted = bashTool.updateCurrentDirectory(ownSubdir, context, resolved.scope.workDir);
    assert.strictEqual(accepted, ownSubdir);
    assert.deepStrictEqual(persisted, [ownSubdir]);
  });

  test('AgentSession resets stale cwd to isolated user workDir, blocks out-of-scope persistence, and switches on speaker change', () => {
    process.env[MULTI_USER_WORKSPACE_ISOLATION_ENV] = '1';

    const legacyReimbursement = path.join(testRoot, 'work', 'reimbursement');
    fs.mkdirSync(legacyReimbursement, { recursive: true });

    const sessionKey = `cc_group_grp_iso_${Date.now()}`;
    const store = SessionStore.getInstance();
    store.saveRuntimeState(sessionKey, { currentDirectory: legacyReimbursement });

    const session = new AgentSession(
      sessionKey,
      {
        aiService: {} as any,
        toolManager: {
          getWorkspaceRoot: () => testRoot,
          getToolDefinitions: () => [],
        } as any,
        skillManager: {
          listSkills: () => [],
          getAllSkills: () => [],
        } as any,
        promptManager: {} as any,
      },
      'catscompany',
    );

    try {
      // Initial loaded cwd was the stale legacy directory
      assert.strictEqual((session as any).currentDirectory, legacyReimbursement);

      // Sync for User 614 resets stale cwd into work/users/614
      const scope614 = makeScope({ actorUserId: '614', sessionKey });
      (session as any).syncIsolatedWorkspaceForTurn(scope614);
      const expected614 = path.join(path.resolve(testRoot), 'work', 'users', '614');
      assert.strictEqual((session as any).currentDirectory, expected614);
      assert.strictEqual(store.loadRuntimeState(sessionKey).currentDirectory, expected614);

      // Attempting to persist out-of-scope legacy dir is rejected
      (session as any).updateCurrentDirectory(legacyReimbursement);
      assert.strictEqual((session as any).currentDirectory, expected614);
      assert.strictEqual(store.loadRuntimeState(sessionKey).currentDirectory, expected614);

      // Subdirectory inside user 614's workspace is accepted
      const sub614 = path.join(expected614, 'reimbursement');
      fs.mkdirSync(sub614, { recursive: true });
      (session as any).updateCurrentDirectory(sub614);
      assert.strictEqual((session as any).currentDirectory, sub614);

      // Deleted in-scope subdirectory resets cleanly back to work/users/614 on next turn
      fs.rmSync(sub614, { recursive: true, force: true });
      (session as any).syncIsolatedWorkspaceForTurn(scope614);
      assert.strictEqual((session as any).currentDirectory, expected614);
      assert.strictEqual(store.loadRuntimeState(sessionKey).currentDirectory, expected614);

      // Switching speaker to User 100 moves cwd to work/users/100
      const scope100 = makeScope({ actorUserId: '100', sessionKey });
      (session as any).syncIsolatedWorkspaceForTurn(scope100);
      const expected100 = path.join(path.resolve(testRoot), 'work', 'users', '100');
      assert.strictEqual((session as any).currentDirectory, expected100);
      assert.strictEqual(store.loadRuntimeState(sessionKey).currentDirectory, expected100);

      // Missing executionScope on legacy cc_ session enters per-session fail-closed quarantine dir (NOT shared testRoot)
      // and keeps updateCurrentDirectory blocked so cwd cannot escape back to the shared root.
      (session as any).syncIsolatedWorkspaceForTurn(undefined);
      const unavailableDir = getIsolatedUnavailableDir(testRoot, sessionKey);
      assert.strictEqual((session as any).activeIsolatedWorkspaceResolution.active, true);
      assert.strictEqual((session as any).activeIsolatedWorkspaceResolution.ok, false);
      assert.strictEqual((session as any).currentDirectory, unavailableDir);
      assert.notStrictEqual((session as any).currentDirectory, path.resolve(testRoot));
      assert.strictEqual(fs.existsSync(unavailableDir), true);

      // Distinct fail-closed sessions must not share the same quarantine directory.
      const otherSessionUnavailableDir = getIsolatedUnavailableDir(testRoot, `${sessionKey}_other`);
      assert.notStrictEqual(unavailableDir, otherSessionUnavailableDir);

      (session as any).updateCurrentDirectory(legacyReimbursement);
      (session as any).updateCurrentDirectory(testRoot);
      assert.strictEqual((session as any).currentDirectory, unavailableDir);
      assert.strictEqual(store.loadRuntimeState(sessionKey).currentDirectory, expected100);
    } finally {
      store.deleteRuntimeState(sessionKey);
      store.deleteSession(sessionKey);
    }
  });

  test('isDirectoryAllowedForIsolatedCwd allows workDir/tmpDir subdirs and blocks outside dirs', () => {
    const env = { [MULTI_USER_WORKSPACE_ISOLATION_ENV]: '1' };
    const res = resolveIsolatedWorkspaceScope(testRoot, makeScope(), undefined, env);
    assert.ok(res.active && res.ok);
    ensureIsolatedWorkspaceDirs(res.scope);

    assert.strictEqual(isDirectoryAllowedForIsolatedCwd(res.scope.workDir, res.scope), true);
    assert.strictEqual(isDirectoryAllowedForIsolatedCwd(path.join(res.scope.workDir, 'project'), res.scope), true);
    assert.strictEqual(isDirectoryAllowedForIsolatedCwd(res.scope.tmpDir, res.scope), true);
    assert.strictEqual(isDirectoryAllowedForIsolatedCwd(testRoot, res.scope), false);
    assert.strictEqual(isDirectoryAllowedForIsolatedCwd(path.join(testRoot, 'work', 'users', '999'), res.scope), false);
  });

  test('runtime-context injects isolation guidance and isolated agent_self cwd when enabled', () => {
    const scope = makeScope();
    const offMsg = buildRuntimeContextMessage({
      sessionKey: scope.sessionKey,
      sessionType: 'catscompany',
      executionScope: scope,
      workspaceRoot: testRoot,
    });
    assert.ok(offMsg && typeof offMsg.content === 'string');
    assert.ok(!offMsg.content.includes('多用户工作区隔离已启用'));

    process.env[MULTI_USER_WORKSPACE_ISOLATION_ENV] = '1';
    const onMsg = buildRuntimeContextMessage({
      sessionKey: scope.sessionKey,
      sessionType: 'catscompany',
      executionScope: scope,
      workspaceRoot: testRoot,
    });
    assert.ok(onMsg && typeof onMsg.content === 'string');
    assert.ok(onMsg.content.includes('多用户工作区隔离已启用'));
    assert.ok(onMsg.content.includes(path.join(path.resolve(testRoot), 'work', 'users', '614')));
    assert.ok(onMsg.content.includes(path.join(path.resolve(testRoot), 'tmp', 'sessions', 'cc_group_grp_8920')));

    const snapshot = buildRuntimeContextSnapshot({
      sessionKey: scope.sessionKey,
      sessionType: 'catscompany',
      executionScope: scope,
      workspaceRoot: testRoot,
    });
    assert.strictEqual(snapshot?.executionTargets[0]?.cwd, path.join(path.resolve(testRoot), 'work', 'users', '614'));

    // Fail-closed: untrusted CatsCo scope still injects explicit isolation-locked guidance and quarantine cwd
    const untrustedScope = makeScope({ identityTrust: 'legacy_context', isTrusted: false });
    const failClosedMsg = buildRuntimeContextMessage({
      sessionKey: untrustedScope.sessionKey,
      sessionType: 'catscompany',
      executionScope: untrustedScope,
      workspaceRoot: testRoot,
    });
    assert.ok(failClosedMsg && typeof failClosedMsg.content === 'string');
    assert.ok(failClosedMsg.content.includes('本轮工作区已锁定（fail-closed）'));
    assert.ok(!failClosedMsg.content.includes('work/users/614'));

    const failClosedSnapshot = buildRuntimeContextSnapshot({
      sessionKey: untrustedScope.sessionKey,
      sessionType: 'catscompany',
      executionScope: untrustedScope,
      workspaceRoot: testRoot,
      currentDirectory: path.join(path.resolve(testRoot), 'work', 'users', '614'),
    });
    assert.strictEqual(
      failClosedSnapshot?.executionTargets[0]?.cwd,
      getIsolatedUnavailableDir(testRoot, untrustedScope.sessionKey),
    );
    const otherFailClosedSnapshot = buildRuntimeContextSnapshot({
      sessionKey: 'cc_group_grp_other',
      sessionType: 'catscompany',
      executionScope: makeScope({ sessionKey: 'cc_group_grp_other', actorUserId: '100', identityTrust: 'legacy_context', isTrusted: false }),
      workspaceRoot: testRoot,
    });
    assert.notStrictEqual(
      failClosedSnapshot?.executionTargets[0]?.cwd,
      otherFailClosedSnapshot?.executionTargets[0]?.cwd,
    );
  });

  test('ConversationRunner mid-turn runtime context refresh preserves workspaceRoot instead of process.cwd()', () => {
    process.env[MULTI_USER_WORKSPACE_ISOLATION_ENV] = '1';

    const scope = makeScope();
    const resolved = resolveIsolatedWorkspaceScope(testRoot, scope);
    assert.ok(resolved.active && resolved.ok);
    ensureIsolatedWorkspaceDirs(resolved.scope);

    const runner = new ConversationRunner(
      {} as any,
      {} as any,
      {
        toolExecutionContext: {
          workingDirectory: resolved.scope.workDir,
          workspaceRoot: testRoot,
          getCurrentDirectory: () => resolved.scope.workDir,
          conversationHistory: [],
          surface: 'catscompany',
          sessionId: scope.sessionKey,
          executionScope: scope,
        },
      },
    );

    const messages: any[] = [
      { role: 'system', content: 'system prompt' },
      { role: 'user', content: 'hello' },
    ];
    (runner as any).refreshRuntimeContextForPendingInput(messages);

    const runtimeMsg = messages.find(m => m.role === 'system' && String(m.content).includes('[transient_runtime_context]'));
    assert.ok(runtimeMsg, 'expected refreshed runtime context message');
    assert.ok(String(runtimeMsg.content).includes(resolved.scope.workDir));
    assert.ok(!String(runtimeMsg.content).includes(path.join(process.cwd(), 'work', 'users', '614')));
  });

  test('validateIsolatedSendFilePath fails closed when CatsCo executionScope is untrusted', () => {
    const decision = validateIsolatedSendFilePath(
      path.join(testRoot, 'work', 'users', '614', 'a.txt'),
      {
        workspaceRoot: testRoot,
        workingDirectory: testRoot,
        surface: 'catscompany',
        executionScope: makeScope({ isTrusted: false }),
      },
      { [MULTI_USER_WORKSPACE_ISOLATION_ENV]: '1' },
    );
    assert.strictEqual(decision.ok, false);
    if (!decision.ok) {
      assert.strictEqual(decision.errorCode, 'PERMISSION_DENIED');
    }
  });
});
