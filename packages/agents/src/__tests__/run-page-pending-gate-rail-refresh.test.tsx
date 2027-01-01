// @vitest-environment jsdom
// red-first-expect: railSubmissions is not a function
// red-first-expect: buildDeclaredStepReplays is not a function
/**
 * THE RAIL CARRIES THE PENDING GATE, AND THE PAGE LEARNS OF IT (cinatra#3007, F3).
 *
 * The checklist sentence this file pins: "the page's rail for a run with ONE
 * pending review gate draws that gate's entry, pending and with aria-current
 * step, and the page learns of a gate minted after its first render through ONE
 * server refresh". The drawing's own sentence: "The run waits at each — one
 * entry is highlighted at a time — and when a review is decided the rail keeps
 * it as read-only history".
 *
 * WHAT WAS MEASURED. The run page was served while the run was still working,
 * the gate row was minted a minute later, and for the six minutes after it the
 * page's rail carried only its Setup row: no entry for the pending gate, no
 * entry marked current. The rail's gate entries come from the SERVER render
 * alone (the run screen reads the run's gates once per render), and nothing on
 * the page re-rendered the server tree while it stood open — one navigation
 * entry and an unchanged time origin for the whole round.
 *
 * Two halves, both through the functions the run screen itself calls:
 *   · the rail, composed for a run with ONE pending review gate, draws that
 *     gate's entry pending and current (aria-current step) and no other;
 *   · the run page's own detail mount asks the server tree to render again
 *     exactly ONCE when the review it draws is a gate the served page did not
 *     carry — never on every tick, and never for a page served with it.
 *
 * Run:
 *   cd packages/agents && pnpm exec vitest run --no-coverage \
 *     src/__tests__/run-page-pending-gate-rail-refresh.test.tsx
 */
import React from "react";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, waitFor } from "@testing-library/react";

import { SCHEMA_FIELD_FALLBACK_RENDERER_ID } from "../agent-builder-ids";
import { ensureDefaultFieldRenderersRegistered } from "../register-default-renderers";
import { buildRunStepRail } from "../run-step-rail";
import { RunStepRailPanel } from "../run-step-rail-panel";
import { RunSurfaceRail, RunSurfaceRailRow } from "../run-surface-rail";
import { RunMadeStepSurface } from "../run-made-step-surface";
import { RUN_MADE_EMPTY_READING, RUN_MADE_STEP_LABEL } from "../run-made-reading";
import { OrchestratorStepperPanel } from "../orchestrator-stepper-panel";
import { buildRunInputRailSteps } from "../run-input-rail-steps";
import type { RunInputStep } from "../run-input-steps";
import { parseRunStepSelection } from "../run-surface-rail-step";
import { buildDeclaredStepReplays, stepRailLeadsBack, railSubmissions, runDetailInitialStep, screenDrawsPageRail } from "../instance-screens";
import {
  createRunWindowScreenStore,
  RunWindowScreenProvider,
  RunWindowWithheldContext,
  useRunWindowScreen,
} from "../run-window-screen-context";

/** ONE router for the whole page, so the refresh it is asked for can be counted. */
const router = vi.hoisted(() => ({
  push: vi.fn(),
  replace: vi.fn(),
  refresh: vi.fn(),
  prefetch: vi.fn(),
  back: vi.fn(),
  forward: vi.fn(),
}));
vi.mock("next/navigation", () => ({
  useRouter: () => router,
  usePathname: () => "/",
  useSearchParams: () => new URLSearchParams(),
}));

vi.mock("sonner", () => ({
  toast: { error: vi.fn(), success: vi.fn(), info: vi.fn() },
}));

vi.mock("lucide-react", () => {
  const StubIcon = () => null;
  return new Proxy({} as Record<string, () => null>, {
    get: (_t, prop) => {
      if (prop === "__esModule") return true;
      if (prop === "then") return undefined;
      if (typeof prop === "symbol") return undefined;
      return StubIcon;
    },
    has: () => true,
    ownKeys: () => ["Loader2", "default"],
    getOwnPropertyDescriptor: () => ({
      enumerable: true,
      configurable: true,
      value: StubIcon,
    }),
  });
});

