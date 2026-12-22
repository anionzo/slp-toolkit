import fs from "node:fs";
import path from "node:path";
import { redactSecrets, redactValue } from "./redact.ts";
import type { DurableSpool } from "./spool.ts";
import type { HubIdentity, PluginOutboxEvent, RegistryEventPayload } from "./types.ts";

export const MAX_OUTBOX_FILE_BYTES = 1024 * 1024; // 1 MiB cap per outbox JSON file

export interface OutboxWatcherOptions {
  slpHome: string;
  outboxDir?: string;
  spool: DurableSpool;
  hub: HubIdentity;
  sendPaths: boolean;
  maxFileBytes?: number;
  knownSecrets?: readonly string[];
  enableFsWatch?: boolean;
  onIngested?: (count: number) => void;
  onError?: (err: string) => void;
  /** Test hook: runs after SQLite commit, before unlink (can throw to simulate crash). */
  beforeUnlink?: (filePath: string, dedupKey: string) => void;
  nowMs?: () => number;
}

export interface OutboxSweepResult {
  ingested: number;
  duplicates: number;
  deadLettered: number;
  skipped: number;
  errors: number;
}

function isContainedPath(rootReal: string, targetPath: string): boolean {
  try {
    const targetReal = fs.realpathSync(targetPath);
    return targetReal === rootReal || targetReal.startsWith(rootReal + path.sep);
  } catch {
    return false;
  }
}

function toIsoTimestamp(value: number | string | undefined): string | null {
  let ms = Number.NaN;
  if (typeof value === "number" && Number.isFinite(value)) {
    ms = value >= 1e12 ? value : value * 1000;
  } else if (typeof value === "string" && value.trim()) {
    const trimmed = value.trim();
    if (/^\d+(\.\d+)?$/.test(trimmed)) {
      const num = Number(trimmed);
      ms = num >= 1e12 ? num : num * 1000;
    } else {
      ms = Date.parse(trimmed);
    }
  }
  if (!Number.isFinite(ms)) return null;
  const d = new Date(ms);
  return Number.isNaN(d.getTime()) ? null : d.toISOString();
}

function nonEmptyString(v: unknown): string {
  return typeof v === "string" && v.trim() ? v.trim() : "";
}

function formatOutboxActivity(raw: Partial<PluginOutboxEvent>, knownSecrets: readonly string[]): string {
  const outcome = redactSecrets(nonEmptyString(raw.outcome), knownSecrets).replace(/[\r\n]/g, " ").toLowerCase();
  const error = redactSecrets(nonEmptyString(raw.error), knownSecrets).replace(/[\r\n]/g, " ").trim();
  let activity: string;
  if (outcome === "completed") activity = "turn completed";
  else if (outcome === "failed") activity = error ? `turn failed: ${error}` : "turn failed";
  else if (outcome === "canceled") activity = error ? `turn canceled: ${error}` : "turn canceled";
  else if (outcome === "archived") activity = "agent archived";
  else if (outcome === "closed") activity = "agent closed";
  else activity = outcome ? `turn ${outcome}` : "turn ended";
  return activity.slice(0, 2000);
}

export function normalizePluginOutboxEvent(
  raw: unknown,
  hub: HubIdentity,
  sendPaths: boolean,
  knownSecrets: readonly string[] = [],
): { dedupKey: string; event: RegistryEventPayload } | { reason: string } {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return { reason: "not a JSON object" };
  }
  const obj = raw as Partial<PluginOutboxEvent>;
  const eventId = nonEmptyString(obj.event_id);
  const agentId = nonEmptyString(obj.agent_id);
  const ts = toIsoTimestamp(obj.ts);

  if (!eventId) return { reason: "missing event_id" };
  if (!agentId) return { reason: "missing agent_id" };
  if (!ts) return { reason: "missing or invalid ts" };

  const ev: RegistryEventPayload = {
    ts,
    event: "status",
    agentId,
    activity: formatOutboxActivity(obj, knownSecrets),
  };

  if (nonEmptyString(hub.hubId)) ev.hubId = hub.hubId;
  if (nonEmptyString(hub.host)) ev.host = hub.host;
  if (nonEmptyString(obj.project)) ev.project = obj.project!.trim();
  if (nonEmptyString(obj.role)) ev.role = obj.role!.trim();
  if (nonEmptyString(obj.name)) ev.name = obj.name!.trim();
  if (nonEmptyString(obj.task_id)) ev.task = obj.task_id!.trim();
  if (nonEmptyString(obj.report_path)) ev.report = obj.report_path!.trim();
  if (nonEmptyString(obj.status)) {
    ev.status = redactSecrets(obj.status!.trim(), knownSecrets).replace(/[\r\n]/g, " ").trim().slice(0, 4000);
  }
  if (sendPaths && nonEmptyString(obj.cwd)) ev.cwd = obj.cwd!.trim();

  const redacted = redactValue(ev, knownSecrets);
  return {
    dedupKey: `outbox:${eventId}`,
    event: redacted,
  };
}

