// @vitest-environment jsdom
// red-first-expect: a selection path is not a string of at most 256 characters
/**
 * cinatra#5290: A MADE-UP AGENT WITH A MADE-UP LIST STEP, DRAWN AND ANSWERED END
 * TO END.
 *
 * One chain, each link fed by what the link before gave: the compiler reads the
 * flow document, the pause handler parks the run at its choice step, the host
 * publishes the A2UI surface, the run's stream hook keeps its frames, the run
 * panel draws them, a person picks and answers, and the approve core sends the
 * answer to the flow, which goes on to its next step. The agent, its package
 * and its kind of row are invented: core knows none of these words.
 *
 * Doubled, because it stands outside the chain:
 * - the flow runtime process: `serveFlow` walks the flow document by its own
 *   edges, renders a gate's inputs as the gate's JSON message, signs the pause,
 *   and gives an answer's text to the steps after it;
 * - the network service the flow's request steps call (`SERVICE`);
 * - the database: one run in memory that moves through its states, its pause
 *   claim, the readers and writers of that row, the run's scope and dispatch
 *   checks, and the records of a gate's prompt and its answer;
 * - the event transport: published events go to an in-memory log that an
 *   `EventSource` stand-in delivers as the JSON text a browser would get;
 * - the session and the organisation role read from it;
 * - the panel's surroundings: router, toasts, spinner, prompt field, side reads
 *   (audit, skills, renderer bindings) that take no part in the step.
 */
import React from "react";
import { createHmac } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { act, cleanup, configure, fireEvent, render, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// red-first-pin: a made-up list step is compiled, parked, published, drawn and answered, and the run goes on with the picks
// red-first-pin: fewer picks than the step's minimum are not sent, and the missing pick makes the answer go through
// red-first-pin: a row id the step did not offer is refused, and an offered one is not

vi.mock("@cinatra-ai/sdk-ui", () => ({ LoadingSpinner: () => null, PromptField: () => null }));
const toast = vi.hoisted(() => ({ error: vi.fn(), success: vi.fn(), info: vi.fn() }));
vi.mock("@/lib/cinatra-toast", () => ({ toast }));

type StreamEvent = { name: "message" | "a2ui"; data: string };

/** The run, its event log and the flow runtime, in memory. */
const world = vi.hoisted(() => ({
  run: {} as Record<string, unknown> & { status: string; a2aTaskId: string | null },
  policy: null as unknown,
  latestTask: null as string | null,
  claimed: false,
  stream: [] as StreamEvent[],
  deliver: null as null | ((event: StreamEvent) => void),
  sent: [] as string[],
  answer: null as null | ((text: string) => unknown),
  // The gate records the park writes and the node claims it remembers, read back by the answer.
  gates: {} as Record<string, { inputSchema?: Record<string, unknown>; values?: Record<string, unknown> }>,
  claims: {} as Record<string, unknown>,
}));
const publish = (name: StreamEvent["name"], payload: unknown) => {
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
      id: "tmpl-1", packageName: "@example-org/brindle-agent", sourceType: "internal", approvalPolicy: world.policy,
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
      const text = input.message.parts[0]!.text;
      world.sent.push(text);
      return world.answer!(text);
    },
  })),
  rememberLatestWayflowGateTask: vi.fn(async (_run: string, task: string) => void (world.latestTask = task)),
  rememberWayflowGateTask: vi.fn(async () => undefined),
  rememberWayflowGateNodeClaim: vi.fn(async (_run: string, task: string, claim: unknown) => void (world.claims[task] = claim)),
  resolveWayflowGateNodeClaim: vi.fn(async (_run: string, task: string) => world.claims[task] ?? null),
  rememberAnsweredGateSubmission: vi.fn(async () => undefined),
  resolveRunIdByWayflowTaskId: vi.fn(async (task: string) => (task.startsWith("task-") ? "run-g-1" : null)),
  resolveLatestWayflowGateTaskId: vi.fn(async () => world.latestTask),
}));
// The session read of the action is stood in for; the approve core is the real one.
vi.mock("../actions", () => ({
  approveReviewTask: async (...args: [string, unknown?, string?, (Record<string, unknown> | null)?]) => {
    const { approveReviewTaskInternal } = await import("../review-task-actions");
    await approveReviewTaskInternal(args[0], "user-1", args[1], args[2], args[3]);
  },
  rejectReviewTask: vi.fn(async () => undefined),
}));
vi.mock("../a2a-actions", () => ({ getAgentBuilderTask: vi.fn(async () => null) }));
vi.mock("../server-actions", () => ({
  getFieldRendererContextForAgentBuilderAction: vi.fn(async () => ({ connectedApps: [], gmailAliases: [] })),
  getAuditAvailabilityAction: vi.fn(async () => ({ visible: false, promptCount: 0, skillCount: 0 })),
  getSkillsForAgentAction: vi.fn(async () => []),
  getRuntimeFieldRendererBindingsAction: vi.fn(async () => []),
}));
vi.mock("../agent-ui-override-registry", () => ({ agentUIOverrideRegistry: { resolve: () => null } }));
vi.mock("next/navigation", () => ({ useRouter: () => ({ push: vi.fn(), replace: vi.fn(), refresh: vi.fn() }) }));

