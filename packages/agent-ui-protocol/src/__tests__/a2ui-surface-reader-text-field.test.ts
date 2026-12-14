// The text field of the catalogue's default part (cinatra#5649) as the surface
// reader reads it, its checks, and its value as resolveA2UiAction answers it.
// It is an input as the checkbox is: the same value binding, the same count of
// data model writes to its path. Made-up surfaces only. A length or numeric
// check is read as the installed catalog's schema states it: with a `min`, a
// `max` or both, never with neither.
//
// red-first-expect: needs a minimum or a maximum
import { readFileSync } from "node:fs";
import * as path from "node:path";
import { describe, expect, it } from "vitest";
import { installedUpstreamFolder } from "./upstream-spec-support";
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

const req = (path: string, message = "Fill this in.") => ({ condition: { call: "required", args: { value: { path } } }, message });

const baseComponents = (): Any[] => [
  { id: "root", component: "Column", children: ["name", "note", "count", "agree", "go"] },
  { id: "name", component: "TextField", label: "Zorbel name", value: { path: "/form/name" }, checks: [req("/form/name")] },
  { id: "note", component: "TextField", label: "Plinth note", variant: "longText", value: { path: "/form/note" } },
  { id: "count", component: "TextField", label: "Zorbel count", variant: "number", value: { path: "/form/count" } },
  { id: "agree", component: "CheckBox", label: "Keep the plinth", value: { path: "/form/agree" } },
  { id: "go", component: "Button", child: "go-label", variant: "primary", action: { event: { name: "send", context: { name: { path: "/form/name" } } } } },
  { id: "go-label", component: "Text", text: "Send" },
];
const baseData = (): Any => ({ form: { name: "", note: "", count: "", agree: false }, other: "x" });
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

async function model(edit?: (c: Any[], d: Any) => void) {
  const out = await read(surface(edit));
  if (!out.ok) expect.fail(out.reason);
  return out.model;
}

const child = (m: Reader.A2UiSurfaceModel, i: number) => (m.root.component === "Column" ? m.root.children[i] : undefined);

describe("a well-formed surface of text fields", () => {
  it("is read with each field's label, variant, value, required mark, checks and count of writes", async () => {
    const m = await model((_c, d) => ((d.form.name = "Zorbel"), (d.form.count = "12")));
    expect(child(m, 0)).toEqual({
      component: "TextField",
      id: "name",
      label: "Zorbel name",
      variant: "shortText",
      valuePath: "/form/name",
      value: "Zorbel",
      required: true,
      checks: [{ call: "required", message: "Fill this in." }],
      writes: 1,
    });
    expect(child(m, 1)).toMatchObject({ component: "TextField", variant: "longText", value: "", required: false, checks: [], writes: 1 });
    expect(child(m, 2)).toMatchObject({ component: "TextField", variant: "number", value: "12" });
  });

  it("reads each validation check of the catalog that needs no publisher pattern", async () => {
    const m = await model((c) => {
      byId(c, "name").checks = [
        req("/form/name"),
        { condition: { call: "length", args: { value: { path: "/form/name" }, min: 2, max: 8 }, returnType: "boolean" }, message: "Two to eight." },
        { condition: { call: "email", args: { value: { path: "/form/name" } } }, message: "An address." },
      ];
      byId(c, "count").checks = [{ condition: { call: "numeric", args: { value: { path: "/form/count" }, min: 1 } }, message: "At least one." }];
    });
    expect(child(m, 0)).toMatchObject({
      checks: [
        { call: "required", message: "Fill this in." },
        { call: "length", min: 2, max: 8, message: "Two to eight." },
        { call: "email", message: "An address." },
      ],
    });
    expect(child(m, 2)).toMatchObject({ checks: [{ call: "numeric", min: 1, max: null, message: "At least one." }] });
  });

  it("counts the writes to its path as a checkbox does: a rebinding and back counts none, a write while elsewhere counts", async () => {
    const [create, comps, data] = surface();
    const rebind = (path: string) => frame("updateComponents", { components: baseComponents().map((x) => (x.id === "name" ? { ...x, value: { path }, checks: [req(path)] } : x)) });
    const writesOf = async (frames: unknown[]) => {
      const out = await read(frames);
      if (!out.ok) expect.fail(out.reason);
      return [child(out.model, 0), child(out.model, 3)].map((n) => (n?.component === "TextField" || n?.component === "CheckBox" ? n.writes : null));
    };
    const withOther = frame("updateDataModel", { path: "/", value: { ...baseData(), form: { ...baseData().form, other: "" } } });
    expect(await writesOf([create!, comps!, data!])).toEqual([1, 1]);
    expect(await writesOf([create!, comps!, withOther, rebind("/form/other"), rebind("/form/name")])).toEqual([1, 1]);
    expect(await writesOf([create!, comps!, withOther, rebind("/form/other"), withOther, rebind("/form/name")])).toEqual([2, 2]);
  });
});

