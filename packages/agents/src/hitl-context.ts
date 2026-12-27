// ---------------------------------------------------------------------------
// Shared HITL-context derivation for pending_approval runs.
//
// Single source of truth for BOTH polling surfaces that hydrate the run
// panel's HITL fallback context:
//   - REST : src/app/api/agents/runs/[runId]/route.ts (chat-inline wrapper +
//            no-taskId runs)
//   - A2A  : a2a-actions.ts buildSnapshot → getAgentBuilderTask (run panel
//            poll tick for runs with an a2a_task_id)
//
// Derivation order (same for both transports):
//   1. Read the persisted AG-UI INTERRUPT event from the Redis Streams run
//      log (bounded single XREVRANGE; gracefully null on Redis errors). The
//      poll path cannot rely on the AG-UI SSE stream to deliver the INTERRUPT
//      because navigation can happen AFTER the worker emitted it — SSE opens
//      reading from "$" (only-new) and misses the past event.
//   2. Check the durable row when the interrupt is absent or names another
//      pause. The event log expires, and a paused run whose key is gone used
//      to lose its only answerable artifact permanently. The durable write
//      can fail after verification, so a WayFlow fallback must match the pause.
//   3. Fall back to a synthetic gate identity when neither is readable:
//        - runs with an a2aTaskId  → `wayflow-<a2aTaskId>` (updated per gate
//          by handleWayflowTaskState, so it is a stable "which gate is the
//          run paused on" identity), empty schema/renderer.
//        - setup-loop runs (no a2aTaskId — paused before any execution
//          started) → `setup-<runId>` with the template inputSchema so
//          clients can render a generic approval form.
//
// No "use server" here — a2a-actions.ts is a server-action module and must
// only export async actions, so the shared helper lives in this plain module.
// ---------------------------------------------------------------------------

import { readLatestAgUiInterrupt } from "@cinatra-ai/agent-ui-protocol/server";
import { GATE_DRAWING_HINT } from "@cinatra-ai/agent-ui-protocol";
import {
  readAgentTemplateById,
  readLatestDurableHitlGateArtifact,
  type AgentRunRecord,
  type AgentTemplateRecord,
} from "./store";
import { ARTIFACT_REVIEW_REDIRECT_RENDERER_ID, SCHEMA_FIELD_FALLBACK_RENDERER_ID } from "./agent-builder-ids";
import { isParkedOnProducedReview } from "./run-produced-review-hold";
import { GATE_OF_CONTEXT_STEP, GATE_OF_REVIEW_STEP, readContextGateSlotId, runInputsForGate } from "./gate-keys-not-from-run-inputs";

export { readContextGateSlotId };

export type HitlContext = {
  xRenderer: string;
  // Setup-field interrupts have no child run; only child-HITL cascades populate
  // a non-null childRunId (SSE-only today — neither poll surface carries it).
  childRunId: string | null;
  reviewTaskId: string;
  inputSchema: Record<string, unknown>;
  currentValues: Record<string, unknown>;
  /**
   * Schema property name carried on INTERRUPT (5th arg of
   * `AgUiAdapter.onInterrupt`). Set by the setup-loop in execution.ts — tells
   * the workspace panel which key to wrap primitive onChange values into when
   * calling `approveReviewTask({ [fieldName]: value }, fieldName)`.
   * `undefined` for non-setup-loop INTERRUPTs (WayFlow A2A gates, output
   * renderers) — those paths already operate on full schemas.
   */
  fieldName?: string;
};

/** Renderer id of the generic schema-driven approval form used when no
 *  persisted INTERRUPT is readable for a setup-loop run. */
const SETUP_FALLBACK_RENDERER = SCHEMA_FIELD_FALLBACK_RENDERER_ID;

