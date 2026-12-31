/**
 * Shared HITL gate-submit payload builders (cinatra#853).
 *
 * The two run surfaces — `agentic-run-panel.tsx` (chat inline card +
 * /agents run-detail) and `orchestrator-stepper-panel.tsx`
 * (HitlApprovalCard) — each re-implemented overlapping resume-payload
 * construction: gate classification (setup / grouped-setup / mid-run),
 * the setup-loop primitive wrap, the #817 context-selector envelope
 * synthesis, the renderer-specific approvalNote lifts, and the WayFlow
 * `userResponse` metadata. This module is the single, PURE home for that
 * logic so both panels submit byte-identical payloads and the branches
 * are unit-testable without mounting either panel.
 *
 * PURITY CONTRACT: no React, no `"use client"`, no host `@/` imports —
 * only other pure leaf modules. Mirrors the constraints documented in
 * `attachment-envelope-payload.ts` and `agent-builder-ids.ts`.
 */

import type { FormStep, FormStepEntry } from "@cinatra-ai/agent-ui-protocol/choice-translator";
import {
  GATE_DRAWING_HINT,
  readGateDrawingHint,
  type GateDrawingHint,
} from "@cinatra-ai/agent-ui-protocol";
import type { LlmAttachmentRef } from "@cinatra-ai/llm";
import { GROUPED_SETUP_FORM_RENDERER_ID, SCHEMA_FIELD_FALLBACK_RENDERER_ID } from "./agent-builder-ids";
import { hasSetupFormBinding } from "./field-renderer-registry";
import { ANSWERED_FIELDS, GATE_KEYS_NOT_FROM_RUN_INPUTS, GATE_OF_REVIEW_STEP, GATE_SIGNED_CHOICE_NODE } from "./gate-keys-not-from-run-inputs";
import { HITL_PLACEHOLDER_FIELD_NAME, resolveFieldLabel } from "./humanize-field-name";
import { isSetupInterruptTaskId } from "./run-surface-status";
import { wrapUserResponseWithAttachments } from "./wayflow-user-response-envelope";

// ---------------------------------------------------------------------------
// Gate classification
// ---------------------------------------------------------------------------

/**
 * A `setup-` reviewTaskId is the STRUCTURAL identity of the StartNode
 * step-0 input gate: oas-compiler hardcodes it
 * `{stepNumber:0, riskClass:"read_only", skipLlm:true}` and the
 * setup-interrupt loop in execution.ts is the ONLY emitter of synthetic
 * `setup-<runId>` ids — it pauses purely to COLLECT missing inputs, never
 * as a side-effect checkpoint (the real side-effect gates run through
 * inferStepSideEffects / SIDE_EFFECT_PATTERNS with their own non-`setup-`
 * ids). Setup gates skip the WayFlow approve/userResponse metadata: the
 * server-side setup merge keys off fieldName (single-field) or validates
 * grouped keys against inputSchema.properties and would reject extras.
 */
export function isSetupGateTaskId(reviewTaskId: string): boolean {
  return isSetupInterruptTaskId(reviewTaskId);
}

/**
 * The identity of one gate: its review task, its renderer and the field it
 * names. Injective (a JSON list, no chosen separator), because all three parts
 * are unconstrained strings from a run's own row. Each surface keys what belongs
 * to one gate on it: the buffer and the mounted renderer (cinatra#3380), and the
 * renderer's validity report, the staged draft and answer, the registered flush
 * and the answered marker (cinatra#3562). It is the one gate key of every run
 * surface. A missing field is the `null` field, and it is not the empty field.
 */
export function hitlGateIdentityKey(gate: {
  reviewTaskId: string;
  xRenderer: string;
  fieldName?: string | null;
}): string {
  return JSON.stringify([gate.reviewTaskId, gate.xRenderer, gate.fieldName ?? null]);
}

/**
 * WHETHER A GATE NAMES ONE OF THE APPLICATION'S OWN RENDERERS: the id itself,
 * and with `variants` also its `<id>:` prefixed variants. The one comparison of
 * a renderer id with an application renderer's own id in this module; the
 * grouped setup form and the schema-field fallback both read it here
 * (cinatra#6168), so a shared reading adds no comparison of its own.
 */
function namesOwnRenderer(xRenderer: string, rendererId: string, variants: boolean): boolean {
  return xRenderer === rendererId || (variants && xRenderer.startsWith(`${rendererId}:`));
}

/** Whether a gate names the schema-field fallback renderer (its id exactly). */
function isSchemaFieldFallbackRenderer(xRenderer: string): boolean {
  return namesOwnRenderer(xRenderer, SCHEMA_FIELD_FALLBACK_RENDERER_ID, false);
}

/**
 * Grouped-setup form classification. Both panels match the base renderer
 * id and its `<id>:` prefixed variants; the orchestrator stepper
 * additionally treats a renderer whose binding declares the setup form kind
 * as grouped-setup (it owns its own submit button) — opt in via
 * `includeSetupFormSuffix` (the name is historical: the declared binding is
 * read, not the end of the id; cinatra#5445).
 */
export function isGroupedSetupRenderer(
  xRenderer: string,
  opts?: { includeSetupFormSuffix?: boolean },
): boolean {
  if (namesOwnRenderer(xRenderer, GROUPED_SETUP_FORM_RENDERER_ID, true)) return true;
  return opts?.includeSetupFormSuffix === true && hasSetupFormBinding(xRenderer);
}

/**
 * "Review task … already resolved" is an expected race (double-click,
 * external resolution, chat + form submitting the same gate), tolerated
 * at every submit site — same message-matching idiom in both panels.
 */
export function isAlreadyResolvedError(message: string): boolean {
  return message.toLowerCase().includes("already resolved");
}

// ---------------------------------------------------------------------------
// The stale-gate rejection, as a TYPED outcome (cinatra#3219)
// ---------------------------------------------------------------------------

/**
 * What a gate submit did. The `blocked` arm names a reason from the review
 * surface's closed blocked set, so the caller renders the state the surface
 * already draws (`ReviewGateBlocked`) rather than deciding what to say.
 *
 * It is a RETURNED result, not a thrown error, because that is the only shape
 * that survives the Server Action boundary in production: an ordinary thrown
 * error arrives masked, message replaced by an opaque digest.
 */
export type GateSubmitOutcome =
  | { ok: true }
  | { ok: false; blocked: "no-longer-pending" };

/** What a person reads when an answer did not arrive with the press (cinatra#5649). */
export const GATE_ANSWER_MISSING_TEXT =
  "This step asks a question, and no answer arrived. Nothing was sent and the question is still open. Fill it in and continue.";

/** The refusal of a press that carries no answer to a question that has fields (`requireGivenAnswer`). */
export class GateAnswerMissingError extends Error {
  constructor() {
    super(GATE_ANSWER_MISSING_TEXT);
    this.name = "GateAnswerMissingError";
  }
}

/** What an approve press did: the outcomes above, or a refusal for want of an answer. Returned as data, as they are. */
export type GateApproveOutcome = GateSubmitOutcome | { ok: false; answerMissing: true };

/** A surface's reading of an approve press: the missing answer is thrown into the surface's own failure path. */
export function readApproveOutcome(outcome: GateApproveOutcome): GateSubmitOutcome {
  if ("answerMissing" in outcome) throw new GateAnswerMissingError();
  return outcome;
}

/** The line a surface shows for a failed press. */
export function gateSubmitFailureText(err: unknown): string {
  return err instanceof GateAnswerMissingError ? err.message : "Could not continue this run.";
}

/**
 * Classify a gate-submit rejection from its TYPE, never from its message.
 *
 * The two shapes the approval path refuses with are both this one thing —
 * "the gate you opened is gone":
 *   - `GateNotPendingError` — the run had already left `pending_approval` by
 *     the time the status was read (`review-task-actions.ts`, both the setup
 *     and the WayFlow guard);
 *   - `RunTransitionError` with `code: "stale_from_status"` — the status was
 *     still `pending_approval` at that read, and the compare-and-swap lost the
 *     race before the write (`resume-run-from-setup-approval.ts`).
 *
 * Anything else is a real failure and stays on the error path.
 *
 * DUCK-TYPED ON PURPOSE, and structural for the same reason the outcome is:
 * `instanceof` is an identity check across module instances, and this runs on
 * whatever shape reaches it. `name` + `code` are the discriminant, and they
 * survive a structured clone.
 */
export function classifyGateRejection(err: unknown): "no-longer-pending" | null {
  if (typeof err !== "object" || err === null) return null;
  const { name, code } = err as { name?: unknown; code?: unknown };
  if (name === "GateNotPendingError" && code === "gate_not_pending") {
    return "no-longer-pending";
  }
  if (name === "RunTransitionError" && code === "stale_from_status") {
    return "no-longer-pending";
  }
  return null;
}

// ---------------------------------------------------------------------------
// Setup-loop primitive wrap
// ---------------------------------------------------------------------------

/**
 * Setup-loop fallback path (both panels' non-mid-run onChange). The
 * SchemaFieldRenderer for primitive types (string, number, array,
 * boolean) emits `onChange(primitive)`. The approveReviewTask handler's
 * setup-* branch needs either a property-keyed object plus fieldName, or
 * an object whose keys match inputSchema.properties for grouped forms. A
 * bare primitive matches neither and silently drops the input, causing
 * the same gate to repeat forever. When the interrupt carried a
 * `fieldName` and the value is primitive, wrap as `{ [fieldName]: value }`
 * and pass fieldName so the single-field path in the handler runs.
 *
 * OBJECT-typed setup inputs (cinatra#2484) need the same wrap even though their
 * value is NOT primitive: the object IS the field's value (`{title, summary,
 * outline}` for `idea`), so it must land at `inputParams.idea`, not be spread
 * across the top level — where the grouped path's allowlist would then reject
 * `title`/`summary`/`outline` as keys not declared in inputSchema. The caller
 * opts in via `objectTypedField` (read from the interrupt's own field schema);
 * WITHOUT that flag behaviour is byte-identical to before, so every other
 * renderer that emits a multi-key object for a single-field gate keeps routing
 * to the grouped merge.
 *
 * The wrap is UNCONDITIONAL under the flag — deliberately no "looks already
 * wrapped" shortcut. The object-typed renderers emit the field's VALUE, never a
 * `{ [fieldName]: value }` envelope, so there is nothing to detect; and a value
 * cannot be told apart from an envelope by shape. An input `idea` whose declared
 * sub-properties happen to include one named `idea` would produce exactly the
 * `{idea: …}` shape a shortcut would mistake for an envelope — silently storing
 * the sub-value one level too shallow.
 */
