// The date input of the catalogue's default part (cinatra#5649), DateTimeInput
// for a date only, as the surface reader reads it, and its value as
// resolveA2UiAction answers it: a day written `YYYY-MM-DD`, or empty. It is an
// input as the checkbox and the text field are: the same value binding, the
// same count of data model writes to its path. Made-up surfaces only.
//
// red-first-expect: has a property this stage does not read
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

const req = (path: string, message = "Pick a day.") => ({ condition: { "@call": "required", args: { value: { "@path": path } } }, message });

const baseComponents = (): Any[] => [
  { id: "root", component: "Column", children: ["day", "by", "name", "go"] },
  { id: "day", component: "DateTimeInput", label: "Zorbel day", enableDate: true, enableTime: false, min: "2026-01-01", max: { "@path": "/last" }, value: { "@path": "/form/day" }, "@checks": [req("/form/day")] },
  { id: "by", component: "DateTimeInput", label: { "@path": "/byLabel" }, enableDate: true, value: { "@path": "/form/by" } },
  { id: "name", component: "TextField", label: "Zorbel name", value: { "@path": "/form/name" } },
  { id: "go", component: "Button", child: "go-label", variant: "primary", action: { event: { name: "send", context: { day: { "@path": "/form/day" } } } } },
  { id: "go-label", component: "Text", text: "Send" },
];
const baseData = (): Any => ({ form: { day: "", by: "", name: "" }, last: "2026-12-31", byLabel: "Plinth day", other: "x" });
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

describe("a well-formed surface of date inputs", () => {
  it("is read with each input's label, value, range, required mark, checks and count of writes", async () => {
    const m = await model((_c, d) => (d.form.day = "2026-03-04"));
    expect(child(m, 0)).toEqual({
      component: "DateTimeInput",
      id: "day",
      label: "Zorbel day",
      valuePath: "/form/day",
      value: "2026-03-04",
      min: "2026-01-01",
      max: "2026-12-31",
      required: true,
      checks: [{ call: "required", message: "Pick a day." }],
      writes: 1,
    });
    expect(child(m, 1)).toEqual({ component: "DateTimeInput", id: "by", label: "Plinth day", valuePath: "/form/by", value: "", min: null, max: null, required: false, checks: [], writes: 1 });
  });

  it("reads a leap day, and the first and the last day of a year", async () => {
    for (const day of ["2024-02-29", "2000-02-29", "2026-01-01", "2026-12-31"]) {
      const m = await model((_c, d) => (d.form.by = day));
      expect(child(m, 1), day).toMatchObject({ value: day });
    }
  });

  it("counts the writes to its path as every input does: a rebinding and back counts none, a write while elsewhere counts", async () => {
    const [create, comps, data] = surface();
    const rebind = (path: string) => frame("updateComponents", { components: baseComponents().map((x) => (x.id === "by" ? { ...x, value: { "@path": path } } : x)) });
    const writesOf = async (frames: unknown[]) => {
      const out = await read(frames);
      if (!out.ok) expect.fail(out.reason);
      const n = child(out.model, 1);
      return n?.component === "DateTimeInput" ? n.writes : null;
    };
    const withOther = frame("updateDataModel", { path: "/", value: { ...baseData(), form: { ...baseData().form, other: "" } } });
    expect(await writesOf([create!, comps!, data!])).toBe(1);
    expect(await writesOf([create!, comps!, withOther, rebind("/form/other"), rebind("/form/by")])).toBe(1);
    expect(await writesOf([create!, comps!, withOther, rebind("/form/other"), withOther, rebind("/form/by")])).toBe(2);
  });
});

