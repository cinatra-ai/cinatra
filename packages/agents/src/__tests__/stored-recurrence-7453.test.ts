import { beforeEach, expect, it, vi } from "vitest";
import * as recurrence from "../trigger-recurrence";
import { setRunTriggerForActor } from "../trigger-service";
import { readRunTriggerByRunId } from "../trigger-store";
import { confirmTriggerScheduleProposal, installIntentFor, installScheduleForIntent, selectionsFromInstalled } from "../trigger-schedule-proposal-service";
import { runAgentRunTriggerReleaseJob } from "../trigger-release-job";
import { AGENT_BUILDER_TOOL_META } from "../mcp/schemas";
import { handleAgentRunTriggerGet, handleAgentRunTriggerSet } from "../mcp/handlers";
import { createTriggerHandlers } from "../../../trigger/src/mcp/handlers";
import { triggerConfigSetSchema } from "../../../trigger/src/mcp/schemas";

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
  TriggerClaimUnavailableError: class extends Error {},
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
  markInstallIntentArmed: async () => undefined,
  markInstallIntentDone: async () => undefined,
}));
vi.mock("@/lib/org-write/authority", () => ({
  verifySessionAuthority: async () => ({ ok: true }), mintSystemWriteAuthority: () => ({}),
}));
vi.mock("@/lib/org-write/dispatch-freeze", () => ({ readOrgArchivedAtForDispatch: async () => false }));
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
vi.mock("@cinatra-ai/agents", () => import("../trigger-service"));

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

