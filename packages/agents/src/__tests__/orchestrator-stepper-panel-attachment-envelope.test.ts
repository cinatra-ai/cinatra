import { describe, it, expect } from "vitest";
import * as payload from "../attachment-envelope-payload";
import { pickLegacyResumeText } from "../attachment-envelope-payload";

// cinatra#7570: a screen hands the files over beside the answer and never puts them into it.
it("this module picks the text of an answer and puts no file into it", () => {
  expect(Object.keys(payload)).toEqual(["pickLegacyResumeText"]);
});

describe("pickLegacyResumeText", () => {
  it("prefers a non-empty userResponse over approvalNote", () => {
    expect(
      pickLegacyResumeText({
        userResponse: '{"foo":1}',
        approvalNote: "do not use me",
      }),
    ).toBe('{"foo":1}');
  });

  it("falls through whitespace-only userResponse to approvalNote", () => {
    expect(
      pickLegacyResumeText({
        userResponse: "   \t\n  ",
        approvalNote: "the real note",
      }),
    ).toBe("the real note");
  });

  it("trims approvalNote on fallback", () => {
    expect(
      pickLegacyResumeText({
        approvalNote: "  legacy resume text  ",
      }),
    ).toBe("legacy resume text");
  });

  it("falls through whitespace-only approvalNote to the [Approved by operator] default", () => {
    expect(
      pickLegacyResumeText({
        userResponse: "",
        approvalNote: "   ",
      }),
    ).toBe("[Approved by operator]");
  });

  it("returns the default when both keys are missing", () => {
    expect(pickLegacyResumeText({})).toBe("[Approved by operator]");
  });

  it("ignores non-string values for either key", () => {
    expect(
      pickLegacyResumeText({
        userResponse: 42,
        approvalNote: { foo: "bar" },
      } as Record<string, unknown>),
    ).toBe("[Approved by operator]");
  });
});
