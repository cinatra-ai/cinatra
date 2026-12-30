/**
 * cinatra#4244 - what the WayFlow continue road records as the submitted
 * values of a gate answer, while the resume text goes to the flow verbatim.
 *
 * The sender names the answered fields with their values beside the values of
 * the answer (cinatra#8711). The server records those when the stored question
 * declares them and the received answer holds them. A text that names no fields
 * is recorded as the text it is.
 *
 * The reader lives in hitl-gate-submit.ts, beside the payload builder that
 * names the fields. A module of its own would add a first-party module to every
 * locked route of the route-graph ratchet.
 *
 * Run:
 *   cd packages/agents && pnpm exec vitest run src/__tests__/wayflow-submitted-values-4244.test.ts
 */
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

import { readGateAnswer } from "../hitl-gate-submit";
import { SCHEMA_FIELD_FALLBACK_RENDERER_ID } from "../agent-builder-ids";
import { wrapUserResponseWithAttachments } from "../wayflow-user-response-envelope";

const STAMP = { approved: true, approvedAt: "2026-11-12T00:00:00.000Z" };
const FILE = { artifactId: "a", representationRevisionId: "r", digest: "sha256:x", mime: "text/plain", originKind: "upload" as const };

/** A stored question with these fields, all of them text unless a type is given. */
const question = (...fields: Array<string | [string, string]>) => ({
  xRenderer: SCHEMA_FIELD_FALLBACK_RENDERER_ID,
  schema: {
    type: "object",
    properties: Object.fromEntries(fields.map((f) => (typeof f === "string" ? [f, { type: "string" }] : [f[0], { type: f[1] }]))),
  },
});
const recorded = (gate: Parameters<typeof readGateAnswer>[0]["gate"], values: unknown, answeredFields?: unknown) =>
  readGateAnswer({ gate, values, answeredFields }).submittedValues;

