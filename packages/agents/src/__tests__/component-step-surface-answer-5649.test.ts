// @vitest-environment jsdom
// The surface of a step that asks for a custom component answers as the
// step's current drawing does (cinatra#5649). Today such a step is drawn by
// the generic schema form (the flow compiler does not pass the declaration
// yet), so for one table of gate schemas, values and declarations:
//  - where the host reads a component step (readSchemaFieldGateComponentStep:
//    the gate's form as readSchemaFieldGateForm reads it, with exactly one
//    text field that is not required or one yes/no field), the surface reader
//    reads the surface the builder gives, and a value the component answers
//    gives, through the generic form's own payload builder
//    (buildSchemaFieldGatePayload), the same approval as the generic form,
//    drawn here, gives for the same input typed into its field;
//  - a tab or a control character in a text is taken as the generic form
//    sends it (the surface reader judges a component's value by its value
//    schema and its bounds, not by a text input's characters);
//  - a text over the reader's 2000-character bound is held by the reader,
//    while the generic form sends it: the one difference;
//  - a value the generic form's field cannot hold (a line break in a short
//    text) has no current drawing: the component's answer is taken as the
//    surface reader takes it, and stated here;
//  - everywhere else the host reads no component step.
// A made-up catalogue is handed to the builder and the readers. Made-up names
// and schemas only.
//
// red-first-expect: the step that asks for a custom component is read
import React from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render } from "@testing-library/react";
import { z } from "zod";
import { readA2UiFrame } from "@cinatra-ai/agent-ui-protocol";
import type * as Reader from "@cinatra-ai/agent-ui-protocol/surface-reader";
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
import { buildSchemaFieldGatePayload, hitlRendererFieldName, readSchemaFieldGate, readWayflowSubmittedValues, setupFieldRendererValue } from "../hitl-gate-submit";

// Loaded inside the tests so that this file still loads where an export does
// not exist yet; each test then fails by its assertion.
async function load() {
  const readerPath = "@cinatra-ai/agent-ui-protocol/surface-reader";
  const gatePath = "../hitl-gate-submit";
  const r = (await import(/* @vite-ignore */ readerPath).catch(() => ({}))) as Partial<typeof Reader>;
  const g = (await import(/* @vite-ignore */ gatePath).catch(() => ({}))) as Partial<typeof GateSubmit>;
  expect(
    typeof g.readSchemaFieldGateComponentStep === "function" &&
      typeof r.translateComponentStepToA2Ui === "function" &&
      typeof r.readComponentStepAnswer === "function",
    "the step that asks for a custom component is read",
  ).toBe(true);
  return { r: r as typeof Reader, g: g as typeof GateSubmit };
}

afterEach(cleanup);

type Any = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any
const RUN = "run-5649";
const TASK = "wayflow-gate-1";
const SID = `${RUN}:hitl:${TASK}`;
const NOW = "2026-12-14T00:00:00.000Z";
const SUBMIT = "submit-btn";

/** A made-up catalogue: the product's, with a custom part of two made-up components. */
function madeUp(r: typeof Reader): Reader.A2UiSurfaceCatalogue {
  return {
    ...r.A2UI_SURFACE_CATALOGUE,
    custom: {
      // A person picks the id of a plinth, or none yet.
      ZorbelPick: {
        properties: z.strictObject({ heading: z.string().max(80), plinths: z.array(z.strictObject({ id: z.string().max(40), title: z.string().max(80) })).max(20) }),
        kind: "text",
        value: z.string().max(40),
      },
      // A person answers yes or no.
      QuillSwitch: { properties: z.strictObject({ caption: z.string().max(80) }), kind: "yesNo", value: z.boolean() },
      // A person writes a note of any text (the reader bounds it).
      LongNote: { properties: z.strictObject({ caption: z.string().max(80) }), kind: "text", value: z.string() },
    },
  };
}

const PICK = { name: "ZorbelPick", props: { heading: "Pick a plinth", plinths: [{ id: "p-1", title: "Amber plinth" }, { id: "p-2", title: "Slate plinth" }] } };
const QUILL = { name: "QuillSwitch", props: { caption: "Keep the quill" } };
const NOTE = { name: "LongNote", props: { caption: "A note" } };

/** An input of one field: a text the component answers and a person could type, or `"toggle"` for a yes/no field. */
type Row = { name: string; schema: Any; values?: Any; component: unknown; inputs: string[] };

