#!/usr/bin/env bun
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { resolvePaseoBin, resolveSlpScript } from "./processAdapter.ts";
import { AgentdSupervisor, readHealthSnapshot } from "./supervisor.ts";
import {
  DEFAULT_MAX_REPORT_BYTES,
  DEFAULT_RSS_WARN_BYTES,
  DEFAULT_RSS_WARN_DURATION_MS,
  DEFAULT_SPOOL_MAX_BYTES,
  type AgentdConfig,
  type HubIdentity,
} from "./types.ts";

interface CloudFileConfig {
  url?: string;
  teamId?: string | number;
  registryKeyEnv?: string;
  sendPaths?: boolean;
  paseoWsUrl?: string;
  reportPattern?: string;
  syncScopes?: string[];
  pollIntervalMs?: number;
  sweepIntervalMs?: number;
  heartbeatIntervalMs?: number;
  spoolMaxBytes?: number;
  rssWarnBytes?: number;
  rssWarnDurationMs?: number;
  maxReportBytes?: number;
  issueSessionTokens?: boolean;
}

function readJson<T>(filePath: string, fallback: T): T {
  try {
    return JSON.parse(fs.readFileSync(filePath, "utf8").replace(/^\uFEFF/, "")) as T;
  } catch {
    return fallback;
  }
}

export interface ParsedCliArgs {
  cmd: "start" | "status" | "help";
  once: boolean;
  json: boolean;
  team: string;
  home: string;
}

export function parseCliArgs(argv: readonly string[]): ParsedCliArgs {
  const rawCmd = argv[0] || "help";
  const cmd: ParsedCliArgs["cmd"] =
    rawCmd === "start" || rawCmd === "status" || rawCmd === "help" ? rawCmd : "help";
  const opts: ParsedCliArgs = {
    cmd,
    once: false,
    json: false,
    team: "",
    home: "",
  };
  for (let i = 1; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--once") opts.once = true;
    else if (arg === "--json") opts.json = true;
    else if (arg === "--team") opts.team = argv[++i] || "";
    else if (arg === "--home") opts.home = argv[++i] || "";
    else if (arg === "-h" || arg === "--help") opts.cmd = "help";
    else throw new Error(`Unknown argument: ${arg}`);
  }
  return opts;
}

export function loadAgentdConfig(
  opts: { home?: string; team?: string } = {},
  env: Record<string, string | undefined> = process.env,
): { config: AgentdConfig; hub: HubIdentity } {
  const slpHome = opts.home || env.SLP_HOME || path.join(os.homedir(), ".slp");
  const cloudCfg = readJson<CloudFileConfig>(path.join(slpHome, "cloud.json"), {});
  const hub = readJson<HubIdentity | null>(path.join(slpHome, "hub.json"), null);

  if (!hub || !hub.hubId) {
    throw new Error(`No hub.json with hubId in ${slpHome}. Run: slp hub register`);
  }

  const keyEnv = cloudCfg.registryKeyEnv || "ITSAPLAN_API_KEY";
  const apiUrl = String(env.ITSAPLAN_URL || cloudCfg.url || "").replace(/\/+$/, "");
  const teamId = String(opts.team || env.SLP_CLOUD_TEAM_ID || cloudCfg.teamId || "");
  const apiKey = String(env[keyEnv] || "");

  if (!apiUrl) throw new Error("Missing ITSAPLAN_URL or cloud.json.url");
  if (!teamId) throw new Error("Missing teamId (--team, SLP_CLOUD_TEAM_ID, or cloud.json.teamId)");
  if (!apiKey) throw new Error(`Missing API key in env ${keyEnv}`);

  const defaultScopes = [`slpInbox:${teamId}`, `slpRegistry:${teamId}`];
  const syncScopes = Array.isArray(cloudCfg.syncScopes) && cloudCfg.syncScopes.length > 0
    ? cloudCfg.syncScopes
    : defaultScopes;

  const config: AgentdConfig = {
    slpHome,
    apiUrl,
    teamId,
    hubId: hub.hubId,
    apiKey,
    keyEnv,
    sendPaths: cloudCfg.sendPaths !== false,
    paseoWsUrl: env.PASEO_WS_URL || cloudCfg.paseoWsUrl || "ws://127.0.0.1:6767/ws",
    paseoBin: resolvePaseoBin(env.PASEO_BIN, process.platform, env),
    slpScript: resolveSlpScript(slpHome, env.SLP_SCRIPT, process.platform, env),
    reportPattern: env.SLP_REPORT_PATTERN || cloudCfg.reportPattern || "*-report.md",
    syncScopes,
    pollIntervalMs: Number(env.SLP_AGENTD_POLL_MS || cloudCfg.pollIntervalMs || 5_000),
    sweepIntervalMs: Number(env.SLP_AGENTD_SWEEP_MS || cloudCfg.sweepIntervalMs || 2_000),
    heartbeatIntervalMs: Number(env.SLP_AGENTD_HEARTBEAT_MS || cloudCfg.heartbeatIntervalMs || 30_000),
    spoolMaxBytes: Number(env.SLP_AGENTD_SPOOL_MAX_BYTES || cloudCfg.spoolMaxBytes || DEFAULT_SPOOL_MAX_BYTES),
    rssWarnBytes: Number(env.SLP_AGENTD_RSS_WARN_BYTES || cloudCfg.rssWarnBytes || DEFAULT_RSS_WARN_BYTES),
    rssWarnDurationMs: Number(
      env.SLP_AGENTD_RSS_WARN_DURATION_MS || cloudCfg.rssWarnDurationMs || DEFAULT_RSS_WARN_DURATION_MS,
    ),
    maxReportBytes: Number(env.SLP_AGENTD_MAX_REPORT_BYTES || cloudCfg.maxReportBytes || DEFAULT_MAX_REPORT_BYTES),
    issueSessionTokens: cloudCfg.issueSessionTokens !== false,
    enableFsWatch: env.SLP_AGENTD_DISABLE_FS_WATCH !== "1",
    enableWs: env.SLP_AGENTD_DISABLE_WS !== "1",
  };

  return { config, hub };
}

