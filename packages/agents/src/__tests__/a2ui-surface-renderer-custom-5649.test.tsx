// @vitest-environment jsdom
//
// The renderer and a custom component of the host's catalogue (cinatra#5649):
// a custom component is drawn only by the drawing the renderer's one map of
// drawings holds under its name; a surface that names a declared component
// with no drawing is drawn as the line for a view that cannot be drawn; the
// component's value goes back through the pressed button's action, and the
// component step's answer reader puts it under the step's one field; a
// surface disabled after it was drawn takes no value from the component. The
// step is the one the host reads from a gate (readSchemaFieldGateComponentStep).
//
// The product declares no custom component and its map holds no custom
// drawing. So the cases that draw one load a copy of the reader and the
// renderer with a no-op Object.freeze, and add a made-up component to that
// copy's catalogue and a made-up drawing to that copy's map. Made-up names only.
//
// red-first-expect: expected undefined to be type of 'function'
// red-first-pin: the product's map of drawings has exactly the names of the catalogue
import { createElement } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { z } from "zod";
import type * as Reader from "@cinatra-ai/agent-ui-protocol/surface-reader";
import type * as Translator from "@cinatra-ai/agent-ui-protocol/choice-translator";
import type * as Renderer from "../a2ui-surface-renderer";
import type * as GateSubmit from "../hitl-gate-submit";

afterEach(cleanup);

type Any = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any
const SID = "run-9:gate";
const PLINTHS = [
  { id: "p-1", title: "Amber plinth" },
  { id: "p-2", title: "Slate plinth" },
];
const DECLARATION = { name: "ZorbelPick", props: { heading: "Pick a plinth", plinths: PLINTHS } };
const ONE_TEXT = { type: "object", properties: { plinth: { type: "string", title: "Plinth" } } };

const ZORBEL_PICK = {
  properties: z.strictObject({
    heading: z.string().max(80),
    plinths: z.array(z.strictObject({ id: z.string().min(1).max(40), title: z.string().max(80) })).max(20),
  }),
  kind: "text" as const,
  value: z.string().max(40),
};

// A made-up component whose value schema is wider than its kind and the
// field's: it takes a text of any length, a number, a yes or no, and null.
const WIDE_NOTE = {
  properties: z.strictObject({ heading: z.string().max(80) }),
  kind: "text" as const,
  value: z.union([z.string(), z.number(), z.boolean(), z.null()]),
};

/** The made-up wide drawing: one button per value it gives, of its kind or not. */
const WIDE_GIVES: [string, unknown][] = [
  ["A text", "abc"],
  ["The empty text", ""],
  ["Seven", 7],
  ["Zero", 0],
  ["Yes", true],
  ["Nothing", null],
  ["Over the bound", "x".repeat(2001)],
];
function WideNoteDrawing({ props, onValueChange, disabled, elementId }: Renderer.A2UiCustomDrawingProps) {
  return createElement(
    "div",
    { id: elementId, role: "group", "aria-label": String(props.heading) },
    ...WIDE_GIVES.map(([label, value]) => createElement("button", { key: label, type: "button", disabled, onClick: () => onValueChange(value as never) }, label)),
  );
}

/** The step the host reads from a gate of one optional text that names the made-up pick. */
async function stepOf(): Promise<Translator.ComponentStep> {
  const gatePath = "../hitl-gate-submit";
  const g = (await import(/* @vite-ignore */ gatePath).catch(() => ({}))) as Partial<typeof GateSubmit>;
  expect(g.readSchemaFieldGateComponentStep).toBeTypeOf("function");
  const step = g.readSchemaFieldGateComponentStep!({ schema: ONE_TEXT, values: {}, reviewTaskId: "wayflow-gate-1", component: DECLARATION });
  expect(step, "the host reads a component step").not.toBeNull();
  return step!;
}

/**
 * The made-up drawing: the heading, one button per row it was given, and one
 * button that gives a value the value schema refuses; it reads nothing else.
 */
