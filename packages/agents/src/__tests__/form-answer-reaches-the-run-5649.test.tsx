// @vitest-environment jsdom
/**
 * cinatra#5649: WHAT A PERSON ANSWERS REACHES THE RUN, ON EVERY SURFACE.
 *
 * End to end in one process: the run panel, the stepper and the conversation
 * card are the real components, the press goes through the real submit action and the real
 * approve core, and what is read is the text the paused flow receives. Only the
 * session, the database and the flow's own server are stood in for.
 *
 *   - an answer to a question that is a form (one field, several fields, or the
 *     form drawn in place of a component this build does not hold) is the text
 *     the run resumes with, never "[Approved by operator]";
 *   - a list step's pick reaches the run from the card as from the panel;
 *   - the server refuses a press that carries no answer to a question that has
 *     fields, before anything is claimed or sent, and says so;
 *   - a plain approve gate is approved as before;
 *   - the text typed into the free box of a question that describes no fields
 *     is the text the run resumes with, word for word (cinatra#6168);
 *   - so is what stands in the form drawn for a missing component when the
 *     page's own Continue is pressed, and the changed content of a JSON box;
 *   - a file attached on the run page goes with the answer, whatever the step's
 *     field is named (cinatra#7570).
 */
import React from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, waitFor } from "@testing-library/react";

vi.mock("server-only", () => ({}));
vi.mock("@cinatra-ai/sdk-ui", () => ({ LoadingSpinner: () => null, PromptField: () => null }));
vi.mock("@/lib/cinatra-toast", () => ({
  toast: { error: vi.fn(), success: vi.fn(), info: vi.fn() },
}));

// --- the server's surroundings -------------------------------------------
const flow = vi.hoisted(() => ({
  sendTask: vi.fn(async (_input: { message?: { parts?: Array<{ text?: string }> } }) => ({
    id: "task-next",
    status: { state: "completed" },
    contextId: "ctx-1",
  })),
  claim: vi.fn(async () => ({ kind: "claimed", token: "tok", generation: 1, expiresAt: new Date(0) })),
}));
const gateRow = vi.hoisted(() => ({
  current: null as null | { xRenderer: string; inputSchema: unknown; values: unknown; materializedAt: string },
  /** The review task of the question on screen, and the surfaces the run published for it. */
  task: "wayflow-task-1",
  surfaces: undefined as Record<string, unknown> | undefined,
}));
// The run's latest interrupt, which the server reads when no gate row was written (requireAnswerToPausedGate).
const interrupt = vi.hoisted(() => ({
  current: null as null | { xRenderer: string; schema: Record<string, unknown>; values: Record<string, unknown>; reviewTaskId: string },
}));
vi.mock("@cinatra-ai/agent-ui-protocol/server", async (orig) => ({
  ...(await orig<Record<string, unknown>>()),
  readLatestAgUiInterrupt: async () => interrupt.current,
}));
const RUN = vi.hoisted(() => ({
  id: "run-1",
  templateId: "tpl-1",
  status: "pending_approval",
  a2aTaskId: "task-1",
  a2aContextId: "ctx-1",
}));
vi.mock("../publish-decision-store", async (orig) => ({
  ...(await orig<Record<string, unknown>>()),
  readLatestDecisionForRun: async () => null,
}));
vi.mock("../run-pause-claim", async (orig) => ({
  ...(await orig<typeof import("../run-pause-claim")>()),
  ...(await import("./pause-claim-test-fake")).pauseClaimFake,
  claimPause: flow.claim,
}));
vi.mock("../agent-run-serde", async (orig) => ({
  ...(await orig<typeof import("../agent-run-serde")>()),
  assertAgentRunScopeAuthorized: vi.fn(async () => undefined),
  assertAgentRunDispatchAuthorized: vi.fn(async () => undefined),
}));
vi.mock("../db", () => ({
  db: { update: () => ({ set: () => ({ where: async () => undefined }) }) },
  agentBuilderPool: { on: () => {}, listenerCount: () => 1 },
}));
vi.mock("@/lib/background-jobs", () => ({
  enqueueBackgroundJob: vi.fn(),
  BACKGROUND_JOB_NAMES: { AGENT_BUILDER_EXECUTION: "agent-builder-execution" },
}));
vi.mock("../store", () => ({
  readAgentRunById: vi.fn(async () => RUN),
  readAgentRunByTaskId: vi.fn(async () => RUN),
  readAgentTemplateById: vi.fn(async () => ({
    id: "tpl-1",
    packageName: "@cinatra-test/pack-agent",
    sourceType: "internal",
  })),
  readRunCoOwners: vi.fn(async () => []),
  setAgentRunTokenHash: vi.fn(async () => {}),
  transitionRunStatus: vi.fn(async () => undefined),
}));
vi.mock("../agent-run-hitl-prompts", () => ({
  readDurableHitlGateForContinue: async () => gateRow.current,
  captureHitlPromptForContinue: async () => "captured-prompt",
  recordSuccessfulContinue: async () => {},
  continueBindingDigest: () => "",
  continueGateDigest: () => "",
}));
vi.mock("../wayflow-url", async (orig) => ({
  ...(await orig<object>()),
  resolveWayflowUrl: vi.fn(() => "http://flow.test"),
  createWayflowFetch: () => globalThis.fetch,
}));
vi.mock("@cinatra-ai/a2a", () => ({
  createExternalA2AClient: vi.fn(async () => ({ sendTask: flow.sendTask })),
  rememberLatestWayflowGateTask: vi.fn(async () => {}),
  rememberAnsweredGateSubmission: vi.fn(async () => {}),
}));
vi.mock("../execution", () => ({
  handleWayflowTaskState: vi.fn(async () => undefined),
  handleResumedLegTaskState: vi.fn(async () => undefined),
}));
vi.mock("@/lib/auth-session", () => ({
  resolveOrgRoleForUser: vi.fn(async () => "member"),
}));
// The session read of the action is stood in for; the approve core is the real one.
vi.mock("../actions", () => ({
  approveReviewTask: async (...args: [string, unknown?, string?, (Record<string, unknown> | null)?]) => {
    const { approveReviewTaskInternal } = await import("../review-task-actions");
    await approveReviewTaskInternal(args[0], "user-1", args[1], args[2], args[3]);
  },
  rejectReviewTask: vi.fn(async () => undefined),
}));

