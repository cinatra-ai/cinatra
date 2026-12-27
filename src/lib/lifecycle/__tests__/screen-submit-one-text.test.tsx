// @vitest-environment jsdom
import { createElement as h } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { SCHEMA_FIELD_FALLBACK_RENDERER_ID } from "@cinatra-ai/agents/agent-builder-ids";
import { a2uiGateSurfaceId, readA2UiFrame } from "@cinatra-ai/agent-ui-protocol";
import { translateFormStepToA2Ui } from "@cinatra-ai/agent-ui-protocol/choice-translator";
import { readSchemaFieldGateForm, readWayflowSubmittedValues } from "@cinatra-ai/agents/hitl-gate-submit";

process.env.BETTER_AUTH_SECRET ??= "test-secret-for-screen-submit-parity";

const world = vi.hoisted(() => ({
  RUN: "run-1",
  STEP: "wayflow-step-1",
  surfaces: {} as Record<string, unknown>,
  schema: {} as Record<string, unknown>,
  values: {} as Record<string, unknown>,
  xRenderer: "",
  message: null as null | ((text: string, files?: unknown[]) => Promise<void>),
  pressed: vi.fn(async (..._args: unknown[]) => ({ ok: true })),
  asked: vi.fn(async (..._args: unknown[]) => undefined),
  frame: undefined as Record<string, unknown> | undefined,
  rows: [] as { runId: string; messageId: string; fill: { ref: string; values: Record<string, unknown> } }[],
  files: [] as Record<string, unknown>[],
}));

