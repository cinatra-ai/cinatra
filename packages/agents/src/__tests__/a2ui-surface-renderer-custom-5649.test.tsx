// @vitest-environment jsdom
//
// The renderer and a custom component of the host's catalogue (cinatra#5649):
// a custom component is drawn only by the drawing the renderer's map holds for
// its name; the catalogue's custom part and that map hold the same names; a
// declared name without a drawing is reported and its surface is not drawn;
// the component's value goes back through the pressed button's action, and the
// answer is the one the server's check of a form step accepts.
//
// The product declares no custom component, so the cases hand the compiler
// and the renderer a made-up catalogue and a made-up drawing as parameters,
// the way they take the product's. Made-up names only.
//
// red-first-expect: expected undefined to be type of 'function'
// red-first-pin: the product's map of drawings has exactly the names of the catalogue's default part
import { createElement, type ComponentType } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { z } from "zod";
import type * as Reader from "@cinatra-ai/agent-ui-protocol/surface-reader";
import type * as Translator from "@cinatra-ai/agent-ui-protocol/choice-translator";
import type * as Renderer from "../a2ui-surface-renderer";
import type * as Submit from "../hitl-gate-submit";

afterEach(cleanup);

// Loaded inside the tests so that this file still loads where an export does
// not exist yet; each test then fails by its assertion.
async function load(): Promise<{ reader: typeof Reader; translator: typeof Translator; renderer: typeof Renderer; submit: typeof Submit }> {
  const readerPath = "@cinatra-ai/agent-ui-protocol/surface-reader";
  const translatorPath = "@cinatra-ai/agent-ui-protocol/choice-translator";
  const rendererPath = "../a2ui-surface-renderer";
  const submitPath = "../hitl-gate-submit";
  const reader = (await import(/* @vite-ignore */ readerPath).catch(() => ({}))) as Partial<typeof Reader>;
  const translator = (await import(/* @vite-ignore */ translatorPath).catch(() => ({}))) as Partial<typeof Translator>;
  const renderer = (await import(/* @vite-ignore */ rendererPath).catch(() => ({}))) as Partial<typeof Renderer>;
  const submit = (await import(/* @vite-ignore */ submitPath).catch(() => ({}))) as Partial<typeof Submit>;
  expect(renderer.a2uiCustomDrawingGaps).toBeTypeOf("function");
  expect(reader.translateComponentStepToA2Ui).toBeTypeOf("function");
  expect(translator.readComponentStepAnswer).toBeTypeOf("function");
  return { reader: reader as typeof Reader, translator: translator as typeof Translator, renderer: renderer as typeof Renderer, submit: submit as typeof Submit };
}

type Any = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any
const SID = "run-9:gate";
const PLINTHS = [
  { id: "p-1", title: "Amber plinth" },
  { id: "p-2", title: "Slate plinth" },
];
const DECLARATION = { name: "ZorbelPick", props: { heading: "Pick a plinth", plinths: PLINTHS } };
const ONE_TEXT = { type: "object", properties: { plinth: { type: "string", title: "Plinth", maxLength: 40 } }, required: ["plinth"] };

/** A made-up catalogue: the product's, with one made-up custom component. */
function madeUp(reader: typeof Reader): Reader.A2UiSurfaceCatalogue {
  return Object.freeze({
    ...reader.A2UI_SURFACE_CATALOGUE,
    custom: Object.freeze({
      ZorbelPick: {
        properties: z.strictObject({
          heading: z.string().max(80),
          plinths: z.array(z.strictObject({ id: z.string().min(1).max(40), title: z.string().max(80) })).max(20),
        }),
        value: z.string().max(40),
        empty: "",
      },
    }),
  });
}

/** The made-up drawing: the heading, and one button per row it was given; it reads nothing else. */
function ZorbelPickDrawing({ props, value, onValueChange, disabled, elementId }: Renderer.A2UiCustomDrawingProps) {
  const rows = props.plinths as { id: string; title: string }[];
  return createElement(
    "div",
    { id: elementId, role: "group", "aria-label": String(props.heading), "data-made-up": "zorbel-pick" },
    rows.map((row) =>
      createElement("button", { key: row.id, type: "button", disabled, "aria-pressed": value === row.id, onClick: () => onValueChange(row.id) }, row.title),
    ),
  );
}
const DRAWERS = Object.freeze({ ZorbelPick: ZorbelPickDrawing });

