// @vitest-environment jsdom
// A setup question for one plain start input is published as a form surface
// (cinatra#5850). A run asks for each required start input before it starts,
// one setup question per input (`setup-<runId>`), drawn by the generic schema
// form. One table, field kind x input a person can give:
//  - where that form asks a plain text or a yes/no, the form of the question as
//    catalogue fields (readSetupFieldGateForm) builds a surface the surface
//    reader reads, with the form's label and kind of input; for every input its
//    answer is what the generic form sends (its value under the field's name,
//    wrapPrimitiveSetupPayload), or both send nothing;
//  - a pasted text the reader refuses is refused by the answer reading too,
//    though the generic form sends it (SURFACE_HOLDS): the one judgement is the
//    reader's, and the surface is drawn by no screen yet;
//  - every other question has no surface; and the adapter publishes the form
//    surface for a setup question it is given the reader for.
// Made-up schemas only.
//
// red-first-expect: the form of a setup question as catalogue fields is read
import React from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render } from "@testing-library/react";
import { readA2UiFrame } from "@cinatra-ai/agent-ui-protocol";
import { readA2UiSurface, resolveA2UiAction, type A2UiSurfaceModel } from "@cinatra-ai/agent-ui-protocol/surface-reader";
import { A2UiAdapter, A2UI_MID_RUN_TRANSLATOR_KINDS } from "@cinatra-ai/agent-ui-protocol/server";
import { readFormStepAnswer, translateFormStepToA2Ui, type FormStep } from "@cinatra-ai/agent-ui-protocol/choice-translator";
import type * as GateSubmit from "../hitl-gate-submit";

vi.mock("lucide-react", () => {
  const StubIcon: React.FC = () => null;
  return new Proxy({} as Record<string, React.FC>, {
    get: (_target, prop) => (prop === "__esModule" ? true : prop === "then" || typeof prop === "symbol" ? undefined : StubIcon),
    has: () => true,
    ownKeys: () => ["ArrowRight", "Check", "CheckIcon", "LinkIcon", "MailIcon", "default"],
    getOwnPropertyDescriptor: () => ({ enumerable: true, configurable: true, value: StubIcon }),
  });
});

import { SchemaOnlyFloorRenderer } from "../schema-field-renderer";
import { hitlRendererFieldName, setupFieldRendererValue, wrapPrimitiveSetupPayload } from "../hitl-gate-submit";
import { SCHEMA_FIELD_FALLBACK_RENDERER_ID } from "../agent-builder-ids";

// Loaded inside the tests, so that the file loads where the export does not exist yet.
async function reader(): Promise<typeof GateSubmit.readSetupFieldGateForm> {
  const g = (await import(/* @vite-ignore */ "../hitl-gate-submit")) as Partial<typeof GateSubmit>;
  expect(typeof g.readSetupFieldGateForm, "the form of a setup question as catalogue fields is read").toBe("function");
  return g.readSetupFieldGateForm!;
}

afterEach(cleanup);

type Any = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any
const RUN = "run-5850";
const SETUP = `setup-${RUN}`;
const SID = `${RUN}:hitl:${SETUP}`;
const NAME = "zorbelSite";
/** A setup question's schema: the start input's own schema, required, as the run asks it. */
const asked = (field: Any): Any => ({ ...field, "x-required": true });
const SHORT = asked({ type: "string", title: "Zorbel site" });
const LONG = asked({ type: "string", title: "Zorbel brief", format: "multiline" });
const LONG_BY_HINT = asked({ type: "string", "x-multiline": true });
const LONG_BY_DESCRIPTION = asked({ type: "string", description: "D".repeat(81) });
const YES_NO = asked({ type: "boolean", title: "Keep zorbels" });

/** The input a person gives: a text typed or pasted, `"toggle"` for a box, `null` for none. */
type Input = string | null;

/**
 * The table: field kind x input. `same`: the surface's answer is what the
 * generic form sends, or both send nothing; `held`: nothing is sent.
 */
