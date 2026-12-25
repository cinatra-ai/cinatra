/**
 * THE REVIEW CORE (cinatra#2929, epic #2926 W2b).
 *
 * ONE CORE, TWO INPUTS. A review can be asked for in two ways, and until this
 * module existed the two ways answered to nothing in common:
 *
 *   DECLARED  — a template step that NAMES the artifacts it reviews. They are
 *               inputs to that step, and the marker on the gate says which
 *               input carries them.
 *   PRODUCED  — an output the agent DECLARED artifact-bound (the typed output
 *               declaration on its package), CONFIRMED by the recorded artifact
 *               write.
 *
 * Both prove a BINDING first, and then — and only then — go through the same
 * policy. The declared kind keeps its own checks that a decision has exactly
 * one path; those live at its call site, because they are about the gate it
 * emits and the legacy gate it must not emit beside it, not about the decision.
 *
 * A REVIEW EXISTS ONLY FOR ARTIFACT-BOUND WORK. That sentence is this module's
 * whole reason to exist: an agent whose outputs are bound to no artifact, and
 * whose template names no review step, never reaches a review — no card on any
 * host, and no organization rule needed to say so. Before this, the produced
 * side asked only whether an artifact write had been RECORDED, which is one
 * half of the binding: any write on any run reached the policy, and the policy's
 * own default fires for durable agent-produced work. The declared side asked
 * neither half — a marked gate pinned and routed unconditionally, so the policy
 * table had no say over the one review kind an agent author states outright.
 *
 * PURE — no React, no database, no server-only. The two call sites resolve the
 * facts that do not live on their inputs (the artifact's type, the organization
 * bound, the producing agent's declarations) and inject them, exactly as the
 * orchestration pure core already required. That is what lets the same decision
 * be unit-tested against both inputs without a database, and what lets the run
 * executor reach it without growing its reachable module graph.
 */

import {
  normalizeReviewTargets,
  type ArtifactReviewTarget,
  type ReviewAnswerEntry,
} from "@/lib/artifacts/artifact-review-target";

import {
  evaluatePolicy,
  type CompiledManifestLifecycle,
  type DestinationClass,
  type LifecycleOriginKind,
  type OrgPolicyRule,
  type PolicyDecision,
  type ReviewWaiverInForce,
  type RunElevation,
} from "./lifecycle-policy";
import type { ProducedEventAxes } from "./lifecycle-orchestration";

// ---------------------------------------------------------------------------
// The one input, discriminated
// ---------------------------------------------------------------------------

/**
 * The typed output declaration on the producing agent's package, as the host
 * persists it.
 *
 * THREE-VALUED, and the third value is the point. `hasArtifactBindings` is the
 * compiler's answer to "does this agent's flow declare an artifact-bound
 * output": true and false are answers, and NULL is the absence of one — a
 * template compiled before the column existed. Treating null as false would
 * silently stop reviewing every agent installed before that compile, which is
 * the opposite of what "a review exists only for artifact-bound work" asks for:
 * the sentence removes reviews for work PROVED unbound, not for work nothing
 * has been asked about yet.
 */
export type ProducedOutputDeclaration = {
  /** Does the agent declare an artifact-bound output? Null = never compiled. */
  readonly hasArtifactBindings: boolean | null;
};

/**
 * How the write this event reports was PRODUCED, as the materialization ledger
 * recorded it (cinatra#3476).
 *
 * `null` is UNKNOWN and is never a refusal, for the same reason the declaration
 * above is three-valued: a write no ledger row names (another emitter's, a
 * revision appended outside a run) has not been proved anything about.
 */
export type ProducedWriteProvenance = {
  /** The ledger `path` of the write, or null when nothing recorded one. */
  readonly materializationPath: string | null;
};

/** The ledger path of THE DEFAULT ROAD — the pickup that files, at terminal
 *  success, an end-node output NO binding named. Restated here as a bare string
 *  because this core is pure and the ledger module is server-only. */
export const DEFAULT_ROAD_MATERIALIZATION_PATH = "default_road";

/**
 * The provenance of ONE recorded write, read off the ledger paths that name it.
 *
 * The identity a write is read back by — (org, run, artifact, revision) — is NOT
 * the ledger's unique key, so more than one row may name one write. The question
 * asked of the answer is a single one — did this write take the default road —
 * so ONE row recording it settles the answer whatever order the rows come back
 * in, and the reading is deterministic by construction rather than by an ORDER BY.
 */
