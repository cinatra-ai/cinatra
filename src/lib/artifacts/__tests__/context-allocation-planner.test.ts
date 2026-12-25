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

  // red-first-expect: the next ref stands in the place of one the slot cannot take
  it("a ref a slot cannot take claims nothing, and the next one stands in its place under the same rules", () => {
    const chain = [ref("a", "project"), ref("b", "user"), ref("c", "organization")];
    const asked: string[] = [];
    const plan = planContextAllocation(
      [
        { slot: slot({ slotId: "one", resolutionMode: "override" }), candidates: chain },
        { slot: slot({ slotId: "two", minItems: 2, maxItems: 2 }), candidates: chain },
        // The first of this chain it can take is held by an earlier slot, so nothing stands in for it.
        { slot: slot({ slotId: "three", resolutionMode: "override" }), candidates: chain },
      ],
      ({ slotId }) => ({
        takes: (r) => {
          asked.push(`${slotId}:${r.artifactId}`);
          return r.artifactId !== "a";
        },
      }),
    );
    expect(plan.slots.map((s) => s.refs.map((r) => r.artifactId)), "the next ref stands in the place of one the slot cannot take").toEqual([
      ["b"],
      ["b", "c"],
      [],
    ]);
    // Asked only as a slot would take it: the free refs first, then a held one as far as minItems demands.
    expect(asked).toEqual(["one:a", "one:b", "two:a", "two:c", "two:b", "three:a"]);
  });

  describe("a limit on the refs together", () => {
    /** Each ref's size by its id; a pick holds ten at most. */
    const measured = (sizes: Record<string, number>) => () => ({
      takes: () => true,
      pick: { sizeOf: (r: PlannerCandidate) => sizes[r.artifactId]!, maxTotalSize: 10 },
    });
    const orgRefs = (ids: string) => [...ids].map((id) => ref(id, "organization"));
    const read = (plan: ReturnType<typeof planContextAllocation>) =>
      plan.slots.map((s) => [s.refs.map((r) => r.artifactId).join(""), s.firstPick?.map((r) => r.artifactId).join("")]);

    // red-first-expect: the list keeps every ref and the first pick fits
    it("takes no ref out of the list: the first pick is what fits, in the list's order", () => {
      const inputs = [{ slot: slot({ slotId: "one" }), candidates: orgRefs("abcd") }];
      const plan = planContextAllocation(inputs, measured({ a: 6, b: 6, c: 3, d: 1 }));
      expect(read(plan), "the list keeps every ref and the first pick fits").toEqual([["abcd", "acd"]]);
      // The pick is no part of the token: a person may pick any of the list.
      expect(computeContextAllocationToken(plan)).toBe(computeContextAllocationToken(planContextAllocation(inputs)));
    });

    // red-first-expect: the pick holds minItems refs that fit
    it("holds minItems refs: the smallest first, then the list's own order while it fits", () => {
      const sizes = { a: 4, b: 4, c: 4, d: 1, e: 1 };
      const plan = planContextAllocation(
        [{ slot: slot({ slotId: "one", minItems: 4 }), candidates: orgRefs("abcde") }],
        measured(sizes),
      );
      expect(read(plan), "the pick holds minItems refs that fit").toEqual([["abcde", "abde"]]);
    });

    // red-first-expect: smaller refs beyond maxItems take places in the list
    it("lets smaller refs take places in the list where the first maxItems have no minItems that fit", () => {
      const plan = planContextAllocation(
        [{ slot: slot({ slotId: "one", minItems: 3, maxItems: 3 }), candidates: orgRefs("abcde") }],
        measured({ a: 6, b: 6, c: 6, d: 1, e: 1 }),
      );
      expect(read(plan), "smaller refs beyond maxItems take places in the list").toEqual([["ade", "ade"]]);
    });

    // red-first-expect: an earlier slot's ref is taken as far as minItems demands
    it("takes an earlier slot's ref only as far as minItems demands, one that fits", () => {
      const sizes = { a: 1, b: 1, c: 6, d: 6 };
      const plan = planContextAllocation(
        [
          { slot: slot({ slotId: "one" }), candidates: orgRefs("ab") },
          { slot: slot({ slotId: "two", minItems: 2 }), candidates: orgRefs("abcd") },
        ],
        measured(sizes),
      );
      expect(read(plan), "an earlier slot's ref is taken as far as minItems demands").toEqual([
        ["ab", "ab"],
        ["acd", "ac"],
      ]);
    });

    // red-first-expect: the smallest are picked where nothing fits
    it("picks minItems refs even where none fit together, so the refusal names the size", () => {
      const plan = planContextAllocation(
        [{ slot: slot({ slotId: "one", minItems: 2 }), candidates: orgRefs("abc") }],
        measured({ a: 9, b: 8, c: 7 }),
      );
      expect(read(plan), "the smallest are picked where nothing fits").toEqual([["abc", "bc"]]);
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
