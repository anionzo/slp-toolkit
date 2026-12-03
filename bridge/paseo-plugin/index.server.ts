/**
 * Paseo Daemon Plugin for SLP Event-Bridge (Paseo >= 0.14).
 *
 * Hooks `agent.turn.after` across ALL providers (Claude, Antigravity/agy, Codex,
 * OpenCode, Pi, Grok...) and sends a signed, compact (< 2 KB) event payload to
 * the Cloudflare Worker `/events` endpoint.
 *
 * Config path: $SLP_BRIDGE_CONFIG, or $SLP_HOME/bridge.json, or ~/.slp/bridge.json.
 */

import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

interface BridgeConfig {
  workerUrl: string;
  hmacSecret: string;
  sendAllSlpAgents?: boolean;
  allowedProjects?: string[];
  watchFile?: string;
  timeoutMs?: number;
  sendAttempts?: number;
}

interface TurnAfterEvent {
  agentId?: string;
  agent?: { id?: string; labels?: Record<string, string>; cwd?: string };
  labels?: Record<string, string>;
  turnId?: string;
  outcome?: { kind?: string } | string;
}

interface PluginServerContext {
  addHook: (
    hookName: string,
    handler: (event: TurnAfterEvent) => Promise<void> | void,
  ) => (() => void) | void;
}

interface EventPayload {
  event_id: string;
  task_id: string;
  agent_id: string;
  project: string;
  outcome: string;
  origin: string;
  report_path: string;
  summary: string;
  ts: number;
}

interface DeadLetterRecord {
  ts: string | number;
  endpoint: string;
  status?: number;
  body?: string;
  error?: string;
  payload: EventPayload;
  attempts?: number;
}

function getSlpHome(): string {
  return process.env.SLP_HOME || path.join(os.homedir(), ".slp");
}

function loadConfig(): BridgeConfig | null {
  const cfgPath = process.env.SLP_BRIDGE_CONFIG || path.join(getSlpHome(), "bridge.json");
  if (!fs.existsSync(cfgPath)) return null;
  try {
    const parsed = JSON.parse(fs.readFileSync(cfgPath, "utf8")) as BridgeConfig;
    if (!parsed.workerUrl || !parsed.hmacSecret) return null;
    return parsed;
  } catch {
    return null;
  }
}

function loadWatchIds(cfg: BridgeConfig): Set<string> {
  const wf = cfg.watchFile || path.join(getSlpHome(), "watch.json");
  if (!fs.existsSync(wf)) return new Set();
  try {
    const raw = JSON.parse(fs.readFileSync(wf, "utf8"));
    if (Array.isArray(raw)) return new Set(raw.map(String));
    if (raw && typeof raw === "object") return new Set(Object.keys(raw));
  } catch {
    // ignore malformed watch file
  }
  return new Set();
}

