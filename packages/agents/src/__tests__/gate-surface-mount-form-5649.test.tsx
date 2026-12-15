// @vitest-environment jsdom
// A PLAIN INPUT STEP IS DRAWN FROM ITS FORM SURFACE (cinatra#5649). The shared
// mount (`selectGateSurface`, `gateSurfaceAnswer`, `GateSurfaceMount`) takes a
// plain input step of the run card: a step on the generic schema form whose
// form the host reads as catalogue fields (`readSchemaFieldGateForm`), when the
// run published exactly that form's surface. For every input a person can give
// it, the table below draws today's drawing (the generic schema form, as the run
// card draws it) and the form surface, and states: what the surface shows, whether
// its Continue is held, whether an answer is sent, and whether that is what the
// generic form sends. Where the surface holds and the generic form sends (a
// character the field does not show, a text past the reader's 2000-character
// bound), the surface shows the reason under the field. Made-up steps only.
//
// red-first-expect: the run card draws a plain input step from its form surface
import React from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render } from "@testing-library/react";
import { readA2UiFrame } from "@cinatra-ai/agent-ui-protocol";
import { translateFormStepToA2Ui } from "@cinatra-ai/agent-ui-protocol/choice-translator";

vi.mock("../hitl-actions", () => ({ approveReviewTask: vi.fn(async () => ({ ok: true })) }));
vi.mock("../agent-hitl-screen-actions", () => ({ getAgentHitlScreenStateAction: vi.fn(async () => null) }));
vi.mock("../server-actions", () => ({ getFieldRendererContextForAgentBuilderAction: vi.fn(async () => null) }));
vi.mock("next/navigation", () => ({ useRouter: () => ({ push: vi.fn(), replace: vi.fn(), refresh: vi.fn() }) }));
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

import { SchemaOnlyFloorRenderer } from "../schema-field-renderer";
import { hitlRendererFieldName, readSchemaFieldGateForm, setupFieldRendererValue, wrapPrimitiveSetupPayload } from "../hitl-gate-submit";
import { SCHEMA_FIELD_FALLBACK_RENDERER_ID } from "../agent-builder-ids";
import * as shared from "../agent-hitl-screen-card";

type Any = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any
const RUN = "run-5649-form";
const TASK = "wayflow-gate-1";
const SID = `${RUN}:hitl:${TASK}`;

afterEach(() => cleanup());

/** A plain input step of the run card: the gate as the run card holds it. */
const gateOf = (inputSchema: Any, currentValues: Any = {}, over: Any = {}) => ({
  reviewTaskId: TASK,
  xRenderer: SCHEMA_FIELD_FALLBACK_RENDERER_ID,
  fieldName: null,
  inputSchema: { ...inputSchema, "x-renderer": SCHEMA_FIELD_FALLBACK_RENDERER_ID },
  currentValues,
  ...over,
});

/** The frames the run published for the gate: the form surface of its form, as the run stream keeps them. */
function framesOf(gate: ReturnType<typeof gateOf>): unknown[] {
  const step = readSchemaFieldGateForm({ schema: gate.inputSchema, values: gate.currentValues, reviewTaskId: gate.reviewTaskId });
  if (step === null) throw new Error("the gate has no form");
  return translateFormStepToA2Ui(SID, step)!.map((m) => readA2UiFrame(m, RUN));
}

const text = (more: Any = {}) => ({ type: "object", properties: { note: { type: "string", title: "Note", ...more } } });
const required = (schema: Any) => ({ ...schema, required: Object.keys(schema.properties) });
const SHORT = text();
const LONG = text({ "x-multiline": true });
const YES_NO = { type: "object", properties: { keep: { type: "boolean", title: "Keep" } } };

