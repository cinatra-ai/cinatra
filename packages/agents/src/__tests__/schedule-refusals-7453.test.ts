import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  buildCron,
  DEFAULT_RECURRING_CONFIG,
  describeRecurrence,
  parseCronToRecurring,
  recurringRefusal,
  scheduleRefusal,
  type ArmedScheduleSelection,
  type RecurringConfig,
} from "../trigger-recurrence";
import {
  armRunScheduleForActor,
  setRunTriggerForActor,
  updateRunTriggerScheduleForActor,
} from "../trigger-service";
import {
  adjustTriggerSchedule,
  confirmTriggerScheduleProposal,
  proposeTriggerSchedule,
  reproposeExpiredSchedule,
} from "../trigger-schedule-proposal-service";

const effects = vi.hoisted(() => ({
  row: vi.fn(), intent: vi.fn(), enqueue: vi.fn(), cancel: vi.fn(),
  launch: vi.fn(), mint: vi.fn(), transition: vi.fn(),
}));
const verify = vi.hoisted(() => vi.fn());
vi.mock("@/lib/trigger-schedule-proposal-token", () => ({
  verifyTriggerScheduleProposalToken: verify,
  verifyTriggerScheduleProposalTokenDetailed: () => ({ outcome: "expired", proposal: verify() }),
  proposalConsumeKey: () => "key",
  mintTriggerScheduleProposalToken: effects.mint,
}));
vi.mock("../trigger-schedule-proposal-store", () => ({
  readProposalConsume: async () => null,
  spendProposalWithinTx: effects.intent,
}));
vi.mock("../lifecycle-coordinator", () => ({ launchAgentRun: effects.launch }));
vi.mock("../runtime-install-gate", () => ({ assertAgentPackageRunnable: async () => null }));
vi.mock("@/lib/pm-integration-providers", () => ({
  syncRunTriggerPmTask: vi.fn(),
  deleteRunTriggerPmTask: vi.fn(),
}));
vi.mock("../agent-start-access", () => ({ assertAgentStartAllowed: async () => undefined }));
vi.mock("../store", () => ({
  readAgentRunById: async () => ({ id: "run", runBy: "owner", status: "pending_trigger", orgId: "org" }),
  readAgentTemplateById: async () => ({ id: "template", orgId: "org" }),
  transitionRunStatus: effects.transition,
}));
vi.mock("../trigger-store", () => ({
  readRunTriggerByRunId: async () => ({ triggerType: "recurring", cronExpression: "0 9 * * 1", enabled: true }),
  createOrUpdateRunTrigger: effects.row,
  deleteRunTriggerByRunId: effects.row,
}));
vi.mock("../trigger-schedule", () => ({
  scheduleTrigger: effects.enqueue,
  cancelTriggerSchedule: effects.cancel,
}));

