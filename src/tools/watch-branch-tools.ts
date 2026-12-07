import { Tool, ToolDefinition, ToolExecutionContext, ToolExecutionResult } from '../types/tool';
import { parseExplicitTargetDeviceId, type WatchBranchRecord } from '../core/watch-branch-store';

function formatBranchLine(rec: WatchBranchRecord): string {
  const nextStr = rec.status === 'active'
    ? `下次巡检=${new Date(rec.nextCheckAt).toISOString()}`
    : `结束原因=${rec.stopReason || rec.status}`;
  const memoPreview = rec.memo
    ? ` | 备忘=${rec.memo.slice(0, 140)}${rec.memo.length > 140 ? '…' : ''}`
    : '';
  return [
    `- [${rec.status}] ${rec.branchId}`,
    `进度=${rec.checkCount}/${rec.maxChecks}`,
    `间隔=${Math.round(rec.intervalMs / 1000)}s`,
    ...(rec.targetDeviceId ? [`目标设备=${rec.targetDeviceId}`] : []),
    nextStr,
    `最新状态=${rec.lastStatusSummary || '(无)'}${memoPreview}`,
  ].join(' | ');
}

export class StartWatchBranchTool implements Tool {
  definition: ToolDefinition = {
    name: 'start_watch_branch',
    description: [
      '启动或更新一个持久化长周期巡检分支（Watch Branch Agent），用于在后台跨数十分钟至数小时自主盯梢外部长任务（如集群作业、文件产物、异步流程），并在满足条件或发生异常时自动唤醒当前主会话。',
      '休眠期间零 LLM 消耗且跨重启自动恢复；每次醒来以全新短上下文只读勘察现场，不依赖硬编码文件名，严禁修改业务文件或代提作业。',
      '提交长耗时任务后调用本工具即可优雅结束当前回合，待 Watch Branch 发现进展或报错后再自动唤醒你继续推进下一步。',
    ].join('\n'),
    parameters: {
      type: 'object',
      properties: {
        branch_id: {
          type: 'string',
          description: '可选。分支 ID（1-64 位字母数字及 . _ : -）；传入当前会话已有活跃 ID 可原地更新目标或间隔，不传则自动生成。',
        },
        goal: {
          type: 'string',
          description: '必填。用自然语言描述要盯梢的任务目标、相关目录/作业背景与需要核实的关键信息。',
        },
        wake_condition: {
          type: 'string',
          description: '可选。明确什么条件下才唤醒主 Agent（默认：任务完成、失败、异常卡住或需要主 Agent 决策时唤醒）。',
        },
        interval_sec: {
          type: 'number',
          description: '可选。巡检间隔秒数（15~3600，默认 60）。Branch 每次醒来也可根据现场进度动态调整下次等待间隔。',
        },
        max_duration_hours: {
          type: 'number',
          description: '可选。最长值守小时数（默认 12，上限 72）。到期会自动收口并发送一次通知。',
        },
        max_checks: {
          type: 'number',
          description: '可选。最大 AI 巡检次数预算（默认 120，上限 500）。',
        },
        watch_paths: {
          type: 'array',
          items: { type: 'string' },
          description: '可选。重点监控的本地目录或文件路径列表（最多 10 项）。既是额外授权只读目录根，也用于零 token 变更指纹跳过加速。',
        },
        replace_existing: {
          type: 'boolean',
          description: '可选。为 true 时先停止当前会话其他活跃的 Watch Branch，再启动本分支。',
        },
        target_ref: {
          type: 'string',
          description: '可选。关联的外部目标标识（如案例 ID、作业 ID 或请求 ID，最多 128 字符），用于实时看板关联展示。',
        },
        target_device_id: {
          type: 'string',
          description: '可选。当会话中存在多台已授权远程设备且未指定默认设备时，显式绑定只读探针要访问的目标设备 ID 或精确设备名（如 PC-20250808YJEP）；仍受发起者本人的有效授权校验。传空字符串可清除已有绑定。',
        },
      },
      required: ['goal'],
    },
  };

