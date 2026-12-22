#!/usr/bin/env node
// slp-cloud: pushes the hub identity (hub.json), session lineage (projects/*/sessions.jsonl)
// and Paseo turn outbox files of one SLP hub to the Itsaplan SLP registry (REST /teams/:teamId/slp/...). Node >= 20, no deps.
//
//   SLP_HOME=/path/to/hub ITSAPLAN_URL=https://host ITSAPLAN_API_KEY=... \
//     node bridge/itsaplan/slp-cloud.mjs sync --once [--team 4] [--json]
//   node bridge/itsaplan/slp-cloud.mjs status
//
// <SLP_HOME>/cloud.json (optional, no secrets): { "url", "teamId", "registryKeyEnv": "ITSAPLAN_API_KEY",
// "sendPaths": true }. Files written: <SLP_HOME>/cloud/{sync-cursor.json, sync-status.json, dead-letter.jsonl}.
// Cursor rules (Itsaplan docs/dev/slp-registry.md, "Sync client contract"): advance past a batch only
// after HTTP 200; rejected lines go to the dead-letter file; network/401/403/429/5xx/400 keep the cursor.

import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const HOME = process.env.SLP_HOME || path.join(os.homedir(), ".slp");
const CLOUD_DIR = path.join(HOME, "cloud");
const CURSOR_FILE = path.join(CLOUD_DIR, "sync-cursor.json");
const STATUS_FILE = path.join(CLOUD_DIR, "sync-status.json");
const DEAD_FILE = path.join(CLOUD_DIR, "dead-letter.jsonl");
const OUTBOX_DIR = path.join(CLOUD_DIR, "outbox");
const MAX_EVENTS = 200;
const MAX_BATCH_BYTES = 1024 * 1024 - 4096;
const MAX_LINE_BYTES = 16 * 1024;
const EVENT_KINDS = new Set(["created", "registered", "status"]);
const REPORT_KINDS = new Set(["RESULT", "CHALLENGE", "DECISION_REQUEST", "BLOCKED"]);
const EVENT_FIELDS = ["ts", "hubId", "host", "project", "by", "event", "agentId", "parentId", "name", "role", "provider",
  "model", "thinking", "task", "report", "cwd", "status", "workspaceId", "issueKey", "activity", "reportKind"];
const LONG_FIELDS = new Set(["task", "report", "cwd", "status"]);
const HUB_FIELDS = ["hubId", "name", "host", "os", "path", "toolkitRemote", "toolkitCommit", "installedByAgent",
  "installedByProvider", "updatedByAgent", "installedAt", "updatedAt", "projects", "paseoServerId", "paseoAppBaseUrl"];
const ISO = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?(Z|[+-]\d{2}:\d{2})$/;
const MODULE_FILE = fileURLToPath(import.meta.url);
const TOOLKIT_ROOT = path.resolve(path.dirname(MODULE_FILE), "..", "..");
const ACTIVE_SESSION_STATES = new Set(["running", "idle"]);
const SAFE_PROJECT_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
const ISSUE_KEY_PATTERN = /^[A-Z0-9]+-[0-9]+$/;
const SLP_RUN_TIMEOUT_MS = 120_000;

const readJson = (file, fallback) => {
  try { return JSON.parse(fs.readFileSync(file, "utf8").replace(/^\uFEFF/, "")); } catch { return fallback; }
};
const writeJson = (file, value) => {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(`${file}.tmp`, JSON.stringify(value, null, 2) + "\n");
  fs.renameSync(`${file}.tmp`, file);
};
// The API accepts at most millisecond precision; PowerShell writes 7 fractional digits.
const toMs = (v) => (typeof v === "string" ? v.replace(/(\.\d{3})\d+/, "$1") : v);

function parseArgs(argv) {
  const opts = { cmd: argv[0] || "help", json: false, team: "", slpSh: "" };
  for (let i = 1; i < argv.length; i++) {
    if (argv[i] === "--json") opts.json = true;
    else if (argv[i] === "--once") continue;
    else if (argv[i] === "--team") opts.team = argv[++i] || "";
    else if (argv[i] === "--slp-sh") opts.slpSh = argv[++i] || "";
    else throw new Error(`Unknown argument: ${argv[i]}`);
  }
  return opts;
}

export function loadConfig(team = "", home = HOME, env = process.env) {
  const c = readJson(path.join(home, "cloud.json"), {});
  const keyEnv = c.registryKeyEnv || "ITSAPLAN_API_KEY";
  return {
    url: String(env.ITSAPLAN_URL || c.url || "").replace(/\/+$/, ""),
    teamId: String(team || env.SLP_CLOUD_TEAM_ID || c.teamId || ""),
    keyEnv,
    key: env[keyEnv] || "",
    sendPaths: c.sendPaths !== false,
    projectMap: c.projectMap && typeof c.projectMap === "object" && !Array.isArray(c.projectMap) ? c.projectMap : {},
  };
}

