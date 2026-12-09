import { redactSecrets, redactValue, sha256Hex } from "./redact.ts";
import { computeBackoffMs, type DurableSpool } from "./spool.ts";
import type { HubIdentity, RegistryEventPayload, SpoolPriority, WsConnectionState } from "./types.ts";

export type WsTransitionEvent =
  | "connect"
  | "open"
  | "disconnect"
  | "retry_timer"
  | "close";

export function transitionWsState(
  current: WsConnectionState,
  event: WsTransitionEvent,
): WsConnectionState {
  if (event === "close") return "closed";
  switch (current) {
    case "disconnected":
      return event === "connect" ? "connecting" : current;
    case "connecting":
      if (event === "open") return "connected";
      if (event === "disconnect") return "reconnecting";
      return current;
    case "connected":
      return event === "disconnect" ? "reconnecting" : current;
    case "reconnecting":
      return event === "retry_timer" || event === "connect" ? "connecting" : current;
    case "closed":
      return "closed";
  }
}

export interface PaseoWsOptions {
  url: string;
  spool: DurableSpool;
  hub: HubIdentity;
  knownSecrets?: readonly string[];
  /** Override reconnect backoff calculation (useful for fast deterministic tests). */
  reconnectDelayMs?: (attempt: number) => number;
  subscribeMessage?: Record<string, unknown> | null;
  onStateChange?: (state: WsConnectionState) => void;
  onEvent?: (dedupKey: string) => void;
  onError?: (error: string) => void;
  nowMs?: () => number;
  WebSocketImpl?: typeof WebSocket;
}

const ALLOWED_WS_KINDS = new Set([
  "agent_state",
  "agent_update",
  "agent.state",
  "agent.status",
  "agent.turn.after",
  "turn_completed",
  "turn_failed",
  "turn_canceled",
  "session_event",
  "status",
]);

function nonEmpty(v: unknown): string {
  return typeof v === "string" && v.trim() ? v.trim() : "";
}

function normalizeTs(rawTs: unknown, fallbackMs: number): string {
  if (typeof rawTs === "number" && Number.isFinite(rawTs)) {
    const ms = rawTs >= 1e12 ? rawTs : rawTs * 1000;
    return new Date(ms).toISOString();
  }
  if (typeof rawTs === "string" && rawTs.trim()) {
    const parsed = Date.parse(rawTs);
    if (Number.isFinite(parsed)) return new Date(parsed).toISOString();
  }
  return new Date(fallbackMs).toISOString();
}

