import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { CloudClient } from "../cloudClient.ts";
import { DeliveryEngine } from "../delivery.ts";
import { OutboxWatcher } from "../outboxWatcher.ts";
import {
  defaultBunSpawnRunner,
  isValidAgentId,
  isValidAgentName,
  isValidSafeCliArg,
  ProcessAdapter,
  type SpawnResult,
} from "../processAdapter.ts";
import { redactSecrets } from "../redact.ts";
import { readNewCompleteLines, SlpFileWatcher } from "../slpFileWatcher.ts";
import { DurableSpool } from "../spool.ts";
import { AgentdSupervisor } from "../supervisor.ts";
import type { AgentdConfig, HubIdentity, InboxMessage, ReportUploadPayload } from "../types.ts";

const HUB: HubIdentity = {
  hubId: "dddddddd-dddd-4ddd-8ddd-dddddddddddd",
  name: "reg-hub",
  host: "reg-host",
  os: "linux",
};

function makeTempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function validReport(body = "Completed cleanly."): string {
  return [
    "# Báo cáo peer-m1 — slp-toolkit — ITSAP-18",
    "Loại: RESULT",
    "",
    "## 1. Kết quả",
    body,
    "## 2. Candidate",
    "base SHA: 2e1ac1c · candidate SHA: 1d99258 · branch: itsap-18-slp-agentd · worktree: /tmp/wt",
    "## 3. Phạm vi đã đụng",
    "bridge/agentd/",
    "## 4. Đã kiểm chứng",
    "bun test pass",
    "## 5. Chưa rõ / rủi ro",
    "Không có.",
    "## 6. Bàn giao",
    "Sẵn sàng.",
    "",
  ].join("\n");
}

describe("B1: transient spawnError/timeout vs genuine agent_not_found", () => {
  test("spawnError ENOENT, timedOut with socket does not exist, and generic 404 are transient (never permanent agent_not_found)", async () => {
    const home = makeTempDir("slp-b1-");
    const scenarios: SpawnResult[] = [
      { exitCode: 1, stdout: "", stderr: "", spawnError: "ENOENT: Executable not found in $PATH: 'paseo'" },
      { exitCode: 124, stdout: "", stderr: "socket /tmp/paseo.sock does not exist", timedOut: true },
      { exitCode: 1, stdout: "", stderr: "connect ENOENT /tmp/paseo.sock: file does not exist" },
      { exitCode: 1, stdout: "", stderr: "HTTP 404 proxy error" },
    ];

    try {
      for (const mockRes of scenarios) {
        const adapter = new ProcessAdapter({
          slpHome: home,
          paseoBin: "paseo",
          spawnRunner: async () => mockRes,
        });
        const res = await adapter.sendToAgent({
          agentId: "agent-valid-1",
          messageId: "msg-b1",
          body: "hello",
        });
        expect(res.ok).toBe(false);
        if (!res.ok) {
          expect(res.permanent).toBe(false);
          expect(res.kind).toBe("transient");
        }
      }

      // Genuine Paseo agent-missing messages still map to permanent agent_not_found
      for (const stderr of [
        "Error: agent not found (deleted)",
        "No such agent: agent-valid-1",
        "agent_not_found",
        "Agent agent-valid-1 does not exist",
      ]) {
        const adapter = new ProcessAdapter({
          slpHome: home,
          paseoBin: "paseo",
          spawnRunner: async () => ({ exitCode: 1, stdout: "", stderr }),
        });
        const res = await adapter.sendToAgent({
          agentId: "agent-valid-1",
          messageId: "msg-b1-nf",
          body: "hello",
        });
        expect(res.ok).toBe(false);
        if (!res.ok) {
          expect(res.permanent).toBe(true);
          expect(res.kind).toBe("agent_not_found");
        }
      }
    } finally {
      fs.rmSync(home, { recursive: true, force: true });
    }
  });
});

