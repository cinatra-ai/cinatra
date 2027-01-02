// @vitest-environment jsdom
//
// A FILLED CRON'S DAY FIELD, ELEMENT BY ELEMENT (cinatra#4407).
//
// The scheduling step applies a filled cron only when `parseCronToRecurring`
// reads it back (and the day it names is one the select offers as a new
// choice, 1-28). The reader now checks every number that an element of a
// list, a range or a step in the day field writes in digits, refuses an
// element that starts with a sign, and holds the day it reads to 1-31, so
// these crons are refused and neither the select nor the stored cron moves:
//
//   0 9 0,15 * *    0 9 0-5 * *    0 9 1,32 * *    0 9 -5 * *
//   0 9 1,-5 * *    0 9 5,-1 * *   0 9 5,-1 1,4,7,10 *    0 9 +5 * *
//
// A day range on the quarter months with a day-of-week of `*` names no weekday;
// its range is checked the same way, so these are refused too:
//
//   0 9 32-40 1,4,7,10 *    0 9 0-5 1,4,7,10 *    0 9 1-40 3,6,9,12 *
//   0 9 32-40 3,6,9,12 *
//
// A cron that has a day-of-week field (a weekday number in the fifth field) is
// not a date cron; its day field is not checked, and the fill applies it as
// given. That present reading is pinned:
//
//   0 9 32 * 1   0 9 31 * 1   0 9 32 1 1
//
// A day range beside a weekday is refused, and an nth weekday is filled and
// drawn from `d#n` (cinatra#7453).
//
//   pnpm --filter @cinatra-ai/agents exec vitest run \
//     src/__tests__/trigger-screen-day-field-fill-4407.test.tsx

import React from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, render, waitFor } from "@testing-library/react";

import type {
  ProposedSchedule,
  RecurringSelection,
} from "@cinatra-ai/agent-ui-protocol/renderable-views/trigger-schedule-proposal-view";

vi.mock("next/navigation", () => ({
  useRouter: () => ({ push: vi.fn(), refresh: vi.fn() }),
}));

vi.mock("../run-actions", () => ({
  setRunTrigger: vi.fn(),
}));

import { TriggerScreenClient, type TriggerScreenClientProps } from "../trigger-screen-client";

const ORIGINAL_RESIZE_OBSERVER = (globalThis as { ResizeObserver?: unknown }).ResizeObserver;
const ORIGINAL_ELEMENT_SHIMS = {
  hasPointerCapture: Element.prototype.hasPointerCapture,
  releasePointerCapture: Element.prototype.releasePointerCapture,
  scrollIntoView: Element.prototype.scrollIntoView,
};

class ResizeObserverStub {
  observe() {}
  unobserve() {}
  disconnect() {}
}

const BASE: RecurringSelection = {
  frequency: "monthly",
  interval: 1,
  weekdays: [1, 2, 3, 4, 5],
  dayOfMonth: 10,
  monthlyMode: "date",
  nthWeek: 1,
  monthlyWeekday: 1,
  quarterAnchor: "start",
  yearlyMonth: 1,
  hour: 9,
  minute: 0,
};

const STATED: ProposedSchedule = { kind: "recurring", timezone: "Europe/Berlin", selection: BASE };

function propsFor(): TriggerScreenClientProps {
  return {
    agentId: "demo-agent",
    instanceId: "run-abc",
    templateId: "tpl-test",
    durationEstimate: undefined,
    inputParams: {},
    requiredFields: [],
    properties: {},
    setupComplete: true,
    statedSchedule: STATED,
    embeddedAsRenderer: true,
  };
}

const storedCron = (container: HTMLElement) =>
  (container.querySelector('input[name="cronExpression"]') as HTMLInputElement | null)?.value ?? "";
const byLabel = (container: HTMLElement, label: string) =>
  container.querySelector(`[aria-label="${label}"]`) as HTMLElement | null;
const frequencyText = (container: HTMLElement) =>
  container.querySelector('[aria-label="Repeat unit"]')?.textContent ?? null;

/** The step as the HITL renderer mounts it on day 10; then one assistant fill of a cron. */
async function renderThenFillCron(cronExpression: string) {
  (globalThis as { ResizeObserver?: unknown }).ResizeObserver = ResizeObserverStub;
  Element.prototype.hasPointerCapture = () => false;
  Element.prototype.releasePointerCapture = () => {};
  Element.prototype.scrollIntoView = () => {};
  const props = propsFor();
  const view = render(<TriggerScreenClient {...props} />);
  await waitFor(() => expect(byLabel(view.container, "Day of month")).not.toBeNull());
  expect(storedCron(view.container)).toBe("0 9 10 * *");
  view.rerender(
    <TriggerScreenClient {...props} aiSuggestions={{ triggerType: "recurring", cronExpression }} />,
  );
  return view.container;
}