vi.mock("server-only", () => ({}));
vi.mock("@/lib/cinatra-toast", () => ({ toast: { error: vi.fn(), success: vi.fn(), info: vi.fn() } }));
vi.mock("next/navigation", () => ({ useRouter: () => ({ push: vi.fn(), replace: vi.fn(), refresh: vi.fn() }) }));
vi.mock("../../../../packages/agents/src/hitl-actions", () => ({ approveReviewTask: world.pressed, rejectReviewTask: vi.fn() }));
vi.mock("../../../../packages/agents/src/a2a-actions", () => ({ getAgentBuilderTask: vi.fn(async () => null) }));
vi.mock("../../../../packages/agents/src/server-actions", () => ({
  getFieldRendererContextForAgentBuilderAction: vi.fn(async () => ({ connectedApps: [], gmailAliases: [] })),
  getAuditAvailabilityAction: vi.fn(async () => ({ visible: false, promptCount: 0, skillCount: 0 })),
  getSkillsForAgentAction: vi.fn(async () => []),
}));
vi.mock("../../../../packages/agents/src/agent-ui-override-registry", () => ({ agentUIOverrideRegistry: { resolve: () => null } }));
vi.mock("../../../../packages/agents/src/orchestrator-actions", () => ({ cancelOrchestratorAction: vi.fn(), resumeStoppedOrchestratorAction: vi.fn() }));
vi.mock("../../../../packages/agents/src/run-actions", () => ({
  startDevChildPreviewRun: vi.fn(async () => ({ ok: false })),
  buildSubmissionMapByStepIndex: vi.fn(async () => []),
  createAndTriggerRun: vi.fn(async () => ({ ok: true, runId: "run-next" })),
  readRunOutputEvidence: vi.fn(async () => ({ ok: true, outputs: [], hasTranscript: false, hasStepResults: false })),
}));
vi.mock("../../../../packages/agents/src/run-recommendation-actions", () => ({
  getRunRecommendationHoldStateAction: vi.fn(async () => ({ state: "none" })),
  decideRunRecommendationAction: vi.fn(async () => ({ ok: true })),
}));
vi.mock("../../../../packages/agents/src/run-name-actions", () => ({ ensureOrCheckRunNameAction: vi.fn(async () => ({ ok: true, title: "Run 1" })) }));
vi.mock("../../../../packages/agents/src/use-runtime-field-renderer-bindings", () => ({ useRuntimeFieldRendererBindings: () => ({ bindings: {}, loading: false }) }));
const cardGate = () => ({
  state: "asking",
  runId: world.RUN,
  screenRef: "screen-1",
  gate: { reviewTaskId: world.STEP, xRenderer: world.xRenderer, inputSchema: world.schema, currentValues: world.values, fieldName: undefined },
});
vi.mock("../../../../packages/agents/src/agent-hitl-screen-actions", () => ({ getAgentHitlScreenStateAction: async () => cardGate() }));
vi.mock("../../../../packages/agents/src/use-ag-ui-run-stream", () => ({
  useAgUiRunStream: () => ({
    a2uiSurfaces: world.surfaces, status: "pending_approval", error: null, presentationHint: null, isLive: true, streamedText: "", messages: [], dataPartFrames: [],
    interruptContext: { schema: world.schema, xRenderer: world.xRenderer, values: world.values, reviewTaskId: world.STEP, fieldName: undefined },
  }),
}));
vi.mock("../../../../packages/agents/src/lifecycle-card-runtime", async (orig) => ({
  ...(await orig<Record<string, unknown>>()),
  useRunStepSurfaces: () => world.surfaces,
}));
vi.mock("../../../../packages/agents/src/use-run-window-conversation", () => ({
  useRunWindowConversation: () => ({ entries: [], pending: false, send: async () => ({}) }),
}));
vi.mock("../../../../packages/agents/src/run-window-screen-context", async (orig) => ({
  ...(await orig<Record<string, unknown>>()),
  useRunWindowScreen: (screen: { onSubmit: typeof world.message }) => { world.message = screen.onSubmit; },
}));
vi.mock("@cinatra-ai/mcp-server", () => ({ mcpRequestContextStorage: { getStore: () => world.frame } }));
vi.mock("../lent-action-grant-store", () => ({
  lentActionGrantIsSpendable: async () => true,
  consumeLentActionGrant: async () => ({ outcome: "consumed", messageText: "send it" }),
}));
vi.mock("../bound-turn-actor", () => ({
  resolveBoundTurnActor: async () => ({ actor: { userId: PERSON.userId }, orgId: PERSON.orgId, roleHints: {} }),
}));
vi.mock("../run-window-turn", () => ({ canActorRespondToRun: async () => true }));
vi.mock("../bound-reference-resolver", () => ({
  controlsLentBy: () => ["fill", "submit"],
  resolveBoundReference: async () => ({
    kind: "hitl_screen", runId: world.RUN, screenRef: world.STEP, xRenderer: world.xRenderer,
    form: { schema: world.schema, values: world.values },
  }),
}));
vi.mock("@cinatra-ai/agents/review-task-actions", () => ({ approveReviewTaskInternal: world.asked }));
vi.mock("@cinatra-ai/agents/run-window-conversation-store", () => ({
  appendRunWindowMessage: async (row: typeof world.rows[number]) => world.rows.push(row),
  readRunWindowMessages: async (runId: string) => world.rows.filter((row) => row.runId === runId),
  readRunWindowFillsForMessage: async (runId: string, ref: string, messageId: string) =>
    world.rows.filter((row) => row.runId === runId && row.messageId === messageId && row.fill.ref === ref)
      .map((row) => row.fill),
  readRunWindowAttachmentsForMessage: async () => world.files,
}));

import { registerBoundScreenFillPrimitive } from "../bound-screen-fill-mcp";
import { registerLentActionPrimitive } from "../lent-action-mcp";
import { AgentHitlScreenCard } from "../../../../packages/agents/src/agent-hitl-screen-card";
import { AgenticRunPanel } from "../../../../packages/agents/src/agentic-run-panel";
import { OrchestratorStepperPanel } from "../../../../packages/agents/src/orchestrator-stepper-panel";
import { LifecycleCardSurfaceProvider } from "../../../../packages/agents/src/lifecycle-card-runtime";
import { fieldRendererRegistry } from "../../../../packages/agents/src/field-renderer-registry";
import { ensureDefaultFieldRenderersRegistered } from "../../../../packages/agents/src/register-default-renderers";
import { encodeLifecycleGateRef } from "../lifecycle-card-ref";
import { mintLentActionGrant } from "../lent-action-grant";

