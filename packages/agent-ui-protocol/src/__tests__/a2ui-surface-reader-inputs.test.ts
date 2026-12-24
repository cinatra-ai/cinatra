// The checkbox of the catalogue's default part (cinatra#5649) as the surface
// reader reads it, and its value as resolveA2UiAction answers it. Made-up
// surfaces only.
//
// red-first-expect: is not a binding to the data model
import { describe, expect, it } from "vitest";
import { A2UI_ENVELOPE_VERSION } from "../a2ui-messages";
import { A2UI_DEFAULT_CATALOG_ID } from "../a2ui-translator";
import type * as Reader from "../a2ui-surface-reader";

// Loaded inside the tests so that this file still loads where an export does
// not exist yet; each test then fails by its assertion.
async function load(): Promise<Partial<typeof Reader>> {
  const modulePath = "../a2ui-surface-reader";
  return (await import(/* @vite-ignore */ modulePath).catch(() => ({}))) as Partial<typeof Reader>;
}

type Any = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any
const SID = "run-9:form";
const frame = (kind: string, body: Any): Any => ({
  kind,
  surfaceId: SID,
  message: { version: A2UI_ENVELOPE_VERSION, [kind]: { surfaceId: SID, ...body } },
});

const baseComponents = (): Any[] => [
  { id: "root", component: "Column", children: ["agree", "copy", "go"] },
  { id: "agree", component: "CheckBox", label: "Keep the plinth", value: { "@path": "/form/agree" } },
  { id: "copy", component: "CheckBox", label: { "@path": "/copyLabel" }, value: { "@path": "/form/copy" } },
  { id: "go", component: "Button", child: "go-label", variant: "primary", action: { event: { name: "send", context: { agree: { "@path": "/form/agree" } } } } },
  { id: "go-label", component: "Text", text: "Send" },
];
const baseData = (): Any => ({ form: { agree: false, copy: true }, copyLabel: "Send a zorbel copy", other: "x" });
const surface = (edit: (c: Any[], d: Any) => void = () => {}) => {
  const c = baseComponents();
  const d = baseData();
  edit(c, d);
  return [frame("createSurface", { catalogId: A2UI_DEFAULT_CATALOG_ID }), frame("updateComponents", { components: c }), frame("updateDataModel", { path: "/", value: d })];
};
const byId = (c: Any[], id: string) => c.find((x) => x.id === id)!;

async function read(frames: unknown) {
  const { readA2UiSurface } = await load();
  expect(typeof readA2UiSurface).toBe("function");
  return readA2UiSurface!(frames);
}

describe("a well-formed surface of checkboxes", () => {
  it("is read with each checkbox's label, value path and value", async () => {
    const out = await read(surface((_c, d) => (d.form.agree = true)));
    if (!out.ok) expect.fail(out.reason);
    const root = out.model.root;
    expect(root.component).toBe("Column");
    const [agree, copy] = root.component === "Column" ? root.children : [];
    expect(agree).toEqual({ component: "CheckBox", id: "agree", label: "Keep the plinth", valuePath: "/form/agree", value: true, writes: 1 });
    expect(copy).toEqual({ component: "CheckBox", id: "copy", label: "Send a zorbel copy", valuePath: "/form/copy", value: true, writes: 1 });
  });
});

