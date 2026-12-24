import "server-only";

// A FLOW STEP STARTS RUNS AT A LATER TIME, WITHOUT A MODEL (cinatra#6834).
//
// `agent_runs_start_later` is the passthrough's own tool. It takes a list of
// starts, each with its agent, its time and its inputs, and makes each through
// the host's one `agent_run` handler, with its access checks, its start gates
// and its start key. The starter is the run the bridge binding PROVED, never a
// run the body names, so a later run belongs to the same person, organization
// and project as that run and is never wider in scope.
//
// THE START KEY of each start is derived from the proven run, the verified step
// and the start's own `key` (its position in the list when it names none).
// Repeating the step answers with the runs the first call made and starts
// nothing twice. A start that made its run but could not be scheduled ended that
// run, and its repeat is refused: a new start needs another key. A step a flow
// runs again for ANOTHER list names its own keys.
// Each answer states the time that is really set for its run: a repeat that asks
// for another time changes nothing and is told the time the first call set.

import { createHash } from "node:crypto";
import { z } from "zod";
import type { PrimitiveActorContext } from "@cinatra-ai/mcp-client";
import { mcpRequestContextStorage } from "@cinatra-ai/mcp-server/request-context";
import type { ActorContext } from "@/lib/authz/actor-context";

/** The most starts one call may name. */
export const MAX_LATER_STARTS = 30;

/** A value a flow may carry as itself or as JSON text of itself. */
const orJsonText = <T extends z.ZodType>(inner: T) =>
  z.preprocess((value) => {
    if (typeof value !== "string") return value;
    try {
      return JSON.parse(value);
    } catch {
      return value;
    }
  }, inner);

const startSchema = z.strictObject({
  packageName: z.string().min(1).max(214),
  startAt: z.string().min(1).max(64),
  inputParams: orJsonText(z.record(z.string(), z.json())).optional(),
  key: z.string().min(1).max(100).optional(),
});

const inputSchema = z.strictObject({
  starts: orJsonText(z.array(startSchema).min(1).max(MAX_LATER_STARTS)),
});

export type LaterStartedRun = {
  runId: string;
  status: string;
  /** The time that is really set for the run, never the asked one; null when the run has none. */
  startAt: string | null;
  /** The run existed: this call started nothing, and changed no start time. */
  alreadyStarted?: true;
};

export type StartRunsLaterOutcome =
  | { ok: true; result: { runs: LaterStartedRun[] } }
  | { ok: false; status: number; error: string };

type AgentRunHandler = (request: {
  primitiveName: string;
  input: Record<string, unknown>;
  actor: PrimitiveActorContext;
  mode: "agentic";
}) => Promise<unknown>;

/** One start's key: it holds no text of the caller, and always fits the key grammar. */
function startKey(runId: string, stepId: string, key: string): string {
  return `later-start:${createHash("sha256").update(JSON.stringify([runId, stepId, key])).digest("hex")}`;
}

/**
 * Make every start of the list, or say which one was refused. The starts whose
 * time is over, or at most a second away, go first: such a refusal then comes before anything is started.
 * Any other refusal can come after earlier starts, which stay set, and the
 * answer says how many; repeating the step starts none of those again.
 */
export async function startRunsLater(request: {
  input: Record<string, unknown>;
  /** The run the bridge binding proved. */
  run: { id: string; orgId: string; runBy: string | null };
  verifiedStepId: string | undefined;
  actor: PrimitiveActorContext;
  actorContext: ActorContext;
  agentRun: AgentRunHandler;
}): Promise<StartRunsLaterOutcome> {
  const { run, verifiedStepId, actorContext } = request;
  if (!run.runBy || actorContext.principalType !== "HumanUser") {
    return { ok: false, status: 403, error: "A later start needs a run that belongs to a person. Nothing was started." };
  }
  if (!verifiedStepId) {
    return { ok: false, status: 403, error: "The calling step could not be verified. Nothing was started." };
  }
  const parsed = inputSchema.safeParse(request.input);
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    return {
      ok: false,
      status: 400,
      error: `The list of later starts is not valid${issue ? ` at ${issue.path.join(".") || "input"}: ${issue.message}` : ""}. Nothing was started.`,
    };
  }
  const starts = parsed.data.starts.map((start, index) => ({ ...start, index, key: start.key ?? `#${index}` }));
  if (new Set(starts.map((start) => start.key)).size !== starts.length) {
    return { ok: false, status: 400, error: "Two later starts of the list have the same key. Nothing was started." };
  }

  // The membership axes of the run's person ride along, as they do on the MCP transport.
  const actor = {
    ...request.actor,
    teamIds: actorContext.teamIds,
    projectGrants: actorContext.projectGrants,
    projectIds: actorContext.projectIds,
  } as PrimitiveActorContext;
  const frame = { ...mcpRequestContextStorage.getStore(), runId: run.id, verifiedRunScopeId: run.id };

  const now = Date.now();
  const isOver = (start: { startAt: string }) => !(Date.parse(start.startAt) > now + 1_000);
  const ordered = [...starts.filter(isOver), ...starts.filter((start) => !isOver(start))];
  const runs = new Map<number, LaterStartedRun>();
  for (const start of ordered) {
    const answer = (await mcpRequestContextStorage.run(frame, () =>
      request.agentRun({
        primitiveName: "agent_run",
        input: {
          packageName: start.packageName,
          startAt: start.startAt,
          inputParams: JSON.stringify(start.inputParams ?? {}),
          idempotencyKey: startKey(run.id, verifiedStepId, start.key),
        },
        actor,
        mode: "agentic",
      }),
    )) as { runId?: unknown; status?: unknown; startAt?: unknown; alreadyStarted?: unknown; error?: unknown } | null;
    if (typeof answer?.runId !== "string" || typeof answer.status !== "string") {
      const reason = typeof answer?.error === "string" ? answer.error : "The start was refused.";
      const before = [...runs.values()].filter((made) => !made.alreadyStarted).length;
      return {
        ok: false,
        status: 400,
        error: `Later start ${start.index + 1} of ${starts.length}: ${reason}${before > 0 ? ` ${before} other start(s) of the list are set.` : ""}`,
      };
    }
    runs.set(start.index, {
      runId: answer.runId,
      status: answer.status,
      startAt: typeof answer.startAt === "string" ? answer.startAt : null,
      ...(answer.alreadyStarted === true ? { alreadyStarted: true as const } : {}),
    });
  }
  return { ok: true, result: { runs: starts.map((start) => runs.get(start.index)!) } };
}
