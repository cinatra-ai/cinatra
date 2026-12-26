import "server-only";
import { and, eq } from "drizzle-orm";
import type { OrgWriteAuthority } from "@cinatra-ai/org-write-kernel";
import type { AgentRunRecord } from "./agent-run-record";
import { db } from "./db";
import { deadSendPredicate, settlePauseSend, takeOverDeadSend } from "./run-pause-claim";
import { dispatchRunWaitTransition } from "./run-wait-notifier";
import { agentRuns } from "./schema";
import { readAgentRunById, readAgentTemplateById, transitionRunStatus } from "./store";
import { createWayflowFetch, resolveWayflowUrl } from "./wayflow-url";

// ---------------------------------------------------------------------------
// cinatra#5983 — THE DEAD-SENDER SWEEP: a run whose sender died does not stay `running` for ever.
// ---------------------------------------------------------------------------
//
// The publish card's Allow, the ordinary approve (Continue) and the resume tool move the run `pending_approval → running` (the fence, which starts
// the sender's alive time) and then send the person's answer to the flow runtime; their keeper renews the alive time
// every 100 seconds while the sender lives (run-pause-claim.ts keepSenderAlive). Every status change clears the time,
// and a fence of a road that keeps none clears it too, so the time always belongs to the send the run holds now.
//
// A run is a dead send (run-pause-claim.ts deadSendPredicate) when it is `running` and either
//   - its sender's token is still in phase `sending` and the alive time is older than SENDER_ALIVE_STALE_SECONDS, but
//     not older than the fence of this send (the process stopped after the fence: before the send, during it, or while
//     it handled the reply), or
//   - it holds no token and its alive time is the epoch (the sender settled after its send or the handling of the reply
//     threw; that settle sets the epoch, so the next pass takes it).
// For each, the sweep first takes the send over (takeOverDeadSend: one guarded UPDATE that writes the sweep's own
// token while the row still holds what the sweep read and the time is still old). From then on every fenced write of
// the old sender is refused (run-send-fence.ts), and a sender that was only slow cannot write a late reply.
// Then it asks the flow runtime for the task the run waits at:
//   - a final state of that task (completed or failed, with the run's task and context) goes to the ordinary handler;
//   - any other answer ends the run as failed, through the same handler, with a reason a person can read: the runtime
//     does not know the task, or it cannot tell the reply (the reply has its own task id, which the host learns only
//     from the reply), or it cannot be reached.
// Every write of that handling carries the sweep's token, so a stop that lands meanwhile wins and the sweep writes
// nothing more. The sweep runs on the unfenced ~30-second resume-delivery loop (artifact-review-resume-delivery.ts
// sweepDeadSendersOnce), under that loop's system dispatch authority.

/** At most this many dead sends per pass. */
const SWEEP_BATCH_LIMIT = 25;
/** How long one question to the flow runtime may take. */
const RUNTIME_ASK_TIMEOUT_MS = 30_000;

/** The reasons a person reads on the run. They say only what the sweep knows on every road that reaches it: the
 *  answer may never have been sent (a stop between the fence and the send, a refused connection), may have been sent
 *  and its reply lost, or may have been handled in part. So they never say that the answer was or was not sent, that
 *  the sending process stopped, or that anything was or was not published. They name no task, token or address. */
export const DEAD_SEND_REASON = {
  unknown:
    "Cinatra could not confirm that your answer reached the flow, and the flow no longer knows this step of the run " +
    "(its runtime may have restarted), so the run was ended. Start it again.",
  notFinal:
    "Cinatra could not confirm that your answer reached the flow or what the flow did with it, so the run was ended. " +
    "Start it again.",
  unreachable:
    "Cinatra could not confirm that your answer reached the flow, and the flow could not be asked, so the run was " +
    "ended. Start it again.",
} as const;

/** What the flow runtime says about the task a run waits at. */
export type RuntimeAnswer =
  | { readonly kind: "final"; readonly task: DeadSendTask }
  | { readonly kind: "unknown" }
  | { readonly kind: "not-final" }
  | { readonly kind: "unreachable" };

