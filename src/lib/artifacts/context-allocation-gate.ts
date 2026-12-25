import "server-only";

import {
  readAgentContextSlotsFromOas,
  type AgentContextSlot,
} from "@cinatra-ai/extensions/agent-context-slots-reader";
import {
  effectiveAssignmentScopes,
  resolveAssignmentScopeChain,
  type AssignmentScopeChainInput,
} from "@cinatra-ai/agents/effective-assigned-skills";
import type { ActorContext } from "@/lib/authz/actor-context";
import { readAssignedContextForAgentScope } from "@/lib/agent-assigned-context-store";
import { WORKSPACE_SCOPE_SENTINEL } from "@/lib/assignment-scope";
import { readInstalledOasForPackage, resolveCandidates } from "./context-route-io";
import {
  CONTEXT_ITEM_TOO_LONG_TOGETHER,
  CONTEXT_SLOT_TEXT_MAX_TOTAL_BYTES,
  readContextItemText,
} from "./context-item-text";
import { refTripleKey } from "./context-route-support";
import {
  computeContextAllocationToken,
  computeContextManifestDigest,
  planContextAllocation,
  type ContextAllocation,
  type PlannerCandidate,
  type PlannerSlotInput,
} from "./context-allocation-planner";

// ---------------------------------------------------------------------------
// THE GATE HALF of the manifest-wide planner (cinatra#2815 S3 part 3).
//
// The planner itself is pure; this is the one place that feeds it. It reads
// EVERY slot the trusted package declares — not just the one the callback
// names — resolves each slot's candidates, and plans the whole manifest once.
//
// CACHED PER GATE. One human gate produces several callbacks (a resolve for
// the slot being drawn, then the finalize when the human answers, and in a
// composed workflow one pair per child slot). Re-resolving the entire manifest
// for each of them would multiply the resolver's work by the slot count, so the
// computed allocation is memoized under the gate's identity for a few seconds.
//
// THE MANIFEST DIGEST IS PART OF THE GATE'S IDENTITY. Keyed on the run, the
// package and the project alone, a republished agent whose slot declaration
// changed would be served the PREVIOUS allocation and, worse, the previous
// token: the drift the token exists to catch would be hidden by the very cache
// meant to spare a repeated read. The manifest is therefore read first, on
// every call, and its digest joins the key, so a declaration that moved can
// only ever MISS. Reading the manifest is one read; resolving every slot's
// candidates is what the cache is actually for.
//
// ONE ALLOCATION PER GATE, EVEN UNDER CONCURRENCY. The cache holds the
// in-flight PROMISE, not only the finished value. Two callbacks that miss
// together therefore share one computation and receive the same allocation and
// the same token; storing completed values only let them plan independently
// against a world that moved between their two reads, and answer differently
// for one gate. A computation that rejects is evicted, so a failure is never
// the cached answer.
//
// AND FINALIZE NEVER READS IT. The finalize that lands after the human has
// answered must re-plan against the world as it is THEN: a finalize served a
// cached allocation could not detect a candidate that moved while the human was
// deciding, which is exactly the drift the token exists to catch. It asks with
// `fresh`, which recomputes and then REPLACES the entry, so a later callback in
// the same gate reads the newer world rather than the one finalize just proved
// stale.
// ---------------------------------------------------------------------------

/** How long one gate's allocation is reused. Shorter than any human gate. */
const GATE_CACHE_TTL_MS = 5_000;
/** A hard bound on the cache so a long-lived process cannot grow one entry per
 *  run forever. Oldest-inserted entries are evicted first. */
const GATE_CACHE_MAX_ENTRIES = 200;

export type GateAllocation = {
  allocation: ContextAllocation;
  /** The `ContextAllocationTokenV1` for that allocation. */
  token: string;
  /** Per slot id, the items the plan would hold but that cannot be handed over
   *  as text, each with the sentence that says why (cinatra#7126). Only a slot
   *  that asks a person has them; they are in no `allocation`. */
  unusable: Map<string, UnusableContextItem[]>;
};

export type UnusableContextItem = { ref: PlannerCandidate; reason: string };

type CacheEntry = { expiresAt: number; inFlight: Promise<GateAllocation> };

const gateCache = new Map<string, CacheEntry>();

function gateCacheKey(input: {
  runId: string;
  trustedSlotPackageName: string;
  projectId: string | undefined;
  manifestDigest: string;
}): string {
  return JSON.stringify([
    input.runId,
    input.trustedSlotPackageName,
    input.projectId ?? null,
    input.manifestDigest,
  ]);
}

function readCache(key: string, now: number): Promise<GateAllocation> | null {
  const hit = gateCache.get(key);
  if (!hit) return null;
  if (hit.expiresAt <= now) {
    gateCache.delete(key);
    return null;
  }
  return hit.inFlight;
}

