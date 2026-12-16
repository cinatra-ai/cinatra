// @vitest-environment jsdom
// A paused step's form reads an exact-answer decision from the gate's schema
// (cinatra#5851; Lifecycle cards V.1): a string with `oneOf` of
// `{ const, title }` answers and `x-required: true`. Every `const` is a text
// that is not blank once trimmed; a schema with a blank one gives no form. The
// surface renderer draws the decision's label as text above one row per
// answer, nothing chosen, the Continue held until an answer is chosen, and the
// value sent through submission is exactly the declared `const`. Made-up
// steps only.
//
// red-first-expect: the gate's decision is read
import React from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { readA2UiFrame } from "@cinatra-ai/agent-ui-protocol";
import { readFormStepAnswer, translateFormStepToA2Ui } from "@cinatra-ai/agent-ui-protocol/choice-translator";

vi.mock("lucide-react", () => {
  const StubIcon: React.FC = () => null;
  return new Proxy({} as Record<string, React.FC>, {
    get: (_t, prop) => (prop === "__esModule" ? true : prop === "then" || typeof prop === "symbol" ? undefined : StubIcon),
    has: () => true,
    ownKeys: () => ["ArrowRight", "Check", "CheckIcon", "CircleAlert", "default"],
    getOwnPropertyDescriptor: () => ({ enumerable: true, configurable: true, value: StubIcon }),
  });
});

import { Button } from "@/components/ui/button";
import { A2UiSurfaceRenderer, type A2UiSurfaceAction } from "../a2ui-surface-renderer";
import { buildSchemaFieldGatePayload, readSchemaFieldGateForm } from "../hitl-gate-submit";

const RUN = "run-5851-decision";
const TASK = "wayflow-gate-5851";
const ANSWERS = [
  { const: "approve", title: "Approve the list" },
  { const: "revise", title: "Send it back" },
  { const: "reject", title: "Reject the run" },
];
const decisionOf = (answers: unknown) => ({ type: "string", title: "Your decision", oneOf: answers, "x-required": true });
const schemaOf = (answers: unknown = ANSWERS) => ({
  type: "object",
  title: "Approve the list",
  properties: {
    note: { type: "string", title: "Note" },
    decision: decisionOf(answers),
    members: { type: "string", title: "Members", readOnly: true },
  },
});
const SCHEMA = schemaOf();
const VALUES = { members: "Ada Plinth\nBea Quill" };

afterEach(() => cleanup());

const form = (schema: unknown, values: unknown = VALUES) => readSchemaFieldGateForm({ schema, values, reviewTaskId: TASK });

describe("the gate's decision", () => {
  it("is read from the schema in its declared form, after the facts and in the generic form's order", () => {
    const step = form(SCHEMA);
    expect(step, "the gate's decision is read").not.toBeNull();
    expect(step!.fields.map((f) => [f.name, f.kind, f.required, f.seed])).toEqual([
      ["members", "fact", false, "Ada Plinth\nBea Quill"],
      ["decision", "oneOf", true, null],
      ["note", "shortText", false, null],
    ]);
    expect((step!.fields[1] as { options?: unknown }).options).toEqual([
      { value: "approve", label: "Approve the list" },
      { value: "revise", label: "Send it back" },
      { value: "reject", label: "Reject the run" },
    ]);
  });

  it("is no form unless it has exactly its declared form", () => {
    const with_ = (sub: unknown, extra: Record<string, unknown> = {}) => ({ ...SCHEMA, ...extra, properties: { ...SCHEMA.properties, decision: sub } });
    const { "x-required": _req, ...optional } = decisionOf(ANSWERS);
    void _req;
    // The generic form's labelled select is not the decision's declared form: the step keeps the generic form.
    const asEnum = { type: "string", title: "Your decision", enum: ["approve", "revise", "reject"], "x-enum-titles": ["Approve the list", "Send it back", "Reject the run"], "x-required": true };
    expect(form(with_(asEnum)), "an enum is no decision").toBeNull();
    // Required only through the schema's `required`, or not at all.
    expect(form(with_(optional, { required: ["decision"] }))).toBeNull();
    expect(form(with_(optional))).toBeNull();
    // An answer given in advance.
    expect(form(SCHEMA, { ...VALUES, decision: "approve" })).toBeNull();
    // An answer that is not exactly { const, title } with two texts.
    for (const answer of [{ const: "x" }, { title: "X" }, { const: "x", title: "X", description: "more" }, { const: 1, title: "One" }, { const: "x", title: 1 }, "x"]) {
      expect(form(schemaOf([...ANSWERS, answer])), JSON.stringify(answer)).toBeNull();
    }
    expect(form(schemaOf("approve"))).toBeNull();
  });

  it("is no form where a const is blank once trimmed", () => {
    for (const blank of ["", " ", "\t\n", String.fromCodePoint(0xa0), String.fromCodePoint(0x3000)]) {
      expect(form(schemaOf([...ANSWERS, { const: blank, title: "Abstain" }])), JSON.stringify(blank)).toBeNull();
    }
  });
});

