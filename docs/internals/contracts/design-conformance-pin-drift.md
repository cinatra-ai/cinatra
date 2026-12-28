# The design conformance pin-drift check (`design-pin-drift`)

The design-system source of truth decides how the app must look. This repo
proves it conforms by testing against **pinned** copies of the generated
conformance manifests — `tests/e2e/design/conformance-pins.json` and the
verbatim artifacts beside it under
`tests/e2e/design/conformance/manifests/`. The suite that consumes them is
documented in
[`tests/e2e/design/conformance/README.md`](../../../tests/e2e/design/conformance/README.md);
this page documents the gate that watches the pins themselves.

Until cinatra#3057 nothing told anyone when a published manifest no longer
matched its pin. The functional-acceptance suite carried an `UPSTREAM DRIFT`
assertion, but it was skipped for `source: "repo"` (all five at the time),
and its workflow runs only on a path-filtered `pull_request` and never on
`main`. So the assertion had never run once, and all five published manifests
had moved away from their pins with no check saying a word.

This job does not move a pin and does not decide whether one should move. **It
refuses silence.**

- checker: [`scripts/ci/design-pin-drift.mjs`](../../../scripts/ci/design-pin-drift.mjs)
- path map: [`scripts/ci/design-pin-drift.paths.json`](../../../scripts/ci/design-pin-drift.paths.json)
- job step: `design-pin-drift` in [`.github/workflows/gates.yml`](../../../.github/workflows/gates.yml)
- unit suite: `scripts/ci/__tests__/design-pin-drift.test.mjs` (root Vitest suite)

## What the job checks

For every entry in `conformance-pins.json` the checker fetches
`publishedBaseUrl + file` and classifies the result as **exactly one** of:

| Outcome | Meaning |
| --- | --- |
| `http-failure` | a network error, or a non-2xx status |
| `invalid-json` | the body does not parse as JSON (an HTML error page, for instance) |
| `schema-failure` | the object lacks a valid `sha256:<64 lowercase hex>` content hash or a supported shape (1.0.0 without a pack, 1.1.0 with a kebab-case pack id) |
| `drift` | neither the pin nor its temporary predecessor matches both hashes |
| `match` | both hashes agree with one permitted pair for this id |

During the default-theme rollout, [conformance-predecessors.json](../../../tests/e2e/design/conformance-predecessors.json)
records the previous byte and spec hashes for each pin. The checker tries the
pin first and names any predecessor matches in a notice. A missing file
disables this fallback. Invalid JSON, unknown ids or keys, and malformed
hash pairs stop the gate with exit `2`. Local integrity still checks the pin alone.

It prints a per-pin table (id, file, pinned and published hashes, outcome) and,
for every non-`match` pin, a block naming the pin id, the manifest file, the
published URL, both hash pairs, the outcome and the rule below.

**That is all it prints.** A hash mismatch proves *different*, not *behind*, and
that is the only thing a public gate can honestly say — which is also why the
pin file carries no provenance field for it to read one from. The checker
therefore also runs a **structural check** on the pin file and refuses:

- a pin entry with any key other than `id`, `file`, `source`, `manifestSha256`,
  `specContentHash` — so a `$specCommit`-style note (or a structured
  replacement for one) cannot come back;
- a `manifestSha256` that is not lowercase 64-hex, or a `specContentHash` that
  is not lowercase `sha256:<64 hex>`;
- a duplicate id, an unknown `source`, or a map that does not cover every pin.

Those refusals exit `2` (the gate could not run honestly), distinct from the
`1` a drift produces.

## The trigger rule

`scripts/ci/design-pin-drift.paths.json` maps each pin id to the repository
paths that **consume** that manifest: its committed copy, the drivers that
answer what it declares (`tests/e2e/design/conformance/contract.ts`, one shared
file), and the harness mounts that render its surfaces. The gate's unit suite
refuses a mapped path that no longer exists, so the map cannot rot quietly.

- **`pull_request`, `merge_group`, a push to any other branch** — red only for
  the non-`match` pins whose mapped paths this diff touched. Every other
  non-`match` outcome is a warning annotation and the job exits `0`. So an
  unrelated PR is never blocked by a manifest change it does not adopt.
- **A diff that touches `conformance-pins.json`** touches the ids whose **entry**
  changed, not all five — otherwise a PR that fixes one pin would be red for
  the four drifts it did not touch. When the changed entries cannot be
  determined (no diff base to compare against), every id counts: fail-closed.
- **A diff that touches the map** touches the ids whose **entry** changed, on the
  same granularity and for the same reason; it touches every id when it moves
  `globalPaths` or the set of pin ids, which decide what the gate reads rather
  than what one pin adopts.
- **A diff that touches the shared driver file** touches the ids whose **driver
  block** changed. The paragraph below states how a block is attributed.
- **A diff touching the checker, workflow or predecessor file** touches every id. Those
  change what the gate itself decides, so after such a change no pin's silence is
  trustworthy.
- **A push to `main` or a `workflow_dispatch`** is red on **any** non-`match`
  outcome, touched or not. This is the run that makes a drift impossible to
  ignore.
- **The diff base** is the pull request's base branch, and for a merge group the
  event's own `base_sha` — `origin/main` can move under a queued group, which
  would make the touched set over- or under-report.
- **A diff base that does not resolve** (a fetch-depth misconfiguration) counts
  every pin as touched. The sibling ratchet steps in `gates.yml` fall back to
  `HEAD` there, which self-compares to an empty diff; for this check that is the
  fail-OPEN direction — an empty diff adopts no pin and every drift would
  degrade to a warning — so it over-reports instead.

### How a shared file is attributed

Three files are listed under every pin — the pin file, the map, and the shared
driver file `tests/e2e/design/conformance/contract.ts` — so a whole-file rule on
any of them reads a one-line edit as every pin, and an adoption goes red on every
other pin that drifts (cinatra#3421: two adoptions red each other, and a seed-helper
edit red all four drifts). Each is attributed by the part of it that changed
instead. **The pin file and the map** by the *entry*: the pins whose entry differs
between the diff base and the head. **The driver file** by the *driver block*,
stated by the file's own structure — a block is one top-level declaration (the
exported driver constants per drawing, and the helpers beside them), running from
its declaration, with the comment written directly above it, to the line before the
next declaration; `SURFACE_DRIVERS` binds a manifest surface id to the block that
drives it, and each pin's manifest declares the surface ids that pin owns. A
changed line therefore answers in exactly one of three ways: a block the table
binds to pinned surfaces attributes to **those pins**; a block the table reaches
only through a computed entry (a family factory spread over a fixture list, whose
surface ids the file cannot name without running it), together with the table's own
braces and comments, attributes to **every pin** — fail-closed; and a block the
table never names — a shared helper such as the seed helper, the imports, the
preamble — attributes to **no pin**. Both sides of the cut are read: a deleted or rebound line
exists only in the base file, so the base text is attributed by the removed line
range and the head text by the added one, and the answer is the union — a
head-only reader would credit a deletion to whatever closed over the gap and
never ask the pin that owned it. Every base-side read names the same merge base
the three-dot path diff already uses, so an entry the target branch moved after
the cut is never read as this branch's adoption. Everything unreadable stays
fail-closed: no diff base, an unparseable file, a declaration this reader cannot
see as a block boundary, diff output carrying no line range, or a
surface-to-driver table the checker cannot find is every id, exactly as a
pin-file edit with no base already was. The rule
"a pin moves only with its adoption" is untouched by this: it changes who is asked,
never what.

## Who moves a pin

> A pin moves only in an implementation or explicit reconciliation issue/PR
> that validates the new published contract and updates the required drivers,
> harness mounts and proofs together with it.

The gate prints that rule with every red. Moving a pin stays the job of the
issue that **adopts** the change; this job only makes the difference visible.

## Why a hash-only re-pin is refused

Editing two hashes makes this check green and proves nothing. Two different
things can hide behind a moved hash, and they cost different amounts:

- **The manifest declares something new.** It added a surface, retired one, or
  redrew an existing one into different actions and states. A driver has to
  answer each of those, and the functional-acceptance suite is red for a
  declared surface with no driver and no allowlist entry while `allowlist.json`
  is a **shrink-only** ratchet that may not gain entries. A blind re-pin does
  not quietly pass here; it turns that suite red instead, one layer further in.
- **The manifest declares exactly what it declared before**, and only the
  embedded spec-content hash moved — the spec source changed under an unchanged
  drawing. Three of the five drifts the reconciliation below adopted were this
  case, and the functional-acceptance suite would have stayed green through a
  blind re-pin of them.
  Nothing downstream catches it, which is precisely why the hashes are compared
  here and why a re-pin is still an adoption: the claim "this repo verified
  against THAT artifact" stops being true the moment the hash is edited without
  someone checking what moved.

