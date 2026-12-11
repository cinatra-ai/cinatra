// @vitest-environment jsdom
//
// The renderer draws the three inputs of the catalogue (cinatra#5649) with the
// product's primitives: a text field (short, long, number), a checkbox and a
// date input, each with its label as its accessible name, its required mark,
// its error text and its disabled state; the submit reports the inputs'
// values. Made-up surfaces only.
//
// red-first-expect: This view could not be rendered
import { createElement, type ComponentType } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import type * as Renderer from "../a2ui-surface-renderer";

afterEach(cleanup);

async function load(): Promise<Partial<typeof Renderer>> {
  const modulePath = "../a2ui-surface-renderer";
  return (await import(/* @vite-ignore */ modulePath).catch(() => ({}))) as Partial<typeof Renderer>;
}

type Any = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any
const SID = "run-4:form";
const frame = (kind: string, body: Any): Any => ({ kind, surfaceId: SID, message: { version: "v0.9", [kind]: { surfaceId: SID, ...body } } });
const req = (path: string, message: string) => ({ condition: { call: "required", args: { value: { path } } }, message });

const components = (): Any[] => [
  { id: "root", component: "Column", children: ["name", "note", "count", "keep", "day", "go"] },
  { id: "name", component: "TextField", label: "Zorbel name", value: { path: "/form/name" }, checks: [req("/form/name", "Name the zorbel.")] },
  { id: "note", component: "TextField", label: "Plinth note", variant: "longText", value: { path: "/form/note" } },
  { id: "count", component: "TextField", label: "Zorbel count", variant: "number", value: { path: "/form/count" } },
  { id: "keep", component: "CheckBox", label: "Keep the plinth", value: { path: "/form/keep" } },
  { id: "day", component: "DateTimeInput", label: "Zorbel day", enableDate: true, value: { path: "/form/day" } },
  { id: "go", component: "Button", child: "go-label", variant: "primary", action: { event: { name: "send", context: {} } } },
  { id: "go-label", component: "Text", text: "Send" },
];
const framesOf = (data: Any = { form: { name: "", note: "", count: "", keep: false, day: "" } }, comps: Any[] = components()) => [
  frame("createSurface", { catalogId: "cinatra-default" }),
  frame("updateComponents", { components: comps }),
  frame("updateDataModel", { path: "/", value: data }),
];

async function draw(frames: unknown, disabled = false) {
  const { A2UiSurfaceRenderer } = await load();
  expect(typeof A2UiSurfaceRenderer).toBe("function");
  if (A2UiSurfaceRenderer === undefined) throw new Error("the renderer is not there");
  const onAction = vi.fn();
  const Component: ComponentType<Renderer.A2UiSurfaceRendererProps> = A2UiSurfaceRenderer;
  const view = render(createElement(Component, { frames, onAction, disabled }));
  // The renderer draws the surface, not the product's line for a view that cannot be drawn.
  expect(view.container.textContent).not.toBe("This view could not be rendered");
  return { onAction, container: view.container };
}

const labelOf = (el: HTMLElement) => document.querySelector(`label[for="${CSS.escape(el.id)}"]`);

describe("each input is drawn with the product's primitives, named by its label", () => {
  it("a short text field, a long text field and a number field", async () => {
    await draw(framesOf());
    const name = screen.getByRole("textbox", { name: "Zorbel name" }) as HTMLInputElement;
    expect(name.tagName).toBe("INPUT");
    expect(name.getAttribute("data-slot")).toBe("input");
    expect(name.getAttribute("aria-required")).toBe("true");
    const note = screen.getByRole("textbox", { name: "Plinth note" });
    expect(note.tagName).toBe("TEXTAREA");
    expect(note.getAttribute("data-slot")).toBe("textarea");
    const count = screen.getByRole("spinbutton", { name: "Zorbel count" }) as HTMLInputElement;
    expect(count.type).toBe("number");
  });

  it("a checkbox and a date input", async () => {
    await draw(framesOf());
    const keep = screen.getByRole("checkbox", { name: "Keep the plinth" });
    expect(keep.getAttribute("aria-checked")).toBe("false");
    const day = screen.getByRole("button", { name: "Zorbel day" });
    expect(day.getAttribute("data-slot")).toBe("date-picker-trigger");
    expect(day.textContent).toContain("Pick a date");
  });

  it("the required mark beside a required input's label, (optional) beside the others, neither in the accessible name", async () => {
    await draw(framesOf());
    const name = screen.getByRole("textbox", { name: "Zorbel name" });
    expect(labelOf(name)?.textContent).toBe("Zorbel name *");
    const note = screen.getByRole("textbox", { name: "Plinth note" });
    expect(labelOf(note)?.textContent).toBe("Plinth note(optional)");
  });
});