export class OutboxWatcher {
  readonly outboxDir: string;
  private readonly slpHome: string;
  private readonly hasCustomOutboxDir: boolean;
  private readonly spool: DurableSpool;
  private readonly hub: HubIdentity;
  private readonly sendPaths: boolean;
  private readonly maxFileBytes: number;
  private readonly knownSecrets: readonly string[];
  private readonly enableFsWatch: boolean;
  private readonly onIngested?: (count: number) => void;
  private readonly onError?: (err: string) => void;
  private readonly beforeUnlink?: (filePath: string, dedupKey: string) => void;
  private readonly nowMs: () => number;

  private watcher: fs.FSWatcher | null = null;
  private debounceTimer: ReturnType<typeof setTimeout> | null = null;
  private sweeping = false;

  constructor(options: OutboxWatcherOptions) {
    this.slpHome = options.slpHome;
    this.hasCustomOutboxDir = Boolean(options.outboxDir);
    this.outboxDir = options.outboxDir ?? path.join(options.slpHome, "cloud", "outbox");
    this.spool = options.spool;
    this.hub = options.hub;
    this.sendPaths = options.sendPaths;
    this.maxFileBytes = options.maxFileBytes ?? MAX_OUTBOX_FILE_BYTES;
    this.knownSecrets = options.knownSecrets ?? [];
    this.enableFsWatch = options.enableFsWatch ?? true;
    this.onIngested = options.onIngested;
    this.onError = options.onError;
    this.beforeUnlink = options.beforeUnlink;
    this.nowMs = options.nowMs ?? (() => Date.now());
  }

