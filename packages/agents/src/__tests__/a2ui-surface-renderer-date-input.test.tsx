// @vitest-environment jsdom
//
// The renderer draws the catalogue's date input (cinatra#5649) with the
// product's date picker (its calendar in a popover, opened from a button in
// the input's chrome), named by its label, disabled while the step is
// submitted; the submit answers the picked day by its value path, written
// `YYYY-MM-DD` as the reader reads it. A picked day is kept exactly as a text
// field's or a checkbox's value is: keyed by surface, component, id and bound
// path with the reader's count of data model writes to that path, shown and
// answered only while the count is the same. Made-up surfaces only; frames
// grow one at a time, as the run stream hook appends them.
//
// red-first-expect: This view could not be rendered
// red-first-pin: a malformed date in the model draws the product's line
// red-first-pin: a box ticked once the surface is disabled
import { createElement, type ComponentType } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { A2UI_BASIC_CATALOG_ID } from "@cinatra-ai/agent-ui-protocol";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { a2uiFieldProblem } from "@cinatra-ai/agent-ui-protocol/surface-reader";
import type * as Renderer from "../a2ui-surface-renderer";

// The reader as it is, with its field judgement counted.
vi.mock("@cinatra-ai/agent-ui-protocol/surface-reader", async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>();
  return { ...actual, a2uiFieldProblem: vi.fn(actual.a2uiFieldProblem as (...a: unknown[]) => unknown) };
});

afterEach(cleanup);

async function load(): Promise<Partial<typeof Renderer>> {
  const modulePath = "../a2ui-surface-renderer";
  return (await import(/* @vite-ignore */ modulePath).catch(() => ({}))) as Partial<typeof Renderer>;
}

type Any = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any
const SID = "run-6:form";
const frame = (kind: string, body: Any): Any => ({ kind, surfaceId: SID, message: { version: "1.0", [kind]: { surfaceId: SID, ...body } } });
const create = () => frame("createSurface", { catalogId: A2UI_BASIC_CATALOG_ID });
const comps = (list: Any[]) => frame("updateComponents", { components: list });
const data = (value: Any) => frame("updateDataModel", { path: "/", value });

const components = (day: Any = {}): Any[] => [
  { id: "root", component: "Column", children: ["name", "day", "go"] },
  { id: "name", component: "TextField", label: "Zorbel name", value: { "@path": "/form/name" } },
  { id: "day", component: "DateTimeInput", label: "Zorbel day", enableDate: true, value: { "@path": "/form/day" }, ...day },
  { id: "go", component: "Button", child: "go-label", variant: "primary", action: { event: { name: "send", context: {} } } },
  { id: "go-label", component: "Text", text: "Send" },
];
const formData = (day = "2026-03-04"): Any => ({ form: { name: "", day } });
const framesOf = (d: Any = formData(), list: Any[] = components()) => [create(), comps(list), data(d)];

async function renderer() {
  const { A2UiSurfaceRenderer } = await load();
  expect(typeof A2UiSurfaceRenderer).toBe("function");
  if (A2UiSurfaceRenderer === undefined) throw new Error("the renderer is not there");
  return A2UiSurfaceRenderer as ComponentType<Renderer.A2UiSurfaceRendererProps>;
}

/**
 * Draws `frames`; `append(...more)` appends frames, ONE render per frame, as
 * the run stream hook does; `setDisabled(d)` draws the same frames again with
 * the surface disabled or enabled, as the run panel does once a step is sent.
 */
async function draw(frames: Any[], disabled = false) {
  const Component = await renderer();
  const onAction = vi.fn();
  let now = frames;
  let off = disabled;
  const view = render(createElement(Component, { frames: now, onAction, disabled: off }));
  // The renderer draws the surface, not the product's line for a view that cannot be drawn.
  expect(view.container.textContent).not.toBe("This view could not be rendered");
  const append = (...more: Any[]) => {
    for (const f of more) {
      now = [...now, f];
      view.rerender(createElement(Component, { frames: now, onAction, disabled: off }));
    }
  };
  const setDisabled = (d: boolean) => {
    off = d;
    view.rerender(createElement(Component, { frames: now, onAction, disabled: off }));
  };
  return { onAction, append, setDisabled };
}

