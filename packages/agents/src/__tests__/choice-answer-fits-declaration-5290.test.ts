// cinatra#5290: THE ANSWER OF A DECLARED CHOICE IS CHECKED ON THE APPROVAL ROAD.
//
// A paused step that declares a choice holds its Continue on the screen until
// the declared minimum is picked, but the screen is only one door into the
// approval. The roads that answer a paused flow step (Continue, the generic
// `wayflow-` approve that the approval action, the widget's submit and the A2A
// resume route share, and the resume tool, which answers with its text alone)
// read the paused step's declaration again and check the very text the flow
// will receive: an answer with fewer picks than the minimum in that text (no
// picks at all included), more than one pick for a single choice, picks on the
// values that the text does not carry or carries otherwise, or (when the
// step's rows are known) a pick that is not one of them is refused, and
// nothing is sent. The one answer without picks a step with a minimum admits
// is its own declared retry, carried under its retry key. The harness is the
// one of publish-gate-approve-road.test.ts; the flow, its step and its rows are
// made up.
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { pauseClaimFake } from "./pause-claim-test-fake";

import { RunTransitionError } from "../run-status";

const row = vi.hoisted(() => ({ status: "pending_approval" as string }));
// The record of the pause as the host writes it: the list step's signed message
// (its rows) and the mark with the step's node. `marked: false` is a record without one.
const gate = vi.hoisted(() => ({
  values: {} as Record<string, unknown>,
  node: null as string | null,
  absent: false,
  marked: true,
  signedNode: "pick-quills",
  rows: [] as Array<{ id: string; title: string }>,
}));

const storeMock = vi.hoisted(() => ({
  readAgentRunById: vi.fn(),
  readAgentRunByTaskId: vi.fn(),
  readAgentTemplateById: vi.fn(),
  readRunCoOwners: vi.fn(async () => []),
  readRunPauseSteps: vi.fn(async (): Promise<unknown> => null),
  writeHitlPrompt: vi.fn(async () => undefined),
  transitionRunStatus: vi.fn(),
}));
vi.mock("../store", () => storeMock);
vi.mock("../run-pause-claim", async () => ({
  ...(await import("./pause-claim-test-fake")).pauseClaimFake,
  PauseClaimReleaseError: class extends Error {},
}));
vi.mock("../agent-run-hitl-prompts", () => ({
  readDurableHitlGateForContinue: async (runId: string, reviewTaskId: string) => gate.absent ? null : ({
    runId,
    reviewTaskId,
    xRenderer: "@example/quill-flow:list",
    inputSchema: { type: "object", ...(gate.marked ? { "x-gate-signed-choice-node": gate.signedNode } : {}) },
    values: gate.marked ? { ...gate.values, output: JSON.stringify({ quills: gate.rows }) } : gate.values,
    materializedAt: new Date(0).toISOString(),
  }),
  captureHitlPromptForContinue: async () => "captured-prompt",
  recordSuccessfulContinue: async () => {},
  continueBindingDigest: () => "",
  continueGateDigest: () => "",
}));
vi.mock("@/lib/agent-run-token", async (orig) => ({
  ...(await orig<Record<string, unknown>>()),
  verifyGateNodeClaim: () => gate.node,
}));
vi.mock("../db", () => {
  const query: Record<string, unknown> = {};
  query.from = () => query;
  query.where = () => query;
  query.limit = async () => [];
  return { db: { select: () => query }, agentBuilderPool: { on: () => {}, listenerCount: () => 1 } };
});
vi.mock("../publish-decision-store", async (orig) => ({
  ...(await orig<Record<string, unknown>>()),
  readLatestDecisionForRun: vi.fn(async () => null),
}));
vi.mock("../resume-run-from-setup-approval", () => ({ resumeRunFromSetupApproval: vi.fn(async () => undefined) }));
vi.mock("@/lib/background-jobs", () => ({
  enqueueBackgroundJob: vi.fn(async () => undefined),
  BACKGROUND_JOB_NAMES: { AGENT_BUILDER_EXECUTION: "agent-builder-execution" },
}));
vi.mock("../wayflow-url", async (orig) => ({
  ...(await orig<typeof import("../wayflow-url")>()),
  resolveWayflowUrl: vi.fn(() => "http://wayflow.test"),
  createWayflowFetch: vi.fn(() => globalThis.fetch),
}));
vi.mock("@/lib/auth-session", async (orig) => ({
  ...(await orig<typeof import("@/lib/auth-session")>()),
  resolveOrgRoleForUser: vi.fn(async () => "member"),
}));
vi.mock("../wayflow-run-token-carrier", () => ({ mintResumeRunTokenMetadata: vi.fn(async () => ({ token: "t" })) }));

