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

The check uses `CORE_DECLARED_VALUE_BASE` first, then `origin/<branch>`
from `GITHUB_BASE_REF`. A pull request run without either fails. A merge
group run compares the list when either supplies a base. The merge group
event alone supplies none.

A raised count or a new tool entry fails. A new model id or skill name
needs at least `count` whole matches in the same file at the base.
The base source and both base locks must be readable and parseable.
For a skill, the check also reads `src/lib/background-jobs-names.ts`
at the base and now. It refuses the entry if the base file cannot be read
or parsed, or if the skill name was a core job name at the base, even
if it now appears only as a recurring schedule id.

The check must read every pinned pack. At least one must declare the value
at its present pin. Every declaring pack needs a new or moved pin. A new
pin has no entry in either base lock. A moved pin has a different
`resolvedSha`. If the base string count passes but packs are missing,
the check names the entry and asks for those packs to be checked out.

## What proves an exemption

- A skill name of letters and digits: every character is a Unicode letter or decimal digit; a matching part of a name is insufficient.
- A core job name: the whole skill name matches a `job` row; a recurring schedule id is a `job id` row.
- A passthrough row: its own `road` is `passthrough`; other rows for the same tool still count.
- A file or folder left out: its own path or name meets a scope rule above; a similar name alone does nothing.
- A development-only pack that is not checked out: its directory is absent and the required lock omits it; skipping it admits no new entry.
- A new entry: the base passed this check with the string present but no entry in its list. For a skill, the base job names rule out a lost job exemption; only a declaring pack can supply a pin.
- The change that introduces the check: Git lists neither the gate nor its list at the base; a failed read proves no absence.
- A run without a base: it checks the tree and compares nothing with a base; pull request runs and merge group runs with a base do their own comparisons.
- A recorded value that no pack declares any more: its string or tool row stays an item while present; losing the declaration exempts nothing.
- The tree with only the required extensions: `requiredOnlyTree()` reads the runner's marker; missing packs alone never select this mode. The test checks the list against this tree and leaves the base comparison to the full tree.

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
