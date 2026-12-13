// The road of a custom component of the host's catalogue (cinatra#5649): a
// custom component is declared in the catalogue's custom part with a strict
// property schema, a value schema and an empty value; the reader accepts a
// surface that names a declared one with properties its schema accepts and
// refuses any other; a step names one in its metadata and compiles to a
// surface of that component and a submit button, or to no surface; its value
// comes back in the action's fields and answers the step's one property.
//
// The product declares no custom component, so every case hands the reader and
// the compiler a made-up catalogue as a parameter, the way they take the
// product's. Made-up names only.
//
// red-first-expect: expected undefined to be type of 'function'
// red-first-pin: the product declares no custom component
import { describe, expect, it } from "vitest";
import { z } from "zod";
import { A2UI_ENVELOPE_VERSION } from "../a2ui-messages";
import { A2UI_DEFAULT_CATALOG_ID } from "../a2ui-translator";
import type * as Reader from "../a2ui-surface-reader";
import type * as Translator from "../a2ui-choice-translator";

// Loaded inside the tests so that this file still loads where an export does
// not exist yet; each test then fails by its assertion.
async function load(): Promise<{ r: typeof Reader; t: typeof Translator }> {
  const readerPath = "../a2ui-surface-reader";
  const translatorPath = "../a2ui-choice-translator";
  const r = (await import(/* @vite-ignore */ readerPath).catch(() => ({}))) as Partial<typeof Reader>;
  const t = (await import(/* @vite-ignore */ translatorPath).catch(() => ({}))) as Partial<typeof Translator>;
  expect(r.translateComponentStepToA2Ui).toBeTypeOf("function");
  expect(r.customComponentOf).toBeTypeOf("function");
  expect(t.readComponentStepAnswer).toBeTypeOf("function");
  return { r: r as typeof Reader, t: t as typeof Translator };
}

type Any = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any
const SID = "run-9:gate";

/** A made-up catalogue: the product's, with a custom part of two made-up components. */
function madeUp(r: typeof Reader): Reader.A2UiSurfaceCatalogue {
  return Object.freeze({
    ...r.A2UI_SURFACE_CATALOGUE,
    custom: Object.freeze({
      // Shows rows of plinths; a person answers with the id of one, or with none yet.
      ZorbelPick: {
        properties: z.strictObject({
          heading: z.string().max(80),
          plinths: z.array(z.strictObject({ id: z.string().min(1).max(40), title: z.string().max(80) })).max(20),
        }),
        value: z.string().max(40),
        empty: "",
      },
      // Answers with a yes or no.
      QuillSwitch: { properties: z.strictObject({ caption: z.string().max(80) }), value: z.boolean(), empty: false },
    }),
  });
}

const frame = (kind: string, body: Any): Any => ({ kind, surfaceId: SID, message: { version: A2UI_ENVELOPE_VERSION, [kind]: { surfaceId: SID, ...body } } });
const PLINTHS = [
  { id: "p-1", title: "Amber plinth" },
  { id: "p-2", title: "Slate plinth" },
];
const pick = (more: Any = {}): Any => ({ id: "pick", component: "ZorbelPick", heading: "Pick a plinth", plinths: PLINTHS, value: { path: "/value" }, ...more });
const surfaceOf = (component: Any, data: Any = { value: "" }) => [
  frame("createSurface", { catalogId: A2UI_DEFAULT_CATALOG_ID }),
  frame("updateComponents", {
    components: [
      { id: "root", component: "Column", children: [component.id, "go"] },
      component,
      { id: "go", component: "Button", child: "go-label", action: { event: { name: "send", context: {} } } },
      { id: "go-label", component: "Text", text: "Send" },
    ],
  }),
  frame("updateDataModel", { path: "/", value: data }),
];
const framesOf = (messages: Any[]) => messages.map((message) => ({ kind: Object.keys(message).find((k) => k !== "version"), surfaceId: SID, message }));

const ONE_TEXT = { type: "object", properties: { plinth: { type: "string", title: "Plinth", maxLength: 40 } }, required: ["plinth"] };
const ONE_BOOLEAN = { type: "object", properties: { keep: { type: "boolean", title: "Keep the quill" } } };
const TWO = { type: "object", properties: { plinth: { type: "string" }, note: { type: "string" } } };
const DECLARATION = { name: "ZorbelPick", props: { heading: "Pick a plinth", plinths: PLINTHS } };

