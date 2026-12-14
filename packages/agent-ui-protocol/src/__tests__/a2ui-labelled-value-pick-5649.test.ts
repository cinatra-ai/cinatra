// The host's custom component LabelledValuePick in the product's surface
// catalogue (cinatra#5649): one value a person picks from the options the step
// gives it. The reader accepts it with well-formed properties and refuses
// unknown or malformed ones, a required mark included; its value is the picked
// value, a text, and it may be answered only with one of the given values or
// with no pick; a step that names it compiles to its surface, whose submit
// takes only such a value. Its data comes from the step only; nothing here is
// keyed to a field name, a tool or a domain.
//
// red-first-expect: the catalogue declares LabelledValuePick
import { describe, expect, it } from "vitest";
import { FORM_NAMES_KEY, FORM_SUBMIT_EVENT, formValuePath, readFormStepAnswer } from "../a2ui-choice-translator";
import { A2UI_ENVELOPE_VERSION } from "../a2ui-messages";
import { A2UI_DEFAULT_CATALOG_ID } from "../a2ui-translator";
import {
  A2UI_COMPONENT_STEP_SUBMIT_ID,
  a2uiCustomValueProblem,
  readA2UiSurface,
  resolveA2UiAction,
  translateComponentStepToA2Ui,
  type A2UiCustomNode,
} from "../a2ui-surface-reader";

type Any = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any
const SID = "run-5649-v:gate";
const frame = (kind: string, body: Any): Any => ({ kind, surfaceId: SID, message: { version: A2UI_ENVELOPE_VERSION, [kind]: { surfaceId: SID, ...body } } });
const OPTIONS = [
  { value: "first", label: "First one", description: "the first" },
  { value: "second", label: "Second one" },
];
const PROPS = { label: "Which value?", description: "Pick one.", placeholder: "Pick a value", emptyText: "None yet.", options: OPTIONS };

/** A surface whose root holds one LabelledValuePick with these properties, its value bound to /v. */
function surfaceWith(props: Any, value: unknown = "") {
  return [
    frame("createSurface", { catalogId: A2UI_DEFAULT_CATALOG_ID }),
    frame("updateComponents", { components: [{ id: "root", component: "Column", children: ["v"] }, { ...props, id: "v", component: "LabelledValuePick", value: { path: "/v" } }] }),
    frame("updateDataModel", { path: "/", value: { v: value } }),
  ];
}

function nodeOf(props: Any): A2UiCustomNode {
  const read = readA2UiSurface(surfaceWith(props));
  expect(read.ok ? "read" : read.reason, "the catalogue declares LabelledValuePick").toBe("read");
  return (read.ok ? (read.model.root as Any).children[0] : null) as A2UiCustomNode;
}

const REFUSED = { ok: false, reason: "component v has properties its schema refuses" };

describe("the product's catalogue declares LabelledValuePick", () => {
  it("the reader accepts it with well-formed properties, the smallest ones included, and keeps them as given", () => {
    const read = readA2UiSurface(surfaceWith(PROPS));
    expect(read.ok, "the catalogue declares LabelledValuePick").toBe(true);
    if (!read.ok) return;
    expect((read.model.root as Any).children[0]).toMatchObject({ component: "custom", name: "LabelledValuePick", props: PROPS, value: "" });
    expect(readA2UiSurface(surfaceWith({ label: "Which value?", options: [] })).ok).toBe(true);
  });

  it("the reader refuses unknown and malformed properties", () => {
    expect(readA2UiSurface(surfaceWith(PROPS)).ok, "the catalogue declares LabelledValuePick").toBe(true);
    const cases: Any[] = [
      {},
      { ...PROPS, fetchFrom: "/api/anything" },
      // A required mark is no property: a component step whose property is required gives no surface.
      { ...PROPS, required: true },
      { ...PROPS, label: "" },
      { ...PROPS, options: "first" },
      { ...PROPS, options: [{ label: "No value" }] },
      { ...PROPS, options: [{ value: "first" }] },
      { ...PROPS, options: [{ value: "", label: "Empty value" }] },
      { ...PROPS, options: [{ value: "first", label: "Extra", id: "x" }] },
      { ...PROPS, options: [{ value: "first", label: "Blank description", description: "" }] },
      { ...PROPS, options: [{ value: "first", label: "One" }, { value: "first", label: "Two" }] },
      { ...PROPS, options: [{ value: "x".repeat(129), label: "Long value" }] },
      { label: "Which value?" },
    ];
    for (const props of cases) expect(readA2UiSurface(surfaceWith(props)), JSON.stringify(props).slice(0, 80)).toEqual(REFUSED);
  });

  it("its value is the picked value, a text: the reader refuses another kind in the model", () => {
    expect(readA2UiSurface(surfaceWith(PROPS, "second")).ok, "the catalogue declares LabelledValuePick").toBe(true);
    const notText = { ok: false, reason: "the value of component v is not a value its schema accepts" };
    expect(readA2UiSurface(surfaceWith(PROPS, 7))).toEqual(notText);
    expect(readA2UiSurface(surfaceWith(PROPS, { value: "second" }))).toEqual(notText);
  });

  it("it may be answered only with a given value, or with no pick", () => {
    const node = nodeOf(PROPS);
    expect(a2uiCustomValueProblem(node, "second")).toBeNull();
    expect(a2uiCustomValueProblem(node, "")).toBeNull();
    expect(a2uiCustomValueProblem(node, "third")).toBe("the pick is none of the given options");
    expect(a2uiCustomValueProblem(node, 7)).toBe("the value is not a value its schema accepts");
    // Without an option, only no pick can be answered.
    const none = nodeOf({ ...PROPS, options: [] });
    expect(a2uiCustomValueProblem(none, "")).toBeNull();
    expect(a2uiCustomValueProblem(none, "first")).toBe("the pick is none of the given options");
  });
});