export async function readRunHitlGate(
  run: Pick<AgentRunRecord, "id" | "a2aTaskId">,
) {
  const reviewTaskId = run.a2aTaskId ? `wayflow-${run.a2aTaskId}` : undefined;
  const interrupt = await readLatestAgUiInterrupt(run.id).catch(() => null);
  const event = interrupt && { source: "interrupt" as const, gate: interrupt };
  if (event && (!reviewTaskId || event.gate.reviewTaskId === reviewTaskId)) return event;

  const durable = await readLatestDurableHitlGateArtifact(run.id, { reviewTaskId }).catch(() => null);
  const review = !!interrupt?.reviewTaskId && !interrupt.reviewTaskId.startsWith("wayflow-");
  if (durable?.xRenderer && (!reviewTaskId || durable.reviewTaskId === reviewTaskId)) {
    const gate = { ...durable, schema: durable.inputSchema };
    if (!review || readContextGateSlotId(gate) !== null) return { source: "durable", gate } as const;
  }
  // The list of a context step belongs to its own pause only.
  return interrupt?.schema?.[GATE_OF_CONTEXT_STEP] === undefined ? event : null;
}

/**
 * Derive the HITL context for a run, or null when the run is not paused on a
 * gate (status !== "pending_approval", or parked on the review of what it
 * produced).
 *
 * `options.template` lets callers that already loaded the template (the REST
 * route reuses it for response metadata) avoid a second DB read; when
 * omitted, the template is only fetched on the rare setup-loop fallback path.
 */
export async function deriveRunHitlContext(
  run: AgentRunRecord,
  options?: { template?: AgentTemplateRecord | null },
): Promise<HitlContext | null> {
  if (run.status !== "pending_approval") return null;
  // A RUN PARKED ON THE REVIEW OF WHAT IT PRODUCED IS ASKING NO QUESTION
  // (cinatra#3007, fix leg 20). The park is written after the run's work is
  // done, so its latest stored interrupt is a question the person already
  // answered. Read as the gate the run is paused on, it was drawn and elected as
  // the rail's current row while the pending review was not. The run panel and
  // the HITL screen's reader already refuse it off the same predicate; this
  // answers the same way at the one source every surface reads.
  if (isParkedOnProducedReview(run)) return null;

  const stored = await readRunHitlGate(run);
  const runInputParams =
    run.inputParams && typeof run.inputParams === "object"
      ? (run.inputParams as Record<string, unknown>)
      : {};

  if (stored?.source === "interrupt") {
    const interrupt = stored.gate;
    // NORMALIZATION BOUNDARY. A setup-loop interrupt is the one
    // interrupt shape that legitimately arrives WITHOUT a review-task identity:
    // setup gates have no review_task row at all (the synthetic `setup-<runId>`
    // id exists to bypass them), so `reviewTaskId` is synthesized below. The
    // same run must stay actionable when the interrupt is equally thin in its
    // OTHER two fields — an absent renderer, or a renderer with an empty schema
    // to render. Without this, a setup run whose stored interrupt lost its
    // schema derives a context that passes the panel's "has xRenderer" gate and
    // then renders an empty form: present, but not actionable.
    //
    // Deliberately narrow: only setup-loop runs (no a2aTaskId — a WayFlow gate
    // has its own schema source), and the schema is only substituted for the
    // GENERIC setup renderer. A gate that names its own renderer keeps whatever
    // schema it emitted, empty included — those renderers drive themselves off
    // `currentValues` and must not be handed the template's input schema.
    const isSetupLoopGate = !run.a2aTaskId;
    const interruptSchema = interrupt.schema ?? {};
    const xRenderer =
      interrupt.xRenderer || (isSetupLoopGate ? SETUP_FALLBACK_RENDERER : "");
    const needsTemplateSchema =
      isSetupLoopGate &&
      xRenderer === SETUP_FALLBACK_RENDERER &&
      Object.keys(interruptSchema).length === 0;

    return {
      xRenderer,
      childRunId: null,
      reviewTaskId:
        interrupt.reviewTaskId ||
        (run.a2aTaskId ? `wayflow-${run.a2aTaskId}` : `setup-${run.id}`),
      inputSchema: needsTemplateSchema
        ? await readTemplateInputSchema(run, options)
        : interruptSchema,
      // Run input params first so live interrupt values win on key collisions.
      // A key the gate's schema lists as not from run inputs (cinatra#4457) is
      // left out of them: the gate gave no value for it, and a stored input of
      // the same name must not be drawn as the gate's own. A list that is not
      // an array of strings leaves out every run input.
      currentValues: {
        ...runInputsForGate(runInputParams, interrupt.schema),
        ...(interrupt.values ?? {}),
      },
      ...(interrupt.fieldName ? { fieldName: interrupt.fieldName } : {}),
    };
  }

  // DURABLE FALLBACK (cinatra#2748). The event log is gone (expired, evicted, or
  // the instance restarted), so read the row the park seam wrote when it
  // verified this gate. A row only exists for a gate that was materialized AND
  // read back, so what it renders is the same form the frame rendered. A row
  // that lost its renderer is NOT usable — it would pass the panel's "has
  // xRenderer" check and then render nothing — so it is treated as no row and
  // the synthetic identities below take over.
  if (stored) {
    const durable = stored.gate;
    return {
      xRenderer: durable.xRenderer,
      childRunId: null,
      reviewTaskId: durable.reviewTaskId,
      inputSchema: durable.inputSchema,
      // Run input params first so the stored gate values win on key collisions,
      // exactly as they do on the interrupt path above, without the keys the
      // gate's schema lists as not from run inputs (cinatra#4457).
      currentValues: {
        ...runInputsForGate(runInputParams, durable.inputSchema),
        ...durable.values,
      },
      ...(durable.fieldName ? { fieldName: durable.fieldName } : {}),
    };
  }

  if (run.a2aTaskId) {
    // WayFlow gate with no readable interrupt and no durable row: surface the
    // stable synthetic gate identity; renderer-specific context is unavailable.
    // A step pause made here and now, so it carries the drawing hint key as null
    // (cinatra#5951): its values are the run's inputs, never a hint.
    return {
      xRenderer: "",
      childRunId: null,
      reviewTaskId: `wayflow-${run.a2aTaskId}`,
      inputSchema: { [GATE_DRAWING_HINT]: null },
      currentValues: runInputParams,
    };
  }

  // Setup-loop run (paused before any execution started): generic approval
  // form over the template's input schema.
  return {
    xRenderer: SETUP_FALLBACK_RENDERER,
    childRunId: null,
    reviewTaskId: `setup-${run.id}`,
    inputSchema: await readTemplateInputSchema(run, options),
    currentValues: runInputParams,
  };
}

