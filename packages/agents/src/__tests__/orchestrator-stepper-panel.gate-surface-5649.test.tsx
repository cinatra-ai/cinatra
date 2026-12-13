// @vitest-environment jsdom
// THE FLOW RUN PAGE DRAWS A STEP'S SURFACE LIKE THE CHAT RUN CARD (cinatra#5649).
// The run page of a flow mounts the orchestrator stepper. A paused step that has
// a published surface on the run stream (a plain input step's form, a declared
// choice) is drawn by the shared surface mount, and its answer is the one the
// chat run card sends for the same action, through this page's approval road.
// A step without a surface keeps today's drawing. Made-up steps only.
import React from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, waitFor } from "@testing-library/react";
import { readA2UiFrame } from "@cinatra-ai/agent-ui-protocol";
import { translateChoiceGateToA2Ui, translateFormStepToA2Ui } from "@cinatra-ai/agent-ui-protocol/choice-translator";

import { SCHEMA_FIELD_FALLBACK_RENDERER_ID } from "../agent-builder-ids";
import { ensureDefaultFieldRenderersRegistered } from "../register-default-renderers";
import { fieldRendererRegistry } from "../field-renderer-registry";
import { buildSchemaFieldGatePayload } from "../hitl-gate-submit";

vi.mock("lucide-react", () => {
  const StubIcon: React.FC = () => null;
  return new Proxy({} as Record<string, React.FC>, {
    get: (_t, prop) => (prop === "__esModule" ? true : prop === "then" || typeof prop === "symbol" ? undefined : StubIcon),
    has: () => true,
    ownKeys: () => ["AlertCircle", "ArrowRight", "Check", "CheckIcon", "CircleAlert", "Info", "Loader2", "Pause", "X", "default"],
    getOwnPropertyDescriptor: () => ({ enumerable: true, configurable: true, value: StubIcon }),
  });
});
vi.mock("@/lib/cinatra-toast", () => ({ toast: { success: vi.fn(), error: vi.fn(), info: vi.fn() } }));
vi.mock("next/navigation", () => ({ useRouter: () => ({ push: vi.fn(), replace: vi.fn(), refresh: vi.fn() }) }));
vi.mock("../orchestrator-actions", () => ({
  cancelOrchestratorAction: vi.fn(async () => ({ ok: true })),
  resumeStoppedOrchestratorAction: vi.fn(async () => ({ ok: true })),
}));
vi.mock("../run-actions", () => ({
  startDevChildPreviewRun: vi.fn(async () => ({ ok: false })),
  buildSubmissionMapByStepIndex: vi.fn(async () => []),
  createAndTriggerRun: vi.fn(async () => ({ ok: true, runId: "run-next" })),
  readRunOutputEvidence: vi.fn(async () => ({ ok: true, outputs: [], hasTranscript: false, hasStepResults: false })),
}));
vi.mock("../run-recommendation-actions", () => ({
  getRunRecommendationHoldStateAction: vi.fn(async () => ({ state: "none" })),
  decideRunRecommendationAction: vi.fn(async () => ({ ok: true })),
}));
vi.mock("../run-name-actions", () => ({ ensureOrCheckRunNameAction: vi.fn(async () => ({ ok: true, title: "Run 1" })) }));
const hitlActions = vi.hoisted(() => ({ approveReviewTask: vi.fn<(...a: unknown[]) => Promise<{ ok: true }>>(async () => ({ ok: true as const })) }));
vi.mock("../hitl-actions", () => hitlActions);
vi.mock("../use-runtime-field-renderer-bindings", () => ({
  useRuntimeFieldRendererBindings: () => ({ bindings: {}, loading: false }),
}));

const RUN = "run-5649-flow";
const FORM_SCHEMA = {
  type: "object",
  properties: {
    zorbel: { type: "string", title: "Zorbel name" },
    count: { type: "integer", title: "Quill count", minimum: 1, maximum: 9 },
  },
  required: ["zorbel"],
};

let INTERRUPT: Record<string, unknown> | null = null;
let SURFACES: Record<string, unknown> = {};
vi.mock("../use-ag-ui-run-stream", () => ({
  useAgUiRunStream: (_runId: string, opts: { initialStatus?: string }) => ({
    status: opts?.initialStatus ?? "pending_approval",
    interruptContext: INTERRUPT,
    messages: [],
    streamedText: "",
    presentationHint: null,
    dataPartFrames: [],
    isLive: true,
    error: null,
    a2uiSurfaces: SURFACES,
  }),
}));

const surfaceId = (reviewTaskId: string) => `${RUN}:hitl:${reviewTaskId}`;
const formFrames = (reviewTaskId: string, schema: unknown) =>
  (translateFormStepToA2Ui(surfaceId(reviewTaskId), schema) ?? []).map((m) => readA2UiFrame(m, RUN));
const choiceFrames = (reviewTaskId: string) =>
  translateChoiceGateToA2Ui({
    surfaceId: surfaceId(reviewTaskId),
    question: "Which quills?",
    rows: [
      { id: "row-a", title: "Quill one" },
      { id: "row-b", title: "Quill two" },
    ],
    selection: "several",
    minSelected: 1,
    emptyText: "Nothing to pick yet.",
    read: "ok",
    submitAction: { name: "submit", label: "Continue" },
  }).map((m) => readA2UiFrame(m, RUN));

function gate(reviewTaskId: string, schema: unknown): Record<string, unknown> {
  return { schema, xRenderer: SCHEMA_FIELD_FALLBACK_RENDERER_ID, values: {}, reviewTaskId };
}

