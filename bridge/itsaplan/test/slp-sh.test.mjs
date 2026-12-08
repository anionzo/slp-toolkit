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
