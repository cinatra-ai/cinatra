#!/usr/bin/env node
// Discovery gate for the MATERIALIZED extension test suites (cinatra#2288).
//
// WHAT WAS BROKEN. Host CI ran vitest for a HAND-LISTED set of extension
// packages — four before #2295, eight after it. Every other companion repo's
// suite ran in no gate anywhere, while each companion repo's OWN ci.yml
// deliberately skips its tests on the written grounds that the cinatra
// monorepo runs them (see `Skipping standalone tests` in every materialized
// extensions/<scope>/<slug>/.github/workflows/ci.yml). For all but the
// hand-listed few that premise was FALSE: ~1,600 tests across 30+ suites had
// no runner at all, and the host `tsc` pass — the only thing that saw those
// files — catches type defects only. A runtime regression reached production
// ungated (cinatra#2288's grounding; openai-connector#75/#76 is the concrete
// miss).
//
// WHY A LOOP AND NOT MORE PINNED STEPS. Hand-pinning is what let the hole grow
// to 32 packages: a newly cloned extension, or a new test file in an existing
// one, joined the hole by DEFAULT because nobody edited build-image.yml. This
// gate inverts that default — every materialized package is discovered, every
// vitest suite runs, and anything not run is named in the printed manifest and
// (unless it is a ledger carve-out below) turns the gate RED.
//
// WHY NOT #2249's REMEDY (fold the tier into the root vitest include). Each
// extension ships its own vitest config with package-local aliases (repoRoot
// stubs, `@/` mapping) and, where needed, a DOM environment; the root config
// would have to absorb 30+ divergent alias sets. What carries over from
// #2249 is the PRINCIPLE — discovery over per-file pinning — not its
// mechanism. Each suite keeps running under its own config, from its own
// package dir, exactly as the hand-listed steps did.
//
// THE FIVE CHECKS THIS GATE ENFORCES
//
//   1. EVERY vitest suite runs.       Discovered, never hand-listed.
//   2. NO SILENT TRUNCATION.          For every package it runs, the set of
//      test files vitest actually EXECUTED (read off the JSON reporter) must
//      cover every vitest-collectable test file ON DISK. This is not
//      theoretical: a package that ships no vitest config of its own inherits
//      the HOST ROOT vitest.config.ts, whose `include` is written for the host
//      tree — `blog-idea-artifact` and `blog-post-artifact` each ship a real
//      test file that collected NOTHING under that inherited config and exited
//      "No test files found". A file-count-blind gate would have reported
//      those two as skipped-and-fine. This one names the file and fails.
//   3. THE COMPANION SKIP STAYS HONEST (cinatra#2288 AC6). A package whose own
//      ci.yml skips its tests because the monorepo "runs these" MUST actually
//      be run here. If one is not — and is not a named carve-out — the gate
//      fails and says which repo is making a claim the host does not honour.
//      This is the invariant that keeps the premise true as the fleet grows,
//      in the only place that can prove it. A skipping package whose test
//      sources name `node:test` (the fleet's one other runner) is therefore RUN
//      here with `node --test`, one file at a time, and enforced like a vitest
//      suite: green, and every on-disk test file executed with at least one
//      test. Its own ci.yml skips it, so in CI this gate is where it runs.
//   4. CARVE-OUTS ARE PIN- AND SHAPE-SCOPED, AND SELF-RETIRING. An entry
//      tolerates ONE documented failure, at ONE pinned sha, in a CLEAN
//      checkout of it. It is still RUN. If the observed shape differs from the
//      recorded one in ANY direction — more failures, DIFFERENT failures at the
//      same count, fewer tests collected, different uncollected files, a
//      different exit code, or newly green —
//      the gate FAILS and prints both shapes, because the entry no longer
//      describes reality. If the pin MOVES — or the package's own repository
//      identity cannot be established, or its tree has local modifications —
//      the entry stops applying altogether and the package is enforced like
//      any other: green passes, red blocks. A carve-out can therefore neither
//      absorb a regression it was not written for nor quietly outlive the
//      defect it documents — the exact failure mode that produced
//      cinatra#2288.
//
//      A stale entry (pin moved past it, or the package is gone) is a NOTICE,
//      not a failure: it already grants no exemption, and hard-failing on it
//      would block the automated dev-lock bump PR on a bookkeeping edit.
//   5. "NOT VITEST" IS A FINDING, NOT AN ASSUMPTION. A package with test files
//      that this gate declines to run must say WHY on evidence: a test source
//      naming `node:test` (the fleet's one other runner) proves another runner
//      exists. With no vitest signal AND no such name, the "other" verdict is a
//      guess, and the manifest line `its own CI runs <script>` would be a claim
//      nothing checked — a written-but-unverified premise, which is the defect
//      cinatra#2288 documents, not a fix for it. The gate FAILS instead.
//      Closes the one discovery escape a signal-based classifier still had: a
//      suite written against vitest's GLOBALS, in a package that names vitest
//      nowhere, imports it nowhere, and ships no config, would otherwise be
//      classified "other" and silently rejoin the hole.
//
// FAIL-CLOSED. Zero materialized packages, or zero discovered vitest suites,
// is a hard failure (the clone-back-failed / classifier-broke case), mirroring
// extension-conformance-gate.yml's own zero-packages guard. A vacuous pass
// here would recreate the hole silently.
//
// A SIXTH RULE, SEPARATE FROM THE FIVE: THE CONFORMANCE CALLER (cinatra#3828, property 5 of the
// border between the application and its extensions, cinatra#5056).
// EVERY discovered pack (each `extensions/<scope>/<directory>` with a `package.json`; in CI these
// are exactly the pinned packs the clone-back checked out), of whatever kind its manifest declares
// (the rule holds no list of kinds: a kind added later, or a pack without a kind, is judged the
// same way), has, in a workflow file under `.github/workflows/` AT ITS PINNED COMMIT, a CALLER: a
// job that uses the reusable conformance workflow of this repository,
// `cinatra-ai/cinatra/.github/workflows/extension-conformance-gate-reusable.yml@<ref>`,
// where `<ref>` is a full 40-character commit and the job's `with.ref` (the input that workflow
// declares, `on.workflow_call.inputs.ref`) is that same commit, in a workflow that runs on
// `pull_request` and on `push` to the default branch (`main`), for EVERY pull request and EVERY
// push: the workflow's `pull_request` trigger has no `paths` and no `paths-ignore` filter and no
// `types` list that leaves out one of the default types (`opened`, `synchronize`, `reopened`); its
// `push` trigger has no `paths` and no `paths-ignore` filter. A workflow with such a filter is not a
// caller (GitHub skips it for other pull requests and pushes): the pack is `no-caller`, and the run's
// report says which filter. The caller must also:
//   - set `with.enforce` to the boolean `true` (the YAML value `true`; a string, an expression, an
//     absent key and `false` are "not-enforcing" — the reusable workflow's own default is not
//     relied on);
//   - have no job-level `if:` that can keep the job from running for a pull request or for a push to
//     the default branch: such a job is "not-enforcing", and the run's report says so. Read
//     (`callerJobIfRuns`), in the YAML value or inside `${{ }}`: no `if` and `true` (the job runs);
//     `false` (the job never runs). Compare `github.event_name` with a single-quoted string,
//     `github.ref` with 'refs/heads/main' or `github.ref_name` with 'main' (the default branch).
//     Only pushes match these refs. Use `==` or `!=` either way round, alone or joined by `&&` and `||`
//     (evaluated for `pull_request` and for `push`; no parentheses, no negation). The lexical rules
//     are GitHub's: the keywords `true` and `false`, the context name and the compared strings are
//     read in any case (`FALSE`, `${{ False }}`, `GITHUB.EVENT_NAME`); white space is free around the
//     operators and inside `${{ }}`; an operator inside a quoted string is no operator
//     (`github.event_name == 'a||b'` compares with the string `a||b`). The YAML reader is the `yaml`
//     package (YAML 1.2 core schema): `true`, `True`, `TRUE`, `false`, `False` and `FALSE` come out as
//     booleans, `no`, `off`, `n` and every quoted spelling as strings. Any other part makes the
//     whole condition unread. The gate reports it as "not read" and counts the job as running.
//     Examples include other refs, other contexts (`github.actor`, `vars.*`, `needs.*`), an
//     indexed context (`github['event_name']`), `!`, parentheses, a function (`always()`,
//     `contains()`, `success()`), a literal mixed with a comparison, a string with an escaped quote
//     (`'it''s'`), text around `${{ }}`, a number, an empty `if:`.
//   - the workflow's own `on:` is read already (below): a caller workflow that runs only on
//     `workflow_dispatch`, a schedule or any other event without `pull_request` and `push` to the
//     default branch has no caller job in the sense of this rule (`no-caller`);
//   - pin a commit of this repository whose shared rules lack no rule that this repository has had
//     for more than 30 days. The shared rules are the rule names in the two files of
//     SHARED_RULE_FILES; a rule's age counts from its day in RULE_DAYS (beside the rules), and 30
//     days after it is the last day a caller may lack it. The day is compared with the committer
//     date of this repository's HEAD commit (the checkout the gate runs in), never with the clock,
//     so a green result of one commit stays green on a re-run. The age of the pinned commit alone
//     does not count: a caller that lacks no rule is in time, however old its pin. The pinned
//     commit's date and its rule files are read from this repository's own git history; when the
//     checkout does not hold it (a checkout of one commit), it is fetched once, one commit deep, by
//     its id, anonymously, from the remote `origin` (the anonymous fetch of
//     scripts/audit/lib/floor-base-guard.mjs; FLOOR_BASE_FETCH=0 switches it off). A pinned commit
//     that is still not in the history is a FAILURE that names the commit and the reason: the pack
//     is unreadable, never passes, and the list never excuses it.
// THE MISSING PROPERTIES, one or more per pack: `no-caller` (no job of the form above), or for the
// best caller of a pack (the one with the fewest missing properties) `not-enforcing` and/or
// `pin-too-old`. A pack passes when one caller has none.
// What it reads, exactly:
//   - the pack's `package.json` `cinatra.kind`, only to count packs per kind in the report;
//   - the regular files `.github/workflows/*.yml` and `*.yaml` (top level of that folder only) of
//     the pack's own repository AT THE PINNED COMMIT, read from the git objects, not the working
//     tree, and parsed with the `yaml` package (never matched as text);
//   - in each file: `on:` as a string, a list or a map (event names, and for `pull_request` and
//     `push` the `branches`, `branches-ignore`, `paths` and `paths-ignore` filters, for
//     `pull_request` the `types` list, and for `push` a `tags`-only filter), and each job's
//     `uses:`, `with.ref`, `with.enforce` and, as stated above, `if`;
//   - a branch filter is read by `matchesBranchFilter` of scripts/ci/merge-readiness.mjs (`*`,
//     `**`, a leading `**/` that may match no directory, `?`, `+`, `[...]` with letters, digits
//     and ranges `0-9`, `a-z`, `A-Z`, `\`, and `!` in `branches`); a class holding any other
//     character, a pattern GitHub refuses, an empty entry, or a `!` entry in `branches-ignore`
//     counts as not covering the branch;
//   - this repository's git history: the committer dates of HEAD and of each pinned commit, and the
//     two rule files of each pinned commit; at HEAD the two files of the checkout.
// FAIL CLOSED: a pack whose pinned commit is unknown, whose workflow files cannot be listed or
// read, whose files do not parse as a workflow mapping, or whose caller pins a commit that is not
// in this repository's history or whose rule files cannot be read there, is a SCANNER ERROR naming
// the pack: it never passes, and the recorded numbers never excuse it. A HEAD whose date cannot be
// read fails the rule, and so does a shared rule without a readable day.
// RECORDED NUMBERS: core holds no list that names a pack. What is not fulfilled today is recorded
// as ONE NUMBER per missing property (`no-caller`, `not-enforcing`, `pin-too-old`): how many pinned
// packs lack it. They are in scripts/ci/extension-conformance-caller-baseline.json. The count over
// the pinned packs must EQUAL its recorded number: a higher count fails (a new pack without a
// caller, or a pack that lost one), a lower count fails with the message to lower the number (so the
// numbers only go down and stay exact). The base guard (scripts/audit/lib/floor-base-guard.mjs)
// compares the three numbers with the base: none may grow. The base is, in this order: the
// pull request's base branch (or the revision named in EXTENSION_SUITE_GATE_BASE); on a `push`
// event, the commit `before` of the event file the platform gives every job (GITHUB_EVENT_PATH),
// i.e. the previous tip of the pushed branch, which this check fetches itself, one commit deep,
// when the checkout does not hold it. A push fails CLOSED when the event file cannot be read or
// parsed, when `before` is missing or is not a 40-hex commit id, or when that commit cannot be
// resolved. The one pass with a stated line: `before` is all zeros (a new branch has no previous
// tip). A run that is neither (a local run, a manual dispatch) names no base: it says in one line
// that nothing was compared. The report that a run prints names the packs per property; the
// committed data names none.
// So 30 days after a new rule came, a caller that still lacks it fails the next change of core until
// the pack advances its caller and core advances the pack's pin; the numbers cannot take it.
// NOT CAUGHT HERE, on purpose: a correction inside a rule the pinned commit already has, and a
// changed list in the SDK that a rule reads. Both reach every pinned pack in core's own run of the
// shared check (.github/workflows/extension-conformance-gate.yml), which applies core's current
// rules and enforces; the pack's own repository sees them when its caller advances. A day in
// RULE_DAYS is written by hand, and the review of that line is its check.
// LIMIT: with counts, a pull request that fixes one pack and breaks another in the same change passes.
// STATED LIMITS (the next stages, not findings of this rule): whether the caller's job is a
// required check in the pack's repository; a job-level `if:` of a form not listed above, and `needs`
// or a matrix that stops the job in some runs (the trigger-level `paths`, `paths-ignore` and `types`
// filters and the listed forms of `if` ARE read, see above); whether the pinned commit is on this repository's
// default branch (any commit the remote serves by its id is dated); a workflow file outside the
// top level of `.github/workflows/`.
//
// USAGE
//   node scripts/ci/extension-suite-gate.mjs            # discover + run + judge
//   node scripts/ci/extension-suite-gate.mjs --list     # manifest only, runs nothing
//   EXTENSION_SUITE_JOBS=4                              # parallel suites (default 4)
//
// `--list` is a HUMAN-ONLY inspection mode: it runs no suite and exits 0, which
// is correct for a manifest and would be a bypass in CI. It prints the verdict
// of the conformance caller rule as information, and still exits 0. The workflow invokes
// this script with NO arguments (build-image.yml, `Extension suites — discovery
// gate`), so the CI path can only be the judging one. Kept as a flag rather
// than a second entrypoint because that is the shape the rest of scripts/ci
// uses; the thing that makes it safe is the call site, which is in the diff.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import process from "node:process";
import { execFileSync, spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { parse as parseYaml } from "yaml";
import {
  anonymousFetchArgs,
  compareFloorWithBase,
  FETCH_SWITCH_VAR,
  raisedCounts,
  readFileAtBase,
  redactRemote,
  remoteAddressHoldsUserPart,
} from "../audit/lib/floor-base-guard.mjs";
import { moduleSpecifiers, ruleNamesInCode, RULE_DAYS } from "../../packages/extensions/check/src/conformance-rules.mjs";
import { matchesBranchFilter } from "./merge-readiness.mjs";

// ---------------------------------------------------------------------------
// CARVE-OUT LEDGER
//
// Every entry is BY NAME and BY SHA, records the EXACT failure it tolerates,
// carries a written reason, names the upstream repair, and states what retires
// it. A blanket `|| true`, a silent skip, or an unexplained name is not
// acceptable here — that is the defect cinatra#2288 documents, not a fix for
// it. Neither is an open-ended name: an entry that tolerated "whatever this
// package does" would absorb the next real regression, which is the same hole
// one level in.
//
//   id      — SCOPE-QUALIFIED package identity, `<scope>/<dir>`. Not the bare
//             directory name: two scopes can hold the same slug, and a
//             slug-keyed ledger would hand one written exemption to both.
//   sha     — the ONE materialized commit this applies at. The clone-back
//             checks each companion out DETACHED at its committed lock pin, so
//             this is exactly that pin. Any other sha and the entry is inert.
//   expect  — the exact observed shape:
//             { exitCode, totalTests, failedTests, pendingTests,
//               failedTestNames, uncollected }.
//             `uncollected` lists on-disk test files vitest did not execute
//             (this is also how a DELIBERATE package-local exclusion would be
//             represented, should one ever be legitimate — named, not implied).
//             Every field is compared EXACTLY, and an omitted numeric field
//             reads as 0 — so an entry cannot tolerate more than it wrote down.
//
// ALL SIX entries below are the same transient shape: the suite is repaired at
// the companion repo's main, and the committed dev-lock pin still predates the
// repair. Wiring knowingly-red pins instead would make this gate red on arrival
// and teach everyone to ignore it — and the brief for this slice says so
// explicitly. The dev-lock auto-bump (.github/workflows/dev-lock-auto-bump.yml,
// weekdays 06:37 UTC) moves the pins past these repairs; at that point each
// entry stops applying, its package becomes enforced, and the entry is deleted
// as bookkeeping (a NOTICE, never a blocked bump).
// ---------------------------------------------------------------------------
export const CARVE_OUTS = [
  {
    id: "cinatra-ai/a2a-server-connector",
    sha: "d1e342c7bf1167c1a3e2eab371d48b2c445008a9",
    expect: {
      exitCode: 1, totalTests: 63, failedTests: 6, pendingTests: 0,
      failedTestNames: [
        "src/__tests__/a2a-setup-toast.dom.test.tsx › A2A setup — SearchParamToast DOM render ?error=invalid-url fires an error toast with the static message",
        "src/__tests__/a2a-setup-toast.dom.test.tsx › A2A setup — SearchParamToast DOM render ?notice=added fires a success toast with the static 'added' message",
        "src/__tests__/a2a-setup-toast.dom.test.tsx › A2A setup — SearchParamToast DOM render ?notice=removed fires a warning toast with the static 'removed' message",
        "src/__tests__/a2a-setup-toast.dom.test.tsx › A2A setup — SearchParamToast DOM render a crafted/unknown error code is ignored — never toasted (codes-only protocol)",
        "src/__tests__/a2a-setup-toast.dom.test.tsx › A2A setup — SearchParamToast DOM render fires no toast when the URL carries no flash code",
        "src/__tests__/a2a-setup-toast.dom.test.tsx › A2A setup — SearchParamToast DOM render renders nothing visible (island is a null-rendering effect component)",
      ],
      uncollected: [],
    },
    reason:
      "6 of 63 tests red at the pinned sha: vitest.config.ts aliased its vendored next/navigation + sonner stubs ONLY when the real specifier failed to resolve, so inside the monorepo the real modules won and useRouter() threw outside a mounted App Router.",
    upstream: "cinatra-ai/a2a-server-connector#52 (merged 2026-07-31) — stubs aliased unconditionally; 63/63 green",
    retiresWhen: "the dev-lock pin moves to e64d99e0f47e or later",
  },
  {
    id: "cinatra-ai/email-artifacts",
    sha: "86c3ad126832613a45e8bc36bcabd90fdc6e5a93",
    expect: {
      exitCode: 1, totalTests: 57, failedTests: 29, pendingTests: 0,
      failedTestNames: [
        "src/__tests__/email-drafts-review.test.tsx › EmailDraftsReviewRenderer does not re-emit onChange when the parent re-renders with a content-equal but new value object (loop guard, cinatra#1959)",
        "src/__tests__/email-drafts-review.test.tsx › EmailDraftsReviewRenderer emits edited=true with the new subject when the operator types",
        "src/__tests__/email-drafts-review.test.tsx › EmailDraftsReviewRenderer renders one card per draft with the recipient and seeds the resume payload",
        "src/__tests__/email-drafts-review.test.tsx › EmailDraftsReviewRenderer renders the follow-up day badge for a followupBundle",
        "src/__tests__/email-drafts-review.test.tsx › EmailDraftsReviewRenderer shows the empty state and emits nothing when the snapshot has no drafts",
        "src/__tests__/follow-up-cadence.test.tsx › FollowUpCadenceFieldRenderer (relocated to @cinatra-ai/email-artifacts) clamps entered days into the 1..30 range",
        "src/__tests__/follow-up-cadence.test.tsx › FollowUpCadenceFieldRenderer (relocated to @cinatra-ai/email-artifacts) defaults to [4, 11, 25] when value is not an array",
        "src/__tests__/follow-up-cadence.test.tsx › FollowUpCadenceFieldRenderer (relocated to @cinatra-ai/email-artifacts) pushes keystroke changes immediately when hideSubmit is true and hides Continue",
        "src/__tests__/follow-up-cadence.test.tsx › FollowUpCadenceFieldRenderer (relocated to @cinatra-ai/email-artifacts) registers a flush callback that pushes the latest days",
        "src/__tests__/follow-up-cadence.test.tsx › FollowUpCadenceFieldRenderer (relocated to @cinatra-ai/email-artifacts) submits via Continue when hideSubmit is false",
        "src/__tests__/gmail-sender.test.tsx › GmailSenderFieldRenderer (component-only relocation to @cinatra-ai/email-artifacts) renders a placeholder when no value is selected",
        "src/__tests__/gmail-sender.test.tsx › GmailSenderFieldRenderer (component-only relocation to @cinatra-ai/email-artifacts) renders the label with a required marker",
        "src/__tests__/gmail-sender.test.tsx › GmailSenderFieldRenderer (component-only relocation to @cinatra-ai/email-artifacts) surfaces a caller-supplied error",
        "src/__tests__/gmail-sender.test.tsx › GmailSenderFieldRenderer (component-only relocation to @cinatra-ai/email-artifacts) tolerates an absent gmailAliases context without throwing",
        "src/__tests__/send-confirmation.test.tsx › SendConfirmationRenderer — approval payload does not emit while no campaign is selected",
        "src/__tests__/send-confirmation.test.tsx › SendConfirmationRenderer — approval payload emits { campaignId } only — never senderEmail, even when the gate surfaced one (send uses the campaign-configured sender)",
        "src/__tests__/send-confirmation.test.tsx › SendConfirmationRenderer — controlled re-render summary preservation (cinatra#1961) echoes the gate summary into the emitted approval payload (round-trip fidelity)",
        "src/__tests__/send-confirmation.test.tsx › SendConfirmationRenderer — controlled re-render summary preservation (cinatra#1961) keeps the recipient/draft counts when the parent echoes the emitted payload back as value",
        "src/__tests__/send-confirmation.test.tsx › SendConfirmationRenderer — scheduledAt row (surfaced snapshot field) omits the Scheduled row for an immediate send (no scheduledAt)",
        "src/__tests__/send-confirmation.test.tsx › SendConfirmationRenderer — scheduledAt row (surfaced snapshot field) renders a Scheduled row when the summary carries a scheduledAt",
        "src/__tests__/send-confirmation.test.tsx › SendConfirmationRenderer — sender is display-only (owner ruling 2026-07-23) renders NO editable sender even when gmail is CONNECTED with aliases",
        "src/__tests__/send-confirmation.test.tsx › SendConfirmationRenderer — sender is display-only (owner ruling 2026-07-23) renders the sender address as plain read-only data — no input, no picker",
        "src/__tests__/send-confirmation.test.tsx › SendConfirmationRenderer — senderEmail read-only display (latched) keeps the sender displayed after the self-erasing emit round-trip (display-only latch)",
        "src/__tests__/send-confirmation.test.tsx › SendConfirmationRenderer — senderEmail read-only display (latched) reflects value.senderEmail as read-only text and updates on external change (a@x.com -> b@x.com)",
        "src/__tests__/send-confirmation.test.tsx › SendConfirmationRenderer — senderEmail read-only display (latched) reseeds on a campaign switch — the prior campaign's sender never leaks",
        "src/__tests__/send-confirmation.test.tsx › SendConfirmationRenderer — snapshot summary (action-decoupled, cinatra#1961) always shows the irreversible-send warning",
        "src/__tests__/send-confirmation.test.tsx › SendConfirmationRenderer — snapshot summary (action-decoupled, cinatra#1961) renders the pre-setup message when no campaign is selected yet",
        "src/__tests__/send-confirmation.test.tsx › SendConfirmationRenderer — snapshot summary (action-decoupled, cinatra#1961) renders the recipient/draft counts PURELY from the gate-supplied value.summary",
        "src/__tests__/send-confirmation.test.tsx › SendConfirmationRenderer — snapshot summary (action-decoupled, cinatra#1961) shows the em-dash never-blank floor when the snapshot omits the summary",
      ],
      uncollected: [],
    },
    reason:
      "29 of 57 tests red at the pinned sha (ReferenceError: document is not defined): the package ships no vitest config, so a pack of React client renderers asserted through @testing-library/react ran under the inherited host-root NODE environment.",
    upstream:
      "cinatra-ai/email-artifacts#12 (merged 2026-07-31) — package-local vitest.config.ts with environment: jsdom; 57/57 green",
    retiresWhen: "the dev-lock pin moves to 660d02017edc or later",
  },
  {
    id: "cinatra-ai/linkedin-connector",
    sha: "a342d0fcbb3caef1f81d105fcbdc346a73e28a14",
    expect: {
      exitCode: 1, totalTests: 49, failedTests: 7, pendingTests: 0,
      failedTestNames: [
        "src/__tests__/linkedin-connect-section.dom.test.tsx › LinkedInConnectSection — canonical error-code emission disables the button and passes the prerequisite message when credentials aren't configured",
        "src/__tests__/linkedin-connect-section.dom.test.tsx › LinkedInConnectSection — canonical error-code emission emits ?error=authorization-failed (never the raw provider message) when the connect attempt errors",
        "src/__tests__/linkedin-connect-section.dom.test.tsx › LinkedInConnectSection — canonical error-code emission preserves any other existing query params when writing the error code",
        "src/__tests__/linkedin-setup-toast.dom.test.tsx › LinkedIn setup — SearchParamToast DOM render ?error=authorization-failed fires an error toast with the static message",
        "src/__tests__/linkedin-setup-toast.dom.test.tsx › LinkedIn setup — SearchParamToast DOM render a crafted/unknown error code is ignored — never toasted (codes-only protocol)",
        "src/__tests__/linkedin-setup-toast.dom.test.tsx › LinkedIn setup — SearchParamToast DOM render fires no toast when the URL carries no flash code",
        "src/__tests__/linkedin-setup-toast.dom.test.tsx › LinkedIn setup — SearchParamToast DOM render renders nothing visible (island is a null-rendering effect component)",
      ],
      uncollected: [],
    },
    reason:
      "7 of 49 tests red at the pinned sha — the same conditional-stub seam defect as a2a-server-connector, plus @cinatra-ai/sdk-ui/marketplace and a missing server-only stub.",
    upstream: "cinatra-ai/linkedin-connector#69 (merged 2026-07-31) — unconditional seams + server-only stub; 59/59 green",
    retiresWhen: "the dev-lock pin moves to e8c48ff840dc or later",
  },
  {
    id: "cinatra-ai/blog-idea-artifact",
    sha: "79a3f6c137e0035fc2d20b511cfe25aea1caee27",
    expect: { exitCode: 1, totalTests: 0, failedTests: 0, pendingTests: 0, failedTestNames: [], uncollected: ["tests/object-renderers.test.tsx"] },
    reason:
      'ships tests/object-renderers.test.tsx and declares "test": "vitest run", but has no vitest config at the pinned sha — so vitest inherits the HOST ROOT config, whose include matches nothing in the package, and exits 1 with "No test files found". Its declared test script is a no-op in the monorepo layout.',
    upstream: "cinatra-ai/blog-idea-artifact#40 (merged 2026-07-31) — package-local vitest.config.ts; 4 tests collect and pass",
    retiresWhen: "the dev-lock pin moves to 68a9dd8cb82f or later",
  },
  {
    id: "cinatra-ai/blog-post-artifact",
    sha: "3d2094e69a7d2b65815ba67835a1ab5cf0f7580b",
    expect: { exitCode: 1, totalTests: 0, failedTests: 0, pendingTests: 0, failedTestNames: [], uncollected: ["tests/object-renderers.test.tsx"] },
    reason:
      'identical to blog-idea-artifact: a real test file, a declared "vitest run" script, no package-local config at the pinned sha, and therefore "No test files found" under the inherited host-root include.',
    upstream: "cinatra-ai/blog-post-artifact#41 (merged 2026-07-31) — package-local vitest.config.ts; 5 tests collect and pass",
    retiresWhen: "the dev-lock pin moves to e779e2baaf0f or later",
  },
  {
    // Found BY THIS GATE, on its first run — not by the cinatra#2288 survey,
    // which counted packages and never compared per-package file sets. Note the
    // recorded shape: exitCode 0. The suite is GREEN. Every count-based look at
    // this package says healthy, which is exactly why it survived.
    id: "cinatra-ai/wordpress-assistant-connector",
    sha: "e00830bb26300a0ff71d8b4c9da4720bfedca184",
    expect: { exitCode: 0, totalTests: 10, failedTests: 0, pendingTests: 0, failedTestNames: [], uncollected: ["tests/contracts/wp-drupal/contract-v1.test.ts"] },
    reason:
      "GREEN but INCOMPLETE at the pinned sha: 1 of its 3 test files — the canonical wp-drupal-assistant v1 wire-contract conformance suite (schemas + golden fixtures) — is outside the inherited host-root include and has been collected by NOTHING since it landed in that repo's #4. Its own CI skips tests (host-internal peers), so those 13 assertions have never executed anywhere. Verified: under a package-local config the package runs 3 files / 23 tests, all green, vs 2 files / 10 tests today.",
    upstream: "cinatra-ai/wordpress-assistant-connector#47 — package-local vitest.config.ts so all three files collect",
    retiresWhen: "the dev-lock pin moves past that repair",
  },
];

// ---------------------------------------------------------------------------
// Pure core (unit-tested in scripts/ci/__tests__/extension-suite-gate.test.mjs)
// ---------------------------------------------------------------------------

// Vitest's DEFAULT include is `**/*.{test,spec}.?(c|m)[jt]s?(x)`. On-disk
// discovery deliberately uses that default rather than each package's own
// `include`: the point of check 2 is to catch a file the package's config does
// NOT collect. Reading the config's own include would make the check circular.
export const TEST_FILE_RE = /\.(test|spec)\.(?:c|m)?[jt]sx?$/;

export const WALK_SKIP_DIRS = new Set([
  "node_modules",
  ".git",
  ".next",
  ".turbo",
  ".vercel",
  "coverage",
  "dist",
  "build",
  "out",
]);

const VITEST_CONFIG_RE = /^vite(?:st)?\.(?:config|workspace)\.(?:c|m)?[jt]s$/;
const VITEST_IMPORT_RE = /(?:from\s*|require\(\s*)["']vitest["']/;
// The one OTHER runner this fleet actually uses. Unlike vitest, `node:test`
// has no globals — a file using it must name the module — so an import is a
// RELIABLE positive, which is what lets "no vitest AND no node:test" be treated
// as an unidentified runner rather than assumed to be somebody's business.
export const NODE_TEST_IMPORT_RE = /(?:from\s*|require\(\s*)["']node:test["']/;

// Mirrors the companion ci.yml's own `first_party` classifier verbatim: a
// SOURCE MIRROR is a repo declaring >=1 host-internal peer under either scope.
// Those repos skip their standalone install/typecheck/test.
export function isFirstPartyMirror(pkgJson) {
  return Object.keys(pkgJson?.peerDependencies ?? {}).some(
    (k) => k.startsWith("@cinatra-ai/") || k.startsWith("@cinatra/"),
  );
}

// Does this package's own CI skip its tests on the "the host runs these"
// grounds? Both halves must hold: the workflow carries the skip branch AND the
// package qualifies as a first-party mirror, which is what arms it.
export function skipsStandaloneTests({ pkgJson, ciWorkflow }) {
  return isFirstPartyMirror(pkgJson) && /Skipping standalone tests/.test(ciWorkflow ?? "");
}

/**
 * Decide how a materialized package is (or is not) gated here.
 *
 * runner:
 *   "none"   — no test file AND no declared vitest suite; nothing to gate.
 *   "vitest" — a vitest suite: this gate runs it.
 *   "other"  — ships test files that are NOT vitest (today: four agent repos
 *              on `node --test`). Recorded in the manifest, never silently
 *              dropped. If such a package ALSO skips its tests standalone,
 *              nothing else runs them: with "node-test" evidence this gate
 *              runs them itself (planRun's `nodeRun`); with "unknown"
 *              evidence check 3 fails, because it cannot.
 *
 * runnerEvidence — WHAT the "other" verdict actually rests on, kept separate
 * from the verdict itself so an ASSUMPTION cannot pass for a finding:
 *   "vitest"    — this gate runs it.
 *   "node-test" — a test file names `node:test`, so another runner demonstrably
 *                 exists and the package's own CI is the thing that runs it.
 *   "unknown"   — test files on disk, no vitest signal, and no recognized
 *                 runner named anywhere in them. "other" is then a GUESS, and
 *                 the manifest's `its own CI runs <script>` line would be a
 *                 claim this gate never checked — the exact shape of the defect
 *                 cinatra#2288 documents. `judge` refuses it (check 5).
 *   "none"      — no test files.
 */
export function classifyPackage({ slug, id, sha, dirty, dir, pkgJson, entries = [], testFiles = [], readTestSource, ciWorkflow }) {
  const scripts = pkgJson?.scripts ?? {};
  const deps = { ...(pkgJson?.dependencies ?? {}), ...(pkgJson?.devDependencies ?? {}) };
  const testScript = typeof scripts.test === "string" ? scripts.test : "";
  const hasOwnConfig = entries.some((e) => VITEST_CONFIG_RE.test(e));

  // DECLARED INTENT — a package's own claim that it HAS a vitest suite, made
  // independently of what the default-name walk finds. This is what closes the
  // discovery escape a name-only classifier leaves open: a package whose config
  // `include` is written for custom names (`*.unit.ts`, a `tests/` glob with
  // another suffix) ships zero files matching vitest's DEFAULT include, so a
  // name-only scan would classify it "none" and never run it — the same silent
  // non-coverage cinatra#2288 is about, reintroduced one level in. When intent
  // is declared the suite is RUN regardless, and vitest itself decides what its
  // config collects; if that is nothing, vitest exits 1 and this gate fails
  // loudly with the package named. Zero packages on the tree are in that state
  // today (verified across all 111), so this is a guard against the next one,
  // not a live behaviour change.
  //
  // A bare `vitest` DEPENDENCY is deliberately NOT intent: the fleet carries it
  // transitively in packages that ship no suite at all, and running those would
  // fail the gate for having no tests to run.
  const declaresVitestIntent = hasOwnConfig || /\bvitest\b/.test(testScript);

  // With files present, three further signals classify vitest vs node:test,
  // because no single one covers the fleet: a package can ship a config and no
  // test script (pdf-artifact), a "vitest" test script and no config
  // (anthropic-connector), or NEITHER while still shipping six vitest suites
  // (email-artifacts). The last signal — the test sources themselves importing
  // vitest — is the ground truth the other two approximate.
  const declaresVitest =
    declaresVitestIntent ||
    Object.prototype.hasOwnProperty.call(deps, "vitest") ||
    testFiles.some((f) => VITEST_IMPORT_RE.test(readTestSource?.(f) ?? ""));

  const runner =
    testFiles.length === 0 ? (declaresVitestIntent ? "vitest" : "none") : declaresVitest ? "vitest" : "other";

  // Only asked once the vitest signals have all missed, and answered from the
  // test SOURCES rather than from package.json: a `test` script is a claim, and
  // a claim is what must not be trusted here. Four packages on the tree are in
  // the "node-test" state today and none is "unknown", so this is the same
  // guard-against-the-next-one posture as declaresVitestIntent above.
  const runnerEvidence =
    runner === "vitest"
      ? "vitest"
      : runner === "none"
        ? "none"
        : testFiles.some((f) => NODE_TEST_IMPORT_RE.test(readTestSource?.(f) ?? ""))
          ? "node-test"
          : "unknown";

  return {
    slug,
    // Scope-qualified identity. Results, report filenames and ledger matching
    // all key on this, so two same-named dirs under different scopes cannot
    // overwrite each other's result (they would silently halve the run).
    id: id ?? `cinatra-ai/${slug}`,
    // The materialized commit, or null when this package's own repository
    // identity could not be established (see resolveMaterializedSha). A null
    // sha matches no ledger entry, so the package is ENFORCED — the safe
    // direction.
    sha: sha ?? null,
    // Whether the materialized checkout has local modifications. CI's
    // clone-back never produces one; a workstation run (or a planted red-proof
    // edit) does. A dirty tree means the CONTENT is no longer the content the
    // pin names, so a carve-out written against that pin must not apply to it.
    dirty: dirty === true,
    dir,
    runner,
    runnerEvidence,
    testScript,
    hasOwnConfig,
    testFiles: [...testFiles].sort(),
    firstPartyMirror: isFirstPartyMirror(pkgJson),
    standaloneTestsSkipped: skipsStandaloneTests({ pkgJson, ciWorkflow }),
  };
}

/**
 * Establish a materialized package's OWN repository identity, or refuse to.
 *
 * `git -C <dir> rev-parse HEAD` is not enough on its own: git walks UPWARD, so
 * a package directory whose nested `.git` is missing or broken answers with the
 * HOST repository's HEAD — a real sha, for the wrong repository. That value
 * would be silently wrong in the manifest and, worse, is the value a carve-out
 * is bound to. Requiring `--show-toplevel` to BE the package directory is what
 * makes the sha provably this package's.
 *
 * Pure so both refusal paths are unit-tested rather than assumed. Returns
 * { sha, dirty }; `sha: null` means "identity unavailable", which matches no
 * ledger entry and therefore enforces the package.
 */
export function resolveMaterializedSha({ pkgDir, toplevel, head, status }) {
  if (!toplevel || !head) return { sha: null, dirty: false };
  if (path.resolve(toplevel) !== path.resolve(pkgDir)) return { sha: null, dirty: false };
  return { sha: head, dirty: String(status ?? "").trim().length > 0 };
}

/**
 * Split the classified fleet into the enforced set, the carved set and the
 * inert ledger entries.
 *
 * A carve-out applies ONLY at the sha it was written against, and ONLY to a
 * CLEAN checkout of it. The moment the pin moves, the entry stops granting
 * anything and its package is enforced like every other suite — so a bumped pin
 * that is green simply passes, and one that is red blocks. That is what makes
 * the ledger self-retiring without a bookkeeping edit being able to block the
 * automated pin bump.
 *
 * The CLEAN requirement matters because a sha names a commit, not a working
 * tree: local edits leave `rev-parse HEAD` untouched, so without it an entry
 * written for one revision's known defect would also excuse whatever a modified
 * tree does. Both refusals fail in the SAFE direction — the package is enforced.
 */
export function planRun({ packages, carveOuts = CARVE_OUTS }) {
  const byId = new Map(carveOuts.map((c) => [c.id, c]));
  const run = [];
  const carved = [];
  const stale = [];
  // node:test suites whose own CI skips them (check 3). They are always
  // ENFORCED: the ledger is written in vitest's report vocabulary and has no
  // entry for them, so an entry that names one is read as stale and exempts nothing.
  const nodeRun = packages.filter(isHostRunNodeTest);
  for (const p of packages) {
    if (p.runner !== "vitest") continue;
    const entry = byId.get(p.id);
    if (entry && p.sha != null && entry.sha === p.sha && !p.dirty) carved.push({ ...p, carveOut: entry });
    else run.push(p);
  }
  for (const c of carveOuts) {
    const p = packages.find((x) => x.id === c.id);
    if (!p) stale.push({ carveOut: c, why: `not materialized under extensions/` });
    else if (p.runner !== "vitest") stale.push({ carveOut: c, why: `no longer a vitest suite (runner=${p.runner})` });
    else if (p.sha == null)
      stale.push({
        carveOut: c,
        why: `the materialized checkout's own repository identity could not be established (no nested git repo at its directory) — the entry cannot be bound to a revision, so the suite is ENFORCED`,
      });
    else if (p.sha !== c.sha) stale.push({ carveOut: c, why: `pin moved to ${String(p.sha).slice(0, 12)} — entry was written for ${String(c.sha).slice(0, 12)}; the suite is now ENFORCED` });
    else if (p.dirty)
      stale.push({
        carveOut: c,
        why: `the checkout at ${String(p.sha).slice(0, 12)} has LOCAL MODIFICATIONS — the entry documents a defect in that commit's content, not in an edited tree, so the suite is ENFORCED`,
      });
  }
  return { run, carved, stale, nodeRun };
}

/**
 * Is this a node:test package that, in CI, only this gate runs? Its tests are not
 * vitest, its test sources name `node:test`, and its own ci.yml skips them on
 * the "the cinatra monorepo runs these" grounds. Without this road the gate
 * could only name such a package (check 3) and never satisfy the claim.
 */
export function isHostRunNodeTest(p) {
  return p.runner === "other" && p.runnerEvidence === "node-test" && p.standaloneTestsSkipped === true && p.testFiles.length > 0;
}

/**
 * Read the TAP that `node --test --test-reporter=tap <file>` prints into the
 * fields the rules use. Pure, so a missing summary is tested, not assumed.
 *
 * The summary is the TOP-LEVEL `# tests N` / `# pass N` / `# fail N` /
 * `# cancelled N` / `# skipped N` / `# todo N` block node prints last; an
 * indented line belongs to a subtest and is never read as the summary. No
 * `# tests` line at top level returns `summary: false`, which the caller treats
 * as a lost report (fail-closed), never as zero failures.
 *
 * A file that registers no test is not reported as zero tests: node reports
 * the FILE ITSELF as one test, named by the path it was given (`ok 1 -
 * test/x.test.mjs`, `# tests 1`, `# suites 0`), at line 1, column 1 of the
 * file (read on node v24.20.0 and v24.22.1, for .mjs, .js and .cjs files with
 * and without content). The TAP name is not read for this: node escapes and a ` # SKIP` or
 * ` # TODO` directive can change how a path reads in TAP. A run whose TAP has
 * exactly one top-level result and no suite is therefore `fileOnly` unless two
 * things hold. First, a top-level record (`topLevel`, from nodeTopLevelReporter)
 * gives a location other than 1:1 (`provesRealTest`). A location alone proves
 * nothing, because the job's `node-version: '24'` floats and a later version can
 * move its report of the file; the location only saves a second run of a file
 * that reads 1:1. Second, `standaloneTap`, the TAP of a second run of the file
 * with plain `node` and no `--test` (runNodeTest), shows a test (`standaloneRanTest`).
 * Node's report of the file comes from the `--test` runner, and a plain run has no
 * such runner. Any other shape of either reading is file-only, and the caller then
 * does not count the file as executed. The cost is a false red: a real lone test
 * whose call starts at line 1, column 1, that has no usable record, or whose
 * plain run exits 0 without showing a test, reads as file-only. A plain run that
 * exits red, is killed, is not started or cannot start fails the package
 * instead (foldNodeRuns). A red lone result stays red, with or without the
 * second run.
 *
 * Both readings come from files in the run's record folder, which the test file,
 * run as the same user, can find and write (the plain run's path is in its
 * arguments). A file that writes or replaces them can read as a run test. This
 * reading tells a file that registers no test from one that does; it is not a
 * guard against what a test file's own code does, which could as well register
 * a test that checks nothing.
 */
// A top-level record gives a location other than node's 1:1 for the file: a
// positive-integer line and column. This is a filter, not a proof (see above).
export function provesRealTest(r) {
  return Boolean(r) && Number.isInteger(r.line) && Number.isInteger(r.column) && r.line > 0 && r.column > 0 && !(r.line === 1 && r.column === 1);
}

// The TAP of a plain run shows a test: a top-level result and a top-level
// `# tests N` with N at least 1. Anything else, such as no output, shows none.
export function standaloneRanTest(tap) {
  if (typeof tap !== "string") return false;
  const n = /^# tests (\d+)$/m.exec(tap);
  return Boolean(n) && Number(n[1]) >= 1 && /^(?:not )?ok \d+ /m.test(tap);
}

export function parseNodeTap(text, file, topLevel = [], standaloneTap) {
  const counts = {};
  const failedNames = [];
  let topResults = 0;
  for (const line of String(text ?? "").split(/\r?\n/)) {
    const c = /^# (tests|suites|pass|fail|cancelled|skipped|todo) (\d+)$/.exec(line);
    if (c) counts[c[1]] = Number(c[2]);
    const f = /^\s*not ok \d+ - (.*?)(?:\s+#\s+(?:SKIP|TODO)\b.*)?$/.exec(line);
    if (f && !/#\s+(?:SKIP|TODO)\b/.test(line)) failedNames.push(f[1]);
    if (/^(?:not )?ok \d+ /.test(line)) topResults += 1;
  }
  const red = (counts.fail ?? 0) + (counts.cancelled ?? 0) > 0;
  const fileOnly =
    topResults === 1 && (counts.suites ?? 0) === 0 && !(topLevel.some(provesRealTest) && (red || standaloneRanTest(standaloneTap)));
  return {
    summary: Object.prototype.hasOwnProperty.call(counts, "tests"),
    tests: counts.tests ?? 0,
    pass: counts.pass ?? 0,
    fail: counts.fail ?? 0,
    cancelled: counts.cancelled ?? 0,
    skipped: counts.skipped ?? 0,
    todo: counts.todo ?? 0,
    failedNames,
    fileOnly,
  };
}

/**
 * Fold the per-file node:test runs of one package into the result shape the
 * vitest road produces, so the same rules judge both. A file counts as
 * EXECUTED only when its run printed a summary with at least one test of its
 * own: a file node ran that registered nothing (reported as zero tests, or as
 * the file itself, see parseNodeTap) is uncollected, as a vitest file collected
 * by nothing is, and node's report of the file is not counted as a test. A
 * file whose run printed no summary makes the report lost, and so does a file
 * killed at the file bound or at the gate's node:test deadline
 * (runNodeTestFile), whatever TAP it printed first, and a file not started
 * because that deadline had passed (runNodeTest).
 *
 * The plain run of a lone test (`standalone`, see runNodeTest) is judged the
 * same way, named as `<file> (plain run)`: not started before the deadline, or
 * killed, makes the report lost and is named as such; not able to start makes
 * the report lost (`plainNotRunFiles`); a non-zero exit makes the suite red with
 * that exit code. Its TAP counts no test: it only decides `fileOnly` (parseNodeTap).
 *
 * files: Array<{ file, exitCode, tap, timedOut?, notStarted?, topLevel?, standaloneTap?, standalone? }>
 */
export function foldNodeRuns(files) {
  const executedFiles = [];
  const failedTestNames = [];
  const timedOutFiles = [];
  const notStartedFiles = [];
  const plainNotRunFiles = [];
  let total = 0;
  let failed = 0;
  let pending = 0;
  let reportOk = files.length > 0;
  let exitCode = 0;
  let ok = files.length > 0;
  for (const { file, exitCode: code, tap, timedOut, notStarted, topLevel, standaloneTap, standalone: s } of files) {
    const t = parseNodeTap(tap, file, topLevel, standaloneTap);
    if (timedOut) timedOutFiles.push(file);
    if (notStarted) notStartedFiles.push(file);
    if (!t.summary || timedOut || notStarted) reportOk = false;
    if (s?.notStarted) notStartedFiles.push(`${file} (plain run)`);
    else if (s?.timedOut) timedOutFiles.push(`${file} (plain run)`);
    else if (s?.startFailed) plainNotRunFiles.push(file);
    if (s?.notStarted || s?.timedOut || s?.startFailed) {
      reportOk = ok = false;
      if (exitCode === 0) exitCode = -1;
    } else if (s && s.exitCode !== 0) {
      ok = false;
      if (exitCode === 0) exitCode = s.exitCode ?? -1;
    }
    if (t.summary && t.tests > 0 && !t.fileOnly && !timedOut && !notStarted) executedFiles.push(file);
    if (!t.fileOnly) total += t.tests;
    failed += t.fail + t.cancelled;
    pending += t.skipped + t.todo;
    for (const n of t.failedNames) failedTestNames.push(`${file} › ${n}`);
    if (code !== 0 && exitCode === 0) exitCode = code ?? -1;
    if (code !== 0 || !t.summary || t.fail > 0 || t.cancelled > 0) ok = false;
  }
  return {
    ok,
    exitCode,
    reportOk,
    executedFiles: executedFiles.sort(),
    numTotalTests: total,
    numFailedTests: failed,
    numPendingTests: pending,
    failedTestNames: failedTestNames.sort(),
    timedOutFiles: timedOutFiles.sort(),
    notStartedFiles: notStartedFiles.sort(),
    plainNotRunFiles: plainNotRunFiles.sort(),
  };
}

/**
 * The observed shape of one suite run, in the same vocabulary the ledger uses.
 * Pure so the comparison is testable without spawning anything.
 *
 * WHY `totalTests` AND `pendingTests` AND NOT JUST THE FAILURE COUNT. The
 * package's CONTENT cannot drift under an entry — a sha names an immutable
 * commit, and `planRun` additionally refuses to apply an entry to a checkout
 * with local modifications — so "someone swapped one failure for another at the
 * same pin" is not what these guard. What CAN move underneath a pinned entry is
 * the HOST side: this repo's own dependency tree, the node major, this gate's
 * own vitest flags. Under that kind of drift a file can still be EXECUTED (so
 * `uncollected` stays empty) while collecting fewer tests than it did — a
 * `describe` that stops registering, a suite quietly `.skip`ped. `totalTests`
 * and `pendingTests` make that visible instead of letting the failure count
 * alone certify a shrunken run as the documented defect.
 *
 * `failedTestNames` closes the same channel from the other side, and it is not
 * redundant with the count: under host drift the documented failures can
 * RECOVER while the same number of DIFFERENT tests break, at which point every
 * count still matches and an entry written for one defect silently certifies
 * another (Codex round-1 finding on this change; adopted). The recorded name is
 * `<file> › <full test name>` — derived from the test's own identity, not from
 * its error message — so it is stable across runner OS and vitest patch
 * versions, and moves only when the set of failing tests actually moves, which
 * is precisely the event this must not tolerate.
 */
export function observedShape(pkg, res) {
  const executed = new Set(res?.executedFiles ?? []);
  return {
    exitCode: res?.exitCode ?? null,
    totalTests: res?.numTotalTests ?? 0,
    failedTests: res?.numFailedTests ?? 0,
    pendingTests: res?.numPendingTests ?? 0,
    failedTestNames: [...(res?.failedTestNames ?? [])].sort(),
    uncollected: pkg.testFiles.filter((f) => !executed.has(f)),
  };
}

const sameList = (x = [], y = []) => {
  const a = [...x].sort();
  const b = [...y].sort();
  return a.length === b.length && a.every((v, i) => v === b[i]);
};

/** Exact, order-insensitive shape equality against a ledger entry's `expect`. */
export function shapeMatches(expected, actual) {
  if (!expected) return false;
  return (
    (expected.exitCode ?? 0) === actual.exitCode &&
    (expected.totalTests ?? 0) === actual.totalTests &&
    (expected.failedTests ?? 0) === actual.failedTests &&
    (expected.pendingTests ?? 0) === actual.pendingTests &&
    sameList(expected.failedTestNames, actual.failedTestNames) &&
    sameList(expected.uncollected, actual.uncollected)
  );
}

// Prints the FULL failing-test and uncollected-file lists rather than counts
// alone, so a drift error hands a human the exact text a re-derived ledger
// entry needs instead of sending them off to reproduce the run.
const fmtShape = (s) =>
  `exit ${s.exitCode}, ${s.totalTests ?? 0} test(s), ${s.failedTests ?? 0} failing, ` +
  `${s.pendingTests ?? 0} pending, ${(s.uncollected ?? []).length} uncollected file(s)` +
  ((s.uncollected ?? []).length ? ` [${s.uncollected.join(", ")}]` : "") +
  ((s.failedTestNames ?? []).length ? `; failing: [${s.failedTestNames.join(" | ")}]` : "");

/**
 * Turn a vitest JSON report into the fields the rules need. Extracted and pure
 * so the missing/corrupt-report path is unit-tested rather than assumed: a null
 * report yields ZERO executed files, which makes every on-disk file read as
 * uncollected and fails the package — deliberately fail-closed.
 *
 * `failedTestNames` is `<file> › <full test name>` for every failing assertion,
 * which is what lets a ledger entry name the failures it tolerates instead of
 * only counting them.
 */
export function parseReport({ report, pkgDir, relativize = (from, to) => to.slice(from.length + 1) }) {
  const rows = report?.testResults ?? [];
  const rel = (n) => relativize(pkgDir, n).split("\\").join("/");
  const failedTestNames = [];
  for (const r of rows) {
    for (const a of r?.assertionResults ?? []) {
      if (a?.status === "failed") failedTestNames.push(`${rel(r.name)} › ${a.fullName ?? a.title ?? "?"}`);
    }
  }
  return {
    executedFiles: rows.map((r) => rel(r.name)),
    numTotalTests: report?.numTotalTests,
    numFailedTests: report?.numFailedTests,
    numPendingTests: report?.numPendingTests,
    failedTestNames: failedTestNames.sort(),
  };
}

/**
 * Turn the classified fleet + the raw run results into blocking findings and
 * non-blocking notices. Pure: every input is data, so the rule set is
 * unit-testable without spawning a single vitest process.
 *
 * results: Map<id, { ok, exitCode, executedFiles: string[], numTotalTests,
 *                    numFailedTests, durationMs, detail }>
 */
export function judge({ packages, results, carveOuts = CARVE_OUTS }) {
  const findings = [];
  const notices = [];
  const { run, carved, stale, nodeRun } = planRun({ packages, carveOuts });

  // FAIL-CLOSED: a vacuous pass would silently recreate cinatra#2288.
  if (packages.length === 0) {
    findings.push({
      kind: "no-packages",
      message: "no extension packages materialized under extensions/ — clone-back failed; refusing to pass vacuously.",
    });
    return { findings, notices, run, carved, stale, nodeRun };
  }
  if (run.length + carved.length === 0) {
    findings.push({
      kind: "no-suites",
      message: `discovered ${packages.length} materialized package(s) but ZERO vitest suites — the classifier or the clone-back is broken; refusing to pass vacuously.`,
    });
    return { findings, notices, run, carved, stale, nodeRun };
  }

  // A stale entry grants no exemption, so it cannot weaken enforcement — it is
  // bookkeeping. Reporting it as a NOTICE keeps the automated dev-lock bump PR
  // (the very PR that retires these entries) from being blocked on a comment
  // edit, while still making the debt visible on every run.
  for (const { carveOut, why } of stale) {
    notices.push({
      kind: "stale-carve-out",
      slug: carveOut.id,
      message: `carve-out for "${carveOut.id}" no longer applies: ${why}. Delete its CARVE_OUTS entry in scripts/ci/extension-suite-gate.mjs.`,
    });
  }

  // A LOST report is fatal for EVERY package, enforced or carved, and is
  // checked before any tolerance. Without this the two blog carve-outs — whose
  // documented shape is "exit 1, 0 failures, sole file uncollected" — would be
  // satisfied exactly by a vanished report, so a broken reporter would read as
  // the defect they record.
  for (const pkg of [...run, ...carved]) {
    const res = results.get(pkg.id);
    if (res && res.reportOk === false) {
      findings.push({
        kind: "no-report",
        slug: pkg.slug,
        message: `${pkg.id}: vitest produced no parseable JSON report (exit ${res.exitCode}) — the run cannot be judged, and an absent report must never read as an expected result.`,
      });
    }
  }
  for (const pkg of nodeRun) {
    const res = results.get(pkg.id);
    if (res && res.reportOk === false) {
      // The `node --test` runs and the plain `node` runs of a lone test (named
      // `<file> (plain run)` in the fold) are reported apart, each with its own command.
      const PLAIN = " (plain run)";
      const ofFirst = (list) => list.filter((f) => !f.endsWith(PLAIN));
      const ofPlain = (list) => list.filter((f) => f.endsWith(PLAIN)).map((f) => f.slice(0, -PLAIN.length));
      const ends = (killed, notStarted, notRun) => {
        const parts = [];
        if (killed.length) parts.push(`was still running at its bound and was killed for ${killed.join(", ")}`);
        if (notStarted.length) parts.push(`was not started before the gate's node:test deadline for ${notStarted.join(", ")}`);
        if (notRun.length) parts.push(`could not start for ${notRun.join(", ")}`);
        return parts.join("; it ");
      };
      const killed = res.timedOutFiles ?? [];
      const notStarted = res.notStartedFiles ?? [];
      const first = ends(ofFirst(killed), ofFirst(notStarted), []);
      const plain = ends(ofPlain(killed), ofPlain(notStarted), res.plainNotRunFiles ?? []);
      const said = [first && `\`node --test\` ${first}`, plain && `the plain \`node\` run of a lone test ${plain}`].filter(Boolean);
      findings.push({
        kind: "no-report",
        slug: pkg.slug,
        message: said.length
          ? `${pkg.id}: ${said.join("; ")} — the run did not finish, so it cannot be judged.`
          : `${pkg.id}: a \`node --test\` run printed no TAP summary (exit ${res.exitCode}) — the run cannot be judged, and an absent summary must never read as zero failures.`,
      });
    }
  }
  const lostReport = new Set(findings.filter((f) => f.kind === "no-report").map((f) => f.slug));

  // Enforced set: green AND complete, or it blocks.
  for (const pkg of run) {
    if (lostReport.has(pkg.slug)) continue;
    const res = results.get(pkg.id);
    if (!res) {
      findings.push({ kind: "not-run", slug: pkg.slug, message: `${pkg.id}: discovered as a vitest suite but never executed.` });
      continue;
    }
    if (!res.ok) {
      findings.push({
        kind: "suite-red",
        slug: pkg.slug,
        message: `${pkg.id}: suite FAILED (exit ${res.exitCode}, ${res.numFailedTests ?? "?"} failing test(s)).`,
      });
      continue;
    }
    const missing = observedShape(pkg, res).uncollected;
    if (missing.length > 0) {
      findings.push({
        kind: "uncollected-files",
        slug: pkg.slug,
        message:
          `${pkg.id}: ${missing.length} on-disk test file(s) were NOT executed by vitest — ` +
          `${missing.join(", ")}. A green run that silently collects nothing is the cinatra#2288 defect itself; ` +
          `give the package its own vitest.config.ts (or widen its include) so every file runs. ` +
          `If an exclusion is genuinely deliberate, record it BY FILE in the CARVE_OUTS ledger's \`expect.uncollected\`.`,
      });
    }
  }

  // Carve-outs: tolerated ONLY for the exact shape they document, at the exact
  // sha they were written against (planRun already enforced the sha). Any other
  // shape — worse, different, or better — means the entry no longer describes
  // reality and must be re-derived by a human.
  for (const pkg of carved) {
    if (lostReport.has(pkg.slug)) continue;
    const res = results.get(pkg.id);
    if (!res) {
      findings.push({ kind: "not-run", slug: pkg.slug, message: `${pkg.id}: carved suite was never executed — a carve-out is run, not skipped.` });
      continue;
    }
    const actual = observedShape(pkg, res);
    if (shapeMatches(pkg.carveOut.expect, actual)) continue;
    findings.push({
      kind: "carve-out-shape-drift",
      slug: pkg.slug,
      message:
        `${pkg.id}: carve-out documents ${fmtShape({ ...pkg.carveOut.expect, uncollected: pkg.carveOut.expect.uncollected ?? [] })} ` +
        `at pin ${String(pkg.sha).slice(0, 12)}, but this run shows ${fmtShape(actual)}. ` +
        `A carve-out tolerates ONE documented defect, not whatever the package does next — ` +
        `re-derive the entry (or delete it if the suite is now green and complete).`,
    });
  }

  // The node:test suites only this gate runs: enforced like the vitest set —
  // green, and every on-disk test file executed with at least one test — or it
  // blocks. No ledger entry applies to them (planRun).
  for (const pkg of nodeRun) {
    if (lostReport.has(pkg.slug)) continue;
    const res = results.get(pkg.id);
    if (!res) {
      findings.push({
        kind: "not-run",
        slug: pkg.slug,
        message: `${pkg.id}: its own ci.yml skips its node:test suite as run by the host, and this gate never executed it.`,
      });
      continue;
    }
    if (!res.ok) {
      findings.push({
        kind: "suite-red",
        slug: pkg.slug,
        message: `${pkg.id}: node:test suite FAILED (exit ${res.exitCode}, ${res.numFailedTests ?? "?"} failing test(s)).`,
      });
      continue;
    }
    const missing = observedShape(pkg, res).uncollected;
    if (missing.length > 0) {
      findings.push({
        kind: "uncollected-files",
        slug: pkg.slug,
        message:
          `${pkg.id}: ${missing.length} on-disk test file(s) ran no test under \`node --test\` — ${missing.join(", ")}. ` +
          `A file that registers nothing proves nothing; name node:test in it or remove it.`,
      });
    }
  }

  // AC6: the companion skip may never outrun what the host actually does.
  const gated = new Set([...run, ...carved, ...nodeRun].map((p) => p.id));
  for (const pkg of packages) {
    if (pkg.testFiles.length === 0) continue;
    if (!pkg.standaloneTestsSkipped) continue;
    if (gated.has(pkg.id)) continue;
    findings.push({
      kind: "dishonest-skip",
      slug: pkg.slug,
      message:
        `${pkg.id}: its own ci.yml skips standalone tests because "the cinatra monorepo runs these", but this gate does NOT run its ` +
        `${pkg.testFiles.length} test file(s) (runner=${pkg.runner}). Either gate it here or stop claiming the host runs it.`,
    });
  }

  // CHECK 5: an "other" verdict must REST on something. A package with test
  // files, no vitest signal and no recognized runner named in any of them is
  // not "somebody else's suite" — it is a package this gate declined to run for
  // a reason it cannot state. Left alone it would sit in the manifest under
  // `its own CI runs <script>`, a claim nothing verified, which is precisely the
  // written-but-unchecked premise cinatra#2288 is about. Fires only where
  // `dishonest-skip` does not already fail the build, so a package is named
  // once, by the sharper rule.
  for (const pkg of packages) {
    if (pkg.runner !== "other") continue;
    if (pkg.runnerEvidence !== "unknown") continue;
    if (pkg.standaloneTestsSkipped) continue;
    findings.push({
      kind: "unidentified-runner",
      slug: pkg.slug,
      message:
        `${pkg.id}: ships ${pkg.testFiles.length} test file(s) (${pkg.testFiles.join(", ")}) but declares NO vitest suite ` +
        `(no config, no vitest in \`test\`, no vitest dependency, no vitest import) and names no recognized runner in any of them. ` +
        `This gate cannot run it and cannot verify anything else does — its \`test\` script is \`${pkg.testScript}\`, which is a claim, not a proof. ` +
        `Give the package a vitest config (or a vitest import) so it is gated here, or make its runner explicit in the test sources.`,
    });
  }

  return { findings, notices, run, carved, stale, nodeRun };
}

/** Fixed-width manifest of the WHOLE materialized fleet. */
export function renderManifest({ packages, results, carveOuts = CARVE_OUTS }) {
  const { carved, nodeRun } = planRun({ packages, carveOuts });
  const carvedIds = new Set(carved.map((p) => p.id));
  const nodeRunIds = new Set(nodeRun.map((p) => p.id));
  const lines = [];
  const w = Math.max(24, ...packages.map((p) => p.slug.length));
  lines.push(
    `${"package".padEnd(w)}  ${"runner".padEnd(7)} ${"files".padStart(5)} ${"ran".padStart(4)} ${"tests".padStart(6)} ${"secs".padStart(6)}  status`,
  );
  lines.push("-".repeat(w + 42));
  for (const p of [...packages].sort((a, b) => a.slug.localeCompare(b.slug))) {
    const res = results?.get(p.id);
    let status;
    if (p.runner === "none") status = "no test files";
    else if (nodeRunIds.has(p.id)) {
      // Its repo skips its tests, so this gate runs them with node --test.
      if (!res) status = "node:test here — NOT RUN";
      else if (res.timedOutFiles?.length || res.notStartedFiles?.length) {
        const n = res.notStartedFiles?.length ?? 0;
        status = `node:test here — TIMED OUT (${res.timedOutFiles?.length ?? 0} file(s) killed${n ? `, ${n} not started before the deadline` : ""})`;
      }
      else if (res.reportOk === false) status = `node:test here — NO REPORT (exit ${res.exitCode})`;
      else if (!res.ok) status = `node:test here — RED (exit ${res.exitCode})`;
      else {
        const executed = new Set(res.executedFiles);
        const missing = p.testFiles.filter((f) => !executed.has(f)).length;
        status = missing ? `node:test here — INCOMPLETE (${missing} file(s) ran no test)` : "node:test here — ok";
      }
    } else if (p.runner === "other") {
      status = p.standaloneTestsSkipped
        ? "NOT GATED — its repo skips tests too"
        : p.runnerEvidence === "unknown"
          ? "UNIDENTIFIED RUNNER — no vitest signal, no runner named (see error above)"
          : `node:test; its own CI runs \`${p.testScript}\``;
    } else if (carvedIds.has(p.id)) {
      const entry = carveOuts.find((c) => c.id === p.id);
      if (!res) status = "CARVED (not run)";
      else if (shapeMatches(entry?.expect, observedShape(p, res))) status = "CARVED (documented defect, at pin; see ledger)";
      else status = "CARVED — SHAPE DRIFT (see error above)";
    } else if (!res) status = "NOT RUN";
    else if (!res.ok) status = `RED (exit ${res.exitCode})`;
    else {
      const executed = new Set(res.executedFiles);
      const missing = p.testFiles.filter((f) => !executed.has(f)).length;
      status = missing ? `INCOMPLETE (${missing} file(s) not executed)` : "ok";
    }
    lines.push(
      `${p.slug.padEnd(w)}  ${p.runner.padEnd(7)} ${String(p.testFiles.length).padStart(5)} ` +
        `${String(res?.executedFiles?.length ?? "-").padStart(4)} ${String(res?.numTotalTests ?? "-").padStart(6)} ` +
        `${(res ? (res.durationMs / 1000).toFixed(1) : "-").padStart(6)}  ${status}`,
    );
  }
  return lines.join("\n");
}

// ---------------------------------------------------------------------------
// The conformance caller (cinatra#3828, property 5). What it reads, and
// what it fails closed on, is in the header of this file.
// ---------------------------------------------------------------------------

/** The reusable workflow of this repository that a pack's caller job uses: `owner/repo/path`, the part before `@`. */
export const CONFORMANCE_REUSABLE = "cinatra-ai/cinatra/.github/workflows/extension-conformance-gate-reusable.yml";

/** The input of that workflow that names the commit of the checker: `on.workflow_call.inputs.ref` of the workflow file. */
export const CONFORMANCE_INPUT = "ref";

/** The input of that workflow that makes a finding fail the job: `on.workflow_call.inputs.enforce`, a boolean. */
export const CONFORMANCE_ENFORCE_INPUT = "enforce";

/** The default branch of every pack repository. */
export const CALLER_DEFAULT_BRANCH = "main";

/** The recorded numbers of what the packs miss today (a count per property, no name), repo-relative, as the base guard reads it at the base. */
export const CONFORMANCE_CALLER_LIST_FILE = "scripts/ci/extension-conformance-caller-baseline.json";

/** The variable a workflow can name the base reference in; the base guard falls back to GITHUB_BASE_REF. */
export const CALLER_BASE_VAR = "EXTENSION_SUITE_GATE_BASE";

/** The platform's variables naming the event of the run and the file that holds its payload. */
export const EVENT_NAME_VAR = "GITHUB_EVENT_NAME";
export const EVENT_PATH_VAR = "GITHUB_EVENT_PATH";

/** This script, repo-relative: its copy on the base tells whether the base holds this rule already. */
export const GATE_FILE = "scripts/ci/extension-suite-gate.mjs";

const GATE_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const WORKFLOW_DIR = ".github/workflows";
const WORKFLOW_FILE_RE = /^\.github\/workflows\/[^/]+\.ya?ml$/;
const FULL_COMMIT_RE = /^[0-9a-f]{40}$/i;

const isMap = (v) => v !== null && typeof v === "object" && !Array.isArray(v);
const firstLine = (e) => String(e?.message ?? e).split(/\r?\n/)[0].slice(0, 160);

/**
 * Does one event of `on:` run for a ref of the branch `branch`? `config` is the
 * value under the event's name: null (or absent) names no filter. For `push`
 * the branch is the one pushed to; for `pull_request` it is the base branch.
 * A `push` that carries only a `tags` filter runs for no branch. The filter
 * list is read by `matchesBranchFilter` of merge-readiness.mjs, the one reading of
 * GitHub's filter syntax in this repository (`*`, `**`, a leading `**` and slash that
 * may match no directory, `?`, `+`, `[...]`, `\`, and `!` in `branches`). Not covered: a pattern
 * GitHub refuses (that function throws), an empty entry, a `!` entry in
 * `branches-ignore`, both filters at once, a list that is not strings, or a config
 * that is not a map.
 */
export function eventRunsOnBranch(event, config, branch = CALLER_DEFAULT_BRANCH) {
  if (config === null || config === undefined) return true;
  if (!isMap(config)) return false;
  const has = (k) => Object.prototype.hasOwnProperty.call(config, k);
  const only = has("branches");
  const ignore = has("branches-ignore");
  if (only && ignore) return false;
  if (!only && !ignore) return !(event === "push" && (has("tags") || has("tags-ignore")));
  const raw = config[only ? "branches" : "branches-ignore"];
  const list = typeof raw === "string" ? [raw] : Array.isArray(raw) && raw.every((x) => typeof x === "string") ? raw : null;
  if (list === null || list.some((p) => p === "" || (ignore && p.startsWith("!")))) return false;
  // matchesBranchFilter throws for a pattern outside the documented syntax. GitHub documents a
  // class as matching "one alphanumeric character listed in the brackets or included in ranges"
  // (ranges only a-z, A-Z, 0-9), so a class with any other character (for example `[m_]ain`) is
  // outside it and counts as not covering the branch.
  try {
    const matched = matchesBranchFilter(list, branch);
    return only ? matched : !matched;
  } catch {
    return false;
  }
}

/** `on:` in the three forms GitHub accepts (a string, a list, a map) as a Map of event name to config; null when it is none of them. */
export function eventsOf(on) {
  if (typeof on === "string") return new Map([[on, null]]);
  if (Array.isArray(on)) return on.every((e) => typeof e === "string") ? new Map(on.map((e) => [e, null])) : null;
  if (isMap(on)) return new Map(Object.entries(on));
  return null;
}

/** The activity types a `pull_request` trigger runs for when it names no `types` list (GitHub's defaults). */
export const PULL_REQUEST_DEFAULT_TYPES = Object.freeze(["opened", "synchronize", "reopened"]);

/**
 * The trigger-level filters of `on:` that make a workflow skip some pull requests or pushes, as
 * readable phrases (`[]` when none): `paths` and `paths-ignore` on `pull_request` and on `push`, and a
 * `pull_request` `types` list that leaves out one of the default types (opened, synchronize,
 * reopened). The branch filters are not among them (eventRunsOnBranch reads those). A key that is
 * present counts, whatever its value; a `types` that is not a string or a list of strings counts too.
 */
export function triggerFilters(on) {
  const events = eventsOf(on);
  if (events === null) return [];
  const found = [];
  for (const event of ["pull_request", "push"]) {
    const config = events.get(event);
    if (!isMap(config)) continue;
    for (const key of ["paths", "paths-ignore"]) {
      if (Object.prototype.hasOwnProperty.call(config, key)) found.push(`its ${event} trigger has a \`${key}\` filter`);
    }
    if (event === "pull_request" && Object.prototype.hasOwnProperty.call(config, "types")) {
      const raw = config.types;
      const list = typeof raw === "string" ? [raw] : Array.isArray(raw) && raw.every((x) => typeof x === "string") ? raw : null;
      const left = list === null ? PULL_REQUEST_DEFAULT_TYPES : PULL_REQUEST_DEFAULT_TYPES.filter((t) => !list.includes(t));
      if (left.length > 0) found.push(`its pull_request trigger has a \`types\` list that leaves out ${left.join(", ")}`);
    }
  }
  return found;
}

/**
 * Does the workflow's `on:` run for EVERY pull request and EVERY push to the default branch? Both
 * events are named, the branch filters cover main (eventRunsOnBranch), and no trigger-level filter
 * skips a run (triggerFilters).
 */
export function runsOnPullRequestsAndDefaultPushes(on) {
  const events = eventsOf(on);
  if (events === null) return false;
  return ["pull_request", "push"].every((e) => events.has(e) && eventRunsOnBranch(e, events.get(e))) && triggerFilters(on).length === 0;
}

/**
 * Is this job a call of the conformance workflow of this repository at a full
 * commit, with the input `ref` equal to that commit? The owner and repository
 * are compared without case (GitHub does); the path of the file is exact.
 */
export function callsConformanceGate(job) {
  if (!isMap(job) || typeof job.uses !== "string") return false;
  const at = job.uses.lastIndexOf("@");
  if (at < 0) return false;
  const target = job.uses.slice(0, at);
  const ref = job.uses.slice(at + 1);
  const [owner, repo, ...file] = target.split("/");
  const [wantOwner, wantRepo, ...wantFile] = CONFORMANCE_REUSABLE.split("/");
  if (`${owner}/${repo}`.toLowerCase() !== `${wantOwner}/${wantRepo}` || file.join("/") !== wantFile.join("/")) return false;
  if (!FULL_COMMIT_RE.test(ref)) return false;
  const given = isMap(job.with) ? job.with[CONFORMANCE_INPUT] : undefined;
  return typeof given === "string" && given.toLowerCase() === ref.toLowerCase();
}

/** The id of the job of a parsed workflow that is the caller (see the header), in a workflow that runs when it must; null when none. */
export function conformanceCallerJob(doc) {
  if (!isMap(doc) || !isMap(doc.jobs) || !runsOnPullRequestsAndDefaultPushes(doc.on)) return null;
  return Object.keys(doc.jobs).find((id) => callsConformanceGate(doc.jobs[id])) ?? null;
}

// One git call in a pack's own repository. It throws on a non-zero exit, a
// timeout or an output over the buffer, which every caller turns into an
// unreadable pack.
const gitStrict = (dir, args) =>
  execFileSync("git", ["-C", dir, ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], maxBuffer: 8 * 1024 * 1024, timeout: 30_000 });

const saidBy = (e) =>
  String(e?.stderr ?? "")
    .trim()
    .split(/\r?\n/)
    .filter(Boolean)
    .pop()
    ?.slice(0, 200) ?? firstLine(e);

/**
 * The workflow files of a pack AT ITS PINNED COMMIT, from the git objects of the
 * pack's own repository: the regular files `*.yml` and `*.yaml` directly in
 * `.github/workflows/` (a symbolic link, a submodule and a file in a deeper
 * folder are not read). `{ ok: true, files: [{ path, text }] }`, empty when the
 * pin has no such folder; `{ ok: false, reason }` when the pin is unknown or git
 * cannot list or read it. `run(dir, args)` is the git call, injectable for tests.
 */
export function readWorkflowFilesAtPin({ pkgDir, sha, run = gitStrict }) {
  if (typeof sha !== "string" || !/^[0-9a-f]{40}$/.test(sha)) {
    return { ok: false, reason: "the checkout's own repository identity could not be established, so its pinned commit is unknown" };
  }
  const at = sha.slice(0, 12);
  let entries;
  try {
    entries = run(pkgDir, ["ls-tree", "-z", sha, "--", `${WORKFLOW_DIR}/`]).split("\0").filter(Boolean);
  } catch (e) {
    return { ok: false, reason: `its workflow folder cannot be listed at ${at} (${saidBy(e)})` };
  }
  const files = [];
  for (const entry of entries) {
    const m = /^(\d+) (\w+) ([0-9a-f]{40,64})\t(.+)$/s.exec(entry);
    if (!m) return { ok: false, reason: `a line of the listing of its workflow folder at ${at} is not read (${JSON.stringify(entry.slice(0, 80))})` };
    const [, mode, type, oid, file] = m;
    if (type !== "blob" || (mode !== "100644" && mode !== "100755") || !WORKFLOW_FILE_RE.test(file)) continue;
    try {
      files.push({ path: file, text: run(pkgDir, ["cat-file", "blob", oid]) });
    } catch (e) {
      return { ok: false, reason: `${file} cannot be read at ${at} (${saidBy(e)})` };
    }
  }
  return { ok: true, files: files.sort((a, b) => (a.path < b.path ? -1 : 1)) };
}

/** How many days a caller may lack a shared rule that core has: the days after the rule's day in RULE_DAYS. */
export const RULE_GRACE_DAYS = 30;

/** The files that hold the shared rules, in core at any commit a caller pins. */
export const SHARED_RULE_FILES = Object.freeze(["scripts/extensions/lib/conformance-rules.mjs", "scripts/extensions/conformance-gate.mjs"]);

/**
 * The rules file of the package folder. At a commit whose rules file at the old
 * path imports it, it is one of the shared rule files too; an older commit does
 * not hold it, and there the old path holds the rules.
 */
export const PACKAGE_RULES_FILE = "packages/extensions/check/src/conformance-rules.mjs";

/**
 * The names of the rules a text of SHARED_RULE_FILES holds (`ruleNamesInCode`, from the syntax
 * tree): the string value of a `rule` property and the direct string values of
 * `X_RULES = Object.freeze({ ... })` in a variable declaration, assignment or class field.
 * The days of RULE_DAYS are another form, so a name
 * that only stands there is not a rule of the text.
 */
export function ruleNamesIn(text) {
  return ruleNamesInCode("rules.mjs", text);
}

/**
 * The shared rules at a commit of core (or "HEAD": the files of the checkout), from `run` (git) in
 * `repoRoot`: `{ ok: true, names }`, or `{ ok: false, reason }` when a file cannot be read or parsed
 * there or the files name no rule. The package rules file is read when a shared rule file names it,
 * read from that file's syntax tree. The caller of this function has the commit in the checkout already
 * (readCommitTime fetches it).
 */
export function readSharedRules({ repoRoot, sha, run = gitStrict }) {
  const names = new Set();
  const where = sha === "HEAD" ? "core's checkout" : `the pinned commit ${String(sha).slice(0, 12)} of core`;
  const files = [...SHARED_RULE_FILES];
  for (const file of files) {
    try {
      const text = sha === "HEAD" ? fs.readFileSync(path.join(repoRoot, file), "utf8") : run(repoRoot, ["show", `${sha}:${file}`]);
      for (const name of ruleNamesIn(text)) names.add(name);
      const named = moduleSpecifiers(file, text).filter((s) => s.startsWith(".")).map((s) => path.posix.join(path.posix.dirname(file), s));
      if (named.includes(PACKAGE_RULES_FILE) && !files.includes(PACKAGE_RULES_FILE)) files.push(PACKAGE_RULES_FILE);
    } catch (e) {
      return { ok: false, reason: `the shared rules (${file}) cannot be read at ${where} (${saidBy(e)})` };
    }
  }
  return names.size > 0 ? { ok: true, names } : { ok: false, reason: `the shared rules at ${where} name no rule` };
}

const dayText = (day) => new Date(day * 86_400_000).toISOString().slice(0, 10);

/**
 * The last day a caller may lack each rule: `{ due, undated }`. `due` is a map of the rule name to
 * that day (days since 1970, UTC): the rule's day plus RULE_GRACE_DAYS. `undated` names, sorted,
 * each rule of `names` whose day in `ruleDays` (`{ "YYYY-MM-DD": [names] }`) is missing, is no real
 * day, is given twice or lies after core's HEAD commit (`headTime`, seconds): such a rule has no
 * readable age, and the rule for the callers fails.
 */
export function ruleDueDays({ names, ruleDays, headTime }) {
  const days = new Map();
  for (const [text, listed] of Object.entries(ruleDays)) {
    const at = /^\d{4}-\d{2}-\d{2}$/.test(text) ? Date.parse(`${text}T00:00:00Z`) / 86_400_000 : NaN;
    const day = Number.isInteger(at) && dayText(at) === text && at <= Math.floor(headTime / 86_400) ? at : null;
    for (const name of listed) days.set(name, days.has(name) ? null : day);
  }
  const due = new Map();
  const undated = [];
  for (const name of names) {
    const day = days.get(name) ?? null;
    if (day === null) undated.push(name);
    else due.set(name, day + RULE_GRACE_DAYS);
  }
  return { due, undated: undated.sort() };
}

/** The properties a pack can miss, in the order they are reported. */
export const CALLER_GAPS = Object.freeze(["no-caller", "not-enforcing", "pin-too-old"]);

/** The events a caller job must run for: every pull request, and every push to the default branch. */
export const CALLER_JOB_EVENTS = Object.freeze(["pull_request", "push"]);

const CALLER_COMPARISONS = [
  { re: /^github\.(event_name|ref|ref_name)\s*(==|!=)\s*'([^']*)'$/i, field: 1, lit: 3 },
  { re: /^'([^']*)'\s*(==|!=)\s*github\.(event_name|ref|ref_name)$/i, field: 3, lit: 1 },
];

// `text` split at each `op` that stands outside a single-quoted string (GitHub writes a quote inside
// a string as two quotes, which this reads as the string closing and opening again).
function splitOutsideQuotes(text, op) {
  const parts = [];
  let quoted = false;
  let start = 0;
  for (let i = 0; i < text.length; i += 1) {
    if (text[i] === "'") quoted = !quoted;
    else if (!quoted && text.startsWith(op, i)) {
      parts.push(text.slice(start, i));
      start = i + op.length;
      i = start - 1;
    }
  }
  parts.push(text.slice(start));
  return parts;
}

function callerComparison(part) {
  for (const { re, field, lit } of CALLER_COMPARISONS) {
    const m = re.exec(part.trim());
    if (!m) continue;
    const context = m[field].toLowerCase();
    const literal = m[lit].toLowerCase();
    const equal = m[2] === "==";
    if (context === "event_name") return (event) => (event === literal) === equal;
    const branch = CALLER_DEFAULT_BRANCH.toLowerCase();
    if (literal !== (context === "ref" ? `refs/heads/${branch}` : branch)) return null;
    // Pull requests use refs/pull/<n>/merge and <n>/merge.
    return (event) => (event === "push") === equal;
  }
  return null;
}

/**
 * Whether a caller job's `if:` holds for each of CALLER_JOB_EVENTS: `{ pull_request: boolean, push:
 * boolean }`, or null if any part is unread. The gate reports that job as "not read" and counts
 * it as running. The forms read, in the YAML value or inside `${{ ... }}`:
 *   - no `if`, and the boolean `true`: holds for both;
 *   - the boolean `false`, and the expression `false`: holds for neither (`true` as an expression: both);
 *   - compare `github.event_name` with a single-quoted string, `github.ref` with 'refs/heads/main'
 *     or `github.ref_name` with 'main' (only pushes match the default branch). Use `==` or `!=` either way
 *     round. Join only comparisons with `&&` and `||` (`&&` binds tighter).
 * Lexical rules, as GitHub's expressions read them: the keywords `true` and `false`, the context
 * names and the compared strings are read in any case; white space is free around
 * the operators and inside `${{ }}`; an operator inside a quoted string is no operator.
 * The YAML reader of this gate (the `yaml` package, YAML 1.2 core schema) gives the boolean for
 * `true`, `True`, `TRUE`, `false`, `False` and `FALSE`, as written or not; `no`, `off`, `n`, `yes`,
 * `on` and quoted spellings are strings. A string other than the forms above is not read.
 * Other forms include other ref strings, other contexts such as `github.actor`, `!`, parentheses,
 * a function such as `always()`, `contains()` or `success()`, `needs.*`, `vars.*`, a literal mixed
 * with a comparison, text around `${{ }}`, a number, a null, an indexed context such as
 * `github['event_name']`.
 */
export function callerJobIfRuns(value) {
  const both = () => ({ pull_request: true, push: true });
  if (value === undefined || value === true) return both();
  if (value === false) return { pull_request: false, push: false };
  if (typeof value !== "string") return null;
  let expr = value.trim();
  const wrapped = /^\$\{\{([\s\S]*)\}\}$/.exec(expr);
  if (wrapped) expr = wrapped[1].trim();
  if (expr.includes("${{")) return null;
  const keyword = expr.toLowerCase();
  if (keyword === "true") return both();
  if (keyword === "false") return { pull_request: false, push: false };
  const groups = splitOutsideQuotes(expr, "||").map((g) => splitOutsideQuotes(g, "&&").map(callerComparison));
  if (groups.some((g) => g.some((c) => c === null))) return null;
  const holds = (event) => groups.some((g) => g.every((compare) => compare(event)));
  return Object.fromEntries(CALLER_JOB_EVENTS.map((e) => [e, holds(e)]));
}

/** Why a caller job's `if:` can keep it from running for a pull request or a push to the default branch; null when it cannot, or is not read (callerJobIfRuns). */
export function callerJobIfSkips(job, runs = callerJobIfRuns(isMap(job) ? job.if : undefined)) {
  if (runs === null) return null;
  const left = CALLER_JOB_EVENTS.filter((e) => !runs[e]);
  return left.length === 0 ? null : `its job has an \`if:\` that does not hold for ${left.join(" and ")}, so the job is skipped`;
}

/** The pinned commit of core a caller job names (the part after `@`); null for a job that is not a caller. */
export function callerPin(job) {
  return callsConformanceGate(job) ? job.uses.slice(job.uses.lastIndexOf("@") + 1).toLowerCase() : null;
}

/** The ids of every job of a parsed workflow that is a caller, in a workflow that runs when it must. */
export function conformanceCallerJobs(doc) {
  if (!isMap(doc) || !isMap(doc.jobs) || !runsOnPullRequestsAndDefaultPushes(doc.on)) return [];
  return Object.keys(doc.jobs).filter((id) => callsConformanceGate(doc.jobs[id]));
}

/**
 * The missing properties of ONE caller job: `not-enforcing` unless `with.enforce` is the boolean
 * true, or when the job's `if:` can keep it from running for a pull request or a push to the default
 * branch (callerJobIfSkips; `reason` then says so); `pin-too-old` when the shared rules at its
 * pinned commit lack a rule whose last day (`due`, ruleDueDays) lies before the day of core's HEAD
 * commit (`headTime`, seconds); `overdue` lists them as `{ name, due }`. The age of the pinned commit
 * alone is no gap. `commitTime(sha)` returns `{ ok: true, time }` and `rulesAt(sha)` `{ ok: true,
 * names }`, or `{ ok: false, reason }`; a commit or rules that cannot be read are `{ error: reason }`,
 * never a pass.
 */
export function callerGaps(job, { headTime, commitTime, rulesAt, due, runs }) {
  const pin = callerPin(job);
  if (pin === null) return { gaps: ["no-caller"] };
  const gaps = [];
  const skipped = callerJobIfSkips(job, runs);
  if (!(isMap(job.with) && job.with[CONFORMANCE_ENFORCE_INPUT] === true) || skipped !== null) gaps.push("not-enforcing");
  const at = commitTime(pin);
  if (!at || at.ok !== true || !Number.isFinite(at.time)) {
    return { error: at?.reason ?? `the date of the pinned commit ${pin.slice(0, 12)} of core was not read`, pin };
  }
  const rules = rulesAt(pin);
  if (!rules || rules.ok !== true) return { error: rules?.reason ?? `the shared rules at the pinned commit ${pin.slice(0, 12)} of core were not read`, pin };
  const today = Math.floor(headTime / 86_400);
  const overdue = [...due]
    .filter(([name, last]) => today > last && !rules.names.has(name))
    .map(([name, last]) => ({ name, due: last }))
    .sort((a, b) => a.due - b.due || (a.name < b.name ? -1 : 1));
  if (overdue.length > 0) gaps.push("pin-too-old");
  return { gaps, pin, ageDays: (headTime - at.time) / 86_400, overdue, ...(skipped === null ? {} : { reason: skipped }) };
}

/**
 * The rule over the packs. Each pack carries `workflowsAtPin`, the result of readWorkflowFilesAtPin.
 * Returns `packs: [{ id, kind, sha, gaps, pin, ageDays, overdue }]` for every pack that could be judged (gaps
 * empty when it passes) and `unreadable: [{ id, kind, sha, reason }]`: a pack whose workflows were
 * not read, a file that does not parse as YAML or whose top level is not a mapping (even when
 * another file holds a caller), or — when no caller of the pack passes — a caller whose pinned
 * commit has no known date. Both sorted by id. `unreadIfs` lists every unread caller condition,
 * including those of jobs that did not decide the pack's verdict.
 */
export function scanConformanceCallers(packages, { headTime, commitTime, rulesAt, due }) {
  const packs = [];
  const unreadable = [];
  const unreadIfs = [];
  for (const p of packages) {
    const base = { id: p.id, kind: p.kind ?? null, sha: p.sha ?? null };
    const read = p.workflowsAtPin;
    if (!read || read.ok !== true) {
      unreadable.push({ ...base, reason: read?.reason ?? "its workflow files were not read" });
      continue;
    }
    let broken = null;
    const jobs = [];
    let filtered = null;
    for (const f of read.files) {
      let doc;
      try {
        doc = parseYaml(f.text, { logLevel: "error" });
      } catch (e) {
        broken ??= `${f.path} does not parse as YAML (${firstLine(e)})`;
        continue;
      }
      if (!isMap(doc)) {
        broken ??= `${f.path} is not a workflow: its top level is not a mapping`;
        continue;
      }
      const callers = conformanceCallerJobs(doc);
      for (const id of callers) {
        const job = doc.jobs[id];
        const runs = callerJobIfRuns(job.if);
        if (runs === null) unreadIfs.push({ pack: p.id, file: f.path, job: id, value: job.if });
        jobs.push({ job, runs });
      }
      // a job of the form that sits in a workflow a trigger filter keeps from running for every run
      if (callers.length === 0 && filtered === null && isMap(doc.jobs) && Object.values(doc.jobs).some(callsConformanceGate)) {
        const why = triggerFilters(doc.on);
        if (why.length > 0) filtered = `a workflow calls it, but ${why.join(" and ")}, so it is skipped for some pull requests or pushes`;
      }
    }
    if (broken !== null) {
      unreadable.push({ ...base, reason: broken });
      continue;
    }
    if (jobs.length === 0) {
      packs.push({ ...base, gaps: ["no-caller"], pin: null, ageDays: null, ...(filtered === null ? {} : { reason: filtered }) });
      continue;
    }
    const judged = jobs.map(({ job, runs }) => callerGaps(job, { headTime, commitTime, rulesAt, due, runs }));
    const ok = judged.filter((j) => !j.error);
    const best = ok.sort((a, b) => a.gaps.length - b.gaps.length || a.gaps.join().localeCompare(b.gaps.join()))[0];
    const error = judged.find((j) => j.error);
    if (error && (!best || best.gaps.length > 0)) {
      unreadable.push({ ...base, reason: error.error });
      continue;
    }
    packs.push({ ...base, gaps: best.gaps, pin: best.pin, ageDays: best.ageDays, overdue: best.overdue, ...reasonOf(best) });
  }
  const byId = (a, b) => (a.id < b.id ? -1 : 1);
  return { packs: packs.sort(byId), unreadable: unreadable.sort(byId), unreadIfs };
}

const MAX_NAMED = 8;
/** The overdue rules of one or more callers as text: each rule once, with its last day. */
const overdueText = (rules) => {
  const named = [...new Map(rules.map((r) => [r.name, r.due]))].sort((a, b) => a[1] - b[1] || (a[0] < b[0] ? -1 : 1));
  const shown = named.slice(0, MAX_NAMED).map(([name, due]) => `${name} (due ${dayText(due)})`).join(", ");
  return `${shown}${named.length > MAX_NAMED ? `, and ${named.length - MAX_NAMED} more` : ""}`;
};
/** The reason of a judged caller: why its job is skipped, and the rules it lacks past their last day. */
function reasonOf({ reason, overdue = [] }) {
  const parts = [...(reason ? [reason] : []), ...(overdue.length > 0 ? [`its pinned shared rules lack ${overdueText(overdue)}`] : [])];
  return parts.length > 0 ? { reason: parts.join("; ") } : {};
}

const GAP_TEXT = {
  "no-caller":
    `no job calls the conformance workflow: a workflow under .github/workflows/ needs a job that uses ${CONFORMANCE_REUSABLE}@<full 40-character commit> ` +
    `with ${CONFORMANCE_INPUT}: <the same commit> and ${CONFORMANCE_ENFORCE_INPUT}: true, and runs on pull_request and on push to ${CALLER_DEFAULT_BRANCH}`,
  "not-enforcing": `its caller does not set ${CONFORMANCE_ENFORCE_INPUT}: true, or its job's if: can keep it from running for a pull request or a push`,
  "pin-too-old": `its caller pins a commit of core whose shared rules lack a rule that core has had for more than ${RULE_GRACE_DAYS} days`,
};

/** How many of the judged packs lack each property: `{ "no-caller": n, "not-enforcing": n, "pin-too-old": n }`. */
export function countCallerGaps(packs) {
  const totals = Object.fromEntries(CALLER_GAPS.map((g) => [g, 0]));
  for (const p of packs) for (const g of p.gaps) totals[g] += 1;
  return totals;
}

const namedPacks = (ids) => `${ids.slice(0, MAX_NAMED).join(", ")}${ids.length > MAX_NAMED ? `, and ${ids.length - MAX_NAMED} more (the run's report names them all)` : ""}`;

/**
 * The verdict of the rule against the recorded numbers (the object of parseConformanceCallerCounts).
 * Per property, a count over the judged packs higher than its number is a finding, and so is a lower
 * one (the number must be lowered). An unreadable pack is always a finding, and a number never
 * excuses it; while a pack is unreadable its gaps are unknown, so a count that looks lower is then not
 * reported (the unreadable pack already fails the rule).
 */
export function judgeConformanceCallers({ packages, recorded, headTime, commitTime, rulesAt, coreRules, ruleDays = RULE_DAYS }) {
  const findings = [];
  const { due, undated } = ruleDueDays({ names: coreRules, ruleDays, headTime });
  if (undated.length > 0) {
    findings.push({
      kind: "caller-rule-day",
      slug: "RULE_DAYS",
      message:
        `${undated.length} shared rule(s) have no readable day in RULE_DAYS of ${PACKAGE_RULES_FILE}: ${undated.slice(0, MAX_NAMED).join(", ")}${undated.length > MAX_NAMED ? `, and ${undated.length - MAX_NAMED} more` : ""}. ` +
        `The last day a caller may lack such a rule is unknown, so the rule fails. What to add: in RULE_DAYS, list each of these names once, under the UTC day its rule came to core's main ` +
        `(for a rule this change brings: today), as "YYYY-MM-DD": ["${undated[0]}"]. The day is a real day and not after this commit. ` +
        `If this change does not bring the rule, main lacks the line: the same line fixes it there.`,
    });
  }
  const { packs, unreadable, unreadIfs } = scanConformanceCallers(packages, { headTime, commitTime, rulesAt, due });
  for (const u of unreadable) {
    findings.push({
      kind: "caller-unreadable",
      slug: u.id,
      message:
        `${u.id}: the workflows of this pack at its pinned commit cannot be read: ${u.reason}. ` +
        `The rule cannot be judged, an unreadable pack never passes, and the recorded numbers do not excuse it.`,
    });
  }
  const totals = countCallerGaps(packs);
  for (const gap of CALLER_GAPS) {
    const have = totals[gap];
    const want = recorded?.[gap];
    if (!Number.isInteger(want)) continue;
    const having = packs.filter((p) => p.gaps.includes(gap));
    const lacking = having.map((p) => p.id);
    const missingRules = gap === "pin-too-old" ? ` The missing rule(s): ${overdueText(having.flatMap((p) => p.overdue))}.` : "";
    if (have > want) {
      findings.push({
        kind: "caller-gap",
        slug: gap,
        message:
          `${have} pinned pack(s) have the gap ${gap} (${GAP_TEXT[gap]}); ${CONFORMANCE_CALLER_LIST_FILE} records ${want}. ` +
          `A pack gained it (a new pack without a caller, or a pack that lost one): ${namedPacks(lacking)} (cinatra#3828).${missingRules} ` +
          `Advance the pack's pin to a commit that has it; the number only goes down.`,
      });
    } else if (have < want && unreadable.length === 0) {
      findings.push({
        kind: "caller-count-low",
        slug: gap,
        message: `${have} pinned pack(s) have the gap ${gap}, but ${CONFORMANCE_CALLER_LIST_FILE} records ${want}. Lower the number "${gap}" to ${have}.`,
      });
    }
  }
  return { findings, packs, unreadable, unreadIfs, totals };
}

/**
 * The recorded numbers from the file's text, `{ "no-caller": n, "not-enforcing": n, "pin-too-old": n }`;
 * throws when it is not that. The form: `{ "note": "...", "missing": { "<property>": <count>, ... } }`
 * with exactly the properties of CALLER_GAPS, each a non-negative integer, and nothing else under
 * "missing" (no key names a pack).
 */
export function parseConformanceCallerCounts(text) {
  const doc = JSON.parse(text);
  if (!isMap(doc) || !isMap(doc.missing)) throw new Error('it has no "missing" map');
  const keys = Object.keys(doc.missing);
  for (const k of keys) if (!CALLER_GAPS.includes(k)) throw new Error(`"missing" names the unknown property ${JSON.stringify(k)}`);
  const out = {};
  for (const gap of CALLER_GAPS) {
    const n = doc.missing[gap];
    if (!Number.isInteger(n) || n < 0) throw new Error(`"missing.${gap}" is not a non-negative whole number`);
    out[gap] = n;
  }
  return out;
}

/**
 * The base of a `push` run that names none: the `before` commit of the event file (the previous tip
 * of the pushed branch). `{ kind: "other" }` when a base is named (EXTENSION_SUITE_GATE_BASE, or a
 * pull request's GITHUB_BASE_REF) or the event is not a push: the shared guard decides as before.
 * `{ kind: "base", sha }` when `before` is a commit this checkout holds or fetched. `{ kind:
 * "no-previous-tip", lines }` for an all-zero `before`. `{ kind: "fail", lines }` otherwise.
 */
export function resolvePushBase({ repoRoot, env = process.env, fetch = fetchCoreCommit }) {
  const named = (v) => typeof v === "string" && v !== "";
  if (named(env[CALLER_BASE_VAR]) || named(env.GITHUB_BASE_REF) || env[EVENT_NAME_VAR] !== "push") return { kind: "other" };
  const fail = (why) => ({
    kind: "fail",
    lines: [`[extension-suite-gate] FAIL — the recorded numbers ${CONFORMANCE_CALLER_LIST_FILE} cannot be compared with the previous tip of the push: ${why}. Failing closed.`],
  });
  let before;
  try {
    before = JSON.parse(fs.readFileSync(String(env[EVENT_PATH_VAR] ?? ""), "utf8"))?.before;
  } catch (e) {
    return fail(`the event file (${EVENT_PATH_VAR}) is not readable or not JSON (${firstLine(e)})`);
  }
  if (typeof before !== "string" || !FULL_COMMIT_RE.test(before)) return fail('"before" of the event file is missing or is not a 40-hex commit id');
  if (/^0{40}$/.test(before)) {
    return {
      kind: "no-previous-tip",
      lines: [`[extension-suite-gate] floor base guard: the push has no previous tip ("before" is all zeros, a new branch) — ${CONFORMANCE_CALLER_LIST_FILE} is not compared with a base on this run.`],
    };
  }
  const sha = before.toLowerCase();
  const holds = () => {
    try {
      gitStrict(repoRoot, ["rev-parse", "--verify", "--quiet", `${sha}^{commit}`]);
      return true;
    } catch {
      return false;
    }
  };
  if (holds()) return { kind: "base", sha };
  const got = fetch({ repoRoot, sha, env });
  if (got?.ok && holds()) return { kind: "base", sha };
  return fail(`the previous tip ${sha.slice(0, 12)} is not in this checkout, ${got?.ok ? "not even after fetching it" : `and ${got?.reason ?? "it was not fetched"}`}`);
}

/**
 * The recorded numbers in the checkout, compared with their copy on the base
 * (floor-base-guard): a raised number fails. Returns `{ ok, status, lines, recorded }`; an absent or
 * unreadable file in the checkout fails (an absent file is not zeros). A base that holds neither the
 * file nor this rule is the introducing change, and the numbers are its seed.
 */
export function checkConformanceCallerList({ repoRoot, env = process.env, fetch = fetchCoreCommit }) {
  let headList;
  try {
    headList = parseConformanceCallerCounts(fs.readFileSync(path.join(repoRoot, CONFORMANCE_CALLER_LIST_FILE), "utf8"));
  } catch (e) {
    return {
      ok: false,
      recorded: null,
      lines: [`[extension-suite-gate] FAIL — the recorded numbers ${CONFORMANCE_CALLER_LIST_FILE} are missing or not readable (${firstLine(e)}); an absent file is not zeros.`],
    };
  }
  const push = resolvePushBase({ repoRoot, env, fetch });
  if (push.kind === "fail") return { ok: false, recorded: headList, status: "unreadable", lines: push.lines };
  if (push.kind === "no-previous-tip") return { ok: true, recorded: headList, status: "no-base", lines: push.lines };
  const result = compareFloorWithBase({
    gate: "extension-suite-gate",
    envVar: CALLER_BASE_VAR,
    floorPath: CONFORMANCE_CALLER_LIST_FILE,
    headFloor: headList,
    parse: parseConformanceCallerCounts,
    grown: (base, head) => raisedCounts(base, head),
    repoRoot,
    env: push.kind === "base" ? { ...env, [CALLER_BASE_VAR]: push.sha } : env,
  });
  if (result.status === "unreadable" && result.ref) {
    const list = readFileAtBase(repoRoot, result.ref, CONFORMANCE_CALLER_LIST_FILE);
    const self = readFileAtBase(repoRoot, result.ref, GATE_FILE);
    if (!list.ok && /is not on the base/.test(list.reason) && self.ok && !self.text.includes("CONFORMANCE_CALLER_LIST_FILE")) {
      return {
        ok: true,
        status: "introducing",
        recorded: headList,
        lines: [`[extension-suite-gate] floor base guard: the base "${result.ref}" holds neither ${CONFORMANCE_CALLER_LIST_FILE} nor this rule — the introducing change; its numbers are the seed.`],
      };
    }
  }
  return { ok: result.ok, status: result.status, recorded: headList, lines: result.lines };
}

/**
 * Fetch one commit of core by its id, one commit deep, from the remote `origin`, anonymously (no
 * credential helper, no askpass, every extra HTTP header reset: anonymousFetchArgs of
 * floor-base-guard). Two attempts of 30 seconds. FLOOR_BASE_FETCH=0 switches it off.
 * `{ ok: true }` or `{ ok: false, reason }`; a remote address with a user part is never printed.
 */
export function fetchCoreCommit({ repoRoot, sha, env = process.env }) {
  if (env[FETCH_SWITCH_VAR] === "0") return { ok: false, reason: `fetching is switched off (${FETCH_SWITCH_VAR}=0)` };
  if (!FULL_COMMIT_RE.test(sha)) return { ok: false, reason: `"${sha}" is not a full commit` };
  let url;
  try {
    url = execFileSync("git", ["-C", repoRoot, "config", "--get", "remote.origin.url"], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
  } catch {
    return { ok: false, reason: 'the checkout has no remote "origin"' };
  }
  const named = { name: "origin", url };
  const reasons = [];
  for (let attempt = 1; attempt <= 2; attempt += 1) {
    try {
      execFileSync(
        "git",
        [...anonymousFetchArgs(repoRoot), "fetch", "--depth=1", "--no-tags", "--no-write-fetch-head", "--quiet", "origin", sha.toLowerCase()],
        {
          cwd: repoRoot,
          env: { ...process.env, GIT_TERMINAL_PROMPT: "0", GIT_ASKPASS: "", SSH_ASKPASS: "" },
          encoding: "utf8",
          stdio: ["ignore", "pipe", "pipe"],
          timeout: 30_000,
          killSignal: "SIGKILL",
        },
      );
      return { ok: true };
    } catch (e) {
      const said = String(e?.stderr ?? "").trim().split(/\r?\n/).filter(Boolean).pop() ?? (e?.code === "ETIMEDOUT" ? "timed out" : `git exited ${e?.status}`);
      reasons.push(redactRemote(said, named).slice(0, 200));
    }
  }
  return { ok: false, reason: `fetching it from the remote "origin" failed twice (${reasons.join("; ")})${remoteAddressHoldsUserPart(url) ? "" : `; the remote's address is ${url}`}` };
}

/**
 * The committer date (seconds) of a commit of core, from core's own git history in `repoRoot`.
 * A commit the checkout does not hold is fetched once (`fetch`), then read again. A commit that is
 * still not there is `{ ok: false, reason }` naming it: a failure, never a pass.
 */
export function readCommitTime({ repoRoot, sha, run = gitStrict, fetch = fetchCoreCommit }) {
  const isHead = sha === "HEAD";
  if (!isHead && !FULL_COMMIT_RE.test(String(sha))) return { ok: false, reason: `"${sha}" is not a full commit` };
  const local = () => {
    try {
      const t = Number(run(repoRoot, ["show", "-s", "--format=%ct", `${sha}^{commit}`]).trim());
      return Number.isFinite(t) && t > 0 ? t : null;
    } catch {
      return null;
    }
  };
  const named = isHead ? "core's HEAD commit" : `the pinned commit ${sha.slice(0, 12)} of core`;
  let t = local();
  if (t !== null) return { ok: true, time: t };
  if (isHead) return { ok: false, reason: `${named} has no readable committer date` };
  const got = fetch({ repoRoot, sha });
  t = got?.ok ? local() : null;
  if (t !== null) return { ok: true, time: t };
  return { ok: false, reason: `${named} is not in core's history in this checkout, ${got?.ok ? "not even after fetching it" : `and ${got?.reason ?? "it was not fetched"}`}` };
}

/** Counts per kind: packs, fulfilled, one count per missing property, unreadable. Kinds as the manifests declare them. */
export function countConformanceCallers({ packs, unreadable }) {
  const counts = {};
  const row = (kind) => (counts[kind ?? "(no kind)"] ??= { packs: 0, fulfilled: 0, ...Object.fromEntries(CALLER_GAPS.map((g) => [g, 0])), unreadable: 0 });
  for (const p of packs) {
    const r = row(p.kind);
    r.packs += 1;
    if (p.gaps.length === 0) r.fulfilled += 1;
    for (const g of p.gaps) r[g] += 1;
  }
  for (const u of unreadable) {
    const r = row(u.kind);
    r.packs += 1;
    r.unreadable += 1;
  }
  return Object.fromEntries(Object.keys(counts).sort().map((k) => [k, counts[k]]));
}

/**
 * The rule as the gate runs it: the recorded numbers and their base comparison, the workflows of every
 * pack at its pin, core's commit dates and shared rules, the verdict. No packs: nothing is read (the suites' own
 * zero-packages finding fails that run). `packRoot` holds `dir` of each package; `gateRoot` is the
 * checkout of this script (the list, its base, and core's history). `commitTime(sha | "HEAD")`
 * and `rulesAt(sha | "HEAD")` are injectable; by default readCommitTime and readSharedRules in
 * `gateRoot`, once per commit.
 */
export function checkConformanceCallers({ packages, packRoot, gateRoot = GATE_ROOT, env = process.env, read = readWorkflowFilesAtPin, commitTime, rulesAt, ruleDays }) {
  const empty = { findings: [], lines: [], total: 0, recorded: null, totals: null, packs: [], unreadable: [], counts: {} };
  if (packages.length === 0) return empty;
  const memo = new Map();
  const timeOf =
    commitTime ??
    ((sha) => {
      if (!memo.has(sha)) memo.set(sha, readCommitTime({ repoRoot: gateRoot, sha, fetch: (o) => fetchCoreCommit({ ...o, env }) }));
      return memo.get(sha);
    });
  const rulesMemo = new Map();
  const rulesOf =
    rulesAt ??
    ((sha) => {
      if (!rulesMemo.has(sha)) rulesMemo.set(sha, readSharedRules({ repoRoot: gateRoot, sha }));
      return rulesMemo.get(sha);
    });
  const list = checkConformanceCallerList({ repoRoot: gateRoot, env });
  const head = timeOf("HEAD");
  const findings = [];
  if (!list.ok) findings.push({ kind: "caller-list", slug: CONFORMANCE_CALLER_LIST_FILE, message: list.lines.map((l) => l.trim()).join(" ") });
  if (!head?.ok) {
    findings.push({
      kind: "caller-head-date",
      slug: "HEAD",
      message: `the committer date of core's HEAD commit cannot be read (${head?.reason ?? "no reason given"}): no caller's rules can be judged, so the rule fails.`,
    });
  }
  const core = rulesOf("HEAD");
  if (!core?.ok) {
    findings.push({
      kind: "caller-core-rules",
      slug: "HEAD",
      message: `${core?.reason ?? "core's shared rules were not read"}: no caller's rules can be judged, so the rule fails.`,
    });
  }
  const withWorkflows = packages.map((p) => ({ ...p, workflowsAtPin: read({ pkgDir: path.join(packRoot, p.dir), sha: p.sha }) }));
  const headTime = head?.ok ? head.time : NaN;
  const verdict = judgeConformanceCallers({
    packages: withWorkflows,
    recorded: list.recorded,
    headTime,
    commitTime: (sha) => (head?.ok ? timeOf(sha) : { ok: false, reason: "core's HEAD commit has no readable date" }),
    rulesAt: rulesOf,
    coreRules: core?.ok ? core.names : new Set(),
    ...(ruleDays ? { ruleDays } : {}),
  });
  findings.push(...verdict.findings);
  return {
    findings,
    lines: [...list.lines, ...verdict.unreadIfs.map(unreadIfLine)],
    total: packages.length,
    recorded: list.recorded,
    packs: verdict.packs,
    unreadable: verdict.unreadable,
    totals: verdict.totals,
    counts: countConformanceCallers(verdict),
  };
}

// ---------------------------------------------------------------------------
// IO + CLI
// ---------------------------------------------------------------------------

function walkTestFiles(dir) {
  const out = [];
  const stack = [""];
  while (stack.length) {
    const rel = stack.pop();
    let entries;
    try {
      entries = fs.readdirSync(path.join(dir, rel), { withFileTypes: true });
    } catch {
      continue;
    }
    for (const e of entries) {
      const childRel = rel ? `${rel}/${e.name}` : e.name;
      if (e.isDirectory()) {
        if (!WALK_SKIP_DIRS.has(e.name)) stack.push(childRel);
      } else if (e.isFile() && TEST_FILE_RE.test(e.name)) {
        out.push(childRel);
      }
    }
  }
  return out.sort();
}

// The clone-back checks every companion out DETACHED at its committed lock
// pin, so HEAD here IS the pin the run is validating. Read it straight off the
// working tree rather than off the lock file: what actually ran is what matters
// for binding a carve-out, and the two could disagree if a sync half-failed.
//
// The three git reads are handed to the PURE resolveMaterializedSha above,
// which is what refuses a HEAD that belongs to the host repo rather than to the
// package. Any git failure degrades to "identity unavailable", which enforces
// the package rather than exempting it.
const git = (dir, args) => {
  try {
    return execFileSync("git", ["-C", dir, ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
  } catch {
    return null;
  }
};

function readMaterializedIdentity(pkgDir) {
  return resolveMaterializedSha({
    pkgDir,
    toplevel: git(pkgDir, ["rev-parse", "--show-toplevel"]),
    head: git(pkgDir, ["rev-parse", "HEAD"]),
    // Tracked-file modifications only. `--porcelain` alone would also report
    // UNTRACKED files, and the host tree legitimately grows those inside a
    // package (a node_modules/, a stray build output) without changing one byte
    // of the committed content a carve-out is written against.
    status: git(pkgDir, ["status", "--porcelain", "--untracked-files=no"]),
  });
}

function readJson(file) {
  try {
    return JSON.parse(fs.readFileSync(file, "utf8"));
  } catch {
    return null;
  }
}

function discover(repoRoot) {
  const extRoot = path.join(repoRoot, "extensions");
  const packages = [];
  let scopes = [];
  try {
    scopes = fs.readdirSync(extRoot, { withFileTypes: true }).filter((d) => d.isDirectory());
  } catch {
    return packages;
  }
  for (const scope of scopes) {
    const scopeDir = path.join(extRoot, scope.name);
    for (const d of fs.readdirSync(scopeDir, { withFileTypes: true })) {
      if (!d.isDirectory()) continue;
      const dir = path.join(scopeDir, d.name);
      const pkgJson = readJson(path.join(dir, "package.json"));
      if (!pkgJson) continue;
      const testFiles = walkTestFiles(dir);
      const { sha, dirty } = readMaterializedIdentity(dir);
      let ciWorkflow = "";
      try {
        ciWorkflow = fs.readFileSync(path.join(dir, ".github/workflows/ci.yml"), "utf8");
      } catch {
        ciWorkflow = "";
      }
      packages.push({
        ...classifyPackage({
          slug: d.name,
          id: `${scope.name}/${d.name}`,
          sha,
          dirty,
          dir: path.relative(repoRoot, dir),
          pkgJson,
          entries: fs.readdirSync(dir),
          testFiles,
          readTestSource: (f) => {
            try {
              return fs.readFileSync(path.join(dir, f), "utf8");
            } catch {
              return "";
            }
          },
          ciWorkflow,
        }),
        // The pack's own declaration of its kind (`cinatra.kind`), counted per kind by the conformance caller rule.
        kind: typeof pkgJson?.cinatra?.kind === "string" ? pkgJson.cinatra.kind : null,
      });
    }
  }
  return packages.sort((a, b) => a.slug.localeCompare(b.slug));
}

function runVitest({ repoRoot, pkg, reportDir, slot }) {
  return new Promise((resolve) => {
    // INJECTIVE by construction: a sanitized id is not (two ids differing only
    // in a stripped character would collide and one suite would read the
    // other's report). The slot index is unique per run, the id is kept only
    // for readability.
    const outFile = path.join(reportDir, `${slot}-${pkg.id.replace(/[^A-Za-z0-9._-]/g, "_")}.json`);
    const started = Date.now();
    // ONE inner worker per package, because the OUTER pool already sets the
    // concurrency budget: without a cap, each of the N concurrent vitest
    // processes spins its own worker pool sized to the core count, so a 4-core
    // runner runs ~16 workers and the measured wall time stops meaning
    // anything.
    //
    // Via env and NOT `--maxWorkers`: the
    // fleet does not run one vitest. Nine artifact packages resolve their own
    // pinned vitest 2.x, where `--maxWorkers=1` collides with that version's
    // default minThreads and the run dies with `options.minThreads and
    // options.maxThreads must not conflict` — a RangeError that reports as a
    // red suite with ZERO executed files. Verified across both majors on the
    // materialized tree. Setting BOTH bounds is what keeps them consistent.
    //
    // Raw `vitest run`, NOT the package's `pnpm test`, is deliberate and is
    // what the eight hand-listed steps this replaces already did: the fleet's
    // test scripts are not uniform (several are a bare `vitest`, i.e. WATCH
    // mode; others shell out to `node scripts/test.mjs`), so invoking them
    // would make the gate's behaviour depend on 44 divergent scripts. Each
    // package's own vitest CONFIG is still fully honoured — that is what makes
    // the aliases and environments work.
    const child = spawn(
      "pnpm",
      [
        "exec",
        "vitest",
        "run",
        "--no-coverage",
        // Same 30s the HOST root config already grants its own suite, for the
        // same measured reason, quoted there: several guards are repo-wide
        // SOURCE SCANNERS whose filesystem walk gets starved under load and
        // trips vitest's 5s default. That is not hypothetical here — running
        // these 44 suites concurrently reproduced it in gmail-connector's
        // `no-direct-send-bypass` import-ban scan, which times out at 5000ms
        // after ~6.5s of walking while three sibling suites compete for the
        // runner. It masks nothing: a genuinely hung unit test still fails, 25
        // seconds later.
        "--testTimeout=30000",
        "--reporter=default",
        "--reporter=json",
        `--outputFile=${outFile}`,
      ],
      {
        cwd: path.join(repoRoot, pkg.dir),
        env: {
          ...process.env,
          CI: "1",
          FORCE_COLOR: "0",
          // ONE inner worker per package, spelled for BOTH vitest majors on the
          // tree. They do not share an env contract: vitest 4 reads
          // VITEST_MAX_WORKERS and nothing else, while vitest 2 (which nine
          // artifact packages pin) reads VITEST_{MIN,MAX}_{THREADS,FORKS}.
          // Verified by grepping each installed major's dist. Setting only the
          // v2 names — as this first did — left the v4 majority uncapped, which
          // is how the oversubscription these comments claim to prevent
          // survived a measurement that looked fine.
          VITEST_MAX_WORKERS: "1",
          VITEST_MIN_THREADS: "1",
          VITEST_MAX_THREADS: "1",
          VITEST_MIN_FORKS: "1",
          VITEST_MAX_FORKS: "1",
        },
        stdio: ["ignore", "pipe", "pipe"],
      },
    );
    let buf = "";
    const cap = (chunk) => {
      buf += chunk;
      if (buf.length > 400_000) buf = buf.slice(-400_000);
    };
    child.stdout.on("data", cap);
    child.stderr.on("data", cap);
    child.on("error", (err) =>
      resolve({
        ok: false,
        exitCode: -1,
        reportOk: false,
        executedFiles: [],
        durationMs: Date.now() - started,
        detail: String(err),
      }),
    );
    child.on("close", (code) => {
      const pkgDir = path.join(repoRoot, pkg.dir);
      const report = readJson(outFile);
      const parsed = parseReport({
        report,
        pkgDir,
        relativize: (from, to) => path.relative(from, to),
      });
      resolve({
        ok: code === 0,
        exitCode: code,
        // Whether the JSON reporter actually produced a parseable report. A
        // LOST report is indistinguishable from "ran nothing" once parsed, and
        // for a carve-out recording an uncollected file that absence would
        // MATCH the exemption exactly. Carried explicitly so the rules can
        // refuse it instead of tolerating it.
        reportOk: report !== null && Array.isArray(report.testResults),
        ...parsed,
        durationMs: Date.now() - started,
        detail: buf,
      });
    });
  });
}

// The bounds of one `node --test` file run. A test is cancelled after the same
// 30 s the vitest road grants (`--testTimeout=30000` above), and node exits once
// the file's tests have ended even when the file left a timer or a socket open
// (`--test-force-exit`). The file bound is this
// gate's own: a file still running after it (a synchronous loop, which no test
// timeout can interrupt) has its process group killed and is reported as timed
// out, so the gate stops waiting for a hung file after the bound instead of
// holding the job until the workflow's own timeout.
//
// The files run one after another, so the file bound alone does not bound the
// node:test phase: six files that each reach it take 30 minutes. The phase
// therefore also has a deadline, NODE_GATE_DEADLINE_MS after the gate started:
// a file still running at it is killed, a file not yet started is not started,
// both are reported as `no-report`, and the manifest is still printed. The job
// that runs this gate ("Perpetual extension suites (discovery gate shard)" in
// .github/workflows/build-image.yml) has `timeout-minutes: 27`; its steps before
// the gate (checkout, pnpm, node, the companion clones and the install) took
// 74 s at cinatra#4425's fifth commit, so the 20 minutes leave 7 minutes for
// that setup, the wait for the last killed file to close (NODE_KILL_GRACE_MS),
// the manifest and the post steps. The vitest phase runs first and counts
// against the deadline, but this gate does not stop a vitest run.
// EXTENSION_SUITE_NODE_DEADLINE_MS can only shorten the deadline (see
// nodeGateDeadlineMs). After a kill, the gate waits for the child's close up to
// NODE_KILL_GRACE_MS before it reads the records and removes their folder.
export const NODE_TEST_TIMEOUT_MS = 30_000;
export const NODE_FILE_TIMEOUT_MS = 300_000;
export const NODE_GATE_DEADLINE_MS = 20 * 60_000;
export const NODE_KILL_GRACE_MS = 10_000;
const NODE_STDOUT_CAP = 400_000;
const NODE_STDERR_CAP = 100_000;
// A reporter file is read up to the stdout cap: a larger one is not read at all
// and gives nothing, which every reading takes in the safe direction (readRecordFile).
export const NODE_RECORDS_CAP = NODE_STDOUT_CAP;

// The TAP goes to stdout. A second reporter, this script's default export,
// writes one JSON line per top-level test to `topLevelFile`: node reports a
// file that registers no test as one test named by the file's path, and the
// TAP of that report is the same as the TAP of a real test of that name. What
// differs is the location node gives it: line 1, column 1 of the file, where a
// real test is reported at the place of its call.
export function nodeTestArgs(file, topLevelFile, testTimeoutMs = NODE_TEST_TIMEOUT_MS) {
  return [
    "--test",
    "--test-reporter=tap",
    "--test-reporter-destination=stdout",
    `--test-reporter=${import.meta.url}`,
    `--test-reporter-destination=${topLevelFile}`,
    `--test-timeout=${testTimeoutMs}`,
    "--test-force-exit",
    file,
  ];
}

// The second run of a lone test (needsStandaloneRun): plain `node`, so no test
// runner reports the file. The TAP goes to a file of its own, because what a
// plain run's test prints reaches its stdout and could read as TAP.
export function nodeStandaloneArgs(file, tapFile, testTimeoutMs = NODE_TEST_TIMEOUT_MS) {
  return [
    "--test-reporter=tap",
    `--test-reporter-destination=${tapFile}`,
    `--test-timeout=${testTimeoutMs}`,
    "--test-force-exit",
    file,
  ];
}

// A green run with one top-level result, no suite and a location other than 1:1
// needs the plain run before it can count as a test. Exported for its test.
export function needsStandaloneRun({ file, exitCode, tap, timedOut, topLevel = [] }) {
  return exitCode === 0 && !timedOut && parseNodeTap(tap, file, topLevel).fileOnly && topLevel.some(provesRealTest);
}

// The second reporter (see nodeTestArgs): node loads this script as a module
// and uses its default export; `main` below runs only when the script is the
// program itself.
export default async function* nodeTopLevelReporter(source) {
  for await (const event of source) {
    if ((event.type === "test:pass" || event.type === "test:fail") && event.data.nesting === 0) {
      yield `${JSON.stringify({ name: event.data.name, line: event.data.line ?? null, column: event.data.column ?? null })}\n`;
    }
  }
}

// The lines nodeTopLevelReporter wrote; a missing file or a line that is not
// such a record gives nothing, which parseNodeTap reads in the safe direction.
export function readTopLevel(text) {
  const out = [];
  for (const line of String(text ?? "").split("\n")) {
    try {
      const r = JSON.parse(line);
      if (r && typeof r.name === "string") out.push({ name: r.name, line: r.line, column: r.column });
    } catch {
      // not a record
    }
  }
  return out;
}

// A reporter file of a run, read up to `cap` bytes. A file with more is not read:
// `text` is empty and `over` is true. A missing file gives an empty `text`; a file
// that cannot be read (a read error, or a folder in its place) gives an empty
// `text` and `failed: true`. Each of these gives no records, which every reading
// takes in the safe direction. Only cap + 1 bytes are ever held, however large
// the file grew. It never throws. Exported for its test.
export function readRecordFile(file, cap = NODE_RECORDS_CAP) {
  let fd;
  try {
    fd = fs.openSync(file, "r");
  } catch (e) {
    return { text: "", over: false, failed: e?.code !== "ENOENT" };
  }
  try {
    const buf = Buffer.alloc(cap + 1);
    let n = 0;
    for (;;) {
      const r = fs.readSync(fd, buf, n, buf.length - n, n);
      if (r <= 0) break;
      n += r;
      if (n > cap) return { text: "", over: true, failed: false };
    }
    return { text: buf.toString("utf8", 0, n), over: false, failed: false };
  } catch {
    return { text: "", over: false, failed: true };
  } finally {
    try {
      fs.closeSync(fd);
    } catch {
      // the descriptor is gone with the read
    }
  }
}

// The deadline of the node:test phase in ms after the gate started. A positive
// integer in EXTENSION_SUITE_NODE_DEADLINE_MS below the default replaces it (the
// kit cases use a short one); any other value, or none, keeps the default, so
// the variable can only shorten the deadline. Exported for its test.
export function nodeGateDeadlineMs(env = process.env) {
  const v = Number(env.EXTENSION_SUITE_NODE_DEADLINE_MS);
  return Number.isInteger(v) && v > 0 && v < NODE_GATE_DEADLINE_MS ? v : NODE_GATE_DEADLINE_MS;
}

// The node:test children now running, by pid, with their record folders, so a
// signal to the gate kills their process groups (installNodeRunCleanup).
const liveNodeRuns = new Map();

// The pid and record folder of each node:test child now running. Exported for its test.
export function listLiveNodeRuns() {
  return [...liveNodeRuns.entries()].map(([pid, { recDir }]) => ({ pid, recDir }));
}

// The children whose run ended after a kill without a close: a process of the
// group may have outlived the kill, so a signal to the gate kills the group
// again (stopLiveNodeRuns). A process that a test moved out of the group (its
// own session) is not in it and is not reached. Keyed by pid: the entry set last
// stays, so a later child given the same pid replaces the entry, and so does an
// older child whose run ends after it (its grace ran out later, or an error after
// its kill ended it later). Exported for its test.
const survivingNodeGroups = new Map();
export function listSurvivingNodeGroups() {
  return [...survivingNodeGroups.keys()];
}

// Kill the process group of a child that was started with `detached: true`; if
// the group kill fails, kill the child alone. Returns what was done, for the
// detail line: "group", "leader", or "failed".
function killNodeGroup(child) {
  try {
    process.kill(-child.pid, "SIGKILL");
    return "group";
  } catch {
    try {
      return child.kill("SIGKILL") ? "leader" : "failed";
    } catch {
      return "failed";
    }
  }
}

// Kill the process group of every running node:test child and remove its
// record folder, and kill again the group of each run that ended without a
// close (its folder is already removed: `recDir: null`). Returns one entry per
// child. Exported for its test.
export function stopLiveNodeRuns() {
  const out = [];
  for (const [pid, run] of liveNodeRuns) {
    out.push({ pid, kill: killNodeGroup(run.child), recDir: run.recDir });
    fs.rmSync(run.recDir, { recursive: true, force: true });
  }
  liveNodeRuns.clear();
  for (const [pid, child] of survivingNodeGroups) out.push({ pid, kill: killNodeGroup(child), recDir: null });
  survivingNodeGroups.clear();
  return out;
}

// In `main`: a SIGTERM or SIGINT to the gate (a cancelled or timed-out job)
// kills the running node:test children and removes their record folders before the
// gate exits with the signal's usual code. Exported for its test.
export function installNodeRunCleanup(proc = process) {
  for (const [sig, code] of [
    ["SIGTERM", 143],
    ["SIGINT", 130],
  ]) {
    proc.once(sig, () => {
      stopLiveNodeRuns();
      proc.exit(code);
    });
  }
}

// One `node --test` process per test file, in the package's own directory, so a
// file that registers nothing is visible as such instead of being hidden in a
// package total. The TAP and the top-level records are what parseNodeTap reads;
// the package's `test` script is not used, for the same reason runVitest does
// not use it. A child that cannot start (the spawn throws, or the child emits
// `error` before any kill: with no message channel and no abort signal, node
// emits it then only for a process it could not spawn) resolves as exit -1 with
// no TAP and `startFailed: true`.
// A child still running at the file bound, or at `deadlineAt` when that comes first, has
// its process group killed; the run resolves as exit -1 with `timedOut: true`
// after the child's close, after NODE_KILL_GRACE_MS without one, or at an error
// from the child, whichever comes first (the detail says which). On every ending
// the records are read (readRecordFile, up to NODE_RECORDS_CAP), their folder is removed, and
// the child's output pipes are destroyed and the child is unref'd, so a process
// that still holds the pipes (one that left the child's group) does not keep
// the gate from exiting. That process is not killed: the gate does not know it.
// After a kill without a close, the group stays under the signal cleanup
// (survivingNodeGroups). foldNodeRuns reads both kill endings as a lost report.
// Exported for its test, with
// the bounds as parameters so the test can use short ones, and the spawn as one
// so the test can give a child that never closes or cannot be killed.
// `standalone` runs the file with plain `node` (nodeStandaloneArgs); the run's
// `records` is then its TAP.
export function runNodeTestFile({
  cwd,
  file,
  testTimeoutMs = NODE_TEST_TIMEOUT_MS,
  fileTimeoutMs = NODE_FILE_TIMEOUT_MS,
  deadlineAt = Infinity,
  killGraceMs = NODE_KILL_GRACE_MS,
  spawnChild = spawn,
  standalone = false,
}) {
  return new Promise((resolve) => {
    // NODE_TEST_CONTEXT would make the child report to a parent test runner
    // instead of printing its own TAP; it is dropped so the summary is printed.
    const env = { ...process.env, CI: "1", FORCE_COLOR: "0" };
    delete env.NODE_TEST_CONTEXT;
    let out = "";
    let err = "";
    let timer;
    let graceTimer;
    let killed = null;
    let settled = false;
    let child;
    const recDir = fs.mkdtempSync(path.join(os.tmpdir(), "ext-suite-node-"));
    const recFile = path.join(recDir, "top-level.jsonl");
    const finish = (run) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      clearTimeout(graceTimer);
      // By the child, not by its pid alone: once a child has ended, its pid can be
      // given to a later child, whose entries this must not remove.
      if (child?.pid && liveNodeRuns.get(child.pid)?.child === child) liveNodeRuns.delete(child.pid);
      if (child?.pid && killed && run.closed === false) survivingNodeGroups.set(child.pid, child);
      // A process outside the group may still hold the pipes: stop reading them
      // and drop the child's hold on the event loop, so the gate can exit.
      child?.stdout?.destroy?.();
      child?.stderr?.destroy?.();
      child?.unref?.();
      const rec = readRecordFile(recFile);
      fs.rmSync(recDir, { recursive: true, force: true });
      const over = rec.over
        ? `\n[extension-suite-gate] ${file}: its reporter file is over ${NODE_RECORDS_CAP} bytes and was not read`
        : rec.failed
          ? `\n[extension-suite-gate] ${file}: its reporter file could not be read`
          : "";
      resolve({ ...run, detail: `${run.detail}${over}`, recDir, records: rec.text, topLevel: readTopLevel(rec.text) });
    };
    // `error`: the run ended at an error from the child after the kill, before any
    // close and before the grace had passed.
    const killedRun = (closed, error) => {
      const end = closed ? ", closed" : error ? `, no close: an error came first (${error})` : `, no close within ${killGraceMs} ms`;
      const note = `[extension-suite-gate] ${file} was still running ${killed.why} and was killed (kill: ${killed.how}${end})`;
      return { file, exitCode: -1, tap: out, timedOut: true, pid: child.pid, kill: killed.how, closed, detail: `${out}${err}\n${note}` };
    };
    // Its own process group, so the kill below also reaches the processes a test
    // started in that group.
    try {
      child = spawnChild(process.execPath, (standalone ? nodeStandaloneArgs : nodeTestArgs)(file, recFile, testTimeoutMs), {
        cwd,
        env,
        stdio: ["ignore", "pipe", "pipe"],
        detached: true,
      });
    } catch (e) {
      finish({ file, exitCode: -1, tap: "", startFailed: true, detail: String(e) });
      return;
    }
    if (child.pid) liveNodeRuns.set(child.pid, { child, recDir });
    child.stdout.on("data", (c) => {
      out += c;
      if (out.length > NODE_STDOUT_CAP) out = out.slice(-NODE_STDOUT_CAP);
    });
    child.stderr.on("data", (c) => {
      err += c;
      if (err.length > NODE_STDERR_CAP) err = err.slice(-NODE_STDERR_CAP);
    });
    const byDeadline = deadlineAt - Date.now() < fileTimeoutMs;
    const bound = Math.max(0, Math.min(fileTimeoutMs, deadlineAt - Date.now()));
    timer = setTimeout(() => {
      // Set before the kill: a child.kill() can emit `error` at once, and the
      // handler then finds a kill under way, whose result reads "failed" until
      // the kill returns, and a grace timer that finish clears.
      killed = {
        how: "failed",
        why: byDeadline ? "at the gate's node:test deadline" : `after ${fileTimeoutMs} ms`,
      };
      graceTimer = setTimeout(() => finish(killedRun(false)), killGraceMs);
      killed.how = killNodeGroup(child);
    }, bound);
    child.on("error", (e) => finish(killed ? killedRun(false, String(e)) : { file, exitCode: -1, tap: "", startFailed: true, detail: String(e) }));
    child.on("close", (code) => {
      // A close after the grace takes this child out of the signal cleanup. By the
      // child, not by its pid alone: a later child can have been given the same pid,
      // and its entry stays. Until this close comes, a signal to the gate kills the
      // group of that pid, whichever group it then is.
      if (child.pid && survivingNodeGroups.get(child.pid) === child) survivingNodeGroups.delete(child.pid);
      finish(killed ? killedRun(true) : { file, exitCode: code, tap: out, detail: out + err });
    });
  });
}

// The files of one package, one after another, folded into one result. A file
// not started because `deadlineAt` has passed is recorded as `notStarted`. The
// plain run of a lone test (needsStandaloneRun) is not started when `deadlineAt`
// has passed as runNodeTest reaches it; one started in the moment after (its record
// folder is made first) is killed at once at the deadline, as any run is (runNodeTestFile),
// and named as killed. Its ending goes to foldNodeRuns as `standalone`: not
// started, killed, not able to start, or its exit code; only a plain run that
// exited 0 gives its TAP (`standaloneTap`).
// Exported for its test, with the spawn as a parameter (runNodeTestFile).
export async function runNodeTest({ repoRoot, pkg, testTimeoutMs, fileTimeoutMs, deadlineAt = Infinity, killGraceMs, spawnChild = spawn }) {
  const started = Date.now();
  const cwd = path.join(repoRoot, pkg.dir);
  const files = [];
  for (const file of pkg.testFiles) {
    if (Date.now() >= deadlineAt) {
      files.push({ file, exitCode: -1, tap: "", notStarted: true, detail: "[extension-suite-gate] not started: the gate's node:test deadline had passed" });
      continue;
    }
    const one = await runNodeTestFile({ cwd, file, testTimeoutMs, fileTimeoutMs, deadlineAt, killGraceMs, spawnChild });
    if (needsStandaloneRun(one)) {
      if (Date.now() >= deadlineAt) {
        one.standalone = { notStarted: true };
        one.detail = `${one.detail}\n--- node ${file} (plain run, not started)\n[extension-suite-gate] not started: the gate's node:test deadline had passed`;
      } else {
        const plain = await runNodeTestFile({ cwd, file, testTimeoutMs, fileTimeoutMs, deadlineAt, killGraceMs, spawnChild, standalone: true });
        one.standalone = { exitCode: plain.exitCode, timedOut: plain.timedOut === true, startFailed: plain.startFailed === true };
        if (plain.exitCode === 0) one.standaloneTap = plain.records;
        one.detail = `${one.detail}\n--- node ${file} (plain run, exit ${plain.exitCode}${plain.timedOut ? ", killed" : ""})\n${plain.detail}`;
      }
    }
    files.push(one);
  }
  const how = (f) => (f.notStarted ? ", not started" : f.timedOut ? ", killed" : "");
  return {
    ...foldNodeRuns(files),
    durationMs: Date.now() - started,
    detail: files.map((f) => `--- node --test ${f.file} (exit ${f.exitCode}${how(f)})\n${f.detail}`).join("\n"),
  };
}

// Run the node:test packages and add their results to the vitest results map,
// keyed by the same scope-qualified id. Exported for its test.
export async function runNodeSuites({ repoRoot, nodeRun, jobs, results, log = console.log, testTimeoutMs, fileTimeoutMs, deadlineAt = Infinity, killGraceMs }) {
  if (nodeRun.length === 0) return results;
  log(`\n[extension-suite-gate] running ${nodeRun.length} node:test suite(s) whose own CI skips them...\n`);
  const nodeResults = await pool(nodeRun, jobs, async (pkg) => {
    const res = await runNodeTest({ repoRoot, pkg, testTimeoutMs, fileTimeoutMs, deadlineAt, killGraceMs });
    log(
      `::group::${res.ok ? "PASS" : "FAIL"} ${pkg.id} [node:test] (${(res.durationMs / 1000).toFixed(1)}s, ` +
        `${res.executedFiles.length}/${pkg.testFiles.length} file(s))`,
    );
    log(fenceWorkflowCommands(res.detail).trimEnd());
    log("::endgroup::");
    return res;
  });
  for (const [id, res] of nodeResults) results.set(id, res);
  return results;
}

async function pool(items, limit, worker) {
  const out = new Map();
  let cursor = 0;
  const runners = Array.from({ length: Math.max(1, Math.min(limit, items.length)) }, async () => {
    for (;;) {
      const i = cursor++;
      if (i >= items.length) return;
      out.set(items[i].id, await worker(items[i]));
    }
  });
  await Promise.all(runners);
  return out;
}

// Companion test output is UNTRUSTED text. A suite that prints a line starting
// with `::` would otherwise be issuing real GitHub workflow commands from
// inside this gate's own log — forging an ::error::, closing the ::group:: that
// frames it, or setting an output. Neutering the leading marker keeps the
// printed manifest a statement made by THIS gate rather than by the code it
// runs.
export function fenceWorkflowCommands(text) {
  return String(text).replace(/^(\s*)::/gm, "$1\u2063::");
}

function unreadIfLine({ pack, file, job, value }) {
  const location = [pack, file, job].map((s) => JSON.stringify(s)).join(" ");
  let text;
  try {
    text = JSON.stringify(value);
  } catch {
    // YAML aliases can form cycles.
    text = "[cannot serialize value]";
  }
  const shown = text.length > 200 ? text.slice(0, 200) + "…" : text;
  return fenceWorkflowCommands(`  - ${location} if: not read ${shown}`.replace(/[\u2028\u2029]/g, " "));
}

export function printConformanceCallers(c, log = console.log) {
  if (c.total === 0) return;
  const judged = c.packs.length;
  const fulfilled = c.packs.filter((p) => p.gaps.length === 0).length;
  log(
    `\n[extension-suite-gate] CONFORMANCE CALLERS (cinatra#3828): ${c.total} pinned pack(s), ${fulfilled} fulfilled, ` +
      `${judged - fulfilled} missing a property, ${c.unreadable.length} unreadable.`,
  );
  for (const l of c.lines) log(l);
  log(`  per missing property, pinned packs / recorded: ${CALLER_GAPS.map((g) => `${g} ${c.totals[g]} / ${c.recorded?.[g] ?? "unreadable"}`).join(", ")}`);
  const cols = ["packs", "fulfilled", ...CALLER_GAPS, "unreadable"];
  log(`  ${"kind".padEnd(14)}${cols.map((h) => h.padStart(14)).join("")}`);
  for (const [kind, row] of Object.entries(c.counts)) log(`  ${kind.padEnd(14)}${cols.map((h) => String(row[h]).padStart(14)).join("")}`);
  for (const p of c.packs) {
    if (p.gaps.length === 0) continue;
    log(`  - ${p.id} [${p.kind ?? "no kind"}] @ ${String(p.sha).slice(0, 12)} — ${p.gaps.join(", ")}${p.reason ? ` (${p.reason})` : ""}`);
  }
  for (const u of c.unreadable) log(`  - ${u.id} — UNREADABLE: ${u.reason}`);
}

async function main() {
  const startedAt = Date.now();
  const repoRoot = process.cwd();
  const listOnly = process.argv.includes("--list");
  const jobs = Math.max(1, Number(process.env.EXTENSION_SUITE_JOBS || Math.min(4, os.availableParallelism?.() ?? 4)));

  const packages = discover(repoRoot);
  const { run, carved, stale, nodeRun } = planRun({ packages });

  console.log(
    `[extension-suite-gate] discovered ${packages.length} materialized package(s): ` +
      `${run.length} vitest suite(s) enforced, ${carved.length} carved out (at pin), ` +
      `${packages.filter((p) => p.runner === "other").length} non-vitest ` +
      `(${nodeRun.length} of them node:test suites run here because their own CI skips them), ` +
      `${packages.filter((p) => p.runner === "none").length} with no test files.`,
  );

  // The conformance caller rule reads git objects, core's commit dates and one list
  // file, never runs a suite, so it is judged here, before the suites, and reported with them.
  const callers = checkConformanceCallers({ packages, packRoot: repoRoot });

  let results = new Map();
  if (!listOnly) {
    const reportDir = fs.mkdtempSync(path.join(os.tmpdir(), "ext-suite-gate-"));
    const toRun = [...run, ...carved];
    console.log(`[extension-suite-gate] running ${toRun.length} suite(s), ${jobs} at a time...\n`);
    results = await pool(toRun, jobs, async (pkg) => {
      const res = await runVitest({ repoRoot, pkg, reportDir, slot: toRun.indexOf(pkg) });
      console.log(
        `::group::${res.ok ? "PASS" : "FAIL"} ${pkg.id} (${(res.durationMs / 1000).toFixed(1)}s, ` +
          `${res.executedFiles.length}/${pkg.testFiles.length} file(s))`,
      );
      console.log(fenceWorkflowCommands(res.detail).trimEnd());
      console.log("::endgroup::");
      return res;
    });
    fs.rmSync(reportDir, { recursive: true, force: true });
    installNodeRunCleanup();
    await runNodeSuites({ repoRoot, nodeRun, jobs, results, deadlineAt: startedAt + nodeGateDeadlineMs() });
  }

  console.log("\n[extension-suite-gate] MANIFEST (every materialized package; nothing here is silent)\n");
  console.log(renderManifest({ packages, results }));

  if (carved.length > 0) {
    console.log("\n[extension-suite-gate] CARVE-OUTS IN EFFECT (named, pinned, shape-bound, still run)");
    for (const p of carved) {
      console.log(`  - ${p.id} @ ${String(p.sha).slice(0, 12)} — tolerating exactly: ${fmtShape({ ...p.carveOut.expect, uncollected: p.carveOut.expect.uncollected ?? [] })}`);
      console.log(`      why:      ${p.carveOut.reason}`);
      console.log(`      upstream: ${p.carveOut.upstream}`);
      console.log(`      retires:  ${p.carveOut.retiresWhen}`);
    }
  }
  if (stale.length > 0) {
    console.log("\n[extension-suite-gate] LEDGER ENTRIES NO LONGER IN EFFECT (their packages are enforced)");
    for (const { carveOut, why } of stale) console.log(`  - ${carveOut.id}: ${why}`);
  }

  printConformanceCallers(callers);

  if (listOnly) return;

  const { findings, notices } = judge({ packages, results });
  findings.push(...callers.findings);
  const totalTests = [...results.values()].reduce((n, r) => n + (r.numTotalTests ?? 0), 0);
  const totalSecs = [...results.values()].reduce((n, r) => n + r.durationMs, 0) / 1000;
  console.log(
    `\n[extension-suite-gate] ${totalTests} test(s) across ${results.size} suite(s); ` +
      `${totalSecs.toFixed(1)}s of suite time at ${jobs}-way concurrency.`,
  );

  for (const n of notices) console.log(`::notice title=extension-suite-gate::${n.message}`);

  if (findings.length === 0) {
    console.log("[extension-suite-gate] OK — every enforced extension suite ran, complete and green.");
    return;
  }
  for (const f of findings) console.log(`::error title=extension-suite-gate::${f.message}`);
  console.log(`\n[extension-suite-gate] FAILED with ${findings.length} finding(s).`);
  process.exitCode = 1;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  await main();
}