describe("error text and the held submit", () => {
  it("a required input emptied shows its check's message, is marked invalid and holds the submit", async () => {
    await draw(framesOf());
    const send = screen.getByRole("button", { name: "Send" }) as HTMLButtonElement;
    expect(send.disabled).toBe(true);
    expect(screen.queryByText("Name the zorbel.")).toBeNull();
    const name = screen.getByRole("textbox", { name: "Zorbel name" });
    fireEvent.change(name, { target: { value: "Z" } });
    expect(send.disabled).toBe(false);
    fireEvent.change(name, { target: { value: "" } });
    const error = screen.getByText("Name the zorbel.");
    expect(error.className).toContain("text-destructive");
    expect(name.getAttribute("aria-invalid")).toBe("true");
    expect(name.getAttribute("aria-describedby")).toBe(error.id);
    expect(send.disabled).toBe(true);
  });

  it("the submit reports every input's value by its value path", async () => {
    const { onAction } = await draw(framesOf());
    fireEvent.change(screen.getByRole("textbox", { name: "Zorbel name" }), { target: { value: "Zorbel" } });
    fireEvent.change(screen.getByRole("textbox", { name: "Plinth note" }), { target: { value: "Line one\nLine two" } });
    fireEvent.change(screen.getByRole("spinbutton", { name: "Zorbel count" }), { target: { value: "7" } });
    fireEvent.click(screen.getByRole("checkbox", { name: "Keep the plinth" }));
    fireEvent.click(screen.getByRole("button", { name: "Send" }));
    expect(onAction).toHaveBeenCalledTimes(1);
    expect(onAction).toHaveBeenCalledWith({
      name: "send",
      context: {},
      fields: { "/form/name": "Zorbel", "/form/note": "Line one\nLine two", "/form/count": "7", "/form/keep": true, "/form/day": "" },
    });
  });
});

describe("disabled while the step is submitted", () => {
  it("disables every input and the submit, and a click reports nothing", async () => {
    const { onAction } = await draw(framesOf({ form: { name: "Zorbel", note: "", count: "", keep: true, day: "2026-04-05" } }), true);
    for (const el of [
      screen.getByRole("textbox", { name: "Zorbel name" }),
      screen.getByRole("textbox", { name: "Plinth note" }),
      screen.getByRole("spinbutton", { name: "Zorbel count" }),
      screen.getByRole("checkbox", { name: "Keep the plinth" }),
      screen.getByRole("button", { name: "Zorbel day" }),
    ]) {
      expect(el.hasAttribute("disabled"), el.id).toBe(true);
    }
    const send = screen.getByRole("button", { name: "Send" });
    expect(send.hasAttribute("disabled")).toBe(true);
    fireEvent.click(send);
    expect(onAction).not.toHaveBeenCalled();
  });
});

describe("the unavailable-surface fallback is unchanged", () => {
  it("an input the reader refuses (the obscured variant) draws the product's line", async () => {
    const { A2UiSurfaceRenderer } = await load();
    expect(typeof A2UiSurfaceRenderer).toBe("function");
    const comps = components();
    comps[1] = { ...comps[1], variant: "obscured" };
    const view = render(createElement(A2UiSurfaceRenderer!, { frames: framesOf(undefined, comps), onAction: vi.fn(), disabled: false }));
    expect(view.container.textContent).toBe("This view could not be rendered");
  });
});