export function wrapPrimitiveSetupPayload(
  fieldName: string | undefined,
  next: unknown,
  opts?: { objectTypedField?: boolean },
): { payload: unknown; payloadFieldName: string | undefined } {
  const isPrimitive =
    next === null ||
    next === undefined ||
    typeof next === "string" ||
    typeof next === "number" ||
    typeof next === "boolean" ||
    Array.isArray(next);
  if (fieldName && isPrimitive) {
    // cinatra#3452 — THE EMPTY BOX HAS TO SURVIVE THE BOUNDARY.
    //
    // A field left empty emits `undefined`, and `{ [fieldName]: undefined }`
    // loses its key on the way across the Server Action boundary: the approval
    // road then received a submission that never named the field, and could not
    // tell an optional box left blank from a field it was never handed — so it
    // refused Continue, naming the field, for optional and required alike.
    // Submitting the empty box as an explicit `null` keeps "answered, with
    // nothing" legible on the far side, where the required/optional split is
    // made. Every other primitive (including a real `null`, `0` and `false`) is
    // wrapped exactly as before.
    const wrappedValue = next === undefined ? null : next;
    return { payload: { [fieldName]: wrappedValue }, payloadFieldName: fieldName };
  }
  if (
    fieldName &&
    opts?.objectTypedField === true &&
    next !== null &&
    typeof next === "object" &&
    !Array.isArray(next)
  ) {
    return {
      payload: { [fieldName]: next as Record<string, unknown> },
      payloadFieldName: fieldName,
    };
  }
  return { payload: next, payloadFieldName: undefined };
}

/**
 * The `value` prop for a per-field setup gate's renderer (cinatra#2484, codex
 * round 2).
 *
 * The two Setup surfaces disagree about what `value` means. The grouped form
 * passes `field.value` — the field's OWN value. The per-field panels pass the
 * whole `currentValues` ENVELOPE (every input of the run) to every field, so the
 * renderer cannot tell which slot is its own from `value` alone. (Since
 * cinatra#2541 the per-field panels DO pass the real `fieldName`, but that
 * changes nothing here: `value` is still resolved at the caller — see below —
 * and no renderer indexes the envelope itself.)
 *
 * For an OBJECT-typed field that ambiguity is a correctness bug, not a cosmetic
 * one: the renderer has to seed sub-fields from the field's own object, and any
 * heuristic it applies to an envelope is wrong in some case — filtering the
 * envelope by declared sub-keys seeds an object's `title` from an UNRELATED run
 * input that merely shares the name. Resolve it at the CALLER, which is the only
 * place that actually knows both the envelope and the real field name, so the
 * renderer's `value` is unambiguously the field's own value on every surface.
 *
 * Scoped to object-typed fields ON PURPOSE. Unwrapping for every type would also
 * start pre-filling string/number/array gates from previously-submitted values —
 * a behaviour change the per-field surface deliberately avoids (see the
 * fieldName-keyed remount comment in orchestrator-stepper-panel).
 */
export function setupFieldRendererValue(
  envelope: Record<string, unknown>,
  fieldName: string | undefined,
  fieldSchema: unknown,
): unknown {
  const isObjectTyped = (fieldSchema as { type?: string } | undefined)?.type === "object";
  if (!isObjectTyped || !fieldName) return envelope;
  return envelope[fieldName];
}

/**
 * The `fieldName` prop for a single-field HITL gate's renderer (cinatra#2541).
 *
 * THE SEAM THIS ISSUE REGRESSED AT. Both single-field HITL surfaces used to
 * hand the renderer the literal `"hitl-field"` while the interrupt's REAL field
 * key sat one line away (it already keyed the React remount and selected the
 * renderer's value). `fieldName` is the renderer's whole field identity — it
 * drives the DOM id AND, through `resolveFieldLabel`, the visible label — so
 * the placeholder made every per-field setup gate render "Hitl Field" instead
 * of "Idea".
 *
 * #817 and #1162 both landed on this label: #817 removed the raw `hitl-field`
 * string from the context-selection gate by resolving that gate to its real
 * renderer, and #1162 made the humanizer run even when the OAS emits
 * `title === fieldName`. Neither could reach THIS surface, because both fixed
 * what happens to a field name AFTER it is passed — and the bug is what gets
 * passed. Route every renderer call site through this helper so the identity is
 * decided in ONE named place instead of being re-typed at each JSX prop.
 *
 * Returns the interrupt's field name when it has one, and the internal
 * placeholder only when it genuinely does not (mid-run gates and output
 * renderers carry no `fieldName` — see `InterruptContext.fieldName`). In that
 * case `resolveFieldLabel`'s placeholder guard keeps the token out of the UI.
 */
export function hitlRendererFieldName(fieldName: string | undefined): string {
  return fieldName !== undefined && fieldName.trim() !== ""
    ? fieldName
    : HITL_PLACEHOLDER_FIELD_NAME;
}

/**
 * Is a BOOLEAN field on a MID-RUN gate told `hideSubmit`? (cinatra#4310.)
 *
 * Since cinatra#4310 the schema-drawn boolean draws a Continue of its own
 * wherever it is not told `hideSubmit`. That is right on a per-field setup
 * gate: the fallback entry declares `drawsOwnSubmit`, so the surface draws no
 * Continue beside the field. A mid-run gate is not like that. Each surface
 * (the run panel, the orchestrator stepper and the HITL screen card) draws its
 * own outer Continue beneath every mid-run renderer that is not a grouped setup
 * form, and the approved input card gives that gate one host control and no
 * separate field send. So on a mid-run gate the boolean field is told
 * `hideSubmit`: it draws no Continue, and its box hands each change to the
 * gate's `onChange` exactly as it did before cinatra#4310. The surface's one
 * outer Continue is the gate's only control. That `onChange` keeps only a
 * non-array object, so a boolean's answer is dropped there and the Continue
 * sends the approval without it; main does the same (cinatra#4506).
 *
 * "A boolean" is what the schema-field renderer draws with its boolean branch:
 * `type` exactly `"boolean"`, and no non-empty `enum`, because the renderer
 * draws a non-empty `enum` first, as a Select with no Continue. Only the
 * boolean, on purpose: it is the one kind whose control cinatra#4310 moved. The
 * rule reads the schema, not the renderer, so a custom renderer of a mid-run
 * gate whose schema is such a boolean is told `hideSubmit` too, and the shared
 * props contract asks it to skip a submit of its own beside the surface's
 * Continue. A grouped setup form is never told this, because it draws the one
 * submit of its own form.
 */
export function midRunBooleanFieldHidesSubmit(gate: {
  isMidRun: boolean;
  isGroupedSetup: boolean;
  fieldSchema: unknown;
}): boolean {
  if (!gate.isMidRun || gate.isGroupedSetup) return false;
  const schema = gate.fieldSchema as { type?: unknown; enum?: unknown } | null | undefined;
  if (schema?.type !== "boolean") return false;
  const enumValues = schema?.enum;
  return !(Array.isArray(enumValues) && enumValues.length > 0);
}

// ---------------------------------------------------------------------------
// #817 context-selector envelope synthesis
// ---------------------------------------------------------------------------

/**
 * Context-selector gate (#817) — synthesize the selection envelope when
 * the renderer emitted none. ContextSelectorRenderer only fires its
 * `emit()` on a toggle/clear; a slot with ZERO eligible candidates gives
 * the user nothing to toggle (the gate shows "run without context" +
 * Continue), so `userResponse` is never buffered and /api/context-finalize
 * 422s on the non-JSON value. Lift the trusted slotMeta + (pre-resolved)
 * selectedRefs from the interrupt values into the envelope the finalize
 * node forwards. A real toggle already set `payload.userResponse` —
 * PRESERVE it (only fill when absent).
 *
 * In both cases the fields of the answer are named beside it (cinatra#8711),
 * for a toggle from what the renderer handed over. The server records them only
 * when the text says the same.
 */
export function withContextSelectorEnvelope(
  xRenderer: string,
  interruptValues: Record<string, unknown> | undefined,
  payload: Record<string, unknown>,
): Record<string, unknown> {
  if (!xRenderer.endsWith(":context-selector")) return payload;
  const isAnswered = typeof payload.userResponse === "string";
  if (isAnswered && (payload as GatePayload)[ANSWERED_FIELDS] !== undefined) return payload;
  const vals: Record<string, unknown> = { ...interruptValues, ...(isAnswered ? payload : {}) };
  const slotMeta = vals["slotMeta"] as
    | { slotId?: unknown; resolutionMode?: unknown }
    | undefined;
  const selectedRefs = Array.isArray(vals["selectedRefs"]) ? vals["selectedRefs"] : [];
  if (!slotMeta || typeof slotMeta.slotId !== "string") return payload;
  const answered = { slotId: slotMeta.slotId, resolutionMode: slotMeta.resolutionMode, selectedRefs };
  return { ...payload, ...(isAnswered ? {} : { userResponse: JSON.stringify(answered) }), [ANSWERED_FIELDS]: answered };
}

// ---------------------------------------------------------------------------
// Renderer-specific approvalNote lifts (orchestrator handleContinue +
// grouped-setup inline submit)
// ---------------------------------------------------------------------------

/**
 * Lift renderer-buffered values into a structured `approvalNote` snapshot
 * for the gates whose downstream continuation re-reads exactly what was
 * approved. Returns `{ approvalNote }` to merge into the resume payload,
 * or `null` when the renderer has no lift. The client-side fields are
 * advisory, not trusted. The cinatra server does not re-resolve them:
 * `approveReviewTaskInternal` (review-task-actions.ts) forwards the note as
 * the resume text. Resolving each id (e.g. via crm_list_get) is left to the
 * later workflow step that reads the note.
 *
 * `now` is injectable for tests; defaults to the current time.
 */
export function liftRendererApprovalNote(
  xRenderer: string,
  buffered: Record<string, unknown>,
  now: string = new Date().toISOString(),
): { approvalNote: string } | null {
  // A step whose binding declares the setup form kind (cinatra#5445). Its note
  // is empty: core names no field of an agent's form (cinatra#5700).
  if (hasSetupFormBinding(xRenderer)) return { approvalNote: "{}" };
  // Gate 1: scrape-schema-review — snapshot the operator-edited
  // instructions + outputSchema + seedUrls exactly as approved.
  if (xRenderer.endsWith(":scrape-schema-review")) {
    const {
      instructions = "",
      outputSchema = { type: "object", properties: {} },
      seedUrls = [],
    } = buffered as {
      instructions?: string;
      outputSchema?: Record<string, unknown>;
      seedUrls?: string[];
    };
    return {
      approvalNote: JSON.stringify({
        type: "scrape-schema",
        instructions,
        outputSchema,
        seedUrls,
        snapshotAt: now,
      }),
    };
  }
  // Gate 2: final-list-review — snapshot listName + LLM-built memberRefs;
  // the server re-resolves members during crm_list_member_add.
  if (xRenderer.endsWith(":final-list-review")) {
    const {
      listName = "",
      memberRefs = [],
      memberCount = 0,
    } = buffered as {
      listName?: string;
      memberRefs?: Array<{ objectType: string; objectId: string }>;
      memberCount?: number;
    };
    return {
      approvalNote: JSON.stringify({
        type: "final-list",
        listName,
        memberRefs,
        memberCount,
        snapshotAt: now,
      }),
    };
  }
  return null;
}

// ---------------------------------------------------------------------------
// Chat-gate submit payload (AgenticRunPanel — the single discriminated
// resume-payload builder behind submitActiveGate / ChatGateDescriptor.submit)
// ---------------------------------------------------------------------------

