/**
 * cinatra#3745 — the passthrough road answers a refused run tool call with a
 * fixed 403 body.
 *
 * Three refusal classes end a run's tool call before or inside its tool: the
 * outward-action refusal (no current verified executing source, or a later
 * decision rule), the action-check refusal (arguments the host will not copy:
 * too deep, too many nodes) and the step-tool policy refusal (a tool the step
 * does not declare). Each is answered 403 with one fixed sentence and the
 * refusal's code; the body carries nothing else. Every other error keeps the
 * road's 500 answer unchanged: the fixed failure sentence (cinatra#4223), and
 * for an error with the zod marker, a refusal class included, the answer built
 * from its issues (cinatra#4465).
 *
 * Drives the real route, the real run binding and the real argument
 * preparation; the run store, the handler registry, the bridge-auth check,
 * the actor builder and the run-authority mint are test doubles.
 */
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
// cinatra#6310: these runs are not the private test install of a proposal.
vi.mock("@/lib/extension-trust-config", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  runIsProposalTestInstall: async () => false,
}));
import { createHmac } from "node:crypto";

const h = vi.hoisted(() => {
  class RunStepToolPolicyRefusal extends Error {
    constructor(readonly code: string) { super(code); this.name = "RunStepToolPolicyRefusal"; }
  }
  return {
    RunStepToolPolicyRefusal,
    readAgentRunById: vi.fn(),
    readAgentRunByContextId: vi.fn(),
    verifyRunExecutedSource: vi.fn(),
    isRunExecutedSourceCurrent: vi.fn(),
    assertRunStepToolAllowed: vi.fn(),
    toolError: null as unknown,
    scoped: vi.fn(),
    observed: [] as string[],
  };
});

vi.mock("server-only", () => ({}));
vi.mock("@cinatra-ai/agents", () => ({
  publishCallAllowed: async () => true, // cinatra#4150: no publish decision holds this run
  readAgentRunById: h.readAgentRunById,
  readAgentRunByContextId: h.readAgentRunByContextId,
}));
vi.mock("@cinatra-ai/agents/store", () => ({
  verifyRunExecutedSource: h.verifyRunExecutedSource,
  isRunExecutedSourceCurrent: h.isRunExecutedSourceCurrent,
  readRunStepToolPolicy: async () => ({ source: "bound-source-under-test" }),
  // cinatra#3745: the one read that proves the source current and returns the
  // step's bound policy; it answers as the currency check above does.
  readTrustedOptionalModelStep: () => false,
  readCurrentRunStepToolPolicy: async (...args: unknown[]) => {
    if (!(await h.isRunExecutedSourceCurrent(...(args as [])))) throw new Error("step_tool_run_source_inactive");
    return { source: "bound-source-under-test" };
  },
  assertRunStepToolAllowed: h.assertRunStepToolAllowed,
  RunStepToolPolicyRefusal: h.RunStepToolPolicyRefusal,
}));
// cinatra#3745: the route refuses a verified source whose mint returns no
// authority (the proof is no longer current) before any tool runs, so the
// double mints one, as the sibling route suite does.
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
  isAuthorizedBridgeRequest: () => true,
}));
vi.mock("@/lib/authz/build-actor-context-from-run", () => ({
  buildActorContextFromRun: vi.fn(async () => ({
    principalType: "HumanUser",
    principalId: "user-1",
    organizationId: "org-1",
    platformRole: "member",
  })),
}));
vi.mock("@/lib/extension-scoped-tools", () => ({
  EXTENSION_SCOPED_TOOLS: new Set<string>(["extension_tool"]),
  dispatchExtensionScopedTool: (...args: unknown[]) => h.scoped(...args),
}));
vi.mock("@/lib/run-folder-tools", () => ({ RUN_FOLDER_TOOLS: new Set<string>() }));
vi.mock("@/lib/primitive-handlers", () => {
  const handler = (tool: string) => async () => {
    h.observed.push(tool);
    if (h.toolError) throw h.toolError;
    return { ok: true };
  };
  return {
    collectAllPrimitiveHandlers: async () => ({
      agent_run_hitl_prompts_list: handler("agent_run_hitl_prompts_list"),
      trigger_config_set: handler("trigger_config_set"),
    }),
  };
});

import { POST } from "@/app/api/agents/passthrough/route";
import { ArtifactActionCheckRefusal, OutwardActionRefusal } from "@/lib/extension-host-context";
import { PASSTHROUGH_SCHEMA_ERROR, PASSTHROUGH_UNEXPECTED_ERROR, carriesZodMarker } from "@/lib/passthrough-refusal";

