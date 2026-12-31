// ---------------------------------------------------------------------------
// Agent on-behalf-of (OBO) scope-ceiling chain — carrier types + pure helpers.
//
// An agent run executes on-behalf-of its invoking user but must stay confined
// to the agent's own ANCHORED scope (the install target). The effective reach
// is `invoker live authority ∩ agent anchored scope`; this module owns the
// "anchored scope" operand as a CEILING CHAIN.
//
// A ceiling is a single `{ tier, id }` bound on ONE axis. The owner axis
// (user/team/organization/workspace) and the project axis are INDEPENDENT —
// "team T ∩ project P" has no single narrower value, so the run carries a small
// SET (chain) and a resource must satisfy EVERY applicable ceiling (satisfy-all).
//
// This module is PURE (no I/O, no react/better-auth/tier-restricting imports)
// so it can be the single shared source across the leaf packages, the agents
// store, and the app authz kernel. It lives in `@cinatra-ai/mcp-server` — the
// only cinatra-workspace leaf — and is reached via the dedicated subpath export
// `@cinatra-ai/mcp-server/obo-ceiling` (never through the heavy package facade),
// so a pure-types consumer never pulls the transport runtime.
//
// This wave CARRIES + DERIVES the chain and lands the helper; NO surface
// enforces it yet (that is a later wave). `resourceWithinCeiling` is landed and
// unit-tested here for those future consumers.
// ---------------------------------------------------------------------------

/** The five ceiling axes. Owner axis = user/team/organization/workspace; the
 *  project axis is a refinement, carried independently (never collapsed). */
export type OboCeilingTier =
  | "user"
  | "team"
  | "organization"
  | "workspace"
  | "project";

/** A single bound on one axis. */
export type OboCeiling = {
  tier: OboCeilingTier;
  id: string;
  /**
   * The wider owners that a composition dropped for this narrower one: of the runs
   * above a started run, or of its own agent. A resource inside the element is
   * inside them too, so `resourceWithinCeiling` does not ask them.
   * They bound what the READING rule opens beyond the element
   * (`resourceReadableInCeiling`).
   */
  within?: OboCeiling[];
};

/** The carried set of ceilings. A resource must satisfy ALL applicable members. */
export type OboCeilingChain = OboCeiling[];

const OBO_CEILING_TIERS: ReadonlySet<string> = new Set([
  "user",
  "team",
  "organization",
  "workspace",
  "project",
]);

/** The owners that can be wider than an owner. Only they can stand in its `within`. */
const WIDER_OWNERS: Partial<Record<OboCeilingTier, readonly OboCeilingTier[]>> = {
  user: ["team", "workspace"],
  team: ["workspace"],
};

/** The form that `composeOboCeilingChain` writes: wider owners, none of them with a `within` of its own. */
function isWithin(value: unknown, tier: OboCeilingTier): value is OboCeiling[] {
  const wider = WIDER_OWNERS[tier];
  return (
    wider !== undefined &&
    Array.isArray(value) &&
    value.every((w) => isOboCeiling(w) && w.within === undefined && wider.includes(w.tier))
  );
}

/** Type guard for a single ceiling element (tier in the 5-set, non-empty id, only wider owners in `within`). */
export function isOboCeiling(value: unknown): value is OboCeiling {
  if (typeof value !== "object" || value === null) return false;
  const v = value as { tier?: unknown; id?: unknown; within?: unknown };
  return (
    typeof v.tier === "string" &&
    OBO_CEILING_TIERS.has(v.tier) &&
    typeof v.id === "string" &&
    v.id.length > 0 &&
    (v.within === undefined || isWithin(v.within, v.tier as OboCeilingTier))
  );
}

/** Type guard for a well-formed, NON-EMPTY chain. An empty array is rejected:
 *  every legitimately-derived chain carries at least the org floor, so `[]`
 *  signals corruption and must fail closed at the callers. */
export function isOboCeilingChain(value: unknown): value is OboCeilingChain {
  return Array.isArray(value) && value.length > 0 && value.every(isOboCeiling);
}

