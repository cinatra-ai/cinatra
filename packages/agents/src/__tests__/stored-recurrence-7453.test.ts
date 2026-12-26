import { expect, it, vi } from "vitest";
import { DEFAULT_RECURRING_CONFIG, type RecurringConfig } from "../trigger-recurrence";
import { setRunTriggerForActor } from "../trigger-service";
import { readRunTriggerByRunId } from "../trigger-store";
import { selectionsFromInstalled } from "../trigger-schedule-proposal-service";
import { runAgentRunTriggerReleaseJob } from "../trigger-release-job";

const state = vi.hoisted(() => ({
  row: null as Record<string, unknown> | null,
  readRun: vi.fn(async () => ({ id: "run", runBy: "owner", orgId: "org", status: "armed" })),
  pm: vi.fn(async () => ({ kind: "paused" })),
}));
vi.mock("../db", () => ({
  db: {
    insert: () => ({
      values: (values: object) => ({
        onConflictDoUpdate: ({ set }: { set: object }) => ({
          returning: () => {
            state.row = state.row ? { ...state.row, ...set } : { ...values };
            return [state.row];
          },
        }),
      }),
    }),
    select: () => ({ from: () => ({ where: () => state.row ? [state.row] : [] }) }),
  },
}));
vi.mock("../trigger-claim", () => ({
  withTriggerClaim: async (id: string, body: (row: unknown) => unknown) => body(await readRunTriggerByRunId(id)),
}));
vi.mock("../store", () => ({ readAgentRunById: state.readRun, transitionRunStatus: vi.fn(async () => undefined) }));
vi.mock("../trigger-schedule", () => ({
  scheduleTrigger: async () => ({ jobSchedulerId: "job" }),
  cancelTriggerSchedule: vi.fn(),
}));
vi.mock("@/lib/org-write/authority", () => ({ verifySessionAuthority: async () => ({ ok: true }) }));
vi.mock("@/lib/pm-integration-providers", () => ({
  syncRunTriggerPmTask: async () => undefined,
  readRunTriggerPmState: state.pm,
}));
vi.mock("../trigger-gate", () => ({}));
vi.mock("../recommendation-hold", () => ({}));
vi.mock("@/lib/background-jobs", () => ({}));
vi.mock("../runtime-install-gate", () => ({}));
vi.mock("../lifecycle-coordinator", () => ({}));
vi.mock("@/lib/agent-run-enqueue", () => ({}));

async function save(selection: RecurringConfig, timezone = "Europe/Berlin") {
  const result = await setRunTriggerForActor({ userId: "owner", source: "ui" }, {
    runId: "run", triggerType: "recurring", selection, timezone, cronExpression: "ignored",
  });
  expect(result.ok).toBe(true);
  const row = (await readRunTriggerByRunId("run"))!;
  expect(selectionsFromInstalled(row)).toEqual({ kind: "recurring", selection, timezone });
  return row.recurrence?.setOn;
}

for (const frequency of ["daily", "weekly", "monthly", "quarterly", "yearly"] as const) {
  it(`stores and reads ${frequency} and keeps its day until edited -7453`, async () => {
    vi.useFakeTimers();
    try {
      for (const monthlyMode of ["weekday", "date"] as const) {
        state.row = null;
        const choice = { ...DEFAULT_RECURRING_CONFIG, frequency, monthlyMode, weekdays: [0],
          interval: frequency === "quarterly" || frequency === "yearly" ? 1 : 2 };
        vi.setSystemTime(new Date("2026-01-06T23:30Z"));
        expect(await save(choice)).toBe("2026-01-07");
        vi.setSystemTime(new Date("2026-02-07T23:30Z"));
        expect(await save(choice)).toBe("2026-01-07");
        const changed = { ...choice, hour: 10 };
        expect(await save(changed)).toBe("2026-02-08");
        expect(await save(changed, "UTC")).toBe("2026-02-07");
      }
    } finally {
      vi.useRealTimers();
    }
  });
}

it("leaves a paused schedule intact and disables an unreadable one -7453", async () => {
  state.row = null;
  await save({ ...DEFAULT_RECURRING_CONFIG, weekdays: [0], interval: 2 });
  const saved = state.row;
  state.readRun.mockClear();
  state.pm.mockClear();
  await runAgentRunTriggerReleaseJob({ runId: "run" }, "tick");
  expect(state.row).toBe(saved);
  state.row = { ...(saved as Record<string, unknown> | null), recurrence: { setOn: "bad" } };
  await runAgentRunTriggerReleaseJob({ runId: "run" }, "tick");
  expect(state.row.enabled).toBe(false);
  expect(state.pm).toHaveBeenCalledTimes(1);
  expect(state.readRun).not.toHaveBeenCalled();
});

it("defaults an empty weekly choice to Monday and clears it on a raw cron save -7453", async () => {
  state.row = null;
  const actor = { userId: "owner", source: "ui" as const };
  const args = { runId: "run", triggerType: "recurring" as const };
  expect((await setRunTriggerForActor(actor, { ...args, selection: DEFAULT_RECURRING_CONFIG })).ok).toBe(true);
  expect(await readRunTriggerByRunId("run")).toMatchObject({
    cronExpression: "0 9 * * 1", recurrence: { selection: { weekdays: [1] } },
  });
  const cronExpression = "0 9 1,15 * *";
  expect((await setRunTriggerForActor(actor, { ...args, cronExpression })).ok).toBe(true);
  expect(await readRunTriggerByRunId("run")).toMatchObject({ cronExpression, recurrence: null });
});
