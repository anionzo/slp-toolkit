/**
 * Paseo daemon plugin for SLP (Paseo >= 0.18).
 *
 * Hook payloads carry no labels, only `agent.metadata`. `slp run` passes its correlation data
 * as `--env SLP_*`; `agent.create.before` copies those values into `metadata["slp"]`, and
 * `agent.turn.after` reads them back for every provider.
 *
 * Sinks (config `sink`):
 * - "outbox" (default): write one JSON file per event to <SLP_HOME>/cloud/outbox/. No network
 *   call inside the daemon hook; bridge/itsaplan sends the events.
 * - "worker": sign the event and POST it to the Cloudflare Worker `/events` (bridge/worker).
 *
 * Config path: $SLP_BRIDGE_CONFIG, or $SLP_HOME/bridge.json, or ~/.slp/bridge.json.
 * Without a config file the plugin uses the outbox sink for SLP agents.
 */

import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

interface BridgeConfig {
  sink?: "outbox" | "worker";
  outboxDir?: string;
  workerUrl?: string;
  hmacSecret?: string;
  allowedProjects?: string[];
  timeoutMs?: number;
}

type JsonValue = string | number | boolean | null | JsonValue[] | { [key: string]: JsonValue };

interface HookAgent {
  id: string;
  provider?: string;
  cwd?: string;
  title?: string | null;
  metadata?: Record<string, JsonValue>;
}

type TurnOutcome =
  | { kind: "completed" }
  | { kind: "failed"; error?: { message?: string; code?: string } }
  | { kind: "canceled"; reason?: string };

interface CreateRequest {
  config?: unknown;
  env?: Record<string, string>;
  metadata?: Record<string, JsonValue>;
  workspaceId?: string | null;
}

interface PluginServerContext {
  addHook(name: "agent.create.before", handler: (e: { request: CreateRequest }) => Promise<CreateRequest | undefined>): (() => void) | void;
  addHook(name: "agent.turn.after", handler: (e: { agent: HookAgent; turnId: string | null; outcome: TurnOutcome }) => Promise<void>): (() => void) | void;
}

export interface SlpMeta {
  project: string;
  role: string;
  name: string;
  task: string;
  origin: string;
  report: string;
  // The SLP_HOME of the `slp run` that made the agent. The daemon may run with another one.
  home: string;
}

const ENV_KEYS: Record<keyof SlpMeta, string> = {
  project: "SLP_PROJECT",
  role: "SLP_ROLE",
  name: "SLP_NAME",
  task: "SLP_TASK",
  origin: "SLP_ORIGIN",
  report: "SLP_REPORT",
  home: "SLP_HOME",
};

function slpHome(): string {
  return process.env.SLP_HOME || path.join(os.homedir(), ".slp");
}

function loadConfig(): BridgeConfig {
  const cfgPath = process.env.SLP_BRIDGE_CONFIG || path.join(slpHome(), "bridge.json");
  try {
    return JSON.parse(fs.readFileSync(cfgPath, "utf8")) as BridgeConfig;
  } catch {
    return {};
  }
}

// The SLP correlation values from the env `slp run` passed, or null for a non-SLP agent.
export function metaFromEnv(env: Record<string, string> | undefined): SlpMeta | null {
  if (!env || !env.SLP_PROJECT) return null;
  const meta = {} as SlpMeta;
  for (const [key, envKey] of Object.entries(ENV_KEYS)) meta[key as keyof SlpMeta] = env[envKey] ?? "";
  return meta;
}

export function metaFromAgent(agent: HookAgent): SlpMeta | null {
  const raw = agent.metadata?.slp;
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const obj = raw as Record<string, JsonValue>;
  if (typeof obj.project !== "string" || !obj.project) return null;
  const meta = {} as SlpMeta;
  for (const key of Object.keys(ENV_KEYS)) meta[key as keyof SlpMeta] = typeof obj[key] === "string" ? (obj[key] as string) : "";
  return meta;
}

// A provider without a turn id still gets a stable id per agent and outcome within one second.
export function eventId(agentId: string, turnId: string | null, outcome: string, nowSec: number): string {
  const key = turnId || String(nowSec);
  return crypto.createHash("sha256").update(`${agentId}:${key}:${outcome}`).digest("hex").slice(0, 32);
}

