/**
 * The lifecycle-interceptions POLICY LATTICE (cinatra#2038, epic #2037 S0).
 *
 * Core intercepts the artifact lifecycle at three checkpoints — skill
 * recommendation (R, pre-production), review (V, post-production), and
 * post-change verification (A) — for EVERY producing agent, without any agent
 * composing its own recommender/reviewer/auditor. WHETHER a checkpoint fires for
 * a given produced artifact is decided by this lattice, not by agent wiring.
 *
 * THE LATTICE (four layers, outer beats inner):
 *
 *   1. ORG BOUNDS — an org-scoped rule per (checkpoint, artifact type,
 *      destination class, originKind): `required` (the gate MUST fire; a floor on
 *      review) or `forbidden` (the gate MUST NOT fire; a ceiling). `silent` = the
 *      org expresses no bound → the UNCONSTRAINED region where the inner layers
 *      decide. A bound is absolute: nothing below can weaken `required` or fire a
 *      `forbidden` gate.
 *   2. CORE DEFAULTS (normative — see `coreDefault`) — apply ONLY in the
 *      unconstrained (org-silent) region.
 *   3. AGENT-MANIFEST DECLARATIONS — refine WITHIN bounds: a manifest may request
 *      a checkpoint SKIP, which takes effect ONLY where the org is silent AND the
 *      class is NOT an external-effect class (external-effect gates fail closed —
 *      a manifest can never skip them). A manifest can never fire a `forbidden`
 *      gate nor skip a `required` one.
 *   4. PER-RUN USER ELEVATION — ELEVATES ONLY: a present human may force a
 *      checkpoint ON that the defaults/manifest left off. There is NO API to
 *      weaken — a run choice can never skip a `required` gate (nor any gate the
 *      lattice fired).
 *
 * FAIL-CLOSED: when the checkpoint's core default is INDETERMINATE at
 * produced-event time (e.g. verification, which depends on a later
 * `changes_requested` signal) the outcome is `policy_unresolved` on an
 * external-effect class (the protected effect is BLOCKED until an explicit later
 * policy decision) and a plain ungated `skip` on a non-external class.
 *
 * PURE (no React / DB / server-only): the lattice is a total function of its
 * inputs so it is exhaustively matrix-testable and shared by every emitter's
 * evaluate-then-continue seam (S1). The org-rule LOOKUP + the compiled-manifest
 * READ are injected — the store side lives in
 * `packages/agents/src/lifecycle-policy-store.ts`.
 */

import type { ArtifactOriginKind } from "@cinatra-ai/artifacts";

// ---------------------------------------------------------------------------
// Axes.
// ---------------------------------------------------------------------------

/** The three interception checkpoints (Point R / V / A). "verification" is the
 * name of the third interception — never "audit" (epic decision 5). */
export type LifecycleCheckpoint = "recommendation" | "review" | "verification";

export const LIFECYCLE_CHECKPOINTS: readonly LifecycleCheckpoint[] = [
  "recommendation",
  "review",
  "verification",
] as const;

/**
 * The destination-effect class of a produced artifact — the axis the external-
 * effect fail-closed rule keys on. `none` is a plain durable LOCAL artifact with
 * no external effect; the other three are the typed effect classes the async
 * effects-gated continuation holds (external publish/apply, visibility promotion,
 * pipeline hand-off).
 */
export type DestinationClass =
  | "none"
  | "external_publish"
  | "visibility_promotion"
  | "pipeline_handoff";

export const DESTINATION_CLASSES: readonly DestinationClass[] = [
  "none",
  "external_publish",
  "visibility_promotion",
  "pipeline_handoff",
] as const;

const EXTERNAL_EFFECT_CLASSES: ReadonlySet<DestinationClass> = new Set<DestinationClass>([
  "external_publish",
  "visibility_promotion",
  "pipeline_handoff",
]);

/** An external-effect class fails CLOSED on unevaluable policy — its protected
 * effect is blocked until an explicit policy decision. `none` never blocks. */
export function isExternalEffectClass(dest: DestinationClass): boolean {
  return EXTERNAL_EFFECT_CLASSES.has(dest);
}

/**
 * The provenance/durability axis the lattice keys on. Deliberately a SUPERSET of
 * the physical `ArtifactOriginKind`: the lattice reasons about durable
 * agent-produced vs human-provided vs ephemeral/intermediate, which S1 derives
 * from the emitter's `ArtifactOriginKind` via `lifecycleOriginKind`.
 */
export type LifecycleOriginKind = "agent_produced" | "user_provided" | "intermediate";

export const LIFECYCLE_ORIGIN_KINDS: readonly LifecycleOriginKind[] = [
  "agent_produced",
  "user_provided",
  "intermediate",
] as const;

/** Map a physical `ArtifactOriginKind` onto the lattice's provenance axis. S1's
 * emitters carry the physical kind; the lattice reasons on this coarse axis. */
export function lifecycleOriginKind(kind: ArtifactOriginKind): LifecycleOriginKind {
  switch (kind) {
    case "agent_generated":
      return "agent_produced";
    case "live_generator":
      return "intermediate";
    case "upload":
    case "email_attachment":
    case "external_link":
      return "user_provided";
    default: {
      // Exhaustiveness guard: a NEW ArtifactOriginKind must be classified here
      // deliberately, not silently defaulted. Fail toward the conservative
      // (durable) class so a novel kind is reviewed, never silently skipped.
      const _exhaustive: never = kind;
      void _exhaustive;
      return "agent_produced";
    }
  }
}

// ---------------------------------------------------------------------------
// Org bounds.
// ---------------------------------------------------------------------------

