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

describe("carryGateAnswer: the files that wait join the answer", () => {
  it("an answer with its words takes the files and keeps every other key", () => {
    expect(carry({ userResponse: " a b ", kept: 1 })).toEqual({ userResponse: withFiles(" a b ", 1), kept: 1 });
    expect(carry({ userResponse: '{"text":"a"}' })).toEqual({ userResponse: withFiles('{"text":"a"}', 1) });
    expect(carry({ approvalNote: " a b " })).toEqual({ approvalNote: " a b ", userResponse: withFiles("a b", 1) });
  });

  it("an answer that holds files already is not wrapped again and takes each file once", () => {
    expect(carry({ userResponse: withFiles("a b", 1) }, [1, 2])).toEqual({ userResponse: withFiles("a b", 1, 2) });
    expect(carry({ userResponse: withFiles("a b", 1) })).toEqual({ userResponse: withFiles("a b", 1) });
    expect(carry({ userResponse: "a b" }, [1, 1])).toEqual({ userResponse: withFiles("a b", 1) });
  });

  it("a file that words hold twice is held once", () => {
    expect(carry({ userResponse: withFiles("a b", 1, 1) }, [2])).toEqual({ userResponse: withFiles("a b", 1, 2) });
    const twenty = Array.from({ length: 19 }, (_, i) => i + 2);
    expect(carry({ userResponse: withFiles("a b", 1, 1) }, twenty)).toEqual({ userResponse: withFiles("a b", 1, ...twenty) });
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
