// @vitest-environment jsdom
// CORE DRAWS CONTINUE FOR A STEP SURFACE (cinatra#5943). A paused step's
// choice surface fills the body of the agent input card; the surface supplies
// only the answer and draws no send control of its own. Core's Continue
// stands below it, reads "Continue" whatever label the flow declared, is
// unavailable while the answer cannot be sent (no pick yet, an empty list, a
// failed read, a surface with more than one send), and a press sends the
// surface's answer once.
//
// The real `AgenticRunPanel` renders for a made-up run; only its server
// actions and the run stream are replaced. The frames are the ones the run
// publishes for a declared choice step (`translateChoiceStepToA2Ui`); the
// failed read with a retry and the second send are made-up frames. Each
// expected answer is written out here.
//
// red-first-expect: to have a length of 1 but got +0
import React from "react";
import { act, cleanup, fireEvent, render, waitFor } from "@testing-library/react";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  translateChoiceGateToA2Ui,
  translateChoiceStepToA2Ui,
  type ChoiceStepDeclaration,
} from "@cinatra-ai/agent-ui-protocol/choice-translator";
import { readA2UiFrame, type A2UiMessage } from "@cinatra-ai/agent-ui-protocol";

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
    ownKeys: () => ["ArrowRight", "Check", "CheckCircle2", "ChevronDown", "Circle", "CircleAlert", "CircleDot", "ClipboardList", "ExternalLink", "Loader2", "XCircle", "default"],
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
  getFieldRendererContextForAgentBuilderAction: vi.fn(async () => ({ connectedApps: [], gmailAliases: [], runId: "run-made-up-5943" })),
  getAuditAvailabilityAction: vi.fn(async () => ({ visible: false, promptCount: 0, skillCount: 0 })),
  getSkillsForAgentAction: vi.fn(async () => []),
  getRuntimeFieldRendererBindingsAction: vi.fn(async () => []),
}));
vi.mock("../agent-ui-override-registry", () => ({ agentUIOverrideRegistry: { resolve: () => null } }));

const stream = vi.hoisted(() => ({ current: null as unknown }));
vi.mock("../use-ag-ui-run-stream", () => ({ useAgUiRunStream: () => stream.current }));

const RUN = "run-made-up-5943";
const TASK = "wayflow-task-5943";
const SURFACE_ID = `${RUN}:hitl:${TASK}`;
const ROWS = [
  { id: "row-a", title: "First entry", detail: "A detail line" },
  { id: "row-b", title: "Second entry" },
  { id: "row-c", title: "Third entry" },
];
/** A step's declared choice, with the flow's own submit label, which core's Continue never takes. */
const CHOICE: ChoiceStepDeclaration = {
  rowsFrom: "candidates",
  selection: "one",
  minSelected: 1,
  question: "Which entries?",
  submitLabel: "Use these",
  emptyText: "Nothing to pick yet.",
  errorText: "This list could not be read.",
};

/** The frames the run publishes for a paused choice step, as the run stream hook keeps them. */
const stepFrames = (rows: unknown, declaration: ChoiceStepDeclaration = CHOICE) =>
  translateChoiceStepToA2Ui(SURFACE_ID, { declaration, rows }).map((m) => readA2UiFrame(m, RUN));

/** The run stream at the step's pause, with `frames` at its surface id. */
function pausedStream(frames: unknown) {
  return {
    status: "pending_approval",
    error: null,
    presentationHint: null,
    isLive: true,
    streamedText: "",
    dataPartFrames: [],
    interruptContext: { reviewTaskId: TASK, xRenderer: SCHEMA_FIELD_FALLBACK_RENDERER_ID, schema: { type: "object" }, values: { stepNumber: 1 } },
    a2uiSurfaces: { [SURFACE_ID]: frames },
  };
}

const region = () => document.querySelector<HTMLElement>("[data-a2ui-gate-surface]");
/** The region's buttons that are not a row's mark. */
const controls = () => Array.from(region()?.querySelectorAll<HTMLButtonElement>("button:not([role])") ?? []);
/** Core's Continue: the card's own control, exactly one. */
const coreContinue = () => {
  const found = Array.from(region()?.querySelectorAll<HTMLButtonElement>('[data-action="submit-hitl-screen"]') ?? []);
  expect(found).toHaveLength(1);
  return found[0]!;
};
/** The region's only control is core's Continue, reading "Continue": the surface draws no send of its own. */
const onlyCoreContinue = () => {
  const c = coreContinue();
  expect(controls()).toEqual([c]);
  expect(c.textContent).toBe("Continue");
  return c;
};
const pick = (title: string) => {
  const label = Array.from(region()!.querySelectorAll("label")).find((l) => l.textContent === title);
  expect(label).toBeDefined();
  fireEvent.click(document.getElementById(label!.htmlFor)!);
};
async function flush() {
  await act(async () => {
    await Promise.resolve();
    await new Promise((r) => setTimeout(r, 0));
    await Promise.resolve();
  });
}

