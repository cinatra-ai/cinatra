// The three inputs of the catalogue's default part (cinatra#5649): TextField,
// CheckBox and DateTimeInput, as the surface reader reads them, and their
// values as resolveA2UiAction answers them. Made-up surfaces only.
//
// red-first-expect: is a component this stage does not read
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

const req = (path: string, message = "Fill this in.") => ({ condition: { call: "required", args: { value: { path } } }, message });

const baseComponents = (): Any[] => [
  { id: "root", component: "Column", children: ["name", "note", "count", "agree", "day", "go"] },
  { id: "name", component: "TextField", label: "Zorbel name", value: { path: "/form/name" }, checks: [req("/form/name")] },
  { id: "note", component: "TextField", label: "Plinth note", variant: "longText", value: { path: "/form/note" } },
  { id: "count", component: "TextField", label: "Zorbel count", variant: "number", value: { path: "/form/count" } },
  { id: "agree", component: "CheckBox", label: "Keep the plinth", value: { path: "/form/agree" } },
  { id: "day", component: "DateTimeInput", label: "Zorbel day", enableDate: true, enableTime: false, min: "2026-01-01", max: { path: "/last" }, value: { path: "/form/day" }, checks: [req("/form/day", "Pick a day.")] },
  { id: "go", component: "Button", child: "go-label", variant: "primary", action: { event: { name: "send", context: { name: { path: "/form/name" } } } } },
  { id: "go-label", component: "Text", text: "Send" },
];
const baseData = (): Any => ({ form: { name: "", note: "", count: "", agree: false, day: "" }, last: "2026-12-31" });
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

describe("a well-formed surface of the three inputs", () => {
  it("is read with each input's label, value, variant and required mark", async () => {
    const out = await read(surface((_c, d) => ((d.form.name = "Zorbel"), (d.form.count = "12"), (d.form.agree = true), (d.form.day = "2026-03-04"))));
    if (!out.ok) expect.fail(out.reason);
    const root = out.model.root;
    expect(root.component).toBe("Column");
    const [name, note, count, agree, day] = root.component === "Column" ? root.children : [];
    expect(name).toEqual({
      component: "TextField",
      id: "name",
      label: "Zorbel name",
      variant: "shortText",
      valuePath: "/form/name",
      value: "Zorbel",
      required: true,
      checks: [{ call: "required", message: "Fill this in." }],
    });
    expect(note).toMatchObject({ component: "TextField", variant: "longText", value: "", required: false, checks: [] });
    expect(count).toMatchObject({ component: "TextField", variant: "number", value: "12" });
    expect(agree).toEqual({ component: "CheckBox", id: "agree", label: "Keep the plinth", valuePath: "/form/agree", value: true });
    expect(day).toEqual({
      component: "DateTimeInput",
      id: "day",
      label: "Zorbel day",
      valuePath: "/form/day",
      value: "2026-03-04",
      min: "2026-01-01",
      max: "2026-12-31",
      required: true,
      checks: [{ call: "required", message: "Pick a day." }],
    });
  });

  it("reads each of the catalog's validation checks and a TextField's validationRegexp", async () => {
    const out = await read(
      surface((c) => {
        const f = byId(c, "name");
        f.validationRegexp = "^[a-z]+$";
        f.checks = [
          req("/form/name"),
          { condition: { call: "regex", args: { value: { path: "/form/name" }, pattern: "^z" }, returnType: "boolean" }, message: "Start with z." },
          { condition: { call: "length", args: { value: { path: "/form/name" }, min: 2, max: 8 } }, message: "Two to eight." },
          { condition: { call: "email", args: { value: { path: "/form/name" } } }, message: "An address." },
        ];
        byId(c, "count").checks = [{ condition: { call: "numeric", args: { value: { path: "/form/count" }, min: 1 } }, message: "At least one." }];
      }),
    );
    if (!out.ok) expect.fail(out.reason);
    const root = out.model.root;
    const name = root.component === "Column" ? root.children[0] : null;
    expect(name).toMatchObject({
      checks: [
        { call: "regex", pattern: "^[a-z]+$", message: "Value does not match required pattern." },
        { call: "required", message: "Fill this in." },
        { call: "regex", pattern: "^z", message: "Start with z." },
        { call: "length", min: 2, max: 8, message: "Two to eight." },
        { call: "email", message: "An address." },
      ],
    });
  });
});

const B = { textLength: 2000, idLength: 128 };