// --- the surfaces' surroundings ------------------------------------------
vi.mock("../a2a-actions", () => ({ getAgentBuilderTask: vi.fn(async () => null) }));
vi.mock("../server-actions", () => ({
  getFieldRendererContextForAgentBuilderAction: vi.fn(async () => ({ connectedApps: [], gmailAliases: [] })),
  getAuditAvailabilityAction: vi.fn(async () => ({ visible: false, promptCount: 0, skillCount: 0 })),
  getSkillsForAgentAction: vi.fn(async () => []),
}));
vi.mock("../agent-ui-override-registry", () => ({ agentUIOverrideRegistry: { resolve: () => null } }));
vi.mock("../use-ag-ui-run-stream", () => ({
  useAgUiRunStream: () => ({
    status: "pending_approval",
    error: null,
    presentationHint: null,
    isLive: true,
    a2uiSurfaces: gateRow.surfaces,
    interruptContext: gateRow.current && {
      schema: gateRow.current.inputSchema,
      xRenderer: gateRow.current.xRenderer,
      values: gateRow.current.values,
      reviewTaskId: gateRow.task,
      fieldName: undefined,
    },
    streamedText: "",
    dataPartFrames: [],
  }),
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
  readRunOutputEvidence: vi.fn(async () => ({ ok: true, outputs: [], hasTranscript: false, hasStepResults: false })),
}));
vi.mock("../run-recommendation-actions", () => ({
  getRunRecommendationHoldStateAction: vi.fn(async () => ({ state: "none" })),
  decideRunRecommendationAction: vi.fn(async () => ({ ok: true })),
}));
vi.mock("../run-name-actions", () => ({
  ensureOrCheckRunNameAction: vi.fn(async () => ({ ok: true, title: "Run 1" })),
}));
// The page's window is what a file is attached in: it hands the file to the screen through what the screen registers.
const windowScreen = vi.hoisted(() => ({
  current: null as null | { onSubmit: (prompt: string, attachments?: never[]) => Promise<void> },
}));
vi.mock("../run-window-screen-context", async (orig) => ({
  ...(await orig<Record<string, unknown>>()),
  useRunWindowScreen: (registration: typeof windowScreen.current) => {
    windowScreen.current = registration;
  },
}));
vi.mock("../use-runtime-field-renderer-bindings", () => ({
  useRuntimeFieldRendererBindings: () => ({ bindings: {}, loading: false }),
}));
vi.mock("../agent-hitl-screen-actions", () => ({
  getAgentHitlScreenStateAction: async () => ({
    state: "asking",
    runId: RUN.id,
    screenRef: "screen-1",
    gate: {
      reviewTaskId: "wayflow-task-1",
      xRenderer: gateRow.current!.xRenderer,
      inputSchema: gateRow.current!.inputSchema,
      currentValues: gateRow.current!.values,
      fieldName: undefined,
    },
  }),
}));

import { translateChoiceGateToA2Ui } from "@cinatra-ai/agent-ui-protocol/choice-translator";
import { a2uiGateSurfaceId, readA2UiFrame } from "@cinatra-ai/agent-ui-protocol";
import { Button } from "@/components/ui/button";
import { SCHEMA_FIELD_FALLBACK_RENDERER_ID } from "../agent-builder-ids";
import { AgentHitlScreenCard } from "../agent-hitl-screen-card";
import { AgenticRunPanel } from "../agentic-run-panel";
import { makeExtensionFieldRenderer } from "../extension-field-renderer";
import { fieldRendererRegistry } from "../field-renderer-registry";
import { approveReviewTask } from "../hitl-actions";
import { carryGateAnswer, GATE_ANSWER_MISSING_TEXT } from "../hitl-gate-submit";
import { LifecycleCardSurfaceProvider } from "../lifecycle-card-runtime";
import { OrchestratorStepperPanel } from "../orchestrator-stepper-panel";
import { ensureDefaultFieldRenderersRegistered } from "../register-default-renderers";
import { choiceRetryPayload } from "../orchestrator-gate-predicate";
import { requireAnswerToPausedGate } from "../review-task-actions";

const MARKER = "[Approved by operator]";
/** A binding whose component this build does not hold: its form is drawn instead. */
const ABSENT = "@cinatra-test/pack-agent:absent-review";
/** The same, of the kind that is sent by the page's own Continue: its binding
 *  declares an output translator. */
const ABSENT_OUTPUT = "@cinatra-test/pack-agent:output";
const LIST = "@cinatra-test/pack-agent:list-picker";
/** A component whose values the surfaces also send as a note. */
const FINAL_LIST = "@cinatra-test/pack-agent:final-list-review";
const TASK = "wayflow-task-1";

const text = { type: "string" };
const ONE_FIELD = { type: "object", properties: { topic: text }, required: ["topic"] };
const DECISION = { type: "object", properties: { decision: text, note: text }, required: ["decision"] };

function ask(xRenderer: string, inputSchema: unknown, values: unknown = {}) {
  gateRow.current = { xRenderer, inputSchema, values, materializedAt: "2026-12-17T00:00:00.000Z" };
}

/** Draws the mounted surface again, as a new frame of the run does. */
let redraw: () => void = () => undefined;
function show(surface: () => React.ReactElement) {
  const view = render(surface());
  redraw = () => view.rerender(surface());
}

const SURFACES: Array<[string, () => void]> = [
  [
    "run panel",
    () =>
      show(() => (
        <AgenticRunPanel
          runId={RUN.id}
          initialStatus="pending_approval"
          initialError={null}
          initialMessages={[]}
          agUiEnabled
          templateId="tpl-1"
        />
      )),
  ],
  [
    "stepper",
    () =>
      show(() => (
        <OrchestratorStepperPanel
          runId={RUN.id}
          initialStatus="pending_approval"
          initialError={null}
          agUiEnabled
          agentPackageName="@cinatra-test/pack-agent"
          inputParams={{}}
          stepperSteps={[{ index: 1, stepNumber: 0, label: "Ask", xRenderer: SCHEMA_FIELD_FALLBACK_RENDERER_ID }]}
          agentId="cinatra-test/pack-agent"
          lgThreadId={null}
          templateId="tpl-1"
          templateName="Pack Agent"
        />
      )),
  ],
  [
    "conversation card",
    () =>
      show(() => (
        <LifecycleCardSurfaceProvider host="chat_thread">
          <AgentHitlScreenCard runId={RUN.id} wireRef="wire-1" />
        </LifecycleCardSurfaceProvider>
      )),
  ],
];

async function fill(values: Record<string, string>) {
  for (const [name, value] of Object.entries(values)) {
    await waitFor(() => expect(document.querySelector(`#field-${name}`)).not.toBeNull());
    fireEvent.change(document.querySelector(`#field-${name}`)!, { target: { value } });
  }
}

/** Presses the available Continues in turn until the run was asked to go on, as a person would. */
async function pressContinue() {
  const enabled = () =>
    Array.from(document.querySelectorAll<HTMLButtonElement>("button")).filter(
      (b) => /Continue/.test(b.textContent ?? "") && !b.disabled,
    );
  for (let i = 0; i < 4 && flow.sendTask.mock.calls.length === 0; i++) {
    await waitFor(() => expect(enabled().length).toBeGreaterThan(0));
    const buttons = enabled();
    fireEvent.click(buttons[Math.min(i, buttons.length - 1)]!);
    await act(async () => {
      await new Promise((r) => setTimeout(r, 50));
    });
  }
}

