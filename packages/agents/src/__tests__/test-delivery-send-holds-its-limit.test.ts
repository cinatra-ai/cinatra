// red-first-expect: to be 'send_limit_reached'
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import { mcpRequestContextStorage } from "@cinatra-ai/mcp-server";

import {
  handleEmailTestDeliveryParseAction,
  handleEmailTestDeliveryRunSend,
} from "../mcp/test-delivery-handlers";
import { setTestDeliverySendPort, type TestDeliverySendPort } from "../test-delivery-send-port";

// ---------------------------------------------------------------------------
// The test send itself holds the limit of test sends per run. The count is the run's
// performed sends in the durable ledger, read for the run id of the verified frame;
// the limit is the one the parse action halts on. A run at its limit is refused in the
// send, before the claim, so a step that calls the send without the form step is held.
// The handler file is imported directly; the ledger answers a count per run id.
// ---------------------------------------------------------------------------

const ledgerMock = vi.hoisted(() => ({
  claimTestSend: vi.fn(),
  settleTestSend: vi.fn(),
  recordPreClaimFailure: vi.fn(),
  readTestSendBySubmission: vi.fn(),
  readSentCountForRun: vi.fn(),
  readUnacknowledgedDeliveredDraftIds: vi.fn(async (): Promise<string[]> => []),
}));
vi.mock("../agent-run-test-sends", () => ledgerMock);

const storeMock = vi.hoisted(() => ({
  readAgentRunById: vi.fn(),
  readAgentTemplateById: vi.fn(),
  readRunCoOwners: vi.fn(async () => []),
}));
vi.mock("../store", () => storeMock);

vi.mock("../auth-policy", () => ({ enforceRunAccess: vi.fn(async () => undefined) }));

vi.mock("../publish-decision-store", () => ({ readDecisionOfRun: vi.fn(async () => null) }));

vi.mock("../field-renderer-bindings.server", () => ({
  getMergedFieldRendererBindings: () => [
    { id: "@example/gate-agent:input", kind: "test-delivery-input", priority: 80, declaredBy: "@example/gate-pack" },
  ],
}));

vi.mock("@/lib/authz", () => ({
  can: vi.fn(async () => true),
  AuthzError: class extends Error {
    statusCode = 403;
    reason = "denied";
  },
}));

// The four helpers the handler file takes from the handlers hub; the run id comes from the frame's verified run scope.
vi.mock("../mcp/handlers", () => ({
  resolveRunScopedRunId: (): { runId: string } | { error: string } => {
    const runId = mcpRequestContextStorage.getStore()?.verifiedRunScopeId;
    return typeof runId === "string" && runId.length > 0 ? { runId } : { error: "no verified run scope on the frame" };
  },
  resolveRoleHintsFromSession: async (): Promise<undefined> => undefined,
  authzErrorToResponse: (err: Error, fallback: string) => ({ error: fallback, reason: err.message }),
  emitReadDenialAudit: (): void => undefined,
}));

afterAll(() => {
  vi.doUnmock("../agent-run-test-sends");
  vi.doUnmock("../store");
  vi.doUnmock("../auth-policy");
  vi.doUnmock("../publish-decision-store");
  vi.doUnmock("../field-renderer-bindings.server");
  vi.doUnmock("@/lib/authz");
  vi.doUnmock("../mcp/handlers");
  vi.resetModules();
});

const RUN_A = "run-limit-a";
const RUN_B = "run-limit-b";
const OWNER = "owner-limit";
const ORG = "org-limit";
const PKG = "@example/gate-agent";
const CAMPAIGN = "campaign-limit";
const ACTOR = { userId: OWNER, actorType: "human", source: "mcp" } as const;
const REVISION = "a".repeat(64);
const PLAN_JSON = JSON.stringify({
  v: 1,
  campaignId: CAMPAIGN,
  sender: { email: "sender@example.com", name: "Sender" },
  recipientEmail: "tester@example.com",
  drafts: [{ id: "d1", revision: REVISION }],
});
const SELECTION_INPUT = { recipientEmail: "tester@example.com", selectionMode: "random_initial" };

function runRecord(id: string) {
  return { id, templateId: "tpl-limit", runBy: OWNER, orgId: ORG, inputParams: { campaignId: CAMPAIGN }, dependentInstallId: null, authPolicy: null };
}

