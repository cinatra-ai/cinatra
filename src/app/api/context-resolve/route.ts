import "server-only";

import { z } from "zod";
import { NextResponse } from "next/server";
import {
  buildSlotMeta,
  computeRouteSelectedRefs,
  ContextRouteError,
  type ContextCandidate,
} from "@/lib/artifacts/context-route-support";
import {
  deriveContextRouteContext,
  loadTrustedSlot,
  resolveCandidates,
  type DerivedContext,
} from "@/lib/artifacts/context-route-io";
import {
  planAllocationForGate,
  type GateAllocation,
} from "@/lib/artifacts/context-allocation-gate";
import { allocationForSlot } from "@/lib/artifacts/context-allocation-planner";
import { CONTEXT_SELECTION_TOO_LONG, CONTEXT_SLOT_TEXT_MAX_TOTAL_BYTES } from "@/lib/artifacts/context-item-text";
import { withContextItemNames } from "@/lib/artifacts/context-item-names";
import {
  effectiveSelectionMode,
  resolveInheritedContextSelection,
} from "@/lib/artifacts/context-repair-inheritance";
import {
  extractContextRouteLogIds,
  recordContextRouteRejection,
  recordContextRouteSuccess,
} from "@/lib/artifacts/context-route-observability";

// ---------------------------------------------------------------------------
// POST /api/context-resolve
//
// Called by the context-selection-agent subflow's resolve_context ApiNode.
// Derives actor/org/run server-side (reuses the /api/llm-bridge auth pattern),
// loads the slot from the TRUSTED on-disk OAS, resolves eligible candidates,
// and returns { candidates, slotMeta, selectedRefs, selectionMode, resolutionMode }
// — the last two are top-level mirrors of slotMeta required by the context-
// selection-agent OAS (BranchingNode + finalize_* DFE-bind both fields).
// ---------------------------------------------------------------------------

/**
 * cinatra#4264 B1b: whether the run is a Regenerate segment run (a lifecycle
 * repair run whose repair names `regenerate_node_id`). Read from the repair
 * row, never from the run's inputs. A read fault answers true: a run that may
 * be a segment run never gets a screen (fail closed).
 */
async function isRegenerateSegmentContextRun(run: {
  id: string;
  sourceType?: string | null;
}): Promise<boolean> {
  if (run.sourceType !== "lifecycle_repair") return false;
  try {
    const { repairIdFromRunId } = await import("@cinatra-ai/agents/lifecycle-repair-dispatch-store");
    const repairId = repairIdFromRunId(run.id);
    if (!repairId) return false;
    const { readRepair } = await import("@cinatra-ai/agents/lifecycle-repair-store");
    const repair = await readRepair(repairId);
    return typeof repair?.regenerateNodeId === "string" && repair.regenerateNodeId.length > 0;
  } catch {
    return true;
  }
}

const RequestSchema = z.object({
  parentRunId: z.string().min(1),
  parentPackageName: z.string().min(1),
  slotId: z.string().min(1),
  projectId: z.string().optional(),
});

