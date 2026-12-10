import { redactSecrets } from "./redact.ts";
import {
  MAX_BATCH_BYTES,
  MAX_EVENTS_PER_BATCH,
  MAX_MIRROR_ACK_ITEMS_PER_REQUEST,
  MAX_MIRROR_PUSH_CHANGES_PER_REQUEST,
  MAX_MIRROR_RECONCILE_FILES_PER_REQUEST,
  MAX_SYNC_REV_SCOPES_PER_REQUEST,
  type HeartbeatPayload,
  type HubIdentity,
  type InboxMessage,
  type MirrorBindingDto,
  type MirrorBindingStatusDto,
  type MirrorConflictDto,
  type MirrorPullAckItemDto,
  type MirrorPullAckResponseDto,
  type MirrorPullResponseDto,
  type MirrorPushChangeDto,
  type MirrorPushResponseDto,
  type MirrorReconcileLocalFileDto,
  type MirrorReconcileResponseDto,
  type MirrorResolution,
  type MirrorResolveResponseDto,
  type RegistryEventPayload,
  type ReportUploadPayload,
} from "./types.ts";

export type FetchFn = (input: string | URL | Request, init?: RequestInit) => Promise<Response>;

export interface CloudClientOptions {
  apiUrl: string;
  teamId: string;
  hubId: string;
  apiKey: string;
  knownSecrets?: readonly string[];
  timeoutMs?: number;
  fetchFn?: FetchFn;
}

export interface ApiResult<T = unknown> {
  ok: boolean;
  status: number;
  data?: T;
  error?: string;
}

export interface EventsBatchAck {
  accepted: number;
  duplicates: number;
  rejected: Array<{ index: number; reason?: string }>;
}

export interface SessionTokenIssueRequest {
  agentId: string;
  ttlSeconds?: number;
}

export interface SessionTokenIssueResponse {
  token: string;
  tokenId?: string;
  expiresAt?: string;
}

export function chunkEvents(
  events: readonly RegistryEventPayload[],
  maxEvents = MAX_EVENTS_PER_BATCH,
  maxBytes = MAX_BATCH_BYTES,
): RegistryEventPayload[][] {
  const chunks: RegistryEventPayload[][] = [];
  let current: RegistryEventPayload[] = [];
  let currentBytes = 16; // {"events":[]}

  for (const ev of events) {
    const serialized = JSON.stringify(ev);
    const size = Buffer.byteLength(serialized, "utf8") + 1;
    if (current.length > 0 && (current.length >= maxEvents || currentBytes + size > maxBytes)) {
      chunks.push(current);
      current = [];
      currentBytes = 16;
    }
    current.push(ev);
    currentBytes += size;
  }

  if (current.length > 0) chunks.push(current);
  return chunks;
}

export function chunkArray<T>(items: readonly T[], maxPerChunk: number): T[][] {
  const size = Math.max(1, Math.floor(maxPerChunk));
  const chunks: T[][] = [];
  for (let i = 0; i < items.length; i += size) {
    chunks.push(items.slice(i, i + size));
  }
  return chunks;
}

export function chunkScopes(
  scopes: readonly string[],
  maxPerRequest = MAX_SYNC_REV_SCOPES_PER_REQUEST,
): string[][] {
  const cleaned = [...new Set(scopes.map((s) => s.trim()).filter(Boolean))];
  const chunks: string[][] = [];
  for (let i = 0; i < cleaned.length; i += maxPerRequest) {
    chunks.push(cleaned.slice(i, i + maxPerRequest));
  }
  return chunks;
}

function isNonNegativeInteger(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value >= 0;
}

