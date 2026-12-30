import "server-only";

import { isDeepStrictEqual } from "node:util";

// The S5 pending-call RESUME EXECUTOR (cinatra#2020 design §4.2, PR-4) — the
// ONLY component that ever executes a parked destructive call. The chat server
// action (`packages/chat/src/pending-call-actions.ts`) authenticates the live
// session + actor and hands the decision here; this module owns everything
// after that:
//
//   token verify → row read + requester-only ownership → the exactly-once
//   `pending → executing` CAS → the material-identity drift checks (tool +
//   execution-target fingerprints) → the full TOCTOU spine (the intact
//   `invokeConnectorInstanceTool`, hook omitted) → terminal outcome + audits.
//
// EXACTLY-ONCE: the consume CAS is the single edge to the wire; a duplicate
// confirm returns the recorded outcome (`alreadyDecided`) without invoking; a
// timed-out execution terminalizes as the INDETERMINATE
// `execution_interrupted`, and the still-pending wire promise upgrades it to
// the REAL outcome when it settles (the store's late-upgrade CAS — "the wire
// ran exactly once" survives the pessimistic flip).
//
// TOCTOU SPINE: the executor never trusts park-time state. It re-reads the
// CURRENT catalog through the governed list (same acquire path the invoke
// runs) and recomputes the tool fingerprint over `{name, serverId,
// inputSchema, rawAnnotations}` — a schema/annotation/implementation swap
// since park denies as `tool_changed` (a destructive→write relabel is INSIDE
// the hash, so it denies rather than resuming under weaker semantics). It
// pre-resolves the execution endpoint through the SAME resolver the invoke
// uses (the stored serverId passed verbatim) and denies a repoint as
// `target_changed`. The invoke itself then re-runs pin gating, the LIVE
// per-instance USE authority, endpoint resolution, catalog presence, and the
// live tool policy — with `destructiveHook` OMITTED (a confirmed call must
// not re-park; every OTHER gate stays armed).
//
// PLANE + AUDIT: connector-instance plane (the stage-1 store's posture);
// every transition writes one audit row per the taxonomy, policyVersion
// `connector-instance-confirmation`. Audit metadata carries ids/hashes/codes
// only — never args, previews, endpoints, or token material.

import type { ActorContext } from "@/lib/authz/actor-context";
import { logAuditEvent } from "@/lib/authz/audit";
import {
  invokeConnectorInstanceTool,
  listConnectorInstanceTools,
} from "@/lib/connector-instance-invoker";
import { buildConnectorInstanceInvokerDeps } from "@/lib/register-host-connector-services";
import { InvokerError } from "@/lib/connector-instance-mcp-transport";
import {
  CONFIRMATION_POLICY_VERSION,
  computeOutwardTargetFingerprint,
  computeOutwardToolFingerprint,
  computeRunToolFingerprint,
  computeTargetFingerprint,
  computeToolFingerprint,
  consumePendingCall,
  denyPendingCall,
  readPendingCall,
  recordOutcome,
  redactArgsPreview,
  RUN_HOLD_SURFACE,
  type ConnectorInstancePendingCallRecord,
  type PendingCallStatus,
  type PendingCallStoreDeps,
  runWithOutwardHoldRelease,
  wasOutwardHoldReleaseStarted,
  type PendingToolCallOwner,
} from "@/lib/connector-instance-pending-call-store";
import type { McpRequestContext } from "@cinatra-ai/mcp-server/request-context";
import type { PrimitiveDispatchTarget } from "@cinatra-ai/mcp-server/capability-plan";
import type { callHeldRunPrimitive, callHostPrimitive, readCallerBoundToolPlan, RunToolRegistration } from "@/lib/extension-self-mcp";
import {
  verifyPendingCallDecisionToken,
  type PendingCallDecisionAction,
} from "@/lib/connector-instance-pending-call-decision-token";

/** Result-preview byte bound persisted into `result_summary` (§3: ≤ 2 KB). */
export const RESULT_PREVIEW_MAX_BYTES = 2048;
/** Executor-owned wire termination (§4.2): the invoke is raced against this
 * deadline; on expiry the row terminalizes INDETERMINATE
 * (`execution_interrupted`) and a late real outcome upgrades it exactly once. */
export const EXECUTE_TIMEOUT_MS = 120_000;

/** Page budget for the drift-check catalog re-list (§4.2 step 5b): a
 * misbehaving or malicious remote catalog that keeps returning a non-null (or
 * repeating) cursor must never spin the resume path forever with the row
 * already pinned in `executing` by the consume CAS above. The governed list
 * pages at up to 100 tools/page (`DEFAULT_PAGE_SIZE` in
 * connector-instance-invoker.ts), so this covers a catalog of up to 5,000
 * tools — far beyond any legitimate MCP server — before ejecting fail-closed. */
export const CATALOG_LOOKUP_MAX_PAGES = 50;

/** Invoker error codes whose resume-time throw IS the TOCTOU denial (the
 * re-run gate/presence/policy spine refused — execution provably never ran).
 * Everything else on the invoke path is an ordinary execution failure. */
const TOCTOU_DENIAL_CODES = new Set([
  "instance_pin_mismatch",
  "instance_id_required",
  "connector_key_underivable",
  "tool_policy_denied",
  "tool_not_found",
  "ambiguous_tool",
  "catalog_unavailable",
]);

export type PendingCallDecisionSession = {
  userId: string;
  orgId: string;
  /** The live better-auth session id — the token's `sid` binding. */
  sessionId: string;
};

/**
 * The card-facing decision result. Refusals are OPAQUE by design (no
 * existence/ownership oracle to the client; the audit trail carries the
 * reason); a decided result mirrors the row's terminal state.
 */
