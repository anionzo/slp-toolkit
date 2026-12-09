import { redactSecrets } from "./redact.ts";
import {
  MAX_BATCH_BYTES,
  MAX_EVENTS_PER_BATCH,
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
  duplicates?: number;
  rejected?: Array<{ index: number; reason?: string }>;
}

export interface SessionTokenIssueRequest {
  agentId?: string;
  role: string;
  projectKey: string;
  taskId?: string;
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

function isValidEventsAck(data: unknown): data is EventsBatchAck {
  return (
    Boolean(data) &&
    typeof data === "object" &&
    !Array.isArray(data) &&
    typeof (data as EventsBatchAck).accepted === "number"
  );
}

export class CloudClient {
  private readonly baseUrl: string;
  private readonly teamId: string;
  private readonly hubId: string;
  private readonly apiKey: string;
  private readonly secrets: readonly string[];
  private readonly timeoutMs: number;
  private readonly fetchFn: FetchFn;

  constructor(options: CloudClientOptions) {
    this.baseUrl = options.apiUrl.replace(/\/+$/, "");
    this.teamId = String(options.teamId);
    this.hubId = String(options.hubId);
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
    status: number;
    error?: string;
  }> {
    if (events.length === 0) {
      return { ok: true, accepted: 0, duplicates: 0, rejected: [], uploadedCount: 0, status: 200 };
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
      if (res.status !== 200 || !isValidEventsAck(res.data)) {
        return {
          ok: false,
          accepted,
          duplicates,
          rejected,
          uploadedCount,
          status: res.status,
          error: res.error || `HTTP ${res.status} invalid events acknowledgment`,
        };
      }
      accepted += Number(res.data.accepted || 0);
      duplicates += Number(res.data.duplicates || 0);
      if (Array.isArray(res.data.rejected)) {
        for (const r of res.data.rejected) {
          rejected.push({ index: uploadedCount + Number(r.index ?? 0), reason: r.reason });
        }
      }
      uploadedCount += chunk.length;
    }

    return { ok: true, accepted, duplicates, rejected, uploadedCount, status: 200 };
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
    leaseSeconds?: number;
  } = {}): Promise<ApiResult<{ messages: InboxMessage[] }>> {
    const res = await this.request<{ messages?: InboxMessage[]; items?: InboxMessage[] }>(
      "POST",
      `${this.inboxBasePath()}/delivery/lease`,
      {
        hubId: this.hubId,
        limit: params.limit ?? 20,
        leaseSeconds: params.leaseSeconds ?? 120,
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
      leaseToken: params.leaseToken,
    });
  }

  async ackDelivery(params: {
    messageId: string;
    leaseToken: string;
    duplicate?: boolean;
    spawnedAgentId?: string;
  }): Promise<ApiResult> {
    return this.request("POST", `${this.inboxBasePath()}/delivery/ack`, {
      hubId: this.hubId,
      messageId: params.messageId,
      leaseToken: params.leaseToken,
      ...(params.duplicate ? { duplicate: true } : {}),
      ...(params.spawnedAgentId ? { spawnedAgentId: params.spawnedAgentId } : {}),
    });
  }

  async releaseDelivery(params: {
    messageId: string;
    leaseToken: string;
    permanent: boolean;
    reason: string;
  }): Promise<ApiResult> {
    return this.request("POST", `${this.inboxBasePath()}/delivery/release`, {
      hubId: this.hubId,
      messageId: params.messageId,
      leaseToken: params.leaseToken,
      permanent: params.permanent,
      reason: this.redact(params.reason).slice(0, 500),
    });
  }

  async uploadReportMessage(payload: ReportUploadPayload): Promise<ApiResult> {
    return this.request("POST", `${this.inboxBasePath()}/messages`, payload);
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

  async ackMirrorPull(
    bindingId: number,
    body: { lastPulledRev: number; ackedItems?: MirrorPullAckItemDto[] },
  ): Promise<ApiResult<MirrorPullAckResponseDto>> {
    return this.request<MirrorPullAckResponseDto>(
      "POST",
      `/pro/mirror/bindings/${encodeURIComponent(String(bindingId))}/pull/ack`,
      body,
    );
  }

  /**
   * Push local file changes to the server.
   * Both HTTP 200 and HTTP 409 carrying a structured `results` payload are valid protocol responses.
   */
  async pushMirrorChanges(
    bindingId: number,
    body: { changes: MirrorPushChangeDto[] },
  ): Promise<ApiResult<MirrorPushResponseDto>> {
    const res = await this.request<MirrorPushResponseDto>(
      "POST",
      `/pro/mirror/bindings/${encodeURIComponent(String(bindingId))}/push`,
      body,
    );
    if (res.status === 409 && res.data && Array.isArray(res.data.results)) {
      return { ok: true, status: 409, data: res.data };
    }
    return res;
  }

  async reconcileMirrorBinding(
    bindingId: number,
    body: { localFiles?: MirrorReconcileLocalFileDto[] } = {},
  ): Promise<ApiResult<MirrorReconcileResponseDto>> {
    return this.request<MirrorReconcileResponseDto>(
      "POST",
      `/pro/mirror/bindings/${encodeURIComponent(String(bindingId))}/reconcile`,
      body,
    );
  }

  async listMirrorConflicts(bindingId: number): Promise<ApiResult<{ items: MirrorConflictDto[] }>> {
    return this.request<{ items: MirrorConflictDto[] }>(
      "GET",
      `/pro/mirror/bindings/${encodeURIComponent(String(bindingId))}/conflicts`,
    );
  }

  async resolveMirrorConflict(
    conflictId: number,
    body: { resolution: MirrorResolution; mergedContent?: string },
  ): Promise<ApiResult<MirrorResolveResponseDto>> {
    return this.request<MirrorResolveResponseDto>(
      "POST",
      `/pro/mirror/conflicts/${encodeURIComponent(String(conflictId))}/resolve`,
      body,
    );
  }
}
