import "server-only";

// A START AT A LATER TIME (cinatra#6834): the optional `startAt` of `agent_run`.
//
// There is no second scheduler here. A start with a time creates the run
// pre-dispatch, as every run that waits for a schedule is created, and sets the
// EXISTING one-off schedule on it (`setRunTriggerForActor`). The existing
// release job lets it go at its time, with every check it makes at that moment,
// and a run stopped before then never starts.

import { z } from "zod";
import { verifySessionAuthority } from "@/lib/org-write/authority";
import { stopRunRespectingPauseClaim } from "./run-resume-under-claim";
import { describeAlreadyStartedRun } from "./run-start-creation-preflight";
import { describeStartedRun, TERMINAL_RUN_STATUSES, type AgentRunStatus } from "./run-status";
import { readAgentRunById } from "./store";
import { deleteRunTriggerForActor, setRunTriggerForActor } from "./trigger-service";
import { readRunTriggerByRunId } from "./trigger-store";

const START_AT = z.string().datetime({ offset: true });

export const START_AT_INVALID =
  "startAt must be one exact instant: an ISO date and time with its offset, for example 2027-03-01T09:00:00Z. Nothing was started.";
export const START_AT_PAST = "startAt is in the past. A run can only be set to start later. Nothing was started.";
export const START_AT_NEEDS_A_PERSON =
  "A start at a later time needs a person the run belongs to. Nothing was started.";
export const START_AT_OTHER_PERSON =
  "The run that starts this one belongs to someone else. Nothing was started.";

/** The schedule takes whole seconds and at least one second of notice. */
const SECOND_MS = 1_000;

/**
 * The instant of a `startAt`, or null when it is not one exact instant. A
 * fraction of a second is rounded UP, so a run never starts before its time. The
 * fraction is read from the text: a parsed date keeps milliseconds only.
 */
