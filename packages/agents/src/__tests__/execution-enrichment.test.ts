import { describe, it, expect, vi, beforeEach } from "vitest";

// ---------------------------------------------------------------------------
// Capture spies with vi.hoisted() so they are accessible inside vi.mock()
// factory functions (vi.mock is hoisted above imports, so top-level vars
// declared with `const` are not yet initialized when the factory runs).
// ---------------------------------------------------------------------------
const { enrichSpy, onInterruptSpy } = vi.hoisted(() => {
  const enrichSpy = vi.fn(async (schema: unknown) => ({
    ...(schema as object),
    __enriched: true,
  }));
  const onInterruptSpy = vi.fn();
  return { enrichSpy, onInterruptSpy };
});
// cinatra#5850: the adapters each DualAdapterDispatch is built with, in order.
// red-first-expect: the per-field setup question is given the setup form reader
const dualAdapters = vi.hoisted(() => [] as unknown[][]);

vi.mock("@cinatra-ai/agent-ui-protocol/server", async (orig) => {
  const actual = (await orig()) as Record<string, unknown>;
  // Replace only the enricher and the adapter dispatcher.
  // Keep real AgUiAdapter, A2UiAdapter, publishAgUiEvent, publishA2UiEvent so
  // the `new AgUiAdapter(...)` and `new A2UiAdapter(...)` constructor calls
  // in execution.ts succeed (they need to be real classes).
  return {
    ...actual,
    enrichSchemaWithResolvedData: enrichSpy,
    DualAdapterDispatch: class MockDualAdapterDispatch {
      constructor(...adapters: unknown[]) { dualAdapters.push(adapters); }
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

// ---------------------------------------------------------------------------
// Store mock — readAgentRunById, readAgentTemplateById, transitionRunStatus,
// updateAgentRunA2ATaskId, updateAgentRunA2AContextId.
// ---------------------------------------------------------------------------
const storeMock = vi.hoisted(() => ({
  readAgentRunById: vi.fn(),
  readAgentTemplateById: vi.fn(),
  // cinatra#3089: a pause reads the steps its dispatch compiled from the mounted source; none until the test binds them.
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
// cinatra#3089: the steps the dispatch compiled from the mounted source and bound with it: here the template's policy as
// it was when the test bound it (a copy), never a later template read; with no policy, none compiled (the reader refuses).
function bindTemplate(t: unknown): void {
  storeMock.readAgentTemplateById.mockResolvedValue(t as never);
  const read = t as { approvalPolicy?: unknown } | null | undefined;
  if (read?.approvalPolicy === undefined || read.approvalPolicy === null) storeMock.readRunPauseSteps.mockRejectedValue(new Error("no pause steps were compiled from the source bound to the run"));
  else storeMock.readRunPauseSteps.mockResolvedValue({ approvalPolicy: structuredClone(read.approvalPolicy) });
}
// cinatra#2485 C: the install-scope run gate reads the agent_templates /
// agent_runs rows straight from the DB. This suite already mocks the
// persistence hub (`../store`), so it mocks the gate's persistence too. The
// gate's own behavior is proven in `agent-template-scope.test.ts` (the
// four-level rule), `agent-run-scope-guard.test.ts` (the per-path matrix +
// fire-time recheck) and `agent-run-scope-enforcement-wiring.test.ts` (that all
// three layers actually call it).
vi.mock("../agent-run-serde", async (orig) => ({
  ...(await orig<typeof import("../agent-run-serde")>()),
  assertAgentRunScopeAuthorized: vi.fn(async () => undefined),
  assertAgentRunDispatchAuthorized: vi.fn(async () => undefined),
}));


// Trigger gate + skill autosave — never reached in the setup-interrupt paths.
vi.mock("../trigger-gate", () => ({ isTriggerReleased: vi.fn(async () => true) }));
vi.mock("../skill-autosave", () => ({
  runSkillAutosaveOnRunCompletion: vi.fn(async () => undefined),
}));
vi.mock("../wayflow-url", () => ({
  WAYFLOW_UNDICI_TIMEOUT_MS: 60_000,
  resolveWayflowUrl: vi.fn(() => "http://wayflow.test"),
  AGENT_RUN_TIMEOUT_MAX_SECONDS: 86_400,
}));

// Hermetic: cinatra#3007 puts the produced-output review question before every
// terminal edge, including the human gate's failure callback that an
// unmaterializable gate takes. This suite is about ENRICHMENT, so the question is
// answered here rather than left to reach a store this unit test does not stand
// up — an unreachable store is a fail-closed hold, and a hold that cannot be
// recorded is deliberately a thrown, retryable failure. The seam's own behaviour
// is proved in execution-review-precedes-terminal.test.ts.
vi.mock("../run-produced-review-hold", () => ({
  holdRunForProducedReview: vi.fn(async () => ({
    held: false,
    reason: "no-produced-output",
  })),
}));

// Hermetic: the F1 latest-task write (execution.ts) is fail-closed real Redis
// at every interrupt-emit — stub it so this unit test never opens a real
// connection. All other a2a exports keep their real behavior.
vi.mock("@cinatra-ai/a2a", async (orig) => {
  const actual = (await orig()) as Record<string, unknown>;
  return { ...actual, rememberLatestWayflowGateTask: vi.fn(async () => undefined) };
});

import { runAgentBuilderExecutionJob, handleWayflowTaskState } from "../execution";
import { readSetupFieldGateForm } from "../hitl-gate-submit";
import { SCHEMA_FIELD_FALLBACK_RENDERER_ID } from "../agent-builder-ids";
// cinatra#1939 wave 2: handleWayflowTaskState now requires an org-write authority
// (§2d). Its internal transitionRunStatus is mocked here (no-op), so an inert
// member-shaped authority satisfies the type without affecting behavior.
const TEST_AUTHORITY = { orgId: "org-1", can: () => true };
import type { AgentRunRecord } from "../store";

// ---------------------------------------------------------------------------
// Fixture helpers
// ---------------------------------------------------------------------------

function makeRun(
  overrides: Partial<{
    id: string;
    templateId: string;
    runBy: string | null;
    inputParams: Record<string, unknown>;
  }> = {},
): AgentRunRecord {
  return {
    id: overrides.id ?? "run-test-1",
    templateId: overrides.templateId ?? "tmpl-1",
    versionId: null,
    runBy: overrides.runBy !== undefined ? overrides.runBy : "user-a",
    status: "queued",
    inputParams: overrides.inputParams ?? {},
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
    producedReviewPark: null,
    // Per-run AgentAuthPolicy override (null = inherit).
    authPolicy: null,
    // org id is required because the column is NOT NULL. Test fixtures use a
    // stable value; the field is not load-bearing for the execution-enrichment
    // paths under test.
    orgId: "org-test",
    // projectId is part of AgentRunRecord; tests don't exercise project
    // scoping so a stable null is correct.
    projectId: null,
    // Idempotent agent-task dispatch provenance (null = not a workflow run).
    idempotencyKey: null,
    oboCeiling: null,
    dependentInstallId: null,
    humanPresent: null, // cinatra#2067 presence discriminator (headless fixture)
    // cinatra#2928 lifecycle moment triple — a fixture run is at no moment.
    lifecycleMoment: null,
    lifecycleCardKind: null,
    lifecycleCardRef: null,
    executionAttemptId: null,
  };
}

function makeTemplate(inputSchema: Record<string, unknown>, extra: Record<string, unknown> = {}) {
  return {
    id: "tmpl-1",
    orgId: null,
    creatorId: null,
    name: "Test Agent",
    description: "",
    sourceNl: "",
    compiledPlan: [],
    inputSchema,
    outputSchema: null,
    taskSpec: null,
    status: "published",
    packageName: null,
    packageVersion: null,
    gatedSteps: [],
    triggerMode: "none",
    approvalPolicy: null,
    agentDependencies: null,
    createdAt: new Date("2026-01-01"),
    updatedAt: new Date("2026-01-01"),
    ...extra,
  };
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe("execution.ts — enrichment call sites", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    // Deep spy: marks the envelope AND every inner property with __enriched so
    // both the grouped path (which receives a full object schema) and the
    // per-field path (which now wraps fieldSchema in an envelope and extracts
    // the inner property back out) can assert { __enriched: true }.
    enrichSpy.mockImplementation(async (schema: unknown) => {
      const s = schema as Record<string, unknown>;
      if (s.properties && typeof s.properties === "object") {
        const enrichedInner: Record<string, unknown> = {};
        for (const [k, v] of Object.entries(s.properties as Record<string, unknown>)) {
          enrichedInner[k] = { ...(v as object), __enriched: true };
        }
        return { ...s, properties: enrichedInner, __enriched: true };
      }
      return { ...s, __enriched: true };
    });
    onInterruptSpy.mockReset();
    // Restore transitionRunStatus default (no-op).
    storeMock.transitionRunStatus.mockResolvedValue(undefined);
  });

  // -----------------------------------------------------------------------
  // Call site 2 — per-field setup interrupt (execution.ts line ~698)
  // -----------------------------------------------------------------------
  it("per-field setup interrupt is enriched", async () => {
    const run = makeRun({ runBy: "user-a" });
    storeMock.readAgentRunById.mockResolvedValue(run);
    bindTemplate(
      makeTemplate({
        properties: {
          website: {
            type: "string",
            title: "Website",
            // No x-renderer → per-field path (not grouped).
          },
        },
        required: ["website"],
      }),
    );

    await runAgentBuilderExecutionJob({ runId: run.id }, "job-1");

    expect(enrichSpy).toHaveBeenCalledTimes(1);
    // Enricher must be called with the object-schema envelope (not the flat property).
    expect(enrichSpy.mock.calls[0]![0]).toMatchObject({
      type: "object",
      properties: { website: expect.objectContaining({ type: "string" }) },
    });
    expect((enrichSpy.mock.calls[0] as unknown[])[1]).toEqual({
      userId: "user-a",
      // Transport-registration cutover: execution injects the host email-send capability resolver so the
      // enricher resolves sender aliases registration-driven.
      resolveEmailSendProviders: expect.any(Function),
    });
    // onInterrupt receives the extracted inner property (with __enriched from deep spy).
    expect(onInterruptSpy).toHaveBeenCalledTimes(1);
    expect(onInterruptSpy.mock.calls[0]![0]).toMatchObject({ __enriched: true });
  });

  it("the per-field setup question is given the setup form reader (cinatra#5850)", async () => {
    const run = makeRun({ runBy: "user-a" });
    storeMock.readAgentRunById.mockResolvedValue(run);
    bindTemplate(makeTemplate({ properties: { website: { type: "string", title: "Website" } }, required: ["website"] }));
    dualAdapters.length = 0;

    await runAgentBuilderExecutionJob({ runId: run.id }, "job-1");

    // The A2UI adapter of the question reads its form with the setup reader, and is asked with the field's name.
    const a2ui = dualAdapters.at(-1)?.[1] as { readFormStep?: unknown } | undefined;
    expect(typeof a2ui?.readFormStep, "the per-field setup question is given the setup form reader").toBe("function");
    expect(a2ui!.readFormStep).toBe(readSetupFieldGateForm);
    const [, xRenderer, , reviewTaskId, fieldName] = onInterruptSpy.mock.calls[0]!;
    expect([xRenderer, reviewTaskId, fieldName]).toEqual([SCHEMA_FIELD_FALLBACK_RENDERER_ID, `setup-${run.id}`, "website"]);
  });

  // -----------------------------------------------------------------------
  // Call site 3 — grouped setup interrupt (execution.ts line ~750)
  // -----------------------------------------------------------------------
  it("grouped setup interrupt is enriched", async () => {
    const run = makeRun({ runBy: "user-a" });
    storeMock.readAgentRunById.mockResolvedValue(run);
    // Grouped path: >=2 pending required fields + at least one has
    // "x-renderer": "@cinatra-ai/agent-builder:grouped-setup-form" (opt-in).
    bindTemplate(
      makeTemplate({
        properties: {
          website: {
            type: "string",
            title: "Website",
            "x-renderer": "@cinatra-ai/agent-builder:grouped-setup-form",
          },
          senderEmail: {
            type: "string",
            title: "Sender email",
          },
        },
        required: ["website", "senderEmail"],
      }),
    );

    await runAgentBuilderExecutionJob({ runId: run.id }, "job-1");

    expect(enrichSpy).toHaveBeenCalledTimes(1);
    expect((enrichSpy.mock.calls[0] as unknown[])[1]).toEqual({
      userId: "user-a",
      // Transport-registration cutover: execution injects the host email-send capability resolver so the
      // enricher resolves sender aliases registration-driven.
      resolveEmailSendProviders: expect.any(Function),
    });
    expect(onInterruptSpy).toHaveBeenCalledTimes(1);
    expect(onInterruptSpy.mock.calls[0]![0]).toMatchObject({ __enriched: true });
  });

  // -----------------------------------------------------------------------
  // Call site 1 — WayFlow input-required interrupt (execution.ts line ~301)
  // -----------------------------------------------------------------------
  it("WayFlow input-required interrupt is enriched", async () => {
    const run = makeRun({ runBy: "user-a" });
    // Template with no pending required fields (all resolved) so the setup
    // interrupt loop falls through; we call handleWayflowTaskState directly
    // to drive call site 1.
    bindTemplate(
      makeTemplate(
        { properties: {}, required: [] },
        { approvalPolicy: { steps: [] } },
      ),
    );
    storeMock.updateAgentRunA2ATaskId.mockResolvedValue(undefined);
    storeMock.updateAgentRunA2AContextId.mockResolvedValue(undefined);

    const task = {
      id: "task-wf-1",
      contextId: "ctx-1",
      status: {
        state: "input-required",
        message: { parts: [] },
      },
      metadata: {
        pendingApproval: {
          type: "object",
          properties: {
            confirmRecipients: { type: "boolean", title: "Confirm" },
          },
        },
      },
      history: [],
    };

    await handleWayflowTaskState({ authority: TEST_AUTHORITY,
      runId: run.id,
      run,
      fromStatus: "running",
      task,
    });

    expect(enrichSpy).toHaveBeenCalledTimes(1);
    expect((enrichSpy.mock.calls[0] as unknown[])[1]).toEqual({
      userId: "user-a",
      // Transport-registration cutover: execution injects the host email-send capability resolver so the
      // enricher resolves sender aliases registration-driven.
      resolveEmailSendProviders: expect.any(Function),
    });
    expect(onInterruptSpy).toHaveBeenCalledTimes(1);
    expect(onInterruptSpy.mock.calls[0]![0]).toMatchObject({ __enriched: true });
  });
});
