/**
 * cinatra#6322: the author agent's flow files its draft as a proposal through
 * the passthrough.
 *
 * The chat does not draft a new agent itself: it starts the agent that holds
 * the `agent-author` role as a run, and the run's last flow step posts the
 * draft to `agent_creation_request_propose` on this route. The route admits
 * that tool by name and hands it, with the run the bridge binding PROVED, to
 * `fileAuthorRunProposal` (packages/agents), which checks the run's agent holds
 * the role and files the proposal as the run's owner.
 *
 * Drives the real route; the run store, the bridge auth, the run binding, the
 * actor builder and the proposal filer are test doubles.
 *
 *   pnpm exec vitest run src/app/api/agents/passthrough/__tests__/passthrough-author-proposal-6322.test.ts
 */
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({
  readAgentRunById: vi.fn(),
  fileAuthorRunProposal: vi.fn(),
  checkAuthorRunProposal: vi.fn(),
  provePersonSentPassthroughAnswer: vi.fn(),
  genericHandler: vi.fn(),
}));

vi.mock("server-only", () => ({}));
vi.mock("@cinatra-ai/agents", () => ({
  readAgentRunById: h.readAgentRunById,
  // No publishing step governs this call: the check answers true and claims nothing.
  publishCallAllowed: async () => true,
  checkAuthorRunProposal: h.checkAuthorRunProposal,
  fileAuthorRunProposal: h.fileAuthorRunProposal,
}));
vi.mock("@/lib/primitive-handlers", () => ({
  collectAllPrimitiveHandlers: async () => ({ agent_creation_request_propose: h.genericHandler }),
}));
vi.mock("@/lib/wayflow-bridge-auth", () => ({ isAuthorizedBridgeRequest: () => true }));
vi.mock("@/lib/authz/bridge-run-binding", () => ({
  bindBridgeRunId: async () => ({ ok: true, runId: "run-6322" }),
}));
vi.mock("@/lib/authz/build-actor-context-from-run", () => ({
  buildActorContextFromRun: vi.fn(async () => ({
    principalType: "HumanUser",
    principalId: "user-1",
    organizationId: "org-1",
    platformRole: "member",
  })),
  resolveRunOwnerMembershipOrgRole: async () => undefined,
}));
vi.mock("@cinatra-ai/llm/actor-context", () => ({
  withActorContext: (_ctx: unknown, fn: () => unknown) => fn(),
}));
vi.mock("@/lib/extension-host-context", () => ({
  prepareDeclaredRunToolArguments: async (_tool: string, input: unknown) => input,
  provePersonSentPassthroughAnswer: h.provePersonSentPassthroughAnswer,
  runActionRefusalClassCode: (err: { code?: string }) => err.code ?? null,
  OutwardActionRefusal: class OutwardActionRefusal extends Error {
    constructor(readonly code: string) { super(code); this.name = "OutwardActionRefusal"; }
  },
}));

import { POST } from "@/app/api/agents/passthrough/route";

const RUN = { id: "run-6322", orgId: "org-1", runBy: "user-1", templateId: "tpl-author", oboCeiling: null };
const DRAFT = JSON.stringify({ package: { name: "@example-org/x-agent" }, oas: {}, skills: [] });

function proposeRequest() {
  return new Request("http://localhost:3000/api/agents/passthrough", {
    method: "POST",
    headers: { "content-type": "application/json", "x-cinatra-a2a-context-id": "ctx-6322" },
    body: JSON.stringify({
      tool: "agent_creation_request_propose",
      input: { draft: DRAFT },
      agent_run_id: RUN.id,
    }),
  });
}

beforeEach(() => {
  h.readAgentRunById.mockReset().mockImplementation(async () => ({ ...RUN }));
  h.genericHandler.mockReset().mockResolvedValue({ ok: true });
  h.checkAuthorRunProposal.mockReset().mockResolvedValue({ ok: true, draft: {} });
  h.provePersonSentPassthroughAnswer.mockReset().mockResolvedValue(undefined);
  h.fileAuthorRunProposal.mockReset().mockResolvedValue({
    ok: true,
    result: { requestId: "req-1", status: "proposed", packageName: "@example-org/x-agent" },
  });
});

afterAll(() => {
  for (const m of [
    "server-only",
    "@cinatra-ai/agents",
    "@/lib/primitive-handlers",
    "@/lib/wayflow-bridge-auth",
    "@/lib/authz/bridge-run-binding",
    "@/lib/authz/build-actor-context-from-run",
    "@cinatra-ai/llm/actor-context",
    "@/lib/extension-host-context",
  ]) {
    vi.doUnmock(m);
  }
  vi.resetModules();
});

describe("cinatra#6472: without a publish card the author run's draft is filed only after the person's send", () => {
  it("files the draft once the person's send is proven for exactly this input", async () => {
    const res = await POST(proposeRequest());
    expect(res.status).toBe(200);
    expect(h.provePersonSentPassthroughAnswer).toHaveBeenCalledExactlyOnceWith("agent_creation_request_propose", { draft: DRAFT });
    expect(h.fileAuthorRunProposal).toHaveBeenCalledTimes(1);
    // The filing proves it once more, right before the proposal is saved.
    const { provePersonSend } = h.fileAuthorRunProposal.mock.calls[0]![0] as { provePersonSend: () => Promise<unknown> };
    await provePersonSend();
    expect(h.provePersonSentPassthroughAnswer).toHaveBeenCalledTimes(2);
    expect(h.provePersonSentPassthroughAnswer).toHaveBeenLastCalledWith("agent_creation_request_propose", { draft: DRAFT });
    expect(h.provePersonSentPassthroughAnswer.mock.invocationCallOrder[0]).toBeLessThan(h.fileAuthorRunProposal.mock.invocationCallOrder[0]!);
    // Never the generic handler: that would skip the role check.
    expect(h.genericHandler).not.toHaveBeenCalled();
  });

  it("files nothing when the send is not proven, and says why", async () => {
    h.provePersonSentPassthroughAnswer.mockRejectedValue(
      Object.assign(new Error("refused"), { name: "RunStepToolPolicyRefusal", code: "passthrough_step_answer_not_sent" }));
    const res = await POST(proposeRequest());
    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({ code: "passthrough_step_answer_not_sent", error: "No person sent this answer on, so it is not filed." });
    expect(h.fileAuthorRunProposal).not.toHaveBeenCalled();
    expect(h.genericHandler).not.toHaveBeenCalled();
  });

  it("does not ask for the send for a draft the host refuses", async () => {
    h.checkAuthorRunProposal.mockResolvedValue({ ok: false, status: 422, code: "draft_not_typed", error: "not a typed draft" });
    const res = await POST(proposeRequest());
    expect(res.status).toBe(422);
    expect(h.provePersonSentPassthroughAnswer).not.toHaveBeenCalled();
    expect(h.fileAuthorRunProposal).not.toHaveBeenCalled();
  });
});
