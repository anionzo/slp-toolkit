import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { CloudClient, type FetchFn } from "../cloudClient.ts";
import { loadAgentdConfig, parseCliArgs } from "../index.ts";
import {
  computeCanonicalHashes,
  entityTypeFromKnownsPath,
  formatCanonicalFrontmatter,
  parseFrontmatterFields,
  MirrorEngine,
  MirrorSecurityError,
  MirrorStateError,
  normalizeCanonicalContent,
  readSafeMirrorFile,
  resolveSafeMirrorTarget,
  transitionMirrorLocalState,
  validateKnownsPath,
  validateKnownsRoot,
  validateMirrorContentBytes,
  type MirrorLocalEvent,
} from "../mirror.ts";
import { sha256Hex } from "../redact.ts";
import { DurableSpool } from "../spool.ts";
import { AgentdSupervisor, readHealthSnapshot } from "../supervisor.ts";
import type {
  AgentdConfig,
  HeartbeatPayload,
  HubIdentity,
  MirrorLocalState,
  MirrorPullItemDto,
  MirrorPullResponseDto,
  MirrorPushChangeDto,
  MirrorPushResponseDto,
} from "../types.ts";

const HUB: HubIdentity = {
  hubId: "dddddddd-dddd-4ddd-8ddd-dddddddddddd",
  name: "mirror-hub",
  host: "mirror-host",
  os: "linux",
};

function expectThrowsClass<E extends Error>(
  fn: () => unknown,
  Ctor: new (...args: never[]) => E,
): E {
  let caught: unknown = null;
  try {
    fn();
  } catch (err) {
    caught = err;
  }
  expect(caught instanceof Ctor).toBe(true);
  return caught as E;
}

function makeTempDirs(prefix: string): {
  baseDir: string;
  slpHome: string;
  repoDir: string;
  knownsRoot: string;
  cleanup: () => void;
} {
  const baseDir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  const slpHome = path.join(baseDir, "slp-home");
  const repoDir = path.join(baseDir, "repo");
  const knownsRoot = path.join(repoDir, ".knowns");
  fs.mkdirSync(slpHome, { recursive: true });
  fs.mkdirSync(repoDir, { recursive: true });
  return {
    baseDir,
    slpHome,
    repoDir,
    knownsRoot,
    cleanup: () => fs.rmSync(baseDir, { recursive: true, force: true }),
  };
}

function makeCloudClient(fetchFn: FetchFn): CloudClient {
  return new CloudClient({
    apiUrl: "http://mirror.local",
    teamId: "1",
    hubId: HUB.hubId,
    apiKey: "itsap_mirror_test_secret_1234",
    fetchFn,
  });
}

function makeAgentdConfig(slpHome: string, apiUrl: string, extra: Partial<AgentdConfig> = {}): AgentdConfig {
  return {
    slpHome,
    apiUrl,
    teamId: "1",
    hubId: HUB.hubId,
    apiKey: "itsap_mirror_sup_secret_1234",
    keyEnv: "ITSAPLAN_API_KEY",
    sendPaths: true,
    paseoWsUrl: "ws://127.0.0.1:1/ws",
    paseoBin: "paseo",
    slpScript: "slp.sh",
    reportPattern: "*-report.md",
    syncScopes: ["slpInbox:1"],
    pollIntervalMs: 5000,
    sweepIntervalMs: 5000,
    heartbeatIntervalMs: 5000,
    spoolMaxBytes: 100 * 1024 * 1024,
    rssWarnBytes: 100 * 1024 * 1024,
    rssWarnDurationMs: 5 * 60 * 1000,
    maxReportBytes: 256 * 1024,
    issueSessionTokens: false,
    enableFsWatch: false,
    enableWs: false,
    ...extra,
  };
}

describe("SQLite schema migration & canonical hashing (AC-1)", () => {
  test("creates mirror_bindings and mirror_objects idempotently on legacy SLPI-3 spool DB", () => {
    const { slpHome, repoDir, knownsRoot, cleanup } = makeTempDirs("slp-mirror-schema-");
    const dbPath = path.join(slpHome, "agentd", "spool.db");
    fs.mkdirSync(path.dirname(dbPath), { recursive: true });

    try {
      // Simulate a legacy SLPI-3 database before mirror tables existed
      const legacy = new Database(dbPath, { create: true });
      legacy.exec(`
        CREATE TABLE outbound_events (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          kind TEXT NOT NULL,
          dedup_key TEXT NOT NULL UNIQUE,
          payload_json TEXT NOT NULL,
          payload_sha256 TEXT NOT NULL,
          priority INTEGER NOT NULL DEFAULT 2,
          attempts INTEGER NOT NULL DEFAULT 0,
          next_attempt_at INTEGER NOT NULL DEFAULT 0,
          created_at INTEGER NOT NULL,
          acked_at INTEGER
        );
        CREATE TABLE cursors (
          source_key TEXT PRIMARY KEY,
          offset_value TEXT NOT NULL,
          updated_at INTEGER NOT NULL
        );
        CREATE TABLE delivered_messages (
          message_id TEXT PRIMARY KEY,
          lease_token TEXT NOT NULL,
          delivered_at INTEGER NOT NULL
        );
        CREATE TABLE report_uploads (
          dedup_key TEXT PRIMARY KEY,
          path TEXT NOT NULL,
          size INTEGER NOT NULL,
          sha256 TEXT NOT NULL,
          uploaded_at INTEGER NOT NULL
        );
        CREATE TABLE spool_meta (
          key TEXT PRIMARY KEY,
          value TEXT NOT NULL,
          updated_at INTEGER NOT NULL
        );
      `);
      const payload = JSON.stringify({ event: "status", agentId: "legacy-1" });
      legacy
        .query(
          `INSERT INTO outbound_events (kind, dedup_key, payload_json, payload_sha256, priority, attempts, next_attempt_at, created_at)
           VALUES ('registry_event', 'legacy-k1', ?, ?, 2, 0, 0, 1000)`,
        )
        .run(payload, sha256Hex(payload));
      legacy
        .query("INSERT INTO cursors (source_key, offset_value, updated_at) VALUES ('sessions:demo', '42', 1000)")
        .run();
      legacy.close();

      // Open with DurableSpool (first upgrade)
      const spool1 = new DurableSpool({ dbPath });
      expect(spool1.getCursor("sessions:demo")).toBe("42");
      expect(spool1.claimReadyEvents("registry_event", 10, 2000).length).toBe(1);

      const binding = spool1.upsertMirrorBinding({
        bindingId: 5,
        projectKey: "ITSAP",
        repoPath: repoDir,
        knownsRoot,
        branch: "main",
      });
      expect(binding.bindingId).toBe(5);
      expect(binding.lastPulledRev).toBe(0);
      spool1.close();

      // Reopen a second time to verify idempotency and persistence
      const spool2 = new DurableSpool({ dbPath });
      expect(spool2.getMirrorBinding(5)?.projectKey).toBe("ITSAP");
      expect(spool2.getCursor("sessions:demo")).toBe("42");
      spool2.close();

      // SQLite CHECK constraint rejects invalid local_state at DB boundary
      const checkDb = new Database(dbPath);
      expect(() =>
        checkDb
          .query(
            `INSERT INTO mirror_objects (binding_id, knowns_path, entity_type, local_state, server_sync_state, updated_at)
             VALUES (5, 'tasks/bad.md', 'issue', 'invalid_state', 'active', 1000)`,
          )
          .run(),
      ).toThrow();
      checkDb.close();
    } finally {
      cleanup();
    }
  });

  test("canonical hashing normalizes CRLF/CR/trailing LF, sorts frontmatter keys, and matches API serializer.ts", () => {
    const crlf = "---\r\ntitle: Demo\r\nid: T-1\r\n---\r\nLine 1\r\nLine 2";
    const lf = "---\ntitle: Demo\nid: T-1\n---\nLine 1\nLine 2\n";
    const cr = "---\rtitle: Demo\rid: T-1\r---\rLine 1\rLine 2";
    const sorted = "---\nid: \"T-1\"\ntitle: \"Demo\"\n---\nLine 1\nLine 2\n";

    const h1 = computeCanonicalHashes(crlf);
    const h2 = computeCanonicalHashes(lf);
    const h3 = computeCanonicalHashes(cr);
    const hSorted = computeCanonicalHashes(sorted);

    expect(h1.canonicalContent).toBe(lf);
    expect(h1.fileHash).toBe(h2.fileHash);
    expect(h3.fileHash).toBe(h2.fileHash);
    expect(h1.frontmatterHash).toBe(sha256Hex('id: "T-1"\ntitle: "Demo"'));
    expect(h2.frontmatterHash).toBe(h1.frontmatterHash);
    expect(hSorted.frontmatterHash).toBe(h1.frontmatterHash);

    const noFm = computeCanonicalHashes("# Just markdown\nbody");
    expect(noFm.frontmatterHash).toBe(sha256Hex(""));
    expect(normalizeCanonicalContent("")).toBe("\n");

    expect(entityTypeFromKnownsPath("tasks/T-1.md")).toBe("issue");
    expect(entityTypeFromKnownsPath("docs/spec.md")).toBe("document");
    expect(entityTypeFromKnownsPath("memory/m-1.md")).toBe("memory");
    expect(entityTypeFromKnownsPath("decisions/d-1.md")).toBe("decision");
  });

  test("parses legacy YAML block sequences, flow scalar arrays and comments with canonical round-trip", () => {
    const raw = [
      "---",
      "tags:",
      "  - word",
      "  - source-profiling",
      "  - report-export",
      "  - 260828",
      'flow: [one, "two, too", \'three\', 4, false, null]',
      'json: [{"ref":"doc:one","kind":"document"}]',
      'hashFlow: ["a # b"]',
      'hashMeta: {"reason":"bad # reason"}',
      'hashSources: [{"ref":"docs/a # b.md"}]',
      "createdAt: '2026-09-06T07:15:00Z'",
      "sqEscaped: 'it''s'",
      "sqFlowComma: ['a,b', 'c''d,e']",
      "scalar: plain value # trailing comment",
      'quoted: "A # B" # trailing comment',
      "emptyFlow: []",
      "emptyBlock:",
      "commentedBlock: # trailing comment",
      "  - alpha",
      "blockNested:",
      "  - [unsupported]",
      "nested: [[unsupported]]",
      "nestedSeq:",
      "  -",
      "    - child",
      "continuationSeq:",
      "  - a",
      "  continuation",
      "afterNested: survives",
      "brokenFlow: [unclosed, 'x'",
      'brokenQuote: "unclosed',
      "---",
      "",
      "Body",
    ].join("\n");

    const fields = parseFrontmatterFields(raw);
    expect(fields).toEqual({
      tags: ["word", "source-profiling", "report-export", 260828],
      flow: ["one", "two, too", "three", 4, false, null],
      json: [{ ref: "doc:one", kind: "document" }],
      hashFlow: ["a # b"],
      hashMeta: { reason: "bad # reason" },
      hashSources: [{ ref: "docs/a # b.md" }],
      createdAt: "2026-09-06T07:15:00Z",
      sqEscaped: "it's",
      sqFlowComma: ["a,b", "c'd,e"],
      scalar: "plain value",
      quoted: "A # B",
      emptyFlow: [],
      emptyBlock: null,
      commentedBlock: ["alpha"],
      blockNested: ["[unsupported]"],
      nested: "[[unsupported]]",
      nestedSeq: null,
      continuationSeq: null,
      afterNested: "survives",
      brokenFlow: "[unclosed, 'x'",
      brokenQuote: '"unclosed',
    });

    const canonicalFm = formatCanonicalFrontmatter(fields);
    const canonical = `---\n${canonicalFm}\n---\n\nBody\n`;
    const roundTrip = parseFrontmatterFields(canonical);
    expect(roundTrip).toEqual(fields);
    expect(computeCanonicalHashes(canonical).frontmatterHash).toBe(sha256Hex(canonicalFm));
  });
});

