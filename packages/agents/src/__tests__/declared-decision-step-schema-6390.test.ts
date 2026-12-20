/**
 * A decision declared under either schema name of a flow step is checked, and
 * its refusal is the caller's to correct (cinatra#6390). The pause reads a
 * step's schema as `schema`, else `inputMessageSchema` (execution.ts); the
 * continue road's check reads the step the same way, so a required decision
 * declared under `schema` refuses a missing or undeclared answer before the
 * pause is claimed, and sends a declared one. The refusal names no run and
 * reads as a decision refusal, which the A2A resume route answers as a client
 * error. Made-up run and gate.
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
vi.mock("@cinatra-ai/a2a", () => ({
  createExternalA2AClient: vi.fn(async () => ({ sendTask: sendTaskMock })),
  rememberLatestWayflowGateTask: vi.fn(async () => {}),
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

const TASK = "wayflow-task-6390-schema";

/** A review step's form: a fact, a required decision and a note. */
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
      ],
      "x-required": true,
    },
    note: { type: "string", title: "Note", "x-multiline": true },
  },
  required: ["decision"],
});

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

function stepsDeclaringUnder(name: "schema" | "inputMessageSchema") {
  storeMock.readAgentTemplateById.mockResolvedValue({
    id: "tpl-6390",
    packageName: "@cinatra-ai/made-up-agent",
    sourceType: "internal",
    approvalPolicy: { steps: [{ nodeType: "input_message", stepNumber: 1, [name]: declaration() }] },
  });
}

describe.each(["schema", "inputMessageSchema"] as const)("a decision declared under the step's %s (cinatra#6390)", (name) => {
  beforeEach(() => {
    vi.clearAllMocks();
    storeMock.readAgentRunByTaskId.mockResolvedValue({ id: "run-6390", templateId: "tpl-6390", status: "pending_approval", a2aContextId: "ctx-6390" });
    stepsDeclaringUnder(name);
    gateMock.readDurableHitlGateForContinue.mockResolvedValue({
      runId: "run-6390",
      reviewTaskId: TASK,
      xRenderer: SCHEMA_FIELD_FALLBACK_RENDERER_ID,
      inputSchema: declaration(),
      values: { summary: "Three made-up rows" },
      materializedAt: "2026-12-19T00:00:00.000Z",
    });
  });

  it("refuses an answer with no decision: nothing is claimed and nothing reaches the flow", async () => {
    expect(await outcome({ userResponse: JSON.stringify({ note: "looks fine" }) })).toMatch(/"decision" has no answer/);
    expect(claimPause).not.toHaveBeenCalled();
    expect(sendTaskMock).not.toHaveBeenCalled();
  });

  it("refuses an answer that is not declared: nothing reaches the flow", async () => {
    expect(await outcome({ userResponse: JSON.stringify({ decision: "maybe" }) })).toMatch(/"decision" is not one of its declared answers/);
    expect(sendTaskMock).not.toHaveBeenCalled();
  });

  it("sends a declared answer to the run", async () => {
    const answer = { decision: "approve", note: "Good rows" };
    expect(await outcome({ ...answer, approved: true, userResponse: JSON.stringify(answer) })).toBe("sent");
    expect(sendTaskMock).toHaveBeenCalledTimes(1);
    expect(JSON.parse(sentText()!)).toEqual(answer);
  });

  it("refuses as a decision refusal that names no run", async () => {
    const message = await outcome({ approved: true });
    expect(message.startsWith("Decision answer rejected:")).toBe(true);
    expect(message).not.toContain("run-6390");
    expect(message).not.toContain(TASK);
  });
});
