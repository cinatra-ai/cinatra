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
development lock. A missing required pack fails. The output names missing
development-only packs and skips them. Reading errors fail. So does reading
packs and finding no values across all three kinds.

- **Model id.** Read `cinatra.llmProvider.models.default` and every string in
  `cinatra.llmProvider.models.allowed`.
- **Skill name.** Read the string values of the `cinatra.capabilities` object
  and the folder name of each regular file `skills/<name>/SKILL.md`.
  Skip names with neither `-` nor `_` because they can be ordinary words.
  Skip names core declares in `src/lib/background-jobs-names.ts`.
- **Tool prefix.** Read each string in `cinatra.mcpPrimitivePrefixes` with
  the step tools check's prefix reader.

The border gate's product file walker reads TypeScript and JavaScript under
`src/` and `packages/`. It leaves out tests, fixtures, stories, generated
maps and design fixtures. Model ids and skill names must match a whole
string literal, a template without substitutions or a trimmed JSX text
node. A quoted object key counts. Comments do not.

For tools, the check reads core registration rows in
`src/lib/authz/__generated__/inventory.json`. It skips `passthrough` admissions.
Each row whose `primitiveName` starts with a declared prefix counts once.
The report gives the first whole string match for that tool or line 1.

## The recorded list

`core-declared-value-gate.recorded.json` records a count and an issue for
each kind, file and value. For a tool, the value is its full name. An
unlisted item or a higher count fails. Lower the count when places go away.
Remove the entry when the last place goes away. A recorded string or tool
row still counts if the declaration disappears or the pack is absent.

The check compares the list with `CORE_DECLARED_VALUE_BASE` or the pull
request's base branch. A raised count fails. A new entry fails unless it
records a model id or skill name already present at least that many times
in the same file at the base. This covers a change in a pin. A missing or
unparseable base file admits nothing. The first change may introduce the
list when the base holds neither the check nor its list.

## Stated limits

The check misses values built at run time or joined to other text, unquoted
property names and one-word skill names. It misses tool registrations the
inventory does not read and tool names close to a prefix without starting
with it. A value no pinned manifest declares and no skill folder supplies
is outside the scan unless recorded. A place may stand in both this list
and the border ledger.

## Next stage

Read declared model ids inside longer text such as SQL statements. Main
holds three such places in `src/lib/drizzle-store.ts` (cinatra#5066).
Also cover templates with a substitution and core's JSON files.
