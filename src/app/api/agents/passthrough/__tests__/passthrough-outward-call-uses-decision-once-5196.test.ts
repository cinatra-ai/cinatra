/**
 * cinatra#5196 — on the deterministic passthrough road, a sending call made under a released publish decision uses
 * that decision up once, with the model road's own consumption, before the tool runs.
 *
 *   - the first sending call under the released decision is served and uses the decision up (the whole decision, as
 *     the host built-in that owns the tool, with no item);
 *   - a second sending call under that decision is refused (403, the consumption's fixed code) and sends nothing,
 *     whether it repeats the first call's gate submission or comes with a new one;
 *   - the decision is used up before the tool runs: a tool that fails afterwards leaves it used;
 *   - a refused consumption, or one whose store fails, runs no tool;
 *   - a call that does not send, and a sending call that no publishing step governs (no claim), use nothing.
 *
 * Drives the real route, the real request-frame checks of the guarded outward action and the real outward tool set;
 * the run store (its consumption included), the handler registry, the bridge-auth check, the actor builder and the
 * run-authority mint are test doubles, as in passthrough-publish-decision-4860.test.ts. The consumption's own rule
 * (one use of a decision, a refusal that writes nothing) is the store's, tested with the store.
 */
// red-first-expect: expected 200 to be 403
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createHmac } from "node:crypto";

const h = vi.hoisted(() => {
  class RunStepToolPolicyRefusal extends Error {
    constructor(readonly code: string) { super(code); this.name = "RunStepToolPolicyRefusal"; }
  }
  return {
    RunStepToolPolicyRefusal,
    readAgentRunById: vi.fn(),
    readAgentRunByContextId: vi.fn(),
    resolveLatestWayflowGateTaskId: vi.fn(async () => null as string | null),
    verifyRunExecutedSource: vi.fn(),
    mintRunWriteAuthorityForMcp: vi.fn(),
    /** The released decision the publish check claims for the call; null = no publishing step governs it. */
    claimedDecision: null as string | null,
    released: 0,
    policy: { source: "bound-source-under-test" },
    /** The decisions used up, by consumption key. */
    used: new Set<string>(),
    /** How the next consumptions answer: as the store does, refused with a code, or a store failure. */
    consumeMode: "store" as "store" | { refuse: string } | "fail",
    consumed: [] as Array<Record<string, unknown>>,
    sends: [] as Array<{ submission: unknown; input: unknown }>,
    failNextSend: false,
    observed: [] as string[],
  };
});

