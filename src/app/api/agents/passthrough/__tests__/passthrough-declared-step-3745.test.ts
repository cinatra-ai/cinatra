/**
 * cinatra#3745 — the passthrough route serves a tool by its registration's own `passthroughStep` declaration.
 * Real: the route, the signed proofs, the declaration reader, the MCP boundary and the outward checks. Doubles: the run
 * store (its flow and argument checks and its consumption included), the actor builder and the host's tool map, which
 * holds a made-up connector's registrations. The same road runs on a database in packages/agents
 * (passthrough-declared-step-3745.integration.test.ts).
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { createHmac } from "node:crypto";

const h = vi.hoisted(() => ({ recordOutcome: vi.fn(async () => undefined), onUse: undefined as (() => void) | undefined, claim: null as string | null, used: new Set<string>(), calls: [] as Array<{ tool: string; input: unknown }>, source: "", refusalData: {} as Record<string, unknown> }));

vi.mock("server-only", () => ({}));
vi.mock("@cinatra-ai/agents", () => ({
  publishCallAllowed: async (_run: unknown, _step: unknown, hold: (release: () => Promise<void>, claim: object) => void) => {
    if (h.claim !== null) hold(async () => undefined, { decisionId: h.claim });
    return true;
  },
  readAgentRunById: async (id: string) => ({ id, orgId: "org-1", runBy: "user-1", templateId: "tpl-1", packageVersion: null, oboCeiling: [{ tier: "organization", id: "org-1" }] }),
  readAgentTemplateById: async () => null,
  readAgentRunByContextId: async () => ({ id: "run-1", orgId: "org-1", runBy: "user-1", templateId: "tpl-1", packageVersion: null, oboCeiling: [{ tier: "organization", id: "org-1" }] }),
}));
vi.mock("@cinatra-ai/agents/store", async () => {
  class RunStepToolPolicyRefusal extends Error {
    constructor(readonly code: string) { super(code); this.name = "RunStepToolPolicyRefusal"; }
  }
  const listed = (source: string, step: string, name: string) => {
    if ((JSON.parse(source) as Record<string, string>)[step] !== name) throw new RunStepToolPolicyRefusal("passthrough_step_tool_not_listed");
  };
  return {
    RunStepToolPolicyRefusal,
    verifyRunExecutedSource: async (_run: string, _org: string, proof: object) => proof,
    readTrustedOptionalModelStep: () => false,
    readCurrentRunStepToolPolicy: async () => ({ source: h.source }),
    assertRunStepToolAllowed: () => ({ kind: "undeclared" }),
    assertPassthroughStepTool: listed,
    readReviewedStepArguments: async (i: { proof: { stepId: string }; toolName: string; sent: unknown }) => {
      listed(h.source, i.proof.stepId, i.toolName);
      return i.sent;
    },
    consumeRunActionDecision: async (i: { publishDecisionId: string; passthroughStep?: boolean; subject: unknown }) => {
      if (i.passthroughStep !== true) throw new RunStepToolPolicyRefusal("action_decision_step_undeclared");
      if (h.used.has(i.publishDecisionId)) throw new RunStepToolPolicyRefusal("action_person_decision_already_consumed");
      if (i.subject && i.publishDecisionId === "decision-after-retry") throw new RunStepToolPolicyRefusal("action_already_used_in_run");
      h.used.add(i.publishDecisionId);
      h.onUse?.();
      return { recordOutcome: h.recordOutcome };
    },
  };
});
vi.mock("@/lib/org-write/run-authority-mint", () => ({ mintRunWriteAuthorityForMcp: async () => ({ orgId: "org-1" }) }));
vi.mock("@cinatra-ai/a2a", () => ({ resolveLatestWayflowGateTaskId: async () => null }));
vi.mock("@cinatra-ai/mcp-server", async () => ({ mcpRequestContextStorage:
  (await vi.importActual<typeof import("@cinatra-ai/mcp-server/request-context")>("@cinatra-ai/mcp-server/request-context")).mcpRequestContextStorage }));
vi.mock("@cinatra-ai/llm/actor-context", () => ({ getActorContext: () => undefined, withActorContext: (_ctx: unknown, fn: () => unknown) => fn() }));
vi.mock("@/lib/wayflow-bridge-auth", () => ({ isAuthorizedBridgeRequest: () => true }));
vi.mock("@/lib/authz/audit", () => ({ logAuditEvent: vi.fn(async () => undefined) }));
vi.mock("@/lib/authz/build-actor-context-from-run", () => ({
  buildActorContextFromRun: async () => ({ principalType: "HumanUser", principalId: "user-1", organizationId: "org-1", platformRole: "member" }),
  resolveRunOwnerMembershipOrgRole: async () => "member",
}));
vi.mock("@/lib/extension-scoped-tools", () => ({ EXTENSION_SCOPED_TOOLS: new Set<string>() }));
vi.mock("@/lib/run-folder-tools", () => ({ RUN_FOLDER_TOOLS: new Set<string>() }));
vi.mock("@/lib/primitive-handlers", () => ({ collectAllPrimitiveHandlers: async () => ({}) }));
vi.mock("@/lib/mcp-server", () => ({
  buildHostSelfPrimitiveHandlers: async () => {
    const { buildReplayedExtensionToolConfig, createSelfPrimitiveRecordingServer, listExtensionMcpTools, registerExtensionMcpTool } =
      await import("@/lib/extension-mcp-registry");
    const { recordLoadedExtensionIdentity } = await import("@/lib/extension-capabilities-registry");
    const handlers = new Map() as Parameters<typeof createSelfPrimitiveRecordingServer>[0];
    const server = createSelfPrimitiveRecordingServer(handlers);
    const unreadable = Object.defineProperty({ passthroughStep: "read" }, "inputSchema", { get: () => { throw new Error("no"); } });
    for (const [name, config] of Object.entries({ example_read: { passthroughStep: "read" }, example_write: { passthroughStep: "publishing" },
      example_item: { passthroughStep: "publishing", outward: { subject: { artifactId: "itemId", representationRevisionId: "revisionId" } } },
      example_silent: {}, example_malformed: { passthroughStep: "Publishing" }, example_shape: { passthroughStep: "read", inputSchema: { a: 1 } },
      example_unreadable: unreadable, example_failing: { passthroughStep: "read" } })) {
      (server.registerTool as (...a: unknown[]) => unknown)(name, config, async (input: unknown) => {
        h.calls.push({ tool: name, input });
        const failure = { isError: true, content: [{ type: "text", text: "secret detail" }] };
        return name === "example_failing" ? failure : { structuredContent: { ok: true } };
      });
    }
    // A connector's own registration with its loaded identity, stamped as the host's replay stamps it: the step runs it through the pinned dispatch.
    const [packageName, name, version] = ["@example-org/mail-connector", "example_refusing", "1.0.0"];
    registerExtensionMcpTool(packageName, { name, passthroughStep: "publishing", handler: async (input: unknown) => {
      h.calls.push({ tool: name, input });
      return { isError: true, content: [{ type: "text", text: "secret detail" }], ...h.refusalData };
    } } as Parameters<typeof registerExtensionMcpTool>[1], { resolvedVersion: version,
      loadedIdentity: recordLoadedExtensionIdentity({ packageName, version, installId: "install-1", digest: "sha256:abc" }) });
    const tool = listExtensionMcpTools().find((t) => t.name === name)!;
    (server.registerTool as (...a: unknown[]) => unknown)(name, buildReplayedExtensionToolConfig(name, tool, {
      ownerPackage: packageName, resolvedVersion: version,
      dispatchTarget: { kind: "extension-default", packageName, version, name } }),
      async () => { throw new Error("the step runs the pinned registration, never this handler"); });
    return handlers;
  },
}));

import { POST } from "@/app/api/agents/passthrough/route";

const KEY = "step-attest-key-under-test";
const HASHES = ["a", "b", "c"].map((c) => c.repeat(64));
const INPUT = { site: "site-1", itemId: "item-1", revisionId: "rev-1" };

async function call(step: string, tool: string, decision?: string, signed = true) {
  const exp = Math.floor(Date.now() / 1000) + 300;
  const mac = (text: string) => createHmac("sha256", KEY).update(text).digest("hex");
  const proof = ["ctx-1", step, "attempt-1", ...HASHES].join("\n");
  const s2 = mac(`s2\n${proof}\n${exp}`);
  const res = await POST(new Request("http://localhost:3000/api/agents/passthrough", { method: "POST",
    body: JSON.stringify({ tool, input: INPUT, agent_run_id: "run-1" }),
    headers: { "content-type": "application/json", "x-cinatra-a2a-context-id": "ctx-1", "x-cinatra-step-node": step,
      ...(signed ? { "x-cinatra-step-attestation": `s2:${exp}:${s2}`, "x-cinatra-execution-attempt": "attempt-1",
        "x-cinatra-raw-source": HASHES[0]!, "x-cinatra-executed-source": HASHES[1]!, "x-cinatra-declaration-source": HASHES[2]! }
        : { "x-cinatra-step-attestation": `s1:${exp}:${mac(`s1\nctx-1\n${step}\n${exp}`)}` }),
      ...(decision ? { "x-cinatra-publish-decision": decision,
        "x-cinatra-publish-decision-attestation": `s3:${exp}:${mac(`s3\n${proof}\n${decision}\n${s2}\n${exp}`)}` } : {}) } }));
  return { status: res.status, body: (await res.json()) as Record<string, unknown> };
}

beforeEach(() => {
  vi.stubEnv("CINATRA_CONTEXT_ATTEST_KEY", KEY);
  h.claim = null;
  h.refusalData = {};
  h.recordOutcome.mockClear();
  h.onUse = undefined;
  h.used.clear();
  h.calls.length = 0;
  h.source = JSON.stringify(Object.fromEntries(["read", "write", "item", "silent", "malformed", "shape", "unreadable", "failing", "refusing"].map((n) => [n, `example_${n}`])));
});

describe("a connector's tool declared for a flow step", () => {
  it("serves a \"read\" tool to the step that calls it, and refuses another step and a call without a source proof", async () => {
    expect((await call("read", "example_read")).status).toBe(200);
    expect(h.calls).toEqual([{ tool: "example_read", input: INPUT }]);
    expect(h.used.size).toBe(0);
    expect(await call("silent", "example_read")).toEqual({ status: 403, body: { code: "passthrough_step_tool_not_listed",
      error: "This step of the agent's flow does not call this tool." } });
    expect((await call("read", "example_read", undefined, false)).body.code).toBe("passthrough_step_unverified");
    expect(h.calls).toHaveLength(1);
  });

  it("serves a \"publishing\" tool once under a release, and refuses it without one", async () => {
    expect((await call("write", "example_write")).body.code).toBe("passthrough_step_not_publishing");
    h.claim = "decision-1";
    expect((await call("write", "example_write", "decision-1")).status).toBe(200);
    expect((await call("write", "example_write", "decision-1")).body.code).toBe("action_person_decision_already_consumed");
    expect(h.calls).toEqual([{ tool: "example_write", input: INPUT }]);
    expect([...h.used]).toEqual(["decision-1"]);
  });

  // cinatra#7272
  it("tells the step that the item was already sent before the retry, with the refusal's code", async () => {
    h.claim = "decision-after-retry";
    expect(await call("item", "example_item", h.claim)).toEqual({ status: 403, body: { code: "action_already_used_in_run",
      error: "This item was already sent, or sending it was tried, earlier in this run. It is settled. Do not call again for this item. It can be sent in a new run." } });
    expect(h.calls).toEqual([]);
  });

  it("records a connector's tool that was gone before its handler ran, and nothing when the handler ran and answered", async () => {
    h.claim = "decision-1";
    expect((await call("refusing", "example_refusing", h.claim)).status).toBe(500);
    expect(h.calls).toHaveLength(1);
    expect(h.recordOutcome).not.toHaveBeenCalled();

    const registry = await import("@/lib/extension-mcp-registry");
    const gone = vi.spyOn(registry, "listExtensionMcpTools");
    h.onUse = () => gone.mockReturnValue([]);
    h.claim = "decision-2";
    expect((await call("refusing", "example_refusing", h.claim)).status).toBe(500);
    gone.mockRestore();
    expect(h.calls).toHaveLength(1);
    expect(h.recordOutcome).toHaveBeenCalledOnce();
  });

  it("refuses a schema that cannot be asked or read, and fails a step whose tool tells a failure in words, without its text", async () => {
    for (const name of ["shape", "unreadable"]) {
      expect((await call(name, `example_${name}`)).body.code, name).toBe("passthrough_step_arguments_invalid");
    }
    expect(h.calls).toEqual([]);
    const failed = await call("failing", "example_failing");
    expect(failed.status).toBe(500);
    expect(JSON.stringify(failed.body)).not.toContain("secret detail");
  });

  it.each<[string, Record<string, unknown>]>([
    ["words alone", {}],
    ["words and data", { structuredContent: { code: "refused" } }],
    ["words and data that is sent as an empty object", { structuredContent: new Map([["code", "refused"]]) }],
    ["words and a date as its data", { structuredContent: new Date(0) }],
  ])(
    "fails a publishing step whose connector tool answers with an error of %s, and the release stays used", async (_name, data) => {
    h.claim = "decision-1";
    h.refusalData = data;
    const refused = await call("refusing", "example_refusing", "decision-1");
    expect(refused.status).toBe(500);
    expect(h.calls).toEqual([{ tool: "example_refusing", input: INPUT }]);
    expect(JSON.stringify(refused.body)).not.toContain("secret detail");
    expect([...h.used]).toEqual(["decision-1"]);
  });

  // red-first-pin: a tool that declares nothing, or a malformed value, keeps the allowlist answer
  it("a tool that declares nothing, or a malformed value, keeps the allowlist answer", async () => {
    for (const name of ["silent", "malformed"]) {
      const answer = await call(name, `example_${name}`);
      expect(answer.status).toBe(403);
      expect(answer.body.error).toContain("is not on the deterministic-passthrough allowlist");
    }
    expect(h.calls).toEqual([]);
  });
});