/**
 * Build the resume payload for a chat-driven gate submit. Discriminates by
 * reviewTaskId, not xRenderer. Three shapes:
 *
 *  - single-field setup-loop: `fieldName` set → wrap under that key ONLY
 *    (no WayFlow approve/userResponse metadata; the server-side setup
 *    merge keys off fieldName and would reject extra keys). When `value`
 *    is an object already carrying the fieldName key, unwrap it first.
 *  - grouped setup form: setup- prefix, NO fieldName → merge the field
 *    object over the buffer, also WITHOUT WayFlow metadata
 *    (review-task-actions validates grouped keys against
 *    inputSchema.properties).
 *  - everything else is a mid-run / WayFlow gate → needs approved +
 *    approvedAt + userResponse (WayFlow resume-text contract:
 *    review-task-actions picks values.userResponse → approvalNote →
 *    fallback). The `userResponse` text is wrapped with the WayFlow
 *    user_envelope when paperclip attachments are pending; with no
 *    attachments the wrapper returns byte-identical text.
 *
 * `now` is injectable for tests; defaults to the current time.
 */
export function buildChatGateSubmitPayload(args: {
  reviewTaskId: string;
  fieldName?: string;
  value: Record<string, unknown> | string | number | boolean;
  buffered: Record<string, unknown>;
  pendingAttachments: ReadonlyArray<LlmAttachmentRef>;
  /** The schema of the gate, for a sender whose `value` also holds what the gate does not ask for (cinatra#8711). */
  schema?: unknown;
  now?: string;
}): { payload: Record<string, unknown>; payloadFieldName: string | undefined } {
  const { reviewTaskId, fieldName, value, buffered, pendingAttachments } = args;
  const isSetupGate = isSetupGateTaskId(reviewTaskId);
  if (isSetupGate && fieldName) {
    const raw =
      value !== null &&
      typeof value === "object" &&
      !Array.isArray(value) &&
      fieldName in (value as Record<string, unknown>)
        ? (value as Record<string, unknown>)[fieldName]
        : value;
    return {
      payload: { ...buffered, [fieldName]: raw },
      payloadFieldName: fieldName,
    };
  }
  const obj =
    value !== null && typeof value === "object" && !Array.isArray(value)
      ? (value as Record<string, unknown>)
      : {};
  if (isSetupGate) {
    // Grouped setup form — field object over the buffer, no WayFlow metadata.
    return { payload: { ...buffered, ...obj }, payloadFieldName: undefined };
  }
  // Compute the `userResponse` text first, then wrap with the WayFlow
  // envelope when paperclip attachments are pending. No attachments means
  // the wrapper returns the text verbatim (back-compat invariant).
  const legacyUserResponseText = JSON.stringify(
    Object.keys(obj).length > 0
      ? obj
      : typeof value === "string" ||
          typeof value === "number" ||
          typeof value === "boolean"
        ? value
        : { approved: true },
  );
  const wrapped = wrapUserResponseWithAttachments(
    legacyUserResponseText,
    pendingAttachments,
  );
  const named = args.schema === undefined ? obj : (declaredAnswers(args.schema, obj, obj) ?? {});
  return {
    payload: {
      ...buffered,
      ...obj,
      approved: true,
      approvedAt: args.now ?? new Date().toISOString(),
      // WayFlow resume-text contract — without userResponse the server
      // forwards only "[Approved by operator]" to the flow.
      userResponse: wrapped.userResponse,
      ...(args.schema !== undefined || Object.keys(obj).length > 0 ? { [ANSWERED_FIELDS]: named } : {}),
    },
    payloadFieldName: undefined,
  };
}

/** The answer of a gate drawn from its A2UI choice surface (cinatra#5785). */
export type ChoiceGateAnswer = { selected: Array<{ id: string; title: string }> };

/**
 * The answer of a choice surface's action (cinatra#5785): the picked row ids
 * with their titles, read from the action's own context alone (`selected`, the
 * picked ids, and `rows`, the offered rows, as the choice translator binds
 * them). Nothing about the gate is read, so two gates that offer the same rows
 * answer a press alike. An action that carries no selection (a retry), a pick
 * that names no offered row, or a row without a string title gives null:
 * nothing is sent.
 */
export function choiceGateAnswerFromAction(action: { context: Record<string, unknown> }): ChoiceGateAnswer | null {
  const { selected, rows } = action.context;
  if (!Array.isArray(selected) || !Array.isArray(rows)) return null;
  const titles = new Map<string, string>();
  for (const row of rows) {
    if (row === null || typeof row !== "object" || Array.isArray(row)) return null;
    const { id, title } = row as Record<string, unknown>;
    if (typeof id !== "string" || typeof title !== "string") return null;
    if (!titles.has(id)) titles.set(id, title);
  }
  const picked: ChoiceGateAnswer["selected"] = [];
  const seen = new Set<string>();
  for (const id of selected) {
    if (typeof id !== "string") return null;
    const title = titles.get(id);
    if (title === undefined) return null;
    if (seen.has(id)) continue;
    seen.add(id);
    picked.push({ id, title });
  }
  return { selected: picked };
}

/**
 * AgenticRunPanel's visible-Continue attachment wrap. Only enters the wrap
 * when attachments are pending; PRESERVES a renderer-authored string
 * `userResponse`, else falls back to the server default text
 * ("[Approved by operator]" — mirrors review-task-actions).
 *
 * DELIBERATELY narrower than `applyAttachmentEnvelope`
 * (attachment-envelope-payload.ts), which the orchestrator panel uses and
 * which also consults `approvalNote` (pickLegacyResumeText precedence).
 * The two panels' precedence divergence is pre-existing behavior; unifying
 * it would change the WayFlow resume text for AgenticRunPanel gates whose
 * renderer buffered an approvalNote without a userResponse. Keep them
 * distinct until that alignment is decided deliberately.
 */
export function applyAttachmentEnvelopeUserResponseOnly(
  payload: Record<string, unknown>,
  attachments: ReadonlyArray<LlmAttachmentRef>,
): Record<string, unknown> {
  if (attachments.length === 0) return payload;
  const existing =
    typeof payload.userResponse === "string"
      ? (payload.userResponse as string)
      : "[Approved by operator]";
  const wrapped = wrapUserResponseWithAttachments(existing, attachments);
  return { ...payload, userResponse: wrapped.userResponse };
}

// ---------------------------------------------------------------------------
// The renderer's own reading of its value (cinatra#3562)
// ---------------------------------------------------------------------------

/**
 * Where a run surface keeps what its field renderers reported through
 * `onValidityChange`. Each drawn renderer reports under an owner of its own and
 * keeps one report, its latest, made on the gate it is drawn for. While any
 * report on the gate on screen is anything but `true`, the Continue drawn for
 * that gate is unavailable and a press sends nothing.
 *
 * Only the report of an attached owner counts. Each surface attaches the owner
 * while its renderer is on the screen and releases it when the renderer leaves
 * or another renderer takes its place. The release drops that owner's report
 * and no other, so a renderer that never reports blocks nothing (cinatra#3532)
 * even where an earlier one reported `false`. A report made while the owner is
 * not attached, before the attach or after the release, holds nothing; the
 * owner keeps it, and it counts when the same owner is attached again (as
 * StrictMode and a hidden subtree that is shown again do). A surface attaches a
 * new owner for each renderer, so a report that arrives after its renderer has
 * left the screen never holds a gate again.
 */
export type GateValidityStore = {
  /** The renderer drawn under `owner` is on the screen: its report counts from now on. */
  attach: (owner: object) => void;
  /** The renderer drawn under `owner`, on gate `key` (`hitlGateIdentityKey`), reports whether its value may be sent. */
  report: (owner: object, key: string, valid: boolean) => void;
  /** The renderer drawn under `owner` has left the screen: its report goes, and no other. */
  release: (owner: object) => void;
  /** True while any report of an attached owner on `key` is anything but `true`. */
  isHeld: (key: string | null) => boolean;
  subscribe: (listener: () => void) => () => void;
};

type GateValidityReport = { key: string; valid: boolean };

export function createGateValidityStore(): GateValidityStore {
  /** The reports of the attached owners: only these hold a gate. */
  const reports = new Map<object, GateValidityReport>();
  const attached = new WeakSet<object>();
  /** The latest report of an owner that is not attached; it holds nothing. */
  const kept = new WeakMap<object, GateValidityReport>();
  const listeners = new Set<() => void>();
  const changed = () => {
    for (const listener of listeners) listener();
  };
  return {
    attach: (owner) => {
      if (attached.has(owner)) return;
      attached.add(owner);
      const last = kept.get(owner);
      if (last === undefined) return;
      kept.delete(owner);
      reports.set(owner, last);
      changed();
    },
    report: (owner, key, valid) => {
      const next = { key, valid: valid === true };
      if (!attached.has(owner)) {
        kept.set(owner, next);
        return;
      }
      const last = reports.get(owner);
      if (last !== undefined && last.key === next.key && last.valid === next.valid) return;
      reports.set(owner, next);
      changed();
    },
    release: (owner) => {
      if (!attached.has(owner)) return;
      attached.delete(owner);
      const last = reports.get(owner);
      if (last === undefined) return;
      reports.delete(owner);
      kept.set(owner, last);
      changed();
    },
    isHeld: (key) =>
      key !== null && [...reports.values()].some((r) => r.key === key && !r.valid),
    subscribe: (listener) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
  };
}

// ---------------------------------------------------------------------------
// The renderer value a mid-run gate's Continue waits for (cinatra#3380)
// ---------------------------------------------------------------------------
//
// Kept in this module, not a module of its own: the run panel, the stepper and
// the conversation card already import this one, so a route that reaches them
// reaches no new module (the route-graph ratchet, scripts/audit/route-graph-ratchet.mjs).

/**
 * DOES A MID-RUN GATE'S CONTINUE STILL WAIT FOR ITS RENDERER? (cinatra#3380.)
 *
 * A mid-run gate's field renderer writes its answer into the surface's buffer
 * through `onChange`, and the surface's own Continue sends that buffer. A
 * renderer that offers a choice (a list the person picks one row of) writes
 * nothing until the person picks, and nothing is picked for them. A Continue
 * that is available before the pick resumes the run with no answer at all.
 *
 * THE DECLARATION IS THE GATE'S, IN THE SCHEMA'S OWN `x-` NAMESPACE. A gate
 * property whose schema carries `"x-required": true` is a value the gate's
 * renderer must produce before the Continue may send. This is the same hint the
 * setup road already writes on a required field's own schema and the schema
 * field renderer already reads (cinatra#3582); here it is read on the
 * properties of a mid-run gate's schema. Both input-schema roads copy `x-` keys
 * verbatim, so a pack declares it in its step's `inputMessageSchema` and no
 * other place has to change.
 *
 * Ignore the object-level required list. Some gates require fields that
 * the renderer never writes, which would leave Continue disabled.
 *
 * The same reading of "nothing" as the setup road (`isBlankSubValue` in
 * schema-field-renderer.tsx, `isBlankSetupValue` in review-task-actions.ts):
 * absent, null, a string that trims to empty, or an empty list. `0` and `false`
 * are answers. A property that declares a `default` is answered by that default
 * (cinatra#3452) and holds nothing.
 *
 * Only the answer counts — for the Continue the buffer the renderer wrote, for
 * the published submit that buffer with the caller's own value over it, read
 * before the host adds approved, approvedAt and userResponse — never the
 * gate's own current values: those are what the run handed the screen, not an
 * answer the person gave on it. What released the Continue is also what is
 * sent: `withDeclaredRendererValues` puts each declared key of that answer back
 * over the host's fields.
 *
 * Generic by construction: it reads a schema and a buffer, never a renderer id
 * or an agent name. A gate that declares nothing is held by nothing.
 *
 * A gate that carries a DRAWING HINT (`gateDrawingHint`: the pause's schema
 * under GATE_DRAWING_HINT, cinatra#5951) is out of the rule on the run panel,
 * the card and the published submit (the stepper draws no presentation-hint
 * branch): such a gate is drawn through the generic dispatch renderer, which
 * writes nothing into the buffer, so a hold would never be released. The run
 * panel and the card choose that branch by the same reading.
 */

