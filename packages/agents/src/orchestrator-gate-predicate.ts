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

// cinatra#5666: `metadata.cinatra.choice` on an InputMessageNode declares that
// the gate asks a person to pick one or several rows. `rowsFrom` names one of
// the gate's own declared inputs (its title); the flow fills that input from
// the run's data like any gate input, and the value is the list of rows
// (`{ id, title, detail? }`). Every text is the declaration's own. The gate
// template of a surfacing gate renders every falsy value of that input (an
// empty list, null, false, 0, "" and {}) as null (docker/wayflow/agent_loader.py
// _reconcile_input_message_gates); the host reads null as no rows.
export const choiceDeclarationSchema = z
  .object({
    rowsFrom: z.string().min(1),
    selection: z.enum(["one", "several"]),
    minSelected: z.number().int().min(0),
    question: z.string().min(1),
    submitLabel: z.string().min(1),
    emptyText: z.string().min(1),
    errorText: z.string().min(1),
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

// cinatra#5290: THE ANSWER OF A CHOICE IS CHECKED WHERE IT IS ACCEPTED. The
// surface holds its send until the declared minimum is picked, but the surface
// is only one door into the approval: every answer of a paused step that
// declares a choice is read against the declaration again on the server. An
// answer carries its picks as `selected` (rows of `{ id, title }`) on the
// values, and the same picks in the resume text (`userResponse`, also inside
// the attachment envelope's `text`); each place that carries picks is read. An
// answer with no picks in either place, on a step whose minimum is one or more,
// is refused like any answer below the minimum, unless it is the step's own
// declared answer that asks for the list again (CHOICE_RETRY_ANSWER_KEY).

/**
 * The key under which the answer that asks for a step's list again carries the
 * step's declared retry value (`retryValue` of the declaration, cinatra#6050).
 * The answer resumes the run with exactly that value as its text; a pick is the
 * text of a JSON object, so it cannot be mistaken for one.
 */
export const CHOICE_RETRY_ANSWER_KEY = "choiceRetry";

/** The picks one place of an answer carries, or undefined when it carries none. */
function picksIn(value: unknown): unknown {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return undefined;
  return Object.prototype.hasOwnProperty.call(value, "selected") ? (value as Record<string, unknown>).selected : undefined;
}

function parsedJson(text: unknown): unknown {
  if (typeof text !== "string") return undefined;
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

/** The picks of the resume text: its JSON, or the JSON of its envelope's `text`. */
function picksInResumeText(userResponse: unknown): unknown {
  const parsed = parsedJson(userResponse);
  const direct = picksIn(parsed);
  if (direct !== undefined) return direct;
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) return undefined;
  return picksIn(parsedJson((parsed as Record<string, unknown>).text));
}

/** The rows a step published, by id, when they are a list of rows with distinct ids; else null (not known). */
function knownRows(rows: unknown): Map<string, string> | null {
  if (!Array.isArray(rows)) return null;
  const byId = new Map<string, string>();
  for (const row of rows) {
    if (row === null || typeof row !== "object" || Array.isArray(row)) return null;
    const { id, title } = row as Record<string, unknown>;
    if (typeof id !== "string" || typeof title !== "string" || byId.has(id)) return null;
    byId.set(id, title);
  }
  return byId;
}

/** Is the answer the step's declared retry: its retry value under the retry key, and as the resume text? */
function isDeclaredRetryAnswer(retryValue: unknown, values: unknown): boolean {
  if (typeof retryValue !== "string" || retryValue === "") return false;
  if (values === null || typeof values !== "object" || Array.isArray(values)) return false;
  const answer = values as Record<string, unknown>;
  return answer[CHOICE_RETRY_ANSWER_KEY] === retryValue && answer.userResponse === retryValue;
}

/**
 * Why an answer does not fit the choice its step declares, or null when it fits.
 * Refused: no picks at all below a minimum of one or more (except the step's
 * declared retry answer), picks that are not a list of `{ id, title }` rows, the
 * same row twice, fewer picks than the declared minimum, more than one pick for
 * a single choice, and, when the step's rows are known, a pick that is not one
 * of them or that names a row under another title.
 */
export function choiceAnswerRefusal(
  declaration: Pick<CompiledChoiceDeclaration, "selection" | "minSelected"> & { retryValue?: unknown },
  values: unknown,
  rows?: unknown,
): string | null {
  const userResponse =
    values !== null && typeof values === "object" && !Array.isArray(values)
      ? (values as Record<string, unknown>).userResponse
      : undefined;
  const places = [picksIn(values), picksInResumeText(userResponse)];
  if (places.every((picks) => picks === undefined)) {
    if (declaration.minSelected < 1 || isDeclaredRetryAnswer(declaration.retryValue, values)) return null;
    return `0 picked, the step asks for at least ${declaration.minSelected}`;
  }
  const published = knownRows(rows);
  for (const picks of places) {
    if (picks === undefined) continue;
    if (!Array.isArray(picks)) return "the picks are not a list";
    const ids = new Set<string>();
    for (const pick of picks) {
      if (pick === null || typeof pick !== "object" || Array.isArray(pick)) return "a pick is not a row";
      const { id, title } = pick as Record<string, unknown>;
      if (typeof id !== "string" || typeof title !== "string") return "a pick is not a row";
      if (ids.has(id)) return "a row is picked twice";
      ids.add(id);
      if (published !== null && published.get(id) !== title) return "a pick is not one of the step's rows";
    }
    if (picks.length < declaration.minSelected) {
      return `${picks.length} picked, the step asks for at least ${declaration.minSelected}`;
    }
    if (declaration.selection === "one" && picks.length > 1) return "more than one picked for a single choice";
  }
  return null;
}
