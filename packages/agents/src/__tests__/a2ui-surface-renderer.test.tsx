// @vitest-environment jsdom
//
// The general A2UI surface renderer (cinatra#5670), driven by the choice
// translator's own output through the transport's frame reader, as the run
// stream hook hands the frames over.

import { createElement, type ComponentType } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { translateChoiceGateToA2Ui, type ChoiceGateInput } from "@cinatra-ai/agent-ui-protocol/choice-translator";
import { readA2UiFrame } from "@cinatra-ai/agent-ui-protocol";
import type * as Renderer from "../a2ui-surface-renderer";

afterEach(cleanup);

// The module is loaded inside the tests so that this file still loads where
// it does not exist yet; each test then fails by its assertion.
async function load(): Promise<Partial<typeof Renderer>> {
  const modulePath = "../a2ui-surface-renderer";
  const mod: Partial<typeof Renderer> = await import(/* @vite-ignore */ modulePath).catch(() => ({}));
  return mod;
}

const RUN = "run-5";
const SURFACE = `${RUN}:gate`;
const rows = [
  { id: "q-1", title: "Zorbel one", detail: "Plinth note" },
  { id: "q-2", title: "Zorbel two" },
  { id: "q-3", title: "Zorbel three" },
];
const base: ChoiceGateInput = {
  surfaceId: SURFACE,
  question: "Pick the zorbels?",
  rows,
  selection: "several",
  minSelected: 2,
  emptyText: "No zorbels here.",
  read: "ok",
  errorText: "The zorbels could not be read.",
  retryAction: { name: "evt-retry", label: "Again" },
  submitAction: { name: "evt-go", label: "Go on" },
};
const framesOf = (input: ChoiceGateInput) => translateChoiceGateToA2Ui(input).map((m) => readA2UiFrame(m, RUN));

async function draw(frames: unknown, disabled = false) {
  const { A2UiSurfaceRenderer } = await load();
  expect(typeof A2UiSurfaceRenderer).toBe("function");
  if (A2UiSurfaceRenderer === undefined) throw new Error("the renderer is not there");
  const onAction = vi.fn();
  const Component: ComponentType<Renderer.A2UiSurfaceRendererProps> = A2UiSurfaceRenderer;
  const view = render(createElement(Component, { frames, onAction, disabled }));
  const rerender = (next: unknown) => view.rerender(createElement(Component, { frames: next, onAction, disabled }));
  return { onAction, container: view.container, rerender };
}

const isDisabled = (el: HTMLElement) => el.hasAttribute("disabled");
const isChecked = (el: HTMLElement) => el.getAttribute("aria-checked") === "true";

