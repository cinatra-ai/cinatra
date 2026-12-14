// The road of a custom component of the host's catalogue (cinatra#5649): a
// custom component is declared in the catalogue's custom part with a strict
// property schema and a value schema; the reader accepts a surface that names
// a declared one with properties its schema accepts and refuses any other. A
// step that asks for one is described by the host (`ComponentStep`: the
// component's name and properties, and the one field of the step's form it
// answers); the builder reads no schema and builds from that description a
// surface of the component and the form step's submit, or no surface where the
// reader would not read it; the answer reader reads the submit from the same
// description, in the form step's answer shape, or refuses it with its reason.
//
// The product declares one custom component of its own (LinkSuggestionText,
// tested on its own); every case of the road hands the reader and the builder
// a made-up catalogue as a parameter, the way they take the product's. Made-up
// names only.
//
// red-first-expect: the product declares its own custom component
// red-first-pin: counts the data model writes to its value as an input's
import { describe, expect, it } from "vitest";
import { z } from "zod";
import { A2UI_ENVELOPE_VERSION, readA2UiFrame } from "../a2ui-messages";
import { A2UI_DEFAULT_CATALOG_ID } from "../a2ui-translator";
import type * as Reader from "../a2ui-surface-reader";
import type * as Translator from "../a2ui-choice-translator";
import type { ComponentStep, FormStepField } from "../a2ui-choice-translator";

// Loaded inside the tests so that this file still loads where an export does
// not exist yet; each test then fails by its assertion.
async function load(): Promise<{ r: typeof Reader; t: typeof Translator }> {
  const readerPath = "../a2ui-surface-reader";
  const translatorPath = "../a2ui-choice-translator";
  const r = (await import(/* @vite-ignore */ readerPath).catch(() => ({}))) as Partial<typeof Reader>;
  const t = (await import(/* @vite-ignore */ translatorPath).catch(() => ({}))) as Partial<typeof Translator>;
  expect(r.translateComponentStepToA2Ui).toBeTypeOf("function");
  expect(r.customComponentOf).toBeTypeOf("function");
  expect(r.readComponentStepAnswer).toBeTypeOf("function");
  expect(t.formValuePath).toBeTypeOf("function");
  return { r: r as typeof Reader, t: t as typeof Translator };
}

type Any = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any
const RUN = "run-9";
const SID = `${RUN}:gate`;
const TEXT_MAX = 2000;

