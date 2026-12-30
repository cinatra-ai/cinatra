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
node scripts/audit/core-own-scope-gate.mjs            # check (exit 0 clean, 1 findings, 2 unreadable list, here or on the base)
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
template or a `+` of fixed texts, or another such constant. Each file is read
alone. Its uses are read in

- the file that declares it, by the scoping of the language: a parameter or an
  inner name that is spelled alike is another name;
- a file that takes it from a module of core: with `import { X }` or
  `const { X } = await import("...")`, also under another name; or as `m.X`,
  where `m` is `import * as m from "..."`, `const m = await import("...")` or
  `(await import("..."))` itself. Here the name alone decides: `X` is a name
  under which a file of core exports such a constant and whose text ends in the
  scope. The module is not looked up. It counts as core when its path begins
  with `.`, `@/` or `@cinatra-ai/`.

A file exports such a constant with `export const X`, with `export { X }` or
`export { X as Y }`, or passes it on from another file of core with
`export { X as Y } from "..."`. Then `Y` counts like `X`.

A template or a `+` is read as one text with the constants filled in. Each value
of a tagged template is read on its own. With
`const SCOPE = "@cinatra-ai"`:

| Use | Result |
|---|---|
| the constant on its own: `scope === SCOPE`, `name.slice(SCOPE.length)`, `value ?? SCOPE` | reported |
| an open name: `` `${SCOPE}/` ``, `` `${SCOPE}/${slug}` ``, `SCOPE + "/"` | reported |
| a full package name: `` `${SCOPE}/host` ``, `SCOPE + "/host"` | passes |
| the scope in the middle of a longer text: `` `a package of ${SCOPE} is meant` `` | passes |
| a value of a tagged template, which the tag gets on its own: ``sql`${column} = ${SCOPE}` `` | reported |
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
- Only the constants above are followed. Not read yet is one that reaches its use
  through a module loaded in a `Promise.all`, through `m["X"]`, or through a module
  that is itself passed on (`export * as m from "..."`).
- Not followed either: a `let`, a property of an object, an item of an array, a
  member of a class or an enum, a value chosen by a condition, a parameter's
  default, what a function returns, a constant that holds a regular expression, a
  default export, `require`, and a constant that is written outside the files the
  check reads.
- A constant of another file is known by its name, not by its value. If two files
  of core export a constant of one name and only one of them holds the scope, an
  import of the other one is reported too. The same holds for a name under which
  the constant is passed on.
- A piece that takes the place of an equal one in the same file keeps the count
  and is not seen.
- A regular expression that is written as a string is read as a string.
- Comments and the text between JSX tags are no string pieces.
- A spelling with escapes or in parts (`"cinatra" + "-ai"`) is not read,
  also as the value of a constant.
- A look ahead that completes a name in full (`/^@cinatra-ai\/(?=host$)/`) is
  reported all the same.
- Other languages (SQL, shell, Python) are not read, also SQL inside a string or
  a template.
- Files outside the two roots are not read, among them the rules of the install
  check in `packages/extensions/check/src/`.
