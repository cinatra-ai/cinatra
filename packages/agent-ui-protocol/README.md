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
- `A2UI_SURFACE_CUSTOM_COMPONENTS`, `A2UI_SURFACE_CUSTOM_CATALOGUE`, `customComponentOf`, `readA2UiComponentStepDeclaration`, `translateComponentStepToA2Ui` (types `A2UiCustomComponent`, `A2UiCustomCatalogue`, `A2UiComponentStepDeclaration`) — the surface catalogue's custom part, declared here only (each a name with a strict property schema, a value schema, an empty value and an optional answer check), and the compiler of a step that names one (`metadata.cinatra.component: { name, props }`) into a surface of that component and the form step's submit, or into none. The compiler keeps to the surface reader's rules in its own code, so the server compiles a step without loading the reader. The A2UI adapter publishes what it returns at a pause of such a step, else the step's form. `a2uiComponentStepDeclarationProblem` gives the reason a declaration gives no surface (its form, an undeclared name, properties the component's schema refuses), also for properties a step takes from its inputs.
- `readA2UiComponentStepSurface`, `isA2UiComponentStepSurface`, `a2uiComponentStepAnswerProblem`, `a2uiCustomComponentValueProblem` — the recogniser of that compiler's surface (next to `isA2UiFormSurface`), and the checks of a value given to a custom component (its value schema and its declaration's answer check), which the screen holds its submit on and the server judges the answer with.

Surface reader, exported from the dedicated `@cinatra-ai/agent-ui-protocol/surface-reader` subpath (imported only by the A2UI surface renderer, `@cinatra-ai/agents/a2ui-surface-renderer`):

- `readA2UiSurface`, `resolveA2UiAction`, `A2UI_SURFACE_BOUNDS` — check the unchecked frames of one surface into a model (or "cannot be shown" with a reason) and resolve a button's action against it. The reader takes parsed values: it bounds what it copies and keeps and how deep it recurses, and lists each object's own keys once. The size of a parsed value is bounded where the event is parsed, not here.
- `A2UI_SURFACE_CATALOGUE`, `A2UI_SURFACE_CATALOGUE_COMPONENTS`, `defaultComponentCheck` (types `A2UiCustomComponent`, `A2UiDefaultComponentName`, `A2UiCatalogueComponentName`) — the component catalogue, declared once and frozen: its id, its `default` part (each default component with its property check; the components the reader accepts and the renderer draws) and its `custom` part (the choice translator's `A2UI_SURFACE_CUSTOM_COMPONENTS`).
- `customComponentOf`, `a2uiCustomValueProblem`, `readA2UiComponentStepDeclaration`, `translateComponentStepToA2Ui` (types `A2UiSurfaceCatalogue`, `A2UiCustomNode`, `A2UiComponentStepDeclaration`) — the road of a custom component: the reader accepts a declared one whose properties and value its schemas accept, and a step that names one (`metadata.cinatra.component: { name, props }`) compiles to a surface of that component and the form step's submit, or to none (the compiler is the choice translator's, served here as before). Each function reads the product's catalogue unless a test hands it another one as a parameter; nothing registers a component at run time. The submit's action is read by the form step's `readFormStepAnswer` of the choice translator's subpath.

## Usage

```ts
import { channelFor, type AgUiEvent } from "@cinatra-ai/agent-ui-protocol";
import { publishAgUiEvent } from "@cinatra-ai/agent-ui-protocol/server";

const event: AgUiEvent = { type: "RUN_STARTED", threadId, runId };
await publishAgUiEvent(channelFor(runId), event);
```

## Docs

See https://docs.cinatra.ai for the full platform documentation.
