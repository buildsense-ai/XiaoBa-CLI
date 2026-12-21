export const RESOLVE_FIELDS = ['software_repo', 'software_name', 'software_version', 'software_platform'];
const resolveKeys = new Set(['mode', 'action', ...RESOLVE_FIELDS, 'software_filename']);

export function isEcsSoftwareAction(action: unknown): boolean {
  return action === 'software_catalog' || action === 'software_resolve' || action === 'software_fetch';
}

// The server owns the repository list. Accept identifiers, never a locator or a shell fragment.
export function validSoftwareResolve(args: Record<string, unknown>): boolean {
  const { software_repo: repo, software_name: name, software_version: version,
    software_platform: platform, software_filename: filename } = args;
  return args.mode === 'ecs' && Object.keys(args).every(key => resolveKeys.has(key))
    && typeof repo === 'string' && /^[a-z0-9][a-z0-9_-]*$/.test(repo)
    && typeof name === 'string' && name.length <= 200 && !name.includes('..')
    && (/^[a-zA-Z0-9_][a-zA-Z0-9._+-]*$/.test(name)
      || (repo === 'npm' && /^@[a-z0-9][a-z0-9._-]*\/[a-z0-9][a-z0-9._-]*$/.test(name)))
    && typeof version === 'string' && version.length <= 100 && /^[a-zA-Z0-9][a-zA-Z0-9._+!-]*$/.test(version) && !version.includes('..')
    && (platform === 'linux-x64' || platform === 'linux-arm64')
    && (!('software_filename' in args) || (typeof filename === 'string' && !filename.includes('..')
      && /^[a-zA-Z0-9][a-zA-Z0-9._+-]{0,199}$/.test(filename)));
}

// Also project rejected calls: arguments can contain private names, URLs or paths.
// OpenAI passes stringified arguments; Anthropic tool_use carries a parsed input.
export function softwareDisplayInput(tool: unknown, input: unknown): Record<string, unknown> | undefined {
  if (tool !== 'catsco_compute') return undefined;
  if (typeof input === 'string') {
    try { input = JSON.parse(input); } catch { return {}; }
  }
  if (!input || typeof input !== 'object' || !('action' in input) || !isEcsSoftwareAction(input.action)) return undefined;
  return { mode: 'ecs', action: input.action };
}
