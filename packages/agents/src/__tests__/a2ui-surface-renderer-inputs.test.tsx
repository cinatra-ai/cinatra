// @vitest-environment jsdom
//
// The renderer draws the catalogue's checkbox (cinatra#5649) with the
// product's primitive, named by its label, disabled while the step is
// submitted; the submit reports the checkboxes' values. A rebinding discards
// a kept value or pick, a data update keeps it; the failed read's
// layout is the choice step's own; each
// input is judged once per render. Made-up surfaces only.
//
// red-first-expect: This view could not be rendered
// red-first-pin: a checkbox holding no boolean draws the product's line
import { createElement, type ComponentType } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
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
const frame = (kind: string, body: Any): Any => ({ kind, surfaceId: SID, message: { version: "v0.9", [kind]: { surfaceId: SID, ...body } } });

const components = (keepPath = "/form/keep"): Any[] => [
  { id: "root", component: "Column", children: ["keep", "copy", "go"] },
  { id: "keep", component: "CheckBox", label: "Keep the plinth", value: { path: keepPath } },
  { id: "copy", component: "CheckBox", label: "Send a zorbel copy", value: { path: "/form/copy" } },
  { id: "go", component: "Button", child: "go-label", variant: "primary", action: { event: { name: "send", context: {} } } },
  { id: "go-label", component: "Text", text: "Send" },
];
const framesOf = (data: Any = { form: { keep: false, copy: true } }, comps: Any[] = components()) => [
  frame("createSurface", { catalogId: "cinatra-default" }),
  frame("updateComponents", { components: comps }),
  frame("updateDataModel", { path: "/", value: data }),
];

async function renderer() {
  const { A2UiSurfaceRenderer } = await load();
  expect(typeof A2UiSurfaceRenderer).toBe("function");
  if (A2UiSurfaceRenderer === undefined) throw new Error("the renderer is not there");
  return A2UiSurfaceRenderer as ComponentType<Renderer.A2UiSurfaceRendererProps>;
}

async function draw(frames: unknown, disabled = false) {
  const Component = await renderer();
  const onAction = vi.fn();
  const view = render(createElement(Component, { frames, onAction, disabled }));
  // The renderer draws the surface, not the product's line for a view that cannot be drawn.
  expect(view.container.textContent).not.toBe("This view could not be rendered");
  const rerender = (next: unknown) => view.rerender(createElement(Component, { frames: next, onAction, disabled }));
  return { onAction, container: view.container, rerender };
}

const box = (name: string) => screen.getByRole("checkbox", { name });
const isChecked = (name: string) => box(name).getAttribute("aria-checked") === "true";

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
    fireEvent.click(screen.getByRole("button", { name: "Send" }));
    expect(onAction).toHaveBeenCalledTimes(1);
    expect(onAction).toHaveBeenCalledWith({ name: "send", context: {}, fields: { "/form/keep": true, "/form/copy": false } });
  });

  it("disables every checkbox and the submit while the step is submitted, and a click reports nothing", async () => {
    const { onAction } = await draw(framesOf(), true);
    for (const name of ["Keep the plinth", "Send a zorbel copy"]) expect(box(name).hasAttribute("disabled"), name).toBe(true);
    const send = screen.getByRole("button", { name: "Send" });
    expect(send.hasAttribute("disabled")).toBe(true);
    fireEvent.click(send);
    expect(onAction).not.toHaveBeenCalled();
  });

  it("a checkbox holding no boolean draws the product's line", async () => {
    const Component = await renderer();
    const view = render(createElement(Component, { frames: framesOf({ form: { keep: "yes", copy: true } }), onAction: vi.fn(), disabled: false }));
    expect(view.container.textContent).toBe("This view could not be rendered");
  });
});

