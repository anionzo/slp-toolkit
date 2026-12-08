// node --test bridge/itsaplan/test/: slp.sh hub register and run against a mock Paseo CLI.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import test from "node:test";
import { fileURLToPath } from "node:url";

const toolkit = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");
const slpSh = path.join(toolkit, "slp.sh");

const mockPaseoSource = `#!/usr/bin/env node
const fs = require("fs");
const args = process.argv.slice(2);
const state = process.env.MOCK_PASEO_STATE;
const readState = () => { try { return JSON.parse(fs.readFileSync(state, "utf8")); } catch { return []; } };
const out = (value) => console.log(JSON.stringify(value));
if (args[0] === "status") {
  out(process.env.MOCK_PASEO_STATUS === "missing" ? {} : { serverId: "srv_mock" });
} else if (args[0] === "provider" && args[1] === "ls") {
  out([{ provider: "devin", status: "available", enabled: "Enabled", defaultMode: "bypass" }]);
} else if (args[0] === "workspace" && args[1] === "ls") {
  out(readState());
} else if (args[0] === "workspace" && args[1] === "rename") {
  out({});
} else if (args[0] === "ls") {
  try { out(JSON.parse(fs.readFileSync(process.env.MOCK_PASEO_AGENTS, "utf8"))); } catch { out([]); }
} else if (args[0] === "run") {
  let cwd = "";
  for (let i = 0; i < args.length; i++) if (args[i] === "--cwd") cwd = args[i + 1] || "";
  fs.writeFileSync(state, JSON.stringify([{ workspaceId: "ws_mock", cwd, isolation: "local" }]));
  out({ agentId: "agent_mock", cwd });
} else {
  out({});
}
`;

function fixture() {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "slp-sh-"));
  const slpHome = path.join(tmp, "slp-home");
  const userHome = path.join(tmp, "user-home");
  const repo = path.join(tmp, "repo");
  const mock = path.join(tmp, "paseo-mock");
  fs.mkdirSync(slpHome, { recursive: true });
  fs.mkdirSync(userHome, { recursive: true });
  fs.mkdirSync(repo, { recursive: true });
  fs.writeFileSync(mock, mockPaseoSource, { mode: 0o755 });
  const env = {
    ...process.env,
    SLP_HOME: slpHome,
    HOME: userHome,
    PASEO_BIN: mock,
    MOCK_PASEO_STATE: path.join(tmp, "workspaces.json"),
    MOCK_PASEO_STATUS: "ok",
    PASEO_AGENT_ID: "",
    SLP_NO_CALLER_DEFAULT: "1",
  };
  delete env.ITSAPLAN_API_KEY;
  return { tmp, slpHome, userHome, repo, env };
}

function runSlp(f, args, env = f.env) {
  return spawnSync(slpSh, args, { env, encoding: "utf8" });
}

function addProject(f) {
  const added = runSlp(f, ["add", "demo", f.repo]);
  assert.equal(added.status, 0, added.stderr);
}

function createdEvents(f) {
  const file = path.join(f.slpHome, "projects", "demo", "sessions.jsonl");
  return fs.readFileSync(file, "utf8").trim().split("\n").map((line) => JSON.parse(line)).filter((e) => e.event === "created");
}

test("slp.sh hub register writes, preserves and falls back for paseoServerId", () => {
  const f = fixture();
  let r = runSlp(f, ["hub", "register", "--name", "testhub"]);
  assert.equal(r.status, 0, r.stderr);
  const hubFile = path.join(f.slpHome, "hub.json");
  let hub = JSON.parse(fs.readFileSync(hubFile, "utf8"));
  assert.equal(hub.paseoServerId, "srv_mock");

  const missing = { ...f.env, MOCK_PASEO_STATUS: "missing" };
  r = runSlp(f, ["hub", "register", "--name", "testhub"], missing);
  assert.equal(r.status, 0, r.stderr);
  hub = JSON.parse(fs.readFileSync(hubFile, "utf8"));
  assert.equal(hub.paseoServerId, "srv_mock");

  fs.mkdirSync(path.join(f.userHome, ".paseo"), { recursive: true });
  fs.writeFileSync(path.join(f.userHome, ".paseo", "server-id"), "  \n\t");
  r = runSlp(f, ["hub", "register", "--name", "testhub"], missing);
  assert.equal(r.status, 0, r.stderr);
  hub = JSON.parse(fs.readFileSync(hubFile, "utf8"));
  assert.equal(hub.paseoServerId, "srv_mock");

  delete hub.paseoServerId;
  fs.writeFileSync(hubFile, JSON.stringify(hub, null, 2) + "\n");
  fs.writeFileSync(path.join(f.userHome, ".paseo", "server-id"), "srv_file\n");
  r = runSlp(f, ["hub", "register", "--name", "testhub"], missing);
  assert.equal(r.status, 0, r.stderr);
  hub = JSON.parse(fs.readFileSync(hubFile, "utf8"));
  assert.equal(hub.paseoServerId, "srv_file");

  const empty = fixture();
  r = runSlp(empty, ["hub", "register", "--name", "testhub"], { ...empty.env, MOCK_PASEO_STATUS: "missing" });
  assert.equal(r.status, 0, r.stderr);
  hub = JSON.parse(fs.readFileSync(path.join(empty.slpHome, "hub.json"), "utf8"));
  assert.equal(Object.hasOwn(hub, "paseoServerId"), false);
});

