import "server-only";

// A START AT A LATER TIME (cinatra#6834): the optional `startAt` of `agent_run`.
//
// There is no second scheduler here. A start with a time creates the run
// pre-dispatch, as every run that waits for a schedule is created, and gives it
// the EXISTING one-off schedule: the same row, the same queue and the same
// release job, which lets the run go at its time with every check it makes at
// that moment. A run stopped before then never starts.
//
// ONE RULE FOR EVERYTHING AFTER THAT: this module writes once, for the run the
// call itself created. A write that reports a failure makes the answer a
// failure, whatever can be read afterwards. Every call that finds a run says
// what is stored for it, and changes nothing.

import { notifyStartMissedOver } from "./run-wait-notifier";
import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import type { OboCeilingChain } from "@cinatra-ai/mcp-server/obo-ceiling";
import { deriveRunOboCeilingJson, starterRunCeiling } from "./agent-run-serde";
import { advanceAgentRun } from "./lifecycle-coordinator";
import { readAgentRunById } from "./store";
import { cancelTriggerSchedule } from "./trigger-schedule";
import { withTriggerClaim } from "./trigger-claim";
import { createOrUpdateRunTrigger, deleteRunTriggerByRunId, readRunTriggerByRunId } from "./trigger-store";
import { laterStartJobId } from "./later-start-job";
import { BACKGROUND_JOB_NAMES, enqueueBackgroundJob, ensureBackgroundJobRuntime } from "@/lib/background-jobs";
import { verifySessionAuthority } from "@/lib/org-write/authority";
import { syncRunTriggerPmTask } from "@/lib/pm-integration-providers";

const START_AT = z.string().datetime({ offset: true });

export const START_AT_INVALID =
  "startAt must be one exact instant: an ISO date and time with its offset and at most three digits for the fraction of a second, for example 2027-03-01T09:00:00Z. Nothing was started.";
export const START_AT_PAST =
  "startAt is in the past or less than a second away. A run can only be set to start later. Nothing was started.";
export const START_AT_NEEDS_A_PERSON =
  "A start at a later time needs a person the run belongs to. Nothing was started.";
export const START_AT_OTHER_PERSON =
  "The run that starts this one belongs to someone else. Nothing was started.";

/** The least notice of a start time, the same as for every one-off schedule. */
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

type Run = NonNullable<Awaited<ReturnType<typeof readAgentRunById>>>;

/**
 * waits: armed, its time is ahead and its schedule is complete. overdue: its time
 * came and it has not started yet. unscheduled: nothing is set to start it.
 * letGo: it was released. ended: stopped or failed.
 */
type StartState = "waits" | "overdue" | "unscheduled" | "letGo" | "ended";

/** What a call asks for, as far as the run keeps it. */
export type LaterStart = {
  startAt: string;
  inputParams: Record<string, unknown>;
  timeoutSeconds: number | null;
  userId: string;
  orgId: string;
  templateId: string;
  /** The project whose access was asked for this call. */
  projectId: string | null;
  starterRunId: string | null;
  frameCeiling: OboCeilingChain | null | undefined;
};

type StoredStart = {
  runId: string;
  status: string;
  /** The stored start time, never the asked one; null when none is stored. */
  startAt: string | null;
  run: Run;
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
  const answer = (state: StartState, says: string): StoredStart => ({ runId, status, startAt, run, state, says });

  if (status === "stopped" || status === "failed") return answer("ended", `Run ${runId} is ${status} and will not start; ${time}.`);
  if (!NOT_LET_GO.has(status)) return answer("letGo", `Run ${runId} was already let go (status: ${status}); ${time}.`);
  const scheduled = status === "armed" && trigger?.enabled && !trigger.stoppedAt && trigger.jobSchedulerId;
  if (!at || !scheduled) {
    return answer("unscheduled", `Run ${runId} has no schedule that will start it (status: ${status}), unless the call that created it is still setting one.`);
  }
  if (trigger.releasedAt || at.getTime() <= Date.now()) return answer("overdue", `Run ${runId} was to start at ${startAt} and has not started (status: ${status}).`);
  return answer("waits", `Run ${runId} waits for its start time ${startAt} (status: ${status}).`);
}

