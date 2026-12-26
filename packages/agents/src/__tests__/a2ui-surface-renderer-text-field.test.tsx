// @vitest-environment jsdom
//
// The renderer draws the catalogue's text field (cinatra#5649) with the
// product's input primitives, named by its label, disabled while the step is
// submitted; the submit reports the fields' values. A person's typed text is
// kept exactly as a checkbox's value is: keyed by surface, component and bound
// path with the reader's count of data model writes to that path, shown and
// answered only while the count is the same. A field's problem comes from its
// own value only, judged once per render; it holds the submit and is shown
// under the field it names. Made-up surfaces only; frames grow one at a time,
// as the run stream hook appends them.
//
// red-first-expect: This view could not be rendered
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

const components = (namePath = "/form/name", nameChecks: Any[] = []): Any[] => [
  { id: "root", component: "Column", children: ["name", "note", "count", "go"] },
  { id: "name", component: "TextField", label: "Zorbel name", value: { "@path": namePath }, "@checks": nameChecks },
  { id: "note", component: "TextField", label: "Plinth note", variant: "longText", value: { "@path": "/form/note" } },
  { id: "count", component: "TextField", label: "Zorbel count", variant: "number", value: { "@path": "/form/count" } },
  { id: "go", component: "Button", child: "go-label", variant: "primary", action: { event: { name: "send", context: {} } } },
  { id: "go-label", component: "Text", text: "Send" },
];
const formData = (name = "", other = ""): Any => ({ form: { name, other, note: "", count: "" } });
const framesOf = (d: Any = formData(), list: Any[] = components()) => [create(), comps(list), data(d)];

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

const field = (name: string) => screen.getByRole("textbox", { name }) as HTMLInputElement | HTMLTextAreaElement;
const type = (name: string, value: string) => fireEvent.change(field(name), { target: { value } });
const sendButton = () => screen.getByRole("button", { name: "Send" });
const send = () => fireEvent.click(sendButton());

describe("the text field is drawn with the product's input primitives, named by its label", () => {
  it("a one-line input, a text area for a long text, a text input with a numeric keyboard for a number", async () => {
    await draw(framesOf(formData("Zorbel")));
    expect(field("Zorbel name").getAttribute("data-slot")).toBe("input");
    expect(field("Zorbel name").value).toBe("Zorbel");
    expect(field("Plinth note").getAttribute("data-slot")).toBe("textarea");
    const count = field("Zorbel count");
    expect(count.getAttribute("data-slot")).toBe("input");
    expect(count.getAttribute("type")).toBe("text");
    expect(count.getAttribute("inputmode")).toBe("decimal");
  });

  it("the submit reports every field's value by its value path", async () => {
    const { onAction } = await draw(framesOf());
    type("Zorbel name", "Zorbel");
    type("Plinth note", "Line one\nLine two");
    type("Zorbel count", "-1.5");
    send();
    expect(onAction).toHaveBeenCalledTimes(1);
    expect(onAction).toHaveBeenCalledWith({ name: "send", context: {}, fields: { "/form/name": "Zorbel", "/form/note": "Line one\nLine two", "/form/count": "-1.5" } });
  });

  it("disables every field and the submit while the step is submitted", async () => {
    const { onAction } = await draw(framesOf(), true);
    for (const name of ["Zorbel name", "Plinth note", "Zorbel count"]) expect(field(name).hasAttribute("disabled"), name).toBe(true);
    expect(sendButton().hasAttribute("disabled")).toBe(true);
    fireEvent.click(sendButton());
    expect(onAction).not.toHaveBeenCalled();
  });
});

