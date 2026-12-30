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
   `destructiveHint: false`; a tool that writes declares `readOnlyHint: false`;
3. a tool whose registrations declare different markings, whether the list
   holds it or not: a connector module read under several actor conditions
   (below), or a tool on both extension roads, declares the same five markings
   on every registration.

How the host holds a call does not change with this check: core's MCP server
does not read the markings yet (cinatra#6468), and the `outward` field still
decides the hold. So the earlier check of cinatra#6423, that every tool
registration of a pinned extension states whether it acts outward
(`scripts/audit/tools-state-outward-gate.mjs`), stays beside this one. It is
removed by cinatra#6471 and cinatra#6435 once the markings drive the hold.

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
  (`HostMcpToolRegistration.annotations`, SDK ABI 2.14.0).

Core's own tools declare them in the second argument of `registerTool`; core's
registries type them as `McpToolMarkings` (`@cinatra-ai/mcp-server`), which
requires all five. They are set by what the handler does (cinatra#6471):

- `readOnlyHint: true` only when the handler and what it calls store nothing.
  Records that Cinatra keeps about the call itself (usage, audit entry) are not a
  write of the tool; a tool that otherwise changes nothing states
  `readOnlyHint: true`;
- `destructiveHint: true` when a call can overwrite or delete something stored;
  `false` for a write that only adds;
- `idempotentHint: true` when a repeat with the same input leaves nothing more
  behind. A repeat that adds a timestamp, increments a counter, uses quota,
  raises a version or adds a revision or another stored row declares `false`,
  even on refusal or failure. Usage and audit records about the call itself
  do not count.
- `openWorldHint: true` when the tool itself reaches a system outside Cinatra: a
  connector, a remote server, a registry or a URL. The configured language model
  is not such a system: a tool whose only outside call goes to that model (to
  classify, summarize or embed data, for example) declares `false`.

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
  folder. Read position: the second argument's `annotations`. The host hands
  each module its trusted actor resolver, and a module may register a tool only
  for a signed-in person, or with markings that depend on the person. So each
  module is built and read once for every condition of that resolver, as the
  connector census of cinatra#6422 reads them
  (`src/lib/__tests__/helpers/served-connector-tool-statements.ts`,
  `CONDITIONS`): no actor, a signed-in user without an organisation, a signed-in
  user in an organisation. The registrations of all conditions are joined.
- **Core's tools.** The host's MCP registration pass `registerAllCapabilities`
  (`src/lib/mcp-server.ts`) against a recording server, with no connector MCP
  module and no extension registration. So every registration of this pass is
  core's, owned by the root package (`cinatra`), whatever its name. Read
  position: the second argument's `annotations`.
- **Published agents' tools.** Core registers one tool for each published agent
  (`registerPublishedAgentTools`). The instance's published agents live in its
  database, so the reading takes three made-up published agents in their place;
  the registration is the same for each agent. Read position: the second
  argument's `annotations`.
- **The runtime server's built-ins.** The tools the runtime server registers
  itself, after the pass (`createMcpRuntimeServer`, built without any
  registration). Read position: the server's own registration.

The recorder takes each registration's markings as they stand when it is made.

A tool registered more than once (under several actor conditions, or on both
extension roads) is one item: it misses a marking when one of its registrations
misses it, and it fails when two of its registrations declare different
markings. No word list, no per-extension data in core.

## The recorded list

`unmarked`: one entry `{ item, issue }` per tool that does not declare all five
markings, sorted by item; item `<package>: <tool>`. The issue that removes an
entry: cinatra#6435 for the connectors'. It holds no tool of core: every tool
core registers declares the five markings.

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

It held 242 tools when the check landed: 189 of core and 53 of 13 pinned
connectors.

## Stated limits

- **A false marking passes.** The check reads what a tool declares, never what
  it does. A tool that declares `readOnlyHint: true` and writes passes. That is
  a deliberate false declaration; the review of the connector covers it.
- **Not read:** the tools of an extension version other than the pinned one; the
  tools of external MCP toolboxes and the tools an outside MCP server relays
  through a connector (cinatra#6435 passes those markings through); the primitive
  handler maps (`GENERATED_CONNECTOR_PRIMITIVE_HANDLERS`), which carry no
  registration.
- A name that core and an extension both register is two items, and each is
  judged on its own.
- A registration made only under a condition the reading does not carry (a
  platform administrator, a feature flag or an environment variable read at
  registration time, a condition an extension's own `register(ctx)` reads once
  at activation, the discovery union for a request that carries a verified
  agent run) is read as the boot and the three actor conditions leave it.

## Next stage

- The generated authorization inventory (`scripts/build-authz-inventory.mjs`)
  records each tool's markings, so the inventory itself shows a tool without
  them.

## Recorded values of the connectors' tools

The check above asks that the markings are there; this list holds their values
(cinatra#7223). Core's MCP server reads them, so a connector version that turns
a write into a read must not arrive unseen with a moved pin.

`scripts/audit/tool-markings-values.recorded.json`, `values`: one entry per
pinned connector tool that declares at least one hint, sorted by item, with each
hint it declares: `readOnlyHint`, `destructiveHint`, `idempotentHint`,
`openWorldHint`.

- A value that differs from the entry fails; the failure names the tool, the
  hint, the old value and the new one. So does a tool that is not in the list,
  and an entry whose tool is gone or declares no hint.
- The failure prints the lines to paste; a new or a dropped tool is a plain edit
  of the list. `pnpm exec vitest run --config vitest.config.ts
  src/lib/__tests__/tool-markings-gate.test.ts` prints them.
- On a pull request's run the list is compared with the base's copy
  (`GITHUB_BASE_REF`, or `TOOL_MARKINGS_BASE`). A hint that turns less careful
  needs a `reason` of one sentence in its entry (at least six words of three
  letters or more, four of them different), new for that change: a write
  becomes a read, a destructive tool becomes not destructive, a tool that reaches
  an outside system becomes one that does not. An undeclared hint counts with the
  careful value. The reviewer of the pull request reads the reason.

**Scope.** The registrations the check reads from the pinned connectors
(`ctx.mcp.registerTool`, and the connector MCP modules under each actor
condition), their `annotations`, the four hints declared `true` or `false`. Not
read: `title`; core's own tools, whose values core's tests hold
(`src/lib/__tests__/core-tool-markings*.test.ts`); what the stated limits above
name. The reason is asked for a tool that the base's list holds under the same
package and tool name. Whether a value is true stays the stated limit above.

**Next stage.**

- A change of `idempotentHint` needs the new value in the list and no reason.
