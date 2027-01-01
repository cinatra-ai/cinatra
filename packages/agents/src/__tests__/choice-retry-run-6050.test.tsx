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
  gates: {} as Record<string, { inputSchema?: Record<string, unknown>; values?: Record<string, unknown> }>,
  claims: {} as Record<string, unknown>,
  // Why each read of the list was refused: the action answers every error alike.
  refusals: [] as string[],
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
/** The record of a pause as the real writer stores it. */
async function storeGate(gate: Parameters<typeof import("../store").writeDurableHitlGateArtifact>[0]) {
  const { writeDurableHitlGateArtifact } = await vi.importActual<typeof import("../store")>("../store");
  await writeDurableHitlGateArtifact(gate, {
    query: async (_text, row) => {
      world.gates[gate.reviewTaskId] = { inputSchema: JSON.parse(row[3] as string), values: JSON.parse(row[4] as string) };
      return [];
    },
  });
}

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
    writeDurableHitlGateArtifact: vi.fn((gate: Parameters<typeof storeGate>[0]) => storeGate(gate)),
    transitionRunStatus: vi.fn(async (runId: string, from: AgentRunStatus, to: AgentRunStatus) => {
      if (world.run.status !== from) throw new RunTransitionError("stale_from_status", `the run is ${world.run.status}`);
      world.run.status = to;
      world.claimed = false;
      await dispatchRunWaitTransition({ runId, from, to, humanWaitGate: false });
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
  releasePauseClaim: vi.fn(async () => {
    world.claimed = false;
    return "released";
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
  recordSuccessfulContinue: vi.fn(async () => {}),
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
// Setup approval takes its own road, past the claim and the send. It succeeds
// here, so a request that gets that far is seen and is not hidden by an error.
vi.mock("../resume-run-from-setup-approval", () => ({ resumeRunFromSetupApproval: vi.fn(async () => undefined) }));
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
  approveReviewTask: async (...args: [string, unknown?, string?, (Record<string, unknown> | null)?]) => {
    const { approveReviewTaskInternal } = await import("../review-task-actions");
    await approveReviewTaskInternal(args[0], "user-1", args[1], args[2], args[3]);
  },
  readListAgain: async (id: string) => {
    const { approveReviewTaskInternal } = await import("../review-task-actions");
    await approveReviewTaskInternal(id, "user-1", undefined, undefined, undefined, undefined, undefined, { readListAgain: true })
      .catch((error: Error) => { world.refusals.push(error.message); throw error; });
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
import { buildSchemaFieldGatePayload } from "../hitl-gate-submit";
import { approveReviewTask, readListAgain } from "../hitl-actions";
import { captureHitlPromptForContinue, recordSuccessfulContinue } from "../agent-run-hitl-prompts";
import { __resetRegistryCacheForTests, compileOasAgentJson } from "../oas-compiler";
import { SCHEMA_FIELD_FALLBACK_RENDERER_ID } from "../agent-builder-ids";
import { AgentHitlScreenCard } from "../agent-hitl-screen-card";
import { LifecycleCardSurfaceProvider } from "../lifecycle-card-runtime";
import { dispatchRunWaitTransition, setRunWaitNotifier } from "../run-wait-notifier";
import { choiceRetryPayload, CHOICE_RETRY_RECORD_KEY, isChoiceRetryRecord } from "../orchestrator-gate-predicate";
import { readChoiceRows } from "@cinatra-ai/agent-ui-protocol/choice-translator";
import { GATE_SIGNED_CHOICE_NODE } from "../gate-keys-not-from-run-inputs";
import { ensureDefaultFieldRenderersRegistered } from "../register-default-renderers";
import type { AgentRunStatus } from "../run-status";
import type { AgentRunRecord } from "../store";

configure({ asyncUtilTimeout: 10_000 });

type Case = { name: string; reads: unknown[]; pauses: Array<Record<string, unknown>> };
type FlowDoc = {
  control_flow_connections: Array<{ from_node: { $component_ref: string }; to_node: { $component_ref: string }; from_branch?: string }>;
  data_flow_connections: Array<{ destination_input: string }>;
  $referenced_components: Record<string, {
    mapping?: Record<string, string>;
    inputs?: Array<{ title: string }>;
    metadata?: { cinatra?: { choice?: Record<string, unknown>; inputMessageSchema?: Record<string, unknown> } };
  }>;
};
type PauseOptions = {
  rowsFrom?: string;
  pendingApproval?: Record<string, unknown>;
  runInputs?: Record<string, unknown>;
  noHistory?: boolean;
  schema?: Record<string, unknown>;
  /** The stored steps, changed before the run pauses. */
  steps?: (steps: Array<Record<string, unknown>>) => Array<Record<string, unknown>>;
};
const FIXTURE = path.resolve(__dirname, "fixtures/choice-retry-run.json");
const fixture = JSON.parse(readFileSync(FIXTURE, "utf8")) as { flow: FlowDoc; cases: Case[] };
const caseOf = (name: string) => fixture.cases.find((c) => c.name === name)!;
const RETRY = "read the quills again";
const RUN = "run-q-1";
const CTX = "ctx-q-1";
const KEY = "attest-key-under-test";

/** The runtime's stand-in: each read gives the case's next pause, and an answer takes the branch the document maps it to. */
function serveFlow(doc: FlowDoc, pauses: Case["pauses"], opts: PauseOptions) {
  const steps = { reads: 0 };
  const read = () => {
    const taskId = `task-${++steps.reads}`;
    const sig = createHmac("sha256", KEY).update(`g1\n${CTX}\n${taskId}\npick_quill`).digest("hex");
    return {
      id: taskId,
      contextId: CTX,
      status: { state: "input-required", message: { parts: [] } },
      ...(opts.pendingApproval ? { metadata: { pendingApproval: opts.pendingApproval } } : {}),
      history: opts.noHistory ? [] : [{
        role: "agent",
        parts: steps.reads > pauses.length ? [] : [{ kind: "text", text: JSON.stringify(pauses[steps.reads - 1]) }],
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
async function startRun(name: string, opts: PauseOptions & { declared?: boolean; pauses?: Case["pauses"]; mount?: boolean } = {}) {
  const doc = structuredClone(fixture.flow);
  const gate = doc.$referenced_components.pick_quill!;
  const choice = gate.metadata!.cinatra!.choice!;
  if (opts.rowsFrom) {
    gate.inputs![0]!.title = opts.rowsFrom;
    choice.rowsFrom = opts.rowsFrom;
    doc.data_flow_connections.find((edge) => edge.destination_input === "candidates")!.destination_input = opts.rowsFrom;
  }
  if (opts.schema) gate.metadata!.cinatra!.inputMessageSchema = opts.schema;
  if (opts.runInputs) world.run.inputParams = opts.runInputs;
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
  if (opts.steps) world.policy = { ...(world.policy as object), steps: opts.steps((world.policy as { steps: Array<Record<string, unknown>> }).steps) };
  const served = serveFlow(doc, opts.pauses ?? caseOf(name).pauses, opts);
  await handleWayflowTaskState({
    authority: { orgId: "org-1", can: () => true }, runId: RUN,
    run: { ...world.run } as unknown as AgentRunRecord, fromStatus: "running", task: served.read() as never,
  });
  if (opts.mount === false) return served;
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
  Object.assign(world, { latestTask: null, claimed: false, stream: [], deliver: null, sent: [], answer: null, gates: {}, claims: {}, refusals: [] });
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
    expect(region()?.textContent ?? "").toContain("This review is no longer open");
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

describe("cinatra#7457: reading an empty list again", () => {
  const empty = caseOf("empty").pauses[1]!;
  const rows = caseOf("rows").pauses[1]!;
  const failed = caseOf("rows").pauses[0]!;
  const task = "wayflow-task-1";
  const age = (id = task) => Object.assign(world.gates[id]!, { materializedAt: new Date(Date.now() - 30_000).toISOString() });

  beforeEach(async () => {
    vi.doMock("@/lib/artifacts/run-artifact-materializer", () => ({ materializeRunArtifacts: async () => [] }));
    vi.doMock("../run-produced-review-hold", () => ({ isParkedOnProducedReview: vi.fn(() => false), holdRunForProducedReview: async () => ({ held: false, reason: "no-review" }) }));
    vi.spyOn(await import("../run-send-fence"), "writeFencedHitlGateArtifact").mockImplementation(async (gate) => {
      await storeGate(gate);
      Object.assign(world.gates[gate.reviewTaskId]!, { materializedAt: new Date().toISOString() });
    });
    vi.spyOn(await import("../agent-hitl-screen-actions"), "getAgentHitlScreenStateAction").mockImplementation(async () => ({
      state: "asking", runId: RUN, screenRef: null,
      gate: {
        reviewTaskId: `wayflow-${world.run.a2aTaskId}`, xRenderer: SCHEMA_FIELD_FALLBACK_RENDERER_ID,
        inputSchema: { type: "object", properties: {} }, currentValues: { stepNumber: 1 }, fieldName: null,
      },
    }));
  });
  afterEach(() => {
    vi.doUnmock("@/lib/artifacts/run-artifact-materializer");
    vi.doUnmock("../run-produced-review-hold");
    vi.restoreAllMocks();
    setRunWaitNotifier(null);
  });

  /** The read is refused, once and for this reason. */
  async function expectRefused(why: string | RegExp, id = task) {
    world.refusals = [];
    expect(await readListAgain(id)).toEqual({ ok: false });
    expect(world.refusals).toEqual([typeof why === "string" ? why : expect.stringMatching(why)]);
  }
  const NO_LIST = "No list to read";

  /** The run waits at its n-th pause. The pause is drawn a moment earlier, and an answer in that moment is refused. */
  const waitsAt = (n: number) => waitFor(() => expect(world.run).toMatchObject({ status: "pending_approval", a2aTaskId: `task-${n}` }));

  async function pause(pauses: Case["pauses"], declared = true, opts: PauseOptions = {}) {
    await startRun("empty", { ...opts, pauses, declared, mount: false });
    Object.assign(world.gates[task]!, { materializedAt: new Date().toISOString() });
    expect(world.run.status).toBe("pending_approval");
  }

  function open(chat = false, wireRef: string | null = "quills") {
    const panel = <AgenticRunPanel runId={RUN} initialStatus="pending_approval" initialError={null} initialMessages={[]} agUiEnabled templateId="tmpl-1" />;
    return render(chat ? (
      <LifecycleCardSurfaceProvider host="chat_thread">
        <AgentHitlScreenCard runId={RUN} wireRef={wireRef} />
        {panel}
      </LifecycleCardSurfaceProvider>
    ) : panel);
  }

  const sources = [
    { source: "ordinary", rowsFrom: "candidates" },
    { source: "output", rowsFrom: "output" },
    { source: "stepNumber", rowsFrom: "stepNumber" },
    { source: "run input", rowsFrom: "candidates", runInputs: rows },
    { source: "pending approval", rowsFrom: "candidates", pendingApproval: { candidates: [] } },
  ];
  const messages = [
    { content: "rows", value: rows.candidates, expected: "rows" },
    { content: "[]", value: [], expected: "empty" },
    { content: "null", value: null, expected: "empty" },
    { content: "missing", value: undefined, expected: "unread" },
    { content: "text", value: "unreadable", expected: "unread" },
  ];
  const cases = sources.flatMap((source) => messages.flatMap((message) =>
    ["screen", "automatic", "direct"].map((reader) => ({ ...source, ...message, reader })),
  ));

  it.each(cases)("$source / $content / $reader sees $expected", async (test) => {
    const { rowsFrom, value, expected, reader } = test;
    const message = value === undefined ? {} : { [rowsFrom]: value };
    await pause([message, { [rowsFrom]: rows.candidates }], true, test);
    const drawn = expected === "rows" ? "Swan" : expected === "empty" ? "No quill yet." : "This list could not be read.";
    if (reader === "screen") {
      open();
      await waitFor(() => expect(region()?.textContent).toContain(drawn));
      if (expected === "unread") expect(button("Try again")).toBeDefined();
      expect(world.sent).toEqual([]);
      return;
    }
    age();
    const retry = expected === "empty";
    if (reader === "direct") {
      if (retry) expect(await readListAgain(task)).toEqual({ ok: true });
      else await expectRefused(NO_LIST);
    } else {
      open();
      await waitFor(() => expect(region()?.textContent).toContain(retry ? "Swan" : drawn));
      await settle();
    }
    expect(world.sent).toEqual(retry ? [RETRY] : []);
  });

  it("shows a failed read and refuses pending approval alone without history", async () => {
    await pause([], true, { noHistory: true, pendingApproval: { candidates: [] } });
    expect(world.gates[task]?.inputSchema).not.toHaveProperty(GATE_SIGNED_CHOICE_NODE);
    open();
    await waitFor(() => expect(alertText()).toContain("This list could not be read."));
    expect(button("Try again")).toBeDefined();
    age();
    await expectRefused(NO_LIST);
    expect(world.sent).toEqual([]);
    const { isParkedOnProducedReview } = await import("../run-produced-review-hold");
    expect(isParkedOnProducedReview).toHaveBeenCalled();
  });

  it("takes the host's mark off a schema when the verified node has no message text", async () => {
    await pause([], true, {
      schema: { type: "object", [GATE_SIGNED_CHOICE_NODE]: "pick_quill" },
      pendingApproval: { candidates: [] },
    });
    expect(world.gates[task]?.inputSchema).not.toHaveProperty(GATE_SIGNED_CHOICE_NODE);
    age();
    await expectRefused(NO_LIST);
    expect(world.sent).toEqual([]);
  });

  it("refuses a message whose node verifies only after the pause", async () => {
    vi.stubEnv("CINATRA_CONTEXT_ATTEST_KEY", "wrong-at-pause");
    await pause([{ candidates: [] }, rows]);
    vi.stubEnv("CINATRA_CONTEXT_ATTEST_KEY", KEY);
    expect(world.claims["task-1"]).toBeDefined();
    expect(world.gates[task]?.inputSchema).not.toHaveProperty(GATE_SIGNED_CHOICE_NODE);
    age();
    await expectRefused(NO_LIST);
    expect(world.sent).toEqual([]);
  });

  it("reads an empty list again when the claim of its step is gone", async () => {
    await pause([empty, rows]);
    age();
    world.claims = {};
    expect(await readListAgain(task)).toEqual({ ok: true });
    expect(world.sent).toEqual([RETRY]);
  });

  it.each(["the schema of the step", "the pending approval"])("takes the host's mark off %s when the pause is no list step", async (source) => {
    // The step cannot be told when the run pauses, and its place names a step that is no list.
    vi.stubEnv("CINATRA_CONTEXT_ATTEST_KEY", "wrong-at-pause");
    const marked = { type: "object", [GATE_SIGNED_CHOICE_NODE]: "pick_quill" };
    await pause([{ candidates: [] }, rows], true, {
      ...(source === "the pending approval" ? { pendingApproval: marked } : {}),
      steps: ([list]) => [
        { stepNumber: 1, requiresApproval: true, firesRendererGate: true, xRenderer: SCHEMA_FIELD_FALLBACK_RENDERER_ID, ...(source === "the pending approval" ? {} : { inputMessageSchema: marked }) },
        { ...list, stepNumber: 2, firesRendererGate: false },
      ],
    });
    vi.stubEnv("CINATRA_CONTEXT_ATTEST_KEY", KEY);
    expect(world.gates[task]?.inputSchema).toMatchObject({ type: "object" });
    expect(world.gates[task]?.inputSchema).not.toHaveProperty(GATE_SIGNED_CHOICE_NODE);
    age();
    await expectRefused(NO_LIST);
    expect(world.sent).toEqual([]);
  });

  it("draws the new rows in the chat when the return also read the screen between the two pauses", async () => {
    const { getAgentHitlScreenStateAction } = await import("../agent-hitl-screen-actions");
    const asking = vi.mocked(getAgentHitlScreenStateAction).getMockImplementation()!;
    // As the server answers: a run that is not waiting asks nothing.
    vi.mocked(getAgentHitlScreenStateAction).mockImplementation(async (input) =>
      world.run.status === "pending_approval" ? asking(input) : { state: "none" } as never);
    await pause([empty, rows]);
    // With no signal of a waiting step the card reads once for each event and repeats nothing by itself.
    open(true, null);
    const card = () => document.querySelector('[data-lifecycle-card="agent_hitl_screen"] [data-a2ui-gate-surface]');
    await waitFor(() => expect(card()?.textContent).toContain("No quill yet."));
    age();
    const branch = world.answer!;
    let deliver!: () => void;
    world.answer = (text) => new Promise((resolve) => { deliver = () => resolve(branch(text)); });
    fireEvent.focus(window);
    await waitFor(() => expect(world.run.status).toBe("running"));
    fireEvent.focus(window);
    await waitFor(() => expect(card(), "the list leaves the screen while the run works").toBeNull());
    await act(async () => deliver());
    await waitFor(() => expect(card()?.textContent ?? "").toContain("Swan"));
    expect(world.sent).toEqual([RETRY]);
  });

  const swan = { id: "q-2", title: "Swan" };
  const swans = (count: number) => Array.from({ length: count }, (_, i) => (i === 0 ? swan : { id: `q-${i + 2}`, title: `Quill ${i}` }));
  const seeSwanOffered = async () => {
    open();
    await waitFor(() => expect(region()?.querySelector('[role="radio"]') ?? null, "the picker offers rows").not.toBeNull());
    expect(region()!.textContent).toContain(swan.title);
  };
  const pickSwan = (title = swan.title, id = swan.id) => {
    const selected = [{ id, title }];
    return approveReviewTask(task, { approved: true, selected, userResponse: JSON.stringify({ selected }) });
  };

  it.each([
    { what: "201 rows", candidates: swans(201) },
    { what: "a row id of 129 characters", candidates: [swan, { id: "q".repeat(129), title: "Quill" }] },
    { what: "a title of 2001 characters", candidates: [swan, { id: "q-3", title: "q".repeat(2001) }] },
    { what: "a detail of 2001 characters", candidates: [{ ...swan, detail: "q".repeat(2001) }] },
    { what: "more bytes than one frame holds", candidates: swans(181).map((quill, i) => (i === 0 ? quill : { ...quill, title: "\u20ac".repeat(2000) })) },
    { what: "201 rows and one id twice", candidates: [...swans(200), swan] },
    { what: "201 rows and a row that is no object", candidates: [...swans(200), "Quill"] },
    { what: "201 rows and a row id that is no text", candidates: [...swans(200), { id: 7, title: "Quill" }] },
    { what: "201 rows and a title that is no text", candidates: [...swans(200), { id: "q-999", title: 7 }] },
    { what: "201 rows and a detail that is no text", candidates: [...swans(200), { id: "q-999", title: "Quill", detail: 7 }] },
    { what: "one id twice", candidates: [swan, swan] },
  ])("a list with $what shows the failed read, takes no pick and can be read again", async ({ candidates }) => {
    await pause([{ candidates }, { candidates: [{ id: "q-7", title: "Heron" }] }]);
    open();
    await waitFor(() => expect(alertText()).toContain("This list could not be read."));
    await expect(pickSwan()).rejects.toThrow(/not one of the step's rows/);
    expect(world.sent).toEqual([]);
    await nextPause(2, await pressTryAgain());
    await waitFor(() => expect(region()?.querySelector('[role="radio"]') ?? null, "the list read again is offered").not.toBeNull());
    expect(region()!.textContent).toContain("Heron");
    expect(world.sent).toEqual([RETRY]);
  });

  it("a list that is too large takes no pick after the claim of its step is gone", async () => {
    await pause([{ candidates: swans(201) }]);
    delete world.claims["task-1"];
    world.answer = () => ({ id: "done", contextId: CTX, status: { state: "completed" }, history: [] });
    await expect(pickSwan()).rejects.toThrow(/not one of the step's rows/);
    expect(world.sent).toEqual([]);
  });

  it.each([
    { source: "a list whose step claim is gone", rowsFrom: "candidates", claimGone: true },
    { source: "a list named output", rowsFrom: "output", claimGone: false },
    { source: "a list named stepNumber", rowsFrom: "stepNumber", claimGone: false },
  ])("$source takes the pick of a shown row and no other", async ({ rowsFrom, claimGone }) => {
    await pause([{ [rowsFrom]: rows.candidates }], true, { rowsFrom });
    await seeSwanOffered();
    if (claimGone) delete world.claims["task-1"];
    world.answer = () => ({ id: "done", contextId: CTX, status: { state: "completed" }, history: [] });
    await expect(pickSwan("Cygnet")).rejects.toThrow(/not one of the step's rows/);
    expect(world.sent).toEqual([]);
    await expect(pickSwan(swan.title, "q-999")).rejects.toThrow(/not one of the step's rows/);
    expect(world.sent).toEqual([]);
    expect(await pickSwan()).toEqual({ ok: true });
    expect(world.sent).toEqual([JSON.stringify({ selected: [swan] })]);
  });

  // red-first-pin: a step that asks for no pick takes an empty answer to a list it could not read
  it("a step that asks for no pick takes an empty answer to a list it could not read", async () => {
    const steps = (compiled: Array<Record<string, unknown>>) =>
      compiled.map((step) => (step.choice ? { ...step, choice: { ...(step.choice as object), minSelected: 0 } } : step));
    await pause([{ candidates: [swan, swan] }], true, { steps });
    world.answer = () => ({ id: "done", contextId: CTX, status: { state: "completed" }, history: [] });
    expect(await approveReviewTask(task, { approved: true, selected: [], userResponse: JSON.stringify({ selected: [] }) })).toEqual({ ok: true });
    expect(world.sent).toEqual([JSON.stringify({ selected: [] })]);
  });

  it.each([1, 201])("a record without the signed message offers no row of %i candidates", async (count) => {
    await pause([], true, { noHistory: true, pendingApproval: { candidates: swans(count) } });
    expect(world.gates[task]?.inputSchema).not.toHaveProperty(GATE_SIGNED_CHOICE_NODE);
    open();
    await waitFor(() => expect(alertText()).toContain("This list could not be read."));
    world.answer = () => ({ id: "done", contextId: CTX, status: { state: "completed" }, history: [] });
    await expect(pickSwan()).rejects.toThrow(/not one of the step's rows/);
    expect(world.sent).toEqual([]);
  });

  it("a record that marks the message of another step offers no row", async () => {
    await pause([{ candidates: rows.candidates }]);
    await seeSwanOffered();
    world.gates[task]!.inputSchema![GATE_SIGNED_CHOICE_NODE] = "another_step";
    world.answer = () => ({ id: "done", contextId: CTX, status: { state: "completed" }, history: [] });
    await expect(pickSwan()).rejects.toThrow(/not one of the step's rows/);
    expect(world.sent).toEqual([]);
  });

  // red-first-pin: a list of 200 rows takes the pick of a shown row
  it("a list of 200 rows takes the pick of a shown row", async () => {
    await pause([{ candidates: swans(200) }]);
    await seeSwanOffered();
    world.answer = () => ({ id: "done", contextId: CTX, status: { state: "completed" }, history: [] });
    await expect(pickSwan("Cygnet")).rejects.toThrow(/not one of the step's rows/);
    await expect(pickSwan(swan.title, "q-999")).rejects.toThrow(/not one of the step's rows/);
    expect(world.sent).toEqual([]);
    expect(await pickSwan()).toEqual({ ok: true });
    expect(world.sent).toEqual([JSON.stringify({ selected: [swan] })]);
  });

  const row = { id: "q-2", title: "Swan" };
  it.each([
    { name: "array", message: "[[]]", rowsFrom: "0", minSelected: 1 },
    { name: "invalid JSON", message: "no JSON", rowsFrom: "candidates", minSelected: 1 },
    { name: "too few rows", message: JSON.stringify({ candidates: [row] }), rowsFrom: "candidates", minSelected: 2 },
    { name: "duplicate row", message: JSON.stringify({ candidates: [row, row] }), rowsFrom: "candidates", minSelected: 1 },
  ])("readChoiceRows reports $name as unread", ({ message, rowsFrom, minSelected }) => {
    expect(readChoiceRows(message, { rowsFrom, minSelected })).toEqual({ state: "unread" });
  });

  it.each(["chat", "run page"])("reload in the %s reads the new quill and sends the pick", async (host) => {
    const pauses = [empty];
    await pause(pauses);
    const page = open(host === "chat");
    await waitFor(() => expect(region()?.textContent).toContain("No quill yet."));
    await settle();
    expect(world.sent).toEqual([]);
    page.unmount();
    pauses.push(rows);
    age();
    open(host === "chat");
    await waitFor(() => expect(region()?.textContent).toContain("Swan"));
    if (host === "chat") expect(region()?.closest('[data-lifecycle-card="agent_hitl_screen"]')).toBeTruthy();
    expect(captureHitlPromptForContinue).not.toHaveBeenCalled();
    const branch = world.answer!;
    world.answer = (text) => {
      const next = branch(text) as { id: string };
      return next.id === "task-done" ? { ...next, status: { state: "completed" } } : next;
    };
    await waitsAt(2);
    fireEvent.click(region()!.querySelectorAll('[role="radio"]')[1]!);
    await waitFor(() => expect(button("Continue")?.disabled).toBe(false));
    fireEvent.click(button("Continue")!);
    await waitFor(() => expect(world.run.status).toBe("completed"));
    expect(world.sent).toEqual([RETRY, JSON.stringify({ selected: [{ id: "q-2", title: "Swan" }] })]);
  });

  it("a fresh empty pause waits for a return after thirty seconds", async () => {
    await pause([{ candidates: [] }, empty, rows]);
    age();
    open();
    await waitFor(() => expect(world.run.a2aTaskId).toBe("task-2"));
    await settle();
    fireEvent.focus(window);
    await settle();
    expect(world.sent).toEqual([RETRY]);
    expect(region()?.textContent).toContain("No quill yet.");
    age("wayflow-task-2");
    fireEvent(document, new Event("visibilitychange"));
    await waitFor(() => expect(region()?.textContent).toContain("Swan"));
    expect(world.sent).toEqual([RETRY, RETRY]);
    expect(toast.error).not.toHaveBeenCalled();
  });

  it("ignores focus during a send and after unmount, and leaves a failed request quiet", async () => {
    await pause([empty, rows]);
    age();
    let fail!: (reason: Error) => void;
    const pending = new Promise<void>((_, reject) => { fail = reject; });
    const send = vi.spyOn(await import("../actions"), "readListAgain")
      .mockReturnValueOnce(pending)
      .mockRejectedValueOnce(new Error("still offline"));
    const page = open();
    await waitFor(() => expect(send).toHaveBeenCalledTimes(1));
    fireEvent.focus(window);
    fireEvent(document, new Event("visibilitychange"));
    expect(send).toHaveBeenCalledTimes(1);
    fail(new Error("offline"));
    await settle();
    expect(region()?.textContent).toContain("No quill yet.");
    expect(toast.error).not.toHaveBeenCalled();
    fireEvent.focus(window);
    await settle();
    expect(send).toHaveBeenCalledTimes(2);
    page.unmount();
    fireEvent.focus(window);
    fireEvent(document, new Event("visibilitychange"));
    expect(send).toHaveBeenCalledTimes(2);
  });

  it("two tabs sharing a pause get one read and a quiet refusal", async () => {
    await pause([empty, rows]);
    age();
    const gate = () => {
      let open!: () => void;
      return { passed: new Promise<void>((resolve) => (open = resolve)), open: () => open() };
    };
    // The first tab is held twice: when it has claimed the pause, and when its request is on its way.
    const claimed = gate();
    const onItsWay = gate();
    const move = vi.mocked((await import("../store")).transitionRunStatus);
    const moveNow = move.getMockImplementation()!;
    move.mockImplementationOnce(async (...args) => { await claimed.passed; return moveNow(...args); });
    const answer = world.answer!;
    world.answer = async (text) => { await onItsWay.passed; return answer(text); };
    const first = readListAgain(task);
    await vi.waitFor(() => expect(world.claimed).toBe(true));
    await expectRefused(`WayFlow approval rejected: gate task-1 on run ${RUN} is being answered by another request`);
    expect(world.sent).toEqual([]);
    claimed.open();
    await vi.waitFor(() => expect(world.sent).toEqual([RETRY]));
    await expectRefused(`WayFlow approval rejected: run ${RUN} is not pending_approval (status: running)`);
    onItsWay.open();
    expect(await first).toEqual({ ok: true });
    expect(world.sent).toEqual([RETRY]);
    // Only the second tab was refused.
    expect(world.refusals).toHaveLength(1);
    expect(world.run).toMatchObject({ status: "pending_approval", a2aTaskId: "task-2" });
    expect(captureHitlPromptForContinue).not.toHaveBeenCalled();
  });

  it("a reader without approval rights leaves the empty gate open", async () => {
    await pause([empty, rows]);
    age();
    const access = vi.spyOn(await import("../auth-policy"), "enforceRunAccess").mockResolvedValueOnce(undefined).mockRejectedValueOnce(new Error("view only"));
    const { approveReviewTaskInternal } = await import("../review-task-actions");
    vi.spyOn(await import("../actions"), "readListAgain").mockImplementationOnce((id) =>
      approveReviewTaskInternal(id, "viewer", undefined, undefined, null, { actorType: "human", source: "ui", userId: "viewer" }, undefined, { readListAgain: true }));
    open();
    await waitFor(() => expect(access.mock.calls.map((call) => call[2])).toEqual(["execute", "approveHitl"]));
    await settle();
    expect(region()?.textContent).toContain("No quill yet.");
    expect(world.run).toMatchObject({ status: "pending_approval", a2aTaskId: "task-1" });
    expect((await import("../run-pause-claim")).claimPause).not.toHaveBeenCalled();
    expect(world.sent).toEqual([]);
    expect(captureHitlPromptForContinue).not.toHaveBeenCalled();
    expect(toast.error).not.toHaveBeenCalled();
  });

  it.each([rows, empty])("refuses a filled list or a step without retry %#", async (first) => {
    await pause([first, rows], first === rows);
    age();
    open();
    await waitFor(() => expect(region()?.textContent).toContain(first === rows ? "Swan" : "No quill yet."));
    fireEvent.focus(window);
    await settle();
    expect(world.sent).toEqual([]);
    await expectRefused(NO_LIST);
    expect(captureHitlPromptForContinue).not.toHaveBeenCalled();
  });

  it("an automatic read that returns no list draws the failed read with Try again", async () => {
    await pause([empty, failed, rows]);
    age();
    open();
    await waitFor(() => expect(alertText()).toContain("This list could not be read."));
    expect(world.sent).toEqual([RETRY]);
    await waitsAt(2);
    await pressTryAgain();
    await waitFor(() => expect(region()?.textContent).toContain("Swan"));
    expect(world.sent).toEqual([RETRY, RETRY]);
  });

  it.each(["setup", "fresh", "unverified"])("refuses a %s gate before claiming it", async (kind) => {
    await pause([empty, rows]);
    if (kind !== "fresh") age();
    const node = world.gates[task]!.inputSchema![GATE_SIGNED_CHOICE_NODE];
    if (kind === "unverified") delete world.gates[task]!.inputSchema![GATE_SIGNED_CHOICE_NODE];
    await expectRefused(NO_LIST, kind === "setup" ? `setup-${RUN}` : task);
    expect((await import("../run-pause-claim")).claimPause).not.toHaveBeenCalled();
    expect((await import("../resume-run-from-setup-approval")).resumeRunFromSetupApproval).not.toHaveBeenCalled();
    expect((await import("@/lib/background-jobs")).enqueueBackgroundJob).not.toHaveBeenCalled();
    expect(captureHitlPromptForContinue).not.toHaveBeenCalled();
    expect(world.sent).toEqual([]);
    // Nothing else stood in the way: with this one thing put right, the list is read.
    if (kind === "fresh") age();
    if (kind === "unverified") world.gates[task]!.inputSchema![GATE_SIGNED_CHOICE_NODE] = node;
    expect(await readListAgain(task)).toEqual({ ok: true });
    expect(world.sent).toEqual([RETRY]);
  });

  it("keeps both form fields on a normal answer", async () => {
    await pause([empty]);
    world.policy = { steps: [] };
    const values = { readListAgain: true, choiceAutoRead: true };
    const schema = { type: "object", properties: { readListAgain: { type: "boolean" }, choiceAutoRead: { type: "boolean" } } };
    Object.assign(world.gates[task]!, { inputSchema: schema });
    world.answer = () => ({ id: "done", contextId: CTX, status: { state: "completed" }, history: [] });
    expect(await approveReviewTask(task, buildSchemaFieldGatePayload({ schema, next: values }))).toEqual({ ok: true });
    expect(captureHitlPromptForContinue).toHaveBeenCalledWith(expect.objectContaining({ submittedValues: values }));
  });

  function watchWait() {
    const calls: string[] = [];
    setRunWaitNotifier({
      onLeaveHumanWait() { calls.push("leave"); },
      onEnterHumanWait() { calls.push("enter"); },
      onHumanWaitFailed() { calls.push("failed"); },
    });
    return calls;
  }

  it.each([
    ["rows", rows], ["empty again", empty], ["failed list", failed], ["Try again", rows],
  ] as const)("leaves and enters the wait for %s", async (kind, next) => {
    const manual = kind === "Try again";
    await pause([manual ? failed : empty, next]);
    age();
    const calls = watchWait();
    const answer = world.answer!;
    world.answer = text => {
      expect(world.run.status).toBe("running");
      expect(calls).toEqual(["leave"]);
      return answer(text);
    };
    expect(await (manual ? approveReviewTask(task, choiceRetryPayload(RETRY)) : readListAgain(task))).toEqual({ ok: true });
    expect(world.run).toMatchObject({ status: "pending_approval", a2aTaskId: "task-2" });
    expect(calls).toEqual(["leave", "enter"]);
    expect(captureHitlPromptForContinue).toHaveBeenCalledTimes(manual ? 1 : 0);
    expect(recordSuccessfulContinue).toHaveBeenCalledTimes(manual ? 1 : 0);
  });

  it("announces the next step when the flow waits at another node", async () => {
    await pause([empty]);
    age();
    const calls = watchWait();
    const node = "pick_ink";
    const sig = createHmac("sha256", KEY).update(`g1\n${CTX}\ntask-2\n${node}`).digest("hex");
    world.answer = () => ({
      id: "task-2", contextId: CTX, status: { state: "input-required", message: { parts: [] } },
      history: [{
        role: "agent", parts: [{ kind: "text", text: "{}" }],
        metadata: { cinatra_gate_node: { node, attestation: `g1:${sig}` } },
      }],
    });
    expect(await readListAgain(task)).toEqual({ ok: true });
    expect(world.sent).toEqual([RETRY]);
    expect(world.run).toMatchObject({ status: "pending_approval", a2aTaskId: "task-2" });
    expect(calls).toEqual(["leave", "enter"]);
    expect(captureHitlPromptForContinue).not.toHaveBeenCalled();
  });

  it("leaves the pause intact when the status change is rejected", async () => {
    await pause([empty, rows]);
    age();
    const calls = watchWait();
    vi.mocked((await import("../store")).transitionRunStatus).mockRejectedValueOnce(new Error("sender died"));
    await expectRefused("sender died");
    // The claim is given back, so the pause can be answered again.
    expect((await import("../run-pause-claim")).releasePauseClaim).toHaveBeenCalledTimes(1);
    expect(world.run).toMatchObject({ status: "pending_approval", a2aTaskId: "task-1" });
    expect(calls).toEqual([]);
    expect(world.sent).toEqual([]);
    expect(captureHitlPromptForContinue).not.toHaveBeenCalled();
    expect(await readListAgain(task)).toEqual({ ok: true });
    expect(world.sent).toEqual([RETRY]);
    expect(world.run).toMatchObject({ status: "pending_approval", a2aTaskId: "task-2" });
    expect(calls).toEqual(["leave", "enter"]);
  });

  it.each(["completed", "failed", "send failed"])("matches an ordinary answer when %s", async (result) => {
    const { settlePauseSend } = await import("../run-pause-claim");
    async function resume(manual: boolean) {
      setRunWaitNotifier(null);
      world.run.status = "running";
      await pause([manual ? failed : empty]);
      age();
      const calls = watchWait();
      world.answer = () => {
        if (result === "send failed") throw new Error("reply lost");
        return { id: "task-done", contextId: CTX, status: { state: result, message: { parts: [] } }, history: [] };
      };
      vi.clearAllMocks();
      Object.assign(world, { sent: [], refusals: [] });
      const outcome = await (manual
        ? approveReviewTask(task, choiceRetryPayload(RETRY)).catch((error: Error) => { world.refusals.push(error.message); return { ok: false }; })
        : readListAgain(task));
      expect(outcome.ok).toBe(result !== "send failed");
      expect(world.refusals).toEqual(result === "send failed" ? ["reply lost"] : []);
      expect(world.sent).toEqual([RETRY]);
      expect(calls).toEqual(["leave"]);
      expect(world.run.status).toBe(result === "send failed" ? "running" : result);
      expect(settlePauseSend).toHaveBeenCalledTimes(1);
      expect(captureHitlPromptForContinue).toHaveBeenCalledTimes(manual ? 1 : 0);
      return { calls, settlement: vi.mocked(settlePauseSend).mock.calls[0]![2] };
    }
    const ordinary = await resume(true);
    if (result === "send failed") expect(ordinary.settlement).toEqual({ sendFailed: true });
    expect(await resume(false)).toEqual(ordinary);
  });
});
