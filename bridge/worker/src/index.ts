import {
  buildBotPayload,
  computeNextRetry,
  isLoopOrigin,
  isProjectAllowed,
  MAX_DELIVERY_ATTEMPTS,
  resolveWebhookRoute,
  timingSafeEqualHex,
  timingSafeEqualString,
  transitionTaskState,
  truncateSummary,
  verifyHmacRequest,
  type BotWebhookMap,
  type IncomingTurnEvent,
  type TaskEvent,
  type TaskState,
} from "./state.ts";

export interface Env {
  DB: D1Database;
  SLP_HMAC_SECRET: string;
  BRIDGE_API_TOKEN: string;
  BOT_WEBHOOKS_JSON: string;
  ALLOWED_PROJECTS?: string;
}

interface TaskRow {
  task_id: string;
  agent_id: string | null;
  project: string;
  bot_id: string;
  origin: string;
  state: TaskState;
  current_event_id: string | null;
  updated_at: number;
}

interface EventRow {
  event_id: string;
  task_id: string;
  agent_id: string;
  project: string;
  outcome: string;
  summary: string;
  report_path: string;
  origin: string;
  bot_id: string;
  delivery_status: string;
  attempts: number;
  created_at: number;
  claimed_at: number | null;
}

const OUTBOUND_TIMEOUT_MS = 8000;
const STALE_PENDING_SECONDS = 600;
const MAX_ID_CHARS = 240;

function json(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "content-type": "application/json; charset=utf-8" },
  });
}

function parseWebhooks(raw: string | undefined): BotWebhookMap {
  if (!raw || !raw.trim()) return {};
  try {
    const parsed = JSON.parse(raw) as BotWebhookMap;
    return Object.fromEntries(
      Object.entries(parsed).filter(([, target]) => target && typeof target.url === "string" && target.url.length > 0),
    );
  } catch {
    return {};
  }
}

function isValidId(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0 && value.length <= MAX_ID_CHARS;
}

function verifyBearer(req: Request, expectedToken: string | undefined): boolean {
  if (!expectedToken) return false;
  const auth = req.headers.get("authorization") || "";
  if (!auth.toLowerCase().startsWith("bearer ")) return false;
  const provided = auth.slice(7).trim();
  return timingSafeEqualString(provided, expectedToken);
}

async function readResponseSnippet(resp: Response, maxChars = 200): Promise<string> {
  if (!resp.body) return "";
  const reader = resp.body.getReader();
  const decoder = new TextDecoder();
  let out = "";
  try {
    while (out.length < maxChars) {
      const { done, value } = await reader.read();
      if (done) break;
      out += decoder.decode(value, { stream: true });
    }
    out += decoder.decode();
  } catch {
    return out.slice(0, maxChars);
  } finally {
    await reader.cancel().catch(() => undefined);
  }
  return out.slice(0, maxChars);
}

async function transitionCurrentTask(
  env: Env,
  project: string,
  taskId: string,
  eventId: string,
  event: TaskEvent,
): Promise<void> {
  const task = await env.DB.prepare(
    `SELECT state FROM tasks WHERE project = ? AND task_id = ? AND current_event_id = ?`,
  )
    .bind(project, taskId, eventId)
    .first<Pick<TaskRow, "state">>();
  if (!task) return;

  const nextState = transitionTaskState(task.state, event);
  if (!nextState) {
    console.warn(`invalid task transition: state=${task.state} event=${event} task=${project}/${taskId}`);
    return;
  }
  const updateRes = await env.DB.prepare(
    `UPDATE tasks SET state = ?, updated_at = ?
     WHERE project = ? AND task_id = ? AND current_event_id = ? AND state = ?`,
  )
    .bind(nextState, Math.floor(Date.now() / 1000), project, taskId, eventId, task.state)
    .run();
  if (!updateRes.meta.changes) {
    console.warn(`skipped stale task transition: state=${task.state} event=${event} task=${project}/${taskId}`);
  }
}

