/**
 * A decision field named `text` is an answer, not an attachment envelope
 * (cinatra#6390). The envelope is made only to carry attachments: with none,
 * the answer's text is sent unchanged. So the decision check unwraps a text
 * only when it is an envelope that carries attachments, and a form whose
 * decision is named `text` is checked as that form's answer. Real envelopes,
 * with and without attachments, keep working. The pause reads a step's schema
 * as `schema`, else `inputMessageSchema`, through one rule. Made-up values.
 *
 * red-first-expect: is not a function
 */
import { describe, expect, it } from "vitest";
import type { LlmAttachmentRef } from "@cinatra-ai/llm";

import { buildSchemaFieldGatePayload, declaredDecisionRefusal, pausedStepSchema } from "../hitl-gate-submit";
import { wrapUserResponseWithAttachments } from "../wayflow-user-response-envelope";

const ATTACHMENT: LlmAttachmentRef = {
  artifactId: "artifact-6390",
  representationRevisionId: "revision-6390",
  digest: "sha256:made-up",
  mime: "text/plain",
  originKind: "upload",
};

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

/** The text the form's Continue sends for these values, with the attachments the person added. */
function sent(schema: unknown, values: Record<string, unknown>, attachments: LlmAttachmentRef[] = []): string {
  const payload = buildSchemaFieldGatePayload({ schema, next: values });
  const text = typeof payload.userResponse === "string" ? payload.userResponse : JSON.stringify(values);
  return wrapUserResponseWithAttachments(text, attachments).userResponse;
}

describe("a decision named `text` (cinatra#6390)", () => {
  it("accepts the declared answer the form sends: it is the answer, not an envelope", () => {
    const text = sent(namedText(), { text: "approve" });
    expect(declaredDecisionRefusal(namedText(), text)).toBeNull();
    expect(declaredDecisionRefusal(namedText(), JSON.stringify({ text: "approve" }))).toBeNull();
  });

  it("refuses an undeclared answer under that name", () => {
    expect(declaredDecisionRefusal(namedText(), JSON.stringify({ text: "maybe" }))).toMatch(/"text" is not one of its declared answers/);
  });

  it("accepts the declared answer wrapped with an attachment", () => {
    const text = sent(namedText(), { text: "reject", note: "see the file" }, [ATTACHMENT]);
    expect(JSON.parse(text).attachments).toHaveLength(1);
    expect(declaredDecisionRefusal(namedText(), text)).toBeNull();
  });
});

describe("real envelopes keep working for a decision under another name (cinatra#6390)", () => {
  it("with no attachment the answer is sent unchanged and accepted", () => {
    const text = sent(namedDecision(), { decision: "approve", note: "fine" });
    expect(JSON.parse(text)).toEqual({ decision: "approve", note: "fine" });
    expect(declaredDecisionRefusal(namedDecision(), text)).toBeNull();
  });

  it("an envelope a caller made with no attachment is still unwrapped", () => {
    const envelope = (decision: string) => JSON.stringify({ text: JSON.stringify({ decision }), attachments: [] });
    expect(declaredDecisionRefusal(namedDecision(), envelope("reject"))).toBeNull();
    expect(declaredDecisionRefusal(namedDecision(), envelope("maybe"))).toMatch(/"decision" is not one of its declared answers/);
  });

  it("with an attachment the answer is unwrapped and checked", () => {
    expect(declaredDecisionRefusal(namedDecision(), sent(namedDecision(), { decision: "approve" }, [ATTACHMENT]))).toBeNull();
    expect(declaredDecisionRefusal(namedDecision(), sent(namedDecision(), { decision: "maybe" }, [ATTACHMENT]))).toMatch(
      /"decision" is not one of its declared answers/,
    );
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