const malformed: [string, (c: Any[], d: Any) => void][] = [
  // TextField
  ["a text field with a property it does not have", (c) => (byId(c, "name").placeholder = "x")],
  ["a text field with a weight (not read in this stage)", (c) => (byId(c, "name").weight = 1)],
  ["the obscured variant (a secret is never asked through a surface)", (c) => (byId(c, "name").variant = "obscured")],
  ["an unknown text field variant", (c) => (byId(c, "name").variant = "paragraph")],
  ["a text field without a label", (c) => delete byId(c, "name").label],
  ["a label that is no string", (c) => (byId(c, "name").label = 7)],
  ["a label over its bound", (c) => (byId(c, "name").label = "x".repeat(B.textLength + 1))],
  ["a literal value instead of a binding", (c) => (byId(c, "name").value = "Zorbel")],
  ["no value", (c) => delete byId(c, "name").value],
  ["a value that does not resolve", (_c, d) => delete d.form.name],
  ["a value that is no string", (_c, d) => (d.form.name = 3)],
  ["a value over its bound", (_c, d) => (d.form.name = "x".repeat(B.textLength + 1))],
  ["a number field holding no number", (_c, d) => (d.form.count = "twelve")],
  ["a check that does not read its input's value", (c) => (byId(c, "name").checks = [req("/form/note")])],
  ["a check this stage does not read", (c) => (byId(c, "name").checks = [{ condition: { call: "formatString", args: { value: { path: "/form/name" } } }, message: "x" }])],
  ["a check that is a literal condition", (c) => (byId(c, "name").checks = [{ condition: true, message: "x" }])],
  ["a check without a message", (c) => (byId(c, "name").checks = [{ condition: req("/form/name").condition }])],
  ["a check with an argument it does not have", (c) => (byId(c, "name").checks = [{ condition: { call: "required", args: { value: { path: "/form/name" }, extra: 1 } }, message: "x" }])],
  ["a check returning another type", (c) => (byId(c, "name").checks = [{ condition: { ...req("/form/name").condition, returnType: "string" }, message: "x" }])],
  ["a length check without a range", (c) => (byId(c, "name").checks = [{ condition: { call: "length", args: { value: { path: "/form/name" } } }, message: "x" }])],
  ["a length check with an empty range", (c) => (byId(c, "name").checks = [{ condition: { call: "length", args: { value: { path: "/form/name" }, min: 5, max: 2 } }, message: "x" }])],
  ["a length check with a bound that is no whole number", (c) => (byId(c, "name").checks = [{ condition: { call: "length", args: { value: { path: "/form/name" }, min: 1.5 } }, message: "x" }])],
  ["a pattern that is not valid", (c) => (byId(c, "name").validationRegexp = "([a-z")],
  ["a pattern over its bound", (c) => (byId(c, "name").validationRegexp = "a".repeat(B.idLength + 1))],
  ["a pattern that repeats a repeating group", (c) => (byId(c, "name").validationRegexp = "^(a+)+$")],
  ["a pattern that repeats an alternation", (c) => (byId(c, "name").validationRegexp = "^(a|aa)*$")],
  ["a pattern with a back reference", (c) => (byId(c, "name").validationRegexp = "^(a)\\1$")],
  // CheckBox
  ["a checkbox with a property it does not have", (c) => (byId(c, "agree").variant = "switch")],
  ["a checkbox with a check (this stage reads none on it)", (c) => (byId(c, "agree").checks = [req("/form/agree")])],
  ["a checkbox without a label", (c) => delete byId(c, "agree").label],
  ["a checkbox with a literal value", (c) => (byId(c, "agree").value = true)],
  ["a checkbox holding no boolean", (_c, d) => (d.form.agree = "yes")],
  // DateTimeInput
  ["a date input with a property it does not have", (c) => (byId(c, "day").placeholder = "x")],
  ["a date input that does not enable the date", (c) => delete byId(c, "day").enableDate],
  ["a date input that enables the time (time parts are not read in this stage)", (c) => (byId(c, "day").enableTime = true)],
  ["a date value with a time part", (_c, d) => (d.form.day = "2026-03-04T10:00")],
  ["a date value that is no day", (_c, d) => (d.form.day = "2026-02-30")],
  ["a date value over its bound", (_c, d) => (d.form.day = "1".repeat(B.idLength + 1))],
  ["a minimum with a time part", (c) => (byId(c, "day").min = "2026-01-01T00:00:00Z")],
  ["a bound maximum that is no day", (_c, d) => (d.last = "soon")],
  ["an empty range", (c) => (byId(c, "day").min = "2027-01-01")],
  ["a date check this stage does not read", (c) => (byId(c, "day").checks = [{ condition: { call: "length", args: { value: { path: "/form/day" }, min: 1 } }, message: "x" }])],
  // Value places
  ["two inputs on one value", (c) => (byId(c, "note").value = { path: "/form/name" })],
  ["an action that binds a part of an input's value holder", (c) => (byId(c, "go").action.event.context.all = { path: "/form" })],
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

  it("the obscured variant and a time part are refused with their own reasons", async () => {
    expect(await read(surface((c) => (byId(c, "name").variant = "obscured")))).toEqual({ ok: false, reason: "component name asks for a secret, which is never asked through a surface" });
    expect(await read(surface((c) => (byId(c, "day").enableTime = true)))).toEqual({ ok: false, reason: "component day asks for a time, which this stage does not read" });
    expect(await read(surface((c) => (byId(c, "name").extra = 1)))).toEqual({ ok: false, reason: "component name has a property this stage does not read" });
  });
});