/** An org bound value. `silent` is the ABSENCE of a bound (the unconstrained
 * region) — it is never persisted as a row; the lookup returns it as the
 * no-rule signal. */
export type PolicyBound = "required" | "forbidden" | "silent";

/** The key an org rule is stored + looked up under. */
export interface PolicyRuleKey {
  checkpoint: LifecycleCheckpoint;
  artifactType: string;
  destinationClass: DestinationClass;
  originKind: LifecycleOriginKind;
}

/**
 * The org bound for a key.
 *
 * A policy bound controls exactly ONE thing: whether a review is REQUIRED (or
 * forbidden) for a class of work — never WHO may decide it. A lifecycle review
 * exists so a human can control what the agent produced; any member of the
 * scope the run belongs to may decide it, including the person who started the
 * run (cinatra#2047, row-3 re-scope). There is deliberately no reviewer-
 * eligibility dimension here.
 */
export interface OrgPolicyRule {
  bound: PolicyBound;
}

/** The injected org-rule lookup — the store resolves the most-specific matching
 * rule (or `silent` when none). Pure callers pass a plain function. */
export type OrgPolicyLookup = (key: PolicyRuleKey) => OrgPolicyRule;

// ---------------------------------------------------------------------------
// Compiled agent-manifest declarations (trigger-style: compiled onto
// agent_templates by the manifest compiler, read here).
// ---------------------------------------------------------------------------

/** The lifecycle block an agent manifest declares, compiled onto
 * `agent_templates.lifecycle_config` exactly as `trigger_mode`/`gated_steps`
 * are. Refines WITHIN org bounds only. */
export interface CompiledManifestLifecycle {
  /** Checkpoints the agent requests SKIPPED. Honored ONLY where the org is
   * silent AND the class is non-external. */
  requestedSkips?: LifecycleCheckpoint[];
  /** Artifact types this agent declares it produces (informational; S1 uses it
   * for emitter fan-out, the lattice does not gate on it). */
  producedTypes?: string[];
  /** Whether this producer can implement a typed repair (S2). Recorded here;
   * unused by the lattice at S0. */
  repairCapable?: boolean;
  /** The input of this producer's template that a dispatched repair run gets
   * the reviewer's findings in (cinatra#4424). The dispatch drain builds the
   * text from the findings with one generic function and puts it in exactly
   * this input; the run start puts it into the input that the template it
   * executes declares, when a re-import changed the declaration in between.
   * Absent ⇒ the repair run gets its own inputs plus the typed request, as
   * before. */
  repairFindingsInput?: RepairFindingsInputDeclaration;
  /** The step-scoped Regenerate declaration (cinatra#4264): per artifact-filing
   * node, the producing step a Regenerate reruns and the step input the note
   * goes into. Unique by `artifactNode`. Checked against the flow at compile
   * time (`checkRegenerateDeclaration`); read with `readRegenerateEntry`. */
  regenerate?: RegenerateEntry[];
  /** Computed from the flow, keyed by the verified filing node id. */
  artifactProducers?: ArtifactProducers;
}

export type ArtifactProducers = Record<string, { modelNode: string; step: string; artifactNode: string }>;

/** One `cinatra.lifecycle.regenerate` entry (cinatra#4264). */
export interface RegenerateEntry {
  artifactNode: string;
  step: string;
  noteInput: string;
}

const REGENERATE_ENTRY_KEYS = ["artifactNode", "noteInput", "step"];

/** All-or-nothing read of a `regenerate` list: every entry carries exactly the
 * three members, non-empty ids, an admissible `noteInput` and a unique
 * `artifactNode` (1 to 16 entries); otherwise null. Mirrors
 * `regenerateDeclarationSchema` in `packages/agents/src/verdaccio/package-contract.ts`. */
function readRegenerateList(raw: unknown): RegenerateEntry[] | null {
  if (!Array.isArray(raw) || raw.length < 1 || raw.length > 16) return null;
  const out: RegenerateEntry[] = [];
  for (const entry of raw) {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) return null;
    const e = entry as Record<string, unknown>;
    if (Object.keys(e).sort().join() !== REGENERATE_ENTRY_KEYS.join()) return null;
    const { artifactNode, step, noteInput } = e;
    if (typeof artifactNode !== "string" || artifactNode.length === 0) return null;
    if (typeof step !== "string" || step.length === 0) return null;
    if (!isRepairFindingsInputName(noteInput)) return null;
    if (out.some((o) => o.artifactNode === artifactNode)) return null;
    out.push({ artifactNode, step, noteInput });
  }
  return out;
}

/** The Regenerate entry of the node that filed the reviewed artifact, or null
 * (cinatra#4264). The one reader the Regenerate dispatch calls. */
export function readRegenerateEntry(
  lifecycle: Pick<CompiledManifestLifecycle, "regenerate"> | null | undefined,
  artifactNode: string,
): { step: string; noteInput: string } | null {
  const entry = lifecycle?.regenerate?.find((e) => e.artifactNode === artifactNode);
  return entry ? { step: entry.step, noteInput: entry.noteInput } : null;
}

/**
 * The declaration of the input a repair run gets the reviewer's findings in
 * (cinatra#4424). `input` names one root input of the producing template, as
 * the template's own input title (the name its prompt reads, e.g.
 * `instructions`).
 *
 * An object, not a bare string, so the declaration can grow without a second
 * key: cinatra#4264 lets a producing STEP name its own text input for
 * Regenerate, which is the same "the reviewer's words go into exactly this
 * input" rule scoped to one step.
 */
export interface RepairFindingsInputDeclaration {
  input: string;
}

/** The names a declared findings input may take: an identifier (an input title
 * a template prompt can read as a variable). Mirrored by
 * `agentLifecycleDeclarationSchema` in `packages/agents/src/verdaccio/package-contract.ts`;
 * the two are pinned equal by `lifecycle-repair-findings-input.test.ts`. */
