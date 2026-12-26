/**
 * cinatra#7093: a schedule that fires is a start of the agent, so the access set on the agent is
 * asked before the run is let go.
 *
 * Real: the job of a schedule. Doubles: the stores, the queue and the access decision, which has
 * its own tests. All people are made up.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

const RUN_ID = "run-7093-fire";
const run = vi.hoisted(() => ({ row: {} as Record<string, unknown> }));
const store = vi.hoisted(() => ({
  readAgentRunById: vi.fn(async () => ({ ...run.row })),
  readAgentTemplateById: vi.fn(async () => null),
  transitionRunStatus: vi.fn(async () => undefined),
  RunTransitionError: class RunTransitionError extends Error {
    code = "stale_from_status";
  },
}));
const gate = vi.hoisted(() => ({ markTriggerReleased: vi.fn(async () => undefined) }));
const enqueue = vi.hoisted(() => ({ enqueueAgentRun: vi.fn(async () => undefined) }));
const access = vi.hoisted(() => ({ assertAgentStartAllowed: vi.fn(async (_asked: unknown) => ({})) }));
const coordinator = vi.hoisted(() => ({
  advanceAgentRun: vi.fn(async () => undefined),
  clearRunLifecycleMoment: vi.fn(async () => undefined),
  launchAgentRun: vi.fn(),
}));
const row = vi.hoisted(() => ({ triggerType: "scheduled", enabled: true, stoppedAt: null, jobSchedulerId: null }));

vi.mock("server-only", () => ({}));
vi.mock("../store", () => store);
vi.mock("../trigger-store", () => ({ readRunTriggerByRunId: vi.fn(async () => ({ runId: RUN_ID, ...row })) }));
vi.mock("../trigger-claim", () => ({
  withTriggerClaim: async (_id: string, body: (live: unknown) => Promise<unknown>) => body({ runId: RUN_ID, ...row }),
  TriggerClaimUnavailableError: class extends Error {},
}));
vi.mock("../trigger-job-id", () => ({
  scheduleIdOfJob: () => null,
  firstScheduleId: () => "",
  rowNamesJob: () => true,
}));
vi.mock("../trigger-gate", () => gate);
vi.mock("../trigger-schedule", () => ({ scheduleTrigger: vi.fn(), cancelTriggerSchedule: vi.fn() }));
vi.mock("../pm-link-store", () => ({ deletePmLinkByRunId: vi.fn() }));
vi.mock("../run-waits-for-schedule", () => ({ runSetupIsOpen: () => false }));
vi.mock("../lifecycle-coordinator", () => coordinator);
vi.mock("../agent-start-access", () => access);
vi.mock("@/lib/agent-run-enqueue", () => enqueue);
vi.mock("@/lib/background-jobs", () => ({ ensureBackgroundJobRuntime: vi.fn() }));
vi.mock("@/lib/pm-integration-providers", () => ({ readRunTriggerPmState: vi.fn(async () => ({ state: "no-link" })) }));
vi.mock("@/lib/org-write/agent-run-authority-mint", () => ({ mintTriggerReleaseAuthority: () => ({}) }));
vi.mock("@/lib/org-write/dispatch-freeze", () => ({ readOrgArchivedAtForDispatch: vi.fn(async () => false) }));

import { runAgentRunTriggerReleaseJob } from "../trigger-release-job";

const fire = () => runAgentRunTriggerReleaseJob({ runId: RUN_ID }, "job-1");
const refuse = () =>
  access.assertAgentStartAllowed.mockRejectedValueOnce(
    Object.assign(new Error("refused"), { code: "AGENT_TEMPLATE_SCOPE_DENIED", reason: "not_in_access_setting" }),
  );

beforeEach(() => {
  vi.clearAllMocks();
  run.row = { id: RUN_ID, templateId: "tpl", orgId: "org", runBy: "member", status: "armed" };
});

describe("a schedule that fires asks the access set on the agent (cinatra#7093)", () => {
  it("fails the run of a person the setting no longer names, and starts nothing", async () => {
    refuse();
    await fire();
    expect(access.assertAgentStartAllowed).toHaveBeenCalledWith({ templateId: "tpl", orgId: "org", userId: "member" });
    expect(store.transitionRunStatus).toHaveBeenCalledWith(
      RUN_ID,
      "armed",
      "failed",
      { error: "run refused: the agent\x27s scope no longer authorizes this run (not_in_access_setting)" },
      {},
    );
    expect(gate.markTriggerReleased).not.toHaveBeenCalled();
    expect(coordinator.advanceAgentRun).not.toHaveBeenCalled();
    expect(enqueue.enqueueAgentRun).not.toHaveBeenCalled();
  });

  it("lets the run of a person the setting names go", async () => {
    await fire();
    expect(access.assertAgentStartAllowed).toHaveBeenCalledTimes(1);
    expect(enqueue.enqueueAgentRun).toHaveBeenCalledTimes(1);
  });

  it("does not ask for a run that another run started", async () => {
    run.row.startedByRunId = "run-parent";
    await fire();
    expect(access.assertAgentStartAllowed).not.toHaveBeenCalled();
    expect(enqueue.enqueueAgentRun).toHaveBeenCalledTimes(1);
  });

  it("releases nothing when the setting cannot be read, so the job is retried", async () => {
    access.assertAgentStartAllowed.mockRejectedValueOnce(new Error("no answer"));
    await expect(fire()).rejects.toThrow("no answer");
    expect(gate.markTriggerReleased).not.toHaveBeenCalled();
    expect(store.transitionRunStatus).not.toHaveBeenCalled();
  });
});
