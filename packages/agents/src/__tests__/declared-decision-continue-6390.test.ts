/**
 * A declared decision is checked where the answer is accepted (cinatra#6390).
 * For a flow whose steps declare a decision, the WayFlow continue road reads
 * the gate's own stored schema before it claims the pause: an answer whose
 * decision is blank once trimmed, or is not one of the declared answers, or is
 * missing, is refused, the pause is not claimed and nothing reaches the flow.
 * A stored record that cannot be read, or that is missing, refuses too; a flow
 * that declares no decision has nothing to check. Exactly one declared answer
 * reaches the run as the resume text. Made-up run and gate; the declaration's
 * shape is that of a flow agent's review step.
 */
import { describe, it, expect, vi, beforeEach } from "vitest";

vi.mock("../publish-decision-store", async (orig) => ({
  ...(await orig<Record<string, unknown>>()),
  readLatestDecisionForRun: async () => null,
}));

const sendTaskMock = vi.fn(async (_input: unknown) => ({ id: "task-6390", status: { state: "completed" }, contextId: "ctx-6390" }));

vi.mock("../run-pause-claim", async (orig) => ({
  ...(await orig<typeof import("../run-pause-claim")>()),
  ...(await import("./pause-claim-test-fake")).pauseClaimFake,
}));
vi.mock("../agent-run-serde", async (orig) => ({
  ...(await orig<typeof import("../agent-run-serde")>()),
  assertAgentRunScopeAuthorized: vi.fn(async () => undefined),
  assertAgentRunDispatchAuthorized: vi.fn(async () => undefined),
}));
vi.mock("server-only", () => ({}));
vi.mock("../db", () => ({
  db: { update: vi.fn(() => ({ set: vi.fn(() => ({ where: vi.fn(async () => undefined) })) })) },
  agentBuilderPool: { on: () => {}, listenerCount: () => 1 },
}));
vi.mock("@/lib/background-jobs", () => ({
  enqueueBackgroundJob: vi.fn(),
  BACKGROUND_JOB_NAMES: { AGENT_BUILDER_EXECUTION: "agent-builder-execution" },
}));
const storeMock = vi.hoisted(() => ({
  readAgentRunById: vi.fn(),
  readAgentRunByTaskId: vi.fn(),
  setAgentRunTokenHash: vi.fn(async () => {}),
  readAgentTemplateById: vi.fn(),
  writeHitlPrompt: vi.fn(async (_input: unknown) => undefined),
  transitionRunStatus: vi.fn(async () => undefined),
  readRunPauseSteps: vi.fn(async () => null),
}));
vi.mock("../store", () => storeMock);
const gateMock = vi.hoisted(() => ({ readDurableHitlGateForContinue: vi.fn() }));
vi.mock("../agent-run-hitl-prompts", () => ({
  readDurableHitlGateForContinue: gateMock.readDurableHitlGateForContinue,
  captureHitlPromptForContinue: async (input: never) => {
    await storeMock.writeHitlPrompt(input);
    return "captured-prompt";
  },
  recordSuccessfulContinue: async () => {},
  continueBindingDigest: () => "",
  continueGateDigest: () => "",
}));
vi.mock("../wayflow-url", () => ({
  resolveWayflowUrl: vi.fn(() => "http://wayflow.test"),
  WAYFLOW_UNDICI_TIMEOUT_MS: 60_000,
  WAYFLOW_A2A_TIMEOUT_MS: 60_000,
  createWayflowFetch: () => globalThis.fetch,
}));
const refreshGate = vi.hoisted(() => vi.fn(async () => {}));
vi.mock("@cinatra-ai/a2a", () => ({
  resolveLatestWayflowGateTaskId: async () => null,
  createExternalA2AClient: vi.fn(async () => ({ sendTask: sendTaskMock })),
  rememberLatestWayflowGateTask: refreshGate,
  rememberAnsweredGateSubmission: vi.fn(async () => {}),
}));
vi.mock("../execution", () => ({
  handleWayflowTaskState: vi.fn(async () => undefined),
  handleResumedLegTaskState: vi.fn(async () => undefined),
}));
vi.mock("@/lib/auth-session", async (orig) => ({
  ...(await orig<typeof import("@/lib/auth-session")>()),
  resolveOrgRoleForUser: vi.fn(async () => "member"),
}));