export type PendingCallDecisionResult =
  | { outcome: "refused" }
  | {
      outcome: "decided";
      id: string;
      status: PendingCallStatus;
      /** True when this request did NOT transition the row (duplicate decide):
       * the recorded outcome is returned and nothing executed again. */
      alreadyDecided: boolean;
      failureCode: string | null;
      resultSummary: unknown;
    };

export type PendingCallExecutorDeps = {
  /** Store surfaces (defaults = the real stage-1 store; `storeDeps` threads a
   * query/audit double into them for tests). */
  readPendingCall?: typeof readPendingCall;
  consumePendingCall?: typeof consumePendingCall;
  denyPendingCall?: typeof denyPendingCall;
  recordOutcome?: typeof recordOutcome;
  storeDeps?: PendingCallStoreDeps;
  /** Token verify (default = the stage-2 verifier). */
  verifyToken?: typeof verifyPendingCallDecisionToken;
  /** The governed invoke + list (defaults = the real invoker). */
  invoke?: typeof invokeConnectorInstanceTool;
  listTools?: typeof listConnectorInstanceTools;
  /** The SHARED runtime invoker-deps builder (default = the binder's exported
   * builder, so park-time and resume-time deps are the same object graph). */
  buildInvokerDeps?: typeof buildConnectorInstanceInvokerDeps;
  /** §7.3 audit sink (default `logAuditEvent`). */
  audit?: (event: Parameters<typeof logAuditEvent>[0]) => Promise<void> | void;
  /** Executor wire deadline override (tests). */
  executeTimeoutMs?: number;
  /** cinatra#6324 — the host's in-process primitive door, passed in by the
   * caller that holds it (the executor itself loads no part of the MCP server's
   * package entry). With it, a parked plain tool call is checked and run under
   * the rebuilt frame; without it (and without the two overrides below), a
   * confirmed tool call fails closed (`tool_executor_unavailable`) and nothing
   * runs. */
  hostPrimitives?: {
    callHostPrimitive: typeof callHostPrimitive;
    readCallerBoundToolPlan: typeof readCallerBoundToolPlan;
  };
  /** cinatra#6470: the door of a held call of an agent run (`callHeldRunPrimitive`), passed in like `hostPrimitives`,
   * and the reader of the frame it runs under (default `buildHeldRunCallFrame`). */
  callHeldRunPrimitive?: typeof callHeldRunPrimitive;
  buildRunFrame?: (row: ConnectorInstancePendingCallRecord) => Promise<McpRequestContext | null>;
  /** cinatra#6324 — a parked plain tool call: the tool's CURRENT planned owner
   * and outward declaration for this caller, and the run of the confirmed call.
   * Default: built from `hostPrimitives` under the rebuilt frame. */
  readToolIdentity?: (input: {
    toolName: string;
    surface: string;
    session: PendingCallDecisionSession;
    actor: ActorContext;
  }) => Promise<{ owner: PendingToolCallOwner; declaredOutward: unknown; target?: PrimitiveDispatchTarget } | null>;
  invokeTool?: (input: {
    toolName: string;
    args: Record<string, unknown>;
    surface: string;
    session: PendingCallDecisionSession;
    actor: ActorContext;
  }) => Promise<unknown>;
};

function resolveExecutorDeps(deps: PendingCallExecutorDeps = {}) {
  return {
    readRow: deps.readPendingCall ?? readPendingCall,
    consume: deps.consumePendingCall ?? consumePendingCall,
    deny: deps.denyPendingCall ?? denyPendingCall,
    record: deps.recordOutcome ?? recordOutcome,
    storeDeps: deps.storeDeps,
    verifyToken: deps.verifyToken ?? verifyPendingCallDecisionToken,
    invoke: deps.invoke ?? invokeConnectorInstanceTool,
    listTools: deps.listTools ?? listConnectorInstanceTools,
    buildInvokerDeps: deps.buildInvokerDeps ?? buildConnectorInstanceInvokerDeps,
    audit: deps.audit ?? logAuditEvent,
    executeTimeoutMs: deps.executeTimeoutMs ?? EXECUTE_TIMEOUT_MS,
    readToolIdentity:
      deps.readToolIdentity ??
      (deps.hostPrimitives ? readPlannedToolIdentity.bind(null, deps.hostPrimitives) : null),
    invokeTool:
      deps.invokeTool ?? (deps.hostPrimitives ? invokeHeldToolCall.bind(null, deps.hostPrimitives) : null),
  };
}

type ResolvedExecutorDeps = ReturnType<typeof resolveExecutorDeps>;

type AuditInput = {
  operation: string;
  decision: "allowed" | "denied";
  resourceId: string;
  userId: string;
  orgId: string;
  metadata: Record<string, unknown>;
};

async function writeAudit(d: ResolvedExecutorDeps, input: AuditInput): Promise<void> {
  await d.audit({
    resourceType: "connector_instance",
    resourceId: input.resourceId,
    actorPrincipalType: "human",
    actorPrincipalId: input.userId,
    organizationId: input.orgId,
    authSource: "mcp",
    operation: input.operation,
    decision: input.decision,
    policyVersion: CONFIRMATION_POLICY_VERSION,
    metadata: input.metadata,
  });
}

/** ids/codes-only row metadata for audit rows (never args/preview/endpoint). */
function rowMetadata(row: ConnectorInstancePendingCallRecord): Record<string, unknown> {
  return {
    pendingCallId: row.id,
    connectorKey: row.connectorKey,
    instanceId: row.instanceId,
    serverId: row.serverId,
    toolName: row.toolName,
    surface: row.surface,
    ...(row.causation ? { causation: row.causation } : {}),
  };
}

