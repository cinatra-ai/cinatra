// #839: Shared predicate for "does a compiled approvalPolicy step consume a
// runtime renderer-gate slot". A step maps to a live HITL renderer gate IFF it
// declares an `xRenderer` AND is not a metadata-only phantom gate.
//
// A phantom gate is a FlowNode `gateStep` whose wrapped subflow never pauses at
// a non-context runtime HITL gate (the compiler proves this structurally and
// stamps `firesRendererGate: false`). blog-pipeline's four review gateSteps
// ("Blog ideas"/"Blog draft"/"Image prompts"/"LinkedIn post") are such phantoms
// — their subflows only emit context-selector gates, so no reviewer pause ever
// fires. If they were counted, the renderer-gate index (which advances once per
// REAL non-context interrupt) would map the single real reviewer interrupt
// (idea_selection_gate) onto the FIRST phantom childStep (null schema) instead
// of idea_selection_gate's own {selectedIdeaJson} schema.
//
// This predicate MUST be applied identically at every renderer-gate walk so the
// live resolver (execution.ts), the replay submission map (run-actions.ts) and
// the stepper (instance-screens.tsx) stay in lockstep. #824 excludes context
// gates at RUNTIME by payload shape; this excludes phantom gateSteps at COMPILE
// time by the same "only real runtime pauses consume a slot" invariant.
import { z } from "zod";

export interface RendererGateStepShape {
  xRenderer?: string;
  firesRendererGate?: boolean;
}

export function stepFiresRendererGate(step: RendererGateStepShape): boolean {
  return typeof step.xRenderer === "string" && step.firesRendererGate !== false;
}

// cinatra#3089: a step that names its gate's node (`artifactReviewGateNode`,
// the compiled step of an embedded marked gate) is the step of a pause by the
// pause's VERIFIED node only, never by its position. `reviewGateNodeSteps`
// reads those steps from a stored policy (any other shape is no such step).
// `stepForVerifiedPause` answers which step a pause with a verified node is:
//   * "matched": the node-named step whose node is the verified node; the pause
//     takes all of that step (renderer, schema, step number, keys, marker);
//   * "mispicked": the step the position picked names another node; the pause
//     takes nothing of it and is drawn with what it carries itself;
//   * "positional": neither; the position's pick stands (a step that names no
//     node keeps today's reading; general placement by node is cinatra#4772).
export type ReviewGateNodeStep = {
  node: string;
  targetsInput: string;
  stepNumber: number | null;
  step: Record<string, unknown>;
};
export const ARTIFACT_REVIEW_GATE_UNVERIFIED = "ARTIFACT_REVIEW_GATE_UNVERIFIED";
export const ARTIFACT_REVIEW_GATE_UNVERIFIED_TEXT =
  `${ARTIFACT_REVIEW_GATE_UNVERIFIED}: this flow reviews artifacts at a named step, and the pause carries no verified step claim, ` +
  "so it cannot be told whether this pause is that review; the pause was not offered as an approval and the run was stopped";
export const PAUSE_POLICY_UNREAD = "PAUSE_POLICY_UNREAD";
export const PAUSE_POLICY_UNREAD_TEXT =
  `${PAUSE_POLICY_UNREAD}: the steps of this flow could not be read for this pause in any of its read attempts, so it cannot be ` +
  "told whether this pause is an artifact review; the pause was not offered as an approval and the run was stopped";
/** cinatra#3089: the waits between the attempts of a pause's template read. Nothing re-drives a pause report the
 *  handler drops (the dispatch's blocking send returns it once), so a fault is retried here, briefly, before a stop. */