describe("Local Mirror State Machine & 120s Timeout Recovery (AC-2, Invariant 7)", () => {
  test("allows valid transitions and rejects every forbidden transition", () => {
    // Valid transitions
    expect(transitionMirrorLocalState("in_sync", { type: "remote_rev_changed" })).toBe("remote_dirty");
    expect(transitionMirrorLocalState("in_sync", { type: "local_changed" })).toBe("local_dirty");
    expect(transitionMirrorLocalState("remote_dirty", { type: "begin_pull" })).toBe("pulling");
    expect(
      transitionMirrorLocalState("pulling", {
        type: "pull_completed",
        fileWriteOk: true,
        pullAckOk: true,
      }),
    ).toBe("in_sync");
    expect(transitionMirrorLocalState("pulling", { type: "operation_failed", reason: "EIO" })).toBe("error");
    expect(transitionMirrorLocalState("pulling", { type: "operation_timeout" })).toBe("error");
    expect(transitionMirrorLocalState("local_dirty", { type: "begin_push" })).toBe("pushing");
    expect(transitionMirrorLocalState("pushing", { type: "push_acked", serverAckOk: true })).toBe("in_sync");
    expect(transitionMirrorLocalState("pushing", { type: "push_conflict" })).toBe("local_dirty");
    expect(transitionMirrorLocalState("pushing", { type: "operation_failed", reason: "503" })).toBe("error");
    expect(transitionMirrorLocalState("pushing", { type: "operation_timeout" })).toBe("error");
    expect(transitionMirrorLocalState("remote_dirty", { type: "local_changed" })).toBe("local_dirty");
    expect(transitionMirrorLocalState("local_dirty", { type: "remote_rev_changed" })).toBe("local_dirty");
    expect(transitionMirrorLocalState("local_dirty", { type: "begin_pull", localBackupSaved: true })).toBe("pulling");
    expect(transitionMirrorLocalState("error", { type: "retry_pull", lastOperation: "pull" })).toBe("pulling");
    expect(transitionMirrorLocalState("error", { type: "retry_push", lastOperation: "push" })).toBe("pushing");

    // Forbidden transitions
    const forbidden: Array<[MirrorLocalState, MirrorLocalEvent]> = [
      // pushing -> in_sync without server ack
      ["pushing", { type: "push_acked", serverAckOk: false }],
      // pulling -> in_sync without file write or pull/ack
      ["pulling", { type: "pull_completed", fileWriteOk: false, pullAckOk: true }],
      ["pulling", { type: "pull_completed", fileWriteOk: true, pullAckOk: false }],
      ["pulling", { type: "pull_completed", fileWriteOk: false, pullAckOk: false }],
      // local_dirty -> pulling without preserving local backup first
      ["local_dirty", { type: "begin_pull" }],
      ["local_dirty", { type: "begin_pull", localBackupSaved: false }],
      // Invariant 7: overlapping pulling/pushing operations
      ["pulling", { type: "begin_pull" }],
      ["pulling", { type: "begin_push" }],
      ["pushing", { type: "begin_push" }],
      ["pushing", { type: "begin_pull", localBackupSaved: true }],
      // Bypassing pulling/pushing directly to in_sync
      ["in_sync", { type: "push_acked", serverAckOk: true }],
      ["local_dirty", { type: "push_acked", serverAckOk: true }],
      ["remote_dirty", { type: "pull_completed", fileWriteOk: true, pullAckOk: true }],
      // Wrong retry operation from error
      ["error", { type: "retry_push", lastOperation: "pull" }],
      ["error", { type: "retry_pull", lastOperation: "push" }],
    ];

    for (const [state, ev] of forbidden) {
      expectThrowsClass(() => transitionMirrorLocalState(state, ev), MirrorStateError);
    }
  });

  test("recovers timed-out pulling/pushing objects after 120s (no sleep) and on daemon restart", async () => {
    const { slpHome, repoDir, knownsRoot, cleanup } = makeTempDirs("slp-mirror-timeout-");
    let fakeNow = 1_700_000_000_000;
    const dbPath = path.join(slpHome, "agentd", "spool.db");

    try {
      const spool = new DurableSpool({ dbPath, nowMs: () => fakeNow });
      const client = makeCloudClient(async () => Response.json({ ok: true }));
      const engine = new MirrorEngine({
        slpHome,
        spool,
        cloudClient: client,
        operationTimeoutMs: 120_000,
        nowMs: () => fakeNow,
      });

      engine.registerBinding({
        bindingId: 1,
        projectKey: "ITSAP",
        repoPath: repoDir,
        knownsRoot,
      });

      // Seed two in-flight operations started at t = fakeNow
      spool.upsertMirrorObject({
        bindingId: 1,
        knownsPath: "tasks/T-1.md",
        entityType: "issue",
        entityId: "101",
        knownsId: "T-1",
        localState: "pulling",
        serverSyncState: "active",
        dbRev: 2,
        baseDbRev: 1,
        fileHash: "",
        frontmatterHash: "",
        baseFileHash: "",
        lastOperation: "pull",
        operationStartedAt: fakeNow,
        lastError: null,
        nowMs: fakeNow,
      });

      spool.upsertMirrorObject({
        bindingId: 1,
        knownsPath: "docs/spec.md",
        entityType: "document",
        entityId: "202",
        knownsId: "spec",
        localState: "pushing",
        serverSyncState: "active",
        dbRev: 1,
        baseDbRev: 1,
        fileHash: "abc",
        frontmatterHash: "def",
        baseFileHash: "old",
        lastOperation: "push",
        operationStartedAt: fakeNow,
        lastError: null,
        nowMs: fakeNow,
      });

      // Just before 120s boundary -> must NOT recover yet
      fakeNow += 119_999;
      expect(engine.recoverTimedOutOperations()).toEqual([]);
      expect(spool.getMirrorObject(1, "tasks/T-1.md")?.localState).toBe("pulling");
      expect(spool.getMirrorObject(1, "docs/spec.md")?.localState).toBe("pushing");

      // At exactly 120_000 ms -> BOTH transition to error with last_error = 'operation_timeout_120s'
      fakeNow += 1;
      const recovered = engine.recoverTimedOutOperations();
      expect(recovered.length).toBe(2);

      const t1 = spool.getMirrorObject(1, "tasks/T-1.md");
      const d1 = spool.getMirrorObject(1, "docs/spec.md");
      expect(t1?.localState).toBe("error");
      expect(t1?.lastError).toBe("operation_timeout_120s");
      expect(t1?.operationStartedAt).toBeNull();
      expect(d1?.localState).toBe("error");
      expect(d1?.lastError).toBe("operation_timeout_120s");
      expect(d1?.operationStartedAt).toBeNull();

      // Simulate crash leaving a fresh stuck pulling row, then restart AgentdSupervisor
      spool.upsertMirrorObject({
        bindingId: 1,
        knownsPath: "memory/m-crash.md",
        entityType: "memory",
        entityId: "303",
        knownsId: "m-crash",
        localState: "pulling",
        serverSyncState: "active",
        dbRev: 3,
        baseDbRev: 2,
        fileHash: "",
        frontmatterHash: "",
        baseFileHash: "",
        lastOperation: "pull",
        operationStartedAt: fakeNow,
        lastError: null,
        nowMs: fakeNow,
      });
      spool.close();

      // Advance clock past 120s and boot a fresh supervisor (daemon restart)
      fakeNow += 120_000;
      const sup = new AgentdSupervisor({
        config: makeAgentdConfig(slpHome, "http://127.0.0.1:1"),
        hub: HUB,
        fetchFn: async () => Response.json({ ok: true, revs: {}, messages: [] }),
        nowMs: () => fakeNow,
        registerSignals: false,
      });
      try {
        const crashedRow = sup.spool.getMirrorObject(1, "memory/m-crash.md");
        expect(crashedRow?.localState).toBe("error");
        expect(crashedRow?.lastError).toBe("operation_timeout_120s");
      } finally {
        await sup.stop();
      }
    } finally {
      cleanup();
    }
  });
});

describe("Pull & pull/ack Atomicity and Failure Handling (AC-3 / AC-13)", () => {
  test("creates .knowns/{tasks,docs,memory,decisions}/*.md and calls pull/ack strictly AFTER writes", async () => {
    const { slpHome, repoDir, knownsRoot, cleanup } = makeTempDirs("slp-mirror-pull-");
    try {
      const spool = new DurableSpool({ dbPath: path.join(slpHome, "agentd", "spool.db") });
      const callOrder: string[] = [];
      const ackBodies: Array<{ lastPulledRev?: number; ackedItems?: unknown[] }> = [];

      const items: MirrorPullItemDto[] = [
        {
          objectId: crypto.randomUUID(),
          entityType: "issue",
          entityId: "10",
          knownsId: "ITSAP-10",
          knownsPath: "tasks/ITSAP-10.md",
          action: "upsert",
          syncState: "active",
          dbRev: 4,
          ...computeCanonicalHashes("---\nid: ITSAP-10\n---\nTask body\n"),
          content: "---\nid: ITSAP-10\n---\nTask body\n",
          deletedAt: null,
        },
        {
          objectId: crypto.randomUUID(),
          entityType: "document",
          entityId: "20",
          knownsId: "arch",
          knownsPath: "docs/arch.md",
          action: "upsert",
          syncState: "active",
          dbRev: 4,
          ...computeCanonicalHashes("# Architecture\nDetails\n"),
          content: "# Architecture\nDetails\n",
          deletedAt: null,
        },
        {
          objectId: crypto.randomUUID(),
          entityType: "memory",
          entityId: "30",
          knownsId: "mem-1",
          knownsPath: "memory/mem-1.md",
          action: "upsert",
          syncState: "active",
          dbRev: 4,
          ...computeCanonicalHashes("---\nkey: mem-1\n---\nRemember this\n"),
          content: "---\nkey: mem-1\n---\nRemember this\n",
          deletedAt: null,
        },
        {
          objectId: crypto.randomUUID(),
          entityType: "decision",
          entityId: "40",
          knownsId: "dec-1",
          knownsPath: "decisions/dec-1.md",
          action: "upsert",
          syncState: "active",
          dbRev: 4,
          ...computeCanonicalHashes("---\nkey: dec-1\n---\nDecision D1\n"),
          content: "---\nkey: dec-1\n---\nDecision D1\n",
          deletedAt: null,
        },
      ];

      const fetchFn: FetchFn = async (input, init) => {
        const url = new URL(String(input));
        if (url.pathname === "/pro/mirror/bindings/1/pull") {
          callOrder.push("http:pull");
          const resp: MirrorPullResponseDto = {
            bindingId: 1,
            sinceRev: 0,
            headRev: 4,
            lastPulledRev: 0,
            items,
          };
          return Response.json(resp);
        }
        if (url.pathname === "/pro/mirror/bindings/1/pull/ack") {
          callOrder.push("http:pull/ack");
          // Every file MUST already exist on disk when pull/ack is invoked!
          for (const item of items) {
            expect(fs.existsSync(path.join(knownsRoot, item.knownsPath))).toBe(true);
          }
          ackBodies.push(JSON.parse(String(init?.body || "{}")));
          return Response.json({ bindingId: 1, lastPulledRev: 4, currentRev: 4, ackedCount: 4 });
        }
        return Response.json({ error: "unexpected" }, { status: 404 });
      };

      const engine = new MirrorEngine({
        slpHome,
        spool,
        cloudClient: makeCloudClient(fetchFn),
      });
      engine.registerBinding({
        bindingId: 1,
        projectKey: "ITSAP",
        repoPath: repoDir,
        knownsRoot,
      });

      const res = await engine.pullBinding(1);
      expect(res.ok).toBe(true);
      expect(res.acked).toBe(true);
      expect(res.appliedCount).toBe(4);
      expect(res.lastPulledRev).toBe(4);
      expect(callOrder).toEqual(["http:pull", "http:pull/ack"]);
      expect(ackBodies.length).toBe(1);
      expect(ackBodies[0].lastPulledRev).toBe(4);
      expect(ackBodies[0].ackedItems?.length).toBe(4);

      for (const item of items) {
        const disk = fs.readFileSync(path.join(knownsRoot, item.knownsPath), "utf8");
        expect(disk).toBe(item.content);
        const obj = spool.getMirrorObject(1, item.knownsPath);
        expect(obj?.objectId).toBe(item.objectId);
        expect(obj?.localState).toBe("in_sync");
        expect(obj?.baseDbRev).toBe(4);
      }

      spool.close();
    } finally {
      cleanup();
    }
  });

  test("I/O write error transitions objects to error and NEVER calls pull/ack; pull/ack failure retries idempotently", async () => {
    const { slpHome, repoDir, knownsRoot, cleanup } = makeTempDirs("slp-mirror-iofail-");
    try {
      const spool = new DurableSpool({ dbPath: path.join(slpHome, "agentd", "spool.db") });
      let ackCalls = 0;
      let failAck = false;

      const content = "---\nid: T-1\n---\nServer body\n";
      const hashes = computeCanonicalHashes(content);
      const batch: MirrorPullResponseDto = {
        bindingId: 2,
        sinceRev: 0,
        headRev: 3,
        lastPulledRev: 0,
        items: [
          {
            objectId: crypto.randomUUID(),
            entityType: "issue",
            entityId: "11",
            knownsId: "T-1",
            knownsPath: "tasks/T-1.md",
            action: "upsert",
            syncState: "active",
            dbRev: 3,
            fileHash: hashes.fileHash,
            frontmatterHash: hashes.frontmatterHash,
            content,
            deletedAt: null,
          },
        ],
      };

      const fetchFn: FetchFn = async (input) => {
        const url = new URL(String(input));
        if (url.pathname === "/pro/mirror/bindings/2/pull") {
          return Response.json(batch);
        }
        if (url.pathname === "/pro/mirror/bindings/2/pull/ack") {
          ackCalls += 1;
          if (failAck) {
            return Response.json({ error: "db busy" }, { status: 500 });
          }
          return Response.json({ bindingId: 2, lastPulledRev: 3, currentRev: 3, ackedCount: 1 });
        }
        return Response.json({}, { status: 404 });
      };

      // Case 1: write fails -> pull/ack MUST NOT be called!
      const failingEngine = new MirrorEngine({
        slpHome,
        spool,
        cloudClient: makeCloudClient(fetchFn),
        writeFileFn: () => {
          throw new Error("EACCES: simulated write failure");
        },
      });
      failingEngine.registerBinding({
        bindingId: 2,
        projectKey: "ITSAP",
        repoPath: repoDir,
        knownsRoot,
      });

      const ioFailRes = await failingEngine.pullBinding(2);
      expect(ioFailRes.ok).toBe(false);
      expect(ioFailRes.acked).toBe(false);
      expect(ackCalls).toBe(0);
      expect(spool.getMirrorBinding(2)?.lastPulledRev).toBe(0);
      expect(spool.getMirrorObject(2, "tasks/T-1.md")?.localState).toBe("error");

      // Case 2: write succeeds, pull/ack returns 500 -> MUST stay in error (never in_sync!)
      failAck = true;
      const workingEngine = new MirrorEngine({
        slpHome,
        spool,
        cloudClient: makeCloudClient(fetchFn),
      });
      const ackFailRes = await workingEngine.pullBinding(2);
      expect(ackFailRes.ok).toBe(false);
      expect(ackFailRes.acked).toBe(false);
      expect(ackCalls).toBe(1);
      expect(spool.getMirrorObject(2, "tasks/T-1.md")?.localState).toBe("error");
      expect(spool.getMirrorBinding(2)?.lastPulledRev).toBe(0);

      // Case 3: retry pull when ack recovers -> succeeds idempotently with zero bogus conflict backups
      failAck = false;
      const retryRes = await workingEngine.pullBinding(2);
      expect(retryRes.ok).toBe(true);
      expect(retryRes.acked).toBe(true);
      expect(retryRes.conflictsPreserved.length).toBe(0);
      expect(spool.getMirrorObject(2, "tasks/T-1.md")?.localState).toBe("in_sync");
      expect(spool.getMirrorBinding(2)?.lastPulledRev).toBe(3);

      spool.close();
    } finally {
      cleanup();
    }
  });
});

