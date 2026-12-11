// The surface catalogue is one declared module (cinatra#5649): its id and its
// default and custom parts, from which the surface reader takes its component
// names and their property checks.
//
// red-first-expect: the catalogue names its components
// red-first-pin: the reader refuses a component that is not in the catalogue
import { describe, expect, it } from "vitest";
import { A2UI_ENVELOPE_VERSION } from "../a2ui-messages";
import { A2UI_DEFAULT_CATALOG_ID } from "../a2ui-translator";
import type * as Reader from "../a2ui-surface-reader";

// The catalogue is declared in the surface reader's own module. Loaded inside
// the tests so that this file still loads where an export does not exist yet;
// each test then fails by its assertion.
async function load(): Promise<{ catalogue: Partial<typeof Reader>; reader: Partial<typeof Reader> }> {
  const readerPath = "../a2ui-surface-reader";
  const reader = (await import(/* @vite-ignore */ readerPath).catch(() => ({}))) as Partial<typeof Reader>;
  return { catalogue: reader, reader };
}

type Any = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any
const SID = "run-7:gate";
const frame = (kind: string, body: Any): Any => ({
  kind,
  surfaceId: SID,
  message: { version: A2UI_ENVELOPE_VERSION, [kind]: { surfaceId: SID, ...body } },
});
/** A surface whose root Column holds the given components (their ids listed as its children). */
const surfaceOf = (children: Any[], more: Any[] = [], data: Any = {}) => [
  frame("createSurface", { catalogId: A2UI_DEFAULT_CATALOG_ID }),
  frame("updateComponents", { components: [{ id: "root", component: "Column", children: children.map((c) => c.id) }, ...children, ...more] }),
  frame("updateDataModel", { path: "/", value: data }),
];

/** The smallest surface that holds one component of each name. */
const SMALLEST: Record<string, () => unknown[]> = {
  Column: () => surfaceOf([{ id: "inner", component: "Column", children: [] }]),
  Text: () => surfaceOf([{ id: "t", component: "Text", text: "Zorbel" }]),
  ChoicePicker: () => surfaceOf([{ id: "p", component: "ChoicePicker", options: [{ label: "Zorbel", value: "z" }], value: [] }]),
  Button: () =>
    surfaceOf([{ id: "b", component: "Button", child: "b-label", action: { event: { name: "go" } } }], [{ id: "b-label", component: "Text", text: "Go" }]),
};

describe("the catalogue module", () => {
  it("lists exactly the four default components and no custom one", async () => {
    const { catalogue } = await load();
    expect(catalogue.A2UI_SURFACE_CATALOGUE_COMPONENTS, "the catalogue names its components").toEqual(["Column", "Text", "ChoicePicker", "Button"]);
    expect(Object.keys(catalogue.A2UI_SURFACE_CATALOGUE?.default ?? {})).toEqual(["Column", "Text", "ChoicePicker", "Button"]);
    expect(Object.keys(catalogue.A2UI_SURFACE_CATALOGUE?.custom ?? { missing: true })).toEqual([]);
  });

  it("declares the catalogue id every surface names", async () => {
    const { catalogue } = await load();
    expect(catalogue.A2UI_SURFACE_CATALOGUE?.id, "the catalogue names its components").toBe(A2UI_DEFAULT_CATALOG_ID);
  });

  it("gives a property check for each default component and none for any other value", async () => {
    const { catalogue } = await load();
    expect(typeof catalogue.defaultComponentCheck, "the catalogue names its components").toBe("function");
    for (const name of ["Column", "Text", "ChoicePicker", "Button"]) expect(typeof catalogue.defaultComponentCheck!(name)).toBe("function");
    for (const other of ["TextField", "__proto__", "constructor", "toString", "", 7, null, undefined]) expect(catalogue.defaultComponentCheck!(other)).toBeUndefined();
  });

  it("is served through the reader's public entry", async () => {
    const { catalogue } = await load();
    const viaPublic = (await import(/* @vite-ignore */ "@cinatra-ai/agent-ui-protocol/surface-reader").catch(() => ({}))) as Partial<typeof Reader>;
    expect(viaPublic.A2UI_SURFACE_CATALOGUE, "the catalogue names its components").toBeDefined();
    expect(viaPublic.A2UI_SURFACE_CATALOGUE).toBe(catalogue.A2UI_SURFACE_CATALOGUE);
    expect(viaPublic.A2UI_SURFACE_CATALOGUE_COMPONENTS).toBe(catalogue.A2UI_SURFACE_CATALOGUE_COMPONENTS);
  });
});

describe("the reader reads the catalogue", () => {
  it("the reader accepts each component of the catalogue", async () => {
    const { catalogue, reader } = await load();
    const names = catalogue.A2UI_SURFACE_CATALOGUE_COMPONENTS;
    expect(names, "the catalogue names its components").toBeDefined();
    expect(Object.keys(SMALLEST).sort()).toEqual([...names!].sort());
    for (const name of names!) {
      const frames = SMALLEST[name]!();
      const read = reader.readA2UiSurface!(frames);
      expect(read.ok, `${name}: ${read.ok ? "accepted" : read.reason}`).toBe(true);
    }
  });

  it("the reader refuses a component that is not in the catalogue", async () => {
    const { reader } = await load();
    for (const component of ["TextField", "DateTimeInput", "__proto__", "constructor", "toString", "column", 7, null]) {
      const read = reader.readA2UiSurface!(surfaceOf([{ id: "x", component }]));
      expect(read, String(component)).toEqual({ ok: false, reason: "component x is a component this stage does not read" });
    }
    const noName = reader.readA2UiSurface!(surfaceOf([{ id: "x" }]));
    expect(noName).toEqual({ ok: false, reason: "component x is a component this stage does not read" });
  });
});
