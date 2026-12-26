// @vitest-environment jsdom
// ONE ANSWER FOR ONE STEP, HOWEVER IT IS SENT. Each surface that draws a paused
// step is the real component, and the person fills it and presses its Continue;
// the assistant's submit goes through the real tool handler. Compared is what
// each one hands to the server's approval, never what a builder returns.
import { createElement as h } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, waitFor } from "@testing-library/react";
import { a2uiGateSurfaceId, readA2UiFrame } from "@cinatra-ai/agent-ui-protocol";
import { translateFormStepToA2Ui } from "@cinatra-ai/agent-ui-protocol/choice-translator";
import { SCHEMA_FIELD_FALLBACK_RENDERER_ID } from "@cinatra-ai/agents/agent-builder-ids";

process.env.BETTER_AUTH_SECRET ??= "test-secret-for-screen-submit-parity";

const world = vi.hoisted(() => ({
  RUN: "run-1",
  STEP: "wayflow-step-1",
  schema: {} as Record<string, unknown>,
  values: {} as Record<string, unknown>,
  surfaces: undefined as Record<string, unknown> | undefined,
  xRenderer: "",
  /** What the page's message window hands to the step's surface. */
  message: null as null | ((text: string, files?: unknown[]) => Promise<void>),
  pressed: vi.fn(async (..._args: unknown[]) => ({ ok: true })),
  asked: vi.fn(async (..._args: unknown[]) => undefined),
  frame: undefined as Record<string, unknown> | undefined,
  fills: [] as Record<string, unknown>[],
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
    status: "pending_approval", error: null, presentationHint: null, isLive: true, streamedText: "", messages: [], dataPartFrames: [],
    a2uiSurfaces: world.surfaces,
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

// The world under the assistant's submit.
vi.mock("@cinatra-ai/mcp-server", () => ({ mcpRequestContextStorage: { getStore: () => world.frame } }));
vi.mock("../lent-action-grant-store", () => ({ consumeLentActionGrant: vi.fn(), lentActionGrantIsSpendable: async () => true }));

import { AgentHitlScreenCard } from "../../../../packages/agents/src/agent-hitl-screen-card";
import { AgenticRunPanel } from "../../../../packages/agents/src/agentic-run-panel";
import { OrchestratorStepperPanel } from "../../../../packages/agents/src/orchestrator-stepper-panel";
import { LifecycleCardSurfaceProvider } from "../../../../packages/agents/src/lifecycle-card-runtime";
import { fieldRendererRegistry } from "../../../../packages/agents/src/field-renderer-registry";
import { ensureDefaultFieldRenderersRegistered } from "../../../../packages/agents/src/register-default-renderers";
import { readSchemaFieldGateForm } from "../../../../packages/agents/src/hitl-gate-submit";
import { encodeLifecycleGateRef } from "../lifecycle-card-ref";
import { mintLentActionGrant } from "../lent-action-grant";
import { buildScreenSubmitValues, handleLentAction } from "../lent-action-mcp";

const FILE = { artifactId: "file", representationRevisionId: "revision", digest: "sha256:x", mime: "text/plain", originKind: "upload" };
const text = { type: "string" };
const long = { type: "string", "x-multiline": true };
const fact = { type: "string", readOnly: true };
const choice = { oneOf: [{ const: "send", title: "Send" }, { const: "wait", title: "Wait" }] };
const decision = { type: "string", "x-required": true, ...choice };
const PERSON = { userId: "user-1", orgId: "org-1" };

type Row = {
  name: string;
  fields: Record<string, unknown>;
  required?: string[];
  /** What the step shows before the person answers. */
  shown?: Record<string, unknown>;
  /** What the person answers. */
  given: Record<string, string>;
  file?: boolean;
  /** The words the run resumes with. */
  words: string;
  /** Whether the file goes with them. */
  carries?: boolean;
};
const ROWS: Row[] = [
  { name: "one text field", fields: { reply: text }, required: ["reply"], given: { reply: "42" }, words: "42" },
  { name: "a text beside a read-only text", fields: { summary: fact, reply: text }, required: ["reply"], shown: { summary: "Shown" }, given: { reply: "Yes" }, words: "Yes" },
  { name: "a text and a file", fields: { reply: text }, required: ["reply"], given: { reply: "Yes" }, file: true, words: "Yes", carries: true },
  { name: "a decision", fields: { summary: fact, decision }, required: ["decision"], shown: { summary: "Shown" }, given: { decision: "send" }, words: '{"decision":"send"}' },
  { name: "a decision and a pending file", fields: { summary: fact, decision }, required: ["decision"], shown: { summary: "Shown" }, given: { decision: "send" }, file: true, words: '{"decision":"send"}' },
  { name: "a decision that is filled in, and a pending file", fields: { summary: fact, decision }, required: ["decision"], shown: { summary: "Shown", decision: "send" }, given: {}, file: true, words: '{"decision":"send"}' },
  { name: "a decision, a note and a file", fields: { decision, note: long }, required: ["decision"], given: { decision: "send", note: "Soon" }, file: true, words: '{"decision":"send","note":"Soon"}', carries: true },
  { name: "a read-only choice beside a text, and a file", fields: { state: { ...fact, ...choice }, reply: text }, required: ["reply"], shown: { state: "wait" }, given: { reply: "Yes" }, file: true, words: "Yes", carries: true },
  { name: "several fields and a file", fields: { reply: text, note: long }, required: ["reply"], given: { reply: "Yes", note: "Soon" }, file: true, words: '{"reply":"Yes","note":"Soon"}', carries: true },
];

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
let posted: Array<{ values?: unknown }> = [];

/** The run's step: its declaration, what it shows, and the form it published when it has one. */
function pause(row: Row) {
  world.schema = { type: "object", properties: row.fields, required: row.required ?? [] };
  world.values = row.shown ?? {};
  const form = "decision" in row.fields
    ? readSchemaFieldGateForm({ schema: world.schema, values: world.values, reviewTaskId: world.STEP })
    : null;
  const id = a2uiGateSurfaceId(world.RUN, world.STEP);
  world.surfaces = form ? { [id]: translateFormStepToA2Ui(id, form)!.map((m) => readA2UiFrame(m, world.RUN)) } : undefined;
}

async function answer(row: Row) {
  const drawn = world.surfaces !== undefined;
  for (const [name, value] of Object.entries(row.given)) {
    if (drawn && name === "decision") {
      const label = () => Array.from(document.querySelectorAll("label")).find((l) => l.textContent === "Send");
      await waitFor(() => expect(label()).toBeTruthy());
      fireEvent.click(document.getElementById(label()!.htmlFor)!);
      continue;
    }
    const field = () => (drawn ? document.querySelector("[data-a2ui-gate-surface] textarea") : document.querySelector(`#field-${name}`));
    await waitFor(() => expect(field()).toBeTruthy());
    fireEvent.change(field()!, { target: { value } });
  }
}

const settle = () => act(async () => { await new Promise((r) => setTimeout(r, 40)); });
async function press(sent: () => unknown) {
  const enabled = () => Array.from(document.querySelectorAll<HTMLButtonElement>("button")).filter((b) => /Continue/.test(b.textContent ?? "") && !b.disabled);
  for (let i = 0; i < 4 && sent() === undefined; i += 1) {
    await waitFor(() => expect(enabled().length).toBeGreaterThan(0));
    const buttons = enabled();
    fireEvent.click(buttons[Math.min(i, buttons.length - 1)]!);
    await settle();
  }
}

/** The assistant fills the same answer and submits it, through the tool's own handler. */
async function ask(row: Row, files: Record<string, unknown>[]) {
  const ref = encodeLifecycleGateRef({ runId: world.RUN, reviewTaskId: world.STEP })!;
  const minted = mintLentActionGrant({ ...PERSON, messageId: "message-1", cardRef: ref, control: "submit" });
  world.frame = { ...PERSON, lentActionGrant: minted!.grant };
  const result = await handleLentAction({ ref, control: "submit" }, {
    resolve: (async () => ({
      kind: "hitl_screen", runId: world.RUN, screenRef: world.STEP, xRenderer: world.xRenderer,
      form: { schema: world.schema, values: world.values },
    })) as never,
    resolveActor: (async () => ({ actor: { userId: PERSON.userId }, orgId: PERSON.orgId, roleHints: {} })) as never,
    consume: (async () => ({ outcome: "consumed", messageText: "send it" })) as never,
    approveScreen: world.asked as never,
    readFills: (async () => [{ ref, values: row.given }]) as never,
    readAttachments: (async () => files) as never,
  });
  expect((result.structuredContent as { ok: boolean }).ok).toBe(true);
  return world.asked.mock.calls[0]![2];
}

const timeless = (sent: unknown) => ({ ...(sent as Record<string, unknown>), approvedAt: "then" });

beforeEach(() => {
  posted = [];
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
  vi.unstubAllGlobals();
  fieldRendererRegistry.clear();
});

describe.each(SURFACES)("$name and the assistant send the same answer", ({ takesFiles, element, sent }) => {
  it.each(ROWS.filter((row) => takesFiles || !row.file))("$name", async (row) => {
    pause(row);
    render(element());
    await settle();
    const files = row.file ? [FILE] : [];
    if (files.length > 0) await act(async () => { await world.message!("Here is a file", files); });
    await answer(row);
    await press(sent);
    const button = sent();
    const asked = await ask(row, files);
    expect(timeless(asked)).toEqual(timeless(button));
    const { userResponse } = button as { userResponse: string };
    expect(userResponse).toBe(row.carries ? JSON.stringify({ text: row.words, attachments: files }) : row.words);
    for (const name of Object.keys(row.shown ?? {})) {
      if ((row.fields[name] as { readOnly?: boolean }).readOnly) expect(button).not.toHaveProperty(name);
    }
  });
});

describe("the assistant's submit on a step that is not such a form", () => {
  it.each(["step:list-picker", "custom", SCHEMA_FIELD_FALLBACK_RENDERER_ID])("keeps the existing submit for %s or setup", async (xRenderer) => {
    const setup = xRenderer === SCHEMA_FIELD_FALLBACK_RENDERER_ID;
    const given = { reply: "yes" };
    const asked = await buildScreenSubmitValues({
      reviewTaskId: setup ? "setup-run-1" : world.STEP, xRenderer, schema: { type: "object", properties: { reply: text } },
      fieldName: setup ? "reply" : undefined, current: {}, fills: [given], attachments: [],
    });
    expect(setup ? asked : timeless(asked)).toEqual(setup ? given : { approved: true, approvedAt: "then", ...given, userResponse: JSON.stringify(given) });
  });

  it("nothing answered is a bare approval, never the texts that are only shown", async () => {
    pause({ name: "", fields: { summary: fact, reply: text }, shown: { summary: "Shown" }, given: {}, words: "" });
    const asked = await ask({ name: "", fields: {}, given: { reply: " " }, words: "" }, []);
    expect(timeless(asked)).toEqual({ approved: true, approvedAt: "then" });
  });
});
