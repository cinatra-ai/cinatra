import { describe, it, expect } from "vitest";
import {
  CONTEXT_SELECTOR_SIGNATURE_KEYS,
  choiceDeclarationSchema,
  isContextSelectorInterruptPayload,
  readPausedStepChoice,
  stepFiresRendererGate,
} from "../orchestrator-gate-predicate";

describe("stepFiresRendererGate (#839)", () => {
  it("includes a real renderer gate (xRenderer set, flag unset)", () => {
    expect(stepFiresRendererGate({ xRenderer: "@cinatra-ai/web-research-agent:output" })).toBe(true);
  });
  it("includes a real renderer gate even when firesRendererGate is explicitly true", () => {
    expect(
      stepFiresRendererGate({ xRenderer: "@cinatra-ai/web-research-agent:output", firesRendererGate: true }),
    ).toBe(true);
  });
  it("excludes a metadata-only phantom gateStep (firesRendererGate:false)", () => {
    expect(
      stepFiresRendererGate({ xRenderer: "@cinatra-ai/web-research-agent:output", firesRendererGate: false }),
    ).toBe(false);
  });
  it("excludes a non-renderer step (no xRenderer) regardless of flag", () => {
    expect(stepFiresRendererGate({})).toBe(false);
    expect(stepFiresRendererGate({ firesRendererGate: true })).toBe(false);
  });
});

const without = <T extends Record<string, unknown>>(o: T, key: string): Record<string, unknown> => {
  const copy: Record<string, unknown> = { ...o };
  delete copy[key];
  return copy;
};

describe("CONTEXT_SELECTOR_SIGNATURE_KEYS (#824)", () => {
  it("names the three keys of the context-selector signature, in order", () => {
    // red-first-expect: expected undefined to deeply equal
    expect(CONTEXT_SELECTOR_SIGNATURE_KEYS).toEqual(["slotMeta", "candidates", "selectedRefs"]);
  });
});

describe("isContextSelectorInterruptPayload (#824)", () => {
  const context = () => ({
    slotMeta: { slotId: "slot-1", resolutionMode: "select" },
    candidates: [{ id: "a" }],
    selectedRefs: ["a"],
  });
  it("accepts a payload with slotMeta (string slotId and resolutionMode), candidates[] and selectedRefs[]", () => {
    // red-first-expect: is not a function
    expect(isContextSelectorInterruptPayload(context())).toBe(true);
  });
  it("accepts empty candidates and selectedRefs arrays", () => {
    // red-first-expect: is not a function
    expect(isContextSelectorInterruptPayload({ ...context(), candidates: [], selectedRefs: [] })).toBe(true);
  });
  it("refuses a payload without slotMeta", () => {
    // red-first-expect: is not a function
    expect(isContextSelectorInterruptPayload(without(context(), "slotMeta"))).toBe(false);
    expect(isContextSelectorInterruptPayload({})).toBe(false);
  });
  it("refuses a slotMeta that is null or not an object", () => {
    // red-first-expect: is not a function
    expect(isContextSelectorInterruptPayload({ ...context(), slotMeta: null })).toBe(false);
    expect(isContextSelectorInterruptPayload({ ...context(), slotMeta: "slot-1" })).toBe(false);
  });
  it("refuses a non-string slotId", () => {
    // red-first-expect: is not a function
    expect(
      isContextSelectorInterruptPayload({ ...context(), slotMeta: { slotId: 1, resolutionMode: "select" } }),
    ).toBe(false);
    expect(isContextSelectorInterruptPayload({ ...context(), slotMeta: { resolutionMode: "select" } })).toBe(false);
  });
  it("refuses a non-string resolutionMode", () => {
    // red-first-expect: is not a function
    expect(
      isContextSelectorInterruptPayload({ ...context(), slotMeta: { slotId: "slot-1", resolutionMode: 2 } }),
    ).toBe(false);
    expect(isContextSelectorInterruptPayload({ ...context(), slotMeta: { slotId: "slot-1" } })).toBe(false);
  });
  it("refuses candidates that are not an array", () => {
    // red-first-expect: is not a function
    expect(isContextSelectorInterruptPayload({ ...context(), candidates: { 0: { id: "a" } } })).toBe(false);
    expect(isContextSelectorInterruptPayload(without(context(), "candidates"))).toBe(false);
  });
  it("refuses selectedRefs that are not an array", () => {
    // red-first-expect: is not a function
    expect(isContextSelectorInterruptPayload({ ...context(), selectedRefs: "a" })).toBe(false);
    expect(isContextSelectorInterruptPayload(without(context(), "selectedRefs"))).toBe(false);
  });
});

