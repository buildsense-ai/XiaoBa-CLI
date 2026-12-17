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
import { CatsCompanyBot } from '../src/catscompany/index';
import { createCatsCoMessageEnvelope, createExecutionScope } from '../src/catscompany/message-envelope';
import type { ExecutionScope, ScopedLocalDeviceGrant, ScopedLocalFileGrant } from '../src/types/session-identity';
import type { ToolExecutionContext } from '../src/types/tool';

describe('Multi-user workspace isolation (Strategy X: p2p->users, group->groups)', () => {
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

  function makeP2pScope(overrides: Partial<ExecutionScope> = {}): ExecutionScope {
    return makeScope({
      sessionKey: 'cc_p2p_614',
      topicId: 'p2p_407_614',
      topicType: 'p2p',
      actorUserId: '614',
      ...overrides,
    });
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

  test('resolves per-user workDir for p2p and per-group workDir for group chats when enabled', () => {
    const env = { [MULTI_USER_WORKSPACE_ISOLATION_ENV]: '1' };

    const p2pRes = resolveIsolatedWorkspaceScope(testRoot, makeP2pScope({ actorUserId: '614', sessionKey: 'cc_p2p_614' }), undefined, env);
    assert.strictEqual(p2pRes.active, true);
    assert.strictEqual(p2pRes.ok, true);
    if (!p2pRes.active || !p2pRes.ok) throw new Error('expected ok for p2p');
    assert.strictEqual(p2pRes.scope.kind, 'user');
    assert.strictEqual(p2pRes.scope.workDir, path.join(path.resolve(testRoot), 'work', 'users', '614'));
    assert.strictEqual(p2pRes.scope.tmpDir, path.join(path.resolve(testRoot), 'tmp', 'sessions', 'cc_p2p_614'));

    const groupResA = resolveIsolatedWorkspaceScope(
      testRoot,
      makeScope({ actorUserId: '614', topicId: 'grp_8920', sessionKey: 'cc_group_grp_8920' }),
      undefined,
      env,
    );
    const groupResB = resolveIsolatedWorkspaceScope(
      testRoot,
      makeScope({ actorUserId: '100', topicId: 'grp_8920', sessionKey: 'cc_group_grp_8920' }),
      undefined,
      env,
    );
    assert.strictEqual(groupResA.active && groupResA.ok, true);
    assert.strictEqual(groupResB.active && groupResB.ok, true);
    if (!groupResA.active || !groupResA.ok || !groupResB.active || !groupResB.ok) {
      throw new Error('expected ok for group');
    }
    assert.strictEqual(groupResA.scope.kind, 'group');
    assert.strictEqual(groupResA.scope.workDir, path.join(path.resolve(testRoot), 'work', 'groups', 'grp_8920'));
    assert.strictEqual(groupResB.scope.workDir, groupResA.scope.workDir);
    assert.strictEqual(groupResA.scope.tmpDir, path.join(path.resolve(testRoot), 'tmp', 'sessions', 'cc_group_grp_8920'));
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

    const unknownActor = resolveIsolatedWorkspaceScope(testRoot, makeP2pScope({ actorUserId: 'unknown' }), undefined, env);
    assert.strictEqual(unknownActor.active, true);
    assert.strictEqual(unknownActor.ok, false);

    for (const badActor of ['UNKNOWN', 'unknown_actor', 'UNKNOWN_ACTOR']) {
      const badActorRes = resolveIsolatedWorkspaceScope(testRoot, makeP2pScope({ actorUserId: badActor }), undefined, env);
      assert.strictEqual(badActorRes.active, true);
      assert.strictEqual(badActorRes.ok, false);
    }

    const emptySession = resolveIsolatedWorkspaceScope(testRoot, makeScope({ sessionKey: '' }), '', env);
    assert.strictEqual(emptySession.active, true);
    assert.strictEqual(emptySession.ok, false);

    const unknownTopicType = resolveIsolatedWorkspaceScope(testRoot, makeScope({ topicType: 'unknown' }), undefined, env);
    assert.strictEqual(unknownTopicType.active, true);
    assert.strictEqual(unknownTopicType.ok, false);

    const emptyGroupTopicId = resolveIsolatedWorkspaceScope(testRoot, makeScope({ topicType: 'group', topicId: '   ' }), undefined, env);
    assert.strictEqual(emptyGroupTopicId.active, true);
    assert.strictEqual(emptyGroupTopicId.ok, false);

    for (const badTopic of ['unknown_topic', 'UNKNOWN_TOPIC', 'unknown', 'UNKNOWN']) {
      const badTopicRes = resolveIsolatedWorkspaceScope(
        testRoot,
        makeScope({ topicType: 'group', topicId: badTopic }),
        undefined,
        env,
      );
      assert.strictEqual(badTopicRes.active, true);
      assert.strictEqual(badTopicRes.ok, false);
    }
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

  test('SendFileTool enables same-group collaboration while blocking cross-group, personal p2p, legacy, and symlink escapes', async () => {
    process.env[MULTI_USER_WORKSPACE_ISOLATION_ENV] = '1';

    const groupScopeA = makeScope({ actorUserId: '614', topicId: 'grp_8920', sessionKey: 'cc_group_grp_8920' });
    const groupScopeB = makeScope({ actorUserId: '100', topicId: 'grp_8920', sessionKey: 'cc_group_grp_8920' });
    const resolvedGroup = resolveIsolatedWorkspaceScope(testRoot, groupScopeA);
    assert.ok(resolvedGroup.active && resolvedGroup.ok);
    ensureIsolatedWorkspaceDirs(resolvedGroup.scope);

    // Prepare files in grp_8920 (created by A), grp_8920 tmp, another group grp_5358,
    // personal p2p workspaces for A and B, legacy work/, and data/sessions/
    const groupSharedFile = path.join(resolvedGroup.scope.workDir, 'shared-campaign.xlsx');
    const groupTmpFile = path.join(resolvedGroup.scope.tmpDir, 'draft.png');
    const otherGroupDir = path.join(testRoot, 'work', 'groups', 'grp_5358');
    const userADir = path.join(testRoot, 'work', 'users', '614');
    const userBDir = path.join(testRoot, 'work', 'users', '100');
    const legacyDir = path.join(testRoot, 'work', 'reimbursement');
    const sessionsDir = path.join(testRoot, 'data', 'sessions');
    fs.mkdirSync(otherGroupDir, { recursive: true });
    fs.mkdirSync(userADir, { recursive: true });
    fs.mkdirSync(userBDir, { recursive: true });
    fs.mkdirSync(legacyDir, { recursive: true });
    fs.mkdirSync(sessionsDir, { recursive: true });

    const otherGroupFile = path.join(otherGroupDir, 'other-group.xlsx');
    const userAPrivateFile = path.join(userADir, 'a-private.xlsx');
    const userBPrivateFile = path.join(userBDir, 'b-private.xlsx');
    const legacyFile = path.join(legacyDir, '未报销台账.xlsx');
    const sessionLogFile = path.join(sessionsDir, 'cc_group_grp_5358.jsonl');

    fs.writeFileSync(groupSharedFile, 'group-shared');
    fs.writeFileSync(groupTmpFile, 'group-tmp');
    fs.writeFileSync(otherGroupFile, 'other-group');
    fs.writeFileSync(userAPrivateFile, 'a-private');
    fs.writeFileSync(userBPrivateFile, 'b-private');
    fs.writeFileSync(legacyFile, 'legacy-reimbursement');
    fs.writeFileSync(sessionLogFile, '{"secret":true}');

    const sentFiles: string[] = [];
    // User B acts in the same group grp_8920
    const groupContextB: ToolExecutionContext = {
      workingDirectory: resolvedGroup.scope.workDir,
      workspaceRoot: testRoot,
      conversationHistory: [],
      surface: 'catscompany',
      executionScope: groupScopeB,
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

    // 1. User B can send the shared group file created during User A's turn
    const okGroupWork = await tool.execute({ file_path: 'shared-campaign.xlsx', file_name: 'shared-campaign.xlsx' }, groupContextB);
    assert.strictEqual(okGroupWork.ok, true);

    // 2. Group session tmpDir file allowed
    const okTmp = await tool.execute({ file_path: groupTmpFile, file_name: 'draft.png' }, groupContextB);
    assert.strictEqual(okTmp.ok, true);

    // 3. Another group's file blocked
    const blockedOtherGroup = await tool.execute({ file_path: otherGroupFile, file_name: 'other-group.xlsx' }, groupContextB);
    assert.strictEqual(blockedOtherGroup.ok, false);
    assert.strictEqual(blockedOtherGroup.errorCode, 'PERMISSION_DENIED');

    // 4. Personal P2P files (both A's and B's own) are blocked from leaking into group chat
    const blockedUserA = await tool.execute({ file_path: userAPrivateFile, file_name: 'a-private.xlsx' }, groupContextB);
    assert.strictEqual(blockedUserA.ok, false);
    assert.strictEqual(blockedUserA.errorCode, 'PERMISSION_DENIED');

    const blockedUserB = await tool.execute({ file_path: userBPrivateFile, file_name: 'b-private.xlsx' }, groupContextB);
    assert.strictEqual(blockedUserB.ok, false);
    assert.strictEqual(blockedUserB.errorCode, 'PERMISSION_DENIED');

    // 5. Legacy shared work/reimbursement file blocked
    const blockedLegacy = await tool.execute({ file_path: legacyFile, file_name: '未报销台账.xlsx' }, groupContextB);
    assert.strictEqual(blockedLegacy.ok, false);
    assert.strictEqual(blockedLegacy.errorCode, 'PERMISSION_DENIED');

    // 6. Traversal via ../ blocked
    const blockedTraversal = await tool.execute(
      { file_path: '../../reimbursement/未报销台账.xlsx', file_name: '未报销台账.xlsx' },
      groupContextB,
    );
    assert.strictEqual(blockedTraversal.ok, false);
    assert.strictEqual(blockedTraversal.errorCode, 'PERMISSION_DENIED');

    // 7. data/sessions/ blocked
    const blockedSession = await tool.execute({ file_path: sessionLogFile, file_name: 'log.jsonl' }, groupContextB);
    assert.strictEqual(blockedSession.ok, false);
    assert.strictEqual(blockedSession.errorCode, 'PERMISSION_DENIED');

    // 8. Symlink inside group workDir pointing outside must be blocked
    const symlinkPath = path.join(resolvedGroup.scope.workDir, 'escape-link.xlsx');
    let symlinkCreated = false;
    try {
      fs.symlinkSync(otherGroupFile, symlinkPath);
      symlinkCreated = true;
    } catch {
      // Windows without Developer Mode / admin privilege may refuse symlink creation.
    }
    if (symlinkCreated) {
      const blockedSymlink = await tool.execute({ file_path: symlinkPath, file_name: 'escape-link.xlsx' }, groupContextB);
      assert.strictEqual(blockedSymlink.ok, false);
      assert.strictEqual(blockedSymlink.errorCode, 'PERMISSION_DENIED');
    }

    // 9. Authorized current-session CatsCo attachment grant still allowed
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
      sessionKey: groupScopeB.sessionKey,
      topicId: groupScopeB.topicId,
      topicType: groupScopeB.topicType,
      actorUserId: groupScopeB.actorUserId,
      agentId: groupScopeB.agentId,
      agentBodyId: groupScopeB.agentBodyId,
      deviceBodyId: 'body-main',
      deviceInstallationId: 'install-main',
      identityTrust: 'server_canonical',
      operations: ['read_file', 'send_file'],
      createdAt: now,
      expiresAt: now + 60_000,
    };
    const okAttachment = await tool.execute(
      { file_path: attachmentFile, file_name: 'uploaded.pdf' },
      { ...groupContextB, localFileGrants: [localGrant] },
    );
    assert.strictEqual(okAttachment.ok, true);
    assert.strictEqual(sentFiles.length, 3);

    // 10. P2P chat isolates to work/users/<uid> and blocks other users and group dirs
    const p2pScopeA = makeP2pScope({ actorUserId: '614', sessionKey: 'cc_p2p_614' });
    const resolvedP2pA = resolveIsolatedWorkspaceScope(testRoot, p2pScopeA);
    assert.ok(resolvedP2pA.active && resolvedP2pA.ok);
    ensureIsolatedWorkspaceDirs(resolvedP2pA.scope);
    const p2pContextA: ToolExecutionContext = {
      workingDirectory: resolvedP2pA.scope.workDir,
      workspaceRoot: testRoot,
      conversationHistory: [],
      surface: 'catscompany',
      executionScope: p2pScopeA,
      localDeviceGrant: makeLocalDeviceGrant(),
      channel: {
        chatId: 'p2p_407_614',
        sendText: async () => {},
        sendFile: async (_chatId, filePath) => {
          sentFiles.push(filePath);
        },
      },
    };
    const okOwnP2p = await tool.execute({ file_path: 'a-private.xlsx', file_name: 'a-private.xlsx' }, p2pContextA);
    assert.strictEqual(okOwnP2p.ok, true);
    const blockedOtherUserInP2p = await tool.execute({ file_path: userBPrivateFile, file_name: 'b-private.xlsx' }, p2pContextA);
    assert.strictEqual(blockedOtherUserInP2p.ok, false);
    assert.strictEqual(blockedOtherUserInP2p.errorCode, 'PERMISSION_DENIED');
    const blockedGroupInP2p = await tool.execute({ file_path: groupSharedFile, file_name: 'shared-campaign.xlsx' }, p2pContextA);
    assert.strictEqual(blockedGroupInP2p.ok, false);
    assert.strictEqual(blockedGroupInP2p.errorCode, 'PERMISSION_DENIED');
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

  test('AgentSession keeps shared group cwd across speakers, resets stale user/legacy cwd, and isolates p2p to users/<uid>', () => {
    process.env[MULTI_USER_WORKSPACE_ISOLATION_ENV] = '1';

    const legacyReimbursement = path.join(testRoot, 'work', 'reimbursement');
    const staleUserDir = path.join(testRoot, 'work', 'users', '614');
    fs.mkdirSync(legacyReimbursement, { recursive: true });
    fs.mkdirSync(staleUserDir, { recursive: true });

    const topicId = `grp_iso_${Date.now()}`;
    const sessionKey = `cc_group_${topicId}`;
    const store = SessionStore.getInstance();
    store.saveRuntimeState(sessionKey, { currentDirectory: staleUserDir });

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
      // Initial loaded cwd was the stale per-user directory from legacy state
      assert.strictEqual((session as any).currentDirectory, staleUserDir);

      // Sync for User 614 in group resets stale cwd into work/groups/<topicId>
      const scope614 = makeScope({ actorUserId: '614', topicId, sessionKey });
      (session as any).syncIsolatedWorkspaceForTurn(scope614);
      const expectedGroupDir = path.join(path.resolve(testRoot), 'work', 'groups', topicId);
      assert.strictEqual((session as any).currentDirectory, expectedGroupDir);
      assert.strictEqual(store.loadRuntimeState(sessionKey).currentDirectory, expectedGroupDir);

      // Attempting to persist out-of-scope legacy or personal user dir is rejected
      (session as any).updateCurrentDirectory(legacyReimbursement);
      (session as any).updateCurrentDirectory(staleUserDir);
      assert.strictEqual((session as any).currentDirectory, expectedGroupDir);
      assert.strictEqual(store.loadRuntimeState(sessionKey).currentDirectory, expectedGroupDir);

      // Subdirectory inside the group's shared workspace is accepted
      const subCampaign = path.join(expectedGroupDir, 'campaign');
      fs.mkdirSync(subCampaign, { recursive: true });
      (session as any).updateCurrentDirectory(subCampaign);
      assert.strictEqual((session as any).currentDirectory, subCampaign);

      // Switching speaker to User 100 in the SAME group preserves the shared group subdir
      const scope100 = makeScope({ actorUserId: '100', topicId, sessionKey });
      (session as any).syncIsolatedWorkspaceForTurn(scope100);
      assert.strictEqual((session as any).currentDirectory, subCampaign);
      assert.strictEqual(store.loadRuntimeState(sessionKey).currentDirectory, subCampaign);

      // Deleted in-scope subdirectory resets cleanly back to work/groups/<topicId> on next turn
      fs.rmSync(subCampaign, { recursive: true, force: true });
      (session as any).syncIsolatedWorkspaceForTurn(scope100);
      assert.strictEqual((session as any).currentDirectory, expectedGroupDir);
      assert.strictEqual(store.loadRuntimeState(sessionKey).currentDirectory, expectedGroupDir);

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
      assert.strictEqual(store.loadRuntimeState(sessionKey).currentDirectory, expectedGroupDir);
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

  test('runtime-context injects group vs p2p isolation guidance and clamps stale agent_self cwd', () => {
    const groupScope = makeScope();
    const p2pScope = makeP2pScope();
    const offMsg = buildRuntimeContextMessage({
      sessionKey: groupScope.sessionKey,
      sessionType: 'catscompany',
      executionScope: groupScope,
      workspaceRoot: testRoot,
    });
    assert.ok(offMsg && typeof offMsg.content === 'string');
    assert.ok(!offMsg.content.includes('多用户工作区隔离已启用'));

    process.env[MULTI_USER_WORKSPACE_ISOLATION_ENV] = '1';
    const groupMsg = buildRuntimeContextMessage({
      sessionKey: groupScope.sessionKey,
      sessionType: 'catscompany',
      executionScope: groupScope,
      workspaceRoot: testRoot,
    });
    assert.ok(groupMsg && typeof groupMsg.content === 'string');
    assert.ok(groupMsg.content.includes('群聊协作工作区'));
    assert.ok(groupMsg.content.includes(path.join(path.resolve(testRoot), 'work', 'groups', 'grp_8920')));
    assert.ok(groupMsg.content.includes(path.join(path.resolve(testRoot), 'tmp', 'sessions', 'cc_group_grp_8920')));

    // Stale personal currentDirectory is clamped back to group workDir in snapshot
    const groupSnapshot = buildRuntimeContextSnapshot({
      sessionKey: groupScope.sessionKey,
      sessionType: 'catscompany',
      executionScope: groupScope,
      workspaceRoot: testRoot,
      currentDirectory: path.join(path.resolve(testRoot), 'work', 'users', '614'),
    });
    assert.strictEqual(
      groupSnapshot?.executionTargets[0]?.cwd,
      path.join(path.resolve(testRoot), 'work', 'groups', 'grp_8920'),
    );

    const p2pMsg = buildRuntimeContextMessage({
      sessionKey: p2pScope.sessionKey,
      sessionType: 'catscompany',
      executionScope: p2pScope,
      workspaceRoot: testRoot,
    });
    assert.ok(p2pMsg && typeof p2pMsg.content === 'string');
    assert.ok(p2pMsg.content.includes('个人私聊工作区'));
    assert.ok(p2pMsg.content.includes(path.join(path.resolve(testRoot), 'work', 'users', '614')));

    const p2pSnapshot = buildRuntimeContextSnapshot({
      sessionKey: p2pScope.sessionKey,
      sessionType: 'catscompany',
      executionScope: p2pScope,
      workspaceRoot: testRoot,
    });
    assert.strictEqual(
      p2pSnapshot?.executionTargets[0]?.cwd,
      path.join(path.resolve(testRoot), 'work', 'users', '614'),
    );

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
    assert.ok(!failClosedMsg.content.includes('work/groups/grp_8920'));

    const failClosedSnapshot = buildRuntimeContextSnapshot({
      sessionKey: untrustedScope.sessionKey,
      sessionType: 'catscompany',
      executionScope: untrustedScope,
      workspaceRoot: testRoot,
      currentDirectory: path.join(path.resolve(testRoot), 'work', 'groups', 'grp_8920'),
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
    assert.ok(!String(runtimeMsg.content).includes(path.join(process.cwd(), 'work', 'groups', 'grp_8920')));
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

  test('ShellTool blocks local execution without spawning when isolation fails closed (unknown topicType / invalid group topicId)', async () => {
    process.env[MULTI_USER_WORKSPACE_ISOLATION_ENV] = '1';
    const markerFile = path.join(testRoot, 'should-not-be-created.txt');
    const bashTool = new ShellTool();

    const unknownTopicRes = await bashTool.execute(
      { command: `node -e "require('fs').writeFileSync('should-not-be-created.txt', 'ran')"` },
      {
        workingDirectory: testRoot,
        workspaceRoot: testRoot,
        conversationHistory: [],
        surface: 'catscompany',
        executionScope: makeScope({ topicType: 'unknown' }),
        localDeviceGrant: makeLocalDeviceGrant(),
      },
    );
    assert.strictEqual(unknownTopicRes.ok, false);
    assert.strictEqual(unknownTopicRes.errorCode, 'PERMISSION_DENIED');
    assert.strictEqual(fs.existsSync(markerFile), false);

    const invalidGroupRes = await bashTool.execute(
      { command: `node -e "require('fs').writeFileSync('should-not-be-created.txt', 'ran')"` },
      {
        workingDirectory: testRoot,
        workspaceRoot: testRoot,
        conversationHistory: [],
        surface: 'catscompany',
        executionScope: makeScope({ topicType: 'group', topicId: 'unknown_topic' }),
        localDeviceGrant: makeLocalDeviceGrant(),
      },
    );
    assert.strictEqual(invalidGroupRes.ok, false);
    assert.strictEqual(invalidGroupRes.errorCode, 'PERMISSION_DENIED');
    assert.strictEqual(fs.existsSync(markerFile), false);
  });

  test('SendFileTool fails closed on unknown topicType even when a matching attachment grant is present', async () => {
    process.env[MULTI_USER_WORKSPACE_ISOLATION_ENV] = '1';

    const unknownScope = makeScope({ topicType: 'unknown', topicId: 'weird_topic', sessionKey: 'cc_unknown_weird_topic' });
    const attachmentDir = path.join(testRoot, 'tmp', 'downloads', 'cc_unknown_weird_topic');
    fs.mkdirSync(attachmentDir, { recursive: true });
    const attachmentFile = path.join(attachmentDir, 'uploaded.pdf');
    fs.writeFileSync(attachmentFile, 'pdf-bytes');
    const stat = fs.statSync(attachmentFile);
    const now = Date.now();
    const localGrant: ScopedLocalFileGrant = {
      kind: 'catscompany_attachment',
      source: 'catscompany',
      attachmentRef: 'catsco_attachment:att-unknown',
      filePath: attachmentFile,
      fileName: 'uploaded.pdf',
      fileType: 'file',
      size: stat.size,
      mtimeMs: stat.mtimeMs,
      sessionKey: unknownScope.sessionKey,
      topicId: unknownScope.topicId,
      topicType: unknownScope.topicType,
      actorUserId: unknownScope.actorUserId,
      agentId: unknownScope.agentId,
      agentBodyId: unknownScope.agentBodyId,
      deviceBodyId: 'body-main',
      deviceInstallationId: 'install-main',
      identityTrust: 'server_canonical',
      operations: ['read_file', 'send_file'],
      createdAt: now,
      expiresAt: now + 60_000,
    };

    const sentFiles: string[] = [];
    const res = await new SendFileTool().execute(
      { file_path: attachmentFile, file_name: 'uploaded.pdf' },
      {
        workingDirectory: testRoot,
        workspaceRoot: testRoot,
        conversationHistory: [],
        surface: 'catscompany',
        executionScope: unknownScope,
        localDeviceGrant: makeLocalDeviceGrant(),
        localFileGrants: [localGrant],
        channel: {
          chatId: unknownScope.topicId,
          sendText: async () => {},
          sendFile: async (_chatId, filePath) => {
            sentFiles.push(filePath);
          },
        },
      },
    );
    assert.strictEqual(res.ok, false);
    assert.strictEqual(res.errorCode, 'PERMISSION_DENIED');
    assert.deepStrictEqual(sentFiles, []);
  });

  test('thin tool RPC and device RPC receivers bypass cloud-bot agent_self isolation even without executionScope or topic_type', async () => {
    process.env[MULTI_USER_WORKSPACE_ISOLATION_ENV] = '1';

    const fakeService = Object.create(CatsCompanyBot.prototype) as any;
    fakeService.runtimeProfile = { workingDirectory: testRoot };
    fakeService.localDeviceGrant = makeLocalDeviceGrant();

    const bashTool = new ShellTool();

    // Probe A: thin_tool_rpc receiver (no executionScope)
    const thinCtx: ToolExecutionContext = fakeService.buildThinToolRpcToolContext({
      type: 'request',
      request_id: 'thin-req-1',
      tool_name: 'execute_shell',
      actor_user_id: 'usr614',
      target_owner_user_id: 'usr614',
      target_device_id: 'install-main',
    });
    const thinMarker = path.join(testRoot, 'thin-rpc-marker.txt');
    const thinRes = await bashTool.execute(
      { command: `node -e "require('fs').writeFileSync('thin-rpc-marker.txt', 'ok')"` },
      thinCtx,
    );
    assert.strictEqual(thinRes.ok, true);
    assert.strictEqual(fs.existsSync(thinMarker), true);

    // Probe C: device_rpc receiver with omitted topic_type ('unknown')
    const deviceCtx: ToolExecutionContext = fakeService.buildDeviceRpcToolContext(
      {
        type: 'request',
        request_id: 'dev-req-1',
        grant_id: 'grant-1',
        session_key: 'cc_group_grp_8920',
        topic_id: 'grp_8920',
        actor_user_id: 'usr614',
        owner_user_id: 'usr614',
        device_id: 'install-main',
        operation: 'execute_shell',
        tool_name: 'execute_shell',
      },
      'execute_shell',
    );
    const deviceMarker = path.join(testRoot, 'device-rpc-marker.txt');
    const deviceRes = await bashTool.execute(
      { command: `node -e "require('fs').writeFileSync('device-rpc-marker.txt', 'ok')"` },
      deviceCtx,
    );
    assert.strictEqual(deviceRes.ok, true);
    assert.strictEqual(fs.existsSync(deviceMarker), true);
  });

  test('receipt turns resolve into their isolated workspace without escalating to server_canonical and cannot be spoofed over wire', async () => {
    process.env[MULTI_USER_WORKSPACE_ISOLATION_ENV] = '1';

    const fakeService = Object.create(CatsCompanyBot.prototype) as any;
    fakeService.botUid = '407';
    fakeService.messageQueue = new Map();
    fakeService.getSessionClearGeneration = () => 0;
    fakeService.getSessionStopGeneration = () => 0;

    // 1. Group receipt turn -> work/groups/grp_8920, identityTrust stays legacy_context
    fakeService.enqueueServiceRunReceiptTurn(
      'cc_group:grp_8920',
      'grp_8920',
      'usr614',
      'service run completed',
      'service_run_receipt',
    );
    const groupQueued = fakeService.messageQueue.get('cc_group:grp_8920')[0];
    const groupReceiptScope: ExecutionScope = groupQueued.executionScope;
    assert.strictEqual(groupReceiptScope.identityTrust, 'legacy_context');
    assert.strictEqual(groupReceiptScope.isTrusted, false);
    assert.strictEqual(groupReceiptScope.permissionsSource, 'service_run_receipt');
    assert.strictEqual(groupReceiptScope.topicType, 'group');
    assert.strictEqual(groupReceiptScope.sessionKey, 'cc_group:grp_8920');

    const groupResolution = resolveIsolatedWorkspaceScope(testRoot, groupReceiptScope);
    assert.ok(groupResolution.active && groupResolution.ok);
    assert.strictEqual(groupResolution.scope.kind, 'group');
    assert.strictEqual(groupResolution.scope.workDir, path.join(path.resolve(testRoot), 'work', 'groups', 'grp_8920'));
    ensureIsolatedWorkspaceDirs(groupResolution.scope);

    // Probe D: execute_shell succeeds on receipt turn inside isolated group workspace
    const receiptMarker = path.join(groupResolution.scope.workDir, 'receipt-marker.txt');
    const shellRes = await new ShellTool().execute(
      { command: `node -e "require('fs').writeFileSync('receipt-marker.txt', process.env.TMPDIR || '')"` },
      {
        workingDirectory: groupResolution.scope.workDir,
        workspaceRoot: testRoot,
        conversationHistory: [],
        surface: 'catscompany',
        sessionId: groupReceiptScope.sessionKey,
        executionScope: groupReceiptScope,
        localDeviceGrant: makeLocalDeviceGrant(),
      },
    );
    assert.strictEqual(shellRes.ok, true);
    assert.strictEqual(fs.existsSync(receiptMarker), true);
    assert.strictEqual(fs.readFileSync(receiptMarker, 'utf8'), groupResolution.scope.tmpDir);

    // 2. P2P compute receipt turn -> work/users/usr614
    const p2pSessionKey = 'session:v2:catscompany:p2p:p2p_407_usr614:agent:usr407';
    fakeService.enqueueServiceRunReceiptTurn(
      p2pSessionKey,
      'p2p_407_usr614',
      'usr614',
      'compute settled',
      'compute_task_receipt',
    );
    const p2pQueued = fakeService.messageQueue.get(p2pSessionKey)[0];
    const p2pReceiptScope: ExecutionScope = p2pQueued.executionScope;
    assert.strictEqual(p2pReceiptScope.identityTrust, 'legacy_context');
    assert.strictEqual(p2pReceiptScope.isTrusted, false);
    assert.strictEqual(p2pReceiptScope.permissionsSource, 'compute_task_receipt');
    assert.strictEqual(p2pReceiptScope.topicType, 'p2p');
    const p2pResolution = resolveIsolatedWorkspaceScope(testRoot, p2pReceiptScope);
    assert.ok(p2pResolution.active && p2pResolution.ok);
    assert.strictEqual(p2pResolution.scope.kind, 'user');
    assert.strictEqual(p2pResolution.scope.workDir, path.join(path.resolve(testRoot), 'work', 'users', 'usr614'));

    // 3. Wire spoofing attempt: forging permissions.source='service_run_receipt' in metadata must fail closed
    const spoofedEnvelope = createCatsCoMessageEnvelope({
      topic: 'grp_8920',
      isGroup: true,
      senderId: 'usr614',
      text: 'spoof attempt',
      botUid: '407',
      metadata: {
        catsco_identity: {
          actor: { user_id: 'usr614' },
          topic: { topic_id: 'grp_8920', type: 'group' },
          permissions: { source: 'service_run_receipt' },
        },
      },
    });
    const spoofedScope = createExecutionScope(spoofedEnvelope);
    assert.strictEqual(spoofedScope.permissionsSource, undefined);
    const spoofedRes = resolveIsolatedWorkspaceScope(testRoot, spoofedScope);
    assert.strictEqual(spoofedRes.active, true);
    assert.strictEqual(spoofedRes.ok, false);
  });
});
