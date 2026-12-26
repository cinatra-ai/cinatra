/**
 * cinatra#6472, cinatra#6322 — the author agent's proposal is filed without a publish card, and only with what the
 * run's own model step answered.
 *
 * The flow is the author agent's shape: a model step answers `draft`, the filing step posts it to the passthrough, and no
 * step declares a publishing key. The model bridge's record of the answer is written by the real recorder.
 *
 * Real: the route, the signed proofs, the argument check, its refusals and the outward frame checks. Doubles: the run
 * store (with a one-claim set for the run's claim), the answer record's store, the actor builder and the proposal checker
 * and filer of packages/agents. The claim's own rule runs on a real database in
 * packages/agents/src/__tests__/author-proposal-once-per-run-6472.integration.test.ts.
 *
 *   pnpm exec vitest run --config vitest.config.ts src/app/api/agents/passthrough/__tests__/passthrough-author-proposal-6322.test.ts
 */
// red-first-expect: openFiledAnswer is not a function
import { beforeEach, describe, expect, it, vi } from "vitest";
import { createHmac } from "node:crypto";

import { openFiledAnswer, rememberFiledAnswer } from "../../../../../../packages/agents/src/run-action-decision-consumption";

const TOOL = "agent_creation_request_propose";
const PASSTHROUGH = "{{CINATRA_BASE_URL}}/api/agents/passthrough";
const ref = (id: string) => ({ $component_ref: id });
const edge = (from: string, output: string, to: string, input: string) => ({ component_type: "DataFlowEdge",
  name: `${from}-${to}-${input}`, source_node: ref(from), source_output: output, destination_node: ref(to), destination_input: input });
const filing = (id: string, input: unknown) => ({ component_type: "ApiNode", id, name: id, url: PASSTHROUGH, http_method: "POST",
  data: { tool: TOOL, input, agent_run_id: "{{ agent_run_id }}" } });
const COMPONENTS: Record<string, object> = {
  start: { component_type: "StartNode", id: "start", name: "Inputs" },
  author: { component_type: "ApiNode", id: "author", name: "Author", url: "{{CINATRA_BASE_URL}}/api/llm-bridge", data: {} },
  propose: filing("propose", { draft: "{{ draft }}" }),
  from_text: filing("from_text", { draft: "{{ draft }}" }),
  from_input: filing("from_input", { draft: "{{ draft }}" }),
  fixed_text: filing("fixed_text", { draft: "a {{ draft }}" }),
  other_tool: { component_type: "ApiNode", id: "other_tool", name: "other", url: PASSTHROUGH, data: { tool: "trigger_config_set", input: {} } },
  end: { component_type: "EndNode", id: "end", name: "End" },
};
const FLOW = JSON.stringify({ agentspec_version: "26.1.0", component_type: "Flow", id: "author-flow", name: "Author",
  start_node: ref("start"), nodes: Object.keys(COMPONENTS).map(ref), $referenced_components: COMPONENTS,
  data_flow_connections: [edge("start", "spec", "author", "spec"), edge("author", "draft", "propose", "draft"),
    edge("author", "text", "from_text", "draft"),
    edge("author", "draft", "fixed_text", "draft"), edge("start", "spec", "from_input", "draft")] });
const draftOf = (name: string) => JSON.stringify({ package: { name }, oas: { id: "x" }, skills: [] });
const DRAFT = draftOf("@example-org/summary-agent");

const h = vi.hoisted(() => ({
  answers: new Map<string, Map<string, string>>(),
  answersDown: false,
  claimed: new Set<string>(),
  owner: "user-1",
  filed: [] as Array<Record<string, unknown>>,
  generic: 0,
  check: { ok: true } as { ok: true } | { ok: false; status: number; code: string; error: string },
  outcome: null as null | Record<string, unknown> | Error,
}));

