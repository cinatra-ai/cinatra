// @vitest-environment jsdom
/**
 * cinatra#7462: the run page of a stopped run, still open when a person resumes the run: it reads the run's log again after
 * the last entry it read, and draws the run as working as soon as its start is there. The stream hook is the real one.
 */
import React from "react";
import { act, cleanup, fireEvent, render, renderHook, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/cinatra-toast", () => ({ toast: { success: vi.fn(), error: vi.fn() } }));
vi.mock("next/navigation", () => ({
  useRouter: () => ({ push: vi.fn(), replace: vi.fn(), refresh: vi.fn() }),
  usePathname: () => "/agents",
  useSearchParams: () => new URLSearchParams(),
}));
vi.mock("../orchestrator-actions", () => ({
  cancelOrchestratorAction: vi.fn(async () => ({ ok: true })),
  canResumeStoppedOrchestratorAction: vi.fn(async () => true),
  resumeStoppedOrchestratorAction: vi.fn(),
}));
vi.mock("../run-actions", () => ({
  startDevChildPreviewRun: vi.fn(async () => ({ ok: false })),
  buildSubmissionMapByStepIndex: vi.fn(async () => []),
  readRunOutputEvidence: vi.fn(async () => ({ ok: true, outputs: [], hasTranscript: false, hasStepResults: false })),
}));
vi.mock("../run-recommendation-actions", () => ({
  getRunRecommendationHoldStateAction: vi.fn(async () => ({ state: "none" })),
  decideRunRecommendationAction: vi.fn(async () => ({ ok: true })),
}));
vi.mock("../hitl-actions", () => ({ approveReviewTask: vi.fn(async () => ({ ok: true })) }));
vi.mock("../server-actions", () => ({
  getFieldRendererContextForAgentBuilderAction: vi.fn(async () => ({})),
  getSkillsForAgentAction: vi.fn(async () => []),
}));
vi.mock("../use-runtime-field-renderer-bindings", () => ({ useRuntimeFieldRendererBindings: () => ({ bindings: {}, loading: false }) }));
vi.mock("../review-gate-card", () => ({ LIFECYCLE_VIEW_SCHEMA_VERSION: 1, ReviewGateCard: () => null }));

import { toast } from "@/lib/cinatra-toast";
import { cancelOrchestratorAction, resumeStoppedOrchestratorAction } from "../orchestrator-actions";
import { OrchestratorStepperPanel } from "../orchestrator-stepper-panel";
import { followRunAfterItsEnd, useAgUiRunStream } from "../use-ag-ui-run-stream";

const RUN = "run-7462";
const STREAM = `/api/agents/runs/${RUN}/stream`;

class Source {
  static all: Source[] = [];
  onmessage: ((event: MessageEvent<string>) => void) | null = null;
  named: ((event: MessageEvent<string>) => void) | null = null;
  close = vi.fn();
  constructor(readonly url: string) { Source.all.push(this); }
  addEventListener(_name: string, listener: (event: MessageEvent<string>) => void) { this.named = listener; }
  says(id: string, event: Record<string, unknown>) {
    act(() => this.onmessage?.(new MessageEvent("message", { data: JSON.stringify(event), lastEventId: id })));
  }
  draws(id: string, message: Record<string, unknown>) {
    act(() => this.named?.(new MessageEvent("a2ui", { data: JSON.stringify(message), lastEventId: id })));
  }
}
const stopped = { type: "RUN_FINISHED", status: "stopped" };
const panel = {
  runId: RUN, agentId: "fixture-vendor/made-up-agent", agentPackageName: "@fixture-vendor/made-up-agent", agUiEnabled: true, initialError: null, inputParams: {},
  stepperSteps: [{ index: 1, stepNumber: 0, label: "Setup", xRenderer: "grouped-setup-form" }], templateId: "tpl", templateName: "Made-up agent",
};

beforeEach(() => {
  Source.all = [];
  vi.stubGlobal("EventSource", Source);
  vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({ reviewGate: { ref: null, awaiting: false } }), { status: 200, headers: { "Content-Type": "application/json" } })));
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); vi.clearAllMocks(); });

