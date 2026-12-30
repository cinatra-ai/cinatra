// The one strict reading of an upgrade verdict (scripts/upgrade/resolve-transition.mjs),
// for the path tests and for the Redis run of the works-after checks.

import assert from "node:assert/strict";

/**
 * Holds a verdict to the hop it is about and to its outcome.
 *
 * The resolver's standard output is the verdict and nothing else, so it is parsed
 * as a whole, as the paths parse it. Only the error output of a path mixes the
 * verdict with other lines (`mixed`): there it is the text between the outer braces.
 *
 * A lost or swapped version is refused with the same reason as the hop that was
 * asked for, so the service, the source and the target are compared too.
 *
 * @param {string} text
 * @param {[string, string, string]} hop  service, source, target
 * @param {"supported"|"refused"|"unsupported"|"explicitly-unsupported"|"unknown-service"} outcome
 *   "refused" is either refusal of a known service, so a row of the real matrix
 *   may change from unlisted to listed as unsupported.
 * @param {{ mixed?: boolean }} [options]
 */
export function checkVerdict(text, [service, from, to], outcome, { mixed = false } = {}) {
  const why = `${service} ${from}->${to}`;
  let v;
  try {
    v = JSON.parse(mixed ? text.slice(text.indexOf("{"), text.lastIndexOf("}") + 1) : text);
  } catch (err) {
    assert.fail(`${why}: no verdict (${err.message}) in: ${text}`);
  }
  assert.equal(typeof v?.supported, "boolean", `${why}: "supported" is no boolean in: ${text}`);
  // The reasons that resolveTransition gives (scripts/lib/upgrade-matrix.mjs).
  const reasons = {
    supported: [undefined],
    refused: ["unsupported", "explicitly-unsupported"],
    unsupported: ["unsupported"],
    "explicitly-unsupported": ["explicitly-unsupported"],
    "unknown-service": [`unknown-service:${service}`],
  }[outcome];
  assert.ok(reasons, `${why}: '${outcome}' is no outcome of a verdict`);
  assert.deepEqual([v.serviceId, v.from, v.to, v.supported], [service, from, to, outcome === "supported"], `${why}: another hop or outcome in: ${text}`);
  assert.ok(reasons.includes(v.reason), `${why}: the reason is '${v.reason}', expected one of [${reasons.join(", ")}], in: ${text}`);
  return v;
}
