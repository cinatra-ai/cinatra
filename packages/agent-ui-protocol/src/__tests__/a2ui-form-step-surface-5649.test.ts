// The form surface of a plain input step is built from the step's fields as
// the host decided them (cinatra#5649): short text, long text, number and
// yes/no fields become TextFields and CheckBoxes starting with their values,
// a required text or number field carries the required check, and one button
// submits. The builder reads no schema; it enforces only the surface reader's
// rules, and fields outside them give no surface. The surface reader reads
// every surface the builder builds, and the submit's answer is read with the
// same fields. The adapter publishes the surface where the host's reader gives
// a step's form. Made-up fields only.
//
// red-first-expect: a plain input step compiles to a form surface
// red-first-expect: the adapter publishes the form surface of a plain step
// red-first-pin: not for another renderer, a step the reader gives no form or an adapter built without a reader
import { describe, expect, it, vi } from "vitest";
import { readA2UiFrame, type A2UiMessage } from "../a2ui-messages";
import { readA2UiSurface, resolveA2UiAction, type A2UiSurfaceModel, type A2UiSurfaceNode } from "../a2ui-surface-reader";
import type * as Translator from "../a2ui-choice-translator";
import type { FormStep, FormStepField } from "../a2ui-choice-translator";

// Loaded inside the tests so that this file still loads where an export does
// not exist yet; each test then fails by its assertion.
async function load(): Promise<typeof Translator> {
  const modulePath = "../a2ui-choice-translator";
  const t = (await import(/* @vite-ignore */ modulePath).catch(() => ({}))) as Partial<typeof Translator>;
  expect(t.translateFormStepToA2Ui, "a plain input step compiles to a form surface").toBeTypeOf("function");
  return t as typeof Translator;
}

type Any = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any
const RUN = "run-5649";
const SID = `${RUN}:hitl:gate-1`;
const FALLBACK = "@cinatra-ai/agent-builder:schema-field-fallback";

const field = (name: string, kind: FormStepField["kind"], extra: Partial<FormStepField> = {}): FormStepField => ({
  name,
  kind,
  label: `The ${name}`,
  description: null,
  required: false,
  seed: kind === "boolean" ? false : null,
  ...extra,
});
const step = (fields: FormStepField[], extra: Partial<FormStep> = {}): FormStep => ({ heading: null, description: null, fields, ...extra });

async function build(s: FormStep, surfaceId = SID): Promise<A2UiMessage[] | null> {
  const t = await load();
  return t.translateFormStepToA2Ui(surfaceId, s);
}

/** The frames of the built surface read by the surface reader; a refusal fails the test with its reason. */
async function read(s: FormStep, surfaceId = SID): Promise<A2UiSurfaceModel> {
  const messages = await build(s, surfaceId);
  expect(messages, "the fields build a surface").not.toBeNull();
  const result = readA2UiSurface(messages!.map((m) => readA2UiFrame(m, RUN)));
  if (!result.ok) throw new Error(`the reader refused the surface: ${result.reason}`);
  return result.model;
}

const nodes = (n: A2UiSurfaceNode): A2UiSurfaceNode[] => [n, ...(n.component === "Column" ? n.children.flatMap(nodes) : n.component === "Button" ? nodes(n.child) : [])];
const inputs = (m: A2UiSurfaceModel) => nodes(m.root).filter((n) => n.component === "TextField" || n.component === "CheckBox");
const texts = (m: A2UiSurfaceModel) => nodes(m.root).flatMap((n) => (n.component === "Text" ? [n.text] : []));

const ALL_KINDS = step(
  [
    field("zorbel", "shortText", { label: "Zorbel name", description: "The name on the plinth.", required: true, seed: "Ada" }),
    field("story", "longText", { label: "Plinth story", seed: "line one\nline\ttwo" }),
    field("weight", "number", { label: "Plinth weight", required: true, seed: 2.5 }),
    field("count", "number", { label: "Count" }),
    field("keep", "boolean", { label: "Keep the plinth", seed: true }),
    field("plain", "shortText", { label: "Plain" }),
  ],
  { heading: "Plinth details", description: "Tell us about the plinth." },
);

