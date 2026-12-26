// @vitest-environment jsdom
// THE IDEA STEP WAITS FOR A PICK IN THE CONVERSATION TOO (cinatra#3035): the conversation hosts the
// run page's card (`specs/app-artifact-review.html` I.3), so its Continue holds as on the run page.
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

vi.mock("@cinatra-ai/sdk-ui", () => ({
  LoadingSpinner: () => null,
  // The real PromptField pulls in browser-only deps jsdom can't load.
  PromptField: ({ placeholder }: { placeholder?: string }) => (
    <div data-testid="field-assist-prompt-stub">{placeholder}</div>
  ),
}));
vi.mock("sonner", () => ({ toast: { error: vi.fn(), success: vi.fn() } }));
// Every named icon import resolves to a null-render stub (the sibling panel tests' Proxy).
vi.mock("lucide-react", () => {
  const StubIcon = () => null;
  return new Proxy({} as Record<string, () => null>, {
    get: (_t, prop) => (prop === "__esModule" ? true : prop === "then" || typeof prop === "symbol" ? undefined : StubIcon),
    has: () => true,
    ownKeys: () => ["ArrowRight", "Check", "CheckCircle2", "ChevronDown", "Circle", "CircleDot", "ClipboardList", "ExternalLink", "Loader2", "XCircle", "default"],
    getOwnPropertyDescriptor: () => ({ enumerable: true, configurable: true, value: StubIcon }),
  });
});

const gateSend = vi.hoisted(() => ({ approveReviewTask: vi.fn(async (..._args: unknown[]) => ({ ok: true })) }));
vi.mock("../hitl-actions", () => ({
  approveReviewTask: (...args: unknown[]) => gateSend.approveReviewTask(...args),
  rejectReviewTask: vi.fn(async () => undefined),
}));
vi.mock("../a2a-actions", () => ({ getAgentBuilderTask: vi.fn(async () => null) }));
vi.mock("../server-actions", () => ({
  getFieldRendererContextForAgentBuilderAction: vi.fn(async () => ({ connectedApps: [], gmailAliases: [], runId: "run-1" })),
  getAuditAvailabilityAction: vi.fn(async () => ({ visible: false, promptCount: 0, skillCount: 0 })),
  getSkillsForAgentAction: vi.fn(async () => []),
  getRuntimeFieldRendererBindingsAction: vi.fn(async () => []),
}));
vi.mock("../agent-ui-override-registry", () => ({ agentUIOverrideRegistry: { resolve: () => null } }));

const IDEA_RENDERER_ID = "@cinatra-ai/blog-pipeline-agent:idea-selection";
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

const stream = vi.hoisted(() => ({ current: null as unknown }));
vi.mock("../use-ag-ui-run-stream", () => ({
  useAgUiRunStream: () => stream.current,
}));

function ideaStream(reviewTaskId = IDEA_GATE.reviewTaskId) {
  return { status: "pending_approval", error: null, presentationHint: null, isLive: true, interruptContext: { ...IDEA_GATE, reviewTaskId }, streamedText: "" };
}

beforeEach(() => {
  ensureDefaultFieldRenderersRegistered();
  stream.current = null;
});

afterEach(() => {
  cleanup();
  stream.current = null;
  vi.clearAllMocks();
});
// New test files restore what they mock.
afterAll(() => {
  vi.restoreAllMocks();
  vi.resetModules();
});

/*
 * THE FLOOR REPORT BELONGS TO ONE GATE (cinatra#3035, review 3 of #4429). The panel keeps
 * the report of the renderer it mounts above the renderer's per-gate key. A gate A whose
 * component failed to load settled on the floor; gate B of the same binding, still
 * loading, must draw its Continue held from its first committed frame. The frames are
 * read in the commit itself (the Profiler's onRender runs before the commit's passive
 * effects), so a hold corrected only by an effect after the paint is seen.
 */
