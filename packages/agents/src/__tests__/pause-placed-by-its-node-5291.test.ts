import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { createHmac } from "node:crypto";
import { writeFileSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { planPerArtifactReviewGates } from "@/lib/artifacts/artifact-review-target";

// cinatra#5291: a pause is placed on the step of the node that paused the run.
// The compiler stamps each root gate's step with its node (`pauseNode`); the
// host places a pause by the node the runtime signed for it, so a branch that
// skips an earlier gate no longer moves a later pause onto that gate's step.
// A step or a pause without a stamp keeps the positional placement. The flows
// are made up; the pause tests drive the real handleWayflowTaskState (harness
// of execution-embedded-review-gate-node-3089.test.ts) on the compiled steps.

import { ARTIFACT_REVIEW_REDIRECT_RENDERER_ID, SCHEMA_FIELD_FALLBACK_RENDERER_ID } from "../agent-builder-ids";
import { readSchemaFieldGate } from "../hitl-gate-submit";

const { enrichSpy, onInterruptSpy, gateIndexSpy } = vi.hoisted(() => {
  const enrichSpy = vi.fn(async (schema: unknown) => ({ ...(schema as object) }));
  const onInterruptSpy = vi.fn();
  const gateIndexSpy = vi.fn(async () => 0);
  return { enrichSpy, onInterruptSpy, gateIndexSpy };
});

vi.mock("@cinatra-ai/agent-ui-protocol/server", async (orig) => {
  const actual = (await orig()) as Record<string, unknown>;
  return {
    ...actual,
    publishAgUiEvent: vi.fn(async () => undefined),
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
      onText = vi.fn();
      onTextChunk = vi.fn();
      onToolCall = vi.fn();
      onState = vi.fn();
      onError = vi.fn();
      onFinish = vi.fn();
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
  transitionRunStatus: vi.fn<(...args: unknown[]) => Promise<void>>(async () => undefined),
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
  writeDurableHitlGateArtifact: vi.fn<(input: unknown) => Promise<void>>(async () => undefined),
}));
vi.mock("../store", () => storeMock);
const contextRenderer = vi.hoisted(() => ({ id: undefined as string | undefined }));
vi.mock("../field-renderer-bindings.server", async (orig) => {
  const actual = await orig<typeof import("../field-renderer-bindings.server")>();
  return { ...actual, resolveRendererIdForKind: (kind: string) => kind === "context-selector" ? contextRenderer.id : actual.resolveRendererIdForKind(kind) };
});
vi.mock("../trigger-gate", () => ({ isTriggerReleased: vi.fn(async () => true) }));
vi.mock("../run-produced-review-hold", () => ({ holdRunForProducedReview: vi.fn(async () => ({ held: false, reason: "no-produced-output" })) }));
vi.mock("../run-transition", async (orig) => ({ ...(await orig<Record<string, unknown>>()), bindResumeLegToTask: vi.fn(async () => true) }));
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
    getOrAddWayflowRendererGateIndex: gateIndexSpy,
  };
});

import { handleWayflowTaskState } from "../execution";
import { compileOasAgentJson, __resetRegistryCacheForTests } from "../oas-compiler";
import { placePauseByNode } from "../orchestrator-gate-predicate";
import type { AgentRunRecord } from "../store";

const TEST_AUTHORITY = { orgId: "org-1", can: () => true };
const PACKAGE = "@example-org/lantern-agent";
const KEY = "attest-key-under-test-5291";
const CTX = "ctx-lantern-1";
const TASK = "task-lantern-1";
const TARGETS = [{ artifactId: "art-1", representationRevisionId: "rev-1" }];

// The review seam execution.ts reads off globalThis (as in the 3089 suite).
const emitSpy = vi.fn<(input: { reviewTaskId: string; targets: unknown }) => Promise<{ ok: true }>>(async () => ({ ok: true }));
const decideSpy = vi.fn(async (input: { targets: unknown }) => ({ review: true, targets: input.targets, reason: "review the declared work" }) as Record<string, unknown>);
function bindSeam() {
  (globalThis as { __cinatraArtifactReviewGateSeam?: unknown }).__cinatraArtifactReviewGateSeam = {
    decideDeclaredReview: decideSpy,
    emit: emitSpy,
    emitFamily: async (input: { runId: string; orgId: string; reviewTaskId: string; targets: unknown }) => {
      for (const leg of planPerArtifactReviewGates(input)) {
        const result = await emitSpy({ ...input, reviewTaskId: leg.reviewTaskId, targets: leg.targets });
        if (!result.ok) return result;
      }
      return { ok: true };
    },
    readGate: vi.fn(async () => null),
    listGates: vi.fn(async () => []),
  };
}

