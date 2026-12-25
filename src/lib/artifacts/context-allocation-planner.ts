import { createHash } from "node:crypto";
import type { AgentContextSlot } from "@cinatra-ai/extensions/agent-context-slots-reader";
import { compareContextRefs, type ContextCandidate } from "./context-route-support";

// ---------------------------------------------------------------------------
// THE MANIFEST-WIDE CONTEXT ALLOCATION PLANNER (cinatra#2815 S3 part 3).
//
// Before this module the two context routes each decided ONE slot at a time:
// /api/context-resolve resolved the requested slot and pre-selected from it,
// and /api/context-finalize re-resolved that same slot and revalidated the
// submission against it. Two slots of one manifest could therefore be handed
// the SAME artifact twice, and nothing tied what the renderer was shown to
// what the finalize actually wrote.
//
// The planner answers the manifest's question ONCE: given every declared slot
// and the candidates each resolved to, WHICH refs does each slot get. Four
// rules, in this order, and the order is the contract:
//
//   1. THE ASSIGNED LAYER SITS ABOVE AMBIENT. A candidate carrying
//      `layer: "assigned"` was deliberately assigned to a scope; an ambient one
//      was merely discovered by the resolver's visibility walk. Within each
//      layer the order is the shared narrow -> broad one, applied here through
//      the SAME total comparator the resolver sorts with, so the allocation is
//      a function of the data rather than of the order rows arrived in.
//   2. OVERRIDE PICKS THE FIRST IN THE LANDED CHAIN. `resolutionMode:
//      "override"` collapses to a single ref — the first of the merged list,
//      i.e. the narrowest assigned ref, or the narrowest ambient one when the
//      slot has no assigned layer. That is the same chain the slots reader
//      documents (project -> user -> team -> organization -> workspace).
//   3. CROSS-SLOT DEDUPE, WITH minItems BEATING THE DEDUPE. A ref already
//      allocated to an earlier slot is dropped from the later ones, so the run
//      never pays for the same artifact twice — UNLESS dropping it would take
//      that slot below its declared `minItems`, in which case the declaration
//      wins and the ref is kept in both. A slot the author declared as
//      REQUIRED must not be emptied by an optimization.
//   4. maxItems APPLIES AFTER THE MERGE, ASSIGNED-FIRST. The cap trims the
//      TAIL of the merged, deduped list, and because assigned refs lead that
//      list the cap can only ever drop ambient ones first.
//
// A caller may say which refs a slot CAN TAKE (cinatra#7126). One the slot
// cannot take is not in its list and claims nothing, and the next of the chain
// or of the list stands in its place, under the same four rules. That is a
// property of the ref ALONE.
//
// A limit on the refs TOGETHER is a property of the pick, so it takes no ref
// out of the list. A caller that measures a slot's refs is also answered the
// FIRST PICK: what a person is offered as picked from the slot's list. It fits
// the limit, and it holds `minItems` refs wherever that many fit together.
// Where the refs the list would hold under the four rules have no `minItems`
// that fit, smaller refs of the slot take places in the list.
//
// The whole allocation is then content-addressed into a
// `ContextAllocationTokenV1`: resolve returns it, the renderer carries it, and
// finalize recomputes the identical payload and compares. A mismatch is DRIFT
// — the world moved between the gate being drawn and the human answering it —
// and it is a structured conflict, never a silent write of a different set.
//
// PURE: no IO, no database, no `server-only`. The IO half (reading every
// declared slot from the trusted OAS and resolving each) lives in
// `context-route-io.ts`, which is what the two routes call.
// ---------------------------------------------------------------------------

/** The planner's own version. It rides INSIDE the token material, so a change
 *  to any rule above invalidates every outstanding token by construction. */
export const CONTEXT_ALLOCATION_PLANNER_VERSION = "context-allocation-planner-v1";

/** The token's versioned prefix. A token is `<version>.<base64url sha256>`. */
export const CONTEXT_ALLOCATION_TOKEN_VERSION = "ContextAllocationTokenV1";

