// A plain input step's schema compiles to a form surface (cinatra#5649): text,
// long text, number and yes/no fields become TextFields and CheckBoxes with the
// checks the schema states, and one submit button. A schema with any other
// field kind, or a constraint the catalogue cannot check, gives no surface. The
// surface reader accepts every surface the compiler emits, and the submit's
// answer has the schema's shape. The adapter publishes the surface for a plain
// step of a run only. Made-up schemas only.
//
// red-first-expect: a plain input step compiles to a form surface
// red-first-expect: the adapter publishes the form surface of a plain step
// red-first-pin: not for a setup question, another renderer or a schema that gives no form
import { describe, expect, it } from "vitest";
import { readA2UiFrame, type A2UiMessage } from "../a2ui-messages";
import { readA2UiSurface, resolveA2UiAction, type A2UiSurfaceModel, type A2UiSurfaceNode } from "../a2ui-surface-reader";
import type * as Translator from "../a2ui-choice-translator";

// Loaded inside the tests so that this file still loads where an export does
// not exist yet; each test then fails by its assertion.
async function load(): Promise<Partial<typeof Translator>> {
  const modulePath = "../a2ui-choice-translator";
  const t = (await import(/* @vite-ignore */ modulePath).catch(() => ({}))) as Partial<typeof Translator>;
  expect(t.translateFormStepToA2Ui, "a plain input step compiles to a form surface").toBeTypeOf("function");
  return t;
}

type Any = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any
const RUN = "run-5649";
const SID = `${RUN}:hitl:gate-1`;
const FALLBACK = "@cinatra-ai/agent-builder:schema-field-fallback";

async function compile(schema: unknown): Promise<A2UiMessage[] | null> {
  const t = await load();
  return t.translateFormStepToA2Ui!(SID, schema);
}

/** The frames of the compiled surface read by the surface reader; a refusal fails the test with its reason. */
async function read(schema: unknown): Promise<A2UiSurfaceModel> {
  const messages = await compile(schema);
  expect(messages, "the schema compiles").not.toBeNull();
  const result = readA2UiSurface(messages!.map((m) => readA2UiFrame(m, RUN)));
  if (!result.ok) throw new Error(`the reader refused the surface: ${result.reason}`);
  return result.model;
}

const nodes = (n: A2UiSurfaceNode): A2UiSurfaceNode[] => [n, ...(n.component === "Column" ? n.children.flatMap(nodes) : n.component === "Button" ? nodes(n.child) : [])];
const inputs = (m: A2UiSurfaceModel) => nodes(m.root).filter((n) => n.component === "TextField" || n.component === "CheckBox");
const texts = (m: A2UiSurfaceModel) => nodes(m.root).flatMap((n) => (n.component === "Text" ? [n.text] : []));

const ALL_KINDS = {
  type: "object",
  title: "Plinth details",
  description: "Tell us about the plinth.",
  properties: {
    zorbel: { type: "string", title: "Zorbel name", description: "The name on the plinth.", minLength: 2, maxLength: 12 },
    story: { type: "string", title: "Plinth story", format: "multiline" },
    note: { type: "string", title: "Short note", "x-multiline": false, description: "A".repeat(90) },
    mail: { type: "string", title: "Quill mail", format: "email" },
    weight: { type: "number", title: "Plinth weight", minimum: 0.5, maximum: 9 },
    keep: { type: "boolean", title: "Keep the plinth" },
    plain: { type: "string" },
  },
  required: ["zorbel", "weight", "keep"],
  additionalProperties: false,
};

