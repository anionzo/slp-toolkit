import {
  buildBotPayload,
  computeNextRetry,
  isLoopOrigin,
  isProjectAllowed,
  MAX_DELIVERY_ATTEMPTS,
  resolveWebhookRoute,
  timingSafeEqualHex,
  transitionTaskState,
  truncateSummary,
  verifyHmacRequest,
  type BotWebhookMap,
  type IncomingTurnEvent,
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
}

function json(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "content-type": "application/json; charset=utf-8" },
  });
}

function parseWebhooks(raw: string | undefined): BotWebhookMap {
  if (!raw || !raw.trim()) return {};
  try {
    return JSON.parse(raw) as BotWebhookMap;
  } catch {
    return {};
  }
}

function verifyBearer(req: Request, expectedToken: string | undefined): boolean {
  if (!expectedToken) return false;
  const auth = req.headers.get("authorization") || "";
  if (!auth.toLowerCase().startsWith("bearer ")) return false;
  const provided = auth.slice(7).trim();
  return timingSafeEqualHex(provided, expectedToken);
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
    });
    httpStatus = resp.status;
    ok = resp.ok;
    if (!ok) {
      const txt = (await resp.text()).slice(0, 200);
      errMsg = `HTTP ${resp.status}: ${txt}`;
    }
  } catch (e) {
    errMsg = e instanceof Error ? e.message : String(e);
  }

  const nextAttempts = currentAttempts + 1;
  if (ok) {
    await env.DB.prepare(
      `UPDATE events SET delivery_status = 'DELIVERED', attempts = ?, delivered_at = ?, next_retry_at = NULL, last_error = '' WHERE event_id = ?`,
    )
      .bind(nextAttempts, nowSec, ev.event_id)
      .run();
    await env.DB.prepare(`UPDATE tasks SET state = 'DELIVERED', updated_at = ? WHERE task_id = ?`)
      .bind(nowSec, ev.task_id)
      .run();
    return { status: "DELIVERED", httpStatus };
  }

  // 4xx ngoài 429 (vd. 400/401/403/404) là lỗi cấu hình/key, không retry vô ích
  const isRetryable = httpStatus === 0 || httpStatus === 429 || httpStatus >= 500;
  const retryPlan = isRetryable
    ? computeNextRetry(nextAttempts, nowSec)
    : { status: "DEAD_LETTER" as const, nextRetryAt: null };

  await env.DB.prepare(
    `UPDATE events SET delivery_status = ?, attempts = ?, next_retry_at = ?, last_error = ? WHERE event_id = ?`,
  )
    .bind(retryPlan.status, nextAttempts, retryPlan.nextRetryAt, errMsg, ev.event_id)
    .run();
  await env.DB.prepare(`UPDATE tasks SET state = ?, updated_at = ? WHERE task_id = ?`)
    .bind(retryPlan.status, nowSec, ev.task_id)
    .run();

  return { status: retryPlan.status, httpStatus, error: errMsg };
}

async function handleRegisterTask(req: Request, env: Env): Promise<Response> {
  if (!verifyBearer(req, env.BRIDGE_API_TOKEN)) {
    return json({ ok: false, error: "unauthorized" }, 401);
  }
  const body = (await req.json().catch(() => null)) as Partial<{
    task_id: string;
    agent_id: string;
    project: string;
    bot_id: string;
    origin: string;
  }> | null;
  if (!body || !body.task_id || !body.project || !body.bot_id) {
    return json({ ok: false, error: "task_id, project, and bot_id are required" }, 400);
  }
  if (!isProjectAllowed(body.project, env.ALLOWED_PROJECTS)) {
    return json({ ok: false, error: "project_not_allowed" }, 403);
  }
  const nowSec = Math.floor(Date.now() / 1000);
  const state: TaskState = body.agent_id ? "RUNNING" : "REGISTERED";

  await env.DB.prepare(
    `INSERT INTO tasks (task_id, agent_id, project, bot_id, origin, state, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(task_id) DO UPDATE SET
       agent_id = COALESCE(excluded.agent_id, tasks.agent_id),
       bot_id = excluded.bot_id,
       origin = excluded.origin,
       state = excluded.state,
       updated_at = excluded.updated_at`,
  )
    .bind(body.task_id, body.agent_id || null, body.project, body.bot_id, body.origin || "user", state, nowSec)
    .run();

  return json({ ok: true, task_id: body.task_id, state });
}

