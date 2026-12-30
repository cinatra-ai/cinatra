// @vitest-environment jsdom
/**
 * cinatra#6267 - A FLOW AGENT'S CHOICE STEP IS DRAWN ON ITS RUN PAGE.
 *
 * A flow agent's run page mounts the orchestrator stepper. A paused step that
 * declares a choice publishes its A2UI choice surface on the run's stream
 * (cinatra#5666), and the stepper drew no part of it: the person could not pick
 * a row. Pinned here: the stepper draws the surface the run published for the
 * paused step through the shared mount, with exactly one Continue, and the
 * picked rows reach the run as the step's approval. A step with no surface
 * keeps its own screen.
 *
 * Harness mirrors orchestrator-stepper-panel-next-input-gate-4244.test.tsx; the
 * flow, its step and its rows are made up.
 */
import React from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, waitFor } from "@testing-library/react";
import { translateChoiceGateToA2Ui } from "@cinatra-ai/agent-ui-protocol/choice-translator";
import { a2uiGateSurfaceId, readA2UiFrame } from "@cinatra-ai/agent-ui-protocol";

import { SCHEMA_FIELD_FALLBACK_RENDERER_ID } from "../agent-builder-ids";
import { ensureDefaultFieldRenderersRegistered } from "../register-default-renderers";
import { fieldRendererRegistry } from "../field-renderer-registry";

vi.mock("lucide-react", () => {
  const StubIcon: React.FC = () => null;
  return new Proxy({} as Record<string, React.FC>, {
    get: (_target, prop) => {
      if (prop === "__esModule") return true;
      if (prop === "then") return undefined;
      if (typeof prop === "symbol") return undefined;
      return StubIcon;
    },
    has: () => true,
    ownKeys: () => ["AlertCircle", "ArrowRight", "Check", "CheckIcon", "Info", "Loader2", "Pause", "X", "default"],
    getOwnPropertyDescriptor: () => ({ enumerable: true, configurable: true, value: StubIcon }),
  });
});

vi.mock("@/lib/cinatra-toast", () => ({
  toast: { success: vi.fn(), error: vi.fn(), info: vi.fn() },
}));

vi.mock("next/navigation", () => ({
  useRouter: () => ({ push: vi.fn(), replace: vi.fn(), refresh: vi.fn() }),
}));

vi.mock("../orchestrator-actions", () => ({
  cancelOrchestratorAction: vi.fn(async () => ({ ok: true })),
  resumeStoppedOrchestratorAction: vi.fn(async () => ({ ok: true })),
}));

vi.mock("../run-actions", () => ({
  startDevChildPreviewRun: vi.fn(async () => ({ ok: false })),
  buildSubmissionMapByStepIndex: vi.fn(async () => []),
  createAndTriggerRun: vi.fn(async () => ({ ok: true, runId: "run-next" })),
  readRunOutputEvidence: vi.fn(async () => ({
    ok: true,
    outputs: [],
    hasTranscript: false,
    hasStepResults: false,
  })),
}));

vi.mock("../run-recommendation-actions", () => ({
  getRunRecommendationHoldStateAction: vi.fn(async () => ({ state: "none" })),
  decideRunRecommendationAction: vi.fn(async () => ({ ok: true })),
}));

vi.mock("../run-name-actions", () => ({
  ensureOrCheckRunNameAction: vi.fn(async () => ({ ok: true, title: "Run 1" })),
}));

const hitlActions = vi.hoisted(() => ({
  approveReviewTask: vi.fn(async (..._args: unknown[]) => ({ ok: true as const })),
  readListAgain: vi.fn(async () => ({ ok: false })),
}));
vi.mock("../hitl-actions", () => hitlActions);

vi.mock("../use-runtime-field-renderer-bindings", () => ({
  useRuntimeFieldRendererBindings: () => ({ bindings: {}, loading: false }),
}));

/** What the mocked stream hands the panel; set in each test. */
const stream = vi.hoisted(() => ({
  interrupt: null as Record<string, unknown> | null,
  surfaces: undefined as Record<string, unknown> | undefined,
}));

vi.mock("../use-ag-ui-run-stream", () => ({
  useAgUiRunStream: (_runId: string, opts: { initialStatus?: string }) => ({
    status: opts?.initialStatus ?? "pending_approval",
    interruptContext: stream.interrupt,
    messages: [],
    streamedText: "",
    presentationHint: null,
    dataPartFrames: [],
    isLive: true,
    error: null,
    a2uiSurfaces: stream.surfaces,
  }),
}));

type PanelProps = import("../orchestrator-stepper-panel").OrchestratorStepperPanelProps;

let runId = "";
let reviewTaskId = "";

function baseProps(): PanelProps {
  return {
    runId,
    initialStatus: "pending_approval",
    initialError: null,
    agUiEnabled: true as boolean | null,
    agentPackageName: "@example/quill-flow-agent",
    inputParams: {},
    stepperSteps: [{ index: 1, stepNumber: 0, label: "Pick quills", xRenderer: SCHEMA_FIELD_FALLBACK_RENDERER_ID }],
    agentId: "example/quill-flow-agent",
    lgThreadId: null,
    templateId: "tmpl-6267",
    templateName: "Quill Flow Agent",
  };
}