/** One press on the page's own Continue, the last one drawn. */
async function pressPageContinue() {
  const all = Array.from(document.querySelectorAll<HTMLButtonElement>("button")).filter((b) =>
    /Continue/.test(b.textContent ?? ""),
  );
  fireEvent.click(all[all.length - 1]!);
  await act(async () => {
    await new Promise((r) => setTimeout(r, 50));
  });
}

/** Types into the one box of the drawn form. */
async function type(value: string) {
  const box = () => document.querySelector("input[type=text], input[type=number], textarea");
  await waitFor(() => expect(box()).not.toBeNull());
  fireEvent.change(box()!, { target: { value } });
}

const sentText = () => flow.sendTask.mock.calls[0]?.[0]?.message?.parts?.[0]?.text;

beforeEach(() => {
  // Nothing here reaches the network.
  vi.stubGlobal("fetch", vi.fn(async () => ({ ok: false, status: 503, json: async () => ({}) })));
  ensureDefaultFieldRenderersRegistered();
  const strict = (id: string) => (_f: string, schema: unknown, ctx: { xRenderer?: string }) =>
    (schema as { "x-renderer"?: unknown })?.["x-renderer"] === id || ctx.xRenderer === id;
  fieldRendererRegistry.register({
    id: ABSENT,
    priority: 100,
    condition: strict(ABSENT),
    renderer: makeExtensionFieldRenderer(ABSENT),
  });
  fieldRendererRegistry.register({
    id: ABSENT_OUTPUT,
    priority: 100,
    // An output step is found by its declared A2UI translator (cinatra#5444).
    a2uiTranslator: "drafts-output",
    condition: strict(ABSENT_OUTPUT),
    renderer: makeExtensionFieldRenderer(ABSENT_OUTPUT),
  });
  fieldRendererRegistry.register({
    id: LIST,
    priority: 100,
    condition: strict(LIST),
    renderer: (({ onChange }: { onChange: (v: unknown) => unknown }) => (
      <Button type="button" onClick={() => void onChange({ listIds: ["L1"], listNames: ["One"] })}>
        Pick one
      </Button>
    )) as never,
  });
  fieldRendererRegistry.register({
    id: FINAL_LIST,
    priority: 100,
    condition: strict(FINAL_LIST),
    renderer: (({ onChange }: { onChange: (v: unknown) => unknown }) => (
      <Button type="button" onClick={() => void onChange({ listName: "Spring" })}>
        Name it
      </Button>
    )) as never,
  });
});

afterEach(() => {
  interrupt.current = null;
  cleanup();
  vi.clearAllMocks();
  vi.unstubAllGlobals();
  fieldRendererRegistry.clear();
  ensureDefaultFieldRenderersRegistered();
});

describe.each(SURFACES)("%s: a person's answer is what the run resumes with", (_name, draw) => {
  it("a form with one field: the typed words", async () => {
    ask(SCHEMA_FIELD_FALLBACK_RENDERER_ID, ONE_FIELD);
    draw();
    await fill({ topic: "Winter travel" });
    await pressContinue();
    expect(sentText()).toBe("Winter travel");
  });

  it("a form with several fields: a reject stays a reject", async () => {
    ask(SCHEMA_FIELD_FALLBACK_RENDERER_ID, DECISION);
    draw();
    await fill({ decision: "reject", note: "Wrong list" });
    await pressContinue();
    expect(sentText()).toBe(JSON.stringify({ decision: "reject", note: "Wrong list" }));
  });

  it("the form drawn for a component this build does not hold: a reject stays a reject", async () => {
    ask(ABSENT, { ...DECISION, "x-renderer": ABSENT });
    draw();
    await fill({ decision: "reject" });
    await pressContinue();
    expect(sentText()).toBe(JSON.stringify({ decision: "reject" }));
  });

  it.each<[string, string, unknown, string]>([
    ["an empty description", SCHEMA_FIELD_FALLBACK_RENDERER_ID, {}, "later"],
    ["words that read as data", SCHEMA_FIELD_FALLBACK_RENDERER_ID, { title: "When?" }, ' {"a": 1}, "no" '],
    ["the box drawn for a component this build does not hold", ABSENT, {}, "reject"],
  ])("a question without fields, the typed words: %s", async (_what, xRenderer, schema, typed) => {
    ask(xRenderer, schema);
    draw();
    await type(typed);
    await pressContinue();
    expect(sentText()).toBe(typed);
  });

  const HELD = { output: "shown", rows: [{ id: 1 }] };
  const NAMED = { ...DECISION, "x-renderer": ABSENT_OUTPUT };
  const OPTIONAL = { type: "object", properties: { note: text, rows: { type: "array" } } };

  it.each<[string, unknown, string, string]>([
    ["a text", {}, " not now ", " not now "],
    ["a number", { type: "number" }, "7", "7"],
    ["a JSON box that was changed", { type: "object" }, '{"decision": "reject"}', '{"decision": "reject"}'],
  ])("a missing component, the page's own Continue takes what stands in the box: %s", async (_w, schema, typed, sent) => {
    ask(ABSENT_OUTPUT, schema, HELD);
    draw();
    await type(typed);
    await pressPageContinue();
    expect(sentText()).toBe(sent);
  });

  it("a missing component, the page's own Continue takes the fields that were typed", async () => {
    ask(ABSENT_OUTPUT, NAMED);
    draw();
    await fill({ decision: "reject" });
    await pressPageContinue();
    expect(sentText()).toBe(JSON.stringify({ decision: "reject" }));
  });

  it.each<[string, unknown]>([
    ["a text box", {}],
    ["a JSON box as it was opened", { type: "object" }],
    ["a form as it was opened", { ...OPTIONAL, "x-renderer": ABSENT_OUTPUT }],
  ])("a missing component with nothing changed is approved as before: %s", async (_what, schema) => {
    ask(ABSENT_OUTPUT, schema, HELD);
    draw();
    await waitFor(() => expect(document.querySelector("input, textarea")).not.toBeNull());
    await pressPageContinue();
    expect(sentText()).toBe(MARKER);
  });

  it.each([["not data"], [""]])("a missing component, a JSON box that holds %j is not sent", async (typed) => {
    ask(ABSENT_OUTPUT, { type: "object" }, HELD);
    draw();
    await type(typed);
    await pressPageContinue();
    expect(flow.sendTask).not.toHaveBeenCalled();
    expect(document.body.textContent).toMatch(/This is not a JSON object|Enter a JSON object for this field/);
    const { toast } = await import("@/lib/cinatra-toast");
    expect(toast.error).toHaveBeenCalledWith(expect.stringMatching(/no answer arrived/));
  });

  const pickOne = () =>
    fireEvent.click(Array.from(document.querySelectorAll("button")).find((b) => b.textContent === "Pick one")!);

  // A field can write before the surface's own effects for the step have run: from
  // its own effect as it is drawn, and so can a pick made the moment it appears.
  // red-first-pin: run panel: a pick written as the step is drawn is sent
  // red-first-pin: stepper: a pick written as the step is drawn is sent
  it(`${_name}: a pick written as the step is drawn is sent`, async () => {
    const DRAWN = "@cinatra-test/drawn-agent:list-picker";
    function PickedAsDrawn({ onChange }: { onChange: (v: unknown) => unknown }) {
      // Once, as it is drawn.
      // eslint-disable-next-line react-hooks/exhaustive-deps
      React.useEffect(() => void onChange({ listIds: ["L1"], listNames: ["One"] }), []);
      return <p>Picked: One</p>;
    }
    fieldRendererRegistry.register({
      id: DRAWN,
      priority: 100,
      condition: (_f: string, _s: unknown, ctx: { xRenderer?: string }) => ctx.xRenderer === DRAWN,
      renderer: PickedAsDrawn as never,
    });
    ask(DRAWN, { type: "object", properties: { listIds: { type: "array", items: { type: "string" } } } });
    draw();
    await waitFor(() => expect(document.body.textContent).toContain("Picked: One"));
    await pressContinue();
    expect(sentText()).toContain('"listIds":["L1"]');
  });

  // red-first-pin: run panel: a send that fails keeps the pick for the next press
  // red-first-pin: stepper: a send that fails keeps the pick for the next press
  it(`${_name}: a send that fails keeps the pick for the next press`, async () => {
    ask(LIST, { type: "object", properties: { listIds: { type: "array", items: { type: "string" } } } });
    draw();
    await waitFor(() => expect(document.body.textContent).toContain("Pick one"));
    await act(async () => {});
    flow.claim.mockRejectedValueOnce(new Error("the claim could not be written"));
    pickOne();
    await pressContinue();
    expect(flow.claim).toHaveBeenCalledTimes(2);
    expect(sentText()).toContain('"listIds":["L1"]');
  });

  it("a plain approve gate without fields: the approval, as before", async () => {
    ask(SCHEMA_FIELD_FALLBACK_RENDERER_ID, { type: "object", properties: { approved: { type: "boolean" } } });
    draw();
    await pressContinue();
    expect(sentText()).toBe(MARKER);
  });
});

