import "server-only";
// cinatra#6469: the calls an AI step left waiting for a person (cinatra#6468). The flow runtime will stop the run at a
// waiting step of its own after such a step; it does not do so yet. This module holds that step's name, the reading of
// the calls the stop is about, and the stop itself, for the answer to a run's first dispatch.
import { sql } from "drizzle-orm";
import { rowsOf } from "@cinatra-ai/org-write-kernel";
import { rememberLatestWayflowGateTask, rememberWayflowGateNodeClaim } from "@cinatra-ai/a2a";
import { verifyGateNodeClaim } from "@/lib/agent-run-token";
import { orgWriteLeaseSchemaName } from "@/lib/org-write/schema-name";
import type { OrgWriteAuthority } from "@cinatra-ai/org-write-kernel";
import { db } from "./db";
import { insertParkedDecision, reportComesAfterStop } from "./publish-decision-store";
import { runIsAtGeneration, transitionRunStatus } from "./run-transition";
import { RunTransitionError } from "./run-status";
import { updateAgentRunA2AContextId, type AgentRunRecord } from "./store";

/** The name of the waiting step after the AI step `<step>` begins with this prefix. An author may give a step such a name
 *  too, so the name alone says nothing: see `isPlacedWaitingStep`. */
const HELD_CALLS_GATE_NODE_PREFIX = "cinatra_held_calls_gate__";

/** The flow a first dispatch was sent to: the file its author wrote, as the runtime found it (absent when the runtime does
 *  not say), and the flow the runtime loaded, which also holds the steps it placed itself. */
export type DispatchedFlow = { mounted?: string; declared: string };

/** Whether the flow holds a component with this id, at any depth. A text that only says the id is none. */
function holdsComponent(flow: string, id: string): boolean {
  let found = false;
  JSON.parse(flow, (_key, value: unknown) => {
    const part = value as { component_type?: unknown; id?: unknown } | null;
    if (typeof part?.component_type === "string" && part.id === id) found = true;
    return value;
  });
  return found;
}

/**
 * Whether `node` is a waiting step the runtime placed: the flow it loaded holds the step, and the file of its author does
 * not. An author cannot write that. Every other step is the author's, whatever its name, and a pause there is an ordinary
 * one; so is a step of a flow that is not known whole.
 */
export function isPlacedWaitingStep(node: string, flow: DispatchedFlow | undefined): boolean {
  if (!node.startsWith(HELD_CALLS_GATE_NODE_PREFIX) || flow?.mounted === undefined) return false;
  return holdsComponent(flow.declared, node) && !holdsComponent(flow.mounted, node);
}

/**
 * The ids of the calls that wait after the AI step `stepId` of the run's present attempt, in the order they were made.
 * `tx` holds the lock of the run row, so no call can be left between this reading and its commit.
 */
export async function waitingCallIdsInTx(
  tx: Pick<typeof db, "execute">,
  step: { runId: string; orgId: string; stepId: string },
): Promise<string[]> {
  const schema = sql.identifier(orgWriteLeaseSchemaName());
  const answer = await tx.execute(sql`
    SELECT c.id FROM ${schema}.connector_instance_pending_call c
      JOIN ${schema}.agent_runs r ON r.id = c.run_id AND r.org_id = c.org_id
     WHERE c.run_id = ${step.runId} AND c.org_id = ${step.orgId} AND c.run_step_id = ${step.stepId} AND c.status = 'pending'
       AND c.run_generation = r.reset_generation AND c.run_attempt_id = r.execution_attempt_id
     ORDER BY c.created_at, c.id`);
  return (rowsOf(answer) as Array<{ id: string }>).map((row) => row.id);
}