export const REPAIR_FINDINGS_INPUT_NAME_PATTERN = /^[A-Za-z_][A-Za-z0-9_]*$/;

/** Input names a findings declaration may never take: the typed request the
 * dispatch drain delivers itself, and every property name of `Object.prototype`
 * (`__proto__`, `constructor`, `toString`, `hasOwnProperty`, ...). */
export const RESERVED_REPAIR_FINDINGS_INPUT_NAMES: readonly string[] = [
  "lifecycleRepairRequest",
  ...Object.getOwnPropertyNames(Object.prototype),
];

/** Whether `name` is an admissible declared findings input. */
export function isRepairFindingsInputName(name: unknown): name is string {
  return (
    typeof name === "string" &&
    name.length <= 128 &&
    REPAIR_FINDINGS_INPUT_NAME_PATTERN.test(name) &&
    !RESERVED_REPAIR_FINDINGS_INPUT_NAMES.includes(name)
  );
}

// ---------------------------------------------------------------------------
// The declared findings projection (cinatra#4424, #3862 leg 7).
//
// The ONE generic projection of a reviewer's findings onto the input a
// producer declares for its repair runs. The repair dispatch drain
// (`packages/agents/src/lifecycle-repair-dispatch-store.ts`) puts the text built
// here into exactly the declared input, for every base the repair is anchored
// to, and the run start (`packages/agents/src/execution.ts`) re-derives it from
// the template the run executes. Nothing here reads the base's kind, a package
// name or a stored row: the text is built from the findings alone, the same for
// every producer.
// ---------------------------------------------------------------------------

/** One finding as the projection reads it (`RepairFinding` in
 * `./lifecycle-repair`): its message and the field it names, if any. */
export interface RepairFindingText {
  message: string;
  path?: string | null;
}

/** The opening line of every findings text. */
export const REPAIR_FINDINGS_TEXT_LEAD =
  "A reviewer requested changes to the work you produced. Apply the following requested changes:";

/** The characters the findings text treats as a line break. */
const LINE_BREAK = /[\n\r\v\f\u0085\u2028\u2029]/;

/** `text` on one line: each run of blanks that holds a line break becomes
 * one space, and the ends are trimmed; a run of blanks without a line break
 * stays as it is. One pass with no backtracking: a finding's message has no
 * length bound, and a long run of blanks costs time linear in its length. */
function asOneLine(text: string): string {
  return text.replace(/[\s\u0085]+/g, (blanks) => (LINE_BREAK.test(blanks) ? " " : blanks)).trim();
}

/**
 * The findings as the text reads them, from a stored value read fail-soft
 * (`lifecycle_repair.findings` is JSON): a value that is not an array gives
 * none; an entry without a non-empty message text is left out; a path that is
 * not text names no field. Message and path are put on one line each.
 */
function readRepairFindingTexts(findings: unknown): RepairFindingText[] {
  if (!Array.isArray(findings)) return [];
  const out: RepairFindingText[] = [];
  for (const finding of findings) {
    if (!finding || typeof finding !== "object") continue;
    const { message, path } = finding as { message?: unknown; path?: unknown };
    if (typeof message !== "string") continue;
    const line = asOneLine(message);
    if (!line) continue;
    const field = typeof path === "string" ? asOneLine(path) : "";
    out.push(field ? { message: line, path: field } : { message: line });
  }
  return out;
}

/**
 * Build the findings text a repair run reads from its declared input: the
 * lead line, then one numbered line per finding (its message, and the field it
 * names when it names one). A line break inside a message or a path becomes
 * one space, so a finding never spans two lines. With no findings the text is
 * the lead line alone. Pure and deterministic; it reads only each finding's
 * message and path.
 */
export function buildRepairFindingsText(findings: readonly RepairFindingText[]): string {
  const read = readRepairFindingTexts(findings);
  if (read.length === 0) return REPAIR_FINDINGS_TEXT_LEAD;
  const lines = read.map(
    (finding, index) => `${index + 1}. ${finding.message}${finding.path ? ` (field: ${finding.path})` : ""}`,
  );
  return [REPAIR_FINDINGS_TEXT_LEAD, lines.join("\n")].join("\n\n");
}

/** The id of the finding that carries the review floor's Note (the review
 *  store records the Note field's words under it). */
export const REVIEW_NOTE_FINDING_ID = "prompt-window";

/**
 * The reviewer's note of a Regenerate (cinatra#4264): the message of the one
 * `prompt-window` finding, exactly as recorded, or null when there is no such
 * finding, more than one, or its message is blank. Read from a stored value,
 * fail-soft. No other finding stands in for it, and the words are never
 * wrapped in the findings text: the producing step works from the Note
 * field's words as they are.
 */
export function readRegenerateNote(findings: unknown): string | null {
  return readWindowFinding(findings, REVIEW_NOTE_FINDING_ID);
}

/** The id of the finding that carries a picture review's prompt: the recorded
 *  prompt the floor sends back beside the note (cinatra#3080 item 5). */
export const PICTURE_PROMPT_FINDING_ID = "picture-prompt";

/** The message of the one finding with `id`, or null when there is none, more
 *  than one, or its message is blank. */
function readWindowFinding(findings: unknown, id: string): string | null {
  if (!Array.isArray(findings)) return null;
  const matching = findings.filter(
    (finding): finding is { message?: unknown } =>
      !!finding && typeof finding === "object" && (finding as { id?: unknown }).id === id,
  );
  if (matching.length !== 1) return null;
  const message = matching[0].message;
  return typeof message === "string" && message.trim().length > 0 ? message : null;
}

