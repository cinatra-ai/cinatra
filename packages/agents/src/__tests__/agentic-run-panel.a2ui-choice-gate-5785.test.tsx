// @vitest-environment jsdom
// A PAUSED GATE'S CHOICE SURFACE IS DRAWN IN THE RUN PANEL (cinatra#5785): the
// general A2UI renderer draws the surface the gate published, and the gate
// answers with the picked row ids and titles, read from the pressed action.
import React from "react";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, waitFor } from "@testing-library/react";
import { translateChoiceGateToA2Ui, type ChoiceGateInput } from "@cinatra-ai/agent-ui-protocol/choice-translator";
import { readA2UiFrame } from "@cinatra-ai/agent-ui-protocol";
import { translateHintToA2UiMessages } from "../../../agent-ui-protocol/src/a2ui-translator";

import { ensureDefaultFieldRenderersRegistered } from "../register-default-renderers";
import { SCHEMA_FIELD_FALLBACK_RENDERER_ID } from "../agent-builder-ids";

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
  getFieldRendererContextForAgentBuilderAction: vi.fn(async () => ({ connectedApps: [], gmailAliases: [], runId: "run-5785" })),
  getAuditAvailabilityAction: vi.fn(async () => ({ visible: false, promptCount: 0, skillCount: 0 })),
  getSkillsForAgentAction: vi.fn(async () => []),
  getRuntimeFieldRendererBindingsAction: vi.fn(async () => []),
}));
vi.mock("../agent-ui-override-registry", () => ({ agentUIOverrideRegistry: { resolve: () => null } }));

const stream = vi.hoisted(() => ({ current: null as unknown }));
vi.mock("../use-ag-ui-run-stream", () => ({
  useAgUiRunStream: () => stream.current,
}));

const RUN = "run-5785";
const ROWS = [
  { id: "row-a", title: "Quill one", detail: "Plinth note" },
  { id: "row-b", title: "Quill two" },
  { id: "row-c", title: "Quill three" },
];

function choiceInput(surfaceId: string, over: Partial<ChoiceGateInput> = {}): ChoiceGateInput {
  return {
    surfaceId,
    question: "Which quills?",
    rows: ROWS,
    selection: "several",
    minSelected: 1,
    emptyText: "Nothing to pick yet.",
    read: "ok",
    submitAction: { name: "submit", label: "Continue" },
    ...over,
  };
}

/** The frames of a gate's surface, as the run stream hook keeps them. */
function framesFor(reviewTaskId: string, over: Partial<ChoiceGateInput> = {}) {
  return translateChoiceGateToA2Ui(choiceInput(`${RUN}:hitl:${reviewTaskId}`, over)).map((m) => readA2UiFrame(m, RUN));
}

function gateStream(args: { reviewTaskId: string; xRenderer: string; stepNumber: number; frames: unknown }) {
  return {
    status: "pending_approval",
    error: null,
    presentationHint: null,
    isLive: true,
    streamedText: "",
    dataPartFrames: [],
    interruptContext: {
      xRenderer: args.xRenderer,
      schema: { type: "object", "x-renderer": args.xRenderer, properties: {} },
      values: { stepNumber: args.stepNumber },
      reviewTaskId: args.reviewTaskId,
    },
    a2uiSurfaces: { [`${RUN}:hitl:${args.reviewTaskId}`]: args.frames },
  };
}

function surfaceRegion(): HTMLElement | null {
  return document.querySelector<HTMLElement>("[data-a2ui-gate-surface]");
}

function surfaceButton(): HTMLButtonElement {
  const button = surfaceRegion()?.querySelector<HTMLButtonElement>("button:not([role])");
  if (!button) throw new Error("no button on the surface");
  return button;
}

async function mountPanel() {
  const { AgenticRunPanel } = await import("../agentic-run-panel");
  render(<AgenticRunPanel runId={RUN} initialStatus="pending_approval" initialError={null} initialMessages={[]} agUiEnabled={true} />);
}