async function deliverToBot(
  env: Env,
  ev: IncomingTurnEvent,
  botId: string,
  targetUrl: string,
  targetToken: string | undefined,
  targetHeader: string | undefined,
  currentAttempts: number,
): Promise<{ status: "DELIVERED" | "RETRY_PENDING" | "DEAD_LETTER"; httpStatus?: number; error?: string }> {
  const nowSec = Math.floor(Date.now() / 1000);
  const payload = buildBotPayload(ev, botId);
  const headers: Record<string, string> = {
    "content-type": "application/json; charset=utf-8",
    "x-slp-event-id": ev.event_id,
    "x-slp-task-id": ev.task_id,
  };
  if (targetToken) {
    const hdr = (targetHeader || "Authorization").trim();
    headers[hdr] = hdr.toLowerCase() === "authorization" ? `Bearer ${targetToken}` : targetToken;
  }

  let ok = false;
  let httpStatus = 0;
  let errMsg = "";
  try {
    const resp = await fetch(targetUrl, {
      method: "POST",
      headers,
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(OUTBOUND_TIMEOUT_MS),
    });
    httpStatus = resp.status;
    ok = resp.ok;
    if (!ok) {
      const txt = await readResponseSnippet(resp);
      errMsg = `HTTP ${resp.status}: ${txt}`;
    }
  } catch (e) {
    errMsg = e instanceof Error ? e.message : String(e);
  }

  const nextAttempts = currentAttempts + 1;
  if (ok) {
    await env.DB.prepare(
      `UPDATE events SET delivery_status = 'DELIVERED', attempts = ?, delivered_at = ?, next_retry_at = NULL, claimed_at = NULL, last_error = '' WHERE event_id = ?`,
    )
      .bind(nextAttempts, nowSec, ev.event_id)
      .run();
    await transitionCurrentTask(env, ev.project, ev.task_id, ev.event_id, "webhook_200");
    return { status: "DELIVERED", httpStatus };
  }

  // 4xx ngoài 429 (vd. 400/401/403/404) là lỗi cấu hình/key, không retry vô ích
  const isRetryable = httpStatus === 0 || httpStatus === 429 || httpStatus >= 500;
  const retryPlan = isRetryable
    ? computeNextRetry(nextAttempts, nowSec)
    : { status: "DEAD_LETTER" as const, nextRetryAt: null };

  await env.DB.prepare(
    `UPDATE events SET delivery_status = ?, attempts = ?, next_retry_at = ?, claimed_at = NULL, last_error = ? WHERE event_id = ?`,
  )
    .bind(retryPlan.status, nextAttempts, retryPlan.nextRetryAt, errMsg, ev.event_id)
    .run();

  const taskEvent: TaskEvent = retryPlan.status === "RETRY_PENDING"
    ? "webhook_retryable_error"
    : isRetryable
      ? "retry_exhausted"
      : "webhook_nonretryable_error";
  await transitionCurrentTask(env, ev.project, ev.task_id, ev.event_id, taskEvent);

  return { status: retryPlan.status, httpStatus, error: errMsg };
}

