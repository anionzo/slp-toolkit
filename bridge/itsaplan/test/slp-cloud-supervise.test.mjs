// node --test bridge/itsaplan/test/: slp-cloud supervise against a fake Itsaplan API and a mock slp.sh.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const KEY = "supervise-secret-key";
const CLOUD = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "slp-cloud.mjs");

function makeHome({ projects = {}, projectMap = {}, teamId = 4, keyEnv = "ITSAPLAN_API_KEY" } = {}) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "slp-supervise-"));
  fs.writeFileSync(path.join(home, "projects.json"), JSON.stringify(projects));
  fs.writeFileSync(path.join(home, "cloud.json"), JSON.stringify({
    url: "http://unused.invalid",
    teamId,
    registryKeyEnv: keyEnv,
    projectMap,
  }));
  fs.writeFileSync(path.join(home, "hub.json"), JSON.stringify({ hubId: "hub-test", host: "test-hub" }));
  return home;
}

function writeMockSlp(home) {
  const script = path.join(home, "mock-slp.sh");
  fs.writeFileSync(script, `#!/bin/sh
printf '%s\n' "$@" > "$SLP_HOME/slp-args.txt"
printf '%s' "\${ITSAPLAN_CRED-absent}" > "$SLP_HOME/custom-key-env.txt"
if [ "$MOCK_SLP_FAIL" = "1" ]; then
  echo "mock failure token ${KEY}" >&2
  exit 7
fi
if [ "$MOCK_SLP_FAIL" = "stdout" ]; then
  printf '\\n' >&2
  echo "real stdout failure"
  exit 7
fi
printf '{"agentId":"agent-test","name":"peer-test"}\\n'
`);
  fs.chmodSync(script, 0o755);
  return script;
}

function startApi(t, scenario = {}) {
  const seen = { comments: [], paths: [] };
  const issue = {
    id: 123,
    identifier: "ITSAP-14",
    title: "[title-project] Dispatch this issue",
    description: "Issue description",
    labelIds: ["l1"],
    ...(scenario.issue || {}),
  };
  const labels = scenario.labels === undefined ? [{ id: "l1", name: "project:label-project" }] : scenario.labels;
  const sessions = scenario.sessions === undefined ? [] : scenario.sessions;
  const server = http.createServer((req, res) => {
    let body = "";
    req.on("data", (chunk) => { body += chunk; });
    req.on("end", () => {
      const url = new URL(req.url, "http://localhost");
      seen.paths.push(`${req.method} ${url.pathname}${url.search}`);
      const json = (status, value) => {
        res.writeHead(status, { "content-type": "application/json" });
        res.end(JSON.stringify(value));
      };
      if (req.headers["x-api-key"] !== KEY) return json(401, { error: "no key" });
      if (req.method === "GET" && url.pathname === "/issues/123") return json(200, issue);
      if (req.method === "GET" && url.pathname === "/projects/ITSAP") {
        if (scenario.projectInvalid) {
          res.writeHead(200, { "content-type": "text/html" });
          res.end("<html>not json</html>");
          return;
        }
        return json(200, { project: { id: "project-id", key: "ITSAP", teamId: 4 }, labels });
      }
      if (req.method === "GET" && url.pathname === "/issues/123/feed") {
        if (scenario.feedStatus && scenario.feedStatus !== 200) return json(scenario.feedStatus, { error: "feed down" });
        return json(200, scenario.feed || {
          items: [{ kind: "comment", body: "Latest comment", actorName: "An", createdAt: "2026-12-08T00:00:00.000Z" }],
          nextCursor: null,
        });
      }
      if (req.method === "GET" && url.pathname === "/teams/4/slp/sessions") {
        if (scenario.sessionsStatus && scenario.sessionsStatus !== 200) return json(scenario.sessionsStatus, { error: "registry down" });
        if (scenario.sessionsInvalid) {
          res.writeHead(200, { "content-type": "text/html" });
          res.end("<html>not json</html>");
          return;
        }
        const state = url.searchParams.get("state");
        const filtered = state ? sessions.filter((item) => item.state === state) : sessions;
        return json(200, { items: filtered, total: filtered.length });
      }
      if (req.method === "POST" && url.pathname === "/issues/123/comments") {
        seen.comments.push(JSON.parse(body));
        return json(201, { id: 456 });
      }
      json(404, { error: "not found" });
    });
  });
  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      t.after(() => new Promise((done) => server.close(done)));
      resolve({ server, port: server.address().port, seen });
    });
  });
}