/** What a Regenerate hands the producing step's one declared input. */
export type RegenerateDelivery = {
  /** The recorded words the declared input receives, exactly as recorded. */
  value: string;
  /** The findings whose recorded words are exactly `value`: the findings the
   *  run is given. Every other finding reaches no input of the run. */
  deliveredFindingIds: string[];
};

/**
 * The value of the producing step's declared input for a Regenerate, and the
 * findings it delivers (cinatra#4264). Which review field fills the input is
 * a fact of the reviewed work, never of the input's name: the review store
 * records the picture's prompt (`picture-prompt`) only when the reviewed
 * revision is a picture with a recorded prompt, read on the server from the
 * finalized ledger row of that revision (`recordReviewSurfaceChangesRequested`).
 * So a request that carries that finding regenerates the step that made a
 * picture, and its prompt fills the declared input whatever that input is
 * called; the Note never stands in for a malformed or repeated prompt. Every
 * other request carries the Note (`prompt-window`) alone, and the Note fills
 * the input whatever that input is called. A finding is delivered when its
 * words are exactly the value given. Null when the field's finding is
 * missing, repeated or blank.
 */
export function routeRegenerateFindings(findings: unknown): RegenerateDelivery | null {
  if (!Array.isArray(findings)) return null;
  const hasPrompt = findings.some(
    (finding) =>
      !!finding && typeof finding === "object" && (finding as { id?: unknown }).id === PICTURE_PROMPT_FINDING_ID,
  );
  const value = readWindowFinding(findings, hasPrompt ? PICTURE_PROMPT_FINDING_ID : REVIEW_NOTE_FINDING_ID);
  if (value === null) return null;
  const deliveredFindingIds = findings
    .filter(
      (finding): finding is { id: string; message: string } =>
        !!finding &&
        typeof finding === "object" &&
        typeof (finding as { id?: unknown }).id === "string" &&
        (finding as { message?: unknown }).message === value,
    )
    .map((finding) => finding.id);
  return { value, deliveredFindingIds };
}

/**
 * The input a producer's compiled lifecycle declares for its repair findings,
 * or null when it declares none, or names an input that is not admissible (the
 * persisted text is read fail-soft, so a hand-edited row can never name the
 * drain's own request field).
 */
export function readRepairFindingsInput(
  lifecycle: Pick<CompiledManifestLifecycle, "repairFindingsInput"> | null | undefined,
): string | null {
  const input = lifecycle?.repairFindingsInput?.input;
  return isRepairFindingsInputName(input) ? input : null;
}

/**
 * The `inputParams` addition for a repair run of a producer with this compiled
 * lifecycle: `{ [declared input]: findings text }`, or null when the producer
 * declares no findings input (the drain then dispatches it as before).
 */
export function projectRepairFindingsInput(
  lifecycle: Pick<CompiledManifestLifecycle, "repairFindingsInput"> | null | undefined,
  findings: unknown,
): Record<string, string> | null {
  const input = readRepairFindingsInput(lifecycle);
  if (!input) return null;
  // buildRepairFindingsText reads the stored value fail-soft itself.
  return { [input]: buildRepairFindingsText(findings as readonly RepairFindingText[]) };
}

/** What the run start does for a lifecycle repair run (`reconcileRepairFindingsInput`). */
export type RepairFindingsInputReconciliation =
  | { input: string; write: Record<string, string> }
  | { input: string; noRequest: true };

/**
 * The run-start half of the projection (cinatra#4424). The drain projects the
 * findings under the declaration it reads when it creates the repair run; the
 * worker executes the template it loads later, and a re-import in between
 * (a crash and re-drain over the existing deterministic run, or a run that
 * waits in the queue) can change that declaration. Given the lifecycle of the
 * template the run EXECUTES and the run's own inputs, this says what the run
 * start does:
 * - null: nothing, because that template declares no findings input, or the
 *   input already carries the findings text of the run's request;
 * - `{ input, write }`: write `write` (`{ [input]: findings text }`) into the
 *   run's inputs;
 * - `{ input, noRequest: true }`: refuse the run, because the template
 *   declares a findings input but the run's `lifecycleRepairRequest` is
 *   absent or not an object (a row the drain did not write as it writes
 *   every repair run), so no findings text can be built for it.
 * The caller applies it to lifecycle repair runs only (`sourceType`
 * `lifecycle_repair`).
 */
export function reconcileRepairFindingsInput(
  lifecycle: Pick<CompiledManifestLifecycle, "repairFindingsInput"> | null | undefined,
  inputParams: Record<string, unknown>,
): RepairFindingsInputReconciliation | null {
  const input = readRepairFindingsInput(lifecycle);
  if (!input) return null;
  const request = inputParams.lifecycleRepairRequest;
  if (!request || typeof request !== "object" || Array.isArray(request)) return { input, noRequest: true };
  // buildRepairFindingsText reads the stored findings fail-soft itself.
  const text = buildRepairFindingsText((request as { findings?: unknown }).findings as readonly RepairFindingText[]);
  if (Object.prototype.hasOwnProperty.call(inputParams, input) && inputParams[input] === text) return null;
  return { input, write: { [input]: text } };
}

// ---------------------------------------------------------------------------
// Per-run user elevation (ELEVATES ONLY).
// ---------------------------------------------------------------------------

/** A present human's per-run choice. Structurally can ONLY strengthen: it forces
 * checkpoints ON. There is deliberately no "requestOff" field — a run choice can
 * never weaken a gate the lattice fired (nor a `required` bound). */
export interface RunElevation {
  forceOn?: LifecycleCheckpoint[];
}

