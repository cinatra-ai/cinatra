// The text field of the catalogue's default part (cinatra#5649) as the surface
// reader reads it, its checks, and its value as resolveA2UiAction answers it.
// It is an input as the checkbox is: the same value binding, the same count of
// data model writes to its path. Made-up surfaces only. A text field and its
// checks are read as the installed catalog's schema states them, rule by rule;
// where the reader is stricter, the test names the reason.
//
// red-first-expect: has a property this stage does not read
import { readFileSync } from "node:fs";
import * as path from "node:path";
import { describe, expect, it } from "vitest";
import { installedUpstreamFolder, specSchemaDir } from "./upstream-spec-support";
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

const req = (path: string, message = "Fill this in.") => ({ condition: { "@call": "required", args: { value: { "@path": path } } }, message });

const baseComponents = (): Any[] => [
  { id: "root", component: "Column", children: ["name", "note", "count", "agree", "go"] },
  { id: "name", component: "TextField", label: "Zorbel name", value: { "@path": "/form/name" }, "@checks": [req("/form/name")] },
  { id: "note", component: "TextField", label: "Plinth note", variant: "longText", value: { "@path": "/form/note" } },
  { id: "count", component: "TextField", label: "Zorbel count", variant: "number", value: { "@path": "/form/count" } },
  { id: "agree", component: "CheckBox", label: "Keep the plinth", value: { "@path": "/form/agree" } },
  { id: "go", component: "Button", child: "go-label", variant: "primary", action: { event: { name: "send", context: { name: { "@path": "/form/name" } } } } },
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
      byId(c, "name")["@checks"] = [
        req("/form/name"),
        { condition: { "@call": "length", args: { value: { "@path": "/form/name" }, min: 2, max: 8 } }, message: "Two to eight." },
        { condition: { "@call": "email", args: { value: { "@path": "/form/name" } } }, message: "An address." },
      ];
      byId(c, "count")["@checks"] = [{ condition: { "@call": "numeric", args: { value: { "@path": "/form/count" }, min: 1 } }, message: "At least one." }];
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
    const rebind = (path: string) => frame("updateComponents", { components: baseComponents().map((x) => (x.id === "name" ? { ...x, value: { "@path": path }, "@checks": [req(path)] } : x)) });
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
const lengthCheck = (path: string) => ({ condition: { "@call": "length", args: { value: { "@path": path }, max: 9 } }, message: "Nine at most." });

// Each row: the fault, the surface that holds it, and the reason that names that fault (not any refusal).
const PROPERTY = "component name has a property this stage does not read";
const LABEL = `the label of component name is not a string of at most ${B.textLength} characters`;
const NAME_VALUE = `the value of component name is not a string of at most ${B.textLength} characters`;
const NOT_BOUND = "the value of component name is not a binding to the data model";
const UNREAD_CHECK = "check 0 of component name is a check this stage does not read";
const unshown = (id: string) => `the value of component ${id} holds a character its field does not show`;
const malformed: [string, (c: Any[], d: Any) => void, string][] = [
  ["a text field with a property it does not have", (c) => (byId(c, "name").placeholder = "x"), PROPERTY],
  ["a text field with a weight (not read in this stage)", (c) => (byId(c, "name").weight = 1), PROPERTY],
  ["the obscured variant (a secret is never asked through a surface)", (c) => (byId(c, "name").variant = "obscured"), "component name asks for a secret, which is never asked through a surface"],
  ["an unknown text field variant", (c) => (byId(c, "name").variant = "paragraph"), "component name has an unknown variant"],
  ["a text field without a label", (c) => delete byId(c, "name").label, LABEL],
  ["a label over its bound", (c) => (byId(c, "name").label = "x".repeat(B.textLength + 1)), LABEL],
  ["a literal value instead of a binding", (c) => (byId(c, "name").value = "Zorbel"), NOT_BOUND],
  ["no value", (c) => delete byId(c, "name").value, NOT_BOUND],
  ["a value that does not resolve", (_c, d) => delete d.form.name, "the value of component name does not resolve"],
  ["a value that is no string", (_c, d) => (d.form.name = 3), NAME_VALUE],
  // The data model's own text bound refuses it before any field is read.
  ["a value over its bound", (_c, d) => (d.form.name = "x".repeat(B.textLength + 1)), `a data model string is not a string of at most ${B.textLength} characters`],
  ["a number field holding no number", (_c, d) => (d.form.count = "twelve"), "the value of component count is not a number"],
  ["checks that are no list", (c) => (byId(c, "name")["@checks"] = req("/form/name")), `the checks of component name is not a list of at most ${B.checks}`],
  ["more checks than the bound", (c) => (byId(c, "name")["@checks"] = Array.from({ length: B.checks + 1 }, () => lengthCheck("/form/name"))), `the checks of component name is not a list of at most ${B.checks}`],
  ["a check that does not read its input's value", (c) => (byId(c, "name")["@checks"] = [req("/form/note")]), "check 0 of component name does not read the value of its input"],
  ["a check this stage does not read", (c) => (byId(c, "name")["@checks"] = [{ condition: { "@call": "formatString", args: { value: { "@path": "/form/name" } } }, message: "x" }]), UNREAD_CHECK],
  ["a check named by a prototype key", (c) => (byId(c, "name")["@checks"] = [{ condition: { "@call": "toString", args: { value: { "@path": "/form/name" } } }, message: "x" }]), UNREAD_CHECK],
  ["a check that is a literal condition", (c) => (byId(c, "name")["@checks"] = [{ condition: true, message: "x" }]), "check 0 of component name is not a check of a function call"],
  ["a check without a message", (c) => (byId(c, "name")["@checks"] = [{ condition: req("/form/name").condition }]), `the message of check 0 of component name is not a string of at most ${B.textLength} characters`],
  ["a check with an argument it does not have", (c) => (byId(c, "name")["@checks"] = [{ condition: { "@call": "required", args: { value: { "@path": "/form/name" }, extra: 1 } }, message: "x" }]), "check 0 of component name has a property this stage does not read"],
  ["a call with a return type, which a call of the spec does not carry", (c) => (byId(c, "name")["@checks"] = [{ condition: { ...req("/form/name").condition, returnType: "boolean" }, message: "x" }]), "check 0 of component name has a property this stage does not read"],
  ["a call that names a catalog", (c) => (byId(c, "name")["@checks"] = [{ condition: { ...req("/form/name").condition, catalogId: "x" }, message: "x" }]), "check 0 of component name has a property this stage does not read"],
  ["a length check without a range", (c) => (byId(c, "name")["@checks"] = [{ condition: { "@call": "length", args: { value: { "@path": "/form/name" } } }, message: "x" }]), "check 0 of component name needs a minimum or a maximum"],
  ["a length check with an empty range", (c) => (byId(c, "name")["@checks"] = [{ condition: { "@call": "length", args: { value: { "@path": "/form/name" }, min: 5, max: 2 } }, message: "x" }]), "check 0 of component name has an empty range"],
  ["a length check with a bound that is no whole number", (c) => (byId(c, "name")["@checks"] = [{ condition: { "@call": "length", args: { value: { "@path": "/form/name" }, min: 1.5 } }, message: "x" }]), "the minimum of check 0 of component name is not a whole number of at least 0"],
  ["a text field with a placeholder", (c) => (byId(c, "name").placeholder = "Zorbel"), PROPERTY],
  // A publisher's pattern is not evaluated in this stage, in any of its forms.
  ["a text field with a pattern property", (c) => (byId(c, "name").pattern = "^[a-z]+$"), PROPERTY],
  ["a text field with a validationRegexp (a property of an older spec)", (c) => (byId(c, "name").validationRegexp = "^[a-z]+$"), PROPERTY],
  ["a regex check", (c) => (byId(c, "name")["@checks"] = [{ condition: { "@call": "regex", args: { value: { "@path": "/form/name" }, pattern: "^z" } }, message: "x" }]), UNREAD_CHECK],
  // What a field shows is what it submits.
  ["a short text value holding a line break", (_c, d) => (d.form.name = "A\nB"), unshown("name")],
  ["a short text value holding a tab", (_c, d) => (d.form.name = "A\tB"), unshown("name")],
  ["a long text value holding a carriage return", (_c, d) => (d.form.note = "A\rB"), unshown("note")],
  ["a number value holding a line break", (_c, d) => (d.form.count = "1\n"), unshown("count")],
  // Value places
  ["a text field and a checkbox on one value", (c) => (byId(c, "agree").value = { "@path": "/form/name" }), "two inputs share the value of component agree"],
  ["a button whose child is a text field", (c) => ((byId(c, "root").children = ["note", "count", "agree", "go"]), (byId(c, "go").child = "name")), "the child of component go is not a Text"],
];

describe("each malformed text field yields cannot be shown, with the reason that names its fault, and no exception", () => {
  for (const [name, edit, reason] of malformed) {
    it(name, async () => {
      // The reader never throws: a throw fails this test.
      expect(await read(surface(edit))).toEqual({ ok: false, reason });
    });
  }

  it("the obscured variant, a pattern and a check past the bound are refused with their own reasons", async () => {
    expect(await read(surface((c) => (byId(c, "name").variant = "obscured")))).toEqual({ ok: false, reason: "component name asks for a secret, which is never asked through a surface" });
    expect(await read(surface((c) => (byId(c, "name").validationRegexp = "^(a+)+$")))).toEqual({ ok: false, reason: "component name has a property this stage does not read" });
    const regex = { condition: { "@call": "regex", args: { value: { "@path": "/form/name" }, pattern: "^(a+)+$" } }, message: "x" };
    expect(await read(surface((c) => (byId(c, "name")["@checks"] = [regex])))).toEqual({ ok: false, reason: "check 0 of component name is a check this stage does not read" });
    const many = Array.from({ length: B.checks + 1 }, () => lengthCheck("/form/name"));
    expect(await read(surface((c) => (byId(c, "name")["@checks"] = many)))).toEqual({ ok: false, reason: `the checks of component name is not a list of at most ${B.checks}` });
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

  const BREAKS = "a value breaks a check of its input";
  const GIVEN_TEXT = `a given value is not a string of at most ${B.textLength} characters`;
  const refused: [string, { path: string; value: unknown }[], string, ((c: Any[], d: Any) => void)?][] = [
    ["an empty required value", [{ path: "/form/name", value: "" }], BREAKS],
    ["no value for an empty required field", [], BREAKS],
    ["a value of another kind", [{ path: "/form/name", value: true }], GIVEN_TEXT],
    ["a value over its bound", [{ path: "/form/name", value: "x".repeat(B.textLength + 1) }], GIVEN_TEXT],
    ["a number field given no number", [{ path: "/form/name", value: "Z" }, { path: "/form/count", value: "1x" }], "a given value is not a number"],
    ["a short text given a line break", [{ path: "/form/name", value: "A\nB" }], "a given value holds a character its field does not show"],
    ["a value that breaks the email check", [{ path: "/form/name", value: "zorbel" }], BREAKS, (c) => byId(c, "name")["@checks"].push({ condition: { "@call": "email", args: { value: { "@path": "/form/name" } } }, message: "An address." })],
    ["a value that breaks a length check", [{ path: "/form/name", value: "Zorbel" }], BREAKS, (c) => byId(c, "name")["@checks"].push({ condition: { "@call": "length", args: { value: { "@path": "/form/name" }, max: 3 } }, message: "Short." })],
    ["a value that breaks a numeric check", [{ path: "/form/name", value: "Z" }, { path: "/form/count", value: "0" }], BREAKS, (c) => (byId(c, "count")["@checks"] = [{ condition: { "@call": "numeric", args: { value: { "@path": "/form/count" }, min: 1 } }, message: "At least one." }])],
  ];
  for (const [name, values, reason, edit] of refused) {
    it(`${name} is refused with the reason that names it, never thrown`, async () => {
      const { resolveA2UiAction } = await load();
      const m = await model(edit);
      const call = () => resolveA2UiAction!(m, "go", [], values);
      expect(call).not.toThrow();
      expect(call()).toEqual({ ok: false, reason });
    });
  }

  it("a field's problem: its own check's message, or a reason naming it by its label; an empty optional value passes its other checks", async () => {
    const { a2uiFieldProblem } = await load();
    const m = await model((c) => (byId(c, "note")["@checks"] = [{ condition: { "@call": "length", args: { value: { "@path": "/form/note" }, min: 3 } }, message: "Three at least." }]));
    const [name, note, count] = [child(m, 0), child(m, 1), child(m, 2)];
    if (name?.component !== "TextField" || note?.component !== "TextField" || count?.component !== "TextField") expect.fail("no text fields");
    expect(a2uiFieldProblem!(name, "")).toBe("Fill this in.");
    expect(a2uiFieldProblem!(name, "Z")).toBeNull();
    expect(a2uiFieldProblem!(note, "")).toBeNull();
    expect(a2uiFieldProblem!(note, "ab")).toBe("Three at least.");
    expect(a2uiFieldProblem!(note, "abc")).toBeNull();
    expect(a2uiFieldProblem!(count, "1x")).toBe("Zorbel count is not a number");
    expect(a2uiFieldProblem!(name, "A\tB")).toBe("Zorbel name holds a character its field does not show");
    expect(a2uiFieldProblem!(note, 3)).toBe(`Plinth note is not a string of at most ${B.textLength} characters`);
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
      ...ids.map((id) => ({ id, component: "TextField", label: `Field ${id}`, value: { "@path": `/form/${id}` }, "@checks": [req(`/form/${id}`)] })),
      { id: "go", component: "Button", child: "go-label", action: { event: { name: "send", context: { first: { "@path": "/form/f0" } } } } },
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
    const catalog = JSON.parse(readFileSync(path.join(specSchemaDir(folder!), "catalogs", "basic", "catalog.json"), "utf8"));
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
        const out = await read(surface((c) => (byId(c, field)["@checks"] = [{ condition: { "@call": call, args: { value: { "@path": `/form/${field}` }, ...bounds } }, message: "Out of range." }])));
        expect(out.ok, name).toBe(schemaHolds);
        if (!schemaHolds) expect(out).toEqual({ ok: false, reason: `check 0 of component ${field} needs a minimum or a maximum` });
      });
    }
  }

  it("a numeric check judges what is given: numeric text within its bounds passes, other text holds the submit", async () => {
    const { a2uiFieldProblem, resolveA2UiAction } = await load();
    // A numeric check is read on the number variant only (every field the reader accepts can be answered).
    const withCheck = (bounds: Any) => model((c) => (byId(c, "count")["@checks"] = [{ condition: { "@call": "numeric", args: { value: { "@path": "/form/count" }, ...bounds } }, message: "A number from 1 to 9." }]));
    const judge = async (bounds: Any, value: string) => {
      const count = child(await withCheck(bounds), 2);
      if (count?.component !== "TextField") expect.fail("no text field");
      return a2uiFieldProblem!(count, value);
    };
    expect(await judge({ min: 1 }, "12")).toBeNull();
    expect(await judge({ min: 1 }, "0")).toBe("A number from 1 to 9.");
    expect(await judge({ max: 9 }, "-3")).toBeNull();
    expect(await judge({ max: 9 }, "10")).toBe("A number from 1 to 9.");
    expect(await judge({ min: 1, max: 9 }, "5")).toBeNull();
    expect(await judge({ min: 1, max: 9 }, "five")).toBe("Zorbel count is not a number");
    expect(await judge({ min: 1, max: 9 }, "")).toBeNull();
    const m = await withCheck({ min: 1, max: 9 });
    expect(resolveA2UiAction!(m, "go", [], [{ path: "/form/name", value: "Z" }, { path: "/form/count", value: "five" }])).toEqual({ ok: false, reason: "a given value is not a number" });
    expect(resolveA2UiAction!(m, "go", [], [{ path: "/form/name", value: "Z" }, { path: "/form/count", value: "12" }])).toEqual({ ok: false, reason: "a value breaks a check of its input" });
    expect(resolveA2UiAction!(m, "go", [], [{ path: "/form/name", value: "Z" }, { path: "/form/count", value: "5" }]).ok).toBe(true);
  });
});

describe("the text field and its checks follow the installed catalog's schema rule by rule", () => {
  type Prop = { type?: string; minimum?: number; enum?: string[]; const?: unknown };
  type Part = {
    properties: Record<string, Prop & { properties?: Record<string, Prop>; required?: string[]; additionalProperties?: boolean; unevaluatedProperties?: boolean }>;
    required?: string[];
    additionalProperties?: boolean;
  };
  const folder = installedUpstreamFolder(import.meta.url);
  const schemas = (ctx: { skip: (note: string) => void }) => {
    if (!folder) {
      if (process.env.CI) expect.fail("@a2ui/web_core is not installed; CI must install it");
      ctx.skip("@a2ui/web_core is not installed here");
    }
    const dir = specSchemaDir(folder!);
    const catalog = JSON.parse(readFileSync(path.join(dir, "catalogs", "basic", "catalog.json"), "utf8"));
    const common = JSON.parse(readFileSync(path.join(dir, "common_types.json"), "utf8")).$defs;
    return {
      fn: (call: string) => catalog.functions[call] as Part,
      checkRule: common.CheckRule as Part,
      // Its own part of the allOf (the others are references to shared parts).
      textField: (catalog.components.TextField.allOf as Partial<Part>[]).find((p) => p.properties?.component?.const === "TextField") as Part,
    };
  };
  /** Whether a JSON value meets a schema property's `type` and `minimum` (the two a bound declares). */
  const meets = (p: Prop, v: unknown) =>
    (p.type === "integer" ? Number.isInteger(v) : p.type === "number" ? typeof v === "number" : true) && (p.minimum === undefined || (typeof v === "number" && v >= p.minimum));
  const withCheck = (rule: Any, field = "name") => surface((c) => (byId(c, field)["@checks"] = [rule]));
  const fieldOf = (call: string) => (call === "numeric" ? "count" : "name");
  const callOf = (call: string, args: Any) => ({ condition: { "@call": call, args: { value: { "@path": `/form/${fieldOf(call)}` }, ...args } }, message: "Not so." });

  it("the bounds of a length or numeric check are the schema's type and minimum: min 1.5 and min -1 are refused for a length because the schema says so", async (ctx) => {
    const { fn } = schemas(ctx);
    const lengthMin = fn("length").properties.args.properties!.min!;
    // The schema itself refuses them, so the expectation below is the schema's.
    expect([meets(lengthMin, 1.5), meets(lengthMin, -1), meets(lengthMin, 0)]).toEqual([false, false, true]);
    for (const call of ["length", "numeric"]) {
      for (const bound of ["min", "max"] as const) {
        const prop = fn(call).properties.args.properties![bound]!;
        for (const v of [1.5, -1, 0, 3]) {
          const out = await read(withCheck(callOf(call, { [bound]: v }), fieldOf(call)));
          expect(out.ok, `${call} ${bound} ${v}`).toBe(meets(prop, v));
          if (!out.ok) expect(out.reason).toBe(`the ${bound === "min" ? "minimum" : "maximum"} of check 0 of component ${fieldOf(call)} is not a whole number of at least 0`);
        }
      }
    }
  });

  /** The refusal of check 0 of a field, with the reason that names the fault. */
  const refusal = (field: string, fault: string) => ({ ok: false, reason: `check 0 of component ${field} ${fault}` });
  const MESSAGE = `the message of check 0 of component name is not a string of at most ${B.textLength} characters`;

  it("a check rule has exactly the schema's keys: each one missing, or another key, is refused with its reason", async (ctx) => {
    const { checkRule } = schemas(ctx);
    expect(checkRule.additionalProperties).toBe(false);
    const good = callOf("required", {});
    expect((await read(withCheck(good))).ok).toBe(true);
    const missing: Record<string, unknown> = { condition: refusal("name", "is not a check of a function call"), message: { ok: false, reason: MESSAGE } };
    // The schema requires the condition only; the reader also requires the
    // message, as a broken check is shown by it.
    expect(checkRule.required).toEqual(["condition"]);
    expect(Object.keys(checkRule.properties).sort()).toEqual(Object.keys(missing).sort());
    for (const key of Object.keys(missing)) {
      const rule: Any = { ...good };
      delete rule[key];
      expect(await read(withCheck(rule)), `without ${key}`).toEqual(missing[key]);
    }
    expect(await read(withCheck({ ...good, extra: 1 }))).toEqual(refusal("name", "has a property this stage does not read"));
    expect(checkRule.properties.message!.type).toBe("string");
    expect(await read(withCheck({ ...good, message: 7 }))).toEqual({ ok: false, reason: MESSAGE });
  });

  it("a call has the schema's required keys, each refused with its reason; a return type or a catalog is refused", async (ctx) => {
    const { fn } = schemas(ctx);
    const missing: Record<string, string> = { "@call": "is a check this stage does not read", args: "has no arguments" };
    for (const call of ["required", "length", "numeric", "email"]) {
      const schema = fn(call);
      const bounds = call === "length" || call === "numeric" ? { max: 9 } : {};
      const good = callOf(call, bounds);
      expect((await read(withCheck(good, fieldOf(call)))).ok, call).toBe(true);
      expect(schema.required, call).toEqual(Object.keys(missing));
      for (const key of schema.required!) {
        const condition: Any = { ...good.condition };
        delete condition[key];
        expect(await read(withCheck({ ...good, condition }, fieldOf(call))), `${call} without ${key}`).toEqual(refusal(fieldOf(call), missing[key]!));
      }
      // A call of the spec has no return type: the function declares it (`returnType` beside `properties`).
      expect(schema.properties.returnType, call).toBeUndefined();
      expect((schema as Any).returnType, call).toBe("validationResult");
      expect(await read(withCheck({ ...good, condition: { ...good.condition, returnType: "boolean" } }, fieldOf(call)))).toEqual(refusal(fieldOf(call), "has a property this stage does not read"));
      // A call may name a catalog in the schema; here it runs in the surface's own.
      expect(await read(withCheck({ ...good, condition: { ...good.condition, catalogId: "x" } }, fieldOf(call)))).toEqual(refusal(fieldOf(call), "has a property this stage does not read"));
    }
  });

  it("the args of each check are exactly the schema's: a required one missing, or another key, is refused with its reason", async (ctx) => {
    const { fn } = schemas(ctx);
    for (const call of ["required", "length", "numeric", "email"]) {
      const args = fn(call).properties.args;
      expect(args.additionalProperties === false || args.unevaluatedProperties === false, call).toBe(true);
      expect(args.required, call).toEqual(["value"]);
      const good = callOf(call, call === "length" || call === "numeric" ? { max: 9 } : {});
      const a: Any = { ...good.condition.args };
      delete a.value;
      expect(await read(withCheck({ ...good, condition: { ...good.condition, args: a } }, fieldOf(call))), `${call} without value`).toEqual(refusal(fieldOf(call), "does not read the value of its input"));
      expect(await read(withCheck({ ...good, condition: { ...good.condition, args: { ...good.condition.args, extra: 1 } } }, fieldOf(call)))).toEqual(
        refusal(fieldOf(call), "has a property this stage does not read"),
      );
    }
  });

  it("stricter than the schema, for a stated reason: a condition must be a call that reads the field's own value; a min above the max holds the submit for good", async (ctx) => {
    schemas(ctx);
    // The schema's condition may be a literal boolean or a binding; a check here judges the field's own value.
    expect(await read(withCheck({ condition: true, message: "x" }))).toEqual(refusal("name", "is not a check of a function call"));
    expect(await read(withCheck({ condition: { "@path": "/form/other" }, message: "x" }))).toEqual(refusal("name", "has a property this stage does not read"));
    // The schema's `value` may be a literal; a check here judges the field's own value.
    expect(await read(withCheck({ condition: { "@call": "required", args: { value: "x" } }, message: "x" }))).toEqual(refusal("name", "does not read the value of its input"));
    // The schema allows a min above the max; no value could pass it.
    expect(await read(withCheck(callOf("length", { min: 5, max: 2 })))).toEqual(refusal("name", "has an empty range"));
  });

  it("the TextField's own properties: the schema's required keys and variants; stricter, for stated reasons, on value, obscured and the placeholder", async (ctx) => {
    const { textField } = schemas(ctx);
    const missing: Record<string, string> = {
      component: "component name is a component this stage does not read",
      label: `the label of component name is not a string of at most ${B.textLength} characters`,
      value: "the value of component name is not a binding to the data model",
    };
    expect(textField.required).toEqual(Object.keys(missing));
    for (const key of textField.required!) {
      expect(await read(surface((c) => delete byId(c, "name")[key])), `without ${key}`).toEqual({ ok: false, reason: missing[key] });
    }
    for (const v of textField.properties.variant!.enum!) {
      const out = await read(surface((c) => (byId(c, "note").variant = v)));
      // obscured: a secret is never asked through a surface.
      if (v === "obscured") expect(out).toEqual({ ok: false, reason: "component note asks for a secret, which is never asked through a surface" });
      else expect(out.ok, v).toBe(true);
    }
    // The schema allows a literal value; the answer needs a place in the data model to come back to.
    expect(await read(surface((c) => (byId(c, "note").value = "text")))).toEqual({ ok: false, reason: "the value of component note is not a binding to the data model" });
    // The schema has no pattern property any more (the pattern is the regex check's); a placeholder is not read in this stage.
    expect(textField.properties.validationRegexp).toBeUndefined();
    expect(textField.properties.placeholder).toBeDefined();
    expect(await read(surface((c) => (byId(c, "note").placeholder = "Plinth")))).toEqual({ ok: false, reason: "component note has a property this stage does not read" });
  });
});

describe("a line end never passes a number or email check: without the m flag, `$` matches only at the very end of the value", () => {
  // Each check on the one variant it is read on (a number field, a short text);
  // neither keeps a line break, so a line end is refused before the check, and a
  // line separator (no control character) reaches the expression and fails it.
  const UNSHOWN = "a given value holds a character its field does not show";
  const cases: [string, string, number, string, string, (c: Any[]) => void][] = [
    ["numeric", "count", 2, "5", "Zorbel count is not a number", (c) => (byId(c, "count")["@checks"] = [{ condition: { "@call": "numeric", args: { value: { "@path": "/form/count" }, min: 0 } }, message: "Not so." }])],
    ["email", "name", 0, "user@example.com", "Not so.", (c) => byId(c, "name")["@checks"].push({ condition: { "@call": "email", args: { value: { "@path": "/form/name" } } }, message: "Not so." })],
  ];
  for (const [call, id, at, good, separated, edit] of cases) {
    it(`a ${call} check: "${good}" passes; with a line feed, a carriage return and line feed, or a line separator, it holds the submit`, async () => {
      const { a2uiFieldProblem, resolveA2UiAction } = await load();
      const m = await model(edit);
      const field = child(m, at);
      if (field?.component !== "TextField") expect.fail("no text field");
      const label = field.label;
      const answer = (value: string) => resolveA2UiAction!(m, "go", [], [{ path: "/form/name", value: id === "name" ? value : "Z" }, ...(id === "name" ? [] : [{ path: `/form/${id}`, value }])]);
      expect(a2uiFieldProblem!(field, good)).toBeNull();
      expect(answer(good).ok).toBe(true);
      const separator = ` `;
      expect(separator).toBe(" ");
      for (const value of [`${good}\n`, `\n${good}`, `${good}\r\n`]) {
        expect(a2uiFieldProblem!(field, value), JSON.stringify(value)).toBe(`${label} holds a character its field does not show`);
        expect(answer(value), JSON.stringify(value)).toEqual({ ok: false, reason: UNSHOWN });
      }
      const value = `${good}${separator}`;
      expect(a2uiFieldProblem!(field, value)).toBe(separated);
      expect(answer(value)).toEqual({ ok: false, reason: call === "numeric" ? "a given value is not a number" : "a value breaks a check of its input" });
    });
  }

  it("the email expression's end anchor matches only at the very end: no line end passes it", async () => {
    const { A2UI_EMAIL_EXPRESSION: email } = await load();
    expect(email?.flags).toBe("");
    for (const v of ["user@example.com\n", "\nuser@example.com", "user@example.com\r\n", "user@example.com "]) expect(email!.test(v), JSON.stringify(v)).toBe(false);
    expect(email!.test("user@example.com")).toBe(true);
  });
});

describe("a field no value could answer is refused: every button would stay disabled for good", () => {
  const length = (path: string, bounds: Any) => ({ condition: { "@call": "length", args: { value: { "@path": path }, ...bounds } }, message: "Out of range." });
  const numeric = (path: string, bounds: Any) => ({ condition: { "@call": "numeric", args: { value: { "@path": path }, ...bounds } }, message: "Out of range." });
  const NONE = (id: string) => ({ ok: false, reason: `the checks of component ${id} leave no value it could be answered with` });

  it("a length minimum above the text bound has a minimum no value within the text bound can meet; at the bound it is read", async () => {
    const above = `check 1 of component name has a minimum no value within the text bound of ${B.textLength} can meet`;
    expect(await read(surface((c) => byId(c, "name")["@checks"].push(length("/form/name", { min: B.textLength + 1 }))))).toEqual({ ok: false, reason: above });
    // Also on an optional field: the check could never pass a value.
    expect(await read(surface((c) => (byId(c, "note")["@checks"] = [length("/form/note", { min: B.textLength + 1 })])))).toEqual({
      ok: false,
      reason: `check 0 of component note has a minimum no value within the text bound of ${B.textLength} can meet`,
    });
    expect((await read(surface((c) => byId(c, "name")["@checks"].push(length("/form/name", { min: B.textLength }))))).ok).toBe(true);
  });

  it("a required field whose length checks together leave no value of 1 to the text bound's characters is refused: leave no value it could be answered with", async () => {
    expect(await read(surface((c) => byId(c, "name")["@checks"].push(length("/form/name", { max: 0 }))))).toEqual(NONE("name"));
    expect(await read(surface((c) => byId(c, "name")["@checks"].push(length("/form/name", { min: 5 }), length("/form/name", { max: 3 }))))).toEqual(NONE("name"));
    expect((await read(surface((c) => byId(c, "name")["@checks"].push(length("/form/name", { min: 3 }), length("/form/name", { max: 3 }))))).ok).toBe(true);
  });

  it("a required field whose numeric checks together leave no number is refused: leave no value it could be answered with", async () => {
    const both = (a: Any, b: Any) => surface((c) => (byId(c, "count")["@checks"] = [req("/form/count"), numeric("/form/count", a), numeric("/form/count", b)]));
    expect(await read(both({ min: 5 }, { max: 3 }))).toEqual(NONE("count"));
    expect((await read(both({ min: 3 }, { max: 3 }))).ok).toBe(true);
  });

  it("an optional field with such checks is read: it can be answered empty", async () => {
    expect((await read(surface((c) => (byId(c, "note")["@checks"] = [length("/form/note", { min: 5 }), length("/form/note", { max: 3 })])))).ok).toBe(true);
    expect((await read(surface((c) => (byId(c, "count")["@checks"] = [numeric("/form/count", { min: 5 }), numeric("/form/count", { max: 3 })])))).ok).toBe(true);
  });
});

describe("every field the reader accepts can be answered", () => {
  const check = (call: string, bounds: Any = {}): Any => ({ condition: { "@call": call, args: { value: { "@path": "/form/note" }, ...bounds } }, message: `Not a ${call}.` });
  /** The surface with the "note" field set to `variant` and `checks` (its value path /form/note, its value empty). */
  const noteAs = (variant: string, checks: Any[]) => surface((c) => Object.assign(byId(c, "note"), { variant, "@checks": checks }));
  const refusedAt = (i: number, fault: string) => ({ ok: false, reason: `check ${i} of component note ${fault}` });
  /** The shortest length a pattern of character classes, escapes and literals can match, each with an optional +, *, ? or {n,} quantifier. */
  const shortestMatch = (source: string) => {
    const body = source.replace(/^\^/, "").replace(/\$$/, "");
    let total = 0;
    let rest = body;
    const token = /^(\[(?:\\.|[^\]\\])*\]|\\.|[^[\\(){}+*?|])(\+|\*|\?|\{(\d+)(?:,\d*)?\})?/;
    while (rest !== "") {
      const t = token.exec(rest);
      if (t === null) throw new Error(`a part this test does not read: ${rest}`);
      total += t[2] === undefined || t[2] === "+" ? 1 : t[3] !== undefined ? Number(t[3]) : 0;
      rest = rest.slice(t[0].length);
    }
    return total;
  };

  it("a field carries at most one format check, each on the variant it is decided for: numeric on a number field, email on a short text, no length check on a number field", async () => {
    for (const variant of ["shortText", "longText"]) expect(await read(noteAs(variant, [check("numeric", { min: 0 })])), variant).toEqual(refusedAt(0, "is a numeric check, read only on a number field"));
    for (const variant of ["longText", "number"]) expect(await read(noteAs(variant, [check("email")])), variant).toEqual(refusedAt(0, "is an email check, read only on a short text"));
    expect(await read(noteAs("number", [check("length", { max: 9 })]))).toEqual(refusedAt(0, "is a length check, not read on a number field"));
    // The review's case: a required short text with a numeric and an email check.
    expect(await read(noteAs("shortText", [check("required"), check("numeric", { min: 0 }), check("email")]))).toEqual(refusedAt(1, "is a numeric check, read only on a number field"));
    for (const variant of ["shortText", "longText", "number"]) expect((await read(noteAs(variant, [check("numeric", { min: 0 }), check("email")]))).ok, variant).toBe(false);
    expect((await read(noteAs("number", [check("required"), check("numeric", { min: 0 })]))).ok).toBe(true);
    expect((await read(noteAs("shortText", [check("required"), check("email"), check("length", { max: 40 })]))).ok).toBe(true);
  });

  it("an email check beside length checks on a required field needs a length from the shortest address the email expression accepts, derived from it", async () => {
    const { A2UI_EMAIL_EXPRESSION: email, a2uiFieldProblem } = await load();
    const shortest = shortestMatch(email!.source);
    const address = `${"a".repeat(shortest - 5)}@b.cd`;
    expect(address).toHaveLength(shortest);
    expect(email!.test(address)).toBe(true);
    expect(email!.test(address.slice(1))).toBe(false);
    const at = (max: number) => noteAs("shortText", [check("required"), check("email"), check("length", { max })]);
    expect(await read(at(shortest - 1))).toEqual({ ok: false, reason: "the checks of component note leave no value it could be answered with" });
    const out = await read(at(shortest));
    if (!out.ok) expect.fail(out.reason);
    const note = child(out.model, 1);
    if (note?.component !== "TextField") expect.fail("no text field");
    expect(a2uiFieldProblem!(note, address)).toBeNull();
  });

  it("the class is closed: for every variant and every set of check kinds, with edge bounds, the reader refuses the surface or a witness value passes every check of the accepted field", async () => {
    const { A2UI_EMAIL_EXPRESSION: email, a2uiFieldProblem } = await load();
    const shortest = shortestMatch(email!.source);
    const lengths: Any[][] = [[{ min: 0 }], [{ max: 0 }], [{ min: 1, max: 1 }], [{ min: 5 }], [{ max: 5 }], [{ min: 6 }], [{ max: 6 }], [{ min: B.textLength }], [{ max: B.textLength }], [{ min: B.textLength + 1 }], [{ min: 5 }, { max: 3 }], [{ min: 3 }, { max: 3 }]];
    const numbers: Any[][] = [[{ min: 0 }], [{ max: -1 }], [{ min: -1.5, max: -1.5 }], [{ min: 1e6 }], [{ min: 5 }, { max: 3 }], [{ min: 0.1 }, { max: 0.1 }]];
    /** A value for an accepted field, built from its checks only (in this test, never in the reader). */
    const witness = (f: Extract<Reader.A2UiFieldNode, { component: "TextField" }>) => {
      if (!f.required) return "";
      const bounds = (call: "length" | "numeric") => f.checks.flatMap((c) => (c.call === call ? [c] : []));
      if (f.variant === "number") {
        const lo = Math.max(...bounds("numeric").map((c) => c.min ?? -Infinity), -Infinity);
        const hi = Math.min(...bounds("numeric").map((c) => c.max ?? Infinity), Infinity);
        return String(Number.isFinite(lo) ? lo : Number.isFinite(hi) ? hi : 0);
      }
      const isEmail = f.checks.some((c) => c.call === "email");
      const n = Math.max(isEmail ? shortest : 1, ...bounds("length").map((c) => c.min ?? 0));
      return isEmail ? `${"a".repeat(n - 5)}@b.cd` : "x".repeat(n);
    };
    const answeredRequired: Record<string, number> = {};
    for (const variant of ["shortText", "longText", "number"]) {
      for (let set = 0; set < 16; set++) {
        const has = (bit: number) => (set & bit) !== 0;
        for (const ls of has(2) ? lengths : [[]]) {
          for (const ns of has(4) ? numbers : [[]]) {
            const checks = [...(has(1) ? [check("required")] : []), ...ls.map((b) => check("length", b)), ...ns.map((b) => check("numeric", b)), ...(has(8) ? [check("email")] : [])];
            const label = `${variant} ${JSON.stringify(checks.map((c) => [c.condition["@call"], c.condition.args.min, c.condition.args.max]))}`;
            const out = await read(noteAs(variant, checks));
            if (!out.ok) continue;
            const note = child(out.model, 1);
            if (note?.component !== "TextField") expect.fail(`no text field: ${label}`);
            const value = witness(note);
            expect(a2uiFieldProblem!(note, value), `a witness passes every check of an accepted field: ${label} with ${JSON.stringify(value)}`).toBeNull();
            if (note.required && value !== "") answeredRequired[variant] = (answeredRequired[variant] ?? 0) + 1;
          }
        }
      }
    }
    // Not vacuous: on every variant, required fields with checks are accepted and answered by a non-empty witness.
    for (const variant of ["shortText", "longText", "number"]) expect(answeredRequired[variant] ?? 0, variant).toBeGreaterThan(1);
  });
});