describe("the decision drawn and submitted", () => {
  function draw(schema: unknown, onAction: (a: A2UiSurfaceAction) => void) {
    const step = form(schema)!;
    const frames = translateFormStepToA2Ui(`${RUN}:hitl:${TASK}`, step)!.map((m) => readA2UiFrame(m, RUN));
    render(
      <A2UiSurfaceRenderer
        frames={frames}
        onAction={onAction}
        disabled={false}
        floor={({ held, press }) => (
          <Button type="button" data-action="submit-hitl-screen" disabled={held} onClick={press}>
            Continue
          </Button>
        )}
      />,
    );
    return step;
  }
  const radio = (label: string) => screen.getByRole("radio", { name: label });
  const cont = () => document.querySelector<HTMLButtonElement>('[data-action="submit-hitl-screen"]')!;
  /** Picks an answer, presses Continue and gives the approval the step's answer makes. */
  function submit(schema: unknown, pick: string) {
    const onAction = vi.fn();
    const step = draw(schema, onAction);
    fireEvent.click(radio(pick));
    fireEvent.click(cont());
    expect(onAction).toHaveBeenCalledTimes(1);
    const action = onAction.mock.calls[0]![0] as A2UiSurfaceAction;
    const read = readFormStepAnswer(step, {
      name: action.name,
      context: Object.entries(action.context).map(([key, value]) => ({ key, value })),
      fields: Object.entries(action.fields ?? {}).map(([path, value]) => ({ path, value })),
    });
    expect(read.ok).toBe(true);
    return buildSchemaFieldGatePayload({ schema, next: read.ok ? read.answer : {}, now: "t" });
  }

  it("draws one row per answer with nothing chosen, and holds Continue until an answer", () => {
    draw(SCHEMA, vi.fn());
    expect(["Approve the list", "Send it back", "Reject the run"].map((l) => radio(l).getAttribute("aria-checked"))).toEqual(["false", "false", "false"]);
    expect(cont().disabled).toBe(true);
    fireEvent.click(radio("Send it back"));
    expect(cont().disabled).toBe(false);
  });

  it("draws the decision's label as visible text above its rows", () => {
    draw(SCHEMA, vi.fn());
    const label = screen.getByText("Your decision");
    expect(label.compareDocumentPosition(radio("Approve the list")) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  it("sends exactly the chosen answer's declared value through submission", () => {
    expect(submit(SCHEMA, "Reject the run")).toMatchObject({ decision: "reject", approved: true });
  });

  it("sends a declared value with spaces exactly as declared, and gives no form where a declared value is blank", () => {
    // A decision alone: its answer is the step's response.
    const alone = (answers: unknown) => ({ type: "object", properties: { decision: decisionOf(answers) } });
    const spaced = alone([{ const: " keep ", title: "Keep" }, { const: "drop", title: "Drop" }]);
    expect(submit(spaced, "Keep")).toMatchObject({ decision: " keep ", userResponse: " keep ", userResponseFieldName: "decision", approved: true });
    cleanup();
    expect(submit(schemaOf([{ const: " keep ", title: "Keep" }, { const: "drop", title: "Drop" }]), "Keep")).toMatchObject({ decision: " keep " });
    cleanup();
    // A whitespace-only value would be chosen and then left out of the step's response, which would then go on as
    // a plain approval: such a schema gives no form, and the step keeps the generic form.
    const blank = alone([{ const: " ", title: "Abstain" }, { const: "approve", title: "Approve the list" }]);
    expect(buildSchemaFieldGatePayload({ schema: blank, next: { decision: " " }, now: "t" })).not.toHaveProperty("userResponse");
    expect(form(blank)).toBeNull();
    expect(form(alone([{ const: "abstain", title: "Abstain" }, { const: "approve", title: "Approve the list" }]))).not.toBeNull();
  });
});
