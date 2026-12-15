// A step's form also carries an exact-answer decision and read-only facts
// (cinatra#5851; Lifecycle cards V.1, "Three further kinds"). A decision is one
// row per declared answer under its label, nothing chosen, and the submit holds
// until exactly one answer is chosen; it answers with that answer's value. A
// fact is its label over its value as text, with no input, and is never part
// of the answer. The surface reader reads every surface built. Made-up fields.
//
// red-first-expect: a decision's label is drawn above its answers
import { describe, expect, it } from "vitest";
import { readA2UiFrame } from "../a2ui-messages";
import { readA2UiSurface, resolveA2UiAction, type A2UiSurfaceModel, type A2UiSurfaceNode } from "../a2ui-surface-reader";
import {
  formPickKey,
  readFormStepAnswer,
  translateFormStepToA2Ui,
  type FormStep,
  type FormStepDecision,
  type FormStepEntry,
  type FormStepFact,
  type FormStepField,
} from "../a2ui-choice-translator";

type Any = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any
const RUN = "run-5851";
const SID = `${RUN}:hitl:gate-1`;

const ANSWERS = [
  { value: "approve", label: "Approve the list" },
  { value: "revise", label: "Send it back" },
  { value: "reject", label: "Reject the run" },
];
// The extras also carry values a well-typed entry never holds, to show the builder refuses them.
const decision = (extra: Record<string, unknown> = {}): FormStepEntry => ({
  name: "decision", kind: "oneOf", label: "Your decision", description: null, required: true, seed: null, options: ANSWERS, ...extra,
}) as unknown as FormStepDecision;
const fact = (extra: Record<string, unknown> = {}): FormStepEntry => ({
  name: "members", kind: "fact", label: "Members", description: null, required: false, seed: "Ada Plinth\nBea Quill", ...extra,
}) as unknown as FormStepFact;
const note: FormStepField = { name: "note", kind: "longText", label: "Note", description: null, required: false, seed: null };
const STEP: FormStep = { heading: "Approve the list", description: null, fields: [fact(), decision(), note] };

function read(step: FormStep): A2UiSurfaceModel {
  const messages = translateFormStepToA2Ui(SID, step);
  expect(messages, "a decision is one pick of its answers").not.toBeNull();
  const result = readA2UiSurface(messages!.map((m) => readA2UiFrame(m, RUN)));
  if (!result.ok) throw new Error(`the reader refused the surface: ${result.reason}`);
  return result.model;
}
const nodes = (n: A2UiSurfaceNode): A2UiSurfaceNode[] => [n, ...(n.component === "Column" ? n.children.flatMap(nodes) : n.component === "Button" ? nodes(n.child) : [])];

/** Presses the submit with these picks for the decision and this note, and reads the answer. */
function press(model: A2UiSurfaceModel, picks: string[], noteText = "") {
  const resolved = resolveA2UiAction(model, "submit-btn", [{ path: "/values/1", selected: picks }], [{ path: "/values/2", value: noteText }]);
  if (!resolved.ok) return { refused: resolved.reason };
  return readFormStepAnswer(STEP, resolved);
}

describe("an exact-answer decision and read-only facts in a step's form", () => {
  it("a decision is one pick of its answers, labelled, with nothing chosen; a fact is its label over its text", () => {
    const model = read(STEP);
    const all = nodes(model.root) as Any[];
    const picker = all.find((n) => n.component === "ChoicePicker") as Any;
    expect(picker, "a decision is one pick of its answers").toBeTruthy();
    expect([picker.label, picker.multiple, picker.selected, picker.minSelected]).toEqual(["Your decision", false, [], 1]);
    expect(picker.options.map((o: Any) => [o.value, o.label])).toEqual(ANSWERS.map((a) => [a.value, a.label]));
    const texts = all.filter((n) => n.component === "Text").map((n) => n.text);
    expect(texts).toEqual(expect.arrayContaining(["Members", "Ada Plinth\nBea Quill"]));
    // A fact has no input of its own: the only inputs are the note's.
    expect(all.filter((n) => n.component === "TextField").map((n) => n.label)).toEqual(["Note"]);
  });

  it("draws each decision's label as text right above its answers, with no form heading and with two decisions", () => {
    const second = decision({ name: "priority", label: "How soon", options: [{ value: "now", label: "Now" }, { value: "later", label: "Later" }] });
    const model = read({ heading: null, description: null, fields: [decision(), second, note] });
    const order = nodes(model.root).flatMap((n) => {
      const x = n as Any;
      return x.component === "Text" ? [`text:${x.text}`] : x.component === "ChoicePicker" ? [`answers:${x.label}`] : [];
    });
    expect(order, "a decision's label is drawn above its answers").toEqual([
      "text:Your decision",
      "answers:Your decision",
      "text:How soon",
      "answers:How soon",
      "text:Continue",
    ]);
  });

  it("draws nothing for a fact the step gives no text for", () => {
    const model = read({ ...STEP, fields: [fact({ seed: "  " }), decision(), note] });
    const texts = nodes(model.root).flatMap((n) => (n.component === "Text" ? [n.text] : []));
    expect(texts).not.toContain("Members");
  });

  it("answers with the chosen answer's value and the note, and never with a fact", () => {
    const model = read(STEP);
    expect(press(model, ["revise"], "Fewer rows")).toEqual({ ok: true, answer: { decision: "revise", note: "Fewer rows" } });
    expect(press(model, ["approve"])).toEqual({ ok: true, answer: { decision: "approve" } });
  });

  it("holds the submit without an answer, and refuses an answer it does not offer or two answers", () => {
    const model = read(STEP);
    expect(press(model, [])).toHaveProperty("refused");
    expect(press(model, ["maybe"])).toHaveProperty("refused");
    expect(press(model, ["approve", "reject"])).toHaveProperty("refused");
    // An answer read past the reader is still judged by the form.
    const base = { name: "submit", fields: [{ path: "/values/2", value: "" }] };
    const names = { key: "names", value: ["members", "decision", "note"] };
    expect(readFormStepAnswer(STEP, { ...base, context: [names, { key: formPickKey(1), value: ["maybe"] }] }).ok).toBe(false);
    expect(readFormStepAnswer(STEP, { ...base, context: [names] }).ok).toBe(false);
    expect(readFormStepAnswer(STEP, { ...base, context: [names, { key: formPickKey(1), value: ["approve"] }, { key: "members", value: "x" }] }).ok).toBe(false);
  });

  // red-first-pin: builds no surface for a decision that is not required, has an answer chosen for it, or offers fewer than two answers; a fact must be text; a form of facts alone asks nothing
  it("builds no surface for a decision that is not required, has an answer chosen for it, or offers fewer than two answers; a fact must be text; a form of facts alone asks nothing", () => {
    for (const bad of [
      decision({ required: false }),
      decision({ seed: "approve" }),
      decision({ options: [ANSWERS[0]!] }),
      decision({ options: [ANSWERS[0]!, { value: "approve", label: "Again" }] }),
      decision({ options: [ANSWERS[0]!, { value: "x", label: "  " }] }),
      fact({ seed: 3 as unknown as string }),
      fact({ required: true }),
      { ...note, options: ANSWERS },
    ]) {
      expect(translateFormStepToA2Ui(SID, { heading: null, description: null, fields: [bad, note] }), JSON.stringify(bad)).toBeNull();
    }
    expect(translateFormStepToA2Ui(SID, { heading: null, description: null, fields: [fact()] })).toBeNull();
  });
});