const B = { textLength: 2000, checks: 8 };
const lengthCheck = (path: string) => ({ condition: { call: "length", args: { value: { path }, max: 9 } }, message: "Nine at most." });

const malformed: [string, (c: Any[], d: Any) => void][] = [
  ["a text field with a property it does not have", (c) => (byId(c, "name").placeholder = "x")],
  ["a text field with a weight (not read in this stage)", (c) => (byId(c, "name").weight = 1)],
  ["the obscured variant (a secret is never asked through a surface)", (c) => (byId(c, "name").variant = "obscured")],
  ["an unknown text field variant", (c) => (byId(c, "name").variant = "paragraph")],
  ["a text field without a label", (c) => delete byId(c, "name").label],
  ["a label over its bound", (c) => (byId(c, "name").label = "x".repeat(B.textLength + 1))],
  ["a literal value instead of a binding", (c) => (byId(c, "name").value = "Zorbel")],
  ["no value", (c) => delete byId(c, "name").value],
  ["a value that does not resolve", (_c, d) => delete d.form.name],
  ["a value that is no string", (_c, d) => (d.form.name = 3)],
  ["a value over its bound", (_c, d) => (d.form.name = "x".repeat(B.textLength + 1))],
  ["a number field holding no number", (_c, d) => (d.form.count = "twelve")],
  ["checks that are no list", (c) => (byId(c, "name").checks = req("/form/name"))],
  ["more checks than the bound", (c) => (byId(c, "name").checks = Array.from({ length: B.checks + 1 }, () => lengthCheck("/form/name")))],
  ["a check that does not read its input's value", (c) => (byId(c, "name").checks = [req("/form/note")])],
  ["a check this stage does not read", (c) => (byId(c, "name").checks = [{ condition: { call: "formatString", args: { value: { path: "/form/name" } } }, message: "x" }])],
  ["a check named by a prototype key", (c) => (byId(c, "name").checks = [{ condition: { call: "toString", args: { value: { path: "/form/name" } } }, message: "x" }])],
  ["a check that is a literal condition", (c) => (byId(c, "name").checks = [{ condition: true, message: "x" }])],
  ["a check without a message", (c) => (byId(c, "name").checks = [{ condition: req("/form/name").condition }])],
  ["a check with an argument it does not have", (c) => (byId(c, "name").checks = [{ condition: { call: "required", args: { value: { path: "/form/name" }, extra: 1 } }, message: "x" }])],
  ["a check returning another type", (c) => (byId(c, "name").checks = [{ condition: { ...req("/form/name").condition, returnType: "string" }, message: "x" }])],
  ["a length check without a range", (c) => (byId(c, "name").checks = [{ condition: { call: "length", args: { value: { path: "/form/name" } } }, message: "x" }])],
  ["a length check with an empty range", (c) => (byId(c, "name").checks = [{ condition: { call: "length", args: { value: { path: "/form/name" }, min: 5, max: 2 } }, message: "x" }])],
  ["a length check with a bound that is no whole number", (c) => (byId(c, "name").checks = [{ condition: { call: "length", args: { value: { path: "/form/name" }, min: 1.5 } }, message: "x" }])],
  // A publisher's pattern is not evaluated in this stage, in any of its forms.
  ["a text field with a pattern property", (c) => (byId(c, "name").pattern = "^[a-z]+$")],
  ["a text field with a validationRegexp", (c) => (byId(c, "name").validationRegexp = "^[a-z]+$")],
  ["a regex check", (c) => (byId(c, "name").checks = [{ condition: { call: "regex", args: { value: { path: "/form/name" }, pattern: "^z" } }, message: "x" }])],
  // What a field shows is what it submits.
  ["a short text value holding a line break", (_c, d) => (d.form.name = "A\nB")],
  ["a short text value holding a tab", (_c, d) => (d.form.name = "A\tB")],
  ["a long text value holding a carriage return", (_c, d) => (d.form.note = "A\rB")],
  ["a number value holding a line break", (_c, d) => (d.form.count = "1\n")],
  // Value places
  ["a text field and a checkbox on one value", (c) => (byId(c, "agree").value = { path: "/form/name" })],
  ["a button whose child is a text field", (c) => ((byId(c, "root").children = ["note", "count", "agree", "go"]), (byId(c, "go").child = "name"))],
];