function writeCache(key: string, inFlight: Promise<GateAllocation>, now: number): void {
  // Capacity is only ever spent by a NEW key. Replacing an entry the cache
  // already holds (the `fresh` recompute a finalize asks for) needs none, and
  // evicting for it threw away an unrelated gate's allocation: the next
  // ordinary callback for that gate then started a second computation instead
  // of reading the one already there.
  if (!gateCache.has(key) && gateCache.size >= GATE_CACHE_MAX_ENTRIES) {
    const oldest = gateCache.keys().next();
    if (!oldest.done) gateCache.delete(oldest.value);
  }
  gateCache.set(key, { expiresAt: now + GATE_CACHE_TTL_MS, inFlight });
}

/** Test seam: drop every memoized gate allocation. */
export function __clearContextAllocationGateCache(): void {
  gateCache.clear();
}

/**
 * The context artifacts a person assigned to this agent package, per slot, at
 * every scope this run belongs to (the scope assignment screen's "Context
 * artifacts" pane, stored in `agent_assigned_context`).
 *
 * The scopes are the run's FROZEN snapshot walked by the same chain the
 * assigned skills take (project, user, teams, organization, workspace), so a
 * run reads the assignments of its own scopes and never another scope's.
 * A read that throws fails the planning, like a resolver fault does.
 *
 * Each slot's answer is the assigned artifacts in PRECEDENCE order, as a rank
 * per artifact id (0 = first): the narrower scope first, and inside one scope
 * the stored `position` the screen wrote (the store reads `position`, then
 * `artifact_id`). An artifact assigned at two scopes keeps its narrowest rank.
 * The planner cuts `maxItems` by this rank, so the assignments a person put
 * first are the ones a bounded slot keeps.
 */
async function readAssignedArtifactsBySlot(
  agentPackageName: string,
  assignmentScope: AssignmentScopeChainInput,
): Promise<Map<string, Map<string, number>>> {
  const { snapshot } = resolveAssignmentScopeChain(assignmentScope);
  const bySlot = new Map<string, Map<string, number>>();
  for (const { layer, scopeId } of effectiveAssignmentScopes(snapshot)) {
    const rows = await readAssignedContextForAgentScope(agentPackageName, {
      scopeKind: layer,
      scopeId: layer === "workspace" ? WORKSPACE_SCOPE_SENTINEL : scopeId,
    });
    for (const row of rows) {
      const ranks = bySlot.get(row.slotId) ?? new Map<string, number>();
      if (!ranks.has(row.artifactId)) ranks.set(row.artifactId, ranks.size);
      bySlot.set(row.slotId, ranks);
    }
  }
  return bySlot;
}

/**
 * Plan, and leave out of every slot that ASKS A PERSON the items that cannot be
 * handed over as text (cinatra#7126), so the person picks from what the run can
 * use and is told about the rest. The next item takes the free place. A slot
 * that asks nobody keeps such an item: nobody is there to pick another one, so
 * finalize stops the run with the same sentence.
 *
 * WHAT IS LEFT OUT IS DECIDED ANEW IN EVERY PASS over the whole manifest.
 * Whether an item is too long together depends on what its slot holds, and that
 * depends on what the earlier slots took, so no decision is carried from one
 * pass to the next. Only what was read about an item is: its size, or why it
 * cannot be handed over.
 *
 * A pass takes an item nobody has read yet as if it fitted. Such a pass is not
 * the answer: its items are read and the manifest is planned again. Each further
 * pass reads at least one new item, so the passes end, and the answer is the
 * first pass that was decided on readings alone.
 *
 * The texts are read and not kept: finalize reads the ones it hands over.
 */
async function planWithUsableItems(
  orgId: string | undefined,
  inputs: PlannerSlotInput[],
): Promise<Pick<GateAllocation, "allocation" | "unusable">> {
  // Only the size or the reason is kept; the text itself is let go after the read.
  type Reading = { ok: true; bytes: number } | { ok: false; reason: string };
  const readings = new Map<string, Reading>();
  for (;;) {
    const unread = new Map<string, PlannerCandidate>();
    const unusable = new Map<string, UnusableContextItem[]>();
    const allocation = planContextAllocation(inputs, (slot) => {
      if (slot.selectionMode !== "interactive") return () => true;
      let total = 0;
      return (ref) => {
        const key = refTripleKey(ref);
        const item = readings.get(key);
        if (!item) {
          unread.set(key, ref);
          return true;
        }
        let reason: string;
        if (!item.ok) reason = item.reason;
        else if (total + item.bytes > CONTEXT_SLOT_TEXT_MAX_TOTAL_BYTES) reason = CONTEXT_ITEM_TOO_LONG_TOGETHER;
        else {
          total += item.bytes;
          return true;
        }
        unusable.set(slot.slotId, [...(unusable.get(slot.slotId) ?? []), { ref, reason }]);
        return false;
      };
    });
    if (unread.size === 0) return { allocation, unusable };
    for (const [key, ref] of unread) {
      const item = await readContextItemText({ orgId: orgId ?? "", ref });
      readings.set(key, item.ok ? { ok: true, bytes: item.bytes } : { ok: false, reason: item.reason });
    }
  }
}

