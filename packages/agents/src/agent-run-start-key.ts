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

import { createHash } from "node:crypto";
import type { OboCeilingChain } from "@cinatra-ai/mcp-server/obo-ceiling";

// THE ONE GRAMMAR of a start key. The tool schema (./mcp/schemas) and the handler
// both read it from here. This module imports nothing of the runtime (no
// ./mcp/schemas, no ./wayflow-url), so the handler does not load the schema
// module, and tests that mock ./wayflow-url need to know nothing about the key.
export const AGENT_RUN_START_KEY_RE = /^[A-Za-z0-9._:/-]{1,200}$/;
export const AGENT_RUN_START_KEY_GRAMMAR = "1 to 200 characters: letters, digits and . _ : / -";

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
  if (first?.templateId !== input.templateId) return { error: AGENT_RUN_START_KEY_OTHER_AGENT };
  const said = first.status === "queued" ? input.requeue : undefined;
  return {
    runId: first.id,
    status: first.status,
    alreadyStarted: true as const,
    ...said,
    message: describeAlreadyStartedRun({ packageName: input.packageName, runId: first.id, status: first.status, requeue: said }),
  };
}