vi.mock("../hitl-actions", () => ({
  approveReviewTask: vi.fn(async () => ({ ok: true })),
  rejectReviewTask: vi.fn(async () => undefined),
}));

vi.mock("../a2a-actions", () => ({
  getAgentBuilderTask: vi.fn(async () => null),
}));

vi.mock("../server-actions", () => ({
  getFieldRendererContextForAgentBuilderAction: vi.fn(async () => ({
    connectedApps: [],
    gmailAliases: [],
    runId: "run-3007-f3",
  })),
  getAuditAvailabilityAction: vi.fn(async () => ({
    visible: false,
    promptCount: 0,
    skillCount: 0,
  })),
  getSkillsForAgentAction: vi.fn(async () => []),
  confirmRunSkillSelectionAction: vi.fn(async () => ({ ok: true })),
  getRunRecommendedSkillsAction: vi.fn(async () => []),
}));

vi.mock("../agent-ui-override-registry", () => ({
  agentUIOverrideRegistry: { resolve: () => null },
}));

const { readRunOutputEvidence, getRunRecommendationHoldStateAction } = vi.hoisted(() => ({
  readRunOutputEvidence: vi.fn(),
  getRunRecommendationHoldStateAction: vi.fn(),
}));
vi.mock("../run-recommendation-actions", () => ({
  getRunRecommendationHoldStateAction,
  confirmRunRecommendationAction: vi.fn(async () => ({ ok: true, dispatched: true })),
  skipRunRecommendationAction: vi.fn(async () => ({ ok: true, dispatched: true })),
}));
vi.mock("../run-actions", () => ({
  resetAgentRun: vi.fn(async () => ({ ok: true })),
  createAndTriggerRun: vi.fn(async () => ({ ok: true, runId: "run-next" })),
  buildSubmissionMapByStepIndex: vi.fn(async () => []),
  startDevChildPreviewRun: vi.fn(async () => ({ ok: false })),
  triggerAgentRun: vi.fn(async () => ({ ok: true })),
  readRunOutputEvidence,
}));

/**
 * THE STREAM, as the run page's stream really reads in the measured minute:
 * its last word is the context gate's INTERRUPT, and the RESUME that answered it
 * retired the interrupt without moving the status (`use-ag-ui-run-stream.ts`,
 * the RESUME arm: "the next RUN_STARTED or terminal event drives the status").
 */
const streamState = vi.hoisted(() => ({
  status: "pending_approval" as string | null,
  interruptContext: null as Record<string, unknown> | null,
}));
vi.mock("../use-ag-ui-run-stream", () => ({
  useAgUiRunStream: vi.fn(() => ({
    status: streamState.status,
    error: null,
    presentationHint: null,
    isLive: true,
    interruptContext: streamState.interruptContext,
    lifecycleInterrupt: null,
    streamedText: "",
    dataPartFrames: [],
  })),
}));

const RUN_ID = "run-3007-f3";
const REVIEW_CARD = '[data-conformance-id="review-gate-card"]';
const GATE_ID = "gate-3007-f3";
const REVIEW_TASK_ID = "lifecycle-review:3007-f3";

const RESOLVE_PENDING = {
  kind: "artifact_review_gate",
  state: { state: "pending", canDecide: true, canComment: true },
  body: null,
};

const ANSWERED_CONTEXT_GATE = {
  xRenderer: SCHEMA_FIELD_FALLBACK_RENDERER_ID,
  childRunId: null,
  reviewTaskId: `context-${RUN_ID}`,
  inputSchema: {
    type: "object",
    title: "Draft Context",
    properties: { selectedRefs: { type: "array" } },
  },
  currentValues: {},
};

