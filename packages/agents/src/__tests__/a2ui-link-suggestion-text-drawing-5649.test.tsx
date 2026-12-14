// @vitest-environment jsdom
//
// The drawing of the host's custom component LinkSuggestionText (cinatra#5649):
// it is in the renderer's one map of drawings; it draws the links it is given
// as the pick's options, or a text box when none is given; the person's answer
// goes back in the pressed action's fields and the form step's answer reader
// reads it; it never draws an address that is not http(s); it has the look of
// the older call-to-action field renderer; and its module imports no module
// that fetches data, reads host context or calls a server action.
//
// red-first-expect: the product's custom drawings
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { createElement, type ComponentType } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { FORM_NAMES_KEY, FORM_SUBMIT_EVENT, formValuePath, readFormStepAnswer } from "@cinatra-ai/agent-ui-protocol/choice-translator";
import { readA2UiSurface, translateComponentStepToA2Ui } from "@cinatra-ai/agent-ui-protocol/surface-reader";
import type * as Renderer from "../a2ui-surface-renderer";

const schedules = vi.hoisted(() => ({ rows: [] as { title: string; bookingPageUrl: string }[] }));
vi.mock("../cta-actions", () => ({ fetchAppointmentSchedules: vi.fn(async () => schedules.rows) }));

// jsdom ships no ResizeObserver, no pointer capture and no scrollIntoView; the
// product's Select (Radix) calls them to open its listbox. Environment shims
// only; the originals are put back after each case.
const ORIGINAL = {
  resizeObserver: (globalThis as { ResizeObserver?: unknown }).ResizeObserver,
  hasPointerCapture: Element.prototype.hasPointerCapture,
  releasePointerCapture: Element.prototype.releasePointerCapture,
  scrollIntoView: Element.prototype.scrollIntoView,
};
beforeEach(() => {
  (globalThis as { ResizeObserver?: unknown }).ResizeObserver = class {
    observe() {}
    unobserve() {}
    disconnect() {}
  };
  Element.prototype.hasPointerCapture = () => false;
  Element.prototype.releasePointerCapture = () => {};
  Element.prototype.scrollIntoView = () => {};
});
afterEach(() => {
  cleanup();
  (globalThis as { ResizeObserver?: unknown }).ResizeObserver = ORIGINAL.resizeObserver;
  Element.prototype.hasPointerCapture = ORIGINAL.hasPointerCapture;
  Element.prototype.releasePointerCapture = ORIGINAL.releasePointerCapture;
  Element.prototype.scrollIntoView = ORIGINAL.scrollIntoView;
  schedules.rows = [];
});

type Any = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any

async function load(): Promise<typeof Renderer & { linkSuggestionText: ComponentType<Renderer.A2UiCustomDrawingProps> }> {
  const rendererPath = "../a2ui-surface-renderer";
  const renderer = (await import(/* @vite-ignore */ rendererPath).catch(() => ({}))) as Partial<typeof Renderer>;
  const drawing = (renderer.A2UI_SURFACE_DRAWERS as Record<string, unknown> | undefined)?.LinkSuggestionText;
  expect(typeof drawing, "the renderer draws LinkSuggestionText").toBe("function");
  return { ...(renderer as typeof Renderer), linkSuggestionText: drawing as ComponentType<Renderer.A2UiCustomDrawingProps> };
}

const SID = "run-5649-d:gate";
const LINKS = [
  { title: "Short call", url: "https://example.com/a" },
  { title: "Long call", url: "https://example.com/b" },
];
const PROPS = { label: "What should people do next?", description: "One line.", placeholder: "Write it here", pickPlaceholder: "Pick a link", linkPrefix: "Next: ", links: LINKS };
const ONE_TEXT = { type: "object", properties: { nextStep: { type: "string", title: "Next step" } } };
const framesOf = (messages: unknown[]) => (messages as Any[]).map((message) => ({ kind: Object.keys(message).find((k) => k !== "version"), surfaceId: SID, message }));