/** Bounded, secret-redacted result preview for `result_summary` (§3/§6.2). */
export function buildResultSummary(result: unknown): { ok: true; resultPreview: string } {
  const record =
    result !== null && typeof result === "object" && !Array.isArray(result)
      ? (result as Record<string, unknown>)
      : { value: result };
  return { ok: true, resultPreview: redactArgsPreview(record, RESULT_PREVIEW_MAX_BYTES) };
}

function decidedFromRow(
  row: ConnectorInstancePendingCallRecord,
  alreadyDecided: boolean,
): PendingCallDecisionResult {
  return {
    outcome: "decided",
    id: row.id,
    status: row.status,
    alreadyDecided,
    failureCode: row.failureCode,
    resultSummary: row.resultSummary,
  };
}

/**
 * Decide one pending call (§4.2). The caller (the chat server action) has
 * already established the LIVE cookie session and actor; everything here is
 * fail-closed: any verification miss is an opaque refusal + an audited
 * `pending_call_decision_rejected`, and no path reaches the wire except
 * through the single consume CAS.
 */
export async function decidePendingCall(
  input: {
    pendingCallId: string;
    action: PendingCallDecisionAction;
    token: string | null | undefined;
    session: PendingCallDecisionSession;
    actor: ActorContext;
  },
  deps: PendingCallExecutorDeps = {},
): Promise<PendingCallDecisionResult> {
  const d = resolveExecutorDeps(deps);
  const { session } = input;

  const rejected = async (reason: string, row?: ConnectorInstancePendingCallRecord) => {
    await writeAudit(d, {
      operation: "pending_call_decision_rejected",
      decision: "denied",
      resourceId: row?.instanceId ?? input.pendingCallId,
      userId: session.userId,
      orgId: session.orgId,
      metadata: {
        pendingCallId: input.pendingCallId,
        action: input.action,
        reason, // never token material
      },
    });
    return { outcome: "refused" } as const;
  };

  // ACTION GUARD (defense-in-depth beside the verifier's own fail-closed
  // unknown-action mapping): `action` arrives from a network-callable server
  // action, so the runtime value is validated HERE too, and execution below
  // is reachable ONLY through the explicit `confirm` branch — an unknown or
  // future action can never fall through to the consume CAS.
  if (input.action !== "confirm" && input.action !== "deny" && input.action !== "cancel") {
    return rejected("unknown_action");
  }

  // §4.2 step 2 — the served-card decision token: type/audience/TTL + the
  // row/user/org/session/action-family bindings, all fail-closed.
  const decision = d.verifyToken({
    token: input.token,
    expectedPendingCallId: input.pendingCallId,
    expectedUserId: session.userId,
    expectedOrgId: session.orgId,
    expectedSessionId: session.sessionId,
    expectedAction: input.action,
  });
  if (!decision) return rejected("token_invalid");

  // §4.2 step 3 — row read (lazy-flips stale state first) + REQUESTER-ONLY
  // ownership. All v1 decisions — confirm, deny, AND cancel — belong to the
  // user who parked the call; org-admin recourse is the org-disable switch.
  const row = await d.readRow(input.pendingCallId, d.storeDeps);
  if (!row) return rejected("not_found");
  if (row.userId !== session.userId || row.orgId !== session.orgId) {
    return rejected("ownership", row);
  }

  if (input.action === "deny" || input.action === "cancel") {
    const as = input.action === "deny" ? ("denied" as const) : ("cancelled" as const);
    const terminal = await d.deny(row.id, { decidedBy: session.userId, as }, d.storeDeps);
    if (!terminal) {
      // Already decided/expired — return the recorded state, transition nothing.
      const current = await d.readRow(row.id, d.storeDeps);
      return current ? decidedFromRow(current, true) : rejected("not_found");
    }
    await writeAudit(d, {
      operation: as === "denied" ? "pending_call_denied" : "pending_call_cancelled",
      decision: "denied",
      resourceId: row.instanceId,
      userId: session.userId,
      orgId: session.orgId,
      metadata: { ...rowMetadata(row), decidedBy: session.userId, role: "requester" },
    });
    return decidedFromRow(terminal, false);
  }

  // ── confirm — the ONLY branch that can reach execution ──────────────────
  if (input.action !== "confirm") {
    // Unreachable behind the action guard above; kept explicit so execution
    // is opt-in by construction, never a default fall-through.
    return rejected("unknown_action", row);
  }
  // §4.2 step 4 — THE exactly-once edge. 0 rows ⇒ someone already decided (or
  // expiry won): return the recorded outcome, never execute again.
  const executing = await d.consume(row.id, { decidedBy: session.userId }, d.storeDeps);
  if (!executing) {
    const current = await d.readRow(row.id, d.storeDeps);
    await writeAudit(d, {
      operation: "pending_call_confirm_replayed",
      decision: "denied",
      resourceId: row.instanceId,
      userId: session.userId,
      orgId: session.orgId,
      metadata: { ...rowMetadata(row), alreadyDecidedStatus: current?.status ?? "unknown" },
    });
    return current ? decidedFromRow(current, true) : rejected("not_found");
  }
  await writeAudit(d, {
    operation: "pending_call_confirmed",
    decision: "allowed",
    resourceId: row.instanceId,
    userId: session.userId,
    orgId: session.orgId,
    metadata: { ...rowMetadata(row), decidedBy: session.userId },
  });

  if (executing.callKind === "tool") {
    return executeConfirmedToolCall({ row: executing, session, actor: input.actor }, d);
  }
  return executeConfirmedCall({ row: executing, session, actor: input.actor }, d);
}