export const PAUSE_POLICY_READ_WAITS_MS: readonly number[] = [250, 1000];
/** Reads with the waits above between attempts. `ok: false` when every attempt threw; a value (also `null`) is returned. */
export async function readPausePolicyWithRetry<T>(
  read: () => Promise<T>,
  label: string,
  waitsMs: readonly number[] = PAUSE_POLICY_READ_WAITS_MS,
): Promise<{ ok: true; value: T } | { ok: false }> {
  for (let attempt = 0; ; attempt += 1) {
    try {
      return { ok: true, value: await read() };
    } catch (err) {
      console.warn(`[pause-policy] ${label} read attempt ${attempt + 1}/${waitsMs.length + 1} failed: ${err instanceof Error ? err.message : String(err)}`);
      if (attempt >= waitsMs.length) return { ok: false };
      await new Promise((resolve) => setTimeout(resolve, waitsMs[attempt]));
    }
  }
}
export function reviewGateNodeSteps(steps: unknown): ReviewGateNodeStep[] {
  if (!Array.isArray(steps)) return [];
  const found: ReviewGateNodeStep[] = [];
  for (const step of steps) {
    if (step === null || typeof step !== "object" || Array.isArray(step)) continue;
    // The node is read first: a step that names no node is not read further.
    const node = (step as Record<string, unknown>)["artifactReviewGateNode"];
    if (typeof node !== "string" || node.length === 0) continue;
    const { artifactReviewTargetsInput: targetsInput, stepNumber } = step as Record<string, unknown>;
    if (typeof targetsInput !== "string" || targetsInput.length === 0) continue;
    found.push({ node, targetsInput, stepNumber: typeof stepNumber === "number" ? stepNumber : null, step: step as Record<string, unknown> });
  }
  return found;
}
export function stepForVerifiedPause(input: {
  nodeSteps: readonly ReviewGateNodeStep[];
  verifiedNode: string;
  positionalStepNumber: number | null;
}): { kind: "matched"; step: ReviewGateNodeStep } | { kind: "mispicked" } | { kind: "positional" } {
  const own = input.nodeSteps.find((s) => s.node === input.verifiedNode);
  if (own) return { kind: "matched", step: own };
  const picked = input.positionalStepNumber;
  if (picked !== null && input.nodeSteps.some((s) => s.stepNumber === picked)) return { kind: "mispicked" };
  return { kind: "positional" };
}

// cinatra#5291: the step of a pause by the node the runtime signed for it. The
// compiler stamps a step with `pauseNode` when no other pause can be signed with
// that node (oas-compiler.ts, root gates). Position alone misplaces every later
// pause once a branch skips an earlier gate; the node does not.
//   * "matched": exactly one stamped step names the verified node; the pause
//     takes all of that step (renderer, schema, step number, keys, marker);
//   * "unplaced": two stamped steps name it, or none does while the position
//     picked a stamped step (that step is another node's); the pause takes
//     nothing of any step, as a mispicked review pause (stepForVerifiedPause);
//   * "positional": no verified node, no stamped step (a snapshot compiled
//     before the stamp), or none names it and the position picked a step with
//     no stamp; the position's pick stands, as before.
export function placePauseByNode(input: {
  steps: unknown;
  verifiedNode: string | null;
  positionalStepNumber: number | null;
}): { kind: "matched"; step: Record<string, unknown> } | { kind: "unplaced" } | { kind: "positional" } {
  if (input.verifiedNode === null || !Array.isArray(input.steps)) return { kind: "positional" };
  const stamped: Array<Record<string, unknown>> = [];
  for (const step of input.steps) {
    if (step === null || typeof step !== "object" || Array.isArray(step)) continue;
    const node = (step as Record<string, unknown>)["pauseNode"];
    if (typeof node === "string" && node.length > 0) stamped.push(step as Record<string, unknown>);
  }
  if (stamped.length === 0) return { kind: "positional" };
  const named = stamped.filter((s) => s["pauseNode"] === input.verifiedNode);
  if (named.length === 1) return { kind: "matched", step: named[0]! };
  if (named.length > 1) return { kind: "unplaced" };
  const picked = input.positionalStepNumber;
  if (picked !== null && stamped.some((s) => s["stepNumber"] === picked)) return { kind: "unplaced" };
  return { kind: "positional" };
}

