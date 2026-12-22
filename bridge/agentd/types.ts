export const AGENTD_VERSION = "0.1.0";

export const DEFAULT_MAX_REPORT_BYTES = 256 * 1024; // 256 KiB
export const DEFAULT_SPOOL_MAX_BYTES = 100 * 1024 * 1024; // 100 MiB
export const DEFAULT_RSS_WARN_BYTES = 100 * 1024 * 1024; // 100 MiB
export const DEFAULT_RSS_WARN_DURATION_MS = 5 * 60 * 1000; // 5 minutes
export const DEFAULT_RSS_TARGET_P95_BYTES = 80 * 1024 * 1024; // 80 MiB
export const MAX_EVENTS_PER_BATCH = 200;
export const MAX_BATCH_BYTES = 1024 * 1024 - 4096; // <= 1 MiB with framing headroom
export const MAX_SYNC_REV_SCOPES_PER_REQUEST = 20;

export const DEFAULT_MIRROR_OPERATION_TIMEOUT_MS = 120_000; // 120 seconds
export const DEFAULT_MIRROR_MAX_FILE_BYTES = 1_048_576; // 1 MiB
export const MIRROR_MAX_PATH_LENGTH = 255;
export const MIRROR_MAX_PATH_DEPTH = 6;
export const MIRROR_ALLOWED_DIRS = ["tasks", "docs", "memory", "decisions"] as const;
export const MAX_MIRROR_PUSH_CHANGES_PER_REQUEST = 200;
export const MAX_MIRROR_ACK_ITEMS_PER_REQUEST = 500;
export const MAX_MIRROR_RECONCILE_FILES_PER_REQUEST = 500;

export const BACKOFF_STEPS_MS = [1_000, 2_000, 5_000, 15_000, 60_000, 300_000] as const;

export type SpoolEventKind = "registry_event" | "report_upload";

/**
 * 1 = low (WS telemetry)
 * 2 = normal (session journal / outbox events)
 * 3 = high (coordination reports & critical events preserved under quota pressure)
 */
export type SpoolPriority = 1 | 2 | 3;

export type ReportKind = "RESULT" | "CHALLENGE" | "DECISION_REQUEST" | "BLOCKED";

export type DaemonLifecycleState = "stopped" | "starting" | "running" | "stopping";

export type WsConnectionState = "disconnected" | "connecting" | "connected" | "reconnecting" | "closed";

export type DeliveryStepState =
  | "leased"
  | "beginning"
  | "dedup_acked"
  | "executing"
  | "acked"
  | "released_transient"
  | "released_permanent";

export interface OutboundEventRow {
  id: number;
  kind: SpoolEventKind;
  dedupKey: string;
  payloadJson: string;
  payloadSha256: string;
  priority: SpoolPriority;
  attempts: number;
  nextAttemptAt: number;
  createdAt: number;
  ackedAt: number | null;
  deadLetteredAt: number | null;
  deadLetterReason: string | null;
  lastError: string | null;
}

export interface SpoolEnqueueInput {
  kind: SpoolEventKind;
  dedupKey: string;
  payload: Record<string, unknown>;
  priority?: SpoolPriority;
  nowMs?: number;
}

export interface SpoolStats {
  spoolBytes: number;
  spoolCount: number;
  spoolOldestAt: string | null;
  spoolDeadLetterCount: number;
  spoolDeadLetterBytes: number;
  degraded: boolean;
  degradedReasons: string[];
  cursors: Record<string, string>;
}

export interface PluginOutboxEvent {
  event_id: string;
  agent_id: string;
  turn_id: string | null;
  outcome: string;
  status?: string;
  error: string | null;
  project: string;
  role: string;
  name: string;
  task_id: string;
  origin: string;
  report_path: string;
  cwd: string | null;
  ts: number | string;
}

export interface RegistryEventPayload {
  ts: string;
  event: "created" | "registered" | "status";
  agentId: string;
  hubId?: string;
  host?: string;
  project?: string;
  by?: string;
  parentId?: string;
  name?: string;
  role?: string;
  provider?: string;
  model?: string;
  thinking?: string;
  task?: string;
  report?: string;
  cwd?: string;
  status?: string;
  workspaceId?: string;
  issueKey?: string;
  activity?: string;
  reportKind?: ReportKind;
  [key: string]: unknown;
}

export type InboxRecipientType = "user" | "hub" | "project" | "session";

export type InboxMessageKind =
  | "dispatch"
  | "assignment"
  | "feedback"
  | "question"
  | "report"
  | "decision_request"
  | "warning"
  | "control";

export interface SlpInboxStructuredPayload {
  acceptanceCriteria?: string[];
  candidateSha?: string;
  reportPath?: string;
  issueId?: number;
  issueKey?: string;
  conflictId?: string;
  decisionId?: string;
  taskRef?: string;
  metadata?: Record<string, unknown>;
}

