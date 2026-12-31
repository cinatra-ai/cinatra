import type { AgentCreationPreflightResult } from "./preflight-agent-creation";
import { preflightAgentCreation } from "./preflight-agent-creation";
import { resolveRequiredCreationSkillIds } from "./resolve-required-creation-skill-ids";
import { createHash } from "node:crypto";
import type { OboCeilingChain } from "@cinatra-ai/mcp-server/obo-ceiling";
import { AGENT_RUN_START_KEY_GRAMMAR, AGENT_RUN_START_KEY_RE, START_REFUSAL } from "./run-status";

void (null as unknown as AgentCreationPreflightResult);

// ---------------------------------------------------------------------------
// AGENT-CREATION PRE-ENQUEUE GATE FOR A RUN START (cinatra#2935, lifecycle-b
// W5d — lifted verbatim from the removed chat pre-router, which owned it).
//
// Mirrors the creation-review and source-write pre-enqueue gates: a run start
// MUST refuse to enqueue a creation flow when the Anthropic pin is active but
// the required catalog skills are not synced, governance opt-in is off, the sync
// namespace cannot be derived, or skill caps are exceeded.
//
// Pin INACTIVE (`isAgentCreationPinActive()` returns false until Anthropic
// governance + sync land): the entire gate is BYPASSED, so every existing
// dispatch stays byte-for-byte identical.
//
// Pin ACTIVE + provider !== "anthropic": a FIRST-PASS probe with empty
// `laneSkillSets` confirms provider/model config; catalog resolution and the
// skill checks are skipped because they apply only to Anthropic.
//
// Pin ACTIVE + provider === "anthropic": required catalog skills are resolved
// for THIS package via the strict resolver (which throws on catalog errors →
// surfaced as `catalog_unavailable`) and a SECOND-PASS preflight runs with the
// populated lane sets.
//
// NOT A CREATION-FLOW PACKAGE: nothing runs. The set is DERIVED from the agents
// package's own lane definitions (`getAgentCreationFlowPackages`), never a
// hand-kept literal.
// ---------------------------------------------------------------------------
/**
 * The refusal a run start owes when the creation preflight fails, or null when
 * it passes (which includes every package the gate does not cover). Composed
 * HERE so the handler barrel carries the call and not the sentence.
 */
export async function refuseIfCreationPreflightFails(
  packageName: string | null | undefined,
  identifierForError: string,
): Promise<{ error: string; code: string } | null> {
  const result = await runCreationPreflightForRunStart(packageName);
  if (result.ok) return null;
  return {
    error: `Cannot run ${identifierForError}: agent-creation preflight failed (${result.errorLabel}).`,
    code: "preflight_failed",
  };
}

export async function runCreationPreflightForRunStart(
  packageName: string | null | undefined,
): Promise<{ ok: true } | { ok: false; errorLabel: string }> {
  if (!packageName) return { ok: true };
  const { getAgentCreationFlowPackages } = await import("./creation-flow-packages");
  if (!getAgentCreationFlowPackages().has(packageName)) return { ok: true };

  const { isAgentCreationPinActive } = await import("@/lib/database");
  if (!isAgentCreationPinActive()) return { ok: true };

  const probe = await preflightAgentCreation({
    requiredCatalogSkillIds: [],
    laneSkillSets: [],
  });
  if (!probe.ok) {
    return {
      ok: false,
      errorLabel: probe.errors.map((e) => `${e.code}: ${e.message}`).join(" / "),
    };
  }
  if (!probe.pinActive || probe.provider !== "anthropic") return { ok: true };

  let laneSkillSets: Awaited<ReturnType<typeof resolveRequiredCreationSkillIds>>;
  try {
    laneSkillSets = await resolveRequiredCreationSkillIds([packageName]);
  } catch (err) {
    return {
      ok: false,
      errorLabel: `catalog_unavailable: ${err instanceof Error ? err.message : String(err)}`,
    };
  }
  const requiredCatalogSkillIds = Array.from(
    new Set(laneSkillSets.flatMap((l) => l.skillIds)),
  );
  const full = await preflightAgentCreation({ requiredCatalogSkillIds, laneSkillSets });
  if (!full.ok) {
    return {
      ok: false,
      errorLabel: full.errors.map((e) => `${e.code}: ${e.message}`).join(" / "),
    };
  }
  return { ok: true };
}