const actor = { userId: "owner", orgId: "org", source: "ui" as const };
const zone = "The schedule has no valid time zone.";
const impossible = "The schedule never starts: no year has this date.";
const invalid: [string, Partial<RecurringConfig>, string, string, string?][] = [
  ["negative weekday", { weekdays: [-1] }, "UTC", "The schedule has no valid weekday."],
  ["fractional weekday", { weekdays: [1.5] }, "UTC", "The schedule has no valid weekday."],
  ["text weekday", { weekdays: ["1" as unknown as number] }, "UTC", "The schedule has no valid weekday."],
  ["bad weekday", { weekdays: [1, 7] }, "UTC", "The schedule has no valid weekday."],
  ["unknown zone", {}, "Unknown/Zone", zone],
  ["empty zone", {}, "", zone],
  ["impossible date", { frequency: "yearly", yearlyMonth: 2, dayOfMonth: 30 }, "UTC", impossible],
  ["bad hour", { hour: 24 }, "UTC", "The schedule has no valid hour."],
  ["bad minute", { minute: -1 }, "UTC", "The schedule has no valid minute."],
  ["bad interval", { interval: 53 }, "UTC", "The schedule has no valid interval."],
  ["bad month", { frequency: "yearly", yearlyMonth: 13 }, "UTC", "The schedule has no valid month."],
  ["bad day", { frequency: "monthly", dayOfMonth: 32 }, "UTC", "The schedule has no valid day of the month."],
  ["week as text", { frequency: "monthly", monthlyMode: "weekday", nthWeek: "2" as unknown as 2 }, "UTC", "The schedule has no valid week of the month."],
  ["bad week", { frequency: "monthly", monthlyMode: "weekday", nthWeek: 5 as 4 }, "UTC", "The schedule has no valid week of the month."],
  ["bad monthly weekday", { frequency: "monthly", monthlyMode: "weekday", monthlyWeekday: -1 }, "UTC", "The schedule has no valid weekday."],
  ["bad kind", {}, "UTC", "The schedule has no valid kind.", "other"],
  ["bad frequency", { frequency: "hourly" as RecurringConfig["frequency"] }, "UTC", "The schedule has no valid frequency."],
  ["bad mode", { frequency: "monthly", monthlyMode: "other" as "date" }, "UTC", "The schedule has no valid kind of day."],
  ["bad anchor", { frequency: "quarterly", quarterAnchor: "other" as "end" }, "UTC", "The schedule has no valid start or end of the quarter."],
];
const noWeek = "The schedule has no valid week of the month.";
const noDate = "The schedule has no valid date.";
const noHour = "The schedule has no valid hour.";
const noMinute = "The schedule has no valid minute.";
const noSuchDays = ["2130-02-30", "2130-04-31", "2131-02-29"];

beforeEach(() => { vi.clearAllMocks(); });

function expectRefused(result: unknown, error: string) {
  expect(result).toMatchObject({ ok: false, error });
  for (const effect of Object.values(effects)) expect(effect).not.toHaveBeenCalled();
}

const roads = ["Arm", "Save", "Confirm", "Adjust", "Expired", "Propose"] as const;
describe.each(roads)("%s 7453", (road) => {
  const submit = (schedule: ArmedScheduleSelection) => {
    const args = { runId: "run", schedule };
    const proposal = { ...actor, templateId: "template", schedule };
    verify.mockReturnValue({ ...proposal, nonce: "nonce" });
    return {
      Arm: () => armRunScheduleForActor(actor, args),
      Save: () => updateRunTriggerScheduleForActor(actor, args),
      Confirm: () => confirmTriggerScheduleProposal(actor, "token"),
      Adjust: () => adjustTriggerSchedule({ ...actor, priorToken: "token", schedule }),
      Expired: () => reproposeExpiredSchedule({ ...actor, priorToken: "token", schedule }),
      Propose: () => proposeTriggerSchedule(proposal),
    }[road]();
  };

  if (road === "Propose" || road === "Adjust" || road === "Expired") {
    it("mints Monday for an empty weekly choice 7453", async () => {
      effects.mint.mockReturnValueOnce({ token: "next", expiresAt: 1 });
      const result = await submit({ kind: "recurring", timezone: "UTC", selection: DEFAULT_RECURRING_CONFIG });
      expect(result.ok).toBe(true);
      expect(effects.mint.mock.calls[0][0].schedule.selection.weekdays).toEqual([1]);
    });
  }

  it.each(invalid)("%s 7453", async (_, fields, timezone, error, kind = "recurring") => {
    const selection = { ...DEFAULT_RECURRING_CONFIG, weekdays: [1], ...fields };
    expectRefused(await submit({ kind: kind as "recurring", selection, timezone }), error);
  });

  it.each(noSuchDays)("a one-off on %s 7453", async (day) => {
    expectRefused(await submit({ kind: "scheduled", runAt: `${day}T09:00`, timezone: "Europe/Berlin" }), noDate);
  });

  it.each([
    ["2130-04-30T24:00", noHour], ["2130-04-30T24:00:00", noHour],
    ["2130-04-30T25:00", noHour], ["2130-04-30T09:60", noMinute],
  ])("a one-off at %s 7453", async (runAt, error) => {
    expectRefused(await submit({ kind: "scheduled", runAt, timezone: "Europe/Berlin" }), error);
  });

  it("a one-off in an unknown zone 7453", async () => {
    expectRefused(await submit({ kind: "scheduled", runAt: "2130-02-28T09:00", timezone: "Unknown/Zone" }), zone);
  });
});

