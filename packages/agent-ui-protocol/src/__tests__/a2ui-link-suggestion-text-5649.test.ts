// The host's custom component LinkSuggestionText in the product's surface
// catalogue (cinatra#5649): a text a person writes, with links the step gives
// it to pick from. The reader accepts it with well-formed properties and
// refuses unknown or malformed ones, an address of another scheme than http(s)
// included; its value is a text; a step that asks for it (a `ComponentStep`, as
// the host decides it) is built into its surface, and the component step's
// answer reader reads its submit or refuses it with its reason. Its data comes
// from the step only; nothing here is keyed to a field name, a tool or a domain.
//
// red-first-expect: the catalogue declares LinkSuggestionText
import { describe, expect, it } from "vitest";
import { FORM_NAMES_KEY, FORM_SUBMIT_EVENT, formValuePath, type ComponentStep, type FormStepField } from "../a2ui-choice-translator";
import { A2UI_ENVELOPE_VERSION } from "../a2ui-messages";
import { A2UI_DEFAULT_CATALOG_ID } from "../a2ui-translator";
import { a2uiCustomValueProblem, readA2UiSurface, readComponentStepAnswer, translateComponentStepToA2Ui, type A2UiCustomNode } from "../a2ui-surface-reader";

type Any = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any
const SID = "run-5649-l:gate";
const frame = (kind: string, body: Any): Any => ({ kind, surfaceId: SID, message: { version: A2UI_ENVELOPE_VERSION, [kind]: { surfaceId: SID, ...body } } });
const LINKS = [
  { title: "Short call", url: "https://example.com/a" },
  { title: "Long call", url: "http://example.com/b" },
];
const PROPS = { label: "What should people do next?", description: "One line.", placeholder: "Write it here", pickPlaceholder: "Pick a link", linkPrefix: "Next: ", links: LINKS };

/** A surface whose root holds one LinkSuggestionText with these properties, its value bound to /l. */
function surfaceWith(props: Any, value: unknown = "") {
  return [
    frame("createSurface", { catalogId: A2UI_DEFAULT_CATALOG_ID }),
    frame("updateComponents", { components: [{ id: "root", component: "Column", children: ["l"] }, { ...props, id: "l", component: "LinkSuggestionText", value: { path: "/l" } }] }),
    frame("updateDataModel", { path: "/", value: { l: value } }),
  ];
}

const REFUSED = { ok: false, reason: "component l has properties its schema refuses" };

describe("the product's catalogue declares LinkSuggestionText", () => {
  it("the reader accepts it with well-formed properties, the smallest ones included, and keeps them as given", () => {
    const read = readA2UiSurface(surfaceWith(PROPS));
    expect(read.ok, "the catalogue declares LinkSuggestionText").toBe(true);
    if (!read.ok) return;
    const node = (read.model.root as Any).children[0] as A2UiCustomNode;
    expect(node).toMatchObject({ component: "custom", name: "LinkSuggestionText", props: PROPS, value: "" });
    expect(readA2UiSurface(surfaceWith({ label: "Next step", links: [] })).ok).toBe(true);
  });

  it("the reader refuses unknown and malformed properties, and every address that is not http(s)", () => {
    expect(readA2UiSurface(surfaceWith(PROPS)).ok, "the catalogue declares LinkSuggestionText").toBe(true);
    const link = (url: string) => ({ ...PROPS, links: [{ title: "A link", url }] });
    const cases: Any[] = [
      {},
      { ...PROPS, fetchFrom: "/api/anything" },
      // A required mark is no property: a component step whose field is required gives no surface.
      { ...PROPS, required: true },
      { ...PROPS, label: "" },
      { ...PROPS, label: 7 },
      { ...PROPS, links: "https://example.com/a" },
      { ...PROPS, links: [{ title: "No address" }] },
      { ...PROPS, links: [{ title: "Extra", url: "https://example.com/a", id: "x" }] },
      { ...PROPS, links: [{ title: "", url: "https://example.com/a" }] },
      link("javascript:alert(1)"),
      link("JavaScript:alert(1)"),
      link("data:text/html,<b>x</b>"),
      link("vbscript:msgbox(1)"),
      link("mailto:someone@example.com"),
      link("ftp://example.com/a"),
      link("file:///etc/passwd"),
      link("//example.com/a"),
      link("/relative/path"),
      link("example"),
      { ...PROPS, linkPrefix: "x".repeat(129) },
      { label: "Next step" },
    ];
    for (const props of cases) expect(readA2UiSurface(surfaceWith(props)), JSON.stringify(props).slice(0, 120)).toEqual(REFUSED);
  });

  it("its value is a text: the reader refuses another kind in the model, and the value check refuses another kind given", () => {
    expect(readA2UiSurface(surfaceWith(PROPS, "Next: https://example.com/a")).ok, "the catalogue declares LinkSuggestionText").toBe(true);
    const notText = { ok: false, reason: "the value of component l is not a text" };
    expect(readA2UiSurface(surfaceWith(PROPS, 7))).toEqual(notText);
    expect(readA2UiSurface(surfaceWith(PROPS, { url: "https://example.com/a" }))).toEqual(notText);
    const read = readA2UiSurface(surfaceWith(PROPS));
    if (!read.ok) return;
    const node = (read.model.root as Any).children[0] as A2UiCustomNode;
    expect(a2uiCustomValueProblem(node, "my own words")).toBeNull();
    expect(a2uiCustomValueProblem(node, 7)).toBe("the value is not a text");
    expect(a2uiCustomValueProblem(node, "x".repeat(2001))).toBe("a string of the value is not a string of at most 2000 characters");
  });
});

