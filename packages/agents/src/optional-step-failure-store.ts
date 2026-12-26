import "server-only";
// cinatra#6415: the tolerated failures of the steps a run's agents declared optional. The flow runtime records each one
// here (src/app/api/agents/optional-step-failure) before the run goes on with the step's next step; a failure that is
// not recorded stops the run (docker/wayflow/agent_loader.py). Nothing here logs or throws a recorded value.
import { randomUUID } from "node:crypto";
import { and, eq } from "drizzle-orm";
import type { VerifiedExecutedRunSource } from "@cinatra-ai/sdk-extensions";
import { readCurrentRunStepToolPolicy } from "./agent-run-serde";
import { db } from "./db";
import { agentRunOptionalStepFailures, agentRuns } from "./schema";
import { findOptionalStepOfFailure, type OptionalFailureKind } from "./validate-oas-runtime-invariants";

/** Why a failure is not recorded: the run no longer runs under the proof's attempt and source, or the failing call is
 *  inside no step that its agent declared optional for this kind of failure. */
export type OptionalStepFailureRefusalCode = "run_not_running" | "step_not_optional";

export class OptionalStepFailureRefusal extends Error {
  constructor(readonly code: OptionalStepFailureRefusalCode) {
    super(code);
    this.name = "OptionalStepFailureRefusal";
  }
}

/** The longest code and sentence kept; the runtime bounds both already (agent_loader.py). */
export const OPTIONAL_STEP_FAILURE_CODE_MAX = 200;
export const OPTIONAL_STEP_FAILURE_SENTENCE_MAX = 1000;

/**
 * Record one tolerated failure. `proof` is the failing call's verified signed identity (its step is the failing
 * call's node). The run must still run under the proof's attempt and source (the run's bound policy, read in the
 * statement that proves it current), and the run's declaration source must hold that call inside a step its agent
 * declared optional for `kind` (`findOptionalStepOfFailure`). The row is written while the run row is held, so a run
 * stopped at the same time is refused. Throws OptionalStepFailureRefusal for either refusal.
 */
export async function recordOptionalStepFailure(input: {
  runId: string;
  orgId: string;
  proof: VerifiedExecutedRunSource;
  kind: OptionalFailureKind;
  code: string;
  sentence: string;
}): Promise<{ step: string }> {
  let source: string;
  try {
    source = (await readCurrentRunStepToolPolicy(input.runId, input.orgId, input.proof)).source;
  } catch {
    throw new OptionalStepFailureRefusal("run_not_running");
  }
  let document: unknown;
  try {
    document = JSON.parse(source);
  } catch {
    throw new OptionalStepFailureRefusal("step_not_optional");
  }
  const found = findOptionalStepOfFailure(document, input.proof.stepId, input.kind);
  if (!found) throw new OptionalStepFailureRefusal("step_not_optional");
  await db.transaction(async (tx) => {
    const [run] = await tx
      .select({ id: agentRuns.id })
      .from(agentRuns)
      .where(and(
        eq(agentRuns.id, input.runId),
        eq(agentRuns.orgId, input.orgId),
        eq(agentRuns.status, "running"),
        eq(agentRuns.executionAttemptId, input.proof.executionAttemptId),
      ))
      .for("share");
    if (!run) throw new OptionalStepFailureRefusal("run_not_running");
    await tx.insert(agentRunOptionalStepFailures).values({
      id: randomUUID(),
      runId: input.runId,
      orgId: input.orgId,
      executionAttemptId: input.proof.executionAttemptId,
      stepId: found.step,
      nodeId: input.proof.stepId,
      kind: input.kind,
      errorCode: input.code.slice(0, OPTIONAL_STEP_FAILURE_CODE_MAX),
      sentence: input.sentence.slice(0, OPTIONAL_STEP_FAILURE_SENTENCE_MAX),
    }).onConflictDoNothing({
      // A replay of the same signed record inside its lifetime is answered as recorded and adds no row.
      target: [agentRunOptionalStepFailures.runId, agentRunOptionalStepFailures.executionAttemptId, agentRunOptionalStepFailures.nodeId],
    });
  });
  return { step: found.step };
}