function isBlankRendererValue(value: unknown): boolean {
  if (value === undefined || value === null) return true;
  if (typeof value === "string") return value.trim() === "";
  if (Array.isArray(value)) return value.length === 0;
  return false;
}

/** The property keys a gate's schema declares its renderer must produce. */
export function gateRequiredRendererKeys(
  schema: Record<string, unknown> | null | undefined,
): string[] {
  if (!schema || typeof schema !== "object") return [];
  const properties = (schema as { properties?: unknown }).properties;
  if (!properties || typeof properties !== "object" || Array.isArray(properties)) {
    return [];
  }
  const keys: string[] = [];
  for (const [key, declared] of Object.entries(properties as Record<string, unknown>)) {
    if (!declared || typeof declared !== "object" || Array.isArray(declared)) continue;
    const property = declared as Record<string, unknown>;
    if (property["x-required"] !== true) continue;
    if (Object.prototype.hasOwnProperty.call(property, "default")) continue;
    keys.push(key);
  }
  return keys;
}

/**
 * `true` while the gate declares a value its renderer must produce and the
 * renderer has not yet written one into `buffered`.
 */
export function gateAwaitsRendererValue(
  schema: Record<string, unknown> | null | undefined,
  buffered: Record<string, unknown> | null | undefined,
): boolean {
  const keys = gateRequiredRendererKeys(schema);
  if (keys.length === 0) return false;
  const written = buffered ?? {};
  return keys.some((key) =>
    isBlankRendererValue(
      Object.prototype.hasOwnProperty.call(written, key) ? written[key] : undefined,
    ),
  );
}

/**
 * THE RENDERER'S OWN VALUE OF A DECLARED KEY IS SENT AS IT WROTE IT
 * (cinatra#3380). Each surface builds its payload with host fields beside the
 * renderer's buffer: `approved` and `approvedAt`, and on the published submit a
 * `userResponse` of its own. A gate may declare one of those names as a value
 * its renderer must produce, and then the renderer's write is what released the
 * Continue. So each declared key that `written` holds with a value that is not
 * blank is put back over the built payload, after every host field. A declared
 * key that `written` does not hold keeps what the host built. A gate that
 * declares nothing gets the same payload object back.
 */
export function withDeclaredRendererValues(
  schema: Record<string, unknown> | null | undefined,
  written: Record<string, unknown> | null | undefined,
  payload: Record<string, unknown>,
): Record<string, unknown> {
  const keys = gateRequiredRendererKeys(schema);
  if (keys.length === 0 || !written) return payload;
  let sent = payload;
  for (const key of keys) {
    if (!Object.prototype.hasOwnProperty.call(written, key)) continue;
    const value = written[key];
    if (isBlankRendererValue(value)) continue;
    // A value that is no text is no words. Where it is named, the words of the payload hold it (cinatra#8711).
    if (key === "userResponse" && typeof value !== "string" && Object.hasOwn((payload as GatePayload)[ANSWERED_FIELDS] ?? {}, key)) continue;
    if (sent === payload) sent = { ...payload };
    sent[key] = value;
  }
  return sent;
}

/**
 * THE DRAWING HINT OF A PAUSED STEP (cinatra#5951), or null. It is read from the
 * pause's own road, its schema under GATE_DRAWING_HINT, which only the host
 * writes, from the step's own message. It is never read from the gate's current
 * values: those carry the run's inputs and a step's data, keys an agent's author
 * named. A question about one of the outer agent's inputs (a setup question)
 * has none, whatever its schema holds.
 *
 * The host writes the key on every step pause, the hint or null. A pause without
 * the key has no hint: no other place is read (cinatra#5971).
 */
export function gateDrawingHint(gate: {
  inputSchema: unknown;
  reviewTaskId: string;
  /** The gate's data. Never read here. */
  currentValues?: unknown;
}): GateDrawingHint | null {
  return isSetupGateTaskId(gate.reviewTaskId) ? null : readGateDrawingHint(gate.inputSchema);
}

/** `true` when a gate carries a drawing hint (`gateDrawingHint`). Such a gate is out of the rule above. */
export function gateCarriesPresentationHint(gate: {
  inputSchema: unknown;
  reviewTaskId: string;
  currentValues?: unknown;
}): boolean {
  return gateDrawingHint(gate) !== null;
}

// ---------------------------------------------------------------------------
// A schema-drawn gate that asks for fields of its own (cinatra#4244)
// ---------------------------------------------------------------------------

/**
 * Keys every approval payload carries; a schema naming only these asks nothing.
 * `choiceRetryRecord` is the key a Try again is recorded under
 * (`CHOICE_RETRY_RECORD_KEY`, orchestrator-gate-predicate.ts, which this module
 * does not import): a form never draws a field of this name, so no answer of a
 * form is recorded in the shape of a Try again (cinatra#6050).
 */
const APPROVAL_BOOKKEEPING_KEYS: ReadonlySet<string> = new Set(["approved", "approvedAt", "choiceRetryRecord"]);

function isPlainSchemaObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

/**
 * What an object-typed gate schema on the schema-field fallback asks for
 * (cinatra#4244).
 *
 *  - `not-object`: the schema is not an object schema; this reading does not
 *    apply and the gate keeps the road it had.
 *  - `bare`: a well-formed object schema that declares no visible field other
 *    than the `approved` / `approvedAt` bookkeeping keys. It is a step
 *    confirmation: nothing to fill, a Continue alone.
 *  - `fields`: a well-formed object schema that declares visible fields - a
 *    WayFlow InputMessageNode such as "Pick the brand voice" declaring
 *    `brandVoice`. `fields` lists them in declaration order. `renderSchema` is
 *    the schema the fallback draws: without the bookkeeping keys (they are
 *    never the reader's to fill) and without `x-renderer`, with `required`
 *    holding every declared-required visible field that declares no
 *    `default` - from the schema's `required` list and from a field's own
 *    `x-required: true` - so the drawn form holds its Continue until those
 *    values are written (design V.1). A value with a default is answered by it
 *    and never held.
 *  - `malformed`: an object schema whose declaration cannot be read safely,
 *    at ANY depth (`isWellFormedFieldSchema`) - `properties` present but not
 *    a map, a property or array `items` that is not a schema object,
 *    `required` present but not a list of names, a non-boolean `x-hidden` /
 *    `x-required`, nesting deeper than `MAX_SCHEMA_DEPTH` - and a gate schema
 *    with no `properties` whose `required` list names any value (the card has
 *    no field to write it into), or whose `required` list names anything that
 *    is not a declared property (a nested object's `required` must name a
 *    visible declared property). It is refused: it is neither a bare
 *    confirmation (that would send an approval for a gate nobody could read)
 *    nor drawable (a property that is not a schema cannot be drawn).
 *
 * Field names are agent-declared, so the maps built here have no prototype:
 * a field named `__proto__` stays an own field and is never the prototype
 * setter.
 */
export type SchemaFieldGateReading =
  | { kind: "not-object" }
  | { kind: "bare" }
  | { kind: "malformed" }
  | { kind: "fields"; fields: string[]; renderSchema: Record<string, unknown> };

/** Deeper nesting than this is refused as malformed (fail closed, no unbounded walk). */
const MAX_SCHEMA_DEPTH = 16;

/**
 * Whether a declared field schema can be read safely, at every depth: a plain
 * object; `properties`, when present, a map whose members are all
 * well-formed; `items`, when present, a well-formed schema; `required`, when
 * present, a list of names; `x-hidden` / `x-required`, when present, booleans.
 */
function isWellFormedFieldSchema(sub: unknown, depth: number): boolean {
  if (depth > MAX_SCHEMA_DEPTH || !isPlainSchemaObject(sub)) return false;
  const hidden = sub["x-hidden"];
  const xReq = sub["x-required"];
  if (hidden !== undefined && typeof hidden !== "boolean") return false;
  if (xReq !== undefined && typeof xReq !== "boolean") return false;
  const required = sub.required;
  if (required !== undefined && (!Array.isArray(required) || !required.every((n) => typeof n === "string"))) {
    return false;
  }
  const properties = sub.properties;
  if (properties !== undefined) {
    if (!isPlainSchemaObject(properties)) return false;
    for (const member of Object.values(properties)) {
      if (!isWellFormedFieldSchema(member, depth + 1)) return false;
    }
    // A nested required name must name a VISIBLE declared property: the drawn
    // object checks it on the press, and a name no field can write would hold
    // the gate forever (cinatra#4244).
    for (const name of (required as string[] | undefined) ?? []) {
      if (!Object.prototype.hasOwnProperty.call(properties, name)) return false;
      if ((properties[name] as Record<string, unknown>)["x-hidden"] === true) return false;
    }
  }
  if (Object.prototype.hasOwnProperty.call(sub, "items") && !isWellFormedFieldSchema(sub.items, depth + 1)) {
    return false;
  }
  return true;
}

/** An own-property read: a plain `obj[key]` reads the prototype for `__proto__`. */
function ownValue(obj: Record<string, unknown>, key: string): unknown {
  return Object.prototype.hasOwnProperty.call(obj, key) ? obj[key] : undefined;
}

/** An own-property write: a plain `obj[key] = v` calls the prototype setter for `__proto__`. */
function setOwn(obj: Record<string, unknown>, key: string, value: unknown): void {
  Object.defineProperty(obj, key, { value, enumerable: true, writable: true, configurable: true });
}

/** Thrown when an answer holds a number JSON cannot carry (it would reach the flow as null). */
export class NonFiniteAnswerError extends Error {
  constructor(field: string) {
    super(`The answer to "${field}" is not a finite number.`);
    this.name = "NonFiniteAnswerError";
  }
}

function holdsNonFiniteNumber(value: unknown, depth = 0): boolean {
  if (typeof value === "number") return !Number.isFinite(value);
  // Too deep to read is refused, never waved through.
  if (depth > MAX_SCHEMA_DEPTH) return true;
  if (Array.isArray(value)) return value.some((v) => holdsNonFiniteNumber(v, depth + 1));
  if (isPlainSchemaObject(value)) {
    return Object.values(value).some((v) => holdsNonFiniteNumber(v, depth + 1));
  }
  return false;
}

