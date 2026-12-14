// @vitest-environment jsdom
/**
 * cinatra#4244 - THE NEXT INPUT GATE IS DRAWN ON THE OPEN RUN PAGE.
 *
 * The run page of a flow-typed agent mounts the orchestrator stepper. A WayFlow
 * InputMessageNode with no renderer of its own reaches it on the schema-field
 * fallback id with an object schema. The stepper read EVERY such gate as a bare
 * `{ approved }` confirmation and drew a Continue alone, so a gate that declares
 * fields of its own (the blog pipeline's "Pick the brand voice", declaring
 * `brandVoice`) never drew `#field-brandVoice`: the reader saw nothing to fill
 * in after the Continue on the gate before it. (By reading the code, a reload
 * draws the same; no session has observed a reload.)
 *
 * Pinned here, on the stepper, with no reload and no remount:
 *   - Continue on one gate, then the run parks on the next gate, which declares
 *     a field: the open page draws that field, with exactly one Continue;
 *   - a filled answer is sent as the approval with the field in it, and a
 *     single text field's text is also the WayFlow resume text;
 *   - a blank optional answer sends the approval the Continue-only card sent;
 *   - a bare `{ type: "object" }` confirmation still draws no field and its one
 *     Continue still sends `{ approved, approvedAt }`;
 *   - every declared answer reaches WayFlow: a non-string answer, or several,
 *     travel as one JSON object in the resume text;
 *   - a declared value with no default (`x-required`, or the schema's
 *     `required` list) holds the Continue unavailable and message-free until
 *     the field writes it (design V.1);
 *   - a malformed gate schema fails closed: no field, no Continue;
 *   - the `approved` / `approvedAt` bookkeeping keys are never drawn;
 *   - two presses in one tick send the answer once.
 *
 * Harness mirrors orchestrator-stepper-panel-boolean-setup-continue-4310.test.tsx.
 *
 * Run:
 *   cd packages/agents && pnpm exec vitest run \
 *     src/__tests__/orchestrator-stepper-panel-next-input-gate-4244.test.tsx
 */
import React from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, waitFor } from "@testing-library/react";

import { SCHEMA_FIELD_FALLBACK_RENDERER_ID } from "../agent-builder-ids";
import { ensureDefaultFieldRenderersRegistered, registerFieldRendererBindings } from "../register-default-renderers";
import { fieldRendererRegistry } from "../field-renderer-registry";

vi.mock("lucide-react", () => {
  const StubIcon: React.FC = () => null;
  return new Proxy({} as Record<string, React.FC>, {
    get: (_target, prop) => {
      if (prop === "__esModule") return true;
      if (prop === "then") return undefined;
      if (typeof prop === "symbol") return undefined;
      return StubIcon;
    },
    has: () => true,
    ownKeys: () => ["AlertCircle", "ArrowRight", "Check", "CheckIcon", "Info", "Loader2", "Pause", "X", "default"],
    getOwnPropertyDescriptor: () => ({
      enumerable: true,
      configurable: true,
      value: StubIcon,
    }),
  });
});

vi.mock("@/lib/cinatra-toast", () => ({
  toast: { success: vi.fn(), error: vi.fn(), info: vi.fn() },
}));

vi.mock("next/navigation", () => ({
  useRouter: () => ({ push: vi.fn(), replace: vi.fn(), refresh: vi.fn() }),
}));

vi.mock("../orchestrator-actions", () => ({
  cancelOrchestratorAction: vi.fn(async () => ({ ok: true })),
  resumeStoppedOrchestratorAction: vi.fn(async () => ({ ok: true })),
}));