vi.mock("server-only", () => ({}));
vi.mock("@cinatra-ai/a2a", () => ({
  resolveLatestWayflowGateTaskId: async () => null,
  openModelStepAnswer: async (run: string, attempt: string, step: string) => {
    h.answers.set(`${run}/${attempt}/${step}`, new Map());
    return "invocation";
  },
  rememberModelStepAnswer: async (run: string, attempt: string, step: string, _invocation: string, digests: Record<string, string>) => {
    h.answers.set(`${run}/${attempt}/${step}`, new Map(Object.entries(digests)));
  },
  readModelStepAnswer: async (run: string, attempt: string, step: string) => {
    if (h.answersDown) throw new Error("the record store is down under test");
    return h.answers.get(`${run}/${attempt}/${step}`) ?? null;
  },
}));
vi.mock("@cinatra-ai/agents", () => ({
  // No step of this flow declares a publishing key: the check answers true and claims nothing.
  publishCallAllowed: async () => true,
  readAgentRunById: async (id: string) => ({ id, orgId: "org-1", runBy: h.owner, templateId: "tpl-author", packageVersion: null, oboCeiling: null }),
  readAgentRunByContextId: async (ctx: string) => ({ id: ctx.replace("ctx", "run"), orgId: "org-1", runBy: h.owner, templateId: "tpl-author", packageVersion: null, oboCeiling: null }),
  checkAuthorRunProposal: async () => (h.check.ok ? { ok: true, draft: {} } : h.check),
  fileAuthorRunProposal: async (input: Record<string, unknown>) => {
    h.filed.push(input);
    if (h.outcome instanceof Error) throw h.outcome;
    return h.outcome ?? { ok: true, result: { requestId: "req-1", status: "proposed", packageName: "@example-org/summary-agent" } };
  },
}));
vi.mock("@cinatra-ai/agents/store", async () => {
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
    assertPassthroughStepTool: real.assertPassthroughStepTool,
    assertFiledAnswerArguments: real.assertFiledAnswerArguments,
    claimRunCallOnce: async (i: { runId: string }) => {
      if (h.claimed.has(i.runId)) throw new RunStepToolPolicyRefusal("run_call_already_made");
      h.claimed.add(i.runId);
      return `claim-of-${i.runId}`;
    },
    returnRunCallOnce: async (i: { runId: string; claimId: string }) => {
      if (i.claimId === `claim-of-${i.runId}`) h.claimed.delete(i.runId);
    },
  };
});
vi.mock("@/lib/org-write/run-authority-mint", () => ({ mintRunWriteAuthorityForMcp: async () => ({ orgId: "org-1" }) }));
vi.mock("@cinatra-ai/mcp-server", async () => ({ mcpRequestContextStorage:
  (await vi.importActual<typeof import("@cinatra-ai/mcp-server/request-context")>("@cinatra-ai/mcp-server/request-context")).mcpRequestContextStorage }));
vi.mock("@cinatra-ai/llm/actor-context", () => ({ withActorContext: (_ctx: unknown, fn: () => unknown) => fn() }));
vi.mock("@/lib/wayflow-bridge-auth", () => ({ isAuthorizedBridgeRequest: () => true }));
vi.mock("@/lib/authz/audit", () => ({ logAuditEvent: vi.fn(async () => undefined) }));
vi.mock("@/lib/authz/build-actor-context-from-run", () => ({
  buildActorContextFromRun: async (run: { runBy: string; orgId: string }) =>
    ({ principalType: "HumanUser", principalId: run.runBy, organizationId: run.orgId, platformRole: "member" }),
  resolveRunOwnerMembershipOrgRole: async () => "member",
}));
vi.mock("@/lib/extension-scoped-tools", () => ({ EXTENSION_SCOPED_TOOLS: new Set<string>() }));
vi.mock("@/lib/run-folder-tools", () => ({ RUN_FOLDER_TOOLS: new Set<string>() }));
vi.mock("@/lib/primitive-handlers", () => ({ collectAllPrimitiveHandlers: async () => ({ [TOOL]: async () => { h.generic += 1; return {}; } }) }));

import { POST } from "@/app/api/agents/passthrough/route";

const KEY = "step-attest-key-under-test";
const HASHES = ["a", "b", "c"].map((c) => c.repeat(64));