describe("each malformed text field yields cannot be shown and no exception", () => {
  for (const [name, edit] of malformed) {
    it(name, async () => {
      // The reader never throws: a throw fails this test.
      const out = await read(surface(edit));
      expect(out.ok, name).toBe(false);
      if (!out.ok) expect(out.reason).toMatch(/\S/);
    });
  }

  it("the obscured variant, a pattern and a check past the bound are refused with their own reasons", async () => {
    expect(await read(surface((c) => (byId(c, "name").variant = "obscured")))).toEqual({ ok: false, reason: "component name asks for a secret, which is never asked through a surface" });
    expect(await read(surface((c) => (byId(c, "name").validationRegexp = "^(a+)+$")))).toEqual({ ok: false, reason: "component name has a property this stage does not read" });
    const regex = { condition: { call: "regex", args: { value: { path: "/form/name" }, pattern: "^(a+)+$" } }, message: "x" };
    expect(await read(surface((c) => (byId(c, "name").checks = [regex])))).toEqual({ ok: false, reason: "check 0 of component name is a check this stage does not read" });
    const many = Array.from({ length: B.checks + 1 }, () => lengthCheck("/form/name"));
    expect(await read(surface((c) => (byId(c, "name").checks = many)))).toEqual({ ok: false, reason: `the checks of component name is not a list of at most ${B.checks}` });
  });

  it("a line break is refused on one line and kept in a long text", async () => {
    expect(await read(surface((_c, d) => (d.form.name = "A\nB")))).toEqual({ ok: false, reason: "the value of component name holds a character its field does not show" });
    const m = await model((_c, d) => ((d.form.note = "Line one\nLine two\tend"), (d.form.count = "+1.5e3")));
    expect(child(m, 1)).toMatchObject({ value: "Line one\nLine two\tend" });
  });
});

