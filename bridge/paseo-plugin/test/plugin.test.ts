import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import contribute, { buildEvent, eventId, metaFromAgent, metaFromEnv, writeOutbox } from "../index.server.ts";

const env = {
  SLP_PROJECT: "dyneq",
  SLP_ROLE: "peer",
  SLP_NAME: "slp-42",
  SLP_TASK: "SLP-7",
  SLP_ORIGIN: "itsaplan:42",
  SLP_REPORT: "/tmp/slp-42-report.md",
  SLP_HOME: "/tmp/slp home",
};

type Handler = (e: any) => Promise<any>;

function fakeServer() {
  const hooks: Record<string, Handler> = {};
  return {
    hooks,
    addHook(name: string, handler: Handler) {
      hooks[name] = handler;
      return () => delete hooks[name];
    },
  };
}

test("metaFromEnv ignores agents without SLP_PROJECT", () => {
  assert.equal(metaFromEnv(undefined), null);
  assert.equal(metaFromEnv({ OTHER: "x" }), null);
  assert.deepEqual(metaFromEnv(env), {
    project: "dyneq", role: "peer", name: "slp-42", task: "SLP-7", origin: "itsaplan:42",
    report: "/tmp/slp-42-report.md", home: "/tmp/slp home",
  });
});

test("metaFromAgent reads metadata.slp and rejects other shapes", () => {
  assert.equal(metaFromAgent({ id: "a" }), null);
  assert.equal(metaFromAgent({ id: "a", metadata: { slp: "x" } }), null);
  assert.equal(metaFromAgent({ id: "a", metadata: { slp: { project: "" } } }), null);
  const meta = metaFromAgent({ id: "a", metadata: { slp: { project: "dyneq", task: "SLP-7", extra: 1 } } });
  assert.equal(meta?.project, "dyneq");
  assert.equal(meta?.task, "SLP-7");
  assert.equal(meta?.report, "");
});

test("eventId is stable for the same turn and differs by outcome", () => {
  assert.equal(eventId("a", "t1", "completed", 1), eventId("a", "t1", "completed", 999));
  assert.notEqual(eventId("a", "t1", "completed", 1), eventId("a", "t1", "failed", 1));
  assert.notEqual(eventId("a", null, "completed", 5), eventId("a", null, "completed", 5));
  assert.equal(eventId("a", "t1", "completed", 1).length, 32);
});

test("buildEvent carries the failure message only for failed turns", () => {
  const meta = metaFromEnv(env)!;
  const ok = buildEvent({ id: "a", cwd: "/repo" }, meta, "t1", { kind: "completed" }, 10);
  assert.equal(ok.error, null);
  assert.equal(ok.report_path, "/tmp/slp-42-report.md");
  const bad = buildEvent({ id: "a" }, meta, "t2", { kind: "failed", error: { message: "boom" } }, 10);
  assert.equal(bad.outcome, "failed");
  assert.equal(bad.error, "boom");
});

test("writeOutbox writes once per event id and leaves no temp file", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "slp-outbox-"));
  const file = writeOutbox(dir, { event_id: "e1", n: 1 } as any);
  writeOutbox(dir, { event_id: "e1", n: 2 } as any);
  assert.deepEqual(fs.readdirSync(dir), ["e1.json"]);
  assert.equal(JSON.parse(fs.readFileSync(file, "utf8")).n, 1);
});

test("create hook copies SLP env into metadata and keeps the rest of the request", async () => {
  const server = fakeServer();
  contribute(server as any);
  const request = { config: { provider: "grok" }, env, metadata: { other: 1 }, workspaceId: "w" };
  const out = await server.hooks["agent.create.before"]({ request });
  assert.deepEqual(out.config, request.config);
  assert.equal(out.workspaceId, "w");
  assert.equal(out.metadata.other, 1);
  assert.equal(out.metadata.slp.project, "dyneq");
  assert.equal(await server.hooks["agent.create.before"]({ request: { env: {} } }), undefined);
});

