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

The check reads packs at the commits in both locks. A missing required pack
fails. The check names and skips absent development-only packs. Unreadable
folders, locks and manifests fail. Malformed fields fail too.

A pack can declare either kind of value, both or neither. The check also
passes when no pack declares any.

- A provider declares model ids in `cinatra.llmProvider.models`.
  It reads `default` and `allowed`. Each id is a nonempty string.
- The step tools reader takes prefixes from `cinatra.mcpPrimitivePrefixes`.
  The field may be absent or list zero or more nonempty strings.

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
`src/lib/authz/__generated__/inventory.json`. It skips only rows marked `passthrough`.
Each row whose `primitiveName` starts with a declared prefix counts once.
The report gives the first matching literal's line or line 1.

## The recorded list

`core-declared-value-gate.recorded.json` records a count and an issue for
each kind, file and value. For a tool, the value is its full name.

The list may be empty. Every match needs an entry with the exact count.
Lower the count as matches disappear. Remove an entry only when its last
match leaves the file. This holds even if the pack or declaration goes away.
The check also looks for values dropped from the base list in current core.

## Base comparison

The check uses `CORE_DECLARED_VALUE_BASE` first, then `origin/<branch>`
from `GITHUB_BASE_REF`. Pull requests need a base. A merge group event
alone supplies none. Other runs check the tree alone if no base is set.

Git must confirm that both the gate and list were absent at introduction.
If main moved and the branch left the list untouched, the check compares
growth with the merge base.

Higher counts and new tool entries fail. A new model entry needs all of
the following.

- The base file and both base locks must parse.
- The same file must hold at least the recorded number of whole matches
  at the base.
- The check must read every pinned pack. It names unread packs.
- At least one pack must declare the id. Each declaring pack must be new
  to both locks or have a different `resolvedSha` from the base.

The repository test checks which development packs are missing.
When `requiredOnlyTree()` marks a required-only run, the full tree handles
the base comparison.

## Stated limits

The literal scan excludes comments, unquoted property names, longer text
and templates with substitutions. It does not evaluate expressions.
The tool check covers only inventory registrations. A place can also
appear in the border ledger.

Once a declaration is gone, the check does not follow a recorded value
to another file.

The shared readers refuse locks that pin no pack at all and an inventory
without any core tool.

A checkout holds only the pinned commit of a pack. For a moved pin the
check therefore compares the two pins, not the two manifests.

## Next stage

- Read model ids inside longer text such as SQL statements (cinatra#5066).
- Check templates with substitutions.
- Check core's JSON files.
- Check skill names alongside core's own background job names. A skill can
  share a name with a job. That name belongs to core. Read the job names
  from the module's exports.
