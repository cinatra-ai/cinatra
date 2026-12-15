// @vitest-environment jsdom
// WHAT A PERSON ENTERED INTO A PAUSED STEP SURVIVES (cinatra#5649): the picks
// of a choice surface and the values of a form surface are kept by the host's
// box (the step card's `AgentHitlScreenCarry`), for the gate and the creation of
// its surface, so they outlive an unmount and a new mount of the shared mount
// (a card its host moves) and a send that failed after the answered step was
// hidden. A surface of another gate or created again starts fresh. A step's own
// screen that a person typed into keeps the step when its surface arrives late.
// Made-up steps only.
//
// red-first-expect: what a person entered into the step is kept
// red-first-pin: a surface created again or of another gate starts fresh
import React from "react";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, waitFor } from "@testing-library/react";
import { readA2UiFrame } from "@cinatra-ai/agent-ui-protocol";
import { translateChoiceGateToA2Ui, translateFormStepToA2Ui } from "@cinatra-ai/agent-ui-protocol/choice-translator";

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

const gateSend = vi.hoisted(() => ({ approveReviewTask: vi.fn(async (...args: unknown[]): Promise<unknown> => {
  void args;
  return { ok: true };
}) }));
vi.mock("../hitl-actions", () => ({
  approveReviewTask: (...args: unknown[]) => gateSend.approveReviewTask(...args),
  rejectReviewTask: vi.fn(async () => undefined),
}));
vi.mock("../a2a-actions", () => ({ getAgentBuilderTask: vi.fn(async () => null) }));
vi.mock("../agent-hitl-screen-actions", () => ({ getAgentHitlScreenStateAction: vi.fn(async () => null) }));
vi.mock("../server-actions", () => ({
  getFieldRendererContextForAgentBuilderAction: vi.fn(async () => ({ connectedApps: [], gmailAliases: [], runId: "run-5649-entered" })),
  getAuditAvailabilityAction: vi.fn(async () => ({ visible: false, promptCount: 0, skillCount: 0 })),
  getSkillsForAgentAction: vi.fn(async () => []),
  getRuntimeFieldRendererBindingsAction: vi.fn(async () => []),
}));
vi.mock("../agent-ui-override-registry", () => ({ agentUIOverrideRegistry: { resolve: () => null } }));
vi.mock("next/navigation", () => ({ useRouter: () => ({ push: vi.fn(), replace: vi.fn(), refresh: vi.fn() }) }));

const stream = vi.hoisted(() => ({ current: null as unknown }));
vi.mock("../use-ag-ui-run-stream", () => ({
  useAgUiRunStream: () => stream.current,
}));

import { ensureDefaultFieldRenderersRegistered } from "../register-default-renderers";
import { SCHEMA_FIELD_FALLBACK_RENDERER_ID } from "../agent-builder-ids";
import { readSchemaFieldGateForm } from "../hitl-gate-submit";
import * as shared from "../agent-hitl-screen-card";

type Any = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any
const RUN = "run-5649-entered";
const KEPT = "what a person entered into the step is kept";
const ROWS = [
  { id: "row-a", title: "Quill one" },
  { id: "row-b", title: "Quill two" },
];
const NOTE = { type: "object", properties: { note: { type: "string", title: "Zorbel note" } }, "x-renderer": SCHEMA_FIELD_FALLBACK_RENDERER_ID };

const sid = (task: string) => `${RUN}:hitl:${task}`;
/** A choice step's frames, as the run stream keeps them; each call is a new creation. */
const choiceFrames = (task: string) =>
  translateChoiceGateToA2Ui({ surfaceId: sid(task), question: "Which quill?", rows: ROWS, selection: "several", minSelected: 1, emptyText: "None yet.", read: "ok", submitAction: { name: "submit", label: "Continue" } }).map((m) =>
    readA2UiFrame(m, RUN),
  );