export async function POST(req: Request): Promise<Response> {
  // #1197 observability: identifiers only (ids + stable codes) — never
  // payloads. The a2a context-id header is the legacy trusted run binding.
  const contextId = req.headers.get("x-cinatra-a2a-context-id");
  const raw = await req.json().catch(() => null);
  const parsed = RequestSchema.safeParse(raw);
  if (!parsed.success) {
    const ids = extractContextRouteLogIds(raw);
    recordContextRouteRejection({
      kind: "resolve",
      code: "invalid_body",
      status: 400,
      runId: ids.runId,
      contextId,
      slotId: ids.slotId,
    });
    return NextResponse.json(
      { error: "invalid_body", issues: parsed.error.issues },
      { status: 400 },
    );
  }
  // Tracked outside the try so the rejection line can carry the SERVER-derived
  // run id once derivation has succeeded (falls back to the body id before).
  let ctx: DerivedContext | undefined;
  try {
    ctx = await deriveContextRouteContext(req, parsed.data, "resolve");
    // Load the slot from the VERIFIED owner (the run package, or the composed
    // child that the run package's own OAS binds to this slotId), never the body.
    const slot = await loadTrustedSlot(
      ctx.trustedSlotPackageName,
      parsed.data.slotId,
    );
    const candidates = await resolveCandidates({
      actor: ctx.actor,
      slot,
      projectId: ctx.projectId,
    });
    // cinatra#2815 S3 part (3): the MANIFEST-WIDE allocation this gate is
    // drawn against, content-addressed into a ContextAllocationTokenV1. The
    // renderer carries the token back to /api/context-finalize, which
    // recomputes the same payload and refuses a drifted write.
    //
    // A FAILED PLANNING IS THIS ROUTE'S OWN REFUSAL (cinatra#4146). Finalize
    // REQUIRES the token, so a gate served without one (an OAS that went
    // unreadable, a resolver fault on a sibling slot) could only end in
    // finalize's `allocation_token_required`, a refusal that names the caller
    // for a fault that happened here, while this route counted a success. The
    // failure is answered here instead, under its own stable code, and the
    // catch below logs it with the run and slot ids and counts it as a
    // rejection. The status is finalize's own for the same fault (409
    // `allocation_unavailable`): the allocation cannot be computed against the
    // world as it is, and the same request sent again does not change that.
    let gate: GateAllocation;
    try {
      gate = await planAllocationForGate({
        actor: ctx.actor,
        runId: ctx.run.id,
        trustedSlotPackageName: ctx.trustedSlotPackageName,
        projectId: ctx.projectId,
        assignmentScope: {
          snapshot: ctx.run.assignmentScopeSnapshot,
          durableOrgId: ctx.run.orgId,
        },
      });
    } catch (err) {
      throw new ContextRouteError(
        409,
        "allocation_planning_failed",
        `the manifest-wide allocation for this gate could not be planned: ${
          err instanceof Error ? err.message : String(err)
        }`,
      );
    }
    const allocated = allocationForSlot(gate.allocation, parsed.data.slotId);
    const allocatedRefs = allocated?.refs ?? [];
    const declaredSlotMeta = buildSlotMeta(slot);
    // cinatra#3080 — a slot the producing run ALREADY ANSWERED is not a
    // question for the repair that follows it, where that answer can be read
    // back completely. When this run is a repair whose producing run's answer
    // to this slot the leaf can prove, the slot runs in the flow's own
    // no-person mode with THAT answer as the selection, so nothing human
    // stands between the press and the work. Every other run — and every
    // repair whose producing run's answer the audit cannot prove complete —
    // keeps the slot exactly as the slot declares it. The leaf says which
    // answers it can prove (today: the empty one only).
    const inherited = resolveInheritedContextSelection({
      run: ctx.run,
      slotId: parsed.data.slotId,
      // The run's own TEMPLATE package — the same value finalize writes the
      // audit rows under.
      parentPackageName: ctx.trustedPackageName,
      candidates: allocatedRefs,
      slotMinItems: declaredSlotMeta.minItems,
      // The slot's own declared mode, so an inherited EMPTY answer records the
      // provenance it actually had rather than asserting a person.
      declaredSelectionMode: slot.selectionMode,
    });
    // cinatra#4264 B1b — a Regenerate segment run reruns one step with the
    // answers of the run that produced the reviewed revision (its
    // `parent_run_id`, written by the dispatch drain). No person stands
    // between the press and the work, so a slot whose answer that run cannot
    // prove is a FAILURE of the segment run, never a screen: the run fails
    // and the repair stays open. An ordinary repair keeps the screen.
    if (!inherited && (await isRegenerateSegmentContextRun(ctx.run))) {
      throw new ContextRouteError(
        409,
        "regenerate_context_not_inherited",
        "a Regenerate reruns one step with the answers of the run that produced the revision, and that run's answer to this slot cannot be proven",
      );
    }
    const selectionMode = effectiveSelectionMode(slot.selectionMode, inherited);
    // The gate offers a prefix of the named allocation. The renderer gets
    // that prefix as both candidates and selected refs, and the rest via slotMeta.
    const asks = selectionMode === "interactive";
    const named = (refs: ContextCandidate[]) => (asks ? withContextItemNames(ctx!.actor, refs) : refs);
    const left = asks ? (gate.unusable.get(parsed.data.slotId) ?? []) : [];
    const offer = asks ? gate.offers.get(slot.slotId) : undefined;
    const offered = asks ? named(offer?.candidates ?? []) : candidates;
    const initial = asks ? offered.slice(0, offer?.refs.length ?? 0) : allocatedRefs;
    const more = asks ? offered.slice(initial.length) : [];
    const slotMeta = {
      ...declaredSlotMeta,
      selectionMode,
      ...(asks ? { textRoomBytes: CONTEXT_SLOT_TEXT_MAX_TOTAL_BYTES } : {}),
      ...(offer?.tooLong ? { selectionNote: CONTEXT_SELECTION_TOO_LONG } : {}),
      ...(more.length > 0 ? { moreItems: more } : {}),
      ...(left.length > 0
        ? {
            unusableItems: named(left.map((item) => item.ref)).map((ref, i) => ({
              ...ref,
              description: left[i]!.reason,
            })),
          }
        : {}),
    };
    const selectedRefs = inherited
      ? inherited.refs
      : computeRouteSelectedRefs(offered, slot);
    // The shipped workflow draws `plannedRefs` as picked, and its no-person
    // branch submits them. So an inherited answer is handed over AS the planned
    // set: finalize then checks the submission is exactly that answer. The token
    // is unchanged — the allocation is the world's, never the repair's.
    const plannedRefs = inherited ? inherited.refs : initial;
    // #1197: debug-level lifecycle trace + per-kind ok counter.
    recordContextRouteSuccess({
      kind: "resolve",
      servedBy: ctx.servedBy,
      runId: ctx.run.id,
      contextId,
      slotId: parsed.data.slotId,
    });
    // Top-level `selectionMode` + `resolutionMode` are required by the
    // context-selection-agent OAS: select_mode (BranchingNode) routes on
    // `selectionMode`, and finalize_interactive + finalize_autonomous DFE
    // both fields into their data payloads. They are derived from the trusted
    // slot loaded server-side (slotMeta) and — for a repair inheriting its own
    // producing run's answer — from that stored answer, never from request
    // input. `/api/context-finalize` re-derives the same mode the same way.
    return NextResponse.json({
      candidates: offered,
      slotMeta,
      selectedRefs,
      selectionMode: slotMeta.selectionMode,
      resolutionMode: slotMeta.resolutionMode,
      // cinatra#2815 S3 part 3. `allocationToken` is what finalize compares,
      // and `plannedRefs` is what this slot takes of the one manifest-wide
      // plan. The shipped workflow carries BOTH: the token on each finalize,
      // and the planned set to the renderer and the autonomous submission,
      // because the resolver's pool is not the allocation and a choice taken
      // from outside the allocation is a choice finalize refuses. Both are
      // ALWAYS present: a manifest that could not be planned is refused above
      // (cinatra#4146), never answered with a missing or a guessed value.
      allocationToken: gate.token,
      plannedRefs,
    });
  } catch (err) {
    if (err instanceof ContextRouteError) {
      // #1197: EVERY stable-code rejection is counted + logged (ids only).
      recordContextRouteRejection({
        kind: "resolve",
        code: err.code,
        status: err.status,
        runId: ctx?.run.id ?? parsed.data.parentRunId,
        contextId,
        slotId: parsed.data.slotId,
      });
      return NextResponse.json(
        { error: err.code, message: err.message },
        { status: err.status },
      );
    }
    // #1197: an unexpected crash lands in a stable bucket too, then rethrows.
    recordContextRouteRejection({
      kind: "resolve",
      code: "internal_error",
      status: 500,
      runId: ctx?.run.id ?? parsed.data.parentRunId,
      contextId,
      slotId: parsed.data.slotId,
    });
    throw err;
  }
}
