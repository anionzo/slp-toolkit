import { describe, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DurableSpool } from "../spool.ts";
import { AgentdSupervisor } from "../supervisor.ts";
import type { AgentdConfig, HubIdentity, ReportUploadPayload } from "../types.ts";

const HUB: HubIdentity = {
  hubId: "eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee",
  name: "deadletter-hub",
  host: "deadletter-host",
  os: "linux",
};

function makeTempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function reportPayload(key: string): ReportUploadPayload {
  return {
    projectKey: "itsaplan-private",
    recipientType: "session",
    recipientId: "lead-agent",
    kind: "report",
    reportKind: "RESULT",
    subject: `Report ${key}`,
    body: "# Report\nType: RESULT\n",
    idempotencyKey: `report:${key}`,
    structuredPayload: {
      reportPath: `inbox/${key}-report.md`,
    },
    origin: {
      source: "agentd_file_capture",
      hubId: HUB.hubId,
      reportPath: `inbox/${key}-report.md`,
    },
  };
}

function makeConfig(home: string, port: number): AgentdConfig {
  return {
    slpHome: home,
    apiUrl: `http://127.0.0.1:${port}`,
    teamId: "1",
    hubId: HUB.hubId,
    apiKey: "itsap_deadletter_test_key",
    keyEnv: "ITSAPLAN_API_KEY",
    sendPaths: true,
    paseoWsUrl: "ws://127.0.0.1:1/ws",
    paseoBin: "paseo",
    slpScript: "slp.sh",
    reportPattern: "*-report.md",
    syncScopes: [],
    pollIntervalMs: 60_000,
    sweepIntervalMs: 60_000,
    heartbeatIntervalMs: 60_000,
    spoolMaxBytes: 100 * 1024 * 1024,
    rssWarnBytes: 100 * 1024 * 1024,
    rssWarnDurationMs: 300_000,
    maxReportBytes: 256 * 1024,
    issueSessionTokens: false,
    enableFsWatch: false,
    enableWs: false,
  };
}

async function createFixture(options: {
  prefix: string;
  respond: (body: unknown, uploadCount: number) => Response;
  respondEvents?: (body: unknown, uploadCount: number) => Response;
}) {
  const home = makeTempDir(options.prefix);
  const uploads: unknown[] = [];
  const eventUploads: unknown[] = [];
  const server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    async fetch(req) {
      const url = new URL(req.url);
      if (req.method === "POST" && url.pathname.endsWith("/slp/inbox/messages")) {
        const body = await req.json();
        uploads.push(body);
        return options.respond(body, uploads.length);
      }
      if (
        req.method === "POST" &&
        url.pathname.includes("/slp/hubs/") &&
        url.pathname.endsWith("/events")
      ) {
        const body = (await req.json()) as { events?: unknown[] };
        eventUploads.push(body);
        if (options.respondEvents) return options.respondEvents(body, eventUploads.length);
        return Response.json({
          accepted: Array.isArray(body.events) ? body.events.length : 0,
          duplicates: 0,
          rejected: [],
        });
      }
      return Response.json({ error: "not found" }, { status: 404 });
    },
  });

  let now = 1_700_000_000_000;
  const supervisor = new AgentdSupervisor({
    config: makeConfig(home, server.port),
    hub: HUB,
    registerSignals: false,
    nowMs: () => now,
    randomFn: () => 0.5,
  });

  return {
    home,
    server,
    supervisor,
    uploads,
    eventUploads,
    advanceMs(ms: number) {
      now += ms;
    },
    enqueue(key: string, agentId?: string) {
      const payload = reportPayload(key);
      if (agentId) payload.origin.agentId = agentId;
      supervisor.spool.enqueueReportWithUploadRecord(
        {
          dedupKey: key,
          path: `inbox/${key}-report.md`,
          size: payload.body.length,
          sha256: "a".repeat(64),
        },
        {
          kind: "report_upload",
          dedupKey: payload.idempotencyKey,
          payload: payload as unknown as Record<string, unknown>,
          priority: 3,
        },
      );
      return payload;
    },
    enqueueEvent(key: string, agentId = `agent-${key}`, paddingBytes = 0) {
      supervisor.spool.enqueueEvent({
        kind: "registry_event",
        dedupKey: `event:${key}`,
        payload: {
          ts: new Date(now).toISOString(),
          event: "status",
          agentId,
          hubId: HUB.hubId,
          status: "running",
          ...(paddingBytes > 0 ? { padding: "x".repeat(paddingBytes) } : {}),
        },
        priority: 2,
      });
    },
    async cleanup() {
      await supervisor.stop();
      server.stop(true);
      fs.rmSync(home, { recursive: true, force: true });
    },
  };
}