vi.mock("server-only", () => ({}));
vi.mock("@cinatra-ai/agents", () => ({
  publishCallAllowed: async (
    _run: unknown,
    _step: unknown,
    hold: (release: () => Promise<void>, claim: { decisionId: string }) => void,
  ) => {
    if (h.claimedDecision !== null) hold(async () => { h.released += 1; }, { decisionId: h.claimedDecision });
    return true;
  },
  readAgentRunById: h.readAgentRunById,
  readAgentRunByContextId: h.readAgentRunByContextId,
}));
vi.mock("@cinatra-ai/agents/store", () => ({
  RunStepToolPolicyRefusal: h.RunStepToolPolicyRefusal,
  verifyRunExecutedSource: h.verifyRunExecutedSource,
  readCurrentRunStepToolPolicy: async () => h.policy,
  assertRunStepToolAllowed: () => ({ kind: "declared" }),
  // The store's consumption as the guarded action calls it: one use of a decision, a refusal that uses nothing.
  consumeRunActionDecision: async (input: Record<string, unknown>) => {
    h.consumed.push(input);
    const mode = h.consumeMode;
    if (mode === "fail") throw new Error("connection refused under test");
    if (typeof mode === "object") throw new h.RunStepToolPolicyRefusal(mode.refuse);
    const key = `publish_decision:${String(input.publishDecisionId)}`;
    if (h.used.has(key)) throw new h.RunStepToolPolicyRefusal("action_person_decision_already_consumed");
    h.used.add(key);
    return { consumptionKey: key, decisionId: input.publishDecisionId, decidedBy: "user-1", stepId: "flow-step-node-1",
      decisionNodeId: "flow-step-node-1", action: input.action };
  },
}));
vi.mock("@/lib/org-write/run-authority-mint", () => ({ mintRunWriteAuthorityForMcp: h.mintRunWriteAuthorityForMcp }));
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
vi.mock("@/lib/primitive-handlers", async () => {
  const { mcpRequestContextStorage } = await vi.importActual<
    typeof import("@cinatra-ai/mcp-server/request-context")
  >("@cinatra-ai/mcp-server/request-context");
  return {
    collectAllPrimitiveHandlers: async () => ({
      // A sending tool: each call that reaches it sends once.
      email_test_delivery_run_send: async (request: { input: unknown }) => {
        h.observed.push("email_test_delivery_run_send");
        if (h.failNextSend) {
          h.failNextSend = false;
          throw new Error("the mail transport failed under test");
        }
        h.sends.push({ submission: mcpRequestContextStorage.getStore()?.verifiedSubmissionId, input: request.input });
        return { ok: true };
      },
      // A call that does not send.
      trigger_config_set: async () => {
        h.observed.push("trigger_config_set");
        return { ok: true };
      },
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
const SEND = "email_test_delivery_run_send";
const NOT_SENDING = "trigger_config_set";
const PLAN = JSON.stringify({ campaignId: "campaign-1", recipientEmail: "tester@example.test", drafts: [] });
const SOURCE = { sourceSha256: "b".repeat(64), executedSourceSha256: "c".repeat(64), declarationSourceSha256: "d".repeat(64) };
const VERIFIED_SOURCE = Object.freeze({ contextId: CTX, stepId: NODE, executionAttemptId: ATTEMPT, ...SOURCE });
const AUTHORITY = Object.freeze({ authority: "run-authority-under-test" });
const ATTEST_BEFORE = process.env.CINATRA_CONTEXT_ATTEST_KEY;
const REFUSED = (code: string) => ({ error: expect.any(String), code });

/** The runtime's source-bound pair (`s2`) and the publish decision pair (`s3`) of the call. */
function signedHeaders(): Record<string, string> {
  const expiry = Math.floor(Date.now() / 1000) + 300;
  const { sourceSha256, executedSourceSha256, declarationSourceSha256 } = SOURCE;
  const stepSig = createHmac("sha256", ATTEST_KEY)
    .update(`s2\n${CTX}\n${NODE}\n${ATTEMPT}\n${sourceSha256}\n${executedSourceSha256}\n${declarationSourceSha256}\n${expiry}`)
    .digest("hex");
  const decisionSig = createHmac("sha256", ATTEST_KEY)
    .update(`s3\n${CTX}\n${NODE}\n${ATTEMPT}\n${sourceSha256}\n${executedSourceSha256}\n${declarationSourceSha256}\n` +
      `${DECISION}\n${stepSig}\n${expiry}`)
    .digest("hex");
  return {
    "x-cinatra-step-node": NODE,
    "x-cinatra-execution-attempt": ATTEMPT,
    "x-cinatra-step-attestation": `s2:${expiry}:${stepSig}`,
    "x-cinatra-raw-source": sourceSha256,
    "x-cinatra-executed-source": executedSourceSha256,
    "x-cinatra-declaration-source": declarationSourceSha256,
    "x-cinatra-publish-decision": DECISION,
    "x-cinatra-publish-decision-attestation": `s3:${expiry}:${decisionSig}`,
  };
}

/** One call of `tool` as the run's gate submission `submission`. */
async function call(tool: string, submission: string, input: Record<string, unknown> = { planJson: PLAN }) {
  h.resolveLatestWayflowGateTaskId.mockResolvedValue(submission);
  return POST(new Request("http://localhost:3000/api/agents/passthrough", {
    method: "POST",
    headers: { "content-type": "application/json", "x-cinatra-a2a-context-id": CTX, ...signedHeaders() },
    body: JSON.stringify({ tool, input, agent_run_id: RUN.id }),
  }));
}

beforeEach(() => {
  h.claimedDecision = DECISION;
  h.released = 0;
  h.used.clear();
  h.consumeMode = "store";
  h.consumed.length = 0;
  h.sends.length = 0;
  h.failNextSend = false;
  h.observed.length = 0;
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

describe("a sending call on the passthrough uses up its released decision once", () => {
  it("refuses a second sending call under one released decision that comes with a new gate submission", async () => {
    const first = await call(SEND, "gate-task-1");
    expect(first.status).toBe(200);
    const second = await call(SEND, "gate-task-2");
    expect(second.status).toBe(403);
    expect(await second.json()).toEqual(REFUSED("action_person_decision_already_consumed"));
    expect(h.sends).toEqual([{ submission: "gate-task-1", input: { pinnedPlanJson: PLAN } }]);
    expect(h.released).toBe(2);
  });

  it("refuses an identical second sending call, which sends nothing", async () => {
    expect((await call(SEND, "gate-task-1")).status).toBe(200);
    const again = await call(SEND, "gate-task-1");
    expect(again.status).toBe(403);
    expect(await again.json()).toEqual(REFUSED("action_person_decision_already_consumed"));
    expect(h.sends).toHaveLength(1);
  });

  it("uses the whole decision the call carries, as the host built-in that owns the tool, with no item", async () => {
    expect((await call(SEND, "gate-task-1")).status).toBe(200);
    expect(h.consumed).toHaveLength(1);
    const used = h.consumed[0]!;
    expect(used).toMatchObject({ orgId: RUN.orgId, runId: RUN.id, authority: AUTHORITY, publishDecisionId: DECISION,
      subject: null, proof: VERIFIED_SOURCE,
      action: { toolName: SEND, packageName: "@cinatra-ai/host", installId: "host-builtin", digest: "host-builtin" } });
    expect(used).not.toHaveProperty("perItem");
  });

  it("uses the decision up before the tool runs: a tool that then fails leaves it used", async () => {
    h.failNextSend = true;
    const failed = await call(SEND, "gate-task-1");
    expect(failed.status).toBe(500);
    expect(h.used.has(`publish_decision:${DECISION}`)).toBe(true);
    const retry = await call(SEND, "gate-task-2");
    expect(retry.status).toBe(403);
    expect(await retry.json()).toEqual(REFUSED("action_person_decision_already_consumed"));
    expect(h.sends).toHaveLength(0);
  });

  it("runs no tool when the consumption refuses, and passes its code on", async () => {
    for (const code of ["action_person_decision_not_affirmative", "action_release_on_earlier_reviews"]) {
      h.consumeMode = { refuse: code };
      const res = await call(SEND, "gate-task-1");
      expect(res.status, code).toBe(403);
      expect(await res.json()).toEqual(REFUSED(code));
    }
    expect(h.observed).toHaveLength(0);
    expect(h.used.size).toBe(0);
  });

  it("refuses, running no tool, when the consumption's store fails", async () => {
    h.consumeMode = "fail";
    const res = await call(SEND, "gate-task-1");
    expect(res.status).toBe(403);
    expect(await res.json()).toEqual(REFUSED("action_person_decision_unavailable"));
    expect(h.observed).toHaveLength(0);
  });

  // red-first-pin: a call that does not send under the claimed decision uses nothing
  it("a call that does not send under the claimed decision uses nothing", async () => {
    expect((await call(NOT_SENDING, "gate-task-1", {})).status).toBe(200);
    expect((await call(NOT_SENDING, "gate-task-1", {})).status).toBe(200);
    expect(h.consumed).toHaveLength(0);
    expect(h.observed).toEqual([NOT_SENDING, NOT_SENDING]);
  });

  // red-first-pin: a sending call that no publishing step governs is served as before
  it("a sending call that no publishing step governs is served as before", async () => {
    h.claimedDecision = null;
    const res = await call(SEND, "gate-task-1", {});
    expect(res.status).toBe(200);
    expect(h.consumed).toHaveLength(0);
    expect(h.sends).toHaveLength(1);
  });
});