test("slp.sh run accepts --issue-key in help, dry-run text and dry-run JSON", () => {
  const f = fixture();
  addProject(f);

  const help = runSlp(f, ["help"]);
  assert.equal(help.status, 0, help.stderr);
  assert.match(help.stdout, /--issue-key <KEY-N>/);

  const dry = runSlp(f, ["run", "demo", "test", "--issue-key", "ITSAP-2", "--dry-run"]);
  assert.equal(dry.status, 0, dry.stderr);
  assert.match(dry.stdout, /IssueKey=ITSAP-2/);

  const dryJson = runSlp(f, ["run", "demo", "test", "--issue-key", "ITSAP-2", "--dry-run", "--json"]);
  assert.equal(dryJson.status, 0, dryJson.stderr);
  assert.equal(JSON.parse(dryJson.stdout).issueKey, "ITSAP-2");

  const noKey = runSlp(f, ["run", "demo", "test", "--dry-run", "--json"]);
  assert.equal(noKey.status, 0, noKey.stderr);
  assert.equal(JSON.parse(noKey.stdout).issueKey, null);

  const empty = runSlp(f, ["run", "demo", "test", "--issue-key"]);
  assert.notEqual(empty.status, 0);
  assert.match(empty.stderr, /--issue-key/);

  const blank = runSlp(f, ["run", "demo", "test", "--issue-key", "   "]);
  assert.notEqual(blank.status, 0);
  assert.match(blank.stderr, /khoảng trắng/);
});

test("slp.sh run writes workspaceId and issueKey only when present on created events", () => {
  const f = fixture();
  addProject(f);

  const r = runSlp(f, ["run", "demo", "test", "--issue-key", "ITSAP-2", "--json"]);
  assert.equal(r.status, 0, r.stderr);
  const out = JSON.parse(r.stdout);
  assert.equal(out.workspaceId, "ws_mock");
  assert.equal(out.issueKey, "ITSAP-2");

  const events = createdEvents(f);
  assert.equal(events.length, 1);
  assert.equal(events[0].workspaceId, "ws_mock");
  assert.equal(events[0].issueKey, "ITSAP-2");
  assert.equal(Object.hasOwn(events[0], "workspaceId"), true);

  const noKey = runSlp(f, ["run", "demo", "test without key", "--json"]);
  assert.equal(noKey.status, 0, noKey.stderr);
  const all = createdEvents(f);
  assert.equal(all.length, 2);
  assert.equal(all[1].workspaceId, "ws_mock");
  assert.equal(Object.hasOwn(all[1], "issueKey"), false);
  const raw = fs.readFileSync(path.join(f.slpHome, "projects", "demo", "sessions.jsonl"), "utf8");
  assert.equal(raw.includes('"issueKey":""'), false);
  assert.equal(raw.includes('"workspaceId":""'), false);
});

function watchFixture(f, reportText) {
  addProject(f);
  const inbox = path.join(f.slpHome, "projects", "demo", "inbox");
  fs.mkdirSync(inbox, { recursive: true });
  const report = path.join(inbox, "peer-watch-report.md");
  fs.writeFileSync(report, reportText);
  const now = Date.now();
  const created = new Date(now - 3600_000).toISOString();
  const updated = new Date(now - 120_000).toISOString();
  const agentsFile = path.join(f.tmp, "agents.json");
  fs.writeFileSync(agentsFile, JSON.stringify([
    { id: "lead-1", shortId: "lead-1", status: "idle", createdAt: created, updatedAt: updated, labels: {} },
    {
      id: "agent-watch-1", shortId: "agent-w", status: "idle", createdAt: created, updatedAt: new Date(now).toISOString(),
      labels: { "slp-project": "demo", "slp-name": "peer-watch", slp: "peer", "slp-report": report, "paseo.parent-agent-id": "lead-1" },
    },
  ]));
  return { report, env: { ...f.env, MOCK_PASEO_AGENTS: agentsFile } };
}

function reportKindEvents(f) {
  const file = path.join(f.slpHome, "projects", "demo", "sessions.jsonl");
  if (!fs.existsSync(file)) return [];
  return fs.readFileSync(file, "utf8").trim().split("\n").filter(Boolean).map((line) => JSON.parse(line)).filter((e) => e.reportKind);
}