const sendTask = vi.hoisted(() => vi.fn());
/** The run log as the pause's published choice surface leaves it. */
const runLog = vi.hoisted(() => ({ events: [] as Array<Record<string, unknown>>, fails: false, asked: [] as unknown[][] }));
vi.mock("@cinatra-ai/a2a", async (orig) => ({
  ...(await orig<Record<string, unknown>>()),
  createExternalA2AClient: vi.fn(async () => ({ sendTask })),
  resolveRunIdByWayflowTaskId: vi.fn(async () => null),
  resolveLatestWayflowGateTaskId: vi.fn(async () => null),
  resolveWayflowGateNodeClaim: vi.fn(async () => null),
  readRecentRunEventsReverse: async (...asked: unknown[]) => {
    runLog.asked.push(asked);
    if (runLog.fails) throw new Error("the run log cannot be read");
    return runLog.events.map((event, i) => ({ id: `${i}-0`, event })).reverse();
  },
  rememberLatestWayflowGateTask: vi.fn(async () => undefined),
  rememberAnsweredGateSubmission: vi.fn(async () => undefined),
}));
const handleWayflowTaskState = vi.hoisted(() => vi.fn(async () => undefined));
vi.mock("../execution", () => ({ handleWayflowTaskState, handleResumedLegTaskState: handleWayflowTaskState }));
// The widget's submit derives the gate the run asks: this run asks its paused step.
vi.mock("../agent-hitl-screen-core", async (orig) => ({
  ...(await orig<Record<string, unknown>>()),
  agentHitlScreenStateForRun: async () => ({ state: "asking", gate: { reviewTaskId: "wayflow-task-5290", fieldName: null } }),
}));

import { approveReviewTaskInternal } from "../review-task-actions";
import { resumeWayflowUnderPauseClaim } from "../run-resume-under-claim";
import { submitAgentHitlScreenForActor } from "../agent-hitl-screen-submit";
import * as predicate from "../orchestrator-gate-predicate";

type Choice = { selection: "one" | "several"; minSelected: number };

function useStep(choice: Choice) {
  storeMock.readAgentTemplateById.mockResolvedValue({
    id: "tpl-5290",
    packageName: "@example/quill-flow",
    sourceType: "internal",
    agentAuthPolicy: null,
    approvalPolicy: {
      steps: [
        {
          stepNumber: 2,
          choiceGateNode: "pick-quills",
          choice: {
            rowsFrom: "quills",
            selection: choice.selection,
            minSelected: choice.minSelected,
            question: "Which quills?",
            submitLabel: "Continue",
            emptyText: "Nothing to pick yet.",
            errorText: "The list could not be read.",
          },
        },
      ],
    },
  });
}

/** An answer as the screens send it: the picks on the values and in the resume text. */
function answer(picks: Array<{ id: string; title: string }>) {
  return { approved: true, selected: picks, userResponse: JSON.stringify({ selected: picks }) };
}

// The road imports the run-stream package on its first answer. Its mocked module
// is loaded once here, before the cases: a cold load of its whole graph inside
// the first case can outlast that case's time limit.
beforeAll(async () => {
  await import("@cinatra-ai/a2a");
}, 180_000);

beforeEach(() => {
  vi.clearAllMocks();
  runLog.events = [];
  runLog.fails = false;
  runLog.asked = [];
  row.status = "pending_approval";
  gate.values = { stepNumber: 2 };
  gate.node = null;
  gate.absent = false;
  gate.marked = true;
  gate.rows = [
    { id: "q1", title: "Quill one" },
    { id: "q2", title: "Quill two" },
  ];
  const run = {
    id: "run-5290",
    templateId: "tpl-5290",
    orgId: "org-1",
    runBy: "reader-a",
    authPolicy: null,
    a2aContextId: "ctx-5290",
    a2aTaskId: "task-5290",
  };
  storeMock.readAgentRunByTaskId.mockImplementation(async () => ({ ...run, status: row.status }));
  storeMock.readAgentRunById.mockImplementation(async () => ({ ...run, status: row.status }));
  storeMock.readRunPauseSteps.mockResolvedValue(null);
  storeMock.transitionRunStatus.mockImplementation(async (runId: string, from: string, to: string) => {
    if (row.status !== from) {
      throw new RunTransitionError({ code: "stale_from_status", runId, from: from as never, to: to as never });
    }
    row.status = to;
  });
  sendTask.mockResolvedValue({ id: "task-next", contextId: "ctx-5290", status: { state: "input-required" } });
  pauseClaimFake.claimPause.mockImplementation(async () => ({ kind: "claimed", token: "tok-fake", generation: 1, expiresAt: new Date(0) }));
  pauseClaimFake.releasePauseClaim.mockImplementation(async () => "released");
});

