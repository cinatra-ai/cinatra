// A plain input step's schema compiles to a form surface (cinatra#5649): one
// input per property, of the kind its schema states, read whole by the
// surface reader; a schema with anything the catalogue cannot draw gives no
// surface; the answer of the form's submit comes back in the schema's shape,
// and the server's check refuses an answer of another shape or out of bounds.
// Made-up schemas only.
//
// red-first-expect: expected undefined to be type of 'function'
import { describe, expect, it } from "vitest";
import { readA2UiFrame } from "../a2ui-messages";
import { readA2UiSurface, resolveA2UiAction, type A2UiSurfaceModel, type A2UiSurfaceNode } from "../a2ui-surface-reader";
import type * as Translator from "../a2ui-choice-translator";

// Loaded inside the tests so that this file still loads where an export does
// not exist yet; each test then fails by its assertion.
async function load(): Promise<Partial<typeof Translator>> {
  const modulePath = "../a2ui-choice-translator";
  return (await import(/* @vite-ignore */ modulePath).catch(() => ({}))) as Partial<typeof Translator>;
}

type Any = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any
const RUN = "run-5649";
const SID = `${RUN}:hitl:gate-1`;

const MIXED = {
  type: "object",
  properties: {
    zorbel: { type: "string", title: "Zorbel name", description: "The name on the plinth.", minLength: 2, maxLength: 20, pattern: "^[a-z]+$" },
    note: { type: "string", title: "Plinth note", format: "multiline" },
    reach: { type: "string", title: "Reach address", format: "email" },
    count: { type: "integer", title: "Quill count", minimum: 1, maximum: 9 },
    weight: { type: "number", title: "Quill weight" },
    keep: { type: "boolean", title: "Keep the plinth" },
    tint: { type: "string", title: "Quill tint", enum: ["amber", "slate"] },
  },
  required: ["zorbel", "count", "tint"],
};

async function compile(schema: unknown): Promise<Any[] | null> {
  const t = await load();
  expect(t.translateFormStepToA2Ui).toBeTypeOf("function");
  return t.translateFormStepToA2Ui!(SID, schema) as Any[] | null;
}

async function model(schema: unknown): Promise<A2UiSurfaceModel> {
  const messages = await compile(schema);
  expect(messages).not.toBeNull();
  const read = readA2UiSurface(messages!.map((m) => readA2UiFrame(m, RUN)));
  if (!read.ok) throw new Error(read.reason);
  return read.model;
}

function nodes(node: A2UiSurfaceNode): A2UiSurfaceNode[] {
  return [node, ...(node.component === "Column" ? node.children.flatMap(nodes) : node.component === "Button" ? nodes(node.child) : [])];
}
const byId = (m: A2UiSurfaceModel, id: string) => nodes(m.root).find((n) => n.id === id)!;

