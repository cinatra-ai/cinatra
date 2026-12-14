// The host's custom component LinkSuggestionText in the product's surface
// catalogue (cinatra#5649): a text a person writes, with links the step gives
// it to pick from. The reader accepts it with well-formed properties and
// refuses unknown or malformed ones, an address of another scheme than http(s)
// included; its value is a text; a step that names it compiles to its surface.
// Its data comes from the step only; nothing here is keyed to a field name, a
// tool or a domain.
//
// red-first-expect: the catalogue declares LinkSuggestionText
import { describe, expect, it } from "vitest";
import { A2UI_ENVELOPE_VERSION } from "../a2ui-messages";
import { A2UI_DEFAULT_CATALOG_ID } from "../a2ui-translator";
import { a2uiCustomValueProblem, readA2UiSurface, translateComponentStepToA2Ui, type A2UiCustomNode } from "../a2ui-surface-reader";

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
      // A required mark is no property: a component step whose property is required gives no surface.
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
    const notText = { ok: false, reason: "the value of component l is not a value its schema accepts" };
    expect(readA2UiSurface(surfaceWith(PROPS, 7))).toEqual(notText);
    expect(readA2UiSurface(surfaceWith(PROPS, { url: "https://example.com/a" }))).toEqual(notText);
    const read = readA2UiSurface(surfaceWith(PROPS));
    if (!read.ok) return;
    const node = (read.model.root as Any).children[0] as A2UiCustomNode;
    expect(a2uiCustomValueProblem(node, "my own words")).toBeNull();
    expect(a2uiCustomValueProblem(node, 7)).toBe("the value is not a value its schema accepts");
    expect(a2uiCustomValueProblem(node, "x".repeat(2001))).toBe("a string of the value is not a string of at most 2000 characters");
  });
});

const ONE_TEXT = { type: "object", properties: { nextStep: { type: "string", title: "Next step" } } };
const DECLARATION = { name: "LinkSuggestionText", props: PROPS };
const framesOf = (messages: Any[]) => messages.map((message) => ({ kind: Object.keys(message).find((k) => k !== "version"), surfaceId: SID, message }));

/** A step that compiles: its surface is emitted and the reader reads it. */
function compiled(props: Any, label: string): Any[] {
  const messages = translateComponentStepToA2Ui(SID, { name: "LinkSuggestionText", props }, ONE_TEXT) as Any[] | null;
  expect(messages, label).not.toBeNull();
  const read = readA2UiSurface(framesOf(messages!));
  expect(read.ok ? "read" : read.reason, label).toBe("read");
  return messages!;
}

describe("a step that names LinkSuggestionText", () => {
  it("compiles to its surface against the product's catalogue, and to none for properties the schema refuses", () => {
    const messages = compiled(PROPS, "the catalogue declares LinkSuggestionText");
    const components = (messages[1] as Any).updateComponents.components as Any[];
    expect(components.find((c) => c.id === "component")).toMatchObject({ ...PROPS, component: "LinkSuggestionText" });
    compiled({ label: "Next step", links: [] }, "the smallest properties");
    expect(translateComponentStepToA2Ui(SID, { name: "LinkSuggestionText", props: { ...PROPS, links: [{ title: "x" }] } }, ONE_TEXT)).toBeNull();
    expect(translateComponentStepToA2Ui(SID, { name: "LinkSuggestionText", props: { ...PROPS, links: [{ title: "x", url: "javascript:alert(1)" }] } }, ONE_TEXT)).toBeNull();
  });

  it("compiles to no surface when the step's property is required: nothing on this road checks it", () => {
    compiled(PROPS, "the catalogue declares LinkSuggestionText");
    expect(translateComponentStepToA2Ui(SID, DECLARATION, { ...ONE_TEXT, required: ["nextStep"] })).toBeNull();
  });
});
