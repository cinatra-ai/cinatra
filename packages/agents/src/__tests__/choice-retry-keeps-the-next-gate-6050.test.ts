import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createHmac } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

// cinatra#6050: after a Try again the next step of the flow is still drawn as
// itself. The steps of an embedded agent carry no node of their own and are
// placed by how many gates the run has shown; a list step asked again must
// therefore keep its place in that count. Real here: the compiled flows, the
// pause handler and the gate list of the event log. Stood in for: the database
// row, the stream, and Redis (one in-memory store behind the client class).

// red-first-expect: every pause is drawn as its own step
// red-first-pin: a pause without a verified node keeps the count as before

const redis = vi.hoisted(() => ({ lists: new Map<string, string[]>(), values: new Map<string, string>() }));
vi.mock("ioredis", () => {
  class FakeRedis {
    async lrange(key: string) { return [...(redis.lists.get(key) ?? [])]; }
    async rpush(key: string, value: string) { return redis.lists.set(key, [...(redis.lists.get(key) ?? []), value]).get(key)!.length; }
    async expire() { return 1; }
    async set(key: string, value: string) { redis.values.set(key, value); return "OK"; }
    async get(key: string) { return redis.values.get(key) ?? null; }
    async quit() { return "OK"; }
    on() { return this; }
  }
  return { Redis: FakeRedis, default: FakeRedis };
});
// Listed in full and without the original, as in choice-retry-run-6050.
vi.mock("@cinatra-ai/a2a", async () => {
  const log = await import("../../../a2a/src/event-log");
  return {
    createExternalA2AClient: vi.fn(),
    getOrAddWayflowRendererGateIndex: log.getOrAddWayflowRendererGateIndex,
    rememberWayflowGateTask: log.rememberWayflowGateTask,
    rememberLatestWayflowGateTask: log.rememberLatestWayflowGateTask,
    rememberWayflowGateNodeClaim: log.rememberWayflowGateNodeClaim,
  };
});
const drawn = vi.hoisted(() => vi.fn());
vi.mock("@cinatra-ai/agent-ui-protocol/server", async (orig) => ({
  ...(await orig<Record<string, unknown>>()),
  publishAgUiEvent: vi.fn(async () => undefined),
  publishA2UiEvent: vi.fn(async () => undefined),
  readLatestAgUiInterrupt: vi.fn(async () => null),
  DualAdapterDispatch: class {
    onInterrupt = drawn;
    onText = vi.fn();
    onTextChunk = vi.fn();
    onToolCall = vi.fn();
    onState = vi.fn();
    onError = vi.fn();
    onFinish = vi.fn();
    onResume = vi.fn();
  },
}));
const policies = vi.hoisted(() => ({ steps: [] as unknown[] }));
vi.mock("../store", () => ({
  RunTransitionError: class extends Error {},
  readAgentRunById: vi.fn(async () => null),
  readAgentTemplateById: vi.fn(async () => ({
    id: "tmpl-1", packageName: "@example-org/quill-agent", approvalPolicy: { steps: policies.steps },
    inputSchema: { properties: {}, required: [] }, gatedSteps: [], triggerMode: "none", compiledPlan: [],
  })),
  readRunPauseSteps: vi.fn(async () => ({ approvalPolicy: { steps: structuredClone(policies.steps) } })),
  readAgentTemplates: vi.fn(async () => []),
  readAgentTemplateVersionBySemver: vi.fn(async () => null),
  readAgentTemplateVersionById: vi.fn(async () => null),
  findSavedConnectionForAgentUrl: vi.fn(async () => null),
  transitionRunStatus: vi.fn(async () => undefined),
  updateAgentRunA2ATaskId: vi.fn(async () => undefined),
  updateAgentRunA2AContextId: vi.fn(async () => undefined),
  writeDurableHitlGateArtifact: vi.fn(async () => undefined),
}));
vi.mock("../run-transition", async (orig) => ({ ...(await orig<Record<string, unknown>>()), bindResumeLegToTask: vi.fn(async () => true) }));
vi.mock("../trigger-gate", () => ({ isTriggerReleased: vi.fn(async () => true) }));
vi.mock("../run-produced-review-hold", () => ({ holdRunForProducedReview: vi.fn(async () => ({ held: false, reason: "no-produced-output" })) }));

import { __disconnectSharedEventLogPublisher } from "../../../a2a/src/event-log";
import { handleWayflowTaskState } from "../execution";
import { __resetRegistryCacheForTests, compileOasAgentJson } from "../oas-compiler";
import type { AgentRunRecord } from "../store";