function pausedStep(): Record<string, unknown> {
  return {
    schema: { type: "object", properties: {} },
    xRenderer: SCHEMA_FIELD_FALLBACK_RENDERER_ID,
    values: { stepNumber: 1 },
    reviewTaskId,
  };
}

/** The choice surface the run published for the paused step, as the stream keeps it. */
function publishedChoiceSurface(empty = false): Record<string, unknown> {
  const surfaceId = a2uiGateSurfaceId(runId, reviewTaskId);
  const frames = translateChoiceGateToA2Ui({
    surfaceId,
    question: "Which quills?",
    retryValue: empty ? "read again" : undefined,
    rows: empty ? [] : [
      { id: "row-a", title: "Quill one" },
      { id: "row-b", title: "Quill two" },
    ],
    selection: "one",
    minSelected: 1,
    emptyText: "Nothing to pick yet.",
    read: "ok",
    submitAction: { name: "submit", label: "Continue" },
  }).map((m) => readA2UiFrame(m, runId));
  return { [surfaceId]: frames };
}

function surfaceRegion(): HTMLElement | null {
  return document.querySelector<HTMLElement>("[data-a2ui-gate-surface]");
}

function continues(): HTMLButtonElement[] {
  return Array.from(document.querySelectorAll<HTMLButtonElement>("button")).filter((b) =>
    /Continue|Continuing/.test(b.textContent ?? ""),
  );
}

async function mount() {
  const { OrchestratorStepperPanel } = await import("../orchestrator-stepper-panel");
  render(<OrchestratorStepperPanel {...baseProps()} />);
}

beforeEach(() => {
  vi.stubGlobal("fetch", vi.fn(async () => ({ ok: false, status: 503, json: async () => ({}) })));
  ensureDefaultFieldRenderersRegistered();
  runId = "run-6267";
  reviewTaskId = "wayflow-task-quills";
  stream.interrupt = pausedStep();
  stream.surfaces = undefined;
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  stream.interrupt = null;
  stream.surfaces = undefined;
  vi.clearAllMocks();
  fieldRendererRegistry.clear();
});

describe("OrchestratorStepperPanel - a paused step's choice surface (cinatra#6267)", () => {
  it("draws the published choice surface for the paused step, and the pick reaches the run", async () => {
    stream.surfaces = publishedChoiceSurface();
    await mount();
    await waitFor(() => expect(surfaceRegion()?.querySelectorAll('[role="radio"]').length).toBe(2));
    expect(surfaceRegion()!.textContent).toContain("Which quills?");
    expect(document.body.textContent).not.toContain("no renderer configured");
    expect(continues()).toHaveLength(1);
    expect(continues()[0]!.disabled).toBe(true);

    const control = Array.from(surfaceRegion()!.querySelectorAll<HTMLElement>("[aria-labelledby]")).find(
      (c) => document.getElementById(c.getAttribute("aria-labelledby")!)?.textContent === "Quill two",
    )!;
    fireEvent.click(control);
    await waitFor(() => expect(continues()[0]!.disabled).toBe(false));
    fireEvent.click(continues()[0]!);

    await waitFor(() => expect(hitlActions.approveReviewTask).toHaveBeenCalledTimes(1));
    const [sentTaskId, payload] = hitlActions.approveReviewTask.mock.calls[0]!;
    expect(sentTaskId).toBe(reviewTaskId);
    const sent = payload as Record<string, unknown>;
    expect(sent.approved).toBe(true);
    expect(sent.selected).toEqual([{ id: "row-b", title: "Quill two" }]);
  });

  it("reads an empty list on opening and keeps the same empty message when refused", async () => {
    stream.surfaces = publishedChoiceSurface(true);
    await mount();
    await waitFor(() => expect(hitlActions.readListAgain).toHaveBeenCalledExactlyOnceWith(reviewTaskId));
    expect(surfaceRegion()?.textContent).toBe("Which quills?Nothing to pick yet.Continue");
    expect(continues()).toHaveLength(1);
  });

  // red-first-pin: a read that is accepted shows the wait
  it("a read that is accepted shows the wait, and then the next question", async () => {
    hitlActions.readListAgain.mockResolvedValueOnce({ ok: true });
    stream.surfaces = publishedChoiceSurface(true);
    const { OrchestratorStepperPanel } = await import("../orchestrator-stepper-panel");
    const view = render(<OrchestratorStepperPanel {...baseProps()} />);
    await waitFor(() => expect(surfaceRegion()).toBeNull());
    expect(continues()).toHaveLength(0);
    expect(document.body.textContent).toContain("Processing response");

    reviewTaskId = "wayflow-task-quills-2";
    stream.interrupt = pausedStep();
    stream.surfaces = publishedChoiceSurface();
    view.rerender(<OrchestratorStepperPanel {...baseProps()} />);
    await waitFor(() => expect(surfaceRegion()?.querySelectorAll('[role="radio"]').length).toBe(2));
    expect(continues()).toHaveLength(1);
  });

  it("a paused step with no published surface keeps its own screen", async () => {
    await mount();
    await waitFor(() => expect(continues()).toHaveLength(1));
    expect(surfaceRegion()).toBeNull();
  });
});
