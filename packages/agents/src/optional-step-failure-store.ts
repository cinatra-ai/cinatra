import "server-only";
// cinatra#6415: the tolerated failures of the steps a run's agents declared optional. The flow runtime records each one
// here (src/app/api/agents/optional-step-failure) before the run goes on with the step's next step; a failure that is
// not recorded stops the run (docker/wayflow/agent_loader.py). Nothing here logs or throws a recorded value.
import { randomUUID } from "node:crypto";
import { and, eq } from "drizzle-orm";
import type { VerifiedExecutedRunSource } from "@cinatra-ai/sdk-extensions";
import { readCurrentRunStepToolPolicy } from "./agent-run-serde";
import { db } from "./db";
import { agentRunOptionalStepFailures, agentRunOutwardActionPolicies, agentRuns } from "./schema";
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

/** One tolerated failure as the run page's rail reads it (cinatra#6415, stage 3). */
export type OptionalStepFailureRailRow = {
  id: string;
  /** The step's title: its name in its agent's flow, else the step as the flow names it. */
  title: string;
  sentence: string;
  errorCode: string;
  createdAt: Date;
};

/** The name each referenced component of a flow document carries, by the key its flow refers to it with. */
function flowStepNames(source: string): Map<string, string> {
  const names = new Map<string, string>();
  let document: unknown;
  try {
    document = JSON.parse(source);
  } catch {
    return names;
  }
  const visit = (value: unknown): void => {
    if (Array.isArray(value)) return value.forEach(visit);
    if (!value || typeof value !== "object") return;
    const held = (value as Record<string, unknown>).$referenced_components;
    if (held && typeof held === "object" && !Array.isArray(held)) {
      for (const [key, component] of Object.entries(held as Record<string, unknown>)) {
        const name = component && typeof component === "object" ? (component as Record<string, unknown>).name : null;
        if (typeof name === "string" && name.trim() !== "" && !names.has(key)) names.set(key, name.trim());
      }
    }
    Object.values(value as Record<string, unknown>).forEach(visit);
  };
  visit(document);
  return names;
}

/**
 * The rail rows of a run's tolerated failures, PURE: only the rows of the run's current (or last) execution attempt,
 * since an earlier attempt's failures are not this run's state any more, each titled by its step's name in the run's
 * bound flow document (`policy`, the run's step-tool binding) and in the order they were recorded.
 */
export function optionalStepFailureRailRows(input: {
  currentAttemptId: string | null;
  policy: unknown;
  rows: ReadonlyArray<{
    id: string; executionAttemptId: string; stepId: string; errorCode: string; sentence: string; createdAt: Date;
  }>;
}): OptionalStepFailureRailRow[] {
  if (!input.currentAttemptId) return [];
  const current = input.rows.filter((row) => row.executionAttemptId === input.currentAttemptId);
  if (current.length === 0) return [];
  const source = input.policy && typeof input.policy === "object" ? (input.policy as { source?: unknown }).source : null;
  const names = typeof source === "string" ? flowStepNames(source) : new Map<string, string>();
  return [...current]
    .sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime() || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
    .map((row) => ({
      id: row.id,
      title: names.get(row.stepId) ?? row.stepId,
      sentence: row.sentence,
      errorCode: row.errorCode,
      createdAt: row.createdAt,
    }));
}

/** Read the rail rows of a run's tolerated failures. A plain run-scoped read: the caller has already cleared access. */
export async function readOptionalStepFailuresForRun(runId: string): Promise<OptionalStepFailureRailRow[]> {
  const rows = await db
    .select({
      id: agentRunOptionalStepFailures.id,
      executionAttemptId: agentRunOptionalStepFailures.executionAttemptId,
      stepId: agentRunOptionalStepFailures.stepId,
      errorCode: agentRunOptionalStepFailures.errorCode,
      sentence: agentRunOptionalStepFailures.sentence,
      createdAt: agentRunOptionalStepFailures.createdAt,
    })
    .from(agentRunOptionalStepFailures)
    .where(eq(agentRunOptionalStepFailures.runId, runId));
  if (rows.length === 0) return [];
  const [run] = await db
    .select({ attempt: agentRuns.executionAttemptId, policy: agentRunOutwardActionPolicies.policy })
    .from(agentRuns)
    .leftJoin(agentRunOutwardActionPolicies, eq(agentRuns.id, agentRunOutwardActionPolicies.runId))
    .where(eq(agentRuns.id, runId));
  return optionalStepFailureRailRows({ currentAttemptId: run?.attempt ?? null, policy: run?.policy ?? null, rows });
}
