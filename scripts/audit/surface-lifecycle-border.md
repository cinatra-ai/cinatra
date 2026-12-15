# A surface of step data fills only the agent input card

Check: `scripts/audit/surface-lifecycle-border-gate.mjs` (cinatra#5941, stage 1; part of
cinatra#5056).

## The rule

The lifecycle is core's. Its cards are a closed set of kinds (`LIFECYCLE_CARD_KINDS`) and its
moments a closed set (`LIFECYCLE_MOMENTS`), both in
`packages/agent-ui-protocol/src/renderable-views/lifecycle-cards.ts`. A surface of step data
(the choice or form surface an agent's flow declares, published by the A2UI adapter and drawn
by the shared surface mount) fills only the body of the agent input card
(`agent_hitl_screen`), at the moment the agent pauses to ask (`hitl`). That moment is a
mid-run step and also a setup question (`setup-<runId>`, a required start input the agent
declares, asked before the flow starts): the run states it as the `hitl` moment itself
(`onAgentHitl` in `execution.ts`) and core draws it in the agent input card. Core keeps the
card's frame and Continue either way.

A pause of another lifecycle class keeps core's card:

- a context ask (the run reads the gate's message with `isContextSelectorInterruptPayload`;
  a screen reads the gate's values with the same predicate): core's context step;
- an artifact review (the step declares `cinatra.artifactReview.targetsInput`; a screen reads
  the lifecycle card ref the run emits with the review): core's review card;
- a host-inserted publish gate (`cinatra_publish_gate__<node>`): core's publish card.

One function answers it from those predicates: `pauseMayCarryStepSurface` in
`packages/agents/src/hitl-gate-submit.ts`. It holds a ruling for every card kind
(`STEP_SURFACE_CARD_RULING`) and every moment (`STEP_SURFACE_MOMENT_RULING`); only the agent
input card and the `hitl` moment carry a surface. The run asks it where it publishes
(`execution.ts`: the adapter's form reader and the published choice) and the shared mount asks
it before it looks at a surface (`selectGateSurface` in
`packages/agents/src/agent-hitl-screen-card.tsx`).

## What the check reads

Core only. It reads no extension, keeps no word list and no recorded list: main passes with
nothing recorded.

- **The closed sets.** The string elements of the array literals `LIFECYCLE_CARD_KINDS` and
  `LIFECYCLE_MOMENTS` in `lifecycle-cards.ts`.
- **The ruling.** The property names of the object literals `STEP_SURFACE_CARD_RULING` and
  `STEP_SURFACE_MOMENT_RULING`, and the body of the function `pauseMayCarryStepSurface`, in
  `hitl-gate-submit.ts`.
- **Files.** `.ts` and `.tsx` under `src/**` and `packages/*/src/**` in git's view of the
  checkout. Not read: test files (`*.test.*`, `*.spec.*`), the folders `__tests__`,
  `__fixtures__`, `__mocks__`, `__stubs__`, `test(s)`, `mock(s)` and `fixture(s)`,
  declarations (`.d.ts`), `node_modules`, `.next` and `dist`. A file whose text names none of
  `A2UiAdapter`, `onInterrupt`, `selectGateSurface` and `GateSurfaceMount` is not parsed.
- **Parse.** The TypeScript parser.
- **The publishing side.** Each `new A2UiAdapter(…)` and each `….onInterrupt(…)` call.
- **The mount side.** The function declaration `selectGateSurface` and each JSX element
  `<GateSurfaceMount …>`.

## What it refuses

- **R1.** A card kind or moment of the closed set without a ruling; a ruling for a kind or
  moment the set does not hold; a function `pauseMayCarryStepSurface` that is missing or reads
  neither ruling. (The ruling objects are also typed `satisfies Record<LifecycleCardKind, …>`
  and `Record<LifecycleMoment, …>`, so the type check refuses a missing ruling too.)
- **R2.** An adapter given a form reader (its fifth argument) whose expression does not call
  `pauseMayCarryStepSurface`.
- **R3.** An `onInterrupt` call that passes a choice (a sixth argument other than `undefined`)
  outside the then-branch of an `if`, the right side of an `&&` or the true branch of a `?:`
  whose condition calls the function. A call that hands on a choice it received as a
  parameter of its own function (the dual adapter's forward) decides nothing and is not read.
- **R4.** A `selectGateSurface` that can return something other than `undefined` before an
  `if` that calls the function and returns.
- **R5.** A `<GateSurfaceMount>` whose `surface` is not a call of `selectGateSurface` or a
  `const` of the same file initialised by one.

## Stated limits

The check reads what an ordinary change does; a change made to slip past it on purpose is
not caught:

- The function is recognised by its name. A call of it whose result is ignored (an `if` that
  calls it and does nothing with the answer, or a reader that calls it and reads the form
  anyway) passes.
- A form reader passed by a variable that holds a guarded reader is refused (R2 reads the
  argument's own expression); a reader passed some way other than the constructor's fifth
  argument (a subclass, a setter) is not read.
- An `onInterrupt` whose choice is a parameter of its function is read as a forward, also
  when that function is the one that decides.
- The mount is read only as JSX of the name `GateSurfaceMount`; `createElement`, a renamed
  import or a component that renders the surface renderer itself is not read.
- The function's own answer (which predicates it asks) is held by its tests
  (`packages/agents/src/__tests__/step-surface-lifecycle-border-5941.test.tsx`), not by this
  check.

Not in this stage: the host's Continue floor around a mounted surface (the mount draws the
surface's own button today; stage 2).

## Where it runs

The test of record (`scripts/audit/__tests__/surface-lifecycle-border-gate.test.mjs`) runs in
the root unit suite (`pnpm test:root`, the vitest include `scripts/audit/__tests__/**`), as the
input step surface check and the run step field registry check do.

```sh
node scripts/audit/surface-lifecycle-border-gate.mjs   # check
```