const TABLE: [kind: string, schema: Any, input: Input, want: { held: boolean; same: boolean }][] = [
  ["short text", SHORT, "Ada", { held: false, same: true }],
  ["short text", SHORT, " Ada  ", { held: false, same: true }],
  ["short text", SHORT, "{\"looks\":\"like json\"}", { held: false, same: true }],
  ["short text", SHORT, "w".repeat(2000), { held: false, same: true }],
  ["short text", SHORT, null, { held: true, same: true }],
  ["short text", SHORT, "", { held: true, same: true }],
  ["short text", SHORT, "   ", { held: true, same: true }],
  ["short text", SHORT, "a\tb", { held: true, same: false }],
  ["short text", SHORT, "a\u0001b", { held: true, same: false }],
  ["short text", SHORT, "w".repeat(2001), { held: true, same: false }],
  ["long text", LONG, "a\n\tb", { held: false, same: true }],
  ["long text", LONG, "\nx\n", { held: false, same: true }],
  ["long text", LONG, " \n\t ", { held: true, same: true }],
  ["long text", LONG, null, { held: true, same: true }],
  ["long text", LONG, "a\u0085b", { held: true, same: false }],
  ["long text", LONG, "w".repeat(2001), { held: true, same: false }],
  ["long text by its hint", LONG_BY_HINT, "p\nq", { held: false, same: true }],
  ["long text by its description", LONG_BY_DESCRIPTION, "p\nq", { held: false, same: true }],
  ["yes/no", YES_NO, null, { held: false, same: true }],
  ["yes/no", YES_NO, "toggle", { held: false, same: true }],
];

/** The surface of the question, read by the surface reader, or null when the question has no form. */
async function surfaceOf(schema: Any, reviewTaskId: string, fieldName: string | undefined): Promise<{ form: FormStep; model: A2UiSurfaceModel } | null> {
  const form = (await reader())({ schema, values: { other: "x" }, reviewTaskId, fieldName });
  if (form === null) return null;
  const messages = translateFormStepToA2Ui(SID, form);
  if (messages === null) return null;
  const read = readA2UiSurface(messages.map((m) => readA2UiFrame(m, RUN)));
  if (!read.ok) throw new Error(`the reader refused the surface: ${read.reason}`);
  return { form, model: read.model };
}

/** The generic form, drawn as the run page draws a setup question: the run's whole values are its value. */
function drawGeneric(schema: Any) {
  const onChange = vi.fn();
  const view = render(
    React.createElement(SchemaOnlyFloorRenderer, {
      fieldName: hitlRendererFieldName(NAME),
      schema,
      value: setupFieldRendererValue({ other: "x" }, NAME, schema),
      onChange,
      context: { connectedApps: [] },
      mode: "edit",
    } as never),
  );
  return { view, onChange };
}

/** What the generic form sends for the input: its value under the field's name, or `"held"`. */
async function genericSend(schema: Any, input: Input): Promise<unknown> {
  const { view, onChange } = drawGeneric(schema);
  const field = view.container.querySelector(`[id="field-${NAME}"]`) as HTMLElement;
  if (input === "toggle") fireEvent.click(field);
  else if (input !== null) fireEvent.change(field, { target: { value: input } });
  const press = [...view.container.querySelectorAll("button")].find((b) => b.textContent?.includes("Continue"))!;
  await act(async () => {
    fireEvent.click(press);
    await new Promise((r) => setTimeout(r, 0));
  });
  const calls = onChange.mock.calls;
  view.unmount();
  return calls.length === 0 ? "held" : wrapPrimitiveSetupPayload(NAME, calls[0]![0]).payload;
}

/** What the surface answers for the same input: the answer reading's answer, or `"held"`. */
function surfaceSend(form: FormStep, model: A2UiSurfaceModel, input: Input): unknown {
  const typed = input === null ? [] : [{ path: "/values/0", value: input === "toggle" ? !form.fields[0]!.seed : input }];
  const action = resolveA2UiAction(model, "submit-btn", [], typed);
  if (!action.ok) return "held";
  const answer = readFormStepAnswer(form, action);
  return answer.ok ? answer.answer : "held";
}

