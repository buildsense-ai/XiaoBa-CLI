import crypto from 'crypto';
import type {
  ArtifactUIBridgeCallResult,
  ArtifactUIBridgeRecord,
  ArtifactUIBridgeRuntime,
} from '../types/tool';
import { Logger } from '../utils/logger';

export const DEFAULT_ARTIFACT_UI_BRIDGE_TIMEOUT_MS = 25_000;

export const UI_BRIDGE_TOOL_NAMES = new Set<string>([
  'ui.snapshot',
  'ui.act',
  'ui.diagnostics',
]);

export const ARTIFACT_UI_BRIDGE_ERROR_CODES = {
  NOT_OPEN: 'UI_BRIDGE_NOT_OPEN',
  GENERIC_ERROR: 'UI_BRIDGE_ERROR',
  INVALID_REQUEST: 'invalid_request',
  PAGE_NOT_OPEN: 'page_not_open',
  STALE_REF: 'stale_ref',
  ABORTED: 'aborted',
  TIMEOUT: 'timeout',
  TRANSPORT_CLOSED: 'transport_closed',
  TOOL_ERROR: 'tool_error',
} as const;

export interface ArtifactWebMcpErrorPayload {
  code: string;
  message: string;
}

export interface ArtifactWebMcpToolDescriptor {
  name: string;
  description?: string;
  inputSchema?: Record<string, unknown>;
  [key: string]: unknown;
}

/**
 * Wire format matching `cats-company/server/artifact_webmcp.go` (`MsgArtifactWebMcp`).
 */
export interface CatsArtifactWebMcpMessage {
  type: 'tools_sync' | 'detach' | 'tool_call' | 'tool_result';
  bridge_id?: string;
  app_id?: string;
  topic_id?: string;
  actor_user_id?: string;
  call_id?: string;
  name?: string;
  arguments?: Record<string, unknown>;
  tools?: ArtifactWebMcpToolDescriptor[];
  is_error?: boolean;
  content?: unknown;
  structured_content?: unknown;
  error?: ArtifactWebMcpErrorPayload;
  reason?: string;
  title?: string;
}

export class ArtifactUIBridgeError extends Error {
  readonly code: string;

  constructor(code: string, message: string) {
    super(message);
    this.name = 'ArtifactUIBridgeError';
    this.code = code;
  }
}

export function normalizeArtifactBridgeActorUid(value: unknown): string {
  const raw = String(value ?? '').trim();
  if (!raw) return '';
  const numeric = raw.match(/^(?:usr)?(\d+)$/i);
  return numeric ? `usr${numeric[1]}` : raw;
}

function scopeKey(topicId: string, actorUserId: string): string {
  return `${topicId}\0${actorUserId}`;
}

function buildCallId(): string {
  if (typeof crypto.randomUUID === 'function') {
    return `ui_call_${crypto.randomUUID()}`;
  }
  return `ui_call_${Date.now()}_${crypto.randomBytes(8).toString('hex')}`;
}

interface PendingBridgeCall {
  bridgeId: string;
  callId: string;
  resolve: (result: ArtifactUIBridgeCallResult) => void;
  reject: (err: Error) => void;
  timer: NodeJS.Timeout;
  cleanupAbort?: () => void;
}

export interface ArtifactUIBridgeClientOptions {
  send: (envelope: { artifact_webmcp: CatsArtifactWebMcpMessage }) => void;
  defaultTimeoutMs?: number;
  now?: () => number;
}

/**
 * Stateful CatsCo `artifact_webmcp` WS bridge tracker and RPC dispatcher.
 * Tracks active bridges strictly by normalized `(topicId, actorUserId)` and `bridgeId`,
 * and fails pending calls immediately on `detach`, `AbortSignal`, timeout, or WS close.
 */
export class ArtifactUIBridgeClient implements ArtifactUIBridgeRuntime {
  private readonly byBridgeId = new Map<string, ArtifactUIBridgeRecord>();
  private readonly byScope = new Map<string, string>();
  private readonly pendingCalls = new Map<string, PendingBridgeCall>();
  private readonly sendEnvelope: (envelope: { artifact_webmcp: CatsArtifactWebMcpMessage }) => void;
  private readonly defaultTimeoutMs: number;
  private readonly now: () => number;

  constructor(options: ArtifactUIBridgeClientOptions) {
    this.sendEnvelope = options.send;
    this.defaultTimeoutMs = options.defaultTimeoutMs && options.defaultTimeoutMs > 0
      ? options.defaultTimeoutMs
      : DEFAULT_ARTIFACT_UI_BRIDGE_TIMEOUT_MS;
    this.now = options.now ?? (() => Date.now());
  }

