export const AGENTD_VERSION = "0.1.0";

export const DEFAULT_MAX_REPORT_BYTES = 256 * 1024; // 256 KiB
export const DEFAULT_SPOOL_MAX_BYTES = 100 * 1024 * 1024; // 100 MiB
export const DEFAULT_RSS_WARN_BYTES = 100 * 1024 * 1024; // 100 MiB
export const DEFAULT_RSS_WARN_DURATION_MS = 5 * 60 * 1000; // 5 minutes
export const DEFAULT_RSS_TARGET_P95_BYTES = 80 * 1024 * 1024; // 80 MiB
export const MAX_EVENTS_PER_BATCH = 200;
export const MAX_BATCH_BYTES = 1024 * 1024 - 4096; // <= 1 MiB with framing headroom
export const MAX_SYNC_REV_SCOPES_PER_REQUEST = 20;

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
  degraded: boolean;
  degradedReasons: string[];
  cursors: Record<string, string>;
}

export interface PluginOutboxEvent {
  event_id: string;
  agent_id: string;
  turn_id: string | null;
  outcome: string;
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

export interface ReportOrigin {
  source: "agentd_file_capture";
  hubId: string;
  project: string;
  role?: string;
  agentId?: string;
  agentName?: string;
  reportPath: string;
  fileSha256: string;
  fileSize: number;
}

export interface ReportUploadPayload {
  recipientType: "user" | "hub" | "project" | "session";
  recipientId: string;
  kind: "report";
  reportKind: ReportKind;
  projectKey?: string;
  subject: string;
  body: string;
  idempotencyKey: string;
  origin: ReportOrigin;
  structuredPayload: {
    reportPath: string;
    reportKind: ReportKind;
    candidateSha?: string;
    baseSha?: string;
    branch?: string;
    issueKey?: string;
    issueId?: number;
    agentId?: string;
  };
}

export interface InboxMessage {
  id: string;
  teamId?: number | string;
  projectKey?: string | null;
  threadId?: string | null;
  recipientType: "user" | "hub" | "project" | "session";
  recipientId: string;
  kind: "dispatch" | "assignment" | "feedback" | "question" | "report" | "decision_request" | "warning" | "control";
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
  issueSessionTokens: boolean;
  enableFsWatch: boolean;
  enableWs: boolean;
  knownSecrets?: string[];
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
