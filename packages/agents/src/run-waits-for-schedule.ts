import { PRE_EXECUTION_RUN_STATUSES, recommendationRunHasStartedForRow } from "./run-status";
import { runStandsAtMidRunScreenMoment } from "./run-surface-status";

/**
 * DOES A ONE-OFF TIME START THIS RUN (cinatra#6981)? Only a run that has not started, and
 * that waits for one:
 *
 *   pending_input, pending_trigger   setting the time arms it
 *   armed                            the release job lets it go at the time
 *   pending_approval, not started    its setup form is open, and
 *   queued, setup answer sent        the end of setup arms it (./execution)
 *
 * It starts nothing in a run that already started: `running`, `waiting_trigger`, a gate
 * raised mid-flight, and every ended run. A `queued` run past its setup goes on by itself;
 * only the caller can say whether its agent waits for the schedule there.
 */
export function oneOffTimeStartsRun(run: {
  status: string;
  startedAt?: Date | string | null;
  humanWaitAttemptId?: string | null;
  lifecycleMoment?: string | null;
}): boolean {
  if (PRE_EXECUTION_RUN_STATUSES.has(run.status)) return true;
  return runSetupIsOpen(run);
}

/**
 * IS THIS RUN'S SETUP STILL OPEN (cinatra#6940)? It has not started, and it waits at its
 * setup form, or an answer was sent and its job has not come to the next step yet: the
 * run is `queued` then and still states a moment. Its inputs are not complete.
 */
export function runSetupIsOpen(run: Parameters<typeof oneOffTimeStartsRun>[0]): boolean {
  if (recommendationRunHasStartedForRow(run)) return false;
  return run.status === "pending_approval" || (run.status === "queued" && runStandsAtMidRunScreenMoment(run.lifecycleMoment));
}
