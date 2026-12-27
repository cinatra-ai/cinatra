/** The start times of a repeated schedule, as the queue computes them, against a calendar. */
import { defaultRepeatStrategy } from "bullmq";
import { expect, it, vi } from "vitest";
import * as recurrence from "../trigger-recurrence";
import { scheduleTrigger } from "../trigger-schedule";

const upsert = vi.hoisted(() => vi.fn(async (id: string, opts: { pattern: string; tz: string }) =>
  await strategy(SET_AT, opts) === undefined ? undefined : { id }));
vi.mock("@/lib/background-jobs", () => ({
  BACKGROUND_JOB_NAMES: { AGENT_RUN_TRIGGER_RELEASE: "release" },
  ensureBackgroundJobRuntime: async () => ({ queue: { upsertJobScheduler: upsert } }),
}));
vi.mock("../trigger-gate", () => ({}));

const { DEFAULT_RECURRING_CONFIG } = recurrence;
type RecurringConfig = recurrence.RecurringConfig;
// red-first-expect: is not a function
const strategy = (ms: number, options: { pattern: string; tz?: string }) =>
  recurrence.makeRepeatStrategy(defaultRepeatStrategy)(ms, options);
const ZONE = "Europe/Berlin";
const SET_AT = Date.parse("2026-01-07T09:00:00Z");

async function installed(choice: Partial<RecurringConfig>, setOn: string, timezone = ZONE) {
  const selection = { ...DEFAULT_RECURRING_CONFIG, ...choice };
  const schedule = recurrence.storedSchedule({ selection, setOn }, timezone);
  await scheduleTrigger({ runId: "run", triggerType: "recurring", ...schedule, timezone });
  return upsert.mock.calls.at(-1)![1];
}

