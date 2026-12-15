# A pinned flow carries no context step of its own

Check: `scripts/audit/copied-context-step-gate.mjs` (cinatra#5941, part of cinatra#5056).
Tests: `scripts/audit/__tests__/copied-context-step-gate.test.mjs`.

The context step is core's lifecycle screen. An agent declares only its context
slots, in `metadata.cinatra.contextSlots` of its flow file. Core's loader adds
the context step from core's own template when it mounts the flow
(`docker/wayflow/context_subflow_injection.py`, template
`docker/wayflow/context_subflow_template.json`). This check refuses a pinned
flow that carries a context step of its own. It allows one kind, which is
stated below as a limit with an end. It is a plain rule: no recorded number, no
list and no data about any extension.

```
pnpm exec vitest run scripts/audit/__tests__/copied-context-step-gate.test.mjs
```

The check imports core's TypeScript source, so it runs in the root vitest suite
(`pnpm test:root`) through that test. It needs the pinned packs checked out
under `extensions/` (`node scripts/ci/sync-dev-extensions.mjs --pinned`; CI
uses `--pinned --shallow`).

## What it reads

- **Packs:** the pinned packs, found as the agent extension code gate finds
  them: every entry of `cinatra-required-extensions.lock.json` and
  `cinatra-dev-extensions.lock.json` and every key of `cinatra.devExtensions`
  in the root `package.json`, each at its lock's `resolvedSha`, in its git
  checkout under `extensions/<scope>/<name>`.
- **Files:** each `cinatra/*.json` at the pack root, read from the pinned
  commit (not from the working tree). A file whose root object is not a Flow
  (`component_type` `"Flow"`) is not read.
- **Positions:** every node at any depth of such a file (the root flow, its
  `$referenced_components`, nested flow definitions such as the children a
  compiled orchestrator inlines, and arrays). For each copy found: the
  `$referenced_components` and `data_flow_connections` of the Flow definition
  that holds it, and the components those edges name.

It reads pinned flows only. The same rule in an extension's own repository (a
check that runs in that repository's CI on its own flow files) is the next
stage and is not built here.

## What a copy is

A copy is recognised by core's own reading, `readContextMarkers` in
`src/lib/artifacts/context-attestation.ts`. The server's context verifier uses
the same function for its legacy rule. It returns every node whose
`metadata.cinatra.purpose` is one of:

- `author-placed-context-resolution-for-<slotId>`: the marker FlowNode of a
  hand-copied step (with `context-<slotId>-subflow`, `context_<slotId>` and
  `ctx-<slotId>-<kind>` in core's id grammar);
- `loader-injected-context-resolution-for-<slotId>`: the marker the loader puts
  on the step it adds. The loader adds it only to the document it mounts, so a
  flow **file** that holds it carries a stored copy of the loader's output.

The loader's header says that a definition which already carries a marker of
either family gets no second sub-flow. So for that slot the stored bytes run,
not core's template. Both families are judged by the same rule.

## The rule

Each copy is judged on its own. A copy is **allowed** when it has at least one
consumer and every consumer is an embedded child agent. Every other copy is
**refused**.

The consumers are read from the document's own edges and component types, in
the way the loader wires them (`_consumer_edges_for_slot`: a DataFlowEdge from
the context FlowNode to an executable node of the same definition's `nodes`):

- The copy is the marker node. It sits in the `$referenced_components` of a
  Flow definition D (the root flow or a nested one) under a key K.
- Its consumers are the destination nodes of every edge in D's
  `data_flow_connections` whose `source_node` is K, whatever its output.
- A consumer is an **embedded child agent** when it is a FlowNode in D's
  `$referenced_components`, its `subflow` is a Flow (a `$component_ref` into
  D's or the root's `$referenced_components`, or inline), and its
  `metadata.cinatra.packageName` names another package than the owner of D.
  The owner of D is read as the loader reads it (`_resolve_owner_package`):
  D's own `metadata.cinatra.packageName`, else the `packageName` of the
  FlowNodes that embed D. For the root flow, the pinned package's own name is
  used when the flow names none.

So these are refused:

- a copy that feeds a step of the agent's own flow, also when it feeds a child
  agent as well;
- a copy with no consumer edge;
- a copy that feeds a FlowNode that embeds a sub-flow of the same agent (no
  `packageName`, or the agent's own). That sub-flow is part of the agent's own
  flow. The loader serves its context from the start (a FlowNode with a
  `contextSlotBindings` input is a consumer to the loader like any other
  executable node), and the owner's decision gives each agent one context
  screen, not one per sub-flow;
- a copy that feeds a package-named FlowNode whose subflow is not a Flow;
- a marker that sits in no flow definition's `$referenced_components`.

The message for a refused copy tells the author what to do: declare the context
slot in `metadata.cinatra.contextSlots` and remove the copied step; core adds
the context step.

## Stated limit: the allowed kind (ends with cinatra#5949)

A copy whose context only embedded child agents consume is allowed **today**.
The loader places the step it adds directly after the start node of the
definition that declares the slot (`_inject_into_definition`: start, then
`context_<slotId>`, then the start's old successors). So it cannot yet show an
outer agent's context at the point where the run reaches the child agent that
uses it. The owner decided on 2026-12-15 that every agent, the outer one and
each child, has its own context screen, and that a child's screen appears when
the run reaches that child. Until core's loader can do that (the context epic
cinatra#5949), a copy in that position is the only way to get the decided
behaviour. A **new** agent may use the same form until then. When the loader can
place the step there, this exception is removed and such copies are refused
like any other.

The check prints each allowed copy on its run, with this limit.

## Not read, and other stated limits

- A pack pinned only by the dev lock or `cinatra.devExtensions` that is not
  checked out is not read and is named on the run. A pack pinned by the
  required lock that is not checked out is a scanner error.
- A copied step without a marker is not recognised. When the flow declares
  that slot, the loader injects core's step, meets the same ids and fails the
  agent's mount (an id collision is a mount error). A copy that carries no
  marker and whose slot is not declared is not recognised by this stage.
- Files outside `cinatra/*.json` at the pack root, and a flow put together at
  run time, are not read.
