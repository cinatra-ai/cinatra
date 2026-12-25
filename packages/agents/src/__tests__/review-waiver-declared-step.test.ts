/**
 * cinatra#6436: the declared review step asks the waiver store about each artifact it names, only where the policy lets a
 * waiver count and only on a road that passes a waived step. The store is a double here; its own proofs are in
 * review-waiver.integration.test.ts. The policy and the wrapper are the real ones.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

const { readArtifact, readOrgRule, takeWaiver } = vi.hoisted(() => ({
  readArtifact: vi.fn<() => Promise<Array<{ type: string; deletedAt: Date | null }>>>(),
  readOrgRule: vi.fn<() => Promise<{ bound: "silent" | "required" | "forbidden" }>>(),
  takeWaiver: vi.fn<(question: { artifactId: string }) => Promise<{ waiverId: string } | null>>(),
}));

vi.mock("../db", () => ({
  db: { select: () => ({ from: () => ({ where: () => ({ limit: () => readArtifact() }) }) }) },
}));
vi.mock("../store", () => ({ readAgentTemplateById: async () => ({ packageVersion: "1.0.0", lifecycleConfig: null }) }));
vi.mock("../lifecycle-policy-store", () => ({ resolveOrgPolicyRule: readOrgRule }));
vi.mock("../review-waiver-store", () => ({ takeReviewWaiverInForce: takeWaiver }));

import { decideDeclaredReviewForGate } from "../lifecycle-declared-review-store";

const A = { artifactId: "artifact-a", representationRevisionId: "revision-a" };
const B = { artifactId: "artifact-b", representationRevisionId: "revision-b" };
const REQUEST = { orgId: "org-a", templateId: "template-a", packageVersion: "1.0.0", waivableRunId: "run-a", targets: [A] };

describe("a declared review step under a person's waiver (cinatra#6436)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    readArtifact.mockResolvedValue([{ type: "made-up-note", deletedAt: null }]);
    readOrgRule.mockResolvedValue({ bound: "silent" });
    takeWaiver.mockResolvedValue({ waiverId: "waiver-1" });
  });

  it("passes the step, having asked about this run and this revision", async () => {
    expect(await decideDeclaredReviewForGate(REQUEST)).toMatchObject({ review: false, waived: true });
    expect(takeWaiver.mock.calls).toEqual([[{ orgId: "org-a", runId: "run-a", ...A, artifactType: "made-up-note" }]]);
  });

  it("pins only the artifact no waiver covers", async () => {
    takeWaiver.mockImplementation(async (question) => (question.artifactId === A.artifactId ? { waiverId: "waiver-1" } : null));
    expect(await decideDeclaredReviewForGate({ ...REQUEST, targets: [A, B] })).toMatchObject({ review: true, targets: [B] });
  });

  // red-first-expect: AssertionError
  it("names the artifact a waiver covers beside the one it asks about (cinatra#6846)", async () => {
    takeWaiver.mockImplementation(async (question) => (question.artifactId === B.artifactId ? { waiverId: "waiver-1" } : null));
    expect(await decideDeclaredReviewForGate({ ...REQUEST, targets: [A, B] })).toMatchObject({
      review: true, targets: [A], answerOrder: [{ ...A, waived: false }, { ...B, waived: true }],
    });
  });

  it.each(["required", "forbidden"] as const)("an organization rule (%s) decides alone", async (bound) => {
    readOrgRule.mockResolvedValue({ bound });
    expect(await decideDeclaredReviewForGate(REQUEST)).toMatchObject({ review: bound === "required" });
    expect(takeWaiver).not.toHaveBeenCalled();
  });

  it("on a road that cannot pass a waived step the review is asked and nothing is recorded", async () => {
    expect(await decideDeclaredReviewForGate({ ...REQUEST, waivableRunId: null })).toMatchObject({ review: true, targets: [A] });
    expect(takeWaiver).not.toHaveBeenCalled();
  });

  it("an artifact that is gone is not waived", async () => {
    readArtifact.mockResolvedValue([]);
    expect(await decideDeclaredReviewForGate(REQUEST)).toMatchObject({ review: true });
    expect(takeWaiver).not.toHaveBeenCalled();
  });
});
