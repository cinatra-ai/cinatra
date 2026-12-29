// @vitest-environment jsdom
/**
 * The schedule card's Timezone field is the shared type-to-filter list the
 * scheduling step already draws, not a text field that takes any word.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";

import type { ProposedSchedule } from "@cinatra-ai/agent-ui-protocol/renderable-views/trigger-schedule-proposal-view";

import { LifecycleCardSurfaceProvider } from "../lifecycle-card-runtime";
import { ScheduleProposalCardBody } from "../schedule-proposal-card";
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

type Body = Parameters<typeof ScheduleProposalCardBody>[0]["body"];

type Fill = Parameters<typeof ScheduleProposalCardBody>[0]["armedFill"];

function draw(schedule: ProposedSchedule, canConfirm = true, over?: object, armedFill: Fill = null) {
  const confirmed: unknown[] = [];
  const decided: unknown[] = [];
  const reproposed: unknown[] = [];
  const { container } = render(
    <LifecycleCardSurfaceProvider host="chat_thread">
      <ScheduleProposalCardBody
        state={{ state: "pending", canDecide: true, canComment: false }}
        body={(over ? { version: 1, agentName: "Weekly sweep", schedule, ...over } : {
          phase: "proposal", version: 1, agentName: "Weekly sweep", schedule,
          durationCopy: null, canConfirm, restrictedReason: canConfirm ? null : "Not yours.",
        }) as Body}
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
        onRepropose={async (next: unknown) => {
          reproposed.push(next);
          return { kind: "error", message: "unused" };
        }}
      />
    </LifecycleCardSurfaceProvider>,
  );
  return { container, confirmed, decided, reproposed };
}

const field = (container: HTMLElement, row: string) =>
  container.querySelector<HTMLInputElement>(`[data-field="${row}-timezone"]`)!;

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
    fireEvent.input(field(container, "schedule"), { inputType: "insertText", target: { value: "Nowhere" } });
    await screen.findByText("No time zone matches that search.");
    fireEvent.click(container.querySelector('[data-action="confirm-schedule -> scheduled"]')!);
    await waitFor(() => expect(confirmed.length + decided.length).toBe(1));
    // Confirmed as proposed: nothing was changed, so no new schedule is sent.
    expect(confirmed).toEqual([]);
    expect(decided).toEqual([["confirm"]]);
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

  it("still shows a zone that is none when the platform gives no list (#6981)", () => {
    vi.stubGlobal("Intl", Object.create(Intl, { supportedValuesOf: { value: undefined } }));
    const { container } = draw({ ...ONCE, timezone: "Nowhere/Nowhen" });
    expect(field(container, "schedule").textContent).toBe("Nowhere/Nowhen");
    expect(
      resolveTimezoneField({ bound: "Nowhere/Nowhen", supported: readSupportedTimezones() }).options,
    ).toEqual([]);
  });

  // The zone the field shows, and the zone that is sent, for each way the card sends a schedule.
  const confirm = '[data-action="confirm-schedule -> scheduled"]';
  const settled = {
    phase: "settled", runId: "run-1", triggerType: "recurring", scheduleCopy: "Weekly", timezone: "UTC",
    gatedSteps: [], released: false, arming: false, canSave: true, saveRefusal: null, canCancel: false, stopped: false,
  };
  const pending = { phase: "proposal", durationCopy: null, canConfirm: true, restrictedReason: null };
  describe.each([
    ["   ", "UTC"],
    ["", "UTC"],
    [" Europe/Berlin ", "Europe/Berlin"],
    ["Nowhere/Nowhen", "Nowhere/Nowhen"],
  ])("a schedule whose zone is %j", (bound, shown) => {
    it.each([["schedule", ONCE], ["recurring", WEEKLY]] as const)(
      "shows on the %s row what a press on Confirm sends (#6981)",
      async (row, schedule) => {
        const { container, confirmed, decided } = draw({ ...schedule, timezone: bound });
        expect(field(container, row).value).toBe(shown);
        fireEvent.click(container.querySelector(confirm)!);
        await waitFor(() => expect(confirmed.length + decided.length).toBe(1));
        // Sent without a schedule, the proposal counts as it was made: then it has to be the one that is shown.
        if (shown === bound) expect({ confirmed, decided }).toEqual({ confirmed: [], decided: [["confirm"]] });
        else expect({ confirmed, decided }).toEqual({ confirmed: [{ ...schedule, timezone: shown }], decided: [] });
      },
    );

    it("shows what a run that waits for its schedule is given (#6981)", async () => {
      const { container, confirmed, decided } = draw({ ...WEEKLY, timezone: bound }, true, { ...pending, runPending: true });
      expect(field(container, "recurring").value).toBe(shown);
      fireEvent.click(container.querySelector(confirm)!);
      await waitFor(() => expect(decided).toEqual([["confirm", { ...WEEKLY, timezone: shown }]]));
      expect(confirmed).toEqual([]);
    });

    it("shows what an expired proposal is confirmed again with (#6981)", async () => {
      const { container, reproposed } = draw({ ...WEEKLY, timezone: bound }, true, { phase: "expired" });
      expect(field(container, "recurring").value).toBe(shown);
      fireEvent.click(container.querySelector('[data-conformance-id="schedule-proposal-floor"] button')!);
      await waitFor(() => expect(reproposed).toEqual([{ ...WEEKLY, timezone: shown }]));
    });

    it("shows what Save changes sends, and is no change by itself (#6981)", async () => {
      const { container, decided } = draw({ ...ONCE, timezone: bound }, true, { ...settled, triggerType: "scheduled" });
      expect(field(container, "schedule").value).toBe(shown);
      const save = screen.getByRole<HTMLButtonElement>("button", { name: "Save changes" });
      expect(save.disabled).toBe(true);
      fireEvent.change(container.querySelector('[data-field="schedule-run-at"]')!, { target: { value: "2099-08-01T10:00" } });
      fireEvent.click(save);
      await waitFor(() => expect(decided).toEqual([["save", { ...ONCE, runAt: "2099-08-01T10:00", timezone: shown }]]));
    });
  });

  it("shows what Save changes sends when a described change names a blank zone (#6981)", async () => {
    const fill = { values: { timezone: "   " } } as unknown as Fill;
    const { container, decided } = draw(WEEKLY, true, settled, fill);
    await waitFor(() => expect(field(container, "recurring").value).toBe("UTC"));
    fireEvent.click(screen.getByRole("button", { name: "Save changes" }));
    await waitFor(() => expect(decided).toEqual([["save", { ...WEEKLY, timezone: "UTC" }]]));
  });

  it("is closed for a reader who may not act (#6981)", () => {
    const { container } = draw(ONCE, false);
    expect(field(container, "schedule").disabled).toBe(true);
  });
});