describe("the product's catalogue", () => {
  it("the product declares its own custom components only (cinatra#5649 step 7: LinkSuggestionText, SearchableRowPick, LabelledValuePick)", async () => {
    const readerPath = "../a2ui-surface-reader";
    const r = (await import(/* @vite-ignore */ readerPath)) as typeof Reader;
    expect(Object.keys(r.A2UI_SURFACE_CATALOGUE.custom)).toEqual(["LinkSuggestionText", "SearchableRowPick", "LabelledValuePick"]);
    expect(Object.isFrozen(r.A2UI_SURFACE_CATALOGUE.custom)).toBe(true);
  });

  it("the reader and the compiler read the product's catalogue unless they are handed another: a made-up name is refused there", async () => {
    const { r } = await load();
    expect(r.readA2UiSurface(surfaceOf(pick()))).toEqual({ ok: false, reason: "component pick is a component this stage does not read" });
    expect(r.translateComponentStepToA2Ui(SID, DECLARATION, ONE_TEXT)).toBeNull();
    // The made-up catalogue is another object: the product's is as it was.
    madeUp(r);
    expect(Object.keys(r.A2UI_SURFACE_CATALOGUE.custom)).toEqual(["LinkSuggestionText", "SearchableRowPick", "LabelledValuePick"]);
  });
});

describe("the reader and a declared custom component", () => {
  it("accepts a surface that names a declared custom component with properties its schema accepts", async () => {
    const { r } = await load();
    const read = r.readA2UiSurface(surfaceOf(pick(), { value: "p-2" }), madeUp(r));
    if (!read.ok) throw new Error(read.reason);
    const [node] = (read.model.root as Any).children;
    expect(node).toEqual({ component: "custom", id: "pick", name: "ZorbelPick", props: { heading: "Pick a plinth", plinths: PLINTHS }, valuePath: "/value", value: "p-2" });
  });

  it("refuses a name the catalogue does not declare, a default name's look-alike and a prototype key", async () => {
    const { r } = await load();
    for (const component of ["ZorbelPicker", "zorbelPick", "custom", "__proto__", "constructor", "toString"]) {
      expect(r.readA2UiSurface(surfaceOf(pick({ component })), madeUp(r)), component).toEqual({ ok: false, reason: "component pick is a component this stage does not read" });
    }
  });

  it("refuses properties the schema refuses: an unknown one, one of another type, one out of its bound, one missing", async () => {
    const { r } = await load();
    const refused = { ok: false, reason: "component pick has properties its schema refuses" };
    expect(r.readA2UiSurface(surfaceOf(pick({ lookUpBy: "plinth" })), madeUp(r))).toEqual(refused);
    expect(r.readA2UiSurface(surfaceOf(pick({ heading: 7 })), madeUp(r))).toEqual(refused);
    expect(r.readA2UiSurface(surfaceOf(pick({ heading: "z".repeat(81) })), madeUp(r))).toEqual(refused);
    expect(r.readA2UiSurface(surfaceOf(pick({ plinths: [{ id: "p-1", title: "Amber plinth", extra: true }] })), madeUp(r))).toEqual(refused);
    const missing = pick();
    delete missing.heading;
    expect(r.readA2UiSurface(surfaceOf(missing), madeUp(r))).toEqual(refused);
  });

  it("bounds the properties before the schema reads them, and refuses a prototype key", async () => {
    const { r } = await load();
    const long = r.readA2UiSurface(surfaceOf(pick({ heading: "z".repeat(r.A2UI_SURFACE_BOUNDS.textLength + 1) })), madeUp(r));
    expect(long).toEqual({ ok: false, reason: `a string of the properties of component pick is not a string of at most ${r.A2UI_SURFACE_BOUNDS.textLength} characters` });
    const proto = JSON.parse('{"id":"pick","component":"ZorbelPick","heading":"h","plinths":[],"value":{"path":"/value"},"__proto__":{"x":1}}');
    expect(r.readA2UiSurface(surfaceOf(proto), madeUp(r))).toEqual({ ok: false, reason: "component pick has a prototype key" });
  });

  it("binds the value as an input's: a binding to the data model that resolves to a value the value schema accepts", async () => {
    const { r } = await load();
    expect(r.readA2UiSurface(surfaceOf(pick({ value: "p-1" })), madeUp(r))).toEqual({ ok: false, reason: "the value of component pick is not a binding to the data model" });
    const unbound = pick();
    delete unbound.value;
    expect(r.readA2UiSurface(surfaceOf(unbound), madeUp(r))).toEqual({ ok: false, reason: "the value of component pick is not a binding to the data model" });
    expect(r.readA2UiSurface(surfaceOf(pick(), {}), madeUp(r))).toEqual({ ok: false, reason: "the value of component pick does not resolve" });
    expect(r.readA2UiSurface(surfaceOf(pick(), { value: 7 }), madeUp(r))).toEqual({ ok: false, reason: "the value of component pick is not a value its schema accepts" });
    // No input may share the place of its value.
    const shared = surfaceOf(pick());
    (shared[1].message.updateComponents.components as Any[]).push({ id: "f", component: "TextField", label: "Note", value: { path: "/value" } });
    (shared[1].message.updateComponents.components[0] as Any).children.push("f");
    expect(r.readA2UiSurface(shared, madeUp(r))).toEqual({ ok: false, reason: "two inputs share the value of component f" });
  });

  it("does not read a declaration without a schema of its properties, a schema of its value or an empty value", async () => {
    const { r } = await load();
    const whole = madeUp(r).custom.ZorbelPick!;
    for (const broken of [{ ...whole, properties: null }, { ...whole, value: undefined }, { properties: whole.properties, value: whole.value }]) {
      const catalogue = { ...r.A2UI_SURFACE_CATALOGUE, custom: { ZorbelPick: broken } } as unknown as Reader.A2UiSurfaceCatalogue;
      expect(r.customComponentOf(catalogue, "ZorbelPick")).toBeUndefined();
      expect(r.readA2UiSurface(surfaceOf(pick()), catalogue)).toEqual({ ok: false, reason: "component pick is a component this stage does not read" });
    }
    // A custom entry under a default component's name is not read: the default check reads that name.
    const shadow = { ...r.A2UI_SURFACE_CATALOGUE, custom: { Text: whole } } as unknown as Reader.A2UiSurfaceCatalogue;
    expect(r.customComponentOf(shadow, "Text")).toBeUndefined();
  });

  it("answers the component's value in the action's fields, checked by its value schema", async () => {
    const { r } = await load();
    const catalogue = madeUp(r);
    const read = r.readA2UiSurface(surfaceOf(pick()), catalogue);
    if (!read.ok) throw new Error(read.reason);
    expect(r.resolveA2UiAction(read.model, "go", [], [{ path: "/value", value: "p-2" }], catalogue)).toEqual({ ok: true, name: "send", context: [], fields: [{ path: "/value", value: "p-2" }] });
    // Not given: the data model's own value.
    expect(r.resolveA2UiAction(read.model, "go", [], [], catalogue)).toEqual({ ok: true, name: "send", context: [], fields: [{ path: "/value", value: "" }] });
    expect(r.resolveA2UiAction(read.model, "go", [], [{ path: "/value", value: { id: "p-2" } }], catalogue)).toEqual({ ok: false, reason: "a given value is not a value its schema accepts" });
    expect(r.resolveA2UiAction(read.model, "go", [], [{ path: "/value", value: "z".repeat(41) }], catalogue)).toEqual({ ok: false, reason: "a given value is not a value its schema accepts" });
    expect(r.a2uiCustomValueProblem((read.model.root as Any).children[0], 7, catalogue)).toBe("the value is not a value its schema accepts");
    expect(r.a2uiCustomValueProblem((read.model.root as Any).children[0], "p-1", catalogue)).toBeNull();
    // Read with the product's catalogue, the same model's component is not declared: nothing is answered.
    expect(r.resolveA2UiAction(read.model, "go", [], [{ path: "/value", value: "p-2" }])).toEqual({ ok: false, reason: "a given value is of a component the catalogue does not declare" });
  });
});

