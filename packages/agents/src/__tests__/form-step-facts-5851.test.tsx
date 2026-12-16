// @vitest-environment jsdom
// A paused step's form reads read-only facts from the gate's schema
// (cinatra#5851; Lifecycle cards V.1): a string with `readOnly: true` is a
// fact, drawn as its label over the value the gate gives it, before the asked
// fields. The surface renderer draws the facts as text with no input, and the
// answer never carries a fact. Made-up steps only.
//
// red-first-expect: the gate's facts are read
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

const RUN = "run-5851-facts";
const TASK = "wayflow-gate-5851";
const SCHEMA = {
  type: "object",
  title: "Approve the list",
  properties: {
    note: { type: "string", title: "Note" },
    members: { type: "string", title: "Members", readOnly: true },
  },
};
const VALUES = { members: "Ada Plinth\nBea Quill" };

afterEach(() => cleanup());

const form = (schema: unknown, values: unknown = VALUES) => readSchemaFieldGateForm({ schema, values, reviewTaskId: TASK });

describe("the gate's facts", () => {
  it("are read from the schema, before the asked fields", () => {
    const step = form(SCHEMA);
    expect(step, "the gate's facts are read").not.toBeNull();
    expect(step!.fields.map((f) => [f.name, f.kind, f.required, f.seed])).toEqual([
      ["members", "fact", false, "Ada Plinth\nBea Quill"],
      ["note", "shortText", false, null],
    ]);
    // A fact the gate gives no value for is an empty text, which is drawn as nothing.
    expect(form(SCHEMA, {})!.fields[0]).toMatchObject({ kind: "fact", seed: "" });
  });

  it("are no form where a fact is no text or is not plainly read-only", () => {
    const with_ = (sub: unknown) => ({ ...SCHEMA, properties: { ...SCHEMA.properties, members: sub } });
    expect(form(SCHEMA, { members: ["Ada"] })).toBeNull();
    expect(form(with_({ type: "string", readOnly: false }))).toBeNull();
    expect(form(with_({ type: "string", readOnly: true, "x-required": true }))).toBeNull();
    expect(form(with_({ type: "string", readOnly: true, format: "multiline" }))).toBeNull();
    expect(form(with_({ type: "boolean", readOnly: true }))).toBeNull();
  });
});

describe("the facts drawn", () => {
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
  const cont = () => document.querySelector<HTMLButtonElement>('[data-action="submit-hitl-screen"]')!;

  it("draws a fact as its label over its text, keeping its lines, with no input", () => {
    draw(vi.fn());
    expect(screen.getByText("Members")).toBeTruthy();
    const value = screen.getByText(/Ada Plinth/);
    expect(value.textContent).toBe("Ada Plinth\nBea Quill");
    expect(value.className).toContain("whitespace-pre-wrap");
    expect(screen.queryByDisplayValue(/Ada Plinth/)).toBeNull();
  });

  it("answers with the asked fields only, never with a fact", () => {
    const onAction = vi.fn();
    const step = draw(onAction);
    fireEvent.change(screen.getByRole("textbox"), { target: { value: "Fewer rows" } });
    fireEvent.click(cont());
    expect(onAction).toHaveBeenCalledTimes(1);
    const action = onAction.mock.calls[0]![0] as A2UiSurfaceAction;
    const read = readFormStepAnswer(step, {
      name: action.name,
      context: Object.entries(action.context).map(([key, value]) => ({ key, value })),
      fields: Object.entries(action.fields ?? {}).map(([path, value]) => ({ path, value })),
    });
    expect(read).toEqual({ ok: true, answer: { note: "Fewer rows" } });
    const payload = buildSchemaFieldGatePayload({ schema: SCHEMA, next: read.ok ? read.answer : {}, now: "t" });
    expect(payload).not.toHaveProperty("members");
    expect(payload).toMatchObject({ note: "Fewer rows", approved: true });
  });
});