// ---------------------------------------------------------------------------
// THE OPTIONAL START KEY OF `agent_run` — "start this agent at most once".
//
// A caller that may ask for the same start more than once (a retried tool
// call, a manager agent that reads its plan again on its next run) passes a key
// of its own choosing. The first start with that key creates the run; every
// later start with the SAME key from the SAME caller scope answers with that
// first run and starts nothing. A different key starts a new run, and no key
// behaves exactly as before.
//
// THE KEY IS BOUND, NEVER STORED AS GIVEN. `agent_runs.idempotency_key` is one
// GLOBAL unique index (`agent_runs_idempotency_key_uniq`), shared with the
// internal dispatchers that already use it. A caller's key is therefore stored
// only as a digest over (organization, caller scope, scope ceiling, key) under
// its own prefix:
//   - another organization's identical key is a different stored key, so it can
//     never answer with a foreign run;
//   - another person's identical key in the same organization is a different
//     stored key too;
//   - an agent run confined to another scope is a different stored key too, so
//     it can never be answered with a run started from outside its ceiling;
//   - it can never collide with an internal dispatcher's key, whose prefixes
//     are different;
//   - the caller's own text never reaches the run row, a log or an error.
//
// THE CALLER SCOPE is the acting person when the frame names one (so a manager
// agent that runs again for the same person finds the run its earlier run
// started), and otherwise the verified run that is starting the child. A frame
// with neither has no scope to bind a key to, and such a start is refused.
//
// THE SCOPE CEILING is the chain an agent run's own frame carries (absent for a
// person). It is BOUND here rather than compared with the stored run's chain,
// because `agent_run` gives a child the chain of the child's own anchor: a
// team-anchored manager that starts an organization-wide agent is refused a
// READ of that child by containment, and would never find its own first run.
// Equal ceilings share a key; every other ceiling has keys of its own.
// ---------------------------------------------------------------------------

// The grammar of a key is defined once, in ./run-status.
export const AGENT_RUN_START_KEY_INVALID = `idempotencyKey must be ${AGENT_RUN_START_KEY_GRAMMAR}.`;

export const AGENT_RUN_START_KEY_NO_SCOPE =
  "idempotencyKey needs a caller that is a person or a run. Nothing was started.";

export const AGENT_RUN_START_KEY_OTHER_AGENT =
  "This idempotencyKey already started a different agent. Nothing was started.";

/** Prefix of every stored key this module derives. */
export const AGENT_RUN_START_KEY_PREFIX = "agent-run-start:";

export function isValidAgentRunStartKey(key: unknown): key is string {
  return typeof key === "string" && AGENT_RUN_START_KEY_RE.test(key);
}

/** The caller scope a key is bound to, or null when the frame has none. */
export function agentRunStartKeyScope(input: {
  readonly userId?: string | null;
  readonly startedByRunId?: string | null;
}): string | null {
  if (typeof input.userId === "string" && input.userId.length > 0) return `user:${input.userId}`;
  if (typeof input.startedByRunId === "string" && input.startedByRunId.length > 0) {
    return `run:${input.startedByRunId}`;
  }
  return null;
}

/**
 * The stored key: a digest over (organization, scope, scope ceiling, key), never
 * the key itself. The ceiling is a SET, so its order and repeats do not count.
 */
export function deriveAgentRunStartKey(
  orgId: string,
  scope: string,
  key: string,
  oboCeiling: OboCeilingChain | null | undefined,
): string {
  const ceiling = [...new Set((oboCeiling ?? []).map(({ tier, id }) => JSON.stringify([tier, id])))].sort();
  const digest = createHash("sha256").update(JSON.stringify([orgId, scope, ceiling, key])).digest("hex");
  return `${AGENT_RUN_START_KEY_PREFIX}${digest}`;
}

/**
 * What became of a first run that was still waiting in the queue: put back in
 * it, or not, with the refusal that stopped it. Absent when it was not waiting.
 */
export type FirstRunRequeue =
  | { readonly requeued: true }
  | { readonly requeued: false; readonly requeueRefusal: { readonly error: string } };

/** The sentence a repeated start answers with. */
export function describeAlreadyStartedRun(input: {
  readonly packageName: string;
  readonly runId: string;
  readonly status: string;
  readonly requeue?: FirstRunRequeue;
}): string {
  const again = !input.requeue
    ? ""
    : input.requeue.requeued
      ? " The first run was still queued and was put in the queue again."
      : ` The first run is still queued and could not be put in the queue again: ${input.requeue.requeueRefusal.error}`;
  return (
    `Already started \`${input.packageName}\` with this idempotencyKey ` +
    `(runId: \`${input.runId}\`, status: \`${input.status}\`). No second run was started.${again}`
  );
}

/**
 * The stored key for a start by this caller, or null when the frame has no
 * caller scope to bind a key to (such a start is refused).
 */
export function startKeyForCaller(input: {
  readonly orgId: string;
  readonly userId?: string | null;
  readonly startedByRunId?: string | null;
  readonly key: string;
  readonly oboCeiling: OboCeilingChain | null | undefined;
}): string | null {
  const scope = agentRunStartKeyScope({ userId: input.userId ?? null, startedByRunId: input.startedByRunId ?? null });
  return scope ? deriveAgentRunStartKey(input.orgId, scope, input.key, input.oboCeiling) : null;
}