describe("the kinds that compile", () => {
  it("each field kind becomes its catalogue input with the schema's label, helper and checks, read back by the surface reader", async () => {
    const model = await read(ALL_KINDS);
    const fields = inputs(model) as Any[];
    expect(fields.map((f) => [f.component, f.variant ?? null, f.label])).toEqual([
      ["TextField", "shortText", "Zorbel name"],
      ["TextField", "longText", "Plinth story"],
      ["TextField", "shortText", "Short note"],
      ["TextField", "shortText", "Quill mail"],
      ["TextField", "number", "Plinth weight"],
      ["CheckBox", null, "Keep the plinth"],
      ["TextField", "shortText", "plain"],
    ]);
    expect(fields[0].checks).toEqual([
      { call: "required", message: "Required" },
      { call: "length", min: 2, max: 12, message: "Enter 2 to 12 characters." },
    ]);
    expect(fields[3].checks).toEqual([{ call: "email", message: "Enter a valid email address." }]);
    expect(fields[4].checks).toEqual([
      { call: "required", message: "Required" },
      { call: "numeric", min: 0.5, max: 9, message: "Enter a number from 0.5 to 9." },
    ]);
    expect(fields[6].checks).toEqual([]);
    expect(texts(model)).toEqual(expect.arrayContaining(["Plinth details", "Tell us about the plinth.", "The name on the plinth.", "Continue"]));
    expect(model.data).toEqual({ names: Object.keys(ALL_KINDS.properties), values: ["", "", "", "", "", false, ""] });
  });

  it("a description longer than a line makes a long text; an explicit x-multiline wins", async () => {
    const model = await read({ type: "object", properties: { a: { type: "string", description: "B".repeat(81) }, b: { type: "string", description: "B".repeat(81), "x-multiline": false } } });
    expect((inputs(model) as Any[]).map((f) => f.variant)).toEqual(["longText", "shortText"]);
  });

  it("one bound alone gives its check alone", async () => {
    const model = await read({
      type: "object",
      properties: { a: { type: "string", minLength: 3 }, b: { type: "string", maxLength: 4 }, c: { type: "number", minimum: -1 }, d: { type: "number", maximum: 7 } },
    });
    expect((inputs(model) as Any[]).map((f) => f.checks)).toEqual([
      [{ call: "length", min: 3, max: null, message: "Enter at least 3 characters." }],
      [{ call: "length", min: null, max: 4, message: "Enter at most 4 characters." }],
      [{ call: "numeric", min: -1, max: null, message: "Enter a number of at least -1." }],
      [{ call: "numeric", min: null, max: 7, message: "Enter a number of at most 7." }],
    ]);
  });

  it("a host note on the step about its values does not stop the form", async () => {
    const model = await read({ type: "object", "x-gate-keys-not-from-run-inputs": ["zorbel"], properties: { zorbel: { type: "string" } } });
    expect(inputs(model)).toHaveLength(1);
  });

  it("the most fields a form draws is read by the reader whole", async () => {
    const properties = Object.fromEntries(Array.from({ length: 50 }, (_, i) => [`f${i}`, { type: "string", title: `Field ${i}`, description: `Help ${i}` }]));
    const model = await read({ type: "object", properties });
    expect(inputs(model)).toHaveLength(50);
    expect(await compile({ type: "object", properties: { ...properties, f50: { type: "string" } } })).toBeNull();
  });

  it("the edges the reader allows compile, are read, and can be answered", async () => {
    const t = await load();
    const answer = async (schema: Any, value: string) => {
      const model = await read(schema);
      const action = resolveA2UiAction(model, "submit-btn", [], [{ path: "/values/0", value }]);
      if (!action.ok) throw new Error(action.reason);
      const answer = t.readFormStepAnswer!(schema, action);
      if (!answer.ok) throw new Error(answer.reason);
      return answer.answer;
    };
    const req = (sub: Any) => ({ type: "object", properties: { zorbel: sub }, required: ["zorbel"] });
    // The shortest address the email check reads is six characters.
    expect(await answer(req({ type: "string", format: "email", maxLength: 6 }), "a@b.cd")).toEqual({ zorbel: "a@b.cd" });
    expect(await answer(req({ type: "string", format: "email", minLength: 6, maxLength: 6 }), "a@b.cd")).toEqual({ zorbel: "a@b.cd" });
    // An optional field can always be answered empty, whatever its bounds.
    expect(await answer({ type: "object", properties: { zorbel: { type: "string", format: "email", maxLength: 5 } } }, "")).toEqual({});
    expect(await answer({ type: "object", properties: { zorbel: { type: "string", maxLength: 0 } } }, "")).toEqual({});
    expect(await answer(req({ type: "string", minLength: 2000 }), "Z".repeat(2000))).toEqual({ zorbel: "Z".repeat(2000) });
    expect(await answer(req({ type: "number", minimum: 3, maximum: 3 }), "3")).toEqual({ zorbel: 3 });
  });

  it("every surface the compiler emits is read by the reader, over each kind, bound and requiredness", async () => {
    const t = await load();
    const lengths = [undefined, 0, 1, 5, 6, 7, 2000, 2001];
    const numbers = [undefined, -1, 0, 3, 9];
    const subs: Any[] = [{ type: "boolean" }];
    for (const extra of [{}, { format: "email" }, { format: "multiline" }, { "x-multiline": true }, { format: "email", "x-multiline": true }]) {
      for (const minLength of lengths) for (const maxLength of lengths) subs.push({ type: "string", ...extra, ...(minLength === undefined ? {} : { minLength }), ...(maxLength === undefined ? {} : { maxLength }) });
    }
    for (const minimum of numbers) for (const maximum of numbers) subs.push({ type: "number", ...(minimum === undefined ? {} : { minimum }), ...(maximum === undefined ? {} : { maximum }) });
    let compiled = 0;
    for (const sub of subs) {
      for (const required of [[], ["zorbel"]]) {
        const schema = { type: "object", properties: { zorbel: sub }, required };
        const messages = t.translateFormStepToA2Ui!(SID, schema);
        if (messages === null) continue;
        compiled += 1;
        const result = readA2UiSurface(messages.map((m) => readA2UiFrame(m, RUN)));
        expect(result.ok ? "read" : result.reason, JSON.stringify(schema)).toBe("read");
      }
    }
    expect(compiled).toBeGreaterThan(subs.length);
  });
});