describe("the choice surface in its states, drawn from the translator's own output", () => {
  it("several: a group labelled by the question, a labelled box per row with its detail, a submit held below the minimum", async () => {
    const { onAction } = await draw(framesOf(base));
    expect(screen.getByRole("group", { name: "Pick the zorbels?" })).toBeTruthy();
    const boxes = screen.getAllByRole("checkbox");
    expect(boxes.map((b) => b.getAttribute("id") && document.getElementById(b.getAttribute("aria-labelledby") ?? "")?.textContent)).toEqual([
      "Zorbel one",
      "Zorbel two",
      "Zorbel three",
    ]);
    const detail = screen.getByText("Plinth note");
    expect(boxes[0]!.getAttribute("aria-describedby")).toBe(detail.getAttribute("id"));
    expect(boxes[1]!.hasAttribute("aria-describedby")).toBe(false);
    const submit = screen.getByRole("button", { name: "Go on" });
    expect(isDisabled(submit)).toBe(true);
    fireEvent.click(screen.getByRole("checkbox", { name: "Zorbel one" }));
    expect(isDisabled(submit)).toBe(true);
    fireEvent.click(screen.getByRole("checkbox", { name: "Zorbel three" }));
    expect(isDisabled(submit)).toBe(false);
    fireEvent.click(submit);
    expect(onAction).toHaveBeenCalledTimes(1);
    expect(onAction).toHaveBeenCalledWith({ name: "evt-go", context: { selected: ["q-1", "q-3"], rows } });
  });

  it("one: a radio group labelled by the question; the submit reports the one picked id", async () => {
    const { onAction } = await draw(framesOf({ ...base, selection: "one", minSelected: 1 }));
    expect(screen.getByRole("radiogroup", { name: "Pick the zorbels?" })).toBeTruthy();
    expect(screen.queryAllByRole("checkbox")).toHaveLength(0);
    const submit = screen.getByRole("button", { name: "Go on" });
    expect(isDisabled(submit)).toBe(true);
    fireEvent.click(screen.getByRole("radio", { name: "Zorbel two" }));
    expect(isChecked(screen.getByRole("radio", { name: "Zorbel two" }))).toBe(true);
    fireEvent.click(submit);
    expect(onAction).toHaveBeenCalledWith({ name: "evt-go", context: { selected: ["q-2"], rows } });
  });

  it("no rows: the question and the empty text, nothing to pick and no button", async () => {
    await draw(framesOf({ ...base, rows: [] }));
    expect(screen.getByText("Pick the zorbels?")).toBeTruthy();
    expect(screen.getByText("No zorbels here.")).toBeTruthy();
    expect(screen.queryAllByRole("checkbox").length + screen.queryAllByRole("radio").length + screen.queryAllByRole("button").length).toBe(0);
  });

  it("failed read with a retry: the error text and a retry button that reports an empty context", async () => {
    const { onAction } = await draw(framesOf({ ...base, read: "failed" }));
    expect(screen.getByRole("alert").textContent).toContain("The zorbels could not be read.");
    expect(within(screen.getByRole("alert")).getByRole("button", { name: "Again" })).toBeTruthy();
    expect((screen.getByRole("button", { name: "Continue" }) as HTMLButtonElement).disabled).toBe(true);
    fireEvent.click(screen.getByRole("button", { name: "Again" }));
    expect(onAction).toHaveBeenCalledWith({ name: "evt-retry", context: {} });
  });

  it("failed read without a retry: the error text in an alert and only a disabled Continue", async () => {
    await draw(framesOf({ ...base, retryAction: undefined, read: "failed" }));
    expect(screen.getByRole("alert").textContent).toContain("The zorbels could not be read.");
    const buttons = screen.getAllByRole("button") as HTMLButtonElement[];
    expect(buttons.map((b) => b.textContent)).toEqual(["Continue"]);
    expect(buttons[0]!.disabled).toBe(true);
  });
});

