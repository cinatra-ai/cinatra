// @vitest-environment jsdom
// A read-only fact (cinatra#5851) is shown, never asked:
//  - it is no answer and does not count as a field the gate asks for, so a gate
//    of facts and one text field resumes with that text verbatim, as a gate of
//    that one field does;
//  - it is never required: a fact the schema requires, in its `required` list or
//    by `x-required`, gives no form, and the step keeps the generic form;
//  - its description is drawn below its value, as a field's is.
// Made-up steps only.
//
// red-first-expect: a fact is no field the gate asks for
// red-first-expect: a fact the schema requires gives no form
// red-first-expect: a fact's description is drawn below its value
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

const RUN = "run-5851-fact-answer";
const TASK = "wayflow-gate-5851";
const SCHEMA = {
  type: "object",
  title: "Approve the list",
  properties: {
    members: { type: "string", title: "Members", readOnly: true, description: "As collected; read only." },
    note: { type: "string", title: "Note" },
  },
};
const VALUES = { members: "Ada Plinth\nBea Quill" };

afterEach(() => cleanup());

const form = (schema: unknown, values: unknown = VALUES) => readSchemaFieldGateForm({ schema, values, reviewTaskId: TASK });

describe("a read-only fact and the gate's answer", () => {
  it("resumes a gate of a fact and one text field with that text verbatim", () => {
    const payload = buildSchemaFieldGatePayload({ schema: SCHEMA, next: { note: "Fewer rows" }, now: "t" });
    expect(payload.userResponse, "a fact is no field the gate asks for").toBe("Fewer rows");
    expect(payload.userResponseFieldName).toBe("note");
    // Also when the answer carries the fact's text: it is no answer.
    const carried = buildSchemaFieldGatePayload({ schema: SCHEMA, next: { members: "Ada Plinth", note: "Fewer rows" }, now: "t" });
    expect(carried.userResponse, "a fact is no field the gate asks for").toBe("Fewer rows");
    // With the text field left blank there is no answer: the flow receives the approval marker.
    expect(buildSchemaFieldGatePayload({ schema: SCHEMA, next: { members: "Ada Plinth" }, now: "t" })).not.toHaveProperty("userResponse");
  });

  it("answers end to end through the drawn form with the text verbatim", () => {
    const onAction = vi.fn();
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
    fireEvent.change(screen.getByRole("textbox"), { target: { value: "{\"keep\": true}" } });
    fireEvent.click(document.querySelector<HTMLButtonElement>('[data-action="submit-hitl-screen"]')!);
    const action = onAction.mock.calls[0]![0] as A2UiSurfaceAction;
    const read = readFormStepAnswer(step, {
      name: action.name,
      context: Object.entries(action.context).map(([key, value]) => ({ key, value })),
      fields: Object.entries(action.fields ?? {}).map(([path, value]) => ({ path, value })),
    });
    expect(read).toEqual({ ok: true, answer: { note: "{\"keep\": true}" } });
    const payload = buildSchemaFieldGatePayload({ schema: SCHEMA, next: read.ok ? read.answer : {}, now: "t" });
    expect(payload.userResponse, "a fact is no field the gate asks for").toBe("{\"keep\": true}");
  });

  it("gives no form for a fact the schema requires, by its required list or by x-required", () => {
    expect(form({ ...SCHEMA, required: ["members"] }), "a fact the schema requires gives no form").toBeNull();
    const xRequired = { ...SCHEMA, properties: { ...SCHEMA.properties, members: { type: "string", title: "Members", readOnly: true, "x-required": true } } };
    expect(form(xRequired), "a fact the schema requires gives no form").toBeNull();
    // A fact required by neither is read.
    expect(form(SCHEMA)).not.toBeNull();
  });

  it("draws a fact's description below its value", () => {
    const step = form(SCHEMA)!;
    const frames = translateFormStepToA2Ui(`${RUN}:hitl:${TASK}`, step)!.map((m) => readA2UiFrame(m, RUN));
    render(<A2UiSurfaceRenderer frames={frames} onAction={vi.fn()} disabled={false} />);
    const value = screen.getByText(/Ada Plinth/);
    const help = screen.queryByText("As collected; read only.");
    expect(help, "a fact's description is drawn below its value").not.toBeNull();
    expect(value.compareDocumentPosition(help!) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });
});