/** Terminalize + audit one execution outcome (normal AND late-upgrade path). */
async function recordAndAuditOutcome(
  d: ResolvedExecutorDeps,
  row: ConnectorInstancePendingCallRecord,
  session: PendingCallDecisionSession,
  input: {
    status: "executed" | "failed";
    failureCode?: string;
    resultSummary?: unknown;
    toctou?: boolean;
    durationMs?: number;
  },
): Promise<ConnectorInstancePendingCallRecord | null> {
  const recorded = await d.record(
    row.id,
    {
      status: input.status,
      failureCode: input.failureCode ?? null,
      ...(input.resultSummary !== undefined ? { resultSummary: input.resultSummary } : {}),
    },
    d.storeDeps,
  );
  if (!recorded) return null; // already terminal in another state — nothing to audit
  const operation = input.toctou
    ? "pending_call_toctou_denied"
    : input.status === "executed"
      ? "pending_call_executed"
      : "pending_call_execution_failed";
  await writeAudit(d, {
    operation,
    decision: input.status === "executed" ? "allowed" : "denied",
    resourceId: row.instanceId,
    userId: session.userId,
    orgId: session.orgId,
    metadata: {
      ...rowMetadata(row),
      ...(input.failureCode ? { failureCode: input.failureCode } : {}),
      ...(input.durationMs !== undefined ? { durationMs: input.durationMs } : {}),
      ...(recorded ? { lateUpgrade: recorded.lateUpgrade } : {}),
    },
  });
  return recorded.record;
}

/** cinatra#6324: how a confirmed call is told once it may have run: what it did is unknown. */
const OUTCOME_UNKNOWN = "outcome_unknown";

async function executeConfirmedCall(
  ctx: {
    row: ConnectorInstancePendingCallRecord;
    session: PendingCallDecisionSession;
    actor: ActorContext;
  },
  d: ResolvedExecutorDeps,
): Promise<PendingCallDecisionResult> {
  const { row, session } = ctx;
  const startedAt = Date.now();

  const failTerminal = async (failureCode: string, toctou: boolean) => {
    const recorded = await recordAndAuditOutcome(d, row, session, {
      status: "failed",
      failureCode,
      toctou,
      durationMs: Date.now() - startedAt,
    });
    return recorded
      ? decidedFromRow(recorded, false)
      : ({
          outcome: "decided",
          id: row.id,
          status: "failed",
          alreadyDecided: false,
          failureCode,
          resultSummary: null,
        } as const);
  };

  // The consumed row must still carry its full args (DB CHECK couples
  // status='executing' ↔ args present). Defensive refusal, never a crash.
  if (!row.args) return failTerminal("args_missing", true);

  // The SHARED runtime deps — the binder's exported builder, so resume-time
  // deps are the exact object graph park-time used — with the destructive
  // hook OMITTED: the confirmed call must not re-park; every other gate
  // (pin, live USE authority, presence, policy, transport) stays armed.
  const { destructiveHook: _omitted, ...invokerDeps } = d.buildInvokerDeps(row.connectorKey);
  void _omitted;

  const trustedActor = {
    actor: ctx.actor,
    userId: session.userId,
    orgId: session.orgId,
    // Rebuilt from the PERSISTED row (host data, never client input) so the
    // invoker's step-0 pin gate holds on the resume path too.
    connectorInstancePin: { connectorKey: row.connectorKey, instanceId: row.instanceId },
  };
  const primitiveName = row.primitiveName ?? `${row.connectorKey}_site_tool_call`;

  // cinatra#6324: a confirmed call may have run from the one line on that calls the site tool itself, when its
  // server and its catalog row are resolved and every check before it passed. The catalog reads before that line are
  // not the call. From there on, a call that does not end with a stored success is told as outcome unknown, also when
  // the site answered with an error or the connection for the call failed: that nothing ran is not claimed.
  let mayHaveRun = false;
  let timedOut = false;
  const callDeps: typeof invokerDeps = {
    ...invokerDeps,
    callWireTool: (call) => {
      mayHaveRun = true;
      return invokerDeps.callWireTool(call);
    },
  };
  const failureCodeOf = (err: unknown) =>
    mayHaveRun ? OUTCOME_UNKNOWN : err instanceof InvokerError ? err.code : "error";

  try {
    // §4.2 step 5a — execution-TARGET consent binding: pre-resolve through the
    // SAME resolver the invoke uses, stored serverId passed verbatim; a
    // repoint since park (e.g. staging→production) denies — the consent bound
    // to the MATERIAL execution target. URL string only; never the auth header.
    const resolved = await invokerDeps.resolveInstanceEndpoint(
      row.connectorKey,
      row.instanceId,
      row.serverId,
    );
    if (!resolved) return failTerminal("network_error", true);
    if (computeTargetFingerprint(resolved.endpoint) !== row.targetFingerprint) {
      return failTerminal("target_changed", true);
    }

    // §4.2 step 5b — tool-shape consent binding: re-resolve the tool from the
    // CURRENT catalog via the governed list (the same acquire path the invoke
    // runs) and recompute the shared fingerprint. Vanished ⇒ tool_not_found;
    // schema/annotation drift ⇒ tool_changed. Both: wire never called.
    // Page-bounded (CATALOG_LOOKUP_MAX_PAGES): a repeating/non-null cursor
    // from the remote catalog must eject fail-closed rather than spin this
    // request forever with the row stuck in `executing`.
    let cursor: string | undefined;
    let entry: { name: string; serverId: string; inputSchema: unknown; rawAnnotations: Record<string, unknown> } | undefined;
    let pagesFetched = 0;
    let budgetExceeded = false;
    for (;;) {
      if (pagesFetched >= CATALOG_LOOKUP_MAX_PAGES) {
        budgetExceeded = true;
        break;
      }
      const page = await d.listTools(
        {
          connectorKey: row.connectorKey,
          instanceId: row.instanceId,
          serverId: row.serverId,
          actor: trustedActor,
          primitiveName,
          sourceType: row.surface,
          ...(row.causation ? { causation: row.causation } : {}),
          ...(cursor ? { cursor } : {}),
        },
        invokerDeps,
      );
      pagesFetched += 1;
      entry = page.tools.find((t) => t.serverId === row.serverId && t.name === row.toolName);
      if (entry || !page.nextCursor) break;
      cursor = page.nextCursor;
    }
    if (budgetExceeded) return failTerminal("catalog_lookup_budget_exceeded", true);
    if (!entry) return failTerminal("tool_not_found", true);
    const currentToolFingerprint = computeToolFingerprint({
      name: entry.name,
      serverId: row.serverId,
      inputSchema: entry.inputSchema,
      rawAnnotations: entry.rawAnnotations,
    });
    if (currentToolFingerprint !== row.toolFingerprint) {
      return failTerminal("tool_changed", true);
    }

    // §4.2 step 6 — the full TOCTOU spine by construction: the INTACT governed
    // invoke (pin → LIVE USE authority → endpoint → presence → LIVE policy →
    // wire), under the executor-owned deadline. On deadline the row
    // terminalizes INDETERMINATE and the still-pending wire promise upgrades
    // it to the real outcome when it settles (store late-upgrade CAS).
    const invokePromise = d.invoke(
      {
        connectorKey: row.connectorKey,
        instanceId: row.instanceId,
        serverId: row.serverId,
        toolName: row.toolName,
        args: row.args,
        actor: trustedActor,
        primitiveName,
        sourceType: row.surface,
        intent: `confirmed:${row.id}`,
        ...(row.causation ? { causation: row.causation } : {}),
      },
      callDeps,
    );
    const settled = invokePromise.then(
      (result) => ({ ok: true as const, result }),
      (err: unknown) => ({ ok: false as const, err }),
    );
    let timer: ReturnType<typeof setTimeout> | undefined;
    const TIMED_OUT = Symbol("pending-call-execute-timeout");
    const raced = await Promise.race([
      settled,
      new Promise<typeof TIMED_OUT>((resolve) => {
        timer = setTimeout(() => resolve(TIMED_OUT), d.executeTimeoutMs);
      }),
    ]);
    if (timer) clearTimeout(timer);

    if (raced === TIMED_OUT) {
      // INDETERMINATE: the wire may still be running. Terminalize honestly and
      // let the settled promise late-upgrade to the truth (audited by the
      // store as pending_call_outcome_late; we add the executor-side row).
      timedOut = true;
      const interrupted = await failTerminal("execution_interrupted", false);
      void settled.then(async (outcome) => {
        try {
          if (outcome.ok) {
            await recordAndAuditOutcome(d, row, session, {
              status: "executed",
              resultSummary: buildResultSummary(outcome.result),
              durationMs: Date.now() - startedAt,
            });
          } else {
            const code = failureCodeOf(outcome.err);
            await recordAndAuditOutcome(d, row, session, {
              status: "failed",
              failureCode: code,
              toctou: TOCTOU_DENIAL_CODES.has(code),
              durationMs: Date.now() - startedAt,
            });
          }
        } catch (lateErr) {
          console.error("[pending-call-executor] late outcome record failed", lateErr);
        }
      });
      return interrupted;
    }

    if (raced.ok) {
      const recorded = await recordAndAuditOutcome(d, row, session, {
        status: "executed",
        resultSummary: buildResultSummary(raced.result),
        durationMs: Date.now() - startedAt,
      });
      return recorded
        ? decidedFromRow(recorded, false)
        : (await (async () => {
            const current = await d.readRow(row.id, d.storeDeps);
            return current
              ? decidedFromRow(current, true)
              : ({ outcome: "refused" } as const);
          })());
    }

    const code = failureCodeOf(raced.err);
    return failTerminal(code, TOCTOU_DENIAL_CODES.has(code));
  } catch (err) {
    // Any unexpected infrastructure failure (fingerprint list read, store
    // write, resolver crash) terminalizes fail-closed — the wire was never
    // reached past the CAS except through the guarded race above. A write can
    // fail here after the call ran (cinatra#6324), or while a call past its
    // time limit goes on and may still be sent.
    const code = timedOut ? OUTCOME_UNKNOWN : failureCodeOf(err);
    return failTerminal(code, TOCTOU_DENIAL_CODES.has(code));
  }
}

