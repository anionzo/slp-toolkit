// node --test bridge/itsaplan/test/: outbox sync and A1/A2 validation in slp-cloud.
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";

const home = fs.mkdtempSync(path.join(os.tmpdir(), "slp-cloud-outbox-"));
process.env.SLP_HOME = home;
const HUB = "f27f2345-6f7d-4f63-a57f-cf4ea3560d0f";
const KEY = "test-secret-key";
fs.writeFileSync(path.join(home, "hub.json"), JSON.stringify({ hubId: HUB, name: "hub", host: "host" }));
const outbox = path.join(home, "cloud", "outbox");
fs.mkdirSync(outbox, { recursive: true });

const seen = { puts: 0, batches: [] };
let failPosts = 0;
let nextPostStatus = 0;
const server = http.createServer((req, res) => {
  let body = "";
  req.on("data", (c) => (body += c));
  req.on("end", () => {
    if (req.headers["x-api-key"] !== KEY) { res.writeHead(401); return res.end("no key"); }
    const data = body ? JSON.parse(body) : {};
    if (req.method === "PUT" && req.url === `/teams/4/slp/hubs/${HUB}`) {
      seen.puts += 1; res.writeHead(200); return res.end("{}");
    }
    if (req.method === "POST" && req.url === `/teams/4/slp/hubs/${HUB}/events`) {
      if (failPosts > 0) { failPosts -= 1; res.writeHead(503); return res.end("down"); }
      if (nextPostStatus) { const status = nextPostStatus; nextPostStatus = 0; res.writeHead(status); return res.end("one-shot"); }
      seen.batches.push(data.events);
      const rejected = data.events.map((e, index) => (e.agentId === "server-reject" ? { index, reason: "server rejected" } : null)).filter(Boolean);
      res.writeHead(200, { "content-type": "application/json" });
      return res.end(JSON.stringify({ accepted: data.events.length - rejected.length, duplicates: 0, rejected }));
    }
    res.writeHead(404); res.end("nf");
  });
});

function writeOutbox(name, value) {
  fs.writeFileSync(path.join(outbox, name), typeof value === "string" ? value : JSON.stringify(value));
}
function outboxFile(name, over = {}) {
  return {
    event_id: name.replace(/\.json$/, ""), agent_id: `agent-${name}`, turn_id: "turn-1", outcome: "completed", error: null,
    project: "demo", role: "peer", name: "peer-x", task_id: "task-1", origin: "user", report_path: "/tmp/report.md", cwd: "/tmp/repo",
    ts: 1_765_000_000, ...over,
  };
}
function deadLetters() {
  const file = path.join(home, "cloud", "dead-letter.jsonl");
  return fs.existsSync(file) ? fs.readFileSync(file, "utf8").trim().split("\n").map((l) => JSON.parse(l)) : [];
}