function ledgerRow(over: Record<string, unknown> = {}) {
  return {
    id: "arts_limit",
    runId: RUN_A,
    submissionId: "task-1",
    seq: 1,
    status: "sending",
    recipientEmail: "tester@example.com",
    selectedDraftIds: ["d1"],
    resultJson: null,
    claimedAt: new Date(),
    leaseExpiresAt: new Date(Date.now() + 120_000),
    createdAt: new Date(),
    updatedAt: new Date(),
    ...over,
  };
}

let counts: Record<string, number>;
let template: unknown;
let fakePort: Record<string, ReturnType<typeof vi.fn>>;

async function send(runId: string, input: Record<string, unknown>, submissionId = "task-1"): Promise<Record<string, unknown>> {
  return (await mcpRequestContextStorage.run(
    { verifiedRunScopeId: runId, verifiedSubmissionId: submissionId, userId: OWNER, orgId: ORG },
    () =>
      handleEmailTestDeliveryRunSend({
        primitiveName: "email_test_delivery_run_send",
        input,
        actor: ACTOR,
        mode: "deterministic",
      } as unknown as Parameters<typeof handleEmailTestDeliveryRunSend>[0]),
  )) as Record<string, unknown>;
}

function nothingWasSent(): void {
  expect(fakePort.prepareSend).not.toHaveBeenCalled();
  expect(fakePort.performSend).not.toHaveBeenCalled();
  expect(fakePort.performPinnedSend).not.toHaveBeenCalled();
  expect(ledgerMock.claimTestSend).not.toHaveBeenCalled();
}

beforeEach(() => {
  vi.clearAllMocks();
  counts = {};
  template = { id: "tpl-limit", packageName: PKG, approvalPolicy: { steps: [] } };
  storeMock.readAgentRunById.mockImplementation(async (id: string) => runRecord(id));
  storeMock.readAgentTemplateById.mockImplementation(async () => template);
  ledgerMock.readSentCountForRun.mockImplementation(async (runId: string) => counts[runId] ?? 0);
  ledgerMock.readTestSendBySubmission.mockResolvedValue(null);
  ledgerMock.readUnacknowledgedDeliveredDraftIds.mockResolvedValue([]);
  ledgerMock.claimTestSend.mockImplementation(async (input: { runId: string; submissionId: string }) => ({
    kind: "claimed" as const,
    row: ledgerRow({ runId: input.runId, submissionId: input.submissionId }),
  }));
  ledgerMock.recordPreClaimFailure.mockImplementation(async (input: { submissionId: string; result: Record<string, unknown> }) => ({
    kind: "recorded" as const,
    row: ledgerRow({ status: "failed", seq: 7, submissionId: input.submissionId, resultJson: input.result }),
  }));
  ledgerMock.settleTestSend.mockImplementation(async (input: { id: string; status: string; result: Record<string, unknown> }) =>
    ledgerRow({ id: input.id, status: input.status, resultJson: input.result }),
  );
  fakePort = {
    prepareSend: vi.fn(async () => ({ ok: true, recipientEmail: "tester@example.com", selectedDraftIds: ["d1"] })),
    performSend: vi.fn(async () => ({ ok: true, sentTo: "tester@example.com", sentCount: 1, deliveredDraftIds: ["d1"], message: "Test email sent to tester@example.com." })),
    performPinnedSend: vi.fn(async () => ({ ok: true, sentTo: "tester@example.com", sentCount: 1, deliveredDraftIds: ["d1"], message: "Test email sent to tester@example.com." })),
    reconcile: vi.fn(async () => "unknown"),
  };
  setTestDeliverySendPort(fakePort as unknown as TestDeliverySendPort);
});

