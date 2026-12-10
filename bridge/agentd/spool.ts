import { Database } from "bun:sqlite";
import fs from "node:fs";
import path from "node:path";
import { sha256Hex } from "./redact.ts";
import {
  BACKOFF_STEPS_MS,
  DEFAULT_MIRROR_OPERATION_TIMEOUT_MS,
  DEFAULT_SPOOL_MAX_BYTES,
  type MirrorBindingRecord,
  type MirrorEntityType,
  type MirrorLocalState,
  type MirrorObjectRecord,
  type MirrorOperationKind,
  type MirrorServerSyncState,
  type OutboundEventRow,
  type SpoolEnqueueInput,
  type SpoolEventKind,
  type SpoolPriority,
  type SpoolStats,
} from "./types.ts";

export interface MirrorBindingUpsertInput {
  bindingId: number;
  projectKey: string;
  repoPath: string;
  knownsRoot: string;
  branch?: string;
  lastPulledRev?: number;
  currentRev?: number;
  nowMs?: number;
}

export interface MirrorBindingPatch {
  lastPulledRev?: number;
  currentRev?: number;
  lastPullAt?: number | null;
  lastPushAt?: number | null;
  lastReconcileAt?: number | null;
  lastError?: string | null;
  nowMs?: number;
}

export interface MirrorObjectUpsertInput {
  bindingId: number;
  knownsPath: string;
  objectId?: string | null;
  entityType: MirrorEntityType;
  entityId?: string | null;
  knownsId?: string | null;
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
  nowMs?: number;
}

export interface TimedOutMirrorOperation {
  bindingId: number;
  knownsPath: string;
  previousState: MirrorLocalState;
  lastOperation: MirrorOperationKind | null;
}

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

type OutboundEventDbRow = {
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
  dead_lettered_at: number | null;
  dead_letter_reason: string | null;
  last_error: string | null;
};