  start(): void {
    fs.mkdirSync(this.outboxDir, { recursive: true });
    if (!this.enableFsWatch || this.watcher) return;
    try {
      this.watcher = fs.watch(this.outboxDir, (_eventType, filename) => {
        if (typeof filename === "string" && filename.endsWith(".tmp")) return;
        this.scheduleSweep();
      });
      this.watcher.on("error", (err) => {
        this.onError?.(`outbox fs.watch error: ${err instanceof Error ? err.message : String(err)}`);
      });
    } catch (err) {
      this.onError?.(`outbox fs.watch init failed: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  stop(): void {
    if (this.debounceTimer) {
      clearTimeout(this.debounceTimer);
      this.debounceTimer = null;
    }
    if (this.watcher) {
      try {
        this.watcher.close();
      } catch {
        // ignore close error
      }
      this.watcher = null;
    }
  }

  private scheduleSweep(): void {
    if (this.debounceTimer) return;
    this.debounceTimer = setTimeout(() => {
      this.debounceTimer = null;
      this.sweep();
    }, 50);
    if (typeof (this.debounceTimer as unknown as { unref?: () => void }).unref === "function") {
      (this.debounceTimer as unknown as { unref: () => void }).unref();
    }
  }

  /**
   * Returns true ONLY when the dead-letter line was durably appended.
   * B4: caller MUST NOT unlink the source outbox file when this returns false.
   */
  private appendDeadLetter(fileName: string, reason: string, rawText: string): boolean {
    try {
      const deadPath = path.join(this.slpHome, "cloud", "dead-letter.jsonl");
      fs.mkdirSync(path.dirname(deadPath), { recursive: true });
      const entry = {
        at: new Date(this.nowMs()).toISOString(),
        file: path.join("cloud", "outbox", fileName),
        reason: `outbox: ${reason}`,
        line: redactSecrets(rawText.slice(0, 4000), this.knownSecrets),
      };
      fs.appendFileSync(deadPath, JSON.stringify(entry) + "\n", "utf8");
      return true;
    } catch (err) {
      this.onError?.(`outbox dead-letter write failed for ${fileName}: ${err instanceof Error ? err.message : String(err)}`);
      return false;
    }
  }

  /**
   * Sweep all .json files in cloud/outbox/.
   * Invariant (AC-23): NEVER deletes an outbox file until its event is durably committed in SQLite spool
   * (or durably written to dead-letter for invalid JSON/schema).
   * B4: Rejects symlinks, realpath escapes outside slpHome/outboxDir, and oversized files.
   */
  sweep(): OutboxSweepResult {
    const result: OutboxSweepResult = { ingested: 0, duplicates: 0, deadLettered: 0, skipped: 0, errors: 0 };
    if (this.sweeping) return result;
    this.sweeping = true;

    try {
      let dirStat: fs.Stats;
      try {
        dirStat = fs.lstatSync(this.outboxDir);
      } catch (err: unknown) {
        if ((err as NodeJS.ErrnoException)?.code === "ENOENT") return result;
        this.onError?.(`outbox lstat dir error: ${err instanceof Error ? err.message : String(err)}`);
        result.errors += 1;
        return result;
      }

      if (!dirStat.isDirectory() || dirStat.isSymbolicLink()) {
        this.onError?.("outboxDir is not a regular directory (symlink rejected)");
        result.errors += 1;
        return result;
      }

      let outboxReal: string;
      try {
        outboxReal = fs.realpathSync(this.outboxDir);
        if (!this.hasCustomOutboxDir) {
          const homeReal = fs.realpathSync(this.slpHome);
          if (!isContainedPath(homeReal, outboxReal)) {
            this.onError?.("outboxDir escapes slpHome");
            result.errors += 1;
            return result;
          }
        }
      } catch (err) {
        this.onError?.(`outbox realpath failed: ${err instanceof Error ? err.message : String(err)}`);
        result.errors += 1;
        return result;
      }

      let entries: string[];
      try {
        entries = fs.readdirSync(this.outboxDir).sort();
      } catch (err: unknown) {
        if ((err as NodeJS.ErrnoException)?.code === "ENOENT") return result;
        this.onError?.(`outbox readdir error: ${err instanceof Error ? err.message : String(err)}`);
        result.errors += 1;
        return result;
      }

      for (const name of entries) {
        // Ignore temp files and non-JSON files
        if (name.endsWith(".tmp") || !name.endsWith(".json")) {
          result.skipped += 1;
          continue;
        }

        const filePath = path.join(this.outboxDir, name);

        // B4: check lstat (reject symlink) + realpath containment + size limit BEFORE reading
        let fileStat: fs.Stats;
        try {
          fileStat = fs.lstatSync(filePath);
        } catch (err: unknown) {
          if ((err as NodeJS.ErrnoException)?.code === "ENOENT") continue;
          result.errors += 1;
          continue;
        }
        if (!fileStat.isFile() || fileStat.isSymbolicLink() || !isContainedPath(outboxReal, filePath)) {
          result.skipped += 1;
          continue;
        }
        if (fileStat.size === 0 || fileStat.size > this.maxFileBytes) {
          result.skipped += 1;
          continue;
        }

        let rawBuf: Buffer;
        try {
          rawBuf = fs.readFileSync(filePath);
        } catch (err: unknown) {
          if ((err as NodeJS.ErrnoException)?.code === "ENOENT") continue;
          result.errors += 1;
          this.onError?.(`outbox read ${name}: ${err instanceof Error ? err.message : String(err)}`);
          continue;
        }

        // B4: re-verify size after read to guard TOCTOU growth
        if (rawBuf.length === 0 || rawBuf.length > this.maxFileBytes) {
          result.skipped += 1;
          continue;
        }

        const rawText = rawBuf.toString("utf8").replace(/^\uFEFF/, "");

        let parsed: unknown;
        try {
          parsed = JSON.parse(rawText);
        } catch {
          if (this.appendDeadLetter(name, "invalid JSON", rawText)) {
            try {
              fs.unlinkSync(filePath);
            } catch {
              // ignore
            }
            result.deadLettered += 1;
          } else {
            // B4: dead-letter write failed -> keep file on disk!
            result.errors += 1;
          }
          continue;
        }

        const normalized = normalizePluginOutboxEvent(parsed, this.hub, this.sendPaths, this.knownSecrets);
        if ("reason" in normalized) {
          if (this.appendDeadLetter(name, normalized.reason, rawText)) {
            try {
              fs.unlinkSync(filePath);
            } catch {
              // ignore
            }
            result.deadLettered += 1;
          } else {
            // B4: dead-letter write failed -> keep file on disk!
            result.errors += 1;
          }
          continue;
        }

        // Durable commit to SQLite FIRST (AC-23 invariant)
        try {
          const enq = this.spool.enqueueEvent({
            kind: "registry_event",
            dedupKey: normalized.dedupKey,
            payload: normalized.event,
            priority: 2,
            nowMs: this.nowMs(),
          });

          // Verify committed before touching disk file
          if (!this.spool.hasOutboundDedup(normalized.dedupKey)) {
            result.errors += 1;
            continue;
          }

          if (enq.inserted) result.ingested += 1;
          else result.duplicates += 1;

          // Optional test hook to simulate crash between SQLite commit and unlink
          this.beforeUnlink?.(filePath, normalized.dedupKey);

          try {
            fs.unlinkSync(filePath);
          } catch (unlinkErr: unknown) {
            if ((unlinkErr as NodeJS.ErrnoException)?.code !== "ENOENT") {
              result.errors += 1;
              this.onError?.(`outbox unlink ${name}: ${unlinkErr instanceof Error ? unlinkErr.message : String(unlinkErr)}`);
            }
          }
        } catch (err: unknown) {
          // Commit failed or simulated crash: leave outbox file intact on disk!
          result.errors += 1;
          this.onError?.(`outbox commit ${name}: ${err instanceof Error ? err.message : String(err)}`);
        }
      }

      if (result.ingested > 0) {
        this.onIngested?.(result.ingested);
      }
      return result;
    } finally {
      this.sweeping = false;
    }
  }
}