async function expectRefused(values: unknown, reason: RegExp) {
  const outcome = await approveReviewTaskInternal("wayflow-task-5290", "reader-a", values).then(
    () => "sent",
    (err: unknown) => (err instanceof Error ? err.message : String(err)),
  );
  expect(outcome).toMatch(reason);
  expect(sendTask).not.toHaveBeenCalled();
  expect(row.status).toBe("pending_approval");
  expect(pauseClaimFake.releasePauseClaim).toHaveBeenCalledTimes(1);
}

describe("the approval road checks an answer against the paused step's declared choice", () => {
  it("refuses fewer picks than the declared minimum", async () => {
    useStep({ selection: "several", minSelected: 2 });
    await expectRefused(answer([{ id: "q1", title: "Quill one" }]), /at least 2/);
  });

  it("refuses an empty pick for a single choice that asks for one", async () => {
    useStep({ selection: "one", minSelected: 1 });
    await expectRefused(answer([]), /at least 1/);
  });

  it("refuses more than one pick for a single choice", async () => {
    useStep({ selection: "one", minSelected: 1 });
    await expectRefused(
      answer([
        { id: "q1", title: "Quill one" },
        { id: "q2", title: "Quill two" },
      ]),
      /more than one/,
    );
  });

  it("refuses picks that are carried only in the resume text", async () => {
    useStep({ selection: "several", minSelected: 2 });
    await expectRefused({ approved: true, userResponse: JSON.stringify({ selected: [{ id: "q1", title: "Quill one" }] }) }, /at least 2/);
  });

  it("refuses a pick that is not one of the step's rows when the rows are known", async () => {
    useStep({ selection: "one", minSelected: 1 });
    gate.node = "pick-quills";
    gate.rows = [{ id: "q1", title: "Quill one" }];
    await expectRefused(answer([{ id: "q9", title: "Quill nine" }]), /not one of the step's rows/);
  });

  it("sends an answer that fits: the minimum met, and a known row", async () => {
    useStep({ selection: "several", minSelected: 2 });
    gate.node = "pick-quills";
    await approveReviewTaskInternal(
      "wayflow-task-5290",
      "reader-a",
      answer([
        { id: "q2", title: "Quill two" },
        { id: "q1", title: "Quill one" },
      ]),
    );
    expect(sendTask).toHaveBeenCalledTimes(1);
  });

  it("with no signed message of the step, no pick fits", async () => {
    useStep({ selection: "one", minSelected: 1 });
    gate.marked = false;
    gate.values = { stepNumber: 2, quills: [{ id: "q1", title: "Quill one" }] };
    await expectRefused(answer([{ id: "q1", title: "Quill one" }]), /not one of the step's rows/);
  });

  it("refuses a plain approval with no picks when the step asks for at least one", async () => {
    useStep({ selection: "one", minSelected: 1 });
    await expectRefused({ approved: true, approvedAt: new Date(0).toISOString() }, /0 picked, the step asks for at least 1/);
  });

  it("sends a plain approval with no picks when the step's minimum is zero", async () => {
    useStep({ selection: "several", minSelected: 0 });
    await approveReviewTaskInternal("wayflow-task-5290", "reader-a", { approved: true });
    expect(sendTask).toHaveBeenCalledTimes(1);
  });
});

describe("the resume tool answers a paused choice step with its text, and the same check holds", () => {
  async function resumeWith(text: string) {
    const run = {
      id: "run-5290",
      templateId: "tpl-5290",
      orgId: "org-1",
      runBy: "reader-a",
      authPolicy: null,
      a2aContextId: "ctx-5290",
      a2aTaskId: "task-5290",
      pauseGeneration: 1,
      status: "pending_approval",
    };
    return resumeWayflowUnderPauseClaim({
      run: run as never,
      client: { sendTask } as never,
      resumeText: text,
      prompt: { agentId: "@example/quill-flow", message: text, submittedValues: null },
      authority: { orgId: "org-1" } as never,
      readRun: async () => ({ status: row.status }),
    });
  }

  it("refuses a text with no picks when the step asks for at least one, before any claim", async () => {
    useStep({ selection: "one", minSelected: 1 });
    const answer = await resumeWith("go on");
    expect(String(answer.error)).toMatch(/0 picked, the step asks for at least 1/);
    expect(sendTask).not.toHaveBeenCalled();
    expect(pauseClaimFake.claimPause).not.toHaveBeenCalled();
  });

  it("refuses a text whose picks are fewer than the minimum", async () => {
    useStep({ selection: "several", minSelected: 2 });
    const answer = await resumeWith(JSON.stringify({ selected: [{ id: "q1", title: "Quill one" }] }));
    expect(String(answer.error)).toMatch(/at least 2/);
    expect(sendTask).not.toHaveBeenCalled();
  });

  it("sends a text whose picks fit", async () => {
    useStep({ selection: "one", minSelected: 1 });
    const answer = await resumeWith(JSON.stringify({ selected: [{ id: "q1", title: "Quill one" }] }));
    expect(answer.error).toBeUndefined();
    expect(sendTask).toHaveBeenCalledTimes(1);
  });
});

describe("what the flow receives is what is checked: the picks must be in the text sent", () => {
  const two = () => [
    { id: "q1", title: "Quill one" },
    { id: "q2", title: "Quill two" },
  ];

  it("refuses picks on the values when the text sent is plain text", async () => {
    useStep({ selection: "several", minSelected: 2 });
    await expectRefused({ approved: true, selected: two(), userResponse: "go on" }, /not in the text the step receives/);
  });

  it("refuses picks on the values when no text is given and the approval marker would be sent", async () => {
    useStep({ selection: "several", minSelected: 2 });
    await expectRefused({ approved: true, selected: two() }, /not in the text the step receives/);
  });

  it("refuses picks on the values that differ from the picks in the text sent", async () => {
    useStep({ selection: "several", minSelected: 1 });
    const text = JSON.stringify({ selected: [{ id: "q1", title: "Quill one" }] });
    await expectRefused({ approved: true, selected: two(), userResponse: text }, /differ/);
  });

  it("refuses a text that holds its picks beside other keys", async () => {
    useStep({ selection: "one", minSelected: 1 });
    const text = JSON.stringify({ selected: [{ id: "q1", title: "Quill one" }], skip: true });
    await expectRefused({ approved: true, userResponse: text }, /beside other keys/);
  });

  const nested = (beside: object) => JSON.stringify({ text: JSON.stringify({ selected: two() }), ...beside });

  it.each([[{}], [{ attachments: [] }]])("reads picks inside another text as no picks (cinatra#7570): beside %j", async (beside) => {
    useStep({ selection: "several", minSelected: 1 });
    await expectRefused({ approved: true, userResponse: nested(beside) }, /0 picked, the step asks for at least 1/);
  });

  it("refuses picks on the values when the text sent holds them inside another text (cinatra#7570)", async () => {
    useStep({ selection: "several", minSelected: 1 });
    await expectRefused({ approved: true, selected: two(), userResponse: nested({ attachments: [] }) }, /not in the text the step receives/);
  });
});

describe("the widget's submit reaches the same check", () => {
  const submit = (values: unknown) =>
    submitAgentHitlScreenForActor({
      runId: "run-5290",
      reviewTaskId: "wayflow-task-5290",
      values,
      actorId: "reader-a",
      who: { actor: undefined as never, roleHints: undefined as never },
    });

  it("refuses picks on the values that the text sent does not carry, and sends nothing", async () => {
    useStep({ selection: "several", minSelected: 2 });
    const outcome = await submit({ approved: true, selected: [{ id: "q1", title: "Quill one" }, { id: "q2", title: "Quill two" }], userResponse: "go on" });
    expect(outcome.ok).toBe(false);
    expect(sendTask).not.toHaveBeenCalled();
  });

  it("sends the surface's own answer", async () => {
    useStep({ selection: "one", minSelected: 1 });
    const outcome = await submit(answer([{ id: "q1", title: "Quill one" }]));
    expect(outcome.ok).toBe(true);
    expect(sendTask).toHaveBeenCalledTimes(1);
  });
});

describe("a step's declared retry is the one answer without picks a minimum admits", () => {
  const retryKey = "choiceRetry";
  const refusal = (declaration: Record<string, unknown>, resumeText: string, values?: unknown): unknown =>
    (predicate as { choiceAnswerRefusal?: (d: unknown, a: unknown) => unknown }).choiceAnswerRefusal?.(declaration, { resumeText, values });

  it("admits the retry answer the step declares, carried under its key and as the text sent", () => {
    const declaration = { selection: "one", minSelected: 1, retryValue: "read the list again" };
    const values = { approved: true, userResponse: "read the list again", [retryKey]: "read the list again" };
    expect(refusal(declaration, "read the list again", values)).toBeNull();
  });

  it("refuses an answer whose retry key or text is not the declared value, and any retry on a step that declares none", () => {
    const declaration = { selection: "one", minSelected: 1, retryValue: "read the list again" };
    expect(String(refusal(declaration, "read the list again", { approved: true }))).toMatch(/at least 1/);
    expect(String(refusal(declaration, "go on", { [retryKey]: "read the list again" }))).toMatch(/at least 1/);
    expect(String(refusal(declaration, "other", { [retryKey]: "other" }))).toMatch(/at least 1/);
    expect(String(refusal({ selection: "one", minSelected: 1 }, "read the list again", { [retryKey]: "read the list again" }))).toMatch(/at least 1/);
  });
});

describe("a paused step that cannot be identified in a flow that declares a choice", () => {
  const resume = (text: string) =>
    resumeWayflowUnderPauseClaim({
      run: { id: "run-5290", templateId: "tpl-5290", orgId: "org-1", runBy: "reader-a", authPolicy: null, a2aContextId: "ctx-5290", a2aTaskId: "task-5290", pauseGeneration: 1, status: "pending_approval" } as never,
      client: { sendTask } as never,
      resumeText: text,
      prompt: { agentId: "@example/quill-flow", message: text, submittedValues: null },
      authority: { orgId: "org-1" } as never,
      readRun: async () => ({ status: row.status }),
    });

  it("refuses on Continue when the gate's record is missing and its node cannot be verified", async () => {
    useStep({ selection: "one", minSelected: 1 });
    gate.absent = true;
    await expectRefused({ approved: true }, /cannot be identified.*Start the run again/);
  });

  it("refuses on the resume tool when the gate's record is missing and its node cannot be verified", async () => {
    useStep({ selection: "one", minSelected: 1 });
    gate.absent = true;
    const answer = await resume("go on");
    expect(String(answer.error)).toMatch(/cannot be identified.*Start the run again/);
    expect(sendTask).not.toHaveBeenCalled();
  });

  it("refuses when the node cannot be verified and the gate recorded no step number", async () => {
    useStep({ selection: "one", minSelected: 1 });
    gate.marked = false;
    gate.values = {};
    await expectRefused({ approved: true }, /cannot be identified/);
  });

  it("admits an answer at a context ask, which never shows a choice", async () => {
    useStep({ selection: "one", minSelected: 1 });
    gate.marked = false;
    gate.values = { slotMeta: { slotId: "slot-a", resolutionMode: "accumulate" }, candidates: [], selectedRefs: [] };
    await approveReviewTaskInternal("wayflow-task-5290", "reader-a", { approved: true });
    expect(sendTask).toHaveBeenCalledTimes(1);
  });

  it("with a missing record, a verified node still names the step and its choice is checked", async () => {
    useStep({ selection: "one", minSelected: 1 });
    gate.absent = true;
    gate.node = "pick-quills";
    await expectRefused({ approved: true }, /0 picked, the step asks for at least 1/);
  });

  /** The record is missing, the node is verified, and the run log holds the surface the pause published. */
  async function publishedWithoutRecord(rows: Array<{ id: string; title: string }> | null, taskId = "task-5290") {
    useStep({ selection: "one", minSelected: 1 });
    gate.absent = true;
    gate.node = "pick-quills";
    const { buildA2UiChoiceSurface } = await import("@cinatra-ai/agent-ui-protocol/server");
    const { a2uiGateSurfaceId } = await import("@cinatra-ai/agent-ui-protocol");
    const { surface } = buildA2UiChoiceSurface(a2uiGateSurfaceId("run-5290", `wayflow-${taskId}`), {
      declaration: { selection: "one", minSelected: 1, question: "Which quill?", rowsFrom: "quills", emptyText: "None.", submitLabel: "Pick" },
      rows,
    } as never);
    runLog.events = surface.map((message) => ({ ...message, channel: "a2ui" }));
  }

  it("with a missing record, a pick of a row the published surface offers goes on", async () => {
    await publishedWithoutRecord([{ id: "q1", title: "Quill one" }]);
    await approveReviewTaskInternal("wayflow-task-5290", "reader-a", answer([{ id: "q1", title: "Quill one" }]));
    expect(sendTask).toHaveBeenCalledTimes(1);
    const { A2UI_FRAME_MAX_BYTES } = await import("@cinatra-ai/agent-ui-protocol");
    expect(runLog.asked[0]).toEqual(["run-5290", 300, { maxA2uiEntryBytes: A2UI_FRAME_MAX_BYTES }]);
  });

  it("with a missing record, the surface of another pause of the run offers no row", async () => {
    await publishedWithoutRecord([{ id: "q1", title: "Quill one" }], "task-earlier");
    await expectRefused(answer([{ id: "q1", title: "Quill one" }]), /cannot be identified, so the answer cannot be checked/);
  });

  it("with a missing record, a later surface of another pause does not hide the rows of this one", async () => {
    await publishedWithoutRecord([{ id: "q9", title: "Quill nine" }], "task-later");
    const later = runLog.events;
    await publishedWithoutRecord([{ id: "q1", title: "Quill one" }]);
    runLog.events = [...runLog.events, ...later];
    await approveReviewTaskInternal("wayflow-task-5290", "reader-a", answer([{ id: "q1", title: "Quill one" }]));
    expect(sendTask).toHaveBeenCalledTimes(1);
  });

  it.each([
    { what: "a row of the newest list", id: "q2", title: "Quill two", sends: 1 },
    { what: "a row only the older list had", id: "q1", title: "Quill one", sends: 0 },
  ])("with a missing record and a surface updated with another list, $what is sent $sends times", async ({ id, title, sends }) => {
    await publishedWithoutRecord([{ id: "q2", title: "Quill two" }]);
    const newer = runLog.events.slice(1);
    await publishedWithoutRecord([{ id: "q1", title: "Quill one" }]);
    runLog.events = [...runLog.events, ...newer];
    if (sends === 0) await expectRefused(answer([{ id, title }]), /not one of the step's rows/);
    else await approveReviewTaskInternal("wayflow-task-5290", "reader-a", answer([{ id, title }]));
    expect(sendTask).toHaveBeenCalledTimes(sends);
  });

  it("a marked record without a step number finds its step by the signed node when the claim is gone", async () => {
    useStep({ selection: "one", minSelected: 1 });
    gate.values = {};
    await approveReviewTaskInternal("wayflow-task-5290", "reader-a", answer([{ id: "q1", title: "Quill one" }]));
    expect(sendTask).toHaveBeenCalledTimes(1);
  });

  it("with a missing record, a pick of a row the published surface does not offer is refused", async () => {
    await publishedWithoutRecord([{ id: "q1", title: "Quill one" }]);
    await expectRefused(answer([{ id: "q9", title: "Quill nine" }]), /not one of the step's rows/);
  });

  type Logged = Record<string, unknown>;
  const deleted: Logged = { channel: "a2ui", version: "v0.9", deleteSurface: { surfaceId: "run-5290:hitl:wayflow-task-5290" } };
  it.each<{ what: string; log: (published: Logged[]) => Logged[] }>([
    { what: "was deleted", log: (published) => [...published, deleted] },
    { what: "has a newer creation and nothing else", log: (published) => [...published, published[0]!] },
    { what: "has newer components without their data model", log: (published) => [...published, published[1]!] },
    { what: "was deleted and written again without its creation", log: (published) => [...published, deleted, ...published.slice(1)] },
    { what: "has no components", log: (published) => [published[0]!, published[2]!] },
  ])("with a missing record, no pick goes on when the published surface $what", async ({ log }) => {
    await publishedWithoutRecord([{ id: "q1", title: "Quill one" }]);
    runLog.events = log(runLog.events);
    await expectRefused(answer([{ id: "q1", title: "Quill one" }]), /cannot be identified, so the answer cannot be checked/);
  });

  it("with a missing record, a pick of a surface that was updated once more goes on", async () => {
    await publishedWithoutRecord([{ id: "q1", title: "Quill one" }]);
    runLog.events = [...runLog.events, ...runLog.events.slice(1)];
    await approveReviewTaskInternal("wayflow-task-5290", "reader-a", answer([{ id: "q1", title: "Quill one" }]));
    expect(sendTask).toHaveBeenCalledTimes(1);
  });

  it.each([
    { field: "question", length: 2000, sends: 1 },
    { field: "question", length: 2001, sends: 0 },
    { field: "submitLabel", length: 2001, sends: 0 },
  ])("a pick under a $field of $length characters is sent $sends times, as the screen shows the step", async ({ field, length, sends }) => {
    useStep({ selection: "one", minSelected: 1 });
    const template = await storeMock.readAgentTemplateById();
    template.approvalPolicy.steps[0].choice[field] = "Q".repeat(length);
    const picked = answer([{ id: "q1", title: "Quill one" }]);
    if (sends === 0) await expectRefused(picked, /not one of the step's rows/);
    else await approveReviewTaskInternal("wayflow-task-5290", "reader-a", picked);
    expect(sendTask).toHaveBeenCalledTimes(sends);
  });

  it("with a missing record and a published failed read, no pick fits", async () => {
    await publishedWithoutRecord(null);
    await expectRefused(answer([{ id: "q1", title: "Quill one" }]), /not one of the step's rows/);
  });

  it.each(["holds no surface", "cannot be read"])("with a missing record and a run log that %s, a pick is refused", async (how) => {
    useStep({ selection: "one", minSelected: 1 });
    gate.absent = true;
    gate.node = "pick-quills";
    runLog.fails = how === "cannot be read";
    await expectRefused(answer([{ id: "q1", title: "Quill one" }]), /cannot be identified, so the answer cannot be checked/);
  });

  it.each([
    { what: "a row id of 128 characters", id: "q".repeat(128), title: "Quill", sends: 1 },
    { what: "a row id of 129 characters", id: "q".repeat(129), title: "Quill", sends: 0 },
    { what: "a title of 2000 characters", id: "q1", title: "Q".repeat(2000), sends: 1 },
    { what: "a title of 2001 characters", id: "q1", title: "Q".repeat(2001), sends: 0 },
  ])("a pick from a list with $what is sent $sends times, as the screen shows its rows", async ({ id, title, sends }) => {
    useStep({ selection: "one", minSelected: 1 });
    gate.rows = [{ id, title }];
    const picked = answer([{ id, title }]);
    if (sends === 0) await expectRefused(picked, /not one of the step's rows/);
    else await approveReviewTaskInternal("wayflow-task-5290", "reader-a", picked);
    expect(sendTask).toHaveBeenCalledTimes(sends);
  });

  it.each([
    { length: 2000, sends: 1 },
    { length: 2001, sends: 0 },
  ])("a pick of a row with a detail of $length characters is sent $sends times, as the screen shows its rows", async ({ length, sends }) => {
    useStep({ selection: "one", minSelected: 1 });
    gate.rows = [{ id: "q1", title: "Quill one", detail: "d".repeat(length) } as { id: string; title: string }];
    const picked = answer([{ id: "q1", title: "Quill one" }]);
    if (sends === 0) await expectRefused(picked, /not one of the step's rows/);
    else await approveReviewTaskInternal("wayflow-task-5290", "reader-a", picked);
    expect(sendTask).toHaveBeenCalledTimes(sends);
  });

  it.each([
    { length: 200, sends: 1 },
    { length: 201, sends: 0 },
  ])("a pick from a list of $length rows is sent $sends times, as the screen shows its rows", async ({ length, sends }) => {
    useStep({ selection: "one", minSelected: 1 });
    gate.rows = Array.from({ length }, (_, i) => ({ id: `q${i}`, title: `Quill ${i}` }));
    const picked = answer([{ id: "q0", title: "Quill 0" }]);
    if (sends === 0) await expectRefused(picked, /not one of the step's rows/);
    else await approveReviewTaskInternal("wayflow-task-5290", "reader-a", picked);
    expect(sendTask).toHaveBeenCalledTimes(sends);
  });
});
