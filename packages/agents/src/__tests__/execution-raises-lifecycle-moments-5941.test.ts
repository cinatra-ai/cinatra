import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

// This file proves that a WayFlow pause makes core raise its card: a gate that
// declares an artifact review states the review moment with core's review
// renderer, and a context ask states the agent input moment on core's context
// selector. It is one of the proofs for cinatra#5941 that a lifecycle card stays
// raised by core.
//
// `handleWayflowTaskState` is driven for a made-up agent; only the
// coordinator's two entries are observed. Each case asserts what only its
// branch does: a first pause moves the run to pending_approval, a pause seen
// again while the run already waits moves nothing. With only the required
// extensions present the context ask still states the agent input moment, with
// the renderer the product resolves there.

import { readFileSync } from "node:fs";
import { ARTIFACT_REVIEW_REDIRECT_RENDERER_ID, SCHEMA_FIELD_FALLBACK_RENDERER_ID } from "../agent-builder-ids";
import { GENERATED_FIELD_RENDERER_BINDINGS } from "@/lib/generated/agent-bindings";

// The renderer ids the run must emit, taken from where core defines them and
// never computed the way the run decides, so a run that falls back fails:
//   - core's review renderer and the generic schema form, the fallback a
//     context ask must NOT get where the context selector is installed
//     (packages/agents/src/agent-builder-ids.ts);
//   - core's context selector: the binding the product's generated table holds
//     for the `context-selector` kind (src/lib/generated/agent-bindings.ts),
//     read from that table directly, not through the run's own resolver.
const REVIEW_RENDERER_ID = ARTIFACT_REVIEW_REDIRECT_RENDERER_ID;
const GENERIC_SCHEMA_FORM_RENDERER_ID = SCHEMA_FIELD_FALLBACK_RENDERER_ID;
const CONTEXT_SELECTOR_RENDERER_ID = GENERATED_FIELD_RENDERER_BINDINGS.find((b) => b.kind === "context-selector")?.id;

// WHICH TREE THIS RUN IS IN, read from the product's own data and not from the
// context selector's binding: the full tree carries extensions outside the
// required lock, and their bindings are in the generated table; the required-only
// tree ("Presence-degraded agents unit suite") carries only the required ones.
const REQUIRED_PACKAGES = new Set(
  (JSON.parse(readFileSync(new URL("../../../../cinatra-required-extensions.lock.json", import.meta.url), "utf8")) as {
    packages: Array<{ packageName: string }>;
  }).packages.map((p) => p.packageName),
);
const OPTIONAL_EXTENSIONS_PRESENT = GENERATED_FIELD_RENDERER_BINDINGS.some((b) => !REQUIRED_PACKAGES.has(b.declaredBy));

/**
 * The renderer a context ask must be emitted with. In the full tree: core's
 * context selector, which must be bound and must not be the generic form. With
 * only the required extensions: the renderer the product resolves there, the
 * context selector when a required extension binds it, else the generic form.
 */
function expectedContextRenderer(): string {
  if (OPTIONAL_EXTENSIONS_PRESENT) {
    expect(CONTEXT_SELECTOR_RENDERER_ID).toBeDefined();
    expect(CONTEXT_SELECTOR_RENDERER_ID).not.toBe(GENERIC_SCHEMA_FORM_RENDERER_ID);
    return CONTEXT_SELECTOR_RENDERER_ID as string;
  }
  return CONTEXT_SELECTOR_RENDERER_ID ?? GENERIC_SCHEMA_FORM_RENDERER_ID;
}

const { enrichSpy, onInterruptSpy } = vi.hoisted(() => ({
  enrichSpy: vi.fn(async (schema: unknown) => ({ ...(schema as object) })),
  onInterruptSpy: vi.fn(),
}));

vi.mock("@cinatra-ai/agent-ui-protocol/server", async (orig) => {
  const actual = (await orig()) as Record<string, unknown>;
  return {
    ...actual,
    enrichSchemaWithResolvedData: enrichSpy,
    // The park seam reads the emitted gate back before the run may park: serve
    // it from the adapter spy, so the real verification runs without Redis.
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
  readRunPauseSteps: vi.fn(async (): Promise<unknown> => {
    throw new Error("no pause steps were compiled from the source bound to the run");
  }),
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
  writeDurableHitlGateArtifact: vi.fn(async () => undefined),
}));
vi.mock("../store", () => storeMock);
vi.mock("../trigger-gate", () => ({ isTriggerReleased: vi.fn(async () => true) }));
vi.mock("../skill-autosave", () => ({
  runSkillAutosaveOnRunCompletion: vi.fn(async () => undefined),
}));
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
    getOrAddWayflowRendererGateIndex: vi.fn(async () => 0),
  };
});

// The coordinator's entries are observed; the rest of the coordinator is real.
const coordinator = vi.hoisted(() => ({
  onRunStoppedAtReviewGate: vi.fn(async () => undefined),
  onAgentHitl: vi.fn(async () => undefined),
}));
vi.mock("../lifecycle-coordinator", async (orig) => ({
  ...(await orig<typeof import("../lifecycle-coordinator")>()),
  ...coordinator,
}));