async function handleRegisterTask(req: Request, env: Env): Promise<Response> {
  if (!verifyBearer(req, env.BRIDGE_API_TOKEN)) {
    return json({ ok: false, error: "unauthorized" }, 401);
  }
  const body = (await req.json().catch(() => null)) as Partial<{
    task_id: unknown;
    agent_id: unknown;
    project: unknown;
    bot_id: unknown;
    origin: unknown;
  }> | null;
  if (!body || !isValidId(body.task_id) || !isValidId(body.project) || !isValidId(body.bot_id)) {
    return json({ ok: false, error: "valid task_id, project, and bot_id are required" }, 400);
  }
  if (body.agent_id !== undefined && body.agent_id !== null && !isValidId(body.agent_id)) {
    return json({ ok: false, error: "invalid agent_id" }, 400);
  }
  if (body.origin !== undefined && body.origin !== null && !isValidId(body.origin)) {
    return json({ ok: false, error: "invalid origin" }, 400);
  }
  if (!isProjectAllowed(body.project, env.ALLOWED_PROJECTS)) {
    return json({ ok: false, error: "project_not_allowed" }, 403);
  }
  const nowSec = Math.floor(Date.now() / 1000);
  const state: TaskState = body.agent_id ? "RUNNING" : "REGISTERED";

  const insertRes = await env.DB.prepare(
    `INSERT INTO tasks (project, task_id, agent_id, bot_id, origin, state, current_event_id, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, NULL, ?)
     ON CONFLICT(project, task_id) DO UPDATE SET
       agent_id = COALESCE(excluded.agent_id, tasks.agent_id),
       origin = excluded.origin,
       state = excluded.state,
       current_event_id = NULL,
       updated_at = excluded.updated_at
     WHERE tasks.bot_id = excluded.bot_id`,
  )
    .bind(body.project, body.task_id, body.agent_id || null, body.bot_id, body.origin || "user", state, nowSec)
    .run();

  if (!insertRes.meta.changes) {
    return json({ ok: false, error: "task_owned_by_other_bot" }, 409);
  }

  return json({ ok: true, project: body.project, task_id: body.task_id, state });
}

async function handleGetTask(project: string, taskId: string, req: Request, env: Env): Promise<Response> {
  if (!verifyBearer(req, env.BRIDGE_API_TOKEN)) {
    return json({ ok: false, error: "unauthorized" }, 401);
  }
  const task = await env.DB.prepare(`SELECT * FROM tasks WHERE project = ? AND task_id = ?`).bind(project, taskId).first<TaskRow>();
  if (!task) return json({ ok: false, error: "not_found" }, 404);
  const events = await env.DB.prepare(
    `SELECT event_id, outcome, delivery_status, attempts, next_retry_at, claimed_at, last_error, delivered_at, created_at
     FROM events WHERE project = ? AND task_id = ? ORDER BY created_at DESC LIMIT 10`,
  )
    .bind(project, taskId)
    .all();
  return json({ ok: true, task, events: events.results });
}

async function claimEventForDelivery(env: Env, eventId: string, nowSec: number): Promise<boolean> {
  const res = await env.DB.prepare(
    `UPDATE events SET delivery_status = 'SENDING', claimed_at = ?
     WHERE event_id = ? AND delivery_status = 'PENDING'`,
  )
    .bind(nowSec, eventId)
    .run();
  return Boolean(res.meta.changes);
}

