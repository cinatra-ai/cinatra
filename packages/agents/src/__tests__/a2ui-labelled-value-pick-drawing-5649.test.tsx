// @vitest-environment jsdom
//
// The drawing of the host's custom component LabelledValuePick (cinatra#5649,
// step 7): it is in the renderer's map of custom drawings; it draws the
// options it is given in the design system's Select (one closed control that
// opens a list), each option one line of its label and its description; the
// person's pick (the option's value) goes back in the pressed action's fields;
// without an option it draws the empty text, and a required pick then cannot
// be answered; and its module imports no module that fetches data, reads host
// context or calls a server action.
//
// red-first-expect: the renderer draws LabelledValuePick
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { createElement, type ComponentType } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { COMPONENT_STEP_VALUE_PATH } from "@cinatra-ai/agent-ui-protocol/choice-translator";
import { translateComponentStepToA2Ui } from "@cinatra-ai/agent-ui-protocol/surface-reader";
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

async function load(): Promise<typeof Renderer> {
  const rendererPath = "../a2ui-surface-renderer";
  const renderer = (await import(/* @vite-ignore */ rendererPath).catch(() => ({}))) as Partial<typeof Renderer>;
  expect(typeof (renderer.A2UI_SURFACE_CUSTOM_DRAWERS as Record<string, unknown> | undefined)?.LabelledValuePick, "the renderer draws LabelledValuePick").toBe("function");
  return renderer as typeof Renderer;
}

type Any = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any
const SID = "run-5649-w:gate";
const OPTIONS = [
  { value: "first", label: "First one", description: "the first" },
  { value: "second", label: "Second one" },
];
const PROPS = { label: "Which value?", description: "Pick one.", placeholder: "Pick a value", required: true, emptyText: "None yet.", options: OPTIONS };
const ONE_TEXT = { type: "object", properties: { picked: { type: "string", title: "Picked" } }, required: ["picked"] };
const framesOf = (messages: unknown[]) => (messages as Any[]).map((message) => ({ kind: Object.keys(message).find((k) => k !== "version"), surfaceId: SID, message }));

async function drawStep(props: Any) {
  const renderer = await load();
  const messages = translateComponentStepToA2Ui(SID, { name: "LabelledValuePick", props }, ONE_TEXT);
  expect(messages).not.toBeNull();
  const onAction = vi.fn();
  const Component: ComponentType<Renderer.A2UiSurfaceRendererProps> = renderer.A2UiSurfaceRenderer;
  const view = render(createElement(Component, { frames: framesOf(messages!), onAction, disabled: false }));
  return { onAction, container: view.container };
}

describe("the product's drawing of LabelledValuePick", () => {
  it("is a custom drawing of the product, and every declared component has a drawing", async () => {
    const renderer = await load();
    expect(Object.keys(renderer.A2UI_SURFACE_CUSTOM_DRAWERS)).toContain("LabelledValuePick");
    expect(renderer.a2uiCustomDrawingGaps()).toEqual({ undrawn: [], undeclared: [] });
  });

  it("draws the options it is given in one Select, each one line, and sends the picked value", async () => {
    const { container, onAction } = await drawStep(PROPS);
    expect(container.querySelector("[data-a2ui-surface]")?.getAttribute("data-a2ui-surface")).toBe("drawn");
    expect(container.textContent).toContain("Which value? *");
    expect(container.textContent).toContain("Pick one.");
    // One closed control, labelled by the step's label, showing the placeholder; no option is drawn until it opens.
    const trigger = screen.getByRole("combobox", { name: /Which value\?/ });
    expect(screen.getAllByRole("combobox")).toHaveLength(1);
    expect(trigger.textContent).toContain("Pick a value");
    expect(document.querySelectorAll('[role="option"]')).toHaveLength(0);
    // A required pick that is not made holds the Continue.
    expect((screen.getByRole("button", { name: "Continue" }) as HTMLButtonElement).disabled).toBe(true);
    fireEvent.pointerDown(trigger, { button: 0, ctrlKey: false, pointerType: "mouse" });
    await waitFor(() => expect(document.querySelectorAll('[role="option"]').length).toBe(2));
    expect(screen.getAllByRole("listbox")).toHaveLength(1);
    const options = Array.from(document.querySelectorAll('[role="option"]'));
    // Each option is one line: the label, then the description after a space in the muted ink.
    expect(options.map((o) => o.textContent)).toEqual(["First one the first", "Second one"]);
    const muted = options[0]!.querySelector("span.text-muted-foreground");
    expect(muted?.textContent).toBe(" the first");
    expect(options[1]!.querySelector("span.text-muted-foreground")).toBeNull();
    fireEvent.click(options[0]!);
    await waitFor(() => expect(screen.getByRole("combobox").textContent).toContain("First one the first"));
    fireEvent.click(screen.getByRole("button", { name: "Continue" }));
    expect(onAction).toHaveBeenCalledTimes(1);
    expect(onAction.mock.calls[0]![0]).toEqual({ name: "submit", context: {}, fields: { [COMPONENT_STEP_VALUE_PATH]: "first" } });
  });

  it("draws the empty text without an option; a required pick then cannot be answered, an optional one can", async () => {
    await drawStep({ ...PROPS, options: [] });
    expect(screen.queryByRole("combobox")).toBeNull();
    expect(screen.getByText("None yet.")).toBeTruthy();
    expect((screen.getByRole("button", { name: "Continue" }) as HTMLButtonElement).disabled).toBe(true);
    cleanup();
    const { onAction } = await drawStep({ label: "Which value?", options: [] });
    expect(screen.getByText("Nothing to pick from yet.")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Continue" }));
    expect(onAction.mock.calls[0]![0]).toEqual({ name: "submit", context: {}, fields: { [COMPONENT_STEP_VALUE_PATH]: "" } });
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