import { approveReviewTaskInternal } from "../review-task-actions";
import { claimPause } from "../run-pause-claim";
import { SCHEMA_FIELD_FALLBACK_RENDERER_ID } from "../agent-builder-ids";

const TASK = "wayflow-task-6390";

/** The decision step's schema, as the flow declares it and the gate stores it. */
const declaration = () => ({
  type: "object",
  properties: {
    summary: { type: "string", title: "Summary", readOnly: true },
    decision: {
      type: "string",
      title: "Decision",
      oneOf: [
        { const: "approve", title: "Approve" },
        { const: "reject", title: "Reject" },
        { const: " ", title: "Abstain" },
      ],
      "x-required": true,
    },
    note: { type: "string", title: "Note", "x-multiline": true },
  },
  required: ["decision"],
});

/** The answer's outcome: "sent", or the refusal's message. */
async function outcome(values: unknown): Promise<string> {
  return approveReviewTaskInternal(TASK, "actor-1", values).then(
    () => "sent",
    (error: unknown) => (error instanceof Error ? error.message : String(error)),
  );
}

function sentText(): string | undefined {
  const call = sendTaskMock.mock.calls[0]?.[0] as { message?: { parts?: Array<{ text?: string }> } } | undefined;
  return call?.message?.parts?.[0]?.text;
}

