/**
 * cinatra#5196 — on the deterministic passthrough road, a sending call made under a released publish decision uses
 * that decision up once, with the model road's own consumption.
 *
 *   - a sending tool whose handler is marked as using its release itself gets the use as the frame's
 *     `spendPublishRelease`, and uses it right before it sends, after its own replay of a finished submission and its own
 *     checks: an identical repeat of a finished submission is answered from its record, a call the handler refuses
 *     leaves the release unused, and a second sending call with a new gate submission is refused (403, the
 *     consumption's fixed code) and sends nothing;
 *   - the release of every other sending call is used up by the route before its tool runs;
 *   - a tool that fails after the use leaves it used; a refused use, or a failing store, sends nothing;
 *   - a call that does not send, and a sending call that no publishing step governs (no claim), use nothing;
 *   - every tool on the passthrough allow list is an inventory row, and those are read against the host's registration pass
 *     (src/lib/authz/__tests__/send-tools-carry-recorded-decision.test.ts).
 *
 * Drives the real route, the real request-frame checks of the guarded outward action, the real handler mark, with the
 * statements of its two sending tools as fixtures; the run store (its consumption
 * included), the handler registry (a fake send that keeps this order: replay, checks, use of the release, send), the bridge-auth check, the actor builder and the
 * run-authority mint are test doubles, as in passthrough-publish-decision-4860.test.ts. The consumption's own rule (one
 * use of a decision, one winner, a refusal that writes nothing) is the store's, tested with the store.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createHmac } from "node:crypto";

const recordOutcome = vi.hoisted(() => vi.fn());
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
    /** Holds a consumption until the test lets it go (by the consumption's number). */
    consumeGate: null as null | ((n: number) => Promise<void>),
    /** The order of the steps the route and the fake send took. */
    steps: [] as string[],
    /** The fake send's record per gate submission (its ledger). */
    finished: new Map<string, unknown>(),
    sends: [] as Array<{ submission: unknown; input: unknown }>,
    /** The fake send refuses the next call before it uses its release (a changed plan, the send limit). */
    refuseNext: null as string | null,
    failNextSend: false,
    /** Whether the registry's send handler carries the mark. */
    markSend: true,
    missingHandler: false,
    /** Whether reading the tools' registrations fails. */
    registrationsFail: false,
    observed: [] as string[],
    /** cinatra#6322: the author run's proposal filer, as the route hands it the call. */
    filed: [] as Array<Record<string, unknown>>,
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
  fileAuthorRunProposal: async (input: Record<string, unknown>) => {
    h.filed.push(input);
    return { ok: true, result: { requestId: "req-1", status: "proposed", packageName: "@example-org/x-agent" } };
  },
}));
vi.mock("@cinatra-ai/agents/store", () => ({
  RunStepToolPolicyRefusal: h.RunStepToolPolicyRefusal,
  verifyRunExecutedSource: h.verifyRunExecutedSource,
  readTrustedOptionalStepToolLimit: () => ({ kind: "undeclared" }),
  readCurrentRunStepToolPolicy: async () => h.policy,
  assertRunStepToolAllowed: () => ({ kind: "declared" }),
  // The store's consumption as the guarded action calls it: one use of a decision, a refusal that uses nothing.
  consumeRunActionDecision: async (input: Record<string, unknown>) => {
    h.consumed.push(input);
    h.steps.push("consume");
    if (h.consumeGate) await h.consumeGate(h.consumed.length);
    const mode = h.consumeMode;
    if (mode === "fail") throw new Error("connection refused under test");
    if (typeof mode === "object") throw new h.RunStepToolPolicyRefusal(mode.refuse);
    const key = `publish_decision:${String(input.publishDecisionId)}`;
    if (h.used.has(key)) throw new h.RunStepToolPolicyRefusal("action_person_decision_already_consumed");
    h.used.add(key);
    return { recordOutcome, consumptionKey: key, decisionId: input.publishDecisionId, decidedBy: "user-1", stepId: "flow-step-node-1",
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
  const context = await vi.importActual<typeof import("@cinatra-ai/mcp-server/request-context")>(
    "@cinatra-ai/mcp-server/request-context",
  );
  // A sending tool in the real handler's order: the record of a finished submission, its own checks, the use of the
  // release (when the frame carries one), then the send. Like the real handler it answers its failures as data.
  const send = async (request: { input: unknown }) => {
    h.observed.push("send");
    const store = context.mcpRequestContextStorage.getStore();
    const submission = String(store?.verifiedSubmissionId);
    if (h.finished.has(submission)) return h.finished.get(submission);
    if (h.refuseNext !== null) {
      const reason = h.refuseNext;
      h.refuseNext = null;
      return { ok: false, reason };
    }
    try {
      // As the real send: on a use refused as already made, it offers the record of this same submission.
      if (store?.spendPublishRelease) await store.spendPublishRelease({ answeredFromRecord: async () => h.finished.has(submission) });
    } catch (err) {
      if (h.finished.has(submission)) return h.finished.get(submission);
      return { error: `Test delivery send failed: ${(err as Error).message}` };
    }
    h.steps.push("send");
    if (h.failNextSend) {
      h.failNextSend = false;
      throw new Error("the mail transport failed under test");
    }
    h.sends.push({ submission, input: request.input });
    const answer = { ok: true, seq: h.sends.length };
    h.finished.set(submission, answer);
    return answer;
  };
  // The real mark (read before the fix, when the module has none, as an unmarked handler).
  const mark = (context as { markUsesPublishReleaseItself?: <T>(fn: T) => T }).markUsesPublishReleaseItself;
  const marked = typeof mark === "function" ? mark((request: { input: unknown }) => send(request)) : send;
  const unmarked = (request: { input: unknown }) => send(request);
  return {
    collectAllPrimitiveHandlers: async () => h.missingHandler ? {} : ({
      agent_run_hitl_prompts_exclude: h.markSend ? marked : unmarked,
      // cinatra#6322: the registered propose handler, unmarked. The route never calls it for this tool.
      agent_creation_request_propose: async () => {
        h.observed.push("agent_creation_request_propose");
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

// What the registrations of the two sending tools of these cases state; the route reads the registration (cinatra#6473).
vi.mock("@/lib/extension-self-mcp", () => ({
  readDeclaredStepOf: async () => null,
  readStatesOutward: async (tool: string) => {
    if (h.registrationsFail) throw new Error("the registration pass failed under test");
    return tool === "agent_run_hitl_prompts_exclude" || tool === "agent_creation_request_propose";
  },
}));

import { POST } from "@/app/api/agents/passthrough/route";

const ATTEST_KEY = "step-attest-key-under-test";
const CTX = "ctx-run-1";
const NODE = "flow-step-node-1";
const ATTEMPT = "attempt-1";
const DECISION = "decision-2";
const RUN = { id: "run-1", orgId: "org-1", runBy: "user-1", templateId: "tpl-1", packageVersion: null, oboCeiling: null };
// The fixture's sending tool: an admitted run-scoped tool whose registration is made to state that it acts outward (the mock above).
// No real tool on this road uses its release itself today; the route's generic road for one stays held here.
const SEND = "agent_run_hitl_prompts_exclude";
const PROPOSE = "agent_creation_request_propose";
const NOT_SENDING = "trigger_config_set";
const PLAN = JSON.stringify({ campaignId: "campaign-1", recipientEmail: "tester@example.test", drafts: [] });
const SOURCE = { sourceSha256: "b".repeat(64), executedSourceSha256: "c".repeat(64), declarationSourceSha256: "d".repeat(64) };
const VERIFIED_SOURCE = Object.freeze({ contextId: CTX, stepId: NODE, executionAttemptId: ATTEMPT, ...SOURCE });
const AUTHORITY = Object.freeze({ authority: "run-authority-under-test" });
const ATTEST_BEFORE = process.env.CINATRA_CONTEXT_ATTEST_KEY;
const REFUSED = (code: string) => ({ error: expect.any(String), code });
const USED = `publish_decision:${DECISION}`;

/** The runtime's source-bound pair (`s2`) and the publish decision pair (`s3`) of the call. */
let signed = 0;
function signedHeaders(): Record<string, string> {
  // Each call signs its own pair (its own expiry), as the runtime does for each call it makes.
  signed += 1;
  const expiry = Math.floor(Date.now() / 1000) + 300 + signed;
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
  // Read once per sending call, in the order the calls reach it, so two concurrent calls keep their own submissions.
  if (tool === SEND) h.resolveLatestWayflowGateTaskId.mockResolvedValueOnce(submission);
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
  h.consumeGate = null;
  h.steps.length = 0;
  h.finished.clear();
  h.sends.length = 0;
  h.refuseNext = null;
  h.failNextSend = false;
  h.markSend = true;
  h.missingHandler = false;
  h.registrationsFail = false;
  h.observed.length = 0;
  h.filed.length = 0;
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
  it.each([
    { markSend: false, fail: false, status: 200 },
    { markSend: true, fail: true, status: 500 },
  ])("leaves the outcome empty after handler dispatch (status $status)", async ({ markSend, fail, status }) => {
    recordOutcome.mockClear();
    h.markSend = markSend;
    h.failNextSend = fail;
    expect((await call(SEND, "gate-task-1")).status).toBe(status);
    expect(recordOutcome).not.toHaveBeenCalled();
  });

  it("records the route's missing handler refusal after consumption", async () => {
    recordOutcome.mockClear();
    h.missingHandler = true;
    expect((await call(SEND, "gate-task-1")).status).toBe(404);
    expect(h.consumed).toHaveLength(1);
    expect(recordOutcome.mock.calls).toEqual([[]]);
    expect(h.sends).toHaveLength(0);
  });

  it("reports an earlier release even when the handler catches the refusal", async () => {
    h.consumeMode = { refuse: "action_already_used_in_run" };
    const response = await call(SEND, "gate-task-1");
    expect(response.status).toBe(403);
    expect(await response.json()).toEqual({ code: "action_already_used_in_run",
      error: "This item was already sent or tried without an answer in this run. It is settled. Do not call again for this item." });
    expect(h.sends).toHaveLength(0);
  });

  it("refuses a second sending call under one released decision that comes with a new gate submission", async () => {
    const first = await call(SEND, "gate-task-1");
    expect(first.status).toBe(200);
    const second = await call(SEND, "gate-task-2");
    expect(second.status).toBe(403);
    expect(await second.json()).toEqual(REFUSED("action_person_decision_already_consumed"));
    expect(h.sends).toEqual([{ submission: "gate-task-1", input: { planJson: PLAN } }]);
    expect(h.released).toBe(2);
  });

  it("answers a repeat of a finished submission from its record, sending nothing", async () => {
    const first = await call(SEND, "gate-task-1");
    expect(first.status).toBe(200);
    const recorded = await first.json();
    const again = await call(SEND, "gate-task-1");
    expect(again.status).toBe(200);
    expect(await again.json()).toEqual(recorded);
    expect(h.sends).toHaveLength(1);
  });

  it("uses the release right before the send, once, after the handler's own replay and checks", async () => {
    expect((await call(SEND, "gate-task-1")).status).toBe(200);
    expect(h.steps).toEqual(["consume", "send"]);
    expect((await call(SEND, "gate-task-1")).status).toBe(200);
    expect(h.consumed).toHaveLength(1);
  });

  it("leaves the release unused when the handler refuses the call, and a following correct call sends once", async () => {
    for (const reason of ["plan_not_approved", "send_limit_reached"]) {
      h.refuseNext = reason;
      const refused = await call(SEND, `gate-task-${reason}`);
      expect(refused.status, reason).toBe(200);
      expect(await refused.json()).toEqual({ ok: false, reason });
    }
    expect(h.consumed).toHaveLength(0);
    expect(h.used.size).toBe(0);
    expect((await call(SEND, "gate-task-3")).status).toBe(200);
    expect(h.consumed).toHaveLength(1);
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

  it("leaves the release used when the tool fails after its use, and refuses the next call", async () => {
    h.failNextSend = true;
    const failed = await call(SEND, "gate-task-1");
    expect(failed.status).toBe(500);
    expect(h.used.has(USED)).toBe(true);
    const retry = await call(SEND, "gate-task-2");
    expect(retry.status).toBe(403);
    expect(await retry.json()).toEqual(REFUSED("action_person_decision_already_consumed"));
    expect(h.sends).toHaveLength(0);
  });

  it("sends nothing when the use of the release is refused, and answers the refusal's code", async () => {
    for (const code of ["action_person_decision_not_affirmative", "action_release_on_earlier_reviews"]) {
      h.consumeMode = { refuse: code };
      const res = await call(SEND, `gate-task-${code}`);
      expect(res.status, code).toBe(403);
      expect(await res.json()).toEqual(REFUSED(code));
    }
    expect(h.sends).toHaveLength(0);
    expect(h.used.size).toBe(0);
  });

  it("refuses, sending nothing, when the consumption's store fails", async () => {
    h.consumeMode = "fail";
    const res = await call(SEND, "gate-task-1");
    expect(res.status).toBe(403);
    expect(await res.json()).toEqual(REFUSED("action_person_decision_unavailable"));
    expect(h.sends).toHaveLength(0);
  });

  it("two concurrent first calls under one release: one sends, the other is refused", async () => {
    // The first call waits inside its use of the release until the second call reaches its own use: both are in
    // flight at the store at once, and the store's rule decides.
    let arrived!: () => void;
    const secondArrived = new Promise<void>((resolve) => { arrived = resolve; });
    h.consumeGate = async (n) => { if (n === 1) await secondArrived; else arrived(); };
    const first = call(SEND, "gate-task-1");
    await vi.waitFor(() => expect(h.consumed).toHaveLength(1));
    const answers = await Promise.all([first, call(SEND, "gate-task-2")]);
    const bodies = await Promise.all(answers.map(async (res) => ({ status: res.status, body: await res.json() })));
    expect(bodies.map((a) => a.status).sort()).toEqual([200, 403]);
    expect(bodies.find((a) => a.status === 403)!.body).toEqual(REFUSED("action_person_decision_already_consumed"));
    expect(h.sends).toHaveLength(1);
    expect(h.consumed).toHaveLength(2);
  });

  // Two identical calls of one gate submission at once: the one whose use is refused as already made is answered from
  // that submission's record (its twin's send), never refused; one mail goes out.
  it("two identical calls of one submission at once: one sends, the other gets that submission's answer", async () => {
    // The first call's use waits until its twin has used the release and sent; it is then refused as already made.
    h.consumeGate = async (n) => { if (n === 1) await vi.waitFor(() => expect(h.sends).toHaveLength(1)); };
    const first = call(SEND, "gate-task-1");
    await vi.waitFor(() => expect(h.consumed).toHaveLength(1));
    const answers = await Promise.all([first, call(SEND, "gate-task-1")]);
    const bodies = await Promise.all(answers.map(async (res) => ({ status: res.status, body: await res.json() })));
    expect(h.consumed.length === 2).toBe(true);
    expect(bodies.map((a) => a.status)).toEqual([200, 200]);
    expect(bodies[0]!.body).toEqual(bodies[1]!.body);
    expect(h.sends).toHaveLength(1);
  });

  it("uses the release of a sending tool whose handler does not use it itself before the tool runs", async () => {
    h.markSend = false;
    expect((await call(SEND, "gate-task-1")).status).toBe(200);
    expect(h.steps).toEqual(["consume", "send"]);
    const second = await call(SEND, "gate-task-2");
    expect(second.status).toBe(403);
    expect(await second.json()).toEqual(REFUSED("action_person_decision_already_consumed"));
    expect(h.observed).toEqual(["send"]);
  });

  it("a call that does not send under the claimed decision uses nothing", async () => {
    expect((await call(NOT_SENDING, "gate-task-1", {})).status).toBe(200);
    expect((await call(NOT_SENDING, "gate-task-1", {})).status).toBe(200);
    expect(h.consumed).toHaveLength(0);
    expect(h.observed).toEqual([NOT_SENDING, NOT_SENDING]);
  });

  it("a sending call that no publishing step governs is served as before", async () => {
    h.claimedDecision = null;
    const res = await call(SEND, "gate-task-1", {});
    expect(res.status).toBe(200);
    expect(h.consumed).toHaveLength(0);
    expect(h.sends).toHaveLength(1);
  });

  // Which of these names really state that they act outward is read from the host's registration pass in
  // src/lib/authz/__tests__/send-tools-carry-recorded-decision.test.ts, over these rows of the inventory.
  it("the route's own allow list (its two spread tool sets are mocked empty here) is in the inventory rows the outward reading of this road goes over", async () => {
    const res = await call("not_a_passthrough_tool", "gate-task-1", {});
    expect(res.status).toBe(403);
    const { error } = (await res.json()) as { error: string };
    const allowed = error.slice(error.indexOf("Allowed: ") + "Allowed: ".length).replace(/\.$/, "").split(", ");
    expect(allowed).toContain(NOT_SENDING);
    const { default: inventory } = await import("@/lib/authz/__generated__/inventory.json");
    const rows = new Set((inventory as { primitives: Array<{ primitiveName: string; road?: string }> }).primitives.filter((p) => p.road === "passthrough").map((p) => p.primitiveName));
    expect(allowed.filter((name) => !rows.has(name))).toEqual([]);
  });

  // red-first-expect: expected 200 to be greater than or equal to 500
  it("cinatra#6473: under a publishing step's release, a call whose registration cannot be read runs nothing and leaves the release unused", async () => {
    h.registrationsFail = true;
    const res = await call(SEND, "gate-task-1");
    expect(res.status).toBeGreaterThanOrEqual(500);
    expect(h.consumed).toHaveLength(0);
    expect(h.observed).toEqual([]);
    expect(h.sends).toHaveLength(0);
  });

  it("cinatra#6322: the author run's proposal files nothing when no publishing step governs the call", async () => {
    h.claimedDecision = null;
    const res = await call(PROPOSE, "gate-task-1", { draft: "{}" });
    expect(res.status).toBe(403);
    expect(await res.json()).toMatchObject({ code: "proposal_needs_a_released_decision" });
    expect(h.consumed).toHaveLength(0);
    expect(h.filed).toHaveLength(0);
  });
});
