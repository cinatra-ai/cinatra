# Core does not decide on its own package scope

Check: `scripts/audit/core-own-scope-gate.mjs` (cinatra#7871, part of cinatra#5056).
List: `scripts/audit/core-own-scope-gate.recorded.json`.
Tests: `scripts/audit/__tests__/core-own-scope-gate.test.mjs`.

Core treats a package the same whoever made it. So core's product code does not
decide on core's own package scope, and does not cut that scope from a name.
The places that stand on main when the check lands are recorded once, each with
its reason. The list only shrinks.

```
node scripts/audit/core-own-scope-gate.mjs            # check (exit 0 clean, 1 findings, 2 unreadable list)
node scripts/audit/core-own-scope-gate.mjs --census   # print what it finds
```

## Files read

Code files (`.ts`, `.tsx`, `.mts`, `.cts`, `.js`, `.jsx`, `.mjs`, `.cjs`) under
`src/` and `packages/<name>/src/`, parsed with the TypeScript parser. Left out:
tests, specs, stories, `.d.ts`, `__tests__/`, `__fixtures__/`, `__mocks__/`,
`__stubs__/`, `src/lib/generated/` and `src/app/design-fixtures/`.

## What counts as the scope

A fixed text that is the scope alone: `cinatra-ai`, `@cinatra-ai` or
`@cinatra-ai/`. A package name in that scope (`@cinatra-ai/host`) is not the
scope alone and is not read here.

The text can be a string, a template or a `+` chain of fixed parts, or a
`const`: of the same file, or a scope constant that another core file exports,
read by its name.

## Forms read

| Form | Example |
|---|---|
| a comparison (`===`, `==`, `!==`, `!=`, `case`) with the scope, or with the scope in front of an open name | `scope === "cinatra-ai"`, `` name === `@cinatra-ai/${slug}` `` |
| a text method that gets the scope as its first argument: `startsWith`, `endsWith`, `includes`, `indexOf`, `lastIndexOf`, `replace`, `replaceAll`, `split` | `name.replace("@cinatra-ai/", "")` |
| `includes`, `indexOf` or `has` on a list or a `Set` of fixed values that holds the scope, written in place or as a `const` of the same file | `OWN.has(scope)` |
| a regular expression literal, or a fixed pattern given to `RegExp`, that holds the scope with no fixed name behind it | `/^@cinatra-ai\//` |

Each place is one entry: the file and the code of the form, with the count of
equal places in the file.

A log line is read like any other place. The log lines that stand today are
recorded.

## The list

An entry holds `file`, `code`, `count` and `reason`. The check fails for a place
the list does not hold, for a recorded place that is gone, and for an entry
without a reason. On a pull request and in the merge queue the list is compared
with the base: a new entry or a raised count fails.

## Limits

- The scope as a default value (`scope ?? "@cinatra-ai"`), as a part of a path
  or of a query, or as a value of a field is not a decision and is not read.
- A value that a function returns, a `let`, an object field and an environment
  value are not followed.
- A scope constant that is exported again under another name is not followed.
- Other languages (SQL, shell, Python) and files outside the two roots are not
  read.
