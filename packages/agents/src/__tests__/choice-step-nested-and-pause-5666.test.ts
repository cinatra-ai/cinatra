import { describe, it, expect, vi, beforeEach } from "vitest";
import { writeFileSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

// cinatra#5666: (1) a choice on a gate inside an inlined
// subflow is checked and carried on the FlowNode step that projects it;
// (2) at a pause the rows come ONLY from the step's own declared input
// (pendingApproval), never from a JSON key of the preceding message. The pause
// tests drive the real handleWayflowTaskState and feed the exact arguments it
// hands the adapter to the real A2UI adapter. A made-up agent and step.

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
    // The park seam reads the emitted gate back before the run may park.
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
  return { ...actual, rememberLatestWayflowGateTask: vi.fn(async () => undefined) };
});

import { handleWayflowTaskState } from "../execution";
import { compileOasAgentJson, __resetRegistryCacheForTests } from "../oas-compiler";
import { A2UiAdapter } from "@cinatra-ai/agent-ui-protocol/server";
import type { A2UiMessage } from "@cinatra-ai/agent-ui-protocol";
import type { AgentRunRecord } from "../store";

const TEST_AUTHORITY = { orgId: "org-1", can: () => true };
const PACKAGE = "@example-org/plinth-agent";
const RENDERER = `${PACKAGE}:pick`;
const declaration = {
  rowsFrom: "candidates",
  selection: "one",
  minSelected: 1,
  question: "Which plinth?",
  submitLabel: "Use it",
  emptyText: "No plinth.",
  errorText: "Plinths unreadable.",
};

function makeRun(): AgentRunRecord {
  return {
    id: "run-p-1", templateId: "tmpl-1", versionId: null, runBy: "user-a", status: "running",
    inputParams: {}, stepResults: null, startedAt: null, completedAt: null, error: null, title: null,
    createdAt: new Date("2026-01-01"), sourceType: "agent_builder", sourceId: null, packageVersion: null,
    a2aTaskId: null, a2aContextId: null, parentRunId: null, agUiEnabled: null, lgThreadId: null, traceId: null,
    timeoutSeconds: null, streamedText: null, producedReviewPark: null, authPolicy: null, orgId: "org-test",
    projectId: null, idempotencyKey: null, oboCeiling: null, dependentInstallId: null, humanPresent: null,
    lifecycleMoment: null, lifecycleCardKind: null, lifecycleCardRef: null, executionAttemptId: null,
  };
}

// The policy step as the compiler writes it for a root gate with the choice.
const policy = {
  steps: [{
    nodeType: "input_message", stepNumber: 1, requiresApproval: true, riskClass: "read_only", hitlOwnedBy: "self",
    skipLlm: true, name: "pick_gate", description: "pick_gate", xRenderer: RENDERER, inputMessageField: "picked",
    inputMessageSchema: { type: "object" }, choice: declaration,
  }],
};

function bindPolicy(): void {
  storeMock.readAgentTemplateById.mockResolvedValue({
    id: "tmpl-1", orgId: null, creatorId: null, name: "Plinth Agent", description: "", sourceNl: "", compiledPlan: [],
    inputSchema: { properties: {}, required: [] }, outputSchema: null, taskSpec: null, status: "published",
    packageName: PACKAGE, packageVersion: null, gatedSteps: [], triggerMode: "none", approvalPolicy: policy,
    agentDependencies: null, createdAt: new Date("2026-01-01"), updatedAt: new Date("2026-01-01"),
  } as never);
  storeMock.readRunPauseSteps.mockResolvedValue({ approvalPolicy: structuredClone(policy) });
}

const listA = [{ id: "a-1", title: "Plinth A1" }, { id: "a-2", title: "Plinth A2" }];
const listB = [{ id: "b-1", title: "Plinth B1" }];

function pauseTask(pendingApproval: Record<string, unknown>) {
  return {
    id: "task-p-1",
    contextId: "ctx-p-1",
    status: { state: "input-required", message: { parts: [] } },
    metadata: { pendingApproval },
    history: [{ role: "agent", parts: [{ kind: "text", text: JSON.stringify({ candidates: listB }) }] }],
  };
}

/** Pause the run, then hand the adapter arguments to the real A2UI adapter. */
async function publishedSurface(pendingApproval: Record<string, unknown>) {
  const run = makeRun();
  await handleWayflowTaskState({ authority: TEST_AUTHORITY, runId: run.id, run, fromStatus: "running", task: pauseTask(pendingApproval) });
  expect(onInterruptSpy).toHaveBeenCalledTimes(1);
  const messages: A2UiMessage[] = [];
  const adapter = new A2UiAdapter(run.id, "tmpl-1", async (m) => { messages.push(m); });
  (adapter.onInterrupt as (...args: unknown[]) => void)(...onInterruptSpy.mock.calls[0]!);
  await new Promise((r) => setTimeout(r, 0));
  expect(messages).toHaveLength(3);
  return (messages[2] as { updateDataModel: { value: Record<string, unknown> } }).updateDataModel.value;
}

