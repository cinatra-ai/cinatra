import { beforeEach, expect, it, vi } from "vitest";

const copy = vi.hoisted(() => ({
  id: "copy", orgId: "org", templateId: "copy-template",
}));
const tick = vi.hoisted(() => ({
  trigger: { triggerType: "recurring", enabled: true, timezone: "UTC", stoppedAt: null },
  launch: vi.fn(async () => ({ carrier: { kind: "run", run: copy } })),
  template: vi.fn<() => Promise<null>>(),
  carry: vi.fn<() => Promise<void>>(),
  copyChoice: vi.fn<() => Promise<void>>(),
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
vi.mock("@/lib/run-selected-skill-revisions", () => ({ copyRunSkillChoice: tick.copyChoice }));

beforeEach(() => {
  vi.clearAllMocks();
});

type CreationAsked = { create: { input: {
  withinCreateTx: (tx: unknown, run: { id: string; orgId: string }) => Promise<void>;
} } };

// red-first-expect: is not a function
it("copies the co-owners in the run's creation, before its gate opens and before it starts", async () => {
  const { runAgentRunTriggerReleaseJob } = await import("../trigger-release-job");
  const tx = {};
  // As creation does: the companion write is awaited before the run is answered.
  tick.launch.mockImplementationOnce((async ({ create }: CreationAsked) => {
    await create.input.withinCreateTx(tx, { id: copy.id, orgId: copy.orgId });
    return { carrier: { kind: "run", run: copy } };
  }) as never);
  let carried = false;
  tick.carry.mockImplementationOnce(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
    carried = true;
  });
  const after: Record<string, unknown> = {};
  tick.openGate.mockImplementationOnce((async (runId: string) => {
    after.gate = { runId, carried };
  }) as never);
  tick.advance.mockImplementationOnce((async ({ run }: { run: { id: string } }) => {
    after.start = { runId: run.id, carried };
  }) as never);
  await runAgentRunTriggerReleaseJob({ runId: "schedule" }, "job-1");
  expect(tick.carry).toHaveBeenCalledExactlyOnceWith(
    { scheduleRunId: "schedule", runId: "copy", orgId: "org" }, tx,
  );
  // The skill choice of the scheduled run is copied on the same transaction.
  expect(tick.copyChoice).toHaveBeenCalledExactlyOnceWith(tx, "schedule", "copy");
  expect(after).toEqual({
    gate: { runId: "copy", carried: true },
    start: { runId: "copy", carried: true },
  });
  // The rule is asked in the transaction that copies, not here.
  expect(tick.template).not.toHaveBeenCalled();
});

const read = vi.hoisted(() => vi.fn());
vi.mock("../db", () => ({
  db: { transaction: read },
}));

// red-first-expect: is not a function
it("returns after a failed read and warns once with only the run ids", async () => {
  const { carryCoOwnersToScheduledRun } =
    await vi.importActual<typeof import("../run-co-owners-store")>("../run-co-owners-store");
  const execute = vi.fn().mockRejectedValue(new Error("failed for private-user-id"));
  read.mockImplementationOnce(async (body: (tx: unknown) => Promise<void>) => body({ execute }));
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  try {
    await expect(carryCoOwnersToScheduledRun({
      scheduleRunId: "source-123", runId: "copy-456", orgId: "org",
    })).resolves.toBeUndefined();
    expect(execute).toHaveBeenCalledTimes(1);
    expect(warn.mock.calls).toEqual([
      ["[trigger-release] Could not carry co-owners from run source-123 to run copy-456"],
    ]);
  } finally {
    warn.mockRestore();
  }
});
