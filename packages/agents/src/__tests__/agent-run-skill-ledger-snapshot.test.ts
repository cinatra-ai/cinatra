/**
 * Regression test for the per-run skill-usage ledger (agent_run_skills_used).
 *
 * Root cause of #848: the writer `snapshotSkillsAtRunStart` had ZERO
 * production call sites, so the ledger never populated and the run's Skills
 * tab was always empty. The fix wires the writer into the agent-execution
 * worker (`runAgentBuilderExecutionJob`) — the single per-run seam every run
 * type flows through.
 *
 * This test drives the worker through the setup-interrupt early-exit path
 * (same scaffold as execution-enrichment.test.ts) and asserts a run resolves
 * its assigned skills and snapshots them into the ledger with
 * skillKind="installed". A source-text foundation test cannot catch the
 * unwired-writer regression; a call-path test can.
 */
import { describe, it, expect, vi, beforeEach } from "vitest";

// ---------------------------------------------------------------------------
// Skill-ledger seam under test: the read of the assigned skills (for a run with a
// choice resolveSkillIdsForRecordedChoice, else getAssignedSkillIdsForAgent) and
// snapshotSkillsAtRunStart (the writer). Captured via vi.hoisted so the
// factories can reference them.
// ---------------------------------------------------------------------------
const skillLedgerMock = vi.hoisted(() => ({
  resolveSkillIdsForRecordedChoice: vi.fn(async () => [] as string[]),
  getAssignedSkillIdsForAgent: vi.fn(async () => [] as string[]),
  autoApplyHeadlessRecommendation: vi.fn(async () => ({ mode: "skipped", written: 0 })),
  snapshotSkillsAtRunStart: vi.fn(),
  readRunSkillChoice: vi.fn(),
}));
vi.mock("@/lib/agent-run-actor-resolve", () => ({
  resolveSkillIdsForRecordedChoice: skillLedgerMock.resolveSkillIdsForRecordedChoice,
}));
vi.mock("@/lib/agents-store", () => ({
  getAssignedSkillIdsForAgent: skillLedgerMock.getAssignedSkillIdsForAgent,
}));
vi.mock("@/lib/agent-run-skills-used", () => ({
  snapshotSkillsAtRunStart: skillLedgerMock.snapshotSkillsAtRunStart,
}));
vi.mock("@/lib/run-selected-skill-revisions", () => ({
  readRunSkillChoice: skillLedgerMock.readRunSkillChoice,
}));
vi.mock("../recommendation-interception", () => ({
  autoApplyHeadlessRecommendation: skillLedgerMock.autoApplyHeadlessRecommendation,
  parseLifecycleConfig: () => null,
}));

