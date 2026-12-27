// red-first-pin: a team scope stays on the copy -6436

import { beforeEach, expect, it, vi } from "vitest";

const store = vi.hoisted(() => ({
  readAgentRunById: vi.fn(),
  readAgentTemplateById: vi.fn(async () => null),
  createAgentRunPendingInput: vi.fn(),
  transitionRunStatus: vi.fn(async () => undefined),
  RunTransitionError: class extends Error {},
}));
vi.mock("../store", () => store);
vi.mock("../trigger-store", () => ({
  readRunTriggerByRunId: vi.fn(async () => ({
    runId: "source",
    triggerType: "recurring",
    enabled: true,
    timezone: "UTC",
    jobSchedulerId: "sched_1",
    stoppedAt: null,
    updatedAt: new Date(0),
  })),
  createOrUpdateRunTrigger: vi.fn(),
  markTriggerFiredInDb: vi.fn(),
  deleteRunTriggerByRunId: vi.fn(),
}));
vi.mock("../trigger-claim", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../trigger-claim")>();
  const { readRunTriggerByRunId } = await import("../trigger-store");
  return {
    ...actual,
    withTriggerClaim: async (
      runId: string,
      body: (live: Awaited<ReturnType<typeof readRunTriggerByRunId>>) => Promise<unknown>,
    ) => body(await readRunTriggerByRunId(runId)),
  };
});
vi.mock("../trigger-gate", () => ({ markTriggerReleased: vi.fn() }));
vi.mock("../pm-link-store", () => ({ deletePmLinkByRunId: vi.fn() }));
vi.mock("../trigger-schedule", () => ({ scheduleTrigger: vi.fn(), cancelTriggerSchedule: vi.fn() }));
vi.mock("@/lib/background-jobs", () => ({
  ensureBackgroundJobRuntime: vi.fn(),
  enqueueBackgroundJob: vi.fn(),
  BACKGROUND_JOB_NAMES: {
    AGENT_BUILDER_EXECUTION: "agent-builder-execution",
    AGENT_RUN_TRIGGER_RELEASE: "agent-run-trigger-release",
  },
}));
vi.mock("@/lib/pm-integration-providers", () => ({
  readRunTriggerPmState: vi.fn(async () => ({ kind: "no-provider" })),
}));
vi.mock("@/lib/agent-run-enqueue", () => ({ enqueueAgentRun: vi.fn() }));

const source = { id: "source", templateId: "template", orgId: "org-1", runBy: "user-1", inputParams: {} };
const team = { v: 1, kind: "team", id: "team-1" };

beforeEach(() => {
  vi.clearAllMocks();
  store.createAgentRunPendingInput.mockResolvedValue({ ...source, id: "copy" });
});

async function tick(launchScopeAnchor: unknown) {
  store.readAgentRunById.mockResolvedValue({ ...source, launchScopeAnchor });
  const { runAgentRunTriggerReleaseJob } = await import("../trigger-release-job");
  await runAgentRunTriggerReleaseJob({ runId: source.id }, "job-1");
  expect(store.createAgentRunPendingInput).toHaveBeenCalledTimes(1);
  return store.createAgentRunPendingInput.mock.calls[0][0].launchScopeAnchor;
}

// The scope is the schedule's, not the person's: no tick asks where the person is today.
it.each([
  ["a team scope", team],
  ["a team scope of a team the owner is not in", { v: 1, kind: "team", id: "team-2" }],
  ["an organization scope", { v: 1, kind: "organization", id: source.orgId }],
  ["a project scope", { v: 1, kind: "project", id: "project-1" }],
  ["a personal scope", { v: 1, kind: "user", id: source.runBy }],
  ["a workspace scope", { v: 1, kind: "workspace" }],
  ["a stored value of another version", { ...team, v: 99 }],
])("%s stays on the copy -6436", async (_label, anchor) => {
  expect(await tick(anchor)).toEqual(anchor);
});

it("a run without a stored scope gives a copy without one -6436", async () => {
  expect(await tick(null)).toBeNull();
});
