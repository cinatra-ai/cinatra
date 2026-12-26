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

## The rule `mounts`: a screen that mounts a component that resolves

A component whose own code resolves through the registry draws an agent's input through the
registry wherever it is mounted. A screen that mounts it has an item of its own, under the
list's `mounts`. Stage 3 read ONE exact form (the form `file`); stage 4 adds the forms
`package`, `re-export` and `alias`, the forms the product itself uses on main. Everything
outside them is refused: the check reads nothing there, records nothing and never fails on
it. Each form left out is listed under "Not read by the rule `mounts`" below.

- **The file-wide rule (no scope analysis).** A name is read only when the file declares it
  exactly once. A declaration is any value declaration anywhere in the file: a variable
  (also of a `for` statement or a catch clause), a parameter, a destructured binding, a
  function, a class, an enum, a namespace, the name of a function or class expression, an
  import. Names in a type position and type-only imports do not count. A file that
  declares the name a second time, in any scope, is out of this stage for that name.
- **Which components count.** They are derived from the code, never listed: a top-level
  `export function C`, `export class C`, or `export const C = ` an arrow function or a
  function expression, whose code holds, in a position that runs, a call
  `fieldRendererRegistry.resolve(…)` (or `fieldRendererRegistry?.resolve(…)`) on the plain
  import `import { fieldRendererRegistry } from "…"`, or a use of a top-level function,
  class or such `const` of the same file that does. `C`, each such helper and
  `fieldRendererRegistry` fall under the file-wide rule. A use of a helper is exactly two
  forms: a call whose callee is the plain helper name (`helper(…)`, `helper?.(…)`), and a
  JSX element whose tag is the plain helper name (`<Helper …>`, a helper that is a component
  is used by mounting it). Every other reference is no use and passes nothing on:
  `helper.name`, `helper` passed as a value or a prop, `typeof helper`, an array or object
  holding it, `new helper()`, a tagged template, a label, a type position. The registry
  itself counts only as the exact call `fieldRendererRegistry.resolve(…)` (or
  `?.resolve(…)`), one of the call forms the rule `items` reads; its other forms are listed
  below.
- **The module (form `file`).** A specifier `./…`, `../…` or `@/…` (the `src/` folder) that names a FILE:
  after joining and normalizing, the specifier is read in two disjoint cases and nothing
  else. The file kinds are ONE list, the one the scan itself reads (`FILE_EXTENSIONS` in the
  check): `.ts`, `.tsx`, `.mts`, `.cts`, `.js`, `.jsx`, `.mjs`, `.cjs` (`tsconfig.json`
  allows the TypeScript kinds and `allowJs`).
  1. **An explicit extension of the list** (`"./card.mts"`, `"./card.js"`): the only
     candidate is exactly that path. If it is no file, the specifier is not resolved: no
     item, no failure. An extension is never appended to it and it is never read as another
     kind: `"./card.js"` is the file `card.js`, not `card.ts` and not `card.js.ts`.
  2. **Every other specifier**, dotted or not (`"./card"`, `"./card.view"`,
     `"./card.css"`): the candidates are `<path><ext>` for each extension of the list, in the
     order of the list; the first existing file. A bare `"./card"` with `card.ts` and
     `card.js` present names `card.ts`; `"./card.view"` names `card.view.tsx`; `"./card.css"`
     names `card.css.ts` only when such a file exists, otherwise nothing. This is the
     check's own fixed order; it is not claimed to equal a bundler's resolution (neither
     `tsconfig.json` nor the Next config sets one).

  Also unresolved: a trailing `/` (`"./card/"`), the specifier `.` or `..`, an import that
  needs an `index` file, a query or a hash, and a path that leaves the repository root (or,
  for `@/`, the `src/` folder).
