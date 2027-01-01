// @vitest-environment jsdom

import { readFileSync } from "node:fs";
import path from "node:path";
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
    it(`draws the ${body.phase} frame, question, duration and floor (#6981)`, () => {
      const rows = drawBody(body);
      classes(rows, "flex flex-col gap-3");
      classes(rows.parentElement, "rounded-2xl border border-border px-4 pt-3.75 pb-3.5");
      classes(rows.firstElementChild, "text-base font-medium");
      expect(rows.firstElementChild!.classList.contains("mb-1")).toBe(false);
      const duration = rows.querySelector('[data-conformance-id="schedule-duration"]')!;
      classes(duration, "text-xs");
      classes(duration.parentElement, "gap-0.5 pt-1");
      const floor = rows.parentElement!.querySelector('[data-conformance-id="schedule-proposal-floor"]')!;
      const press = floor.querySelector("button")!;
      expect(press.getAttribute("data-size")).toBe("default");
      expect(press.querySelector("svg")!.getAttribute("data-icon")).toBe("inline-start");
      expect(press.querySelector("svg")!.getAttribute("class")).not.toContain("size-3.5");
    });
  }

  it.each([false, true])("draws the rows and one-off fields with fired=%s (#6981)", (fired) => {
    const rows = drawBody(fired
      ? settled(SCHEDULED, { triggerType: "scheduled", released: true, canSave: false, canCancel: false })
      : proposal(SCHEDULED), fired);
    const options = rows.querySelectorAll("[data-schedule-option]");
    expect(options).toHaveLength(3);
    for (const row of options) {
      classes(row, "rounded-2xl border border-border p-4");
      classes(row.firstElementChild, "gap-2");
      classes(row.firstElementChild!.querySelector("svg"), "size-4");
      const disc = row.querySelector('[data-slot="schedule-disc"]')!;
      classes(disc, "mr-1 size-4 rounded-full border border-transparent");
      expect(disc.classList.contains("opacity-50")).toBe(fired);
      if (row.getAttribute("data-schedule-option") === "scheduled") {
        classes(row, "bg-input/30");
        classes(disc, "bg-primary");
        classes(disc.firstElementChild, "size-2 rounded-full bg-primary-foreground dark:size-2.5");
        classes(row.lastElementChild, "ml-7 gap-x-4 gap-y-6");
      } else {
        classes(disc, "bg-input/90");
        expect(disc.childElementCount).toBe(0);
        expect(row.classList.contains("bg-input/30")).toBe(false);
      }
    }
    const labels = Array.from(rows.querySelectorAll("label"));
    expect(labels.map((label) => label.textContent)).toEqual(["Run at", "Timezone"]);
    for (const label of labels) {
      classes(label, "text-sm font-medium leading-snug");
      classes(label.parentElement, "gap-3");
    }
    if (fired) checkValues(rows, 2);
  });

  it.each([false, true])("draws the weekly rows and all seven weekdays with stopped=%s (#6981)", (stopped) => {
    const rows = drawBody(settled(recurringSchedule(), { stopped, canSave: !stopped, canCancel: !stopped }));
    classes(rows.querySelector('[data-schedule-option="recurring"]')!.lastElementChild, "ml-7 gap-6");
    const lines = rows.querySelectorAll("[data-schedule-row]");
    expect(lines).toHaveLength(3);
    for (const line of lines) classes(line, "gap-2 gap-y-3");
    const names = rows.querySelectorAll("[data-schedule-row-label]");
    expect(Array.from(names, (name) => name.textContent)).toEqual(["Repeat every", "On", "At"]);
    for (const name of names) classes(name, "text-sm leading-5 font-medium text-foreground");
    const days = rows.querySelectorAll("[data-weekday]");
    expect(days).toHaveLength(7);
    for (const day of days) {
      classes(day, "h-8 w-10 rounded-2xl");
      const chosen = day.getAttribute("aria-pressed") === "true" || day.getAttribute("data-weekday-selected") === "true";
      classes(day, chosen ? "border-primary bg-primary text-primary-foreground" : "border-input bg-surface-strong text-muted-foreground");
      expect(day.classList.contains("disabled:opacity-100")).toBe(false);
      if (stopped) classes(day, "opacity-50");
    }
    if (stopped) checkValues(rows, 5);
  });

  for (const frequency of ["monthly", "quarterly", "yearly"] as const) {
    it(`draws separate ${frequency} choice buttons and their rows (#6981)`, () => {
      const rows = drawBody(proposal(recurringSchedule({ frequency })));
      const buttons = rows.querySelectorAll('[data-field="recurring-quarter-anchor"], [data-field="recurring-monthly-mode"]');
      expect(buttons).toHaveLength(frequency === "quarterly" ? 4 : 2);
      for (const button of buttons) {
        classes(button.parentElement, "gap-2");
        classes(button, "h-8 min-w-8 rounded-2xl border px-2.5 py-0 text-sm font-medium");
        classes(button, button.getAttribute("aria-pressed") === "true"
          ? "border-primary bg-primary text-primary-foreground"
          : "border-input bg-transparent text-foreground");
      }
      for (const line of rows.querySelectorAll("[data-schedule-selector-row]")) classes(line, "flex-wrap gap-2 gap-y-3");
      for (const name of rows.querySelectorAll("[data-schedule-label]")) classes(name, "text-sm font-medium leading-5");
    });
  }
});