describe("the steps that do not compile", () => {
  const one = (sub: unknown, extra: Record<string, unknown> = {}) => ({ type: "object", properties: { zorbel: sub }, ...extra });
  const cases: [string, unknown][] = [
    ["a date", one({ type: "string", format: "date" })],
    ["another format", one({ type: "string", format: "uri" })],
    ["an enum", one({ type: "string", enum: ["amber", "slate"] })],
    ["a pattern", one({ type: "string", pattern: "^[a-z]+$" })],
    ["a whole number", one({ type: "integer" })],
    ["an array", one({ type: "array", items: { type: "string" } })],
    ["an object", one({ type: "object", properties: { a: { type: "string" } } })],
    ["a file", one({ type: "string", contentEncoding: "base64" })],
    ["no type", one({ title: "Zorbel" })],
    ["a default", one({ type: "string", default: "plinth" })],
    ["a hidden field", one({ type: "string", "x-hidden": true })],
    ["a renderer of its own on the field", one({ type: "string", "x-renderer": "@example/zorbel:picker" })],
    ["an exclusive bound", one({ type: "number", exclusiveMinimum: 0 })],
    ["a length that is no whole number", one({ type: "string", minLength: 1.5 })],
    ["an empty length range", one({ type: "string", minLength: 5, maxLength: 2 })],
    ["an empty number range", one({ type: "number", minimum: 5, maximum: 2 })],
    ["a renderer of its own on the step", one({ type: "string" }, { "x-renderer": "@example/zorbel:form" })],
    ["the schema of one start input", one({ type: "string" }, { "x-required": true })],
    ["a combinator on the step", one({ type: "string" }, { oneOf: [] })],
    ["additional properties as a schema", one({ type: "string" }, { additionalProperties: { type: "string" } })],
    ["a required name no property declares", one({ type: "string" }, { required: ["other"] })],
    ["a title past the text bound", one({ type: "string", title: "T".repeat(2001) })],
  ];
  it.each(cases)("%s gives no surface", async (_why, schema) => {
    await load();
    expect(await compile(schema)).toBeNull();
  });

  it("a schema that is no object schema with fields gives no surface", async () => {
    for (const schema of [null, "x", [], { type: "string" }, { type: "object" }, { type: "object", properties: {} }]) {
      expect(await compile(schema)).toBeNull();
    }
  });

  // Where the surface reader would refuse the surface, the step compiles to no surface (never a refused one).
  const reader: [string, unknown][] = [
    ["a required email whose maximum is below the shortest address", one({ type: "string", format: "email", maxLength: 5 }, { required: ["zorbel"] })],
    ["a required email whose range ends below the shortest address", one({ type: "string", format: "email", minLength: 1, maxLength: 5 }, { required: ["zorbel"] })],
    ["an email check on a long text", one({ type: "string", format: "email", "x-multiline": true })],
    ["a required number whose minimum is above its maximum", one({ type: "number", minimum: 9, maximum: 1 }, { required: ["zorbel"] })],
    ["a required text of at most 0 characters", one({ type: "string", maxLength: 0 }, { required: ["zorbel"] })],
    ["a length minimum above the text bound", one({ type: "string", minLength: 2001 })],
    ["a required length minimum above the text bound", one({ type: "string", minLength: 2001, maxLength: 3000 }, { required: ["zorbel"] })],
  ];
  it.each(reader)("%s gives no surface", async (_why, schema) => {
    await load();
    expect(await compile(schema)).toBeNull();
  });

  it("one field of another kind keeps the whole step off the form", async () => {
    expect(await compile({ type: "object", properties: { a: { type: "string" }, b: { type: "boolean" }, when: { type: "string", format: "date" } } })).toBeNull();
  });
});

