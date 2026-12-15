# A surface of step data fills only the agent input card

cinatra#5941 (part of cinatra#5056). Held by construction (the type check) and by
behaviour (tests); no script reads source for it. Both run in CI: `pnpm typecheck` and
the agents package's tests.

## The rule

The lifecycle is core's: a closed set of card kinds (`LIFECYCLE_CARD_KINDS`) and moments
(`LIFECYCLE_MOMENTS`) in `packages/agent-ui-protocol/src/renderable-views/lifecycle-cards.ts`.
A surface of step data (a declared choice, a form step, the grouped collection of the outer
agent's inputs, a presentation the step embeds, a mid-run translator of the step's output)
fills only the body of the agent input card (`agent_hitl_screen`) at the moment the agent
pauses to ask (`hitl`): a mid-run step or a setup question. A context ask, an artifact
review and a host-inserted publish gate keep core's card.

Core's ruling answers it: `pauseMayCarryStepSurface` in
`packages/agents/src/hitl-gate-submit.ts`, with a ruling for every card kind
(`STEP_SURFACE_CARD_RULING`), every moment (`STEP_SURFACE_MOMENT_RULING`) and every
publishing path (`STEP_SURFACE_PATH_RULING`), each typed `satisfies Record<…, boolean>` over
its closed set.

## By construction

- Core's answer has a type of its own, `StepSurfaceAnswer`
  (`packages/agent-ui-protocol/src/a2ui-choice-translator.ts`): a boolean branded with a
  symbol that is declared and never exported. Nothing makes one without a cast; core's
  ruling module makes them, in the ruling and in its `runFrame` answer (the run's own frames).
- The surface adapter (`A2UiAdapter`) takes the ruling as a required constructor argument
  of type `StepSurfaceRuling`. Its publish callback is a constructor parameter, not a field:
  the one publishing function `emit`, made in the constructor, is the only code of the
  class that can reach it, and it takes only core's answer. So a path that computes its own
  answer (`pause !== undefined`, `true`), a path that forgets the ruling, and an adapter built
  without core's ruling do not compile.
- The run hands the pause's facts on every `onInterrupt` call, read with its own predicates
  (`execution.ts`: the step's declared review marker, the context ask predicate on the gate's
  message, the publish gate's node, the setup id). A call without facts publishes nothing.
- The shared mount (`GateSurfaceMount`) takes the pause's facts as a required prop and draws
  nothing unless core's ruling says yes. The run panel hands it facts core put on the gate:
  its review redirect reading, its publish gate reading, the kind of the renderer binding.

The type-level lines that must not compile are in
`packages/agents/src/__tests__/step-surface-border-by-construction-5941.test.tsx`
(`@ts-expect-error`): a weakened brand turns each of them into a typecheck error.

## By behaviour

The same test file iterates the ruling's own path table (a path without a test row fails)
and, with core's real ruling, shows for every path that an agent's question publishes and
that a context ask, an artifact review, a publish gate and a pause without facts publish
nothing; that the run's own frames are published; that the mount draws an agent's question
and nothing for the three denied pauses. `choice-gate-root-flow-5666.test.ts` shows that the
run builds its adapter with core's ruling and hands the pause's facts.

## Stated limits

A cast to `StepSurfaceAnswer` or `StepSurfaceRuling` outside core's ruling module, or a
surface published around the adapter through another channel, is deliberate and visible in
review; neither the type nor the tests stop it.