export function hubBody(hub, sendPaths) {
  const body = {};
  for (const k of HUB_FIELDS) {
    let v = hub[k];
    if (v === undefined || v === "") continue;
    if (k === "path" && !sendPaths) continue;
    if (k === "installedAt" || k === "updatedAt") v = toMs(v);
    body[k] = k === "projects" ? (Array.isArray(v) ? v.map(String) : []) : (Array.isArray(v) ? v.join(",") : String(v));
  }
  return body;
}

// Returns { event } or { reason } for one sessions.jsonl line.
export function prepareEvent(line, hubId, sendPaths, multiProjectSupervisors = new Set()) {
  if (Buffer.byteLength(line, "utf8") > MAX_LINE_BYTES) return { reason: "line exceeds 16 KiB" };
  let raw;
  try { raw = JSON.parse(line); } catch { return { reason: "invalid JSON" }; }
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return { reason: "not an object" };
  const ev = {};
  for (const k of EVENT_FIELDS) {
    const v = raw[k];
    if (v === undefined || v === null || v === "") continue;
    if (typeof v !== "string") return { reason: `field ${k} is not a string` };
    if ((k === "cwd") && !sendPaths) continue;
    if (v.length > (LONG_FIELDS.has(k) ? 4000 : 2000)) return { reason: `field ${k} too long` };
    if (k === "activity" && /[\r\n]/.test(v)) return { reason: "field activity is not one line" };
    if (k === "reportKind" && !REPORT_KINDS.has(v)) return { reason: `invalid reportKind ${v}` };
    ev[k] = k === "ts" ? toMs(v) : v;
  }
  if (!ev.ts || !ev.event || !ev.agentId) return { reason: "missing ts, event or agentId" };
  if (!ISO.test(ev.ts)) return { reason: "invalid ts" };
  if (!EVENT_KINDS.has(ev.event)) return { reason: `unknown event ${ev.event}` };
  if (ev.hubId && ev.hubId !== hubId) return { reason: "hubId differs from hub.json" };
  // One registry row cannot represent every project ledger of a hub-wide supervisor; an empty project avoids picking the last one.
  if (multiProjectSupervisors.has(ev.agentId)) ev.project = "";
  return { event: ev };
}

// Complete lines of `file` after byte `offset`: [{ text, end }] where end is the byte offset after the line.
export function readNewLines(file, offset) {
  const buf = fs.readFileSync(file);
  if (offset > buf.length) offset = 0;
  const lines = [];
  let start = offset;
  for (let i = offset; i < buf.length; i++) {
    if (buf[i] !== 0x0a) continue;
    const text = buf.subarray(start, i).toString("utf8").replace(/^\uFEFF/, "").replace(/\r$/, "");
    lines.push({ text, end: i + 1 });
    start = i + 1;
  }
  return lines;
}

function multiProjectSupervisors(files) {
  const projectsByAgent = new Map();
  for (const rel of files) {
    let text;
    try { text = fs.readFileSync(path.join(HOME, rel), "utf8").replace(/^\uFEFF/, ""); } catch { continue; }
    for (const line of text.split("\n")) {
      if (!line.trim()) continue;
      let raw;
      try { raw = JSON.parse(line); } catch { continue; }
      if (raw?.role !== "supervisor" || typeof raw.agentId !== "string" || typeof raw.project !== "string" || !raw.project) continue;
      const projects = projectsByAgent.get(raw.agentId) || new Set();
      projects.add(raw.project);
      projectsByAgent.set(raw.agentId, projects);
    }
  }
  return new Set([...projectsByAgent].filter(([, projects]) => projects.size > 1).map(([agentId]) => agentId));
}

function redactText(value, secret = "") {
  let text = String(value ?? "");
  if (secret) {
    for (const needle of new Set([secret, JSON.stringify(secret).slice(1, -1)])) {
      if (needle) text = text.split(needle).join("[redacted]");
    }
  }
  return text;
}

function oneLine(value, secret = "") {
  return redactText(value, secret).replace(/[\r\n]/g, " ").trim().slice(0, 2000);
}

function outboxTsIso(value) {
  let ms = null;
  if (typeof value === "number" && Number.isFinite(value)) ms = value >= 1e12 ? value : value * 1000;
  else if (typeof value === "string" && value.trim()) {
    const text = value.trim();
    if (/^\d+(\.\d+)?$/.test(text)) {
      const n = Number(text);
      ms = n >= 1e12 ? n : n * 1000;
    } else ms = Date.parse(text);
  }
  if (!Number.isFinite(ms)) return null;
  const date = new Date(ms);
  return Number.isNaN(date.getTime()) ? null : date.toISOString();
}