describe("the action answers the surface's inputs", () => {
  async function model(edit?: (c: Any[], d: Any) => void) {
    const out = await read(surface(edit));
    if (!out.ok) expect.fail(out.reason);
    return out.model;
  }

  it("returns every input's value: the given one, else the data model's; a binding of the action takes the given value", async () => {
    const { resolveA2UiAction } = await load();
    const m = await model((_c, d) => (d.form.note = "Kept"));
    const out = resolveA2UiAction!(m, "go", [], [
      { path: "/form/name", value: "Zorbel" },
      { path: "/form/count", value: "3" },
      { path: "/form/agree", value: true },
      { path: "/form/day", value: "2026-05-06" },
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
        { path: "/form/day", value: "2026-05-06" },
      ],
    });
  });

  const refused: [string, { path: string; value: unknown }[], ((c: Any[], d: Any) => void)?][] = [
    ["an empty required value", [{ path: "/form/name", value: "" }, { path: "/form/day", value: "2026-05-06" }]],
    ["a value for no input", [{ path: "/form/name", value: "Z" }, { path: "/form/day", value: "2026-05-06" }, { path: "/last", value: "x" }]],
    ["a value given twice", [{ path: "/form/name", value: "Z" }, { path: "/form/name", value: "Y" }, { path: "/form/day", value: "2026-05-06" }]],
    ["a value of another kind", [{ path: "/form/name", value: "Z" }, { path: "/form/agree", value: "yes" }, { path: "/form/day", value: "2026-05-06" }]],
    ["a value over its bound", [{ path: "/form/name", value: "x".repeat(B.textLength + 1) }, { path: "/form/day", value: "2026-05-06" }]],
    ["a number field given no number", [{ path: "/form/name", value: "Z" }, { path: "/form/count", value: "1x" }, { path: "/form/day", value: "2026-05-06" }]],
    ["a date with a time part", [{ path: "/form/name", value: "Z" }, { path: "/form/day", value: "2026-05-06T08:00" }]],
    ["a date before the minimum", [{ path: "/form/name", value: "Z" }, { path: "/form/day", value: "2025-12-31" }]],
    ["a date after the maximum", [{ path: "/form/name", value: "Z" }, { path: "/form/day", value: "2027-01-01" }]],
    [
      "a value that breaks a pattern",
      [{ path: "/form/name", value: "Z1" }, { path: "/form/day", value: "2026-05-06" }],
      (c) => (byId(c, "name").validationRegexp = "^[A-Z]+$"),
    ],
    [
      "a value that breaks the email check",
      [{ path: "/form/name", value: "zorbel" }, { path: "/form/day", value: "2026-05-06" }],
      (c) => byId(c, "name").checks.push({ condition: { call: "email", args: { value: { path: "/form/name" } } }, message: "An address." }),
    ],
    [
      "a value that breaks a length check",
      [{ path: "/form/name", value: "Zorbel" }, { path: "/form/day", value: "2026-05-06" }],
      (c) => byId(c, "name").checks.push({ condition: { call: "length", args: { value: { path: "/form/name" }, max: 3 } }, message: "Short." }),
    ],
  ];
  for (const [name, values, edit] of refused) {
    it(`${name} is refused, never thrown`, async () => {
      const { resolveA2UiAction } = await load();
      const m = await model(edit);
      const call = () => resolveA2UiAction!(m, "go", [], values);
      expect(call).not.toThrow();
      const out = call();
      expect(out.ok, name).toBe(false);
    });
  }

  it("an empty optional value passes its other checks; a given one is judged by them", async () => {
    const { resolveA2UiAction, a2uiFieldProblem } = await load();
    const m = await model((c) => (byId(c, "note").checks = [{ condition: { call: "length", args: { value: { path: "/form/note" }, min: 3 } }, message: "Three at least." }]));
    const note = m.root.component === "Column" ? m.root.children[1] : null;
    if (note?.component !== "TextField") expect.fail("no text field");
    expect(a2uiFieldProblem!(note, "")).toBeNull();
    expect(a2uiFieldProblem!(note, "ab")).toBe("Three at least.");
    expect(a2uiFieldProblem!(note, "abc")).toBeNull();
    expect(a2uiFieldProblem!(note, 3)).toMatch(/is not a string/);
    const good = [{ path: "/form/name", value: "Z" }, { path: "/form/day", value: "2026-05-06" }];
    expect(resolveA2UiAction!(m, "go", [], good).ok).toBe(true);
    expect(resolveA2UiAction!(m, "go", [], [...good, { path: "/form/note", value: "ab" }]).ok).toBe(false);
  });

  it("a required date shows the check's message; a date out of range shows the host's", async () => {
    const { a2uiFieldProblem } = await load();
    const m = await model();
    const day = m.root.component === "Column" ? m.root.children[4] : null;
    if (day?.component !== "DateTimeInput") expect.fail("no date input");
    expect(a2uiFieldProblem!(day, "")).toBe("Pick a day.");
    expect(a2uiFieldProblem!(day, "2025-06-01")).toBe("Pick a date on or after 2026-01-01.");
    expect(a2uiFieldProblem!(day, "2027-06-01")).toBe("Pick a date on or before 2026-12-31.");
    expect(a2uiFieldProblem!(day, "2026-06-01")).toBeNull();
  });
});