type DeadSendTask = {
  id: string;
  contextId?: string;
  status?: { state: string; message?: { parts?: Array<{ kind?: string; text?: string }> } };
  history?: unknown[];
};

/** A run the sweep read as a dead send. */
export type DeadSendCandidate = { readonly runId: string; readonly orgId: string; readonly token: string | null };

export type DeadSendOutcome = "alive" | "gone" | "handed-final" | "failed";

export type DeadSenderSweepSummary = {
  swept: number;
  /** The take-over did not land: the sender wrote its alive time again, or the run moved on. */
  alive: number;
  /** Taken over, but the run had already left `running`. */
  gone: number;
  /** The runtime's final state of the task went to the ordinary handler. */
  handedFinal: number;
  /** Ended as failed with a reason a person can read. */
  failed: number;
  /** An error while handling one run; logged, the run is taken again by a later pass. */
  errors: number;
};

/** The task-not-found answer of the A2A client (the SDK's TaskNotFoundError, or its JSON-RPC code). */
function isTaskNotFound(err: unknown): boolean {
  const e = err as { name?: unknown; code?: unknown; errorResponse?: { error?: { code?: unknown } } } | null;
  return e?.name === "TaskNotFoundError" || e?.code === -32001 || e?.errorResponse?.error?.code === -32001;
}

/**
 * Asks the flow runtime for the task the run waits at (`a2a_task_id`). The WHOLE probe (the template read, the client
 * with its agent-card discovery, and the task read) is bounded by RUNTIME_ASK_TIMEOUT_MS: one signal aborts every
 * request of the probe (the discovery fetch included, through the fetch the client is given), and the probe is raced
 * against the same bound, so a runtime that never answers costs the sweep at most that long and reads as "could not be
 * asked". The probe runs after the take-over committed, so it holds no row lock.
 */
export async function askFlowRuntime(
  run: AgentRunRecord,
  opts?: { /** TEST-ONLY bound override (production: RUNTIME_ASK_TIMEOUT_MS). */ readonly timeoutMs?: number },
): Promise<RuntimeAnswer> {
  const taskId = run.a2aTaskId;
  if (!taskId) return { kind: "not-final" };
  const boundMs = opts?.timeoutMs ?? RUNTIME_ASK_TIMEOUT_MS;
  const signal = AbortSignal.timeout(boundMs);
  const probe = async (): Promise<RuntimeAnswer> => {
    const template = await readAgentTemplateById(run.templateId);
    if (!template?.packageName || template.sourceType !== "internal") return { kind: "unreachable" };
    const { createExternalA2AClient } = await import("@cinatra-ai/a2a");
    const wayflowFetch = createWayflowFetch();
    const boundedFetch: typeof fetch = (input, init) =>
      wayflowFetch(input, { ...init, signal: init?.signal ? AbortSignal.any([init.signal, signal]) : signal });
    const client = await createExternalA2AClient({
      agentUrl: resolveWayflowUrl(template.packageName),
      timeoutMs: boundMs,
      fetchImpl: boundedFetch,
      signal,
    });
    const task = (await client.getTask(taskId, { signal })) as unknown as DeadSendTask;
    const state = task?.status?.state;
    if (task?.id === taskId && task.contextId === run.a2aContextId && (state === "completed" || state === "failed")) {
      return { kind: "final", task };
    }
    return { kind: "not-final" };
  };
  let timer: ReturnType<typeof setTimeout> | undefined;
  const bound = new Promise<RuntimeAnswer>((resolve) => {
    timer = setTimeout(() => resolve({ kind: "unreachable" }), boundMs);
  });
  try {
    return await Promise.race([
      probe().catch((err: unknown): RuntimeAnswer => (isTaskNotFound(err) ? { kind: "unknown" } : { kind: "unreachable" })),
      bound,
    ]);
  } finally {
    clearTimeout(timer);
  }
}

/** The failed task the ordinary handler ends the run with: the run's own task and context, the reason as its text. */
function failedTask(run: AgentRunRecord, taskId: string, reason: string): DeadSendTask {
  return {
    id: taskId,
    ...(run.a2aContextId ? { contextId: run.a2aContextId } : {}),
    status: { state: "failed", message: { parts: [{ kind: "text", text: reason }] } },
  };
}

