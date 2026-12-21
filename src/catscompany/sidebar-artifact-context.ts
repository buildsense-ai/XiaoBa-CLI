import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { isHostedArtifactV2Id, type SidebarArtifactHint } from '../core/sidebar-artifact-hint';
import { resolveLocalFileAccess } from '../tools/local-file-gateway';

export type SidebarArtifactIdentity = Pick<SidebarArtifactHint, 'id' | 'title'>;

const APP_ID = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/;
const CONTROL = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u;

export function parseSidebarArtifactIdentity(value: unknown): SidebarArtifactIdentity | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return;
  const { id, title } = value as Record<string, unknown>;
  if (typeof id !== 'string' || !APP_ID.test(id)
    || typeof title !== 'string' || !title.trim() || title.length > 160 || CONTROL.test(title)) return;
  return { id, title };
}

async function workspaceDirectory(root: string, entry: unknown): Promise<string | undefined> {
  if (typeof entry !== 'string' || !entry || entry.length > 512 || CONTROL.test(entry) || /[\\:<>"|?*]/.test(entry)) return;
  const parts = entry.split('/');
  if (parts.some(part => !part || part === '.' || part === '..' || part !== part.trim() || part.endsWith('.')
    || /^(?:con|prn|aux|nul|com[1-9\u00b9\u00b2\u00b3]|lpt[1-9\u00b9\u00b2\u00b3])(?:\.|$)/i.test(part))) return;
  const target = path.join(root, ...parts);
  if (target.length > 512 || CONTROL.test(target)) return;
  if (!resolveLocalFileAccess({ surface: 'catscompany', workspaceRoot: root, workingDirectory: root, conversationHistory: [] }, {
    operation: 'read_file', absolutePath: target,
  }).ok) return;
  try {
    let dir = root;
    for (const part of parts) {
      dir = path.join(dir, part);
      if (!(await fs.lstat(dir)).isDirectory()) return;
    }
    const real = await fs.realpath(dir);
    if (path.relative(target, real)) return;
    await fs.access(real, fs.constants.R_OK | fs.constants.X_OK);
    return real;
  } catch {
    return;
  }
}

function nameKey(value: string): string {
  return value.normalize('NFKC').toLowerCase().replace(/[^\p{L}\p{N}]/gu, '');
}

export async function locateSidebarArtifactProject(
  artifact: SidebarArtifactIdentity, workspaceRoot: string,
  direct = process.env.CATSCO_SIDEBAR_ARTIFACT_PROJECTS,
  unified = process.env.CATSCO_SIDEBAR_ARTIFACT_ROOT,
): Promise<Pick<SidebarArtifactHint, 'projectRoot' | 'artifactRoot'>> {
  if (isHostedArtifactV2Id(artifact.id)) return {};
  if (!path.isAbsolute(workspaceRoot) || (!direct && !unified)) return {};
  try {
    const workspace = await fs.realpath(workspaceRoot);
    if (direct && Buffer.byteLength(direct) <= 32_768) {
      let map: unknown;
      try { map = JSON.parse(direct); } catch { /* try the shared root */ }
      if (map && typeof map === 'object' && !Array.isArray(map) && Object.prototype.hasOwnProperty.call(map, artifact.id)) {
        const projectRoot = await workspaceDirectory(workspace, (map as Record<string, unknown>)[artifact.id]);
        if (projectRoot) return { projectRoot };
      }
    }
    const artifactRoot = unified === '.' ? workspace : await workspaceDirectory(workspace, unified);
    if (!artifactRoot) return {};
    const dirs = await fs.readdir(artifactRoot, { withFileTypes: true });
    const names = new Set([nameKey(artifact.id), nameKey(artifact.title)].filter(Boolean));
    const matches = dirs.filter(dir => dir.isDirectory() && names.has(nameKey(dir.name)));
    if (matches.length !== 1) return { artifactRoot };
    const entry = unified === '.' ? matches[0].name : `${unified}/${matches[0].name}`;
    const projectRoot = await workspaceDirectory(workspace, entry);
    return projectRoot ? { projectRoot } : { artifactRoot };
  } catch {
    return {};
  }
}