it("a raw cron save clears the choice -7453", async () => {
  state.row = null;
  const actor = { userId: "owner", source: "ui" as const };
  const args = { runId: "run", triggerType: "recurring" as const };
  expect((await setRunTriggerForActor(actor, { ...args, selection: { ...DEFAULT_RECURRING_CONFIG, weekdays: [1] } })).ok).toBe(true);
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

/** What a refusal calls each field. */
const SAID: Record<string, string> = {
  frequency: "frequency", interval: "interval", weekdays: "weekday", dayOfMonth: "day of the month",
  monthlyMode: "kind of day (date or weekday)", nthWeek: "week of the month", monthlyWeekday: "weekday",
  quarterAnchor: "start or end of the quarter", yearlyMonth: "month", hour: "hour", minute: "minute",
};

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
        const error = `The schedule has no valid ${SAID[field]}.`;
        expect(await confirm(broken).catch(String)).toEqual({ ok: false, error });
        expect(await saveAny(broken)).toEqual({ ok: false, error });
        expect(state.launch).not.toHaveBeenCalled();
        expect(state.upsert).not.toHaveBeenCalled();
        expect(state.row).toBeNull();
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

const NEVER = "The schedule never starts: no year has this date.";
for (const [yearlyMonth, dayOfMonth] of [[2, 30], [2, 31], [4, 31], [6, 31], [9, 31], [11, 31]]) {
  it(`day ${dayOfMonth} of month ${yearlyMonth} is refused, and a stored one starts nothing and is switched off -7453`, async () => {
    const never = { ...onDay, frequency: "yearly" as const, yearlyMonth, dayOfMonth };
    expect(await confirm(never)).toEqual({ ok: false, error: NEVER });
    expect(await saveAny(never)).toEqual({ ok: false, error: NEVER });
    expect(state.upsert).not.toHaveBeenCalled();
    expect(state.row).toBeNull();
    const row = stored(never);
    state.row = row;
    expect((await readRunTriggerByRunId("run"))?.recurrence).toBe("unreadable");
    await runAgentRunTriggerReleaseJob({ runId: "run" }, "tick");
    expect(state.row).toMatchObject({ enabled: false, recurrence: row.recurrence });
    expect(state.launch).not.toHaveBeenCalled();
  });
}

it("a choice that is replaced by an impossible one after the first check starts nothing -7453", async () => {
  state.row = stored(KINDS[0]!.choice);
  state.pm.mockImplementationOnce(async () => {
    state.row = stored({ ...onDay, frequency: "yearly", yearlyMonth: 2, dayOfMonth: 31 });
    return { kind: "present" };
  });
  await runAgentRunTriggerReleaseJob({ runId: "run" }, "tick").catch(() => undefined);
  expect(state.pm).toHaveBeenCalledTimes(1);
  expect(state.launch).not.toHaveBeenCalled();
});

it("the 31st of every month and 29 February stay valid -7453", async () => {
  for (const choice of [
    { ...onDay, frequency: "monthly" as const, dayOfMonth: 31 },
    { ...onDay, frequency: "yearly" as const, yearlyMonth: 2, dayOfMonth: 29 },
  ]) {
    expect(await confirm(choice)).toMatchObject({ ok: true });
    expect(await saveAny(choice)).toMatchObject({ ok: true });
    await runAgentRunTriggerReleaseJob({ runId: "run" }, "tick");
    expect(state.row?.enabled).toBe(true);
  }
});

it("a confirmed schedule whose stored choice cannot be read is not installed -7453", async () => {
  const intent = { ...stored({}), orgId: "org", requestedBy: "owner", leaseToken: "lease", recurrence: "unreadable" };
  expect(await installScheduleForIntent(intent as unknown as Parameters<typeof installScheduleForIntent>[0])).toBe("failed");
  expect(state.park).toHaveBeenCalledTimes(1);
  expect(state.upsert).not.toHaveBeenCalled();
  expect(state.row).toBeNull();
});

// Every road that sets a schedule, against every kind, and what a tool returns set again unchanged.
const tools = createTriggerHandlers();
const person = { userId: "owner", source: "mcp" };
type Input = Record<string, unknown>;
const triggerSet = (input: Input) => tools.trigger_config_set({ actor: person, input: triggerConfigSetSchema.parse(input) } as never);
const runTriggerSet = (input: Input) =>
  handleAgentRunTriggerSet({ actor: person, input: AGENT_BUILDER_TOOL_META.agent_run_trigger_set!.inputSchema.parse(input) } as never);
const CASES = [
  { name: "daily", choice: { ...base, frequency: "daily" as const, interval: 3 }, starts: ["2026-01-10", "2026-01-13"] },
  { name: "weekly", choice: { ...base, frequency: "weekly" as const, interval: 2 }, starts: ["2026-01-19", "2026-02-02"] },
  { name: "monthly by day", choice: { ...onDay, frequency: "monthly" as const, interval: 2 }, starts: ["2026-01-10", "2026-03-10"] },
  { name: "monthly by weekday", choice: { ...onWeekday, frequency: "monthly" as const, nthWeek: 2 as const, monthlyWeekday: 2 }, starts: ["2026-01-13", "2026-02-10"] },
  { name: "quarterly", choice: { ...onDay, frequency: "quarterly" as const }, starts: ["2026-01-10", "2026-04-10"] },
  { name: "quarterly by weekday", choice: { ...onWeekday, frequency: "quarterly" as const, monthlyWeekday: 1 }, starts: ["2026-04-06", "2026-07-06"] },
  { name: "yearly", choice: { ...onDay, frequency: "yearly" as const, yearlyMonth: 3 }, starts: ["2026-03-10", "2027-03-10"] },
  { name: "yearly by weekday", choice: { ...onWeekday, frequency: "yearly" as const, yearlyMonth: 3, monthlyWeekday: 1 }, starts: ["2026-03-02", "2027-03-01"] },
];
const ROADS: Record<string, (choice: typeof base) => Promise<unknown>> = {
  // The setup form hands its values to the trigger tool; the run page's form and the card save through the service.
  "the form at setup": (selection) =>
    triggerSet({ runId: "run", triggerType: "recurring", selection, cronExpression: recurrence.buildCron(selection) ?? "", timezone }),
  "the run page": (selection) => setRunTriggerForActor({ userId: "owner", source: "ui" }, {
    runId: "run", triggerType: "recurring", selection, cronExpression: recurrence.buildCron(selection) ?? "", timezone }),
  "the chat proposal": (selection) => installScheduleForIntent({
    ...installIntentFor({ kind: "recurring", selection, timezone }), runId: "run", orgId: "org", requestedBy: "owner", leaseToken: "lease",
  } as unknown as Parameters<typeof installScheduleForIntent>[0]),
  "the trigger tool": (selection) =>
    triggerSet({ runId: "run", triggerType: "recurring", selection: recurrence.ownFields?.(selection) ?? selection, timezone }),
  "the run's trigger tool": (selection) =>
    runTriggerSet({ runId: "run", triggerType: "recurring", selection: recurrence.ownFields?.(selection) ?? selection, timezone }),
};
/** The next two days on which the queue would start what was registered last. */
async function nextDays() {
  const opts = (state.upsert.mock.calls.at(-1) as unknown[] | undefined)?.[1] as { pattern: string; tz: string } | undefined;
  const strategy = recurrence.makeRepeatStrategy?.(async () => undefined);
  const first = opts && (await strategy?.(Date.now(), opts));
  const second = first && (await strategy?.(first, opts));
  return [first, second].map((at) => (at ? new Date(at).toISOString().slice(0, 10) : null));
}

for (const { name, choice, starts } of CASES) {
  it(`${name}: every road sets the same starts, and what a tool returns is taken back unchanged -7453`, async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      for (const [road, set] of Object.entries(ROADS)) {
        vi.setSystemTime(new Date("2026-01-07T09:00Z"));
        state.row = null;
        state.upsert.mockClear();
        await set(choice);
        expect(await nextDays(), road).toEqual(starts);
      }
      const saved = state.row as unknown as Input;
      vi.setSystemTime(new Date("2026-01-09T09:00Z"));
      for (const [get, set] of [
        [() => tools.trigger_config_get({ actor: person, input: { runId: "run" } } as never), triggerSet],
        [() => handleAgentRunTriggerGet({ actor: person, input: { runId: "run" } } as never), runTriggerSet],
      ] as const) {
        state.upsert.mockClear();
        const returned = JSON.parse(JSON.stringify(await get()));
        expect(await set(returned)).toMatchObject({ runId: "run" });
        expect(await nextDays()).toEqual(starts);
        expect(state.row).toMatchObject({ recurrence: saved.recurrence, timezone });
      }
    } finally {
      vi.useRealTimers();
    }
  });
}

it("a tool that leaves out the weekday is told so and sets nothing -7453", async () => {
  for (const set of [triggerSet, runTriggerSet]) {
    for (const weekdays of [undefined, []]) {
      const selection = JSON.parse(JSON.stringify({ frequency: "weekly", interval: 1, hour: 9, minute: 0, weekdays }));
      expect(await set({ runId: "run", triggerType: "recurring", selection, timezone })).toEqual({ error: "The schedule has no valid weekday." });
    }
  }
  expect(state.upsert).not.toHaveBeenCalled();
  expect(state.row).toBeNull();
});