/**
 * cinatra#6324 — run a confirmed plain tool call: the tool's current planned
 * owner and outward declaration must still match the park (another owner or
 * version ⇒ `target_changed`, another or no outward declaration ⇒
 * `tool_changed`, no such tool ⇒ `tool_not_found`; none of them reach the
 * tool), then the PARKED arguments run once, inside the single-use release of
 * this row, under the executor-owned deadline (same indeterminate + late
 * upgrade handling as a connector call).
 */
async function executeConfirmedToolCall(
  ctx: {
    row: ConnectorInstancePendingCallRecord;
    session: PendingCallDecisionSession;
    actor: ActorContext;
  },
  d: ResolvedExecutorDeps,
): Promise<PendingCallDecisionResult> {
  const { row, session } = ctx;
  const startedAt = Date.now();
  const record = (status: "executed" | "failed", extra: { failureCode?: string; resultSummary?: unknown; toctou?: boolean }) =>
    recordAndAuditOutcome(d, row, session, { status, ...extra, durationMs: Date.now() - startedAt });
  const failTerminal = async (failureCode: string, toctou: boolean): Promise<PendingCallDecisionResult> => {
    const recorded = await record("failed", { failureCode, toctou });
    return recorded
      ? decidedFromRow(recorded, false)
      : { outcome: "decided", id: row.id, status: "failed", alreadyDecided: false, failureCode, resultSummary: null };
  };

  const args = row.args;
  if (!args) return failTerminal("args_missing", true);
  // Only the two surfaces a person decides in resume: `chat` as a delegated
  // chat request, `session` as the person's own session. Any other surface
  // (agent_run, public_site_widget, an unknown value) is refused, never run
  // under a wider frame than the one it was parked under.
  if (row.surface !== "chat" && row.surface !== "session") {
    return failTerminal("surface_not_resumable", true);
  }
  // No door to the host's primitives was passed in: refuse, never run.
  const readToolIdentity = d.readToolIdentity;
  const invokeTool = d.invokeTool;
  if (!readToolIdentity || !invokeTool) return failTerminal("tool_executor_unavailable", true);
  const frame = { toolName: row.toolName, surface: row.surface, session, actor: ctx.actor };
  // cinatra#6324: the call may have run once the line that starts its tool's handler was reached; before it, nothing
  // ran. From there on, a call that does not end with a stored success is told as outcome unknown.
  const release: Parameters<typeof runWithOutwardHoldRelease>[0] = { pendingCallId: row.id, toolName: row.toolName, args };
  let timedOut = false;
  const failureCode = () => (wasOutwardHoldReleaseStarted(release) ? OUTCOME_UNKNOWN : "error");

  try {
    const current = await readToolIdentity(frame);
    if (!current) return await failTerminal("tool_not_found", true);
    if (computeOutwardTargetFingerprint(current.owner) !== row.targetFingerprint) {
      return await failTerminal("target_changed", true);
    }
    if (
      current.declaredOutward === null ||
      current.declaredOutward === undefined ||
      computeOutwardToolFingerprint({ name: row.toolName, declaredOutward: current.declaredOutward }) !==
        row.toolFingerprint
    ) {
      return await failTerminal("tool_changed", true);
    }

    // What was checked above is what may run; the dispatch refuses anything else (cinatra#6324).
    release.checked = current.target;
    const settled = runWithOutwardHoldRelease(release, () => invokeTool({ ...frame, args })).then(
      (result) => ({ ok: true as const, result }),
      (err: unknown) => ({ ok: false as const, err }),
    );
    let timer: ReturnType<typeof setTimeout> | undefined;
    const TIMED_OUT = Symbol("pending-tool-call-execute-timeout");
    const raced = await Promise.race([
      settled,
      new Promise<typeof TIMED_OUT>((resolve) => {
        timer = setTimeout(() => resolve(TIMED_OUT), d.executeTimeoutMs);
      }),
    ]);
    if (timer) clearTimeout(timer);

    if (raced === TIMED_OUT) {
      timedOut = true;
      const interrupted = await failTerminal("execution_interrupted", false);
      void settled.then(async (outcome) => {
        try {
          await (outcome.ok
            ? record("executed", { resultSummary: buildResultSummary(outcome.result) })
            : record("failed", { failureCode: failureCode() }));
        } catch (lateErr) {
          console.error("[pending-call-executor] late tool outcome record failed", lateErr);
        }
      });
      return interrupted;
    }
    if (!raced.ok) return await failTerminal(failureCode(), false);
    const recorded = await record("executed", { resultSummary: buildResultSummary(raced.result) });
    if (recorded) return decidedFromRow(recorded, false);
    const now = await d.readRow(row.id, d.storeDeps);
    return now ? decidedFromRow(now, true) : { outcome: "refused" };
  } catch {
    // A write that fails past the time limit can leave a call that still goes on and may still start.
    return await failTerminal(timedOut ? OUTCOME_UNKNOWN : failureCode(), false);
  }
}