describe("the fields build their surface", () => {
  it("each kind becomes its catalogue input with its label, description, start value and required check, read back by the reader", async () => {
    const model = await read(ALL_KINDS);
    const fields = inputs(model) as Any[];
    expect(fields.map((f) => [f.component, f.variant ?? null, f.label, f.value])).toEqual([
      ["TextField", "shortText", "Zorbel name", "Ada"],
      ["TextField", "longText", "Plinth story", "line one\nline\ttwo"],
      ["TextField", "number", "Plinth weight", "2.5"],
      ["TextField", "number", "Count", ""],
      ["CheckBox", null, "Keep the plinth", true],
      ["TextField", "shortText", "Plain", ""],
    ]);
    expect(fields.map((f) => f.checks ?? null)).toEqual([
      [{ call: "required", message: "Required" }],
      [],
      [{ call: "required", message: "Required" }],
      [],
      null,
      [],
    ]);
    expect(texts(model)).toEqual(["Plinth details", "Tell us about the plinth.", "The name on the plinth.", "Continue"]);
    expect(model.data).toEqual({ names: ["zorbel", "story", "weight", "count", "keep", "plain"], values: ["Ada", "line one\nline\ttwo", "2.5", "", true, ""] });
  });

  it("draws no heading or description the host does not give", async () => {
    const model = await read(step([field("a", "shortText")]));
    expect(texts(model)).toEqual(["Continue"]);
  });

  it("a number starts as the number written out", async () => {
    const model = await read(step([field("a", "number", { seed: -0 }), field("b", "number", { seed: 1e21 }), field("c", "number", { seed: 5e-7 }), field("d", "number", { seed: 0.1 + 0.2 })]));
    expect((inputs(model) as Any[]).map((f) => f.value)).toEqual(["0", "1e+21", "5e-7", "0.30000000000000004"]);
  });

  it("the reader reads every surface at the bounds: the id bound, the text bound, the most fields", async () => {
    const long = (c: string) => c.repeat(2000);
    const sid = `${RUN}:hitl:`.padEnd(128, "g");
    const at = step(
      [
        field(long("n"), "shortText", { label: long("l"), description: long("d"), required: true, seed: long("s") }),
        field(long("m"), "longText", { label: long("l"), description: long("d"), seed: `${"s".repeat(1998)}\n\t` }),
        field("n", "number", { label: long("l"), seed: -1.5e-300 }),
        field("b", "boolean", { label: long("l"), description: long("d"), seed: false }),
      ],
      { heading: long("h"), description: long("d") },
    );
    expect(inputs(await read(at, sid))).toHaveLength(4);
    const most = step(Array.from({ length: 50 }, (_, i) => field(`f${i}`, i % 4 === 3 ? "boolean" : i % 4 === 2 ? "number" : i % 4 === 1 ? "longText" : "shortText", { description: `Help ${i}`, required: i % 2 === 0 })));
    expect(inputs(await read(most))).toHaveLength(50);
  });

  it("every surface the builder builds is read by the reader, over each kind, start value and requiredness", async () => {
    const t = await load();
    const seeds: Record<FormStepField["kind"], unknown[]> = {
      shortText: [null, "", " ", "Ada", "a\tb", "a\nb", "x".repeat(2000), "x".repeat(2001), 5, true],
      longText: [null, "", "a\nb\tc", "a\rb", "\u0085", "x".repeat(2000), "x".repeat(2001)],
      number: [null, 0, -3.25, 1e21, 1e-7, Number.MAX_VALUE, NaN, Infinity, "3", true],
      boolean: [true, false, null, "true", 0],
    };
    let built = 0;
    let none = 0;
    for (const [kind, list] of Object.entries(seeds) as [FormStepField["kind"], unknown[]][]) {
      for (const seed of list) {
        for (const required of [false, true]) {
          const messages = t.translateFormStepToA2Ui(SID, step([field("a", kind, { required, seed: seed as FormStepField["seed"] })]));
          if (messages === null) {
            none += 1;
            continue;
          }
          built += 1;
          const result = readA2UiSurface(messages.map((m) => readA2UiFrame(m, RUN)));
          expect(result.ok ? "read" : result.reason, `${kind} ${JSON.stringify(seed)} required ${required}`).toBe("read");
        }
      }
    }
    expect([built > 0, none > 0]).toEqual([true, true]);
  });
});

