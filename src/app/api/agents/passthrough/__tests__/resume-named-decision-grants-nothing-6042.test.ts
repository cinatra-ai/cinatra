/**
 * cinatra#6042 — the publish decision a call NAMES opens nothing on either road.
 *
 * A resume of a run names its released publish decision, and the runtime signs that name on the calls of the leg. Both
 * roads of a publishing call, the passthrough and the model bridge, ask the real call check (publishCallAllowed), which
 * reads the decision itself. So a call that carries a valid signature over a decision is still refused when the person
 * declined it, when it is open, or when the run's attempt changed and the decision is no longer the attempt's own.
 *
 * Drives both real routes, the real signature checks and the real call check; the stores are doubles.
 */
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createHmac } from "node:crypto";

const CTX = "ctx-run-1";
const NODE = "publish-step-1";
const KEY = "step-attest-key-under-test";
const BRIDGE_TOKEN = "test-token-32chars-XYZXYZXYZXYZ";
const DECISION = "decision-2";

const h = vi.hoisted(() => ({
  run: { id: "run-1", orgId: "org-1", runBy: "user-1", templateId: "tpl-1", packageVersion: null, oboCeiling: [{ tier: "organization", id: "org-1" }], projectId: null, sourceType: null },
  /** The newest decision of the step in the run's CURRENT attempt, as the store reads it; null = none of this attempt. */
  decision: null as Record<string, unknown> | null,
  claims: 0,
  effects: 0,
}));