/** Parse a persisted JSON-as-text chain defensively. Returns null on any
 *  malformed / empty / non-conforming value (callers fail closed). */
export function parseOboCeilingChain(
  raw: string | null | undefined,
): OboCeilingChain | null {
  if (!raw) return null;
  try {
    const parsed: unknown = JSON.parse(raw);
    return isOboCeilingChain(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

/**
 * Derive the ceiling chain from a run's LOCKED template anchor + its org +
 * (optionally) an explicit project launch. The SINGLE source of truth used
 * both at run-creation (persist-at-dispatch) and at mint (re-derive-and-compare).
 *
 * Rules:
 *  - A concrete owner-axis anchor (user/team/workspace) yields `{ tier, id }`.
 *  - A locked `owner_level='project'` install yields a `{ project, ownerId }`
 *    element (project-axis, per the epic's project-target install carve).
 *  - A known non-org owner tier with a MISSING id is a CORRUPT anchor → return
 *    null (fail closed). We NEVER widen a partial anchor up to the org floor,
 *    which would grant org-wide reach to an agent meant to be user/team-scoped.
 *  - `owner_level='organization'` → `{ organization, ownerId ?? orgId }`.
 *  - A null / unrecognized owner tier is the documented pre-backfill state → no
 *    owner element; the mandatory org floor below covers it (matching the
 *    `normalizeOwnerLevel` read convention). This is NOT the fail-closed case.
 *  - EVERY non-null chain carries a mandatory `{ organization, orgId }` floor
 *    (dedup) so a cross-org resource always fails satisfy-all.
 *  - An explicit project launch (`run.projectId`) appends an independent
 *    `{ project, projectId }` element (dedup).
 *
 * Returns null ONLY for a corrupt partial anchor; the caller persists SQL NULL
 * / declines to mint, so the run fails closed rather than escalating.
 */
export function deriveOboCeilingChain(input: {
  ownerLevel: string | null | undefined;
  ownerId: string | null | undefined;
  orgId: string;
  projectId: string | null | undefined;
}): OboCeilingChain | null {
  const chain: OboCeiling[] = [];
  const lvl = input.ownerLevel;
  const oid = input.ownerId && input.ownerId.length > 0 ? input.ownerId : null;

  if (lvl === "user" || lvl === "team" || lvl === "workspace") {
    if (!oid) return null; // corrupt partial anchor — fail closed, never widen
    chain.push({ tier: lvl, id: oid });
  } else if (lvl === "project") {
    if (!oid) return null; // corrupt project anchor — fail closed
    chain.push({ tier: "project", id: oid });
  } else if (lvl === "organization") {
    chain.push({ tier: "organization", id: oid ?? input.orgId });
  }
  // else: null / unrecognized tier → org floor (below) is the only owner bound.

  // Mandatory org floor on every chain: guarantees cross-org denial at every tier.
  if (!chain.some((c) => c.tier === "organization")) {
    chain.push({ tier: "organization", id: input.orgId });
  }

  // Independent project-axis element from an explicit project launch (dedup).
  if (
    input.projectId &&
    !chain.some((c) => c.tier === "project" && c.id === input.projectId)
  ) {
    chain.push({ tier: "project", id: input.projectId });
  }

  return chain;
}

// ---------------------------------------------------------------------------
// Write-time scope-derived visibility (epic #1883 D10 / #1885 C1).
//
// The SIBLING PROJECTION of `deriveOboCeilingChain`, from the SAME anchor input:
// the ceiling chain confines what a run may SEE; this tuple stamps what its
// outputs are visible AS. One derivation, one anchor source of truth — so an
// agent's outputs never land wider than the agent's own reach.
// ---------------------------------------------------------------------------

/** Row ownership + share-axis tuple derived from a creation-scope anchor. */
export type ScopeDerivedOwnership = {
  ownerLevel: "user" | "team" | "organization" | "workspace";
  ownerId: string;
  visibility: "private" | "team" | "organization" | "public";
  /** Project refinement carried onto the row (from a project anchor). Null for
   *  a non-project anchor — an explicit project LAUNCH refines the row through
   *  the independent project frame, not this owner-axis derivation. */
  projectId: string | null;
};

/** Canonical default share (visibility) per owner level (cinatra#1428): the
 *  owner axis lives in owner_level+owner_id; visibility is the SHARE axis. Kept
 *  in lockstep with the per-owner-level share-default helper in
 *  artifact-creation.ts (cinatra#955 legacy-token ratchet: name it, do not
 *  spell the retired connector-scope identifier). */
const OWNER_LEVEL_VISIBILITY = {
  user: "private",
  team: "team",
  workspace: "public",
} as const;

/**
 * Map a run's LOCKED template anchor (+ org + optional project launch) to the
 * row ownership tuple written at the agent-run write seams (#1885 C1 / D10).
 *
 * Mapping (owner axis + canonical share axis):
 *   user       → user / private
 *   team       → team / team
 *   workspace  → workspace / public          (org-local public)
 *   organization / null-or-unrecognized (documented pre-backfill state)
 *              → organization / organization
 *   project anchor (owner_level='project')
 *              → organization-owned, PRIVATE, project-refined (projectId = anchor id)
 *
 * Returns null ONLY for a corrupt partial anchor — a known non-org owner tier
 * (user/team/workspace/project) with a MISSING id — so the seam fails closed
 * rather than WIDENING a partial anchor to the org floor. This mirrors
 * `deriveOboCeilingChain`'s corrupt-anchor posture exactly (never widen).
 */
export function deriveScopeOwnership(input: {
  ownerLevel: string | null | undefined;
  ownerId: string | null | undefined;
  orgId: string;
  projectId?: string | null;
}): ScopeDerivedOwnership | null {
  const lvl = input.ownerLevel;
  const oid = input.ownerId && input.ownerId.length > 0 ? input.ownerId : null;
  const launchProject =
    input.projectId && input.projectId.length > 0 ? input.projectId : null;

  if (lvl === "user" || lvl === "team" || lvl === "workspace") {
    if (!oid) return null; // corrupt partial anchor — fail closed, never widen
    return {
      ownerLevel: lvl,
      ownerId: oid,
      visibility: OWNER_LEVEL_VISIBILITY[lvl],
      projectId: launchProject,
    };
  }
  if (lvl === "project") {
    if (!oid) return null; // corrupt project anchor — fail closed
    return {
      ownerLevel: "organization",
      ownerId: input.orgId,
      visibility: "private",
      projectId: oid,
    };
  }
  // organization / null / unrecognized (pre-backfill) → org-owned, org-visible.
  return {
    ownerLevel: "organization",
    ownerId: oid ?? input.orgId,
    visibility: "organization",
    projectId: launchProject,
  };
}

/**
 * Reduce a run's carried (composed, verified) OBO ceiling chain back to the
 * scope-derived row ownership tuple, for the objects_save write seam where the
 * anchor is not re-resolved but READ off the actor's `oboCeiling` (present ONLY
 * for `delegation === "agent_run"`; the sole authoritative anchor carrier at
 * that seam). For a top-level run the chain is exactly the template anchor; for
 * a COMPOSED child run the owner axis was already collapsed to the verified-
 * narrowest tier (#1884 C4) — reducing the chain writes at that narrowest tier,
 * which is correct (a wider tier would be denied by the ceiling anyway).
 *
 * The reduction: an owner-axis element (user/team/workspace) is the anchor owner;
 * otherwise a project element is a project anchor; otherwise the org floor is an
 * organization anchor. The chain is well-formed and non-empty (always carries
 * its org floor), so this never returns null.
 */
export function scopeOwnershipFromCeilingChain(
  chain: OboCeilingChain,
  orgId: string,
): ScopeDerivedOwnership {
  const ownerEl = chain.find((c) => OWNER_AXIS_TIERS.has(c.tier));
  const projectEl = chain.find((c) => c.tier === "project");
  if (ownerEl) {
    return deriveScopeOwnership({
      ownerLevel: ownerEl.tier,
      ownerId: ownerEl.id,
      orgId,
      projectId: projectEl?.id ?? null,
    }) as ScopeDerivedOwnership;
  }
  if (projectEl) {
    return deriveScopeOwnership({
      ownerLevel: "project",
      ownerId: projectEl.id,
      orgId,
      projectId: projectEl.id,
    }) as ScopeDerivedOwnership;
  }
  const orgEl = chain.find((c) => c.tier === "organization");
  return deriveScopeOwnership({
    ownerLevel: "organization",
    ownerId: orgEl?.id ?? orgId,
    orgId,
    projectId: null,
  }) as ScopeDerivedOwnership;
}

/**
 * Is the first place at least as narrow as the second? Every element of the
 * second stands in the first, and an element that is bounded by the runs above
 * it (`within`) is bounded there by all of these places too. More is fine: a
 * composed child chain legitimately carries parent elements the mint path cannot
 * re-derive. A missing / empty first place is never contained → fail closed.
 */
export function oboCeilingContains(
  persisted: OboCeilingChain | null | undefined,
  recomputed: OboCeilingChain,
): boolean {
  if (!persisted || persisted.length === 0) return false;
  const same = (a: OboCeiling, b: OboCeiling) => a.tier === b.tier && a.id === b.id;
  return recomputed.every((r) =>
    persisted.some((p) => same(p, r) && (r.within ?? []).every((bound) => (p.within ?? []).some((q) => same(q, bound)))),
  );
}

/**
 * The check before a run acts: does the stored place of the run still hold the
 * place of its own agent, derived afresh? An agent that a narrower run started
 * keeps the narrower place, and its own one stands in `within`; that counts.
 * Whether one run may see another asks `oboCeilingContains`: there a wider place
 * that a run was narrowed from is no way into it.
 */
export function runPlaceHoldsAgent(
  stored: OboCeilingChain | null | undefined,
  agent: OboCeilingChain,
): boolean {
  if (!isOboCeilingChain(stored)) return false;
  const places = stored.flatMap((c) => [c, ...(c.within ?? [])]);
  return agent.every((a) => places.some((c) => c.tier === a.tier && c.id === a.id));
}

/**
 * A place as a set, for a comparison or a digest: order and repeats do not count,
 * the places an element is within do. An element with none says so or says
 * nothing; both give the same.
 */
export function oboCeilingAsSet(chain: OboCeilingChain | null | undefined): string[] {
  const text = ({ tier, id }: OboCeiling) => JSON.stringify([tier, id]);
  const sorted = (texts: string[]) => [...new Set(texts)].sort();
  return sorted((chain ?? []).map((c) => (c.within?.length ? JSON.stringify([c.tier, c.id, sorted(c.within.map(text))]) : text(c))));
}

// ---------------------------------------------------------------------------
// Child-run composition (epic W5 / #1884 C4): a child run dispatched by a parent
// run is bounded by BOTH its own anchored ceiling AND the parent's chain. The
// child's effective ceiling chain = child's own anchor ∪ parent's chain
// (satisfy-all → never wider than the parent). INCOMPARABLE axes (owner-axis vs
// project vs org — different single-valued RESOURCE facets) are carried
// un-collapsed; strict satisfy-all at enforcement handles them. A provably-
// disjoint SAME-axis pair (two distinct ids on one single-valued axis — an org
// floor mismatch, two projects) can never be satisfied by any resource, so it
// PRE-DENIES the dispatch (fail closed with a structured reason; no child run).
//
// OWNER-AXIS CONTAINMENT CONTRACT (#1884 C4).  `user | team | workspace` are NOT
// independent axes — they are TIERS of the ONE owner slot: a resource row carries
// exactly one `(owner_level, owner_id)` pair, evaluated by `resourceWithinCeiling`
// / `buildCeilingClause` as an EXACT tuple. So a composed chain carrying two
// DISTINCT owner tiers (e.g. a team-anchored parent's `team T` folded onto a
// user-anchored child's `user U`) can be satisfied by NO single-owner row — the
// mixed-axis gap this slice closes. The owner axis is a VISIBILITY LATTICE
// (private `user` ⊂ `team` ⊂ `workspace` public — the #1785/core__0033 canonical
// visibility order); the intersection of two owner ceilings on that lattice is
// the NARROWER one, PROVIDED the narrower is genuinely contained in the wider
// (the narrower user is a member of the wider team, etc.).
//
// That containment is a MEMBERSHIP fact the pure composer cannot resolve. Rather
// than silently assume it (which would let a mixed chain be "repaired" into a
// satisfiable one the parent never admitted — a widening), the composer takes the
// verified relation as an EXPLICIT input (`ownerContainments`) supplied by the
// dispatching seam, and collapses the owner axis to the single verified-narrowest
// tier. When the relation is absent or incomplete, the mixed composition FAILS
// CLOSED with a structured `unverified_owner_containment` denial (NOT a silent
// unsatisfiable chain). Today every dispatch seam passes NO containment facts, so
// mixed-owner-tier dispatches fail closed — safe; the anchor-derivation slice
// (#1884 C1) is what resolves live membership and supplies the facts (which is
// why this composition contract must land FIRST). C1 also owns the persisted-
// lineage / snapshot-vs-revocation policy — this pure primitive only collapses
// against the facts it is HANDED, and mint (`runPlaceHoldsAgent`) still re-checks
// the child's own freshly re-derived anchor against the persisted (collapsed)
// chain.
//
// This is the ONE shared compose-at-dispatch primitive; every dispatch site
// resolves the parent chain and calls this — never a per-site re-implementation.
// The child's OWN anchor must be freshly re-derived (`deriveOboCeilingChain`)
// and NEVER copied from the parent — copying a stale parent/source chain as the
// child's own anchor is the recurring-trigger clone-copy trap. Composition only
// ADDS the parent chain on top of the freshly-derived child anchor.
// ---------------------------------------------------------------------------

/** The narrowing owner tiers — the tiers of the SINGLE owner slot (a resource has
 *  exactly one owner_level+owner_id). `organization` is the tenancy FLOOR (checked
 *  on org_id) and `project` is an independent refinement — neither participates in
 *  owner-axis collapse. */
const OWNER_AXIS_TIERS: ReadonlySet<OboCeilingTier> = new Set([
  "user",
  "team",
  "workspace",
]);

/**
 * A VERIFIED owner-axis containment fact supplied by a dispatch seam: `Sat(
 * narrower) ⊆ Sat(wider)` has been proven server-side (e.g. the narrower `user`
 * is a current member of the wider `team`; the narrower user is the invoking
 * principal). The pure composer TRUSTS but never resolves it. Only facts whose
 * BOTH endpoints are present owner-axis elements of the composed chain are honored.
 */
export type OboOwnerContainment = { narrower: OboCeiling; wider: OboCeiling };

/** Reason a composition is provably empty / not admissibly satisfiable. */
export type OboCeilingComposeDenial =
  | { reason: "cross_org"; tier: "organization"; ids: [string, string] }
  | { reason: "disjoint_axis"; tier: OboCeilingTier; ids: [string, string] }
  | { reason: "unverified_owner_containment"; ceilings: [OboCeiling, OboCeiling] };

export type ComposeOboCeilingResult =
  | { ok: true; chain: OboCeilingChain }
  | ({ ok: false } & OboCeilingComposeDenial);

const ceilingKey = (c: OboCeiling): string => `${c.tier} ${c.id}`;

/**
 * Reduce the DISTINCT-tier owner-axis elements of a composed chain to the single
 * verified-narrowest tier, using the supplied containment facts (transitively
 * closed). Precondition: `ownerEls` are pairwise distinct on `(tier)` (same-tier
 * distinct ids are pre-denied as `disjoint_axis` before this runs) and length ≥ 2.
 *
 * Returns the kept (narrowest) element when a single global-minimum exists under
 * the verified `⊆` relation; otherwise a representative INCOMPARABLE pair (two
 * owner ceilings with no verified nesting in either direction) for the fail-closed
 * `unverified_owner_containment` denial.
 */
function reduceOwnerAxis(
  ownerEls: OboCeiling[],
  containments: OboOwnerContainment[],
):
  | { ok: true; kept: OboCeiling }
  | { ok: false; pair: [OboCeiling, OboCeiling] } {
  const nodes = new Set(ownerEls.map(ceilingKey));
  // subsetOf[a] = every node b with a VERIFIED `Sat(a) ⊆ Sat(b)` (reflexive seed).
  const subsetOf = new Map<string, Set<string>>();
  for (const el of ownerEls) subsetOf.set(ceilingKey(el), new Set([ceilingKey(el)]));
  for (const f of containments) {
    const nk = ceilingKey(f.narrower);
    const wk = ceilingKey(f.wider);
    // Only honor facts whose BOTH endpoints are present owner-axis elements.
    if (nodes.has(nk) && nodes.has(wk)) subsetOf.get(nk)!.add(wk);
  }
  // Transitive closure over the present nodes (Floyd–Warshall style).
  for (const k of nodes) {
    for (const i of nodes) {
      if (subsetOf.get(i)!.has(k)) {
        for (const j of subsetOf.get(k)!) subsetOf.get(i)!.add(j);
      }
    }
  }
  // A global-narrowest element is verified-subset of EVERY present owner node.
  for (const el of ownerEls) {
    const reach = subsetOf.get(ceilingKey(el))!;
    let coversAll = true;
    for (const n of nodes) {
      if (!reach.has(n)) {
        coversAll = false;
        break;
      }
    }
    if (coversAll) return { ok: true, kept: el };
  }
  // No global minimum → surface a concrete incomparable pair (neither ⊆ the other).
  for (let i = 0; i < ownerEls.length; i++) {
    for (let j = i + 1; j < ownerEls.length; j++) {
      const a = ownerEls[i];
      const b = ownerEls[j];
      const ab = subsetOf.get(ceilingKey(a))!.has(ceilingKey(b));
      const ba = subsetOf.get(ceilingKey(b))!.has(ceilingKey(a));
      if (!ab && !ba) return { ok: false, pair: [a, b] };
    }
  }
  // Nesting exists but no single global minimum (multiple incomparable minimals).
  return { ok: false, pair: [ownerEls[0], ownerEls[1]] };
}

/** The element, narrowed from these places and from all that they were narrowed from. */
function boundedBy(element: OboCeiling, places: OboCeiling[]): OboCeiling {
  const within = [...(element.within ?? [])];
  for (const place of places.flatMap((p) => [p, ...(p.within ?? [])])) {
    if ([element, ...within].some((known) => ceilingKey(known) === ceilingKey(place))) continue;
    within.push({ tier: place.tier, id: place.id });
  }
  return within.length > 0 ? { ...element, within } : element;
}

/**
 * Compose a child's own derived ceiling chain with its parent run's chain.
 *
 * Rules:
 *  - Union + dedup on `(tier, id)`; the result is the child's own anchor plus
 *    every parent ceiling it does not already carry (satisfy-all → the composed
 *    chain is never wider than the parent, and transitively narrows across
 *    grandchildren because each level unions its parent's already-composed chain).
 *  - Every RESOURCE FACET is single-valued (a row has ONE owner tuple, ONE org,
 *    ONE project). So two DISTINCT ids on the SAME tier can never both be
 *    satisfied → provably disjoint → pre-deny (`cross_org` for the org floor,
 *    `disjoint_axis` for a project pair or a same-owner-tier pair).
 *  - OWNER-AXIS collapse: `user | team | workspace` are tiers of the ONE owner
 *    slot; a chain carrying two DISTINCT owner tiers is satisfiable by no single
 *    row. Under the visibility lattice their intersection is the verified-narrower
 *    tier — collapse to it using `ownerContainments`. With no verified nesting →
 *    fail closed `unverified_owner_containment` (never a silently-unsatisfiable
 *    persisted chain). The kept tier remembers the dropped ones (`within`), over
 *    every level. Single or zero owner-tier elements pass through untouched
 *    (single-axis behavior is byte-stable).
 *  - INCOMPARABLE cross-axis pairs (owner vs project, owner vs org) are DIFFERENT
 *    resource facets → both carried, never collapsed, strict satisfy-all at
 *    enforcement.
 *
 * Both chain inputs must be non-empty, well-formed chains (each already carries
 * its org floor). `ownerContainments` defaults to none. Composition is
 * order-insensitive on membership.
 */
export function composeOboCeilingChain(
  parent: OboCeilingChain,
  child: OboCeilingChain,
  ownerContainments: OboOwnerContainment[] = [],
): ComposeOboCeilingResult {
  // Union + dedup (child first so its freshly-derived anchor leads the chain).
  const merged: OboCeiling[] = [...child];
  for (const p of parent) {
    const same = merged.findIndex((m) => m.tier === p.tier && m.id === p.id);
    if (same === -1) merged.push(p);
    else merged[same] = boundedBy(merged[same]!, p.within ?? []);
  }

  // Any single-valued facet carrying two distinct ids is unsatisfiable. This also
  // catches a SAME owner-tier pair (two distinct users / teams / workspaces) —
  // genuinely disjoint regardless of membership, so it never reaches the collapse.
  const idsByTier = new Map<OboCeilingTier, string>();
  for (const c of merged) {
    const seen = idsByTier.get(c.tier);
    if (seen === undefined) {
      idsByTier.set(c.tier, c.id);
    } else if (seen !== c.id) {
      return c.tier === "organization"
        ? { ok: false, reason: "cross_org", tier: "organization", ids: [seen, c.id] }
        : { ok: false, reason: "disjoint_axis", tier: c.tier, ids: [seen, c.id] };
    }
  }

  // Owner-axis containment collapse: distinct owner tiers → single verified-narrowest.
  const ownerEls = merged.filter((c) => OWNER_AXIS_TIERS.has(c.tier));
  if (ownerEls.length > 1) {
    const reduced = reduceOwnerAxis(ownerEls, ownerContainments);
    if (!reduced.ok) {
      return {
        ok: false,
        reason: "unverified_owner_containment",
        ceilings: reduced.pair,
      };
    }
    const kept = reduced.kept;
    const collapsed = merged.filter(
      (c) => !OWNER_AXIS_TIERS.has(c.tier) || c === kept,
    );
    const bounded = boundedBy(kept, ownerEls.filter((c) => c !== kept));
    return { ok: true, chain: collapsed.map((c) => (c === kept ? bounded : c)) };
  }

  return { ok: true, chain: merged };
}

/**
 * Structured error thrown when a child-run dispatch composes a non-satisfiable
 * ceiling chain: a provably-disjoint same-axis id conflict / cross-org, OR a
 * mixed owner-tier composition with no verified containment relation. Dispatch
 * sites catch this and surface a structured failure (no child run created/
 * enqueued) — the same fail-closed pattern as the executor's `AGENT_CROSS_ORG`
 * outcome. `code` is stable for site-level branching without instanceof coupling
 * across bundles.
 */
export class OboCeilingCompositionError extends Error {
  readonly code = "AGENT_OBO_CEILING_DISJOINT" as const;
  readonly denial: OboCeilingComposeDenial;
  constructor(denial: OboCeilingComposeDenial) {
    super(composeDenialMessage(denial));
    this.name = "OboCeilingCompositionError";
    this.denial = denial;
  }
}

function composeDenialMessage(denial: OboCeilingComposeDenial): string {
  if (denial.reason === "unverified_owner_containment") {
    const [a, b] = denial.ceilings;
    return `child-run OBO ceiling composition mixes owner tiers with no verified containment (${a.tier}:${a.id} vs ${b.tier}:${b.id})`;
  }
  return `child-run OBO ceiling composition is provably disjoint (${denial.reason} on ${denial.tier}: ${denial.ids[0]} vs ${denial.ids[1]})`;
}

/** A resolved resource's ownership facets, compared against a ceiling chain. */
export type CeilingResource = {
  orgId?: string | null;
  /** The resource's owner-axis anchor (4-tier), when it has one. */
  owner?: { tier: "user" | "team" | "organization" | "workspace"; id: string } | null;
  /** The resource's project refinement, when it has one. */
  projectId?: string | null;
};

/**
 * Does a resource fall WITHIN the ceiling chain? Strict satisfy-ALL: the
 * resource must satisfy EVERY member. Incomparable axes (team vs project) are
 * carried, not collapsed, so both must hold. A null / empty chain returns FALSE
 * (never a vacuous allow). No surface calls this yet — it is landed for the
 * enforcement wave.
 */
export function resourceWithinCeiling(
  resource: CeilingResource,
  chain: OboCeilingChain | null | undefined,
): boolean {
  if (!chain || chain.length === 0) return false;
  return chain.every((c) => satisfiesCeiling(resource, c));
}

/** What the READING rule needs beyond the ownership facets. */
export type ReadableResource = CeilingResource & {
  /** The row's share axis. */
  visibility?: string | null;
};

/** The person a run acts for, with the teams of this person. */
export type CeilingReader = { userId?: string | null; teamIds?: readonly string[] | null };

/** The share values that open a row to everybody of its own organization. */
export const ORGANIZATION_OPEN_VISIBILITIES = ["organization", "public"] as const;

/**
 * May a run with this chain READ the resource? The one rule for choosing and
 * for reading an item:
 *
 *   - inside the chain (`resourceWithinCeiling`): yes;
 *   - a team or a person as the owner element is also satisfied by a resource
 *     that is open to the whole organization of the chain;
 *   - a person as the owner element is also satisfied by a resource of a team
 *     of this same person;
 *   - what these two open to a STARTED run must also be readable in each place
 *     the element was narrowed from (`within`), so a started run never reads
 *     beyond its own place what the runs above it do not;
 *   - a workspace, a project and the organization element stay strict, so a
 *     run of a project reads what carries this project, and a run of the
 *     workspace what the workspace owns.
 *
 * This never answers whether the run may CHANGE the resource: every write asks
 * `resourceWithinCeiling`. `src/lib/derived-store-ownership.ts` holds the SQL
 * form of this rule; the lockstep suite there compares the two.
 */
export function resourceReadableInCeiling(
  resource: ReadableResource,
  chain: OboCeilingChain | null | undefined,
  reader: CeilingReader,
): boolean {
  if (!chain || chain.length === 0) return false;
  const openToOrganization =
    (ORGANIZATION_OPEN_VISIBILITIES as readonly (string | null | undefined)[]).includes(resource.visibility) &&
    chain.some((c) => c.tier === "organization" && satisfiesCeiling(resource, c));
  const opened = (c: OboCeiling): boolean => {
    if (c.tier !== "team" && c.tier !== "user") return false;
    if (openToOrganization) return true;
    return (
      c.tier === "user" &&
      reader.userId === c.id &&
      resource.owner?.tier === "team" &&
      (reader.teamIds ?? []).includes(resource.owner.id)
    );
  };
  return chain.every(
    (c) =>
      satisfiesCeiling(resource, c) ||
      (opened(c) && (c.within ?? []).every((place) => satisfiesCeiling(resource, place) || opened(place))),
  );
}

function satisfiesCeiling(r: CeilingResource, c: OboCeiling): boolean {
  if (c.tier === "project") return r.projectId != null && r.projectId === c.id;
  if (c.tier === "organization") return r.orgId != null && r.orgId === c.id;
  // user / team / workspace: the resource must be owned at that exact tier + id.
  return r.owner != null && r.owner.tier === c.tier && r.owner.id === c.id;
}