vi.mock("../run-actions", () => ({
  startDevChildPreviewRun: vi.fn(async () => ({ ok: false })),
  buildSubmissionMapByStepIndex: vi.fn(async () => []),
  createAndTriggerRun: vi.fn(async () => ({ ok: true, runId: "run-next" })),
  readRunOutputEvidence: vi.fn(async () => ({
    ok: true,
    outputs: [],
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

const hitlActions = vi.hoisted(() => ({
  approveReviewTask: vi.fn(async () => ({ ok: true as const })),
}));
vi.mock("../hitl-actions", () => hitlActions);

vi.mock("../use-runtime-field-renderer-bindings", () => ({
  useRuntimeFieldRendererBindings: () => ({ bindings: {}, loading: false }),
}));

/** The gate before: a bare WayFlow confirmation, nothing to fill. */
const CONFIRM_TASK_ID = "wayflow-task-confirm";
const CONFIRM_SCHEMA = { type: "object" };

/** The gate after: a WayFlow input gate that declares one optional text field. */
const BRAND_TASK_ID = "wayflow-task-brand";
const BRAND_FIELD = "brandVoice";
const BRAND_SCHEMA = {
  type: "object",
  properties: {
    brandVoice: {
      type: "string",
      title: "Brand voice",
      "x-multiline": true,
    },
  },
};

/** The live interrupt the mocked stream hands the panel. */
let INTERRUPT: Record<string, unknown> | null = null;

vi.mock("../use-ag-ui-run-stream", () => ({
  useAgUiRunStream: (_runId: string, opts: { initialStatus?: string }) => ({
    status: opts?.initialStatus ?? "pending_approval",
    interruptContext: INTERRUPT,
    messages: [],
    streamedText: "",
    presentationHint: null,
    dataPartFrames: [],
    isLive: true,
    error: null,
  }),
}));

type PanelProps = import("../orchestrator-stepper-panel").OrchestratorStepperPanelProps;

function baseProps(): PanelProps {
  return {
    runId: "run-4244",
    initialStatus: "pending_approval",
    initialError: null,
    agUiEnabled: false as boolean | null,
    agentPackageName: "@cinatra-ai/blog-pipeline-agent",
    inputParams: {},
    stepperSteps: [
      { index: 1, stepNumber: 0, label: "Setup", xRenderer: SCHEMA_FIELD_FALLBACK_RENDERER_ID },
    ],
    agentId: "cinatra-ai/blog-pipeline-agent",
    lgThreadId: null,
    templateId: "tmpl-4244",
    templateName: "Blog Pipeline Agent",
  };
}

function confirmGate(): Record<string, unknown> {
  return {
    schema: CONFIRM_SCHEMA,
    xRenderer: SCHEMA_FIELD_FALLBACK_RENDERER_ID,
    values: {},
    reviewTaskId: CONFIRM_TASK_ID,
  };
}

function brandVoiceGate(): Record<string, unknown> {
  return {
    schema: BRAND_SCHEMA,
    xRenderer: SCHEMA_FIELD_FALLBACK_RENDERER_ID,
    values: {},
    reviewTaskId: BRAND_TASK_ID,
  };
}

/** A gate on the fallback id with the given schema (non-setup, WayFlow). */
function gateWith(schema: unknown, reviewTaskId = "wayflow-task-other"): Record<string, unknown> {
  return {
    schema,
    xRenderer: SCHEMA_FIELD_FALLBACK_RENDERER_ID,
    values: {},
    reviewTaskId,
  };
}

function fieldById(name: string): HTMLElement | null {
  return document.getElementById(`field-${name}`);
}

/** The last approval payload sent. */
function lastPayload(): Record<string, unknown> {
  const calls = hitlActions.approveReviewTask.mock.calls as unknown[][];
  return calls[calls.length - 1]![1] as Record<string, unknown>;
}

async function mount(gate: Record<string, unknown>) {
  INTERRUPT = gate;
  const { OrchestratorStepperPanel } = await import("../orchestrator-stepper-panel");
  const view = render(<OrchestratorStepperPanel {...baseProps()} />);
  return { ...view, OrchestratorStepperPanel };
}

function brandVoiceField(): HTMLElement | null {
  return document.getElementById(`field-${BRAND_FIELD}`);
}

/** Every button on the page that reads as a Continue. */
function continues(): HTMLButtonElement[] {
  return Array.from(document.querySelectorAll<HTMLButtonElement>("button")).filter((b) =>
    /Continue|Submitting|Continuing/.test(b.textContent ?? ""),
  );
}

async function settle() {
  await new Promise((resolve) => setTimeout(resolve, 20));
}

beforeEach(() => {
  // NOTHING IN THIS FILE REACHES THE NETWORK.
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => ({ ok: false, status: 503, json: async () => ({}) })),
  );
  ensureDefaultFieldRenderersRegistered();
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  INTERRUPT = null;
  vi.clearAllMocks();
  hitlActions.approveReviewTask.mockReset();
  hitlActions.approveReviewTask.mockResolvedValue({ ok: true as const });
  fieldRendererRegistry.clear();
  ensureDefaultFieldRenderersRegistered();
});

describe("OrchestratorStepperPanel - the next input gate after a Continue (cinatra#4244)", () => {
  it("draws the next gate's field on the open page after Continue on the gate before, with no reload", async () => {
    const { rerender, OrchestratorStepperPanel } = await mount(confirmGate());
    await waitFor(() => expect(continues()).toHaveLength(1));
    expect(brandVoiceField()).toBeNull();

    fireEvent.click(continues()[0]!);
    await waitFor(() => expect(hitlActions.approveReviewTask).toHaveBeenCalledTimes(1));
    expect(hitlActions.approveReviewTask).toHaveBeenLastCalledWith(
      CONFIRM_TASK_ID,
      expect.objectContaining({ approved: true }),
      undefined,
      CONFIRM_SCHEMA,
    );

    // The run moves on and parks on its next gate; the stream hands the page
    // the new interrupt. The same mounted panel re-renders: nothing reloads.
    act(() => {
      INTERRUPT = brandVoiceGate();
      rerender(<OrchestratorStepperPanel {...baseProps()} />);
    });

    await waitFor(() => expect(brandVoiceField()).not.toBeNull());
    await waitFor(() => expect(continues()).toHaveLength(1));
  });

  it("sends a filled answer as the approval with the field in it, its text as the resume text, once", async () => {
    await mount(brandVoiceGate());
    await waitFor(() => expect(brandVoiceField()).not.toBeNull());
    fireEvent.change(brandVoiceField()!, { target: { value: "Warm and plain." } });
    await waitFor(() => expect(continues()).toHaveLength(1));
    fireEvent.click(continues()[0]!);
    await waitFor(() => expect(hitlActions.approveReviewTask).toHaveBeenCalledTimes(1));
    expect(hitlActions.approveReviewTask).toHaveBeenLastCalledWith(
      BRAND_TASK_ID,
      expect.objectContaining({
        [BRAND_FIELD]: "Warm and plain.",
        userResponse: "Warm and plain.",
        approved: true,
      }),
      undefined,
      BRAND_SCHEMA,
    );
    await settle();
    expect(hitlActions.approveReviewTask).toHaveBeenCalledTimes(1);
  });

  it("sends a blank optional answer as the approval the Continue-only card sent", async () => {
    await mount(brandVoiceGate());
    await waitFor(() => expect(brandVoiceField()).not.toBeNull());
    await waitFor(() => expect(continues()).toHaveLength(1));
    fireEvent.click(continues()[0]!);
    await waitFor(() => expect(hitlActions.approveReviewTask).toHaveBeenCalledTimes(1));
    const call = hitlActions.approveReviewTask.mock.calls[0] as unknown[];
    expect(call[0]).toBe(BRAND_TASK_ID);
    expect(Object.keys(call[1] as Record<string, unknown>).sort()).toEqual([
      "approved",
      "approvedAt",
    ]);
  });

  it("keeps a bare object confirmation a Continue alone, with no field", async () => {
    await mount(confirmGate());
    await waitFor(() => expect(continues()).toHaveLength(1));
    expect(document.querySelector('[id^="field-"]')).toBeNull();
    fireEvent.click(continues()[0]!);
    await waitFor(() => expect(hitlActions.approveReviewTask).toHaveBeenCalledTimes(1));
    const call = hitlActions.approveReviewTask.mock.calls[0] as unknown[];
    expect(call[0]).toBe(CONFIRM_TASK_ID);
    expect(Object.keys(call[1] as Record<string, unknown>).sort()).toEqual([
      "approved",
      "approvedAt",
    ]);
  });
  it("carries a list answer to WayFlow as a JSON object in the resume text", async () => {
    const schema = { type: "object", properties: { tags: { type: "array", title: "Tags" } } };
    await mount(gateWith(schema));
    await waitFor(() => expect(fieldById("tags")).not.toBeNull());
    fireEvent.change(fieldById("tags")!, { target: { value: "warm\nplain" } });
    await waitFor(() => expect(continues()).toHaveLength(1));
    fireEvent.click(continues()[0]!);
    await waitFor(() => expect(hitlActions.approveReviewTask).toHaveBeenCalledTimes(1));
    const sent = lastPayload();
    expect(sent.tags).toEqual(["warm", "plain"]);
    expect(JSON.parse(sent.userResponse as string)).toEqual({ tags: ["warm", "plain"] });
  });

  it("carries several answers to WayFlow as one JSON object in the resume text", async () => {
    const schema = {
      type: "object",
      properties: { title: { type: "string", title: "Title" }, body: { type: "string", title: "Body" } },
    };
    await mount(gateWith(schema));
    await waitFor(() => expect(fieldById("title")).not.toBeNull());
    fireEvent.change(fieldById("title")!, { target: { value: "T" } });
    fireEvent.change(fieldById("body")!, { target: { value: "B" } });
    await waitFor(() => expect(continues()).toHaveLength(1));
    fireEvent.click(continues()[0]!);
    await waitFor(() => expect(hitlActions.approveReviewTask).toHaveBeenCalledTimes(1));
    expect(JSON.parse(lastPayload().userResponse as string)).toEqual({ title: "T", body: "B" });
  });

  it("holds the Continue unavailable, with no message, until an x-required value is written (V.1)", async () => {
    const schema = {
      type: "object",
      properties: { brandVoice: { type: "string", title: "Brand voice", "x-required": true } },
    };
    await mount(gateWith(schema));
    await waitFor(() => expect(fieldById("brandVoice")).not.toBeNull());
    await waitFor(() => expect(continues()).toHaveLength(1));
    expect(continues()[0]!.disabled).toBe(true);
    fireEvent.click(continues()[0]!);
    fireEvent.change(fieldById("brandVoice")!, { target: { value: "   " } });
    await settle();
    expect(continues()[0]!.disabled).toBe(true);
    expect(hitlActions.approveReviewTask).not.toHaveBeenCalled();
    expect(document.body.textContent ?? "").not.toMatch(/Fill in the required|Required\b/);

    fireEvent.change(fieldById("brandVoice")!, { target: { value: "Warm." } });
    await waitFor(() => expect(continues()[0]!.disabled).toBe(false));
    fireEvent.click(continues()[0]!);
    await waitFor(() => expect(hitlActions.approveReviewTask).toHaveBeenCalledTimes(1));
    expect(lastPayload()).toEqual(
      expect.objectContaining({ brandVoice: "Warm.", userResponse: "Warm.", approved: true }),
    );
  });

  it("holds the Continue unavailable, with no message, until a required list is written (V.1)", async () => {
    const schema = {
      type: "object",
      properties: { tags: { type: "array", title: "Tags" } },
      required: ["tags"],
    };
    await mount(gateWith(schema));
    await waitFor(() => expect(fieldById("tags")).not.toBeNull());
    await waitFor(() => expect(continues()).toHaveLength(1));
    expect(continues()[0]!.disabled).toBe(true);
    fireEvent.change(fieldById("tags")!, { target: { value: "  \n " } });
    fireEvent.click(continues()[0]!);
    await settle();
    expect(continues()[0]!.disabled).toBe(true);
    expect(hitlActions.approveReviewTask).not.toHaveBeenCalled();
    expect(document.body.textContent ?? "").not.toMatch(/Fill in the required|Required\b/);

    fireEvent.change(fieldById("tags")!, { target: { value: "warm" } });
    await waitFor(() => expect(continues()[0]!.disabled).toBe(false));
    fireEvent.click(continues()[0]!);
    await waitFor(() => expect(hitlActions.approveReviewTask).toHaveBeenCalledTimes(1));
    expect(lastPayload().tags).toEqual(["warm"]);
  });

  it("does not hold a required value that declares a default (V.1)", async () => {
    const schema = {
      type: "object",
      properties: { tone: { type: "string", title: "Tone", default: "plain" } },
      required: ["tone"],
    };
    await mount(gateWith(schema));
    await waitFor(() => expect(fieldById("tone")).not.toBeNull());
    await waitFor(() => expect(continues()).toHaveLength(1));
    expect(continues()[0]!.disabled).toBe(false);
  });

  for (const [name, schema] of [
    ["a list of properties", { type: "object", properties: [] }],
    ["null properties", { type: "object", properties: null }],
    ["a null property", { type: "object", properties: { brandVoice: null } }],
    ["no properties but a required name", { type: "object", required: ["brandVoice"] }],
    ["an empty property map but a required name", { type: "object", properties: {}, required: ["brandVoice"] }],
    [
      "a nested null property",
      { type: "object", properties: { config: { type: "object", properties: { child: null } } } },
    ],
  ] as const) {
    it(`fails closed on a malformed gate schema (${name}): no field, no Continue`, async () => {
      await mount(gateWith(schema));
      await waitFor(() =>
        expect(document.body.textContent ?? "").toMatch(/no renderer configured/),
      );
      expect(continues()).toHaveLength(0);
      expect(document.querySelector('[id^="field-"]')).toBeNull();
      expect(hitlActions.approveReviewTask).not.toHaveBeenCalled();
    });
  }

  it("never draws the approved / approvedAt bookkeeping keys as fields", async () => {
    const schema = {
      type: "object",
      properties: {
        brandVoice: { type: "string", title: "Brand voice" },
        approved: { type: "boolean" },
        approvedAt: { type: "string" },
      },
    };
    await mount(gateWith(schema));
    await waitFor(() => expect(fieldById("brandVoice")).not.toBeNull());
    expect(fieldById("approved")).toBeNull();
    expect(fieldById("approvedAt")).toBeNull();
  });

  it("sends the answer once when Continue is pressed twice in one tick", async () => {
    await mount(brandVoiceGate());
    await waitFor(() => expect(brandVoiceField()).not.toBeNull());
    fireEvent.change(brandVoiceField()!, { target: { value: "Warm and plain." } });
    await waitFor(() => expect(continues()).toHaveLength(1));
    const button = continues()[0]!;
    fireEvent.click(button);
    fireEvent.click(button);
    await waitFor(() => expect(hitlActions.approveReviewTask).toHaveBeenCalledTimes(1));
    await settle();
    expect(hitlActions.approveReviewTask).toHaveBeenCalledTimes(1);
  });
  it("draws and sends a declared field named __proto__", async () => {
    const schema = JSON.parse(
      '{"type":"object","properties":{"__proto__":{"type":"string","title":"Proto"}}}',
    );
    await mount(gateWith(schema));
    await waitFor(() => expect(fieldById("__proto__")).not.toBeNull());
    fireEvent.change(fieldById("__proto__")!, { target: { value: "warm" } });
    await waitFor(() => expect(continues()).toHaveLength(1));
    fireEvent.click(continues()[0]!);
    await waitFor(() => expect(hitlActions.approveReviewTask).toHaveBeenCalledTimes(1));
    expect(lastPayload().userResponse).toBe("warm");
  });

  // THE GATE'S OWN FORM (design V.1, app-lifecycle-cards). The card carries the
  // screen the agent declared, its labels and its validation; the host draws
  // the frame and the control floor. The declared fields sit in the card's own
  // detail region. The host's object wrapper of those fields is no field of
  // the agent's: it draws no label of its own ("Your response"), no
  // "(optional)" mark against a declared required value, and no second
  // bordered box inside the card.
  const REQUIRED_BRAND_SCHEMA = {
    type: "object",
    properties: { brandVoice: { type: "string", title: "Brand voice", "x-required": true } },
  };

  /** The host's object wrapper of the gate's declared fields. */
  function gateForm(): HTMLElement | null {
    return document.querySelector<HTMLElement>('[data-testid="object-field-hitl-field"]');
  }

  /** A box drawn with the object field's bordered-container classes. */
  function borderedBoxes(root: ParentNode): HTMLElement[] {
    return Array.from(root.querySelectorAll<HTMLElement>("div")).filter(
      (el) =>
        el.classList.contains("rounded-control") &&
        el.classList.contains("border") &&
        el.classList.contains("border-line") &&
        el.classList.contains("p-3"),
    );
  }

  it("draws the declared field under its own label only: no host label, no (optional) mark (V.1)", async () => {
    await mount(gateWith(REQUIRED_BRAND_SCHEMA));
    await waitFor(() => expect(fieldById("brandVoice")).not.toBeNull());
    const text = document.body.textContent ?? "";
    expect(text).not.toMatch(/Your response/);
    expect(text).not.toMatch(/\(optional\)/);
    const label = document.querySelector('label[for="field-brandVoice"]');
    expect(label?.textContent).toBe("Brand voice *");
  });

  it("draws the declared field in the card's own region, with no second bordered box (V.1)", async () => {
    await mount(gateWith(REQUIRED_BRAND_SCHEMA));
    await waitFor(() => expect(fieldById("brandVoice")).not.toBeNull());
    expect(gateForm()).not.toBeNull();
    expect(borderedBoxes(gateForm()!)).toHaveLength(0);
    await waitFor(() => expect(continues()).toHaveLength(1));
  });

  it("keeps a declared gate title as the form's heading, without a host mark (V.1)", async () => {
    await mount(gateWith({ ...REQUIRED_BRAND_SCHEMA, title: "Pick the brand voice" }));
    await waitFor(() => expect(fieldById("brandVoice")).not.toBeNull());
    const text = document.body.textContent ?? "";
    expect(text).toMatch(/Pick the brand voice/);
    expect(text).not.toMatch(/Your response|\(optional\)/);
    expect(borderedBoxes(gateForm()!)).toHaveLength(0);
  });

  it("keeps a declared nested object's own label and box inside the gate's form", async () => {
    const schema = {
      type: "object",
      properties: {
        brandVoice: { type: "string", title: "Brand voice", "x-required": true },
        config: {
          type: "object",
          title: "Config",
          properties: { child: { type: "string", title: "Child" } },
        },
      },
    };
    await mount(gateWith(schema));
    await waitFor(() => expect(fieldById("child")).not.toBeNull());
    const nested = document.querySelector<HTMLElement>('[data-testid="object-field-config"]');
    expect(nested).not.toBeNull();
    expect(nested!.textContent ?? "").toMatch(/Config/);
    expect(borderedBoxes(nested!)).toHaveLength(1);
    expect(borderedBoxes(gateForm()!)).toHaveLength(1);
  });
});

// cinatra#5849: an installed package's binding of a kind core does not know is
// drawn by the plain schema form, so its step can still be answered. An id with
// no binding at all keeps the dead end. The names here are made up.
describe("OrchestratorStepperPanel - a binding whose kind core does not know (cinatra#5849)", () => {
  const MADE_UP_ID = "@example-org/made-up-agent:made-up-step";
  const MADE_UP_SCHEMA = { type: "object", properties: { note: { type: "string", title: "Note" } } };
  const gateOn = (xRenderer: string) => ({ schema: MADE_UP_SCHEMA, xRenderer, values: {}, reviewTaskId: "wayflow-task-made-up" });

  // A mid-run gate also draws the gate's own Continue after the form's, as for
  // every kind drawn by the plain form today; the last Continue resumes.
  // Also for a kind named like an inherited property (review 1).
  it.each([
    ["made-up-kind", true],
    ["made-up-kind", false],
    ["constructor", false],
    ["__proto__", false],
    ["toString", false],
    ["hasOwnProperty", false],
  ] as const)("draws the plain form and a Continue that resumes the run (kind %s, midRunHitl %s)", async (kind, midRunHitl) => {
    // red-first-expect: to have a length of
    registerFieldRendererBindings([{ id: MADE_UP_ID, kind, priority: 90, midRunHitl }]);
    await mount(gateOn(MADE_UP_ID));
    await waitFor(() => expect(continues()).toHaveLength(midRunHitl ? 2 : 1));
    expect(fieldById("note")).not.toBeNull();
    expect(document.body.textContent ?? "").not.toMatch(/no renderer configured/);
    fireEvent.click(continues().at(-1)!);
    await waitFor(() => expect(hitlActions.approveReviewTask).toHaveBeenCalledTimes(1));
    expect((hitlActions.approveReviewTask.mock.calls[0] as unknown[])[0]).toBe("wayflow-task-made-up");
  });

  it("keeps the dead end for an id with no binding: no form, no Continue", async () => {
    // red-first-pin: keeps the dead end for an id with no binding
    await mount(gateOn("@example-org/made-up-agent:unbound-step"));
    await waitFor(() => expect(document.body.textContent ?? "").toMatch(/no renderer configured/));
    expect(continues()).toHaveLength(0);
  });

  // Core no longer keeps these two kinds (cinatra#5849). An older publish pack
  // installed at runtime still declares one, mid-run as it shipped: its step
  // is drawn by the plain form as before, and the run resumes.
  it.each(["linkedin-draft-review", "wordpress-draft-confirm"])(
    "an older pack's step of the removed kind %s keeps the plain form and resumes",
    async (kind) => {
      // red-first-pin: the removed kind linkedin-draft-review keeps the plain form
      // red-first-pin: the removed kind wordpress-draft-confirm keeps the plain form
      registerFieldRendererBindings([{ id: MADE_UP_ID, kind, priority: 90, midRunHitl: true }]);
      await mount(gateOn(MADE_UP_ID));
      await waitFor(() => expect(continues()).toHaveLength(2));
      expect(fieldById("note")).not.toBeNull();
      expect(document.body.textContent ?? "").not.toMatch(/no renderer configured/);
      fireEvent.click(continues().at(-1)!);
      await waitFor(() => expect(hitlActions.approveReviewTask).toHaveBeenCalledTimes(1));
    },
  );
});