  async execute(args: any, context: ToolExecutionContext): Promise<ToolExecutionResult> {
    const runtime = context.watchBranchRuntime;
    if (!runtime) {
      return {
        ok: false,
        errorCode: 'TOOL_EXECUTION_ERROR',
        message: '当前会话运行环境未启用持久化 Watch Branch 能力。',
      };
    }

    const parsedTargetDevice = parseExplicitTargetDeviceId(args?.target_device_id);
    if (parsedTargetDevice.kind === 'invalid') {
      return {
        ok: false,
        errorCode: 'INVALID_TOOL_ARGUMENTS',
        message: `启动 Watch Branch 失败（INVALID_ARGUMENTS）：${parsedTargetDevice.error}`,
      };
    }

    const res = await runtime.startOrUpdate({
      branchId: typeof args?.branch_id === 'string' ? args.branch_id : undefined,
      goal: String(args?.goal || ''),
      wakeCondition: typeof args?.wake_condition === 'string' ? args.wake_condition : undefined,
      intervalSec: typeof args?.interval_sec === 'number' ? args.interval_sec : undefined,
      maxDurationHours: typeof args?.max_duration_hours === 'number' ? args.max_duration_hours : undefined,
      maxChecks: typeof args?.max_checks === 'number' ? args.max_checks : undefined,
      watchPaths: Array.isArray(args?.watch_paths) ? args.watch_paths.map((v: unknown) => String(v || '')) : undefined,
      replaceExisting: args?.replace_existing === true,
      targetRef: typeof args?.target_ref === 'string' ? args.target_ref : undefined,
      targetDeviceId: parsedTargetDevice.kind === 'clear'
        ? ''
        : (parsedTargetDevice.kind === 'valid' ? parsedTargetDevice.value : undefined),
    }, context.workingDirectory);

    if (!res.ok) {
      return {
        ok: false,
        errorCode: res.code === 'INVALID_ARGUMENTS' ? 'INVALID_TOOL_ARGUMENTS' : 'TOOL_EXECUTION_ERROR',
        message: `启动 Watch Branch 失败（${res.code}）：${res.error}`,
      };
    }

    const rec = res.record;
    const diag = res.watchPathDiagnostics;
    const lines = [
      res.updated ? `已更新长周期 Watch Branch：${rec.branchId}` : `已启动长周期 Watch Branch：${rec.branchId}`,
      `巡检间隔：${Math.round(rec.intervalMs / 1000)} 秒（下次预计巡检：${new Date(rec.nextCheckAt).toISOString()}）`,
      `预算上限：最多 ${rec.maxChecks} 次 AI 巡检，截止时间 ${new Date(rec.expiresAt).toISOString()}`,
      res.maxChecksAdjustedFrom !== undefined
        ? `提示：请求的 max_checks=${res.maxChecksAdjustedFrom} 小于已完成巡检次数 (${rec.checkCount})，已自动调整为 ${rec.maxChecks} 以避免立即到期。`
        : '',
      '权限模式：严格只读沙箱 (watch_read_file/watch_glob/watch_grep/watch_parent_status)',
      rec.targetRef ? `关联目标标识：${rec.targetRef}` : '',
      rec.targetDeviceId ? `绑定探针目标设备：${rec.targetDeviceId}` : '',
    ];
    if (diag && diag.resolved.length > 0) {
      lines.push(`监控路径（已就绪）：${diag.resolved.join(', ')}`);
    } else if (!diag && rec.watchPaths.length > 0) {
      lines.push(`监控路径：${rec.watchPaths.join(', ')}`);
    }
    if (diag && diag.unresolved.length > 0) {
      lines.push(`警告：以下 watch_paths 当前在宿主机不存在（可能是尚未生成的输出目录，也可能是路径拼写或跨平台路径错误；当前暂未生效，目录出现后后续巡检会自动生效）：${diag.unresolved.join(', ')}`);
    }
    if (diag && diag.excluded.length > 0) {
      lines.push(`警告：以下 watch_paths 命中安全/附件缓存排除规则，不会被读取或监控：${diag.excluded.join(', ')}`);
    }
    lines.push('说明：分支将在后台低成本值守，重启自动恢复；用户发送 /stop 或 /clear 会自动终止全部值守分支。');
    return {
      ok: true,
      content: lines.filter(Boolean).join('\n'),
    };
  }
}