/** Which layer produced a candidate. `assigned` = deliberately assigned to a
 *  scope; anything else (including an absent field) is ambient discovery. */
export type ContextAllocationLayer = "assigned" | "ambient";

/** A resolved candidate as the planner needs it: the route's candidate plus
 *  the optional layer tag. An untagged candidate is ambient. */
export type PlannerCandidate = ContextCandidate & { layer?: ContextAllocationLayer };

/** One declared slot together with everything it resolved to. */
export type PlannerSlotInput = {
  slot: AgentContextSlot;
  candidates: PlannerCandidate[];
  /**
   * The ASSIGNED layer's own order (cinatra#6458): artifact id -> rank, 0
   * first. The gate derives it from the assignments (narrower scope first,
   * then the stored position). An assigned candidate with a rank sorts by it
   * ahead of the shared comparator, so `maxItems` keeps the assignments a
   * person put first. Absent, the assigned layer sorts by the comparator.
   */
  assignedOrder?: ReadonlyMap<string, number>;
};

/** What one slot was allocated. */
export type ContextSlotAllocation = {
  slotId: string;
  refs: PlannerCandidate[];
  /** For a slot whose refs the caller measures: the refs of `refs`, in its
   *  order, a person is first offered as picked (cinatra#7126). It is no part
   *  of the token: a person may pick any of `refs`. */
  firstPick?: PlannerCandidate[];
};

/** ONE allocation for the whole manifest. */
export type ContextAllocation = {
  plannerVersion: string;
  manifestDigest: string;
  slots: ContextSlotAllocation[];
};

/** The canonical triple key, byte-identical to the one the selection key uses. */
function tripleKey(r: {
  artifactId: string;
  representationRevisionId: string;
  semanticAssertionId: string;
}): string {
  return `${r.artifactId}|${r.representationRevisionId}|${r.semanticAssertionId}`;
}

function isAssigned(c: PlannerCandidate): boolean {
  return c.layer === "assigned";
}

function sha256Base64Url(material: string): string {
  return createHash("sha256").update(material).digest("base64url");
}

/**
 * The digest of the DECLARED manifest shape — slot ids and every field that
 * changes what the planner may allocate. Candidates are deliberately NOT in
 * it: the digest says "this is the manifest the gate was drawn for", while the
 * allocation itself says "and this is what it resolved to". A republished
 * agent whose slot declaration changed therefore drifts even when the world's
 * artifacts did not move at all.
 */
export function computeContextManifestDigest(
  slots: ReadonlyArray<AgentContextSlot>,
): string {
  const material = JSON.stringify(
    slots.map((s) => [
      s.slotId,
      s.resolutionMode,
      s.selectionMode,
      [...s.acceptedArtifactExtensions].sort(),
      typeof s.minItems === "number" ? s.minItems : null,
      typeof s.maxItems === "number" ? s.maxItems : null,
      s.readableOnly === true,
    ]),
  );
  return sha256Base64Url(material);
}

/**
 * What a caller knows about the refs of one slot (cinatra#7126).
 *
 * `takes` answers for a ref alone whether the slot can take it; it is asked once
 * a ref, and only about a ref the slot would hold or has to look at. `pick`
 * measures the refs of a slot a person picks from, where the pick as a whole has
 * a limit.
 */
export type ContextSlotReading = (slot: AgentContextSlot) => {
  takes: (ref: PlannerCandidate) => boolean;
  pick?: {
    sizeOf: (ref: PlannerCandidate) => number;
    maxTotalSize: number;
  };
};

const takesEveryRef: ContextSlotReading = () => ({ takes: () => true });

/**
 * ONE deterministic allocation for the whole manifest.
 *
 * `inputs` arrive in the manifest's DECLARED order, which is also the dedupe
 * precedence order: the earlier a slot is declared, the stronger its claim on a
 * ref two slots could both take. The trusted loader rejects a duplicate slot id
 * before a manifest ever reaches here, so declaration order is total.
 */