Replacing the committed artifact and both hashes is the *first* step of an
adoption, never the whole of it.

## Rollout state

**Required.** cinatra#3057 landed in two parts:

- **(a) the job.** The job runs on every pull request, on `merge_group`, on
  every push to `main` and on dispatch — its own job, not a step in `gates`,
  because `gates` is a required context and a red here had to be visible
  without blocking anything until (b) landed. The first `main` run came back
  red with five drifts, all five of which the reconciliation record below
  has since adopted.
- **(b) the requirement.** `design-pin-drift` is now listed in
  `.github/branch-protections.json`'s required contexts, and mirrored in
  `scripts/ci/merge-group-coverage-guard.mjs`. That file is a declaration: the
  live protection changes when it is re-applied with the `gh api -X PUT`
  command at the top of it, which happens once this merges. From then on: a
  pull request touching
  none of the mapped paths in `scripts/ci/design-pin-drift.paths.json` stays
  green (a warning annotation, exit `0`); a pull request touching a drifted
  pin's mapped paths goes red until that pin is adopted. cinatra#3057 closes
  with this PR.

## Known drifts

**One, adopted on 2026-09-18 — and this round was NOT a hashes-only re-pin.**
`app-extensions` drifted a fourth time and the `design-pin-drift` job was red on
the default branch until the 2026-09-18 adoption below took it: four pins read
`match` and that one read `drift`. Unlike the three rounds before it, the cause
was not a spec source that moved under an unchanged drawing. The published body
declares **sixteen** surfaces where the pinned one declared thirteen: the
thirteen are field-for-field identical and three are new —
`upload-extension-screen`, `upload-github-form` and
`upload-resolved-install-panel`, section VIII of the drawing, the Upload
Extension screen. That is the class this page's own rule names, so the pin moved
together with the drivers, the harness mounts and the stable-id contract that
answer those surfaces; a hashes-only re-pin would have been refused. With that
adoption all five pins read `match` against the published manifests, including
on the `push`-to-`main` arm that is red on any non-`match` outcome.

**Then one more, reconciled on 2026-09-26 — hashes-only again.** The design
source changed the wording of the `app-extensions` drawing for cinatra#3683 (its
text and version, no drawn example) and republished the manifest, so
`app-extensions` drifted a fifth time and the `design-pin-drift` job was red on
the default branch: four pins read `match` and that one read `drift`. Compared as
parsed JSON with the pinned body, `schemaVersion`, `spec` and all sixteen
surfaces are unchanged and `contentHash` alone moved — the class the 2026-09-13
and 2026-09-17 rounds already recorded. The 2026-09-26 reconciliation below
re-pinned it, and all five pins read `match` again, on both arms.

**Then one more the same day, reconciled on 2026-09-26 in a second round —
hashes-only.** The design source added one sentence to the Breadcrumb section of
the components drawing for cinatra#3693 (its text and version, no drawn example)
and republished the manifest, so `app-components` drifted and the
`design-pin-drift` job would have gone red on the next push to the default
branch: four pins read `match` and that one read `drift`. Compared as parsed JSON
with the pinned body, `schemaVersion`, `spec` and all three surfaces are
unchanged and `contentHash` alone moved. The second 2026-09-26 reconciliation
below re-pinned it hashes-only, and all five pins read `match` again, on both
arms.

**Then one more, reconciled on 2026-10-01 — hashes-only.** The design source
reworded section VIII of the Extensions drawing for cinatra#3897 (its text and
version, no drawn example) and republished the manifest, so `app-extensions`
drifted and the `design-pin-drift` job was red on the default branch: four pins
read `match` and that one read `drift`. Compared as parsed JSON with the pinned
body, `schemaVersion`, `spec` and all sixteen surfaces are unchanged and
`contentHash` alone moved. The 2026-10-01 reconciliation below re-pinned it, and
all five pins read `match` again, on both arms.

**Then three more on 2026-10-02 — one reconciled hashes-only, two awaiting
their drivers.** The design source changed one sentence of the application
drawing and republished the manifest, so `app` drifted and the
`design-pin-drift` job was red on the default branch. Compared as parsed JSON
with the pinned body, `schemaVersion`, `spec` and all six surfaces are unchanged
and `contentHash` alone moved. The 2026-10-02 reconciliation below re-pinned it
for cinatra#3930. `app-components` and `app-extensions` republished the same day
with one new surface each — `toast` and `agent-assignment-skills` — which is the
class this page's rule names: those two pins move only together with the
drivers, harness mounts and stable-id contract that answer those surfaces, and
until then the `push`-to-`main` arm stays red on those two.

**Then two on 2026-10-23 — one reconciled hashes-only, one awaiting its
drivers.** The design source republished the connectors manifest with the
docs#242 merge, so `app-connectors` drifted and the `design-pin-drift` job was
red on the default branch. Compared as parsed JSON with the pinned body,
`schemaVersion`, `spec` and all eleven surfaces are unchanged and `contentHash`
alone moved. The 2026-10-23 reconciliation below re-pinned it hashes-only.
Read on 2026-10-23 against main's pin `e4da7a2b…`, `app-components` drifted at
the same time, with new surfaces
(`scheduling-step-quarterly` and `scheduling-step-yearly` among them), which is
the class this page's rule names: that pin moves only together with the
drivers, harness mounts and stable-id contract that answer those surfaces, and
on main the `push`-to-`main` arm stayed red on that one pin. The 2026-10-22
reconciliation below, in this same change, adopts it (`cbb8e3ac…`) with the
drivers of its four new surfaces.

Nine adoptions got them there and all nine are recorded below: the 2026-09-10
adoption of `app-connectors`, whose published body redeclares the manifest
(three sharing surfaces gained) and therefore moves with the drivers and harness
mounts that answer those surfaces — it landed with cinatra#3374 — the 2026-09-12
hashes-only re-pin of `app`, `app-components` and `app-extensions`, the
2026-09-13 and 2026-09-17 hashes-only re-pins of `app-extensions` alone, each
after the design source republished its spec under a byte-identical drawing, and
the 2026-09-18 adoption of `app-extensions` with its three new surfaces,
the 2026-09-26 hashes-only re-pin of `app-extensions` after the wording change,
the second 2026-09-26 hashes-only re-pin of `app-components` after the
Breadcrumb sentence, the 2026-10-01 hashes-only re-pin of `app-extensions`
after the section VIII rewording, and the 2026-10-02 hashes-only re-pin of
`app` after the one-sentence change of the application drawing.
`app-notifications` has not moved since 2026-08-30.

A published manifest can republish more than once under one drawing, and
`app-extensions` did three times: the 2026-09-12 round adopted its
republication, the 2026-09-13 round below adopted the next one, and the
2026-09-17 round the one after that. The fourth round is a different thing
altogether — the drawing itself gained a section. Each round keeps its own
frozen pair — the bodies it adopted and the bodies it superseded — so no record
has to be rewritten for another to be true.

The bodies a pin named before an adoption are kept as the checker's own drift
input (see `superseded-pins-2026-08-28/`, `superseded-pins-2026-09-12/`,
`superseded-pins-2026-09-13/`, `superseded-pins-2026-09-17/`,
`superseded-pins-2026-09-18/`, `superseded-pins-2026-09-26/`,
`superseded-pins-2026-09-26-r2/`, `superseded-pins-2026-10-01/` and
`superseded-pins-2026-10-02/` beside the
frozen published ones, and every row a later frozen fetch superseded), because
a gate whose drift path has no input is a gate whose drift path is untested.

**Then one more, adopted on 2026-10-22 — NOT hashes-only.** `app-components`
republished with the recurrence selectors of the scheduling step drawn (every
quarter, every year, and a configured monthly and quarterly schedule), and the
`push`-to-`main` arm was red on that pin: four pins read `match` and that one
read `drift`. The body declares thirty-seven surfaces where the pin declared
thirty-three; the thirty-three are field-for-field identical and four are new.
The 2026-10-22 reconciliation below adopted it with the drivers of the four
surfaces. In CI on `e205e8a2`, the `design-pin-drift` job (job 120090738176,
2026-10-22 21:09:57Z to 21:10:16Z) read all five pins `match` against the
bodies published then. The docs#242 merge (2026-10-22 22:44:11Z) then
republished the connectors manifest, and the 2026-10-23 reconciliation below
re-pins `app-connectors` to it.

## Reconciliation record

Measured 2026-08-28 and adopted on 2026-08-30, after re-fetching each published
manifest and confirming it was byte-identical to the frozen 2026-08-28 capture
under
`scripts/ci/__tests__/__fixtures__/design-pin-drift/published-2026-08-28/`.
Every row's committed artifact under
`tests/e2e/design/conformance/manifests/` is the verbatim published body; both
hashes in `conformance-pins.json` were re-derived from it, never typed.