describe("the open page of a stopped run", () => {
  it.each(["the stopped card", "the pause of this page"])("draws the run as working once it started again, before the flow has answered: Resume of %s", async (where) => {
    let answer!: (result: { ok: true }) => void;
    vi.mocked(resumeStoppedOrchestratorAction).mockReturnValueOnce(new Promise((done) => (answer = done)));
    const loadedStopped = where === "the stopped card";
    render(<OrchestratorStepperPanel {...panel} initialStatus={loadedStopped ? "stopped" : "running"} lgThreadId={loadedStopped ? "ctx-1" : null} />);
    Source.all[0].says("1-0", { type: "RUN_STARTED" });
    if (!loadedStopped) fireEvent.click(await screen.findByRole("button", { name: "Pause" }));
    Source.all[0].says("2-0", stopped);
    fireEvent.click(await screen.findByRole("button", { name: "Resume" }));
    await waitFor(() => expect(Source.all.map(({ url }) => url)).toEqual([STREAM, `${STREAM}?after=2-0`]));
    Source.all[1].says("3-0", { type: "RUN_STARTED" });
    expect(await screen.findByRole("button", { name: "Pause" })).toBeTruthy();
    expect(screen.queryByText("Run stopped")).toBeNull();
    expect(screen.queryByText("Agent paused at current step.")).toBeNull();
    await act(async () => answer({ ok: true }));
    expect(toast.error).not.toHaveBeenCalled();
  });
});