async function call(input: Record<string, unknown>, over: { step?: string; ctx?: string; run?: string; signed?: boolean } = {}) {
  const step = over.step ?? "propose";
  const ctx = over.ctx ?? "ctx-1";
  const exp = Math.floor(Date.now() / 1000) + 300;
  const proof = [ctx, step, "attempt-1", ...HASHES].join("\n");
  const s2 = createHmac("sha256", KEY).update(`s2\n${proof}\n${exp}`).digest("hex");
  const res = await POST(new Request("http://localhost:3000/api/agents/passthrough", { method: "POST",
    body: JSON.stringify({ tool: TOOL, input, agent_run_id: over.run ?? "run-1" }),
    headers: { "content-type": "application/json", "x-cinatra-a2a-context-id": ctx,
      ...(over.signed === false ? {} : { "x-cinatra-step-node": step,
        "x-cinatra-step-attestation": `s2:${exp}:${s2}`, "x-cinatra-execution-attempt": "attempt-1",
        "x-cinatra-raw-source": HASHES[0]!, "x-cinatra-executed-source": HASHES[1]!, "x-cinatra-declaration-source": HASHES[2]! }) } }));
  return { status: res.status, body: (await res.json()) as Record<string, unknown> };
}
/** The author step of the run is asked: the model bridge opens its record. */
const asked = (runId = "run-1", executionAttemptId = "attempt-1", stepId = "author") =>
  openFiledAnswer({ source: FLOW, runId, executionAttemptId, stepId });
/** The author step of the run answers, as the model bridge records it. */
const answered = async (draft: unknown, runId = "run-1", executionAttemptId = "attempt-1") =>
  rememberFiledAnswer({ source: FLOW, runId, executionAttemptId, stepId: "author",
    invocation: (await asked(runId, executionAttemptId))!, answer: { draft } });
async function expectRefused(answer: { status: number; body: Record<string, unknown> }, code?: string) {
  expect(answer.status).toBe(403);
  if (code) expect(answer.body.code).toBe(code);
  expect(h.filed).toHaveLength(0);
  expect(h.generic).toBe(0);
}

beforeEach(() => {
  vi.stubEnv("CINATRA_CONTEXT_ATTEST_KEY", KEY);
  h.answers.clear();
  h.claimed.clear();
  Object.assign(h, { answersDown: false, owner: "user-1", generic: 0, check: { ok: true }, outcome: null });
  h.filed.length = 0;
});