/** Why a stop is not recorded. Thrown inside the move of the run, it rolls the move back. */
class StopRefused extends Error {
  constructor(readonly code: "late" | "no_waiting_call" | "unverified_claim") {
    super(code);
    this.name = "StopRefused";
  }
}
const FAILURE: Partial<Record<StopRefused["code"], string>> = {
  no_waiting_call: "held_calls_missing: the calls this step left for a person could not be found",
  unverified_claim: "publish_gate_unverified: the pause carries no verified step claim",
};
const NOT_RECORDED = "publish_decision_unrecorded: the publish decision could not be recorded";

/** A failed report of a stop whose end could not be written or checked. Nobody may end the run without a look at the stop. */
export class StopReportNotEndedError extends Error {
  constructor(cause: unknown) {
    super("the stop of a run for held calls could be neither recorded nor ended", { cause });
    this.name = "StopReportNotEndedError";
  }
}

const lostTheRun = (err: unknown): boolean => (err as { code?: unknown } | null)?.code === "stale_from_status";

/**
 * cinatra#6469: the answer to a run's first dispatch says that the run stands at the stop for held calls. ONE transaction
 * moves the run to pending_approval, reads the calls that wait, records the decision that names exactly those calls, and
 * names the task and the conversation of the stop on the run's row. The move locks the run row, and a call is only left
 * under a share lock on a `running` run: a call of the step that still waits is in the decision, and one that comes later
 * is refused. What each call would write stands in its own record only, so the decision has no card rows. It keeps the
 * whole id of the waiting step: it is never read as the decision of a publishing step.
 *
 * The runtime can tell a stop twice, and the run may have gone on from it to a later one by then. So nothing of the stop
 * is written outside that transaction, but for the two Redis keys that name the gate the run waits at: they are written
 * inside it, before the commit. The run leaves this stop only after the commit, so what a later stop writes there comes
 * after it. A key that cannot be written rolls the stop back. Then, or when the commit itself fails, a key can name a task
 * the run does not wait at: the next pause overwrites the one for the latest task, and the other is only read for its own.
 * The outputs of the finished steps are written before that transaction, each under a lock of the run at this attempt and
 * only while this stop is not recorded.
 *
 * Whatever fails here, the run is ended as failed only if it stands as the report found it and no stop is
 * recorded; both are asked in the transaction of that move. When something the run produced needs a review, the run
 * waits for that first and fails after it (cinatra#3007), under the same two conditions. A fault in the end itself is a
 * StopReportNotEndedError.
 *
 * Answers "changed-nothing" when a stop is recorded already, answered or not, whatever task the report names, when the run
 * is in another leg by now, or when a retry had set the run back when its generation was read, else "handled": the caller then records the end of the run's leg, which lands only on the same attempt.
 */