describe("Explicit Push, Dual-Edit & Delete-vs-Edit Conflict Backup + Restore (AC-4, AC-14, AC-15)", () => {
  test("dual-edit conflict saves backup outside .knowns/, keeps local_dirty+conflicted, and survives pull + restore", async () => {
    const { slpHome, repoDir, knownsRoot, cleanup } = makeTempDirs("slp-mirror-conflict-");
    try {
      const spool = new DurableSpool({ dbPath: path.join(slpHome, "agentd", "spool.db") });
      const baseContent = "---\nid: T-9\n---\nBase v1\n";
      const localEdited = "---\nid: T-9\n---\nLocal edited work\n";
      const serverEdited = "---\nid: T-9\n---\nServer canonical v2\n";
      const serverHashes = computeCanonicalHashes(serverEdited);
      const objUuid = crypto.randomUUID();
      const conflictUuid = crypto.randomUUID();

      let pushedPayloads: MirrorPushChangeDto[] = [];
      let serverRev = 1;

      const fetchFn: FetchFn = async (input, init) => {
        const url = new URL(String(input));
        if (url.pathname === "/pro/mirror/bindings/3/pull") {
          const content = serverRev === 1 ? baseContent : serverEdited;
          const hashes = computeCanonicalHashes(content);
          return Response.json({
            bindingId: 3,
            sinceRev: 0,
            headRev: serverRev,
            lastPulledRev: 0,
            items: [
              {
                objectId: objUuid,
                entityType: "issue",
                entityId: "900",
                knownsId: "T-9",
                knownsPath: "tasks/T-9.md",
                action: "upsert",
                syncState: serverRev === 1 ? "active" : "conflicted",
                dbRev: serverRev,
                fileHash: hashes.fileHash,
                frontmatterHash: hashes.frontmatterHash,
                content,
                deletedAt: null,
              },
            ],
          } satisfies MirrorPullResponseDto);
        }
        if (url.pathname === "/pro/mirror/bindings/3/pull/ack") {
          return Response.json({ bindingId: 3, lastPulledRev: serverRev, currentRev: serverRev, ackedCount: 1 });
        }
        if (url.pathname === "/pro/mirror/bindings/3/push") {
          const body = JSON.parse(String(init?.body || "{}")) as { changes: MirrorPushChangeDto[] };
          pushedPayloads = body.changes;
          // Server also edited -> HTTP 409 dual_edit conflict!
          const resp: MirrorPushResponseDto = {
            bindingId: 3,
            currentRev: 2,
            acceptedCount: 0,
            conflictCount: 1,
            staleCount: 0,
            results: [
              {
                knownsPath: "tasks/T-9.md",
                entityType: "issue",
                entityId: "900",
                status: "conflict",
                dbRev: 2,
                conflictId: conflictUuid,
                conflictKind: "dual_edit",
                dbSnapshot: serverEdited,
                reason: "baseDbRev 1 < current dbRev 2",
              },
            ],
          };
          return Response.json(resp, { status: 409 });
        }
        return Response.json({}, { status: 404 });
      };

      const engine = new MirrorEngine({
        slpHome,
        spool,
        cloudClient: makeCloudClient(fetchFn),
      });
      engine.registerBinding({
        bindingId: 3,
        projectKey: "ITSAP",
        repoPath: repoDir,
        knownsRoot,
      });

      // 1. Initial pull (rev 1)
      const p1 = await engine.pullBinding(3);
      expect(p1.ok).toBe(true);

      // 2. Local edit on disk while server advances to rev 2
      fs.writeFileSync(path.join(knownsRoot, "tasks/T-9.md"), localEdited, "utf8");
      serverRev = 2;

      // 3. Push hits 409 dual_edit conflict
      const pushRes = await engine.pushBinding(3);
      expect(pushRes.ok).toBe(false);
      expect(pushRes.conflictCount).toBe(1);
      expect(pushedPayloads.length).toBe(1);
      expect(pushedPayloads[0].baseDbRev).toBe(1);
      expect(pushedPayloads[0].fileHash).toBe(computeCanonicalHashes(localEdited).fileHash);
      expect(pushedPayloads[0].frontmatterHash).toBe(computeCanonicalHashes(localEdited).frontmatterHash);

      // Verify backup saved OUTSIDE .knowns/ under <SLP_HOME>/mirror-conflicts/3/
      expect(pushRes.conflictsSaved.length).toBe(1);
      const saved = pushRes.conflictsSaved[0];
      expect(saved.backupPath.startsWith(path.join(fs.realpathSync(slpHome), "mirror-conflicts", "3"))).toBe(true);
      expect(saved.backupPath.includes(".knowns")).toBe(false);
      expect(fs.readFileSync(saved.backupPath, "utf8")).toBe(localEdited);
      const meta = JSON.parse(fs.readFileSync(saved.metaPath, "utf8"));
      expect(meta.bindingId).toBe(3);
      expect(meta.knownsPath).toBe("tasks/T-9.md");
      expect(meta.conflictId).toBe(conflictUuid);
      expect(meta.conflictKind).toBe("dual_edit");
      expect(meta.baseDbRev).toBe(1);
      expect(meta.fileHash).toBe(computeCanonicalHashes(localEdited).fileHash);

      // Verify local state stayed local_dirty + server_sync_state = conflicted and objectId UUID preserved
      const objAfterConflict = spool.getMirrorObject(3, "tasks/T-9.md");
      expect(objAfterConflict?.objectId).toBe(objUuid);
      expect(objAfterConflict?.localState).toBe("local_dirty");
      expect(objAfterConflict?.serverSyncState).toBe("conflicted");

      // 4. Subsequent pull applies server canonical version into .knowns/ while local backup remains intact
      const p2 = await engine.pullBinding(3);
      expect(p2.ok).toBe(true);
      expect(fs.readFileSync(path.join(knownsRoot, "tasks/T-9.md"), "utf8")).toBe(serverEdited);
      expect(spool.getMirrorObject(3, "tasks/T-9.md")?.fileHash).toBe(serverHashes.fileHash);

      // 5. Restore local work from conflict backup -> recovers exact local bytes
      const backups = engine.listConflictBackups(3);
      expect(backups.length).toBeGreaterThanOrEqual(1);
      const restored = await engine.restoreConflictBackup(3, saved.backupPath);
      expect(restored.knownsPath).toBe("tasks/T-9.md");
      expect(fs.readFileSync(path.join(knownsRoot, "tasks/T-9.md"), "utf8")).toBe(localEdited);
      expect(spool.getMirrorObject(3, "tasks/T-9.md")?.localState).toBe("local_dirty");

      spool.close();
    } finally {
      cleanup();
    }
  });

  test("delete-vs-edit preserves local dirty snapshot before deleting on pull and handles server 409 delete_vs_edit on push", async () => {
    const { slpHome, repoDir, knownsRoot, cleanup } = makeTempDirs("slp-mirror-del-edit-");
    try {
      const spool = new DurableSpool({ dbPath: path.join(slpHome, "agentd", "spool.db") });
      const baseContent = "---\nid: T-del\n---\nOriginal\n";
      const localDraft = "---\nid: T-del\n---\nUnsaved local edits before delete\n";
      const delObjUuid = crypto.randomUUID();
      const delConflictUuid = crypto.randomUUID();
      let phase: "initial" | "tombstoned" = "initial";

      const fetchFn: FetchFn = async (input) => {
        const url = new URL(String(input));
        if (url.pathname === "/pro/mirror/bindings/4/pull") {
          if (phase === "initial") {
            const h = computeCanonicalHashes(baseContent);
            return Response.json({
              bindingId: 4,
              sinceRev: 0,
              headRev: 1,
              lastPulledRev: 0,
              items: [
                {
                  objectId: delObjUuid,
                  entityType: "issue",
                  entityId: "401",
                  knownsId: "T-del",
                  knownsPath: "tasks/T-del.md",
                  action: "upsert",
                  syncState: "active",
                  dbRev: 1,
                  fileHash: h.fileHash,
                  frontmatterHash: h.frontmatterHash,
                  content: baseContent,
                  deletedAt: null,
                },
              ],
            });
          }
          return Response.json({
            bindingId: 4,
            sinceRev: 1,
            headRev: 2,
            lastPulledRev: 1,
            items: [
              {
                objectId: delObjUuid,
                entityType: "issue",
                entityId: "401",
                knownsId: "T-del",
                knownsPath: "tasks/T-del.md",
                action: "delete",
                syncState: "tombstoned",
                dbRev: 2,
                fileHash: "",
                frontmatterHash: "",
                content: null,
                deletedAt: "2026-12-09T09:00:00.000Z",
              },
            ],
          });
        }
        if (url.pathname === "/pro/mirror/bindings/4/pull/ack") {
          return Response.json({ bindingId: 4, lastPulledRev: phase === "initial" ? 1 : 2, currentRev: 2, ackedCount: 1 });
        }
        if (url.pathname === "/pro/mirror/bindings/4/push") {
          return Response.json(
            {
              bindingId: 4,
              currentRev: 2,
              acceptedCount: 0,
              conflictCount: 1,
              staleCount: 0,
              results: [
                {
                  knownsPath: "tasks/T-del.md",
                  entityType: "issue",
                  entityId: "401",
                  status: "conflict",
                  dbRev: 2,
                  conflictId: delConflictUuid,
                  conflictKind: "delete_vs_edit",
                  reason: "object tombstoned on server",
                },
              ],
            },
            { status: 409 },
          );
        }
        return Response.json({}, { status: 404 });
      };

      const engine = new MirrorEngine({
        slpHome,
        spool,
        cloudClient: makeCloudClient(fetchFn),
      });
      engine.registerBinding({
        bindingId: 4,
        projectKey: "ITSAP",
        repoPath: repoDir,
        knownsRoot,
      });

      await engine.pullBinding(4);
      fs.writeFileSync(path.join(knownsRoot, "tasks/T-del.md"), localDraft, "utf8");
      phase = "tombstoned";

      // Push reports delete_vs_edit conflict -> backup saved & state stays local_dirty + conflicted
      const pushRes = await engine.pushBinding(4);
      expect(pushRes.conflictCount).toBe(1);
      expect(pushRes.conflictsSaved.length).toBe(1);
      expect(pushRes.conflictsSaved[0].conflictKind).toBe("delete_vs_edit");
      expect(spool.getMirrorObject(4, "tasks/T-del.md")?.serverSyncState).toBe("conflicted");

      // Pull receives tombstone delete while local is dirty -> preserves backup BEFORE removing file
      const pullDel = await engine.pullBinding(4);
      expect(pullDel.ok).toBe(true);
      expect(pullDel.deletedCount).toBe(1);
      expect(pullDel.conflictsPreserved.length).toBe(1);
      expect(pullDel.conflictsPreserved[0].conflictKind).toBe("delete_vs_edit");
      expect(fs.existsSync(path.join(knownsRoot, "tasks/T-del.md"))).toBe(false);
      expect(spool.getMirrorObject(4, "tasks/T-del.md")).toBeNull();

      // Local edit is still completely recoverable from mirror-conflicts/4/
      const restored = await engine.restoreConflictBackup(4, pullDel.conflictsPreserved[0].backupPath);
      expect(fs.readFileSync(restored.restoredPath, "utf8")).toBe(localDraft);

      spool.close();
    } finally {
      cleanup();
    }
  });

  test("pull overwriting an unpushed local_dirty file preserves backup BEFORE overwriting", async () => {
    const { slpHome, repoDir, knownsRoot, cleanup } = makeTempDirs("slp-mirror-pull-dirty-");
    try {
      const spool = new DurableSpool({ dbPath: path.join(slpHome, "agentd", "spool.db") });
      const v1 = "---\nid: D-1\n---\nVersion 1\n";
      const localUnsaved = "---\nid: D-1\n---\nUnpushed local edits\n";
      const v2 = "---\nid: D-1\n---\nServer Version 2\n";
      let rev = 1;

      const fetchFn: FetchFn = async (input) => {
        const url = new URL(String(input));
        if (url.pathname === "/pro/mirror/bindings/8/pull") {
          const content = rev === 1 ? v1 : v2;
          const h = computeCanonicalHashes(content);
          return Response.json({
            bindingId: 8,
            sinceRev: rev - 1,
            headRev: rev,
            lastPulledRev: rev - 1,
            items: [
              {
                objectId: crypto.randomUUID(),
                entityType: "decision",
                entityId: "801",
                knownsId: "D-1",
                knownsPath: "decisions/D-1.md",
                action: "upsert",
                syncState: "active",
                dbRev: rev,
                fileHash: h.fileHash,
                frontmatterHash: h.frontmatterHash,
                content,
                deletedAt: null,
              },
            ],
          });
        }
        if (url.pathname === "/pro/mirror/bindings/8/pull/ack") {
          return Response.json({ bindingId: 8, lastPulledRev: rev, currentRev: rev, ackedCount: 1 });
        }
        return Response.json({}, { status: 404 });
      };

      const engine = new MirrorEngine({
        slpHome,
        spool,
        cloudClient: makeCloudClient(fetchFn),
      });
      engine.registerBinding({
        bindingId: 8,
        projectKey: "ITSAP",
        repoPath: repoDir,
        knownsRoot,
      });

      await engine.pullBinding(8);
      // User edits locally without pushing
      fs.writeFileSync(path.join(knownsRoot, "decisions/D-1.md"), localUnsaved, "utf8");
      rev = 2;

      const pull2 = await engine.pullBinding(8);
      expect(pull2.ok).toBe(true);
      expect(pull2.conflictsPreserved.length).toBe(1);
      expect(fs.readFileSync(pull2.conflictsPreserved[0].backupPath, "utf8")).toBe(localUnsaved);
      expect(fs.readFileSync(path.join(knownsRoot, "decisions/D-1.md"), "utf8")).toBe(v2);

      spool.close();
    } finally {
      cleanup();
    }
  });
});

