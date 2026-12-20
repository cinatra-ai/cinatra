// @vitest-environment jsdom
//
// The date picker is a composite of registry components: the registry
// calendar in the registry popover, opened from the registry button. The
// value is a local calendar day, written `YYYY-MM-DD`.
//
//   pnpm exec vitest run src/components/ui/__tests__/date-picker.test.tsx

import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";

import { DatePicker, formatDayKey, fromDayKey, toDayKey } from "@/components/ui/date-picker";

afterEach(() => cleanup());

describe("a day key names itself or it names nothing", () => {
  it("reads a real day", () => {
    const d = fromDayKey("2027-02-28");
    expect(d).not.toBeNull();
    expect(toDayKey(d as Date)).toBe("2027-02-28");
  });

  it("refuses an impossible day instead of rolling it forward", () => {
    // `new Date(2027, 1, 30)` is 2 March: drawn as one date, stored as another.
    expect(fromDayKey("2027-02-30")).toBeNull();
    expect(fromDayKey("2027-13-01")).toBeNull();
    expect(fromDayKey("2027-00-10")).toBeNull();
    expect(formatDayKey("2027-02-30")).toBe("2027-02-30");
  });

  it("refuses a key with anything after the day", () => {
    expect(fromDayKey("2027-02-28T09:00")).toBeNull();
    expect(fromDayKey("")).toBeNull();
    expect(fromDayKey(null)).toBeNull();
  });

  it("reads a leap day in a leap year and refuses it outside one", () => {
    expect(fromDayKey("2028-02-29")).not.toBeNull();
    expect(fromDayKey("2027-02-29")).toBeNull();
  });
});

/** Opens the picker and returns the calendar that the popover holds. */
async function openCalendar(): Promise<HTMLElement> {
  fireEvent.click(screen.getByRole("button"));
  return waitFor(() => {
    const found = document.querySelector<HTMLElement>('[data-slot="calendar"]');
    if (found === null) throw new Error("the trigger opened no calendar");
    return found;
  });
}

describe("the trigger is the registry button", () => {
  it("shows the placeholder when no day is chosen, and the day when one is", () => {
    const view = render(<DatePicker placeholder="Pick a date" />);
    const empty = screen.getByRole("button");
    expect(empty.getAttribute("data-slot")).toBe("date-picker-trigger");
    expect(empty.getAttribute("data-variant")).toBe("outline");
    expect(empty.textContent).toBe("Pick a date");
    view.rerender(<DatePicker value="2027-03-10" />);
    expect(screen.getByRole("button").textContent).toBe("March 10, 2027");
  });

  it("opens no calendar when it is disabled", () => {
    render(<DatePicker value="2027-03-10" disabled />);
    fireEvent.click(screen.getByRole("button"));
    expect(document.querySelector('[data-slot="calendar"]')).toBeNull();
  });
});

describe("the calendar is the registry calendar", () => {
  it("opens on the month of the chosen day and marks that day and today", async () => {
    render(<DatePicker value="2027-03-10" today="2027-03-05" />);
    const calendar = await openCalendar();
    expect(calendar.querySelector('[role="grid"]')?.getAttribute("aria-label")).toBe("March 2027");
    expect(calendar.querySelector('td[data-day="2027-03-10"]')?.getAttribute("aria-selected")).toBe("true");
    expect(calendar.querySelector('td[data-day="2027-03-05"]')?.getAttribute("data-today")).toBe("true");
    expect(calendar.querySelectorAll('td[aria-selected="true"]')).toHaveLength(1);
  });

  it("starts the week on Monday", async () => {
    render(<DatePicker value="2027-03-10" />);
    const calendar = await openCalendar();
    expect(calendar.querySelector("thead th")?.getAttribute("aria-label")).toBe("Monday");
  });

  it("answers the picked day as a day key and closes", async () => {
    const onValueChange = vi.fn();
    render(<DatePicker value="2027-03-10" onValueChange={onValueChange} />);
    const calendar = await openCalendar();
    fireEvent.click(calendar.querySelector<HTMLButtonElement>('td[data-day="2027-03-20"] button')!);
    expect(onValueChange).toHaveBeenCalledWith("2027-03-20");
    await waitFor(() => expect(document.querySelector('[data-slot="calendar"]')).toBeNull());
  });

  it("keeps the chosen day when the reader presses it again", async () => {
    const onValueChange = vi.fn();
    render(<DatePicker value="2027-03-10" onValueChange={onValueChange} />);
    const calendar = await openCalendar();
    fireEvent.click(calendar.querySelector<HTMLButtonElement>('td[data-day="2027-03-10"] button')!);
    // The registry calendar clears a day that is pressed again; the field keeps it.
    for (const call of onValueChange.mock.calls) expect(call[0]).toBe("2027-03-10");
    expect(screen.getByRole("button", { name: /March 10, 2027/ })).toBeTruthy();
  });
});