test("turn hook writes an outbox event for SLP agents only", async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "slp-home-"));
  const prev = { cfg: process.env.SLP_BRIDGE_CONFIG };
  process.env.SLP_BRIDGE_CONFIG = path.join(home, "missing.json");
  try {
    const server = fakeServer();
    contribute(server as any);
    const turn = server.hooks["agent.turn.after"];
    await turn({ agent: { id: "x", metadata: {} }, turnId: "t", outcome: { kind: "completed" } });
    const meta = { ...metaFromEnv(env)!, home };
    await turn({ agent: { id: "a1", metadata: { slp: meta } }, turnId: "t9", outcome: { kind: "completed" } });
    const outbox = path.join(home, "cloud", "outbox");
    const files = fs.readdirSync(outbox);
    assert.equal(files.length, 1);
    const ev = JSON.parse(fs.readFileSync(path.join(outbox, files[0]), "utf8"));
    assert.equal(ev.agent_id, "a1");
    assert.equal(ev.task_id, "SLP-7");
    assert.equal(ev.origin, "itsaplan:42");
  } finally {
    if (prev.cfg === undefined) delete process.env.SLP_BRIDGE_CONFIG;
    else process.env.SLP_BRIDGE_CONFIG = prev.cfg;
  }
});

test("sink both writes outbox and posts to worker", async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "slp-home-"));
  const cfgPath = path.join(home, "bridge.json");
  fs.writeFileSync(cfgPath, JSON.stringify({ sink: "both", workerUrl: "http://worker.test", hmacSecret: "secret" }), "utf8");
  const prev = { cfg: process.env.SLP_BRIDGE_CONFIG, fetch: globalThis.fetch };
  const calls: string[] = [];
  process.env.SLP_BRIDGE_CONFIG = cfgPath;
  globalThis.fetch = async (url: any) => {
    calls.push(String(url));
    return { ok: true, status: 200 } as any;
  };
  try {
    const server = fakeServer();
    const dispose = contribute(server as any);
    const meta = { ...metaFromEnv(env)!, home };
    await server.hooks["agent.turn.after"]({ agent: { id: "a2", metadata: { slp: meta } }, turnId: "t10", outcome: { kind: "completed" } });
    assert.equal(fs.readdirSync(path.join(home, "cloud", "outbox")).length, 1);
    assert.deepEqual(calls, ["http://worker.test/events"]);
    if (typeof dispose === "function") dispose();
  } finally {
    globalThis.fetch = prev.fetch;
    if (prev.cfg === undefined) delete process.env.SLP_BRIDGE_CONFIG;
    else process.env.SLP_BRIDGE_CONFIG = prev.cfg;
  }
});

test("sink both still posts to worker when outbox write fails", async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "slp-home-"));
  const blockedOutbox = path.join(home, "outbox-file");
  fs.writeFileSync(blockedOutbox, "not a directory", "utf8");
  const cfgPath = path.join(home, "bridge.json");
  fs.writeFileSync(cfgPath, JSON.stringify({ sink: "both", outboxDir: blockedOutbox, workerUrl: "http://worker.test", hmacSecret: "secret" }), "utf8");
  const prev = { cfg: process.env.SLP_BRIDGE_CONFIG, home: process.env.SLP_HOME, fetch: globalThis.fetch };
  const calls: string[] = [];
  process.env.SLP_BRIDGE_CONFIG = cfgPath;
  process.env.SLP_HOME = home;
  globalThis.fetch = async (url: any) => {
    calls.push(String(url));
    return { ok: true, status: 200 } as any;
  };
  try {
    const server = fakeServer();
    const dispose = contribute(server as any);
    const meta = { ...metaFromEnv(env)!, home };
    await server.hooks["agent.turn.after"]({ agent: { id: "a3", metadata: { slp: meta } }, turnId: "t11", outcome: { kind: "completed" } });
    assert.deepEqual(calls, ["http://worker.test/events"]);
    assert.equal(fs.existsSync(path.join(home, "events-hook-errors.jsonl")), true);
    assert.equal(fs.existsSync(path.join(home, "events-failed.jsonl")), false);
    if (typeof dispose === "function") dispose();
  } finally {
    globalThis.fetch = prev.fetch;
    if (prev.cfg === undefined) delete process.env.SLP_BRIDGE_CONFIG;
    else process.env.SLP_BRIDGE_CONFIG = prev.cfg;
    if (prev.home === undefined) delete process.env.SLP_HOME;
    else process.env.SLP_HOME = prev.home;
  }
});

