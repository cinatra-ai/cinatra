# Core keeps no rule that draws a field by its name, a tool or a domain kind

Check: `scripts/audit/core-domain-keyed-rule-gate.mjs` (cinatra#5849, part of cinatra#5056).
List: `scripts/audit/core-domain-keyed-rule-gate.recorded.json`.
Tests: `scripts/audit/__tests__/core-domain-keyed-rule-gate.test.mjs`.

Core decides how some agent inputs are drawn by rules keyed to one domain: a
field renderer condition that reads the field's name, a kind table and a
translator table whose keys are domain kinds, and an enricher keyed by property
names. The check finds these rules by their structure. It keeps no list of names
and no data about any extension, and it reads no extension tree. The rules that
stand on main when the check lands are recorded once. The list only shrinks.

```
node scripts/audit/core-domain-keyed-rule-gate.mjs            # check (exit 0 clean, 1 findings)
node scripts/audit/core-domain-keyed-rule-gate.mjs --census   # print what it finds, as list entries
```

## Files read

Code files (`.ts`, `.tsx`, `.mts`, `.js`, `.mjs`) under `src/` and
`packages/*/src/`, parsed with the TypeScript parser. Left out: tests and specs,
stories, `.d.ts`, `__tests__/`, `__fixtures__/`, `__mocks__/`, `__stubs__/`,
`src/lib/generated/` (generator output) and `src/app/design-fixtures/`.

Names are resolved in the same file, and one import away: a relative or `@/`
import, or a workspace package name through its `src/index` and one
`export { … } from` hop.

## (a) Field renderer conditions

What is read:

- every declaration typed `FieldRendererCondition` (`const c: FieldRendererCondition = …`);
- every function whose return type is `FieldRendererCondition` (a factory),
  with each function it returns (an expression body, or a direct
  `return <function>`), and a `const` typed `(…) => FieldRendererCondition`;
- the `condition` of every `fieldRendererRegistry.register({ … })` call (also
  `<x>.fieldRendererRegistry.register`): an inline function, a same-file or
  imported function, or the functions a called factory returns.

A condition is an item when it is NOT a strict-id condition, and it reads its
first parameter (the field name) or compares a value that is not the binding id
with a string literal, a literal list (an array literal of strings or
`new Set([...])`, also through a const) or the keys of an object-literal table.
A `typeof` test is not a comparison.

A strict-id condition returns true only when the schema names the binding id:
its body is one expression that requires an equality with the id, or a block
of declarations and `if (…) return false;` guards that ends in such a return.
An equality with the id is `===`/`==` with, or `includes`/`has` of, a value that
reads the schema's `x-renderer` key (`schema["x-renderer"]`, `.xRenderer`, a
local const that reads it, or a same-file function that reads it). A `&&` chain
requires the id when one of its parts does.

An item records `readsFieldName`, the sorted `literals` it compares with and the
number of `comparisons`. On main: `makeGmailSenderCondition`
(`packages/agents/src/gmail-sender-condition.ts`, wired through the kind table's
`makeCondition`); the whitelist it reads through the package entry is part of
its literals. The other five conditions read on main are strict-id
(`conditionFor`, the fallback registration, `isGroupedSetupFormField`,
`isPersonalSkillField`, `isSkillSelectorField`).

Caught: a new registration whose condition reads the field name or compares with
a literal; a new condition module of that kind; widening a listed condition (a
new literal, more comparisons, the field name newly read), also through its
list in another file.

## (b) Keys of a drawing table

What is read: every top-level `const` whose value is an object literal (through
parentheses, `as`, `satisfies`, `<T>x` and `Object.freeze(...)`) and whose
declared type (the annotation, an `as` or a `satisfies` type) names one of
core's drawing contract types: `FieldRendererProps`, `FieldRendererCondition`
or `MidRunTranslator`. On main these are `RENDERER_KIND_TABLE`
(`packages/agents/src/register-default-renderers.ts`) and
`A2UI_MID_RUN_TRANSLATOR_KINDS` (`packages/agent-ui-protocol/src/a2ui-adapter.ts`,
empty).

Every key that is not a component of the renderer's own catalogue is an item.
The catalogue is read from its declaration in the surface reader
(`packages/agent-ui-protocol/src/a2ui-surface-reader.ts`), from which the
reader and the renderer both take their components: the member names of the
`default` and `custom` parts of its `A2UI_SURFACE_CATALOGUE` object literal
(`Column`, `Text`, `ChoicePicker`, `Button` on main; no custom component). A
`switch` on `<x>.component` is not read. The catalogue is not written into the
check. A reader module that is absent, declares no such
object literal or no such part, or names no component, a part member without a
fixed name, and a table member without a fixed name (a spread or a computed
key), fail closed.

