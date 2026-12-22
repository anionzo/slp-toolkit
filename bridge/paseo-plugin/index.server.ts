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
 * - "both": write the outbox event and also POST it to the Cloudflare Worker.
 *
 * Config path: $SLP_BRIDGE_CONFIG, or $SLP_HOME/bridge.json, or ~/.slp/bridge.json.
 * Without a config file the plugin uses the outbox sink for SLP agents.
 */

import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

interface BridgeConfig {
  sink?: "outbox" | "worker" | "both";
  outboxDir?: string;
  workerUrl?: string;
  hmacSecret?: string;
  allowedProjects?: string[];
  timeoutMs?: number;
  sendAttempts?: number;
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
  addHook(name: "agent.archive.after", handler: (e: { agent: HookAgent; archivedAt: string }) => Promise<void>): (() => void) | void;
  addHook(name: "agent.close.after", handler: (e: { agent: HookAgent }) => Promise<void>): (() => void) | void;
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

// turnId is stable when Paseo provides it; a random UUID prevents same-second collisions otherwise.
export function eventId(agentId: string, turnId: string | null, outcome: string, nowSec: number): string {
  const key = turnId || `${nowSec}:${crypto.randomUUID()}`;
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

export function buildLifecycleEvent(
  agent: HookAgent,
  meta: SlpMeta,
  status: "archived" | "closed",
  nowSec: number,
  dedupKey: string | null = null,
) {
  return {
    event_id: eventId(agent.id, dedupKey, status, nowSec),
    agent_id: agent.id,
    turn_id: null,
    outcome: status,
    status,
    error: null,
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

type WorkerPayload = ReturnType<typeof buildEvent> & { summary: string };

interface DeadLetterRecord {
  ts: string | number;
  endpoint: string;
  status?: number;
  body?: string;
  error?: string;
  payload: WorkerPayload;
  attempts?: number;
}

// Write to a temp name, then rename, so a reader never sees half a file.
export function writeOutbox(dir: string, event: { event_id: string }): string {
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, `${event.event_id}.json`);
  if (fs.existsSync(file)) return file;
  const tmp = `${file}.${process.pid}.${crypto.randomBytes(4).toString("hex")}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(event), "utf8");
  fs.renameSync(tmp, file);
  return file;
}

function readReportSummary(reportPath: string, maxChars = 1200): string {
  if (!reportPath || !fs.existsSync(reportPath)) return "(chưa có file báo cáo)";
  try {
    const fd = fs.openSync(reportPath, "r");
    try {
      const buffer = Buffer.alloc(maxChars * 4);
      const bytesRead = fs.readSync(fd, buffer, 0, buffer.length, 0);
      const text = buffer.subarray(0, bytesRead).toString("utf8").replace(/\r\n/g, "\n").trim();
      return text.length <= maxChars ? text : text.slice(0, maxChars - 15).trimEnd() + "\n...[truncated]";
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    return "(không đọc được file báo cáo)";
  }
}

function deadLetterPath(): string {
  return path.join(slpHome(), "events-failed.jsonl");
}

function appendDeadLetterUnsafe(record: object): void {
  try {
    const logPath = deadLetterPath();
    fs.mkdirSync(path.dirname(logPath), { recursive: true });
    fs.appendFileSync(logPath, JSON.stringify(record) + "\n", "utf8");
  } catch {
    // A daemon hook must not throw.
  }
}


function appendHookError(record: object): void {
  try {
    const logPath = path.join(slpHome(), "events-hook-errors.jsonl");
    fs.mkdirSync(path.dirname(logPath), { recursive: true });
    fs.appendFileSync(logPath, JSON.stringify(record) + "\n", "utf8");
  } catch {
    // A daemon hook must not throw.
  }
}

function readDeadLetters(): DeadLetterRecord[] {
  try {
    const logPath = deadLetterPath();
    if (!fs.existsSync(logPath)) return [];
    return fs.readFileSync(logPath, "utf8")
      .split("\n")
      .filter(Boolean)
      .map((line) => {
        try { return JSON.parse(line) as DeadLetterRecord; } catch { return null; }
      })
      .filter((x): x is DeadLetterRecord => Boolean(x?.payload?.event_id && x.endpoint && typeof x.payload.project === "string"));
  } catch {
    return [];
  }
}

function writeDeadLetters(records: DeadLetterRecord[]): void {
  try {
    const logPath = deadLetterPath();
    fs.mkdirSync(path.dirname(logPath), { recursive: true });
    if (records.length === 0) {
      fs.rmSync(logPath, { force: true });
      return;
    }
    const tmp = `${logPath}.tmp`;
    fs.writeFileSync(tmp, records.map((r) => JSON.stringify(r)).join("\n") + "\n", "utf8");
    fs.renameSync(tmp, logPath);
  } catch {
    // A daemon hook must not throw.
  }
}

let deadLetterQueue: Promise<void> = Promise.resolve();

async function withDeadLetterLock<T>(fn: () => T | Promise<T>): Promise<T> {
  const run = deadLetterQueue.then(fn);
  deadLetterQueue = run.then(() => undefined, () => undefined);
  return run;
}

async function appendRawDeadLetter(record: object): Promise<void> {
  await withDeadLetterLock(() => appendDeadLetterUnsafe(record));
}

async function appendDeadLetter(record: DeadLetterRecord): Promise<void> {
  await appendRawDeadLetter(record);
}

function endpointFor(cfg: BridgeConfig): string {
  return `${(cfg.workerUrl || "").replace(/\/+$/, "")}/events`;
}

function projectAllowed(cfg: BridgeConfig, project: string): boolean {
  return !cfg.allowedProjects?.length || cfg.allowedProjects.some((p) => p.toLowerCase() === project.toLowerCase());
}

async function sendPayload(
  cfg: BridgeConfig,
  payload: WorkerPayload,
  endpoint: string,
): Promise<{ ok: boolean; status?: number; body?: string; error?: string }> {
  payload.ts = Math.floor(Date.now() / 1000);
  const rawBody = JSON.stringify(payload);
  const ts = String(payload.ts);
  const sig = crypto.createHmac("sha256", cfg.hmacSecret || "").update(`${ts}.${rawBody}`).digest("hex");
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), cfg.timeoutMs ?? 8000);

  try {
    const resp = await fetch(endpoint, {
      method: "POST",
      headers: { "content-type": "application/json; charset=utf-8", "x-slp-timestamp": ts, "x-slp-signature": `sha256=${sig}` },
      body: rawBody,
      signal: controller.signal,
    });
    if (!resp.ok) {
      const body = await resp.text().catch(() => "");
      return { ok: false, status: resp.status, body: body.slice(0, 200) };
    }
    return { ok: true, status: resp.status };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  } finally {
    clearTimeout(timer);
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function sendPayloadWithRetries(cfg: BridgeConfig, payload: WorkerPayload, endpoint: string) {
  const maxAttempts = Math.max(1, cfg.sendAttempts ?? 2);
  let last: { ok: boolean; status?: number; body?: string; error?: string } = { ok: false, error: "not_sent" };
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    last = await sendPayload(cfg, payload, endpoint);
    if (last.ok) return last;
    if (attempt < maxAttempts) await sleep(250 * attempt);
  }
  return last;
}

let flushingDeadLetters = false;

async function flushDeadLetters(cfg: BridgeConfig, limit = 20): Promise<void> {
  if (flushingDeadLetters) return;
  flushingDeadLetters = true;
  try {
    await withDeadLetterLock(async () => {
      const records = readDeadLetters();
      if (records.length === 0) return;
      const batch = records.slice(0, limit);
      const rest = records.slice(limit);
      const keep: DeadLetterRecord[] = [];
      const currentEndpoint = endpointFor(cfg);

      for (const rec of batch) {
        // Never forward an old report to a different destination or a now-excluded project.
        if (rec.endpoint !== currentEndpoint || !projectAllowed(cfg, rec.payload.project)) {
          keep.push(rec);
          continue;
        }
        const result = await sendPayload(cfg, rec.payload, rec.endpoint);
        if (!result.ok) {
          keep.push({
            ...rec,
            ts: Math.floor(Date.now() / 1000),
            status: result.status,
            body: result.body,
            error: result.error,
            attempts: (rec.attempts || 0) + 1,
          });
        }
      }
      writeDeadLetters([...rest, ...keep]);
    });
  } finally {
    flushingDeadLetters = false;
  }
}

async function postToWorker(cfg: BridgeConfig, event: ReturnType<typeof buildEvent>): Promise<void> {
  if (!cfg.workerUrl || !cfg.hmacSecret) return;
  const payload: WorkerPayload = { ...event, summary: readReportSummary(event.report_path) };
  const endpoint = endpointFor(cfg);
  const result = await sendPayloadWithRetries(cfg, payload, endpoint);
  if (!result.ok) {
    await appendDeadLetter({
      ts: Math.floor(Date.now() / 1000),
      endpoint,
      status: result.status,
      body: result.body,
      error: result.error,
      payload,
      attempts: 1,
    });
  }
}

export default function contribute(server: PluginServerContext) {
  const flushTimer = setInterval(() => {
    const cfg = loadConfig();
    if (cfg.sink === "worker" || cfg.sink === "both") void flushDeadLetters(cfg);
  }, 60_000);
  flushTimer.unref?.();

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
      if (!projectAllowed(cfg, meta.project)) return;
      const sink = cfg.sink || "outbox";
      if (sink === "worker" || sink === "both") await flushDeadLetters(cfg).catch(() => undefined);
      const event = buildEvent(agent, meta, turnId, outcome, Math.floor(Date.now() / 1000));
      let outboxError: unknown = null;
      if (sink === "outbox" || sink === "both") {
        try {
          writeOutbox(cfg.outboxDir || path.join(meta.home || slpHome(), "cloud", "outbox"), event);
        } catch (err) {
          outboxError = err;
        }
      }
      if (sink === "worker" || sink === "both") await postToWorker(cfg, event);
      if (outboxError) {
        appendHookError({
          hook: "outbox",
          agentId: agent.id,
          error: outboxError instanceof Error ? outboxError.message : String(outboxError),
          event,
        });
      }
    } catch (err) {
      appendHookError({ hook: "agent.turn.after", agentId: agent?.id, error: err instanceof Error ? err.message : String(err) });
    }
  });

  const writeLifecycleOutbox = (
    hookName: "agent.archive.after" | "agent.close.after",
    agent: HookAgent,
    status: "archived" | "closed",
    rawTs?: string,
  ) => {
    try {
      const meta = metaFromAgent(agent);
      if (!meta) return;
      const cfg = loadConfig();
      if (!projectAllowed(cfg, meta.project)) return;
      const sink = cfg.sink || "outbox";
      if (sink !== "outbox" && sink !== "both") return;
      const parsedMs = rawTs ? Date.parse(rawTs) : Number.NaN;
      const tsSec = Number.isFinite(parsedMs) ? Math.floor(parsedMs / 1000) : Math.floor(Date.now() / 1000);
      const dedupKey = status === "archived" && rawTs ? rawTs : null;
      const event = buildLifecycleEvent(agent, meta, status, tsSec, dedupKey);
      writeOutbox(cfg.outboxDir || path.join(meta.home || slpHome(), "cloud", "outbox"), event);
    } catch (err) {
      appendHookError({ hook: hookName, agentId: agent?.id, error: err instanceof Error ? err.message : String(err) });
    }
  };

  let removeArchive: (() => void) | void;
  try {
    removeArchive = server.addHook("agent.archive.after", async ({ agent, archivedAt }) => {
      writeLifecycleOutbox("agent.archive.after", agent, "archived", archivedAt);
    });
  } catch {
    // Older Paseo runtimes (< 0.21) may not expose agent.archive.after.
  }

  let removeClose: (() => void) | void;
  try {
    removeClose = server.addHook("agent.close.after", async ({ agent }) => {
      writeLifecycleOutbox("agent.close.after", agent, "closed");
    });
  } catch {
    // Older Paseo runtimes (< 0.21) may not expose agent.close.after.
  }

  return () => {
    clearInterval(flushTimer);
    if (typeof removeCreate === "function") removeCreate();
    if (typeof removeTurn === "function") removeTurn();
    if (typeof removeArchive === "function") removeArchive();
    if (typeof removeClose === "function") removeClose();
  };
}
