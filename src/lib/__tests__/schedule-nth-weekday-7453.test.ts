/**
 * THE NTH WEEKDAY STARTS ON THAT DAY (cinatra#7453).
 *
 * The schedule card offers the 1st to the 4th of each weekday: in every month, in
 * the first or the last month of each quarter, and in one month a year. It stored
 * such a choice as a day range beside a weekday, which cron reads as "either", so
 * a run started on the days of the range AND on every such weekday.
 *
 * Here every one of those choices goes the whole road: the card's own save
 * (`updateRunTriggerScheduleForActor`), the stored row, the queue registration
 * (the real `scheduleTrigger`, over a double of the queue), the next twelve starts
 * as the queue's own repeat strategy (BullMQ's) works them out from what was
 * registered, compared with a calendar computed here, and the card's read-back of
 * the stored row.
 *
 *   pnpm exec vitest run src/lib/__tests__/schedule-nth-weekday-7453.test.ts
 */
import { defaultRepeatStrategy } from "bullmq";
import { describe, expect, it, vi } from "vitest";

const road = vi.hoisted(() => ({
  row: null as Record<string, unknown> | null,
  registered: null as { pattern: string; tz: string } | null,
}));

// The stores, the queue, the trigger claim and the PM mirror are doubles in memory.
// The service, `scheduleTrigger`, the repeat strategy and the read-back are real.
vi.mock("../../../packages/agents/src/store", () => ({
  readAgentRunById: async () => ({
    id: "run-7453",
    runBy: "user-7453",
    templateId: "template-7453",
    orgId: "org-7453",
    status: "armed",
  }),
  readAgentTemplateById: async () => null,
  transitionRunStatus: async () => {},
  RunTransitionError: class extends Error {},
}));
vi.mock("../../../packages/agents/src/trigger-store", () => ({
  readRunTriggerByRunId: async () => road.row,
  createOrUpdateRunTrigger: async (input: Record<string, unknown>) => {
    road.row = { releasedAt: null, lastFiredAt: null, stoppedAt: null, ...input };
    return road.row;
  },
  deleteRunTriggerByRunId: async () => {},
  stopRunTriggerInDb: async () => {},
}));
vi.mock("../../../packages/agents/src/trigger-claim", () => ({
  withTriggerClaim: async (_runId: string, body: (live: unknown) => Promise<unknown>) => body(road.row),
  TriggerClaimUnavailableError: class extends Error {},
}));
vi.mock("../../../packages/agents/src/trigger-gate", () => ({
  markTriggerReleased: async () => {},
  clearTriggerReleased: async () => {},
  openTriggerGateFlag: async () => {},
}));
vi.mock("../../../packages/agents/src/trigger-schedule-proposal-store", () => ({
  readInstallIntent: async () => null,
}));
vi.mock("../../../packages/agents/src/recommendation-hold", () => ({
  maybeHoldRunForRecommendation: async () => ({ held: false }),
}));
vi.mock("@/lib/background-jobs", () => ({
  BACKGROUND_JOB_NAMES: { AGENT_RUN_TRIGGER_RELEASE: "agent-run-trigger-release" },
  enqueueBackgroundJob: async () => {},
  ensureBackgroundJobRuntime: async () => ({
    queue: {
      upsertJobScheduler: async (_id: string, repeat: { pattern: string; tz: string }) => {
        road.registered = repeat;
      },
      removeJobScheduler: async () => true,
      getJob: async () => null,
    },
  }),
}));
vi.mock("@/lib/org-write/authority", () => ({ verifySessionAuthority: async () => ({ ok: true }) }));
vi.mock("@/lib/pm-integration-providers", () => ({
  syncRunTriggerPmTask: async () => {},
  deleteRunTriggerPmTask: async () => {},
}));
vi.mock("@/lib/agent-run-enqueue", () => ({
  enqueueAgentRun: async () => ({}),
  enqueueDepsForTemplate: () => ({}),
}));

import {
  DEFAULT_RECURRING_CONFIG,
  MONTH_LABELS,
  NTH_LABELS,
  WEEKDAY_LABELS,
  parseCronToRecurring,
  type RecurringConfig,
} from "../../../packages/agents/src/trigger-recurrence";
import { selectionsFromInstalled } from "../../../packages/agents/src/trigger-schedule-proposal-service";
import { updateRunTriggerScheduleForActor } from "../../../packages/agents/src/trigger-service";

const ZONES = ["Europe/Berlin", "America/New_York"];
/** Before the first day of 2027 in both zones. */
const FROM = "2026-12-31";

/** Every place in the calendar the card offers an nth weekday for, with its months. */
const EVERY_MONTH = MONTH_LABELS.map((_, index) => index + 1);
const OFFERS: [string, Partial<RecurringConfig>, number[]][] = [
  ["every month", { frequency: "monthly" }, EVERY_MONTH],
  ["quarterly, first month", { frequency: "quarterly", quarterAnchor: "start" }, [1, 4, 7, 10]],
  ["quarterly, last month", { frequency: "quarterly", quarterAnchor: "end" }, [3, 6, 9, 12]],
  ...EVERY_MONTH.map(
    (month): [string, Partial<RecurringConfig>, number[]] => [
      `yearly in ${MONTH_LABELS[month - 1]}`,
      { frequency: "yearly", yearlyMonth: month },
      [month],
    ],
  ),
];

