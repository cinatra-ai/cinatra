import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { createHmac } from "node:crypto";
import { writeFileSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

// cinatra#5666: (1) a choice on a gate inside an inlined
// subflow is checked and carried on the FlowNode step that projects it;
// (2) at a pause the rows come ONLY from the gate's own message, the last agent
// message whose signed pause claim names the gate's node, never from other
// assistant JSON with the same key. The pause tests drive the real
// handleWayflowTaskState with the task in the runtime's shape (no task metadata;
// the gate's inputs rendered as its JSON message; the claim on the last new agent
// message: docker/wayflow/agent_loader.py _reconcile_input_message_gates,
// _sign_gate_node_claim, _attach_gate_node_claim) and feed the exact arguments
// it hands the adapter to the real A2UI adapter. A made-up agent and step.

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
    inputMessageSchema: { type: "object" }, surfaceGateInputKeys: ["candidates"], choice: declaration,
    choiceGateNode: "pick_gate",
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

const KEY = "attest-key-under-test";
const CTX = "ctx-p-1";
const TASK = "task-p-1";

function signedClaim(node: string, key = KEY) {
  const sig = createHmac("sha256", key).update(`g1\n${CTX}\n${TASK}\n${node}`).digest("hex");
  return { node, attestation: `g1:${sig}` };
}

type HistoryEntry = { role: string; parts: Array<{ kind: string; text: string }>; metadata?: Record<string, unknown> };
const agentText = (text: string, claim?: { node: string; attestation: string }): HistoryEntry => ({
  role: "agent",
  parts: [{ kind: "text", text }],
  ...(claim ? { metadata: { cinatra_gate_node: claim } } : {}),
});

function pauseTask(history: HistoryEntry[]) {
  return { id: TASK, contextId: CTX, status: { state: "input-required", message: { parts: [] } }, history };
}

/** Pause the run, then hand the adapter arguments to the real A2UI adapter. */
async function publishedSurface(history: HistoryEntry[]) {
  const run = makeRun();
  await handleWayflowTaskState({ authority: TEST_AUTHORITY, runId: run.id, run, fromStatus: "running", task: pauseTask(history) });
  expect(onInterruptSpy).toHaveBeenCalledTimes(1);
  const messages: A2UiMessage[] = [];
  const adapter = new A2UiAdapter(run.id, "tmpl-1", async (m) => { messages.push(m); });
  (adapter.onInterrupt as (...args: unknown[]) => void)(...onInterruptSpy.mock.calls[0]!);
  await new Promise((r) => setTimeout(r, 0));
  expect(messages).toHaveLength(3);
  return (messages[2] as { updateDataModel: { value: Record<string, unknown> } }).updateDataModel.value;
}

const gateMessage = (rows: unknown) => JSON.stringify({ candidates: rows });

describe("cinatra#5666 — a choice's rows come only from the gate's own signed message", () => {
  const savedKey = process.env.CINATRA_CONTEXT_ATTEST_KEY;
  beforeEach(() => {
    vi.clearAllMocks();
    enrichSpy.mockImplementation(async (schema: unknown) => ({ ...(schema as object) }));
    bindPolicy();
    process.env.CINATRA_CONTEXT_ATTEST_KEY = KEY;
  });
  afterEach(() => {
    if (savedKey === undefined) delete process.env.CINATRA_CONTEXT_ATTEST_KEY;
    else process.env.CINATRA_CONTEXT_ATTEST_KEY = savedKey;
  });

  it("publishes the gate message's list A, not list B from an earlier assistant message", async () => {
    const data = await publishedSurface([agentText(gateMessage(listB)), agentText(gateMessage(listA), signedClaim("pick_gate"))]);
    expect(data.rows).toEqual(listA);
    expect(data.read).toBe("ok");
  });

  it("with no gate message (a look-alike last message without a claim), the surface is the error state", async () => {
    const data = await publishedSurface([agentText(gateMessage(listB))]);
    expect(data).toEqual({ read: "failed", rows: [] });
  });

  it("a claim for another node, or one that does not verify, gives the error state", async () => {
    const other = await publishedSurface([agentText(gateMessage(listB), signedClaim("other_gate"))]);
    expect(other).toEqual({ read: "failed", rows: [] });
    vi.clearAllMocks();
    bindPolicy();
    const forged = await publishedSurface([agentText(gateMessage(listB), signedClaim("pick_gate", "not-the-key"))]);
    expect(forged).toEqual({ read: "failed", rows: [] });
  });

  it("the runtime's null for an empty list is the empty state", async () => {
    const data = await publishedSurface([agentText(gateMessage(null), signedClaim("pick_gate"))]);
    expect(data).toEqual({ read: "ok", rows: [] });
  });
});

// --- nested gates ------------------------------------------------------------

function nestedDoc(choice: unknown, opts: { inputs?: string[]; second?: boolean } = {}): Record<string, unknown> {
  const gate = (id: string, withChoice: boolean) => ({
    component_type: "InputMessageNode",
    id,
    name: id,
    metadata: { cinatra: { requiresApproval: true, renderer: RENDERER, surfaceGateInputs: true, ...(withChoice ? { choice } : {}) } },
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
    expect(step?.choiceGateNode).toBe("pick_gate");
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