function runSupervise({ home, port, script, input = "Task from stdin", env = {}, keyEnv = "ITSAPLAN_API_KEY" }) {
  return new Promise((resolve, reject) => {
    const childEnv = {
      PATH: process.env.PATH,
      LD_LIBRARY_PATH: process.env.LD_LIBRARY_PATH || "",
      SLP_HOME: home,
      ITSAPLAN_ISSUE_ID: "123",
      ITSAPLAN_ISSUE: "ITSAP-14",
      ITSAPLAN_URL: `http://127.0.0.1:${port}`,
      [keyEnv]: KEY,
      ...env,
    };
    const child = spawn(process.execPath, [CLOUD, "supervise", "--json", "--slp-sh", script], {
      env: childEnv,
      stdio: ["pipe", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    const timer = setTimeout(() => child.kill("SIGKILL"), 10_000);
    child.stdout.on("data", (chunk) => { stdout += chunk; });
    child.stderr.on("data", (chunk) => { stderr += chunk; });
    child.on("error", reject);
    child.on("close", (code, signal) => {
      clearTimeout(timer);
      resolve({ code, signal, stdout, stderr, json: stdout.trim() ? JSON.parse(stdout.trim().split("\n").at(-1)) : null });
    });
    child.stdin.end(input);
  });
}

function cleanupHome(t, home) {
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
}

function slpArgs(home) {
  const file = path.join(home, "slp-args.txt");
  return fs.existsSync(file) ? fs.readFileSync(file, "utf8").trim().split("\n") : [];
}

test("supervise D6 priority: projectMap wins over label and title", async (t) => {
  const home = makeHome({
    projects: { "map-project": "/repo/map", "label-project": "/repo/label", "title-project": "/repo/title" },
    projectMap: { itsap: "map-project" },
  });
  cleanupHome(t, home);
  const script = writeMockSlp(home);
  const api = await startApi(t);
  const result = await runSupervise({ home, port: api.port, script });
  assert.equal(result.code, 0);
  assert.equal(result.json.state, "dispatched");
  assert.equal(result.json.project, "map-project");
  assert.equal(slpArgs(home)[1], "map-project");
});

test("supervise D6 priority: project label wins over title, then title is used", async (t) => {
  {
    const home = makeHome({ projects: { "label-project": "/repo/label", "title-project": "/repo/title" } });
    cleanupHome(t, home);
    const script = writeMockSlp(home);
    const api = await startApi(t);
    const result = await runSupervise({ home, port: api.port, script });
    assert.equal(result.code, 0);
    assert.equal(result.json.project, "label-project");
    assert.equal(slpArgs(home)[1], "label-project");
  }
  {
    const home = makeHome({ projects: { "title-project": "/repo/title" } });
    cleanupHome(t, home);
    const script = writeMockSlp(home);
    const api = await startApi(t, { labels: [] });
    const result = await runSupervise({ home, port: api.port, script });
    assert.equal(result.code, 0);
    assert.equal(result.json.project, "title-project");
    assert.equal(slpArgs(home)[1], "title-project");
  }
});

test("supervise unmatched project posts an explanation, does not run slp.sh and exits 0", async (t) => {
  const home = makeHome({ projects: { demo: "/repo/demo" } });
  cleanupHome(t, home);
  const script = writeMockSlp(home);
  const api = await startApi(t, { labels: [], issue: { title: "No project hint", labelIds: [] } });
  const result = await runSupervise({ home, port: api.port, script });
  assert.equal(result.code, 0);
  assert.equal(result.json.state, "unmatched-project");
  assert.equal(api.seen.comments.length, 1);
  assert.match(api.seen.comments[0].body, /không khớp projectMap/);
  assert.equal(fs.existsSync(path.join(home, "slp-args.txt")), false);
});

test("supervise unregistered project posts an explanation, does not run slp.sh and exits 0", async (t) => {
  const home = makeHome({ projects: { demo: "/repo/demo" }, projectMap: { ITSAP: "missing-project" } });
  cleanupHome(t, home);
  const script = writeMockSlp(home);
  const api = await startApi(t);
  const result = await runSupervise({ home, port: api.port, script });
  assert.equal(result.code, 0);
  assert.equal(result.json.state, "unregistered-project");
  assert.match(api.seen.comments[0].body, /missing-project chưa đăng ký/);
  assert.match(api.seen.comments[0].body, /test-hub/);
  assert.equal(fs.existsSync(path.join(home, "slp-args.txt")), false);
});

test("supervise idempotency guard accepts running or idle and never spawns a duplicate", async (t) => {
  for (const state of ["running", "idle"]) {
    const home = makeHome({ projects: { "map-project": "/repo/map" }, projectMap: { ITSAP: "map-project" } });
    cleanupHome(t, home);
    const script = writeMockSlp(home);
    const api = await startApi(t, { sessions: [{ state, agentId: `agent-${state}` }] });
    const result = await runSupervise({ home, port: api.port, script });
    assert.equal(result.code, 0);
    assert.equal(result.json.state, "existing-session");
    assert.equal(result.json.agentId, `agent-${state}`);
    assert.equal(fs.existsSync(path.join(home, "slp-args.txt")), false);
  }
});

test("supervise closed, archived and handed_off sessions do not block dispatch", async (t) => {
  const home = makeHome({ projects: { "map-project": "/repo/map" }, projectMap: { ITSAP: "map-project" } });
  cleanupHome(t, home);
  const script = writeMockSlp(home);
  const api = await startApi(t, { sessions: [
    { state: "closed", agentId: "old-1" },
    { state: "archived", agentId: "old-2" },
    { state: "handed_off", agentId: "old-3" },
  ] });
  const result = await runSupervise({ home, port: api.port, script });
  assert.equal(result.code, 0);
  assert.equal(result.json.state, "dispatched");
  assert.equal(slpArgs(home)[1], "map-project");
});

test("supervise registry failure fails closed instead of risking a duplicate", async (t) => {
  const home = makeHome({ projects: { "map-project": "/repo/map" }, projectMap: { ITSAP: "map-project" } });
  cleanupHome(t, home);
  const script = writeMockSlp(home);
  const api = await startApi(t, { sessionsStatus: 503 });
  const result = await runSupervise({ home, port: api.port, script });
  assert.notEqual(result.code, 0);
  assert.equal(result.json.state, "api-error");
  assert.equal(fs.existsSync(path.join(home, "slp-args.txt")), false);
});

test("supervise happy path writes the inbox assignment, invokes slp.sh and prints the result", async (t) => {
  const home = makeHome({ projects: { "map-project": "/repo/map" }, projectMap: { ITSAP: "map-project" } });
  cleanupHome(t, home);
  const script = writeMockSlp(home);
  const api = await startApi(t, {
    issue: { description: `Description with key ${KEY}` },
    feed: { items: [{ kind: "comment", body: `Comment with key ${KEY}`, actorName: "An", createdAt: "2026-12-08T00:00:00.000Z" }], nextCursor: null },
  });
  const result = await runSupervise({ home, port: api.port, script, input: `Runner task with key ${KEY}` });
  assert.equal(result.code, 0);
  assert.equal(result.json.state, "dispatched");
  assert.equal(result.json.agentId, "agent-test");
  assert.equal(result.json.project, "map-project");
  assert.match(path.basename(result.json.file), /^supervise-ITSAP-14-.+\.md$/);
  assert.equal(path.dirname(result.json.file), path.join(home, "projects", "map-project", "inbox"));
  const args = slpArgs(home);
  assert.equal(args[0], "run");
  assert.equal(args[1], "map-project");
  assert.equal(args[2], result.json.file);
  assert.deepEqual(args.slice(3), ["--issue-key", "ITSAP-14", "--json"]);
  const assignment = fs.readFileSync(result.json.file, "utf8");
  assert.match(assignment, /# ITSAP-14: \[title-project\] Dispatch this issue/);
  assert.match(assignment, /Runner task with key \[redacted\]/);
  assert.match(assignment, /Comment with key \[redacted\]/);
  assert.equal(assignment.includes(KEY), false);
});

test("supervise tolerates an empty or failing feed", async (t) => {
  const home = makeHome({ projects: { "map-project": "/repo/map" }, projectMap: { ITSAP: "map-project" } });
  cleanupHome(t, home);
  const script = writeMockSlp(home);
  const api = await startApi(t, { feedStatus: 500 });
  const result = await runSupervise({ home, port: api.port, script });
  assert.equal(result.code, 0);
  assert.equal(result.json.state, "dispatched");
  assert.match(fs.readFileSync(result.json.file, "utf8"), /\(none\)/);
});

test("supervise redacts secrets from slp.sh failure comments and stderr", async (t) => {
  const home = makeHome({ projects: { "map-project": "/repo/map" }, projectMap: { ITSAP: "map-project" } });
  cleanupHome(t, home);
  const script = writeMockSlp(home);
  const api = await startApi(t);
  const result = await runSupervise({ home, port: api.port, script, env: { MOCK_SLP_FAIL: "1" } });
  assert.equal(result.code, 7);
  assert.equal(result.json.state, "dispatch-failed");
  assert.equal(api.seen.comments.length, 1);
  assert.match(api.seen.comments[0].body, /\[redacted\]/);
  assert.match(result.stderr, /\[redacted\]/);
  for (const text of [api.seen.comments[0].body, result.stderr, result.stdout]) {
    assert.equal(text.includes(KEY), false);
  }
});

test("supervise rejects traversal project names from labels and title prefixes", async (t) => {
  const cases = [
    { labels: [{ id: "l1", name: "project:../evil" }], issue: { title: "No title hint", labelIds: ["l1"] } },
    { labels: [], issue: { title: "[../evil] Traversal", labelIds: [] } },
  ];
  for (const scenario of cases) {
    const home = makeHome({ projects: { evil: "/repo/evil", demo: "/repo/demo" } });
    cleanupHome(t, home);
    const script = writeMockSlp(home);
    const api = await startApi(t, scenario);
    const result = await runSupervise({ home, port: api.port, script });
    assert.equal(result.code, 0);
    assert.equal(result.json.state, "unregistered-project");
    assert.equal(api.seen.comments.length, 1);
    assert.equal(fs.existsSync(path.join(home, "evil")), false);
    assert.equal(fs.existsSync(path.join(home, "slp-args.txt")), false);
  }
});

test("supervise fails closed when the session registry returns HTTP 200 non-JSON", async (t) => {
  const home = makeHome({ projects: { "map-project": "/repo/map" }, projectMap: { ITSAP: "map-project" } });
  cleanupHome(t, home);
  const script = writeMockSlp(home);
  const api = await startApi(t, { sessionsInvalid: true });
  const result = await runSupervise({ home, port: api.port, script });
  assert.notEqual(result.code, 0);
  assert.equal(result.json.state, "api-error");
  assert.match(result.json.error, /invalid JSON object/);
  assert.equal(fs.existsSync(path.join(home, "slp-args.txt")), false);
});

test("supervise fails closed when the project lookup returns HTTP 200 non-JSON", async (t) => {
  const home = makeHome({ projects: { "title-project": "/repo/title" } });
  cleanupHome(t, home);
  const script = writeMockSlp(home);
  const api = await startApi(t, { projectInvalid: true });
  const result = await runSupervise({ home, port: api.port, script });
  assert.notEqual(result.code, 0);
  assert.equal(result.json.state, "api-error");
  assert.match(result.json.error, /GET project: invalid JSON object/);
  assert.equal(fs.existsSync(path.join(home, "slp-args.txt")), false);
});

test("supervise state-filtered session queries find idle beyond archived history", async (t) => {
  const home = makeHome({ projects: { "map-project": "/repo/map" }, projectMap: { ITSAP: "map-project" } });
  cleanupHome(t, home);
  const script = writeMockSlp(home);
  const sessions = [
    ...Array.from({ length: 100 }, (_, index) => ({ state: "archived", agentId: `old-${index}` })),
    { state: "idle", agentId: "agent-active" },
  ];
  const api = await startApi(t, { sessions });
  const result = await runSupervise({ home, port: api.port, script });
  assert.equal(result.code, 0);
  assert.equal(result.json.state, "existing-session");
  assert.equal(result.json.agentId, "agent-active");
  assert.equal(fs.existsSync(path.join(home, "slp-args.txt")), false);
  const sessionPaths = api.seen.paths.filter((entry) => entry.startsWith("GET /teams/4/slp/sessions"));
  assert.equal(sessionPaths.some((entry) => entry.includes("state=running")), true);
  assert.equal(sessionPaths.some((entry) => entry.includes("state=idle")), true);
});

test("supervise redacts an unregistered project in JSON and strips a custom key env from slp.sh", async (t) => {
  {
    const home = makeHome({ projects: { demo: "/repo/demo" }, projectMap: { ITSAP: KEY } });
    cleanupHome(t, home);
    const script = writeMockSlp(home);
    const api = await startApi(t);
    const result = await runSupervise({ home, port: api.port, script });
    assert.equal(result.code, 0);
    assert.equal(result.json.state, "unregistered-project");
    assert.equal(result.json.project, "[redacted]");
    assert.equal(result.stdout.includes(KEY), false);
  }
  {
    const home = makeHome({ projects: { "map-project": "/repo/map" }, projectMap: { ITSAP: "map-project" }, keyEnv: "ITSAPLAN_CRED" });
    cleanupHome(t, home);
    const script = writeMockSlp(home);
    const api = await startApi(t);
    const result = await runSupervise({ home, port: api.port, script, keyEnv: "ITSAPLAN_CRED" });
    assert.equal(result.code, 0);
    assert.equal(result.json.state, "dispatched");
    assert.equal(fs.readFileSync(path.join(home, "custom-key-env.txt"), "utf8"), "absent");
  }
});

test("supervise uses stdout when a failing slp.sh writes only whitespace to stderr", async (t) => {
  const home = makeHome({ projects: { "map-project": "/repo/map" }, projectMap: { ITSAP: "map-project" } });
  cleanupHome(t, home);
  const script = writeMockSlp(home);
  const api = await startApi(t);
  const result = await runSupervise({ home, port: api.port, script, env: { MOCK_SLP_FAIL: "stdout" } });
  assert.equal(result.code, 7);
  assert.equal(result.json.state, "dispatch-failed");
  assert.match(api.seen.comments[0].body, /real stdout failure/);
  assert.doesNotMatch(api.seen.comments[0].body, /unknown error/);
});
