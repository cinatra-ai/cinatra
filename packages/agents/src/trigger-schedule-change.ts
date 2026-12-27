import "server-only";
import { cancelTriggerSchedule } from "./trigger-schedule";
import {
  createOrUpdateRunTrigger,
  readRunTriggerByRunId,
  type CreateOrUpdateTriggerInput,
  type TriggerRecord,
} from "./trigger-store";

/** The row certainly does not carry the change; `cause` is the store's own failure. */
export class RowNotWrittenError extends Error {}

/**
 * The one write that is the change. A write can land and still report a failure, so then
 * the row itself is asked. A row that cannot be read either keeps both jobs: whichever it
 * names starts the run, the other one starts nothing.
 */
export async function writeRow(next: CreateOrUpdateTriggerInput): Promise<void> {
  try {
    await createOrUpdateRunTrigger(next);
  } catch (err) {
    let row: TriggerRecord | null;
    try {
      row = await readRunTriggerByRunId(next.runId);
    } catch {
      throw err;
    }
    const landed = next.jobSchedulerId
      ? row?.jobSchedulerId === next.jobSchedulerId
      : row?.triggerType === "immediate" && row.releasedAt?.getTime() === next.releasedAt?.getTime();
    if (!landed) throw new RowNotWrittenError("the schedule row was not written", { cause: err });
  }
}

/** A job no row names starts nothing, so a failure here costs nothing. A recurring one removes itself at its next time. */
export async function removeUnnamedJob(runId: string, job: Parameters<typeof cancelTriggerSchedule>[0]): Promise<void> {
  try {
    await cancelTriggerSchedule(job);
  } catch (err) {
    console.warn("[trigger-schedule] a job that no schedule names could not be removed, for run", runId, err);
  }
}
