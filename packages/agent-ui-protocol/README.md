# @cinatra-ai/agent-ui-protocol

Wire-level event and message types for streaming agent runs to a UI. It defines the AG-UI event stream (run lifecycle, text deltas, tool calls, human-in-the-loop interrupts) and A2UI surface messages, plus Redis-backed adapters that publish and subscribe to those events per run.

The package's main entry points are a tier-neutral surface (`./src/index.ts`) that is safe to import on the client and exports only types and constants, a server-only surface (`./src/server.ts`) that carries the Redis publish/subscribe adapters and translators, and the pure choice gate translator (`./src/a2ui-choice-translator.ts`, `@cinatra-ai/agent-ui-protocol/choice-translator`). The narrower subpaths listed below (`/stream` and others) keep single contracts off these entries.

## The unified assistant-stream contract

[`CONTRACT.md`](./CONTRACT.md) is the single versioned spec for **the** one
AG-UI wire that carries every assistant conversation — first-party `/chat` and
every embedded assistant alike (durable + `Last-Event-ID`-resumable transport, a
capability handshake, and a renderable-view schema). It also names the
transport-vs-persistence boundary with the assistant runtime. Start there for
the wire semantics; the sections below list the exported surface.

## Public API

Tier-neutral (`@cinatra-ai/agent-ui-protocol`):

- `AgentUIAdapter` — adapter interface agents call during a run
- `AgUiEvent`, `AgUiEventType` — AG-UI event union and type tag
- `RunStartedEvent`, `RunFinishedEvent`, `RunErrorEvent` — run lifecycle events
- `TextMessageStartEvent`, `TextMessageContentEvent`, `TextMessageEndEvent` — streamed text
- `ToolCallStartEvent`, `ToolCallEndEvent` — tool invocation events
- `StateSnapshotEvent`, `InterruptEvent`, `ResumeEvent`, `DataPartEvent` — state, HITL, data parts
- `AG_UI_EVENT_TYPES` — frozen array of event type names
- `channelFor(runId)` — Redis channel name for a run

Unified assistant-stream contract (S1 — see `CONTRACT.md`), exported from the
dedicated `@cinatra-ai/agent-ui-protocol/stream` subpath (kept off the package
barrel so it does not inflate routes that import the package):

- `ASSISTANT_STREAM_CONTRACT_VERSION`, `ASSISTANT_STREAM_SURFACES`, `ASSISTANT_STREAM_TRANSPORT` — the versioned contract, its surfaces, and the durable/resumable transport descriptor
- `TERMINAL_EVENT_TYPES`, `RESUME_HEADER`, `REPLAY_FROM_START_CURSOR` — terminal frames + resume constants
- `isValidStreamCursor`, `normalizeResumeCursor`, `STREAM_CURSOR_PATTERN` — `Last-Event-ID` resume-cursor parsing
- `buildAssistantStreamCapabilities`, `negotiateContract`, `compareContractVersions`, `AssistantStreamCapabilities`, `AssistantStreamAuthMode` — the capability handshake (successor to the `/capabilities` v1/v2 negotiation)
- `RenderableViewRegistry`, `RenderableViewBase`, `isRenderableViewDataPart`, `isRenderableViewOfType`, `renderableViewType`, `renderableViewDataPart` — the typed `DATA_PART` renderable-view seam (S4 registers views here without forking the contract)
- `isAgUiEvent`, `analyzeEventLog`, `CONFORMANCE_CORPUS` — static conformance validation + the seed fixture corpus (S6 begins here)
- `A2UiMessage`, `A2UiMessageType`, `ComponentDefinition` — A2UI surface message types
- `CreateSurfaceMessage`, `UpdateComponentsMessage`, `UpdateDataModelMessage`, `DeleteSurfaceMessage` — A2UI message variants
- `A2UI_MESSAGE_TYPES` — frozen array of A2UI message type names

Server-only (`@cinatra-ai/agent-ui-protocol/server`):

- `AgUiAdapter`, `publishAgUiEvent` — publish AG-UI events over Redis
- `subscribeToAgUiEvents`, `subscribeToAgUiEventsWithId`, `readLatestAgUiInterrupt` — consume an event stream
- `A2UiAdapter`, `publishA2UiEvent` — publish A2UI surface messages
- `DualAdapterDispatch` — fan an `AgentUIAdapter` call out to AG-UI and A2UI
- `translateHintToA2UiMessages` and related translators — build A2UI messages from output hints

Choice gate translator, exported from the dedicated
`@cinatra-ai/agent-ui-protocol/choice-translator` subpath (kept off the server
entry so it does not grow the graph of routes that import that entry):