it("conversation card: Continue waits for the paused question's minimum length and sends the corrected text once", async () => {
  ask(SCHEMA_FIELD_FALLBACK_RENDERER_ID, { type: "string", minLength: 5 });
  SURFACES.find(([name]) => name === "conversation card")![1]();
  await type("ab");
  await pressPageContinue();
  expect(flow.sendTask).not.toHaveBeenCalled();
  expect(flow.claim).not.toHaveBeenCalled();
  const { toast } = await import("@/lib/cinatra-toast");
  expect(toast.error).toHaveBeenCalledWith(GATE_ANSWER_MISSING_TEXT);

  await type("abcde");
  await pressPageContinue();
  expect(flow.sendTask).toHaveBeenCalledTimes(1);
  expect(sentText()).toBe("abcde");
});

it("stepper: the declared fields are what the run resumes with, also where the values travel as a note too", async () => {
  ask(FINAL_LIST, { type: "object", properties: { listName: text, note: text }, required: ["listName"] });
  SURFACES.find(([name]) => name === "stepper")![1]();
  await waitFor(() => expect(document.body.textContent).toContain("Name it"));
  fireEvent.click(Array.from(document.querySelectorAll("button")).find((b) => b.textContent === "Name it")!);
  await pressContinue();
  expect(sentText()).toBe(JSON.stringify({ listName: "Spring" }));
});

// cinatra#5291: a step that declares its choice sends the picked ids as they are,
// on both run panels, whatever its component's name ends in. No note is built
// from the name of one pack's step.
describe.each(SURFACES.filter(([name]) => name === "run panel" || name === "stepper"))("%s: a declared choice of a list step", (_name, draw) => {
  it("is what the run resumes with, under the former list step's name too", async () => {
    const former = "@cinatra-test/pack-agent-former:list-picker";
    fieldRendererRegistry.register({
      id: former,
      priority: 100,
      midRunHitl: true,
      condition: (_f: string, schema: unknown, ctx: { xRenderer?: string }) =>
        (schema as { "x-renderer"?: unknown })?.["x-renderer"] === former || ctx.xRenderer === former,
      renderer: (({ onChange }: { onChange: (v: unknown) => unknown }) => (
        <Button type="button" onClick={() => void onChange({ listIds: ["L1"] })}>
          Pick one
        </Button>
      )) as never,
    });
    ask(former, { type: "object", properties: { listIds: { type: "array", items: { type: "string" } } } });
    draw();
    await waitFor(() => expect(document.body.textContent).toContain("Pick one"));
    fireEvent.click(Array.from(document.querySelectorAll("button")).find((b) => b.textContent === "Pick one")!);
    await pressContinue();
    expect(sentText()).toBe(JSON.stringify({ listIds: ["L1"] }));
  });
});

// The step view draws no JSON box for the product's own form: it draws a Continue alone.
describe.each(SURFACES.filter(([name]) => name !== "stepper"))("%s: a question described only as an object", (_name, draw) => {
  const HELD = { output: "shown", rows: [{ id: 1 }] };
  const box = () => document.querySelector("textarea")!;
  const open = async () => {
    ask(SCHEMA_FIELD_FALLBACK_RENDERER_ID, { type: "object" }, HELD);
    draw();
    await waitFor(() => expect(box()).not.toBeNull());
    expect(JSON.parse(box().value)).toEqual(HELD);
  };

  it("the changed content is what the run resumes with, as its JSON text", async () => {
    await open();
    const typed = '{"decision": "reject", "count": 12345678901234567890}';
    await type(typed);
    await pressContinue();
    expect(sentText()).toBe(typed);
  });

  it("the content it was opened with is a plain approval, as before", async () => {
    await open();
    await type(JSON.stringify(HELD));
    await pressContinue();
    expect(sentText()).toBe(MARKER);
  });

  it("content that is not data is not sent", async () => {
    await open();
    await type("later");
    await pressPageContinue();
    expect(flow.sendTask).not.toHaveBeenCalled();
    expect(document.body.textContent).toContain("This is not a JSON object");
  });
});