// ---------------------------------------------------------------------------
// cinatra#6324 — the default reads and the default run of a confirmed plain
// tool call.
//
// Both run under a request frame REBUILT from the persisted row and the
// decider's verified session — never from client input — with the restrictions
// of the surface the call was parked on: a `chat` park resumes as a delegated
// chat request (the same admission perimeter the model's call had), a
// `session` park as the person's own session, and any other surface is
// refused (`surface_not_resumable`). The run is the in-process
// `callHostPrimitive`, so the MCP boundary and the delegated-chat admission
// decide the confirmed call exactly as they decide every other one. The door
// (`callHostPrimitive`, `readCallerBoundToolPlan`) is passed in by the caller;
// the frame store comes from the request-context entry of the MCP server
// package, which holds no screen code.
// ---------------------------------------------------------------------------

type HeldToolCallFrameInput = {
  surface: string;
  session: { userId: string; orgId: string };
  actor: ActorContext;
};

function buildFrame(input: HeldToolCallFrameInput): McpRequestContext {
  const platformRole: "platform_admin" | "member" =
    input.actor.platformRole === "platform_admin" ? "platform_admin" : "member";
  const base = { userId: input.session.userId, orgId: input.session.orgId, platformRole };
  if (input.surface === "session") return base;
  // Fail closed: a surface that is neither `session` nor `chat` gets no frame.
  if (input.surface !== "chat") throw new Error("surface_not_resumable");
  return {
    ...base,
    delegatedActor: {
      delegation: "chat",
      userId: input.session.userId,
      orgId: input.session.orgId,
      platformRole,
    },
    delegatedRestricted: true,
  };
}

type HostPrimitives = NonNullable<PendingCallExecutorDeps["hostPrimitives"]>;

async function inFrame<T>(input: HeldToolCallFrameInput, fn: () => Promise<T>): Promise<T> {
  const { mcpRequestContextStorage } = await import("@cinatra-ai/mcp-server/request-context");
  return mcpRequestContextStorage.run(buildFrame(input), fn);
}