/** A made-up catalogue: the product's, with a custom part of made-up components. */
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
        kind: "text",
        value: z.string().max(40),
      },
      // Answers with a yes or no.
      QuillSwitch: { properties: z.strictObject({ caption: z.string().max(80) }), kind: "yesNo", value: z.boolean() },
      // Answers with a number, which no form field is answered with.
      TallyDial: { properties: z.strictObject({ caption: z.string().max(80) }), kind: "json", value: z.number() },
      // Shows a link, which its schema takes only as an https address; a person answers with a note.
      PlinthLink: { properties: z.strictObject({ href: z.string().max(200).regex(/^https:\/\//) }), kind: "text", value: z.string().max(40) },
      // Shows a long note and answers with a text up to the reader's bound.
      LongNote: { properties: z.strictObject({ note: z.string() }), kind: "text", value: z.string() },
      // Answers only with a picked id: never the empty text.
      StrictPick: { properties: z.strictObject({}), kind: "text", value: z.string().min(1) },
    } as Record<string, Reader.A2UiCustomComponent>),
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
const framesOf = (messages: unknown[]) => messages.map((m) => readA2UiFrame(m as Parameters<typeof readA2UiFrame>[0], RUN));

const textField = (more: Partial<FormStepField> = {}): FormStepField => ({ name: "plinth", kind: "shortText", label: "Plinth", description: null, required: false, seed: null, ...more });
const yesNoField = (more: Partial<FormStepField> = {}): FormStepField => ({ name: "keep", kind: "boolean", label: "Keep the quill", description: null, required: false, seed: false, ...more });
const PICK = { name: "ZorbelPick", props: { heading: "Pick a plinth", plinths: PLINTHS } };
const QUILL = { name: "QuillSwitch", props: { caption: "Keep the quill" } };
const stepOf = (component: Any, field: FormStepField): ComponentStep => ({ component: component as ComponentStep["component"], field });
const PICK_STEP = stepOf(PICK, textField());
const QUILL_STEP = stepOf(QUILL, yesNoField());

describe("the product's catalogue", () => {
  it("the product declares its own custom component only (LinkSuggestionText)", async () => {
    const readerPath = "../a2ui-surface-reader";
    const r = (await import(/* @vite-ignore */ readerPath)) as typeof Reader;
    expect(Object.keys(r.A2UI_SURFACE_CATALOGUE.custom), "the product declares its own custom component").toEqual(["LinkSuggestionText"]);
    expect(Object.isFrozen(r.A2UI_SURFACE_CATALOGUE.custom)).toBe(true);
  });

  it("the reader and the builder read the product's catalogue unless they are handed another: a made-up name is refused there", async () => {
    const { r } = await load();
    expect(r.readA2UiSurface(surfaceOf(pick()))).toEqual({ ok: false, reason: "component pick is a component this stage does not read" });
    expect(r.translateComponentStepToA2Ui(SID, PICK_STEP)).toBeNull();
    // The made-up catalogue is another object: the product's is as it was.
    madeUp(r);
    expect(Object.keys(r.A2UI_SURFACE_CATALOGUE.custom), "the product declares its own custom component").toEqual(["LinkSuggestionText"]);
  });
});

describe("the reader and a declared custom component", () => {
  it("accepts a surface that names a declared custom component with properties its schema accepts", async () => {
    const { r } = await load();
    const read = r.readA2UiSurface(surfaceOf(pick(), { value: "p-2" }), madeUp(r));
    if (!read.ok) throw new Error(read.reason);
    const [node] = (read.model.root as Any).children;
    expect(node).toEqual({ component: "custom", id: "pick", name: "ZorbelPick", props: { heading: "Pick a plinth", plinths: PLINTHS }, valuePath: "/value", value: "p-2", writes: 1 });
  });

  it("counts the data model writes to its value as an input's", async () => {
    const { r } = await load();
    const frames = surfaceOf(pick(), { value: "p-1" });
    frames.push(frame("updateDataModel", { path: "/", value: { value: "p-2" } }));
    const read = r.readA2UiSurface(frames, madeUp(r));
    if (!read.ok) throw new Error(read.reason);
    expect((read.model.root as Any).children[0]).toMatchObject({ value: "p-2", writes: 2 });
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
    expect(r.readA2UiSurface(surfaceOf(pick(), { value: 7 }), madeUp(r))).toEqual({ ok: false, reason: "the value of component pick is not a text" });
    expect(r.readA2UiSurface(surfaceOf(pick(), { value: "z".repeat(41) }), madeUp(r))).toEqual({ ok: false, reason: "the value of component pick is not a value its schema accepts" });
    // No input may share the place of its value.
    const shared = surfaceOf(pick());
    (shared[1].message.updateComponents.components as Any[]).push({ id: "f", component: "TextField", label: "Note", value: { path: "/value" } });
    (shared[1].message.updateComponents.components[0] as Any).children.push("f");
    expect(r.readA2UiSurface(shared, madeUp(r))).toEqual({ ok: false, reason: "two inputs share the value of component f" });
  });

  it("does not read a declaration without a schema of its properties or a schema of its value", async () => {
    const { r } = await load();
    const whole = madeUp(r).custom.ZorbelPick!;
    for (const broken of [{ ...whole, properties: null }, { ...whole, value: undefined }, { ...whole, kind: undefined }, { properties: whole.properties }]) {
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
    expect(r.resolveA2UiAction(read.model, "go", [], [{ path: "/value", value: { id: "p-2" } }], catalogue)).toEqual({ ok: false, reason: "a given value is not a text" });
    expect(r.resolveA2UiAction(read.model, "go", [], [{ path: "/value", value: "z".repeat(41) }], catalogue)).toEqual({ ok: false, reason: "a given value is not a value its schema accepts" });
    expect(r.a2uiCustomValueProblem((read.model.root as Any).children[0], 7, catalogue)).toBe("the value is not a text");
    expect(r.a2uiCustomValueProblem((read.model.root as Any).children[0], "z".repeat(41), catalogue)).toBe("the value is not a value its schema accepts");
    expect(r.a2uiCustomValueProblem((read.model.root as Any).children[0], "p-1", catalogue)).toBeNull();
    // Read with the product's catalogue, the same model's component is not declared: nothing is answered.
    expect(r.resolveA2UiAction(read.model, "go", [], [{ path: "/value", value: "p-2" }])).toEqual({ ok: false, reason: "a given value is of a component the catalogue does not declare" });
  });
});

describe("the builder builds a step's surface from the host's description", () => {
  it("builds a surface of that one component and the form's submit button, which the reader accepts", async () => {
    const { r, t } = await load();
    const catalogue = madeUp(r);
    const messages = r.translateComponentStepToA2Ui(SID, PICK_STEP, catalogue) as Any[] | null;
    expect(messages).not.toBeNull();
    expect(messages!.map((m) => Object.keys(m).find((k) => k !== "version"))).toEqual(["createSurface", "updateComponents", "updateDataModel"]);
    expect(messages![0].createSurface).toEqual({ surfaceId: SID, catalogId: A2UI_DEFAULT_CATALOG_ID, sendDataModel: true });
    const components = messages![1].updateComponents.components as Any[];
    expect(components.map((c) => c.component)).toEqual(["Column", "ZorbelPick", "Text", "Button"]);
    expect(components[0].children).toEqual([r.A2UI_COMPONENT_STEP_COMPONENT_ID, r.A2UI_COMPONENT_STEP_SUBMIT_ID]);
    expect(components[1]).toEqual({ id: r.A2UI_COMPONENT_STEP_COMPONENT_ID, component: "ZorbelPick", heading: "Pick a plinth", plinths: PLINTHS, value: { path: t.formValuePath(0) } });
    expect(components[2].text).toBe(t.FORM_SUBMIT_LABEL);
    expect(components[3].action).toEqual({ event: { name: t.FORM_SUBMIT_EVENT, context: { [t.FORM_NAMES_KEY]: { path: t.FORM_NAMES_PATH } } } });
    expect(messages![2].updateDataModel.value).toEqual({ names: ["plinth"], values: [""] });
    const read = r.readA2UiSurface(framesOf(messages!), catalogue);
    expect(read.ok, read.ok ? "accepted" : read.reason).toBe(true);
  });

  it("starts the component with the field's start value: the step's value, else the empty text", async () => {
    const { r } = await load();
    const catalogue = madeUp(r);
    const values = (step: ComponentStep) => (r.translateComponentStepToA2Ui(SID, step, catalogue) as Any[] | null)?.[2].updateDataModel.value.values;
    expect(values(stepOf(PICK, textField({ seed: "p-2" })))).toEqual(["p-2"]);
    expect(values(stepOf(PICK, textField({ seed: null })))).toEqual([""]);
    expect(values(stepOf(QUILL, yesNoField({ seed: true })))).toEqual([true]);
    expect(values(stepOf(QUILL, yesNoField({ seed: false })))).toEqual([false]);
  });

  // Every row builds a surface, and the reader reads it with the same catalogue: the bounds of the reader included.
  const BUILT: [string, (r: typeof Reader) => ComponentStep, string?][] = [
    ["a pick for a short text", () => PICK_STEP],
    ["a pick for a long text", () => stepOf(PICK, textField({ kind: "longText" }))],
    ["a pick for a text with a value", () => stepOf(PICK, textField({ seed: "p-1" }))],
    ["a switch for a yes/no field", () => QUILL_STEP],
    ["a switch for a required yes/no field", () => stepOf(QUILL, yesNoField({ required: true, seed: true }))],
    ["an https link for a text", () => stepOf({ name: "PlinthLink", props: { href: "https://example.test/plinths" } }, textField())],
    ["a property string at the reader's text bound", () => stepOf({ name: "LongNote", props: { note: "n".repeat(TEXT_MAX) } }, textField())],
    ["a start value at the reader's text bound", () => stepOf({ name: "LongNote", props: { note: "n" } }, textField({ seed: "v".repeat(TEXT_MAX) }))],
    ["a field name at the reader's text bound", () => stepOf(PICK, textField({ name: "n".repeat(TEXT_MAX) }))],
    ["a label at the reader's text bound", () => stepOf(PICK, textField({ label: "l".repeat(TEXT_MAX) }))],
    ["a field named __proto__", () => stepOf(PICK, textField({ name: "__proto__" }))],
    ["a surface id at the reader's id bound", () => PICK_STEP, `${"s".repeat(128)}`],
  ];
  it.each(BUILT.map(([label, make, sid]) => [label, make, sid] as const))("%s: built and read", async (_label, make, sid) => {
    const { r } = await load();
    const catalogue = madeUp(r);
    const surfaceId = sid ?? SID;
    const messages = r.translateComponentStepToA2Ui(surfaceId, make(r), catalogue);
    expect(messages, "the step builds a surface").not.toBeNull();
    const read = r.readA2UiSurface(messages!.map((m) => readA2UiFrame(m, surfaceId === SID ? RUN : surfaceId)), catalogue);
    expect(read.ok ? "read" : read.reason).toBe("read");
  });

  // Every row is outside the class: no surface, and the step is drawn as today.
  const NONE: [string, ComponentStep | unknown, string?][] = [
    ["a name the catalogue does not declare", stepOf({ name: "ZorbelPicker", props: PICK.props }, textField())],
    ["a default component's name", stepOf({ name: "Text", props: PICK.props }, textField())],
    ["a name of a prototype key", stepOf({ name: "__proto__", props: PICK.props }, textField())],
    ["a name that is no text", stepOf({ name: 7, props: PICK.props }, textField())],
    ["properties the schema refuses: an unknown one", stepOf({ name: "ZorbelPick", props: { ...PICK.props, lookUpBy: "plinth" } }, textField())],
    ["properties the schema refuses: one of another type", stepOf({ name: "ZorbelPick", props: { heading: 7, plinths: PLINTHS } }, textField())],
    ["properties the schema refuses: one missing", stepOf({ name: "ZorbelPick", props: { heading: "Pick a plinth" } }, textField())],
    ["properties the schema refuses: a javascript: link", stepOf({ name: "PlinthLink", props: { href: "javascript:alert(1)" } }, textField())],
    ["properties that name a component's own key: value", stepOf({ name: "ZorbelPick", props: { ...PICK.props, value: { path: "/elsewhere" } } }, textField())],
    ["properties that name a component's own key: id", stepOf({ name: "ZorbelPick", props: { ...PICK.props, id: "root" } }, textField())],
    ["properties that are a list", stepOf({ name: "ZorbelPick", props: [] }, textField())],
    ["a property string past the reader's text bound", stepOf({ name: "LongNote", props: { note: "n".repeat(TEXT_MAX + 1) } }, textField())],
    ["a start value past the reader's text bound", stepOf({ name: "LongNote", props: { note: "n" } }, textField({ seed: "v".repeat(TEXT_MAX + 1) }))],
    ["a field name past the reader's text bound", stepOf(PICK, textField({ name: "n".repeat(TEXT_MAX + 1) }))],
    ["a label past the reader's text bound", stepOf(PICK, textField({ label: "l".repeat(TEXT_MAX + 1) }))],
    ["a start value the value schema refuses", stepOf(PICK, textField({ seed: "z".repeat(41) }))],
    ["the empty start the value schema refuses", stepOf({ name: "StrictPick", props: {} }, textField())],
    ["a required text", stepOf(PICK, textField({ required: true }))],
    ["a number field (no kind of the form)", stepOf(PICK, textField({ kind: "number" as FormStepField["kind"] }))],
    ["a number field and a component of number values", stepOf({ name: "TallyDial", props: { caption: "Count" } }, textField({ kind: "number" as FormStepField["kind"] }))],
    ["a text component for a yes/no field", stepOf(PICK, yesNoField())],
    ["a yes/no component for a text field", stepOf(QUILL, textField())],
    ["a component of any JSON value for a text field", stepOf({ name: "TallyDial", props: { caption: "Count" } }, textField())],
    ["a yes/no field with no value", stepOf(QUILL, yesNoField({ seed: null }))],
    ["a text field with a number value", stepOf(PICK, textField({ seed: 5 as unknown as string }))],
    ["an unknown kind", stepOf(PICK, textField({ kind: "date" as FormStepField["kind"] }))],
    ["no step", null],
    ["a surface id past the reader's id bound", PICK_STEP, "s".repeat(129)],
  ];
  it.each(NONE.map(([label, step, sid]) => [label, step, sid] as const))("%s: no surface", async (_label, step, sid) => {
    const { r } = await load();
    expect(r.translateComponentStepToA2Ui(sid ?? SID, step as ComponentStep, madeUp(r))).toBeNull();
  });

  it("one reading decides both: a step without a surface has no answer either", async () => {
    const { r, t } = await load();
    const catalogue = madeUp(r);
    for (const [label, step, sid] of NONE) {
      if (sid !== undefined) continue; // the surface id is no part of the step
      const field = (step as ComponentStep | null)?.field;
      const v = field?.kind === "boolean" ? true : "p-1";
      const submit = { name: t.FORM_SUBMIT_EVENT, context: [{ key: t.FORM_NAMES_KEY, value: [field?.name] }], fields: [{ path: t.formValuePath(0), value: v }] };
      expect(r.readComponentStepAnswer(step as ComponentStep, submit, catalogue), label).toEqual({ ok: false, reason: "the step gives no component surface" });
    }
    // A made-up name read with the product's catalogue: no surface, no answer.
    const submit = { name: t.FORM_SUBMIT_EVENT, context: [{ key: t.FORM_NAMES_KEY, value: ["plinth"] }], fields: [{ path: t.formValuePath(0), value: "p-1" }] };
    expect(r.translateComponentStepToA2Ui(SID, PICK_STEP)).toBeNull();
    expect(r.readComponentStepAnswer(PICK_STEP, submit)).toEqual({ ok: false, reason: "the step gives no component surface" });
    // Each step it builds: the reader accepts the surface's own initial submit.
    for (const [label, make] of BUILT) {
      const step = make(r);
      const messages = r.translateComponentStepToA2Ui(SID, step, catalogue)!;
      const read = r.readA2UiSurface(framesOf(messages), catalogue);
      if (!read.ok) throw new Error(`${label}: ${read.reason}`);
      const action = r.resolveA2UiAction(read.model, r.A2UI_COMPONENT_STEP_SUBMIT_ID, [], [], catalogue);
      if (!action.ok) throw new Error(`${label}: ${action.reason}`);
      expect(r.readComponentStepAnswer(step, action, catalogue).ok, label).toBe(true);
    }
  });
});

describe("the answer reader reads the submit from the same description", () => {
  it("reads the value under the step's one field, in the form step's answer shape", async () => {
    const { r, t } = await load();
    const catalogue = madeUp(r);
    const answerOf = (step: ComponentStep, value: unknown) => {
      const read = r.readA2UiSurface(framesOf(r.translateComponentStepToA2Ui(SID, step, catalogue)!), catalogue);
      if (!read.ok) throw new Error(read.reason);
      const action = r.resolveA2UiAction(read.model, r.A2UI_COMPONENT_STEP_SUBMIT_ID, [], [{ path: t.formValuePath(0), value }], catalogue);
      if (!action.ok) throw new Error(action.reason);
      return r.readComponentStepAnswer(step, action, catalogue);
    };
    expect(answerOf(PICK_STEP, "p-2")).toEqual({ ok: true, answer: { plinth: "p-2" } });
    // Nothing picked, or a blank text: the field is left out, as the form leaves out a text blank once trimmed.
    expect(answerOf(PICK_STEP, "")).toEqual({ ok: true, answer: {} });
    expect(answerOf(PICK_STEP, "   ")).toEqual({ ok: true, answer: {} });
    // A yes or no component answers a yes/no field with a boolean, also with no.
    expect(answerOf(QUILL_STEP, true)).toEqual({ ok: true, answer: { keep: true } });
    expect(answerOf(QUILL_STEP, false)).toEqual({ ok: true, answer: { keep: false } });
    // A field named __proto__ is an own property of the answer.
    const proto = answerOf(stepOf(PICK, textField({ name: "__proto__" })), "p-1");
    expect(proto.ok && Object.hasOwn(proto.answer, "__proto__") && Object.getPrototypeOf(proto.answer) === Object.prototype).toBe(true);
  });

  it("refuses, with its reason, any action the step's surface could not have sent", async () => {
    const { r, t } = await load();
    const catalogue = madeUp(r);
    const names = { key: t.FORM_NAMES_KEY, value: ["plinth"] };
    const value = (v: unknown) => ({ path: t.formValuePath(0), value: v });
    const answer = (action: Any, step: ComponentStep = PICK_STEP) => r.readComponentStepAnswer(step, action as Parameters<typeof r.readComponentStepAnswer>[1], catalogue);
    const refused = (reason: string) => ({ ok: false, reason });
    expect(answer({ name: t.FORM_SUBMIT_EVENT, context: [names], fields: [value("p-1")] })).toEqual({ ok: true, answer: { plinth: "p-1" } });
    expect(answer({ name: "send", context: [names], fields: [value("p-1")] })).toEqual(refused("the action is not the form's submit"));
    expect(answer({ name: t.FORM_SUBMIT_EVENT, context: [{ key: t.FORM_NAMES_KEY, value: ["note"] }], fields: [value("p-1")] })).toEqual(refused("the action names other fields than the form"));
    expect(answer({ name: t.FORM_SUBMIT_EVENT, context: [], fields: [value("p-1")] })).toEqual(refused("the action names other fields than the form"));
    expect(answer({ name: t.FORM_SUBMIT_EVENT, context: [names], fields: [{ path: t.formValuePath(1), value: "p-1" }] })).toEqual(refused("a value is given for a path the form does not bind"));
    expect(answer({ name: t.FORM_SUBMIT_EVENT, context: [names], fields: [value("p-1"), value("p-2")] })).toEqual(refused("a value is given twice"));
    expect(answer({ name: t.FORM_SUBMIT_EVENT, context: [names], fields: [] })).toEqual(refused('the value of "Plinth" is missing'));
    expect(answer({ name: t.FORM_SUBMIT_EVENT, context: [names], fields: [value(true)] })).toEqual(refused('the value of "Plinth" is not a text'));
    // A value the component's value schema refuses (the made-up pick takes at most 40 characters).
    expect(answer({ name: t.FORM_SUBMIT_EVENT, context: [names], fields: [value("z".repeat(41))] })).toEqual(refused('the value of "Plinth" is not a value its schema accepts'));
    // A yes/no field: a text is of the wrong kind.
    expect(answer({ name: t.FORM_SUBMIT_EVENT, context: [{ key: t.FORM_NAMES_KEY, value: ["keep"] }], fields: [value("yes")] }, QUILL_STEP)).toEqual(refused('the value of "Keep the quill" is not a yes or no'));
  });

  it("accepts exactly the values the surface reader's resolveA2UiAction accepts on the step's surface", async () => {
    const { r, t } = await load();
    const catalogue = madeUp(r);
    const candidates: unknown[] = ["", "  ", "p-1", "z".repeat(40), "z".repeat(41), "a\u0001b", "a\nb", true, false, null, 7, { id: "p-1" }, ["p-1"]];
    for (const step of [PICK_STEP, QUILL_STEP, stepOf({ name: "LongNote", props: { note: "n" } }, textField({ kind: "longText" }))]) {
      const read = r.readA2UiSurface(framesOf(r.translateComponentStepToA2Ui(SID, step, catalogue)!), catalogue);
      if (!read.ok) throw new Error(read.reason);
      for (const v of candidates) {
        const action = r.resolveA2UiAction(read.model, r.A2UI_COMPONENT_STEP_SUBMIT_ID, [], [{ path: t.formValuePath(0), value: v }], catalogue);
        // The action as the browser would send it, whether or not the reader resolves it.
        const sent = { name: t.FORM_SUBMIT_EVENT, context: [{ key: t.FORM_NAMES_KEY, value: (read.model.data.names as string[]).slice() }], fields: [{ path: t.formValuePath(0), value: v }] };
        expect(r.readComponentStepAnswer(step, sent, catalogue).ok, `${step.component.name} ${JSON.stringify(v)}`).toBe(action.ok);
      }
    }
  });
});
