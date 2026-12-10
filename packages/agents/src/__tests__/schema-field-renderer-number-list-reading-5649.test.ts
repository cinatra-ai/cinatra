// @vitest-environment jsdom
/**
 * cinatra#5649 - how a list field reads its box when its schema declares the
 * items as numbers.
 *
 * A list the schema declares as `integer` or `number` items is handed over as
 * numbers, one per line. A line that is no number, a fraction for a whole
 * number, a value outside the items' `minimum` / `maximum`, a list shorter or
 * longer than `minItems` / `maxItems`, and a repeated value in a list declared
 * `uniqueItems` are each refused with a plain message that names the value and
 * the allowed range. A list of any other items (strings, choices) is handed
 * over as the typed lines, exactly as before.
 *
 * Asserted on the exported reading, by schema type only (the fixtures are made
 * up; no field name, agent or pack matters).
 *
 *   pnpm --filter @cinatra-ai/agents exec vitest run \
 *     src/__tests__/schema-field-renderer-number-list-reading-5649.test.ts
 */
// red-first-expect: readListFieldAnswer is not exported
import { describe, expect, it } from "vitest";

import * as renderer from "../schema-field-renderer";

type Reading = { ok: true; value: unknown[] } | { ok: false; message: string };
type ReadListFieldAnswer = (schema: Record<string, unknown>, text: string) => Reading;

function read(schema: Record<string, unknown>, text: string): Reading {
  const mod = renderer as unknown as { readListFieldAnswer?: ReadListFieldAnswer };
  if (typeof mod.readListFieldAnswer !== "function") {
    throw new Error("readListFieldAnswer is not exported");
  }
  return mod.readListFieldAnswer(schema, text);
}

const DAYS = {
  type: "array",
  items: { type: "integer", minimum: 1, maximum: 30 },
};

describe("a list of numbers (cinatra#5649)", () => {
  it("hands over integers, one per line, as integers and not as their text", () => {
    expect(read({ type: "array", items: { type: "integer" } }, "1\n3\n7")).toEqual({
      ok: true,
      value: [1, 3, 7],
    });
  });

  it("trims each line and drops blank lines between numbers", () => {
    expect(read({ type: "array", items: { type: "integer" } }, "  4 \n\n11\n   \n25\n")).toEqual({
      ok: true,
      value: [4, 11, 25],
    });
  });

  it("hands over decimals as numbers for number items", () => {
    expect(read({ type: "array", items: { type: "number" } }, "1.5\n2\n-0.25")).toEqual({
      ok: true,
      value: [1.5, 2, -0.25],
    });
  });

  it("accepts every value inside the declared range, bounds included", () => {
    expect(read(DAYS, "1\n30\n15")).toEqual({ ok: true, value: [1, 30, 15] });
  });

  it("refuses a line that is no number, naming it", () => {
    expect(read(DAYS, "1\n3\nx")).toEqual({
      ok: false,
      message: '"x" is not a whole number. Enter one number on each line.',
    });
  });

  it("refuses several numbers typed on one line, naming that line", () => {
    expect(read(DAYS, "1, 3, x")).toEqual({
      ok: false,
      message: '"1, 3, x" is not a whole number. Enter one number on each line.',
    });
    expect(read(DAYS, "4, 11, 25")).toMatchObject({ ok: false });
  });

  it("reads only plain decimal numbers: no exponent, no hex, no decimal comma", () => {
    for (const text of ["1e3", "0x10", "1,5", "+5", "Infinity", "NaN"]) {
      expect(read({ type: "array", items: { type: "number" } }, text)).toMatchObject({ ok: false });
    }
  });

  it("refuses a fraction for a whole-number item, and says number for number items", () => {
    expect(read(DAYS, "2.5")).toEqual({ ok: false, message: "2.5 is not a whole number." });
    expect(read({ type: "array", items: { type: "number" } }, "abc")).toEqual({
      ok: false,
      message: '"abc" is not a number. Enter one number on each line.',
    });
  });

  it("refuses a whole number too large to keep exactly", () => {
    expect(read({ type: "array", items: { type: "integer" } }, "99999999999999999999")).toEqual({
      ok: false,
      message: '"99999999999999999999" is too large.',
    });
  });

  it("refuses a value outside the declared range, naming the value and the range", () => {
    expect(read(DAYS, "0")).toEqual({ ok: false, message: "0 is outside the allowed range 1 to 30." });
    expect(read(DAYS, "4\n45")).toEqual({ ok: false, message: "45 is outside the allowed range 1 to 30." });
  });

  it("names the one bound a schema declares", () => {
    expect(read({ type: "array", items: { type: "integer", minimum: 1 } }, "0")).toEqual({
      ok: false,
      message: "0 is below the minimum of 1.",
    });
    expect(read({ type: "array", items: { type: "integer", maximum: 30 } }, "31")).toEqual({
      ok: false,
      message: "31 is above the maximum of 30.",
    });
  });

  it("refuses a list shorter than minItems, a blank one included, and one longer than maxItems", () => {
    const bounded = { type: "array", items: { type: "integer" }, minItems: 2, maxItems: 3 };
    expect(read(bounded, "")).toEqual({ ok: false, message: "Enter at least 2 values." });
    expect(read(bounded, "5")).toEqual({ ok: false, message: "Enter at least 2 values." });
    expect(read(bounded, "1\n2\n3\n4")).toEqual({ ok: false, message: "Enter at most 3 values." });
    expect(read(bounded, "1\n2")).toEqual({ ok: true, value: [1, 2] });
    expect(read({ type: "array", items: { type: "integer" }, minItems: 1 }, "")).toEqual({
      ok: false,
      message: "Enter at least 1 value.",
    });
  });

  it("refuses a repeated value only when the list is declared uniqueItems", () => {
    const items = { type: "integer" };
    expect(read({ type: "array", items, uniqueItems: true }, "4\n11\n4")).toEqual({
      ok: false,
      message: "4 is listed more than once.",
    });
    expect(read({ type: "array", items }, "4\n11\n4")).toEqual({ ok: true, value: [4, 11, 4] });
  });

  it("keeps a long refused line short in the message", () => {
    const long = "x".repeat(80);
    const reading = read(DAYS, long);
    expect(reading.ok).toBe(false);
    if (!reading.ok) {
      expect(reading.message.startsWith(`"${"x".repeat(40)}…"`)).toBe(true);
      expect(reading.message.length).toBeLessThan(120);
    }
  });
});

