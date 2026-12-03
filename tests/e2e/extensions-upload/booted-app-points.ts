// THE BOOTED APPLICATION'S EXTENSION POINTS, AND THEIR ONE EXPECTED-FAILURE
// LIST (cinatra#5057).
//
// The upload walk (upload-any-kind.spec.ts) installs made-up packages of every
// kind through the upload screen of a booted application and asks, per
// extension point, whether the package's contribution reaches the product
// surface. Each such assertion runs through the spec's `point(id, ...)` helper
// under one of the ids below:
//
//   artifact.object-type-listed          the artifacts area's type picker offers the
//                                        made-up artifact's declared object type
//   connector.setup-surface-rendered     the made-up schema-config connector's own
//                                        setup surface is drawn at its setup address
//   artifact.drawn-by-package-renderer   the page of an object filed under the made-up
//                                        type is drawn by the renderer the package
//                                        declares in `cinatra.artifact.ui`
//
// A point that does not work for the made-up package stands in
// `EXPECTED_FAILURES` with the issue that opens it, and in
// `EXPECTED_FAILURE_REASONS` with the failure it must show. A listed point must
// fail for that reason (a point that starts to work, or fails for another
// reason, fails the walk); an unlisted point must pass. This is the in-process
// border proof's rule (src/lib/__tests__/made-up-extension-border-proof.test.ts)
// in the same list form, read by the same reader
// (scripts/audit/lib/expected-failure-list.mjs).
//
// THE LIST ONLY SHRINKS against the base branch: the vitest guard
// tests/e2e/__tests__/booted-app-extension-points.test.ts compares the block
// below with the copy of this file on the pull request's base branch, through
// the shared floor base guard (scripts/audit/lib/floor-base-guard.mjs). An entry
// for a point the base copy does not have is that new point's seed, not growth.
//
// This file holds data only: the Playwright spec and the vitest guard both
// import it, and it imports nothing.

// The points the walk asserts. One id per line: the shrink guard reads this
// block again at the base branch to tell a new point's seed from growth.
// BEGIN POINTS
export const BOOTED_APP_POINTS = [
  "artifact.object-type-listed",
  "connector.setup-surface-rendered",
  "artifact.drawn-by-package-renderer",
] as const;
// END POINTS

export type BootedAppPoint = (typeof BOOTED_APP_POINTS)[number];

// ---------------------------------------------------------------------------
// THE ONE EXPECTED-FAILURE LIST. One line per point: "<point id>": "<issue>".
// The block between the two marker lines is read again at the base branch by the
// shrink guard — keep one entry per line.
// ---------------------------------------------------------------------------
// BEGIN EXPECTED-FAILURES
export const EXPECTED_FAILURES: Readonly<Record<string, string>> = {
  "artifact.drawn-by-package-renderer": "cinatra#5057-TBD",
};
// END EXPECTED-FAILURES

// The failure each listed point must show today (its stated reason). Another
// failure is a harness fault, not the listed one, and fails the walk. Every
// pattern matches values the PRODUCT drew on the page, carried in the point's
// own message.
export const EXPECTED_FAILURE_REASONS: Readonly<Record<string, RegExp>> = {
  // The page of the filed object resolves its display by the row's own object
  // type and media type (src/app/artifacts/[id]/renderer-resolution.ts). The
  // row keeps its base type when a person sets its meaning (the picker never
  // re-types: src/app/artifacts/upload-typing-actions.ts `assertUploadMeaning`),
  // and the made-up renderer is registered for the made-up type only
  // (packages/objects/src/integration/register-artifact-extensions.ts), so the
  // semantic rung finds none and the representation rung draws the row with the
  // display that covers `text/plain` (src/app/artifacts/[id]/renderer-dispatch.ts,
  // case 2): the page's display region says `data-render-dispatch="representation"`,
  // with no degraded notice and no element of the made-up renderer.
  "artifact.drawn-by-package-renderer":
    /^the artifact page draws: dispatch "representation", degraded notice none, elements of the package's renderer 0 \(wanted: /,
};
