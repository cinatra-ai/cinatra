// @vitest-environment jsdom
// THE RUN PANEL DRAWS NO STEP SURFACE FOR A LIFECYCLE PAUSE (cinatra#5941).
//
// A surface of step data fills only the body of the agent input card. The run
// panel chooses what a pause shows in one order: a parked publish decision
// draws core's publish card, a review hand-off draws core's review card (or
// nothing here), and only then may the shared mount draw a step's surface. A
// choice surface standing at the pause's surface id does not change that order.
//
// The two controls pin what the panel draws for an agent's own choice step: a
// step that names a renderer of the context selector's kind is still drawn as
// its choice, and a choice pause as the run stores it today is drawn and
// answered. Both send the pick as `selected`.
//
// The real `AgenticRunPanel` renders for a made-up run; only its server
// actions and the run stream are replaced.
import React from "react";
import { act, cleanup, fireEvent, render, waitFor } from "@testing-library/react";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { translateChoiceGateToA2Ui, type ChoiceGateInput } from "@cinatra-ai/agent-ui-protocol/choice-translator";
import { readA2UiFrame } from "@cinatra-ai/agent-ui-protocol";

import { ensureDefaultFieldRenderersRegistered } from "../register-default-renderers";
import { noteFieldRendererBindingKinds } from "../field-renderer-registry";
import { ARTIFACT_REVIEW_REDIRECT_RENDERER_ID, SCHEMA_FIELD_FALLBACK_RENDERER_ID } from "../agent-builder-ids";

vi.mock("@cinatra-ai/sdk-ui", () => ({
  LoadingSpinner: () => null,
  PromptField: ({ placeholder }: { placeholder?: string }) => <div>{placeholder}</div>,
}));
vi.mock("sonner", () => ({ toast: { error: vi.fn(), success: vi.fn() } }));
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
  getFieldRendererContextForAgentBuilderAction: vi.fn(async () => ({ connectedApps: [], gmailAliases: [], runId: "run-made-up-5941" })),
  getAuditAvailabilityAction: vi.fn(async () => ({ visible: false, promptCount: 0, skillCount: 0 })),
  getSkillsForAgentAction: vi.fn(async () => []),
  getRuntimeFieldRendererBindingsAction: vi.fn(async () => []),
}));
vi.mock("../agent-ui-override-registry", () => ({ agentUIOverrideRegistry: { resolve: () => null } }));

// The run's publish decision record, as the server action reads it.
const publishState = vi.hoisted(() => vi.fn(async (_input: { runId: string }): Promise<unknown> => ({ state: "none" })));
vi.mock("../publish-decision-card-actions", () => ({
  getPublishDecisionCardStateAction: (input: { runId: string }) => publishState(input),
  decidePublishDecisionCardAction: vi.fn(),
}));

const stream = vi.hoisted(() => ({ current: null as unknown }));
vi.mock("../use-ag-ui-run-stream", () => ({ useAgUiRunStream: () => stream.current }));

const RUN = "run-made-up-5941";
const ROWS = [
  { id: "row-a", title: "Quill one" },
  { id: "row-b", title: "Quill two" },
];
// A renderer of an agent's own step whose binding declares the context
// selector's kind (a made-up package).
const CONTEXT_KIND_RENDERER = "@example-org/made-up-agent:context-selector";

/** The frames of a step's choice surface at the pause's surface id, as the run stream hook keeps them. */
function choiceFrames(reviewTaskId: string) {
  const input: ChoiceGateInput = {
    surfaceId: `${RUN}:hitl:${reviewTaskId}`,
    question: "Which quill?",
    rows: ROWS,
    selection: "one",
    minSelected: 1,
    emptyText: "Nothing to pick yet.",
    read: "ok",
    submitAction: { name: "submit", label: "Continue" },
  };
  return translateChoiceGateToA2Ui(input).map((m) => readA2UiFrame(m, RUN));
}

/** The run stream at a pause: its stored interrupt, and a choice surface at its surface id. */
function pausedStream(pause: { reviewTaskId: string; xRenderer: string; schema: Record<string, unknown>; values: Record<string, unknown> }) {
  return {
    status: "pending_approval",
    error: null,
    presentationHint: null,
    isLive: true,
    streamedText: "",
    dataPartFrames: [],
    interruptContext: pause,
    a2uiSurfaces: { [`${RUN}:hitl:${pause.reviewTaskId}`]: choiceFrames(pause.reviewTaskId) },
  };
}

const surfaceRegion = () => document.querySelector<HTMLElement>("[data-a2ui-gate-surface]");

async function flush() {
  await act(async () => {
    await Promise.resolve();
    await new Promise((r) => setTimeout(r, 0));
    await Promise.resolve();
  });
}

async function mountPanel() {
  const { AgenticRunPanel } = await import("../agentic-run-panel");
  const mounted = render(<AgenticRunPanel runId={RUN} initialStatus="pending_approval" initialError={null} initialMessages={[]} agUiEnabled={true} />);
  await flush();
  await waitFor(() => expect(document.querySelector("[data-run-progress-panel]")).not.toBeNull());
  return mounted;
}