it("an empty weekly choice means Monday 7453", () => {
  expect(recurringRefusal(DEFAULT_RECURRING_CONFIG, "UTC")).toBeNull();
  expect(buildCron(DEFAULT_RECURRING_CONFIG)).toBe("0 9 * * 1");
});

describe("cron text 7453", () => {
  it.each([
    ["0 9 * * *", "Unknown/Zone", zone],
    ["0 9 * * *", "", zone],
    ["0 9 31 2 *", "UTC", impossible],
    ["0 9 31 4,6,9,11 *", "UTC", impossible],
    ["0 9 * * 2#5", "UTC", noWeek],
    ["0 9 * 3 TUE#5", "Europe/Berlin", noWeek],
  ])("%s in %s 7453", async (cronExpression, timezone, error) => {
    expectRefused(await setRunTriggerForActor(actor, {
      runId: "run", triggerType: "recurring", cronExpression, timezone,
    }), error);
  });
});

describe("one-off time 7453", () => {
  it.each(noSuchDays.flatMap((day) => [day + "T09:00", day + "T09:00:00.000Z"]))(
    "refuses %s 7453", async (scheduledAt) => {
      expectRefused(await setRunTriggerForActor(actor, {
        runId: "run", triggerType: "scheduled", scheduledAt, timezone: "UTC",
      }), noDate);
    },
  );

  it.each(["2130-04-30T24:00", "2130-04-30T24:00:00.000Z"])("refuses the hour of %s 7453", async (scheduledAt) => {
    expectRefused(await setRunTriggerForActor(actor, {
      runId: "run", triggerType: "scheduled", scheduledAt, timezone: "UTC",
    }), noHour);
  });

  it("takes the first and the last minute of a day 7453", () => {
    for (const at of ["2130-04-30T00:00", "2130-04-30T23:59", "2130-04-30T23:59:59"]) {
      expect(scheduleRefusal({ kind: "scheduled", runAt: at, timezone: "UTC" })).toBeNull();
    }
  });

  it("is refused in an unknown zone 7453", async () => {
    expectRefused(await setRunTriggerForActor(actor, {
      runId: "run", triggerType: "scheduled", scheduledAt: "2130-02-28T09:00", timezone: "Unknown/Zone",
    }), zone);
  });

  it("takes the 29th of February of a leap year 7453", () => {
    expect(scheduleRefusal({ kind: "scheduled", runAt: "2132-02-29T09:00", timezone: "UTC" })).toBeNull();
  });
});

describe("repeat rows 7453", () => {
  it("reads the ordinal and weekday together 7453", () => {
    const rows = parseCronToRecurring("0 9 * * 2#2");
    expect(describeRecurrence({ ...DEFAULT_RECURRING_CONFIG, ...rows })).toContain("2nd Tue");
  });

  it("leaves an either-day expression outside the form 7453", () => {
    expect(parseCronToRecurring("0 9 8-14 * 2")).toBeNull();
  });

  it.each([2, 4, 6, 9, 11])("refuses day 31 in month %i 7453", (yearlyMonth) => {
    expect(recurringRefusal({
      ...DEFAULT_RECURRING_CONFIG, frequency: "yearly", yearlyMonth, dayOfMonth: 31,
    }, "UTC")).toBe(impossible);
  });

  it("ignores unused fields on leap day 7453", () => {
    expect(recurringRefusal({
      ...DEFAULT_RECURRING_CONFIG, frequency: "yearly", yearlyMonth: 2, dayOfMonth: 29,
      interval: 0, monthlyWeekday: 7, weekdays: [],
    }, "UTC")).toBeNull();
  });
});
