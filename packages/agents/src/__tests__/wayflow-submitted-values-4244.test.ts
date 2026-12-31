/**
 * cinatra#4244 - what the WayFlow continue road records as the submitted
 * values of a gate answer, while the resume text goes to the flow verbatim.
 *
 * A schema-drawn gate that asks for ONE text field sends that text verbatim as
 * `userResponse` (the flow's InputMessageNode has one string output) and names
 * the field it belongs to in `userResponseFieldName`. The server records the
 * answer under that field, even when the text itself reads as JSON. Every
 * other road keeps the reading it had.
 *
 * The reader lives in hitl-gate-submit.ts, beside the payload builder that
 * names the field. A module of its own would add a first-party module to every
 * locked route of the route-graph ratchet.
 *
 * Run:
 *   cd packages/agents && pnpm exec vitest run src/__tests__/wayflow-submitted-values-4244.test.ts
 */
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

import { GATE_DRAWING_HINT } from "@cinatra-ai/agent-ui-protocol";
import { SCHEMA_FIELD_FALLBACK_RENDERER_ID } from "../agent-builder-ids";
import { buildChatGateSubmitPayload, carryGateAnswer, nameTypedText, requireGivenAnswer } from "../hitl-gate-submit";
import { choiceRetryPayload, isChoiceRetryRecord } from "../orchestrator-gate-predicate";
import { wrapUserResponseWithAttachments } from "../wayflow-user-response-envelope";

type Reader = (values: unknown, question?: { schema: unknown; xRenderer: string } | null) => Record<string, unknown> | null;

async function reader(): Promise<Reader> {
  const mod = (await import("../hitl-gate-submit").catch(() => ({}))) as {
    readWayflowSubmittedValues?: Reader;
  };
  if (typeof mod.readWayflowSubmittedValues !== "function") {
    throw new Error("readWayflowSubmittedValues is not exported");
  }
  return mod.readWayflowSubmittedValues;
}

const STAMP = { approved: true, approvedAt: "2026-11-12T00:00:00.000Z" };

describe("readWayflowSubmittedValues (cinatra#4244)", () => {
  it("records a named single text answer under its field, JSON-looking or not", async () => {
    const read = await reader();
    for (const text of ["42", '{"tone":"warm"}', "null", "Warm."]) {
      expect(
        read({ brandVoice: text, ...STAMP, userResponse: text, userResponseFieldName: "brandVoice" }),
        text,
      ).toEqual({ brandVoice: text });
    }
  });

  it("records a named answer to a field called __proto__ as an own key", async () => {
    const read = await reader();
    const values = JSON.parse(
      '{"__proto__":"warm","userResponse":"warm","userResponseFieldName":"__proto__"}',
    );
    const out = read(values)!;
    expect(Object.getOwnPropertyDescriptor(out, "__proto__")?.value).toBe("warm");
  });

  it("keeps the earlier readings for every other road", async () => {
    const read = await reader();
    // Structured round-trip: the JSON object in userResponse.
    expect(read({ ...STAMP, userResponse: '{"tags":["a"]}' })).toEqual({ tags: ["a"] });
    // Text that is not JSON: the values without userResponse.
    expect(read({ note: "x", ...STAMP, userResponse: "plain" })).toEqual({ note: "x", ...STAMP });
    // A field name whose value is not the resume text is not believed.
    expect(
      read({ brandVoice: "other", ...STAMP, userResponse: '{"a":1}', userResponseFieldName: "brandVoice" }),
    ).toEqual({ a: 1 });
    // No userResponse: the values themselves.
    expect(read({ ...STAMP })).toEqual({ ...STAMP });
    expect(read(null)).toBeNull();
  });
});

