# Host display floor — the application's own artifact displays (cinatra#3821)

An artifact extension declares the type and draws it from its content. The
application keeps the generic roads. Where the application still draws an
artifact's content itself — for one content form (markdown, plain text, the
download card) or for one type — or draws one agent's step itself, that code
is a **floor**: it may shrink, and it may never grow. cinatra#3319 empties the
content-form part of it.

Two classes of the border hold this, beside the sibling gates of
[extension-coupling-gates.md](extension-coupling-gates.md):

| Class | What it refuses | Where |
| --- | --- | --- |
| 7 — the application's own displays are a closed floor | a new host handler kind or review form, a new host display module, a new host renderer for one step, a host display or step renderer that grows (a new top-level declaration or a new value import) | `host-display-floor-gate.mjs`, its baseline `host-display-floor-gate.baseline.json`, and the test of record in `__tests__/host-display-floor-gate.test.mjs` |
| 8 — an extension's display outranks the host's own on every surface | a dispatch function that returns a display of the host's own where an extension's display is registered, for the artifact's type or for its representation; a dispatch value of the host's own chosen outside the dispatch; a new site of the review's host form mount | the test of record in `__tests__/extension-display-precedence.test.mjs`; the sections `mimeConstructions` and `hostMounts` of the same gate |

Both tests of record run in the root suite (`pnpm test:root`, the job
"Perpetual core invariants (loops, ratchets, unit tiers)"), so they run on
every pull request of the application.

```
node scripts/audit/host-display-floor-gate.mjs                  # check (exit 0 clean, 1 findings, 2 scanner error)
node scripts/audit/host-display-floor-gate.mjs --write-baseline # ratchet the floor down
HOST_DISPLAY_FLOOR_BASE=<ref> node scripts/audit/host-display-floor-gate.mjs   # also refuse a floor grown against <ref>
```

A scanner error (exit 2) is never a pass: a module the derivation needs is
absent, a type it reads cannot be resolved, or a file does not parse.

## The dispatch model

One function, `buildDispatchModel`, derives the model with the TypeScript
type checker. The gate's command line and both test files call it; nothing
copies it. The program is rooted at `src/app/artifacts/[id]/renderer-dispatch.ts`
and `src/lib/artifacts/artifact-review-preparation.ts`, with the compiler
options of the repository's `tsconfig.json` (`noEmit`, `skipLibCheck`). Its
compiler host reads the application's own files and TypeScript's lib files
only: never a file under `extensions/` and never a third-party file under
`node_modules/`.

- **The dispatch type** is the type alias `ArtifactRenderDispatch` of the
  dispatch module.
- **The host members** are its members whose `kind` is not an extension's
  display (every member other than `semantic` and `representation`; today
  `mime`, `requires-rebuild` and `fallback`).
- **The host handler kinds** are the string-literal members of `handler` on the
  member whose kind is `mime`.
- **The review's host forms** are the string-literal members of `form` on the
  `ReviewTargetMount` member whose kind is `form`.
- **The representation patterns** class 8 drives are the media types the host's
  own `pickHandler` compares, read from the module that declares the handler
  kind union; when none is left, the one pattern `text/markdown`.

A declaration the model cannot find is a scanner error that names it. The one
exception: when the `mime` member or the `form` member is gone altogether, the
closed list has nothing to read — its entries are stale and ratchet down to
none, and the OK line says "no host handler kind".

## The sections of the floor (class 7 and the static half of class 8)

The scan reads `src/` and every `packages/*/src`.

- **`handlerKinds`** — the closed list: one key `dispatch :: <kind>` per host
  handler kind and `review-form :: <form>` per review form. A new member fails.