const ATTEST_KEY = "step-attest-key-under-test";
const CTX = "ctx-run-1";
const NODE = "flow-step-node-1";
const RUN = {
  id: "run-1",
  orgId: "org-1",
  runBy: "user-1",
  templateId: "tpl-1",
  packageVersion: null,
  oboCeiling: null,
};
const RUN_SCOPED_TOOL = "agent_run_hitl_prompts_list";
const FRAMELESS_TOOL = "trigger_config_set";
const SOURCE = {
  sourceSha256: "b".repeat(64),
  executedSourceSha256: "c".repeat(64),
  declarationSourceSha256: "d".repeat(64),
};
const VERIFIED_SOURCE = Object.freeze({ contextId: CTX, stepId: NODE, executionAttemptId: "attempt-1", ...SOURCE });
const SENTENCE = "The run's tool call was refused.";
const ATTEST_BEFORE = process.env.CINATRA_CONTEXT_ATTEST_KEY;

/** The source-bound pair the runtime signs over the step, its task's attempt and the executing source. */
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

function makeReq(tool: string, headers: Record<string, string>, input: unknown = {}): Request {
  return new Request("http://localhost:3000/api/agents/passthrough", {
    method: "POST",
    headers: { "content-type": "application/json", "x-cinatra-a2a-context-id": CTX, ...headers },
    body: JSON.stringify({ tool, input, agent_run_id: RUN.id }),
  });
}

/** An input nested `depth` objects deep. */
function nested(depth: number): Record<string, unknown> {
  let v: Record<string, unknown> = { leaf: true };
  for (let i = 0; i < depth; i++) v = { child: v };
  return v;
}

beforeEach(() => {
  h.observed.length = 0;
  h.toolError = null;
  h.scoped.mockReset();
  h.readAgentRunById.mockReset().mockResolvedValue(RUN);
  h.readAgentRunByContextId.mockReset().mockImplementation(async (ctx: string) => (ctx === CTX ? RUN : null));
  h.verifyRunExecutedSource.mockReset().mockResolvedValue(VERIFIED_SOURCE);
  h.isRunExecutedSourceCurrent.mockReset().mockResolvedValue(true);
  h.assertRunStepToolAllowed.mockReset().mockReturnValue({ kind: "undeclared" });
  process.env.CINATRA_CONTEXT_ATTEST_KEY = ATTEST_KEY;
});

afterEach(() => {
  if (ATTEST_BEFORE === undefined) delete process.env.CINATRA_CONTEXT_ATTEST_KEY;
  else process.env.CINATRA_CONTEXT_ATTEST_KEY = ATTEST_BEFORE;
});

describe("a refused run tool call is answered 403 with a fixed body", () => {
  // (m1)
  it("a call without a verified executing source", async () => {
    for (const tool of [RUN_SCOPED_TOOL, FRAMELESS_TOOL]) {
      h.observed.length = 0;
      const res = await POST(makeReq(tool, {}));
      expect(res.status).toBe(403);
      expect(await res.json()).toEqual({ error: SENTENCE, code: "action_executed_source_missing_or_stale" });
      expect(h.observed).toHaveLength(0);
    }
  });

  // (m2) cinatra#6459: a tool that the step's tool list does not name is no refusal any more; the list is not read.
  it("a tool the step's tool list does not name is served, not refused", async () => {
    h.assertRunStepToolAllowed.mockImplementation(() => {
      throw new h.RunStepToolPolicyRefusal("step_tool_not_declared");
    });
    const res = await POST(makeReq(RUN_SCOPED_TOOL, sourceHeaders()));
    expect(res.status).toBe(200);
    expect(h.observed).toHaveLength(1);
    expect(h.assertRunStepToolAllowed).not.toHaveBeenCalled();
  });

  // (m3)
  it("arguments deeper than 32 levels or with more than 10,000 nodes", async () => {
    for (const input of [nested(40), { items: Array.from({ length: 10001 }, (_, i) => i) }]) {
      h.observed.length = 0;
      const res = await POST(makeReq(RUN_SCOPED_TOOL, sourceHeaders(), input));
      expect(res.status).toBe(403);
      expect(await res.json()).toEqual({ error: SENTENCE, code: "action_json_limit" });
      expect(h.observed).toHaveLength(0);
    }
  });

  // (m4)
  it("a refusal that the tool itself raises", async () => {
    for (const error of [
      new OutwardActionRefusal("outward_effect_requires_recorded_decision"),
      new ArtifactActionCheckRefusal("action_not_covered_by_pins"),
      new h.RunStepToolPolicyRefusal("optional_step_only_reads"),
    ]) {
      h.toolError = error;
      const res = await POST(makeReq(FRAMELESS_TOOL, sourceHeaders()));
      expect(res.status).toBe(403);
      expect(await res.json()).toEqual({ error: SENTENCE, code: error.code });
    }
  });

  // (m6)
  it("an extension-scoped tool's refused outcome keeps its code", async () => {
    h.scoped.mockResolvedValue({ ok: false, status: 403, error: SENTENCE, code: "step_tool_not_declared" });
    const res = await POST(makeReq("extension_tool", sourceHeaders(), { name: "fixture_tool", input: {} }));
    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({ error: SENTENCE, code: "step_tool_not_declared" });
  });
});

