// The surface catalogue's custom part and the compiler of a step that names one
// of its components live beside the form compiler (cinatra#5649), in the module
// the server already loads; the reader takes that custom part into its
// catalogue and serves the compiler as before. The compiler keeps to the
// reader's rules in its own code: every surface it emits is one the reader
// reads, and where the reader would refuse the surface it emits none. Made-up
// names only, beside the product's own components.
//
// red-first-expect: the compiler lives beside the form compiler
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { z } from "zod";
import { A2UI_ENVELOPE_VERSION } from "../a2ui-messages";
import { A2UI_DEFAULT_CATALOG_ID } from "../a2ui-translator";
import type * as Translator from "../a2ui-choice-translator";
import type * as Reader from "../a2ui-surface-reader";

// Loaded inside the tests so that this file still loads where an export does
// not exist yet; each test then fails by its assertion.
async function load(): Promise<{ t: typeof Translator; r: typeof Reader }> {
  const translatorPath = "../a2ui-choice-translator";
  const readerPath = "../a2ui-surface-reader";
  const t = (await import(/* @vite-ignore */ translatorPath).catch(() => ({}))) as Partial<typeof Translator>;
  const r = (await import(/* @vite-ignore */ readerPath)) as typeof Reader;
  expect(t.translateComponentStepToA2Ui, "the compiler lives beside the form compiler").toBeTypeOf("function");
  expect(t.A2UI_SURFACE_CUSTOM_COMPONENTS, "the compiler lives beside the form compiler").toBeTypeOf("object");
  return { t: t as typeof Translator, r };
}

type Any = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any
const SID = "run-5649-c:gate";
const ONE_TEXT = { type: "object", properties: { picked: { type: "string", title: "Picked" } } };
const framesOf = (messages: Any[], sid = SID) => messages.map((message) => ({ kind: Object.keys(message).find((k) => k !== "version"), surfaceId: sid, message }));

/** The surface the compiler lays out for a component, built by hand, so the reader can judge what the compiler would not emit. */
function laidOut(sid: string, name: string, props: Any, empty: unknown): Any[] {
  const body = (kind: string, rest: Any): Any => ({ version: A2UI_ENVELOPE_VERSION, [kind]: { surfaceId: sid, ...rest } });
  return framesOf(
    [
      body("createSurface", { catalogId: A2UI_DEFAULT_CATALOG_ID, sendDataModel: true }),
      body("updateComponents", {
        components: [
          { id: "root", component: "Column", children: ["component", "submit-btn"] },
          { ...props, id: "component", component: name, value: { path: "/values/0" } },
          { id: "submit-btn-label", component: "Text", text: "Continue" },
          { id: "submit-btn", component: "Button", child: "submit-btn-label", variant: "primary", action: { event: { name: "submit", context: { names: { path: "/names" } } } } },
        ],
      }),
      body("updateDataModel", { path: "/", value: { names: ["picked"], values: [empty] } }),
    ],
    sid,
  );
}

describe("the custom part and the compiler live beside the form compiler", () => {
  it("the reader's catalogue takes the custom part from there, and the reader serves the same compiler", async () => {
    const { t, r } = await load();
    expect(Object.keys(t.A2UI_SURFACE_CUSTOM_COMPONENTS)).toEqual(["LinkSuggestionText", "LabelledValuePick"]);
    expect(Object.keys(r.A2UI_SURFACE_CATALOGUE.custom)).toEqual(Object.keys(t.A2UI_SURFACE_CUSTOM_COMPONENTS));
    for (const [name, declared] of Object.entries(t.A2UI_SURFACE_CUSTOM_COMPONENTS)) {
      expect((r.A2UI_SURFACE_CATALOGUE.custom as Record<string, unknown>)[name], name).toBe(declared);
    }
    expect(Object.isFrozen(t.A2UI_SURFACE_CUSTOM_COMPONENTS)).toBe(true);
    expect(Object.isFrozen(r.A2UI_SURFACE_CATALOGUE.custom)).toBe(true);
    expect(r.translateComponentStepToA2Ui).toBe(t.translateComponentStepToA2Ui);
    expect(r.readA2UiComponentStepDeclaration).toBe(t.readA2UiComponentStepDeclaration);
    expect(Object.keys(t.A2UI_DEFAULT_COMPONENT_NAMES)).toEqual(Object.keys(r.A2UI_SURFACE_CATALOGUE.default));
  });

  it("its module imports only the messages, the translator's catalog id and zod", async () => {
    await load();
    const source = readFileSync(join(dirname(fileURLToPath(import.meta.url)), "..", "a2ui-choice-translator.ts"), "utf8");
    const specifiers = [...source.matchAll(/\bfrom\s+"([^"]+)"/g), ...source.matchAll(/\bimport\(\s*"([^"]+)"/g)].map((m) => m[1]!);
    expect([...new Set(specifiers)].sort()).toEqual(["./a2ui-messages", "./a2ui-translator", "zod"]);
  });
});