- **`displays`** — the modules where the application draws an artifact's
  content itself. A module M is a host display when
  - (d1) M lies under `src/app/artifacts/[id]/handlers/`; or
  - (d2) a **dispatch consumer** (a module that imports a value or a type from
    the dispatch module, or the type `ReviewTargetMount` from the review
    preparation module) mounts a JSX component imported from M inside a
    **host branch** — a `case` of a switch on a property `kind`, `handler` or
    `form`, labelled with a host member's kind, a host handler kind or a review
    form (an empty `case` falls through to the next); or the then-block of an
    `if` whose condition calls a function with an argument that is a property
    access named `objectType` — directly, through a same-module `const`
    initialized with that JSX, or through a same-module function component the
    branch mounts, one level deep; AND no module other than the dispatch
    consumers and the handlers directory imports M (shared chrome, such as the
    page layout, is never a display); AND no dispatch consumer also mounts M's
    component outside every dispatch branch (the page's own chrome, such as the
    read-denied panel drawn before the dispatch, is never a display).
- **`stepRenderers`** — the entries of the object literal whose keys
  `knownFieldRendererKinds()` in `packages/agents/src/register-default-renderers.ts`
  returns, whose `renderer` is a component of the host's own: imported from a
  module other than the never-blank schema floor (`./schema-field-renderer`).
  Key `<kind> :: <module>`. A new kind with a component of the host's own
  fails; a kind moved onto the schema floor is stale.
- **`ceilings`** — every module of `displays` and `stepRenderers` carries two
  measures: `topLevel`, its count of top-level value declarations (functions
  with a body, classes and variable declarations, exported or not), and
  `imports`, the sorted set of its value-import specifiers (static imports,
  re-exports, side-effect imports and literal dynamic `import()`; `import type`,
  `export type` and imports whose bindings are all type-only are skipped; a
  relative or `@/` specifier is normalized to its repository path without
  extension, a package specifier is kept as written). A count above the
  ceiling or a specifier not in the set is refused; a lower count or a
  specifier no longer imported is stale. A display that reaches new code grows,
  wherever the new code is placed; a fix inside an existing declaration does
  not.
- **`mimeConstructions`** — an object literal whose `kind` is the string
  literal `"mime"` in any module other than the one that declares the dispatch
  type: a display of the host's own chosen outside the dispatch. Pinned empty.
- **`hostMounts`** — an object literal with `kind: "form"` and an `arm` that is
  the literal `"first-party"` or a value passed through (the arm's type holds
  that one literal today): the review's host form mount, counted per module.

**Exempt:** tests, specs, `__tests__`, `__fixtures__`, stories,
`.d.ts`, the generator-emitted files (`PERMANENT_EXEMPT_FILES` of
`lib/extension-reference-classification.mjs`) and `src/app/design-fixtures/`.

## Class 8, the test of record

`__tests__/extension-display-precedence.test.mjs` enumerates, through the type
checker, every function exported by the dispatch module whose return type (a
Promise unwrapped) is the dispatch type. The first parameter must be declared
with the type `ArtifactRenderDispatchInput`; every further parameter must be a
finite union of literal types and is driven with every member. In every
dispatch consumer, a function with that return type that is not an export of
the dispatch module fails the test by its module and name, unless it only
returns a call of an enumerated function (a caller that delegates is covered
through the function it calls). An exported dispatch function with more than
one call signature (overloads) fails the test by name, because one signature's
parameters are not the domain of the others. A component mounted in a host
branch whose relative or `@/` module cannot be resolved is a scanner error.

Each enumerated function is driven with two cases, with names outside the
organisation:

- **CASE TYPE** — an extension's display is registered for the artifact's type
  (a built semantic renderer of the type's own extension), with no
  representation, with every host handler kind as a first-party default, and
  with another package's built representation provider. The result must be
  that semantic display.
- **CASE REPRESENTATION** — an extension's display is registered for the
  representation (a built provider for every representation pattern), for a
  row with no primary extension and for an extension type that ships no
  semantic renderer. The result must be that representation display.

Any other result — a display of the host's own above all — fails with the
function, the case, the pattern and the parameter values in its message.

## How the floor moves

The mechanics are the sibling gates' own (`vendor-token-core-gate.mjs`):

- a new key or a grown count is refused;
- a key whose count fell, or whose module is gone, is **stale** and fails until
  `--write-baseline` ratchets it down;
- `--write-baseline` refuses to write a grown floor, carries every owner by
  key, and writes a new key with owner `UNASSIGNED`;
- the check fails on an entry whose owner is empty or `UNASSIGNED` — each entry
  names the extension that will own the code, or the item that takes it over
  (`removedBy` on a display). An entry of `stepRenderers` never names an
  agent package, because an agent never draws its own step. It names the
  artifact package whose declared view takes the screen, the issue that
  removes the screen, or the application's generic screen that keeps it
  (cinatra#5364);
- `HOST_DISPLAY_FLOOR_BASE=<ref>` fails closed on a flag-like or unresolvable
  reference and refuses a committed floor that grew against the base; it
  imposes nothing when the base holds no baseline (the introducing change).
  When the base moved after the change branched off and the change does not
  touch the baseline file, the floor and the step kinds below are compared with
  the merge base (`floorComparisonBase` in `lib/floor-base-guard.mjs`), so the
  base's own shrink is not this change's growth.

A change that removes a display (cinatra#3319 for the content forms) reads
stale entries in every section it empties and ratchets them down with
`--write-baseline` in the same change. The class 8 test needs no host member:
it stays green when the host's own displays are gone.

## Step kinds grow only against the base (cinatra#5298)

An agent's step is drawn by core from the data the step emits (A2UI, the
schema form); core keeps no screen of its own for one agent's step. Section
`stepRenderers` holds the kinds core draws with a component of its own. This
reading holds the rest of the vocabulary, and it stores no list: with
`HOST_DISPLAY_FLOOR_BASE=<ref>` set (the step "Border floors — base guard" of
`gates.yml` sets it, on a full-history checkout), the gate reads the same items
at the head (the working tree) and at the base (`git show <ref>:<file>`), and
refuses every item at the head that the base does not hold:

- `kind-table :: <kind>` — each key of the object literal whose keys
  `knownFieldRendererKinds()` in `packages/agents/src/register-default-renderers.ts`
  returns, whatever its renderer (the schema floor included);
- `admitted-kind :: <kind>` — each string element of `KNOWN_FIELD_RENDERER_KINDS`
  in `scripts/extensions/agent-binding-kinds.mjs` (the kinds the manifest
  validator admits);
- `suffix-case :: <file> :: <literal>` — each string literal passed as the first
  argument to a call `<x>.endsWith(...)` in the modules of `SUFFIX_CASE_MODULES`:
  `packages/agents/src/hitl-gate-submit.ts`,
  `packages/agents/src/orchestrator-mid-run-hitl.ts` and
  `packages/agents/src/orchestrator-stepper-panel.tsx` (the renderer-id special
  cases of the gate submit, the mid-run classification and the run panel);
- `id-case :: <file> :: <form> "<literal>"` — in the same modules, each
  comparison of the renderer id (`xRenderer`, `<x>.xRenderer` or
  `<x>["x-renderer"]`, with `!`, `as` and parentheses removed) with a string
  literal or a template without substitutions. One rule holds for every form:
  each compared operand that is not the id gives an item (each element of an
  array literal on its own); a literal is keyed by the form and the literal. The
  form names where the id stands:

  | form | the id stands | the compared operand |
  | --- | --- | --- |
  | `==`, `!=` | either side of `===`, `==`, `!==`, `!=` (a wrapping `!` turns it) | the other side |
  | `switch` | the value of a `switch` | each `case` label |
  | `case` | a `case` label | the `switch` value |
  | `includes`, `startsWith`, `endsWith` | the receiver: `id.<method>(x)` | the first argument |
  | `in` | the argument of `includes` on an array literal or on a receiver that is not a string literal | each array element, or the receiver |
  | `includes(id)`, `startsWith(id)`, `endsWith(id)` | the argument: `":a,:b".includes(id)`, `"<x>".startsWith(id)` | the receiver |

  A call under `!` has `!` in front of its form. A repeat in the module adds
  ` #2`, ` #3`. A plain literal `endsWith` on the id gives two items: a
  `suffix-case` item and an `id-case` item, so a negated call or a repeat of a
  literal that is already there is refused;
- `id-count :: <file> :: <form> #1` … `#<n>` — the n comparisons of that form
  without a literal (for example `xRenderer === gate.xRenderer`). A new one
  adds `#<n+1>`, which the base does not hold, so it is refused; a count that
  stays or falls adds nothing. No source text of an expression is kept, so a
  rename inside a comparison passes (cinatra#5335);
- `host-renderer :: <file> :: "<id>"` — a host renderer registered outside the
  kind table, with a literal id. The registry adds an entry only through its
  `register` method, so a registration is a call
  `fieldRendererRegistry.register({ id, ... })` (or `<x>.fieldRendererRegistry.register`).
  It is read in every code file of `src/` and `packages/*/src` whose text names
  `fieldRendererRegistry`, generated sources included; tests, specs, fixtures,
  stories and type declarations are left out. A repeat in the file adds ` #2`,
  ` #3`;
- `host-renderer-count :: <file> #1` … `#<n>` — the n registrations of the file
  whose id is not a literal (a constant, `b.id`, a shorthand `{ id }`, a spread,
  an argument that is not an object literal). A new one adds `#<n+1>`, so it is
  refused; a rename of a local variable passes. Today the product has six, all
  counted, in `packages/agents/src/register-default-renderers.ts`: four
  host-internal entries keyed by constants and two in the binding loop.

An extension's field renderer is not a core registration. It is a data row of
the generated binding map (`GENERATED_FIELD_RENDERER_BINDINGS`), and every row
reaches the registry through the one binding loop of the kind table's module.
A new row is data, not a call, so it adds no item. The head files that name the
registry are read at the head and at the base with the same code; a file only
the base holds cannot add a head item, so it is not read.

A removed item passes; there is nothing to ratchet. The kind table or the
validator absent at the head is a scanner error (exit 2); a module absent at
the base holds no item there, so every head item of it is new. The test is
`__tests__/host-display-floor-step-kinds.test.mjs` (root suite).

Stated limits: a change inside an existing `id-count` comparison (another
variable, a constant, a template with a substitution) and a swap of one such
comparison for another of the same form in the same module are not seen; the
count stays. The second argument of a call is a position and is not read. The
id is recognised by its three written forms only; a local alias of it is not
followed, and the key of `<x>["x-renderer"]` must be the plain string
(`schema[("x-renderer")]` is not recognised).

Stated limits of the registration reading: the registry under another name (an
alias, a parameter), `register` called with brackets, and a change to the array
that `list()` returns are not read (each needs a deliberate disguise). A change
inside an existing counted registration is not seen; the count stays. A
registration moved to another file is refused, because the file is part of its
item.

Not read (next stage): an `.endsWith(` argument that is not a string literal on
a receiver other than the renderer id; a method called with brackets
(`x["startsWith"](...)`); another comparison method (`indexOf`, `has`, a RegExp
test); a renderer-id special case in another module. Three modules were read for
this and hold no special case for one extension, so they are not in the list:
`packages/agent-ui-protocol/src/a2ui-adapter.ts` (`xRenderer !==` the grouped
setup form's id, a renderer of core's own agent builder, which no lock names),
`packages/agents/src/oas-compiler.ts` (the context selector's suffix, which
cinatra#3470 ruled a generic kind) and `packages/agents/src/execution.ts` (a
lookup of the context selector by its kind name, not a comparison of an id).

## Special cases recorded with their removing issue (cinatra#5361, next stage)

The step kind reading above refuses a new special case against the base, and it
stores no list. Section `specialCases` records the special cases that stand
today, each with the issue that removes it. It is a shrink-only list like the
others.

What the check reads: the special-case items of the step kind reading
(`specialCaseItems`), read at the head only. These are the `suffix-case`,
`id-case` and `id-count` items of the modules of `SUFFIX_CASE_MODULES`
(`packages/agents/src/hitl-gate-submit.ts`,
`packages/agents/src/orchestrator-mid-run-hitl.ts` and, since the third stage,
`packages/agents/src/orchestrator-stepper-panel.tsx`), and the `host-renderer` and
`host-renderer-count` items of every code file that names
`fieldRendererRegistry`. The keys are the same as in the reading above. It
needs no extension tree. A new item is refused, also without a base. A removed
item is stale until `--write-baseline` drops it. A module added to
`SUFFIX_CASE_MODULES` brings its existing special cases once: the base guard
takes a `suffix-case`, `id-case` or `id-count` item from the change only when
the base's own copy of this script does not name that item's module. A
registration is never taken that way, because no module list of the script
decides which files are read for it.

Each owner names the issue that removes the special case. A special case that
the application keeps as a generic road says so instead, in the form
`application generic …` (the binding loop, the setup form's own id, the lookup
of a declared binding, the host's own renderers, the run panel's comparisons
with its own renderer ids). The list landed with these
removing issues: cinatra#5291 (the list picker), cinatra#3470 (the list
curator's review steps), cinatra#5444 (the email output steps that the mid-run
classification and the run panel find by the id suffix `:output` or `-output`) and cinatra#5445
(the setup form step found by the id suffix `:setup-form`). The test is
`__tests__/host-display-floor-special-cases.test.mjs` (root suite).

Stated limits: the list holds the items of the step kind reading only, so a
special case in another module or in another form is not recorded (see the
limits above). A rename inside an `id-count` comparison keeps its key.

## A2UI translators for one extension family (cinatra#5361, stage 1)

An agent's binding in its manifest (`cinatra.fieldRenderers[]`) can name an
`a2uiTranslator`. Core looks that name up in its translator table and runs its
own function, which builds the step's whole A2UI component tree. A translator
that only one extension family names is a screen written in core for that
family. The generic road is the presentation hint the step emits
(`translateHintToA2UiMessages`) and the schema-driven setup form.

What the check reads (section `translators`): the entries of one table,
`A2UI_MID_RUN_TRANSLATOR_KINDS` in `packages/agent-ui-protocol/src/a2ui-adapter.ts`,
found by its exported name with the TypeScript parser, and the manifest of each
package that the two locks name, under `extensions/`.

- The table is the one top-level `const` exported under that name (`export
  const`, or a local `export { <local> as <name> }`). Its value is read through
  parentheses, `as` (also `as const`), `satisfies`, `<T>x` and
  `Object.freeze(...)` only, and must be an object literal.
- Each member is one entry under the key the runtime looks up: a property, a
  shorthand property, a method or a getter (a setter alone gives no entry). A
  key is fixed when it is an identifier, a string, or a number or bigint in any
  spelling (`0x10` gives "16", `1e3` gives "1000", `1_000` gives "1000", `1n`
  gives "1"). In brackets, a key is fixed when it is a string, a template
  without substitutions, or a number or bigint with at most one `-` or `+`
  (`[-1]` gives "-1", `[+1]` gives "1", `[-0]` gives "0"). `[+1n]` is not
  fixed, because it throws at run time. Every other key is not fixed. So is
  `__proto__:` without brackets, because it sets the prototype and adds no
  entry. A name written twice is one entry.
- The users of an entry are the packages whose bindings name it, plus the
  packages that the binding's `id` and `declaredBy` name. The family is the
  users plus every package that reaches one of them through the packages its
  manifest names (its `cinatra` block and its dependency maps). An entry is a
  finding when one member of the family reaches all the others. Key:
  `<module> :: <table> :: <entry>`.

The check fails closed (exit 2, with a message that says what it could not
read) when: the module is absent or does not parse; it holds no `const`
exported under the table's name, or more than one; the value is not an object
literal through the wrappers above; a member has no fixed name (a spread, a
key in brackets that is not one of the fixed forms above, or a `__proto__:`
that sets the prototype); or a locked package has no readable manifest.

The section is a shrink-only list like the others: a new entry fails, a
removed entry is stale until `--write-baseline` drops it, and the base guard
refuses a list that grew against the base. A section that is missing from the
base's baseline is taken from this change only when the base's own copy of
this script does not name that section; when it does, a missing section counts
as empty. The list landed with four entries and is empty now: the table holds
no translator (cinatra#5376, cinatra#5849). An entry that two unrelated
extensions name, or that no pinned extension names, is not a finding in this
stage; the OK line counts both (zero of each today). The test is
`__tests__/host-display-floor-a2ui-translators.test.mjs` (root suite).

The gate reads the manifest of every locked extension, whatever the table
holds (an empty table too), or it fails. The tests of record also run in a job
with only the required extensions on disk. A family is never judged from such a
partial tree, because an absent manifest can make an entry shared or one
family. There, the tests check only what needs no manifest: every recorded
entry is still an entry of the table. The comparison of the findings is
skipped under a name that says so, and the job with the full extension tree
runs it.

Stated limits:

- The check does not read the lookup. Any other table or other way of choosing
  a mid-run translator by name is not read.
- Only `Object.freeze(...)` spelled out by that name is read through. A freeze
  through another name (for example `const { freeze } = Object` or an alias of
  `Object`) leaves a value that is not an object literal, and the check stops.
- A branch for one step inside a translator that stays generic (for example a
  fixed heading in the setup form) is not read.
- An entry that no pinned extension names yet passes. It becomes a finding in
  the change that pins an extension that names it, and that change fails.

Next stage: any other table or other mechanism that chooses a mid-run
translator by name (a second table beside this one, a switch); writes into the
table after its declaration; a new presentation hint type for one step; vendor forms in application pages and direct imports of one
card component (cinatra#5361).

## The one double reading

The `topLevel` measure of `packages/agents/src/campaign-recipients-review-renderer.tsx`
and `email-drafts-review-renderer.tsx`
repeats the class 3 ceiling of the sibling leg of cinatra#3821 over those
modules. A change that grows one is red in both gates with the same cause, and
a ratchet of one is a ratchet of both. This gate reads no file of that leg, so
the two merge in either order.

## What the gates cannot see

- A host display mounted outside the dispatch consumers' host branches and
  imported by some other module too; a consumer found only through a barrel
  module that re-exports the dispatch.
- A component that a dispatch consumer mounts both in a host branch and
  outside every dispatch branch: the page-chrome rule keeps it out of
  `displays`, so its ceilings are not measured either.
- A consumer function that only returns a call of an enumerated function but
  builds that call's input itself (for example, a first-party representation
  with no semantic renderer): the delegation rule does not read the arguments.
- A display that grows inside an existing declaration without a new value
  import.
- A dispatch whose host member is chosen without an object literal of
  `kind: "mime"` (a value passed through from elsewhere). The class 8 test still
  drives every exported dispatch function, but not a caller that ignores the
  dispatch.
- A host renderer for one step registered outside the kind table by a form the
  step-kinds gate does not read: the registry under another name, `register`
  called with brackets, or a mutation of the array `list()` returns. A call
  `fieldRendererRegistry.register({ id, ... })` is read (cinatra#5335).
- `src/components/artifacts/artifact-inline-preview.tsx`: a neutral preview
  that draws an image by the media type's transport class for one dashboard
  portlet. It is neither a dispatch branch nor a step renderer, so it is a
  finding recorded here and not a floor entry.

## What this change does not close

A change that adds a display and adds its entry to the committed floor in the
same pull request stays green until the base-branch guard of the floors runs
in CI, which is a later change; the floor file's diff shows such an entry to
the reviewer.