export interface SlpInboxOriginInput {
  source?: string;
  machine?: string;
  hubId?: string;
  agentId?: string;
  taskRef?: string;
  reportPath?: string;
}

export interface SendSlpInboxMessageBody {
  projectKey?: string;
  threadId?: string;
  recipientType: InboxRecipientType;
  recipientId: string;
  kind: InboxMessageKind;
  reportKind?: ReportKind;
  subject: string;
  body: string;
  structuredPayload?: SlpInboxStructuredPayload;
  priority?: "low" | "normal" | "high" | "urgent";
  ttlPolicy?: "1h" | "24h" | "7d" | "none";
  maxAttempts?: number;
  idempotencyKey: string;
  origin?: SlpInboxOriginInput;
}

export interface ReportOrigin extends SlpInboxOriginInput {
  source: "agentd_file_capture";
}

export type ReportStructuredPayload = SlpInboxStructuredPayload;

export interface ReportUploadPayload extends SendSlpInboxMessageBody {
  kind: "report";
  reportKind: ReportKind;
  structuredPayload: ReportStructuredPayload;
  origin: ReportOrigin;
}

export interface InboxMessage {
  id: string;
  teamId?: number | string;
  projectKey?: string | null;
  threadId?: string | null;
  recipientType: InboxRecipientType;
  recipientId: string;
  kind: InboxMessageKind;
  reportKind?: ReportKind | null;
  subject?: string | null;
  body: string;
  structuredPayload?: Record<string, unknown> | null;
  leaseToken: string;
  leaseExpiresAt?: string | null;
  attemptCount?: number;
  maxAttempts?: number;
  createdAt?: string;
  origin?: Record<string, unknown> | null;
}

export interface HealthSnapshot {
  status: "healthy" | "degraded";
  version: string;
  pid: number;
  startedAt: string;
  updatedAt: string;
  rssBytes: number;
  rssWarning: boolean;
  rssWarnSince: string | null;
  spoolBytes: number;
  spoolCount: number;
  spoolOldestAt: string | null;
  spoolDeadLetterCount: number;
  spoolDeadLetterBytes: number;
  degraded: boolean;
  degradedReasons: string[];
  wsState: WsConnectionState;
  cursors: Record<string, string>;
  mirrorLagMs: number;
  lastSyncAt: string | null;
  lastError: string | null;
}

export interface HeartbeatPayload {
  version: string;
  rssBytes: number;
  rssWarning: boolean;
  spoolBytes: number;
  spoolCount: number;
  spoolOldestAt: string | null;
  degraded: boolean;
  cursors: Record<string, string>;
  mirrorLagMs: number;
}

export interface HubIdentity {
  hubId: string;
  name?: string;
  host?: string;
  os?: string;
  path?: string;
  toolkitRemote?: string;
  toolkitCommit?: string;
  installedByAgent?: string;
  installedByProvider?: string;
  updatedByAgent?: string;
  installedAt?: string;
  updatedAt?: string;
  projects?: string[];
  paseoServerId?: string;
  paseoAppBaseUrl?: string;
}

export type MirrorEntityType = "issue" | "document" | "memory" | "decision";

export type MirrorServerSyncState = "active" | "conflicted" | "tombstoned";

export type MirrorLocalState =
  | "in_sync"
  | "local_dirty"
  | "remote_dirty"
  | "pulling"
  | "pushing"
  | "error";

export type MirrorOperationKind = "pull" | "push" | "reconcile";

export type MirrorResolution = "keep_server" | "keep_local" | "manual";

export interface MirrorBindingConfig {
  bindingId: number;
  projectKey: string;
  repoPath: string;
  knownsRoot: string;
  branch?: string;
}

export interface MirrorBindingRecord {
  bindingId: number;
  projectKey: string;
  repoPath: string;
  knownsRoot: string;
  branch: string;
  lastPulledRev: number;
  currentRev: number;
  lastPullAt: number | null;
  lastPushAt: number | null;
  lastReconcileAt: number | null;
  lastError: string | null;
  updatedAt: number;
}

export interface MirrorObjectRecord {
  bindingId: number;
  knownsPath: string;
  objectId: string | null;
  entityType: MirrorEntityType;
  entityId: string | null;
  knownsId: string | null;
  localState: MirrorLocalState;
  serverSyncState: MirrorServerSyncState;
  dbRev: number;
  baseDbRev: number;
  fileHash: string;
  frontmatterHash: string;
  baseFileHash: string;
  lastOperation: MirrorOperationKind | null;
  operationStartedAt: number | null;
  lastError: string | null;
  updatedAt: number;
}