function outboxActivity(raw, secret = "") {
  const error = oneLine(raw?.error, secret);
  const outcome = oneLine(raw?.outcome, secret).toLowerCase();
  let activity;
  if (outcome === "completed") activity = "turn completed";
  else if (outcome === "failed") activity = error ? `turn failed: ${error}` : "turn failed";
  else if (outcome === "canceled") activity = error ? `turn canceled: ${error}` : "turn canceled";
  else if (outcome === "archived") activity = "agent archived";
  else if (outcome === "closed") activity = "agent closed";
  else activity = outcome ? `turn ${outcome}` : "turn ended";
  return activity.slice(0, 2000);
}

const nonEmpty = (v) => (typeof v === "string" && v.trim() ? v : "");

function buildOutboxEvent(raw, hub, sendPaths, secret = "") {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return { reason: "not an object" };
  const agentId = nonEmpty(raw.agent_id) || nonEmpty(raw.agentId);
  const ts = outboxTsIso(raw.ts);
  if (!agentId) return { reason: "missing agent_id" };
  if (!ts) return { reason: "missing or invalid ts" };
  const ev = { ts, event: "status", agentId, activity: outboxActivity(raw, secret) };
  if (nonEmpty(hub.hubId)) ev.hubId = hub.hubId;
  if (nonEmpty(hub.host)) ev.host = hub.host;
  if (nonEmpty(raw.project)) ev.project = raw.project;
  if (nonEmpty(raw.role)) ev.role = raw.role;
  if (nonEmpty(raw.name)) ev.name = raw.name;
  if (nonEmpty(raw.task_id)) ev.task = raw.task_id;
  if (nonEmpty(raw.report_path)) ev.report = raw.report_path;
  if (nonEmpty(raw.status)) ev.status = oneLine(raw.status, secret).slice(0, 4000);
  if (sendPaths && nonEmpty(raw.cwd)) ev.cwd = raw.cwd;
  return { event: ev };
}

function deadLetter(entry, secret = "") {
  fs.mkdirSync(CLOUD_DIR, { recursive: true });
  fs.appendFileSync(DEAD_FILE, redactText(JSON.stringify({ at: new Date().toISOString(), ...entry }), secret) + "\n");
}

async function call(cfg, method, route, body) {
  let resp;
  try {
    resp = await fetch(`${cfg.url}${route}`, {
      method,
      headers: { "content-type": "application/json", "x-api-key": cfg.key },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(30_000),
    });
  } catch (err) {
    return { ok: false, status: 0, error: err instanceof Error ? err.message : String(err) };
  }
  const text = await resp.text();
  let data = null;
  try { data = JSON.parse(text); } catch { /* keep text */ }
  return resp.ok ? { ok: true, status: resp.status, data } : { ok: false, status: resp.status, error: redactText(text, cfg.key).slice(0, 300) };
}

function validEventsAck(data) {
  return data && typeof data === "object" && !Array.isArray(data) && typeof data.accepted === "number";
}

async function syncOutbox(cfg, base, hub, hubSupervisors, summary) {
  let names;
  try {
    names = fs.readdirSync(OUTBOX_DIR).filter((n) => n.endsWith(".json")).sort();
  } catch (err) {
    if (err?.code !== "ENOENT") summary.error = `read outbox: ${err.message}`;
    return !summary.error;
  }
  let batch = [];
  let bytes = 0;
  const remove = (item) => {
    try { fs.unlinkSync(item.path); } catch (err) { if (err?.code !== "ENOENT") summary.error = `delete outbox ${item.file}: ${err.message}`; }
  };
  const flush = async () => {
    if (batch.length === 0) return true;
    const res = await call(cfg, "POST", `${base}/events`, { events: batch.map((b) => b.event) });
    // HTTP 200 with a valid JSON count is the only delivery acknowledgment; rejected events are still acknowledged.
    if (res.status !== 200 || !validEventsAck(res.data)) { summary.error = `POST events (cloud/outbox): HTTP ${res.status} ${res.error || "invalid acknowledgment"}`; return false; }
    const d = res.data;
    summary.accepted += Number(d.accepted || 0);
    summary.duplicates += Number(d.duplicates || 0);
    for (const r of Array.isArray(d.rejected) ? d.rejected : []) {
      summary.rejected += 1;
      deadLetter({ file: batch[r.index]?.file || "cloud/outbox", reason: r.reason || "rejected by API", line: batch[r.index]?.text ?? null }, cfg.key);
    }
    for (const item of batch) remove(item);
    batch = []; bytes = 0;
    return !summary.error;
  };
  const rejectLocal = (name, text, reason) => {
    summary.rejected += 1;
    deadLetter({ file: path.join("cloud", "outbox", name), reason: `local: ${reason}`, line: text }, cfg.key);
    remove({ file: path.join("cloud", "outbox", name), path: path.join(OUTBOX_DIR, name) });
  };
  for (const name of names) {
    const filePath = path.join(OUTBOX_DIR, name);
    const rel = path.join("cloud", "outbox", name);
    let text = "";
    let raw = null;
    let reason = "";
    try { text = fs.readFileSync(filePath, "utf8").replace(/^\uFEFF/, ""); } catch (err) {
      summary.error = `read outbox ${rel}: ${err.message}`;
      return false;
    }
    try { raw = JSON.parse(text); } catch { reason = "invalid JSON"; }
    let prepared = null;
    if (!reason) {
      const built = buildOutboxEvent(raw, hub, cfg.sendPaths, cfg.key);
      if (built.reason) reason = built.reason;
      else {
        prepared = prepareEvent(JSON.stringify(built.event), hub.hubId, cfg.sendPaths, hubSupervisors);
        if (prepared.reason) reason = prepared.reason;
      }
    }
    if (reason) { rejectLocal(name, text, reason); if (summary.error) return false; continue; }
    const size = Buffer.byteLength(JSON.stringify(prepared.event), "utf8") + 1;
    if (batch.length >= MAX_EVENTS || bytes + size > MAX_BATCH_BYTES) {
      if (!(await flush())) return false;
    }
    batch.push({ event: prepared.event, text, path: filePath, file: rel });
    bytes += size;
  }
  return flush();
}