/** A plain input step's form frames, as the run stream keeps them; each call is a new creation. */
function formFrames(task: string): unknown[] {
  const step = readSchemaFieldGateForm({ schema: NOTE, values: {}, reviewTaskId: task });
  if (step === null) throw new Error("the step has no form");
  return translateFormStepToA2Ui(sid(task), step)!.map((m) => readA2UiFrame(m, RUN));
}
const choiceGate = (task: string) => ({ reviewTaskId: task, xRenderer: SCHEMA_FIELD_FALLBACK_RENDERER_ID, fieldName: null, inputSchema: { type: "object", properties: {} }, currentValues: {} });
const formGate = (task: string) => ({ reviewTaskId: task, xRenderer: SCHEMA_FIELD_FALLBACK_RENDERER_ID, fieldName: null, inputSchema: NOTE, currentValues: {} });

const region = () => document.querySelector<HTMLElement>("[data-a2ui-gate-surface]");
const textIn = (root: ParentNode | null) => root?.querySelector<HTMLInputElement>("input[type=text], textarea") ?? null;
function boxOf(title: string): HTMLElement {
  const label = Array.from(region()!.querySelectorAll("label")).find((l) => l.textContent === title)!;
  return document.getElementById(label.htmlFor)!;
}
const continueOn = (root: ParentNode | null) => Array.from(root?.querySelectorAll<HTMLButtonElement>("button") ?? []).find((b) => b.textContent === "Continue")!;