// ---------------------------------------------------------------------------
// Evaluation input + output.
// ---------------------------------------------------------------------------

export interface EvaluatePolicyInput {
  checkpoint: LifecycleCheckpoint;
  artifactType: string;
  destinationClass: DestinationClass;
  originKind: LifecycleOriginKind;
  /** A human is present on the run (recommendation runs for human-present only;
   * headless auto-applies/skips and NEVER parks — epic decision 6). */
  humanPresent: boolean;
  /** The `changes_requested` signal, when known — makes verification fire. At
   * produced-event time it is typically undefined (the signal is later), so
   * verification defaults to INDETERMINATE. */
  changesRequestedOccurred?: boolean;
  orgRule: OrgPolicyRule;
  manifest?: CompiledManifestLifecycle;
  /** A person's standing REVIEW waiver that fits this work and holds for it
   * (cinatra#6436), resolved by the caller. It has a manifest skip's reach and no
   * more: the REVIEW checkpoint only, where the org is silent and the class is not
   * external. */
  waiver?: ReviewWaiverInForce;
  elevation?: RunElevation;
}

/** The waiver a caller found in force, by its id. */
export interface ReviewWaiverInForce {
  readonly waiverId: string;
}

/** The lattice verdict. `fired` is the single boolean every emitter branches on;
 * the rest is provenance for the run-timeline record. */
export type PolicyOutcome =
  /** Org-`required`: the org's own bound fires the gate, and nothing below can
   * weaken it. Says nothing about WHO may decide it. */
  | "required"
  /** The gate fires by default/manifest/elevation. */
  | "fire"
  /** The gate does not fire (default/manifest skip, or a non-external
   * indeterminate default). */
  | "skip"
  /** Org-`forbidden`: the gate is barred (a hard non-fire). */
  | "forbidden"
  /** Unevaluable policy on an EXTERNAL-effect class: the protected effect is
   * BLOCKED (fail-closed) until an explicit later policy decision. */
  | "policy_unresolved";

export interface PolicyDecision {
  outcome: PolicyOutcome;
  /** Convenience: the checkpoint's gate actually fires. */
  fired: boolean;
  /** A stable, human-readable reason for the run-timeline record. */
  reason: string;
  /** Which lattice layer produced the outcome (for observability). */
  decidedBy: "org-bound" | "core-default" | "manifest" | "waiver" | "elevation" | "fail-closed";
}

// ---------------------------------------------------------------------------
// Core defaults (NORMATIVE — the lattice is implementable from this alone).
// ---------------------------------------------------------------------------

/** A core-default verdict before the external-effect fail-closed resolution.
 * `indeterminate` = the default cannot decide at produced-event time (it
 * depends on a later signal); the caller resolves it to `policy_unresolved`
 * (external) or `skip` (non-external). */
export type CoreDefault = "fire" | "skip" | "indeterminate";

/**
 * The normative core default for a checkpoint in the UNCONSTRAINED region.
 *
 *   recommendation — ON for human-present runs (skip-when-empty is a downstream
 *     concern; the lattice fires it), OFF (skip) for headless runs.
 *   review — ON for durable agent-produced artifacts AND for anything with an
 *     external-effect class; OFF for ephemeral/intermediate; OFF (skip) for a
 *     plain human-provided local artifact.
 *   verification — ON on a remote apply (external_publish) and whenever
 *     `changes_requested` occurred; otherwise INDETERMINATE (the signal is
 *     later).
 */
export function coreDefault(input: {
  checkpoint: LifecycleCheckpoint;
  destinationClass: DestinationClass;
  originKind: LifecycleOriginKind;
  humanPresent: boolean;
  changesRequestedOccurred?: boolean;
}): CoreDefault {
  const { checkpoint, destinationClass, originKind, humanPresent } = input;
  switch (checkpoint) {
    case "recommendation":
      return humanPresent ? "fire" : "skip";
    case "review":
      if (isExternalEffectClass(destinationClass)) return "fire";
      if (originKind === "intermediate") return "skip";
      if (originKind === "agent_produced") return "fire";
      return "skip"; // user_provided, non-external, durable
    case "verification":
      if (input.changesRequestedOccurred) return "fire";
      if (destinationClass === "external_publish") return "fire"; // remote apply
      return "indeterminate";
    default: {
      const _exhaustive: never = checkpoint;
      void _exhaustive;
      return "indeterminate";
    }
  }
}

// ---------------------------------------------------------------------------
// The lattice evaluator.
// ---------------------------------------------------------------------------

/**
 * Evaluate the policy lattice for one checkpoint. Total + deterministic.
 *
 * Precedence: org bound (required/forbidden are absolute) → core default (silent
 * region) → manifest skip (silent, non-external only) → a person's review waiver
 * (review only; silent, non-external only) → per-run elevation
 * (force-on only) → external-effect fail-closed for an indeterminate default.
 */