describe("a Pause or a Resume whose answer comes after the run has started again", () => {
  const press = async (name: string) => fireEvent.click(await screen.findByRole("button", { name }));
  const answerLater = (action: typeof cancelOrchestratorAction | typeof resumeStoppedOrchestratorAction) => {
    let answer!: (result: { ok: true }) => void;
    vi.mocked(action).mockReturnValueOnce(new Promise((done) => (answer = done)));
    return () => act(async () => answer({ ok: true }));
  };
  const open = () => {
    render(<OrchestratorStepperPanel {...panel} initialStatus="running" lgThreadId={null} />);
    Source.all[0].says("1-0", { type: "RUN_STARTED" });
  };
  const expectWorking = () => {
    expect(screen.queryByRole("button", { name: "Pause" })?.hasAttribute("disabled")).toBe(false);
    expect(screen.queryByRole("button", { name: "Resume" })).toBeNull();
    for (const text of ["Stopping the agent…", "Resuming the agent…", "Agent paused at current step.", "Run stopped"]) expect(screen.queryByText(text)).toBeNull();
  };

  const steps = [...panel.stepperSteps, { index: 2, stepNumber: 1, label: "Draft", xRenderer: "question" }];
  const expectPaused = () => waitFor(() => expect(screen.queryByText("Agent paused at current step.")).not.toBeNull());

  it("draws the run as working when the Pause is answered last", async () => {
    const pauseAnswers = answerLater(cancelOrchestratorAction);
    const resumeAnswers = answerLater(resumeStoppedOrchestratorAction);
    open();
    await press("Pause");
    Source.all[0].says("2-0", stopped);
    await press("Resume");
    await waitFor(() => expect(Source.all).toHaveLength(2));
    Source.all[1].says("3-0", { type: "RUN_STARTED" });
    expectWorking();
    await pauseAnswers();
    expectWorking();
    await resumeAnswers();
    expectWorking();
  });

  it("draws the run as working when the Pause is answered while the Resume is under way", async () => {
    const pauseAnswers = answerLater(cancelOrchestratorAction);
    const resumeAnswers = answerLater(resumeStoppedOrchestratorAction);
    open();
    await press("Pause");
    Source.all[0].says("2-0", stopped);
    await press("Resume");
    await pauseAnswers();
    await waitFor(() => expect(Source.all).toHaveLength(2));
    Source.all[1].says("3-0", { type: "RUN_STARTED" });
    expectWorking();
    await resumeAnswers();
    expectWorking();
  });

  it.each(["before", "after"])("does not stay paused when the start and the next question are read together, %s the Resume is answered", async (when) => {
    const resumeAnswers = answerLater(resumeStoppedOrchestratorAction);
    open();
    await press("Pause");
    Source.all[0].says("2-0", stopped);
    await expectPaused();
    await press("Resume");
    await waitFor(() => expect(Source.all).toHaveLength(2));
    if (when === "after") await resumeAnswers();
    const next = Source.all.at(-1)!;
    act(() => {
      next.says("3-0", { type: "RUN_STARTED" });
      next.says("4-0", { type: "INTERRUPT", reviewTaskId: "wayflow-task-2", xRenderer: "question", schema: { type: "object" }, values: {} });
    });
    await resumeAnswers();
    next.says("5-0", { type: "RESUME" });
    await waitFor(() => expect(screen.queryByText("Processing response…")).not.toBeNull());
    expectWorking();
  });

  it.each(["before", "after"])("keeps the Pause of a queued run whose first start is read %s the Pause is answered", async (when) => {
    const pauseAnswers = answerLater(cancelOrchestratorAction);
    render(<OrchestratorStepperPanel {...panel} stepperSteps={steps} initialStatus="queued" lgThreadId={null} />);
    await press("Pause");
    if (when === "after") await pauseAnswers();
    Source.all[0].says("1-0", { type: "RUN_STARTED" });
    if (when === "before") {
      expect(screen.queryByRole("button", { name: "Pausing…" })?.hasAttribute("disabled")).toBe(true);
      await pauseAnswers();
    }
    await expectPaused();
    Source.all[0].says("2-0", stopped);
    await expectPaused();
    expect(screen.queryByText("Run stopped")).toBeNull();
    expect(document.querySelector('[data-rail-step-number="1"]')?.getAttribute("data-rail-status")).toBe("pending");
  });

  it("keeps a second Pause when the Resume of the first is answered last and no stop was read", async () => {
    const resumeAnswers = answerLater(resumeStoppedOrchestratorAction);
    open();
    await press("Pause");
    await expectPaused();
    await press("Resume");
    await press("Pause");
    await resumeAnswers();
    await expectPaused();
    expect(screen.queryByRole("button", { name: "Pause" })).toBeNull();
  });

  it("draws the run as paused after a second Pause when the Resume is answered last", async () => {
    const resumeAnswers = answerLater(resumeStoppedOrchestratorAction);
    open();
    await press("Pause");
    Source.all[0].says("2-0", stopped);
    await expectPaused();
    await press("Resume");
    await waitFor(() => expect(Source.all).toHaveLength(2));
    Source.all[1].says("3-0", { type: "RUN_STARTED" });
    expectWorking();
    await press("Pause");
    await expectPaused();
    await resumeAnswers();
    await expectPaused();
    expect(screen.queryByRole("button", { name: "Pause" })).toBeNull();
  });
});

describe("the page of a run that was stopped without an end in its log", () => {
  it("draws the run as working once it started again", async () => {
    let row = "stopped";
    vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({ status: row, reviewGate: { ref: null, awaiting: false } }), { status: 200, headers: { "Content-Type": "application/json" } })));
    vi.mocked(resumeStoppedOrchestratorAction).mockReturnValueOnce(new Promise(() => {}));
    render(<OrchestratorStepperPanel {...panel} initialStatus="stopped" lgThreadId="ctx-1" />);
    Source.all[0].says("1-0", { type: "RUN_STARTED" });
    fireEvent.click(await screen.findByRole("button", { name: "Resume" }));
    row = "running";
    Source.all[0].says("2-0", { type: "RUN_STARTED" });
    expect(await screen.findByRole("button", { name: "Pause" })).toBeTruthy();
    expect(screen.queryByText("Run stopped")).toBeNull();
  });
});