function readReportSummary(reportPath: string | undefined, maxChars = 1200): string {
  if (!reportPath || !fs.existsSync(reportPath)) return "(chưa có file báo cáo)";
  try {
    const fd = fs.openSync(reportPath, "r");
    try {
      const buffer = Buffer.alloc(maxChars * 4);
      const bytesRead = fs.readSync(fd, buffer, 0, buffer.length, 0);
      const text = buffer.subarray(0, bytesRead).toString("utf8").replace(/\r\n/g, "\n").trim();
      if (text.length <= maxChars) return text;
      return text.slice(0, maxChars - 15).trimEnd() + "\n...[truncated]";
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    return "(không đọc được file báo cáo)";
  }
}

function deadLetterPath(): string {
  return path.join(getSlpHome(), "events-failed.jsonl");
}

function appendDeadLetterUnsafe(record: DeadLetterRecord): void {
  try {
    const logPath = deadLetterPath();
    fs.mkdirSync(path.dirname(logPath), { recursive: true });
    fs.appendFileSync(logPath, JSON.stringify(record) + "\n", "utf8");
  } catch {
    // never throw inside daemon hook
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
      .filter((x): x is DeadLetterRecord => Boolean(x?.payload?.event_id));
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
    // never throw inside daemon hook
  }
}

let deadLetterQueue: Promise<void> = Promise.resolve();

async function withDeadLetterLock<T>(fn: () => T | Promise<T>): Promise<T> {
  const run = deadLetterQueue.then(fn);
  deadLetterQueue = run.then(() => undefined, () => undefined);
  return run;
}

async function appendDeadLetter(record: DeadLetterRecord): Promise<void> {
  await withDeadLetterLock(() => appendDeadLetterUnsafe(record));
}

function endpointFor(cfg: BridgeConfig): string {
  return `${cfg.workerUrl.replace(/\/+$/, "")}/events`;
}

async function sendPayload(cfg: BridgeConfig, payload: EventPayload): Promise<{ ok: boolean; status?: number; body?: string; error?: string }> {
  payload.ts = Math.floor(Date.now() / 1000);
  const rawBody = JSON.stringify(payload);
  const ts = String(payload.ts);
  const sig = crypto
    .createHmac("sha256", cfg.hmacSecret)
    .update(`${ts}.${rawBody}`)
    .digest("hex");

  const endpoint = endpointFor(cfg);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), cfg.timeoutMs ?? 8000);

  try {
    const resp = await fetch(endpoint, {
      method: "POST",
      headers: {
        "content-type": "application/json; charset=utf-8",
        "x-slp-timestamp": ts,
        "x-slp-signature": `sha256=${sig}`,
      },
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

async function sendPayloadWithRetries(cfg: BridgeConfig, payload: EventPayload): Promise<{ ok: boolean; status?: number; body?: string; error?: string }> {
  const maxAttempts = Math.max(1, cfg.sendAttempts ?? 2);
  let last: { ok: boolean; status?: number; body?: string; error?: string } = { ok: false, error: "not_sent" };
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    last = await sendPayload(cfg, payload);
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

      for (const rec of batch) {
        const result = await sendPayload(cfg, rec.payload);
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

export default function contribute(server: PluginServerContext) {
  const flushTimer = setInterval(() => {
    const cfg = loadConfig();
    if (cfg) void flushDeadLetters(cfg);
  }, 60_000);
  flushTimer.unref?.();

  const disposeHook = server.addHook("agent.turn.after", async (event: TurnAfterEvent) => {
    const cfg = loadConfig();
    if (!cfg) return;

    await flushDeadLetters(cfg).catch(() => undefined);

    const agentId = event.agentId || event.agent?.id || "";
    const labels: Record<string, string> = {
      ...(event.agent?.labels || {}),
      ...(event.labels || {}),
    };

    const project = labels["slp-project"] || "";
    const taskId = labels["slp-task"] || "";
    const origin = labels["slp-origin"] || "user";
    const reportPath = labels["slp-report"] || "";

    // Ignore non-SLP agents unless explicitly listed in watch.json
    const watched = loadWatchIds(cfg);
    const isSlpAgent = Boolean(labels["slp"] && project);
    const shouldSend = watched.has(agentId) || (cfg.sendAllSlpAgents !== false && isSlpAgent);
    if (!shouldSend || !agentId) return;

    if (cfg.allowedProjects && cfg.allowedProjects.length > 0 && project) {
      const allowed = new Set(cfg.allowedProjects.map((p) => p.toLowerCase()));
      if (!allowed.has(project.toLowerCase())) return;
    }

    const outcome =
      typeof event.outcome === "string"
        ? event.outcome
        : event.outcome?.kind || "completed";

    // turnId is stable when Paseo provides it; random UUID prevents same-second collisions otherwise.
    const turnKey = event.turnId || crypto.randomUUID();
    const eventId = crypto
      .createHash("sha256")
      .update(`${agentId}:${turnKey}:${outcome}`)
      .digest("hex")
      .slice(0, 32);

    const payload: EventPayload = {
      event_id: eventId,
      task_id: taskId || `slp-${agentId.slice(0, 8)}`,
      agent_id: agentId,
      project: project || "unknown",
      outcome,
      origin,
      report_path: reportPath,
      summary: readReportSummary(reportPath),
      ts: Math.floor(Date.now() / 1000),
    };

    const result = await sendPayloadWithRetries(cfg, payload);
    if (!result.ok) {
      await appendDeadLetter({
        ts: Math.floor(Date.now() / 1000),
        endpoint: endpointFor(cfg),
        status: result.status,
        body: result.body,
        error: result.error,
        payload,
        attempts: 1,
      });
    }
  });

  return () => {
    clearInterval(flushTimer);
    if (typeof disposeHook === "function") disposeHook();
  };
}
