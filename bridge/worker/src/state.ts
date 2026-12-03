/**
 * Pure statechart, HMAC authentication, loop guard, routing and retry logic
 * for SLP Event-Bridge. Zero Cloudflare-specific globals so it is directly
 * testable with `node --test`.
 */

export type TaskState =
  | "REGISTERED"
  | "RUNNING"
  | "TURN_ENDED"
  | "DELIVERED"
  | "RETRY_PENDING"
  | "DEAD_LETTER"
  | "ACKED";

export type DeliveryStatus =
  | "PENDING"
  | "SENDING"
  | "DELIVERED"
  | "RETRY_PENDING"
  | "DEAD_LETTER"
  | "SKIPPED_LOOP"
  | "NO_ROUTE";

export type TaskEvent =
  | "register_task"
  | "agent_started"
  | "turn_after"
  | "webhook_200"
  | "webhook_retryable_error"
  | "webhook_nonretryable_error"
  | "retry_exhausted"
  | "bot_ack";

export interface BotWebhookTarget {
  url: string;
  token?: string;
  header?: string;
}

export type BotWebhookMap = Record<string, BotWebhookTarget>;

export interface IncomingTurnEvent {
  event_id: string;
  task_id: string;
  agent_id: string;
  project: string;
  outcome: "completed" | "failed" | "canceled" | string;
  summary: string;
  report_path?: string;
  origin?: string;
  allow_bot_loop?: boolean;
  ts?: number;
}

export const MAX_DELIVERY_ATTEMPTS = 3;
export const REPLAY_WINDOW_SECONDS = 300;
export const MAX_SUMMARY_CHARS = 1200;
export const RETRY_BACKOFF_SECONDS = [60, 300, 900] as const;

const ALLOWED_TRANSITIONS: Record<TaskState, Readonly<Partial<Record<TaskEvent, TaskState>>>> = {
  REGISTERED: {
    register_task: "REGISTERED",
    agent_started: "RUNNING",
    turn_after: "TURN_ENDED",
  },
  RUNNING: {
    turn_after: "TURN_ENDED",
  },
  TURN_ENDED: {
    webhook_200: "DELIVERED",
    webhook_retryable_error: "RETRY_PENDING",
    webhook_nonretryable_error: "DEAD_LETTER",
    retry_exhausted: "DEAD_LETTER",
    turn_after: "TURN_ENDED",
  },
  RETRY_PENDING: {
    webhook_200: "DELIVERED",
    webhook_retryable_error: "RETRY_PENDING",
    webhook_nonretryable_error: "DEAD_LETTER",
    retry_exhausted: "DEAD_LETTER",
    turn_after: "TURN_ENDED",
  },
  DELIVERED: {
    bot_ack: "ACKED",
    turn_after: "TURN_ENDED",
  },
  DEAD_LETTER: {
    turn_after: "TURN_ENDED",
  },
  ACKED: {
    turn_after: "TURN_ENDED",
  },
};

export function transitionTaskState(current: TaskState, event: TaskEvent): TaskState | null {
  const next = ALLOWED_TRANSITIONS[current][event];
  return next ?? null;
}

export function isLoopOrigin(origin: string | undefined, allowBotLoop = false): boolean {
  if (allowBotLoop) return false;
  if (!origin) return false;
  return origin.trim().toLowerCase().startsWith("bot:");
}

export function isProjectAllowed(project: string, allowedCsv: string | undefined): boolean {
  if (!allowedCsv || !allowedCsv.trim()) return true;
  const allowSet = new Set(
    allowedCsv
      .split(",")
      .map((s) => s.trim().toLowerCase())
      .filter(Boolean),
  );
  if (allowSet.size === 0) return true;
  return allowSet.has(project.trim().toLowerCase());
}

/**
 * Invariant 2 (Strict correlation):
 * - If task has an explicit bot_id, route ONLY to that bot_id (never silently leak to another bot).
 * - Only fall back to "default" when no bot_id was registered on the task.
 */
