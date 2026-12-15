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
  - The file calls `expectEveryLifecycleCardProved(unit)` once, at the END of the
    file, at its top level. That registers three things:
    - **A closing test** of its own: a plain top-level test named "every proof of
      this lifecycle proof unit ran in this run (<unit>)". Tests of a file run in
      the order they are registered, so it runs after the proofs. It fails unless
      every proof of the unit was recorded in this run of this file. It is the
      file's own runnable task, so no modifier on the proofs can leave the file
      with nothing to run. A call placed before the proofs fails at once (nothing
      is recorded yet), and its message says to move the call to the end.
    - **The same check in an `afterAll`**, which runs whenever any task of the
      file ran. It fails the run when `.only` elsewhere in the file skips the
      closing test.
    - **A `beforeEach` that refuses a test name filter under CI.**
  - Records are keyed by the file that made them, so another file's record never
    counts.
- **`lifecycle-card-proof-files-5941.test.ts`**, in the agents package suite,
  which runs on every pull request:
  - Every unit's file exists at its declared path, and the path ends in `.test.ts`
    or `.test.tsx` (the suffix the suites run).
  - Every unit's proofs cover exactly the subjects core maps to it.
  - The closing check's own rules: CI is always strict, a name filter is refused
    under CI, and a failure names the kind, the unit, its file and what to do.
  - Its own `beforeEach` refuses a test name filter under CI too, so a CI filter
    that selects only this file still fails.

## What fails the run

Shown with the repository's vitest, `CI=true`:

| Change | What fails |
|---|---|
| Every proof under `describe.skip` | closing test, and `afterAll` |
| Every proof under `describe.skipIf(true)` | closing test, and `afterAll` |
| Every proof as `it.skip` | closing test, and `afterAll` |
| Every proof as `it.todo` | closing test, and `afterAll` |
| Every proof as `it.runIf(false)` | closing test, and `afterAll` |
| `-t` selecting one proof | the `beforeEach` refusal, and `afterAll` |
| `-t` selecting only the file check | the file check's `beforeEach` refusal |
| `.only` on one proof | vitest's own "Unexpected .only modifier", and `afterAll` |
| `describe.only` on a non-proof block | vitest's own "Unexpected .only modifier", and `afterAll` |
| The helper call moved to the top of the file | closing test, which says to move the call to the end |
| A `beforeAll` that throws | the run fails on that error; `afterAll` also fails |
| A proof file renamed, moved or deleted | the file check |
| A new kind with no road or units | typecheck |

A single proof put under a false `if`, or removed, records nothing and fails the
same closing check.

Locally, without `CI`, a whole file runs strict. `.only` or `describe.only` fails
through `afterAll`. A run with a name filter is not strict.

The message names the kind, the road, the unit, its file and what to do: restore
the test, or move the proof together with its unit in this module.

## Strictness

- **Under CI** (any non-empty `CI`) a test name filter is refused outright, and
  the closing check is always strict.
- **Locally** the check is strict unless the run was given a test name filter
  (`-t`), read from vitest's worker configuration.

`lifecycleProofIsStrict` and `lifecycleProofFilterRefusal` hold these rules and
are unit-tested.

## The proof units

| Unit | File | What it proves |
|---|---|---|
| `agents:wayflow-pause` | `packages/agents/src/__tests__/execution-raises-lifecycle-moments-5941.test.ts` | the review moment at the first review pause and when seen again; the hitl moment of a first context ask and of one seen again; the context step |
| `agents:run-start` | `packages/agents/src/__tests__/execution-setup-raises-hitl-moment-5941.test.ts` | the hitl moment of a per-field setup question and of the grouped setup form; the executor's schedule moment |
| `agents:coordinator` | `packages/agents/src/__tests__/lifecycle-coordinator-raises-cards-5941.test.ts` | the card kind each moment writes onto the run (recommendation, review, agent input, schedule) |
| `agents:run-panel-publish` | `packages/agents/src/__tests__/agentic-run-panel-publish-card-proof-5941.test.tsx` | the run panel reads the parked decision and mounts core's publish card |
| `app:review-page` | `src/app/agents/[vendor]/[packageName]/[instanceId]/review/[reviewTaskId]/__tests__/review-page-verification-card-proof-5941.test.tsx` | the review page reads the gate's audit record and mounts core's verification card |

## Stated limits

- **Removing the closing check.** Removing the `expectEveryLifecycleCardProved`
  call from a proof file leaves the file with no closing check, and nothing else
  sees it: the file check reads no test file. Deleting a proof file together with
  its closing check, or removing a unit from the declarations, is the same. Each
  is a deliberate removal of the proof, visible in review.
- **A recorder call does not prove what the proof asserts.** A proof test that
  records but asserts little passes. Review holds what a proof asserts.
- **An edit of a suite's include** that drops a whole folder of tests can stop a
  proof file from running. It is visible in review and drops far more than these
  proofs.
- **A name filter that selects nothing of these files** runs none of this code.
  That is the same as not running the suite.
- **A local run filtered by test name is not strict.** Under CI a filter is
  refused.