describe("an update that binds a component elsewhere and later back finds the model's value", () => {
  it("a value given for /a is removed when an update binds the box to /b: back on /a it shows and submits the model's value", async () => {
    const data = { form: { keep: false, other: false, copy: true } };
    const { onAction, rerender } = await draw(framesOf(data, components("/form/keep")));
    fireEvent.click(box("Keep the plinth"));
    expect(isChecked("Keep the plinth")).toBe(true);
    rerender(framesOf(data, components("/form/other")));
    expect(isChecked("Keep the plinth")).toBe(false);
    rerender(framesOf(data, components("/form/keep")));
    expect(isChecked("Keep the plinth")).toBe(false);
    fireEvent.click(screen.getByRole("button", { name: "Send" }));
    expect(onAction).toHaveBeenCalledWith({ name: "send", context: {}, fields: { "/form/keep": false, "/form/copy": true } });
  });

  it("picks made for /first are removed when an update binds the picker to /second: back on /first it shows and submits the model's selection", async () => {
    const pickerFrames = (path: string) =>
      framesOf({ first: [], second: ["b"] }, [
        { id: "root", component: "Column", children: ["pick", "go"] },
        { id: "pick", component: "ChoicePicker", label: "Zorbels", variant: "multipleSelection", options: [{ label: "Zorbel A", value: "a" }, { label: "Zorbel B", value: "b" }], value: { path } },
        { id: "go", component: "Button", child: "go-label", action: { event: { name: "send", context: { picked: { path } } } } },
        { id: "go-label", component: "Text", text: "Send" },
      ]);
    const { onAction, rerender } = await draw(pickerFrames("/first"));
    fireEvent.click(box("Zorbel A"));
    expect(isChecked("Zorbel A")).toBe(true);
    rerender(pickerFrames("/second"));
    expect(isChecked("Zorbel A")).toBe(false);
    expect(isChecked("Zorbel B")).toBe(true);
    rerender(pickerFrames("/first"));
    expect(isChecked("Zorbel A")).toBe(false);
    fireEvent.click(screen.getByRole("button", { name: "Send" }));
    expect(onAction).toHaveBeenCalledWith({ name: "send", context: { picked: [] } });
  });
});

describe("kept values end whenever the surface becomes unavailable, or another surface is drawn", () => {
  const withContext = (context: Any, comps: Any[] = components()) => comps.map((c) => (c.id === "go" ? { ...c, action: { event: { name: "send", context } } } : c));

  it("check, press with a context path that names nothing, then frames with the path and the model's value: the box shows and submits the model's value", async () => {
    const Component = await renderer();
    const onAction = vi.fn();
    const props = (frames: unknown) => ({ frames, onAction, disabled: false });
    const view = render(createElement(Component, props(framesOf({ form: { keep: false, copy: true } }, withContext({ gone: { path: "/missing" } })))));
    fireEvent.click(box("Keep the plinth"));
    expect(isChecked("Keep the plinth")).toBe(true);
    fireEvent.click(screen.getByRole("button", { name: "Send" }));
    expect(onAction).not.toHaveBeenCalled();
    expect(view.container.textContent).toBe("This view could not be rendered");
    view.rerender(createElement(Component, props(framesOf({ form: { keep: false, copy: true }, missing: "here" }, withContext({ gone: { path: "/missing" } })))));
    expect(isChecked("Keep the plinth")).toBe(false);
    fireEvent.click(screen.getByRole("button", { name: "Send" }));
    expect(onAction).toHaveBeenCalledWith({ name: "send", context: { gone: "here" }, fields: { "/form/keep": false, "/form/copy": true } });
  });

  it("the same for a picker: its picks are removed by the refused action", async () => {
    const Component = await renderer();
    const onAction = vi.fn();
    const pickerFrames = (data: Any) =>
      framesOf(data, [
        { id: "root", component: "Column", children: ["pick", "go"] },
        { id: "pick", component: "ChoicePicker", label: "Zorbels", variant: "multipleSelection", options: [{ label: "Zorbel A", value: "a" }, { label: "Zorbel B", value: "b" }], value: { path: "/sel" } },
        { id: "go", component: "Button", child: "go-label", action: { event: { name: "send", context: { picked: { path: "/sel" }, gone: { path: "/missing" } } } } },
        { id: "go-label", component: "Text", text: "Send" },
      ]);
    const view = render(createElement(Component, { frames: pickerFrames({ sel: [] }), onAction, disabled: false }));
    fireEvent.click(box("Zorbel A"));
    fireEvent.click(screen.getByRole("button", { name: "Send" }));
    expect(onAction).not.toHaveBeenCalled();
    expect(view.container.textContent).toBe("This view could not be rendered");
    view.rerender(createElement(Component, { frames: pickerFrames({ sel: [], missing: "here" }), onAction, disabled: false }));
    expect(isChecked("Zorbel A")).toBe(false);
    fireEvent.click(screen.getByRole("button", { name: "Send" }));
    expect(onAction).toHaveBeenCalledWith({ name: "send", context: { picked: [], gone: "here" } });
  });

  it("a refused surface in between (a deleteSurface message) removes the kept value", async () => {
    const { onAction, rerender } = await draw(framesOf());
    fireEvent.click(box("Keep the plinth"));
    rerender([...framesOf(), frame("deleteSurface", {})]);
    expect(screen.queryByRole("checkbox")).toBeNull();
    rerender(framesOf());
    expect(isChecked("Keep the plinth")).toBe(false);
    fireEvent.click(screen.getByRole("button", { name: "Send" }));
    expect(onAction).toHaveBeenCalledWith({ name: "send", context: {}, fields: { "/form/keep": false, "/form/copy": true } });
  });

  it("another surface with the same ids and bindings starts from its own model", async () => {
    const { onAction, rerender } = await draw(framesOf());
    fireEvent.click(box("Keep the plinth"));
    const other = framesOf().map((f) => ({ ...f, surfaceId: "run-4:other", message: { version: "v0.9", [f.kind]: { ...f.message[f.kind], surfaceId: "run-4:other" } } }));
    rerender(other);
    expect(isChecked("Keep the plinth")).toBe(false);
    fireEvent.click(screen.getByRole("button", { name: "Send" }));
    expect(onAction).toHaveBeenCalledWith({ name: "send", context: {}, fields: { "/form/keep": false, "/form/copy": true } });
  });
});