const framesOf = (messages: unknown[]) => (messages as Any[]).map((message) => ({ kind: Object.keys(message).find((k) => k !== "version"), surfaceId: SID, message }));

async function drawStep(drawers: Readonly<Record<string, Renderer.A2UiCustomDrawing>> | undefined, withCatalogue = true) {
  const { reader, renderer } = await load();
  const catalogue = madeUp(reader);
  const messages = reader.translateComponentStepToA2Ui(SID, DECLARATION, ONE_TEXT, catalogue);
  expect(messages).not.toBeNull();
  const onAction = vi.fn();
  const Component: ComponentType<Renderer.A2UiSurfaceRendererProps> = renderer.A2UiSurfaceRenderer;
  const view = render(
    createElement(Component, { frames: framesOf(messages!), onAction, disabled: false, ...(withCatalogue ? { catalogue } : {}), ...(drawers ? { customDrawers: drawers } : {}) }),
  );
  return { onAction, container: view.container };
}

describe("the catalogue's custom part and the renderer's custom drawings", () => {
  it("the product's map of drawings has exactly the names of the catalogue's default part", async () => {
    const readerPath = "@cinatra-ai/agent-ui-protocol/surface-reader";
    const rendererPath = "../a2ui-surface-renderer";
    const reader = (await import(/* @vite-ignore */ readerPath)) as typeof Reader;
    const renderer = (await import(/* @vite-ignore */ rendererPath)) as typeof Renderer;
    expect(Object.keys(renderer.A2UI_SURFACE_DRAWERS).sort()).toEqual(Object.keys(reader.A2UI_SURFACE_CATALOGUE.default).sort());
  });

  it("the product's map of custom drawings has exactly the names of the catalogue's custom part, and is frozen", async () => {
    const { reader, renderer } = await load();
    expect(renderer.A2UI_SURFACE_CUSTOM_DRAWERS).toBeDefined();
    expect(Object.keys(renderer.A2UI_SURFACE_CUSTOM_DRAWERS).sort()).toEqual(Object.keys(reader.A2UI_SURFACE_CATALOGUE.custom).sort());
    expect(renderer.a2uiCustomDrawingGaps()).toEqual({ undrawn: [], undeclared: [] });
    for (const name of Object.keys(reader.A2UI_SURFACE_CATALOGUE.custom)) expect(typeof (renderer.A2UI_SURFACE_CUSTOM_DRAWERS as Any)[name], name).toBe("function");
    expect(Object.isFrozen(renderer.A2UI_SURFACE_CUSTOM_DRAWERS)).toBe(true);
    expect(() => {
      (renderer.A2UI_SURFACE_CUSTOM_DRAWERS as Any).ZorbelPick = ZorbelPickDrawing;
    }).toThrow(TypeError);
    expect(Object.keys(renderer.A2UI_SURFACE_CUSTOM_DRAWERS)).toEqual(["LinkSuggestionText", "SearchableRowPick", "LabelledValuePick"]);
  });

  it("a declared name without a drawing is reported, and so is a drawing of no declared name", async () => {
    const { reader, renderer } = await load();
    const catalogue = madeUp(reader);
    expect(renderer.a2uiCustomDrawingGaps(catalogue, DRAWERS)).toEqual({ undrawn: [], undeclared: [] });
    // The equality the product's test above asserts fails for a declared name that has no drawing.
    expect(renderer.a2uiCustomDrawingGaps(catalogue, {})).toEqual({ undrawn: ["ZorbelPick"], undeclared: [] });
    expect(renderer.a2uiCustomDrawingGaps(catalogue)).toEqual({ undrawn: ["ZorbelPick"], undeclared: ["LinkSuggestionText", "SearchableRowPick", "LabelledValuePick"] });
    expect(renderer.a2uiCustomDrawingGaps(catalogue, { ZorbelPick: "not a drawing" })).toEqual({ undrawn: ["ZorbelPick"], undeclared: [] });
    expect(renderer.a2uiCustomDrawingGaps(catalogue, { ...DRAWERS, QuillSwitch: ZorbelPickDrawing })).toEqual({ undrawn: [], undeclared: ["QuillSwitch"] });
  });
});

