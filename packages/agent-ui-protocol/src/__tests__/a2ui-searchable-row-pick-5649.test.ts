// The host's custom component SearchableRowPick in the product's surface
// catalogue (cinatra#5649, step 7): one row a person picks from the rows the
// step gives it, with a search. The reader accepts it with well-formed
// properties and refuses unknown or malformed ones; its value is the picked
// row's id, a text; a step that names it compiles to its surface and the
// adapter publishes it. Its data comes from the step only (static props or
// propsFrom); nothing here is keyed to a field name, a tool or a domain.
//
// red-first-expect: the catalogue declares SearchableRowPick
import { afterAll, describe, expect, it } from "vitest";
import { A2UiAdapter, __disconnectSharedA2UiPublisher } from "../a2ui-adapter";
import { A2UI_ENVELOPE_VERSION, readA2UiFrame, type A2UiMessage } from "../a2ui-messages";
import { A2UI_DEFAULT_CATALOG_ID } from "../a2ui-translator";
import { a2uiCustomValueProblem, readA2UiSurface, translateComponentStepToA2Ui, type A2UiCustomNode } from "../a2ui-surface-reader";

type Any = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any
const SID = "run-5649-s:gate";
const frame = (kind: string, body: Any): Any => ({ kind, surfaceId: SID, message: { version: A2UI_ENVELOPE_VERSION, [kind]: { surfaceId: SID, ...body } } });
const ROWS = [
  { id: "a", title: "Spring", badge: "kind one", facts: ["3 items", "Updated today"] },
  { id: "b", title: "Autumn" },
];
const PROPS = { label: "Which one?", description: "Pick one.", required: true, searchPlaceholder: "Search by title", emptyText: "None yet.", noMatchText: "No match.", rows: ROWS };

/** A surface whose root holds one SearchableRowPick with these properties, its value bound to /s. */
function surfaceWith(props: Any, value: unknown = "") {
  return [
    frame("createSurface", { catalogId: A2UI_DEFAULT_CATALOG_ID }),
    frame("updateComponents", { components: [{ id: "root", component: "Column", children: ["s"] }, { ...props, id: "s", component: "SearchableRowPick", value: { path: "/s" } }] }),
    frame("updateDataModel", { path: "/", value: { s: value } }),
  ];
}

const REFUSED = { ok: false, reason: "component s has properties its schema refuses" };

describe("the product's catalogue declares SearchableRowPick", () => {
  it("the reader accepts it with well-formed properties, the smallest ones included, and keeps them as given", () => {
    const read = readA2UiSurface(surfaceWith(PROPS));
    expect(read.ok, "the catalogue declares SearchableRowPick").toBe(true);
    if (!read.ok) return;
    const node = (read.model.root as Any).children[0] as A2UiCustomNode;
    expect(node).toMatchObject({ component: "custom", name: "SearchableRowPick", props: PROPS, value: "" });
    expect(readA2UiSurface(surfaceWith({ label: "Which one?", rows: [] })).ok).toBe(true);
  });

  it("the reader refuses unknown and malformed properties", () => {
    expect(readA2UiSurface(surfaceWith({})).ok, "the catalogue declares SearchableRowPick").toBe(false);
    expect(readA2UiSurface(surfaceWith(PROPS)).ok, "the catalogue declares SearchableRowPick").toBe(true);
    const cases: Any[] = [
      { ...PROPS, fetchFrom: "/api/anything" },
      { ...PROPS, label: "" },
      { ...PROPS, required: "yes" },
      { ...PROPS, rows: "a" },
      { ...PROPS, rows: [{ title: "No id" }] },
      { ...PROPS, rows: [{ id: "a" }] },
      { ...PROPS, rows: [{ id: "", title: "Empty id" }] },
      { ...PROPS, rows: [{ id: "a", title: "Extra", url: "https://example.com/a" }] },
      { ...PROPS, rows: [{ id: "a", title: "Badge", badge: "" }] },
      { ...PROPS, rows: [{ id: "a", title: "Facts", facts: "3 items" }] },
      { ...PROPS, rows: [{ id: "a", title: "Facts", facts: [{ label: "Items", value: "3" }] }] },
      { ...PROPS, rows: [{ id: "a", title: "Facts", facts: ["1", "2", "3", "4", "5"] }] },
      { ...PROPS, rows: [{ id: "x".repeat(129), title: "Long id" }] },
      { ...PROPS, searchPlaceholder: "x".repeat(129) },
      { label: "Which one?" },
    ];
    for (const props of cases) expect(readA2UiSurface(surfaceWith(props)), JSON.stringify(props).slice(0, 80)).toEqual(REFUSED);
  });

  it("its value is the picked row's id, a text: the reader refuses another kind in the model, and the value check refuses another kind given", () => {
    expect(readA2UiSurface(surfaceWith(PROPS, "b")).ok, "the catalogue declares SearchableRowPick").toBe(true);
    expect(readA2UiSurface(surfaceWith(PROPS, 7)).ok).toBe(false);
    expect(readA2UiSurface(surfaceWith(PROPS, { id: "b" })).ok).toBe(false);
    const read = readA2UiSurface(surfaceWith(PROPS));
    if (!read.ok) return;
    const node = (read.model.root as Any).children[0] as A2UiCustomNode;
    expect(a2uiCustomValueProblem(node, "a")).toBeNull();
    expect(a2uiCustomValueProblem(node, { id: "a", title: "Spring" })).not.toBeNull();
    expect(a2uiCustomValueProblem(node, "x".repeat(129))).not.toBeNull();
  });
});

const ONE_TEXT = { type: "object", properties: { picked: { type: "string", title: "Picked" } }, required: ["picked"] };
const DECLARATION = { name: "SearchableRowPick", props: PROPS };

describe("a step that names SearchableRowPick", () => {
  it("compiles to its surface against the product's catalogue", () => {
    const messages = translateComponentStepToA2Ui(SID, DECLARATION, ONE_TEXT);
    expect(messages, "the catalogue declares SearchableRowPick").not.toBeNull();
    const components = (messages![1] as Any).updateComponents.components as Any[];
    expect(components.find((c) => c.id === "component")).toMatchObject({ ...PROPS, component: "SearchableRowPick" });
    expect(translateComponentStepToA2Ui(SID, { name: "SearchableRowPick", props: { ...PROPS, rows: [{ title: "x" }] } }, ONE_TEXT)).toBeNull();
  });

  const RUN = "run-5649-s";
  const FALLBACK = "@cinatra-ai/agent-builder:schema-field-fallback";
  afterAll(async () => {
    await __disconnectSharedA2UiPublisher();
  });

  it("is published by the adapter as its surface, which the reader reads", async () => {
    const published: A2UiMessage[] = [];
    const adapter = new A2UiAdapter(RUN, RUN, async (m) => void published.push(m));
    (adapter.onInterrupt as (...a: unknown[]) => void)(ONE_TEXT, FALLBACK, {}, "wayflow-task-s1", undefined, undefined, DECLARATION);
    await new Promise((resolve) => setImmediate(resolve));
    await new Promise((resolve) => setImmediate(resolve));
    expect(published).toHaveLength(3);
    const kinds = ((published[1] as Any).updateComponents.components as Any[]).map((c) => c.component);
    expect(kinds, "the catalogue declares SearchableRowPick").toContain("SearchableRowPick");
    const read = readA2UiSurface(published.map((m) => readA2UiFrame(m, RUN)));
    expect(read.ok).toBe(true);
  });
});
