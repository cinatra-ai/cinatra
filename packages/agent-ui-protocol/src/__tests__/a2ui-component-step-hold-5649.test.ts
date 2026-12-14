// A component step holds its submit exactly when its answer would be refused
// (cinatra#5649). Two rules, each for the whole class:
//
//  - "The value this surface holds now" is read one way everywhere: the
//    answered value of an input or a custom component, present even when it is
//    null, false, 0 or the empty text, else the data model's own. The action's
//    fields and its context read the same value.
//  - "This value can be answered": the drawn submit is held while
//    `a2uiCustomValueProblem` refuses the current value, and that is the one
//    judgement the action resolver and the component step's answer reader take
//    (the component's kind, which is the field's, the reader's bounds, and the
//    component's value schema). The table below runs every field kind against
//    made-up components whose value schemas are wider than, equal to and
//    narrower than the field: held and refused are equal in every row.
//
// Made-up names only; the product declares no custom component.
//
// red-first-expect: expected undefined to be type of 'function'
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
  expect(r.a2uiCustomValueProblem).toBeTypeOf("function");
  expect(r.readComponentStepAnswer).toBeTypeOf("function");
  expect(t.formValuePath).toBeTypeOf("function");
  return { r: r as typeof Reader, t: t as typeof Translator };
}

type Any = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any
const RUN = "run-9";
const SID = `${RUN}:gate`;
const OVER_BOUND = "x".repeat(2001);
const CAPTION = z.strictObject({ caption: z.string().max(80) });

/** Made-up components: for each field kind, one whose value schema is wider than the field, one equal to it, one narrower. */
function madeUp(r: typeof Reader): Reader.A2UiSurfaceCatalogue {
  return Object.freeze({
    ...r.A2UI_SURFACE_CATALOGUE,
    custom: Object.freeze({
      WideNote: { properties: CAPTION, kind: "text", value: z.union([z.string(), z.number(), z.boolean(), z.null()]) },
      EqualNote: { properties: CAPTION, kind: "text", value: z.string() },
      NarrowNote: { properties: CAPTION, kind: "text", value: z.string().max(5) },
      WideSwitch: { properties: CAPTION, kind: "yesNo", value: z.union([z.boolean(), z.string(), z.number(), z.null()]) },
      EqualSwitch: { properties: CAPTION, kind: "yesNo", value: z.boolean() },
      NarrowSwitch: { properties: CAPTION, kind: "yesNo", value: z.literal(true) },
      // Any JSON value, null included: it can sit on a surface, and answers no step.
      AnyValue: { properties: CAPTION, kind: "json", value: z.unknown() },
    } as Record<string, Reader.A2UiCustomComponent>),
  });
}

const framesOf = (messages: unknown[]) => messages.map((m) => readA2UiFrame(m as Parameters<typeof readA2UiFrame>[0], RUN));
const field = (kind: FormStepField["kind"]): FormStepField =>
  kind === "boolean"
    ? { name: "keep", kind, label: "Keep", description: null, required: false, seed: true }
    : { name: "note", kind, label: "Note", description: null, required: false, seed: null };
const stepOf = (name: string, kind: FormStepField["kind"]): ComponentStep => ({ component: { name, props: { caption: "A made-up caption" } }, field: field(kind) });

const KIND_LABEL: Record<FormStepField["kind"], string> = { shortText: "short text", longText: "long text", boolean: "yes/no" };
type Row = [kind: FormStepField["kind"], component: string, value: string, given: unknown, answered: boolean];
const TEXT_ROWS = (kind: FormStepField["kind"]): Row[] =>
  (["WideNote", "EqualNote", "NarrowNote"] as const).flatMap((c): Row[] => [
    [kind, c, "a text of its kind", "abc", true],
    [kind, c, "the empty text", "", true],
    [kind, c, "a number (other kind)", 7, false],
    [kind, c, "a zero (other kind)", 0, false],
    [kind, c, "a yes (other kind)", true, false],
    [kind, c, "null", null, false],
    [kind, c, "undefined", undefined, false],
    [kind, c, "a text over the reader's bound", OVER_BOUND, false],
    // Outside the narrow component's schema; inside the others'.
    [kind, c, "a text of six characters", "abcdef", c !== "NarrowNote"],
  ]);
const YES_NO_ROWS: Row[] = (["WideSwitch", "EqualSwitch", "NarrowSwitch"] as const).flatMap((c): Row[] => [
  ["boolean", c, "a yes", true, true],
  // Outside the narrow component's schema; inside the others'.
  ["boolean", c, "a no", false, c !== "NarrowSwitch"],
  ["boolean", c, "a text (other kind)", "yes", false],
  ["boolean", c, "the empty text (other kind)", "", false],
  ["boolean", c, "a zero (other kind)", 0, false],
  ["boolean", c, "null", null, false],
  ["boolean", c, "undefined", undefined, false],
  ["boolean", c, "a text over the reader's bound", OVER_BOUND, false],
]);
const TABLE: Row[] = [...TEXT_ROWS("shortText"), ...TEXT_ROWS("longText"), ...YES_NO_ROWS];