beforeEach(() => {
  ensureDefaultFieldRenderersRegistered();
  streamState.status = "pending_approval";
  streamState.interruptContext = null;
  readRunOutputEvidence.mockReset();
  readRunOutputEvidence.mockResolvedValue({
    ok: true,
    outputs: [],
    hasTranscript: false,
    hasStepResults: false,
    outputsUnavailable: false,
    unlinkableOutputs: 0,
  });
  getRunRecommendationHoldStateAction.mockReset();
  getRunRecommendationHoldStateAction.mockResolvedValue({ state: "none" });
  router.refresh.mockReset();
  router.push.mockReset();
  cleanup();
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.clearAllMocks();
  vi.useRealTimers();
  vi.resetModules();
});

afterAll(() => {
  vi.doUnmock("next/navigation");
  vi.doUnmock("sonner");
  vi.doUnmock("lucide-react");
  vi.doUnmock("../hitl-actions");
  vi.doUnmock("../a2a-actions");
  vi.doUnmock("../server-actions");
  vi.doUnmock("../agent-ui-override-registry");
  vi.doUnmock("../run-recommendation-actions");
  vi.doUnmock("../run-actions");
  vi.doUnmock("../use-ag-ui-run-stream");
  vi.resetModules();
});

const DETAIL = <div data-testid="run-detail">the run detail</div>;

function answeredSetupStep(): RunInputStep {
  return {
    key: "input:0",
    label: "Setup",
    fields: ["idea"],
    answered: true,
    open: false,
    reached: true,
    settled: true,
    answers: [{ field: "idea", label: "Idea", value: "A post about review gates" }],
  };
}

