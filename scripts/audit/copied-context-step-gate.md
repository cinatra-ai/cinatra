# A pinned flow carries no context step of its own

Check: `scripts/audit/copied-context-step-gate.mjs` (cinatra#5941, part of cinatra#5056).
Record: `scripts/audit/copied-context-step-gate.recorded.json`.
Tests: `scripts/audit/__tests__/copied-context-step-gate.test.mjs`.

The context step is core's lifecycle screen. An agent declares only its context
slots, in `metadata.cinatra.contextSlots` of its flow file. Core's loader adds
the context step from core's own template when it mounts the flow
(`docker/wayflow/context_subflow_injection.py`, template
`docker/wayflow/context_subflow_template.json`). Some pinned agents still carry
a hand-copied copy of that sub-flow in their own flow file; cinatra#5944 removes
them, one repository at a time, and core's pin moves follow. This check stops a
new copy from appearing.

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
- **Positions:** every node at any depth of such a file: the root flow, its
  `$referenced_components`, nested flow definitions (for example the children a
  compiled orchestrator inlines) and arrays.

It reads pinned flows only. The same rule in an extension's own repository (a
check that runs in that repository's CI on its own flow files) is the next
stage and is not built here.

## What a copy is

A copy is recognised by core's own reading, `readContextMarkers` in
`src/lib/artifacts/context-attestation.ts`. The server's context verifier uses
the same function for its legacy rule. It returns every node whose
`metadata.cinatra.purpose` is one of:

- `author-placed-context-resolution-for-<slotId>`: the marker FlowNode of a
  hand-copied sub-flow (with `context-<slotId>-subflow`, `context_<slotId>` and
  `ctx-<slotId>-<kind>` in core's id grammar);
- `loader-injected-context-resolution-for-<slotId>`: the marker the loader puts
  on the sub-flow it adds. The loader adds it only to the document it mounts.
  A flow **file** that holds it carries a stored copy of the loader's output.
  The loader's header says that a definition which already carries a marker of
  either family gets no second sub-flow. So for that slot the stored bytes run,
  not core's template, and the check counts it as a copy.

A flow counts once, whatever number of markers it holds. The check keeps no
list of names and no data about any extension.

## The number

The check holds one number: how many pinned flows carry a copy. The record
holds that number (`flowsWithCopiedContextStep`), never a package name. The
check prints the packages it found in its output only.

- More flows with a copy than recorded fails.
- Fewer than recorded, with every pinned pack read, fails until the record is
  lowered to the number found. (A pin move that removes a copy lowers the
  record in the same change.)
- With the record at zero, the check is a plain refusal of any pinned flow
  with a copy.
- On a pull request's run, a record higher than the base branch's copy fails,
  through the floor base guard (`scripts/audit/lib/floor-base-guard.mjs`, the
  check's own base variable `COPIED_CONTEXT_STEP_BASE`). The change that
  introduces the check (a base that holds neither the check nor its record) is
  not compared.

The message tells the author what to do: declare the context slot in
`metadata.cinatra.contextSlots` and remove the copied sub-flow; core's loader
adds the context step.

## Not read, and stated limits

- A pack pinned only by the dev lock or `cinatra.devExtensions` that is not
  checked out is not read and is named on the run; the number found may then be
  lower than the record, and the run passes. A pack pinned by the required lock
  that is not checked out is a scanner error.
- The check holds a number, not a list: while the record is above zero, a
  change that removes one copy and adds another in the same pin move keeps the
  number and passes. At zero, every copy fails.
- A copied sub-flow without a marker is not counted. When the flow declares
  that slot, the loader injects core's sub-flow, meets the same ids and fails
  the agent's mount (an id collision is a mount error). A copy that carries no
  marker and whose slot is not declared is not recognised by this stage.
- Files outside `cinatra/*.json` at the pack root, and a flow put together at
  run time, are not read.