const ONE_TEXT = { type: "object", properties: { picked: { type: "string", title: "Picked" } } };
const DECLARATION = { name: "LabelledValuePick", props: PROPS };
const framesOf = (messages: Any[]) => messages.map((message) => ({ kind: Object.keys(message).find((k) => k !== "version"), surfaceId: SID, message }));

/** A step that compiles: its surface is emitted and the reader reads it. */
function compiled(props: Any, label: string): Any[] {
  const messages = translateComponentStepToA2Ui(SID, { name: "LabelledValuePick", props }, ONE_TEXT) as Any[] | null;
  expect(messages, label).not.toBeNull();
  const read = readA2UiSurface(framesOf(messages!));
  expect(read.ok ? "read" : read.reason, label).toBe("read");
  return messages!;
}

describe("a step that names LabelledValuePick", () => {
  it("compiles to its surface against the product's catalogue, and to none for properties the schema refuses", () => {
    const messages = compiled(PROPS, "the catalogue declares LabelledValuePick");
    const components = (messages[1] as Any).updateComponents.components as Any[];
    expect(components.find((c) => c.id === "component")).toMatchObject({ ...PROPS, component: "LabelledValuePick" });
    compiled({ label: "Which value?", options: [] }, "the smallest properties");
    expect(translateComponentStepToA2Ui(SID, { name: "LabelledValuePick", props: { ...PROPS, options: [{ label: "x" }] } }, ONE_TEXT)).toBeNull();
    expect(translateComponentStepToA2Ui(SID, { name: "LabelledValuePick", props: { ...PROPS, required: true } }, ONE_TEXT)).toBeNull();
  });

  it("compiles to no surface when the step's property is required: nothing on this road checks it", () => {
    compiled(PROPS, "the catalogue declares LabelledValuePick");
    expect(translateComponentStepToA2Ui(SID, DECLARATION, { ...ONE_TEXT, required: ["picked"] })).toBeNull();
  });

  it("its submit takes only a given value or no pick, and the form step's answer reader reads it", () => {
    const read = readA2UiSurface(framesOf(compiled(PROPS, "the catalogue declares LabelledValuePick")));
    if (!read.ok) return;
    const answer = (value: unknown) => resolveA2UiAction(read.model, A2UI_COMPONENT_STEP_SUBMIT_ID, [], [{ path: formValuePath(0), value }]);
    const picked = answer("second");
    expect(picked).toEqual({ ok: true, name: FORM_SUBMIT_EVENT, context: [{ key: FORM_NAMES_KEY, value: ["picked"] }], fields: [{ path: formValuePath(0), value: "second" }] });
    if (picked.ok) expect(readFormStepAnswer(ONE_TEXT, picked)).toEqual({ picked: "second" });
    expect(answer("").ok).toBe(true);
    expect(answer("third")).toEqual({ ok: false, reason: "a value breaks a check of its component" });
    expect(answer(7)).toEqual({ ok: false, reason: "a given value is not a value its schema accepts" });
  });
});
