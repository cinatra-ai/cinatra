/**
 * The time of a one-off schedule comes while a required connector is not
 * configured (cinatra#6834): the run does not start and its owner is told. A
 * notice that fails fails the attempt, so the job's retry repeats it. A stopped
 * run and a recurring schedule are told nothing new.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

const RUN_ID = "run-held";
const AT = new Date("2026-09-01T09:00:00.000Z");
const h = vi.hoisted(() => ({
  status: "armed",
  triggerType: "scheduled",
  configured: false,
  enqueue: vi.fn(async () => undefined),
  released: vi.fn(async () => undefined),
}));

vi.mock("../store", () => ({
  RunTransitionError: class RunTransitionError extends Error {},
  readAgentRunById: vi.fn(async () => ({ id: RUN_ID, templateId: "tpl", runBy: "user-1", orgId: "org-1", status: h.status })),
  readAgentTemplateById: vi.fn(async () => ({ id: "tpl", packageName: "@example-org/later-agent" })),
  transitionRunStatus: vi.fn(async () => undefined),
  recordRunLifecycleMoment: vi.fn(async () => undefined),
  createAgentRunPendingInput: vi.fn(),
  createAgentRun: vi.fn(),
}));
vi.mock("../trigger-store", () => ({
  readRunTriggerByRunId: vi.fn(async () => ({
    runId: RUN_ID, triggerType: h.triggerType, enabled: true, timezone: "UTC", scheduledAt: AT, cronExpression: null,
    jobSchedulerId: `trigger-release-${RUN_ID}`,
  })),
  createOrUpdateRunTrigger: vi.fn(),
  markTriggerFiredInDb: vi.fn(),
  deleteRunTriggerByRunId: vi.fn(),
}));
vi.mock("../trigger-gate", () => ({ markTriggerReleased: h.released }));
vi.mock("@/lib/agent-run-enqueue", () => ({ enqueueAgentRun: h.enqueue, enqueueDepsForTemplate: vi.fn(() => ({})) }));
vi.mock("../pm-link-store", () => ({ deletePmLinkByRunId: vi.fn() }));
vi.mock("../trigger-schedule", () => ({ scheduleTrigger: vi.fn(), cancelTriggerSchedule: vi.fn() }));
vi.mock("@/lib/background-jobs", () => ({ ensureBackgroundJobRuntime: vi.fn(), BACKGROUND_JOB_NAMES: {} }));
vi.mock("@/lib/pm-integration-providers", () => ({ readRunTriggerPmState: vi.fn(async () => ({ kind: "no-provider" })) }));
vi.mock("@/lib/org-write/agent-run-authority-mint", () => ({ mintTriggerReleaseAuthority: vi.fn(() => ({ kind: "system" })) }));
vi.mock("@/lib/org-write/dispatch-freeze", () => ({ readOrgArchivedAtForDispatch: vi.fn(async () => false) }));
vi.mock("@/lib/authz", () => ({ logAuditEvent: vi.fn(async () => undefined), POLICY_VERSION: "test" }));
vi.mock("@/lib/agent-run-readiness", () => ({
  assertAgentRunReadyByPackage: vi.fn(async () =>
    h.configured ? null : { unconfiguredConnectors: [{ displayName: "Example Connector", packageName: "@example-org/example-connector" }] }),
}));

const told = vi.fn();
async function fire() {
  const { setRunWaitNotifier } = await import("../run-wait-notifier");
  setRunWaitNotifier({ onEnterHumanWait: vi.fn(), onLeaveHumanWait: vi.fn(), onScheduledStartHeld: told } as never);
  const { runAgentRunTriggerReleaseJob } = await import("../trigger-release-job");
  await runAgentRunTriggerReleaseJob({ runId: RUN_ID }, "job");
}

beforeEach(() => {
  h.status = "armed";
  h.triggerType = "scheduled";
  h.configured = false;
  h.enqueue.mockClear();
  h.released.mockClear();
  told.mockReset().mockResolvedValue(undefined);
});

describe("a one-off whose time comes while a required connector is not configured", () => {
  // red-first-expect: expected [] to deeply equal [ [ { runId: 'run-held', …(2) } ] ]
  it("does not start, and tells the owner which connector is missing and which time was missed", async () => {
    await fire();
    expect(told.mock.calls).toEqual([[{ runId: RUN_ID, scheduledAt: AT, connectors: ["Example Connector"] }]]);
    expect(h.enqueue).not.toHaveBeenCalled();
    expect(h.released).not.toHaveBeenCalled();
  });

  it("fails the attempt when the notice cannot be written, so the job repeats it", async () => {
    told.mockRejectedValue(new Error("notice store down"));
    await expect(fire()).rejects.toThrow("notice store down");
  });

  it("tells nothing for a stopped run, for a recurring schedule and for a configured connector", async () => {
    h.status = "stopped";
    await fire();
    h.status = "armed";
    h.triggerType = "recurring";
    await fire();
    h.triggerType = "scheduled";
    h.configured = true;
    await fire().catch(() => undefined);
    expect(told).not.toHaveBeenCalled();
  });
});