function printUsage(): void {
  console.log(
    "Usage:\n" +
      "  bun run bridge/agentd/index.ts start [--once] [--team <id>] [--home <dir>] [--json]\n" +
      "  bun run bridge/agentd/index.ts status [--home <dir>] [--json]",
  );
}

async function main(): Promise<void> {
  const args = parseCliArgs(process.argv.slice(2));
  if (args.cmd === "help") {
    printUsage();
    return;
  }

  if (args.cmd === "status") {
    const slpHome = args.home || process.env.SLP_HOME || path.join(os.homedir(), ".slp");
    const health = readHealthSnapshot(slpHome);
    if (!health) {
      const msg = { ok: false, error: `No health.json found in ${path.join(slpHome, "agentd")}` };
      console.log(args.json ? JSON.stringify(msg) : msg.error);
      process.exitCode = 1;
      return;
    }
    if (args.json) {
      console.log(JSON.stringify(health, null, 2));
    } else {
      const rssMb = (health.rssBytes / (1024 * 1024)).toFixed(1);
      console.log(
        `slp-agentd v${health.version} status=${health.status} pid=${health.pid} rss=${rssMb}MB spool=${health.spoolCount} (${health.spoolBytes}B) ws=${health.wsState} updated=${health.updatedAt}`,
      );
    }
    return;
  }

  const { config, hub } = loadAgentdConfig({ home: args.home, team: args.team });

  if (args.once) {
    config.enableFsWatch = false;
    config.enableWs = false;
    const supervisor = new AgentdSupervisor({ config, hub, registerSignals: false });
    try {
      // M1: hydrate sessionIndex from existing sessions.jsonl before sweeping inbox reports
      supervisor.fileWatcher.rebuildSessionIndexFromDisk();
      await supervisor.cloudClient.upsertHub(hub, config.sendPaths);
      const summary = await supervisor.runOnce();
      if (args.json) {
        console.log(JSON.stringify(summary, null, 2));
      } else {
        console.log(
          `slp-agentd --once: outbox=${summary.outboxIngested} journal=${summary.journalEvents} reports=${summary.reportsCaptured} uploaded=${summary.eventsUploaded} acked=${summary.messagesAcked} heartbeat=${summary.heartbeatOk}`,
        );
      }
    } finally {
      await supervisor.stop();
    }
    return;
  }

  const supervisor = new AgentdSupervisor({ config, hub, registerSignals: true });
  await supervisor.start();
  if (args.json) {
    console.log(JSON.stringify({ event: "started", hubId: hub.hubId, pid: process.pid }));
  } else {
    console.log(`slp-agentd started (hub=${hub.hubId}, pid=${process.pid})`);
  }
}

if (import.meta.main) {
  main().catch((err) => {
    console.error(`slp-agentd error: ${err instanceof Error ? err.message : String(err)}`);
    process.exitCode = 1;
  });
}
