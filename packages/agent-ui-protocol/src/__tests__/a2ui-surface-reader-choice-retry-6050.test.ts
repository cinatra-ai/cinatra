import { describe, expect, it } from "vitest";
import { translateChoiceStepToA2Ui } from "../a2ui-choice-translator";
import { readA2UiFrame } from "../a2ui-messages";
import { readA2UiSurface, resolveA2UiAction } from "../a2ui-surface-reader";

const RUN = "run-7";
const SURFACE = `${RUN}:gate`;

// cinatra#6050: a step may declare the answer that asks for its list again.
describe("the retry of a step's failed read", () => {
  const declaration = {
    rowsFrom: "zorbels", selection: "one" as const, minSelected: 1, question: "Which zorbel?",
    submitLabel: "Use it", emptyText: "No zorbel.", errorText: "Zorbels unreadable.",
  };
  const retryValue = "read again, \"please\"";
  const framesFor = (rows: unknown, over: object) => translateChoiceStepToA2Ui(SURFACE, { declaration: { ...declaration, ...over }, rows });
  function retryOf(rows: unknown, over: object) {
    const read = readA2UiSurface(framesFor(rows, over).map((m) => readA2UiFrame(m, RUN)));
    if (!read.ok) expect.fail(read.reason);
    const button = read.model.root.component === "Column" ? read.model.root.children.find((c) => c.id === "retry_btn") : undefined;
    return button === undefined ? null : resolveA2UiAction(read.model, "retry_btn", []);
  }

  it("resolves to exactly the declared value, for a value that is no list and for a list below the minimum", () => {
    for (const rows of ["unreadable", undefined, [{ id: 1 }]]) {
      expect(retryOf(rows, { retryValue })).toMatchObject({ ok: true, name: "retry", context: [{ key: "retry", value: retryValue }] });
    }
    expect(retryOf([{ id: "z-1", title: "Z" }], { retryValue, selection: "several", minSelected: 2 })).toMatchObject({ ok: true, context: [{ key: "retry", value: retryValue }] });
  });

  // red-first-pin: a list with rows carries no retry value
  it("a list with rows carries no retry value", () => {
    const rows = [{ id: "z-1", title: "Z" }];
    expect(framesFor(rows, { retryValue })).toEqual(framesFor(rows, {}));
  });

  // red-first-expect: empty list carries the retry value
  it("an empty list carries its retry value without drawing a button", () => {
    const frames = framesFor([], { retryValue });
    expect(frames[2], "empty list carries the retry value").toMatchObject({ updateDataModel: { value: { read: "ok", rows: [], retry: retryValue } } });
    expect(frames.slice(0, 2)).toEqual(framesFor([], {}).slice(0, 2));
    expect(retryOf([], { retryValue })).toBeNull();
  });

  // red-first-pin: without a retry value a failed read offers none
  it("without a retry value a failed read offers none", () => {
    expect(retryOf("unreadable", {})).toBeNull();
    expect(JSON.stringify(framesFor("unreadable", {}))).not.toContain("retry");
  });
});