describe("Local Path, Symlink, Binary, and Size Security (AC-5 / AC-22)", () => {
  test("blocks path traversal, absolute paths, >6 levels, backslashes, NUL bytes, and oversized paths", () => {
    const badPaths = [
      "../x.md",
      "tasks/../x.md",
      "/etc/passwd",
      "/tasks/a.md",
      "tasks\\a.md",
      "tasks/a/b/c/d/e/f/g.md",
      "tasks/a/b/c/d/e/f.md",
      "other/file.md",
      "tasks/file.txt",
      "tasks/a\0b.md",
      "tasks/" + "a".repeat(255) + ".md",
      "",
    ];
    for (const p of badPaths) {
      expectThrowsClass(() => validateKnownsPath(p), MirrorSecurityError);
    }
    // Valid paths up to 6 segments succeed
    expect(validateKnownsPath("tasks/T-1.md").entityType).toBe("issue");
    expect(validateKnownsPath("docs/a/b/c/d/spec.md").segments.length).toBe(6);
  });

  test("blocks knownsRoot outside repoPath including /repo vs /repo-evil prefix trick without writing anything", () => {
    const { baseDir, repoDir, cleanup } = makeTempDirs("slp-mirror-prefix-");
    const evilSibling = path.join(baseDir, "repo-evil");
    const evilKnowns = path.join(evilSibling, ".knowns");
    try {
      // Non-existent repo-evil/.knowns must throw BEFORE creating any dir
      expectThrowsClass(
        () => validateKnownsRoot(repoDir, evilKnowns, { createIfMissing: true }),
        MirrorSecurityError,
      );
      expect(fs.existsSync(evilSibling)).toBe(false);

      // Existing repo-evil/.knowns must also be rejected
      fs.mkdirSync(evilKnowns, { recursive: true });
      expectThrowsClass(
        () => validateKnownsRoot(repoDir, evilKnowns, { createIfMissing: false }),
        MirrorSecurityError,
      );
    } finally {
      cleanup();
    }
  });

  test("blocks symlink escape, binary/NUL bytes, invalid UTF-8, and >1 MiB files on both pull and push", async () => {
    const { baseDir, slpHome, repoDir, knownsRoot, cleanup } = makeTempDirs("slp-mirror-sec-");
    const outsideDir = path.join(baseDir, "outside");
    const outsideFile = path.join(outsideDir, "secret.md");
    fs.mkdirSync(outsideDir, { recursive: true });
    fs.writeFileSync(outsideFile, "OUTSIDE_SECRET_DO_NOT_TOUCH\n", "utf8");

    fs.mkdirSync(path.join(knownsRoot, "tasks"), { recursive: true });
    fs.mkdirSync(path.join(knownsRoot, "memory"), { recursive: true });
    // Symlink file pointing outside root
    fs.symlinkSync(outsideFile, path.join(knownsRoot, "tasks", "escape-file.md"));
    // Symlink dir pointing outside root
    fs.symlinkSync(outsideDir, path.join(knownsRoot, "docs"));
    // Binary file with NUL byte
    fs.writeFileSync(path.join(knownsRoot, "tasks", "binary.md"), new Uint8Array([0x61, 0x00, 0x62]));
    // Invalid UTF-8 bytes
    fs.writeFileSync(path.join(knownsRoot, "tasks", "bad-utf8.md"), new Uint8Array([0xff, 0xfe, 0xfd]));
    // Oversized > 1 MiB file
    fs.writeFileSync(path.join(knownsRoot, "memory", "huge.md"), "a".repeat(1_048_577), "utf8");
    // Over-deep file (>6 segments)
    fs.mkdirSync(path.join(knownsRoot, "tasks/a/b/c/d/e/f"), { recursive: true });
    fs.writeFileSync(path.join(knownsRoot, "tasks/a/b/c/d/e/f/g.md"), "# Too deep\n", "utf8");

    try {
      // Direct validator checks
      expectThrowsClass(
        () => resolveSafeMirrorTarget(repoDir, knownsRoot, "tasks/escape-file.md"),
        MirrorSecurityError,
      );
      expectThrowsClass(
        () => resolveSafeMirrorTarget(repoDir, knownsRoot, "docs/secret.md"),
        MirrorSecurityError,
      );
      expectThrowsClass(
        () => validateMirrorContentBytes(new Uint8Array([0x68, 0x00, 0x69])),
        MirrorSecurityError,
      );
      expectThrowsClass(
        () => validateMirrorContentBytes(new Uint8Array([0xff, 0xfe])),
        MirrorSecurityError,
      );
      expectThrowsClass(
        () => validateMirrorContentBytes(new Uint8Array(1_048_577).fill(0x61)),
        MirrorSecurityError,
      );

      const spool = new DurableSpool({ dbPath: path.join(slpHome, "agentd", "spool.db") });
      let ackCalls = 0;
      let pushCalls = 0;
      let pullScenario: "traversal" | "symlink" | "binary" | "oversized" = "traversal";

      const fetchFn: FetchFn = async (input) => {
        const url = new URL(String(input));
        if (url.pathname === "/pro/mirror/bindings/6/pull") {
          const itemMap: Record<typeof pullScenario, MirrorPullItemDto> = {
            traversal: {
              objectId: crypto.randomUUID(),
              entityType: "issue",
              entityId: "1",
              knownsId: "evil",
              knownsPath: "../outside/pwn.md",
              action: "upsert",
              syncState: "active",
              dbRev: 1,
              fileHash: "x",
              frontmatterHash: "y",
              content: "pwned",
              deletedAt: null,
            },
            symlink: {
              objectId: crypto.randomUUID(),
              entityType: "document",
              entityId: "2",
              knownsId: "sym",
              knownsPath: "docs/secret.md",
              action: "upsert",
              syncState: "active",
              dbRev: 1,
              fileHash: "x",
              frontmatterHash: "y",
              content: "OVERWRITTEN_THROUGH_SYMLINK",
              deletedAt: null,
            },
            binary: {
              objectId: crypto.randomUUID(),
              entityType: "issue",
              entityId: "3",
              knownsId: "bin",
              knownsPath: "tasks/bin-pull.md",
              action: "upsert",
              syncState: "active",
              dbRev: 1,
              fileHash: "x",
              frontmatterHash: "y",
              content: "abc\0def",
              deletedAt: null,
            },
            oversized: {
              objectId: crypto.randomUUID(),
              entityType: "issue",
              entityId: "4",
              knownsId: "big",
              knownsPath: "tasks/big-pull.md",
              action: "upsert",
              syncState: "active",
              dbRev: 1,
              fileHash: "x",
              frontmatterHash: "y",
              content: "x".repeat(1_048_577),
              deletedAt: null,
            },
          };
          return Response.json({
            bindingId: 6,
            sinceRev: 0,
            headRev: 1,
            lastPulledRev: 0,
            items: [itemMap[pullScenario]],
          });
        }
        if (url.pathname === "/pro/mirror/bindings/6/pull/ack") {
          ackCalls += 1;
          return Response.json({ ok: true });
        }
        if (url.pathname === "/pro/mirror/bindings/6/push") {
          pushCalls += 1;
          return Response.json({
            bindingId: 6,
            currentRev: 1,
            acceptedCount: 0,
            conflictCount: 0,
            staleCount: 0,
            results: [],
          });
        }
        return Response.json({}, { status: 404 });
      };

      const engine = new MirrorEngine({
        slpHome,
        spool,
        cloudClient: makeCloudClient(fetchFn),
      });
      engine.registerBinding({
        bindingId: 6,
        projectKey: "ITSAP",
        repoPath: repoDir,
        knownsRoot,
      });

      // Pull must reject every single malicious payload and NEVER touch outsideFile or call pull/ack
      for (const scenario of ["traversal", "symlink", "binary", "oversized"] as const) {
        pullScenario = scenario;
        const res = await engine.pullBinding(6);
        expect(res.ok).toBe(false);
        expect(res.acked).toBe(false);
        expect(res.rejectedItems.length).toBe(1);
      }
      expect(ackCalls).toBe(0);
      expect(fs.readFileSync(outsideFile, "utf8")).toBe("OUTSIDE_SECRET_DO_NOT_TOUCH\n");
      expect(fs.existsSync(path.join(outsideDir, "pwn.md"))).toBe(false);

      // Push scan must reject every malicious local file and send 0 items to server
      const pushRes = await engine.pushBinding(6);
      expect(pushRes.ok).toBe(false);
      expect(pushRes.pushedCount).toBe(0);
      expect(pushCalls).toBe(0);
      expect(pushRes.rejectedFiles.length).toBeGreaterThanOrEqual(5);
      const codes = pushRes.rejectedFiles.map((r) => r.code);
      expect(codes).toContain("symlink_not_allowed");
      expect(codes).toContain("binary_or_nul_byte");
      expect(codes).toContain("invalid_utf8");
      expect(codes).toContain("file_too_large");
      expect(codes).toContain("path_too_deep");

      spool.close();
    } finally {
      cleanup();
    }
  });
});