// #824: the keys of the context-selector signature. A pause whose message
// carries slotMeta.{slotId,resolutionMode}, candidates[] and selectedRefs[] is
// a context ask (execution.ts takes its own branch for it); the compiler
// refuses a choice on a gate whose inputs could send that message.
export const CONTEXT_SELECTOR_SIGNATURE_KEYS = ["slotMeta", "candidates", "selectedRefs"] as const;

export function isContextSelectorInterruptPayload(parsed: Record<string, unknown>): boolean {
  const [slotMetaKey, candidatesKey, selectedRefsKey] = CONTEXT_SELECTOR_SIGNATURE_KEYS;
  const slotMeta = parsed[slotMetaKey] as { slotId?: unknown; resolutionMode?: unknown } | undefined;
  return (
    !!slotMeta &&
    typeof slotMeta === "object" &&
    typeof slotMeta.slotId === "string" &&
    typeof slotMeta.resolutionMode === "string" &&
    Array.isArray(parsed[candidatesKey]) &&
    Array.isArray(parsed[selectedRefsKey])
  );
}

// cinatra#7756: the items a person chose when a run was started, kept with the run.
// They are no answer: the context card opens with them ticked, and the person decides there.
type ContextRef = { artifactId: string; representationRevisionId: string };

/** The stored choice per slot. Nothing for a run without one, or with one that cannot be read. */
export function startChoiceBySlot(contextPicks: string | null | undefined): Map<string, ContextRef[]> {
  if (!contextPicks) return new Map();
  try {
    const stored = JSON.parse(contextPicks) as Record<string, unknown> | null;
    return new Map(Object.entries(stored ?? {}).filter((entry): entry is [string, ContextRef[]] => Array.isArray(entry[1])));
  } catch {
    return new Map();
  }
}

/**
 * The values of a context card, with the ticks a choice made at the start asks for:
 * the chosen items that the card still offers in the revision that was chosen, and no
 * other item. A slot without a choice keeps its values.
 *
 * The ticks are set here and not in the flow, because every context card passes here,
 * whatever flow asked for it. Whether the card is one of the started agent's own slots
 * is what /api/context-resolve decided: it marks the slot with `chosenAtStart`. The slot
 * id alone does not tell, because an agent inside the flow may have a slot of that name.
 */
export function withStartChoiceTicked(
  values: Record<string, unknown>,
  contextPicks: string | null | undefined,
): Record<string, unknown> {
  const slot = values.slotMeta as { slotId?: unknown; chosenAtStart?: unknown } | null | undefined;
  const made =
    slot?.chosenAtStart === true && typeof slot.slotId === "string"
      ? startChoiceBySlot(contextPicks).get(slot.slotId)
      : undefined;
  if (!made) return values;
  const offered = Array.isArray(values.candidates) ? (values.candidates as ContextRef[]) : [];
  const selectedRefs = made.flatMap(
    (ref) =>
      offered.find(
        (item) => item.artifactId === ref.artifactId && item.representationRevisionId === ref.representationRevisionId,
      ) ?? [],
  );
  return { ...values, selectedRefs };
}