describe("the submit's answer", () => {
  const SCHEMA = {
    type: "object",
    properties: {
      zorbel: { type: "string", title: "Zorbel name", maxLength: 12 },
      weight: { type: "number", title: "Plinth weight", minimum: 1, maximum: 9 },
      keep: { type: "boolean", title: "Keep the plinth" },
      story: { type: "string", title: "Plinth story", format: "multiline" },
    },
    required: ["zorbel"],
  };

  async function submit(values: { path: string; value: unknown }[]) {
    const t = await load();
    const model = await read(SCHEMA);
    const action = resolveA2UiAction(model, "submit-btn", [], values);
    if (!action.ok) return { refused: action.reason, answer: null };
    const answer = t.readFormStepAnswer!(SCHEMA, action);
    if (!answer.ok) throw new Error(answer.reason);
    return { refused: null, answer: answer.answer };
  }

  it("is each answered property under its name: a text as typed, a number as a number, a checkbox as a boolean", async () => {
    const { answer } = await submit([
      { path: "/values/0", value: "plinth" },
      { path: "/values/1", value: "2.5" },
      { path: "/values/2", value: true },
      { path: "/values/3", value: "line one\nline two" },
    ]);
    expect(answer).toEqual({ zorbel: "plinth", weight: 2.5, keep: true, story: "line one\nline two" });
  });

  it("leaves a blank text and an empty number out; an untouched checkbox is false", async () => {
    const { answer } = await submit([{ path: "/values/0", value: "plinth" }]);
    expect(answer).toEqual({ zorbel: "plinth", keep: false });
  });

  it("the reader holds a value that breaks the schema's checks: a required value missing, a number out of range, a text too long", async () => {
    const breaks = "a value breaks a check of its input";
    expect((await submit([])).refused).toBe(breaks);
    expect((await submit([{ path: "/values/0", value: "plinth" }, { path: "/values/1", value: "12" }])).refused).toBe(breaks);
    expect((await submit([{ path: "/values/0", value: "a much too long plinth" }])).refused).toBe(breaks);
  });

  it("refuses, with its reason, an answer the surface could not have sent", async () => {
    const t = await load();
    const ok = [
      { path: "/values/0", value: "plinth" },
      { path: "/values/1", value: "" },
      { path: "/values/2", value: false },
      { path: "/values/3", value: "" },
    ];
    const names = { key: "names", value: ["zorbel", "weight", "keep", "story"] };
    const answer = (fields: { path: string; value: unknown }[], extra: Partial<{ name: string; context: { key: string; value: unknown }[] }> = {}, schema: unknown = SCHEMA) =>
      t.readFormStepAnswer!(schema, { name: "submit", context: [names], fields, ...extra });
    const at = (i: number, value: unknown) => ok.map((f, j) => (j === i ? { ...f, value } : f));
    expect(answer(ok)).toEqual({ ok: true, answer: { zorbel: "plinth", keep: false } });
    const refusals: [unknown, string][] = [
      [answer(ok, {}, { type: "object", properties: { when: { type: "string", format: "date" } } }), "the step's schema gives no form"],
      [answer(ok, { name: "retry" }), "the action is not the form's submit"],
      [answer(ok, { context: [{ key: "names", value: ["zorbel"] }] }), "the action names other fields than the form"],
      [answer(ok, { context: [] }), "the action names other fields than the form"],
      [answer([...ok, { path: "/values/4", value: "x" }]), "a value is given for a path the form does not bind"],
      [answer([...ok, { path: "/names", value: "x" }]), "a value is given for a path the form does not bind"],
      [answer([...ok, ok[0]!]), "a value is given twice"],
      [answer(ok.slice(1)), 'the value of "Zorbel name" is missing'],
      [answer(at(0, 5)), 'the value of "Zorbel name" is not a text'],
      [answer(at(2, "true")), 'the value of "Keep the plinth" is not a yes or no'],
      [answer(at(1, 3)), 'the value of "Plinth weight" is not a text'],
      [answer(at(0, "")), 'the value of "Zorbel name" is required'],
      [answer(at(0, "a much too long plinth")), 'the value of "Zorbel name" has a length out of its range'],
      [answer(at(0, "plin\nth")), 'the value of "Zorbel name" holds a character its field does not show'],
      [answer(at(3, "line\rbreak")), 'the value of "Plinth story" holds a character its field does not show'],
      [answer(at(3, "Z".repeat(2001))), 'the value of "Plinth story" is longer than 2000 characters'],
      [answer(at(1, "12")), 'the value of "Plinth weight" is out of its range'],
      [answer(at(1, " 3")), 'the value of "Plinth weight" is not a number'],
      [answer(at(1, "three")), 'the value of "Plinth weight" is not a number'],
    ];
    for (const [read, reason] of refusals) expect(read).toEqual({ ok: false, reason });
    const mail = { type: "object", properties: { mail: { type: "string", title: "Quill mail", format: "email" } } };
    expect(answer([{ path: "/values/0", value: "a@b" }], { context: [{ key: "names", value: ["mail"] }] }, mail)).toEqual({ ok: false, reason: 'the value of "Quill mail" is not an email address' });
  });

  it("refuses a number no JSON answer can carry, which the reader alone would let through on an unbounded field", async () => {
    const t = await load();
    const schema = { type: "object", properties: { weight: { type: "number", title: "Plinth weight" } } };
    const model = await read(schema);
    const action = resolveA2UiAction(model, "submit-btn", [], [{ path: "/values/0", value: "1e999" }]);
    expect(action.ok).toBe(true);
    expect(t.readFormStepAnswer!(schema, action as never)).toEqual({ ok: false, reason: 'the value of "Plinth weight" is not a finite number' });
  });

  it("agrees with the reader on every value: what the reader lets a person submit is read, what it refuses is refused", async () => {
    const t = await load();
    const schema = {
      type: "object",
      properties: {
        code: { type: "string", title: "Code", minLength: 2, maxLength: 4 },
        mail: { type: "string", title: "Mail", format: "email" },
        weight: { type: "number", title: "Weight", minimum: -1, maximum: 2.5 },
        keep: { type: "boolean", title: "Keep" },
        story: { type: "string", title: "Story", "x-multiline": true },
      },
      required: ["code", "weight"],
    };
    const model = await read(schema);
    const valid: unknown[] = ["ab", "", "1", false, ""];
    const candidates: unknown[][] = [
      ["", "a", "ab", "abcd", "abcde", "a\nb", " ", "  ", 5, true, null],
      ["", "a@b.cd", "a@b", "x", " a@b.cd", 1],
      ["", "0", "2.5", "3", "-1", "-1.5", "1e999", "abc", " 1", "1.", ".5", "+2", 1, false],
      [true, false, "true", 0, null],
      ["", "x\ny", "x\ty", "x\ry", "x\u0001", "\u0085", "Z".repeat(2000), "Z".repeat(2001)],
    ];
    let compared = 0;
    for (const [i, list] of candidates.entries()) {
      for (const candidate of list) {
        const values = valid.map((v, j) => ({ path: `/values/${j}`, value: j === i ? candidate : v }));
        const byReader = resolveA2UiAction(model, "submit-btn", [], values);
        const names = { key: "names", value: Object.keys(schema.properties) };
        const byForm = t.readFormStepAnswer!(schema, byReader.ok ? byReader : { name: "submit", context: [names], fields: values });
        expect(byForm.ok, `${JSON.stringify(candidate)} at field ${i}: reader ${byReader.ok ? "reads" : byReader.reason}`).toBe(byReader.ok);
        compared += 1;
      }
    }
    expect(compared).toBe(candidates.flat().length);
  });

  it("keeps a property named __proto__ as an own property", async () => {
    const t = await load();
    const schema = JSON.parse('{"type":"object","properties":{"__proto__":{"type":"string"}}}');
    const messages = t.translateFormStepToA2Ui!(SID, schema)!;
    const read = readA2UiSurface(messages.map((m) => readA2UiFrame(m, RUN)));
    expect(read.ok).toBe(true);
    const action = resolveA2UiAction((read as { model: A2UiSurfaceModel }).model, "submit-btn", [], [{ path: "/values/0", value: "plinth" }]);
    const result = t.readFormStepAnswer!(schema, action as never);
    if (!result.ok) throw new Error(result.reason);
    expect(Object.hasOwn(result.answer, "__proto__")).toBe(true);
    expect(Object.getPrototypeOf(result.answer)).toBe(Object.prototype);
  });

  it("every value the compiled surface starts with is read by the reader, and every optional field can be brought back to empty", async () => {
    const model = await read(ALL_KINDS);
    for (const field of inputs(model) as Any[]) {
      expect(field.value).toBe(field.component === "CheckBox" ? false : "");
      if (field.component === "TextField" && !field.required) {
        // The two required fields of ALL_KINDS are answered; this optional one is typed into, then emptied again.
        const filled = [{ path: "/values/0", value: "plinth" }, { path: "/values/4", value: "1" }];
        const typed = resolveA2UiAction(model, "submit-btn", [], [...filled, { path: field.valuePath, value: field.label === "Quill mail" ? "a@b.cd" : "Zz" }]);
        const back = resolveA2UiAction(model, "submit-btn", [], [...filled, { path: field.valuePath, value: "" }]);
        expect([typed.ok ? "read" : typed.reason, back.ok ? "read" : back.reason], field.label).toEqual(["read", "read"]);
      }
    }
  });
});