describe("the test send holds the limit of test sends per run", () => {
  it("refuses a selection send when the run has made the limit of 25, and sends nothing", async () => {
    counts[RUN_A] = 25;
    const result = await send(RUN_A, SELECTION_INPUT);
    expect(result.reason).toBe("send_limit_reached");
    expect(result).toMatchObject({ ok: false, seq: 7, message: "This run has already made the limit of 25 test sends. Nothing was sent." });
    nothingWasSent();
    expect(ledgerMock.recordPreClaimFailure).toHaveBeenCalledTimes(1);
  });

  it("sends when the run is one below the limit", async () => {
    counts[RUN_A] = 24;
    const result = await send(RUN_A, SELECTION_INPUT);
    expect(result).toMatchObject({ ok: true, sentTo: "tester@example.com" });
    expect(fakePort.performSend).toHaveBeenCalledTimes(1);
  });

  it("refuses a pinned send at the limit before the port is asked, and sends it below the limit", async () => {
    counts[RUN_A] = 25;
    const refused = await send(RUN_A, { pinnedPlanJson: PLAN_JSON });
    expect(refused.reason).toBe("send_limit_reached");
    expect(refused.ok).toBe(false);
    nothingWasSent();

    counts[RUN_A] = 24;
    const sent = await send(RUN_A, { pinnedPlanJson: PLAN_JSON }, "task-2");
    expect(sent).toMatchObject({ ok: true });
    expect(fakePort.performPinnedSend).toHaveBeenCalledTimes(1);
  });

  it("uses the limit the parse action halts on, the template's when it has one", async () => {
    template = { id: "tpl-limit", packageName: PKG, approvalPolicy: { maxGateVisits: 3, steps: [] } };
    counts[RUN_A] = 3;
    const refused = await send(RUN_A, SELECTION_INPUT);
    expect(refused.reason).toBe("send_limit_reached");
    expect(refused.message).toBe("This run has already made the limit of 3 test sends. Nothing was sent.");
    nothingWasSent();
    const parsed = await mcpRequestContextStorage.run(
      { verifiedRunScopeId: RUN_A, userId: OWNER, orgId: ORG },
      () =>
        handleEmailTestDeliveryParseAction({
          primitiveName: "email_test_delivery_parse_action",
          input: { userResponse: JSON.stringify({ action: "send", ...SELECTION_INPUT }) },
          actor: ACTOR,
          mode: "deterministic",
        } as unknown as Parameters<typeof handleEmailTestDeliveryParseAction>[0]),
    );
    expect(parsed).toMatchObject({ action: "halt", maxGateVisits: 3, sentCount: 3 });

    counts[RUN_A] = 2;
    expect(await send(RUN_A, SELECTION_INPUT, "task-2")).toMatchObject({ ok: true });
  });

  it("is not reset by the caller's arguments: the count is the ledger's, for the frame's run", async () => {
    counts[RUN_A] = 25;
    counts[RUN_B] = 0;
    const result = await send(RUN_A, {
      ...SELECTION_INPUT,
      runId: RUN_B,
      sentCount: 0,
      maxGateVisits: 1000,
      limit: 1000,
      reset: true,
    });
    expect(result.reason).toBe("send_limit_reached");
    expect(result.message).toBe("This run has already made the limit of 25 test sends. Nothing was sent.");
    expect(ledgerMock.readSentCountForRun.mock.calls.map((c) => c[0])).toEqual([RUN_A]);
    nothingWasSent();
  });

  it("does not hold another run that is under the limit", async () => {
    counts[RUN_A] = 25;
    counts[RUN_B] = 4;
    expect((await send(RUN_A, SELECTION_INPUT)).reason).toBe("send_limit_reached");
    expect(fakePort.performSend).not.toHaveBeenCalled();
    const other = await send(RUN_B, SELECTION_INPUT, "task-9");
    expect(other).toMatchObject({ ok: true });
    expect(fakePort.performSend).toHaveBeenCalledTimes(1);
    expect(fakePort.performSend).toHaveBeenCalledWith(expect.objectContaining({ run: expect.objectContaining({ id: RUN_B }) }));
  });

  it("still returns the recorded result of a send that was made, for a retry of its submission at the limit", async () => {
    counts[RUN_A] = 25;
    ledgerMock.readTestSendBySubmission.mockResolvedValue(
      ledgerRow({
        status: "sent",
        seq: 25,
        resultJson: { ok: true, sentTo: "tester@example.com", sentCount: 1, deliveredDraftIds: ["d1"], message: "Test email sent to tester@example.com." },
      }),
    );
    const result = await send(RUN_A, SELECTION_INPUT);
    expect(result).toMatchObject({ ok: true, seq: 25, sentTo: "tester@example.com" });
    expect(fakePort.performSend).not.toHaveBeenCalled();
    expect(ledgerMock.recordPreClaimFailure).not.toHaveBeenCalled();
  });
});