- `translateChoiceGateToA2Ui`, `CHOICE_SELECTED_PATH`, `CHOICE_ROWS_PATH`, `ChoiceGateInput`, `ChoiceRow`, `ChoiceAction` — build one A2UI `ChoicePicker` surface over a list of rows

Surface reader, exported from the dedicated `@cinatra-ai/agent-ui-protocol/surface-reader` subpath (imported only by the A2UI surface renderer, `@cinatra-ai/agents/a2ui-surface-renderer`):

- `readA2UiSurface`, `resolveA2UiAction`, `A2UI_SURFACE_BOUNDS` — check the unchecked frames of one surface into a model (or "cannot be shown" with a reason) and resolve a button's action against it. The reader takes parsed values: it bounds what it copies and keeps and how deep it recurses, and lists each object's own keys once. The size of a parsed value is bounded where the event is parsed, not here.
- `A2UI_SURFACE_CATALOGUE`, `A2UI_SURFACE_CATALOGUE_COMPONENTS`, `defaultComponentCheck` (types `A2UiCustomComponent`, `A2UiDefaultComponentName`, `A2UiCatalogueComponentName`) — the component catalogue, declared once and frozen: its id, its `default` part (each default component with its property check; the components the reader accepts and the renderer draws) and its `custom` part (empty; a name with a strict property schema, not read by the reader yet).

## The step screens of an agent

An agent declares what a step asks. Core draws the step. An agent ships no component and names no renderer for it.
A step that asks a person is an `InputMessageNode` of the root flow in `cinatra/oas.json`. It carries one of these three
declarations under `metadata.cinatra`:

| The step asks for | Declaration | What core draws |
|---|---|---|
| a review of artifacts | `artifactReview.targetsInput` | core's review card; the step publishes no surface |
| a choice from a list | `choice`, with `surfaceGateInputs: true` | an A2UI surface: the question and a `ChoicePicker` over the rows |
| a form | `inputMessageSchema` | an A2UI surface when the form asks a decision, otherwise the generic schema form |

**Review.** `targetsInput` names the run input that holds the artifacts to review: a list of
`{ "artifactId", "representationRevisionId" }`.

```json
{ "requiresApproval": true, "artifactReview": { "targetsInput": "review_targets" } }
```

**Choice.** `rowsFrom` names an input of the step. Its value is a list of `{ "id", "title", "detail" }`; `detail` is
optional and each `id` occurs once. `selection` is `one` or `several`. An empty list draws `emptyText`. A value that is no
such list, or a list with fewer rows than `minSelected`, is a failed read: the host draws its own message, `This list
could not be read.`, never a text of the agent. The key `errorText` is still accepted and is not read. Next stage:
remove the key once the agents that declare it no longer do. The run's step card draws its own Continue in
place of the surface's submit button, so `submitLabel` is not seen there. The compiler refuses a choice on a step of a
subflow and on a step that also declares a review.

```json
{
  "requiresApproval": true,
  "surfaceGateInputs": true,
  "choice": {
    "rowsFrom": "candidates",
    "selection": "one",
    "minSelected": 1,
    "question": "Which one?",
    "submitLabel": "Use it",
    "emptyText": "There is nothing to choose from."
  }
}
```

**Form.** `inputMessageSchema` is a JSON Schema object with one property per field. A decision is a required string
property with `x-required: true` and its answers as `oneOf`, each exactly `{ "const", "title" }`.

```json
{
  "requiresApproval": true,
  "inputMessageSchema": {
    "type": "object",
    "title": "Publish",
    "properties": {
      "when": {
        "type": "string",
        "title": "When?",
        "x-required": true,
        "oneOf": [{ "const": "now", "title": "Now" }, { "const": "later", "title": "Later" }]
      },
      "note": { "type": "string", "title": "Note", "format": "multiline" }
    },
    "required": ["when"]
  }
}
```

Two limits apply to a form:

- A yes/no field (`"type": "boolean"`) is part of a form surface only when the step gives it a value, `true` or `false`.
  Without a value the step publishes no form surface, and the generic schema form draws the whole step.
- A form that asks no decision is drawn by the generic schema form, also when its form surface was published. The surface
  takes over only for a form with one decision.

The components a surface can use are the `default` part of `A2UI_SURFACE_CATALOGUE`: `Column`, `Text`, `ChoicePicker`,
`Button`, `CheckBox`, `TextField` and `DateTimeInput`. A step does not name them: core builds the surface from the
declaration.

## Usage

```ts
import { channelFor, type AgUiEvent } from "@cinatra-ai/agent-ui-protocol";
import { publishAgUiEvent } from "@cinatra-ai/agent-ui-protocol/server";

const event: AgUiEvent = { type: "RUN_STARTED", threadId, runId };
await publishAgUiEvent(channelFor(runId), event);
```

## Docs

See https://docs.cinatra.ai for the full platform documentation.
