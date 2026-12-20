import { ARTIFACT_UI_BRIDGE_ERROR_CODES } from '../catscompany/artifact-ui-bridge';
import type {
  ArtifactUIBridgeCallResult,
  ArtifactUIBridgeRecord,
  Tool,
  ToolDefinition,
  ToolExecutionContext,
  ToolExecutionResult,
} from '../types/tool';

export const NO_ACTIVE_UI_BRIDGE_MESSAGE = 'No active UI Bridge sidebar page is open for this conversation';

const SUPPORTED_UI_ACTION_LIST = [
  'click',
  'type',
  'select',
  'hover',
  'scroll',
  'press_key',
  'wait',
] as const;
const SUPPORTED_UI_ACTIONS = new Set<string>(SUPPORTED_UI_ACTION_LIST);

const SUPPORTED_SCROLL_DIRECTION_LIST = ['up', 'down', 'top', 'bottom'] as const;
const SUPPORTED_SCROLL_DIRECTIONS = new Set<string>(SUPPORTED_SCROLL_DIRECTION_LIST);

function notOpenResult(): { ok: false; result: ToolExecutionResult } {
  return {
    ok: false,
    result: {
      ok: false,
      errorCode: ARTIFACT_UI_BRIDGE_ERROR_CODES.NOT_OPEN,
      message: NO_ACTIVE_UI_BRIDGE_MESSAGE,
      retryable: false,
    },
  };
}

function resolveScopedBridge(
  args: unknown,
  context: ToolExecutionContext,
): { ok: true; bridge: ArtifactUIBridgeRecord } | { ok: false; result: ToolExecutionResult } {
  const runtime = context.artifactUIBridge;
  const scope = context.executionScope;
  if (!runtime || !scope || scope.source !== 'catscompany' || !scope.isTrusted || !scope.topicId || !scope.actorUserId) {
    return notOpenResult();
  }

  const rawBridgeId = args && typeof args === 'object' && !Array.isArray(args)
    ? (args as Record<string, unknown>).bridge_id
    : undefined;
  const explicitBridgeId = typeof rawBridgeId === 'string' ? rawBridgeId.trim() : '';

  if (explicitBridgeId) {
    const matched = runtime.getBridgeByIdForScope(explicitBridgeId, scope.topicId, scope.actorUserId);
    if (matched) {
      return { ok: true, bridge: matched };
    }
    const activeOwnBridge = runtime.getActiveBridgeForScope(scope.topicId, scope.actorUserId);
    if (activeOwnBridge) {
      return {
        ok: false,
        result: {
          ok: false,
          errorCode: ARTIFACT_UI_BRIDGE_ERROR_CODES.NOT_OPEN,
          message: `Stale bridge_id "${explicitBridgeId}". The active sidebar bridge_id for this conversation is "${activeOwnBridge.bridgeId}" (omit bridge_id to always target the currently open sidebar page).`,
          retryable: true,
        },
      };
    }
    return notOpenResult();
  }

  const bridge = runtime.getActiveBridgeForScope(scope.topicId, scope.actorUserId);
  if (!bridge) {
    return notOpenResult();
  }

  return { ok: true, bridge };
}

function extractTextContent(content: unknown): string {
  if (typeof content === 'string') return content.trim();
  if (Array.isArray(content)) {
    const parts: string[] = [];
    for (const block of content) {
      if (block && typeof block === 'object' && typeof (block as Record<string, unknown>).text === 'string') {
        const text = ((block as Record<string, unknown>).text as string).trim();
        if (text) parts.push(text);
      }
    }
    if (parts.length > 0) return parts.join('\n');
  }
  if (content !== undefined && content !== null) {
    try {
      return JSON.stringify(content);
    } catch {
      return String(content);
    }
  }
  return '';
}