export function buildEvent(agent: HookAgent, meta: SlpMeta, turnId: string | null, outcome: TurnOutcome, nowSec: number) {
  const kind = outcome?.kind ?? "completed";
  return {
    event_id: eventId(agent.id, turnId, kind, nowSec),
    agent_id: agent.id,
    turn_id: turnId,
    outcome: kind,
    error: kind === "failed" ? (outcome as { error?: { message?: string } }).error?.message ?? null : null,
    project: meta.project,
    role: meta.role,
    name: meta.name,
    task_id: meta.task,
    origin: meta.origin,
    report_path: meta.report,
    cwd: agent.cwd ?? null,
    ts: nowSec,
  };
}

// Write to a temp name, then rename, so a reader never sees half a file.
export function writeOutbox(dir: string, event: { event_id: string }): string {
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, `${event.event_id}.json`);
  if (fs.existsSync(file)) return file;
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(event), "utf8");
  fs.renameSync(tmp, file);
  return file;
}

function appendDeadLetter(record: Record<string, unknown>): void {
  try {
    const logPath = path.join(slpHome(), "events-failed.jsonl");
    fs.mkdirSync(path.dirname(logPath), { recursive: true });
    fs.appendFileSync(logPath, JSON.stringify(record) + "\n", "utf8");
  } catch {
    // A daemon hook must not throw.
  }
}

function readReportSummary(reportPath: string, maxChars = 1200): string {
  try {
    const text = fs.readFileSync(reportPath, "utf8").replace(/\r\n/g, "\n").trim();
    return text.length <= maxChars ? text : text.slice(0, maxChars - 15).trimEnd() + "\n...[truncated]";
  } catch {
    return "(chưa có file báo cáo)";
  }
}

async function postToWorker(cfg: BridgeConfig, event: ReturnType<typeof buildEvent>): Promise<void> {
  if (!cfg.workerUrl || !cfg.hmacSecret) return;
  const payload = { ...event, summary: readReportSummary(event.report_path) };
  const rawBody = JSON.stringify(payload);
  const ts = String(event.ts);
  const sig = crypto.createHmac("sha256", cfg.hmacSecret).update(`${ts}.${rawBody}`).digest("hex");
  const endpoint = `${cfg.workerUrl.replace(/\/+$/, "")}/events`;
  try {
    const resp = await fetch(endpoint, {
      method: "POST",
      headers: { "content-type": "application/json; charset=utf-8", "x-slp-timestamp": ts, "x-slp-signature": `sha256=${sig}` },
      body: rawBody,
      signal: AbortSignal.timeout(cfg.timeoutMs ?? 8000),
    });
    if (!resp.ok) appendDeadLetter({ ts, endpoint, status: resp.status, body: (await resp.text().catch(() => "")).slice(0, 200), payload });
  } catch (err) {
    appendDeadLetter({ ts, endpoint, error: err instanceof Error ? err.message : String(err), payload });
  }
}

export default function contribute(server: PluginServerContext) {
  const removeCreate = server.addHook("agent.create.before", async ({ request }) => {
    try {
      const meta = metaFromEnv(request.env);
      if (!meta) return undefined;
      return { ...request, metadata: { ...(request.metadata ?? {}), slp: { ...meta } } };
    } catch {
      // A throw here would fail the agent creation.
      return undefined;
    }
  });

  const removeTurn = server.addHook("agent.turn.after", async ({ agent, turnId, outcome }) => {
    try {
      const meta = metaFromAgent(agent);
      if (!meta) return;
      const cfg = loadConfig();
      if (cfg.allowedProjects?.length && !cfg.allowedProjects.some((p) => p.toLowerCase() === meta.project.toLowerCase())) return;
      const event = buildEvent(agent, meta, turnId, outcome, Math.floor(Date.now() / 1000));
      if (cfg.sink === "worker") await postToWorker(cfg, event);
      else writeOutbox(cfg.outboxDir || path.join(meta.home || slpHome(), "cloud", "outbox"), event);
    } catch (err) {
      appendDeadLetter({ hook: "agent.turn.after", agentId: agent?.id, error: err instanceof Error ? err.message : String(err) });
    }
  });

  return () => {
    if (typeof removeCreate === "function") removeCreate();
    if (typeof removeTurn === "function") removeTurn();
  };
}
