// @vitest-environment jsdom
//
// The renderer draws the catalogue's checkbox (cinatra#5649) with the
// product's primitive, named by its label, disabled while the step is
// submitted; the submit reports the checkboxes' values. A person's checkbox
// value is shown and answered while the data model has not written its path
// again since it was given: the reader counts those writes from the frames
// alone, so frames delivered one by one and the same frames delivered
// together draw the same. A picker's picks are kept as before. The failed
// read's layout is the choice step's own; each input is judged once per
// render. Made-up surfaces only; frames grow one at a time, as the run stream
// hook appends them.
//
// red-first-expect: This view could not be rendered
// red-first-pin: a checkbox holding no boolean draws the product's line
import { createElement, type ComponentType } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { A2UI_BASIC_CATALOG_ID } from "@cinatra-ai/agent-ui-protocol";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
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
const SID = "run-4:form";
const frame = (kind: string, body: Any): Any => ({ kind, surfaceId: SID, message: { version: "1.0", [kind]: { surfaceId: SID, ...body } } });
const create = () => frame("createSurface", { catalogId: A2UI_BASIC_CATALOG_ID });
const comps = (list: Any[]) => frame("updateComponents", { components: list });
const data = (value: Any) => frame("updateDataModel", { path: "/", value });

const components = (keepPath = "/form/keep", context: Any = {}): Any[] => [
  { id: "root", component: "Column", children: ["keep", "copy", "go"] },
  { id: "keep", component: "CheckBox", label: "Keep the plinth", value: { "@path": keepPath } },
  { id: "copy", component: "CheckBox", label: "Send a zorbel copy", value: { "@path": "/form/copy" } },
  { id: "go", component: "Button", child: "go-label", variant: "primary", action: { event: { name: "send", context } } },
  { id: "go-label", component: "Text", text: "Send" },
];
const boxData = (): Any => ({ form: { keep: false, other: false, copy: true } });
const framesOf = (d: Any = boxData(), list: Any[] = components()) => [create(), comps(list), data(d)];

async function renderer() {
  const { A2UiSurfaceRenderer } = await load();
  expect(typeof A2UiSurfaceRenderer).toBe("function");
  if (A2UiSurfaceRenderer === undefined) throw new Error("the renderer is not there");
  return A2UiSurfaceRenderer as ComponentType<Renderer.A2UiSurfaceRendererProps>;
}

/**
 * Draws `frames`; `append(...more)` appends frames, ONE render per frame, as the
 * run stream hook appends each frame it receives, and returns the frames now drawn.
 */
async function draw(frames: Any[], disabled = false) {
  const Component = await renderer();
  const onAction = vi.fn();
  let now = frames;
  const view = render(createElement(Component, { frames: now, onAction, disabled }));
  // The renderer draws the surface, not the product's line for a view that cannot be drawn.
  expect(view.container.textContent).not.toBe("This view could not be rendered");
  const show = (next: Any[]) => {
    now = next;
    view.rerender(createElement(Component, { frames: now, onAction, disabled }));
  };
  const append = (...more: Any[]) => {
    for (const f of more) show([...now, f]);
    return now;
  };
  return { onAction, container: view.container, show, append };
}

const box = (name: string) => screen.getByRole("checkbox", { name });
const isChecked = (name: string) => box(name).getAttribute("aria-checked") === "true";
const send = () => fireEvent.click(screen.getByRole("button", { name: "Send" }));

