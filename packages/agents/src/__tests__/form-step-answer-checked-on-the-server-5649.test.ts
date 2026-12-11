/**
 * cinatra#5649 — the answer of a plain input step whose schema compiles to a
 * form surface is checked on the server against the step's schema before the
 * run goes on. Read on the Continue road (`approveReviewTaskInternal`, the
 * `wayflow-` branch): a refused answer is refused before the pause is claimed,
 * so nothing is fenced, recorded or sent; a well-formed answer is sent once,
 * its resume text unchanged; a step drawn by its own renderer is not checked.
 * Made-up flows and steps only.
 *
 * red-first-expect: promise resolved "undefined" instead of rejecting
 */
import { describe, it, expect, vi, beforeAll, beforeEach } from "vitest";

import { RunTransitionError } from "../run-status";
import { SCHEMA_FIELD_FALLBACK_RENDERER_ID } from "../agent-builder-ids";
import { buildSchemaFieldGatePayload } from "../hitl-gate-submit";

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
      : { runId, reviewTaskId, values: {}, materializedAt: "2026-12-11T00:00:00.000Z", ...gate.current },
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
  id: "run-form-5649",
  templateId: "tpl-form-5649",
  orgId: "org-1",
  runBy: "reader-form",
  authPolicy: null,
  a2aContextId: "ctx-form-5649",
  a2aTaskId: "task-form-5649",
  pauseGeneration: 1,
};
const TASK = "wayflow-gate-form-5649";
const SCHEMA = {
  type: "object",
  properties: {
    zorbel: { type: "string", title: "Zorbel name", maxLength: 12 },
    count: { type: "integer", title: "Quill count", minimum: 1, maximum: 9 },
  },
  required: ["zorbel"],
};
const liveRun = () => ({ ...RUN, status: row.status });
const fenceCalls = () => storeMock.transitionRunStatus.mock.calls.filter((c) => c[1] === "pending_approval" && c[2] === "running");
const sentText = () => (sendTask.mock.calls[0]?.[0] as { message?: { parts?: Array<{ text?: string }> } } | undefined)?.message?.parts?.[0]?.text;

function arrange() {
  row.status = "pending_approval";
  gate.current = { xRenderer: SCHEMA_FIELD_FALLBACK_RENDERER_ID, inputSchema: SCHEMA };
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
  await approveReviewTaskInternal(TASK, RUN.runBy, buildSchemaFieldGatePayload({ schema: SCHEMA, next: { zorbel: "plinth" } })).catch(() => undefined);
}, 60_000);

beforeEach(() => {
  vi.clearAllMocks();
  arrange();
});

describe("cinatra#5649 — a form step's answer is checked on the server", () => {
  it("an out-of-bounds answer is refused before the claim: nothing is fenced, recorded or sent", async () => {
    const values = buildSchemaFieldGatePayload({ schema: SCHEMA, next: { zorbel: "plinth", count: 12 } });
    await expect(approveReviewTaskInternal(TASK, RUN.runBy, values)).rejects.toThrow("is out of its range");
    expect(fenceCalls()).toEqual([]);
    expect(storeMock.writeHitlPrompt).not.toHaveBeenCalled();
    expect(sendTask).not.toHaveBeenCalled();
    expect(row.status).toBe("pending_approval");
  });

  it("a malformed answer (a resume text that is not the answer, or a required value missing) is refused", async () => {
    await expect(approveReviewTaskInternal(TASK, RUN.runBy, { userResponse: "free text", zorbel: "plinth" })).rejects.toThrow("not of the shape");
    await expect(approveReviewTaskInternal(TASK, RUN.runBy, { approved: true })).rejects.toThrow("is missing");
    await expect(approveReviewTaskInternal(TASK, RUN.runBy)).rejects.toThrow("is missing");
    expect(sendTask).not.toHaveBeenCalled();
  });

  it("a well-formed answer is sent once, its resume text unchanged", async () => {
    const values = buildSchemaFieldGatePayload({ schema: SCHEMA, next: { zorbel: "plinth", count: 4 } });
    await approveReviewTaskInternal(TASK, RUN.runBy, values);
    expect(sendTask).toHaveBeenCalledTimes(1);
    expect(fenceCalls()).toHaveLength(1);
    expect(sentText()).toBe(values.userResponse);
  });

  it("a step drawn by its own renderer, or with no stored gate, is not checked here", async () => {
    gate.current = { xRenderer: "@example/zorbel-agent:plinth", inputSchema: SCHEMA };
    await approveReviewTaskInternal(TASK, RUN.runBy, { userResponse: "free text" });
    expect(sendTask).toHaveBeenCalledTimes(1);
    vi.clearAllMocks();
    arrange();
    gate.current = null;
    await approveReviewTaskInternal(TASK, RUN.runBy, { userResponse: "free text" });
    expect(sendTask).toHaveBeenCalledTimes(1);
  });
});