const edge = (name: string, from: string, to: string) => ({
  component_type: "ControlFlowEdge", name, from_node: { $component_ref: from }, to_node: { $component_ref: to },
});

/** A gate asking for one text field, with its own renderer and an optional review marker. */
function gate(id: string, field: string, opts: { renderer?: string; reviews?: string } = {}): Record<string, unknown> {
  return {
    component_type: "InputMessageNode",
    id,
    name: id,
    inputs: [],
    outputs: [{ title: field, type: "string" }],
    metadata: {
      cinatra: {
        requiresApproval: true,
        ...(opts.renderer ? { renderer: opts.renderer } : {}),
        inputMessageSchema: { type: "object", properties: { [field]: { type: "string" } } },
        ...(opts.reviews ? { artifactReview: { targetsInput: opts.reviews } } : {}),
      },
    },
  };
}

/** A flow start -> middle... -> end. Which gates a run reaches is the runtime's; the chain only orders the steps. */
function flow(id: string, middle: string[], refs: Record<string, unknown>): Record<string, unknown> {
  const chain = [`${id}-start`, ...middle, `${id}-end`];
  return {
    agentspec_version: "26.1.0",
    component_type: "Flow",
    id,
    name: id,
    metadata: { cinatra: { type: "flow" } },
    inputs: [],
    outputs: [],
    start_node: { $component_ref: `${id}-start` },
    nodes: chain.map((n) => ({ $component_ref: n })),
    control_flow_connections: chain.slice(1).map((to, i) => edge(`e${i + 1}`, chain[i]!, to)),
    data_flow_connections: [],
    $referenced_components: {
      [`${id}-start`]: { component_type: "StartNode", id: `${id}-start`, name: "Start", inputs: [] },
      [`${id}-end`]: { component_type: "EndNode", id: `${id}-end`, name: "End", outputs: [] },
      ...refs,
    },
  };
}

