// @vitest-environment jsdom
// The form surface of a paused step answers as the generic schema form does
// (cinatra#5649). One table of gate schemas and the values the gate gives:
//  - where the generic form asks exactly fields the catalogue draws, the form
//    of the gate as catalogue fields (readSchemaFieldGateForm) builds a
//    surface the surface reader reads; its fields come in the generic form's
//    order, with its labels and its kinds of input; and its answers, untouched
//    and edited, give the same approval through the generic form's own payload
//    builder (buildSchemaFieldGatePayload) as the generic form itself, drawn
//    here, gives for the same input; where the generic form sends nothing (a
//    required value blank), the form surface's answer is refused;
//  - a pasted text the surface reader refuses is held by the surface, though
//    the generic form sends it (SURFACE_HOLDS);
//  - everywhere else there is no surface, numbers among them.
// Made-up schemas only.
//
// red-first-expect: splitGateAnswer is not a function
import React from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render } from "@testing-library/react";
import { readA2UiFrame } from "@cinatra-ai/agent-ui-protocol";
import { readA2UiSurface, resolveA2UiAction, type A2UiSurfaceModel } from "@cinatra-ai/agent-ui-protocol/surface-reader";
import type * as Translator from "@cinatra-ai/agent-ui-protocol/choice-translator";
import type * as GateSubmit from "../hitl-gate-submit";

vi.mock("lucide-react", () => {
  const StubIcon: React.FC = () => null;
  return new Proxy({} as Record<string, React.FC>, {
    get: (_target, prop) => {
      if (prop === "__esModule") return true;
      if (prop === "then") return undefined;
      if (typeof prop === "symbol") return undefined;
      return StubIcon;
    },
    has: () => true,
    ownKeys: () => ["ArrowRight", "Check", "CheckIcon", "LinkIcon", "MailIcon", "default"],
    getOwnPropertyDescriptor: () => ({ enumerable: true, configurable: true, value: StubIcon }),
  });
});

import { GateContinueHoldContext, SchemaOnlyFloorRenderer } from "../schema-field-renderer";
import {
  buildSchemaFieldGatePayload,
  hitlRendererFieldName,
  readSchemaFieldGate,
  readGateAnswer,
  splitGateAnswer,
  setupFieldRendererValue,
} from "../hitl-gate-submit";

// Loaded inside the tests so that this file still loads where an export does
// not exist yet; each test then fails by its assertion.
async function load() {
  const translatorPath = "@cinatra-ai/agent-ui-protocol/choice-translator";
  const gatePath = "../hitl-gate-submit";
  const t = (await import(/* @vite-ignore */ translatorPath).catch(() => ({}))) as Partial<typeof Translator>;
  const g = (await import(/* @vite-ignore */ gatePath).catch(() => ({}))) as Partial<typeof GateSubmit>;
  expect(
    typeof g.readSchemaFieldGateForm === "function" &&
      typeof t.translateFormStepToA2Ui === "function" &&
      typeof t.readFormStepAnswer === "function",
    "the form of a gate as catalogue fields is read",
  ).toBe(true);
  return { t: t as typeof Translator, g: g as typeof GateSubmit };
}

afterEach(cleanup);

type Any = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any
const RUN = "run-5649";
const TASK = "wayflow-gate-1";
const SID = `${RUN}:hitl:${TASK}`;
const NOW = "2026-12-14T00:00:00.000Z";

/** An edit of one field: a text typed into a text input, or `"toggle"` for a box. */
type Edits = Record<string, string>;
type Row = { name: string; schema: Any; values?: Any; edits?: Edits[] };

