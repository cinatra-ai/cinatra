// cinatra#7570: the files that wait for an answer join it in the one function every answer passes through.
// red-first-pin: an answer without files and a Try again are the same payload
import { describe, expect, it } from "vitest";

import { carryGateAnswer, readWayflowSubmittedValues } from "../hitl-gate-submit";
import { choiceRetryPayload } from "../orchestrator-gate-predicate";

const TASK = "wayflow-task-1";
const MARKER = "[Approved by operator]";
const ADDRESS = { type: "object", properties: { userResponse: { type: "string" } } };
const ref = (n: number) => ({
  artifactId: `file-${n}`,
  representationRevisionId: `file-rev-${n}`,
  digest: "sha256:0",
  mime: "text/plain",
  originKind: "upload" as const,
});
const withFiles = (words: string, ...n: number[]) => JSON.stringify({ text: words, attachments: n.map(ref) });
const carry = (payload: unknown, n: number[] = [1], schema: unknown = ADDRESS) =>
  carryGateAnswer({ reviewTaskId: TASK, schema, payload, attachments: n.map(ref) });
/** The answer as it leaves with files: the envelope, and the mark of whose words it holds. */
const filed = (words: "own" | "added", envelope: string, rest: Record<string, unknown> = {}) => ({
  ...rest,
  userResponse: envelope,
  userResponseFiles: { words, envelope },
});

describe("carryGateAnswer: the files that wait join the answer", () => {
  it("an answer with its words takes the files and keeps every other key", () => {
    expect(carry({ userResponse: " a b ", kept: 1 })).toEqual(filed("own", withFiles(" a b ", 1), { kept: 1 }));
    expect(carry({ userResponse: '{"text":"a"}' })).toEqual(filed("own", withFiles('{"text":"a"}', 1)));
    expect(carry({ approvalNote: " a b " })).toEqual(filed("added", withFiles("a b", 1), { approvalNote: " a b " }));
  });

  it("an answer that holds files already is not wrapped again and takes each file once", () => {
    expect(carry(carry({ userResponse: "a b" }), [1, 2])).toEqual(filed("own", withFiles("a b", 1, 2)));
    expect(carry(carry({ userResponse: "a b" }))).toEqual(filed("own", withFiles("a b", 1)));
    expect(carry({ userResponse: "a b" }, [1, 1])).toEqual(filed("own", withFiles("a b", 1)));
  });

  it("a file that words hold twice is held once", () => {
    const held = filed("own", withFiles("a b", 1, 1));
    expect(carry(held, [2])).toEqual(filed("own", withFiles("a b", 1, 2)));
    const twenty = Array.from({ length: 19 }, (_, i) => i + 2);
    expect(carry(held, twenty)).toEqual(filed("own", withFiles("a b", 1, ...twenty)));
  });

  it.each<[string, Record<string, unknown>, Record<string, unknown>]>([
    ["a named text answer", { userResponse: "yes", userResponseFieldName: "decision", decision: "yes" }, { decision: "yes" }],
    ["words that are the values", { userResponse: '{"tone":"warm"}' }, { tone: "warm" }],
    ["plain words beside other values", { userResponse: "a b", kept: 1 }, { kept: 1 }],
    ["a note that reads as JSON", { approvalNote: "42" }, { approvalNote: "42" }],
    ["a note that reads as values", { approvalNote: '{"tone":"warm"}' }, { approvalNote: '{"tone":"warm"}' }],
  ])("the files change nothing of what is recorded: %s", (_what, payload, recorded) => {
    expect(readWayflowSubmittedValues(carry(payload, []))).toEqual(recorded);
    expect(readWayflowSubmittedValues(carry(payload))).toEqual(recorded);
  });

  const FORM = { type: "object", properties: { text: { type: "string" }, attachments: { type: "array" } } };
  const fields = { text: '{"tone":"warm"}', attachments: [ref(7)] };

  it.each<[string, unknown, Record<string, unknown>]>([
    ["words and a note that hold the same text", ADDRESS, { userResponse: '{"tone":"warm"}', approvalNote: '{"tone":"warm"}' }],
    ["declared fields named as an envelope is", FORM, fields],
    ["those fields put into words already", FORM, { userResponse: JSON.stringify(fields), approved: true }],
  ])("the files change nothing of what is recorded for %s", (_what, schema, payload) => {
    const without = readWayflowSubmittedValues(carry(payload, [], schema));
    expect(readWayflowSubmittedValues(carry(payload, [1], schema))).toEqual(without);
    expect(readWayflowSubmittedValues(carry(carry(payload, [1], schema), [1, 2], schema))).toEqual(without);
  });

  it("declared fields named as an envelope is are recorded as fields", () => {
    expect(readWayflowSubmittedValues(carry(fields, [], FORM))).toMatchObject(fields);
    expect(readWayflowSubmittedValues(carry({ userResponse: JSON.stringify(fields) }, [], FORM))).toEqual(fields);
  });

  it("an answer that records nothing else keeps its words and files on record", () => {
    expect(readWayflowSubmittedValues(carry({ userResponse: "a b" }))).toEqual(JSON.parse(withFiles("a b", 1)));
  });

  it.each<[string, unknown, unknown]>([
    ["a field that may stay empty", ADDRESS, { userResponse: "" }],
    ["no payload", { type: "object", properties: { topic: { type: "string" } } }, null],
    ["values the question does not declare", { type: "object", properties: {} }, { picked: "a" }],
    ["a blank value", { type: "string" }, ""],
  ])("an answer without words takes the files beside the approval: %s", (_what, schema, payload) => {
    const sent = carry(payload, [1], schema) as Record<string, unknown>;
    expect(sent?.userResponse).toBe(withFiles(MARKER, 1));
    if (payload && typeof payload === "object") expect(sent).toMatchObject({ ...payload, userResponse: sent.userResponse });
  });

  it("an answer without files and a Try again are the same payload", () => {
    for (const [payload, files] of [
      [{ userResponse: "a b" }, []],
      [{ approvalNote: "a b" }, []],
      [{ picked: "a" }, []],
      [choiceRetryPayload("again"), [1]],
    ] as Array<[Record<string, unknown>, number[]]>) {
      expect(carry(payload, files)).toBe(payload);
    }
  });
});
