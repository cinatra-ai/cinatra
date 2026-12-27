import { expect, it, vi } from "vitest";

const tick = vi.hoisted(() => ({
  trigger: { triggerType: "recurring", enabled: true, timezone: "UTC", stoppedAt: null },
  launch: vi.fn(async () => ({ carrier: { kind: "run", run: { id: "copy", orgId: "org" } } })),
  carry: vi.fn<() => Promise<void>>(),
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
vi.mock("../trigger-gate", () => ({ markTriggerReleased: vi.fn() }));
vi.mock("../store", () => ({
  readAgentRunById: vi.fn(async () => ({
    id: "schedule", orgId: "org", templateId: "template", runBy: "owner", status: "completed",
  })),
  readAgentTemplateById: vi.fn(async () => null),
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
vi.mock("../scheduled-run-co-owners", () => ({ carryCoOwnersToScheduledRun: tick.carry }));

it("carries the schedule's co-owners once after launch and finishes before release", async () => {
  const { runAgentRunTriggerReleaseJob } = await import("../trigger-release-job");
  let carried = false;
  tick.carry.mockImplementationOnce(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
    carried = true;
  });
  tick.advance.mockImplementationOnce(async () => {
    expect(carried).toBe(true);
  });
  await runAgentRunTriggerReleaseJob({ runId: "schedule" }, "job-1");
  expect(tick.carry).toHaveBeenCalledExactlyOnceWith({
    scheduleRunId: "schedule", runId: "copy", orgId: "org",
  });
  expect(tick.launch).toHaveBeenCalledBefore(tick.carry);
  expect(tick.advance).toHaveBeenCalledTimes(1);
});

const read = vi.hoisted(() => vi.fn());
vi.mock("../db", () => ({
  db: { transaction: (body: (tx: { execute: typeof read }) => Promise<void>) => body({ execute: read }) },
}));

it("returns after a failed read and warns once with only the run ids", async () => {
  const { carryCoOwnersToScheduledRun } =
    await vi.importActual<typeof import("../scheduled-run-co-owners")>("../scheduled-run-co-owners");
  read.mockRejectedValueOnce(new Error("failed for private-user-id"));
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  try {
    await expect(carryCoOwnersToScheduledRun({
      scheduleRunId: "source-123", runId: "copy-456", orgId: "org",
    })).resolves.toBeUndefined();
    expect(read).toHaveBeenCalledTimes(1);
    expect(warn).toHaveBeenCalledTimes(1);
    const message = warn.mock.calls[0].join(" ");
    expect(message).toContain("source-123");
    expect(message).toContain("copy-456");
    expect(message).not.toContain("private-user-id");
  } finally {
    warn.mockRestore();
  }
});
