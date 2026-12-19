// cinatra#5290: THE ANSWER OF A DECLARED CHOICE IS CHECKED ON THE APPROVAL ROAD.
//
// A paused step that declares a choice holds its Continue on the screen until
// the declared minimum is picked, but the screen is only one door into the
// approval. The generic `wayflow-` approve reads the paused step's declaration
// again and refuses an answer with fewer picks than the minimum, more than one
// pick for a single choice, or (when the step's rows are known) a pick that is
// not one of them: nothing is sent and the pause claim is given back. An answer
// that carries no picks is left as it was. The harness is the one of
// publish-gate-approve-road.test.ts; the flow, its step and its rows are made up.
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { pauseClaimFake } from "./pause-claim-test-fake";

import { RunTransitionError } from "../run-status";

const row = vi.hoisted(() => ({ status: "pending_approval" as string }));
const gate = vi.hoisted(() => ({ values: {} as Record<string, unknown>, node: null as string | null }));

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
  readDurableHitlGateForContinue: async (runId: string, reviewTaskId: string) => ({
    runId,
    reviewTaskId,
    xRenderer: "@example/quill-flow:list",
    inputSchema: { type: "object" },
    values: gate.values,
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

import { approveReviewTaskInternal } from "../review-task-actions";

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
  row.status = "pending_approval";
  gate.values = { stepNumber: 2 };
  gate.node = null;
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

  it("leaves an answer that carries no picks as it was", async () => {
    useStep({ selection: "one", minSelected: 1 });
    await approveReviewTaskInternal("wayflow-task-5290", "reader-a", { approved: true });
    expect(sendTask).toHaveBeenCalledTimes(1);
    expect(storeMock.readRunPauseSteps).not.toHaveBeenCalled();
  });
});