function ZorbelPickDrawing({ props, value, onValueChange, disabled, elementId }: Renderer.A2UiCustomDrawingProps) {
  const rows = props.plinths as { id: string; title: string }[];
  return createElement(
    "div",
    { id: elementId, role: "group", "aria-label": String(props.heading), "data-made-up": "zorbel-pick" },
    ...rows.map((row) =>
      createElement("button", { key: row.id, type: "button", disabled, "aria-pressed": value === row.id, onClick: () => onValueChange(row.id) }, row.title),
    ),
    createElement("button", { key: "overlong", type: "button", disabled, onClick: () => onValueChange("z".repeat(41)) }, "Overlong"),
    // A typed id: a disabled input still reports a change event, so the renderer must ignore it.
    createElement("input", { key: "typed", type: "text", "aria-label": "Plinth id", disabled, value: String(value), onChange: (e: { target: { value: string } }) => onValueChange(e.target.value) }),
  );
}

const framesOf = (messages: unknown[]) => (messages as Any[]).map((message) => ({ kind: Object.keys(message).find((k) => k !== "version"), surfaceId: SID, message }));

/**
 * A copy of the reader and the renderer whose catalogue declares the made-up
 * component, and whose map holds its drawing when `drawn`. Loaded with a no-op
 * Object.freeze, so the copy's catalogue and map can be added to; the product's
 * modules are not touched.
 */
async function loadCopy(drawn: boolean): Promise<{ reader: typeof Reader; renderer: typeof Renderer; translator: typeof Translator }> {
  const readerPath = "@cinatra-ai/agent-ui-protocol/surface-reader";
  const translatorPath = "@cinatra-ai/agent-ui-protocol/choice-translator";
  const rendererPath = "../a2ui-surface-renderer";
  vi.resetModules();
  const freeze = vi.spyOn(Object, "freeze").mockImplementation(((o: unknown) => o) as typeof Object.freeze);
  let reader: Partial<typeof Reader>;
  let renderer: Partial<typeof Renderer>;
  let translator: Partial<typeof Translator>;
  try {
    reader = (await import(/* @vite-ignore */ readerPath).catch(() => ({}))) as Partial<typeof Reader>;
    translator = (await import(/* @vite-ignore */ translatorPath).catch(() => ({}))) as Partial<typeof Translator>;
    renderer = (await import(/* @vite-ignore */ rendererPath).catch(() => ({}))) as Partial<typeof Renderer>;
  } finally {
    freeze.mockRestore();
  }
  expect(reader.translateComponentStepToA2Ui).toBeTypeOf("function");
  (reader.A2UI_SURFACE_CATALOGUE!.custom as Any).ZorbelPick = ZORBEL_PICK;
  (reader.A2UI_SURFACE_CATALOGUE!.custom as Any).WideNote = WIDE_NOTE;
  if (drawn) (renderer.A2UI_SURFACE_DRAWERS as Any).ZorbelPick = ZorbelPickDrawing;
  if (drawn) (renderer.A2UI_SURFACE_DRAWERS as Any).WideNote = WideNoteDrawing;
  return { reader: reader as typeof Reader, renderer: renderer as typeof Renderer, translator: translator as typeof Translator };
}

async function drawStep(drawn: boolean) {
  const { reader, renderer, translator } = await loadCopy(drawn);
  const step = await stepOf();
  const messages = reader.translateComponentStepToA2Ui(SID, step);
  expect(messages).not.toBeNull();
  const onAction = vi.fn();
  const frames = framesOf(messages!);
  const view = render(createElement(renderer.A2UiSurfaceRenderer, { frames, onAction, disabled: false }));
  // The same frames drawn again, the surface disabled or enabled, as the run panel does once a step is sent.
  const setDisabled = (disabled: boolean) => view.rerender(createElement(renderer.A2UiSurfaceRenderer, { frames, onAction, disabled }));
  return { onAction, container: view.container, translator, reader, step, setDisabled };
}

describe("the product's map of drawings", () => {
  it("the product's map of drawings has exactly the names of the catalogue, and the catalogue declares no custom component", async () => {
    vi.resetModules();
    const readerPath = "@cinatra-ai/agent-ui-protocol/surface-reader";
    const rendererPath = "../a2ui-surface-renderer";
    const reader = (await import(/* @vite-ignore */ readerPath)) as typeof Reader;
    const renderer = (await import(/* @vite-ignore */ rendererPath)) as typeof Renderer;
    expect(Object.keys(reader.A2UI_SURFACE_CATALOGUE.custom)).toEqual([]);
    expect(Object.keys(renderer.A2UI_SURFACE_DRAWERS).sort()).toEqual([...reader.A2UI_SURFACE_CATALOGUE_COMPONENTS].sort());
    expect(Object.isFrozen(renderer.A2UI_SURFACE_DRAWERS)).toBe(true);
  });
});