describe("the renderer draws a custom component only by its drawing", () => {
  it("draws the made-up component from its properties, with the submit button", async () => {
    const { container } = await drawStep(DRAWERS);
    expect(container.querySelector("[data-a2ui-surface]")?.getAttribute("data-a2ui-surface")).toBe("drawn");
    const group = screen.getByRole("group", { name: "Pick a plinth" });
    expect(group.getAttribute("data-made-up")).toBe("zorbel-pick");
    expect(screen.getByRole("button", { name: "Amber plinth" }).getAttribute("aria-pressed")).toBe("false");
    expect(screen.getByRole("button", { name: "Slate plinth" })).toBeDefined();
    expect(screen.getByRole("button", { name: "Continue" })).toBeDefined();
  });

  it("does not draw a surface whose custom component has no drawing", async () => {
    // Declared in the catalogue handed over, but the map of drawings (the product's, which is empty) holds none for it.
    const { container, onAction } = await drawStep(undefined);
    expect(container.textContent).toBe("This view could not be rendered");
    expect(container.querySelector("[data-made-up]")).toBeNull();
    expect(onAction).not.toHaveBeenCalled();
  });

  it("does not draw a custom component the catalogue does not declare, whatever drawing is handed over", async () => {
    // The product's catalogue declares no ZorbelPick: the reader refuses the surface.
    const { container } = await drawStep(DRAWERS, false);
    expect(container.textContent).toBe("This view could not be rendered");
    expect(container.querySelector("[data-made-up]")).toBeNull();
  });

  it("sends the component's value back in the action's fields, and the answer passes the server's check of the step", async () => {
    const { translator, submit } = await load();
    const { onAction } = await drawStep(DRAWERS);
    fireEvent.click(screen.getByRole("button", { name: "Slate plinth" }));
    expect(screen.getByRole("button", { name: "Slate plinth" }).getAttribute("aria-pressed")).toBe("true");
    fireEvent.click(screen.getByRole("button", { name: "Continue" }));
    expect(onAction).toHaveBeenCalledTimes(1);
    const action = onAction.mock.calls[0]![0] as Renderer.A2UiSurfaceAction;
    expect(action).toEqual({ name: "submit", context: {}, fields: { [translator.COMPONENT_STEP_VALUE_PATH]: "p-2" } });
    // The answer is of the step schema's shape, and goes the way the form's answer goes.
    const answer = translator.readComponentStepAnswer(ONE_TEXT, action);
    expect(answer).toEqual({ plinth: "p-2" });
    const payload = submit.buildSchemaFieldGatePayload({ schema: ONE_TEXT, next: answer!, now: "2026-12-11T00:00:00.000Z" });
    expect(payload).toMatchObject({ userResponse: "p-2", userResponseFieldName: "plinth" });
    expect(submit.formGateAnswerProblem(ONE_TEXT, payload)).toBeNull();
    // The server refuses a malformed answer of the same step, whichever screen sent it.
    expect(submit.formGateAnswerProblem(ONE_TEXT, { plinth: 7 })).toBe('the answer to "Plinth" is not a text');
    expect(submit.formGateAnswerProblem(ONE_TEXT, { plinth: "z".repeat(41) })).toBe('the answer to "Plinth" has a length out of its range');
    expect(submit.formGateAnswerProblem(ONE_TEXT, {})).toBe('the answer to "Plinth" is missing');
    expect(submit.formGateAnswerProblem(ONE_TEXT, { plinth: "p-2", userResponse: "another text" })).toBe("the answer is not of the shape the step asks for");
  });
});
