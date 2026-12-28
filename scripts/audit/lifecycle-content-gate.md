# The lifecycle never draws or cuts the content of an item

Check: `scripts/audit/lifecycle-content-gate.mjs` (cinatra#7909, first stage).

An item handles its content. Its own view draws it, in pages when it is long,
and that view is the same in the review, on the publish card and on the item's
page. The lifecycle carries the item and its revision and asks the view to draw
it. An agent files an item and passes that item on.

## What it reads

Lifecycle code, by repo-relative path: the `.ts`, `.tsx`, `.js` and `.jsx` files
of the places below, tests (`__tests__/`, `*.test.` with one of those endings)
excluded. Folders named `node_modules` are not read.

- `packages/agents/src/` : files directly in it whose name starts with
  `publish-decision`, `review`, `agent-hitl`, `agentic-run`, `hitl`, `run`,
  `verification`, `lifecycle`, `a2ui` or `schema-field`
- `packages/agents/src/result-renderers/` (at any depth)
- `packages/chat/src/` (at any depth)
- `src/app/agents/**/review/` (at any depth)
- `src/app/lifecycle/` (at any depth)
- `src/lib/lifecycle/` (at any depth)

Flow files: `cinatra/*.json` (root a Flow) of every pinned pack, read at the
pinned commit by the reader the other checks over pinned packs use. In a tree
that holds only the required extensions, the flow files of the other packs are
not read. The check's
output names those packs; in the root suite that output is shown only when the
test fails. Anywhere else a pinned pack
that is not checked out fails the check.

| What is refused, unless recorded | Where |
| --- | --- |
| a `<Table>` element (each element also as a member, `<Ui.Table>`) | lifecycle code |
| a `<PaginatedTable>` element | lifecycle code |
| a `<table>` element | lifecycle code |
| a `<pre>` element | lifecycle code |
| an import of `artifact-representation-text`, `artifact-pinned-text`, `artifact-content-channel` or `artifact-content-substance-reader`, by the last part of the path, except a module of `packages/sdk-extensions` (static, with or without a file ending, dynamic `import()`, `require()`, `import x = require()` or re-export; an import written as type-only is not one, see below) | lifecycle code |
| an import of a module whose path goes through `result-renderers`, by a file outside `packages/agents/src/result-renderers/` (same forms) | lifecycle code |
| a `metadata.cinatra.publishRows` row of kind `list` | flow files |

Which module an import means is found first: a relative path from the file that
imports, `@/` as `src/`, the SDK's package name as `packages/sdk-extensions/src`,
each without its file ending. So every spelling of one module is judged alike.

Type-only means written so: `import type`, `export type`, or `type` before every
name in the braces (with no default name). The check reads the line of the import,
not the module it names, so a plain import of a name that is only a type is
counted too; write it as `import type`.

The check reads which module is imported and which element is written, not which
name is taken or what the element shows.

## The recorded list

`scripts/audit/lifecycle-content-gate.recorded.json` holds today's places, each
with a count. It only shrinks: a new place or a higher count fails, a place that
is gone fails until its entry is lowered or removed, and against the base branch
(`LIFECYCLE_CONTENT_BASE`, else the merge group's base commit or the pull
request's base) growth fails. A run with
no base, such as a run on `main`, does not compare with one.
The change that introduces the check is not compared, because its base holds
neither the check nor the list. A listed file that is renamed counts as a new place.
`--census` prints what the check finds.

## Limits of this stage

Not read, and so not caught:

- the length of a `text` row of the publish card;
- rows passed to a form on a screen;
- rows or content drawn without one of the elements above (a self-made list of
  blocks, a table inside an HTML string);
- an element under another name (an alias), or made by a `createElement` call
  (next stage);
- an import whose path is not written as one plain string (a joined or built
  path, or a string in parentheses);
- content read through another module than the four named, or through a
  re-export elsewhere, and a run result drawing handed on by another module;
- a new list row in an agent's repository until core pins that commit;
- a flow that reviews or publishes one item in several parts (second stage).

The views of an item (the artifact renderers and their fallback) are outside the
rule: drawing content is their task.
