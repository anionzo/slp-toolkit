// node --test bridge/itsaplan/test/: slp-cloud sync against a fake Itsaplan SLP registry.
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";

const home = fs.mkdtempSync(path.join(os.tmpdir(), "slp-cloud-"));
process.env.SLP_HOME = home;
const HUB = "8ee7f37a-5eb3-4e66-991d-b03718dbed32";
fs.writeFileSync(path.join(home, "hub.json"), "\uFEFF" + JSON.stringify({
  hubId: HUB, name: "sup", host: "H", os: "windows", path: "C:/hub", toolkitCommit: "abc", paseoServerId: "srv_test",
  installedAt: "2026-12-05T03:32:15.9614495Z", updatedAt: "", projects: ["demo"],
}));
const jsonl = path.join(home, "projects", "demo", "sessions.jsonl");
fs.mkdirSync(path.dirname(jsonl), { recursive: true });
const line = (o) => JSON.stringify({ ts: "2026-12-05T03:32:16.3748894Z", hubId: HUB, project: "demo", event: "created", agentId: "a1", ...o });
fs.writeFileSync(jsonl, [line({}), line({ agentId: "bad" }), "{not json", line({ event: "nope" }), line({ agentId: "a2", provider: "", cwd: "C:/repo" })].join("\n") + "\n");

const seen = { puts: [], batches: [] };
let failNext = 0;
const server = http.createServer((req, res) => {
  let body = "";
  req.on("data", (c) => (body += c));
  req.on("end", () => {
    if (req.headers["x-api-key"] !== "k") { res.writeHead(401); return res.end("no key"); }
    if (failNext > 0) { failNext--; res.writeHead(503); return res.end("down"); }
    const data = JSON.parse(body);
    if (req.method === "PUT" && req.url === `/teams/4/slp/hubs/${HUB}`) {
      seen.puts.push(data); res.writeHead(200); return res.end("{}");
    }
    if (req.method === "POST" && req.url === `/teams/4/slp/hubs/${HUB}/events`) {
      seen.batches.push(data.events);
      const rejected = data.events.map((e, index) => (e.agentId === "bad" ? { index, reason: "bad agent" } : null)).filter(Boolean);
      res.writeHead(200, { "content-type": "application/json" });
      return res.end(JSON.stringify({ accepted: data.events.length - rejected.length, duplicates: 0, rejected }));
    }
    res.writeHead(404); res.end("nf");
  });
});

test("slp-cloud sync", async (t) => {
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const { sync, loadConfig } = await import("../slp-cloud.mjs");
  process.env.ITSAPLAN_URL = `http://127.0.0.1:${server.address().port}`;
  process.env.ITSAPLAN_API_KEY = "k";
  const cfg = loadConfig("4");
  t.after(() => server.close());

  await t.test("first sync: hub upserted, valid lines sent, invalid lines dead-lettered", async () => {
    const s = await sync(cfg);
    assert.equal(s.error, null);
    assert.equal(seen.puts[0].installedAt, "2026-12-05T03:32:15.961Z");
    assert.equal(seen.puts[0].updatedAt, undefined);
    assert.equal(seen.puts[0].paseoServerId, "srv_test");
    assert.equal(seen.batches.length, 1);
    assert.deepEqual(seen.batches[0].map((e) => e.agentId), ["a1", "bad", "a2"]);
    assert.equal(seen.batches[0][0].ts, "2026-12-05T03:32:16.374Z");
    assert.equal(seen.batches[0][2].provider, undefined);
    assert.equal(seen.batches[0][2].cwd, "C:/repo");
    assert.deepEqual([s.accepted, s.rejected], [2, 3]);
    const dead = fs.readFileSync(path.join(home, "cloud", "dead-letter.jsonl"), "utf8").trim().split("\n");
    assert.equal(dead.length, 3);
  });

  await t.test("second sync sends nothing new", async () => {
    const s = await sync(cfg);
    assert.deepEqual([s.accepted, s.rejected, seen.batches.length], [0, 0, 1]);
  });

  await t.test("server error keeps the cursor, next run retries", async () => {
    fs.appendFileSync(jsonl, line({ agentId: "a3" }) + "\n");
    failNext = 2;
    const s1 = await sync(cfg);
    assert.match(s1.error, /HTTP 503/);
    failNext = 0;
    const s2 = await sync(cfg);
    assert.equal(s2.error, null);
    assert.deepEqual(seen.batches.at(-1).map((e) => e.agentId), ["a3"]);
  });

  await t.test("sendPaths false omits path and cwd", async () => {
    fs.appendFileSync(jsonl, line({ agentId: "a4", cwd: "C:/secret" }) + "\n");
    await sync({ ...cfg, sendPaths: false });
    assert.equal(seen.puts.at(-1).path, undefined);
    assert.equal(seen.batches.at(-1)[0].cwd, undefined);
  });

  await t.test("a supervisor in several project ledgers syncs with an empty project", async () => {
    const other = path.join(home, "projects", "other", "sessions.jsonl");
    fs.mkdirSync(path.dirname(other), { recursive: true });
    fs.appendFileSync(jsonl, line({ agentId: "sup1", event: "registered", role: "supervisor" }) + "\n");
    fs.writeFileSync(other, line({ agentId: "sup1", event: "registered", role: "supervisor", project: "other" }) + "\n");
    fs.appendFileSync(jsonl, line({ agentId: "sup2", event: "registered", role: "supervisor" }) + "\n");
    await sync(cfg);
    const events = seen.batches.flat();
    const multi = events.filter((e) => e.agentId === "sup1");
    assert.equal(multi.length, 2);
    assert.deepEqual(multi.map((e) => e.project), ["", ""]);
    assert.equal(events.find((e) => e.agentId === "sup2").project, "demo");

    fs.appendFileSync(other, line({ agentId: "sup1", event: "status", status: "idle", project: "other" }) + "\n");
    await sync(cfg);
    assert.equal(seen.batches.at(-1).find((e) => e.agentId === "sup1").project, "");
  });
});
