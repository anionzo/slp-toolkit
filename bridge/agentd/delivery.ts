import type { CloudClient } from "./cloudClient.ts";
import { validateProjectAllowlist, type ProcessAdapter } from "./processAdapter.ts";
import type { DurableSpool } from "./spool.ts";
import type { DeliveryStepState, InboxMessage } from "./types.ts";

export type DeliveryTransitionEvent =
  | "begin_ok"
  | "begin_rejected"
  | "already_delivered_local"
  | "not_delivered_local"
  | "exec_ok"
  | "exec_permanent_fail"
  | "exec_transient_fail";

/**
 * Pure explicit statechart for local delivery execution of one leased inbox message.
 * Throws on any forbidden transition to catch protocol/state bugs loudly.
 */
export function transitionDelivery(
  state: DeliveryStepState,
  event: DeliveryTransitionEvent,
): DeliveryStepState {
  switch (state) {
    case "leased":
      if (event === "begin_ok") return "beginning";
      if (event === "begin_rejected") return "released_transient";
      break;
    case "beginning":
      if (event === "already_delivered_local") return "dedup_acked";
      if (event === "not_delivered_local") return "executing";
      break;
    case "executing":
      if (event === "exec_ok") return "acked";
      if (event === "exec_permanent_fail") return "released_permanent";
      if (event === "exec_transient_fail") return "released_transient";
      break;
    case "dedup_acked":
    case "acked":
    case "released_transient":
    case "released_permanent":
      throw new Error(`Forbidden delivery transition from terminal state '${state}' on event '${event}'`);
  }
  throw new Error(`Forbidden delivery transition: '${state}' --(${event})--> ?`);
}

export interface DeliveryEngineOptions {
  slpHome: string;
  spool: DurableSpool;
  cloudClient: CloudClient;
  processAdapter: ProcessAdapter;
  issueSessionTokens?: boolean;
  leaseBatchSize?: number;
  leaseSeconds?: number;
  onError?: (error: string) => void;
  nowMs?: () => number;
}

export interface DeliveryDrainResult {
  leased: number;
  acked: number;
  dedupAcked: number;
  releasedTransient: number;
  releasedPermanent: number;
  errors: number;
}

function sortFifo(messages: readonly InboxMessage[]): InboxMessage[] {
  return [...messages].sort((a, b) => {
    const ta = a.createdAt || "";
    const tb = b.createdAt || "";
    if (ta !== tb) return ta < tb ? -1 : 1;
    return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
  });
}

function stringField(obj: Record<string, unknown> | null | undefined, key: string): string | undefined {
  const val = obj?.[key];
  return typeof val === "string" && val.trim() ? val.trim() : undefined;
}

export class DeliveryEngine {
  private readonly slpHome: string;
  private readonly spool: DurableSpool;
  private readonly cloudClient: CloudClient;
  private readonly processAdapter: ProcessAdapter;
  private readonly issueSessionTokens: boolean;
  private readonly leaseBatchSize: number;
  private readonly leaseSeconds: number;
  private readonly onError?: (error: string) => void;
  private readonly nowMs: () => number;

  private draining = false;

  constructor(options: DeliveryEngineOptions) {
    this.slpHome = options.slpHome;
    this.spool = options.spool;
    this.cloudClient = options.cloudClient;
    this.processAdapter = options.processAdapter;
    this.issueSessionTokens = options.issueSessionTokens ?? true;
    this.leaseBatchSize = options.leaseBatchSize ?? 20;
    this.leaseSeconds = options.leaseSeconds ?? 120;
    this.onError = options.onError;
    this.nowMs = options.nowMs ?? (() => Date.now());
  }

