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
- The run decides a pause's facts once, where it records the pause (`execution.ts`: the
  context ask predicate on the gate's message, the step's declared review marker, the publish
  gate's node; a setup question is the agent's own input), and writes them into the pause's
  schema under `x-gate-pause-facts` (`GATE_PAUSE_FACTS`, with its writer and reader in
  `packages/agent-ui-protocol/src/a2ui-messages.ts`), replacing any value the step's own
  schema brought. Every reader reads them from there and derives nothing: the surface adapter
  (`readStepSurfacePause` in `onInterrupt`) and the run panel, which hands them to the shared
  mount. A pause recorded without them gets no surface and keeps the card's ordinary screen.
- The facts are complete or absent, never partial. `StepSurfacePause` holds all three facts,
  required, and carries a brand declared and never exported: its one producer is
  `readStepSurfacePause`, which validates the stored record (each fact the record's own key and
  a boolean) and otherwise gives nothing. The ruling, the adapter and the mount take only that
  value, so a hand-built or incomplete object does not compile, and the ruling admits a pause
  only where each fact is recorded as false.
- The shared mount (`GateSurfaceMount`) takes the pause's facts as a required prop and draws
  nothing unless core's ruling says yes. The run panel chooses the mount only where core's
  ruling admits the recorded facts, so a refused pause keeps its ordinary screen.

The type-level lines that must not compile are in
`packages/agents/src/__tests__/step-surface-border-by-construction-5941.test.tsx`
(`@ts-expect-error`): a weakened brand turns each of them into a typecheck error.

## By behaviour

The same test file iterates the ruling's own path table (a path without a test row fails)
and, with core's real ruling, shows for every path that an agent's question publishes and
that a context ask, an artifact review, a publish gate and a pause without facts publish
nothing; that the run's own frames are published; that the mount draws an agent's question
and nothing for the three denied pauses. `choice-gate-root-flow-5666.test.ts` shows that the
run builds its adapter with core's ruling and records the pause's facts in its schema.
`pause-facts-recorded-once-5941.test.tsx` goes end to end: a compiled step, the real run's
recording, the real adapter and the real run panel; a pause recorded without facts keeps an
ordinary screen that can be answered.

## Stated limits

A cast to `StepSurfaceAnswer`, `StepSurfaceRuling` or `StepSurfacePause` outside its one
producer, or a surface published around the adapter through another channel, is deliberate
and visible in review; neither the type nor the tests stop it.

The input step check (`scripts/audit/input-step-surface-gate.mjs`) has no run, and so no values
to classify a pause by: it builds the adapter with core's ruling and hands the facts of an
agent's question for every step it reads, so its result is the one it had before. It does not
judge whether a step is one of the host's lifecycle pauses: a context step that carries a
translator would be read as carrying a surface, as before. The next stage is cinatra#5988 (a
step of an agent that names the host's context selector is refused at compile time); the count
of context steps goes to zero with cinatra#5944.
