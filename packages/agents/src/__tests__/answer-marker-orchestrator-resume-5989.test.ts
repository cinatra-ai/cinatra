/**
 * cinatra#5989 — the operator's resume of a stopped orchestrator marks its message as an answer.
 *
 * Driven through its own call site (resumeStoppedOrchestratorAction) with the REAL metadata carrier, reading what
 * reaches the wire. Setup follows publish-gate-resume-roads.test.ts, without its carrier double.
 */
import { describe, it, expect, vi, beforeEach } from "vitest";

import { CINATRA_ANSWER_MESSAGE_KEY, CINATRA_RUN_TOKEN_MESSAGE_KEY } from "@/lib/agent-run-token";

const session = vi.hoisted(() => ({
  getAuthSession: vi.fn(async () => ({ user: { id: "user-a" } }) as unknown),
  isPlatformAdmin: vi.fn(() => false),
  resolveOrgRoleForUser: vi.fn(async () => "member" as string | undefined),
}));
vi.mock("@/lib/auth-session", () => session);
vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));

const storeMock = vi.hoisted(() => ({
  readAgentRunById: vi.fn(),
  readAgentRunsByParent: vi.fn(async () => []),
  readAgentTemplateById: vi.fn(),
  readRunCoOwners: vi.fn(async () => []),
  transitionRunStatus: vi.fn(async () => undefined),
  // The real carrier records the minted credential's hash here.
  setAgentRunTokenHash: vi.fn(async () => undefined),
  RunTransitionError: class RunTransitionError extends Error {
    code = "stale_from_status";
  },
}));
vi.mock("../store", () => storeMock);
vi.mock("../orchestrator-execution", () => ({ cancelOrchestratorRun: vi.fn() }));
// The carrier's two reads of the run's template and repair: neither applies to this run.
vi.mock("../regenerate-segment", async (orig) => ({
  ...(await orig<Record<string, unknown>>()),
  refuseRegenerateSegmentResume: async () => undefined,
}));
vi.mock("../step-snapshots", async (orig) => ({
  ...(await orig<Record<string, unknown>>()),
  readSnapshotNodesMetadataForRun: async () => ({}),
}));
// The run filed nothing that waits for a review (the other case: resume-ends-after-review-6469.integration.test.ts).
vi.mock("../run-produced-review-hold", async (orig) => ({
  ...(await orig<Record<string, unknown>>()),
  holdRunForProducedReview: async () => ({ held: false, reason: "no-produced-output" }),
}));
vi.mock("../wayflow-url", () => ({
  WAYFLOW_A2A_TIMEOUT_MS: 86_400_000,
  createWayflowFetch: vi.fn(() => globalThis.fetch),
  resolveWayflowUrl: vi.fn(() => "http://wayflow.test"),
}));
vi.mock("@cinatra-ai/agent-ui-protocol/server", () => ({ publishAgUiEvent: vi.fn(async () => undefined) }));
const sendTask = vi.hoisted(() => vi.fn(async () => ({ id: "task-2", status: { state: "working" } })));
vi.mock("@cinatra-ai/a2a", () => ({ createExternalA2AClient: vi.fn(async () => ({ sendTask })) }));
vi.mock("../publish-decision-store", () => ({
  readLatestDecisionForRun: vi.fn(async () => null),
  readOpenDecisionForRun: vi.fn(async () => null),
  insertParkedDecision: vi.fn(),
  decide: vi.fn(),
  listDueParked: vi.fn(async () => []),
  listSettledWithWaitingRun: vi.fn(async () => []),
  readUnusedReleasedDecisionId: async () => released.decisionId,
}));
// cinatra#6042: the released decision the real carrier reads for the run.
const released = vi.hoisted(() => ({ decisionId: null as string | null }));

import { resumeStoppedOrchestratorAction } from "../orchestrator-actions";

