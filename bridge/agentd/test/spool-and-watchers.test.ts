import { describe, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { buildEvent, metaFromEnv, writeOutbox } from "../../paseo-plugin/index.server.ts";
import { OutboxWatcher } from "../outboxWatcher.ts";
import { matchesReportPattern, parseSixSectionReport, redactSecrets } from "../redact.ts";
import { SlpFileWatcher } from "../slpFileWatcher.ts";
import { computeBackoffMs, DurableSpool } from "../spool.ts";
import { DEFAULT_MAX_REPORT_BYTES, type HubIdentity, type ReportUploadPayload } from "../types.ts";

const HUB: HubIdentity = {
  hubId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
  name: "test-hub",
  host: "test-host",
  os: "linux",
};

function makeTempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function validSixSectionReport(extraBody = "All tests passed."): string {
  return [
    "# Báo cáo peer-1 — slp-toolkit — ITSAP-18",
    "Loại: RESULT",
    "",
    "## 1. Kết quả",
    extraBody,
    "## 2. Candidate",
    "base SHA: 2e1ac1c · candidate SHA: abc1234 · branch: itsap-18-slp-agentd · worktree: /tmp/wt",
    "## 3. Phạm vi đã đụng",
    "bridge/agentd/",
    "## 4. Đã kiểm chứng",
    "bun test -> pass",
    "## 5. Chưa rõ / rủi ro",
    "Không có.",
    "## 6. Bàn giao",
    "Sẵn sàng review.",
    "",
  ].join("\n");
}

describe("DurableSpool, backoff, and quota", () => {
  test("computes exponential backoff 1s..300s with +/-20% jitter", () => {
    const steps = [1000, 2000, 5000, 15000, 60000, 300000, 300000];
    for (let i = 0; i < steps.length; i++) {
      const attempt = i + 1;
      expect(computeBackoffMs(attempt, () => 0)).toBe(Math.round(steps[i] * 0.8));
      expect(computeBackoffMs(attempt, () => 0.5)).toBe(steps[i]);
      expect(computeBackoffMs(attempt, () => 1)).toBe(Math.round(steps[i] * 1.2));
    }
  });

  test("enforces spool byte quota: keeps priority=3, evicts oldest priority=1/2, marks degraded", () => {
    const dir = makeTempDir("slp-spool-quota-");
    const spool = new DurableSpool({
      dbPath: path.join(dir, "spool.db"),
      maxBytes: 2500, // small threshold to exercise 100 MB quota logic deterministically
    });
    try {
      // Insert high-priority coordination event
      spool.enqueueEvent({
        kind: "report_upload",
        dedupKey: "hi-1",
        payload: { important: true, body: "x".repeat(400) },
        priority: 3,
        nowMs: 1000,
      });

      // Flood with low-priority telemetry events exceeding 2500 bytes
      for (let i = 0; i < 8; i++) {
        spool.enqueueEvent({
          kind: "registry_event",
          dedupKey: `low-${i}`,
          payload: { seq: i, padding: "y".repeat(400) },
          priority: 1,
          nowMs: 2000 + i,
        });
      }

      const stats = spool.getStats();
      expect(stats.degraded).toBe(true);
      expect(stats.degradedReasons).toContain("spool_quota_exceeded");
      expect(stats.spoolBytes).toBeLessThanOrEqual(2500);

      // High priority event MUST survive quota eviction
      expect(spool.hasOutboundDedup("hi-1")).toBe(true);
      // Oldest low-priority events should have been evicted while newest may survive
      expect(spool.hasOutboundDedup("low-0")).toBe(false);
    } finally {
      spool.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("OutboxWatcher (AC-23)", () => {
  test("ingests exact plugin buildEvent format, ignores .tmp, never deletes before SQLite commit, survives restart", () => {
    const home = makeTempDir("slp-outbox-ac23-");
    const dbPath = path.join(home, "agentd", "spool.db");
    const outboxDir = path.join(home, "cloud", "outbox");
    fs.mkdirSync(outboxDir, { recursive: true });

    const meta = metaFromEnv({
      SLP_PROJECT: "slp-toolkit",
      SLP_ROLE: "peer",
      SLP_NAME: "peer-1",
      SLP_TASK: "ITSAP-18",
      SLP_ORIGIN: "lead",
      SLP_REPORT: path.join(home, "projects", "slp-toolkit", "inbox", "peer-1-report.md"),
      SLP_HOME: home,
    })!;

    const pluginEvent = buildEvent(
      { id: "agent-ac23", cwd: "/repo/slp-toolkit" },
      meta,
      "turn-1",
      { kind: "completed" },
      1733700000,
    );
    const outboxFile = writeOutbox(outboxDir, pluginEvent);

    // Also drop a .tmp file which MUST be ignored
    const tmpFile = path.join(outboxDir, "in-flight.json.1234.tmp");
    fs.writeFileSync(tmpFile, "{\"partial\":true", "utf8");

    // 1. Simulate crash AFTER SQLite commit but BEFORE file unlink
    const spool1 = new DurableSpool({ dbPath });
    const watcher1 = new OutboxWatcher({
      slpHome: home,
      spool: spool1,
      hub: HUB,
      sendPaths: true,
      enableFsWatch: false,
      beforeUnlink: () => {
        throw new Error("simulated crash before unlink");
      },
    });

    const firstSweep = watcher1.sweep();
    expect(firstSweep.ingested).toBe(1);
    expect(firstSweep.errors).toBe(1);
    // File still on disk because crash happened before unlink, AND event is durably committed in SQLite!
    expect(fs.existsSync(outboxFile)).toBe(true);
    expect(fs.existsSync(tmpFile)).toBe(true);
    expect(spool1.getStats().spoolCount).toBe(1);
    spool1.close();

    // 2. Simulate daemon restart: reopen SQLite & sweep again
    const spool2 = new DurableSpool({ dbPath });
    try {
      const watcher2 = new OutboxWatcher({
        slpHome: home,
        spool: spool2,
        hub: HUB,
        sendPaths: true,
        enableFsWatch: false,
      });

      const secondSweep = watcher2.sweep();
      expect(secondSweep.ingested).toBe(0);
      expect(secondSweep.duplicates).toBe(1);
      expect(secondSweep.errors).toBe(0);
      // Now outbox file is cleaned up, .tmp is still untouched, and SQLite has exactly 1 row!
      expect(fs.existsSync(outboxFile)).toBe(false);
      expect(fs.existsSync(tmpFile)).toBe(true);
      const ready = spool2.claimReadyEvents("registry_event", 10);
      expect(ready.length).toBe(1);
      expect(ready[0].dedupKey).toBe(`outbox:${pluginEvent.event_id}`);
      const payload = JSON.parse(ready[0].payloadJson);
      expect(payload.agentId).toBe("agent-ac23");
      expect(payload.project).toBe("slp-toolkit");
      expect(payload.activity).toBe("turn completed");
    } finally {
      spool2.close();
      fs.rmSync(home, { recursive: true, force: true });
    }
  });
});

describe("SlpFileWatcher, 6-section report parser, and secret redaction (AC-7, NFR-5)", () => {
  test("sessions.jsonl advances cursor atomically and resumes cleanly after restart", () => {
    const home = makeTempDir("slp-journal-");
    const dbPath = path.join(home, "agentd", "spool.db");
    const projDir = path.join(home, "projects", "demo");
    fs.mkdirSync(projDir, { recursive: true });
    const journalPath = path.join(projDir, "sessions.jsonl");

    const line1 = JSON.stringify({
      ts: "2026-12-09T08:00:00.000Z",
      hubId: HUB.hubId,
      project: "demo",
      event: "created",
      agentId: "agent-j1",
      name: "peer-j1",
      role: "peer",
      issueKey: "ITSAP-18",
      status: "đang làm",
    });
    fs.writeFileSync(journalPath, line1 + "\n", "utf8");

    const spool1 = new DurableSpool({ dbPath });
    const watcher1 = new SlpFileWatcher({
      slpHome: home,
      spool: spool1,
      hub: HUB,
      sendPaths: true,
      enableFsWatch: false,
    });
    const s1 = watcher1.sweep();
    expect(s1.journalEvents).toBe(1);
    const cursorAfter1 = spool1.getCursor("sessions:projects/demo/sessions.jsonl");
    expect(Number(cursorAfter1)).toBe(Buffer.byteLength(line1 + "\n", "utf8"));
    spool1.close();

    // Append second line, restart with new spool + watcher
    const line2 = JSON.stringify({
      ts: "2026-12-09T08:05:00.000Z",
      hubId: HUB.hubId,
      project: "demo",
      event: "status",
      agentId: "agent-j1",
      status: "xong",
      reportKind: "RESULT",
    });
    fs.appendFileSync(journalPath, line2 + "\n", "utf8");

    const spool2 = new DurableSpool({ dbPath });
    try {
      const watcher2 = new SlpFileWatcher({
        slpHome: home,
        spool: spool2,
        hub: HUB,
        sendPaths: true,
        enableFsWatch: false,
      });
      const s2 = watcher2.sweep();
      expect(s2.journalEvents).toBe(1);
      expect(s2.journalDuplicates).toBe(0);
      const ready = spool2.claimReadyEvents("registry_event", 10);
      expect(ready.length).toBe(2);
    } finally {
      spool2.close();
      fs.rmSync(home, { recursive: true, force: true });
    }
  });

  test("AC-7 & NFR-5: captures valid 6-section *-report.md, rejects non-pattern/incomplete/oversized, redacts all secrets before spool", () => {
    const home = makeTempDir("slp-inbox-capture-");
    const dbPath = path.join(home, "agentd", "spool.db");
    const projDir = path.join(home, "projects", "slp-toolkit");
    const inboxDir = path.join(projDir, "inbox");
    fs.mkdirSync(inboxDir, { recursive: true });

    const validReportPath = path.join(inboxDir, "peer-1-report.md");

    // Link session with issueKey & parentId
    fs.writeFileSync(
      path.join(projDir, "sessions.jsonl"),
      JSON.stringify({
        ts: "2026-12-09T08:00:00.000Z",
        hubId: HUB.hubId,
        project: "slp-toolkit",
        event: "created",
        agentId: "agent-peer-1",
        parentId: "agent-lead-1",
        name: "peer-1",
        role: "peer",
        issueKey: "ITSAP-18",
        report: validReportPath,
      }) + "\n",
      "utf8",
    );

    // 1. Non-matching pattern (must be ignored)
    fs.writeFileSync(path.join(inboxDir, "task-itsap18.md"), validSixSectionReport("Not a report filename"), "utf8");

    // 2. Matching pattern but missing 6 sections (must NOT be uploaded)
    fs.writeFileSync(
      path.join(inboxDir, "incomplete-report.md"),
      "# Draft\nLoại: RESULT\n## 1. Kết quả\nMissing sections 2..6\n",
      "utf8",
    );

    // 3. Matching pattern & 6 sections but > 256 KB (must NOT be uploaded)
    fs.writeFileSync(
      path.join(inboxDir, "huge-report.md"),
      validSixSectionReport("A".repeat(270 * 1024)),
      "utf8",
    );

    // 4. Valid 6-section report containing multiple secrets that MUST be redacted
    const secretItsap = "itsap_live_secret_token_9876543210";
    const secretSk = "sk-proj-abcdef1234567890XYZ";
    const secretGhp = "ghp_1234567890abcdef1234567890abcdef";
    const secretBearer = "eyJhbGciOiJIUzI1NiJ9.supersecretpayload.sig";
    const secretPass = "SuperSecretPass99!";
    const pemBlock =
      "-----BEGIN RSA PRIVATE KEY-----\nMIIEpAIBAAKCAQEAtestkeymaterial\n-----END RSA PRIVATE KEY-----";

    const reportWithSecrets = validSixSectionReport(
      [
        `API key: ${secretItsap}`,
        `OpenAI: ${secretSk}`,
        `GitHub: ${secretGhp}`,
        `Authorization: Bearer ${secretBearer}`,
        `x-api-key: customKeyValue12345`,
        `DB_PASSWORD=${secretPass}`,
        pemBlock,
      ].join("\n"),
    );
    fs.writeFileSync(validReportPath, reportWithSecrets, "utf8");

    const spool = new DurableSpool({ dbPath });
    try {
      const watcher = new SlpFileWatcher({
        slpHome: home,
        spool,
        hub: HUB,
        sendPaths: true,
        knownSecrets: [secretItsap],
        enableFsWatch: false,
      });

      const sweep1 = watcher.sweep();
      expect(sweep1.reportsCaptured).toBe(1);
      expect(sweep1.reportsSkipped).toBe(3);

      // Second sweep without file changes must dedupe cleanly
      const sweep2 = watcher.sweep();
      expect(sweep2.reportsCaptured).toBe(0);
      expect(sweep2.reportsDuplicate).toBe(1);

      const reportRows = spool.claimReadyEvents("report_upload", 10);
      expect(reportRows.length).toBe(1);
      const rawJson = reportRows[0].payloadJson;

      // Assert zero secret leakage in SQLite payload!
      expect(rawJson).not.toContain(secretItsap);
      expect(rawJson).not.toContain(secretSk);
      expect(rawJson).not.toContain(secretGhp);
      expect(rawJson).not.toContain(secretBearer);
      expect(rawJson).not.toContain("customKeyValue12345");
      expect(rawJson).not.toContain(secretPass);
      expect(rawJson).not.toContain("MIIEpAIBAAKCAQEAtestkeymaterial");
      expect(rawJson).toContain("[REDACTED]");
      expect(rawJson).toContain("[REDACTED_PRIVATE_KEY]");

      const payload = JSON.parse(rawJson) as ReportUploadPayload;
      expect(payload.origin.source).toBe("agentd_file_capture");
      expect(payload.reportKind).toBe("RESULT");
      expect(payload.recipientType).toBe("session");
      expect(payload.recipientId).toBe("agent-lead-1");
      expect(payload.structuredPayload.issueKey).toBe("ITSAP-18");
      expect(payload.origin.agentId).toBe("agent-peer-1");
      expect(payload.structuredPayload.candidateSha).toBe("abc1234");
    } finally {
      spool.close();
      fs.rmSync(home, { recursive: true, force: true });
    }
  });

  test("rejects a report when redaction expands the upload body beyond 256 KiB", () => {
    const home = makeTempDir("slp-report-redacted-limit-");
    const dbPath = path.join(home, "agentd", "spool.db");
    const inboxDir = path.join(home, "projects", "slp-toolkit", "inbox");
    fs.mkdirSync(inboxDir, { recursive: true });

    const suffix = "\npassword=aaaa";
    const emptyReport = validSixSectionReport("");
    const fillerLength =
      DEFAULT_MAX_REPORT_BYTES - Buffer.byteLength(emptyReport + suffix, "utf8");
    const report = validSixSectionReport("x".repeat(fillerLength) + suffix);
    expect(Buffer.byteLength(report, "utf8")).toBe(DEFAULT_MAX_REPORT_BYTES);
    expect(Buffer.byteLength(redactSecrets(report), "utf8")).toBeGreaterThan(
      DEFAULT_MAX_REPORT_BYTES,
    );
    fs.writeFileSync(path.join(inboxDir, "boundary-report.md"), report, "utf8");

    const spool = new DurableSpool({ dbPath });
    try {
      const watcher = new SlpFileWatcher({
        slpHome: home,
        spool,
        hub: HUB,
        sendPaths: true,
        enableFsWatch: false,
      });
      const result = watcher.sweep();
      expect(result.reportsCaptured).toBe(0);
      expect(result.reportsSkipped).toBe(1);
      expect(spool.claimReadyEvents("report_upload", 10).length).toBe(0);
    } finally {
      spool.close();
      fs.rmSync(home, { recursive: true, force: true });
    }
  });

  test("matchesReportPattern and parseSixSectionReport edge cases", () => {
    expect(matchesReportPattern("peer-1-report.md", "*-report.md")).toBe(true);
    expect(matchesReportPattern("notes.md", "*-report.md")).toBe(false);
    expect(matchesReportPattern("../peer-report.md", "*-report.md")).toBe(false);
    expect(parseSixSectionReport("Just random markdown")).toBeNull();
    expect(redactSecrets("secret: mySuperSecret123")).toBe("secret: [REDACTED]");
  });

  test("OutboxWatcher preserves status and formats activity for archived/closed lifecycle events", () => {
    const home = makeTempDir("slp-outbox-lifecycle-");
    const outboxDir = path.join(home, "cloud", "outbox");
    const dbPath = path.join(home, "agentd", "spool.db");
    fs.mkdirSync(outboxDir, { recursive: true });
    fs.writeFileSync(
      path.join(outboxDir, "arch-1.json"),
      JSON.stringify({
        event_id: "arch-1",
        agent_id: "agent-arch-1",
        turn_id: null,
        outcome: "archived",
        status: "archived",
        error: null,
        project: "slp-toolkit",
        role: "peer",
        name: "peer-arch",
        task_id: "ITSAP-99",
        origin: "slp",
        report_path: "",
        cwd: "/repo",
        ts: 1797913800,
      }),
      "utf8",
    );
    fs.writeFileSync(
      path.join(outboxDir, "close-1.json"),
      JSON.stringify({
        event_id: "close-1",
        agent_id: "agent-close-1",
        turn_id: null,
        outcome: "closed",
        status: "closed",
        error: null,
        project: "slp-toolkit",
        role: "peer",
        name: "peer-close",
        task_id: "ITSAP-99",
        origin: "slp",
        report_path: "",
        cwd: "/repo",
        ts: 1797913801,
      }),
      "utf8",
    );

    const spool = new DurableSpool({ dbPath });
    try {
      const watcher = new OutboxWatcher({
        slpHome: home,
        spool,
        hub: HUB,
        sendPaths: true,
        enableFsWatch: false,
      });
      const res = watcher.sweep();
      expect(res.ingested).toBe(2);
      const events = spool
        .claimReadyEvents("registry_event", 10)
        .map((row) => JSON.parse(row.payloadJson) as Record<string, unknown>);
      const archived = events.find((e) => e.agentId === "agent-arch-1")!;
      const closed = events.find((e) => e.agentId === "agent-close-1")!;
      expect(archived.status).toBe("archived");
      expect(archived.activity).toBe("agent archived");
      expect(closed.status).toBe("closed");
      expect(closed.activity).toBe("agent closed");
    } finally {
      spool.close();
      fs.rmSync(home, { recursive: true, force: true });
    }
  });
});