export function writeProvenanceFromLedgerPaths(
  paths: readonly string[],
): ProducedWriteProvenance {
  if (paths.length === 0) return { materializationPath: null };
  if (paths.includes(DEFAULT_ROAD_MATERIALIZATION_PATH)) {
    return { materializationPath: DEFAULT_ROAD_MATERIALIZATION_PATH };
  }
  return { materializationPath: paths[0] };
}

export type ReviewCoreInput =
  | {
      readonly kind: "declared-targets";
      /** The raw value of the flow input the gate's marker names. */
      readonly targets: unknown;
    }
  | {
      readonly kind: "produced-output";
      readonly produces: ProducedOutputDeclaration;
      /** The RECORDED write. Its existence is the second half of the binding. */
      readonly writeEvent: ProducedEventAxes;
      /** How that write was produced, when the ledger recorded it (cinatra#3476).
       *  Absent or unknown leaves the declaration to answer alone. */
      readonly writeProvenance?: ProducedWriteProvenance;
    };

// ---------------------------------------------------------------------------
// Step 1 — prove the binding
// ---------------------------------------------------------------------------

/** What the binding proof answers with. `bound: false` ends the decision. */
export type ReviewBinding =
  | {
      readonly bound: true;
      readonly kind: "declared-targets";
      /** Validated, deduped and bounded — the set a gate would pin. */
      readonly targets: readonly ArtifactReviewTarget[];
    }
  | {
      readonly bound: true;
      readonly kind: "produced-output";
      readonly target: ArtifactReviewTarget;
      readonly writeEvent: ProducedEventAxes;
    }
  | { readonly bound: false; readonly why: string };

/**
 * Is this work bound to an artifact?
 *
 * ONE PREDICATE, BOTH KINDS, and the two halves it asks for differ only in
 * where they are read from:
 *
 *   declared — the marker names an input, and the value that input carries must
 *     be a usable review-target set. An unusable one is not a policy question:
 *     nothing has been named, so there is nothing to review. This is the SAME
 *     validation the gate emitter applies before it pins, hoisted ahead of the
 *     decision so the two sides cannot disagree about what a target is.
 *
 *   produced — the agent's own declaration must not PROVE the absence of an
 *     artifact-bound output, and the write must have been recorded. The write is
 *     the input's own `writeEvent`, so its presence is structural; the
 *     declaration is the half that was missing.
 *
 * Total and pure: an adversarial value answers `bound: false`, never a throw.
 */
export function proveReviewBinding(input: ReviewCoreInput): ReviewBinding {
  if (input.kind === "declared-targets") {
    const normalized = normalizeReviewTargets(input.targets);
    if (!normalized.ok) {
      return {
        bound: false,
        why: `the review step names no usable artifact: ${normalized.error}`,
      };
    }
    return { bound: true, kind: "declared-targets", targets: normalized.targets };
  }

  // PROVED UNBOUND is the only refusal here. `false` is the compiler saying it
  // looked and found no artifact-bound output; `null` is nobody having looked.
  if (input.produces.hasArtifactBindings === false) {
    return {
      bound: false,
      why: "the producing agent declares no artifact-bound output — a review exists only for artifact-bound work",
    };
  }
  // PER ARTIFACT, not per template (cinatra#3476). `hasArtifactBindings` is the
  // AGENT's declaration — the flow declares an artifact-bound output somewhere —
  // and it says nothing about WHICH write this event reports. The default road
  // files precisely what no binding named, so a write that took it is bound to no
  // declared output: it is not the work the agent said it produces, and a review
  // exists only for artifact-bound work. A list whose members were each filed
  // through a declared binding reaches a reviewer as those members; the list the
  // road would file beside them is not a target.
  if (
    input.writeProvenance?.materializationPath ===
    DEFAULT_ROAD_MATERIALIZATION_PATH
  ) {
    return {
      bound: false,
      why:
        "the recorded write took the default road — no declared binding names it, " +
        "so it is not artifact-bound work a review exists for",
    };
  }
  const target: ArtifactReviewTarget = {
    artifactId: input.writeEvent.artifactId,
    representationRevisionId: input.writeEvent.representationRevisionId,
  };
  // The write must name a real revision. A row that cannot say WHAT was written
  // is not a confirmation of anything, so it proves no binding either.
  if (
    target.artifactId.length === 0 ||
    target.representationRevisionId.length === 0
  ) {
    return {
      bound: false,
      why: "the recorded write names no artifact revision, so it confirms no binding",
    };
  }
  return {
    bound: true,
    kind: "produced-output",
    target,
    writeEvent: input.writeEvent,
  };
}

// ---------------------------------------------------------------------------
// Step 2 — the shared policy
// ---------------------------------------------------------------------------