describe("cinatra#5666 — a choice's rows come only from the step's own input", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    enrichSpy.mockImplementation(async (schema: unknown) => ({ ...(schema as object) }));
    bindPolicy();
  });

  it("publishes the step input's list A, not list B from the preceding message's JSON", async () => {
    const data = await publishedSurface({ candidates: listA });
    expect(data.rows).toEqual(listA);
    expect(data.read).toBe("ok");
  });

  it("with the declared input absent, the surface is the error state, not list B", async () => {
    const data = await publishedSurface({});
    expect(data).toEqual({ read: "failed", rows: [] });
  });
});

// --- nested gates ------------------------------------------------------------

function nestedDoc(choice: unknown, opts: { inputs?: string[]; second?: boolean } = {}): Record<string, unknown> {
  const gate = (id: string, withChoice: boolean) => ({
    component_type: "InputMessageNode",
    id,
    name: id,
    metadata: { cinatra: { requiresApproval: true, renderer: RENDERER, ...(withChoice ? { choice } : {}) } },
    inputs: (opts.inputs ?? ["candidates"]).map((title) => ({ title, type: "array" })),
    outputs: [{ title: "picked", type: "string" }],
  });
  const order = ["sub-start", "pick_gate", ...(opts.second ? ["confirm_gate"] : []), "sub-end"];
  return {
    agentspec_version: "26.1.0",
    component_type: "Flow",
    id: "plinth-flow",
    name: "Plinth Flow",
    metadata: { cinatra: { type: "orchestrator", packageName: PACKAGE } },
    inputs: [],
    outputs: [],
    start_node: { $component_ref: "start" },
    nodes: [{ $component_ref: "start" }, { $component_ref: "pick_flow" }, { $component_ref: "end" }],
    control_flow_connections: [
      { component_type: "ControlFlowEdge", name: "e1", from_node: { $component_ref: "start" }, to_node: { $component_ref: "pick_flow" } },
      { component_type: "ControlFlowEdge", name: "e2", from_node: { $component_ref: "pick_flow" }, to_node: { $component_ref: "end" } },
    ],
    $referenced_components: {
      start: { component_type: "StartNode", id: "start", name: "Setup", inputs: [] },
      pick_flow: {
        component_type: "FlowNode",
        id: "pick_flow",
        name: "Pick flow",
        subflow: { $component_ref: "pick_subflow" },
        metadata: { cinatra: { renderer: RENDERER, hitlOwnedBy: "self" } },
      },
      pick_subflow: {
        agentspec_version: "26.1.0",
        component_type: "Flow",
        id: "pick_subflow",
        name: "Pick subflow",
        metadata: { cinatra: { type: "leaf" } },
        inputs: [],
        outputs: [],
        start_node: { $component_ref: "sub-start" },
        nodes: order.map((id) => ({ $component_ref: id })),
        control_flow_connections: order.slice(1).map((id, i) => ({
          component_type: "ControlFlowEdge", name: `s${i + 1}`, from_node: { $component_ref: order[i] }, to_node: { $component_ref: id },
        })),
        data_flow_connections: [],
        $referenced_components: {
          "sub-start": { component_type: "StartNode", id: "sub-start", name: "Start", inputs: [] },
          pick_gate: gate("pick_gate", true),
          ...(opts.second ? { confirm_gate: gate("confirm_gate", false) } : {}),
          "sub-end": { component_type: "EndNode", id: "sub-end", name: "End", outputs: [] },
        },
      },
      end: { component_type: "EndNode", id: "end", name: "End", outputs: [] },
    },
  };
}

async function compileNested(doc: Record<string, unknown>) {
  __resetRegistryCacheForTests();
  const dir = mkdtempSync(path.join(tmpdir(), "choice-nested-5666-"));
  try {
    const p = path.join(dir, "oas.json");
    writeFileSync(p, JSON.stringify(doc, null, 2));
    return await compileOasAgentJson({ packageName: PACKAGE, oasSourcePath: p, registryPath: path.join(dir, "components.json") });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

describe("cinatra#5666 — a choice on a gate inside an inlined subflow", () => {
  it("the FlowNode step that projects the nested gate carries its choice", async () => {
    const res = await compileNested(nestedDoc(declaration));
    expect(res.ok, res.ok ? "" : res.error).toBe(true);
    if (!res.ok) return;
    const step = res.value.approvalPolicy.steps.find((s) => s.name === "Pick flow");
    expect(step?.choice).toEqual(declaration);
  });

  it("an invalid nested declaration is the compile error", async () => {
    const res = await compileNested(nestedDoc({ ...declaration, selection: "many" }));
    expect(res.ok).toBe(false);
    if (res.ok) return;
    expect(res.error).toContain('INVALID_CHOICE_DECLARATION: InputMessageNode "pick_gate" metadata.cinatra.choice.selection');
  });

  it("rowsFrom naming an input the nested step does not declare is refused", async () => {
    const res = await compileNested(nestedDoc(declaration, { inputs: ["other"] }));
    expect(res.ok).toBe(false);
    if (res.ok) return;
    expect(res.error).toContain('InputMessageNode "pick_gate" metadata.cinatra.choice.rowsFrom names no declared input of this step');
  });

  it("a nested choice that cannot be pinned to one step (a second pausing gate) is refused, not dropped", async () => {
    const res = await compileNested(nestedDoc(declaration, { second: true }));
    expect(res.ok).toBe(false);
    if (res.ok) return;
    expect(res.error).toContain('InputMessageNode "pick_gate" metadata.cinatra.choice cannot be placed');
  });
});
