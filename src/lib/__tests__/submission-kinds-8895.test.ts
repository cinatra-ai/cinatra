import { describe, expect, it } from "vitest";
import { CREATION_REVIEW_KINDS } from "../../../packages/agents/src/agent-roles";
import { SUBMISSION_KINDS } from "@/lib/submission-kinds";

describe("the kinds of a submission", () => {
  it("are the kinds the creation review knows, so a kind cannot be added to one of them alone", () => {
    expect(SUBMISSION_KINDS.map((k) => k.kind).sort()).toEqual([...CREATION_REVIEW_KINDS].sort());
  });
});