/** The tool's current planned owner and outward declaration for this caller, or null. */
async function readPlannedToolIdentity(
  host: HostPrimitives,
  input: HeldToolCallFrameInput & { toolName: string },
): Promise<{ owner: PendingToolCallOwner; declaredOutward: unknown; target: PrimitiveDispatchTarget } | null> {
  return inFrame(input, async () => {
    const plan = await host.readCallerBoundToolPlan(input.toolName);
    if (!plan) return null;
    const { kind, packageName, version, name } = plan.dispatchTarget;
    return { owner: { kind, packageName, version, name }, declaredOutward: plan.declaredOutward, target: plan.dispatchTarget };
  });
}

/** Run the confirmed call with its parked arguments. */
async function invokeHeldToolCall(
  host: HostPrimitives,
  input: HeldToolCallFrameInput & { toolName: string; args: Record<string, unknown> },
): Promise<unknown> {
  return inFrame(input, async () => host.callHostPrimitive(input.toolName, input.args, { actor: input.actor }));
}

// ---------------------------------------------------------------------------
// cinatra#6470: the release of ONE held call of an agent run.
// ---------------------------------------------------------------------------

export type RunToolCallRelease =
  /** The tool ran once with the held arguments; this is its whole answer. */
  | { outcome: "executed"; result: unknown }
  /** The call is used up. `refused`: the tool was not reached. Otherwise the tool failed, or no answer came in time. */
  | { outcome: "failed"; failureCode: string; refused: boolean; error?: unknown }
  /** Somebody decided this call before; nothing ran now. */
  | { outcome: "already_decided"; status: PendingCallStatus; failureCode: string | null }
  /** Nothing was decided and nothing ran: no such held call of this run, or the run is not running under the attempt
   * that made it. A call that waits goes on waiting. */
  | { outcome: "not_released"; reason: "not_found" | "run_not_running" | "tool_executor_unavailable" }
  /** The time limit passed before the release was ready to call the tool. The tool did not start and will not. The row
   * says what became of the call: it waits, somebody decided it, or it is used up. */
  | { outcome: "no_answer" };

/**
 * Let one held call of an agent run through to its tool (cinatra#6470): once, with the arguments that were held. The
 * run must be running again under the attempt that made the call. The caller has checked that `decidedBy` may decide.
 *
 * The call is taken with one conditional write before anything else can happen, so of two releases at the same time
 * one runs. A call that was taken is never put back: when the run or the person's rights changed since, when the
 * tool's registration changed since the hold, when the boundary refuses, or when the process ends in the middle, it
 * ends as failed. The time limit counts from the moment the release is asked for and covers everything up to the
 * answer to the caller. Past it, the release does not begin to take the call any more and the tool does not start. An
 * answer of the tool that arrives past it is late: the caller hears that no answer came in time, and the row says how it
 * ended. An end that cannot be written is thrown, except after the tool answered; past the time limit it is logged.
 * The call stays used up.
 *
 * @internal Only tests call it until the road that decides about a held call does.
 */
export async function releaseRunToolCall(
  input: { pendingCallId: string; runId: string; orgId: string; decidedBy: string },
  deps: PendingCallExecutorDeps = {},
): Promise<RunToolCallRelease> {
  const askedAt = performance.now();
  const { executeTimeoutMs } = resolveExecutorDeps(deps);
  let told = false;
  const inTime = () => !told && performance.now() - askedAt < executeTimeoutMs;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const limit = new Promise<null>((resolve) => {
    timer = setTimeout(() => { told = true; resolve(null); }, executeTimeoutMs);
  });
  try {
    return await releaseWithin({ inTime, limit }, input, deps);
  } finally {
    clearTimeout(timer);
  }
}

