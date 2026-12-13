/**
 * cinatra#5649 — the answer of a step that names a custom component is checked
 * on the server by the form step's check, whichever screen sent it. The run
 * card sends the component's value as the schema form sends it
 * (`buildComponentSurfaceGatePayload`); on the Continue road
 * (`approveReviewTaskInternal`, the `wayflow-` branch) a well-formed answer is
 * sent once, and a malformed one is refused before the pause is claimed.
 * Made-up flows and steps only.
 */
import { describe, it, expect, vi, beforeAll, beforeEach } from "vitest";

import { RunTransitionError } from "../run-status";
import { SCHEMA_FIELD_FALLBACK_RENDERER_ID } from "../agent-builder-ids";
import { buildComponentSurfaceGatePayload, buildSchemaFieldGatePayload } from "../hitl-gate-submit";

const row = vi.hoisted(() => ({ status: "pending_approval" as string }));
const gate = vi.hoisted(() => ({ current: null as null | { xRenderer: string; inputSchema: Record<string, unknown> } }));
const storeMock = vi.hoisted(() => ({
  readAgentRunById: vi.fn(),
  readAgentRunByTaskId: vi.fn(),
  readAgentTemplateById: vi.fn(),
  readRunCoOwners: vi.fn(async () => []),
  writeHitlPrompt: vi.fn(async () => undefined),
  transitionRunStatus: vi.fn(),
}));
vi.mock("../run-pause-claim", async (orig) => ({
  ...(await orig<typeof import("../run-pause-claim")>()),
  ...(await import("./pause-claim-test-fake")).pauseClaimFake,
}));
vi.mock("../store", () => storeMock);
vi.mock("../publish-decision-store", async (orig) => ({
  ...(await orig<Record<string, unknown>>()),
  readLatestDecisionForRun: async () => null,
}));
vi.mock("../agent-run-hitl-prompts", () => ({
  captureHitlPromptForContinue: async (input: never) => {
    await (storeMock.writeHitlPrompt as unknown as (value: unknown) => Promise<void>)(input);
    return "captured-prompt";
  },
  readDurableHitlGateForContinue: async (runId: string, reviewTaskId: string) =>
    gate.current === null
      ? null
      : { runId, reviewTaskId, values: {}, materializedAt: "2026-12-13T00:00:00.000Z", ...gate.current },
  recordSuccessfulContinue: async () => {},
  continueBindingDigest: () => "",
  continueGateDigest: () => "",
}));
vi.mock("../db", () => {
  const query: Record<string, unknown> = {};
  query.from = () => query;
  query.where = () => query;
  query.limit = async () => [];
  return {
    db: { select: () => query },
    agentBuilderPool: { on: () => {}, listenerCount: () => 1 },
  };
});
vi.mock("../resume-run-from-setup-approval", () => ({
  resumeRunFromSetupApproval: vi.fn(async () => undefined),
}));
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
vi.mock("../wayflow-run-token-carrier", () => ({
  mintResumeRunTokenMetadata: vi.fn(async () => ({ token: "t" })),
}));
const sendTask = vi.hoisted(() => vi.fn());
vi.mock("@cinatra-ai/a2a", async (orig) => ({
  ...(await orig<Record<string, unknown>>()),
  createExternalA2AClient: vi.fn(async () => ({ sendTask })),
  resolveRunIdByWayflowTaskId: vi.fn(async () => null),
  resolveLatestWayflowGateTaskId: vi.fn(async () => null),
  rememberLatestWayflowGateTask: vi.fn(async () => undefined),
  rememberAnsweredGateSubmission: vi.fn(async () => undefined),
}));
const handleWayflowTaskState = vi.hoisted(() => vi.fn(async () => undefined));
vi.mock("../execution", () => ({ handleWayflowTaskState }));

import { approveReviewTaskInternal } from "../review-task-actions";

const RUN = {
  id: "run-component-5649",
  templateId: "tpl-component-5649",
  orgId: "org-1",
  runBy: "reader-component",
  authPolicy: null,
  a2aContextId: "ctx-component-5649",
  a2aTaskId: "task-component-5649",
  pauseGeneration: 1,
};
const TASK = "wayflow-gate-component-5649";
const ONE_TEXT = { type: "object", properties: { plinth: { type: "string", title: "Plinth", maxLength: 40 } }, required: ["plinth"] };
const liveRun = () => ({ ...RUN, status: row.status });
const sentText = () => (sendTask.mock.calls[0]?.[0] as { message?: { parts?: Array<{ text?: string }> } } | undefined)?.message?.parts?.[0]?.text;

function arrange() {
  row.status = "pending_approval";
  gate.current = { xRenderer: SCHEMA_FIELD_FALLBACK_RENDERER_ID, inputSchema: ONE_TEXT };
  storeMock.readAgentRunByTaskId.mockImplementation(async () => liveRun());
  storeMock.readAgentRunById.mockImplementation(async () => liveRun());
  storeMock.readAgentTemplateById.mockResolvedValue({
    id: RUN.templateId,
    packageName: "@example/zorbel-agent",
    sourceType: "internal",
    agentAuthPolicy: null,
  });
  storeMock.transitionRunStatus.mockImplementation(async (runId: string, from: string, to: string) => {
    if (row.status !== from) {
      throw new RunTransitionError({ code: "stale_from_status", runId, from: from as never, to: to as never });
    }
    row.status = to;
  });
  sendTask.mockImplementation(async () => ({ id: "task-next", contextId: RUN.a2aContextId, status: { state: "input-required" } }));
}

beforeAll(async () => {
  arrange();
  await approveReviewTaskInternal(TASK, RUN.runBy, buildSchemaFieldGatePayload({ schema: ONE_TEXT, next: { plinth: "p-1" } })).catch(() => undefined);
}, 60_000);

beforeEach(() => {
  vi.clearAllMocks();
  arrange();
});

/** The action the renderer reports for a submit of the component's surface. */
const submitWith = (value: unknown) => ({ fields: { "/value": value } });

describe("cinatra#5649 — a custom component step's answer is checked on the server", () => {
  it("the run card's payload for a picked value is sent once, its resume text the value", async () => {
    // red-first-expect: buildComponentSurfaceGatePayload is not a function
    const values = buildComponentSurfaceGatePayload({ schema: ONE_TEXT, action: submitWith("p-2") });
    expect(values).not.toBeNull();
    await approveReviewTaskInternal(TASK, RUN.runBy, values!);
    expect(sendTask).toHaveBeenCalledTimes(1);
    expect(sentText()).toBe("p-2");
  });

  it("the run card sends nothing for a value of another kind, and the server refuses a malformed answer from any screen", async () => {
    // red-first-expect: buildComponentSurfaceGatePayload is not a function
    expect(buildComponentSurfaceGatePayload({ schema: ONE_TEXT, action: submitWith(7) })).toBeNull();
    expect(buildComponentSurfaceGatePayload({ schema: ONE_TEXT, action: {} })).toBeNull();
    await expect(approveReviewTaskInternal(TASK, RUN.runBy, { plinth: "z".repeat(41), userResponse: "z".repeat(41) })).rejects.toThrow("length out of its range");
    await expect(approveReviewTaskInternal(TASK, RUN.runBy, { plinth: "p-2", userResponse: "another text" })).rejects.toThrow("not of the shape");
    await expect(approveReviewTaskInternal(TASK, RUN.runBy, { approved: true })).rejects.toThrow("is missing");
    expect(sendTask).not.toHaveBeenCalled();
    expect(row.status).toBe("pending_approval");
  });
});