async function mountPanel(frames: unknown) {
  stream.current = pausedStream(frames);
  const { AgenticRunPanel } = await import("../agentic-run-panel");
  render(<AgenticRunPanel runId={RUN} initialStatus="pending_approval" initialError={null} initialMessages={[]} agUiEnabled={true} />);
  await flush();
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

describe("core's Continue below a step surface (cinatra#5943)", () => {
  it("one pick: core's Continue below the rows, unavailable until a pick, sends that row once", async () => {
    await mountPanel(stepFrames(ROWS));
    await waitFor(() => expect(region()?.querySelectorAll('[role="radio"]').length ?? 0).toBe(3));
    const c = onlyCoreContinue();
    expect(region()!.textContent).not.toContain("Use these");
    const rows = region()!.querySelectorAll('[role="radio"]');
    expect(rows[rows.length - 1]!.compareDocumentPosition(c) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(c.disabled).toBe(true);
    pick("Second entry");
    await waitFor(() => expect(coreContinue().disabled).toBe(false));
    fireEvent.click(coreContinue());
    await waitFor(() => expect(gateSend.approveReviewTask).toHaveBeenCalledTimes(1));
    const [reviewTaskId, payload] = gateSend.approveReviewTask.mock.calls[0]! as [string, Record<string, unknown>];
    expect(reviewTaskId).toBe(TASK);
    expect(payload.selected).toEqual([{ id: "row-b", title: "Second entry" }]);
    expect(payload.approved).toBe(true);
  });

  it("several picks (run-list-step-multi-pick): core's Continue below the rows, sends the picks in the order made", async () => {
    await mountPanel(stepFrames(ROWS, { ...CHOICE, selection: "several" }));
    await waitFor(() => expect(region()?.querySelectorAll('[role="checkbox"]').length ?? 0).toBe(3));
    expect(region()!.querySelector('[data-conformance-id="run-list-step-multi-pick"]')).not.toBeNull();
    expect(onlyCoreContinue().disabled).toBe(true);
    pick("Third entry");
    pick("First entry");
    await waitFor(() => expect(coreContinue().disabled).toBe(false));
    fireEvent.click(coreContinue());
    await waitFor(() => expect(gateSend.approveReviewTask).toHaveBeenCalledTimes(1));
    const payload = gateSend.approveReviewTask.mock.calls[0]![1] as Record<string, unknown>;
    expect(payload.selected).toEqual([
      { id: "row-c", title: "Third entry" },
      { id: "row-a", title: "First entry" },
    ]);
  });

  it("an empty list (run-list-step-empty-source): the declared message, core's Continue unavailable, a press sends nothing", async () => {
    await mountPanel(stepFrames([]));
    await waitFor(() => expect(region()?.textContent ?? "").toContain("Nothing to pick yet."));
    const c = onlyCoreContinue();
    expect(c.disabled).toBe(true);
    fireEvent.click(c);
    await flush();
    expect(gateSend.approveReviewTask).not.toHaveBeenCalled();
  });

  it("a failed read (run-list-step-error): Try again stays in the alert, one core Continue outside it, unavailable, a press sends nothing", async () => {
    const frames = translateChoiceGateToA2Ui({
      surfaceId: SURFACE_ID,
      question: "Which entries?",
      rows: [],
      selection: "one",
      minSelected: 1,
      emptyText: "Nothing to pick yet.",
      errorText: "This list could not be read.",
      read: "failed",
      submitAction: { name: "submit", label: "Use these" },
      retryAction: { name: "retry", label: "Try again" },
    }).map((m) => readA2UiFrame(m, RUN));
    await mountPanel(frames);
    await waitFor(() => expect(region()?.querySelector('[data-conformance-id="run-list-step-error"]') ?? null).not.toBeNull());
    const alert = region()!.querySelector<HTMLElement>('[role="alert"]')!;
    expect(alert.textContent).toContain("This list could not be read.");
    const c = coreContinue();
    expect(c.textContent).toBe("Continue");
    expect(alert.contains(c)).toBe(false);
    const others = controls().filter((b) => b !== c);
    expect(others.map((b) => b.textContent)).toEqual(["Try again"]);
    expect(alert.contains(others[0]!)).toBe(true);
    expect(c.disabled).toBe(true);
    fireEvent.click(c);
    await flush();
    expect(gateSend.approveReviewTask).not.toHaveBeenCalled();
  });

  it("a surface with two send actions: neither is drawn, core's Continue stays unavailable after a pick, a press sends nothing", async () => {
    const messages = structuredClone(translateChoiceStepToA2Ui(SURFACE_ID, { declaration: CHOICE, rows: ROWS })) as unknown as Array<Record<string, unknown>>;
    const update = messages.find((m) => "updateComponents" in m) as { updateComponents: { components: Array<Record<string, unknown>> } };
    const root = update.updateComponents.components.find((c) => c.id === "root") as { children: string[] };
    root.children.push("other-send");
    update.updateComponents.components.push(
      { id: "other-send-label", component: "Text", text: "Another send" },
      { id: "other-send", component: "Button", child: "other-send-label", variant: "primary", action: { event: { name: "another", context: { selected: { path: "/selected" }, rows: { path: "/rows" } } } } },
    );
    await mountPanel((messages as unknown as A2UiMessage[]).map((m) => readA2UiFrame(m, RUN)));
    await waitFor(() => expect(region()?.querySelectorAll('[role="radio"]').length ?? 0).toBe(3));
    expect(region()!.textContent).not.toContain("Another send");
    expect(region()!.textContent).not.toContain("Use these");
    pick("Second entry");
    await flush();
    const c = onlyCoreContinue();
    expect(c.disabled).toBe(true);
    fireEvent.click(c);
    await flush();
    expect(gateSend.approveReviewTask).not.toHaveBeenCalled();
  });

  // red-first-pin: a row draws its detail line under its title
  it("a row draws its detail line under its title", async () => {
    await mountPanel(stepFrames(ROWS));
    await waitFor(() => expect(region()?.querySelectorAll('[role="radio"]').length ?? 0).toBe(3));
    const title = Array.from(region()!.querySelectorAll("label")).find((l) => l.textContent === "First entry")!;
    const detail = Array.from(region()!.querySelectorAll("span")).find((s) => s.textContent === "A detail line");
    expect(detail).toBeDefined();
    expect(title.compareDocumentPosition(detail!) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(document.getElementById(title.htmlFor)!.getAttribute("aria-describedby")).toBe(detail!.id);
  });
});