describe("selectGateSurface: the form surface of a plain input step", () => {
  it("the run card draws a plain input step from its form surface, and only that step", () => {
    const gate = gateOf(SHORT);
    const surfaces = { [SID]: framesOf(gate) };
    const picked = shared.selectGateSurface({ runId: RUN, gate, surfaces });
    expect(picked?.kind, "the run card draws a plain input step from its form surface").toBe("form");
    // A setup question, another renderer, a schema the form does not take, or frames that are not that form's: no surface.
    // The setup question's frames are the same form under its own surface id, so only the setup rule keeps it out.
    const setupSid = `${RUN}:hitl:setup-${RUN}`;
    const setupFrames = translateFormStepToA2Ui(setupSid, readSchemaFieldGateForm({ schema: gate.inputSchema, values: {}, reviewTaskId: TASK })!)!.map((m) => readA2UiFrame(m, RUN));
    expect(shared.selectGateSurface({ runId: RUN, gate: { ...gate, reviewTaskId: `setup-${RUN}` }, surfaces: { [setupSid]: setupFrames } })).toBeUndefined();
    expect(shared.selectGateSurface({ runId: RUN, gate: { ...gate, xRenderer: "made-up:field" }, surfaces })).toBeUndefined();
    expect(shared.selectGateSurface({ runId: RUN, gate: gateOf(text({ enum: ["a"] })), surfaces })).toBeUndefined();
    expect(shared.selectGateSurface({ runId: RUN, gate: gateOf(SHORT, { note: "other" }), surfaces })).toBeUndefined();
    expect(shared.selectGateSurface({ runId: RUN, gate: gateOf(YES_NO, { keep: true }), surfaces })).toBeUndefined();
  });
});

/** An input: a text typed or pasted into the one field, `"toggle"` for a box, `null` for none. */
type Input = string | "toggle" | null;

/** What today's drawing sends: the generic schema form drawn as the run card draws a plain input step, and its send. */
async function today(gate: ReturnType<typeof gateOf>, input: Input): Promise<{ sent: boolean; payload?: unknown }> {
  const { "x-renderer": _x, ...fieldSchema } = gate.inputSchema;
  void _x;
  const onChange = vi.fn();
  const view = render(
    React.createElement(SchemaOnlyFloorRenderer, {
      fieldName: hitlRendererFieldName(gate.fieldName ?? undefined),
      schema: fieldSchema,
      value: setupFieldRendererValue({ ...gate.currentValues }, gate.fieldName ?? undefined, fieldSchema),
      onChange,
      context: { connectedApps: [] },
      mode: "edit",
    } as never),
  );
  const field = view.container.querySelector<HTMLElement>('[id^="field-"]')!;
  if (input === "toggle") fireEvent.click(field);
  else if (input !== null) fireEvent.change(field, { target: { value: input } });
  const press = [...view.container.querySelectorAll("button")].find((b) => b.textContent?.includes("Continue"))!;
  await act(async () => {
    fireEvent.click(press);
    await new Promise((r) => setTimeout(r, 0));
  });
  const calls = onChange.mock.calls;
  view.unmount();
  if (calls.length === 0) return { sent: false };
  return { sent: true, payload: wrapPrimitiveSetupPayload(gate.fieldName ?? undefined, calls[0]![0], { objectTypedField: true }).payload };
}

/** What the form surface shows and sends for the same input, drawn by the shared mount. */
async function surface(gate: ReturnType<typeof gateOf>, input: Input) {
  const picked = shared.selectGateSurface({ runId: RUN, gate, surfaces: { [SID]: framesOf(gate) } });
  if (picked?.kind !== "form") throw new Error("no form surface");
  const onSend = vi.fn();
  const view = render(React.createElement(shared.GateSurfaceMount, { surface: picked, gate, submitting: false, onSend }));
  const field = view.container.querySelector<HTMLElement>("[data-a2ui-gate-surface] input, [data-a2ui-gate-surface] textarea, [data-a2ui-gate-surface] button[role=checkbox]")!;
  const cuts = field.getAttribute("maxlength") !== null;
  if (input === "toggle") fireEvent.click(field);
  else if (input !== null) fireEvent.change(field, { target: { value: input } });
  const describedBy = field.getAttribute("aria-describedby");
  const reason = describedBy === null ? null : (document.getElementById(describedBy)?.textContent ?? null);
  const submit = [...view.container.querySelectorAll<HTMLButtonElement>("button")].find((b) => b.textContent === "Continue")!;
  const held = submit.disabled;
  await act(async () => {
    fireEvent.click(submit);
    await new Promise((r) => setTimeout(r, 0));
  });
  const calls = onSend.mock.calls;
  view.unmount();
  return { cuts, reason, held, sent: calls.length > 0, payload: calls[0]?.[0]?.payload };
}