describe("a field's problem holds the submit and is shown under the field it names", () => {
  it("an invalid number blocks the submit and names the field", async () => {
    const { onAction } = await draw(framesOf());
    type("Zorbel count", "1x");
    const count = field("Zorbel count");
    expect(sendButton().hasAttribute("disabled")).toBe(true);
    expect(count.getAttribute("aria-invalid")).toBe("true");
    const described = document.getElementById(count.getAttribute("aria-describedby") ?? "");
    expect(described?.textContent).toBe("Zorbel count is not a number");
    fireEvent.click(sendButton());
    expect(onAction).not.toHaveBeenCalled();
    type("Zorbel count", "12");
    expect(count.hasAttribute("aria-invalid")).toBe(false);
    expect(count.hasAttribute("aria-describedby")).toBe(false);
    send();
    expect(onAction).toHaveBeenCalledWith({ name: "send", context: {}, fields: { "/form/name": "", "/form/note": "", "/form/count": "12" } });
  });

  it("a required field: the submit is held while it is empty; its own message is shown once the person has given a value", async () => {
    const required = [{ condition: { "@call": "required", args: { value: { "@path": "/form/name" } } }, message: "Fill this in." }];
    await draw(framesOf(formData(), components("/form/name", required)));
    expect(field("Zorbel name").getAttribute("aria-required")).toBe("true");
    expect(sendButton().hasAttribute("disabled")).toBe(true);
    expect(screen.queryByText("Fill this in.")).toBeNull();
    type("Zorbel name", "Z");
    expect(sendButton().hasAttribute("disabled")).toBe(false);
    type("Zorbel name", "");
    expect(screen.getByText("Fill this in.")).toBeTruthy();
    expect(sendButton().hasAttribute("disabled")).toBe(true);
  });

  it("the check bound is the reader's: one check past it draws the product's line, at it the field is drawn", async () => {
    const check = { condition: { "@call": "length", args: { value: { "@path": "/form/name" }, max: 9 } }, message: "Nine at most." };
    const Component = await renderer();
    const past = render(createElement(Component, { frames: framesOf(formData(), components("/form/name", Array(9).fill(check))), onAction: vi.fn(), disabled: false }));
    expect(past.container.textContent).toBe("This view could not be rendered");
    cleanup();
    await draw(framesOf(formData(), components("/form/name", Array(8).fill(check))));
    type("Zorbel name", "Zorbel and more");
    expect(screen.getByText("Nine at most.")).toBeTruthy();
  });

  it("each field is judged exactly once per render, per field, whatever the number of checks and buttons", async () => {
    const check = { condition: { "@call": "length", args: { value: { "@path": "/form/name" }, max: 90 } }, message: "Ninety at most." };
    const list = components("/form/name", Array(8).fill(check));
    const buttons = Array.from({ length: 10 }, (_, i) => i);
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
    type("Zorbel name", "Z");
    expect(field("Zorbel name").value).toBe("Z");
    expect(judgements()).toEqual({ "/form/name": ["Z"], "/form/note": [""], "/form/count": [""] });
    // A second render, with another field changed: again each field once, with its current value.
    type("Plinth note", "Kept");
    expect(judgements()).toEqual({ "/form/name": ["Z"], "/form/note": ["Kept"], "/form/count": [""] });
  });
});

describe("typed text is kept as a checkbox's value is", () => {
  it("typed text survives a components-only refresh", async () => {
    const { onAction, append } = await draw(framesOf());
    type("Zorbel name", "Zorbel");
    append(comps(components()));
    expect(field("Zorbel name").value).toBe("Zorbel");
    send();
    expect(onAction).toHaveBeenCalledWith({ name: "send", context: {}, fields: { "/form/name": "Zorbel", "/form/note": "", "/form/count": "" } });
  });

  it("a data update that writes the path shows the model's value", async () => {
    const { onAction, append } = await draw(framesOf());
    type("Zorbel name", "Zorbel");
    append(data(formData("From the model")));
    expect(field("Zorbel name").value).toBe("From the model");
    send();
    expect(onAction).toHaveBeenCalledWith({ name: "send", context: {}, fields: { "/form/name": "From the model", "/form/note": "", "/form/count": "" } });
  });

  it("rebinding /a, /b, back to /a with no write between: the typed text stays, frame by frame as in one render", async () => {
    const stepwise = await draw(framesOf(formData("", "On b")));
    type("Zorbel name", "Typed");
    stepwise.append(comps(components("/form/other")));
    // On /b the model's value there.
    expect(field("Zorbel name").value).toBe("On b");
    const all = stepwise.append(comps(components("/form/name")));
    expect(field("Zorbel name").value).toBe("Typed");
    cleanup();

    const together = await draw(framesOf(formData("", "On b")));
    type("Zorbel name", "Typed");
    together.show(all);
    expect(field("Zorbel name").value).toBe("Typed");
    send();
    expect(together.onAction).toHaveBeenCalledWith({ name: "send", context: {}, fields: { "/form/name": "Typed", "/form/note": "", "/form/count": "" } });
  });

  it("rebinding /a, /b, back to /a with a write between: the model's value, frame by frame as in one render", async () => {
    const stepwise = await draw(framesOf(formData("Model", "On b")));
    type("Zorbel name", "Typed");
    const all = stepwise.append(comps(components("/form/other")), data(formData("Model", "On b")), comps(components("/form/name")));
    expect(field("Zorbel name").value).toBe("Model");
    send();
    expect(stepwise.onAction).toHaveBeenCalledWith({ name: "send", context: {}, fields: { "/form/name": "Model", "/form/note": "", "/form/count": "" } });
    cleanup();

    const together = await draw(framesOf(formData("Model", "On b")));
    type("Zorbel name", "Typed");
    together.show(all);
    expect(field("Zorbel name").value).toBe("Model");
    send();
    expect(together.onAction).toHaveBeenCalledWith({ name: "send", context: {}, fields: { "/form/name": "Model", "/form/note": "", "/form/count": "" } });
  });

  it("another surface with the same ids and bindings starts from its own model", async () => {
    const { show } = await draw(framesOf());
    type("Zorbel name", "Typed");
    show(framesOf().map((f) => ({ ...f, surfaceId: "run-4:other", message: { version: "1.0", [f.kind]: { ...f.message[f.kind], surfaceId: "run-4:other" } } })));
    expect(field("Zorbel name").value).toBe("");
  });
});