export async function sync(cfg) {
  const hub = readJson(path.join(HOME, "hub.json"), null);
  if (!hub || !hub.hubId) throw new Error(`No hub.json in ${HOME}. Run: slp hub register`);
  if (!cfg.url || !cfg.teamId || !cfg.key) throw new Error(`Missing ${!cfg.url ? "ITSAPLAN_URL/url" : !cfg.teamId ? "teamId (--team or cloud.json)" : cfg.keyEnv}`);
  const base = `/teams/${encodeURIComponent(cfg.teamId)}/slp/hubs/${encodeURIComponent(hub.hubId)}`;
  const summary = { hubId: hub.hubId, accepted: 0, duplicates: 0, rejected: 0, error: null };
  const status = readJson(STATUS_FILE, {});
  status.lastRunAt = new Date().toISOString();

  const put = await call(cfg, "PUT", base, hubBody(hub, cfg.sendPaths));
  if (!put.ok) summary.error = `PUT hub: HTTP ${put.status} ${put.error}`;

  const cursor = readJson(CURSOR_FILE, {});
  const projectsDir = path.join(HOME, "projects");
  const files = summary.error || !fs.existsSync(projectsDir) ? [] : fs.readdirSync(projectsDir)
    .map((p) => path.join("projects", p, "sessions.jsonl"))
    .filter((rel) => fs.existsSync(path.join(HOME, rel)));
  const hubSupervisors = multiProjectSupervisors(files);

  for (const rel of files) {
    const lines = readNewLines(path.join(HOME, rel), Number(cursor[rel] || 0));
    let batch = [];
    let bytes = 0;
    const flush = async () => {
      if (batch.length === 0) return true;
      const res = await call(cfg, "POST", `${base}/events`, { events: batch.map((b) => b.event) });
      if (res.status !== 200 || !validEventsAck(res.data)) { summary.error = `POST events (${rel}): HTTP ${res.status} ${res.error || "invalid acknowledgment"}`; return false; }
      const d = res.data;
      summary.accepted += Number(d.accepted || 0);
      summary.duplicates += Number(d.duplicates || 0);
      for (const r of Array.isArray(d.rejected) ? d.rejected : []) {
        summary.rejected += 1;
        deadLetter({ file: rel, reason: r.reason || "rejected by API", line: batch[r.index]?.text ?? null }, cfg.key);
      }
      cursor[rel] = batch[batch.length - 1].end;
      writeJson(CURSOR_FILE, cursor);
      batch = []; bytes = 0;
      return true;
    };
    let ok = true;
    for (const line of lines) {
      if (!line.text.trim()) continue;
      const prepared = prepareEvent(line.text, hub.hubId, cfg.sendPaths, hubSupervisors);
      if (prepared.reason) {
        summary.rejected += 1;
        deadLetter({ file: rel, reason: `local: ${prepared.reason}`, line: line.text }, cfg.key);
        if (batch.length === 0) { cursor[rel] = line.end; writeJson(CURSOR_FILE, cursor); }
        else batch[batch.length - 1].end = line.end;
        continue;
      }
      const size = Buffer.byteLength(JSON.stringify(prepared.event), "utf8") + 1;
      if (batch.length >= MAX_EVENTS || bytes + size > MAX_BATCH_BYTES) { ok = await flush(); if (!ok) break; }
      batch.push({ event: prepared.event, text: line.text, end: line.end });
      bytes += size;
    }
    if (ok) ok = await flush();
    if (!ok) break;
  }

  if (!summary.error) await syncOutbox(cfg, base, hub, hubSupervisors, summary);

  if (!summary.error) status.lastSuccessAt = status.lastRunAt;
  status.lastError = summary.error;
  status.hubId = hub.hubId;
  status.last = { accepted: summary.accepted, duplicates: summary.duplicates, rejected: summary.rejected };
  writeJson(STATUS_FILE, status);
  return summary;
}

