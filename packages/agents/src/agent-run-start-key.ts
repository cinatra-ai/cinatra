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
// only as a digest over (organization, caller scope, key) under its own prefix:
//   - another organization's identical key is a different stored key, so it can
//     never answer with a foreign run;
//   - another person's identical key in the same organization is a different
//     stored key too;
//   - it can never collide with an internal dispatcher's key, whose prefixes
//     are different;
//   - the caller's own text never reaches the run row, a log or an error.
//
// THE CALLER SCOPE is the acting person when the frame names one (so a manager
// agent that runs again for the same person finds the run its earlier run
// started), and otherwise the verified run that is starting the child. A frame
// with neither has no scope to bind a key to, and such a start is refused.
// ---------------------------------------------------------------------------

import { createHash } from "node:crypto";

/** The longest key a caller may pass. */
export const AGENT_RUN_START_KEY_MAX_LENGTH = 200;

/** Letters, digits and `. _ : / -`, starting with a letter or a digit. */
const START_KEY_RE = /^[A-Za-z0-9][A-Za-z0-9._:/-]*$/;

export const AGENT_RUN_START_KEY_INVALID =
  `idempotencyKey must be 1 to ${AGENT_RUN_START_KEY_MAX_LENGTH} characters: ` +
  "letters, digits and . _ : / - , starting with a letter or a digit.";

export const AGENT_RUN_START_KEY_NO_SCOPE =
  "idempotencyKey needs a caller that is a person or a run. Nothing was started.";

export const AGENT_RUN_START_KEY_OTHER_AGENT =
  "This idempotencyKey already started a different agent. Nothing was started.";

/** Prefix of every stored key this module derives. */
export const AGENT_RUN_START_KEY_PREFIX = "agent-run-start:";

export function isValidAgentRunStartKey(key: unknown): key is string {
  return (
    typeof key === "string" &&
    key.length >= 1 &&
    key.length <= AGENT_RUN_START_KEY_MAX_LENGTH &&
    START_KEY_RE.test(key)
  );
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

/** The stored key: a digest over (organization, scope, key), never the key itself. */
export function deriveAgentRunStartKey(orgId: string, scope: string, key: string): string {
  const digest = createHash("sha256").update(JSON.stringify([orgId, scope, key])).digest("hex");
  return `${AGENT_RUN_START_KEY_PREFIX}${digest}`;
}

/** The sentence a repeated start answers with. */
export function describeAlreadyStartedRun(input: {
  readonly packageName: string;
  readonly runId: string;
  readonly status: string;
}): string {
  return (
    `Already started \`${input.packageName}\` with this idempotencyKey ` +
    `(runId: \`${input.runId}\`, status: \`${input.status}\`). No second run was started.`
  );
}