export function readSchemaFieldGate(schema: unknown): SchemaFieldGateReading {
  if (!isPlainSchemaObject(schema) || schema.type !== "object") return { kind: "not-object" };
  const { properties, required } = schema;
  if (properties === undefined) {
    if (required === undefined) return { kind: "bare" };
    return Array.isArray(required) && required.length === 0
      ? { kind: "bare" }
      : { kind: "malformed" };
  }
  if (!isPlainSchemaObject(properties)) return { kind: "malformed" };
  if (
    required !== undefined &&
    (!Array.isArray(required) || !required.every((n) => typeof n === "string"))
  ) {
    return { kind: "malformed" };
  }
  for (const name of (required as string[] | undefined) ?? []) {
    if (!Object.prototype.hasOwnProperty.call(properties, name)) return { kind: "malformed" };
  }
  const kept = Object.create(null) as Record<string, Record<string, unknown>>;
  const fields: string[] = [];
  const xRequired: string[] = [];
  for (const [name, sub] of Object.entries(properties)) {
    if (!isWellFormedFieldSchema(sub, 1)) return { kind: "malformed" };
    const member = sub as Record<string, unknown>;
    const hidden = member["x-hidden"];
    const xReq = member["x-required"];
    if (APPROVAL_BOOKKEEPING_KEYS.has(name)) continue;
    setOwn(kept, name, member);
    if (hidden === true) continue;
    fields.push(name);
    if (xReq === true) xRequired.push(name);
  }
  if (fields.length === 0) return { kind: "bare" };
  const held = (name: string) =>
    fields.includes(name) &&
    !Object.prototype.hasOwnProperty.call(ownValue(kept, name) as object, "default");
  const requiredNames: string[] = [];
  for (const name of [...((required as string[] | undefined) ?? []), ...xRequired]) {
    if (held(name) && !requiredNames.includes(name)) requiredNames.push(name);
  }
  const { "x-renderer": _xr, properties: _p, required: _r, ...rest } = schema;
  void _xr;
  void _p;
  void _r;
  return {
    kind: "fields",
    fields,
    renderSchema: { ...rest, type: "object", properties: kept, required: requiredNames },
  };
}

/**
 * THE FORM A PAUSED GATE'S DECLARED FIELDS ARE DRAWN FROM (cinatra#4244,
 * cinatra#6168). A gate that is not a setup gate, reaches a surface on the
 * schema-field fallback and declares fields of its own is drawn by the fallback
 * from its reading's `renderSchema` (no bookkeeping keys, the declared required
 * values folded into `required`), inside `GateContinueHoldContext`: one frame
 * around the declared fields and a Continue held until every declared value is
 * written (design V.1). Every surface that mounts the fallback (the stepper,
 * the run card, the conversation card) reads it here, so the hold reads the
 * same on each. Any other gate answers `null` and is drawn as before.
 */
export function fallbackGateFieldsSchema(gate: {
  xRenderer: string | null | undefined;
  reviewTaskId: string;
  schema: unknown;
}): Record<string, unknown> | null {
  if (typeof gate.xRenderer !== "string" || !isSchemaFieldFallbackRenderer(gate.xRenderer)) return null;
  if (isSetupGateTaskId(gate.reviewTaskId)) return null;
  const reading = readSchemaFieldGate(gate.schema);
  return reading.kind === "fields" ? reading.renderSchema : null;
}

// ---------------------------------------------------------------------------
// The form of a schema-drawn gate as catalogue fields (cinatra#5649)
// ---------------------------------------------------------------------------

/**
 * Whether a text field is drawn as a text area rather than a one-line input,
 * for the form of a gate as catalogue fields (`readSchemaFieldGateForm`).
 *
 * A SECOND COPY of one rule: the schema-field renderer
 * (`schema-field-renderer.tsx`) keeps its own private `isLikelyMultiline`,
 * because server code must not import that client file. The table test
 * `__tests__/form-step-surface-answer-5649.test.ts` draws the real generic
 * form and holds the two equal over every branch of the rule; a change to
 * either copy alone turns it red.
 */
export function isLikelyMultiline(schema: Record<string, unknown>): boolean {
  const explicit = (schema as { ["x-multiline"]?: boolean })["x-multiline"];
  if (typeof explicit === "boolean") return explicit;
  // `format: "multiline"` is the OAS-authorable spelling of the same hint.
  // Both inputSchema pipelines (oas-compiler.ts step 7 and
  // input-schema-resolver.ts deriveFullSchemaFromOas) propagate `format`
  // verbatim from StartNode inputs, so an extension OAS can opt a prose
  // field (e.g. blog-pipeline-agent's `brief`) into textarea rendering
  // without new plumbing. Unrecognized formats are inert everywhere else:
  // the uri/email branches of the renderer match exact values and
  // jsonSchemaToZod ignores `format` entirely.
  if ((schema as { format?: string }).format === "multiline") return true;
  const description = (schema as { description?: string }).description ?? "";
  return description.length > 80;
}

/**
 * The keys of a gate schema its form as catalogue fields reads; any other key
 * gives no such form. `x-renderer` names the gate's renderer and the host's
 * list of run inputs it withholds is a note about the gate's values, its mark of
 * a review step one about the gate; the generic form draws none of them.
 */
const FORM_GATE_SCHEMA_KEYS: ReadonlySet<string> = new Set([
  "type",
  "properties",
  "required",
  "title",
  "description",
  "$schema",
  "additionalProperties",
  "x-renderer",
  GATE_KEYS_NOT_FROM_RUN_INPUTS,
  GATE_OF_REVIEW_STEP,
  GATE_SIGNED_CHOICE_NODE,
]);

/**
 * The keys a field of each type may carry; any other key (an enum, a bound, a
 * default, a placeholder, a hidden flag, a renderer of its own) gives no such
 * form, and so does any other type: a number or a whole number among them,
 * whose generic input is the browser's own number input.
 */
const FORM_GATE_FIELD_KEYS: ReadonlyMap<unknown, readonly string[]> = new Map([
  ["string", ["type", "title", "description", "format", "x-multiline", "x-required", "readOnly", "oneOf"]],
  ["boolean", ["type", "title", "description", "x-required"]],
]);

const isAbsentOrText = (v: unknown): v is string | undefined => v === undefined || typeof v === "string";
const hasAnyKey = (o: Record<string, unknown>, keys: readonly string[]): boolean => keys.some((k) => Object.prototype.hasOwnProperty.call(o, k));

/**
 * The declared answers of a decision (cinatra#6390): a string field's own
 * `oneOf`, a list in which every answer carries a text `const` (its value) and
 * may carry a `title` (its label). Null for any other field. `exact` marks an
 * answer that is exactly `{ const, title }` with two texts, the one form the
 * form reader draws. The form reader and the server's check of an answer read
 * the answers alike.
 */
function readDeclaredAnswers(sub: Record<string, unknown>): { value: string; label: string; exact: boolean }[] | null {
  const answers = ownValue(sub, "oneOf");
  if (ownValue(sub, "type") !== "string" || !Array.isArray(answers) || answers.length === 0) return null;
  const out: { value: string; label: string; exact: boolean }[] = [];
  for (const answer of answers as unknown[]) {
    if (!isPlainSchemaObject(answer)) return null;
    const value = ownValue(answer, "const");
    const title = ownValue(answer, "title");
    if (typeof value !== "string") return null;
    out.push({ value, label: typeof title === "string" ? title : value, exact: Object.keys(answer).length === 2 && typeof title === "string" });
  }
  return out;
}

/** Whether the schema's property `name` declares answers (`readDeclaredAnswers`): a decision (cinatra#6390). */
const isDecisionProperty = (properties: unknown, name: string): boolean => {
  const sub = isPlainSchemaObject(properties) ? ownValue(properties, name) : undefined;
  return isPlainSchemaObject(sub) && readDeclaredAnswers(sub) !== null;
};

/** Whether the schema's property `name` is a read-only fact (`readOnly: true`): shown, never asked, never an answer. */
const isFactProperty = (properties: unknown, name: string): boolean => {
  const sub = isPlainSchemaObject(properties) ? ownValue(properties, name) : undefined;
  return isPlainSchemaObject(sub) && ownValue(sub, "readOnly") === true;
};

function readGateFormField(
  name: string,
  sub: Record<string, unknown>,
  required: boolean,
  value: unknown,
): FormStepEntry | null {
  const type = ownValue(sub, "type");
  const allowed = FORM_GATE_FIELD_KEYS.get(type);
  if (allowed === undefined || Object.keys(sub).some((key) => !allowed.includes(key))) return null;
  const title = ownValue(sub, "title");
  const description = ownValue(sub, "description");
  if (!isAbsentOrText(title) || !isAbsentOrText(description)) return null;
  const common = {
    name,
    label: resolveFieldLabel(name, title, description),
    description: description ? description : null,
    required,
  };
  const seed = value === undefined || value === null ? null : value;
  if (type === "boolean") return typeof seed === "boolean" ? { ...common, kind: "boolean", seed } : null;
  // A READ-ONLY FACT: `readOnly: true`, drawn as its label over the value the
  // gate gives it, as text. It is never answered.
  if (ownValue(sub, "readOnly") !== undefined) {
    if (ownValue(sub, "readOnly") !== true || hasAnyKey(sub, ["format", "x-multiline", "x-required", "oneOf"])) return null;
    if (seed !== null && typeof seed !== "string") return null;
    return { ...common, required: false, kind: "fact", seed: typeof seed === "string" ? seed : "" };
  }
  // THE DECISION (cinatra#6390): `oneOf` of its answers (readDeclaredAnswers),
  // with `x-required: true` and no answer given in advance, so nothing is
  // chosen for the person. The form builder refuses an answer whose value is
  // blank once trimmed, so such a declaration keeps the generic form.
  if (ownValue(sub, "oneOf") !== undefined) {
    const answers = readDeclaredAnswers(sub);
    if (answers === null || answers.some((a) => !a.exact)) return null;
    if (ownValue(sub, "x-required") !== true || !required || seed !== null || hasAnyKey(sub, ["format", "x-multiline"])) return null;
    return { ...common, kind: "decision", seed: null, options: answers.map(({ value, label }) => ({ value, label })) };
  }
  const format = ownValue(sub, "format");
  const multiline = ownValue(sub, "x-multiline");
  if (format !== undefined && format !== "multiline") return null;
  if (multiline !== undefined && typeof multiline !== "boolean") return null;
  if (seed !== null && typeof seed !== "string") return null;
  return { ...common, kind: isLikelyMultiline(sub) ? "longText" : "shortText", seed };
}

/**
 * The form of a gate as catalogue fields (cinatra#5649), or null. This is
 * where it is decided whether a paused step gets a form surface, and with
 * which fields.
 *
 * It is read for a gate the schema-field fallback draws (the adapter that is
 * given it dispatches on the renderer). A gate has one when it is a gate of
 * the run (not a setup question), its schema reads as `fields`
 * (`readSchemaFieldGate`), and the generic form asks exactly fields the
 * catalogue draws:
 *  - the schema carries only FORM_GATE_SCHEMA_KEYS, its title and
 *    description texts;
 *  - no field is a bookkeeping key (APPROVAL_BOOKKEEPING_KEYS);
 *  - each field is a string or a boolean carrying only its
 *    FORM_GATE_FIELD_KEYS, its title and description texts, and on a string
 *    a `format` of `multiline` only (a number gives no form);
 *  - a string with `readOnly: true` is a read-only fact drawn from the text
 *    the gate gives it; facts come first; a string with `oneOf` of
 *    `{ const, title }` answers and `x-required: true`, with no value given,
 *    is the form's decision (cinatra#6390);
 *  - the value the gate gives a field (`values`, which the generic form
 *    starts its fields with) is one its input holds: a text for a string
 *    (none or null: empty), and a boolean for a boolean. A boolean's value
 *    must be given: the generic form leaves an untouched box out of its
 *    answer, while a drawn box always answers.
 *
 * The fields come in the generic form's order (the required ones first, then
 * the others, each in the schema's order), with its labels
 * (`resolveFieldLabel`), its text areas (`isLikelyMultiline`) and its required
 * fields (those it holds its Continue on while blank). The heading and the
 * description are the gate's own, where the generic form draws them.
 */
