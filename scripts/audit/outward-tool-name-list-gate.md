# Core holds no list of tool names for writes; only the marking decides (cinatra#6473)

During an agent run, core's MCP server holds every call that writes to an
outside system until a person confirms it. Whether a call writes is decided by
the tool's own marking: `readOnlyHint` and the other markings of the MCP
standard, and, until cinatra#6471 removes it, the `outward` statement of the
tool's registration. A list of tool names in core must not decide it.

The check `scripts/audit/outward-tool-name-list-gate.mjs` fails when a source
file of core holds a list of tool names that decides whether a call writes.
It finds such a list by its structure. It keeps no list of tool names and no
data about any extension.

## What it reads (first stage)

This stage lands under the staged rule for CI border rules: the scope below is
what the check reads. A place outside it is a next stage, not a finding.

- **Files.** The code files (`.ts`, `.tsx`, `.mts`, `.js`, `.mjs`) under
  `src/lib/authz/`, `packages/mcp-server/src/` and `packages/agents/src/`.
  Tests, fixtures, mocks (`__tests__/`, `__fixtures__/`, `__mocks__/`,
  `__stubs__/`, `*.test.*`, `*.spec.*`, `*.stories.*`) and declaration files
  are not read. A list that such a file imports by a relative or `@/` path is
  read in the file that declares it (one hop). The declaring file exports it
  by `export const`, or by a local `export { X }` or `export { X as Y }`; the
  item carries the name it has in that file.
- **A name list.** A variable whose value is one of these literals, or such a
  literal written in place:
  - an array literal of string literals (spreads are skipped);
  - `new Set([...])` of such an array;
  - `new Map([...])` whose entries are keyed by a string literal (tuple
    entries count only here: an array of tuples is not a name list);
  - an object literal whose every property has a plain key.

  Parentheses, `as`, `as const`, `satisfies`, `!` and `Object.freeze(...)`
  around the literal are read through. A same-file alias of a list
  (`const B = A`) is the list.
- **A lookup in a name list.** `L.has(x)`, `L.includes(x)`, `L.indexOf(x)`,
  `L.get(x)`, and for an object literal `x in L`, `L[x]`,
  `L.hasOwnProperty(x)` and `Object.hasOwn(L, x)`. One hop further: a `const`
  whose value holds such a lookup, and a call of a same-file function whose
  returned value holds one.
- **A lookup that decides a write (a consult).** A lookup in one of three
  shapes:
  - **(a) beside the marking.** The lookup and a reading of the marking are
    operands of one logical expression (`&&`, `||`, `??`, also negated or in
    parentheses). Example: `!LIST.has(name) && declaresOutward !== true`. The
    marking is read through a name of core's marking contract
    (`readOnlyHint`, `destructiveHint`, `openWorldHint`, `readonly`,
    `outward`, `declaresOutward`, `declaredOutward`), through a `const` that
    reads one (one hop), or through a call of one of core's marking readers
    (`readOutwardStatement`, `readDeclaredOutward`, `classifyAnnotations`). A
    reading inside the arguments of another call is not an operand of the
    expression.
  - **(b) the value of a marking.** The lookup gives the value of a property,
    a variable, an assignment or a parameter default named as a marking
    (`readOnlyHint: !LIST.includes(name)`). Also: the lookup is an argument of
    the hold function `needsRecordedDecision`, or an argument of a same-file
    function whose parameter at that position has a marking name.
  - **(c) a branch that holds the call.** The lookup stands in the condition
    of an `if` or a `? :`, and that statement's own branches hold the call:
    they name `RECORDED_DECISION_REQUIRED_REASON` or `needsRecordedDecision`,
    hold the reason text `outward_effect_requires_recorded_decision`, or set
    a marking as in (b), also in shorthand (`return { readOnlyHint };`).

A name list that at least one consult reads is an item. It is keyed by the
file that declares it and its name (a list written in place by
`<in place in <function>>`), with the number of places that consult it. Each
lookup is one consult, counted by its position: two lookups on one line count
twice.

## Not a finding: a different rule

`NEVER_ADMITTED_ON_RUN_FRAME` in `src/lib/authz/mcp-boundary.ts` is a list of
tools that stay refused on an agent run's frame whatever a person decides.
Such a tool decides for a person, grants access or runs an organization-wide
job. The list does not decide whether a call writes: the marking (and today's
recorded list) already holds these calls. The list only refuses more of them.
One entry is no outward tool: filing an agent proposal writes to the host's own
review queue (cinatra#6472), so only a flow step on the deterministic passthrough
files one for a run.
It is consulted beside the hold function `needsRecordedDecision`, never beside
a reading of the marking, and its branch refuses the call without asking a
person. The check does not read it as an item, and a test keeps that shape
passing. Whether such a refusal may stay a name list is not this check's rule.

## The list

`scripts/audit/outward-tool-name-list-gate.recorded.json`, `lists`, each
`{ file, name, consults, issue }`, sorted by file and name. The issue is the
one whose work removes the entry.

When the check landed it held one entry:
`src/lib/authz/mcp-boundary.ts :: OUTWARD_EFFECT_TOOL_NAMES`, consulted once
(in `needsRecordedDecision`), to be removed by cinatra#6471. When cinatra#6471
removes the set, that change removes the entry, and the list is empty.

- A consulted list that is not recorded fails.
- A recorded list that is no longer consulted fails until its entry is
  removed.
- A recorded list that is consulted in more places fails as widened; in fewer
  places, it fails until its entry is lowered.
- On a pull request's run the list is compared with the base's copy through
  the floor base guard (`scripts/audit/lib/floor-base-guard.mjs`;
  `GITHUB_BASE_REF`, or `OUTWARD_TOOL_NAME_LIST_BASE` for another base): a
  new entry or more consults is growth and fails. A base that holds neither
  the check nor the list is the change that introduces the check.

## Stated limits

The check has to catch what an ordinary change would do. Deliberate evasion
does not block; these are its stated limits:

- **Outside the three folders.** The passthrough route
  (`src/app/api/agents/passthrough/route.ts`) consults the recorded list, and
  other places of `src/` and `packages/` are not read. Next stage.
- **Other shapes of a list.** A list imported through a package name or more
  than one hop away; a list built at run time (`.add`, a spread of a call,
  `concat`); a list of objects that carry a name.
- **Other shapes of a decision.** A `switch` over a tool name; a comparison
  with a single string literal (`name === "x_send"`); a lookup that reaches
  the marking through more than one hop (a variable of a variable, a function
  in another file); shadowed names.
- **Deliberate disguise.** For example a marking read through a computed key,
  or a list hidden behind a function that the check does not follow.

## Where it runs

In the root vitest suite (`pnpm test:root`) through its test
`scripts/audit/__tests__/outward-tool-name-list-gate.test.mjs`, in one of
the jobs "Perpetual core invariants, root unit suite shard 1 of 2" and
"... shard 2 of 2" (the suite is split by file). It has no workflow step of its
own.

Alone: `node scripts/audit/outward-tool-name-list-gate.mjs` (exit 1 on a
finding), `node scripts/audit/outward-tool-name-list-gate.mjs --census` (what
it finds, as JSON), or
`pnpm exec vitest run --config vitest.config.ts scripts/audit/__tests__/outward-tool-name-list-gate.test.mjs`.
