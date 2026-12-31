import "server-only";
// cinatra#6469: the calls an AI step left waiting for a person (cinatra#6468), and the stop of the run for them, told by
// the answer to the run's first dispatch. The flow runtime does not stop there yet, so no run comes here today.
import { sql } from "drizzle-orm";
import { rowsOf } from "@cinatra-ai/org-write-kernel";
import { rememberLatestWayflowGateTask, rememberWayflowGateNodeClaim } from "@cinatra-ai/a2a";
import { readAnswerText, verifyGateNodeClaim } from "@/lib/agent-run-token";
import { orgWriteLeaseSchemaName } from "@/lib/org-write/schema-name";
import type { OrgWriteAuthority } from "@cinatra-ai/org-write-kernel";
import type { db } from "./db";
import { insertParkedDecision, reportComesAfterStop } from "./publish-decision-store";
import { transitionRunStatus } from "./run-transition";
import { updateAgentRunA2AContextId, type AgentRunRecord } from "./store";

/**
 * The ids of the calls that wait after the AI step `stepId` of the run's present attempt, in the order they were made.
 * `tx` holds the lock of the run row, so no call can be left between this reading and its commit.
 */
async function waitingCallIdsInTx(tx: Pick<typeof db, "execute">, step: { runId: string; orgId: string; stepId: string }): Promise<string[]> {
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
  unverified_claim: "publish_gate_unverified: the stop for held calls could not be verified",
};
const NOT_RECORDED = "publish_decision_unrecorded: the publish decision could not be recorded";

/** A failed report of a stop whose end could not be written. Nobody may end the run without a look at the stop. */
export class StopReportNotEndedError extends Error {
  constructor(cause: unknown) {
    super("the stop of a run for held calls could be neither recorded nor ended", { cause });
    this.name = "StopReportNotEndedError";
  }
}

/** The move found the run elsewhere (another report or act was first, or a retry set it back), or found its stop recorded. */
const changesNothing = (err: unknown): boolean =>
  err instanceof StopRefused ? err.code === "late" : (err as { code?: unknown } | null)?.code === "stale_from_status";

/**
 * Whom the report names, each field read by `readAnswerText`, or null when it is no stop: the task has an id and waits,
 * and its conversation is a text or left out. Only then the run's own conversation stands in, the one that was sent.
 */
function readStopReport(task: { id: unknown; contextId?: unknown; status?: { state?: unknown } }, sentContextId: string | null | undefined) {
  const [taskId, conversation, state] = [readAnswerText(task.id)?.text, readAnswerText(task.contextId), readAnswerText(task.status?.state)?.text];
  // The runtime waits at its stop: no other state of the task is one, whatever is signed.
  if (!taskId || !conversation || state !== "input-required") return null;
  return { taskId, contextId: conversation.text ?? sentContextId };
}

/**
 * cinatra#6469: the runtime says, by an `h1` claim (src/lib/agent-run-token.ts), that the run stands at its stop after the
 * AI step `claim.node`. ONE transaction moves the run to pending_approval, reads the calls of that step that wait,
 * records the decision that names exactly those calls, and names the task and the conversation of the stop on the run's
 * row. The move locks the run row, and a call is only left under a share lock on a `running` run: a call of the step that
 * still waits is in the decision, and one that comes later is refused. What each call would write stands in its own
 * record only, so the decision has no card rows.
 *
 * The two Redis keys that name the gate the run waits at are written inside that transaction, before the commit. The run
 * leaves this stop only after the commit, so what a later stop writes there comes after it. A key that cannot be written
 * rolls the stop back. Then, or when the commit itself fails, a key can name a task the run does not wait at: the next
 * pause overwrites the one for the latest task, and the other is only read for its own.
 *
 * A stop that cannot be recorded ends the run as failed. Both moves land only while the run stands as the report found
 * it, at the same attempt and leg, with no stop of this leg or of a later one recorded; any other report changes nothing. A fault
 * in the end itself is a StopReportNotEndedError.
 */
export async function tellStopForHeldCalls(args: {
  run: AgentRunRecord;
  fromStatus: Parameters<typeof transitionRunStatus>[1];
  /** The answer, raw: any field of it can be missing or malformed. */
  task: Parameters<typeof readStopReport>[0];
  /** What the pause claims, raw: any part of it can be missing or wrong. */
  claim: unknown;
  attemptGeneration: number;
  /** The leg this dispatch started. */
  leg: number;
  authority: OrgWriteAuthority;
  /** Tells the run's log the error it ended with. */
  announceFailed: (error: string) => Promise<void>;
}): Promise<void> {
  const { run, fromStatus, task, claim, attemptGeneration, leg, authority } = args;
  const refuseIfLate = async (tx: typeof db) => {
    if (await reportComesAfterStop(run.id, leg, tx)) throw new StopRefused("late");
  };
  try {
    const report = readStopReport(task, run.a2aContextId);
    const stepId = report && verifyGateNodeClaim({ key: process.env.CINATRA_CONTEXT_ATTEST_KEY, ...report, claim, form: "h1" });
    // A verified claim has a conversation: the signature is over it.
    if (!report?.contextId || !stepId) throw new StopRefused("unverified_claim");
    const { taskId, contextId } = report;
    await transitionRunStatus(run.id, fromStatus, "pending_approval", {
      attemptGeneration,
      pauseTaskId: taskId,
      inTransaction: async (tx) => {
        await refuseIfLate(tx);
        const heldCallIds = await waitingCallIdsInTx(tx, { runId: run.id, orgId: run.orgId, stepId });
        if (heldCallIds.length === 0) throw new StopRefused("no_waiting_call");
        const { inserted } = await insertParkedDecision({
          // A name of its own beside the column: this is not the decision of a publishing step.
          orgId: run.orgId, runId: run.id, nodeId: `held_calls:${stepId}`, gateTaskId: taskId, a2aContextId: contextId,
          surfacedValues: { heldCallIds }, heldCallsLeg: leg, attemptGeneration,
        }, tx);
        if (!inserted) throw new Error("a decision of another leg stands at this step and task");
        // Always written: another answer may have named another conversation since this run was read. The resume reads it here.
        await updateAgentRunA2AContextId(run.id, contextId, tx);
        await rememberLatestWayflowGateTask(run.id, taskId);
        await rememberWayflowGateNodeClaim(run.id, taskId, claim as { node: string; attestation: string }); // verified above
      },
    }, authority);
  } catch (err) {
    if (changesNothing(err)) return;
    if (!(err instanceof StopRefused)) console.warn(`[held-calls] run=${run.id} task=${task.id}: the stop could not be recorded (${err instanceof Error ? err.name : typeof err})`);
    const error = (err instanceof StopRefused && FAILURE[err.code]) || NOT_RECORDED;
    try {
      await transitionRunStatus(run.id, fromStatus, "failed",
        { error, completedAt: new Date(), attemptGeneration, endParkedDecisions: true, inTransaction: refuseIfLate }, authority);
    } catch (fault) {
      if (changesNothing(fault)) return;
      throw new StopReportNotEndedError(fault);
    }
    await args.announceFailed(error);
  }
}