describe("the server never turns a missing answer into an approval", () => {
  const PRESS = { approved: true, approvedAt: "2026-12-17T00:00:00.000Z" };
  const FILE = {
    artifactId: "a",
    representationRevisionId: "r",
    digest: "sha256:x",
    mime: "text/plain",
    originKind: "upload",
  };
  const refused = async (values: unknown) => {
    expect(await approveReviewTask(TASK, values)).toEqual({ ok: false, answerMissing: true });
    expect(flow.claim).not.toHaveBeenCalled();
    expect(flow.sendTask).not.toHaveBeenCalled();
  };

  it.each<[string, unknown]>([
    ["a bare press", PRESS],
    ["no values", undefined],
    ["the marker as words", { userResponse: MARKER }],
    ["the marker beside a file", { userResponse: JSON.stringify({ text: MARKER, attachments: [FILE] }) }],
    ["an answer that is not in the words", { ...PRESS, decision: "reject" }],
  ])("refuses a form with a required field: %s", async (_what, values) => {
    ask(SCHEMA_FIELD_FALLBACK_RENDERER_ID, DECISION);
    await refused(values);
  });

  it("refuses an answer that is not in the words on a question with another component", async () => {
    ask(ABSENT, { ...DECISION, "x-renderer": ABSENT });
    await refused({ ...PRESS, decision: "reject" });
  });

  it.each<[string, string, unknown, unknown]>([
    ["a bare text", SCHEMA_FIELD_FALLBACK_RENDERER_ID, {}, "later"],
    ["a bare text beside a confirmation", SCHEMA_FIELD_FALLBACK_RENDERER_ID, { type: "object" }, "later"],
    ["a bare text on another component", ABSENT, { "x-renderer": ABSENT }, "later"],
  ])("refuses an answer that is not in the words on a question without fields: %s", async (_what, id, schema, values) => {
    ask(id, schema);
    await refused(values);
  });

  it.each<[string, string, unknown, unknown]>([
    ["a press", SCHEMA_FIELD_FALLBACK_RENDERER_ID, {}, PRESS],
    ["no values", SCHEMA_FIELD_FALLBACK_RENDERER_ID, {}, undefined],
    ["an empty box", SCHEMA_FIELD_FALLBACK_RENDERER_ID, {}, ""],
    ["a press beside what another component holds", FINAL_LIST, {}, { ...PRESS, shown: "row" }],
  ])("keeps the plain approve of a question without fields: %s", async (_what, id, schema, values) => {
    ask(id, schema);
    expect(await approveReviewTask(TASK, values)).toEqual({ ok: true });
    expect(sentText()).toBe(MARKER);
  });

  it("a caller's own text on a question without fields is refused, and its values under names stay a plain approve", async () => {
    ask(SCHEMA_FIELD_FALLBACK_RENDERER_ID, {});
    await refused("later");
    // The stored question does not say whether a name is an answer or what a component holds.
    expect(await approveReviewTask(TASK, { ...PRESS, answer: "later" })).toEqual({ ok: true });
    expect(sentText()).toBe(MARKER);
  });

  it("keeps the plain approve of a question whose component answers with a press", async () => {
    ask(ABSENT, {
      type: "object",
      "x-renderer": ABSENT,
      properties: { target: { type: "string", readOnly: true }, decision: text },
      required: ["decision"],
    });
    expect(await approveReviewTask(TASK, { ...PRESS, target: "shown" })).toEqual({ ok: true });
    expect(sentText()).toBe(MARKER);
  });

  it("a form whose fields may all stay empty resumes with an empty answer, not an approval", async () => {
    ask(SCHEMA_FIELD_FALLBACK_RENDERER_ID, { type: "object", properties: { note: text } });
    expect(await approveReviewTask(TASK, PRESS)).toEqual({ ok: true });
    expect(sentText()).toBe("{}");
  });

  it("the resume tool's bare resume is refused the same way, and its words are kept", async () => {
    ask(SCHEMA_FIELD_FALLBACK_RENDERER_ID, DECISION);
    await expect(
      requireAnswerToPausedGate(RUN.id, TASK, { userResponse: undefined, approvalNote: undefined }),
    ).rejects.toThrow(/no answer arrived/);
    const note = { userResponse: undefined, approvalNote: "reject" };
    expect(await requireAnswerToPausedGate(RUN.id, TASK, note)).toBe(note);
  });

  // cinatra#6168: the component a question names is the renderer the gate STORES, as the screens read it (a compiled gate keeps it
  // beside its schema), not only the schema's own key; the fallback's id names no component, it is the app's own form.
  it("a question whose stored component answers with a press keeps its plain approve, though its schema names none", async () => {
    ask(ABSENT, DECISION);
    expect(await approveReviewTask(TASK, PRESS)).toEqual({ ok: true });
    expect(sentText()).toBe(MARKER);
  });

  it("a form the fallback draws is refused a bare press, though its normalised schema names the fallback in its own key", async () => {
    ask(SCHEMA_FIELD_FALLBACK_RENDERER_ID, { ...DECISION, "x-renderer": SCHEMA_FIELD_FALLBACK_RENDERER_ID });
    await refused(PRESS);
  });

  describe("the question read from the run's latest interrupt, where no gate row was written", () => {
    const readFromInterrupt = (xRenderer: string, schema: Record<string, unknown>) => {
      gateRow.current = null;
      interrupt.current = { xRenderer, schema, values: {}, reviewTaskId: TASK };
    };

    it("a stored component keeps its plain press, though the schema names none", async () => {
      readFromInterrupt(ABSENT, DECISION);
      const press = { ...PRESS };
      expect(await requireAnswerToPausedGate(RUN.id, TASK, press)).toBe(press);
    });

    it("a fallback form refuses a bare press, though the schema names the fallback in its own key", async () => {
      readFromInterrupt(SCHEMA_FIELD_FALLBACK_RENDERER_ID, { ...DECISION, "x-renderer": SCHEMA_FIELD_FALLBACK_RENDERER_ID });
      await expect(requireAnswerToPausedGate(RUN.id, TASK, PRESS)).rejects.toThrow(/no answer arrived/);
    });
  });

  // The approval marker is no answer in any field that can carry one: the resume text is the note when the text is blank.
  it.each<[string, unknown]>([
    ["the marker as the note", { ...PRESS, approvalNote: MARKER }],
    ["the marker as a padded note", { approvalNote: `  ${MARKER}\n` }],
    ["the marker as the note beside a blank text", { userResponse: "  ", approvalNote: MARKER }],
  ])("refuses a form with a required field: %s", async (_what, values) => {
    ask(SCHEMA_FIELD_FALLBACK_RENDERER_ID, DECISION);
    await refused(values);
  });

  it("the resume tool refuses the marker as its note", async () => {
    ask(SCHEMA_FIELD_FALLBACK_RENDERER_ID, DECISION);
    await expect(
      requireAnswerToPausedGate(RUN.id, TASK, { userResponse: undefined, approvalNote: MARKER }),
    ).rejects.toThrow(/no answer arrived/);
  });

  it("a question without fields keeps its plain approve when the note is the marker", async () => {
    ask(SCHEMA_FIELD_FALLBACK_RENDERER_ID, {});
    expect(await approveReviewTask(TASK, { ...PRESS, approvalNote: MARKER })).toEqual({ ok: true });
    expect(sentText()).toBe(MARKER);
  });

  // The call names no renderer: the code before cinatra#5291 read one for the list step.
  it("files join the answer, and never the approval marker in its place", () => {
    const sent = carryGateAnswer({
      reviewTaskId: TASK,
      schema: ONE_FIELD,
      payload: { topic: "Winter travel" },
      attachments: [FILE as never],
    }) as { userResponse: string };
    expect(JSON.parse(sent.userResponse)).toEqual({ text: "Winter travel", attachments: [FILE] });
  });

  it("the refusal is a plain sentence", async () => {
    const gate = await import("../hitl-gate-submit");
    expect(() => gate.readApproveOutcome({ ok: false, answerMissing: true })).toThrow(/no answer arrived.*still open/);
    expect(gate.gateSubmitFailureText(new gate.GateAnswerMissingError())).toBe(gate.GATE_ANSWER_MISSING_TEXT);
  });
});