import { readA2UiFrame } from "@cinatra-ai/agent-ui-protocol";
import { readA2UiSurface, resolveA2UiAction } from "@cinatra-ai/agent-ui-protocol/surface-reader";
import { AgenticRunPanel } from "../agentic-run-panel";
import { handleWayflowTaskState } from "../execution";
import { choiceGateAnswerFromAction } from "../hitl-gate-submit";
import { __resetRegistryCacheForTests, compileOasAgentJson } from "../oas-compiler";
import { ensureDefaultFieldRenderersRegistered } from "../register-default-renderers";
import type { AgentRunRecord } from "../store";

const RUN = "run-g-1";
const CTX = "ctx-g-1";
const KEY = "attest-key-under-test";
const PACKAGE = "@example-org/brindle-agent";

type Row = { id: string; title: string; detail?: string };
const GLIMMETS: Row[] = [
  { id: "g-1", title: "Amber glimmet", detail: "Hums at dusk" },
  { id: "g-2", title: "Hollow glimmet", detail: "Folds in three" },
  { id: "g-3", title: "Tidal glimmet", detail: "Keeps its own time" },
];

/** The service behind the flow's request steps. The second list is made of the picks it is asked with. */
const SERVICE: Record<string, (input: Record<string, unknown>) => unknown> = {
  glimmet_list: () => GLIMMETS,
  glimmet_mounts: ({ picked }) =>
    (JSON.parse(picked as string) as { selected: Row[] }).selected.map(({ id, title }) => ({ id: `mount-${id}`, title: `Mount for ${title}` })),
};

const ref = (id: string) => ({ $component_ref: id });
const rowsField = (title: string) => ({ title, type: "array", items: { type: "object" } });
const request = (id: string, tool: string, inputs: unknown[]) => ({
  component_type: "ApiNode", id, name: id, url: "{{CINATRA_BASE_URL}}/api/agents/passthrough", http_method: "POST",
  data: { tool }, inputs, outputs: [rowsField("rows")], metadata: { cinatra: { riskClass: "read_only" } },
});
const listStep = (id: string, choice: Record<string, unknown>) => ({
  component_type: "InputMessageNode", id, name: id, inputs: [rowsField("glimmets")], outputs: [{ title: "picked", type: "string" }],
  metadata: { cinatra: { requiresApproval: true, surfaceGateInputs: true, choice: { rowsFrom: "glimmets", ...choice } } },
});
const CHOICE = {
  selection: "several", minSelected: 2, question: "Which glimmets go on the shelf?",
  submitLabel: "Shelve them", emptyText: "No glimmet yet.", errorText: "The glimmets could not be read.",
};
const NEXT_CHOICE = {
  selection: "one", minSelected: 1, question: "Which mount comes first?",
  submitLabel: "Mount it", emptyText: "No mount yet.", errorText: "The mounts could not be read.",
};

