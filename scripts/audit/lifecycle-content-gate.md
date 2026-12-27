# The lifecycle never draws or cuts the content of an item

Check: `scripts/audit/lifecycle-content-gate.mjs` (cinatra#7909, first stage).

An item handles its content. Its own view draws it, in pages when it is long,
and that view is the same in the review, on the publish card and on the item's
page. The lifecycle carries the item and its revision and asks the view to draw
it. An agent files an item and passes that item on.

## What it reads

Lifecycle code, by repo-relative path, tests (`__tests__/`, `*.test.ts(x)`)
excluded:

- `packages/agents/src/` : files directly in it whose name starts with
  `publish-decision`, `review`, `agent-hitl`, `agentic-run`, `hitl`, `run`,
  `verification`, `lifecycle`, `a2ui` or `schema-field`
- `packages/agents/src/result-renderers/`
- `packages/chat/src/` (every file)
- `src/app/agents/**/review/`
- `src/app/lifecycle/`
- `src/lib/lifecycle/`

Flow files: `cinatra/*.json` (root a Flow) of every pinned pack, read at the
pinned commit by the reader the other checks over pinned packs use.

| What is refused, unless recorded | Where |
| --- | --- |
| a `<Table>` element | lifecycle code |
| a `<PaginatedTable>` element | lifecycle code |
| a `<table>` element | lifecycle code |
| a `<pre>` element | lifecycle code |
| an import of `artifact-representation-text`, `artifact-pinned-text`, `artifact-content-channel` or `artifact-content-substance-reader` (static, dynamic or re-export; a type-only import is not one) | lifecycle code |
| an import from `result-renderers` (same forms) | lifecycle code |
| a `metadata.cinatra.publishRows` row of kind `list` | flow files |

## The recorded list

`scripts/audit/lifecycle-content-gate.recorded.json` holds today's places, each
with a count. It only shrinks: a new place or a higher count fails, a place that
is gone fails until its entry is lowered or removed, and against the base branch
(`LIFECYCLE_CONTENT_BASE`, else the pull request's base) growth fails.
`--census` prints what the check finds.

## Limits of this stage

Not read, and so not caught:

- the length of a `text` row of the publish card;
- rows passed to a form on a screen;
- rows or content drawn without one of the elements above (a self-made list of
  blocks, a table inside an HTML string);
- content read through another module than the four named, or through a
  re-export elsewhere;
- a new list row in an agent's repository until core pins that commit;
- a flow that reviews or publishes one item in several parts (second stage).

The views of an item (the artifact renderers and their fallback) are outside the
rule: drawing content is their task.
