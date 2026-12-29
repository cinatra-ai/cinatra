// @vitest-environment jsdom
/**
 * cinatra#4150 -- a run parked at a PUBLISH gate is `pending_approval` with no gate context and no generic review task
 * (publish-decision-actions.ts, `holdRunAtPublishGate`). The panel draws the publish card for it and must NOT also
 * draw the generic approval banner (its "Review approval" link, its loading line and its Re-check) beside the card.
 * A pause that is not a publish gate keeps the generic banner exactly as before.
 */
import React from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";

vi.mock("@cinatra-ai/sdk-ui", () => ({
  LoadingSpinner: () => null,
  PromptField: ({ placeholder }: { placeholder?: string }) => (
    <div data-testid="field-assist-prompt-stub">{placeholder}</div>
  ),
}));
vi.mock("sonner", () => ({
  toast: { error: vi.fn(), success: vi.fn() },
}));
vi.mock("lucide-react", () => {
  const StubIcon = () => null;
  return new Proxy(
    {} as Record<string, () => null>,
    {
      get: (_t, prop) => {
        if (prop === "__esModule") return true;
        if (prop === "then") return undefined;
        if (typeof prop === "symbol") return undefined;
        return StubIcon;
      },
      has: () => true,
      ownKeys: () => ["ArrowRight", "Check", "CheckCircle2", "ChevronDown", "Circle", "CircleDot", "ClipboardList", "ExternalLink", "Loader2", "XCircle", "default"],
      getOwnPropertyDescriptor: () => ({ enumerable: true, configurable: true, value: StubIcon }),
    },
  );
});

vi.mock("../hitl-actions", () => ({
  approveReviewTask: vi.fn(async () => undefined),
  rejectReviewTask: vi.fn(async () => undefined),
}));
vi.mock("../a2a-actions", () => ({
  getAgentBuilderTask: vi.fn(async () => null),
}));
vi.mock("../server-actions", () => ({
  getFieldRendererContextForAgentBuilderAction: vi.fn(async () => ({
    connectedApps: [],
    gmailAliases: [],
    runId: "run-9413",
  })),
  getAuditAvailabilityAction: vi.fn(async () => ({ visible: false, promptCount: 0, skillCount: 0 })),
  getSkillsForAgentAction: vi.fn(async () => []),
}));
vi.mock("../agent-ui-override-registry", () => ({
  agentUIOverrideRegistry: { resolve: () => null },
}));

const publishStateMock = vi.fn();
const publishDecideMock = vi.fn();
vi.mock("../publish-decision-card-actions", () => ({
  getPublishDecisionCardStateAction: (input: { runId: string }) => publishStateMock(input),
  decidePublishDecisionCardAction: (input: unknown) => publishDecideMock(input),
}));

const RUN_ID = "run-4150-gate";
const PENDING = {
  state: "pending",
  runId: RUN_ID,
  agentName: "Blog publisher",
  rows: [{ label: "Title", value: "Spring launch" }],
  decisionId: "d1",
  mayDecide: true,
};

// The stream's reading, mutable so a suite can move the run to another gate WITHOUT a status change, or set the run's
// status (a run resumed past a settled decision reads `running`).
const streamState = vi.hoisted(() => ({
  status: "pending_approval",
  interruptContext: null as null | Record<string, unknown>,
}));
vi.mock("../use-ag-ui-run-stream", () => ({
  useAgUiRunStream: vi.fn(() => ({
    status: streamState.status,
    error: null,
    presentationHint: null,
    isLive: true,
    interruptContext: streamState.interruptContext,
    streamedText: "",
  })),
}));

async function flush() {
  await act(async () => {
    await Promise.resolve();
    await new Promise((r) => setTimeout(r, 0));
    await Promise.resolve();
  });
}

type ReviewSlotReading = { ref: string | null; awaiting: boolean; producedReviewPark?: boolean; reviewTaskId?: string | null };