describe("choiceDeclarationSchema (cinatra#5666)", () => {
  const declaration = () => ({
    rowsFrom: "Candidates",
    selection: "several" as const,
    minSelected: 1,
    question: "Which rows?",
    submitLabel: "Send",
    emptyText: "No rows",
    errorText: "Pick at least one",
  });
  it("accepts a valid declaration and returns it unchanged", () => {
    // red-first-expect: Cannot read properties of undefined (reading 'safeParse')
    const parsed = choiceDeclarationSchema.safeParse(declaration());
    expect(parsed.success).toBe(true);
    expect(parsed.success && parsed.data).toEqual(declaration());
  });
  it("accepts a single choice with minSelected 0 or 1", () => {
    // red-first-expect: Cannot read properties of undefined (reading 'safeParse')
    expect(choiceDeclarationSchema.safeParse({ ...declaration(), selection: "one", minSelected: 0 }).success).toBe(true);
    expect(choiceDeclarationSchema.safeParse({ ...declaration(), selection: "one", minSelected: 1 }).success).toBe(true);
  });
  it("accepts several with a minSelected above one", () => {
    // red-first-expect: Cannot read properties of undefined (reading 'safeParse')
    expect(choiceDeclarationSchema.safeParse({ ...declaration(), minSelected: 3 }).success).toBe(true);
  });
  it("refuses a single choice with minSelected above one, at path minSelected", () => {
    // red-first-expect: Cannot read properties of undefined (reading 'safeParse')
    const parsed = choiceDeclarationSchema.safeParse({ ...declaration(), selection: "one", minSelected: 2 });
    expect(parsed.success).toBe(false);
    if (!parsed.success) {
      expect(parsed.error.issues).toHaveLength(1);
      expect(parsed.error.issues[0].path).toEqual(["minSelected"]);
      expect(parsed.error.issues[0].message).toBe("is more than one for a single choice");
    }
  });
  it("refuses an empty text in each of the string fields", () => {
    // red-first-expect: Cannot read properties of undefined (reading 'safeParse')
    for (const key of ["rowsFrom", "question", "submitLabel", "emptyText", "errorText"] as const) {
      expect(choiceDeclarationSchema.safeParse({ ...declaration(), [key]: "" }).success, key).toBe(false);
    }
  });
  it("refuses a missing field", () => {
    // red-first-expect: Cannot read properties of undefined (reading 'safeParse')
    for (const key of Object.keys(declaration())) {
      expect(choiceDeclarationSchema.safeParse(without(declaration(), key)).success, key).toBe(false);
    }
  });
  it("refuses a selection other than one or several", () => {
    // red-first-expect: Cannot read properties of undefined (reading 'safeParse')
    expect(choiceDeclarationSchema.safeParse({ ...declaration(), selection: "many" }).success).toBe(false);
  });
  it("refuses a minSelected that is negative, fractional or not a number", () => {
    // red-first-expect: Cannot read properties of undefined (reading 'safeParse')
    for (const minSelected of [-1, 1.5, "1"]) {
      expect(choiceDeclarationSchema.safeParse({ ...declaration(), minSelected }).success, String(minSelected)).toBe(false);
    }
  });
  it("refuses a key the declaration does not name (strict)", () => {
    // red-first-expect: Cannot read properties of undefined (reading 'safeParse')
    expect(choiceDeclarationSchema.safeParse({ ...declaration(), extra: true }).success).toBe(false);
  });
});