// THE RETRO THEME KEEPS ITS LOOK: the card's classes draw the default theme, and
// the rules of the retro stylesheet give each part its retro values back.
const retroStylesheet = readFileSync(
  path.resolve(__dirname, "../../../../packages/design/src/retro.css"),
  "utf8",
).replace(/\/\*[\s\S]*?\*\//g, "");

function retroValues(element: Element): string {
  const found: string[] = [];
  for (const rule of retroStylesheet.matchAll(/([^{}]+)\{([^{}]*)\}/g)) {
    const selector = rule[1].trim().replace(/\s+/g, " ");
    if (!selector.startsWith('[data-theme="retro"] [data-') || selector.includes(":is(.dark")) continue;
    if (element.matches(selector)) found.push(rule[2].trim().replace(/\s+/g, " "));
  }
  return found.join(" ");
}

describe("the schedule card in the retro theme", () => {
  function retro(body: TriggerScheduleProposalViewBody, firedOnce = false) {
    const rows = drawBody(body, firedOnce);
    document.body.setAttribute("data-theme", "retro");
    return rows;
  }

  afterEach(() => document.body.removeAttribute("data-theme"));

  it("keeps the spacing of the rows, the fields and the floor (#6981)", () => {
    const rows = retro(proposal(recurringSchedule()));
    expect(retroValues(rows)).toContain("gap: 0.5rem;");
    const row = rows.querySelector('[data-schedule-option="recurring"]')!;
    expect(retroValues(row)).toContain("padding: 0.75rem 1rem;");
    expect(retroValues(row.lastElementChild!)).toContain("gap: 0.75rem;");
    expect(retroValues(row.firstElementChild!.querySelector("svg")!)).toContain("width: 0.875rem;");
    expect(retroValues(rows.querySelector("[data-schedule-row-label]")!)).toContain("color: var(--muted-foreground);");
    expect(retroValues(rows.querySelector("[data-schedule-field-label]")!)).toContain("font-size: var(--text-xs);");
    const press = rows.parentElement!.querySelector('[data-conformance-id="schedule-proposal-floor"] button')!;
    expect(retroValues(press)).toContain("height: 1.75rem;");
    expect(retroValues(press)).toContain("font-size: 0.8rem;");
  });

  it("keeps the monthly choice on one line as one joined control (#6981)", () => {
    const rows = retro(proposal(recurringSchedule({ frequency: "monthly" })));
    const line = rows.querySelector("[data-schedule-selector-row]");
    expect(line).not.toBeNull();
    expect(retroValues(line!)).toContain("flex-wrap: nowrap;");
    expect(retroValues(rows.querySelector("[data-schedule-segments]")!)).toContain("gap: 0;");
    expect(retroValues(rows.querySelector('[data-field="recurring-monthly-mode"]')!)).toContain("height: 1.75rem;");
  });

  it("draws the values of a schedule that is over at full strength (#6981)", () => {
    const rows = retro(settled(recurringSchedule(), { stopped: true, canSave: false, canCancel: false }));
    for (const value of rows.querySelectorAll("[data-schedule-value], [data-weekday]")) {
      expect(retroValues(value)).toContain("opacity: 1;");
    }
    expect(retroValues(rows.querySelector('[data-slot="schedule-disc"]')!)).toContain("opacity: 1;");
  });
});

function checkValues(rows: Element, count: number) {
  const values = rows.querySelectorAll("[data-schedule-value]");
  expect(values).toHaveLength(count);
  for (const value of values) {
    classes(value, "h-8 rounded-2xl border border-transparent bg-input/50 text-sm text-foreground opacity-50");
    classes(value, value.getAttribute("data-readonly-field")?.endsWith("-timezone") ? "px-3" : "px-2.5");
  }
}
