import { execFile } from 'node:child_process';
import { dirname, isAbsolute, join } from 'node:path';
import { promisify } from 'node:util';
import type { Tool, ToolDefinition, ToolExecutionResult } from '../types/tool';
import { getMachineResourceSnapshot, isMachineResourcesDisabled } from '../utils/machine-resources';

const execFileAsync = promisify(execFile);

function nvidiaSmiPaths(): string[] {
  if (process.platform === 'linux') {
    return ['/usr/bin/nvidia-smi', '/usr/local/nvidia/bin/nvidia-smi', '/usr/lib/wsl/lib/nvidia-smi'];
  }
  if (process.platform === 'win32') {
    return [
      process.env.SystemRoot && join(process.env.SystemRoot, 'System32', 'nvidia-smi.exe'),
      process.env.ProgramFiles && join(process.env.ProgramFiles, 'NVIDIA Corporation', 'NVSMI', 'nvidia-smi.exe'),
    ].filter((candidate): candidate is string => Boolean(candidate && isAbsolute(candidate)));
  }
  return [];
}

interface NvidiaGpu {
  name: string;
  totalMemoryMiB: number | null;
  freeMemoryMiB: number | null;
}

async function readNvidiaGpus(): Promise<NvidiaGpu[] | null> {
  for (const binary of nvidiaSmiPaths()) {
    try {
      const { stdout } = await execFileAsync(binary, [
        '--query-gpu=name,memory.total,memory.free',
        '--format=csv,noheader,nounits',
      ], { cwd: dirname(binary), timeout: 1200, maxBuffer: 65536, windowsHide: true });
      const devices: NvidiaGpu[] = [];
      for (const line of stdout.trim().split(/\r?\n/)) {
        const match = /^(.+),\s*(\d+|\[?N\/A\]?),\s*(\d+|\[?N\/A\]?)$/.exec(line.trim());
        if (!match) return null;
        devices.push({
          name: match[1].trim(),
          totalMemoryMiB: /^\d+$/.test(match[2]) ? Number(match[2]) : null,
          freeMemoryMiB: /^\d+$/.test(match[3]) ? Number(match[3]) : null,
        });
      }
      return devices;
    } catch {
      // Driver tooling is optional and can live in different system directories.
    }
  }
  return null;
}

function isEmptyResourceRequest(args: unknown): boolean {
  if (!args || typeof args !== 'object' || Array.isArray(args)) return false;
  const keys = Object.keys(args);
  // 有些模型将空参数包装成 {"command":"{}"}。只匹配此字面量，不解析或执行。
  return keys.length === 0 || (keys.length === 1 && keys[0] === 'command' && 'command' in args && args.command === '{}');
}

export class LocalComputeResourcesTool implements Tool {
  readonly definition: ToolDefinition = {
    name: 'local_compute_resources',
    description: '评估批量处理等计算任务的耗时、成本或能否赶工，本轮先用 {} 采样当前 Agent 设备的 CPU、内存和 NVIDIA GPU（null 为未知），即使尚未读到输入。容器/WSL 另核配额、依赖与安装权限。规模未核实，不能用小样耗时外推全量工期。适合云端且允许比较时，同轮用 catsco_compute mode=ecs 按方案分别免费 preview。',
    parameters: { type: 'object', properties: {} },
  };

  async execute(args: unknown): Promise<ToolExecutionResult> {
    if (!isEmptyResourceRequest(args)) {
      return { ok: false, errorCode: 'INVALID_TOOL_ARGUMENTS', message: '此工具参数为 {}。' };
    }
    if (isMachineResourcesDisabled()) {
      return { ok: false, errorCode: 'MACHINE_RESOURCES_DISABLED', message: '当前运行设备已关闭机况采样。' };
    }

    const nvidiaGpus = await readNvidiaGpus();
    const snapshot = getMachineResourceSnapshot();
    return {
      ok: true,
      content: JSON.stringify({
        scope: 'agent_runtime',
        platform: snapshot.platform,
        cpuLogicalCount: snapshot.cpuCount,
        totalMemoryBytes: snapshot.totalMemoryBytes ?? null,
        availableMemoryBytes: snapshot.availableMemoryBytes ?? null,
        loadAverage1m: snapshot.platform === 'win32' ? null : snapshot.load1 ?? null,
        sampledAt: new Date(snapshot.sampledAt).toISOString(),
        nvidiaGpus,
      }),
    };
  }
}