const ROWS: Row[] = [
  { name: "an optional short text, no value", schema: { type: "object", properties: { plinth: { type: "string", title: "Plinth" } } }, component: PICK, inputs: ["p-2", "   ", ""] },
  { name: "an optional short text with a value", schema: { type: "object", properties: { plinth: { type: "string" } } }, values: { plinth: "p-1" }, component: PICK, inputs: ["p-2", ""] },
  { name: "an optional long text", schema: { type: "object", properties: { story: { type: "string", "x-multiline": true } } }, component: PICK, inputs: ["p-1"] },
  // A tab and a text at the reader's 2000-character bound: the surface reader takes them for a component, as the generic form sends them.
  { name: "a note: a tab, a control character, a text at the text bound", schema: { type: "object", properties: { note: { type: "string" } } }, component: NOTE, inputs: ["a\tb", "a\u0001b", "n".repeat(2000)] },
  { name: "a yes/no field with a value", schema: { type: "object", properties: { keep: { type: "boolean", title: "Keep it" } } }, values: { keep: false }, component: QUILL, inputs: ["toggle"] },
  { name: "a required yes/no field with a value", schema: { type: "object", properties: { keep: { type: "boolean" } }, required: ["keep"] }, values: { keep: true }, component: QUILL, inputs: ["toggle"] },
  {
    name: "a heading, the host's own keys and values the form does not ask",
    schema: {
      $schema: "https://json-schema.org/draft/2020-12/schema",
      type: "object",
      title: "Plinth details",
      description: "Pick the plinth.",
      additionalProperties: false,
      "x-renderer": "@cinatra-ai/agent-builder:schema-field-fallback",
      "x-gate-keys-not-from-run-inputs": ["other"],
      properties: { plinth: { type: "string", title: "Plinth", description: "The plinth to keep." } },
    },
    values: { stepNumber: 4, output: "earlier", other: 1 },
    component: PICK,
    inputs: ["p-2"],
  },
];

const TEXT = { type: "string" };
const one = (sub: Any): Any => ({ type: "object", properties: { a: sub } });

/** The gates the host reads no component step from. */
const NO_STEP_ROWS: Row[] = [
  { name: "a declaration that is no object", schema: one(TEXT), component: "ZorbelPick", inputs: [] },
  { name: "no declaration", schema: one(TEXT), component: null, inputs: [] },
  { name: "a declaration with another key", schema: one(TEXT), component: { ...PICK, rowsFrom: "plinths" }, inputs: [] },
  { name: "a declaration without properties", schema: one(TEXT), component: { name: "ZorbelPick" }, inputs: [] },
  { name: "a declaration whose properties are a list", schema: one(TEXT), component: { name: "ZorbelPick", props: [] }, inputs: [] },
  { name: "a declaration whose name is no text", schema: one(TEXT), component: { name: 7, props: PICK.props }, inputs: [] },
  { name: "two fields", schema: { type: "object", properties: { a: TEXT, b: TEXT } }, component: PICK, inputs: [] },
  { name: "a number field", schema: one({ type: "number" }), component: PICK, inputs: [] },
  { name: "a required text", schema: { ...one(TEXT), required: ["a"] }, component: PICK, inputs: [] },
  { name: "a required text by x-required", schema: one({ type: "string", "x-required": true }), component: PICK, inputs: [] },
  { name: "a yes/no field with no value", schema: one({ type: "boolean" }), component: QUILL, inputs: [] },
  { name: "a text length bound (a constraint the form checks)", schema: one({ type: "string", maxLength: 40 }), component: PICK, inputs: [] },
  { name: "the email format", schema: one({ type: "string", format: "email" }), component: PICK, inputs: [] },
  { name: "an enum", schema: one({ type: "string", enum: ["p-1", "p-2"] }), component: PICK, inputs: [] },
  { name: "a bookkeeping key", schema: { type: "object", properties: { a: TEXT, approved: { type: "boolean" } } }, component: PICK, inputs: [] },
  { name: "a hidden field", schema: { type: "object", properties: { a: TEXT, b: { type: "string", "x-hidden": true } } }, component: PICK, inputs: [] },
  { name: "no field", schema: { type: "object" }, component: PICK, inputs: [] },
];