const CHAIN = ["start", "list_glimmets", "pick_glimmets", "list_mounts", "pick_mount", "end"];
const data = (from: string, output: string, to: string, input: string) => ({
  component_type: "DataFlowEdge", name: `${from}_to_${to}`,
  source_node: ref(from), source_output: output, destination_node: ref(to), destination_input: input,
});
/** The made-up agent's flow, as an author writes it. */
const FLOW = {
  agentspec_version: "26.1.0", component_type: "Flow", id: "glimmet_flow", name: "Glimmet shelf",
  metadata: { cinatra: { type: "flow", packageName: PACKAGE } },
  inputs: [], outputs: [], start_node: ref("start"), nodes: CHAIN.map(ref),
  control_flow_connections: CHAIN.slice(1).map((to, i) => ({
    component_type: "ControlFlowEdge", name: `${CHAIN[i]}_to_${to}`, from_node: ref(CHAIN[i]!), to_node: ref(to),
  })),
  data_flow_connections: [
    data("list_glimmets", "rows", "pick_glimmets", "glimmets"),
    data("pick_glimmets", "picked", "list_mounts", "picked"),
    data("list_mounts", "rows", "pick_mount", "glimmets"),
  ],
  $referenced_components: {
    start: { component_type: "StartNode", id: "start", name: "Start", inputs: [] },
    list_glimmets: request("list_glimmets", "glimmet_list", []),
    pick_glimmets: listStep("pick_glimmets", CHOICE),
    list_mounts: request("list_mounts", "glimmet_mounts", [{ title: "picked", type: "string" }]),
    pick_mount: listStep("pick_mount", NEXT_CHOICE),
    end: { component_type: "EndNode", id: "end", name: "End", outputs: [] },
  } as Record<string, { component_type: string; data?: { tool: string } }>,
};

/** The runtime's stand-in: walks the document from its start to the next gate, and on from there with each answer. */
function serveFlow(doc: typeof FLOW) {
  const values = new Map<string, unknown>();
  let at = doc.start_node.$component_ref;
  let tasks = 0;
  const inputsOf = (node: string) =>
    Object.fromEntries(doc.data_flow_connections
      .filter((e) => e.destination_node.$component_ref === node)
      .map((e) => [e.destination_input, values.get(`${e.source_node.$component_ref}.${e.source_output}`)]));
  const walk = () => {
    for (;;) {
      at = doc.control_flow_connections.find((e) => e.from_node.$component_ref === at)!.to_node.$component_ref;
      const component = doc.$referenced_components[at]!;
      if (component.component_type === "ApiNode") {
        values.set(`${at}.rows`, SERVICE[component.data!.tool]!(inputsOf(at)));
      } else if (component.component_type === "InputMessageNode") {
        const id = `task-${++tasks}`;
        const signature = createHmac("sha256", KEY).update(`g1\n${CTX}\n${id}\n${at}`).digest("hex");
        return {
          id, contextId: CTX, status: { state: "input-required", message: { parts: [] } },
          history: [{
            role: "agent", parts: [{ kind: "text", text: JSON.stringify(inputsOf(at)) }],
            metadata: { cinatra_gate_node: { node: at, attestation: `g1:${signature}` } },
          }],
        };
      } else {
        throw new Error(`the stand-in has no step for ${at}`);
      }
    }
  };
  world.answer = (text) => {
    values.set(`${at}.picked`, text);
    return walk();
  };
  return { start: walk, at: () => at };
}

configure({ asyncUtilTimeout: 10_000 });