describe("the form compiler (cinatra#5649)", () => {
  it("compiles a short text with its label, helper, required mark and checks", async () => {
    const m = await model({ type: "object", properties: { zorbel: MIXED.properties.zorbel }, required: ["zorbel"] });
    const field = byId(m, "field-0") as Extract<A2UiSurfaceNode, { component: "TextField" }>;
    expect(field).toMatchObject({ component: "TextField", label: "Zorbel name", variant: "shortText", valuePath: "/values/0", value: "", required: true });
    expect(field.checks.map((c) => c.call)).toEqual(["required", "length", "regex"]);
    expect(byId(m, "field-0-help")).toMatchObject({ component: "Text", text: "The name on the plinth.", variant: "caption" });
    const button = byId(m, "submit-btn") as Extract<A2UiSurfaceNode, { component: "Button" }>;
    expect(button.variant).toBe("primary");
    expect(button.child).toMatchObject({ component: "Text", text: "Continue" });
  });

  it("compiles a long text by the schema form's own signals, never by a name", async () => {
    for (const sub of [{ format: "multiline" }, { "x-multiline": true }, { description: "x".repeat(81) }]) {
      const m = await model({ type: "object", properties: { quill: { type: "string", title: "Quill", ...sub } } });
      expect(byId(m, "field-0")).toMatchObject({ component: "TextField", variant: "longText", required: false });
    }
    const short = await model({ type: "object", properties: { quill: { type: "string", "x-multiline": false, description: "x".repeat(81) } } });
    expect(byId(short, "field-0")).toMatchObject({ variant: "shortText", label: "quill" });
  });

  it("compiles an email, a whole number with its bounds, a number, a checkbox and a single pick", async () => {
    const m = await model(MIXED);
    expect((byId(m, "field-2") as Any).checks.map((c: Any) => c.call)).toEqual(["email"]);
    const count = byId(m, "field-3") as Any;
    expect(count).toMatchObject({ component: "TextField", variant: "number", required: true });
    expect(count.checks).toEqual([
      { call: "required", message: "Required" },
      { call: "regex", pattern: "^[+-]?[0-9]+$", message: "Enter a whole number." },
      { call: "numeric", min: 1, max: 9, message: "Enter a number from 1 to 9." },
    ]);
    expect(byId(m, "field-4")).toMatchObject({ component: "TextField", variant: "number", required: false, checks: [] });
    expect(byId(m, "field-5")).toMatchObject({ component: "CheckBox", label: "Keep the plinth", value: false });
    expect(byId(m, "field-6")).toMatchObject({ component: "ChoicePicker", label: "Quill tint", multiple: false, minSelected: 1, selected: [] });
    expect((byId(m, "field-6") as Any).options.map((o: Any) => o.value)).toEqual(["amber", "slate"]);
    expect(m.data.names).toEqual(["zorbel", "note", "reach", "count", "weight", "keep", "tint"]);
  });

  it("gives no surface for a schema with anything the catalogue cannot draw, so the step stays on the generic form", async () => {
    const one = (sub: Any, top: Any = {}) => ({ type: "object", properties: { zorbel: { type: "string" }, quill: sub }, ...top });
    const undrawable: unknown[] = [
      one({ type: "object", properties: {} }),
      one({ type: "array", items: { type: "string" } }),
      one({ type: "string", format: "date" }),
      one({ type: "string", format: "uri" }),
      one({ type: "string", "x-renderer": "@example/zorbel:plinth" }),
      one({ type: "string", "x-enum-titles": ["A"], enum: ["a"] }),
      one({ type: "string", default: "amber" }),
      one({ type: "string", "x-hidden": true }),
      one({ type: "string", pattern: "^(a+)+$" }),
      one({ type: "number", exclusiveMinimum: 0 }),
      one({ type: "string", enum: ["a", "a"] }),
      one({ type: "string", enum: [1, 2] }),
      one({ type: "string" }, { "x-renderer": "@example/zorbel:form" }),
      one({ type: "string" }, { allOf: [] }),
      one({ type: "string", enum: ["a"] }, { properties: { a: { type: "string", enum: ["x"] }, b: { type: "string", enum: ["y"] } }, required: ["a"] }),
      { type: "object", properties: {} },
      { type: "object" },
      { type: "string" },
      { type: "object", properties: { quill: { type: "string" } }, required: ["zorbel"] },
    ];
    for (const schema of undrawable) expect(await compile(schema)).toBeNull();
  });

  it("ignores the host's own notes on the step (an x- key other than a renderer)", async () => {
    const m = await model({ type: "object", properties: { quill: { type: "string" } }, "x-plinth-note": ["quill"] });
    expect(byId(m, "field-0")).toMatchObject({ component: "TextField" });
  });

  it("reads the submit back in the schema's shape: text as typed, number as a number, a box as a boolean, a pick as its value", async () => {
    const t = await load();
    const m = await model(MIXED);
    const typed = [
      { path: "/values/0", value: "abc" },
      { path: "/values/1", value: "" },
      { path: "/values/2", value: "a@b.example" },
      { path: "/values/3", value: "4" },
      { path: "/values/4", value: "2.5" },
      { path: "/values/5", value: true },
    ];
    const read = resolveA2UiAction(m, "submit-btn", [{ path: "/values/6", selected: ["slate"] }], typed);
    expect(read.ok).toBe(true);
    if (!read.ok) return;
    const action = { context: Object.fromEntries(read.context.map((e) => [e.key, e.value])), fields: Object.fromEntries(read.fields.map((f) => [f.path, f.value])) };
    expect(t.readFormStepAnswer!(MIXED, action)).toEqual({ zorbel: "abc", reach: "a@b.example", count: 4, weight: 2.5, keep: true, tint: "slate" });
    // An action of another form (other names) is no answer to this one.
    expect(t.readFormStepAnswer!(MIXED, { ...action, context: { ...action.context, names: ["quill"] } })).toBeNull();
    expect(t.readFormStepAnswer!(MIXED, { ...action, context: { ...action.context, "pick-6": ["umber"] } })).toBeNull();
  });

  it("the surface holds the submit while a check is broken", async () => {
    const m = await model(MIXED);
    const read = resolveA2UiAction(m, "submit-btn", [{ path: "/values/6", selected: ["amber"] }], [{ path: "/values/0", value: "ABC" }, { path: "/values/3", value: "4" }]);
    expect(read).toMatchObject({ ok: false });
  });

  it("the server's check refuses an answer of another kind, out of bounds or missing a required value", async () => {
    const t = await load();
    const ok = { zorbel: "abc", count: 3, tint: "amber" };
    expect(t.formStepAnswerProblem!(MIXED, ok)).toBeNull();
    expect(t.formStepAnswerProblem!(MIXED, { ...ok, unknownKey: 1, approved: true })).toBeNull();
    const refused: Any[] = [
      { ...ok, zorbel: undefined },
      { ...ok, zorbel: "   " },
      { ...ok, zorbel: "a" },
      { ...ok, zorbel: "ABC" },
      { ...ok, zorbel: 5 },
      { ...ok, count: 10 },
      { ...ok, count: 2.5 },
      { ...ok, count: "3" },
      { ...ok, weight: Number.NaN },
      { ...ok, reach: "plinth" },
      { ...ok, keep: "yes" },
      { ...ok, tint: "umber" },
      { ...ok, tint: undefined },
    ];
    for (const answer of refused) expect(t.formStepAnswerProblem!(MIXED, answer)).not.toBeNull();
    // A schema that gives no form is not checked here.
    expect(t.formStepAnswerProblem!({ type: "object", properties: { quill: { type: "array" } }, required: ["quill"] }, {})).toBeNull();
  });
});