test("slp.sh watch records reportKind once per agent, report mtime and kind without waiting for grace", () => {
  const f = fixture();
  const w = watchFixture(f, "# Báo cáo\n**Loại:** **result**\n\nbody SECRET-BODY must not be copied\n");

  let r = runSlp(f, ["watch", "demo"], w.env);
  assert.equal(r.status, 0, r.stderr);
  let events = reportKindEvents(f);
  assert.equal(events.length, 1);
  assert.equal(events[0].event, "status");
  assert.equal(events[0].agentId, "agent-watch-1");
  assert.equal(events[0].project, "demo");
  assert.equal(events[0].name, "peer-watch");
  assert.equal(events[0].role, "peer");
  assert.equal(events[0].report, w.report);
  assert.equal(events[0].status, "idle");
  assert.equal(events[0].reportKind, "RESULT");
  assert.equal(fs.readFileSync(path.join(f.slpHome, "projects", "demo", "sessions.jsonl"), "utf8").includes("SECRET-BODY"), false);

  r = runSlp(f, ["watch", "demo"], w.env);
  assert.equal(r.status, 0, r.stderr);
  events = reportKindEvents(f);
  assert.equal(events.length, 1);

  fs.writeFileSync(w.report, "# Báo cáo\nKind: BLOCKED\n\nnew body\n");
  const later = new Date(Date.now() + 2000);
  fs.utimesSync(w.report, later, later);
  r = runSlp(f, ["watch", "demo"], w.env);
  assert.equal(r.status, 0, r.stderr);
  events = reportKindEvents(f);
  assert.equal(events.length, 2);
  assert.deepEqual(events.map((e) => e.reportKind), ["RESULT", "BLOCKED"]);
});

test("slp.sh watch --nudge also records reportKind before grace and ignores an unknown kind", () => {
  const f = fixture();
  const w = watchFixture(f, "# Báo cáo\nloại: CHALLENGE\n");
  let r = runSlp(f, ["watch", "demo", "--nudge", "--grace", "10"], w.env);
  assert.equal(r.status, 0, r.stderr);
  assert.equal(reportKindEvents(f).length, 1);
  assert.equal(reportKindEvents(f)[0].reportKind, "CHALLENGE");

  const bad = fixture();
  const wb = watchFixture(bad, "# Báo cáo\nLoại: DONE\n");
  r = runSlp(bad, ["watch", "demo", "--nudge"], wb.env);
  assert.equal(r.status, 0, r.stderr);
  assert.equal(reportKindEvents(bad).length, 0);
});

test("slp.sh watch records a finished report even while Paseo still marks the agent running", () => {
  const f = fixture();
  const w = watchFixture(f, "# Báo cáo\nKind: DECISION_REQUEST\n");
  const agents = JSON.parse(fs.readFileSync(w.env.MOCK_PASEO_AGENTS, "utf8"));
  agents[1].status = "running";
  fs.writeFileSync(w.env.MOCK_PASEO_AGENTS, JSON.stringify(agents));
  const r = runSlp(f, ["watch", "demo"], w.env);
  assert.equal(r.status, 0, r.stderr);
  const events = reportKindEvents(f);
  assert.equal(events.length, 1);
  assert.equal(events[0].status, "running");
  assert.equal(events[0].reportKind, "DECISION_REQUEST");
});

test("slp.sh watch warns for a running agent older than 90 minutes even without a report", () => {
  const f = fixture();
  const w = watchFixture(f, "# Báo cáo\nKind: RESULT\n");
  fs.unlinkSync(w.report);
  const agents = JSON.parse(fs.readFileSync(w.env.MOCK_PASEO_AGENTS, "utf8"));
  agents[1].status = "running";
  agents[1].updatedAt = new Date(Date.now() - 120 * 60_000).toISOString();
  fs.writeFileSync(w.env.MOCK_PASEO_AGENTS, JSON.stringify(agents));

  const r = runSlp(f, ["watch", "demo"], w.env);
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /đang chạy nhưng 1\d\d phút chưa cập nhật/);
  assert.equal(reportKindEvents(f).length, 0);
});

test("slp.sh watch survives null, array and broken watch-state.json without rewriting clean state", () => {
  const f = fixture();
  const w = watchFixture(f, "# Báo cáo\nKind: RESULT\n");
  fs.unlinkSync(w.report);
  const agents = JSON.parse(fs.readFileSync(w.env.MOCK_PASEO_AGENTS, "utf8"));
  agents[1].status = "running";
  agents[1].updatedAt = new Date(Date.now() - 120 * 60_000).toISOString();
  fs.writeFileSync(w.env.MOCK_PASEO_AGENTS, JSON.stringify(agents));
  const stateFile = path.join(f.slpHome, "watch-state.json");

  for (const broken of ["null", "[]", "{broken json"]) {
    fs.writeFileSync(stateFile, broken);
    const r = runSlp(f, ["watch", "demo"], w.env);
    assert.equal(r.status, 0, `${broken}: ${r.stderr}`);
    assert.match(r.stdout, /đang chạy nhưng/);
    assert.equal(fs.readFileSync(stateFile, "utf8"), broken);
  }
});