describe("a declared decision at the continue road (cinatra#6390)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    refreshGate.mockReset();
    storeMock.readAgentRunByTaskId.mockResolvedValue({ id: "run-6390", templateId: "tpl-6390", status: "pending_approval", a2aContextId: "ctx-6390" });
    storeMock.readAgentTemplateById.mockResolvedValue({
      id: "tpl-6390",
      packageName: "@cinatra-ai/made-up-agent",
      sourceType: "internal",
      approvalPolicy: { steps: [{ nodeType: "input_message", stepNumber: 1, inputMessageSchema: declaration() }] },
    });
    gateMock.readDurableHitlGateForContinue.mockResolvedValue({
      runId: "run-6390",
      reviewTaskId: TASK,
      xRenderer: SCHEMA_FIELD_FALLBACK_RENDERER_ID,
      inputSchema: declaration(),
      values: { summary: "Three made-up rows" },
      materializedAt: "2026-12-19T00:00:00.000Z",
    });
  });

  const FILE = { artifactId: "a", representationRevisionId: "r", digest: "sha256:x", mime: "text/plain", originKind: "upload" } as const;
  /** The answer as a road sends it that hands its files over beside the text; `undefined`: one that hands none over. */
  const answer = (userResponse: string | undefined, files: ReadonlyArray<typeof FILE> | undefined) =>
    approveReviewTaskInternal(TASK, "actor-1", { approved: true, ...(userResponse === undefined ? {} : { userResponse }) }, undefined, undefined, undefined, undefined, files).then(
      () => "sent",
      (error: unknown) => (error instanceof Error ? error.message : String(error)),
    );
  const DECISION = JSON.stringify({ decision: "approve" });

  describe.each([["one file", [FILE]], ["no file", []]] as const)("the files beside the answer, %s (cinatra#7570)", (_name, files) => {
    it("a decision inside another object is no decision: nothing is claimed and nothing is sent", async () => {
      expect(await answer(JSON.stringify({ text: DECISION }), files)).toMatch(/"text" is not a declared property of this step/);
      expect(await answer(JSON.stringify({ text: DECISION, attachments: files }), files)).toMatch(/is not a declared property of this step/);
      expect(claimPause).not.toHaveBeenCalled();
      expect(sendTaskMock).not.toHaveBeenCalled();
    });

    it("the decision itself is sent word for word, and recorded as it was sent", async () => {
      expect(await answer(DECISION, files)).toBe("sent");
      const message = files.length === 0 ? DECISION : JSON.stringify({ text: DECISION, attachments: files });
      expect(sentText()).toBe(message);
      expect(storeMock.writeHitlPrompt).toHaveBeenCalledWith(expect.objectContaining({ submittedValues: JSON.parse(message) }));
    });

    it("a decision that is not declared is refused", async () => {
      expect(await answer(JSON.stringify({ decision: "maybe" }), files)).toMatch(/not one of its declared answers/);
      expect(sendTaskMock).not.toHaveBeenCalled();
    });
  });

  it("a road that hands over no files field is read as before: the envelope it made itself is unwrapped", async () => {
    const envelope = JSON.stringify({ text: DECISION, attachments: [FILE] });
    expect(await answer(envelope, undefined)).toBe("sent");
    expect(sentText()).toBe(envelope);
  });

  it("an answer with files refreshes its gate before it is sent, and an approval without words or files does not", async () => {
    gateMock.readDurableHitlGateForContinue.mockResolvedValue({ reviewTaskId: TASK, inputSchema: {}, values: {} });
    expect(await answer(undefined, [])).toBe("sent");
    expect(refreshGate).not.toHaveBeenCalled();
    sendTaskMock.mockClear();
    expect(await answer(undefined, [FILE])).toBe("sent");
    expect(refreshGate).toHaveBeenCalledWith("run-6390", "task-6390");
    expect(refreshGate).toHaveBeenCalledBefore(sendTaskMock);
  });

  it("refuses a decision of spaces only, even a declared one: nothing is claimed and nothing reaches the flow", async () => {
    const values = { decision: " ", approved: true, userResponse: JSON.stringify({ decision: " " }) };
    expect(await outcome(values)).toMatch(/"decision" is not one of its declared answers/);
    expect(claimPause).not.toHaveBeenCalled();
    expect(sendTaskMock).not.toHaveBeenCalled();
  });

  it("refuses an answer that is not declared, and an answer without a decision", async () => {
    expect(await outcome({ userResponse: JSON.stringify({ decision: "maybe" }) })).toMatch(/"decision" is not one of its declared answers/);
    expect(await outcome({ approved: true })).toMatch(/"decision" has no answer/);
    expect(sendTaskMock).not.toHaveBeenCalled();
  });

  it("sends exactly one declared answer to the run", async () => {
    const answer = { decision: "reject", note: "Wrong rows" };
    await approveReviewTaskInternal(TASK, "actor-1", { ...answer, approved: true, userResponse: JSON.stringify(answer) });
    expect(sendTaskMock).toHaveBeenCalledTimes(1);
    expect(JSON.parse(sentText()!)).toEqual(answer);
  });

  it("refuses when the stored record of the paused step cannot be read: nothing is claimed and nothing is sent", async () => {
    gateMock.readDurableHitlGateForContinue.mockRejectedValue(new Error("db down"));
    expect(await outcome({ userResponse: JSON.stringify({ decision: "approve" }) })).toMatch(/record cannot be read/);
    expect(claimPause).not.toHaveBeenCalled();
    expect(sendTaskMock).not.toHaveBeenCalled();
  });

  it("refuses when the paused step of a flow that declares a decision has no record", async () => {
    gateMock.readDurableHitlGateForContinue.mockResolvedValue(null);
    expect(await outcome({ userResponse: JSON.stringify({ decision: "approve" }) })).toMatch(/has no record/);
    expect(sendTaskMock).not.toHaveBeenCalled();
  });

  it("has nothing to check for a flow that declares no decision, record or none", async () => {
    storeMock.readAgentTemplateById.mockResolvedValue({ id: "tpl-6390", packageName: "@cinatra-ai/made-up-agent", sourceType: "internal" });
    gateMock.readDurableHitlGateForContinue.mockResolvedValue(null);
    expect(await outcome({ userResponse: "go on" })).toBe("sent");
    expect(sendTaskMock).toHaveBeenCalledTimes(1);
  });
});