test("default outbox mode never calls fetch or spawns processes and emits exact snake_case event", async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "slp-home-outbox-"));
  const cfgPath = path.join(home, "bridge.json");
  // Even when workerUrl/hmacSecret exist in config, default/explicit sink=outbox must never touch network.
  fs.writeFileSync(cfgPath, JSON.stringify({ sink: "outbox", workerUrl: "http://worker.test", hmacSecret: "secret" }), "utf8");
  const prev = { cfg: process.env.SLP_BRIDGE_CONFIG, fetch: globalThis.fetch };
  let fetchCalled = 0;
  process.env.SLP_BRIDGE_CONFIG = cfgPath;
  globalThis.fetch = async () => {
    fetchCalled += 1;
    throw new Error("fetch must not be called in outbox sink mode");
  };
  const bunGlobal = (globalThis as any).Bun;
  const origBunSpawn = bunGlobal?.spawn;
  let spawnCalled = 0;
  if (bunGlobal && typeof origBunSpawn === "function") {
    bunGlobal.spawn = () => {
      spawnCalled += 1;
      throw new Error("spawn must not be called in outbox sink mode");
    };
  }
  try {
    const pluginSource = fs.readFileSync(path.resolve(import.meta.dirname, "../index.server.ts"), "utf8");
    assert.equal(/\bchild_process\b/.test(pluginSource), false, "plugin must not import child_process");
    assert.equal(/\bBun\.spawn\b/.test(pluginSource), false, "plugin must not call Bun.spawn");

    const server = fakeServer();
    const dispose = contribute(server as any);
    const created = await server.hooks["agent.create.before"]({
      request: { env: { ...env, SLP_HOME: home }, metadata: {} },
    });
    assert.ok(created?.metadata?.slp);

    await server.hooks["agent.turn.after"]({
      agent: { id: "a-outbox", cwd: "/repo/app", metadata: created.metadata },
      turnId: "t-outbox-1",
      outcome: { kind: "completed" },
    });

    assert.equal(fetchCalled, 0);
    assert.equal(spawnCalled, 0);

    const outboxDir = path.join(home, "cloud", "outbox");
    const files = fs.readdirSync(outboxDir);
    assert.equal(files.length, 1);
    assert.equal(files.some((f) => f.endsWith(".tmp")), false);

    const parsed = JSON.parse(fs.readFileSync(path.join(outboxDir, files[0]), "utf8"));
    assert.deepEqual(Object.keys(parsed).sort(), [
      "agent_id",
      "cwd",
      "error",
      "event_id",
      "name",
      "origin",
      "outcome",
      "project",
      "report_path",
      "role",
      "task_id",
      "ts",
      "turn_id",
    ]);
    assert.equal(parsed.agent_id, "a-outbox");
    assert.equal(parsed.turn_id, "t-outbox-1");
    assert.equal(parsed.outcome, "completed");
    assert.equal(parsed.error, null);
    assert.equal(parsed.project, "dyneq");
    assert.equal(parsed.role, "peer");
    assert.equal(parsed.name, "slp-42");
    assert.equal(parsed.task_id, "SLP-7");
    assert.equal(parsed.origin, "itsaplan:42");
    assert.equal(parsed.report_path, "/tmp/slp-42-report.md");
    assert.equal(parsed.cwd, "/repo/app");
    assert.equal(typeof parsed.ts, "number");
    assert.equal("workspaceId" in parsed, false);
    assert.equal("finishedAt" in parsed, false);

    if (typeof dispose === "function") dispose();
  } finally {
    globalThis.fetch = prev.fetch;
    if (bunGlobal && origBunSpawn) bunGlobal.spawn = origBunSpawn;
    if (prev.cfg === undefined) delete process.env.SLP_BRIDGE_CONFIG;
    else process.env.SLP_BRIDGE_CONFIG = prev.cfg;
  }
});

