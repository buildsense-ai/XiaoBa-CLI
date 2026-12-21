import assert from 'node:assert/strict';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { test } from 'node:test';
import { createCatsCoMessageEnvelope } from '../src/catscompany/message-envelope';
import { locateSidebarArtifactProject } from '../src/catscompany/sidebar-artifact-context';
import { buildSidebarArtifactHint, isHostedArtifactV2Id, isSidebarArtifactHint } from '../src/core/sidebar-artifact-hint';
import { AnthropicProvider } from '../src/providers/anthropic-provider';
import { OpenAIProvider } from '../src/providers/openai-provider';
import type { Message } from '../src/types';

const artifact = { id: 'app-a', title: 'My App' };

test('accepts only the addressed canonical sidebar identity, never a supplied path', () => {
  const topic = 'p2p_7_43';
  const catsco_identity = {
    actor: { user_id: 'usr7' }, agent: { agent_id: 'usr43' }, topic: { topic_id: topic, type: 'p2p' },
    permissions: { source: 'server_canonical_message' },
  };
  const artifact_sidebar = { ...artifact, project_root: '/untrusted' };
  const parse = (metadata: Record<string, unknown>, botUid = 'usr43', senderId = 'usr7') =>
    createCatsCoMessageEnvelope({ topic, senderId, text: 'this App', metadata, botUid }).sidebarArtifact;
  assert.deepEqual(parse({ catsco_identity, artifact_sidebar }), artifact);
  assert.equal(parse({ artifact_sidebar }), undefined);
  assert.equal(parse({ catsco_identity, artifact_sidebar }, 'usr44'), undefined);
  assert.equal(parse({ catsco_identity, artifact_sidebar }, 'usr43', 'usr8'), undefined);
  assert.equal(parse({ catsco_identity, artifact_sidebar: { ...artifact, id: '../app-a' } }), undefined);
});

test('uses the direct source directory or anchors by name in the shared source root', async (t) => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'sidebar-artifact-'));
  t.after(() => fs.rm(tmp, { recursive: true, force: true }));
  const workspace = path.join(tmp, 'work');
  const root = path.join(workspace, 'source');
  const project = path.join(root, 'my-app');
  const override = path.join(workspace, 'custom');
  const outside = path.join(tmp, 'outside');
  await fs.mkdir(project, { recursive: true });
  await fs.mkdir(override);
  await fs.mkdir(outside);
  await fs.mkdir(path.join(workspace, 'tmp', 'downloads'), { recursive: true });
  await fs.writeFile(path.join(workspace, 'file'), 'x');
  await fs.symlink(outside, path.join(workspace, 'escape'), 'junction');
  await fs.symlink(project, path.join(workspace, 'alias'), 'junction');
  const locate = (entry: string, unified = '') =>
    locateSidebarArtifactProject(artifact, workspace, JSON.stringify({ 'app-a': entry }), unified);
  assert.deepEqual(await locate('custom', 'source'), { projectRoot: await fs.realpath(override) });
  assert.deepEqual(await locate('missing', 'source'), { projectRoot: await fs.realpath(project) });
  assert.deepEqual(await locateSidebarArtifactProject({ id: 'app-b', title: 'Other App' }, workspace, '', 'source'),
    { artifactRoot: await fs.realpath(root) });
  const workspaceProject = path.join(workspace, 'app-a');
  await fs.mkdir(workspaceProject);
  assert.deepEqual(await locateSidebarArtifactProject(artifact, workspace, '', '.'),
    { projectRoot: await fs.realpath(workspaceProject) });
  assert.deepEqual(await locateSidebarArtifactProject({ id: 'app-b', title: 'Other App' }, workspace, '', '.'),
    { artifactRoot: await fs.realpath(workspace) });
  assert.deepEqual(await locate('.'), {});
  for (const entry of [outside, 'C:/escape', '../outside', 'source/../source', './source', 'source\\my-app',
    'escape', 'alias', 'tmp/downloads', 'file', 'source/missing']) {
    assert.deepEqual(await locate(entry), {}, entry);
    assert.deepEqual(await locateSidebarArtifactProject(artifact, workspace, '', entry), {}, entry);
  }
});

test('points to the installed skill only when the project directory is unresolved', () => {
  const withProject = buildSidebarArtifactHint({ ...artifact, projectRoot: '/source/a' });
  assert.doesNotMatch(String(withProject.content), /artifact-publish/);
  for (const hint of [artifact, { ...artifact, artifactRoot: '/source' }]) {
    const unresolved = String(buildSidebarArtifactHint(hint).content);
    assert.match(unresolved, /installed artifact-publish skill for read-only project discovery/);
    assert.match(unresolved, /within existing tool permissions/);
    assert.match(unresolved, /Do not publish or change services/);
  }
});

