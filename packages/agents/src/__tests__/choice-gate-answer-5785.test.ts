// The answer of a gate drawn from its A2UI choice surface (cinatra#5785): the
// picked row ids with their titles, built from the pressed action alone.

import { describe, expect, it } from "vitest";
import type * as GateSubmit from "../hitl-gate-submit";

// The builder is read inside the tests, so that each test fails by its
// assertion where the builder does not exist yet.
async function builder(): Promise<typeof GateSubmit.choiceGateAnswerFromAction> {
  const mod: Partial<typeof GateSubmit> = await import("../hitl-gate-submit");
  expect(typeof mod.choiceGateAnswerFromAction).toBe("function");
  if (mod.choiceGateAnswerFromAction === undefined) throw new Error("the builder is not there");
  return mod.choiceGateAnswerFromAction;
}

const rows = [
  { id: "q-1", title: "Zorbel one", detail: "Plinth note" },
  { id: "q-2", title: "Zorbel two" },
  { id: "q-3", title: "Zorbel three" },
];

describe("the choice gate's answer is built from the action alone", () => {
  it("carries the picked ids with their titles, in the order picked, and nothing else", async () => {
    const answerOf = await builder();
    expect(answerOf({ context: { selected: ["q-3", "q-1"], rows } })).toEqual({
      selected: [
        { id: "q-3", title: "Zorbel three" },
        { id: "q-1", title: "Zorbel one" },
      ],
    });
  });

  it("takes no step name: the builder reads one argument, and the action's name does not change the answer", async () => {
    const answerOf = await builder();
    expect(answerOf.length).toBe(1);
    const a = answerOf({ name: "submit", context: { selected: ["q-2"], rows } } as { context: Record<string, unknown> });
    const b = answerOf({ name: "other", context: { selected: ["q-2"], rows } } as { context: Record<string, unknown> });
    expect(a).toEqual({ selected: [{ id: "q-2", title: "Zorbel two" }] });
    expect(b).toEqual(a);
  });

  it("gives nothing for an action without a selection, a pick of no offered row, or a row without a title", async () => {
    const answerOf = await builder();
    expect(answerOf({ context: {} })).toBeNull();
    expect(answerOf({ context: { selected: ["q-9"], rows } })).toBeNull();
    expect(answerOf({ context: { selected: ["q-1"], rows: [{ id: "q-1" }] } })).toBeNull();
    expect(answerOf({ context: { selected: [1], rows } })).toBeNull();
  });

  it("sends a repeated pick once", async () => {
    const answerOf = await builder();
    expect(answerOf({ context: { selected: ["q-1", "q-1"], rows } })).toEqual({ selected: [{ id: "q-1", title: "Zorbel one" }] });
  });
});

// cinatra#5290: the Try again of a failed read answers the gate with
// `{ retry: true }`; the flow decides to read again.
async function retryBuilder(): Promise<typeof GateSubmit.choiceGateRetryFromAction> {
  const mod: Partial<typeof GateSubmit> = await import("../hitl-gate-submit");
  expect(typeof mod.choiceGateRetryFromAction).toBe("function");
  if (mod.choiceGateRetryFromAction === undefined) throw new Error("the retry builder is not there");
  return mod.choiceGateRetryFromAction;
}

describe("the choice gate's Try again answers a retry (cinatra#5290)", () => {
  it("answers { retry: true } for the translator's retry event with its empty context", async () => {
    // red-first-expect: expected 'undefined' to be 'function'
    const retryOf = await retryBuilder();
    const translator: Record<string, unknown> = await import("@cinatra-ai/agent-ui-protocol/choice-translator");
    expect(translator.CHOICE_RETRY_EVENT).toBe("retry");
    expect(retryOf({ name: "retry", context: {} })).toEqual({ retry: true });
  });

  it("answers nothing for the submit event, another name, or a retry that carries a context", async () => {
    // red-first-expect: expected 'undefined' to be 'function'
    const retryOf = await retryBuilder();
    expect(retryOf({ name: "submit", context: {} })).toBeNull();
    expect(retryOf({ name: "submit", context: { selected: ["q-1"], rows } })).toBeNull();
    expect(retryOf({ name: "again", context: {} })).toBeNull();
    expect(retryOf({ name: "retry", context: { selected: [] } })).toBeNull();
  });
});