export function readSchemaFieldGateForm(gate: {
  schema: unknown;
  values: unknown;
  reviewTaskId: string;
}): FormStep | null {
  if (isSetupGateTaskId(gate.reviewTaskId)) return null;
  const reading = readSchemaFieldGate(gate.schema);
  if (reading.kind !== "fields") return null;
  const schema = gate.schema as Record<string, unknown>;
  // The drawing hint key (cinatra#5951) is admitted only when null: the host
  // writes it on every step pause, and null is its mark of a step without a
  // hint, so such a step keeps its form. A real hint is not admitted: that step
  // is drawn by its hint, not by a form, as before the key existed.
  const formKey = (key: string) =>
    FORM_GATE_SCHEMA_KEYS.has(key) || (key === GATE_DRAWING_HINT && schema[GATE_DRAWING_HINT] === null);
  if (Object.keys(schema).some((key) => !formKey(key))) return null;
  const title = ownValue(schema, "title");
  const description = ownValue(schema, "description");
  if (!isAbsentOrText(title) || !isAbsentOrText(description)) return null;
  const properties = schema.properties as Record<string, Record<string, unknown>>;
  // A bookkeeping key is never the reader's to fill: a gate that declares one gets no form.
  for (const name of Object.keys(properties)) {
    if (APPROVAL_BOOKKEEPING_KEYS.has(name)) return null;
  }
  // Every declared property is a field the generic form draws (none is hidden).
  if (reading.fields.length !== Object.keys(properties).length) return null;
  const values = isPlainSchemaObject(gate.values) ? gate.values : {};
  const required = reading.renderSchema.required as string[];
  // The facts first, read before anything is asked, then the generic form's order.
  const isFact = (name: string) => ownValue(ownValue(properties, name) as Record<string, unknown>, "readOnly") === true;
  const asked = [...reading.fields.filter((name) => required.includes(name)), ...reading.fields.filter((name) => !required.includes(name))];
  const order = [...reading.fields.filter(isFact), ...asked.filter((name) => !isFact(name))];
  const fields: FormStepEntry[] = [];
  for (const name of order) {
    const field = readGateFormField(
      name,
      ownValue(properties, name) as Record<string, unknown>,
      required.includes(name),
      ownValue(values, name),
    );
    if (field === null) return null;
    fields.push(field);
  }
  const placeholder = hitlRendererFieldName(undefined);
  const label = resolveFieldLabel(placeholder, title, description);
  const drawsHeading = label !== resolveFieldLabel(placeholder);
  return {
    heading: drawsHeading ? label : null,
    description: drawsHeading && description ? description : null,
    fields,
  };
}

/**
 * The approval payload for a non-setup gate whose fields the schema-field
 * fallback draws (cinatra#4244).
 *
 * `next` is what the drawn object field submits: the object of its declared
 * fields (blank optional values left out), or `undefined`.
 *
 *  - The approval is `{ ...answer, approved: true, approvedAt }`; the
 *    bookkeeping keys are always the approval's own.
 *  - EVERY declared answer reaches the flow. The server forwards
 *    `userResponse` to the paused WayFlow node as its resume text, and without
 *    it the node is handed "[Approved by operator]" in place of the answer.
 *    When the gate asks for exactly one field, declared as a string, and the
 *    answer is a string, that text is the resume text verbatim (the
 *    convention the idea-selection renderer follows for its one output), JSON-
 *    looking or not. Any
 *    other answer - a list, a number, a boolean, an object, or several
 *    fields - is sent as one JSON object of the declared fields that were
 *    answered (a blank text or an empty list is not an answer), the
 *    structured round-trip the server parses back into the submitted values.
 *    A read-only fact (`readOnly: true`, cinatra#5851) is never an answer and
 *    is not counted: a gate of facts and one text field resumes with that
 *    text verbatim.
 *  - A number that is not finite cannot travel as JSON (it would reach the
 *    flow as `null`): the payload is refused with `NonFiniteAnswerError`.
 *  - No declared field answered: no resume text, so the flow receives the
 *    approval marker, as the Continue-only card sent for this gate.
 *  - `ANSWERED_FIELDS` names the fields that were answered, with their values.
 *    The server records those (`readGateAnswer`, cinatra#8711).
 *  - A `userResponse` the answer already carries is kept as it is, unless the
 *    gate asks for a field of that name: then it is that field's answer.
 *  - A schema that is not read as `fields` adds no resume text.
 */
export function buildSchemaFieldGatePayload(args: {
  schema: unknown;
  next: unknown;
  now?: string;
}): Record<string, unknown> {
  const answer = isPlainSchemaObject(args.next) ? args.next : {};
  const payload: Record<string, unknown> = {
    ...answer,
    approved: true,
    approvedAt: args.now ?? new Date().toISOString(),
  };
  const asked = askedFields(args.schema);
  if (typeof answer.userResponse === "string" && !asked.includes("userResponse")) return payload;
  const answered: Record<string, unknown> = {}; // A plain object: a server action takes no other.
  for (const name of asked) {
    const value = ownValue(answer, name);
    if (value === undefined || value === null) continue;
    if (typeof value === "string" && value.trim() === "") continue;
    if (Array.isArray(value) && value.length === 0) continue;
    if (holdsNonFiniteNumber(value)) throw new NonFiniteAnswerError(name);
    setOwn(answered, name, value);
  }
  const names = Object.keys(answered);
  if (names.length === 0) return payload;
  const text = oneTextField(args.schema);
  const value = text === null ? undefined : ownValue(answered, text);
  payload.userResponse = typeof value === "string" ? value : JSON.stringify(answered);
  return { ...payload, [ANSWERED_FIELDS]: answered };
}

/** The fields a gate asks for. A read-only fact is shown, never asked: it is no answer and does not count. */
function askedFields(schema: unknown): string[] {
  const reading = readSchemaFieldGate(schema);
  return reading.kind === "fields" ? reading.fields.filter((name) => !isFactProperty(reading.renderSchema.properties, name)) : [];
}

/** The one field a gate asks for, when that is a text; the text the run resumes with is then its answer, word for word. */
function oneTextField(schema: unknown): string | null {
  const [only, ...more] = askedFields(schema);
  if (only === undefined || more.length > 0) return null;
  const sub = ownValue((schema as { properties: Record<string, unknown> }).properties, only) as { type?: unknown };
  return sub.type === "string" ? only : null;
}

/**
 * What the person gave, without the stamp of the approval. A declared `approved` is read from `own`, the values before the
 * stamp. A stamp always says true, so another value beside it is the person's.
 */
function withoutApprovalStamp(values: Record<string, unknown>, own: Record<string, unknown>): Record<string, unknown> {
  if (values.approvedAt === undefined) return values;
  const { approved, approvedAt: _approvedAt, ...given } = values;
  void _approvedAt;
  return { ...given, approved: approved === true ? ownValue(own, "approved") : approved };
}

/** The given values whose names the gate's schema declares, for a sender that builds its own words (cinatra#8711). */
function declaredAnswers(schema: unknown, values: Record<string, unknown>, own: Record<string, unknown> = {}): Record<string, unknown> | null {
  if (readSchemaFieldGate(schema).kind === "not-object" || !isPlainSchemaObject((schema as Record<string, unknown>).properties)) return null;
  const properties = (schema as { properties: Record<string, unknown> }).properties;
  const named: Record<string, unknown> = {}; // A plain object, as above.
  for (const [name, value] of Object.entries(withoutApprovalStamp(values, own))) {
    if (Object.hasOwn(properties, name) && !isBlankRendererValue(value) && !isFactProperty(properties, name)) setOwn(named, name, value);
  }
  return Object.keys(named).length === 0 ? null : named;
}

// ---------------------------------------------------------------------------
// The answer of a declared decision, checked where the answer is accepted (cinatra#6390)
// ---------------------------------------------------------------------------

/** The fields of a gate's schema that declare answers (`readDeclaredAnswers`), and which of them are required. */
function declaredDecisions(schema: unknown): { reading: { fields: string[]; required: string[]; properties: Record<string, unknown> }; decisions: { name: string; answers: { value: string }[] }[] } | null {
  const reading = readSchemaFieldGate(schema);
  if (reading.kind !== "fields") return null;
  const properties = reading.renderSchema.properties as Record<string, Record<string, unknown>>;
  const decisions: { name: string; answers: { value: string }[] }[] = [];
  for (const name of reading.fields) {
    const answers = readDeclaredAnswers(ownValue(properties, name) as Record<string, unknown>);
    if (answers !== null) decisions.push({ name, answers });
  }
  return decisions.length === 0 ? null : { reading: { fields: reading.fields, required: reading.renderSchema.required as string[], properties }, decisions };
}

/**
 * Why a gate's schema that declares a decision cannot be read as one, or null
 * (cinatra#6455). A property that is a string with its own `oneOf` declares a
 * decision. Such a declaration that the reader cannot read is not a gate
 * without a decision: the step's answer is refused with this reason. The
 * reasons: the schema as a whole cannot be read (`readSchemaFieldGate`), the
 * `oneOf` is not a list of answers, or an answer is not an object whose
 * `const` is a text.
 */
export function decisionDeclarationFault(schema: unknown): string | null {
  if (!isPlainSchemaObject(schema) || !isPlainSchemaObject(schema.properties)) return null;
  // The members are read by position; their names only name a reason.
  const names = Object.keys(schema.properties);
  const members = Object.values(schema.properties);
  const declaring = members
    .map((sub, at) => ({ sub, at }))
    .filter(({ sub }) => isPlainSchemaObject(sub) && ownValue(sub, "type") === "string" && ownValue(sub, "oneOf") !== undefined);
  if (declaring.length === 0) return null;
  if (readSchemaFieldGate(schema).kind !== "fields") return "the step's schema cannot be read";
  for (const { sub, at } of declaring) {
    const answers = ownValue(sub as Record<string, unknown>, "oneOf");
    if (!Array.isArray(answers) || answers.length === 0) return `"${names[at]}" declares no list of answers`;
    if (readDeclaredAnswers(sub as Record<string, unknown>) === null) return `"${names[at]}" declares an answer whose value is not a text`;
  }
  return null;
}

/**
 * Structural equality of two JSON values: texts, numbers, booleans and null by
 * value, arrays by position, objects by their own keys whatever the order. The
 * answer is parsed from JSON, so a structured fact sent back is never the same
 * reference as the stored one (cinatra#6455).
 */
function jsonValuesEqual(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (Array.isArray(a) || Array.isArray(b)) {
    if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
    return a.every((item, at) => jsonValuesEqual(item, b[at]));
  }
  if (!isPlainSchemaObject(a) || !isPlainSchemaObject(b)) return false;
  const keys = Object.keys(a);
  if (keys.length !== Object.keys(b).length) return false;
  return keys.every(
    (key) => Object.prototype.hasOwnProperty.call(b, key) && jsonValuesEqual(ownValue(a, key), ownValue(b, key)),
  );
}

/**
 * Whether a fact a caller sent back is the value the gate gave it (cinatra#6455).
 * A fact the gate gave no value is drawn empty, so an empty text or null is
 * that value. A structured fact is compared by its content.
 */
function factSentUnchanged(sent: unknown, given: unknown): boolean {
  if (given === undefined || given === null) return sent === "" || sent === null;
  return jsonValuesEqual(sent, given);
}

