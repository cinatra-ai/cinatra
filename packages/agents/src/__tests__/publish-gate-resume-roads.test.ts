// cinatra#4150 (A5): before a publish decision is released, no road sends a message into
// the run's held context. This file pins the road list against every product
// `.sendTask(` call site (so a new send cannot land without a decision about it), pins the
// hold after the claim and before the send on every resume road, drives the stopped-orchestrator resume,
// and pins the two facts the rest of the change rests on: the gate prefix matches the
// compiler's, and the expiry rides a loop that no feature fence switches off.
import { beforeEach, describe, expect, it, vi } from "vitest";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const REPO = join(__dirname, "..", "..", "..", "..");
const read = (rel: string) => readFileSync(join(REPO, rel), "utf8");

function at(haystack: string, needle: string, from = 0): number {
  const i = haystack.indexOf(needle, from);
  expect(i, `anchor not found: ${JSON.stringify(needle)}`).toBeGreaterThan(-1);
  return i;
}

/**
 * Every product `.sendTask(` call, by file. A comment line is not a call. The road list
 * below must equal this reading exactly, one call per file.
 */
function productSendTaskCalls(): Record<string, number> {
  const out = execFileSync(
    "git",
    ["grep", "-n", "-F", ".sendTask(", "--", "src", "packages",
      ":(exclude)**/__tests__/**", ":(exclude)**/*.test.*", ":(exclude)**/*.spec.*", ":(exclude)**/tests/**"],
    { cwd: REPO, encoding: "utf8" },
  );
  const calls: Record<string, number> = {};
  for (const line of out.split("\n").filter(Boolean)) {
    const [file, , ...rest] = line.split(":");
    const code = rest.join(":").trim();
    if (code.startsWith("//") || code.startsWith("*") || code.startsWith("/*")) continue;
    calls[file!] = (calls[file!] ?? 0) + 1;
  }
  return calls;
}

/** The decision taken for each send. A resume road reads the hold before it sends. */
const ROADS: Record<string, "resume" | "initial-dispatch" | "new-conversation"> = {
  // the generic `wayflow-` approve
  "packages/agents/src/review-task-actions.ts": "resume",
  // agent_run_resume: its send is in the claim helper since cinatra#4245 (mcp/handlers.ts calls it)
  "packages/agents/src/run-resume-under-claim.ts": "resume",
  // the artifact-review resume delivery
  "packages/agents/src/artifact-review-resume-delivery.ts": "resume",
  // the run's first message; the publish gate is reached only after it
  "packages/agents/src/execution.ts": "initial-dispatch",
  // the content-editor dispatch: a NEW carrier run, sent with no context id, so it
  // starts a new conversation and can never reach a held gate
  "src/lib/host-content-editor-dispatch.ts": "new-conversation",
};

/** Where each resume road claims the run before its send, and where it reads the publish hold. The hold is read AFTER the
 *  claim (pre-review 2 finding 3) and before the send: a decision parked by another resume before the claim is then seen.
 *  Since cinatra#4245 the three pause roads claim with the pause claim (claimPause) and send only after their fence; the
 *  hold is read under the claim and before the fence, so a refusal sends nothing and moves no status. The generic approve
 *  sends through the shared WayFlow resume (cinatra#4150 part 5a, pinned below). */
const RESUME_ROAD_ANCHORS: Record<string, { from: string; claim: string; hold: string; fence?: string; send?: string }> = {
  "packages/agents/src/review-task-actions.ts": {
    from: 'if (reviewTaskId.startsWith("wayflow-"))',
    claim: "claimPause(",
    hold: "assertNoOpenPublishDecision(",
    fence: "pauseFence:",
    send: "await sendWayflowResume(",
  },
  // agent_run_resume (mcp/handlers.ts calls it): the pause claim, its fence bound to the gate read (cinatra#3745)
  "packages/agents/src/run-resume-under-claim.ts": {
    from: "export async function resumeWayflowUnderPauseClaim(",
    claim: "claimPause(",
    hold: "recheckPublishHoldUnderClaim(",
    fence: "pauseFence:",
  },
  // cinatra#3745: the delivery's claim of the run is its pause fence, the intent's lease on the same edge
  "packages/agents/src/artifact-review-resume-delivery.ts": {
    from: "export async function deliverArtifactReviewResumeIntent(",
    claim: "claimPause(",
    hold: "recheckPublishHoldUnderClaim(",
    fence: "pauseFence:",
  },
};

