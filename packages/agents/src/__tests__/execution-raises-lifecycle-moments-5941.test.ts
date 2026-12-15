import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

// cinatra#5941 — THE RUN RAISES CORE'S CARD AT ITS MOMENT, during a WayFlow pause.
//
// `handleWayflowTaskState` is driven with a made-up agent (no extension's
// name). The coordinator's two entries are observed, everything between the
// pause and those entries is the product's own code:
//   - a gate that declares an artifact review states the `review` moment
//     (`onRunStoppedAtReviewGate`), whose card is core's review card, and is
//     emitted with core's review renderer, never with a surface of step data;
//   - a gate whose message asks which context to use states the `hitl` moment
//     (`onAgentHitl`), whose card is core's agent input card;
//   - an ordinary gate states no moment here (an approval of work already done:
//     execution.ts, the parkRun note); its card is read from the gate's own
//     durable record, so it is no road of this file.
// Each case asserts what only its branch does: a first pause moves the run to
// pending_approval, a pause seen again while the run already waits moves
// nothing. This file is the proof unit `agents:wayflow-pause`: each proof
// records at its end that it ran, and the file's closing check fails the run
// when one did not.

import { ARTIFACT_REVIEW_REDIRECT_RENDERER_ID, SCHEMA_FIELD_FALLBACK_RENDERER_ID } from "../agent-builder-ids";
import { LIFECYCLE_MOMENT_CARD_KIND } from "@cinatra-ai/agent-ui-protocol/renderable-views";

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
import {
  expectEveryLifecycleCardProved,
  provedLifecycleCard,
} from "../../../agent-ui-protocol/src/__tests__/support/lifecycle-card-proofs";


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
    expect(LIFECYCLE_MOMENT_CARD_KIND.review).toBe("artifact_review_gate");
    expect(coordinator.onAgentHitl).not.toHaveBeenCalled();
    // Emitted with core's review renderer, and with no step choice: never a surface of step data.
    expect(onInterruptSpy).toHaveBeenCalledTimes(1);
    const call = onInterruptSpy.mock.calls[0] as unknown[];
    expect(call[1]).toBe(ARTIFACT_REVIEW_REDIRECT_RENDERER_ID);
    expect(call[5]).toBeUndefined();
    // Only the first pause moves the run to pending_approval.
    expect(storeMock.transitionRunStatus).toHaveBeenCalledTimes(1);
    expect((storeMock.transitionRunStatus.mock.calls[0] as unknown[]).slice(0, 3)).toEqual([RUN_ID, "running", "pending_approval"]);
    provedLifecycleCard("artifact_review_gate", "a first review pause states the review moment");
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
    expect(storeMock.transitionRunStatus).not.toHaveBeenCalled();
    provedLifecycleCard("artifact_review_gate", "a review pause seen again states the review moment");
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
    expect(LIFECYCLE_MOMENT_CARD_KIND.hitl).toBe("agent_hitl_screen");
    expect(coordinator.onRunStoppedAtReviewGate).not.toHaveBeenCalled();
    // Drawn by core's context selector, and no step choice travels with a context ask.
    const call = onInterruptSpy.mock.calls.at(-1) as unknown[];
    // Read after the run's own module graph is loaded (a static import of the
    // bindings module ahead of it loads that graph before this file's mocks).
    const { resolveRendererIdForKind } = await import("../field-renderer-bindings.server");
    expect(call[1]).toBe(resolveRendererIdForKind("context-selector") ?? SCHEMA_FIELD_FALLBACK_RENDERER_ID);
    expect(call[5]).toBeUndefined();
    // Only the first pause moves the run to pending_approval.
    expect(storeMock.transitionRunStatus).toHaveBeenCalledTimes(1);
    provedLifecycleCard("agent_hitl_screen", "a first context ask states the hitl moment");
    provedLifecycleCard("context_step", "a context ask pauses on core's context selector");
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
    expect(storeMock.transitionRunStatus).not.toHaveBeenCalled();
    provedLifecycleCard("agent_hitl_screen", "a context ask seen again states the hitl moment");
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

    expect(onInterruptSpy).toHaveBeenCalled();
    expect(coordinator.onRunStoppedAtReviewGate).not.toHaveBeenCalled();
    expect(coordinator.onAgentHitl).not.toHaveBeenCalled();
  });
});

// Proof unit agents:wayflow-pause, closed at the END of the file: its closing
// test runs after the proofs and fails the run when one of them did not run
// (cinatra#5941).
// red-first-pin: every proof of this lifecycle proof unit ran in this run
expectEveryLifecycleCardProved("agents:wayflow-pause");
