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

The consumers are read from the document's own edges and component types. The
check reads the document as the loader reads it. Each reading goes through one
helper of the check that mirrors one helper of the loader
(`docker/wayflow/context_subflow_injection.py`), named in the helper's
comment:

| Reading | Loader | Check |
|---|---|---|
| A reference | `_component_ref`: `{ "$component_ref": "<id>" }` or the plain string `"<id>"` | `componentRef` |
| `metadata.cinatra` | `_metadata_cinatra` | `metadataCinatra` |
| A flow definition | `_is_flow_definition`: a string `id` and an object `$referenced_components`, a string or object `start_node`, or an array `nodes` | `isFlowDefinition` |
| The definition that holds a marker | `_markers_with_definitions`: the nearest enclosing flow definition, the root for its own nodes | `enclosingDefinitions` |
| The steps of a definition | the `node_ids` of `_consumer_edges_for_slot` and `_hand_down_to_child`: the references its `nodes` array lists | `listedNodeIds` |
| The edges | `data_flow_connections` as an array of objects, each end by `_component_ref` (`_consumer_edges_for_slot`, `_hand_down_to_child`) | the loop in `judgeFlow` |
| The node running an embedded agent | `_hand_down_to_child`: a component of the definition, listed in its `nodes`, whose `subflow` is a reference to that agent's flow | `consumerKind` |
| A sub-flow reference | `_plan_token_fill` with `_referenced_flow_definitions`: every Flow keyed by the reference in any `$referenced_components` of the document; exactly one is used | `referencedFlowDefinitions` |
| The owner package of a definition | `_resolve_owner_package`: the definition's own `packageName` and the `packageName` of every node whose `subflow` is an object with `$component_ref` equal to the definition's id; exactly one, else a mount error | `ownerPackage` |
| A marker | `_definition_local_marker_slots`, the injection skip rule: any node with either purpose prefix and a non-empty slot | core's `readContextMarkers` |

Then:

- The copy is the marker node. Its definition D is the nearest enclosing flow
  definition, and its key K is the key it sits under in D's
  `$referenced_components`.
- Its consumers are the destinations of every edge in D's
  `data_flow_connections` whose `source_node` names K, whatever its output.
- A consumer is an **embedded child agent** when it is a FlowNode of D that D's
  `nodes` lists, its `subflow` is a reference that names exactly one Flow, and
  that Flow's owner package is another package than D's owner (both read by the
  owner rule above).

So these are refused:

- a copy that feeds a step of the agent's own flow, also when it feeds a child
  agent as well (in any reference form on either end of either edge);
- a copy with no consumer edge;
- a copy that feeds a FlowNode that embeds a sub-flow of the same agent (the
  Flow's owner is D's owner). That sub-flow is part of the agent's own flow.
  The loader serves its context from the start (a FlowNode with a
  `contextSlotBindings` input is a consumer to the loader like any other
  executable node), and the owner's decision gives each agent one context
  screen, not one per sub-flow;
- a copy whose consumer's owner, or D's owner, cannot be read (none named, or
  two different ones), where the loader would fail the mount;
- a copy that feeds a FlowNode whose subflow is inline, or a reference that
  names no Flow or several;
- an edge end that is no reference, and a consumer that D's `nodes` does not
  list;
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

## Where the check reads differently from the loader, on purpose

- **The owner from a string-form subflow reference.** The loader's owner rule
  reads a referencing node's `packageName` only when its `subflow` is an
  object (`subflow.get("$component_ref")`, not `_component_ref`). The check
  does the same. So a child embedded by a string-form reference counts as a
  child agent only when the child's Flow names its own `packageName`.
- **An inline child flow is refused.** The loader finds the node running an
  embedded agent only by a reference to that agent's flow
  (`_hand_down_to_child`). An inline subflow is no such node, so the check
  does not count it as a child agent.
- **Only a FlowNode is a child agent.** The loader's `_hand_down_to_child`
  takes any component with a `subflow` reference. The rule allows a copy in
  front of an embedded agent that a FlowNode runs; a MapNode or another node
  with a subflow is refused (stricter than the loader).
- **A marker on any node.** The loader's injection skip rule
  (`_definition_local_marker_slots`) takes a marker on any node; its token fill
  (`_marker_slot`) takes FlowNodes only. The check follows the skip rule,
  because that rule decides that the stored bytes run instead of core's
  template.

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