describe("finished steps in the run frame", () => {
  /** The live question the run is paused on, drawn by the real step panel. */
  beforeEach(() => {
    vi.stubGlobal("fetch", vi.fn(async () => ({ ok: false, status: 503, json: async () => ({}) })));
    streamState.interruptContext = {
      xRenderer: SCHEMA_FIELD_FALLBACK_RENDERER_ID,
      schema: { type: "object", properties: { reply: { type: "string", title: "Your reply" } } },
      values: { stepNumber: 50 },
      reviewTaskId: "wayflow-task-publish",
    };
  });
  const liveField = () => document.querySelector<HTMLInputElement | HTMLTextAreaElement>("input:not([disabled]), textarea:not([disabled])");
  const shown = (node: Element | null) => node !== null && node.closest(".hidden") === null;

  /** Every tab of the rail agrees with the one selection. */
  function frame(status: "completed" | "running" | "pending_approval", address = "detail", asksMore = status !== "completed") {
    const templateSteps = [
      { index: 1, stepNumber: 10, label: "Decide" },
      { index: 2, stepNumber: 20, label: "Draft" },
      { index: 3, stepNumber: 30, label: "Check" },
      { index: 4, stepNumber: 40, label: "Private" },
      ...(asksMore ? [{ index: 5, stepNumber: 50, label: "Publish" }] : []),
    ];
    const stepResults = [
      { output: "unused" },
      { output_data: { title: "First draft" }, history: ["internal"] },
      { a2aTaskId: "internal" },
      { output: "withheld" },
    ];
    const rail = buildRunStepRail({ templateSteps, stepResults, submissions: [{ stepIndex: 1, answered: true }] });
    const { rows, selections, replays } = buildDeclaredStepReplays(rail.entries, templateSteps, [
      [1, {
        stepKey: "step-10",
        submittedValues: { note: "Proceed" },
        schemaSnapshot: {
          type: "object",
          "x-renderer": SCHEMA_FIELD_FALLBACK_RENDERER_ID,
          properties: { note: { type: "string", title: "Decision" } },
        },
      }],
      [4, { stepKey: "step-40", submittedValues: null, schemaSnapshot: null }],
    ], stepResults, stepRailLeadsBack(status, status === "completed", rail));
    // The run's last entry, as the screen composes it for a finished run.
    const made = {
      key: "made" as const,
      reached: true,
      settled: true,
      tail: true,
      surface: <RunMadeStepSurface rows={[]} reading={RUN_MADE_EMPTY_READING} />,
      row: <RunSurfaceRailRow selectionKey="made" label={RUN_MADE_STEP_LABEL} displayStep={rows.length + 1}
        reached settled conformanceId="run-surface-rail-step" indicatorConformanceId="run-surface-rail-indicator" action="open-made-step" />,
    };
    return (
      <RunSurfaceRail
        steps={status === "completed" ? [...selections, made] : selections}
        initialSelection={parseRunStepSelection(address) ?? "detail"}
        detail={
          <OrchestratorStepperPanel
            runId={RUN_ID}
            initialStatus={status}
            initialError={null}
            agUiEnabled
            agentPackageName="@example/quill-flow-agent"
            inputParams={{}}
            stepperSteps={templateSteps}
            agentId="example/quill-flow-agent"
            lgThreadId={null}
            templateId="template"
            templateName="Quill Flow Agent"
            railDrawsTheFrame
            stepReplays={replays}
          />
        }
        rail={<RunStepRailPanel entries={rows} activeOrdinal={rail.activeOrdinal} reviewHrefBase=""
          runPaused={status === "pending_approval"} runRunning={status === "running"} />}
      />
    );
  }

  function marked(row: HTMLElement) {
    expect(document.querySelectorAll('[aria-current="step"]')).toHaveLength(1);
    expect(document.querySelectorAll('[data-run-surface-rail-selected="true"]')).toHaveLength(1);
    expect(row.getAttribute("aria-current")).toBe("step");
    expect(row.getAttribute("data-run-surface-rail-selected")).toBe("true");
    const selectedTabs = Array.from(document.querySelectorAll('[role="tab"][aria-selected="true"]'));
    expect(selectedTabs).toEqual([row]);
  }

  it("opens the stored decision read-only, including on first paint after reload", () => {
    const view = render(frame("completed"));
    const decision = view.getByRole("tab", { name: "1 Decide" });
    fireEvent.click(decision);
    marked(decision);
    expect(view.getByDisplayValue("Proceed").closest("fieldset[disabled]")).not.toBeNull();
    view.unmount();
    const reload = render(frame("completed", "step:10"));
    marked(reload.getByRole("tab", { name: "1 Decide" }));
    expect(reload.getByDisplayValue("Proceed").closest("fieldset[disabled]")).not.toBeNull();
  });

  // A native button that no handler takes the key from: the browser turns Enter
  // and Space on it into a press, which jsdom does not do by itself.
  it.each(["mouse", "Enter", " "])("leaves a finished step by the run's last entry, by %j", (how) => {
    const view = render(frame("completed"));
    const decision = view.getByRole("tab", { name: "1 Decide" });
    fireEvent.click(decision);
    expect(view.getByDisplayValue("Proceed")).toBeTruthy();
    const last = view.getByRole("button", { name: new RegExp(RUN_MADE_STEP_LABEL) });
    expect(last.getAttribute("type")).toBe("button");
    expect(last.getAttribute("aria-disabled")).toBeNull();
    if (how !== "mouse") {
      last.focus();
      expect(document.activeElement).toBe(last);
      expect(fireEvent.keyDown(last, { key: how })).toBe(true);
      expect(fireEvent.keyUp(last, { key: how })).toBe(true);
    }
    fireEvent.click(last);
    expect(view.queryByDisplayValue("Proceed")).toBeNull();
    expect(view.getByText(RUN_MADE_EMPTY_READING)).toBeTruthy();
    expect(last.getAttribute("aria-current")).toBe("step");
    expect(document.querySelectorAll('[aria-current="step"]')).toHaveLength(1);
    expect(document.querySelectorAll('[role="tab"][aria-selected="true"]')).toHaveLength(0);
    // And the finished step opens again from there.
    fireEvent.click(decision);
    marked(decision);
    expect(view.getByDisplayValue("Proceed")).toBeTruthy();
    expect(view.queryByText(RUN_MADE_EMPTY_READING)).toBeNull();
  });

  it("opens only the work output and leaves missing or hidden answers inert", () => {
    const view = render(frame("completed"));
    const draft = view.getByRole("tab", { name: "2 Draft" });
    fireEvent.click(draft);
    marked(draft);
    expect(view.getByText("First draft")).toBeTruthy();
    expect(view.container.textContent).not.toMatch(/internal|withheld|unused/);
    for (const label of ["Check", "Private"]) {
      const row = view.getByText(label).closest('[data-rail-openable="false"]');
      expect(row).not.toBeNull();
      expect(row!.querySelector("button")).toBeNull();
    }
  });

  it.each([
    { kind: "wayflow_response", output: "The run's last answer" },
    { kind: "external_a2a_response", output_data: { title: "Final report" } },
    { output_data: { approved: true, stepNumber: 10 } },
  ])("closes a step with only a run response or bookkeeping (%j)", (result) => {
    const templateSteps = [{ index: 1, stepNumber: 10, label: "Decide" }];
    const stepResults = [result];
    const rail = buildRunStepRail({ templateSteps, stepResults });
    const { rows, selections } = buildDeclaredStepReplays(rail.entries, templateSteps, [], stepResults);
    expect(rows[0]).toMatchObject({ status: "completed", openable: false });
    expect(selections).toHaveLength(0);
  });

  it("keeps an answer that is typed and not sent while a finished step is open", async () => {
    const view = render(frame("pending_approval"));
    await waitFor(() => expect(liveField()).not.toBeNull());
    fireEvent.change(liveField()!, { target: { value: "Not sent yet" } });
    fireEvent.click(view.getByRole("tab", { name: "2 Draft" }));
    expect(view.getByText("First draft")).toBeTruthy();
    expect(shown(view.getByDisplayValue("Not sent yet"))).toBe(false);
    fireEvent.click(view.getByRole("tab", { name: "5 Publish" }));
    expect(shown(view.getByDisplayValue("Not sent yet"))).toBe(true);
    expect(view.queryByText("First draft")).toBeNull();
  });

  it("opens no step while the run works past its last question, and shows the live detail again", () => {
    const view = render(frame("pending_approval"));
    fireEvent.click(view.getByRole("tab", { name: "2 Draft" }));
    expect(view.getByText("First draft")).toBeTruthy();
    view.rerender(frame("running", "detail", false));
    expect(view.queryByText("First draft")).toBeNull();
    for (const label of ["Decide", "Draft"]) {
      const row = view.getByText(label).closest('[data-rail-openable="false"]');
      expect(row).not.toBeNull();
      expect(row!.querySelector("button")).toBeNull();
    }
    // The step the reader had open does not come back by itself when the run ends.
    view.rerender(frame("completed"));
    expect(view.queryByText("First draft")).toBeNull();
  });

  it("draws no window for any screen that is kept mounted and not shown", () => {
    const store = createRunWindowScreenStore();
    function Screen() {
      useRunWindowScreen({
        surface: "review", runId: RUN_ID, canManipulate: true, storageKey: "k",
        conversation: [], promptPending: false, onSubmit: async () => undefined,
      });
      return null;
    }
    const at = (withheld: boolean) => (
      <RunWindowScreenProvider store={store}>
        <RunWindowWithheldContext.Provider value={withheld}><Screen /></RunWindowWithheldContext.Provider>
      </RunWindowScreenProvider>
    );
    const view = render(at(false));
    expect(store.read()?.canManipulate).toBe(true);
    view.rerender(at(true));
    expect(store.read()).toBeNull();
    view.rerender(at(false));
    expect(store.read()?.canManipulate).toBe(true);
  });

  it("does not offer the prompt window under an opened step, where it would act on the hidden question", async () => {
    // A question the window can work on: the fields of a setup step.
    streamState.interruptContext = { ...streamState.interruptContext, reviewTaskId: "setup-publish" };
    const view = render(frame("pending_approval"));
    const window = () => view.container.querySelector('[data-conformance-id="run-window"]');
    await waitFor(() => expect(window()).not.toBeNull());
    fireEvent.click(view.getByRole("tab", { name: "2 Draft" }));
    await waitFor(() => expect(window()).toBeNull());
    fireEvent.click(view.getByRole("tab", { name: "5 Publish" }));
    await waitFor(() => expect(window()).not.toBeNull());
  });

  const none = { entries: [], activeOrdinal: null };
  const review = buildRunStepRail({ templateSteps: [], gates: [{ gateId: "g", reviewTaskId: "task", status: "pending", disposition: null, createdAt: 0 }] });
  const asking = buildRunStepRail({ templateSteps: [{ index: 1, stepNumber: 10, label: "Decide" }] });

  it.each([
    ["a run whose record row is reached", "completed", true, none, true],
    ["an ended run that a review still holds, with no review row yet", "completed", false, none, false],
    ["a run with a pending review row", "completed", false, review, true],
    ["a working run that stands at a step row", "running", false, asking, true],
    ["a waiting run that stands at a step row", "pending_approval", false, asking, true],
    ["a run that works past its last question", "running", false, none, false],
    ["a queued run", "queued", false, asking, false],
  ])("opens a finished step of %s only with a way back", (_name, status, recordReached, rail, expected) => {
    expect(stepRailLeadsBack(status, recordReached, rail)).toBe(expected);
  });

  it("counts a step as done only when none of its questions waits", () => {
    const templateSteps = [{ index: 1, stepNumber: 10, label: "Decide", gateCount: 2 }];
    const first: Parameters<typeof railSubmissions>[0] = [
      [1, { stepKey: "a", submittedValues: { note: "one" }, schemaSnapshot: null, awaitsAnswer: true }],
    ];
    const statusAt = (runStatus: string) =>
      buildRunStepRail({ templateSteps, submissions: railSubmissions(first, runStatus) }).entries[0]!.status;
    expect(statusAt("pending_approval")).not.toBe("completed");
    expect(statusAt("running")).not.toBe("completed");
    expect(statusAt("completed")).toBe("completed");
  });

  it.each(["Enter", " "])("opens and returns with %j while the run advances", (key) => {
    const view = render(frame("running"));
    const draft = view.getByRole("tab", { name: "2 Draft" });
    expect(draft.tabIndex).toBe(0);
    draft.focus();
    fireEvent.keyDown(draft, { key });
    marked(draft);
    view.rerender(frame("pending_approval"));
    expect(view.getByText("First draft")).toBeTruthy();
    marked(draft);
    const current = view.getByRole("tab", { name: "5 Publish" });
    fireEvent.keyDown(current, { key });
    marked(current);
    expect(shown(liveField())).toBe(true);
    fireEvent.click(draft);
    view.rerender(frame("pending_approval", "step:10"));
    marked(view.getByRole("tab", { name: "1 Decide" }));
  });
});

