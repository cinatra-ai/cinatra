// @vitest-environment jsdom
// THE IDEA STEP WAITS FOR A PICK ON THE RUN PAGE (cinatra#3035): `specs/app-artifact-review.html`
// I.1, "the Continue stays unavailable until a row is picked".
import React from "react";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, waitFor } from "@testing-library/react";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  translateChoiceStepToA2Ui,
  type ChoiceStepDeclaration,
} from "@cinatra-ai/agent-ui-protocol/choice-translator";
import { a2uiGateSurfaceId, readA2UiFrame } from "@cinatra-ai/agent-ui-protocol";

import { ensureDefaultFieldRenderersRegistered, registerFieldRendererBindings } from "../register-default-renderers";
import { SCHEMA_FIELD_FALLBACK_RENDERER_ID } from "../agent-builder-ids";
import {
  FIELD_RENDERER_PROPS_API_VERSION,
  __resetFieldRendererComponentMapForTests,
  __setFieldRendererComponentMapForTests,
} from "../field-renderer-components";
import { OrchestratorStepperPanel } from "../orchestrator-stepper-panel";
import { fieldRendererRegistry } from "../field-renderer-registry";

const stream = vi.hoisted(() => ({ interruptContext: null as unknown, surfaces: undefined as Record<string, unknown> | undefined }));
const gateSend = vi.hoisted(() => ({ approveReviewTask: vi.fn(async (..._args: unknown[]) => ({ ok: true })) }));
vi.mock("lucide-react", () => {
  const StubIcon: React.FC = () => null;
  return new Proxy({} as Record<string, React.FC>, {
    get: (_target, prop) => (prop === "__esModule" ? true : prop === "then" || typeof prop === "symbol" ? undefined : StubIcon),
    has: () => true,
    ownKeys: () => ["AlertCircle", "ArrowRight", "Check", "Info", "Loader2", "Pause", "X", "default"],
    getOwnPropertyDescriptor: () => ({ enumerable: true, configurable: true, value: StubIcon }),
  });
});
vi.mock("@/lib/cinatra-toast", () => ({ toast: { success: vi.fn(), error: vi.fn(), info: vi.fn() } }));
vi.mock("next/navigation", () => ({
  useRouter: () => ({ push: vi.fn(), replace: vi.fn(), refresh: vi.fn() }),
  usePathname: () => "/agents/cinatra-ai/blog-pipeline-agent/run-3035",
}));
const ok = vi.hoisted(() => async () => ({ ok: true }));
vi.mock("../orchestrator-actions", () => ({ cancelOrchestratorAction: vi.fn(ok), resumeStoppedOrchestratorAction: vi.fn(ok) }));
vi.mock("../run-actions", () => ({
  startDevChildPreviewRun: vi.fn(async () => ({ ok: false })),
  buildSubmissionMapByStepIndex: vi.fn(async () => []),
  createAndTriggerRun: vi.fn(async () => ({ ok: true, runId: "run-next" })),
  readRunOutputEvidence: vi.fn(async () => ({ ok: true, outputs: [], hasTranscript: false, hasStepResults: false })),
}));
vi.mock("../run-recommendation-actions", () => ({
  getRunRecommendationHoldStateAction: vi.fn(async () => ({ state: "none" })),
  confirmRunRecommendationAction: vi.fn(ok),
  skipRunRecommendationAction: vi.fn(ok),
}));
vi.mock("../run-name-actions", () => ({ ensureOrCheckRunNameAction: vi.fn(async () => ({ ok: true, title: "Run 1" })) }));
vi.mock("../hitl-actions", () => ({ approveReviewTask: (...args: unknown[]) => gateSend.approveReviewTask(...args) }));
vi.mock("../use-runtime-field-renderer-bindings", () => ({ useRuntimeFieldRendererBindings: () => ({ bindings: {}, loading: false }) }));
vi.mock("../use-ag-ui-run-stream", () => ({
  useAgUiRunStream: (_runId: string, opts: { initialStatus?: string }) => ({
    status: opts?.initialStatus ?? "pending_approval", interruptContext: stream.interruptContext, messages: [],
    streamedText: "", presentationHint: null, dataPartFrames: [], isLive: true, error: null,
    a2uiSurfaces: stream.surfaces,
  }),
}));

const IDEA_RENDERER_ID = "@cinatra-ai/blog-pipeline-agent:idea-selection";
type PanelProps = import("../orchestrator-stepper-panel").OrchestratorStepperPanelProps;

const SPINE: PanelProps["stepperSteps"] = [
  { index: 1, stepNumber: 1, label: "Select blog idea", xRenderer: IDEA_RENDERER_ID },
  { index: 2, stepNumber: 2, label: "Review blog draft", xRenderer: "@cinatra-ai/blog-pipeline-agent:draft-review" },
];