describe("the list step's drawing (artifact review spec, section I: run-list-step-multi-pick, run-list-step-error)", () => {
  const WAITING_SEVERAL = "Awaiting your picks";
  const WAITING_ONE = "Awaiting your pick";
  const classesOf = (el: Element | null) => (el?.getAttribute("class") ?? "").split(/\s+/);

  it("the question is bold 14px in the sans face, with the waiting pill beside it, in every reading", async () => {
    const readings: [string, ChoiceGateInput, string][] = [
      ["several, rows", base, WAITING_SEVERAL],
      ["one, rows", { ...base, selection: "one", minSelected: 1 }, WAITING_ONE],
      ["several, empty", { ...base, rows: [] }, WAITING_SEVERAL],
      ["one, empty", { ...base, rows: [], selection: "one", minSelected: 1 }, WAITING_ONE],
      ["several, failed read", { ...base, read: "failed" }, WAITING_SEVERAL],
      ["one, failed read", { ...base, read: "failed", selection: "one", minSelected: 1 }, WAITING_ONE],
    ];
    for (const [name, input, pill] of readings) {
      const { container } = await draw(framesOf(input));
      const row = container.querySelector("[data-a2ui-question-row]");
      expect(row, name).not.toBeNull();
      const question = within(row as HTMLElement).getByText("Pick the zorbels?");
      expect(classesOf(question), name).toEqual(expect.arrayContaining(["font-sans", "text-sm", "font-bold"]));
      expect(within(row as HTMLElement).getByText(pill).getAttribute("data-status"), name).toBe("hold");
      expect(row?.textContent, name).toBe(`Pick the zorbels?${pill}`);
      cleanup();
    }
  });

  it("each row's detail line is the mono 10px fact line, muted", async () => {
    await draw(framesOf(base));
    expect(classesOf(screen.getByText("Plinth note"))).toEqual(
      expect.arrayContaining(["font-mono", "text-fact-line", "text-muted-foreground"]),
    );
  });

  it("the Continue carries the arrow icon, held or not; Try again carries none", async () => {
    await draw(framesOf(base));
    const held = screen.getByRole("button", { name: "Go on" }) as HTMLButtonElement;
    expect(held.disabled).toBe(true);
    expect(held.querySelector("svg")).not.toBeNull();
    cleanup();
    await draw(framesOf({ ...base, read: "failed" }));
    expect((screen.getByRole("button", { name: "Continue" }) as HTMLButtonElement).querySelector("svg")).not.toBeNull();
    expect(screen.getByRole("button", { name: "Again" }).querySelector("svg")).toBeNull();
  });

  it("the failed read's alert wraps: the message keeps a 14rem line, so a narrow alert puts Try again under it", async () => {
    await draw(framesOf({ ...base, read: "failed" }));
    const content = screen.getByRole("alert").querySelector("[data-slot=alert-description]");
    expect(classesOf(content)).toContain("flex-wrap");
    const message = screen.getByText("The zorbels could not be read.").parentElement;
    expect(classesOf(message)).toContain("basis-56");
    expect(classesOf(message)).not.toContain("flex-1");
    expect(message?.parentElement).toBe(content);
    expect(screen.getByRole("button", { name: "Again" }).parentElement).toBe(content);
  });

  it("a surface that is no choice surface takes none of it: no pill, no arrow, its text as it was", async () => {
    const create = translateChoiceGateToA2Ui(base)[0]!;
    const frame = (kind: string, body: Record<string, unknown>) => ({ kind, surfaceId: SURFACE, message: { version: create.version, [kind]: { surfaceId: SURFACE, ...body } } });
    const frames = [
      readA2UiFrame(create, RUN),
      frame("updateComponents", {
        components: [
          { id: "root", component: "Column", children: ["title", "go"] },
          { id: "title", component: "Text", text: "Heading", variant: "h2" },
          { id: "go", component: "Button", child: "go-label", action: { event: { name: "evt-go", context: {} } } },
          { id: "go-label", component: "Text", text: "Go" },
        ],
      }),
      frame("updateDataModel", { path: "/", value: {} }),
    ];
    const { container } = await draw(frames);
    expect(container.querySelector("[data-a2ui-question-row]")).toBeNull();
    expect(screen.queryByText(WAITING_ONE)).toBeNull();
    expect(screen.getByRole("button", { name: "Go" }).querySelector("svg")).toBeNull();
    expect(screen.getByRole("heading", { level: 2, name: "Heading" })).toBeTruthy();
  });
});

describe("text that looks like markup", () => {
  it("is drawn as text, never as elements", async () => {
    const question = '<b>bold</b> <img src=x onerror="alert(1)"> **strong**';
    const { container } = await draw(framesOf({ ...base, question }));
    expect(screen.getAllByText(question).length).toBeGreaterThan(0);
    expect(container.querySelector("b, img, strong, script")).toBeNull();
  });
});

describe("disabled", () => {
  it("disables every option and every button, and a click reports nothing", async () => {
    const { onAction } = await draw(framesOf({ ...base, minSelected: 0 }), true);
    for (const box of screen.getAllByRole("checkbox")) expect(isDisabled(box)).toBe(true);
    const submit = screen.getByRole("button", { name: "Go on" });
    expect(isDisabled(submit)).toBe(true);
    fireEvent.click(submit);
    expect(onAction).not.toHaveBeenCalled();
  });

  it("disables every radio of a single pick", async () => {
    await draw(framesOf({ ...base, selection: "one", minSelected: 0 }), true);
    const radios = screen.getAllByRole("radio");
    expect(radios).toHaveLength(3);
    for (const radio of radios) expect(isDisabled(radio)).toBe(true);
  });
});