async function handleEvent(req: Request, env: Env): Promise<Response> {
  const rawBody = await req.text();
  const auth = await verifyHmacRequest({
    secret: env.SLP_HMAC_SECRET,
    timestampHeader: req.headers.get("x-slp-timestamp"),
    signatureHeader: req.headers.get("x-slp-signature"),
    rawBody,
  });
  if (!auth.ok) {
    return json({ ok: false, error: auth.reason }, 401);
  }

  let ev: IncomingTurnEvent;
  try {
    ev = JSON.parse(rawBody) as IncomingTurnEvent;
  } catch {
    return json({ ok: false, error: "invalid_json" }, 400);
  }
  if (
    !isValidId(ev.event_id) ||
    !isValidId(ev.task_id) ||
    !isValidId(ev.agent_id) ||
    !isValidId(ev.project) ||
    typeof ev.outcome !== "string" ||
    !ev.outcome
  ) {
    return json({ ok: false, error: "missing_or_invalid_required_fields" }, 400);
  }
  if (!isProjectAllowed(ev.project, env.ALLOWED_PROJECTS)) {
    return json({ ok: false, error: "project_not_allowed" }, 403);
  }

  const nowSec = Math.floor(Date.now() / 1000);
  const cleanSummary = truncateSummary(ev.summary || "");

  // Invariant 1 (dedup ingress per event_id): atomic INSERT OR IGNORE.
  // Delivery remains at-least-once at the bridge boundary; receivers must dedupe by x-slp-event-id.
  const insertRes = await env.DB.prepare(
    `INSERT OR IGNORE INTO events
      (event_id, task_id, agent_id, project, outcome, summary, report_path, origin, bot_id, delivery_status, attempts, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, '', 'PENDING', 0, ?)`,
  )
    .bind(
      ev.event_id,
      ev.task_id,
      ev.agent_id,
      ev.project,
      ev.outcome,
      cleanSummary,
      ev.report_path || "",
      ev.origin || "user",
      nowSec,
    )
    .run();

  if (!insertRes.meta.changes) {
    return json({ ok: true, dedup: true, event_id: ev.event_id });
  }

  // Invariant 3 (Loop guard)
  if (isLoopOrigin(ev.origin, ev.allow_bot_loop)) {
    await env.DB.prepare(`UPDATE events SET delivery_status = 'SKIPPED_LOOP' WHERE event_id = ?`)
      .bind(ev.event_id)
      .run();
    return json({ ok: true, skipped: "loop_guard", event_id: ev.event_id });
  }

  // Invariant 2 (Strict project + task correlation)
  let task = await env.DB.prepare(`SELECT * FROM tasks WHERE project = ? AND task_id = ?`)
    .bind(ev.project, ev.task_id)
    .first<TaskRow>();
  if (!task) {
    const agentMatches = await env.DB.prepare(
      `SELECT * FROM tasks WHERE project = ? AND agent_id = ? ORDER BY updated_at DESC LIMIT 2`,
    )
      .bind(ev.project, ev.agent_id)
      .all<TaskRow>();
    if (agentMatches.results?.length === 1) {
      const onlyMatch = agentMatches.results[0];
      if (onlyMatch) task = onlyMatch;
    }
  }

  const webhooks = parseWebhooks(env.BOT_WEBHOOKS_JSON);
  const route = resolveWebhookRoute(task?.bot_id, webhooks);
  if (!route) {
    await env.DB.prepare(`UPDATE events SET delivery_status = 'NO_ROUTE', last_error = ? WHERE event_id = ?`)
      .bind(`No webhook configured for bot_id=${task?.bot_id || "default"}`, ev.event_id)
      .run();
    return json({ ok: true, routed: false, reason: "no_route", event_id: ev.event_id });
  }

  if (task) {
    const nextState = transitionTaskState(task.state, "turn_after");
    if (!nextState) {
      await env.DB.prepare(`UPDATE events SET delivery_status = 'DEAD_LETTER', last_error = ? WHERE event_id = ?`)
        .bind(`invalid_task_transition:${task.state}:turn_after`, ev.event_id)
        .run();
      return json({ ok: false, error: "invalid_task_transition", event_id: ev.event_id }, 409);
    }
    await env.DB.prepare(
      `UPDATE tasks SET agent_id = ?, state = ?, current_event_id = ?, updated_at = ? WHERE project = ? AND task_id = ?`,
    )
      .bind(ev.agent_id, nextState, ev.event_id, nowSec, task.project, task.task_id)
      .run();
    if (task.task_id !== ev.task_id) {
      await env.DB.prepare(`UPDATE events SET task_id = ? WHERE event_id = ?`).bind(task.task_id, ev.event_id).run();
    }
    ev = { ...ev, project: task.project, task_id: task.task_id };
  } else {
    await env.DB.prepare(
      `INSERT OR IGNORE INTO tasks (project, task_id, agent_id, bot_id, origin, state, current_event_id, updated_at)
       VALUES (?, ?, ?, ?, ?, 'TURN_ENDED', ?, ?)`,
    )
      .bind(ev.project, ev.task_id, ev.agent_id, route.botId, ev.origin || "user", ev.event_id, nowSec)
      .run();
  }

  await env.DB.prepare(`UPDATE events SET bot_id = ? WHERE event_id = ?`).bind(route.botId, ev.event_id).run();

  if (!(await claimEventForDelivery(env, ev.event_id, nowSec))) {
    return json({ ok: true, dedup: true, event_id: ev.event_id });
  }

  const delivery = await deliverToBot(
    env,
    { ...ev, summary: cleanSummary },
    route.botId,
    route.target.url,
    route.target.token,
    route.target.header,
    0,
  );
  return json({ ok: true, event_id: ev.event_id, bot_id: route.botId, delivery });
}