async function surfaceOf(row: Row, reviewTaskId = TASK) {
  const { r, g } = await load();
  const step = g.readSchemaFieldGateComponentStep({ schema: row.schema, values: row.values ?? {}, reviewTaskId, component: row.component });
  if (step === null) return null;
  const catalogue = madeUp(r);
  const messages = r.translateComponentStepToA2Ui(SID, step, catalogue);
  if (messages === null) throw new Error("the host read a step the builder gives no surface for");
  const read = r.readA2UiSurface(messages.map((m) => readA2UiFrame(m, RUN)), catalogue);
  if (!read.ok) throw new Error(`the reader refused the surface: ${read.reason}`);
  return { r, step, catalogue, model: read.model };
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

/** What the generic form sends for an input into its one field (none: untouched): its answer, or `"held"`. */
async function genericAnswer(row: Row, name: string, input: string | null): Promise<unknown> {
  const { view, onChange } = drawGeneric(row);
  if (input !== null) {
    const el = view.container.querySelector(`[id="field-${name}"]`) as HTMLElement;
    if (input === "toggle") fireEvent.click(el);
    else fireEvent.change(el, { target: { value: input } });
  }
  const press = [...view.container.querySelectorAll("button")].find((b) => b.textContent?.includes("Continue"))!;
  await act(async () => {
    fireEvent.click(press);
  });
  await act(async () => {
    await new Promise((res) => setTimeout(res, 0));
  });
  const calls = onChange.mock.calls;
  view.unmount();
  return calls.length === 0 ? "held" : calls[0]![0];
}

/** What the component surface sends for the same input (none: untouched): its answer, or `"held"`. */
function componentAnswer(built: NonNullable<Awaited<ReturnType<typeof surfaceOf>>>, input: string | null): unknown {
  const { r, step, catalogue, model } = built;
  const given = input === null ? [] : [{ path: "/values/0", value: input === "toggle" ? !step.field.seed : input }];
  const action = r.resolveA2UiAction(model, SUBMIT, [], given, catalogue);
  if (!action.ok) return "held";
  const answer = r.readComponentStepAnswer(step, action, catalogue);
  return answer.ok ? answer.answer : "held";
}

const payloadOf = (schema: unknown, answer: unknown) => (answer === "held" ? "held" : buildSchemaFieldGatePayload({ schema, next: answer, now: NOW }));

describe("where the host reads a component step, its surface answers as the generic form does", () => {
  it.each(ROWS.map((row) => [row.name, row] as const))("%s", async (_name, row) => {
    const built = await surfaceOf(row);
    expect(built, "the host reads a component step and the reader reads its surface").not.toBeNull();
    const name = built!.step.field.name;
    for (const input of [null, ...row.inputs]) {
      const generic = payloadOf(row.schema, await genericAnswer(row, name, input));
      const surface = payloadOf(row.schema, componentAnswer(built!, input));
      expect(surface, `${row.name}: ${JSON.stringify(input)}`).toEqual(generic);
      expect(generic, `${row.name}: ${JSON.stringify(input)} is answered`).not.toBe("held");
      expect(readWayflowSubmittedValues(surface)).toEqual(readWayflowSubmittedValues(generic));
    }
  });

  it("a value the generic form's short text cannot hold has no current drawing: the component's answer is taken as the reader takes it", async () => {
    const built = await surfaceOf(ROWS[0]!);
    expect(built).not.toBeNull();
    // The generic short text input holds no line break; the component may give one its value schema accepts.
    expect(componentAnswer(built!, "p\n1")).toEqual({ plinth: "p\n1" });
    // A value its value schema refuses is held by the reader, as the drawn surface holds its submit.
    expect(componentAnswer(built!, "z".repeat(41))).toBe("held");
  });

  it("a text over the reader's 2000-character bound is held, whatever the component's value schema takes; the generic form sends it", async () => {
    const row = ROWS.find((r) => r.component === NOTE)!;
    const built = await surfaceOf(row);
    expect(built).not.toBeNull();
    const long = "n".repeat(2001);
    expect(componentAnswer(built!, long)).toBe("held");
    expect(await genericAnswer(row, "note", long)).not.toBe("held");
  });
});

describe("everywhere else the host reads no component step", () => {
  it.each(NO_STEP_ROWS.map((row) => [row.name, row] as const))("%s", async (_name, row) => {
    expect(await surfaceOf(row)).toBeNull();
  });

  it("not for a setup question before the run", async () => {
    expect(await surfaceOf(ROWS[0]!, `setup-${RUN}`)).toBeNull();
  });
});
