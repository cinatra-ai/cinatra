# A run screen draws an agent's input only through the surface renderer

Check: `scripts/audit/run-step-field-registry-gate.mjs` (cinatra#5851, part of cinatra#5056).

## The rule

A screen that shows a run draws an input the agent asks for (a human-input step, a start
input, or the read-only replay of one) only through the surface renderer
(`A2UiSurfaceRenderer`, `packages/agents/src/a2ui-surface-renderer.tsx`).

On main, most of these inputs are drawn another way: the screen resolves the field through
the field renderer registry (`fieldRendererRegistry.resolve`,
`packages/agents/src/field-renderer-registry.ts`) and mounts the component the registry
returns. Each place that does so is an item. The items on main are recorded once; the list
may only shrink.

## What the check reads

- **Files.** `.ts`, `.tsx`, `.mts`, `.cts`, `.js`, `.jsx`, `.mjs` and `.cjs` under `src/**`
  and `packages/*/src/**`. Not read: test files (`*.test.*`, `*.spec.*`), the folders
  `__tests__`, `__fixtures__`, `__mocks__`, `__stubs__`, `test(s)`, `mock(s)` and
  `fixture(s)`, declarations (`.d.ts`), and `node_modules`, `.next` and `dist`. A file whose
  text does not contain the name `fieldRendererRegistry` is not parsed: every form below
  spells it.
- **Parse.** The TypeScript parser. Nothing is matched as text.
- **The registry.** The export `fieldRendererRegistry`, reached as
  - an identifier imported under that name, also when renamed
    (`import { fieldRendererRegistry as r } from …`), from any module;
  - a same-file alias of such an identifier (`const r = fieldRendererRegistry`, also
    `const r = x ?? fieldRendererRegistry`);
  - a destructured binding of that name (`const { fieldRendererRegistry } = await import(…)`);
  - a property of that name (`agents.fieldRendererRegistry` after a namespace import).
- **The item.** A call of `resolve` on the registry: `.resolve(…)`, `?.resolve(…)`,
  `["resolve"](…)`. That call picks the component that draws the field. `register` and
  `list` draw nothing and are not items.
- **The record.** Per file, `<scope>#<n>`. `<scope>` is the chain of named enclosing
  declarations, outermost first, joined by `.`: functions, classes, methods, and the
  variable or property that a function expression is assigned to (also through a wrapper
  call such as `useCallback(…)` or an immediately called function). It is `(module)` at the
  top level. `<n>` counts the items of that scope in the file, in source order. No line
  number is recorded, so moving unrelated lines does not change an item.

## Agent inputs and core's lifecycle cards

The check tells the two apart by the road, not by a name. The field renderer registry draws
only fields that an agent declares: the field of a gate, a start input, a sub-field of the
setup form. Core's own lifecycle cards (the artifact review card, the publish and
confirmation cards, and any other pause that core raises itself) are core components. They
do not resolve through the registry, and they are not asked to mount the surface renderer.
So a file that mounts a lifecycle card and resolves nothing has no item. The check names no
agent, no kind and no card.

Other registries are not this export and are not read: the result renderers of the artifact
views and the UI override registry, for example.

## Judgment

- A resolution that the list does not hold fails (a new screen that draws a step through the
  registry, or a second resolution in a recorded file).
- A recorded item that is gone fails until `--write-baseline` removes it. `--write-baseline`
  never adds an item.
- A list that is missing or malformed fails closed (exit 2). Each entry is
  `{ "issue": "cinatra#<n>", "count": <n>, "items": ["<scope>#<n>", …] }`.
- On a pull request, the list is compared with the base branch through the shared floor base
  guard (`lib/floor-base-guard.mjs`, variable `RUN_STEP_FIELD_REGISTRY_BASE`). A list that
  holds an item the base does not hold fails.

## The recorded list on main

| File | Items |
|---|---|
| `packages/agents/src/agent-hitl-screen-card.tsx` (the shared step card) | `AgentHitlScreenFields#1`, `resolveHitlGateEntry#1` |
| `packages/agents/src/agentic-run-panel.tsx` (the chat run card; it mounts the surface renderer only for a choice surface) | `AgenticRunPanel.hitlRendererEntry#1` |
| `packages/agents/src/orchestrator-stepper-panel.tsx` (the step panel of a flow's run page, and its read-only replay) | `HitlApprovalCard#1`, `ReadOnlyHitlReplay#1` |
| `packages/agents/src/grouped-setup-form-renderer.tsx` (the start inputs of a flow, field by field) | `GroupedSetupFormRenderer#1` |
| `packages/agents/src/schema-field-renderer.tsx` (the schema field renderer, which asks the registry first) | `SchemaFieldRenderer#1`, `SchemaFieldRenderer#2` |

8 items in 5 files.

The last two are components that the registry itself returns. Their resolutions are reached
only through a resolution of the first three files. They are recorded so that a new
resolution there is seen as well. Every item names cinatra#5851. The list is empty when
every run screen draws these inputs through the surface renderer (cinatra#5649).

## Stated limits (next stages)

- **A wrapper in another file.** A resolution is recorded where it is written. A screen that
  mounts a component whose own code resolves through the registry gets no item of its own.
  On main these wrappers are `SchemaFieldRenderer` (it asks the registry first),
  `GroupedSetupFormRenderer` (it resolves each start input) and, in the same file as its
  callers, `resolveHitlGateEntry` in the shared step card. The extension field renderer
  wrapper (`makeExtensionFieldRenderer`) does not resolve through the registry. No screen
  mounts `SchemaFieldRenderer` or `GroupedSetupFormRenderer` directly on main; the registry
  returns them. The mounts of such a component are not recorded yet.
- **A step drawn with neither road.** Mounting the schema-only floor renderer
  (`SchemaOnlyFloorRenderer`) directly draws a field without the registry and without the
  surface renderer. It is not read yet.
- **A deliberate disguise** is not caught: a resolution written as
  `list().find((e) => e.condition(…))`, a destructured `resolve`, or a registry handed in as
  a parameter under another name.

## Where it runs

The test of record (`scripts/audit/__tests__/run-step-field-registry-gate.test.mjs`) runs in
the root unit suite (`pnpm test:root`, the vitest include `scripts/audit/__tests__/**`, job
"Perpetual core invariants"). On a pull request it compares the list with the base.

```sh
node scripts/audit/run-step-field-registry-gate.mjs                  # check
node scripts/audit/run-step-field-registry-gate.mjs --report         # print the items
node scripts/audit/run-step-field-registry-gate.mjs --write-baseline # shrink the list
```