- **The module (form `package`, stage 4).** A package specifier `<name>` or
  `<name>/<subpath>` whose `<name>` is the `name` of exactly one `packages/*/package.json`,
  read through that file's `exports` and nothing else:
  - a string `exports` names the file for `<name>` itself;
  - an object whose keys all start with `.` is looked up by the exact key `.` or
    `./<subpath>` (a `*` key is never matched);
  - the value must be a string `./…` that names, inside the package folder, a file of one of
    the eight kinds, exactly that path (nothing is appended).

  Unresolved: every other `exports` form (conditions such as `import`/`default`, arrays,
  `null`, patterns), a package without `exports` (`main`, `types`), a subpath that `exports`
  does not name, a `.` or `..` segment, a name that two packages carry, packages outside
  `packages/*`, and `tsconfig.json` paths (on main they name the same files as `exports` for
  the subpaths read here). A `package.json` under `packages/*` that does not parse fails
  closed.
- **Named re-exports (form `re-export`, stage 4).** When the module the specifier names does
  not declare the component, its statement `export { C } from "<spec>"` is followed (`C` not
  renamed, not type-only, and the only export of the name `C` in that module), `<spec>` read
  by the two module forms above, from module to module up to the declaring file (no module
  twice). The modules followed are files the scan reads.
- **The item.** A file other than the component's own file imports the component plainly
  (`import { C } from "<module>"`; not `import type`, not `{ type C }`, not renamed), the
  module names the declaring file (directly or through named re-exports), `C` falls under the
  file-wide rule in the mounting file (its one declaration is that import), and the file
  mounts `C` as a JSX element (`<C …>` or `<C/>`).
- **A same-file alias (form `alias`, stage 4).** `const S = C`, also `const S = x ?? C`,
  `const S = x || C` and `const S = c ? x : C`, and an alias of such an alias, where `C` is
  such an import and `S` is declared exactly once in the file (the file-wide rule). A JSX
  element `<S …>` is a mount of `C`. When both sides name such a component, the first side in
  source order is the one recorded.
- **The files read for mounts** are exactly the files the rule `items` reads (see "What the
  check reads"): no folder is left out for mounts alone.
- **The record.** Per file, `<scope>:<component>#<n>`: the scope of the mount (as for the
  first rule), the component's declared name (the imported name, also for a mount through an
  alias), and the count of that pair in the file. `--report` prints the forms of each mount.
- **The judgment** is the one of the first rule below, per rule: a count that grows fails, a
  rename is a re-key, a gone mount shrinks the list, and the base comparison refuses growth.
  A base list from before this rule (no `mounts`) holds no judgment for it: the change that
  introduces the rule seeds it. A list without `mounts` fails closed.
- **The forms against the base.** The list names the forms its mounts were read in
  (`mountForms`: exactly `file`, `package`, `re-export`, `alias`; any other value fails
  closed). A base list without `mountForms` was read in the form `file` only. On the base
  comparison, a mount the list adds that the scan of the tree reads in a form the base's list
  does not name is the seed of that form, and the guard prints it; every other mount the list
  adds is growth, as before.
- **The registry road.** The first rule reads the registry by its name from any module, so a
  registry imported through a package specifier or a re-export, or aliased, is an item. The
  derivation of a component reads the plain import `{ fieldRendererRegistry }` from any
  specifier. On main every file that reaches the registry imports it plainly by a relative
  path: no registry form of stage 4 occurs there.

## The rule `floor`: core's Continue below a step's surface

cinatra#5943, check 5 of cinatra#5941. A step's surface fills only the body of core's card.
The answer is sent by core's Continue, which stands below the surface; the surface draws no
send control of its own. Two ordinary changes would break that, and each has its check:

1. A screen mounts the surface renderer without core's Continue as its `floor`. The renderer
   then draws the surface's own button, or nothing. Read from the code in one written form,
   below.
2. The renderer draws a send control although it has a `floor`. Held by behaviour: the test
   file draws the product's renderer with a stand-in floor, over the frames the product's own
   translators publish, and lists every button it draws: the option marks and, for a failed
   read with a retry, its retry are the only ones.

Nothing is recorded for this rule: a finding always fails, and `--write-baseline` fails on it
too and writes nothing.

