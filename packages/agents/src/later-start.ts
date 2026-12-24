import "server-only";

// A START AT A LATER TIME (cinatra#6834): the optional `startAt` of `agent_run`.
//
// There is no second scheduler here. A start with a time creates the run
// pre-dispatch, as every run that waits for a schedule is created, and sets the
// EXISTING one-off schedule on it (`setRunTriggerForActor`), which arms the run.
// The existing release job lets it go at its time, with every check it makes at
// that moment, and a run stopped before then never starts.
//
// ONE RULE FOR EVERYTHING AFTER THAT: this module writes once, for the run the
// call itself created. It repairs nothing, retries nothing and takes nothing
// back. A schedule that could not be set leaves a run without one, and every
// call that finds a run says what is stored for it, and changes nothing.

import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import { readAgentRunById } from "./store";
import { setRunTriggerForActor } from "./trigger-service";
import { readRunTriggerByRunId } from "./trigger-store";

const START_AT = z.string().datetime({ offset: true });

export const START_AT_INVALID =
  "startAt must be one exact instant: an ISO date and time with its offset and at most three digits for the fraction of a second, for example 2027-03-01T09:00:00Z. Nothing was started.";
export const START_AT_PAST =
  "startAt is in the past or less than a second away. A run can only be set to start later. Nothing was started.";
export const START_AT_NEEDS_A_PERSON =
  "A start at a later time needs a person the run belongs to. Nothing was started.";
export const START_AT_OTHER_PERSON =
  "The run that starts this one belongs to someone else. Nothing was started.";

/** The notice the schedule needs (./trigger-schedule refuses less). */
const LEAST_NOTICE_MS = 1_000;

/**
 * The instant of a `startAt`, or null when it is not one exact instant. The time
 * is kept to the millisecond, so a finer one is refused and never rounded.
 */
export function readStartAt(value: unknown): Date | null {
  const parsed = START_AT.safeParse(value);
  if (!parsed.success || /\.\d{4,}/.test(parsed.data)) return null;
  const ms = Date.parse(parsed.data);
  return Number.isFinite(ms) ? new Date(ms) : null;
}

/** The refusal of a `startAt` that cannot be read, or that has no person to belong to; null when absent or fine. */
export function startAtInputRefusal(startAt: unknown, userId: string | null | undefined): { error: string } | null {
  if (startAt === undefined) return null;
  if (!readStartAt(startAt)) return { error: START_AT_INVALID };
  return userId ? null : { error: START_AT_NEEDS_A_PERSON };
}

/** The refusal of a `startAt` that is over, or null. A repeated start with a key still learns its first run. */
export function startAtPastRefusal(startAt: unknown, now: number = Date.now()): { error: string } | null {
  const at = startAt === undefined ? null : readStartAt(startAt);
  return at && at.getTime() - now < LEAST_NOTICE_MS ? { error: START_AT_PAST } : null;
}

/**
 * The project of a later run: its starter's own, carried as a recurring
 * schedule's copy carries it, and only for the person the starter belongs to.
 * Without a starter there is nothing to carry. This names the project only: the
 * caller asks the person's access to it, as for a project a start names.
 */
export async function starterProjectForLaterStart(
  starterRunId: string | null,
  owner: { userId: string | null | undefined; orgId: string },
): Promise<{ projectId: string | null } | { error: string }> {
  if (!starterRunId) return { projectId: null };
  const starter = await readAgentRunById(starterRunId);
  if (!starter || starter.orgId !== owner.orgId || !owner.userId || starter.runBy !== owner.userId) {
    return { error: START_AT_OTHER_PERSON };
  }
  return { projectId: starter.projectId ?? null };
}

/** The run statuses in which nothing has let a run go yet. */
const NOT_LET_GO: ReadonlySet<string> = new Set(["pending_input", "pending_trigger", "armed"]);

/**
 * waits: armed, its time is ahead and its schedule exists. overdue: the same, but
 * its time is over and nothing let it go yet. unscheduled: nothing is set to
 * start it. letGo: it was released. ended: stopped or failed.
 */
type StartState = "waits" | "overdue" | "unscheduled" | "letGo" | "ended";

type StoredStart = {
  runId: string;
  status: string;
  /** The stored start time, never the asked one; null when none is stored. */
  startAt: string | null;
  inputParams: Record<string, unknown>;
  state: StartState;
  /** The stored state in one sentence. */
  says: string;
};

/**
 * What is stored for a run, read now; null when there is no run.
 *
 * THE RUN'S STATUS IS ASKED FIRST. A stopped run keeps its schedule row, and its
 * job still marks that row released when the time comes, though it starts
 * nothing: neither says anything about a run that has ended. The row is read
 * before the run, so a run that reads `armed` here was not let go when the row
 * was read.
 */
