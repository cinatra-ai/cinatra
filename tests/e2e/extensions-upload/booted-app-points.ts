// THE BOOTED APPLICATION'S EXTENSION POINTS, AND THEIR ONE EXPECTED-FAILURE
// LIST (cinatra#5057).
//
// The upload walk (upload-any-kind.spec.ts) installs made-up packages of every
// kind through the upload screen of a booted application and asks, per
// extension point, whether the package's contribution reaches the product
// surface. Each such assertion runs through the spec's `point(id, ...)` helper
// under one of the ids below:
//
//   agent.offered-to-start               the run picker (/agents) carries the made-up
//                                        agent's card, linked at its start address
//   skill.offered-on-card                an agent card's skills chooser (the workspace
//                                        settings page, Skills tab) offers the made-up
//                                        skill by its name and package, and the card
//                                        takes it as a saved row
//   artifact.object-type-listed          the artifacts area's type picker offers the
//                                        made-up artifact's declared object type
//   artifact.object-filed-under-type     an object filed under that type is found
//                                        through the artifacts area's type filter,
//                                        which offers the made-up pack
//   connector.setup-surface-rendered     the made-up schema-config connector's own
//                                        setup surface is drawn at its setup address
//   connector.host-port-install          a made-up connector that requests the
//                                        `capabilities` host port, and whose
//                                        `register(ctx)` reads that port, installs
//                                        through the upload screen: its setup surface
//                                        is drawn and no error toast stands. Expected
//                                        failure, cinatra#5546: the port of an uploaded
//                                        package is not granted, so the install is refused
//
// Not points: the skills catalog and the installed-extensions list, where the
// walk lands after an install, show that the package installed; they are not a
// place where core uses the package's contribution.
//
// A point that does not work for the made-up package stands in
// `EXPECTED_FAILURES` with the issue that opens it (a real issue reference,
// `<repo>#<number>`), and in `EXPECTED_FAILURE_REASONS` with the failure it must
// show. A listed point must fail for that reason (a point that starts to work,
// or fails for another reason, fails the walk); an unlisted point must pass.
// Each stated reason is an EXACT TEXT, not a pattern: the failure message must
// EQUAL it, with its `{name}` placeholders (from `REASON_PLACEHOLDERS` below)
// filled by the values the cell passes to `point`. A failure that says more or
// other, such as a refusal that also left bytes on disk, is not the listed one.
// This is the in-process border proof's rule
// (src/lib/__tests__/made-up-extension-border-proof.test.ts) in the same list
// form, read by the reader of scripts/audit/lib/expected-failure-list.mjs.
//
// THE LIST ONLY SHRINKS against the base branch: the vitest guard
// tests/e2e/__tests__/booted-app-extension-points.test.ts compares the block
// below with the copy of this file on the pull request's base branch, through
// the shared floor base guard (scripts/audit/lib/floor-base-guard.mjs). An entry
// for a point the base copy does not have is that new point's seed, not growth.
//
// NEXT STAGE:
//   - the package's own renderer as a point: waits for cinatra#5533, because an
//     uploaded package cannot ship a loadable renderer today (two reasons, both
//     on that issue).
//   - a capability provider chosen by a core consumer: not on the upload road.
//     An uploaded connector is unsigned and gets no host port, and this stays
//     (owner decision on cinatra#5546, which remains open as the later option);
//     a connector that offers a provider comes signed. The signed road is proven
//     in process (made-up-extension-border-proof.test.ts,
//     `connector.email-provider-routed` and the `family.*` points); here the
//     upload of a connector that asks for a port stays the listed failure
//     `connector.host-port-install`.
//   - a step kind resolved: the walk's made-up flow has a start and an end node
//     only, no step kind the compiler steps, and no screen lists a flow's steps
//     before a run; the run's steps are walked in made-up-agent-run.spec.ts,
//     parked behind cinatra#5461.
//
// This file holds data only: the Playwright spec and the vitest guard both
// import it, and it imports nothing.

// The points the walk asserts. One id per line: the shrink guard reads this
// block again at the base branch to tell a new point's seed from growth.
// BEGIN POINTS
export const BOOTED_APP_POINTS = [
  "agent.offered-to-start",
  "skill.offered-on-card",
  "artifact.object-type-listed",
  "artifact.object-filed-under-type",
  "connector.setup-surface-rendered",
  "connector.host-port-install",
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
  "connector.host-port-install": "cinatra#5546",
};
// END EXPECTED-FAILURES

// The placeholders a stated reason may name: the facts a cell passes to `point`.
//   {package}   the made-up package's name, as the cell supplied it
export const REASON_PLACEHOLDERS = ["package"] as const;

// The failure each listed point must show today (its stated reason), as the
// exact text the PRODUCT draws on the page, carried in the point's own message.
// Another failure is not the listed one and fails the walk.
export const EXPECTED_FAILURE_REASONS: Readonly<Record<string, string>> = {
  // The upload road's pre-finalize probe runs `register(ctx)` with the ports the
  // install will have; an uploaded package is unsigned, so its requested
  // `capabilities` port is not granted, the probe's read of `registerProvider`
  // on it throws, and the screen refuses the install in those words. The whole
  // message, as composed by the port (src/lib/extension-host-context.ts:1516-1519),
  // the probe (src/lib/extension-runtime-activate.ts:299), the install pipeline
  // (src/lib/extension-install-pipeline.ts:935-938, the clean variant: the
  // failed digest was removed), the supplied road
  // (src/lib/extension-runtime-activate.ts:1315) and the dispatcher, which
  // rolled the placeholder row back (packages/extensions/src/index.ts:1959-1962).
  // A refusal that left bytes on disk or a row behind words its end otherwise
  // and is not equal. The version is the fixture's own, 1.0.0.
  "connector.host-port-install":
    "the upload screen refused the install: install of {package} did not finalize the real-integrity pipeline (supplied-install-failed:install of {package}@1.0.0 could not activate (register-threw:[ExtensionHostContext] {package}: host port \"capabilities\".registerProvider accessed but NOT GRANTED — add \"capabilities\" to the extension manifest's cinatra.requestedHostPorts (least-privilege).): nothing was committed. No install-op journal, grant or provenance was written, the failed digest was GC'd, and the implementation bundled in the image stays in service.) — the package is not anchorable; the placeholder install row was rolled back so a re-install re-runs the pipeline.",
};