describe("the adapter publishes the form surface", () => {
  async function published(schema: Record<string, unknown>, xRenderer: string, reviewTaskId: string): Promise<A2UiMessage[]> {
    const { A2UiAdapter } = await import("../a2ui-adapter");
    const out: A2UiMessage[] = [];
    new A2UiAdapter(RUN, RUN, async (m) => void out.push(m)).onInterrupt(schema, xRenderer, {}, reviewTaskId);
    await new Promise((r) => setTimeout(r, 0));
    await new Promise((r) => setTimeout(r, 0));
    return out;
  }
  const SCHEMA = { type: "object", properties: { zorbel: { type: "string", title: "Zorbel name" }, keep: { type: "boolean" } }, required: ["zorbel"] };

  it("for a plain step of a run, in order, and the reader accepts it", async () => {
    const out = await published(SCHEMA, FALLBACK, "wayflow-gate-1");
    expect(out.length, "the adapter publishes the form surface of a plain step").toBe(3);
    const frames = out.map((m) => readA2UiFrame(m, RUN));
    expect(frames.map((f) => f?.kind)).toEqual(["createSurface", "updateComponents", "updateDataModel"]);
    expect(frames.every((f) => f?.surfaceId === `${RUN}:hitl:wayflow-gate-1`)).toBe(true);
    expect(readA2UiSurface(frames).ok).toBe(true);
  });

  it("not for a setup question, another renderer or a schema that gives no form", async () => {
    expect(await published(SCHEMA, FALLBACK, `setup-${RUN}`)).toEqual([]);
    expect(await published(SCHEMA, "@example/zorbel:form", "wayflow-gate-1")).toEqual([]);
    expect(await published({ type: "object", properties: { when: { type: "string", format: "date" } } }, FALLBACK, "wayflow-gate-1")).toEqual([]);
  });
});