describe("the page's rail for a run with ONE pending review gate (cinatra#3007, F3)", () => {
  it("the page's rail for a run with ONE pending review gate draws that gate's entry, pending and current", () => {
    const rail = buildRunStepRail({
      gates: [
        {
          gateId: GATE_ID,
          reviewTaskId: REVIEW_TASK_ID,
          status: "pending",
          disposition: null,
          createdAt: "2026-09-27T18:34:05.891Z",
        },
      ],
    });
    const inputSteps = buildRunInputRailSteps([answeredSetupStep()], DETAIL);
    const railDraws = screenDrawsPageRail({
      runStatus: "pending_approval",
      railEntryCount: rail.entries.length,
      gateStepCount: inputSteps.length + 1,
      panel: "agentic",
      stepperStepCount: 0,
    });
    expect(railDraws, "the run screen withheld its step rail from a run parked on a pending gate").toBe(true);
    const initial = runDetailInitialStep({
      openInputStepKey: null,
      hasRecommendationStep: false,
      recommendationHeld: false,
      hasScheduleStep: false,
      hasExecution: true,
      parkedGateStep: false,
    });
    const { container } = render(
      <div data-run-detail-contract="" data-conformance-id="run-surface">
        <RunSurfaceRail
          steps={inputSteps}
          rail={
            <RunStepRailPanel
              entries={rail.entries}
              activeOrdinal={rail.activeOrdinal}
              reviewHrefBase={`/agents/cinatra-ai/blog-draft-writer-agent/${RUN_ID}/review`}
              stepOffset={1}
            />
          }
          detail={DETAIL}
          initialSelection={initial}
        />
      </div>,
    );
    const gateEntries = container.querySelectorAll('[data-rail-gate-pending="true"]');
    expect(gateEntries.length, "the rail drew no entry for the pending gate").toBe(1);
    const current = container.querySelectorAll('[aria-current="step"]');
    expect(current.length, "the rail marked other than exactly one entry as current").toBe(1);
    expect(gateEntries[0].contains(current[0]), "the entry marked current is not the pending gate's").toBe(true);
  });
});