test("archive and close hooks write outbox lifecycle events without calling fetch", async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "slp-home-lifecycle-"));
  const cfgPath = path.join(home, "bridge.json");
  fs.writeFileSync(cfgPath, JSON.stringify({ sink: "both", workerUrl: "http://worker.test", hmacSecret: "secret" }), "utf8");
  const prev = { cfg: process.env.SLP_BRIDGE_CONFIG, fetch: globalThis.fetch };
  let fetchCalled = 0;
  process.env.SLP_BRIDGE_CONFIG = cfgPath;
  globalThis.fetch = async () => {
    fetchCalled += 1;
    throw new Error("lifecycle hooks must not post to worker");
  };
  try {
    const server = fakeServer();
    const dispose = contribute(server as any);
    const meta = { ...metaFromEnv(env)!, home };

    await server.hooks["agent.archive.after"]({ agent: { id: "non-slp", metadata: {} }, archivedAt: "2026-12-22T04:30:00.000Z" });
    await server.hooks["agent.close.after"]({ agent: { id: "non-slp", metadata: {} } });

    await server.hooks["agent.archive.after"]({ agent: { id: "a-arch", cwd: "/repo", metadata: { slp: meta } }, archivedAt: "2026-12-22T04:30:00.000Z" });
    await server.hooks["agent.archive.after"]({ agent: { id: "a-arch", cwd: "/repo", metadata: { slp: meta } }, archivedAt: "2026-12-22T04:30:00.000Z" });
    await server.hooks["agent.close.after"]({ agent: { id: "a-close", cwd: "/repo", metadata: { slp: meta } } });

    assert.equal(fetchCalled, 0);
    const outboxDir = path.join(home, "cloud", "outbox");
    const files = fs.readdirSync(outboxDir).sort();
    assert.equal(files.length, 2);
    const events = files.map((f) => JSON.parse(fs.readFileSync(path.join(outboxDir, f), "utf8")));
    const archived = events.find((e) => e.agent_id === "a-arch");
    const closed = events.find((e) => e.agent_id === "a-close");
    assert.equal(archived.outcome, "archived");
    assert.equal(archived.status, "archived");
    assert.equal(archived.turn_id, null);
    assert.equal(archived.ts, Math.floor(Date.parse("2026-12-22T04:30:00.000Z") / 1000));
    assert.equal(closed.outcome, "closed");
    assert.equal(closed.status, "closed");
    assert.equal(closed.turn_id, null);
    if (typeof dispose === "function") dispose();
  } finally {
    globalThis.fetch = prev.fetch;
    if (prev.cfg === undefined) delete process.env.SLP_BRIDGE_CONFIG;
    else process.env.SLP_BRIDGE_CONFIG = prev.cfg;
  }
});

test("plugin still starts if runtime rejects archive/close hook names", () => {
  const server = {
    hooks: {} as Record<string, Handler>,
    addHook(name: string, handler: Handler) {
      if (name === "agent.archive.after" || name === "agent.close.after") {
        throw new Error(`Unsupported hook: ${name}`);
      }
      this.hooks[name] = handler;
      return () => delete this.hooks[name];
    },
  };
  const dispose = contribute(server as any);
  assert.ok(server.hooks["agent.create.before"]);
  assert.ok(server.hooks["agent.turn.after"]);
  if (typeof dispose === "function") dispose();
});