export function planContextAllocation(
  inputs: ReadonlyArray<PlannerSlotInput>,
  reading: ContextSlotReading = takesEveryRef,
): ContextAllocation {
  const manifestDigest = computeContextManifestDigest(inputs.map((i) => i.slot));
  const claimed = new Set<string>();
  const slots: ContextSlotAllocation[] = [];

  for (const { slot, candidates, assignedOrder } of inputs) {
    // (1) assigned above ambient. The assigned layer follows its own
    // precedence (`assignedOrder`) first; each layer then falls back to the
    // SHARED narrow-to-broad order. The order is applied here rather than merely inherited from the
    // caller, and `compareContextRefs` is TOTAL, so an override slot's single
    // ref is a function of the data and never of the order two rows happened
    // to arrive in. It is the same comparator the resolver sorts with, so
    // enforcing it changes nothing about a resolver-fed list.
    const merged = [
      ...candidates
        .filter((c) => isAssigned(c))
        .sort((a, b) => {
          const ra = assignedOrder?.get(a.artifactId) ?? Number.MAX_SAFE_INTEGER;
          const rb = assignedOrder?.get(b.artifactId) ?? Number.MAX_SAFE_INTEGER;
          return ra !== rb ? ra - rb : compareContextRefs(a, b);
        }),
      ...candidates.filter((c) => !isAssigned(c)).sort(compareContextRefs),
    ];
    // (2) to (4), each ref asked whether the slot can take it as it would.
    const { takes, pick } = reading(slot);
    const answers = new Map<PlannerCandidate, boolean>();
    const usable = (c: PlannerCandidate): boolean => {
      const answer = answers.get(c) ?? takes(c);
      answers.set(c, answer);
      return answer;
    };
    const isClaimed = (c: PlannerCandidate): boolean => claimed.has(tripleKey(c));
    const minItems = typeof slot.minItems === "number" ? slot.minItems : 0;
    const maxItems = typeof slot.maxItems === "number" ? slot.maxItems : Number.POSITIVE_INFINITY;
    const cap = slot.resolutionMode === "override" ? Math.min(1, maxItems) : maxItems;
    let kept: PlannerCandidate[] = [];
    const takeUpTo = (from: PlannerCandidate[], limit: number): void => {
      for (const c of from) {
        if (kept.length >= limit) return;
        if (usable(c)) kept.push(c);
      }
    };

    if (slot.resolutionMode === "override") {
      // (2) the FIRST of that merged chain the slot can take. (3) One an earlier
      // slot holds ends the chain, unless minItems demands it.
      const held = minItems > 0 ? -1 : merged.findIndex(isClaimed);
      takeUpTo(held < 0 ? merged : merged.slice(0, held), cap);
    } else {
      // (3) cross-slot dedupe, then re-admit only as far as minItems demands.
      // (4) maxItems AFTER the merge — the tail goes, so ambient goes first.
      takeUpTo(merged.filter((c) => !isClaimed(c)), cap);
      takeUpTo(merged.filter(isClaimed), Math.min(minItems, cap));
    }

    let firstPick: PlannerCandidate[] | undefined;
    if (pick) {
      const need = Math.min(minItems, cap);
      const together = (refs: PlannerCandidate[]) => refs.reduce((sum, c) => sum + pick.sizeOf(c), 0);
      const bySize = (refs: PlannerCandidate[]) => [...refs].sort((a, b) => pick.sizeOf(a) - pick.sizeOf(b));
      let picked = new Set(bySize(kept).slice(0, need));
      // What the slot keeps and the pick is filled from.
      let own = kept;
      if (together([...picked]) > pick.maxTotalSize) {
        // What the slot keeps has no `need` that fit together, so every ref it
        // can take is looked at; one an earlier slot holds, only as many as it
        // takes (minItems beats the dedupe).
        const all = merged.filter(usable);
        const free = bySize(all.filter((c) => !isClaimed(c)));
        const held = bySize(all.filter(isClaimed));
        // Where no `need` fit at all: the smallest, and the pick says so by its size.
        let fitting = bySize(all).slice(0, need);
        for (let n = 0; n <= need; n += 1) {
          const refs = [...free.slice(0, need - n), ...held.slice(0, n)];
          if (refs.length === need && together(refs) <= pick.maxTotalSize) {
            fitting = refs;
            break;
          }
        }
        picked = new Set(fitting);
        own = kept.filter((c) => !isClaimed(c));
      }
      // The smallest until `need` is reached, above; then what the slot keeps, in
      // its own order, while it fits.
      let size = together([...picked]);
      for (const c of own) {
        if (picked.size >= cap) break;
        if (picked.has(c) || size + pick.sizeOf(c) > pick.maxTotalSize) continue;
        picked.add(c);
        size += pick.sizeOf(c);
      }
      const rest = own.filter((c) => !picked.has(c));
      kept = [...picked, ...rest.slice(0, cap - picked.size)];
      firstPick = [...picked].sort((a, b) => merged.indexOf(a) - merged.indexOf(b));
    }
    // Re-admitted refs must keep the merged order, not land at the tail.
    kept.sort((a, b) => merged.indexOf(a) - merged.indexOf(b));

    for (const c of kept) claimed.add(tripleKey(c));
    slots.push({ slotId: slot.slotId, refs: kept, ...(firstPick ? { firstPick } : {}) });
  }

  return {
    plannerVersion: CONTEXT_ALLOCATION_PLANNER_VERSION,
    manifestDigest,
    slots,
  };
}

