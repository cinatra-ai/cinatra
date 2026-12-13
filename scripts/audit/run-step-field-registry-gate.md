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

What the list bounds is the number of items per file. The names inside a file may change.

- **A new item fails.** A file whose count grows fails with each name the list does not hold
  (a second resolution in a recorded file, in the same scope or in another one). A file that
  the list does not hold fails with each of its items (a new screen that draws a step through
  the registry), unless it is a moved recorded file (below).
- **A rename within a file is a re-key.** When a file's count does not grow, a changed name
  keeps the item's place: a renamed function, a renamed variable that a callback is assigned
  to, a call moved to another scope of the same file, a function extracted in the same file.
  The check fails until `--write-baseline` rewrites the name.
- **A moved or renamed file carries its items** when git reads it as a rename of a whole file
  that the list holds (`git diff -M`: git's default similarity of 50 %, status R, the old path
  gone; no copy detection), and its count does not grow against the old path's count. The
  entry keeps the issue that it names. The move must be known to git (`git mv`, or the new
  file added): an untracked new file is not paired with the old one.
- **A recorded item that is gone fails** until `--write-baseline` removes it.
- `--write-baseline` rewrites re-keys and moves and removes gone items. It never adds an item,
  never raises a file's count, and never adds a file that is not a moved recorded file.
- Renames are read from the last commit that changed the list to the working tree (the check
  of the tree and `--write-baseline`), and from the base to the working tree (the base
  comparison). Without a checkout no rename is read, and a moved file reads as a new one.
- A list that is missing or malformed fails closed (exit 2), and so does a source file that
  cannot be read. Each entry is
  `{ "issue": "cinatra#<n>", "count": <n>, "items": ["<scope>#<n>", …] }`.
- On a pull request, the list is compared with the base branch through the shared floor base
  guard (`lib/floor-base-guard.mjs`, variable `RUN_STEP_FIELD_REGISTRY_BASE`, else
  `GITHUB_BASE_REF`, read as `origin/<branch>`; a run that is no pull request has no base).
  The guard reads the base's copy of the list and, when that shows growth and the base moved
  since the change branched off, the copy at the merge base. Growth is the rule above, read
  against the base's copy with the renames from that base: a count that grows per file or per
  renamed pair, or a file that has no origin at the base. A shrink passes; an unchanged count
  with changed names passes; growth never passes. A base that holds neither the list nor the
  check is the introducing change, and its list is the seed.

Why a new call cannot hide behind a rename: the count of the renamed pair is bounded by the
old path's count, a file is paired with at most one old path and only when the old path is
gone, and a file that git does not read as a whole-file rename has no origin, so each of its
items is new.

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

## Stated limits

These are not read. The first two are next stages; the others are limits of this check.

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
- **A helper in another file.** A function written in another file that calls `resolve` for
  its caller is recorded in its own file (when that file is read), never at the caller. A new
  caller of an existing helper adds no item.
- **Forms that are not read:** `.bind`, `.call` or `.apply` on the resolve method
  (`fieldRendererRegistry.resolve.call(…)`); an alias by a later assignment
  (`let r; r = fieldRendererRegistry`); a default parameter or a class field that holds the
  registry (`function A(r = fieldRendererRegistry)`, `reg = fieldRendererRegistry` in a
  class); a re-export of the registry under another name (`export { fieldRendererRegistry as
  fields }`, then `import { fields }`).
- **Files that are not read:** folders named `test(s)`, `mock(s)` or `fixture(s)` (and the
  other test folders above) anywhere under the two source roots, and every file outside
  `src/**` and `packages/*/src/**`. The file list is git's view: tracked files and untracked
  files that are not ignored; an ignored file is not read.
- **The count per file is bounded, not the call sites.** A change that removes one call and
  adds another in the same file reads as a re-key. A call moved from one file to another is a
  new item in the other file, also when its old file loses it, unless the whole file moved.
  A move with more edits than git's rename detection accepts in the same change reads as a
  gone file and a new one: move the file in one change and edit it in a later one.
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