describe("a rebinding discards what a person changed on that component; a data update keeps it", () => {
  // The frames of one surface with several component updates in ONE array, as a coalesced or replayed delivery hands them over.
  const framesWith = (updates: Any[][], data: Any[]) => [
    frame("createSurface", { catalogId: "cinatra-default" }),
    ...updates.map((comps) => frame("updateComponents", { components: comps })),
    ...data.map((value) => frame("updateDataModel", { path: "/", value })),
  ];
  const boxData = { form: { keep: false, other: false, copy: true } };
  const pickerComps = (path: string): Any[] => [
    { id: "root", component: "Column", children: ["pick", "go"] },
    { id: "pick", component: "ChoicePicker", label: "Zorbels", variant: "multipleSelection", options: [{ label: "Zorbel A", value: "a" }, { label: "Zorbel B", value: "b" }], value: { path } },
    { id: "go", component: "Button", child: "go-label", action: { event: { name: "send", context: { picked: { path } } } } },
    { id: "go-label", component: "Text", text: "Send" },
  ];

  it("a checkbox: /a, then /b and back to /a delivered together in one render, shows and submits the model's value", async () => {
    const { onAction, rerender } = await draw(framesWith([components("/form/keep")], [boxData]));
    fireEvent.click(box("Keep the plinth"));
    expect(isChecked("Keep the plinth")).toBe(true);
    rerender(framesWith([components("/form/keep"), components("/form/other"), components("/form/keep")], [boxData]));
    expect(isChecked("Keep the plinth")).toBe(false);
    fireEvent.click(screen.getByRole("button", { name: "Send" }));
    expect(onAction).toHaveBeenCalledWith({ name: "send", context: {}, fields: { "/form/keep": false, "/form/copy": true } });
  });

  it("a picker: /first, then /second and back to /first delivered together in one render, shows and submits the model's selection", async () => {
    const data = { first: [], second: ["b"] };
    const { onAction, rerender } = await draw(framesWith([pickerComps("/first")], [data]));
    fireEvent.click(box("Zorbel A"));
    expect(isChecked("Zorbel A")).toBe(true);
    rerender(framesWith([pickerComps("/first"), pickerComps("/second"), pickerComps("/first")], [data]));
    expect(isChecked("Zorbel A")).toBe(false);
    fireEvent.click(screen.getByRole("button", { name: "Send" }));
    expect(onAction).toHaveBeenCalledWith({ name: "send", context: { picked: [] } });
  });

  it("the same frames read again keep the value: nothing the person saw changed", async () => {
    const { rerender } = await draw(framesWith([components()], [boxData]));
    fireEvent.click(box("Keep the plinth"));
    rerender(framesWith([components()], [boxData]));
    expect(isChecked("Keep the plinth")).toBe(true);
  });

  it("a surface deleted and re-created with the same id in one delivery discards the kept value", async () => {
    const first = framesWith([components()], [boxData]);
    const { onAction, container, rerender } = await draw(first);
    fireEvent.click(box("Keep the plinth"));
    rerender([...first, frame("deleteSurface", {}), ...first]);
    expect(container.textContent).toBe("This view could not be rendered");
    rerender(first);
    expect(isChecked("Keep the plinth")).toBe(false);
    fireEvent.click(screen.getByRole("button", { name: "Send" }));
    expect(onAction).toHaveBeenCalledWith({ name: "send", context: {}, fields: { "/form/keep": false, "/form/copy": true } });
  });

  it("a data-only update keeps the pick", async () => {
    const { onAction, rerender } = await draw(framesWith([pickerComps("/first")], [{ first: [], second: [] }]));
    fireEvent.click(box("Zorbel A"));
    rerender(framesWith([pickerComps("/first")], [{ first: [], second: [] }, { first: [], second: ["b"] }]));
    expect(isChecked("Zorbel A")).toBe(true);
    fireEvent.click(screen.getByRole("button", { name: "Send" }));
    expect(onAction).toHaveBeenCalledWith({ name: "send", context: { picked: ["a"] } });
  });
});