describe("the road list equals the product sendTask call sites", () => {
  it("every send is a decided road, and every decided road has exactly one send", () => {
    expect(productSendTaskCalls()).toEqual(Object.fromEntries(Object.keys(ROADS).map((f) => [f, 1])));
  });

  it.each(Object.keys(RESUME_ROAD_ANCHORS))("%s claims the run, then reads the hold, then fences and sends", (file) => {
    const src = read(file);
    const { from, claim, hold, fence, send: sendAnchor = ".sendTask(" } = RESUME_ROAD_ANCHORS[file]!;
    const start = at(src, from);
    const send = at(src, sendAnchor, start);
    const claimed = at(src, claim, start);
    const held = at(src, hold, claimed);
    expect(claimed).toBeLessThan(send);
    expect(held).toBeLessThan(send);
    if (fence) expect(at(src, fence, held)).toBeLessThan(send);
  });

  it("agent_run_resume and the delivery read the hold before their claim too", () => {
    const handlers = read("packages/agents/src/mcp/handlers.ts");
    const resume = at(handlers, "async function handleAgentBuilderRunResume(");
    const first = at(handlers, "assertNoOpenPublishDecision(", resume);
    const call = at(handlers, "resumeWayflowUnderPauseClaim({", first);
    expect(at(handlers, "recheckPublishHold:", call)).toBeLessThan(at(handlers, "});", call));
    const delivery = read("packages/agents/src/artifact-review-resume-delivery.ts");
    const deliver = at(delivery, "export async function deliverArtifactReviewResumeIntent(");
    expect(at(delivery, "assertNoOpenPublishDecision(", deliver)).toBeLessThan(at(delivery, "claimPause(", deliver));
  });

  it("the shared WayFlow resume holds the one send of review-task-actions.ts, and only two roads call it", () => {
    const src = read("packages/agents/src/review-task-actions.ts");
    const helper = at(src, "export async function sendWayflowResume(");
    expect(at(src, ".sendTask(")).toBeGreaterThan(helper);
    expect(at(src, "await sendWayflowResume(")).toBeLessThan(helper);
    const out = execFileSync(
      "git",
      ["grep", "-c", "-F", "sendWayflowResume(", "--", "src", "packages",
        ":(exclude)**/__tests__/**", ":(exclude)**/*.test.*", ":(exclude)**/*.spec.*", ":(exclude)**/tests/**"],
      { cwd: REPO, encoding: "utf8" },
    );
    expect(Object.fromEntries(out.trim().split("\n").map((l) => [l.split(":")[0], Number(l.split(":")[1])]))).toEqual({
      // the definition and the generic approve's call
      "packages/agents/src/review-task-actions.ts": 2,
      // Publish
      "packages/agents/src/publish-decision-actions.ts": 1,
    });
  });

  it("Publish claims the pause, reads its gate under the claim, releases the decision, then fences and sends", () => {
    const src = read("packages/agents/src/publish-decision-actions.ts");
    const start = at(src, "export async function approvePublishDecision(");
    // cinatra#4245: the pause claim is the claim, and the fence is the one move to running.
    const claimed = at(src, "claimPause(", start);
    const gate = at(src, "resolveLatestWayflowGateTaskId(run.id)", start);
    const released = at(src, 'to: "released"', start);
    const fence = at(src, "pauseFence:", released);
    const send = at(src, "sendWayflowResume(", start);
    expect(claimed).toBeLessThan(gate);
    expect(gate).toBeLessThan(released);
    expect(released).toBeLessThan(fence);
    expect(fence).toBeLessThan(send);
  });

  it("the content-editor send carries no existing context id, only the one its dispatch minted", () => {
    const src = read("src/lib/host-content-editor-dispatch.ts");
    const send = at(src, ".sendTask(");
    const message = src.slice(send, at(src, "configuration:", send));
    // The one context id the message may name is the local value minted in this call (cinatra#3745);
    // never a run's stored a2aContextId, so no message is sent into a context that already exists.
    const named = [...message.matchAll(/contextId\s*:\s*([A-Za-z_$][\w$.]*)/g)].map((m) => m[1]);
    expect(named).toEqual(["mintedContextId"]);
    expect(message).not.toContain("a2aContextId");
    const dispatch = src.slice(at(src, "let mintedContextId"), send);
    const refused = at(dispatch, 'if (run.a2aContextId) throw new Error("step_tool_dispatch_context_present");');
    const minted = at(dispatch, "mintedContextId = randomUUID();");
    expect(refused).toBeLessThan(minted);
    expect(dispatch.match(/mintedContextId\s*=[^=]/g)).toHaveLength(1);
  });
});