async function compileSteps(doc: Record<string, unknown>): Promise<Array<Record<string, unknown>>> {
  __resetRegistryCacheForTests();
  const dir = mkdtempSync(path.join(tmpdir(), "pause-node-5291-"));
  try {
    const p = path.join(dir, "oas.json");
    writeFileSync(p, JSON.stringify(doc, null, 2));
    const res = await compileOasAgentJson({ packageName: PACKAGE, oasSourcePath: p, registryPath: path.join(dir, "components.json") });
    expect(res.ok, res.ok ? "" : res.error).toBe(true);
    if (!res.ok) throw new Error("unreachable");
    return res.value.approvalPolicy.steps as unknown as Array<Record<string, unknown>>;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

// A: size, B: colour (a branch can skip it), C: the proofs review (marked).
const lanternFlow = () =>
  flow("lantern-flow", ["ask_size", "ask_colour", "check_proofs"], {
    ask_size: gate("ask_size", "size", { renderer: "@example-org/lantern-agent:size-form" }),
    ask_colour: gate("ask_colour", "colour", { renderer: "@example-org/lantern-agent:colour-form" }),
    check_proofs: gate("check_proofs", "proofNote", { renderer: "@example-org/lantern-agent:proof-form", reviews: "proofTargets" }),
  });
// B and C drawn by one renderer.
const sharedRendererFlow = () =>
  flow("lantern-flow", ["ask_size", "ask_colour", "ask_finish"], {
    ask_size: gate("ask_size", "size", { renderer: "@example-org/lantern-agent:size-form" }),
    ask_colour: gate("ask_colour", "colour", { renderer: "@example-org/lantern-agent:one-form" }),
    ask_finish: gate("ask_finish", "finish", { renderer: "@example-org/lantern-agent:one-form" }),
  });
// A, then an embedded flow with its own gate, then C.
const embeddedFlow = () =>
  flow("lantern-flow", ["ask_size", "wick_flow", "check_proofs"], {
    ask_size: gate("ask_size", "size", { renderer: "@example-org/lantern-agent:size-form" }),
    wick_flow: {
      component_type: "FlowNode",
      id: "wick_flow",
      name: "wick_flow",
      metadata: { cinatra: { renderer: "@example-org/lantern-agent:wick-form", hitlOwnedBy: "self" } },
      subflow: { $component_ref: "wick-subflow" },
    },
    "wick-subflow": flow("wick-subflow", ["wick-ask_wick"], { "wick-ask_wick": gate("wick-ask_wick", "wick") }),
    check_proofs: gate("check_proofs", "proofNote", { renderer: "@example-org/lantern-agent:proof-form", reviews: "proofTargets" }),
  });

function makeRun(): AgentRunRecord {
  return {
    id: "run-lantern-1", templateId: "tmpl-lantern-1", versionId: null, runBy: "user-a", status: "running",
    inputParams: { proofTargets: TARGETS }, stepResults: null, startedAt: null, completedAt: null, error: null, title: null,
    createdAt: new Date("2026-01-01"), sourceType: "agent_builder", sourceId: null, packageVersion: null,
    a2aTaskId: null, a2aContextId: null, parentRunId: null, agUiEnabled: null, lgThreadId: null, traceId: null,
    timeoutSeconds: null, streamedText: null, authPolicy: null, orgId: "org-lantern", projectId: null,
    idempotencyKey: null, oboCeiling: null, dependentInstallId: null,
  } as unknown as AgentRunRecord;
}
function bindSteps(steps: Array<Record<string, unknown>>): void {
  storeMock.readAgentTemplateById.mockResolvedValue({
    id: "tmpl-lantern-1", orgId: null, creatorId: null, name: "Lantern", description: "", sourceNl: "", compiledPlan: [],
    inputSchema: { properties: {}, required: [] }, outputSchema: null, taskSpec: null, status: "published",
    packageName: PACKAGE, packageVersion: null, gatedSteps: [], triggerMode: "none", approvalPolicy: { steps },
    agentDependencies: null, createdAt: new Date("2026-01-01"), updatedAt: new Date("2026-01-01"),
  } as never);
  storeMock.readRunPauseSteps.mockResolvedValue({ approvalPolicy: { steps: structuredClone(steps) } });
}
function signedClaim(node: string, key = KEY) {
  const sig = createHmac("sha256", key).update(`g1\n${CTX}\n${TASK}\n${node}`).digest("hex");
  return { node, attestation: `g1:${sig}` };
}
const OWN_SCHEMA = { type: "object", properties: { ownField: { type: "string" } } };
function pausedTask(claim: unknown) {
  return {
    id: TASK,
    contextId: CTX,
    status: { state: "input-required", message: { parts: [] } },
    metadata: { pendingApproval: OWN_SCHEMA },
    history: [{ role: "agent", parts: [{ kind: "text", text: "Ready." }], ...(claim ? { metadata: { cinatra_gate_node: claim } } : {}) }],
  };
}
/** One pause: the steps bound to the run, the claim, and the place the positional count gives it. */
async function pause(steps: Array<Record<string, unknown>>, claim: unknown, place: number) {
  bindSteps(steps);
  gateIndexSpy.mockResolvedValue(place);
  const run = makeRun();
  await handleWayflowTaskState({ authority: TEST_AUTHORITY, runId: run.id, run, fromStatus: "running", task: pausedTask(claim) });
}
const routedToReview = () => onInterruptSpy.mock.calls.some((c) => c[1] === ARTIFACT_REVIEW_REDIRECT_RENDERER_ID);
function drawn() {
  expect(onInterruptSpy).toHaveBeenCalledTimes(1);
  const [schema, xRenderer, values] = onInterruptSpy.mock.calls[0]! as [Record<string, unknown>, string, Record<string, unknown>];
  return { schema, xRenderer, values, props: Object.keys((schema.properties ?? {}) as object) };
}
const declineReview = () => decideSpy.mockImplementation(async () => ({ review: false, why: "declined" }));
const withoutStamps = (steps: Array<Record<string, unknown>>) =>
  steps.map((s) => {
    const { pauseNode: _drop, ...rest } = s;
    void _drop;
    return rest;
  });

describe("cinatra#5291 — the compiler stamps each root gate's step with its node", () => {
  it("every root gate's step carries its own node id", async () => {
    const steps = await compileSteps(lanternFlow());
    expect(steps.map((s) => s.name)).toEqual(["ask_size", "ask_colour", "check_proofs"]);
    expect(steps.map((s) => s.pauseNode)).toEqual(["ask_size", "ask_colour", "check_proofs"]);
  });

  it("a gate whose id is also carried elsewhere in the document gets no stamp; the other gates keep theirs", async () => {
    const doc = flow("lantern-flow", ["fetch_notes", "ask_size", "ask_colour", "check_proofs"], {
      fetch_notes: {
        component_type: "ApiNode", id: "fetch_notes", name: "fetch_notes",
        url: "https://example.org/notes", http_method: "POST", data: { item: { id: "ask_colour" } }, outputs: [],
      },
      ask_size: gate("ask_size", "size", { renderer: "@example-org/lantern-agent:size-form" }),
      ask_colour: gate("ask_colour", "colour", { renderer: "@example-org/lantern-agent:colour-form" }),
      check_proofs: gate("check_proofs", "proofNote", { renderer: "@example-org/lantern-agent:proof-form", reviews: "proofTargets" }),
    });
    const steps = await compileSteps(doc);
    expect(steps.find((s) => s.name === "ask_colour")?.pauseNode).toBeUndefined();
    expect(steps.find((s) => s.name === "ask_size")?.pauseNode).toBe("ask_size");
  });

  it("an embedded flow's step gets no stamp; the root gates around it do", async () => {
    const steps = await compileSteps(embeddedFlow());
    const wick = steps.find((s) => s.name === "wick_flow");
    expect(wick?.xRenderer).toBe("@example-org/lantern-agent:wick-form");
    expect(wick?.pauseNode).toBeUndefined();
    expect(steps.find((s) => s.name === "check_proofs")?.pauseNode).toBe("check_proofs");
  });
});

describe("cinatra#5291 — placePauseByNode", () => {
  const A = { stepNumber: 1, xRenderer: "r:a", pauseNode: "ask_a" };
  const B = { stepNumber: 2, xRenderer: "r:b", pauseNode: "ask_b" };
  const F = { stepNumber: 3, xRenderer: "r:f" };
  const C = { stepNumber: 4, xRenderer: "r:c", pauseNode: "ask_c" };

  it("a verified node one stamped step names is that step, whatever the position picked", () => {
    expect(placePauseByNode({ steps: [A, B, F, C], verifiedNode: "ask_c", positionalStepNumber: 2 })).toEqual({ kind: "matched", step: C });
  });
  it("no verified node, or no stamped step at all: the position stands", () => {
    expect(placePauseByNode({ steps: [A, B, C], verifiedNode: null, positionalStepNumber: 2 })).toEqual({ kind: "positional" });
    expect(placePauseByNode({ steps: [F, { stepNumber: 5, xRenderer: "r:g" }], verifiedNode: "ask_c", positionalStepNumber: 3 })).toEqual({ kind: "positional" });
  });
  it("a node no step names: the position's step without a stamp stands, a stamped step of another node is refused", () => {
    expect(placePauseByNode({ steps: [A, B, F, C], verifiedNode: "inner-gate", positionalStepNumber: 3 })).toEqual({ kind: "positional" });
    expect(placePauseByNode({ steps: [A, B, F, C], verifiedNode: "inner-gate", positionalStepNumber: 2 })).toEqual({ kind: "unplaced" });
  });
  it("a node two stamped steps name is refused", () => {
    expect(placePauseByNode({ steps: [A, { ...B, pauseNode: "ask_c" }, C], verifiedNode: "ask_c", positionalStepNumber: 4 })).toEqual({ kind: "unplaced" });
  });
});

describe("cinatra#5291 — a pause is placed on the step of the node that paused the run", () => {
  const savedKey = process.env.CINATRA_CONTEXT_ATTEST_KEY;
  beforeEach(() => {
    vi.clearAllMocks();
    process.env.CINATRA_CONTEXT_ATTEST_KEY = KEY;
    enrichSpy.mockImplementation(async (schema: unknown) => ({ ...(schema as object) }));
    emitSpy.mockResolvedValue({ ok: true });
    decideSpy.mockImplementation(async (input: { targets: unknown }) => ({ review: true, targets: input.targets, reason: "review the declared work" }));
    storeMock.readRunPauseSteps.mockReset();
    bindSeam();
  });
  afterEach(() => {
    delete (globalThis as { __cinatraArtifactReviewGateSeam?: unknown }).__cinatraArtifactReviewGateSeam;
    if (savedKey === undefined) delete process.env.CINATRA_CONTEXT_ATTEST_KEY;
    else process.env.CINATRA_CONTEXT_ATTEST_KEY = savedKey;
  });

  it.each([
    { name: "signed context", node: "context", own: true, marked: true },
    { name: "pending approval", node: "pending", own: true, marked: true },
    { name: "inherited inputs", node: "approval", own: false, marked: false },
    { name: "compiled step", node: "approval", own: true, marked: false },
    { name: "compiled step that declares the context list", node: "own-context", own: true, marked: true },
    { name: "compiled step, no context renderer installed", node: "approval", own: true, marked: false, installed: false },
    { name: "signed context, no context renderer installed", node: "context", own: true, marked: true, installed: false },
    { name: "unsigned context", node: null, own: true, marked: false },
    { name: "copied schema mark", node: "other", own: false, marked: false },
  ])("stores the context mark only for a signed context pause ($name) -7456", async ({ node, own, marked, installed = true }) => {
    const key = "x-gate-of-context-step";
    const values = {
      slotMeta: { slotId: "notes", resolutionMode: "accumulate" },
      candidates: [{ artifactId: "a" }], selectedRefs: [],
    };
    contextRenderer.id = installed ? "@example/lists:context" : undefined;
    bindSteps([{ stepNumber: 1, pauseNode: "approval" }, { stepNumber: 2, pauseNode: "own-context", xRenderer: "@example/lists:context" }]);
    gateIndexSpy.mockResolvedValue(0);
    const run = { ...makeRun(), inputParams: own ? { slotMeta: { slotId: "other" } } : values };
    const task = pausedTask(node && signedClaim(node));
    task.history[0]!.parts[0]!.text = JSON.stringify(own ? values : { approve: true });
    if (node === "pending") {
      task.history[0]!.parts = [];
      task.metadata.pendingApproval = Object.assign({}, OWN_SCHEMA, values);
    } else if (node === "other") {
      task.metadata.pendingApproval = Object.assign({}, OWN_SCHEMA, {
        [key]: { pause: `wayflow-${TASK}`, slotId: "notes" },
      });
    }
    await handleWayflowTaskState({ authority: TEST_AUTHORITY, runId: run.id, run, fromStatus: "running", task });
    const frame = drawn();
    expect(frame.values).toMatchObject(values);
    expect(storeMock.writeDurableHitlGateArtifact).toHaveBeenCalledOnce();
    const row = storeMock.writeDurableHitlGateArtifact.mock.calls.at(-1)?.[0] as { inputSchema: unknown };
    for (const schema of [frame.schema, row.inputSchema]) {
      // red-first-expect: missing context mark
      if (marked) expect(schema, "missing context mark").toHaveProperty(key, { pause: `wayflow-${TASK}`, slotId: "notes" });
      else expect(schema).not.toHaveProperty(key);
    }
  });

  it("the road that skips B: the second pause, signed by C, takes C's review marker", async () => {
    await pause(await compileSteps(lanternFlow()), signedClaim("check_proofs"), 1);
    expect(emitSpy).toHaveBeenCalled();
    expect(routedToReview()).toBe(true);
  });

  it("the road that skips B, the review declined: C's renderer, schema and step number are drawn, and the answer is read against C's schema", async () => {
    declineReview();
    await pause(await compileSteps(lanternFlow()), signedClaim("check_proofs"), 1);
    const g = drawn();
    expect(g.xRenderer).toBe("@example-org/lantern-agent:proof-form");
    expect(g.values.stepNumber).toBe(3);
    expect(g.props).toEqual(["proofNote"]);
    // The submit reads the gate it was drawn from (the durable row): C's schema.
    const persisted = storeMock.writeDurableHitlGateArtifact.mock.calls.at(-1)?.[0] as { xRenderer: string; inputSchema: unknown } | undefined;
    expect(persisted?.xRenderer).toBe("@example-org/lantern-agent:proof-form");
    const reading = readSchemaFieldGate(persisted?.inputSchema);
    expect(reading.kind === "fields" ? reading.fields : reading.kind).toEqual(["proofNote"]);
  });

  it("the full road: each pause keeps the step it had", async () => {
    const steps = await compileSteps(lanternFlow());
    declineReview();
    const seen: Array<[string, unknown]> = [];
    for (const [node, place] of [["ask_size", 0], ["ask_colour", 1], ["check_proofs", 2]] as const) {
      vi.clearAllMocks();
      declineReview();
      await pause(steps, signedClaim(node), place);
      const g = drawn();
      seen.push([g.xRenderer, g.values.stepNumber]);
    }
    expect(seen).toEqual([
      ["@example-org/lantern-agent:size-form", 1],
      ["@example-org/lantern-agent:colour-form", 2],
      ["@example-org/lantern-agent:proof-form", 3],
    ]);
  });

  it("steps compiled before the stamp: the pause keeps the positional placement exactly as before", async () => {
    await pause(withoutStamps(await compileSteps(lanternFlow())), signedClaim("check_proofs"), 1);
    const g = drawn();
    expect(g.xRenderer).toBe("@example-org/lantern-agent:colour-form");
    expect(g.values.stepNumber).toBe(2);
    expect(emitSpy).not.toHaveBeenCalled();
  });

  it("a pause without a verified node (no claim, or another key): the positional placement, as before", async () => {
    const steps = await compileSteps(lanternFlow());
    for (const claim of [null, signedClaim("check_proofs", "another-key")]) {
      vi.clearAllMocks();
      await pause(steps, claim, 1);
      const g = drawn();
      expect(g.xRenderer).toBe("@example-org/lantern-agent:colour-form");
      expect(g.values.stepNumber).toBe(2);
    }
  });

  it("a signed node no step names, where the position picked another node's step: nothing of any step is drawn", async () => {
    await pause(await compileSteps(lanternFlow()), signedClaim("ask_elsewhere"), 1);
    const g = drawn();
    expect(g.xRenderer).toBe(SCHEMA_FIELD_FALLBACK_RENDERER_ID);
    expect(g.values.stepNumber).toBeUndefined();
    expect(g.props).toEqual(["ownField"]);
    expect(emitSpy).not.toHaveBeenCalled();
  });

  it("a signed node two stamped steps name: nothing of either is drawn", async () => {
    const steps = (await compileSteps(lanternFlow())).map((s) => (s.name === "ask_colour" ? { ...s, pauseNode: "check_proofs" } : s));
    await pause(steps, signedClaim("check_proofs"), 2);
    const g = drawn();
    expect(g.xRenderer).toBe(SCHEMA_FIELD_FALLBACK_RENDERER_ID);
    expect(g.props).toEqual(["ownField"]);
    expect(emitSpy).not.toHaveBeenCalled();
  });

  it("two steps drawn by one renderer keep their own records: the road that skips B draws C's own field", async () => {
    await pause(await compileSteps(sharedRendererFlow()), signedClaim("ask_finish"), 1);
    const g = drawn();
    expect(g.xRenderer).toBe("@example-org/lantern-agent:one-form");
    expect(g.props).toEqual(["finish"]);
    expect(g.values.stepNumber).toBe(3);
  });

  it("a pause reported again keeps its place", async () => {
    declineReview();
    const steps = await compileSteps(lanternFlow());
    const seen: unknown[] = [];
    for (let i = 0; i < 2; i += 1) {
      vi.clearAllMocks();
      declineReview();
      await pause(steps, signedClaim("check_proofs"), 1);
      seen.push(drawn().values.stepNumber);
    }
    expect(seen).toEqual([3, 3]);
  });

  it("an embedded flow's gate keeps its step by position; a root gate after it is placed by its node", async () => {
    const steps = await compileSteps(embeddedFlow());
    declineReview();
    // Full road: the embedded gate pauses second and is drawn as its FlowNode step.
    await pause(steps, signedClaim("wick-ask_wick"), 1);
    expect(drawn().xRenderer).toBe("@example-org/lantern-agent:wick-form");
    // A road that skips A: the embedded gate pauses first; the position picks A's step, which is another node's.
    vi.clearAllMocks();
    declineReview();
    await pause(steps, signedClaim("wick-ask_wick"), 0);
    expect(drawn().xRenderer).toBe(SCHEMA_FIELD_FALLBACK_RENDERER_ID);
    // On that road C pauses second, where the position picks the embedded step.
    vi.clearAllMocks();
    declineReview();
    await pause(steps, signedClaim("check_proofs"), 1);
    const g = drawn();
    expect(g.xRenderer).toBe("@example-org/lantern-agent:proof-form");
    expect(g.props).toEqual(["proofNote"]);
  });
});
