/**
 * cinatra#6455 — the decision check of a declared decision step: the flow
 * receives the facts as the step declared them, an undeclared property is
 * refused, and a declaration that cannot be read as a decision refuses with a
 * named reason. A step that declares no decision is not touched. Made-up step.
 *
 * red-first-expect: expected null to be
 */
import { describe, expect, it } from "vitest";

import { declaredDecisionRefusal, schemaDeclaresDecision } from "../hitl-gate-submit";

/** A made-up review: a fact, a required decision and a note. */
const review = (verdict: Record<string, unknown> = {}) => ({
  type: "object",
  properties: {
    lanternCount: { type: "string", title: "Lanterns lit", readOnly: true },
    verdict: {
      type: "string",
      title: "Your decision",
      oneOf: [
        { const: "light", title: "Light the rest" },
        { const: "wait", title: "Wait for dusk" },
      ],
      "x-required": true,
      ...verdict,
    },
    note: { type: "string", title: "Note" },
  },
});
const GIVEN = { lanternCount: "4" };
const send = (answer: Record<string, unknown>) => JSON.stringify(answer);

describe("cinatra#6455 — facts and declared properties", () => {
  it("accepts a declared answer, and a fact sent back with the value the gate gave", () => {
    expect(declaredDecisionRefusal(review(), send({ verdict: "light" }), GIVEN)).toBeNull();
    expect(declaredDecisionRefusal(review(), send({ lanternCount: "4", verdict: "wait", note: "soon" }), GIVEN)).toBeNull();
  });

  it("refuses a fact sent back changed, also one the gate gave no value", () => {
    expect(declaredDecisionRefusal(review(), send({ lanternCount: "40", verdict: "light" }), GIVEN)).toBe(
      '"lanternCount" is shown read-only and cannot be changed',
    );
    expect(declaredDecisionRefusal(review(), send({ lanternCount: "", verdict: "light" }), {})).toBeNull();
    expect(declaredDecisionRefusal(review(), send({ lanternCount: "1", verdict: "light" }), {})).toBe(
      '"lanternCount" is shown read-only and cannot be changed',
    );
  });

  it("accepts a structured fact sent back with the content the gate gave, whatever the key order", () => {
    const schema = review();
    const properties = schema.properties as Record<string, unknown>;
    properties.tally = { type: "object", title: "Tally", readOnly: true };
    properties.rounds = { type: "array", title: "Rounds", readOnly: true };
    const given = { tally: { count: 12, by: { north: 7, south: 5 } }, rounds: [{ id: 1 }, [2, "x", null, true]] };
    const sent = {
      rounds: [{ id: 1 }, [2, "x", null, true]],
      verdict: "light",
      tally: { by: { south: 5, north: 7 }, count: 12 },
    };
    expect(declaredDecisionRefusal(schema, send(sent), given)).toBeNull();
  });

  it("refuses a structured fact sent back with a changed nested value, a changed order or another shape", () => {
    const schema = review();
    const properties = schema.properties as Record<string, unknown>;
    properties.tally = { type: "object", title: "Tally", readOnly: true };
    properties.rounds = { type: "array", title: "Rounds", readOnly: true };
    const given = { tally: { count: 12, by: { north: 7, south: 5 } }, rounds: [1, 2, 3] };
    const refused = (tally: unknown, rounds: unknown, name: string) =>
      expect(declaredDecisionRefusal(schema, send({ verdict: "light", tally, rounds }), given)).toBe(
        `"${name}" is shown read-only and cannot be changed`,
      );
    refused({ count: 12, by: { north: 7, south: 6 } }, [1, 2, 3], "tally");
    refused({ count: 12, by: { north: 7, south: 5 }, extra: 1 }, [1, 2, 3], "tally");
    refused({ count: 12, by: { north: 7 } }, [1, 2, 3], "tally");
    refused(given.tally, [3, 2, 1], "rounds");
    refused(given.tally, [1, 2], "rounds");
    refused([given.tally], [1, 2, 3], "tally");
    refused(given.tally, { 0: 1, 1: 2, 2: 3 }, "rounds");
  });

  it("refuses an undeclared property, a bookkeeping key included", () => {
    expect(declaredDecisionRefusal(review(), send({ verdict: "light", extra: "x" }), GIVEN)).toBe(
      '"extra" is not a declared property of this step',
    );
    expect(declaredDecisionRefusal(review(), send({ verdict: "light", approved: true }), GIVEN)).toBe(
      '"approved" is not a declared property of this step',
    );
  });

  it("leaves a step that declares no decision as it was", () => {
    const plain = { type: "object", properties: { note: { type: "string" } } };
    expect(schemaDeclaresDecision(plain)).toBe(false);
    expect(declaredDecisionRefusal(plain, send({ note: "x", extra: "y" }), {})).toBeNull();
  });
});

describe("cinatra#6455 — a declaration that cannot be read as a decision", () => {
  it.each([
    ["an answer whose value is not a text", { oneOf: [{ const: "light", title: "Light" }, { const: 7, title: "Seven" }] }, '"verdict" declares an answer whose value is not a text'],
    ["an answer that is not an object", { oneOf: ["light", "wait"] }, '"verdict" declares an answer whose value is not a text'],
    ["an empty list of answers", { oneOf: [] }, '"verdict" declares no list of answers'],
    ["answers that are not a list", { oneOf: { const: "light" } }, '"verdict" declares no list of answers'],
  ])("refuses every answer to %s, with the reason", (_case, verdict, reason) => {
    const schema = review(verdict);
    expect(schemaDeclaresDecision(schema)).toBe(true);
    expect(declaredDecisionRefusal(schema, send({ verdict: "light" }), GIVEN)).toBe(`the step's decision cannot be read: ${reason}`);
  });

  it("refuses every answer when the schema as a whole cannot be read", () => {
    const schema = { ...review(), required: ["missing"] };
    expect(schemaDeclaresDecision(schema)).toBe(true);
    expect(declaredDecisionRefusal(schema, send({ verdict: "light" }), GIVEN)).toBe(
      "the step's decision cannot be read: the step's schema cannot be read",
    );
  });
});