export function normalizePaseoWsMessage(
  rawMessage: unknown,
  hub: HubIdentity,
  knownSecrets: readonly string[] = [],
  nowMs: number = Date.now(),
): { dedupKey: string; priority: SpoolPriority; event: RegistryEventPayload } | null {
  if (!rawMessage || typeof rawMessage !== "object" || Array.isArray(rawMessage)) return null;
  const msg = rawMessage as Record<string, unknown>;

  const rawKind =
    nonEmpty(msg.type) ||
    nonEmpty(msg.event) ||
    nonEmpty(msg.method) ||
    "";

  if (!rawKind || !ALLOWED_WS_KINDS.has(rawKind)) return null;

  const container =
    (msg.data && typeof msg.data === "object" && !Array.isArray(msg.data)
      ? (msg.data as Record<string, unknown>)
      : null) ||
    (msg.payload && typeof msg.payload === "object" && !Array.isArray(msg.payload)
      ? (msg.payload as Record<string, unknown>)
      : null) ||
    (msg.params && typeof msg.params === "object" && !Array.isArray(msg.params)
      ? (msg.params as Record<string, unknown>)
      : null) ||
    msg;

  const agentObj =
    container.agent && typeof container.agent === "object" && !Array.isArray(container.agent)
      ? (container.agent as Record<string, unknown>)
      : null;

  const agentId =
    nonEmpty(container.agentId) ||
    nonEmpty(container.agent_id) ||
    nonEmpty(agentObj?.id) ||
    nonEmpty(msg.agentId) ||
    nonEmpty(msg.agent_id);

  if (!agentId) return null;

  const slpMeta =
    agentObj?.metadata &&
    typeof agentObj.metadata === "object" &&
    !Array.isArray(agentObj.metadata) &&
    (agentObj.metadata as Record<string, unknown>).slp &&
    typeof (agentObj.metadata as Record<string, unknown>).slp === "object"
      ? ((agentObj.metadata as Record<string, unknown>).slp as Record<string, unknown>)
      : null;

  const ts = normalizeTs(container.ts ?? msg.ts, nowMs);
  const status = nonEmpty(container.status) || nonEmpty(container.state) || nonEmpty(agentObj?.status);
  const outcomeObj =
    container.outcome && typeof container.outcome === "object" && !Array.isArray(container.outcome)
      ? (container.outcome as Record<string, unknown>)
      : null;
  const outcome = nonEmpty(outcomeObj?.kind) || nonEmpty(container.outcome);
  const errMsg =
    nonEmpty((outcomeObj?.error as Record<string, unknown> | undefined)?.message) ||
    nonEmpty(container.error);

  const project = nonEmpty(container.project) || nonEmpty(slpMeta?.project);
  const role = nonEmpty(container.role) || nonEmpty(slpMeta?.role);
  const name = nonEmpty(container.name) || nonEmpty(slpMeta?.name);
  const task = nonEmpty(container.task) || nonEmpty(container.task_id) || nonEmpty(slpMeta?.task);

  let activity = nonEmpty(container.activity);
  if (!activity) {
    if (outcome) {
      activity = errMsg ? `ws turn ${outcome}: ${errMsg}` : `ws turn ${outcome}`;
    } else if (status) {
      activity = `ws state ${status}`;
    } else {
      activity = `ws ${rawKind}`;
    }
  }
  activity = redactSecrets(activity, knownSecrets).replace(/[\r\n]/g, " ").trim().slice(0, 2000);

  // Never include transcripts, messages, timeline, tool_calls, reasoning, or prompt_history.
  const event: RegistryEventPayload = {
    ts,
    event: "status",
    agentId,
    activity,
  };
  if (nonEmpty(hub.hubId)) event.hubId = hub.hubId;
  if (nonEmpty(hub.host)) event.host = hub.host;
  if (project) event.project = project;
  if (role) event.role = role;
  if (name) event.name = name;
  if (task) event.task = task;
  if (status) event.status = status;

  const redacted = redactValue(event, knownSecrets);
  const canonicalPayload = JSON.stringify({
    status: redacted.status ?? null,
    activity: redacted.activity ?? null,
    outcome: outcome || null,
    project: redacted.project ?? null,
  });
  const payloadHash = sha256Hex(canonicalPayload);
  const dedupKey = `ws:${sha256Hex(`${agentId}|${rawKind}|${ts}|${payloadHash}`)}`;

  const isTurnEvent = rawKind.includes("turn") || Boolean(outcome);
  const priority: SpoolPriority = isTurnEvent ? 2 : 1;

  return { dedupKey, priority, event: redacted };
}

export class PaseoWsClient {
  private readonly url: string;
  private readonly spool: DurableSpool;
  private readonly hub: HubIdentity;
  private readonly knownSecrets: readonly string[];
  private readonly reconnectDelayMs: (attempt: number) => number;
  private readonly subscribeMessage: Record<string, unknown> | null;
  private readonly onStateChange?: (state: WsConnectionState) => void;
  private readonly onEvent?: (dedupKey: string) => void;
  private readonly onError?: (error: string) => void;
  private readonly nowMs: () => number;
  private readonly WebSocketImpl: typeof WebSocket;

  private state: WsConnectionState = "disconnected";
  private ws: WebSocket | null = null;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private reconnectAttempts = 0;