describe("spool upload dead-letter policy", () => {
  for (const status of [400, 422]) {
    test(`schema validation HTTP ${status} dead-letters once, stays inspectable, and can be requeued`, async () => {
      let acceptUploads = false;
      const fixture = await createFixture({
        prefix: `slp-deadletter-${status}-`,
        respond: () =>
          acceptUploads
            ? Response.json({ id: "msg-accepted" }, { status: 201 })
            : Response.json({ error: "schema validation failed" }, { status }),
      });

      try {
        const payload = fixture.enqueue(`schema-${status}`);
        await fixture.supervisor.flushSpoolOnce();
        expect(fixture.uploads.length).toBe(1);

        const deadLetters = fixture.supervisor.spool.listDeadLetterEvents();
        expect(deadLetters.length).toBe(1);
        expect(deadLetters[0].deadLetterReason).toBe("schema_validation");
        expect(deadLetters[0].attempts).toBe(1);
        expect(deadLetters[0].lastError).toContain("schema validation failed");
        expect(JSON.parse(deadLetters[0].payloadJson)).toEqual(payload);
        expect(fixture.supervisor.spool.claimReadyEvents("report_upload", 10).length).toBe(0);

        const health = fixture.supervisor.buildHealthAndHeartbeat().health;
        expect(health.spoolDeadLetterCount).toBe(1);
        expect(health.spoolDeadLetterBytes).toBeGreaterThan(0);
        expect(health.degraded).toBe(true);
        expect(health.degradedReasons).toContain("spool_dead_letters");

        await fixture.supervisor.flushSpoolOnce();
        expect(fixture.uploads.length).toBe(1);

        acceptUploads = true;
        expect(fixture.supervisor.spool.requeueDeadLetters([deadLetters[0].id])).toBe(1);
        expect(fixture.supervisor.spool.listDeadLetterEvents().length).toBe(0);
        expect(fixture.supervisor.spool.claimReadyEvents("report_upload", 10).length).toBe(1);

        const result = await fixture.supervisor.flushSpoolOnce();
        expect(result.reportsUploaded).toBe(1);
        expect(fixture.uploads.length).toBe(2);
        expect(fixture.supervisor.spool.listDeadLetterEvents().length).toBe(0);
        expect(fixture.supervisor.spool.getStats().spoolCount).toBe(0);
      } finally {
        await fixture.cleanup();
      }
    });
  }

  test("malformed zero-count event acknowledgment does not ack rows and can retry later", async () => {
    let malformed = true;
    const fixture = await createFixture({
      prefix: "slp-deadletter-events-zero-ack-",
      respond: () => Response.json({ id: "unused" }, { status: 201 }),
      respondEvents: (body) => {
        if (malformed) return Response.json({ accepted: 0, duplicates: 0, rejected: [] });
        return Response.json({
          accepted: Array.isArray((body as { events?: unknown[] }).events)
            ? (body as { events: unknown[] }).events.length
            : 0,
          duplicates: 0,
          rejected: [],
        });
      },
    });

    try {
      fixture.enqueueEvent("zero-one");
      fixture.enqueueEvent("zero-two");
      await fixture.supervisor.flushSpoolOnce();
      expect(fixture.eventUploads.length).toBe(1);
      expect(fixture.supervisor.spool.getStats().spoolCount).toBe(2);
      expect(fixture.supervisor.spool.listDeadLetterEvents().length).toBe(0);

      malformed = false;
      fixture.advanceMs(400_000);
      await fixture.supervisor.flushSpoolOnce();
      expect(fixture.eventUploads.length).toBe(2);
      expect(fixture.supervisor.spool.getStats().spoolCount).toBe(0);
    } finally {
      await fixture.cleanup();
    }
  });

  test("out-of-range rejected event index makes the chunk acknowledgment malformed", async () => {
    let malformed = true;
    const fixture = await createFixture({
      prefix: "slp-deadletter-events-index99-",
      respond: () => Response.json({ id: "unused" }, { status: 201 }),
      respondEvents: (body) => {
        if (malformed) {
          return Response.json({
            accepted: 1,
            duplicates: 0,
            rejected: [{ index: 99, reason: "impossible index" }],
          });
        }
        return Response.json({
          accepted: Array.isArray((body as { events?: unknown[] }).events)
            ? (body as { events: unknown[] }).events.length
            : 0,
          duplicates: 0,
          rejected: [],
        });
      },
    });

    try {
      fixture.enqueueEvent("index-one");
      fixture.enqueueEvent("index-two");
      await fixture.supervisor.flushSpoolOnce();
      expect(fixture.eventUploads.length).toBe(1);
      expect(fixture.supervisor.spool.getStats().spoolCount).toBe(2);
      expect(fixture.supervisor.spool.listDeadLetterEvents().length).toBe(0);

      malformed = false;
      fixture.advanceMs(400_000);
      await fixture.supervisor.flushSpoolOnce();
      expect(fixture.eventUploads.length).toBe(2);
      expect(fixture.supervisor.spool.getStats().spoolCount).toBe(0);
    } finally {
      await fixture.cleanup();
    }
  });

  test("pending registry events block report upload until the events are acked", async () => {
    let failEvents = true;
    const fixture = await createFixture({
      prefix: "slp-deadletter-ordering-",
      respond: () => Response.json({ id: "msg-accepted" }, { status: 201 }),
      respondEvents: (body) => {
        if (failEvents) return Response.json({ error: "temporary failure" }, { status: 500 });
        return Response.json({
          accepted: Array.isArray((body as { events?: unknown[] }).events)
            ? (body as { events: unknown[] }).events.length
            : 0,
          duplicates: 0,
          rejected: [],
        });
      },
    });

    try {
      fixture.enqueueEvent("session-created", "agent-ordering");
      fixture.enqueue("ordering-report", "agent-ordering");

      await fixture.supervisor.flushSpoolOnce();
      expect(fixture.eventUploads.length).toBe(1);
      expect(fixture.uploads.length).toBe(0);

      await fixture.supervisor.flushSpoolOnce();
      expect(fixture.eventUploads.length).toBe(1);
      expect(fixture.uploads.length).toBe(0);

      failEvents = false;
      fixture.advanceMs(2_000);
      await fixture.supervisor.flushSpoolOnce();
      expect(fixture.eventUploads.length).toBe(2);
      expect(fixture.uploads.length).toBe(1);
      expect(fixture.supervisor.spool.getStats().spoolCount).toBe(0);
    } finally {
      await fixture.cleanup();
    }
  });

  test("registry event HTTP 400 dead-letters the failed batch instead of retrying forever", async () => {
    const fixture = await createFixture({
      prefix: "slp-deadletter-events-400-",
      respond: () => Response.json({ id: "unused" }, { status: 201 }),
      respondEvents: () => Response.json({ error: "invalid event batch" }, { status: 400 }),
    });

    try {
      fixture.enqueueEvent("one");
      fixture.enqueueEvent("two");
      await fixture.supervisor.flushSpoolOnce();
      expect(fixture.eventUploads.length).toBe(1);

      const deadLetters = fixture.supervisor.spool.listDeadLetterEvents();
      expect(deadLetters.length).toBe(2);
      expect(deadLetters.every((row) => row.deadLetterReason === "schema_validation")).toBe(true);

      fixture.advanceMs(400_000);
      await fixture.supervisor.flushSpoolOnce();
      expect(fixture.eventUploads.length).toBe(1);
    } finally {
      await fixture.cleanup();
    }
  });

  test("a failed large event batch chunk does not dead-letter unattempted later chunks", async () => {
    let failSecondChunk = true;
    const fixture = await createFixture({
      prefix: "slp-deadletter-events-chunk-",
      respond: () => Response.json({ id: "unused" }, { status: 201 }),
      respondEvents: (body, uploadCount) => {
        if (failSecondChunk && uploadCount === 2) {
          return Response.json({ error: "invalid event batch" }, { status: 400 });
        }
        return Response.json({
          accepted: Array.isArray((body as { events?: unknown[] }).events)
            ? (body as { events: unknown[] }).events.length
            : 0,
          duplicates: 0,
          rejected: [],
        });
      },
    });

    try {
      fixture.enqueueEvent("large-one", "agent-large-one", 600 * 1024);
      fixture.enqueueEvent("large-two", "agent-large-two", 600 * 1024);
      fixture.enqueueEvent("large-three", "agent-large-three", 600 * 1024);
      await fixture.supervisor.flushSpoolOnce();
      expect(fixture.eventUploads.length).toBe(2);

      const deadLetters = fixture.supervisor.spool.listDeadLetterEvents();
      expect(deadLetters.length).toBe(1);
      expect(deadLetters[0].dedupKey).toBe("event:large-two");
      const ready = fixture.supervisor.spool.claimReadyEvents("registry_event", 10);
      expect(ready.length).toBe(1);
      expect(ready[0].dedupKey).toBe("event:large-three");
      expect(ready[0].attempts).toBe(0);

      failSecondChunk = false;
      await fixture.supervisor.flushSpoolOnce();
      expect(fixture.eventUploads.length).toBe(3);
      expect(fixture.supervisor.spool.getStats().spoolCount).toBe(0);
    } finally {
      await fixture.cleanup();
    }
  });

  test("server-rejected registry events are dead-lettered while valid batch rows are acked", async () => {
    const fixture = await createFixture({
      prefix: "slp-deadletter-events-rejected-",
      respond: () => Response.json({ id: "unused" }, { status: 201 }),
      respondEvents: () =>
        Response.json({
          accepted: 1,
          duplicates: 0,
          rejected: [{ index: 1, reason: "agentId is invalid" }],
        }),
    });

    try {
      fixture.enqueueEvent("valid");
      fixture.enqueueEvent("invalid", "bad agent");
      const result = await fixture.supervisor.flushSpoolOnce();
      expect(result.eventsUploaded).toBe(1);
      expect(fixture.eventUploads.length).toBe(1);

      const deadLetters = fixture.supervisor.spool.listDeadLetterEvents();
      expect(deadLetters.length).toBe(1);
      expect(deadLetters[0].dedupKey).toBe("event:invalid");
      expect(deadLetters[0].deadLetterReason).toBe("event_rejected");
      expect(deadLetters[0].lastError).toContain("agentId is invalid");
      expect(fixture.supervisor.spool.getStats().spoolCount).toBe(0);

      fixture.advanceMs(400_000);
      await fixture.supervisor.flushSpoolOnce();
      expect(fixture.eventUploads.length).toBe(1);
    } finally {
      await fixture.cleanup();
    }
  });

  test("quota enforcement never evicts a dead-lettered payload", () => {
    const home = makeTempDir("slp-deadletter-quota-");
    const spool = new DurableSpool({
      dbPath: path.join(home, "agentd", "spool.db"),
      maxBytes: 500,
    });

    try {
      spool.enqueueEvent({
        kind: "registry_event",
        dedupKey: "event:dead-low-priority",
        payload: { marker: "dead", padding: "d".repeat(200) },
        priority: 1,
      });
      const id = spool.claimReadyEvents("registry_event", 1)[0].id;
      expect(spool.markDeadLetter([id], "schema_validation", "invalid", 1_000)).toBe(1);

      for (let i = 0; i < 8; i += 1) {
        spool.enqueueEvent({
          kind: "registry_event",
          dedupKey: `event:quota-${i}`,
          payload: { marker: `live-${i}`, padding: "x".repeat(500) },
          priority: 1,
        });
      }
      spool.enforceQuota(2_000);

      const deadLetters = spool.listDeadLetterEvents();
      expect(deadLetters.length).toBe(1);
      expect(deadLetters[0].dedupKey).toBe("event:dead-low-priority");
      expect(deadLetters[0].payloadJson).toContain('"marker":"dead"');
      expect(spool.getStats().spoolDeadLetterCount).toBe(1);
    } finally {
      spool.close();
      fs.rmSync(home, { recursive: true, force: true });
    }
  });

  test("transient HTTP 500 uses backoff and retries the same report", async () => {
    const fixture = await createFixture({
      prefix: "slp-deadletter-transient-",
      respond: (_body, uploadCount) =>
        uploadCount === 1
          ? Response.json({ error: "temporary failure" }, { status: 500 })
          : Response.json({ id: "msg-accepted" }, { status: 201 }),
    });

    try {
      fixture.enqueue("transient");
      let result = await fixture.supervisor.flushSpoolOnce();
      expect(result.reportsUploaded).toBe(0);
      expect(fixture.uploads.length).toBe(1);
      expect(fixture.supervisor.spool.listDeadLetterEvents().length).toBe(0);
      expect(fixture.supervisor.spool.claimReadyEvents("report_upload", 10).length).toBe(0);

      fixture.advanceMs(2_000);
      expect(fixture.supervisor.spool.claimReadyEvents("report_upload", 10).length).toBe(1);

      result = await fixture.supervisor.flushSpoolOnce();
      expect(result.reportsUploaded).toBe(1);
      expect(fixture.uploads.length).toBe(2);
      expect(fixture.supervisor.spool.listDeadLetterEvents().length).toBe(0);
      expect(fixture.supervisor.spool.getStats().spoolCount).toBe(0);
    } finally {
      await fixture.cleanup();
    }
  });

  test("HTTP 409 is not treated as a duplicate and dead-letters after bounded retries", async () => {
    const fixture = await createFixture({
      prefix: "slp-deadletter-409-",
      respond: () => Response.json({ error: "idempotency key conflict" }, { status: 409 }),
    });

    try {
      fixture.enqueue("conflict");
      await fixture.supervisor.flushSpoolOnce();
      expect(fixture.uploads.length).toBe(1);
      expect(fixture.supervisor.spool.listDeadLetterEvents().length).toBe(0);

      fixture.advanceMs(400_000);
      await fixture.supervisor.flushSpoolOnce();
      expect(fixture.uploads.length).toBe(2);
      expect(fixture.supervisor.spool.listDeadLetterEvents().length).toBe(0);

      fixture.advanceMs(400_000);
      await fixture.supervisor.flushSpoolOnce();
      expect(fixture.uploads.length).toBe(3);

      const deadLetters = fixture.supervisor.spool.listDeadLetterEvents();
      expect(deadLetters.length).toBe(1);
      expect(deadLetters[0].deadLetterReason).toBe("client_error");
      expect(deadLetters[0].attempts).toBe(3);
      expect(deadLetters[0].lastError).toContain("idempotency key conflict");

      fixture.advanceMs(400_000);
      await fixture.supervisor.flushSpoolOnce();
      expect(fixture.uploads.length).toBe(3);
      expect(fixture.supervisor.spool.getStats().degradedReasons).toContain("spool_dead_letters");
    } finally {
      await fixture.cleanup();
    }
  });
});