/** The one field of the step's form the component answers: a text field that is not required, as the host reads it. */
const textField = (more: Partial<FormStepField> = {}): FormStepField => ({ name: "nextStep", kind: "shortText", label: "Next step", description: null, required: false, seed: null, ...more });
const stepOf = (props: Any, field: FormStepField = textField()): ComponentStep => ({ component: { name: "LinkSuggestionText", props }, field });
const STEP = stepOf(PROPS);
const framesOf = (messages: Any[]) => messages.map((message) => ({ kind: Object.keys(message).find((k) => k !== "version"), surfaceId: SID, message }));

/** A step that is built: its surface is returned and the reader reads it. */
function built(step: ComponentStep, label: string): Any[] {
  const messages = translateComponentStepToA2Ui(SID, step) as Any[] | null;
  expect(messages, label).not.toBeNull();
  const read = readA2UiSurface(framesOf(messages!));
  expect(read.ok ? "read" : read.reason, label).toBe("read");
  return messages!;
}

describe("a step that asks for LinkSuggestionText", () => {
  it("is built into its surface against the product's catalogue, and into none for properties the schema refuses", () => {
    const messages = built(STEP, "the catalogue declares LinkSuggestionText");
    const components = (messages[1] as Any).updateComponents.components as Any[];
    expect(components.find((c) => c.id === "component")).toMatchObject({ ...PROPS, component: "LinkSuggestionText" });
    built(stepOf({ label: "Next step", links: [] }), "the smallest properties");
    expect(translateComponentStepToA2Ui(SID, stepOf({ ...PROPS, links: [{ title: "x" }] }))).toBeNull();
    expect(translateComponentStepToA2Ui(SID, stepOf({ ...PROPS, links: [{ title: "x", url: "javascript:alert(1)" }] }))).toBeNull();
  });

  it("starts with the field's start value, the empty text when it has none, and gives no surface for one past the text bound", () => {
    const start = (messages: Any[]) => (messages[2] as Any).updateDataModel.value;
    expect(start(built(STEP, "the catalogue declares LinkSuggestionText"))).toEqual({ names: ["nextStep"], values: [""] });
    expect(start(built(stepOf(PROPS, textField({ seed: "Next: https://example.com/a" })), "a seed"))).toEqual({ names: ["nextStep"], values: ["Next: https://example.com/a"] });
    expect(translateComponentStepToA2Ui(SID, stepOf(PROPS, textField({ seed: "x".repeat(2001) })))).toBeNull();
  });

  it("is built into no surface when the step's field is required or a yes/no: nothing on this road checks or answers it", () => {
    built(STEP, "the catalogue declares LinkSuggestionText");
    expect(translateComponentStepToA2Ui(SID, stepOf(PROPS, textField({ required: true })))).toBeNull();
    // A yes/no field: it is answered only by a component of the kind yesNo; this one is of the kind text.
    expect(translateComponentStepToA2Ui(SID, stepOf(PROPS, textField({ kind: "boolean", seed: false })))).toBeNull();
  });
});

