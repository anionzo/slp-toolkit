#!/usr/bin/env bun
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { AgentdSupervisor } from "./supervisor.ts";
import {
  DEFAULT_MAX_REPORT_BYTES,
  DEFAULT_RSS_TARGET_P95_BYTES,
  DEFAULT_RSS_WARN_BYTES,
  DEFAULT_RSS_WARN_DURATION_MS,
  DEFAULT_SPOOL_MAX_BYTES,
  type AgentdConfig,
  type HubIdentity,
  type InboxMessage,
} from "./types.ts";

export interface SoakOptions {
  durationSec: number;
  intervalMs: number;
  sampleIntervalMs: number;
  targetP95Bytes: number;
}

export interface SoakSummary {
  durationSec: number;
  samples: number;
  minRssBytes: number;
  p50RssBytes: number;
  p95RssBytes: number;
  maxRssBytes: number;
  p50RssMb: number;
  p95RssMb: number;
  maxRssMb: number;
  targetP95Mb: number;
  passed: boolean;
  outboxEventsPumped: number;
  wsEventsPumped: number;
  journalLinesPumped: number;
  deliveriesProcessed: number;
  eventsUploaded: number;
  heartbeatsReceived: number;
}

export function percentile(sortedValues: readonly number[], p: number): number {
  if (sortedValues.length === 0) return 0;
  const idx = Math.min(
    sortedValues.length - 1,
    Math.max(0, Math.ceil((p / 100) * sortedValues.length) - 1),
  );
  return sortedValues[idx];
}

function toMb(bytes: number): number {
  return Math.round((bytes / (1024 * 1024)) * 100) / 100;
}

