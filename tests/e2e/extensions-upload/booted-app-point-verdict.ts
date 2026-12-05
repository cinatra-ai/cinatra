// THE VERDICT ON A LISTED BOOTED-APP POINT (cinatra#5057).
//
// A point on the expected-failure list (./booted-app-points.ts) must fail, and
// for the reason the list states. The stated reason is an EXACT TEXT, with
// named placeholders (`{package}`) for the facts the cell knows; the cell hands
// their values to `point`, and the listed point fails as stated exactly when
// its failure message EQUALS the filled text. No pattern reads the message.
//
// The suite retries a failed test in CI, so a listed point that PASSES in one
// attempt must fail every later attempt of the same run too, or a retry in
// which it fails as listed would turn the run green. The spec's `point` helper
// keeps that fact as a marker file in a directory all attempts of a run share;
// this function decides, from what one attempt saw, what the attempt answers.
// Pure: it reads no file and writes none.

/** What one attempt saw: the marker of an earlier passing attempt, and the
 *  outcome of `run` (null when it was not run because the marker stood). */
export type ListedPointInput = {
  id: string;
  issue: string;
  /** The stated reason: an exact text with `{name}` placeholders. */
  reason: string;
  /** The values the cell gave for the placeholders. */
  values: Readonly<Record<string, string>>;
  markerExists: boolean;
  outcome: { threw: false } | { threw: true; message: string } | null;
};

/** `held: false`: the point failed as listed. `fail`: the attempt fails with
 *  that message, and writes the marker first when `writeMarker` is true. */
export type ListedPointVerdict = { held: false } | { fail: string; writeMarker: boolean };

/** The stated reason with its placeholders filled, or the first placeholder the
 *  cell gave no value for. A value the text does not name is ignored. */
export function fillStatedReason(
  reason: string,
  values: Readonly<Record<string, string>>,
): { ok: true; text: string } | { ok: false; missing: string } {
  let missing: string | null = null;
  const text = reason.replace(/\{([^{}]*)\}/g, (whole, name: string) => {
    if (Object.prototype.hasOwnProperty.call(values, name)) return values[name]!;
    missing ??= name;
    return whole;
  });
  return missing === null ? { ok: true, text } : { ok: false, missing };
}

export function judgeListedPoint(input: ListedPointInput): ListedPointVerdict {
  const { id, issue, reason, values, markerExists, outcome } = input;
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
  const filled = fillStatedReason(reason, values);
  if (!filled.ok) {
    return {
      fail: `${id}: the stated reason names {${filled.missing}} but the cell gave no ${filled.missing}`,
      writeMarker: false,
    };
  }
  if (outcome.message === filled.text) return { held: false };
  return {
    fail: `${id} fails, but not for its stated reason ${JSON.stringify(filled.text)}: ${outcome.message}`,
    writeMarker: false,
  };
}

/** The marker file's name for a point id. */
export function listedPointMarkerName(id: string): string {
  return `${id.replace(/[^A-Za-z0-9._-]/g, "_")}.passed`;
}