async function nextTwelve(choice: Partial<RecurringConfig>, at = SET_AT): Promise<string[]> {
  const opts = await installed(choice, new Date(at).toISOString().slice(0, 10));
  const times: string[] = [];
  const clock = new Intl.DateTimeFormat("sv-SE", { timeZone: ZONE, year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit" });
  for (let i = 0; i < 12; i++) {
    at = (await strategy(at, opts))!;
    times.push(clock.format(at));
  }
  return times;
}
const at9 = (days: string) => days.split(" ").map((day) => `${day} 09:00`);

it("every 2 weeks on Monday and Thursday -7453", async () => {
  expect(await nextTwelve({ frequency: "weekly", interval: 2, weekdays: [1, 4] })).toEqual(
    at9("2026-01-08 2026-01-19 2026-01-22 2026-02-02 2026-02-05 2026-02-16 2026-02-19 2026-03-02 2026-03-05 2026-03-16 2026-03-19 2026-03-30"),
  );
});

it("the 2nd Tuesday of each month -7453", async () => {
  expect(await nextTwelve({ frequency: "monthly", monthlyMode: "weekday", nthWeek: 2, monthlyWeekday: 2 })).toEqual(
    at9("2026-01-13 2026-02-10 2026-03-10 2026-04-14 2026-05-12 2026-06-09 2026-07-14 2026-08-11 2026-09-08 2026-10-13 2026-11-10 2026-12-08"),
  );
});

it("every 2 months on the 1st Monday -7453", async () => {
  expect(await nextTwelve({ frequency: "monthly", interval: 2, monthlyMode: "weekday", nthWeek: 1, monthlyWeekday: 1 })).toEqual(
    at9("2026-03-02 2026-05-04 2026-07-06 2026-09-07 2026-11-02 2027-01-04 2027-03-01 2027-05-03 2027-07-05 2027-09-06 2027-11-01 2028-01-03"),
  );
});

it("every 3 days -7453", async () => {
  expect(await nextTwelve({ frequency: "daily", interval: 3 })).toEqual(
    at9("2026-01-10 2026-01-13 2026-01-16 2026-01-19 2026-01-22 2026-01-25 2026-01-28 2026-01-31 2026-02-03 2026-02-06 2026-02-09 2026-02-12"),
  );
});

it("every week on Monday and Thursday -7453", async () => {
  expect((await nextTwelve({ frequency: "weekly", interval: 1, weekdays: [1, 4] })).slice(0, 4)).toEqual(
    at9("2026-01-08 2026-01-12 2026-01-15 2026-01-19"),
  );
});

function walk(c: RecurringConfig) {
  const days: string[] = [];
  let week = 0;
  let month = 0;
  // January 7 is Wednesday. January has every possible day of month.
  for (let day = 1; day <= 20000 && days.length < 12; day++) {
    const date = new Date(SET_AT + day * 86400000);
    const dow = date.getUTCDay();
    const dom = date.getUTCDate();
    const m = date.getUTCMonth() + 1;
    if (dow === 1) week++;
    if (dom === 1) month++;
    const matchesDay = c.monthlyMode === "date" ? dom === c.dayOfMonth
      : dow === c.monthlyWeekday && Math.ceil(dom / 7) === c.nthWeek;
    let matches: boolean;
    switch (c.frequency) {
      case "daily": matches = day % c.interval === 0; break;
      case "weekly": matches = week % c.interval === 0 && c.weekdays.includes(dow); break;
      case "monthly": matches = month % c.interval === 0 && matchesDay; break;
      case "quarterly": matches = (c.quarterAnchor === "start" ? [1,4,7,10] : [3,6,9,12]).includes(m) && matchesDay; break;
      case "yearly": matches = m === c.yearlyMonth && matchesDay; break;
    }
    if (matches) days.push(date.toISOString().slice(0, 10) + " 09:00");
  }
  return days;
}

for (const frequency of ["daily", "weekly", "monthly", "quarterly", "yearly"] as const) {
  for (const interval of [1, 2, 3, 5, 12]) {
    it(`${frequency} interval ${interval} follows the calendar -7453`, async () => {
      for (const choice of [
        { weekdays: [0], dayOfMonth: 31 },
        { weekdays: [1, 4], dayOfMonth: 7, quarterAnchor: "end" as const },
        { weekdays: [2], monthlyMode: "weekday" as const, monthlyWeekday: 0, nthWeek: 4 as const },
      ]) {
        const c = { ...DEFAULT_RECURRING_CONFIG, frequency, interval, ...choice };
        expect(await nextTwelve(c)).toEqual(walk(c));
      }
    });
  }
}

it("starts counting in March for the 31st set in February -7453", async () => {
  const start = Date.parse("2026-02-11T09:00Z");
  const choice = { frequency: "monthly" as const, dayOfMonth: 31 };
  expect((await nextTwelve({ ...choice, interval: 2 }, start)).slice(0, 4))
    .toEqual(at9("2026-03-31 2026-05-31 2026-07-31 2027-01-31"));
  expect((await nextTwelve({ ...choice, interval: 12 }, start)).slice(0, 3))
    .toEqual(at9("2026-03-31 2027-03-31 2028-03-31"));
});

it("shifts gaps and takes only the first occurrence in a fold -7453", async () => {
  for (const [zone, midnight, first, second] of [
    [ZONE, "2026-03-29T00:00+01:00", "2026-03-29T01:30Z", "2026-03-31T00:30Z"],
    [ZONE, "2026-10-25T00:00+02:00", "2026-10-25T00:30Z", "2026-10-27T01:30Z"],
    ["America/New_York", "2026-03-08T00:00-05:00", "2026-03-08T07:30Z", "2026-03-10T06:30Z"],
  ]) {
    const now = Date.parse(midnight);
    const selection = { frequency: "daily", interval: 2, hour: 2, minute: 30 };
    const result = recurrence.judgeRecurrence({ selection }, zone, now);
    if ("error" in result) throw new Error(result.error);
    const schedule = recurrence.storedSchedule(result.recurrence, zone);
    expect(schedule.recurrence).not.toBeNull();
    const opts = { pattern: recurrence.recurrencePattern(schedule.recurrence!), tz: zone };
    expect(await strategy(now, opts)).toBe(Date.parse(first));
    expect(await strategy(Date.parse(first), opts)).toBe(Date.parse(second));
  }
});

it("refuses a stored choice without a time zone -7453", async () => {
  const pattern = recurrence.recurrencePattern({
    selection: { frequency: "daily", interval: 2, hour: 9, minute: 0 }, setOn: "2026-01-07",
  });
  const log = vi.spyOn(console, "error").mockImplementation(() => {});
  try {
    expect(await strategy(SET_AT, { pattern })).toBeUndefined();
    expect(log).toHaveBeenCalledWith("[trigger] cannot compute next repeat time");
  } finally {
    log.mockRestore();
  }
});

it("rejects registration without a next time and accepts a good cron -7453", async () => {
  const pattern = recurrence.recurrencePattern({ selection: { ...DEFAULT_RECURRING_CONFIG, weekdays: [1] }, setOn: "2026-02-31" });
  const register = (cronExpression: string) =>
    scheduleTrigger({ runId: "run", triggerType: "recurring", cronExpression, timezone: ZONE });
  for (const bad of [pattern, pattern.slice(0, -1), "broken"]) {
    await expect(register(bad)).rejects.toThrow("The queue found no next time for this schedule.");
  }
  await expect(register("0 9 * * *")).resolves.toEqual({ jobSchedulerId: "trigger-release-run" });
});

it("refuses an impossible date before installing a scheduler -7453", async () => {
  upsert.mockClear();
  await expect(scheduleTrigger({
    runId: "run", triggerType: "recurring", timezone: ZONE,
    recurrence: { selection: { ...DEFAULT_RECURRING_CONFIG, frequency: "yearly", yearlyMonth: 2, dayOfMonth: 31 }, setOn: "2026-01-07" },
  })).rejects.toThrow("The schedule never starts: no year has this date.");
  expect(upsert).not.toHaveBeenCalled();
});

it("passes a raw cron through the scheduler and the cron reader -7453", async () => {
  const pattern = "0 9 1,15 * *";
  await scheduleTrigger({ runId: "run", triggerType: "recurring", cronExpression: pattern, timezone: ZONE });
  const opts = upsert.mock.calls.at(-1)![1];
  expect(opts).toEqual({ pattern, tz: ZONE });
  expect(await strategy(SET_AT, opts)).toBe(Date.parse("2026-01-15T08:00Z"));
});
