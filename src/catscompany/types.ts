import type { ExecutionScope, MessageEnvelope, ScopedDeviceGrant, ScopedDeviceSelection, SkillConnectorGrant } from '../types/session-identity';
import type { TargetRoutes } from '../types/tool';
import type { CatsCoDomainFamily } from '../utils/catsco-domains';

/**
 * 服务端随群消息下发的成员条目。
 *
 * 存在的理由：消息里的名字说明不了对方是人还是 AI 助手，而成员数根本不含名字。
 * 有了它，接收方助手才能区分"人在问我"和"同伴在汇报"。
 *
 * 仅发给助手收件人——人的客户端本来就有成员列表。
 */
export interface CatsGroupRosterMember {
  uid: string;
  name?: string;
  /** 是否 AI 助手。显式下发，避免靠名字猜。 */
  is_bot?: boolean;
  /** 是否被禁言。禁言者无法被指名，打算交接的同伴需要知道点名它会无人应答。 */
  muted?: boolean;
}

export type CatsCompanyRuntimeRole = 'desktop' | 'server';

/**
 * CatsCo agent 连接配置
 */
export interface CatsCompanyConfig {
  /** WebSocket 服务器地址，如 "ws://localhost:6061/v0/channels" */
  serverUrl: string;
  /** Bot API Key，如 "cc_8_abc123..." */
  /** Legacy Bot API key. Not used in device-only connector mode. */
  apiKey?: string;
  /** User-scoped device connector credential issued by CatsCompany. */
  connectorToken?: string;
  /** Expiry of connectorToken in Unix milliseconds. */
  connectorTokenExpiresAt?: number;
  /** Stable bot identity used to isolate persisted chat context. */
  botUid?: string;
  /** 当前本地运行体 ID，用于防止同一个 bot 被多个本地 body 混用 */
  bodyId?: string;
  /** 当前安装/设备 ID，默认与 bodyId 相同 */
  installationId?: string;
  /**
   * Owner-provisioned credential for the concrete Runtime body/installation.
   * This is separate from the Bot API key and grants only the right to request
   * a candidate-bound Skill mutation grant.
   */
  runtimeCredential?: string;
  /** Expiry of an automatically provisioned Runtime credential, in Unix milliseconds. */
  runtimeCredentialExpiresAt?: number;
  /**
   * Dedicated credential explicitly issued with the activation ACK scope.
   * The ACK worker must never fall back to runtimeCredential because old
   * Runtime credentials are grant-only and must not be silently upgraded.
   */
  runtimeActivationAckCredential?: string;
  /** Expiry of an automatically provisioned activation ACK credential. */
  runtimeActivationAckCredentialExpiresAt?: number;
  /** 当前本机设备归属的 CatsCo 用户 uid，用于区分本地自用与外部委托 */
  ownerUserId?: string;
  /** 用户可见设备名，用于 Dashboard 展示和服务端设备选择 */
  deviceName?: string;
  /** Runtime placement used to keep desktop-only local workspace APIs off server agents. */
  runtimeRole?: CatsCompanyRuntimeRole;
  /** HTTP 基础地址（用于文件上传），默认从 serverUrl 推导 */
  httpBaseUrl?: string;
  /** 最近一次成功连接的域名族（cc/cn），用于下次启动时优先选择 */
  preferredDomainFamily?: CatsCoDomainFamily;
  /** 完成握手时回调当前服务端地址（运行时用于持久化域名族偏好） */
  onEndpointReady?: (serverUrl: string) => void;
  /** 会话过期时间（毫秒），默认 30 分钟 */
  sessionTTL?: number;
  /** 可选：本地回环唤醒控制面配置（默认关闭，需显式配置端口或环境变量 XIAOBA_LOCAL_CONTROL_PORT） */
  localControl?: {
    enabled?: boolean;
    port?: number;
    token?: string;
    tokenFilePath?: string;
    storeFilePath?: string;
    deferRetryMs?: number;
    maxDispatchAttempts?: number;
    maxDeferrals?: number;
  };
  /** 可选：Watch Branch 自动同步挂载规则配置文件路径（默认读取环境变量 XIAOBA_WATCH_BRANCH_AUTO_START_CONFIG） */
  watchBranchAutoStartConfigPath?: string;
  /** 可选：Watch Branch 运营方预审批只读探针模板配置文件路径（默认读取环境变量 XIAOBA_WATCH_BRANCH_PROBE_CONFIG） */
  watchBranchProbeConfigPath?: string;
}

/**
 * 解析后的 CatsCo 消息
 */
export interface ParsedCatsMessage {
  /** topic（如 p2p_6_7 或 grp_1） */
  topic: string;
  /** 会话类型 */
  chatType: 'p2p' | 'group';
  /** 发送者 uid（如 "usr7"） */
  senderId: string;
  /** 消息序号 */
  seq: number;
  /** 提取后的纯文本 */
  text: string;
  /** 原始 content（可能是 string 或 RichContent） */
  rawContent: unknown;
  /** 服务端确认的结构化 @mention 目标 */
  mentions?: string[];
  /** 群成员数；用于运行时 session 前门控 */
  memberCount?: number;
  /** 群内 AI 助手数量；多 bot 群的真正判据（memberCount 判不出来） */
  botCount?: number;
  /** 群成员名单（含人/bot 标记）；仅 bot 收件人收到 */
  roster?: CatsGroupRosterMember[];
  /** 服务端判定：这条消息是否点名本 bot。缺省表示旧服务端，按原有逻辑判断 */
  activated?: boolean;
  /** 原始 metadata，由 CatsCo 服务端透传/注入 */
  metadata?: Record<string, unknown>;
  /** 标准化后的消息信封 */
  envelope: MessageEnvelope;
  /** 当前 turn 的执行身份 */
  executionScope: ExecutionScope;
  /** 仅当前 turn 有效的 opaque Artifact context ref。 */
  artifactContextRef?: string;
  sidebarArtifact?: { id: string; title: string };
  /** 仅当前 turn 有效的 opaque Artifact task ref。 */
  artifactTaskRef?: string;
  /** Short-lived server-issued connector grants; never copied into model text or durable history. */
  skillConnectorGrants?: SkillConnectorGrant[];
  /** 服务端签发的当前 turn 用户设备授权 */
  deviceGrants?: ScopedDeviceGrant[];
  /** 服务端为当前 turn 选择的用户设备，或要求先选择设备 */
  deviceSelection?: ScopedDeviceSelection;
  targetRoutes?: TargetRoutes;
  /** 文件附件信息（rich content file/image 时存在） */
  file?: CatsFileInfo;
  /** 同一条消息里的全部附件（content_blocks 或 rich content） */
  files?: CatsFileInfo[];
}

/**
 * CatsCo 文件信息
 */
export interface CatsFileInfo {
  /** 文件 URL */
  url: string;
  /** 文件名 */
  fileName: string;
  /** 文件类型 */
  type: 'file' | 'image';
}
