import { describe, it, expect } from "vitest";
import type { AgentContextSlot } from "@cinatra-ai/extensions/agent-context-slots-reader";
import {
  CONTEXT_ALLOCATION_PLANNER_VERSION,
  CONTEXT_ALLOCATION_TOKEN_VERSION,
  ContextAllocationDriftError,
  allocationForSlot,
  compareAllocationTokens,
  computeContextAllocationToken,
  computeContextManifestDigest,
  planContextAllocation,
  type PlannerCandidate,
} from "../context-allocation-planner";

// ---------------------------------------------------------------------------
// cinatra#2815 S3 part (3): ONE deterministic manifest-wide allocation per
// call, carried by a content-addressed ContextAllocationTokenV1.
// ---------------------------------------------------------------------------

const slot = (over: Partial<AgentContextSlot> & { slotId: string }): AgentContextSlot => ({
  acceptedArtifactExtensions: ["@cinatra-ai/x"],
  selectionMode: "interactive",
  resolutionMode: "accumulate",
  ...over,
});

const ref = (
  id: string,
  sourceScope: PlannerCandidate["sourceScope"],
  layer?: "assigned" | "ambient",
): PlannerCandidate => ({
  artifactId: id,
  representationRevisionId: `${id}-rev`,
  semanticAssertionId: `${id}-sem`,
  extension: "@cinatra-ai/x",
  sourceScope,
  ownerId: `owner-${id}`,
  ...(layer ? { layer } : {}),
});

