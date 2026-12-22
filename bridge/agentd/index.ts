#!/usr/bin/env bun
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { CloudClient } from "./cloudClient.ts";
import { MirrorEngine } from "./mirror.ts";
import { resolvePaseoBin, resolveSlpScript } from "./processAdapter.ts";
import { collectEnvSecrets } from "./redact.ts";
import { DurableSpool } from "./spool.ts";
import { AgentdSupervisor, readHealthSnapshot } from "./supervisor.ts";
import {
  DEFAULT_MAX_REPORT_BYTES,
  DEFAULT_MIRROR_OPERATION_TIMEOUT_MS,
  DEFAULT_RSS_WARN_BYTES,
  DEFAULT_RSS_WARN_DURATION_MS,
  DEFAULT_SPOOL_MAX_BYTES,
  type AgentdConfig,
  type HubIdentity,
  type MirrorBindingConfig,
} from "./types.ts";

interface CloudFileConfig {
  url?: string;
  teamId?: string | number;
  registryKeyEnv?: string;
  sendPaths?: boolean;
  enableWs?: boolean;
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
  mirrorBindings?: MirrorBindingConfig[];
  mirrorOperationTimeoutMs?: number;
}

function readJson<T>(filePath: string, fallback: T): T {
  try {
    return JSON.parse(fs.readFileSync(filePath, "utf8").replace(/^\uFEFF/, "")) as T;
  } catch {
    return fallback;
  }
}

export type MirrorCliSubcommand = "pull" | "push" | "status" | "reconcile";

export interface ParsedCliArgs {
  cmd: "start" | "status" | "mirror" | "help";
  mirrorSubcmd?: MirrorCliSubcommand;
  bindingId?: number;
  repo: string;
  knownsRoot: string;
  project: string;
  branch: string;
  once: boolean;
  json: boolean;
  team: string;
  home: string;
}

export function parseCliArgs(argv: readonly string[]): ParsedCliArgs {
  const rawCmd = argv[0] || "help";
  const cmd: ParsedCliArgs["cmd"] =
    rawCmd === "start" || rawCmd === "status" || rawCmd === "mirror" || rawCmd === "help"
      ? rawCmd
      : "help";
  const opts: ParsedCliArgs = {
    cmd,
    repo: "",
    knownsRoot: "",
    project: "",
    branch: "",
    once: false,
    json: false,
    team: "",
    home: "",
  };

  let startIdx = 1;
  if (cmd === "mirror") {
    const rawSub = argv[1] || "";
    if (rawSub === "-h" || rawSub === "--help" || !rawSub) {
      opts.cmd = "help";
      return opts;
    }
    if (rawSub !== "pull" && rawSub !== "push" && rawSub !== "status" && rawSub !== "reconcile") {
      throw new Error(`Unknown mirror subcommand: ${rawSub} (expected pull|push|status|reconcile)`);
    }
    opts.mirrorSubcmd = rawSub;
    startIdx = 2;
  }

  for (let i = startIdx; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--once") opts.once = true;
    else if (arg === "--json") opts.json = true;
    else if (arg === "--team") opts.team = argv[++i] || "";
    else if (arg === "--home") opts.home = argv[++i] || "";
    else if (arg === "--binding") {
      const rawVal = argv[++i] || "";
      const num = Number(rawVal);
      if (!Number.isInteger(num) || num <= 0) {
        throw new Error(`Invalid --binding value: ${rawVal}`);
      }
      opts.bindingId = num;
    } else if (arg === "--repo") opts.repo = argv[++i] || "";
    else if (arg === "--knowns-root") opts.knownsRoot = argv[++i] || "";
    else if (arg === "--project") opts.project = argv[++i] || "";
    else if (arg === "--branch") opts.branch = argv[++i] || "";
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

  const mirrorBindings: MirrorBindingConfig[] = Array.isArray(cloudCfg.mirrorBindings)
    ? cloudCfg.mirrorBindings
        .filter(
          (b): b is MirrorBindingConfig =>
            Boolean(b) &&
            Number.isInteger(Number(b.bindingId)) &&
            Number(b.bindingId) > 0 &&
            typeof b.repoPath === "string" &&
            b.repoPath.length > 0 &&
            typeof b.knownsRoot === "string" &&
            b.knownsRoot.length > 0,
        )
        .map((b) => ({
          bindingId: Number(b.bindingId),
          projectKey: String(b.projectKey || "unknown"),
          repoPath: b.repoPath,
          knownsRoot: b.knownsRoot,
          branch: b.branch ? String(b.branch) : undefined,
        }))
    : [];

  const defaultScopes = [`slpInbox:${teamId}`, `slpRegistry:${teamId}`];
  const baseScopes =
    Array.isArray(cloudCfg.syncScopes) && cloudCfg.syncScopes.length > 0
      ? cloudCfg.syncScopes
      : defaultScopes;
  const syncScopes = [
    ...new Set([...baseScopes, ...mirrorBindings.map((b) => `proMirror:${b.bindingId}`)]),
  ];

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
    enableWs: env.SLP_AGENTD_DISABLE_WS !== "1" && cloudCfg.enableWs !== false,
    mirrorBindings,
    mirrorOperationTimeoutMs: Number(
      env.SLP_MIRROR_OPERATION_TIMEOUT_MS ||
        cloudCfg.mirrorOperationTimeoutMs ||
        DEFAULT_MIRROR_OPERATION_TIMEOUT_MS,
    ),
  };

  return { config, hub };
}

