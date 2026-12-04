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
//   connector.capability-provider-offered  a made-up connector registers an `email-send`
//                                        provider from its `register(ctx)`; the email
//                                        routing picker (/connectors/email) offers it
//                                        by its declared label. Expected failure: an
//                                        uploaded package's `capabilities` port is not
//                                        granted, so the install is refused
//
// The made-up email provider must not outlive its cell. With no assignment,
// platform mail goes to the one eligible provider (connected and able to send
// platform mail); with two, to none (src/lib/email-system.ts,
// `resolvePurposeConnectorId`). So a made-up provider that stayed would either
// take the instance's password-reset and verification mail and fail every
// send, or, beside one real eligible provider, end that provider's automatic
// choice and stop platform mail. The cell therefore archives any row the
// install left from its settings page (a platform admin's archive tears down
// the package's capability providers in the running process), and asserts the
// routing picker's page no longer carries it. Which ending applies is a stated
// table (./capability-provider-ending.ts): a refused install must leave
// nothing, and a row it left is archived and fails the cell.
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
//   - the made-up provider CHOSEN (saved in the email routing form and shown
//     after a reload), once connector.capability-provider-offered passes: the
//     form's one purpose is platform mail, so the walk needs a way to clear
//     the choice before it may save one. The generic choice of the other
//     capabilities (`setCapabilityProviderChoice`) has no screen.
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
  "connector.capability-provider-offered",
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
  "connector.capability-provider-offered": "cinatra#5546",
};
// END EXPECTED-FAILURES

// The failure each listed point must show today (its stated reason). Another
// failure is a harness fault, not the listed one, and fails the walk. Every
// pattern matches values the PRODUCT drew on the page, carried in the point's
// own message.
export const EXPECTED_FAILURE_REASONS: Readonly<Record<string, RegExp>> = {
  // The upload road's pre-finalize probe runs `register(ctx)` with the ports
  // the install will have; an uploaded package is unsigned, so its requested
  // `capabilities` port is not granted, the probe's `registerProvider` access
  // throws, and the screen refuses the install in those words.
  "connector.capability-provider-offered":
    /^the upload screen refused the install: .*host port "capabilities"\.registerProvider accessed but NOT GRANTED/,
};