const IDEAS = [
  { artifactId: "idea-a", representationRevisionId: "rev-a", title: "Build an Audit Trail for Every AI Agent Run", text: "Build an Audit Trail for Every AI Agent Run\n\nWhat a run should keep." },
  { artifactId: "idea-b", representationRevisionId: "rev-b", title: "Why Reviews Belong Inside the Run", text: "Why Reviews Belong Inside the Run\n\nOne page per gate." },
];

/** The idea step, a mid-run gate drawn by the kind the default registration binds. */
const IDEA_GATE = {
  xRenderer: IDEA_RENDERER_ID,
  schema: {
    type: "object",
    "x-renderer": IDEA_RENDERER_ID,
    properties: { selectedIdeaJson: { type: "string", title: "Selected idea (JSON)" } },
  },
  values: { stepNumber: 1, ideas: IDEAS },
  reviewTaskId: "gate-idea-3035",
};

/** A mid-run gate of a kind that declares no hold: the schema-field floor over a text field. */
const HOLD_FREE_GATE = {
  xRenderer: "@cinatra-ai/hold-free-agent:review",
  schema: { type: "object", properties: { subject: { type: "string", title: "Subject" } } },
  values: { stepNumber: 1 },
  reviewTaskId: "gate-hold-free-3035",
};

function panelProps(overrides: Partial<PanelProps> = {}): PanelProps {
  return {
    runId: "run-3035", initialStatus: "pending_approval", initialError: null, agUiEnabled: false as boolean | null,
    agentPackageName: "@cinatra-ai/blog-pipeline-agent", inputParams: {}, stepperSteps: SPINE, agentId: "cinatra-ai/blog-pipeline-agent",
    lgThreadId: null, templateId: "tmpl-3035", templateName: "Blog Pipeline Agent", ...overrides,
  };
}

function continueButtons(): HTMLButtonElement[] {
  return Array.from(document.querySelectorAll<HTMLButtonElement>("button")).filter((b) =>
    /^continu/i.test((b.textContent ?? "").trim()),
  );
}

beforeEach(() => {
  ensureDefaultFieldRenderersRegistered();
  stream.interruptContext = null;
  stream.surfaces = undefined;
  const body = JSON.stringify({ reviewGate: { ref: null, awaiting: false } });
  vi.stubGlobal("fetch", vi.fn(async () => new Response(body, { status: 200, headers: { "Content-Type": "application/json" } })));
});

afterEach(() => {
  cleanup();
  stream.interruptContext = null;
  stream.surfaces = undefined;
  vi.unstubAllGlobals();
  vi.clearAllMocks();
  vi.useRealTimers();
});

// New test files restore what they mock, so the package's full run stays green.
afterAll(() => {
  vi.restoreAllMocks();
  vi.resetModules();
});

describe("the run page's idea step opens with nothing picked and its Continue unavailable", () => {
  it("U0: a mid-run gate of a kind that declares no hold keeps its Continue enabled with nothing typed", async () => {
    // Mid-run by its binding's declared output translator (cinatra#5444); the
    // entry declares only that, so the schema-field floor still draws the field.
    fieldRendererRegistry.register({
      id: HOLD_FREE_GATE.xRenderer,
      priority: 0,
      condition: () => false,
      renderer: () => null,
      a2uiTranslator: "drafts-output",
    });
    stream.interruptContext = { ...HOLD_FREE_GATE };
    render(<OrchestratorStepperPanel {...panelProps()} />);
    await waitFor(() => expect(continueButtons().length).toBeGreaterThan(0));

    for (const button of continueButtons()) {
      expect(button.disabled).toBe(false);
    }
  });
});

/*
 * THE FLOOR REPORT BELONGS TO ONE GATE (cinatra#3035, review 3 of #4429). The approval
 * card stays mounted across gates and keeps the report of the renderer it mounts above
 * the renderer's per-gate key. A gate A whose component failed to load settled on the
 * floor; gate B of the same binding, still loading, must draw its Continue held from its
 * first committed frame. The frames are read in the commit itself (the Profiler's
 * onRender runs before the commit's passive effects).
 */