describe("the action answers the surface's text fields", () => {
  it("returns every input's value: the given one, else the data model's; a binding of the action takes the given value", async () => {
    const { resolveA2UiAction } = await load();
    const m = await model((_c, d) => (d.form.note = "Kept"));
    const out = resolveA2UiAction!(m, "go", [], [
      { path: "/form/name", value: "Zorbel" },
      { path: "/form/count", value: "3" },
      { path: "/form/agree", value: true },
    ]);
    expect(out).toEqual({
      ok: true,
      name: "send",
      context: [{ key: "name", value: "Zorbel" }],
      fields: [
        { path: "/form/name", value: "Zorbel" },
        { path: "/form/note", value: "Kept" },
        { path: "/form/count", value: "3" },
        { path: "/form/agree", value: true },
      ],
    });
  });

  const refused: [string, { path: string; value: unknown }[], ((c: Any[], d: Any) => void)?][] = [
    ["an empty required value", [{ path: "/form/name", value: "" }]],
    ["no value for an empty required field", []],
    ["a value of another kind", [{ path: "/form/name", value: true }]],
    ["a value over its bound", [{ path: "/form/name", value: "x".repeat(B.textLength + 1) }]],
    ["a number field given no number", [{ path: "/form/name", value: "Z" }, { path: "/form/count", value: "1x" }]],
    ["a short text given a line break", [{ path: "/form/name", value: "A\nB" }]],
    ["a value that breaks the email check", [{ path: "/form/name", value: "zorbel" }], (c) => byId(c, "name").checks.push({ condition: { call: "email", args: { value: { path: "/form/name" } } }, message: "An address." })],
    ["a value that breaks a length check", [{ path: "/form/name", value: "Zorbel" }], (c) => byId(c, "name").checks.push({ condition: { call: "length", args: { value: { path: "/form/name" }, max: 3 } }, message: "Short." })],
    ["a value that breaks a numeric check", [{ path: "/form/name", value: "Z" }, { path: "/form/count", value: "0" }], (c) => (byId(c, "count").checks = [{ condition: { call: "numeric", args: { value: { path: "/form/count" }, min: 1 } }, message: "At least one." }])],
  ];
  for (const [name, values, edit] of refused) {
    it(`${name} is refused, never thrown`, async () => {
      const { resolveA2UiAction } = await load();
      const m = await model(edit);
      const call = () => resolveA2UiAction!(m, "go", [], values);
      expect(call).not.toThrow();
      expect(call().ok, name).toBe(false);
    });
  }

  it("a field's problem: its own check's message, or a reason naming it by its label; an empty optional value passes its other checks", async () => {
    const { a2uiFieldProblem } = await load();
    const m = await model((c) => (byId(c, "note").checks = [{ condition: { call: "length", args: { value: { path: "/form/note" }, min: 3 } }, message: "Three at least." }]));
    const [name, note, count] = [child(m, 0), child(m, 1), child(m, 2)];
    if (name?.component !== "TextField" || note?.component !== "TextField" || count?.component !== "TextField") expect.fail("no text fields");
    expect(a2uiFieldProblem!(name, "")).toBe("Fill this in.");
    expect(a2uiFieldProblem!(name, "Z")).toBeNull();
    expect(a2uiFieldProblem!(note, "")).toBeNull();
    expect(a2uiFieldProblem!(note, "ab")).toBe("Three at least.");
    expect(a2uiFieldProblem!(note, "abc")).toBeNull();
    expect(a2uiFieldProblem!(count, "1x")).toBe("Zorbel count is not a number");
    expect(a2uiFieldProblem!(name, "A\tB")).toBe("Zorbel name holds a character its field does not show");
    expect(a2uiFieldProblem!(note, 3)).toMatch(/^Plinth note is not a string/);
  });

  it("a surface at the component limit, all but five of its components text fields, submits a value for every field", async () => {
    const { A2UI_SURFACE_BOUNDS: bounds, resolveA2UiAction } = await load();
    expect(bounds).toBeDefined();
    const count = bounds!.components - 5; // root, two columns, the button and its label
    const ids = Array.from({ length: count }, (_, i) => `f${i}`);
    const components: Any[] = [
      { id: "root", component: "Column", children: ["col-a", "col-b", "go"] },
      { id: "col-a", component: "Column", children: ids.slice(0, bounds!.items) },
      { id: "col-b", component: "Column", children: ids.slice(bounds!.items) },
      ...ids.map((id) => ({ id, component: "TextField", label: `Field ${id}`, value: { path: `/form/${id}` }, checks: [req(`/form/${id}`)] })),
      { id: "go", component: "Button", child: "go-label", action: { event: { name: "send", context: { first: { path: "/form/f0" } } } } },
      { id: "go-label", component: "Text", text: "Send" },
    ];
    expect(components).toHaveLength(bounds!.components);
    const out = await read([
      frame("createSurface", { catalogId: A2UI_DEFAULT_CATALOG_ID }),
      frame("updateComponents", { components }),
      frame("updateDataModel", { path: "/", value: { form: Object.fromEntries(ids.map((id) => [id, ""])) } }),
    ]);
    if (!out.ok) expect.fail(out.reason);
    const values = ids.map((id) => ({ path: `/form/${id}`, value: `v-${id}` }));
    const action = resolveA2UiAction!(out.model, "go", [], values);
    if (!action.ok) expect.fail(action.reason);
    expect(action.fields).toEqual(values);
    expect(action.context).toEqual([{ key: "first", value: "v-f0" }]);
  });
});

