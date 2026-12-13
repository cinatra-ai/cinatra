// The surface catalogue is one declared module (cinatra#5649): its id and its
// default and custom parts, from which the surface reader takes its component
// names and their property checks.
//
// red-first-expect: the catalogue names its components
// red-first-pin: the reader refuses a component that is not in the catalogue
import { describe, expect, it, vi } from "vitest";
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
  TextField: () => surfaceOf([{ id: "f", component: "TextField", label: "Zorbel", value: { path: "/f" } }], [], { f: "" }),
  CheckBox: () => surfaceOf([{ id: "k", component: "CheckBox", label: "Zorbel", value: { path: "/k" } }], [], { k: false }),
  LinkSuggestionText: () => surfaceOf([{ id: "l", component: "LinkSuggestionText", label: "Zorbel", links: [], value: { path: "/l" } }], [], { l: "" }),
  SearchableRowPick: () => surfaceOf([{ id: "s", component: "SearchableRowPick", label: "Zorbel", rows: [], value: { path: "/s" } }], [], { s: "" }),
  LabelledValuePick: () => surfaceOf([{ id: "v", component: "LabelledValuePick", label: "Zorbel", options: [], value: { path: "/v" } }], [], { v: "" }),
};

/** The default part of the catalogue: the four of the choice surface, then the two inputs (cinatra#5649). */
const DEFAULT_NAMES = ["Column", "Text", "ChoicePicker", "Button", "TextField", "CheckBox"];

describe("the catalogue module", () => {
  it("lists exactly the six default components, then the host's custom ones", async () => {
    const { catalogue } = await load();
    expect(catalogue.A2UI_SURFACE_CATALOGUE_COMPONENTS, "the catalogue names its components").toEqual([...DEFAULT_NAMES, "LinkSuggestionText", "SearchableRowPick", "LabelledValuePick"]);
    expect(Object.keys(catalogue.A2UI_SURFACE_CATALOGUE?.default ?? {})).toEqual(DEFAULT_NAMES);
    expect(Object.keys(catalogue.A2UI_SURFACE_CATALOGUE?.custom ?? { missing: true })).toEqual(["LinkSuggestionText", "SearchableRowPick", "LabelledValuePick"]);
  });

  it("declares the catalogue id every surface names", async () => {
    const { catalogue } = await load();
    expect(catalogue.A2UI_SURFACE_CATALOGUE?.id, "the catalogue names its components").toBe(A2UI_DEFAULT_CATALOG_ID);
  });

  it("gives a property check for each default component and none for any other value", async () => {
    const { catalogue } = await load();
    expect(typeof catalogue.defaultComponentCheck, "the catalogue names its components").toBe("function");
    for (const name of DEFAULT_NAMES) expect(typeof catalogue.defaultComponentCheck!(name), name).toBe("function");
    for (const other of ["Slider", "__proto__", "constructor", "toString", "", 7, null, undefined]) expect(catalogue.defaultComponentCheck!(other)).toBeUndefined();
  });

  it("is served through the reader's public entry", async () => {
    const { catalogue } = await load();
    const viaPublic = (await import(/* @vite-ignore */ "@cinatra-ai/agent-ui-protocol/surface-reader").catch(() => ({}))) as Partial<typeof Reader>;
    expect(viaPublic.A2UI_SURFACE_CATALOGUE, "the catalogue names its components").toBeDefined();
    expect(viaPublic.A2UI_SURFACE_CATALOGUE).toBe(catalogue.A2UI_SURFACE_CATALOGUE);
    expect(viaPublic.A2UI_SURFACE_CATALOGUE_COMPONENTS).toBe(catalogue.A2UI_SURFACE_CATALOGUE_COMPONENTS);
  });
});