/** The step's compiled surface, which the reader reads. */
function compiled(props: Any) {
  const messages = translateComponentStepToA2Ui(SID, { name: "LinkSuggestionText", props }, ONE_TEXT);
  expect(messages).not.toBeNull();
  const read = readA2UiSurface(framesOf(messages!));
  expect(read.ok ? "read" : read.reason).toBe("read");
  return messages!;
}

async function drawStep(props: Any) {
  const renderer = await load();
  const messages = compiled(props);
  const onAction = vi.fn();
  const view = render(createElement(renderer.A2UiSurfaceRenderer, { frames: framesOf(messages!), onAction, disabled: false }));
  return { onAction, container: view.container };
}

/** The answer the form step's reader reads off a reported action. */
function answerOf(action: Renderer.A2UiSurfaceAction) {
  return readFormStepAnswer(ONE_TEXT, {
    name: action.name,
    context: Object.entries(action.context).map(([key, value]) => ({ key, value })),
    fields: Object.entries(action.fields ?? {}).map(([path, value]) => ({ path, value })),
  });
}

describe("the product's drawing of LinkSuggestionText", () => {
  it("is a custom drawing in the product's map of drawings, beside LabelledValuePick", async () => {
    const renderer = await load();
    const defaults = ["Column", "Text", "ChoicePicker", "Button", "CheckBox", "TextField", "DateTimeInput"];
    expect(Object.keys(renderer.A2UI_SURFACE_DRAWERS).filter((name) => !defaults.includes(name)), "the product's custom drawings").toEqual(["LinkSuggestionText", "LabelledValuePick"]);
  });

  it("draws the links it is given as the pick's options, and sends the picked link after the prefix", async () => {
    const { container, onAction } = await drawStep(PROPS);
    expect(container.querySelector("[data-a2ui-surface]")?.getAttribute("data-a2ui-surface")).toBe("drawn");
    expect(container.textContent).toContain("What should people do next?");
    expect(container.textContent).toContain("One line.");
    expect(container.textContent).toContain("Pick a link");
    // An address is a pick's value only: nothing is drawn as an anchor.
    expect(container.querySelector("a")).toBeNull();
    const trigger = screen.getByRole("combobox");
    fireEvent.pointerDown(trigger, { button: 0, ctrlKey: false, pointerType: "mouse" });
    await waitFor(() => expect(document.querySelectorAll('[role="option"]').length).toBe(2));
    const options = Array.from(document.querySelectorAll('[role="option"]'));
    expect(options.map((o) => o.textContent)).toEqual(["Short call", "Long call"]);
    expect(document.querySelector("a")).toBeNull();
    fireEvent.click(options[1]!);
    await waitFor(() => expect(screen.getByRole("combobox").textContent).toContain("Long call"));
    fireEvent.click(screen.getByRole("button", { name: "Continue" }));
    expect(onAction).toHaveBeenCalledTimes(1);
    const action = onAction.mock.calls[0]![0] as Renderer.A2UiSurfaceAction;
    expect(action).toEqual({ name: FORM_SUBMIT_EVENT, context: { [FORM_NAMES_KEY]: ["nextStep"] }, fields: { [formValuePath(0)]: "Next: https://example.com/b" } });
    expect(answerOf(action)).toEqual({ nextStep: "Next: https://example.com/b" });
  });

  it("draws a text box when no link is given, and sends the person's own text", async () => {
    const { onAction } = await drawStep({ ...PROPS, links: [] });
    expect(screen.queryByRole("combobox")).toBeNull();
    const box = screen.getByPlaceholderText("Write it here");
    fireEvent.change(box, { target: { value: "Reply to this mail" } });
    fireEvent.click(screen.getByRole("button", { name: "Continue" }));
    const action = onAction.mock.calls[0]![0] as Renderer.A2UiSurfaceAction;
    expect(action.fields).toEqual({ [formValuePath(0)]: "Reply to this mail" });
    expect(answerOf(action)).toEqual({ nextStep: "Reply to this mail" });
  });
});

