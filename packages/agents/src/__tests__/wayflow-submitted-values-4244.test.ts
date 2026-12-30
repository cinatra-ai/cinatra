/**
 * cinatra#4244 - what the WayFlow continue road records as the submitted
 * values of a gate answer, while the resume text goes to the flow verbatim.
 *
 * The sender names the answered fields with their values in `answeredFields`
 * (cinatra#8711). The server records those and never reads them out of the
 * text. A text that names no fields is recorded as the text it is.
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

import { wrapUserResponseWithAttachments } from "../wayflow-user-response-envelope";

type Reader = (values: unknown) => Record<string, unknown> | null;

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
  it("records the named fields of a text, whatever the text looks like", async () => {
    const read = await reader();
    for (const text of ["42", '{"tone":"warm"}', "null", "Warm."]) {
      for (const name of ["brandVoice", "userResponse"]) {
        expect(read({ ...STAMP, userResponse: text, answeredFields: { [name]: text } }), text).toEqual({ [name]: text });
      }
    }
    const fields = { approved: false, tags: ["a"], count: 2 };
    expect(read({ ...STAMP, userResponse: JSON.stringify(fields), answeredFields: fields })).toEqual(fields);
    expect(read({ ...STAMP, userResponse: '{"tags":["a"],"count":2}', answeredFields: fields })).toEqual(fields);
  });

  it("records a named answer to a field called __proto__ as an own key", async () => {
    const read = await reader();
    const out = read(JSON.parse('{"userResponse":"warm","answeredFields":{"__proto__":"warm"}}'))!;
    expect(Object.getOwnPropertyDescriptor(out, "__proto__")?.value).toBe("warm");
  });

  it("records the fields of a text that has files packed around it: files are no part of an answer", async () => {
    const read = await reader();
    const ref = { artifactId: "a", representationRevisionId: "r", digest: "sha256:x", mime: "text/plain", originKind: "upload" as const };
    for (const text of ["42", '{"tone":"warm"}']) {
      const { userResponse, wrapped } = wrapUserResponseWithAttachments(text, [ref]);
      expect(wrapped).toBe(true);
      expect(read({ userResponse, answeredFields: { address: text } })).toEqual({ address: text });
    }
  });

  it("records a text that names no fields as the text it is", async () => {
    const read = await reader();
    for (const text of ["plain", "42", '{"tags":["a"]}']) {
      expect(read({ note: "x", ...STAMP, userResponse: text }), text).toEqual({ userResponse: text });
    }
    // Fields that are not what the text says are not believed.
    expect(read({ ...STAMP, userResponse: '{"a":1}', answeredFields: { brandVoice: "other" } })).toEqual({ userResponse: '{"a":1}' });
    // No text: the values themselves.
    expect(read({ ...STAMP })).toEqual({ ...STAMP });
    expect(read(null)).toBeNull();
  });
});

describe("approveReviewTaskInternal uses the reader (cinatra#4244)", () => {
  it("reads the submitted values through readWayflowSubmittedValues", () => {
    const src = readFileSync(join(__dirname, "..", "review-task-actions.ts"), "utf8");
    expect(src).toMatch(/submittedValues\s*=\s*readWayflowSubmittedValues\(\s*values\s*\)/);
    expect(src).toMatch(/import \{ readWayflowSubmittedValues, requireGivenAnswer, withStoredFieldName \} from "\.\/hitl-gate-submit";/);
  });

  it("adds no module of its own for the reader or the gate's hold context", () => {
    for (const leaf of ["wayflow-submitted-values.ts", "gate-continue-hold-context.ts"]) {
      expect(existsSync(join(__dirname, "..", leaf)), leaf).toBe(false);
    }
  });
});