describe("choiceDeclarationSchema: the read state and Try again (cinatra#5290)", () => {
  const declaration = () => ({
    rowsFrom: "Candidates",
    selection: "several" as const,
    minSelected: 1,
    question: "Which rows?",
    submitLabel: "Send",
    emptyText: "No rows",
    errorText: "Rows unreadable",
  });
  it("accepts readFrom naming another input and retry true, and returns them unchanged", () => {
    // red-first-expect: expected false to be true
    const full = { ...declaration(), readFrom: "Read state", retry: true as const };
    const parsed = choiceDeclarationSchema.safeParse(full);
    expect(parsed.success).toBe(true);
    expect(parsed.success && parsed.data).toEqual(full);
    expect(choiceDeclarationSchema.safeParse({ ...declaration(), readFrom: "Read state" }).success).toBe(true);
    expect(choiceDeclarationSchema.safeParse({ ...declaration(), retry: true }).success).toBe(true);
  });
  it("refuses a readFrom that is empty, not a string or the rows input, and a retry other than true", () => {
    // red-first-expect: expected [ 'unrecognized_keys' ] to deeply equal [ 'custom' ]
    const same = choiceDeclarationSchema.safeParse({ ...declaration(), readFrom: "Candidates" });
    expect(same.success).toBe(false);
    expect(same.success ? [] : same.error.issues.map((i) => i.code)).toEqual(["custom"]);
    expect(same.success ? null : same.error.issues[0]!.path).toEqual(["readFrom"]);
    expect(same.success ? null : same.error.issues[0]!.message).toBe("names the same input as rowsFrom");
    for (const readFrom of ["", 1, null]) {
      expect(choiceDeclarationSchema.safeParse({ ...declaration(), readFrom }).success, String(readFrom)).toBe(false);
    }
    for (const retry of [false, "true", 1, null]) {
      expect(choiceDeclarationSchema.safeParse({ ...declaration(), retry }).success, String(retry)).toBe(false);
    }
  });
  it("a stored step whose declaration holds a malformed retry gives no choice at the pause", () => {
    // red-first-expect: expected undefined to deeply equal
    const good = { ...declaration(), readFrom: "Read state", retry: true };
    expect(readPausedStepChoice([{ stepNumber: 2, choice: good, choiceGateNode: "gate-2" }], { stepNumber: 2 })).toEqual({ declaration: good, gateNode: "gate-2" });
    expect(readPausedStepChoice([{ stepNumber: 2, choice: { ...good, retry: false }, choiceGateNode: "gate-2" }], { stepNumber: 2 })).toBeUndefined();
  });
});

describe("readPausedStepChoice (cinatra#5666)", () => {
  const declaration = {
    rowsFrom: "Candidates",
    selection: "one" as const,
    minSelected: 1,
    question: "Which row?",
    submitLabel: "Send",
    emptyText: "No rows",
    errorText: "Pick one",
  };
  const steps = [
    { stepNumber: 1 },
    { stepNumber: 2, choice: declaration, choiceGateNode: "gate-2" },
    { stepNumber: 3, choice: { ...declaration, question: "" }, choiceGateNode: "gate-3" },
  ];
  it("gives the declaration and its gate node for the step whose gate is the verified node", () => {
    // red-first-expect: is not a function
    expect(readPausedStepChoice(steps, { node: "gate-2" })).toEqual({ declaration, gateNode: "gate-2" });
  });
  it("gives the declaration and its gate node for the step that the step number names", () => {
    // red-first-expect: is not a function
    expect(readPausedStepChoice(steps, { stepNumber: 2 })).toEqual({ declaration, gateNode: "gate-2" });
  });
  it("gives nothing for a step without a declaration", () => {
    // red-first-expect: is not a function
    expect(readPausedStepChoice(steps, { stepNumber: 1 })).toBeUndefined();
    expect(readPausedStepChoice([{ stepNumber: 1, choiceGateNode: "gate-1" }], { node: "gate-1" })).toBeUndefined();
  });
  it("gives nothing for a node or a step number that no step holds, or for a null step number", () => {
    // red-first-expect: is not a function
    expect(readPausedStepChoice(steps, { node: "gate-9" })).toBeUndefined();
    expect(readPausedStepChoice(steps, { stepNumber: 9 })).toBeUndefined();
    expect(readPausedStepChoice(steps, { stepNumber: null })).toBeUndefined();
  });
  it("gives nothing when the stored declaration is invalid or its gate node is missing or empty", () => {
    // red-first-expect: is not a function
    expect(readPausedStepChoice(steps, { node: "gate-3" })).toBeUndefined();
    expect(readPausedStepChoice(steps, { stepNumber: 3 })).toBeUndefined();
    expect(readPausedStepChoice([{ stepNumber: 4, choice: declaration }], { stepNumber: 4 })).toBeUndefined();
    expect(
      readPausedStepChoice([{ stepNumber: 4, choice: declaration, choiceGateNode: "" }], { stepNumber: 4 }),
    ).toBeUndefined();
  });
  it("gives nothing when the steps are not an array, and skips null entries", () => {
    // red-first-expect: is not a function
    expect(readPausedStepChoice(undefined, { stepNumber: 2 })).toBeUndefined();
    expect(readPausedStepChoice({ 0: steps[1] }, { stepNumber: 2 })).toBeUndefined();
    expect(readPausedStepChoice([null, steps[1]], { stepNumber: 2 })).toEqual({ declaration, gateNode: "gate-2" });
  });
});
