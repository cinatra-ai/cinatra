import "server-only";

import { humanizeFieldName } from "@cinatra-ai/agents/humanize-field-name";
import { z } from "zod";
import { NextResponse } from "next/server";
import {
  parseUserResponseEnvelope,
  revalidateSelectedRefs,
  buildSelectionRows,
  refTripleKey,
  ContextRouteError,
} from "@/lib/artifacts/context-route-support";
import {
  deriveContextRouteContext,
  loadTrustedSlot,
  type DerivedContext,
} from "@/lib/artifacts/context-route-io";
import {
  extractContextRouteLogIds,
  recordContextRouteRejection,
  recordContextRouteSuccess,
} from "@/lib/artifacts/context-route-observability";
import { planAllocationForGate } from "@/lib/artifacts/context-allocation-gate";
import { allocationForSlot } from "@/lib/artifacts/context-allocation-planner";
import {
  effectiveSelectionMode,
  resolveInheritedContextSelection,
} from "@/lib/artifacts/context-repair-inheritance";
import {
  finalizeContextSelectionPinsAtomic,
  MissingRepresentationError,
  SelectionCoherenceError,
} from "@/lib/artifacts/context-selection-finalize";
import { contextItemName } from "@/lib/artifacts/context-item-names";
import {
  CONTEXT_SELECTION_TOO_LONG,
  CONTEXT_SLOT_TEXT_MAX_TOTAL_BYTES,
  CONTEXT_TEXT_IS_MATERIAL,
  readContextItemText,
} from "@/lib/artifacts/context-item-text";
import { ensureArtifactTypesRegistered } from "@/lib/artifacts/ensure-artifact-registry";

/** Who gave this finalize's answer — `buildSelectionRows`' own rule, so the
 *  recorded answer and its audit rows never disagree, an empty answer
 *  included: the inherited provenance for a repair, else the slot's mode. */
function answerSelectedBy(
  selectionMode: "interactive" | "autonomous",
  inherited: { selectedBy: "user" | "agent" | "autonomous" } | null,
): "user" | "agent" | "autonomous" {
  return inherited?.selectedBy ?? (selectionMode === "autonomous" ? "autonomous" : "user");
}

// ---------------------------------------------------------------------------
// POST /api/context-finalize
//
// Called by the context-selection-agent subflow's finalize_context ApiNode.
// Revalidates the submitted selection against the TRUSTED candidate set
// (re-resolved server-side), writes the append-only audit rows idempotently
// (content-addressed selectionKey), and returns the consumer envelope
// { contextSlotBindings: [{ slotId, about, refs }] }, where each ref carries the
// item's own text beside its ids (cinatra#7126): the step that reads the answer
// may be allowed no tool to read the item with. `about` says that the texts are
// material; an answer of nothing has none.
// ---------------------------------------------------------------------------

const RequestSchema = z.object({
  parentRunId: z.string().min(1),
  parentPackageName: z.string().min(1),
  slotId: z.string().min(1),
  projectId: z.string().optional(),
  selectionMode: z.enum(["interactive", "autonomous"]),
  userResponse: z.string(),
  // cinatra#2815 S3 part (3): the ContextAllocationTokenV1 /api/context-resolve
  // returned for THIS gate, carried by the renderer. Optional ON THE WIRE only
  // so a caller that omits it is refused with a reason it can act on rather
  // than a shapeless body error; it is REQUIRED (see the refusal below).
  // An EMPTY string — what a subflow renders when resolve could not plan and
  // returned no token — reads as absent too, so it reaches that same actionable
  // refusal instead of failing here as `invalid_body` (cinatra#3692).
  allocationToken: z.string().optional(),
});