beforeEach(() => {
  ensureDefaultFieldRenderersRegistered();
  stream.current = null;
  gateSend.approveReviewTask.mockImplementation(async () => ({ ok: true }));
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

/** Draws the shared mount with a box, as a host that outlives it does. */
function mount(surface: shared.GateSurface, gate: shared.GateSurfaceGate, box: shared.AgentHitlScreenCarrier) {
  return render(<shared.GateSurfaceMount surface={surface} gate={gate} submitting={false} onSend={vi.fn()} carry={{ carrier: box, runId: RUN }} />);
}

describe("the shared mount keeps what a person entered in its host's box", () => {
  it("an unmount and a new mount keep the picks of a choice and the values of a form", () => {
    const box: shared.AgentHitlScreenCarrier = { current: null };
    const choice = { kind: "choice" as const, frames: choiceFrames("gate-c") };
    const first = mount(choice, choiceGate("gate-c"), box);
    fireEvent.click(boxOf("Quill two"));
    first.unmount();
    mount(choice, choiceGate("gate-c"), box);
    expect(boxOf("Quill two").getAttribute("aria-checked"), KEPT).toBe("true");
    expect(boxOf("Quill one").getAttribute("aria-checked")).toBe("false");
    cleanup();

    const frames = formFrames("gate-f");
    const picked = shared.selectGateSurface({ runId: RUN, gate: formGate("gate-f"), surfaces: { [sid("gate-f")]: frames } })!;
    const form = mount(picked, formGate("gate-f"), box);
    fireEvent.change(textIn(region())!, { target: { value: "Ada typed" } });
    form.unmount();
    mount(picked, formGate("gate-f"), box);
    expect(textIn(region())!.value, KEPT).toBe("Ada typed");
  });

  it("a surface created again or of another gate starts fresh", () => {
    const box: shared.AgentHitlScreenCarrier = { current: null };
    const first = mount({ kind: "choice", frames: choiceFrames("gate-c") }, choiceGate("gate-c"), box);
    fireEvent.click(boxOf("Quill two"));
    first.unmount();
    // The same gate, its surface created again (a new createSurface frame).
    const again = mount({ kind: "choice", frames: choiceFrames("gate-c") }, choiceGate("gate-c"), box);
    expect(boxOf("Quill two").getAttribute("aria-checked"), "a surface created again starts fresh").toBe("false");
    again.unmount();
    // Another gate, its surface under its own id.
    mount({ kind: "choice", frames: choiceFrames("gate-d") }, choiceGate("gate-d"), box);
    expect(boxOf("Quill two").getAttribute("aria-checked"), "a surface of another gate starts fresh").toBe("false");
  });
});

function gateStream(task: string, inputSchema: Any, frames: unknown[] | null) {
  return {
    status: "pending_approval",
    error: null,
    presentationHint: null,
    isLive: true,
    streamedText: "",
    dataPartFrames: [],
    interruptContext: { xRenderer: SCHEMA_FIELD_FALLBACK_RENDERER_ID, schema: inputSchema, values: {}, reviewTaskId: task },
    a2uiSurfaces: frames === null ? {} : { [sid(task)]: frames },
  };
}

async function panel() {
  const { AgenticRunPanel } = await import("../agentic-run-panel");
  const element = () => <AgenticRunPanel runId={RUN} initialStatus="pending_approval" initialError={null} initialMessages={[]} agUiEnabled={true} />;
  const view = render(element());
  return { rerender: () => view.rerender(element()) };
}

/** Presses the surface's Continue once the send is set to fail, then waits for the failure to settle. */
async function failedContinue() {
  gateSend.approveReviewTask.mockImplementationOnce(async () => {
    throw new Error("the network went away");
  });
  await act(async () => {
    fireEvent.click(continueOn(region()));
    await new Promise((r) => setTimeout(r, 0));
  });
  await waitFor(() => expect(gateSend.approveReviewTask).toHaveBeenCalledTimes(1));
}

describe("the run panel keeps what a person entered into a paused step", () => {
  it("a failed Continue on a form surface keeps the typed text, and the retry sends it", async () => {
    stream.current = gateStream("gate-f", NOTE, formFrames("gate-f"));
    await panel();
    await waitFor(() => expect(textIn(region()), KEPT).toBeTruthy());
    fireEvent.change(textIn(region())!, { target: { value: "Ada retried" } });
    await failedContinue();
    await waitFor(() => expect(textIn(region())?.value, KEPT).toBe("Ada retried"));
    await act(async () => {
      fireEvent.click(continueOn(region()));
      await new Promise((r) => setTimeout(r, 0));
    });
    await waitFor(() => expect(gateSend.approveReviewTask).toHaveBeenCalledTimes(2));
    expect(gateSend.approveReviewTask.mock.calls[1]![1], KEPT).toEqual({ note: "Ada retried" });
  });

  it("a failed Continue on a choice surface keeps the picks, and the retry sends them", async () => {
    stream.current = gateStream("gate-c", { type: "object", properties: {}, "x-renderer": SCHEMA_FIELD_FALLBACK_RENDERER_ID }, choiceFrames("gate-c"));
    await panel();
    await waitFor(() => expect(region()?.querySelectorAll('[role="checkbox"]').length).toBe(ROWS.length));
    fireEvent.click(boxOf("Quill two"));
    await waitFor(() => expect(continueOn(region()).disabled).toBe(false));
    await failedContinue();
    await waitFor(() => expect(region() && boxOf("Quill two").getAttribute("aria-checked"), KEPT).toBe("true"));
    await act(async () => {
      fireEvent.click(continueOn(region()));
      await new Promise((r) => setTimeout(r, 0));
    });
    await waitFor(() => expect(gateSend.approveReviewTask).toHaveBeenCalledTimes(2));
    expect((gateSend.approveReviewTask.mock.calls[1]![1] as Any).selected, KEPT).toEqual([{ id: "row-b", title: "Quill two" }]);
  });

  it("a step's screen a person typed into keeps the step when its surface arrives late", async () => {
    stream.current = gateStream("gate-f", NOTE, null);
    const view = await panel();
    const fields = () => document.querySelector<HTMLElement>('[data-conformance-id="hitl-screen-fields"]:not([data-a2ui-gate-surface])');
    await waitFor(() => expect(textIn(fields())).toBeTruthy());
    fireEvent.input(textIn(fields())!, { target: { value: "Ada early" } });
    stream.current = gateStream("gate-f", NOTE, formFrames("gate-f"));
    view.rerender();
    await act(async () => {
      await new Promise((r) => setTimeout(r, 0));
    });
    expect(region(), KEPT).toBeNull();
    expect(textIn(fields())?.value, KEPT).toBe("Ada early");
  });

  it("a step nothing was entered into takes its surface when it arrives late", async () => {
    stream.current = gateStream("gate-f", NOTE, null);
    const view = await panel();
    await waitFor(() => expect(document.querySelector('[data-conformance-id="hitl-screen-fields"]')).toBeTruthy());
    stream.current = gateStream("gate-f", NOTE, formFrames("gate-f"));
    view.rerender();
    await waitFor(() => expect(textIn(region()), "the step takes its surface").toBeTruthy());
  });
});