/**
 * The schema a paused flow step is drawn and answered by: its `schema`, else its
 * `inputMessageSchema`, else none. The pause (execution.ts) and the decision
 * check of every resume road read a step through this one rule, so a decision
 * declared under either name is checked (cinatra#6390).
 */
export function pausedStepSchema(
  step: { schema?: Record<string, unknown> | null; inputMessageSchema?: Record<string, unknown> | null } | null | undefined,
): Record<string, unknown> | null {
  return step?.schema ?? step?.inputMessageSchema ?? null;
}

/** Whether a step's schema declares a decision: a field whose `oneOf` declares answers (cinatra#6390). */
export function schemaDeclaresDecision(schema: unknown): boolean {
  return declaredDecisions(schema) !== null || decisionDeclarationFault(schema) !== null;
}

/** The refusal of a resume after a stop at a step that still waits for a pick, with what a person can do. */
export const CHOICE_STOP_RESUME_REFUSAL =
  "This run was stopped while a step waited for a pick, and resuming it would answer that step with no pick. Start the run again to answer it.";

/** The same for a step that still waits for a decision. */
export const DECISION_STOP_RESUME_REFUSAL =
  "This run was stopped while a step waited for a decision. Start a new run to answer it.";

/**
 * Why the text a road sends into a paused step does not answer the step's
 * declared decision, or null (cinatra#6390). `schema` is the gate's own stored
 * schema; `resumeText` is the text the flow receives.
 *
 * It reads, in the schema, each field that declares answers
 * (`readDeclaredAnswers`), whatever screen draws the step. The text is read
 * as it is: as the JSON object of the answered fields, or as the one field's
 * text when the gate has one field. Any
 * other text (the approval marker, a plain note) answers nothing. Then a
 * declared decision takes exactly one of its declared answers: a value that is
 * not a text, is blank once trimmed (also when it is declared) or is not one
 * of them is refused; a required decision with no value is refused.
 *
 * The flow receives the step's facts as the step declared them (cinatra#6455):
 * an answer read as a JSON object that names a property the schema does not
 * declare is refused, and so is one that sends back a read-only fact
 * (`readOnly: true`) with a value other than the one the gate gave it
 * (`gateValues`, the gate's stored values). A declaration that cannot be read
 * as a decision (`decisionDeclarationFault`) refuses every answer with its
 * reason. It adds no other rule about the other fields: what an answer means
 * for the flow is the agent's business.
 */
export function declaredDecisionRefusal(schema: unknown, resumeText: string | null, gateValues?: unknown): string | null {
  const fault = decisionDeclarationFault(schema);
  if (fault !== null) return `the step's decision cannot be read: ${fault}`;
  const declared = declaredDecisions(schema);
  if (declared === null) return null;
  const { reading, decisions } = declared;
  const text = typeof resumeText === "string" && resumeText.trim() !== "" ? resumeText : null;
  let answer: Record<string, unknown> = {};
  if (text !== null) {
    let parsed: unknown = undefined;
    try {
      parsed = JSON.parse(text);
    } catch {
      parsed = undefined;
    }
    if (isPlainSchemaObject(parsed)) answer = parsed;
    else if (reading.fields.length === 1) setOwn(answer, reading.fields[0]!, text);
  }
  const given = isPlainSchemaObject(gateValues) ? gateValues : {};
  for (const name of Object.keys(answer)) {
    const sub = ownValue(reading.properties, name);
    if (sub === undefined) return `"${name}" is not a declared property of this step`;
    if (isPlainSchemaObject(sub) && ownValue(sub, "readOnly") === true && !factSentUnchanged(ownValue(answer, name), ownValue(given, name))) {
      return `"${name}" is shown read-only and cannot be changed`;
    }
  }
  for (const { name, answers } of decisions) {
    const value = ownValue(answer, name);
    if (value === undefined) {
      if (reading.required.includes(name)) return `"${name}" has no answer`;
      continue;
    }
    if (typeof value !== "string" || value.trim() === "" || !answers.some((a) => a.value === value)) {
      return `"${name}" is not one of its declared answers`;
    }
  }
  return null;
}

// ---------------------------------------------------------------------------
// A question's answer reaches the run (cinatra#5649)
// ---------------------------------------------------------------------------

const APPROVAL_MARKER = "[Approved by operator]";
const isText = (v: unknown): v is string => typeof v === "string" && v.trim() !== "";

/** A schema that asks for one value that is not an object: `{ type: "string" }` and the like. */
const ONE_VALUE_TYPES: ReadonlySet<unknown> = new Set(["string", "number", "integer", "boolean", "array"]);
const asksForOneValue = (schema: unknown): boolean =>
  isPlainSchemaObject(schema) && ONE_VALUE_TYPES.has(ownValue(schema, "type"));

/**
 * Whether the question declares no field a person fills in: `{}`, or an object
 * schema with none. Drawn without a component it is a text box (`{}`) or a
 * plain Continue, so an answer that is not an object is the person's own text
 * (cinatra#6168).
 */
const declaresNoField = (schema: unknown): boolean => {
  const { kind } = readSchemaFieldGate(schema);
  return kind === "not-object" || kind === "bare";
};

/**
 * Whether the question names a component of its own to draw it; without one it is drawn as a form of its fields.
 * The renderer is the one the gate STORES (`xRenderer`, as the screens read it: a compiled gate keeps it beside its
 * schema), else the schema's own `x-renderer`. The schema-field fallback is the app's own form of the declared
 * fields, not a component of the question's own, though a normalised schema names it in its key (cinatra#6168).
 */
const namesItsComponent = (schema: unknown, xRenderer?: unknown): boolean => {
  const named = isText(xRenderer) ? xRenderer : isPlainSchemaObject(schema) ? ownValue(schema, "x-renderer") : undefined;
  return isText(named) && !isSchemaFieldFallbackRenderer(named);
};

/** Words that answer: text that is not blank and is not the approval marker (the resume text of a press with no answer). */
const isAnswerText = (v: unknown): v is string => isText(v) && v.trim() !== APPROVAL_MARKER;

/**
 * What the form drawn in a component's place holds when the page's own Continue
 * is pressed (cinatra#6168). `untouched`: the person changed nothing, so the
 * press is what it was. `unsendable`: what stands there cannot be sent, and
 * the form says why; nothing is sent.
 */
export type GateBoxAnswer =
  | { kind: "untouched" }
  | { kind: "unsendable" }
  | { kind: "words"; words: string }
  | { kind: "fields"; names: readonly string[]; values: Record<string, unknown> };

/**
 * The buffered values of a gate with the form's own answer laid over them: its
 * words as the resume text, or its fields, a field the person cleared taken
 * out. The approval's own keys are never the form's to write.
 */
export function withGateBoxAnswer(buffered: Record<string, unknown>, answer: GateBoxAnswer): Record<string, unknown> {
  if (answer.kind !== "words" && answer.kind !== "fields") return buffered;
  // The form's answer is named anew where it is put into words (`carryGateAnswer`).
  const { [ANSWERED_FIELDS]: _named, ...others } = buffered as GatePayload;
  void _named;
  if (answer.kind === "words") return { ...others, userResponse: answer.words };
  const isForms = (name: string) => !APPROVAL_BOOKKEEPING_KEYS.has(name);
  const kept = Object.entries(others).filter(([name]) => !isForms(name) || !answer.names.includes(name));
  const given = Object.entries(answer.values).filter(([name]) => isForms(name));
  return Object.fromEntries([...kept, ...given]);
}

/**
 * The payload a run surface sends for a gate, with the person's answer in the
 * text the run resumes with. Every surface passes what it is about to send
 * through here, whichever component drew the question: without a
 * `userResponse` the run would receive the approval marker in place of a
 * chosen "reject" or a typed value.
 *
 *  - A setup question is returned as it is.
 *  - A payload that already carries its words (`userResponse`, or an
 *    `approvalNote`) keeps them. Only where the gate names no component of its
 *    own (`xRenderer`, else its schema's key) and its form asks for a field
 *    named `userResponse` beside another one, that text is one answer of
 *    several and all of them are put into words. A form that stands in for a
 *    missing component answers as that component.
 *  - A `userResponse` that is no text is no words: it is the answer of the field
 *    of that name, when the question asks for one.
 *  - A value that is not an object, given to a question that asks for one value
 *    or declares no field, is the answer itself: a typed text word for word.
 *  - Any other payload keeps its keys and gains the approval with the answer of
 *    the fields the question declares (`buildSchemaFieldGatePayload`).
 *  - Nothing answered: the payload as it is.
 *
 * A text that is sent has the answered fields named beside it, with their values
 * (`ANSWERED_FIELDS`, cinatra#8711), unless the sender did. `own` holds the values before the
 * surface put its approval over them: a declared `approved` is read from there.
 *
 * `attachments` join an answer that is put into words here. A payload that
 * cannot be put into words (a number that is not finite) is returned as it is,
 * and the server refuses it.
 */
export function carryGateAnswer(args: {
  reviewTaskId: string;
  schema: unknown;
  /** The renderer that the gate stores: a compiled gate keeps it beside its schema. */
  xRenderer: string | undefined;
  payload: unknown;
  attachments?: ReadonlyArray<LlmAttachmentRef>;
  own?: Record<string, unknown>;
  now?: string;
}): unknown {
  const { reviewTaskId, schema, attachments = [] } = args;
  if (isSetupGateTaskId(reviewTaskId)) return args.payload;
  const named = isPlainSchemaObject(args.payload) && (args.payload as GatePayload)[ANSWERED_FIELDS] === undefined
    ? declaredAnswers(schema, args.payload, args.own) : null;
  // A declared `approved` is sent as the person gave it, and not as the stamp of the approval.
  const payload = named === null ? args.payload : {
    ...(args.payload as Record<string, unknown>), ...(Object.hasOwn(named, "approved") ? { approved: named.approved } : {}), [ANSWERED_FIELDS]: named,
  };
  const given = isPlainSchemaObject(payload) ? payload : {};
  const asked = askedFields(schema);
  const oneOfSeveral = named !== null && asked.length > 1 && asked.includes("userResponse") && !namesItsComponent(schema, args.xRenderer);
  // Without a text the payload goes as it came: named fields would be put into words, over the note or the approval.
  if ((isText(given.userResponse) && !oneOfSeveral) || isText(given.approvalNote)) return isText(given.userResponse) ? payload : args.payload;
  const attach = (sent: Record<string, unknown>, words: string): Record<string, unknown> =>
    attachments.length === 0 ? sent : { ...sent, userResponse: wrapUserResponseWithAttachments(words, attachments).userResponse };
  if (asksForOneValue(schema) || declaresNoField(schema)) {
    if (isPlainSchemaObject(payload) || isBlankRendererValue(payload) || holdsNonFiniteNumber(payload)) return args.payload;
    const words = typeof payload === "string" ? payload : JSON.stringify(payload);
    return attach({ approved: true, approvedAt: args.now ?? new Date().toISOString(), userResponse: words }, words);
  }
  const { userResponse, ...rest } = given;
  // A text that is left here is blank, unless it is one answer of several.
  const answer = oneOfSeveral || typeof userResponse !== "string" ? given : rest;
  let built: Record<string, unknown>;
  try {
    built = buildSchemaFieldGatePayload({ schema, next: answer, now: args.now });
  } catch {
    return args.payload;
  }
  // What the payload already holds is kept, a declared `approved` included.
  return isText(built.userResponse) ? attach({ ...built, ...answer, userResponse: built.userResponse }, built.userResponse) : args.payload;
}