/** The rows where the generic form asks exactly catalogue fields: each gets a surface. */
const FORM_ROWS: Row[] = [
  { name: "one optional short text, no value", schema: { type: "object", properties: { plinth: { type: "string", title: "Plinth note" } } }, edits: [{ plinth: "Ada" }, { plinth: " Ada  " }, { plinth: "{\"looks\":\"like json\"}" }, { plinth: "   " }, { plinth: "" }] },
  { name: "one required short text with a value", schema: { type: "object", properties: { plinth: { type: "string" } }, required: ["plinth"] }, values: { plinth: "Ada" }, edits: [{ plinth: "Bea" }, { plinth: " Bea " }, { plinth: "  " }, { plinth: "" }] },
  { name: "one optional short text with a value, cleared", schema: { type: "object", properties: { plinth: { type: "string" } } }, values: { plinth: "Ada" }, edits: [{ plinth: "" }, { plinth: "  " }] },
  { name: "one required long text, blank across lines", schema: { type: "object", properties: { story: { type: "string", "x-multiline": true } }, required: ["story"] }, edits: [{ story: "a\n\tb" }, { story: " \n\t\n " }, { story: "" }, { story: "\nx\n" }] },
  { name: "one optional long text, blank across lines", schema: { type: "object", properties: { story: { type: "string", format: "multiline" } } }, values: { story: "seeded\nstory" }, edits: [{ story: " \n " }, { story: "" }, { story: " x \n" }] },
  { name: "a text at the text bound", schema: { type: "object", properties: { plinth: { type: "string" } } }, values: { plinth: "v".repeat(2000) }, edits: [{ plinth: "w".repeat(2000) }] },
  { name: "a required text by x-required", schema: { type: "object", properties: { plinth: { type: "string", title: "Plinth", "x-required": true } } }, edits: [{ plinth: "x" }] },
  { name: "long texts: x-multiline, format multiline, a long description; x-multiline false wins", schema: { type: "object", properties: { a: { type: "string", "x-multiline": true }, b: { type: "string", format: "multiline" }, c: { type: "string", description: "D".repeat(81) }, d: { type: "string", description: "D".repeat(81), "x-multiline": false } } }, values: { a: "one\ntwo", c: "tab\there" }, edits: [{ a: "x\ny", b: "p\nq", d: "flat" }] },
  // The text-area rule has two copies: the renderer's private isLikelyMultiline
  // and the exported one in hitl-gate-submit.ts. This row draws the real
  // generic form over every branch of the rule and compares the kinds of input,
  // so a change to either copy alone fails it.
  {
    name: "every branch of the text-area rule, on both copies",
    schema: {
      type: "object",
      properties: {
        explicitOn: { type: "string", title: "On", "x-multiline": true },
        explicitOnShortText: { type: "string", title: "On short", "x-multiline": true, description: "short" },
        explicitOff: { type: "string", title: "Off", "x-multiline": false },
        explicitOffOverFormat: { type: "string", title: "Off over format", "x-multiline": false, format: "multiline" },
        explicitOffOverDescription: { type: "string", title: "Off over description", "x-multiline": false, description: "E".repeat(81) },
        explicitOnOverFormat: { type: "string", title: "On with format", "x-multiline": true, format: "multiline" },
        format: { type: "string", title: "Format", format: "multiline" },
        formatShortDescription: { type: "string", title: "Format short", format: "multiline", description: "short" },
        description80: { type: "string", title: "Eighty", description: "F".repeat(80) },
        description81: { type: "string", title: "Eighty-one", description: "G".repeat(81) },
        plain: { type: "string", title: "Plain" },
        boxLongDescription: { type: "boolean", title: "Box", description: "I".repeat(81) },
      },
    },
    values: { boxLongDescription: false },
    edits: [{ explicitOn: "a\nb", description80: "flat", boxLongDescription: "toggle" }],
  },
  { name: "a yes/no field with a value", schema: { type: "object", properties: { keep: { type: "boolean", title: "Keep it" } } }, values: { keep: false }, edits: [{ keep: "toggle" }] },
  { name: "a required yes/no field with a value", schema: { type: "object", properties: { keep: { type: "boolean" } }, required: ["keep"] }, values: { keep: true }, edits: [{ keep: "toggle" }] },
  {
    name: "several fields: the required ones first, a heading, the host's own keys, values the form does not ask",
    schema: {
      $schema: "https://json-schema.org/draft/2020-12/schema",
      type: "object",
      title: "Plinth details",
      description: "Tell us about the plinth.",
      additionalProperties: false,
      "x-renderer": "@cinatra-ai/agent-builder:schema-field-fallback",
      "x-gate-keys-not-from-run-inputs": ["other"],
      properties: {
        note: { type: "string", title: "Note", description: "A short note." },
        keep: { type: "boolean", title: "Keep" },
        zorbel: { type: "string", title: "Zorbel", "x-required": true },
        story: { type: "string", title: "Story", format: "multiline" },
        motto: { type: "string", title: "Motto" },
      },
      required: ["motto"],
    },
    values: { keep: true, note: "seeded", stepNumber: 4, output: "earlier", other: 1 },
    edits: [{ zorbel: "Z", motto: "Up" }, { zorbel: "Z", motto: "Up", note: "", keep: "toggle", story: "s\nt" }, { motto: "Up" }],
  },
  { name: "the description alone names the gate", schema: { type: "object", description: "Only a description.", properties: { a: { type: "string", title: "a" } } }, edits: [{ a: "x" }] },
  { name: "the most fields a form draws", schema: { type: "object", properties: Object.fromEntries(Array.from({ length: 50 }, (_, i) => [`f${i}`, { type: "string" }])) }, edits: [{ f0: "a", f49: "b" }] },
];

