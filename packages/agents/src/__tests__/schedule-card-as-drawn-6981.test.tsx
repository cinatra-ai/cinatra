// @vitest-environment jsdom

import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, render } from "@testing-library/react";

import type { LifecycleCardState } from "@cinatra-ai/agent-ui-protocol/renderable-views";
import type {
  ProposedSchedule,
  RecurringSelection,
  TriggerScheduleProposalViewBody,
} from "@cinatra-ai/agent-ui-protocol/renderable-views/trigger-schedule-proposal-view";

import { LifecycleCardSurfaceProvider } from "../lifecycle-card-runtime";
import { ScheduleProposalCardBody } from "../schedule-proposal-card";

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const BASE_SELECTION: RecurringSelection = {
  frequency: "weekly",
  interval: 1,
  weekdays: [1, 2, 3, 4, 5],
  dayOfMonth: 1,
  monthlyMode: "date",
  nthWeek: 1,
  monthlyWeekday: 1,
  quarterAnchor: "start",
  yearlyMonth: 1,
  hour: 9,
  minute: 0,
};

const recurringSchedule = (over: Partial<RecurringSelection> = {}): ProposedSchedule => ({
  kind: "recurring",
  timezone: "Europe/Berlin",
  selection: { ...BASE_SELECTION, ...over },
});

const SCHEDULED: ProposedSchedule = {
  kind: "scheduled",
  runAt: "2099-07-14T09:00",
  timezone: "Europe/Berlin",
};

function proposal(schedule: ProposedSchedule): TriggerScheduleProposalViewBody {
  return {
    phase: "proposal",
    version: 1,
    agentName: "Weekly cohort sweep",
    schedule,
    durationCopy: "About 45s – 3.4 hr.",
    canConfirm: true,
    restrictedReason: null,
  };
}

function settled(
  schedule: ProposedSchedule,
  over: Partial<Extract<TriggerScheduleProposalViewBody, { phase: "settled" }>> = {},
): TriggerScheduleProposalViewBody {
  return {
    phase: "settled",
    version: 1,
    agentName: "Weekly cohort sweep",
    runId: "run-6981",
    schedule,
    triggerType: "recurring",
    scheduleCopy: "Every month",
    timezone: "Europe/Berlin",
    gatedSteps: [],
    released: false,
    arming: false,
    canSave: true,
    canCancel: true,
    ...over,
  };
}

function drawBody(body: TriggerScheduleProposalViewBody, firedOnce = false) {
  const state: LifecycleCardState =
    body.phase === "settled"
      ? { state: "settled" }
      : { state: "pending", canDecide: true, canComment: false };
  if (!("ResizeObserver" in globalThis)) {
    vi.stubGlobal("ResizeObserver", class {
      observe() {}
      unobserve() {}
      disconnect() {}
    });
  }
  const view = render(
    <LifecycleCardSurfaceProvider host="chat_thread">
      <ScheduleProposalCardBody
        state={state}
        body={body}
        firedOnce={firedOnce}
        durationCopy={null}
        onDecide={async () => ({ kind: "error", message: "unused" })}
        onAdjustAndConfirm={async () => ({ kind: "error", message: "unused" })}
        onRepropose={async () => ({ kind: "error", message: "unused" })}
      />
    </LifecycleCardSurfaceProvider>,
  );
  return view.getByText("When should this run?").parentElement!;
}

function classes(element: Element | null, expected: string) {
  expect(element).not.toBeNull();
  expect(Array.from(element!.classList)).toEqual(expect.arrayContaining(expected.split(" ")));
}

describe("the schedule card in section VI", () => {
  for (const body of [
    proposal(SCHEDULED),
    { phase: "expired", version: 1, agentName: "Sweep", schedule: SCHEDULED, scheduleCopy: "Once" } as const,
    settled(recurringSchedule()),
  ]) {
    it(`draws the ${body.phase} frame, question and duration (#6981)`, () => {
      const rows = drawBody(body);
      classes(rows.parentElement, "rounded-2xl border border-border px-4 pt-3.75 pb-3.5");
      classes(rows.firstElementChild, "text-base font-medium mb-1");
      const duration = rows.querySelector('[data-conformance-id="schedule-duration"]')!;
      classes(duration, "text-xs");
      classes(duration.parentElement, "gap-0.5 pt-2");
    });
  }

  it.each([false, true])("draws the rows and one-off fields with fired=%s (#6981)", (fired) => {
    const rows = drawBody(fired
      ? settled(SCHEDULED, { triggerType: "scheduled", released: true, canSave: false, canCancel: false })
      : proposal(SCHEDULED), fired);
    const options = rows.querySelectorAll("[data-schedule-option]");
    expect(options).toHaveLength(3);
    for (const row of options) {
      classes(row, "rounded-2xl border border-border px-3.25 py-2.75");
      classes(row.firstElementChild, "gap-2.5");
      const disc = row.querySelector('[data-slot="schedule-disc"]')!;
      classes(disc, "size-4 rounded-full border border-transparent");
      if (row.getAttribute("data-schedule-option") === "scheduled") {
        classes(row, "bg-border/30");
        classes(disc, "bg-primary");
        classes(disc.firstElementChild, "size-2 rounded-full bg-primary-foreground");
        classes(row.lastElementChild, "ml-6.25");
      } else {
        classes(disc, "bg-input/90");
        expect(disc.childElementCount).toBe(0);
        expect(row.classList.contains("bg-border/30")).toBe(false);
      }
    }
    const labels = Array.from(rows.querySelectorAll("label"));
    expect(labels.map((label) => label.textContent)).toEqual(["Run at", "Timezone"]);
    for (const label of labels) {
      classes(label, "text-xs");
      classes(label.parentElement, "gap-1");
    }
    if (fired) checkValues(rows, 2);
  });

  it.each([false, true])("draws all seven weekdays with stopped=%s (#6981)", (stopped) => {
    const rows = drawBody(settled(recurringSchedule(), { stopped, canSave: !stopped, canCancel: !stopped }));
    classes(rows.querySelector('[data-schedule-option="recurring"]')!.lastElementChild, "ml-6.25 gap-2.5");
    const days = rows.querySelectorAll("[data-weekday]");
    expect(days).toHaveLength(7);
    for (const day of days) classes(day, "h-8 w-10 rounded-lg");
    if (stopped) checkValues(rows, 5);
  });

  for (const frequency of ["monthly", "quarterly", "yearly"] as const) {
    it(`draws separate ${frequency} choice buttons (#6981)`, () => {
      const rows = drawBody(proposal(recurringSchedule({ frequency })));
      const buttons = rows.querySelectorAll('[data-field="recurring-quarter-anchor"], [data-field="recurring-monthly-mode"]');
      expect(buttons).toHaveLength(frequency === "quarterly" ? 4 : 2);
      for (const button of buttons) {
        classes(button.parentElement, "gap-2");
        classes(button, "h-8 min-w-8 rounded-2xl border px-2.5 py-0 text-sm font-medium");
        classes(button, button.getAttribute("aria-pressed") === "true"
          ? "border-primary bg-primary text-primary-foreground"
          : "border-border bg-transparent text-foreground");
      }
    });
  }
});

function checkValues(rows: Element, count: number) {
  const values = rows.querySelectorAll("[data-schedule-value]");
  expect(values).toHaveLength(count);
  for (const value of values) {
    classes(value, "h-8 rounded-2xl border border-transparent bg-input/50 text-sm text-muted-foreground");
    classes(value, value.getAttribute("data-readonly-field")?.endsWith("-timezone") ? "px-3" : "px-2.5");
  }
}
