// @vitest-environment jsdom
//
// The drawing of the host's custom component LabelledValuePick (cinatra#5649):
// it is in the renderer's one map of drawings; it draws the options it is
// given in the design system's Select (one closed control that opens a list),
// each option one line of its label and its description; the person's pick
// (the option's value) goes back in the pressed action's fields and the form
// step's answer reader reads it; without an option it draws the empty text and
// answers no pick; a value that is none of the given options holds the
// Continue; and its module imports no module that fetches data, reads host
// context or calls a server action.
//
// red-first-expect: the renderer draws LabelledValuePick
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { createElement, type ComponentType } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { FORM_NAMES_KEY, FORM_SUBMIT_EVENT, formValuePath, readFormStepAnswer } from "@cinatra-ai/agent-ui-protocol/choice-translator";
import { readA2UiSurface, translateComponentStepToA2Ui } from "@cinatra-ai/agent-ui-protocol/surface-reader";
import type * as Renderer from "../a2ui-surface-renderer";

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
});

type Any = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any

async function load(): Promise<typeof Renderer & { labelledValuePick: ComponentType<Renderer.A2UiCustomDrawingProps> }> {
  const rendererPath = "../a2ui-surface-renderer";
  const renderer = (await import(/* @vite-ignore */ rendererPath).catch(() => ({}))) as Partial<typeof Renderer>;
  const drawing = (renderer.A2UI_SURFACE_DRAWERS as Record<string, unknown> | undefined)?.LabelledValuePick;
  expect(typeof drawing, "the renderer draws LabelledValuePick").toBe("function");
  return { ...(renderer as typeof Renderer), labelledValuePick: drawing as ComponentType<Renderer.A2UiCustomDrawingProps> };
}

const SID = "run-5649-w:gate";
const OPTIONS = [
  { value: "first", label: "First one", description: "the first" },
  { value: "second", label: "Second one" },
];
const PROPS = { label: "Which value?", description: "Pick one.", placeholder: "Pick a value", emptyText: "None yet.", options: OPTIONS };
const ONE_TEXT = { type: "object", properties: { picked: { type: "string", title: "Picked" } } };
const framesOf = (messages: unknown[]) => (messages as Any[]).map((message) => ({ kind: Object.keys(message).find((k) => k !== "version"), surfaceId: SID, message }));

/** The step's compiled surface, which the reader reads. */
function compiled(props: Any) {
  const messages = translateComponentStepToA2Ui(SID, { name: "LabelledValuePick", props }, ONE_TEXT);
  expect(messages).not.toBeNull();
  const read = readA2UiSurface(framesOf(messages!));
  expect(read.ok ? "read" : read.reason).toBe("read");
  return messages!;
}

async function draw(messages: unknown[]) {
  const renderer = await load();
  const onAction = vi.fn();
  const view = render(createElement(renderer.A2UiSurfaceRenderer, { frames: framesOf(messages), onAction, disabled: false }));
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

const continueButton = () => screen.getByRole("button", { name: "Continue" }) as HTMLButtonElement;

describe("the product's drawing of LabelledValuePick", () => {
  it("is a custom drawing in the product's map of drawings", async () => {
    const renderer = await load();
    const defaults = ["Column", "Text", "ChoicePicker", "Button", "CheckBox", "TextField", "DateTimeInput"];
    expect(Object.keys(renderer.A2UI_SURFACE_DRAWERS).filter((name) => !defaults.includes(name))).toContain("LabelledValuePick");
  });

  it("draws the options it is given in one Select, each one line, and sends the picked value", async () => {
    const { container, onAction } = await draw(compiled(PROPS));
    expect(container.querySelector("[data-a2ui-surface]")?.getAttribute("data-a2ui-surface")).toBe("drawn");
    expect(container.textContent).toContain("Which value?");
    expect(container.textContent).not.toContain("Which value? *");
    expect(container.textContent).toContain("Pick one.");
    // One closed control, labelled by the step's label, showing the placeholder; no option is drawn until it opens.
    const trigger = screen.getByRole("combobox", { name: /Which value\?/ });
    expect(screen.getAllByRole("combobox")).toHaveLength(1);
    expect(trigger.textContent).toContain("Pick a value");
    expect(document.querySelectorAll('[role="option"]')).toHaveLength(0);
    fireEvent.pointerDown(trigger, { button: 0, ctrlKey: false, pointerType: "mouse" });
    await waitFor(() => expect(document.querySelectorAll('[role="option"]').length).toBe(2));
    expect(screen.getAllByRole("listbox")).toHaveLength(1);
    const options = Array.from(document.querySelectorAll('[role="option"]'));
    // Each option is one line: the label, then the description after a space in the muted ink.
    expect(options.map((o) => o.textContent)).toEqual(["First one the first", "Second one"]);
    expect(options[0]!.querySelector("span.text-muted-foreground")?.textContent).toBe(" the first");
    expect(options[1]!.querySelector("span.text-muted-foreground")).toBeNull();
    fireEvent.click(options[0]!);
    await waitFor(() => expect(screen.getByRole("combobox").textContent).toContain("First one the first"));
    fireEvent.click(continueButton());
    expect(onAction).toHaveBeenCalledTimes(1);
    const action = onAction.mock.calls[0]![0] as Renderer.A2UiSurfaceAction;
    expect(action).toEqual({ name: FORM_SUBMIT_EVENT, context: { [FORM_NAMES_KEY]: ["picked"] }, fields: { [formValuePath(0)]: "first" } });
    expect(answerOf(action)).toEqual({ picked: "first" });
  });

  it("draws the empty text without an option, and answers no pick", async () => {
    const { onAction } = await draw(compiled({ ...PROPS, options: [] }));
    expect(screen.queryByRole("combobox")).toBeNull();
    expect(screen.getByText("None yet.")).toBeTruthy();
    cleanup();
    const drawn = await draw(compiled({ label: "Which value?", options: [] }));
    expect(onAction).not.toHaveBeenCalled();
    expect(screen.getByText("Nothing to pick from yet.")).toBeTruthy();
    fireEvent.click(continueButton());
    const action = drawn.onAction.mock.calls[0]![0] as Renderer.A2UiSurfaceAction;
    expect(action.fields).toEqual({ [formValuePath(0)]: "" });
    expect(answerOf(action)).toEqual({});
  });

  it("holds the Continue while its value is none of the given options", async () => {
    // The step's own surface, with its data model's value changed after it was compiled.
    const messages = structuredClone(compiled(PROPS)) as Any[];
    const model = messages[2]!.updateDataModel.value as Any;
    model.values = ["third"];
    expect(readA2UiSurface(framesOf(messages)).ok).toBe(true);
    const { onAction } = await draw(messages);
    expect(continueButton().disabled).toBe(true);
    fireEvent.click(continueButton());
    expect(onAction).not.toHaveBeenCalled();
  });

  it("drawn on its own with properties its schema refuses, it draws nothing", async () => {
    const renderer = await load();
    const refused: Any[] = [{ ...PROPS, required: true }, { ...PROPS, options: [{ value: "first" }] }, { label: "Which value?" }];
    for (const props of refused) {
      const view = render(createElement(renderer.labelledValuePick, { props, value: "", onValueChange: () => {}, disabled: false, elementId: "v" }));
      expect(view.container.innerHTML, JSON.stringify(props).slice(0, 80)).toBe("");
      view.unmount();
    }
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