/** Picks the row titled `title` on the drawn surface, presses its Continue, and returns what the panel sent. */
async function pickAndContinue(title: string) {
  await waitFor(() => expect(surfaceRegion()?.querySelectorAll('[role="radio"]').length).toBe(ROWS.length));
  // The row's control, by the title element that names it (the row is the label that wraps it).
  const control = Array.from(surfaceRegion()!.querySelectorAll<HTMLElement>('[role="radio"]')).find(
    (c) => document.getElementById(c.getAttribute("aria-labelledby") ?? "")?.textContent === title,
  );
  expect(control, `a control named ${title}`).toBeDefined();
  fireEvent.click(control!);
  const button = surfaceRegion()!.querySelector<HTMLButtonElement>("button:not([role])")!;
  expect(button.textContent).toBe("Continue");
  await waitFor(() => expect(button.disabled).toBe(false));
  fireEvent.click(button);
  await waitFor(() => expect(gateSend.approveReviewTask).toHaveBeenCalledTimes(1));
  const [reviewTaskId, payload] = gateSend.approveReviewTask.mock.calls[0]! as [string, Record<string, unknown>];
  return { reviewTaskId, payload };
}

beforeEach(() => {
  ensureDefaultFieldRenderersRegistered();
  noteFieldRendererBindingKinds([{ id: CONTEXT_KIND_RENDERER, kind: "context-selector" }]);
  publishState.mockImplementation(async () => ({ state: "none" }));
  stream.current = null;
});

afterEach(() => {
  cleanup();
  stream.current = null;
  vi.clearAllMocks();
});

afterAll(() => {
  vi.restoreAllMocks();
  vi.resetModules();
});

describe("the run panel draws no step surface for a lifecycle pause (cinatra#5941)", () => {
  // red-first-pin: a review hand-off is not drawn as the step surface that stands at its id
  it("a review hand-off is not drawn as the step surface that stands at its id", async () => {
    stream.current = pausedStream({
      reviewTaskId: "wayflow-task-review",
      xRenderer: ARTIFACT_REVIEW_REDIRECT_RENDERER_ID,
      schema: { type: "object" },
      values: { reviewSurfaceUrl: "/agents/example-org/made-up-agent/run", reviewTaskId: "wayflow-task-review", targetCount: 1, agentSummary: "" },
    });
    await mountPanel();
    await flush();
    expect(surfaceRegion()).toBeNull();
    expect(document.querySelector('[role="radio"]')).toBeNull();
    expect(gateSend.approveReviewTask).not.toHaveBeenCalled();
  });

  // red-first-pin: a parked publish decision draws core's publish card, never the step surface that stands at the pause's id
  it("a parked publish decision draws core's publish card, never the step surface that stands at the pause's id", async () => {
    publishState.mockImplementation(async () => ({
      state: "pending",
      runId: RUN,
      agentName: "Made-up publisher",
      rows: [{ label: "Title", value: "A made-up post" }],
      decisionId: "decision-made-up",
      mayDecide: true,
    }));
    stream.current = pausedStream({
      reviewTaskId: "wayflow-task-publish",
      xRenderer: SCHEMA_FIELD_FALLBACK_RENDERER_ID,
      schema: { type: "object" },
      values: { candidates: ROWS },
    });
    const mounted = await mountPanel();
    await waitFor(() => expect(mounted.container.querySelectorAll('[data-lifecycle-card="publish_decision"]')).toHaveLength(1));
    expect(surfaceRegion()).toBeNull();
    expect(document.querySelector('[role="radio"]')).toBeNull();
    expect(gateSend.approveReviewTask).not.toHaveBeenCalled();
  });

  // red-first-pin: an agent's choice step that names a renderer of the context selector's kind is drawn as its choice and Continue sends the pick
  it("an agent's choice step that names a renderer of the context selector's kind is drawn as its choice and Continue sends the pick", async () => {
    stream.current = pausedStream({
      reviewTaskId: "wayflow-task-context-kind",
      xRenderer: CONTEXT_KIND_RENDERER,
      schema: { type: "object" },
      values: { candidates: ROWS },
    });
    await mountPanel();
    const { reviewTaskId, payload } = await pickAndContinue("Quill two");
    expect(reviewTaskId).toBe("wayflow-task-context-kind");
    expect(payload.selected).toEqual([{ id: "row-b", title: "Quill two" }]);
  });

  // red-first-pin: a choice pause as the run stores it today is drawn and Continue sends the pick
  it("a choice pause as the run stores it today is drawn and Continue sends the pick", async () => {
    // The stored interrupt of a choice step without a schema of its own: the
    // compiler's `{ type: "object" }`, the generic renderer and the step's
    // message values; nothing else.
    stream.current = pausedStream({
      reviewTaskId: "wayflow-task-stored",
      xRenderer: SCHEMA_FIELD_FALLBACK_RENDERER_ID,
      schema: { type: "object" },
      values: { candidates: ROWS, stepNumber: 1 },
    });
    await mountPanel();
    const { reviewTaskId, payload } = await pickAndContinue("Quill one");
    expect(reviewTaskId).toBe("wayflow-task-stored");
    expect(payload.selected).toEqual([{ id: "row-a", title: "Quill one" }]);
  });
});
