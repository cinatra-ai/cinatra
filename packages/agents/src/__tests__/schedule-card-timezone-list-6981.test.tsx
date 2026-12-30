// @vitest-environment jsdom
/**
 * The schedule card's Timezone field is the shared type-to-filter list the
 * scheduling step already draws, not a text field that takes any word.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";

import {
  type ProposedSchedule,
  triggerScheduleProposalViewBodySchema,
} from "../../../agent-ui-protocol/src/renderable-views/trigger-schedule-proposal-view";

import { LifecycleCardSurfaceProvider } from "../lifecycle-card-runtime";
import { ScheduleProposalCardBody } from "../schedule-proposal-card";
import { TimezoneField } from "../timezone-field";
import { readSupportedTimezones, resolveTimezoneField } from "../trigger-timezone";

beforeEach(() => {
  vi.stubGlobal("ResizeObserver", class {
    observe() {}
    unobserve() {}
    disconnect() {}
  });
  Element.prototype.scrollIntoView ??= () => {};
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

const ONCE: ProposedSchedule = { kind: "scheduled", runAt: "2099-07-14T09:00", timezone: "Europe/Berlin" };
const WEEKLY: ProposedSchedule = {
  kind: "recurring",
  timezone: "Europe/Berlin",
  selection: {
    frequency: "weekly", interval: 1, weekdays: [1], dayOfMonth: 1, monthlyMode: "date",
    nthWeek: 1, monthlyWeekday: 1, quarterAnchor: "start", yearlyMonth: 1, hour: 9, minute: 0,
  },
};

type Fill = Parameters<typeof ScheduleProposalCardBody>[0]["armedFill"];

function draw(schedule: ProposedSchedule, canConfirm = true, over?: object, armedFill: Fill = null) {
  const confirmed: unknown[] = [];
  const decided: unknown[] = [];
  const { container } = render(
    <LifecycleCardSurfaceProvider host="chat_thread">
      <ScheduleProposalCardBody
        state={{ state: "pending", canDecide: true, canComment: false }}
        // As the wire gives it: a body that the schema refuses never reaches the card.
        body={triggerScheduleProposalViewBodySchema.parse(over ? { version: 1, agentName: "Weekly sweep", schedule, ...over } : {
          phase: "proposal", version: 1, agentName: "Weekly sweep", schedule,
          durationCopy: null, canConfirm, restrictedReason: canConfirm ? null : "Not yours.",
        })}
        firedOnce={false}
        durationCopy={null}
        armedFill={armedFill}
        onDecide={async (...args: unknown[]) => {
          decided.push(args);
          return { kind: "error", message: "unused" };
        }}
        onAdjustAndConfirm={async (next: unknown) => {
          confirmed.push(next);
          return { kind: "error", message: "unused" };
        }}
        onRepropose={async () => ({ kind: "error", message: "unused" })}
      />
    </LifecycleCardSurfaceProvider>,
  );
  return { container, confirmed, decided };
}

const field = (container: HTMLElement, row: string) =>
  container.querySelector<HTMLInputElement>(`[data-field="${row}-timezone"]`)!;

/** Goes from the field to the Confirm button, as the pointer or the Tab key does, and presses it. */
const leaveAndConfirm = (container: HTMLElement) => {
  const button = container.querySelector<HTMLButtonElement>('[data-action="confirm-schedule -> scheduled"]')!;
  act(() => button.focus());
  const shown = container.querySelector<HTMLInputElement>('[role="combobox"]')!.value;
  fireEvent.click(button);
  return shown;
};