describe("each checkbox counts the data model updates that wrote its value, from the frames alone", () => {
  const writesOf = async (frames: unknown) => {
    const out = await read(frames);
    if (!out.ok) expect.fail(out.reason);
    const root = out.model.root;
    return Object.fromEntries((root.component === "Column" ? root.children : []).flatMap((n) => (n.component === "CheckBox" ? [[n.id, n.writes]] : [])));
  };
  const update = (edit: (c: Any[]) => void = () => {}) => {
    const c = baseComponents();
    edit(c);
    return frame("updateComponents", { components: c });
  };
  const rebind = (path: string) => update((c) => (byId(c, "agree").value = { "@path": path }));
  const data = (edit: (d: Any) => void = () => {}) => {
    const d = baseData();
    edit(d);
    return frame("updateDataModel", { path: "/", value: d });
  };
  const create = surface()[0];

  it("each update of the whole model counts once for every checkbox; a component update counts nothing", async () => {
    expect(await writesOf([create, update(), data()]), "the number of whole-model writes").toEqual({ agree: 1, copy: 1 });
    expect(await writesOf([create, update(), data(), update(), update((c) => (byId(c, "agree").label = "Keep the zorbel"))]), "the number of whole-model writes").toEqual({ agree: 1, copy: 1 });
    expect(await writesOf([create, data(), update(), data(), data((d) => (d.form.agree = true))]), "the number of whole-model writes").toEqual({ agree: 3, copy: 3 });
  });

  it("a rebinding and back counts no write; a write while it was bound elsewhere counts", async () => {
    expect(await writesOf([create, update(), data(), rebind("/form/other"), rebind("/form/agree")])).toEqual({ agree: 1, copy: 1 });
    const withOther = (d: Any) => (d.form.other = false);
    expect(await writesOf([create, update(), data(withOther), rebind("/form/other"), data(withOther), rebind("/form/agree")])).toEqual({ agree: 2, copy: 2 });
  });

  it("the same frames give the same counts, read again or as a copy", async () => {
    const frames = [create, update(), data(), data()];
    expect(await writesOf(frames)).toEqual(await writesOf(structuredClone(frames)));
  });
});

const B = { textLength: 2000 };

const malformed: [string, (c: Any[], d: Any) => void][] = [
  ["a checkbox with a property it does not have", (c) => (byId(c, "agree").variant = "switch")],
  ["a checkbox with a weight (not read in this stage)", (c) => (byId(c, "agree").weight = 1)],
  ["a checkbox with a check (this stage reads none on it)", (c) => (byId(c, "agree")["@checks"] = [{ condition: { "@call": "required", args: { value: { "@path": "/form/agree" } } }, message: "x" }])],
  ["a checkbox without a label", (c) => delete byId(c, "agree").label],
  ["a label that is no string", (c) => (byId(c, "agree").label = 7)],
  ["a label over its bound", (c) => (byId(c, "agree").label = "x".repeat(B.textLength + 1))],
  ["a checkbox with a literal value", (c) => (byId(c, "agree").value = true)],
  ["a checkbox without a value", (c) => delete byId(c, "agree").value],
  ["a value that does not resolve", (_c, d) => delete d.form.agree],
  ["a checkbox holding no boolean", (_c, d) => (d.form.agree = "yes")],
  ["a checkbox holding null", (_c, d) => (d.form.agree = null)],
  // Value places
  ["two inputs on one value", (c) => (byId(c, "copy").value = { "@path": "/form/agree" })],
  ["an action that binds a part of an input's value holder", (c) => (byId(c, "go").action.event.context.all = { "@path": "/form" })],
];

describe("each malformed input yields cannot be shown and no exception", () => {
  for (const [name, edit] of malformed) {
    it(name, async () => {
      // The reader never throws: a throw fails this test.
      const out = await read(surface(edit));
      expect(out.ok, name).toBe(false);
      if (!out.ok) expect(out.reason).toMatch(/\S/);
    });
  }

  it("an unknown property is refused with its own reason; a text field and a date input beside the checkboxes are read", async () => {
    expect(await read(surface((c) => (byId(c, "agree").extra = 1)))).toEqual({ ok: false, reason: "component agree has a property this stage does not read" });
    const out = await read(
      surface((c, d) => {
        byId(c, "root").children.push("name", "day");
        c.push({ id: "name", component: "TextField", label: "Name", value: { "@path": "/other" } });
        c.push({ id: "day", component: "DateTimeInput", label: "Day", enableDate: true, value: { "@path": "/form/day" } });
        d.form.day = "2026-03-04";
      }),
    );
    if (!out.ok) expect.fail(out.reason);
    expect(out.model.root.component === "Column" && out.model.root.children.map((n) => n.component)).toEqual(["CheckBox", "CheckBox", "Button", "TextField", "DateTimeInput"]);
  });

  it("a button whose child is an input, or a container holding one, is refused: a button holds text only", async () => {
    const reason = { ok: false, reason: "the child of component go is not a Text" };
    // The input (or the container holding it) moves from the root's children into the button, in the label's place.
    const asChild = (moved: string, child: string, extra: Any[] = []) =>
      surface((c) => {
        byId(c, "root").children = byId(c, "root").children.filter((x: string) => x !== moved);
        byId(c, "go").child = child;
        c.splice(c.findIndex((x) => x.id === "go-label"), 1, ...extra);
      });
    expect(await read(asChild("agree", "agree"))).toEqual(reason);
    expect(await read(asChild("copy", "box", [{ id: "box", component: "Column", children: ["copy"] }]))).toEqual(reason);
  });
});

