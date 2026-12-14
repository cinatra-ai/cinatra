import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { createHmac } from "node:crypto";
import { writeFileSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { z } from "zod";

// cinatra#5649: a gate of the root flow drawn by the generic schema form may
// name a custom component of the host's catalogue
// (`metadata.cinatra.component: { name, props }`). The compiler keeps it on the
// step; when the run pauses at that step the host hands it to the A2UI adapter,
// which publishes the component's surface when the catalogue accepts it, and
// the step's form otherwise. The pause tests drive the real
// handleWayflowTaskState and hand the exact arguments it gives the adapter to
// the real A2UI adapter, with a made-up catalogue handed over as a parameter.
// A made-up agent.

const { enrichSpy, onInterruptSpy } = vi.hoisted(() => {
  const enrichSpy = vi.fn(async (schema: unknown) => ({ ...(schema as object) }));
  const onInterruptSpy = vi.fn();
  return { enrichSpy, onInterruptSpy };
});

vi.mock("@cinatra-ai/agent-ui-protocol/server", async (orig) => {
  const actual = (await orig()) as Record<string, unknown>;
  return {
    ...actual,
    enrichSchemaWithResolvedData: enrichSpy,
    readLatestAgUiInterrupt: async () => {
      const last = onInterruptSpy.mock.calls.at(-1) as
        | [Record<string, unknown>, string, Record<string, unknown>, string, string?]
        | undefined;
      if (!last) return null;
      const [schema, xRenderer, values, reviewTaskId, fieldName] = last;
      return { schema, xRenderer, values, reviewTaskId, fieldName };
    },
    DualAdapterDispatch: class MockDualAdapterDispatch {
      onInterrupt = onInterruptSpy;
      onResume = vi.fn();
    },
  };
});

const storeMock = vi.hoisted(() => ({
  readAgentRunById: vi.fn(),
  readAgentTemplateById: vi.fn(),
  readRunPauseSteps: vi.fn(async (): Promise<unknown> => { throw new Error("no pause steps were compiled from the source bound to the run"); }),
  readAgentTemplates: vi.fn(async () => []),
  readAgentTemplateVersionBySemver: vi.fn(async () => null),
  readAgentTemplateVersionById: vi.fn(async () => null),
  transitionRunStatus: vi.fn(async () => undefined),
  RunTransitionError: class RunTransitionError extends Error {
    code: string;
    constructor(code: string, msg: string) {
      super(msg);
      this.code = code;
    }
  },
  findSavedConnectionForAgentUrl: vi.fn(async () => null),
  updateAgentRunA2ATaskId: vi.fn(async () => undefined),
  updateAgentRunA2AContextId: vi.fn(async () => undefined),
}));
vi.mock("../store", () => storeMock);
vi.mock("../trigger-gate", () => ({ isTriggerReleased: vi.fn(async () => true) }));
vi.mock("../skill-autosave", () => ({ runSkillAutosaveOnRunCompletion: vi.fn(async () => undefined) }));
vi.mock("../wayflow-url", () => ({
  WAYFLOW_UNDICI_TIMEOUT_MS: 60_000,
  resolveWayflowUrl: vi.fn(() => "http://wayflow.test"),
  AGENT_RUN_TIMEOUT_MAX_SECONDS: 86_400,
}));
vi.mock("@cinatra-ai/a2a", async (orig) => {
  const actual = (await orig()) as Record<string, unknown>;
  return {
    ...actual,
    rememberLatestWayflowGateTask: vi.fn(async () => undefined),
    rememberWayflowGateTask: vi.fn(async () => undefined),
    rememberWayflowGateNodeClaim: vi.fn(async () => undefined),
  };
});

import { handleWayflowTaskState } from "../execution";
import { compileOasAgentJson, __resetRegistryCacheForTests } from "../oas-compiler";
import { readPausedStepComponent } from "../orchestrator-gate-predicate";
import { A2UiAdapter } from "@cinatra-ai/agent-ui-protocol/server";
import type { A2UiMessage } from "@cinatra-ai/agent-ui-protocol";
import { A2UI_SURFACE_CATALOGUE, type A2UiSurfaceCatalogue } from "@cinatra-ai/agent-ui-protocol/surface-reader";
import type { AgentRunRecord } from "../store";

const TEST_AUTHORITY = { orgId: "org-1", can: () => true };
const PACKAGE = "@example-org/plinth-agent";
// A property without a constraint: the component step compiler gives no
// surface for one it would leave unchecked.
const ONE_TEXT = { type: "object", properties: { plinth: { type: "string", title: "Plinth" } } };
const PLINTHS = [
  { id: "p-1", title: "Amber plinth" },
  { id: "p-2", title: "Slate plinth" },
];
const DECLARATION = { name: "ZorbelPick", props: { heading: "Pick a plinth", plinths: PLINTHS } };

const MADE_UP: A2UiSurfaceCatalogue = Object.freeze({
  ...A2UI_SURFACE_CATALOGUE,
  custom: Object.freeze({
    ZorbelPick: {
      properties: z.strictObject({
        heading: z.string().max(80),
        plinths: z.array(z.strictObject({ id: z.string().min(1).max(40), title: z.string().max(80) })).max(20),
      }),
      value: z.string().max(40),
      empty: "",
    },
  }),
});

function makeRun(): AgentRunRecord {
  return {
    id: "run-c-1", templateId: "tmpl-1", versionId: null, runBy: "user-a", status: "running",
    inputParams: {}, stepResults: null, startedAt: null, completedAt: null, error: null, title: null,
    createdAt: new Date("2026-01-01"), sourceType: "agent_builder", sourceId: null, packageVersion: null,
    a2aTaskId: null, a2aContextId: null, parentRunId: null, agUiEnabled: null, lgThreadId: null, traceId: null,
    timeoutSeconds: null, streamedText: null, producedReviewPark: null, authPolicy: null, orgId: "org-test",
    projectId: null, idempotencyKey: null, oboCeiling: null, dependentInstallId: null, humanPresent: null,
    lifecycleMoment: null, lifecycleCardKind: null, lifecycleCardRef: null, executionAttemptId: null,
  };
}

const edge = (name: string, from: string, to: string) => ({
  component_type: "ControlFlowEdge", name, from_node: { $component_ref: from }, to_node: { $component_ref: to },
});

/** A gate as an author writes it, asking for the one property of ONE_TEXT. */
function gate(component: unknown, cinatra: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    component_type: "InputMessageNode",
    id: "pick_gate",
    name: "pick_gate",
    inputs: [],
    metadata: { cinatra: { requiresApproval: true, inputMessageSchema: ONE_TEXT, ...cinatra, ...(component === undefined ? {} : { component }) } },
    outputs: [{ title: "plinth", type: "string" }],
  };
}

