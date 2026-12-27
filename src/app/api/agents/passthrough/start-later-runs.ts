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
    const { path, message } = parsed.error.issues[0]!;
    throw refused(`${path.length > 0 ? path.join(".") : "the input"}: ${message}`);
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

type StartedLater = { runId?: unknown; error?: unknown };
export type LaterRunsOutcome =
  | { ok: true; result: { runs: (StartedLater & { idempotencyKey: string })[] } }
  | { ok: false; error: string; runs: StartedLater[] };

export const LATER_START_UNCONFIRMED =
  "The start could not be confirmed. Repeating the step with the same key is safe.";

/**
 * Make each start through `agent_run`, in order. One start without a run makes the
 * step's answer a failure, which names the own answer of every start. A throw is that
 * start's answer only: `unconfirmed` logs it and gives the text, never the error's own.
 * A caller's key never reaches an error, so a failure names each start by its place in
 * the list (`starts.<index>`, and the order of `runs`) and carries no key.
 */
export async function startLaterRuns(
  starts: readonly LaterRunStart[],
  agentRun: (start: LaterRunStart) => Promise<unknown>,
  unconfirmed: (err: unknown) => string,
): Promise<LaterRunsOutcome> {
  const runs: StartedLater[] = [];
  for (const start of starts) {
    let answer: object;
    try {
      const said = await agentRun(start);
      if (typeof said !== "object" || said === null || Array.isArray(said)) throw new TypeError("agent_run answered no object");
      answer = said;
    } catch (err) {
      answer = { error: unconfirmed(err) };
    }
    runs.push({ ...answer });
  }
  const isFailed = (run: StartedLater) => typeof run.runId !== "string" || run.error !== undefined;
  const first = runs.findIndex(isFailed);
  if (first === -1) {
    return { ok: true, result: { runs: runs.map((run, index) => ({ ...run, idempotencyKey: starts[index]!.idempotencyKey })) } };
  }
  const { error } = runs[first]!;
  return {
    ok: false,
    error: `${runs.filter(isFailed).length} of ${runs.length} later starts were not made or not confirmed. The first one is starts.${first}: ${typeof error === "string" ? error : "no run was named"}`,
    runs,
  };
}
