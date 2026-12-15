# A surface of step data fills only the agent input card

Check: `scripts/audit/surface-lifecycle-border-gate.mjs` (cinatra#5941, stage 1; part of
cinatra#5056).

## The rule

The lifecycle is core's. Its cards are a closed set of kinds (`LIFECYCLE_CARD_KINDS`) and its
moments a closed set (`LIFECYCLE_MOMENTS`), both in
`packages/agent-ui-protocol/src/renderable-views/lifecycle-cards.ts`. A surface of step data
(the choice or form surface an agent's flow declares) fills only the body of the agent input
card (`agent_hitl_screen`), at the moment the agent pauses to ask (`hitl`). That moment is a
mid-run step and also a setup question (`setup-<runId>`, a required start input the agent
declares): the run states it as the `hitl` moment itself (`onAgentHitl` in `execution.ts`).
Core keeps the card's frame and Continue either way.

A pause of another lifecycle class keeps core's card: a context ask, an artifact review, a
host-inserted publish gate, and every other lifecycle kind of the closed set.

Core's ruling answers it: `pauseMayCarryStepSurface` in `packages/agents/src/hitl-gate-submit.ts`,
with a ruling for every card kind (`STEP_SURFACE_CARD_RULING`) and every moment
(`STEP_SURFACE_MOMENT_RULING`), both typed over the closed sets.

## By construction

- **The surface adapter asks.** `A2UiAdapter` (`packages/agent-ui-protocol/src/a2ui-adapter.ts`)
  takes the ruling as its last constructor parameter (typed `StepSurfaceRuling`; the protocol
  package receives it and does not import the agents package). Without one it refuses every
  pause; every construction in production passes core's (R3). `onInterrupt` takes the pause's
  facts (`StepSurfacePause`) from the run on every call, the setup questions included. Every
  path that publishes a surface for a pause asks the ruling with those facts and its path,
  and hands its frames to the one publishing function, which publishes nothing without a yes
  (a pause with no facts gets none). The paths, all surfaces of an agent's step drawn from that
  step's data, each ruled on in `STEP_SURFACE_PATH_RULING`: a declared choice, a form step, the
  grouped collection of the agent's own inputs, a presentation the step embeds, and a mid-run
  translator of the step's output. The run reads the facts with its own predicates
  (`execution.ts`): the review marker of the step's declaration, the context ask predicate on
  the gate's message, the publish gate's node.
- **The mount asks.** `GateSurfaceMount` (`packages/agents/src/agent-hitl-screen-card.tsx`)
  takes the pause's facts as a required prop and draws nothing when the ruling says no. The
  run panel hands it facts core put on the gate, never a key of the step's values: its own
  review redirect reading (`markedReviewGate`: the review redirect renderer id that the run
  sets for a review), its publish gate reading (`parkedAtPublishGate`) and the kind the gate's
  renderer binding declares (a context ask's renderer is the binding core resolves for its
  context step).

So no call site can publish or draw for a ruled-out pause, whatever its shape: a forwarded
choice, a named reader and an early return are all fine, and the check does not read them.

## What the check reads

Core only. No extension, no word list and no recorded list: main passes with nothing recorded.

- **R1, the closed sets and the ruling.** The string elements of `LIFECYCLE_CARD_KINDS` and
  `LIFECYCLE_MOMENTS`; the property names of the two ruling objects; the body of
  `pauseMayCarryStepSurface`. Refused: a kind or moment without a ruling, a ruling the set does
  not hold, a function that reads neither ruling.
- **R2, the adapter, one file** (`a2ui-adapter.ts`), read with the TypeScript parser: four plain
  facts that do not depend on how a guard is written. (a) The constructor takes a parameter
  typed `StepSurfaceRuling`; its default, if it has one, is a function of the file whose body
  is `return false;` (the adapter then refuses every pause). (b) The publish callback (the
  constructor parameter typed as a function of one `A2UiMessage`) is called in exactly one
  method of the class: the publishing function. Every path, the run's own frames included,
  hands its frames to it. (c) That function's first statement is the one fixed form
  `if (<answer> !== true && <answer> !== RUN_FRAME) return;` on its first parameter: it
  publishes a pause's surface only on the ruling's yes, and the run's own frames (created,
  deleted, the run's state snapshot, on the run's own surface id). (d) No call hands it a
  literal `true`, and no call inside `onInterrupt` hands it the run's own frame. An early
  return, an `if`, a conditional or a helper before the call are all fine: the check does
  not read them.
- **R3, every construction.** Every `new A2UiAdapter(…)` in the `.ts` and `.tsx` files under
  `src/` and `packages/*/src/` (tests, fixtures, mocks and declarations left out) must pass, as
  its ruling (the sixth and last argument), core's function: an identifier or a namespace member that
  resolves, through the file's imports, the modules' re-exports (`export { … } from`,
  `export * from`) and tsconfig's `paths`, to `pauseMayCarryStepSurface` declared in
  `hitl-gate-submit.ts`. The resolution is the parser's, not the type checker's: a program over
  the run executor's whole import graph is too large for this check.
- **R4, the mount, one file** (`agent-hitl-screen-card.tsx`). `GateSurfaceMount` must take a
  required prop `pause` and, among its top-level statements, return when
  `pauseMayCarryStepSurface(pause, …)` says no.

## Stated limits

The check reads what an ordinary change does; a change made to slip past it on purpose is not
caught:

- R2 holds where the frames are sent, not what is asked: a path that hands the publishing
  function an answer computed some other way than the ruling (a variable that holds `true`)
  passes, and a publish callback reached under another name (an alias of `this.publish`) is
  not read.
- R3 resolves names through imports and re-exports; a value passed through a variable, a
  wrapper function or a default export is refused (a false refusal, not a pass).
- R4 reads the one mount by its name; another component that renders the surface renderer
  itself is not read.
- What the ruling answers for each class, and the facts the run and the panel hand it, are
  held by the tests (`packages/agents/src/__tests__/step-surface-lifecycle-border-5941.test.tsx`),
  not by this check.

## Where it runs

The test of record (`scripts/audit/__tests__/surface-lifecycle-border-gate.test.mjs`) runs in
the root unit suite (`pnpm test:root`, the vitest include `scripts/audit/__tests__/**`), as the
input step surface check and the run step field registry check do.

```sh
node scripts/audit/surface-lifecycle-border-gate.mjs   # check
```