describe("frames that change after the first draw", () => {
  it("new rows are drawn and picks no longer among the options are dropped", async () => {
    const first = framesOf({ ...base, minSelected: 1 });
    const { onAction, rerender } = await draw(first);
    fireEvent.click(screen.getByRole("checkbox", { name: "Zorbel two" }));
    fireEvent.click(screen.getByRole("checkbox", { name: "Zorbel three" }));
    const [, components, data] = translateChoiceGateToA2Ui({ ...base, minSelected: 1, rows: [rows[2]!, { id: "q-9", title: "Zorbel nine" }] });
    rerender([...first, readA2UiFrame(components!, RUN), readA2UiFrame(data!, RUN)]);
    expect(screen.getAllByRole("checkbox").map((b) => [document.getElementById(b.getAttribute("aria-labelledby") ?? "")?.textContent, isChecked(b)])).toEqual([
      ["Zorbel three", true],
      ["Zorbel nine", false],
    ]);
    fireEvent.click(screen.getByRole("button", { name: "Go on" }));
    expect(onAction).toHaveBeenCalledWith({ name: "evt-go", context: { selected: ["q-3"], rows: [rows[2], { id: "q-9", title: "Zorbel nine" }] } });
  });
});

describe("what the reader refuses", () => {
  const frame = (kind: string, body: Record<string, unknown>) => ({
    kind,
    surfaceId: SURFACE,
    message: { version: translateChoiceGateToA2Ui(base)[0]!.version, [kind]: { surfaceId: SURFACE, ...body } },
  });
  const surfaceWith = (components: Record<string, unknown>[], value: Record<string, unknown>) => {
    const create = translateChoiceGateToA2Ui(base)[0]!;
    return [readA2UiFrame(create, RUN), frame("updateComponents", { components }), frame("updateDataModel", { path: "/", value })];
  };

  for (const [name, frames] of [
    ["no frames", []],
    ["a frame that is no object", ["x"]],
    // red-first-pin: a component this stage does not draw
    ["a component this stage does not draw", surfaceWith([{ id: "root", component: "Slider", value: { path: "/level" } }], { level: 1 })],
  ] as const) {
    it(`${name}: the product's line for a view that cannot be drawn, no exception`, async () => {
      const { container } = await draw(frames);
      expect(container.textContent).toBe("This view could not be rendered");
    });
  }

  it("a checkbox, now a component of the catalogue, is drawn instead of the line for a view that cannot be drawn", async () => {
    const { container } = await draw(surfaceWith([{ id: "root", component: "CheckBox", label: "Keep the zorbel", value: { path: "/keep" } }], { keep: false }));
    // red-first-pin: a checkbox, now a component of the catalogue
    expect(container.textContent, "the checkbox is drawn").not.toBe("This view could not be rendered");
    expect(screen.getByRole("checkbox", { name: "Keep the zorbel" })).toBeTruthy();
  });

  it("a date input, now a component of the catalogue, is drawn instead of the line for a view that cannot be drawn", async () => {
    const { container } = await draw(surfaceWith([{ id: "root", component: "DateTimeInput", label: "Zorbel day", enableDate: true, value: { path: "/day" } }], { day: "" }));
    // The red-first claim of the date input (#5904): its failure read "the date input is drawn".
    expect(container.textContent, "the date input is drawn").not.toBe("This view could not be rendered");
    expect(screen.getByRole("button", { name: "Zorbel day" }).getAttribute("data-slot")).toBe("date-picker-trigger");
  });

  it("an action the reader cannot resolve is not reported; the surface shows the line instead", async () => {
    const frames = surfaceWith(
      [
        { id: "root", component: "Column", children: ["title", "go"] },
        { id: "title", component: "Text", text: "Heading", variant: "h2" },
        { id: "go", component: "Button", child: "go-label", action: { event: { name: "evt-go", context: { gone: { path: "/nothing" } } } } },
        { id: "go-label", component: "Text", text: "Go" },
      ],
      {},
    );
    const { onAction, container } = await draw(frames);
    expect(screen.getByRole("heading", { level: 2, name: "Heading" })).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Go" }));
    expect(onAction).not.toHaveBeenCalled();
    expect(container.textContent).toBe("This view could not be rendered");
  });
});