function mapOutboundEventRow(row: OutboundEventDbRow): OutboundEventRow {
  return {
    id: row.id,
    kind: row.kind,
    dedupKey: row.dedup_key,
    payloadJson: row.payload_json,
    payloadSha256: row.payload_sha256,
    priority: row.priority,
    attempts: row.attempts,
    nextAttemptAt: row.next_attempt_at,
    createdAt: row.created_at,
    ackedAt: row.acked_at,
    deadLetteredAt: row.dead_lettered_at,
    deadLetterReason: row.dead_letter_reason,
    lastError: row.last_error,
  };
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

      CREATE TABLE IF NOT EXISTS mirror_bindings (
        binding_id INTEGER PRIMARY KEY,
        project_key TEXT NOT NULL,
        repo_path TEXT NOT NULL,
        knowns_root TEXT NOT NULL,
        branch TEXT NOT NULL DEFAULT 'main',
        last_pulled_rev INTEGER NOT NULL DEFAULT 0,
        current_rev INTEGER NOT NULL DEFAULT 0,
        last_pull_at INTEGER,
        last_push_at INTEGER,
        last_reconcile_at INTEGER,
        last_error TEXT,
        updated_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS mirror_objects (
        binding_id INTEGER NOT NULL,
        knowns_path TEXT NOT NULL,
        object_id TEXT,
        entity_type TEXT NOT NULL CHECK (entity_type IN ('issue', 'document', 'memory', 'decision')),
        entity_id TEXT,
        knowns_id TEXT,
        local_state TEXT NOT NULL DEFAULT 'in_sync'
          CHECK (local_state IN ('in_sync', 'local_dirty', 'remote_dirty', 'pulling', 'pushing', 'error')),
        server_sync_state TEXT NOT NULL DEFAULT 'active'
          CHECK (server_sync_state IN ('active', 'conflicted', 'tombstoned')),
        db_rev INTEGER NOT NULL DEFAULT 0,
        base_db_rev INTEGER NOT NULL DEFAULT 0,
        file_hash TEXT NOT NULL DEFAULT '',
        frontmatter_hash TEXT NOT NULL DEFAULT '',
        base_file_hash TEXT NOT NULL DEFAULT '',
        last_operation TEXT CHECK (last_operation IS NULL OR last_operation IN ('pull', 'push', 'reconcile')),
        operation_started_at INTEGER,
        last_error TEXT,
        updated_at INTEGER NOT NULL,
        PRIMARY KEY (binding_id, knowns_path)
      );
    `);

    // Upgrade older spool DBs created before the `corrupted` quarantine column existed BEFORE creating indexes on it
    const cols = this.db.query("PRAGMA table_info(outbound_events)").all() as Array<{ name: string }>;
    if (!cols.some((c) => c.name === "corrupted")) {
      this.db.exec("ALTER TABLE outbound_events ADD COLUMN corrupted INTEGER NOT NULL DEFAULT 0;");
    }
    if (!cols.some((c) => c.name === "dead_lettered_at")) {
      this.db.exec("ALTER TABLE outbound_events ADD COLUMN dead_lettered_at INTEGER;");
    }
    if (!cols.some((c) => c.name === "dead_letter_reason")) {
      this.db.exec("ALTER TABLE outbound_events ADD COLUMN dead_letter_reason TEXT;");
    }
    if (!cols.some((c) => c.name === "last_error")) {
      this.db.exec("ALTER TABLE outbound_events ADD COLUMN last_error TEXT;");
    }

    // B1: Migrate mirror_objects.object_id from legacy INTEGER to TEXT (UUID string) without losing rows
    const mirrorCols = this.db.query("PRAGMA table_info(mirror_objects)").all() as Array<{
      name: string;
      type: string;
    }>;
    const objIdCol = mirrorCols.find((c) => c.name === "object_id");
    if (objIdCol && objIdCol.type.toUpperCase() !== "TEXT") {
      const migrate = this.db.transaction(() => {
        this.db.exec(`
          CREATE TABLE mirror_objects_v2 (
            binding_id INTEGER NOT NULL,
            knowns_path TEXT NOT NULL,
            object_id TEXT,
            entity_type TEXT NOT NULL CHECK (entity_type IN ('issue', 'document', 'memory', 'decision')),
            entity_id TEXT,
            knowns_id TEXT,
            local_state TEXT NOT NULL DEFAULT 'in_sync'
              CHECK (local_state IN ('in_sync', 'local_dirty', 'remote_dirty', 'pulling', 'pushing', 'error')),
            server_sync_state TEXT NOT NULL DEFAULT 'active'
              CHECK (server_sync_state IN ('active', 'conflicted', 'tombstoned')),
            db_rev INTEGER NOT NULL DEFAULT 0,
            base_db_rev INTEGER NOT NULL DEFAULT 0,
            file_hash TEXT NOT NULL DEFAULT '',
            frontmatter_hash TEXT NOT NULL DEFAULT '',
            base_file_hash TEXT NOT NULL DEFAULT '',
            last_operation TEXT CHECK (last_operation IS NULL OR last_operation IN ('pull', 'push', 'reconcile')),
            operation_started_at INTEGER,
            last_error TEXT,
            updated_at INTEGER NOT NULL,
            PRIMARY KEY (binding_id, knowns_path)
          );
          INSERT INTO mirror_objects_v2
            (binding_id, knowns_path, object_id, entity_type, entity_id, knowns_id,
             local_state, server_sync_state, db_rev, base_db_rev, file_hash, frontmatter_hash,
             base_file_hash, last_operation, operation_started_at, last_error, updated_at)
          SELECT
            binding_id, knowns_path,
            CASE WHEN object_id IS NULL THEN NULL ELSE CAST(object_id AS TEXT) END,
            entity_type, entity_id, knowns_id,
            local_state, server_sync_state, db_rev, base_db_rev, file_hash, frontmatter_hash,
            base_file_hash, last_operation, operation_started_at, last_error, updated_at
          FROM mirror_objects;
          DROP TABLE mirror_objects;
          ALTER TABLE mirror_objects_v2 RENAME TO mirror_objects;
        `);
      });
      migrate();
    }

    this.db.exec(`
      CREATE INDEX IF NOT EXISTS idx_outbound_events_ready
        ON outbound_events (acked_at, corrupted, kind, next_attempt_at, priority DESC, id ASC);

      CREATE INDEX IF NOT EXISTS idx_outbound_events_evict
        ON outbound_events (acked_at, priority ASC, created_at ASC, id ASC);

      CREATE INDEX IF NOT EXISTS idx_mirror_objects_inflight
        ON mirror_objects (local_state, operation_started_at);

      CREATE INDEX IF NOT EXISTS idx_mirror_objects_entity
        ON mirror_objects (binding_id, entity_type, entity_id);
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

  hasPendingEvents(kind: SpoolEventKind): boolean {
    const row = this.db
      .query(
        `SELECT 1 FROM outbound_events
         WHERE acked_at IS NULL AND corrupted = 0 AND dead_lettered_at IS NULL AND kind = ?
         LIMIT 1`,
      )
      .get(kind);
    return Boolean(row);
  }

  claimReadyEvents(kind: SpoolEventKind, limit: number, nowMs?: number): OutboundEventRow[] {
    const now = nowMs ?? this.nowMs();
    const rows = this.db
      .query(
        `SELECT id, kind, dedup_key, payload_json, payload_sha256, priority, attempts, next_attempt_at, created_at, acked_at, dead_lettered_at, dead_letter_reason, last_error
         FROM outbound_events
         WHERE acked_at IS NULL AND corrupted = 0 AND dead_lettered_at IS NULL AND kind = ? AND next_attempt_at <= ?
         ORDER BY priority DESC, id ASC
         LIMIT ?`,
      )
      .all(kind, now, limit) as OutboundEventDbRow[];

    const valid: OutboundEventRow[] = [];
    const corruptedIds: number[] = [];

    for (const r of rows) {
      if (sha256Hex(r.payload_json) !== r.payload_sha256) {
        corruptedIds.push(r.id);
        continue;
      }
      valid.push(mapOutboundEventRow(r));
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
    error: string | null = null,
  ): void {
    if (ids.length === 0) return;
    const now = nowMs ?? this.nowMs();
    const tx = this.db.transaction(() => {
      const getStmt = this.db.query("SELECT attempts FROM outbound_events WHERE id = ?");
      const updStmt = this.db.query(
        "UPDATE outbound_events SET attempts = ?, next_attempt_at = ?, last_error = ? WHERE id = ? AND acked_at IS NULL AND dead_lettered_at IS NULL",
      );
      for (const id of ids) {
        const row = getStmt.get(id) as { attempts: number } | null;
        if (!row) continue;
        const nextAttempts = row.attempts + 1;
        const delayMs = computeBackoffMs(nextAttempts, randomFn);
        updStmt.run(nextAttempts, now + delayMs, error, id);
      }
    });
    tx();
  }

  markDeadLetter(
    ids: readonly number[],
    reason: string,
    error: string | null,
    nowMs?: number,
  ): number {
    if (ids.length === 0) return 0;
    const now = nowMs ?? this.nowMs();
    let changed = 0;
    const tx = this.db.transaction(() => {
      const stmt = this.db.query(
        `UPDATE outbound_events
         SET attempts = attempts + 1,
             next_attempt_at = 0,
             dead_lettered_at = ?,
             dead_letter_reason = ?,
             last_error = ?
         WHERE id = ? AND acked_at IS NULL AND corrupted = 0 AND dead_lettered_at IS NULL`,
      );
      for (const id of ids) {
        changed += Number(stmt.run(now, reason, error, id).changes);
      }
    });
    tx();
    if (changed > 0) {
      this.approxUnackedBytes = this.computeUnackedPayloadBytes();
      this.maybeCheckpoint(false);
    }
    return changed;
  }

  listDeadLetterEvents(limit = 100): OutboundEventRow[] {
    const rows = this.db
      .query(
        `SELECT id, kind, dedup_key, payload_json, payload_sha256, priority, attempts, next_attempt_at, created_at, acked_at, dead_lettered_at, dead_letter_reason, last_error
         FROM outbound_events
         WHERE dead_lettered_at IS NOT NULL
         ORDER BY dead_lettered_at DESC, id DESC
         LIMIT ?`,
      )
      .all(limit) as OutboundEventDbRow[];

    return rows.map(mapOutboundEventRow);
  }

  requeueDeadLetters(ids: readonly number[]): number {
    if (ids.length === 0) return 0;
    let changed = 0;
    const tx = this.db.transaction(() => {
      const stmt = this.db.query(
        `UPDATE outbound_events
         SET attempts = 0,
             next_attempt_at = 0,
             dead_lettered_at = NULL,
             dead_letter_reason = NULL,
             last_error = NULL
         WHERE id = ? AND acked_at IS NULL AND dead_lettered_at IS NOT NULL`,
      );
      for (const id of ids) {
        changed += Number(stmt.run(id).changes);
      }
    });
    tx();
    if (changed > 0) {
      this.approxUnackedBytes = this.computeUnackedPayloadBytes();
    }
    return changed;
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
         WHERE acked_at IS NULL AND corrupted = 0 AND dead_lettered_at IS NULL`,
      )
      .get() as { total_bytes: number } | null;
    return Number(row?.total_bytes ?? 0);
  }

  /**
   * Enforce the 100 MB (configurable) spool budget:
   * 1. Purge acked events first.
   * 2. If still over quota, evict oldest priority=1 then priority=2 active events.
   * 3. Never evict high-priority (priority=3) coordination events or dead-letters.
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
               WHERE acked_at IS NULL AND corrupted = 0 AND dead_lettered_at IS NULL AND priority = ?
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
         WHERE acked_at IS NULL AND corrupted = 0 AND dead_lettered_at IS NULL`,
      )
      .get() as { cnt: number; oldest_at: number | null; bytes: number };

    const deadLetters = this.db
      .query(
        `SELECT COUNT(*) AS cnt,
                COALESCE(SUM(LENGTH(CAST(payload_json AS BLOB)) + LENGTH(CAST(dedup_key AS BLOB)) + 128), 0) AS bytes
         FROM outbound_events
         WHERE dead_lettered_at IS NOT NULL`,
      )
      .get() as { cnt: number; bytes: number };

    const degradedReasons: string[] = [];
    if (this.getMeta("spool_degraded") === "1" || Number(agg.bytes) > this.maxBytes) {
      degradedReasons.push("spool_quota_exceeded");
    }
    if (this.getMeta("checksum_corruption_detected") === "1") {
      degradedReasons.push("spool_checksum_corruption");
    }
    if (Number(deadLetters.cnt) > 0) {
      degradedReasons.push("spool_dead_letters");
    }

    return {
      spoolBytes: Number(agg.bytes ?? 0),
      spoolCount: Number(agg.cnt ?? 0),
      spoolOldestAt: agg.oldest_at !== null ? new Date(agg.oldest_at).toISOString() : null,
      spoolDeadLetterCount: Number(deadLetters.cnt ?? 0),
      spoolDeadLetterBytes: Number(deadLetters.bytes ?? 0),
      degraded: degradedReasons.length > 0,
      degradedReasons,
      cursors: this.getAllCursors(),
    };
  }

  runMirrorTransaction<T>(fn: () => T): T {
    let result!: T;
    const tx = this.db.transaction(() => {
      result = fn();
    });
    tx();
    return result;
  }

  private mapMirrorBindingRow(row: {
    binding_id: number;
    project_key: string;
    repo_path: string;
    knowns_root: string;
    branch: string;
    last_pulled_rev: number;
    current_rev: number;
    last_pull_at: number | null;
    last_push_at: number | null;
    last_reconcile_at: number | null;
    last_error: string | null;
    updated_at: number;
  }): MirrorBindingRecord {
    return {
      bindingId: Number(row.binding_id),
      projectKey: row.project_key,
      repoPath: row.repo_path,
      knownsRoot: row.knowns_root,
      branch: row.branch,
      lastPulledRev: Number(row.last_pulled_rev),
      currentRev: Number(row.current_rev),
      lastPullAt: row.last_pull_at !== null ? Number(row.last_pull_at) : null,
      lastPushAt: row.last_push_at !== null ? Number(row.last_push_at) : null,
      lastReconcileAt: row.last_reconcile_at !== null ? Number(row.last_reconcile_at) : null,
      lastError: row.last_error,
      updatedAt: Number(row.updated_at),
    };
  }

  private mapMirrorObjectRow(row: {
    binding_id: number;
    knowns_path: string;
    object_id: string | number | null;
    entity_type: MirrorEntityType;
    entity_id: string | null;
    knowns_id: string | null;
    local_state: MirrorLocalState;
    server_sync_state: MirrorServerSyncState;
    db_rev: number;
    base_db_rev: number;
    file_hash: string;
    frontmatter_hash: string;
    base_file_hash: string;
    last_operation: MirrorOperationKind | null;
    operation_started_at: number | null;
    last_error: string | null;
    updated_at: number;
  }): MirrorObjectRecord {
    return {
      bindingId: Number(row.binding_id),
      knownsPath: row.knowns_path,
      objectId: row.object_id != null ? String(row.object_id) : null,
      entityType: row.entity_type,
      entityId: row.entity_id,
      knownsId: row.knowns_id,
      localState: row.local_state,
      serverSyncState: row.server_sync_state,
      dbRev: Number(row.db_rev),
      baseDbRev: Number(row.base_db_rev),
      fileHash: row.file_hash,
      frontmatterHash: row.frontmatter_hash,
      baseFileHash: row.base_file_hash,
      lastOperation: row.last_operation,
      operationStartedAt: row.operation_started_at !== null ? Number(row.operation_started_at) : null,
      lastError: row.last_error,
      updatedAt: Number(row.updated_at),
    };
  }

  upsertMirrorBinding(input: MirrorBindingUpsertInput): MirrorBindingRecord {
    const now = input.nowMs ?? this.nowMs();
    const branch = input.branch?.trim() || "main";
    const lastPulledRev = input.lastPulledRev ?? 0;
    const currentRev = input.currentRev ?? 0;

    this.db
      .query(
        `INSERT INTO mirror_bindings
           (binding_id, project_key, repo_path, knowns_root, branch, last_pulled_rev, current_rev, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(binding_id) DO UPDATE SET
           project_key = excluded.project_key,
           repo_path = excluded.repo_path,
           knowns_root = excluded.knowns_root,
           branch = excluded.branch,
           last_pulled_rev = MAX(mirror_bindings.last_pulled_rev, excluded.last_pulled_rev),
           current_rev = MAX(mirror_bindings.current_rev, excluded.current_rev),
           updated_at = excluded.updated_at`,
      )
      .run(
        input.bindingId,
        input.projectKey,
        input.repoPath,
        input.knownsRoot,
        branch,
        lastPulledRev,
        currentRev,
        now,
      );

    return this.getMirrorBinding(input.bindingId)!;
  }

  getMirrorBinding(bindingId: number): MirrorBindingRecord | null {
    const row = this.db
      .query(
        `SELECT binding_id, project_key, repo_path, knowns_root, branch, last_pulled_rev, current_rev,
                last_pull_at, last_push_at, last_reconcile_at, last_error, updated_at
         FROM mirror_bindings
         WHERE binding_id = ?`,
      )
      .get(bindingId) as Parameters<DurableSpool["mapMirrorBindingRow"]>[0] | null;
    return row ? this.mapMirrorBindingRow(row) : null;
  }

  listMirrorBindings(): MirrorBindingRecord[] {
    const rows = this.db
      .query(
        `SELECT binding_id, project_key, repo_path, knowns_root, branch, last_pulled_rev, current_rev,
                last_pull_at, last_push_at, last_reconcile_at, last_error, updated_at
         FROM mirror_bindings
         ORDER BY binding_id ASC`,
      )
      .all() as Array<Parameters<DurableSpool["mapMirrorBindingRow"]>[0]>;
    return rows.map((r) => this.mapMirrorBindingRow(r));
  }

  updateMirrorBindingSync(bindingId: number, patch: MirrorBindingPatch): void {
    const existing = this.getMirrorBinding(bindingId);
    if (!existing) return;
    const now = patch.nowMs ?? this.nowMs();
    const lastPulledRev = patch.lastPulledRev !== undefined ? patch.lastPulledRev : existing.lastPulledRev;
    const currentRev = patch.currentRev !== undefined ? patch.currentRev : existing.currentRev;
    const lastPullAt = patch.lastPullAt !== undefined ? patch.lastPullAt : existing.lastPullAt;
    const lastPushAt = patch.lastPushAt !== undefined ? patch.lastPushAt : existing.lastPushAt;
    const lastReconcileAt =
      patch.lastReconcileAt !== undefined ? patch.lastReconcileAt : existing.lastReconcileAt;
    const lastError = patch.lastError !== undefined ? patch.lastError : existing.lastError;

    this.db
      .query(
        `UPDATE mirror_bindings
         SET last_pulled_rev = ?,
             current_rev = ?,
             last_pull_at = ?,
             last_push_at = ?,
             last_reconcile_at = ?,
             last_error = ?,
             updated_at = ?
         WHERE binding_id = ?`,
      )
      .run(
        lastPulledRev,
        currentRev,
        lastPullAt,
        lastPushAt,
        lastReconcileAt,
        lastError,
        now,
        bindingId,
      );
  }

  getMirrorObject(bindingId: number, knownsPath: string): MirrorObjectRecord | null {
    const row = this.db
      .query(
        `SELECT binding_id, knowns_path, object_id, entity_type, entity_id, knowns_id,
                local_state, server_sync_state, db_rev, base_db_rev, file_hash, frontmatter_hash,
                base_file_hash, last_operation, operation_started_at, last_error, updated_at
         FROM mirror_objects
         WHERE binding_id = ? AND knowns_path = ?`,
      )
      .get(bindingId, knownsPath) as Parameters<DurableSpool["mapMirrorObjectRow"]>[0] | null;
    return row ? this.mapMirrorObjectRow(row) : null;
  }

  findMirrorObjectByEntity(
    bindingId: number,
    entityType: MirrorEntityType,
    entityId: string,
  ): MirrorObjectRecord | null {
    const row = this.db
      .query(
        `SELECT binding_id, knowns_path, object_id, entity_type, entity_id, knowns_id,
                local_state, server_sync_state, db_rev, base_db_rev, file_hash, frontmatter_hash,
                base_file_hash, last_operation, operation_started_at, last_error, updated_at
         FROM mirror_objects
         WHERE binding_id = ? AND entity_type = ? AND entity_id = ?
         LIMIT 1`,
      )
      .get(bindingId, entityType, entityId) as Parameters<DurableSpool["mapMirrorObjectRow"]>[0] | null;
    return row ? this.mapMirrorObjectRow(row) : null;
  }

  listMirrorObjects(bindingId: number): MirrorObjectRecord[] {
    const rows = this.db
      .query(
        `SELECT binding_id, knowns_path, object_id, entity_type, entity_id, knowns_id,
                local_state, server_sync_state, db_rev, base_db_rev, file_hash, frontmatter_hash,
                base_file_hash, last_operation, operation_started_at, last_error, updated_at
         FROM mirror_objects
         WHERE binding_id = ?
         ORDER BY knowns_path ASC`,
      )
      .all(bindingId) as Array<Parameters<DurableSpool["mapMirrorObjectRow"]>[0]>;
    return rows.map((r) => this.mapMirrorObjectRow(r));
  }

  upsertMirrorObject(input: MirrorObjectUpsertInput): MirrorObjectRecord {
    const now = input.nowMs ?? this.nowMs();
    this.db
      .query(
        `INSERT INTO mirror_objects
           (binding_id, knowns_path, object_id, entity_type, entity_id, knowns_id,
            local_state, server_sync_state, db_rev, base_db_rev, file_hash, frontmatter_hash,
            base_file_hash, last_operation, operation_started_at, last_error, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(binding_id, knowns_path) DO UPDATE SET
           object_id = excluded.object_id,
           entity_type = excluded.entity_type,
           entity_id = excluded.entity_id,
           knowns_id = excluded.knowns_id,
           local_state = excluded.local_state,
           server_sync_state = excluded.server_sync_state,
           db_rev = excluded.db_rev,
           base_db_rev = excluded.base_db_rev,
           file_hash = excluded.file_hash,
           frontmatter_hash = excluded.frontmatter_hash,
           base_file_hash = excluded.base_file_hash,
           last_operation = excluded.last_operation,
           operation_started_at = excluded.operation_started_at,
           last_error = excluded.last_error,
           updated_at = excluded.updated_at`,
      )
      .run(
        input.bindingId,
        input.knownsPath,
        input.objectId != null ? String(input.objectId) : null,
        input.entityType,
        input.entityId ?? null,
        input.knownsId ?? null,
        input.localState,
        input.serverSyncState,
        input.dbRev,
        input.baseDbRev,
        input.fileHash,
        input.frontmatterHash,
        input.baseFileHash,
        input.lastOperation,
        input.operationStartedAt,
        input.lastError,
        now,
      );

    return this.getMirrorObject(input.bindingId, input.knownsPath)!;
  }

  deleteMirrorObject(bindingId: number, knownsPath: string): boolean {
    const res = this.db
      .query("DELETE FROM mirror_objects WHERE binding_id = ? AND knowns_path = ?")
      .run(bindingId, knownsPath);
    return Number(res.changes) > 0;
  }

  recoverTimedOutMirrorOperations(
    timeoutMs: number = DEFAULT_MIRROR_OPERATION_TIMEOUT_MS,
    nowMs?: number,
  ): TimedOutMirrorOperation[] {
    const now = nowMs ?? this.nowMs();
    const threshold = Math.max(0, timeoutMs);
    const stuck = this.db
      .query(
        `SELECT binding_id, knowns_path, local_state, last_operation
         FROM mirror_objects
         WHERE local_state IN ('pulling', 'pushing')
           AND (operation_started_at IS NULL OR (? - operation_started_at) >= ?)`,
      )
      .all(now, threshold) as Array<{
        binding_id: number;
        knowns_path: string;
        local_state: MirrorLocalState;
        last_operation: MirrorOperationKind | null;
      }>;

    if (stuck.length === 0) return [];

    const recovered: TimedOutMirrorOperation[] = [];
    const tx = this.db.transaction(() => {
      const upd = this.db.query(
        `UPDATE mirror_objects
         SET local_state = 'error',
             operation_started_at = NULL,
             last_error = 'operation_timeout_120s',
             updated_at = ?
         WHERE binding_id = ? AND knowns_path = ? AND local_state IN ('pulling', 'pushing')`,
      );
      for (const row of stuck) {
        const res = upd.run(now, row.binding_id, row.knowns_path);
        if (Number(res.changes) > 0) {
          recovered.push({
            bindingId: Number(row.binding_id),
            knownsPath: row.knowns_path,
            previousState: row.local_state,
            lastOperation: row.last_operation,
          });
        }
      }
    });
    tx();
    return recovered;
  }
}
