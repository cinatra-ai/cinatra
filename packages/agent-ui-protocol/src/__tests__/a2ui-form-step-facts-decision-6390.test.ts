// A step's form also carries read-only facts and one decision (cinatra#6390).
// A fact is its label over its text, with no input, and is never part of the
// answer. The decision is one pick of its declared answers, nothing picked in
// advance; an answer that is blank once trimmed, or not one of its declared
// answers, is no answer. The surface reader reads every surface built.
// Made-up fields.
//
// red-first-expect: a form with facts and a decision is drawn
import { describe, expect, it } from "vitest";
import { readA2UiFrame } from "../a2ui-messages";
import { readA2UiSurface, resolveA2UiAction, type A2UiSurfaceModel, type A2UiSurfaceNode } from "../a2ui-surface-reader";
import { readFormStepAnswer, translateFormStepToA2Ui, type FormStep, type FormStepEntry } from "../a2ui-choice-translator";

type Any = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any
type Action = Parameters<typeof readFormStepAnswer>[1];

const RUN = "run-6390";
const SID = `${RUN}:hitl:gate-1`;

describe("read-only facts and a decision in a step's form", () => {
  // Built in each test: the extras carry values a well-typed entry never holds, to show the builder refuses them.
  const fact = (extra: Record<string, unknown> = {}): FormStepEntry =>
    ({ name: "members", kind: "fact", label: "Members", description: null, required: false, seed: "Ada Plinth\nBea Quill", ...extra }) as unknown as FormStepEntry;
  const decision = (extra: Record<string, unknown> = {}): FormStepEntry =>
    ({
      name: "verdict",
      kind: "decision",
      label: "Verdict",
      description: "Pick one.",
      required: true,
      seed: null,
      options: [
        { value: "keep", label: "Keep it" },
        { value: "drop", label: "Drop it" },
      ],
      ...extra,
    }) as unknown as FormStepEntry;
  const note = (): FormStepEntry => ({ name: "remark", kind: "longText", label: "Remark", description: null, required: false, seed: null });
  const step = (fields: FormStepEntry[]): FormStep => ({ heading: "Check the list", description: null, fields });

  function read(s: FormStep): A2UiSurfaceModel {
    const messages = translateFormStepToA2Ui(SID, s);
    expect(messages, "a form with facts and a decision is drawn").not.toBeNull();
    const result = readA2UiSurface(messages!.map((m) => readA2UiFrame(m, RUN)));
    if (!result.ok) throw new Error(`the reader refused the surface: ${result.reason}`);
    return result.model;
  }
  const nodes = (n: A2UiSurfaceNode): A2UiSurfaceNode[] => [n, ...(n.component === "Column" ? n.children.flatMap(nodes) : n.component === "Button" ? nodes(n.child) : [])];
  // The submit as the surface reader resolves it, with the person's pick and remark.
  function press(model: A2UiSurfaceModel, picks: string[], remark: string): Action {
    const picker = nodes(model.root).find((n) => n.component === "ChoicePicker") as Any;
    const resolved = resolveA2UiAction(model, "submit-btn", [{ path: picker.valuePath, selected: picks }], [{ path: "/values/2", value: remark }]);
    if (!resolved.ok) throw new Error(resolved.reason);
    return resolved;
  }

  it("draws a fact as its label over its text with no input, and the decision as its label over one row per answer", () => {
    const model = read(step([fact(), decision(), note()]));
    const all = nodes(model.root) as Any[];
    const texts = all.filter((n) => n.component === "Text");
    expect(texts.map((n) => n.text)).toEqual(["Check the list", "Members", "Ada Plinth\nBea Quill", "Verdict", "Pick one.", "Continue"]);
    expect(texts.slice(1, 5).map((n) => n.variant)).toEqual(["caption", "body", "body", "caption"]);
    const picker = all.find((n) => n.component === "ChoicePicker")!;
    expect(picker).toMatchObject({ multiple: false, minSelected: 1, selected: [] });
    expect(picker.options.map((o: Any) => [o.value, o.label])).toEqual([["keep", "Keep it"], ["drop", "Drop it"]]);
    // A fact has no input of its own: the only text input is the remark's.
    expect(all.filter((n) => n.component === "TextField").map((n) => n.label)).toEqual(["Remark"]);
  });

  it("answers with the decision's one answer and the remark, never with a fact", () => {
    const s = step([fact(), decision(), note()]);
    const model = read(s);
    expect(readFormStepAnswer(s, press(model, ["drop"], "Too few rows"))).toEqual({ ok: true, answer: { verdict: "drop", remark: "Too few rows" } });
    expect(readFormStepAnswer(s, press(model, ["keep"], "  "))).toEqual({ ok: true, answer: { verdict: "keep" } });
  });

  it("refuses a decision that is not exactly one of its declared answers", () => {
    const s = step([fact(), decision(), note()]);
    const names = { key: "names", value: ["members", "verdict", "remark"] };
    const answer = (pick: unknown) => readFormStepAnswer(s, { name: "submit", fields: [{ path: "/values/2", value: "" }], context: [names, { key: "pick-1", value: pick }] });
    expect(answer(["  "])).toEqual({ ok: false, reason: 'the value of "Verdict" is not one of its answers' });
    expect(answer(["maybe"])).toEqual({ ok: false, reason: 'the value of "Verdict" is not one of its answers' });
    expect(answer([]).ok).toBe(false);
    expect(answer(["keep", "drop"]).ok).toBe(false);
    expect(answer("keep").ok).toBe(false);
    // No pick at all is no answer.
    expect(readFormStepAnswer(s, { name: "submit", fields: [{ path: "/values/2", value: "" }], context: [names] }).ok).toBe(false);
    // A value given for a fact's or the decision's place is refused: neither binds an input.
    for (const path of ["/values/0", "/values/1"]) {
      expect(readFormStepAnswer(s, { name: "submit", fields: [{ path, value: "keep" }, { path: "/values/2", value: "" }], context: [names, { key: "pick-1", value: ["keep"] }] }).ok).toBe(false);
    }
  });

  it("gives no form for a decision with an answer of spaces only, so it can never be chosen", () => {
    for (const blank of [" ", "   ", "\t"]) {
      const options = [{ value: "keep", label: "Keep it" }, { value: blank, label: "Abstain" }];
      expect(translateFormStepToA2Ui(SID, step([decision({ options }), note()])), JSON.stringify(blank)).toBeNull();
    }
  });

  it("gives no form for a bad fact or decision, for facts alone, and for two decisions", () => {
    const bad = [
      fact({ seed: 3 }),
      fact({ seed: null }),
      fact({ required: true }),
      decision({ required: false }),
      decision({ seed: "keep" }),
      decision({ options: [{ value: "keep", label: "Keep it" }] }),
      decision({ options: [{ value: "keep", label: "Keep it" }, { value: "keep", label: "Again" }] }),
      decision({ options: [{ value: "keep", label: "Keep it" }, { value: "drop", label: "  " }] }),
    ];
    for (const entry of bad) expect(translateFormStepToA2Ui(SID, step([entry, note()])), JSON.stringify(entry)).toBeNull();
    expect(translateFormStepToA2Ui(SID, step([fact()]))).toBeNull();
    expect(translateFormStepToA2Ui(SID, step([decision(), decision({ name: "second" }), note()]))).toBeNull();
  });

  it("draws nothing for a fact the step gives no text for", () => {
    const model = read(step([fact({ seed: "  " }), decision(), note()]));
    expect(nodes(model.root).flatMap((n) => (n.component === "Text" ? [n.text] : []))).not.toContain("Members");
  });
});