/**
 * Does a run in `pending_approval` wait for a DECISION: the review of its work, or the
 * confirmation card of an open publish decision? cinatra#6437: every owner is told of
 * a decision, the starter alone of anything else. So only a positive sign counts, and
 * a pause this function does not recognize is no decision.
 *
 * `requiresApproval` is no such sign: the compiler sets it on every gate, a typed
 * answer or a pick from a list included. The moment on the run's row is none either:
 * it is stated only after the transition, so here it can name an earlier wait.
 */
export async function runWaitsForDecision(
  run: AgentRunRecord,
  context: HitlContext | null,
): Promise<boolean> {
  // The run is held on the review of what it produced.
  if (isParkedOnProducedReview(run)) return true;
  // The pause was handed to the review surface.
  if (context?.xRenderer === ARTIFACT_REVIEW_REDIRECT_RENDERER_ID) return true;
  // A card raises no interrupt of its own: the newest one can be an answered question.
  const { readOpenDecisionForRun } = await import("./publish-decision-store");
  if ((await readOpenDecisionForRun(run.id)) !== null) return true;
  // The ordinary gate of a step marked as a review, asked when no review could be opened.
  // Read off the host's mark and never off `currentValues`: a run input fills those. A
  // setup question's schema is the agent's own, so only a gate raised mid-run counts.
  return context?.inputSchema[GATE_OF_REVIEW_STEP] === true && context.reviewTaskId.startsWith("wayflow-");
}

/**
 * The template's input schema — the schema source for BOTH generic setup-form
 * paths (no readable interrupt, and a readable interrupt that carries none).
 * Reuses a template the caller already loaded; only reads on the rare fallback.
 */
async function readTemplateInputSchema(
  run: AgentRunRecord,
  options?: { template?: AgentTemplateRecord | null },
): Promise<Record<string, unknown>> {
  const template =
    options?.template !== undefined
      ? options.template
      : await readAgentTemplateById(run.templateId).catch(() => null);
  return template?.inputSchema && typeof template.inputSchema === "object"
    ? (template.inputSchema as Record<string, unknown>)
    : {};
}
