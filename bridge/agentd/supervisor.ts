import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { CloudClient, type FetchFn } from "./cloudClient.ts";
import { DeliveryEngine } from "./delivery.ts";
import { MirrorEngine } from "./mirror.ts";
import { OutboxWatcher } from "./outboxWatcher.ts";
import { PaseoWsClient } from "./paseoWs.ts";
import { ProcessAdapter, type SpawnRunner } from "./processAdapter.ts";
import { collectEnvSecrets, redactSecrets } from "./redact.ts";
import { SlpFileWatcher } from "./slpFileWatcher.ts";
import { DurableSpool } from "./spool.ts";
import {
  AGENTD_VERSION,
  DEFAULT_MAX_REPORT_BYTES,
  DEFAULT_RSS_WARN_BYTES,
  DEFAULT_RSS_WARN_DURATION_MS,
  DEFAULT_SPOOL_MAX_BYTES,
  MAX_EVENTS_PER_BATCH,
  type AgentdConfig,
  type DaemonLifecycleState,
  type HealthSnapshot,
  type HeartbeatPayload,
  type HubIdentity,
  type OutboundEventRow,
  type RegistryEventPayload,
  type ReportUploadPayload,
} from "./types.ts";

export type LifecycleEvent = "start" | "ready" | "stop" | "stopped";

export const MAX_UPLOAD_CLIENT_ERROR_ATTEMPTS = 3;

export function isTransientUploadStatus(status: number): boolean {
  return status === 0 || status === 408 || status === 429 || status >= 500;
}

export function transitionLifecycle(
  current: DaemonLifecycleState,
  event: LifecycleEvent,
): DaemonLifecycleState {
  switch (current) {
    case "stopped":
      if (event === "start") return "starting";
      if (event === "stop" || event === "stopped") return "stopped";
      break;
    case "starting":
      if (event === "ready") return "running";
      if (event === "stop") return "stopping";
      break;
    case "running":
      if (event === "stop") return "stopping";
      break;
    case "stopping":
      if (event === "stopped") return "stopped";
      if (event === "stop") return "stopping";
      break;
  }
  throw new Error(`Forbidden daemon lifecycle transition: '${current}' --(${event})--> ?`);
}

export interface RssMonitorOptions {
  warnBytes?: number;
  warnDurationMs?: number;
  getRssBytes?: () => number;
  nowMs?: () => number;
}

export interface RssSample {
  rssBytes: number;
  rssWarning: boolean;
  rssWarnSince: string | null;
}

/**
 * Monitors RSS and raises `rssWarning = true` only when RSS continuously exceeds
 * `warnBytes` (default 100 MiB) for at least `warnDurationMs` (default 5 minutes).
 */
export class RssMonitor {
  readonly warnBytes: number;
  readonly warnDurationMs: number;
  private readonly getRssBytes: () => number;
  private readonly nowMs: () => number;
  private warnSinceMs: number | null = null;
  private warningActive = false;

  constructor(options: RssMonitorOptions = {}) {
    this.warnBytes = options.warnBytes ?? DEFAULT_RSS_WARN_BYTES;
    this.warnDurationMs = options.warnDurationMs ?? DEFAULT_RSS_WARN_DURATION_MS;
    this.getRssBytes = options.getRssBytes ?? (() => process.memoryUsage().rss);
    this.nowMs = options.nowMs ?? (() => Date.now());
  }

  sample(): RssSample {
    const rssBytes = this.getRssBytes();
    const now = this.nowMs();

    if (rssBytes > this.warnBytes) {
      if (this.warnSinceMs === null) {
        this.warnSinceMs = now;
      }
      if (now - this.warnSinceMs >= this.warnDurationMs) {
        this.warningActive = true;
      }
    } else {
      this.warnSinceMs = null;
      this.warningActive = false;
    }

    return {
      rssBytes,
      rssWarning: this.warningActive,
      rssWarnSince: this.warnSinceMs !== null ? new Date(this.warnSinceMs).toISOString() : null,
    };
  }
}

