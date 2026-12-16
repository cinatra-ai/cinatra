// A step's form also carries read-only facts (cinatra#5851; Lifecycle cards
// V.1, "Three further kinds"). A fact is its label over its value as text, with
// no input, and is never part of the answer. The surface reader reads every
// surface built. Made-up fields.
//
// red-first-expect: a fact is its label over its text
import { describe, expect, it } from "vitest";
import { readA2UiFrame } from "../a2ui-messages";
import { readA2UiSurface, resolveA2UiAction, type A2UiSurfaceModel, type A2UiSurfaceNode } from "../a2ui-surface-reader";
import {
  readFormStepAnswer,
  translateFormStepToA2Ui,
  type FormStep,
  type FormStepEntry,
  type FormStepFact,
  type FormStepField,
} from "../a2ui-choice-translator";

type Any = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any
const RUN = "run-5851";
const SID = `${RUN}:hitl:gate-1`;

// The extras also carry values a well-typed entry never holds, to show the builder refuses them.
const fact = (extra: Record<string, unknown> = {}): FormStepEntry => ({
  name: "members", kind: "fact", label: "Members", description: null, required: false, seed: "Ada Plinth\nBea Quill", ...extra,
}) as unknown as FormStepFact;
const note: FormStepField = { name: "note", kind: "longText", label: "Note", description: null, required: false, seed: null };
const STEP: FormStep = { heading: "Approve the list", description: null, fields: [fact(), note] };

function read(step: FormStep): A2UiSurfaceModel {
  const messages = translateFormStepToA2Ui(SID, step);
  expect(messages, "a fact is its label over its text").not.toBeNull();
  const result = readA2UiSurface(messages!.map((m) => readA2UiFrame(m, RUN)));
  if (!result.ok) throw new Error(`the reader refused the surface: ${result.reason}`);
  return result.model;
}
const nodes = (n: A2UiSurfaceNode): A2UiSurfaceNode[] => [n, ...(n.component === "Column" ? n.children.flatMap(nodes) : n.component === "Button" ? nodes(n.child) : [])];

describe("read-only facts in a step's form", () => {
  it("a fact is its label over its text, with no input of its own", () => {
    const model = read(STEP);
    const all = nodes(model.root) as Any[];
    const texts = all.filter((n) => n.component === "Text").map((n) => n.text);
    expect(texts).toEqual(["Approve the list", "Members", "Ada Plinth\nBea Quill", "Continue"]);
    // A fact has no input of its own: the only inputs are the note's.
    expect(all.filter((n) => n.component === "TextField").map((n) => n.label)).toEqual(["Note"]);
  });

  it("draws nothing for a fact the step gives no text for", () => {
    const model = read({ ...STEP, fields: [fact({ seed: "  " }), note] });
    const texts = nodes(model.root).flatMap((n) => (n.component === "Text" ? [n.text] : []));
    expect(texts).not.toContain("Members");
  });

  it("answers with the note and never with a fact", () => {
    const model = read(STEP);
    const press = (noteText: string) => {
      const resolved = resolveA2UiAction(model, "submit-btn", [], [{ path: "/values/1", value: noteText }]);
      if (!resolved.ok) throw new Error(resolved.reason);
      return readFormStepAnswer(STEP, resolved);
    };
    expect(press("Fewer rows")).toEqual({ ok: true, answer: { note: "Fewer rows" } });
    expect(press("")).toEqual({ ok: true, answer: {} });
    // A value given for a fact's place is refused: a fact binds no input.
    const names = { key: "names", value: ["members", "note"] };
    expect(readFormStepAnswer(STEP, { name: "submit", fields: [{ path: "/values/0", value: "x" }, { path: "/values/1", value: "" }], context: [names] }).ok).toBe(false);
  });

  it("builds no surface for a fact that is not text or is required, and none for a form of facts alone", () => {
    for (const bad of [fact({ seed: 3 as unknown as string }), fact({ seed: null }), fact({ required: true })]) {
      expect(translateFormStepToA2Ui(SID, { heading: null, description: null, fields: [bad, note] }), JSON.stringify(bad)).toBeNull();
    }
    expect(translateFormStepToA2Ui(SID, { heading: null, description: null, fields: [fact()] })).toBeNull();
  });
});