/** The axes the review checkpoint is evaluated on, whichever kind asked. */
export type ReviewPolicyInput = {
  readonly artifactType: string;
  readonly destinationClass: DestinationClass;
  readonly originKind: LifecycleOriginKind;
  readonly humanPresent: boolean;
  readonly orgRule: OrgPolicyRule;
  readonly manifest?: CompiledManifestLifecycle;
  /** A person's waiver in force for this work (cinatra#6436). */
  readonly waiver?: ReviewWaiverInForce;
  readonly elevation?: RunElevation;
};

/**
 * Evaluate the REVIEW checkpoint. The one lattice call both kinds make.
 *
 * The policy table itself is UNCHANGED — the organization's rules first, the
 * product's defaults next, the skips an agent may declare, what a run may
 * strengthen, failing closed for work that leaves the app. What changes is who
 * asks it: the produced side always did, through `planReviewForEvent`, which now
 * asks through here; the declared side never did, and now does.
 *
 * Named rather than left as a bare `evaluatePolicy` call at two sites, because
 * "the same policy" is the claim this slice makes and a claim that lives in two
 * places is two claims.
 */
export function decideReviewPolicy(input: ReviewPolicyInput): PolicyDecision {
  return evaluatePolicy({
    checkpoint: "review",
    artifactType: input.artifactType,
    destinationClass: input.destinationClass,
    originKind: input.originKind,
    humanPresent: input.humanPresent,
    orgRule: input.orgRule,
    manifest: input.manifest,
    waiver: input.waiver,
    elevation: input.elevation,
  });
}

/**
 * Would a person's waiver take this review away (cinatra#6436)? Asked of the policy
 * itself, before a caller looks for a waiver: true only where the review would be
 * asked and the policy's own answer changes once a waiver is in force. An
 * organization bound, a destination outside the instance and a run's elevation
 * therefore each answer false here, by the one table.
 */
export function reviewCanBeWaived(input: Omit<ReviewPolicyInput, "waiver">): boolean {
  return (
    decideReviewPolicy(input).fired &&
    !decideReviewPolicy({ ...input, waiver: { waiverId: "probe" } }).fired
  );
}

// ---------------------------------------------------------------------------
// The declared kind's axes
// ---------------------------------------------------------------------------

/**
 * The axes a DECLARED review is evaluated on.
 *
 * `originKind` is `agent_produced`: the work under a template's review step is
 * what the agent made, which is exactly the provenance the lattice means by it.
 *
 * `destinationClass` is `none`, and that is a statement about what this path
 * KNOWS rather than a claim about the artifact. The destination classes above
 * `none` are typed EFFECTS the produced-event pipeline records at the write —
 * a publish, a visibility promotion, a hand-off. A declared review step names
 * artifacts it reviews and records no effect at all, so there is none to carry
 * here. It matters because `none` is the class an organization rule can be
 * SILENT on and a manifest skip may then apply to, while an external class can
 * neither be skipped nor fail open — reading a declared step as external would
 * invent an effect nobody declared.
 *
 * The consequence, stated plainly so it is not discovered later: with these axes
 * the core default for review FIRES, so a marked review step keeps opening its
 * review exactly as it did before this slice. What the policy adds is the ability
 * of an organization to FORBID one, and of an agent to declare the checkpoint
 * skipped — the two things the table exists for and the declared kind was
 * outside of.
 *
 * WHAT THIS IS NOT, so nobody reads it as more than it is. These are the facts
 * THIS PATH KNOWS, not resolved axes for the artifacts themselves. A declared
 * target could in truth be user-provided, or carry an external effect, and this
 * path has no record of either: the produced pipeline learns both AT THE WRITE,
 * and a review step names artifacts without recording anything. Two costs follow
 * and are accepted rather than hidden: an organization rule keyed to a target's
 * real provenance or effect class is not matched here, and `none` lets an agent's
 * declared skip apply where an external class would have refused it. Resolving
 * the real axes needs the declared path to carry the same recorded facts the
 * produced path has, which is a change to what a review step records — not to
 * how the decision is made.
 */
export const DECLARED_REVIEW_ORIGIN_KIND: LifecycleOriginKind = "agent_produced";
export const DECLARED_REVIEW_DESTINATION_CLASS: DestinationClass = "none";

