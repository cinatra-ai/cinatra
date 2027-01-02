/**
 * cinatra#6310: the limits of a test run on the passthrough road. The real route, run binding and inventory; the run
 * store, the tool handlers and the looks at the run and the artifact stand in.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({
  readRun: vi.fn(),
  released: vi.fn(),
  writtenOnlyByRun: vi.fn(),
  append: vi.fn(),
  isTestRun: vi.fn(),
  ran: [] as string[],
}));
vi.mock("@/lib/authz/test-agent-run", () => ({
  TEST_RUN_REFUSED: "test_run_only_reads", TEST_RUN_REFUSED_SENTENCE: "This call was not made.", isTestAgentRun: h.isTestRun,
}));
vi.mock("@cinatra-ai/agents", () => ({
  publishCallAllowed: h.released, readAgentRunById: h.readRun, readAgentRunByContextId: h.readRun,
}));
// A flow step that names a decision; the signatures have their own tests.
vi.mock("@/lib/agent-run-token", async (original) => ({
  ...(await original<object>()),
  verifySourceBoundRunStep: () => ({ stepId: "step-1" }), verifyRunStepPublishDecision: () => "decision-1",
}));
vi.mock("@cinatra-ai/agents/store", () => ({
  verifyRunExecutedSource: async (_run: string, _org: string, proof: object) => proof,
}));
vi.mock("@/lib/extension-self-mcp", () => ({
  readDeclaredStepOf: async () => null, readStatesOutward: async () => false,
}));
vi.mock("@/lib/org-write/run-authority-mint", () => ({ mintRunWriteAuthorityForMcp: async () => ({ orgId: "org-1" }) }));
vi.mock("@cinatra-ai/a2a", () => ({ resolveLatestWayflowGateTaskId: async () => "gate-1" }));
vi.mock("@cinatra-ai/mcp-server", () => vi.importActual("@cinatra-ai/mcp-server/request-context"));
vi.mock("@cinatra-ai/llm/actor-context", () => ({ withActorContext: (_ctx: unknown, fn: () => unknown) => fn() }));
vi.mock("@/lib/wayflow-bridge-auth", () => ({ isAuthorizedBridgeRequest: () => true }));
vi.mock("@/lib/authz/build-actor-context-from-run", () => ({
  buildActorContextFromRun: async () => ({ principalType: "HumanUser", principalId: "user-1", organizationId: "org-1", platformRole: "member" }),
}));
vi.mock("@/lib/primitive-handlers", () => ({
  collectAllPrimitiveHandlers: async () => Object.fromEntries(
    ["agent_run_hitl_prompts_list", "objects_save", "objects_update", "trigger_config_set"].map((tool) => [tool, async () => (h.ran.push(tool), { ok: true })]),
  ),
}));
vi.mock("@/lib/extension-host-context", () => ({
  prepareDeclaredRunToolArguments: async (_tool: string, input: unknown) => input,
  OutwardActionRefusal: class extends Error {},
}));
vi.mock("@/lib/artifacts/run-artifact-materializer", () => ({
  materializeToolArtifact: async () => (h.ran.push("artifact_materialize"), { ok: true, artifactId: "new", representationRevisionId: "r1", deduped: false }),
  authorizeToolMaterializeWrite: async () => ({ ok: true, target: { objectTypeId: "note" } }),
}));
vi.mock("@/lib/artifacts/artifact-revision-append", () => ({
  artifactWrittenOnlyByRun: h.writtenOnlyByRun, appendArtifactRevision: h.append,
}));

import { POST } from "@/app/api/agents/passthrough/route";

const RUN = { id: "run-1", orgId: "org-1", runBy: "user-1", templateId: "template-1", packageVersion: null, oboCeiling: [{ tier: "organization", id: "org-1" }] };
const call = async (tool: string, input: Record<string, unknown> = {}, step: Record<string, string> = {}) => {
  const res = await POST(new Request("http://localhost/api/agents/passthrough", {
    method: "POST",
    headers: { "content-type": "application/json", "x-cinatra-a2a-context-id": "ctx-1", ...step },
    body: JSON.stringify({ agent_run_id: RUN.id, tool, input }),
  }));
  return { status: res.status, body: await res.json() };
};
const REFUSED = { status: 403, body: { code: "test_run_only_reads", error: "This call was not made." } };
const NOTE = { extension: "@example/note-artifact", content: "# Note", declaredMime: "text/markdown", title: "Note", node_id: "save" };
const APPEND = { ...NOTE, artifactId: "artifact-1", baseRepresentationRevisionId: "r1" };

beforeEach(() => {
  h.ran.length = 0;
  h.readRun.mockReset().mockResolvedValue(RUN);
  h.released.mockReset().mockResolvedValue(true);
  h.writtenOnlyByRun.mockReset().mockResolvedValue(false);
  h.append.mockReset().mockResolvedValue({ ok: true, artifactId: "artifact-1", representationRevisionId: "r2", revision: 2, deduped: false });
  h.isTestRun.mockReset().mockResolvedValue(true);
});

describe("a test run on the passthrough road (cinatra#6310)", () => {
  it.each(["objects_update", "trigger_config_set"])("refuses %s before it runs", async (tool) => {
    expect(await call(tool, { objectId: "object-1" })).toEqual(REFUSED);
    expect(h.ran).toEqual([]);
    expect(h.isTestRun).toHaveBeenCalledWith("run-1");
  });

  it("makes a call that a person released", async () => {
    h.released.mockImplementation(async (_run, _step, claim) => (claim(async () => {}, { decisionId: "decision-1" }), true));
    const step = { "x-cinatra-step-node": "step-1", "x-cinatra-execution-attempt": "attempt-1", "x-cinatra-publish-decision": "decision-1" };
    expect((await call("objects_update", { objectId: "object-1" }, step)).status).toBe(200);
    expect(h.ran).toEqual(["objects_update"]);
  });

  it("serves a read and the run's own writes", async () => {
    for (const [tool, input] of [["agent_run_hitl_prompts_list", {}], ["objects_save", {}], ["artifact_materialize", NOTE]] as const) {
      expect([tool, (await call(tool, input)).status]).toEqual([tool, 200]);
    }
    expect(h.ran).toEqual(["agent_run_hitl_prompts_list", "objects_save", "artifact_materialize"]);
  });

  it.each([
    ["another writer's artifact", async () => false, 403],
    ["an artifact that cannot be looked up", async () => { throw new Error("the store does not answer"); }, 403],
    ["its own artifact", async () => true, 200],
  ])("adds a revision only to what it wrote: %s", async (_name, answer, status) => {
    h.writtenOnlyByRun.mockImplementation(answer);
    const res = await call("artifact_materialize", APPEND);
    expect([res.status, h.append.mock.calls.length]).toEqual([status, status === 200 ? 1 : 0]);
    expect(h.writtenOnlyByRun).toHaveBeenCalledWith({ orgId: "org-1", artifactId: "artifact-1", runId: "run-1" });
  });

  it("an ordinary run is served as before", async () => {
    h.isTestRun.mockResolvedValue(false);
    expect((await call("objects_update", { objectId: "object-1" })).status).toBe(200);
    expect((await call("artifact_materialize", APPEND)).status).toBe(200);
    expect(h.writtenOnlyByRun).not.toHaveBeenCalled();
  });
});