  async drainOnce(): Promise<DeliveryDrainResult> {
    const summary: DeliveryDrainResult = {
      leased: 0,
      acked: 0,
      dedupAcked: 0,
      releasedTransient: 0,
      releasedPermanent: 0,
      errors: 0,
    };

    if (this.draining) return summary;
    this.draining = true;

    try {
      const leaseRes = await this.cloudClient.leaseInboxMessages({
        limit: this.leaseBatchSize,
        leaseSeconds: this.leaseSeconds,
      });
      if (!leaseRes.ok || !leaseRes.data) {
        if (leaseRes.status !== 404) {
          summary.errors += 1;
          this.onError?.(`delivery/lease failed: HTTP ${leaseRes.status} ${leaseRes.error || ""}`);
        }
        return summary;
      }

      const ordered = sortFifo(leaseRes.data.messages);
      summary.leased = ordered.length;

      for (const msg of ordered) {
        // B5: isolate per-message errors so one failing message cannot abort the rest of the batch
        try {
          const finalState = await this.deliverMessage(msg);
          if (finalState === "acked") summary.acked += 1;
          else if (finalState === "dedup_acked") summary.dedupAcked += 1;
          else if (finalState === "released_permanent") summary.releasedPermanent += 1;
          else if (finalState === "released_transient") summary.releasedTransient += 1;
        } catch (err) {
          summary.errors += 1;
          this.onError?.(
            `deliverMessage(${msg.id}) threw: ${err instanceof Error ? err.message : String(err)}`,
          );
        }
      }

      return summary;
    } finally {
      this.draining = false;
    }
  }

