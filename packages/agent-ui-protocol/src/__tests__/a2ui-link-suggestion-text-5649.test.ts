// The host's custom component LinkSuggestionText in the product's surface
// catalogue (cinatra#5649, step 7): a text a person writes, with links the
// step gives it to pick from. The reader accepts it with well-formed
// properties and refuses unknown or malformed ones; its value is a text; a
// step that names it compiles to its surface and the adapter publishes it.
// Its data comes from the step only (static props or propsFrom); nothing here
// is keyed to a field name, a tool or a domain.
//
// red-first-expect: the catalogue declares LinkSuggestionText
import { afterAll, describe, expect, it } from "vitest";
import { A2UiAdapter, __disconnectSharedA2UiPublisher } from "../a2ui-adapter";
import { A2UI_ENVELOPE_VERSION, readA2UiFrame, type A2UiMessage } from "../a2ui-messages";
import { A2UI_DEFAULT_CATALOG_ID } from "../a2ui-translator";
import { a2uiCustomValueProblem, readA2UiSurface, translateComponentStepToA2Ui, type A2UiCustomNode } from "../a2ui-surface-reader";

type Any = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any
const SID = "run-5649-l:gate";
const frame = (kind: string, body: Any): Any => ({ kind, surfaceId: SID, message: { version: A2UI_ENVELOPE_VERSION, [kind]: { surfaceId: SID, ...body } } });
const LINKS = [
  { title: "Short call", url: "https://example.com/a" },
  { title: "Long call", url: "https://example.com/b" },
];
const PROPS = { label: "What should people do next?", description: "One line.", placeholder: "Write it here", pickPlaceholder: "Pick a link", linkPrefix: "Next: ", required: true, links: LINKS };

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

  it("the reader refuses unknown and malformed properties", () => {
    expect(readA2UiSurface(surfaceWith({})).ok, "the catalogue declares LinkSuggestionText").toBe(false);
    expect(readA2UiSurface(surfaceWith(PROPS)).ok, "the catalogue declares LinkSuggestionText").toBe(true);
    const cases: Any[] = [
      { ...PROPS, fetchFrom: "/api/anything" },
      { ...PROPS, label: "" },
      { ...PROPS, label: 7 },
      { ...PROPS, required: "yes" },
      { ...PROPS, links: "https://example.com/a" },
      { ...PROPS, links: [{ title: "No address" }] },
      { ...PROPS, links: [{ title: "Extra", url: "https://example.com/a", id: "x" }] },
      { ...PROPS, links: [{ title: "Script", url: "javascript:alert(1)" }] },
      { ...PROPS, links: [{ title: "Not a link", url: "example" }] },
      { ...PROPS, links: [{ title: "", url: "https://example.com/a" }] },
      { ...PROPS, linkPrefix: "x".repeat(129) },
      { label: "Next step" },
    ];
    for (const props of cases) expect(readA2UiSurface(surfaceWith(props)), JSON.stringify(props).slice(0, 80)).toEqual(REFUSED);
  });

  it("its value is a text: the reader refuses another kind in the model, and the value check refuses another kind given", () => {
    expect(readA2UiSurface(surfaceWith(PROPS, "Next: https://example.com/a")).ok, "the catalogue declares LinkSuggestionText").toBe(true);
    expect(readA2UiSurface(surfaceWith(PROPS, 7)).ok).toBe(false);
    expect(readA2UiSurface(surfaceWith(PROPS, { url: "https://example.com/a" })).ok).toBe(false);
    const read = readA2UiSurface(surfaceWith(PROPS));
    if (!read.ok) return;
    const node = (read.model.root as Any).children[0] as A2UiCustomNode;
    expect(a2uiCustomValueProblem(node, "my own words")).toBeNull();
    expect(a2uiCustomValueProblem(node, 7)).not.toBeNull();
    expect(a2uiCustomValueProblem(node, "x".repeat(2001))).not.toBeNull();
  });
});

const ONE_TEXT = { type: "object", properties: { nextStep: { type: "string", title: "Next step", maxLength: 2000 } }, required: ["nextStep"] };
const DECLARATION = { name: "LinkSuggestionText", props: PROPS };

describe("a step that names LinkSuggestionText", () => {
  it("compiles to its surface against the product's catalogue", () => {
    const messages = translateComponentStepToA2Ui(SID, DECLARATION, ONE_TEXT);
    expect(messages, "the catalogue declares LinkSuggestionText").not.toBeNull();
    const components = (messages![1] as Any).updateComponents.components as Any[];
    expect(components.find((c) => c.id === "component")).toMatchObject({ ...PROPS, component: "LinkSuggestionText" });
    expect(translateComponentStepToA2Ui(SID, { name: "LinkSuggestionText", props: { ...PROPS, links: [{ title: "x" }] } }, ONE_TEXT)).toBeNull();
  });

  const RUN = "run-5649-l";
  const FALLBACK = "@cinatra-ai/agent-builder:schema-field-fallback";
  afterAll(async () => {
    await __disconnectSharedA2UiPublisher();
  });

  it("is published by the adapter as its surface, which the reader reads", async () => {
    const published: A2UiMessage[] = [];
    const adapter = new A2UiAdapter(RUN, RUN, async (m) => void published.push(m));
    (adapter.onInterrupt as (...a: unknown[]) => void)(ONE_TEXT, FALLBACK, {}, "wayflow-task-l1", undefined, undefined, DECLARATION);
    await new Promise((resolve) => setImmediate(resolve));
    await new Promise((resolve) => setImmediate(resolve));
    expect(published).toHaveLength(3);
    const kinds = ((published[1] as Any).updateComponents.components as Any[]).map((c) => c.component);
    expect(kinds, "the catalogue declares LinkSuggestionText").toContain("LinkSuggestionText");
    const read = readA2UiSurface(published.map((m) => readA2UiFrame(m, RUN)));
    expect(read.ok).toBe(true);
  });
});