const trigger = () => screen.getByRole("button", { name: "Zorbel day" });
const sendButton = () => screen.getByRole("button", { name: "Send" });
const send = () => fireEvent.click(sendButton());
/** Opens the date input's calendar and returns its day `day`, else its first day. */
async function open(day?: string) {
  fireEvent.click(trigger());
  // The registry calendar names each day cell with `data-day="YYYY-MM-DD"`; the day's control is the button in it.
  const selector = day === undefined ? `[data-slot="calendar"] td[data-day] button` : `[data-slot="calendar"] td[data-day="${day}"] button`;
  return waitFor(() => {
    const found = document.querySelector<HTMLButtonElement>(selector);
    if (found === null) throw new Error(`no day ${day ?? ""} in the calendar`);
    return found;
  });
}
/** Picks `day`, a day of the month the calendar opens on. */
const pick = async (day: string) => fireEvent.click(await open(day));

describe("the date input is drawn with the product's date picker, named by its label", () => {
  it("the picker's trigger shows the model's day; its calendar marks it", async () => {
    await draw(framesOf());
    expect(trigger().getAttribute("data-slot")).toBe("date-picker-trigger");
    expect(trigger().textContent).toBe("March 4, 2026");
    expect((await open("2026-03-04")).getAttribute("data-selected-single")).toBe("true");
  });

  it("an empty value shows the picker's own placeholder", async () => {
    await draw(framesOf(formData("")));
    expect(trigger().textContent).toBe("Pick a date");
  });

  it("the submit answers the picked day by its value path, written YYYY-MM-DD", async () => {
    const { onAction } = await draw(framesOf());
    await pick("2026-03-20");
    expect(trigger().textContent).toBe("March 20, 2026");
    send();
    expect(onAction).toHaveBeenCalledTimes(1);
    expect(onAction).toHaveBeenCalledWith({ name: "send", context: {}, fields: { "/form/name": "", "/form/day": "2026-03-20" } });
  });

  it("disables the trigger and the submit while the step is submitted", async () => {
    const { onAction } = await draw(framesOf(), true);
    expect(trigger().hasAttribute("disabled")).toBe(true);
    expect(sendButton().hasAttribute("disabled")).toBe(true);
    fireEvent.click(sendButton());
    expect(onAction).not.toHaveBeenCalled();
  });

  it("a malformed date in the model draws the product's line", async () => {
    const Component = await renderer();
    for (const day of ["2026-02-30", "2026-03-04T10:00", "4 March 2026"]) {
      const view = render(createElement(Component, { frames: framesOf(formData(day)), onAction: vi.fn(), disabled: false }));
      expect(view.container.textContent, day).toBe("This view could not be rendered");
      cleanup();
    }
  });
});