describe("every other error keeps the generic answer", () => {
  // (m5)
  it("a tool error of another class is answered 500 with the fixed failure sentence, never its message", async () => {
    const lookalike = Object.assign(new Error("lookalike failure"), { name: "OutwardActionRefusal", code: "x" });
    for (const error of [new Error("tool failed: detail"), lookalike]) {
      h.toolError = error;
      const res = await POST(makeReq(FRAMELESS_TOOL, sourceHeaders()));
      expect(res.status).toBe(500);
      expect(await res.json()).toEqual({ error: PASSTHROUGH_UNEXPECTED_ERROR });
    }
  });

  // (m7)
  it("a refusal that carries the zod marker is answered from its issues, as any marked error (cinatra#4465)", async () => {
    const marked = Object.assign(new OutwardActionRefusal("outward_effect_requires_recorded_decision"), {
      _zod: { traits: new Set(["$ZodError"]) },
      issues: [{ path: ["name"], code: "invalid_type", expected: "string" }],
    });
    h.toolError = marked;
    const res = await POST(makeReq(FRAMELESS_TOOL, sourceHeaders()));
    expect(res.status).toBe(500);
    expect(await res.json()).toEqual({ error: `${PASSTHROUGH_SCHEMA_ERROR}: name: invalid_type, expected string` });
  });

  // (m8)
  it("a refusal whose zod marker cannot be read is answered 500 with the fixed failure sentence", async () => {
    // A traits value that is not a native Set: the native membership read throws.
    h.toolError = Object.assign(new ArtifactActionCheckRefusal("action_not_covered_by_pins"), { _zod: { traits: {} } });
    const res = await POST(makeReq(FRAMELESS_TOOL, sourceHeaders()));
    expect(res.status).toBe(500);
    expect(await res.json()).toEqual({ error: PASSTHROUGH_UNEXPECTED_ERROR });
  });

  // (m9)
  it("M3 a callable refusal that carries the zod marker is answered from its issues, as any marked error", async () => {
    // A function whose prototype is the refusal's: an Error by instanceof, of type "function".
    const callable = Object.setPrototypeOf(function refused() {}, OutwardActionRefusal.prototype) as unknown as Error;
    Object.defineProperty(callable, "name", { value: "OutwardActionRefusal" });
    Object.assign(callable, {
      code: "outward_effect_requires_recorded_decision",
      _zod: { traits: new Set(["$ZodError"]) },
      issues: [{ path: ["name"], code: "invalid_type", expected: "string" }],
    });
    expect(callable instanceof OutwardActionRefusal).toBe(true);
    h.toolError = callable;
    const res = await POST(makeReq(FRAMELESS_TOOL, sourceHeaders()));
    expect(res.status).toBe(500);
    expect(await res.json()).toEqual({ error: `${PASSTHROUGH_SCHEMA_ERROR}: name: invalid_type, expected string` });
  });

  // (m10)
  it("M3 a refusal whose marker read throws is answered 500 with the fixed failure sentence", async () => {
    const throwing = new OutwardActionRefusal("outward_effect_requires_recorded_decision");
    Object.defineProperty(throwing, "_zod", { get() { throw new Error("marker read failed: detail"); } });
    h.toolError = throwing;
    const res = await POST(makeReq(FRAMELESS_TOOL, sourceHeaders()));
    expect(res.status).toBe(500);
    expect(await res.json()).toEqual({ error: PASSTHROUGH_UNEXPECTED_ERROR });
  });
});

describe("the zod marker is read for every value the caller-facing answer reads it for", () => {
  const marked = <T extends object>(value: T): T =>
    Object.assign(value, { _zod: { traits: new Set(["ZodError"]) }, issues: [] });

  it("M3 a callable Error with the marker carries it; a marked value that is no Error does not", () => {
    const callable = Object.setPrototypeOf(function refused() {}, Error.prototype) as object;
    expect(carriesZodMarker(marked(callable))).toBe(true);
    expect(carriesZodMarker(marked(new Error("x")))).toBe(true);
    expect(carriesZodMarker(marked({}))).toBe(false);
    expect(carriesZodMarker(marked(function plain() {}))).toBe(false);
    expect(carriesZodMarker(new Error("x"))).toBe(false);
    expect(carriesZodMarker(null)).toBe(false);
  });

  it("M3 a read that throws, a revoked Proxy included, answers true (the fixed sentence answers it)", () => {
    const { proxy, revoke } = Proxy.revocable(new Error("x"), {});
    revoke();
    expect(carriesZodMarker(proxy)).toBe(true);
    const throwing = new Error("x");
    Object.defineProperty(throwing, "_zod", { get() { throw new Error("read failed"); } });
    expect(carriesZodMarker(throwing)).toBe(true);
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