/**
 * The table: field kind × input. `held` and `reason`: the surface holds its
 * Continue (and, where the person typed, shows why); `same`: the surface sends
 * what today's drawing sends, or both send nothing.
 */
const TABLE: [kind: string, schema: Any, values: Any, input: Input, expect: { held: boolean; reason: boolean; same: boolean }][] = [
  ["short text", SHORT, {}, "Ada", { held: false, reason: false, same: true }],
  ["short text", SHORT, {}, " Ada  ", { held: false, reason: false, same: true }],
  ["short text", SHORT, {}, null, { held: false, reason: false, same: true }],
  ["short text", SHORT, {}, "   ", { held: false, reason: false, same: true }],
  ["short text", SHORT, { note: "seeded" }, "", { held: false, reason: false, same: true }],
  ["short text", SHORT, {}, "{\"looks\":\"like json\"}", { held: false, reason: false, same: true }],
  ["short text", SHORT, {}, "w".repeat(2000), { held: false, reason: false, same: true }],
  ["short text", SHORT, {}, "a\tb", { held: true, reason: true, same: false }],
  ["short text", SHORT, {}, "a\u0001b", { held: true, reason: true, same: false }],
  ["short text", SHORT, {}, "w".repeat(2001), { held: true, reason: true, same: false }],
  ["required short text", required(SHORT), {}, null, { held: true, reason: false, same: true }],
  ["required short text", required(SHORT), { note: "seeded" }, "", { held: true, reason: true, same: true }],
  ["required short text", required(SHORT), {}, "  ", { held: true, reason: true, same: true }],
  ["required short text", required(SHORT), {}, "Bea", { held: false, reason: false, same: true }],
  ["long text", LONG, {}, "a\n\tb", { held: false, reason: false, same: true }],
  ["long text", LONG, {}, " \n ", { held: false, reason: false, same: true }],
  ["long text", LONG, {}, "a\u0085b", { held: true, reason: true, same: false }],
  ["long text", LONG, {}, "w".repeat(2001), { held: true, reason: true, same: false }],
  ["required long text", required(LONG), {}, " \n\t ", { held: true, reason: true, same: true }],
  ["required long text", required(LONG), {}, "\nx\n", { held: false, reason: false, same: true }],
  ["yes/no", YES_NO, { keep: false }, null, { held: false, reason: false, same: true }],
  ["yes/no", YES_NO, { keep: false }, "toggle", { held: false, reason: false, same: true }],
  ["yes/no", YES_NO, { keep: true }, "toggle", { held: false, reason: false, same: true }],
  ["required yes/no", required(YES_NO), { keep: true }, "toggle", { held: false, reason: false, same: true }],
];

describe("the form surface against today's drawing, for every input", () => {
  it.each(TABLE.map(([kind, schema, values, input, want]) => [`${kind}, ${JSON.stringify(input)?.slice(0, 24)}`, schema, values, input, want] as const))(
    "%s",
    async (_label, schema, values, input, want) => {
      const gate = gateOf(schema, values);
      const before = await today(gate, input);
      const drawn = await surface(gate, input);
      // The surface never cuts what is typed or pasted.
      expect(drawn.cuts, "the input takes every character").toBe(false);
      // Held exactly when nothing is sent: the hold is the reader's, and the answer is read after it.
      expect({ held: drawn.held, sent: drawn.sent }).toEqual({ held: want.held, sent: !want.held });
      // Where the person typed and the surface holds, the reason is shown under the field.
      expect(drawn.reason !== null && drawn.reason !== "", "the reason is shown").toBe(want.reason);
      // The same as today's drawing: the same payload, or both send nothing.
      const same = drawn.sent === before.sent && (!drawn.sent || JSON.stringify(sorted(drawn.payload)) === JSON.stringify(sorted(before.payload)));
      expect(same, `today: ${JSON.stringify(before)}; surface: ${JSON.stringify(drawn.payload)}`).toBe(want.same);
      if (!want.same) expect(before.sent, "today's drawing sends it").toBe(true);
    },
  );
});

/** A payload with its keys in one order, so two sends of the same answer compare equal. */
function sorted(v: unknown): unknown {
  if (v === null || typeof v !== "object" || Array.isArray(v)) return v;
  return Object.fromEntries(Object.keys(v).sort().map((k) => [k, sorted((v as Any)[k])]));
}