export function evaluatePolicy(input: EvaluatePolicyInput): PolicyDecision {
  const {
    checkpoint,
    destinationClass,
    originKind,
    humanPresent,
    changesRequestedOccurred,
    orgRule,
    manifest,
    waiver,
    elevation,
  } = input;

  // Layer 1 — ORG BOUNDS beat everything.
  if (orgRule.bound === "required") {
    // Nothing below can weaken a required gate (elevation only strengthens; a
    // manifest skip is ignored).
    return {
      outcome: "required",
      fired: true,
      reason: `org policy requires ${checkpoint} for this class`,
      decidedBy: "org-bound",
    };
  }
  if (orgRule.bound === "forbidden") {
    // A hard non-fire: no manifest/elevation can fire a forbidden gate.
    return {
      outcome: "forbidden",
      fired: false,
      reason: `org policy forbids ${checkpoint} for this class`,
      decidedBy: "org-bound",
    };
  }

  // Layer 2 — CORE DEFAULT (org is silent → the unconstrained region).
  const base = coreDefault({
    checkpoint,
    destinationClass,
    originKind,
    humanPresent,
    changesRequestedOccurred,
  });

  // Resolve an INDETERMINATE default via the external-effect fail-closed rule
  // BEFORE manifest/elevation: an unevaluable external-effect gate blocks (and a
  // manifest may never skip it); a non-external one proceeds ungated but an
  // elevation may still force it on.
  if (base === "indeterminate") {
    if (isExternalEffectClass(destinationClass)) {
      // Elevation cannot resolve an unevaluable external effect — the block is
      // released only by an explicit later policy decision.
      return {
        outcome: "policy_unresolved",
        fired: false,
        reason: `${checkpoint} policy is unevaluable for an external-effect class — blocked pending an explicit decision`,
        decidedBy: "fail-closed",
      };
    }
    // Non-external + indeterminate → proceed ungated, unless the run elevates.
    if (elevation?.forceOn?.includes(checkpoint)) {
      return {
        outcome: "fire",
        fired: true,
        reason: `per-run elevation forced ${checkpoint} on`,
        decidedBy: "elevation",
      };
    }
    return {
      outcome: "skip",
      fired: false,
      reason: `${checkpoint} default is indeterminate for a non-external class — proceed ungated`,
      decidedBy: "core-default",
    };
  }

  // Layer 3 — MANIFEST refinement (silent region, non-external only). A manifest
  // skip on an external-effect class is IGNORED (external gates fail closed).
  let outcome: PolicyOutcome = base === "fire" ? "fire" : "skip";
  let decidedBy: PolicyDecision["decidedBy"] = "core-default";
  let reason =
    base === "fire"
      ? `core default fires ${checkpoint}`
      : `core default skips ${checkpoint}`;

  const manifestWantsSkip = manifest?.requestedSkips?.includes(checkpoint) === true;
  if (manifestWantsSkip && base === "fire" && !isExternalEffectClass(destinationClass)) {
    outcome = "skip";
    decidedBy = "manifest";
    reason = `agent manifest requested ${checkpoint} skipped (org silent, non-external)`;
  }

  // Layer 3b — A PERSON'S REVIEW WAIVER (cinatra#6436), under the limits of a
  // manifest skip. An org bound already returned above, so a required review is
  // asked whatever was waived.
  if (waiver && checkpoint === "review" && outcome === "fire" && !isExternalEffectClass(destinationClass)) {
    outcome = "skip";
    decidedBy = "waiver";
    reason = `a person waived ${checkpoint} for the scope of this run (org silent, non-external)`;
  }

  // Layer 4 — PER-RUN ELEVATION (force-on only; strengthens, never weakens).
  if (elevation?.forceOn?.includes(checkpoint) && outcome === "skip") {
    outcome = "fire";
    decidedBy = "elevation";
    reason = `per-run elevation forced ${checkpoint} on`;
  }

  // At this point `outcome` is only ever "fire" or "skip": org bounds
  // (required/forbidden) and the fail-closed (policy_unresolved) all returned
  // earlier, so a fired gate here is exactly "fire".
  return {
    outcome,
    fired: outcome === "fire",
    reason,
    decidedBy,
  };
}

// ---------------------------------------------------------------------------
// ADMIN INPUT PARSING (cinatra#2047 defect D-3).
//
// The lattice's top layer finally has a write path, so untrusted operator input
// has to become a well-formed policy key. Parsing lives HERE, with the vocabulary
// it validates against, so the admitted values can never drift from the axes the
// evaluator branches on — and so the whole parse is unit-testable without a DB,
// a session or a form runtime.
//
// FAIL-CLOSED BY OMISSION: `silent` is not a storable bound (it is the ABSENCE of
// a row), so it is rejected here rather than silently coerced — retracting a
// bound is a DELETE, a distinct operator intent.
// ---------------------------------------------------------------------------

/** The wildcard artifact-type token. Mirrors `POLICY_ARTIFACT_TYPE_WILDCARD` in
 * the store; duplicated (not imported) so this pure module stays DB-free. */
export const POLICY_ARTIFACT_TYPE_WILDCARD_TOKEN = "*";

/** A parsed, validated org bound ready for `upsertLifecyclePolicyRule`. */
export interface ParsedPolicyBoundInput {
  checkpoint: LifecycleCheckpoint;
  artifactType: string;
  destinationClass: DestinationClass;
  originKind: LifecycleOriginKind;
  bound: "required" | "forbidden";
}

/** A parsed policy KEY (no bound) — what a delete needs. */
export type ParsedPolicyKeyInput = Pick<
  ParsedPolicyBoundInput,
  "checkpoint" | "artifactType" | "destinationClass" | "originKind"
>;

export type PolicyInputParse<T> = { ok: true; value: T } | { ok: false; error: string };

/** The raw, untrusted shape a form / route hands in. */
export type RawPolicyInput = Record<string, unknown>;

function readString(raw: RawPolicyInput, key: string): string {
  const v = raw[key];
  return typeof v === "string" ? v.trim() : "";
}