describe("the failed read's layout is the choice step's own", () => {
  it("a checkbox form whose data holds read: failed keeps its fields: no alert, no Continue, no waiting pill", async () => {
    const { onAction } = await draw(framesOf({ form: { keep: false, copy: true }, read: "failed", rows: [], selection: "several" }));
    expect(screen.queryByRole("alert")).toBeNull();
    expect(screen.queryByText("Continue")).toBeNull();
    expect(screen.queryByText(/Awaiting your pick/)).toBeNull();
    expect(isChecked("Send a zorbel copy")).toBe(true);
    fireEvent.click(screen.getByRole("button", { name: "Send" }));
    expect(onAction).toHaveBeenCalledWith({ name: "send", context: {}, fields: { "/form/keep": false, "/form/copy": true } });
  });
});

describe("each input is judged once per render, for every button", () => {
  it("twenty checkboxes and twenty buttons: one judgement per checkbox per render", async () => {
    const ids = Array.from({ length: 20 }, (_, i) => i);
    const comps: Any[] = [
      { id: "root", component: "Column", children: [...ids.map((i) => `k${i}`), ...ids.map((i) => `b${i}`)] },
      ...ids.map((i) => ({ id: `k${i}`, component: "CheckBox", label: `Box ${i}`, value: { path: `/form/k${i}` } })),
      ...ids.flatMap((i) => [
        { id: `b${i}`, component: "Button", child: `b${i}-label`, action: { event: { name: `send-${i}`, context: {} } } },
        { id: `b${i}-label`, component: "Text", text: `Send ${i}` },
      ]),
    ];
    await draw(framesOf({ form: Object.fromEntries(ids.map((i) => [`k${i}`, false])) }, comps));
    const judged = vi.mocked(a2uiFieldProblem);
    judged.mockClear();
    fireEvent.click(box("Box 3"));
    expect(isChecked("Box 3")).toBe(true);
    expect(judged).toHaveBeenCalledTimes(ids.length);
  });
});
