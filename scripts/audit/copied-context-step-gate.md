# A pinned flow carries no copied context step directly after its start

Check: `scripts/audit/copied-context-step-gate.mjs` (cinatra#5941, part of cinatra#5056).
Tests: `scripts/audit/__tests__/copied-context-step-gate.test.mjs`.

The context step is core's lifecycle screen. An agent declares only its context
slots, in `metadata.cinatra.contextSlots` of its flow file. Core's loader adds
the context step from core's own template when it mounts the flow
(`docker/wayflow/context_subflow_injection.py`, template
`docker/wayflow/context_subflow_template.json`). It places that step directly
after the start node of the flow that declares the slot. So a copied context
step directly after the start is exactly the step core adds itself, and the
check refuses it:

> Declare the context slot in metadata.cinatra.contextSlots of the flow and
> remove the copied context step; core adds the context step.

It is a plain rule: no recorded number, no list and no data about any
extension.

```
pnpm exec vitest run scripts/audit/__tests__/copied-context-step-gate.test.mjs
```

The check imports core's TypeScript source, so it runs in the root vitest suite
(`pnpm test:root`) through that test. It needs the pinned packs checked out
under `extensions/` (`node scripts/ci/sync-dev-extensions.mjs --pinned`; CI
uses `--pinned --shallow`).

## What it reads

- **Files:** each `cinatra/*.json` at the root of every pinned pack (both locks
  and `cinatra.devExtensions`), read from the lock's pinned commit. A file whose
  root object is not a Flow is not read.
- **A copy:** a node found by core's `readContextMarkers`
  (`src/lib/artifacts/context-attestation.ts`, the reading the server's context
  verifier uses): `metadata.cinatra.purpose` is
  `author-placed-context-resolution-for-<slotId>` or
  `loader-injected-context-resolution-for-<slotId>`. Both families follow the
  same rule; a flow file that holds the loader-injected marker carries a stored
  copy of the loader's output.
- **Inside ONE flow definition D**, the nearest enclosing definition of the
  copy (as the loader's `_markers_with_definitions` finds it):
  - the copy's key in D's `$referenced_components`;
  - D's `start_node`;
  - D's `control_flow_connections`, each edge's `from_node` and `to_node`.

Every name it compares is read from D itself, so no reference is resolved in
another scope.

## What "directly after the start" means

A copy is directly after the start when it is reachable from D's start node
over D's control edges through copies of D only:

- the destination of **any** control edge from the start: the loader chains its
  step after the start whatever number of edges leave the start;
- the destination of a control edge from another copy that is itself directly
  after the start: the loader chains the steps it adds one after another
  (start, then `context_<slot1>`, then `context_<slot2>`, in declaration order).

A declared slot that core adds (for example a brand voice slot with no copy in
the file) is not in the file, so a copy next to it is still directly after the
start.

## The three readings, loader and check

| Reading | Loader (`context_subflow_injection.py`) | Check |
|---|---|---|
| A reference | `_component_ref`: `{ "$component_ref": "<id>" }` or the plain string `"<id>"` | `componentRef`, the same two forms |
| The start node | `_component_ref(definition.get("start_node"))` in `_inject_into_definition` | `componentRef(D.start_node)` |
| The start's outgoing edges | `original_start_edges`: the objects of `control_flow_connections` whose `_component_ref(from_node)` is the start | the objects of D's `control_flow_connections`, both ends by `componentRef` |
| Where the step goes | chained after the start, the added steps one after another, each named by its key | a copy's key, reached from the start through copies only |

## Stated limits

- **A copy later in a flow is not refused** (ends with the context epic
  cinatra#5949). Core cannot place a context step there yet: a context step at
  the point where the run reaches a child agent. Until then a new flow may still
  carry a copy later in the flow. The check prints each such copy on its run.
- **Pinned flows only.** The same rule in an extension's own repository is the
  next stage.
- **Flows assembled at run time** are not read.
- **A copy that drops the marker** is not recognised. When the flow declares
  that slot, the loader injects core's step, meets the same ids and fails the
  agent's mount (an id collision is a mount error).
- **A start node that is no reference** (in neither form): the loader cannot
  place a step there either, so the check finds no copy directly after it.
- **A copy that is not a component of D** (not under a key of D's
  `$referenced_components`): edges name steps by those keys, so no edge can
  reach it, and the check does not refuse it.
- A pack pinned only for development that is not checked out is not read and
  is named on the run; a pack of the required lock that is not checked out is a
  scanner error.