export function readStartAt(value: unknown): Date | null {
  const parsed = START_AT.safeParse(value);
  if (!parsed.success) return null;
  const [fraction = ""] = parsed.data.match(/\.\d+/) ?? [];
  const wholeSecond = Date.parse(parsed.data.replace(fraction, ""));
  return Number.isFinite(wholeSecond) ? new Date(wholeSecond + (/[1-9]/.test(fraction) ? SECOND_MS : 0)) : null;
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
  return at && at.getTime() - now < SECOND_MS ? { error: START_AT_PAST } : null;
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

type StartAnswer = { readonly runId?: unknown; readonly status?: unknown; readonly alreadyStarted?: unknown };
type Trigger = Awaited<ReturnType<typeof readRunTriggerByRunId>>;
type Run = NonNullable<Awaited<ReturnType<typeof readAgentRunById>>>;

/** A run that nothing has let go yet. */
const WAITS: ReadonlySet<string> = new Set(["pending_input", "pending_trigger", "armed"]);

/** The schedule and the run, in this order: a run that reads `armed` had its schedule written before the row named a job. */
async function readScheduled(runId: string): Promise<{ trigger: Trigger; run: Run | null }> {
  const trigger = await readRunTriggerByRunId(runId);
  return { trigger, run: await readAgentRunById(runId) };
}

/**
 * Is the start of this run really set, read from its own schedule row? A run
 * that still waits must be `armed` with a row that will let it go: enabled, not
 * cancelled, and naming its job (or already released). Its status alone does not
 * say so. A run that is no longer waiting is answered as it is, but a run that
 * was stopped without such a row is a start that was never set.
 */
function isSet(run: Run, trigger: Trigger): boolean {
  const live = Boolean(trigger?.enabled && !trigger.stoppedAt && (trigger.jobSchedulerId || trigger.releasedAt));
  return WAITS.has(run.status) ? run.status === "armed" && live : run.status !== "stopped" || live;
}

/** The answer about the run as it is, with the time that is really set for it (null when none is). */
function answerFor(start: StartAnswer, run: Run, trigger: Trigger, asked: Date, packageName: string): object {
  const runId = String(start.runId);
  const said = { packageName, runId, status: run.status };
  const set = trigger?.triggerType === "scheduled" && !trigger.stoppedAt ? trigger.scheduledAt : null;
  const overdue = run.status === "armed" && set && set.getTime() <= Date.now() ? " That time is over and the run has not started." : "";
  const kept = !start.alreadyStarted || set?.getTime() === asked.getTime()
    ? ""
    : set
      ? ` It keeps its start time ${set.toISOString()}; the start time of this call was not taken.`
      : " It has no start time; the start time of this call was not taken.";
  return {
    ...start,
    status: run.status,
    startAt: set?.toISOString() ?? null,
    message: `${start.alreadyStarted ? describeAlreadyStartedRun(said) : describeStartedRun(said)}${kept}${overdue}`,
  };
}

const repeatNotSet = (runId: string) =>
  `The first start with this key made the run ${runId}, which is not set to start: the first start is still setting its time or ended before it did, or a person cancelled it. Nothing was started by this call.`;
const repeatEnded = (runId: string) =>
  `The first start with this key made the run ${runId}, which was ended without a start time: it could not be scheduled, or a person removed its start time. Nothing was started by this call. A new start needs another key.`;

/**
 * The answer of a REPEATED start: the first run of its key, only read, never
 * written. A run whose start is not set is refused, so a repeat can neither
 * arm a run past the start gates nor report a start that will not happen.
 */
async function answerRepeat(start: StartAnswer, runId: string, at: Date, packageName: string): Promise<object> {
  try {
    const { trigger, run } = await readScheduled(runId);
    if (run && isSet(run, trigger)) return answerFor(start, run, trigger, at, packageName);
    if (run) return { error: WAITS.has(run.status) ? repeatNotSet(runId) : repeatEnded(runId) };
  } catch (err) {
    console.warn("[agent_run] the first run of a repeated later start could not be read, for run", runId, err);
  }
  return { error: `The first start with this key made the run ${runId}, which could not be read. Nothing was started by this call.` };
}

/**
 * Set the one-off schedule of the run this start created, and answer with the
 * status and the start time the run really has. Only the call that created the
 * run writes its schedule, right after the start gates it passed; a repeat with
 * the same key is answered from what is set (`answerRepeat`).
 *
 * A start succeeds only when the schedule was set and reads back. Otherwise the
 * run is ended here and the start is refused.
 */
export async function scheduleLaterStart(
  answer: object,
  input: { startAt: string; userId: string; packageName: string },
): Promise<object> {
  const start = answer as StartAnswer;
  const at = readStartAt(input.startAt);
  if (typeof start.runId !== "string" || !at) return answer;
  const runId = start.runId;
  if (start.alreadyStarted) return answerRepeat(start, runId, at, input.packageName);

  let refusal: string;
  try {
    const set = await setRunTriggerForActor(
      { userId: input.userId, source: "agent_run" },
      // The service reads a wall clock in a named zone: here the instant's own UTC one.
      { runId, triggerType: "scheduled", scheduledAt: at.toISOString().slice(0, 19), timezone: "UTC" },
      { failClosedOnCancelFailure: true },
    );
    if (set.ok) {
      const { trigger, run } = await readScheduled(runId);
      if (run && isSet(run, trigger)) return answerFor(start, run, trigger, at, input.packageName);
    }
    refusal = set.ok ? "the schedule did not read back" : set.error;
  } catch (err) {
    refusal = err instanceof Error ? err.message : String(err);
  }

  // The reason can carry a store's or a queue's own text: it goes to the log, never into the answer.
  console.warn("[agent_run] a later start could not be scheduled, for run", runId, refusal);
  if (await endUnscheduledRun(runId, input.userId)) {
    return startAtPastRefusal(input.startAt) ?? { error: "The later start could not be scheduled, and its run was ended. Nothing will start." };
  }
  return { error: `The later start could not be scheduled, and its run ${runId} could not be ended. Check that run before you start it again.` };
}

/**
 * End a run whose schedule could not be set, with whatever the attempt left of
 * the schedule. True only when the run reads stopped: the release job lets only
 * an `armed` run go, so a job the queue may still hold then starts nothing.
 */
async function endUnscheduledRun(runId: string, userId: string): Promise<boolean> {
  try {
    // Takes the job, the row and an `armed` run down together, under the trigger claim.
    await deleteRunTriggerForActor({ userId, source: "agent_run" }, { runId }).catch((err) => {
      console.warn("[agent_run] the schedule of an unscheduled later run could not be removed, for run", runId, err);
    });
    const run = await readAgentRunById(runId);
    if (run && !TERMINAL_RUN_STATUSES.has(run.status as AgentRunStatus)) {
      await stopRunRespectingPauseClaim({
        runId,
        fromStatus: run.status as AgentRunStatus,
        authority: await verifySessionAuthority(userId, run.orgId),
        readRun: () => readAgentRunById(runId),
      });
    }
    return (await readAgentRunById(runId))?.status === "stopped";
  } catch (err) {
    console.error("[agent_run] an unscheduled later run could not be ended, for run", runId, err);
    return false;
  }
}