function parkedRow(ref: string | null) {
  return {
    status: "pending_approval",
    error: null,
    startedAt: null,
    completedAt: null,
    messages: [],
    hitlContext: ANSWERED_CONTEXT_GATE,
    lifecycleMoment: "hitl",
    reviewGate: { ref, awaiting: ref === null, producedReviewPark: true },
  };
}

function runningRow() {
  return {
    status: "running",
    error: null,
    startedAt: null,
    completedAt: null,
    messages: [],
    hitlContext: null,
    lifecycleMoment: "hitl",
    reviewGate: { ref: null, awaiting: false, producedReviewPark: false },
  };
}

let SetupCompletionWatcherForRerender: (props: {
  initialReviewGate: { ref: string | null; awaiting: boolean; producedReviewPark?: boolean };
  initialStatus: string;
}) => React.ReactElement;

async function mountWatcher(initialReviewGate: { ref: string | null; awaiting: boolean; producedReviewPark?: boolean }, initialStatus: string) {
  const { SetupCompletionWatcher } = await import("../setup-completion-watcher");
  SetupCompletionWatcherForRerender = function SetupCompletionWatcherServedAgain(props) {
    return (
    <SetupCompletionWatcher
      runId={RUN_ID}
      agentId="cinatra-ai/blog-draft-writer-agent"
      instanceId={RUN_ID}
      agUiEnabled
      initialStatus={props.initialStatus}
      initialError={null}
      initialMessages={[]}
      requiredFields={["idea"]}
      initialInputParams={{ idea: "A post about review gates" }}
      agentPackageName="cinatra-ai/blog-draft-writer-agent"
      runHasExecuted
      triggerConfigured
      templateId="tmpl-3007-f3"
      initialReviewGate={props.initialReviewGate}
      inputStepInRail
      railDrawsTheFrame
    />
    );
  };
  return render(
    <SetupCompletionWatcher
      runId={RUN_ID}
      agentId="cinatra-ai/blog-draft-writer-agent"
      instanceId={RUN_ID}
      agUiEnabled
      initialStatus={initialStatus}
      initialError={null}
      initialMessages={[]}
      requiredFields={["idea"]}
      initialInputParams={{ idea: "A post about review gates" }}
      agentPackageName="cinatra-ai/blog-draft-writer-agent"
      runHasExecuted
      triggerConfigured
      templateId="tmpl-3007-f3"
      initialReviewGate={initialReviewGate}
      inputStepInRail
      railDrawsTheFrame
    />,
  );
}

