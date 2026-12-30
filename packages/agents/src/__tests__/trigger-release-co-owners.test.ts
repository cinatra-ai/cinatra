import type { SQL } from "drizzle-orm";
import { PgDialect } from "drizzle-orm/pg-core";
import { beforeEach, expect, it, vi } from "vitest";

const copy = vi.hoisted(() => ({
  id: "copy", orgId: "org", templateId: "copy-template",
}));
const tick = vi.hoisted(() => ({
  trigger: { triggerType: "recurring", enabled: true, timezone: "UTC", stoppedAt: null },
  launch: vi.fn(async () => ({ carrier: { kind: "run", run: copy } })),
  template: vi.fn<() => Promise<null>>(),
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
});

it("carries the co-owners before the gate of the new run opens and before it starts", async () => {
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
  // red-first-expect: to be called once with arguments
  expect(tick.carry).toHaveBeenCalledExactlyOnceWith({
    scheduleRunId: "schedule", runId: "copy", orgId: "org",
  });
  // The rule is asked in the statement that copies, not here.
  expect(tick.template).not.toHaveBeenCalled();
  expect(tick.launch).toHaveBeenCalledBefore(tick.carry);
  expect(carriedAt).toEqual({ gateOpens: true, runStarts: true });
});

const read = vi.hoisted(() => vi.fn());
vi.mock("../db", () => ({
  db: { execute: read },
}));

// red-first-pin: returns after a failed read and warns once with only the run ids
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

it("asks the rule and writes both lists in one statement", async () => {
  const { carryCoOwnersToScheduledRun } =
    await vi.importActual<typeof import("../run-co-owners-store")>("../run-co-owners-store");
  await carryCoOwnersToScheduledRun({ scheduleRunId: "source", runId: "copy", orgId: "org" });
  expect(read).toHaveBeenCalledOnce();
  const { sql } = new PgDialect().sqlToQuery(read.mock.calls[0]![0] as SQL);
  expect(sql).toContain("runListVisibility");
  expect(sql.match(/INSERT INTO/g)).toHaveLength(2);
});