A declared name counts as a catalogue component only when the surface renderer
also draws it: it is a member name of the renderer's one map from a component
name to its drawing, `A2UI_SURFACE_DRAWERS`
(`packages/agents/src/a2ui-surface-renderer.tsx`). A name in the `default` or
`custom` part that this map does not draw fails, and a key of a drawing table
with that name stays an item. A renderer module that is absent or declares no
such object literal, and a member of the map without a fixed name, fail
closed. A drawing the catalogue does not declare is not read here (the reader
refuses such a component).

So a kind of the kind table is kept as a catalogue component only by moving it
into the catalogue: declared in the `custom` part, drawn through the map, and
its kind table entry removed (then its recorded entry is gone and is removed
from the list). Adding a kind's name to `custom` without a drawing fails.

The validator's kind list (`KNOWN_FIELD_RENDERER_KINDS` in
`scripts/extensions/agent-binding-kinds.mjs`) is not read a second time: a test
pins it set-equal to the kind table
(`packages/agents/src/__tests__/field-renderer-binding-parity.test.tsx`), so a
new kind is a new key of the table.

Caught: a new kind in the kind table, a new key in the translator table, and a
new table of either kind typed with a contract type.

## (c) Enrichers keyed by a property name

What is read: the key of an iteration over a JSON schema's `properties` map:
`for (const [k, …] of Object.entries(X))`, `for (const k of Object.keys(X))`,
`for (const k in X)` and the callback of `Object.keys(X)` / `Object.entries(X)`
with `forEach`, `map`, `filter`, `some`, `every`, `find`, `flatMap` or
`reduce`. X is `<x>.properties` or `<x>["properties"]` (also `?? …`), a const
of it, or a parameter that a same-file call passes it to.

The values derived from the key are followed: a const whose initializer reads
it, in the same function, and one hop into a same-file function the key (or a
derived value) is passed to. A lookup of a derived value is an item when it
compares with a string literal (`===`, `==`, `switch`, `startsWith`,
`endsWith`), is looked up in a literal list (`has`, `includes`, `indexOf`) or
in an object-literal table (`T[k]`, `k in T`), AND it selects: a true result
draws the property (an allow list). A deny list leaves names out and draws
none by its name, so it is not an item: the lookup is negated inside a
`filter` callback, or an `if` on it only leaves (`continue`, `return`,
`return false`, `return null`, `return []`). The item is keyed by the function
that holds the lookup and records its `literals` and the number of `lookups`.

On main: `isWhitelistedSenderProperty`
(`packages/agent-ui-protocol/src/schema-enricher.ts`), reached from both loops
over the schema's properties, with the names of
`packages/agent-ui-protocol/src/email-sender-field-whitelist.ts`.

Caught: a new enricher that selects properties by name; a new name in a listed
enricher's list (it widens the entry).

## (d) Kind literals outside the drawing tables

What is read, in the same files:

- every string literal (also a template literal without a substitution) whose
  text is a kind item of (b): a key of a drawing table that is not a catalogue
  component. It is read wherever it stands (a `const`, a comparison, a `case`
  label, a list or `new Set([...])`, a call argument, a property name written
  as a string in any object, a JSX attribute such as `className` or `data-*`,
  the first argument of `new URL(…, import.meta.url)`), except the key position
  of the tables that (b) reads and a module specifier. A module specifier names
  a module, not a kind; these positions are one: the module syntax forms that
  `moduleSpecifiersOf` in `scripts/ci/core-extension-border-gate.mjs` reads
  (static `import … from` and `export … from`, `import x = require("…")`, a
  dynamic `import("…")`, an `import("…")` type), the first argument of a call
  of `require` or `require.resolve`, and the name of a `declare module "…"`
  declaration;
- every string literal inside a value of a table that (b) reads, whatever its
  text (on main: the `bareAliases` of the kind table, the unscoped ids a kind
  also matches).

An item is keyed by its file, `where` it stands (the function that holds it,
named as in (a); else the top-level declaration; a literal in a table's value
is at `<table>.<key>`) and its `literal`, and records the `count` of times it
stands there. The kind texts are read from the tables, not written into the
check.

On main: the kind constants of three tool handlers
(`packages/agents/src/mcp/`), the setup form kinds of the field renderer
registry, the kind whose renderer id the run execution resolves for the context
step, and the bare aliases of the kind table.

Caught: a core module that names a kind to decide something (a handler that
filters bindings by a kind, a set of kinds, a renderer id looked up for one
kind); a new bare alias of a kind, listed or not; a listed literal written once
more in the same place.

## The recorded list and how it moves