describe("a step that names a custom component", () => {
  it("compiles to a surface of that one component and the submit button, which the reader accepts", async () => {
    const { r, t } = await load();
    const catalogue = madeUp(r);
    const messages = r.translateComponentStepToA2Ui(SID, DECLARATION, ONE_TEXT, catalogue) as Any[] | null;
    expect(messages).not.toBeNull();
    expect(messages!.map((m) => Object.keys(m).find((k) => k !== "version"))).toEqual(["createSurface", "updateComponents", "updateDataModel"]);
    expect(messages![0].createSurface).toEqual({ surfaceId: SID, catalogId: A2UI_DEFAULT_CATALOG_ID, sendDataModel: true });
    const components = messages![1].updateComponents.components as Any[];
    expect(components.map((c) => c.component)).toEqual(["Column", "ZorbelPick", "Text", "Button"]);
    expect(components[0].children).toEqual([r.A2UI_COMPONENT_STEP_COMPONENT_ID, r.A2UI_COMPONENT_STEP_SUBMIT_ID]);
    expect(components[1]).toEqual({ id: r.A2UI_COMPONENT_STEP_COMPONENT_ID, component: "ZorbelPick", heading: "Pick a plinth", plinths: PLINTHS, value: { path: t.COMPONENT_STEP_VALUE_PATH } });
    expect(messages![2].updateDataModel.value).toEqual({ value: "" });
    const read = r.readA2UiSurface(framesOf(messages!), catalogue);
    expect(read.ok, read.ok ? "accepted" : read.reason).toBe(true);
  });

  it("compiles to no surface for a name the catalogue does not declare", async () => {
    const { r } = await load();
    const catalogue = madeUp(r);
    for (const name of ["ZorbelPicker", "Text", "Column", "custom", "__proto__", "", 7, null]) {
      expect(r.translateComponentStepToA2Ui(SID, { name, props: DECLARATION.props }, ONE_TEXT, catalogue), String(name)).toBeNull();
    }
  });

  it("compiles to no surface for properties the schema refuses, or a declaration of another form", async () => {
    const { r } = await load();
    const catalogue = madeUp(r);
    const none = (declaration: unknown) => expect(r.translateComponentStepToA2Ui(SID, declaration, ONE_TEXT, catalogue), JSON.stringify(declaration)).toBeNull();
    none({ name: "ZorbelPick", props: { ...DECLARATION.props, lookUpBy: "plinth" } });
    none({ name: "ZorbelPick", props: { heading: 7, plinths: PLINTHS } });
    none({ name: "ZorbelPick", props: { heading: "Pick a plinth" } });
    none({ name: "ZorbelPick", props: { ...DECLARATION.props, value: { path: "/elsewhere" } } });
    none({ name: "ZorbelPick", props: { ...DECLARATION.props, id: "root" } });
    none({ name: "ZorbelPick", props: [] });
    none({ name: "ZorbelPick" });
    none({ ...DECLARATION, rowsFrom: "plinths" });
    none(null);
    none("ZorbelPick");
  });

  it("compiles to no surface when the step's schema asks for no single property of the component's kind", async () => {
    const { r } = await load();
    const catalogue = madeUp(r);
    expect(r.translateComponentStepToA2Ui(SID, DECLARATION, TWO, catalogue)).toBeNull();
    expect(r.translateComponentStepToA2Ui(SID, DECLARATION, { type: "object", properties: { plinths: { type: "array" } } }, catalogue)).toBeNull();
    expect(r.translateComponentStepToA2Ui(SID, DECLARATION, undefined, catalogue)).toBeNull();
    // The pick answers with a text, the switch with a yes or no: each only a property of its kind.
    expect(r.translateComponentStepToA2Ui(SID, DECLARATION, ONE_BOOLEAN, catalogue)).toBeNull();
    const quill = { name: "QuillSwitch", props: { caption: "Keep the quill" } };
    expect(r.translateComponentStepToA2Ui(SID, quill, ONE_TEXT, catalogue)).toBeNull();
    expect(r.translateComponentStepToA2Ui(SID, quill, ONE_BOOLEAN, catalogue)).not.toBeNull();
  });

  it("the answer is of the step schema's shape, and the form step's check refuses a malformed one", async () => {
    const { r, t } = await load();
    const catalogue = madeUp(r);
    const messages = r.translateComponentStepToA2Ui(SID, DECLARATION, ONE_TEXT, catalogue)!;
    const read = r.readA2UiSurface(framesOf(messages as Any[]), catalogue);
    if (!read.ok) throw new Error(read.reason);
    const press = (value: unknown) => {
      const action = r.resolveA2UiAction(read.model, r.A2UI_COMPONENT_STEP_SUBMIT_ID, [], [{ path: t.COMPONENT_STEP_VALUE_PATH, value }], catalogue);
      if (!action.ok) throw new Error(action.reason);
      return { fields: Object.fromEntries(action.fields.map((f) => [f.path, f.value])) };
    };
    const answer = t.readComponentStepAnswer(ONE_TEXT, press("p-2"));
    expect(answer).toEqual({ plinth: "p-2" });
    expect(t.formStepAnswerProblem(ONE_TEXT, answer!)).toBeNull();
    // Nothing picked: the property is left out, and the check of the required property refuses it.
    const blank = t.readComponentStepAnswer(ONE_TEXT, press(""));
    expect(blank).toEqual({});
    expect(t.formStepAnswerProblem(ONE_TEXT, blank!)).toBe('the answer to "Plinth" is missing');
    // An answer of another shape, whoever sends it, is refused by the same check.
    expect(t.formStepAnswerProblem(ONE_TEXT, { plinth: 7 })).toBe('the answer to "Plinth" is not a text');
    expect(t.formStepAnswerProblem(ONE_TEXT, { plinth: "z".repeat(41) })).toBe('the answer to "Plinth" has a length out of its range');
    // An action without the component's value, or with one of another kind, answers nothing.
    expect(t.readComponentStepAnswer(ONE_TEXT, { fields: {} })).toBeNull();
    expect(t.readComponentStepAnswer(ONE_TEXT, {})).toBeNull();
    expect(t.readComponentStepAnswer(ONE_TEXT, { fields: { [t.COMPONENT_STEP_VALUE_PATH]: true } })).toBeNull();
    expect(t.readComponentStepAnswer(TWO, press("p-2"))).toBeNull();
    expect(t.readComponentStepAnswer(ONE_BOOLEAN, { fields: { [t.COMPONENT_STEP_VALUE_PATH]: true } })).toEqual({ keep: true });
  });
});
