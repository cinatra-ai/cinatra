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
  takes the ruling as a required constructor parameter (typed `StepSurfaceRuling`; the protocol
  package receives it and does not import the agents package; a caller the type check does not
  see and that passes none makes the constructor throw). `onInterrupt` takes the pause's facts
  (`StepSurfacePause`) from the run. Every path that publishes a surface of step data (a
  declared choice; a form step, read by the injected form reader) asks the ruling with those
  facts first and publishes nothing when it says no or when the run gave no facts. The run
  reads the facts with its own predicates (`execution.ts`): the review marker of the step's
  declaration, the context ask predicate on the gate's message, the publish gate's node.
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
- **R2, the adapter, one file** (`a2ui-adapter.ts`), read with the TypeScript parser. The class
  `A2UiAdapter` must have a constructor parameter typed `StepSurfaceRuling` that is required
  (no `?`, no default). In the class, every call of a function imported from the choice
  translator module (`./a2ui-choice-translator`: the translators of step data) and every call
  of the injected form reader (the parameter typed `FormStepReader`) must lie under a
  condition (`if`, `?:`, `&&`) that reads the ruling: a call of that parameter, or a `const` of
  the method whose value reads it (followed through other such consts).
- **R3, every construction.** Every `new A2UiAdapter(…)` in the `.ts` and `.tsx` files under
  `src/` and `packages/*/src/` (tests, fixtures, mocks and declarations left out) must pass, as
  its ruling (the fourth argument), core's function: an identifier or a namespace member that
  resolves, through the file's imports, the modules' re-exports (`export { … } from`,
  `export * from`) and tsconfig's `paths`, to `pauseMayCarryStepSurface` declared in
  `hitl-gate-submit.ts`. The resolution is the parser's, not the type checker's: a program over
  the run executor's whole import graph is too large for this check.
- **R4, the mount, one file** (`agent-hitl-screen-card.tsx`). `GateSurfaceMount` must take a
  required prop `pause` and, among its top-level statements, return when
  `pauseMayCarryStepSurface(pause)` says no.
- **R5, the Continue floor** (cinatra#5943, property 5 of cinatra#5941). Every JSX element
  `<A2UiSurfaceRenderer>` in the production files must carry a `floor` attribute that draws
  the control the agent input card draws for every agent step: the element that
  `AgentHitlScreenContinue` returns, read from the card itself. The card supplies the frame
  and the control floor (`specs/app-lifecycle-cards.html` §V.1). Given a floor, the renderer
  draws no send control of the surface's own (a failed read's Try again stays in its alert),
  and the floor sends the surface's answer, held while the answer would be refused. The
  published surface still carries its send button: it is the step's declaration of its answer
  (which picks and which fields the action reads), through which the surface reader and the
  answer readers resolve the answer; no mount draws it.

## Stated limits

The check reads what an ordinary change does; a change made to slip past it on purpose is not
caught:

- R2 recognises the step data paths by the module they are imported from and the reader by
  its type; a translator of step data defined in another module, or a reader handed in another
  way, is not read. A condition that reads the ruling and ignores its answer passes.
- R3 resolves names through imports and re-exports; a value passed through a variable, a
  wrapper function or a default export is refused (a false refusal, not a pass).
- R4 reads the one mount by its name; another component that renders the surface renderer
  itself is not read.
- R5 recognises the floor by the tag of the card's control; a floor that draws that control
  and ignores what the surface reports (`held`, `press`) passes, and a renderer mounted through
  `createElement` or under another name is not read.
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
