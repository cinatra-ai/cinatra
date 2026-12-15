# Lifecycle card raised check

`scripts/audit/lifecycle-card-raised-gate.mjs` (cinatra#5941, part of cinatra#5056).

## The rule

Every card of core's closed set (`LIFECYCLE_CARD_KINDS` in
`packages/agent-ui-protocol/src/renderable-views/lifecycle-cards.ts`) is raised by
core on the road core declares for it, and a named test proves it. Where a flow
author can write a declaration that touches the card, a named test proves the
compiler refuses its misuse, so no step an author writes stands in for the card.
The context step is not a kind of the set (it pauses through the agent input
card), and it needs a named raising test too.

## The declared road

`LIFECYCLE_CARD_ROAD`, next to the closed set, states for each kind how core
raises its card:

- `moment`: the run states the kind's moment (`LIFECYCLE_MOMENT_CARD_KIND`)
  through the lifecycle coordinator, and every host mounts the card from the
  run's row.
- `read`: the card is drawn from a record that a host reads.

The table is `satisfies Record<LifecycleCardKind, "moment" | "read">`, so a new
kind does not compile until it has a ruled road. The table is a declaration:
nothing in the product branches on it. It sits in a module that the routes already
load, so it adds no module to any route.

## The proofs table

`PROOFS`, in the check's own module, names the proofs in one place. No test file
carries anything for this check. For each kind of the set, a row gives:

- the road its tests prove;
- the author key a flow can write to touch the kind, or `none`;
- each raising test, as its file and its exact test name;
- each misuse test, as its file and its exact test name.

The context step has its own row. The table names core's own test files only.

| Kind | Road | Raising tests | Author key | Misuse tests |
|---|---|---|---|---|
| `artifact_review_gate` | moment | `execution-raises-lifecycle-moments-5941`: the first pause, and the pause seen again; `lifecycle-coordinator-raises-cards-5941`: the card on the run | `artifactReview` | `choice-gate-root-flow-5666`: "refuses a gate that also declares an artifact review" |
| `verification_summary` | read | `verification-view.test.tsx`: "draws the same card, with the same anchors, on the page's own host" | none | none |
| `recommendation_hold` | moment | `lifecycle-coordinator-raises-cards-5941`: a held launch | none | none |
| `trigger_schedule_proposal` | moment | `lifecycle-coordinator-raises-cards-5941`: the card on the run; `schedule-moment-carries-its-ref-3044`: the executor's call | none | none |
| `agent_hitl_screen` | moment | `execution-setup-raises-hitl-moment-5941`: the per-field question, the grouped form; `execution-raises-lifecycle-moments-5941`: the context ask, and the ask seen again; `lifecycle-coordinator-raises-cards-5941`: the card on the run | none | none |
| `publish_decision` | read | `execution-publish-gate`: "writes ONE parked decision first, …" | `publishes` | `oas-compiler-publishing-steps`: "publishes: true on the StartNode", "a top-level node id with the prefix is refused" |
| the context step | — | `test_context_subflow_injection.py`: `test_slim_leaf_injection_structure`; `execution-raises-lifecycle-moments-5941`: the context ask | — | `choice-gate-root-flow-5666`: "refuses a gate whose inputs carry the context-selector signature" |

## What the check reads

It infers nothing from how the product's code is written. It reads:

- The closed set, the moment table and the road table, as literals, with the
  TypeScript parser.
- `PROOFS`, and each test file it names. A TypeScript or JavaScript test file is
  read with the TypeScript parser:
  - A test is a call of `it`, `test`, `it.only` or `test.only` whose first
    argument is a string literal (a template with no substitution counts). A
    comment is never read.
  - A test that may not run is not a test. Nothing inside a skipped, todo or
    conditional call counts: `it.skip`, `test.skip`, `it.todo`, `xit`,
    `describe.skip`, `xdescribe`, `describe.skipIf(…)`, `describe.runIf(…)`,
    `it.skipIf(…)`, and any call whose chain holds `skip`, `todo`, `skipIf` or
    `runIf`.
  - A generated name is no exact name: `it.each(…)("…")` and a template with a
    substitution are not counted. A row cannot name such a test.

  A Python test file is read by its top-level `def <name>(` lines, less those
  under a `@pytest.mark.skip`, `skipif` or `xfail` mark.
- The text of `packages/agents/src/oas-compiler.ts`, only to see that a named
  author key is one the compiler reads.

## What fails

1. The road table does not hold exactly the kinds of the set. A road is not
   `moment` or `read`. A kind declared `moment` has no moment in the moment table.
2. `PROOFS` does not hold exactly the kinds of the set, or a row's road is not the
   kind's declared road.
3. A kind or the context step has no raising proof. A named file does not exist,
   or holds no test of exactly that name. A raising proof's file names the kind in
   no string literal (or, where the row gives `names`, does not name that
   coordinator entry). Each failure names the kind (or the context step) and the
   file, so a moved or renamed test points at its row.
4. An author key is not one the compiler reads, or a kind has an author key and no
   misuse proof.

## How the declaration is held true

The road table is held true by the named tests, not by reading code:

- **Each `moment` kind.** The named tests drive the run's real code and assert
  that the moment is stated. Each test asserts something only its branch does. A
  first pause moves the run to `pending_approval`, and a pause seen again moves
  nothing. The per-field setup road asks for one field by its name, and the
  grouped road asks for every pending field under the grouped renderer.
- **Each `read` kind.** The named test proves the read road: the review page
  draws `VerificationSummaryCard` from the audit row it reads, and the publish
  card's host-inserted gate parks the decision every host reads.
- **A changed road.** If `LIFECYCLE_CARD_ROAD` changes a kind's road, the row's
  road no longer matches and the check fails until the row names the tests that
  prove the new road.

## Stated limits

- **A named test is a claim.** The check proves that each named test exists and
  that its file names the kind. It does not prove that the test asserts what the
  row says; review proves that.
- **`author none` cannot be proven.** The check verifies only that a named key is
  one the compiler reads.
- **The check does not read the product's code.** It does not prove that a road
  declared `read` is not also stated as a moment somewhere; the named tests and
  review hold the declaration.
- **A test that runs only under a plain `if`** is counted like any other test.
- **An ordinary agent gate states no moment** (`execution.ts`, the park of a
  WayFlow gate). Its card is read from the gate's durable record.
- **The loader test runs in "Validate Agent Definitions".** That workflow runs on
  a pull request only for its listed paths and is not a required context. The
  run's side of the context step is in the root suite.

## Where it runs

The check runs in the root vitest suite (`pnpm test:root`) through its test of
record, `scripts/audit/__tests__/lifecycle-card-raised-gate.test.mjs`. It also
runs on its own:

```
node scripts/audit/lifecycle-card-raised-gate.mjs
```
