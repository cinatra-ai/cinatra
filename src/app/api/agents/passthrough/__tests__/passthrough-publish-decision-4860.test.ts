/**
 * cinatra#4860 step 1 — the deterministic passthrough road verifies the signed
 * publish decision of a call, as the model road does.
 *
 * The runtime signs the decision of a step's visit (`s3`) beside the call's
 * source-bound pair (`s2`), over the same values plus the decision id and the
 * `s2` signature, with the `s2` expiry. The road verifies it with the same
 * helper the model road uses (`verifyRunStepPublishDecision`):
 *
 *   - a valid pair puts the decision on the run's frame as
 *     `verifiedPublishDecisionId`, beside the verified executing source;
 *   - a forged, malformed or expired pair, one signed for another run or
 *     another step, and a pair sent without a source-bound pair are refused
 *     with 403 `publish_decision_invalid` before any tool runs;
 *   - a call the publish check let through under a released decision (a
 *     publishing step) must carry the verified pair of exactly that decision:
 *     without one it is refused with 403 `publish_decision_missing`, with
 *     another decision with 403 `publish_decision_invalid`;
 *   - a call that names no decision and is not a publishing step is served
 *     exactly as before.
 *
 * Drives the real route, the real run binding and the real signature checks;
 * the run store, the handler registry, the bridge-auth check, the actor builder
 * and the run-authority mint are test doubles (the seams of
 * passthrough-verified-step.test.ts).
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
// cinatra#6310: these runs are not the private test install of a proposal.
vi.mock("@/lib/extension-trust-config", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  runIsProposalTestInstall: async () => false,
}));
import { createHmac } from "node:crypto";

const h = vi.hoisted(() => ({
  readAgentRunById: vi.fn(),
  readAgentRunByContextId: vi.fn(),
  resolveLatestWayflowGateTaskId: vi.fn(async () => null as string | null),
  verifyRunExecutedSource: vi.fn(),
  mintRunWriteAuthorityForMcp: vi.fn(),
  /** The released decision the publish check claims for the call; null = the step does not publish. */
  claimedDecision: null as string | null,
  released: 0,
  policy: { source: "bound-source-under-test" },
  observed: [] as Array<{ tool: string; frame: unknown }>,
}));