describe("component ids that are names of an object's own machinery", () => {
  // The translator's own surface, with its component ids renamed as given.
  const renamed = (input: ChoiceGateInput, ids: Record<string, string>) => {
    const rename = (v: unknown): unknown => (typeof v === "string" && Object.hasOwn(ids, v) ? ids[v] : v);
    return translateChoiceGateToA2Ui(input).map((m) => {
      if (!("updateComponents" in m)) return readA2UiFrame(m, RUN);
      const body = m.updateComponents;
      const components = body.components.map((c) => {
        const own = c as Record<string, unknown>;
        const out: Record<string, unknown> = { ...own, id: rename(own.id) };
        if (Array.isArray(own.children)) out.children = own.children.map(rename);
        return out;
      });
      return readA2UiFrame({ ...m, updateComponents: { ...body, components } } as typeof m, RUN);
    });
  };
  const drawSafely = async (frames: unknown) => {
    let error: unknown;
    let drawn: Awaited<ReturnType<typeof draw>> | undefined;
    try {
      drawn = await draw(frames);
    } catch (e) {
      error = e;
    }
    expect(String(error ?? "")).toBe("");
    return drawn!;
  };

  for (const pickerId of ["constructor", "__proto__", "toString"]) {
    it(`a several-pick picker with the id ${pickerId}: nothing ticked, a pick taken, the button reports exactly that pick`, async () => {
      const { onAction } = await drawSafely(renamed({ ...base, minSelected: 1 }, { choice: pickerId }));
      const boxes = screen.queryAllByRole("checkbox");
      expect(boxes).toHaveLength(3);
      expect(boxes.map(isChecked)).toEqual([false, false, false]);
      const submit = screen.getByRole("button", { name: "Go on" });
      expect(isDisabled(submit)).toBe(true);
      fireEvent.click(screen.getByRole("checkbox", { name: "Zorbel two" }));
      expect(screen.queryAllByRole("checkbox").map(isChecked)).toEqual([false, true, false]);
      expect(isDisabled(submit)).toBe(false);
      fireEvent.click(submit);
      expect(onAction).toHaveBeenCalledTimes(1);
      expect(onAction).toHaveBeenCalledWith({ name: "evt-go", context: { selected: ["q-2"], rows } });
    });
  }

  it("a one-pick picker with the id __proto__: nothing picked, a pick taken, the button reports exactly that pick", async () => {
    const { onAction } = await drawSafely(renamed({ ...base, selection: "one", minSelected: 1 }, { choice: "__proto__" }));
    const radios = screen.queryAllByRole("radio");
    expect(radios).toHaveLength(3);
    expect(radios.map(isChecked)).toEqual([false, false, false]);
    fireEvent.click(screen.getByRole("radio", { name: "Zorbel three" }));
    fireEvent.click(screen.getByRole("button", { name: "Go on" }));
    expect(onAction).toHaveBeenCalledWith({ name: "evt-go", context: { selected: ["q-3"], rows } });
  });

  it("a text whose id continues a picker's id shares no element id with the picker's options", async () => {
    const { container } = await drawSafely(renamed(base, { choice: "p", question: "p-0" }));
    const ids = [...container.querySelectorAll("[id]")].map((el) => el.getAttribute("id"));
    expect(ids.length).toBeGreaterThan(4);
    expect(new Set(ids).size).toBe(ids.length);
  });
});