describe("B2: strict CLI arg validation before Bun.spawn", () => {
  test("rejects flag injection, control chars, and shell metachars in agentId, name, origin, taskId, parentAgentId", async () => {
    const home = makeTempDir("slp-b2-");
    fs.writeFileSync(path.join(home, "projects.json"), JSON.stringify({ demo: "/tmp/demo" }), "utf8");
    let spawns = 0;

    const adapter = new ProcessAdapter({
      slpHome: home,
      paseoBin: "paseo.cmd",
      slpScript: "C:\\slp\\slp.ps1",
      platform: "win32",
      spawnRunner: async () => {
        spawns += 1;
        return { exitCode: 0, stdout: "{}", stderr: "" };
      },
    });

    try {
      expect(isValidAgentId("--help")).toBe(false);
      expect(isValidAgentId("abc & calc")).toBe(false);
      expect(isValidAgentId("abc\n--evil")).toBe(false);
      expect(isValidAgentId("06878744-111b-443a-b8b7-df1317ce7ef5")).toBe(true);

      expect(isValidAgentName("-flag")).toBe(false);
      expect(isValidAgentName("peer-1")).toBe(true);

      expect(isValidSafeCliArg("-Origin")).toBe(false);
      expect(isValidSafeCliArg("lead\r\n--evil")).toBe(false);
      expect(isValidSafeCliArg("task$(whoami)")).toBe(false);
      expect(isValidSafeCliArg("itsaplan:42")).toBe(true);

      // sendToAgent rejects dangerous agentIds without spawning
      for (const badId of ["--help", "-v", "agent&whoami", "agent\0bad"]) {
        const res = await adapter.sendToAgent({ agentId: badId, messageId: "m1", body: "hi" });
        expect(res.ok).toBe(false);
        if (!res.ok) {
          expect(res.permanent).toBe(true);
          expect(res.kind).toBe("invalid_agent_id");
        }
      }

      // dispatchProject rejects dangerous name/origin/taskId/parentAgentId without spawning
      const badDispatches = [
        { name: "-evil-flag" },
        { origin: "-Command" },
        { origin: "lead\n--inject" },
        { taskId: "T-1;rm -rf /" },
        { taskId: "-Task" },
        { parentAgentId: "--inject" },
      ];
      for (const bad of badDispatches) {
        const res = await adapter.dispatchProject({
          project: "demo",
          messageId: "m2",
          body: "work",
          ...bad,
        });
        expect(res.ok).toBe(false);
        if (!res.ok) expect(res.permanent).toBe(true);
      }

      expect(spawns).toBe(0);
    } finally {
      fs.rmSync(home, { recursive: true, force: true });
    }
  });
});