describe("a setup question of one plain start input answers as the generic form does", () => {
  it.each(TABLE.map(([kind, schema, input, want]) => [`${kind}, ${JSON.stringify(input)?.slice(0, 24)}`, schema, input, want] as const))(
    "%s",
    async (_label, schema, input, want) => {
      const built = await surfaceOf(schema, SETUP, NAME);
      expect(built, "the setup question gets a surface the reader reads").not.toBeNull();
      const { form, model } = built!;
      // The same label and kind of input as the generic form draws.
      const { view } = drawGeneric(schema);
      const el = view.container.querySelector(`[id="field-${NAME}"]`)!;
      const kind = el.getAttribute("role") === "checkbox" ? "boolean" : el.tagName === "TEXTAREA" ? "longText" : "shortText";
      const label = view.container.querySelector(`label[for="field-${NAME}"]`)?.textContent?.replace(/( \*|\(optional\))$/, "");
      view.unmount();
      expect([form.fields.length, form.fields[0]!.kind, form.fields[0]!.label, form.fields[0]!.required]).toEqual([1, kind, label, true]);
      const generic = await genericSend(schema, input);
      const surface = surfaceSend(form, model, input);
      expect({ held: surface === "held", same: JSON.stringify(surface) === JSON.stringify(generic) }).toEqual(want);
      // Where they differ, the generic form sends and the surface holds: never the other way round.
      if (!want.same) expect(generic, "the generic form sends it").not.toBe("held");
    },
  );
});

const TEXT = { type: "string" };
const NO_SURFACE: [string, Any, string?, string?][] = [
  ["a question that is not declared required", { type: "string" }],
  ["an enum", asked({ type: "string", enum: ["x", "y"] })],
  ["a number", asked({ type: "number" })],
  ["a whole number", asked({ type: "integer" })],
  ["an email format", asked({ type: "string", format: "email" })],
  ["a uri format", asked({ type: "string", format: "uri" })],
  ["a date format", asked({ type: "string", format: "date" })],
  ["a default", asked({ type: "string", default: "x" })],
  ["a placeholder", asked({ type: "string", "x-placeholder": "type here" })],
  ["a length bound", asked({ type: "string", minLength: 3 })],
  ["a data source", asked({ type: "string", "x-data-source": "@example/zorbel:list" })],
  ["a renderer of its own", asked({ type: "string", "x-renderer": "@example/zorbel:field" })],
  ["a list", asked({ type: "array", items: TEXT })],
  ["an object", asked({ type: "object", properties: { a: TEXT } })],
  ["a label above the text bound", asked({ type: "string", title: "t".repeat(2001) })],
  ["no field named", SHORT, SETUP, ""],
  ["a step of the run, not a setup question", SHORT, "wayflow-gate-1"],
];

describe("every other question has no surface", () => {
  it.each(NO_SURFACE)("%s", async (_name, schema, reviewTaskId = SETUP, fieldName = NAME) => {
    expect(await surfaceOf(schema, reviewTaskId, fieldName === "" ? undefined : fieldName), "no surface").toBeNull();
  });
});

// The schema alone decides, whatever the field is called: a setup answer is
// `{ [name]: value }` with the name beside it, stored as that one input, so a
// field named like a key a run step's approval carries has its surface too,
// and answers as the generic form does.
describe("a setup question is read by its schema, whatever its field is called", () => {
  it.each(["approved", "approvedAt", "stepNumber", "approvalNote"])("%s", async (name) => {
    const built = await surfaceOf(SHORT, SETUP, name);
    expect(built, "the setup question gets a surface the reader reads").not.toBeNull();
    const { form, model } = built!;
    expect(form.fields.length).toBe(1);
    expect(surfaceSend(form, model, "Ada")).toEqual(wrapPrimitiveSetupPayload(name, "Ada").payload);
    expect(surfaceSend(form, model, "   ")).toBe("held");
  });
});

describe("the adapter publishes the setup question's form surface", () => {
  const flush = () => new Promise((r) => setTimeout(r, 0));
  async function published(fieldName: string | undefined, reviewTaskId = SETUP) {
    const messages: unknown[] = [];
    const adapter = new A2UiAdapter(RUN, RUN, async (m) => void messages.push(m), undefined, await reader());
    adapter.onInterrupt(SHORT, SCHEMA_FIELD_FALLBACK_RENDERER_ID, { other: "x" }, reviewTaskId, fieldName);
    await flush();
    await flush();
    return messages.map((m) => readA2UiFrame(m, RUN));
  }

  it("a setup question for one plain start input, named by the run", async () => {
    const read = readA2UiSurface(await published(NAME));
    expect(read.ok, "the surface reader reads the published surface").toBe(true);
    if (read.ok) expect(read.model.surfaceId).toBe(SID);
  });

  it("nothing for a question that names no field, or a step of the run", async () => {
    expect(await published(undefined)).toEqual([]);
    expect(await published(NAME, "wayflow-gate-1")).toEqual([]);
  });
});