export function writeHealthAtomic(healthPath: string, snapshot: HealthSnapshot): void {
  fs.mkdirSync(path.dirname(healthPath), { recursive: true });
  const tmp = `${healthPath}.${process.pid}.${crypto.randomBytes(4).toString("hex")}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(snapshot, null, 2) + "\n", "utf8");
  fs.renameSync(tmp, healthPath);
}

export function readHealthSnapshot(slpHome: string): HealthSnapshot | null {
  const healthPath = path.join(slpHome, "agentd", "health.json");
  try {
    return JSON.parse(fs.readFileSync(healthPath, "utf8")) as HealthSnapshot;
  } catch {
    return null;
  }
}

export interface AgentdSupervisorDeps {
  config: AgentdConfig;
  hub: HubIdentity;
  fetchFn?: FetchFn;
  spawnRunner?: SpawnRunner;
  WebSocketImpl?: typeof WebSocket;
  getRssBytes?: () => number;
  nowMs?: () => number;
  randomFn?: () => number;
  registerSignals?: boolean;
}

export interface RunOnceSummary {
  outboxIngested: number;
  journalEvents: number;
  reportsCaptured: number;
  eventsUploaded: number;
  reportsUploaded: number;
  messagesAcked: number;
  messagesDedupAcked: number;
  messagesReleasedPermanent: number;
  messagesReleasedTransient: number;
  mirrorPulls: number;
  mirrorRecoveredTimeouts: number;
  heartbeatOk: boolean;
  health: HealthSnapshot;
}

const MIRROR_SCOPE_RE = /^proMirror:(\d+)$/;

export class AgentdSupervisor {
  readonly config: AgentdConfig;
  readonly hub: HubIdentity;
  readonly spool: DurableSpool;
  readonly outboxWatcher: OutboxWatcher;
  readonly fileWatcher: SlpFileWatcher;
  readonly paseoWs: PaseoWsClient;
  readonly cloudClient: CloudClient;
  readonly processAdapter: ProcessAdapter;
  readonly deliveryEngine: DeliveryEngine;
  readonly mirrorEngine: MirrorEngine;
  readonly rssMonitor: RssMonitor;
  readonly healthPath: string;

  private readonly nowMs: () => number;
  private readonly randomFn: () => number;
  private readonly knownSecrets: string[];
  private readonly registerSignals: boolean;

  private state: DaemonLifecycleState = "stopped";
  private startedAt: string;
  private lastSyncAt: string | null = null;
  private lastError: string | null = null;
  private lastRevs: Record<string, string> = {};
  private mirrorLagMs = 0;
  private readonly mirrorLagSinceMs = new Map<number, number>();

  private sweepTimer: ReturnType<typeof setInterval> | null = null;
  private pollTimer: ReturnType<typeof setInterval> | null = null;
  private heartbeatTimer: ReturnType<typeof setInterval> | null = null;
  private flushing = false;
  private polling = false;
  private signalHandler: (() => void) | null = null;
  private readonly inFlight = new Set<Promise<unknown>>();
  private stopPromise: Promise<void> | null = null;
  private lastHealth: HealthSnapshot | null = null;

  constructor(deps: AgentdSupervisorDeps) {
    this.config = deps.config;
    this.hub = deps.hub;
    this.nowMs = deps.nowMs ?? (() => Date.now());
    this.randomFn = deps.randomFn ?? Math.random;
    this.registerSignals = deps.registerSignals ?? true;
    this.startedAt = new Date(this.nowMs()).toISOString();

    this.knownSecrets = collectEnvSecrets(process.env, [
      deps.config.apiKey,
      ...(deps.config.knownSecrets ?? []),
    ]);

    const agentdDir = path.join(deps.config.slpHome, "agentd");
    this.healthPath = path.join(agentdDir, "health.json");

    this.spool = new DurableSpool({
      dbPath: path.join(agentdDir, "spool.db"),
      maxBytes: deps.config.spoolMaxBytes ?? DEFAULT_SPOOL_MAX_BYTES,
      nowMs: this.nowMs,
    });

    const recordError = (msg: string) => {
      this.lastError = redactSecrets(msg, this.knownSecrets).slice(0, 500);
    };

    this.cloudClient = new CloudClient({
      apiUrl: deps.config.apiUrl,
      teamId: deps.config.teamId,
      hubId: deps.config.hubId,
      apiKey: deps.config.apiKey,
      knownSecrets: this.knownSecrets,
      fetchFn: deps.fetchFn,
    });

    this.outboxWatcher = new OutboxWatcher({
      slpHome: deps.config.slpHome,
      spool: this.spool,
      hub: deps.hub,
      sendPaths: deps.config.sendPaths,
      knownSecrets: this.knownSecrets,
      enableFsWatch: deps.config.enableFsWatch,
      onError: recordError,
      nowMs: this.nowMs,
    });

    this.fileWatcher = new SlpFileWatcher({
      slpHome: deps.config.slpHome,
      spool: this.spool,
      hub: deps.hub,
      sendPaths: deps.config.sendPaths,
      reportPattern: deps.config.reportPattern,
      maxReportBytes: deps.config.maxReportBytes ?? DEFAULT_MAX_REPORT_BYTES,
      knownSecrets: this.knownSecrets,
      enableFsWatch: deps.config.enableFsWatch,
      onError: recordError,
      nowMs: this.nowMs,
    });

    this.paseoWs = new PaseoWsClient({
      url: deps.config.paseoWsUrl,
      spool: this.spool,
      hub: deps.hub,
      knownSecrets: this.knownSecrets,
      onError: recordError,
      nowMs: this.nowMs,
      WebSocketImpl: deps.WebSocketImpl,
    });

    this.processAdapter = new ProcessAdapter({
      slpHome: deps.config.slpHome,
      paseoBin: deps.config.paseoBin,
      slpScript: deps.config.slpScript,
      keyEnv: deps.config.keyEnv,
      knownSecrets: this.knownSecrets,
      spawnRunner: deps.spawnRunner,
    });

    this.deliveryEngine = new DeliveryEngine({
      slpHome: deps.config.slpHome,
      spool: this.spool,
      cloudClient: this.cloudClient,
      processAdapter: this.processAdapter,
      onError: recordError,
      nowMs: this.nowMs,
    });

    this.mirrorEngine = new MirrorEngine({
      slpHome: deps.config.slpHome,
      spool: this.spool,
      cloudClient: this.cloudClient,
      operationTimeoutMs: deps.config.mirrorOperationTimeoutMs,
      knownSecrets: this.knownSecrets,
      nowMs: this.nowMs,
      onError: recordError,
    });

    if (Array.isArray(deps.config.mirrorBindings) && deps.config.mirrorBindings.length > 0) {
      this.mirrorEngine.syncConfigBindings(deps.config.mirrorBindings);
    }
    // Recover any stale pulling/pushing operations left over from a prior daemon crash
    this.mirrorEngine.recoverTimedOutOperations();

    this.rssMonitor = new RssMonitor({
      warnBytes: deps.config.rssWarnBytes ?? DEFAULT_RSS_WARN_BYTES,
      warnDurationMs: deps.config.rssWarnDurationMs ?? DEFAULT_RSS_WARN_DURATION_MS,
      getRssBytes: deps.getRssBytes,
      nowMs: this.nowMs,
    });
  }

  getState(): DaemonLifecycleState {
    return this.state;
  }

  private trackInFlight<T>(promise: Promise<T>): Promise<T> {
    this.inFlight.add(promise);
    const done = () => {
      this.inFlight.delete(promise);
    };
    promise.then(done, done);
    return promise;
  }

  private canAccessSpool(): boolean {
    return this.state !== "stopping" && !this.spool.isClosed();
  }

  private buildClosedFallbackHealth(): HealthSnapshot {
    const rss = this.rssMonitor.sample();
    return {
      status: rss.rssWarning ? "degraded" : "healthy",
      version: AGENTD_VERSION,
      pid: process.pid,
      startedAt: this.startedAt,
      updatedAt: new Date(this.nowMs()).toISOString(),
      rssBytes: rss.rssBytes,
      rssWarning: rss.rssWarning,
      rssWarnSince: rss.rssWarnSince,
      spoolBytes: 0,
      spoolCount: 0,
      spoolOldestAt: null,
      spoolDeadLetterCount: 0,
      spoolDeadLetterBytes: 0,
      degraded: rss.rssWarning,
      degradedReasons: rss.rssWarning ? ["rss_above_threshold_5m"] : [],
      wsState: this.paseoWs.getState(),
      cursors: {},
      mirrorLagMs: this.mirrorLagMs,
      lastSyncAt: this.lastSyncAt,
      lastError: this.lastError,
    };
  }

  private computeMirrorLagMs(): number {
    if (!this.canAccessSpool()) return this.mirrorLagMs;
    const now = this.nowMs();
    let maxLag = 0;
    for (const since of this.mirrorLagSinceMs.values()) {
      maxLag = Math.max(maxLag, Math.max(0, now - since));
    }
    const bindings = this.spool.listMirrorBindings();
    for (const b of bindings) {
      if (b.currentRev > b.lastPulledRev) {
        const since = this.mirrorLagSinceMs.get(b.bindingId) ?? b.lastPullAt ?? b.updatedAt;
        maxLag = Math.max(maxLag, Math.max(0, now - since));
      }
    }
    this.mirrorLagMs = maxLag;
    return maxLag;
  }

  private getEffectiveSyncScopes(): string[] {
    const scopes = new Set<string>(this.config.syncScopes);
    if (this.canAccessSpool()) {
      for (const b of this.spool.listMirrorBindings()) {
        scopes.add(`proMirror:${b.bindingId}`);
      }
    }
    return [...scopes];
  }

  private async pullMirrorBindingTracked(bindingId: number): Promise<boolean> {
    if (!this.canAccessSpool()) return false;
    if (!this.mirrorLagSinceMs.has(bindingId)) {
      this.mirrorLagSinceMs.set(bindingId, this.nowMs());
    }
    const res = await this.mirrorEngine.pullBinding(bindingId);
    if (res.ok) {
      this.mirrorLagSinceMs.delete(bindingId);
      this.lastSyncAt = new Date(this.nowMs()).toISOString();
      this.computeMirrorLagMs();
      return true;
    }
    this.computeMirrorLagMs();
    return false;
  }

  async pullRegisteredMirrorBindingsOnce(): Promise<number> {
    if (!this.canAccessSpool()) return 0;
    return this.trackInFlight(
      (async () => {
        if (!this.canAccessSpool()) return 0;
        this.mirrorEngine.recoverTimedOutOperations();
        const bindings = this.spool.listMirrorBindings();
        let pulled = 0;
        for (const b of bindings) {
          if (!this.canAccessSpool()) break;
          const ok = await this.pullMirrorBindingTracked(b.bindingId);
          if (ok) pulled += 1;
        }
        return pulled;
      })(),
    );
  }

  buildHealthAndHeartbeat(): { health: HealthSnapshot; heartbeat: HeartbeatPayload } {
    const rss = this.rssMonitor.sample();
    const spoolStats = this.spool.getStats();
    const mirrorLagMs = this.computeMirrorLagMs();
    const degradedReasons = [...spoolStats.degradedReasons];
    if (rss.rssWarning) degradedReasons.push("rss_above_threshold_5m");
    const degraded = degradedReasons.length > 0;

    const health: HealthSnapshot = {
      status: degraded ? "degraded" : "healthy",
      version: AGENTD_VERSION,
      pid: process.pid,
      startedAt: this.startedAt,
      updatedAt: new Date(this.nowMs()).toISOString(),
      rssBytes: rss.rssBytes,
      rssWarning: rss.rssWarning,
      rssWarnSince: rss.rssWarnSince,
      spoolBytes: spoolStats.spoolBytes,
      spoolCount: spoolStats.spoolCount,
      spoolOldestAt: spoolStats.spoolOldestAt,
      spoolDeadLetterCount: spoolStats.spoolDeadLetterCount,
      spoolDeadLetterBytes: spoolStats.spoolDeadLetterBytes,
      degraded,
      degradedReasons,
      wsState: this.paseoWs.getState(),
      cursors: spoolStats.cursors,
      mirrorLagMs,
      lastSyncAt: this.lastSyncAt,
      lastError: this.lastError,
    };

    const heartbeat: HeartbeatPayload = {
      version: health.version,
      rssBytes: health.rssBytes,
      rssWarning: health.rssWarning,
      spoolBytes: health.spoolBytes,
      spoolCount: health.spoolCount,
      spoolOldestAt: health.spoolOldestAt,
      degraded: health.degraded,
      cursors: health.cursors,
      mirrorLagMs: health.mirrorLagMs,
    };

    return { health, heartbeat };
  }

  private markUploadFailure(
    rows: readonly OutboundEventRow[],
    status: number,
    error: string,
  ): void {
    if (rows.length === 0) return;
    if (status === 400 || status === 422) {
      this.spool.markDeadLetter(rows.map((r) => r.id), "schema_validation", error, this.nowMs());
      return;
    }
    if (status >= 400 && status < 500 && !isTransientUploadStatus(status)) {
      const retryIds = rows
        .filter((r) => r.attempts + 1 < MAX_UPLOAD_CLIENT_ERROR_ATTEMPTS)
        .map((r) => r.id);
      const deadLetterIds = rows
        .filter((r) => r.attempts + 1 >= MAX_UPLOAD_CLIENT_ERROR_ATTEMPTS)
        .map((r) => r.id);
      if (retryIds.length > 0) this.spool.markRetry(retryIds, this.nowMs(), this.randomFn, error);
      if (deadLetterIds.length > 0) {
        this.spool.markDeadLetter(deadLetterIds, "client_error", error, this.nowMs());
      }
      return;
    }
    this.spool.markRetry(rows.map((r) => r.id), this.nowMs(), this.randomFn, error);
  }

  private ackEventRows(
    rows: readonly OutboundEventRow[],
    rejected: ReadonlyArray<{ index: number; reason?: string }>,
  ): { ackedCount: number; rejectedCount: number } {
    const rejectedIndexes = new Set(rejected.map((r) => r.index));
    const ackIds = rows.filter((_, index) => !rejectedIndexes.has(index)).map((r) => r.id);
    if (ackIds.length > 0) this.spool.markAcked(ackIds, this.nowMs());

    let rejectedCount = 0;
    for (const rejection of rejected) {
      const row = rows[rejection.index];
      if (!row) continue;
      const error = redactSecrets(
        rejection.reason || `registry event rejected at index ${rejection.index}`,
        this.knownSecrets,
      );
      rejectedCount += this.spool.markDeadLetter([row.id], "event_rejected", error, this.nowMs());
    }
    return { ackedCount: ackIds.length, rejectedCount };
  }

  async flushSpoolOnce(): Promise<{ eventsUploaded: number; reportsUploaded: number }> {
    if (this.flushing || !this.canAccessSpool()) return { eventsUploaded: 0, reportsUploaded: 0 };
    this.flushing = true;

    return this.trackInFlight(
      (async () => {
        let eventsUploaded = 0;
        let reportsUploaded = 0;

        try {
          // 1. Flush ready registry events in chunks <= 200
          while (!this.spool.isClosed()) {
            const rows = this.spool.claimReadyEvents("registry_event", MAX_EVENTS_PER_BATCH, this.nowMs());
            if (rows.length === 0) break;

            const payloads = rows.map((r) => JSON.parse(r.payloadJson) as RegistryEventPayload);
            const res = await this.cloudClient.uploadEvents(payloads);

            if (this.spool.isClosed()) break;

            if (res.ok) {
              const outcome = this.ackEventRows(rows, res.rejected);
              eventsUploaded += outcome.ackedCount;
              this.lastSyncAt = new Date(this.nowMs()).toISOString();
              this.lastError =
                outcome.rejectedCount > 0
                  ? `${outcome.rejectedCount} registry event(s) dead-lettered after server rejection`
                  : null;
            } else {
              const error = redactSecrets(res.error || `upload events HTTP ${res.status}`, this.knownSecrets);
              const outcome = this.ackEventRows(rows.slice(0, res.uploadedCount), res.rejected);
              eventsUploaded += outcome.ackedCount;
              this.markUploadFailure(
                rows.slice(res.uploadedCount, res.uploadedCount + res.failedCount),
                res.status,
                error,
              );
              this.lastError = error;
              break;
            }

            if (rows.length < MAX_EVENTS_PER_BATCH || this.getState() === "stopping") break;
          }

          // 2. Flush ready captured reports only after registry events have no pending rows.
          if (
            !this.spool.isClosed() &&
            this.getState() !== "stopping" &&
            !this.spool.hasPendingEvents("registry_event")
          ) {
            const reportRows = this.spool.claimReadyEvents("report_upload", 50, this.nowMs());
            for (const row of reportRows) {
              if (this.spool.isClosed()) break;
              const payload = JSON.parse(row.payloadJson) as ReportUploadPayload;
              const res = await this.cloudClient.uploadReportMessage(payload);
              if (this.spool.isClosed()) break;
              if (res.ok) {
                this.spool.markAcked([row.id], this.nowMs());
                reportsUploaded += 1;
                this.lastSyncAt = new Date(this.nowMs()).toISOString();
              } else {
                const error = redactSecrets(
                  res.error || `upload report HTTP ${res.status}`,
                  this.knownSecrets,
                );
                // Production returns 200 for a true idempotency duplicate; 409 means the key conflicts.
                this.markUploadFailure([row], res.status, error);
                this.lastError = error;
              }
              if (this.getState() === "stopping") break;
            }
          }

          // Keep spool tidy by pruning acked events older than 1 hour
          if (!this.spool.isClosed()) {
            this.spool.pruneAckedOlderThan(this.nowMs() - 60 * 60 * 1000);
            this.spool.enforceQuota(this.nowMs());
          }

          return { eventsUploaded, reportsUploaded };
        } finally {
          this.flushing = false;
        }
      })(),
    );
  }

  async pollAndDeliverOnce(): Promise<{
    revChanged: boolean;
    mirrorPulls: number;
    messagesAcked: number;
    messagesDedupAcked: number;
    messagesReleasedPermanent: number;
    messagesReleasedTransient: number;
  }> {
    if (this.polling || !this.canAccessSpool()) {
      return {
        revChanged: false,
        mirrorPulls: 0,
        messagesAcked: 0,
        messagesDedupAcked: 0,
        messagesReleasedPermanent: 0,
        messagesReleasedTransient: 0,
      };
    }
    this.polling = true;

    return this.trackInFlight(
      (async () => {
        try {
          let revChanged = false;
          let mirrorPulls = 0;
          const changedMirrorBindings: number[] = [];
          const scopes = this.getEffectiveSyncScopes();
          if (scopes.length > 0) {
            const revRes = await this.cloudClient.pollSyncRev(scopes);
            if (revRes.ok) {
              for (const [k, v] of Object.entries(revRes.revs)) {
                if (this.lastRevs[k] !== v) {
                  revChanged = true;
                  this.lastRevs[k] = v;
                  const mirrorMatch = k.match(MIRROR_SCOPE_RE);
                  if (mirrorMatch && this.canAccessSpool()) {
                    const bindingId = Number(mirrorMatch[1]);
                    if (this.spool.getMirrorBinding(bindingId)) {
                      if (!this.mirrorLagSinceMs.has(bindingId)) {
                        this.mirrorLagSinceMs.set(bindingId, this.nowMs());
                      }
                      changedMirrorBindings.push(bindingId);
                    }
                  }
                }
              }
            } else if (revRes.status !== 404) {
              this.lastError = redactSecrets(revRes.error || `/sync/rev HTTP ${revRes.status}`, this.knownSecrets);
            }
          }

          for (const bindingId of changedMirrorBindings) {
            if (!this.canAccessSpool()) break;
            const pulled = await this.pullMirrorBindingTracked(bindingId);
            if (pulled) mirrorPulls += 1;
          }

          if (this.state === "stopping" || this.spool.isClosed()) {
            return {
              revChanged,
              mirrorPulls,
              messagesAcked: 0,
              messagesDedupAcked: 0,
              messagesReleasedPermanent: 0,
              messagesReleasedTransient: 0,
            };
          }

          const drain = await this.deliveryEngine.drainOnce();
          return {
            revChanged,
            mirrorPulls,
            messagesAcked: drain.acked,
            messagesDedupAcked: drain.dedupAcked,
            messagesReleasedPermanent: drain.releasedPermanent,
            messagesReleasedTransient: drain.releasedTransient,
          };
        } finally {
          this.polling = false;
        }
      })(),
    );
  }

  async emitHeartbeatOnce(): Promise<{ ok: boolean; health: HealthSnapshot }> {
    // B5a: guard before touching SQLite or sending heartbeat when stopping/closed
    if (!this.canAccessSpool()) {
      return { ok: false, health: this.lastHealth ?? this.buildClosedFallbackHealth() };
    }
    return this.trackInFlight(
      (async () => {
        if (!this.canAccessSpool()) {
          return { ok: false, health: this.lastHealth ?? this.buildClosedFallbackHealth() };
        }
        const { health, heartbeat } = this.buildHealthAndHeartbeat();
        this.lastHealth = health;
        writeHealthAtomic(this.healthPath, health);
        const res = await this.cloudClient.sendHeartbeat(heartbeat);
        if (!res.ok && res.status !== 404) {
          this.lastError = redactSecrets(res.error || `heartbeat HTTP ${res.status}`, this.knownSecrets);
        }
        return { ok: res.ok, health };
      })(),
    );
  }

  async runOnce(): Promise<RunOnceSummary> {
    // B5a: track entire runOnce() lifecycle in-flight and stop early between phases when stopping/closed
    return this.trackInFlight(
      (async () => {
        const emptyHealth = () => this.lastHealth ?? this.buildClosedFallbackHealth();
        if (!this.canAccessSpool()) {
          return {
            outboxIngested: 0,
            journalEvents: 0,
            reportsCaptured: 0,
            eventsUploaded: 0,
            reportsUploaded: 0,
            messagesAcked: 0,
            messagesDedupAcked: 0,
            messagesReleasedPermanent: 0,
            messagesReleasedTransient: 0,
            mirrorPulls: 0,
            mirrorRecoveredTimeouts: 0,
            heartbeatOk: false,
            health: emptyHealth(),
          };
        }

        const recovered = this.mirrorEngine.recoverTimedOutOperations();
        const outbox = this.outboxWatcher.sweep();
        const files = this.fileWatcher.sweep();

        const flushed = this.canAccessSpool()
          ? await this.flushSpoolOnce()
          : { eventsUploaded: 0, reportsUploaded: 0 };

        const delivered = this.canAccessSpool()
          ? await this.pollAndDeliverOnce()
          : {
              revChanged: false,
              mirrorPulls: 0,
              messagesAcked: 0,
              messagesDedupAcked: 0,
              messagesReleasedPermanent: 0,
              messagesReleasedTransient: 0,
            };

        const hb = this.canAccessSpool()
          ? await this.emitHeartbeatOnce()
          : { ok: false, health: emptyHealth() };

        return {
          outboxIngested: outbox.ingested,
          journalEvents: files.journalEvents,
          reportsCaptured: files.reportsCaptured,
          eventsUploaded: flushed.eventsUploaded,
          reportsUploaded: flushed.reportsUploaded,
          messagesAcked: delivered.messagesAcked,
          messagesDedupAcked: delivered.messagesDedupAcked,
          messagesReleasedPermanent: delivered.messagesReleasedPermanent,
          messagesReleasedTransient: delivered.messagesReleasedTransient,
          mirrorPulls: delivered.mirrorPulls,
          mirrorRecoveredTimeouts: recovered.length,
          heartbeatOk: hb.ok,
          health: hb.health,
        };
      })(),
    );
  }

  async start(): Promise<void> {
    if (this.state !== "stopped") return;
    this.state = transitionLifecycle(this.state, "start");
    this.startedAt = new Date(this.nowMs()).toISOString();

    // Best-effort initial hub upsert (tracked as in-flight; check state after await!)
    const putRes = await this.trackInFlight(
      this.cloudClient.upsertHub(this.hub, this.config.sendPaths),
    );
    // B5: abort startup cleanly if stop() was requested while awaiting upsertHub
    if (this.state !== "starting") return;

    if (!putRes.ok && putRes.status !== 404) {
      this.lastError = redactSecrets(putRes.error || `PUT hub HTTP ${putRes.status}`, this.knownSecrets);
    }

    this.outboxWatcher.start();
    this.fileWatcher.start();
    if (this.config.enableWs) {
      this.paseoWs.start();
    }

    // Startup pull for any registered mirror bindings
    if (this.spool.listMirrorBindings().length > 0) {
      await this.pullRegisteredMirrorBindingsOnce();
      if (this.state !== "starting") return;
    }

    // Immediate first cycle
    await this.runOnce();
    // B5: abort timer installation if stop() was requested during initial runOnce()
    if (this.state !== "starting") return;

    this.sweepTimer = setInterval(() => {
      if (!this.canAccessSpool()) return;
      this.mirrorEngine.recoverTimedOutOperations();
      this.outboxWatcher.sweep();
      this.fileWatcher.sweep();
      void this.flushSpoolOnce();
    }, this.config.sweepIntervalMs);

    this.pollTimer = setInterval(() => {
      if (!this.canAccessSpool()) return;
      void this.pollAndDeliverOnce();
    }, this.config.pollIntervalMs);

    this.heartbeatTimer = setInterval(() => {
      if (!this.canAccessSpool()) return;
      void this.emitHeartbeatOnce();
    }, this.config.heartbeatIntervalMs);

    if (this.registerSignals && !this.signalHandler) {
      this.signalHandler = () => {
        void this.stop();
      };
      process.once("SIGINT", this.signalHandler);
      process.once("SIGTERM", this.signalHandler);
    }

    this.state = transitionLifecycle(this.state, "ready");
  }

  async stop(): Promise<void> {
    if (this.stopPromise) return this.stopPromise;
    if (this.state === "stopped") {
      // Even if start() was never called (e.g. runOnce-only usage), close SQLite cleanly after in-flight work.
      this.stopPromise = (async () => {
        await this.drainInFlight();
        this.spool.close();
      })();
      try {
        await this.stopPromise;
      } finally {
        this.stopPromise = null;
      }
      return;
    }

    this.state = transitionLifecycle(this.state, "stop");

    this.stopPromise = (async () => {
      if (this.sweepTimer) {
        clearInterval(this.sweepTimer);
        this.sweepTimer = null;
      }
      if (this.pollTimer) {
        clearInterval(this.pollTimer);
        this.pollTimer = null;
      }
      if (this.heartbeatTimer) {
        clearInterval(this.heartbeatTimer);
        this.heartbeatTimer = null;
      }

      if (this.signalHandler) {
        process.off("SIGINT", this.signalHandler);
        process.off("SIGTERM", this.signalHandler);
        this.signalHandler = null;
      }

      this.outboxWatcher.stop();
      this.fileWatcher.stop();
      this.paseoWs.stop();

      // B5: wait for ALL in-flight flush/delivery/heartbeat operations to finish BEFORE closing SQLite!
      await this.drainInFlight();

      try {
        if (!this.spool.isClosed()) {
          const { health } = this.buildHealthAndHeartbeat();
          writeHealthAtomic(this.healthPath, health);
        }
      } catch {
        // best effort on shutdown
      }

      this.spool.close();
      this.state = transitionLifecycle(this.state, "stopped");
    })();

    try {
      await this.stopPromise;
    } finally {
      this.stopPromise = null;
    }
  }

  private async drainInFlight(): Promise<void> {
    while (this.inFlight.size > 0) {
      await Promise.allSettled([...this.inFlight]);
    }
  }
}