describe("the catalogue cannot be changed at run time", () => {
  it("the catalogue, its default part and its custom part are frozen", async () => {
    const { catalogue } = await load();
    expect(catalogue.A2UI_SURFACE_CATALOGUE, "the catalogue names its components").toBeDefined();
    expect(Object.isFrozen(catalogue.A2UI_SURFACE_CATALOGUE)).toBe(true);
    expect(Object.isFrozen(catalogue.A2UI_SURFACE_CATALOGUE!.default)).toBe(true);
    expect(Object.isFrozen(catalogue.A2UI_SURFACE_CATALOGUE!.custom)).toBe(true);
  });

  it("adding or replacing a member, a part or the id throws and changes nothing the reader accepts", async () => {
    const { catalogue, reader } = await load();
    expect(catalogue.A2UI_SURFACE_CATALOGUE, "the catalogue names its components").toBeDefined();
    const cat = catalogue.A2UI_SURFACE_CATALOGUE as unknown as Any;
    const acceptAll = (_c: unknown, cid: string) => ({ component: "Column", id: cid, children: [] });
    // This module is strict, so each assignment to a frozen object throws.
    expect(() => {
      cat.default.Evil = acceptAll;
    }).toThrow(TypeError);
    expect(() => {
      cat.custom.Evil = { properties: null };
    }).toThrow(TypeError);
    expect(() => {
      cat.default.Column = acceptAll;
    }).toThrow(TypeError);
    expect(() => {
      cat.default = { Evil: acceptAll };
    }).toThrow(TypeError);
    expect(() => {
      cat.id = "elsewhere";
    }).toThrow(TypeError);
    expect(cat.id).toBe(A2UI_DEFAULT_CATALOG_ID);
    expect(reader.readA2UiSurface!(surfaceOf([{ id: "x", component: "Evil" }]))).toEqual({ ok: false, reason: "component x is a component this stage does not read" });
    expect(reader.readA2UiSurface!(surfaceOf([{ id: "x", component: "Column", children: [], extra: 1 }]))).toEqual({
      ok: false,
      reason: "component x has a property this stage does not read",
    });
    const elsewhere = surfaceOf([]);
    elsewhere[0] = frame("createSurface", { catalogId: "elsewhere" });
    expect(reader.readA2UiSurface!(elsewhere)).toEqual({ ok: false, reason: "the surface uses another catalog" });
  });

  it("the reader refuses a name that is only in the custom part (it reads the default part only)", async () => {
    // A copy of the reader module loaded with a no-op Object.freeze, so that a
    // custom entry can be added to its catalogue: the reader still refuses it.
    vi.resetModules();
    const freeze = vi.spyOn(Object, "freeze").mockImplementation(((o: unknown) => o) as typeof Object.freeze);
    const readerPath = "../a2ui-surface-reader";
    let fresh: Partial<typeof Reader>;
    try {
      fresh = (await import(/* @vite-ignore */ readerPath).catch(() => ({}))) as Partial<typeof Reader>;
    } finally {
      freeze.mockRestore();
      vi.resetModules();
    }
    expect(fresh.A2UI_SURFACE_CATALOGUE, "the catalogue names its components").toBeDefined();
    (fresh.A2UI_SURFACE_CATALOGUE!.custom as Any).MadeUpCustom = { properties: null };
    expect(Object.keys(fresh.A2UI_SURFACE_CATALOGUE!.custom)).toEqual(["LinkSuggestionText", "SearchableRowPick", "LabelledValuePick", "MadeUpCustom"]);
    expect(fresh.readA2UiSurface!(surfaceOf([{ id: "x", component: "MadeUpCustom" }]))).toEqual({
      ok: false,
      reason: "component x is a component this stage does not read",
    });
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
    for (const component of ["Slider", "DateTimeInput", "__proto__", "constructor", "toString", "column", 7, null]) {
      const read = reader.readA2UiSurface!(surfaceOf([{ id: "x", component }]));
      expect(read, String(component)).toEqual({ ok: false, reason: "component x is a component this stage does not read" });
    }
    const noName = reader.readA2UiSurface!(surfaceOf([{ id: "x" }]));
    expect(noName).toEqual({ ok: false, reason: "component x is a component this stage does not read" });
  });
});