describe("fields outside the reader's rules give no surface", () => {
  const ok = step([field("a", "shortText")]);
  const cases: [string, FormStep, string?][] = [
    ["a surface id above the id bound", ok, `${RUN}:hitl:`.padEnd(129, "g")],
    ["no field", step([])],
    ["more fields than a form draws", step(Array.from({ length: 51 }, (_, i) => field(`f${i}`, "shortText")))],
    ["a name that repeats", step([field("a", "shortText"), field("a", "number")])],
    ["a name above the text bound", step([field("n".repeat(2001), "shortText")])],
    ["a name that is no text", step([field(5 as unknown as string, "shortText")])],
    ["a heading above the text bound", step(ok.fields as FormStepField[], { heading: "h".repeat(2001) })],
    ["a description above the text bound", step(ok.fields as FormStepField[], { description: "d".repeat(2001) })],
    ["a label above the text bound", step([field("a", "shortText", { label: "l".repeat(2001) })])],
    ["a field description above the text bound", step([field("a", "shortText", { description: "d".repeat(2001) })])],
    ["an unknown kind", step([field("a", "date" as FormStepField["kind"])])],
    ["a requiredness that is no boolean", step([field("a", "shortText", { required: "yes" as unknown as boolean })])],
    ["a text start value above the text bound", step([field("a", "shortText", { seed: "s".repeat(2001) })])],
    ["a short text starting with a line break", step([field("a", "shortText", { seed: "a\nb" })])],
    ["a long text starting with a carriage return", step([field("a", "longText", { seed: "a\rb" })])],
    ["a text starting with a number", step([field("a", "shortText", { seed: 5 })])],
    ["a number starting with a text", step([field("a", "number", { seed: "5" })])],
    ["a number starting with no finite number", step([field("a", "number", { seed: Infinity })])],
    ["a box starting with no boolean", step([field("a", "boolean", { seed: null })])],
  ];
  it.each(cases)("%s", async (_why, s, surfaceId) => {
    expect(await build(s, surfaceId ?? SID)).toBeNull();
  });
});