describe("the drawing never draws an address that is not http(s)", () => {
  const BAD = ["javascript:alert(1)", "data:text/html,<b>x</b>", "vbscript:msgbox(1)", "file:///etc/passwd", "/relative/path"];

  it("drawn on its own with such an address, it draws nothing", async () => {
    const renderer = await load();
    for (const url of BAD) {
      const view = render(
        createElement(renderer.linkSuggestionText, { props: { ...PROPS, links: [{ title: "A link", url }] }, value: "", onValueChange: () => {}, disabled: false, elementId: "f" }),
      );
      expect(view.container.innerHTML, url).toBe("");
      view.unmount();
    }
  });

  it("a surface that carries such an address is drawn as the line for a view that cannot be drawn", async () => {
    const renderer = await load();
    const good = compiled(PROPS);
    for (const url of BAD) {
      // The step's own surface, with the address of its component's one link changed after it was compiled.
      const messages = structuredClone(good) as Any[];
      const component = (messages[1]!.updateComponents.components as Any[]).find((c) => c.component === "LinkSuggestionText")!;
      component.links = [{ title: "A link", url }];
      const view = render(createElement(renderer.A2UiSurfaceRenderer, { frames: framesOf(messages), onAction: vi.fn(), disabled: false }));
      expect(view.container.textContent, url).toBe("This view could not be rendered");
      expect(view.container.querySelector("a"), url).toBeNull();
      view.unmount();
    }
  });
});

/** The markup with the ids Radix makes per mount set to one value. */
const markup = (el: Element) => el.innerHTML.replace(/radix-[^"\s]*/g, "radix-id");

describe("the drawing has the look of the older call-to-action field renderer", () => {
  async function both(rows: { title: string; url: string }[]) {
    const renderer = await load();
    const { CtaRenderer } = await import("../cta-renderer");
    schedules.rows = rows.map((r) => ({ title: r.title, bookingPageUrl: r.url }));
    const old = render(
      createElement(CtaRenderer as ComponentType<Any>, {
        fieldName: "f",
        schema: { type: "string", title: "Call to action", description: "One line.", "x-placeholder": "Write it here" },
        value: "",
        onChange: () => {},
        disabled: false,
        required: false,
      }),
    );
    await waitFor(() => expect(old.container.innerHTML).not.toBe(""));
    const drawn = render(
      createElement(renderer.linkSuggestionText, {
        props: { label: "Call to action", description: "One line.", placeholder: "Write it here", pickPlaceholder: "Select an appointment schedule", linkPrefix: "Book a meeting: ", links: rows },
        value: "",
        onValueChange: () => {},
        disabled: false,
        elementId: "f",
      }),
    );
    return { old: markup(old.container), drawn: markup(drawn.container) };
  }

  it("the same markup with links to pick from", async () => {
    const { old, drawn } = await both(LINKS);
    expect(drawn).toBe(old);
  });

  it("the same markup with no link (a text box)", async () => {
    const { old, drawn } = await both([]);
    expect(drawn).toBe(old);
  });
});

describe("the drawing's module draws only from its props", () => {
  it("imports only the surface protocol, the product's ui components, react and its icons, and fetches nothing", async () => {
    await load();
    const source = readFileSync(join(dirname(fileURLToPath(import.meta.url)), "..", "a2ui-surface-renderer.tsx"), "utf8");
    const specifiers = [...source.matchAll(/\bfrom\s+"([^"]+)"/g), ...source.matchAll(/\bimport\(\s*"([^"]+)"/g)].map((m) => m[1]!);
    expect(specifiers.length).toBeGreaterThan(0);
    const allowed = (s: string) => s === "react" || s === "lucide-react" || s.startsWith("@cinatra-ai/agent-ui-protocol/") || s.startsWith("@/components/ui/");
    expect(specifiers.filter((s) => !allowed(s))).toEqual([]);
    expect(source).not.toMatch(/\bfetch\s*\(/);
    expect(source).not.toMatch(/\buseEffect\s*\(/);
    expect(source).not.toMatch(/["']use server["']/);
  });
});