import { handleWayflowTaskState } from "../execution";
import type { AgentRunRecord } from "../store";

const AUTHORITY = { orgId: "org-made-up", can: () => true };
const RUN_ID = "run-made-up-5941";
const ORG_ID = "org-made-up";

function bindTemplate(steps: unknown[]): void {
  const template = {
    id: "tmpl-made-up-5941",
    orgId: null,
    creatorId: null,
    name: "Made-up agent",
    description: "",
    sourceNl: "",
    compiledPlan: [],
    inputSchema: { properties: {}, required: [] },
    outputSchema: null,
    taskSpec: null,
    status: "published",
    packageName: "@example-org/made-up-agent",
    packageVersion: null,
    gatedSteps: [],
    triggerMode: "none",
    approvalPolicy: { steps },
    agentDependencies: null,
    createdAt: new Date("2026-01-01"),
    updatedAt: new Date("2026-01-01"),
  };
  storeMock.readAgentTemplateById.mockResolvedValue(template as never);
  storeMock.readRunPauseSteps.mockResolvedValue({ approvalPolicy: { steps: structuredClone(steps) } });
}

function makeRun(inputParams: Record<string, unknown> = {}): AgentRunRecord {
  return {
    id: RUN_ID,
    templateId: "tmpl-made-up-5941",
    versionId: null,
    runBy: "user-made-up",
    status: "running",
    inputParams,
    stepResults: null,
    startedAt: null,
    completedAt: null,
    error: null,
    title: null,
    createdAt: new Date("2026-01-01"),
    sourceType: "agent_builder",
    sourceId: null,
    packageVersion: null,
    a2aTaskId: null,
    a2aContextId: null,
    parentRunId: null,
    agUiEnabled: null,
    lgThreadId: null,
    traceId: null,
    timeoutSeconds: null,
    streamedText: null,
    authPolicy: null,
    orgId: ORG_ID,
    projectId: null,
    idempotencyKey: null,
    oboCeiling: null,
    dependentInstallId: null,
  } as unknown as AgentRunRecord;
}

function inputRequiredTask(text?: string) {
  return {
    id: "task-made-up-5941",
    contextId: "ctx-made-up-5941",
    status: { state: "input-required", message: { parts: [] } },
    metadata: {},
    history: text ? [{ role: "agent", parts: [{ kind: "text", text }] }] : [],
  };
}

const GATE = {
  stepNumber: 1,
  nodeType: "input_message",
  requiresApproval: true,
  hitlOwnedBy: "self",
  xRenderer: "@example-org/made-up-agent:output",
};
const REVIEW_GATE = { ...GATE, artifactReviewTargetsInput: "reviewTargets" };
const TARGETS = [{ artifactId: "art-made-up-1", representationRevisionId: "rev-made-up-1" }];

// The boot-bound review seam execution.ts reads off globalThis.
function bindReviewSeam(): void {
  (globalThis as { __cinatraArtifactReviewGateSeam?: unknown }).__cinatraArtifactReviewGateSeam = {
    decideDeclaredReview: async (input: { targets: unknown }) => ({ review: true, targets: input.targets, reason: "review" }),
    emit: async () => ({ ok: true }),
    emitFamily: async () => ({ ok: true }),
    readGate: async () => null,
    listGates: async () => [],
  };
}

