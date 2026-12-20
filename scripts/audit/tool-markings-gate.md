# Every MCP tool declares the five markings

Check: `scripts/audit/tool-markings-gate.mjs` (cinatra#6423, part of cinatra#5056).
Recorded list: `scripts/audit/tool-markings-gate.recorded.json`.
Test of record: `src/lib/__tests__/tool-markings-gate.test.ts`.

The MCP standard revision 2026-07-28 describes a tool with five markings in its
`annotations`: `title`, `readOnlyHint`, `destructiveHint`, `idempotentHint` and
`openWorldHint`. Every MCP tool registration, core's own and each pinned
extension's, declares all five:

- `title`: a text that is not empty;
- `readOnlyHint`, `destructiveHint`, `idempotentHint`, `openWorldHint`: each
  `true` or `false`.

The check fails:

1. a tool that misses one of the five markings, or declares one in another
   form, unless the recorded list holds it;
2. a tool whose markings say that it both only reads and destroys
   (`readOnlyHint: true` together with `destructiveHint: true`), whether the
   list holds it or not. A tool that only reads declares
   `destructiveHint: false`; a tool that writes declares `readOnlyHint: false`.

It replaces the earlier check of cinatra#6423 that every tool registration of a
pinned extension states whether it acts outward
(`scripts/audit/tools-state-outward-gate.mjs`, removed). How the host holds a
call does not change with this check: core's MCP server does not read the
markings yet (cinatra#6468), and the `outward` field stays until cinatra#6471
and cinatra#6435 remove it.

```
pnpm exec vitest run --config vitest.config.ts src/lib/__tests__/tool-markings-gate.test.ts
```

The check boots the host's own registration, so it runs in the root vitest
suite (`pnpm test:root`) through its test of record. It needs the pinned packs
checked out under `extensions/` (`node scripts/ci/sync-dev-extensions.mjs
--pinned`; CI uses `--pinned --shallow`).

## Where an extension declares the markings

Both registration shapes of the SDK take the same type,
`ExtensionToolAnnotations` (`packages/sdk-extensions/src/mcp-connector-contract.ts`):

- a connector MCP module: `server.registerTool(name, { ..., annotations }, handler)`
  (`ExtensionMcpToolConfig.annotations`);
- a `register(ctx)` registration: `ctx.mcp.registerTool({ name, ..., annotations, handler })`
  (`HostMcpToolRegistration.annotations`, SDK ABI 2.13.0).

Core's MCP server passes a registration's `annotations` to `tools/list`
unchanged on both shapes; the extension replay
(`buildReplayedExtensionToolConfig`, `src/lib/extension-mcp-registry.ts`)
copies them. Test: `src/lib/__tests__/tool-markings-pass-through.test.ts`.

## What it reads (this stage)

The host's own registration, booted in-process as the tool-name border test
boots it:

- **The boot.** The `@/lib/register-*` imports of `src/instrumentation.node.ts`
  run, then the boot loader `loadStaticBundleExtensions` activates every
  extension of the generated manifest.
- **Extension tools, road 1.** Every `ctx.mcp.registerTool` registration in the
  host registry (`listExtensionMcpTools`), owned by the package the host
  recorded for it. Read position: the registration object's `annotations`.
- **Extension tools, road 2.** Every `registerTool(name, config, handler)` call
  of each connector MCP module of the generated manifest
  (`GENERATED_CONNECTOR_MCP_MODULES`), built as the host builds it, owned by the
  package whose manifest record (`STATIC_EXTENSION_MANIFEST`) has that module's
  folder. Read position: the second argument's `annotations`.
- **Core's tools.** The host's MCP registration pass `registerAllCapabilities`
  (`src/lib/mcp-server.ts`) against a recording server. A registration whose
  name no extension road registered is core's, owned by the root package
  (`cinatra`). Read position: the second argument's `annotations`.

A tool registered more than once is one item: it misses a marking when one of
its registrations misses it. No word list, no per-extension data in core.

## The recorded list

`unmarked`: one entry `{ item, issue }` per tool that does not declare all five
markings, sorted by item; item `<package>: <tool>`. The issue that removes an
entry: cinatra#6471 for core's own tools, cinatra#6435 for the connectors'.

- A tool that misses a marking and is not listed fails: a NEW tool without the
  markings fails at once.
- A listed tool that declares all five now, or is no longer registered, fails
  until its entry is removed. The list only shrinks.
- On a pull request's run the list is compared with the base's copy through the
  floor base guard (`scripts/audit/lib/floor-base-guard.mjs`; `GITHUB_BASE_REF`,
  or `TOOL_MARKINGS_BASE` for another base): an item the base does not hold is
  growth and fails.
- A pack pinned only for development that is not on disk (the tree pruned to
  the required extensions) is not read and is named on the run; its recorded
  items are not judged. A pack of the required lock that is not on disk fails.

It held 241 tools when the check landed: 189 of core and 52 of 13 pinned
connectors.

## Stated limits

- **A false marking passes.** The check reads what a tool declares, never what
  it does. A tool that declares `readOnlyHint: true` and writes passes. That is
  a deliberate false declaration; the review of the connector covers it.
- **Not read:** the tools of an extension version other than the pinned one; the
  tools of external MCP toolboxes and the tools an outside MCP server relays
  through a connector (cinatra#6435 passes those markings through); the tools of
  published agents; the reserved built-ins the runtime server registers after
  the pass; the primitive handler maps (`GENERATED_CONNECTOR_PRIMITIVE_HANDLERS`),
  which carry no registration.
- A name that core and an extension both register is judged as the extension's.
- A registration made only under a condition the boot does not meet (a feature
  flag, a caller-dependent registration) is read as the boot leaves it.

## Next stage

- The generated authorization inventory (`scripts/build-authz-inventory.mjs`)
  records each tool's markings, so the inventory itself shows a tool without
  them.
