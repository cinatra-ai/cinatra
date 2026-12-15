// @vitest-environment jsdom
// A PLAIN INPUT STEP DRAWN FROM ITS FORM SURFACE TAKES EVERY VALUE ITS GENERIC
// FORM TAKES, AND ITS UNREAD FRAMES ARE ONLY READ BY THE SURFACE READER
// (cinatra#5649, cinatra#5850).
//  - Every road by which a value reaches the generic form other than a
//    person's entry goes through the run panel's buffer (the run window's fill,
//    the generic form's own suggestion): a step whose buffer holds a value is on
//    its generic form, which shows that value over what the person entered into
//    the surface, before or after the surface arrives.
//  - Frames the reader refuses (too deep, a cycle, too large) give no surface,
//    without a throw, and the step keeps its generic form.
// Made-up steps only.
//
// red-first-expect: the step takes every value its generic form takes
import React from "react";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { readA2UiFrame } from "@cinatra-ai/agent-ui-protocol";
import { translateFormStepToA2Ui } from "@cinatra-ai/agent-ui-protocol/choice-translator";

const windowActions = vi.hoisted(() => ({ loadRunWindowConversation: vi.fn(), sendRunWindowTurn: vi.fn() }));
vi.mock("../run-window-actions", () => ({
  loadRunWindowConversation: (...a: unknown[]) => windowActions.loadRunWindowConversation(...a),
  sendRunWindowTurn: (...a: unknown[]) => windowActions.sendRunWindowTurn(...a),
}));
vi.mock("@cinatra-ai/sdk-ui", () => ({
  LoadingSpinner: () => null,
  PromptField: (props: { onSubmit: (s: string) => Promise<void> }) => (
    <span role="button" tabIndex={0} data-testid="prompt-field" onClick={() => void props.onSubmit("Fill the note with Ada.")}>
      PromptField
    </span>
  ),
}));
vi.mock("sonner", () => ({ toast: { error: vi.fn(), success: vi.fn(), info: vi.fn() } }));
vi.mock("lucide-react", () => {
  const StubIcon = () => null;
  return new Proxy({} as Record<string, () => null>, {
    get: (_t, prop) => (prop === "__esModule" ? true : prop === "then" || typeof prop === "symbol" ? undefined : StubIcon),
    has: () => true,
    ownKeys: () => ["ArrowRight", "Check", "Loader2", "default"],
    getOwnPropertyDescriptor: () => ({ enumerable: true, configurable: true, value: StubIcon }),
  });
});
const hitlActions = vi.hoisted(() => ({ approveReviewTask: vi.fn(async () => ({ ok: true as const })), rejectReviewTask: vi.fn(async () => undefined) }));
vi.mock("../hitl-actions", () => hitlActions);
vi.mock("../a2a-actions", () => ({ getAgentBuilderTask: vi.fn(async () => null) }));
vi.mock("../server-actions", () => ({
  getFieldRendererContextForAgentBuilderAction: vi.fn(async () => ({ connectedApps: [], gmailAliases: [], runId: "run-5649-fill" })),
  getAuditAvailabilityAction: vi.fn(async () => ({ visible: false, promptCount: 0, skillCount: 0 })),
  getSkillsForAgentAction: vi.fn(async () => []),
}));
vi.mock("../agent-ui-override-registry", () => ({ agentUIOverrideRegistry: { resolve: () => null } }));
const stream = vi.hoisted(() => ({ current: null as unknown }));
vi.mock("../use-ag-ui-run-stream", () => ({ useAgUiRunStream: () => stream.current }));

import { SCHEMA_FIELD_FALLBACK_RENDERER_ID } from "../agent-builder-ids";
import { ensureDefaultFieldRenderersRegistered } from "../register-default-renderers";
import { readSchemaFieldGateForm } from "../hitl-gate-submit";
import * as shared from "../agent-hitl-screen-card";

type Any = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any
const RUN = "run-5649-fill";
const TASK = "wayflow-gate-fill";
const SID = `${RUN}:hitl:${TASK}`;
const TAKES = "the step takes every value its generic form takes";
const SCHEMA = { type: "object", "x-renderer": SCHEMA_FIELD_FALLBACK_RENDERER_ID, properties: { note: { type: "string", title: "Zorbel note" }, motto: { type: "string", title: "Zorbel motto" } } };
const GATE = { reviewTaskId: TASK, xRenderer: SCHEMA_FIELD_FALLBACK_RENDERER_ID, fieldName: null, inputSchema: SCHEMA, currentValues: {} };

/** The step's form frames, as the run stream keeps them; each call is a new creation. */
function framesOf(): Any[] {
  const step = readSchemaFieldGateForm({ schema: SCHEMA, values: {}, reviewTaskId: TASK });
  if (step === null) throw new Error("the step has no form");
  return translateFormStepToA2Ui(SID, step)!.map((m) => readA2UiFrame(m, RUN) as Any);
}