describe("a date's problem holds the submit and is shown under the input", () => {
  it("a required date: the submit is held while it is empty and released by a pick", async () => {
    const required = [{ condition: { "@call": "required", args: { value: { "@path": "/form/day" } } }, message: "Pick a day." }];
    await draw(framesOf(formData(""), components({ "@checks": required })));
    expect(sendButton().hasAttribute("disabled")).toBe(true);
    expect(screen.queryByText("Pick a day.")).toBeNull();
    // An empty value opens the calendar on today's month: pick its first day.
    fireEvent.click(await open());
    expect(trigger().textContent).not.toBe("Pick a date");
    expect(sendButton().hasAttribute("disabled")).toBe(false);
  });

  it("each input is judged exactly once per render, per field, the date input with its current day", async () => {
    const buttons = Array.from({ length: 10 }, (_, i) => i);
    const list = components({ "@checks": [{ condition: { "@call": "required", args: { value: { "@path": "/form/day" } } }, message: "Pick a day." }] });
    list[0]!.children.push(...buttons.map((i) => `b${i}`));
    list.push(...buttons.flatMap((i) => [{ id: `b${i}`, component: "Button", child: `b${i}-label`, action: { event: { name: `send-${i}`, context: {} } } }, { id: `b${i}-label`, component: "Text", text: `Send ${i}` }]));
    await draw(framesOf(formData(), list));
    const judged = vi.mocked(a2uiFieldProblem);
    // The judgements of one render: per field's value path, the values it was judged with.
    const judgements = () => {
      const by: Record<string, unknown[]> = {};
      for (const [f, value] of judged.mock.calls) (by[f.valuePath] ??= []).push(value);
      judged.mockClear();
      return by;
    };
    judged.mockClear();
    fireEvent.click(await open("2026-03-20"));
    expect(trigger().textContent).toBe("March 20, 2026");
    expect(judgements()).toEqual({ "/form/name": [""], "/form/day": ["2026-03-20"] });
    // A second render, with the other field changed: again each field once, with its current value.
    fireEvent.change(screen.getByRole("textbox", { name: "Zorbel name" }), { target: { value: "Z" } });
    expect(judgements()).toEqual({ "/form/name": ["Z"], "/form/day": ["2026-03-20"] });
  });

  it("a day outside the range holds the submit and shows the range's problem", async () => {
    const { onAction } = await draw(framesOf({ ...formData(), last: "2026-03-25" }, components({ min: "2026-03-02", max: { "@path": "/last" } })));
    await pick("2026-03-01");
    expect(screen.getByText("Pick a date on or after 2026-03-02.")).toBeTruthy();
    expect(sendButton().hasAttribute("disabled")).toBe(true);
    await pick("2026-03-28");
    expect(screen.getByText("Pick a date on or before 2026-03-25.")).toBeTruthy();
    await pick("2026-03-25");
    expect(screen.queryByText(/Pick a date on or/)).toBeNull();
    send();
    expect(onAction).toHaveBeenCalledWith({ name: "send", context: {}, fields: { "/form/name": "", "/form/day": "2026-03-25" } });
  });
});

describe("a picked day is kept as every input's value is", () => {
  it("a picked date survives a components-only refresh", async () => {
    const { onAction, append } = await draw(framesOf());
    await pick("2026-03-20");
    append(comps(components()));
    expect(trigger().textContent).toBe("March 20, 2026");
    send();
    expect(onAction).toHaveBeenCalledWith({ name: "send", context: {}, fields: { "/form/name": "", "/form/day": "2026-03-20" } });
  });

  it("a data update that writes the path shows the model's value", async () => {
    const { onAction, append } = await draw(framesOf());
    await pick("2026-03-20");
    append(data(formData("2026-05-01")));
    expect(trigger().textContent).toBe("May 1, 2026");
    send();
    expect(onAction).toHaveBeenCalledWith({ name: "send", context: {}, fields: { "/form/name": "", "/form/day": "2026-05-01" } });
  });
});

const REQUIRED_DAY = { "@checks": [{ condition: { "@call": "required", args: { value: { "@path": "/form/day" } } }, message: "Pick a day." }] };
const clearButton = () => screen.queryByRole("button", { name: "Clear Zorbel day" });

describe("an optional date can be cleared", () => {
  it("an optional date that holds a day draws Clear, named with its label; Clear gives the empty value back and the submit answers it", async () => {
    const { onAction } = await draw(framesOf());
    const clear = clearButton();
    expect(clear, "an optional date holding a day can be cleared").not.toBeNull();
    expect(clear!.textContent).toBe("Clear");
    expect(clear!.getAttribute("type")).toBe("button");
    fireEvent.click(clear!);
    expect(trigger().textContent).toBe("Pick a date");
    // Nothing left to clear.
    expect(clearButton()).toBeNull();
    send();
    expect(onAction).toHaveBeenCalledWith({ name: "send", context: {}, fields: { "/form/name": "", "/form/day": "" } });
  });

  it("a cleared date is kept as a pick is: a components-only refresh keeps it, a data update that writes the path shows the model's day", async () => {
    const { onAction, append } = await draw(framesOf());
    fireEvent.click(clearButton()!);
    append(comps(components()));
    expect(trigger().textContent).toBe("Pick a date");
    append(data(formData("2026-05-01")));
    expect(trigger().textContent).toBe("May 1, 2026");
    send();
    expect(onAction).toHaveBeenCalledWith({ name: "send", context: {}, fields: { "/form/name": "", "/form/day": "2026-05-01" } });
  });

  it("a day picked after a data update that arrived while the calendar was open is the person's answer", async () => {
    const { onAction, append } = await draw(framesOf());
    await open();
    append(data(formData("2026-03-10")));
    const day = await waitFor(() => {
      const found = document.querySelector<HTMLButtonElement>(`[data-slot="calendar"] td[data-day="2026-03-20"] button`);
      if (found === null) throw new Error("no day 2026-03-20 in the calendar");
      return found;
    });
    fireEvent.click(day);
    expect(trigger().textContent).toBe("March 20, 2026");
    send();
    expect(onAction).toHaveBeenCalledWith({ name: "send", context: {}, fields: { "/form/name": "", "/form/day": "2026-03-20" } });
  });

  it("an empty optional date and a required date draw no Clear", async () => {
    await draw(framesOf(formData("")));
    expect(clearButton()).toBeNull();
    cleanup();
    await draw(framesOf(formData(), components(REQUIRED_DAY)));
    expect(trigger().textContent).toBe("March 4, 2026");
    expect(clearButton()).toBeNull();
  });
});