function secretValues(env, key) {
  const values = new Set();
  const add = (value, short = false) => {
    if (typeof value === "string" && value && (short || value.length >= 8)) values.add(value);
  };
  add(key, true);
  for (const [name, value] of Object.entries(env || {})) {
    if (/(?:key|token|secret|password)/i.test(name)) add(value);
  }
  return [...values].sort((a, b) => b.length - a.length);
}

function redactSecrets(value, secrets) {
  let text = String(value ?? "");
  for (const secret of secrets) {
    text = redactText(text, secret);
    const encoded = encodeURIComponent(secret);
    if (encoded !== secret) text = text.split(encoded).join("[redacted]");
  }
  return text;
}

function oneLineSecrets(value, secrets, max = 2000) {
  return redactSecrets(value, secrets).replace(/[\r\n]/g, " ").trim().slice(0, max);
}

function normalizeIssueKey(value) {
  const key = String(value || "").trim().toUpperCase();
  return ISSUE_KEY_PATTERN.test(key) ? key : "";
}

function issueProjectKey(value) {
  const match = String(value || "").trim().toUpperCase().match(/^([A-Z0-9]+)-[0-9]+$/);
  return match ? match[1] : "";
}

function registryProjects(home) {
  const raw = readJson(path.join(home, "projects.json"), {});
  let source = {};
  if (raw && typeof raw === "object" && !Array.isArray(raw)) {
    source = raw.projects && typeof raw.projects === "object" && !Array.isArray(raw.projects) ? raw.projects : raw;
  }
  const projects = new Map();
  for (const [name, value] of Object.entries(source)) {
    let registeredPath = "";
    if (typeof value === "string") registeredPath = value;
    else if (value && typeof value === "object" && typeof value.path === "string") registeredPath = value.path;
    if (registeredPath) projects.set(name, registeredPath);
  }
  return projects;
}

function validateRegistryProject(name, home) {
  if (!SAFE_PROJECT_NAME.test(name)) return { ok: false, unsafe: true };
  return registryProjects(home).has(name) ? { ok: true } : { ok: false, unsafe: false };
}

function projectMapProject(projectMap, projectKey) {
  const wantedKey = projectKey.toLowerCase();
  for (const [key, value] of Object.entries(projectMap || {})) {
    if (key.toLowerCase() === wantedKey && typeof value === "string" && value.trim()) return value.trim();
  }
  return "";
}

function resolveSuperviseProject(issue, projectPayload, projectMap, projectKey) {
  const mapped = projectMapProject(projectMap, projectKey);
  if (mapped) return { name: mapped, source: "projectMap" };
  const labelIds = new Set((Array.isArray(issue.labelIds) ? issue.labelIds : []).map(String));
  for (const label of Array.isArray(projectPayload?.labels) ? projectPayload.labels : []) {
    const name = typeof label?.name === "string" ? label.name : "";
    if (!labelIds.has(String(label?.id)) || !/^project:/i.test(name)) continue;
    const project = name.slice(name.indexOf(":") + 1).trim();
    if (project) return { name: project, source: "label" };
  }
  const title = String(issue.title || "").trim().match(/^\[([^\]]+)\]/);
  if (title && title[1].trim()) return { name: title[1].trim(), source: "title" };
  return { name: "", source: "none" };
}

function recentComments(feed, limit = 3) {
  const items = Array.isArray(feed?.items) ? feed.items : [];
  return items
    .filter((item) => item?.kind === "comment" && typeof item.body === "string" && item.body.trim())
    .slice(0, limit)
    .map((item) => ({ actor: nonEmpty(item.actorName) || "unknown", body: item.body, createdAt: nonEmpty(item.createdAt) }));
}

function assignmentMarkdown({ issue, issueKey, input, comments, secrets }) {
  const clean = (value) => redactSecrets(value, secrets).trim();
  const lines = [
    `# ${issueKey}: ${clean(issue.title || "(no title)")}`,
    "",
    "## Issue",
    `- Key: ${issueKey}`,
    `- Issue ID: ${issue.id ?? ""}`,
    "",
    "## Description",
    clean(issue.description || "") || "(empty)",
    "",
    "## Task from the Itsaplan runner",
    clean(input) || "(empty)",
    "",
    "## Recent comments",
  ];
  if (comments.length === 0) lines.push("(none)");
  for (const comment of comments) {
    lines.push(`- ${clean(comment.actor)}${comment.createdAt ? `, ${comment.createdAt}` : ""}: ${clean(comment.body)}`);
  }
  lines.push(
    "",
    "## Reporting rules",
    "- Follow the SLP peer prompt and the project protocol.",
    "- Write the required report file before ending the turn.",
    "- Do not commit or push unless the assignment explicitly allows it.",
    "",
  );
  return lines.join("\n");
}

