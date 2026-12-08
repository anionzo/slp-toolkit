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
let postPlan = [];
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
      const planned = postPlan.shift();
      if (planned && planned.action !== "ok") { res.writeHead(planned.status, planned.headers || {}); return res.end(planned.body || ""); }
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

  await t.test("HTTP 200 with a non-JSON or invalid acknowledgment keeps the outbox file", async () => {
    writeOutbox("018-html-ack.json", outboxFile("018-html-ack.json", { agent_id: "a-html-ack" }));
    postPlan.push({ action: "custom", status: 200, headers: { "content-type": "text/html" }, body: "<html>proxy login</html>" });
    const s1 = await sync(cfg);
    assert.match(s1.error, /HTTP 200 invalid acknowledgment/);
    assert.equal(fs.existsSync(path.join(outbox, "018-html-ack.json")), true);
    const s2 = await sync(cfg);
    assert.equal(s2.error, null);
    assert.equal(fs.existsSync(path.join(outbox, "018-html-ack.json")), false);

    writeOutbox("018-empty-ack.json", outboxFile("018-empty-ack.json", { agent_id: "a-empty-ack" }));
    postPlan.push({ action: "custom", status: 200, headers: { "content-type": "application/json" }, body: "{}" });
    const s3 = await sync(cfg);
    assert.match(s3.error, /HTTP 200 invalid acknowledgment/);
    assert.equal(fs.existsSync(path.join(outbox, "018-empty-ack.json")), true);
    const s4 = await sync(cfg);
    assert.equal(s4.error, null);
    assert.equal(fs.existsSync(path.join(outbox, "018-empty-ack.json")), false);
  });

  await t.test("the API key is redacted before the error body is truncated", async () => {
    writeOutbox("019-redact.json", outboxFile("019-redact.json", { agent_id: "a-redact" }));
    postPlan.push({ action: "custom", status: 500, body: `${"x".repeat(295)}${KEY}-suffix` });
    const s1 = await sync(cfg);
    assert.match(s1.error, /HTTP 500/);
    assert.equal(s1.error.includes(KEY), false);
    assert.equal(s1.error.includes(KEY.slice(0, 5)), false);
    const statusFile = JSON.parse(fs.readFileSync(path.join(home, "cloud", "sync-status.json"), "utf8"));
    assert.equal(statusFile.lastError.includes(KEY), false);
    assert.equal(statusFile.lastError.includes(KEY.slice(0, 5)), false);
    const s2 = await sync(cfg);
    assert.equal(s2.error, null);
    assert.equal(fs.existsSync(path.join(outbox, "019-redact.json")), false);
  });

  await t.test("205 outbox files are split into a 200-file batch and a 5-file retry batch", async () => {
    for (let i = 1; i <= 205; i += 1) {
      const id = String(i).padStart(3, "0");
      writeOutbox(`050-batch-${id}.json`, outboxFile(`050-batch-${id}.json`, { agent_id: `a-batch-${id}` }));
    }
    postPlan.push({ action: "ok" }, { action: "custom", status: 500, body: "second batch down" });
    const s = await sync(cfg);
    assert.match(s.error, /HTTP 500/);
    assert.equal(seen.batches.at(-1).length, 200);
    for (let i = 1; i <= 205; i += 1) {
      const id = String(i).padStart(3, "0");
      assert.equal(fs.existsSync(path.join(outbox, `050-batch-${id}.json`)), i > 200, `batch file ${id}`);
    }
    for (let i = 201; i <= 205; i += 1) fs.unlinkSync(path.join(outbox, `050-batch-${String(i).padStart(3, "0")}.json`));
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
