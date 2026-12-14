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
- `EMAIL_SENDER_FIELD_WHITELIST`, `normalizeEmailSenderFieldName` — allowed email sender fields

Server-only (`@cinatra-ai/agent-ui-protocol/server`):

- `AgUiAdapter`, `publishAgUiEvent` — publish AG-UI events over Redis
- `subscribeToAgUiEvents`, `subscribeToAgUiEventsWithId`, `readLatestAgUiInterrupt` — consume an event stream
- `A2UiAdapter`, `publishA2UiEvent` — publish A2UI surface messages
- `DualAdapterDispatch` — fan an `AgentUIAdapter` call out to AG-UI and A2UI
- `translateHintToA2UiMessages` and related translators — build A2UI messages from output hints
- `enrichSchemaWithResolvedData` — resolve dynamic data sources into an interrupt schema

Choice gate translator, exported from the dedicated
`@cinatra-ai/agent-ui-protocol/choice-translator` subpath (kept off the server
entry so it does not grow the graph of routes that import that entry):

- `translateChoiceGateToA2Ui`, `CHOICE_SELECTED_PATH`, `CHOICE_ROWS_PATH`, `ChoiceGateInput`, `ChoiceRow`, `ChoiceAction` — build one A2UI `ChoicePicker` surface over a list of rows

Surface reader, exported from the dedicated `@cinatra-ai/agent-ui-protocol/surface-reader` subpath (imported only by the A2UI surface renderer, `@cinatra-ai/agents/a2ui-surface-renderer`):

- `readA2UiSurface`, `resolveA2UiAction`, `A2UI_SURFACE_BOUNDS` — check the unchecked frames of one surface into a model (or "cannot be shown" with a reason) and resolve a button's action against it. The reader takes parsed values: it bounds what it copies and keeps and how deep it recurses, and lists each object's own keys once. The size of a parsed value is bounded where the event is parsed, not here.
- `A2UI_SURFACE_CATALOGUE`, `A2UI_SURFACE_CATALOGUE_COMPONENTS`, `defaultComponentCheck` (types `A2UiCustomComponent`, `A2UiDefaultComponentName`, `A2UiCatalogueComponentName`) — the component catalogue, declared once and frozen: its id, its `default` part (each default component with its property check; the components the reader accepts and the renderer draws) and its `custom` part (each a name with a strict property schema, a value schema and the kind of its value: `text`, `yesNo` or `json`; the product declares `LinkSuggestionText`, a text with links to pick from, whose links take only http(s) addresses).
- `customComponentOf`, `a2uiCustomValueProblem`, `translateComponentStepToA2Ui`, `readComponentStepAnswer` (types `A2UiSurfaceCatalogue`, `A2UiCustomNode`) — the road of a custom component: the reader accepts a declared one whose properties its schema accepts and whose value is of its kind, within the reader's bounds and accepted by its value schema; `a2uiCustomValueProblem` is that one judgement, which holds a drawn submit exactly when the action resolver and the answer reader refuse the value. A step that asks for one is described by the host (`ComponentStep` of the choice translator, read by the agents package's `readSchemaFieldGateComponentStep`: the component's name and properties, and the one text field that is not required or yes/no field it answers, with a component of the field's kind); `translateComponentStepToA2Ui` builds from that description a surface of the component and the form step's submit, or none where the reader would not read it. `readComponentStepAnswer` reads the submit's action from the same description, in the shape and with the refusals of the form step's `readFormStepAnswer`, and refuses a value the component's value schema refuses. Each function reads the product's catalogue unless a test hands it another one as a parameter; nothing registers a component at run time.

## Usage

```ts
import { channelFor, type AgUiEvent } from "@cinatra-ai/agent-ui-protocol";
import { publishAgUiEvent } from "@cinatra-ai/agent-ui-protocol/server";

const event: AgUiEvent = { type: "RUN_STARTED", threadId, runId };
await publishAgUiEvent(channelFor(runId), event);
```

## Docs

See https://docs.cinatra.ai for the full platform documentation.