function writeAssignment(home, project, issueKey, markdown) {
  const inbox = path.join(home, "projects", project, "inbox");
  fs.mkdirSync(inbox, { recursive: true });
  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  for (let suffix = 0; suffix < 100; suffix++) {
    const file = path.join(inbox, `supervise-${issueKey}-${stamp}${suffix ? `-${suffix}` : ""}.md`);
    try {
      fs.writeFileSync(file, markdown, { encoding: "utf8", flag: "wx" });
      return file;
    } catch (err) {
      if (err?.code !== "EEXIST") throw err;
    }
  }
  throw new Error("cannot allocate an assignment file name");
}

function resolveSlpScript(home, override = "", env = process.env) {
  const explicit = [override, env.SLP_CLOUD_SLP_SCRIPT, env.SLP_CLOUD_SLP_SH, env.SLP_SH]
    .find((value) => typeof value === "string" && value.trim());
  if (explicit) return explicit;
  const scriptName = process.platform === "win32" ? "slp.ps1" : "slp.sh";
  const candidates = [path.join(TOOLKIT_ROOT, scriptName), path.join(home, scriptName)];
  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) return candidate;
  }
  return candidates[0];
}

function slpSpawnSpec(script, args) {
  if (!/\.ps1$/i.test(script)) return { command: script, args };
  const mapped = [];
  for (const arg of args) {
    if (arg === "--issue-key") mapped.push("-IssueKey");
    else if (arg === "--json") mapped.push("-Json");
    else mapped.push(arg);
  }
  return { command: "powershell.exe", args: ["-NoProfile", "-ExecutionPolicy", "Bypass", "-File", script, ...mapped] };
}

function slpChildEnv(env, home, keyEnv = "") {
  const childEnv = { ...env, SLP_HOME: home };
  if (keyEnv) delete childEnv[keyEnv];
  for (const name of Object.keys(childEnv)) {
    if (/(?:key|token|secret|password)/i.test(name)) delete childEnv[name];
  }
  return childEnv;
}

function runSlpScript(script, args, home, env, keyEnv = "") {
  return new Promise((resolve) => {
    const spec = slpSpawnSpec(script, args);
    let child;
    try {
      child = spawn(spec.command, spec.args, { env: slpChildEnv(env, home, keyEnv), stdio: ["ignore", "pipe", "pipe"] });
    } catch (err) {
      resolve({ code: 1, stdout: "", stderr: "", error: err instanceof Error ? err.message : String(err) });
      return;
    }
    let stdout = "";
    let stderr = "";
    let timedOut = false;
    let finished = false;
    let timer = null;
    const finish = (result) => {
      if (finished) return;
      finished = true;
      if (timer) clearTimeout(timer);
      resolve(result);
    };
    timer = setTimeout(() => {
      timedOut = true;
      child.kill("SIGTERM");
    }, SLP_RUN_TIMEOUT_MS);
    child.stdout.on("data", (chunk) => { stdout += chunk.toString("utf8"); });
    child.stderr.on("data", (chunk) => { stderr += chunk.toString("utf8"); });
    child.on("error", (err) => finish({ code: 1, stdout, stderr, error: err.message }));
    child.on("close", (code, signal) => {
      let error = "";
      if (timedOut) error = `timed out after ${SLP_RUN_TIMEOUT_MS}ms`;
      else if (signal) error = `terminated by ${signal}`;
      finish({ code: timedOut ? 124 : (code ?? 1), stdout, stderr, error });
    });
  });
}

function lastJsonObject(text) {
  for (const line of String(text || "").trim().split("\n").reverse()) {
    const trimmed = line.trim();
    if (!trimmed.startsWith("{") || !trimmed.endsWith("}")) continue;
    try { return JSON.parse(trimmed); } catch { /* keep looking */ }
  }
  return {};
}

async function postSuperviseComment(cfg, issueId, text, secrets) {
  const body = redactSecrets(text, secrets).slice(0, 4000);
  return call(cfg, "POST", `/issues/${encodeURIComponent(issueId)}/comments`, { body });
}

function validJsonObject(data) {
  return data && typeof data === "object" && !Array.isArray(data);
}

async function findActiveSession(cfg, teamId, issueId, secrets) {
  for (const state of ACTIVE_SESSION_STATES) {
    const query = `issueId=${encodeURIComponent(issueId)}&state=${encodeURIComponent(state)}&page=1&pageSize=100`;
    const res = await call(cfg, "GET", `/teams/${encodeURIComponent(teamId)}/slp/sessions?${query}`);
    if (!res.ok) return { error: `GET slp sessions (${state}): HTTP ${res.status} ${oneLineSecrets(res.error, secrets, 500)}` };
    if (!validJsonObject(res.data) || !Array.isArray(res.data.items)) return { error: `GET slp sessions (${state}): invalid JSON object` };
    const active = res.data.items.find((item) => ACTIVE_SESSION_STATES.has(String(item?.state || "")));
    if (active) return { active };
  }
  return {};
}