describe("a WayFlow pause raises core's card at its moment (cinatra#5941)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    enrichSpy.mockImplementation(async (schema: unknown) => ({ ...(schema as object) }));
    storeMock.transitionRunStatus.mockResolvedValue(undefined);
    bindReviewSeam();
  });
  afterEach(() => {
    delete (globalThis as { __cinatraArtifactReviewGateSeam?: unknown }).__cinatraArtifactReviewGateSeam;
  });

  // red-first-pin: a gate that declares an artifact review states the review moment, whose card is core's review card
  it("a gate that declares an artifact review states the review moment, whose card is core's review card", async () => {
    bindTemplate([REVIEW_GATE]);
    const run = makeRun({ reviewTargets: TARGETS });

    await handleWayflowTaskState({
      authority: AUTHORITY,
      runId: run.id,
      run,
      fromStatus: "running",
      task: inputRequiredTask("One item ready for your review."),
    });

    expect(coordinator.onRunStoppedAtReviewGate).toHaveBeenCalledTimes(1);
    const [input] = coordinator.onRunStoppedAtReviewGate.mock.calls[0] as unknown as [
      { run: { id: string; orgId: string; status: string } },
    ];
    expect(input.run).toEqual({ id: RUN_ID, orgId: ORG_ID, status: "pending_approval" });
    expect(coordinator.onAgentHitl).not.toHaveBeenCalled();
    // Emitted with core's review renderer, and with no step choice: never a surface of step data.
    expect(onInterruptSpy).toHaveBeenCalledTimes(1);
    const call = onInterruptSpy.mock.calls[0] as unknown[];
    expect(call[1]).toBe(REVIEW_RENDERER_ID);
    expect(call[5]).toBeUndefined();
    // Only the first pause moves the run to pending_approval.
    expect(storeMock.transitionRunStatus).toHaveBeenCalledTimes(1);
    expect((storeMock.transitionRunStatus.mock.calls[0] as unknown[]).slice(0, 3)).toEqual([RUN_ID, "running", "pending_approval"]);
  });

  // red-first-pin: a review gate seen again while the run already waits states the review moment again
  it("a review gate seen again while the run already waits states the review moment again", async () => {
    bindTemplate([REVIEW_GATE]);
    const run = makeRun({ reviewTargets: TARGETS });

    await handleWayflowTaskState({
      authority: AUTHORITY,
      runId: run.id,
      run,
      fromStatus: "pending_approval",
      task: inputRequiredTask("One item ready for your review."),
    });

    expect(coordinator.onRunStoppedAtReviewGate).toHaveBeenCalledTimes(1);
    expect(coordinator.onAgentHitl).not.toHaveBeenCalled();
    expect((onInterruptSpy.mock.calls.at(-1) as unknown[])[1]).toBe(REVIEW_RENDERER_ID);
    expect(storeMock.transitionRunStatus).not.toHaveBeenCalled();
  });

  // red-first-pin: a pause that asks which context to use states the hitl moment, whose card is core's agent input card
  it("a pause that asks which context to use states the hitl moment, whose card is core's agent input card", async () => {
    bindTemplate([]);
    const run = makeRun();
    const ask = {
      candidates: [{ artifactId: "a-made-up", representationRevisionId: "r-made-up", semanticAssertionId: "s-made-up" }],
      selectedRefs: [],
      slotMeta: { slotId: "madeUpSlot", resolutionMode: "accumulate", selectionMode: "interactive" },
    };

    await handleWayflowTaskState({
      authority: AUTHORITY,
      runId: run.id,
      run,
      fromStatus: "running",
      task: inputRequiredTask(JSON.stringify(ask)),
    });

    expect(coordinator.onAgentHitl).toHaveBeenCalledTimes(1);
    const [input] = coordinator.onAgentHitl.mock.calls[0] as unknown as [
      { run: { id: string; orgId: string; status: string }; screenRef: string },
    ];
    expect(input.run).toEqual({ id: RUN_ID, orgId: ORG_ID, status: "pending_approval" });
    expect(input.screenRef).toBe("wayflow-task-made-up-5941");
    expect(coordinator.onRunStoppedAtReviewGate).not.toHaveBeenCalled();
    // In the full tree drawn by core's context selector, never by the generic
    // schema form; with only the required extensions, by what the product
    // resolves there. Never with a step choice.
    const call = onInterruptSpy.mock.calls.at(-1) as unknown[];
    expect(call[1]).toBe(expectedContextRenderer());
    expect(call[5]).toBeUndefined();
    // The facts that make it a context ask reach the selector: the slot, its
    // candidates and the picks so far.
    const values = call[2] as Record<string, unknown>;
    expect(values.slotMeta).toEqual(ask.slotMeta);
    expect(values.candidates).toEqual(ask.candidates);
    expect(values.selectedRefs).toEqual([]);
    // Only the first pause moves the run to pending_approval.
    expect(storeMock.transitionRunStatus).toHaveBeenCalledTimes(1);
  });

  // red-first-pin: a context ask seen again while the run already waits states the hitl moment again
  it("a context ask seen again while the run already waits states the hitl moment again", async () => {
    bindTemplate([]);
    const run = makeRun();
    const ask = {
      candidates: [],
      selectedRefs: [],
      slotMeta: { slotId: "madeUpSlot", resolutionMode: "accumulate", selectionMode: "interactive" },
    };

    await handleWayflowTaskState({
      authority: AUTHORITY,
      runId: run.id,
      run,
      fromStatus: "pending_approval",
      task: inputRequiredTask(JSON.stringify(ask)),
    });

    expect(coordinator.onAgentHitl).toHaveBeenCalledTimes(1);
    const [input] = coordinator.onAgentHitl.mock.calls[0] as unknown as [{ screenRef: string }];
    expect(input.screenRef).toBe("wayflow-task-made-up-5941");
    expect((onInterruptSpy.mock.calls.at(-1) as unknown[])[1]).toBe(expectedContextRenderer());
    expect(storeMock.transitionRunStatus).not.toHaveBeenCalled();
  });

  // red-first-pin: an ordinary gate states neither moment here
  it("an ordinary gate states neither moment here", async () => {
    bindTemplate([GATE]);
    const run = makeRun();

    await handleWayflowTaskState({
      authority: AUTHORITY,
      runId: run.id,
      run,
      fromStatus: "running",
      task: inputRequiredTask("Please look at this."),
    });

    // The gate is emitted with its own declared renderer, and the run states no moment.
    expect((onInterruptSpy.mock.calls.at(-1) as unknown[])[1]).toBe(GATE.xRenderer);
    expect(coordinator.onRunStoppedAtReviewGate).not.toHaveBeenCalled();
    expect(coordinator.onAgentHitl).not.toHaveBeenCalled();
  });
});