describe("the component step's answer reader reads a LinkSuggestionText step's submit", () => {
  const names = { key: FORM_NAMES_KEY, value: ["nextStep"] };
  const value = (v: unknown) => ({ path: formValuePath(0), value: v });
  const submit = (fields: { path: string; value: unknown }[], context: { key: string; value: unknown }[] = [names]) => ({ name: FORM_SUBMIT_EVENT, context, fields });
  const answer = (action: { name: string; context: { key: string; value: unknown }[]; fields: { path: string; value: unknown }[] }, step: ComponentStep = STEP) =>
    readComponentStepAnswer(step, action);
  const refused = (reason: string) => ({ ok: false, reason });

  it("accepts a text, a picked link after its prefix included, and leaves out a blank one", () => {
    expect(answer(submit([value("Next: https://example.com/a")])), "the catalogue declares LinkSuggestionText").toEqual({ ok: true, answer: { nextStep: "Next: https://example.com/a" } });
    expect(answer(submit([value("my own words")]))).toEqual({ ok: true, answer: { nextStep: "my own words" } });
    expect(answer(submit([value("x".repeat(2000))]))).toEqual({ ok: true, answer: { nextStep: "x".repeat(2000) } });
    expect(answer(submit([value("")]))).toEqual({ ok: true, answer: {} });
    // Blank once trimmed, as the generic form leaves it out.
    expect(answer(submit([value("   ")]))).toEqual({ ok: true, answer: {} });
  });

  it("refuses, with its reason, every action the step's surface could not have sent", () => {
    expect(answer(submit([value("my own words")])).ok, "the catalogue declares LinkSuggestionText").toBe(true);
    expect(answer({ name: "send", context: [names], fields: [value("my own words")] })).toEqual(refused("the action is not the form's submit"));
    expect(answer(submit([value("my own words")], [{ key: FORM_NAMES_KEY, value: ["note"] }]))).toEqual(refused("the action names other fields than the form"));
    expect(answer(submit([value("my own words")], []))).toEqual(refused("the action names other fields than the form"));
    expect(answer(submit([{ path: formValuePath(1), value: "my own words" }]))).toEqual(refused("a value is given for a path the form does not bind"));
    expect(answer(submit([value("a"), value("b")]))).toEqual(refused("a value is given twice"));
    expect(answer(submit([]))).toEqual(refused('the value of "Next step" is missing'));
    expect(answer(submit([value(7)]))).toEqual(refused('the value of "Next step" is not a text'));
    expect(answer(submit([value({ url: "https://example.com/a" })]))).toEqual(refused('the value of "Next step" is not a text'));
    // Over the text bound: the value is bounded before its schema reads it.
    expect(answer(submit([value("x".repeat(2001))]))).toEqual(refused('a string of the value of "Next step" is not a string of at most 2000 characters'));
    // A step that is built into no surface answers nothing.
    expect(answer(submit([value("my own words")]), stepOf(PROPS, textField({ required: true })))).toEqual(refused("the step gives no component surface"));
  });

  it("a value of another kind is refused as no text, before its schema reads it", () => {
    // Every text within the bound is a value the schema accepts; any other value is not of the component's kind.
    const read = readA2UiSurface(surfaceWith(PROPS));
    expect(read.ok, "the catalogue declares LinkSuggestionText").toBe(true);
    if (!read.ok) return;
    const node = (read.model.root as Any).children[0] as A2UiCustomNode;
    expect(a2uiCustomValueProblem(node, ["my own words"])).toBe("the value is not a text");
    expect(a2uiCustomValueProblem(node, null)).toBe("the value is not a text");
    expect(a2uiCustomValueProblem(node, true)).toBe("the value is not a text");
  });
});