describe("a list of anything else is handed over as typed (cinatra#5649)", () => {
  it("keeps strings as the trimmed lines, whatever they say", () => {
    expect(read({ type: "array", items: { type: "string" } }, " a \n\nb\nx, y\n12")).toEqual({
      ok: true,
      value: ["a", "b", "x, y", "12"],
    });
  });

  it("keeps a list of declared choices as the trimmed lines", () => {
    expect(read({ type: "array", items: { type: "string", enum: ["a", "b"] } }, "a\nz")).toEqual({
      ok: true,
      value: ["a", "z"],
    });
  });

  it("keeps a list that declares no items as the trimmed lines", () => {
    expect(read({ type: "array" }, "1\n2")).toEqual({ ok: true, value: ["1", "2"] });
  });

  it("applies no count or uniqueness rule to string items", () => {
    expect(
      read({ type: "array", items: { type: "string" }, minItems: 3, maxItems: 1, uniqueItems: true }, "a\na"),
    ).toEqual({ ok: true, value: ["a", "a"] });
  });
});

describe("what a list hands over and reports when its box is refused (cinatra#5649)", () => {
  type Mod = {
    listFlushValue?: (s: Record<string, unknown>, t: string, onGate: boolean) => { emit: boolean; value?: unknown };
    listDraftValue?: (s: Record<string, unknown>, t: string) => unknown;
    isRefusedListDraft?: (v: unknown) => boolean;
  };
  const mod = renderer as unknown as Mod;
  function fn<K extends keyof Mod>(name: K): NonNullable<Mod[K]> {
    const f = mod[name];
    if (typeof f !== "function") throw new Error(`${name} is not exported`);
    return f as NonNullable<Mod[K]>;
  }

  it("flushes numbers for a good box and nothing for a refused one, undefined on a gate", () => {
    expect(fn("listFlushValue")(DAYS, "4\n11", false)).toEqual({ emit: true, value: [4, 11] });
    expect(fn("listFlushValue")(DAYS, "45", false)).toEqual({ emit: false });
    expect(fn("listFlushValue")(DAYS, "45", true)).toEqual({ emit: true, value: undefined });
    expect(fn("listFlushValue")(DAYS, "", false)).toEqual({ emit: true, value: [] });
  });

  it("reports a refused list as a marker that is no list of values", () => {
    const refused = fn("listDraftValue")(DAYS, "45");
    expect(Array.isArray(refused)).toBe(false);
    expect(fn("isRefusedListDraft")(refused)).toBe(true);
    expect(fn("isRefusedListDraft")(fn("listDraftValue")(DAYS, "4\n11"))).toBe(false);
    expect(fn("listDraftValue")(DAYS, "4\n11")).toEqual(["4", "11"]);
    expect(fn("listDraftValue")(DAYS, "")).toEqual([]);
  });
});