// cinatra#5666: `metadata.cinatra.choice` on an InputMessageNode declares that
// the gate asks a person to pick one or several rows. `rowsFrom` names one of
// the gate's own declared inputs (its title); the flow fills that input from
// the run's data like any gate input, and the value is the list of rows
// (`{ id, title, detail? }`). Every text shown is the declaration's own or the
// host's: a failed read shows the host's message. `errorText` is accepted and
// not read (agents still declare it, and stored steps hold it). The gate
// template of a surfacing gate renders every falsy value of that input (an
// empty list, null, false, 0, "" and {}) as null (docker/wayflow/agent_loader.py
// _reconcile_input_message_gates); the host reads null as no rows.
//
// cinatra#6050: the optional `retryValue` is the answer that asks for the list
// again. A failed read then offers Try again, which answers the pause with
// exactly this text, and the flow's own branching step sends it back to the step
// that reads the list (the compiler refuses a value no branch routes so). The
// text cannot be mistaken for another answer: a pick is the text of a JSON
// object, so a value that reads as one is refused, and a row whose id is the
// value is still a pick; a blank text and the approval marker are what an
// approval without an answer sends.
const APPROVAL_MARKER = "[Approved by operator]";
const CHOICE_RETRY_VALUE_MAX = 200;
const readsAsJsonObject = (text: string): boolean => {
  try {
    const read: unknown = JSON.parse(text);
    return read !== null && typeof read === "object";
  } catch {
    return false;
  }
};
export const choiceDeclarationSchema = z
  .object({
    rowsFrom: z.string().min(1),
    selection: z.enum(["one", "several"]),
    minSelected: z.number().int().min(0),
    question: z.string().min(1),
    submitLabel: z.string().min(1),
    emptyText: z.string().min(1),
    errorText: z.string().min(1).optional(),
    retryValue: z
      .string()
      .max(CHOICE_RETRY_VALUE_MAX)
      .refine((v) => v !== "" && v === v.trim(), { message: "is blank or starts or ends with a space" })
      .refine((v) => v !== APPROVAL_MARKER, { message: "is the text an approval without an answer sends" })
      .refine((v) => !readsAsJsonObject(v), { message: "reads as a JSON object or list, the form of a pick" })
      .optional(),
  })
  .strict()
  .refine((c) => c.selection !== "one" || c.minSelected <= 1, {
    path: ["minSelected"],
    message: "is more than one for a single choice",
  });

export type CompiledChoiceDeclaration = z.infer<typeof choiceDeclarationSchema>;

/**
 * cinatra#5666: the choice of the paused step, with the id of the gate node
 * that declares it: the step whose gate is the pause's verified node when there
 * is one, else the step the pause resolved to by its step number. Read again
 * with the compiler's own schema, so a stored step that does not hold a valid
 * declaration and its gate node gives none.
 */
export function readPausedStepChoice(
  steps: unknown,
  at: { node: string } | { stepNumber: number | null },
): { declaration: CompiledChoiceDeclaration; gateNode: string } | undefined {
  if (!Array.isArray(steps)) return undefined;
  const step = steps.find((s) => {
    const stored = s as { stepNumber?: unknown; choiceGateNode?: unknown } | null;
    return "node" in at ? stored?.choiceGateNode === at.node : at.stepNumber !== null && stored?.stepNumber === at.stepNumber;
  }) as { choice?: unknown; choiceGateNode?: unknown } | undefined;
  if (step?.choice === undefined || typeof step.choiceGateNode !== "string" || step.choiceGateNode === "") return undefined;
  const storedChoice = choiceDeclarationSchema.safeParse(step.choice);
  return storedChoice.success ? { declaration: storedChoice.data, gateNode: step.choiceGateNode } : undefined;
}

/**
 * The keys the host sets itself on a pause's values. It strips them from every
 * value a gate's pendingApproval carries (execution.ts), so an input of such a
 * name does not reach the host on that road, and the compiler refuses one as the
 * declared place of a drawing hint (cinatra#5971).
 */
export const HOST_TRANSPORT_KEYS: readonly string[] = ["output", "stepNumber"];

// cinatra#5971: `metadata.cinatra.drawingHintFrom` on a root InputMessageNode
// gate is the declared place of the step's drawing hint: it names one of the
// gate's own declared inputs (its title), and the value of that input in the
// gate's own message is the hint. A step that declares no such place has no
// hint, whatever its inputs are named: an input named like the hint is an
// ordinary input of the step. The compiler checks the declaration and carries it
// on the step as `drawingHintFrom`.

/**
 * cinatra#5971: the input the paused step declares as the place of its drawing
 * hint, or null: the step the pause resolved to by its step number, read again
 * from the stored policy. A stored step without a non-empty text there, or no
 * step, gives null (no hint).
 */