/** Only before a check that nothing happened. A result is waited for itself (`waitFor`), however slow the machine is. */
const settle = () => act(async () => { await new Promise((r) => setTimeout(r, 50)); });
const region = () => document.querySelector<HTMLElement>("[data-a2ui-gate-surface]");
const boxes = (role: "checkbox" | "radio") => Array.from(region()?.querySelectorAll<HTMLElement>(`[role="${role}"]`) ?? []);
// The rows' titles: per control, the element its aria-labelledby names, else the label for it.
const labels = () =>
  Array.from(region()?.querySelectorAll<HTMLElement>('[role="checkbox"], [role="radio"]') ?? []).flatMap((c) => {
    const title = document.getElementById(c.getAttribute("aria-labelledby") ?? "") ?? document.querySelector<HTMLElement>(`label[for="${c.id}"]`);
    return title ? [title] : [];
  });
const button = (text: string) =>
  Array.from(region()?.querySelectorAll<HTMLButtonElement>("button:not([role])") ?? []).find((b) => b.textContent === text);
const pick = (title: string) =>
  fireEvent.click(
    Array.from(region()?.querySelectorAll<HTMLElement>('[role="checkbox"], [role="radio"]') ?? []).find(
      (c) => (document.getElementById(c.getAttribute("aria-labelledby") ?? "") ?? document.querySelector(`label[for="${c.id}"]`))?.textContent === title,
    )!,
  );