async function handleGetTask(taskId: string, req: Request, env: Env): Promise<Response> {
  if (!verifyBearer(req, env.BRIDGE_API_TOKEN)) {
    return json({ ok: false, error: "unauthorized" }, 401);
  }
  const task = await env.DB.prepare(`SELECT * FROM tasks WHERE task_id = ?`).bind(taskId).first<TaskRow>();
  if (!task) return json({ ok: false, error: "not_found" }, 404);
  const events = await env.DB.prepare(
    `SELECT event_id, outcome, delivery_status, attempts, next_retry_at, last_error, delivered_at, created_at
     FROM events WHERE task_id = ? ORDER BY created_at DESC LIMIT 10`,
  )
    .bind(taskId)
    .all();
  return json({ ok: true, task, events: events.results });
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
  if (!ev.event_id || !ev.task_id || !ev.agent_id || !ev.project || !ev.outcome) {
    return json({ ok: false, error: "missing_required_fields" }, 400);
  }
  if (!isProjectAllowed(ev.project, env.ALLOWED_PROJECTS)) {
    return json({ ok: false, error: "project_not_allowed" }, 403);
  }

  const nowSec = Math.floor(Date.now() / 1000);
  const cleanSummary = truncateSummary(ev.summary || "");

  // Invariant 1 (At-most-once delivery per event_id): atomic INSERT OR IGNORE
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

  // Invariant 2 (Strict task correlation)
  let task = await env.DB.prepare(`SELECT * FROM tasks WHERE task_id = ?`).bind(ev.task_id).first<TaskRow>();
  if (!task) {
    task = await env.DB.prepare(`SELECT * FROM tasks WHERE agent_id = ? ORDER BY updated_at DESC LIMIT 1`)
      .bind(ev.agent_id)
      .first<TaskRow>();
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
    const nextState = transitionTaskState(task.state, "turn_after") ?? "TURN_ENDED";
    await env.DB.prepare(`UPDATE tasks SET agent_id = ?, state = ?, updated_at = ? WHERE task_id = ?`)
      .bind(ev.agent_id, nextState, nowSec, task.task_id)
      .run();
  } else {
    await env.DB.prepare(
      `INSERT OR IGNORE INTO tasks (task_id, agent_id, project, bot_id, origin, state, updated_at)
       VALUES (?, ?, ?, ?, ?, 'TURN_ENDED', ?)`,
    )
      .bind(ev.task_id, ev.agent_id, ev.project, route.botId, ev.origin || "user", nowSec)
      .run();
  }

  await env.DB.prepare(`UPDATE events SET bot_id = ? WHERE event_id = ?`).bind(route.botId, ev.event_id).run();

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

async function sweepRetries(env: Env): Promise<void> {
  const nowSec = Math.floor(Date.now() / 1000);
  const due = await env.DB.prepare(
    `SELECT event_id, task_id, agent_id, project, outcome, summary, report_path, origin, bot_id, delivery_status, attempts
     FROM events
     WHERE delivery_status = 'RETRY_PENDING' AND next_retry_at <= ? AND attempts < ?
     ORDER BY next_retry_at ASC LIMIT 20`,
  )
    .bind(nowSec, MAX_DELIVERY_ATTEMPTS)
    .all<EventRow>();

  if (!due.results || due.results.length === 0) return;
  const webhooks = parseWebhooks(env.BOT_WEBHOOKS_JSON);

  for (const row of due.results) {
    const route = resolveWebhookRoute(row.bot_id, webhooks);
    if (!route) {
      await env.DB.prepare(`UPDATE events SET delivery_status = 'NO_ROUTE' WHERE event_id = ?`)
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
      const taskId = decodeURIComponent(url.pathname.slice("/tasks/".length));
      return handleGetTask(taskId, req, env);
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
