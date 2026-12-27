import { defaultRepeatStrategy } from "bullmq";
import { describe, expect, it } from "vitest";
import {
  buildCron,
  DEFAULT_RECURRING_CONFIG,
  parseCronToRecurring,
  recurringRefusal,
  type RecurringConfig,
} from "../../../packages/agents/src/trigger-recurrence";

const monthly = { frequency: "monthly", interval: 1, monthlyMode: "weekday" } as const;
const sunday = { ...monthly, nthWeek: 4, monthlyWeekday: 0 } as const;
const quarter = { frequency: "quarterly", monthlyMode: "weekday", nthWeek: 2, monthlyWeekday: 2 } as const;
const start = "2027-01-01T00:00Z";
const cases: [string, Partial<RecurringConfig>, string, string, string[]][] = [
  ["first Friday", { ...monthly, nthWeek: 1, monthlyWeekday: 5 }, "UTC", start,
    ["2027-01-01T09:00Z", "2027-02-05T09:00Z", "2027-03-05T09:00Z"]],
  ["second Tuesday", { ...monthly, nthWeek: 2, monthlyWeekday: 2 }, "UTC", start,
    ["2027-01-12T09:00Z", "2027-02-09T09:00Z", "2027-03-09T09:00Z"]],
  ["third Wednesday", { ...monthly, nthWeek: 3, monthlyWeekday: 3 }, "UTC", start,
    ["2027-01-20T09:00Z", "2027-02-17T09:00Z", "2027-03-17T09:00Z"]],
  ["fourth Sunday", sunday, "UTC", start,
    ["2027-01-24T09:00Z", "2027-02-28T09:00Z", "2027-03-28T09:00Z"]],
  ["quarter start", { ...quarter, quarterAnchor: "start" }, "UTC", start,
    ["2027-01-12T09:00Z", "2027-04-13T09:00Z", "2027-07-13T09:00Z"]],
  ["quarter end", { ...quarter, quarterAnchor: "end" }, "UTC", start,
    ["2027-03-09T09:00Z", "2027-06-08T09:00Z", "2027-09-14T09:00Z"]],
  ["yearly weekday", { ...quarter, frequency: "yearly", yearlyMonth: 3 }, "UTC", start,
    ["2027-03-09T09:00Z", "2028-03-14T09:00Z", "2029-03-13T09:00Z"]],
  ["two weekdays", { frequency: "weekly", interval: 1, weekdays: [1, 5] }, "UTC", start,
    ["2027-01-01T09:00Z", "2027-01-04T09:00Z", "2027-01-08T09:00Z"]],
  ["daily", { frequency: "daily", interval: 1, minute: 15 }, "UTC", start,
    ["2027-01-01T09:15Z", "2027-01-02T09:15Z", "2027-01-03T09:15Z"]],
  ["monthly date", { frequency: "monthly", interval: 1, monthlyMode: "date", dayOfMonth: 31 }, "UTC", start,
    ["2027-01-31T09:00Z", "2027-03-31T09:00Z", "2027-05-31T09:00Z"]],
  ["quarterly date", { frequency: "quarterly", monthlyMode: "date", quarterAnchor: "end", dayOfMonth: 7 }, "UTC", start,
    ["2027-03-07T09:00Z", "2027-06-07T09:00Z", "2027-09-07T09:00Z"]],
  ["yearly date", { frequency: "yearly", monthlyMode: "date", yearlyMonth: 4, dayOfMonth: 30 }, "UTC", start,
    ["2027-04-30T09:00Z", "2028-04-30T09:00Z", "2029-04-30T09:00Z"]],
  ["leap day", { frequency: "yearly", monthlyMode: "date", yearlyMonth: 2, dayOfMonth: 29 }, "UTC", start,
    ["2028-02-29T09:00Z", "2032-02-29T09:00Z", "2036-02-29T09:00Z"]],
  ["Berlin spring", sunday, "Europe/Berlin", "2027-02-01T00:00Z",
    ["2027-02-28T08:00Z", "2027-03-28T07:00Z", "2027-04-25T07:00Z"]],
  ["Berlin autumn", sunday, "Europe/Berlin", "2026-09-01T00:00Z",
    ["2026-09-27T07:00Z", "2026-10-25T08:00Z", "2026-11-22T08:00Z"]],
];

// red-first-pin: queue starts 7453 two weekdays 7453
// red-first-pin: queue starts 7453 daily 7453
// red-first-pin: queue starts 7453 monthly date 7453
// red-first-pin: queue starts 7453 quarterly date 7453
// red-first-pin: queue starts 7453 yearly date 7453
// red-first-pin: queue starts 7453 leap day 7453
// red-first-pin: queue starts 7453 the queue reads */15 * * * * 7453
// red-first-pin: queue starts 7453 the queue reads 0 * * * * 7453
// red-first-pin: queue starts 7453 the queue reads 0 9 1,15 * * 7453
// red-first-pin: queue starts 7453 the queue reads 0 9 L * * 7453
// red-first-pin: queue starts 7453 the queue reads 30 0 9 * * * 7453
// red-first-pin: queue starts 7453 the queue reads 0 9 15 * 2 7453
// red-first-pin: queue starts 7453 the queue reads 0 9 8-14 * 2 7453
// red-first-pin: queue starts 7453 the queue reads 0 9 * * 5L 7453
// red-first-pin: queue starts 7453 the queue reads @hourly 7453
// red-first-pin: queue starts 7453 the queue cannot read H 9 * * * 7453
// red-first-pin: queue starts 7453 the queue cannot read @minutely 7453
// red-first-pin: queue starts 7453 the queue cannot read @secondly 7453
describe("queue starts 7453", () => {
  it.each(cases)("%s 7453", (_, fields, tz, from, expected) => {
    const selection = { ...DEFAULT_RECURRING_CONFIG, ...fields };
    const pattern = buildCron(selection);
    let at = Date.parse(from);
    for (const instant of expected) {
      at = defaultRepeatStrategy(at, { pattern, tz })!;
      expect(at).toBe(Date.parse(instant));
    }
    expect(parseCronToRecurring(pattern)).toMatchObject({ hour: 9, minute: 0, ...fields });
  });

  it("refuses a fifth weekday 7453", () => {
    expect(recurringRefusal({ ...DEFAULT_RECURRING_CONFIG, ...sunday, nthWeek: 5 as 4 }, "UTC"))
      .toBe("The schedule has no valid week of the month.");
  });

  // The cron texts the server check keeps as sent, and those it refuses because of this reader.
  it.each([
    "*/15 * * * *", "0 * * * *", "0 9 1,15 * *", "0 9 L * *",
    "30 0 9 * * *", "0 9 15 * 2", "0 9 8-14 * 2", "0 9 * * 5L", "@hourly",
  ])("the queue reads %s 7453", (pattern) => {
    expect(defaultRepeatStrategy(Date.parse(start), { pattern, tz: "UTC" })).toBeGreaterThan(Date.parse(start));
  });

  it.each(["H 9 * * *", "@minutely", "@secondly"])("the queue cannot read %s 7453", (pattern) => {
    expect(() => defaultRepeatStrategy(Date.parse(start), { pattern, tz: "UTC" })).toThrow();
  });
});
