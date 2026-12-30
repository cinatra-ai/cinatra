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
const gate = vi.hoisted(() => ({ values: {} as Record<string, unknown>, node: null as string | null, absent: false }));

const recordAnswer = vi.hoisted(() => vi.fn<(answer: { submittedValues: unknown }) => Promise<string>>(async () => "captured-prompt"));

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
    inputSchema: { type: "object" },
    values: gate.values,
    materializedAt: new Date(0).toISOString(),
  }),
  captureHitlPromptForContinue: recordAnswer,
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
vi.mock("@cinatra-ai/a2a", async (orig) => ({
  ...(await orig<Record<string, unknown>>()),
  createExternalA2AClient: vi.fn(async () => ({ sendTask })),
  resolveRunIdByWayflowTaskId: vi.fn(async () => null),
  resolveLatestWayflowGateTaskId: vi.fn(async () => null),
  resolveWayflowGateNodeClaim: vi.fn(async () => null),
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

type Choice = { selection: "one" | "several"; minSelected: number; retryValue?: string };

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
            ...(choice.retryValue === undefined ? {} : { retryValue: choice.retryValue }),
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
  row.status = "pending_approval";
  gate.values = { stepNumber: 2 };
  gate.node = null;
  gate.absent = false;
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
    gate.values = { stepNumber: 2, quills: [{ id: "q1", title: "Quill one" }] };
    await expectRefused(answer([{ id: "q9", title: "Quill nine" }]), /not one of the step's rows/);
  });

  it("sends an answer that fits: the minimum met, and a known row", async () => {
    useStep({ selection: "several", minSelected: 2 });
    gate.node = "pick-quills";
    gate.values = {
      stepNumber: 2,
      quills: [
        { id: "q1", title: "Quill one" },
        { id: "q2", title: "Quill two" },
      ],
    };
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

  it("with rows not known here, checks the count only", async () => {
    useStep({ selection: "one", minSelected: 1 });
    await approveReviewTaskInternal("wayflow-task-5290", "reader-a", answer([{ id: "q9", title: "Quill nine" }]));
    expect(sendTask).toHaveBeenCalledTimes(1);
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

  it("sends the surface's own answer inside the attachment envelope", async () => {
    useStep({ selection: "one", minSelected: 1 });
    const picks = [{ id: "q1", title: "Quill one" }];
    const text = JSON.stringify({ text: JSON.stringify({ selected: picks }), attachments: [] });
    await approveReviewTaskInternal("wayflow-task-5290", "reader-a", { approved: true, selected: picks, userResponse: text });
    expect(sendTask).toHaveBeenCalledTimes(1);
  });
});

describe("a pick with its files beside it (cinatra#7570)", () => {
  const FILE = { artifactId: "a", representationRevisionId: "r", digest: "sha256:x", mime: "text/plain", originKind: "upload" } as const;
  const picks = [{ id: "q1", title: "Quill one" }];
  const pick = JSON.stringify({ selected: picks });
  const send = (userResponse: string, files: ReadonlyArray<typeof FILE>) =>
    approveReviewTaskInternal("wayflow-task-5290", "reader-a", { approved: true, selected: picks, userResponse }, undefined, undefined, undefined, undefined, files);

  it.each([["one file", [FILE]], ["no file", []]] as const)("%s: a pick inside another object is no pick, the pick itself is sent", async (_name, files) => {
    useStep({ selection: "one", minSelected: 1 });
    const outcome = await send(JSON.stringify({ text: pick, attachments: files }), files).then(() => "sent", (error: Error) => error.message);
    expect(outcome).toMatch(/inside another object/);
    expect(sendTask).not.toHaveBeenCalled();
    await send(pick, files);
    expect(sendTask.mock.calls[0]![0].message.parts[0].text).toBe(files.length === 0 ? pick : JSON.stringify({ text: pick, attachments: files }));
  });
});

// Text, files and picks come as three fields, and a caller can combine them in ways
// no screen does. Each combination goes down both roads: the three fields as they
// are now, and the one text a screen used to make of them. The new road refuses,
// or it sends and records exactly what the old one did.
describe("every combination of text, files and picks (cinatra#7570)", () => {
  const FILE = { artifactId: "a", representationRevisionId: "r", digest: "sha256:x", mime: "text/plain", originKind: "upload" } as const;
  const one = [{ id: "q1", title: "Quill one" }];
  const two = [...one, { id: "q2", title: "Quill two" }];
  const pick = (picks: unknown) => JSON.stringify({ selected: picks });
  const TEXTS: Record<string, string | undefined> = {
    "no text": undefined,
    "a note": "go on",
    "an object with a note": JSON.stringify({ text: "go on" }),
    "an empty envelope": JSON.stringify({ text: "", attachments: [] }),
    "no pick": pick([]),
    "one pick": pick(one),
    "two picks": pick(two),
    "one pick in an envelope": JSON.stringify({ text: pick(one), attachments: [] }),
    "two picks in an envelope": JSON.stringify({ text: pick(two), attachments: [] }),
    "two picks in an envelope with a file": JSON.stringify({ text: pick(two), attachments: [FILE] }),
    "picks beside another key in an envelope": JSON.stringify({ text: JSON.stringify({ selected: one, skip: true }) }),
    retry: "read again",
    "retry in an envelope": JSON.stringify({ text: "read again" }),
    "retry in an envelope with a file": JSON.stringify({ text: "read again", attachments: [FILE] }),
  };
  /** The keys that mark an answer as a Try again, set by the caller or left out. */
  const MARKS = {
    marked: (text = "read again") => ({ choiceRetry: text, choiceRetryRecord: text, userResponseFieldName: "choiceRetryRecord" }),
    unmarked: () => ({}),
  };
  const PICKS = { "no picks": {}, "the one pick": { selected: one }, "the two picks": { selected: two } };
  const FILES = { "no file": [], "a file": [FILE] };

  async function outcome(values: Record<string, unknown>, files?: ReadonlyArray<typeof FILE>) {
    row.status = "pending_approval";
    sendTask.mockClear();
    recordAnswer.mockClear();
    const refused = await approveReviewTaskInternal("wayflow-task-5290", "reader-a", values, undefined, undefined, undefined, undefined, files)
      .then(() => null, (error: Error) => error.message);
    if (refused !== null) {
      expect(sendTask).not.toHaveBeenCalled();
      return { refused };
    }
    const recorded = recordAnswer.mock.calls[0]![0].submittedValues;
    return { sent: sendTask.mock.calls[0]![0].message.parts[0].text as string, recorded };
  }

  /** The one text the screens made of an answer and its files; without files the text as it is. */
  const oldText = (text: string | undefined, files: ReadonlyArray<typeof FILE>) =>
    files.length === 0 ? text : JSON.stringify({ text: text ?? "[Approved by operator]", attachments: files });

  it.each([0, 1])("a single choice with a minimum of %i refuses, or sends and records what the old road did", async (minSelected) => {
    useStep({ selection: "one", minSelected, retryValue: TEXTS.retry });
    const differs: string[] = [];
    const taken: string[] = [];
    for (const [textName, text] of Object.entries(TEXTS)) {
      for (const [picksName, picks] of Object.entries(PICKS)) {
        for (const [filesName, files] of Object.entries(FILES)) {
          for (const [markName, mark] of Object.entries(MARKS)) {
            const name = `${textName}, ${picksName}, ${filesName}, ${markName}`;
            const values = (words: string | undefined) => ({
              approved: true,
              ...picks,
              ...(words === undefined ? {} : { userResponse: words }),
              ...mark(text),
            });
            const now = await outcome(values(text), files);
            const before = await outcome(values(oldText(text, files)));
            if ("sent" in now) {
              taken.push(name);
              if (JSON.stringify(now) !== JSON.stringify(before)) differs.push(name);
            }
          }
        }
      }
    }
    expect(differs).toEqual([]);
    const eachMark = (names: string[]) => names.flatMap((name) => [`${name}, marked`, `${name}, unmarked`]);
    const always = ["one pick, no picks, no file", "one pick, no picks, a file", "one pick, the one pick, no file", "one pick, the one pick, a file"];
    const withoutPick = ["no text", "a note", "an object with a note", "an empty envelope", "no pick"].flatMap((text) => [`${text}, no picks, no file`, `${text}, no picks, a file`]);
    const expected =
      minSelected === 0
        ? eachMark([...always, ...withoutPick, "retry, no picks, no file"])
        : [...eachMark(always), "retry, no picks, no file, marked"];
    expect([...taken].sort()).toEqual(expected.sort());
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
    gate.values = {};
    await expectRefused({ approved: true }, /cannot be identified/);
  });

  it("admits an answer at a context ask, which never shows a choice", async () => {
    useStep({ selection: "one", minSelected: 1 });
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
});
