# Core does not write its own package scope

Check: `scripts/audit/core-own-scope-gate.mjs` (cinatra#7871, part of cinatra#5056).
List: `scripts/audit/core-own-scope-gate.recorded.json`.
Tests: `scripts/audit/__tests__/core-own-scope-gate.test.mjs`.

Core treats a package the same whoever made it. So core's product code does not
write core's own package scope on its own, and no open name in that scope. The
check reads what is written, wherever it stands and whatever is done with it. A
use of a constant that holds such a text is read as if the text stood there. The
places and uses that stand on main when the check learns to read them are
recorded once, each with its reason.

```
node scripts/audit/core-own-scope-gate.mjs            # check (exit 0 clean, 1 findings, 2 a list or an import that cannot be read)
node scripts/audit/core-own-scope-gate.mjs --census   # print what it finds
```

## Files read

Code files (`.ts`, `.tsx`, `.mts`, `.cts`, `.js`, `.jsx`, `.mjs`, `.cjs`) under
`src/` and `packages/<name>/src/`, parsed with the TypeScript parser. Left out:
tests, specs, stories, `.d.ts`, `__tests__/`, `__fixtures__/`, `__mocks__/`,
`__stubs__/`, `src/lib/generated/` and `src/app/design-fixtures/`.

## What it reads

Every written piece of a file: a string literal, a piece of a template (the
fixed text before, between and behind the `${}` parts) and a regular expression.
A piece is reported when it is one of these:

| Written piece | Reported |
|---|---|
| a string or a template piece that is the bare scope | `"cinatra-ai"`, `"@cinatra-ai"`, `` `@cinatra-ai` `` |
| a string or a template piece that ends in an open name: `@cinatra-ai/` with nothing fixed behind it; without the `@` it stands at the start of the piece, as in an agent id | `"@cinatra-ai/"`, `` `@cinatra-ai/${slug}` ``, `"cinatra-ai/"`, `` `cinatra-ai/${slug}` `` |
| a regular expression with the bare scope as one of its fixed texts | `/^@cinatra-ai$/`, `/^@(?:cinatra-ai\|acme)$/` |
| a regular expression with an open name as one of its fixed texts | `/^@cinatra-ai\//`, `/^cinatra-ai\//`, `/^@cinatra-ai\/([a-z-]+)$/` |

The fixed texts of a regular expression are its runs of plain characters, read
through its groups and choices. An open part (a class, `.`, an anchor, the end)
closes a run. A part that can be absent is read with and without it. What a look
ahead holds is read on its own and together with the text before it; it does not
close that text. What a look behind holds is read together with the text that
follows it.

These pieces are not its subject and pass:

| Written piece | Example |
|---|---|
| a full package name | `"@cinatra-ai/host"`, `` `@cinatra-ai/host/${path}` `` |
| a regular expression that names packages in full, also with a fixed group | `/^@cinatra-ai\/(?:agents\|skills)$/` |
| another scope that starts alike | `"@cinatra-ai-labs/"` |
| a longer text with the scope in the middle of it | `"extensions/cinatra-ai/"`, a sentence |

An entry is the file and the piece as it is written, spaces included, with the
count of equal pieces in the file. A log line is read like any other place.

## Uses of a constant

A constant is a `const` with one name and a value that is all fixed: a string, a
template or a `+` of fixed texts, or another such constant. Its uses are read in

- the same file, by the scoping of the language: a parameter or an inner name
  that is spelled alike is another name;
- a file that takes it from another file of core: `import { X }` (also under
  another name), `import * as m` with `m.X`, `const { X } = await import("...")`,
  `const m = await import("...")` with `m.X`, `(await import("...")).X`, and both
  forms in `const [a, b] = await Promise.all([import("..."), ...])`, and through
  files that pass it on with `export { X }`, `export { X } from` or
  `export * from`.

A name that is imported or exported as a type (`import type`, `export type`,
`{ type X }`) is no value and is not followed, also when its file holds types only.

An import is resolved by TypeScript with the project's own `tsconfig.json`: a
relative path, `@/...`, a workspace package and its inner paths, whether its
`exports` or the `paths` of the settings name them. Where types are written by
hand, the source is read. An import inside core that a use
depends on and that leads to no source ends the run red (exit 2); it is never
taken as clean; a `#name` of a package's own `imports` counts as inside core. An
outside package, an extension and a file that is no code (a style sheet, JSON, a
picture, a font, a text; `NO_CODE` in the script lists the endings) are not
followed. A package that exports such a file under a name without its ending ends
the run red when a member of it is used.

A template or a `+` is read as one text with the constants filled in. With
`const SCOPE = "@cinatra-ai"`:

| Use | Result |
|---|---|
| the constant on its own: `scope === SCOPE`, `name.slice(SCOPE.length)`, `value ?? SCOPE` | reported |
| an open name: `` `${SCOPE}/` ``, `` `${SCOPE}/${slug}` ``, `SCOPE + "/"` | reported |
| a full package name: `` `${SCOPE}/host` ``, `SCOPE + "/host"` | passes |
| the scope in the middle of a longer text: `` `a package of ${SCOPE} is meant` `` | passes |
| the constant in an import, an export list or a type: `typeof SCOPE` | passes |

An entry of a use is the file and the expression as it is written, with the count
of equal ones. The place where the constant is written is an entry of its own.

## The list

The list has two sections: `places`, the written pieces, and `uses`, the uses of a
constant. An entry holds `file`, `code`, `count` and `reason`. The check fails for
a place or a use the list does not hold, for a recorded one that is gone, and for
an entry without a reason. So a cleaned-up place leaves the list with the same change, and
it cannot come back without a new entry.

## Against the base branch

The list only shrinks. It is compared with its copy on the base branch, through
`scripts/audit/lib/floor-base-guard.mjs`: a new entry or a raised count fails,
also when the same change writes the place. When the base moved and the change
does not touch the list, the merge base decides. A list on the base that cannot
be read fails the run. A base list without the section `uses` was written before
the check read them: its places are compared, the uses are not. The base is the revision in `CORE_OWN_SCOPE_BASE`, else
the base of a merge queue group, else the pull request's base branch. A run with
none of these, such as a push to the main branch, says so and does not compare.

## Why it is built

- Wrong code stands in core today: the recorded places.
- A place that is cleaned up must not come back.

The check reads core only, no extension.

## Limits

- An entry is a file and a written piece. A recorded place that moves to another
  file, or that is written another way, counts as new against the base.
- Only the constants above are followed. Not followed are: a `let`, a property of
  an object, an item of an array, a member of a class or an enum, a value chosen
  by a condition, a parameter's default, what a function returns, a constant that
  holds a regular expression, a default export, `export * as`, `require`, a
  `.then` or a `.catch` on an import, an import that is chosen by a condition or
  kept for later (`module ??= import("...")`), `m["X"]`, a list of modules that is
  not written as `Promise.all([...])` (also `Promise.all([...] as const)`), names exported out of an import
  (`export const { X } = await import("...")`), and a constant that is written
  outside the files the check reads.
- A piece that takes the place of an equal one in the same file keeps the count
  and is not seen.
- A regular expression that is written as a string is read as a string.
- Comments and the text between JSX tags are no string pieces.
- A spelling with escapes or in parts (`"cinatra" + "-ai"`) is not read. A file is
  opened for its uses when it writes `cinatra-ai` or the name of a constant that
  was found so far.
- A look ahead that completes a name in full (`/^@cinatra-ai\/(?=host$)/`) is
  reported all the same.
- Other languages (SQL, shell, Python) are not read, also SQL inside a string or
  a template.
- Files outside the two roots are not read, among them the rules of the install
  check in `packages/extensions/check/src/`.
