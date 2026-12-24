/**
 * A PERSON'S REVIEW WAIVER IN THE ONE REVIEW POLICY (cinatra#6436).
 *
 * The caller resolves whether a waiver is in force (packages/agents/src/review-waiver-store.ts); this suite reads what
 * the policy lets it do: skip the review where the organization is silent and nothing leaves the instance, and nothing
 * else.
 */
import { describe, expect, it } from "vitest";

import { planReviewForEvent } from "@/lib/lifecycle/lifecycle-orchestration";
import { evaluatePolicy, type DestinationClass, type LifecycleCheckpoint } from "@/lib/lifecycle/lifecycle-policy";
import * as core from "@/lib/lifecycle/lifecycle-review-core";

const WAIVER = { waiverId: "waiver-1" };
const base = {
  artifactType: "made-up-note",
  destinationClass: "none" as DestinationClass,
  originKind: "agent_produced" as const,
  humanPresent: false,
  orgRule: { bound: "silent" as const },
};
const EXTERNAL: DestinationClass[] = ["external_publish", "visibility_promotion", "pipeline_handoff"];

describe("a waiver in force (cinatra#6436)", () => {
  it("skips the review, and the decision names the waiver as its reason", () => {
    expect(core.decideReviewPolicy(base)).toMatchObject({ fired: true });
    expect(core.decideReviewPolicy({ ...base, waiver: WAIVER })).toMatchObject({ outcome: "skip", fired: false, decidedBy: "waiver" });
  });

  it("an organization rule that requires the review wins", () => {
    expect(core.decideReviewPolicy({ ...base, waiver: WAIVER, orgRule: { bound: "required" } })).toMatchObject({
      outcome: "required",
      fired: true,
      decidedBy: "org-bound",
    });
  });

  it.each(EXTERNAL)("work that leaves the instance (%s) keeps its review", (destinationClass) => {
    expect(core.decideReviewPolicy({ ...base, destinationClass, waiver: WAIVER })).toMatchObject({ fired: true });
  });

  it("a run that asks for the review keeps it", () => {
    expect(core.decideReviewPolicy({ ...base, waiver: WAIVER, elevation: { forceOn: ["review"] } })).toMatchObject({
      fired: true,
      decidedBy: "elevation",
    });
  });

  it("waives the review only, never another moment", () => {
    for (const checkpoint of ["recommendation", "verification"] as LifecycleCheckpoint[]) {
      const input = { ...base, checkpoint, humanPresent: true, changesRequestedOccurred: true };
      expect(evaluatePolicy({ ...input, waiver: WAIVER })).toEqual(evaluatePolicy(input));
    }
  });

  it("is looked for only where the policy lets it count", () => {
    expect(core.reviewCanBeWaived(base)).toBe(true);
    expect(core.reviewCanBeWaived({ ...base, orgRule: { bound: "required" } })).toBe(false);
    expect(core.reviewCanBeWaived({ ...base, orgRule: { bound: "forbidden" } })).toBe(false);
    expect(core.reviewCanBeWaived({ ...base, manifest: { requestedSkips: ["review"] } })).toBe(false);
    expect(core.reviewCanBeWaived({ ...base, originKind: "user_provided" })).toBe(false);
    for (const destinationClass of EXTERNAL) expect(core.reviewCanBeWaived({ ...base, destinationClass })).toBe(false);
  });

  it("a produced artifact under it opens no gate; one that leaves the instance does", () => {
    const event = {
      eventId: "event-1",
      artifactId: "a",
      representationRevisionId: "r",
      originKind: "agent_produced" as const,
      destinationClass: "none" as DestinationClass,
      continuationMode: "async_effects_gated" as const,
    };
    const ctx = { artifactType: "made-up-note", humanPresent: false, orgRule: { bound: "silent" as const }, waiver: WAIVER };
    expect(planReviewForEvent(event, ctx)).toMatchObject({ action: "no-gate", outcome: "skip" });
    expect(planReviewForEvent({ ...event, destinationClass: "external_publish" }, ctx)).toMatchObject({ action: "create-gate" });
  });
});

describe("a declared review step under a waiver (cinatra#6436)", () => {
  const TWO = [
    { artifactId: "a", representationRevisionId: "a1" },
    { artifactId: "b", representationRevisionId: "b1" },
  ];
  const waived = core.decideReviewPolicy({ ...base, waiver: WAIVER });
  const asked = core.decideReviewPolicy(base);
  const forbidden = core.decideReviewPolicy({ ...base, orgRule: { bound: "forbidden" } });
  const manifestSkip = core.decideReviewPolicy({ ...base, manifest: { requestedSkips: ["review"] } });
  const decide = (perTarget: ReturnType<typeof core.decideReviewPolicy>[]) =>
    core.decideDeclaredReview({ binding: core.proveReviewBinding({ kind: "declared-targets", targets: TWO }), perTarget });

  it("passes when every artifact is waived, by the scope or by the organization", () => {
    expect(decide([waived, waived])).toMatchObject({ review: false, waived: true });
    expect(decide([waived, forbidden])).toMatchObject({ review: false, waived: true });
  });

  it("reviews only the artifact without one", () => {
    expect(decide([waived, asked])).toMatchObject({ review: true, targets: [TWO[1]] });
  });

  it("does not pass on an agent's own declared skip", () => {
    expect(decide([waived, manifestSkip])).toMatchObject({ review: false, waived: false });
  });
});