test('keeps hosted V2 art_<uuid> sidebar hints neutral without legacy local-source or artifact-publish instructions', async (t) => {
  const hosted = { id: 'art_e432f1af-883a-4a7b-870c-081682526b25', title: '协作任务看板' };
  assert.equal(isHostedArtifactV2Id(hosted.id), true);
  assert.equal(isHostedArtifactV2Id('app-a'), false);
  assert.equal(isHostedArtifactV2Id('art_custom'), false);

  const hint = buildSidebarArtifactHint(hosted);
  assert.equal(isSidebarArtifactHint(hint), true);
  const content = String(hint.content);
  assert.doesNotMatch(content, /artifact-publish/);
  assert.doesNotMatch(content, /local_source_root|shared_artifact_root/);
  assert.doesNotMatch(content, /source is unavailable/);
  assert.match(content, /"app_id":"art_e432f1af-883a-4a7b-870c-081682526b25"/);
  assert.match(content, /"title":"协作任务看板"/);

  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'sidebar-artifact-v2-'));
  t.after(() => fs.rm(tmp, { recursive: true, force: true }));
  const workspace = path.join(tmp, 'work');
  const matchingTitleDir = path.join(workspace, 'source', '协作任务看板');
  await fs.mkdir(matchingTitleDir, { recursive: true });
  assert.deepEqual(
    await locateSidebarArtifactProject(hosted, workspace, JSON.stringify({ [hosted.id]: 'source/协作任务看板' }), 'source'),
    {},
  );
});

test('sidebar contents only change the request tail on OpenAI Chat/Responses and both Anthropic paths', () => {
  const durable: Message[] = [
    { role: 'system', content: 'Stable system prompt' },
    { role: 'user', content: 'Inspect this App' },
    { role: 'assistant', content: null, tool_calls: [{ id: 'x', type: 'function', function: { name: 'read_file', arguments: '{}' } }] },
    { role: 'tool', content: 'tool response', tool_call_id: 'x' },
  ];
  const a = [...durable, buildSidebarArtifactHint({ id: 'app-a', title: 'App A', projectRoot: '/source/a' })];
  const b = [...durable, buildSidebarArtifactHint({ id: 'app-b', title: 'App B', projectRoot: '/source/b' })];
  const openai = new OpenAIProvider({ provider: 'openai', apiKey: 'test', apiUrl: 'https://api.openai.com/v1' }) as any;
  const chatA = openai.buildRequestBody(a);
  const chatB = openai.buildRequestBody(b);
  assert.deepEqual(chatA.messages.slice(0, -1), chatB.messages.slice(0, -1));
  assert.match(chatA.messages.at(-1).content, /\/source\/a/);
  for (const compat of [true, false]) {
    const options = { promptCacheContext: { sessionKey: 'sidebar', explicitCaching: true } };
    const responseA = openai.buildResponsesRequestBody(a, [], false, options, compat);
    const responseB = openai.buildResponsesRequestBody(b, [], false, options, compat);
    assert.equal(responseA.instructions, 'Stable system prompt');
    assert.equal(responseA.prompt_cache_key, responseB.prompt_cache_key);
    assert.deepEqual(responseA.input.slice(0, -1), responseB.input.slice(0, -1));
    assert.equal(responseA.input.at(-1).role, 'developer');
    assert.match(JSON.stringify(responseA.input.at(-1)), /\/source\/a/);
  }
  for (const apiUrl of ['https://api.anthropic.com/v1', 'https://relay.invalid/v1']) {
    const anthropic = new AnthropicProvider({ provider: 'anthropic', apiKey: 'test', apiUrl }) as any;
    const wireA = anthropic.transformMessages(a);
    const wireB = anthropic.transformMessages(b);
    assert.deepEqual(wireA.system, wireB.system);
    assert.deepEqual(wireA.system, anthropic.transformMessages(durable).system);
    assert.deepEqual(wireA.messages.slice(0, -1), wireB.messages.slice(0, -1));
    assert.equal(wireA.messages.at(-1).content[0].type, 'tool_result');
    assert.deepEqual(wireA.messages.at(-1).content.slice(0, -1), wireB.messages.at(-1).content.slice(0, -1));
    assert.match(wireA.messages.at(-1).content.at(-1).text, /\/source\/a/);
  }
});