describe("a surface disabled after it was drawn takes no value", () => {
  it("a day picked in a calendar opened before the surface was disabled is not stored, and the answer is unchanged", async () => {
    const { onAction, setDisabled } = await draw(framesOf());
    const day = await open("2026-03-20");
    setDisabled(true);
    fireEvent.click(day);
    expect(trigger().textContent, "a disabled surface takes no value").toBe("March 4, 2026");
    setDisabled(false);
    expect(trigger().textContent, "a disabled surface takes no value").toBe("March 4, 2026");
    send();
    expect(onAction).toHaveBeenCalledWith({ name: "send", context: {}, fields: { "/form/name": "", "/form/day": "2026-03-04" } });
  });

  it("a Clear pressed once the surface is disabled is not stored, and the answer is unchanged", async () => {
    const { onAction, setDisabled } = await draw(framesOf());
    const clear = clearButton()!;
    setDisabled(true);
    expect(clear.hasAttribute("disabled")).toBe(true);
    fireEvent.click(clear);
    setDisabled(false);
    expect(trigger().textContent, "a disabled surface takes no value").toBe("March 4, 2026");
    send();
    expect(onAction).toHaveBeenCalledWith({ name: "send", context: {}, fields: { "/form/name": "", "/form/day": "2026-03-04" } });
  });

  // A form of a text field and a checkbox only, the inputs of the catalogue before the date input.
  const others = (): Any[] => [
    create(),
    comps([
      { id: "root", component: "Column", children: ["name", "keep", "go"] },
      { id: "name", component: "TextField", label: "Zorbel name", value: { "@path": "/form/name" } },
      { id: "keep", component: "CheckBox", label: "Keep the plinth", value: { "@path": "/form/keep" } },
      { id: "go", component: "Button", child: "go-label", variant: "primary", action: { event: { name: "send", context: {} } } },
      { id: "go-label", component: "Text", text: "Send" },
    ]),
    data({ form: { name: "Model", keep: false } }),
  ];

  it("text typed once the surface is disabled is not stored, and the answer is unchanged", async () => {
    const { onAction, setDisabled } = await draw(others());
    const name = screen.getByRole("textbox", { name: "Zorbel name" }) as HTMLInputElement;
    setDisabled(true);
    fireEvent.change(name, { target: { value: "Typed" } });
    setDisabled(false);
    expect(name.value, "a disabled surface takes no value").toBe("Model");
    send();
    expect(onAction).toHaveBeenCalledWith({ name: "send", context: {}, fields: { "/form/name": "Model", "/form/keep": false } });
  });

  it("a box ticked once the surface is disabled is not stored, and the answer is unchanged", async () => {
    const { onAction, setDisabled } = await draw(others());
    const keep = screen.getByRole("checkbox", { name: "Keep the plinth" });
    setDisabled(true);
    fireEvent.click(keep);
    setDisabled(false);
    expect(keep.getAttribute("aria-checked"), "a disabled surface takes no value").toBe("false");
    send();
    expect(onAction).toHaveBeenCalledWith({ name: "send", context: {}, fields: { "/form/name": "Model", "/form/keep": false } });
  });
});