  constructor(options: PaseoWsOptions) {
    this.url = options.url;
    this.spool = options.spool;
    this.hub = options.hub;
    this.knownSecrets = options.knownSecrets ?? [];
    this.reconnectDelayMs =
      options.reconnectDelayMs ?? ((attempt) => Math.min(60_000, computeBackoffMs(attempt)));
    this.subscribeMessage = options.subscribeMessage ?? {
      type: "subscribe",
      topics: ["agents", "turns"],
    };
    this.onStateChange = options.onStateChange;
    this.onEvent = options.onEvent;
    this.onError = options.onError;
    this.nowMs = options.nowMs ?? (() => Date.now());
    this.WebSocketImpl = options.WebSocketImpl ?? WebSocket;
  }

  getState(): WsConnectionState {
    return this.state;
  }

  private setState(event: WsTransitionEvent): void {
    const next = transitionWsState(this.state, event);
    if (next !== this.state) {
      this.state = next;
      this.onStateChange?.(next);
    }
  }

  start(): void {
    if (this.state === "closed" || this.state === "connecting" || this.state === "connected") {
      return;
    }
    this.connectNow();
  }

  stop(): void {
    this.setState("close");
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    if (this.ws) {
      try {
        this.ws.close(1000, "agentd shutdown");
      } catch {
        // ignore
      }
      this.ws = null;
    }
  }

  private connectNow(): void {
    if (this.state === "closed") return;
    this.setState("connect");
    let socket: WebSocket;
    try {
      socket = new this.WebSocketImpl(this.url);
    } catch (err) {
      this.onError?.(
        `paseo ws connect failed: ${redactSecrets(err instanceof Error ? err.message : String(err), this.knownSecrets)}`,
      );
      this.handleDisconnect();
      return;
    }

    this.ws = socket;

    socket.addEventListener("open", () => {
      if (this.state === "closed" || this.ws !== socket) {
        try {
          socket.close();
        } catch {
          // ignore
        }
        return;
      }
      this.reconnectAttempts = 0;
      this.setState("open");
      if (this.subscribeMessage) {
        try {
          socket.send(JSON.stringify(this.subscribeMessage));
        } catch {
          // ignore subscribe send error
        }
      }
    });

    socket.addEventListener("message", (ev) => {
      if (this.state === "closed") return;
      const rawData = typeof ev.data === "string" ? ev.data : String(ev.data ?? "");
      let parsed: unknown;
      try {
        parsed = JSON.parse(rawData);
      } catch {
        return;
      }
      this.ingestParsedMessage(parsed);
    });

    socket.addEventListener("error", () => {
      this.onError?.("paseo ws error");
    });

    socket.addEventListener("close", () => {
      if (this.ws === socket) {
        this.ws = null;
      }
      if (this.state !== "closed") {
        this.handleDisconnect();
      }
    });
  }

  ingestParsedMessage(parsed: unknown): boolean {
    const normalized = normalizePaseoWsMessage(parsed, this.hub, this.knownSecrets, this.nowMs());
    if (!normalized) return false;
    const enq = this.spool.enqueueEvent({
      kind: "registry_event",
      dedupKey: normalized.dedupKey,
      payload: normalized.event,
      priority: normalized.priority,
      nowMs: this.nowMs(),
    });
    if (enq.inserted) {
      this.onEvent?.(normalized.dedupKey);
    }
    return enq.inserted;
  }

  private handleDisconnect(): void {
    if (this.state === "closed") return;
    this.setState("disconnect");
    if (this.reconnectTimer) return;
    this.reconnectAttempts += 1;
    const delay = this.reconnectDelayMs(this.reconnectAttempts);
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      if (this.state === "closed") return;
      this.setState("retry_timer");
      this.connectNow();
    }, delay);
    if (typeof (this.reconnectTimer as unknown as { unref?: () => void }).unref === "function") {
      (this.reconnectTimer as unknown as { unref: () => void }).unref();
    }
  }
}