### Scope

- **Files.** The files the rule `items` reads (see "What the check reads").
- **Identity.** The surface renderer and core's Continue are each identified by their one
  module: the module has a top-level declaration of the name in any form (a function, a
  class, a `const`, `let` or `var` with an initializer, whatever it is, a name of a
  destructuring; a `let` or `var` declared without an initializer and assigned later is none) and
  exports it by that name in any form (`export` on the declaration, `export { X }` or
  `export { X as X }`; not `default`, not type-only). Only the module's top-level statements
  are read and nothing is counted, so a parameter, a local or a named expression of the same
  name elsewhere in a file changes nothing. One helper reads both. A declaration of that name
  in another module, an unexported one, a default export and another binding exported under
  the name are none.
- **The mount.** A JSX element of the surface renderer, `A2UiSurfaceRenderer` of
  `packages/agents/src/a2ui-surface-renderer.tsx`, reached in the four forms of the rule
  `mounts` (`file`, `package`, `re-export`, `alias`) with its file-wide rule.
- **The one form.** The rule admits exactly one written form of a mount, the one every mount
  on main is written in:

  ```tsx
  <A2UiSurfaceRenderer
    …
    disabled={submitting}
    floor={({ held, press }) => (
      <HitlContinueControl … />
    )}
  />
  ```

  That is: no spread attribute on the mount; `disabled={…}` written on the mount with an
  expression; `floor={…}` whose value is an arrow function written in place (not `async`),
  whose body, inside any parentheses, is one JSX element whose tag is core's Continue
  component. The floor's parameters and the element's attributes and children are not read.
- **Core's Continue.** `HitlContinueControl` of `packages/agents/src/agent-hitl-screen-card.tsx`:
  in that module, its binding as declared (exported or not, as on main); in another file, an
  import of it by that name (no rename), plainly, in the forms `file`, `package` and
  `re-export`, when the module exports it by that name. It is recognised by that identity only;
  how the module writes the declaration and what a component's body draws are never read.
- **Every other form fails,** each with the message `<what is wrong>; write floor={({ held,
  press }) => <HitlContinueControl … />} written in place on the mount, with disabled={…}
  written on it and no spread`. What is wrong is one of: a spread on the mount; no
  `disabled={…}` written on the mount (absent, bare, a string); no `floor`; a floor that is no
  arrow function written in place (`undefined`, a prop, a named function, a wrapper call, a
  hook, a function expression, a cast, `async`); a floor whose body is not Continue's element
  itself (a block, `null`, a condition, `&&`, a wrapping element or fragment, another
  component, Continue's name from another module, renamed or declared twice).
- **The renderer's behaviour.** One pick, several picks, an empty list, a failed read without
  and with a retry, a form (short text, long text, yes/no), and a surface with two sends. Every
  button the renderer draws is listed with its role and text, and each reading names all of
  them.

### Next stage of the rule `floor`

- Stated limit: a local binding that shadows Continue's name at a mount (a parameter, a local
  or a named expression of `HitlContinueControl` that encloses the mount) is not read; the
  element is still taken for core's Continue. It needs a deliberate collision with core's
  name. A mounting file is read for mounts of the renderer by the rule `mounts`, with its
  file-wide rule: a file that declares the renderer's local name more than once has no mount
  read (the rule `mounts` states this limit).

- Other floor forms: a named floor, a floor built by a call, a hook or a wrapper, a floor
  with a block or a condition, a read-only replay whose floor draws nothing, a Continue
  component other than core's. Each would need a reading of its own; today each fails.
- The other forms of a mount, as listed for the rule `mounts`: `createElement`, a renamed,
  default or namespace import, a lazy import, a wrapper expression.
- Whether the floor hands `held` and `press` to Continue, and what Continue's own body draws.
  The tests of the run panel hold both for the mounts on main.
- A date input in the behaviour part: its picker and its Clear are buttons that send nothing.
- A send control a screen draws beside the mount, outside the surface.