/** Compile the flow, run it to its first pause and draw the run's panel. */
async function startRun() {
  __resetRegistryCacheForTests();
  const dir = mkdtempSync(path.join(tmpdir(), "made-up-list-5290-"));
  try {
    const source = path.join(dir, "oas.json");
    writeFileSync(source, JSON.stringify(FLOW));
    const compiled = await compileOasAgentJson({ packageName: PACKAGE, oasSourcePath: source, registryPath: path.join(dir, "components.json") });
    expect(compiled.ok, compiled.ok ? "" : compiled.error).toBe(true);
    if (!compiled.ok) throw new Error("unreachable");
    world.policy = compiled.value.approvalPolicy;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
  const flow = serveFlow(FLOW);
  await handleWayflowTaskState({
    authority: { orgId: "org-1", can: () => true }, runId: RUN,
    run: { ...world.run } as unknown as AgentRunRecord, fromStatus: "running", task: flow.start() as never,
  });
  expect(world.run).toMatchObject({ status: "pending_approval", a2aTaskId: "task-1" });
  render(<AgenticRunPanel runId={RUN} initialStatus="pending_approval" initialError={null} initialMessages={[]} agUiEnabled templateId="tmpl-1" />);
  await waitFor(() => expect(boxes("checkbox"), "the panel draws the step's rows").toHaveLength(GLIMMETS.length));
  return flow;
}

/** The surface the run published, read as the screen reads it, and the answer its button gives for `selected`. */
function publishedSurface() {
  const frames = world.stream.filter((e) => e.name === "a2ui").map((e) => readA2UiFrame(JSON.parse(e.data), RUN));
  const read = readA2UiSurface(frames);
  if (!read.ok) throw new Error(read.reason);
  const components = world.stream.filter((e) => e.name === "a2ui").map((e) => JSON.parse(e.data)).find((m) => "updateComponents" in m)
    .updateComponents.components as Array<{ id: string; component: string; value?: { "@path": string } }>;
  const submit = components.find((c) => c.component === "Button")!.id;
  const selection = components.find((c) => c.component === "ChoicePicker")!.value!["@path"];
  return { press: (selected: string[]) => resolveA2UiAction(read.model, submit, [{ path: selection, selected }]) };
}

/** Delivers the run's log, then each new event, as a browser's `EventSource` does. */
class EventSourceStub {
  onmessage: ((event: MessageEvent<string>) => void) | null = null;
  named: Array<(event: MessageEvent<string>) => void> = [];
  closed = false;
  constructor() {
    const push = (event: StreamEvent) => {
      if (this.closed) return;
      const message = new MessageEvent(event.name, { data: event.data });
      if (event.name === "message") this.onmessage?.(message);
      else for (const handler of this.named) handler(message);
    };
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
  Object.assign(world, { policy: null, latestTask: null, claimed: false, stream: [], deliver: null, sent: [], answer: null, gates: {}, claims: {} });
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

describe("cinatra#5290: a made-up agent's made-up list step, from its declaration to the step after it", () => {
  it("a made-up list step is compiled, parked, published, drawn and answered, and the run goes on with the picks", async () => {
    const flow = await startRun();
    expect(flow.at()).toBe("pick_glimmets");
    // Drawn: the question, each row with its title and detail, several picks, and the host's Continue held below the minimum.
    expect(region()!.textContent).toContain(CHOICE.question);
    expect(labels().map((l) => l.textContent)).toEqual(GLIMMETS.map((g) => g.title));
    for (const { detail } of GLIMMETS) expect(region()!.textContent).toContain(detail);
    expect(boxes("radio")).toHaveLength(0);
    expect(button("Continue")!.disabled).toBe(true);

    const [first, , third] = GLIMMETS as [Row, Row, Row];
    pick(third.title);
    pick(first.title);
    await waitFor(() => expect(button("Continue")!.disabled).toBe(false));
    fireEvent.click(button("Continue")!);
    await waitFor(() => expect(region()?.textContent, "the next step is drawn").toContain(NEXT_CHOICE.question));

    // The flow got the picked ids and titles, once, in the order they were picked.
    expect(world.sent.map((text) => JSON.parse(text))).toEqual([
      { selected: [{ id: third.id, title: third.title }, { id: first.id, title: first.title }] },
    ]);
    // The run went on to the step after, whose rows the service made of that answer, and draws it: a single pick.
    expect(flow.at()).toBe("pick_mount");
    expect(world.run).toMatchObject({ status: "pending_approval", a2aTaskId: "task-2" });
    expect(labels().map((l) => l.textContent)).toEqual([`Mount for ${third.title}`, `Mount for ${first.title}`]);
    expect(boxes("radio")).toHaveLength(2);
    expect(boxes("checkbox")).toHaveLength(0);
    expect(toast.error).not.toHaveBeenCalled();
  });

  it("fewer picks than the step's minimum are not sent, and the missing pick makes the answer go through", async () => {
    const flow = await startRun();
    const [first, second] = GLIMMETS as [Row, Row, Row];
    pick(first.title);
    await settle();
    expect(button("Continue")!.disabled).toBe(true);
    fireEvent.click(button("Continue")!);
    await settle();
    expect(world.sent).toEqual([]);
    expect(flow.at()).toBe("pick_glimmets");
    expect(world.run).toMatchObject({ status: "pending_approval", a2aTaskId: "task-1" });
    // Not the button's state alone: the published surface gives no answer for it either.
    expect(publishedSurface().press([first.id])).toMatchObject({ ok: false });

    pick(second.title);
    await waitFor(() => expect(button("Continue")!.disabled).toBe(false));
    fireEvent.click(button("Continue")!);
    await waitFor(() => expect(region()?.textContent, "the next step is drawn").toContain(NEXT_CHOICE.question));
    expect(world.sent).toHaveLength(1);
    expect(flow.at()).toBe("pick_mount");
  });

  it("a row id the step did not offer is refused, and an offered one is not", async () => {
    await startRun();
    const [first, second] = GLIMMETS as [Row, Row, Row];
    const surface = publishedSurface();
    expect(surface.press([first.id, "g-unoffered"])).toMatchObject({ ok: false });
    // The answer's own reader refuses it too, from the rows the published action carries.
    const pressed = surface.press([first.id, second.id]);
    if (!pressed.ok) throw new Error(pressed.reason);
    const context = Object.fromEntries(pressed.context.map(({ key, value }) => [key, value]));
    expect(choiceGateAnswerFromAction({ context })).toEqual({
      selected: [{ id: first.id, title: first.title }, { id: second.id, title: second.title }],
    });
    expect(choiceGateAnswerFromAction({ context: { ...context, selected: [first.id, "g-unoffered"] } })).toBeNull();
    expect(world.sent).toEqual([]);
  });
});