/** The dead sends of this pass, read without a lock; each is checked again by its take-over. */
export async function listDeadSends(limit = SWEEP_BATCH_LIMIT): Promise<DeadSendCandidate[]> {
  const rows = await db
    .select({ runId: agentRuns.id, orgId: agentRuns.orgId, token: agentRuns.pauseClaimToken })
    .from(agentRuns)
    .where(and(eq(agentRuns.status, "running"), deadSendPredicate()))
    .limit(limit);
  return rows.flatMap((r) => (r.orgId ? [{ runId: r.runId, orgId: r.orgId, token: r.token ?? null }] : []));
}

/**
 * Ends ONE dead send (see the module comment). A database or handler error throws; the run then holds the sweep's
 * token with a fresh alive time, so a later pass takes it again once that time is old.
 */
export async function endDeadSend(
  candidate: DeadSendCandidate,
  authority: OrgWriteAuthority,
  opts?: { readonly askRuntime?: (run: AgentRunRecord) => Promise<RuntimeAnswer> },
): Promise<DeadSendOutcome> {
  const taken = await takeOverDeadSend(candidate, authority);
  if (taken.kind !== "taken") return "alive";
  const run = await readAgentRunById(candidate.runId);
  if (!run || run.status !== "running") return "gone";
  const answer = await (opts?.askRuntime ?? askFlowRuntime)(run);
  const { handleWayflowTaskState } = await import("./execution");
  const handle = (task: DeadSendTask) =>
    handleWayflowTaskState({
      runId: run.id,
      run,
      fromStatus: "running",
      task: task as never,
      authority,
      pauseClaimToken: taken.token,
    });
  let outcome: DeadSendOutcome;
  if (answer.kind === "final") {
    await handle(answer.task);
    outcome = "handed-final";
  } else {
    const reason =
      answer.kind === "unknown" ? DEAD_SEND_REASON.unknown
      : answer.kind === "unreachable" ? DEAD_SEND_REASON.unreachable
      : DEAD_SEND_REASON.notFinal;
    if (run.a2aTaskId) {
      await handle(failedTask(run, run.a2aTaskId, reason));
    } else {
      await transitionRunStatus(run.id, "running", "failed",
        { error: reason, completedAt: new Date(), sendFence: { token: taken.token } }, authority);
    }
    outcome = "failed";
  }
  // The handling's status edge cleared the sweep's token (seam rule 1); a handling that moved nothing gives it back.
  await settlePauseSend({ runId: run.id, orgId: candidate.orgId, token: taken.token }, authority);
  await dispatchRunWaitTransition({ runId: run.id, from: "pending_approval", to: "running", humanWaitGate: false });
  console.warn(`[dead-sender-sweep] run=${run.id}: its sender was dead; ${outcome === "handed-final" ? "the runtime's final state was handled" : `ended as failed (${answer.kind})`}`);
  return outcome;
}

/** One pass of the sweep. Never throws for one run: its error is logged and counted. */
export async function sweepDeadSenders(args: {
  readonly authorityFor: (orgId: string) => OrgWriteAuthority;
  readonly askRuntime?: (run: AgentRunRecord) => Promise<RuntimeAnswer>;
  readonly limit?: number;
}): Promise<DeadSenderSweepSummary> {
  const summary: DeadSenderSweepSummary = { swept: 0, alive: 0, gone: 0, handedFinal: 0, failed: 0, errors: 0 };
  const candidates = await listDeadSends(args.limit);
  for (const candidate of candidates) {
    summary.swept += 1;
    try {
      const outcome = await endDeadSend(candidate, args.authorityFor(candidate.orgId), { askRuntime: args.askRuntime });
      if (outcome === "alive") summary.alive += 1;
      else if (outcome === "gone") summary.gone += 1;
      else if (outcome === "handed-final") summary.handedFinal += 1;
      else summary.failed += 1;
    } catch (err) {
      summary.errors += 1;
      console.error(`[dead-sender-sweep] run=${candidate.runId}: not ended this pass (${err instanceof Error ? err.name : "error"})`);
    }
  }
  return summary;
}
