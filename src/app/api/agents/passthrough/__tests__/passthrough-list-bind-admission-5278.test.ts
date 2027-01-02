/**
 * cinatra#5278 — the passthrough admits `list_bind` under the same checks as
 * every other scoped tool, the object read among them.
 *
 * Drives the real route, the real run binding, the real argument preparation
 * (verified executing source and the step's declared tools) and the real list
 * of scoped names; only the dispatch of the scoped tool is a test double, so
 * this suite reads what reaches it and what does not. The dispatch's own reads
 * (run, actor, lineage) are pinned in
 * src/lib/__tests__/extension-scoped-tools-list-bind-5278.test.ts.
 */
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createHmac } from "node:crypto";

const h = vi.hoisted(() => {
  class RunStepToolPolicyRefusal extends Error {
    constructor(readonly code: string) { super(code); this.name = "RunStepToolPolicyRefusal"; }
  }
  return {
    RunStepToolPolicyRefusal,
    authorized: true,
    readAgentRunById: vi.fn(),
    readAgentRunByContextId: vi.fn(),
    verifyRunExecutedSource: vi.fn(),
    assertRunStepToolAllowed: vi.fn(),
    scoped: vi.fn(),
  };
});

vi.mock("server-only", () => ({}));
vi.mock("@cinatra-ai/agents", () => ({
  publishCallAllowed: async () => true,
  readAgentRunById: h.readAgentRunById,
  readAgentRunByContextId: h.readAgentRunByContextId,
}));
vi.mock("@cinatra-ai/agents/store", () => ({
  verifyRunExecutedSource: h.verifyRunExecutedSource,
  readTrustedOptionalModelStep: () => false,
  readCurrentRunStepToolPolicy: async () => ({ source: "bound-source-under-test" }),
  assertRunStepToolAllowed: h.assertRunStepToolAllowed,
  RunStepToolPolicyRefusal: h.RunStepToolPolicyRefusal,
  readRunDecisionItemsUsed: async () => [],
}));
vi.mock("@/lib/org-write/run-authority-mint", () => ({
  mintRunWriteAuthorityForMcp: vi.fn(async () => Object.freeze({ authority: "run-authority-under-test" })),
}));
vi.mock("@cinatra-ai/a2a", () => ({
  resolveLatestWayflowGateTaskId: vi.fn(async () => null),
}));
vi.mock("@cinatra-ai/mcp-server", async () => {
  const actual = await vi.importActual<typeof import("@cinatra-ai/mcp-server/request-context")>(
    "@cinatra-ai/mcp-server/request-context",
  );
  return { mcpRequestContextStorage: actual.mcpRequestContextStorage };
});
vi.mock("@cinatra-ai/llm/actor-context", () => ({
  withActorContext: (_ctx: unknown, fn: () => unknown) => fn(),
}));
vi.mock("@/lib/wayflow-bridge-auth", () => ({
  isAuthorizedBridgeRequest: () => h.authorized,
}));
vi.mock("@/lib/authz/build-actor-context-from-run", () => ({
  buildActorContextFromRun: vi.fn(async () => ({
    principalType: "HumanUser",
    principalId: "user-1",
    organizationId: "org-1",
    platformRole: "member",
  })),
  resolveRunOwnerMembershipOrgRole: vi.fn(async () => undefined),
}));
// The real list of scoped names; only the dispatch is replaced.
vi.mock("@/lib/extension-scoped-tools", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/extension-scoped-tools")>()),
  dispatchExtensionScopedTool: (...args: unknown[]) => h.scoped(...args),
}));
vi.mock("@/lib/run-folder-tools", () => ({ RUN_FOLDER_TOOLS: new Set<string>() }));
vi.mock("@/lib/primitive-handlers", () => ({ collectAllPrimitiveHandlers: async () => ({}) }));

import { POST } from "@/app/api/agents/passthrough/route";

const ATTEST_KEY = "step-attest-key-under-test";
const CTX = "ctx-run-1";
const NODE = "bind-step-node";
const RUN = {
  id: "run-1",
  orgId: "org-1",
  runBy: "user-1",
  templateId: "tpl-1",
  packageVersion: null,
  oboCeiling: [{ tier: "team", id: "team-a" }, { tier: "organization", id: "org-1" }],
};
const SOURCE = {
  sourceSha256: "b".repeat(64),
  executedSourceSha256: "c".repeat(64),
  declarationSourceSha256: "d".repeat(64),
};
const VERIFIED_SOURCE = Object.freeze({ contextId: CTX, stepId: NODE, executionAttemptId: "attempt-1", ...SOURCE });
const SENTENCE = "The run's tool call was refused.";
const INPUT = {
  member: { objectId: "obj-a", path: "rows" },
  authority: { objectId: "obj-b", path: "rows" },
  memberKey: "ref",
  authorityKey: "id",
  fields: { slot: "slot" },
};
const ATTEST_BEFORE = process.env.CINATRA_CONTEXT_ATTEST_KEY;

function sourceHeaders(): Record<string, string> {
  const expiry = Math.floor(Date.now() / 1000) + 300;
  const attempt = VERIFIED_SOURCE.executionAttemptId;
  const sig = createHmac("sha256", ATTEST_KEY)
    .update(`s2\n${CTX}\n${NODE}\n${attempt}\n${SOURCE.sourceSha256}\n${SOURCE.executedSourceSha256}\n${SOURCE.declarationSourceSha256}\n${expiry}`)
    .digest("hex");
  return {
    "x-cinatra-step-node": NODE,
    "x-cinatra-execution-attempt": attempt,
    "x-cinatra-step-attestation": `s2:${expiry}:${sig}`,
    "x-cinatra-raw-source": SOURCE.sourceSha256,
    "x-cinatra-executed-source": SOURCE.executedSourceSha256,
    "x-cinatra-declaration-source": SOURCE.declarationSourceSha256,
  };
}