| Pin | Was | What the adoption changed | Cost |
| --- | --- | --- | --- |
| `app` | `drift` | one surface gained: `sidebar-assistants-entry` (`open-assistants -> assistants`) | driver + harness mount + test-id contract row |
| `app-components` | `drift` | `scheduling-trigger-tab` retired; `scheduling-step-configured` and `breadcrumb-entity-resolution` gained | one driver retired, two added, two harness mounts, two test-id contract rows |
| `app-extensions` | `drift` | **hashes only** — byte-identical surface declarations | re-pin |
| `app-connectors` | `drift` | **hashes only** — byte-identical surfaces | re-pin |
| `app-notifications` | `drift` | **hashes only** — byte-identical surfaces | re-pin |

The two redeclaring adoptions are the ones the "who moves a pin" rule is
written for, and neither needed product work — both name mechanisms this
repository already ships:

1. **`sidebar-assistants-entry`** is the §IX Assistants nav entry, shipped in
   `src/components/app-sidebar.tsx` with the exact
   `data-conformance-id` / `data-action` literals the surface declares, and
   already asserted at the source by
   `src/components/__tests__/sidebar-assistants-conformance.test.ts`. What was
   missing was a mount that exercises its ACTION to the declared outcome; the
   adoption adds one.
2. **`scheduling-step-configured`** replaces `scheduling-trigger-tab`, and the
   retirement happened **with** the adoption, in one commit, exactly as this
   page required — the driver and harness mount for the retired surface were
   left untouched until the manifest that retires it was pinned. The redraw
   follows the product: the Trigger tab's `cancel`/`release` pair is gone
   because **Run now** was withdrawn with its whole action path, and the two
   surviving operations are the configured schedule step's `Save changes`
   (`save-schedule-changes`, settling to "Saved — the trigger is re-armed on
   these rows" = `rearmed`) and `Cancel schedule`
   (`cancel-trigger-schedule` = `stopped`), both drawn by
   `packages/agents/src/schedule-proposal-card.tsx`.
3. **`breadcrumb-entity-resolution`** is the crumb-contributions resolution
   road: `src/lib/breadcrumb-contributions.ts` (publish / select / clear),
   `src/lib/breadcrumb-trail.ts` (`buildBreadcrumbTrail`, and the
   `idSegmentPlaceholder` floor rule that is exactly the manifest's
   `crumb-placeholder <- entity.id` binding), and the negative surfaces'
   `CrumbContributionsClear`, which is exactly `visit-unauthorized ->
   resolved-names-cleared`. Its mount DRIVES that road rather than modelling
   it: the fields, the action and the state all run through the real modules.

An earlier reading of this page recorded `scheduling-step-configured` as
declaring "actions with no counterpart to drive until the schedule step itself
draws them", and `breadcrumb-entity-resolution` as having no counterpart at
all. Both readings were wrong at the time they were written, and the
reconciliation says so rather than carrying them forward: the schedule card had
already landed, and the breadcrumb road had shipped well before that. Neither
pin needed to be deferred, and none was.

`allowlist.json` gained nothing — it is shrink-only and did not move. Every
surface in every adopted manifest has a driver.

### 2026-09-10 — `app-connectors` (cinatra#3374, unblocking cinatra#3372)

Adopted the published `app-connectors` manifest fetched from the pin file's
`publishedBaseUrl` on 2026-09-10 (HTTP 200, 4821 bytes,
`2b98802f27fb…`), byte-identical on a second fetch. The committed artifact
under `tests/e2e/design/conformance/manifests/app-connectors.json` is that
response verbatim and both hashes in `conformance-pins.json` were re-derived
from it, never typed. The four other pins were not touched.

| Pin | Was | What the adoption changed | Cost |
| --- | --- | --- | --- |
| `app-connectors` | `drift` | three surfaces gained: `connector-sharing`, `connector-sharing-rollup`, `connector-sharing-locked`; the eight surfaces the pin already declared are byte-identical; the embedded spec-content hash moved with them | one driver each, written against the host code cinatra#3374 lands; `allowlist.json` unchanged |

What moved, surface by surface:

- **`connector-sharing`** declares four field bindings (`name <- connection.connectionId`, `url <- connection.connectorKey`, `access <- policy.runListVisibility`, `co-owners <- connection.coOwners`), four actions (`select-scope -> scopes-selected`, `search-people -> people-listed`, `remove-co-owner -> co-owner-removed`, `save-access -> access-saved`) and the `loading` state.
- **`connector-sharing-rollup`** and **`connector-sharing-locked`** declare no field, action or state of their own.
- The eight surfaces already pinned — `connector-connection-filter`, `connector-grid`, `connector-install-cta`, `connector-empty-panel`, `connector-setup`, `connector-multi-setup`, `connector-connections`, `connector-config-tab` — are unchanged, declaration for declaration. Their part of this move is spec-content-only: the spec source changed under an unchanged drawing.

**The drivers land with this adoption.** A driver reads the host code the
surface is drawn by, and when the adoption was first prepared none of the three
gained surfaces had any — which is why that pull request stopped at the record
rather than buying a green with an allowlist entry the ratchet forbids.
cinatra#3374 draws them: the setup page's fixed second tab, Sharing, and the
per-connection panels beneath it. So each of the three now has a driver in
`tests/e2e/design/conformance/contract.ts`, mounted on the harness by
`src/app/design-fixtures/conformance/connector-sharing-fixture.tsx`,
`allowlist.json` gains nothing (it is shrink-only), and this pin reads `match`.

**The issue that owns those three surfaces is cinatra#3374**, which draws the
Sharing tab and adopts this pin as part of the same change, per the rule above:
a pin moves in the issue that validates the new contract and updates the
drivers, harness mounts and proofs together with it.

The response body is frozen beside the checker's other fixtures under
`scripts/ci/__tests__/__fixtures__/design-pin-drift/published-2026-09-10/` with
its own receipt. A frozen fetch is written FORWARD, never over an earlier one:
the 2026-08-28 rows still describe the fetch of that day, and the unit suite
resolves a pin's adopted body from the newest directory that carries its file,
so the `app-connectors` body of 2026-08-28 is a drift input now.

## Reconciliation record — 2026-09-12

Measured 2026-09-12 against the manifests published under `publishedBaseUrl`.
Each published body was fetched into a scratch directory outside the tree and
its `surfaces` array compared, as parsed JSON, with the committed copy under
`tests/e2e/design/conformance/manifests/`: for `app`, `app-components` and
`app-extensions` the declarations are byte-identical and only the embedded
`contentHash` moved — the second of the two cases "why a hash-only re-pin is
refused" names, the one nothing downstream catches. The committed artifact of
each of those three rows is now the verbatim published body, and both hashes in
`conformance-pins.json` were re-derived from it through the checker's own
functions, never typed. `app-connectors` keeps the artifact and the hashes it
had.

| Pin | Was | What the adoption changed | Cost |
| --- | --- | --- | --- |
| `app` | `drift` | **hashes only** — byte-identical surface declarations | re-pin |
| `app-components` | `drift` | **hashes only** — byte-identical surface declarations | re-pin |
| `app-extensions` | `drift` | **hashes only** — byte-identical surface declarations | re-pin |
| `app-connectors` | `drift` | three surfaces gained (`connector-sharing`, `connector-sharing-locked`, `connector-sharing-rollup`) — adopted with its drivers by the pull request of #3374 | not this diff |
| `app-notifications` | `match` | nothing — the published body is still the pinned artifact | none |

`app-connectors` is the one pin this reconciliation does not adopt: its
published body redeclares the manifest, so it takes the drivers and harness
mounts with it and is adopted where those live — landed with cinatra#3374, the
2026-09-10 record above, which pins the same body this capture froze. Until it
landed, the `push`-to-`main` arm — red on any non-`match` outcome — reported
that single drift; the four other pins read `match` on both arms.

## Reconciliation record — 2026-09-13

Measured 2026-09-13 against the manifests published under `publishedBaseUrl`.
`app-extensions` republished a second time: its body was fetched into a scratch
directory outside the tree and compared, as parsed JSON, with the committed copy
under `tests/e2e/design/conformance/manifests/`. `schemaVersion`, `spec` and the
whole `surfaces` array — thirteen surfaces, the same ids in the same order,
field-for-field identical — are unchanged; `contentHash` alone moved. That is
again the second of the two cases "why a hash-only re-pin is refused" names, the
one nothing downstream catches: the spec source changed under an unchanged
drawing. The committed artifact of that row is now the verbatim published body,
and both hashes in `conformance-pins.json` were re-derived from it through the
checker's own functions, never typed. No other pin moved.

| Pin | Was | What the adoption changed | Cost |
| --- | --- | --- | --- |
| `app` | `match` | nothing — the published body is still the pinned artifact | none |
| `app-components` | `match` | nothing — the published body is still the pinned artifact | none |
| `app-extensions` | `drift` | **hashes only** — byte-identical surface declarations (13 surfaces) | re-pin |
| `app-connectors` | `drift` | three surfaces gained (`connector-sharing`, `connector-sharing-locked`, `connector-sharing-rollup`) — adopted with its drivers by the pull request of #3374 | not this diff |
| `app-notifications` | `match` | nothing — the published body is still the pinned artifact | none |

`app-connectors` is again the one pin this reconciliation does not adopt, for
the reason the record above already gives, and its published body has not moved
since that round measured it. Until the adoption that owns it lands, the
`push`-to-`main` arm reports that single drift; the four other pins read `match`
on both arms.

## Reconciliation record — 2026-09-17

Measured 2026-09-17 against the manifests published under `publishedBaseUrl`.
All five bodies were fetched into a scratch directory outside the tree and
frozen under
`scripts/ci/__tests__/__fixtures__/design-pin-drift/published-2026-09-17/`
beside the receipt that records each one's url, HTTP status, byte length and
hash. Four came back byte-identical to the artifacts their pins already named;
`app-extensions` republished a third time and was compared, as parsed JSON,
with the committed copy under `tests/e2e/design/conformance/manifests/`.
`schemaVersion`, `spec` and the whole `surfaces` array — thirteen surfaces, the
same ids in the same order, field-for-field identical — are unchanged;
`contentHash` alone moved. That is again the second of the two cases "why a
hash-only re-pin is refused" names, the one nothing downstream catches: the
spec source changed under an unchanged drawing. The committed artifact of that
row is now the verbatim published body, and both hashes in
`conformance-pins.json` were re-derived from it on the branch — the manifest
hash over the file's bytes, the spec-content hash read back out of the adopted
body's own `contentHash` field — never typed. No other pin moved.

| Pin | Was | What the adoption changed | Cost |
| --- | --- | --- | --- |
| `app` | `match` | nothing — the published body is still the pinned artifact | none |
| `app-components` | `match` | nothing — the published body is still the pinned artifact | none |
| `app-extensions` | `drift` | **hashes only** — byte-identical surface declarations (13 surfaces) | re-pin |
| `app-connectors` | `match` | nothing — the published body is still the pinned artifact | none |
| `app-notifications` | `match` | nothing — the published body is still the pinned artifact | none |

Unlike the two rounds above, this one leaves no pin outstanding: `app-connectors`
has read `match` since cinatra#3374 landed its drivers and harness mounts, so
after this adoption the `push`-to-`main` arm — red on any non-`match` outcome —
is green on all five. The body `app-extensions` named before this round is
frozen as the round's own drift input under `superseded-pins-2026-09-17/`, with
the provenance receipt that names the commit its bytes were read from.

## Reconciliation record — 2026-09-18

Measured 2026-09-18 against the manifests published under `publishedBaseUrl`.
The `app-extensions` body was fetched into a scratch directory outside every
repository tree with one anonymous `curl -sS`, and both hashes were derived from
those bytes on the branch — the manifest hash over the file's own bytes, the
spec-content hash read back out of the adopted body's own `contentHash` field —
never typed. The other four answered this round's fetch byte-identical to the
artifacts their pins already named. All five are frozen under
`scripts/ci/__tests__/__fixtures__/design-pin-drift/published-2026-09-18/` beside
the receipt that records each one's url, HTTP status, byte length, hash,
schemaVersion and embedded content hash.

**This round is the first `app-extensions` adoption that is not hashes-only.**
Compared as parsed JSON with the committed copy under
`tests/e2e/design/conformance/manifests/`, `schemaVersion` and `spec` are
unchanged and every one of the thirteen pinned surfaces is field-for-field
identical — but the published body declares **three more**:
`upload-extension-screen`, `upload-github-form` and
`upload-resolved-install-panel`, between them three fields, five actions and two
`loading` states. They are section VIII of the drawing, the Upload Extension
screen, whose product screens shipped with cinatra#3204. So the rule at the top
of this page applies in its own words — a pin moves only in a change that
validates the new published contract and updates the required drivers, harness
mounts and proofs together with it — and this adoption lands the three drivers
(`tests/e2e/design/conformance/contract.ts`), the three harness mounts
(`src/app/design-fixtures/conformance/upload-extension-fixtures.tsx`) and the
three stable-id contract entries in the same change as the pin.
`tests/e2e/design/conformance/allowlist.json` is untouched: with a driver for
each of the three the unmapped-surface red is unreachable, so there is no
exemption to create, and the shrink-only ratchet reads `0 added/widened`.

| Pin | Was | What the adoption changed | Cost |
| --- | --- | --- | --- |
| `app` | `match` | nothing — the published body is still the pinned artifact | none |
| `app-components` | `match` | nothing — the published body is still the pinned artifact | none |
| `app-extensions` | `drift` | **three surfaces gained** (13 to 16; the thirteen field-for-field identical) | re-pin + drivers, harness mounts and stable ids |
| `app-connectors` | `match` | nothing — the published body is still the pinned artifact | none |
| `app-notifications` | `match` | nothing — the published body is still the pinned artifact | none |

Like the round before it this one leaves no pin outstanding: after the adoption
the `push`-to-`main` arm — red on any non-`match` outcome — is green on all
five. The body `app-extensions` named before this round is frozen as the round's
own drift input under `superseded-pins-2026-09-18/`, with the provenance receipt
that names the commit its bytes were read from, and the checker's own suite
asserts both halves of the finding: that the superseded body still classifies as
`drift` in both hashes, and that the body adopted in its place adds exactly
those three surfaces and redraws none of the thirteen.

## Reconciliation record — 2026-09-26

Measured 2026-09-26 against the manifests published under `publishedBaseUrl`.
All five bodies were fetched with one anonymous `curl -sS` each into a scratch
directory outside every repository tree and frozen under
`scripts/ci/__tests__/__fixtures__/design-pin-drift/published-2026-09-26/`
beside the receipt that records each one's url, HTTP status, byte length, hash,
schemaVersion and embedded content hash. Four came back byte-identical to the
artifacts their pins already named. `app-extensions` had republished after the
design source changed the wording of its drawing for cinatra#3683 — its text
and version, no drawn example — and was compared, as parsed JSON, with the
committed copy under `tests/e2e/design/conformance/manifests/`. `schemaVersion`,
`spec` and the whole `surfaces` array — sixteen surfaces, the same ids in the
same order, field-for-field identical — are unchanged; `contentHash` alone moved,
the one line in which the two bodies differ. That is again the second of the two
cases "why a hash-only re-pin is refused" names, the one nothing downstream
catches: the spec source changed under an unchanged drawing. The committed
artifact of that row is now the verbatim published body, and both hashes in
`conformance-pins.json` were re-derived from it on the branch — the manifest
hash over the file's bytes with the checker's own `sha256Hex`, the spec-content
hash read back out of the adopted body's own `contentHash` field — never typed.
No other pin moved.

| Pin | Was | What the adoption changed | Cost |
| --- | --- | --- | --- |
| `app` | `match` | nothing — the published body is still the pinned artifact | none |
| `app-components` | `match` | nothing — the published body is still the pinned artifact | none |
| `app-extensions` | `drift` | **hashes only** — byte-identical surface declarations (16 surfaces) | re-pin |
| `app-connectors` | `match` | nothing — the published body is still the pinned artifact | none |
| `app-notifications` | `match` | nothing — the published body is still the pinned artifact | none |

Because no surface was added, retired or redrawn, no driver, harness mount or
stable-id entry moves with this pin, and
`tests/e2e/design/conformance/allowlist.json` is untouched. Like the two rounds
before it this one leaves no pin outstanding: after the reconciliation the
`push`-to-`main` arm — red on any non-`match` outcome — is green on all five.
The body `app-extensions` named before this round, which is the body the
2026-09-18 adoption took, is frozen as the round's own drift input under
`superseded-pins-2026-09-26/`, with the provenance receipt that names the commit
its bytes were read from, and the checker's own suite asserts both halves of the
finding: that the superseded body still classifies as `drift` in both hashes,
and that the body adopted in its place declares the same sixteen surfaces.

## Reconciliation record — 2026-09-26, second round

Measured 2026-09-26, after the round above, against the manifests published
under `publishedBaseUrl`. All five bodies were fetched again with one anonymous
`curl -sS` each into a scratch directory outside every repository tree and
frozen under
`scripts/ci/__tests__/__fixtures__/design-pin-drift/published-2026-09-26-r2/`
beside the receipt that records each one's url, HTTP status, byte length, hash,
schemaVersion and embedded content hash. The `-r2` suffix names the second round
of that date: the first round's frozen pair is never rewritten, and the
receipt's `fetchedAt` is the plain date. Four came back byte-identical to the
artifacts their pins already named. `app-components` had republished after the
design source added one sentence to the Breadcrumb section of the components
drawing for cinatra#3693 — its text and version, no drawn example — and was
compared, as parsed JSON, with the committed copy under
`tests/e2e/design/conformance/manifests/`. `schemaVersion`, `spec` and the whole
`surfaces` array — three surfaces, the same ids in the same order,
field-for-field identical — are unchanged; `contentHash` alone moved, the one
line in which the two bodies differ. That is again the second of the two cases
"why a hash-only re-pin is refused" names: the spec source changed under an
unchanged drawing. The committed artifact of that row is now the verbatim
published body, and both hashes in `conformance-pins.json` were re-derived from
it on the branch — the manifest hash over the file's bytes with the checker's
own `sha256Hex`, the spec-content hash read back out of the adopted body's own
`contentHash` field — never typed. No other pin moved.

| Pin | Was | What the adoption changed | Cost |
| --- | --- | --- | --- |
| `app` | `match` | nothing — the published body is still the pinned artifact | none |
| `app-components` | `drift` | **hashes only** — byte-identical surface declarations (3 surfaces) | re-pin |
| `app-extensions` | `match` | nothing — the published body is still the pinned artifact | none |
| `app-connectors` | `match` | nothing — the published body is still the pinned artifact | none |
| `app-notifications` | `match` | nothing — the published body is still the pinned artifact | none |

Because no surface was added, retired or redrawn, no driver, harness mount or
stable-id entry moves with this pin, and
`tests/e2e/design/conformance/allowlist.json` is untouched. The same
republication also moved `app-artifact-review`, which is not a pin: it is a
staged manifest this gate does not read, recorded with its own hashes in the
staging test beside the conformance manifests, and it joins the pin gate only
with the adoption that covers every one of its surfaces. After this
reconciliation the `push`-to-`main` arm — red on any non-`match` outcome — is
green on all five. The body `app-components` named before this round, which is
the body the 2026-09-12 reconciliation took, is frozen as the round's own drift
input under `superseded-pins-2026-09-26-r2/`, with the provenance receipt that
names the commit its bytes were read from, and the checker's own suite asserts
both halves of the finding: that the superseded body still classifies as
`drift` in both hashes, and that the body adopted in its place declares the same
three surfaces.

## Reconciliation record — 2026-10-01

Measured 2026-10-01 against the manifests published under `publishedBaseUrl`.
All five bodies were fetched with one anonymous `curl -sS` each into a scratch
directory outside every repository tree and frozen under
`scripts/ci/__tests__/__fixtures__/design-pin-drift/published-2026-10-01/`
beside the receipt that records each one's url, HTTP status, byte length, hash,
schemaVersion and embedded content hash. Four came back byte-identical to the
artifacts their pins already named. `app-extensions` had republished after the
design source reworded section VIII of the Extensions drawing for cinatra#3897 —
its text and version, no drawn example — and was compared, as parsed JSON, with
the committed copy under `tests/e2e/design/conformance/manifests/`.
`schemaVersion`, `spec` and the whole `surfaces` array — sixteen surfaces, the
same ids in the same order, field-for-field identical — are unchanged;
`contentHash` alone moved, the one line in which the two bodies differ. That is
again the second of the two cases "why a hash-only re-pin is refused" names: the
spec source changed under an unchanged drawing. The committed artifact of that
row is now the verbatim published body, and both hashes in
`conformance-pins.json` were re-derived from it on the branch — the manifest
hash over the file's bytes with the checker's own `sha256Hex`, the spec-content
hash read back out of the adopted body's own `contentHash` field — never typed.
No other pin moved.

| Pin | Was | What the adoption changed | Cost |
| --- | --- | --- | --- |
| `app` | `match` | nothing — the published body is still the pinned artifact | none |
| `app-components` | `match` | nothing — the published body is still the pinned artifact | none |
| `app-extensions` | `drift` | **hashes only** — byte-identical surface declarations (16 surfaces) | re-pin |
| `app-connectors` | `match` | nothing — the published body is still the pinned artifact | none |
| `app-notifications` | `match` | nothing — the published body is still the pinned artifact | none |

Because no surface was added, retired or redrawn, no driver, harness mount or
stable-id entry moves with this pin, and
`tests/e2e/design/conformance/allowlist.json` is untouched. After this
reconciliation the `push`-to-`main` arm — red on any non-`match` outcome — is
green on all five. The body `app-extensions` named before this round, which is
the body the first 2026-09-26 reconciliation took, is frozen as the round's own
drift input under `superseded-pins-2026-10-01/`, with the provenance receipt
that names the commit its bytes were read from, and the checker's own suite
asserts both halves of the finding: that the superseded body still classifies as
`drift` in both hashes, and that the body adopted in its place declares the same
sixteen surfaces.

## Reconciliation record — 2026-10-02

Measured 2026-10-02 against the manifests published under `publishedBaseUrl`,
for cinatra#3930. All five bodies were fetched with one anonymous `curl -sS`
each into a scratch directory outside every repository tree. Only the `app`
body is frozen, under
`scripts/ci/__tests__/__fixtures__/design-pin-drift/published-2026-10-02/`,
beside the receipt that records its url, HTTP status, byte length, hash,
schemaVersion and embedded content hash — one body, like
`published-2026-09-10/`, because the suite reads a capture as the adopted body
of every file it carries, and this round adopts `app` alone. `app-connectors`
and `app-notifications` came back byte-identical to the artifacts their pins
already named. `app` had republished after the design source changed one
sentence of the application drawing, and was compared, as parsed JSON, with the
committed copy under `tests/e2e/design/conformance/manifests/`.
`schemaVersion`, `spec` and the whole `surfaces` array — six surfaces, the same
ids in the same order, field-for-field identical — are unchanged; `contentHash`
alone moved, the one line in which the two bodies differ. That is again the
second of the two cases "why a hash-only re-pin is refused" names: the spec
source changed under an unchanged drawing. The committed artifact of that row
is now the verbatim published body, and both hashes in `conformance-pins.json`
were re-derived from it on the branch — the manifest hash over the file's bytes
with the checker's own `sha256Hex`, the spec-content hash read back out of the
adopted body's own `contentHash` field — never typed. No other pin moved.

| Pin | Was | What the adoption changed | Cost |
| --- | --- | --- | --- |
| `app` | `drift` | **hashes only** — byte-identical surface declarations (6 surfaces) | re-pin |
| `app-components` | `drift` | a new surface `toast` | not adopted here, awaits its driver |
| `app-extensions` | `drift` | a new surface `agent-assignment-skills` | not adopted here, awaits its driver |
| `app-connectors` | `match` | nothing — the published body is still the pinned artifact | none |
| `app-notifications` | `match` | nothing — the published body is still the pinned artifact | none |

Because no surface of `app` was added, retired or redrawn, no driver, harness
mount or stable-id entry moves with this pin, and
`tests/e2e/design/conformance/allowlist.json` is untouched. After this
reconciliation the `push`-to-`main` arm — red on any non-`match` outcome —
still reads `drift` for `app-components` and `app-extensions`, the two pins
this round leaves for the adoption that brings their drivers. The body `app`
named before this round, which is the body the 2026-09-12 reconciliation took,
is frozen as the round's own drift input under `superseded-pins-2026-10-02/`,
with the provenance receipt that names the commit its bytes were read from, and
the checker's own suite asserts both halves of the finding: that the superseded
body still classifies as `drift` in both hashes, and that the body adopted in
its place declares the same six surfaces.

## Reconciliation record — 2026-10-13

Measured 2026-10-13 against the manifests published under `publishedBaseUrl`,
for the shared-primitives conformance wave (cinatra#3189), the coloured-panel
hover of the agent card (cinatra#2851) and the start a missing connection
refuses (cinatra#4041). All five bodies were fetched with one
anonymous `curl -sS` each into a scratch directory outside every repository
tree, and their hashes were compared with the five pins as this change leaves
them: every published body is byte-identical to the artifact its pin names.
`app`, `app-connectors` and `app-notifications` came back byte-identical to the
artifacts their pins already named. `app-components` and `app-extensions` had
republished after their drawings gained surfaces, and each adopted body was
compared, as parsed JSON, with the committed copy under
`tests/e2e/design/conformance/manifests/` that it replaces. For
`app-components`, `schemaVersion` and `spec` are unchanged, the four surfaces
the copy already declared (`toast`, `breadcrumb-entity-resolution`,
`scheduling-step`, `scheduling-step-configured`) are field-for-field identical,
twenty-nine surfaces are added, and `contentHash` moved. For `app-extensions`,
`schemaVersion` and `spec` are unchanged, the nineteen surfaces the copy already
declared are field-for-field identical, two surfaces are added
(`agent-card-accent-hover` and then `agent-start-needs-connection`, between
`agent-start-refused` and `install-config-needs-callout`), and `contentHash`
moved. Each committed artifact is now the verbatim published body, and both
hashes of both entries in
`conformance-pins.json` were re-derived from the adopted bytes on the branch —
the manifest hash over the file's bytes, the spec-content hash read back out of
the adopted body's own `contentHash` field — never typed; both entries now read
`source: "published"`. No other pin moved.

| Pin | Was | What the adoption changed | Cost |
| --- | --- | --- | --- |
| `app` | `match` | nothing — the published body is still the pinned artifact | none |
| `app-components` | `drift` | 29 new surfaces: `button`, `card`, `input`, `select`, `dialog`, `badge`, `tabs`, `toolbar`, `toolbar-nested`, `sidebar`, `sidebar-group-label`, `tooltip`, `avatar`, `form`, `checkbox`, `alert`, `table`, `command`, `breadcrumb`, `pagination`, `skeleton`, `empty`, `accordion`, `separator`, `toggle`, `calendar`, `combobox`, `scroll-area`, `input-otp` | 29 drivers, 29 harness mounts, 29 test-id contract rows |
| `app-extensions` | `drift` | 2 new surfaces: `agent-card-accent-hover`, `agent-start-needs-connection` | 2 drivers, 2 harness mounts, 2 test-id contract rows |
| `app-connectors` | `match` | nothing — the published body is still the pinned artifact | none |
| `app-notifications` | `match` | nothing — the published body is still the pinned artifact | none |

Every surface the two bodies add is driven by a literal entry of the driver
table and mounted once on the conformance harness, so
`tests/e2e/design/conformance/allowlist.json` is untouched. The adoption record
of the two bodies stays outside the repository: no body is frozen under the
checker's fixtures, because the frozen-capture road ended with the suite header
the toast adoption wrote.

## Reconciliation record — 2026-10-14

Measured 2026-10-14 against the manifests published under `publishedBaseUrl`,
for the tooltip's shadow in both palettes (cinatra#4036). All five bodies were
fetched with one anonymous `curl -sS` each into a scratch directory outside
every repository tree, and their hashes were compared with the five pins as
this change leaves them: every published body is byte-identical to the
artifact its pin names. `app`, `app-extensions`, `app-connectors` and
`app-notifications` came back byte-identical to the artifacts their pins
already named. `app-components` had republished after its drawing (version
0.6.0) drew the tooltip's shadow per palette, and the adopted body was
compared, as parsed JSON, with the committed copy under
`tests/e2e/design/conformance/manifests/` that it replaces: `schemaVersion`,
`spec` and all thirty-three surfaces are field-for-field identical, and only
`contentHash` moved. This is the case "Why a hash-only re-pin is refused"
names: the drawing changed under an unchanged surface list. The same change
adopts what moved: `src/components/ui/tooltip.tsx` draws the light tooltip's
approved shadow and the dark tooltip's shadow, and its unit check and its
browser case read both palettes. The committed artifact is now the verbatim
published body, and both hashes of the entry in `conformance-pins.json` were
re-derived from the adopted bytes on the branch — the manifest hash over the
file's bytes, the spec-content hash read back out of the adopted body's own
`contentHash` field — never typed. No other pin moved.

| Pin | Was | What the adoption changed | Cost |
| --- | --- | --- | --- |
| `app` | `match` | nothing — the published body is still the pinned artifact | none |
| `app-components` | `drift` | no surface; `contentHash` moved with the tooltip's shadow per palette (`tooltip`) | the tooltip's two shadow classes, one unit check, one browser reading |
| `app-extensions` | `match` | nothing — the published body is still the pinned artifact | none |
| `app-connectors` | `match` | nothing — the published body is still the pinned artifact | none |
| `app-notifications` | `match` | nothing — the published body is still the pinned artifact | none |

## Reconciliation record — 2026-10-21

Measured 2026-10-21 against the manifests published under `publishedBaseUrl`,
for the paging sentence of the PaginatedTable section of the components drawing
(design#209). All five bodies were fetched with one anonymous `curl -sS` each
into a scratch directory outside every repository tree, and their hashes were
compared with the five pins as this change leaves them: every published body is
byte-identical to the artifact its pin names. `app`, `app-extensions`,
`app-connectors` and `app-notifications` came back byte-identical to the
artifacts their pins already named. `app-components` had republished after the
design source corrected one sentence of its drawing, and the adopted body was
compared, as parsed JSON, with the committed copy under
`tests/e2e/design/conformance/manifests/` that it replaces: `schemaVersion`,
`spec` and all thirty-three surfaces are field-for-field identical, and only
`contentHash` moved. This is the case "Why a hash-only re-pin is refused"
names: the spec source changed under an unchanged surface list, so no driver,
harness mount or allowlist entry moves with the pin. The committed artifact is
now the verbatim published body, and both hashes of the entry in
`conformance-pins.json` were re-derived from the adopted bytes on the branch —
the manifest hash over the file's bytes, the spec-content hash read back out of
the adopted body's own `contentHash` field — never typed. No other pin moved.

| Pin | Was | What the adoption changed | Cost |
| --- | --- | --- | --- |
| `app` | `match` | nothing — the published body is still the pinned artifact | none |
| `app-components` | `drift` | no surface; `contentHash` moved with one corrected sentence | re-pin |
| `app-extensions` | `match` | nothing — the published body is still the pinned artifact | none |
| `app-connectors` | `match` | nothing — the published body is still the pinned artifact | none |
| `app-notifications` | `match` | nothing — the published body is still the pinned artifact | none |

## Reconciliation record — 2026-10-22

Measured 2026-10-22, before the docs#242 merge (22:44:11Z), against the
manifests published under `publishedBaseUrl`, after the docs mirror
published several `app-components` bodies in a row: the
recurrence selectors of the scheduling step (cinatra-ai/docs#237), the
drawing's corrected prose (cinatra-ai/docs#238), then the drawing's legend
sentences (cinatra-ai/docs#241). This adopts the body published at 2026-10-22
19:50:16Z (Last-Modified), sha256 `cbb8e3ac...` and `contentHash` `3afedd76...`,
which cinatra-ai/docs#241 produced (its merge commit's version of the file
hashes to that value; its parent's does not). All
five bodies were fetched with one anonymous `curl -sS` each into a scratch
directory outside every repository tree, and their hashes were compared
with the five pins as the re-pin commit `e205e8a2` leaves them: every body
published then was byte-identical to the artifact its pin names, as the
`design-pin-drift` job in CI on `e205e8a2` (job 120090738176, 2026-10-22
21:10:16Z) also read. `app`, `app-extensions`, `app-connectors` and
`app-notifications` came back byte-identical to the artifacts their pins
already named. The adopted `app-components` body was
compared, as parsed JSON, with the committed copy under
`tests/e2e/design/conformance/manifests/` that it replaces: `schemaVersion`,
`spec` and the thirty-three surfaces the copy already declared are
field-for-field identical, four surfaces are added after
`scheduling-step-configured`, none is retired, and `contentHash` moved.
No surface of the thirty-three moved, and this change edits no driver of them. This is the first case "Why a
hash-only re-pin is refused" names, so the pin moves together with
the drivers that answer the four surfaces. The committed artifact is now the
verbatim published body, and both hashes of the entry in `conformance-pins.json`
were re-derived from the adopted bytes on the branch — the manifest hash over
the file's bytes, the spec-content hash read back out of the adopted body's own
`contentHash` field — never typed. No other pin moved.

| Pin | Was | What the adoption changed | Cost |
| --- | --- | --- | --- |
| `app` | `match` | nothing — the published body is still the pinned artifact | none |
| `app-components` | `drift` | 4 new surfaces, fields only: `scheduling-step-quarterly`, `scheduling-step-yearly`, `scheduling-step-configured-monthly`, `scheduling-step-configured-quarterly` | 4 drivers behind the awaiting-mount guard, their readings and two unit checks |
| `app-extensions` | `match` | nothing — the published body is still the pinned artifact | none |
| `app-connectors` | `match` | nothing — on 2026-10-22 the published body was still the pinned artifact (`2293c96c…`); docs#242 republished it at 22:44:11Z, adopted in the 2026-10-23 record below | none |
| `app-notifications` | `match` | nothing — the published body is still the pinned artifact | none |

The four surfaces bind the six `data-field` names of the shared recurrence
selectors, which the in-flow scheduling step and the schedule card both draw.
That component is not on the default branch yet: it arrives with cinatra#4280.
So, as with the Workspace surfaces of the `app` pin, each driver is written in
full against the adopted manifest's own field sources
(`tests/e2e/design/conformance/scheduling-recurrence-driver.ts`) and registered
in `tests/e2e/design/conformance/contract.ts` behind `awaitingMount`: while the
harness mounts nothing under the surface id, its battery SKIPS with that reason,
and the same assertions run unchanged the moment the mount exists. The readings each
driver expects are stated once
(`src/app/design-fixtures/conformance/scheduling-recurrence-fixture-data.ts`)
and checked against the pinned manifest without a browser.
`scripts/design/__tests__/awaiting-mount-guard.test.mjs` names the four with the
change they wait for, and refuses an allowlist entry or a stable-id contract row
for them before the component exists. The harness mounts, their unit test and
the stable-id contract rows land with the component. Every new surface is driven
by a literal entry of the driver table, so
`tests/e2e/design/conformance/allowlist.json` is untouched, and no body is
frozen under the checker's fixtures.

## Reconciliation record — 2026-10-23

Measured 2026-10-23 against the manifests published under `publishedBaseUrl`,
after the docs#242 merge republished the connectors manifest. All five bodies
were fetched with one anonymous `curl -sS` each into a scratch directory
outside every repository tree, and their hashes were compared with the five
pins as the `3ebf9958` commit left them. `app`, `app-extensions` and
`app-notifications` came back byte-identical to the artifacts their pins
already named. `app-connectors` had republished, and the adopted body was
compared, as parsed JSON, with the committed copy under
`tests/e2e/design/conformance/manifests/` that it replaces: `schemaVersion`,
`spec` and all eleven surfaces are field-for-field identical, and only
`contentHash` moved. This is the case "Why a hash-only re-pin is refused"
names: the spec source changed under an unchanged surface list, so no driver,
harness mount or allowlist entry moves with the pin. The committed artifact is
now the verbatim published body, and both hashes of the entry in
`conformance-pins.json` were re-derived from the adopted bytes on the branch —
the manifest hash over the file's bytes (`2293c96c…` before, `1f0b66a9…` now),
the spec-content hash read back out of the adopted body's own `contentHash`
field — never typed. Read on 2026-10-23 against main's pin `e4da7a2b…`,
`app-components` drifted: its published body adds surfaces, so this
reconciliation does not adopt it; the 2026-10-22 reconciliation above, in this
same change, adopts it (`cbb8e3ac…`) with the drivers of its four new surfaces.
No other pin moved.

| Pin | Was | What the adoption changed | Cost |
| --- | --- | --- | --- |
| `app` | `match` | nothing — the published body is still the pinned artifact | none |
| `app-components` | `drift` (2026-10-23, against main's pin `e4da7a2b…`) | not adopted here — new surfaces, adopted (`cbb8e3ac…`) with their drivers by the 2026-10-22 record above | not this record |
| `app-extensions` | `match` | nothing — the published body is still the pinned artifact | none |
| `app-connectors` | `drift` | **hashes only** — byte-identical surface declarations (11 surfaces); `contentHash` moved | re-pin |
| `app-notifications` | `match` | nothing — the published body is still the pinned artifact | none |

## Reconciliation record — 2026-10-23 (app)

Measured 2026-10-23 against the manifests published under `publishedBaseUrl`,
for the `app` pin after the docs mirror published the design source at the
head of cinatra-ai/design PR 220 (`82eff46c…`). The published `app` body was
fetched with one anonymous `curl -sS` into a scratch directory outside every
repository tree, and its hash (`bdbae343…`) was compared with the five pins as
the `2cc8b51b` commit left them. `app-components`, `app-extensions`,
`app-connectors` and `app-notifications` are byte-identical to the artifacts
their pins name (the committed copies hash to `cbb8e3ac…`, `b1f00ffc…`,
`1f0b66a9…` and `1538d309…`), and the `design-pin-drift` annotations of main's
check run 120203969290 report only `app` as drifted. The published `app` body
was compared, as parsed JSON, with the committed copy under
`tests/e2e/design/conformance/manifests/` that it replaces: `schemaVersion`,
`spec` and the whole `surfaces` array (all six surfaces, with their fields,
actions and states) compare equal, and the only top-level key that differs is
`contentHash` (`038c3bc7…` before, `0652a741…` now). This is the case "Why a
hash-only re-pin is refused" names: the spec source changed under an unchanged
surface list, so no driver, harness mount or allowlist entry moves with the
pin. What the spec source drew differently is, in the design PR 220 head as
mirrored (its `specs/app.html` diff against design main), the status-pill
roster's two new pills, Withdrawn and Reset, and the new block V.1
"Marketplace approval states". The application's adoption of those pills
belongs to the cinatra#4296 unit, after the design source merges. The committed
artifact is now the verbatim published body, and both hashes of the entry in
`conformance-pins.json` were re-derived from the adopted bytes — the manifest
hash over the file's bytes (`684604141…` before, `bdbae343…` now), the
spec-content hash read back out of the adopted body's own `contentHash` field —
never typed. No other pin moved.

| Pin | Was | What the adoption changed | Cost |
| --- | --- | --- | --- |
| `app` | `drift` | **hashes only** — byte-identical surface declarations (6 surfaces); `contentHash` moved with the roster's two new pills and block V.1 | re-pin |
| `app-components` | `match` | nothing — the published body is still the pinned artifact | none |
| `app-extensions` | `match` | nothing — the published body is still the pinned artifact | none |
| `app-connectors` | `match` | nothing — the published body is still the pinned artifact | none |
| `app-notifications` | `match` | nothing — the published body is still the pinned artifact | none |

## Reconciliation record — 2026-10-24 (app-components)

Measured 2026-10-24 against the manifest published under `publishedBaseUrl`,
for the `app-components` pin after the docs mirror published the design
source's version 0.7.1 of the components spec (the design source PR,
with the cinatra-ai/docs PR 247 publication). The published `app-components` body was fetched with
one anonymous `curl -sS` into a scratch directory outside every repository
tree. It hashes to `sha256:54b4bd7b677437bbd2dbb2117f0cb78c5dbf7c4ea066ee0949e7d86372193051`,
and the `contentHash` read back out of its own body is
`sha256:a194bc10172b7cbea6df7f4d4800df6c73c38b524d8834d94d08cc26a92aaabc`; the
pin named `cbb8e3ac…` and `3afedd76…` before. The published body was compared,
as parsed JSON, with the committed copy under
`tests/e2e/design/conformance/manifests/` that it replaces: only the top-level
`contentHash` differs. This is a prose-only change: the spec source changed one
sentence, the description of the Breadcrumb, and no drawn element, surface,
field, action or state moved. It is the case "Why a hash-only re-pin is
refused" names, so no driver, harness mount or allowlist entry moves with the
pin. The committed artifact is now the verbatim published body, and both
hashes of the entry in `conformance-pins.json` were re-derived from the
adopted bytes, never typed. No other pin moved.

| Pin | Was | What the adoption changed | Cost |
| --- | --- | --- | --- |
| `app` | `match` | nothing — the published body is still the pinned artifact | none |
| `app-components` | `drift` | **hashes only** — byte-identical surface declarations; `contentHash` moved with the Breadcrumb description sentence (prose, version 0.7.1) | re-pin |
| `app-extensions` | `match` | nothing — the published body is still the pinned artifact | none |
| `app-connectors` | `match` | nothing — the published body is still the pinned artifact | none |
| `app-notifications` | `match` | nothing — the published body is still the pinned artifact | none |

## Reconciliation record — 2026-10-25 (app)

Measured 2026-10-25 against the manifest published under `publishedBaseUrl`,
for the `app` pin after the docs mirror published version 0.14.0 of the
application design spec (cinatra-ai/docs PR 248, the marketplace approval
states drawn as a table on the design system page). The `design-pin-drift`
annotations of main's push run at `e164c00c` report only `app` as drifted. The
published `app` body was fetched with one anonymous `curl -sS` into a scratch
directory outside every repository tree, and its bytes equal the file on the
docs main branch. It hashes to
`sha256:32e9d03e579a238296df7319e1fa24306ac176b1404f398c98c1fea88f6d1162`,
and the `contentHash` read back out of its own body is
`sha256:760599a032d86b6e7cfb2bd3a7d20f3735502ea1d05999bb9fce85beb2b9775d`; the
pin named `bdbae343…` and `0652a741…` before. The published body was compared,
as parsed JSON, with the committed copy under
`tests/e2e/design/conformance/manifests/` that it replaces: `schemaVersion`,
`spec` and the whole `surfaces` array (the same six surfaces, with their
fields, actions and states) compare equal, and the only top-level key that
differs is `contentHash`. This is the case "Why a hash-only re-pin is refused"
names: the spec source changed under an unchanged surface list, so no driver,
harness mount or allowlist entry moves with the pin. The committed artifact is
now the verbatim published body, and both hashes of the entry in
`conformance-pins.json` were re-derived from the adopted bytes, never typed. No
other pin moved.

| Pin | Was | What the adoption changed | Cost |
| --- | --- | --- | --- |
| `app` | `drift` | **hashes only** — byte-identical surface declarations (6 surfaces); `contentHash` moved with the marketplace approval states table (version 0.14.0) | re-pin |
| `app-components` | `match` in that run | nothing — this record does not move it | none |
| `app-extensions` | `match` | nothing — the published body is still the pinned artifact | none |
| `app-connectors` | `match` | nothing — the published body is still the pinned artifact | none |
| `app-notifications` | `match` | nothing — the published body is still the pinned artifact | none |

## Reconciliation record — 2026-10-27 (app-components)

Measured 2026-10-27 against the manifest published under `publishedBaseUrl`,
for the `app-components` pin after the docs mirror published version 0.7.2 of
the components spec (cinatra-ai/docs PR 255: the toast chip and description
now say that a toast offers Copy by default when copy text is available). The
published `app-components` body was fetched with one anonymous `curl -sS` into
a scratch directory outside every repository tree, and its bytes equal the file
on the docs main branch at that PR's merge. It hashes to
`sha256:9de4ae113d47599f8864a544c1835cb12aa57381a84d6899ea3b4d8a70ec05e8`,
and the `contentHash` read back out of its own body is
`sha256:7aceaf73557962256eb36cc308e9f7a814bf4c5c2b7841c566ccc724b35dbc4a`; the
pin named `54b4bd7b…` and `a194bc10…` before. The other four published bodies
were fetched the same way and still hash to their pins. The published body was
compared, as parsed JSON, with the committed copy under
`tests/e2e/design/conformance/manifests/` that it replaces: `schemaVersion`,
`spec` and the whole `surfaces` array (the same 37 surfaces, with their fields,
actions and states) compare equal, and the only top-level key that differs is
`contentHash`. This is the case "Why a hash-only re-pin is refused" names: the
spec source changed under an unchanged surface list, so no driver, harness
mount or allowlist entry moves with the pin. The committed artifact is now the
verbatim published body, and both hashes of the entry in
`conformance-pins.json` were re-derived from the adopted bytes, never typed. No
other pin moved.

| Pin | Was | What the adoption changed | Cost |
| --- | --- | --- | --- |
| `app` | `match` | nothing — the published body is still the pinned artifact | none |
| `app-components` | `drift` | **hashes only** — byte-identical surface declarations (37 surfaces); `contentHash` moved with the toast chip and description text (prose, version 0.7.2) | re-pin |
| `app-extensions` | `match` | nothing — the published body is still the pinned artifact | none |
| `app-connectors` | `match` | nothing — the published body is still the pinned artifact | none |
| `app-notifications` | `match` | nothing — the published body is still the pinned artifact | none |

## Reconciliation record — 2026-10-26 (app-connectors)

Measured 2026-10-26 for the `app-connectors` pin, which moves back to the
0.8.1 connectors manifest. Docs PR 242 published version 0.8.2 of the
connectors page as the mirror of a spec source change that was later closed
without merging; the spec source still stands at 0.8.1. Docs PR 254 reverts
the mirror to the 0.8.1 bytes it served before docs PR 242, and this change
follows it: it merges right after docs PR 254, never before, because a
`published` pin is checked against the served file. Until docs PR 254 merges,
the served file is still the 0.8.2 body (`1f0b66a9…`), so this change's own
pin-drift reading reports `drift` for `app-connectors`. The adopted body is the
file on docs PR 254's head, which is byte-identical to the file docs main
served before docs PR 242. It hashes to
`sha256:2293c96c7b10363fcaf15549fd2690ad52b9b0ba4794d1679b1c8f0a150211b4`,
and the `contentHash` read back out of its own body is
`sha256:be15e54fb6267260cdd6b196ff77bab8a6f8a6c76e0758a5528e920121a7b576`;
these are the values the 2026-10-23 record above moved away from, and the pin
named `1f0b66a9…` and `7c817a91…` before. The adopted body was compared, as
parsed JSON, with the committed copy under
`tests/e2e/design/conformance/manifests/` that it replaces: `schemaVersion`,
`spec` and all eleven surfaces compare equal, and the only top-level key that
differs is `contentHash`. This is the case "Why a hash-only re-pin is refused"
names: the spec source changed under an unchanged surface list, so no driver,
harness mount or allowlist entry moves with the pin. The committed artifact is
now the verbatim adopted body, and both hashes of the entry in
`conformance-pins.json` were re-derived from the adopted bytes, never typed.
The other four pins were read against their served files with one anonymous
GET each on 2026-10-26 and matched. A second reading on 2026-10-27 found
`app-components` as `drift`: docs PR 255 had published version 0.7.2 of the
components spec (served `9de4ae11…`, pinned `54b4bd7b…`). cinatra PR 4382
re-pins `app-components` to that body and merges before this change; `app`,
`app-extensions` and `app-notifications` still matched. No other pin moved.

| Pin | Was | What the adoption changed | Cost |
| --- | --- | --- | --- |
| `app` | `match` | nothing — the served body is still the pinned artifact | none |
| `app-components` | `match` on 2026-10-26; `drift` on 2026-10-27 until cinatra PR 4382 re-pins it | nothing — this change does not move it | none |
| `app-extensions` | `match` | nothing — the served body is still the pinned artifact | none |
| `app-connectors` | `match` against the 0.8.2 body; `drift` once docs PR 254 merges | **hashes only** — byte-identical surface declarations (11 surfaces); `contentHash` moves back to the 0.8.1 spec hash | re-pin |
| `app-notifications` | `match` | nothing — the served body is still the pinned artifact | none |

## Reconciliation record — 2026-11-04 (app-components)

Measured 2026-11-04 for the `app-components` pin, which moves to version 0.8.0
of the components spec: its Badge / Pill section draws an archived project's
and an archived organization's page header, each with the status roster's
Archived pill in the header's actions. Docs PR 259 publishes that version, and
this change follows it: it merges together with docs PR 259, right after it,
never before, because a `published` pin is checked against the served file.
Until docs PR 259 merges, the served file is still the 0.7.2 body
(`9de4ae11…`), so this change's own pin-drift reading reports `drift` for
`app-components`. The adopted body is the file on docs PR 259's head. It hashes
to
`sha256:4fe35b8bee4af4475f71b5ea8662fd7c6f074c3735f80d477c33c17f4628a617`,
and the `contentHash` read back out of its own body is
`sha256:dce332648ec4e3f8c56599d5e66eb48985593d3e15f453dd5940379a4daea7cc`; the pin
named `9de4ae11…` and `7aceaf73…` before. The adopted body was
compared, as parsed JSON, with the committed copy under
`tests/e2e/design/conformance/manifests/` that it replaces: `schemaVersion`,
`spec` and the whole `surfaces` array (the same 37 surfaces, with their
fields, actions and states) compare equal, and the only top-level key that
differs is `contentHash`. This is the case "Why a hash-only re-pin is refused"
names: the spec source changed under an unchanged surface list, so no driver,
harness mount or allowlist entry moves with the pin. The new drawing carries no
conformance annotation. The committed artifact is now the verbatim adopted
body, and both hashes of the entry in `conformance-pins.json` were re-derived
from the adopted bytes, never typed. The five pins were read against their
served files with one anonymous GET each on 2026-11-04 and matched. No other
pin moved.

| Pin | Was | What the adoption changed | Cost |
| --- | --- | --- | --- |
| `app` | `match` | nothing — the served body is still the pinned artifact | none |
| `app-components` | `match` against the 0.7.2 body; `drift` once docs PR 259 merges | **hashes only** — byte-identical surface declarations (37 surfaces); `contentHash` moves with the Archived page-header drawing (version 0.8.0) | re-pin |
| `app-extensions` | `match` | nothing — the served body is still the pinned artifact | none |
| `app-connectors` | `match` | nothing — the served body is still the pinned artifact | none |
| `app-notifications` | `match` | nothing — the served body is still the pinned artifact | none |

## Default-theme adoption ahead of publication

The five pins now cover `shadcn-neutral` (schema 1.1.0). The staged copies
under `manifests/retro/` preserve the previous drawings for retro grading.
Only `app-extensions` gains a surface. The existing card fixture and driver
cover `extension-listing-card-no-logo`, including its display name and
`kind:skill` state. It uses the shared listing-card test-ID contract.

All five pins read `published`, so the functional suite checks each published
file. It also accepts the same id's predecessor byte hash and gives the same
notice as the checker when only that matches. Once all five URLs serve the pinned bytes,
delete the predecessor file and remove its global paths, selector rule,
fallback code and temporary tests. Keep the staged retro drawings.

## Running it locally

```sh
node scripts/ci/design-pin-drift.mjs                 # fetches the published manifests
node scripts/ci/design-pin-drift.mjs --event push-main
pnpm exec vitest run --config vitest.config.ts scripts/ci/__tests__/design-pin-drift.test.mjs
```

The offline unit suite uses the committed pins for exact matches and the
retro files for predecessor matches. It verifies historical fetch receipts
against their own frozen bytes and uses superseded bodies for drift cases.