describe("the submit's answer", () => {
  const FORM = step([
    field("zorbel", "shortText", { label: "Zorbel name", required: true }),
    field("weight", "number", { label: "Plinth weight" }),
    field("keep", "boolean", { label: "Keep the plinth", seed: false }),
    field("story", "longText", { label: "Plinth story" }),
  ]);

  async function submit(s: FormStep, values: { path: string; value: unknown }[]) {
    const t = await load();
    const model = await read(s);
    const action = resolveA2UiAction(model, "submit-btn", [], values);
    if (!action.ok) return { refused: action.reason, answer: null };
    const answer = t.readFormStepAnswer(s, action);
    if (!answer.ok) return { refused: answer.reason, answer: null };
    return { refused: null, answer: answer.answer };
  }

  it("is each answered field under its name: a text as typed, a number as a number, a checkbox as a boolean", async () => {
    const { answer } = await submit(FORM, [
      { path: "/values/0", value: "plinth" },
      { path: "/values/1", value: "2.5" },
      { path: "/values/2", value: true },
      { path: "/values/3", value: "line one\nline two" },
    ]);
    expect(answer).toEqual({ zorbel: "plinth", weight: 2.5, keep: true, story: "line one\nline two" });
  });

  it("untouched, is the fields' start values", async () => {
    const seeded = step([field("a", "shortText", { seed: "Ada" }), field("b", "number", { seed: 3 }), field("c", "boolean", { seed: true }), field("d", "longText", { seed: "x\ny" })]);
    expect((await submit(seeded, [])).answer).toEqual({ a: "Ada", b: 3, c: true, d: "x\ny" });
  });

  it("leaves out an empty number and a text blank once trimmed", async () => {
    const { answer } = await submit(FORM, [{ path: "/values/0", value: "plinth" }, { path: "/values/3", value: " \n " }]);
    expect(answer).toEqual({ zorbel: "plinth", keep: false });
  });

  it("holds a required value left blank: empty by the reader's check, blank once trimmed by the answer reading", async () => {
    expect((await submit(FORM, [])).refused).toBe("a value breaks a check of its input");
    expect((await submit(FORM, [{ path: "/values/0", value: "   " }])).refused).toBe('the value of "Zorbel name" is required');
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
    const answer = (fields: { path: string; value: unknown }[], extra: Partial<{ name: string; context: { key: string; value: unknown }[] }> = {}, s: FormStep = FORM) =>
      t.readFormStepAnswer(s, { name: "submit", context: [names], fields, ...extra });
    const at = (i: number, value: unknown) => ok.map((f, j) => (j === i ? { ...f, value } : f));
    expect(answer(ok)).toEqual({ ok: true, answer: { zorbel: "plinth", keep: false } });
    const refusals: [unknown, string][] = [
      [answer(ok, {}, step([])), "the step's fields give no form"],
      [answer(ok, {}, step([field("a", "boolean", { seed: null })])), "the step's fields give no form"],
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
      [answer(at(0, " \t")), 'the value of "Zorbel name" holds a character its field does not show'],
      [answer(at(0, "  ")), 'the value of "Zorbel name" is required'],
      [answer(at(0, "plin\nth")), 'the value of "Zorbel name" holds a character its field does not show'],
      [answer(at(3, "line\rbreak")), 'the value of "Plinth story" holds a character its field does not show'],
      [answer(at(3, "Z".repeat(2001))), 'the value of "Plinth story" is longer than 2000 characters'],
      [answer(at(1, " 3")), 'the value of "Plinth weight" is not a number'],
      [answer(at(1, "three")), 'the value of "Plinth weight" is not a number'],
      [answer(at(1, "1e999")), 'the value of "Plinth weight" is not a finite number'],
    ];
    for (const [result, reason] of refusals) expect(result).toEqual({ ok: false, reason });
  });

  it("refuses a number no JSON answer can carry, which the reader alone lets through", async () => {
    const t = await load();
    const s = step([field("weight", "number", { label: "Plinth weight" })]);
    const action = resolveA2UiAction(await read(s), "submit-btn", [], [{ path: "/values/0", value: "1e999" }]);
    expect(action.ok).toBe(true);
    expect(t.readFormStepAnswer(s, action as never)).toEqual({ ok: false, reason: 'the value of "Plinth weight" is not a finite number' });
  });

  it("agrees with the reader on every value, but for a required text blank once trimmed and a number that is not finite", async () => {
    const t = await load();
    const s = step([
      field("code", "shortText", { label: "Code", required: true }),
      field("note", "shortText", { label: "Note" }),
      field("weight", "number", { label: "Weight", required: true }),
      field("keep", "boolean", { label: "Keep", seed: true }),
      field("story", "longText", { label: "Story" }),
    ]);
    const model = await read(s);
    const valid: unknown[] = ["ab", "", "1", false, ""];
    const candidates: unknown[][] = [
      ["", "a", " ", "  ", "a\nb", 5, true, null],
      ["", " ", "x", "a\tb", 1],
      ["", "0", "2.5", "-1", "1e999", "abc", " 1", "1.", ".5", "+2", 1, false],
      [true, false, "true", 0, null],
      ["", "x\ny", "x\ty", "x\ry", "x\u0001", "\u0085", "Z".repeat(2000), "Z".repeat(2001)],
    ];
    const differs = new Set(["0 \" \"", "0 \"  \"", "2 \"1e999\""]);
    let compared = 0;
    for (const [i, list] of candidates.entries()) {
      for (const candidate of list) {
        const values = valid.map((v, j) => ({ path: `/values/${j}`, value: j === i ? candidate : v }));
        const byReader = resolveA2UiAction(model, "submit-btn", [], values);
        const names = { key: "names", value: s.fields.map((f) => f.name) };
        const byForm = t.readFormStepAnswer(s, byReader.ok ? byReader : { name: "submit", context: [names], fields: values });
        const key = `${i} ${JSON.stringify(candidate)}`;
        expect(byForm.ok, `${key}: reader ${byReader.ok ? "reads" : byReader.reason}`).toBe(differs.has(key) ? false : byReader.ok);
        if (differs.has(key)) expect(byReader.ok, key).toBe(true);
        compared += 1;
      }
    }
    expect(compared).toBe(candidates.flat().length);
  });

  it("keeps a field named __proto__ as an own property", async () => {
    const t = await load();
    const s = step([field("__proto__", "shortText")]);
    const action = resolveA2UiAction(await read(s), "submit-btn", [], [{ path: "/values/0", value: "plinth" }]);
    const result = t.readFormStepAnswer(s, action as never);
    if (!result.ok) throw new Error(result.reason);
    expect(Object.hasOwn(result.answer, "__proto__")).toBe(true);
    expect(Object.getPrototypeOf(result.answer)).toBe(Object.prototype);
  });

  it("every start value is read, and every optional field can be brought back to empty", async () => {
    const model = await read(ALL_KINDS);
    const filled = [{ path: "/values/0", value: "plinth" }, { path: "/values/2", value: "1" }];
    for (const input of inputs(model) as Any[]) {
      if (input.component !== "TextField" || input.required) continue;
      const typed = resolveA2UiAction(model, "submit-btn", [], [...filled, { path: input.valuePath, value: input.variant === "number" ? "4" : "Zz" }]);
      const back = resolveA2UiAction(model, "submit-btn", [], [...filled, { path: input.valuePath, value: "" }]);
      expect([typed.ok ? "read" : typed.reason, back.ok ? "read" : back.reason], input.label).toEqual(["read", "read"]);
    }
    expect(resolveA2UiAction(model, "submit-btn", [], []).ok).toBe(true);
  });
});

