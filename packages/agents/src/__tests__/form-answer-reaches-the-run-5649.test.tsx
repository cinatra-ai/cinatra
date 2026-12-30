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
 *     page's own Continue is pressed, and the changed content of a JSON box.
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
  approveReviewTask: async (...args: Parameters<typeof approveReviewTask>) => {
    const { approveReviewTaskInternal } = await import("../review-task-actions");
    await approveReviewTaskInternal(args[0], "user-1", args[1], args[2], args[3], undefined, undefined, args[4]);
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
/** The window's own submit, the road its paperclip takes; the panel itself is the real one. */
const conversation = vi.hoisted(() => ({
  onSubmit: null as null | ((prompt: string, attachments?: unknown[]) => unknown),
}));
vi.mock("../hitl-conversation-panel", async (orig) => {
  const real = await orig<typeof import("../hitl-conversation-panel")>();
  function PassThrough(props: React.ComponentProps<typeof real.HitlConversationPanel>) {
    React.useLayoutEffect(() => {
      // Only a window that is drawn takes a file.
      conversation.onSubmit = props.visible ? (props.onSubmit as typeof conversation.onSubmit) : null;
    });
    return <real.HitlConversationPanel {...props} />;
  }
  return { ...real, HitlConversationPanel: PassThrough };
});
vi.mock("../agent-ui-override-registry", () => ({ agentUIOverrideRegistry: { resolve: () => null } }));
const surfaces = vi.hoisted(() => ({ current: undefined as Record<string, unknown> | undefined }));
vi.mock("../use-ag-ui-run-stream", () => ({
  useAgUiRunStream: () => ({
    status: "pending_approval",
    error: null,
    presentationHint: null,
    isLive: true,
    interruptContext: gateRow.current && {
      schema: gateRow.current.inputSchema,
      xRenderer: gateRow.current.xRenderer,
      values: gateRow.current.values,
      reviewTaskId: "wayflow-task-1",
      fieldName: undefined,
    },
    streamedText: "",
    dataPartFrames: [],
    a2uiSurfaces: surfaces.current,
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

import { readA2UiFrame } from "@cinatra-ai/agent-ui-protocol";
import { translateChoiceGateToA2Ui } from "@cinatra-ai/agent-ui-protocol/choice-translator";
import { Button } from "@/components/ui/button";
import { SCHEMA_FIELD_FALLBACK_RENDERER_ID } from "../agent-builder-ids";
import { AgentHitlScreenCard } from "../agent-hitl-screen-card";
import { AgenticRunPanel } from "../agentic-run-panel";
import { makeExtensionFieldRenderer } from "../extension-field-renderer";
import { fieldRendererRegistry, noteFieldRendererBindingKinds } from "../field-renderer-registry";
import { approveReviewTask } from "../hitl-actions";
import { carryGateAnswer, GATE_ANSWER_MISSING_TEXT } from "../hitl-gate-submit";
import { LifecycleCardSurfaceProvider } from "../lifecycle-card-runtime";
import { OrchestratorStepperPanel } from "../orchestrator-stepper-panel";
import { ensureDefaultFieldRenderersRegistered } from "../register-default-renderers";
import { requireAnswerToPausedGate } from "../review-task-actions";
import { RunPageChrome } from "../run-page-chrome";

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

/** Draws a surface, for a step that takes files inside the run page, which owns the window with the paperclip. */
let onRunPage = false;
const mount = (surface: React.ReactElement) => render(onRunPage ? <RunPageChrome>{surface}</RunPageChrome> : surface);

const SURFACES: Array<[string, () => void]> = [
  [
    "run panel",
    () =>
      void mount(
        <AgenticRunPanel
          runId={RUN.id}
          initialStatus="pending_approval"
          initialError={null}
          initialMessages={[]}
          agUiEnabled
          templateId="tpl-1"
        />,
      ),
  ],
  [
    "stepper",
    () =>
      void mount(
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
        />,
      ),
  ],
  [
    "conversation card",
    () =>
      void mount(
        <LifecycleCardSurfaceProvider host="chat_thread">
          <AgentHitlScreenCard runId={RUN.id} wireRef="wire-1" />
        </LifecycleCardSurfaceProvider>,
      ),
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
  onRunPage = false;
  conversation.onSubmit = null;
  surfaces.current = undefined;
  cleanup();
  vi.clearAllMocks();
  vi.unstubAllGlobals();
  fieldRendererRegistry.clear();
  ensureDefaultFieldRenderersRegistered();
});

describe("run panel on the run page: a file goes with the answer (cinatra#7570)", () => {
  const draw = SURFACES[0]![1];
  const FILE = {
    artifactId: "a", representationRevisionId: "r", digest: "sha256:x", mime: "text/plain", originKind: "upload",
  };
  const attach = async () => {
    await waitFor(() => expect(conversation.onSubmit).not.toBeNull());
    await act(async () => void (await conversation.onSubmit!("", [FILE])));
  };
  const start = (field: string) => {
    onRunPage = true;
    ask(SCHEMA_FIELD_FALLBACK_RENDERER_ID, { type: "object", properties: { [field]: text }, required: [field] });
    draw();
  };
  /** The page's own Continue, pressed once it can be. */
  const press = async () => {
    const last = () =>
      Array.from(document.querySelectorAll<HTMLButtonElement>("button")).filter((b) => /Continue/.test(b.textContent ?? "")).at(-1);
    await waitFor(() => expect(last()?.disabled).toBe(false));
    fireEvent.click(last()!);
  };
  const sent = () => waitFor(() => expect(flow.sendTask).toHaveBeenCalledTimes(1), { timeout: 10_000 });

  it.each(["userResponse", "topic"])("the field is named %s: the words and the file", async (field) => {
    start(field);
    await attach();
    await fill({ [field]: "Winter travel" });
    await press();
    await sent();
    expect(JSON.parse(sentText()!)).toEqual({ text: "Winter travel", attachments: [FILE] });
  });

  it.each(["userResponse", "topic"])("the field is named %s, no file: the words alone", async (field) => {
    start(field);
    await fill({ [field]: "Winter travel" });
    await press();
    await sent();
    expect(sentText()).toBe("Winter travel");
  });

  it.each([true, false])("words that look like an envelope stay the person's words, file %s", async (withFile) => {
    start("topic");
    if (withFile) await attach();
    await fill({ topic: '{"text":""}' });
    await press();
    await sent();
    if (withFile) expect(JSON.parse(sentText()!)).toEqual({ text: '{"text":""}', attachments: [FILE] });
    else expect(sentText()).toBe('{"text":""}');
  });

  /** Draws the step as a list to pick from, on the surface the run published for it. */
  const startChoice = (read: "ok" | "failed") => {
    const surfaceId = `${RUN.id}:hitl:${TASK}`;
    surfaces.current = {
      [surfaceId]: translateChoiceGateToA2Ui({
        surfaceId, question: "Which one?", rows: read === "ok" ? [{ id: "row-a", title: "Quill one" }] : [], selection: "several", minSelected: 1,
        emptyText: "Nothing yet.", read, submitAction: { name: "submit", label: "Continue" },
        retryAction: { name: "retry", label: "Try again" }, retryValue: "read it again",
      }).map((m) => readA2UiFrame(m, RUN.id)),
    };
    onRunPage = true;
    ask(LIST, { type: "object", properties: {} });
    draw();
  };
  const onSurface = (selector: string) => document.querySelector<HTMLElement>(`[data-a2ui-gate-surface] ${selector}`);

  it("a pick from the step's own list: the pick and the file", async () => {
    startChoice("ok");
    await waitFor(() => expect(onSurface('[role="checkbox"]')).not.toBeNull());
    await attach();
    fireEvent.click(onSurface('[role="checkbox"]')!);
    await waitFor(() => expect((onSurface("button:not([role])") as HTMLButtonElement).disabled).toBe(false));
    fireEvent.click(onSurface("button:not([role])")!);
    await sent();
    expect(JSON.parse(sentText()!)).toEqual({ text: JSON.stringify({ selected: [{ id: "row-a", title: "Quill one" }] }), attachments: [FILE] });
  });

  it("Try again on that list takes no file", async () => {
    startChoice("failed");
    const again = () => Array.from(document.querySelectorAll("button")).find((b) => b.textContent === "Try again");
    await waitFor(() => expect(again()).toBeDefined());
    await attach();
    fireEvent.click(again()!);
    await sent();
    expect(sentText()).toBe("read it again");
  });

  it("a grouped form's own send: the answer and the file", async () => {
    const GROUPED = "@cinatra-test/pack-agent:grouped";
    noteFieldRendererBindingKinds([{ id: GROUPED, kind: "wayflow-setup-form" }]);
    fieldRendererRegistry.register({
      id: GROUPED,
      priority: 1000,
      drawsOwnSubmit: true,
      condition: (_f, _s, ctx) => ctx.xRenderer === GROUPED,
      renderer: (({ onChange }: { onChange: (v: unknown) => unknown }) => (
        <Button type="button" onClick={() => void onChange({ userResponse: "Winter travel" })}>
          Send the form
        </Button>
      )) as never,
    });
    onRunPage = true;
    ask(GROUPED, { type: "object", properties: {} });
    draw();
    const send = () => Array.from(document.querySelectorAll("button")).find((b) => b.textContent === "Send the form");
    await waitFor(() => expect(send()).toBeDefined());
    await attach();
    fireEvent.click(send()!);
    await sent();
    expect(JSON.parse(sentText()!)).toEqual({ text: "Winter travel", attachments: [FILE] });
  });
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
    originKind: "upload" as const,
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

  it("reads what a person typed as it stands, with files and without", async () => {
    ask(SCHEMA_FIELD_FALLBACK_RENDERER_ID, ONE_FIELD);
    for (const typed of ['{"text":""}', '{"text":"[Approved by operator]"}', '{"text":"a","attachments":[]}']) {
      for (const files of [[FILE], []]) {
        const values = carryGateAnswer({ reviewTaskId: TASK, schema: ONE_FIELD, payload: { topic: typed } });
        flow.sendTask.mockClear();
        expect(await approveReviewTask(TASK, values, undefined, undefined, files)).toEqual({ ok: true });
        expect(sentText()).toBe(files.length === 0 ? typed : JSON.stringify({ text: typed, attachments: files }));
      }
    }
  });

  it("no words are no answer, with files too", async () => {
    ask(SCHEMA_FIELD_FALLBACK_RENDERER_ID, ONE_FIELD);
    for (const userResponse of [undefined, "", MARKER]) {
      expect(await approveReviewTask(TASK, { approved: true, userResponse }, undefined, undefined, [FILE])).toEqual({ ok: false, answerMissing: true });
    }
    expect(flow.sendTask).not.toHaveBeenCalled();
  });

  it.each([
    [{ approvalNote: "  note  " }, "note"],
    [null, MARKER],
    [{ userResponse: " " }, MARKER],
  ] as const)("sends files with the resume text for %j", async (values, text) => {
    ask(SCHEMA_FIELD_FALLBACK_RENDERER_ID, {});
    await approveReviewTask(TASK, values, undefined, undefined, [FILE]);
    expect(JSON.parse(sentText()!)).toEqual({ text, attachments: [FILE] });
  });

  it("sends files with an empty optional form", async () => {
    ask(SCHEMA_FIELD_FALLBACK_RENDERER_ID, { ...ONE_FIELD, required: [] });
    await approveReviewTask(TASK, PRESS, undefined, undefined, [FILE]);
    expect(JSON.parse(sentText()!)).toEqual({ text: "{}", attachments: [FILE] });
  });

  it("the refusal is a plain sentence", async () => {
    const gate = await import("../hitl-gate-submit");
    expect(() => gate.readApproveOutcome({ ok: false, answerMissing: true })).toThrow(/no answer arrived.*still open/);
    expect(gate.gateSubmitFailureText(new gate.GateAnswerMissingError())).toBe(gate.GATE_ANSWER_MISSING_TEXT);
  });
});
