# SDK capability lookups, stage 1

Run `node scripts/audit/capability-lookup-gate.mjs`. The root Vitest suite
also runs the gate on the checkout.

The TypeScript parser reads top-level `const` declarations under
`packages/sdk-extensions/src` whose names contain `CAPABILIT`. String values
and individual object members supply ids. Version constants ending in
`_VERSION` and the `LLM_CAPABILITIES` feature-key array are outside this
set. Other unreadable declarations fail by name.

The gate reads core under `src/` and `packages/` except `packages/sdk-extensions/`,
plus regular Git blobs at the commits in `cinatra-required-extensions.lock.json`
and `cinatra-dev-extensions.lock.json`. It uses the border gate's JS/TS product
file filters and core walk, excluding declarations, tests, specs, test helpers,
fixtures, mocks, test-support and e2e code. Folders named `test` are left out
too, except that a route file of core under `src/app` (`page`, `route`, `layout` and the
other framework entry files) is read whatever its folder is called, as the shared
reader `scripts/audit/lib/app-entry-file.mjs` decides. A test double folder
(`__tests__`, `__mocks__` and the like) and `src/app/design-fixtures` stay out.
This exception is core's alone: in a pack every folder named above stays out.

Some files of core serve only tests, and neither their folder nor their name says
so. The list names them under `testOnly`, each with its reason, and a lookup in one
of them gives no evidence. The entries were found by their imports: no product file
outside the list imports the file, or it answers in a test run only and its entry
names the product files that load it (`importedBy`). An import by any other product
file fails, and so does an entry whose file or importer is gone. The gate reads every import
declaration, re-export, `import(...)`, `require(...)` and import type of core that writes its
path as a text, and resolves it as TypeScript does. It does not follow a path that is computed
or handed on another way (`new URL(...)`, `require.resolve`, a function made by `createRequire`).

## What counts as a lookup

An id counts as looked up in one place only: written as the argument of a lookup,
as a text or as the imported constant itself. The lookups are the `resolve*`
functions that `src/lib/extension-capabilities-registry.ts` exports and the
`resolve*` members of `HostCapabilitiesPort`; their names are read from those two
files, and the id is their first argument. The registry's functions are read where
they are declared with `export`: a function declaration, or a `const` that holds an
arrow function or a function expression. A wrapper is a function that hands an
id on to a lookup. The check does not read functions to find wrappers: each one
is recorded by name in the list, with the argument that carries the id. Every
other mention counts for nothing.

| Form, as written | Counts |
|---|---|
| A text in a lookup called with a dot | yes |
| A lookup member named by a text in brackets | yes |
| The port's lookup of the chosen provider | yes |
| An imported lookup function called by its name | yes |
| A lookup function called in the registry file that declares it | yes |
| The imported constant | yes |
| The imported constant under an import alias | yes |
| `GROUP.member` of an imported group | yes |
| `GROUP["member"]` of an imported group | yes |
| A constant or group member through a namespace import | yes |
| A type assertion or `satisfies` on the argument | yes |
| Parentheses around the argument | yes |
| A call of a recorded wrapper, at the recorded argument | yes |
| A function that hands the id on and is not recorded | no |
| A function of another file that has a lookup's name and is not imported | no |
| Another argument of a recorded wrapper | no |
| A recorded wrapper's name called as a member | no |
| A local constant that holds the id | no |
| A choice as the argument | no |
| Two texts added as the argument | no |
| A template with a substitution as the argument | no |
| Another argument of a lookup | no |
| The argument of a registration | no |
| A comparison | no |
| A list | no |
| A lookup taken out of the port by destructuring | no |
| A lookup function taken by name from an awaited `import(...)` (next stage) | no |
| The name of a default import | no |
| An object key | no |
| A type position | no |
| A comment | no |

## The recorded list

An id that is looked up another way, or not at all, needs an entry in
`capability-lookup-gate.recorded.json` with a numeric Cinatra issue and its
reason. Remove the entry when a counted lookup appears or the SDK drops the id.
A wrapper entry goes when no call of it carries an id. Both lists can only shrink
against a same-stage base: a new id needs a counted form, and a new wrapper or a
changed argument is refused. An earlier stage or a base with neither gate nor list starts comparison
anew. A later stage fails.

Stated limits: the check follows names as written and does not read what a
recorded wrapper does. It does not read which module a name is imported from: a
function or member of the same name elsewhere, a local name that shadows an
import, and a lookup that never runs are not told apart. Unused SDK exports
belong to a separate stage.

A recorded wrapper has one argument position for all functions of its name.
`hostService` in `wordpress-client.ts` of the WordPress connector takes the id
first, so its calls do not count; other lookups cover the ids they name.

A name that the registry exports in another form (an export list, a re-export, or a
constant that holds the result of a call) is not read as a lookup. It has none today.

Next stage: a lookup function taken from an awaited `import(...)`. One place
uses it, `src/lib/connection-use-gate.ts`, and the id it looks up
(`connection-configuration-presence`) is no constant of the SDK, so this check
does not judge it and the list holds no entry for it.

Product code that nothing imports yet counts as product code: the unused code check
watches it. Build and check scripts of a pack count too; none holds a lookup today.

Missing required packs fail. The gate names missing development packs and
defers conclusions that require proving absence. The full root suite requires
every pack. Its two shards in `build-image.yml` use the pinned checkout action.