function streamWith(frames: unknown[] | null) {
  return {
    status: "pending_approval",
    error: null,
    presentationHint: null,
    isLive: true,
    streamedText: "",
    dataPartFrames: [],
    interruptContext: { xRenderer: SCHEMA_FIELD_FALLBACK_RENDERER_ID, schema: SCHEMA, values: {}, reviewTaskId: TASK },
    a2uiSurfaces: frames === null ? {} : { [SID]: frames },
  };
}

async function runPage() {
  const { AgenticRunPanel } = await import("../agentic-run-panel");
  const { RunPageChrome } = await import("../run-page-chrome");
  const tree = () => (
    <RunPageChrome>
      <AgenticRunPanel runId={RUN} initialStatus="pending_approval" initialError={null} initialMessages={[]} agUiEnabled={true} templateId="tmpl-5649-fill" surface="agent-detail" />
    </RunPageChrome>
  );
  const view = render(tree());
  await waitFor(() => expect(screen.queryByTestId("prompt-field")).not.toBeNull());
  return { rerender: () => view.rerender(tree()) };
}

const region = () => document.querySelector<HTMLElement>("[data-a2ui-gate-surface]");
const field = (name: string) => document.querySelector<HTMLInputElement>(`[id="field-${name}"]`);

/** The run window fills the note with "Ada", asking for no submission. */
async function fillNote() {
  windowActions.sendRunWindowTurn.mockResolvedValue({
    ok: true,
    entries: [
      { id: 1, role: "user", content: "Fill the note with Ada." },
      { id: 2, role: "assistant", content: "Placed in the fields on your screen." },
    ],
    fills: [{ ref: "ref_1", values: { note: "Ada" } }],
    acted: false,
  });
  await act(async () => {
    fireEvent.click(screen.getByTestId("prompt-field"));
  });
  await waitFor(() => expect(windowActions.sendRunWindowTurn).toHaveBeenCalledTimes(1));
  await act(async () => {});
}

beforeEach(() => {
  ensureDefaultFieldRenderersRegistered();
  windowActions.loadRunWindowConversation.mockResolvedValue([]);
  stream.current = null;
});
afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});
afterAll(() => {
  vi.restoreAllMocks();
  vi.resetModules();
});

describe("a fill reaches a plain input step drawn from its form surface", () => {
  it("after the surface arrived: the step goes back to its generic form with the fill over what was typed, and Continue sends both", async () => {
    stream.current = streamWith(framesOf());
    await runPage();
    await waitFor(() => expect(region()?.querySelectorAll("input").length, TAKES).toBe(2));
    fireEvent.change(region()!.querySelectorAll("input")[1]!, { target: { value: "Mine" } });
    await fillNote();
    await waitFor(() => expect(region(), TAKES).toBeNull());
    await waitFor(() => expect(field("note")?.value, TAKES).toBe("Ada"));
    expect(field("motto")?.value, TAKES).toBe("Mine");
    const press = Array.from(document.querySelectorAll("button")).find((b) => /^continue/i.test((b.textContent ?? "").trim()))!;
    await act(async () => {
      fireEvent.click(press);
    });
    await waitFor(() => expect(hitlActions.approveReviewTask).toHaveBeenCalledTimes(1));
    expect((hitlActions.approveReviewTask.mock.calls[0] as unknown[])[1], TAKES).toEqual({ note: "Ada", motto: "Mine" });
  });

  it("before the surface arrived: the step keeps its generic form with the fill when the surface arrives", async () => {
    stream.current = streamWith(null);
    const page = await runPage();
    await waitFor(() => expect(field("note")).not.toBeNull());
    await fillNote();
    await waitFor(() => expect(field("note")?.value).toBe("Ada"));
    stream.current = streamWith(framesOf());
    page.rerender();
    await act(async () => {});
    expect(region(), TAKES).toBeNull();
    expect(field("note")?.value, TAKES).toBe("Ada");
  });
});

/** The frames with one component given an extra property. */
function withExtra(extra: unknown): Any[] {
  const frames = framesOf();
  const update = frames.find((f) => f.kind === "updateComponents")!;
  update.message.updateComponents.components[1].extra = extra;
  return frames;
}

describe("frames the surface reader refuses give no surface and never throw", () => {
  const select = (frames: unknown) => shared.selectGateSurface({ runId: RUN, gate: GATE, surfaces: { [SID]: frames } });

  it("the step's own frames are its form surface", () => {
    expect(select(framesOf())?.kind, "the step's own frames are its form surface").toBe("form");
  });

  it.each([
    ["nested far deeper than the reader reads", () => {
      let deep: Any = {};
      for (let i = 0; i < 200_000; i += 1) deep = { d: deep };
      return deep;
    }],
    ["a value that holds itself", () => {
      const cyclic: Any = { a: 1 };
      cyclic.self = cyclic;
      return cyclic;
    }],
    ["a text far above the reader's bound", () => "w".repeat(900_000)],
  ])("a component with an extra property %s", (_name, make) => {
    const frames = withExtra(make());
    let picked: unknown = "threw";
    expect(() => {
      picked = select(frames);
    }, "refused without a throw").not.toThrow();
    expect(picked, "the step keeps its generic form").toBeUndefined();
  });
});
