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
import { beforeEach as beforeEachTestInstall6310, vi as viTestInstall6310 } from "vitest";
import * as proposalTestInstall6310 from "@/lib/extension-trust-config";

// cinatra#6310: these runs are not the private test install of a proposal.
beforeEachTestInstall6310(() => {
  viTestInstall6310.spyOn(proposalTestInstall6310, "runIsProposalTestInstall").mockResolvedValue(false);
});

const h = vi.hoisted(() => ({
  readAgentRunById: vi.fn(),
  fileAuthorRunProposal: vi.fn(),
  genericHandler: vi.fn(),
}));

vi.mock("server-only", () => ({}));
vi.mock("@cinatra-ai/agents", () => ({
  readAgentRunById: h.readAgentRunById,
  // No publishing step governs this call: the check answers true and claims nothing.
  publishCallAllowed: async () => true,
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

describe("cinatra#6322: the author run's draft reaches the proposal filer only under a released decision", () => {
  it("files nothing for a call no publishing step governs (no released publish decision)", async () => {
    const res = await POST(proposeRequest());
    expect(res.status).toBe(403);
    expect(await res.json()).toMatchObject({ code: "proposal_needs_a_released_decision" });
    expect(h.fileAuthorRunProposal).not.toHaveBeenCalled();
    // Never the generic handler either: that would skip the role check.
    expect(h.genericHandler).not.toHaveBeenCalled();
  });
});
