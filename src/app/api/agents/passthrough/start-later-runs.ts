// LATER RUNS STARTED BY A FLOW STEP WITHOUT A MODEL (cinatra#6834).
//
// One call carries up to thirty starts. Each start is one call of `agent_run`,
// the same handler a model step reaches, with the same access, project, scope,
// time and key rules: nothing of a start is decided here. This module only reads
// the list the step sent and puts the answers together.
//
// EVERY START NEEDS A TIME AND A KEY OF ITS OWN. The key is what makes a repeated
// step safe: `agent_run` starts nothing for a key that already names a run. So
// every start of the list is tried, also after a refused one, and a repeat of the
// step sets only what is still missing.

import { z } from "zod";

export const LATER_STARTS_MAX = 30;

const START = z
  .object({
    packageName: z.string().optional(),
    templateId: z.string().optional(),
    startAt: z.string().min(1),
    idempotencyKey: z.string().min(1),
    /** A record, or the JSON text `agent_run` takes. */
    inputParams: z.union([z.record(z.string(), z.unknown()), z.string()]).optional(),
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

const refused = (why: string) => new Error(`agent_runs_start_later: ${why}. Nothing was started.`);

type StartedLater = { idempotencyKey: string; runId?: unknown; error?: unknown };
export type LaterRunsOutcome =
  | { ok: true; result: { runs: StartedLater[] } }
  | { ok: false; error: string; runs: StartedLater[] };

/**
 * Make each start through `agent_run`, in order. One refused start makes the
 * step's answer a failure, which names the own answer of every start.
 */
export async function startLaterRuns(
  starts: readonly LaterRunStart[],
  agentRun: (start: LaterRunStart) => Promise<unknown>,
): Promise<LaterRunsOutcome> {
  const runs: StartedLater[] = [];
  for (const start of starts) runs.push({ ...((await agentRun(start)) as object), idempotencyKey: start.idempotencyKey });
  const failed = runs.filter((run) => typeof run.runId !== "string" || run.error !== undefined);
  if (failed.length === 0) return { ok: true, result: { runs } };
  const { idempotencyKey, error } = failed[0]!;
  return {
    ok: false,
    error: `${failed.length} of ${runs.length} later starts were refused. The first one is "${idempotencyKey}": ${typeof error === "string" ? error : "no run was named"}`,
    runs,
  };
}