function flow(pickGate: Record<string, unknown>): Record<string, unknown> {
  const chain = ["root-start", "pick_gate", "root-end"];
  return {
    agentspec_version: "26.1.0",
    component_type: "Flow",
    id: "root",
    name: "root",
    metadata: { cinatra: { type: "flow" } },
    inputs: [],
    outputs: [],
    start_node: { $component_ref: "root-start" },
    nodes: chain.map((n) => ({ $component_ref: n })),
    control_flow_connections: chain.slice(1).map((to, i) => edge(`e${i + 1}`, chain[i]!, to)),
    data_flow_connections: [],
    $referenced_components: {
      "root-start": { component_type: "StartNode", id: "root-start", name: "Start", inputs: [] },
      "root-end": { component_type: "EndNode", id: "root-end", name: "End", outputs: [] },
      pick_gate: pickGate,
    },
  };
}

async function compiledPolicy(doc: Record<string, unknown>) {
  __resetRegistryCacheForTests();
  const dir = mkdtempSync(path.join(tmpdir(), "component-step-5649-"));
  try {
    const p = path.join(dir, "oas.json");
    writeFileSync(p, JSON.stringify(doc, null, 2));
    const res = await compileOasAgentJson({ packageName: PACKAGE, oasSourcePath: p, registryPath: path.join(dir, "components.json") });
    expect(res.ok, res.ok ? "" : res.error).toBe(true);
    if (!res.ok) throw new Error("unreachable");
    return res.value.approvalPolicy;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

const gateStep = (policy: { steps: Array<Record<string, unknown>> }) => policy.steps.find((s) => s.nodeType === "input_message")!;

function bindPolicy(policy: unknown): void {
  storeMock.readAgentTemplateById.mockResolvedValue({
    id: "tmpl-1", orgId: null, creatorId: null, name: "Plinth Agent", description: "", sourceNl: "", compiledPlan: [],
    inputSchema: { properties: {}, required: [] }, outputSchema: null, taskSpec: null, status: "published",
    packageName: PACKAGE, packageVersion: null, gatedSteps: [], triggerMode: "none", approvalPolicy: policy,
    agentDependencies: null, createdAt: new Date("2026-01-01"), updatedAt: new Date("2026-01-01"),
  } as never);
  storeMock.readRunPauseSteps.mockResolvedValue({ approvalPolicy: structuredClone(policy) });
}

const KEY = "attest-key-under-test";
const CTX = "ctx-c-1";
const TASK = "task-c-1";

function signedClaim(node: string) {
  const sig = createHmac("sha256", KEY).update(`g1\n${CTX}\n${TASK}\n${node}`).digest("hex");
  return { node, attestation: `g1:${sig}` };
}

const gateMessage = () => ({
  role: "agent",
  parts: [{ kind: "text", text: "Which plinth?" }],
  metadata: { cinatra_gate_node: signedClaim("pick_gate") },
});

/** Pause the run; return the arguments the handler hands the adapter. */
async function pauseAt(policy: unknown): Promise<unknown[]> {
  vi.clearAllMocks();
  enrichSpy.mockImplementation(async (schema: unknown) => ({ ...(schema as object) }));
  bindPolicy(policy);
  const run = makeRun();
  const task = { id: TASK, contextId: CTX, status: { state: "input-required", message: { parts: [] } }, history: [gateMessage()] };
  await handleWayflowTaskState({ authority: TEST_AUTHORITY, runId: run.id, run, fromStatus: "running", task });
  expect(onInterruptSpy).toHaveBeenCalledTimes(1);
  return onInterruptSpy.mock.calls[0]!;
}

/** Hand the pause's adapter arguments to the real A2UI adapter; return what it publishes. */
async function published(args: unknown[], catalogue?: A2UiSurfaceCatalogue): Promise<A2UiMessage[]> {
  const messages: A2UiMessage[] = [];
  const adapter = new A2UiAdapter("run-c-1", "tmpl-1", async (m) => { messages.push(m); }, undefined, catalogue);
  (adapter.onInterrupt as (...a: unknown[]) => void)(...args);
  await new Promise((r) => setTimeout(r, 0));
  await new Promise((r) => setTimeout(r, 0));
  return messages;
}

const inputOf = (messages: A2UiMessage[]) =>
  (messages[1] as { updateComponents?: { components: Array<{ component: string }> } } | undefined)?.updateComponents?.components
    .find((c) => !["Column", "Text", "Button"].includes(c.component))?.component;

describe("cinatra#5649 — a step that names a custom component pauses and is published as its surface", () => {
  const savedKey = process.env.CINATRA_CONTEXT_ATTEST_KEY;
  beforeEach(() => {
    process.env.CINATRA_CONTEXT_ATTEST_KEY = KEY;
  });
  afterEach(() => {
    if (savedKey === undefined) delete process.env.CINATRA_CONTEXT_ATTEST_KEY;
    else process.env.CINATRA_CONTEXT_ATTEST_KEY = savedKey;
  });

  it("the step keeps the declaration, the pause hands it to the adapter, and the adapter publishes the component's surface", async () => {
    // red-first-expect: expected false to be true
    const policy = await compiledPolicy(flow(gate(DECLARATION)));
    const step = gateStep(policy);
    expect("component" in step).toBe(true);
    expect(step.component).toEqual(DECLARATION);
    const args = await pauseAt(policy);
    expect(args[6]).toEqual(DECLARATION);
    const messages = await published(args, MADE_UP);
    expect(messages).toHaveLength(3);
    expect(inputOf(messages)).toBe("ZorbelPick");
  });

  it("with the product's catalogue (it declares no made-up name), the step publishes what a step without the key publishes", async () => {
    // red-first-pin: with the product's catalogue, a step that names an undeclared component changes nothing
    const policy = await compiledPolicy(flow(gate(DECLARATION)));
    const withKey = await published(await pauseAt(policy));
    const without = await published(await pauseAt(await compiledPolicy(flow(gate(undefined)))));
    expect(without).toHaveLength(3);
    expect(inputOf(without)).toBe("TextField");
    expect(withKey).toEqual(without);
  });

  it("a step without the key compiles and pauses as before: no declaration on the step or at the pause", async () => {
    // red-first-pin: a step without the key is unchanged
    const policy = await compiledPolicy(flow(gate(undefined)));
    expect("component" in gateStep(policy)).toBe(false);
    expect(await pauseAt(policy)).toHaveLength(4);
  });

  it("the key of another form, or on a gate with its own renderer, is not read: the gate compiles as before", async () => {
    // red-first-pin: a declaration of another form or on a gate with its own renderer is not read
    const extraKey = await compiledPolicy(flow(gate({ ...DECLARATION, rowsFrom: "plinths" })));
    expect("component" in gateStep(extraKey)).toBe(false);
    const noName = await compiledPolicy(flow(gate({ props: {} })));
    expect("component" in gateStep(noName)).toBe(false);
    const ownRenderer = await compiledPolicy(flow(gate(DECLARATION, { renderer: "@example-org/plinth-agent:plinth" })));
    expect("component" in gateStep(ownRenderer)).toBe(false);
    expect(gateStep(ownRenderer).xRenderer).toBe("@example-org/plinth-agent:plinth");
  });
});

describe("readPausedStepComponent (cinatra#5649)", () => {
  const steps = [
    { stepNumber: 1 },
    { stepNumber: 2, component: DECLARATION },
    { stepNumber: 3, component: { name: "ZorbelPick" } },
  ];
  it("gives the declaration of the step the step number names", () => {
    // red-first-expect: readPausedStepComponent is not a function
    expect(readPausedStepComponent(steps, 2)).toEqual(DECLARATION);
  });
  it("gives nothing for a step without one, a stored value of another form, an unknown or null step number", () => {
    // red-first-expect: readPausedStepComponent is not a function
    expect(readPausedStepComponent(steps, 1)).toBeUndefined();
    expect(readPausedStepComponent(steps, 3)).toBeUndefined();
    expect(readPausedStepComponent(steps, 9)).toBeUndefined();
    expect(readPausedStepComponent(steps, null)).toBeUndefined();
    expect(readPausedStepComponent(null, 2)).toBeUndefined();
  });
});