vi.mock("server-only", () => ({}));
vi.mock("../../../../../../packages/agents/src/store", () => ({
  readAgentTemplateById: async () => ({ id: "tpl-1", publishingSteps: ["publish-step-1"] }),
  readAgentRunById: async () => h.run,
  readRunCoOwners: async () => [],
  transitionRunStatus: async () => undefined,
  filedAnswerOutputs: () => [],
  verifyRunExecutedSource: async (_runId: string, _orgId: string, proof: unknown) => proof,
  readCurrentRunStepToolPolicy: async () => ({ source: "bound-source-under-test" }),
  readTrustedStepToolDeclaration: () => ({ kind: "undeclared" }),
  assertRunStepToolAllowed: () => ({ kind: "undeclared" }),
}));
vi.mock("../../../../../../packages/agents/src/publish-decision-store", () => ({
  withRunRowLock: async (_runId: string, fn: (tx: unknown, run: unknown) => Promise<unknown>) =>
    fn("the run-row lock's transaction", { orgId: "org-1", resetGeneration: 0, status: "running" }),
  readDecisionForRunNode: async () => h.decision,
  readRunBoundGraph: async () => null,
  claimPublishCall: async () => { h.claims += 1; return true; },
  endPublishCall: async () => undefined,
}));
vi.mock("@cinatra-ai/agents", async () => {
  const { z } = await import("zod");
  return {
    publishCallAllowed: async (...args: unknown[]) => {
      const actual = await vi.importActual<typeof import("../../../../../../packages/agents/src/publish-decision-actions")>(
        "../../../../../../packages/agents/src/publish-decision-actions",
      );
      return (actual.publishCallAllowed as (...a: unknown[]) => Promise<boolean>)(...args);
    },
    readAgentRunById: async () => h.run,
    readAgentRunByContextId: async (ctx: string) => (ctx === "ctx-run-1" ? h.run : null),
    readAgentRunByTokenHash: async () => ({ id: h.run.id, orgId: h.run.orgId, runBy: h.run.runBy }),
    OasCinatraLlmSchema: z.object({}).passthrough().optional(),
    LLM_PROVIDERS: ["openai", "anthropic", "gemini"] as const,
    LLM_CAPABILITIES: ["media_input", "function_tools", "native_mcp"] as const,
  };
});
// Neither road gets past the check in the refused cases; what stands behind it only counts that it was reached.
const reached = vi.hoisted(() => (): never => {
  throw new Error("the call went past its publish check");
});
vi.mock("@cinatra-ai/llm", () => ({
  resolveProviderAdapter: async () => { h.effects += 1; return null; },
  resolveConfiguredLlmRuntime: async () => { h.effects += 1; return reached(); },
  runResolvedSkillAwareDeterministicLlmTask: async () => { h.effects += 1; return reached(); },
  resolveImplicitGlobalProviderOrder: reached,
  createLocalSkillShellTool: reached,
  buildLlmMcpServerToolForAgentRun: reached,
  buildLlmMcpServerTool: reached,
  getLlmMcpCredentials: () => null,
  openAiModelSupportsShell: () => false,
  uploadFile: reached,
  PreferredProviderUnavailableError: class extends Error {},
}));
vi.mock("@cinatra-ai/skills", () => ({}));
vi.mock("@/lib/agents-store", () => ({ getAssignedSkillIdsForAgent: async () => [] }));
vi.mock("@/lib/a2a-auth", () => ({
  verifyLangGraphBridgeToken: async () => ({ ok: false, response: new Response("forbidden", { status: 403 }) }),
}));
vi.mock("@/lib/agent-run-context-durable", () => ({
  writeDurableRunContextBinding: async () => "key", clearDurableRunContextBindings: async () => undefined,
}));
vi.mock("@/lib/agent-run-mcp-actor-token", () => ({ issueAgentRunMcpActorToken: () => "obo-token" }));
vi.mock("@/lib/agent-run-actor-resolve", () => ({ resolveAgentRunMcpActor: async () => null }));
vi.mock("@cinatra-ai/a2a", () => ({ openModelStepAnswer: async () => "invocation", resolveLatestWayflowGateTaskId: async () => null }));
vi.mock("@cinatra-ai/mcp-server", async () => {
  const actual = await vi.importActual<typeof import("@cinatra-ai/mcp-server/request-context")>("@cinatra-ai/mcp-server/request-context");
  return { mcpRequestContextStorage: actual.mcpRequestContextStorage };
});
vi.mock("@cinatra-ai/llm/actor-context", () => ({ withActorContext: (_ctx: unknown, fn: () => unknown) => fn() }));
vi.mock("@/lib/org-write/run-authority-mint", () => ({ mintRunWriteAuthorityForMcp: async () => ({}) }));
vi.mock("@/lib/authz/build-actor-context-from-run", () => ({
  buildActorContextFromRun: async () => ({ principalType: "HumanUser", principalId: "user-1", organizationId: "org-1", platformRole: "member" }),
}));
vi.mock("@/lib/extension-scoped-tools", () => ({ EXTENSION_SCOPED_TOOLS: new Set<string>() }));
vi.mock("@/lib/run-folder-tools", () => ({ RUN_FOLDER_TOOLS: new Set<string>() }));
vi.mock("@/lib/primitive-handlers", () => ({
  collectAllPrimitiveHandlers: async () => ({ agent_run_hitl_prompts_list: async () => { h.effects += 1; return { ok: true }; } }),
}));

import { POST as passthrough } from "@/app/api/agents/passthrough/route";
import { POST as bridge } from "@/app/api/llm-bridge/route";

const hmac = (text: string) => createHmac("sha256", KEY).update(text).digest("hex");

/** The headers the runtime signs on a publishing call of a leg whose message named DECISION. */
function signedHeaders(): Record<string, string> {
  const expiry = Math.floor(Date.now() / 1000) + 300;
  const [raw, executed, declaration] = ["b".repeat(64), "c".repeat(64), "d".repeat(64)];
  const values = `${CTX}\n${NODE}\nattempt-1\n${raw}\n${executed}\n${declaration}`;
  const s2 = hmac(`s2\n${values}\n${expiry}`);
  return {
    "content-type": "application/json",
    "x-cinatra-bridge-token": BRIDGE_TOKEN,
    "x-cinatra-run-token": "raw-run-token",
    "x-cinatra-a2a-context-id": CTX,
    "x-cinatra-step-node": NODE,
    "x-cinatra-execution-attempt": "attempt-1",
    "x-cinatra-step-attestation": `s2:${expiry}:${s2}`,
    "x-cinatra-raw-source": raw,
    "x-cinatra-executed-source": executed,
    "x-cinatra-declaration-source": declaration,
    "x-cinatra-publish-decision": DECISION,
    "x-cinatra-publish-decision-attestation": `s3:${expiry}:${hmac(`s3\n${values}\n${DECISION}\n${s2}\n${expiry}`)}`,
  };
}