function isValidEventsAck(data: unknown, chunkLength: number): data is EventsBatchAck {
  if (!data || typeof data !== "object" || Array.isArray(data)) return false;
  const ack = data as EventsBatchAck;
  if (!isNonNegativeInteger(ack.accepted) || !isNonNegativeInteger(ack.duplicates)) return false;
  if (!Array.isArray(ack.rejected)) return false;

  const indexes = new Set<number>();
  for (const rejection of ack.rejected) {
    if (!rejection || typeof rejection !== "object" || Array.isArray(rejection)) return false;
    if (!isNonNegativeInteger(rejection.index) || rejection.index >= chunkLength) return false;
    if (indexes.has(rejection.index)) return false;
    if (rejection.reason !== undefined && typeof rejection.reason !== "string") return false;
    indexes.add(rejection.index);
  }

  return ack.accepted + ack.duplicates + ack.rejected.length === chunkLength;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function stringValue(value: unknown): string | undefined {
  return typeof value === "string" && value ? value : undefined;
}

function integerValue(value: unknown): number | undefined {
  return typeof value === "number" && Number.isInteger(value) ? value : undefined;
}

function copyMetadataValue(
  metadata: Record<string, unknown>,
  key: string,
  value: unknown,
): void {
  if (value !== undefined && metadata[key] === undefined) metadata[key] = value;
}

/**
 * Convert persisted report rows in legacy or current shape to the production inbox schema.
 * The row and idempotency key stay untouched; only the request representation changes.
 */
export function sanitizeReportUploadPayload(input: unknown): ReportUploadPayload {
  const source = isRecord(input) ? input : {};
  const legacyOrigin = isRecord(source.origin) ? source.origin : {};
  const legacyStructured = isRecord(source.structuredPayload) ? source.structuredPayload : {};
  const metadata: Record<string, unknown> = isRecord(legacyStructured.metadata)
    ? { ...legacyStructured.metadata }
    : {};

  copyMetadataValue(metadata, "project", stringValue(legacyOrigin.project));
  copyMetadataValue(metadata, "role", stringValue(legacyOrigin.role));
  copyMetadataValue(metadata, "agentName", stringValue(legacyOrigin.agentName));
  copyMetadataValue(metadata, "fileSha256", stringValue(legacyOrigin.fileSha256));
  copyMetadataValue(metadata, "fileSize", integerValue(legacyOrigin.fileSize));
  copyMetadataValue(metadata, "baseSha", stringValue(legacyStructured.baseSha));
  copyMetadataValue(metadata, "branch", stringValue(legacyStructured.branch));

  const originAgentId = stringValue(legacyOrigin.agentId) ?? stringValue(legacyStructured.agentId);
  if (
    stringValue(legacyStructured.agentId) &&
    stringValue(legacyStructured.agentId) !== originAgentId
  ) {
    copyMetadataValue(metadata, "structuredAgentId", stringValue(legacyStructured.agentId));
  }

  const structuredPayload: ReportUploadPayload["structuredPayload"] = {
    ...(Array.isArray(legacyStructured.acceptanceCriteria)
      ? { acceptanceCriteria: legacyStructured.acceptanceCriteria.filter((v) => typeof v === "string") }
      : {}),
    ...(stringValue(legacyStructured.candidateSha) ? { candidateSha: stringValue(legacyStructured.candidateSha) } : {}),
    ...(stringValue(legacyStructured.reportPath) ? { reportPath: stringValue(legacyStructured.reportPath) } : {}),
    ...(integerValue(legacyStructured.issueId) ? { issueId: integerValue(legacyStructured.issueId) } : {}),
    ...(stringValue(legacyStructured.issueKey) ? { issueKey: stringValue(legacyStructured.issueKey) } : {}),
    ...(stringValue(legacyStructured.conflictId) ? { conflictId: stringValue(legacyStructured.conflictId) } : {}),
    ...(stringValue(legacyStructured.decisionId) ? { decisionId: stringValue(legacyStructured.decisionId) } : {}),
    ...(stringValue(legacyStructured.taskRef) ? { taskRef: stringValue(legacyStructured.taskRef) } : {}),
    ...(Object.keys(metadata).length > 0 ? { metadata } : {}),
  };

  const reportPath = stringValue(legacyOrigin.reportPath) ?? stringValue(legacyStructured.reportPath);
  const taskRef = stringValue(legacyOrigin.taskRef) ?? stringValue(legacyStructured.taskRef);
  const reportKind = stringValue(source.reportKind) ?? stringValue(legacyStructured.reportKind);

  return {
    ...(stringValue(source.projectKey) ? { projectKey: stringValue(source.projectKey) } : {}),
    ...(stringValue(source.threadId) ? { threadId: stringValue(source.threadId) } : {}),
    recipientType: source.recipientType as ReportUploadPayload["recipientType"],
    recipientId: String(source.recipientId ?? ""),
    kind: "report",
    ...(reportKind ? { reportKind: reportKind as ReportUploadPayload["reportKind"] } : {}),
    subject: String(source.subject ?? ""),
    body: String(source.body ?? ""),
    structuredPayload,
    ...(stringValue(source.priority) ? { priority: source.priority as ReportUploadPayload["priority"] } : {}),
    ...(stringValue(source.ttlPolicy) ? { ttlPolicy: source.ttlPolicy as ReportUploadPayload["ttlPolicy"] } : {}),
    ...(integerValue(source.maxAttempts) ? { maxAttempts: integerValue(source.maxAttempts) } : {}),
    idempotencyKey: String(source.idempotencyKey ?? ""),
    origin: {
      source: "agentd_file_capture",
      ...(stringValue(legacyOrigin.machine) ? { machine: stringValue(legacyOrigin.machine) } : {}),
      ...(stringValue(legacyOrigin.hubId) ? { hubId: stringValue(legacyOrigin.hubId) } : {}),
      ...(originAgentId ? { agentId: originAgentId } : {}),
      ...(taskRef ? { taskRef } : {}),
      ...(reportPath ? { reportPath } : {}),
    },
  } as ReportUploadPayload;
}

export class CloudClient {
  private readonly baseUrl: string;
  private readonly teamId: string;
  private readonly hubId: string;
  private readonly leaseOwner: string;
  private readonly apiKey: string;
  private readonly secrets: readonly string[];
  private readonly timeoutMs: number;
  private readonly fetchFn: FetchFn;

  constructor(options: CloudClientOptions) {
    this.baseUrl = options.apiUrl.replace(/\/+$/, "");
    this.teamId = String(options.teamId);
    this.hubId = String(options.hubId);
    this.leaseOwner = `agentd:${this.hubId}`;
    this.apiKey = options.apiKey;
    this.secrets = [...new Set([options.apiKey, ...(options.knownSecrets ?? [])].filter(Boolean))];
    this.timeoutMs = options.timeoutMs ?? 30_000;
    this.fetchFn = options.fetchFn ?? globalThis.fetch.bind(globalThis);
  }

  private redact(text: string): string {
    return redactSecrets(text, this.secrets);
  }

  private hubBasePath(): string {
    return `/teams/${encodeURIComponent(this.teamId)}/slp/hubs/${encodeURIComponent(this.hubId)}`;
  }

  private inboxBasePath(): string {
    return `/teams/${encodeURIComponent(this.teamId)}/slp/inbox`;
  }

  private async request<T>(
    method: "GET" | "POST" | "PUT" | "PATCH",
    route: string,
    body?: unknown,
  ): Promise<ApiResult<T>> {
    const url = `${this.baseUrl}${route}`;
    const headers: Record<string, string> = {
      "x-api-key": this.apiKey,
    };
    let serializedBody: string | undefined;
    if (body !== undefined) {
      headers["content-type"] = "application/json; charset=utf-8";
      serializedBody = JSON.stringify(body);
    }

    let resp: Response;
    try {
      resp = await this.fetchFn(url, {
        method,
        headers,
        body: serializedBody,
        signal: AbortSignal.timeout(this.timeoutMs),
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      return { ok: false, status: 0, error: this.redact(msg).slice(0, 300) };
    }

    let rawText = "";
    try {
      rawText = await resp.text();
    } catch {
      rawText = "";
    }

    let data: unknown = undefined;
    if (rawText) {
      try {
        data = JSON.parse(rawText);
      } catch {
        data = undefined;
      }
    }

    if (!resp.ok) {
      return {
        ok: false,
        status: resp.status,
        data: data as T | undefined,
        error: this.redact(rawText || resp.statusText).slice(0, 300),
      };
    }

    return { ok: true, status: resp.status, data: data as T };
  }

  async upsertHub(hub: HubIdentity, sendPaths: boolean): Promise<ApiResult> {
    const body: Record<string, unknown> = {};
    const fields: Array<keyof HubIdentity> = [
      "hubId",
      "name",
      "host",
      "os",
      "path",
      "toolkitRemote",
      "toolkitCommit",
      "installedByAgent",
      "installedByProvider",
      "updatedByAgent",
      "installedAt",
      "updatedAt",
      "projects",
      "paseoServerId",
      "paseoAppBaseUrl",
    ];
    for (const k of fields) {
      const v = hub[k];
      if (v === undefined || v === "") continue;
      if (k === "path" && !sendPaths) continue;
      body[k] = v;
    }
    return this.request("PUT", this.hubBasePath(), body);
  }

  /**
   * Upload a batch of registry events, automatically splitting into chunks <= 200 events and <= 1 MiB.
   * Requires HTTP 200 and a valid JSON object containing numeric `accepted`.
   */
  async uploadEvents(events: readonly RegistryEventPayload[]): Promise<{
    ok: boolean;
    accepted: number;
    duplicates: number;
    rejected: Array<{ index: number; reason?: string }>;
    uploadedCount: number;
    failedCount: number;
    status: number;
    error?: string;
  }> {
    if (events.length === 0) {
      return {
        ok: true,
        accepted: 0,
        duplicates: 0,
        rejected: [],
        uploadedCount: 0,
        failedCount: 0,
        status: 200,
      };
    }

    const chunks = chunkEvents(events);
    let accepted = 0;
    let duplicates = 0;
    const rejected: Array<{ index: number; reason?: string }> = [];
    let uploadedCount = 0;

    for (const chunk of chunks) {
      const res = await this.request<EventsBatchAck>("POST", `${this.hubBasePath()}/events`, {
        events: chunk,
      });
      if (res.status !== 200 || !isValidEventsAck(res.data, chunk.length)) {
        return {
          ok: false,
          accepted,
          duplicates,
          rejected,
          uploadedCount,
          failedCount: chunk.length,
          status: res.status,
          error: res.error || `HTTP ${res.status} invalid events acknowledgment`,
        };
      }
      accepted += res.data.accepted;
      duplicates += res.data.duplicates;
      for (const r of res.data.rejected) {
        rejected.push({ index: uploadedCount + r.index, reason: r.reason });
      }
      uploadedCount += chunk.length;
    }

    return { ok: true, accepted, duplicates, rejected, uploadedCount, failedCount: 0, status: 200 };
  }

  /**
   * Poll `/sync/rev`, automatically splitting scopes into batches of at most 20 scopes per request.
   */
  async pollSyncRev(scopes: readonly string[]): Promise<{
    ok: boolean;
    revs: Record<string, string>;
    requestCount: number;
    status: number;
    error?: string;
  }> {
    const batches = chunkScopes(scopes, MAX_SYNC_REV_SCOPES_PER_REQUEST);
    if (batches.length === 0) {
      return { ok: true, revs: {}, requestCount: 0, status: 200 };
    }

    const merged: Record<string, string> = {};
    let requestCount = 0;

    for (const batch of batches) {
      const qs = encodeURIComponent(batch.join(","));
      const res = await this.request<{ revs?: Record<string, string> }>(
        "GET",
        `/sync/rev?scopes=${qs}`,
      );
      requestCount += 1;
      if (!res.ok || !res.data || typeof res.data.revs !== "object" || res.data.revs === null) {
        return {
          ok: false,
          revs: merged,
          requestCount,
          status: res.status,
          error: res.error || `HTTP ${res.status} invalid /sync/rev response`,
        };
      }
      for (const [k, v] of Object.entries(res.data.revs)) {
        merged[k] = String(v);
      }
    }

    return { ok: true, revs: merged, requestCount, status: 200 };
  }

  async leaseInboxMessages(params: {
    limit?: number;
    leaseTtlSeconds?: number;
  } = {}): Promise<ApiResult<{ messages: InboxMessage[] }>> {
    const res = await this.request<{ messages?: InboxMessage[]; items?: InboxMessage[] }>(
      "POST",
      `${this.inboxBasePath()}/delivery/lease`,
      {
        hubId: this.hubId,
        leaseOwner: this.leaseOwner,
        limit: params.limit ?? 20,
        leaseTtlSeconds: params.leaseTtlSeconds ?? 120,
      },
    );
    if (!res.ok) return { ok: false, status: res.status, error: res.error };
    const messages = Array.isArray(res.data?.messages)
      ? res.data!.messages
      : Array.isArray(res.data?.items)
        ? res.data!.items
        : [];
    return { ok: true, status: res.status, data: { messages } };
  }

  async beginDelivery(params: { messageId: string; leaseToken: string }): Promise<ApiResult> {
    return this.request("POST", `${this.inboxBasePath()}/delivery/begin`, {
      hubId: this.hubId,
      messageId: params.messageId,
      leaseOwner: this.leaseOwner,
      leaseToken: params.leaseToken,
    });
  }

  async ackDelivery(params: { messageId: string; leaseToken: string }): Promise<ApiResult> {
    return this.request("POST", `${this.inboxBasePath()}/delivery/ack`, {
      hubId: this.hubId,
      messageId: params.messageId,
      leaseOwner: this.leaseOwner,
      leaseToken: params.leaseToken,
    });
  }

  async releaseDelivery(params: {
    messageId: string;
    leaseToken: string;
    permanent: boolean;
    errorMessage: string;
    errorCode?: string;
    failureReason?: string;
    retryAfterSeconds?: number;
  }): Promise<ApiResult> {
    return this.request("POST", `${this.inboxBasePath()}/delivery/release`, {
      hubId: this.hubId,
      messageId: params.messageId,
      leaseOwner: this.leaseOwner,
      leaseToken: params.leaseToken,
      permanent: params.permanent,
      ...(params.errorCode ? { errorCode: this.redact(params.errorCode).slice(0, 100) } : {}),
      errorMessage: this.redact(params.errorMessage).slice(0, 1000),
      ...(params.failureReason ? { failureReason: this.redact(params.failureReason).slice(0, 200) } : {}),
      ...(params.retryAfterSeconds !== undefined ? { retryAfterSeconds: params.retryAfterSeconds } : {}),
    });
  }

  async uploadReportMessage(payload: ReportUploadPayload): Promise<ApiResult> {
    return this.request("POST", `${this.inboxBasePath()}/messages`, sanitizeReportUploadPayload(payload));
  }

  async issueSessionToken(
    req: SessionTokenIssueRequest,
  ): Promise<ApiResult<SessionTokenIssueResponse>> {
    return this.request<SessionTokenIssueResponse>(
      "POST",
      `${this.hubBasePath()}/session-tokens`,
      req,
    );
  }

  async revokeSessionToken(params: { agentId?: string; tokenId?: string }): Promise<ApiResult> {
    return this.request("POST", `${this.hubBasePath()}/session-tokens/revoke`, params);
  }

  async sendHeartbeat(payload: HeartbeatPayload): Promise<ApiResult> {
    return this.request("POST", `${this.hubBasePath()}/agentd/heartbeat`, payload);
  }

  async listMirrorBindings(projectKey: string): Promise<ApiResult<{ items: MirrorBindingDto[] }>> {
    return this.request<{ items: MirrorBindingDto[] }>(
      "GET",
      `/projects/${encodeURIComponent(projectKey)}/pro/mirror/bindings`,
    );
  }

  async createMirrorBinding(
    projectKey: string,
    body: {
      hubId?: string;
      repoPath: string;
      knownsRoot: string;
      branch?: string;
      autoPushEnabled?: boolean;
    },
  ): Promise<ApiResult<MirrorBindingDto>> {
    return this.request<MirrorBindingDto>(
      "POST",
      `/projects/${encodeURIComponent(projectKey)}/pro/mirror/bindings`,
      { hubId: this.hubId, ...body },
    );
  }

  async getMirrorBindingStatus(bindingId: number): Promise<ApiResult<MirrorBindingStatusDto>> {
    return this.request<MirrorBindingStatusDto>(
      "GET",
      `/pro/mirror/bindings/${encodeURIComponent(String(bindingId))}/status`,
    );
  }

  async pullMirrorChanges(
    bindingId: number,
    body: { sinceRev?: number; includeContent?: boolean } = {},
  ): Promise<ApiResult<MirrorPullResponseDto>> {
    return this.request<MirrorPullResponseDto>(
      "POST",
      `/pro/mirror/bindings/${encodeURIComponent(String(bindingId))}/pull`,
      body,
    );
  }

  /**
   * Acknowledge a pull batch, automatically chunking `ackedItems` into batches of at most 500 items.
   */
  async ackMirrorPull(
    bindingId: number,
    body: { lastPulledRev: number; ackedItems?: MirrorPullAckItemDto[] },
  ): Promise<ApiResult<MirrorPullAckResponseDto>> {
    const route = `/pro/mirror/bindings/${encodeURIComponent(String(bindingId))}/pull/ack`;
    const items = body.ackedItems;
    if (!items || items.length <= MAX_MIRROR_ACK_ITEMS_PER_REQUEST) {
      return this.request<MirrorPullAckResponseDto>("POST", route, body);
    }

    const chunks = chunkArray(items, MAX_MIRROR_ACK_ITEMS_PER_REQUEST);
    let totalAcked = 0;
    let lastPulledRev = 0;
    let currentRev = 0;

    for (let i = 0; i < chunks.length; i++) {
      const chunk = chunks[i];
      const isLast = i === chunks.length - 1;
      const chunkRev = isLast ? body.lastPulledRev : 0;
      const res = await this.request<MirrorPullAckResponseDto>("POST", route, {
        lastPulledRev: chunkRev,
        ackedItems: chunk,
      });
      if (!res.ok || !res.data) {
        return res;
      }
      totalAcked += Number(res.data.ackedCount ?? chunk.length);
      lastPulledRev = Math.max(lastPulledRev, Number(res.data.lastPulledRev ?? chunkRev));
      currentRev = Math.max(currentRev, Number(res.data.currentRev ?? chunkRev));
    }

    return {
      ok: true,
      status: 200,
      data: {
        bindingId,
        lastPulledRev: Math.max(lastPulledRev, body.lastPulledRev),
        currentRev,
        ackedCount: totalAcked,
      },
    };
  }

  /**
   * Push local file changes to the server, automatically chunking into batches of at most 200 changes.
   * Both HTTP 200 and HTTP 409 carrying a structured `results` payload are valid protocol responses.
   */
  async pushMirrorChanges(
    bindingId: number,
    body: { changes: MirrorPushChangeDto[] },
  ): Promise<ApiResult<MirrorPushResponseDto>> {
    const route = `/pro/mirror/bindings/${encodeURIComponent(String(bindingId))}/push`;
    const changes = body.changes ?? [];
    if (changes.length <= MAX_MIRROR_PUSH_CHANGES_PER_REQUEST) {
      const res = await this.request<MirrorPushResponseDto>("POST", route, { changes });
      if (res.status === 409 && res.data && Array.isArray(res.data.results)) {
        return { ok: true, status: 409, data: res.data };
      }
      return res;
    }

    const chunks = chunkArray(changes, MAX_MIRROR_PUSH_CHANGES_PER_REQUEST);
    const mergedResults: MirrorPushResponseDto["results"] = [];
    let currentRev = 0;
    let acceptedCount = 0;
    let conflictCount = 0;
    let staleCount = 0;
    let sawConflictStatus = false;

    for (const chunk of chunks) {
      const raw = await this.request<MirrorPushResponseDto>("POST", route, { changes: chunk });
      const isStructuredConflict =
        raw.status === 409 && Boolean(raw.data) && Array.isArray(raw.data?.results);
      if ((!raw.ok && !isStructuredConflict) || !raw.data || !Array.isArray(raw.data.results)) {
        return {
          ok: false,
          status: raw.status,
          data:
            mergedResults.length > 0
              ? {
                  bindingId,
                  currentRev,
                  acceptedCount,
                  conflictCount,
                  staleCount,
                  results: mergedResults,
                }
              : undefined,
          error: raw.error || `push HTTP ${raw.status}`,
        };
      }
      if (raw.status === 409) sawConflictStatus = true;
      currentRev = Math.max(currentRev, Number(raw.data.currentRev ?? 0));
      acceptedCount += Number(raw.data.acceptedCount ?? 0);
      conflictCount += Number(raw.data.conflictCount ?? 0);
      staleCount += Number(raw.data.staleCount ?? 0);
      mergedResults.push(...raw.data.results);
    }

    return {
      ok: true,
      status: sawConflictStatus ? 409 : 200,
      data: {
        bindingId,
        currentRev,
        acceptedCount,
        conflictCount,
        staleCount,
        results: mergedResults,
      },
    };
  }

  /**
   * Reconcile a binding, automatically chunking `localFiles` into batches of at most 500 files.
   * When > 500 files, sends all chunks with `partial: true`, followed by one `{ localFiles: [], finalize: true }` request.
   */
  async reconcileMirrorBinding(
    bindingId: number,
    body: {
      localFiles?: MirrorReconcileLocalFileDto[];
      partial?: boolean;
      finalize?: boolean;
    } = {},
  ): Promise<ApiResult<MirrorReconcileResponseDto>> {
    const route = `/pro/mirror/bindings/${encodeURIComponent(String(bindingId))}/reconcile`;
    const localFiles = body.localFiles;
    if (!localFiles || localFiles.length <= MAX_MIRROR_RECONCILE_FILES_PER_REQUEST) {
      return this.request<MirrorReconcileResponseDto>("POST", route, body);
    }

    const chunks = chunkArray(localFiles, MAX_MIRROR_RECONCILE_FILES_PER_REQUEST);
    let currentRev = 0;
    let created = 0;
    let updated = 0;
    let tombstoned = 0;
    let conflictsOpened = 0;
    let reconciledAt = "";

    for (const chunk of chunks) {
      const res = await this.request<MirrorReconcileResponseDto>("POST", route, {
        localFiles: chunk,
        partial: true,
      });
      if (!res.ok || !res.data) {
        return res;
      }
      currentRev = Math.max(currentRev, Number(res.data.currentRev ?? 0));
      created += Number(res.data.created ?? 0);
      updated += Number(res.data.updated ?? 0);
      tombstoned += Number(res.data.tombstoned ?? 0);
      conflictsOpened += Number(res.data.conflictsOpened ?? 0);
      reconciledAt = res.data.reconciledAt || reconciledAt;
    }

    const fin = await this.request<MirrorReconcileResponseDto>("POST", route, {
      localFiles: [],
      finalize: true,
    });
    if (!fin.ok || !fin.data) {
      return fin;
    }
    currentRev = Math.max(currentRev, Number(fin.data.currentRev ?? 0));
    created += Number(fin.data.created ?? 0);
    updated += Number(fin.data.updated ?? 0);
    tombstoned += Number(fin.data.tombstoned ?? 0);
    conflictsOpened += Number(fin.data.conflictsOpened ?? 0);
    reconciledAt = fin.data.reconciledAt || reconciledAt;

    return {
      ok: true,
      status: 200,
      data: {
        bindingId,
        currentRev,
        created,
        updated,
        tombstoned,
        conflictsOpened,
        reconciledAt,
      },
    };
  }

  async listMirrorConflicts(
    bindingId: number,
    status?: "open" | "resolved" | "all",
  ): Promise<ApiResult<{ items: MirrorConflictDto[] }>> {
    const qs = status ? `?status=${encodeURIComponent(status)}` : "";
    return this.request<{ items: MirrorConflictDto[] }>(
      "GET",
      `/pro/mirror/bindings/${encodeURIComponent(String(bindingId))}/conflicts${qs}`,
    );
  }

  async resolveMirrorConflict(
    conflictId: string,
    body: { resolution: MirrorResolution; mergedContent?: string },
  ): Promise<ApiResult<MirrorResolveResponseDto>> {
    return this.request<MirrorResolveResponseDto>(
      "POST",
      `/pro/mirror/conflicts/${encodeURIComponent(conflictId)}/resolve`,
      body,
    );
  }
}
