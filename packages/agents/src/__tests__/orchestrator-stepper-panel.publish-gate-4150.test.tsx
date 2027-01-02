// @vitest-environment jsdom
/**
 * cinatra#4150 -- a publishing FLOW run is served by OrchestratorStepperPanel on the run page (instance-screens.tsx,
 * `runDetailPanelKind`), and its publish gate parks the run in `pending_approval` with NO interrupt and no generic
 * review task (publish-decision-actions.ts, `holdRunAtPublishGate`). Before this mount the stepper's ladder fell
 * through to the waiting spinner and said "Processing response…" for as long as the decision stood open. The panel
 * draws the publish card in that place, by the agentic panel's rule; a run with no decision draws nothing extra.
 */
import React from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, waitFor } from "@testing-library/react";
import { toast } from "@/lib/cinatra-toast";
import { cancelOrchestratorAction, resumeStoppedOrchestratorAction } from "../orchestrator-actions";
import { followRunAfterItsEnd } from "../use-ag-ui-run-stream";

vi.mock("lucide-react", async () => {
  const actual = await vi.importActual<typeof import("lucide-react")>("lucide-react");
  const StubIcon: React.FC = () => null;
  return new Proxy({} as Record<string, React.FC>, {
    get: (_target, prop) => {
      if (prop === "__esModule") return true;
      if (prop === "then") return undefined;
      if (typeof prop === "symbol") return undefined;
      if (prop === "Loader2Icon") return actual.Loader2Icon;
      return StubIcon;
    },
    has: () => true,
    ownKeys: () => ["AlertCircle", "ArrowRight", "Check", "Info", "Loader2", "Pause", "X", "default"],
    getOwnPropertyDescriptor: () => ({ enumerable: true, configurable: true, value: StubIcon }),
  });
});
vi.mock("@/lib/cinatra-toast", () => ({ toast: { success: vi.fn(), error: vi.fn() } }));
vi.mock("next/navigation", () => ({
  useRouter: () => ({ push: vi.fn(), replace: vi.fn(), refresh: vi.fn() }),
}));
vi.mock("../orchestrator-actions", () => ({
  cancelOrchestratorAction: vi.fn(async () => ({ ok: true })),
  canResumeStoppedOrchestratorAction: vi.fn(async () => true),
  resumeStoppedOrchestratorAction: vi.fn(async () => ({ ok: true })),
}));
vi.mock("../run-actions", () => ({
  startDevChildPreviewRun: vi.fn(async () => ({ ok: false })),
  buildSubmissionMapByStepIndex: vi.fn(async () => []),
  createAndTriggerRun: vi.fn(async () => ({ ok: true, runId: "run-next" })),
  readRunOutputEvidence: vi.fn(async () => ({
    ok: true as const,
    outputs: [] as { id: string; type: string; title: string }[],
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
vi.mock("../hitl-actions", () => ({ approveReviewTask: vi.fn(async () => ({ ok: true })) }));
vi.mock("../use-runtime-field-renderer-bindings", () => ({
  useRuntimeFieldRendererBindings: () => ({ bindings: {}, loading: false }),
}));

const publishStateMock = vi.fn();
const publishDecideMock = vi.fn();
vi.mock("../publish-decision-card-actions", () => ({
  getPublishDecisionCardStateAction: (input: { runId: string }) => publishStateMock(input),
  decidePublishDecisionCardAction: (input: unknown) => publishDecideMock(input),
}));

const RUN_ID = "run-4150-flow";
const PENDING = {
  state: "pending",
  runId: RUN_ID,
  agentName: "Blog publisher",
  rows: [{ label: "Title", value: "Spring launch" }],
  decisionId: "d1",
  mayDecide: true,
};

// The stream's reading, mutable so a case can move the run to another pause WITHOUT a status change.
const streamState = vi.hoisted(() => ({
  status: "pending_approval" as string,
  interruptContext: null as Record<string, unknown> | null,
}));
vi.mock("../use-ag-ui-run-stream", () => ({
  followRunAfterItsEnd: vi.fn((_runId: string, resume: () => Promise<unknown>) => resume()),
  useAgUiRunStream: () => ({
    status: streamState.status,
    interruptContext: streamState.interruptContext,
    messages: [],
    streamedText: "",
    presentationHint: null,
    dataPartFrames: [],
    error: null,
  }),
}));

/**
 * The run row the panel's row watch reads while the stream cannot speak, and its review-slot reading: a case can retain
 * a produced-review park and its ref (the shared reader keeps both across dropped readings by design).
 */
const row = vi.hoisted(() => ({
  status: "pending_approval" as string,
  reviewRef: null as string | null,
  producedReviewPark: false,
}));

beforeEach(() => {
  publishStateMock.mockReset();
  streamState.status = "pending_approval";
  streamState.interruptContext = null;
  row.status = "pending_approval";
  row.reviewRef = null;
  row.producedReviewPark = false;
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: unknown) => {
      const url = String(input);
      const payload = url.includes("/api/agents/runs/")
        ? {
            status: row.status,
            reviewGate: { ref: row.reviewRef, awaiting: false, producedReviewPark: row.producedReviewPark },
          }
        : { kind: "artifact_review_gate", state: { state: "none" }, body: null };
      return new Response(JSON.stringify(payload), { status: 200, headers: { "Content-Type": "application/json" } });
    }),
  );
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

type PanelProps = import("../orchestrator-stepper-panel").OrchestratorStepperPanelProps;

function baseProps(overrides: Partial<PanelProps> = {}): PanelProps {
  return {
    runId: RUN_ID,
    initialStatus: "pending_approval",
    initialError: null,
    agUiEnabled: true,
    agentPackageName: "@example-vendor/publisher-agent",
    inputParams: {},
    stepperSteps: [{ index: 1, stepNumber: 0, label: "Setup", xRenderer: "grouped-setup-form" }],
    agentId: "example-vendor/publisher-agent",
    lgThreadId: null,
    templateId: "tmpl-4150",
    templateName: "Blog publisher",
    ...overrides,
  };
}

async function flush() {
  await act(async () => {
    await Promise.resolve();
    await new Promise((r) => setTimeout(r, 0));
    await Promise.resolve();
  });
}

async function mountPanel(overrides: Partial<PanelProps> = {}) {
  const { OrchestratorStepperPanel } = await import("../orchestrator-stepper-panel");
  const element = () => <OrchestratorStepperPanel {...baseProps(overrides)} />;
  const mounted = render(element());
  await flush();
  return { ...mounted, rerenderPanel: async () => { mounted.rerender(element()); await flush(); } };
}

const CARD = '[data-lifecycle-card="publish_decision"]';
const PROCESSING = "Processing response…";
// What the stage card draws while the run works (the running arm of the ladder).
const WORKING = "Starting agent…";

describe("OrchestratorStepperPanel at a publish gate (cinatra#4150)", () => {
  it("a flow run at an open publish gate draws the card in place of the 'Processing response…' spinner", async () => {
    publishStateMock.mockImplementation(async () => PENDING);
    const { container } = await mountPanel();
    await waitFor(() => expect(container.querySelectorAll(CARD)).toHaveLength(1));
    const card = container.querySelector(CARD)!;
    expect(card.getAttribute("data-lifecycle-card-host")).toBe("run_card");
    expect(card.getAttribute("data-lifecycle-card-state")).toBe("pending");
    expect(container.textContent).toContain("Allow this change outside Cinatra?");
    expect(container.textContent).not.toContain(PROCESSING);
    // No generic approval surface beside it: no resume reading, no review placeholder.
    expect(container.querySelector('[data-run-review-slot]')).toBeNull();
    expect(publishStateMock).toHaveBeenCalledWith({ runId: RUN_ID });
  });

  it("the same, in embed mode and on the step-less branch: the card is the stage card wherever it is drawn", async () => {
    publishStateMock.mockImplementation(async () => PENDING);
    for (const overrides of [{ embedMode: true }, { stepperSteps: [] }] as Partial<PanelProps>[]) {
      const { container, unmount } = await mountPanel(overrides);
      await waitFor(() => expect(container.querySelectorAll(CARD)).toHaveLength(1));
      expect(container.textContent).not.toContain(PROCESSING);
      unmount();
    }
  });

  it("a flow run with NO publish decision draws nothing extra and keeps today's spinner", async () => {
    publishStateMock.mockImplementation(async () => ({ state: "none" }));
    const { container } = await mountPanel();
    await waitFor(() => expect(publishStateMock).toHaveBeenCalled());
    await flush();
    expect(container.querySelector(CARD)).toBeNull();
    expect(container.textContent).toContain(PROCESSING);
  });

  it("a FAILED read with no earlier answer keeps today's spinner: never an empty column", async () => {
    publishStateMock.mockImplementation(async () => {
      throw new Error("transient");
    });
    const { container } = await mountPanel();
    await waitFor(() => expect(publishStateMock).toHaveBeenCalled());
    await flush();
    expect(container.querySelector(CARD)).toBeNull();
    expect(container.textContent).toContain(PROCESSING);
  });

  it("a publish gate reached from an ORDINARY gate with no status change re-reads and swaps the card in", async () => {
    streamState.interruptContext = { schema: {}, xRenderer: "", values: {}, reviewTaskId: "task-ordinary-gate" };
    publishStateMock.mockImplementation(async () => ({ state: "none" }));
    const mounted = await mountPanel();
    await waitFor(() => expect(publishStateMock).toHaveBeenCalled());
    expect(mounted.container.querySelector(CARD)).toBeNull();

    streamState.interruptContext = null;
    publishStateMock.mockImplementation(async () => PENDING);
    await mounted.rerenderPanel();
    await waitFor(() => expect(mounted.container.querySelectorAll(CARD)).toHaveLength(1));
    expect(mounted.container.textContent).not.toContain(PROCESSING);
  });

  it("a publish gate opened LATER, after a `none` read between gates, with no status or signal change, draws the card on the read's next tick", async () => {
    // The review finding's timing: the ordinary gate clears and the read, taken while the run works between gates,
    // answers `none`. The stream stays `pending_approval` (a resume does not move it), so the row watch stays off and
    // nothing the panel hands the read changes when the publish decision opens afterwards.
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      streamState.interruptContext = { schema: {}, xRenderer: "", values: {}, reviewTaskId: "task-ordinary-gate" };
      publishStateMock.mockImplementation(async () => ({ state: "none" }));
      const mounted = await mountPanel();
      streamState.interruptContext = null;
      await mounted.rerenderPanel();
      expect(mounted.container.querySelector(CARD)).toBeNull();
      const readsBetweenGates = publishStateMock.mock.calls.length;
      expect(readsBetweenGates).toBeGreaterThan(0);

      publishStateMock.mockImplementation(async () => PENDING);
      await mounted.rerenderPanel();
      expect(mounted.container.querySelector(CARD)).toBeNull();
      await act(async () => {
        await vi.advanceTimersByTimeAsync(5_100);
      });
      await flush();
      expect(mounted.container.querySelectorAll(CARD)).toHaveLength(1);
      expect(mounted.container.textContent).not.toContain(PROCESSING);
    } finally {
      vi.useRealTimers();
    }
  });

  it("a park the stream never announces (stream stuck at running, the row says pending_approval) reaches the card", async () => {
    streamState.status = "running";
    row.status = "running";
    publishStateMock.mockImplementation(async () => ({ state: "none" }));
    const { container } = await mountPanel({ initialStatus: "running" });
    expect(container.querySelector(CARD)).toBeNull();

    row.status = "pending_approval";
    publishStateMock.mockImplementation(async () => PENDING);
    await waitFor(() => expect(container.querySelectorAll(CARD)).toHaveLength(1), { timeout: 15_000 });
    expect(container.textContent).not.toContain(PROCESSING);
  }, 30_000);

  // ONE HELD-RUN CARD (the conversation turn's and the agentic panel's rule, the same `publishGateIsOpen`). A run
  // parked at its publish gate is parked there and nowhere else, so a gate reading the stream still holds is stale
  // while the publish read positively answers `pending`: the publish card is the stage card, and no gate card beside it.
  const STALE_GATE = {
    schema: { type: "object", properties: { answer: { type: "string", title: "Your answer" } } },
    xRenderer: "",
    values: {},
    fieldName: "answer",
    reviewTaskId: "task-stale-question",
  };
  // What the gate's approval card draws for this gate (no renderer is registered for it in this suite).
  const GATE_CARD_TEXT = "Waiting for input";

  it("a STALE gate reading beside an OPEN publish decision: only the publish card is the stage card", async () => {
    streamState.interruptContext = STALE_GATE;
    publishStateMock.mockImplementation(async () => PENDING);
    const { container } = await mountPanel();
    await waitFor(() => expect(publishStateMock).toHaveBeenCalled());
    await flush();
    expect(container.querySelectorAll(CARD)).toHaveLength(1);
    expect(container.querySelector(CARD)!.getAttribute("data-lifecycle-card-state")).toBe("pending");
    // The stale gate's approval card is not drawn beside it.
    expect(container.textContent).not.toContain(GATE_CARD_TEXT);
    expect(container.textContent).not.toContain(PROCESSING);
  });

  it("the same gate reading with NO open publish decision keeps its gate card and draws no publish card", async () => {
    streamState.interruptContext = STALE_GATE;
    publishStateMock.mockImplementation(async () => ({ state: "none" }));
    const { container } = await mountPanel();
    await waitFor(() => expect(publishStateMock).toHaveBeenCalled());
    await flush();
    expect(container.querySelector(CARD)).toBeNull();
    expect(container.textContent).toContain(GATE_CARD_TEXT);
  });

  // A STALE PRODUCED-REVIEW READING while the status stays `pending_approval` and the run has moved on to its publish
  // gate: the park's arm (the review card, or its waiting box before the gate row) must not draw over the decision.
  const REVIEW_SLOT = "[data-run-review-slot]";
  const REVIEW_CARD = '[data-lifecycle-card="artifact_review_gate"]';

  for (const reviewRef of ["review-ref-stale", null]) {
    it(`a STALE produced-review park (ref ${reviewRef ?? "not yet minted"}) beside an OPEN publish decision: only the publish card`, async () => {
      row.producedReviewPark = true;
      row.reviewRef = reviewRef;
      publishStateMock.mockImplementation(async () => PENDING);
      const { container } = await mountPanel();
      await waitFor(() => expect(container.querySelectorAll(CARD)).toHaveLength(1));
      await flush();
      expect(container.querySelectorAll(CARD)).toHaveLength(1);
      expect(container.querySelector(CARD)!.getAttribute("data-lifecycle-card-state")).toBe("pending");
      expect(container.querySelector(REVIEW_SLOT)).toBeNull();
      expect(container.querySelector(REVIEW_CARD)).toBeNull();
      expect(container.textContent).not.toContain(PROCESSING);
    });
  }

  it("the same produced-review park with NO open publish decision keeps its review arm and draws no publish card", async () => {
    row.producedReviewPark = true;
    row.reviewRef = null;
    publishStateMock.mockImplementation(async () => ({ state: "none" }));
    const { container } = await mountPanel();
    await waitFor(() => expect(container.querySelector(REVIEW_SLOT)).not.toBeNull());
    await waitFor(() => expect(publishStateMock).toHaveBeenCalled());
    await flush();
    expect(container.querySelector(CARD)).toBeNull();
    expect(container.querySelector(REVIEW_SLOT)).not.toBeNull();
  });

  // THE READ IS THE TRUTH FOR "PARKED AT ITS PUBLISH GATE" (the agentic panel's rule): a `pending` read beside a
  // `running` status (the decision is written before the status moves) is the same pause, so the publish card is the
  // stage card and nothing of the working, review or progress arms is drawn beside it.
  it("a `pending` read while the panel's status still reads `running`: only the publish card is the stage card", async () => {
    streamState.status = "running";
    row.status = "running";
    publishStateMock.mockImplementation(async () => PENDING);
    const { container } = await mountPanel({ initialStatus: "running" });
    await waitFor(() => expect(publishStateMock).toHaveBeenCalled());
    await flush();
    expect(container.querySelectorAll(CARD)).toHaveLength(1);
    expect(container.querySelector(CARD)!.getAttribute("data-lifecycle-card-state")).toBe("pending");
    expect(container.textContent).not.toContain(PROCESSING);
    expect(container.textContent).not.toContain(WORKING);
    expect(container.querySelector(REVIEW_SLOT)).toBeNull();
  });

  it("a `pending` read while the status reads `running` beside a produced-review park: only the publish card", async () => {
    streamState.status = "running";
    row.status = "running";
    row.producedReviewPark = true;
    row.reviewRef = "review-ref-stale";
    publishStateMock.mockImplementation(async () => PENDING);
    const { container } = await mountPanel({ initialStatus: "running" });
    await waitFor(() => expect(publishStateMock).toHaveBeenCalled());
    await flush();
    expect(container.querySelectorAll(CARD)).toHaveLength(1);
    expect(container.querySelector(REVIEW_SLOT)).toBeNull();
    expect(container.querySelector(REVIEW_CARD)).toBeNull();
    expect(container.textContent).not.toContain(PROCESSING);
    expect(container.textContent).not.toContain(WORKING);
  });

  it("a `pending` read for a run that has ENDED is no open gate: no publish card", async () => {
    streamState.status = "stopped";
    row.status = "stopped";
    publishStateMock.mockImplementation(async () => PENDING);
    const { container } = await mountPanel({ initialStatus: "stopped" });
    await waitFor(() => expect(publishStateMock).toHaveBeenCalled());
    await flush();
    expect(container.querySelector(CARD)).toBeNull();
  });

  it("a SETTLED decision keeps its reading above what the run draws next, as on the agentic panel", async () => {
    streamState.status = "running";
    row.status = "running";
    publishStateMock.mockImplementation(async () => ({ ...PENDING, state: "approved", deciderName: "Ana" }));
    const { container } = await mountPanel({ initialStatus: "running" });
    await waitFor(() => expect(container.querySelector('[data-conformance-id="publish-card-approved"]')).not.toBeNull());
    expect(container.querySelectorAll(CARD)).toHaveLength(1);
    // The settled record stands ABOVE the working surface, never in its place.
    expect(container.textContent).toContain(WORKING);
    const closed = container.querySelector(CARD)!;
    const box = container.querySelector('[data-slot="card-title"]')!.closest('[data-slot="card"]')!;
    // Exactly "after": neither stands inside the other.
    expect(closed.compareDocumentPosition(box), "The box follows the closed card").toBe(Node.DOCUMENT_POSITION_FOLLOWING);
  });

  // cinatra#7954: the box under the closed card names a listed step, and never shows a number. A run works on the listed
  // step after the last one it reached (step 0 here).
  const SETUP = { index: 1, stepNumber: 0, label: "Setup" };
  const DRAFT = { index: 2, stepNumber: 1, label: "Draft" };
  /** The title of the one box on the page; a second box shows as a second title. */
  const titleOf = (container: HTMLElement) => {
    const titles = [...container.querySelectorAll('[data-slot="card-title"]')].map((title) => title.textContent);
    return titles.length > 1 ? titles.join(" | ") : titles[0];
  };
  const runs = (status: string) => {
    row.status = status;
    streamState.status = status;
  };
  it.each([
    ["after Allow, past the last listed step", [SETUP], "approved", "Running"],
    ["after Allow, with a listed step still to come", [SETUP, DRAFT], "approved", "Running"],
    ["after Allow, without listed steps", [], "approved", "Running"],
    ["after Do not allow, at a listed step", [SETUP, DRAFT], "declined", "Draft"],
    ["at a listed step", [SETUP, { ...DRAFT, label: "Draft post" }], "none", "Draft post"],
    ["at a listed step without a name", [SETUP, { ...DRAFT, label: "" }], "none", "Running"],
    ["at a listed step whose name is only spaces", [SETUP, { ...DRAFT, label: "   " }], "none", "Running"],
    ["past the last listed step", [SETUP], "none", "Running"],
    ["without listed steps", [], "none", "Running"],
  ])("the title of the box of a run %s", async (_case, stepperSteps, state, title) => {
    runs("running");
    publishStateMock.mockImplementation(async () => (state === "none" ? { state } : { ...PENDING, state, deciderName: "Ana", reason: null }));
    const { container } = await mountPanel({ initialStatus: "running", stepperSteps });
    if (state !== "none") {
      await waitFor(() => expect(container.querySelector(`[data-conformance-id="publish-card-${state}"]`)).not.toBeNull());
    }
    expect(publishStateMock, "The decision was read").toHaveBeenCalled();
    // red-first-expect: The box names the running step
    expect(titleOf(container), "The box names the running step").toBe(title);
  });

  it.each([
    ["after Allow", "approved", "Draft", "Paused"],
    ["at a listed step", "none", "Draft", "Draft"],
    ["at a listed step whose name is only spaces", "none", "   ", "Paused"],
  ])("the title of the box of a run paused %s", async (_case, state, label, title) => {
    runs("running");
    publishStateMock.mockImplementation(async () => (state === "none" ? { state } : { ...PENDING, state, deciderName: "Ana" }));
    const { container, rerenderPanel } = await mountPanel({ initialStatus: "running", stepperSteps: [SETUP, { ...DRAFT, label }] });
    expect(publishStateMock, "The decision was read").toHaveBeenCalled();
    await act(async () => {
      fireEvent.click([...container.querySelectorAll("button")].find((b) => b.textContent === "Pause")!);
    });
    runs("stopped");
    await rerenderPanel();
    await waitFor(() => expect(container.textContent).toContain("Agent paused at current step."));
    // red-first-expect: The box of a paused run
    await waitFor(() => expect(titleOf(container), "The box of a paused run").toBe(title));
  });

  // The message below the title names the sub-agent of a listed step only while that step is the one that runs. Only the
  // panel's one-second clock is faked, so each step of the loop is one second of the run.
  const SLOW = "This is taking a while — still running…";
  it.each([
    ["after Allow", "approved", [[0, "Starting agent…"], [5, "Agent is running…"], [20, "Still running…"], [60, SLOW]]],
    ["at a listed step", "none", [[0, "Spawning draft writer…"], [5, "draft writer is running…"], [20, "draft writer still running…"], [60, SLOW]]],
  ])("the message of a run %s, read at each second from 0 to 60", async (_case, state, changes) => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    try {
      runs("running");
      publishStateMock.mockImplementation(async () => (state === "none" ? { state } : { ...PENDING, state, deciderName: "Ana" }));
      const { container } = await mountPanel({
        initialStatus: "running",
        stepperSteps: [SETUP, { ...DRAFT, childAgentPackageName: "@example-vendor/draft-writer-agent" }],
      });
      expect(publishStateMock, "The decision was read").toHaveBeenCalled();
      // The second at which each message begins, and the message.
      const shown: [number, string | null | undefined][] = [];
      for (let second = 0; second <= 60; second += 1) {
        const message = container.querySelector('[data-slot="card-title"]')?.closest('[data-slot="card"]')?.querySelector("p")?.textContent;
        if (shown.at(-1)?.[1] !== message) shown.push([second, message]);
        await act(async () => {
          await vi.advanceTimersByTimeAsync(1_000);
        });
      }
      // red-first-expect: The message below the title
      expect(shown, "The message below the title").toEqual(changes);
    } finally {
      vi.useRealTimers();
    }
  });

  // BETWEEN A CLICK AND THE STREAM'S ANSWER the title, the message and the button of the box say the same. Each case
  // reads the box before the stream moves.
  const box = (container: HTMLElement) => {
    const card = [...container.querySelectorAll('[data-slot="card"]')].find((c) => c.querySelector('[data-slot="card-title"]'));
    return [titleOf(container), card?.querySelector("p")?.textContent, card?.querySelector("button")?.textContent];
  };
  const press = (container: HTMLElement, label: string) =>
    act(async () => {
      fireEvent.click([...container.querySelectorAll("button")].find((b) => b.textContent === label)!);
    });
  const PAUSED = ["Paused", "Agent paused at current step.", "Resume"];
  const WORKS = ["Running", WORKING, "Pause"];
  type Answer = { ok: true } | { ok: false; error: string };
  /** The next Pause or Resume waits for its answer until the returned function gives it. */
  const holdAnswer = (action: typeof cancelOrchestratorAction | typeof resumeStoppedOrchestratorAction) => {
    let give!: (answer: Answer) => void;
    vi.mocked(action).mockImplementationOnce(
      (() => new Promise<Answer>((done) => { give = done; })) as never,
    );
    return (answer: Answer) => act(async () => give(answer));
  };
  const mountAllowed = async (status = "running") => {
    runs(status);
    publishStateMock.mockImplementation(async () => ({ ...PENDING, state: "approved", deciderName: "Ana" }));
    const mounted = await mountPanel({ initialStatus: status, stepperSteps: [SETUP, DRAFT] });
    await waitFor(() => expect(mounted.container.querySelector('[data-conformance-id="publish-card-approved"]')).not.toBeNull());
    return mounted;
  };
  const mountPaused = async () => {
    const mounted = await mountAllowed();
    await press(mounted.container, "Pause");
    runs("stopped");
    await mounted.rerenderPanel();
    expect(box(mounted.container)).toEqual(PAUSED);
    return mounted;
  };

  it("Pause clicked, not answered yet: the box still runs", async () => {
    const { container } = await mountAllowed();
    const answer = holdAnswer(cancelOrchestratorAction);
    await press(container, "Pause");
    const between = box(container);
    await answer({ ok: true });
    expect(between).toEqual(["Running", "Stopping the agent…", "Pausing…"]);
  });

  it.each(["running", "queued", "pending_approval"])("Pause accepted, the stream still says %s: the box is paused", async (status) => {
    const { container } = await mountAllowed(status);
    await press(container, "Pause");
    expect(cancelOrchestratorAction).toHaveBeenCalledWith(RUN_ID);
    expect(streamState.status).toBe(status);
    expect(box(container)).toEqual(PAUSED);
  });

  it("Pause refused: the box runs on", async () => {
    const { container } = await mountAllowed();
    const answer = holdAnswer(cancelOrchestratorAction);
    await press(container, "Pause");
    await answer({ ok: false, error: "Forbidden" });
    expect(toast.error, "The refusal is told").toHaveBeenCalledTimes(1);
    expect(box(container)).toEqual(WORKS);
  });

  it("Resume clicked, not answered yet: the box runs again", async () => {
    const { container } = await mountPaused();
    const answer = holdAnswer(resumeStoppedOrchestratorAction);
    await press(container, "Resume");
    expect(streamState.status).toBe("stopped");
    const between = box(container);
    await answer({ ok: true });
    expect(between).toEqual(["Running", "Resuming the agent…", "Pause"]);
  });

  it("Resume refused: the box stays paused", async () => {
    const { container } = await mountPaused();
    const answer = holdAnswer(resumeStoppedOrchestratorAction);
    await press(container, "Resume");
    await answer({ ok: false, error: "no-context" });
    expect(toast.error, "The refusal is told").toHaveBeenCalledTimes(1);
    expect(box(container)).toEqual(PAUSED);
  });

  it("Resume accepted before the stream reported the pause: the box runs", async () => {
    const { container } = await mountAllowed();
    await press(container, "Pause");
    expect(box(container)).toEqual(PAUSED);
    await press(container, "Resume");
    expect(resumeStoppedOrchestratorAction).toHaveBeenCalledWith(RUN_ID);
    expect(followRunAfterItsEnd).toHaveBeenCalledWith(RUN_ID, expect.any(Function));
    expect(streamState.status).toBe("running");
    expect(box(container)).toEqual(WORKS);
  });

  it.each([
    ["Allow", "approved", "approve"],
    ["Do not allow", "declined", "decline"],
  ])("%s clicked: the open card and no box until the answer, then the closed card and a box that agrees with itself", async (label, state, answer) => {
    publishStateMock.mockImplementation(async () => PENDING);
    const { container } = await mountPanel();
    await waitFor(() => expect(container.querySelectorAll(CARD)).toHaveLength(1));
    let give!: (outcome: string) => void;
    publishDecideMock.mockImplementationOnce(() => new Promise((done) => { give = done; }));
    await press(container, label);
    expect(publishDecideMock).toHaveBeenCalledWith({ runId: RUN_ID, decisionId: "d1", answer, note: "" });
    const open = [...container.querySelectorAll(CARD)].map((card) => card.getAttribute("data-lifecycle-card-state"));
    expect(open, "The open card stays").toEqual(["pending"]);
    expect(container.textContent).toContain("Allow this change outside Cinatra?");
    expect(titleOf(container), "No box beside the open card").toBeUndefined();
    publishStateMock.mockImplementation(async () => ({ ...PENDING, state, deciderName: "Ana", reason: null }));
    await act(async () => give("decided"));
    await waitFor(() => expect(container.querySelector(`[data-conformance-id="publish-card-${state}"]`)).not.toBeNull());
    const closed = [...container.querySelectorAll(CARD)].map((card) => card.getAttribute("data-lifecycle-card-state"));
    expect(closed, "Only the closed card").toEqual([state]);
    expect(streamState.status).toBe("pending_approval");
    expect(box(container)).toEqual(["Running", PROCESSING, "Pause"]);
  });

  it("a stop from elsewhere: the box runs until the stream says stopped, then the card 'Run stopped' takes its place", async () => {
    const { container, rerenderPanel } = await mountAllowed();
    expect(box(container)).toEqual(WORKS);
    runs("stopped");
    await rerenderPanel();
    const titles = [...container.querySelectorAll('[data-slot="card-title"]')].map((title) => title.textContent);
    expect(titles).toEqual(["Run stopped"]);
  });

  it("a read begun before a further question, whose answer lands after the run went on, brings no listed name back into the title", async () => {
    runs("running");
    publishStateMock.mockImplementation(async () => ({ ...PENDING, state: "approved", deciderName: "Ana" }));
    const { container, rerenderPanel } = await mountPanel({ initialStatus: "running", stepperSteps: [SETUP, DRAFT] });
    const card = () => container.querySelector('[data-conformance-id="publish-card-approved"]')?.textContent ?? "";
    await waitFor(() => expect(card()).toContain("Ana"));
    // The read begins while the run still works; the reads after it fail.
    let land: (() => void) | undefined;
    publishStateMock.mockImplementation(async () => {
      throw new Error("the card could not be read");
    });
    publishStateMock.mockImplementationOnce(() => new Promise((done) => {
      land = () => done({ ...PENDING, state: "approved", deciderName: "Ben" });
    }));
    await act(async () => {
      window.dispatchEvent(new Event("focus"));
    });
    expect(land, "The read has begun").toBeDefined();
    runs("pending_approval");
    streamState.interruptContext = STALE_GATE;
    await rerenderPanel();
    expect(container.textContent, "The further question").toContain(GATE_CARD_TEXT);
    runs("running");
    streamState.interruptContext = null;
    await rerenderPanel();
    // red-first-expect: The box after a further question
    expect(titleOf(container), "The box after a further question").toBe("Running");
    expect(card()).toContain("Ana");
    await act(async () => land!());
    // The late answer is taken: the card shows it, and the box still names no listed step.
    await waitFor(() => expect(card(), "The late answer").toContain("Ben"));
    expect(titleOf(container), "The box after the late answer").toBe("Running");
  });
});

// cinatra#4758: THE DECIDE DOOR on the stepper panel (a publishing flow run on the run page).
describe("OrchestratorStepperPanel's publish card decides (cinatra#4758)", () => {
  const button = (container: HTMLElement, label: string) =>
    [...container.querySelectorAll<HTMLButtonElement>(`${CARD} button`)].find((b) => b.textContent === label)!;

  it("a reader who may approve: Allow is live and sends through the session door; a second answer is reported", async () => {
    publishStateMock.mockImplementation(async () => PENDING);
    publishDecideMock.mockResolvedValue("not_open");
    const { container } = await mountPanel();
    await waitFor(() => expect(container.querySelectorAll(CARD)).toHaveLength(1));
    expect(button(container, "Allow").disabled).toBe(false);
    expect(button(container, "Do not allow").disabled).toBe(false);
    await act(async () => {
      fireEvent.click(button(container, "Allow"));
    });
    await waitFor(() => expect(container.textContent).toContain("This request is no longer open"));
    expect(publishDecideMock).toHaveBeenCalledWith({ runId: RUN_ID, decisionId: "d1", answer: "approve", note: "" });
  });

  it("the controls follow the reader: live for one who may approve, disabled with the reason for one who may only view", async () => {
    publishStateMock.mockImplementation(async () => PENDING);
    const decider = await mountPanel();
    await waitFor(() => expect(decider.container.querySelectorAll(CARD)).toHaveLength(1));
    expect(button(decider.container, "Allow").disabled).toBe(false);
    decider.unmount();
    publishStateMock.mockImplementation(async () => ({ ...PENDING, mayDecide: false }));
    const { container } = await mountPanel();
    await waitFor(() => expect(container.querySelectorAll(CARD)).toHaveLength(1));
    expect(button(container, "Allow").disabled).toBe(true);
    expect(button(container, "Do not allow").disabled).toBe(true);
    expect(container.textContent).toContain("Deciding whether this change is made needs approve access on the run");
  });
});