async function mount() {
  const { OrchestratorStepperPanel } = await import("../orchestrator-stepper-panel");
  render(
    <OrchestratorStepperPanel
      runId={RUN}
      initialStatus="pending_approval"
      initialError={null}
      agUiEnabled={false}
      agentPackageName="@made-up/quill-flow"
      inputParams={{}}
      stepperSteps={[{ index: 1, stepNumber: 0, label: "Setup", xRenderer: SCHEMA_FIELD_FALLBACK_RENDERER_ID }]}
      agentId="made-up/quill-flow"
      lgThreadId={null}
      templateId="tmpl-5649"
      templateName="Quill Flow"
    />,
  );
}

const surfaceRegion = (): HTMLElement | null => document.querySelector<HTMLElement>("[data-a2ui-gate-surface]");
const surfaceContinue = (): HTMLButtonElement => {
  const button = Array.from(surfaceRegion()?.querySelectorAll<HTMLButtonElement>("button:not([role])") ?? []).find(
    (b) => b.textContent === "Continue",
  );
  if (!button) throw new Error("no Continue on the surface");
  return button;
};
const surfaceInput = (label: string): HTMLInputElement => {
  const node = Array.from(surfaceRegion()!.querySelectorAll("label")).find((l) => (l.textContent ?? "").startsWith(label))!;
  return document.getElementById(node.htmlFor) as HTMLInputElement;
};

beforeEach(() => {
  vi.stubGlobal("fetch", vi.fn(async () => ({ ok: false, status: 503, json: async () => ({}) })));
  ensureDefaultFieldRenderersRegistered();
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  INTERRUPT = null;
  SURFACES = {};
  vi.clearAllMocks();
  hitlActions.approveReviewTask.mockReset();
  hitlActions.approveReviewTask.mockResolvedValue({ ok: true as const });
  fieldRendererRegistry.clear();
  ensureDefaultFieldRenderersRegistered();
});

describe("the flow run page draws a step's surface like the chat run card", () => {
  // red-first-expect: expected null not to be null
  it("draws a plain input step's form surface, and the step answers as the schema form", async () => {
    INTERRUPT = gate("wayflow-form-a", FORM_SCHEMA);
    SURFACES = { [surfaceId("wayflow-form-a")]: formFrames("wayflow-form-a", FORM_SCHEMA) };
    await mount();
    await waitFor(() => expect(surfaceRegion()).not.toBeNull());
    expect(surfaceRegion()!.querySelector('[data-a2ui-surface="drawn"]')).not.toBeNull();
    // The schema form's own field is not drawn beside the surface.
    expect(document.getElementById("field-zorbel")).toBeNull();
    expect(surfaceContinue().disabled).toBe(true);
    fireEvent.change(surfaceInput("Zorbel name"), { target: { value: "plinth" } });
    fireEvent.change(surfaceInput("Quill count"), { target: { value: "3" } });
    await waitFor(() => expect(surfaceContinue().disabled).toBe(false));
    fireEvent.click(surfaceContinue());
    await waitFor(() => expect(hitlActions.approveReviewTask).toHaveBeenCalledTimes(1));
    const [reviewTaskId, payload, fieldName, schema] = hitlActions.approveReviewTask.mock.calls[0]! as [
      string,
      Record<string, unknown>,
      unknown,
      unknown,
    ];
    expect(reviewTaskId).toBe("wayflow-form-a");
    expect(payload).toEqual(
      buildSchemaFieldGatePayload({ schema: FORM_SCHEMA, next: { zorbel: "plinth", count: 3 }, now: payload.approvedAt as string }),
    );
    expect(fieldName).toBeUndefined();
    expect(schema).toEqual(FORM_SCHEMA);
  });

  // red-first-expect: expected undefined to be 2
  it("draws a declared choice's surface, and the step answers with the picked ids and titles", async () => {
    const schema = { type: "object", properties: {} };
    INTERRUPT = gate("wayflow-choice-a", schema);
    SURFACES = { [surfaceId("wayflow-choice-a")]: choiceFrames("wayflow-choice-a") };
    await mount();
    await waitFor(() => expect(surfaceRegion()?.querySelectorAll('[role="checkbox"]').length).toBe(2));
    const label = Array.from(surfaceRegion()!.querySelectorAll("label")).find((l) => l.textContent === "Quill two")!;
    fireEvent.click(document.getElementById(label.htmlFor)!);
    await waitFor(() => expect(surfaceContinue().disabled).toBe(false));
    fireEvent.click(surfaceContinue());
    await waitFor(() => expect(hitlActions.approveReviewTask).toHaveBeenCalledTimes(1));
    const [reviewTaskId, payload] = hitlActions.approveReviewTask.mock.calls[0]! as [string, Record<string, unknown>];
    expect(reviewTaskId).toBe("wayflow-choice-a");
    expect(payload).toEqual(
      expect.objectContaining({ selected: [{ id: "row-b", title: "Quill two" }], approved: true }),
    );
    expect(JSON.parse(payload.userResponse as string)).toEqual({ selected: [{ id: "row-b", title: "Quill two" }] });
  });

  it("keeps today's drawing for a step with no published surface", async () => {
    INTERRUPT = gate("wayflow-form-b", FORM_SCHEMA);
    await mount();
    await waitFor(() => expect(document.getElementById("field-zorbel")).not.toBeNull());
    expect(surfaceRegion()).toBeNull();
  });

  it("keeps today's drawing for a step whose schema takes no form surface", async () => {
    const schema = { type: "object", properties: { when: { type: "string", format: "date", title: "Plinth day" } } };
    INTERRUPT = gate("wayflow-form-c", schema);
    SURFACES = { [surfaceId("wayflow-form-c")]: formFrames("wayflow-form-c", FORM_SCHEMA) };
    await mount();
    await waitFor(() => expect(document.getElementById("field-when")).not.toBeNull());
    expect(surfaceRegion()).toBeNull();
  });
});