/** Draws the gate, ticks the named rows, presses the surface's button, and returns the payload sent. */
async function pickAndSend(gate: { reviewTaskId: string; xRenderer: string; stepNumber: number }, titles: string[]) {
  stream.current = gateStream({ ...gate, frames: framesFor(gate.reviewTaskId) });
  await mountPanel();
  await waitFor(() => expect(surfaceRegion()?.querySelectorAll('[role="checkbox"]').length).toBe(ROWS.length));
  // The several-picks list step draws its spec anchor around the rows it draws.
  const multiPick = surfaceRegion()!.querySelector('[data-conformance-id="run-list-step-multi-pick"]');
  expect(multiPick?.querySelectorAll('[role="checkbox"]').length).toBe(ROWS.length);
  expect(surfaceRegion()!.querySelector('[data-conformance-id="run-list-step-error"]')).toBeNull();
  expect(surfaceButton().disabled).toBe(true);
  for (const title of titles) {
    const label = Array.from(surfaceRegion()!.querySelectorAll("label")).find((l) => l.textContent === title)!;
    fireEvent.click(document.getElementById(label.htmlFor)!);
  }
  await waitFor(() => expect(surfaceButton().disabled).toBe(false));
  fireEvent.click(surfaceButton());
  await waitFor(() => expect(gateSend.approveReviewTask).toHaveBeenCalledTimes(1));
  const [reviewTaskId, payload] = gateSend.approveReviewTask.mock.calls[0]!;
  return { reviewTaskId, payload: payload as Record<string, unknown> };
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

afterAll(() => {
  vi.restoreAllMocks();
  vi.resetModules();
});

describe("the run panel draws a paused gate's choice surface", () => {
  it("draws the rows of the surface, and the gate answers with the picked ids and titles", async () => {
    const { reviewTaskId, payload } = await pickAndSend(
      { reviewTaskId: "gate-5785", xRenderer: SCHEMA_FIELD_FALLBACK_RENDERER_ID, stepNumber: 2 },
      ["Quill three", "Quill one"],
    );
    expect(reviewTaskId).toBe("gate-5785");
    const answer = { selected: [{ id: "row-c", title: "Quill three" }, { id: "row-a", title: "Quill one" }] };
    expect(payload.selected).toEqual(answer.selected);
    expect(payload.userResponse).toBe(JSON.stringify(answer));
    expect(payload.approved).toBe(true);
  });

  it("builds the answer without the step name: gates with other renderer names and step numbers answer alike", async () => {
    const first = await pickAndSend({ reviewTaskId: "gate-5785-a", xRenderer: SCHEMA_FIELD_FALLBACK_RENDERER_ID, stepNumber: 1 }, ["Quill two"]);
    cleanup();
    vi.clearAllMocks();
    const second = await pickAndSend({ reviewTaskId: "gate-5785-b", xRenderer: "@example/zorbel:list-picker", stepNumber: 7 }, ["Quill two"]);
    expect(first.payload.userResponse).toBe(JSON.stringify({ selected: [{ id: "row-b", title: "Quill two" }] }));
    expect(second.payload.userResponse).toBe(first.payload.userResponse);
    expect(second.payload.selected).toEqual(first.payload.selected);
  });

  it("a list that could not be read draws the list step's error anchor around the host's message", async () => {
    stream.current = gateStream({
      reviewTaskId: "gate-5785-failed",
      xRenderer: SCHEMA_FIELD_FALLBACK_RENDERER_ID,
      stepNumber: 2,
      frames: framesFor("gate-5785-failed", { read: "failed", rows: [], errorText: "This list could not be read." }),
    });
    await mountPanel();
    await waitFor(() => expect(surfaceRegion()?.querySelector('[data-conformance-id="run-list-step-error"]')).toBeTruthy());
    const error = surfaceRegion()!.querySelector('[data-conformance-id="run-list-step-error"]')!;
    expect(error.textContent).toContain("This list could not be read.");
    // The message is an alert (the spec's red-bordered box), not plain text.
    const alert = error.querySelector<HTMLElement>('[role="alert"]');
    expect(alert).toBeTruthy();
    expect(alert!.textContent).toContain("This list could not be read.");
    // Continue is drawn, unavailable, outside the alert; the step declares no
    // way to ask again, so no Try again is drawn.
    const buttons = Array.from(error.querySelectorAll("button"));
    expect(buttons).toHaveLength(1);
    expect(buttons[0]!.textContent).toBe("Continue");
    expect(buttons[0]!.disabled).toBe(true);
    expect(alert!.contains(buttons[0]!)).toBe(false);
    expect(surfaceRegion()!.querySelector('[data-conformance-id="run-list-step-multi-pick"]')).toBeNull();
    expect(gateSend.approveReviewTask).not.toHaveBeenCalled();
  });

  it("cinatra#5290: a failed read that declares a retry draws Try again in the alert, and its press answers the gate with a retry", async () => {
    // red-first-expect: expected [ 'Continue' ] to have a length of 2 but got 1
    const { translateChoiceStepToA2Ui } = await import("@cinatra-ai/agent-ui-protocol/choice-translator");
    const declaration = {
      rowsFrom: "candidates", readFrom: "readState", retry: true as const, selection: "several" as const, minSelected: 1,
      question: "Which quills?", submitLabel: "Continue", emptyText: "Nothing to pick yet.", errorText: "This list could not be read.",
    };
    const frames = translateChoiceStepToA2Ui(`${RUN}:hitl:gate-5290-retry`, { declaration, rows: null, read: "failed" }).map((m) => readA2UiFrame(m, RUN));
    stream.current = gateStream({ reviewTaskId: "gate-5290-retry", xRenderer: SCHEMA_FIELD_FALLBACK_RENDERER_ID, stepNumber: 2, frames });
    await mountPanel();
    await waitFor(() => expect(surfaceRegion()?.querySelector('[data-conformance-id="run-list-step-error"]')).toBeTruthy());
    const error = surfaceRegion()!.querySelector('[data-conformance-id="run-list-step-error"]')!;
    const buttons = Array.from(error.querySelectorAll("button"));
    expect(buttons.map((b) => b.textContent)).toHaveLength(2);
    const alert = error.querySelector<HTMLElement>('[role="alert"]')!;
    const again = buttons.find((b) => b.textContent === "Try again")!;
    expect(alert.contains(again)).toBe(true);
    expect(again.disabled).toBe(false);
    const cont = buttons.find((b) => b.textContent === "Continue")!;
    expect(cont.disabled).toBe(true);
    expect(alert.contains(cont)).toBe(false);
    fireEvent.click(again);
    await waitFor(() => expect(gateSend.approveReviewTask).toHaveBeenCalledTimes(1));
    const [reviewTaskId, payload] = gateSend.approveReviewTask.mock.calls[0]! as [string, Record<string, unknown>];
    expect(reviewTaskId).toBe("gate-5290-retry");
    expect(payload.userResponse).toBe(JSON.stringify({ retry: true }));
    expect(payload.retry).toBe(true);
    expect(payload).not.toHaveProperty("selected");
  });

  it("a one-pick list draws its rows without the several-picks anchor", async () => {
    stream.current = gateStream({
      reviewTaskId: "gate-5785-one",
      xRenderer: SCHEMA_FIELD_FALLBACK_RENDERER_ID,
      stepNumber: 2,
      frames: framesFor("gate-5785-one", { selection: "one" }),
    });
    await mountPanel();
    await waitFor(() => expect(surfaceRegion()?.querySelectorAll('[role="radio"]').length).toBe(ROWS.length));
    expect(surfaceRegion()!.querySelector('[data-conformance-id^="run-list-step-"]')).toBeNull();
  });

  it("a choice surface that cannot be shown says so, sends nothing, and leaves the panel drawn", async () => {
    // The choice surface with its root naming a component it never defines.
    const frames = translateChoiceGateToA2Ui(choiceInput(`${RUN}:hitl:gate-5785-bad`)).map((m) => {
      if (!("updateComponents" in m)) return readA2UiFrame(m, RUN);
      const components = m.updateComponents.components.map((c) => (c.id === "root" ? { ...c, children: ["question", "nowhere"] } : c));
      return readA2UiFrame({ ...m, updateComponents: { ...m.updateComponents, components } }, RUN);
    });
    stream.current = gateStream({
      reviewTaskId: "gate-5785-bad",
      xRenderer: SCHEMA_FIELD_FALLBACK_RENDERER_ID,
      stepNumber: 3,
      frames,
    });
    await mountPanel();
    await waitFor(() => expect(surfaceRegion()?.querySelector('[data-a2ui-surface="unavailable"]')).toBeTruthy());
    expect(surfaceRegion()!.textContent).toContain("This view could not be rendered");
    // No list step anchor is drawn over a surface that is not drawn.
    expect(surfaceRegion()!.querySelector('[data-conformance-id^="run-list-step-"]')).toBeNull();
    expect(document.querySelector("[data-run-progress-panel]")).toBeTruthy();
    expect(gateSend.approveReviewTask).not.toHaveBeenCalled();
  });
});

// The same surface id also carries the surfaces the adapter publishes for other
// gates. A gate that carries a presentation hint gets the hint's surface there,
// and keeps its own screen: the hint drawn by the panel and its one Continue.
function hintFrames(reviewTaskId: string, hint: unknown) {
  const surfaceId = `${RUN}:hitl:${reviewTaskId}`;
  const create = { version: "v0.9", createSurface: { surfaceId, catalogId: "cinatra-default", sendDataModel: true } };
  return [create, ...translateHintToA2UiMessages(surfaceId, hint)].map((m) => readA2UiFrame(m, RUN));
}

describe("a gate whose surface is not a choice surface keeps its own screen", () => {
  it.each([
    ["a card list hint", { type: "card_list", title: "Quill cards", items: [{ title: "Quill card one", description: "Plinth" }] }, "Quill card one"],
    ["a text hint", { type: "text_sections", title: "Quill notes", sections: [{ heading: "Quill heading", body: "Plinth body" }] }, "Quill heading"],
  ])("%s at the gate's surface id leaves the gate's own hint and its Continue in place", async (_label, hint, shown) => {
    const reviewTaskId = "gate-5785-other";
    stream.current = {
      ...gateStream({ reviewTaskId, xRenderer: "@example/zorbel:output", stepNumber: 1, frames: hintFrames(reviewTaskId, hint) }),
      interruptContext: {
        xRenderer: "@example/zorbel:output",
        schema: { type: "object", properties: { approved: { type: "boolean" } } },
        values: { presentation: hint },
        reviewTaskId,
      },
    };
    await mountPanel();
    await waitFor(() => expect(document.body.textContent).toContain(shown));
    expect(surfaceRegion()).toBeNull();
    expect(document.querySelector('[data-a2ui-surface="unavailable"]')).toBeNull();
    const continues = Array.from(document.querySelectorAll("button")).filter((b) => /^continu/i.test((b.textContent ?? "").trim()));
    expect(continues).toHaveLength(1);
  });
});