// ---------------------------------------------------------------------------
// Adapter / enricher mocks — keep real classes, replace the enricher + the
// dispatcher so the setup-interrupt path runs without real UI transport.
// ---------------------------------------------------------------------------
const { enrichSpy, onInterruptSpy } = vi.hoisted(() => ({
  enrichSpy: vi.fn(async (schema: unknown) => ({ ...(schema as object), __enriched: true })),
  onInterruptSpy: vi.fn(),
}));
vi.mock("@cinatra-ai/agent-ui-protocol/server", async (orig) => {
  const actual = (await orig()) as Record<string, unknown>;
  return {
    ...actual,
    enrichSchemaWithResolvedData: enrichSpy,
    // The park seam reads the emitted gate back through this reader before a run
    // may enter `pending_approval`. Serve it from the adapter spy: the suite
    // stays hermetic (no Redis) and still drives the real verification.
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


vi.mock("../trigger-gate", () => ({ isTriggerReleased: vi.fn(async () => true) }));
vi.mock("../skill-autosave", () => ({
  runSkillAutosaveOnRunCompletion: vi.fn(async () => undefined),
}));
vi.mock("../wayflow-url", () => ({
  WAYFLOW_UNDICI_TIMEOUT_MS: 60_000,
  resolveWayflowUrl: vi.fn(() => "http://wayflow.test"),
  AGENT_RUN_TIMEOUT_MAX_SECONDS: 86_400,
}));

import { runAgentBuilderExecutionJob } from "../execution";
import type { AgentRunRecord } from "../store";

function makeRun(overrides: Partial<AgentRunRecord> = {}): AgentRunRecord {
  return {
    id: "run-ledger-1",
    templateId: "tmpl-1",
    versionId: null,
    runBy: "user-a",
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
    producedReviewPark: null,
    authPolicy: null,
    orgId: "org-test",
    projectId: "proj-1",
    assignmentScopeSnapshot: { projectId: "proj-1", orgId: "org-test" },
    idempotencyKey: null,
    oboCeiling: null,
    dependentInstallId: null,
    humanPresent: null, // cinatra#2067 presence discriminator (headless fixture)
    // cinatra#2928 lifecycle moment triple — a fixture run is at no moment.
    lifecycleMoment: null,
    lifecycleCardKind: null,
    lifecycleCardRef: null,
    executionAttemptId: null,
    ...overrides,
  };
}

function makeTemplate(packageName: string | null, inputSchema: Record<string, unknown>) {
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
    packageName,
    packageVersion: null,
    gatedSteps: [],
    triggerMode: "none",
    approvalPolicy: null,
    agentDependencies: null,
    createdAt: new Date("2026-01-01"),
    updatedAt: new Date("2026-01-01"),
  };
}

describe("agent-run skill-usage ledger snapshot (#848)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    skillLedgerMock.readRunSkillChoice.mockReturnValue({ kind: "unanswered" });
    skillLedgerMock.resolveSkillIdsForRecordedChoice.mockResolvedValue([]);
    skillLedgerMock.getAssignedSkillIdsForAgent.mockResolvedValue([]);
    storeMock.transitionRunStatus.mockResolvedValue(undefined);
  });

  it("snapshots the run's resolved skill set at run start (writer is wired)", async () => {
    const run = makeRun();
    storeMock.readAgentRunById.mockResolvedValue(run);
    // Pending required field → the setup-interrupt loop pauses the run and
    // returns, giving a clean early exit AFTER the snapshot seam has run.
    storeMock.readAgentTemplateById.mockResolvedValue(
      makeTemplate("@example/notes", {
        properties: { website: { type: "string", title: "Website" } },
        required: ["website"],
      }),
    );
    skillLedgerMock.getAssignedSkillIdsForAgent.mockResolvedValue([
      "@cinatra-ai/reviewer:agent-review-content",
      "@cinatra-ai/blog:blog-writing",
    ]);

    await runAgentBuilderExecutionJob({ runId: run.id }, "job-1");

    expect(skillLedgerMock.getAssignedSkillIdsForAgent).toHaveBeenCalledExactlyOnceWith("@example/notes");
    expect(skillLedgerMock.resolveSkillIdsForRecordedChoice).not.toHaveBeenCalled();
    expectRestriction(["@cinatra-ai/reviewer:agent-review-content", "@cinatra-ai/blog:blog-writing"]);

    // The writer is invoked with the run id + the resolved skills, kind=installed.
    expect(skillLedgerMock.snapshotSkillsAtRunStart).toHaveBeenCalledTimes(1);
    expect(skillLedgerMock.snapshotSkillsAtRunStart).toHaveBeenCalledWith({
      runId: "run-ledger-1",
      skills: [
        { skillId: "@cinatra-ai/reviewer:agent-review-content", skillKind: "installed" },
        { skillId: "@cinatra-ai/blog:blog-writing", skillKind: "installed" },
      ],
    });
  });

  function expectRestriction(skillIds: string[]) {
    expect(skillLedgerMock.autoApplyHeadlessRecommendation).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ restrictToSkillIds: skillIds }),
    );
  }

  async function startWithSkills() {
    const run = makeRun();
    storeMock.readAgentRunById.mockResolvedValue(run);
    storeMock.readAgentTemplateById.mockResolvedValue(
      makeTemplate("made-up-agent", {
        properties: { topic: { type: "string" } },
        required: ["topic"],
      }),
    );
    skillLedgerMock.resolveSkillIdsForRecordedChoice.mockResolvedValue(["leaf", "twig"]);
    await runAgentBuilderExecutionJob({ runId: run.id }, "job-choice");
    return run;
  }

  function expectReadForAChoice(run: AgentRunRecord) {
    expect(skillLedgerMock.resolveSkillIdsForRecordedChoice).toHaveBeenCalledExactlyOnceWith(
      run, "made-up-agent",
    );
    expect(skillLedgerMock.getAssignedSkillIdsForAgent).not.toHaveBeenCalled();
    expectRestriction(["leaf", "twig"]);
  }

  it("snapshots only the selected skills", async () => {
    skillLedgerMock.readRunSkillChoice.mockReturnValue({
      kind: "selected", selections: [{ skillId: "leaf" }],
    });
    expectReadForAChoice(await startWithSkills());
    expect(skillLedgerMock.snapshotSkillsAtRunStart).toHaveBeenCalledWith({
      runId: "run-ledger-1",
      skills: [{ skillId: "leaf", skillKind: "installed" }],
    });
  });

  it("snapshots only the permitted part of the selected skills", async () => {
    skillLedgerMock.readRunSkillChoice.mockReturnValue({
      kind: "selected", selections: [{ skillId: "leaf" }, { skillId: "branch" }],
    });
    expectReadForAChoice(await startWithSkills());
    expect(skillLedgerMock.snapshotSkillsAtRunStart).toHaveBeenCalledWith({
      runId: "run-ledger-1",
      skills: [{ skillId: "leaf", skillKind: "installed" }],
    });
  });

  it("snapshots no skills after a skip", async () => {
    skillLedgerMock.readRunSkillChoice.mockReturnValue({ kind: "none" });
    expectReadForAChoice(await startWithSkills());
    expect(skillLedgerMock.snapshotSkillsAtRunStart).toHaveBeenCalledWith({
      runId: "run-ledger-1", skills: [],
    });
  });

  it("stops the start when the first choice read fails", async () => {
    skillLedgerMock.readRunSkillChoice.mockImplementationOnce(() => {
      throw new Error("choice unavailable");
    });
    await expect(startWithSkills()).rejects.toThrow("choice unavailable");
    expect(skillLedgerMock.autoApplyHeadlessRecommendation).not.toHaveBeenCalled();
    expect(skillLedgerMock.snapshotSkillsAtRunStart).not.toHaveBeenCalled();
  });

  it("writes no snapshot when the choice read for the record fails", async () => {
    skillLedgerMock.readRunSkillChoice
      .mockReturnValueOnce({ kind: "unanswered" })
      .mockImplementationOnce(() => {
        throw new Error("choice unavailable");
      });
    await startWithSkills();
    expect(skillLedgerMock.snapshotSkillsAtRunStart).not.toHaveBeenCalled();
  });

  async function startWithUnreadAssignments() {
    const run = makeRun();
    storeMock.readAgentRunById.mockResolvedValue(run);
    storeMock.readAgentTemplateById.mockResolvedValue(
      makeTemplate("made-up-agent", {
        properties: { topic: { type: "string" } },
        required: ["topic"],
      }),
    );
    skillLedgerMock.resolveSkillIdsForRecordedChoice.mockRejectedValue(new Error("assignments unavailable"));
    skillLedgerMock.getAssignedSkillIdsForAgent.mockRejectedValue(new Error("assignments unavailable"));
    await runAgentBuilderExecutionJob({ runId: run.id }, "job-unread");
  }

  it("reads a run nobody answered as before, whatever the strict read would say", async () => {
    skillLedgerMock.resolveSkillIdsForRecordedChoice.mockRejectedValue(new Error("assignments unavailable"));
    skillLedgerMock.getAssignedSkillIdsForAgent.mockResolvedValue(["leaf"]);
    const run = makeRun();
    storeMock.readAgentRunById.mockResolvedValue(run);
    storeMock.readAgentTemplateById.mockResolvedValue(
      makeTemplate("made-up-agent", {
        properties: { topic: { type: "string" } },
        required: ["topic"],
      }),
    );

    await runAgentBuilderExecutionJob({ runId: run.id }, "job-unanswered");

    expectRestriction(["leaf"]);
    expect(skillLedgerMock.snapshotSkillsAtRunStart).toHaveBeenCalledExactlyOnceWith({
      runId: "run-ledger-1",
      skills: [{ skillId: "leaf", skillKind: "installed" }],
    });
  });

  // red-first-pin: leaves the record alone when the assigned skills cannot be read: unanswered
  // red-first-pin: leaves the record alone when the assigned skills cannot be read: selected
  it.each([
    ["unanswered", { kind: "unanswered" }],
    ["selected", { kind: "selected", selections: [{ skillId: "leaf" }] }],
  ])("leaves the record alone when the assigned skills cannot be read: %s", async (_name, choice) => {
    skillLedgerMock.readRunSkillChoice.mockReturnValue(choice);
    await startWithUnreadAssignments();
    expect(
      skillLedgerMock.snapshotSkillsAtRunStart.mock.calls,
      "an unread assignment rewrites the record",
    ).toEqual([]);
  });

  // red-first-expect: a skip does not clear the record
  it("clears the record after a skip even when the assigned skills cannot be read", async () => {
    skillLedgerMock.readRunSkillChoice.mockReturnValue({ kind: "none" });
    await startWithUnreadAssignments();
    expect(
      skillLedgerMock.snapshotSkillsAtRunStart.mock.calls, "a skip does not clear the record",
    ).toEqual([[{ runId: "run-ledger-1", skills: [] }]]);
  });

  it("skips the snapshot for templates without a packageName (legacy / DB-only)", async () => {
    const run = makeRun({ id: "run-ledger-2" });
    storeMock.readAgentRunById.mockResolvedValue(run);
    storeMock.readAgentTemplateById.mockResolvedValue(
      makeTemplate(null, {
        properties: { website: { type: "string", title: "Website" } },
        required: ["website"],
      }),
    );

    await runAgentBuilderExecutionJob({ runId: run.id }, "job-2");

    expect(skillLedgerMock.resolveSkillIdsForRecordedChoice).not.toHaveBeenCalled();
    expect(skillLedgerMock.getAssignedSkillIdsForAgent).not.toHaveBeenCalled();
    expect(skillLedgerMock.snapshotSkillsAtRunStart).not.toHaveBeenCalled();
  });
});
