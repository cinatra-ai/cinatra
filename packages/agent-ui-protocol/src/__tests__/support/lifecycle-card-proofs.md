# Lifecycle card proofs

cinatra#5941, part of cinatra#5056.

## What holds

Every card of core's closed set (`LIFECYCLE_CARD_KINDS`), and the context step
(`LIFECYCLE_SCREENS_WITHOUT_CARD_KIND`), is raised by core, and a test proves it in
every run of the suites. The runner decides whether a proof ran. No test file is
parsed.

- **Core declares** beside the closed set, in
  `packages/agent-ui-protocol/src/renderable-views/lifecycle-cards.ts`:
  - `LIFECYCLE_CARD_ROAD`: whether each kind is raised by a moment the run states
    or by a record a host reads.
  - `LIFECYCLE_PROOF_UNITS`: the closed list of proof units.
  - `LIFECYCLE_PROOF_UNITS_OF`: the units that prove each kind and the context
    step.

  Every table is exhaustive over its keys, so a new kind does not compile until
  its road and its proof units are named.
- **This module** (`lifecycle-card-proofs.ts`, test support only, imported by no
  product file) lists each unit's file and the proofs the file must record:
  `LIFECYCLE_PROOF_FILES`.
- **Each proof unit is one test file.**
  - Each proof test calls `provedLifecycleCard(subject, road)` at its end, after
    its assertions passed.
  - The file calls `expectEveryLifecycleCardProved(unit)` once at its top level.
    That registers an `afterAll` which fails the run unless every proof of the unit
    was recorded in this run of this file.
  - Records are keyed by the file that made them, so another file's record never
    counts.
- **`lifecycle-card-proof-files-5941.test.ts`**, in the agents package suite,
  which runs on every pull request:
  - Every unit's file exists at its declared path, and the path ends in `.test.ts`
    or `.test.tsx` (the suffix the suites run).
  - Every unit's proofs cover exactly the subjects core maps to it.
  - The closing check's own rules: CI is always strict, and a failure names the
    kind, the unit, its file and what to do.

## What fails the run

A proof that did not run fails its file's closing check, whatever caused it:

- a skipped proof, by any means (`it.skip`, `describe.skip`, `xit`, a skip
  condition);
- a proof made a to-do;
- a proof under a false `if`;
- a proof left out by a test name filter under CI, or removed;
- a proof that ends before it records.

A proof file that is renamed, moved or deleted fails the file check. A closing
check that runs in another file than its unit's fails, naming both paths. A new
kind fails typecheck until its road and units are declared.

The message names the kind, the road, the unit, its file and what to do: restore
the test, or move the proof together with its unit in this module.

## Strictness

- **Under CI** (any non-empty `CI`) the closing check is always strict.
- **Locally** it is strict unless the run was given a test name filter (`-t`),
  read from vitest's worker configuration.

`lifecycleProofIsStrict` holds these rules and is unit-tested.

## The proof units

| Unit | File | What it proves |
|---|---|---|
| `agents:wayflow-pause` | `packages/agents/src/__tests__/execution-raises-lifecycle-moments-5941.test.ts` | the review moment at the first review pause and when seen again; the hitl moment of a first context ask and of one seen again; the context step |
| `agents:run-start` | `packages/agents/src/__tests__/execution-setup-raises-hitl-moment-5941.test.ts` | the hitl moment of a per-field setup question and of the grouped setup form; the executor's schedule moment |
| `agents:coordinator` | `packages/agents/src/__tests__/lifecycle-coordinator-raises-cards-5941.test.ts` | the card kind each moment writes onto the run (recommendation, review, agent input, schedule) |
| `agents:run-panel-publish` | `packages/agents/src/__tests__/agentic-run-panel-publish-card-proof-5941.test.tsx` | the run panel reads the parked decision and mounts core's publish card |
| `app:review-page` | `src/app/agents/[vendor]/[packageName]/[instanceId]/review/[reviewTaskId]/__tests__/review-page-verification-card-proof-5941.test.tsx` | the review page reads the gate's audit record and mounts core's verification card |

## Stated limits

- **Deleting the closing check.** Deleting a proof file together with its
  closing check, deleting or skipping the closing check itself, or removing a unit
  from the declarations, is a deliberate removal of the proof. It is visible in
  review.
- **A recorder call does not prove what the proof asserts.** A proof test that
  records but asserts little passes. Review holds what a proof asserts.
- **An edit of a suite's include** that drops a whole folder of tests can stop a
  proof file from running. It is visible in review and drops far more than these
  proofs.
- **A local run filtered by test name is not strict.** Under CI it always is.
- **`.only` left in a committed proof file** skips the file's other proofs and
  fails the closing check, which is the intended outcome.