export function readPausedStepDrawingHintFrom(steps: unknown, stepNumber: number | null): string | null {
  if (!Array.isArray(steps) || stepNumber === null) return null;
  const step = steps.find((s) => (s as { stepNumber?: unknown } | null)?.stepNumber === stepNumber) as
    | { drawingHintFrom?: unknown }
    | undefined;
  const from = step?.drawingHintFrom;
  return typeof from === "string" && from !== "" ? from : null;
}

// cinatra#5290: THE ANSWER OF A CHOICE IS CHECKED WHERE IT IS ACCEPTED. The
// surface holds its send until the declared minimum is picked, but the surface
// is only one door into the approval: every answer of a paused step that
// declares a choice is read against the declaration again on the server.
//
// WHAT IS CHECKED IS WHAT THE FLOW RECEIVES. A road resumes the paused flow with
// one text and nothing else, so the picks are read from that very text, after
// the road has made it. The surface's answer has one form: the text is the JSON
// of `{ selected: [{ id, title }, ...] }`; the values carry the same picks as
// `selected`. Any other text has no picks, also one that holds picks inside
// another text (cinatra#7570). A text with no picks is no pick, whatever the values
// say: on a step whose minimum is one or more it is refused, unless it is the
// step's own declared answer that asks for the list again
// (CHOICE_RETRY_ANSWER_KEY). Picks on the values that the text does not carry,
// or carries otherwise, are refused too.

/**
 * The key under which the answer that asks for a step's list again carries the
 * step's declared retry value (`retryValue` of the declaration, cinatra#6050).
 * The answer resumes the run with exactly that value as its text; a pick is the
 * text of a JSON object, so it cannot be mistaken for one.
 */
export const CHOICE_RETRY_ANSWER_KEY = "choiceRetry";

/**
 * The key a Try again is recorded under, and no answer of any form is: a record
 * of this key alone is a Try again. The key is reserved (`hitl-gate-submit.ts`
 * names it among the approval's own keys), so the generic form never draws a
 * field of this name and never records an answer under it. The retry's own key
 * (`CHOICE_RETRY_ANSWER_KEY`) is no mark: a form may name a field so, and records
 * its one text answer in exactly that shape.
 */
export const CHOICE_RETRY_RECORD_KEY = "choiceRetryRecord";

/**
 * cinatra#6050: what Try again sends for the paused step: the declared value as
 * the text the run resumes with, word for word. The server's check of a choice
 * answer reads it under `CHOICE_RETRY_ANSWER_KEY`; the answer is recorded under
 * `CHOICE_RETRY_RECORD_KEY` alone (`readWayflowSubmittedValues` takes the one
 * key `userResponseFieldName` names).
 */
export function choiceRetryPayload(retryValue: string): Record<string, unknown> {
  return {
    approved: true,
    approvedAt: new Date().toISOString(),
    userResponse: retryValue,
    userResponseFieldName: CHOICE_RETRY_RECORD_KEY,
    [CHOICE_RETRY_RECORD_KEY]: retryValue,
    [CHOICE_RETRY_ANSWER_KEY]: retryValue,
  };
}

/** Whether a recorded answer is a Try again: the step was asked again after it and is answered by a later record. */
export function isChoiceRetryRecord(submittedValues: Record<string, unknown> | null): boolean {
  const keys = Object.keys(submittedValues ?? {});
  return keys.length === 1 && keys[0] === CHOICE_RETRY_RECORD_KEY && typeof submittedValues?.[CHOICE_RETRY_RECORD_KEY] === "string";
}

const isPlainObject = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value);