vi.mock("server-only", () => ({}));
vi.mock("@cinatra-ai/agents", () => ({
  publishCallAllowed: async (
    _run: unknown,
    _step: unknown,
    hold: (release: () => Promise<void>, claim: { decisionId: string }) => void,
  ) => {
    if (h.claimedDecision !== null) {
      hold(async () => { h.released += 1; }, { decisionId: h.claimedDecision });
    }
    return true;
  },
  readAgentRunById: h.readAgentRunById,
  readAgentRunByContextId: h.readAgentRunByContextId,
}));
vi.mock("@cinatra-ai/agents/store", () => ({
  verifyRunExecutedSource: h.verifyRunExecutedSource,
  readTrustedOptionalStepToolLimit: () => ({ kind: "undeclared" }),
  readCurrentRunStepToolPolicy: async () => h.policy,
  assertRunStepToolAllowed: () => ({ kind: "undeclared" }),
}));
vi.mock("@/lib/org-write/run-authority-mint", () => ({
  mintRunWriteAuthorityForMcp: h.mintRunWriteAuthorityForMcp,
}));
vi.mock("@cinatra-ai/a2a", () => ({
  resolveLatestWayflowGateTaskId: h.resolveLatestWayflowGateTaskId,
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
vi.mock("@/lib/wayflow-bridge-auth", () => ({ isAuthorizedBridgeRequest: () => true }));
vi.mock("@/lib/authz/build-actor-context-from-run", () => ({
  buildActorContextFromRun: vi.fn(async () => ({
    principalType: "HumanUser",
    principalId: "user-1",
    organizationId: "org-1",
    platformRole: "member",
  })),
}));
// No tool of these cases states at its registration that it acts outward.
vi.mock("@/lib/extension-self-mcp", () => ({ readDeclaredStepOf: async () => null, readStatesOutward: async () => false }));
vi.mock("@/lib/extension-scoped-tools", () => ({ EXTENSION_SCOPED_TOOLS: new Set<string>() }));
vi.mock("@/lib/run-folder-tools", () => ({ RUN_FOLDER_TOOLS: new Set<string>() }));
vi.mock("@/lib/primitive-handlers", async () => {
  const { mcpRequestContextStorage } = await vi.importActual<
    typeof import("@cinatra-ai/mcp-server/request-context")
  >("@cinatra-ai/mcp-server/request-context");
  const handler = (tool: string) => async () => {
    h.observed.push({ tool, frame: mcpRequestContextStorage.getStore() });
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

const ATTEST_KEY = "step-attest-key-under-test";
const CTX = "ctx-run-1";
const NODE = "flow-step-node-1";
const ATTEMPT = "attempt-1";
const DECISION = "decision-2";
const RUN = { id: "run-1", orgId: "org-1", runBy: "user-1", templateId: "tpl-1", packageVersion: null, oboCeiling: null };
const RUN_SCOPED_TOOL = "agent_run_hitl_prompts_list";
const FRAMELESS_TOOL = "trigger_config_set";
const SOURCE = {
  sourceSha256: "b".repeat(64),
  executedSourceSha256: "c".repeat(64),
  declarationSourceSha256: "d".repeat(64),
};
const VERIFIED_SOURCE = Object.freeze({ contextId: CTX, stepId: NODE, executionAttemptId: ATTEMPT, ...SOURCE });
const AUTHORITY = Object.freeze({ authority: "run-authority-under-test" });
const INVALID = { error: "The publish decision of this call could not be verified.", code: "publish_decision_invalid" };
const MISSING = { error: "This publishing call carries no verified publish decision.", code: "publish_decision_missing" };
const SOURCE_REFUSED = { error: "Executing source could not be verified" };
const ATTEST_BEFORE = process.env.CINATRA_CONTEXT_ATTEST_KEY;

/** The runtime's source-bound pair (`s2`) over the step, its task's attempt and the executing source. */
function sourceHeaders(opts: { expiry?: number } = {}) {
  const expiry = opts.expiry ?? Math.floor(Date.now() / 1000) + 300;
  const { sourceSha256, executedSourceSha256, declarationSourceSha256 } = SOURCE;
  const sig = createHmac("sha256", ATTEST_KEY)
    .update(`s2\n${CTX}\n${NODE}\n${ATTEMPT}\n${sourceSha256}\n${executedSourceSha256}\n${declarationSourceSha256}\n${expiry}`)
    .digest("hex");
  return {
    "x-cinatra-step-node": NODE,
    "x-cinatra-execution-attempt": ATTEMPT,
    "x-cinatra-step-attestation": `s2:${expiry}:${sig}`,
    "x-cinatra-raw-source": sourceSha256,
    "x-cinatra-executed-source": executedSourceSha256,
    "x-cinatra-declaration-source": declarationSourceSha256,
  };
}

/** The runtime's publish decision pair (`s3`), signed beside `step` as the model road's tests sign it. */
function decisionHeaders(
  step: Record<string, string>,
  opts: { decision?: string; signed?: string; key?: string; ctx?: string; node?: string; expiry?: string } = {},
) {
  const [, stepExpiry, stepSig] = step["x-cinatra-step-attestation"]!.split(":");
  const expiry = opts.expiry ?? stepExpiry;
  const decision = opts.decision ?? DECISION;
  const { sourceSha256, executedSourceSha256, declarationSourceSha256 } = SOURCE;
  const sig = createHmac("sha256", opts.key ?? ATTEST_KEY)
    .update(`s3\n${opts.ctx ?? CTX}\n${opts.node ?? NODE}\n${ATTEMPT}\n${sourceSha256}\n${executedSourceSha256}\n` +
      `${declarationSourceSha256}\n${opts.signed ?? decision}\n${stepSig}\n${expiry}`)
    .digest("hex");
  return { "x-cinatra-publish-decision": decision, "x-cinatra-publish-decision-attestation": `s3:${expiry}:${sig}` };
}

function makeReq(tool: string, headers: Record<string, string>): Request {
  return new Request("http://localhost:3000/api/agents/passthrough", {
    method: "POST",
    headers: { "content-type": "application/json", "x-cinatra-a2a-context-id": CTX, ...headers },
    body: JSON.stringify({ tool, input: {}, agent_run_id: RUN.id }),
  });
}

beforeEach(() => {
  h.observed.length = 0;
  h.claimedDecision = null;
  h.released = 0;
  h.readAgentRunById.mockReset().mockResolvedValue(RUN);
  h.readAgentRunByContextId.mockReset().mockImplementation(async (ctx: string) => (ctx === CTX ? RUN : null));
  h.resolveLatestWayflowGateTaskId.mockReset().mockResolvedValue(null);
  h.verifyRunExecutedSource.mockReset().mockResolvedValue(VERIFIED_SOURCE);
  h.mintRunWriteAuthorityForMcp.mockReset().mockResolvedValue(AUTHORITY);
  process.env.CINATRA_CONTEXT_ATTEST_KEY = ATTEST_KEY;
});

afterEach(() => {
  if (ATTEST_BEFORE === undefined) delete process.env.CINATRA_CONTEXT_ATTEST_KEY;
  else process.env.CINATRA_CONTEXT_ATTEST_KEY = ATTEST_BEFORE;
});

describe("the passthrough road verifies the signed publish decision of a call", () => {
  it("a valid decision pair for the right run and step reaches the tool's frame", async () => {
    for (const claimed of [null, DECISION]) {
      h.observed.length = 0;
      h.claimedDecision = claimed;
      const step = sourceHeaders();
      const res = await POST(makeReq(RUN_SCOPED_TOOL, { ...step, ...decisionHeaders(step) }));
      expect(res.status, String(claimed)).toBe(200);
      expect(h.observed).toHaveLength(1);
      expect(h.observed[0]!.frame).toMatchObject({
        runId: RUN.id, verifiedStepId: NODE, verifiedExecutedSource: VERIFIED_SOURCE, verifiedPublishDecisionId: DECISION,
      });
    }
  });

  it("a frameless tool's call carries the verified decision on the run's frame too", async () => {
    const step = sourceHeaders();
    const res = await POST(makeReq(FRAMELESS_TOOL, { ...step, ...decisionHeaders(step) }));
    expect(res.status).toBe(200);
    expect(h.observed[0]!.frame).toMatchObject({ verifiedPublishDecisionId: DECISION });
  });

  it("a forged decision signature is refused before any tool runs", async () => {
    const step = sourceHeaders();
    for (const forged of [
      decisionHeaders(step, { key: "another-key-under-test" }),
      decisionHeaders(step, { decision: DECISION, signed: "decision-1" }),
      { ...decisionHeaders(step), "x-cinatra-publish-decision-attestation":
        `s3:${step["x-cinatra-step-attestation"]!.split(":")[1]}:${"e".repeat(64)}` },
    ]) {
      h.observed.length = 0;
      const res = await POST(makeReq(RUN_SCOPED_TOOL, { ...step, ...forged }));
      expect(res.status).toBe(403);
      expect(await res.json()).toEqual(INVALID);
      expect(h.observed).toHaveLength(0);
    }
  });

  it("a malformed decision header is refused before any tool runs", async () => {
    const step = sourceHeaders();
    const valid = decisionHeaders(step);
    const cases: Array<Record<string, string>> = [
      { "x-cinatra-publish-decision": DECISION },
      { "x-cinatra-publish-decision-attestation": valid["x-cinatra-publish-decision-attestation"] },
      { ...valid, "x-cinatra-publish-decision-attestation": "s3:not-a-number:abc" },
      { ...valid, "x-cinatra-publish-decision-attestation": valid["x-cinatra-publish-decision-attestation"].replace("s3:", "s2:") },
      { ...valid, "x-cinatra-publish-decision": "" },
    ];
    for (const malformed of cases) {
      h.observed.length = 0;
      const res = await POST(makeReq(RUN_SCOPED_TOOL, { ...step, ...malformed }));
      expect(res.status, JSON.stringify(malformed)).toBe(403);
      expect(await res.json()).toEqual(INVALID);
      expect(h.observed).toHaveLength(0);
    }
  });

  it("an expired decision pair beside a current source-bound pair is refused", async () => {
    const step = sourceHeaders();
    const expired = String(Math.floor(Date.now() / 1000) - 3600);
    const res = await POST(makeReq(RUN_SCOPED_TOOL, { ...step, ...decisionHeaders(step, { expiry: expired }) }));
    expect(res.status).toBe(403);
    expect(await res.json()).toEqual(INVALID);
    expect(h.observed).toHaveLength(0);
  });

  // red-first-pin: a call whose decision and source-bound pair have both expired is refused at the source check
  it("a call whose decision and source-bound pair have both expired is refused at the source check", async () => {
    const step = sourceHeaders({ expiry: Math.floor(Date.now() / 1000) - 3600 });
    const res = await POST(makeReq(RUN_SCOPED_TOOL, { ...step, ...decisionHeaders(step) }));
    expect(res.status).toBe(403);
    expect(await res.json()).toEqual(SOURCE_REFUSED);
    expect(h.observed).toHaveLength(0);
  });

  it("a decision pair signed for another run is refused", async () => {
    const step = sourceHeaders();
    const res = await POST(makeReq(RUN_SCOPED_TOOL, { ...step, ...decisionHeaders(step, { ctx: "ctx-run-2" }) }));
    expect(res.status).toBe(403);
    expect(await res.json()).toEqual(INVALID);
    expect(h.observed).toHaveLength(0);
  });

  it("a decision pair signed for another step is refused", async () => {
    const step = sourceHeaders();
    const res = await POST(makeReq(RUN_SCOPED_TOOL, { ...step, ...decisionHeaders(step, { node: "other-node" }) }));
    expect(res.status).toBe(403);
    expect(await res.json()).toEqual(INVALID);
    expect(h.observed).toHaveLength(0);
  });

  it("a decision pair sent without a source-bound pair is refused", async () => {
    const step = sourceHeaders();
    const res = await POST(makeReq(RUN_SCOPED_TOOL, decisionHeaders(step)));
    expect(res.status).toBe(403);
    expect(await res.json()).toEqual(INVALID);
    expect(h.observed).toHaveLength(0);
  });

  // red-first-pin: a call that names no decision and does not publish is served as before
  it("a call that names no decision and does not publish is served as before", async () => {
    const res = await POST(makeReq(RUN_SCOPED_TOOL, sourceHeaders()));
    expect(res.status).toBe(200);
    expect(h.observed).toHaveLength(1);
    expect(h.observed[0]!.frame).toEqual({ runId: RUN.id, verifiedRunScopeId: RUN.id, userId: RUN.runBy, orgId: RUN.orgId,
      verifiedStepId: NODE, verifiedExecutedSource: VERIFIED_SOURCE, orgWriteAuthority: AUTHORITY });
  });
});

describe("a publishing call on the passthrough road needs its verified decision", () => {
  it("a publishing step without a decision pair is refused before any tool runs, and its claim is released", async () => {
    h.claimedDecision = DECISION;
    const res = await POST(makeReq(RUN_SCOPED_TOOL, sourceHeaders()));
    expect(res.status).toBe(403);
    expect(await res.json()).toEqual(MISSING);
    expect(h.observed).toHaveLength(0);
    expect(h.released).toBe(1);
  });

  it("a publishing step whose verified decision is not the released one it claimed is refused", async () => {
    h.claimedDecision = "decision-3";
    const step = sourceHeaders();
    const res = await POST(makeReq(RUN_SCOPED_TOOL, { ...step, ...decisionHeaders(step) }));
    expect(res.status).toBe(403);
    expect(await res.json()).toEqual(INVALID);
    expect(h.observed).toHaveLength(0);
    expect(h.released).toBe(1);
  });
});