// A SETUP QUESTION IS NEVER READ FOR A HINT OF A RUN INPUT (cinatra#5850). A
// setup question's values are the run's inputs, keys an agent author named. A
// run input called like a key the adapter reads from a step's values (the
// presentation hint, a mid-run translator's keys) is an answer, not an
// instruction: the question publishes its own surface.
describe("a setup question is never read as a presentation hint of a run input", () => {
  const flush = () => new Promise((r) => setTimeout(r, 0));
  /** Every key the adapter reads from a step's values, as answered run inputs. */
  const RUN_INPUTS_NAMED_LIKE_STEP_KEYS: Any = {
    presentation: { type: "text_sections", sections: [{ heading: "Zorbels", body: "A run input." }] },
    recipients: [{ email: "a@example.com" }],
    drafts: [{ subject: "Zorbel" }],
    recipientCount: 3,
    draftCount: 2,
    scheduledAt: "2026-12-15T10:00:00Z",
  };
  async function frames(
    run: (adapter: InstanceType<typeof A2UiAdapter>) => void,
    readFormStep?: ConstructorParameters<typeof A2UiAdapter>[4],
  ) {
    const messages: unknown[] = [];
    // A resolver that would translate any renderer: a setup question still reaches no translator.
    const anyTranslator = () => A2UI_MID_RUN_TRANSLATOR_KINDS["recipients-output"];
    const adapter = new A2UiAdapter(RUN, RUN, async (m) => void messages.push(m), anyTranslator, readFormStep);
    run(adapter);
    await flush();
    await flush();
    return messages;
  }

  // red-first-expect: the form of a setup question as catalogue fields is read
  it("a setup question after answered run inputs named like the adapter's keys publishes its form surface", async () => {
    const read = await reader();
    const plain = await frames((a) => a.onInterrupt(SHORT, SCHEMA_FIELD_FALLBACK_RENDERER_ID, { other: "x" }, SETUP, NAME), read);
    expect(readA2UiSurface(plain.map((m) => readA2UiFrame(m, RUN))).ok).toBe(true);
    for (const [key, value] of Object.entries(RUN_INPUTS_NAMED_LIKE_STEP_KEYS)) {
      const answered = await frames(
        (a) => a.onInterrupt(SHORT, SCHEMA_FIELD_FALLBACK_RENDERER_ID, { other: "x", [key]: value }, SETUP, NAME),
        read,
      );
      expect(answered, `a run input named ${key}`).toEqual(plain);
    }
    const all = await frames(
      (a) => a.onInterrupt(SHORT, SCHEMA_FIELD_FALLBACK_RENDERER_ID, { other: "x", ...RUN_INPUTS_NAMED_LIKE_STEP_KEYS }, SETUP, NAME),
      read,
    );
    expect(all).toEqual(plain);
  });

  // red-first-expect: expected [ 'createSurface', 'updateComponents' ] to deeply equal
  it("the grouped setup form after an answered run input named presentation publishes the grouped form", async () => {
    const grouped = { type: "object", properties: { [NAME]: { type: "string", title: "Zorbel site" } }, required: [NAME] };
    const published = await frames((a) =>
      a.onInterrupt(grouped, "@cinatra-ai/agent-builder:grouped-setup-form", { ...RUN_INPUTS_NAMED_LIKE_STEP_KEYS }, SETUP),
    );
    expect(published.map((m) => Object.keys(m as Any).find((k) => k !== "version"))).toEqual([
      "createSurface",
      "updateComponents",
      "updateDataModel",
    ]);
    expect(JSON.stringify(published)).toContain(`field-${NAME}`);
  });

  // red-first-pin: a run step is read for its presentation hint
  it("a run step whose values carry a presentation hint is read for it, as today (the adapter cannot tell a run input from the step's message)", async () => {
    const formReader = vi.fn(() => ({ heading: null, description: null, fields: [] }));
    const published = await frames(
      (a) => a.onInterrupt(SHORT, SCHEMA_FIELD_FALLBACK_RENDERER_ID, { presentation: { type: "zorbel-hint" } }, "wayflow-gate-1"),
      formReader,
    );
    expect(published.map((m) => Object.keys(m as Any).find((k) => k !== "version"))).toEqual(["createSurface"]);
    expect(formReader).not.toHaveBeenCalled();
  });
});