const ROADS: Array<[string, () => Promise<Response>]> = [
  ["the passthrough", () => passthrough(new Request("http://localhost:3000/api/agents/passthrough", {
    method: "POST", headers: signedHeaders(),
    body: JSON.stringify({ tool: "agent_run_hitl_prompts_list", input: {}, agent_run_id: h.run.id }),
  }))],
  ["the model bridge", () => bridge(new Request("http://localhost:3000/api/llm-bridge", {
    method: "POST", headers: signedHeaders(), body: JSON.stringify({ user: "hi" }),
  }))],
];
const decided = (status: string) => ({ id: DECISION, orgId: "org-1", runId: "run-1", nodeId: NODE, status, declaredRows: [], runGeneration: 0 });

const seamSlot = globalThis as { __cinatraArtifactReviewGateSeam?: unknown };
const before = { seam: seamSlot.__cinatraArtifactReviewGateSeam, key: process.env.CINATRA_CONTEXT_ATTEST_KEY, token: process.env.CINATRA_BRIDGE_TOKEN };

beforeEach(() => {
  process.env.CINATRA_CONTEXT_ATTEST_KEY = KEY;
  process.env.CINATRA_BRIDGE_TOKEN = BRIDGE_TOKEN;
  h.decision = null;
  h.claims = 0;
  h.effects = 0;
  // The run's review a person approved, which the call check reads for a released decision.
  seamSlot.__cinatraArtifactReviewGateSeam = {
    listReviews: async () => [{ id: "gate-1", status: "resolved", disposition: "approve", createdAt: new Date("2026-11-01T00:00:00Z"),
      runGeneration: 0, fingerprint: "e".repeat(64), resolvedBy: "user-reviewer", successorGateId: null }],
    hasPendingProducedReview: async () => false,
  };
});

afterAll(() => {
  seamSlot.__cinatraArtifactReviewGateSeam = before.seam;
  if (before.key === undefined) delete process.env.CINATRA_CONTEXT_ATTEST_KEY;
  else process.env.CINATRA_CONTEXT_ATTEST_KEY = before.key;
  if (before.token === undefined) delete process.env.CINATRA_BRIDGE_TOKEN;
  else process.env.CINATRA_BRIDGE_TOKEN = before.token;
});

describe("a call that names a decision (cinatra#6042)", () => {
  // Declined, open, expired, ended with its run, and none: a decision of an earlier attempt is not read as this attempt's.
  // red-first-pin: the passthrough refuses it unless the decision is released for this attempt
  // red-first-pin: the model bridge refuses it unless the decision is released for this attempt
  it.each(ROADS)("%s refuses it unless the decision is released for this attempt", async (_road, call) => {
    for (const decision of [decided("declined"), decided("parked"), decided("expired"), decided("run_ended"), null]) {
      h.decision = decision;
      const res = await call();
      expect(res.status, String(decision?.status)).toBe(403);
      expect(((await res.json()) as { code?: string }).code).toBe("publish_not_released");
    }
    expect(h.claims).toBe(0);
    expect(h.effects).toBe(0);
  });

  // red-first-pin: the passthrough takes a released decision, so the refusals are the check's own
  // red-first-pin: the model bridge takes a released decision, so the refusals are the check's own
  it.each(ROADS)("%s takes a released decision, so the refusals are the check's own", async (_road, call) => {
    h.decision = decided("released");
    await call().catch(() => undefined);
    expect(h.claims).toBe(1);
  });
});