export async function POST(req: Request): Promise<Response> {
  // #1197 observability: identifiers only (ids + stable codes) — never
  // payloads/envelopes. The a2a context-id header is the legacy run binding.
  const contextId = req.headers.get("x-cinatra-a2a-context-id");
  const raw = await req.json().catch(() => null);
  const parsed = RequestSchema.safeParse(raw);
  if (!parsed.success) {
    const ids = extractContextRouteLogIds(raw);
    recordContextRouteRejection({
      kind: "finalize",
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
  const body = parsed.data;
  // Tracked outside the try so the rejection line can carry the SERVER-derived
  // run id once derivation has succeeded (falls back to the body id before).
  let ctx: DerivedContext | undefined;
  try {
    ctx = await deriveContextRouteContext(req, body, "finalize");
    // Load the slot from the VERIFIED owner (the run package, or the composed
    // child that the run package's own OAS binds to this slotId), never the body.
    // Actor + audit-store scoping below stays on the run package (trustedPackageName).
    const slot = await loadTrustedSlot(ctx.trustedSlotPackageName, body.slotId);

    // Parse the selection envelope; reject a slotId / resolutionMode that
    // disagrees with the trusted slot.
    const envelope = parseUserResponseEnvelope(body.userResponse);
    if (envelope.slotId !== body.slotId) {
      throw new ContextRouteError(
        422,
        "slot_mismatch",
        `envelope slotId '${envelope.slotId}' != request slotId '${body.slotId}'`,
      );
    }
    if (envelope.resolutionMode !== slot.resolutionMode) {
      throw new ContextRouteError(
        422,
        "resolution_mode_mismatch",
        `envelope resolutionMode '${envelope.resolutionMode}' != slot '${slot.resolutionMode}'`,
      );
    }

    // cinatra#2815 S3 part (3): THE DRIFT GATE, and the ALLOCATION this
    // finalize is allowed to write.
    //
    // THE TOKEN IS REQUIRED. It was optional while a renderer that had not yet
    // rolled still had to finalize, and that optionality WAS the hole: a caller
    // could skip the whole gate by omitting one field, which is precisely the
    // pre-cutover compatibility this platform does not keep before its first
    // stable release. A finalize with no token is refused, in its own stable
    // code, so an operator reads "this caller is not carrying the token" rather
    // than a shapeless body error.
    if (!body.allocationToken) {
      throw new ContextRouteError(
        422,
        "allocation_token_required",
        "finalize requires the allocationToken /api/context-resolve returned for this gate",
      );
    }

    // Recomputed FRESH, never from the gate memo: the human has answered since
    // the gate was drawn, and an allocation replayed from a cache could not
    // show that the world moved underneath them. A plan that cannot be computed
    // refuses with its own stable code, distinct from the drift itself, so an
    // operator can tell a moved world from a broken read.
    let gate: Awaited<ReturnType<typeof planAllocationForGate>>;
    try {
      gate = await planAllocationForGate(
        {
          actor: ctx.actor,
          runId: ctx.run.id,
          trustedSlotPackageName: ctx.trustedSlotPackageName,
          projectId: ctx.projectId,
          assignmentScope: {
            snapshot: ctx.run.assignmentScopeSnapshot,
            durableOrgId: ctx.run.orgId,
          },
        },
        { fresh: true },
      );
    } catch (err) {
      throw new ContextRouteError(
        409,
        "allocation_unavailable",
        `the manifest-wide allocation could not be recomputed: ${
          err instanceof Error ? err.message : String(err)
        }`,
      );
    }
    if (gate.token !== body.allocationToken) {
      throw new ContextRouteError(
        409,
        "allocation_drift",
        `context allocation drifted: the gate was drawn for ` +
          `${body.allocationToken} and now plans ${gate.token}`,
      );
    }

    // THE SUBMISSION IS VALIDATED AGAINST THE ALLOCATION, NOT THE POOL.
    //
    // This used to re-resolve the slot's candidates and accept any submitted
    // ref that appeared among them. That is a WIDER set than the planner
    // allocated: an override slot resolves several candidates and is allocated
    // exactly one, and a ref the cross-slot dedupe removed is still in the
    // second slot's pool. So a selection the planner never made could be
    // written, with a matching token, because the token proved the allocation
    // and nothing then enforced it.
    //
    // The allocation the token names IS the trusted set. One authority, and the
    // token now means what it says.
    const allocated = allocationForSlot(gate.allocation, body.slotId);
    if (!allocated) {
      throw new ContextRouteError(
        422,
        "slot_not_allocated",
        `slot '${body.slotId}' received no allocation in the manifest this gate planned`,
      );
    }

    // Trusted modes come from the SLOT, not the body/envelope — except that a
    // repair inheriting its own producing run's answered screen runs the slot
    // in the flow's no-person mode (cinatra#3080). `/api/context-resolve`
    // derives that mode from the SAME server-read facts through the SAME
    // helper, so the value the flow carried here is checked against it exactly
    // as the declared mode always was: a body claiming `autonomous` for an
    // ordinary interactive slot is still refused, because nothing a caller can
    // say makes this run a repair with a stored answer. The check reads the
    // ALLOCATION above (whether an inherited answer is still inside it), so it
    // stands here, after the allocation, rather than first.
    const inherited = resolveInheritedContextSelection({
      run: ctx.run,
      slotId: body.slotId,
      // Same scoping as `/api/context-resolve`, and the same value the audit
      // rows below are written under.
      parentPackageName: ctx.trustedPackageName,
      candidates: allocated.refs,
      slotMinItems: typeof slot.minItems === "number" ? slot.minItems : 0,
      // The slot's own declared mode, so an inherited EMPTY answer records the
      // provenance it actually had rather than asserting a person.
      declaredSelectionMode: slot.selectionMode,
    });
    const selectionMode = effectiveSelectionMode(slot.selectionMode, inherited);
    if (body.selectionMode !== selectionMode) {
      throw new ContextRouteError(
        422,
        "selection_mode_mismatch",
        `body selectionMode '${body.selectionMode}' != slot '${selectionMode}'`,
      );
    }

    const trusted = revalidateSelectedRefs({
      submitted: envelope.selectedRefs,
      candidates: allocated.refs,
      slot,
    });

    // AN INHERITED SELECTION IS THE INHERITED SELECTION. The child flow's
    // autonomous node builds its envelope out of the very `plannedRefs` the
    // resolve returned, so on the honest road these are equal by construction.
    // Checking it is what stops the `autonomous` branch from being steerable:
    // without this, anything able to reach the route with the repair run's
    // binding could submit ANY other member of the allocation and have it
    // written as the repair's context under the producing run's provenance.
    // The inherited answer is its refs AND their order as the producing run
    // recorded them, so the comparison is POSITION BY POSITION: the submitted
    // triples in the order submitted (each one already validated above, none
    // deduplicated) against the recorded refs in the recorded order. A
    // reordered, shortened, lengthened or repeated list is not that answer.
    if (inherited) {
      const submittedKeys = envelope.selectedRefs.map((ref) => refTripleKey(ref));
      const inheritedKeys = inherited.refs.map((ref) => refTripleKey(ref));
      if (
        submittedKeys.length !== inheritedKeys.length ||
        submittedKeys.some((key, i) => key !== inheritedKeys[i])
      ) {
        throw new ContextRouteError(
          422,
          "inherited_selection_mismatch",
          `the ${submittedKeys.length} submitted refs are not the ${inheritedKeys.length} the producing run answered, in its order`,
        );
      }
    }

    // cinatra#7126 — THE TEXT OF EACH ITEM, at the revision that was picked, read
    // BEFORE anything is written: an item that cannot be handed over whole stops
    // the run here, with its name and the reason. A slot that asked a person
    // never offered such an item, so this is the answer of a run in which nobody
    // was asked. Items that are too long TOGETHER stop the run here too, whoever
    // picked them: the limit holds for the pick.
    const withText: Array<(typeof trusted)[number] & { text: string }> = [];
    let textBytes = 0;
    for (const ref of trusted) {
      const item = await readContextItemText({ orgId: ctx.run.orgId!, ref });
      if (!item.ok) {
        throw new ContextRouteError(
          422,
          "context_item_not_usable",
          `The run stopped at the context item "${contextItemName(ctx.actor, ref)}". ${item.reason}`,
        );
      }
      textBytes += item.bytes;
      if (textBytes > CONTEXT_SLOT_TEXT_MAX_TOTAL_BYTES) {
        throw new ContextRouteError(
          422,
          "context_selection_too_long",
          `The run stopped at the context step "${humanizeFieldName(body.slotId)}". ${CONTEXT_SELECTION_TOO_LONG}`,
        );
      }
      withText.push({ ...ref, text: item.text });
    }

    // cinatra#1430 finalization: ONE ATOMIC GC-serialized transaction across
    // ALL selected refs = coherence re-validation + the append-only
    // run_context_selections audit rows + REAL artifact_refs retention pins
    // (referrer = this agent run). All-or-nothing: the append-only audit
    // cannot be compensated after a partial commit, so any incoherent ref
    // aborts the whole selection. Idempotent: each ref's deterministic
    // selection id and the pin's natural key make an exact replay a no-op;
    // the replay's answer row records the same answer once more.
    const rows = buildSelectionRows({
      orgId: ctx.run.orgId!,
      parentRunId: ctx.run.id,
      parentPackageName: ctx.trustedPackageName,
      slotId: body.slotId,
      selectionMode,
      trusted,
      // An inherited pick ran with no person in THIS run, but SOMEONE made it
      // on the producing run — so the audit row repeats VERBATIM what that
      // run's own row said about who chose. A person's pick stays a person's;
      // a resolver's pick is never promoted to a person's.
      ...(inherited ? { selectedBy: inherited.selectedBy } : {}),
    });
    // epic #1785 wave A4: warm the object-type registry before finalize. The
    // finalizer is a sync store-leaf (it cannot import the heavy registrar), so
    // its coherence gate reads the in-process artifact-type set as-is; warming
    // HERE guarantees a NON-CLAIMED pack-typed selection is admitted even on a
    // cold process that never ran a resolve first.
    ensureArtifactTypesRegistered();
    let wroteAny = false;
    try {
      const results = finalizeContextSelectionPinsAtomic(
        rows.map((row) => ({
          selection: row,
          referrerKind: "agent_run" as const,
          referrerId: ctx!.run.id,
          createdBy: ctx!.run.runBy ?? null,
        })),
        // THE WHOLE ANSWER (cinatra#3080): the same transaction appends ONE
        // row holding exactly these refs, in order — none for an answer of
        // nothing — so a later repair of this run reads what this run answered
        // rather than the set of everything it ever picked. Who chose is the
        // very value every audit row above carries.
        {
          orgId: ctx.run.orgId!,
          parentRunId: ctx.run.id,
          parentPackageName: ctx.trustedPackageName,
          slotId: body.slotId,
          selectionMode,
          selectedBy: answerSelectedBy(selectionMode, inherited),
        },
      );
      wroteAny = results.some((r) => r.selectionWritten);
    } catch (err) {
      if (
        err instanceof SelectionCoherenceError ||
        err instanceof MissingRepresentationError
      ) {
        // A candidate went incoherent between re-resolve and finalize
        // (tombstone / reclassification / GC-reclaimed snapshot resource).
        // NOTHING was committed (atomic batch); stable-code rejection; the
        // caller re-resolves.
        throw new ContextRouteError(409, "selection_incoherent", err.message);
      }
      throw err;
    }
    const writeResult = { wrote: wroteAny };

    // #1197: debug-level lifecycle trace + per-kind ok counter.
    recordContextRouteSuccess({
      kind: "finalize",
      servedBy: ctx.servedBy,
      runId: ctx.run.id,
      contextId,
      slotId: body.slotId,
    });
    return NextResponse.json({
      contextSlotBindings: [
        {
          slotId: body.slotId,
          ...(withText.length > 0 ? { about: CONTEXT_TEXT_IS_MATERIAL } : {}),
          refs: withText,
        },
      ],
      wrote: writeResult.wrote,
    });
  } catch (err) {
    if (err instanceof ContextRouteError) {
      // #1197: EVERY stable-code rejection is counted + logged (ids only).
      recordContextRouteRejection({
        kind: "finalize",
        code: err.code,
        status: err.status,
        runId: ctx?.run.id ?? body.parentRunId,
        contextId,
        slotId: body.slotId,
      });
      return NextResponse.json(
        { error: err.code, message: err.message },
        { status: err.status },
      );
    }
    // #1197: an unexpected crash lands in a stable bucket too, then rethrows.
    recordContextRouteRejection({
      kind: "finalize",
      code: "internal_error",
      status: 500,
      runId: ctx?.run.id ?? body.parentRunId,
      contextId,
      slotId: body.slotId,
    });
    throw err;
  }
}
