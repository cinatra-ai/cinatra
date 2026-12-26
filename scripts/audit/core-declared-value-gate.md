# Core repeats no model id, skill name or tool prefix declared by an extension

An extension owns the model ids and skill names it declares. Core must not
repeat them or register a tool whose name starts with an extension's prefix.
The root test suite runs this check (cinatra#7327).

```sh
node scripts/audit/core-declared-value-gate.mjs
node scripts/audit/core-declared-value-gate.mjs --census
```

The first command checks the recorded list. The second prints what the
current declarations match. Use `--root <dir>` to read another checkout.

## Scope

The check reads each checked-out pack at the commit in the required or
development lock. It names and skips development-only packs that are absent.
A missing required pack or a read error fails the check. If the check reads
any packs, it must find at least one value across the three kinds.

- **Model ids** come from `cinatra.llmProvider.models.default` and
  `cinatra.llmProvider.models.allowed`.
- **Skill names** come from the values of `cinatra.capabilities` and the
  folder of each regular file `skills/<name>/SKILL.md`. The check skips
  names made up entirely of Unicode letters and decimal digits. It also
  skips exact job names from `src/lib/background-jobs-names.ts`.
- **Tool prefixes** come from `cinatra.mcpPrimitivePrefixes`. The step tools
  check reads the same field.

The literal scan reads regular files under `src/` and `packages/` with the
extensions `.ts`, `.tsx`, `.mts`, `.cts`, `.js`, `.jsx`, `.mjs` and `.cjs`.
It skips these folders and files.

- At any depth, folders named `node_modules`, `.git`, `.next`, `.turbo`,
  `dist`, `build`, `coverage`, `__tests__`, `tests`, `__stubs__`, `__mocks__`,
  `__fixtures__`, `__snapshots__`, `fixtures`, `test-support`, `mocks` or `e2e`.
  A folder named `test` stays in scope.
- The exact trees `src/lib/generated/`, `src/lib/authz/__generated__/`,
  `src/lib/object-history/__generated__/` and `src/app/design-fixtures/`.
- File names containing `.test.`, `.spec.`, `.fixture.` or `.stories.`,
  or starting with `vitest.` or `vite.config.`.
- Files ending in `.d.ts`, `.d.mts` or `.d.cts`. The helper modules
  `fixtures`, `conformance-fixtures` and `testing` are also excluded with
  any of the listed source extensions.

A model id or skill name must match a whole string literal, a template
without substitutions or a trimmed JSX text node. A quoted key counts.

The check reads core tool registrations separately from
`src/lib/authz/__generated__/inventory.json`. It skips `passthrough` admissions.
Each row whose `primitiveName` starts with a declared prefix counts once.
The report gives the first matching literal's line or line 1.

## The recorded list

`core-declared-value-gate.recorded.json` records a count and an issue for
each kind, file and value. For a tool, the value is its full name. An
unlisted item or a count mismatch fails. Lower the count when places go
away. Remove the entry when the last place goes away. A recorded string or
tool row still counts if the declaration disappears or the pack is absent.

The check compares the list with `CORE_DECLARED_VALUE_BASE` or the pull
request's base branch. A raised count or a new tool entry fails.
A new model id or skill name entry needs at least the recorded number of
whole matches in the same file at the base. The base source and both base
locks must be readable and parseable.

Every pack read that declares the value must have a new or moved pin.
The check looks for the package in both base locks. A new pin has no base
entry. A moved pin has a different `resolvedSha`. One unchanged declaring
pack rules out the entry.

If no pack read declares the value, an absent development-only pack must
have a new or moved pin. The check then admits the entry, names the pack
and says the entry is judged on the full tree.

The first change may introduce the list when the base holds neither the
check nor its list.

## Stated limits

The literal scan excludes comments, unquoted property names, longer text
and templates with substitutions. It does not evaluate expressions.
Tool matches cover only inventory registrations with a prefix at the start
of the name. The scan covers declared and recorded values. A place can
also appear in the border ledger.

A checkout holds only the pinned commit of a pack. For a moved pin the
check therefore compares the two pins, not the two manifests.

## Next stage

Read declared model ids inside longer text such as SQL statements. Main
holds three such places in `src/lib/drizzle-store.ts` (cinatra#5066).
Also cover templates with a substitution and core's JSON files.