async function claimRetryEvent(env: Env, row: EventRow, nowSec: number, staleBefore: number): Promise<boolean> {
  const res = await env.DB.prepare(
    `UPDATE events SET delivery_status = 'SENDING', claimed_at = ?
     WHERE event_id = ? AND (
       (delivery_status = 'RETRY_PENDING' AND next_retry_at <= ? AND attempts < ?) OR
       (delivery_status = 'PENDING' AND created_at < ?) OR
       (delivery_status = 'SENDING' AND claimed_at < ?)
     )`,
  )
    .bind(nowSec, row.event_id, nowSec, MAX_DELIVERY_ATTEMPTS, staleBefore, staleBefore)
    .run();
  return Boolean(res.meta.changes);
}

async function sweepRetries(env: Env): Promise<void> {
  const nowSec = Math.floor(Date.now() / 1000);
  const staleBefore = nowSec - STALE_PENDING_SECONDS;
  const due = await env.DB.prepare(
    `SELECT event_id, task_id, agent_id, project, outcome, summary, report_path, origin, bot_id, delivery_status, attempts, created_at, claimed_at
     FROM events
     WHERE (delivery_status = 'RETRY_PENDING' AND next_retry_at <= ? AND attempts < ?)
        OR (delivery_status = 'PENDING' AND created_at < ?)
        OR (delivery_status = 'SENDING' AND claimed_at < ?)
     ORDER BY COALESCE(next_retry_at, created_at) ASC LIMIT 20`,
  )
    .bind(nowSec, MAX_DELIVERY_ATTEMPTS, staleBefore, staleBefore)
    .all<EventRow>();

  if (!due.results || due.results.length === 0) return;
  const webhooks = parseWebhooks(env.BOT_WEBHOOKS_JSON);

  for (const row of due.results) {
    if (!(await claimRetryEvent(env, row, nowSec, staleBefore))) continue;

    if (!row.bot_id.trim()) {
      await env.DB.prepare(
        `UPDATE events SET delivery_status = 'NO_ROUTE', claimed_at = NULL, last_error = 'missing_routed_bot_id' WHERE event_id = ?`,
      )
        .bind(row.event_id)
        .run();
      continue;
    }

    const route = resolveWebhookRoute(row.bot_id, webhooks);
    if (!route) {
      await env.DB.prepare(`UPDATE events SET delivery_status = 'NO_ROUTE', claimed_at = NULL WHERE event_id = ?`)
        .bind(row.event_id)
        .run();
      continue;
    }
    await deliverToBot(
      env,
      {
        event_id: row.event_id,
        task_id: row.task_id,
        agent_id: row.agent_id,
        project: row.project,
        outcome: row.outcome,
        summary: row.summary,
        report_path: row.report_path,
        origin: row.origin,
      },
      route.botId,
      route.target.url,
      route.target.token,
      route.target.header,
      row.attempts,
    );
  }
}

export default {
  async fetch(req: Request, env: Env): Promise<Response> {
    const url = new URL(req.url);
    if (req.method === "GET" && url.pathname === "/health") {
      return json({ ok: true, service: "slp-event-bridge" });
    }
    if (req.method === "POST" && url.pathname === "/tasks/register") {
      return handleRegisterTask(req, env);
    }
    if (req.method === "GET" && url.pathname.startsWith("/tasks/")) {
      const parts = url.pathname.split("/").filter(Boolean).map(decodeURIComponent);
      if (parts.length === 3 && parts[0] === "tasks") {
        return handleGetTask(parts[1] || "", parts[2] || "", req, env);
      }
      return json({ ok: false, error: "use /tasks/<project>/<task_id>" }, 400);
    }
    if (req.method === "POST" && url.pathname === "/events") {
      return handleEvent(req, env);
    }
    return json({ ok: false, error: "not_found" }, 404);
  },

  async scheduled(_controller: ScheduledController, env: Env, ctx: ExecutionContext): Promise<void> {
    ctx.waitUntil(sweepRetries(env));
  },
};