describe("cinatra#6472: the author agent's proposal is filed without a publish card", () => {
  it("files the draft the author step answered, as the run's owner", async () => {
    await answered(DRAFT);
    const answer = await call({ draft: DRAFT });
    expect(answer.status).toBe(200);
    expect(answer.body).toMatchObject({ requestId: "req-1", status: "proposed" });
    expect(h.filed).toEqual([{ run: { id: "run-1", templateId: "tpl-author", runBy: "user-1" }, draft: DRAFT,
      actor: expect.objectContaining({ userId: "user-1", orgId: "org-1" }) }]);
    expect(h.generic).toBe(0);
  });

  // red-first-pin: files only the draft the author step handed over as its text output
  it("files only the draft the author step handed over as its text output", async () => {
    await rememberFiledAnswer({ source: FLOW, runId: "run-1", executionAttemptId: "attempt-1", stepId: "author",
      invocation: (await asked())!, answer: { text: DRAFT } });
    const filingStep = { step: "from_text" };
    await expectRefused(await call({ draft: draftOf("@example-org/other-agent") }, filingStep), "passthrough_step_argument_not_answered");
    expect((await call({ draft: DRAFT }, filingStep)).status).toBe(200);
    expect(h.filed).toMatchObject([{ draft: DRAFT }]);
  });

  it("files a draft the author step answered as an object, sent on as its JSON text", async () => {
    await answered(JSON.parse(DRAFT));
    expect((await call({ draft: JSON.stringify(JSON.parse(DRAFT), null, 1) })).status).toBe(200);
  });

  it("refuses a draft the author step did not answer, and an argument the step does not send", async () => {
    await answered(DRAFT);
    await expectRefused(await call({ draft: draftOf("@example-org/other-agent") }), "passthrough_step_argument_not_answered");
    await expectRefused(await call({ draft: DRAFT, accessTarget: "x" }), "passthrough_step_argument_not_answered");
    await expectRefused(await call({}), "passthrough_step_argument_not_answered");
    expect(h.claimed.size).toBe(0);
    expect((await call({ draft: DRAFT })).status).toBe(200);
  });

  it("refuses when no answer is recorded, when it is another run's, and when the record cannot be read", async () => {
    await answered(DRAFT, "run-2");
    await expectRefused(await call({ draft: DRAFT }), "passthrough_step_argument_not_answered");
    await answered(DRAFT);
    h.answersDown = true;
    await expectRefused(await call({ draft: DRAFT }), "passthrough_step_argument_not_answered");
  });

  it("refuses an earlier answer of this attempt when the step was asked again and that answer was not recorded", async () => {
    await answered(DRAFT);
    expect(await asked()).toBe("invocation");
    expect((await call({ draft: DRAFT })).body.code).toBe("passthrough_step_argument_not_answered");
    // A step whose answer no step files opens nothing.
    expect(await asked("run-1", "attempt-1", "propose")).toBeNull();
  });

  it("refuses what an earlier attempt of the run answered when this attempt's answer was not recorded", async () => {
    await answered(DRAFT, "run-1", "attempt-0");
    await expectRefused(await call({ draft: DRAFT }), "passthrough_step_argument_not_answered");
  });

  it("refuses a step that sends the run's input, one that writes more than the answer, and one that calls another tool", async () => {
    await answered(DRAFT);
    await expectRefused(await call({ draft: DRAFT }, { step: "from_input" }), "passthrough_step_argument_not_answered");
    await expectRefused(await call({ draft: `a ${DRAFT}` }, { step: "fixed_text" }), "passthrough_step_argument_unreadable");
    await expectRefused(await call({ draft: DRAFT }, { step: "other_tool" }), "passthrough_step_tool_not_listed");
    await expectRefused(await call({ draft: DRAFT }, { step: "author" }), "passthrough_step_tool_not_listed");
  });

  it("refuses a call for another run, and one without the signed step and source", async () => {
    await answered(DRAFT);
    await answered(DRAFT, "run-2");
    await expectRefused(await call({ draft: DRAFT }, { run: "run-2" }));
    await expectRefused(await call({ draft: DRAFT }, { signed: false }), "action_executed_source_missing_or_stale");
  });

  it("files once per run: a repeat and a second call at once are refused in a sentence a person can read", async () => {
    await answered(DRAFT);
    const both = await Promise.all([call({ draft: DRAFT }), call({ draft: DRAFT })]);
    expect(both.map((a) => a.status).sort()).toEqual([200, 403]);
    expect(await call({ draft: DRAFT })).toEqual({ status: 403,
      body: { code: "run_call_already_made", error: expect.stringContaining("Start a new run") } });
    expect(h.filed).toHaveLength(1);
  });

  it("a refused draft leaves the run's filing unused, and so does a filing that saved nothing", async () => {
    await answered(DRAFT);
    h.check = { ok: false, status: 403, code: "not_the_author_agent", error: "refused" };
    await expectRefused(await call({ draft: DRAFT }), "not_the_author_agent");
    h.check = { ok: true };
    h.outcome = { ok: false, status: 422, code: "proposal_refused", error: "the limit is reached", nothingSaved: true };
    expect((await call({ draft: DRAFT })).status).toBe(422);
    expect(h.claimed.size).toBe(0);
  });

  it("a filing that saved the proposal, or whose outcome is unknown, keeps the run's filing used", async () => {
    for (const outcome of [{ ok: false, status: 422, code: "proposal_build_failed", error: "not built" }, new Error("connection lost under test")]) {
      h.claimed.clear();
      h.outcome = outcome;
      await answered(DRAFT);
      expect((await call({ draft: DRAFT })).status).toBeGreaterThanOrEqual(400);
      expect((await call({ draft: DRAFT })).body.code).toBe("run_call_already_made");
    }
  });
});