const FILE = { artifactId: "file", representationRevisionId: "revision", digest: "sha256:x", mime: "text/plain", originKind: "upload" };
const text = { type: "string" };
const fact = { type: "string", readOnly: true };
const choice = { oneOf: [{ const: "send", title: "Send" }, { const: "wait", title: "Wait" }] };
const decision = { type: "string", "x-required": true, ...choice };
const PERSON = { userId: "user-1", orgId: "org-1" };
const auth = { headers: () => ({ Authorization: "Bearer test" }), credentials: "omit" as const };
const SURFACES: Array<{ name: string; takesFiles: boolean; element: () => React.ReactElement; sent: () => unknown }> = [
  {
    name: "run page", takesFiles: true, sent: () => world.pressed.mock.calls[0]?.[1],
    element: () => h(AgenticRunPanel, { runId: world.RUN, initialStatus: "pending_approval", initialError: null, initialMessages: [], agUiEnabled: true, templateId: "tpl-1" } as never),
  },
  {
    name: "step view", takesFiles: true, sent: () => world.pressed.mock.calls[0]?.[1],
    element: () => h(OrchestratorStepperPanel, {
      runId: world.RUN, initialStatus: "pending_approval", initialError: null, agUiEnabled: true, agentPackageName: "@example/made-up-agent", inputParams: {},
      stepperSteps: [{ index: 1, stepNumber: 0, label: "Ask", xRenderer: world.xRenderer }],
      agentId: "example/made-up-agent", lgThreadId: null, templateId: "tpl-1", templateName: "Made up",
    } as never),
  },
  {
    name: "conversation card", takesFiles: false, sent: () => world.pressed.mock.calls[0]?.[1],
    element: () => h(LifecycleCardSurfaceProvider, { host: "chat_thread" } as never, h(AgentHitlScreenCard, { runId: world.RUN, wireRef: "wire-1" })),
  },
  {
    name: "website widget", takesFiles: false, sent: () => posted[0]?.values,
    element: () => h(LifecycleCardSurfaceProvider, { host: "site_widget", auth, frame: { assistant: "a", instanceId: "i" } } as never, h(AgentHitlScreenCard, { runId: world.RUN, wireRef: "wire-1" })),
  },
];
// Radix Select scrolls the active option into view in the browser.
const scrollIntoView = Element.prototype.scrollIntoView;
let posted: Array<{ values?: unknown }> = [];
beforeEach(() => {
  Element.prototype.scrollIntoView = vi.fn();
  vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
  posted = [];
  world.STEP = "wayflow-step-1";
  world.rows = [];
  world.files = [];
  world.values = {};
  world.surfaces = {};
  world.xRenderer = SCHEMA_FIELD_FALLBACK_RENDERER_ID;
  world.message = null;
  vi.stubGlobal("fetch", vi.fn(async (_url: string, init?: { method?: string; body?: string }) => {
    const body = init?.body ? JSON.parse(init.body) as { values?: unknown } : {};
    if (body.values === undefined) return new Response(JSON.stringify(cardGate()), { status: 200, headers: { "Content-Type": "application/json" } });
    posted.push(body);
    return new Response(JSON.stringify({ outcome: { ok: true } }), { status: 200, headers: { "Content-Type": "application/json" } });
  }));
  ensureDefaultFieldRenderersRegistered();
});
afterEach(() => {
  cleanup();
  vi.clearAllMocks();
  Element.prototype.scrollIntoView = scrollIntoView;
  vi.unstubAllGlobals();
  fieldRendererRegistry.clear();
});

