/**
 * The queue job of a start at a later time (cinatra#6834) has an id of its own.
 * Only that start writes it (./later-start), so the release job can hold THIS
 * job to its own schedule and leave every other schedule as it is: the job lets
 * its run go only while the run's schedule row names it (./trigger-release-job).
 */
export const laterStartJobId = (runId: string): string => `later-start-release-${runId}`;

/** The id of every other schedule's job or scheduler (./trigger-schedule). */
export function triggerReleaseJobId(runId: string): string {
  return `trigger-release-${runId}`;
}