describe("Per-Binding Serial Lock (AC-6, Invariant 6)", () => {
  test("serializes concurrent pullBinding and pushBinding on the same bindingId without overlap", async () => {
    const { slpHome, repoDir, knownsRoot, cleanup } = makeTempDirs("slp-mirror-lock-");
    try {
      const spool = new DurableSpool({ dbPath: path.join(slpHome, "agentd", "spool.db") });
      fs.mkdirSync(path.join(knownsRoot, "tasks"), { recursive: true });
      fs.writeFileSync(path.join(knownsRoot, "tasks/T-local.md"), "# Local task\n", "utf8");

      const timeline: string[] = [];

      const fetchFn: FetchFn = async (input) => {
        const url = new URL(String(input));
        if (url.pathname === "/pro/mirror/bindings/1/pull") {
          timeline.push("pull:start");
          await Bun.sleep(60);
          const content = "# Remote task\n";
          const h = computeCanonicalHashes(content);
          timeline.push("pull:resp");
          return Response.json({
            bindingId: 1,
            sinceRev: 0,
            headRev: 1,
            lastPulledRev: 0,
            items: [
              {
                objectId: crypto.randomUUID(),
                entityType: "issue",
                entityId: "1",
                knownsId: "T-remote",
                knownsPath: "tasks/T-remote.md",
                action: "upsert",
                syncState: "active",
                dbRev: 1,
                fileHash: h.fileHash,
                frontmatterHash: h.frontmatterHash,
                content,
                deletedAt: null,
              },
            ],
          });
        }
        if (url.pathname === "/pro/mirror/bindings/1/pull/ack") {
          timeline.push("pull:ack");
          return Response.json({ bindingId: 1, lastPulledRev: 1, currentRev: 1, ackedCount: 1 });
        }
        if (url.pathname === "/pro/mirror/bindings/1/push") {
          timeline.push("push:start");
          await Bun.sleep(20);
          timeline.push("push:done");
          return Response.json({
            bindingId: 1,
            currentRev: 2,
            acceptedCount: 1,
            conflictCount: 0,
            staleCount: 0,
            results: [
              {
                knownsPath: "tasks/T-local.md",
                entityType: "issue",
                entityId: "2",
                status: "accepted",
                dbRev: 2,
              },
            ],
          });
        }
        return Response.json({}, { status: 404 });
      };

      const engine = new MirrorEngine({
        slpHome,
        spool,
        cloudClient: makeCloudClient(fetchFn),
      });
      engine.registerBinding({
        bindingId: 1,
        projectKey: "ITSAP",
        repoPath: repoDir,
        knownsRoot,
      });

      const [pullRes, pushRes] = await Promise.all([engine.pullBinding(1), engine.pushBinding(1)]);
      expect(pullRes.ok).toBe(true);
      expect(pushRes.ok).toBe(true);
      // pull MUST complete its ack strictly before push starts
      expect(timeline).toEqual(["pull:start", "pull:resp", "pull:ack", "push:start", "push:done"]);

      spool.close();
    } finally {
      cleanup();
    }
  });
});

describe("Supervisor /sync/rev Trigger, mirrorLagMs Heartbeat & Watchdog (AC-7)", () => {
  test("triggers mirror pull on proMirror:<id> /sync/rev change, tracks real mirrorLagMs, and recovers 120s timeout", async () => {
    const { slpHome, repoDir, knownsRoot, cleanup } = makeTempDirs("slp-mirror-sup-");
    let fakeNow = 1_700_000_000_000;
    let remoteMirrorRev = "1";
    let failPull = false;
    let pullCalls = 0;
    const requestedScopes: string[] = [];
    const heartbeats: HeartbeatPayload[] = [];

    const fetchFn: FetchFn = async (input, init) => {
      const url = new URL(String(input));
      if (url.pathname === "/sync/rev") {
        requestedScopes.push(url.searchParams.get("scopes") || "");
        return Response.json({
          revs: {
            "slpInbox:1": "1",
            "proMirror:10": remoteMirrorRev,
          },
        });
      }
      if (url.pathname === "/pro/mirror/bindings/10/pull") {
        pullCalls += 1;
        if (failPull) {
          return Response.json({ error: "temporary outage" }, { status: 503 });
        }
        const content = `---\nid: T-10\n---\nRev ${remoteMirrorRev}\n`;
        const h = computeCanonicalHashes(content);
        const revNum = Number(remoteMirrorRev);
        return Response.json({
          bindingId: 10,
          sinceRev: 0,
          headRev: revNum,
          lastPulledRev: 0,
          items: [
            {
              objectId: crypto.randomUUID(),
              entityType: "issue",
              entityId: "100",
              knownsId: "T-10",
              knownsPath: "tasks/T-10.md",
              action: "upsert",
              syncState: "active",
              dbRev: revNum,
              fileHash: h.fileHash,
              frontmatterHash: h.frontmatterHash,
              content,
              deletedAt: null,
            },
          ],
        });
      }
      if (url.pathname === "/pro/mirror/bindings/10/pull/ack") {
        const revNum = Number(remoteMirrorRev);
        return Response.json({ bindingId: 10, lastPulledRev: revNum, currentRev: revNum, ackedCount: 1 });
      }
      if (url.pathname.endsWith("/agentd/heartbeat")) {
        heartbeats.push(JSON.parse(String(init?.body || "{}")));
        return Response.json({ ok: true });
      }
      if (url.pathname.endsWith("/delivery/lease")) {
        return Response.json({ messages: [] });
      }
      return Response.json({ ok: true });
    };

    const config = makeAgentdConfig(slpHome, "http://mirror-sup.local", {
      mirrorBindings: [
        {
          bindingId: 10,
          projectKey: "ITSAP",
          repoPath: repoDir,
          knownsRoot,
        },
      ],
      mirrorOperationTimeoutMs: 120_000,
    });

    const sup = new AgentdSupervisor({
      config,
      hub: HUB,
      fetchFn,
      nowMs: () => fakeNow,
      registerSignals: false,
    });

    try {
      // 1. First runOnce polls /sync/rev (including proMirror:10 automatically) and pulls rev 1
      const r1 = await sup.runOnce();
      expect(requestedScopes[0]).toContain("proMirror:10");
      expect(r1.mirrorPulls).toBe(1);
      expect(pullCalls).toBe(1);
      expect(fs.readFileSync(path.join(knownsRoot, "tasks/T-10.md"), "utf8")).toContain("Rev 1");
      expect(r1.health.mirrorLagMs).toBe(0);

      // 2. Server rev changes to "2", but pull fails -> mirrorLagMs grows as time passes
      remoteMirrorRev = "2";
      failPull = true;
      await sup.pollAndDeliverOnce();
      fakeNow += 25_000;
      const hbLag = await sup.emitHeartbeatOnce();
      expect(hbLag.health.mirrorLagMs).toBe(25_000);
      expect(heartbeats[heartbeats.length - 1].mirrorLagMs).toBe(25_000);
      expect(readHealthSnapshot(slpHome)?.mirrorLagMs).toBe(25_000);

      // 3. Pull recovers on explicit/startup pull -> mirrorLagMs drops back to 0
      failPull = false;
      const pulled = await sup.pullRegisteredMirrorBindingsOnce();
      expect(pulled).toBe(1);
      const hbRecovered = await sup.emitHeartbeatOnce();
      expect(hbRecovered.health.mirrorLagMs).toBe(0);
      expect(fs.readFileSync(path.join(knownsRoot, "tasks/T-10.md"), "utf8")).toContain("Rev 2");

      // 4. Watchdog sweep in runOnce recovers stuck pulling object >= 120s
      sup.spool.upsertMirrorObject({
        bindingId: 10,
        knownsPath: "docs/stuck.md",
        entityType: "document",
        entityId: "999",
        knownsId: "stuck",
        localState: "pulling",
        serverSyncState: "active",
        dbRev: 2,
        baseDbRev: 1,
        fileHash: "",
        frontmatterHash: "",
        baseFileHash: "",
        lastOperation: "pull",
        operationStartedAt: fakeNow,
        lastError: null,
        nowMs: fakeNow,
      });
      fakeNow += 120_000;
      const rWatch = await sup.runOnce();
      expect(rWatch.mirrorRecoveredTimeouts).toBe(1);
      expect(sup.spool.getMirrorObject(10, "docs/stuck.md")?.localState).toBe("error");
      expect(sup.spool.getMirrorObject(10, "docs/stuck.md")?.lastError).toBe("operation_timeout_120s");
    } finally {
      await sup.stop();
      cleanup();
    }
  });
});