describe("the page learns of a gate minted after its first render (cinatra#3007, F3)", () => {
  it("the page's rail for a run with ONE pending review gate is asked for through one server refresh, never on every tick", async () => {
    let gateMinted = false;
    let runReads = 0;
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: unknown) => {
        const url = String(input);
        if (url.includes("/api/agents/runs/")) {
          runReads += 1;
          const body = gateMinted ? parkedRow("lcr-gate-3007-f3") : runningRow();
          return new Response(JSON.stringify(body), {
            status: 200,
            headers: { "Content-Type": "application/json" },
          });
        }
        return new Response(JSON.stringify(RESOLVE_PENDING), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }),
    );
    // SERVED WHILE THE RUN WORKED: the page's rail was composed with no gate.
    streamState.status = "running";
    await mountWatcher({ ref: null, awaiting: false, producedReviewPark: false }, "running");
    await new Promise((resolve) => setTimeout(resolve, 2500));
    expect(router.refresh, "the page was refreshed before any gate existed").not.toHaveBeenCalled();

    // THE GATE IS MINTED while the page stands open.
    gateMinted = true;
    await waitFor(
      () => {
        if (!document.querySelector(REVIEW_CARD)) throw new Error("the review card never arrived");
      },
      { timeout: 25_000 },
    );
    const readsAtArrival = runReads;
    while (runReads - readsAtArrival < 8) {
      await new Promise((resolve) => setTimeout(resolve, 500));
    }
    expect(
      router.refresh.mock.calls.length,
      `the page asked for ${router.refresh.mock.calls.length} server refreshes after the gate was minted`,
    ).toBe(1);
  }, 120_000);

  it("the page learns of a gate minted after its first render through ONE server refresh, and a same-gate flap or the refreshed page asks for no second one", async () => {
    // THE READING MAY LEAVE AND RETURN FOR THE SAME GATE (a row that reads
    // running for one look, a panel effect's cleanup) without any gate being
    // minted; that is never a second gate, and never a second refresh.
    let gateMinted = false;
    let flapRunning = false;
    let runReads = 0;
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: unknown) => {
        const url = String(input);
        if (url.includes("/api/agents/runs/")) {
          runReads += 1;
          const body = gateMinted && !flapRunning ? parkedRow("lcr-gate-3007-f3") : runningRow();
          return new Response(JSON.stringify(body), {
            status: 200,
            headers: { "Content-Type": "application/json" },
          });
        }
        return new Response(JSON.stringify(RESOLVE_PENDING), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }),
    );
    const cardArrives = () =>
      waitFor(
        () => {
          if (!document.querySelector(REVIEW_CARD)) throw new Error("the review card never arrived");
        },
        { timeout: 25_000 },
      );
    const cardLeaves = () =>
      waitFor(
        () => {
          if (document.querySelector(REVIEW_CARD)) throw new Error("the review card never left");
        },
        { timeout: 25_000 },
      );
    const flap = async () => {
      flapRunning = true;
      await cardLeaves();
      flapRunning = false;
      await cardArrives();
      const readsAtReturn = runReads;
      while (runReads - readsAtReturn < 3) {
        await new Promise((resolve) => setTimeout(resolve, 500));
      }
    };
    streamState.status = "running";
    const view = await mountWatcher({ ref: null, awaiting: false, producedReviewPark: false }, "running");
    await new Promise((resolve) => setTimeout(resolve, 2500));
    gateMinted = true;
    await cardArrives();
    expect(router.refresh.mock.calls.length, "the minted gate asked for other than one refresh").toBe(1);

    // THE SAME GATE'S READING LEAVES AND RETURNS before the refreshed page lands.
    await flap();
    expect(
      router.refresh.mock.calls.length,
      `a same-gate flap asked for ${router.refresh.mock.calls.length} server refreshes`,
    ).toBe(1);

    // THE REFRESHED PAGE LANDS carrying the gate, and the reading flaps again.
    view.rerender(
      <SetupCompletionWatcherForRerender
        initialReviewGate={{ ref: "lcr-gate-3007-f3-served", awaiting: false, producedReviewPark: true }}
        initialStatus="pending_approval"
      />,
    );
    await flap();
    expect(
      router.refresh.mock.calls.length,
      `the refreshed page asked for ${router.refresh.mock.calls.length} server refreshes in all`,
    ).toBe(1);
  }, 180_000);

  it("a page served with the gate already on its rail asks for no refresh", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: unknown) => {
        const url = String(input);
        if (url.includes("/api/agents/runs/")) {
          return new Response(JSON.stringify(parkedRow("lcr-gate-3007-f3")), {
            status: 200,
            headers: { "Content-Type": "application/json" },
          });
        }
        return new Response(JSON.stringify(RESOLVE_PENDING), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }),
    );
    await mountWatcher(
      { ref: "lcr-gate-3007-f3", awaiting: false, producedReviewPark: true },
      "pending_approval",
    );
    await waitFor(
      () => {
        if (!document.querySelector(REVIEW_CARD)) throw new Error("the review card never arrived");
      },
      { timeout: 25_000 },
    );
    await new Promise((resolve) => setTimeout(resolve, 6000));
    expect(router.refresh).not.toHaveBeenCalled();
  }, 60_000);
});
