import { describe, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { runSoak } from "../soak.ts";
import {
  AgentdSupervisor,
  readHealthSnapshot,
  RssMonitor,
  transitionLifecycle,
} from "../supervisor.ts";
import type { AgentdConfig, HeartbeatPayload, HubIdentity } from "../types.ts";

const HUB: HubIdentity = {
  hubId: "cccccccc-cccc-4ccc-8ccc-cccccccccccc",
  name: "rss-hub",
  host: "rss-host",
  os: "linux",
};

const MB = 1024 * 1024;

describe("Supervisor RSS monitor, lifecycle, health file, and heartbeat (AC-18, FR-30)", () => {
  test("lifecycle statechart enforces valid transitions and rejects invalid ones", () => {
    expect(transitionLifecycle("stopped", "start")).toBe("starting");
    expect(transitionLifecycle("starting", "ready")).toBe("running");
    expect(transitionLifecycle("running", "stop")).toBe("stopping");
    expect(transitionLifecycle("stopping", "stopped")).toBe("stopped");
    expect(() => transitionLifecycle("running", "start")).toThrow();
    expect(() => transitionLifecycle("stopped", "ready")).toThrow();
  });

  test("AC-18: RSS > 100 MB continuously for 5 minutes sets rssWarning in health.json and heartbeat; dip resets window", async () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "slp-rss-warn-"));
    let fakeNow = 1_700_000_000_000;
    let fakeRss = 105 * MB;

    const heartbeats: HeartbeatPayload[] = [];
    const server = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      async fetch(req) {
        const url = new URL(req.url);
        if (url.pathname.endsWith("/agentd/heartbeat") && req.method === "POST") {
          heartbeats.push(await req.json());
          return Response.json({ ok: true });
        }
        return Response.json({ ok: true, messages: [], revs: {} });
      },
    });

    const config: AgentdConfig = {
      slpHome: home,
      apiUrl: `http://127.0.0.1:${server.port}`,
      teamId: "1",
      hubId: HUB.hubId,
      apiKey: "itsap_rss_test_key_123456",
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
      spoolMaxBytes: 100 * MB,
      rssWarnBytes: 100 * MB,
      rssWarnDurationMs: 5 * 60 * 1000, // 5 minutes
      maxReportBytes: 256 * 1024,
      issueSessionTokens: false,
      enableFsWatch: false,
      enableWs: false,
    };

    const sup = new AgentdSupervisor({
      config,
      hub: HUB,
      nowMs: () => fakeNow,
      getRssBytes: () => fakeRss,
      registerSignals: false,
    });

    try {
      // t = 0: RSS 105 MB -> window starts, warning still false
      let res = await sup.emitHeartbeatOnce();
      expect(res.ok).toBe(true);
      expect(res.health.rssWarning).toBe(false);
      expect(res.health.degraded).toBe(false);

      // t = 4m59s: still below 5m continuous -> warning still false
      fakeNow += 4 * 60 * 1000 + 59 * 1000;
      res = await sup.emitHeartbeatOnce();
      expect(res.health.rssWarning).toBe(false);

      // Dip briefly below 100 MB -> resets the 5m window!
      fakeRss = 70 * MB;
      fakeNow += 1_000;
      res = await sup.emitHeartbeatOnce();
      expect(res.health.rssWarning).toBe(false);
      expect(res.health.rssWarnSince).toBeNull();

      // Rise above 100 MB again at t_new = 0
      fakeRss = 112 * MB;
      fakeNow += 1_000;
      res = await sup.emitHeartbeatOnce();
      expect(res.health.rssWarning).toBe(false);

      // Advance exactly 5 minutes continuously above 100 MB -> rssWarning MUST trigger!
      fakeNow += 5 * 60 * 1000;
      res = await sup.emitHeartbeatOnce();
      expect(res.health.rssWarning).toBe(true);
      expect(res.health.degraded).toBe(true);
      expect(res.health.degradedReasons).toContain("rss_above_threshold_5m");

      // Verify atomic health.json on disk matches
      const diskHealth = readHealthSnapshot(home);
      expect(diskHealth?.rssWarning).toBe(true);
      expect(diskHealth?.degraded).toBe(true);
      expect(diskHealth?.rssBytes).toBe(112 * MB);

      // Verify heartbeat sent to server carried rssWarning=true and degraded=true
      const lastHb = heartbeats[heartbeats.length - 1];
      expect(lastHb.rssWarning).toBe(true);
      expect(lastHb.degraded).toBe(true);
      expect(lastHb.rssBytes).toBe(112 * MB);
    } finally {
      await sup.stop();
      server.stop(true);
      fs.rmSync(home, { recursive: true, force: true });
    }
  });

  test("RssMonitor standalone threshold boundary check", () => {
    let now = 0;
    let rss = 100 * MB; // exactly 100 MB is NOT > 100 MB
    const mon = new RssMonitor({
      warnBytes: 100 * MB,
      warnDurationMs: 300_000,
      getRssBytes: () => rss,
      nowMs: () => now,
    });
    expect(mon.sample().rssWarning).toBe(false);
    now = 400_000;
    expect(mon.sample().rssWarning).toBe(false);
    rss = 100 * MB + 1;
    expect(mon.sample().rssWarning).toBe(false);
    now += 300_000;
    expect(mon.sample().rssWarning).toBe(true);
  });

  test("AC-18 real RSS soak run (30s continuous outbox + WS + journal + delivery): p95 RSS <= 80 MB", async () => {
    const summary = await runSoak({
      durationSec: 30,
      intervalMs: 100,
      sampleIntervalMs: 500,
      targetP95Bytes: 80 * MB,
    });

    expect(summary.samples).toBeGreaterThanOrEqual(40);
    expect(summary.outboxEventsPumped).toBeGreaterThan(100);
    expect(summary.eventsUploaded).toBeGreaterThan(100);
    expect(summary.deliveriesProcessed).toBeGreaterThan(20);
    expect(summary.heartbeatsReceived).toBeGreaterThan(10);
    expect(summary.p95RssBytes).toBeLessThanOrEqual(80 * MB);
    expect(summary.passed).toBe(true);
  }, 60_000);

  test("CLI start --once and status --json end-to-end smoke", async () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "slp-cli-smoke-"));
    const outboxDir = path.join(home, "cloud", "outbox");
    fs.mkdirSync(outboxDir, { recursive: true });
    fs.writeFileSync(path.join(home, "hub.json"), JSON.stringify(HUB), "utf8");
    fs.writeFileSync(
      path.join(outboxDir, "cli-ev-1.json"),
      JSON.stringify({
        event_id: "cli-ev-1",
        agent_id: "agent-cli",
        turn_id: "t1",
        outcome: "completed",
        error: null,
        project: "demo",
        role: "peer",
        name: "p1",
        task_id: "T-1",
        origin: "lead",
        report_path: "",
        cwd: "/repo",
        ts: 1733700010,
      }),
      "utf8",
    );

    let uploaded = 0;
    let hbCount = 0;
    const server = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      async fetch(req) {
        const url = new URL(req.url);
        if (url.pathname.endsWith("/events") && req.method === "POST") {
          const body = await req.json();
          uploaded += body.events.length;
          return Response.json({ accepted: body.events.length, duplicates: 0, rejected: [] });
        }
        if (url.pathname.endsWith("/agentd/heartbeat") && req.method === "POST") {
          hbCount += 1;
          return Response.json({ ok: true });
        }
        if (url.pathname.endsWith("/delivery/lease")) {
          return Response.json({ messages: [] });
        }
        return Response.json({ ok: true, revs: {} });
      },
    });

    try {
      const cliPath = path.resolve(import.meta.dir, "../index.ts");
      const env = {
        ...process.env,
        SLP_HOME: home,
        ITSAPLAN_URL: `http://127.0.0.1:${server.port}`,
        SLP_CLOUD_TEAM_ID: "4",
        ITSAPLAN_API_KEY: "itsap_cli_smoke_secret_key",
      };

      const runOnceProc = Bun.spawn(["bun", "run", cliPath, "start", "--once", "--json"], {
        env,
        stdout: "pipe",
        stderr: "pipe",
      });
      const [out1, err1, code1] = await Promise.all([
        new Response(runOnceProc.stdout).text(),
        new Response(runOnceProc.stderr).text(),
        runOnceProc.exited,
      ]);
      expect(code1).toBe(0);
      expect(err1).toBe("");
      const onceSummary = JSON.parse(out1);
      expect(onceSummary.outboxIngested).toBe(1);
      expect(onceSummary.eventsUploaded).toBe(1);
      expect(onceSummary.heartbeatOk).toBe(true);
      expect(uploaded).toBe(1);
      expect(hbCount).toBe(1);

      const statusProc = Bun.spawn(["bun", "run", cliPath, "status", "--json"], {
        env,
        stdout: "pipe",
        stderr: "pipe",
      });
      const [out2, , code2] = await Promise.all([
        new Response(statusProc.stdout).text(),
        new Response(statusProc.stderr).text(),
        statusProc.exited,
      ]);
      expect(code2).toBe(0);
      const statusJson = JSON.parse(out2);
      expect(statusJson.status).toBe("healthy");
      expect(statusJson.rssBytes).toBeGreaterThan(0);
    } finally {
      server.stop(true);
      fs.rmSync(home, { recursive: true, force: true });
    }
  });
});
