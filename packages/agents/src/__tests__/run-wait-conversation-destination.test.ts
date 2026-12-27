import { describe, expect, it } from "vitest";
import { runCardShowsWaitInConversation } from "../run-surface-status";

// red-first-expect: runCardShowsWaitInConversation) is not a function
describe("runCardShowsWaitInConversation", () => {
  it("shows every approval pause even before the step records its moment", () => {
    expect(runCardShowsWaitInConversation({ kind: "status", reason: "pending_approval" })).toBe(true);
  });

  it("leaves resuming a missing optional dependency to the run page", () => {
    expect(runCardShowsWaitInConversation({ kind: "status", reason: "pending_input" })).toBe(false);
  });

  it("shows a recommendation hold", () => {
    expect(runCardShowsWaitInConversation({ kind: "recommendation" })).toBe(true);
  });

  it.each<[string, string | null, boolean, boolean]>([
    ["completed", "review", false, true],
    ["pending_approval", "review", true, true],
    ["pending_approval", "review", false, false],
    ["running", "review", false, false],
    ["completed", "other", false, false],
    ["pending_approval", "other", true, false],
    ["completed", null, false, false],
  ])("policy review on %s with slot %s and park %s", (status, reviewTaskId, parkedOnProducedReview, shown) => {
    expect(runCardShowsWaitInConversation({
      kind: "policyReview",
      runStatus: status,
      reviewTaskId: "review",
      slotReviewTaskId: reviewTaskId,
      parkedOnProducedReview,
    })).toBe(shown);
  });
});