  async deliverMessage(msg: InboxMessage): Promise<DeliveryStepState> {
    let state: DeliveryStepState = "leased";

    // Step 1: Must call delivery/begin before executing anything (FR-4)
    const beginRes = await this.cloudClient.beginDelivery({
      messageId: msg.id,
      leaseToken: msg.leaseToken,
    });
    if (!beginRes.ok) {
      state = transitionDelivery(state, "begin_rejected");
      this.onError?.(`delivery/begin rejected for ${msg.id}: HTTP ${beginRes.status} ${beginRes.error || ""}`);
      return state;
    }
    state = transitionDelivery(state, "begin_ok");

    // Step 2: Check local SQLite idempotency table (AC-1 / FR-6)
    if (this.spool.isDelivered(msg.id)) {
      state = transitionDelivery(state, "already_delivered_local");
      const ackRes = await this.cloudClient.ackDelivery({
        messageId: msg.id,
        leaseToken: msg.leaseToken,
        duplicate: true,
      });
      if (!ackRes.ok) {
        this.onError?.(`duplicate delivery/ack failed for ${msg.id}: HTTP ${ackRes.status}`);
      }
      return state;
    }

    state = transitionDelivery(state, "not_delivered_local");

    // Step 3: Route by recipientType & kind
    if (msg.recipientType === "session") {
      const sendRes = await this.processAdapter.sendToAgent({
        agentId: msg.recipientId,
        messageId: msg.id,
        subject: msg.subject,
        body: msg.body,
      });

      if (sendRes.ok) {
        // Persist delivered_messages BEFORE HTTP ack so a crash before/during ack never causes double send!
        this.spool.recordDelivered(msg.id, msg.leaseToken, this.nowMs());
        state = transitionDelivery(state, "exec_ok");
        const ackRes = await this.cloudClient.ackDelivery({
          messageId: msg.id,
          leaseToken: msg.leaseToken,
        });
        if (!ackRes.ok) {
          this.onError?.(`delivery/ack failed after local send for ${msg.id}: HTTP ${ackRes.status}`);
        }
        return state;
      }

      if (sendRes.permanent) {
        state = transitionDelivery(state, "exec_permanent_fail");
        await this.cloudClient.releaseDelivery({
          messageId: msg.id,
          leaseToken: msg.leaseToken,
          permanent: true,
          reason: sendRes.kind === "agent_not_found" ? "agent_not_found" : sendRes.reason,
        });
        return state;
      }

      state = transitionDelivery(state, "exec_transient_fail");
      await this.cloudClient.releaseDelivery({
        messageId: msg.id,
        leaseToken: msg.leaseToken,
        permanent: false,
        reason: sendRes.reason,
      });
      return state;
    }

    if (msg.recipientType === "project" && msg.kind === "dispatch") {
      const project = msg.recipientId;
      const allow = validateProjectAllowlist(this.slpHome, project);
      if (!allow.ok) {
        state = transitionDelivery(state, "exec_permanent_fail");
        await this.cloudClient.releaseDelivery({
          messageId: msg.id,
          leaseToken: msg.leaseToken,
          permanent: true,
          reason: allow.reason,
        });
        return state;
      }

      const sp = msg.structuredPayload ?? undefined;
      const originObj = msg.origin ?? undefined;
      const role = stringField(sp, "role") || "peer";
      const name = stringField(sp, "name");
      const taskId = stringField(sp, "taskId") || stringField(sp, "task") || `inbox-${msg.id}`;
      const issueKey = stringField(sp, "issueKey");
      const reportPath = stringField(sp, "reportPath");
      const parentAgentId =
        stringField(sp, "parentAgentId") || stringField(originObj, "agentId");
      const originLabel =
        stringField(originObj, "source") ||
        stringField(sp, "origin") ||
        `itsaplan-inbox:${msg.id}`;

      let sessionToken: string | undefined;
      let issuedTokenId: string | undefined;
      if (this.issueSessionTokens) {
        const tokRes = await this.cloudClient.issueSessionToken({
          role,
          projectKey: msg.projectKey || project,
          taskId,
        });
        if (tokRes.ok && tokRes.data?.token) {
          sessionToken = tokRes.data.token;
          issuedTokenId = tokRes.data.tokenId;
        }
      }

      const revokeIssuedToken = async () => {
        if (!sessionToken && !issuedTokenId) return;
        try {
          await this.cloudClient.revokeSessionToken({
            ...(issuedTokenId ? { tokenId: issuedTokenId } : {}),
          });
        } catch {
          // best-effort token revocation on failed dispatch
        }
      };

      let dispatchRes: Awaited<ReturnType<ProcessAdapter["dispatchProject"]>>;
      try {
        dispatchRes = await this.processAdapter.dispatchProject({
          project,
          messageId: msg.id,
          subject: msg.subject,
          body: msg.body,
          origin: originLabel,
          taskId,
          issueKey,
          reportPath,
          parentAgentId,
          role,
          name,
          sessionToken,
        });
      } catch (err) {
        // B3: revoke issued token if dispatch throws unexpectedly
        await revokeIssuedToken();
        throw err;
      }

      if (dispatchRes.ok) {
        this.spool.recordDelivered(msg.id, msg.leaseToken, this.nowMs());
        state = transitionDelivery(state, "exec_ok");
        const ackRes = await this.cloudClient.ackDelivery({
          messageId: msg.id,
          leaseToken: msg.leaseToken,
          spawnedAgentId: dispatchRes.agentId || undefined,
        });
        if (!ackRes.ok) {
          this.onError?.(`delivery/ack failed after dispatch for ${msg.id}: HTTP ${ackRes.status}`);
        }
        return state;
      }

      // B3: best-effort revoke session token when dispatch fails!
      await revokeIssuedToken();

      state = transitionDelivery(
        state,
        dispatchRes.permanent ? "exec_permanent_fail" : "exec_transient_fail",
      );
      await this.cloudClient.releaseDelivery({
        messageId: msg.id,
        leaseToken: msg.leaseToken,
        permanent: dispatchRes.permanent,
        reason: dispatchRes.reason,
      });
      return state;
    }

    // Any non-dispatch message to project or unsupported recipient MUST NOT spawn an agent (FR-7 / FR-8)
    state = transitionDelivery(state, "exec_permanent_fail");
    await this.cloudClient.releaseDelivery({
      messageId: msg.id,
      leaseToken: msg.leaseToken,
      permanent: true,
      reason: "unsupported_recipient_or_kind",
    });
    return state;
  }
}
