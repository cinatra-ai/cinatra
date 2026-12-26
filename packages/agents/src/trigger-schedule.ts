import "server-only";
import { nextRecurrenceStart, recurrencePattern, type StoredRecurrence } from "./trigger-recurrence";
import {
  BACKGROUND_JOB_NAMES,
  enqueueBackgroundJob,
  ensureBackgroundJobRuntime,
} from "@/lib/background-jobs";
import { markTriggerReleased } from "./trigger-gate";
import { firstScheduleId } from "./trigger-job-id";

// ---------------------------------------------------------------------------
// trigger-schedule
// ---------------------------------------------------------------------------
// Configures the BullMQ side of the trigger gate:
//   - immediate  → mark released immediately; no queued job
//   - scheduled  → one-shot delayed job (enqueueBackgroundJob with delay)
//   - recurring  → JobScheduler with recurrence or cron + IANA tz
//                   (NEVER the deprecated `Queue.add(..., { repeat })` option)
//
// BullMQ 5.x's `Queue.add(..., { repeat })` is deprecated and slated for
// removal in v6, so we use `upsertJobScheduler` exclusively. One id serves the
// one-shot delayed job (jobId) and the recurring scheduler (schedulerId), so cancel
// paths can use a single id: the caller's own, or the first one of the run
// (./trigger-job-id).
// ---------------------------------------------------------------------------

export type ScheduleTriggerArgs = {
  runId: string;
  triggerType: "immediate" | "scheduled" | "recurring";
  scheduledAt?: Date;
  cronExpression?: string;
  recurrence?: StoredRecurrence;
  timezone: string;
  /** The id of the job; without one, the first id of the run. */
  jobSchedulerId?: string;
};

export type ScheduleResult = { jobSchedulerId: string | null };

/**
 * Configure the BullMQ side of the trigger.
 *
 * - immediate  → mark released; return { jobSchedulerId: null }
 * - scheduled  → one-shot delayed job (delay = scheduledAt - now); throws if
 *                scheduledAt is in the past
 * - recurring  → upsertJobScheduler with the supplied pattern + IANA tz;
 *                attempts:3, exponential backoff delay 5s on the job opts
 *                to survive transient Redis errors
 */
export async function scheduleTrigger(
  args: ScheduleTriggerArgs,
): Promise<ScheduleResult> {
  if (args.triggerType === "immediate") {
    await markTriggerReleased(args.runId);
    return { jobSchedulerId: null };
  }

  if (args.triggerType === "scheduled") {
    if (!args.scheduledAt) {
      throw new Error("scheduledAt is required for scheduled triggers");
    }
    // Clamp to zero to avoid negative delay from clock drift between the
    // service-layer validation and here. Use a 1-second floor: a scheduledAt
    // that is effectively "now" (delay < 1000 ms) should have been rejected by
    // the service layer's `<= Date.now()` guard; if it slipped through, treat
    // it as a past-time error to avoid ambiguous "fire immediately" semantics.
    const rawDelay = args.scheduledAt.getTime() - Date.now();
    if (rawDelay < 1000) {
      throw new Error("scheduled time is in the past or too close to now");
    }
    const delay = rawDelay;
    const id = args.jobSchedulerId ?? firstScheduleId(args.runId);
    // ATTEMPTS + BACKOFF, MATCHING THE RECURRING SCHEDULER BELOW (cinatra#2981).
    // This delayed job is a one-off schedule's ONLY
    // chance to fire, and BullMQ's default is a single attempt — so any failure
    // inside the release job ended the schedule silently, with the run left
    // armed and nothing remaining to release it. The release job already
    // reasoned as though retries existed ("A TRANSIENT ENQUEUE FAILURE IS THE
    // JOB'S RETRY … BullMQ re-runs this job"); this is what makes that true, and
    // it is what lets the fire path FAIL an attempt it could not serialize
    // rather than report a fire that never happened. Retries are safe on this
    // path: the release re-reads under the claim, the armed→queued CAS
    // tolerates a loser, and the execution job id collapses a duplicate.
    await enqueueBackgroundJob(
      BACKGROUND_JOB_NAMES.AGENT_RUN_TRIGGER_RELEASE,
      { runId: args.runId },
      {
        jobId: id,
        delay,
        attempts: 3,
        backoff: { type: "exponential", delay: 5_000 },
      },
    );
    return { jobSchedulerId: id };
  }

  if (args.triggerType === "recurring") {
    if (args.recurrence === "unreadable") throw new Error("the stored schedule cannot be read");
    let pattern = args.cronExpression;
    if (args.recurrence) {
      if (nextRecurrenceStart(args.recurrence, args.timezone, Date.now()) === null) {
        throw new Error("the schedule has no next start");
      }
      pattern = recurrencePattern(args.recurrence);
    }
    if (!pattern) {
      throw new Error("cronExpression is required for recurring triggers");
    }
    const runtime = await ensureBackgroundJobRuntime();
    const id = args.jobSchedulerId ?? firstScheduleId(args.runId);
    const queued = await runtime.queue.upsertJobScheduler(
      id,
      { pattern, tz: args.timezone },
      {
        name: BACKGROUND_JOB_NAMES.AGENT_RUN_TRIGGER_RELEASE,
        data: { runId: args.runId },
        opts: {
          attempts: 3,
          backoff: { type: "exponential", delay: 5_000 },
        },
      },
    );
    // The repeat strategy never throws, so a pattern without a next start queues nothing.
    if (!queued) throw new Error("the schedule has no next start");
    return { jobSchedulerId: id };
  }

  throw new Error(`invalid trigger configuration: ${JSON.stringify(args)}`);
}

export type CancelTriggerArgs = {
  jobSchedulerId: string | null;
  triggerType: "immediate" | "scheduled" | "recurring";
};

/**
 * Cancel a scheduled BullMQ trigger.
 *
 * - immediate  → no-op (immediate triggers never enqueue a job)
 * - recurring  → removeJobScheduler(id)
 * - scheduled  → getJob(id).remove() (one-shot delayed job)
 */
export async function cancelTriggerSchedule(
  args: CancelTriggerArgs,
): Promise<void> {
  if (!args.jobSchedulerId) return;
  const runtime = await ensureBackgroundJobRuntime();
  if (args.triggerType === "recurring") {
    await runtime.queue.removeJobScheduler(args.jobSchedulerId);
    return;
  }
  if (args.triggerType === "scheduled") {
    const job = await runtime.queue.getJob(args.jobSchedulerId);
    if (job) {
      await job.remove();
    }
  }
}