test("slp-cloud outbox sync and validation", async (t) => {
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const { sync, prepareEvent } = await import("../slp-cloud.mjs");
  process.env.ITSAPLAN_URL = `http://127.0.0.1:${server.address().port}`;
  process.env.ITSAPLAN_API_KEY = KEY;
  const cfg = { url: process.env.ITSAPLAN_URL, teamId: "4", keyEnv: "ITSAPLAN_API_KEY", key: KEY, sendPaths: true };
  t.after(() => server.close());

  await t.test("completed, failed and canceled outbox files become one-line status events and are deleted after HTTP 200", async () => {
    writeOutbox("001-completed.json", outboxFile("001-completed.json", { agent_id: "a-completed" }));
    writeOutbox("002-failed.json", outboxFile("002-failed.json", { agent_id: "a-failed", outcome: "failed", error: `first line\nsecond line ${KEY}` }));
    writeOutbox("003-canceled.json", outboxFile("003-canceled.json", { agent_id: "a-canceled", outcome: "canceled", error: "user stopped\nnow" }));
    writeOutbox("004-ignore.json.tmp", outboxFile("004-ignore.json.tmp", { agent_id: "a-tmp" }));
    const beforePuts = seen.puts;
    const s = await sync(cfg);
    assert.equal(s.error, null);
    assert.deepEqual([s.accepted, s.rejected], [3, 0]);
    assert.equal(seen.puts, beforePuts + 1);
    const events = seen.batches.at(-1);
    assert.deepEqual(events.map((e) => e.agentId), ["a-completed", "a-failed", "a-canceled"]);
    assert.equal(events[0].event, "status");
    assert.equal(events[0].activity, "turn completed");
    assert.equal(events[0].ts, new Date(1_765_000_000 * 1000).toISOString());
    assert.equal(events[0].hubId, HUB);
    assert.equal(events[0].host, "host");
    assert.equal(events[0].role, "peer");
    assert.equal(events[0].task, "task-1");
    assert.equal(events[0].report, "/tmp/report.md");
    assert.equal(events[0].cwd, "/tmp/repo");
    assert.equal(events[1].activity, "turn failed: first line second line [redacted]");
    assert.equal(events[2].activity, "turn canceled: user stopped now");
    for (const e of events) assert.equal(e.activity.includes("\n"), false);
    assert.equal(fs.existsSync(path.join(outbox, "001-completed.json")), false);
    assert.equal(fs.existsSync(path.join(outbox, "002-failed.json")), false);
    assert.equal(fs.existsSync(path.join(outbox, "003-canceled.json")), false);
    assert.equal(fs.existsSync(path.join(outbox, "004-ignore.json.tmp")), true);
  });

  await t.test("HTTP 503 keeps the outbox file and the next sync retries it", async () => {
    writeOutbox("010-retry.json", outboxFile("010-retry.json", { agentId: "a-retry", agent_id: undefined, ts: 1_765_000_001_234 }));
    failPosts = 1;
    const s1 = await sync(cfg);
    assert.match(s1.error, /HTTP 503/);
    assert.equal(fs.existsSync(path.join(outbox, "010-retry.json")), true);
    const s2 = await sync(cfg);
    assert.equal(s2.error, null);
    assert.equal(fs.existsSync(path.join(outbox, "010-retry.json")), false);
    const event = seen.batches.at(-1)[0];
    assert.equal(event.agentId, "a-retry");
    assert.equal(event.ts, new Date(1_765_000_001_234).toISOString());
  });

  await t.test("a non-200 2xx response still keeps the outbox file", async () => {
    writeOutbox("015-created.json", outboxFile("015-created.json", { agent_id: "a-created" }));
    nextPostStatus = 201;
    const s1 = await sync(cfg);
    assert.match(s1.error, /HTTP 201/);
    assert.equal(fs.existsSync(path.join(outbox, "015-created.json")), true);
    const s2 = await sync(cfg);
    assert.equal(s2.error, null);
    assert.equal(fs.existsSync(path.join(outbox, "015-created.json")), false);
  });

  await t.test("a local read error keeps the outbox file for the next run", async () => {
    const file = path.join(outbox, "017-unreadable.json");
    writeOutbox("017-unreadable.json", outboxFile("017-unreadable.json", { agent_id: "a-unreadable" }));
    fs.chmodSync(file, 0);
    try {
      const s1 = await sync(cfg);
      assert.match(s1.error || "", /read outbox/);
      assert.equal(fs.existsSync(file), true);
    } finally {
      fs.chmodSync(file, 0o600);
    }
    const s2 = await sync(cfg);
    assert.equal(s2.error, null);
    assert.equal(fs.existsSync(file), false);
  });

  await t.test("broken JSON and missing agent_id or ts go to dead-letter and leave no looping outbox file", async () => {
    writeOutbox("020-broken.json", "{not json");
    writeOutbox("021-no-agent.json", outboxFile("021-no-agent.json", { agent_id: null }));
    writeOutbox("022-no-ts.json", outboxFile("022-no-ts.json", { agent_id: "a-no-ts", ts: null }));
    const before = deadLetters().length;
    const s = await sync(cfg);
    assert.equal(s.error, null);
    assert.equal(s.accepted, 0);
    assert.equal(s.rejected, 3);
    const dead = deadLetters().slice(before);
    assert.equal(dead.length, 3);
    assert.match(dead.map((d) => d.reason).join("\n"), /invalid JSON/);
    assert.match(dead.map((d) => d.reason).join("\n"), /missing agent_id/);
    assert.match(dead.map((d) => d.reason).join("\n"), /missing or invalid ts/);
    for (const n of ["020-broken.json", "021-no-agent.json", "022-no-ts.json"]) assert.equal(fs.existsSync(path.join(outbox, n)), false);
    assert.equal(JSON.stringify(dead).includes(KEY), false);
  });

  await t.test("an outbox event rejected by the server is dead-lettered and deleted after HTTP 200", async () => {
    writeOutbox("030-server-reject.json", outboxFile("030-server-reject.json", { agent_id: "server-reject" }));
    const before = deadLetters().length;
    const s = await sync(cfg);
    assert.equal(s.error, null);
    assert.deepEqual([s.accepted, s.rejected], [0, 1]);
    assert.equal(fs.existsSync(path.join(outbox, "030-server-reject.json")), false);
    const dead = deadLetters().slice(before);
    assert.equal(dead.length, 1);
    assert.equal(dead[0].reason, "server rejected");
  });

  await t.test("prepareEvent accepts valid activity/reportKind and rejects invalid values", () => {
    const base = { ts: "2026-12-08T01:02:03.123Z", event: "status", agentId: "a" };
    const valid = prepareEvent(JSON.stringify({ ...base, activity: "x".repeat(2000), reportKind: "RESULT" }), HUB, true);
    assert.equal(valid.event.reportKind, "RESULT");
    assert.equal(valid.event.activity.length, 2000);
    for (const reportKind of ["RESULTX", "result", "DONE"]) {
      assert.match(prepareEvent(JSON.stringify({ ...base, reportKind }), HUB, true).reason, /invalid reportKind/);
    }
    assert.match(prepareEvent(JSON.stringify({ ...base, activity: "two\nlines" }), HUB, true).reason, /one line/);
    assert.match(prepareEvent(JSON.stringify({ ...base, activity: "x".repeat(2001) }), HUB, true).reason, /too long/);
  });

  await t.test("ISO timestamps, sendPaths false and hub-wide supervisor project are honored", async () => {
    const demoDir = path.join(home, "projects", "demo");
    const otherDir = path.join(home, "projects", "other");
    fs.mkdirSync(demoDir, { recursive: true });
    fs.mkdirSync(otherDir, { recursive: true });
    const session = (project) => JSON.stringify({ ts: "2026-12-08T01:00:00.000Z", hubId: HUB, project, event: "registered", agentId: "sup-multi", role: "supervisor" }) + "\n";
    fs.writeFileSync(path.join(demoDir, "sessions.jsonl"), session("demo"));
    fs.writeFileSync(path.join(otherDir, "sessions.jsonl"), session("other"));
    const first = await sync(cfg);
    assert.equal(first.error, null);

    writeOutbox("040-supervisor.json", outboxFile("040-supervisor.json", { agent_id: "sup-multi", ts: "2026-12-08T01:02:03.456Z", cwd: "/secret/path" }));
    const putsBefore = seen.puts;
    const batchesBefore = seen.batches.length;
    const s = await sync({ ...cfg, sendPaths: false });
    assert.equal(s.error, null);
    assert.equal(seen.puts, putsBefore + 1);
    assert.equal(seen.batches.length, batchesBefore + 1);
    const event = seen.batches.at(-1)[0];
    assert.equal(event.agentId, "sup-multi");
    assert.equal(event.project, "");
    assert.equal(event.cwd, undefined);
    assert.equal(event.ts, "2026-12-08T01:02:03.456Z");
  });

  await t.test("sessions.jsonl reportKind validation sends valid lines and dead-letters invalid lines", async () => {
    const sessions = path.join(home, "projects", "demo", "sessions.jsonl");
    const base = { ts: "2026-12-08T02:00:00.000Z", hubId: HUB, project: "demo", event: "status", agentId: "agent-kind", status: "idle" };
    fs.appendFileSync(sessions, JSON.stringify({ ...base, reportKind: "BLOCKED" }) + "\n");
    fs.appendFileSync(sessions, JSON.stringify({ ...base, reportKind: "DONE" }) + "\n");
    const before = deadLetters().length;
    const s = await sync(cfg);
    assert.equal(s.error, null);
    assert.deepEqual([s.accepted, s.rejected], [1, 1]);
    const sent = seen.batches.at(-1).filter((e) => e.agentId === "agent-kind");
    assert.equal(sent.length, 1);
    assert.equal(sent[0].reportKind, "BLOCKED");
    const dead = deadLetters().slice(before);
    assert.equal(dead.length, 1);
    assert.match(dead[0].reason, /invalid reportKind/);
  });
});