describe("CLI mirror pull|push|status|reconcile & cloud.json mirrorBindings (AC-8)", () => {
  test("parseCliArgs and loadAgentdConfig support mirror subcommands and cloud.json mirrorBindings without breaking start/status", () => {
    expect(parseCliArgs(["start", "--once", "--json"]).cmd).toBe("start");
    expect(parseCliArgs(["status", "--home", "/tmp/h", "--json"]).cmd).toBe("status");

    const parsedPull = parseCliArgs([
      "mirror",
      "pull",
      "--binding",
      "7",
      "--repo",
      "/repo",
      "--knowns-root",
      "/repo/.knowns",
      "--home",
      "/slp",
      "--team",
      "2",
      "--json",
    ]);
    expect(parsedPull.cmd).toBe("mirror");
    expect(parsedPull.mirrorSubcmd).toBe("pull");
    expect(parsedPull.bindingId).toBe(7);
    expect(parsedPull.repo).toBe("/repo");
    expect(parsedPull.knownsRoot).toBe("/repo/.knowns");
    expect(parsedPull.team).toBe("2");
    expect(parsedPull.json).toBe(true);

    expect(() => parseCliArgs(["mirror", "bogus", "--binding", "1"])).toThrow();
    expect(() => parseCliArgs(["mirror", "push", "--binding", "abc"])).toThrow();

    const { slpHome, repoDir, knownsRoot, cleanup } = makeTempDirs("slp-mirror-cfg-");
    try {
      fs.writeFileSync(path.join(slpHome, "hub.json"), JSON.stringify(HUB), "utf8");
      fs.writeFileSync(
        path.join(slpHome, "cloud.json"),
        JSON.stringify({
          url: "http://127.0.0.1:9999",
          teamId: 3,
          mirrorBindings: [
            {
              bindingId: 12,
              projectKey: "ITSAP",
              repoPath: repoDir,
              knownsRoot,
              branch: "main",
            },
          ],
        }),
        "utf8",
      );
      const { config } = loadAgentdConfig(
        { home: slpHome },
        { ITSAPLAN_API_KEY: "itsap_cfg_test_key_1234" },
      );
      expect(config.mirrorBindings?.length).toBe(1);
      expect(config.mirrorBindings?.[0].bindingId).toBe(12);
      expect(config.syncScopes).toContain("proMirror:12");
    } finally {
      cleanup();
    }
  });

  test("CLI end-to-end mirror pull, push, status, reconcile via index.ts", async () => {
    const { slpHome, repoDir, knownsRoot, cleanup } = makeTempDirs("slp-mirror-cli-");
    fs.writeFileSync(path.join(slpHome, "hub.json"), JSON.stringify(HUB), "utf8");

    let rev = 1;
    let taskBody = "---\nid: CLI-1\n---\nInitial from server\n";

    const server = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      async fetch(req) {
        const url = new URL(req.url);
        if (url.pathname === "/pro/mirror/bindings/7/pull" && req.method === "POST") {
          const h = computeCanonicalHashes(taskBody);
          return Response.json({
            bindingId: 7,
            sinceRev: 0,
            headRev: rev,
            lastPulledRev: 0,
            items: [
              {
                objectId: crypto.randomUUID(),
                entityType: "issue",
                entityId: "700",
                knownsId: "CLI-1",
                knownsPath: "tasks/CLI-1.md",
                action: "upsert",
                syncState: "active",
                dbRev: rev,
                fileHash: h.fileHash,
                frontmatterHash: h.frontmatterHash,
                content: taskBody,
                deletedAt: null,
              },
            ],
          });
        }
        if (url.pathname === "/pro/mirror/bindings/7/pull/ack" && req.method === "POST") {
          return Response.json({ bindingId: 7, lastPulledRev: rev, currentRev: rev, ackedCount: 1 });
        }
        if (url.pathname === "/pro/mirror/bindings/7/push" && req.method === "POST") {
          const body = (await req.json()) as { changes: MirrorPushChangeDto[] };
          rev += 1;
          taskBody = body.changes[0].content;
          return Response.json({
            bindingId: 7,
            currentRev: rev,
            acceptedCount: body.changes.length,
            conflictCount: 0,
            staleCount: 0,
            results: body.changes.map((c) => ({
              knownsPath: c.knownsPath,
              entityType: c.entityType,
              entityId: "700",
              status: "accepted",
              dbRev: rev,
            })),
          });
        }
        if (url.pathname === "/pro/mirror/bindings/7/status" && req.method === "GET") {
          return Response.json({
            binding: { id: 7, projectKey: "ITSAP", repoPath: repoDir, knownsRoot },
            currentRev: rev,
            lastPulledRev: rev,
            lagRev: 0,
            counts: { active: 1 },
            objects: [],
            recentEvents: [],
          });
        }
        if (url.pathname === "/pro/mirror/bindings/7/reconcile" && req.method === "POST") {
          return Response.json({
            bindingId: 7,
            currentRev: rev,
            created: 0,
            updated: 0,
            tombstoned: 0,
            conflictsOpened: 0,
            reconciledAt: new Date().toISOString(),
          });
        }
        return Response.json({ error: "not found" }, { status: 404 });
      },
    });

    const cliPath = path.resolve(import.meta.dir, "../index.ts");
    const env = {
      ...process.env,
      SLP_HOME: slpHome,
      ITSAPLAN_URL: `http://127.0.0.1:${server.port}`,
      SLP_CLOUD_TEAM_ID: "1",
      ITSAPLAN_API_KEY: "itsap_cli_mirror_secret_key",
    };

    const runCli = async (args: string[]) => {
      const proc = Bun.spawn(["bun", "run", cliPath, ...args], {
        env,
        stdout: "pipe",
        stderr: "pipe",
      });
      const [stdout, stderr, code] = await Promise.all([
        new Response(proc.stdout).text(),
        new Response(proc.stderr).text(),
        proc.exited,
      ]);
      return { stdout, stderr, code };
    };

    try {
      // 1. mirror pull
      const rPull = await runCli([
        "mirror",
        "pull",
        "--binding",
        "7",
        "--repo",
        repoDir,
        "--knowns-root",
        knownsRoot,
        "--json",
      ]);
      expect(rPull.code).toBe(0);
      expect(rPull.stderr).toBe("");
      const pullJson = JSON.parse(rPull.stdout);
      expect(pullJson.ok).toBe(true);
      expect(pullJson.appliedCount).toBe(1);
      expect(fs.readFileSync(path.join(knownsRoot, "tasks/CLI-1.md"), "utf8")).toBe(taskBody);

      // 2. Edit locally and run mirror push
      const updated = "---\nid: CLI-1\n---\nEdited via CLI\n";
      fs.writeFileSync(path.join(knownsRoot, "tasks/CLI-1.md"), updated, "utf8");
      const rPush = await runCli(["mirror", "push", "--binding", "7", "--json"]);
      expect(rPush.code).toBe(0);
      const pushJson = JSON.parse(rPush.stdout);
      expect(pushJson.ok).toBe(true);
      expect(pushJson.acceptedCount).toBe(1);

      // 3. mirror status
      const rStatus = await runCli(["mirror", "status", "--binding", "7", "--json"]);
      expect(rStatus.code).toBe(0);
      const statusJson = JSON.parse(rStatus.stdout);
      expect(statusJson.ok).toBe(true);
      expect(statusJson.localObjectCount).toBe(1);
      expect(statusJson.remoteStatus.currentRev).toBe(2);

      // 4. mirror reconcile
      const rRec = await runCli(["mirror", "reconcile", "--binding", "7", "--json"]);
      expect(rRec.code).toBe(0);
      const recJson = JSON.parse(rRec.stdout);
      expect(recJson.ok).toBe(true);
      expect(recJson.currentRev).toBe(2);
    } finally {
      server.stop(true);
      cleanup();
    }
  });
});