async function ask(values: Record<string, unknown>) {
  type Handler = (input: unknown) => Promise<{ structuredContent: Record<string, unknown> }>;
  const handlers = new Map<string, Handler>();
  const server = {
    registerTool(name: string, _options: unknown, handler: Handler) {
      handlers.set(name, handler);
    },
  };
  registerBoundScreenFillPrimitive(server as never);
  registerLentActionPrimitive(server as never);
  const ref = encodeLifecycleGateRef({ runId: world.RUN, reviewTaskId: world.STEP })!;
  const minted = mintLentActionGrant({ ...PERSON, messageId: "message-1", cardRef: ref, control: "submit" })!;
  world.frame = { ...PERSON, lentActionGrant: minted.grant };
  const fill = await handlers.get("lifecycle_bound_screen_fill")!({ ref, values });
  expect(fill.structuredContent).toMatchObject({ ok: true, placed: Object.keys(values) });
  expect(world.rows).toHaveLength(1);
  const submit = await handlers.get("lifecycle_bound_card_decide")!({ ref, control: "submit" });
  expect(submit.structuredContent).toMatchObject({ ok: true, outcome: { kind: "submitted" } });
  expect(world.asked).toHaveBeenCalledTimes(1);
  return world.asked.mock.calls[0]![2] as Record<string, unknown>;
}

const wordsList = ["Yes", "42", "true", "null", '"quoted"', "[1]", '{"a":1}'];
const options = ["Yes", "42"];
const oneOf = options.map((value) => ({ const: value, title: value }));
const rows = [
  { kind: "text", schema: text, answers: wordsList },
  { kind: "enum", schema: { ...text, enum: options }, answers: options },
  { kind: "generic oneOf", schema: { ...text, oneOf }, answers: options },
  { kind: "seeded oneOf", schema: { ...decision, oneOf }, answers: ["42"] },
  { kind: "decision", schema: { ...decision, oneOf }, answers: options },
  { kind: "long text", schema: { ...text, format: "multiline" }, answers: wordsList },
  { kind: "empty oneOf", schema: { ...text, oneOf: [] }, answers: ["Yes"] },
  { kind: "optional", schema: text, answers: ["  Maybe  "] },
  { kind: "file", schema: text, answers: ["See this"] },
].flatMap(({ kind, schema, answers }) => ["reply", "userResponse"].flatMap((field) =>
  answers.map((words) => ({ kind, schema, field, words, file: kind === "file" })),
  // The run page's own Continue loses the file of a field named userResponse, so that pair has no equal to compare with.
)).filter((row) => !(row.file && row.field === "userResponse"));

const approval = { approved: true, approvedAt: expect.any(String) };