type Ref = { $component_ref: string };
type Doc = {
  nodes: Ref[];
  control_flow_connections: Array<{ component_type: string; name: string; from_node: Ref; to_node: Ref; from_branch?: string }>;
  $referenced_components: Record<string, Record<string, unknown>>;
};
const FIXTURE = path.resolve(__dirname, "fixtures/choice-retry-run.json");
const PACKAGE = "@example-org/quill-agent";
const KEY = "attest-key-under-test";
const INK = "@example-org/quill-agent:ink-form";
const SEAL = "@example-org/quill-agent:seal-form";
const ref = (id: string): Ref => ({ $component_ref: id });
const edge = (from: string, to: string): Doc["control_flow_connections"][number] =>
  ({ component_type: "ControlFlowEdge", name: `${from}_to_${to}`, from_node: ref(from), to_node: ref(to) });

/** An agent of its own embedded as one step, with one gate inside; the step names the renderer. */
function embeddedAgent(id: string, renderer: string): Record<string, Record<string, unknown>> {
  const [start, ask, end] = [`${id}-start`, `${id}-ask`, `${id}-end`];
  return {
    [id]: { component_type: "FlowNode", id, name: id, metadata: { cinatra: { renderer, hitlOwnedBy: "self" } }, subflow: ref(`${id}-flow`) },
    [`${id}-flow`]: {
      agentspec_version: "26.1.0", component_type: "Flow", id: `${id}-flow`, name: id, metadata: { cinatra: { type: "flow" } },
      inputs: [], outputs: [], start_node: ref(start), nodes: [start, ask, end].map(ref),
      control_flow_connections: [edge(start, ask), edge(ask, end)], data_flow_connections: [],
      $referenced_components: {
        [start]: { component_type: "StartNode", id: start, name: "Start", inputs: [] },
        [ask]: {
          component_type: "InputMessageNode", id: ask, name: ask, inputs: [], outputs: [{ title: "note", type: "string" }],
          metadata: { cinatra: { requiresApproval: true, inputMessageSchema: { type: "object", properties: { note: { type: "string" } } } } },
        },
        [end]: { component_type: "EndNode", id: end, name: "End", outputs: [] },
      },
    },
  };
}