/**
 * Give the run this call created its one-off schedule, or throw.
 *
 * THE ROW IS WRITTEN LAST, and it is the only thing that lets the job start the
 * run (./trigger-release-job). A failure before it leaves a job that starts
 * nothing. The row's own write can land and still report a failure, so then the
 * row is taken away again. All of it happens under the trigger claim, so nobody
 * sees half of it. Nothing is tried twice.
 */
async function setSchedule(runId: string, at: Date, input: LaterStart): Promise<void> {
  const jobId = laterStartJobId(runId);
  const authority = await verifySessionAuthority(input.userId, input.orgId);
  let complete = false;
  try {
    await withTriggerClaim(runId, async (existing) => {
      if (existing) throw new Error("the run already has a schedule");
      await advanceAgentRun({
        run: { id: runId, orgId: input.orgId, status: "pending_input" },
        release: {
          reason: "continue", from: "pending_input", to: "armed", onLostRace: "throw",
          dispatch: { kind: "await_trigger", why: "the job set below lets the run go at its time" },
        },
        authority,
      });
      // The delay counts from the moment the queue takes the job, so nothing slow may stand between the two.
      await ensureBackgroundJobRuntime();
      const delay = at.getTime() - Date.now();
      if (delay < LEAST_NOTICE_MS) throw new Error("the start time came too near");
      await enqueueBackgroundJob(
        BACKGROUND_JOB_NAMES.AGENT_RUN_TRIGGER_RELEASE,
        { runId },
        { jobId, delay, attempts: 3, backoff: { type: "exponential", delay: 5_000 } },
      );
      try {
        await createOrUpdateRunTrigger({ runId, triggerType: "scheduled", scheduledAt: at, timezone: "UTC", enabled: true, jobSchedulerId: jobId });
      } catch (err) {
        await takeRowAway(runId, jobId);
        throw err;
      }
      complete = true;
    });
  } catch (err) {
    // The claim's own transaction carries no data: once every write has succeeded, losing it changes nothing.
    if (!complete) throw err;
    console.warn("[agent_run] the claim of a later start did not end cleanly after its last write, for run", runId, err);
  }
  // The mirror in a project tool, as for every schedule: it never fails the start.
  await syncRunTriggerPmTask({ runId, triggerType: "scheduled", scheduledAt: at.toISOString(), cronExpression: null, timezone: "UTC", enabled: true })
    .catch((err: unknown) => console.warn("[agent_run] the project tool did not take the schedule of a later start, for run", runId, err));
}

/** The one undo. The job goes only after the row: a row that stays keeps its job, so it never promises a start that cannot come. */
async function takeRowAway(runId: string, jobId: string): Promise<void> {
  try {
    await deleteRunTriggerByRunId(runId);
    await notifyStartMissedOver(runId);
    await cancelTriggerSchedule({ jobSchedulerId: jobId, triggerType: "scheduled" });
  } catch (err) {
    console.error("[agent_run] the failed schedule of a later start could not be taken away whole, for run", runId, err);
  }
}

type StartAnswer = { readonly runId?: unknown; readonly alreadyStarted?: unknown };

/**
 * The answer of a start at a later time, from the answer of the start flow.
 *
 *   - A refusal goes through as it is.
 *   - A run this call created gets its schedule, once. When any write of it
 *     reports a failure the answer is a failure, and nothing is read that could
 *     make it look better. When all succeeded, what is stored is read, because
 *     the run can have ended or lost its schedule meanwhile.
 *   - A run the start key already names is only read (`answerRepeat`).
 */