describe.each(SURFACES)("$name", ({ name, takesFiles, element, sent }) => {
  it.each(rows.filter((row) => takesFiles || !row.file))("$kind $field $words", async ({ kind, schema, field, words, file }) => {
    world.schema = { type: "object", properties: { [field]: schema }, required: kind === "optional" ? [] : [field] };
    if (kind === "seeded oneOf") world.values = { [field]: "Yes" };
    const gate = { reviewTaskId: world.STEP, schema: world.schema, values: world.values, xRenderer: world.xRenderer };
    if (kind === "decision") {
      const id = a2uiGateSurfaceId(world.RUN, world.STEP);
      const form = readSchemaFieldGateForm(gate)!;
      world.surfaces[id] = translateFormStepToA2Ui(id, form)!.map((message) => readA2UiFrame(message, world.RUN));
    }
    world.files = file ? [FILE] : [];
    const given = { [field]: words };
    const prepare = async () => {
      world.pressed.mockClear();
      posted = [];
      world.message = null;
      render(element());
      if (kind === "decision") {
        fireEvent.click(await screen.findByLabelText(words));
      } else {
        const input = await waitFor(() => {
          const node = document.getElementById(`field-${field}`);
          expect(node).toBeTruthy();
          return node!;
        });
        if (file) await act(async () => { await world.message!("Here is a file", world.files); });
        if (kind === "enum") {
          fireEvent.keyDown(input, { key: "Enter" });
          fireEvent.click(await screen.findByRole("option", { name: words }));
        } else {
          fireEvent.change(input, { target: { value: words } });
        }
      }
      const enabled = () => Array.from(document.querySelectorAll("button")).filter(
        (button) => button.textContent?.trim() === "Continue" && !button.disabled,
      );
      await waitFor(() => expect(enabled().length).toBeGreaterThan(0));
      return enabled();
    };

    let buttons = await prepare();
    const count = buttons.length;
    const presses: Record<string, unknown>[] = [];
    for (let index = 0; index < count; index++) {
      if (index > 0) buttons = await prepare();
      expect(buttons).toHaveLength(count);
      expect(sent()).toBeUndefined();
      fireEvent.click(buttons[index]!);
      await waitFor(() => expect(sent(), `Continue ${index + 1}`).toBeDefined());
      expect(world.pressed.mock.calls.length + posted.length).toBe(1);
      presses.push(sent() as Record<string, unknown>);
      cleanup();
    }

    const asked = await ask(given);
    const userResponse = file ? JSON.stringify({ text: words, attachments: world.files }) : words;
    const recorded = readWayflowSubmittedValues(asked, world.schema, gate);
    expect(recorded).toEqual(file ? { text: words, attachments: world.files } : given);
    const answer = kind === "decision" ? { ...given, userResponse: JSON.stringify(given) }
      : field === "userResponse" ? { userResponse } : { ...given, userResponse, userResponseFieldName: field };
    for (const [index, button] of presses.entries()) {
      // Only the stepper always adds approval metadata when the field already supplies userResponse.
      const bare = kind !== "decision" && field === "userResponse" && name !== "step view";
      expect(button, `Continue ${index + 1}`).toEqual(bare ? answer : { ...answer, ...approval });
      expect(readWayflowSubmittedValues(button, world.schema, gate)).toEqual(recorded);
      expect(asked, `Continue ${index + 1}`).toEqual({ ...button, ...approval });
    }
  });
});

it("keeps the object sent for a non-text field named userResponse", () => {
  const schema = { type: "object", properties: { userResponse: { type: "boolean" } } };
  expect(readWayflowSubmittedValues({ userResponse: '{"userResponse":true}' }, schema)).toEqual({ userResponse: true });
});

it("sends the words when neither the gate nor its schema names a renderer", async () => {
  world.xRenderer = "";
  world.schema = { type: "object", properties: { reply: text } };
  expect(await ask({ reply: "42" })).toEqual({
    ...approval, reply: "42", userResponse: "42", userResponseFieldName: "reply",
  });
});

describe("assistant submissions that keep their existing payload", () => {
  const facts = { summary: "Shown", source: "Report" };
  const cases = [
    { name: "decision with facts", fields: { summary: fact, source: fact, decision }, current: facts, given: { decision: "send" } },
    { name: "text beside a fact", fields: { summary: fact, reply: text }, current: { summary: "Shown" }, given: { reply: "Yes" } },
    { name: "two texts", fields: { reply: text, note: text }, given: { reply: "Yes", note: "Soon" } },
    { name: "boolean", fields: { ready: { type: "boolean" } }, given: { ready: true } },
    { name: "own component", fields: { reply: text }, renderer: "custom", given: { reply: "Yes" } },
    { name: "list picker", fields: { reply: text }, renderer: "step:list-picker", given: { reply: "Yes" } },
    { name: "setup question", fields: { reply: text }, setup: true, given: { reply: "Yes" } },
    { name: "blank text", fields: { reply: text }, given: { reply: " " } },
    { name: "one decision", fields: { decision }, given: { decision: "wait" } },
    { name: "hidden sibling", fields: { reply: text, other: { ...text, "x-hidden": true } }, given: { reply: "Yes" } },
  ];
  it.each(cases)("$name", async ({ fields, given, current, renderer, setup }) => {
    world.schema = { type: "object", properties: fields };
    world.values = current ?? {};
    if (renderer) world.xRenderer = renderer;
    if (setup) world.STEP = "setup-run-1";
    const shown = { ...current, ...given };
    expect(await ask(given)).toEqual(setup ? shown : { ...shown, ...approval, userResponse: JSON.stringify(shown) });
  });
});
