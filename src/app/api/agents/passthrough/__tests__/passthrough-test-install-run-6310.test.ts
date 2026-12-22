/**
 * cinatra#6310 — the passthrough road of a run of a private test install
 * (maintainer decision of 2026-12-18): such a run may only read. A call that
 * a person did not release on the publish card is served only for a tool
 * marked read-only in the inventory, or one of the run's own writes (saving
 * its objects, materializing its artifacts); every other tool (a trigger, a send
 * plan, a write to another object) is refused with a plain sentence before it runs. The same
 * calls on any other run are served as before. A run that cannot be read
 * refuses.
 *
 * Drives the real route and the real run binding; the run store, the handler
 * registry, the bridge-auth check, the actor builder and the run reading of the
 * test install are test doubles (the seams of campaign-test-send-plan-road-4150).
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({
  readAgentRunById: vi.fn(),
  readAgentRunByContextId: vi.fn(),
  publishCallAllowed: vi.fn(async () => true),
  resolveLatestWayflowGateTaskId: vi.fn(async () => "task-gate-1" as string | null),
  runIsProposalTestInstall: vi.fn(async (_runId: string) => true),
  materializeToolArtifact: vi.fn(async () => ({ ok: true, artifactId: "art-1", representationRevisionId: "rep-1", deduped: false })),
  artifactWrittenOnlyByRun: vi.fn(async (_input: { orgId: string; artifactId: string; runId: string }) => false),
  appendArtifactRevision: vi.fn(async () => ({ ok: true, artifactId: "art-own", representationRevisionId: "rep-2", revision: 2, deduped: false })),
  observed: [] as string[],
}));

vi.mock("server-only", () => ({}));
vi.mock("@cinatra-ai/agents", () => ({
  publishCallAllowed: h.publishCallAllowed,
  readAgentRunById: h.readAgentRunById,
  readAgentRunByContextId: h.readAgentRunByContextId,
}));
vi.mock("@cinatra-ai/a2a", () => ({ resolveLatestWayflowGateTaskId: h.resolveLatestWayflowGateTaskId }));
vi.mock("@cinatra-ai/mcp-server", async () => {
  const actual = await vi.importActual<typeof import("@cinatra-ai/mcp-server/request-context")>(
    "@cinatra-ai/mcp-server/request-context",
  );
  return { mcpRequestContextStorage: actual.mcpRequestContextStorage };
});
vi.mock("@cinatra-ai/llm/actor-context", () => ({ withActorContext: (_ctx: unknown, fn: () => unknown) => fn() }));
vi.mock("@/lib/wayflow-bridge-auth", () => ({ isAuthorizedBridgeRequest: () => true }));
vi.mock("@/lib/authz/build-actor-context-from-run", () => ({
  buildActorContextFromRun: vi.fn(async () => ({
    principalType: "HumanUser", principalId: "user-1", organizationId: "org-1", platformRole: "member",
  })),
}));
vi.mock("@/lib/extension-scoped-tools", () => ({ EXTENSION_SCOPED_TOOLS: new Set<string>() }));
vi.mock("@/lib/run-folder-tools", () => ({ RUN_FOLDER_TOOLS: new Set<string>() }));
vi.mock("@/lib/primitive-handlers", () => {
  const handler = (tool: string) => async () => {
    h.observed.push(tool);
    return { ok: true };
  };
  return {
    collectAllPrimitiveHandlers: async () => ({
      campaign_test_send_plan: handler("campaign_test_send_plan"),
      trigger_config_set: handler("trigger_config_set"),
      objects_save: handler("objects_save"),
      objects_update: handler("objects_update"),
    }),
  };
});
vi.mock("@/lib/extension-host-context", () => ({
  prepareDeclaredRunToolArguments: async (_tool: string, input: unknown) => input,
  OutwardActionRefusal: class OutwardActionRefusal extends Error {
    constructor(readonly code: string) { super(code); this.name = "OutwardActionRefusal"; }
  },
}));
vi.mock("@/lib/artifacts/run-artifact-materializer", () => ({
  materializeToolArtifact: h.materializeToolArtifact,
  authorizeToolMaterializeWrite: vi.fn(async () => ({ ok: true, target: { objectTypeId: "blog-post" } })),
}));
vi.mock("@/lib/artifacts/artifact-revision-append", () => ({
  artifactWrittenOnlyByRun: h.artifactWrittenOnlyByRun,
  appendArtifactRevision: h.appendArtifactRevision,
}));
vi.mock("@/lib/extension-trust-config", () => ({
  runIsProposalTestInstall: h.runIsProposalTestInstall,
  PROPOSAL_TEST_INSTALL_REFUSED: "proposal_test_install_refused",
  PROPOSAL_TEST_INSTALL_REFUSED_SENTENCE: "This agent is a proposal installed only for a test, so in its runs it may only read.",
}));

import { POST } from "@/app/api/agents/passthrough/route";

const CTX = "ctx-run-1";
const RUN = { id: "run-1", orgId: "org-1", runBy: "user-1", templateId: "tpl-1", packageVersion: null, oboCeiling: null };
const ENVELOPE = JSON.stringify({
  action: "send", recipientEmail: "tester@example.com", selectionMode: "specific_initial", specificInitialDraftIds: ["d1"],
});

function req(body: Record<string, unknown>): Request {
  return new Request("http://localhost:3000/api/agents/passthrough", {
    method: "POST",
    headers: { "content-type": "application/json", "x-cinatra-a2a-context-id": CTX },
    body: JSON.stringify({ agent_run_id: RUN.id, ...body }),
  });
}

const CALLS: Array<[string, Record<string, unknown>]> = [
  ["trigger_config_set", { runId: "run-other", userResponse: JSON.stringify({ triggerType: "immediate", timezone: "UTC" }) }],
  ["campaign_test_send_plan", { envelopeJson: ENVELOPE }],
  ["objects_update", { objectId: "obj-1", patch: { title: "y" } }],
];

beforeEach(() => {
  h.observed.length = 0;
  h.readAgentRunById.mockReset().mockResolvedValue(RUN);
  h.readAgentRunByContextId.mockReset().mockImplementation(async (ctx: string) => (ctx === CTX ? RUN : null));
  h.resolveLatestWayflowGateTaskId.mockReset().mockResolvedValue("task-gate-1");
  h.publishCallAllowed.mockReset().mockResolvedValue(true);
  h.runIsProposalTestInstall.mockReset().mockResolvedValue(true);
  h.artifactWrittenOnlyByRun.mockReset().mockResolvedValue(false);
});
afterEach(() => vi.clearAllMocks());

describe("the passthrough road of a run of a private test install (cinatra#6310)", () => {
  it.each(CALLS)("refuses %s with a plain sentence before it runs", async (tool, input) => {
    const res = await POST(req({ tool, input }));
    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({
      error: "This agent is a proposal installed only for a test, so in its runs it may only read.",
      code: "proposal_test_install_refused",
    });
    expect(h.observed).toEqual([]);
    expect(h.runIsProposalTestInstall).toHaveBeenCalledWith("run-1");
  });

  it("a made-up test run saves an object and materializes an artifact, and shows its result; a trigger and a send stay refused", async () => {
    const saved = await POST(req({ tool: "objects_save", input: { typeHint: "note", rawData: { title: "x" } } }));
    expect(saved.status).toBe(200);
    const materialized = await POST(req({
      tool: "artifact_materialize",
      input: { extension: "@cinatra-ai/blog-post-artifact", content: "# Result", declaredMime: "text/markdown", title: "Result", node_id: "persist_draft" },
    }));
    expect(materialized.status).toBe(200);
    expect(await materialized.json()).toEqual({ artifactId: "art-1", representationRevisionId: "rep-1", deduped: false });
    expect(h.materializeToolArtifact).toHaveBeenCalledWith(expect.objectContaining({ runId: "run-1", content: "# Result" }));
    const trigger = await POST(req({ tool: "trigger_config_set", input: CALLS[0]![1] }));
    expect(trigger.status).toBe(403);
    const send = await POST(req({ tool: "campaign_test_send_plan", input: { envelopeJson: ENVELOPE } }));
    expect(send.status).toBe(403);
    expect(h.observed).toEqual(["objects_save"]);
  });

  const appendInput = (artifactId: string) => ({
    extension: "@cinatra-ai/blog-post-artifact", content: "# Next", declaredMime: "text/markdown", title: "Result",
    node_id: "persist_draft", artifactId, baseRepresentationRevisionId: "rep-1",
  });

  it("refuses an append to an artifact its run did not make (another member's), before anything is written", async () => {
    h.artifactWrittenOnlyByRun.mockResolvedValue(false);
    const res = await POST(req({ tool: "artifact_materialize", input: appendInput("art-other") }));
    expect(res.status).toBe(403);
    expect(await res.json()).toMatchObject({ code: "proposal_test_install_artifact_not_its_own" });
    expect(h.artifactWrittenOnlyByRun).toHaveBeenCalledWith({ orgId: "org-1", artifactId: "art-other", runId: "run-1" });
    expect(h.appendArtifactRevision).not.toHaveBeenCalled();
  });

  it("appends to an artifact its own run made", async () => {
    h.artifactWrittenOnlyByRun.mockResolvedValue(true);
    const res = await POST(req({ tool: "artifact_materialize", input: appendInput("art-own") }));
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ artifactId: "art-own", representationRevisionId: "rep-2", revision: 2 });
    expect(h.appendArtifactRevision).toHaveBeenCalledWith(expect.objectContaining({ artifactId: "art-own", runId: "run-1" }));
  });

  it("refuses an append when the artifact cannot be read", async () => {
    h.artifactWrittenOnlyByRun.mockRejectedValue(new Error("database unavailable"));
    const res = await POST(req({ tool: "artifact_materialize", input: appendInput("art-own") }));
    expect(res.status).toBe(403);
    expect(h.appendArtifactRevision).not.toHaveBeenCalled();
  });

  it("appends to another artifact as before in a run that is not a test install", async () => {
    h.runIsProposalTestInstall.mockResolvedValue(false);
    const res = await POST(req({ tool: "artifact_materialize", input: appendInput("art-other") }));
    expect(res.status).toBe(200);
    expect(h.artifactWrittenOnlyByRun).not.toHaveBeenCalled();
  });

  it("refuses when the run cannot be read", async () => {
    h.runIsProposalTestInstall.mockRejectedValue(new Error("database unavailable"));
    const res = await POST(req({ tool: "campaign_test_send_plan", input: { envelopeJson: ENVELOPE } }));
    expect(res.status).toBe(403);
    expect(h.observed).toEqual([]);
  });

  it("serves the same call on a run that is not a test install", async () => {
    h.runIsProposalTestInstall.mockResolvedValue(false);
    const res = await POST(req({ tool: "campaign_test_send_plan", input: { envelopeJson: ENVELOPE } }));
    expect(res.status).toBe(200);
    expect(h.observed).toEqual(["campaign_test_send_plan"]);
  });
});