/** The allocation one slot received, or undefined when the manifest has no
 *  such slot. */
export function allocationForSlot(
  allocation: ContextAllocation,
  slotId: string,
): ContextSlotAllocation | undefined {
  return allocation.slots.find((s) => s.slotId === slotId);
}

/**
 * The content-addressed `ContextAllocationTokenV1`.
 *
 * Material = the token version, the planner version, the manifest digest, and
 * the ORDERED slot allocation as structured tuples (never a delimiter-joined
 * string, so the encoding is injective whatever an id contains). SHA-256,
 * base64url, prefixed with the token version so a future V2 is distinguishable
 * on sight rather than by a failed comparison.
 */
export function computeContextAllocationToken(allocation: ContextAllocation): string {
  const material = JSON.stringify({
    v: CONTEXT_ALLOCATION_TOKEN_VERSION,
    plannerVersion: allocation.plannerVersion,
    manifestDigest: allocation.manifestDigest,
    slots: allocation.slots.map((s) => [
      s.slotId,
      s.refs.map((r) => [
        r.artifactId,
        r.representationRevisionId,
        r.semanticAssertionId,
        isAssigned(r) ? "assigned" : "ambient",
      ]),
    ]),
  });
  return `${CONTEXT_ALLOCATION_TOKEN_VERSION}.${sha256Base64Url(material)}`;
}

/** The drift comparison, as a verdict rather than a boolean so the caller can
 *  report WHICH two tokens disagreed without re-deriving them. */
export function compareAllocationTokens(
  expected: string,
  actual: string,
):
  | { ok: true }
  | { ok: false; expected: string; actual: string } {
  return expected === actual ? { ok: true } : { ok: false, expected, actual };
}

/** The structured drift conflict. The routes translate it into their own
 *  stable-code rejection surface; the class carries the two tokens so the
 *  rejection can name them without a second computation. */
export class ContextAllocationDriftError extends Error {
  readonly code = "allocation_drift";
  readonly expectedToken: string;
  readonly actualToken: string;

  constructor(expectedToken: string, actualToken: string) {
    super(
      `context allocation drifted: the gate was drawn for ${expectedToken} ` +
        `and now plans ${actualToken}`,
    );
    this.name = "ContextAllocationDriftError";
    this.expectedToken = expectedToken;
    this.actualToken = actualToken;
  }
}
