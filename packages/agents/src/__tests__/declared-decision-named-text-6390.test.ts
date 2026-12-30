/**
 * The decision check reads the text a step is answered with as it is
 * (cinatra#6390, cinatra#7570): as the JSON object of the answered fields, or
 * as the one field's text. No key of that object makes it anything else, so a
 * decision field may be named `text`, and a text that puts an answer inside
 * another text answers nothing. The pause reads a step's schema as `schema`,
 * else `inputMessageSchema`, through one rule. Made-up values.
 */
import { describe, expect, it } from "vitest";

import { buildSchemaFieldGatePayload, declaredDecisionRefusal, pausedStepSchema } from "../hitl-gate-submit";

/** A review form: a fact, a required decision named `text`, and a note. */
const namedText = () => ({
  type: "object",
  properties: {
    summary: { type: "string", title: "Summary", readOnly: true },
    text: {
      type: "string",
      title: "Decision",
      oneOf: [
        { const: "approve", title: "Approve" },
        { const: "reject", title: "Reject" },
      ],
      "x-required": true,
    },
    note: { type: "string", title: "Note", "x-multiline": true },
  },
  required: ["text"],
});

/** The same form with the decision under its usual name. */
const namedDecision = () => {
  const schema = namedText();
  const { text, ...rest } = schema.properties;
  return { ...schema, properties: { ...rest, decision: text }, required: ["decision"] };
};

/** The text the form's Continue sends for these values. */
function sent(schema: unknown, values: Record<string, unknown>): string {
  return String(buildSchemaFieldGatePayload({ schema, next: values }).userResponse);
}

describe("a decision named `text` (cinatra#6390)", () => {
  it("accepts the declared answer the form sends", () => {
    expect(declaredDecisionRefusal(namedText(), sent(namedText(), { text: "approve" }))).toBeNull();
    expect(declaredDecisionRefusal(namedText(), JSON.stringify({ text: "approve" }))).toBeNull();
  });

  it("refuses an undeclared answer under that name", () => {
    expect(declaredDecisionRefusal(namedText(), JSON.stringify({ text: "maybe" }))).toMatch(/"text" is not one of its declared answers/);
  });
});

describe("a decision under another name (cinatra#7570)", () => {
  it("accepts the answer the form sends", () => {
    const text = sent(namedDecision(), { decision: "approve", note: "fine" });
    expect(JSON.parse(text)).toEqual({ decision: "approve", note: "fine" });
    expect(declaredDecisionRefusal(namedDecision(), text)).toBeNull();
  });

  it("reads an answer inside another text as what it is: a property the step does not declare", () => {
    const inner = JSON.stringify({ decision: "reject" });
    for (const beside of [{}, { attachments: [] }]) {
      expect(declaredDecisionRefusal(namedDecision(), JSON.stringify({ text: inner, ...beside }))).toBe('"text" is not a declared property of this step');
    }
  });

  it("reads such a text on a one-field step in the same way", () => {
    const one = { type: "object", properties: { decision: namedDecision().properties.decision }, required: ["decision"] };
    expect(declaredDecisionRefusal(one, "approve")).toBeNull();
    expect(declaredDecisionRefusal(one, JSON.stringify({ text: "approve" }))).toBe('"text" is not a declared property of this step');
  });
});

describe("pausedStepSchema: the one rule the pause reads a step's schema by (cinatra#6390)", () => {
  it("takes `schema` first, else `inputMessageSchema`, else none", () => {
    const a = { type: "object" };
    const b = { type: "object", title: "b" };
    expect(pausedStepSchema({ schema: a, inputMessageSchema: b })).toBe(a);
    expect(pausedStepSchema({ inputMessageSchema: b })).toBe(b);
    expect(pausedStepSchema({})).toBeNull();
    expect(pausedStepSchema(null)).toBeNull();
  });
});