async function compile(doc: Doc) {
  __resetRegistryCacheForTests();
  const dir = mkdtempSync(path.join(tmpdir(), "choice-retry-6050-"));
  try {
    const p = path.join(dir, "oas.json");
    writeFileSync(p, JSON.stringify(doc));
    return await compileOasAgentJson({ packageName: PACKAGE, oasSourcePath: p, registryPath: path.join(dir, "components.json") });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}
/** The fixture's flow (read the list, pick, branch back on the retry value), going on through embedded agents. */
async function compileFlow(after: Array<[string, string]>): Promise<void> {
  const doc = (JSON.parse(readFileSync(FIXTURE, "utf8")) as { flow: Doc }).flow;
  let last = doc.control_flow_connections.find((e) => e.name === "route_on")!;
  for (const [id, renderer] of after) {
    Object.assign(doc.$referenced_components, embeddedAgent(id, renderer));
    doc.nodes.splice(-1, 0, ref(id));
    last.to_node = ref(id);
    last = edge(id, "end");
    doc.control_flow_connections.push(last);
  }
  let compiled = await compile(doc);
  if (!compiled.ok) {
    // Where the key is not known yet the flow is compiled without it: what the
    // tests read is the place of each pause, which the key does not change.
    delete (doc.$referenced_components.pick_quill!.metadata as { cinatra: { choice: Record<string, unknown> } }).cinatra.choice.retryValue;
    compiled = await compile(doc);
  }
  expect(compiled.ok, compiled.ok ? "" : compiled.error).toBe(true);
  if (compiled.ok) policies.steps = compiled.value.approvalPolicy.steps;
}

/** One pause of a run, as the runtime sends it: a task signed for the node that paused. */
async function pause(runId: string, taskId: string, node: string, key = KEY): Promise<string> {
  drawn.mockClear();
  const contextId = `ctx-${runId}`;
  const attestation = `g1:${createHmac("sha256", key).update(`g1\n${contextId}\n${taskId}\n${node}`).digest("hex")}`;
  const text = node === PICK ? JSON.stringify({ candidates: "unreadable" }) : "Ready.";
  await handleWayflowTaskState({
    authority: { orgId: "org-1", can: () => true }, runId, fromStatus: "running",
    run: { id: runId, templateId: "tmpl-1", orgId: "org-1", runBy: "user-1", status: "running", inputParams: {}, a2aContextId: contextId } as unknown as AgentRunRecord,
    task: {
      id: taskId, contextId, status: { state: "input-required", message: { parts: [] } },
      history: [{ role: "agent", parts: [{ kind: "text", text }], metadata: { cinatra_gate_node: { node, attestation } } }],
    } as never,
  });
  expect(drawn).toHaveBeenCalledTimes(1);
  const [, xRenderer, values] = drawn.mock.calls[0]! as [unknown, string, { stepNumber?: number }];
  return `${values.stepNumber ?? "no step"} ${xRenderer}`;
}
/** The pauses of a run in their order; each takes a new task, as in the runtime. */
async function pauses(runId: string, nodes: string[]): Promise<string[]> {
  const seen: string[] = [];
  for (const [i, node] of nodes.entries()) seen.push(await pause(runId, `${runId}-task-${i + 1}`, node));
  return seen;
}
/** The compiled step of this name, as a pause of it is drawn. */
function stepOf(name: string): string {
  const step = (policies.steps as Array<{ name: string; stepNumber: number; xRenderer: string }>).find((s) => s.name === name)!;
  return `${step.stepNumber} ${step.xRenderer}`;
}
const PICK = "pick_quill";
const PICK_STEP = "Pick a quill";
const own = "every pause is drawn as its own step";

const savedKey = process.env.CINATRA_CONTEXT_ATTEST_KEY;
beforeEach(() => {
  process.env.CINATRA_CONTEXT_ATTEST_KEY = KEY;
  redis.lists.clear();
  redis.values.clear();
});
afterEach(() => {
  if (savedKey === undefined) delete process.env.CINATRA_CONTEXT_ATTEST_KEY;
  else process.env.CINATRA_CONTEXT_ATTEST_KEY = savedKey;
});
afterAll(() => __disconnectSharedEventLogPublisher());

describe("cinatra#6050: a list step asked again keeps its place among the run's gates", () => {
  it.each([[1], [2]])("two steps, Try again pressed %i time(s): the embedded agent's gate is drawn as its own step", async (retries) => {
    await compileFlow([["ink", INK]]);
    const picks = Array<string>(retries + 1).fill(PICK);
    const seen = await pauses("run-a", [...picks, "ink-ask"]);
    expect(seen, own).toEqual([...picks.map(() => stepOf(PICK_STEP)), stepOf("ink")]);
    expect(seen.at(-1)).toContain(INK);
  });

  it.each([[1], [2]])("three steps, Try again pressed %i time(s): both later gates are drawn as their own steps", async (retries) => {
    await compileFlow([["ink", INK], ["seal", SEAL]]);
    const seen = await pauses("run-a", [...Array<string>(retries + 1).fill(PICK), "ink-ask", "seal-ask"]);
    expect(seen.slice(retries + 1), own).toEqual([stepOf("ink"), stepOf("seal")]);
    expect(seen.at(-1)).toContain(SEAL);
  });

  it("a pause reported again keeps its step, before and after the retry", async () => {
    await compileFlow([["ink", INK], ["seal", SEAL]]);
    const seen: string[] = [];
    for (const [task, node] of [["t1", PICK], ["t1", PICK], ["t2", PICK], ["t2", PICK], ["t3", "ink-ask"], ["t3", "ink-ask"], ["t4", "seal-ask"], ["t3", "ink-ask"]] as const) {
      seen.push(await pause("run-a", task, node));
    }
    const [pick, ink, seal] = [stepOf(PICK_STEP), stepOf("ink"), stepOf("seal")];
    expect(seen, own).toEqual([pick, pick, pick, pick, ink, ink, seal, ink]);
  });

  it("two runs at once, one with a retry and one without, each keep their own count", async () => {
    await compileFlow([["ink", INK], ["seal", SEAL]]);
    const seen: string[] = [];
    for (const [run, task, node] of [
      ["run-a", "a1", PICK], ["run-b", "b1", PICK], ["run-a", "a2", PICK], ["run-b", "b2", "ink-ask"],
      ["run-a", "a3", "ink-ask"], ["run-b", "b3", "seal-ask"], ["run-a", "a4", "seal-ask"],
    ] as const) seen.push(`${run} ${await pause(run, task, node)}`);
    const [pick, ink, seal] = [stepOf(PICK_STEP), stepOf("ink"), stepOf("seal")];
    expect(seen, own).toEqual([
      `run-a ${pick}`, `run-b ${pick}`, `run-a ${pick}`, `run-b ${ink}`, `run-a ${ink}`, `run-b ${seal}`, `run-a ${seal}`,
    ]);
  });

  it("a pause without a verified node keeps the count as before", async () => {
    await compileFlow([["ink", INK], ["seal", SEAL]]);
    const seen: string[] = [];
    for (const [i, node] of [PICK, PICK, "ink-ask"].entries()) seen.push(await pause("run-a", `t${i}`, node, "another key"));
    expect(seen).toEqual([stepOf(PICK_STEP), stepOf("ink"), stepOf("seal")]);
  });
});
