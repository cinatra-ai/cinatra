import { beforeEach, expect, it, vi } from "vitest";
import * as recurrence from "../trigger-recurrence";
import { setRunTriggerForActor } from "../trigger-service";
import { readRunTriggerByRunId } from "../trigger-store";
import { confirmTriggerScheduleProposal, installScheduleForIntent, PROPOSAL_REFUSALS, selectionsFromInstalled } from "../trigger-schedule-proposal-service";
import { runAgentRunTriggerReleaseJob } from "../trigger-release-job";

const { DEFAULT_RECURRING_CONFIG } = recurrence;
const state = vi.hoisted(() => ({
  row: null as Record<string, unknown> | null,
  readRun: vi.fn(async () => ({ id: "run", runBy: "owner", orgId: "org", status: "armed" })),
  pm: vi.fn(async () => ({ kind: "paused" })),
  schedule: null as unknown,
  launch: vi.fn(async () => ({ carrier: { kind: "run", run: { id: "run" } } })),
  upsert: vi.fn(async () => ({ id: "job" })),
  park: vi.fn(async () => undefined),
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
vi.mock("../store", () => ({
  readAgentRunById: state.readRun,
  readAgentTemplateById: async () => ({ id: "t", name: "Agent", packageName: "@test/agent", orgId: "org" }),
  transitionRunStatus: vi.fn(async () => undefined),
}));
vi.mock("@/lib/trigger-schedule-proposal-token", () => ({
  verifyTriggerScheduleProposalToken: () => ({ nonce: "n", templateId: "t", schedule: state.schedule }),
  proposalConsumeKey: (nonce: string) => nonce,
}));
vi.mock("../trigger-schedule-proposal-store", () => ({
  readProposalConsume: async () => null,
  claimPendingInstallIntents: async () => [],
  parkInstallIntent: state.park,
  releaseInstallIntent: async () => "retry",
}));
vi.mock("@/lib/org-write/authority", () => ({ verifySessionAuthority: async () => ({ ok: true }) }));
vi.mock("@/lib/pm-integration-providers", () => ({
  syncRunTriggerPmTask: async () => undefined,
  readRunTriggerPmState: state.pm,
}));
vi.mock("../trigger-gate", () => ({}));
vi.mock("../recommendation-hold", () => ({}));
vi.mock("@/lib/background-jobs", () => ({
  BACKGROUND_JOB_NAMES: { AGENT_RUN_TRIGGER_RELEASE: "release" },
  ensureBackgroundJobRuntime: async () => ({
    queue: { upsertJobScheduler: state.upsert, removeJobScheduler: async () => true, getJob: async () => null },
  }),
}));
vi.mock("../runtime-install-gate", () => ({ assertAgentPackageRunnable: async () => null }));
vi.mock("../lifecycle-coordinator", () => ({ launchAgentRun: state.launch }));
vi.mock("@/lib/agent-run-enqueue", () => ({}));

beforeEach(() => {
  vi.clearAllMocks();
  state.row = null;
});

async function save(selection: recurrence.RecurringConfig, timezone = "Europe/Berlin") {
  const result = await setRunTriggerForActor({ userId: "owner", source: "ui" }, {
    runId: "run", triggerType: "recurring", selection, timezone, cronExpression: "ignored",
  });
  expect(result.ok).toBe(true);
  const row = (await readRunTriggerByRunId("run"))!;
  const own = recurrence.ownFields?.(selection) ?? selection;
  expect(selectionsFromInstalled(row)).toMatchObject({ kind: "recurring", selection: own, timezone });
  return recurrence.readRecurrence?.(row.recurrence)?.setOn;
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

it("a hidden field of another kind does not move the counted weeks -7453", async () => {
  vi.useFakeTimers();
  try {
    const choice = { ...DEFAULT_RECURRING_CONFIG, frequency: "weekly" as const, interval: 2, weekdays: [1] };
    vi.setSystemTime(new Date("2026-01-07T09:00Z"));
    expect(await save(choice)).toBe("2026-01-07");
    vi.setSystemTime(new Date("2026-01-14T09:00Z"));
    expect(await save({ ...choice, dayOfMonth: 20, monthlyMode: "weekday", nthWeek: 3, yearlyMonth: 5, quarterAnchor: "end" }))
      .toBe("2026-01-07");
  } finally {
    vi.useRealTimers();
  }
});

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

// Each kind, with each of its fields missing or of a wrong type: confirm, save, stored read, fire.
const timezone = "Europe/Berlin";
const base = { ...DEFAULT_RECURRING_CONFIG, weekdays: [1], interval: 1, dayOfMonth: 10 };
const onDay = { ...base, monthlyMode: "date" as const };
const onWeekday = { ...base, monthlyMode: "weekday" as const };
const KINDS = [
  { name: "daily", choice: { ...base, frequency: "daily" as const }, fields: ["frequency", "interval", "hour", "minute"] },
  { name: "weekly", choice: { ...base, frequency: "weekly" as const }, fields: ["interval", "weekdays", "hour", "minute"] },
  { name: "monthly by day", choice: { ...onDay, frequency: "monthly" as const }, fields: ["interval", "monthlyMode", "dayOfMonth", "hour", "minute"] },
  { name: "monthly by weekday", choice: { ...onWeekday, frequency: "monthly" as const }, fields: ["interval", "monthlyMode", "nthWeek", "monthlyWeekday", "hour", "minute"] },
  { name: "quarterly", choice: { ...onDay, frequency: "quarterly" as const }, fields: ["quarterAnchor", "monthlyMode", "dayOfMonth", "hour", "minute"] },
  { name: "yearly", choice: { ...onDay, frequency: "yearly" as const }, fields: ["yearlyMonth", "monthlyMode", "dayOfMonth", "hour", "minute"] },
];
const saveAny = (selection: unknown) => setRunTriggerForActor({ userId: "owner", source: "ui" }, {
  runId: "run", triggerType: "recurring", selection: selection as typeof base, timezone,
});
const confirm = (selection: unknown) => {
  state.schedule = { kind: "recurring", selection, timezone };
  return confirmTriggerScheduleProposal({ userId: "owner", orgId: "org" }, "token");
};
/** A row whose choice is `selection`, with a valid cron beside it. */
const stored = (selection: unknown) => ({
  runId: "run", triggerType: "recurring", timezone, enabled: true, cronExpression: "0 9 * * *",
  recurrence: { selection, setOn: "2026-01-07" }, releasedAt: null, stoppedAt: null, jobSchedulerId: "job",
});

for (const { name, choice, fields } of KINDS) {
  it(`${name}: a complete choice is confirmed, saved, read and stays on when it fires -7453`, async () => {
    expect(await confirm(choice)).toMatchObject({ ok: true });
    expect(state.launch).toHaveBeenCalledTimes(1);
    expect(await saveAny(choice)).toMatchObject({ ok: true });
    expect((await readRunTriggerByRunId("run"))?.recurrence).toMatchObject({ selection: { frequency: choice.frequency } });
    await runAgentRunTriggerReleaseJob({ runId: "run" }, "tick");
    expect(state.pm).toHaveBeenCalledTimes(1);
    expect(state.row?.enabled).toBe(true);
  });
  for (const field of fields) {
    for (const [fault, value] of [["missing", undefined], ["of a wrong type", { wrong: true }]] as const) {
      it(`${name}: ${field} ${fault} is refused, and a stored one is switched off -7453`, async () => {
        const broken = JSON.parse(JSON.stringify({ ...choice, [field]: value }));
        // The form reads a missing day list as Monday, so confirm and save take it.
        if (!(field === "weekdays" && value === undefined)) {
          expect(await confirm(broken)).toEqual({ ok: false, error: PROPOSAL_REFUSALS.invalid });
          expect(await saveAny(broken)).toMatchObject({ ok: false });
          expect(state.launch).not.toHaveBeenCalled();
          expect(state.upsert).not.toHaveBeenCalled();
          expect(state.row).toBeNull();
        }
        const row = stored(broken);
        state.row = row;
        expect((await readRunTriggerByRunId("run"))?.recurrence).toBe("unreadable");
        await runAgentRunTriggerReleaseJob({ runId: "run" }, "tick");
        expect(state.row).toMatchObject({ enabled: false, recurrence: row.recurrence });
        expect(state.pm).not.toHaveBeenCalled();
      });
    }
  }
}

it("a choice that never occurs is refused at confirm and save, and nothing is created -7453", async () => {
  const never = { ...onDay, frequency: "yearly" as const, yearlyMonth: 2, dayOfMonth: 31 };
  expect(await confirm(never)).toEqual({ ok: false, error: PROPOSAL_REFUSALS.installFailed });
  expect(state.launch).not.toHaveBeenCalled();
  expect(await saveAny(never)).toEqual({ ok: false, error: "schedule failed: the schedule has no next start" });
  expect(state.upsert).not.toHaveBeenCalled();
  expect(state.row).toBeNull();
});

it("a confirmed schedule whose stored choice cannot be read is not installed -7453", async () => {
  const intent = { ...stored({}), orgId: "org", requestedBy: "owner", leaseToken: "lease", recurrence: "unreadable" };
  expect(await installScheduleForIntent(intent as unknown as Parameters<typeof installScheduleForIntent>[0])).toBe("failed");
  expect(state.park).toHaveBeenCalledTimes(1);
  expect(state.upsert).not.toHaveBeenCalled();
  expect(state.row).toBeNull();
});