describe("a question whose one field is a text named userResponse (cinatra#8711)", () => {
  const text = { type: "string" };
  const asks = (properties: Record<string, unknown>, more: Record<string, unknown> = {}) => ({ type: "object", properties, ...more });
  const form = (schema: unknown, xRenderer = SCHEMA_FIELD_FALLBACK_RENDERER_ID) => ({ schema, xRenderer });
  const SOLE = asks({ userResponse: text });
  const TEXTS = ["Warm.", "42", '{"a":1}', '{"userResponse":"x"}'];
  const NAMED = { userResponseFieldName: "userResponse" };

  it("is recorded as the text it is, when the sender names it", async () => {
    const read = await reader();
    for (const userResponse of TEXTS) {
      expect(read({ ...STAMP, userResponse, ...NAMED }, form(SOLE)), userResponse).toEqual({ userResponse });
    }
  });

  it.each<[string, { schema: unknown; xRenderer: string } | null]>([
    ["a second field", form(asks({ userResponse: text, note: text }))],
    ["a hidden second field", form(asks({ userResponse: text, step: { type: "string", "x-hidden": true } }))],
    ["a read-only second field", form(asks({ userResponse: text, fact: { type: "string", readOnly: true } }))],
    ["a second field with a name of the approval", form(asks({ userResponse: text, approved: { type: "boolean" } }))],
    ["a hidden field", form(asks({ userResponse: { type: "string", "x-hidden": true } }))],
    ["a read-only field", form(asks({ userResponse: { type: "string", readOnly: true } }))],
    ["a list of values", form(asks({ userResponse: { type: "string", enum: ["42", "7"] } }))],
    ["a declared decision", form(asks({ userResponse: { type: "string", oneOf: [{ const: "42" }] } }))],
    ["a number", form(asks({ userResponse: { type: "number" } }))],
    ["a list", form(asks({ userResponse: { type: "array", items: text } }))],
    ["another name", form(asks({ address: text }))],
    ["no field", form(asks({}))],
    ["a component that the gate names", form(SOLE, "@cinatra-test/pack-agent:own")],
    ["a component that the schema names", { schema: { ...SOLE, "x-renderer": "@cinatra-test/pack-agent:own" }, xRenderer: "" }],
    ["a drawing hint", form({ ...SOLE, [GATE_DRAWING_HINT]: "card-list" })],
    ["no stored question", null],
  ])("any other question records what it recorded before, named or not: %s", async (_what, question) => {
    const read = await reader();
    // The values, and what main recorded of them. A key `userResponseFieldName` is kept like any other: it can be a field.
    for (const [values, recorded] of [
      [{ userResponse: "Warm." }, { ...STAMP }],
      [{ userResponse: "42" }, null],
      [{ userResponse: '{"a":1}' }, { a: 1 }],
      [{ note: "n", userResponse: "Warm." }, { ...STAMP, note: "n" }],
      [{ approvalNote: "n" }, { ...STAMP, approvalNote: "n" }],
      [{ userResponse: 42 }, { ...STAMP }],
      [{ ...NAMED, userResponse: "Warm." }, { ...STAMP, ...NAMED }],
      [{ ...NAMED, userResponse: "42" }, null],
      [{ ...NAMED, userResponse: '{"a":1}' }, { a: 1 }],
      [{ ...NAMED, note: "n", userResponse: "Warm." }, { ...STAMP, ...NAMED, note: "n" }],
      [{ ...NAMED, approvalNote: "n" }, { ...STAMP, ...NAMED, approvalNote: "n" }],
      [{ ...NAMED, userResponse: 42 }, { ...STAMP, ...NAMED }],
    ] as Array<[Record<string, unknown>, unknown]>) {
      expect(read({ ...STAMP, ...values }, question), JSON.stringify(values)).toEqual(recorded);
    }
  });

  it.each<[string, Record<string, unknown>, Record<string, unknown>, Record<string, unknown> | null]>([
    ["one text named userResponse", { userResponse: text }, { userResponse: "Warm.", ...NAMED }, { userResponse: "Warm." }],
    ["one text of another name", { address: text }, { address: "42", userResponse: "42", userResponseFieldName: "address" }, { address: "42" }],
    ["one text named userResponseFieldName, as the page and the cards send it", { userResponseFieldName: text }, { userResponse: "userResponse", ...NAMED }, { ...STAMP, ...NAMED }],
    // The list of steps writes the field's name over its answer; that answer is lost before this change too.
    ["one text named userResponseFieldName, as the list of steps sends it", { userResponseFieldName: text }, { userResponse: "Warm.", userResponseFieldName: "userResponseFieldName" }, { ...STAMP, userResponseFieldName: "userResponseFieldName" }],
    ["userResponse and userResponseFieldName", { userResponse: text, userResponseFieldName: text }, { userResponse: "Warm.", ...NAMED }, { ...STAMP, ...NAMED }],
    ["userResponseFieldName and another field", { userResponseFieldName: text, note: text }, { ...NAMED, note: "n", userResponse: JSON.stringify({ ...NAMED, note: "n" }) }, { ...NAMED, note: "n" }],
    ["userResponse beside another field", { userResponse: text, note: text }, { userResponse: "Warm.", note: "n" }, { ...STAMP, note: "n" }],
  ])("the stored question decides what is recorded: %s", async (_what, properties, values, recorded) => {
    const read = await reader();
    expect(read({ ...STAMP, ...values }, form(asks(properties)))).toEqual(recorded);
  });

  it.each(["Again", "42", '{"retry":true}'])("a Try again of a choice step stays one, also where the step asks for that text: %s", async (retry) => {
    const read = await reader();
    for (const question of [form(SOLE), form(asks({ note: text })), null]) {
      const recorded = read(requireGivenAnswer(question?.schema, choiceRetryPayload(retry), question?.xRenderer), question);
      expect(recorded).toEqual({ choiceRetryRecord: retry });
      expect(isChoiceRetryRecord(recorded)).toBe(true);
    }
  });

  it("another name on that question is read as before", async () => {
    const read = await reader();
    expect(read({ ...STAMP, userResponse: "Warm.", userResponseFieldName: "other" }, form(SOLE))).toEqual({ ...STAMP, userResponseFieldName: "other" });
    expect(read({ ...STAMP, other: "42", userResponse: "42", userResponseFieldName: "other" }, form(SOLE))).toEqual({ other: "42" });
  });

  it("the server's own {} drops the name only for that question", () => {
    const optional = (schema: unknown, values: Record<string, unknown>) => requireGivenAnswer(schema, values, SCHEMA_FIELD_FALLBACK_RENDERER_ID);
    expect(optional(SOLE, { ...STAMP, ...NAMED })).toEqual({ ...STAMP, userResponse: "{}" });
    expect(optional(SOLE, { ...STAMP, userResponseFieldName: "other" })).toEqual({ ...STAMP, userResponseFieldName: "other", userResponse: "{}" });
    expect(optional(asks({ note: text }), { ...STAMP, ...NAMED })).toEqual({ ...STAMP, ...NAMED, userResponse: "{}" });
  });

  it("that question records what it recorded before: without a name, with files, and without words", async () => {
    const read = await reader();
    const file = { artifactId: "a", representationRevisionId: "r", digest: "sha256:0", mime: "text/plain", originKind: "upload" };
    const packed = wrapUserResponseWithAttachments("42", [file as never]);
    expect(packed.wrapped).toBe(true);
    expect(read({ ...STAMP, userResponse: packed.userResponse, ...NAMED }, form(SOLE))).toEqual(JSON.parse(packed.userResponse));
    for (const userResponse of TEXTS) expect(read({ ...STAMP, userResponse }, form(SOLE))).toEqual(read({ ...STAMP, userResponse }));
    for (const values of [{ ...STAMP }, { ...STAMP, userResponse: " " }, { ...STAMP, userResponse: "[Approved by operator]" }, { ...STAMP, userResponse: "{}" }]) {
      expect(read({ ...values }, form(SOLE))).toEqual(read({ ...values }));
    }
  });

  it("a form that may stay empty is recorded as empty, named or not", async () => {
    const read = await reader();
    for (const values of [{ ...STAMP }, { ...STAMP, userResponse: " " }, { ...STAMP, userResponse: "[Approved by operator]" }]) {
      const sent = requireGivenAnswer(SOLE, { ...values, ...NAMED }, SCHEMA_FIELD_FALLBACK_RENDERER_ID);
      expect((sent as { userResponse?: unknown }).userResponse).toBe("{}");
      expect(read(sent, form(SOLE))).toEqual({});
    }
  });

  it("a typed text that only looks like packed files is that text", async () => {
    const read = await reader();
    for (const userResponse of ['{"text":"a","attachments":[1],"more":2}', '{"text":"a","attachments":[{}]}', '{"text":"a","attachments":[]}']) {
      expect(read({ ...STAMP, userResponse, ...NAMED }, form(SOLE)), userResponse).toEqual({ userResponse });
    }
  });

  it("words that a surface builds itself are not named, and are recorded as before", async () => {
    const read = await reader();
    for (const value of [{ userResponse: "Warm." }, "Warm."]) {
      const { payload } = buildChatGateSubmitPayload({ reviewTaskId: "wayflow-1", value, buffered: {}, pendingAttachments: [] });
      const sent = carryGateAnswer({ reviewTaskId: "wayflow-1", schema: SOLE, payload });
      expect(sent).toBe(payload);
      expect(read(sent, form(SOLE))).toEqual(read(payload));
    }
    const rejected = { approved: false, approvedAt: STAMP.approvedAt, userResponse: "[Rejected by operator]" };
    expect(carryGateAnswer({ reviewTaskId: "wayflow-1", schema: SOLE, payload: rejected })).toBe(rejected);
    expect(read(rejected, form(SOLE))).toEqual({ approved: false, approvedAt: STAMP.approvedAt });
  });

  it("the form's press names the text there, and every other payload stays as it is", () => {
    const send = (schema: unknown, payload: unknown, reviewTaskId = "wayflow-1") => nameTypedText({ reviewTaskId, schema, xRenderer: SCHEMA_FIELD_FALLBACK_RENDERER_ID }, payload);
    // A component that only the gate names keeps its words unnamed.
    expect(nameTypedText({ reviewTaskId: "wayflow-1", schema: SOLE, xRenderer: "@cinatra-test/pack-agent:own" }, { userResponse: "42" })).toEqual({ userResponse: "42" });
    const typed = { ...STAMP, userResponse: "42" };
    expect(send(SOLE, typed)).toEqual({ ...typed, ...NAMED });
    expect(send(SOLE, send(SOLE, typed))).toEqual({ ...typed, ...NAMED });
    for (const [schema, payload, task] of [
      [asks({ userResponse: text, note: text }), typed],
      [asks({ address: text }), typed],
      [asks({ userResponse: { type: "number" } }), typed],
      [SOLE, { ...STAMP, userResponse: "[Approved by operator]" }],
      [SOLE, { ...STAMP, approvalNote: "n" }],
      [SOLE, typed, "setup-1"],
    ] as Array<[unknown, unknown, string?]>) expect(send(schema, payload, task)).toBe(payload);
  });
});

describe("approveReviewTaskInternal uses the reader (cinatra#4244)", () => {
  it("reads the submitted values through readWayflowSubmittedValues", () => {
    const src = readFileSync(join(__dirname, "..", "review-task-actions.ts"), "utf8");
    expect(src).toMatch(/submittedValues\s*=\s*readWayflowSubmittedValues\(\s*values,\s*question\s*\)/);
    expect(src).toMatch(/import \{ readWayflowSubmittedValues, requireGivenAnswer \} from "\.\/hitl-gate-submit";/);
  });

  it("adds no module of its own for the reader or the gate's hold context", () => {
    for (const leaf of ["wayflow-submitted-values.ts", "gate-continue-hold-context.ts"]) {
      expect(existsSync(join(__dirname, "..", leaf)), leaf).toBe(false);
    }
  });
});