describe("the run page's floor report belongs to the gate whose renderer made it", () => {
  const FLOOR_ID = "@example/ideas:stepper-gate-hold";
  let loadFloorComponent: () => Promise<unknown> = () => new Promise(() => {});
  let errorSpy: { mockRestore: () => void } | null = null;

  afterEach(() => {
    __resetFieldRendererComponentMapForTests();
    loadFloorComponent = () => new Promise(() => {});
    errorSpy?.mockRestore();
    errorSpy = null;
  });

  function floorGate(reviewTaskId: string) {
    return {
      ...IDEA_GATE,
      xRenderer: FLOOR_ID,
      schema: { ...IDEA_GATE.schema, "x-renderer": FLOOR_ID },
      reviewTaskId,
    };
  }

  /** The card's own Continue is drawn after the renderer, so it is the last one. */
  function cardContinue(): HTMLButtonElement | null {
    return continueButtons().at(-1) ?? null;
  }

  it("U4: after gate A settled on the floor, gate B of the same binding draws its Continue held in every frame while it loads", async () => {
    errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    __setFieldRendererComponentMapForTests({
      [FLOOR_ID]: {
        resolution: "guardedOptional",
        packageName: "@example/ideas",
        propsApiVersion: FIELD_RENDERER_PROPS_API_VERSION,
        load: () => loadFloorComponent(),
      },
    });
    registerFieldRendererBindings([{ id: FLOOR_ID, kind: "blog-idea-selection", priority: 80, midRunHitl: true }]);
    loadFloorComponent = () => Promise.reject(new Error("chunk unavailable"));

    const heldInFrame: boolean[] = [];
    let recording = false;
    const onRender = () => {
      if (!recording) return;
      const button = cardContinue();
      if (button) heldInFrame.push(button.disabled);
    };
    const panel = () => (
      <React.Profiler id="orchestrator-stepper-panel" onRender={onRender}>
        <OrchestratorStepperPanel {...panelProps()} />
      </React.Profiler>
    );
    stream.interruptContext = floorGate("gate-floor-3035-a");
    const { rerender } = render(panel());
    await waitFor(() => expect(cardContinue()).not.toBeNull());
    // Gate A settled on its floor: the floor commits no pick, so its Continue is not held.
    await waitFor(() => expect(cardContinue()!.disabled).toBe(false));

    loadFloorComponent = () => new Promise(() => {});
    stream.interruptContext = floorGate("gate-floor-3035-b");
    recording = true;
    rerender(panel());
    await act(async () => {
      await new Promise((r) => setTimeout(r, 20));
    });
    expect(heldInFrame.length).toBeGreaterThan(0);
    // Held in every committed frame of gate B, the first one included.
    expect(heldInFrame).not.toContain(false);
    expect(cardContinue()!.disabled).toBe(true);
  });
});

/*
 * THE PINNED PIPELINE'S IDEA STEP ON THE RUN PAGE (cinatra#3035, cinatra-ai/blog-pipeline-agent#97).
 * The idea step is a one-pick choice that Cinatra draws. Its declaration is read from the pinned
 * flow; the run page draws the surface the run published for the paused step with exactly one
 * Continue: unavailable with zero picks, available after one.
 */
describe("the run page's idea step, as the pinned pipeline declares it", () => {
  const PACK = join(__dirname, "..", "..", "..", "..", "extensions", "cinatra-ai", "blog-pipeline-agent");
  const oas = JSON.parse(readFileSync(join(PACK, "cinatra", "oas.json"), "utf8")) as {
    $referenced_components?: Record<string, { metadata?: { cinatra?: { choice?: ChoiceStepDeclaration } } }>;
  };
  const declaration = oas.$referenced_components?.idea_selection_gate?.metadata?.cinatra?.choice as ChoiceStepDeclaration;
  const TASK = "wayflow-task-idea-3035";
  const ROWS = IDEAS.map((idea, i) => ({ id: `idea-${i}`, title: idea.title, detail: "One line of the idea" }));

  it("zero picks: the one Continue is disabled; one press on a row makes it available", async () => {
    expect(declaration).toMatchObject({ rowsFrom: "ideas", selection: "one", minSelected: 1 });
    const surfaceId = a2uiGateSurfaceId("run-3035", TASK);
    stream.surfaces = {
      [surfaceId]: translateChoiceStepToA2Ui(surfaceId, { declaration, rows: ROWS }).map((m) => readA2UiFrame(m, "run-3035")),
    };
    stream.interruptContext = {
      schema: { type: "object", properties: {} },
      xRenderer: SCHEMA_FIELD_FALLBACK_RENDERER_ID,
      values: { stepNumber: 1 },
      reviewTaskId: TASK,
    };
    render(<OrchestratorStepperPanel {...panelProps()} />);
    const region = () => document.querySelector<HTMLElement>("[data-a2ui-gate-surface]");
    await waitFor(() => expect(region()?.querySelectorAll('[role="radio"]').length ?? 0).toBe(2));
    expect(region()!.querySelectorAll('[role="radio"][aria-checked="true"]')).toHaveLength(0);
    expect(continueButtons()).toHaveLength(1);
    expect(continueButtons()[0]!.disabled).toBe(true);

    const label = Array.from(region()!.querySelectorAll("label")).find((l) => l.textContent?.includes(IDEAS[1]!.title))!;
    expect(label).toBeDefined();
    fireEvent.click(document.getElementById(label.htmlFor) ?? label.querySelector("[role='radio']")!);
    await waitFor(() => expect(continueButtons()[0]!.disabled).toBe(false));
    expect(region()!.querySelectorAll('[role="radio"][aria-checked="true"]')).toHaveLength(1);
  });
});