function superviseFailure(state, error, exitCode = 1, extra = {}) {
  return { state, exitCode, error, ...extra };
}

export async function supervise(input = "", options = {}) {
  const env = options.env || process.env;
  const home = options.home || HOME;
  const cfg = loadConfig(options.team || "", home, env);
  const secrets = secretValues(env, cfg.key);
  const issueId = String(env.ITSAPLAN_ISSUE_ID || "").trim();
  const missing = [];
  if (!issueId) missing.push("ITSAPLAN_ISSUE_ID");
  if (!cfg.url) missing.push("ITSAPLAN_URL/cloud.json.url");
  if (!cfg.key) missing.push(cfg.keyEnv);
  if (missing.length) return superviseFailure("input-error", `missing ${missing.join(", ")}`, 2);

  const issueRes = await call(cfg, "GET", `/issues/${encodeURIComponent(issueId)}`);
  if (!issueRes.ok) return superviseFailure("api-error", `GET issue: HTTP ${issueRes.status} ${oneLineSecrets(issueRes.error, secrets, 500)}`);
  const issue = issueRes.data;
  if (!issue || typeof issue !== "object" || Array.isArray(issue)) return superviseFailure("api-error", "GET issue: invalid JSON object");
  const identifier = nonEmpty(issue.identifier) || nonEmpty(env.ITSAPLAN_ISSUE);
  const issueKey = normalizeIssueKey(identifier);
  const projectKey = issueProjectKey(identifier);
  if (!issueKey || !projectKey) return superviseFailure("input-error", `invalid issue identifier ${oneLineSecrets(identifier, secrets, 100)}`, 2);

  const mappedProject = projectMapProject(cfg.projectMap, projectKey);
  const hasLabels = Array.isArray(issue.labelIds) && issue.labelIds.length > 0;
  let projectPayload = {};
  if ((!mappedProject && hasLabels) || !cfg.teamId) {
    const projectRes = await call(cfg, "GET", `/projects/${encodeURIComponent(projectKey)}`);
    if (!projectRes.ok) return superviseFailure("api-error", `GET project: HTTP ${projectRes.status} ${oneLineSecrets(projectRes.error, secrets, 500)}`);
    if (!validJsonObject(projectRes.data)) return superviseFailure("api-error", "GET project: invalid JSON object");
    projectPayload = projectRes.data;
  }
  const feedRes = await call(cfg, "GET", `/issues/${encodeURIComponent(issueId)}/feed?limit=5&filter=comments`);
  const comments = feedRes.ok ? recentComments(feedRes.data) : [];

  const resolved = mappedProject
    ? { name: mappedProject, source: "projectMap" }
    : resolveSuperviseProject(issue, projectPayload, {}, projectKey);
  const hub = readJson(path.join(home, "hub.json"), {});
  const hubHost = nonEmpty(hub.host) || os.hostname();
  if (!resolved.name) {
    const reason = `không khớp projectMap cho ${projectKey}, label project:<name>, hoặc tiền tố [name] trong tiêu đề`;
    const posted = await postSuperviseComment(cfg, issueId, `Không mở phiên SLP cho ${issueKey}: ${reason}.`, secrets);
    if (!posted.ok) return superviseFailure("comment-error", `POST comment: HTTP ${posted.status} ${oneLineSecrets(posted.error, secrets, 500)}`);
    return { state: "unmatched-project", exitCode: 0, issueKey, project: "", source: "none", reason, commentPosted: true };
  }

  const valid = validateRegistryProject(resolved.name, home);
  if (!valid.ok) {
    const shownName = oneLineSecrets(resolved.name, secrets, 200);
    const reason = valid.unsafe
      ? `tên project phân giải được không an toàn hoặc không tồn tại trong projects.json của hub ${hubHost}`
      : `project ${shownName} chưa đăng ký trong projects.json của hub ${hubHost}`;
    const posted = await postSuperviseComment(cfg, issueId, `Không mở phiên SLP cho ${issueKey}: ${reason}.`, secrets);
    if (!posted.ok) return superviseFailure("comment-error", `POST comment: HTTP ${posted.status} ${oneLineSecrets(posted.error, secrets, 500)}`);
    return { state: "unregistered-project", exitCode: 0, issueKey, project: valid.unsafe ? "" : shownName, source: resolved.source, reason, commentPosted: true };
  }

  const teamId = cfg.teamId || String(projectPayload.project?.teamId || "");
  if (!teamId) return superviseFailure("input-error", "missing teamId (cloud.json, SLP_CLOUD_TEAM_ID or project.teamId)", 2);
  const activeResult = await findActiveSession(cfg, teamId, issueId, secrets);
  if (activeResult.error) return superviseFailure("api-error", activeResult.error);
  const active = activeResult.active;
  if (active) {
    const agentId = nonEmpty(active.agentId) || nonEmpty(active.agent_id);
    return { state: "existing-session", exitCode: 0, issueKey, project: resolved.name, source: resolved.source, agentId, file: "" };
  }

  const markdown = assignmentMarkdown({ issue, issueKey, input, comments, secrets });
  let file = "";
  try {
    file = writeAssignment(home, resolved.name, issueKey, markdown);
  } catch (err) {
    return superviseFailure("assignment-error", oneLineSecrets(err instanceof Error ? err.message : String(err), secrets, 500));
  }

  const script = resolveSlpScript(home, options.slpSh || "", env);
  const args = ["run", resolved.name, file, "--issue-key", issueKey, "--json"];
  const run = await runSlpScript(script, args, home, env, cfg.keyEnv);
  if (run.code !== 0) {
    const detail = oneLineSecrets(nonEmpty(run.stderr) || nonEmpty(run.stdout) || nonEmpty(run.error) || "unknown error", secrets, 1000) || "unknown error";
    const posted = await postSuperviseComment(cfg, issueId, `Không mở được phiên SLP cho ${issueKey}: slp.sh run kết thúc mã ${run.code}. Lỗi: ${detail}`, secrets);
    return superviseFailure("dispatch-failed", detail, run.code || 1, {
      issueKey,
      project: resolved.name,
      source: resolved.source,
      file,
      commentPosted: posted.ok,
    });
  }
  const parsed = lastJsonObject(run.stdout);
  return {
    state: "dispatched",
    exitCode: 0,
    issueKey,
    project: resolved.name,
    source: resolved.source,
    agentId: nonEmpty(parsed.agentId),
    file,
    slp: parsed,
  };
}