function formatBridgeCallResult(result: ArtifactUIBridgeCallResult): ToolExecutionResult {
  const hasStructuredContent = result.structuredContent !== undefined && result.structuredContent !== null;
  if (result.isError) {
    const errorCode = result.error?.code || ARTIFACT_UI_BRIDGE_ERROR_CODES.GENERIC_ERROR;
    const baseMessage = result.error?.message || extractTextContent(result.content) || 'Artifact UI Bridge call failed';
    const message = hasStructuredContent
      ? `${errorCode}: ${baseMessage}\n${JSON.stringify(result.structuredContent)}`
      : `${errorCode}: ${baseMessage}`;
    return {
      ok: false,
      errorCode,
      message,
      retryable: errorCode === ARTIFACT_UI_BRIDGE_ERROR_CODES.STALE_REF,
    };
  }

  if (hasStructuredContent) {
    return {
      ok: true,
      content: JSON.stringify(result.structuredContent),
    };
  }

  const text = extractTextContent(result.content);
  return {
    ok: true,
    content: text || '{"ok":true}',
  };
}

async function invokeUIBridgeMethod(
  method: 'ui.snapshot' | 'ui.act' | 'ui.diagnostics',
  args: unknown,
  params: Record<string, unknown>,
  context: ToolExecutionContext,
): Promise<ToolExecutionResult> {
  const resolved = resolveScopedBridge(args, context);
  if (!resolved.ok) return resolved.result;

  try {
    const result = await context.artifactUIBridge!.callTool({
      bridgeId: resolved.bridge.bridgeId,
      name: method,
      arguments: params,
      abortSignal: context.abortSignal,
    });
    return formatBridgeCallResult(result);
  } catch (error: any) {
    const code = typeof error?.code === 'string' && error.code.trim()
      ? error.code.trim()
      : ARTIFACT_UI_BRIDGE_ERROR_CODES.GENERIC_ERROR;
    return {
      ok: false,
      errorCode: code,
      message: String(error?.message || error || 'Artifact UI Bridge call failed'),
      retryable: false,
    };
  }
}

export class SidebarUISnapshotTool implements Tool {
  definition: ToolDefinition = {
    name: 'sidebar_ui_snapshot',
    description:
      'Inspect the currently open sidebar Artifact page via UI Bridge. Returns the page URL, title, visible headings/alerts, and a compact interactive element tree with ephemeral refs (e1, e2, ...) for use with sidebar_ui_act.',
    parameters: {
      type: 'object',
      properties: {
        bridge_id: {
          type: 'string',
          description: 'Optional active UI Bridge ID. Defaults to the currently open sidebar page for this conversation.',
        },
      },
    },
  };

  async execute(args: any, context: ToolExecutionContext): Promise<ToolExecutionResult> {
    return invokeUIBridgeMethod('ui.snapshot', args, {}, context);
  }
}

export class SidebarUIActTool implements Tool {
  definition: ToolDefinition = {
    name: 'sidebar_ui_act',
    description:
      'Operate the currently open sidebar Artifact page directly via UI Bridge (click, type, select, hover, scroll, press_key, or wait) and return a settled post-action snapshot.',
    parameters: {
      type: 'object',
      properties: {
        action: {
          type: 'string',
          enum: [...SUPPORTED_UI_ACTION_LIST],
          description: 'Interactive action to execute on the currently open sidebar page.',
        },
        ref: {
          type: 'string',
          description: 'Element ref returned by sidebar_ui_snapshot (e.g. "e1").',
        },
        value: {
          type: 'string',
          description: 'Text to enter for action="type" or option value/label for action="select".',
        },
        clear: {
          type: 'boolean',
          description: 'Whether to clear the existing input value before typing (default true).',
        },
        submit: {
          type: 'boolean',
          description: 'Whether to press Enter after typing (default false).',
        },
        direction: {
          type: 'string',
          enum: [...SUPPORTED_SCROLL_DIRECTION_LIST],
          description: 'Scroll direction for action="scroll".',
        },
        amount: {
          type: 'number',
          description: 'Scroll distance in pixels for action="scroll".',
        },
        key: {
          type: 'string',
          description: 'Keyboard key name for action="press_key" (e.g. "Enter", "Escape", "Tab").',
        },
        text: {
          type: 'string',
          description: 'Visible text to wait for when action="wait".',
        },
        ms: {
          type: 'number',
          description: 'Duration in milliseconds to wait for action="wait".',
        },
        timeout_ms: {
          type: 'number',
          description: 'Maximum timeout in milliseconds when waiting for text in action="wait".',
        },
        bridge_id: {
          type: 'string',
          description: 'Optional active UI Bridge ID. Defaults to the currently open sidebar page for this conversation.',
        },
      },
      required: ['action'],
    },
  };

