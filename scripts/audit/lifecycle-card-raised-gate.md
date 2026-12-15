# Lifecycle card raised check

`scripts/audit/lifecycle-card-raised-gate.mjs` (cinatra#5941, part of cinatra#5056).

## The rule

Every card of core's closed set (`LIFECYCLE_CARD_KINDS` in
`packages/agent-ui-protocol/src/renderable-views/lifecycle-cards.ts`) is raised by
core at its moment, and a test proves it. Where a flow author can write a
declaration that touches the card, a test proves the compiler refuses its misuse,
so no step an author writes stands in for the card. The context step is not a kind
of the set (it pauses through the agent input card), and it needs a raising test
too. A kind without these fails, so a seventh kind cannot arrive unprotected.

## What the check reads

- **The kinds and the moments.** The array literal `LIFECYCLE_CARD_KINDS` and the
  object literal `LIFECYCLE_MOMENT_CARD_KIND` (moment to kind), read with the
  TypeScript parser.
- **The entries.** In `packages/agents/src/lifecycle-coordinator.ts`, every
  exported function states a moment when its body, or the body of a top-level
  function of the same file that it calls (followed to any depth), passes an
  object literal with `moment: "<moment>"` as an argument of a call. A returned
  answer that names a moment does not count.
- **Whether the run states a moment.** A moment is stated when a production file
  (`.ts` and `.tsx` under `packages/*/src/**` and `src/**`, no test file, not the
  coordinator) imports one of its entries from a module whose specifier ends in
  `lifecycle-coordinator` and calls it.
- **The road of a kind.** A kind whose moment is stated is raised by that
  **moment**. Every other kind (no moment in the table, or a moment no production
  code states) is raised by a **read** of its own record.
- **The tests.** Every test file (`__tests__/` folders, `*.test.*` and `*.spec.*`
  under `packages/`, `src/` and `scripts/`, and `docker/wayflow/tests/test_*.py`),
  and three markers in them:
  - `lifecycle-card-raised: <kind> by <moment|read> author <key|none>` on a test
    that proves the kind is raised by that road. `author` names the
    `metadata.cinatra` key a flow author writes to touch the kind, or `none`.
  - `lifecycle-card-misuse: <kind>` on a test that proves the compiler refuses
    an author's misuse of that key.
  - `lifecycle-step-raised: context` on a test that proves the context step is
    raised.

## What fails

1. A kind with no `lifecycle-card-raised` marker. A marker that names no kind of
   the set.
2. A marker whose road is not the kind's road. If a moment marker names a moment
   that no production code states, the check fails. If the run states the moment
   and the only marker is a read marker, the check fails too.
3. A moment marker in a file that names none of the moment's entries. A read
   marker in a file that does not name the kind. The marker lines themselves
   are not read for these names.
4. An `author` key that `packages/agents/src/oas-compiler.ts` does not read. A
   kind with an author key and no `lifecycle-card-misuse` marker.
5. No `lifecycle-step-raised: context` marker.

The check keeps no recorded list and names no extension.

## The roads on main

| Kind | Road | Proof |
|---|---|---|
| `artifact_review_gate` | moment `review` (`onRunStoppedAtReviewGate`, the marked review gate in `execution.ts`) | `execution-raises-lifecycle-moments-5941.test.ts`; misuse: `choice-gate-root-flow-5666.test.ts` (a choice on a review gate) |
| `verification_summary` | read: the review page reads the audit row and draws `VerificationSummaryCard` | `verification-view.test.tsx` |
| `recommendation_hold` | moment `recommendation` (`launchAgentRun`) | `lifecycle-coordinator-raises-cards-5941.test.ts` |
| `trigger_schedule_proposal` | moment `schedule` (`stateRunScheduleMoment`, called by the executor) | `lifecycle-coordinator-raises-cards-5941.test.ts` |
| `agent_hitl_screen` | moment `hitl` (`onAgentHitl`: the setup questions and a context ask) | `execution-setup-raises-hitl-moment-5941.test.ts`, `execution-raises-lifecycle-moments-5941.test.ts` |
| `publish_decision` | read: the host-inserted publish gate parks a decision record every host reads | `execution-publish-gate.test.ts`; misuse: `oas-compiler-publishing-steps.test.ts` (a misplaced flag, the reserved gate name) |
| the context step | core's loader injects its sub-flow; the ask pauses on core's context selector | `docker/wayflow/tests/test_context_subflow_injection.py`, `execution-raises-lifecycle-moments-5941.test.ts` |

## Stated limits

- **The audit moment is not stated by a run today.** `onReviewedWorkChanged` has no
  production caller, so the verification card is raised by the page's read of the
  audit row. The check holds this in both directions. If a production caller
  appears, the kind's road becomes the moment, and a moment test is required. If
  the read test goes, the kind has no raising test.
- **A marker is a claim.** The check proves that each marker exists, names its
  road truthfully and sits in a file that names the entry or the kind. It does not
  prove that the test asserts what the marker says. Review proves that.
- **`author none` cannot be proven.** The check verifies that a named key is one
  the compiler reads. It cannot tell that no key touches a kind marked `none`.
- **An ordinary agent gate states no moment** (`execution.ts`, the park of a
  WayFlow gate). Its card is read from the gate's durable record. The agent input
  card's moment road is proven by the setup questions and the context ask.
- **The loader test runs in "Validate Agent Definitions"**, which runs on a pull
  request only for its listed paths and is not a required context. The run's side
  of the context step is in the root suite.

## Where it runs

The check runs in the root vitest suite (`pnpm test:root`) through its test of
record, `scripts/audit/__tests__/lifecycle-card-raised-gate.test.mjs`. It also
runs on its own:

```
node scripts/audit/lifecycle-card-raised-gate.mjs
```