describe("the compiler keeps to the reader's rules in its own code", () => {
  it("each of the product's components compiles, by default against the product's catalogue, to a surface the reader reads", async () => {
    const { t, r } = await load();
    for (const declaration of [
      { name: "LinkSuggestionText", props: { label: "Next step", links: [{ title: "A call", url: "https://example.com/a" }] } },
      { name: "LabelledValuePick", props: { label: "Which value?", options: [{ value: "first", label: "First" }] } },
    ]) {
      const messages = t.translateComponentStepToA2Ui(SID, declaration, ONE_TEXT) as Any[] | null;
      expect(messages, declaration.name).not.toBeNull();
      const read = r.readA2UiSurface(framesOf(messages!));
      expect(read.ok ? "read" : read.reason, declaration.name).toBe("read");
    }
  });

  it("emits no surface where the reader refuses the same layout: a surface id above its bound", async () => {
    const { t, r } = await load();
    const props = { label: "Which value?", options: [] };
    const long = "s".repeat(r.A2UI_SURFACE_BOUNDS.idLength + 1);
    expect(r.readA2UiSurface(laidOut(long, "LabelledValuePick", props, "")).ok).toBe(false);
    expect(t.translateComponentStepToA2Ui(long, { name: "LabelledValuePick", props }, ONE_TEXT)).toBeNull();
    const longest = "s".repeat(r.A2UI_SURFACE_BOUNDS.idLength);
    expect(r.readA2UiSurface(laidOut(longest, "LabelledValuePick", props, "")).ok).toBe(true);
    expect(t.translateComponentStepToA2Ui(longest, { name: "LabelledValuePick", props }, ONE_TEXT)).not.toBeNull();
  });

  it("emits no surface where the reader refuses the same layout: an empty value its value schema refuses, more keys than a component may have", async () => {
    const { t, r } = await load();
    const loose = z.object({}).catchall(z.string()) as unknown as Reader.A2UiCustomComponent["properties"];
    const catalogue = {
      ...r.A2UI_SURFACE_CATALOGUE,
      custom: {
        // Its empty value is not one its value schema accepts.
        BrambleNote: { properties: z.strictObject({ caption: z.string() }), value: z.string().min(1), empty: "" },
        // Takes any number of text properties.
        WickerList: { properties: loose, value: z.string(), empty: "" },
      },
    } as unknown as Reader.A2UiSurfaceCatalogue;
    expect(r.readA2UiSurface(laidOut(SID, "BrambleNote", { caption: "c" }, ""), catalogue)).toEqual({ ok: false, reason: "the value of component component is not a value its schema accepts" });
    expect(t.translateComponentStepToA2Ui(SID, { name: "BrambleNote", props: { caption: "c" } }, ONE_TEXT, catalogue)).toBeNull();
    const keys = (n: number) => Object.fromEntries(Array.from({ length: n }, (_, i) => [`k${i}`, "v"]));
    // A component's message holds its properties and its id, kind and value: at most a list's bound of keys.
    const most = r.A2UI_SURFACE_BOUNDS.items - 3;
    expect(r.readA2UiSurface(laidOut(SID, "WickerList", keys(most + 1), ""), catalogue)).toEqual({ ok: false, reason: `component component has more than ${r.A2UI_SURFACE_BOUNDS.items} keys` });
    expect(t.translateComponentStepToA2Ui(SID, { name: "WickerList", props: keys(most + 1) }, ONE_TEXT, catalogue)).toBeNull();
    expect(r.readA2UiSurface(laidOut(SID, "WickerList", keys(most), ""), catalogue).ok).toBe(true);
    const messages = t.translateComponentStepToA2Ui(SID, { name: "WickerList", props: keys(most) }, ONE_TEXT, catalogue) as Any[] | null;
    expect(messages).not.toBeNull();
    expect(r.readA2UiSurface(framesOf(messages!), catalogue).ok).toBe(true);
  });
});