export function resolveWebhookRoute(
  registeredBotId: string | null | undefined,
  webhooks: BotWebhookMap,
): { botId: string; target: BotWebhookTarget } | null {
  if (registeredBotId && registeredBotId.trim()) {
    const id = registeredBotId.trim();
    const target = webhooks[id];
    if (target && target.url) return { botId: id, target };
    return null;
  }
  const def = webhooks["default"];
  if (def && def.url) return { botId: "default", target: def };
  return null;
}

export function computeNextRetry(
  attemptsAfterFailure: number,
  nowSec: number,
): { status: "RETRY_PENDING" | "DEAD_LETTER"; nextRetryAt: number | null } {
  if (attemptsAfterFailure >= MAX_DELIVERY_ATTEMPTS) {
    return { status: "DEAD_LETTER", nextRetryAt: null };
  }
  const idx = Math.min(Math.max(attemptsAfterFailure - 1, 0), RETRY_BACKOFF_SECONDS.length - 1);
  const delay = RETRY_BACKOFF_SECONDS[idx] ?? 900;
  return { status: "RETRY_PENDING", nextRetryAt: nowSec + delay };
}

export function truncateSummary(summary: string, maxChars = MAX_SUMMARY_CHARS): string {
  const clean = (summary || "").replace(/\r\n/g, "\n").trim();
  if (clean.length <= maxChars) return clean;
  return clean.slice(0, Math.max(0, maxChars - 15)).trimEnd() + "\n...[truncated]";
}

/**
 * Invariant 4 (Payload-as-data):
 * Outbound webhook payload is compact (< 2 KB) and explicitly framed as data, never executable commands.
 */
export function buildBotPayload(ev: IncomingTurnEvent, botId: string) {
  return {
    schema: "slp.event.v1",
    payload_type: "data_only_not_command",
    event_id: ev.event_id,
    task_id: ev.task_id,
    agent_id: ev.agent_id,
    project: ev.project,
    bot_id: botId,
    outcome: ev.outcome,
    origin: ev.origin || "user",
    report_path: ev.report_path || "",
    summary: truncateSummary(ev.summary),
    ts: ev.ts ?? Math.floor(Date.now() / 1000),
  };
}

export function timingSafeEqualString(a: string, b: string): boolean {
  if (a.length === 0 || a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) {
    diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  }
  return diff === 0;
}

export function timingSafeEqualHex(a: string, b: string): boolean {
  const x = a.trim().toLowerCase();
  const y = b.trim().toLowerCase();
  if (x.length === 0 || x.length !== y.length) return false;
  let diff = 0;
  for (let i = 0; i < x.length; i++) {
    diff |= x.charCodeAt(i) ^ y.charCodeAt(i);
  }
  return diff === 0;
}

export async function signHmacSha256Hex(secret: string, timestamp: string, rawBody: string): Promise<string> {
  const enc = new TextEncoder();
  const key = await crypto.subtle.importKey(
    "raw",
    enc.encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const sig = await crypto.subtle.sign("HMAC", key, enc.encode(`${timestamp}.${rawBody}`));
  return Array.from(new Uint8Array(sig))
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

export async function verifyHmacRequest(params: {
  secret: string;
  timestampHeader: string | null;
  signatureHeader: string | null;
  rawBody: string;
  nowSec?: number;
  maxSkewSec?: number;
}): Promise<{ ok: true } | { ok: false; reason: string }> {
  const { secret, timestampHeader, signatureHeader, rawBody } = params;
  const nowSec = params.nowSec ?? Math.floor(Date.now() / 1000);
  const maxSkewSec = params.maxSkewSec ?? REPLAY_WINDOW_SECONDS;

  if (!secret) return { ok: false, reason: "server_missing_hmac_secret" };
  if (!timestampHeader || !signatureHeader) return { ok: false, reason: "missing_signature_headers" };

  const ts = Number(timestampHeader);
  if (!Number.isFinite(ts) || Math.abs(nowSec - ts) > maxSkewSec) {
    return { ok: false, reason: "timestamp_out_of_window" };
  }

  const provided = signatureHeader.replace(/^sha256=/i, "").trim();
  const expected = await signHmacSha256Hex(secret, timestampHeader, rawBody);
  if (!timingSafeEqualHex(provided, expected)) {
    return { ok: false, reason: "invalid_signature" };
  }
  return { ok: true };
}