describe("the conversation card's floor report belongs to the gate whose renderer made it", () => {
  const FLOOR_ID = "@example/ideas:panel-gate-hold";
  let loadFloorComponent: () => Promise<unknown> = () => new Promise(() => {});
  let errorSpy: { mockRestore: () => void } | null = null;

  afterEach(() => {
    __resetFieldRendererComponentMapForTests();
    loadFloorComponent = () => new Promise(() => {});
    errorSpy?.mockRestore();
    errorSpy = null;
  });

  function floorStream(reviewTaskId: string) {
    return {
      ...ideaStream(reviewTaskId),
      interruptContext: {
        ...IDEA_GATE,
        xRenderer: FLOOR_ID,
        schema: { ...IDEA_GATE.schema, "x-renderer": FLOOR_ID },
        reviewTaskId,
      },
    };
  }

  function panelContinue(): HTMLButtonElement | null {
    return document.querySelector<HTMLButtonElement>('[data-action="submit-hitl-screen"]');
  }

  it("C4: after gate A settled on the floor, gate B of the same binding draws its Continue held in every frame while it loads", async () => {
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
      const button = panelContinue();
      if (button) heldInFrame.push(button.disabled);
    };
    const { AgenticRunPanel } = await import("../agentic-run-panel");
    const panel = () => (
      <React.Profiler id="agentic-run-panel" onRender={onRender}>
        <AgenticRunPanel runId="run-3035" initialStatus="pending_approval" initialError={null} initialMessages={[]} agUiEnabled={true} />
      </React.Profiler>
    );
    stream.current = floorStream("gate-floor-3035-a");
    const { rerender } = render(panel());
    await waitFor(() => expect(panelContinue()).not.toBeNull());
    // Gate A settled on its floor: the floor commits no pick, so its Continue is not held.
    await waitFor(() => expect(panelContinue()!.disabled).toBe(false));

    loadFloorComponent = () => new Promise(() => {});
    stream.current = floorStream("gate-floor-3035-b");
    recording = true;
    rerender(panel());
    await act(async () => {
      await new Promise((r) => setTimeout(r, 20));
    });
    expect(heldInFrame.length).toBeGreaterThan(0);
    // Held in every committed frame of gate B, the first one included.
    expect(heldInFrame).not.toContain(false);
    expect(panelContinue()!.disabled).toBe(true);
  });
});

/*
 * THE PINNED PIPELINE'S IDEA STEP IS A ONE-PICK CHOICE THAT CINATRA DRAWS (cinatra#3035,
 * cinatra-ai/blog-pipeline-agent#97). The declaration is read from the pinned flow, so a flow
 * that stopped asking for one pick fails here. The conversation card draws the surface the
 * run published for the paused step, with core's one Continue: unavailable with zero picks,
 * available after one.
 */
describe("the conversation card's idea step, as the pinned pipeline declares it", () => {
  const PACK = join(__dirname, "..", "..", "..", "..", "extensions", "cinatra-ai", "blog-pipeline-agent");
  const oas = JSON.parse(readFileSync(join(PACK, "cinatra", "oas.json"), "utf8")) as {
    $referenced_components?: Record<string, { metadata?: { cinatra?: { choice?: ChoiceStepDeclaration } } }>;
  };
  const declaration = oas.$referenced_components?.idea_selection_gate?.metadata?.cinatra?.choice as ChoiceStepDeclaration;
  const RUN = "run-idea-3035";
  const TASK = "wayflow-task-idea-3035";
  const SURFACE_ID = a2uiGateSurfaceId(RUN, TASK);
  const ROWS = [
    { id: "idea-0", title: IDEAS[0]!.title, detail: "What a run should keep." },
    { id: "idea-1", title: IDEAS[1]!.title, detail: "One page per gate." },
  ];

  it("the pinned flow declares one pick, at least one", () => {
    expect(declaration).toMatchObject({ rowsFrom: "ideas", selection: "one", minSelected: 1 });
  });

  it("zero picks: the one Continue is disabled; one press on a row makes it available", async () => {
    const frames = translateChoiceStepToA2Ui(SURFACE_ID, { declaration, rows: ROWS }).map((m) => readA2UiFrame(m, RUN));
    stream.current = {
      status: "pending_approval", error: null, presentationHint: null, isLive: true, streamedText: "", dataPartFrames: [],
      interruptContext: { reviewTaskId: TASK, xRenderer: SCHEMA_FIELD_FALLBACK_RENDERER_ID, schema: { type: "object" }, values: { stepNumber: 1 } },
      a2uiSurfaces: { [SURFACE_ID]: frames },
    };
    const { AgenticRunPanel } = await import("../agentic-run-panel");
    render(<AgenticRunPanel runId={RUN} initialStatus="pending_approval" initialError={null} initialMessages={[]} agUiEnabled={true} />);
    const region = () => document.querySelector<HTMLElement>("[data-a2ui-gate-surface]");
    await waitFor(() => expect(region()?.querySelectorAll('[role="radio"]').length ?? 0).toBe(2));
    const continues = () => Array.from(region()!.querySelectorAll<HTMLButtonElement>('[data-action="submit-hitl-screen"]'));
    expect(region()!.querySelectorAll('[role="radio"][aria-checked="true"]')).toHaveLength(0);
    expect(continues()).toHaveLength(1);
    expect(continues()[0]!.disabled).toBe(true);

    const label = Array.from(region()!.querySelectorAll("label")).find((l) => l.textContent?.includes(IDEAS[1]!.title))!;
    expect(label).toBeDefined();
    fireEvent.click(document.getElementById(label.htmlFor) ?? label.querySelector("[role='radio']")!);
    await waitFor(() => expect(continues()[0]!.disabled).toBe(false));
    expect(region()!.querySelectorAll('[role="radio"][aria-checked="true"]')).toHaveLength(1);
  });
});
