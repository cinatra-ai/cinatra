/**
 * WHICH SCHEDULE A QUEUE JOB BELONGS TO (cinatra#6981).
 *
 * Every change of a schedule registers its job under an id of its own, before the job it
 * replaces is touched (./trigger-service). So two jobs of one run can stand side by side
 * for a moment, and the release job starts a run only for the job its row names.
 *
 * The first schedule of a confirmed proposal keeps the one id per run: a repeated
 * delivery then replaces its own job. A start at a later time has an id of its own too
 * (./later-start-job).
 */
import { randomUUID } from "node:crypto";
import { laterStartJobId } from "./later-start-job";

export const firstScheduleId = (runId: string): string => `trigger-release-${runId}`;

export const newScheduleId = (runId: string): string => `${firstScheduleId(runId)}-${randomUUID()}`;

/** The schedule id in a queue job's id, or null for a job this module did not name. */
export function scheduleIdOfJob(runId: string, jobId: string): string | null {
  // The queue names each time of a recurring schedule `repeat:<schedule id>:<time>`.
  const id = jobId.startsWith("repeat:") ? jobId.slice("repeat:".length, jobId.lastIndexOf(":")) : jobId;
  const known = id === laterStartJobId(runId) || id === firstScheduleId(runId) || id.startsWith(`${firstScheduleId(runId)}-`);
  return known ? id : null;
}

/**
 * Does the row name this job? A proposal's first job can come before its row has the id,
 * so for that id alone a row without one counts.
 */
export function rowNamesJob(
  row: { triggerType: string; jobSchedulerId: string | null } | null,
  runId: string,
  scheduleId: string | null,
): boolean {
  if (scheduleId === null) return true;
  if (!row) return false;
  if (row.jobSchedulerId === scheduleId) return true;
  return scheduleId === firstScheduleId(runId) && !row.jobSchedulerId && row.triggerType !== "immediate";
}
