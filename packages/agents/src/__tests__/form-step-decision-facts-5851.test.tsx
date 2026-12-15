// @vitest-environment jsdom
// A paused step's form reads a decision and read-only facts from the gate's
// schema (cinatra#5851; Lifecycle cards V.1): a required string with `enum`
// and `x-enum-titles` (the generic form's own declaration of a select with
// labels) is an exact-answer decision; a string with `readOnly: true` is a fact,
// drawn as its label over the value the gate gives it. The surface renderer
// draws them in the step's fields region: one row per answer, nothing chosen,
// the Continue held until an answer is chosen; the facts as text above the
// fields. It answers as the generic form does. Made-up steps only.
//
// red-first-expect: the gate's decision and facts are read
import React from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { readA2UiFrame } from "@cinatra-ai/agent-ui-protocol";
import { translateFormStepToA2Ui } from "@cinatra-ai/agent-ui-protocol/choice-translator";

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

const RUN = "run-5851-form";
const TASK = "wayflow-gate-5851";
const SCHEMA = {
  type: "object",
  title: "Approve the list",
  properties: {
    note: { type: "string", title: "Note" },
    decision: {
      type: "string",
      title: "Your decision",
      enum: ["approve", "revise", "reject"],
      "x-enum-titles": ["Approve the list", "Send it back", "Reject the run"],
    },
    members: { type: "string", title: "Members", readOnly: true },
  },
  required: ["decision"],
};
const VALUES = { members: "Ada Plinth\nBea Quill" };

afterEach(() => cleanup());

const form = (schema: unknown, values: unknown = VALUES) => readSchemaFieldGateForm({ schema, values, reviewTaskId: TASK });

describe("the gate's decision and facts", () => {
  it("are read from the schema: the facts first, then the asked fields in the generic form's order", () => {
    const step = form(SCHEMA);
    expect(step, "the gate's decision and facts are read").not.toBeNull();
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

  // red-first-pin: are no form where the decision is optional, given in advance or has no label for an answer, or the fact is no text
  it("are no form where the decision is optional, given in advance or has no label for an answer, or the fact is no text", () => {
    const with_ = (name: string, sub: unknown, extra: Record<string, unknown> = {}) =>
      ({ ...SCHEMA, ...extra, properties: { ...SCHEMA.properties, [name]: sub } });
    const decision = SCHEMA.properties.decision;
    expect(form({ ...SCHEMA, required: [] })).toBeNull();
    expect(form(SCHEMA, { ...VALUES, decision: "approve" })).toBeNull();
    expect(form(with_("decision", { ...decision, "x-enum-titles": ["Approve the list"] }))).toBeNull();
    expect(form(with_("decision", { type: "string", enum: decision.enum }))).toBeNull();
    expect(form(SCHEMA, { members: ["Ada"] })).toBeNull();
    expect(form(with_("members", { type: "string", readOnly: false }))).toBeNull();
  });
});

describe("the decision and facts drawn", () => {
  function draw(onAction: (a: A2UiSurfaceAction) => void) {
    const step = form(SCHEMA)!;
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

  it("draws the facts as text, one row per answer with nothing chosen, and holds Continue until an answer", () => {
    const onAction = vi.fn();
    draw(onAction);
    expect(screen.getByText("Members")).toBeTruthy();
    expect(screen.getByText(/Ada Plinth/).textContent).toBe("Ada Plinth\nBea Quill");
    expect(screen.queryByDisplayValue(/Ada Plinth/)).toBeNull();
    expect(["Approve the list", "Send it back", "Reject the run"].map((l) => radio(l).getAttribute("aria-checked"))).toEqual(["false", "false", "false"]);
    expect(cont().disabled).toBe(true);
    fireEvent.click(radio("Send it back"));
    expect(cont().disabled).toBe(false);
  });

  it("answers with the chosen answer's value, as the generic form's approval", () => {
    const onAction = vi.fn();
    draw(onAction);
    fireEvent.click(radio("Reject the run"));
    fireEvent.click(cont());
    expect(onAction).toHaveBeenCalledTimes(1);
    const action = onAction.mock.calls[0]![0] as A2UiSurfaceAction;
    expect(action.context["pick-1"]).toEqual(["reject"]);
    expect(buildSchemaFieldGatePayload({ schema: SCHEMA, next: { decision: "reject" }, now: "t" })).toMatchObject({ decision: "reject", approved: true });
  });
});
