/**
 * cinatra#6322 — the author agent's proposal is filed with exactly the text the person released.
 *
 * The author agent's `propose` step is a publishing step: the run stops on its publish card, whose one text row is the
 * step's `draft` argument. After the release the passthrough rebuilds the call's arguments from the card's released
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
  /** A text row draws the draft; else the full texts of the approved items the card shows. */
  drawn: true,
  contents: [] as string[],
  used: new Set<string>(),
  checked: [] as unknown[],
  filed: [] as Array<Record<string, unknown>>,
  check: { ok: true } as { ok: true } | { ok: false; status: number; code: string; error: string },
}));

vi.mock("server-only", () => ({}));
vi.mock("@cinatra-ai/agents", () => ({
  publishCallAllowed: async (_run: unknown, _step: unknown, hold: (release: () => Promise<void>, claim: object) => void) => {
    hold(async () => undefined, { decisionId: "decision-1" });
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
        declared: h.drawn ? [{ label: "Proposal", input: "draft" }] : [], surfaced: { draft: h.released }, contents: h.contents }),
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
// The proposal's registration states that it acts outward (held by src/lib/authz/__tests__/send-tools-carry-recorded-decision.test.ts).
vi.mock("@/lib/extension-self-mcp", () => ({ readDeclaredStepOf: async () => null, readStatesOutward: async (tool: string) => tool === TOOL }));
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
  h.drawn = true;
  h.contents = [];
  h.used.clear();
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

  it("files a draft with no text row only when an approved item on the card holds exactly that text", async () => {
    h.drawn = false;
    h.contents = [`${RELEASED} `];
    const refused = await call({ draft: RELEASED });
    expect(refused.body.code).toBe("passthrough_step_argument_not_shown");
    expect(h.filed).toHaveLength(0);
    expect(h.used.size).toBe(0);

    h.contents = [RELEASED];
    const answer = await call({ draft: RELEASED });
    // red-first-expect: the approved item supplies the draft
    expect(answer.status, "the approved item supplies the draft").toBe(200);
    expect(h.filed.map((entry) => entry.draft)).toEqual([RELEASED]);
  });

  it("refuses an argument the step does not send, and files and uses nothing", async () => {
    const answer = await call({ draft: RELEASED, packageName: "@example-org/other-agent" });
    expect(answer.status).toBe(403);
    expect(answer.body.code).toBe("passthrough_step_argument_not_released");
    expect(h.filed).toHaveLength(0);
    expect(h.used.size).toBe(0);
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