export class ListWatchBranchesTool implements Tool {
  definition: ToolDefinition = {
    name: 'list_watch_branches',
    description: '查看当前会话中正在值守的持久化 Watch Branch（以及可选最近已结束的分支）和它们最新的备忘摘要。',
    parameters: {
      type: 'object',
      properties: {
        include_recent: {
          type: 'boolean',
          description: '可选。为 true 时一并列出当前会话最近已结束/停止的分支记录（默认 false，仅显示活跃分支）。',
        },
      },
      required: [],
    },
  };

  async execute(args: any, context: ToolExecutionContext): Promise<ToolExecutionResult> {
    const runtime = context.watchBranchRuntime;
    if (!runtime) {
      return {
        ok: false,
        errorCode: 'TOOL_EXECUTION_ERROR',
        message: '当前会话运行环境未启用持久化 Watch Branch 能力。',
      };
    }
    const records = runtime.list(args?.include_recent === true);
    if (records.length === 0) {
      return { ok: true, content: '当前会话没有活跃的 Watch Branch。' };
    }
    return {
      ok: true,
      content: `当前会话 Watch Branch（共 ${records.length} 条）：\n${records.map(formatBranchLine).join('\n')}`,
    };
  }
}

export class StopWatchBranchTool implements Tool {
  definition: ToolDefinition = {
    name: 'stop_watch_branch',
    description: '停止当前会话中指定的（或全部）持久化 Watch Branch，立即中止在途检查并撤销其唤醒绑定。',
    parameters: {
      type: 'object',
      properties: {
        branch_id: {
          type: 'string',
          description: '要停止的分支 ID（与 stop_all 二选一）。',
        },
        stop_all: {
          type: 'boolean',
          description: '为 true 时停止当前会话全部活跃的 Watch Branch。',
        },
        reason: {
          type: 'string',
          description: '可选。停止原因说明。',
        },
      },
      required: [],
    },
  };

  async execute(args: any, context: ToolExecutionContext): Promise<ToolExecutionResult> {
    const runtime = context.watchBranchRuntime;
    if (!runtime) {
      return {
        ok: false,
        errorCode: 'TOOL_EXECUTION_ERROR',
        message: '当前会话运行环境未启用持久化 Watch Branch 能力。',
      };
    }
    const reason = typeof args?.reason === 'string' && args.reason.trim() ? args.reason.trim() : 'manual_stop';
    if (args?.stop_all === true) {
      const count = await runtime.stopAll(reason);
      return { ok: true, content: `已停止当前会话全部活跃 Watch Branch（共 ${count} 个）。` };
    }
    const branchId = String(args?.branch_id || '').trim();
    if (!branchId) {
      return {
        ok: false,
        errorCode: 'INVALID_TOOL_ARGUMENTS',
        message: '请提供 branch_id，或设置 stop_all: true。',
      };
    }
    const res = await runtime.stop(branchId, reason);
    if (!res.ok) {
      return {
        ok: false,
        errorCode: res.code === 'NOT_FOUND' ? 'INVALID_TOOL_ARGUMENTS' : 'TOOL_EXECUTION_ERROR',
        message: `停止 Watch Branch 失败（${res.code}）：${res.error}`,
      };
    }
    return { ok: true, content: `已停止 Watch Branch ${branchId} 并撤销其唤醒绑定。` };
  }
}