describe("the Timezone field of the schedule card", () => {
  it.each([["schedule", ONCE], ["recurring", WEEKLY]] as const)(
    "is a named list with a search on the %s row, and a chosen zone is what is confirmed (#6981)",
    async (row, schedule) => {
      const { container, confirmed } = draw(schedule);
      const input = field(container, row);
      expect(input.getAttribute("role")).toBe("combobox");
      expect(input.getAttribute("aria-label")).toBe("Timezone");
      expect(input.value).toBe("Europe/Berlin");

      input.focus();
      fireEvent.input(input, { inputType: "insertText", target: { value: "lisb" } });
      const options = await screen.findAllByRole("option");
      expect(options.map((option) => option.textContent)).toEqual(["Europe/Lisbon"]);
      fireEvent.click(options[0]);
      await waitFor(() => expect(field(container, row).value).toBe("Europe/Lisbon"));

      fireEvent.click(container.querySelector('[data-action="confirm-schedule -> scheduled"]')!);
      await waitFor(() => expect(confirmed).toHaveLength(1));
      expect(JSON.stringify(confirmed[0])).toContain("Europe/Lisbon");
    },
  );

  it.each(["UTC", "Asia/Kolkata", "Asia/Calcutta", "Europe/Kyiv"])(
    "offers %s beside a platform list that has only the old names, and it is what is confirmed (#6981)",
    async (zone) => {
      const listed = ["Asia/Calcutta", "Asia/Tokyo", "Europe/Berlin", "Europe/Kiev", "Europe/Lisbon", "Europe/Madrid", "Europe/Paris", "Europe/Rome"];
      vi.stubGlobal("Intl", Object.create(Intl, { supportedValuesOf: { value: () => listed } }));
      const { container, confirmed } = draw(ONCE);
      fireEvent.input(field(container, "schedule"), { inputType: "insertText", target: { value: zone } });
      fireEvent.click(await screen.findByRole("option", { name: zone }));
      await waitFor(() => expect(field(container, "schedule").value).toBe(zone));
      fireEvent.click(container.querySelector('[data-action="confirm-schedule -> scheduled"]')!);
      await waitFor(() => expect(confirmed).toEqual([{ ...ONCE, timezone: zone }]));
    },
  );

  it("offers only names the platform takes, each once, also when the schedule names no zone (#6981)", () => {
    const zones = resolveTimezoneField({
      bound: "Nowhere/Nowhen",
      supported: readSupportedTimezones(),
    }).options;
    expect(zones).toContain("Europe/Berlin");
    expect(new Set(zones).size).toBe(zones.length);
    for (const zone of zones) {
      expect(() => new Intl.DateTimeFormat("en-US", { timeZone: zone }), zone).not.toThrow();
    }
  });

  it("does not take a word that is no zone, and the zone of the schedule stays (#6981)", async () => {
    const { container, confirmed, decided } = draw(ONCE);
    act(() => field(container, "schedule").focus());
    fireEvent.input(field(container, "schedule"), { inputType: "insertText", target: { value: "Nowhere" } });
    await screen.findByText("No time zone matches that search.");
    expect(leaveAndConfirm(container)).toBe("Europe/Berlin");
    await waitFor(() => expect(confirmed.length + decided.length).toBe(1));
    // Confirmed as proposed: nothing was changed, so no new schedule is sent.
    expect(confirmed).toEqual([]);
    expect(decided).toEqual([["confirm"]]);
  });

  it.each([
    ["cleared", (input: HTMLElement) => fireEvent.input(input, { inputType: "deleteContentBackward", target: { value: "" } })],
    ["cleared with Escape", (input: HTMLElement) => fireEvent.keyDown(input, { key: "Escape" })],
    ["half typed", (input: HTMLElement) => fireEvent.input(input, { inputType: "insertText", target: { value: "Europe/Lis" } })],
  ])("shows the zone that is confirmed again when its text was %s and the reader goes on (#6981)", async (_how, change) => {
    const { container, confirmed, decided } = draw(ONCE);
    const input = field(container, "schedule");
    act(() => input.focus());
    change(input);
    expect(input.value).not.toBe("Europe/Berlin");
    expect(leaveAndConfirm(container)).toBe("Europe/Berlin");
    await waitFor(() => expect({ confirmed, decided }).toEqual({ confirmed: [], decided: [["confirm"]] }));
  });

  it.each(["Europe/Lisbon", " europe/lisbon"])("takes %j typed in full without a pick from the list (#6981)", async (typed) => {
    const { container, confirmed } = draw(ONCE);
    const input = field(container, "schedule");
    act(() => input.focus());
    fireEvent.input(input, { inputType: "insertText", target: { value: typed } });
    expect(leaveAndConfirm(container)).toBe("Europe/Lisbon");
    await waitFor(() => expect(confirmed).toEqual([{ ...ONCE, timezone: "Europe/Lisbon" }]));
  });

  it("Enter picks the entry of the list that is marked (#6981)", async () => {
    const { container, confirmed } = draw(ONCE);
    const input = field(container, "schedule");
    act(() => input.focus());
    fireEvent.input(input, { inputType: "insertText", target: { value: "lisb" } });
    await waitFor(() => expect(input.getAttribute("aria-activedescendant")).toBeTruthy());
    fireEvent.keyDown(input, { key: "Enter" });
    await waitFor(() => expect(input.value).toBe("Europe/Lisbon"));
    // Confirmed while the focus is still in the field: leaving it takes nothing here.
    expect(document.activeElement).toBe(input);
    fireEvent.click(container.querySelector('[data-action="confirm-schedule -> scheduled"]')!);
    await waitFor(() => expect(confirmed).toEqual([{ ...ONCE, timezone: "Europe/Lisbon" }]));
  });

  it("keeps the search while the reader is in another window (#6981)", async () => {
    const { container } = draw(ONCE);
    const input = field(container, "schedule");
    act(() => input.focus());
    fireEvent.input(input, { inputType: "insertText", target: { value: "lisb" } });
    await screen.findByRole("option", { name: "Europe/Lisbon" });
    // The window loses the focus, and the field stays its active element.
    fireEvent.blur(input);
    expect(input.value).toBe("lisb");
    expect(screen.getByRole("option", { name: "Europe/Lisbon" })).toBeTruthy();
  });

  it("keeps the search while the reader goes into the list (#6981)", async () => {
    const { container } = draw(ONCE);
    const input = field(container, "schedule");
    act(() => input.focus());
    fireEvent.input(input, { inputType: "insertText", target: { value: "lisb" } });
    await screen.findByRole("option");
    const list = screen.getByRole("listbox");
    const entered = vi.fn();
    list.addEventListener("focus", entered);
    // A press beside an entry moves the focus into the list, and the list gives it back to the field.
    act(() => list.focus());
    expect(entered).toHaveBeenCalledTimes(1);
    expect(document.activeElement).toBe(input);
    expect(input.value).toBe("lisb");
  });

  it("leaves a zone with blanks around it as it is when the reader only passes the field (#6981)", async () => {
    const { container, decided } = draw({ ...ONCE, timezone: " Europe/Berlin " });
    act(() => field(container, "schedule").focus());
    expect(leaveAndConfirm(container)).toBe(" Europe/Berlin ");
    await waitFor(() => expect(decided).toEqual([["confirm"]]));
  });

  it.each([["schedule", ONCE], ["recurring", WEEKLY]] as const)(
    "shows a zone that is none on the %s row and does not offer it (#6981)",
    async (row, schedule) => {
      const { container } = draw({ ...schedule, timezone: "Nowhere/Nowhen" });
      const input = field(container, row);
      expect(input.value).toBe("Nowhere/Nowhen");
      fireEvent.input(input, { inputType: "insertText", target: { value: "Nowhere" } });
      await screen.findByText("No time zone matches that search.");
      expect(screen.queryAllByRole("option")).toEqual([]);
    },
  );

  it("a zone that is none can be put right with UTC when the platform gives no list (#6981)", async () => {
    vi.stubGlobal("Intl", Object.create(Intl, { supportedValuesOf: { value: undefined } }));
    const { container, confirmed } = draw({ ...ONCE, timezone: "Nowhere/Nowhen" });
    const closed = field(container, "schedule");
    expect(closed.textContent).toBe("Nowhere/Nowhen");
    act(() => closed.focus());
    fireEvent.keyDown(closed, { key: "ArrowDown" });
    const options = await screen.findAllByRole("option");
    expect(options.map((option) => option.textContent)).toEqual(["UTC"]);
    act(() => options[0].focus());
    fireEvent.keyDown(options[0], { key: "Enter" });
    await waitFor(() => expect(field(container, "schedule").textContent).toBe("UTC"));
    fireEvent.click(container.querySelector('[data-action="confirm-schedule -> scheduled"]')!);
    await waitFor(() => expect(confirmed).toEqual([{ ...ONCE, timezone: "UTC" }]));
  });

  it("a zone with blanks around it shows them when the platform gives no list, and its name can be picked (#6981)", async () => {
    vi.stubGlobal("Intl", Object.create(Intl, { supportedValuesOf: { value: undefined } }));
    const { container, confirmed } = draw({ ...ONCE, timezone: " Europe/Berlin " });
    const closed = field(container, "schedule");
    // The closed field collapses blanks, unless the text itself says to keep them.
    expect(within(closed).getByText(" Europe/Berlin ", { normalizer: (text) => text }).className).toBe("whitespace-pre");
    act(() => closed.focus());
    fireEvent.keyDown(closed, { key: "ArrowDown" });
    const options = await screen.findAllByRole("option");
    expect(options.map((option) => option.textContent)).toEqual(["Europe/Berlin", "UTC"]);
    act(() => options[0].focus());
    fireEvent.keyDown(options[0], { key: "Enter" });
    fireEvent.click(container.querySelector('[data-action="confirm-schedule -> scheduled"]')!);
    await waitFor(() => expect(confirmed).toEqual([ONCE]));
  });

  // Whatever zone the card is given, the field shows what each press sends.
  const confirm = '[data-action="confirm-schedule -> scheduled"]';
  const settled = {
    phase: "settled", runId: "run-1", triggerType: "recurring", scheduleCopy: "Weekly", timezone: "UTC",
    gatedSteps: [], released: false, arming: false, canSave: true, canCancel: false,
  };
  const pending = { phase: "proposal", durationCopy: null, canConfirm: true, restrictedReason: null };
  describe.each(["   ", " Europe/Berlin ", "Nowhere/Nowhen"])("a schedule whose zone is %j", (timezone) => {
    it.each([["schedule", ONCE], ["recurring", WEEKLY]] as const)(
      "is confirmed as it was made, with the zone that the %s row shows (#6981)",
      async (row, schedule) => {
        const { container, confirmed, decided } = draw({ ...schedule, timezone });
        expect(field(container, row).value).toBe(timezone);
        fireEvent.click(container.querySelector(confirm)!);
        await waitFor(() => expect({ confirmed, decided }).toEqual({ confirmed: [], decided: [["confirm"]] }));
      },
    );

    it("is given to a run that waits for its schedule as it is shown (#6981)", async () => {
      const { container, decided } = draw({ ...WEEKLY, timezone }, true, { ...pending, runPending: true });
      expect(field(container, "recurring").value).toBe(timezone);
      fireEvent.click(container.querySelector(confirm)!);
      await waitFor(() => expect(decided).toEqual([["confirm", { ...WEEKLY, timezone }]]));
    });

    it("is saved as it is shown when another row changes (#6981)", async () => {
      const { container, decided } = draw({ ...ONCE, timezone }, true, { ...settled, triggerType: "scheduled" });
      expect(field(container, "schedule").value).toBe(timezone);
      fireEvent.change(container.querySelector('[data-field="schedule-run-at"]')!, { target: { value: "2099-08-01T10:00" } });
      fireEvent.click(screen.getByRole("button", { name: "Save changes" }));
      await waitFor(() => expect(decided).toEqual([["save", { ...ONCE, runAt: "2099-08-01T10:00", timezone }]]));
    });

    it("is saved as it is shown when a described change names it (#6981)", async () => {
      const { container, decided } = draw(WEEKLY, true, settled, { values: { timezone } });
      await waitFor(() => expect(field(container, "recurring").value).toBe(timezone));
      fireEvent.click(screen.getByRole("button", { name: "Save changes" }));
      await waitFor(() => expect(decided).toEqual([["save", { ...WEEKLY, timezone }]]));
    });
  });

  it("a zone that is not offered does not count as a change of the form around the field (#6981)", () => {
    const changed = vi.fn();
    const step = (value: string) => (
      <form>
        <TimezoneField id="zone" field={{ value, options: ["Europe/Berlin", "UTC"], degraded: true, control: "select" }} onValueChange={changed} />
      </form>
    );
    const { container, rerender } = render(step("Europe/Berlin"));
    rerender(step("Nowhere/Nowhen"));
    expect(container.querySelector("#zone")!.textContent).toBe("Nowhere/Nowhen");
    expect(changed).not.toHaveBeenCalled();
  });

  it("is closed for a reader who may not act (#6981)", () => {
    const { container } = draw(ONCE, false);
    expect(field(container, "schedule").disabled).toBe(true);
  });
});
