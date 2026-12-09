import { describe, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { CloudClient } from "../cloudClient.ts";
import { DeliveryEngine, transitionDelivery } from "../delivery.ts";
import { PaseoWsClient, transitionWsState } from "../paseoWs.ts";
import { buildSlpSpawnArgv, ProcessAdapter, type SpawnResult } from "../processAdapter.ts";
import { DurableSpool } from "../spool.ts";
import { AgentdSupervisor } from "../supervisor.ts";
import type { AgentdConfig, HubIdentity, InboxMessage, RegistryEventPayload } from "../types.ts";

const HUB: HubIdentity = {
  hubId: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb",
  name: "delivery-hub",
  host: "dev-box",
  os: "linux",
};

function makeTempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

describe("CloudClient batching & security", () => {
  test("splits /sync/rev into chunks of at most 20 scopes per request", async () => {
    const requestedCounts: number[] = [];
    const client = new CloudClient({
      apiUrl: "http://mock.local",
      teamId: "7",
      hubId: HUB.hubId,
      apiKey: "itsap_super_secret_machine_key_9999",
      fetchFn: async (input) => {
        const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
        const scopes = (url.searchParams.get("scopes") || "").split(",").filter(Boolean);
        requestedCounts.push(scopes.length);
        const revs: Record<string, string> = {};
        for (const s of scopes) revs[s] = `rev-${s}`;
        return Response.json({ revs });
      },
    });

    const scopes = Array.from({ length: 45 }, (_, i) => `proMirror:${i + 1}`);
    const res = await client.pollSyncRev(scopes);
    expect(res.ok).toBe(true);
    expect(res.requestCount).toBe(3);
    expect(requestedCounts).toEqual([20, 20, 5]);
    expect(Object.keys(res.revs).length).toBe(45);
    expect(res.revs["proMirror:45"]).toBe("rev-proMirror:45");
  });

  test("splits event batches <= 200 events and redacts API key from errors", async () => {
    const batchSizes: number[] = [];
    const secretKey = "itsap_never_echo_this_secret_key_1234";

    const okClient = new CloudClient({
      apiUrl: "http://mock.local",
      teamId: "7",
      hubId: HUB.hubId,
      apiKey: secretKey,
      fetchFn: async (_url, init) => {
        const body = JSON.parse(String(init?.body || "{}"));
        batchSizes.push(body.events.length);
        return Response.json({ accepted: body.events.length, duplicates: 0, rejected: [] });
      },
    });

    const events: RegistryEventPayload[] = Array.from({ length: 245 }, (_, i) => ({
      ts: "2026-12-09T08:00:00.000Z",
      event: "status",
      agentId: `a-${i}`,
      activity: `tick ${i}`,
    }));
    const up = await okClient.uploadEvents(events);
    expect(up.ok).toBe(true);
    expect(batchSizes).toEqual([200, 45]);

    const errClient = new CloudClient({
      apiUrl: "http://mock.local",
      teamId: "7",
      hubId: HUB.hubId,
      apiKey: secretKey,
      fetchFn: async () => new Response(`unauthorized key=${secretKey}`, { status: 401 }),
    });
    const failed = await errClient.uploadEvents([events[0]]);
    expect(failed.ok).toBe(false);
    expect(failed.error).not.toContain(secretKey);
    expect(failed.error).toContain("[REDACTED]");
  });
});

describe("PaseoWsClient live mock WebSocket + reconnect + dedup", () => {
  test("ingests state/turn events, dedupes duplicates, and reconnects after server drop", async () => {
    const dir = makeTempDir("slp-ws-test-");
    const spool = new DurableSpool({ dbPath: path.join(dir, "spool.db") });

    let connections = 0;
    const server = Bun.serve<{ id: number }>({
      port: 0,
      hostname: "127.0.0.1",
      fetch(req, srv) {
        if (new URL(req.url).pathname === "/ws") {
          connections += 1;
          if (srv.upgrade(req, { data: { id: connections } })) return undefined;
        }
        return new Response("not found", { status: 404 });
      },
      websocket: {
        open(ws) {
          if (ws.data.id === 1) {
            const ev1 = JSON.stringify({
              type: "agent_state",
              data: {
                agentId: "agent-ws-1",
                status: "running",
                project: "slp-toolkit",
                ts: 1733700001,
                transcript: "MUST NEVER BE STORED",
              },
            });
            // Send exact duplicate twice
            ws.send(ev1);
            ws.send(ev1);
            // Drop connection to trigger reconnect
            setTimeout(() => ws.close(1011, "simulated drop"), 30);
          } else if (ws.data.id === 2) {
            ws.send(
              JSON.stringify({
                type: "agent.turn.after",
                data: {
                  agentId: "agent-ws-1",
                  outcome: { kind: "completed" },
                  project: "slp-toolkit",
                  ts: 1733700005,
                },
              }),
            );
          }
        },
        message() {
          // ignore subscribe
        },
      },
    });

    const wsClient = new PaseoWsClient({
      url: `ws://127.0.0.1:${server.port}/ws`,
      spool,
      hub: HUB,
      reconnectDelayMs: () => 40,
    });

    try {
      expect(transitionWsState("disconnected", "connect")).toBe("connecting");
      expect(transitionWsState("connected", "disconnect")).toBe("reconnecting");

      wsClient.start();

      // Wait until reconnect happens and second event arrives
      const deadline = Date.now() + 3000;
      while (Date.now() < deadline) {
        if (connections >= 2 && spool.getStats().spoolCount >= 2) break;
        await Bun.sleep(25);
      }

      expect(connections).toBeGreaterThanOrEqual(2);
      const rows = spool.claimReadyEvents("registry_event", 10);
      expect(rows.length).toBe(2);
      // Verify duplicate was deduped and transcript was never stored
      for (const r of rows) {
        expect(r.payloadJson).not.toContain("MUST NEVER BE STORED");
      }
    } finally {
      wsClient.stop();
      server.stop(true);
      spool.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("DeliveryEngine & ProcessAdapter (AC-1, AC-4, AC-6, AC-8, FR-6, FR-7, FR-8, FR-28)", () => {
  test("explicit statechart enforces valid transitions and rejects forbidden transitions", () => {
    expect(transitionDelivery("leased", "begin_ok")).toBe("beginning");
    expect(transitionDelivery("beginning", "already_delivered_local")).toBe("dedup_acked");
    expect(transitionDelivery("beginning", "not_delivered_local")).toBe("executing");
    expect(transitionDelivery("executing", "exec_ok")).toBe("acked");
    expect(transitionDelivery("executing", "exec_permanent_fail")).toBe("released_permanent");
    expect(transitionDelivery("executing", "exec_transient_fail")).toBe("released_transient");

    // Forbidden transitions MUST throw
    expect(() => transitionDelivery("leased", "exec_ok")).toThrow();
    expect(() => transitionDelivery("leased", "already_delivered_local")).toThrow();
    expect(() => transitionDelivery("acked", "exec_ok")).toThrow();
    expect(() => transitionDelivery("released_permanent", "begin_ok")).toThrow();
  });

  test("AC-1 / FR-6 / AC-6 / AC-4 / FR-8 / FR-28: FIFO, idempotency, archived wake, deleted permanent fail, allowlist dispatch, cross-platform argv", async () => {
    const home = makeTempDir("slp-delivery-");
    fs.writeFileSync(
      path.join(home, "projects.json"),
      JSON.stringify({ "slp-toolkit": "/repo/slp-toolkit" }),
      "utf8",
    );
    const spool = new DurableSpool({ dbPath: path.join(home, "agentd", "spool.db") });

    const begins: string[] = [];
    const acks: Array<{ messageId: string; leaseToken: string; duplicate?: boolean; spawnedAgentId?: string }> = [];
    const releases: Array<{ messageId: string; permanent: boolean; reason: string }> = [];
    let tokenIssued = 0;

    let queue: InboxMessage[] = [
      // Deliberately out of order to verify FIFO sorting (m2 has earlier createdAt than m1)
      {
        id: "m2-archived",
        recipientType: "session",
        recipientId: "agent-archived",
        kind: "feedback",
        subject: "Wake archived",
        body: "Please continue",
        leaseToken: "lease-m2-1",
        createdAt: "2026-12-09T08:00:01.000Z",
      },
      {
        id: "m1-online",
        recipientType: "session",
        recipientId: "agent-online",
        kind: "assignment",
        subject: "Task 1",
        body: "Start work",
        leaseToken: "lease-m1-1",
        createdAt: "2026-12-09T08:00:00.000Z",
      },
      {
        id: "m3-deleted",
        recipientType: "session",
        recipientId: "agent-deleted",
        kind: "feedback",
        body: "Ping deleted",
        leaseToken: "lease-m3-1",
        createdAt: "2026-12-09T08:00:02.000Z",
      },
      {
        id: "m4-dispatch-ok",
        recipientType: "project",
        recipientId: "slp-toolkit",
        projectKey: "slp-toolkit",
        kind: "dispatch",
        subject: "Dispatch $(rm -rf /); `evil`",
        body: "Implement feature safely",
        structuredPayload: {
          role: "peer",
          name: "peer-disp",
          taskId: "ITSAP-18",
          issueKey: "ITSAP-18",
          parentAgentId: "lead-parent-1",
        },
        leaseToken: "lease-m4-1",
        createdAt: "2026-12-09T08:00:03.000Z",
      },
      {
        id: "m5-dispatch-denied",
        recipientType: "project",
        recipientId: "../evil-proj",
        kind: "dispatch",
        body: "Should be rejected",
        leaseToken: "lease-m5-1",
        createdAt: "2026-12-09T08:00:04.000Z",
      },
      {
        id: "m6-dispatch-unlisted",
        recipientType: "project",
        recipientId: "not-in-allowlist",
        kind: "dispatch",
        body: "Should be rejected",
        leaseToken: "lease-m6-1",
        createdAt: "2026-12-09T08:00:05.000Z",
      },
    ];

    const server = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      async fetch(req) {
        const url = new URL(req.url);
        const body = req.method === "POST" ? await req.json() : {};
        if (url.pathname.endsWith("/delivery/lease")) {
          const out = queue;
          queue = [];
          return Response.json({ messages: out });
        }
        if (url.pathname.endsWith("/delivery/begin")) {
          if (body.leaseToken === "stale-token") {
            return Response.json({ error: "lease expired" }, { status: 409 });
          }
          begins.push(`${body.messageId}:${body.leaseToken}`);
          return Response.json({ ok: true });
        }
        if (url.pathname.endsWith("/delivery/ack")) {
          acks.push(body);
          return Response.json({ ok: true });
        }
        if (url.pathname.endsWith("/delivery/release")) {
          releases.push(body);
          return Response.json({ ok: true });
        }
        if (url.pathname.endsWith("/session-tokens")) {
          tokenIssued += 1;
          return Response.json({ token: "pro_slp_tok_scoped_xyz", tokenId: "tok-1" });
        }
        return Response.json({ ok: true });
      },
    });

    const spawnCalls: Array<{ argv: string[]; env: Record<string, string>; promptText?: string }> = [];
    const spawnRunner = async (
      argv: string[],
      options: { env: Record<string, string>; timeoutMs: number },
    ): Promise<SpawnResult> => {
      let promptText: string | undefined;
      const pfIdx = argv.indexOf("--prompt-file");
      if (pfIdx >= 0 && argv[pfIdx + 1]) {
        promptText = fs.readFileSync(argv[pfIdx + 1], "utf8");
      }
      spawnCalls.push({ argv, env: options.env, promptText });

      if (argv[1] === "send" && argv[2] === "agent-deleted") {
        return { exitCode: 1, stdout: "", stderr: "Error: agent not found (deleted)" };
      }
      if (argv.includes("run")) {
        return {
          exitCode: 0,
          stdout: JSON.stringify({ agentId: "new-peer-99", reportPath: "/tmp/rep.md" }) + "\n",
          stderr: "",
        };
      }
      return { exitCode: 0, stdout: "sent", stderr: "" };
    };

    const cloudClient = new CloudClient({
      apiUrl: `http://127.0.0.1:${server.port}`,
      teamId: "1",
      hubId: HUB.hubId,
      apiKey: "itsap_machine_secret_1234",
    });

    const processAdapter = new ProcessAdapter({
      slpHome: home,
      paseoBin: "/usr/local/bin/paseo",
      slpScript: "/opt/slp-toolkit/slp.sh",
      platform: "linux",
      baseEnv: {
        PATH: "/usr/bin",
        ITSAPLAN_API_KEY: "itsap_machine_secret_1234",
      },
      spawnRunner,
    });

    const engine = new DeliveryEngine({
      slpHome: home,
      spool,
      cloudClient,
      processAdapter,
      issueSessionTokens: true,
    });

    try {
      const r1 = await engine.drainOnce();
      expect(r1.leased).toBe(6);
      expect(r1.acked).toBe(3); // m1-online, m2-archived, m4-dispatch-ok
      expect(r1.releasedPermanent).toBe(3); // m3-deleted, m5-dispatch-denied, m6-dispatch-unlisted

      // Verify strict FIFO order: m1-online before m2-archived
      expect(begins[0]).toBe("m1-online:lease-m1-1");
      expect(begins[1]).toBe("m2-archived:lease-m2-1");

      // Verify [slp-msg:<id>] marker in prompt file and temp files cleaned up
      expect(spawnCalls[0].promptText).toContain("[slp-msg:m1-online]");
      expect(spawnCalls[1].promptText).toContain("[slp-msg:m2-archived]");
      const tmpDir = path.join(home, "agentd", "tmp");
      expect(fs.readdirSync(tmpDir)).toEqual([]);

      // Verify deleted agent caused permanent release agent_not_found and NEVER spawned a new agent
      const deletedRel = releases.find((r) => r.messageId === "m3-deleted");
      expect(deletedRel).toEqual(expect.objectContaining({ permanent: true, reason: "agent_not_found" }));

      // Verify dispatch used arg-array, injected PRO_SLP_SESSION_TOKEN & PASEO_AGENT_ID, stripped ITSAPLAN_API_KEY
      expect(tokenIssued).toBe(1);
      const dispatchCall = spawnCalls.find((c) => c.argv.includes("run"))!;
      expect(dispatchCall.argv[0]).toBe("bash");
      expect(dispatchCall.argv).toContain("--issue-key");
      expect(dispatchCall.argv).toContain("ITSAP-18");
      expect(dispatchCall.env.PRO_SLP_SESSION_TOKEN).toBe("pro_slp_tok_scoped_xyz");
      expect(dispatchCall.env.PASEO_AGENT_ID).toBe("lead-parent-1");
      expect(dispatchCall.env.ITSAPLAN_API_KEY).toBeUndefined();
      expect(acks.find((a) => a.messageId === "m4-dispatch-ok")?.spawnedAgentId).toBe("new-peer-99");

      // Verify disallowed projects released permanently without calling spawn or session-tokens
      expect(releases.find((r) => r.messageId === "m5-dispatch-denied")?.reason).toBe("unsafe_project_name");
      expect(releases.find((r) => r.messageId === "m6-dispatch-unlisted")?.reason).toBe("project_not_allowed");
      expect(spawnCalls.length).toBe(4); // m1, m2, m3 (send), m4 (dispatch) — ZERO for m5/m6

      // AC-1 / FR-6: Redeliver m1-online with a NEW leaseToken (simulating lost ack) -> MUST NOT re-run paseo send, MUST ack!
      const callsBeforeRedelivery = spawnCalls.length;
      queue = [
        {
          id: "m1-online",
          recipientType: "session",
          recipientId: "agent-online",
          kind: "assignment",
          body: "Start work",
          leaseToken: "lease-m1-2",
          createdAt: "2026-12-09T08:00:00.000Z",
        },
        // AC-4 / Scenario 11: Stale lease token rejected by delivery/begin -> MUST NOT execute!
        {
          id: "m7-stale-lease",
          recipientType: "session",
          recipientId: "agent-online",
          kind: "feedback",
          body: "Should not run",
          leaseToken: "stale-token",
          createdAt: "2026-12-09T08:00:06.000Z",
        },
      ];

      const r2 = await engine.drainOnce();
      expect(r2.dedupAcked).toBe(1);
      expect(r2.releasedTransient).toBe(1);
      expect(spawnCalls.length).toBe(callsBeforeRedelivery); // ZERO extra spawns!
      expect(acks.find((a) => a.leaseToken === "lease-m1-2")).toEqual(
        expect.objectContaining({ messageId: "m1-online", duplicate: true }),
      );

      // Verify cross-platform Windows PowerShell arg-array construction (no shell interpolation)
      const winArgv = buildSlpSpawnArgv(
        "C:\\slp\\slp.ps1",
        ["run", "slp-toolkit", "C:\\tmp\\a.md", "--issue-key", "ITSAP-18", "--json"],
        "win32",
      );
      expect(winArgv).toEqual([
        "powershell.exe",
        "-NoProfile",
        "-ExecutionPolicy",
        "Bypass",
        "-File",
        "C:\\slp\\slp.ps1",
        "run",
        "slp-toolkit",
        "C:\\tmp\\a.md",
        "-IssueKey",
        "ITSAP-18",
        "-Json",
      ]);
    } finally {
      server.stop(true);
      spool.close();
      fs.rmSync(home, { recursive: true, force: true });
    }
  });

  test("AC-8: offline API keeps outbox events in spool and uploads exactly once after reconnect", async () => {
    const home = makeTempDir("slp-ac8-offline-");
    const outboxDir = path.join(home, "cloud", "outbox");
    fs.mkdirSync(outboxDir, { recursive: true });

    let apiOnline = false;
    const receivedEvents: RegistryEventPayload[] = [];
    const server = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      async fetch(req) {
        const url = new URL(req.url);
        if (!apiOnline) {
          return new Response("service unavailable", { status: 503 });
        }
        if (url.pathname.endsWith("/events") && req.method === "POST") {
          const body = await req.json();
          receivedEvents.push(...body.events);
          return Response.json({ accepted: body.events.length, duplicates: 0, rejected: [] });
        }
        if (url.pathname.endsWith("/delivery/lease")) {
          return Response.json({ messages: [] });
        }
        return Response.json({ ok: true, revs: {} });
      },
    });

    // Write 3 outbox events
    for (let i = 1; i <= 3; i++) {
      const f = path.join(outboxDir, `ev-offline-${i}.json`);
      fs.writeFileSync(
        f,
        JSON.stringify({
          event_id: `ev-offline-${i}`,
          agent_id: "agent-off",
          turn_id: `t-${i}`,
          outcome: "completed",
          error: null,
          project: "demo",
          role: "peer",
          name: "p1",
          task_id: `T-${i}`,
          origin: "lead",
          report_path: "",
          cwd: "/repo",
          ts: 1733700000 + i,
        }),
        "utf8",
      );
    }

    let fakeNow = 1_700_000_000_000;
    const config: AgentdConfig = {
      slpHome: home,
      apiUrl: `http://127.0.0.1:${server.port}`,
      teamId: "1",
      hubId: HUB.hubId,
      apiKey: "itsap_offline_test_key_1234",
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
      nowMs: () => fakeNow,
      randomFn: () => 0.5,
      registerSignals: false,
    });

    try {
      // Offline run: outbox ingested into SQLite spool, upload fails 503, events stay unacked in spool
      const rOffline = await sup.runOnce();
      expect(rOffline.outboxIngested).toBe(3);
      expect(rOffline.eventsUploaded).toBe(0);
      expect(sup.spool.getStats().spoolCount).toBe(3);
      expect(receivedEvents.length).toBe(0);

      // Advance clock past 1s backoff and bring API online
      fakeNow += 2_000;
      apiOnline = true;

      const rOnline1 = await sup.runOnce();
      expect(rOnline1.eventsUploaded).toBe(3);
      expect(sup.spool.getStats().spoolCount).toBe(0);
      expect(receivedEvents.length).toBe(3);

      // Next run uploads zero duplicates
      const rOnline2 = await sup.runOnce();
      expect(rOnline2.eventsUploaded).toBe(0);
      expect(receivedEvents.length).toBe(3);
    } finally {
      await sup.stop();
      server.stop(true);
      fs.rmSync(home, { recursive: true, force: true });
    }
  });
});