describe("the checkbox is drawn with the product's primitive, named by its label", () => {
  it("a box with its label beside it, checked as the data model says", async () => {
    await draw(framesOf());
    expect(box("Keep the plinth").getAttribute("data-slot")).toBe("checkbox");
    expect(isChecked("Keep the plinth")).toBe(false);
    expect(isChecked("Send a zorbel copy")).toBe(true);
  });

  it("the submit reports every checkbox's value by its value path", async () => {
    const { onAction } = await draw(framesOf());
    fireEvent.click(box("Keep the plinth"));
    fireEvent.click(box("Send a zorbel copy"));
    send();
    expect(onAction).toHaveBeenCalledTimes(1);
    expect(onAction).toHaveBeenCalledWith({ name: "send", context: {}, fields: { "/form/keep": true, "/form/copy": false } });
  });

  it("disables every checkbox and the submit while the step is submitted, and a click reports nothing", async () => {
    const { onAction } = await draw(framesOf(), true);
    for (const name of ["Keep the plinth", "Send a zorbel copy"]) expect(box(name).hasAttribute("disabled"), name).toBe(true);
    const button = screen.getByRole("button", { name: "Send" });
    expect(button.hasAttribute("disabled")).toBe(true);
    fireEvent.click(button);
    expect(onAction).not.toHaveBeenCalled();
  });

  it("a checkbox holding no boolean draws the product's line", async () => {
    const Component = await renderer();
    const view = render(createElement(Component, { frames: framesOf({ form: { keep: "yes", copy: true } }), onAction: vi.fn(), disabled: false }));
    expect(view.container.textContent).toBe("This view could not be rendered");
  });

  it("another surface with the same ids and bindings starts from its own model", async () => {
    const { onAction, show } = await draw(framesOf());
    fireEvent.click(box("Keep the plinth"));
    const other = framesOf().map((f) => ({ ...f, surfaceId: "run-4:other", message: { version: "1.0", [f.kind]: { ...f.message[f.kind], surfaceId: "run-4:other" } } }));
    show(other);
    expect(isChecked("Keep the plinth")).toBe(false);
    send();
    expect(onAction).toHaveBeenCalledWith({ name: "send", context: {}, fields: { "/form/keep": false, "/form/copy": true } });
  });
});

describe("a refused action, then new frames", () => {
  const refusing = components("/form/keep", { gone: { "@path": "/missing" } });

  it("frames that write the bound path: the box shows and submits the model's value, not the one given before", async () => {
    const { onAction, container, append } = await draw(framesOf(boxData(), refusing));
    fireEvent.click(box("Keep the plinth"));
    expect(isChecked("Keep the plinth")).toBe(true);
    send();
    expect(onAction).not.toHaveBeenCalled();
    expect(container.textContent).toBe("This view could not be rendered");
    append(data({ ...boxData(), missing: "here" }));
    expect(isChecked("Keep the plinth")).toBe(false);
    send();
    expect(onAction).toHaveBeenCalledWith({ name: "send", context: { gone: "here" }, fields: { "/form/keep": false, "/form/copy": true } });
  });

  it("frames that do not write the bound path: the value given before stays", async () => {
    const { onAction, container, append } = await draw(framesOf(boxData(), refusing));
    fireEvent.click(box("Keep the plinth"));
    send();
    expect(container.textContent).toBe("This view could not be rendered");
    append(comps(components()));
    expect(isChecked("Keep the plinth")).toBe(true);
    send();
    expect(onAction).toHaveBeenCalledWith({ name: "send", context: {}, fields: { "/form/keep": true, "/form/copy": true } });
  });
});

describe("a rebinding /a, /b, back to /a draws the same frame by frame as all in one render", () => {
  it("no write while it was bound elsewhere: back on /a the value given there stays, both ways", async () => {
    const stepwise = await draw(framesOf());
    fireEvent.click(box("Keep the plinth"));
    stepwise.append(comps(components("/form/other")));
    // On /b the model's value there.
    expect(isChecked("Keep the plinth")).toBe(false);
    const all = stepwise.append(comps(components("/form/keep")));
    expect(isChecked("Keep the plinth")).toBe(true);
    cleanup();

    const together = await draw(framesOf());
    fireEvent.click(box("Keep the plinth"));
    together.show(all);
    expect(isChecked("Keep the plinth")).toBe(true);
    send();
    expect(together.onAction).toHaveBeenCalledWith({ name: "send", context: {}, fields: { "/form/keep": true, "/form/copy": true } });
  });

  it("a write while it was bound elsewhere: back on /a the model's value, both ways", async () => {
    const stepwise = await draw(framesOf());
    fireEvent.click(box("Keep the plinth"));
    const all = stepwise.append(comps(components("/form/other")), data(boxData()), comps(components("/form/keep")));
    expect(isChecked("Keep the plinth")).toBe(false);
    send();
    expect(stepwise.onAction).toHaveBeenCalledWith({ name: "send", context: {}, fields: { "/form/keep": false, "/form/copy": true } });
    cleanup();

    const together = await draw(framesOf());
    fireEvent.click(box("Keep the plinth"));
    together.show(all);
    expect(isChecked("Keep the plinth")).toBe(false);
    send();
    expect(together.onAction).toHaveBeenCalledWith({ name: "send", context: {}, fields: { "/form/keep": false, "/form/copy": true } });
  });
});