// A FILE GOES WITH THE ANSWER, WHATEVER THE FIELD IS NAMED (cinatra#7570). The run panel and the stepper keep
// the files that come with a message of the box under the run. That box draws no paperclip today, so these cases hand
// the file to the action the screens lend it (`windowScreen.current.onSubmit`). The conversation card keeps no files.
const ATTACHED = {
  artifactId: "file-1",
  representationRevisionId: "file-rev-1",
  digest: "sha256:0",
  mime: "text/plain",
  originKind: "upload",
};
const withFile = (words: string) => JSON.stringify({ text: words, attachments: [ATTACHED] });
/** Hands the file over as the page's window would: beside a message to the assistant. */
async function attachFile() {
  await waitFor(() => expect(windowScreen.current).not.toBeNull());
  await act(async () => {
    // The assistant is not reached here; the file waits for the answer all the same.
    await windowScreen.current!.onSubmit("See the file", [ATTACHED] as never[]).catch(() => undefined);
  });
}
/** The questions of steps whose one field is the text the run resumes with, and one that is named otherwise. */
const ADDRESS = { type: "object", properties: { userResponse: { type: "string", title: "Address", "x-required": true } } };
const ONE_WORDS_FIELD: Array<[string, string, unknown]> = [
  ["a required address", "userResponse", ADDRESS],
  ["a longer text", "userResponse", { type: "object", properties: { userResponse: { type: "string", title: "Text", "x-multiline": true, "x-required": true } } }],
  ["a review note", "userResponse", { type: "object", properties: { userResponse: { type: "string", title: "Review" } }, required: ["userResponse"] }],
  ["a field with another name", "topic", ONE_FIELD],
];

describe.each(SURFACES.filter(([name]) => name !== "conversation card"))("%s: a file attached to an answer", (surface, draw) => {
  beforeEach(() => {
    windowScreen.current = null;
  });

  it.each(ONE_WORDS_FIELD)(`${surface}: the run receives the words and the file: %s`, async (_what, field, schema) => {
    ask(SCHEMA_FIELD_FALLBACK_RENDERER_ID, schema);
    draw();
    await attachFile();
    await fill({ [field]: "Two words" });
    await pressContinue();
    expect(sentText()).toBe(withFile("Two words"));
  });

  it.each(ONE_WORDS_FIELD)(`${surface}: without a file the run receives the words alone: %s`, async (_what, field, schema) => {
    ask(SCHEMA_FIELD_FALLBACK_RENDERER_ID, schema);
    draw();
    await fill({ [field]: "Two words" });
    await pressContinue();
    expect(sentText()).toBe("Two words");
  });

  it(`${surface}: the page's own Continue sends the words and the file`, async () => {
    // A component that writes the value its step declares; the page's own Continue sends it.
    const WRITES = "@cinatra-test/drawn-agent:output";
    fieldRendererRegistry.register({
      id: WRITES,
      priority: 100,
      a2uiTranslator: "drafts-output",
      condition: (_f: string, _s: unknown, ctx: { xRenderer?: string }) => ctx.xRenderer === WRITES,
      renderer: (({ onChange }: { onChange: (v: unknown) => unknown }) => (
        <Button type="button" onClick={() => void onChange({ userResponse: "Two words" })}>
          Write it
        </Button>
      )) as never,
    });
    ask(WRITES, ADDRESS);
    draw();
    await attachFile();
    await waitFor(() => expect(document.body.textContent).toContain("Write it"));
    fireEvent.click(Array.from(document.querySelectorAll("button")).find((b) => b.textContent === "Write it")!);
    await pressContinue();
    expect(sentText()).toBe(withFile("Two words"));
  });

  it(`${surface}: a send that fails keeps the file for the next press`, async () => {
    ask(SCHEMA_FIELD_FALLBACK_RENDERER_ID, ADDRESS);
    draw();
    await attachFile();
    await fill({ userResponse: "Two words" });
    flow.claim.mockRejectedValueOnce(new Error("the claim could not be written"));
    await pressContinue();
    expect(flow.claim).toHaveBeenCalledTimes(2);
    expect(sentText()).toBe(withFile("Two words"));
  });

  it(`${surface}: a send that fails after the form has left the page keeps the file for the next press`, async () => {
    ask(SCHEMA_FIELD_FALLBACK_RENDERER_ID, ADDRESS);
    draw();
    await attachFile();
    await fill({ userResponse: "Two words" });
    const form = document.querySelector("#field-userResponse")!;
    let fail!: (reason: Error) => void;
    flow.claim.mockImplementationOnce(() => new Promise<never>((_ok, no) => (fail = no)));
    await pressPageContinue();
    await waitFor(() => expect(flow.claim).toHaveBeenCalledTimes(1));
    await act(async () => fail(new Error("the claim could not be written")));
    // The stepper takes the form away while the answer is on its way, and draws it anew.
    if (surface === "stepper") expect(form.isConnected).toBe(false);
    await fill({ userResponse: "Two words" });
    await pressContinue();
    expect(sentText()).toBe(withFile("Two words"));
  });

  it(`${surface}: an answer that holds its file already is not wrapped again, and takes a file it does not hold`, async () => {
    const HOLDS = "@cinatra-test/drawn-agent:holds-files";
    const OTHER = { ...ATTACHED, artifactId: "file-2" };
    const held = JSON.stringify({ text: "Two words", attachments: [ATTACHED, OTHER] });
    let written = held;
    fieldRendererRegistry.register({
      id: HOLDS,
      priority: 100,
      a2uiTranslator: "drafts-output",
      condition: (_f: string, _s: unknown, ctx: { xRenderer?: string }) => ctx.xRenderer === HOLDS,
      renderer: (({ onChange }: { onChange: (v: unknown) => unknown }) => (
        <Button type="button" onClick={() => void onChange({ userResponse: written })}>
          Write it
        </Button>
      )) as never,
    });
    const sentWith = async (text: string) => {
      written = text;
      flow.sendTask.mockClear();
      ask(HOLDS, ADDRESS);
      draw();
      await attachFile();
      await waitFor(() => expect(document.body.textContent).toContain("Write it"));
      fireEvent.click(Array.from(document.querySelectorAll("button")).find((b) => b.textContent === "Write it")!);
      await pressContinue();
      return JSON.parse(sentText()!);
    };
    expect(await sentWith(held)).toEqual(JSON.parse(held));
    cleanup();
    windowScreen.current = null;
    const one = JSON.stringify({ text: "Two words", attachments: [OTHER] });
    expect(await sentWith(one)).toEqual({ text: "Two words", attachments: [OTHER, ATTACHED] });
  });
});