function parseKey(raw: RawPolicyInput): PolicyInputParse<ParsedPolicyKeyInput> {
  const checkpoint = readString(raw, "checkpoint");
  if (!(LIFECYCLE_CHECKPOINTS as readonly string[]).includes(checkpoint)) {
    return { ok: false, error: `Unknown checkpoint "${checkpoint || "(empty)"}".` };
  }
  const destinationClass = readString(raw, "destinationClass");
  if (!(DESTINATION_CLASSES as readonly string[]).includes(destinationClass)) {
    return { ok: false, error: `Unknown destination class "${destinationClass || "(empty)"}".` };
  }
  const originKind = readString(raw, "originKind");
  if (!(LIFECYCLE_ORIGIN_KINDS as readonly string[]).includes(originKind)) {
    return { ok: false, error: `Unknown origin kind "${originKind || "(empty)"}".` };
  }
  // `artifact_type` is free text (any installed extension may define a type), so
  // it is validated for SHAPE only: non-empty, bounded, no whitespace-only value.
  // `*` is legal and means "every type for this (checkpoint, destination, origin)"
  // — an exact type always beats it at resolve time.
  const artifactType = readString(raw, "artifactType");
  if (!artifactType) return { ok: false, error: "Artifact type is required (use * for all types)." };
  if (artifactType.length > 200) return { ok: false, error: "Artifact type is too long." };
  if (/\s/.test(artifactType)) return { ok: false, error: "Artifact type cannot contain spaces." };

  return {
    ok: true,
    value: {
      checkpoint: checkpoint as LifecycleCheckpoint,
      artifactType,
      destinationClass: destinationClass as DestinationClass,
      originKind: originKind as LifecycleOriginKind,
    },
  };
}

/** Parse + validate an operator's bound. Rejects `silent` (retracting a bound is
 * a delete) and any out-of-vocabulary axis value. */
export function parsePolicyBoundInput(
  raw: RawPolicyInput,
): PolicyInputParse<ParsedPolicyBoundInput> {
  const key = parseKey(raw);
  if (!key.ok) return key;

  const bound = readString(raw, "bound");
  if (bound !== "required" && bound !== "forbidden") {
    return {
      ok: false,
      error:
        bound === "silent"
          ? "Silent is the absence of a bound — remove the rule instead of saving it as silent."
          : `Bound must be "required" or "forbidden".`,
    };
  }

  return { ok: true, value: { ...key.value, bound } };
}

/** Parse + validate the KEY of a bound to retract. */
export function parsePolicyKeyInput(raw: RawPolicyInput): PolicyInputParse<ParsedPolicyKeyInput> {
  return parseKey(raw);
}

// ---------------------------------------------------------------------------
// Manifest-declaration COMPILE (cinatra#2047 defect D-1)
// ---------------------------------------------------------------------------
//
// S0 decided the contract — "agent-manifest declarations (`metadata.cinatra`
// block compiled onto `agent_templates`, trigger-style)" — and S2 shipped the
// repair route that READS it (`resolveRepairCapable`). Nothing ever COMPILED it:
// no install path wrote the column, so `repairCapable` could not be declared by
// any package and every `changes_requested` dead-ended in a human escalation
// (the S8 acceptance defect D-1).
//
// These helpers are that missing compile step. They live HERE, beside the
// `CompiledManifestLifecycle` contract they produce, so the install seed builder
// and the boot-time core projection share one implementation without either
// module minting a new node on the locked dev-perf route graphs.
//
// Two producers of a compiled declaration exist, in this precedence:
//   1. the package's own `package.json#cinatra.lifecycle` block (the EXTENSION
//      contract — an extension that implements its own repair declares it);
//   2. a CORE-registered producer overlay (the first repairing producer's
//      declaration lives in core because its repair implementation lives in
//      core — see `lifecycle-repair-producer-registry`).
// The overlay wins per KEY; the merge is otherwise additive.
//
// Persisted form: JSON-as-text on `agent_templates.lifecycle_config`, exactly
// the shape the orchestration store and the repair route already read.


const LIFECYCLE_CHECKPOINT_SET = new Set(["recommendation", "review", "verification"]);

/**
 * Read the `cinatra.lifecycle` declaration off an agent package manifest.
 *
 * Contract: "quietly empty on bad input, never throws" — the same posture the
 * `produces` reader carries, so a hostile/legacy manifest can never crash an
 * install. The STRICT refusal of a malformed block happens earlier, at manifest
 * PARSE time (`agentLifecycleDeclarationSchema`); this reader is the defensive
 * second line for callers holding an unvalidated blob.
 */
export function readManifestLifecycle(manifest: unknown): CompiledManifestLifecycle | null {
  try {
    if (!manifest || typeof manifest !== "object") return null;
    const cinatra = (manifest as { cinatra?: unknown }).cinatra;
    if (!cinatra || typeof cinatra !== "object") return null;
    const raw = (cinatra as { lifecycle?: unknown }).lifecycle;
    return normalizeLifecycle(raw);
  } catch {
    return null;
  }
}

/**
 * Normalize an arbitrary blob into a `CompiledManifestLifecycle`, dropping every
 * member that does not satisfy the contract. Returns null when nothing survives
 * (so an empty/absent declaration writes SQL NULL rather than `"{}"`).
 */
export function normalizeLifecycle(raw: unknown): CompiledManifestLifecycle | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const src = raw as Record<string, unknown>;
  const out: CompiledManifestLifecycle = {};

  const skips = src.requestedSkips;
  if (Array.isArray(skips)) {
    const kept = skips.filter(
      (s): s is "recommendation" | "review" | "verification" =>
        typeof s === "string" && LIFECYCLE_CHECKPOINT_SET.has(s),
    );
    if (kept.length > 0) out.requestedSkips = Array.from(new Set(kept));
  }

  const produced = src.producedTypes;
  if (Array.isArray(produced)) {
    const kept = produced.filter((t): t is string => typeof t === "string" && t.length > 0);
    if (kept.length > 0) out.producedTypes = Array.from(new Set(kept));
  }

  if (typeof src.repairCapable === "boolean") out.repairCapable = src.repairCapable;

  const findingsInput = src.repairFindingsInput;
  if (findingsInput && typeof findingsInput === "object" && !Array.isArray(findingsInput)) {
    const input = (findingsInput as { input?: unknown }).input;
    if (isRepairFindingsInputName(input)) out.repairFindingsInput = { input };
  }

  const regenerate = readRegenerateList(src.regenerate);
  if (regenerate) out.regenerate = regenerate;

  return Object.keys(out).length > 0 ? out : null;
}

