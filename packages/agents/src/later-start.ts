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
import { describeStartedRun, type AgentRunStatus } from "./run-status";
import { readAgentRunById } from "./store";
import { setRunTriggerForActor } from "./trigger-service";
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
 * fraction of a second is rounded UP, so a run never starts before its time.
 */
export function readStartAt(value: unknown): Date | null {
  const parsed = START_AT.safeParse(value);
  const ms = parsed.success ? Date.parse(parsed.data) : Number.NaN;
  return Number.isFinite(ms) ? new Date(Math.ceil(ms / SECOND_MS) * SECOND_MS) : null;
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

/** The namespaced answer of the claimed re-ask below; it never leaves this module. */
const ALREADY_SET = "cinatra:later-start-already-set";

type StartAnswer = { readonly runId?: unknown; readonly status?: unknown; readonly alreadyStarted?: unknown };
type Trigger = Awaited<ReturnType<typeof readRunTriggerByRunId>>;

/** A run that nothing has let go yet. */
const WAITS: ReadonlySet<string> = new Set(["pending_input", "pending_trigger", "armed"]);

/** Does this row name a job that will let the run go, or was it let go? An `armed` run alone does not say so. */
const stands = (trigger: Trigger) => Boolean(trigger && !trigger.stoppedAt && (trigger.jobSchedulerId || trigger.releasedAt));

/** The answer about the run as it is, with the time that is really set for it (null when none is). */
function answerFor(start: StartAnswer, run: { status: string }, trigger: Trigger, asked: Date, packageName: string): object {
  const runId = String(start.runId);
  const said = { packageName, runId, status: run.status };
  const set = trigger?.triggerType === "scheduled" && !trigger.stoppedAt ? trigger.scheduledAt : null;
  const kept = !start.alreadyStarted || set?.getTime() === asked.getTime()
    ? ""
    : set
      ? ` It keeps its start time ${set.toISOString()}; the start time of this call was not taken.`
      : " It has no start time; the start time of this call was not taken.";
  return {
    ...start,
    status: run.status,
    startAt: set?.toISOString() ?? null,
    message: `${start.alreadyStarted ? describeAlreadyStartedRun(said) : describeStartedRun(said)}${kept}`,
  };
}

/**
 * Set the one-off schedule of a run this start created, and answer with the
 * status and the start time the run really has.
 *
 * A start succeeds only when its schedule stands: the row names its job. It also
 * repairs a FIRST start that created its run and ended before that, wherever it
 * ended: the run may still be `pending_input`, or already `armed` with a row
 * that names no job (the service takes the job back when its last write fails).
 * The repeated start finds that and sets the schedule. Nothing is set twice: the
 * re-ask runs under the trigger claim, so two starts at once set one schedule.
 * Left as they are: a run that was let go, a schedule a person cancelled, and a
 * run a person's own start parked (`humanPresent`).
 *
 * When the schedule cannot be set, the start is refused. A start WITH a key
 * leaves its run as it is, so that the repeat can finish it; without a key, or
 * once the time is over, nothing can, and the run is stopped.
 */
export async function scheduleLaterStart(
  answer: object,
  input: { startAt: string; userId: string; packageName: string; keyed: boolean },
): Promise<object> {
  const start = answer as StartAnswer;
  const at = readStartAt(input.startAt);
  if (typeof start.runId !== "string" || !at) return answer;
  const runId = start.runId;
  const before = await readAgentRunById(runId);
  if (!before) return answer;
  const found = await readRunTriggerByRunId(runId);
  const leftAsItIs = !WAITS.has(before.status) || before.humanPresent || found?.stoppedAt;
  if (leftAsItIs || (before.status === "armed" && stands(found))) {
    return answerFor(start, before, found, at, input.packageName);
  }

  let refusal: string | null = null;
  try {
    const set = await setRunTriggerForActor(
      { userId: input.userId, source: "agent_run" },
      // The service reads a wall clock in a named zone: here the instant's own UTC one.
      { runId, triggerType: "scheduled", scheduledAt: at.toISOString().slice(0, 19), timezone: "UTC" },
      {
        failClosedOnCancelFailure: true,
        reverify: (existing) => (existing?.jobSchedulerId || existing?.releasedAt ? ALREADY_SET : null),
      },
    );
    if (!set.ok) refusal = set.error;
  } catch (err) {
    refusal = err instanceof Error ? err.message : String(err);
  }

  const run = await readAgentRunById(runId);
  const trigger = await readRunTriggerByRunId(runId);
  // A refused or failed setting is never a success for a run that still waits, whatever its status says.
  const isSet = refusal === null || refusal === ALREADY_SET;
  if (run && (!WAITS.has(run.status) || (isSet && run.status === "armed" && stands(trigger)))) {
    return answerFor(start, run, trigger, at, input.packageName);
  }

  // The reason can carry a store's or a queue's own text: it goes to the log, never into the answer.
  console.warn("[agent_run] a later start could not be scheduled, for run", runId, refusal);
  const over = startAtPastRefusal(input.startAt);
  if (input.keyed && !over) {
    return { error: "The later start could not be scheduled. Nothing will start; start again with the same key to try once more." };
  }
  if (run && !stands(trigger)) {
    try {
      // One attempt, from the status just read: a run another start moved on meanwhile is left alone.
      await stopRunRespectingPauseClaim({
        runId,
        fromStatus: run.status as AgentRunStatus,
        authority: await verifySessionAuthority(input.userId, run.orgId),
        readRun: async () => null,
      });
    } catch (err) {
      console.error("[agent_run] an unscheduled later run could not be stopped, for run", runId, err);
    }
  }
  return over ?? { error: "The later start could not be scheduled. Nothing will start." };
}