/**
 * Plan the WHOLE manifest for one gate and content-address the result.
 *
 * Throws whatever the OAS read or the resolver throws. Both routes fail
 * closed on it, each under its own stable code: resolve refuses the gate
 * with 409 `allocation_planning_failed` (cinatra#4146), and finalize with
 * 409 `allocation_unavailable`.
 *
 * `fresh` skips the memo and recomputes. Finalize asks with it, because a
 * finalize that replayed a cached allocation could never detect the drift the
 * token exists to catch.
 */
export async function planAllocationForGate(
  input: {
    actor: ActorContext;
    runId: string;
    trustedSlotPackageName: string;
    projectId: string | undefined;
    /** The run's frozen assignment scopes (its snapshot and durable
     *  organization): the scopes whose assigned context this run receives. */
    assignmentScope: AssignmentScopeChainInput;
  },
  options: { fresh?: boolean } = {},
): Promise<GateAllocation> {
  // Read the manifest FIRST, on every call: its digest is part of the gate's
  // identity, so a declaration that moved cannot be served from the memo.
  const oas = await readInstalledOasForPackage(input.trustedSlotPackageName);
  // A manifest that declares nothing still plans — to an empty allocation with
  // its own stable token, which is a perfectly good thing to compare.
  const slots = oas ? readAgentContextSlotsFromOas(oas) : [];
  const key = gateCacheKey({ ...input, manifestDigest: computeContextManifestDigest(slots) });
  const now = Date.now();
  if (!options.fresh) {
    const cached = readCache(key, now);
    if (cached) return cached;
  }

  const inFlight = (async (): Promise<GateAllocation> => {
    // A manifest that declares no slot takes no context, assigned or not.
    const assigned =
      slots.length > 0
        ? await readAssignedArtifactsBySlot(input.trustedSlotPackageName, input.assignmentScope)
        : new Map<string, Map<string, number>>();
    const planned: PlannerSlotInput[] = [];
    for (const slot of slots) {
      const assignedOrder = assigned.get(slot.slotId);
      // An override slot's resolver keeps only its narrowest tier, which
      // would drop an artifact a person assigned from a broader one before
      // the planner sees it. The planner applies the override itself, after
      // the assigned layer is placed first, so a slot that carries an
      // assignment hands it the whole pool.
      const resolverSlot: AgentContextSlot =
        assignedOrder && slot.resolutionMode === "override"
          ? { ...slot, resolutionMode: "accumulate" }
          : slot;
      const candidates: PlannerCandidate[] = await resolveCandidates({
        actor: input.actor,
        slot: resolverSlot,
        projectId: input.projectId,
        // THE POOL, NOT THE SLOT'S OWN CUT. Each slot's resolver trims to
        // `maxItems` for the per-slot contract the resolve route serves, and
        // that trim ran BEFORE the manifest-wide dedupe here: the first slot
        // claimed a ref, the second slot's resolver had already discarded
        // everything past its own cap, and the slot ended EMPTY where the full
        // pool would have filled it. The planner applies `maxItems` itself,
        // after the merge and the dedupe, which is the order the rules state.
        applyMaxItems: false,
      });
      // A PROJECT run's resolver reads that project's artifacts only. The
      // screen lets a person assign an artifact bound to no project at the
      // project, organization or workspace scope (`artifactFitsScopeProject`),
      // so for such a run the unbound artifacts are resolved too, through the
      // same resolver and the same actor, and only the ASSIGNED ones join the
      // pool. Ambient discovery for a project run stays what it was.
      if (assignedOrder && input.projectId !== undefined) {
        const unbound = await resolveCandidates({
          actor: input.actor,
          slot: resolverSlot,
          projectId: undefined,
          applyMaxItems: false,
        });
        candidates.push(...unbound.filter((c) => assignedOrder.has(c.artifactId)));
      }
      // THE ASSIGNED LAYER (cinatra#6458). A candidate whose artifact a person
      // assigned to this slot, for a scope this run belongs to, enters the
      // planner as `assigned`, which places it above everything the resolver
      // merely discovered, in the assignment's own precedence. Only a
      // candidate the resolver returned for the run's actor can be tagged: an
      // assignment never adds an artifact that actor cannot read.
      planned.push({
        slot,
        candidates: assignedOrder
          ? candidates.map((c): PlannerCandidate =>
              assignedOrder.has(c.artifactId) ? { ...c, layer: "assigned" } : c,
            )
          : candidates,
        ...(assignedOrder ? { assignedOrder } : {}),
      });
    }
    const { allocation, unusable } = await planWithUsableItems(input.actor.organizationId, planned);
    return { allocation, token: computeContextAllocationToken(allocation), unusable };
  })();

  // Published BEFORE the first await on it, so a concurrent caller shares this
  // computation instead of starting a second one.
  writeCache(key, inFlight, now);
  try {
    return await inFlight;
  } catch (err) {
    // A failure is never the cached answer. Only evict OUR entry: a fresher
    // computation may already have replaced it.
    if (gateCache.get(key)?.inFlight === inFlight) gateCache.delete(key);
    throw err;
  }
}