describe("manifest-wide context allocation planner", () => {
  it("override picks the FIRST ref in the landed chain", () => {
    // The resolver hands candidates narrow -> broad (project < user < team <
    // organization < workspace). Override collapses to the FIRST of that chain.
    const plan = planContextAllocation([
      {
        slot: slot({ slotId: "icp", resolutionMode: "override" }),
        candidates: [
          ref("a", "project"),
          ref("b", "user"),
          ref("c", "organization"),
        ],
      },
    ]);
    expect(allocationForSlot(plan, "icp")?.refs.map((r) => r.artifactId)).toEqual(["a"]);
  });

  it("puts the assigned layer above ambient and applies maxItems AFTER the merge", () => {
    const plan = planContextAllocation([
      {
        slot: slot({ slotId: "voice", maxItems: 2 }),
        candidates: [
          ref("amb1", "project", "ambient"),
          ref("amb2", "user", "ambient"),
          ref("asg1", "organization", "assigned"),
          ref("asg2", "workspace", "assigned"),
        ],
      },
    ]);
    // Assigned first, then the cap trims the ambient tail — never an assigned ref.
    expect(allocationForSlot(plan, "voice")?.refs.map((r) => r.artifactId)).toEqual([
      "asg1",
      "asg2",
    ]);
  });

  it("dedupes a ref across slots, and minItems BEATS the dedupe", () => {
    const shared = ref("shared", "organization");
    const plan = planContextAllocation([
      { slot: slot({ slotId: "first" }), candidates: [shared, ref("only-first", "user")] },
      { slot: slot({ slotId: "second", minItems: 1 }), candidates: [shared] },
      { slot: slot({ slotId: "third" }), candidates: [shared] },
    ]);
    // ORDER UPDATED DELIBERATELY (cinatra#2815 S3 part 3). The planner now
    // applies the shared narrow-to-broad order itself instead of trusting the
    // order its input arrived in, so that two eligible rows on one artifact
    // cannot plan differently on two reads of unchanged data. This fixture
    // hands it an organization ref before a user one, which the resolver never
    // produces; the narrower `only-first` now leads, as the chain says it must.
    expect(allocationForSlot(plan, "first")?.refs.map((r) => r.artifactId)).toEqual([
      "only-first",
      "shared",
    ]);
    // `second` would be emptied by the dedupe, but its minItems of 1 wins.
    expect(allocationForSlot(plan, "second")?.refs.map((r) => r.artifactId)).toEqual([
      "shared",
    ]);
    // `third` declares no minItems, so the dedupe stands.
    expect(allocationForSlot(plan, "third")?.refs).toEqual([]);
  });

  describe("a context assigned to one slot is not another slot's to take", () => {
    const ids = (plan: ReturnType<typeof planContextAllocation>, slotId: string) =>
      allocationForSlot(plan, slotId)?.refs.map((r) => r.artifactId);

    it("an earlier slot leaves it to the slot it is assigned to", () => {
      const plan = planContextAllocation([
        { slot: slot({ slotId: "first" }), candidates: [ref("bound", "project"), ref("free", "user")] },
        { slot: slot({ slotId: "second" }), candidates: [ref("bound", "project", "assigned"), ref("free", "user")] },
      ]);
      expect(ids(plan, "first")).toEqual(["free"]);
      expect(ids(plan, "second")).toEqual(["bound"]);
    });

    it("an earlier override slot takes the next one it finds", () => {
      const plan = planContextAllocation([
        { slot: slot({ slotId: "first", resolutionMode: "override" }), candidates: [ref("bound", "project"), ref("free", "user")] },
        { slot: slot({ slotId: "second" }), candidates: [ref("bound", "project", "assigned")] },
      ]);
      expect(ids(plan, "first")).toEqual(["free"]);
      expect(ids(plan, "second")).toEqual(["bound"]);
    });

    it("assigned to both slots, it reaches both", () => {
      const plan = planContextAllocation([
        { slot: slot({ slotId: "first" }), candidates: [ref("bound", "project", "assigned")] },
        { slot: slot({ slotId: "second" }), candidates: [ref("bound", "project", "assigned")] },
      ]);
      expect(ids(plan, "first")).toEqual(["bound"]);
      expect(ids(plan, "second")).toEqual(["bound"]);
    });

    it("an earlier slot that needs it for its minItems shares it", () => {
      const plan = planContextAllocation([
        { slot: slot({ slotId: "first", minItems: 1 }), candidates: [ref("bound", "project")] },
        { slot: slot({ slotId: "second" }), candidates: [ref("bound", "project", "assigned")] },
      ]);
      expect(ids(plan, "first")).toEqual(["bound"]);
      expect(ids(plan, "second")).toEqual(["bound"]);
    });

    it("one that the slot's own maxItems cuts stays free for the earlier slot", () => {
      const plan = planContextAllocation([
        { slot: slot({ slotId: "first" }), candidates: [ref("a", "project"), ref("b", "project")] },
        {
          slot: slot({ slotId: "second", maxItems: 1 }),
          candidates: [ref("a", "project", "assigned"), ref("b", "project", "assigned")],
          assignedOrder: new Map([["b", 0], ["a", 1]]),
        },
      ]);
      expect(ids(plan, "first")).toEqual(["a"]);
      expect(ids(plan, "second")).toEqual(["b"]);
    });
  });

  it("the token is a versioned, content-addressed pure function of the allocation", () => {
    const inputs = [
      { slot: slot({ slotId: "a" }), candidates: [ref("r1", "user")] },
      { slot: slot({ slotId: "b" }), candidates: [ref("r2", "team")] },
    ];
    const one = computeContextAllocationToken(planContextAllocation(inputs));
    const two = computeContextAllocationToken(planContextAllocation(inputs));
    expect(one).toBe(two);
    expect(one.startsWith(`${CONTEXT_ALLOCATION_TOKEN_VERSION}.`)).toBe(true);
    // base64url alphabet only — no padding, no "+" or "/".
    expect(one.slice(CONTEXT_ALLOCATION_TOKEN_VERSION.length + 1)).toMatch(/^[A-Za-z0-9_-]+$/);
    expect(planContextAllocation(inputs).plannerVersion).toBe(
      CONTEXT_ALLOCATION_PLANNER_VERSION,
    );
    // A different allocation is a different token.
    const other = computeContextAllocationToken(
      planContextAllocation([
        { slot: slot({ slotId: "a" }), candidates: [ref("r9", "user")] },
        { slot: slot({ slotId: "b" }), candidates: [ref("r2", "team")] },
      ]),
    );
    expect(other).not.toBe(one);
  });

  it("changes when the file forms of an entry change, and not with their order (cinatra#7743)", () => {
    const digest = (...entries: AgentContextSlot["acceptedArtifactExtensions"]) =>
      computeContextManifestDigest([slot({ slotId: "a", acceptedArtifactExtensions: entries })]);
    const forms = (...mimeTypes: string[]) => ({ mimeTypes });
    expect(digest("@example/a-artifact", forms("image/png", "application/pdf")))
      .toBe(digest(forms("application/pdf", "image/png"), "@example/a-artifact"));
    const different = [
      digest(forms("application/pdf")),
      digest(forms("image/png")),
      digest({ artifact: "@example/a-artifact", mimeTypes: ["application/pdf"] }),
      digest("@example/a-artifact"),
      digest("@example/a-artifact", forms("application/pdf")),
    ];
    expect(new Set(different).size).toBe(different.length);
  });

  it("the manifest digest covers the declared slot shape, not the candidates", () => {
    const slots = [slot({ slotId: "a", minItems: 1 }), slot({ slotId: "b" })];
    expect(computeContextManifestDigest(slots)).toBe(computeContextManifestDigest(slots));
    expect(computeContextManifestDigest(slots)).not.toBe(
      computeContextManifestDigest([slot({ slotId: "a", minItems: 2 }), slot({ slotId: "b" })]),
    );
  });

  it("allocations are identical at resolve and finalize; drift raises a structured conflict", () => {
    const inputs = [
      { slot: slot({ slotId: "icp", resolutionMode: "override" as const }), candidates: [ref("a", "project")] },
      { slot: slot({ slotId: "voice" }), candidates: [ref("b", "user")] },
    ];
    const atResolve = computeContextAllocationToken(planContextAllocation(inputs));
    const atFinalize = computeContextAllocationToken(planContextAllocation(inputs));
    expect(compareAllocationTokens(atResolve, atFinalize)).toEqual({ ok: true });

    // A candidate disappeared between the gate's resolve and its finalize.
    const drifted = computeContextAllocationToken(
      planContextAllocation([
        { slot: slot({ slotId: "icp", resolutionMode: "override" as const }), candidates: [] },
        { slot: slot({ slotId: "voice" }), candidates: [ref("b", "user")] },
      ]),
    );
    const verdict = compareAllocationTokens(atResolve, drifted);
    expect(verdict.ok).toBe(false);
    expect(() => {
      if (!verdict.ok) throw new ContextAllocationDriftError(atResolve, drifted);
    }).toThrow(ContextAllocationDriftError);
    const err = new ContextAllocationDriftError(atResolve, drifted);
    expect(err.code).toBe("allocation_drift");
    expect(err.expectedToken).toBe(atResolve);
    expect(err.actualToken).toBe(drifted);
  });

  it("an empty manifest plans to an empty, still-tokenizable allocation", () => {
    const plan = planContextAllocation([]);
    expect(plan.slots).toEqual([]);
    expect(typeof computeContextAllocationToken(plan)).toBe("string");
  });
});
