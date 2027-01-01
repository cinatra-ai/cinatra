# The lifecycle never draws or cuts the content of an item

Check: `scripts/audit/lifecycle-content-gate.mjs` (cinatra#7909).
It reads the steps of a flow with `packages/extensions/check/src/agent-flow-steps.mjs`.
The shared check in an agent's own repository reads them with the same functions, see
"In an agent's own repository".

An item handles its content. Its own view draws it, in pages when it is long,
and that view is the same in the review, on the publish card and on the item's
page. The lifecycle carries the item and its revision and asks the view to draw
it. An agent files an item and passes that item on. One item gets one review and
one publish card, in one whole revision; a flow does not come back to such a
step with the next part of it, and does not hand the parts to two such steps.

## What it reads

Lifecycle code, by repo-relative path: the `.ts`, `.tsx`, `.js` and `.jsx` files
of the places below, tests (`__tests__/`, `*.test.` with one of those endings)
excluded. Folders named `node_modules` are not read.

- `packages/agents/src/` : files directly in it whose name starts with
  `publish-decision`, `review`, `agent-hitl`, `agentic-run`, `hitl`, `run`,
  `verification`, `lifecycle`, `a2ui`, `schema-field` or `orchestrator` (the stepper and
  the panels of the run page)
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
| one of these four made by a call: `createElement(Table, …)`, `createElement("table")`, `React.createElement(Ui.Table)`, with `createElement` or React imported from `react` under any name | lifecycle code |
| an import of `artifact-representation-text`, `artifact-pinned-text`, `artifact-content-channel` or `artifact-content-substance-reader`, by the last part of the path, except a module of `packages/sdk-extensions` (static, with or without a file ending, dynamic `import()`, `require()`, `import x = require()` or re-export; an import written as type-only is not one, see below) | lifecycle code |
| an import of a module whose path goes through `result-renderers`, by a file outside `packages/agents/src/result-renderers/` (same forms) | lifecycle code |
| a `metadata.cinatra.publishRows` row of kind `list` | flow files |
| a review or publish step that one run can reach more than once | flow files |
| two review steps, or two publish steps, that one run can pass both | flow files |
| a publish step with no `publishRows` row of kind `artifacts` | flow files, the root flow's own `$referenced_components` |
| a `publishRows` row of kind `artifacts` that the flow does not fill; it cannot be recorded | flow files, the same steps |
| a `publishRows` row of kind `artifacts` whose item the call of the step does not hand on | flow files, the same steps of the kind `ApiNode` |
| a used name with two different definitions; it cannot be recorded | flow files |

A review step is a node with a text in
`metadata.cinatra.artifactReview.targetsInput`; a publish step is a node with
`metadata.cinatra.publishes: true`. The nodes are the entries of a flow's `nodes`,
in the root flow and in every flow that a node, its agent or a context provider holds (see
"Forms of a flow"), at any depth. Such a step can be reached more than once when:

- it stands on a loop of the flow's `control_flow_connections`, or
- a node whose flow holds it stands on such a loop, or
- a node that can run its flow more than once holds it: a `MapNode`, `ParallelMapNode`,
  `ExtendedMapNode`, `ExtendedParallelMapNode` or `PluginRetryNode`, or
- an agent holds the flow, because an agent calls its flows as often as it wants, or
- a context provider holds the flow, because the runtime runs it again each time a step of
  the flow, or a message of the agent, reads its value. How many read it, or whether any does,
  is not read: one step in such a flow is refused.

A loop that does not pass through the step, two ways that meet at it, and a loop
through an input step that reviews no item are fine.

One run can pass both of two steps when:

- the second can be reached from the first over the `control_flow_connections`; a
  step in a held flow stands where the node that holds the flow stands, or
- one node holds both: in two of its flows, or one as the node itself and one in
  its flow, or
- one is in the flow of a context provider and the other in the flow or the agent that has
  this provider. Which step reads the value is not read.

Two places that hold the same flow count as two. One review step followed by one
publish step is fine, and so are two steps on ways of which a run takes only one.
A flow file does not say whether two steps carry the same item. So each such pair
is recorded with a reason that says what the two steps carry, and a person reads
it in the review. Two parts of one item are not a reason: make it one step.

A publish step shows the item it releases. A row of kind `artifacts` is the one row
whose value is an item with its revision; a `text` or a `list` row shows a value.
Only the root flow's own components are read, because core's compile accepts
`publishes: true` on a node of the root flow only. A step that releases no item, such
as one that deletes a page, is recorded with that reason.

### The item on the card is the item that is sent

Each row of kind `artifacts` of a publish step names an input of the step. Two things are read of it.

**The flow fills the row.** The stop in front of a publish step takes the values of the card from
the data edges into the step, and a value that no edge brings is not on the card. So one entry of the root flow's
`data_flow_connections` has to name the step in `destination_node` and the input in
`destination_input`. The row draws a list of items, so an input with a declared `type` has to be
an `array`. A row that breaks this shows nothing, so it cannot be recorded.

**The call of the step hands the item on.** The card and the call then have one value, because
both take it from that input. Read is what the host takes from the `data` of the step:

| Call | Read |
| --- | --- |
| the passthrough, `{{CINATRA_BASE_URL}}/api/agents/passthrough` | `data.input`, when it is an object, at any depth |
| any other, which core's compile allows for the model only | `data.system`, `data.user` and `data.attachments`, at any depth |
| a `data` that is one text | the whole text |

What stands beside these fields is dropped by the host and does not count. In them, the name of
the input has to stand in a placeholder `{{ }}` or a statement `{% %}`, such as
`{{ posts | tojson }}` or `{% for p in posts %}`. These do not count, because they send nothing:

| Form | Example |
| --- | --- |
| a comment, the form that only declares the input to the runtime | `{# {{ posts }} #}` |
| a condition | `{% if posts %}`, `{% elif posts %}` |
| the number of the items | `{{ posts \| length }}`, `{{ posts \| count }}` |
| the name in the plain text of a prompt, in a quoted text or in a raw block | `posts: the approved posts` |
| a field of another value with that name | `{{ page.posts }}` |

A call that names the item in another way, such as a publication of a draft that is on the site
already, is recorded with that reason. So is a step that sends the text of the item from an input of its own:
the flow file does not say that this text is the one of the item.

### Forms of a flow

Read are these places: the entries of the list `nodes`; the flow that a node holds, when it
is of the type `Flow` or `ExtendedFlow`; the entries of the list `control_flow_connections`,
and both ends of each. Of each kind of node, only the one key is read that the runtime runs:

| Node | Key | Can run it more than once |
|---|---|---|
| `FlowNode` | `subflow` | no |
| `MapNode`, `ParallelMapNode` | `subflow` | yes |
| `ParallelFlowNode` | the list `subflows` | no |
| `ExtendedMapNode`, `ExtendedParallelMapNode` | `flow` | yes |
| `ExtendedParallelFlowNode` | the list `flows` | no |
| `PluginCatchExceptionNode` | `flow` | no |
| `PluginRetryNode` | `flow` | yes, unless its `max_num_trials` is 1 or less |

The table comes from the component definitions of the runtime at the pinned version
(`docker/wayflow/Dockerfile`): the fields of type `Flow`. The loader refuses the other
components that could bring a flow into a node: `CatchExceptionNode`, and as its agent a
`SpecializedAgent`, a `PluginSwarm` or a `PluginManagerWorkers`.

Read too are the flows of an agent that a node runs: the entries of the list `flows` of an
`ExtendedAgent`. That agent stands as the `agent` of an `AgentNode` or `ExtendedAgentNode`,
in the list `agents` of another `ExtendedAgent`, as the `group_manager` or one of the
`workers` of a `ManagerWorkers`, or as the `first_agent` or in the `relationships` of a
`Swarm`, at any depth. An agent that a node holds in several of these places is read at
the first one.

Read too is the flow of a context provider: the `flow` of a `PluginFlowContextProvider` in
the list `context_providers` of an `ExtendedFlow` or of an `ExtendedAgent` that is read. The
runtime takes that list from these two only, and the other two kinds of provider hold no
flow: `PluginConstantContextProvider` has a value and `PluginToolContextProvider` a tool. The
runtime refuses a provider's flow that waits for a person, as a review does; a step marked as
a review is read there all the same.

Core's own rules on review and publish steps do not enter a flow in place in the `flows` of a
node or of an agent, or in a context provider: core neither refuses a marked step there nor
makes it a review or a publish card. A publish step of such a flow that stands in the root flow's
`$referenced_components` is refused by core's compile.

Each place is read in every form in which the runtime loads it (tried with core's loader
and `pyagentspec` 26.1.2). Every pinned flow uses the first one:

- a reference, `{ "$component_ref": "<id>" }`. Its component stands under that name in a
  `$referenced_components`;
- a reference with something beside it. Only the reference counts, and the names beside it;
- a component in place of its reference;
- a name for another reference, through any number of names.

A name is looked up in one list for the file, as in the runtime: the `$referenced_components`
of every component that is used (a node and an edge can bring one, also an empty one). Used is
the root flow, and each component that a used one leads to, in place or by a reference, under
any key. The names that an unused component brings do not count: a name that only such a
component brings is one that stands nowhere in the file. The names beside a reference count
too; the runtime reads them only when the reference itself stands under a name.

A used name with two different definitions is refused: "is defined twice; give each its own
name". The component behind it is not read. The runtime refuses a name that it loads twice,
also a name in a flow and in the flow around it. It loads the file when one of the two stands
under a key that it drops; the check refuses that file too. Two definitions with equal content
are one for the check; the runtime refuses them as well.

In one flow, two places are one step when their components have the same `id`: so an end
of an edge in place leads to the node with its `id`.

The recorded list matches on the step as it is printed, so no two steps of a file print
alike. A step is printed as the nodes that lead to it, joined with `/`:

- a node by the name under which `nodes` refers to it. When its `id` is another one, the
  `id` follows in brackets, `<name>(<id>)`; the brackets are empty when it has none;
- a node in place by its `id`, or as `[<position in nodes>]` when it has none;
- after a node with a list of flows, `[<position>]` for the flow;
- for a flow of an agent, after the node, each place that leads to it in brackets:
  `[agent][flows][0]`, `[agent][agents][1][flows][0]`, `[agent][workers][0][flows][0]`. A
  position in `relationships` counts the agents of all its pairs in a row;
- for a context provider, `[context_providers][0][flow]`: after the agent that has it, or as
  a part of its own in the flow that has it, `<node>/[context_providers][0][flow]/<step>`;
- a name or an `id` with one of the characters `/ [ ] ( ) , "` in it stands in quotes.

Core's compile takes all of these forms in a flow that a node holds. In the root flow it
takes only references in `nodes` and at the ends of an edge, and only an edge with its own
kind, name and ends. The check reads the root flow in the same way as the others.

Not read, because the runtime refuses the file:

- a bare id;
- a name that no used component brings. An edge still leads on through it;
- names that lead to each other in a circle;
- a flow that holds itself;
- a list where one value is expected, and one value where a list is expected;
- a node in place without an `id`, at an end of an edge;
- a step that no `nodes` list names, at an end of an edge or as the start of a flow. When
  another component with its `id` is in `nodes`, the file loads and that one runs; the
  check reads that one;
- a flow in place of a tool, or as the `agent` of a node.

Not read, because the runtime drops it and no run reaches it: a flow under any other key of
a node than the one in the table, and one under a key that its holder does not have, such as
the `flow` or `subflow` of a tool, the `flows` of a plain `Agent` and the `context_providers`
of a plain `Flow` or `Agent`.
No tool of the runtime holds a flow.

A component that nothing uses is not judged.

Which module an import means is found first: a relative path from the file that
imports, `@/` as `src/`, the SDK's package name as `packages/sdk-extensions/src`,
each without its file ending. So every spelling of one module is judged alike.

Type-only means written so: `import type`, `export type`, or `type` before every
name in the braces (with no default name). The check reads the line of the import,
not the module it names, so a plain import of a name that is only a type is
counted too; write it as `import type`.

The check reads which module is imported and which element is written, not which
name is taken or what the element shows.

## In an agent's own repository

The shared conformance check (`scripts/extensions/conformance-gate.mjs`, called by the
workflow of the agent's repository) finds the same seven things in a flow file, with
`flowStepFindings` of `packages/extensions/check/src/conformance-rules.mjs`:

| Rule | Finds |
| --- | --- |
| `flow.publish-list-row` | more rows of kind `list` than recorded |
| `flow.step-reached-again` | a review or publish step that one run can reach more than once |
| `flow.two-steps-of-one-kind` | two review steps, or two publish steps, that one run can pass both |
| `flow.publish-step-without-item` | a publish step with no row of kind `artifacts` |
| `flow.publish-item-not-filled` | a row of kind `artifacts` that the flow does not fill |
| `flow.publish-item-not-sent` | a row of kind `artifacts` whose item the call of the step does not hand on |
| `flow.name-defined-twice` | a used name with two different definitions |

It reads every `cinatra/*.json` whose root is a Flow, in a package of any kind. Where the
recorded list below stands beside the check, a finding is refused, less what is recorded for
the package. Where the list is missing, the same findings are warnings, which say that core
refuses them at the pin; only a name with two definitions and a row that nothing fills are refused there too. Both checks read the list with one function, `readRecorded` of
`packages/extensions/check/src/agent-flow-recorded.mjs`, so a list that is there and is not
well formed is an error of both. The workflow of an agent's repository takes the list along
(`.github/workflows/extension-conformance-gate-reusable.yml`), so a new step of these kinds is
refused there too. A new exception is recorded in core first, with
`"ahead": true` (see "The recorded list").

A recorded entry whose step is gone is no finding there, so an agent can be cured before
core pins the cure. A flow file that is no JSON, or is a link, gives nothing there, while core's
check fails on it. The import of a package in the product does not run these seven rules.

## The recorded list

`scripts/audit/lifecycle-content-gate.recorded.json` holds today's places. Those
under `code` and `flows` have a count, and they only shrink: a new place or a higher count fails, a place that
is gone fails until its entry is lowered or removed, and against the base branch
(`LIFECYCLE_CONTENT_BASE`, else the merge group's base commit or the pull
request's base) growth fails. A run with
no base, such as a run on `main`, does not compare with one.
The change that introduces the check is not compared, because its base holds
neither the check nor the list. A listed file that is renamed counts as a new place.
`--census` prints what the check finds.
The one road up is a record for a count under `flows`: see "A higher count of list
rows" below.

Under `returns` stands a step that a flow really has to come back to, for example
because a refused item is made again as a new revision. An entry names the `pack`,
the `file`, the `step` as the check prints it (the names of the nodes that lead to it), an
`issue` and a `reason`; without a reason the check fails. A new entry may be added
in a pull request, where the reviewer sees the reason, so this part is not compared
with the base branch. An entry whose step no longer comes back fails until it is
removed. The part is empty today.

Under `pairs` stand two review steps, or two publish steps, that one run passes and
that are not two parts of one item. An entry names the `pack`, the `file`, the
`first` and the `second` step as the check prints them, an `issue` and a `reason`.
The same rules hold as for `returns`. There are four today.

Under `withoutItem` stand the publish steps that show no item. An entry names the
`pack`, the `file`, the `step` by its name in `$referenced_components`, an `issue` and
a `reason`. The same rules hold as for `returns`. The part is empty today.

Under `notSent` stand the item rows whose item the call of the step does not hand on. An entry names
the `pack`, the `file`, the `step`, the `input` of the row, an `issue` and a `reason`. The same
rules hold as for `returns`. There are two today.

An entry of these four parts may have `"ahead": true`: core records the step before the pin
that brings it. The order is:

1. a pull request in core adds the entry with its reason and the mark;
2. the pull request in the agent's repository brings the step, which the entry covers there;
3. the pull request in core that moves the pin to that commit removes the mark. The entry stays.

While the step is not at the pin, the check passes and names the entry in its output. When the
step is there and the entry still has the mark, the check fails. The only value is `true`; an
entry under `code` or `flows` cannot have the mark. The check does not limit how long an entry
waits, and it does not compare its pack with the pins: an entry with a wrong name stays in
the output as one that waits.

### A higher count of list rows

A count under `flows` has one road up: its record in
`scripts/audit/lifecycle-content-gate.permits.json`, in the same change. It is the
record road of `scripts/audit/lib/floor-base-guard.mjs`.

A record is right when the list row feeds a call that takes its values from a list
row: the tool of the step declares that the host fills an argument from a column of
a list row, so without that row the call is refused. The email connector's send
takes the address and the subject this way. A row that only shows values is no
reason; show the item. The check does not read whether a row feeds such a call: a
person reads the reason in the review.

```json
{
  "list": "flows",
  "row": { "pack": "@cinatra-ai/email-outreach-agent", "file": "cinatra/oas.json", "from": 1, "to": 2, "issue": "cinatra#7909" },
  "reason": "...",
  "pr": 1234
}
```

- The record allows exactly that growth: that pack, that file, from the count on
  the base to the new count. The check prints one line for it.
- `from` is 0 for a pack or file that the base does not list, so a first row takes
  the same road.
- `issue` names the issue as `cinatra#<n>`, as the list does.
- `reason` is a sentence of at least six words of three letters or more, at least
  four of them different. `pr` is the number of the pull request that carries the
  growth.
- It fails when its growth is not there: when the change does not raise the count,
  and after the count is lowered again. While the count stands at `to`, the record
  stays unchanged; when the count changes, it goes or is rewritten for the new
  growth.
- A count under `code` has no such road.
- The check in an agent's own repository counts against the list of the core
  commit that its workflow names. It refuses the new row until that commit holds
  the higher count, and core can record the count only in the pull request that
  moves the pin: a count cannot be `ahead`.

## Limits

Not read, and so not caught:

- the length of a `text` row of the publish card;
- rows passed to a form on a screen;
- rows or content drawn without one of the elements above (a self-made list of
  blocks, a table inside an HTML string);
- an element under another name (an alias);
- an element made by a call in another form: `createElement` taken out of React by the file
  (`const { createElement } = React`), handed on by another module, or with an element that a
  condition or a variable chooses; and `document.createElement`, which makes no React element;
- an import whose path is not written as one plain string (a joined or built
  path, or a string in parentheses);
- content read through another module than the four named, or through a
  re-export elsewhere, and a run result drawing handed on by another module;
- which part of an item a flow hands to a step: every way back to a review or
  publish step is refused, also one with a new revision, until it is recorded;
- whether a recorded reason is true: a person reads it in the review;
- the conditions of a branch: two steps count as passed in one run when the edges
  lead from one to the other, also when no run meets both conditions;
- a pair on two ways of a branch whose flow runs again: the two steps are refused as
  coming back, and the pair is not named beside them;
- one step that is handed several items or several parts at once, one item that an
  agent files as several, and the steps of a second agent that a tool starts;
- two different components of a file with one `id`, in two flows or agents: each is read as it
  stands in the file, but the runtime can run the first one in both places;
- lifecycle code in other files (next stage): `packages/agents/src/instance-screens.tsx`,
  which mounts the run page and also holds the page of permissions, where a table can be
  fine; and the files of `packages/agents/src/` whose name starts with `artifact-review`, of
  which `artifact-review-gate-seam.ts` loads a content reader;
- a value drawn as plain text without one of the elements above, as
  `orchestrator-stepper-panel.tsx` does with a stored answer that is no text (next stage);
- what a publish step of the kind `FlowNode`, `ParallelFlowNode` or `AgentNode` hands on: its calls
  stand in a flow or an agent of its own. That its item row is filled is read. No pinned agent
  publishes with such a step;
- what a call sends beside the item, such as a text from another input, and what a host tool or
  a model does with the item it is given;
- whether the value on the edge into the row is a list of items with their revisions, and
  whether it can be empty: the card says that the items could not be shown, and nobody can allow the step;
- an input that a template takes in and does not write out: a condition inside a placeholder
  (`{{ "yes" if posts else "no" }}`), a loop without content, a `{% set %}` that nothing uses, and
  a count behind another filter (`{{ posts | default([]) | length }}`);
- a text or list row that no edge fills, which the card leaves out, and what such rows show beside
  the item.

The views of an item (the artifact renderers and their fallback) are outside the
rule: drawing content is their task.
