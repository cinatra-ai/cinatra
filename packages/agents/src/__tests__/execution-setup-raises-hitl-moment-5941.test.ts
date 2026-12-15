/**
 * cinatra#5941 — A SETUP QUESTION RAISES CORE'S AGENT INPUT CARD.
 *
 * A run whose required start input is not answered parks on a setup question
 * before it dispatches. Once the park wins, the run states the `hitl` moment
 * through the coordinator (`onAgentHitl`), with the setup question's own
 * reference, and the card that moment mounts is core's agent input card
 * (`LIFECYCLE_MOMENT_CARD_KIND.hitl`). Both setup roads are driven with a
 * made-up agent through `runAgentBuilderExecutionJob`: the per-field question
 * and the grouped setup form. The coordinator's entry is observed; the rest is
 * the product's own code.
 *
 * A run whose start inputs are all answered parks at its schedule step: the
 * executor states the `schedule` moment (`stateRunScheduleMoment`).
 *
 * Each test asserts what only its branch does: the per-field road asks for one
 * field by its name; the grouped road asks for every pending field under the
 * grouped renderer. This file is the proof unit `agents:run-start`: each proof
 * records at its end that it ran, and the file's closing check fails the run
 * when one did not.
 */
import { describe, it, expect, vi, beforeEach } from "vitest";
import { LIFECYCLE_MOMENT_CARD_KIND } from "@cinatra-ai/agent-ui-protocol/renderable-views";

const storeMock = vi.hoisted(() => ({
  readAgentRunById: vi.fn(),
  readAgentTemplateById: vi.fn(),
  readAgentTemplates: vi.fn(async () => []),
  readAgentTemplateVersionBySemver: vi.fn(async () => null),
  readAgentTemplateVersionById: vi.fn(async () => null),
  transitionRunStatus: vi.fn<(...args: unknown[]) => Promise<void>>(async () => {}),
  RunTransitionError: class RunTransitionError extends Error {
    code: string;
    constructor(args: { code: string }) {
      super(args.code);
      this.code = args.code;
    }
  },
  findSavedConnectionForAgentUrl: vi.fn(async () => null),
  updateAgentRunA2ATaskId: vi.fn(async () => undefined),
  updateAgentRunA2AContextId: vi.fn(async () => undefined),
  setAgentRunTokenHash: vi.fn(async () => undefined),
  writeDurableHitlGateArtifact: vi.fn(async () => undefined),
}));
vi.mock("../store", () => storeMock);

const triggerStoreMock = vi.hoisted(() => ({
  readRunTriggerByRunId: vi.fn(async (): Promise<{ triggerType: string } | null> => null),
}));
vi.mock("../trigger-store", () => triggerStoreMock);
vi.mock("../agent-run-serde", async (orig) => ({
  ...(await orig<typeof import("../agent-run-serde")>()),
  assertAgentRunScopeAuthorized: vi.fn(async () => undefined),
  assertAgentRunDispatchAuthorized: vi.fn(async () => undefined),
}));
vi.mock("../trigger-gate", () => ({ isTriggerReleased: vi.fn(async () => true) }));
vi.mock("../skill-autosave", () => ({
  runSkillAutosaveOnRunCompletion: vi.fn(async () => undefined),
}));
vi.mock("../wayflow-url", () => ({
  WAYFLOW_UNDICI_TIMEOUT_MS: 60_000,
  WAYFLOW_A2A_TIMEOUT_MS: 60_000,
  resolveWayflowUrl: vi.fn(() => "http://wayflow.test"),
  describeWayflowDispatchError: vi.fn((e: unknown) => String(e)),
  AGENT_RUN_TIMEOUT_MAX_SECONDS: 86_400,
}));
vi.mock("@cinatra-ai/a2a", async (orig) => {
  const actual = (await orig()) as Record<string, unknown>;
  return { ...actual, rememberLatestWayflowGateTask: vi.fn(async () => undefined) };
});