describe.each(SURFACES.filter(([name]) => name !== "conversation card"))("%s: no waiting file is left out without a word", (surface, draw) => {
  const files = (n: number) => Array.from({ length: n }, (_, i) => ({ ...ATTACHED, artifactId: `file-${i + 1}` }));
  const attach = async (list: unknown[]) => {
    await waitFor(() => expect(windowScreen.current).not.toBeNull());
    await act(async () => {
      await windowScreen.current!.onSubmit("See the files", list as never[]).catch(() => undefined);
    });
  };
  const errors = async () => vi.mocked((await import("@/lib/cinatra-toast")).toast.error).mock.calls.map((c) => c[0]);
  beforeEach(async () => {
    windowScreen.current = null;
    vi.mocked((await import("@/lib/cinatra-toast")).toast.error).mockClear();
  });
  afterEach(() => {
    gateRow.task = "wayflow-task-1";
    gateRow.surfaces = undefined;
  });

  /** A component of its own that writes a whole answer. */
  const WRITES = "@cinatra-test/drawn-agent:full";
  let written = "Two words";
  const registerWriter = () =>
    fieldRendererRegistry.register({
      id: WRITES,
      priority: 100,
      a2uiTranslator: "drafts-output",
      condition: (_f: string, _s: unknown, ctx: { xRenderer?: string }) => ctx.xRenderer === WRITES,
      renderer: (({ onChange }: { onChange: (v: unknown) => unknown }) => (
        <Button type="button" onClick={() => void onChange({ userResponse: written })}>
          Write it
        </Button>
      )) as never,
    });
  const write = async () => {
    await waitFor(() => expect(document.body.textContent).toContain("Write it"));
    fireEvent.click(Array.from(document.querySelectorAll("button")).find((b) => b.textContent === "Write it")!);
  };

  it(`${surface}: an answer that is full is not sent, and its file goes with the next one`, async () => {
    const waiting = { ...ATTACHED, artifactId: "file-21" };
    written = JSON.stringify({ text: "Two words", attachments: files(20) });
    registerWriter();
    ask(WRITES, ADDRESS);
    draw();
    await attach([waiting]);
    await write();
    await pressPageContinue();
    await waitFor(async () => expect(await errors()).toEqual(["No more than 20 files can go with one answer. Nothing was sent."]));
    expect(flow.sendTask).not.toHaveBeenCalled();
    written = "Two words";
    await write();
    await pressContinue();
    expect(JSON.parse(sentText()!)).toEqual({ text: "Two words", attachments: [waiting] });
  });

  it(`${surface}: files past the limit are refused when they are attached, and the answer can still be sent`, async () => {
    ask(SCHEMA_FIELD_FALLBACK_RENDERER_ID, ADDRESS);
    draw();
    await attach(files(19));
    await attach(files(21).slice(19));
    expect(await errors()).toEqual(["No more than 20 files can go with one answer. The new files were not added to it."]);
    await fill({ userResponse: "Two words" });
    await pressContinue();
    expect(JSON.parse(sentText()!)).toEqual({ text: "Two words", attachments: files(19) });
  });

  /** A list the run asks to pick from; a failed read of it offers Try again. */
  const list = (task: string, read: "ok" | "failed") => {
    const surfaceId = a2uiGateSurfaceId(RUN.id, task);
    gateRow.task = task;
    gateRow.surfaces = {
      [surfaceId]: translateChoiceGateToA2Ui({
        surfaceId,
        question: "Which one?",
        rows: read === "ok" ? [{ id: "row-a", title: "One" }] : [],
        selection: "one",
        minSelected: 1,
        emptyText: "Nothing to pick yet.",
        read,
        retryAction: { name: "retry", label: "Try again" },
        retryValue: "read-again",
        submitAction: { name: "submit", label: "Continue" },
      }).map((m) => readA2UiFrame(m, RUN.id)),
    };
    ask(SCHEMA_FIELD_FALLBACK_RENDERER_ID, { type: "object", properties: {} });
  };
  const pressTryAgain = async () => {
    const button = () => Array.from(document.querySelectorAll("button")).find((b) => b.textContent?.includes("Try again"));
    await waitFor(() => expect(button()).toBeDefined());
    await act(async () => fireEvent.click(button()!));
    await waitFor(() => expect(flow.sendTask).toHaveBeenCalledTimes(1));
    expect(sentText()).toBe("read-again");
    flow.sendTask.mockClear();
  };

  it(`${surface}: a file goes with the pick after Try again, whose question has a new review task`, async () => {
    list("wayflow-task-1", "failed");
    draw();
    await attachFile();
    await pressTryAgain();
    // The run asks the same step again: a new review task of the same step.
    list("wayflow-task-2", "ok");
    await act(async () => redraw());
    await waitFor(() => expect(document.querySelector('[role="radio"]')).not.toBeNull());
    fireEvent.click(document.querySelector('[role="radio"]')!);
    await pressContinue();
    expect(JSON.parse(sentText()!).attachments).toEqual([ATTACHED]);
  });

  it(`${surface}: a file does not go with the answer to another step that follows Try again`, async () => {
    list("wayflow-task-1", "failed");
    draw();
    await attachFile();
    await pressTryAgain();
    written = "Two words";
    registerWriter();
    gateRow.task = "wayflow-task-2";
    gateRow.surfaces = undefined;
    ask(WRITES, ADDRESS);
    await act(async () => redraw());
    await write();
    await pressContinue();
    expect(sentText()).toBe("Two words");
  });

  it(`${surface}: a file does not go with the answer to the next question when its own went away`, async () => {
    ask(SCHEMA_FIELD_FALLBACK_RENDERER_ID, ADDRESS);
    draw();
    await attachFile();
    // Another person answered: the same step asks a new question, and nothing was sent from here.
    gateRow.task = "wayflow-task-2";
    await act(async () => redraw());
    await fill({ userResponse: "Two words" });
    await pressContinue();
    expect(sentText()).toBe("Two words");
  });

  it(`${surface}: an accepted answer takes its file off the list, and a file added meanwhile waits on`, async () => {
    const LATER = { ...ATTACHED, artifactId: "file-2" };
    written = "Two words";
    registerWriter();
    ask(WRITES, ADDRESS);
    draw();
    await attachFile();
    await write();
    const lent = windowScreen.current!;
    flow.sendTask.mockImplementationOnce(async () => {
      void lent.onSubmit("One more", [LATER] as never[]).catch(() => undefined);
      return { id: "task-next", status: { state: "completed" }, contextId: "ctx-1" };
    });
    await pressContinue();
    expect(sentText()).toBe(withFile("Two words"));
    flow.sendTask.mockClear();
    // The same question still stands, and a second answer goes out.
    await act(async () => redraw());
    await write();
    await pressContinue();
    expect(JSON.parse(sentText()!)).toEqual({ text: "Two words", attachments: [LATER] });
  });
});