const TEXT = { type: "string" };
const TEXT_FIELD = { type: "string", title: "Plinth" };
const one = (sub: Any): Any => ({ type: "object", properties: { a: sub } });

/** The rows where the generic form asks something else, or the surface reader would not read the surface: no surface. */
const NO_SURFACE_ROWS: Row[] = [
  { name: "an enum", schema: one({ type: "string", enum: ["x", "y"] }) },
  // A number's generic input is the browser's number input, which drops some
  // texts the surface's text input keeps: a number gives no surface.
  { name: "a number field", schema: one({ type: "number" }) },
  { name: "a number field with a value", schema: one({ type: "number", title: "Weight" }), values: { a: 3 } },
  { name: "a required number field", schema: { type: "object", properties: { a: { type: "number" } }, required: ["a"] }, values: { a: null } },
  { name: "a number field with a long description", schema: one({ type: "number", description: "H".repeat(81) }) },
  { name: "a number among text and yes/no fields", schema: { type: "object", properties: { a: TEXT, weight: { type: "number" }, keep: { type: "boolean" } } }, values: { keep: true } },
  { name: "a whole number", schema: one({ type: "integer" }) },
  { name: "a whole number with a value", schema: one({ type: "integer" }), values: { a: 2 } },
  { name: "an email format", schema: one({ type: "string", format: "email" }) },
  { name: "a uri format", schema: one({ type: "string", format: "uri" }) },
  { name: "a date format", schema: one({ type: "string", format: "date" }) },
  { name: "a length bound", schema: one({ type: "string", minLength: 2 }) },
  { name: "a number bound", schema: one({ type: "number", maximum: 3 }) },
  { name: "a default", schema: one({ type: "string", default: "x" }) },
  { name: "a hidden field", schema: { type: "object", properties: { a: TEXT, b: { type: "string", "x-hidden": true } } } },
  { name: "a placeholder", schema: one({ type: "string", "x-placeholder": "type here" }) },
  { name: "a renderer of a field's own", schema: one({ type: "string", "x-renderer": "@example/zorbel:field" }) },
  { name: "an x-multiline that is not a boolean", schema: one({ type: "string", "x-multiline": "yes" }) },
  { name: "a title that is not a text", schema: one({ type: "string", title: 5 }) },
  { name: "a list", schema: one({ type: "array", items: TEXT }) },
  { name: "an object", schema: one({ type: "object", properties: { b: TEXT } }) },
  { name: "a bookkeeping key", schema: { type: "object", properties: { a: TEXT, approved: { type: "boolean" } } } },
  { name: "a bookkeeping key only", schema: { type: "object", properties: { approvedAt: TEXT } } },
  { name: "one text hint of the whole object", schema: { type: "object", "x-object-text-property": "a", properties: { a: TEXT } } },
  { name: "an enum on the whole object", schema: { type: "object", enum: [{}], properties: { a: TEXT } } },
  { name: "a schema title that is not a text", schema: { type: "object", title: 3, properties: { a: TEXT } } },
  { name: "a bare confirmation", schema: { type: "object" } },
  { name: "a malformed schema", schema: { type: "object", properties: { a: TEXT }, required: ["b"] } },
  { name: "not an object schema", schema: { type: "string" } },
  { name: "a yes/no field with no value", schema: one({ type: "boolean" }) },
  { name: "a yes/no field with a null value", schema: one({ type: "boolean" }), values: { a: null } },
  { name: "a yes/no field with a value that is no boolean", schema: one({ type: "boolean" }), values: { a: "true" } },
  { name: "a text field with a number value", schema: one(TEXT), values: { a: 5 } },
  { name: "a number field with a text value", schema: one({ type: "number" }), values: { a: "5" } },
  { name: "a number field with a value that is not finite", schema: one({ type: "number" }), values: { a: Infinity } },
  { name: "a short text with a line break", schema: one(TEXT), values: { a: "a\nb" } },
  { name: "a long text with a carriage return", schema: one({ type: "string", "x-multiline": true }), values: { a: "a\rb" } },
  { name: "a value above the text bound", schema: one(TEXT), values: { a: "v".repeat(2001) } },
  { name: "a name above the text bound", schema: { type: "object", properties: { ["n".repeat(2001)]: TEXT } } },
  { name: "a label above the text bound", schema: one({ type: "string", title: "t".repeat(2001) }) },
  { name: "a field description above the text bound", schema: one({ type: "string", description: "d".repeat(2001) }) },
  { name: "a heading above the text bound", schema: { type: "object", title: "h".repeat(2001), properties: { a: TEXT } } },
  { name: "more fields than a form draws", schema: { type: "object", properties: Object.fromEntries(Array.from({ length: 51 }, (_, i) => [`f${i}`, TEXT])) } },
];