function makeReq(headers: Record<string, string>, opts: { contextId?: string; runId?: string } = {}): Request {
  return new Request("http://localhost:3000/api/agents/passthrough", {
    method: "POST",
    headers: { "content-type": "application/json", "x-cinatra-a2a-context-id": opts.contextId ?? CTX, ...headers },
    body: JSON.stringify({ tool: "list_bind", input: INPUT, agent_run_id: opts.runId ?? RUN.id }),
  });
}

beforeEach(() => {
  h.authorized = true;
  h.scoped.mockReset().mockResolvedValue({ ok: true, result: { members: [{ ref: "k-1", slot: "a" }] } });
  h.readAgentRunById.mockReset().mockImplementation(async (id: string) => (id === RUN.id ? RUN : null));
  h.readAgentRunByContextId.mockReset().mockImplementation(async (ctx: string) => (ctx === CTX ? RUN : null));
  h.verifyRunExecutedSource.mockReset().mockResolvedValue(VERIFIED_SOURCE);
  h.assertRunStepToolAllowed.mockReset().mockReturnValue({ kind: "declared" });
  process.env.CINATRA_CONTEXT_ATTEST_KEY = ATTEST_KEY;
});

afterEach(() => {
  if (ATTEST_BEFORE === undefined) delete process.env.CINATRA_CONTEXT_ATTEST_KEY;
  else process.env.CINATRA_CONTEXT_ATTEST_KEY = ATTEST_BEFORE;
});

describe("cinatra#5278 — list_bind on the passthrough", () => {
  it("is admitted and dispatched under the PROVEN run and its step", async () => {
    const res = await POST(makeReq(sourceHeaders()));
    expect(res.status).toBe(200);
    // cinatra#6459: the step's tool list is not read when the call is prepared.
    expect(h.assertRunStepToolAllowed).not.toHaveBeenCalled();
    expect(h.scoped).toHaveBeenCalledTimes(1);
    const call = h.scoped.mock.calls[0]![0] as { tool: string; input: unknown; run: Record<string, unknown> };
    expect(call.tool).toBe("list_bind");
    expect(call.input).toEqual(INPUT);
    expect(call.run).toMatchObject({ id: RUN.id, orgId: RUN.orgId, runBy: RUN.runBy, verifiedStepId: NODE });
  });

  it("hands on the place of the run with its person", async () => {
    await POST(makeReq(sourceHeaders()));
    expect(h.scoped.mock.calls.map(([call]) => (call as { actor: unknown }).actor)).toEqual([
      expect.objectContaining({ principalId: "user-1", oboCeiling: RUN.oboCeiling }),
    ]);
  });

  it("is refused for a run without a valid stored scope, before any dispatch (cinatra#7659)", async () => {
    h.readAgentRunById.mockResolvedValue({ ...RUN, oboCeiling: null });
    const res = await POST(makeReq(sourceHeaders()));
    expect(res.status).toBe(403);
    expect(await res.json()).toMatchObject({ code: "run_scope_missing" });
    expect(h.scoped).not.toHaveBeenCalled();
  });

  it("is refused for a caller without the bridge token, before any dispatch", async () => {
    h.authorized = false;
    const res = await POST(makeReq(sourceHeaders()));
    expect(res.status).toBe(401);
    expect(h.scoped).not.toHaveBeenCalled();
  });

  it("is refused when the body names a run that is not the run executing the call", async () => {
    const res = await POST(makeReq(sourceHeaders(), { runId: "run-other" }));
    expect(res.status).toBe(403);
    expect(h.scoped).not.toHaveBeenCalled();
  });

  it("is refused without a verified executing source", async () => {
    const res = await POST(makeReq({}));
    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({ error: SENTENCE, code: "action_executed_source_missing_or_stale" });
    expect(h.scoped).not.toHaveBeenCalled();
  });

  it("is dispatched for a step whose tool list does not name it: the list is not read (cinatra#6459)", async () => {
    h.assertRunStepToolAllowed.mockImplementation(() => {
      throw new h.RunStepToolPolicyRefusal("step_tool_not_declared");
    });
    const res = await POST(makeReq(sourceHeaders()));
    expect(res.status).toBe(200);
    expect(h.scoped).toHaveBeenCalledTimes(1);
  });

  it("answers a refused binding with its sentence and no partial result", async () => {
    h.scoped.mockResolvedValue({ ok: false, status: 403, error: 'list_bind: members 1 and 2 have the same key "k-1"' });
    const res = await POST(makeReq(sourceHeaders()));
    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({ error: 'list_bind: members 1 and 2 have the same key "k-1"' });
  });
});

// Leave the module registry as this file found it.
afterAll(() => {
  vi.doUnmock("server-only");
  vi.doUnmock("@cinatra-ai/agents");
  vi.doUnmock("@cinatra-ai/agents/store");
  vi.doUnmock("@/lib/org-write/run-authority-mint");
  vi.doUnmock("@cinatra-ai/a2a");
  vi.doUnmock("@cinatra-ai/mcp-server");
  vi.doUnmock("@cinatra-ai/llm/actor-context");
  vi.doUnmock("@/lib/wayflow-bridge-auth");
  vi.doUnmock("@/lib/authz/build-actor-context-from-run");
  vi.doUnmock("@/lib/extension-scoped-tools");
  vi.doUnmock("@/lib/run-folder-tools");
  vi.doUnmock("@/lib/primitive-handlers");
  vi.resetModules();
});