describe("a length or numeric check needs a bound, as the installed catalog's schema says", () => {
  const folder = installedUpstreamFolder(import.meta.url);
  const need = (ctx: { skip: (note: string) => void }) => {
    if (!folder) {
      if (process.env.CI) expect.fail("@a2ui/web_core is not installed; CI must install it");
      ctx.skip("@a2ui/web_core is not installed here");
    }
    return folder!;
  };
  /** The `anyOf` of a check's arguments in the installed basic catalog: the bound names each alternative requires. */
  const anyOf = (call: string): string[][] => {
    const catalog = JSON.parse(readFileSync(path.join(folder!, "src", "v0_9", "schemas", "catalogs", "basic", "catalog.json"), "utf8"));
    return (catalog.functions[call].properties.args.anyOf as { required: string[] }[]).map((alt) => alt.required);
  };
  const cases: [string, Any][] = [
    ["neither bound", {}],
    ["a min only", { min: 1 }],
    ["a max only", { max: 9 }],
    ["a min and a max", { min: 1, max: 9 }],
  ];

  for (const call of ["length", "numeric"] as const) {
    for (const [name, bounds] of cases) {
      it(`${call} with ${name}: read exactly when the schema's anyOf holds`, async (ctx) => {
        need(ctx);
        const schemaHolds = anyOf(call).some((required) => required.every((k) => k in bounds));
        const field = call === "numeric" ? "count" : "name";
        const out = await read(surface((c) => (byId(c, field).checks = [{ condition: { call, args: { value: { path: `/form/${field}` }, ...bounds } }, message: "Out of range." }])));
        expect(out.ok, name).toBe(schemaHolds);
        if (!schemaHolds) expect(out).toEqual({ ok: false, reason: `check 0 of component ${field} needs a minimum or a maximum` });
      });
    }
  }

  it("a numeric check judges what is given: numeric text within its bounds passes, other text holds the submit", async () => {
    const { a2uiFieldProblem, resolveA2UiAction } = await load();
    const withCheck = (bounds: Any) => model((c) => (byId(c, "note").checks = [{ condition: { call: "numeric", args: { value: { path: "/form/note" }, ...bounds } }, message: "A number from 1 to 9." }]));
    const judge = async (bounds: Any, value: string) => {
      const note = child(await withCheck(bounds), 1);
      if (note?.component !== "TextField") expect.fail("no text field");
      return a2uiFieldProblem!(note, value);
    };
    expect(await judge({ min: 1 }, "12")).toBeNull();
    expect(await judge({ min: 1 }, "0")).toBe("A number from 1 to 9.");
    expect(await judge({ max: 9 }, "-3")).toBeNull();
    expect(await judge({ max: 9 }, "10")).toBe("A number from 1 to 9.");
    expect(await judge({ min: 1, max: 9 }, "5")).toBeNull();
    expect(await judge({ min: 1, max: 9 }, "five")).toBe("A number from 1 to 9.");
    expect(await judge({ min: 1, max: 9 }, "")).toBeNull();
    const m = await withCheck({ min: 1, max: 9 });
    expect(resolveA2UiAction!(m, "go", [], [{ path: "/form/name", value: "Z" }, { path: "/form/note", value: "five" }]).ok).toBe(false);
    expect(resolveA2UiAction!(m, "go", [], [{ path: "/form/name", value: "Z" }, { path: "/form/note", value: "5" }]).ok).toBe(true);
  });
});
