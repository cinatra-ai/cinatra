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

An exact string literal or a constant reference counts anywhere in value
code except the first argument of `registerProvider`, `registerCapabilityProvider`
or the host helper `register`. Comments, type positions and import/export
specifiers do not count. The check matches names, property accesses, simple
named import aliases and local object aliases. It accepts any such mention
because local helpers vary. It cannot establish runtime use or resolve
arbitrary data flow. Unused SDK exports belong to a separate stage.

Each id without a lookup needs an entry with a numeric Cinatra issue in
`capability-lookup-gate.recorded.json`. Remove the entry when a lookup
appears or the SDK drops the id. The list can only shrink against a same-stage
base. An earlier stage or a base with neither gate nor list starts comparison
anew. A later stage fails.

Missing required packs fail. The gate names missing development packs and
defers conclusions that require proving absence. The full root suite requires
every pack. Its two shards in `build-image.yml` use the pinned checkout action.