/**
 * Merge a manifest-declared lifecycle with a CORE overlay. The overlay wins per
 * key (a core-implemented capability is authoritative over a manifest edit);
 * every other key carries forward. Either side may be null.
 */
export function mergeLifecycle(
  manifestSide: CompiledManifestLifecycle | null | undefined,
  coreOverlay: CompiledManifestLifecycle | null | undefined,
): CompiledManifestLifecycle | null {
  if (!manifestSide && !coreOverlay) return null;
  const merged: CompiledManifestLifecycle = { ...(manifestSide ?? {}), ...(coreOverlay ?? {}) };
  return Object.keys(merged).length > 0 ? merged : null;
}

/**
 * The JSON-as-text form persisted on `agent_templates.lifecycle_config`. Keys are
 * emitted in a STABLE order so re-installing the same tarball writes byte-identical
 * text (the install seed is otherwise deterministic and the version snapshot hash
 * must not drift). Returns null for an empty declaration → the column stays NULL.
 */
export function serializeLifecycleConfig(
  lifecycle: CompiledManifestLifecycle | null | undefined,
): string | null {
  if (!lifecycle) return null;
  const ordered: Record<string, unknown> = {};
  if (lifecycle.producedTypes && lifecycle.producedTypes.length > 0) {
    ordered.producedTypes = [...lifecycle.producedTypes];
  }
  if (lifecycle.repairCapable !== undefined) ordered.repairCapable = lifecycle.repairCapable;
  if (lifecycle.repairFindingsInput) {
    ordered.repairFindingsInput = { input: lifecycle.repairFindingsInput.input };
  }
  // cinatra#4264: the regenerate list, sorted by `artifactNode` in code-unit
  // order, each entry's members in a fixed order. Every writer road either
  // re-projects it from a readable manifest or, with none, revalidates the
  // stored list against the new flow before it writes (A1b).
  if (lifecycle.regenerate && lifecycle.regenerate.length > 0) {
    ordered.regenerate = [...lifecycle.regenerate]
      .sort((a, b) => (a.artifactNode < b.artifactNode ? -1 : a.artifactNode > b.artifactNode ? 1 : 0))
      .map((e) => ({ artifactNode: e.artifactNode, step: e.step, noteInput: e.noteInput }));
  }
  if (lifecycle.requestedSkips && lifecycle.requestedSkips.length > 0) {
    ordered.requestedSkips = [...lifecycle.requestedSkips];
  }
  const producers = lifecycle.artifactProducers;
  if (producers && Object.keys(producers).length) {
    ordered.artifactProducers = Object.fromEntries(Object.keys(producers).sort().map(id => {
      const { modelNode, step, artifactNode } = producers[id];
      return [id, { modelNode, step, artifactNode }];
    }));
  }
  if (Object.keys(ordered).length === 0) return null;
  return JSON.stringify(ordered);
}

/** Refresh only the flow projection when a writer retains the row's declarations.
 * Undefined means the writer can omit this column from its patch. */
export function refreshArtifactProducers(
  stored: string | null | undefined,
  producers: ArtifactProducers | undefined,
): string | null | undefined {
  if (!producers) return undefined;
  const previous = parseLifecycleConfigText(stored);
  if (!previous?.artifactProducers && !Object.keys(producers).length) return undefined;
  const next = serializeLifecycleConfig({ ...previous, artifactProducers: producers });
  return next === stored ? undefined : next;
}

/** The RAW `regenerate` value of a stored `lifecycle_config` text, or undefined
 * when the column is NULL or the text carries no such key (cinatra#4264). Raw on
 * purpose: a writer that keeps the stored column (no readable manifest) hands
 * this value to the regenerate check against the new flow, so a stored list
 * the normalizer would drop is refused there, never silently kept.
 *
 * THROWS on text it cannot read (empty, unparseable, or not a JSON object):
 * such text may have carried a list, so reading it as "no list" would let a
 * writer keep it unchecked. Every writer refuses on this throw, as on a failed
 * row read. The column is JSON text or NULL; an empty text is not "NULL". */
export function readStoredRegenerate(raw: string | null | undefined): unknown {
  if (raw === null || raw === undefined) return undefined;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    throw new Error(
      `the stored lifecycle declaration cannot be read (${err instanceof Error ? err.message : String(err)})`,
    );
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error("the stored lifecycle declaration cannot be read (it is not a JSON object)");
  }
  return (parsed as Record<string, unknown>).regenerate;
}

/** Parse the persisted JSON-as-text back into the compiled declaration
 * (fail-soft: malformed text reads as absent). */
export function parseLifecycleConfigText(raw: string | null | undefined): CompiledManifestLifecycle | null {
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw);
    const declared = normalizeLifecycle(parsed);
    const map = parsed?.artifactProducers;
    if (!map || typeof map !== "object" || Array.isArray(map)) return declared;
    const entries = Object.entries(map).filter(([id, value]) => {
      if (!id || !value || typeof value !== "object") return false;
      const entry = value as Record<string, unknown>;
      return [entry.modelNode, entry.step, entry.artifactNode].every(v => typeof v === "string" && v.length);
    });
    return entries.length ? { ...declared, artifactProducers: Object.fromEntries(entries) as ArtifactProducers } : declared;
  } catch {
    return null;
  }
}