describe("the run's stream on a page", () => {
  const open = () => renderHook(() => useAgUiRunStream(RUN, { enabled: true, initialStatus: "running" })).result;
  const urls = () => Source.all.map(({ url }) => url);
  const last = () => Source.all.at(-1)!;
  /** A resume of this run that is under way; the function it gives settles it. */
  function resuming() {
    let settle!: (result: string) => void;
    const resumed = followRunAfterItsEnd(RUN, () => new Promise<string>((done) => (settle = done)));
    return (result = "ok") => act(async () => { settle(result); expect(await resumed).toBe(result); });
  }

  it("goes on after the last entry each time the run goes on after an end, and keeps what it has", async () => {
    const page = open();
    last().says("1-0", { type: "TEXT_MESSAGE_CONTENT", delta: "Before." });
    last().says("2-0", stopped);
    const settle = resuming();
    last().says("3-0", { type: "RUN_STARTED" });
    last().says("4-0", { type: "TEXT_MESSAGE_CONTENT", delta: " After." });
    expect(page.current).toMatchObject({ status: "running", streamedText: "Before. After." });
    await settle();
    last().says("5-0", stopped);
    expect(page.current.status).toBe("stopped");
    resuming();
    last().says("6-0", { type: "RUN_STARTED" });
    expect(page.current.status).toBe("running");
    expect(urls()).toEqual([STREAM, `${STREAM}?after=2-0`, `${STREAM}?after=5-0`]);
    expect(Source.all.map(({ close }) => close.mock.calls.length)).toEqual([1, 1, 0]);
  });

  it("goes on too when the old start and end are read only after Resume was pressed", () => {
    const page = open();
    resuming();
    last().says("1-0", { type: "RUN_STARTED" });
    last().says("2-0", stopped);
    expect(urls()).toEqual([STREAM, `${STREAM}?after=2-0`]);
    last().says("3-0", { type: "RUN_STARTED" });
    expect(page.current.status).toBe("running");
  });

  it("goes on while one of two resumes is still under way", async () => {
    open();
    last().says("1-0", stopped);
    const settle = resuming();
    resuming();
    await settle();
    last().says("1-0", stopped);
    expect(urls().at(-1)).toBe(`${STREAM}?after=1-0`);
    expect(last().close).not.toHaveBeenCalled();
  });

  // The server sends the end again when it is the run's last, and what follows it when it is not.
  it.each([
    ["was refused, and the old end is the last", "refused", [["2-0", stopped]], "stopped", 1],
    ["ended the run", "ok", [["2-0", { type: "RUN_FINISHED" }]], "completed", 1],
    ["answered before its start was read", "ok", [["3-0", { type: "RUN_STARTED" }]], "running", 0],
  ] as const)("asks again from before the last end once the resume %s", async (_what, result, sent, status, closed) => {
    const page = open();
    last().says("1-0", { type: "RUN_STARTED" });
    const settle = resuming();
    last().says("2-0", result === "refused" || status === "running" ? stopped : { type: "RUN_FINISHED" });
    await settle(result);
    expect(urls()).toEqual([STREAM, `${STREAM}?after=2-0`, `${STREAM}?after=1-0`]);
    for (const [id, event] of sent) last().says(id, event);
    expect(page.current.status).toBe(status);
    expect(Source.all.map(({ close }) => close.mock.calls.length)).toEqual([1, 1, closed]);
  });

  it("opens no second stream while the first is at no end, and none for a run no page shows or a page that was left", async () => {
    const page = renderHook(() => useAgUiRunStream(RUN, { enabled: true, initialStatus: "running" }));
    last().says("1-0", { type: "RUN_STARTED" });
    await resuming()();
    expect(await followRunAfterItsEnd("run-other", async () => "ok")).toBe("ok");
    expect(urls()).toHaveLength(1);
    last().says("2-0", stopped);
    const settle = resuming();
    page.unmount();
    await settle();
    expect(urls()).toHaveLength(2);
  });

  it("drops the surfaces of before a start, whose end the log passes over", () => {
    const page = open();
    const surfaceId = `${RUN}:made-up`;
    Source.all[0].draws("1-0", { version: "v0.9", createSurface: { surfaceId, catalogId: "made-up" } });
    expect(Object.keys(page.current.a2uiSurfaces)).toEqual([surfaceId]);
    Source.all[0].says("2-0", { type: "RUN_STARTED" });
    expect(page.current.a2uiSurfaces).toEqual({});
  });
});