describe("Review Rev 2 Regressions (B1, B3, M2, M5, O_NOFOLLOW, CloudClient)", () => {
  test("B1: migrates legacy INTEGER object_id to TEXT without data loss, preserves UUIDs without NaN, and passes UUID to resolveMirrorConflict & status filter to listMirrorConflicts", async () => {
    const { slpHome, repoDir, knownsRoot, cleanup } = makeTempDirs("slp-mirror-b1-");
    const dbPath = path.join(slpHome, "agentd", "spool.db");
    fs.mkdirSync(path.dirname(dbPath), { recursive: true });

    try {
      // Seed a legacy rev-1 SQLite DB where mirror_objects.object_id was INTEGER
      const legacy = new Database(dbPath, { create: true });
      legacy.exec(`
        CREATE TABLE mirror_bindings (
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
        CREATE TABLE mirror_objects (
          binding_id INTEGER NOT NULL,
          knowns_path TEXT NOT NULL,
          object_id INTEGER,
          entity_type TEXT NOT NULL,
          entity_id TEXT,
          knowns_id TEXT,
          local_state TEXT NOT NULL DEFAULT 'in_sync',
          server_sync_state TEXT NOT NULL DEFAULT 'active',
          db_rev INTEGER NOT NULL DEFAULT 0,
          base_db_rev INTEGER NOT NULL DEFAULT 0,
          file_hash TEXT NOT NULL DEFAULT '',
          frontmatter_hash TEXT NOT NULL DEFAULT '',
          base_file_hash TEXT NOT NULL DEFAULT '',
          last_operation TEXT,
          operation_started_at INTEGER,
          last_error TEXT,
          updated_at INTEGER NOT NULL,
          PRIMARY KEY (binding_id, knowns_path)
        );
      `);
      legacy
        .query(
          `INSERT INTO mirror_bindings (binding_id, project_key, repo_path, knowns_root, updated_at)
           VALUES (1, 'ITSAP', ?, ?, 1000)`,
        )
        .run(repoDir, knownsRoot);
      legacy
        .query(
          `INSERT INTO mirror_objects
             (binding_id, knowns_path, object_id, entity_type, entity_id, knowns_id, local_state, server_sync_state, db_rev, base_db_rev, updated_at)
           VALUES (1, 'tasks/old.md', 42, 'issue', '10', 'OLD-1', 'in_sync', 'active', 1, 1, 1000)`,
        )
        .run();
      legacy.close();

      // Reopen via DurableSpool -> migrates object_id column from INTEGER to TEXT losslessly
      const spool = new DurableSpool({ dbPath });
      const migratedRow = spool.getMirrorObject(1, "tasks/old.md");
      expect(migratedRow?.objectId).toBe("42");

      // Store real UUID string -> must persist cleanly without NaN!
      const objUuid = crypto.randomUUID();
      const conflictUuid = crypto.randomUUID();
      spool.upsertMirrorObject({
        bindingId: 1,
        knownsPath: "tasks/uuid-task.md",
        objectId: objUuid,
        entityType: "issue",
        entityId: "55",
        knownsId: "PROJ-55",
        localState: "in_sync",
        serverSyncState: "active",
        dbRev: 3,
        baseDbRev: 3,
        fileHash: "h1",
        frontmatterHash: "fm1",
        baseFileHash: "h1",
        lastOperation: "pull",
        operationStartedAt: null,
        lastError: null,
      });
      const uuidRow = spool.getMirrorObject(1, "tasks/uuid-task.md");
      expect(uuidRow?.objectId).toBe(objUuid);
      expect(typeof uuidRow?.objectId).toBe("string");
      spool.close();

      // Verify schema column type is now TEXT
      const verifyDb = new Database(dbPath);
      const info = verifyDb.query("PRAGMA table_info(mirror_objects)").all() as Array<{
        name: string;
        type: string;
      }>;
      expect(info.find((c) => c.name === "object_id")?.type).toBe("TEXT");
      verifyDb.close();

      // Verify CloudClient.resolveMirrorConflict(uuid) and listMirrorConflicts(bindingId, status)
      const seenUrls: string[] = [];
      const client = makeCloudClient(async (input) => {
        seenUrls.push(String(input));
        if (String(input).includes("/resolve")) {
          return Response.json({
            conflict: { id: conflictUuid, bindingId: 1, knownsPath: "tasks/uuid-task.md", conflictKind: "dual_edit", status: "resolved" },
            object: {},
            currentRev: 4,
            resurrected: false,
          });
        }
        return Response.json({ items: [] });
      });

      const listRes = await client.listMirrorConflicts(1, "open");
      expect(listRes.ok).toBe(true);
      expect(seenUrls[0]).toBe("http://mirror.local/pro/mirror/bindings/1/conflicts?status=open");

      const resolveRes = await client.resolveMirrorConflict(conflictUuid, {
        resolution: "keep_server",
      });
      expect(resolveRes.ok).toBe(true);
      expect(resolveRes.data?.conflict.id).toBe(conflictUuid);
      expect(seenUrls[1]).toBe(
        `http://mirror.local/pro/mirror/conflicts/${encodeURIComponent(conflictUuid)}/resolve`,
      );
    } finally {
      cleanup();
    }
  });

  test("B3 & M2: push tasks/my-task.md with canonicalPath + canonicalContent renames local file cleanly and next push has 0 changes and no false conflict", async () => {
    const { slpHome, repoDir, knownsRoot, cleanup } = makeTempDirs("slp-mirror-b3-m2-");
    try {
      const spool = new DurableSpool({ dbPath: path.join(slpHome, "agentd", "spool.db") });
      fs.mkdirSync(path.join(knownsRoot, "tasks"), { recursive: true });
      fs.mkdirSync(path.join(knownsRoot, "docs"), { recursive: true });

      // User writes non-canonical filename & unsorted frontmatter
      fs.writeFileSync(
        path.join(knownsRoot, "tasks/my-task.md"),
        "---\ntitle: My Task\n---\nInitial task body",
        "utf8",
      );
      fs.writeFileSync(
        path.join(knownsRoot, "docs/spec.md"),
        "---\ntitle: Spec\ndocKind: spec\n---\nSpec body",
        "utf8",
      );

      const canonicalTask =
        '---\nentityType: "issue"\nid: 1\nknownsId: "PROJ-1"\ntitle: "My Task"\n---\n\nInitial task body\n';
      const canonicalTaskHashes = computeCanonicalHashes(canonicalTask);
      const canonicalDoc =
        '---\ndocKind: "spec"\nentityType: "document"\nid: 2\nknownsId: "2"\ntitle: "Spec"\n---\n\nSpec body\n';
      const canonicalDocHashes = computeCanonicalHashes(canonicalDoc);

      let pushCalls = 0;
      const seenChanges: MirrorPushChangeDto[][] = [];

      const fetchFn: FetchFn = async (input, init) => {
        const url = new URL(String(input));
        if (url.pathname === "/pro/mirror/bindings/11/push") {
          pushCalls += 1;
          const body = JSON.parse(String(init?.body || "{}")) as { changes: MirrorPushChangeDto[] };
          seenChanges.push(body.changes);
          if (pushCalls === 1) {
            return Response.json({
              bindingId: 11,
              currentRev: 2,
              acceptedCount: 2,
              conflictCount: 0,
              staleCount: 0,
              results: [
                {
                  knownsPath: "tasks/my-task.md",
                  canonicalPath: "tasks/proj-1.md",
                  entityType: "issue",
                  entityId: "1",
                  status: "accepted",
                  dbRev: 2,
                  fileHash: canonicalTaskHashes.fileHash,
                  frontmatterHash: canonicalTaskHashes.frontmatterHash,
                  canonicalContent: canonicalTask,
                },
                {
                  knownsPath: "docs/spec.md",
                  canonicalPath: "docs/spec.md",
                  entityType: "document",
                  entityId: "2",
                  status: "accepted",
                  dbRev: 2,
                  fileHash: canonicalDocHashes.fileHash,
                  frontmatterHash: canonicalDocHashes.frontmatterHash,
                  canonicalContent: canonicalDoc,
                },
              ],
            } satisfies MirrorPushResponseDto);
          }
          // Subsequent edit on canonicalized doc must carry exact canonical baseFileHash -> accepted!
          const ch = body.changes[0];
          expect(ch.baseFileHash).toBe(canonicalDocHashes.fileHash);
          expect(ch.baseDbRev).toBe(2);
          return Response.json({
            bindingId: 11,
            currentRev: 3,
            acceptedCount: 1,
            conflictCount: 0,
            staleCount: 0,
            results: [
              {
                knownsPath: ch.knownsPath,
                entityType: ch.entityType,
                entityId: "2",
                status: "accepted",
                dbRev: 3,
                fileHash: ch.fileHash,
                frontmatterHash: ch.frontmatterHash,
              },
            ],
          } satisfies MirrorPushResponseDto);
        }
        return Response.json({}, { status: 404 });
      };

      const engine = new MirrorEngine({
        slpHome,
        spool,
        cloudClient: makeCloudClient(fetchFn),
      });
      engine.registerBinding({
        bindingId: 11,
        projectKey: "PROJ",
        repoPath: repoDir,
        knownsRoot,
      });

      // 1. First push renames tasks/my-task.md -> tasks/proj-1.md and canonicalizes docs/spec.md in place
      const res1 = await engine.pushBinding(11);
      expect(res1.ok).toBe(true);
      expect(res1.acceptedCount).toBe(2);
      expect(fs.existsSync(path.join(knownsRoot, "tasks/my-task.md"))).toBe(false);
      expect(fs.readFileSync(path.join(knownsRoot, "tasks/proj-1.md"), "utf8")).toBe(canonicalTask);
      expect(fs.readFileSync(path.join(knownsRoot, "docs/spec.md"), "utf8")).toBe(canonicalDoc);

      expect(spool.getMirrorObject(11, "tasks/my-task.md")).toBeNull();
      const renamedObj = spool.getMirrorObject(11, "tasks/proj-1.md");
      expect(renamedObj?.localState).toBe("in_sync");
      expect(renamedObj?.baseFileHash).toBe(canonicalTaskHashes.fileHash);
      expect(renamedObj?.knownsId).toBe("PROJ-1");

      const docObj = spool.getMirrorObject(11, "docs/spec.md");
      expect(docObj?.localState).toBe("in_sync");
      expect(docObj?.baseFileHash).toBe(canonicalDocHashes.fileHash);

      // 2. Immediate second push sends 0 changes (zero missing_server_ack, zero duplicate issues, zero false 409!)
      const res2 = await engine.pushBinding(11);
      expect(res2.ok).toBe(true);
      expect(res2.pushedCount).toBe(0);
      expect(pushCalls).toBe(1);

      // 3. Edit docs/spec.md locally and push again -> sends exact server baseFileHash -> accepted!
      fs.writeFileSync(path.join(knownsRoot, "docs/spec.md"), canonicalDoc + "\nAdded line\n", "utf8");
      const res3 = await engine.pushBinding(11);
      expect(res3.ok).toBe(true);
      expect(res3.acceptedCount).toBe(1);
      expect(pushCalls).toBe(2);

      spool.close();
    } finally {
      cleanup();
    }
  });

  test("M5 / N2 / m2: chunks push (>200), pull/ack (>500 with 0 on non-final), and reconcile (>500 with partial + finalize)", async () => {
    const pushSizes: number[] = [];
    const ackSizes: number[] = [];
    const ackRevs: number[] = [];
    const reconcilePayloads: Array<{ count: number; partial?: boolean; finalize?: boolean }> = [];

    const client = makeCloudClient(async (input, init) => {
      const url = new URL(String(input));
      const body = JSON.parse(String(init?.body || "{}"));
      if (url.pathname === "/pro/mirror/bindings/20/push") {
        const changes = body.changes as MirrorPushChangeDto[];
        pushSizes.push(changes.length);
        return Response.json({
          bindingId: 20,
          currentRev: pushSizes.length,
          acceptedCount: changes.length,
          conflictCount: 0,
          staleCount: 0,
          results: changes.map((c) => ({
            knownsPath: c.knownsPath,
            entityType: c.entityType,
            status: "accepted",
            dbRev: pushSizes.length,
          })),
        });
      }
      if (url.pathname === "/pro/mirror/bindings/20/pull/ack") {
        const items = body.ackedItems as Array<{ dbRev: number }>;
        ackSizes.push(items.length);
        ackRevs.push(body.lastPulledRev);
        return Response.json({
          bindingId: 20,
          lastPulledRev: body.lastPulledRev,
          currentRev: 1200,
          ackedCount: items.length,
        });
      }
      if (url.pathname === "/pro/mirror/bindings/20/reconcile") {
        const files = (body.localFiles ?? []) as unknown[];
        reconcilePayloads.push({
          count: files.length,
          partial: body.partial,
          finalize: body.finalize,
        });
        return Response.json({
          bindingId: 20,
          currentRev: body.finalize ? 9 : 5,
          created: body.finalize ? 0 : 1,
          updated: body.finalize ? 0 : 2,
          tombstoned: body.finalize ? 4 : 0,
          conflictsOpened: body.finalize ? 1 : 0,
          reconciledAt: body.finalize ? "2026-12-09T10:05:00.000Z" : "2026-12-09T10:00:00.000Z",
        });
      }
      return Response.json({}, { status: 404 });
    });

    // 1. 450 push changes -> 3 requests (200 + 200 + 50)
    const changes: MirrorPushChangeDto[] = Array.from({ length: 450 }, (_, i) => ({
      entityType: "issue",
      knownsPath: `tasks/t-${i}.md`,
      baseDbRev: 0,
      fileHash: `fh-${i}`,
      frontmatterHash: `fm-${i}`,
      content: `# Task ${i}\n`,
    }));
    const pushRes = await client.pushMirrorChanges(20, { changes });
    expect(pushRes.ok).toBe(true);
    expect(pushSizes).toEqual([200, 200, 50]);
    expect(pushRes.data?.acceptedCount).toBe(450);
    expect(pushRes.data?.results.length).toBe(450);

    // 2. m2: 1100 ackedItems -> 3 requests (500 + 500 + 100); non-final chunks send lastPulledRev=0, only final sends headRev
    const ackedItems = Array.from({ length: 1100 }, (_, i) => ({
      entityType: "issue" as const,
      entityId: String(i),
      knownsId: `T-${i}`,
      knownsPath: `tasks/t-${i}.md`,
      dbRev: i + 1,
      fileHash: `fh-${i}`,
      frontmatterHash: `fm-${i}`,
      action: "upsert" as const,
    }));
    const ackRes = await client.ackMirrorPull(20, { lastPulledRev: 1200, ackedItems });
    expect(ackRes.ok).toBe(true);
    expect(ackSizes).toEqual([500, 500, 100]);
    expect(ackRevs).toEqual([0, 0, 1200]);
    expect(ackRes.data?.ackedCount).toBe(1100);
    expect(ackRes.data?.lastPulledRev).toBe(1200);

    // 3. N2: 1050 reconcile localFiles -> 3 partial:true chunks (500+500+50) + 1 finalize:true request
    const localFiles = Array.from({ length: 1050 }, (_, i) => ({
      knownsPath: `docs/d-${i}.md`,
      fileHash: `h-${i}`,
    }));
    const recRes = await client.reconcileMirrorBinding(20, { localFiles });
    expect(recRes.ok).toBe(true);
    expect(reconcilePayloads).toEqual([
      { count: 500, partial: true, finalize: undefined },
      { count: 500, partial: true, finalize: undefined },
      { count: 50, partial: true, finalize: undefined },
      { count: 0, partial: undefined, finalize: true },
    ]);
    expect(recRes.data?.currentRev).toBe(9);
    expect(recRes.data?.created).toBe(3);
    expect(recRes.data?.updated).toBe(6);
    expect(recRes.data?.tombstoned).toBe(4);
    expect(recRes.data?.conflictsOpened).toBe(1);
    expect(recRes.data?.reconciledAt).toBe("2026-12-09T10:05:00.000Z");
  });

  test("N2: reconcile >500 stops immediately and NEVER calls finalize when a partial chunk fails; <=500 sends single non-partial request", async () => {
    const calls: Array<{ count: number; partial?: boolean; finalize?: boolean }> = [];
    let failFirst = true;

    const client = makeCloudClient(async (_input, init) => {
      const body = JSON.parse(String(init?.body || "{}"));
      calls.push({
        count: Array.isArray(body.localFiles) ? body.localFiles.length : 0,
        partial: body.partial,
        finalize: body.finalize,
      });
      if (failFirst) {
        return Response.json({ error: "db error on chunk 1" }, { status: 500 });
      }
      return Response.json({
        bindingId: 22,
        currentRev: 3,
        created: 0,
        updated: 1,
        tombstoned: 0,
        conflictsOpened: 0,
        reconciledAt: "2026-12-09T10:10:00.000Z",
      });
    });

    const files501 = Array.from({ length: 501 }, (_, i) => ({
      knownsPath: `tasks/t-${i}.md`,
      fileHash: `h-${i}`,
    }));
    const failRes = await client.reconcileMirrorBinding(22, { localFiles: files501 });
    expect(failRes.ok).toBe(false);
    // Only chunk 1 attempted; chunk 2 and finalize:true MUST NOT be sent
    expect(calls).toEqual([{ count: 500, partial: true, finalize: undefined }]);

    // <=500 sends a single normal request without partial/finalize
    failFirst = false;
    calls.length = 0;
    const smallRes = await client.reconcileMirrorBinding(22, {
      localFiles: files501.slice(0, 10),
    });
    expect(smallRes.ok).toBe(true);
    expect(calls).toEqual([{ count: 10, partial: undefined, finalize: undefined }]);
  });

  test("M5 / m1: pushBinding detects deleted local file, retries after network failure (error+push), and cleans SQLite on accept", async () => {
    const { slpHome, repoDir, knownsRoot, cleanup } = makeTempDirs("slp-mirror-local-del-");
    try {
      const spool = new DurableSpool({ dbPath: path.join(slpHome, "agentd", "spool.db") });
      const content = "---\nid: T-rm\n---\nWill be deleted locally\n";
      const hashes = computeCanonicalHashes(content);
      const objUuid = crypto.randomUUID();
      let sentChanges: MirrorPushChangeDto[] = [];
      let failPush = true;

      const fetchFn: FetchFn = async (input, init) => {
        const url = new URL(String(input));
        if (url.pathname === "/pro/mirror/bindings/21/pull") {
          return Response.json({
            bindingId: 21,
            sinceRev: 0,
            headRev: 1,
            lastPulledRev: 0,
            items: [
              {
                objectId: objUuid,
                entityType: "issue",
                entityId: "210",
                knownsId: "T-rm",
                knownsPath: "tasks/T-rm.md",
                action: "upsert",
                syncState: "active",
                dbRev: 1,
                fileHash: hashes.fileHash,
                frontmatterHash: hashes.frontmatterHash,
                content,
                deletedAt: null,
              },
            ],
          });
        }
        if (url.pathname === "/pro/mirror/bindings/21/pull/ack") {
          return Response.json({ bindingId: 21, lastPulledRev: 1, currentRev: 1, ackedCount: 1 });
        }
        if (url.pathname === "/pro/mirror/bindings/21/push") {
          const body = JSON.parse(String(init?.body || "{}")) as { changes: MirrorPushChangeDto[] };
          sentChanges = body.changes;
          if (failPush) {
            return Response.json({ error: "transient 503" }, { status: 503 });
          }
          return Response.json({
            bindingId: 21,
            currentRev: 2,
            acceptedCount: 1,
            conflictCount: 0,
            staleCount: 0,
            results: [
              {
                knownsPath: "tasks/T-rm.md",
                entityType: "issue",
                entityId: "210",
                status: "accepted",
                dbRev: 2,
              },
            ],
          });
        }
        return Response.json({}, { status: 404 });
      };

      const engine = new MirrorEngine({
        slpHome,
        spool,
        cloudClient: makeCloudClient(fetchFn),
      });
      engine.registerBinding({
        bindingId: 21,
        projectKey: "ITSAP",
        repoPath: repoDir,
        knownsRoot,
      });

      await engine.pullBinding(21);
      expect(fs.existsSync(path.join(knownsRoot, "tasks/T-rm.md"))).toBe(true);

      // Seed an unrelated missing file stuck in error from a failed pull -> must NOT be pushed as deleted
      spool.upsertMirrorObject({
        bindingId: 21,
        knownsPath: "tasks/T-pull-err.md",
        objectId: crypto.randomUUID(),
        entityType: "issue",
        entityId: "211",
        knownsId: "T-pull-err",
        localState: "error",
        serverSyncState: "active",
        dbRev: 1,
        baseDbRev: 0,
        fileHash: "",
        frontmatterHash: "",
        baseFileHash: "",
        lastOperation: "pull",
        operationStartedAt: null,
        lastError: "io_error",
      });

      // Delete the tracked local file; first push fails with 503 -> transitions to error with lastOperation='push'
      fs.unlinkSync(path.join(knownsRoot, "tasks/T-rm.md"));
      const failRes = await engine.pushBinding(21);
      expect(failRes.ok).toBe(false);
      const errObj = spool.getMirrorObject(21, "tasks/T-rm.md");
      expect(errObj?.localState).toBe("error");
      expect(errObj?.lastOperation).toBe("push");

      // m1: Second push after network recovery MUST retry deleted:true and remove row on accept
      failPush = false;
      const pushRes = await engine.pushBinding(21);
      expect(pushRes.ok).toBe(true);
      expect(pushRes.acceptedCount).toBe(1);
      expect(sentChanges.length).toBe(1);
      expect(sentChanges[0].knownsPath).toBe("tasks/T-rm.md");
      expect(sentChanges[0].deleted).toBe(true);
      expect(sentChanges[0].baseDbRev).toBe(1);
      expect(sentChanges[0].baseFileHash).toBe(hashes.fileHash);
      expect(sentChanges[0].fileHash).toBe(hashes.fileHash);
      expect(sentChanges[0].frontmatterHash).toBe(hashes.frontmatterHash);
      expect(sentChanges[0].content).toBe("");
      expect(spool.getMirrorObject(21, "tasks/T-rm.md")).toBeNull();
      // Pull-error row was untouched
      expect(spool.getMirrorObject(21, "tasks/T-pull-err.md")?.localState).toBe("error");

      spool.close();
    } finally {
      cleanup();
    }
  });

  test("m2: pullBinding stores Math.max(headRev, ackRes.data.lastPulledRev) into SQLite", async () => {
    const { slpHome, repoDir, knownsRoot, cleanup } = makeTempDirs("slp-mirror-m2-rev-");
    try {
      const spool = new DurableSpool({ dbPath: path.join(slpHome, "agentd", "spool.db") });
      const content = "---\nid: M2-1\n---\nBody\n";
      const hashes = computeCanonicalHashes(content);

      const fetchFn: FetchFn = async (input) => {
        const url = new URL(String(input));
        if (url.pathname === "/pro/mirror/bindings/23/pull") {
          return Response.json({
            bindingId: 23,
            sinceRev: 0,
            headRev: 10,
            lastPulledRev: 0,
            items: [
              {
                objectId: crypto.randomUUID(),
                entityType: "issue",
                entityId: "230",
                knownsId: "M2-1",
                knownsPath: "tasks/M2-1.md",
                action: "upsert",
                syncState: "active",
                dbRev: 10,
                fileHash: hashes.fileHash,
                frontmatterHash: hashes.frontmatterHash,
                content,
                deletedAt: null,
              },
            ],
          });
        }
        if (url.pathname === "/pro/mirror/bindings/23/pull/ack") {
          // Server reports a higher lastPulledRev (e.g. from concurrent tombstone rev bump)
          return Response.json({ bindingId: 23, lastPulledRev: 15, currentRev: 15, ackedCount: 1 });
        }
        return Response.json({}, { status: 404 });
      };

      const engine = new MirrorEngine({
        slpHome,
        spool,
        cloudClient: makeCloudClient(fetchFn),
      });
      engine.registerBinding({
        bindingId: 23,
        projectKey: "ITSAP",
        repoPath: repoDir,
        knownsRoot,
      });

      const res = await engine.pullBinding(23);
      expect(res.ok).toBe(true);
      expect(res.lastPulledRev).toBe(15);
      expect(spool.getMirrorBinding(23)?.lastPulledRev).toBe(15);
      expect(spool.getMirrorBinding(23)?.currentRev).toBe(15);

      spool.close();
    } finally {
      cleanup();
    }
  });

  test("m3: case-only canonicalPath rename (tasks/MIR-1.md -> tasks/mir-1.md) preserves target on both standard and case-insensitive FS", async () => {
    const { slpHome, repoDir, knownsRoot, cleanup } = makeTempDirs("slp-mirror-m3-case-");
    try {
      const spool = new DurableSpool({ dbPath: path.join(slpHome, "agentd", "spool.db") });
      fs.mkdirSync(path.join(knownsRoot, "tasks"), { recursive: true });
      const upperPath = path.join(knownsRoot, "tasks/MIR-1.md");
      const lowerPath = path.join(knownsRoot, "tasks/mir-1.md");
      const canonical = '---\nentityType: "issue"\nid: 1\nknownsId: "MIR-1"\n---\n\nCanonical body\n';
      const canonicalHashes = computeCanonicalHashes(canonical);

      const fetchFn: FetchFn = async (input) => {
        const url = new URL(String(input));
        if (url.pathname === "/pro/mirror/bindings/24/push") {
          return Response.json({
            bindingId: 24,
            currentRev: 2,
            acceptedCount: 1,
            conflictCount: 0,
            staleCount: 0,
            results: [
              {
                knownsPath: "tasks/MIR-1.md",
                canonicalPath: "tasks/mir-1.md",
                entityType: "issue",
                entityId: "1",
                status: "accepted",
                dbRev: 2,
                fileHash: canonicalHashes.fileHash,
                frontmatterHash: canonicalHashes.frontmatterHash,
                canonicalContent: canonical,
              },
            ],
          } satisfies MirrorPushResponseDto);
        }
        return Response.json({}, { status: 404 });
      };

      // Part A: standard filesystem -> lowerPath exists with canonical content
      fs.writeFileSync(upperPath, "---\ntitle: MIR 1\n---\nCanonical body\n", "utf8");
      const engineStd = new MirrorEngine({
        slpHome,
        spool,
        cloudClient: makeCloudClient(fetchFn),
      });
      engineStd.registerBinding({
        bindingId: 24,
        projectKey: "MIR",
        repoPath: repoDir,
        knownsRoot,
      });

      const stdRes = await engineStd.pushBinding(24);
      expect(stdRes.ok).toBe(true);
      expect(fs.existsSync(lowerPath)).toBe(true);
      expect(fs.readFileSync(lowerPath, "utf8")).toBe(canonical);
      expect(spool.getMirrorObject(24, "tasks/mir-1.md")?.localState).toBe("in_sync");

      // Part B: simulate case-insensitive FS where MIR-1.md and mir-1.md resolve to the SAME physical inode
      spool.deleteMirrorObject(24, "tasks/mir-1.md");
      fs.unlinkSync(lowerPath);
      fs.writeFileSync(upperPath, "---\ntitle: MIR 1\n---\nOriginal\n", "utf8");
      let unlinkCalls = 0;

      const engineCaseInsensitive = new MirrorEngine({
        slpHome,
        spool,
        cloudClient: makeCloudClient(fetchFn),
        // Simulate case-insensitive FS: writing to lowerPath overwrites upperPath in place and exposes same inode
        writeFileFn: (_targetPath, content) => {
          fs.writeFileSync(upperPath, content, "utf8");
          // Hard-link lowerPath -> upperPath so both paths have identical (dev, ino) just like APFS/NTFS
          const linkSync = (fs as unknown as { linkSync: (a: string, b: string) => void }).linkSync;
          linkSync(upperPath, lowerPath);
        },
        unlinkFileFn: (p) => {
          unlinkCalls += 1;
          fs.unlinkSync(p);
        },
      });

      const ciRes = await engineCaseInsensitive.pushBinding(24);
      expect(ciRes.ok).toBe(true);
      // MUST NOT unlink when oldPath and canonicalPath point to the same physical file!
      expect(unlinkCalls).toBe(0);
      expect(fs.existsSync(lowerPath)).toBe(true);
      expect(fs.readFileSync(lowerPath, "utf8")).toBe(canonical);

      spool.close();
    } finally {
      cleanup();
    }
  });

  test("MINOR: readSafeMirrorFile blocks leaf symlink at openSync via O_NOFOLLOW", () => {
    const { baseDir, knownsRoot, cleanup } = makeTempDirs("slp-mirror-nofollow-");
    try {
      const outside = path.join(baseDir, "outside.md");
      fs.writeFileSync(outside, "TOP_SECRET\n", "utf8");
      fs.mkdirSync(path.join(knownsRoot, "tasks"), { recursive: true });
      const leafLink = path.join(knownsRoot, "tasks", "leaf-link.md");
      fs.symlinkSync(outside, leafLink);

      const err = expectThrowsClass(() => readSafeMirrorFile(leafLink), MirrorSecurityError);
      expect(err.code).toBe("symlink_not_allowed");
    } finally {
      cleanup();
    }
  });
});