describe("B3: secret redaction gaps and unsupported pre-launch session tokens", () => {
  test("redacts quoted JSON, escaped JSON, URL credentials, Basic auth, and pro_slp_/slps_ tokens", () => {
    const sample = [
      '{"password":"myJsonPassword123","api_key":"myJsonApiKey456"}',
      '{\\"api_key\\":\\"myEscapedKey789\\",\\"password\\":\\"myEscapedPass000\\"}',
      '{\\"x-api-key\\":\\"myEscapedXApiKey\\"}',
      "url=https://admin:TopSecretPass99@db.example.com:5432/prod",
      "Authorization: Basic dXNlcjpzZWNyZXRwYXNz",
      "token1=pro_slp_live_session_abcdef123456 token2=slps_ephemeral_987654321",
    ].join("\n");

    const redacted = redactSecrets(sample);
    expect(redacted).not.toContain("myJsonPassword123");
    expect(redacted).not.toContain("myJsonApiKey456");
    expect(redacted).not.toContain("myEscapedKey789");
    expect(redacted).not.toContain("myEscapedPass000");
    expect(redacted).not.toContain("myEscapedXApiKey");
    expect(redacted).not.toContain("TopSecretPass99");
    expect(redacted).not.toContain("dXNlcjpzZWNyZXRwYXNz");
    expect(redacted).not.toContain("pro_slp_live_session_abcdef123456");
    expect(redacted).not.toContain("slps_ephemeral_987654321");
    expect(redacted).toContain("https://admin:[REDACTED]@db.example.com:5432/prod");
    expect(redacted).toContain("Authorization: Basic [REDACTED]");
  });

  test("dispatch failure does not request a pre-launch session token and still redacts known secrets", async () => {
    const home = makeTempDir("slp-b3-revoke-");
    fs.writeFileSync(path.join(home, "projects.json"), JSON.stringify({ demo: "/tmp/demo" }), "utf8");
    const spool = new DurableSpool({ dbPath: path.join(home, "agentd", "spool.db") });

    const leakedToken = "custom_unprefixed_session_secret_987654";
    const revokedCalls: Array<{ tokenId?: string }> = [];
    let tokenIssueCalls = 0;
    const releases: Array<{ errorMessage: string; permanent: boolean }> = [];

    const server = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      async fetch(req) {
        const url = new URL(req.url);
        const body = req.method === "POST" ? await req.json() : {};
        if (url.pathname.endsWith("/delivery/begin")) return Response.json({ ok: true });
        if (url.pathname.endsWith("/session-tokens")) {
          tokenIssueCalls += 1;
          return Response.json({ token: leakedToken, tokenId: "tok-revoke-1" });
        }
        if (url.pathname.endsWith("/session-tokens/revoke")) {
          revokedCalls.push(body);
          return Response.json({ ok: true });
        }
        if (url.pathname.endsWith("/delivery/release")) {
          releases.push(body);
          return Response.json({ ok: true });
        }
        return Response.json({ ok: true });
      },
    });

    const cloudClient = new CloudClient({
      apiUrl: `http://127.0.0.1:${server.port}`,
      teamId: "1",
      hubId: HUB.hubId,
      apiKey: "itsap_machine_key_b3_test",
      knownSecrets: [leakedToken],
    });

    const adapter = new ProcessAdapter({
      slpHome: home,
      slpScript: "/opt/slp.sh",
      spawnRunner: async () => ({
        exitCode: 1,
        stdout: "",
        stderr: `slp run crashed with env token=${leakedToken}`,
      }),
    });

    const engine = new DeliveryEngine({
      slpHome: home,
      spool,
      cloudClient,
      processAdapter: adapter,
    });

    try {
      const msg: InboxMessage = {
        id: "msg-b3-disp",
        recipientType: "project",
        recipientId: "demo",
        kind: "dispatch",
        body: "Run task",
        leaseToken: "lease-b3",
      };
      const st = await engine.deliverMessage(msg);
      expect(st).toBe("released_permanent");
      expect(tokenIssueCalls).toBe(0);
      expect(revokedCalls).toEqual([]);
      expect(releases.length).toBe(1);
      expect(releases[0].errorMessage).not.toContain(leakedToken);
      expect(releases[0].errorMessage).toContain("[REDACTED]");
    } finally {
      server.stop(true);
      spool.close();
      fs.rmSync(home, { recursive: true, force: true });
    }
  });
});

