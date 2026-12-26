# Extension model ids, skill names and tool prefixes in core

Core must not repeat an extension model id or skill name. It must not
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
fails. The check names and skips absent development-only packs. A missing or
invalid lock or manifest fails. Each pack that is present must be a git
checkout of its own that holds the pinned commit.

The check presumes a checkout whose files and folders can be read.

A pack can declare any combination of model ids, skill names and tool
prefixes. The check passes even when no pack declares any. It rejects a
pack that breaks these rules.

- Every pack must have a `cinatra` object. If present, `cinatra.llmProvider`
  and its `models` field must also be objects.
- In `models`, `default` must be a nonempty string if present.
  `allowed` must be a list of nonempty strings if present.

The shared prefix reader checks these fields in `cinatra` when present.

- `mcpPrimitivePrefixes` and `connectionKeys` must be lists of nonempty
  strings. Each connection key must be unique.
- `consumesConnectionFrom` must be a scoped package name other than the
  pack's own name.
- `connectionConfigurationOnly` must be a boolean.

The product's own checks cover other rules, such as a missing `default`,
an empty `allowed` or a `default` outside `allowed`.

Only packs with a truthy `cinatra.kind` supply skill names.
The check reads `cinatra.capabilities` only if it is an object.
It skips arrays. Only nonempty string values count.
Each `skills/<name>/SKILL.md` also supplies the folder name.
A linked `SKILL.md` counts when its target exists in the pinned commit.
A link with a missing target does not count.

The literal scan reads regular files under `src/` and `packages/` with the
extensions `.ts`, `.tsx`, `.mts`, `.cts`, `.js`, `.jsx`, `.mjs` and `.cjs`.
It does not open excluded files. It skips these folders and files.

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

A file in this scope that does not parse fails the check.

A model id or skill name must match a whole string literal, a template
without substitutions or a trimmed JSX text node. A quoted key counts.

The job module is `src/lib/background-jobs-names.ts`. The check copies it
into an empty folder and loads it alone from that copy.
Only the values of `BACKGROUND_JOB_NAMES` count as jobs.

- The head's module is always read. A load error, a missing object or a
  value other than a string fails the check. Empty objects and blank
  strings are valid.
- The base's module is read only when the list has a new skill entry
  against a stage 2 base. The same faults then refuse the entry. Without
  such an entry the base's module decides nothing.

The check reads core tool registrations separately from
`src/lib/authz/__generated__/inventory.json`. It skips only rows marked `passthrough`.
Each row whose `primitiveName` starts with a declared prefix counts once.
The report gives the first matching literal's line or line 1.

## The recorded list

`core-declared-value-gate.recorded.json` records a count and an issue for
each kind, file and value. For a tool, the value is its full name.

The list must say `"stage": 2`. It may be empty.
Every match needs an entry with the exact count.
Lower the count as matches disappear. Remove an entry only when its last
match leaves the file. This holds even if the pack or declaration goes away.
Remove a skill entry when its name becomes a core job.
The check also looks for values dropped from the base list in current core.

## Base comparison

The check uses `CORE_DECLARED_VALUE_BASE` first. Next comes the merge
group's base commit from the event file. A merge group event without a
valid base commit fails at this step. Next comes `origin/<branch>` from
`GITHUB_BASE_REF`. Pull requests need a base. Other runs check the tree
alone if no base is set.

A base list without a stage counts as stage 1. Stage 1 allows and compares
only model ids and tool prefixes. Stage 2 compares all three kinds.
Other stages fail.

Git must confirm that both the gate and list were absent at introduction.
If the list grew against the base, the base moved and the branch left the
list untouched, the check compares growth with the merge base. A merge
group run always compares with its own base commit.

Higher counts and new tool entries fail. A new model entry or a new
skill entry against stage 2 needs all of the following.

- The base file and both base locks must parse.
- The same file must hold at least the recorded number of whole matches
  at the base.
- The check must read every pinned pack. It names unread packs.
- At least one pack must declare the value. Each declaring pack must be new
  to both locks or have a different `resolvedSha` from the base.
- For a skill, the base's job module must load alone and the name must be
  absent from its jobs.

The repository test checks which development packs are missing.
When `requiredOnlyTree()` marks a required-only run, the full tree handles
the base comparison.

## Stated limits

The literal scan excludes comments, unquoted property names, longer text
and templates with substitutions. It does not evaluate expressions.
The tool check covers only inventory registrations. A place can also
appear in the border ledger.

The check does not follow a link in place of the whole `skills` folder.
A linked `SKILL.md` whose target lies outside the pack does not count.

The check skips skill names made of letters and digits alone because they
can be ordinary words. The job module can import only Node's own modules,
because it is loaded alone. Recurring schedule ids are not job names. A
skill name that matches a whole job name belongs to core.

Once a declaration is gone, the check does not follow a recorded value
to another file.

The shared readers refuse locks that pin no pack at all, an inventory
without any core tool and a root `package.json` whose
`cinatra.devExtensions` is missing or names a pack without a pin.
An inventory row of core without a `primitiveName` fails unless it is
marked `passthrough`.

A checkout holds only the pinned commit of a pack. For a moved pin the
check therefore compares the two pins, not the two manifests.

## Next stage

- Read model ids inside longer text such as SQL statements (cinatra#5066).
- Check templates with substitutions.
- Check core's JSON files.