async function surfaceOf(row: Row, reviewTaskId = TASK): Promise<{ form: Translator.FormStep; model: A2UiSurfaceModel } | null> {
  const { t, g } = await load();
  const form = g.readSchemaFieldGateForm({ schema: row.schema, values: row.values ?? {}, reviewTaskId });
  if (form === null) return null;
  const messages = t.translateFormStepToA2Ui(SID, form);
  if (messages === null) return null;
  const read = readA2UiSurface(messages.map((m) => readA2UiFrame(m, RUN)));
  if (!read.ok) throw new Error(`the reader refused the surface: ${read.reason}`);
  return { form, model: read.model };
}

/** The generic form drawn as the run page draws it on a gate that asks for fields. */
function drawGeneric(row: Row) {
  const reading = readSchemaFieldGate(row.schema);
  if (reading.kind !== "fields") throw new Error("not a gate that asks for fields");
  const onChange = vi.fn();
  const view = render(
    React.createElement(
      GateContinueHoldContext.Provider,
      { value: true },
      React.createElement(SchemaOnlyFloorRenderer, {
        fieldName: hitlRendererFieldName(undefined),
        schema: reading.renderSchema,
        value: setupFieldRendererValue({ ...(row.values ?? {}) }, undefined, reading.renderSchema),
        onChange,
        context: { connectedApps: [] },
      }),
    ),
  );
  return { view, onChange };
}

/** What the generic form sends for the edits: its answer, or `"held"` when it sends nothing. */
async function genericAnswer(row: Row, edits: Edits): Promise<unknown> {
  const { view, onChange } = drawGeneric(row);
  for (const [name, edit] of Object.entries(edits)) {
    const input = view.container.querySelector(`[id="field-${name}"]`) as HTMLElement;
    if (edit === "toggle") fireEvent.click(input);
    else fireEvent.change(input, { target: { value: edit } });
  }
  const press = [...view.container.querySelectorAll("button")].find((b) => b.textContent?.includes("Continue"))!;
  await act(async () => {
    fireEvent.click(press);
  });
  await act(async () => {
    await new Promise((r) => setTimeout(r, 0));
  });
  const calls = onChange.mock.calls;
  view.unmount();
  return calls.length === 0 ? "held" : calls[0]![0];
}

/** What the form surface sends for the same edits: its answer, or `"held"` when the reader or the answer reading refuses it. */
async function surfaceAnswer(form: Translator.FormStep, model: A2UiSurfaceModel, edits: Edits): Promise<unknown> {
  const { t } = await load();
  const typed = Object.entries(edits).map(([name, edit]) => {
    const i = form.fields.findIndex((f) => f.name === name);
    return { path: `/values/${i}`, value: edit === "toggle" ? !form.fields[i]!.seed : edit };
  });
  const action = resolveA2UiAction(model, "submit_btn", [], typed);
  if (!action.ok) return "held";
  const answer = t.readFormStepAnswer(form, action);
  return answer.ok ? answer.answer : "held";
}