// Each row: the fault, the surface that holds it, and the reason that names that fault (not any refusal).
const PROPERTY = "component day has a property this stage does not read";
const NO_DATE = "component day does not ask for a date";
const NOT_BOUND = "the value of component day is not a binding to the data model";
const NOT_DAY = "the value of component day is not a date written as YYYY-MM-DD";
const EMPTY_RANGE = "the range of component day is empty";
const ONLY_REQUIRED = "check 0 of component day is not read on a date input, which carries the required check only";
const textCheck = (call: string, args: Any = {}) => [{ condition: { "@call": call, args: { value: { "@path": "/form/day" }, ...args } }, message: "x" }];
const malformed: [string, (c: Any[], d: Any) => void, string][] = [
  ["a date input with a property it does not have", (c) => (byId(c, "day").placeholder = "x"), PROPERTY],
  ["a date input with a weight (not read in this stage)", (c) => (byId(c, "day").weight = 1), PROPERTY],
  ["a date input that does not enable the date", (c) => delete byId(c, "day").enableDate, NO_DATE],
  ["a date input that enables the date with no boolean", (c) => (byId(c, "day").enableDate = "yes"), NO_DATE],
  ["a date input that enables the time", (c) => (byId(c, "day").enableTime = true), "component day asks for a time, which this stage does not read"],
  ["a date input without a label", (c) => delete byId(c, "by").label, "the label of component by is not a string of at most 2000 characters"],
  ["a date input with a literal value", (c) => (byId(c, "day").value = "2026-03-04"), NOT_BOUND],
  ["a date input without a value", (c) => delete byId(c, "day").value, NOT_BOUND],
  ["a value that does not resolve", (_c, d) => delete d.form.day, "the value of component day does not resolve"],
  ["a value that is no string", (_c, d) => (d.form.day = 20260304), "the value of component day is not a string of at most 128 characters"],
  ["a value over its bound", (_c, d) => (d.form.day = "1".repeat(129)), "the value of component day is not a string of at most 128 characters"],
  ["a value with a time part", (_c, d) => (d.form.day = "2026-03-04T10:00"), NOT_DAY],
  ["a value with a zone", (_c, d) => (d.form.day = "2026-03-04Z"), NOT_DAY],
  ["a value that is no day of the calendar", (_c, d) => (d.form.day = "2026-02-30"), NOT_DAY],
  ["a leap day of a year that has none", (_c, d) => (d.form.day = "2100-02-29"), NOT_DAY],
  ["a month that does not exist", (_c, d) => (d.form.day = "2026-13-01"), NOT_DAY],
  ["a value written another way", (_c, d) => (d.form.day = "04.03.2026"), NOT_DAY],
  // The product's calendar names a year with four digits from 1000: an earlier day could not be picked.
  ["a day before the year 1000", (_c, d) => (d.form.day = "0999-12-31"), NOT_DAY],
  ["a literal minimum with a time part", (c) => (byId(c, "day").min = "2026-01-01T00:00:00Z"), "the minimum of component day is not a date written as YYYY-MM-DD"],
  ["a bound maximum that is no day", (_c, d) => (d.last = "soon"), "the maximum of component day is not a date written as YYYY-MM-DD"],
  ["a bound maximum that does not resolve", (_c, d) => delete d.last, "the maximum of component day is not a string of at most 2000 characters"],
  ["an empty range of literal days", (c) => ((byId(c, "day").min = "2027-01-01"), (byId(c, "day").max = "2026-12-31")), EMPTY_RANGE],
  ["an empty range from a bound maximum", (_c, d) => (d.last = "2025-12-31"), EMPTY_RANGE],
  ["a length check", (c) => (byId(c, "day")["@checks"] = textCheck("length", { min: 1 })), ONLY_REQUIRED],
  ["a numeric check", (c) => (byId(c, "day")["@checks"] = textCheck("numeric", { min: 1 })), ONLY_REQUIRED],
  ["an email check", (c) => (byId(c, "day")["@checks"] = textCheck("email")), ONLY_REQUIRED],
  ["a regex check", (c) => (byId(c, "day")["@checks"] = textCheck("regex", { pattern: "^2" })), "check 0 of component day is a check this stage does not read"],
  ["a check that does not read its input's value", (c) => (byId(c, "day")["@checks"] = [req("/form/by")]), "check 0 of component day does not read the value of its input"],
  ["a date input and a text field on one value", (c) => (byId(c, "name").value = { "@path": "/form/day" }), "two inputs share the value of component name"],
];

describe("each malformed date input yields cannot be shown, with the reason that names its fault, and no exception", () => {
  for (const [name, edit, reason] of malformed) {
    it(name, async () => {
      // The reader never throws: a throw fails this test.
      expect(await read(surface(edit))).toEqual({ ok: false, reason });
    });
  }
});

