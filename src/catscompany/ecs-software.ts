export const RESOLVE_FIELDS = ['software_repo', 'software_name', 'software_version', 'software_platform'];
const resolveKeys = new Set(['mode', 'action', ...RESOLVE_FIELDS, 'software_filename']);

export function isEcsSoftwareAction(action: unknown): boolean {
  return action === 'software_catalog' || action === 'software_resolve' || action === 'software_fetch';
}

export const SOFTWARE_RUNTIME_GUIDANCE =
  '先备好输入和作业。软件调用明细仅下一步可见，历史隐藏明细不代表失败，需核对时重新查询目录，不要因此重复取包。' +
  '内网包标有 runtime 时取包已含解包和自检。仅 runtime_ready=true 且有 executable 时，紧接着直接用该入口，不要重新解包；' +
  '缺少预期入口或自检失败时不要启动正式作业。仅普通压缩包需自行解包、核验依赖。';

// Persist only a fixed outcome, never a server string, identifier or executable.
export function softwareHistorySummary(action: unknown, success: boolean): string {
  switch (action) {
    case 'software_catalog': return success
      ? '软件目录查询成功，明细已隐藏。需要当前信息时重新查询目录并立即使用。'
      : '软件目录查询失败，明细已隐藏。不要据此推断没有可用软件。';
    case 'software_resolve': return success ? '软件解析成功，明细已隐藏。' : '软件解析失败，明细已隐藏。';
    case 'software_fetch': return success
      ? '取包成功，明细已隐藏。不要因此重复取包；请核对原机准备状态。'
      : '取包失败，明细已隐藏。未确认环境可用，不要启动正式作业。';
    default: return '敏感工具结果已隐藏。';
  }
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