describe("rows that grow", () => {
  const option = (i: number) => ({ label: { "@path": `/rows/${i}/title` }, value: `r${i}` });
  const picker = (rows: number, withBox = false): Any[] => [
    { id: "root", component: "Column", children: [...(withBox ? ["keep"] : []), "pick", "go"] },
    ...(withBox ? [{ id: "keep", component: "CheckBox", label: "Keep the plinth", value: { "@path": "/form/keep" } }] : []),
    { id: "pick", component: "ChoicePicker", label: "Zorbels", variant: "multipleSelection", options: Array.from({ length: rows }, (_, i) => option(i)), value: { "@path": "/selected" } },
    { id: "go", component: "Button", child: "go-label", action: { event: { name: "send", context: { picked: { "@path": "/selected" } } } } },
    { id: "go-label", component: "Text", text: "Send" },
  ];
  const rowsData = (rows: number): Any => ({ rows: Array.from({ length: rows }, (_, i) => ({ title: `Zorbel ${i}` })), selected: [], form: { keep: false } });

  it("a one-row picker grows to two, its component frame before its data frame: the pick survives", async () => {
    const { onAction, container, append } = await draw([create(), comps(picker(1)), data(rowsData(1))]);
    fireEvent.click(box("Zorbel 0"));
    append(comps(picker(2)));
    // The component frame names a row the data does not hold yet.
    expect(container.textContent).toBe("This view could not be rendered");
    append(data(rowsData(2)));
    expect(isChecked("Zorbel 0")).toBe(true);
    expect(isChecked("Zorbel 1")).toBe(false);
    send();
    expect(onAction).toHaveBeenCalledWith({ name: "send", context: { picked: ["r0"] } });
  });

  it("rows refreshed by a component frame that writes no data keep the checked value", async () => {
    const { onAction, append } = await draw([create(), comps(picker(1, true)), data(rowsData(2))]);
    fireEvent.click(box("Keep the plinth"));
    append(comps(picker(2, true)));
    expect(isChecked("Keep the plinth")).toBe(true);
    send();
    expect(onAction).toHaveBeenCalledWith({ name: "send", context: { picked: [] }, fields: { "/form/keep": true } });
  });

  it("rows refreshed with a data frame of the whole model write the checkbox's path: the model's value is shown", async () => {
    const { append } = await draw([create(), comps(picker(1, true)), data(rowsData(1))]);
    fireEvent.click(box("Keep the plinth"));
    append(comps(picker(2, true)), data(rowsData(2)));
    expect(isChecked("Keep the plinth")).toBe(false);
  });
});

describe("the failed read's layout is the choice step's own", () => {
  it("a checkbox form whose data holds read: failed keeps its fields: no alert, no Continue, no waiting pill", async () => {
    const { onAction } = await draw(framesOf({ form: { keep: false, copy: true }, read: "failed", rows: [], selection: "several" }));
    expect(screen.queryByRole("alert")).toBeNull();
    expect(screen.queryByText("Continue")).toBeNull();
    expect(screen.queryByText(/Awaiting your pick/)).toBeNull();
    expect(isChecked("Send a zorbel copy")).toBe(true);
    send();
    expect(onAction).toHaveBeenCalledWith({ name: "send", context: {}, fields: { "/form/keep": false, "/form/copy": true } });
  });
});

describe("each input is judged once per render, for every button", () => {
  it("twenty checkboxes and twenty buttons: one judgement per checkbox per render", async () => {
    const ids = Array.from({ length: 20 }, (_, i) => i);
    const list: Any[] = [
      { id: "root", component: "Column", children: [...ids.map((i) => `k${i}`), ...ids.map((i) => `b${i}`)] },
      ...ids.map((i) => ({ id: `k${i}`, component: "CheckBox", label: `Box ${i}`, value: { "@path": `/form/k${i}` } })),
      ...ids.flatMap((i) => [
        { id: `b${i}`, component: "Button", child: `b${i}-label`, action: { event: { name: `send-${i}`, context: {} } } },
        { id: `b${i}-label`, component: "Text", text: `Send ${i}` },
      ]),
    ];
    await draw(framesOf({ form: Object.fromEntries(ids.map((i) => [`k${i}`, false])) }, list));
    const judged = vi.mocked(a2uiFieldProblem);
    judged.mockClear();
    fireEvent.click(box("Box 3"));
    expect(isChecked("Box 3")).toBe(true);
    expect(judged).toHaveBeenCalledTimes(ids.length);
  });
});