Not read because TypeScript already refuses it: the same attribute written twice on a mount.

**Why no required type.** Making `floor` a required property would refuse an absent one at
compile time, but not a floor that draws nothing or another button. It would also ask to
remove the renderer's drawing without a floor, with the tests that use it: a larger change to
a drawn file than this rule.

On main there is one mount, the shared one: `GateSurfaceMount` in
`packages/agents/src/agent-hitl-screen-card.tsx`.

## Agent inputs and core's lifecycle cards

The border (cinatra#5941): a surface of step data fills only the body of the agent input
card. Every other lifecycle card (the review, the publish decision, the context step, the
skill recommendation, the schedule, the verification) is core's own. It mounts its component
directly, resolves nothing through the registry and is no item, and the list reaches zero
without one of them being drawn from step data.

The check tells the two apart by the road, not by a name: it names no agent, no kind and no
card. The item is the call of `resolve`, because what it answers is not core's: the bindings
of the registry are declared by extensions.

- **The context step.** No call on main is the context step's alone. The calls of the step
  card and the run panels resolve whatever renderer the pause names, an agent's own gate as
  well as a context ask, so each stays one item, for the agent's gates. A card of core's own
  for the context step mounts the selector component
  (`packages/agents/src/context-selector-renderer.tsx`), which resolves nothing, and has no
  item. A new `resolve` call is an item even when the screen is meant for the context step.
- **The start form** (`packages/agents/src/grouped-setup-form-renderer.tsx`) resolves and is
  an item. Whether it is the agent's input or a screen of core's is open under cinatra#5850.

Other registries are not this export and are not read: the result renderers of the artifact
views and the UI override registry, for example.

## Judgment

The judgment below is the same for both rules; a line of the rule `mounts` starts with
`[mounts]`. What the list bounds is the number of items per file. The names inside a file may change.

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

The rule `mounts` starts with these items (seeded by stage 3), each naming cinatra#5649, the
issue that removes them:

| File | Mounts | Forms |
|---|---|---|
| `packages/agents/src/agentic-run-panel.tsx` | `AgenticRunPanel:AgentHitlScreenCard#1` | file |
| `packages/agents/src/grouped-setup-form-renderer.tsx` | `GroupedSetupFormRenderer:SchemaFieldRenderer#1` | file, alias |
| `packages/agents/src/instance-screens.tsx` | `SetupScreen:OrchestratorStepperPanel#1` | file |
| `packages/agents/src/setup-completion-watcher.tsx` | `SetupCompletionWatcher:AgenticRunPanel#1` | file |
| `packages/chat/src/chat-messages-view.tsx` | `AgentRunTurnSlot:AgentHitlScreenCard#1` | package |
| `packages/chat/src/inline-agent-run-card.tsx` | `InlineAgentRunCard:AgenticRunPanel#1` | file, package, re-export |
| `src/app/agents/[vendor]/[packageName]/[instanceId]/review/[reviewTaskId]/page.tsx` | `AgentRunReviewPage:AgentHitlScreenCard#1` | package |
| `src/app/design-fixtures/conformance/run-window-ownership-fixtures.tsx` | `RunWindowOwnershipFixture:AgenticRunPanel#1` | file, package, re-export |
| `src/app/design-fixtures/run-step-rail/run-step-rail-fixtures.tsx` | `RunGateCardGroundFixture:OrchestratorStepperPanel#1`, `RunPageRailWidthFixtures:OrchestratorStepperPanel#1` | file |

10 mounts in 9 files. Stage 3 seeded the five of the form `file` alone; stage 4 seeded the
other five, each read in a form the stage-3 list does not name. The components that the check
derives on main and that another file mounts in a form read: `AgentHitlScreenCard` (it uses
`AgentHitlScreenFields` and `resolveHitlGateEntry`), `AgenticRunPanel`,
`OrchestratorStepperPanel` (it mounts `HitlApprovalCard`) and `SchemaFieldRenderer`.

- The chat transcript's run turn and the run review page mount the shared step card through
  the package subpath `@cinatra-ai/agents/agent-hitl-screen-card` (`exports` names
  `./src/agent-hitl-screen-card.tsx`).
- The chat thread's inline run card and a design fixture mount the run panel through
  `@cinatra-ai/agents/client-entry`, whose `export { AgenticRunPanel } from
  "./agentic-run-panel"` is followed.
- The grouped setup form mounts the schema field renderer through
  `const SubRenderer = matched?.renderer ?? SchemaFieldRenderer`; the schema field renderer
  resolves registry-first, so the fallback draws through the registry.

The design fixtures (`src/app/design-fixtures/`) are read like every other file of the scan,
so their mounts are recorded.

## Not read by the rule `mounts` (next stage)

The rule reads the forms above. These forms reach a resolving component as well and are
NOT read yet; none of them mounts a resolving component on main (stage 4 checked each), and
a mount written in one of them has no item today. Next stage / stated limit, one line each:

- **`createElement(C, …)`.** On main its one use (the extension field renderer wrapper)
  mounts the schema-only floor, which passes a flag that skips the registry; the derivation
  counts the floor as resolving (it mounts the schema field renderer) and cannot yet tell
  such a use apart, so reading `createElement` would record a mount that does not resolve.
- **Other `exports` forms and package roads:** conditions, arrays, patterns, `main`, `types`,
  `tsconfig.json` paths, packages outside `packages/*`.
- **Specifiers that do not name a file:** a folder or `index` import (`"./card"` with only
  `card/index.tsx`, `"./card/"`, `"."`, `".."`), an explicit `"./card.js"` for a file
  `card.ts`, a query or a hash, a path alias other than `@/`.
- **Other re-exports:** `export * from`, `export * as ns from`, a renamed re-export,
  `export { default as C } from`, an import that is exported again (`export { C }`), a
  re-export in a module the scan does not read.
- **Namespace, default and renamed imports** (`<ns.C …>`, `import C from`, `{ C as D }`).
- **Lazy and dynamic imports** (`lazy(() => import(…))`, `await import(…)`).
- **Wrapper expressions and export lists** (`export const C = memo(…)`, `forwardRef(…)`,
  `export { C }`, a default export).
- **Overloaded function declarations.**
- **Files that declare the name again** (the file-wide rule): in the mounting file (a
  parameter, a local variable, a body `var`, a catch binding), in the declaring file, and an
  alias name declared twice; a `let` or `var` alias, an alias by a later assignment, an
  alias by `&&`.
- **A component or a same-file helper handed on as a value** (a prop, a table or registry
  entry, an array or object entry, `helper.bind`).
- **Other forms of reaching the registry inside a component:** a renamed or namespace import
  of the registry, an alias of it, `["resolve"]`, a cast around it. The first rule still
  records each of these as an item of its own file.

## Stated limits

These are not read. The first one is a next stage; the others are limits of this check.

- **A step drawn with neither road and without a resolving component.** A field component
  mounted straight from its own module (for example an extension's field renderer loaded
  through the component loader and mounted by a screen) draws a field with neither the
  registry nor the surface renderer. On main no run screen does so: the component loader is
  reached behind the registry (the extension field renderer wrapper that the registry
  returns). The one design fixture that mounted a field component straight from the
  generated component map left with the email step screens (cinatra#3828), so no screen
  does so on main today; a mount of that kind added later is not read yet. Next stage.
- **One step of mounts.** A component that mounts a resolving component of another file is
  not itself derived: a screen that mounts it has no item, the item is at the first mount
  outside the resolving file (for example the setup completion watcher has the item for the
  run panel, not the screens that mount the watcher). A call of a resolving helper of
  another file is not a mount.
- **No scope analysis.** The rule `mounts` reads no scope: a name declared more than once in
  a file is out of this stage (see above). The registry itself (the first rule) is still
  followed by its name in the file, not by scope.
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
