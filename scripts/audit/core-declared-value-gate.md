# Extension model ids and tool prefixes in core

Core must not repeat a model id declared by an extension. It must not
register a tool whose name starts with an extension's prefix.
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
every pinned pack, it must find at least one model id or tool prefix.

- **Model ids** come from `cinatra.llmProvider.models.default` and
  `cinatra.llmProvider.models.allowed`.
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

A model id must match a whole string literal, a template
without substitutions or a trimmed JSX text node. A quoted key counts.

The check reads core tool registrations separately from
`src/lib/authz/__generated__/inventory.json`. It skips `passthrough` admissions.
Each row whose `primitiveName` starts with a declared prefix counts once.
The report gives the first matching literal's line or line 1.

## The recorded list

`core-declared-value-gate.recorded.json` records a count and an issue for
each kind, file and value. For a tool, the value is its full name.

The check scans core for current declarations and entries in the head
list. An unlisted match or a count mismatch fails. If a base list contains
entries missing from the head list, the base comparison scans the head
tree again for those entries. Each entry that still matches counts as
growth against that base. If the branch left the list untouched and the
base moved, the guard rechecks growth against the merge base.

Lower the count when core drops some matches. Remove the entry only when
the last match of that kind leaves the file. This applies even if the
declaration disappears or the pack leaves both locks.

The check uses `CORE_DECLARED_VALUE_BASE` first, then `origin/<branch>`
from `GITHUB_BASE_REF`. A pull request run without either fails. A merge
group run compares the list when either supplies a base. The merge group
event alone supplies none.

A raised count or a new tool entry fails. A new model id needs
at least `count` whole matches in the same file at the base.
The base source and both base locks must be readable and parseable.
To admit a new model id, the check must read every pinned pack.
At least one must declare the value at its present pin.
Every declaring pack needs a new or moved pin. A new
pin has no entry in either base lock. A moved pin has a different
`resolvedSha`. If the base string count passes but packs are missing,
the check names the entry and asks for those packs to be checked out.

## What proves an exemption

- A passthrough row: its own `road` is `passthrough`; other rows for the same tool still count.
- A file or folder left out: its own path or name meets a scope rule above; a similar name does not.
- A development-only pack that is not checked out: its folder is absent and the required lock does not name it; leaving it out admits no new entry.
- A new model id entry: the base passed this check with the string in the file and no entry, so the declaration is new; only the packs that declare the value can supply the moved pin, and all packs must be read.
- The change that introduces the check: Git lists neither the gate nor its list at the base; a failed read proves nothing.
- A run without a base: it checks the tree alone; the pull request run compares the list with the base.
- A recorded value that no pack declares any more: an entry in either list still counts if core holds the same value of the same kind in the recorded file.
- The tree with only the required extensions: the runner's marker (`requiredOnlyTree()`) says so, not the missing packs. The repository test leaves the base comparison to the full tree there. In every tree it expects exactly the missing development-only packs to be named.

## Stated limits

The literal scan excludes comments, unquoted property names, longer text
and templates with substitutions. It does not evaluate expressions.
The tool check covers only inventory registrations. A place can also
appear in the border ledger.

Once a declaration is gone, the check does not follow a recorded value
to another file.

A checkout holds only the pinned commit of a pack. For a moved pin the
check therefore compares the two pins, not the two manifests.

## Next stage

- Read model ids inside longer text such as SQL statements (cinatra#5066).
- Check templates with substitutions.
- Check core's JSON files.
- Check skill names alongside core's own background job names. A skill can
  share a name with a job. That name belongs to core. Read the job names
  from the module's exports.
