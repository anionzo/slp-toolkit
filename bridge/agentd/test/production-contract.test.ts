import { describe, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { CloudClient } from "../cloudClient.ts";
import { DeliveryEngine } from "../delivery.ts";
import { ProcessAdapter } from "../processAdapter.ts";
import { SlpFileWatcher } from "../slpFileWatcher.ts";
import { DurableSpool } from "../spool.ts";
import type { HubIdentity, InboxMessage, ReportUploadPayload } from "../types.ts";

const HUB: HubIdentity = {
  hubId: "cccccccc-cccc-4ccc-8ccc-cccccccccccc",
  name: "contract-hub",
  host: "contract-host",
  os: "linux",
};

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

type JsonObject = Record<string, unknown>;

type Validation = (body: JsonObject) => string[];

function isRecord(value: unknown): value is JsonObject {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function keyErrors(body: JsonObject, allowed: readonly string[]): string[] {
  return Object.keys(body)
    .filter((key) => !allowed.includes(key))
    .map((key) => `unsupported property ${key}`);
}

function stringErrors(
  body: JsonObject,
  key: string,
  rule: { required?: boolean; min?: number; max: number; uuid?: boolean; oneOf?: readonly string[] },
): string[] {
  const value = body[key];
  if (value === undefined) return rule.required ? [`${key} is required`] : [];
  if (typeof value !== "string") return [`${key} must be a string`];
  if (rule.min !== undefined && value.length < rule.min) return [`${key} is too short`];
  if (value.length > rule.max) return [`${key} is too long`];
  if (rule.uuid && !UUID_RE.test(value)) return [`${key} must be a uuid`];
  if (rule.oneOf && !rule.oneOf.includes(value)) return [`${key} has an unsupported value`];
  return [];
}

function integerErrors(
  body: JsonObject,
  key: string,
  rule: { required?: boolean; min: number; max: number },
): string[] {
  const value = body[key];
  if (value === undefined) return rule.required ? [`${key} is required`] : [];
  if (typeof value !== "number" || !Number.isInteger(value)) return [`${key} must be an integer`];
  if (value < rule.min || value > rule.max) return [`${key} is out of range`];
  return [];
}

function booleanErrors(body: JsonObject, key: string): string[] {
  const value = body[key];
  if (value === undefined) return [];
  return typeof value === "boolean" ? [] : [`${key} must be a boolean`];
}

function validateStructuredPayload(value: unknown): string[] {
  if (!isRecord(value)) return ["structuredPayload must be an object"];
  const errors = keyErrors(value, [
    "acceptanceCriteria",
    "candidateSha",
    "reportPath",
    "issueId",
    "issueKey",
    "conflictId",
    "decisionId",
    "taskRef",
    "metadata",
  ]);
  errors.push(...stringErrors(value, "candidateSha", { max: 64 }));
  errors.push(...stringErrors(value, "reportPath", { max: 1000 }));
  errors.push(...integerErrors(value, "issueId", { min: 1, max: Number.MAX_SAFE_INTEGER }));
  errors.push(...stringErrors(value, "issueKey", { max: 64 }));
  errors.push(...stringErrors(value, "conflictId", { max: 128 }));
  errors.push(...stringErrors(value, "decisionId", { max: 128 }));
  errors.push(...stringErrors(value, "taskRef", { max: 500 }));
  if (value.acceptanceCriteria !== undefined) {
    if (
      !Array.isArray(value.acceptanceCriteria) ||
      value.acceptanceCriteria.length > 50 ||
      value.acceptanceCriteria.some((item) => typeof item !== "string" || item.length > 500)
    ) {
      errors.push("acceptanceCriteria must be an array of strings");
    }
  }
  if (value.metadata !== undefined && !isRecord(value.metadata)) {
    errors.push("metadata must be an object");
  }
  return errors;
}

function validateOrigin(value: unknown): string[] {
  if (!isRecord(value)) return ["origin must be an object"];
  const errors = keyErrors(value, ["source", "machine", "hubId", "agentId", "taskRef", "reportPath"]);
  errors.push(...stringErrors(value, "source", { max: 100 }));
  errors.push(...stringErrors(value, "machine", { max: 200 }));
  errors.push(...stringErrors(value, "hubId", { max: 200, uuid: true }));
  errors.push(...stringErrors(value, "agentId", { max: 2000 }));
  errors.push(...stringErrors(value, "taskRef", { max: 500 }));
  errors.push(...stringErrors(value, "reportPath", { max: 1000 }));
  return errors;
}

function validateSendMessageBody(body: JsonObject): string[] {
  const errors = keyErrors(body, [
    "projectKey",
    "threadId",
    "recipientType",
    "recipientId",
    "kind",
    "reportKind",
    "subject",
    "body",
    "structuredPayload",
    "priority",
    "ttlPolicy",
    "maxAttempts",
    "idempotencyKey",
    "origin",
  ]);
  errors.push(...stringErrors(body, "projectKey", { min: 1, max: 200 }));
  errors.push(...stringErrors(body, "threadId", { min: 1, max: 200 }));
  errors.push(...stringErrors(body, "recipientType", { required: true, max: 20, oneOf: ["user", "hub", "project", "session"] }));
  errors.push(...stringErrors(body, "recipientId", { required: true, min: 1, max: 2000 }));
  errors.push(...stringErrors(body, "kind", { required: true, max: 30, oneOf: ["dispatch", "assignment", "feedback", "question", "report", "decision_request", "warning", "control"] }));
  errors.push(...stringErrors(body, "reportKind", { max: 20, oneOf: ["RESULT", "CHALLENGE", "DECISION_REQUEST", "BLOCKED"] }));
  errors.push(...stringErrors(body, "subject", { required: true, min: 1, max: 500 }));
  errors.push(...stringErrors(body, "body", { required: true, min: 1, max: 262_144 }));
  errors.push(...stringErrors(body, "priority", { max: 10, oneOf: ["low", "normal", "high", "urgent"] }));
  errors.push(...stringErrors(body, "ttlPolicy", { max: 10, oneOf: ["1h", "24h", "7d", "none"] }));
  errors.push(...integerErrors(body, "maxAttempts", { min: 1, max: 10 }));
  errors.push(...stringErrors(body, "idempotencyKey", { required: true, min: 1, max: 256 }));
  if (body.structuredPayload !== undefined) errors.push(...validateStructuredPayload(body.structuredPayload));
  if (body.origin !== undefined) errors.push(...validateOrigin(body.origin));
  return errors;
}

function validateDeliveryLeaseBody(body: JsonObject): string[] {
  const errors = keyErrors(body, ["hubId", "leaseOwner", "limit", "leaseTtlSeconds"]);
  errors.push(...stringErrors(body, "hubId", { required: true, max: 200, uuid: true }));
  errors.push(...stringErrors(body, "leaseOwner", { min: 1, max: 256 }));
  errors.push(...integerErrors(body, "limit", { min: 1, max: 20 }));
  errors.push(...integerErrors(body, "leaseTtlSeconds", { min: 10, max: 600 }));
  return errors;
}

function validateLeaseOperationBody(body: JsonObject, extraKeys: readonly string[] = []): string[] {
  const errors = keyErrors(body, ["hubId", "messageId", "leaseOwner", "leaseToken", ...extraKeys]);
  errors.push(...stringErrors(body, "hubId", { required: true, max: 200, uuid: true }));
  errors.push(...stringErrors(body, "messageId", { required: true, max: 200, uuid: true }));
  errors.push(...stringErrors(body, "leaseOwner", { required: true, min: 1, max: 256 }));
  errors.push(...stringErrors(body, "leaseToken", { required: true, min: 1, max: 256 }));
  return errors;
}

function validateDeliveryReleaseBody(body: JsonObject): string[] {
  const errors = validateLeaseOperationBody(body, [
    "permanent",
    "errorCode",
    "errorMessage",
    "failureReason",
    "retryAfterSeconds",
  ]);
  errors.push(...booleanErrors(body, "permanent"));
  errors.push(...stringErrors(body, "errorCode", { max: 100 }));
  errors.push(...stringErrors(body, "errorMessage", { max: 1000 }));
  errors.push(...stringErrors(body, "failureReason", { max: 200 }));
  errors.push(...integerErrors(body, "retryAfterSeconds", { min: 0, max: 3600 }));
  return errors;
}

function makeTempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function validReport(): string {
  return [
    "# Báo cáo peer-contract — itsaplan-private — ITSAP-21",
    "Loại: RESULT",
    "",
    "## 1. Kết quả",
    "Contract aligned.",
    "## 2. Candidate",
    "base SHA: 2e1ac1c · candidate SHA: abc1234 · branch: itsap-21-agentd-contract · worktree: /tmp/wt",
    "## 3. Phạm vi đã đụng",
    "bridge/agentd/",
    "## 4. Đã kiểm chứng",
    "bun test pass",
    "## 5. Chưa rõ / rủi ro",
    "Không có.",
    "## 6. Bàn giao",
    "Sẵn sàng.",
    "",
  ].join("\n");
}

function startStrictMock(queue: InboxMessage[]) {
  const seen = {
    messages: [] as JsonObject[],
    lease: [] as JsonObject[],
    begin: [] as JsonObject[],
    ack: [] as JsonObject[],
    release: [] as JsonObject[],
  };
  const validators: Record<string, Validation> = {
    messages: validateSendMessageBody,
    lease: validateDeliveryLeaseBody,
    begin: (body) => validateLeaseOperationBody(body),
    ack: (body) => validateLeaseOperationBody(body),
    release: validateDeliveryReleaseBody,
  };

  const server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    async fetch(req) {
      const url = new URL(req.url);
      const parsed: unknown = await req.json().catch(() => null);
      if (!isRecord(parsed)) {
        return Response.json({ error: "Invalid request body" }, { status: 400 });
      }

      const endpoint = url.pathname.endsWith("/slp/inbox/messages")
        ? "messages"
        : url.pathname.endsWith("/delivery/lease")
          ? "lease"
          : url.pathname.endsWith("/delivery/begin")
            ? "begin"
            : url.pathname.endsWith("/delivery/ack")
              ? "ack"
              : url.pathname.endsWith("/delivery/release")
                ? "release"
                : "";
      if (!endpoint) return Response.json({ error: "not found" }, { status: 404 });

      const errors = validators[endpoint](parsed);
      if (errors.length > 0) {
        return Response.json({ error: `Invalid request body: ${errors.join("; ")}` }, { status: 400 });
      }
      seen[endpoint].push(parsed);

      if (endpoint === "messages") {
        return Response.json({ id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa" }, { status: 201 });
      }
      if (endpoint === "lease") {
        const out = queue;
        queue = [];
        return Response.json({ items: out });
      }
      if (endpoint === "begin") return Response.json({ id: parsed.messageId, state: "delivering" });
      if (endpoint === "ack") return Response.json({ id: parsed.messageId, state: "delivered" });
      return Response.json({ id: parsed.messageId, state: parsed.permanent ? "failed" : "queued" });
    },
  });

  return { server, seen };
}

async function postJson(port: number, route: string, body: JsonObject): Promise<Response> {
  return fetch(`http://127.0.0.1:${port}${route}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
}

describe("production SLP inbox contract", () => {
  test("strict production-shaped mock accepts a captured report upload and preserves metadata", async () => {
    const home = makeTempDir("slp-contract-report-");
    const project = "itsaplan-private";
    const projectDir = path.join(home, "projects", project);
    const inboxDir = path.join(projectDir, "inbox");
    fs.mkdirSync(inboxDir, { recursive: true });
    const reportPath = path.join(inboxDir, "peer-contract-report.md");
    fs.writeFileSync(reportPath, validReport(), "utf8");
    fs.writeFileSync(
      path.join(projectDir, "sessions.jsonl"),
      JSON.stringify({
        ts: "2026-12-09T08:00:00.000Z",
        event: "created",
        agentId: "agent-peer-contract",
        hubId: HUB.hubId,
        project,
        role: "peer",
        name: "peer-contract",
        task: "ITSAP-21",
        report: reportPath,
        issueKey: "ITSAP-21",
        issueId: 21,
        parentId: "lead-contract",
        status: "running",
      }) + "\n",
      "utf8",
    );

    const spool = new DurableSpool({ dbPath: path.join(home, "agentd", "spool.db") });
    const { server, seen } = startStrictMock([]);
    try {
      const watcher = new SlpFileWatcher({
        slpHome: home,
        spool,
        hub: HUB,
        sendPaths: true,
        enableFsWatch: false,
      });
      expect(watcher.sweep().reportsCaptured).toBe(1);
      const rows = spool.claimReadyEvents("report_upload", 1);
      expect(rows.length).toBe(1);
      const payload = JSON.parse(rows[0].payloadJson) as ReportUploadPayload;

      expect(validateSendMessageBody(payload as unknown as JsonObject)).toEqual([]);
      expect(payload.origin.agentId).toBe("agent-peer-contract");
      expect(payload.structuredPayload.issueKey).toBe("ITSAP-21");
      expect(payload.structuredPayload.issueId).toBe(21);
      expect(payload.structuredPayload.candidateSha).toBe("abc1234");
      const metadata = payload.structuredPayload.metadata!;
      expect(/^[0-9a-f]{64}$/.test(String(metadata.fileSha256))).toBe(true);
      expect(metadata.fileSize).toBeGreaterThan(0);
      expect(metadata.baseSha).toBe("2e1ac1c");
      expect(metadata.branch).toBe("itsap-21-agentd-contract");
      expect(metadata.role).toBe("peer");
      expect(metadata.agentName).toBe("peer-contract");

      const client = new CloudClient({
        apiUrl: `http://127.0.0.1:${server.port}`,
        teamId: "4",
        hubId: HUB.hubId,
        apiKey: "itsap_contract_test_key",
      });
      const uploaded = await client.uploadReportMessage(payload);
      expect(uploaded.ok).toBe(true);
      expect(uploaded.status).toBe(201);
      expect(seen.messages.length).toBe(1);
      expect(seen.messages[0]).toEqual(payload as unknown as JsonObject);

      const legacy = structuredClone(payload) as ReportUploadPayload & JsonObject;
      const legacyOrigin = legacy.origin as unknown as JsonObject;
      legacyOrigin.project = project;
      legacyOrigin.fileSha256 = metadata.fileSha256;
      legacyOrigin.fileSize = metadata.fileSize;
      const legacyStructured = legacy.structuredPayload as unknown as JsonObject;
      legacyStructured.reportKind = payload.reportKind;
      legacyStructured.baseSha = metadata.baseSha;
      legacyStructured.branch = metadata.branch;
      legacyStructured.agentId = payload.origin.agentId;
      const rejected = await postJson(
        server.port,
        "/teams/4/slp/inbox/messages",
        legacy as unknown as JsonObject,
      );
      expect(rejected.status).toBe(400);
      expect(await rejected.text()).toContain("unsupported property");
    } finally {
      server.stop(true);
      spool.close();
      fs.rmSync(home, { recursive: true, force: true });
    }
  });

  test("legacy persisted report_upload rows are sanitized before upload without changing idempotency", async () => {
    const home = makeTempDir("slp-contract-legacy-report-");
    const spool = new DurableSpool({ dbPath: path.join(home, "agentd", "spool.db") });
    const legacyPayload = {
      recipientType: "session",
      recipientId: "lead-contract",
      kind: "report",
      reportKind: "RESULT",
      projectKey: "itsaplan-private",
      subject: "Legacy report",
      body: "# Báo cáo legacy\nLoại: RESULT",
      idempotencyKey: "report:legacy-spool-row",
      origin: {
        source: "agentd_file_capture",
        hubId: HUB.hubId,
        project: "itsaplan-private",
        role: "peer",
        agentId: "agent-legacy-1",
        agentName: "peer-legacy",
        reportPath: "projects/itsaplan-private/inbox/peer-legacy-report.md",
        fileSha256: "a".repeat(64),
        fileSize: 1234,
      },
      structuredPayload: {
        reportPath: "projects/itsaplan-private/inbox/peer-legacy-report.md",
        reportKind: "RESULT",
        candidateSha: "abc1234",
        baseSha: "2e1ac1c",
        branch: "itsap-21-agentd-contract",
        issueKey: "ITSAP-21",
        issueId: 21,
        agentId: "agent-legacy-1",
      },
    };
    spool.enqueueReportWithUploadRecord(
      {
        dedupKey: "legacy-spool-row",
        path: "projects/itsaplan-private/inbox/peer-legacy-report.md",
        size: 1234,
        sha256: "a".repeat(64),
      },
      {
        kind: "report_upload",
        dedupKey: "report:legacy-spool-row",
        payload: legacyPayload,
        priority: 3,
      },
    );

    const { server, seen } = startStrictMock([]);
    try {
      expect(spool.hasReportUpload("legacy-spool-row")).toBe(true);
      const rows = spool.claimReadyEvents("report_upload", 1);
      expect(rows.length).toBe(1);
      expect(rows[0].dedupKey).toBe("report:legacy-spool-row");
      expect(rows[0].payloadJson).toContain('"project":"itsaplan-private"');

      const client = new CloudClient({
        apiUrl: `http://127.0.0.1:${server.port}`,
        teamId: "4",
        hubId: HUB.hubId,
        apiKey: "itsap_contract_test_key",
      });
      const persisted = JSON.parse(rows[0].payloadJson) as ReportUploadPayload;
      const uploaded = await client.uploadReportMessage(persisted);
      expect(uploaded.ok).toBe(true);
      expect(seen.messages.length).toBe(1);

      const sent = seen.messages[0];
      expect(validateSendMessageBody(sent)).toEqual([]);
      expect(sent.idempotencyKey).toBe("report:legacy-spool-row");
      const sentOrigin = sent.origin as JsonObject;
      expect(Object.keys(sentOrigin).sort()).toEqual(["agentId", "hubId", "reportPath", "source"].sort());
      expect(sentOrigin.agentId).toBe("agent-legacy-1");
      const sentStructured = sent.structuredPayload as JsonObject;
      expect("reportKind" in sentStructured).toBe(false);
      expect("baseSha" in sentStructured).toBe(false);
      expect("branch" in sentStructured).toBe(false);
      expect("agentId" in sentStructured).toBe(false);
      const metadata = sentStructured.metadata as JsonObject;
      expect(metadata.project).toBe("itsaplan-private");
      expect(metadata.role).toBe("peer");
      expect(metadata.agentName).toBe("peer-legacy");
      expect(metadata.fileSha256).toBe("a".repeat(64));
      expect(metadata.fileSize).toBe(1234);
      expect(metadata.baseSha).toBe("2e1ac1c");
      expect(metadata.branch).toBe("itsap-21-agentd-contract");
      expect(sentStructured.candidateSha).toBe("abc1234");
      expect(sentStructured.issueKey).toBe("ITSAP-21");
      expect(sentStructured.issueId).toBe(21);
      expect(spool.hasReportUpload("legacy-spool-row")).toBe(true);
    } finally {
      server.stop(true);
      spool.close();
      fs.rmSync(home, { recursive: true, force: true });
    }
  });

  test("strict production-shaped mock accepts lease/begin/ack/release with one stable leaseOwner", async () => {
    const home = makeTempDir("slp-contract-delivery-");
    const spool = new DurableSpool({ dbPath: path.join(home, "agentd", "spool.db") });
    const ackMessage = "11111111-1111-4111-8111-111111111111";
    const releaseMessage = "22222222-2222-4222-8222-222222222222";
    const queue: InboxMessage[] = [
      {
        id: ackMessage,
        recipientType: "session",
        recipientId: "agent-online",
        kind: "assignment",
        body: "Start work",
        leaseToken: "lease-ack",
        createdAt: "2026-12-09T08:00:00.000Z",
      },
      {
        id: releaseMessage,
        recipientType: "hub",
        recipientId: HUB.hubId,
        kind: "warning",
        body: "Unsupported locally",
        leaseToken: "lease-release",
        createdAt: "2026-12-09T08:00:01.000Z",
      },
    ];
    const { server, seen } = startStrictMock(queue);
    const client = new CloudClient({
      apiUrl: `http://127.0.0.1:${server.port}`,
      teamId: "4",
      hubId: HUB.hubId,
      apiKey: "itsap_contract_test_key",
      knownSecrets: ["customReleaseSecret12345"],
    });
    const adapter = new ProcessAdapter({
      slpHome: home,
      paseoBin: "paseo",
      spawnRunner: async () => ({ exitCode: 0, stdout: "sent", stderr: "" }),
    });
    const engine = new DeliveryEngine({
      slpHome: home,
      spool,
      cloudClient: client,
      processAdapter: adapter,
    });

    try {
      const result = await engine.drainOnce();
      expect(result.errors).toBe(0);
      expect(result.acked).toBe(1);
      expect(result.releasedPermanent).toBe(1);

      const owner = `agentd:${HUB.hubId}`;
      expect(seen.lease.length).toBe(1);
      expect(seen.begin.length).toBe(2);
      expect(seen.ack.length).toBe(1);
      expect(seen.release.length).toBe(1);
      for (const body of [...seen.lease, ...seen.begin, ...seen.ack, ...seen.release]) {
        expect(body.leaseOwner).toBe(owner);
      }
      expect(Object.keys(seen.lease[0]).sort()).toEqual(["hubId", "leaseOwner", "leaseTtlSeconds", "limit"].sort());
      expect(seen.lease[0].leaseTtlSeconds).toBe(120);
      expect("leaseSeconds" in seen.lease[0]).toBe(false);
      expect(Object.keys(seen.ack[0]).sort()).toEqual(["hubId", "leaseOwner", "leaseToken", "messageId"].sort());
      expect("duplicate" in seen.ack[0]).toBe(false);
      expect("spawnedAgentId" in seen.ack[0]).toBe(false);

      const release = seen.release[0];
      expect("reason" in release).toBe(false);
      expect(release.permanent).toBe(true);
      expect(release.errorMessage).toBe("unsupported_recipient_or_kind");
      expect(release.errorCode).toBe("unsupported_recipient_or_kind");
      expect(release.failureReason).toBe("unsupported_recipient_or_kind");

      const manualMessage = "33333333-3333-4333-8333-333333333333";
      const manual = await client.releaseDelivery({
        messageId: manualMessage,
        leaseToken: "lease-manual",
        permanent: false,
        errorMessage: "paseo failed token customReleaseSecret12345",
        errorCode: "paseo_spawn_error",
        failureReason: "paseo_spawn_error",
      });
      expect(manual.ok).toBe(true);
      const redacted = seen.release[1];
      expect(redacted.errorMessage).not.toContain("customReleaseSecret12345");
      expect(redacted.errorMessage).toContain("[REDACTED]");
      expect(redacted.errorCode).toBe("paseo_spawn_error");
    } finally {
      server.stop(true);
      spool.close();
      fs.rmSync(home, { recursive: true, force: true });
    }
  });

  test("strict mock rejects the pre-fix delivery shapes loudly", async () => {
    const { server } = startStrictMock([]);
    try {
      const base = `/teams/4/slp/inbox/delivery`;
      const lease = await postJson(server.port, `${base}/lease`, {
        hubId: HUB.hubId,
        limit: 1,
        leaseSeconds: 120,
      });
      expect(lease.status).toBe(400);
      expect(await lease.text()).toContain("leaseSeconds");

      const messageId = "44444444-4444-4444-8444-444444444444";
      const begin = await postJson(server.port, `${base}/begin`, {
        hubId: HUB.hubId,
        messageId,
        leaseToken: "lease-1",
      });
      expect(begin.status).toBe(400);
      expect(await begin.text()).toContain("leaseOwner is required");

      const ack = await postJson(server.port, `${base}/ack`, {
        hubId: HUB.hubId,
        messageId,
        leaseOwner: `agentd:${HUB.hubId}`,
        leaseToken: "lease-1",
        duplicate: true,
      });
      expect(ack.status).toBe(400);
      expect(await ack.text()).toContain("duplicate");

      const release = await postJson(server.port, `${base}/release`, {
        hubId: HUB.hubId,
        messageId,
        leaseOwner: `agentd:${HUB.hubId}`,
        leaseToken: "lease-1",
        permanent: true,
        reason: "agent_not_found",
      });
      expect(release.status).toBe(400);
      expect(await release.text()).toContain("reason");
    } finally {
      server.stop(true);
    }
  });
});
