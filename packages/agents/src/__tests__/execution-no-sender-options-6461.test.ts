import { describe, it, expect, vi, beforeEach } from "vitest";

// ---------------------------------------------------------------------------
// Capture spies with vi.hoisted() so they are accessible inside vi.mock()
// factory functions (vi.mock is hoisted above imports, so top-level vars
// declared with `const` are not yet initialized when the factory runs).
// ---------------------------------------------------------------------------
const { onInterruptSpy, listFromAddresses } = vi.hoisted(() => {
  const onInterruptSpy = vi.fn();
  const listFromAddresses = vi.fn(async () => [{ email: "ada@example.test", displayName: "Ada" }]);
  return { onInterruptSpy, listFromAddresses };
});

// A connected email provider that answers send-as addresses. Core never asks it
// while it shows a form: offering the addresses is the agent's own work, through
// the email connector's read tool in a step of its own flow (cinatra#6461).
vi.mock("@/lib/email-send-providers", async (orig) => ({
  ...((await orig()) as Record<string, unknown>),
  resolveEmailSendProviders: () => [
    {
      definition: { connectorId: "gmail", name: "Gmail" },
      send: vi.fn(),
      findReply: vi.fn(),
      getStatus: vi.fn(),
      listFromAddresses,
    },
  ],
}));

vi.mock("@cinatra-ai/agent-ui-protocol/server", async (orig) => {
  const actual = (await orig()) as Record<string, unknown>;
  // Replace only the adapter dispatcher. Keep real AgUiAdapter, A2UiAdapter,
  // publishAgUiEvent, publishA2UiEvent so the `new AgUiAdapter(...)` and
  // `new A2UiAdapter(...)` constructor calls in execution.ts succeed.
  return {
    ...actual,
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
// unmaterializable gate takes. This suite is about the schema a form is shown with, so the question is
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
    // stable value; the field is not load-bearing for the form paths under test.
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

const NO_OPTIONS = (schema: unknown) => {
  const text = JSON.stringify(schema);
  expect(text).not.toContain("ada@example.test");
  expect(text).not.toContain('"enum"');
  expect(text).not.toContain("x-enum-titles");
};

describe("execution.ts — core fills no sender options into a form (cinatra#6461)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    onInterruptSpy.mockReset();
    storeMock.transitionRunStatus.mockResolvedValue(undefined);
  });

  it("a per-field setup ask for a field named like a sender is shown as the flow declares it", async () => {
    const run = makeRun({ runBy: "user-a" });
    storeMock.readAgentRunById.mockResolvedValue(run);
    bindTemplate(
      makeTemplate({
        properties: { senderEmail: { type: "string", title: "Sender email", format: "email" } },
        required: ["senderEmail"],
      }),
    );

    await runAgentBuilderExecutionJob({ runId: run.id }, "job-1");

    expect(onInterruptSpy).toHaveBeenCalledTimes(1);
    expect(onInterruptSpy.mock.calls[0]![0]).toEqual({ type: "string", title: "Sender email", format: "email", "x-required": true });
    expect(listFromAddresses).not.toHaveBeenCalled();
  });

  it("a grouped setup ask with sender-named fields and the former data-source marker gets no options", async () => {
    const run = makeRun({ runBy: "user-a" });
    storeMock.readAgentRunById.mockResolvedValue(run);
    bindTemplate(
      makeTemplate({
        properties: {
          website: {
            type: "string",
            title: "Website",
            "x-renderer": "@cinatra-ai/agent-builder:grouped-setup-form",
          },
          from: { type: "string", title: "From" },
          mailbox: { type: "string", title: "Mailbox", "x-data-source": "@cinatra-ai/email:send-as-aliases" },
        },
        required: ["website", "from", "mailbox"],
      }),
    );

    await runAgentBuilderExecutionJob({ runId: run.id }, "job-1");

    expect(onInterruptSpy).toHaveBeenCalledTimes(1);
    NO_OPTIONS(onInterruptSpy.mock.calls[0]![0]);
    expect(listFromAddresses).not.toHaveBeenCalled();
  });

  it("a WayFlow pause whose fields are named like a sender or carry the former marker gets no options", async () => {
    const run = makeRun({ runBy: "user-a" });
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
      status: { state: "input-required", message: { parts: [] } },
      metadata: {
        pendingApproval: {
          type: "object",
          properties: {
            reply_to: { type: "string", title: "Reply to" },
            sender: { type: "string", "x-data-source": "@cinatra/connector-gmail:send-as-aliases" },
          },
        },
      },
      history: [],
    };

    await handleWayflowTaskState({ authority: TEST_AUTHORITY, runId: run.id, run, fromStatus: "running", task });

    expect(onInterruptSpy).toHaveBeenCalledTimes(1);
    NO_OPTIONS(onInterruptSpy.mock.calls[0]![0]);
    expect(listFromAddresses).not.toHaveBeenCalled();
  });
});