describe("every date input the reader accepts can be answered", () => {
  it("a required date whose range leaves no day is refused; a range of one day is read", async () => {
    // Required (the base surface's day input) and bound: the data model leaves no day.
    expect(await read(surface((_c, d) => (d.last = "2025-12-31")))).toEqual({ ok: false, reason: EMPTY_RANGE });
    const one = await model((c) => (byId(c, "day").min = "2026-12-31"));
    expect(child(one, 0)).toMatchObject({ min: "2026-12-31", max: "2026-12-31", required: true });
  });

  it("an optional date with an empty range is refused as well: no day could ever be given", async () => {
    expect(await read(surface((c, d) => ((byId(c, "day")["@checks"] = []), (d.last = "2025-12-31"))))).toEqual({ ok: false, reason: EMPTY_RANGE });
  });

  it("a bound range is decided on each read, from the data model the frames hold then", async () => {
    const [create, comps, data] = surface();
    const write = (last: string) => frame("updateDataModel", { path: "/", value: { ...baseData(), last } });
    expect((await read([create!, comps!, data!])).ok).toBe(true);
    // A later write that empties the range: the surface cannot be shown.
    expect(await read([create!, comps!, data!, write("2025-01-01")])).toEqual({ ok: false, reason: EMPTY_RANGE });
    // A write after it that opens the range again: it is read again.
    expect((await read([create!, comps!, data!, write("2025-01-01"), write("2026-06-30")])).ok).toBe(true);
  });
});

describe("the action answers the surface's date inputs", () => {
  it("returns every input's value: the given one, else the data model's; a binding of the action takes the given value", async () => {
    const { resolveA2UiAction } = await load();
    const m = await model((_c, d) => (d.form.by = "2026-07-08"));
    const out = resolveA2UiAction!(m, "go", [], [{ path: "/form/day", value: "2026-05-06" }]);
    expect(out).toEqual({
      ok: true,
      name: "send",
      context: [{ key: "day", value: "2026-05-06" }],
      fields: [
        { path: "/form/day", value: "2026-05-06" },
        { path: "/form/by", value: "2026-07-08" },
        { path: "/form/name", value: "" },
      ],
    });
  });

  const BREAKS = "a value breaks a check of its input";
  const GIVEN_NOT_DAY = "a given value is not a date written as YYYY-MM-DD";
  const refused: [string, { path: string; value: unknown }[], string][] = [
    ["no value for an empty required date", [], BREAKS],
    ["an empty required date", [{ path: "/form/day", value: "" }], BREAKS],
    ["a date of another kind", [{ path: "/form/day", value: true }], "a given value is not a string of at most 128 characters"],
    ["a date with a time part", [{ path: "/form/day", value: "2026-05-06T08:00" }], GIVEN_NOT_DAY],
    ["a date that is no day of the calendar", [{ path: "/form/day", value: "2026-04-31" }], GIVEN_NOT_DAY],
    ["a date before the minimum", [{ path: "/form/day", value: "2025-12-31" }], BREAKS],
    ["a date after the maximum", [{ path: "/form/day", value: "2027-01-01" }], BREAKS],
  ];
  for (const [name, values, reason] of refused) {
    it(`${name} is refused with the reason that names it, never thrown`, async () => {
      const { resolveA2UiAction } = await load();
      const m = await model();
      const call = () => resolveA2UiAction!(m, "go", [], values);
      expect(call).not.toThrow();
      expect(call()).toEqual({ ok: false, reason });
    });
  }

  it("a date's problem: the required check's message, the range's, or a reason naming it by its label", async () => {
    const { a2uiFieldProblem } = await load();
    const m = await model();
    const [day, by] = [child(m, 0), child(m, 1)];
    if (day?.component !== "DateTimeInput" || by?.component !== "DateTimeInput") expect.fail("no date inputs");
    expect(a2uiFieldProblem!(day, "")).toBe("Pick a day.");
    expect(a2uiFieldProblem!(day, "2025-06-01")).toBe("Pick a date on or after 2026-01-01.");
    expect(a2uiFieldProblem!(day, "2027-06-01")).toBe("Pick a date on or before 2026-12-31.");
    expect(a2uiFieldProblem!(day, "2026-06-01")).toBeNull();
    expect(a2uiFieldProblem!(by, "")).toBeNull();
    expect(a2uiFieldProblem!(by, "2026-06-31")).toBe("Plinth day is not a date written as YYYY-MM-DD");
    expect(a2uiFieldProblem!(by, 3)).toBe("Plinth day is not a string of at most 128 characters");
  });
});
