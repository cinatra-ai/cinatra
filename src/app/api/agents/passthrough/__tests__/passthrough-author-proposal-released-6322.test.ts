/**
 * cinatra#6322 — the author agent's proposal is filed with exactly the text the person released.
 *
 * A flow that still declares the author agent's `propose` step as publishing (cinatra#6472: the declaration is no longer
 * needed) keeps its card: the run stops on it, and its one text row is the step's `draft` argument. After the release the passthrough rebuilds the call's arguments from the card's released
 * values (the binding a connector's declared publishing step gets) and refuses any other argument, then checks the
 * draft BEFORE it uses the release, and only then files it.
 *
 * Real: the route, the signed proofs, the argument rebuild and its refusals (`reviewedStepArguments`,
 * `assertPassthroughStepTool`), the MCP boundary and the outward checks. Doubles: the run store (its decision read and
 * consumption), the actor builder and the proposal checker and filer of packages/agents.
 *
 *   pnpm exec vitest run --config vitest.config.ts src/app/api/agents/passthrough/__tests__/passthrough-author-proposal-released-6322.test.ts
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { createHmac } from "node:crypto";

const STEP = "propose";
const TOOL = "agent_creation_request_propose";
const FLOW = JSON.stringify({
  agentspec_version: "26.1.0",
  component_type: "Flow",
  id: "author",
  name: "Author",
  start_node: { $component_ref: "start" },
  nodes: [{ $component_ref: "start" }, { $component_ref: STEP }, { $component_ref: "end" }],
  $referenced_components: {
    start: { component_type: "StartNode", id: "start", name: "Inputs" },
    [STEP]: {
      component_type: "ApiNode",
      id: STEP,
      name: "File the draft as a proposal",
      url: "{{CINATRA_BASE_URL}}/api/agents/passthrough",
      http_method: "POST",
      data: { tool: TOOL, input: { draft: "{{ draft }}" }, agent_run_id: "{{ agent_run_id }}" },
      metadata: { cinatra: { publishes: true, publishRows: [{ label: "Proposal", input: "draft" }] } },
    },
    end: { component_type: "EndNode", id: "end", name: "End" },
  },
});
const RELEASED = JSON.stringify({ package: { name: "@example-org/summary-agent" }, oas: {}, skills: [] });

const h = vi.hoisted(() => ({
  released: "",
  decision: "decision-1",
  used: new Set<string>(),
  claimed: new Set<string>(),
  checked: [] as unknown[],
  filed: [] as Array<Record<string, unknown>>,
  check: { ok: true } as { ok: true } | { ok: false; status: number; code: string; error: string },
}));

vi.mock("server-only", () => ({}));
vi.mock("@cinatra-ai/agents", () => ({
  publishCallAllowed: async (_run: unknown, _step: unknown, hold: (release: () => Promise<void>, claim: object) => void) => {
    hold(async () => undefined, { decisionId: h.decision });
    return true;
  },
  readAgentRunById: async (id: string) => ({ id, orgId: "org-1", runBy: "user-1", templateId: "tpl-author", packageVersion: null, oboCeiling: null }),
  readAgentRunByContextId: async () => ({ id: "run-1", orgId: "org-1", runBy: "user-1", templateId: "tpl-author", packageVersion: null, oboCeiling: null }),
  checkAuthorRunProposal: async (input: { draft: unknown }) => {
    h.checked.push(input.draft);
    return h.check.ok ? { ok: true, draft: {} } : h.check;
  },
  fileAuthorRunProposal: async (input: Record<string, unknown>) => {
    h.filed.push(input);
    return { ok: true, result: { requestId: "req-1", status: "proposed", packageName: "@example-org/summary-agent" } };
  },
}));
vi.mock("@cinatra-ai/agents/store", async () => {
  // The real rebuild of a publishing step's arguments and its refusals; the decision is the one the test releases.
  const real = await vi.importActual<typeof import("../../../../../../packages/agents/src/run-action-decision-consumption")>(
    "../../../../../../packages/agents/src/run-action-decision-consumption",
  );
  const { RunStepToolPolicyRefusal } = await vi.importActual<typeof import("../../../../../../packages/agents/src/agent-run-serde")>(
    "../../../../../../packages/agents/src/agent-run-serde",
  );
  return {
    RunStepToolPolicyRefusal,
    verifyRunExecutedSource: async (_run: string, _org: string, proof: object) => proof,
    readTrustedOptionalStepToolLimit: () => ({ kind: "undeclared" }),
    readCurrentRunStepToolPolicy: async () => ({ source: FLOW }),
    assertRunStepToolAllowed: () => ({ kind: "undeclared" }),
    assertPassthroughStepTool: real.assertPassthroughStepTool,
    readReviewedStepArguments: async (i: { proof: { stepId: string }; toolName: string; sent: unknown }) =>
      real.reviewedStepArguments({ source: FLOW, stepId: i.proof.stepId, toolName: i.toolName, sent: i.sent,
        declared: [{ label: "Proposal", input: "draft" }], surfaced: { draft: h.released }, itemsShown: false }),
    claimRunCallOnce: async (i: { runId: string }) => {
      if (h.claimed.has(i.runId)) throw new RunStepToolPolicyRefusal("run_call_already_made");
      h.claimed.add(i.runId);
      return "claim-1";
    },
    returnRunCallOnce: async (i: { runId: string }) => { h.claimed.delete(i.runId); },
    consumeRunActionDecision: async (i: { publishDecisionId: string }) => {
      if (h.used.has(i.publishDecisionId)) throw new RunStepToolPolicyRefusal("action_person_decision_already_consumed");
      h.used.add(i.publishDecisionId);
      return {};
    },
  };
});
vi.mock("@/lib/org-write/run-authority-mint", () => ({ mintRunWriteAuthorityForMcp: async () => ({ orgId: "org-1" }) }));
vi.mock("@cinatra-ai/a2a", () => ({ resolveLatestWayflowGateTaskId: async () => null }));
vi.mock("@cinatra-ai/mcp-server", async () => ({ mcpRequestContextStorage:
  (await vi.importActual<typeof import("@cinatra-ai/mcp-server/request-context")>("@cinatra-ai/mcp-server/request-context")).mcpRequestContextStorage }));
vi.mock("@cinatra-ai/llm/actor-context", () => ({ withActorContext: (_ctx: unknown, fn: () => unknown) => fn() }));
vi.mock("@/lib/wayflow-bridge-auth", () => ({ isAuthorizedBridgeRequest: () => true }));
vi.mock("@/lib/authz/audit", () => ({ logAuditEvent: vi.fn(async () => undefined) }));
vi.mock("@/lib/authz/build-actor-context-from-run", () => ({
  buildActorContextFromRun: async () => ({ principalType: "HumanUser", principalId: "user-1", organizationId: "org-1", platformRole: "member" }),
  resolveRunOwnerMembershipOrgRole: async () => "member",
}));
vi.mock("@/lib/extension-scoped-tools", () => ({ EXTENSION_SCOPED_TOOLS: new Set<string>() }));
vi.mock("@/lib/run-folder-tools", () => ({ RUN_FOLDER_TOOLS: new Set<string>() }));
vi.mock("@/lib/primitive-handlers", () => ({ collectAllPrimitiveHandlers: async () => ({ [TOOL]: async () => ({ generic: true }) }) }));

import { POST } from "@/app/api/agents/passthrough/route";

const KEY = "step-attest-key-under-test";
const HASHES = ["a", "b", "c"].map((c) => c.repeat(64));

async function call(input: Record<string, unknown>, decision = "decision-1") {
  const exp = Math.floor(Date.now() / 1000) + 300;
  const mac = (text: string) => createHmac("sha256", KEY).update(text).digest("hex");
  const proof = ["ctx-1", STEP, "attempt-1", ...HASHES].join("\n");
  const s2 = mac(`s2\n${proof}\n${exp}`);
  const res = await POST(new Request("http://localhost:3000/api/agents/passthrough", { method: "POST",
    body: JSON.stringify({ tool: TOOL, input, agent_run_id: "run-1" }),
    headers: { "content-type": "application/json", "x-cinatra-a2a-context-id": "ctx-1", "x-cinatra-step-node": STEP,
      "x-cinatra-step-attestation": `s2:${exp}:${s2}`, "x-cinatra-execution-attempt": "attempt-1",
      "x-cinatra-raw-source": HASHES[0]!, "x-cinatra-executed-source": HASHES[1]!, "x-cinatra-declaration-source": HASHES[2]!,
      "x-cinatra-publish-decision": decision,
      "x-cinatra-publish-decision-attestation": `s3:${exp}:${mac(`s3\n${proof}\n${decision}\n${s2}\n${exp}`)}` } }));
  return { status: res.status, body: (await res.json()) as Record<string, unknown> };
}

beforeEach(() => {
  vi.stubEnv("CINATRA_CONTEXT_ATTEST_KEY", KEY);
  h.released = RELEASED;
  h.decision = "decision-1";
  h.used.clear();
  h.claimed.clear();
  h.checked.length = 0;
  h.filed.length = 0;
  h.check = { ok: true };
});

describe("cinatra#6322: the author agent's proposal is the text the person released", () => {
  it("files exactly the released text, and uses the release once", async () => {
    const answer = await call({ draft: RELEASED });
    expect(answer.status).toBe(200);
    expect(answer.body).toMatchObject({ requestId: "req-1", status: "proposed" });
    expect(h.filed).toHaveLength(1);
    expect(h.filed[0]!.draft).toBe(RELEASED);
    expect([...h.used]).toEqual(["decision-1"]);
  });

  it("refuses a draft other than the released one, and files and uses nothing", async () => {
    const other = JSON.stringify({ package: { name: "@example-org/other-agent" }, oas: {}, skills: [] });
    const answer = await call({ draft: other });
    expect(answer.status).toBe(403);
    expect(answer.body.code).toBe("passthrough_step_argument_not_released");
    expect(h.filed).toHaveLength(0);
    expect(h.used.size).toBe(0);
  });

  it("refuses an argument the step does not send, and files and uses nothing", async () => {
    const answer = await call({ draft: RELEASED, packageName: "@example-org/other-agent" });
    expect(answer.status).toBe(403);
    expect(answer.body.code).toBe("passthrough_step_argument_not_released");
    expect(h.filed).toHaveLength(0);
    expect(h.used.size).toBe(0);
  });

  // red-first-expect: expected 200 to be 403
  it("cinatra#6472: a second release in the same run files no second proposal", async () => {
    expect((await call({ draft: RELEASED })).status).toBe(200);
    h.decision = "decision-2";
    const again = await call({ draft: RELEASED }, "decision-2");
    expect(again.status).toBe(403);
    expect(again.body.code).toBe("run_call_already_made");
    expect(h.filed).toHaveLength(1);
  });

  it("checks the released draft before it uses the release: a refused draft leaves the release unused", async () => {
    h.check = { ok: false, status: 422, code: "draft_not_typed", error: "the author's draft is not a typed draft" };
    const answer = await call({ draft: RELEASED });
    expect(answer.status).toBe(422);
    expect(answer.body.code).toBe("draft_not_typed");
    expect(h.checked).toEqual([RELEASED]);
    expect(h.used.size).toBe(0);
    expect(h.filed).toHaveLength(0);
  });
});
