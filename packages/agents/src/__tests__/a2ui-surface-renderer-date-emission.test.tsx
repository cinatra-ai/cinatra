// @vitest-environment jsdom
//
// The renderer never holds a date the reader would refuse to read back
// (cinatra#5649). The product's date picker names no earliest or latest day
// and moves past the years the reader reads (before 1000, after 9999), so
// whatever it gives is checked by the reader's own day rule: only a day the
// reader reads is kept; anything else leaves the kept value as it was. Here
// the picker is a stand-in that hands its callback to the test, so every
// emission, also one the real picker cannot give, is sent through the same
// road. A day inside the reader's years but outside the input's own range is
// kept and shown as the input's problem. Made-up surfaces only.
//
// red-first-expect: This view could not be rendered
import { createElement, type ComponentType } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { A2UI_BASIC_CATALOG_ID } from "@cinatra-ai/agent-ui-protocol";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import type * as Renderer from "../a2ui-surface-renderer";

// The picker's callback as the renderer last drew it, and the value it was given.
const picker = vi.hoisted((): { emit: ((day: unknown) => void) | null; value: unknown } => ({ emit: null, value: undefined }));
vi.mock("@/components/ui/date-picker", () => ({
  DatePicker: (props: { value?: unknown; onValueChange?: (day: unknown) => void }) => {
    picker.emit = props.onValueChange ?? null;
    picker.value = props.value;
    return null;
  },
}));

afterEach(() => {
  cleanup();
  picker.emit = null;
  picker.value = undefined;
});

async function load(): Promise<Partial<typeof Renderer>> {
  const modulePath = "../a2ui-surface-renderer";
  return (await import(/* @vite-ignore */ modulePath).catch(() => ({}))) as Partial<typeof Renderer>;
}

type Any = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any
const SID = "run-7:form";
const frame = (kind: string, body: Any): Any => ({ kind, surfaceId: SID, message: { version: "1.0", [kind]: { surfaceId: SID, ...body } } });
const framesOf = (day: Any = {}): Any[] => [
  frame("createSurface", { catalogId: A2UI_BASIC_CATALOG_ID }),
  frame("updateComponents", {
    components: [
      { id: "root", component: "Column", children: ["day", "go"] },
      { id: "day", component: "DateTimeInput", label: "Quillet day", enableDate: true, value: { "@path": "/form/day" }, ...day },
      { id: "go", component: "Button", child: "go-label", variant: "primary", action: { event: { name: "send", context: {} } } },
      { id: "go-label", component: "Text", text: "Send" },
    ],
  }),
  frame("updateDataModel", { path: "/", value: { form: { day: "2026-03-04" } } }),
];

async function draw(frames: Any[]) {
  const { A2UiSurfaceRenderer } = await load();
  expect(typeof A2UiSurfaceRenderer).toBe("function");
  const Component = A2UiSurfaceRenderer as ComponentType<Renderer.A2UiSurfaceRendererProps>;
  const onAction = vi.fn();
  const view = render(createElement(Component, { frames, onAction, disabled: false }));
  // The renderer draws the surface, not the product's line for a view that cannot be drawn.
  expect(view.container.textContent).not.toBe("This view could not be rendered");
  return { onAction };
}

const emit = (day: unknown) =>
  act(() => {
    if (picker.emit === null) throw new Error("the date input drew no picker");
    picker.emit(day);
  });
const sendButton = () => screen.getByRole("button", { name: "Send" });

describe("the renderer never holds a date the reader would refuse to read back", () => {
  // Each emission in order, and the day the input holds after it: only a day
  // the reader's day rule reads changes it.
  const EMISSIONS: [string, unknown, string][] = [
    ["a valid day", "2026-06-15", "2026-06-15"],
    ["a day of the year 999", "999-12-31", "2026-06-15"],
    ["a day of a five-digit year", "10000-01-01", "2026-06-15"],
    ["a day of the year 999 padded to four digits", "0999-12-31", "2026-06-15"],
    ["a day without padding", "1000-1-5", "2026-06-15"],
    ["a day not on the calendar", "2026-02-30", "2026-06-15"],
    ["the empty string", "", "2026-06-15"],
    ["a number", 20260615, "2026-06-15"],
    ["null", null, "2026-06-15"],
    ["a Date object", new Date(Date.UTC(2026, 6, 1)), "2026-06-15"],
    ["the first day the reader reads", "1000-01-01", "1000-01-01"],
    ["the last day the reader reads", "9999-12-31", "9999-12-31"],
    ["a leap day", "2024-02-29", "2024-02-29"],
  ];

  it("each emission is kept only if the reader reads it as a day, and the submit answers the kept day", async () => {
    const { onAction } = await draw(framesOf());
    for (const [what, emission, held] of EMISSIONS) {
      emit(emission);
      expect(picker.value, `after ${what}`).toBe(held);
      // The reader reads the kept value back: the submit is not held and answers it.
      expect(sendButton().hasAttribute("disabled"), `after ${what}`).toBe(false);
      fireEvent.click(sendButton());
      expect(onAction, `after ${what}`).toHaveBeenLastCalledWith({ name: "send", context: {}, fields: { "/form/day": held } });
    }
  });

  it("a day of the reader's years outside the input's own range is kept and shown as its problem", async () => {
    const { onAction } = await draw(framesOf({ min: "2026-03-01", max: "2026-03-31" }));
    emit("2026-05-01");
    expect(picker.value).toBe("2026-05-01");
    expect(screen.getByText("Pick a date on or before 2026-03-31.")).toBeTruthy();
    expect(sendButton().hasAttribute("disabled")).toBe(true);
    emit("10000-01-01");
    expect(picker.value, "a day the reader does not read is not kept").toBe("2026-05-01");
    emit("2026-03-20");
    expect(screen.queryByText("Pick a date on or before 2026-03-31.")).toBeNull();
    fireEvent.click(sendButton());
    expect(onAction).toHaveBeenLastCalledWith({ name: "send", context: {}, fields: { "/form/day": "2026-03-20" } });
  });
});
