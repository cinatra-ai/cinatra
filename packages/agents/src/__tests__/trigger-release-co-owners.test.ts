import { beforeEach, expect, it, vi } from "vitest";

const copy = vi.hoisted(() => ({
  id: "copy", orgId: "org", templateId: "copy-template",
  authPolicy: null as { allowRunSharing: boolean } | null,
}));
const tick = vi.hoisted(() => ({
  trigger: { triggerType: "recurring", enabled: true, timezone: "UTC", stoppedAt: null },
  launch: vi.fn(async () => ({ carrier: { kind: "run", run: copy } })),
  template: vi.fn<() => Promise<{ agentAuthPolicy: { allowRunSharing: boolean } } | null>>(),
  carry: vi.fn<() => Promise<void>>(),
  openGate: vi.fn<() => Promise<void>>(),
  advance: vi.fn<() => Promise<void>>(),
}));
vi.mock("../trigger-store", () => ({
  readRunTriggerByRunId: vi.fn(async () => tick.trigger),
  createOrUpdateRunTrigger: vi.fn(),
  markTriggerFiredInDb: vi.fn(),
}));
vi.mock("../trigger-claim", () => ({
  withTriggerClaim: async (_id: string, body: (row: typeof tick.trigger) => Promise<void>) =>
    body(tick.trigger),
  TriggerClaimUnavailableError: class extends Error {},
}));
vi.mock("../trigger-gate", () => ({ markTriggerReleased: tick.openGate }));
vi.mock("../store", () => ({
  readAgentRunById: vi.fn(async () => ({
    id: "schedule", orgId: "org", templateId: "template", runBy: "owner", status: "completed",
  })),
  readAgentTemplateById: vi.fn((id: string) => id === copy.templateId ? tick.template() : null),
}));
vi.mock("../pm-link-store", () => ({ deletePmLinkByRunId: vi.fn() }));
vi.mock("../trigger-schedule", () => ({ scheduleTrigger: vi.fn(), cancelTriggerSchedule: vi.fn() }));
vi.mock("@/lib/background-jobs", () => ({ ensureBackgroundJobRuntime: vi.fn() }));
vi.mock("@/lib/agent-run-enqueue", () => ({ enqueueAgentRun: vi.fn() }));
vi.mock("@/lib/pm-integration-providers", () => ({
  readRunTriggerPmState: vi.fn(async () => ({ kind: "no-provider" })),
}));
vi.mock("@/lib/org-write/dispatch-freeze", () => ({ readOrgArchivedAtForDispatch: vi.fn(async () => false) }));
vi.mock("@/lib/org-write/agent-run-authority-mint", () => ({ mintTriggerReleaseAuthority: vi.fn() }));
vi.mock("../lifecycle-coordinator", () => ({
  launchAgentRun: tick.launch,
  advanceAgentRun: tick.advance,
}));
vi.mock("../run-co-owners-store", () => ({ carryCoOwnersToScheduledRun: tick.carry }));

beforeEach(() => {
  vi.clearAllMocks();
  copy.authPolicy = null;
  tick.template.mockResolvedValue({ agentAuthPolicy: { allowRunSharing: true } });
});

it("carries the schedule's co-owners once after launch and finishes before the gate opens", async () => {
  const { runAgentRunTriggerReleaseJob } = await import("../trigger-release-job");
  let carried = false;
  tick.carry.mockImplementationOnce(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
    carried = true;
  });
  const carriedAt: Record<string, boolean> = {};
  tick.openGate.mockImplementationOnce(async () => {
    carriedAt.gateOpens = carried;
  });
  tick.advance.mockImplementationOnce(async () => {
    carriedAt.runStarts = carried;
  });
  await runAgentRunTriggerReleaseJob({ runId: "schedule" }, "job-1");
  expect(tick.carry).toHaveBeenCalledExactlyOnceWith({
    scheduleRunId: "schedule", runId: "copy", orgId: "org",
  });
  expect(tick.template).toHaveBeenCalledOnce();
  expect(tick.launch).toHaveBeenCalledBefore(tick.carry);
  expect(carriedAt).toEqual({ gateOpens: true, runStarts: true });
});

it("starts without co-owners when the template has switched sharing off", async () => {
  const { runAgentRunTriggerReleaseJob } = await import("../trigger-release-job");
  tick.template.mockResolvedValue({ agentAuthPolicy: { allowRunSharing: false } });
  await runAgentRunTriggerReleaseJob({ runId: "schedule" }, "job-1");
  expect(tick.carry).not.toHaveBeenCalled();
  expect(tick.advance).toHaveBeenCalledOnce();
});

it("uses the default policy when the new run's template is missing", async () => {
  const { runAgentRunTriggerReleaseJob } = await import("../trigger-release-job");
  tick.template.mockResolvedValue(null);
  await runAgentRunTriggerReleaseJob({ runId: "schedule" }, "job-1");
  expect(tick.carry).not.toHaveBeenCalled();
  expect(tick.advance).toHaveBeenCalledOnce();
});

it("honors the new run's sharing veto even when its template allows sharing", async () => {
  const { runAgentRunTriggerReleaseJob } = await import("../trigger-release-job");
  copy.authPolicy = { allowRunSharing: false };
  await runAgentRunTriggerReleaseJob({ runId: "schedule" }, "job-1");
  expect(tick.carry).not.toHaveBeenCalled();
  expect(tick.template).not.toHaveBeenCalled();
  expect(tick.advance).toHaveBeenCalledOnce();
});

it("warns with only the run ids and starts without co-owners if the policy read fails", async () => {
  const { runAgentRunTriggerReleaseJob } = await import("../trigger-release-job");
  tick.template.mockRejectedValueOnce(new Error("private details"));
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  try {
    await runAgentRunTriggerReleaseJob({ runId: "schedule" }, "job-1");
    expect(tick.carry).not.toHaveBeenCalled();
    expect(tick.advance).toHaveBeenCalledOnce();
    expect(warn.mock.calls).toEqual([
      ["[trigger-release] Could not carry co-owners from run schedule to run copy"],
    ]);
  } finally {
    warn.mockRestore();
  }
});

const read = vi.hoisted(() => vi.fn());
vi.mock("../db", () => ({
  db: { execute: read },
}));

it("returns after a failed read and warns once with only the run ids", async () => {
  const { carryCoOwnersToScheduledRun } =
    await vi.importActual<typeof import("../run-co-owners-store")>("../run-co-owners-store");
  read.mockRejectedValueOnce(new Error("failed for private-user-id"));
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  try {
    await expect(carryCoOwnersToScheduledRun({
      scheduleRunId: "source-123", runId: "copy-456", orgId: "org",
    })).resolves.toBeUndefined();
    expect(read).toHaveBeenCalledTimes(1);
    expect(warn.mock.calls).toEqual([
      ["[trigger-release] Could not carry co-owners from run source-123 to run copy-456"],
    ]);
  } finally {
    warn.mockRestore();
  }
});