async function mountPanel(
  onRunChangeSignal?: (runId: string, signal: string) => void,
  reviewSlot?: ReviewSlotReading,
  status: string = "pending_approval",
) {
  streamState.status = status;
  const { AgenticRunPanel } = await import("../agentic-run-panel");
  const element = () => (
    <AgenticRunPanel
      runId={RUN_ID}
      initialStatus={status as "pending_approval"}
      initialError={null}
      initialMessages={[]}
      agUiEnabled={true}
      onRunChangeSignal={onRunChangeSignal}
      {...(reviewSlot ? { initialReviewGate: reviewSlot, readReviewSlot: async () => reviewSlot } : {})}
    />
  );
  const mounted = render(element());
  await flush();
  return { ...mounted, rerenderPanel: async () => { mounted.rerender(element()); await flush(); } };
}

beforeEach(() => {
  cleanup();
  publishStateMock.mockReset();
  streamState.status = "pending_approval";
  streamState.interruptContext = null;
});
afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

describe("AgenticRunPanel at a publish gate (cinatra#4150)", () => {
  const loading = (container: HTMLElement) => container.querySelectorAll('[data-conformance-id="publish-state-loading"]').length;

  it("draws the publish card and NOT the generic approval banner beside it", async () => {
    publishStateMock.mockImplementation(async () => PENDING);
    const mounted = await mountPanel();
    const cards = mounted.container.querySelectorAll('[data-lifecycle-card="publish_decision"]');
    expect(cards).toHaveLength(1);
    const plate = mounted.container.querySelector("[data-run-progress-panel]")!;
    expect(plate.contains(cards[0]!), "The open card stands in the run's box").toBe(true);
    expect(cards[0]!.getAttribute("data-lifecycle-card-host")).toBe("run_card");
    expect(loading(mounted.container)).toBe(0);
    expect(screen.getByRole("button", { name: "Allow" })).not.toBeNull();
    expect(cards[0]!.textContent).toContain("Spring launch");
    expect(screen.queryByRole("link", { name: "Review approval" })).toBeNull();
    expect(mounted.container.querySelector('[data-testid="hitl-recovery-state"]')).toBeNull();
    expect(mounted.container.textContent).not.toContain("awaiting human approval");
  });

  it("a pause that is NOT a publish gate keeps the generic approval banner", async () => {
    publishStateMock.mockImplementation(async () => ({ state: "none" }));
    const mounted = await mountPanel();
    expect(mounted.container.querySelector('[data-lifecycle-card="publish_decision"]')).toBeNull();
    expect(await screen.findByRole("link", { name: "Review approval" })).not.toBeNull();
    expect(mounted.container.querySelector('[data-testid="hitl-recovery-state"]')).not.toBeNull();
  });

  it("a first read that has not answered draws the loading reading and NOT the general box (cinatra#7876)", async () => {
    publishStateMock.mockImplementation(() => new Promise(() => {}));
    const mounted = await mountPanel();
    expect(loading(mounted.container)).toBe(1);
    expect(screen.queryByRole("link", { name: "Review approval" })).toBeNull();
    expect(mounted.container.querySelector('[data-testid="hitl-recovery-state"]')).toBeNull();
    expect(mounted.container.textContent).not.toContain("awaiting human approval");
    expect(screen.queryByRole("button", { name: "Re-check" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Allow" })).toBeNull();
  });

  it("a first read that answers no publish decision draws the general box and no loading reading", async () => {
    let answer: (value: unknown) => void = () => {};
    publishStateMock.mockImplementation(() => new Promise((resolve) => (answer = resolve)));
    const mounted = await mountPanel();
    expect(screen.queryByRole("link", { name: "Review approval" })).toBeNull();
    answer({ state: "none" });
    await flush();
    expect(screen.queryByRole("link", { name: "Review approval" })).not.toBeNull();
    expect(loading(mounted.container)).toBe(0);
  });

  it("a first read that fails draws the general box and no loading reading", async () => {
    publishStateMock.mockImplementation(async () => {
      throw new Error("unavailable");
    });
    const mounted = await mountPanel();
    expect(screen.queryByRole("link", { name: "Review approval" })).not.toBeNull();
    expect(mounted.container.querySelector('[data-testid="hitl-recovery-state"]')).not.toBeNull();
    expect(loading(mounted.container)).toBe(0);
  });

  // ONE READ DECIDES BOTH SURFACES. Successive reads disagree here (a transient fault reads as `none`), and every
  // later read fails, which keeps the last answer. Whatever the first answer is, exactly one surface draws.
  const surfaces = (container: HTMLElement) => ({
    card: container.querySelectorAll('[data-lifecycle-card="publish_decision"]').length,
    banner: screen.queryAllByRole("link", { name: "Review approval" }).length,
  });
  // The loading reading is a publish card too, so a test of an OPEN decision also reads the state the card shows.
  const cardState = (container: HTMLElement) =>
    container.querySelector('[data-lifecycle-card="publish_decision"]')?.getAttribute("data-lifecycle-card-state");

  it("a publish gate reached from an ORDINARY approval gate with NO status change re-reads and draws the card", async () => {
    // The run resumes from an ordinary approval gate and parks at its publish gate before any reading sees the
    // running state between them: the status is `pending_approval` both times. The card's read must still move.
    streamState.interruptContext = { schema: {}, xRenderer: "", values: {}, reviewTaskId: "task-ordinary-gate" };
    publishStateMock.mockImplementation(async () => ({ state: "none" }));
    const signals: string[] = [];
    const mounted = await mountPanel((_runId, signal) => signals.push(signal));
    expect(surfaces(mounted.container).card).toBe(0);
    const before = signals.at(-1);

    streamState.interruptContext = null;
    publishStateMock.mockImplementation(async () => PENDING);
    await mounted.rerenderPanel();
    expect(surfaces(mounted.container)).toEqual({ card: 1, banner: 0 });
    // The host is told too, so a host that owns the read (a conversation turn) re-reads on the same move.
    expect(signals.at(-1)).not.toBe(before);
  });

  it("a SECOND publish gate after a settled one, with no status change between them, re-reads on the run's next reading", async () => {
    // Gate 1 is approved and the card reads `approved`; the run resumes and parks at gate 2 before any reading sees it
    // running, and no gate context marks either pause. The run's next reading must re-read the card.
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const fetchMock = vi.fn(async () =>
      new Response(JSON.stringify({ status: "pending_approval", hitlContext: null, messages: [] }), { status: 200 }),
    );
    vi.stubGlobal("fetch", fetchMock);
    try {
      publishStateMock.mockImplementation(async () => ({ ...PENDING, state: "approved", deciderName: "Ana" }));
      const mounted = await mountPanel();
      expect(mounted.container.querySelector('[data-conformance-id="publish-card-approved"]')).not.toBeNull();

      publishStateMock.mockImplementation(async () => PENDING);
      await act(async () => {
        await vi.advanceTimersByTimeAsync(5_100);
      });
      await flush();
      expect(fetchMock).toHaveBeenCalled();
      const card = mounted.container.querySelector('[data-lifecycle-card="publish_decision"]');
      expect(card?.getAttribute("data-lifecycle-card-state")).toBe("pending");
      expect(surfaces(mounted.container)).toEqual({ card: 1, banner: 0 });
    } finally {
      vi.unstubAllGlobals();
      vi.useRealTimers();
    }
  });

  it("a publish gate opened LATER, after a `none` read between gates, with no signal change, draws the card on the read's next tick", async () => {
    // The review finding's timing on this panel: the ordinary gate clears, the read taken between gates answers
    // `none`, the status stays `pending_approval`, and the run's own reading does not land (the row read fails), so
    // the change signal the panel computes does not move when the publish decision opens afterwards.
    vi.useFakeTimers({ shouldAdvanceTime: true });
    vi.stubGlobal("fetch", vi.fn(async () => new Response("unavailable", { status: 503 })));
    try {
      streamState.interruptContext = { schema: {}, xRenderer: "", values: {}, reviewTaskId: "task-ordinary-gate" };
      publishStateMock.mockImplementation(async () => ({ state: "none" }));
      const signals: string[] = [];
      const mounted = await mountPanel((_runId, signal) => signals.push(signal));
      streamState.interruptContext = null;
      await mounted.rerenderPanel();
      expect(surfaces(mounted.container).card).toBe(0);
      const signalBetweenGates = signals.at(-1);

      publishStateMock.mockImplementation(async () => PENDING);
      await act(async () => {
        await vi.advanceTimersByTimeAsync(5_100);
      });
      await flush();
      expect(signals.at(-1)).toBe(signalBetweenGates);
      expect(surfaces(mounted.container)).toEqual({ card: 1, banner: 0 });
    } finally {
      vi.unstubAllGlobals();
      vi.useRealTimers();
    }
  });

  // ONE HELD-RUN CARD (the conversation turn's rule, the same `publishGateIsOpen`). A run parked at its publish gate is
  // parked there and nowhere else, so a gate reading the panel still holds (a stream or row reading that has not
  // caught up) is stale while the publish read positively answers `pending`: the publish card is the only surface.
  const HITL_GATE = {
    schema: { type: "object", properties: { answer: { type: "string" } } },
    xRenderer: "cinatra.schema-field:output",
    values: {},
    fieldName: "answer",
    reviewTaskId: "task-hitl-question",
  };
  const held = (container: HTMLElement) => ({
    ...surfaces(container),
    hitl: container.querySelectorAll('[data-lifecycle-card="agent_hitl_screen"]').length,
  });

  it("a STALE hitl question beside an OPEN publish decision: only the publish card draws", async () => {
    streamState.interruptContext = HITL_GATE;
    publishStateMock.mockImplementation(async () => PENDING);
    const mounted = await mountPanel();
    expect(held(mounted.container)).toEqual({ card: 1, banner: 0, hitl: 0 });
  });

  it("a STALE ordinary approval gate beside an OPEN publish decision: only the publish card draws", async () => {
    streamState.interruptContext = { schema: {}, xRenderer: "", values: {}, reviewTaskId: "task-ordinary-gate" };
    publishStateMock.mockImplementation(async () => PENDING);
    const mounted = await mountPanel();
    expect(held(mounted.container)).toEqual({ card: 1, banner: 0, hitl: 0 });
    expect(cardState(mounted.container)).toBe("pending");
  });

  it("an hitl question with NO open publish decision keeps its hitl screen", async () => {
    streamState.interruptContext = HITL_GATE;
    publishStateMock.mockImplementation(async () => ({ state: "none" }));
    const mounted = await mountPanel();
    expect(held(mounted.container)).toEqual({ card: 0, banner: 0, hitl: 1 });
  });

  // A STALE PRODUCED-REVIEW READING (the shared reader retains the park flag and the review ref across dropped
  // readings by design) while the status stays `pending_approval` and the run has moved on to its publish gate.
  const STALE_PRODUCED_REVIEW: ReviewSlotReading = {
    ref: "review-ref-stale",
    awaiting: false,
    producedReviewPark: true,
    reviewTaskId: "task-produced-review",
  };
  const reviewArm = (container: HTMLElement) => ({
    slot: container.querySelectorAll("[data-run-review-slot]").length,
    review: container.querySelectorAll('[data-lifecycle-card="artifact_review_gate"]').length,
  });

  it("a STALE produced-review park and ref beside an OPEN publish decision: only the publish card draws", async () => {
    publishStateMock.mockImplementation(async () => PENDING);
    const mounted = await mountPanel(undefined, STALE_PRODUCED_REVIEW);
    expect(held(mounted.container)).toEqual({ card: 1, banner: 0, hitl: 0 });
    expect(reviewArm(mounted.container)).toEqual({ slot: 0, review: 0 });
  });

  it("a STALE produced-review park with no ref yet beside an OPEN publish decision: no working box, only the card", async () => {
    publishStateMock.mockImplementation(async () => PENDING);
    const mounted = await mountPanel(undefined, { ...STALE_PRODUCED_REVIEW, ref: null });
    expect(held(mounted.container)).toEqual({ card: 1, banner: 0, hitl: 0 });
    expect(reviewArm(mounted.container).slot).toBe(0);
  });

  it("the same produced-review park with NO open publish decision keeps its review slot and draws no publish card", async () => {
    publishStateMock.mockImplementation(async () => ({ state: "none" }));
    const mounted = await mountPanel(undefined, STALE_PRODUCED_REVIEW);
    expect(mounted.container.querySelector('[data-lifecycle-card="publish_decision"]')).toBeNull();
    expect(reviewArm(mounted.container).slot).toBe(1);
  });

  it("reads pending then none: the card draws and the banner does not", async () => {
    publishStateMock
      .mockImplementationOnce(async () => PENDING)
      .mockImplementationOnce(async () => ({ state: "none" }))
      .mockImplementation(async () => {
        throw new Error("transient");
      });
    const mounted = await mountPanel();
    expect(surfaces(mounted.container)).toEqual({ card: 1, banner: 0 });
    expect(cardState(mounted.container)).toBe("pending");
  });

  it("reads none then pending: the banner draws and the card does not", async () => {
    publishStateMock
      .mockImplementationOnce(async () => ({ state: "none" }))
      .mockImplementationOnce(async () => PENDING)
      .mockImplementation(async () => {
        throw new Error("transient");
      });
    const mounted = await mountPanel();
    expect(surfaces(mounted.container)).toEqual({ card: 0, banner: 1 });
  });

  it("a FAILED read with no earlier answer keeps the generic banner: never neither surface", async () => {
    publishStateMock.mockImplementation(async () => {
      throw new Error("transient");
    });
    const mounted = await mountPanel();
    expect(surfaces(mounted.container)).toEqual({ card: 0, banner: 1 });
  });
  // THE READ IS THE TRUTH FOR "PARKED AT ITS PUBLISH GATE". The decision is written before the run's status moves, and
  // the panel's status is refreshed apart from the read, so a `pending` read beside a `running` status is the same
  // pause: exactly the publish card, never the working box, the review surface or a settled reading beside it.
  it("a `pending` read while the panel's status still reads `running`: only the publish card, no working box", async () => {
    publishStateMock.mockImplementation(async () => PENDING);
    const mounted = await mountPanel(undefined, undefined, "running");
    expect(held(mounted.container)).toEqual({ card: 1, banner: 0, hitl: 0 });
    expect(mounted.container.querySelector('[data-lifecycle-card="publish_decision"]')!.getAttribute("data-lifecycle-card-state")).toBe("pending");
    expect(reviewArm(mounted.container)).toEqual({ slot: 0, review: 0 });
  });

  it("a `pending` read while the panel's status reads `running` beside a review surface: only the publish card", async () => {
    publishStateMock.mockImplementation(async () => PENDING);
    const mounted = await mountPanel(undefined, STALE_PRODUCED_REVIEW, "running");
    expect(held(mounted.container)).toEqual({ card: 1, banner: 0, hitl: 0 });
    expect(reviewArm(mounted.container)).toEqual({ slot: 0, review: 0 });
  });

  it("a `pending` read for a run that has ENDED is no open gate: no publish card", async () => {
    publishStateMock.mockImplementation(async () => PENDING);
    const mounted = await mountPanel(undefined, undefined, "stopped");
    expect(mounted.container.querySelector('[data-lifecycle-card="publish_decision"]')).toBeNull();
  });

  // A SETTLED DECISION IS A RECORD (the stepper's rule): it keeps its reading in place while the run resumes and works,
  // beside the working or review surface, and in every later state; drawn once.
  const SETTLED_CARD = (container: HTMLElement, marker: string) => ({
    card: container.querySelectorAll('[data-lifecycle-card="publish_decision"]').length,
    marker: container.querySelectorAll(`[data-conformance-id="${marker}"]`).length,
  });

  it("a SETTLED allowed decision stays drawn, once, while the resumed run is running", async () => {
    publishStateMock.mockImplementation(async () => ({ ...PENDING, state: "approved", deciderName: "Ana" }));
    const mounted = await mountPanel(undefined, undefined, "running");
    expect(SETTLED_CARD(mounted.container, "publish-card-approved")).toEqual({ card: 1, marker: 1 });
    expect(reviewArm(mounted.container).slot).toBe(1);
  });

  it("a SETTLED allowed decision stays drawn, once, beside a review surface", async () => {
    publishStateMock.mockImplementation(async () => ({ ...PENDING, state: "approved", deciderName: "Ana" }));
    const mounted = await mountPanel(undefined, STALE_PRODUCED_REVIEW);
    expect(SETTLED_CARD(mounted.container, "publish-card-approved")).toEqual({ card: 1, marker: 1 });
    expect(reviewArm(mounted.container).slot).toBe(1);
  });

  it("a SETTLED declined decision stays drawn, once, while the run is running", async () => {
    publishStateMock.mockImplementation(async () => ({ ...PENDING, state: "declined", deciderName: "Ana", reason: null }));
    const mounted = await mountPanel(undefined, undefined, "running");
    expect(SETTLED_CARD(mounted.container, "publish-card-declined")).toEqual({ card: 1, marker: 1 });
  });

  // cinatra#7954: the closed card stands above the box that says how the run ended, not inside it.
  it.each([["approved", "completed"], ["declined", "stopped"], ["expired", "stopped"]])("a decision that reads %s stands above the box of the ended run", async (state, status) => {
    publishStateMock.mockImplementation(async () => ({ ...PENDING, state, deciderName: "Ana", reason: null }));
    const mounted = await mountPanel(undefined, undefined, status);
    expect(SETTLED_CARD(mounted.container, `publish-card-${state}`)).toEqual({ card: 1, marker: 1 });
    const card = mounted.container.querySelector('[data-lifecycle-card="publish_decision"]')!;
    const box = mounted.container.querySelector("[data-run-progress-panel]")!;
    // Exactly "after": neither stands inside the other.
    // red-first-expect: The run's box follows the closed card
    expect(card.compareDocumentPosition(box), "The run's box follows the closed card").toBe(Node.DOCUMENT_POSITION_FOLLOWING);
  });

  it("a SETTLED declined decision keeps its record, once, after the run has ended", async () => {
    publishStateMock.mockImplementation(async () => ({ ...PENDING, state: "declined", deciderName: "Ana", reason: null }));
    const mounted = await mountPanel(undefined, undefined, "stopped");
    expect(SETTLED_CARD(mounted.container, "publish-card-declined")).toEqual({ card: 1, marker: 1 });
  });
});

// cinatra#4758: THE DECIDE DOOR on the run panel. A reader who may approve sees Allow, Do not allow and the note live,
// and an answer goes through the session action; a reader who may view but not decide gets both controls disabled.
describe("AgenticRunPanel's publish card decides (cinatra#4758)", () => {
  const button = (container: HTMLElement, label: string) =>
    [...container.querySelectorAll<HTMLButtonElement>(`[data-lifecycle-card="publish_decision"] button`)].find(
      (b) => b.textContent === label,
    )!;

  it("a reader who may approve: both controls and the note are live, and Allow sends through the session door", async () => {
    publishStateMock.mockImplementation(async () => PENDING);
    publishDecideMock.mockResolvedValue("decided");
    const mounted = await mountPanel();
    expect(button(mounted.container, "Allow").disabled).toBe(false);
    expect(button(mounted.container, "Do not allow").disabled).toBe(false);
    expect(mounted.container.querySelector<HTMLTextAreaElement>('[data-lifecycle-card="publish_decision"] textarea')!.disabled).toBe(false);
    await act(async () => {
      fireEvent.click(button(mounted.container, "Allow"));
    });
    await flush();
    expect(publishDecideMock).toHaveBeenCalledWith({ runId: RUN_ID, decisionId: "d1", answer: "approve", note: "" });
  });

  it("Do not allow sends the note through the session door", async () => {
    publishStateMock.mockImplementation(async () => PENDING);
    publishDecideMock.mockResolvedValue("decided");
    const mounted = await mountPanel();
    const note = mounted.container.querySelector<HTMLTextAreaElement>('[data-lifecycle-card="publish_decision"] textarea')!;
    fireEvent.change(note, { target: { value: "Not ready yet." } });
    await act(async () => {
      fireEvent.click(button(mounted.container, "Do not allow"));
    });
    await flush();
    expect(publishDecideMock).toHaveBeenCalledWith({ runId: RUN_ID, decisionId: "d1", answer: "decline", note: "Not ready yet." });
  });

  it("the controls follow the reader: live for one who may approve, disabled with the reason for one who may only view", async () => {
    publishStateMock.mockImplementation(async () => PENDING);
    const decider = await mountPanel();
    expect(button(decider.container, "Allow").disabled).toBe(false);
    expect(decider.container.textContent).not.toContain("needs approve access on the run");
    cleanup();
    publishStateMock.mockImplementation(async () => ({ ...PENDING, mayDecide: false }));
    const mounted = await mountPanel();
    expect(button(mounted.container, "Allow").disabled).toBe(true);
    expect(button(mounted.container, "Do not allow").disabled).toBe(true);
    expect(mounted.container.textContent).toContain("Deciding whether this change is made needs approve access on the run");
  });
});