async function readStoredStart(runId: string): Promise<StoredStart | null> {
  const trigger = await readRunTriggerByRunId(runId);
  const run = await readAgentRunById(runId);
  if (!run) return null;
  const { status } = run;
  const at = trigger?.triggerType === "scheduled" ? trigger.scheduledAt : null;
  const startAt = at?.toISOString() ?? null;
  const time = startAt ? `its start time is ${startAt}` : "it has no start time";
  const answer = (state: StartState, says: string): StoredStart => ({ runId, status, startAt, inputParams: run.inputParams, state, says });

  if (status === "stopped" || status === "failed") return answer("ended", `Run ${runId} is ${status} and will not start; ${time}.`);
  if (!NOT_LET_GO.has(status) || trigger?.releasedAt) return answer("letGo", `Run ${runId} was already let go (status: ${status}); ${time}.`);
  const scheduled = status === "armed" && trigger?.enabled && !trigger.stoppedAt && trigger.jobSchedulerId;
  if (!at || !scheduled) {
    return answer("unscheduled", `Run ${runId} has no schedule that will start it (status: ${status}), unless the call that created it is still setting one.`);
  }
  if (at.getTime() <= Date.now()) return answer("overdue", `Run ${runId} was to start at ${startAt} and has not started (status: ${status}).`);
  return answer("waits", `Run ${runId} waits for its start time ${startAt} (status: ${status}).`);
}

type StartAnswer = { readonly runId?: unknown; readonly alreadyStarted?: unknown };

/**
 * The answer of a start at a later time, from the answer of the start flow.
 *
 *   - A refusal goes through as it is.
 *   - A run this call created gets its schedule, once. The answer is what is
 *     stored afterwards: the run waits, or its time has come meanwhile. It is
 *     refused when the schedule could not be set or the run ended meanwhile, and
 *     says what exists.
 *   - A run the start key already names is only read (`answerRepeat`).
 */
export async function answerLaterStart(
  answer: object,
  input: { startAt: string; inputParams: Record<string, unknown>; userId: string },
): Promise<object> {
  const start = answer as StartAnswer;
  const asked = readStartAt(input.startAt);
  if (typeof start.runId !== "string" || !asked) return answer;
  const runId = start.runId;
  if (start.alreadyStarted) return answerRepeat(runId, asked, input.inputParams);

  let failure: string | null = null;
  try {
    const set = await setRunTriggerForActor(
      { userId: input.userId, source: "agent_run" },
      // The service reads a wall clock in a named zone: here the instant's own UTC one.
      { runId, triggerType: "scheduled", scheduledAt: asked.toISOString().slice(0, -1), timezone: "UTC" },
    );
    if (!set.ok) failure = set.error;
  } catch (err) {
    failure = err instanceof Error ? err.message : String(err);
  }
  if (failure !== null) {
    // The reason can carry a store's or a queue's own text: it goes to the log, never into the answer.
    console.warn("[agent_run] the schedule of a later start could not be set, for run", runId, failure);
  }
  const stored = await read(runId);
  if (!stored) return unread(runId, failure === null ? "Run" : "The schedule could not be set. Run");
  const { says, state, inputParams: _inputs, ...facts } = stored;
  if (failure !== null) {
    // This call has ended its one attempt, so nothing is still setting a schedule here.
    const exists = state === "unscheduled" ? `Run ${runId} exists without a schedule, so it will not start; it can be stopped.` : says;
    return { error: `The schedule could not be set. ${exists}`, ...facts };
  }
  return state === "unscheduled" || state === "ended" ? { error: says, ...facts } : { ...facts, message: says };
}

/**
 * A REPEATED start: the run its key already names, read and never written. It
 * succeeds only when that run waits for the asked time with the asked inputs.
 * Everything else is refused with what is stored.
 */
async function answerRepeat(runId: string, asked: Date, inputParams: Record<string, unknown>): Promise<object> {
  const stored = await read(runId);
  if (!stored) return unread(runId, "This key already names a run. Nothing was started or changed. Run");
  const { says, state, inputParams: storedInputs, ...facts } = stored;
  const repeat = { ...facts, alreadyStarted: true as const };
  const differs = [
    ...(facts.startAt === asked.toISOString() ? [] : ["another start time"]),
    // A run that was let go can have changed its own stored inputs since.
    ...(state === "letGo" || state === "ended" || isDeepStrictEqual(storedInputs, inputParams) ? [] : ["other inputs"]),
  ];
  const said = `This key already names a run. Nothing was started or changed. ${says}`;
  if (differs.length > 0) return { error: `${said} This call asked for ${differs.join(" and ")}; that was not taken.`, ...repeat };
  return state === "waits" ? { ...repeat, message: said } : { error: said, ...repeat };
}

async function read(runId: string): Promise<StoredStart | null> {
  try {
    return await readStoredStart(runId);
  } catch (err) {
    console.warn("[agent_run] the stored state of a later run could not be read, for run", runId, err);
    return null;
  }
}

const unread = (runId: string, before: string) => ({
  error: `${before} ${runId} could not be read, so its state is not known. Check that run before you start it again.`,
  runId,
});