describe("the action answers the surface's checkboxes", () => {
  async function model(edit?: (c: Any[], d: Any) => void) {
    const out = await read(surface(edit));
    if (!out.ok) expect.fail(out.reason);
    return out.model;
  }

  it("returns every checkbox's value: the given one, else the data model's; a binding of the action takes the given value", async () => {
    const { resolveA2UiAction } = await load();
    const m = await model();
    expect(resolveA2UiAction!(m, "go", [], [{ path: "/form/agree", value: true }])).toEqual({
      ok: true,
      name: "send",
      context: [{ key: "agree", value: true }],
      fields: [
        { path: "/form/agree", value: true },
        { path: "/form/copy", value: true },
      ],
    });
  });

  const refused: [string, { path: string; value: unknown }[]][] = [
    ["a value for no input", [{ path: "/other", value: true }]],
    ["a value given twice", [{ path: "/form/agree", value: true }, { path: "/form/agree", value: false }]],
    ["a value of another kind", [{ path: "/form/agree", value: "yes" }]],
  ];
  for (const [name, values] of refused) {
    it(`${name} is refused, never thrown`, async () => {
      const { resolveA2UiAction } = await load();
      const m = await model();
      const call = () => resolveA2UiAction!(m, "go", [], values);
      expect(call).not.toThrow();
      expect(call().ok, name).toBe(false);
    });
  }

  it("a value of another kind is a problem of its input; a boolean is none", async () => {
    const { a2uiFieldProblem } = await load();
    const m = await model();
    const agree = m.root.component === "Column" ? m.root.children[0] : null;
    if (agree?.component !== "CheckBox") expect.fail("no checkbox");
    expect(a2uiFieldProblem!(agree, true)).toBeNull();
    expect(a2uiFieldProblem!(agree, "yes")).toMatch(/is not a boolean/);
  });

  it("a surface at the component limit, all but five of its components checkboxes, submits a value for every one", async () => {
    const { A2UI_SURFACE_BOUNDS: bounds, resolveA2UiAction } = await load();
    expect(bounds).toBeDefined();
    const count = bounds!.components - 5; // root, two columns, the button and its label
    expect(count).toBeGreaterThan(bounds!.items);
    const ids = Array.from({ length: count }, (_, i) => `k${i}`);
    const components: Any[] = [
      { id: "root", component: "Column", children: ["col-a", "col-b", "go"] },
      { id: "col-a", component: "Column", children: ids.slice(0, bounds!.items) },
      { id: "col-b", component: "Column", children: ids.slice(bounds!.items) },
      ...ids.map((id) => ({ id, component: "CheckBox", label: `Box ${id}`, value: { "@path": `/form/${id}` } })),
      { id: "go", component: "Button", child: "go-label", action: { event: { name: "send", context: { first: { "@path": "/form/k0" } } } } },
      { id: "go-label", component: "Text", text: "Send" },
    ];
    expect(components).toHaveLength(bounds!.components);
    const frames = [
      frame("createSurface", { catalogId: A2UI_DEFAULT_CATALOG_ID }),
      frame("updateComponents", { components }),
      frame("updateDataModel", { path: "/", value: { form: Object.fromEntries(ids.map((id) => [id, false])) } }),
    ];
    const out = await read(frames);
    if (!out.ok) expect.fail(out.reason);
    const values = ids.map((id) => ({ path: `/form/${id}`, value: true }));
    const action = resolveA2UiAction!(out.model, "go", [], values);
    if (!action.ok) expect.fail(action.reason);
    expect(action.fields).toEqual(values);
    expect(action.context).toEqual([{ key: "first", value: true }]);
  });
});