/**
 * The answer of a repeated start, from the first run its key found (already read
 * by a caller who may read it). A first run of another agent is refused. A first
 * run still `queued` goes on to the launch fence, which repairs a lost job.
 */
export function firstRunAnswer(input: {
  readonly first: { readonly id: string; readonly templateId?: string | null; readonly status: string } | null;
  readonly templateId: string;
  readonly packageName: string;
  readonly requeue?: FirstRunRequeue;
}) {
  const { first } = input;
  if (first?.templateId !== input.templateId) return { error: AGENT_RUN_START_KEY_OTHER_AGENT, code: START_REFUSAL.otherAgent };
  const said = first.status === "queued" ? input.requeue : undefined;
  return {
    runId: first.id,
    status: first.status,
    alreadyStarted: true as const,
    ...said,
    message: describeAlreadyStartedRun({ packageName: input.packageName, runId: first.id, status: first.status, requeue: said }),
  };
}

/** The refusal of a start key that does not follow the grammar, or null (also when there is no key). */
export function startKeyInputRefusal(key: unknown): { readonly error: string } | null {
  return key !== undefined && !isValidAgentRunStartKey(key) ? { error: AGENT_RUN_START_KEY_INVALID } : null;
}

/**
 * THE START FLOW of `agent_run` with a key, after its access gates: a repeated
 * start still needs a caller who may start the agent. What it needs from the
 * run store and the run authorization is handed in.
 *
 *   - `readRun` reads a run the way the caller may READ it (the road, policy and
 *     token scopes of agent_run_get; the scope ceiling alone is left out, because
 *     the key already proved it EQUAL to the ceiling of the first start), and
 *     `denial` turns the error of a caller who may not into the answer to give
 *     (null: not a denial, the error goes on).
 *   - `begin` binds the key and answers with the first run of a key seen before,
 *     unless that run is still `queued`: it goes on to the launch fence, which
 *     repairs a lost job. A start that cannot go on now (`startRefusal`) still
 *     names the first run of its key.
 *   - `refuse` does the same for a refusal after `begin`; `afterLaunch` answers
 *     when the launch came back with the first run of the key (a concurrent
 *     start won, or the launch fence put it in the queue again).
 */
export function startKeyFlow(deps: {
  readonly orgId: string;
  readonly runId: string;
  readonly templateId: string;
  readonly packageName: string;
  readonly readRun: (
    id: string,
  ) => Promise<{ readonly id: string; readonly templateId?: string | null; readonly status: string } | null>;
  readonly denial: (err: unknown, id: string) => { readonly error: string } | null;
  readonly findByKey: (key: string, orgId: string) => Promise<{ readonly id: string } | null>;
}) {
  let storedKey: string | undefined;
  const answer = async (id: string, requeue?: FirstRunRequeue) => {
    let first: Awaited<ReturnType<typeof deps.readRun>>;
    try {
      first = await deps.readRun(id);
    } catch (err) {
      const denied = deps.denial(err, id);
      if (!denied) throw err;
      return denied;
    }
    return firstRunAnswer({ first, templateId: deps.templateId, packageName: deps.packageName, requeue });
  };
  const refuse = async <R extends { readonly error: string }>(refusal: R) => {
    const first = storedKey ? await deps.findByKey(storedKey, deps.orgId) : null;
    return first && first.id !== deps.runId ? answer(first.id, { requeued: false, requeueRefusal: refusal }) : refusal;
  };
  return {
    /** The stored key of this start, once `begin` bound it. */
    get key(): string | undefined {
      return storedKey;
    },
    refuse,
    async begin(input: {
      readonly key: string;
      readonly userId?: string | null;
      readonly startedByRunId?: string | null;
      readonly oboCeiling: OboCeilingChain | null | undefined;
      readonly startRefusal: { readonly error: string } | null;
      /** A start at a later time: its first run is never put in the queue again here. */
      readonly later?: boolean;
    }) {
      const bound = startKeyForCaller({ orgId: deps.orgId, ...input });
      if (!bound) return { error: AGENT_RUN_START_KEY_NO_SCOPE };
      storedKey = bound;
      const prior = await deps.findByKey(bound, deps.orgId);
      if (prior) {
        const first = await answer(prior.id);
        if ("error" in first || input.later || first.status !== "queued") return first;
      }
      return input.startRefusal ? refuse(input.startRefusal) : undefined;
    },
    async afterLaunch(run: { readonly id: string }, status: string) {
      return storedKey && run.id !== deps.runId ? answer(run.id, status === "queued" ? { requeued: true } : undefined) : undefined;
    },
  };
}