export async function runSoak(opts: Partial<SoakOptions> = {}): Promise<SoakSummary> {
  const durationSec = Math.max(1, opts.durationSec ?? 1800);
  const intervalMs = Math.max(20, opts.intervalMs ?? 100);
  const sampleIntervalMs = Math.max(50, opts.sampleIntervalMs ?? 500);
  const targetP95Bytes = opts.targetP95Bytes ?? DEFAULT_RSS_TARGET_P95_BYTES;

  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "slp-agentd-soak-"));
  const slpHome = path.join(tmpRoot, "hub");
  const projectDir = path.join(slpHome, "projects", "demo");
  const outboxDir = path.join(slpHome, "cloud", "outbox");
  fs.mkdirSync(path.join(projectDir, "inbox"), { recursive: true });
  fs.mkdirSync(outboxDir, { recursive: true });
  fs.writeFileSync(
    path.join(slpHome, "projects.json"),
    JSON.stringify({ demo: path.join(tmpRoot, "repo") }),
    "utf8",
  );

  let eventsUploaded = 0;
  let heartbeatsReceived = 0;
  let deliveriesProcessed = 0;
  const pendingInbox: InboxMessage[] = [];
  const wsClients = new Set<{ send(data: string): void }>();

  const server = Bun.serve<{ kind: string }>({
    port: 0,
    hostname: "127.0.0.1",
    fetch(req, srv) {
      const url = new URL(req.url);
      if (url.pathname === "/ws") {
        const upgraded = srv.upgrade(req, { data: { kind: "paseo" } });
        if (upgraded) return undefined;
        return new Response("upgrade failed", { status: 400 });
      }
      if (url.pathname.endsWith("/events") && req.method === "POST") {
        return req.json().then((body: any) => {
          const count = Array.isArray(body?.events) ? body.events.length : 0;
          eventsUploaded += count;
          return Response.json({ accepted: count, duplicates: 0, rejected: [] });
        });
      }
      if (url.pathname === "/sync/rev" && req.method === "GET") {
        return Response.json({ revs: { "slpInbox:1": String(deliveriesProcessed + pendingInbox.length) } });
      }
      if (url.pathname.endsWith("/delivery/lease") && req.method === "POST") {
        const batch = pendingInbox.splice(0, 10);
        return Response.json({ messages: batch });
      }
      if (url.pathname.endsWith("/delivery/begin") && req.method === "POST") {
        return Response.json({ ok: true });
      }
      if (url.pathname.endsWith("/delivery/ack") && req.method === "POST") {
        deliveriesProcessed += 1;
        return Response.json({ ok: true });
      }
      if (url.pathname.endsWith("/delivery/release") && req.method === "POST") {
        return Response.json({ ok: true });
      }
      if (url.pathname.endsWith("/agentd/heartbeat") && req.method === "POST") {
        heartbeatsReceived += 1;
        return Response.json({ ok: true });
      }
      if (url.pathname.includes("/slp/hubs/") && req.method === "PUT") {
        return Response.json({ ok: true });
      }
      return Response.json({ ok: true });
    },
    websocket: {
      open(ws) {
        wsClients.add(ws);
      },
      message() {
        // accept subscribe message
      },
      close(ws) {
        wsClients.delete(ws);
      },
    },
  });

  const baseUrl = `http://127.0.0.1:${server.port}`;
  const wsUrl = `ws://127.0.0.1:${server.port}/ws`;
  const hub: HubIdentity = {
    hubId: "11111111-1111-4111-8111-111111111111",
    name: "soak-hub",
    host: "soak-host",
    os: process.platform,
  };

  const config: AgentdConfig = {
    slpHome,
    apiUrl: baseUrl,
    teamId: "1",
    hubId: hub.hubId,
    apiKey: "itsap_soak_secret_key_value_123456",
    keyEnv: "ITSAPLAN_API_KEY",
    sendPaths: true,
    paseoWsUrl: wsUrl,
    paseoBin: "paseo",
    slpScript: "slp.sh",
    reportPattern: "*-report.md",
    syncScopes: ["slpInbox:1", "slpRegistry:1"],
    pollIntervalMs: Math.max(100, intervalMs * 2),
    sweepIntervalMs: Math.max(100, intervalMs * 2),
    heartbeatIntervalMs: Math.max(250, sampleIntervalMs),
    spoolMaxBytes: DEFAULT_SPOOL_MAX_BYTES,
    rssWarnBytes: DEFAULT_RSS_WARN_BYTES,
    rssWarnDurationMs: DEFAULT_RSS_WARN_DURATION_MS,
    maxReportBytes: DEFAULT_MAX_REPORT_BYTES,
    issueSessionTokens: false,
    enableFsWatch: false, // rely on deterministic sweep in soak to avoid inotify limits across temp dirs
    enableWs: true,
  };

  const supervisor = new AgentdSupervisor({
    config,
    hub,
    registerSignals: false,
    spawnRunner: async () => ({ exitCode: 0, stdout: "ok", stderr: "" }),
  });

  let outboxEventsPumped = 0;
  let wsEventsPumped = 0;
  let journalLinesPumped = 0;
  const rssSamples: number[] = [];

  try {
    await supervisor.start();

    const deadline = Date.now() + durationSec * 1000;
    let seq = 0;

    const pumpTimer = setInterval(() => {
      seq += 1;
      const nowSec = Math.floor(Date.now() / 1000);
      const outboxEvent = {
        event_id: `soak-ev-${seq}`,
        agent_id: `agent-${seq % 5}`,
        turn_id: `turn-${seq}`,
        outcome: "completed",
        error: null,
        project: "demo",
        role: "peer",
        name: `peer-${seq % 5}`,
        task_id: `TASK-${seq}`,
        origin: "lead",
        report_path: "",
        cwd: "/tmp/repo",
        ts: nowSec,
      };
      const target = path.join(outboxDir, `${outboxEvent.event_id}.json`);
      const tmp = `${target}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify(outboxEvent), "utf8");
      fs.renameSync(tmp, target);
      outboxEventsPumped += 1;

      // Pump WS event
      const wsPayload = JSON.stringify({
        type: "agent_state",
        data: {
          agentId: `agent-${seq % 5}`,
          status: seq % 2 === 0 ? "running" : "idle",
          project: "demo",
          ts: Date.now(),
        },
      });
      for (const client of wsClients) {
        client.send(wsPayload);
        wsEventsPumped += 1;
      }

      // Pump sessions.jsonl line every 3 ticks
      if (seq % 3 === 0) {
        const line = JSON.stringify({
          ts: new Date().toISOString(),
          hubId: hub.hubId,
          project: "demo",
          event: "status",
          agentId: `agent-${seq % 5}`,
          status: "running",
          activity: `soak tick ${seq}`,
        });
        fs.appendFileSync(path.join(projectDir, "sessions.jsonl"), line + "\n", "utf8");
        journalLinesPumped += 1;
      }

      // Pump inbox message every 4 ticks
      if (seq % 4 === 0) {
        pendingInbox.push({
          id: `soak-msg-${seq}`,
          recipientType: "session",
          recipientId: `agent-${seq % 5}`,
          kind: "feedback",
          subject: `Soak message ${seq}`,
          body: `Continue check #${seq}`,
          leaseToken: `lease-${seq}`,
          createdAt: new Date().toISOString(),
        });
      }
    }, intervalMs);

    const sampleTimer = setInterval(() => {
      rssSamples.push(process.memoryUsage().rss);
    }, sampleIntervalMs);

    try {
      rssSamples.push(process.memoryUsage().rss);
      while (Date.now() < deadline) {
        await Bun.sleep(Math.min(250, Math.max(20, deadline - Date.now())));
      }
      // Final flush
      await supervisor.runOnce();
      rssSamples.push(process.memoryUsage().rss);
    } finally {
      clearInterval(pumpTimer);
      clearInterval(sampleTimer);
    }

    const sorted = [...rssSamples].sort((a, b) => a - b);
    const minRssBytes = sorted[0] ?? 0;
    const p50RssBytes = percentile(sorted, 50);
    const p95RssBytes = percentile(sorted, 95);
    const maxRssBytes = sorted[sorted.length - 1] ?? 0;

    return {
      durationSec,
      samples: sorted.length,
      minRssBytes,
      p50RssBytes,
      p95RssBytes,
      maxRssBytes,
      p50RssMb: toMb(p50RssBytes),
      p95RssMb: toMb(p95RssBytes),
      maxRssMb: toMb(maxRssBytes),
      targetP95Mb: toMb(targetP95Bytes),
      passed: p95RssBytes <= targetP95Bytes,
      outboxEventsPumped,
      wsEventsPumped,
      journalLinesPumped,
      deliveriesProcessed,
      eventsUploaded,
      heartbeatsReceived,
    };
  } finally {
    await supervisor.stop();
    server.stop(true);
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
}

