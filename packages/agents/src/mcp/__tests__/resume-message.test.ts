// agent_run_resume's message text and submitted values, read from the resume input
// (moved out of handlers.ts under the file-size ratchet). The precedence is the UI
// approve's: userResponse unchanged, else the trimmed approvalNote, else the fallback.
import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { resumeMessageFromInput } from "../resume-message";

describe("resumeMessageFromInput", () => {
  it("sends userResponse unchanged and records the fields it is named for", () => {
    const userResponse = '{"a":1}';
    expect(resumeMessageFromInput({ userResponse, approvalNote: " note ", answeredFields: { a: 1 } })).toEqual({
      resumeText: userResponse,
      trimmedNote: "note",
      submittedValues: { a: 1 },
    });
  });

  it("records a userResponse that names no fields as the text it is", () => {
    for (const userResponse of ["plain text", "[1, 2]", "null", '{ "a": 1 }\n']) {
      expect(resumeMessageFromInput({ userResponse })).toMatchObject({ resumeText: userResponse, submittedValues: { userResponse } });
    }
  });

  it("falls back to the trimmed approvalNote, then to the operator default", () => {
    expect(resumeMessageFromInput({ userResponse: "   ", approvalNote: "  ok  " })).toEqual({ resumeText: "ok", trimmedNote: "ok", submittedValues: null });
    expect(resumeMessageFromInput({ approvalNote: "  " })).toEqual({
      resumeText: "[Approved by operator]",
      trimmedNote: "",
      submittedValues: null,
    });
    expect(resumeMessageFromInput({ userResponse: 42, approvalNote: { note: "x" } })).toEqual({
      resumeText: "[Approved by operator]",
      trimmedNote: "",
      submittedValues: null,
    });
  });

  it("is what agent_run_resume sends", () => {
    const source = readFileSync(path.resolve(__dirname, "../handlers.ts"), "utf8");
    expect(source).toMatch(/= resumeMessageFromInput\(answer\);/);
    expect(source).toContain("{ userResponse, approvalNote, answeredFields }");
    expect(source).not.toMatch(/resumeText = "\[Approved by operator\]"/);
  });
});