const payloadOf = (schema: unknown, answer: unknown) =>
  answer === "held" ? "held" : buildSchemaFieldGatePayload({ schema, next: answer, now: NOW });

describe("where the generic form asks exactly catalogue fields, the form surface answers as it does", () => {
  it.each(FORM_ROWS.map((row) => [row.name, row] as const))("%s", async (_name, row) => {
    const built = await surfaceOf(row);
    expect(built, "the gate gets a surface the reader reads").not.toBeNull();
    const { form, model } = built!;

    // The same fields, in the same order, with the same labels and kinds of input.
    const { view } = drawGeneric(row);
    const drawn = [...view.container.querySelectorAll('[id^="field-"]')].map((el) => {
      const name = el.id.slice("field-".length);
      const kind = el.getAttribute("role") === "checkbox" ? "boolean" : el.tagName === "TEXTAREA" ? "longText" : (el as HTMLInputElement).type === "number" ? "number" : "shortText";
      const label = view.container.querySelector(`label[for="field-${name}"]`)?.textContent?.replace(/( \*|\(optional\))$/, "");
      return [name, kind, label];
    });
    view.unmount();
    expect(form.fields.map((f) => [f.name, f.kind, f.label])).toEqual(drawn);

    // Untouched and edited, the same approval, or both send nothing.
    for (const edits of [{}, ...(row.edits ?? [])]) {
      const generic = payloadOf(row.schema, await genericAnswer(row, edits));
      const surface = payloadOf(row.schema, await surfaceAnswer(form, model, edits));
      expect(surface, `${row.name}: ${JSON.stringify(edits)}`).toEqual(generic);
      const record = (sent: unknown) => readGateAnswer({ gate: { schema: row.schema, xRenderer: "" }, ...splitGateAnswer(sent) }).submittedValues;
      if (generic !== "held") expect(record(surface)).toEqual(record(generic));
    }
  });

  it("the table answers, and holds, at least once each", async () => {
    await load();
    let answered = 0;
    let held = 0;
    for (const row of FORM_ROWS) {
      for (const edits of [{}, ...(row.edits ?? [])]) {
        if ((await genericAnswer(row, edits)) === "held") held += 1;
        else answered += 1;
      }
    }
    expect([answered > 0, held > 0]).toEqual([true, true]);
  });
});

// Texts a person can paste that the generic form sends while the form surface
// holds its Continue (the surface reader refuses them): a tab or another
// control character in a short text, a control character but a tab or a line
// break in a long text, and a text above the text bound (the surface's input
// also takes at most that many characters). The surface never sends an answer
// here, so it never sends one the generic form would not.
const SURFACE_HOLDS: [string, Row, Edits][] = [
  ["a tab in a short text", { name: "", schema: { type: "object", properties: { plinth: TEXT_FIELD } } }, { plinth: "a\tb" }],
  ["a control character in a short text", { name: "", schema: { type: "object", properties: { plinth: TEXT_FIELD } } }, { plinth: "a\u0001b" }],
  ["a control character in a long text", { name: "", schema: { type: "object", properties: { story: { type: "string", "x-multiline": true } } } }, { story: "a\u0085b" }],
  ["a short text above the text bound", { name: "", schema: { type: "object", properties: { plinth: TEXT_FIELD } } }, { plinth: "w".repeat(2001) }],
  ["a long text above the text bound", { name: "", schema: { type: "object", properties: { story: { type: "string", format: "multiline" } } } }, { story: "w".repeat(2001) }],
];

describe("where the form surface holds and the generic form sends", () => {
  it.each(SURFACE_HOLDS)("%s", async (_name, row, edits) => {
    const built = await surfaceOf(row);
    expect(built).not.toBeNull();
    expect(await surfaceAnswer(built!.form, built!.model, edits)).toBe("held");
    expect(await genericAnswer(row, edits)).not.toBe("held");
  });
});

describe("everywhere else there is no surface", () => {
  it.each(NO_SURFACE_ROWS.map((row) => [row.name, row] as const))("%s", async (_name, row) => {
    expect(await surfaceOf(row)).toBeNull();
  });

  it("not for a setup question before the run, whatever its schema", async () => {
    expect(await surfaceOf(FORM_ROWS[0]!, `setup-${RUN}`)).toBeNull();
  });
});