describe("the adapter publishes the form surface", () => {
  const FORM = step([field("zorbel", "shortText", { label: "Zorbel name", required: true }), field("keep", "boolean")]);

  async function published(xRenderer: string, reader?: (gate: Any) => FormStep | null): Promise<A2UiMessage[]> {
    const { A2UiAdapter } = await import("../a2ui-adapter");
    const out: A2UiMessage[] = [];
    const Adapter = A2UiAdapter as unknown as new (...args: unknown[]) => InstanceType<typeof A2UiAdapter>;
    new Adapter(RUN, RUN, async (m: A2UiMessage) => void out.push(m), undefined, reader).onInterrupt({ type: "object" }, xRenderer, { zorbel: "Ada" }, "wayflow-gate-1");
    await new Promise((r) => setTimeout(r, 0));
    await new Promise((r) => setTimeout(r, 0));
    return out;
  }

  it("where the host's reader gives the step's form, in order, and the reader accepts it", async () => {
    const reader = vi.fn(() => FORM);
    const out = await published(FALLBACK, reader);
    expect(out.length, "the adapter publishes the form surface of a plain step").toBe(3);
    expect(reader).toHaveBeenCalledWith({ schema: { type: "object" }, values: { zorbel: "Ada" }, reviewTaskId: "wayflow-gate-1" });
    const frames = out.map((m) => readA2UiFrame(m, RUN));
    expect(frames.map((f) => f?.kind)).toEqual(["createSurface", "updateComponents", "updateDataModel"]);
    expect(frames.every((f) => f?.surfaceId === `${RUN}:hitl:wayflow-gate-1`)).toBe(true);
    expect(readA2UiSurface(frames).ok).toBe(true);
  });

  it("not for another renderer, a step the reader gives no form or an adapter built without a reader", async () => {
    const reader = vi.fn(() => FORM);
    expect(await published("@example/zorbel:form", reader)).toEqual([]);
    expect(reader).not.toHaveBeenCalled();
    expect(await published(FALLBACK, () => null)).toEqual([]);
    expect(await published(FALLBACK, () => step([]))).toEqual([]);
    expect(await published(FALLBACK)).toEqual([]);
  });
});