/** What the core answers a declared review with. */
export type DeclaredReviewDecision =
  /**
   * Bound, and the policy fired for these targets. `targets` is the set the gate
   * PINS — never the caller's raw value, and never a target the policy refused.
   */
  | {
      readonly review: true;
      readonly targets: readonly ArtifactReviewTarget[];
      readonly reason: string;
      /**
       * What the answer of the step states, in the order the step named it: `targets`
       * and the artifacts whose review a person's setting takes away while the others
       * keep theirs (cinatra#6846), by the same rule as `waived` below. Absent when no
       * review is taken away. A target dropped for another reason (an agent's own
       * declared skip) is not in it.
       */
      readonly answerOrder?: readonly ReviewAnswerEntry[];
    }
  /**
   * No review. The caller falls open to its ordinary human gate — the run is a
   * template step that asked for a person either way, and a declined review must
   * never dead-end it.
   *
   * `waived` (cinatra#6532) is true ONLY when a person's setting takes the review
   * away for EVERY named target: the organization's own policy forbids it (the
   * review policy screen), or a waiver of the run's scope is in force for it
   * (cinatra#6436). A waived review passes the step as the waiver says, with no
   * human gate. Every other decline (an unusable marker, an agent's own declared
   * skip, a missing policy answer, a mix) is not a waiver and keeps the
   * ordinary human gate. A policy that cannot be read never reaches here: it
   * throws.
   */
  | { readonly review: false; readonly why: string; readonly waived: boolean };

/** THE PERSON'S WAIVER, told from every other decline by the policy's own answer: an
 * organization bound that forbids the review, or a waiver of the run's scope. */
const isWaived = (decision: PolicyDecision): boolean =>
  (decision.outcome === "forbidden" && decision.decidedBy === "org-bound") || decision.decidedBy === "waiver";

/**
 * Decide a declared review from a proved binding and one policy answer per
 * target.
 *
 * ONE ANSWER PER TARGET, AND THE SET IS FILTERED BY IT. A review step may name
 * artifacts of several types, and the organization's rules are keyed by type — so
 * the set can disagree with itself, and the decision cannot be a single verdict
 * over the whole set without breaking something.
 *
 * A FORBIDDEN BOUND IS ABSOLUTE. That is the policy table's own first rule:
 * nothing below an org bound can fire a gate the organization barred. So a
 * refused target is REMOVED from what the gate pins rather than carried along
 * inside a gate that fired for one of its neighbours — which is what "any fire
 * wins over the whole set" would have done, and would have put an artifact under
 * a review its organization forbade.
 *
 * The gate opens for whatever survives; nothing surviving is no review at all,
 * and the caller falls open to its ordinary human gate. The filtering matters
 * only where the set disagrees with itself, which is the case the aggregate
 * verdict got wrong: a set whose members all fire pins exactly what it named.
 */
export function decideDeclaredReview(input: {
  readonly binding: ReviewBinding;
  /** One policy answer per proved target, in the same order. */
  readonly perTarget: readonly PolicyDecision[];
}): DeclaredReviewDecision {
  const { binding } = input;
  if (!binding.bound) return { review: false, why: binding.why, waived: false };
  if (binding.kind !== "declared-targets") {
    return {
      review: false,
      why: "a produced-output binding is decided through the produced path's own plan",
      waived: false,
    };
  }
  const firing: ArtifactReviewTarget[] = [];
  const answerOrder: ReviewAnswerEntry[] = [];
  let firedReason: string | null = null;
  binding.targets.forEach((target, index) => {
    const decision = input.perTarget[index];
    // NO ANSWER IS NOT A REFUSAL. A caller that resolved fewer answers than
    // targets has failed to decide, not decided against — and dropping a target
    // for a resolver fault would quietly narrow what a person reviews. The
    // per-target answers are total in practice; this keeps the failure visible
    // as an unfiltered target rather than an invisible omission.
    if (decision === undefined || decision.fired) {
      firing.push(target);
      answerOrder.push({ ...target, waived: false });
      if (decision?.fired && firedReason === null) firedReason = decision.reason;
    } else if (isWaived(decision)) {
      answerOrder.push({ ...target, waived: true });
    }
  });
  if (firing.length === 0) {
    const first = input.perTarget[0];
    return {
      review: false,
      why: first
        ? `the policy opens no review for this work: ${first.reason}`
        : "no policy answer was resolved for the named artifacts",
      // The person's waiver, for every target.
      waived:
        input.perTarget.length === binding.targets.length &&
        input.perTarget.length > 0 &&
        input.perTarget.every(isWaived),
    };
  }
  return {
    review: true,
    targets: firing,
    reason: firedReason ?? "the policy opens a review for this work",
    ...(answerOrder.some((entry) => entry.waived) ? { answerOrder } : {}),
  };
}