beforeEach(() => {});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  (globalThis as { ResizeObserver?: unknown }).ResizeObserver = ORIGINAL_RESIZE_OBSERVER;
  Element.prototype.hasPointerCapture = ORIGINAL_ELEMENT_SHIMS.hasPointerCapture;
  Element.prototype.releasePointerCapture = ORIGINAL_ELEMENT_SHIMS.releasePointerCapture;
  Element.prototype.scrollIntoView = ORIGINAL_ELEMENT_SHIMS.scrollIntoView;
});

describe("a filled date cron with a day outside 1-31 in a list or range is refused (cinatra#4407)", () => {
  for (const cron of [
    "0 9 0,15 * *",
    "0 9 0-5 * *",
    "0 9 1,32 * *",
    // a field that starts with a minus, a sign on a later element, a plus sign
    "0 9 -5 * *",
    "0 9 1,-5 * *",
    "0 9 5,-1 * *",
    "0 9 5,-1 1,4,7,10 *",
    "0 9 +5 * *",
    // a day range on the quarter months with a day-of-week of `*`
    "0 9 32-40 1,4,7,10 *",
    "0 9 0-5 1,4,7,10 *",
    "0 9 1-40 3,6,9,12 *",
    "0 9 32-40 3,6,9,12 *",
  ]) {
    it(`"${cron}" moves neither the select nor the stored cron`, async () => {
      const container = await renderThenFillCron(cron);
      expect(byLabel(container, "Day of month")!.textContent).toBe("10");
      expect(storedCron(container)).toBe("0 9 10 * *");
      expect(frequencyText(container)).toBe("month(s)");
    });
  }
});

// The day field of a cron that has a day-of-week field is not checked. The fill
// applies the expression as given, and the rows draw what the reader reads from
// it. Pinned, so the behaviour is stated and cannot change by accident.
describe("a filled cron with a day-of-week field is applied as given, its day field unchecked (cinatra#4407)", () => {
  it("0 9 32 * 1 is stored with the 32 and draws a weekly schedule", async () => {
    const container = await renderThenFillCron("0 9 32 * 1");
    await waitFor(() => expect(storedCron(container)).toBe("0 9 32 * 1"));
    expect(frequencyText(container)).toBe("week(s)");
    expect(byLabel(container, "Day of month")).toBeNull();
  });

  it("0 9 31 * 1 is stored and draws a weekly schedule", async () => {
    const container = await renderThenFillCron("0 9 31 * 1");
    await waitFor(() => expect(storedCron(container)).toBe("0 9 31 * 1"));
    expect(frequencyText(container)).toBe("week(s)");
  });

  it("0 9 32 1 1 is stored and draws a daily schedule", async () => {
    const container = await renderThenFillCron("0 9 32 1 1");
    await waitFor(() => expect(storedCron(container)).toBe("0 9 32 1 1"));
    expect(frequencyText(container)).toBe("day(s)");
  });

});

// A legal day range on the quarter months with a day-of-week of `*` is a date
// range: it is applied, and the rows draw the day it starts with.
describe("a filled quarter-month day range with a day-of-week of `*` whose ends are days is applied (cinatra#4407)", () => {
  it("0 9 1-7 1,4,7,10 * is stored and draws day 1 of the quarter start", async () => {
    const container = await renderThenFillCron("0 9 1-7 1,4,7,10 *");
    await waitFor(() => expect(storedCron(container)).toBe("0 9 1-7 1,4,7,10 *"));
    expect(frequencyText(container)).toBe("quarter");
    expect(byLabel(container, "Day of month")!.textContent).toBe("1");
    expect(byLabel(container, "Week of month")).toBeNull();
  });
});

describe("a filled day range beside a weekday moves neither the select nor the stored cron (cinatra#7453)", () => {
  for (const cron of ["0 9 8-14 * 2", "0 9 8-14 1,4,7,10 2", "0 9 32-40 * 1"]) {
    it(`"${cron}" is refused`, async () => {
      const container = await renderThenFillCron(cron);
      expect(byLabel(container, "Day of month")!.textContent).toBe("10");
      expect(storedCron(container)).toBe("0 9 10 * *");
      expect(frequencyText(container)).toBe("month(s)");
    });
  }
});

describe("a filled nth weekday is stored as given and drawn as that choice (cinatra#7453)", () => {
  for (const [cron, unit, week, weekday, month] of [
    ["0 9 * * 2#2", "month(s)", "2nd", "Tue", null],
    ["0 9 * 3,6,9,12 5#4", "quarter", "4th", "Fri", null],
    ["0 9 * 7 0#3", "year", "3rd", "Sun", "Jul"],
  ] as const) {
    it(`"${cron}" draws the ${week} ${weekday}`, async () => {
      const container = await renderThenFillCron(cron);
      await waitFor(() => expect(storedCron(container)).toBe(cron));
      expect(frequencyText(container)).toBe(unit);
      expect(byLabel(container, "Week of month")!.textContent).toBe(week);
      expect(byLabel(container, "Weekday")!.textContent).toBe(weekday);
      expect(byLabel(container, "Month")?.textContent ?? null).toBe(month);
    });
  }
});