describe("the renderer draws a custom component only by its drawing in the one map", () => {
  it("draws the made-up component from its properties, with the submit button", async () => {
    const { container } = await drawStep(true);
    expect(container.querySelector("[data-a2ui-surface]")?.getAttribute("data-a2ui-surface")).toBe("drawn");
    const group = screen.getByRole("group", { name: "Pick a plinth" });
    expect(group.getAttribute("data-made-up")).toBe("zorbel-pick");
    expect(screen.getByRole("button", { name: "Amber plinth" }).getAttribute("aria-pressed")).toBe("false");
    expect(screen.getByRole("button", { name: "Slate plinth" })).toBeDefined();
    expect(screen.getByRole("button", { name: "Continue" })).toBeDefined();
  });

  it("draws a surface whose declared custom component has no drawing as the line for a view that cannot be drawn", async () => {
    const { container, onAction } = await drawStep(false);
    expect(container.textContent).toBe("This view could not be rendered");
    expect(container.querySelector("[data-a2ui-surface]")?.getAttribute("data-a2ui-surface")).toBe("unavailable");
    expect(container.querySelector("[data-made-up]")).toBeNull();
    expect(onAction).not.toHaveBeenCalled();
  });

  it("does not draw a custom component the product's catalogue does not declare", async () => {
    vi.resetModules();
    const readerPath = "@cinatra-ai/agent-ui-protocol/surface-reader";
    const rendererPath = "../a2ui-surface-renderer";
    const reader = (await import(/* @vite-ignore */ readerPath)) as Partial<typeof Reader>;
    const renderer = (await import(/* @vite-ignore */ rendererPath)) as typeof Renderer;
    expect(reader.translateComponentStepToA2Ui).toBeTypeOf("function");
    const catalogue = { ...reader.A2UI_SURFACE_CATALOGUE!, custom: { ZorbelPick: ZORBEL_PICK } };
    const messages = reader.translateComponentStepToA2Ui!(SID, await stepOf(), catalogue);
    expect(messages, "the made-up catalogue builds the surface").not.toBeNull();
    const { container } = render(createElement(renderer.A2UiSurfaceRenderer, { frames: framesOf(messages!), onAction: vi.fn(), disabled: false }));
    expect(container.textContent).toBe("This view could not be rendered");
  });

  it("sends the component's value back in the action's fields, and the component step's answer reader reads it", async () => {
    const { onAction, translator, reader, step } = await drawStep(true);
    fireEvent.click(screen.getByRole("button", { name: "Slate plinth" }));
    expect(screen.getByRole("button", { name: "Slate plinth" }).getAttribute("aria-pressed")).toBe("true");
    fireEvent.click(screen.getByRole("button", { name: "Continue" }));
    expect(onAction).toHaveBeenCalledTimes(1);
    const action = onAction.mock.calls[0]![0] as Renderer.A2UiSurfaceAction;
    expect(action).toEqual({ name: translator.FORM_SUBMIT_EVENT, context: { [translator.FORM_NAMES_KEY]: ["plinth"] }, fields: { [translator.formValuePath(0)]: "p-2" } });
    const resolved = {
      name: action.name,
      context: Object.entries(action.context).map(([key, value]) => ({ key, value })),
      fields: Object.entries(action.fields ?? {}).map(([path, value]) => ({ path, value })),
    };
    expect(reader.readComponentStepAnswer(step, resolved)).toEqual({ ok: true, answer: { plinth: "p-2" } });
  });

  it("a surface disabled after it was drawn takes no value from a custom component, and the answer is unchanged", async () => {
    const { onAction, translator, setDisabled } = await drawStep(true);
    fireEvent.click(screen.getByRole("button", { name: "Amber plinth" }));
    setDisabled(true);
    fireEvent.change(screen.getByRole("textbox", { name: "Plinth id" }), { target: { value: "p-2" } });
    setDisabled(false);
    expect(screen.getByRole("button", { name: "Slate plinth" }).getAttribute("aria-pressed"), "a disabled surface takes no value").toBe("false");
    expect(screen.getByRole("button", { name: "Amber plinth" }).getAttribute("aria-pressed")).toBe("true");
    fireEvent.click(screen.getByRole("button", { name: "Continue" }));
    expect(onAction).toHaveBeenCalledWith({ name: translator.FORM_SUBMIT_EVENT, context: { [translator.FORM_NAMES_KEY]: ["plinth"] }, fields: { [translator.formValuePath(0)]: "p-1" } });
  });

  it("holds the submit while the component's value is one its value schema refuses", async () => {
    const { onAction } = await drawStep(true);
    const submit = screen.getByRole("button", { name: "Continue" }) as HTMLButtonElement;
    expect(submit.disabled).toBe(false);
    // The made-up value schema takes at most 40 characters.
    fireEvent.click(screen.getByRole("button", { name: "Overlong" }));
    expect(submit.disabled).toBe(true);
    fireEvent.click(submit);
    expect(onAction).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "Amber plinth" }));
    expect(submit.disabled).toBe(false);
  });

  it("under the host's control floor draws no send of its own, and the host's one Continue is held by and sends the component's value", async () => {
    const { reader, renderer, translator } = await loadCopy(true);
    const messages = reader.translateComponentStepToA2Ui(SID, await stepOf());
    expect(messages).not.toBeNull();
    const onAction = vi.fn();
    const floor: Renderer.A2UiSurfaceRendererProps["floor"] = ({ held, press }) =>
      createElement("button", { type: "button", disabled: held, onClick: press, "data-host-floor": "" }, "Continue");
    const { container } = render(createElement(renderer.A2UiSurfaceRenderer, { frames: framesOf(messages!), onAction, disabled: false, floor }));
    const sends = screen.getAllByRole("button", { name: "Continue" }) as HTMLButtonElement[];
    expect(sends).toHaveLength(1);
    expect(sends[0]!.hasAttribute("data-host-floor")).toBe(true);
    // The host's floor stands below the component.
    const group = container.querySelector('[data-made-up="zorbel-pick"]')!;
    expect(group.compareDocumentPosition(sends[0]!) & Node.DOCUMENT_POSITION_FOLLOWING).not.toBe(0);
    fireEvent.click(screen.getByRole("button", { name: "Overlong" }));
    expect(sends[0]!.disabled).toBe(true);
    fireEvent.click(sends[0]!);
    expect(onAction).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "Slate plinth" }));
    expect(sends[0]!.disabled).toBe(false);
    fireEvent.click(sends[0]!);
    expect(onAction).toHaveBeenCalledTimes(1);
    expect(onAction).toHaveBeenCalledWith({ name: translator.FORM_SUBMIT_EVENT, context: { [translator.FORM_NAMES_KEY]: ["plinth"] }, fields: { [translator.formValuePath(0)]: "p-2" } });
  });

  it("holds the submit exactly while the answer reader would refuse the value, for a component whose schema is wider than the field", async () => {
    const { reader, renderer, translator } = await loadCopy(true);
    const gatePath = "../hitl-gate-submit";
    const g = (await import(/* @vite-ignore */ gatePath)) as typeof GateSubmit;
    const step = g.readSchemaFieldGateComponentStep({ schema: ONE_TEXT, values: {}, reviewTaskId: "wayflow-gate-1", component: { name: "WideNote", props: { heading: "Write a note" } } });
    expect(step, "the host reads a component step").not.toBeNull();
    const messages = reader.translateComponentStepToA2Ui(SID, step!);
    expect(messages).not.toBeNull();
    const read = reader.readA2UiSurface(framesOf(messages!));
    if (!read.ok) throw new Error(read.reason);
    const onAction = vi.fn();
    render(createElement(renderer.A2UiSurfaceRenderer, { frames: framesOf(messages!), onAction, disabled: false }));
    const submit = screen.getByRole("button", { name: "Continue" }) as HTMLButtonElement;
    const answerable: string[] = [];
    for (const [label, value] of WIDE_GIVES) {
      fireEvent.click(screen.getByRole("button", { name: label }));
      const action = reader.resolveA2UiAction(read.model, reader.A2UI_COMPONENT_STEP_SUBMIT_ID, [], [{ path: translator.formValuePath(0), value }]);
      const answered = action.ok && reader.readComponentStepAnswer(step!, action).ok;
      if (answered) answerable.push(label);
      expect({ value: label, held: submit.disabled }).toEqual({ value: label, held: !answered });
      onAction.mockClear();
      fireEvent.click(submit);
      expect(onAction.mock.calls.length, `${label}: a press sends only an answerable value`).toBe(answered ? 1 : 0);
    }
    // Only the texts of the field's kind within the reader's bound are answered.
    expect(answerable).toEqual(["A text", "The empty text"]);
  });
});