Sections `conditions` (`file`, `name`, `readsFieldName`, `literals`,
`comparisons`), `kinds` (`file`, `table`, `key`), `propertyKeyed` (`file`,
`name`, `literals`, `lookups`) and `kindLiterals` (`file`, `where`, `literal`,
`count`). Every entry names its issue (`cinatra#<n>`). The entries of the first
three sections name cinatra#5849, the issue they are recorded under (the
product work that removes them is tracked under cinatra#5649). An entry of
`kindLiterals` names the open issue whose work removes that literal.

- An item that is not on the list fails.
- A listed item that is gone fails until its entry is removed.
- A listed rule that reads more than its entry (a new literal, a higher count,
  the field name newly read) fails.
- A listed rule that reads less fails until its entry is lowered.
- Against the base branch (`scripts/audit/lib/floor-base-guard.mjs`:
  `CORE_DOMAIN_KEYED_RULE_BASE`, else the pull request's base branch), a new
  entry or a widened entry fails. A base that holds neither this script nor the
  list is the change that introduces the check: nothing is compared on that run.
  A section the base list does not hold (no array of that name) is introduced
  by the change: its entries are not compared on that run. Once the section is
  on the base, even empty, a new or widened entry in it fails.
- A list that does not parse, or an entry without its fields or its issue, or
  recorded twice, fails.

## How it relates to the other recorded lists

The same kinds also stand, under other rules, in two other lists. The lists do
not depend on each other and move the same way: deleting a kind makes its
entries stale in each list that holds it, and the change removes them together.

- `scripts/ci/core-extension-border-baseline.json` records some of these keys by
  what the pinned extensions declare (a word run of a package name, a kind that
  only one extension family uses: `single-family-step-kind-in-core`). This check
  records every key that is not a catalogue component, from core alone, so its
  `kinds` section is a superset for these two tables.
- `scripts/audit/host-display-floor-gate.baseline.json` records the kinds drawn
  by a component of core's own (`stepRenderers`) and the translators that only
  one extension family names (`translators`, read from the pinned manifests);
  its step kind reading refuses a new kind against the base with no stored
  list.

## Where it runs

The test of record runs in the root suite (`pnpm test:root`, job "Perpetual core
invariants (loops, ratchets, unit tiers)"), like the outside-system check. Its
real-tree case runs the check over the committed tree with the job's
environment, so on a pull request it also compares the list with the base. It
needs no extension tree, so it also passes with only the required extensions.
It has no workflow step of its own.

## Stated limits

- A condition declared without the type `FieldRendererCondition` and reached
  other than by a register call (for example a factory stored in a table and
  called through a property).
- A drawing table without a declared type that names a contract type, a table
  built by a function, and entries written into a table after its declaration.
- A computed lookup, a name or key built at run time, a wrapper or helper in
  another file (more than the one hop), a list imported more than one hop away,
  and shadowed names.
- In (c), a deny list is not read, and a property name read other than through
  an iteration over `properties` (for example a single field's name passed in)
  is read only as a condition's field name in (a).
- The message-shape rule of the context selector
  (`isContextSelectorInterruptPayload` with `CONTEXT_SELECTOR_SIGNATURE_KEYS`,
  `packages/agents/src/orchestrator-gate-predicate.ts`) is not read. It
  recognizes a message by the presence of fixed keys. No structural reading
  tells that from the many generic message checks in core without a list of
  names, so it is left to review.
- Presentation hint types (`translateHintToA2UiMessages`) are not read.
- An entry in the catalogue's `custom` part is checked only for a drawing in
  the renderer's map. Next stage: that its value is a strict property schema,
  that its name is not also a kind, translator or binding key (today a key of a
  drawing table that is declared and drawn is not an item), and that the reader
  reads it. A drawing kept outside `A2UI_SURFACE_DRAWERS` is not read: a custom
  component drawn elsewhere fails as undrawn.
- In (a), a register call's `condition` is read only as a property written
  `condition: <value>` whose value is a function, an identifier or a call of a
  named factory. A shorthand `condition`, a method `condition() {}`, a ternary
  or logical expression, and a factory called through a property are not read.
  No product code writes a condition in these forms.
- In (d), a kind that is not a key of a table that (b) reads (for example one
  that only an extension declares), a literal built at run time or split and
  joined, and a map keyed by identifier names (`{ madeUp: … }`) are not read.
  A string that only happens to equal a kind's text is an item wherever it
  stands, for example a CSS class in `className`, a `data-*` attribute value or
  a translation key: no structural reading tells such a string from a kind use
  without a list of names. There is none on main. A key of an unrelated object
  written as a string and equal to a kind's text is an item too: an object keyed
  by a kind's text is a kind use.
- Deliberate disguise, for example a kind's text spelled with escapes
  (`"cta"`): (d) first looks for a kind's text in a file's raw source and
  does not read a file that does not hold it.
