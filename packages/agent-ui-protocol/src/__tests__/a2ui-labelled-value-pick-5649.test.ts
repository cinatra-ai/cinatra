// The host's custom component LabelledValuePick in the product's surface
// catalogue (cinatra#5649, step 7): one value a person picks from the options
// the step gives it. The reader accepts it with well-formed properties and
// refuses unknown or malformed ones; its value is the picked value, a text,
// and it may be answered only with one of the given values (or no pick when
// none is required); a step that names it compiles to its surface and the
// adapter publishes it. Its data comes from the step only (static props or
// propsFrom); nothing here is keyed to a field name, a tool or a domain.
//
// red-first-expect: the catalogue declares LabelledValuePick
import { afterAll, describe, expect, it } from "vitest";
import { A2UiAdapter, __disconnectSharedA2UiPublisher } from "../a2ui-adapter";
import { COMPONENT_STEP_VALUE_PATH } from "../a2ui-choice-translator";
import { A2UI_ENVELOPE_VERSION, readA2UiFrame, type A2UiMessage } from "../a2ui-messages";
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
const PROPS = { label: "Which value?", description: "Pick one.", placeholder: "Pick a value", required: true, emptyText: "None yet.", options: OPTIONS };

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
  expect(read.ok, "the catalogue declares LabelledValuePick").toBe(true);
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
    expect(readA2UiSurface(surfaceWith({})).ok, "the catalogue declares LabelledValuePick").toBe(false);
    expect(readA2UiSurface(surfaceWith(PROPS)).ok, "the catalogue declares LabelledValuePick").toBe(true);
    const cases: Any[] = [
      { ...PROPS, fetchFrom: "/api/anything" },
      { ...PROPS, label: "" },
      { ...PROPS, required: "yes" },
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
    expect(readA2UiSurface(surfaceWith(PROPS, 7)).ok).toBe(false);
    expect(readA2UiSurface(surfaceWith(PROPS, { value: "second" })).ok).toBe(false);
  });

  it("it may be answered only with a given value, or with no pick when none is required", () => {
    const node = nodeOf(PROPS);
    expect(a2uiCustomValueProblem(node, "second")).toBeNull();
    expect(a2uiCustomValueProblem(node, "third")).not.toBeNull();
    expect(a2uiCustomValueProblem(node, "")).not.toBeNull();
    expect(a2uiCustomValueProblem(node, 7)).not.toBeNull();
    expect(a2uiCustomValueProblem(nodeOf({ ...PROPS, required: false }), "")).toBeNull();
    // A required pick without options cannot be answered.
    const none = nodeOf({ ...PROPS, options: [] });
    expect(a2uiCustomValueProblem(none, "")).not.toBeNull();
    expect(a2uiCustomValueProblem(none, "first")).not.toBeNull();
  });
});

const ONE_TEXT = { type: "object", properties: { picked: { type: "string", title: "Picked" } }, required: ["picked"] };
const DECLARATION = { name: "LabelledValuePick", props: PROPS };

describe("a step that names LabelledValuePick", () => {
  it("compiles to its surface against the product's catalogue, whose action takes only a given value", () => {
    const messages = translateComponentStepToA2Ui(SID, DECLARATION, ONE_TEXT);
    expect(messages, "the catalogue declares LabelledValuePick").not.toBeNull();
    const components = (messages![1] as Any).updateComponents.components as Any[];
    expect(components.find((c) => c.id === "component")).toMatchObject({ ...PROPS, component: "LabelledValuePick" });
    expect(translateComponentStepToA2Ui(SID, { name: "LabelledValuePick", props: { ...PROPS, options: [{ label: "x" }] } }, ONE_TEXT)).toBeNull();
    const read = readA2UiSurface(messages!.map((message) => ({ kind: Object.keys(message).find((k) => k !== "version"), surfaceId: SID, message })));
    expect(read.ok).toBe(true);
    if (!read.ok) return;
    const answer = (value: unknown) => resolveA2UiAction(read.model, A2UI_COMPONENT_STEP_SUBMIT_ID, [], [{ path: COMPONENT_STEP_VALUE_PATH, value }]);
    expect(answer("second")).toMatchObject({ ok: true, fields: [{ path: COMPONENT_STEP_VALUE_PATH, value: "second" }] });
    expect(answer("third").ok).toBe(false);
    expect(answer("").ok).toBe(false);
  });

  const RUN = "run-5649-v";
  const FALLBACK = "@cinatra-ai/agent-builder:schema-field-fallback";
  afterAll(async () => {
    await __disconnectSharedA2UiPublisher();
  });

  it("is published by the adapter as its surface, which the reader reads", async () => {
    const published: A2UiMessage[] = [];
    const adapter = new A2UiAdapter(RUN, RUN, async (m) => void published.push(m));
    (adapter.onInterrupt as (...a: unknown[]) => void)(ONE_TEXT, FALLBACK, {}, "wayflow-task-v1", undefined, undefined, DECLARATION);
    await new Promise((resolve) => setImmediate(resolve));
    await new Promise((resolve) => setImmediate(resolve));
    expect(published).toHaveLength(3);
    const kinds = ((published[1] as Any).updateComponents.components as Any[]).map((c) => c.component);
    expect(kinds, "the catalogue declares LabelledValuePick").toContain("LabelledValuePick");
    const read = readA2UiSurface(published.map((m) => readA2UiFrame(m, RUN)));
    expect(read.ok).toBe(true);
  });
});
