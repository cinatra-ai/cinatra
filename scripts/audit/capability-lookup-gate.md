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

Which mention of an id counts as a lookup:

| Form, as written | Counts |
|---|---|
| The id as a text | yes |
| The constant by its name | yes |
| The constant under a named import alias | yes |
| `GROUP.member` | yes |
| `GROUP["member"]`, also with `as`, `satisfies`, `!` or parentheses in the brackets | yes |
| A member of a group under an import alias or a plain local alias | yes |
| A member through a namespace, with dots or with texts in brackets | yes |
| In a list, a comparison, a property or a local constant | yes |
| Inside an object passed to any `register` call | yes |
| Another argument of a registration | yes |
| The id argument of `registerProvider` or `registerCapabilityProvider`, called with a dot, a text in brackets or a bare name | no |
| The id argument of the bare `register` helper | no |
| The text that names a module: `import`, `export from`, `import()`, `require()`, `declare module` | no |
| An import or export name, `export default X`, `export = X` | no |
| A type position | no |
| A comment | no |
| The id inside a longer text | no |

Not read, a stated limit: a member chosen by a variable, an id put together
from parts, a member taken out by destructuring, a group held under any other
road, a registration called through `call` or `apply`, and a local name that
shadows an alias.

It accepts any mention marked yes because local helpers vary. It cannot
establish that a lookup runs or follow values through the program. Core's
generated folders are read. Unused SDK exports belong to a separate stage.

Each id without a lookup needs an entry with a numeric Cinatra issue in
`capability-lookup-gate.recorded.json`. Remove the entry when a lookup
appears or the SDK drops the id. The list can only shrink against a same-stage
base. An earlier stage or a base with neither gate nor list starts comparison
anew. A later stage fails.

Missing required packs fail. The gate names missing development packs and
defers conclusions that require proving absence. The full root suite requires
every pack. Its two shards in `build-image.yml` use the pinned checkout action.
