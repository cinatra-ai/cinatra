// LATER RUNS STARTED BY A FLOW STEP WITHOUT A MODEL (cinatra#6834).
//
// One call carries up to thirty starts. Each start is one call of `agent_run`,
// the same handler a model step reaches, with the same access, project, scope,
// time and key rules: nothing of a start is decided here. This module only reads
// the list the step sent and puts the answers together.
//
// THE WHOLE LIST IS CHECKED BEFORE THE FIRST START, with `agent_run`'s own rules for
// its input (`laterStartsRefusal`). What needs the store or the moment is decided by
// each start in its turn: whether the agent exists, may be run by the person and is
// ready, the project's access, whether the key already names a run, and whether the
// time is still ahead (a repeat after it must still learn its first run).
//
// EVERY START NEEDS A TIME AND A KEY OF ITS OWN. The key is what makes a repeated
// step safe: `agent_run` starts nothing for a key that already names a run. So
// every start of the list is tried, also after one that was refused or that threw,
// and a repeat of the step sets only what is still missing.

import { START_AT_PAST, START_REFUSAL } from "@cinatra-ai/agents/run-status";
import { AGENT_RUN_CONNECTIONS_UNCONFIGURED } from "@/lib/agent-run-readiness";
import { z } from "zod";

export const LATER_STARTS_MAX = 30;

/** Inputs are a record, or the JSON text of one. `agent_run` alone also takes an empty text and other JSON values. */
function isInputs(value: unknown): value is Record<string, unknown> | string {
  let read = value;
  if (typeof value === "string") {
    try {
      read = JSON.parse(value);
    } catch {
      return false;
    }
  }
  return typeof read === "object" && read !== null && !Array.isArray(read);
}

/** The name of an agent is absent, or a text with more than spaces. */
const AGENT = z.string().regex(/\S/, "must not be empty").optional();

const START = z
  .object({
    packageName: AGENT,
    templateId: AGENT,
    startAt: z.string().min(1),
    idempotencyKey: z.string().min(1),
    inputParams: z.custom<Record<string, unknown> | string>(isInputs, "must be a record, or the JSON text of one").optional(),
    timeoutSeconds: z.number().optional(),
  })
  .strict();
const LIST = z.object({ starts: z.array(START).min(1).max(LATER_STARTS_MAX) }).strict();

/** One start, as the input of `agent_run`. */
export type LaterRunStart = Omit<z.infer<typeof START>, "inputParams"> & { inputParams?: string };

/**
 * The list of a call, or a throw that says what is wrong with it: then nothing is
 * started. A flow fills placeholders only inside text values, so a list it builds
 * at run time arrives as JSON text.
 */
export function shapeLaterRunStarts(raw: Record<string, unknown>): { starts: LaterRunStart[] } {
  const parsed = LIST.safeParse({ ...raw, starts: typeof raw.starts === "string" ? parseList(raw.starts) : raw.starts });
  if (!parsed.success) {
    const { path, message, code } = parsed.error.issues[0]!;
    throw refused(`${path.length > 0 ? path.join(".") : "the input"}: ${code === "unrecognized_keys" ? "has an unknown field" : message}`);
  }
  const keys = new Set<string>();
  const starts = parsed.data.starts.map(({ inputParams, ...start }, index) => {
    if (keys.has(start.idempotencyKey)) throw refused(`starts.${index}.idempotencyKey names another start of this list`);
    keys.add(start.idempotencyKey);
    if (inputParams === undefined) return start;
    return { ...start, inputParams: typeof inputParams === "string" ? inputParams : JSON.stringify(inputParams) };
  });
  return { starts };
}

function parseList(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    throw refused("starts is not a list and not the JSON text of one");
  }
}

/**
 * The first start of the list that `agent_run` would refuse for its input alone, as
 * the answer of the call, or null. `refusal` is `agent_run`'s own check.
 */
export function laterStartsRefusal(
  starts: readonly LaterRunStart[],
  refusal: (start: LaterRunStart) => string | null,
): string | null {
  for (const [index, start] of starts.entries()) {
    const why = refusal(start);
    if (why !== null) return refused(`starts.${index}: ${why.replace(/\.?( Nothing was started\.)?$/, "")}`).message;
  }
  return null;
}

const refused = (why: string) => new Error(`agent_runs_start_later: ${why}. Nothing was started.`);