function parsedJson(text: unknown): unknown {
  if (typeof text !== "string") return undefined;
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

/** The picks a value carries as `selected`, or undefined when it carries none. */
function picksIn(value: unknown): unknown {
  return isPlainObject(value) && Object.prototype.hasOwnProperty.call(value, "selected") ? value.selected : undefined;
}

type TextPicks = { kind: "none" } | { kind: "picks"; picks: unknown } | { kind: "other-form" };

/** The answer's own JSON: `{ selected }` and nothing else, else none (no picks) or another form. */
function readAnswerJson(parsed: unknown): TextPicks {
  const picks = picksIn(parsed);
  if (picks === undefined) return { kind: "none" };
  return Object.keys(parsed as Record<string, unknown>).length === 1 ? { kind: "picks", picks } : { kind: "other-form" };
}

/** The picks of the text the flow receives, in the surface's one form. */
function picksInResumeText(resumeText: string): TextPicks {
  const parsed = parsedJson(resumeText);
  if (!isPlainObject(parsed)) return { kind: "none" };
  return readAnswerJson(parsed);
}

/** The rows a step published, by id, when they are a list of rows with distinct ids; else null (not known). */
function knownRows(rows: unknown): Map<string, string> | null {
  if (!Array.isArray(rows)) return null;
  const byId = new Map<string, string>();
  for (const row of rows) {
    if (!isPlainObject(row)) return null;
    const { id, title } = row;
    if (typeof id !== "string" || typeof title !== "string" || byId.has(id)) return null;
    byId.set(id, title);
  }
  return byId;
}

/** The same picks, in the same order: each the same id and title. */
function samePicks(a: unknown, b: unknown): boolean {
  if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
  return a.every((pick, i) => {
    const other = b[i];
    return isPlainObject(pick) && isPlainObject(other) && pick.id === other.id && pick.title === other.title;
  });
}

/**
 * Why an answer does not fit the choice its step declares, or null when it fits.
 * `resumeText` is the text the road sends into the flow, as the road made it;
 * `values` are the submitted values (none on a road that sends its text alone).
 * Refused: a text with no picks below a minimum of one or more (except the
 * step's declared retry), picks on the values the text does not carry or
 * carries otherwise, a text whose JSON holds picks beside other keys, picks that
 * are not a list of `{ id, title }` rows, the same row twice, fewer picks than
 * the declared minimum, more than one pick for a single choice, and, when the
 * step's rows are known, a pick that is not one of them or that names a row
 * under another title.
 */
export function choiceAnswerRefusal(
  declaration: Pick<CompiledChoiceDeclaration, "selection" | "minSelected"> & { retryValue?: unknown },
  answer: { resumeText: string; values?: unknown },
  rows?: unknown,
): string | null {
  const text = picksInResumeText(answer.resumeText);
  const valuePicks = picksIn(answer.values);
  if (text.kind === "other-form") return "the text the step receives holds its picks beside other keys";
  if (text.kind === "none") {
    if (valuePicks !== undefined) return "the picks are not in the text the step receives";
    if (declaration.minSelected < 1) return null;
    const retryValue = declaration.retryValue;
    if (
      typeof retryValue === "string" &&
      retryValue !== "" &&
      answer.resumeText === retryValue &&
      isPlainObject(answer.values) &&
      answer.values[CHOICE_RETRY_ANSWER_KEY] === retryValue
    ) {
      return null;
    }
    return `0 picked, the step asks for at least ${declaration.minSelected}`;
  }
  const picks = text.picks;
  if (!Array.isArray(picks)) return "the picks are not a list";
  const published = knownRows(rows);
  const ids = new Set<string>();
  for (const pick of picks) {
    if (!isPlainObject(pick)) return "a pick is not a row";
    const { id, title } = pick;
    if (typeof id !== "string" || typeof title !== "string") return "a pick is not a row";
    if (ids.has(id)) return "a row is picked twice";
    ids.add(id);
    if (published !== null && published.get(id) !== title) return "a pick is not one of the step's rows";
  }
  if (picks.length < declaration.minSelected) {
    return `${picks.length} picked, the step asks for at least ${declaration.minSelected}`;
  }
  if (declaration.selection === "one" && picks.length > 1) return "more than one picked for a single choice";
  if (valuePicks !== undefined && !samePicks(valuePicks, picks)) {
    return "the picks on the answer and in the text the step receives differ";
  }
  return null;
}