// The gate the adapter emitted is what the park seam reads back.
const onInterruptSpy = vi.hoisted(() => vi.fn());
vi.mock("@cinatra-ai/agent-ui-protocol/server", async (orig) => {
  const actual = (await orig()) as Record<string, unknown>;
  return {
    ...actual,
    publishAgUiEvent: vi.fn(async () => undefined),
    enrichSchemaWithResolvedData: vi.fn(async (schema: unknown) => ({ ...(schema as object) })),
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

const coordinator = vi.hoisted(() => ({
  onAgentHitl: vi.fn(async () => undefined),
  stateRunScheduleMoment: vi.fn(async () => undefined),
}));
vi.mock("../lifecycle-coordinator", async (orig) => ({
  ...(await orig<typeof import("../lifecycle-coordinator")>()),
  ...coordinator,
}));

import { runAgentBuilderExecutionJob } from "../execution";
import {
  expectEveryLifecycleCardProved,
  provedLifecycleCard,
} from "../../../agent-ui-protocol/src/__tests__/support/lifecycle-card-proofs";


const RUN_ID = "run-made-up-setup-5941";
const ORG_ID = "org-made-up-setup";
const GROUPED_SETUP_FORM = "@cinatra-ai/agent-builder:grouped-setup-form";

function makeRun() {
  return {
    id: RUN_ID,
    templateId: "tmpl-made-up-setup",
    versionId: null,
    runBy: "user-made-up",
    status: "queued",
    inputParams: {},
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
    humanPresent: true,
    executionAttemptId: null,
  };
}

function makeTemplate(fields: Record<string, Record<string, unknown>>) {
  return {
    id: "tmpl-made-up-setup",
    orgId: ORG_ID,
    creatorId: null,
    name: "Made-up setup agent",
    description: "",
    sourceNl: "",
    compiledPlan: [],
    inputSchema: { properties: fields, required: Object.keys(fields) },
    outputSchema: null,
    taskSpec: null,
    status: "published",
    packageName: null,
    packageVersion: null,
    gatedSteps: [],
    triggerMode: "full",
    approvalPolicy: null,
    agentDependencies: null,
    createdAt: new Date("2026-01-01"),
    updatedAt: new Date("2026-01-01"),
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  triggerStoreMock.readRunTriggerByRunId.mockResolvedValue(null);
  storeMock.readAgentRunById.mockResolvedValue(makeRun());
  storeMock.transitionRunStatus.mockImplementation(async () => {});
});

describe("a setup question raises core's agent input card (cinatra#5941)", () => {
  // red-first-pin: the per-field question states the hitl moment once the park wins
  it("the per-field question states the hitl moment once the park wins", async () => {
    storeMock.readAgentTemplateById.mockResolvedValue(makeTemplate({ topic: { type: "string" } }));

    await runAgentBuilderExecutionJob({ runId: RUN_ID }, "job-made-up-setup-1");

    // Only the per-field road asks for one field by its name.
    const emitted = onInterruptSpy.mock.calls.at(-1) as unknown[];
    expect(emitted[1]).not.toBe(GROUPED_SETUP_FORM);
    expect(emitted[4]).toBe("topic");
    expect(coordinator.onAgentHitl).toHaveBeenCalledTimes(1);
    const [input] = coordinator.onAgentHitl.mock.calls[0] as unknown as [
      { run: { id: string; orgId: string; status: string }; screenRef: string },
    ];
    expect(input.run).toEqual({ id: RUN_ID, orgId: ORG_ID, status: "pending_approval" });
    expect(input.screenRef).toBe(`setup-${RUN_ID}`);
    expect(LIFECYCLE_MOMENT_CARD_KIND.hitl).toBe("agent_hitl_screen");
    provedLifecycleCard("agent_hitl_screen", "a per-field setup question states the hitl moment");
  });

  // red-first-pin: the grouped setup form states the hitl moment once the park wins
  it("the grouped setup form states the hitl moment once the park wins", async () => {
    // Two pending fields that opt into the grouped form: the grouped road.
    storeMock.readAgentTemplateById.mockResolvedValue(
      makeTemplate({
        topic: { type: "string", "x-renderer": GROUPED_SETUP_FORM },
        audience: { type: "string" },
      }),
    );

    await runAgentBuilderExecutionJob({ runId: RUN_ID }, "job-made-up-setup-2");

    // Only the grouped road asks for every pending field at once, under the grouped renderer, with no field name.
    const emitted = onInterruptSpy.mock.calls.at(-1) as unknown[];
    expect(emitted[1]).toBe(GROUPED_SETUP_FORM);
    expect(Object.keys((emitted[0] as { properties: Record<string, unknown> }).properties).sort()).toEqual(["audience", "topic"]);
    expect(emitted[4]).toBeUndefined();
    expect(coordinator.onAgentHitl).toHaveBeenCalledTimes(1);
    const [input] = coordinator.onAgentHitl.mock.calls[0] as unknown as [{ screenRef: string }];
    expect(input.screenRef).toBe(`setup-${RUN_ID}`);
    provedLifecycleCard("agent_hitl_screen", "the grouped setup form states the hitl moment");
  });

  // red-first-pin: a park that lost its race states no moment
  it("a park that lost its race states no moment", async () => {
    storeMock.readAgentTemplateById.mockResolvedValue(makeTemplate({ topic: { type: "string" } }));
    storeMock.transitionRunStatus.mockImplementation(async (...args: unknown[]) => {
      if (args[1] === "queued" && args[2] === "pending_approval") {
        throw new storeMock.RunTransitionError({ code: "stale_from_status" });
      }
    });

    await runAgentBuilderExecutionJob({ runId: RUN_ID }, "job-made-up-setup-3");

    expect(coordinator.onAgentHitl).not.toHaveBeenCalled();
  });

  // red-first-pin: a run whose start inputs are answered states the schedule moment at its schedule step
  it("a run whose start inputs are answered states the schedule moment at its schedule step", async () => {
    storeMock.readAgentRunById.mockResolvedValue({ ...makeRun(), inputParams: { topic: "a made-up topic" } });
    storeMock.readAgentTemplateById.mockResolvedValue(makeTemplate({ topic: { type: "string" } }));

    await runAgentBuilderExecutionJob({ runId: RUN_ID, resumedFromSetup: true }, "job-made-up-setup-4");

    // The run parks at its schedule step, and only there: no setup question is asked.
    expect(coordinator.onAgentHitl).not.toHaveBeenCalled();
    expect(coordinator.stateRunScheduleMoment).toHaveBeenCalledTimes(1);
    const [input] = coordinator.stateRunScheduleMoment.mock.calls[0] as unknown as [{ run: { id: string } }];
    expect(input.run.id).toBe(RUN_ID);
    const edges = storeMock.transitionRunStatus.mock.calls.map((call) => {
      const args = call as unknown as unknown[];
      return `${String(args[1])}->${String(args[2])}`;
    });
    expect(edges).toEqual(["queued->pending_trigger"]);
    expect(LIFECYCLE_MOMENT_CARD_KIND.schedule).toBe("trigger_schedule_proposal");
    provedLifecycleCard("trigger_schedule_proposal", "the executor states the schedule moment");
  });
});

// Proof unit agents:run-start, closed at the END of the file: its closing test
// runs after the proofs and fails the run when one of them did not run
// (cinatra#5941).
// red-first-pin: every proof of this lifecycle proof unit ran in this run
expectEveryLifecycleCardProved("agents:run-start");
