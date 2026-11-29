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
    const text = fs.readFileSync(reportPath, "utf8").replace(/\r\n/g, "\n").trim();
    if (text.length <= maxChars) return text;
    return text.slice(0, maxChars - 15).trimEnd() + "\n...[truncated]";
  } catch {
    return "(không đọc được file báo cáo)";
  }
}

function appendDeadLetter(record: Record<string, unknown>): void {
  try {
    const logPath = path.join(getSlpHome(), "events-failed.jsonl");
    fs.mkdirSync(path.dirname(logPath), { recursive: true });
    fs.appendFileSync(logPath, JSON.stringify(record) + "\n", "utf8");
  } catch {
    // never throw inside daemon hook
  }
}

export default function contribute(server: PluginServerContext) {
  return server.addHook("agent.turn.after", async (event: TurnAfterEvent) => {
    const cfg = loadConfig();
    if (!cfg) return;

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

    const turnKey = event.turnId || String(Math.floor(Date.now() / 1000));
    const eventId = crypto
      .createHash("sha256")
      .update(`${agentId}:${turnKey}:${outcome}`)
      .digest("hex")
      .slice(0, 32);

    const payload = {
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

    const rawBody = JSON.stringify(payload);
    const ts = String(payload.ts);
    const sig = crypto
      .createHmac("sha256", cfg.hmacSecret)
      .update(`${ts}.${rawBody}`)
      .digest("hex");

    const endpoint = `${cfg.workerUrl.replace(/\/+$/, "")}/events`;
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
        appendDeadLetter({ ts, endpoint, status: resp.status, body: body.slice(0, 200), payload });
      }
    } catch (err) {
      appendDeadLetter({
        ts,
        endpoint,
        error: err instanceof Error ? err.message : String(err),
        payload,
      });
    } finally {
      clearTimeout(timer);
    }
  });
}