describe("the facts the hold rests on", () => {
  it("the host's publish-gate prefix is the compiler's reserved prefix", () => {
    const compiler = read("packages/agents/src/oas-compiler.ts");
    const actions = read("packages/agents/src/publish-decision-actions.ts");
    const reserved = /const PUBLISH_GATE_ID_PREFIX = "([^"]+)";/.exec(compiler)?.[1];
    const host = /export const PUBLISH_GATE_NODE_PREFIX = "([^"]+)";/.exec(actions)?.[1];
    expect(reserved).toBe("cinatra_publish_gate__");
    expect(host).toBe(reserved);
  });

  it("the input-required branch classifies the publish gate before any renderer or review is offered", () => {
    const src = read("packages/agents/src/execution.ts");
    const branch = at(src, 'if (taskState === "input-required") {');
    const hold = at(src, "await holdRunAtPublishGate(", branch);
    expect(hold).toBeLessThan(at(src, "new DualAdapterDispatch(", branch));
    expect(hold).toBeLessThan(at(src, "resolveWayflowXRenderer(", branch));
  });

  // cinatra#6437: the sweep no longer expires anything (a decision waits for a person without end); it closes the open
  // decisions of ended runs and finishes unmade stops, on the same loop.
  it("the publish-decision sweep rides the resume-delivery loop, which reads no feature fence", () => {
    const src = read("src/lib/boot/phases/system-loops.ts");
    const start = at(src, 'name: "seed-artifact-review-resume-delivery"');
    const end = at(src, 'name: "', start + 10);
    const phase = src.slice(start, end);
    expect(phase).toContain("sweepPublishDecisionsOnce()");
    expect(phase.indexOf("sweepPublishDecisionsOnce()")).toBeLessThan(
      phase.indexOf("sweepArtifactReviewResumeIntents()"),
    );
    expect(phase).not.toMatch(/isLifecycleReviewOrchestrationActive|isReviewActive|Fence\(|fence\(/);
    const delivery = read("packages/agents/src/artifact-review-resume-delivery.ts");
    expect(delivery).not.toMatch(/isLifecycleReviewOrchestrationActive|lifecycle-activation/);
    expect(delivery).toContain("sweepPublishDecisions({ authorityFor: mintAgentRunExecutionAuthority })");
  });

  it("no lifecycle moment is written for a publish gate in this part", () => {
    const actions = read("packages/agents/src/publish-decision-actions.ts");
    expect(actions).not.toMatch(/onPublishGate|lifecycle-coordinator|lifecycleMoment/);
  });
});

// ---------------------------------------------------------------------------
// A stopped orchestrator must never reopen a publish gate.
// ---------------------------------------------------------------------------

const session = vi.hoisted(() => ({
  getAuthSession: vi.fn(async () => ({ user: { id: "user-a" } }) as unknown),
  isPlatformAdmin: vi.fn(() => false),
  resolveOrgRoleForUser: vi.fn(async () => "member" as string | undefined),
}));
vi.mock("@/lib/auth-session", () => session);
vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));

const storeMock = vi.hoisted(() => ({
  readAgentRunById: vi.fn(),
  readRunPauseSteps: vi.fn(async () => null),
  readAgentRunsByParent: vi.fn(async () => []),
  readAgentTemplateById: vi.fn(),
  readRunCoOwners: vi.fn(async () => []),
  transitionRunStatus: vi.fn(async () => undefined),
  RunTransitionError: class RunTransitionError extends Error {
    code = "stale_from_status";
  },
}));
vi.mock("../agent-run-serde", () => ({ assertAgentRunDispatchAuthorized: vi.fn(), assertResumeBindingCurrent: vi.fn() }));
vi.mock("../agent-run-hitl-prompts", async orig => ({
  ...(await orig<Record<string, unknown>>()),
  hasHitlPromptForStep: async () => false,
  readDurableHitlGateForContinue: async () => ({ reviewTaskId: "wayflow-task-1", inputSchema: {}, values: {}, xRenderer: "question" }),
}));
vi.mock("../store", () => storeMock);
vi.mock("../orchestrator-execution", () => ({ cancelOrchestratorRun: vi.fn() }));
vi.mock("../wayflow-run-token-carrier", () => ({ mintResumeRunTokenMetadata: vi.fn(async () => ({ token: "t" })) }));
vi.mock("../wayflow-url", () => ({
  WAYFLOW_A2A_TIMEOUT_MS: 86_400_000,
  createWayflowFetch: vi.fn(() => globalThis.fetch),
  resolveWayflowUrl: vi.fn(() => "http://wayflow.test"),
}));
vi.mock("@cinatra-ai/agent-ui-protocol/server", () => ({ readLatestAgUiInterrupt: vi.fn(async () => null), appendAgUiEvent: vi.fn(async () => undefined), publishAgUiEvent: vi.fn(async () => undefined) }));
const sendTask = vi.hoisted(() => vi.fn(async () => ({ id: "task-2", status: { state: "working" } })));
vi.mock("@cinatra-ai/a2a", () => ({ createExternalA2AClient: vi.fn(async () => ({ sendTask })) }));

