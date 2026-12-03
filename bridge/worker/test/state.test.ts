import test from "node:test";
import assert from "node:assert/strict";
import {
  buildBotPayload,
  computeNextRetry,
  isLoopOrigin,
  isProjectAllowed,
  MAX_DELIVERY_ATTEMPTS,
  resolveWebhookRoute,
  signHmacSha256Hex,
  timingSafeEqualString,
  transitionTaskState,
  truncateSummary,
  verifyHmacRequest,
} from "../src/state.ts";

test("statechart allows valid lifecycle transitions and rejects forbidden ones", () => {
  assert.equal(transitionTaskState("REGISTERED", "agent_started"), "RUNNING");
  assert.equal(transitionTaskState("RUNNING", "turn_after"), "TURN_ENDED");
  assert.equal(transitionTaskState("TURN_ENDED", "webhook_200"), "DELIVERED");
  assert.equal(transitionTaskState("DELIVERED", "bot_ack"), "ACKED");
  assert.equal(transitionTaskState("TURN_ENDED", "webhook_retryable_error"), "RETRY_PENDING");
  assert.equal(transitionTaskState("RETRY_PENDING", "retry_exhausted"), "DEAD_LETTER");
  assert.equal(transitionTaskState("TURN_ENDED", "webhook_nonretryable_error"), "DEAD_LETTER");
  assert.equal(transitionTaskState("RETRY_PENDING", "turn_after"), "TURN_ENDED");
  assert.equal(transitionTaskState("ACKED", "turn_after"), "TURN_ENDED");

  // Forbidden transitions must return null
  assert.equal(transitionTaskState("REGISTERED", "bot_ack"), null);
  assert.equal(transitionTaskState("RUNNING", "webhook_200"), null);
  assert.equal(transitionTaskState("ACKED", "webhook_retryable_error"), null);
});

test("HMAC verification accepts valid signature and rejects tampering or replay", async () => {
  const secret = "test-shared-secret";
  const body = JSON.stringify({ event_id: "ev-1", task_id: "T1" });
  const now = 1_800_000_000;
  const ts = String(now);
  const sig = await signHmacSha256Hex(secret, ts, body);

  assert.deepEqual(
    await verifyHmacRequest({ secret, timestampHeader: ts, signatureHeader: `sha256=${sig}`, rawBody: body, nowSec: now }),
    { ok: true },
  );

  // Tampered body
  const tampered = await verifyHmacRequest({
    secret,
    timestampHeader: ts,
    signatureHeader: `sha256=${sig}`,
    rawBody: body + " ",
    nowSec: now,
  });
  assert.equal(tampered.ok, false);
  if (!tampered.ok) assert.equal(tampered.reason, "invalid_signature");

  // Expired timestamp (replay attack)
  const replayed = await verifyHmacRequest({
    secret,
    timestampHeader: String(now - 600),
    signatureHeader: `sha256=${sig}`,
    rawBody: body,
    nowSec: now,
  });
  assert.equal(replayed.ok, false);
  if (!replayed.ok) assert.equal(replayed.reason, "timestamp_out_of_window");
});

test("loop guard blocks bot:* origins unless explicitly allowed", () => {
  assert.equal(isLoopOrigin("bot:grok-main"), true);
  assert.equal(isLoopOrigin("BOT:telegram"), true);
  assert.equal(isLoopOrigin("bot:grok-main", true), false);
  assert.equal(isLoopOrigin("user"), false);
  assert.equal(isLoopOrigin("lead"), false);
  assert.equal(isLoopOrigin(undefined), false);
});

test("strict correlation never routes an unknown registered bot_id to default", () => {
  const webhooks = {
    "grok-code": { url: "https://example.invalid/code", token: "k1" },
    default: { url: "https://example.invalid/default", token: "k0" },
  };
  assert.equal(resolveWebhookRoute("grok-code", webhooks)?.botId, "grok-code");
  assert.equal(resolveWebhookRoute("missing-bot", webhooks), null);
  assert.equal(resolveWebhookRoute(null, webhooks)?.botId, "default");
  assert.equal(resolveWebhookRoute(undefined, { "grok-code": webhooks["grok-code"] }), null);
});

test("retry backoff is strictly bounded by MAX_DELIVERY_ATTEMPTS", () => {
  const now = 1_800_000_000;
  const r1 = computeNextRetry(1, now);
  assert.equal(r1.status, "RETRY_PENDING");
  assert.equal(r1.nextRetryAt, now + 60);

  const r2 = computeNextRetry(2, now);
  assert.equal(r2.status, "RETRY_PENDING");
  assert.equal(r2.nextRetryAt, now + 300);

  const r3 = computeNextRetry(MAX_DELIVERY_ATTEMPTS, now);
  assert.equal(r3.status, "DEAD_LETTER");
  assert.equal(r3.nextRetryAt, null);
});

test("outbound payload enforces data-only framing and size cap", () => {
  const longText = "A".repeat(5000);
  const payload = buildBotPayload(
    {
      event_id: "ev-9",
      task_id: "T9",
      agent_id: "ag-9",
      project: "my-app",
      outcome: "completed",
      summary: longText,
    },
    "grok-code",
  );
  assert.equal(payload.payload_type, "data_only_not_command");
  assert.ok(payload.summary.length <= 1200);
  assert.ok(JSON.stringify(payload).length < 2048);
  assert.equal(truncateSummary("short"), "short");
});

test("project allowlist enforces explicit list when set and allows all when empty", () => {
  assert.equal(isProjectAllowed("my-app", undefined), true);
  assert.equal(isProjectAllowed("my-app", ""), true);
  assert.equal(isProjectAllowed("my-app", "my-app, my-api"), true);
  assert.equal(isProjectAllowed("secret-proj", "my-app, my-api"), false);
});

test("bearer-token comparison remains case-sensitive", () => {
  assert.equal(timingSafeEqualString("Abc123", "Abc123"), true);
  assert.equal(timingSafeEqualString("Abc123", "abc123"), false);
  assert.equal(timingSafeEqualString("Abc123", "Abc124"), false);
});
