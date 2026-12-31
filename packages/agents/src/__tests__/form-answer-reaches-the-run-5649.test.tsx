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
  record: vi.fn(async (_row: { submittedValues?: Record<string, unknown> | null }) => "captured-prompt"),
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
  readLatestDurableHitlGateArtifact: vi.fn(async () => null),
  transitionRunStatus: vi.fn(async () => undefined),
}));
vi.mock("../agent-run-hitl-prompts", () => ({
  readDurableHitlGateForContinue: async () => gateRow.current,
  captureHitlPromptForContinue: flow.record,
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
  resolveActorGrantsForUserInOrg: vi.fn(async () => ({ projectGrants: [], teamIds: [] })),
}));
/** What the browser sends of the arguments of a server action, by React's own encoder, and what they are on the server.
 *  The encoder refuses what is no plain object. It writes `undefined` as "$undefined" and a "$" of a text as "$$". */
async function overTheWire<T>(args: T): Promise<T> {
  const { encodeReply } = await import("next/dist/compiled/react-server-dom-turbopack/client.browser");
  const undo = (value: unknown): unknown => {
    if (value === "$undefined") return undefined;
    if (typeof value === "string") return value.startsWith("$$") ? value.slice(1) : value;
    if (Array.isArray(value)) return value.map(undo);
    return value && typeof value === "object" ? Object.fromEntries(Object.entries(value).map(([name, entry]) => [name, undo(entry)])) : value;
  };
  return undo(JSON.parse(await encodeReply(args))) as T;
}
// The session read of the action is stood in for; the approve core is the real one.
vi.mock("../actions", () => ({
  approveReviewTask: async (...given: [string, unknown?, string?, (Record<string, unknown> | null)?, Record<string, unknown>?]) => {
    const args = await overTheWire(given);
    const { approveReviewTaskInternal } = await import("../review-task-actions");
    await approveReviewTaskInternal(args[0], "user-1", args[1], args[2], args[3], undefined, undefined, { answeredFields: args[4] });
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
    status: gateRow.current ? "pending_approval" : "completed",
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
const screenState = vi.hoisted(() => () => ({
  state: "asking" as const,
  runId: "run-1",
  screenRef: "screen-1",
  gate: {
    reviewTaskId: "wayflow-task-1",
    xRenderer: gateRow.current!.xRenderer,
    inputSchema: gateRow.current!.inputSchema,
    currentValues: gateRow.current!.values,
    fieldName: undefined,
  },
}));
vi.mock("../agent-hitl-screen-actions", () => ({ getAgentHitlScreenStateAction: async () => screenState() }));
// The two routes are the real ones, down to the approve core. Who asks is stood in for.
vi.mock("../agent-hitl-screen-core", async (orig) => ({
  ...(await orig<Record<string, unknown>>()),
  agentHitlScreenStateForRun: async () => screenState(),
}));
vi.mock("@cinatra-ai/agents", async () => ({
  approveReviewTaskInternal: (await import("../review-task-actions")).approveReviewTaskInternal,
}));
vi.mock("../auth-policy", async (orig) => ({
  ...(await orig<Record<string, unknown>>()),
  enforceRunAccess: async () => undefined,
}));
vi.mock("@/lib/lifecycle/widget-lifecycle-actor", () => ({ WIDGET_HITL_SCREEN_SUBMIT_GRANT: {} }));
vi.mock("@/lib/lifecycle/recommendation-hold-widget-branch", () => ({
  resolveWidgetRecommendationCaller: async () => ({ claims: { userId: "user-1" }, actorCtx: { actor: { userId: "user-1" } } }),
  widgetSessionOwnsRun: () => true,
}));
vi.mock("@/lib/a2a-cors", () => ({ corsHeaders: () => ({}) }));
vi.mock("@/lib/a2a-auth", () => ({
  verifyA2AAccessToken: async () => ({
    ok: true,
    subject: "user-1",
    actorContext: { principalType: "ServiceAccount", principalId: "user-1", organizationId: "org-1", authSource: "a2a", tokenScopes: ["run.approveHitl"] },
  }),
}));

import { Button } from "@/components/ui/button";
import { GROUPED_SETUP_FORM_RENDERER_ID, SCHEMA_FIELD_FALLBACK_RENDERER_ID } from "../agent-builder-ids";
import { AgentHitlScreenCard } from "../agent-hitl-screen-card";
import { AgenticRunPanel } from "../agentic-run-panel";
import { makeExtensionFieldRenderer } from "../extension-field-renderer";
import { fieldRendererRegistry } from "../field-renderer-registry";
import { approveReviewTask } from "../hitl-actions";
import { carryGateAnswer, GATE_ANSWER_MISSING_TEXT, splitGateAnswer, withDeclaredRendererValues } from "../hitl-gate-submit";
import { LifecycleCardSurfaceProvider } from "../lifecycle-card-runtime";
import { OrchestratorStepperPanel } from "../orchestrator-stepper-panel";
import { ensureDefaultFieldRenderersRegistered } from "../register-default-renderers";
import { requireAnswerToPausedGate } from "../review-task-actions";
import { POST as resumeRoute } from "../../../../src/app/api/a2a/resume/route";
import { POST as websiteSubmitRoute } from "../../../../src/app/api/lifecycle-views/hitl-screen/submit/route";

const MARKER = "[Approved by operator]";
/** A binding whose component this build does not hold: its form is drawn instead. */
const ABSENT = "@cinatra-test/pack-agent:absent-review";
/** The same, of the kind that is sent by the page's own Continue: its binding
 *  declares an output translator. */
const ABSENT_OUTPUT = "@cinatra-test/pack-agent:output";
const LIST = "@cinatra-test/pack-agent:list-picker";
/** A component that writes a verdict of its own under the name of the approval. */
const VERDICT = "@cinatra-test/pack-agent:verdict";
/** The same, sent by the page's own Continue. */
const VERDICT_HELD = "@cinatra-test/pack-agent:verdict-held";
/** Components that write an answer of their own; each test says which. */
const WRITES = "@cinatra-test/pack-agent:writes";
let written: Record<string, unknown> = {};
/** Components that write no text of the answer: one a note of its own, one only that it approves. */
const NOTED = "@cinatra-test/pack-agent:noted";
const APPROVES = "@cinatra-test/pack-agent:approves";
const WITHOUT_TEXT: Record<string, Record<string, unknown>> = {
  [NOTED]: { decision: "reject", approvalNote: "Wrong list" },
  [APPROVES]: { approved: true },
};
/** A component whose values the surfaces also send as a note. */
const FINAL_LIST = "@cinatra-test/pack-agent:final-list-review";
const TASK = "wayflow-task-1";

const text = { type: "string" };
const ONE_FIELD = { type: "object", properties: { topic: text }, required: ["topic"] };
const DECISION = { type: "object", properties: { decision: text, note: text }, required: ["decision"] };

function ask(xRenderer: string, inputSchema: unknown, values: unknown = {}) {
  gateRow.current = { xRenderer, inputSchema, values, materializedAt: "2026-12-17T00:00:00.000Z" };
}

const SURFACES: Array<[string, () => void]> = [
  [
    "run panel",
    () =>
      void render(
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
      void render(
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
      void render(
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

/** What is recorded as the answer of the step. */
const recorded = () => flow.record.mock.calls[0]?.[0]?.submittedValues;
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
  for (const id of [VERDICT, VERDICT_HELD]) fieldRendererRegistry.register({
    id,
    priority: 100,
    midRunHitl: id === VERDICT_HELD,
    condition: strict(id),
    renderer: (({ onChange }: { onChange: (v: unknown) => unknown }) => (
      <Button type="button" onClick={() => void onChange({ approved: false, userResponse: "Not yet" })}>
        Say no
      </Button>
    )) as never,
    // A card on a website draws only such a component.
    credentialSafe: true,
  });
  for (const [name, answer] of Object.entries(WITHOUT_TEXT)) for (const id of [name, `${name}-held`]) fieldRendererRegistry.register({
    id,
    priority: 100,
    midRunHitl: id !== name,
    condition: strict(id),
    renderer: (({ onChange }: { onChange: (v: unknown) => unknown }) => (
      <Button type="button" onClick={() => void onChange(answer)}>
        Answer
      </Button>
    )) as never,
    credentialSafe: true,
  });
  for (const id of [WRITES, `${WRITES}-held`]) fieldRendererRegistry.register({
    id,
    priority: 100,
    midRunHitl: id !== WRITES,
    condition: strict(id),
    renderer: (({ onChange }: { onChange: (v: unknown) => unknown }) => (
      <Button type="button" onClick={() => void onChange(written)}>
        Answer
      </Button>
    )) as never,
    credentialSafe: true,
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

  it.each([['{"text":""}'], [`{"text":"${MARKER}","attachments":[]}`]])(
    "a form with one field: a typed text that is JSON is that text (cinatra#7570): %s",
    async (typed) => {
      ask(SCHEMA_FIELD_FALLBACK_RENDERER_ID, ONE_FIELD);
      draw();
      await fill({ topic: typed });
      await pressContinue();
      expect(sentText()).toBe(typed);
    },
  );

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

// cinatra#8711: the sender says which fields were answered; the text is never read for it.
const TYPED = ["anna@example.com", "42", '{"a":1}', '{"userResponse":"x"}'];
const oneField = (name: string) => ({ type: "object", properties: { [name]: text }, required: [name] });
const TWO_FIELDS = { type: "object", properties: { userResponse: text, note: text }, required: ["userResponse"] };

/** The card in a chat window on a website: it asks and answers through the app's own routes. */
const onWebsite: [string, () => void] = [
  "card on a website",
  () => {
    vi.stubGlobal("fetch", async (path: string, init: RequestInit) =>
      path.endsWith("/submit") ? websiteSubmitRoute(new Request(`https://app.example${path}`, init)) : Response.json(screenState()));
    render(
      <LifecycleCardSurfaceProvider host="site_widget" auth={{ headers: () => ({}), credentials: "omit" }} frame={{ assistant: "a", instanceId: "i" }}>
        <AgentHitlScreenCard runId={RUN.id} wireRef="wire-1" />
      </LifecycleCardSurfaceProvider>,
    );
  },
];

describe.each([...SURFACES, onWebsite])("%s: the record of a step holds the fields that were answered", (_name, draw) => {
  it.each(["userResponse", "address", "answeredFields"].flatMap((name) => TYPED.map((typed) => [name, typed])))(
    "one field named %s: %s",
    async (name, typed) => {
      ask(SCHEMA_FIELD_FALLBACK_RENDERER_ID, oneField(name!));
      draw();
      await fill({ [name!]: typed! });
      await pressContinue();
      expect(recorded()).toEqual({ [name!]: typed });
      expect(sentText()).toBe(typed);
    },
  );

  it.each(TYPED)("userResponse and a second field: %s", async (typed) => {
    ask(SCHEMA_FIELD_FALLBACK_RENDERER_ID, TWO_FIELDS);
    draw();
    await fill({ userResponse: typed, note: "second" });
    await pressContinue();
    expect(recorded()).toEqual({ userResponse: typed, note: "second" });
    expect(sentText()).toBe(JSON.stringify({ userResponse: typed, note: "second" }));
  });

  it("a field named answeredFields and a second one", async () => {
    const answer = { answeredFields: "mine", note: "second" };
    ask(SCHEMA_FIELD_FALLBACK_RENDERER_ID, { type: "object", properties: { answeredFields: text, note: text }, required: ["note"] });
    draw();
    await fill(answer);
    await pressContinue();
    expect(recorded()).toEqual(answer);
    expect(JSON.parse(sentText()!)).toEqual(answer);
  });

  it.each([["at once", VERDICT], ["by the page's own Continue", VERDICT_HELD]])("a declared approved keeps the person's own value, sent %s", async (_how, id) => {
    ask(id, { type: "object", properties: { approved: { type: "boolean" }, userResponse: text }, "x-renderer": id });
    draw();
    await waitFor(() => expect(document.body.textContent).toContain("Say no"));
    fireEvent.click(Array.from(document.querySelectorAll("button")).find((b) => b.textContent === "Say no")!);
    await pressPageContinue();
    await waitFor(() => expect(flow.sendTask).toHaveBeenCalled(), { timeout: 10_000 });
    expect(recorded()).toEqual({ approved: false, userResponse: "Not yet" });
    expect(sentText()).toBe("Not yet");
  });

  it.each([
    ["a note, sent at once", NOTED, { decision: text }, "Wrong list"],
    ["a note, sent by the page's own Continue", `${NOTED}-held`, { decision: text }, "Wrong list"],
    ["only that it approves, sent at once", APPROVES, { approved: { type: "boolean" } }, MARKER],
    ["only that it approves, sent by the page's own Continue", `${APPROVES}-held`, { approved: { type: "boolean" } }, MARKER],
  ])("the run gets the words of an answer without a text: %s", async (_how, id, properties, words) => {
    ask(id, { type: "object", properties, "x-renderer": id });
    draw();
    await waitFor(() => expect(document.body.textContent).toContain("Answer"));
    fireEvent.click(Array.from(document.querySelectorAll("button")).find((b) => b.textContent === "Answer")!);
    await pressPageContinue();
    await waitFor(() => expect(flow.sendTask).toHaveBeenCalled(), { timeout: 10_000 });
    expect(sentText()).toBe(words);
  });

  // A compiled gate stores its component beside the schema, and the schema does not name it.
  const pressAnswer = async (id: string, schema: unknown, answer: Record<string, unknown>) => {
    written = answer;
    ask(id, schema);
    draw();
    await waitFor(() => expect(document.body.textContent).toContain("Answer"));
    fireEvent.click(Array.from(document.querySelectorAll("button")).find((b) => b.textContent === "Answer")!);
    await pressPageContinue();
    await waitFor(() => expect(flow.sendTask).toHaveBeenCalled(), { timeout: 10_000 });
  };

  it.each([["at once", WRITES], ["by the page's own Continue", `${WRITES}-held`]])("a component that only the gate names keeps its words, sent %s", async (_how, id) => {
    const answer = { decision: "reject", userResponse: "Not yet" };
    await pressAnswer(id, { type: "object", properties: { decision: text, userResponse: text }, required: ["decision"] }, answer);
    expect(sentText()).toBe("Not yet");
    expect(recorded()).toEqual(answer);
  });

  it.each([["number", 42], ["boolean", false], ["array", ["a", "b"]]].flatMap(([type, value]) => [
    [type, "required", WRITES, value], [type, "optional", WRITES, value], [type, "required", `${WRITES}-held`, value],
  ]))("one field named userResponse that is a %s, %s, of %s, reaches the run", async (type, need, id, value) => {
    const schema = { type: "object", properties: { userResponse: { type, ...(id === WRITES ? {} : { "x-required": true }) } }, required: need === "required" ? ["userResponse"] : [] };
    await pressAnswer(id as string, schema, { userResponse: value });
    expect(sentText()).toBe(JSON.stringify({ userResponse: value }));
    expect(recorded()).toEqual({ userResponse: value });
  });

  it.each(["required", "optional"])("a form with one number named userResponse, %s", async (need) => {
    ask(SCHEMA_FIELD_FALLBACK_RENDERER_ID, { type: "object", properties: { userResponse: { type: "number" } }, required: need === "required" ? ["userResponse"] : [] });
    draw();
    await fill({ userResponse: "42" });
    await pressContinue();
    expect(sentText()).toBe('{"userResponse":42}');
    expect(recorded()).toEqual({ userResponse: 42 });
  });
});

// The form stands in for a component, so its answer goes as the answer of that component on every surface.
it.each([
  ...SURFACES.map(([name, draw]) => [name, "a field of the form", {}, draw] as const),
  ...SURFACES.map(([name, draw]) => [name, "a value of the component", { "x-required": true }, draw] as const),
])("%s: a form drawn for a missing component sends its userResponse, %s, as the words, and both fields are recorded", async (_name, what, need, draw) => {
  const answer = { userResponse: "Not yet", note: "second" };
  ask(ABSENT_OUTPUT, { type: "object", properties: { userResponse: { ...text, ...need }, note: text } });
  draw();
  await fill(answer);
  // The page's own Continue waits for a value of the component until the form hands it over.
  if (what === "a value of the component") await pressContinue();
  else await pressPageContinue();
  await waitFor(() => expect(flow.sendTask).toHaveBeenCalled(), { timeout: 10_000 });
  expect(sentText()).toBe("Not yet");
  expect(recorded()).toEqual(answer);
});

describe("an answer sent by asking the assistant: the record of a step holds the fields that were answered", () => {
  const FILE = { artifactId: "a", representationRevisionId: "r", digest: "sha256:x", mime: "text/plain", originKind: "upload" };
  /** The person asks to send what this message placed: the real road, down to what is sent and recorded. */
  async function askToSend(fills: Record<string, unknown>[], attachments: unknown[] = []) {
    const { handleLentAction } = await import("../../../../src/lib/lifecycle/lent-action-mcp");
    const { mintLentActionGrant } = await import("../../../../src/lib/lifecycle/lent-action-grant");
    const { encodeLifecycleGateRef } = await import("../../../../src/lib/lifecycle/lifecycle-card-ref");
    const { mcpRequestContextStorage } = await import("@cinatra-ai/mcp-server");
    const { approveReviewTaskInternal } = await import("../review-task-actions");
    const person = { userId: "user-1", orgId: "org-1" };
    const ref = encodeLifecycleGateRef({ runId: RUN.id, reviewTaskId: TASK })!;
    const { grant } = mintLentActionGrant({ ...person, messageId: "m", cardRef: ref, control: "submit" } as never)!;
    const { inputSchema: schema, values, xRenderer } = gateRow.current!;
    const deps = {
      resolve: async () => ({ kind: "hitl_screen", runId: RUN.id, screenRef: TASK, xRenderer, form: { schema, values } }),
      resolveActor: async () => ({ actor: { userId: person.userId }, orgId: person.orgId, roleHints: {} }),
      consume: async () => ({ outcome: "consumed", messageText: "send it" }),
      readFills: async () => fills.map((placed) => ({ ref, values: placed })),
      readAttachments: async () => attachments,
      approveScreen: approveReviewTaskInternal,
    };
    const frame = { ...person, delegatedActor: { delegation: "chat", ...person, platformRole: "member" }, lentActionGrant: grant };
    const said = await mcpRequestContextStorage.run(frame as never, () => handleLentAction({ ref }, deps as never));
    expect(said.structuredContent).toMatchObject({ ok: true });
  }
  beforeEach(() => vi.stubEnv("BETTER_AUTH_SECRET", "test-secret-for-the-asking-road-8711"));
  afterEach(() => vi.unstubAllEnvs());

  // The gate holds the inputs of the run beside its fields; they are no answer.
  const HELD = { brandId: "b-1", stepNumber: 3 };
  it.each([["nothing else", {}], ["the inputs of the run", HELD]])("one text field, where the gate holds %s", async (_what, held) => {
    ask(SCHEMA_FIELD_FALLBACK_RENDERER_ID, oneField("address"), held);
    await askToSend([{ address: "x" }]);
    expect(recorded()).toEqual({ address: "x" });
    expect(JSON.parse(sentText()!)).toEqual({ ...held, address: "x" });
  });

  it.each([["nothing else", {}], ["the inputs of the run", HELD]])("two fields, where the gate holds %s", async (_what, held) => {
    ask(SCHEMA_FIELD_FALLBACK_RENDERER_ID, DECISION, held);
    await askToSend([{ decision: "reject" }, { note: "Wrong list" }]);
    expect(recorded()).toEqual({ decision: "reject", note: "Wrong list" });
    expect(JSON.parse(sentText()!)).toEqual({ ...held, decision: "reject", note: "Wrong list" });
  });

  it("a field that stays empty is no answer, and neither are a fact and a file", async () => {
    const schema = { type: "object", properties: { ...DECISION.properties, target: { type: "string", readOnly: true } }, required: ["decision"] };
    ask(SCHEMA_FIELD_FALLBACK_RENDERER_ID, schema, { note: "", target: "shown" });
    await askToSend([{ decision: "reject" }], [FILE]);
    expect(recorded()).toEqual({ decision: "reject" });
  });

  it("a field that was emptied: the text as it is, and not as the value of the field", async () => {
    ask(SCHEMA_FIELD_FALLBACK_RENDERER_ID, oneField("address"), { address: "old" });
    await askToSend([{ address: "" }]);
    expect(recorded()).toEqual({ userResponse: '{"address":""}' });
  });
});

it.each([...SURFACES, onWebsite])("%s: a form that sends itself keeps the person's own value of a declared approved", async (_name, draw) => {
  const id = GROUPED_SETUP_FORM_RENDERER_ID;
  fieldRendererRegistry.register({
    id,
    priority: 1000,
    midRunHitl: true,
    condition: (_f: string, _s: unknown, ctx: { xRenderer?: string }) => ctx.xRenderer === id,
    renderer: (({ onChange }: { onChange: (v: unknown) => unknown }) => (
      <Button type="button" onClick={() => void onChange({ approved: false, userResponse: "Not yet" })}>
        Say no
      </Button>
    )) as never,
    credentialSafe: true,
  });
  ask(id, { type: "object", properties: { approved: { type: "boolean" }, userResponse: text }, "x-renderer": id });
  draw();
  await waitFor(() => expect(document.body.textContent).toContain("Say no"));
  fireEvent.click(Array.from(document.querySelectorAll("button")).find((b) => b.textContent === "Say no")!);
  await waitFor(() => expect(flow.sendTask).toHaveBeenCalled());
  expect(sentText()).toBe("Not yet");
  expect(recorded()).toEqual({ approved: false, userResponse: "Not yet" });
});

it("a number that cannot be sent leaves the question open on a website", async () => {
  const schema = { type: "object", properties: { count: { type: "number" } }, required: ["count"] };
  ask(SCHEMA_FIELD_FALLBACK_RENDERER_ID, schema);
  const sent = carryGateAnswer({ reviewTaskId: TASK, schema, xRenderer: SCHEMA_FIELD_FALLBACK_RENDERER_ID, payload: { count: Infinity, approved: true, approvedAt: "2026-12-17" }, own: { count: Infinity } });
  await websiteSubmitRoute(new Request("https://app.example/submit", {
    method: "POST",
    body: JSON.stringify({ runId: RUN.id, reviewTaskId: TASK, ...splitGateAnswer(sent) }),
  }));
  expect(flow.sendTask).not.toHaveBeenCalled();
  expect(flow.record).not.toHaveBeenCalled();
});

describe("the resume route: the record of a step holds the fields that were answered", () => {
  beforeEach(() => vi.stubEnv("CINATRA_AGUI_EXTERNAL_ENABLED", "true"));
  afterEach(() => vi.unstubAllEnvs());
  const post = async (body: Record<string, unknown>) =>
    (await resumeRoute(new Request("https://app.example/api/a2a/resume", {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: "Bearer t" },
      body: JSON.stringify({ reviewTaskId: TASK, ...body }),
    }))).status;

  it.each(["userResponse", "address"].flatMap((name) => TYPED.map((typed) => [name, typed])))(
    "a text alone answers the one text field, named %s: %s",
    async (name, typed) => {
      ask(SCHEMA_FIELD_FALLBACK_RENDERER_ID, oneField(name!));
      expect(await post({ values: { userResponse: typed } })).toBe(200);
      expect(sentText()).toBe(typed);
      expect(recorded()).toEqual({ [name!]: typed });
    },
  );

  it.each(TYPED)("named fields alone are sent as the form sends them: %s", async (typed) => {
    const answeredFields = { userResponse: typed, note: "second" };
    ask(SCHEMA_FIELD_FALLBACK_RENDERER_ID, TWO_FIELDS);
    expect(await post({ answeredFields })).toBe(200);
    expect(sentText()).toBe(JSON.stringify(answeredFields));
    expect(recorded()).toEqual(answeredFields);
  });

  it("named fields beside a text are recorded when the text holds them, in any order", async () => {
    ask(SCHEMA_FIELD_FALLBACK_RENDERER_ID, TWO_FIELDS);
    const userResponse = '{"note":"second","userResponse":"first"}';
    expect(await post({ values: { userResponse }, answeredFields: { userResponse: "first", note: "second" } })).toBe(200);
    expect(sentText()).toBe(userResponse);
    expect(recorded()).toEqual({ userResponse: "first", note: "second" });
  });

  it("an answer that names no fields, or others, is recorded as the text it is", async () => {
    for (const answeredFields of [undefined, { note: "third" }, { other: "second" }]) {
      flow.record.mockClear();
      ask(SCHEMA_FIELD_FALLBACK_RENDERER_ID, TWO_FIELDS);
      const userResponse = '{"note":"second"}';
      expect(await post({ values: { userResponse }, answeredFields })).toBe(200);
      expect(recorded()).toEqual({ userResponse });
    }
  });
});

describe("an answered step on the run page", () => {
  it.each(TYPED)("shows the typed text again: %s", async (typed) => {
    ask(SCHEMA_FIELD_FALLBACK_RENDERER_ID, oneField("userResponse"));
    SURFACES[1]![1]();
    await fill({ userResponse: typed });
    await pressContinue();
    const submittedValues = recorded() as Record<string, unknown>;
    cleanup();
    // The question is answered: the run asks nothing any more.
    gateRow.current = null;
    render(
      <OrchestratorStepperPanel
        runId={RUN.id}
        initialStatus="completed"
        initialError={null}
        agUiEnabled={false}
        agentPackageName="@cinatra-test/pack-agent"
        inputParams={{}}
        stepperSteps={[{ index: 1, stepNumber: 0, label: "Ask", xRenderer: SCHEMA_FIELD_FALLBACK_RENDERER_ID }]}
        submissionMap={[[1, { submittedValues, schemaSnapshot: oneField("userResponse"), stepKey: "step-0" }]]}
        agentId="cinatra-test/pack-agent"
        lgThreadId={null}
        templateId="tpl-1"
        templateName="Pack Agent"
      />,
    );
    const step = () => document.querySelector('[data-rail-replay="open"] button');
    await waitFor(() => expect(step()).not.toBeNull());
    fireEvent.click(step()!);
    await waitFor(() => expect(document.querySelector<HTMLInputElement>("#field-userResponse")?.value).toBe(typed));
  });
});

it("the list of steps holds each field of a form with userResponse and a second one as soon as it is answered", async () => {
  const list = (submissions?: never) => (
    <OrchestratorStepperPanel
      runId={RUN.id}
      initialStatus={gateRow.current ? "pending_approval" : "completed"}
      initialError={null}
      agUiEnabled
      agentPackageName="@cinatra-test/pack-agent"
      inputParams={{}}
      stepperSteps={[{ index: 1, stepNumber: 0, label: "Ask", xRenderer: SCHEMA_FIELD_FALLBACK_RENDERER_ID }]}
      submissionMap={submissions}
      agentId="cinatra-test/pack-agent"
      lgThreadId={null}
      templateId="tpl-1"
      templateName="Pack Agent"
    />
  );
  ask(SCHEMA_FIELD_FALLBACK_RENDERER_ID, TWO_FIELDS);
  const { rerender } = render(list());
  await fill({ userResponse: "first", note: "second" });
  await pressContinue();
  gateRow.current = null;
  rerender(list());
  const step = () => document.querySelector('[data-rail-replay="open"] button');
  await waitFor(() => expect(step()).not.toBeNull());
  fireEvent.click(step()!);
  await waitFor(() => expect(document.querySelector<HTMLInputElement>("#field-userResponse")?.value).toBe("first"));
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
    ["an answer that is not in the words", { ...PRESS, decision: "reject" }],
  ])("refuses a form with a required field: %s", async (_what, values) => {
    ask(SCHEMA_FIELD_FALLBACK_RENDERER_ID, DECISION);
    await refused(values);
  });

  it("refuses an answer that is not in the words on a question with another component", async () => {
    ask(ABSENT, { ...DECISION, "x-renderer": ABSENT });
    await refused({ ...PRESS, decision: "reject" });
  });

  it("refuses a value named userResponse that is not in the words, where the question asks for it and it may stay empty", async () => {
    ask(SCHEMA_FIELD_FALLBACK_RENDERER_ID, { type: "object", properties: { userResponse: { type: "number" } } });
    await refused({ ...PRESS, userResponse: 42 });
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
    // Nothing was filled in, and nothing is recorded as filled in.
    expect(recorded()).toEqual({});
  });

  it("the resume tool's bare resume is refused the same way, and its words are kept", async () => {
    ask(SCHEMA_FIELD_FALLBACK_RENDERER_ID, DECISION);
    await expect(
      requireAnswerToPausedGate(RUN.id, TASK, { userResponse: undefined, approvalNote: undefined }),
    ).rejects.toThrow(/no answer arrived/);
    const note = { userResponse: undefined, approvalNote: "reject" };
    expect((await requireAnswerToPausedGate(RUN.id, TASK, note)).values).toBe(note);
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
      expect((await requireAnswerToPausedGate(RUN.id, TASK, press)).values).toBe(press);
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

  it("files join the answer, and never the approval marker in its place", () => {
    const sent = carryGateAnswer({
      reviewTaskId: TASK,
      schema: ONE_FIELD,
      xRenderer: SCHEMA_FIELD_FALLBACK_RENDERER_ID,
      payload: { topic: "Winter travel" },
      attachments: [FILE as never],
    }) as { userResponse: string };
    expect(JSON.parse(sent.userResponse)).toEqual({ text: "Winter travel", attachments: [FILE] });
  });

  it("files stay with a number named userResponse that its component has to produce", () => {
    const schema = { type: "object", properties: { userResponse: { type: "number", "x-required": true } } };
    const answer = { userResponse: 42 };
    const sent = carryGateAnswer({ reviewTaskId: TASK, schema, xRenderer: WRITES, payload: answer, attachments: [FILE as never] }) as Record<string, unknown>;
    const { userResponse } = withDeclaredRendererValues(schema, answer, sent);
    expect(JSON.parse(userResponse as string)).toEqual({ text: '{"userResponse":42}', attachments: [FILE] });
  });

  it("the refusal is a plain sentence", async () => {
    const gate = await import("../hitl-gate-submit");
    expect(() => gate.readApproveOutcome({ ok: false, answerMissing: true })).toThrow(/no answer arrived.*still open/);
    expect(gate.gateSubmitFailureText(new gate.GateAnswerMissingError())).toBe(gate.GATE_ANSWER_MISSING_TEXT);
  });
});
