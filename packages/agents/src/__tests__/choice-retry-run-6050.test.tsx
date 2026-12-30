// @vitest-environment jsdom
/**
 * cinatra#6050: TRY AGAIN READS THE LIST AGAIN, IN A RUN.
 *
 * A run whose list read fails, from the pause to the next pause. Real here: the
 * compiled flow, the pause handler, both stream adapters and the frames they
 * publish, the panel's own stream hook, the panel, the submit action and the
 * approve core. Stood in for: the session, the database row (a run that moves
 * through its states in memory), the event transport, and the flow runtime.
 *
 * The runtime's stand-in follows the flow document's own branch and gives the
 * messages of `fixtures/choice-retry-run.json`. The runtime's test of the same
 * flow (docker/wayflow/tests/test_choice_retry_loop.py) holds the real runtime to
 * its own copy of them, and choice-retry-declaration-6050 holds the two copies
 * equal, so no frame below is made up.
 */
import React from "react";
import { createHmac } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { act, cleanup, configure, fireEvent, render, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// red-first-pin: a row whose id is the retry value is sent as a pick

vi.mock("@cinatra-ai/sdk-ui", () => ({ LoadingSpinner: () => null, PromptField: () => null }));
const toast = vi.hoisted(() => ({ error: vi.fn(), success: vi.fn(), info: vi.fn() }));
vi.mock("@/lib/cinatra-toast", () => ({ toast }));

/** The run, its stream and the flow runtime, in memory. */
const world = vi.hoisted(() => ({
  run: {} as Record<string, unknown> & { status: string; a2aTaskId: string | null },
  policy: null as unknown,
  latestTask: null as string | null,
  claimed: false,
  stream: [] as Array<{ name: "message" | "a2ui"; data: string }>,
  deliver: null as null | ((event: { name: "message" | "a2ui"; data: string }) => void),
  sent: [] as string[],
  answer: null as null | ((text: string) => unknown),
  // The gate records the park writes and the node claims it remembers, read back by the answer (cinatra#5290).
  gates: {} as Record<string, { values?: Record<string, unknown> }>,
  claims: {} as Record<string, unknown>,
}));
const publish = (name: "message" | "a2ui", payload: unknown) => {
  const event = { name, data: JSON.stringify(payload) };
  world.stream.push(event);
  world.deliver?.(event);
};

vi.mock("@cinatra-ai/agent-ui-protocol/server", async (orig) => ({
  ...(await orig<Record<string, unknown>>()),
  publishAgUiEvent: vi.fn(async (_run: string, event: unknown) => publish("message", event)),
  publishA2UiEvent: vi.fn(async (_run: string, message: unknown) => publish("a2ui", message)),
  readLatestAgUiInterrupt: vi.fn(async () =>
    world.stream.filter((e) => e.name === "message").map((e) => JSON.parse(e.data)).filter((e) => e.type === "INTERRUPT").at(-1) ?? null),
}));
vi.mock("../store", () => {
  class RunTransitionError extends Error {
    constructor(readonly code: string, message: string) {
      super(message);
    }
  }
  return {
    RunTransitionError,
    readAgentRunById: vi.fn(async () => ({ ...world.run })),
    readAgentRunByTaskId: vi.fn(async (id: string) => (world.run.a2aTaskId === id ? { ...world.run } : null)),
    readAgentTemplateById: vi.fn(async () => ({
      id: "tmpl-1", packageName: "@example-org/quill-agent", sourceType: "internal", approvalPolicy: world.policy,
      inputSchema: { properties: {}, required: [] }, gatedSteps: [], triggerMode: "none", compiledPlan: [],
    })),
    readRunPauseSteps: vi.fn(async () => ({ approvalPolicy: structuredClone(world.policy) })),
    readAgentTemplates: vi.fn(async () => []),
    readAgentTemplateVersionBySemver: vi.fn(async () => null),
    readAgentTemplateVersionById: vi.fn(async () => null),
    readRunCoOwners: vi.fn(async () => []),
    findSavedConnectionForAgentUrl: vi.fn(async () => null),
    setAgentRunTokenHash: vi.fn(async () => undefined),
    updateAgentRunA2ATaskId: vi.fn(async (_run: string, id: string) => {
      world.run.a2aTaskId = id;
      return { written: true };
    }),
    updateAgentRunA2AContextId: vi.fn(async () => undefined),
    writeDurableHitlGateArtifact: vi.fn(async (gate: { reviewTaskId: string; values?: Record<string, unknown> }) => void (world.gates[gate.reviewTaskId] = gate)),
    transitionRunStatus: vi.fn(async (_run: string, from: string, to: string) => {
      if (world.run.status !== from) throw new RunTransitionError("stale_from_status", `the run is ${world.run.status}`);
      world.run.status = to;
      world.claimed = false;
    }),
  };
});
vi.mock("../run-pause-claim", async (orig) => ({
  ...(await orig<typeof import("../run-pause-claim")>()),
  ...(await import("./pause-claim-test-fake")).pauseClaimFake,
  claimPause: vi.fn(async () => {
    if (world.run.status !== "pending_approval") return { kind: "refused", reason: "not-pending", status: world.run.status, generation: 1 };
    if (world.claimed) return { kind: "refused", reason: "held", status: world.run.status, generation: 1 };
    world.claimed = true;
    return { kind: "claimed", token: "tok", generation: 1, expiresAt: new Date(0) };
  }),
}));
vi.mock("../publish-decision-store", async (orig) => ({ ...(await orig<Record<string, unknown>>()), readLatestDecisionForRun: async () => null }));
vi.mock("../agent-run-serde", async (orig) => ({
  ...(await orig<typeof import("../agent-run-serde")>()),
  assertAgentRunScopeAuthorized: vi.fn(async () => undefined),
  assertAgentRunDispatchAuthorized: vi.fn(async () => undefined),
}));
vi.mock("../db", () => ({
  db: { update: () => ({ set: () => ({ where: async () => undefined }) }) },
  agentBuilderPool: { on: () => {}, listenerCount: () => 1 },
}));
vi.mock("../agent-run-hitl-prompts", () => ({
  readDurableHitlGateForContinue: async (_run: string, reviewTaskId: string) => world.gates[reviewTaskId] ?? null,
  captureHitlPromptForContinue: vi.fn(async () => "prompt-1"),
  recordSuccessfulContinue: async () => {},
  writeDurableHitlGateArtifact: async () => undefined,
  continueBindingDigest: () => "",
  continueGateDigest: () => "",
}));
vi.mock("../trigger-gate", () => ({ isTriggerReleased: vi.fn(async () => true) }));
vi.mock("../wayflow-url", async (orig) => ({
  ...(await orig<object>()),
  resolveWayflowUrl: vi.fn(() => "http://flow.test"),
  createWayflowFetch: () => globalThis.fetch,
}));
vi.mock("@/lib/background-jobs", () => ({ enqueueBackgroundJob: vi.fn(), BACKGROUND_JOB_NAMES: {} }));
vi.mock("@/lib/auth-session", () => ({ resolveOrgRoleForUser: vi.fn(async () => "member") }));
// Listed in full and without the original: that package imports this one, and
// through the cycle the code under test would get the real functions.
vi.mock("@cinatra-ai/a2a", () => ({
  createExternalA2AClient: vi.fn(async () => ({
    sendTask: async (input: { message: { parts: Array<{ text: string }> } }) => {
      world.sent.push(input.message.parts[0]!.text);
      return world.answer!(input.message.parts[0]!.text);
    },
  })),
  rememberLatestWayflowGateTask: vi.fn(async (_run: string, task: string) => void (world.latestTask = task)),
  rememberWayflowGateTask: vi.fn(async () => undefined),
  rememberWayflowGateNodeClaim: vi.fn(async (_run: string, task: string, claim: unknown) => void (world.claims[task] = claim)),
  resolveWayflowGateNodeClaim: vi.fn(async (_run: string, task: string) => world.claims[task] ?? null),
  rememberAnsweredGateSubmission: vi.fn(async () => undefined),
  resolveRunIdByWayflowTaskId: vi.fn(async (task: string) => (task.startsWith("task-") ? "run-q-1" : null)),
  resolveLatestWayflowGateTaskId: vi.fn(async () => world.latestTask),
}));
// The session read of the action is stood in for; the approve core is the real one.
vi.mock("../actions", () => ({
  approveReviewTask: async (...args: [string, unknown?, string?, (Record<string, unknown> | null)?, Record<string, unknown>?]) => {
    const { approveReviewTaskInternal } = await import("../review-task-actions");
    await approveReviewTaskInternal(args[0], "user-1", args[1], args[2], args[3], undefined, undefined, args[4]);
  },
  rejectReviewTask: vi.fn(async () => undefined),
}));

// The panel's surroundings.
vi.mock("../a2a-actions", () => ({ getAgentBuilderTask: vi.fn(async () => null) }));
vi.mock("../server-actions", () => ({
  getFieldRendererContextForAgentBuilderAction: vi.fn(async () => ({ connectedApps: [], gmailAliases: [] })),
  getAuditAvailabilityAction: vi.fn(async () => ({ visible: false, promptCount: 0, skillCount: 0 })),
  getSkillsForAgentAction: vi.fn(async () => []),
  getRuntimeFieldRendererBindingsAction: vi.fn(async () => []),
}));
vi.mock("../agent-ui-override-registry", () => ({ agentUIOverrideRegistry: { resolve: () => null } }));
vi.mock("next/navigation", () => ({ useRouter: () => ({ push: vi.fn(), replace: vi.fn(), refresh: vi.fn() }) }));

import { AgenticRunPanel } from "../agentic-run-panel";
import { handleWayflowTaskState } from "../execution";
import { approveReviewTask } from "../hitl-actions";
import { captureHitlPromptForContinue } from "../agent-run-hitl-prompts";
import { __resetRegistryCacheForTests, compileOasAgentJson } from "../oas-compiler";
import { CHOICE_RETRY_RECORD_KEY, isChoiceRetryRecord } from "../orchestrator-gate-predicate";
import { ensureDefaultFieldRenderersRegistered } from "../register-default-renderers";
import type { AgentRunRecord } from "../store";

configure({ asyncUtilTimeout: 10_000 });

type Case = { name: string; reads: unknown[]; pauses: Array<Record<string, unknown>> };
type FlowDoc = {
  control_flow_connections: Array<{ from_node: { $component_ref: string }; to_node: { $component_ref: string }; from_branch?: string }>;
  $referenced_components: Record<string, { mapping?: Record<string, string>; metadata?: { cinatra?: { choice?: Record<string, unknown> } } }>;
};
const FIXTURE = path.resolve(__dirname, "fixtures/choice-retry-run.json");
const fixture = JSON.parse(readFileSync(FIXTURE, "utf8")) as { flow: FlowDoc; cases: Case[] };
const caseOf = (name: string) => fixture.cases.find((c) => c.name === name)!;
const RETRY = "read the quills again";
const RUN = "run-q-1";
const CTX = "ctx-q-1";
const KEY = "attest-key-under-test";

/** The runtime's stand-in: each read gives the case's next pause, and an answer takes the branch the document maps it to. */
function serveFlow(doc: FlowDoc, pauses: Case["pauses"]) {
  const steps = { reads: 0 };
  const read = () => {
    const taskId = `task-${++steps.reads}`;
    const sig = createHmac("sha256", KEY).update(`g1\n${CTX}\n${taskId}\npick_quill`).digest("hex");
    return {
      id: taskId,
      contextId: CTX,
      status: { state: "input-required", message: { parts: [] } },
      history: [{
        role: "agent",
        parts: [{ kind: "text", text: JSON.stringify(pauses[steps.reads - 1]) }],
        metadata: { cinatra_gate_node: { node: "pick_quill", attestation: `g1:${sig}` } },
      }],
    };
  };
  world.answer = (text) => {
    const branch = doc.$referenced_components.route_pick!.mapping![text] ?? "default";
    const to = doc.control_flow_connections.find((e) => e.from_node.$component_ref === "route_pick" && e.from_branch === branch)!;
    if (to.to_node.$component_ref === "read_quills") return read();
    return { id: "task-done", contextId: CTX, status: { state: "failed", message: { parts: [{ text: "the flow went on" }] } }, history: [] };
  };
  return { steps, read };
}

async function compile(doc: FlowDoc) {
  __resetRegistryCacheForTests();
  const dir = mkdtempSync(path.join(tmpdir(), "choice-retry-6050-"));
  try {
    const p = path.join(dir, "oas.json");
    writeFileSync(p, JSON.stringify(doc));
    return await compileOasAgentJson({ packageName: "@example-org/quill-agent", oasSourcePath: p, registryPath: path.join(dir, "components.json") });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/** Start a run of the fixture's flow, up to its first pause, and draw its panel. */
async function startRun(name: string, opts: { declared?: boolean; pauses?: Case["pauses"] } = {}) {
  const doc = structuredClone(fixture.flow);
  const choice = doc.$referenced_components.pick_quill!.metadata!.cinatra!.choice!;
  if (opts.declared === false) delete choice.retryValue;
  let compiled = await compile(doc);
  if (!compiled.ok && opts.declared !== false) {
    // Where the key is not known yet, the run is drawn without it, so that the
    // test fails by what the person sees and not by a refused flow.
    delete choice.retryValue;
    compiled = await compile(doc);
  }
  expect(compiled.ok, compiled.ok ? "" : compiled.error).toBe(true);
  if (!compiled.ok) throw new Error("unreachable");
  world.policy = compiled.value.approvalPolicy;
  const served = serveFlow(doc, opts.pauses ?? caseOf(name).pauses);
  await handleWayflowTaskState({
    authority: { orgId: "org-1", can: () => true }, runId: RUN,
    run: { ...world.run } as unknown as AgentRunRecord, fromStatus: "running", task: served.read() as never,
  });
  render(<AgenticRunPanel runId={RUN} initialStatus="pending_approval" initialError={null} initialMessages={[]} agUiEnabled templateId="tmpl-1" />);
  await waitFor(() => expect(region()?.querySelector('[role="alert"], [role="radio"]') ?? null, "the panel draws the first pause").not.toBeNull());
  return served;
}

/** Only before a check that nothing happened. A result is waited for itself (`waitFor`), however slow the machine is. */
const settle = () => act(async () => { await new Promise((r) => setTimeout(r, 50)); });
const region = () => document.querySelector<HTMLElement>("[data-a2ui-gate-surface]");
const button = (text: string) =>
  Array.from(region()?.querySelectorAll<HTMLButtonElement>("button:not([role])") ?? []).find((b) => b.textContent === text);
const alertText = () => region()?.querySelector('[role="alert"]')?.textContent ?? "";
/** The components and the data of the latest surface the run published. */
function lastFrame() {
  const messages = world.stream.filter((e) => e.name === "a2ui").map((e) => JSON.parse(e.data) as Record<string, never>);
  const of = (key: string) => messages.filter((m) => key in m).at(-1)?.[key] as never as Record<string, never>;
  return {
    surfaceId: of("createSurface").surfaceId as string,
    components: of("updateComponents").components as unknown as Array<Record<string, unknown>>,
    data: of("updateDataModel").value as Record<string, unknown>,
  };
}

async function pressTryAgain() {
  await waitFor(() => expect(button("Try again")?.disabled, "the failed read offers Try again").toBe(false));
  const pressed = button("Try again")!;
  fireEvent.click(pressed);
  return pressed;
}

/** The run parked at its n-th read, and the panel put that pause in the place of the one the button was pressed in. */
async function nextPause(n: number, pressed: HTMLElement) {
  await waitFor(() => {
    expect(world.run).toMatchObject({ status: "pending_approval", a2aTaskId: `task-${n}` });
    expect(lastFrame().surfaceId).toBe(`${RUN}:hitl:wayflow-task-${n}`);
    expect(pressed.isConnected, "the next pause is drawn").toBe(false);
  });
}

class EventSourceStub {
  onmessage: ((event: MessageEvent<string>) => void) | null = null;
  named: Array<(event: MessageEvent<string>) => void> = [];
  closed = false;
  constructor() {
    const push = (event: { name: "message" | "a2ui"; data: string }) => {
      if (this.closed) return;
      const message = new MessageEvent(event.name, { data: event.data });
      if (event.name === "message") this.onmessage?.(message);
      else for (const handler of this.named) handler(message);
    };
    // A subscriber gets the run's log, then each new event.
    queueMicrotask(() => {
      for (const event of world.stream) push(event);
      world.deliver = push;
    });
  }
  addEventListener(_type: string, handler: (event: MessageEvent<string>) => void) {
    this.named.push(handler);
  }
  close() {
    this.closed = true;
  }
}

beforeEach(() => {
  vi.clearAllMocks();
  Object.assign(world, { latestTask: null, claimed: false, stream: [], deliver: null, sent: [], answer: null, gates: {}, claims: {} });
  world.run = {
    id: RUN, templateId: "tmpl-1", versionId: null, runBy: "user-1", status: "running", orgId: "org-1", inputParams: {},
    a2aTaskId: null, a2aContextId: CTX, pauseGeneration: 1, sourceType: "agent_builder", createdAt: new Date("2026-01-01"),
  };
  vi.stubEnv("CINATRA_CONTEXT_ATTEST_KEY", KEY);
  vi.stubGlobal("EventSource", EventSourceStub);
  vi.stubGlobal("fetch", vi.fn(async () => ({ ok: false, status: 503, json: async () => ({}) })));
  ensureDefaultFieldRenderersRegistered();
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

describe("cinatra#6050: a run whose list read fails", () => {
  it("publishes a frame with Try again that carries the declared value, and draws it in the alert beside an unavailable Continue", async () => {
    await startRun("rows");
    const frame = lastFrame();
    expect(frame.surfaceId).toBe(`${RUN}:hitl:wayflow-task-1`);
    expect(frame.components.find((c) => c.id === "retry_btn"), "the failed read offers Try again").toEqual({
      id: "retry_btn", component: "Button", child: "retry_btn_label", variant: "default",
      action: { event: { name: "retry", context: { retry: { "@path": "/retry" } } } },
    });
    expect(frame.components.find((c) => c.id === "retry_btn_label")?.text).toBe("Try again");
    expect(frame.data).toEqual({ selection: "one", read: "failed", rows: [], retry: RETRY });
    expect(alertText()).toContain("This list could not be read.");
    expect(region()!.querySelector('[role="alert"]')!.contains(button("Try again")!)).toBe(true);
    expect(button("Try again")!.disabled).toBe(false);
    expect(button("Continue")!.disabled).toBe(true);
  });

  it.each([
    ["rows", () => {
      expect(Array.from(region()!.querySelectorAll("label")).map((l) => l.textContent)).toEqual(["Goose", "Swan"]);
      expect(region()!.querySelector('[role="alert"]')).toBeNull();
    }],
    ["empty", () => {
      expect(region()!.textContent).toContain("No quill yet.");
      expect(region()!.querySelector('[role="alert"]')).toBeNull();
      expect(button("Try again")).toBeUndefined();
    }],
    ["failed again", () => {
      expect(alertText()).toContain("This list could not be read.");
      expect(button("Try again")!.disabled).toBe(false);
    }],
  ])("a press makes the run read again, and the next pause shows its list: %s", async (name, shows) => {
    const { steps } = await startRun(name);
    expect(steps.reads).toBe(1);
    await nextPause(2, await pressTryAgain());
    // The run got exactly the declared value, and read once more.
    expect(world.sent).toEqual([RETRY]);
    expect(steps.reads).toBe(2);
    await waitFor(shows);
    expect(toast.error).not.toHaveBeenCalled();
  });

  it("every failed read offers Try again anew", async () => {
    const failed = caseOf("rows").pauses[0]!;
    const { steps } = await startRun("rows", { pauses: [failed, failed, failed, caseOf("rows").pauses[1]!] });
    for (let n = 2; n <= 4; n += 1) {
      await nextPause(n, await pressTryAgain());
      expect(steps.reads).toBe(n);
    }
    expect(world.sent).toEqual([RETRY, RETRY, RETRY]);
    await waitFor(() => expect(region()!.textContent).toContain("Swan"));
  });

  it("is recorded under a key of its own, so that it is not read as the step's answer", async () => {
    await startRun("rows");
    await nextPause(2, await pressTryAgain());
    expect(vi.mocked(captureHitlPromptForContinue)).toHaveBeenCalledTimes(1);
    const recorded = vi.mocked(captureHitlPromptForContinue).mock.calls[0]![0];
    expect(recorded).toMatchObject({ stepKey: "task-1", submittedValues: { [CHOICE_RETRY_RECORD_KEY]: RETRY }, excluded: true });
    expect(isChoiceRetryRecord(recorded.submittedValues ?? null)).toBe(true);
  });

  it("pressed twice, it asks for the list once", async () => {
    const { steps } = await startRun("rows");
    await waitFor(() => expect(button("Try again"), "the failed read offers Try again").toBeDefined());
    const again = button("Try again")!;
    fireEvent.click(again);
    fireEvent.click(again);
    await nextPause(2, again);
    await settle();
    expect(world.sent).toEqual([RETRY]);
    expect(steps.reads).toBe(2);
    // The same press, sent again from another window after the run went on.
    expect(await approveReviewTask("wayflow-task-1", { approved: true, userResponse: RETRY })).toEqual({ ok: false, blocked: "no-longer-pending" });
    expect(world.sent).toEqual([RETRY]);
    expect(steps.reads).toBe(2);
  });

  it("pressed after the run was stopped, it sends nothing and says that the step is gone", async () => {
    const { steps } = await startRun("rows");
    world.run.status = "stopped";
    await pressTryAgain();
    await waitFor(() => expect(button("Try again")).toBeUndefined());
    await settle();
    expect(world.sent).toEqual([]);
    expect(steps.reads).toBe(1);
    expect(world.run.status).toBe("stopped");
    expect(region()?.textContent ?? "").not.toBe("");
  });

  it("a declaration without a retry value draws the failed read as before", async () => {
    await startRun("rows", { declared: false });
    expect(alertText()).toContain("This list could not be read.");
    expect(Array.from(region()!.querySelectorAll("button")).map((b) => [b.textContent, b.disabled])).toEqual([["Continue", true]]);
    expect(lastFrame().data).toEqual({ selection: "one", read: "failed", rows: [] });
    expect(lastFrame().components.map((c) => c.id)).toEqual(["root", "question", "error"]);
  });

  it("a row whose id is the retry value is sent as a pick, and the flow goes on", async () => {
    const { steps } = await startRun("rows", { pauses: [{ candidates: [{ id: RETRY, title: "Odd" }] }] });
    await waitFor(() => expect(region()!.querySelector('[role="radio"]')).not.toBeNull());
    fireEvent.click(region()!.querySelector('[role="radio"]')!);
    await waitFor(() => expect(button("Continue")!.disabled).toBe(false));
    fireEvent.click(button("Continue")!);
    await waitFor(() => expect(world.sent, "the answer is sent").toHaveLength(1));
    await settle();
    expect(world.sent).toEqual([JSON.stringify({ selected: [{ id: RETRY, title: "Odd" }] })]);
    expect(steps.reads).toBe(1);
  });
});
