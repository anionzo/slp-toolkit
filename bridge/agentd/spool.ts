import { Database } from "bun:sqlite";
import fs from "node:fs";
import path from "node:path";
import { sha256Hex } from "./redact.ts";
import {
  BACKOFF_STEPS_MS,
  DEFAULT_SPOOL_MAX_BYTES,
  type OutboundEventRow,
  type SpoolEnqueueInput,
  type SpoolEventKind,
  type SpoolPriority,
  type SpoolStats,
} from "./types.ts";

export interface SpoolOptions {
  dbPath: string;
  maxBytes?: number;
  nowMs?: () => number;
}

export interface ReportUploadRecord {
  dedupKey: string;
  path: string;
  size: number;
  sha256: string;
  uploadedAt?: number;
}

export function computeBackoffMs(attempt: number, randomFn: () => number = Math.random): number {
  const idx = Math.max(0, Math.min(BACKOFF_STEPS_MS.length - 1, Math.floor(attempt) - 1));
  const base = BACKOFF_STEPS_MS[idx];
  const jitterFactor = 0.8 + randomFn() * 0.4; // +/- 20%
  return Math.max(100, Math.round(base * jitterFactor));
}

function estimateRowBytes(payloadJson: string, dedupKey: string): number {
  return Buffer.byteLength(payloadJson, "utf8") + Buffer.byteLength(dedupKey, "utf8") + 128;
}

export class DurableSpool {
  readonly dbPath: string;
  readonly maxBytes: number;
  private readonly db: Database;
  private readonly nowMs: () => number;
  private closed = false;
  private approxTotalBytes = 0;
  private approxUnackedBytes = 0;
  private opsSinceCheckpoint = 0;

  constructor(options: SpoolOptions) {
    this.dbPath = options.dbPath;
    this.maxBytes = options.maxBytes ?? DEFAULT_SPOOL_MAX_BYTES;
    this.nowMs = options.nowMs ?? (() => Date.now());

    if (this.dbPath !== ":memory:") {
      fs.mkdirSync(path.dirname(this.dbPath), { recursive: true });
    }

    this.db = new Database(this.dbPath, { create: true, strict: false });
    // M2: enable incremental auto_vacuum before schema creation on new databases
    this.db.exec("PRAGMA auto_vacuum = INCREMENTAL;");
    this.db.exec("PRAGMA journal_mode = WAL;");
    this.db.exec("PRAGMA synchronous = FULL;");
    this.db.exec("PRAGMA busy_timeout = 5000;");
    this.initSchema();
    this.syncByteCounters();
  }