const decisions = vi.hoisted(() => ({
  readLatestDecisionForRun: vi.fn(async (): Promise<unknown> => null),
}));
vi.mock("../publish-decision-store", () => ({
  readLatestDecisionForRun: decisions.readLatestDecisionForRun,
  readOpenDecisionForRun: vi.fn(async () => null),
  insertParkedDecision: vi.fn(),
  decide: vi.fn(),
  listDueParked: vi.fn(async () => []),
  listSettledWithWaitingRun: vi.fn(async () => []),
}));

import { resumeStoppedOrchestratorAction } from "../orchestrator-actions";

describe("the stopped-orchestrator resume and a publish decision", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    storeMock.transitionRunStatus.mockImplementation((async (_id: string, _from: string, to: string) => {
      storeMock.readAgentRunById.mockResolvedValue({ ...stoppedRun(null), status: to });
    }) as never);
    storeMock.readAgentRunById.mockResolvedValue({
      id: "run-1", templateId: "tmpl-1", orgId: "org-1", runBy: "user-a", status: "stopped", a2aContextId: "ctx-1", a2aTaskId: "task-1",
    });
    storeMock.readAgentTemplateById.mockResolvedValue({ id: "tmpl-1", packageName: "@cinatra-ai/web-research-agent" });
    decisions.readLatestDecisionForRun.mockResolvedValue(null);
  });

  const moves = () => storeMock.transitionRunStatus.mock.calls.map((c) => (c as unknown[]).slice(0, 3));

  it.each(["declined", "expired", "run_ended", "parked"])(
    "a run whose newest decision is %s is refused publish_decision_required, sent nothing, and put back to stopped",
    async (status) => {
      decisions.readLatestDecisionForRun.mockResolvedValueOnce(null).mockResolvedValue({ id: "d1", runId: "run-1", status });
      expect(await resumeStoppedOrchestratorAction("run-1")).toEqual({ ok: false, error: "publish_decision_required" });
      expect(moves()).toEqual([["run-1", "stopped", "queued"], ["run-1", "queued", "stopped"]]);
      expect(sendTask).not.toHaveBeenCalled();
    },
  );

  it("an unreadable decision record refuses too with one fixed text that names no run or store error, and the run is put back to stopped", async () => {
    decisions.readLatestDecisionForRun.mockResolvedValueOnce(null).mockRejectedValue(new Error("db down: select ... where run_id = run-1"));
    const err = (await resumeStoppedOrchestratorAction("run-1").catch((e: unknown) => e)) as Error & { code?: string };
    expect(err.code).toBe("publish_decision_unavailable");
    expect(err.message).toBe("Resume failed: the publish hold could not be checked.");
    expect(err.message).not.toMatch(/db down|run-1|select/);
    expect("cause" in err).toBe(false);
    expect(sendTask).not.toHaveBeenCalled();
    expect(moves().at(-1)).toEqual(["run-1", "queued", "stopped"]);
  });

  it("a refusal whose put-back to stopped also fails still answers the refusal; the run stays queued and is sent nothing (pre-review 3 finding 4)", async () => {
    decisions.readLatestDecisionForRun.mockResolvedValueOnce(null).mockResolvedValue({ id: "d1", runId: "run-1", status: "declined" });
    storeMock.transitionRunStatus.mockResolvedValueOnce(undefined).mockRejectedValueOnce(new Error("db down: run-1"));
    expect(await resumeStoppedOrchestratorAction("run-1")).toEqual({ ok: false, error: "publish_decision_required" });
    expect(moves()).toEqual([["run-1", "stopped", "queued"], ["run-1", "queued", "stopped"]]);
    expect(sendTask).not.toHaveBeenCalled();
  });

  it("the hold is read after the claim (pre-review 2 finding 3)", async () => {
    await resumeStoppedOrchestratorAction("run-1");
    expect(decisions.readLatestDecisionForRun.mock.invocationCallOrder[0]!).toBeLessThan(
      storeMock.transitionRunStatus.mock.invocationCallOrder[0]!,
    );
    expect(storeMock.transitionRunStatus.mock.invocationCallOrder[0]!).toBeLessThan(
      decisions.readLatestDecisionForRun.mock.invocationCallOrder[1]!,
    );
  });

  it("a run with no decision, or a released one, is resumed as before", async () => {
    expect(await resumeStoppedOrchestratorAction("run-1")).toEqual({ ok: true });
    storeMock.readAgentRunById.mockResolvedValue(stoppedRun(null));
    decisions.readLatestDecisionForRun.mockResolvedValue({ id: "d1", runId: "run-1", status: "released" });
    expect(await resumeStoppedOrchestratorAction("run-1")).toEqual({ ok: true });
    expect(sendTask).not.toHaveBeenCalled();
    expect(moves().filter(m => m[2] === "pending_approval")).toHaveLength(2);
  });

  // cinatra#4762: the publish gate stops a run that reached it with no approved review and writes no decision row; the
  // stop's recorded reason is its hold.
  const NO_REVIEW = "No approved review came before this change outside Cinatra.";
  const stoppedRun = (error: string | null) => ({
    id: "run-1", templateId: "tmpl-1", orgId: "org-1", runBy: "user-a", status: "stopped", a2aContextId: "ctx-1", a2aTaskId: "task-1", error,
  });

  it("a run stopped for want of an approved review is refused, sent nothing, and remains stopped", async () => {
    storeMock.readAgentRunById.mockResolvedValue(stoppedRun(NO_REVIEW));
    expect(await resumeStoppedOrchestratorAction("run-1")).toEqual({ ok: false, error: "publish_review_not_approved" });
    expect(moves()).toEqual([]);
    expect(sendTask).not.toHaveBeenCalled();
  });

  it("the reason is read again under the claim: a record read before it, of an earlier stop, does not let the run pass", async () => {
    storeMock.readAgentRunById.mockResolvedValueOnce(stoppedRun("stopped by operator")).mockResolvedValueOnce({ ...stoppedRun(NO_REVIEW), status: "queued" });
    expect(await resumeStoppedOrchestratorAction("run-1")).toEqual({ ok: false, error: "publish_review_not_approved" });
    expect(sendTask).not.toHaveBeenCalled();
    // A run row that cannot be read under the claim refuses too.
    vi.clearAllMocks();
    storeMock.readAgentRunById.mockResolvedValueOnce(stoppedRun(null)).mockResolvedValueOnce(null);
    expect(await resumeStoppedOrchestratorAction("run-1")).toEqual({ ok: false, error: "publish_review_not_approved" });
    expect(moves().at(-1)).toEqual(["run-1", "queued", "stopped"]);
    expect(sendTask).not.toHaveBeenCalled();
  });

  it("a run stopped for another reason is resumed as before", async () => {
    storeMock.readAgentRunById.mockResolvedValue(stoppedRun("stopped by operator"));
    expect(await resumeStoppedOrchestratorAction("run-1")).toEqual({ ok: true });
    expect(sendTask).not.toHaveBeenCalled();
    expect(moves().at(-1)).toEqual(["run-1", "running", "pending_approval"]);
  });

  it("this resume is the only road out of a stopped run: every other resume road starts from pending_approval", async () => {
    const { __LEGAL_TRANSITIONS__ } = await vi.importActual<typeof import("../run-status")>("../run-status");
    expect([...__LEGAL_TRANSITIONS__].filter((edge) => edge.startsWith("stopped->"))).toEqual(["stopped->queued"]);
    const out = execFileSync("git", ["grep", "-l", "-E", "\"stopped\",[[:space:]]*\"queued\"", "--", "src", "packages",
      ":(exclude)**/__tests__/**", ":(exclude)**/*.test.*", ":(exclude)**/*.spec.*"], { cwd: REPO, encoding: "utf8" });
    expect(out.split("\n").filter(Boolean)).toEqual(["packages/agents/src/orchestrator-actions.ts"]);
  });
});
