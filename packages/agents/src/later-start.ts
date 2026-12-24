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
import { describeStartedRun } from "./run-status";
import { readAgentRunById } from "./store";
import { setRunTriggerForActor } from "./trigger-service";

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
 * Without a starter there is nothing to carry.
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

/**
 * Set the one-off schedule of a run this start created, and answer with the
 * status the run really has.
 *
 * It also repairs a FIRST start that created its run and ended before the
 * schedule stood: the repeated start finds that run still `pending_input`, with
 * no schedule that names a job, and sets it. A run past that point is answered
 * as it is, and nothing is set twice (the re-ask runs under the trigger claim,
 * so two starts at once set one schedule). A run a person's own start parked
 * (`humanPresent`) waits for that person and is never scheduled here.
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
  if (typeof start.runId !== "string" || start.status !== "pending_input" || !at) return answer;
  const runId = start.runId;
  const before = await readAgentRunById(runId);
  if (!before || before.humanPresent) return answer;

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
  if (run && run.status !== "pending_input") {
    const said = { packageName: input.packageName, runId, status: run.status };
    const message = start.alreadyStarted ? describeAlreadyStartedRun(said) : describeStartedRun(said);
    return { ...answer, status: run.status, message };
  }

  // The reason can carry a store's or a queue's own text: it goes to the log, never into the answer.
  console.warn("[agent_run] a later start could not be scheduled, for run", runId, refusal);
  const over = startAtPastRefusal(input.startAt);
  if (input.keyed && !over) {
    return { error: "The later start could not be scheduled. Nothing will start; start again with the same key to try once more." };
  }
  if (run) {
    try {
      // One attempt, from `pending_input` only: a run another start moved on meanwhile is left alone.
      await stopRunRespectingPauseClaim({
        runId,
        fromStatus: "pending_input",
        authority: await verifySessionAuthority(input.userId, run.orgId),
        readRun: async () => null,
      });
    } catch (err) {
      console.error("[agent_run] an unscheduled later run could not be stopped, for run", runId, err);
    }
  }
  return over ?? { error: "The later start could not be scheduled. Nothing will start." };
}
