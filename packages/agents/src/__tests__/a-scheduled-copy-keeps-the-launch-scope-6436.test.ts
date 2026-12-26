// red-first-pin: the copy still starts after the owner leaves the team -6436
// red-first-pin: the copy drops another organization's anchor -6436
// red-first-pin: the copy drops a project anchor outside the owner's grants -6436
// red-first-pin: the copy drops another person's anchor -6436
// red-first-pin: a run without an anchor needs no membership read -6436

import { beforeEach, expect, it, vi } from "vitest";

const store = vi.hoisted(() => ({
  readAgentRunById: vi.fn(),
  readAgentTemplateById: vi.fn(async () => null),
  createAgentRunPendingInput: vi.fn(),
  transitionRunStatus: vi.fn(async () => undefined),
  RunTransitionError: class extends Error {},
}));
const buildActor = vi.hoisted(() => vi.fn());
vi.mock("@/lib/authz/build-actor-context-from-run", () => ({ buildActorContextFromRun: buildActor }));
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
  buildActor.mockResolvedValue({
    principalId: source.runBy,
    organizationId: source.orgId,
    teamIds: [team.id],
    projectGrants: [{ projectId: "project-1", role: "read" }],
  });
  store.createAgentRunPendingInput.mockResolvedValue({ ...source, id: "copy" });
});

async function tick(launchScopeAnchor: unknown) {
  store.readAgentRunById.mockResolvedValue({ ...source, launchScopeAnchor });
  const { runAgentRunTriggerReleaseJob } = await import("../trigger-release-job");
  await runAgentRunTriggerReleaseJob({ runId: source.id }, "job-1");
  expect(store.createAgentRunPendingInput).toHaveBeenCalledTimes(1);
  return store.createAgentRunPendingInput.mock.calls[0][0].launchScopeAnchor;
}

it("a team member keeps the team anchor -6436", async () => {
  expect(await tick(team)).toEqual(team);
  expect(buildActor).toHaveBeenCalledWith(expect.objectContaining({
    id: source.id, runBy: source.runBy, orgId: source.orgId,
  }));
});

it("the copy still starts after the owner leaves the team -6436", async () => {
  buildActor.mockResolvedValueOnce({ principalId: source.runBy, organizationId: source.orgId, teamIds: [] });
  expect(await tick(team)).toBeNull();
});

it("an organization member keeps the organization anchor -6436", async () => {
  const anchor = { v: 1, kind: "organization", id: source.orgId };
  expect(await tick(anchor)).toEqual(anchor);
});

it("the copy drops another organization's anchor -6436", async () => {
  expect(await tick({ v: 1, kind: "organization", id: "org-2" })).toBeNull();
});

it("a project reader keeps the project anchor -6436", async () => {
  const anchor = { v: 1, kind: "project", id: "project-1" };
  expect(await tick(anchor)).toEqual(anchor);
});

it("the copy drops a project anchor outside the owner's grants -6436", async () => {
  expect(await tick({ v: 1, kind: "project", id: "project-2" })).toBeNull();
});

it("a personal run keeps the owner's own anchor -6436", async () => {
  const anchor = { v: 1, kind: "user", id: source.runBy };
  expect(await tick(anchor)).toEqual(anchor);
});

it("the copy drops another person's anchor -6436", async () => {
  expect(await tick({ v: 1, kind: "user", id: "user-2" })).toBeNull();
});

it("a workspace run keeps its anchor without reading membership -6436", async () => {
  const anchor = { v: 1, kind: "workspace" };
  expect(await tick(anchor)).toEqual(anchor);
  expect(buildActor).not.toHaveBeenCalled();
});

it("a run without an anchor needs no membership read -6436", async () => {
  expect(await tick(null)).toBeNull();
  expect(buildActor).not.toHaveBeenCalled();
});

it("an unreadable anchor passes through unchanged -6436", async () => {
  const raw = { ...team, v: 99 };
  expect(await tick(raw)).toEqual(raw);
  expect(buildActor).not.toHaveBeenCalled();
});

it("a failed membership read stops the tick before creation -6436", async () => {
  const error = new Error("membership unavailable");
  buildActor.mockRejectedValueOnce(error);
  await expect(tick(team)).rejects.toBe(error);
  expect(store.createAgentRunPendingInput).not.toHaveBeenCalled();
});