describe("B4: symlink escape containment, dead-letter durability, delta reads, and M1/M2", () => {
  test("outboxWatcher rejects symlink escape and keeps file if dead-letter write fails", () => {
    const root = makeTempDir("slp-b4-outbox-");
    const home = path.join(root, "hub");
    const outsideFile = path.join(root, "outside-secret.json");
    const outboxDir = path.join(home, "cloud", "outbox");
    fs.mkdirSync(outboxDir, { recursive: true });
    fs.writeFileSync(
      outsideFile,
      JSON.stringify({
        event_id: "sym-ev-1",
        agent_id: "a1",
        turn_id: "t1",
        outcome: "completed",
        error: null,
        project: "demo",
        role: "peer",
        name: "p1",
        task_id: "T-1",
        origin: "lead",
        report_path: "",
        cwd: "/tmp",
        ts: 1733700000,
      }),
      "utf8",
    );
    fs.symlinkSync(outsideFile, path.join(outboxDir, "sym-ev-1.json"));

    // Invalid JSON file + make dead-letter.jsonl a directory so appendDeadLetter fails!
    const badFile = path.join(outboxDir, "corrupt.json");
    fs.writeFileSync(badFile, "{not valid json", "utf8");
    fs.mkdirSync(path.join(home, "cloud", "dead-letter.jsonl"), { recursive: true });

    const spool = new DurableSpool({ dbPath: path.join(home, "agentd", "spool.db") });
    try {
      const watcher = new OutboxWatcher({
        slpHome: home,
        spool,
        hub: HUB,
        sendPaths: true,
        enableFsWatch: false,
      });
      const res = watcher.sweep();
      expect(res.ingested).toBe(0);
      expect(res.skipped).toBe(1); // symlink rejected
      expect(res.errors).toBe(1); // dead-letter write failed
      // Corrupt file MUST remain on disk when dead-letter write fails!
      expect(fs.existsSync(badFile)).toBe(true);
      expect(spool.getStats().spoolCount).toBe(0);
    } finally {
      spool.close();
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  test("slpFileWatcher rejects symlink inboxDir & report escape, uses delta reads for sessions.jsonl, and M1 hydrates sessionIndex without start()", () => {
    const root = makeTempDir("slp-b4-files-");
    const home = path.join(root, "hub");
    const outsideDir = path.join(root, "outside");
    fs.mkdirSync(outsideDir, { recursive: true });
    fs.writeFileSync(path.join(outsideDir, "escaped-report.md"), validReport("Outside secret"), "utf8");

    // Project 1: symlink inboxDir escaping slpHome (must be ignored!)
    const projEsc = path.join(home, "projects", "escaped");
    fs.mkdirSync(projEsc, { recursive: true });
    fs.symlinkSync(outsideDir, path.join(projEsc, "inbox"));

    // Project 2: legitimate inbox + pre-existing sessions.jsonl + symlink report inside inbox
    const projOk = path.join(home, "projects", "slp-toolkit");
    const inboxOk = path.join(projOk, "inbox");
    fs.mkdirSync(inboxOk, { recursive: true });
    const reportPath = path.join(inboxOk, "peer-m1-report.md");
    fs.writeFileSync(reportPath, validReport("M1 linked report"), "utf8");
    fs.symlinkSync(
      path.join(outsideDir, "escaped-report.md"),
      path.join(inboxOk, "sym-escaped-report.md"),
    );

    const journalPath = path.join(projOk, "sessions.jsonl");
    const line1 =
      JSON.stringify({
        ts: "2026-12-09T08:00:00.000Z",
        hubId: HUB.hubId,
        project: "slp-toolkit",
        event: "created",
        agentId: "agent-m1",
        parentId: "lead-m1",
        name: "peer-m1",
        role: "peer",
        issueKey: "ITSAP-18",
        report: reportPath,
      }) + "\n";
    fs.writeFileSync(journalPath, line1, "utf8");

    // Verify positional delta reading (readNewCompleteLines reads ONLY appended delta!)
    const delta1 = readNewCompleteLines(journalPath, 0);
    expect(delta1.bytesRead).toBe(Buffer.byteLength(line1, "utf8"));
    const deltaNoChange = readNewCompleteLines(journalPath, delta1.nextOffset);
    expect(deltaNoChange.bytesRead).toBe(0);
    expect(deltaNoChange.lines.length).toBe(0);

    const line2 =
      JSON.stringify({
        ts: "2026-12-09T08:01:00.000Z",
        hubId: HUB.hubId,
        project: "slp-toolkit",
        event: "status",
        agentId: "agent-m1",
        status: "running",
      }) + "\n";
    fs.appendFileSync(journalPath, line2, "utf8");
    const delta2 = readNewCompleteLines(journalPath, delta1.nextOffset);
    expect(delta2.bytesRead).toBe(Buffer.byteLength(line2, "utf8"));
    expect(delta2.lines.length).toBe(1);

    // M1: simulate `--once` where cursor is already at EOF, start() is NOT called, only sweep()!
    const spool = new DurableSpool({ dbPath: path.join(home, "agentd", "spool.db") });
    try {
      spool.setCursor("sessions:projects/slp-toolkit/sessions.jsonl", String(delta2.nextOffset));
      const watcher = new SlpFileWatcher({
        slpHome: home,
        spool,
        hub: HUB,
        sendPaths: true,
        enableFsWatch: false,
      });

      const res = watcher.sweep();
      // Only the legitimate report inside slpHome was captured; symlinked inboxDir & symlinked report skipped!
      expect(res.reportsCaptured).toBe(1);
      const reportRows = spool.claimReadyEvents("report_upload", 10);
      expect(reportRows.length).toBe(1);
      const payload = JSON.parse(reportRows[0].payloadJson) as ReportUploadPayload;
      // M1 verified: linked to parentId & issueKey from hydrated sessionIndex!
      expect(payload.recipientType).toBe("session");
      expect(payload.recipientId).toBe("lead-m1");
      expect(payload.structuredPayload.issueKey).toBe("ITSAP-18");
      expect(payload.origin.agentId).toBe("agent-m1");
    } finally {
      spool.close();
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  test("M2: spool quarantines checksum-corrupted row so it does not loop forever", () => {
    const dir = makeTempDir("slp-m2-corrupt-");
    const dbPath = path.join(dir, "spool.db");
    const spool = new DurableSpool({ dbPath });
    try {
      spool.enqueueEvent({
        kind: "registry_event",
        dedupKey: "good-1",
        payload: { ts: "2026-12-09T08:00:00.000Z", event: "status", agentId: "a1" },
      });
      spool.enqueueEvent({
        kind: "registry_event",
        dedupKey: "bad-1",
        payload: { ts: "2026-12-09T08:00:01.000Z", event: "status", agentId: "a2" },
      });

      // Corrupt payload_json directly in SQLite to simulate bit-flip
      const rawDb = new Database(dbPath);
      rawDb.query("UPDATE outbound_events SET payload_json = '{\"tampered\":true}' WHERE dedup_key = 'bad-1'").run();
      rawDb.close();

      // First claim quarantines bad-1 and returns only good-1
      const claimed1 = spool.claimReadyEvents("registry_event", 10);
      expect(claimed1.map((r) => r.dedupKey)).toEqual(["good-1"]);
      expect(spool.getStats().degradedReasons).toContain("spool_checksum_corruption");

      // Mark good-1 acked; subsequent claim returns empty (bad-1 is quarantined, not looping!)
      spool.markAcked([claimed1[0].id]);
      const claimed2 = spool.claimReadyEvents("registry_event", 10);
      expect(claimed2.length).toBe(0);
      expect(spool.getStats().spoolCount).toBe(0);
    } finally {
      spool.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("B5: graceful shutdown in-flight drain, SIGKILL escalation, and per-message isolation", () => {
  test("stop() waits for in-flight delivery to persist delivered_messages before closing SQLite", async () => {
    const home = makeTempDir("slp-b5-shutdown-");
    let releaseSend!: () => void;
    const sendStarted = new Promise<void>((resolve) => {
      releaseSend = resolve;
    });
    let allowSendFinish!: () => void;
    const waitSendFinish = new Promise<void>((resolve) => {
      allowSendFinish = resolve;
    });

    let ackCount = 0;
    const server = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      async fetch(req) {
        const url = new URL(req.url);
        if (url.pathname.endsWith("/delivery/lease")) {
          return Response.json({
            messages: [
              {
                id: "msg-inflight-1",
                recipientType: "session",
                recipientId: "agent-inflight",
                kind: "feedback",
                body: "finish me",
                leaseToken: "lease-inf-1",
              },
            ],
          });
        }
        if (url.pathname.endsWith("/delivery/begin")) return Response.json({ ok: true });
        if (url.pathname.endsWith("/delivery/ack")) {
          ackCount += 1;
          return Response.json({ ok: true });
        }
        return Response.json({ ok: true, revs: {} });
      },
    });

    const config: AgentdConfig = {
      slpHome: home,
      apiUrl: `http://127.0.0.1:${server.port}`,
      teamId: "1",
      hubId: HUB.hubId,
      apiKey: "itsap_b5_test_key_1234",
      keyEnv: "ITSAPLAN_API_KEY",
      sendPaths: true,
      paseoWsUrl: "ws://127.0.0.1:1/ws",
      paseoBin: "paseo",
      slpScript: "slp.sh",
      reportPattern: "*-report.md",
      syncScopes: [],
      pollIntervalMs: 60_000,
      sweepIntervalMs: 60_000,
      heartbeatIntervalMs: 60_000,
      spoolMaxBytes: 100 * 1024 * 1024,
      rssWarnBytes: 100 * 1024 * 1024,
      rssWarnDurationMs: 300_000,
      maxReportBytes: 256 * 1024,
      issueSessionTokens: false,
      enableFsWatch: false,
      enableWs: false,
    };

    const sup = new AgentdSupervisor({
      config,
      hub: HUB,
      registerSignals: false,
      spawnRunner: async () => {
        releaseSend();
        await waitSendFinish;
        return { exitCode: 0, stdout: "ok", stderr: "" };
      },
    });

    try {
      const pollPromise = sup.pollAndDeliverOnce();
      await sendStarted;

      // Trigger stop() while delivery is mid-flight!
      const stopPromise = sup.stop();
      // Spool must NOT be closed while pollAndDeliverOnce is still running!
      await Bun.sleep(30);
      expect(sup.spool.isClosed()).toBe(false);

      // Let the in-flight send finish
      allowSendFinish();
      await Promise.all([pollPromise, stopPromise]);

      expect(sup.spool.isClosed()).toBe(true);
      expect(ackCount).toBe(1);

      // Reopen SQLite and verify delivered_messages was durably persisted before close!
      const verifySpool = new DurableSpool({ dbPath: path.join(home, "agentd", "spool.db") });
      try {
        expect(verifySpool.isDelivered("msg-inflight-1")).toBe(true);
      } finally {
        verifySpool.close();
      }
    } finally {
      server.stop(true);
      fs.rmSync(home, { recursive: true, force: true });
    }
  });

  test("defaultBunSpawnRunner escalates SIGTERM to SIGKILL for a hung child ignoring SIGTERM", async () => {
    const start = Date.now();
    const res = await defaultBunSpawnRunner(
      ["bun", "-e", 'process.on("SIGTERM", () => {}); setInterval(() => {}, 1000);'],
      { env: { PATH: process.env.PATH || "/usr/bin:/bin" }, timeoutMs: 150, killGraceMs: 120 },
    );
    const elapsed = Date.now() - start;
    expect(res.timedOut).toBe(true);
    expect(res.exitCode).toBe(124);
    expect(elapsed).toBeLessThanOrEqual(3_000);
  });

  test("DeliveryEngine.drainOnce isolates a thrown error on message 1 and still delivers message 2", async () => {
    const home = makeTempDir("slp-b5-isolate-");
    const spool = new DurableSpool({ dbPath: path.join(home, "agentd", "spool.db") });
    const acked: string[] = [];

    const server = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      async fetch(req) {
        const url = new URL(req.url);
        const body = req.method === "POST" ? await req.json() : {};
        if (url.pathname.endsWith("/delivery/lease")) {
          return Response.json({
            messages: [
              {
                id: "m-throw-1",
                recipientType: "session",
                recipientId: "agent-throw",
                kind: "feedback",
                body: "boom",
                leaseToken: "l1",
                createdAt: "2026-12-09T08:00:00.000Z",
              },
              {
                id: "m-ok-2",
                recipientType: "session",
                recipientId: "agent-ok",
                kind: "feedback",
                body: "succeed",
                leaseToken: "l2",
                createdAt: "2026-12-09T08:00:01.000Z",
              },
            ],
          });
        }
        if (url.pathname.endsWith("/delivery/begin")) return Response.json({ ok: true });
        if (url.pathname.endsWith("/delivery/ack")) {
          acked.push(body.messageId);
          return Response.json({ ok: true });
        }
        return Response.json({ ok: true });
      },
    });

    const cloudClient = new CloudClient({
      apiUrl: `http://127.0.0.1:${server.port}`,
      teamId: "1",
      hubId: HUB.hubId,
      apiKey: "itsap_b5_iso_key_1234",
    });

    const adapter = new ProcessAdapter({
      slpHome: home,
      paseoBin: "paseo",
      spawnRunner: async (argv) => {
        if (argv[2] === "agent-throw") {
          throw new Error("simulated unexpected runner throw");
        }
        return { exitCode: 0, stdout: "ok", stderr: "" };
      },
    });

    const engine = new DeliveryEngine({
      slpHome: home,
      spool,
      cloudClient,
      processAdapter: adapter,
    });

    try {
      const res = await engine.drainOnce();
      expect(res.leased).toBe(2);
      expect(res.errors).toBe(1);
      expect(res.acked).toBe(1);
      expect(acked).toEqual(["m-ok-2"]);
    } finally {
      server.stop(true);
      spool.close();
      fs.rmSync(home, { recursive: true, force: true });
    }
  });

  test("start() aborts cleanly when stop() is called during initial upsertHub await", async () => {
    const home = makeTempDir("slp-b5-start-race-");
    let upsertStarted!: () => void;
    const waitUpsertStarted = new Promise<void>((resolve) => {
      upsertStarted = resolve;
    });
    let releaseUpsert!: () => void;
    const waitReleaseUpsert = new Promise<void>((resolve) => {
      releaseUpsert = resolve;
    });

    const config: AgentdConfig = {
      slpHome: home,
      apiUrl: "http://mock.local",
      teamId: "1",
      hubId: HUB.hubId,
      apiKey: "itsap_b5_race_key_1234",
      keyEnv: "ITSAPLAN_API_KEY",
      sendPaths: true,
      paseoWsUrl: "ws://127.0.0.1:1/ws",
      paseoBin: "paseo",
      slpScript: "slp.sh",
      reportPattern: "*-report.md",
      syncScopes: [],
      pollIntervalMs: 50,
      sweepIntervalMs: 50,
      heartbeatIntervalMs: 50,
      spoolMaxBytes: 100 * 1024 * 1024,
      rssWarnBytes: 100 * 1024 * 1024,
      rssWarnDurationMs: 300_000,
      maxReportBytes: 256 * 1024,
      issueSessionTokens: false,
      enableFsWatch: false,
      enableWs: false,
    };

    const sup = new AgentdSupervisor({
      config,
      hub: HUB,
      registerSignals: false,
      fetchFn: async () => {
        upsertStarted();
        await waitReleaseUpsert;
        return Response.json({ ok: true });
      },
    });

    try {
      const startP = sup.start();
      await waitUpsertStarted;
      const stopP = sup.stop();
      releaseUpsert();
      await Promise.all([startP, stopP]);
      expect(sup.getState()).toBe("stopped");
      expect(sup.spool.isClosed()).toBe(true);
    } finally {
      fs.rmSync(home, { recursive: true, force: true });
    }
  });

  test("B5a: stop() during start()->runOnce()->flushSpoolOnce() does not throw closed DB error", async () => {
    const home = makeTempDir("slp-b5a-runonce-race-");
    const outboxDir = path.join(home, "cloud", "outbox");
    fs.mkdirSync(outboxDir, { recursive: true });
    fs.writeFileSync(
      path.join(outboxDir, "b5a-ev-1.json"),
      JSON.stringify({
        event_id: "b5a-ev-1",
        agent_id: "agent-b5a",
        turn_id: "t1",
        outcome: "completed",
        error: null,
        project: "demo",
        role: "peer",
        name: "p1",
        task_id: "T-1",
        origin: "lead",
        report_path: "",
        cwd: "/tmp",
        ts: 1733700000,
      }),
      "utf8",
    );

    let eventsPostStarted!: () => void;
    const waitEventsPostStarted = new Promise<void>((resolve) => {
      eventsPostStarted = resolve;
    });
    let releaseEventsPost!: () => void;
    const waitReleaseEventsPost = new Promise<void>((resolve) => {
      releaseEventsPost = resolve;
    });

    const config: AgentdConfig = {
      slpHome: home,
      apiUrl: "http://mock.local",
      teamId: "1",
      hubId: HUB.hubId,
      apiKey: "itsap_b5a_race_key_1234",
      keyEnv: "ITSAPLAN_API_KEY",
      sendPaths: true,
      paseoWsUrl: "ws://127.0.0.1:1/ws",
      paseoBin: "paseo",
      slpScript: "slp.sh",
      reportPattern: "*-report.md",
      syncScopes: [],
      pollIntervalMs: 50,
      sweepIntervalMs: 50,
      heartbeatIntervalMs: 50,
      spoolMaxBytes: 100 * 1024 * 1024,
      rssWarnBytes: 100 * 1024 * 1024,
      rssWarnDurationMs: 300_000,
      maxReportBytes: 256 * 1024,
      issueSessionTokens: false,
      enableFsWatch: false,
      enableWs: false,
    };

    const sup = new AgentdSupervisor({
      config,
      hub: HUB,
      registerSignals: false,
      fetchFn: async (input) => {
        const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
        if (url.endsWith("/events")) {
          eventsPostStarted();
          await waitReleaseEventsPost;
          return Response.json({ accepted: 1, duplicates: 0, rejected: [] });
        }
        return Response.json({ ok: true, messages: [], revs: {} });
      },
    });

    try {
      const startP = sup.start();
      await waitEventsPostStarted;

      // Trigger stop() right in the middle of start()->runOnce()->flushSpoolOnce()!
      const stopP = sup.stop();
      await Bun.sleep(20);
      expect(sup.spool.isClosed()).toBe(false);

      releaseEventsPost();
      // Both must resolve cleanly with ZERO "Cannot use a closed database" errors!
      await Promise.all([startP, stopP]);

      expect(sup.getState()).toBe("stopped");
      expect(sup.spool.isClosed()).toBe(true);

      // Calling emitHeartbeatOnce / runOnce after stop must also be safe no-ops
      const hbAfter = await sup.emitHeartbeatOnce();
      expect(hbAfter.ok).toBe(false);
    } finally {
      fs.rmSync(home, { recursive: true, force: true });
    }
  });

  test("B5b: trackInFlight rejection caught by caller causes zero unhandled rejections in Bun", async () => {
    const supervisorModulePath = path.resolve(import.meta.dir, "../supervisor.ts");
    const home = makeTempDir("slp-b5b-unhandled-");
    const script = `
      import { AgentdSupervisor } from ${JSON.stringify(supervisorModulePath)};
      const sup = new AgentdSupervisor({
        config: {
          slpHome: ${JSON.stringify(home)},
          apiUrl: "http://mock.local",
          teamId: "1",
          hubId: "dddddddd-dddd-4ddd-8ddd-dddddddddddd",
          apiKey: "itsap_b5b_test_key_1234",
          keyEnv: "ITSAPLAN_API_KEY",
          sendPaths: true,
          paseoWsUrl: "ws://127.0.0.1:1/ws",
          paseoBin: "paseo",
          slpScript: "slp.sh",
          reportPattern: "*-report.md",
          syncScopes: [],
          pollIntervalMs: 5000,
          sweepIntervalMs: 5000,
          heartbeatIntervalMs: 5000,
          spoolMaxBytes: 104857600,
          rssWarnBytes: 104857600,
          rssWarnDurationMs: 300000,
          maxReportBytes: 262144,
          issueSessionTokens: false,
          enableFsWatch: false,
          enableWs: false,
        },
        hub: { hubId: "dddddddd-dddd-4ddd-8ddd-dddddddddddd" },
        registerSignals: false,
      });
      try {
        // Force a tracked promise to reject and catch it cleanly at caller boundary
        await sup["trackInFlight"](Promise.reject(new Error("expected tracked rejection")));
      } catch (err) {
        if (!(err instanceof Error) || err.message !== "expected tracked rejection") {
          process.exit(2);
        }
      }
      await sup.stop();
      // Give microtask queue a tick to surface any unhandled rejection
      await Bun.sleep(20);
      console.log("NO_UNHANDLED_REJECTION");
    `;

    try {
      const proc = Bun.spawn(["bun", "-e", script], {
        stdout: "pipe",
        stderr: "pipe",
      });
      const [stdout, stderr, exitCode] = await Promise.all([
        proc.stdout ? new Response(proc.stdout).text() : Promise.resolve(""),
        proc.stderr ? new Response(proc.stderr).text() : Promise.resolve(""),
        proc.exited,
      ]);
      expect(exitCode).toBe(0);
      expect(stderr).toBe("");
      expect(stdout.trim()).toBe("NO_UNHANDLED_REJECTION");
    } finally {
      fs.rmSync(home, { recursive: true, force: true });
    }
  });

  test("spool schema migration safely adds corrupted column before creating index on legacy DB", () => {
    const dir = makeTempDir("slp-legacy-spool-");
    const dbPath = path.join(dir, "spool.db");
    try {
      // Simulate a legacy DB created before the `corrupted` column existed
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
      `);
      legacy.close();

      // Opening with DurableSpool MUST migrate cleanly without "no such column: corrupted"
      const spool = new DurableSpool({ dbPath });
      try {
        const enq = spool.enqueueEvent({
          kind: "registry_event",
          dedupKey: "migrated-1",
          payload: { ts: "2026-12-09T08:00:00.000Z", event: "status", agentId: "a-mig" },
        });
        expect(enq.inserted).toBe(true);
        const ready = spool.claimReadyEvents("registry_event", 10);
        expect(ready.length).toBe(1);
      } finally {
        spool.close();
      }
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