function choice(
  offer: Partial<RecurringConfig>,
  nthWeek: 1 | 2 | 3 | 4,
  monthlyWeekday: number,
  hour = 9,
  minute = 30,
): RecurringConfig {
  return { ...DEFAULT_RECURRING_CONFIG, ...offer, monthlyMode: "weekday", nthWeek, monthlyWeekday, hour, minute };
}

const two = (n: number) => String(n).padStart(2, "0");

/** The calendar: the first twelve days after `from` that are the nth such weekday of one of `months`. */
function calendar(months: number[], nth: number, weekday: number, from: string, time: string): string[] {
  const days: string[] = [];
  for (let year = Number(from.slice(0, 4)); days.length < 12; year++) {
    for (const month of months) {
      const firstOfMonth = new Date(Date.UTC(year, month - 1, 1)).getUTCDay();
      const day = 1 + ((weekday - firstOfMonth + 7) % 7) + 7 * (nth - 1);
      const date = `${year}-${two(month)}-${two(day)}`;
      if (date > from && days.length < 12) days.push(`${date} ${time}`);
    }
  }
  return days;
}

/** Set the choice with the card's "Save changes", over a schedule that stands. */
async function save(selection: RecurringConfig, timezone: string) {
  road.row = {
    runId: "run-7453",
    triggerType: "recurring",
    scheduledAt: null,
    cronExpression: "0 9 * * 1",
    timezone,
    releasedAt: null,
    lastFiredAt: null,
    stoppedAt: null,
    jobSchedulerId: "job-before",
  };
  road.registered = null;
  const result = await updateRunTriggerScheduleForActor(
    { userId: "user-7453", source: "ui" },
    { runId: "run-7453", schedule: { kind: "recurring", selection, timezone } },
  );
  expect(result).toEqual({ ok: true, runId: "run-7453" });
  return road.registered!;
}

/** The next twelve starts of what was registered, each as the clock of its zone shows it. */
function twelveStarts({ pattern, tz }: { pattern: string; tz: string }, from: string): string[] {
  const clock = new Intl.DateTimeFormat("sv-SE", { timeZone: tz, dateStyle: "short", timeStyle: "short" });
  let at = Date.parse(`${from}T12:00Z`);
  return Array.from({ length: 12 }, () => {
    at = defaultRepeatStrategy(at, { pattern, tz })!;
    return clock.format(at);
  });
}

/** What the card draws from the stored row. */
function cardRows() {
  return selectionsFromInstalled({
    triggerType: "recurring",
    scheduledAt: null,
    cronExpression: road.row!.cronExpression as string,
    timezone: road.row!.timezone as string,
  });
}

describe("the nth weekday 7453", { timeout: 60_000 }, () => {
  it.each(OFFERS)("%s: the next twelve starts are that weekday, and the card reads the choice back", async (name, offer, months) => {
    for (const timezone of ZONES) {
      for (const nth of [1, 2, 3, 4] as const) {
        for (let weekday = 0; weekday < 7; weekday++) {
          const label = `${NTH_LABELS[nth - 1]} ${WEEKDAY_LABELS[weekday]}, ${name}, ${timezone}`;
          const selection = choice(offer, nth, weekday);
          const registered = await save(selection, timezone);
          expect(twelveStarts(registered, FROM), label).toEqual(calendar(months, nth, weekday, FROM, "09:30"));
          expect(cardRows(), label).toEqual({ kind: "recurring", selection, timezone });
        }
      }
    }
  });

  // The day stays when the clock changes at the chosen time: a skipped time starts
  // an hour later that day, and a repeated one starts once.
  it.each([
    ["Europe/Berlin", "the 4th Sunday, 02:30 skipped in March 2029", 4, 2, "2029-02-01", "2029-03-25"],
    ["Europe/Berlin", "the 4th Sunday, 02:30 repeated in October 2029", 4, 2, "2029-10-01", null],
    ["America/New_York", "the 2nd Sunday, 02:30 skipped in March 2027", 2, 2, "2027-02-01", "2027-03-14"],
    ["America/New_York", "the 1st Sunday, 01:30 repeated in November 2027", 1, 1, "2027-10-01", null],
  ] as const)("over a change of the clock in %s: %s", async (timezone, _, nth, hour, from, skipped) => {
    const registered = await save(choice({ frequency: "monthly" }, nth, 0, hour, 30), timezone);
    const days = calendar(EVERY_MONTH, nth, 0, from, `${two(hour)}:30`).map((start) =>
      start.startsWith(`${skipped} `) ? `${skipped} ${two(hour + 1)}:30` : start,
    );
    expect(twelveStarts(registered, from)).toEqual(days);
  });
});

// Only what the card writes is read as an nth weekday. Anything else that names
// one is not shown as a choice it is not.
describe("a text the card did not write is not read back 7453", () => {
  it.each([
    ["a 5th weekday, which the card does not offer", "0 9 * * 2#5"],
    ["Sunday written as 7", "0 9 * * 7#2"],
    ["a weekday written by name", "0 9 * * TUE#2"],
    ["a day of the month beside the nth weekday", "0 9 15 * 2#2"],
    ["a month that does not exist", "0 9 * 13 2#2"],
    ["every second month", "0 9 * */2 2#2"],
    ["two months that are no quarter", "0 9 * 1,2 2#2"],
    ["a day range beside a weekday, every month", "0 9 8-14 * 2"],
    ["a day range beside a weekday, a quarter", "0 9 8-14 1,4,7,10 2"],
    ["a day range beside a weekday, one month", "0 9 8-14 3 2"],
  ])("%s: %s", (_, cron) => {
    expect(parseCronToRecurring(cron)).toBeNull();
  });
});