// A file goes with an answer that has no words: a field that may stay empty, a question without a field, a component
// that sends what the question does not declare. The run receives what it receives without a file, and the file.
const APPROVED = "[Approved by operator]";
const optional = (...names: string[]) => ({
  type: "object",
  properties: Object.fromEntries(names.map((n) => [n, { type: "string", title: n }])),
});
const WITHOUT_WORDS: Array<[string, unknown, string]> = [
  ["one field that may stay empty", optional("topic"), "{}"],
  ["a userResponse that may stay empty", optional("userResponse"), "{}"],
  ["two fields that may stay empty", optional("topic", "tone"), "{}"],
  ["no field", { type: "object", properties: {} }, APPROVED],
  ["a field named approved alone", { type: "object", properties: { approved: { type: "boolean" } } }, APPROVED],
];
describe.each(SURFACES.filter(([name]) => name !== "conversation card"))("%s: a file goes with an answer that has no words", (surface, draw) => {
  beforeEach(() => {
    windowScreen.current = null;
  });

  it.each(WITHOUT_WORDS)(`${surface}: %s`, async (_what, schema, words) => {
    ask(SCHEMA_FIELD_FALLBACK_RENDERER_ID, schema);
    draw();
    await attachFile();
    await pressContinue();
    expect(sentText()).toBe(withFile(words));
  });

  /** A component that hands over `value` when its button is pressed. */
  const component = (id: string, value: unknown, rest: Record<string, unknown>) =>
    fieldRendererRegistry.register({
      id,
      priority: 100,
      condition: (_f: string, _s: unknown, ctx: { xRenderer?: string }) => ctx.xRenderer === id,
      renderer: (({ onChange }: { onChange: (v: unknown) => unknown }) => (
        <Button type="button" onClick={() => void onChange(value)}>
          Hand it over
        </Button>
      )) as never,
      ...rest,
    } as never);
  const handOver = async () => {
    const button = () => Array.from(document.querySelectorAll("button")).find((b) => b.textContent === "Hand it over");
    await waitFor(() => expect(button()).toBeDefined());
    await act(async () => fireEvent.click(button()!));
  };

  it.each<[string, unknown, unknown]>([
    ["values the question does not declare", { picked: "a" }, { type: "object", properties: {} }],
    ["a blank value", "", { type: "string" }],
  ])(`${surface}: a component that sends %s`, async (_what, value, schema) => {
    const id = "@cinatra-test/drawn-agent:sends";
    component(id, value, { drawsOwnSubmit: true });
    ask(id, schema);
    draw();
    await attachFile();
    await handOver();
    await waitFor(() => expect(flow.sendTask).toHaveBeenCalledTimes(1));
    expect(sentText()).toBe(withFile(APPROVED));
  });

  it(`${surface}: a note a component wrote stays the answer beside the file`, async () => {
    const id = "@cinatra-test/drawn-agent:notes";
    component(id, { approvalNote: "Looks good" }, { midRunHitl: true });
    ask(id, { type: "object", properties: {} });
    draw();
    await attachFile();
    await handOver();
    await pressContinue();
    expect(sentText()).toBe(withFile("Looks good"));
  });

  it(`${surface}: a context question without a candidate keeps its empty selection beside the file`, async () => {
    const id = "@cinatra-test/drawn-agent:context-selector";
    component(id, {}, { midRunHitl: true });
    ask(id, { type: "object", properties: {} }, { slotMeta: { slotId: "slot-1", resolutionMode: "manual" }, selectedRefs: [] });
    draw();
    await attachFile();
    await pressContinue();
    expect(sentText()).toBe(withFile(JSON.stringify({ slotId: "slot-1", resolutionMode: "manual", selectedRefs: [] })));
  });
});

describe("carryGateAnswer: files beside an answer that already has its words", () => {
  const carry = (payload: unknown, attachments: unknown[] = [ATTACHED]) =>
    carryGateAnswer({ reviewTaskId: TASK, schema: ADDRESS, payload, attachments: attachments as never[] });

  it("the words and the note each take the files, and keep every other key", () => {
    expect(carry({ userResponse: " a b ", kept: 1 })).toEqual({ userResponse: withFile(" a b "), kept: 1 });
    // A form's own answer can read as an object with a text; without files in it, it holds none yet.
    expect(carry({ userResponse: '{"text":"a"}' })).toEqual({ userResponse: withFile('{"text":"a"}') });
    expect(carry({ approvalNote: " a b " })).toEqual({ approvalNote: " a b ", userResponse: withFile("a b") });
  });

  it("an answer without words takes the files beside the approval, and is the same payload without a file", () => {
    const words = { text: "[Approved by operator]", attachments: [ATTACHED] };
    for (const [schema, payload] of [
      [ONE_FIELD, { topic: "" }],
      [ONE_FIELD, null],
      [{ type: "object", properties: {} }, { picked: "a" }],
      [{ type: "string" }, ""],
      [{}, null],
    ]) {
      const given = { reviewTaskId: TASK, schema, payload };
      expect(carryGateAnswer({ ...given, attachments: [] })).toBe(payload);
      const sent = carryGateAnswer({ ...given, attachments: [ATTACHED] as never[] }) as Record<string, unknown>;
      expect(sent).toMatchObject(payload === null || payload === "" ? {} : (payload as object));
      expect(JSON.parse(sent.userResponse as string)).toEqual(words);
    }
  });

  it("an answer without files, one that carries its files already and a Try again are the same payload", () => {
    expect(carry({ userResponse: withFile("a b") })).toEqual({ userResponse: withFile("a b") });
    for (const [payload, files] of [
      [{ userResponse: "a b" }, []],
      [{ approvalNote: "a b" }, []],
      [choiceRetryPayload("again"), [ATTACHED]],
    ] as Array<[Record<string, unknown>, unknown[]]>) {
      expect(carry(payload, files)).toBe(payload);
    }
  });
});