describe("readGateAnswer: what is recorded (cinatra#4244, cinatra#8711)", () => {
  it("records the named fields of a text, whatever the text looks like", () => {
    for (const text of ["42", '{"tone":"warm"}', "null", "Warm."]) {
      for (const name of ["brandVoice", "userResponse", "answeredFields"]) {
        expect(recorded(question(name), { ...STAMP, userResponse: text }, { [name]: text }), text).toEqual({ [name]: text });
      }
    }
  });

  it("keeps a field of the form named answeredFields apart from the named fields", () => {
    const fields = { answeredFields: "mine", note: "second" };
    const values = { ...fields, ...STAMP, userResponse: JSON.stringify(fields) };
    expect(recorded(question("answeredFields", "note"), values, fields)).toEqual(fields);
    // Unnamed, that field is a value of the answer and names nothing.
    expect(recorded(question("answeredFields", "note"), { ...STAMP, answeredFields: { note: "second" }, userResponse: "ok" })).toEqual({ userResponse: "ok" });
  });

  it("records the named fields in whichever order the text and the values hold them", () => {
    const gate = question("title", ["tags", "array"], ["size", "object"]);
    const named = { title: "T", tags: ["a", "b"], size: { width: 1, height: 2 } };
    const text = '{"size":{"height":2,"width":1},"tags":["a","b"],"title":"T"}';
    expect(recorded(gate, { ...STAMP, userResponse: text }, named)).toEqual(named);
    // The order of a list is part of its value.
    expect(recorded(gate, { ...STAMP, userResponse: '{"tags":["b","a"]}' }, { tags: ["a", "b"] })).toEqual({ userResponse: '{"tags":["b","a"]}' });
  });

  it("records a declared approved as it was named, beside the words", () => {
    const gate = question(["approved", "boolean"], "userResponse", ["count", "number"]);
    const no = { approved: false, userResponse: "Not yet" };
    expect(recorded(gate, { ...STAMP, ...no }, no)).toEqual(no);
    expect(recorded(gate, { ...STAMP, userResponse: '{"count":2,"approved":false}' }, { count: 2, approved: false })).toEqual({ approved: false, count: 2 });
    // Neither the text nor the values hold that value: the stamp of the approval says something else.
    for (const [text, named] of [["Not yet", no], ['{"count":2}', { count: 2, approved: false }]] as const) {
      expect(recorded(gate, { ...STAMP, userResponse: text }, named), text).toEqual({ userResponse: text });
    }
  });

  it("records a named answer to a field called __proto__ as an own key", () => {
    const gate = JSON.parse('{"xRenderer":"","schema":{"type":"object","properties":{"__proto__":{"type":"string"}}}}');
    const out = recorded(gate, { userResponse: "warm" }, JSON.parse('{"__proto__":"warm"}'))!;
    expect(Object.getOwnPropertyDescriptor(out, "__proto__")?.value).toBe("warm");
  });

  it("records the fields of a text that has files packed around it: files are no part of an answer", () => {
    for (const text of ["42", '{"tone":"warm"}']) {
      const { userResponse, wrapped } = wrapUserResponseWithAttachments(text, [FILE]);
      expect(wrapped).toBe(true);
      expect(recorded(question("address"), { userResponse }, { address: text })).toEqual({ address: text });
      expect(recorded(question("address"), { userResponse })).toEqual({ address: text });
    }
  });

  it("reads a text as packed with files only when the whole of it is", () => {
    const whole = wrapUserResponseWithAttachments("yes", [FILE]).userResponse;
    for (const text of ['{"text":"yes","attachments":[', whole.slice(0, -1), `${whole}x`, '{"text":"yes","attachments":[]}', '{"text":"yes","attachments":[null]}', JSON.stringify({ ...JSON.parse(whole), more: 1 })]) {
      expect(recorded(question("address"), { userResponse: text }, { address: "yes" }), text).toEqual({ userResponse: text });
      expect(recorded(question("address"), { userResponse: text }), text).toEqual({ address: text });
    }
  });

  it("records the text as it is when the named fields are not what was answered", () => {
    const gate = question("brandVoice", "note");
    const text = '{"brandVoice":"warm"}';
    // Another value, and a part the text says and the names leave out.
    for (const named of [{ brandVoice: "other" }, { note: "n" }]) {
      expect(recorded(gate, { ...STAMP, userResponse: text }, named), JSON.stringify(named)).toEqual({ userResponse: text });
    }
    // A field the question does not declare, held by the text and by the values.
    const more = { brandVoice: "warm", extra: "x" };
    expect(recorded(gate, { ...STAMP, ...more, userResponse: JSON.stringify(more) }, more)).toEqual({ userResponse: JSON.stringify(more) });
    // A value left in the card is not recorded beside words typed after it.
    expect(recorded(gate, { ...STAMP, note: "old", userResponse: "stop" }, { note: "old" })).toEqual({ userResponse: "stop" });
    // A declared field that was given beside the component's own words is recorded with them.
    expect(recorded(gate, { ...STAMP, note: "n", brandVoice: "warm", userResponse: "warm" }, { note: "n", brandVoice: "warm" })).toEqual({ note: "n", brandVoice: "warm" });
  });

  it("puts named fields without a text into the text the form would send", () => {
    expect(readGateAnswer({ gate: question("address"), values: undefined, answeredFields: { address: "42" } })).toEqual({ values: { userResponse: "42" }, submittedValues: { address: "42" } });
    const two = { userResponse: "u", note: "n" };
    expect(readGateAnswer({ gate: question("userResponse", "note"), values: {}, answeredFields: two })).toEqual({ values: { userResponse: JSON.stringify(two) }, submittedValues: two });
  });

  it("records the text alone when no question can be read", () => {
    for (const named of [{ invented: "yes" }, { slotId: "s" }]) {
      const userResponse = JSON.stringify(named);
      expect(recorded(null, { ...STAMP, ...named, userResponse }, named)).toEqual({ userResponse });
      expect(readGateAnswer({ gate: null, values: undefined, answeredFields: named })).toEqual({ values: { userResponse }, submittedValues: { userResponse } });
    }
  });

  it("records a text that names no fields as the text it is", () => {
    const gate = question("brandVoice", "note");
    for (const text of ["plain", "42", '{"tags":["a"]}']) {
      expect(recorded(gate, { note: "x", ...STAMP, userResponse: text }), text).toEqual({ userResponse: text });
    }
    // No question can be read, and no text: the values themselves.
    expect(recorded(null, { ...STAMP })).toEqual({ ...STAMP });
    expect(recorded(null, null)).toBeNull();
  });
});

describe("the approve core and the resume tool use the one reading (cinatra#8711)", () => {
  it("both through requireAnswerToPausedGate", () => {
    const core = readFileSync(join(__dirname, "..", "review-task-actions.ts"), "utf8");
    expect(core.match(/readGateAnswer\(\{/g)).toHaveLength(1);
    expect(core).toContain("requireAnswerToPausedGate(run.id, reviewTaskId, values, options?.answeredFields)");
    expect(readFileSync(join(__dirname, "..", "mcp", "handlers.ts"), "utf8")).toContain("{ userResponse, approvalNote }, answeredFields)");
  });

  it("adds no module of its own for the reader or the gate's hold context", () => {
    for (const leaf of ["wayflow-submitted-values.ts", "gate-continue-hold-context.ts"]) {
      expect(existsSync(join(__dirname, "..", leaf)), leaf).toBe(false);
    }
  });
});
