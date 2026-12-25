// THE RECORD ADDRESS ON A TARGET'S HEADER (cinatra#3092): the header reads it
// for the revision the gate PINNED, and a header without one stays the header
// it was.

import { beforeEach, describe, expect, it, vi } from "vitest";

process.env.BETTER_AUTH_SECRET ??= "test-secret-for-lifecycle-refs";

const readReviewGate = vi.fn();
vi.mock("@cinatra-ai/agents/artifact-review-gate-store", () => ({
  readReviewGate: (...args: unknown[]) => readReviewGate(...args),
}));
const okArtifact = ({ artifactId }: { artifactId: string }) => ({
  kind: "ok" as const,
  artifact: {
    artifactId,
    title: `Page ${artifactId}`,
    objectType: "@fixture-scope/notice-artifact:notice",
    ownerLevel: "team",
    visibility: "private",
    mime: "application/json",
    updatedAt: "2026-08-31T08:19:26.458Z",
  },
});
vi.mock("@/lib/artifacts/artifact-service", () => ({
  readArtifactForDetail: (input: { artifactId: string }) => okArtifact(input),
  readArtifactForSettledReview: (input: { artifactId: string }) => okArtifact(input),
}));
vi.mock("@/lib/authz/build-actor-context", () => ({ buildActorContextFromPrimitive: () => ({ actor: "actor" }) }));
vi.mock("@/app/artifacts/[id]/review-target-prepare", () => ({
  bindArtifactReviewPorts: () => ({
    revisionMember: () => null,
    revisionMemberHistorical: () => null,
    resolveMount: async () => ({ kind: "floor" }),
  }),
}));
vi.mock("@/lib/owner-display-names", () => ({ readOwnerDisplayName: async () => null }));

const readDeclaredRecordAddress = vi.fn();
vi.mock("@/lib/artifacts/declared-record-address", () => ({
  readDeclaredRecordAddress: (...args: unknown[]) => readDeclaredRecordAddress(...args),
}));

import type { LifecycleCardState } from "@cinatra-ai/agent-ui-protocol/renderable-views";
import { lifecycleTargetHeadersSchema } from "@cinatra-ai/agent-ui-protocol/renderable-views";
import { encodeLifecycleGateRef } from "../lifecycle-card-ref";
import { readReviewTargetHeaders } from "../lifecycle-target-headers";

const REF = encodeLifecycleGateRef({ runId: "run-1", reviewTaskId: "task-1" })!;
const ACTOR = { actor: { kind: "user", id: "usr_1" }, orgId: "org-1", roleHints: [] } as never;
const PENDING: LifecycleCardState = { state: "pending", canDecide: true, canComment: true };
const RECORD = "https://acme.example/wp-admin/post.php?post=42&action=edit";

const pins = (...revisions: string[]) =>
  readReviewGate.mockResolvedValue({
    id: "gate-1",
    runId: "run-1",
    reviewTaskId: "task-1",
    pinnedTargets: revisions.map((representationRevisionId, i) => ({ artifactId: `art-${i}`, representationRevisionId })),
  });
const read = (state: LifecycleCardState) =>
  readReviewTargetHeaders({ viewType: "artifact_review_gate", ref: REF, state, actorCtx: ACTOR });

beforeEach(() => {
  vi.clearAllMocks();
  readDeclaredRecordAddress.mockResolvedValue(null);
});

describe("the record address on a target's header", () => {
  it("is read for each pinned revision and carried on that target's header alone", async () => {
    pins("rev-a", "rev-b");
    readDeclaredRecordAddress.mockImplementation(async (input: { representationRevisionId: string }) =>
      input.representationRevisionId === "rev-a" ? RECORD : null,
    );
    const headers = (await read(PENDING))!;
    // red-first-expect: expected undefined to be 'https://acme.example/wp-admin/post.php?post=42&action=edit'
    expect(headers[0].recordAddress).toBe(RECORD);
    expect("recordAddress" in headers[1]).toBe(false);
    expect(readDeclaredRecordAddress).toHaveBeenNthCalledWith(1, {
      orgId: "org-1",
      objectType: "@fixture-scope/notice-artifact:notice",
      artifactId: "art-0",
      representationRevisionId: "rev-a",
      liveOnly: true,
    });
    expect(lifecycleTargetHeadersSchema.safeParse(headers).success).toBe(true);
  });

  it("is read historically on the settled reading", async () => {
    pins("rev-a");
    await read({ state: "settled", outcome: "approved" });
    // red-first-expect: to be called with arguments
    expect(readDeclaredRecordAddress).toHaveBeenCalledWith(expect.objectContaining({ liveOnly: false }));
  });

  it("is not read for a revision id two pins share", async () => {
    pins("rev-a", "rev-a", "rev-b");
    readDeclaredRecordAddress.mockResolvedValue(RECORD);
    await read(PENDING);
    pins("rev-a", "rev-b");
    await read(PENDING);
    // red-first-expect: to be called 2 times, but got 0 times
    expect(readDeclaredRecordAddress).toHaveBeenCalledTimes(2);
  });

  it("costs the header nothing when its read throws", async () => {
    pins("rev-a");
    readDeclaredRecordAddress.mockRejectedValue(new Error("store down"));
    const headers = (await read(PENDING))!;
    expect(headers).toHaveLength(1);
    expect("recordAddress" in headers[0]).toBe(false);
    // red-first-expect: to be called 1 times, but got 0 times
    expect(readDeclaredRecordAddress).toHaveBeenCalledTimes(1);
  });
});