export async function answerLaterStart(
  answer: object,
  input: LaterStart,
): Promise<object> {
  const start = answer as StartAnswer;
  const asked = readStartAt(input.startAt);
  if (typeof start.runId !== "string" || !asked) return answer;
  const runId = start.runId;
  if (start.alreadyStarted) return answerRepeat(runId, asked, input);

  try {
    await setSchedule(runId, asked, input);
  } catch (err) {
    // The reason can carry a store's or a queue's own text: it goes to the log, never into the answer.
    console.warn("[agent_run] the schedule of a later start could not be set, for run", runId, err);
    return { error: `The schedule could not be set. Run ${runId} exists. Stop that run before you start the same work in another way.`, runId };
  }
  const stored = await read(runId);
  if (!stored) return { error: `Run ${runId} could not be read, so its state is not known. Check that run before you start it again.`, runId };
  const { says, state, run: _run, ...facts } = stored;
  return state === "unscheduled" || state === "ended" ? { error: says, ...facts } : { ...facts, message: says };
}

/** The scope limit a run of this call would get, as the run creator derives it. */
async function askedCeiling(asked: LaterStart): Promise<string> {
  const parentOboCeiling = await starterRunCeiling(asked.starterRunId, asked.orgId, asked.frameCeiling);
  const json = await deriveRunOboCeilingJson({ templateId: asked.templateId, orgId: asked.orgId, projectId: asked.projectId, parentOboCeiling });
  return ceilingText(json === null ? null : (JSON.parse(json) as OboCeilingChain));
}

/** A scope limit is a set: its order does not count. */
const ceilingText = (chain: OboCeilingChain | null) =>
  JSON.stringify((chain ?? []).map(({ tier, id }) => JSON.stringify([tier, id])).sort());

/** Inputs as the store keeps them: written as JSON and read back, which turns -0 into 0 and a number too large into null. */
const asStored = (inputs: unknown): unknown => JSON.parse(JSON.stringify(inputs));

const KEY_TAKEN = "This key already names a run";
const UNCHANGED = "Nothing was started or changed.";

/**
 * A REPEATED start: the run its key already names, read and never written. It
 * succeeds only when that run waits for the asked time with the asked inputs and
 * the asked timeout. Everything else is refused with what is stored.
 *
 * THE PROJECT AND THE SCOPE LIMIT COME FIRST. The key is bound to the person and
 * to the caller's own limit, not to the project or to the starter's stored limit,
 * so it can name a run outside of both. Such a run is not this caller's to hear
 * about: the refusal shows no id, no status, no time and no inputs.
 */
async function answerRepeat(runId: string, at: Date, asked: LaterStart): Promise<object> {
  const stored = await read(runId);
  let ceiling: string;
  try {
    if (!stored) throw new Error("the run could not be read");
    if ((stored.run.projectId ?? null) !== asked.projectId) {
      return { error: `${KEY_TAKEN} in another project. ${UNCHANGED} Use another key for this project.` };
    }
    ceiling = await askedCeiling(asked);
  } catch (err) {
    console.warn("[agent_run] a repeated later start could not be compared with its first run", runId, err);
    return { error: `${KEY_TAKEN} that could not be compared with this call. ${UNCHANGED}` };
  }
  if (ceilingText(stored.run.oboCeiling) !== ceiling) {
    return { error: `${KEY_TAKEN} with another scope limit. ${UNCHANGED} Use another key for this scope.` };
  }

  const { says, state, run, ...facts } = stored;
  const repeat = { ...facts, alreadyStarted: true as const };
  const differs = [
    ...(facts.startAt === at.toISOString() ? [] : ["another start time"]),
    ...((run.timeoutSeconds ?? null) === asked.timeoutSeconds ? [] : ["another timeout"]),
    // A run that was let go can have changed its own stored inputs since.
    ...(state === "letGo" || state === "ended" || isDeepStrictEqual(run.inputParams, asStored(asked.inputParams)) ? [] : ["other inputs"]),
  ];
  const said = `${KEY_TAKEN}. ${UNCHANGED} ${says}`;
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