type StartedLater = {
  runId?: string;
  status?: string;
  startAt?: string;
  alreadyStarted?: boolean;
  message?: string;
  error?: string;
  code?: string;
};
export type LaterRunsOutcome =
  | { ok: true; result: { runs: (StartedLater & { idempotencyKey: string })[] } }
  | { ok: false; error: string; runs: StartedLater[] };

export const LATER_START_UNCONFIRMED =
  "The start could not be confirmed. Repeating the step with the same key is safe.";

const NOT_READY = "This agent is not ready to run. Nothing was started.";
const OUT_OF_SCOPE = "The scope of this run does not cover this agent. Nothing was started.";
const OTHER_RUN = "This key already names another run. Nothing was started or changed. Use another key.";
const REFUSALS = new Map<string, string>([
  [START_REFUSAL.unavailable, "This agent was not found, or this run may not start it. Nothing was started."],
  [START_REFUSAL.notInstalled, "This agent is not installed, or an extension it needs is missing. Nothing was started."],
  [AGENT_RUN_CONNECTIONS_UNCONFIGURED, "This agent needs a connection that is not set up yet. Nothing was started."],
  ["preflight_failed", NOT_READY],
  ["WAYFLOW_AGENT_NOT_REGISTERED", NOT_READY],
  ["WAYFLOW_NOT_CONFIGURED", NOT_READY],
  [START_REFUSAL.past, START_AT_PAST],
  [START_REFUSAL.project, "This run may not start a run in its project. Nothing was started."],
  ["AGENT_OBO_CEILING_DISJOINT", OUT_OF_SCOPE],
  ["AGENT_TEMPLATE_SCOPE_DENIED", OUT_OF_SCOPE],
  [START_REFUSAL.otherAgent, OTHER_RUN],
  [START_REFUSAL.otherScope, OTHER_RUN],
  [START_REFUSAL.unreadable, OTHER_RUN],
  [START_REFUSAL.notCompared, "This key already names a run that could not be compared with this start. Nothing was started or changed."],
]);

/** Keep only run facts. A run that exists needs different advice from a refused start. */
function entry(answer: unknown, unconfirmed: (err: unknown) => string): StartedLater {
  if (!answer || typeof answer !== "object" || Array.isArray(answer)) throw new Error("Missing agent_run answer");
  const { runId, status, startAt, alreadyStarted, message, error, code } = answer as Record<string, unknown>;
  const facts: StartedLater = {};
  if (typeof status === "string") facts.status = status;
  if (typeof startAt === "string") facts.startAt = startAt;
  if (typeof alreadyStarted === "boolean") facts.alreadyStarted = alreadyStarted;
  if (typeof runId === "string" && runId) {
    facts.runId = runId;
    if (error === undefined) {
      if (typeof message === "string") facts.message = message;
      return facts;
    }
    facts.error = alreadyStarted === true
      ? "This key already names a run that does not wait for this start as asked. Nothing was started or changed."
      : "A run was created, but it is not confirmed that it will start. Check that run before you start the same work again.";
  }
  if (typeof code === "string" && REFUSALS.has(code)) {
    facts.code = code;
    facts.error ??= REFUSALS.get(code);
  }
  facts.error ??= unconfirmed(new Error("Unconfirmed agent_run answer"));
  return facts;
}

/** Try every start. Only a wholly successful list carries keys. A failure names its first entry by position. */
export async function startLaterRuns(
  starts: readonly LaterRunStart[],
  agentRun: (start: LaterRunStart) => Promise<unknown>,
  unconfirmed: (err: unknown) => string,
): Promise<LaterRunsOutcome> {
  const runs: StartedLater[] = [];
  for (const start of starts) {
    try {
      runs.push(entry(await agentRun(start), unconfirmed));
    } catch (err) {
      runs.push({ error: unconfirmed(err) });
    }
  }
  const isFailed = (run: StartedLater) => run.error !== undefined;
  const first = runs.findIndex(isFailed);
  if (first === -1) {
    return { ok: true, result: { runs: runs.map((run, index) => ({ ...run, idempotencyKey: starts[index]!.idempotencyKey })) } };
  }
  const { error } = runs[first]!;
  return {
    ok: false,
    error: `${runs.filter(isFailed).length} of ${runs.length} later starts were not made or not confirmed. The first one is starts.${first}: ${error}`,
    runs,
  };
}
