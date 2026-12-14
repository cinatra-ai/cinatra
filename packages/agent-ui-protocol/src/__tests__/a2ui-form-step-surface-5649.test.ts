// A plain input step's schema compiles to a form surface (cinatra#5649): text,
// long text, number and yes/no fields become TextFields and CheckBoxes with the
// checks the schema states, and one submit button. A schema with any other
// field kind, or a constraint the catalogue cannot check, gives no surface. The
// surface reader accepts every surface the compiler emits, and the submit's
// answer has the schema's shape. The adapter publishes the surface for a plain
// step of a run only. The server's check of an answer
// (`formStepAnswerProblem`) judges it by the checks the form writes into the
// surface. Made-up schemas only.
//
// red-first-expect: formStepAnswerProblem is not a function
// red-first-pin: each field kind becomes its catalogue input
// red-first-pin: a description longer than a line makes a long text
// red-first-pin: one bound alone gives its check alone
// red-first-pin: a host note on the step about its values
// red-first-pin: the most fields a form draws
// red-first-pin: the edges the reader allows compile
// red-first-pin: every surface the compiler emits is read by the reader
// red-first-pin: a schema that is no object schema with fields
// red-first-pin: one field of another kind keeps the whole step off the form
// red-first-pin: is each answered property under its name
// red-first-pin: leaves a blank text and an empty number out
// red-first-pin: the reader holds a value that breaks the schema's checks
// red-first-pin: is null for another action
// red-first-pin: keeps a property named __proto__
// red-first-pin: for a plain step of a run, in order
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
      return t.readFormStepAnswer!(schema, action);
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
    return { refused: null, answer: t.readFormStepAnswer!(SCHEMA, action) };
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

  it("is null for another action, other property names or another schema", async () => {
    const t = await load();
    const fields = [
      { path: "/values/0", value: "plinth" },
      { path: "/values/1", value: "" },
      { path: "/values/2", value: false },
      { path: "/values/3", value: "" },
    ];
    const names = { key: "names", value: ["zorbel", "weight", "keep", "story"] };
    expect(t.readFormStepAnswer!(SCHEMA, { name: "submit", context: [names], fields })).toEqual({ zorbel: "plinth", keep: false });
    expect(t.readFormStepAnswer!(SCHEMA, { name: "retry", context: [names], fields })).toBeNull();
    expect(t.readFormStepAnswer!(SCHEMA, { name: "submit", context: [{ key: "names", value: ["zorbel"] }], fields })).toBeNull();
    expect(t.readFormStepAnswer!(SCHEMA, { name: "submit", context: [names], fields: fields.slice(1) })).toBeNull();
    expect(t.readFormStepAnswer!({ type: "object", properties: { when: { type: "string", format: "date" } } }, { name: "submit", context: [names], fields })).toBeNull();
  });

  it("keeps a property named __proto__ as an own property", async () => {
    const t = await load();
    const schema = JSON.parse('{"type":"object","properties":{"__proto__":{"type":"string"}}}');
    const messages = t.translateFormStepToA2Ui!(SID, schema)!;
    const read = readA2UiSurface(messages.map((m) => readA2UiFrame(m, RUN)));
    expect(read.ok).toBe(true);
    const action = resolveA2UiAction((read as { model: A2UiSurfaceModel }).model, "submit-btn", [], [{ path: "/values/0", value: "plinth" }]);
    const answer = t.readFormStepAnswer!(schema, action as never)!;
    expect(Object.hasOwn(answer, "__proto__")).toBe(true);
    expect(Object.getPrototypeOf(answer)).toBe(Object.prototype);
  });
});

describe("the server's check of an answer reads the form's checks", () => {
  const SCHEMA = {
    type: "object",
    properties: {
      zorbel: { type: "string", title: "Zorbel name", minLength: 2, maxLength: 12 },
      mail: { type: "string", title: "Quill mail", format: "email", maxLength: 120 },
      weight: { type: "number", title: "Plinth weight", minimum: 1, maximum: 9 },
      keep: { type: "boolean", title: "Keep the plinth" },
      story: { type: "string", title: "Plinth story", format: "multiline" },
    },
    required: ["zorbel", "weight"],
  };

  it("refuses an answer that breaks a check, and takes one that keeps them", async () => {
    const t = await load();
    const problem = (answer: Record<string, unknown>) => t.formStepAnswerProblem!(SCHEMA, answer);
    expect(problem({ zorbel: "plinth", weight: 2 })).toBeNull();
    expect(problem({ zorbel: "plinth", weight: 9, mail: "quill@example.org", keep: false, story: "a\nb", other: 1 })).toBeNull();
    // The catalogue's `required`: given unless absent, null or empty; spaces are given.
    expect(problem({ zorbel: "   ", weight: 2 })).toBeNull();
    expect(problem({ weight: 2 })).toBe('the answer to "Zorbel name" breaks its check: Required');
    expect(problem({ zorbel: "", weight: 2 })).toBe('the answer to "Zorbel name" breaks its check: Required');
    expect(problem({ zorbel: "plinth" })).toBe('the answer to "Plinth weight" breaks its check: Required');
    expect(problem({ zorbel: "p", weight: 2 })).toBe('the answer to "Zorbel name" breaks its check: Enter 2 to 12 characters.');
    expect(problem({ zorbel: "a much too long plinth", weight: 2 })).toBe('the answer to "Zorbel name" breaks its check: Enter 2 to 12 characters.');
    expect(problem({ zorbel: "pl\nth", weight: 2 })).toMatch(/^the answer to "Zorbel name" breaks its check: .*does not show/);
    expect(problem({ zorbel: 7, weight: 2 })).toBe('the answer to "Zorbel name" is not a text');
    expect(problem({ zorbel: "plinth", weight: 12 })).toBe('the answer to "Plinth weight" breaks its check: Enter a number from 1 to 9.');
    expect(problem({ zorbel: "plinth", weight: 0.5 })).toBe('the answer to "Plinth weight" breaks its check: Enter a number from 1 to 9.');
    expect(problem({ zorbel: "plinth", weight: "2" })).toBe('the answer to "Plinth weight" is not a number');
    expect(problem({ zorbel: "plinth", weight: Number.NaN })).toBe('the answer to "Plinth weight" is not a number');
    expect(problem({ zorbel: "plinth", weight: 2, mail: "not an address" })).toBe('the answer to "Quill mail" breaks its check: Enter a valid email address.');
    expect(problem({ zorbel: "plinth", weight: 2, keep: "yes" })).toBe('the answer to "Keep the plinth" is not a yes or no');
    // A text with no maxLength is held to the surface's text bound, as its input holds it.
    expect(problem({ zorbel: "plinth", weight: 2, story: "S".repeat(2000) })).toBeNull();
    expect(problem({ zorbel: "plinth", weight: 2, story: "S".repeat(2001) })).toMatch(/^the answer to "Plinth story" breaks its check: .*at most 2000 characters/);
  });

  it("reads nothing for a schema that gives no form", async () => {
    const t = await load();
    expect(t.formStepAnswerProblem!({ type: "object", properties: { when: { type: "string", format: "date" } }, required: ["when"] }, {})).toBeNull();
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
