# Lifecycle card raised check

`scripts/audit/lifecycle-card-raised-gate.mjs` (cinatra#5941, part of cinatra#5056).

## The rule

Every card of core's closed set (`LIFECYCLE_CARD_KINDS` in
`packages/agent-ui-protocol/src/renderable-views/lifecycle-cards.ts`) is raised by
core on the road core declares for it, and a test proves it. Where a flow author
can write a declaration that touches the card, a test proves the compiler refuses
its misuse, so no step an author writes stands in for the card. The context step
is not a kind of the set (it pauses through the agent input card), and it needs a
raising test too.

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

## What the check reads

It infers nothing from how the product's code is written. It reads:

- The closed set, the moment table and the road table, as literals, with the
  TypeScript parser.
- Every test file (`__tests__/` folders, `*.test.*` and `*.spec.*` under
  `packages/`, `src/` and `scripts/`, and `docker/wayflow/tests/test_*.py`), and
  three markers in them:
  - `lifecycle-card-raised: <kind> by <moment|read> author <key|none>` on a test
    that proves the kind is raised by that road. `author` names the
    `metadata.cinatra` key a flow author writes to touch the kind, or `none`.
  - `lifecycle-card-misuse: <kind>` on a test that proves the compiler refuses an
    author's misuse of that key.
  - `lifecycle-step-raised: context` on a test that proves the context step is
    raised.
- The text of `packages/agents/src/oas-compiler.ts`, only to see that a named
  author key is a key the compiler reads.

## What fails

1. The road table does not hold exactly the kinds of the set. A road is not
   `moment` or `read`. A kind declared `moment` has no moment in the moment table.
2. A kind has no `lifecycle-card-raised` marker, or a marker names no kind of the
   set.
3. A marker's road is not the kind's declared road, or a marker sits in a file
   that does not name the kind outside the marker lines.
4. A named `author` key is one the compiler does not read, or a kind has an
   author key and no `lifecycle-card-misuse` marker.
5. No `lifecycle-step-raised: context` marker exists.

The check keeps no recorded list and names no extension.

## How the declaration is held true

The road table is held true by tests, not by reading code:

- Each kind declared `moment` has a marked test that drives the run's real code
  and asserts the moment is stated. Each kind declared `read` has a marked test
  of the read road.
- **The audit limit.** The audit moment exists in the moment table, but no run
  states it today, so `verification_summary` is declared `read`: the review page
  reads the audit row and draws `VerificationSummaryCard`. The test of record holds
  this limit in both directions:
  - It asks the TypeScript type checker which production files refer to the
    coordinator entry that states the audit moment (`onReviewedWorkChanged`). The
    checker resolves symbols, so it sees every import form (named, renamed,
    namespace, dynamic, re-exported) and every use (a call, a value handed on).
  - If a reference appears while the table still says `read`, that test fails.
    If the table says `moment`, the existing read marker no longer matches and
    the check fails.
  - The same test proves the finder reads the real program: it finds the
    production references of `onRunStoppedAtReviewGate`, `onAgentHitl` and
    `launchAgentRun`.
  - Every kind declared `read` that has a moment must have a row in the test's
    table of moment entries, so a new such kind fails until it has one.

## The roads on main

| Kind | Declared road | Proof |
|---|---|---|
| `artifact_review_gate` | moment `review` | `execution-raises-lifecycle-moments-5941.test.ts`; misuse: `choice-gate-root-flow-5666.test.ts` |
| `verification_summary` | read (the audit row on the review page) | `verification-view.test.tsx`, and the audit limit above |
| `recommendation_hold` | moment `recommendation` | `lifecycle-coordinator-raises-cards-5941.test.ts` |
| `trigger_schedule_proposal` | moment `schedule` | `lifecycle-coordinator-raises-cards-5941.test.ts` |
| `agent_hitl_screen` | moment `hitl` | `execution-setup-raises-hitl-moment-5941.test.ts`, `execution-raises-lifecycle-moments-5941.test.ts` |
| `publish_decision` | read (the decision parked by the host-inserted gate) | `execution-publish-gate.test.ts`; misuse: `oas-compiler-publishing-steps.test.ts` |
| the context step | core's loader injects its sub-flow; the ask pauses on core's context selector | `docker/wayflow/tests/test_context_subflow_injection.py`, `execution-raises-lifecycle-moments-5941.test.ts` |

## Stated limits

- **A marker is a claim.** The check proves that each marker exists, matches the
  declared road and sits in a file that names the kind. It does not prove that the
  test asserts what the marker says; review proves that.
- **`author none` cannot be proven.** The check verifies only that a named key is
  one the compiler reads.
- **The audit finder follows re-exports by a written form.** A file counts as
  re-exporting when it writes `export {` or `export *`. It also does not find a
  production file that states the audit moment without the coordinator entry (a
  second writer of the moment, for example a direct call of the store's moment
  writer). The coordinator is the moment's one writer by design; a second writer
  is not seen.
- **An ordinary agent gate states no moment** (`execution.ts`, the park of a
  WayFlow gate). Its card is read from the gate's durable record. The agent input
  card's moment road is proven by the setup questions and the context ask.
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