/** `limit` resolves to null when the time is over, `inTime` looks at the clock. The caller waits for nothing past it. */
async function releaseWithin(
  { inTime, limit }: { inTime: () => boolean; limit: Promise<null> },
  input: Parameters<typeof releaseRunToolCall>[0],
  deps: PendingCallExecutorDeps,
): Promise<RunToolCallRelease> {
  const d = resolveExecutorDeps(deps);
  const call = deps.callHeldRunPrimitive;
  if (!call) return { outcome: "not_released", reason: "tool_executor_unavailable" };
  const of = { runId: input.runId };
  const session = { userId: input.decidedBy, orgId: input.orgId, sessionId: "" };
  const audited = (row: ConnectorInstancePendingCallRecord, operation: string, decision: "allowed" | "denied", more: Record<string, unknown>) =>
    writeAudit(d, { operation, decision, resourceId: row.instanceId, userId: input.decidedBy, orgId: input.orgId,
      metadata: { ...rowMetadata(row), runId: input.runId, ...more } });

  /** The one wait of this release: for `step`, up to the time limit. The timer only wakes it, the clock decides: a step
   * that kept the process busy past the limit is late as well, also when it failed. A late step goes on, and the caller of
   * this function looks after its end. An error in time is thrown. */
  const upToLimit = async <T>(step: Promise<T>): Promise<{ late: true } | { late: false; value: T }> => {
    await Promise.race([step.catch(() => null), limit]);
    return inTime() ? { late: false, value: await step } : { late: true };
  };

  const ends = (release: RunToolCallRelease) => ({ ends: release });
  /** Everything before the tool: the call is read, checked and taken, or the release ends here. */
  const prepare = async () => {
    const row = await d.readRow(input.pendingCallId, d.storeDeps, of);
    if (!row || row.orgId !== input.orgId || row.callKind !== "tool" || row.surface !== RUN_HOLD_SURFACE) {
      return ends({ outcome: "not_released", reason: "not_found" });
    }
    const decidedBefore = async (now: ConnectorInstancePendingCallRecord): Promise<ReturnType<typeof ends>> => {
      await audited(row, "pending_call_confirm_replayed", "denied", { alreadyDecidedStatus: now.status });
      return ends({ outcome: "already_decided", status: now.status, failureCode: now.failureCode });
    };
    if (row.status !== "pending") return decidedBefore(row);
    const buildFrame = deps.buildRunFrame ?? (await import("@/lib/run-held-call-frame")).buildHeldRunCallFrame;
    const frame = await buildFrame(row);
    if (!frame) return ends({ outcome: "not_released", reason: "run_not_running" });
    const { mcpRequestContextStorage } = await import("@cinatra-ai/mcp-server/request-context");
    if (!inTime()) return ends({ outcome: "no_answer" });

    const startedAt = Date.now();
    const taken = await d.consume(row.id, { decidedBy: input.decidedBy, runId: input.runId }, d.storeDeps);
    if (!taken) {
      const now = await d.readRow(row.id, d.storeDeps, of);
      return now ? decidedBefore(now) : ends({ outcome: "not_released", reason: "not_found" });
    }
    const record = (status: "executed" | "failed", extra: { failureCode?: string; resultSummary?: unknown; toctou?: boolean }) =>
      recordAndAuditOutcome(d, taken, session, { status, ...extra, durationMs: Date.now() - startedAt });
    const failed = async (failureCode: string, refused: boolean, error?: unknown): Promise<RunToolCallRelease> => {
      await record("failed", { failureCode, toctou: refused });
      return { outcome: "failed", failureCode, refused, ...(error === undefined ? {} : { error }) };
    };
    try {
      await audited(taken, "pending_call_confirmed", "allowed", { decidedBy: input.decidedBy });
    } catch (err) {
      return ends(await failed("error", true, err)); // an audit log that reports a failure stops the release
    }
    const args = taken.args;
    if (!args) return ends(await failed("args_missing", true));
    return { taken, args, frame, buildFrame, mcpRequestContextStorage, record, failed };
  };
  const preparing = prepare();
  const prepared = await upToLimit(preparing);
  if (prepared.late) {
    // A preparation that stalled goes on. A call that it took, or takes right then, ends as not started.
    void preparing.then(async (late) => { if (!("ends" in late)) await late.failed("execution_not_started", true); })
      .catch((err) => console.error("[pending-call-executor] a release that went past its time limit did not end cleanly", err));
    return { outcome: "no_answer" };
  }
  const ready = prepared.value;
  if ("ends" in ready) return ready.ends;
  const { taken, args, frame, buildFrame, mcpRequestContextStorage, record } = ready;

  // What the frame holds can end while the call is taken and checked, so it is read once more after all that: the tool
  // runs in this one, and only when nothing in it changed. The write authority is made new each time and not compared.
  const frameNow = async (): Promise<McpRequestContext | null> => {
    const now = await buildFrame(taken);
    return now && isDeepStrictEqual({ ...now, orgWriteAuthority: null }, { ...frame, orgWriteAuthority: null }) ? now : null;
  };
  const changedSinceHold = (now: RunToolRegistration) => {
    const { kind, packageName, version, name } = now.owner;
    if (computeOutwardTargetFingerprint({ kind, packageName, version, name }) !== taken.targetFingerprint) return "target_changed";
    return computeRunToolFingerprint({ name: taken.toolName, inputSchema: now.inputSchema, markings: now.markings,
      declaredOutward: now.declaredOutward }) === taken.toolFingerprint ? null : "tool_changed";
  };
  type Ended = { ok: true; answer: Awaited<ReturnType<typeof call>> } | { ok: false; err: unknown };
  let refused: Extract<Ended, { ok: true }> | undefined;
  const ended = runWithOutwardHoldRelease({ pendingCallId: taken.id, toolName: taken.toolName, args, runId: input.runId }, () =>
    mcpRequestContextStorage.run(frame, () => call(taken.toolName, args, { changedSinceHold, frameNow, inTime })),
  ).then((answer): Ended => {
    const end = { ok: true as const, answer };
    if (answer.outcome === "refused") refused = end;
    return end;
  }, (err: unknown): Ended => ({ ok: false, err }));
  const came = await upToLimit(ended);
  // A refusal that is known is told also past the limit: the tool was not reached.
  const first = came.late ? refused : came.value;
  /** Waits for a write of the end. Past the time limit the write goes on, and what fails in it is logged. */
  const written = async (write: Promise<unknown>): Promise<void> => {
    if ((await upToLimit(write)).late) write.catch((err) => console.error("[pending-call-executor] the end of a released run call was not recorded", err));
  };
  if (!first) {
    const interrupted = record("failed", { failureCode: "execution_interrupted" });
    // Also when that could not be written: the call may still end, and its row then says how.
    void interrupted.catch(() => null).then(() => ended).then((late) => !late.ok ? record("failed", { failureCode: "error" })
      : late.answer.outcome === "refused" ? record("failed", { failureCode: late.answer.code, toctou: true })
      : record("executed", { resultSummary: buildResultSummary(late.answer.result) }),
    ).catch((err) => console.error("[pending-call-executor] late outcome of a released run call was not recorded", err));
    await written(interrupted);
    return { outcome: "failed", failureCode: "execution_interrupted", refused: false };
  }
  if (!first.ok) {
    await written(record("failed", { failureCode: "error" }));
    return { outcome: "failed", failureCode: "error", refused: false, error: first.err };
  }
  if (first.answer.outcome === "refused") {
    await written(record("failed", { failureCode: first.answer.code, toctou: true }));
    return { outcome: "failed", failureCode: first.answer.code, refused: true };
  }
  const { result } = first.answer;
  try {
    await written(record("executed", { resultSummary: buildResultSummary(result) }));
  } catch (err) {
    // The tool has run: its answer is the caller's also when it could not be written. The call stays used up.
    console.error("[pending-call-executor] outcome of a released run call was not recorded", err);
  }
  return { outcome: "executed", result };
}