export async function tellStopForHeldCalls(args: {
  run: AgentRunRecord;
  fromStatus: Parameters<typeof transitionRunStatus>[1];
  task: { id: string; contextId?: string | null };
  /** What the pause claims, as the answer carries it. The signature may be missing or wrong. */
  claim: { node: string; attestation: string };
  attemptGeneration: number;
  /** The leg this dispatch started. */
  leg: number;
  authority: OrgWriteAuthority;
  /** Stores what the finished steps handed over, as at every pause, but only while the run is at this attempt and
   *  `refused`, asked under the lock of the run, says no. Never throws. */
  storeStepOutputs: (refused: (tx: typeof db) => Promise<boolean>) => Promise<void>;
  /** Tells the run's log the error it ended with. */
  announceFailed: (error: string) => Promise<void>;
}): Promise<"handled" | "changed-nothing"> {
  const { run, fromStatus, task, claim, attemptGeneration, authority } = args;
  /** Is this report late: a stop of its leg or of a later one is recorded, or the run is in another leg by now? */
  const late = (tx?: typeof db) => reportComesAfterStop(run.id, args.leg, tx);
  const refuseIfLate = async (tx: typeof db) => {
    if (await late(tx)) throw new StopRefused("late");
  };
  let outputsStored = false;
  const storeOutputs = async () => {
    outputsStored = true;
    await args.storeStepOutputs(late);
  };
  const stop = async (): Promise<"handled" | "changed-nothing"> => {
    if (await late()) return "changed-nothing";
    if (!(await runIsAtGeneration({ runId: run.id, orgId: run.orgId, attemptGeneration }))) return "changed-nothing";
    await storeOutputs();
    const contextId = task.contextId || run.a2aContextId;
    if (verifyGateNodeClaim({ key: process.env.CINATRA_CONTEXT_ATTEST_KEY, contextId, taskId: task.id, claim }) === null) {
      throw new StopRefused("unverified_claim");
    }
    await transitionRunStatus(run.id, fromStatus, "pending_approval", {
      attemptGeneration,
      pauseTaskId: task.id,
      inTransaction: async (tx) => {
        await refuseIfLate(tx);
        const heldCallIds = await waitingCallIdsInTx(tx, { runId: run.id, orgId: run.orgId, stepId: claim.node.slice(HELD_CALLS_GATE_NODE_PREFIX.length) });
        if (heldCallIds.length === 0) throw new StopRefused("no_waiting_call");
        const { inserted } = await insertParkedDecision({
          orgId: run.orgId, runId: run.id, nodeId: claim.node, gateTaskId: task.id, a2aContextId: contextId ?? null,
          surfacedValues: { heldCallIds, leg: args.leg }, declaredRows: null, attemptGeneration,
        }, tx);
        if (!inserted) throw new Error("a decision of another leg stands at this step and task");
        // Always written: another answer may have named another conversation since this run was read. The resume reads it here.
        if (contextId) await updateAgentRunA2AContextId(run.id, contextId, tx);
        await rememberLatestWayflowGateTask(run.id, task.id);
        await rememberWayflowGateNodeClaim(run.id, task.id, claim);
      },
    }, authority);
    return "handled";
  };
  /** Another report may have moved the run on, or another act: only the first is told by its decision. */
  const lookAgain = async () => ((await late()) ? "changed-nothing" : "handled");
  const end = async (err: unknown): Promise<"handled" | "changed-nothing"> => {
    if (err instanceof StopRefused && err.code === "late") return "changed-nothing";
    if (lostTheRun(err)) return lookAgain();
    if (!(err instanceof StopRefused)) console.warn(`[held-calls] run=${run.id} task=${task.id}: the stop could not be recorded (${err instanceof Error ? err.name : typeof err})`);
    // The first looks failed before the outputs were stored. A run that ends without them would leave its repair with nothing.
    if (!outputsStored) await storeOutputs();
    const error = (err instanceof StopRefused && FAILURE[err.code]) || NOT_RECORDED;
    const { holdRunForProducedReview, isUnpersistedHold } = await import("./run-produced-review-hold");
    const review = await holdRunForProducedReview({ runId: run.id, orgId: run.orgId, fromStatus, stepResults: [], withheld: { status: "failed", error }, attemptGeneration,
      inTransaction: async (tx) => {
        if (await late(tx)) throw new RunTransitionError({ code: "stale_from_status", runId: run.id, from: fromStatus, to: "pending_approval" });
      } }, authority);
    if (isUnpersistedHold(review)) throw new Error("the wait for the review of what the run produced could not be recorded");
    if (review.held) return lookAgain();
    try {
      await transitionRunStatus(run.id, fromStatus, "failed",
        { error, completedAt: new Date(), attemptGeneration, endParkedDecisions: true, inTransaction: refuseIfLate }, authority);
    } catch (fault) {
      if (fault instanceof StopRefused) return "changed-nothing";
      if (lostTheRun(fault)) return lookAgain();
      throw fault;
    }
    await args.announceFailed(error);
    return "handled";
  };
  try {
    return await stop();
  } catch (err) {
    return end(err).catch((fault: unknown) => { throw new StopReportNotEndedError(fault); });
  }
}