function parseSoakArgs(argv: readonly string[]): { durationSec: number; intervalMs: number; json: boolean } {
  let durationSec = 1800; // default 30 minutes per spec
  let intervalMs = 100;
  let json = false;
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === "--duration-sec") durationSec = Number(argv[++i] || 1800);
    else if (argv[i] === "--interval-ms") intervalMs = Number(argv[++i] || 100);
    else if (argv[i] === "--json") json = true;
  }
  return { durationSec, intervalMs, json };
}

if (import.meta.main) {
  const args = parseSoakArgs(process.argv.slice(2));
  runSoak({ durationSec: args.durationSec, intervalMs: args.intervalMs })
    .then((summary) => {
      if (args.json) {
        console.log(JSON.stringify(summary, null, 2));
      } else {
        console.log(
          `slp-agentd soak (${summary.durationSec}s, ${summary.samples} samples): ` +
            `p50=${summary.p50RssMb}MB p95=${summary.p95RssMb}MB max=${summary.maxRssMb}MB ` +
            `(target p95 <= ${summary.targetP95Mb}MB) passed=${summary.passed} ` +
            `uploaded=${summary.eventsUploaded} delivered=${summary.deliveriesProcessed} heartbeats=${summary.heartbeatsReceived}`,
        );
      }
      if (!summary.passed) process.exitCode = 1;
    })
    .catch((err) => {
      console.error(`slp-agentd soak failed: ${err instanceof Error ? err.message : String(err)}`);
      process.exitCode = 1;
    });
}