describe("the drawn submit is held exactly when the answer reader would refuse the value", () => {
  it.each(TABLE.map(([kind, c, label, given, answered]) => [`${KIND_LABEL[kind]}, ${c}, ${label}`, kind, c, given, answered] as const))(
    "%s: held exactly when refused",
    async (_label, kind, component, given, answered) => {
      const { r, t } = await load();
      const catalogue = madeUp(r);
      const step = stepOf(component, kind);
      const messages = r.translateComponentStepToA2Ui(SID, step, catalogue);
      expect(messages, "the step builds a surface").not.toBeNull();
      const read = r.readA2UiSurface(framesOf(messages!), catalogue);
      if (!read.ok) throw new Error(read.reason);
      const node = (read.model.root as Any).children[0] as Reader.A2UiCustomNode;
      // The hold of the drawn submit: the renderer holds it while this is not null.
      const held = r.a2uiCustomValueProblem(node, given, catalogue) !== null;
      // The answer: the resolved action of the pressed submit, read by the answer reader.
      const action = r.resolveA2UiAction(read.model, r.A2UI_COMPONENT_STEP_SUBMIT_ID, [], [{ path: t.formValuePath(0), value: given }], catalogue);
      const taken = action.ok && r.readComponentStepAnswer(step, action, catalogue).ok;
      expect({ held, taken }).toEqual({ held: !answered, taken: answered });
    },
  );

  it("a step is built only with a component of its field's kind: no component can hold a value its field is not answered with", async () => {
    const { r } = await load();
    const catalogue = madeUp(r);
    for (const [component, kind] of [
      ["EqualSwitch", "shortText"],
      ["WideSwitch", "longText"],
      ["EqualNote", "boolean"],
      ["WideNote", "boolean"],
      ["AnyValue", "shortText"],
      ["AnyValue", "boolean"],
    ] as const) {
      expect(r.translateComponentStepToA2Ui(SID, stepOf(component, kind), catalogue), `${component} for a ${KIND_LABEL[kind]} field`).toBeNull();
    }
  });

  it("a declaration names the kind of its value: one without a kind of the three is not read", async () => {
    const { r } = await load();
    const whole = madeUp(r).custom.EqualNote!;
    for (const kind of [undefined, "number", "boolean", "Text"]) {
      const catalogue = { ...r.A2UI_SURFACE_CATALOGUE, custom: { EqualNote: { ...whole, kind } } } as unknown as Reader.A2UiSurfaceCatalogue;
      expect(r.customComponentOf(catalogue, "EqualNote"), String(kind)).toBeUndefined();
    }
  });
});

describe("the value the surface holds now is read one way: the action's fields and its context agree", () => {
  // A surface of one component of any JSON value, whose button reads that value in its context.
  const surfaceOf = (start: unknown) => [
    { kind: "createSurface", surfaceId: SID, message: { version: A2UI_ENVELOPE_VERSION, createSurface: { surfaceId: SID, catalogId: A2UI_DEFAULT_CATALOG_ID } } },
    {
      kind: "updateComponents",
      surfaceId: SID,
      message: {
        version: A2UI_ENVELOPE_VERSION,
        updateComponents: {
          surfaceId: SID,
          components: [
            { id: "root", component: "Column", children: ["any", "go"] },
            { id: "any", component: "AnyValue", caption: "Any value", value: { path: "/value" } },
            { id: "go", component: "Button", child: "go-label", action: { event: { name: "send", context: { value: { path: "/value" } } } } },
            { id: "go-label", component: "Text", text: "Send" },
          ],
        },
      },
    },
    { kind: "updateDataModel", surfaceId: SID, message: { version: A2UI_ENVELOPE_VERSION, updateDataModel: { surfaceId: SID, path: "/", value: { value: start } } } },
  ];

  const CHANGES: [string, unknown, unknown][] = [
    ["a text changed to null", "old", null],
    ["a text changed to the empty text", "old", ""],
    ["a yes changed to a no", true, false],
    ["a number changed to zero", 3, 0],
    ["null changed to a text", null, "new"],
  ];
  it.each(CHANGES)("%s: the context holds the given value, as the fields do", async (_label, start, given) => {
    const { r } = await load();
    const catalogue = madeUp(r);
    const read = r.readA2UiSurface(surfaceOf(start), catalogue);
    if (!read.ok) throw new Error(read.reason);
    const action = r.resolveA2UiAction(read.model, "go", [], [{ path: "/value", value: given }], catalogue);
    expect(action).toEqual({ ok: true, name: "send", context: [{ key: "value", value: given }], fields: [{ path: "/value", value: given }] });
  });

  it("no value given: the context and the fields hold the data model's own, null included", async () => {
    const { r } = await load();
    const catalogue = madeUp(r);
    const read = r.readA2UiSurface(surfaceOf(null), catalogue);
    if (!read.ok) throw new Error(read.reason);
    expect(r.resolveA2UiAction(read.model, "go", [], [], catalogue)).toEqual({ ok: true, name: "send", context: [{ key: "value", value: null }], fields: [{ path: "/value", value: null }] });
  });
});
