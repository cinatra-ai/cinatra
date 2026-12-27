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
fixtures, mocks, test-support and e2e code.

## What counts as a lookup

An id counts as looked up in one place only: as the first argument of a lookup.
The lookups are the `resolve*` functions that
`src/lib/extension-capabilities-registry.ts` exports and the `resolve*` members of
`HostCapabilitiesPort`. Their names are read from those two files. The id is
written there as a text or as the imported constant itself. One form of passing
it on also counts: a function in the same file whose own parameter is handed
unchanged and directly to a lookup, one step only. Every other mention counts
for nothing.

| Form, as written | Counts |
|---|---|
| A text in a lookup called with a dot | yes |
| A lookup member named by a text in brackets | yes |
| The port's lookup of the chosen provider | yes |
| An imported lookup function called by its name | yes |
| The imported constant | yes |
| The imported constant under an import alias | yes |
| `GROUP.member` of an imported group | yes |
| `GROUP["member"]` of an imported group | yes |
| A constant or group member through a namespace import | yes |
| A type assertion on the argument | yes |
| Parentheses around the argument | yes |
| A function declared in the same file hands its own parameter, unchanged and directly, to a lookup; the call of that function | yes |
| The same with a function held in a `const` | yes |
| Two such steps | no |
| A changed value handed to the lookup | no |
| A parameter that the function assigns anew | no |
| A local constant that holds the id | no |
| A choice as the argument | no |
| Two texts added as the argument | no |
| A template with a substitution as the argument | no |
| Another argument of a lookup | no |
| The argument of a registration | no |
| A comparison | no |
| A list | no |
| The name of a default import | no |
| An object key | no |
| A type position | no |
| A comment | no |

## The recorded list

An id that is looked up another way, or not at all, needs an entry in
`capability-lookup-gate.recorded.json` with a numeric Cinatra issue and its
reason. Remove the entry when a counted lookup appears or the SDK drops the id.
The list can only shrink against a same-stage base: a new id needs a counted
form. An earlier stage or a base with neither gate nor list starts comparison
anew. A later stage fails.

Stated limits: the check reads one file at a time and follows names as written.
A lookup handed on by another file, a local name that shadows a function or an
import, and a lookup that never runs are not told apart. Unused SDK exports
belong to a separate stage.

Missing required packs fail. The gate names missing development packs and
defers conclusions that require proving absence. The full root suite requires
every pack. Its two shards in `build-image.yml` use the pinned checkout action.