  private initSchema(): void {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS outbound_events (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        kind TEXT NOT NULL,
        dedup_key TEXT NOT NULL UNIQUE,
        payload_json TEXT NOT NULL,
        payload_sha256 TEXT NOT NULL,
        priority INTEGER NOT NULL DEFAULT 2,
        attempts INTEGER NOT NULL DEFAULT 0,
        next_attempt_at INTEGER NOT NULL DEFAULT 0,
        created_at INTEGER NOT NULL,
        acked_at INTEGER,
        corrupted INTEGER NOT NULL DEFAULT 0
      );

      CREATE TABLE IF NOT EXISTS cursors (
        source_key TEXT PRIMARY KEY,
        offset_value TEXT NOT NULL,
        updated_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS delivered_messages (
        message_id TEXT PRIMARY KEY,
        lease_token TEXT NOT NULL,
        delivered_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS report_uploads (
        dedup_key TEXT PRIMARY KEY,
        path TEXT NOT NULL,
        size INTEGER NOT NULL,
        sha256 TEXT NOT NULL,
        uploaded_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS spool_meta (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL,
        updated_at INTEGER NOT NULL
      );
    `);

    // Upgrade older spool DBs created before the `corrupted` quarantine column existed BEFORE creating indexes on it
    const cols = this.db.query("PRAGMA table_info(outbound_events)").all() as Array<{ name: string }>;
    if (!cols.some((c) => c.name === "corrupted")) {
      this.db.exec("ALTER TABLE outbound_events ADD COLUMN corrupted INTEGER NOT NULL DEFAULT 0;");
    }

    this.db.exec(`
      CREATE INDEX IF NOT EXISTS idx_outbound_events_ready
        ON outbound_events (acked_at, corrupted, kind, next_attempt_at, priority DESC, id ASC);

      CREATE INDEX IF NOT EXISTS idx_outbound_events_evict
        ON outbound_events (acked_at, priority ASC, created_at ASC, id ASC);
    `);
  }

  private syncByteCounters(): void {
    this.approxTotalBytes = this.computePayloadBytes();
    this.approxUnackedBytes = this.computeUnackedPayloadBytes();
  }

  private maybeCheckpoint(force = false): void {
    this.opsSinceCheckpoint += 1;
    if (!force && this.opsSinceCheckpoint < 200) return;
    this.opsSinceCheckpoint = 0;
    try {
      this.db.exec("PRAGMA incremental_vacuum(64);");
      this.db.exec("PRAGMA wal_checkpoint(PASSIVE);");
    } catch {
      // best-effort maintenance
    }
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    try {
      this.db.exec("PRAGMA wal_checkpoint(TRUNCATE);");
    } catch {
      // best effort on close
    }
    this.db.close(false);
  }

  isClosed(): boolean {
    return this.closed;
  }

  private insertOutboundRaw(input: SpoolEnqueueInput): { inserted: boolean; id: number | null; rowBytes: number } {
    const now = input.nowMs ?? this.nowMs();
    const payloadJson = JSON.stringify(input.payload);
    const payloadSha256 = sha256Hex(payloadJson);
    const priority: SpoolPriority = input.priority ?? 2;

    const stmt = this.db.query(
      `INSERT OR IGNORE INTO outbound_events
         (kind, dedup_key, payload_json, payload_sha256, priority, attempts, next_attempt_at, created_at, acked_at, corrupted)
       VALUES (?, ?, ?, ?, ?, 0, 0, ?, NULL, 0)`,
    );
    const result = stmt.run(input.kind, input.dedupKey, payloadJson, payloadSha256, priority, now);
    const inserted = Number(result.changes) > 0;
    const id = inserted ? Number(result.lastInsertRowid) : null;
    const rowBytes = inserted ? estimateRowBytes(payloadJson, input.dedupKey) : 0;
    return { inserted, id, rowBytes };
  }

  enqueueEvent(input: SpoolEnqueueInput): { inserted: boolean; id: number | null; degraded: boolean } {
    let outcome: { inserted: boolean; id: number | null; rowBytes: number } = {
      inserted: false,
      id: null,
      rowBytes: 0,
    };
    const tx = this.db.transaction(() => {
      outcome = this.insertOutboundRaw(input);
    });
    tx();

    if (outcome.inserted) {
      this.approxTotalBytes += outcome.rowBytes;
      this.approxUnackedBytes += outcome.rowBytes;
    }

    const now = input.nowMs ?? this.nowMs();
    // M2: avoid O(N^2) full-table SUM scan on every single insert when well below quota
    if (this.approxTotalBytes > this.maxBytes) {
      const quota = this.enforceQuota(now);
      return { inserted: outcome.inserted, id: outcome.id, degraded: quota.degraded };
    }
    return {
      inserted: outcome.inserted,
      id: outcome.id,
      degraded: this.getMeta("spool_degraded") === "1",
    };
  }

  enqueueEventsWithCursor(
    sourceKey: string,
    offsetValue: string,
    inputs: readonly SpoolEnqueueInput[],
    nowMs?: number,
  ): { insertedCount: number; duplicates: number; degraded: boolean } {
    const now = nowMs ?? this.nowMs();
    let insertedCount = 0;
    let duplicates = 0;
    let addedBytes = 0;

    const tx = this.db.transaction(() => {
      for (const item of inputs) {
        const res = this.insertOutboundRaw({ ...item, nowMs: item.nowMs ?? now });
        if (res.inserted) {
          insertedCount += 1;
          addedBytes += res.rowBytes;
        } else {
          duplicates += 1;
        }
      }
      this.db
        .query(
          `INSERT INTO cursors (source_key, offset_value, updated_at)
           VALUES (?, ?, ?)
           ON CONFLICT(source_key) DO UPDATE SET
             offset_value = excluded.offset_value,
             updated_at = excluded.updated_at`,
        )
        .run(sourceKey, offsetValue, now);
    });
    tx();

    this.approxTotalBytes += addedBytes;
    this.approxUnackedBytes += addedBytes;

    if (this.approxTotalBytes > this.maxBytes) {
      const quota = this.enforceQuota(now);
      return { insertedCount, duplicates, degraded: quota.degraded };
    }
    return {
      insertedCount,
      duplicates,
      degraded: this.getMeta("spool_degraded") === "1",
    };
  }

  enqueueReportWithUploadRecord(
    record: ReportUploadRecord,
    eventInput: SpoolEnqueueInput,
  ): { inserted: boolean; degraded: boolean } {
    const now = record.uploadedAt ?? eventInput.nowMs ?? this.nowMs();
    let inserted = false;
    let addedBytes = 0;

    const tx = this.db.transaction(() => {
      const existing = this.db
        .query("SELECT 1 FROM report_uploads WHERE dedup_key = ?")
        .get(record.dedupKey);
      if (existing) {
        inserted = false;
        return;
      }
      this.db
        .query(
          `INSERT INTO report_uploads (dedup_key, path, size, sha256, uploaded_at)
           VALUES (?, ?, ?, ?, ?)`,
        )
        .run(record.dedupKey, record.path, record.size, record.sha256, now);

      const ev = this.insertOutboundRaw({ ...eventInput, nowMs: now });
      inserted = ev.inserted;
      addedBytes = ev.rowBytes;
    });
    tx();

    this.approxTotalBytes += addedBytes;
    this.approxUnackedBytes += addedBytes;

    if (this.approxTotalBytes > this.maxBytes) {
      const quota = this.enforceQuota(now);
      return { inserted, degraded: quota.degraded };
    }
    return {
      inserted,
      degraded: this.getMeta("spool_degraded") === "1",
    };
  }

  hasOutboundDedup(dedupKey: string): boolean {
    const row = this.db
      .query("SELECT 1 FROM outbound_events WHERE dedup_key = ?")
      .get(dedupKey);
    return Boolean(row);
  }

  claimReadyEvents(kind: SpoolEventKind, limit: number, nowMs?: number): OutboundEventRow[] {
    const now = nowMs ?? this.nowMs();
    const rows = this.db
      .query(
        `SELECT id, kind, dedup_key, payload_json, payload_sha256, priority, attempts, next_attempt_at, created_at, acked_at
         FROM outbound_events
         WHERE acked_at IS NULL AND corrupted = 0 AND kind = ? AND next_attempt_at <= ?
         ORDER BY priority DESC, id ASC
         LIMIT ?`,
      )
      .all(kind, now, limit) as Array<{
        id: number;
        kind: SpoolEventKind;
        dedup_key: string;
        payload_json: string;
        payload_sha256: string;
        priority: SpoolPriority;
        attempts: number;
        next_attempt_at: number;
        created_at: number;
        acked_at: number | null;
      }>;

    const valid: OutboundEventRow[] = [];
    const corruptedIds: number[] = [];

    for (const r of rows) {
      if (sha256Hex(r.payload_json) !== r.payload_sha256) {
        corruptedIds.push(r.id);
        continue;
      }
      valid.push({
        id: r.id,
        kind: r.kind,
        dedupKey: r.dedup_key,
        payloadJson: r.payload_json,
        payloadSha256: r.payload_sha256,
        priority: r.priority,
        attempts: r.attempts,
        nextAttemptAt: r.next_attempt_at,
        createdAt: r.created_at,
        ackedAt: r.acked_at,
      });
    }

    // M2: quarantine checksum-corrupted rows immediately so they never loop forever
    if (corruptedIds.length > 0) {
      const tx = this.db.transaction(() => {
        const stmt = this.db.query("UPDATE outbound_events SET corrupted = 1 WHERE id = ?");
        for (const id of corruptedIds) stmt.run(id);
      });
      tx();
      this.setMeta("checksum_corruption_detected", "1", now);
      const prevQuarantined = Number(this.getMeta("quarantined_corrupt_count") || "0");
      this.setMeta("quarantined_corrupt_count", String(prevQuarantined + corruptedIds.length), now);
    }

    return valid;
  }

  markAcked(ids: readonly number[], nowMs?: number): number {
    if (ids.length === 0) return 0;
    const now = nowMs ?? this.nowMs();
    let changed = 0;
    const tx = this.db.transaction(() => {
      const stmt = this.db.query(
        "UPDATE outbound_events SET acked_at = ? WHERE id = ? AND acked_at IS NULL",
      );
      for (const id of ids) {
        const res = stmt.run(now, id);
        changed += Number(res.changes);
      }
    });
    tx();
    if (changed > 0) {
      this.approxUnackedBytes = this.computeUnackedPayloadBytes();
      this.maybeCheckpoint(false);
    }
    return changed;
  }

  markRetry(
    ids: readonly number[],
    nowMs?: number,
    randomFn: () => number = Math.random,
  ): void {
    if (ids.length === 0) return;
    const now = nowMs ?? this.nowMs();
    const tx = this.db.transaction(() => {
      const getStmt = this.db.query("SELECT attempts FROM outbound_events WHERE id = ?");
      const updStmt = this.db.query(
        "UPDATE outbound_events SET attempts = ?, next_attempt_at = ? WHERE id = ? AND acked_at IS NULL",
      );
      for (const id of ids) {
        const row = getStmt.get(id) as { attempts: number } | null;
        if (!row) continue;
        const nextAttempts = row.attempts + 1;
        const delayMs = computeBackoffMs(nextAttempts, randomFn);
        updStmt.run(nextAttempts, now + delayMs, id);
      }
    });
    tx();
  }

  getCursor(sourceKey: string): string | null {
    const row = this.db
      .query("SELECT offset_value FROM cursors WHERE source_key = ?")
      .get(sourceKey) as { offset_value: string } | null;
    return row ? row.offset_value : null;
  }

  setCursor(sourceKey: string, offsetValue: string, nowMs?: number): void {
    const now = nowMs ?? this.nowMs();
    this.db
      .query(
        `INSERT INTO cursors (source_key, offset_value, updated_at)
         VALUES (?, ?, ?)
         ON CONFLICT(source_key) DO UPDATE SET
           offset_value = excluded.offset_value,
           updated_at = excluded.updated_at`,
      )
      .run(sourceKey, offsetValue, now);
  }

  getAllCursors(): Record<string, string> {
    const rows = this.db
      .query("SELECT source_key, offset_value FROM cursors ORDER BY source_key ASC")
      .all() as Array<{ source_key: string; offset_value: string }>;
    const out: Record<string, string> = {};
    for (const r of rows) out[r.source_key] = r.offset_value;
    return out;
  }

  isDelivered(messageId: string): boolean {
    const row = this.db
      .query("SELECT 1 FROM delivered_messages WHERE message_id = ?")
      .get(messageId);
    return Boolean(row);
  }

  recordDelivered(messageId: string, leaseToken: string, nowMs?: number): boolean {
    const now = nowMs ?? this.nowMs();
    const res = this.db
      .query(
        `INSERT OR IGNORE INTO delivered_messages (message_id, lease_token, delivered_at)
         VALUES (?, ?, ?)`,
      )
      .run(messageId, leaseToken, now);
    return Number(res.changes) > 0;
  }

  hasReportUpload(dedupKey: string): boolean {
    const row = this.db
      .query("SELECT 1 FROM report_uploads WHERE dedup_key = ?")
      .get(dedupKey);
    return Boolean(row);
  }

  recordReportUpload(record: ReportUploadRecord): boolean {
    const now = record.uploadedAt ?? this.nowMs();
    const res = this.db
      .query(
        `INSERT OR IGNORE INTO report_uploads (dedup_key, path, size, sha256, uploaded_at)
         VALUES (?, ?, ?, ?, ?)`,
      )
      .run(record.dedupKey, record.path, record.size, record.sha256, now);
    return Number(res.changes) > 0;
  }

  private setMeta(key: string, value: string, nowMs?: number): void {
    const now = nowMs ?? this.nowMs();
    this.db
      .query(
        `INSERT INTO spool_meta (key, value, updated_at)
         VALUES (?, ?, ?)
         ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
      )
      .run(key, value, now);
  }

  private getMeta(key: string): string | null {
    const row = this.db
      .query("SELECT value FROM spool_meta WHERE key = ?")
      .get(key) as { value: string } | null;
    return row ? row.value : null;
  }

  private computePayloadBytes(): number {
    const row = this.db
      .query(
        `SELECT COALESCE(SUM(LENGTH(CAST(payload_json AS BLOB)) + LENGTH(CAST(dedup_key AS BLOB)) + 128), 0) AS total_bytes
         FROM outbound_events`,
      )
      .get() as { total_bytes: number } | null;
    return Number(row?.total_bytes ?? 0);
  }

  private computeUnackedPayloadBytes(): number {
    const row = this.db
      .query(
        `SELECT COALESCE(SUM(LENGTH(CAST(payload_json AS BLOB)) + LENGTH(CAST(dedup_key AS BLOB)) + 128), 0) AS total_bytes
         FROM outbound_events
         WHERE acked_at IS NULL AND corrupted = 0`,
      )
      .get() as { total_bytes: number } | null;
    return Number(row?.total_bytes ?? 0);
  }

  /**
   * Enforce the 100 MB (configurable) spool budget:
   * 1. Purge acked events first.
   * 2. If still over quota, evict oldest priority=1 then priority=2 unacked events.
   * 3. Never evict high-priority (priority=3) coordination events.
   * 4. Mark degraded=true when over quota or evictions occurred.
   */
  enforceQuota(nowMs?: number): { degraded: boolean; evicted: number; totalBytes: number } {
    const now = nowMs ?? this.nowMs();
    let totalBytes = this.computePayloadBytes();
    let evicted = 0;

    if (totalBytes <= this.maxBytes) {
      const unackedBytes = this.computeUnackedPayloadBytes();
      this.approxTotalBytes = totalBytes;
      this.approxUnackedBytes = unackedBytes;
      if (unackedBytes <= Math.floor(this.maxBytes * 0.8)) {
        this.setMeta("spool_degraded", "0", now);
      }
      return { degraded: this.getMeta("spool_degraded") === "1", evicted: 0, totalBytes };
    }

    // Step 1: purge already-acked and quarantined corrupted rows first
    const purgedAcked = this.db
      .query("DELETE FROM outbound_events WHERE acked_at IS NOT NULL OR corrupted = 1")
      .run();
    if (Number(purgedAcked.changes) > 0) {
      totalBytes = this.computePayloadBytes();
    }

    // Step 2: if still above quota, evict lowest-priority (1 then 2) unacked events oldest-first,
    // preserving priority=3 high-priority coordination events.
    if (totalBytes > this.maxBytes) {
      this.setMeta("spool_degraded", "1", now);
      for (const prio of [1, 2] as const) {
        while (totalBytes > this.maxBytes) {
          const victims = this.db
            .query(
              `SELECT id, LENGTH(CAST(payload_json AS BLOB)) + LENGTH(CAST(dedup_key AS BLOB)) + 128 AS sz
               FROM outbound_events
               WHERE acked_at IS NULL AND corrupted = 0 AND priority = ?
               ORDER BY created_at ASC, id ASC
               LIMIT 100`,
            )
            .all(prio) as Array<{ id: number; sz: number }>;

          if (victims.length === 0) break;

          const tx = this.db.transaction(() => {
            const del = this.db.query("DELETE FROM outbound_events WHERE id = ?");
            for (const v of victims) {
              del.run(v.id);
              totalBytes = Math.max(0, totalBytes - Number(v.sz));
              evicted += 1;
              if (totalBytes <= this.maxBytes) break;
            }
          });
          tx();
        }
        if (totalBytes <= this.maxBytes) break;
      }

      if (evicted > 0) {
        const prev = Number(this.getMeta("evicted_low_priority_count") || "0");
        this.setMeta("evicted_low_priority_count", String(prev + evicted), now);
      }
    }

    totalBytes = this.computePayloadBytes();
    this.approxTotalBytes = totalBytes;
    this.approxUnackedBytes = this.computeUnackedPayloadBytes();

    const stillOver = totalBytes > this.maxBytes;
    if (stillOver || evicted > 0) {
      this.setMeta("spool_degraded", "1", now);
    }

    if (evicted > 0 || Number(purgedAcked.changes) > 0) {
      this.maybeCheckpoint(true);
    }

    return { degraded: this.getMeta("spool_degraded") === "1", evicted, totalBytes };
  }

  pruneAckedOlderThan(cutoffMs: number): number {
    const res = this.db
      .query("DELETE FROM outbound_events WHERE acked_at IS NOT NULL AND acked_at < ?")
      .run(cutoffMs);
    const removed = Number(res.changes);
    if (removed > 0) {
      this.syncByteCounters();
      this.maybeCheckpoint(true);
    }
    return removed;
  }

  getStats(): SpoolStats {
    const agg = this.db
      .query(
        `SELECT COUNT(*) AS cnt,
                MIN(created_at) AS oldest_at,
                COALESCE(SUM(LENGTH(CAST(payload_json AS BLOB)) + LENGTH(CAST(dedup_key AS BLOB)) + 128), 0) AS bytes
         FROM outbound_events
         WHERE acked_at IS NULL AND corrupted = 0`,
      )
      .get() as { cnt: number; oldest_at: number | null; bytes: number };

    const degradedReasons: string[] = [];
    if (this.getMeta("spool_degraded") === "1" || Number(agg.bytes) > this.maxBytes) {
      degradedReasons.push("spool_quota_exceeded");
    }
    if (this.getMeta("checksum_corruption_detected") === "1") {
      degradedReasons.push("spool_checksum_corruption");
    }

    return {
      spoolBytes: Number(agg.bytes ?? 0),
      spoolCount: Number(agg.cnt ?? 0),
      spoolOldestAt: agg.oldest_at !== null ? new Date(agg.oldest_at).toISOString() : null,
      degraded: degradedReasons.length > 0,
      degradedReasons,
      cursors: this.getAllCursors(),
    };
  }
}
