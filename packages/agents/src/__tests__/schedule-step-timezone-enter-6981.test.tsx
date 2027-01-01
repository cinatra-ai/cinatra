// @vitest-environment jsdom
/**
 * Enter in the Timezone field of the scheduling step (cinatra#6981). The field
 * stands in a real form: what is saved is the zone that is shown.
 */
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";

vi.mock("next/navigation", () => ({ useRouter: () => ({ push: vi.fn(), refresh: vi.fn() }) }));
vi.mock("../run-actions", () => ({ setRunTrigger: vi.fn(async () => ({ ok: true })) }));

import { setRunTrigger } from "../run-actions";
import { TriggerScreenClient, type TriggerScreenClientProps } from "../trigger-screen-client";

const saved = () => vi.mocked(setRunTrigger).mock.calls.map(([args]) => args.timezone);

beforeEach(() => {
  vi.mocked(setRunTrigger).mockClear();
  vi.stubGlobal("ResizeObserver", class {
    observe() {}
    unobserve() {}
    disconnect() {}
  });
  Element.prototype.scrollIntoView ??= () => {};
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

/** The step with a stated schedule in Europe/Berlin, the focus in its Timezone field. */
function step(): HTMLInputElement {
  render(<TriggerScreenClient {...({
    agentId: "demo-agent", instanceId: "run-1", templateId: "template-1", humanPresent: true, setupComplete: true,
    statedSchedule: { kind: "scheduled", runAt: "2099-04-01T09:00", timezone: "Europe/Berlin" },
  } as TriggerScreenClientProps)} />);
  const input = document.getElementById("timezone-scheduled") as HTMLInputElement;
  expect(input.value).toBe("Europe/Berlin");
  act(() => input.focus());
  return input;
}

/** Enter as a browser takes it: a press that nobody took sends the form of the field. */
async function enter(input: HTMLInputElement): Promise<void> {
  await act(async () => {
    if (fireEvent.keyDown(input, { key: "Enter" })) input.form!.requestSubmit();
  });
}

const type = (input: HTMLInputElement, value: string) =>
  fireEvent.input(input, { inputType: value === "" ? "deleteContentBackward" : "insertText", target: { value } });

// red-first-pin: Enter in the untouched field saves the zone that is shown, at once (#6981)
it("Enter in the untouched field saves the zone that is shown, at once (#6981)", async () => {
  await enter(step());
  await waitFor(() => expect(saved()).toEqual(["Europe/Berlin"]));
});

it.each(["", "Nowhere"])("Enter on the text %j brings the zone back and saves nothing, the next one saves it (#6981)", async (text) => {
  const input = step();
  type(input, text);
  if (text) await screen.findByText("No time zone matches that search.");
  await enter(input);
  expect(input.value).toBe("Europe/Berlin");
  // A form that was sent would have saved by now: the untouched one does within this wait.
  await act(() => new Promise((resolve) => setTimeout(resolve, 100)));
  expect(saved()).toEqual([]);
  await enter(input);
  await waitFor(() => expect(saved()).toEqual(["Europe/Berlin"]));
});

// red-first-pin: Enter on a zone typed in full takes it, and the next one saves it (#6981)
it("Enter on a zone typed in full takes it, and the next one saves it (#6981)", async () => {
  const input = step();
  type(input, "Europe/Lisbon");
  await screen.findByRole("option", { name: "Europe/Lisbon" });
  await enter(input);
  await waitFor(() => expect(input.value).toBe("Europe/Lisbon"));
  expect(saved()).toEqual([]);
  await enter(input);
  await waitFor(() => expect(saved()).toEqual(["Europe/Lisbon"]));
});

// red-first-pin: Enter on a part of a name takes the marked entry of the list, and the next one saves it (#6981)
it("Enter on a part of a name takes the marked entry of the list, and the next one saves it (#6981)", async () => {
  const input = step();
  type(input, "lisb");
  await waitFor(() => expect(screen.getByRole("option", { name: "Europe/Lisbon" }).hasAttribute("data-highlighted")).toBe(true));
  await enter(input);
  await waitFor(() => expect(input.value).toBe("Europe/Lisbon"));
  expect(saved()).toEqual([]);
  await enter(input);
  await waitFor(() => expect(saved()).toEqual(["Europe/Lisbon"]));
});

it.each([{ isComposing: true, keyCode: 13 }, { keyCode: 229 }])("Enter that ends the input of a character (%j) changes nothing (#6981)", async (mark) => {
  const input = step();
  type(input, "Nowhere");
  await screen.findByText("No time zone matches that search.");
  // The browser takes this press itself and sends no form.
  expect(fireEvent.keyDown(input, { key: "Enter", ...mark })).toBe(true);
  expect(input.value).toBe("Nowhere");
  expect(saved()).toEqual([]);
});
