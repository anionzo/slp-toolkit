#!/usr/bin/env node
// slp-cloud: pushes the hub identity (hub.json) and the session lineage (projects/*/sessions.jsonl)
// of one SLP hub to the Itsaplan SLP registry (REST /teams/:teamId/slp/...). Node >= 20, no deps.
//
//   SLP_HOME=/path/to/hub ITSAPLAN_URL=https://host ITSAPLAN_API_KEY=... \
//     node bridge/itsaplan/slp-cloud.mjs sync --once [--team 4] [--json]
//   node bridge/itsaplan/slp-cloud.mjs status
//
// <SLP_HOME>/cloud.json (optional, no secrets): { "url", "teamId", "registryKeyEnv": "ITSAPLAN_API_KEY",
// "sendPaths": true }. Files written: <SLP_HOME>/cloud/{sync-cursor.json, sync-status.json, dead-letter.jsonl}.
// Cursor rules (Itsaplan docs/dev/slp-registry.md, "Sync client contract"): advance past a batch only
// after HTTP 200; rejected lines go to the dead-letter file; network/401/403/429/5xx/400 keep the cursor.

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const HOME = process.env.SLP_HOME || path.join(os.homedir(), ".slp");
const CLOUD_DIR = path.join(HOME, "cloud");
const CURSOR_FILE = path.join(CLOUD_DIR, "sync-cursor.json");
const STATUS_FILE = path.join(CLOUD_DIR, "sync-status.json");
const DEAD_FILE = path.join(CLOUD_DIR, "dead-letter.jsonl");
const MAX_EVENTS = 200;
const MAX_BATCH_BYTES = 1024 * 1024 - 4096;
const MAX_LINE_BYTES = 16 * 1024;
const EVENT_KINDS = new Set(["created", "registered", "status"]);
const EVENT_FIELDS = ["ts", "hubId", "host", "project", "by", "event", "agentId", "parentId", "name", "role", "provider",
  "model", "thinking", "task", "report", "cwd", "status", "workspaceId", "issueKey"];
const LONG_FIELDS = new Set(["task", "report", "cwd", "status"]);
const HUB_FIELDS = ["hubId", "name", "host", "os", "path", "toolkitRemote", "toolkitCommit", "installedByAgent",
  "installedByProvider", "updatedByAgent", "installedAt", "updatedAt", "projects", "paseoServerId", "paseoAppBaseUrl"];
const ISO = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?(Z|[+-]\d{2}:\d{2})$/;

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
  const opts = { cmd: argv[0] || "help", json: false, team: "" };
  for (let i = 1; i < argv.length; i++) {
    if (argv[i] === "--json") opts.json = true;
    else if (argv[i] === "--once") continue;
    else if (argv[i] === "--team") opts.team = argv[++i] || "";
    else throw new Error(`Unknown argument: ${argv[i]}`);
  }
  return opts;
}

export function loadConfig(team = "") {
  const c = readJson(path.join(HOME, "cloud.json"), {});
  const keyEnv = c.registryKeyEnv || "ITSAPLAN_API_KEY";
  return {
    url: String(process.env.ITSAPLAN_URL || c.url || "").replace(/\/+$/, ""),
    teamId: String(team || process.env.SLP_CLOUD_TEAM_ID || c.teamId || ""),
    keyEnv,
    key: process.env[keyEnv] || "",
    sendPaths: c.sendPaths !== false,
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
    ev[k] = k === "ts" ? toMs(v) : v;
  }
  if (!ev.ts || !ev.event || !ev.agentId) return { reason: "missing ts, event or agentId" };
  if (!ISO.test(ev.ts)) return { reason: "invalid ts" };
  if (!EVENT_KINDS.has(ev.event)) return { reason: `unknown event ${ev.event}` };
  if (ev.hubId && ev.hubId !== hubId) return { reason: "hubId differs from hub.json" };
  // One registry row cannot represent every project ledger of a hub-wide supervisor; an empty project avoids picking the last one.
  if (ev.role === "supervisor" && multiProjectSupervisors.has(ev.agentId)) ev.project = "";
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

function deadLetter(entry) {
  fs.mkdirSync(CLOUD_DIR, { recursive: true });
  fs.appendFileSync(DEAD_FILE, JSON.stringify({ at: new Date().toISOString(), ...entry }) + "\n");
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
  return resp.ok ? { ok: true, status: resp.status, data } : { ok: false, status: resp.status, error: text.slice(0, 300) };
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
      if (!res.ok) { summary.error = `POST events (${rel}): HTTP ${res.status} ${res.error}`; return false; }
      const d = res.data || {};
      summary.accepted += Number(d.accepted || 0);
      summary.duplicates += Number(d.duplicates || 0);
      for (const r of Array.isArray(d.rejected) ? d.rejected : []) {
        summary.rejected += 1;
        deadLetter({ file: rel, reason: r.reason || "rejected by API", line: batch[r.index]?.text ?? null });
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
        deadLetter({ file: rel, reason: `local: ${prepared.reason}`, line: line.text });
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

  if (!summary.error) status.lastSuccessAt = status.lastRunAt;
  status.lastError = summary.error;
  status.hubId = hub.hubId;
  status.last = { accepted: summary.accepted, duplicates: summary.duplicates, rejected: summary.rejected };
  writeJson(STATUS_FILE, status);
  return summary;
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
  if (opts.cmd !== "sync") {
    console.log("Usage: node slp-cloud.mjs sync --once [--team <id>] [--json] | status");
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