  handleIncomingMessage(raw: unknown): void {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
      Logger.warning('[CatsCompany] Received invalid artifact_webmcp message; ignored');
      return;
    }
    const msg = raw as Record<string, unknown>;
    const type = String(msg.type ?? '').trim();
    switch (type) {
      case 'tools_sync':
        this.handleToolsSync(msg);
        break;
      case 'detach':
        this.handleDetach(msg);
        break;
      case 'tool_result':
        this.handleToolResult(msg);
        break;
      default:
        Logger.warning(`[CatsCompany] Ignored unexpected artifact_webmcp frame type: ${type || '(empty)'}`);
        break;
    }
  }

  private handleToolsSync(raw: Record<string, unknown>): void {
    const bridgeId = String(raw.bridge_id ?? '').trim();
    const topicId = String(raw.topic_id ?? '').trim();
    const actorUserId = normalizeArtifactBridgeActorUid(raw.actor_user_id);
    if (!bridgeId || !topicId || !actorUserId) {
      Logger.warning('[CatsCompany] Ignored artifact_webmcp tools_sync missing bridge_id/topic_id/actor_user_id');
      return;
    }
    const appId = String(raw.app_id ?? '').trim();
    const title = typeof raw.title === 'string' && raw.title.trim() ? raw.title.trim() : undefined;
    const tools = Array.isArray(raw.tools)
      ? raw.tools.filter((entry): entry is ArtifactWebMcpToolDescriptor => (
        Boolean(entry) && typeof entry === 'object' && !Array.isArray(entry)
        && typeof (entry as Record<string, unknown>).name === 'string'
        && Boolean((entry as Record<string, unknown>).name)
      ))
      : [];

    const hasUIBridgeTool = tools.some(tool => UI_BRIDGE_TOOL_NAMES.has(tool.name));
    if (!hasUIBridgeTool) {
      if (this.byBridgeId.has(bridgeId)) {
        this.removeBridge(bridgeId);
        this.rejectPendingCallsForBridge(
          bridgeId,
          new ArtifactUIBridgeError(
            ARTIFACT_UI_BRIDGE_ERROR_CODES.PAGE_NOT_OPEN,
            `${ARTIFACT_UI_BRIDGE_ERROR_CODES.PAGE_NOT_OPEN}: Sidebar bridge no longer exposes UI Bridge tools`,
          ),
        );
      }
      return;
    }

    const record: ArtifactUIBridgeRecord = {
      bridgeId,
      appId,
      topicId,
      actorUserId,
      tools,
      ...(title ? { title } : {}),
      updatedAt: this.now(),
    };
    this.byBridgeId.set(bridgeId, record);
    this.byScope.set(scopeKey(topicId, actorUserId), bridgeId);
  }

  private handleDetach(raw: Record<string, unknown>): void {
    const bridgeId = String(raw.bridge_id ?? '').trim();
    if (!bridgeId) return;
    const reason = String(raw.reason ?? '').trim();
    this.removeBridge(bridgeId);
    this.rejectPendingCallsForBridge(
      bridgeId,
      new ArtifactUIBridgeError(
        ARTIFACT_UI_BRIDGE_ERROR_CODES.PAGE_NOT_OPEN,
        reason
          ? `${ARTIFACT_UI_BRIDGE_ERROR_CODES.PAGE_NOT_OPEN}: Artifact sidebar page detached (${reason})`
          : `${ARTIFACT_UI_BRIDGE_ERROR_CODES.PAGE_NOT_OPEN}: Artifact sidebar page detached`,
      ),
    );
  }

  private handleToolResult(raw: Record<string, unknown>): void {
    const callId = String(raw.call_id ?? '').trim();
    if (!callId) return;
    const pending = this.pendingCalls.get(callId);
    if (!pending) return;

    const msgBridgeId = String(raw.bridge_id ?? '').trim();
    if (msgBridgeId && msgBridgeId !== pending.bridgeId) {
      return;
    }

    this.deletePendingCall(callId);

    const rawError = raw.error && typeof raw.error === 'object' && !Array.isArray(raw.error)
      ? raw.error as Record<string, unknown>
      : undefined;
    const error = rawError
      ? {
          code: String(rawError.code ?? ARTIFACT_UI_BRIDGE_ERROR_CODES.TOOL_ERROR).trim() || ARTIFACT_UI_BRIDGE_ERROR_CODES.TOOL_ERROR,
          message: String(rawError.message ?? 'Artifact UI Bridge tool call failed').trim() || 'Artifact UI Bridge tool call failed',
        }
      : undefined;

    const isError = Boolean(raw.is_error) || Boolean(error);
    if (isError && error?.code === ARTIFACT_UI_BRIDGE_ERROR_CODES.PAGE_NOT_OPEN) {
      this.removeBridge(pending.bridgeId);
    }

    pending.resolve({
      bridgeId: pending.bridgeId,
      callId,
      appId: typeof raw.app_id === 'string' && raw.app_id.trim() ? raw.app_id.trim() : undefined,
      topicId: typeof raw.topic_id === 'string' && raw.topic_id.trim() ? raw.topic_id.trim() : undefined,
      isError,
      content: raw.content,
      structuredContent: raw.structured_content,
      error,
    });
  }

  getActiveBridgeForScope(topicId: string, actorUserId: string): ArtifactUIBridgeRecord | undefined {
    const normalizedTopic = String(topicId ?? '').trim();
    const normalizedActor = normalizeArtifactBridgeActorUid(actorUserId);
    if (!normalizedTopic || !normalizedActor) return undefined;
    const bridgeId = this.byScope.get(scopeKey(normalizedTopic, normalizedActor));
    if (!bridgeId) return undefined;
    return this.byBridgeId.get(bridgeId);
  }

  getBridgeByIdForScope(bridgeId: string, topicId: string, actorUserId: string): ArtifactUIBridgeRecord | undefined {
    const trimmedBridgeId = String(bridgeId ?? '').trim();
    const normalizedTopic = String(topicId ?? '').trim();
    const normalizedActor = normalizeArtifactBridgeActorUid(actorUserId);
    if (!trimmedBridgeId || !normalizedTopic || !normalizedActor) return undefined;
    const record = this.byBridgeId.get(trimmedBridgeId);
    if (!record) return undefined;
    if (record.topicId !== normalizedTopic || record.actorUserId !== normalizedActor) {
      return undefined;
    }
    return record;
  }

  async callTool(params: {
    bridgeId: string;
    name: string;
    arguments?: Record<string, unknown>;
    timeoutMs?: number;
    abortSignal?: AbortSignal;
  }): Promise<ArtifactUIBridgeCallResult> {
    const bridgeId = String(params.bridgeId ?? '').trim();
    const name = String(params.name ?? '').trim();
    if (!bridgeId || !name) {
      throw new ArtifactUIBridgeError(ARTIFACT_UI_BRIDGE_ERROR_CODES.INVALID_REQUEST, 'bridgeId and tool name are required');
    }
    if (params.abortSignal?.aborted) {
      throw new ArtifactUIBridgeError(ARTIFACT_UI_BRIDGE_ERROR_CODES.ABORTED, 'Artifact UI Bridge tool call was aborted');
    }

    const callId = buildCallId();
    const timeoutMs = params.timeoutMs && params.timeoutMs > 0
      ? params.timeoutMs
      : this.defaultTimeoutMs;

    const resultPromise = new Promise<ArtifactUIBridgeCallResult>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.deletePendingCall(callId);
        reject(new ArtifactUIBridgeError(
          ARTIFACT_UI_BRIDGE_ERROR_CODES.TIMEOUT,
          `Artifact UI Bridge call ${name} (${callId}) timed out after ${timeoutMs}ms`,
        ));
      }, timeoutMs);

      let cleanupAbort: (() => void) | undefined;
      if (params.abortSignal) {
        const onAbort = () => {
          this.deletePendingCall(callId);
          reject(new ArtifactUIBridgeError(ARTIFACT_UI_BRIDGE_ERROR_CODES.ABORTED, 'Artifact UI Bridge tool call was aborted'));
        };
        params.abortSignal.addEventListener('abort', onAbort, { once: true });
        cleanupAbort = () => {
          params.abortSignal?.removeEventListener('abort', onAbort);
        };
      }

      this.pendingCalls.set(callId, {
        bridgeId,
        callId,
        resolve,
        reject,
        timer,
        cleanupAbort,
      });
    });

    try {
      this.sendEnvelope({
        artifact_webmcp: {
          type: 'tool_call',
          bridge_id: bridgeId,
          call_id: callId,
          name,
          arguments: params.arguments ?? {},
        },
      });
    } catch (error) {
      this.deletePendingCall(callId);
      throw error;
    }

    return resultPromise;
  }

  handleDisconnect(reason = 'WebSocket closed before receiving Artifact UI Bridge result'): void {
    this.byBridgeId.clear();
    this.byScope.clear();
    const err = new ArtifactUIBridgeError(ARTIFACT_UI_BRIDGE_ERROR_CODES.TRANSPORT_CLOSED, reason);
    for (const [callId, pending] of Array.from(this.pendingCalls.entries())) {
      this.deletePendingCall(callId);
      pending.reject(err);
    }
  }

  private removeBridge(bridgeId: string): void {
    const existing = this.byBridgeId.get(bridgeId);
    if (!existing) return;
    this.byBridgeId.delete(bridgeId);
    const key = scopeKey(existing.topicId, existing.actorUserId);
    if (this.byScope.get(key) === bridgeId) {
      let replacement: ArtifactUIBridgeRecord | undefined;
      for (const candidate of this.byBridgeId.values()) {
        if (candidate.topicId === existing.topicId && candidate.actorUserId === existing.actorUserId) {
          if (!replacement || candidate.updatedAt >= replacement.updatedAt) {
            replacement = candidate;
          }
        }
      }
      if (replacement) {
        this.byScope.set(key, replacement.bridgeId);
      } else {
        this.byScope.delete(key);
      }
    }
  }

  private rejectPendingCallsForBridge(bridgeId: string, err: Error): void {
    for (const [callId, pending] of Array.from(this.pendingCalls.entries())) {
      if (pending.bridgeId !== bridgeId) continue;
      this.deletePendingCall(callId);
      pending.reject(err);
    }
  }

  private deletePendingCall(callId: string): void {
    const pending = this.pendingCalls.get(callId);
    if (!pending) return;
    clearTimeout(pending.timer);
    pending.cleanupAbort?.();
    this.pendingCalls.delete(callId);
  }
}