describe("cinatra#5989 — the stopped-orchestrator resume is an answer", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    // The run as the store holds it: the resume's own claim moves it stopped -> queued -> running under a fresh
    // attempt, which the real carrier reads back before it mints (it refuses a run no longer under that attempt).
    const row = { status: "stopped", executionAttemptId: null as string | null };
    storeMock.transitionRunStatus.mockImplementation((async (_id: string, _from: string, to: string, meta?: { dispatch?: { attemptId?: string } }) => {
      row.status = to;
      if (meta?.dispatch?.attemptId) row.executionAttemptId = meta.dispatch.attemptId;
      return undefined;
    }) as never);
    storeMock.readAgentRunById.mockImplementation(async () => ({
      id: "run-1", templateId: "tmpl-1", orgId: "org-1", runBy: "user-a", status: row.status, a2aContextId: "ctx-1",
      error: "stopped by operator", executionAttemptId: row.executionAttemptId,
    }));
    storeMock.readAgentTemplateById.mockResolvedValue({ id: "tmpl-1", packageName: "@example-org/made-up-agent" });
  });

  it("marks its message, beside the run token the real carrier minted", async () => {
    expect(await resumeStoppedOrchestratorAction("run-1")).toEqual({ ok: true });
    expect(sendTask).toHaveBeenCalledTimes(1);
    const request = (sendTask.mock.calls[0] as unknown[])[0] as { message: { metadata?: Record<string, unknown> } };
    expect(request.message.metadata?.[CINATRA_ANSWER_MESSAGE_KEY]).toBe(true);
    expect(typeof request.message.metadata?.[CINATRA_RUN_TOKEN_MESSAGE_KEY]).toBe("string");
  });

  it("cinatra#6042: names the run's released decision, and none once a publishing call was started under it", async () => {
    const { CINATRA_PUBLISH_DECISION_MESSAGE_KEY } = await import("@/lib/agent-run-token");
    const named = async () => {
      sendTask.mockClear();
      storeMock.readAgentRunById.mockResolvedValueOnce({ id: "run-1", templateId: "tmpl-1", orgId: "org-1", runBy: "user-a",
        status: "stopped", a2aContextId: "ctx-1", error: "stopped by operator", executionAttemptId: null });
      expect(await resumeStoppedOrchestratorAction("run-1")).toEqual({ ok: true });
      const request = (sendTask.mock.calls[0] as unknown[])[0] as { message: { metadata?: Record<string, unknown> } };
      return request.message.metadata?.[CINATRA_PUBLISH_DECISION_MESSAGE_KEY];
    };
    released.decisionId = "decision-2";
    expect(await named()).toBe("decision-2");
    // The run was stopped again while its publishing call ran: the store names none (publish-decision-store.test.ts).
    released.decisionId = null;
    expect(await named()).toBeUndefined();
  });

  // red-first-expect: to deeply equal
  it.each([
    ["no conversation", "conversation_unknown", "The agent was restarted while this run was waiting. Start the run again."],
    ["the flow was changed", "flow_changed", "The agent was changed while this run was waiting. Start the run again."],
  ])("a runtime that refused the answer (%s) ends the run failed with the plain reason, and announces no start", async (_case, code, reason) => {
    sendTask.mockResolvedValueOnce({
      id: "task-2", kind: "task", status: { state: "failed" },
      history: [
        { role: "user", parts: [{ kind: "text", text: "[Resumed by operator after stop]" }] },
        { role: "agent", parts: [{ kind: "data", data: { __cinatra_task_refusal__: code } }] },
      ],
    } as never);
    expect(await resumeStoppedOrchestratorAction("run-1")).toEqual({ ok: false, error: reason });
    const moves = storeMock.transitionRunStatus.mock.calls.map((c) => (c as unknown[]).slice(1, 4));
    expect(moves.at(-1)).toEqual(["running", "failed", expect.objectContaining({ error: reason, runningAttempt: expect.any(String) })]);
    const { publishAgUiEvent } = await import("@cinatra-ai/agent-ui-protocol/server");
    const events = vi.mocked(publishAgUiEvent).mock.calls.map((c) => (c[1] as { type?: string }).type);
    expect(events).not.toContain("RUN_STARTED");
    expect(events).toContain("RUN_ERROR");
  });
});
