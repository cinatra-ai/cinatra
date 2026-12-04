// THE VERDICT ON A LISTED BOOTED-APP POINT (cinatra#5057).
//
// A point on the expected-failure list (./booted-app-points.ts) must fail, and
// for the reason the list states. The suite retries a failed test in CI, so a
// listed point that PASSES in one attempt must fail every later attempt of the
// same run too, or a retry in which it fails as listed would turn the run green.
// The spec's `point` helper keeps that fact as a marker file in a directory all
// attempts of a run share; this function decides, from what one attempt saw,
// what the attempt answers. Pure: it reads no file and writes none.

/** What one attempt saw: the marker of an earlier passing attempt, and the
 *  outcome of `run` (null when it was not run because the marker stood). */
export type ListedPointInput = {
  id: string;
  issue: string;
  reason: RegExp;
  markerExists: boolean;
  outcome: { threw: false } | { threw: true; message: string } | null;
};

/** `held: false`: the point failed as listed. `fail`: the attempt fails with
 *  that message, and writes the marker first when `writeMarker` is true. */
export type ListedPointVerdict = { held: false } | { fail: string; writeMarker: boolean };

export function judgeListedPoint(input: ListedPointInput): ListedPointVerdict {
  const { id, issue, reason, markerExists, outcome } = input;
  if (markerExists) {
    return {
      fail: `${id} PASSED in an earlier attempt of this run: remove it from EXPECTED_FAILURES (${issue})`,
      writeMarker: false,
    };
  }
  if (outcome === null) {
    return { fail: `${id} was not run and no earlier attempt passed it (a harness fault)`, writeMarker: false };
  }
  if (!outcome.threw) {
    return { fail: `${id} now PASSES: remove it from EXPECTED_FAILURES (${issue})`, writeMarker: true };
  }
  if (reason.test(outcome.message)) return { held: false };
  return {
    fail: `${id} fails, but not for its stated reason ${String(reason)}: ${outcome.message}`,
    writeMarker: false,
  };
}

/** The marker file's name for a point id. */
export function listedPointMarkerName(id: string): string {
  return `${id.replace(/[^A-Za-z0-9._-]/g, "_")}.passed`;
}