export interface MirrorBindingDto {
  id: number;
  projectId?: number;
  projectKey?: string;
  teamId?: number;
  hubId?: string | null;
  ownerKeyId?: string | null;
  repoPath: string;
  knownsRoot: string;
  branch?: string;
  enabled?: boolean;
  autoPushEnabled?: boolean;
  lastPulledRev?: number;
  currentRev?: number;
  lastReconciledAt?: string | null;
  openConflictCount?: number;
  objectCount?: number;
  status?: string;
  createdAt?: string;
  updatedAt?: string;
}

export interface MirrorPullItemDto {
  objectId: string | null;
  entityType: MirrorEntityType;
  entityId: string;
  knownsId: string;
  knownsPath: string;
  action: "upsert" | "delete";
  syncState: MirrorServerSyncState;
  dbRev: number;
  fileHash: string;
  frontmatterHash: string;
  content: string | null;
  deletedAt: string | null;
}

export interface MirrorPullResponseDto {
  bindingId: number;
  sinceRev: number;
  headRev: number;
  lastPulledRev: number;
  items: MirrorPullItemDto[];
}

export interface MirrorPullAckItemDto {
  entityType: MirrorEntityType;
  entityId: string;
  knownsId: string;
  knownsPath: string;
  dbRev: number;
  fileHash: string;
  frontmatterHash: string;
  action: "upsert" | "delete";
}

export interface MirrorPullAckResponseDto {
  bindingId: number;
  lastPulledRev: number;
  currentRev: number;
  ackedCount: number;
}

export interface MirrorPushChangeDto {
  entityType: MirrorEntityType;
  entityId?: string;
  knownsId?: string;
  knownsPath: string;
  baseDbRev: number;
  baseFileHash?: string;
  fileHash: string;
  frontmatterHash: string;
  content: string;
  deleted?: boolean;
}

export interface MirrorPushItemResultDto {
  knownsPath: string;
  canonicalPath?: string;
  entityType: MirrorEntityType;
  entityId?: string;
  status: "accepted" | "unchanged" | "conflict" | "stale" | "rejected";
  dbRev?: number;
  fileHash?: string;
  frontmatterHash?: string;
  canonicalContent?: string;
  conflictId?: string;
  conflictKind?: string;
  dbSnapshot?: string | null;
  reason?: string;
}

export interface MirrorPushResponseDto {
  bindingId: number;
  currentRev: number;
  acceptedCount: number;
  conflictCount: number;
  staleCount: number;
  results: MirrorPushItemResultDto[];
}

export interface MirrorReconcileLocalFileDto {
  knownsPath: string;
  fileHash: string;
  frontmatterHash?: string;
  content?: string;
  baseDbRev?: number;
}

export interface MirrorReconcileResponseDto {
  bindingId: number;
  currentRev: number;
  created: number;
  updated: number;
  tombstoned: number;
  conflictsOpened: number;
  reconciledAt: string;
}

export interface MirrorConflictDto {
  id: string;
  bindingId: number;
  objectId?: string | null;
  knownsPath: string;
  entityType?: MirrorEntityType;
  entityId?: string;
  conflictKind: string;
  status: string;
  baseSnapshot?: string | null;
  dbSnapshot?: string | null;
  fileSnapshot?: string | null;
  fileHash?: string;
  dbHash?: string;
  createdAt?: string;
  resolvedAt?: string | null;
}

export interface MirrorResolveResponseDto {
  conflict: MirrorConflictDto;
  object: Record<string, unknown>;
  currentRev: number;
  resurrected: boolean;
}

export interface MirrorBindingStatusDto {
  binding: MirrorBindingDto;
  currentRev: number;
  lastPulledRev: number;
  lagRev: number;
  counts: Record<string, number>;
  objects: Array<Record<string, unknown>>;
  recentEvents: Array<Record<string, unknown>>;
}

export interface AgentdConfig {
  slpHome: string;
  apiUrl: string;
  teamId: string;
  hubId: string;
  apiKey: string;
  keyEnv: string;
  sendPaths: boolean;
  paseoWsUrl: string;
  paseoBin: string;
  slpScript: string;
  reportPattern: string;
  syncScopes: string[];
  pollIntervalMs: number;
  sweepIntervalMs: number;
  heartbeatIntervalMs: number;
  spoolMaxBytes: number;
  rssWarnBytes: number;
  rssWarnDurationMs: number;
  maxReportBytes: number;
  // Legacy cloud.json flag; ignored because pre-launch issuance is unsupported.
  issueSessionTokens: boolean;
  enableFsWatch: boolean;
  enableWs: boolean;
  knownSecrets?: string[];
  mirrorBindings?: MirrorBindingConfig[];
  mirrorOperationTimeoutMs?: number;
}

export interface SessionIndexEntry {
  agentId: string;
  project: string;
  role?: string;
  name?: string;
  task?: string;
  report?: string;
  issueKey?: string;
  issueId?: number;
  parentId?: string;
  status?: string;
}