function printUsage(): void {
  console.log(
    "Usage:\n" +
      "  bun run bridge/agentd/index.ts start [--once] [--team <id>] [--home <dir>] [--json]\n" +
      "  bun run bridge/agentd/index.ts status [--home <dir>] [--json]\n" +
      "  bun run bridge/agentd/index.ts mirror pull|push|status|reconcile --binding <id> [--repo <path>] [--knowns-root <path>] [--home <dir>] [--team <id>] [--json]",
  );
}

async function runMirrorCli(args: ParsedCliArgs): Promise<void> {
  if (!args.mirrorSubcmd) {
    printUsage();
    process.exitCode = 1;
    return;
  }
  if (!args.bindingId) {
    throw new Error("Missing required --binding <id> for mirror command");
  }

  const { config } = loadAgentdConfig({ home: args.home, team: args.team });
  const knownSecrets = collectEnvSecrets(process.env, [config.apiKey]);
  const spool = new DurableSpool({
    dbPath: path.join(config.slpHome, "agentd", "spool.db"),
    maxBytes: config.spoolMaxBytes,
  });

  try {
    const cloudClient = new CloudClient({
      apiUrl: config.apiUrl,
      teamId: config.teamId,
      hubId: config.hubId,
      apiKey: config.apiKey,
      knownSecrets,
    });

    const engine = new MirrorEngine({
      slpHome: config.slpHome,
      spool,
      cloudClient,
      operationTimeoutMs: config.mirrorOperationTimeoutMs,
      knownSecrets,
    });

    if (config.mirrorBindings && config.mirrorBindings.length > 0) {
      engine.syncConfigBindings(config.mirrorBindings);
    }

    if (args.repo || args.knownsRoot) {
      const existing = spool.getMirrorBinding(args.bindingId);
      const repoPath = args.repo || existing?.repoPath || "";
      const knownsRoot =
        args.knownsRoot || existing?.knownsRoot || (repoPath ? path.join(repoPath, ".knowns") : "");
      if (!repoPath || !knownsRoot) {
        throw new Error("Both --repo and --knowns-root (or existing binding) are required");
      }
      engine.registerBinding({
        bindingId: args.bindingId,
        projectKey: args.project || existing?.projectKey || "unknown",
        repoPath,
        knownsRoot,
        branch: args.branch || existing?.branch || "main",
      });
    }

    if (args.mirrorSubcmd === "pull") {
      const res = await engine.pullBinding(args.bindingId);
      if (args.json) {
        console.log(JSON.stringify(res, null, 2));
      } else {
        console.log(
          `mirror pull binding=${res.bindingId} ok=${res.ok} rev=${res.lastPulledRev}/${res.headRev} applied=${res.appliedCount} deleted=${res.deletedCount} backups=${res.conflictsPreserved.length}${res.error ? ` error=${res.error}` : ""}`,
        );
      }
      if (!res.ok) process.exitCode = 1;
      return;
    }

    if (args.mirrorSubcmd === "push") {
      const res = await engine.pushBinding(args.bindingId);
      if (args.json) {
        console.log(JSON.stringify(res, null, 2));
      } else {
        console.log(
          `mirror push binding=${res.bindingId} ok=${res.ok} pushed=${res.pushedCount} accepted=${res.acceptedCount} conflicts=${res.conflictCount} stale=${res.staleCount} rejected=${res.rejectedCount}${res.error ? ` error=${res.error}` : ""}`,
        );
      }
      if (!res.ok) process.exitCode = 1;
      return;
    }

    if (args.mirrorSubcmd === "reconcile") {
      const res = await engine.reconcileBinding(args.bindingId);
      if (args.json) {
        console.log(JSON.stringify(res, null, 2));
      } else {
        console.log(
          `mirror reconcile binding=${res.bindingId} ok=${res.ok} rev=${res.currentRev} created=${res.created} updated=${res.updated} tombstoned=${res.tombstoned} conflicts=${res.conflictsOpened}${res.error ? ` error=${res.error}` : ""}`,
        );
      }
      if (!res.ok) process.exitCode = 1;
      return;
    }

    const res = await engine.getBindingStatus(args.bindingId);
    if (args.json) {
      console.log(JSON.stringify(res, null, 2));
    } else {
      console.log(
        `mirror status binding=${res.bindingId} ok=${res.ok} objects=${res.localObjectCount} lagRev=${res.lagRev} backups=${res.conflictBackups.length}${res.remoteError ? ` remoteError=${res.remoteError}` : ""}`,
      );
    }
    if (!res.ok) process.exitCode = 1;
  } finally {
    spool.close();
  }
}

async function main(): Promise<void> {
  const args = parseCliArgs(process.argv.slice(2));
  if (args.cmd === "help") {
    printUsage();
    return;
  }

  if (args.cmd === "mirror") {
    await runMirrorCli(args);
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
      const deadLetters = health.spoolDeadLetterCount ?? 0;
      console.log(
        `slp-agentd v${health.version} status=${health.status} pid=${health.pid} rss=${rssMb}MB spool=${health.spoolCount} (${health.spoolBytes}B) deadLetters=${deadLetters} ws=${health.wsState} updated=${health.updatedAt}`,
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