  async execute(args: any, context: ToolExecutionContext): Promise<ToolExecutionResult> {
    if (!args || typeof args !== 'object' || Array.isArray(args)) {
      return {
        ok: false,
        errorCode: 'INVALID_TOOL_ARGUMENTS',
        message: 'sidebar_ui_act requires an object argument with a valid "action".',
        retryable: false,
      };
    }

    const action = typeof args.action === 'string' ? args.action.trim() : '';
    if (!SUPPORTED_UI_ACTIONS.has(action)) {
      return {
        ok: false,
        errorCode: 'INVALID_TOOL_ARGUMENTS',
        message: `Unsupported sidebar_ui_act action "${action}". Expected one of: ${SUPPORTED_UI_ACTION_LIST.join(', ')}.`,
        retryable: false,
      };
    }

    if (args.direction !== undefined && !SUPPORTED_SCROLL_DIRECTIONS.has(String(args.direction))) {
      return {
        ok: false,
        errorCode: 'INVALID_TOOL_ARGUMENTS',
        message: `Unsupported scroll direction "${String(args.direction)}". Expected one of: ${SUPPORTED_SCROLL_DIRECTION_LIST.join(', ')}.`,
        retryable: false,
      };
    }

    const params: Record<string, unknown> = { action };
    if (typeof args.ref === 'string' && args.ref.trim()) params.ref = args.ref.trim();
    if (typeof args.value === 'string') params.value = args.value;
    if (typeof args.clear === 'boolean') params.clear = args.clear;
    if (typeof args.submit === 'boolean') params.submit = args.submit;
    if (typeof args.direction === 'string') params.direction = args.direction;
    if (typeof args.amount === 'number' && Number.isFinite(args.amount)) params.amount = args.amount;
    if (typeof args.key === 'string' && args.key.trim()) params.key = args.key.trim();
    if (typeof args.text === 'string') params.text = args.text;
    if (typeof args.ms === 'number' && Number.isFinite(args.ms)) params.ms = args.ms;
    if (typeof args.timeout_ms === 'number' && Number.isFinite(args.timeout_ms)) params.timeout_ms = args.timeout_ms;

    return invokeUIBridgeMethod('ui.act', args, params, context);
  }
}

export class SidebarUIDiagnosticsTool implements Tool {
  definition: ToolDefinition = {
    name: 'sidebar_ui_diagnostics',
    description:
      'Read recent sanitized console errors, unhandled exceptions, and failed XHR/Fetch responses from the currently open sidebar Artifact page.',
    parameters: {
      type: 'object',
      properties: {
        bridge_id: {
          type: 'string',
          description: 'Optional active UI Bridge ID. Defaults to the currently open sidebar page for this conversation.',
        },
      },
    },
  };

  async execute(args: any, context: ToolExecutionContext): Promise<ToolExecutionResult> {
    return invokeUIBridgeMethod('ui.diagnostics', args, {}, context);
  }
}

export function createSidebarUITools(): Tool[] {
  return [
    new SidebarUISnapshotTool(),
    new SidebarUIActTool(),
    new SidebarUIDiagnosticsTool(),
  ];
}