/** What a surface is about to send: the values, and in a place of their own the fields that were answered. */
type GatePayload = Record<string, unknown> & { [ANSWERED_FIELDS]?: Record<string, unknown> };

/** The two things a surface sends: the values, and the answered fields as an argument of their own (cinatra#8711). */
export function splitGateAnswer<T>(payload: T): { values: T; answeredFields: Record<string, unknown> | undefined } {
  if (!isPlainSchemaObject(payload)) return { values: payload, answeredFields: undefined };
  const { [ANSWERED_FIELDS]: answeredFields, ...values } = payload as GatePayload;
  return { values: values as T, answeredFields };
}

/**
 * The server's side of the same rule: the values to resume a gate with, or
 * `GateAnswerMissingError`. `schema` and `xRenderer` are the question the server
 * stored at the pause (the gate's own renderer, else the one its schema names),
 * never the caller's copy.
 *
 *  - Words (`userResponse`, or an `approvalNote`) are an answer. The approval
 *    marker is not, in either field. The words are read as they are: a text
 *    that is JSON is a text (cinatra#7570).
 *  - Values that hold an answer to a declared field, without words, are refused
 *    on every gate: the answer would be lost and the marker sent in its place.
 *    So is a value that is not an object on a question without fields: it can
 *    only be the person's own text. Values under names on such a question keep
 *    the plain approve: the stored question does not say whether they are an
 *    answer or what its component holds.
 *  - A question that is drawn as the form of its fields: a press without an
 *    answer is refused while a required field has none, or when the question
 *    cannot be read. Where every field may stay empty, the run receives `{}`,
 *    "nothing was filled in", and not an approval.
 *  - A question that names its own component, with no answer in the values,
 *    keeps its plain approve, and so does a gate without fields.
 *  - A declared decision (a field that declares its answers, cinatra#6390) is
 *    not counted among the fields a press must answer: a press without its
 *    answer is refused where the decision is checked, with that check's reason.
 */
export function requireGivenAnswer(schema: unknown, values: unknown, xRenderer?: unknown): unknown {
  const given = isPlainSchemaObject(values) ? values : {};
  if (isAnswerText(given.userResponse)) return values;
  if (!isText(given.userResponse) && isAnswerText(given.approvalNote)) return values;
  const { userResponse: marker, ...others } = given;
  // A value that is no text is no words: it is the answer of a field of that name.
  const answer = typeof marker === "string" ? others : given;
  let carried: unknown;
  try {
    carried = buildSchemaFieldGatePayload({ schema, next: answer }).userResponse;
  } catch {
    throw new GateAnswerMissingError();
  }
  if (isText(carried)) throw new GateAnswerMissingError();
  const oneValue = asksForOneValue(schema);
  if ((oneValue || declaresNoField(schema)) && !isPlainSchemaObject(values) && !isBlankRendererValue(values)) throw new GateAnswerMissingError();
  if (namesItsComponent(schema, xRenderer)) return values;
  if (oneValue && (schema as Record<string, unknown>)["x-required"] === true) throw new GateAnswerMissingError();
  const reading = readSchemaFieldGate(schema);
  if (reading.kind === "malformed") throw new GateAnswerMissingError();
  if (reading.kind !== "fields") return values;
  // A declared decision (cinatra#6390) is no field to fill in here: its missing answer is refused, with its reason, where the decision is checked (`declaredDecisionRefusal`).
  const isAsked = (name: string) => !isFactProperty(reading.renderSchema.properties, name) && !isDecisionProperty(reading.renderSchema.properties, name);
  if (!reading.fields.some(isAsked)) return values;
  if ((reading.renderSchema.required as string[]).some(isAsked)) throw new GateAnswerMissingError();
  return { ...given, userResponse: "{}" };
}

// ---------------------------------------------------------------------------
// The values the WayFlow continue road records (cinatra#4244)
// ---------------------------------------------------------------------------

/** The names under which the app's own components answer: a pick, a context choice, a Try again. */
const OWN_ANSWER_NAMES: ReadonlySet<string> = new Set(["selected", "slotId", "resolutionMode", "selectedRefs", "choiceRetryRecord"]);

/**
 * What the server does with the answer of a paused gate (cinatra#4244,
 * cinatra#8711): the values the run resumes with, and what is recorded as the
 * answer. Every entrance (the action, the two routes and the resume tool)
 * reads its answer here. `gate` is the question the server stored at the
 * pause, or null when it holds none. `answeredFields` comes beside the values,
 * so a field of a form may have that name.
 *
 *  - Named fields without a text are put into the text the page would send. An
 *    empty value is no answer: it is taken out. The answer is refused while a
 *    required field has none, as the form holds its Continue; on a question
 *    that names its own component only a field that is named without a value.
 *  - The named fields are recorded, all of them or none, when the question
 *    declares each one and the received answer holds them (`holdsNamedFields`).
 *  - A text alone is recorded under the one text field that the question asks
 *    for and its form draws, else as the text it is, under `userResponse`. An
 *    empty `answeredFields` says that no field was answered: the text as it is.
 *    A form that stays empty has no answer: nothing is recorded as filled in.
 *  - No text: the values themselves; nothing left is `null`.
 *
 * It lives here, beside the payload builder that names the fields, and not in a
 * module of its own: a new module would add a first-party module to every
 * locked route of the route-graph ratchet.
 */
export function readGateAnswer(args: {
  gate: { schema: unknown; xRenderer: string } | null;
  values: unknown;
  answeredFields?: unknown;
}): { values: unknown; submittedValues: Record<string, unknown> | null } {
  const { gate, answeredFields } = args;
  const given = isPlainSchemaObject(args.values) ? args.values : {};
  const said = isPlainSchemaObject(answeredFields) && !holdsNonFiniteNumber(answeredFields) ? Object.entries(answeredFields) : [];
  // An empty list of the app's own component is its answer ("no context").
  const filled = said.filter(([name, value]) => !isBlankRendererValue(value) || OWN_ANSWER_NAMES.has(name));
  const named = filled.length > 0 ? Object.fromEntries(filled) : null;
  const only = gate === null ? null : oneTextField(gate.schema);
  let values = args.values;
  if (gate !== null && said.length > 0 && !isText(given.userResponse) && leavesRequiredField(gate, new Map(said))) throw new GateAnswerMissingError();
  if (named !== null && !isText(given.userResponse)) {
    const word = only === null ? undefined : ownValue(named, only);
    values = { ...given, userResponse: isText(word) ? word : JSON.stringify(named) };
  }
  const sent = values;
  if (gate !== null) values = requireGivenAnswer(gate.schema, sent, gate.xRenderer);
  if (!isPlainSchemaObject(values)) return { values, submittedValues: null };
  if (values !== sent) return { values, submittedValues: {} }; // The form stayed empty.
  const { userResponse: text, ...rest } = values;
  if (!isText(text)) return { values, submittedValues: Object.keys(rest).length > 0 ? rest : null };
  if (named !== null && holdsNamedFields(gate, given, named, text)) return { values, submittedValues: { ...named } };
  const isForms = answeredFields === undefined && gate !== null && !namesItsComponent(gate.schema, gate.xRenderer);
  if (isForms && only !== null && isAnswerText(wordsOf(text))) return { values, submittedValues: { [only]: wordsOf(text) } };
  return { values, submittedValues: { userResponse: text } };
}

/** Whether a required field has no value here. A declared decision is left to its own check, which says its reason (cinatra#6390). */
function leavesRequiredField(gate: { schema: unknown; xRenderer: string }, said: ReadonlyMap<string, unknown>): boolean {
  const reading = readSchemaFieldGate(gate.schema);
  if (reading.kind !== "fields") return false;
  const { properties, required } = reading.renderSchema;
  // An answer of the app's own component (a pick) is not told by the fields of the question.
  const isOwn = namesItsComponent(gate.schema, gate.xRenderer) || [...said.keys()].some((name) => OWN_ANSWER_NAMES.has(name));
  const isChecked = (name: string) =>
    !isFactProperty(properties, name) && !isDecisionProperty(properties, name) &&
    (said.has(name) ? !OWN_ANSWER_NAMES.has(name) : !isOwn);
  return (required as string[]).some((name) => isChecked(name) && isBlankRendererValue(said.get(name)));
}

/**
 * Whether the received answer holds these fields. Values are compared, not
 * their spelling, so the order of the names plays no part.
 *
 *  - The question declares each name, or the name is one of the app's own
 *    components'.
 *  - The text says them: it is the value of one of them, or a JSON object whose
 *    answers are these. What the question does not ask for (an input of the run,
 *    a read-only fact) and an empty value are no answers there. A value that was
 *    left in the card is so not recorded beside words that were typed after it.
 *  - Each one is in that text, or in the values under its name.
 *  - Without a question no name can be checked, so nothing named is recorded.
 */
function holdsNamedFields(gate: { schema: unknown } | null, values: Record<string, unknown>, named: Record<string, unknown>, text: string): boolean {
  if (gate === null) return false;
  const { schema } = gate;
  const declared = isPlainSchemaObject(schema) && isPlainSchemaObject(schema.properties) ? schema.properties : {};
  const names = Object.keys(named);
  const isKnown = (n: string) => (Object.hasOwn(declared, n) ? !isFactProperty(declared, n) : OWN_ANSWER_NAMES.has(n));
  if (!names.every(isKnown)) return false;
  if (Object.hasOwn(named, "choiceRetryRecord") && named.choiceRetryRecord !== ownValue(values, "choiceRetry")) return false;
  return [text, wordsOf(text)].some((words) => {
    const said = readJsonObject(words);
    const saidNames = Object.keys(said).filter((n) => Object.hasOwn(named, n) || (isKnown(n) && !isBlankRendererValue(said[n])));
    const isOne = names.some((n) => named[n] === words);
    if (!isOne && (saidNames.length === 0 || !saidNames.every((n) => isSameValue(said[n], ownValue(named, n))))) return false;
    return names.every((n) => named[n] === words || [said, values].some((from) => isSameValue(named[n], ownValue(from, n))));
  });
}

/** The words of a text that has files packed around it (`wrapUserResponseWithAttachments`): files are no part of an answer. */
function wordsOf(text: string): string {
  const packed = readJsonObject(text);
  if (typeof packed.text !== "string" || !Array.isArray(packed.attachments)) return text;
  // Packed again it is the same: each file is one, and nothing else is there.
  const again = wrapUserResponseWithAttachments(packed.text, packed.attachments);
  return again.wrapped && isSameValue(readJsonObject(again.userResponse), packed) ? packed.text : text;
}

function readJsonObject(text: string): Record<string, unknown> {
  try {
    const read: unknown = JSON.parse(text);
    return isPlainSchemaObject(read) ? read : {};
  } catch {
    return {};
  }
}

/** Equal as JSON values: the names of an object in any order, a name without a value as if it were absent. */
function isSameValue(a: unknown, b: unknown): boolean {
  const inOrder = (_name: string, v: unknown) =>
    isPlainSchemaObject(v) ? Object.fromEntries(Object.entries(v).sort(([x], [y]) => (x < y ? -1 : 1))) : v;
  return JSON.stringify(a, inOrder) === JSON.stringify(b, inOrder);
}