function printableSupervise(result) {
  const out = {
    state: result.state,
    issueKey: result.issueKey,
    project: result.project,
    agentId: result.agentId,
    file: result.file,
  };
  if (result.reason) out.reason = result.reason;
  if (result.error) out.error = result.error;
  if (result.commentPosted !== undefined) out.commentPosted = result.commentPosted;
  return out;
}

function printSupervise(result, json) {
  if (result.exitCode !== 0) console.error(`slp-cloud supervise: ${result.error}`);
  if (json) {
    console.log(JSON.stringify(printableSupervise(result)));
    return;
  }
  if (result.exitCode !== 0) return;
  if (result.state === "existing-session") {
    console.log(`slp-cloud supervise: existing session for ${result.issueKey}, agentId=${result.agentId}; no duplicate spawned`);
  } else if (result.state === "unmatched-project" || result.state === "unregistered-project") {
    console.log(`slp-cloud supervise: no session for ${result.issueKey}: ${result.reason}`);
  } else {
    console.log(`slp-cloud supervise: dispatched ${result.issueKey} to ${result.project}; agentId=${result.agentId}; file=${result.file}`);
  }
}

function readStdin() {
  return new Promise((resolve, reject) => {
    if (process.stdin.isTTY) return resolve("");
    let input = "";
    process.stdin.setEncoding("utf8");
    process.stdin.on("data", (chunk) => { input += chunk; });
    process.stdin.on("end", () => resolve(input));
    process.stdin.on("error", reject);
  });
}

function printStatus() {
  const status = readJson(STATUS_FILE, null);
  const cursor = readJson(CURSOR_FILE, {});
  let dead = 0;
  try { dead = fs.readFileSync(DEAD_FILE, "utf8").split("\n").filter(Boolean).length; } catch { /* none */ }
  console.log(JSON.stringify({ home: HOME, status, cursor, deadLetters: dead }, null, 2));
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.cmd === "status") return printStatus();
  if (opts.cmd === "supervise") {
    const input = await readStdin();
    const result = await supervise(input, { team: opts.team, slpSh: opts.slpSh });
    printSupervise(result, opts.json);
    process.exitCode = result.exitCode;
    return;
  }
  if (opts.cmd !== "sync") {
    console.log("Usage: node slp-cloud.mjs sync --once [--team <id>] [--json] | status | supervise [--team <id>] [--slp-sh <path>] [--json]");
    process.exitCode = opts.cmd === "help" ? 0 : 2;
    return;
  }
  const s = await sync(loadConfig(opts.team));
  if (opts.json) console.log(JSON.stringify({ hubId: s.hubId, accepted: s.accepted, duplicates: s.duplicates, rejected: s.rejected }));
  else console.log(`slp-cloud sync ${s.hubId}: accepted ${s.accepted}, duplicates ${s.duplicates}, rejected ${s.rejected}${s.error ? `, error: ${s.error}` : ""}`);
  if (s.error || s.rejected) process.exitCode = 1;
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) main().catch((err) => { console.error(`slp-cloud: ${err.message}`); process.exitCode = 1; });
