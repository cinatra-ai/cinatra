import { notFound, redirect } from "next/navigation";
import { cloneElement, isValidElement, type ReactNode } from "react";
import { RUN_STEP_QUERY_KEY, buildAgentInstancePath, buildAgentWorkspacePath, buildRunStepPath } from "@/lib/agent-url";
import {
  canonicalRunPath,
  homeRedirectFor,
  launchScopeAnchorForScope,
  launchScopeInstanceLabel,
  parseLaunchScopeAnchor,
  readLaunchScopeAnchor,
  successorLaunchBase,
} from "@/lib/launch-scope-anchor";
import { scopeSurfaceCrumbEntries, type ScopeSurfaceNameInput, type ScopeSurfaceRef } from "@/lib/scope-surfaces";
import Link from "next/link";
import { inArray } from "drizzle-orm";
import { Main } from "@/components/layout/main";
import { RunStartRefusedPanel, RunStartNeedsConnectionPanel } from "./run-start-refused-panel";
import { connectorSetupRoute } from "./actionable-preflight-error";
import {
  getActorContext,
  getAuthSession,
  isPlatformAdmin,
  resolveOrgRoleForSession,
} from "@/lib/auth-session";
import {
  betterAuthDb,
  betterAuthUsers,
  readOrgsWithTeamsForUserActiveOnly,
  readProjectsForUser,
} from "@/lib/better-auth-db";
import { readAgentTemplateBySlug, readAgentRunById, readAgentRunMessages, readAgentTemplates, readRunCoOwners } from "./store";
import { readRunCrumbIdentity } from "./run-crumb-identity";
import { runReaderFromSession } from "./run-reader";
import { randomUUID } from "node:crypto";
import { RunStartedRuns } from "./run-started-runs";
import { resolveEffectivePolicy, buildScopeReason, resolveTemplateVisibilityActor, buildActorContextFromPrimitive } from "./auth-policy";
import type { ActorRoleHints } from "./auth-policy";
import { buildRunStepperSteps, type RunStepperPolicyStep } from "./run-stepper-steps";
import {
  listReviewGatesForRun,
  readReviewGate,
  isParkedOnProducedReview,
  readRunReviewSlot,
  readVerificationRecordsForGates,
  type ReviewGateRow,
} from "./artifact-review-gate-store";
import { readLifecycleDecisionsForRun } from "./lifecycle-policy-store";
import { buildRunStepRail, electCurrentReviewGate, type RailGate, type RailMessage, type RunStepRailEntry } from "./run-step-rail";
import { reviewSettledOutcomeFromDisposition } from "@/lib/artifacts/review-surface-model";
import { RunStepRailPanel } from "./run-step-rail-panel";
import { readRecommendationParkForRun } from "./recommendation-hold";
// WAS THE RUN'S SKILLS QUESTION ANSWERED (cinatra#3047)? Asked of the module
// that owns the answer — the same ladder the settled card is drawn from — and
// passed DOWN to the run panel, which draws no recommendation card of its own.
import {
  recommendationDecidedForRun,
  resolveRecommendationHoldStateForActor,
} from "./run-recommendation-core";
import { deriveRunHitlContext } from "./hitl-context";
import { PRE_EXECUTION_RUN_STATUSES } from "./run-status";
// WHICH MOMENT IS THE RUN STANDING AT (cinatra#3221, fix leg 3)? Asked of the
// ONE classifier, which is the only module that reads how a moment is spelled
// -- PLAN (B) section 6: "no screen re-derives a moment".
import {
  runStandsAtMidRunScreenMoment,
  runStandsAtScheduleMoment,
} from "./run-surface-status";
// The step from the run's review slot to what the review step draws
// (cinatra#2970). A leaf, so this server component can call it.
import { runReviewStepReading, runReviewStepSettled } from "./run-review-slot-reading";
import { RecommendationHoldCard } from "./run-recommendation-chip-row";
import { LifecycleCardSurfaceProvider } from "./lifecycle-card-runtime";
// THE RUN PAGE'S CHROME (cinatra#3487) — the one module that mounts a prompt
// window, and the frame every run-detail screen registers with.
import { RunPageChrome } from "./run-page-chrome";
// §VII's card on the `run_card` host (cinatra#2789, epic #2784 S9e) — see the
// mount below for what it draws and what it deliberately does not.
import { VerificationSummaryCard } from "./verification-summary-card";
// §IV's review card, and the placeholder it replaces — the two components the
// run page's panel draws the run's review slot with (cinatra#2997). The setup
// run page's review step draws the same slot with the same two, so the review a
// run owes reads the same on both screens (cinatra#2970).
import { LIFECYCLE_VIEW_SCHEMA_VERSION, ReviewGateCard } from "./review-gate-card";
import { ReviewGatePlaceholder } from "./review-gate-states";
// One import for both card refs: §VII's audit card is addressed by its GATE and
// §VI's schedule card by its RUN, and the two codecs live in one module.
import {
  encodeLifecycleGateRef,
  encodeScheduleRunRef,
} from "@/lib/lifecycle/lifecycle-card-ref";
import { AuthzError } from "@/lib/authz";
// The standard not-authorized panel every run surface refuses with
// (cinatra#2934, the fifth graded proof set) — see `runScreenAccessAnswer`
// below for which refusal reaches it and which one does not.
import { RunNotAuthorizedPanel } from "./run-not-authorized-panel";
import type { PrimitiveActorContext } from "@cinatra-ai/mcp-client";
// agent_run mounts the generic ExtensionPermissionsClient.
// Type re-exports (AvailableScopes, CoOwnerView) originate from their
// canonical sources to keep this file decoupled from the
// permissions-tab-client.tsx wrapper.
import { ExtensionPermissionsClient } from "@/components/extension-permissions-client";
import type { OwnerView as CoOwnerView } from "@/components/permissions-form";
import type { AvailableScopes } from "@/components/access-combobox";
import { removeRunOwner } from "./run-sharing-actions";
import { RunAgentButton } from "./run-dialog";
import { createAndTriggerRunWithContext, buildSubmissionMapByStepIndex, readAnsweredContextHistory, type AnsweredContextRailReading, type SubmissionMapEntries } from "./run-actions";
import { SetupCompletionWatcher } from "./setup-completion-watcher";
// cinatra#2933 (lifecycle-b W5b) — who may TYPE in a run's prompt window is the
// run's own access, resolved on the server so no window is drawn for a person
// whose message it would refuse.
import { canRespondInRunWindow } from "@/lib/lifecycle/run-window-turn";
import { TriggerStepWatcher } from "./trigger-step-watcher";
import { type SerializedAgentRunMessage } from "./agentic-run-panel";
import { AgentPageLayout, AgentPanelBody } from "./agent-page-layout";
import { OrchestratorStepperPanel, type StepperStep, type DeclaredStepReplay } from "./orchestrator-stepper-panel";
import { TriggerScreenClient } from "./trigger-screen-client";
import { estimateRunDuration } from "./trigger-duration-estimate";
// §VI's card on the `run_card` host (cinatra#2788, epic #2784 S9d), reached
// through the run page's SCHEDULE STEP and — since cinatra#3004 — through the
// run's own schedule tab. Two adapters, one renderer; see the mounts below.
import { ScheduleRailStepRow, ScheduleStepSurface } from "./schedule-rail-step";
import { RunScheduleTab } from "./run-schedule-tab";
// §V's card at its plan-designated rail position (cinatra#2790, epic #2784 S9f):
// the recommendation is the run's FIRST step, and it answers the SAME question
// the setup run page's recommendation row asks (cinatra#2970) — one predicate,
// read by both screens.
import {
  recommendationRailEntry,
  recommendationRailStepOpens,
} from "./recommendation-rail-entry";
import { RecommendationRailStepRow } from "./recommendation-rail-step";
// The two columns of the run surface — the step rail on the left, the selected
// step's own surface on the right. The run page composes the frame around its
// own rail rows and run detail; the setup run page composes the whole frame from
// it, with the shared row for steps that carry no anchors of their own
// (cinatra#2970).
import { RunStopFollower, RunSurfaceRail, RunSurfaceRailRow } from "./run-surface-rail";
// The step's own shape, and the setup page's step-to-row mapping. Both read from
// modules with NO "use client" directive, never from the client one: this screen
// is a server component and it EVALUATES them, which a client reference cannot
// answer (`instance-screens-client-boundary.test.ts`).
import {
  isRunSurfaceStepSelectable,
  visibleReplayEntries,
  runSurfaceRailNumberedCount,
  runSurfaceRailNumerals,
  runSurfaceStepDrawsGlyph,
  type RunInputStepKey,
  type RunStepSelection,
  type RunSurfaceRailStep,
  parseRunStepSelection,
  runOptionalStepFailureStepKey,
  runReviewAuditStepKey,
  runReviewGateStepKey,
  runStepDrawingTheAddressedGate,
} from "./run-surface-rail-step";
// cinatra#6415: the steps a run's agents declared optional that failed and were skipped.
import { readOptionalStepFailuresForRun } from "./optional-step-failure-store";
import { HiddenWhileStepReplayOpen, OptionalStepFailureDetail } from "./run-step-rail-extra-entry";
import { buildSetupRailSteps, type SetupRailStep } from "./setup-run-surface-steps";
// The labels come from a module with NO "use client" directive, deliberately:
// this screen is a server component, and a constant imported from the rail's own
// client module reaches it as a client reference whose `.schedule` reads
// `undefined` rather than the label (cinatra#2970).
import { RUN_SURFACE_RAIL_LABELS } from "./run-surface-rail-labels";
// The run's last step and its readings (cinatra#3029). Another module with NO
// "use client" directive, for the same reason the labels are: the server screen
// reads the real words.
import {
  RUN_MADE_STEP_LABEL,
  runMadeReading,
  type RunMadeArtifactRow,
} from "./run-made-reading";
import { RunMadeStepSurface } from "./run-made-step-surface";
import { buildRunInputRailSteps, buildAnsweredContextRailSteps } from "./run-input-rail-steps";
// The gate's own screen names its rail row, by the same rule the gate's card
// titles itself (cinatra#3221) -- one derivation, so the row and the card
// cannot say two different things about one gate.
import {
  humanizeFieldName,
  HITL_PLACEHOLDER_FIELD_NAME,
} from "./humanize-field-name";
import {
  buildRunInputSteps,
  openRunInputStepKey,
  runAtInputMoment,
  runCarriesInputSteps,
  runHasAnsweredInputStep,
} from "./run-input-steps";
// THE SCHEMA THE SETUP LOOP ACTUALLY ASKS FROM (cinatra#3068 convergence). A
// stored `input_schema: {}` is resolved from the installed agent's OAS at
// execution time, so a screen reading the stored one alone would name no input
// step for exactly the agents whose form is nevertheless asked.
import { resolveTemplateInputSchema } from "./input-schema-resolver";
import { readRunTriggerByRunId } from "./trigger-store";
// Did a confirmed conversation proposal create this run? The one fact the
// schedule-step picker below cannot read off the trigger row itself.
import { readProposalConsumeByRunId } from "./trigger-schedule-proposal-store";

// ---------------------------------------------------------------------------
// Schedule tab visibility helper.
//
// Visibility rule:
//   - agent_run_triggers row exists AND triggerType IN ('scheduled','recurring')
//     → show the persistent Schedule tab, which since cinatra#3004 IS the
//       schedule form (`RunScheduleTab` → `ScheduleProposalCard`)
//   - otherwise → show the first-step form (TriggerScreenClient)
//
// Exported so the unit test can lock the rule independently of DB / auth.
// ---------------------------------------------------------------------------
/**
 * IS A PERSON PRESENT FOR THIS RUN, as the schedule moment asks it
 * (cinatra#2936)?
 *
 * One of the two inputs the runner's schedule default takes, read off the run
 * row. `humanPresent` is `boolean | null`: it records whether the run was
 * STARTED by a person (cinatra#2067) and every producer that does not stamp it
 * leaves it unset, so `null` records NOTHING rather than recording absence. A
 * run only reaches the scheduling step by coming back from someone answering its
 * setup gate, so an unrecorded stamp reads as the person standing at the screen;
 * a row that records `false` is taken at its word and the step draws no
 * selection for it.
 *
 * Exported so the unit test can lock the rule independently of DB / auth.
 */
export function schedulePresenceForRun(
  run: { humanPresent?: boolean | null } | null | undefined,
): boolean {
  return run?.humanPresent !== false;
}

export function shouldShowPersistentTab(
  trigger: { triggerType: string } | null,
): boolean {
  return (
    !!trigger &&
    (trigger.triggerType === "scheduled" || trigger.triggerType === "recurring")
  );
}

/**
 * WHICH of the two `run_card` schedule adapters a screen draws (cinatra#3004).
 *
 * One renderer, two adapters: the run detail opens the schedule as a step in its
 * rail (`ScheduleStepSurface`), and the run's own schedule tab is the form on
 * its own (`RunScheduleTab`). They are exclusive because they are different
 * ROUTES — one run is never both screens at once — and this is the picker that
 * says so in code rather than leaving it to be inferred from two mounts in one
 * file.
 *
 * `"none"` where there is nothing to draw, and that is the WHOLE reading on both
 * screens: a step or a tab that opens onto an empty column is the defect this
 * answers. A run with no trigger row has no schedule for either adapter to open
 * onto; a row of a kind the card resolver refuses draws nothing either, so no
 * step is offered for it. The two SCHEDULED kinds are named — the same
 * allow-list `shouldShowPersistentTab` and the resolver read — so a kind added
 * later is absent by default rather than drawn as an empty step.
 *
 * `fromProposal` is the one widening, and only on the RUN DETAIL: a run created
 * by confirming a schedule stated in a conversation keeps drawing whatever it
 * settled into, `immediate` included, because that card has always been the
 * answer to a schedule the reader stated and the resolver still draws it. The
 * TAB is not widened by it — a proposal in a conversation is not what puts a
 * schedule tab on a run's page, and `shouldShowPersistentTab` has always been
 * the whole rule there.
 */
export type RunScheduleAdapter = "rail_step" | "schedule_tab" | "none";

export function runScheduleAdapterFor(input: {
  screen: "run_detail" | "schedule_tab";
  trigger: { triggerType: string } | null;
  /** Did a confirmed conversation proposal create this run? */
  fromProposal?: boolean;
}): RunScheduleAdapter {
  if (input.trigger === null) return "none";
  if (input.screen === "schedule_tab") {
    return shouldShowPersistentTab(input.trigger) ? "schedule_tab" : "none";
  }
  return shouldShowPersistentTab(input.trigger) || input.fromProposal === true
    ? "rail_step"
    : "none";
}

/** Terminal run statuses — no dispatch left (cinatra#2482). */
export function isTerminalRunStatus(status: string | null | undefined): boolean {
  return status === "completed" || status === "failed" || status === "stopped";
}

/**
 * What the answers say to the rail. A step is done only when none of its
 * questions waits (cinatra#7474); a run that is over waits for nothing.
 */
export function railSubmissions(submissions: SubmissionMapEntries, runStatus: string | null | undefined) {
  const waiting = new Set(
    isTerminalRunStatus(runStatus) ? [] : submissions.filter(([, e]) => e.awaitsAnswer).map(([index]) => index),
  );
  return submissions
    .filter(([index]) => !waiting.has(index))
    .map(([stepIndex, entry]) => ({ stepIndex, answered: entry.submittedValues != null }));
}

/**
 * Should /trigger say, above the schedule form, that this run is already over?
 * (cinatra#2482)
 *
 * The reported repro ends on this screen with no indication that the run has
 * finished, so the state has to be stated. Two things must BOTH hold:
 *
 *   1. a trigger row already EXISTS — the trigger step is done, so this visit
 *      is a RE-arm. Without this half the rule fires on the genuine
 *      setup-success flow (cinatra#580): a run that finished setup is
 *      `completed` with NO trigger row and is redirected here precisely so the
 *      user can choose one. (Caught by a live walk, not by review.)
 *   2. the run is TERMINAL — an immediate re-arm has nothing left to dispatch,
 *      and `setRunTriggerForActor` refuses exactly that.
 *
 * It gates the NOTICE only — whether the form beneath it can still be USED is a
 * separate question about the SCHEDULE rather than about the run, and
 * `shouldFreezeFiredOneOffSchedule` below answers it (cinatra#2980).
 *
 * Exported so the regression test can lock BOTH halves without a DB or session.
 */
export function shouldShowFinishedRunNotice(
  trigger: { triggerType: string } | null,
  runStatus: string | null | undefined,
): boolean {
  return trigger !== null && isTerminalRunStatus(runStatus);
}

/**
 * Has this run's OWN schedule already fired, so that it can no longer be changed
 * here? (cinatra#2980)
 *
 * Plan (A) §7.2 item 4 (amended 2026-08-25): "You can change the schedule this
 * way for as long as it has not fired; once a one-off has fired it cannot be
 * changed, and a change to a recurring schedule applies to its future runs."
 *
 * **Run right after setup** is a one-off, and its row is `immediate`. The screen
 * used to read that word as "no schedule to speak of" and kept offering the
 * form, so a finished run's own trigger row could be replaced with a recurring
 * schedule — the thing the plan's sentence forbids. The rule is read off the
 * TRIGGER, exactly as the server reads it:
 *
 *   - `releasedAt` is the fired stamp — written when the gate opens, for an
 *     immediate fire as much as for a scheduled one. It is the schedule's own
 *     record, never the run's status, which moves for reasons of its own.
 *   - everything that is NOT recurring is a one-off. Written this way round, a
 *     one-off kind added later is frozen by default instead of slipping through
 *     unnamed, which is how `immediate` slipped through.
 *   - a RECURRING schedule is never frozen by a fire: plan (A) §7.2 keeps its
 *     scheduler editable, "and a change applies to its future runs".
 *
 * The same predicate the server enforces (`setRunTriggerForActor`'s fired-one-off
 * guard), so the screen never offers what the server would refuse.
 */
export function shouldFreezeFiredOneOffSchedule(
  trigger: { triggerType: string; releasedAt: Date | null } | null,
): boolean {
  return (
    trigger !== null &&
    trigger.triggerType !== "recurring" &&
    trigger.releasedAt !== null
  );
}

/**
 * The words above the standalone schedule form, or none (cinatra#2482, #2980).
 *
 * Two independent facts, and the copy says only the ones that hold:
 *
 *   - `finished` — the RUN is over. It cannot be run again.
 *   - `frozen`   — its one-off SCHEDULE has fired. It cannot be changed, and the
 *     form below is drawn as a read-only reading.
 *
 * The earlier copy promised what the form no longer does ("You can still give it
 * a recurring schedule below"), which is the half of cinatra#2980 a reader could
 * see. What replaces it names the action that DOES work — starting a new run —
 * in the same words the server's refusal uses, so a person who submits anyway is
 * not told two different things.
 *
 * Exported so the copy is pinned by a test rather than by a reading of the JSX.
 */
export function finishedRunNoticeCopy(input: {
  finished: boolean;
  frozen: boolean;
}): { heading: string; body: string } | null {
  if (!input.finished && !input.frozen) return null;
  const heading = input.finished
    ? "This run has already finished"
    : "This run's schedule has already run";
  if (!input.frozen) {
    // A terminal run whose row never released: the run is over, but its schedule
    // is not spent, so the form still applies and nothing is promised about it.
    return { heading, body: "It can't be run again." };
  }
  return {
    heading,
    body: input.finished
      ? "It can't be run again, and its schedule has already run — a schedule that has run can't be changed. Start a new run to schedule it again."
      : "A schedule that has run can't be changed. Start a new run to schedule it again.",
  };
}

// ---------------------------------------------------------------------------
// WHICH run panel the run-detail body mounts (cinatra#2573, epic #2564 D-1).
//
// The branch itself is not new; it is lifted out of the JSX because a SECOND
// reader depends on it: `runDetailPanelKind` is the picker that makes the two
// `run_card` review-gate adapters — this screen's agentic panel and its stepper
// panel — mutually exclusive, which is the property the one-card gate cites.
//
// IT NO LONGER DECIDES WHO DRAWS THE SKILLS ROW (cinatra#3047). It used to: the
// `agentic` branch's panel mounted `RecommendationHoldCard` itself, so the
// screen stood down there and the row moved between two placements as the run
// advanced. The panel's mount is deleted and this screen owns the row on every
// branch, so there is no second host to select between.
// ---------------------------------------------------------------------------

/** The four shapes the run-detail right column can take. */
export type RunDetailPanelKind = "none" | "trigger" | "stepper" | "agentic";

/**
 * Resolve the run-detail panel branch from the run + template shape.
 *
 * `"none"` is the PENDING_INPUT case: neither panel renders, because there is no
 * execution to show yet. That is the case the recommendation hold lives in — a
 * held run IS `pending_input` — so the run detail on that branch is the gate's
 * own step and nothing else.
 *
 * `"trigger"` is the PENDING_TRIGGER case (cinatra#2952). `pending_trigger`
 * MEANS "setup is finished and the trigger step is open, awaiting the user's
 * choice" (`run-status.ts`), so the run owes that step before anything may
 * dispatch. Until this branch existed the status fell through to the SETUP
 * branch below, and a run that had just cleared its setup approval was served
 * the settled setup card again: its only control re-submitted the approval,
 * which `approveReviewTaskInternal` refuses ("… is not pending_approval"), and
 * no `agent_run_triggers` row was ever created.
 *
 * WHY ONLY SOME AGENTS. The one route into the scheduling step was
 * `SetupCompletionWatcher`'s /trigger redirect, and that watcher is mounted on
 * the `agentic` branch ALONE. An agent whose approval policy carries renderer
 * gates lands on `stepper` instead — `buildRunStepperSteps` projects those
 * gates into steps — so its run page never mounted the watcher and had no route
 * into the step by any entry path, while a sibling whose policy carries no
 * renderer gate landed on `agentic`, was redirected, and got its row. (The
 * redirect is switched off again by `noRedirect` for orchestrator/flow
 * templates and child runs, which closes the remaining ways in.) The step is
 * drawn HERE instead of routed to, so no client redirect decides whether the
 * person can go on.
 *
 * `hasTriggerRow` is the other half of that branch, and it is not optional: a
 * run that already HAS its row is PAST the step, so handing it the form again
 * is the re-arm loop cinatra#2482 closed. Take it from
 * `readRunTriggerByRunId`, never from the status alone.
 *
 * Exported so the regression test can pin the branch table (and the host
 * ownership derived from it) without a DB, a session or a Next.js render.
 */
export function runDetailPanelKind(params: {
  runStatus: string | null | undefined;
  templateType: string | null | undefined;
  sourceType: string | null | undefined;
  stepperStepCount: number;
  /** Does an `agent_run_triggers` row already exist for this run? */
  hasTriggerRow: boolean;
}): RunDetailPanelKind {
  const { runStatus, templateType, sourceType, stepperStepCount, hasTriggerRow } = params;
  if (runStatus == null || runStatus === "pending_input") return "none";
  if (runStatus === "pending_trigger" && !hasTriggerRow) return "trigger";
  const stepper =
    (templateType === "orchestrator" || templateType === "flow" || stepperStepCount > 0) &&
    sourceType !== "external";
  return stepper ? "stepper" : "agentic";
}

/**
 * DOES THE RUN DETAIL THE SCREEN COMPOSES DRAW ANYTHING AT ALL? (cinatra#3243.)
 *
 * The run detail is composed as ONE fragment whose every child is gated: the
 * verification cards on `verificationCardRefs.length > 0`, the scheduling step
 * on `trigger`, the `TriggerStepWatcher` on `stepper`, and the two run panels
 * on `panel !== "none" && panel !== "trigger"`. Where every gate is shut the
 * fragment draws nothing — and a fragment is still an ELEMENT, so the frame's
 * own predicate reads it as something to draw and a row with no surface of its
 * own opens onto an empty column. `run-surface-rail-step.ts` states that limit
 * rather than hiding it: "a step whose surface renders nothing on the client
 * can still open an empty column … the frame refuses what it can see, and the
 * page answers what only the page can."
 *
 * This is the page answering it, from the SAME conditions that gate those
 * children and nothing else inferred. Where it is false the screen hands the
 * frame `null` instead of the fragment, and every such row closes.
 *
 * Exported so the regression test can pin the reading without a DB, a session
 * or a Next.js render.
 */
export function runDetailDrawsSomething(params: {
  panel: RunDetailPanelKind;
  verificationCardCount: number;
}): boolean {
  return params.verificationCardCount > 0 || params.panel !== "none";
}

/**
 * Does the run-detail SCREEN mount the page-level step rail (`RunStepRailPanel`)
 * itself? (cinatra#2739)
 *
 * THE DEFECT THIS CLOSES. The screen mounted `RunStepRailPanel` unconditionally
 * beside the right-hand panel, and on the `stepper` branch that panel mounts a
 * rail of its OWN (`StepperColumn`). Both project the same approval policy
 * through `buildRunStepperSteps` — the screen's rail spine literally IS
 * `hitlSteps` — so a flow-agent run detail drew the same five steps TWICE, side
 * by side: the left column plain, the right one with the ⓘ tooltips. Owner
 * ruling 2026-08-14: exactly ONE column.
 *
 * WHICH RAIL OWNS IT, AND WHERE THAT ANSWER STOPS (amended cinatra#3478).
 * INSIDE THE RUN SURFACE'S OWN FRAME the answer is the other way round: the
 * frame draws a rail column for the rows the screen hands it, that column
 * cannot be the panel's (selecting a step with a surface of its own REPLACES
 * the slot the panel occupies), so the panel stands ITS column down and the
 * page's rows are mounted inside the frame's column instead. That is decided in
 * `screenDrawsPageRail` below; this function keeps answering for the
 * composition it was written for, and is asked only there.
 *
 * OUTSIDE THE FRAME, unchanged: the panel's column, whenever it draws one. Its active
 * step, pause state, replay clicks, dev stepper and ⓘ tooltips are all bound to
 * the panel's live run-stream state, which a server-rendered rail cannot carry;
 * the deep links the page rail owned move DOWN into it as `railExtras`. So the
 * screen stands down exactly when the panel raises a rail — the stepper branch
 * WITH steps. A stepper panel with NO steps renders no column at all (it
 * returns the step-less "Agentic Run Progress" section), so the screen keeps the
 * rail there: suppressing it would drop the run's review links entirely.
 *
 * THE TRIGGER BRANCH KEEPS THE RAIL (cinatra#2952). The scheduling step raises
 * no column of its own, and Agents Lifecycle (A) §7 puts it "to the right of the
 * steps" — so the steps stay on the left and the step opens beside them.
 *
 * Exported so the regression test can pin the whole branch table without a DB,
 * a session or a Next.js render.
 */
export function screenHostsStepRail(params: {
  panel: RunDetailPanelKind;
  stepperStepCount: number;
}): boolean {
  return !(params.panel === "stepper" && params.stepperStepCount > 0);
}

/**
 * Does the run detail draw the page's OWN rail rows at all? (cinatra#2790, S9f)
 *
 * The screen used to answer this inline, and one clause of it was
 * `run.status !== "pending_input"`: a run that has not been dispatched has no
 * work in progress for a rail to point at, so it drew none.
 *
 * THAT CLAUSE IS WRONG THE MOMENT A GATE STEP HEADS THE RAIL. A run HELD at its
 * skills question IS `pending_input`, and plan (A) §6.2 puts that row "at the
 * trigger position, the top entry on the step rail, ahead of the work steps it
 * would authorize" — a rail holding the gate row alone shows nothing for it to
 * be ahead of, which is the reading the plan asks for and not one it allows.
 * So the pre-dispatch suppression survives for a run with NO gate step, and
 * stands down for one that has any.
 *
 * Nothing else moves: an empty rail is still no rail, and the stepper branch's
 * own live column is still the one rail where it draws (`screenHostsStepRail`)
 * — OUTSIDE the run surface's frame. Inside it (cinatra#3478) these rows are
 * the frame column's rows and the branch below is not reached; see the note on
 * `gateStepCount` in the body.
 *
 * Exported so the regression test can pin the whole table without a DB, a
 * session or a Next.js render.
 */
export function screenDrawsPageRail(params: {
  runStatus: string | null | undefined;
  railEntryCount: number;
  gateStepCount: number;
  panel: RunDetailPanelKind;
  stepperStepCount: number;
}): boolean {
  if (params.railEntryCount === 0) return false;
  if (params.runStatus === "pending_input" && params.gateStepCount === 0) return false;
  // AND WHERE THE FRAME DRAWS A RAIL COLUMN, THESE ROWS ARE DRAWN IN IT
  // (cinatra#3478). `gateStepCount` is the number of rows the screen hands the
  // run surface's frame, and a frame with rows draws a rail column of its own.
  // That column is not the one the answer below stands down for: the 2739
  // answer retires this panel in favour of the run panel's live column, and the
  // frame's column is a THIRD thing, which nothing suppressed — so a run
  // carrying any frame row drew the frame's column AND the panel's, side by
  // side, and the page's own rows (the run's work steps, its review gates,
  // their verifications, its lifecycle decisions) were drawn by neither.
  //
  // The frame's column is the rail that survives (`run-step-rail-extra-entry.tsx`),
  // so these rows come back to this panel and are mounted INSIDE that column,
  // beneath the frame's own rows and renumbered behind them (`stepOffset`).
  if (params.gateStepCount > 0) return true;
  return screenHostsStepRail({
    panel: params.panel,
    stepperStepCount: params.stepperStepCount,
  });
}

// Only the output belongs in the replay. A result can also hold history and task ids.
function stepOutput(result: unknown): Record<string, unknown> | null {
  if (!result || typeof result !== "object") return null;
  const { kind, output_data, output } = result as Record<string, unknown>;
  // These responses belong to the whole run.
  if (kind === "wayflow_response" || kind === "external_a2a_response") return null;
  const fields = output_data && typeof output_data === "object" && !Array.isArray(output_data)
    ? output_data as Record<string, unknown>
    : null;
  if (output == null || (typeof output === "string" && !output.trim())) return fields;
  if (typeof output === "object" && !Object.keys(output).length) return fields;
  return { output, ...fields };
}

/** Whether the rail leads back from an opened step: by the run's record row once
 *  it is reached, by the row of a pending review, or by the row where a waiting
 *  or working run stands. A run that works past its last question has none. */
export function stepRailLeadsBack(
  runStatus: string,
  recordReached: boolean,
  rail: { entries: readonly RunStepRailEntry[]; activeOrdinal: number | null },
): boolean {
  if (recordReached) return true;
  if (rail.entries.some((entry) => entry.kind === "gate" && entry.status === "pending" && entry.gate != null)) return true;
  if (runStatus !== "pending_approval" && runStatus !== "running") return false;
  return rail.entries.find((entry) => entry.ordinal === rail.activeOrdinal)?.kind === "step";
}

export function buildDeclaredStepReplays(
  entries: RunStepRailEntry[],
  steps: readonly StepperStep[],
  submissions: SubmissionMapEntries,
  results: readonly unknown[],
  leadsBack = true,
) {
  const answers = new Map(submissions);
  const selections: RunSurfaceRailStep[] = [];
  const replays: Record<string, DeclaredStepReplay> = {};
  const rows = entries.map((entry) => {
    if (entry.kind !== "step" || entry.status !== "completed") return entry;
    const step = steps[entry.ordinal - 1];
    if (!step || entry.key !== `step:${step.stepNumber}`) return entry;
    const answer = answers.get(step.index);
    const values = answer ? answer.submittedValues : stepOutput(results[step.index - 1]);
    // A step opens only where the reader can get back to the run.
    if (!leadsBack || !values || visibleReplayEntries(values).length === 0) return { ...entry, openable: false };
    const schema = answer?.schemaSnapshot ?? undefined;
    const renderer = schema?.["x-renderer"];
    const replayKey = `step:${step.stepNumber}` as const;
    // No surface of its own: the frame keeps the run detail, and the step panel
    // there draws this replay while the step is the selected one.
    selections.push({ key: replayKey, row: null, reached: true, settled: true, surface: undefined });
    replays[replayKey] = {
      submittedValues: values,
      replayFacts: answer?.replayFacts,
      schema,
      xRenderer: typeof renderer === "string" ? renderer : step.xRenderer,
    };
    return { ...entry, replayKey };
  });
  return { rows, selections, replays };
}

/**
 * The statuses that ARE an execution: the run fired and is in it, or died in it.
 *
 * `pending_approval` and `queued` ARE NOT AMONG THEM -- see the note in the
 * function below.
 */
const EXECUTING_RUN_STATUSES: ReadonlySet<string> = new Set([
  "running",
  "waiting_trigger",
]);

/**
 * HAS THIS RUN ACTUALLY RUN? (cinatra#2788, S9d)
 *
 * Plan (A) §7.2 step 5: the schedule step "opens to the right of the steps …
 * and no agentic run progress card is shown with it" — because a run whose
 * schedule has not fired has produced no progress. Status alone cannot answer
 * it: `completed` is ambiguous (setup-success awaiting a trigger vs a finished
 * execution) and `stopped` is what a CANCELLED schedule leaves behind, so for
 * the terminal statuses the RECORD is the answer — persisted step results, run
 * messages, or streamed text. For the live statuses the status is the record.
 *
 * AND NEITHER `pending_approval` NOR `queued` IS EVIDENCE OF A RECORD
 * (cinatra#3184, fix legs 3 and 4). Both sat in the live set above, read as "in
 * an execution, with or without output yet". A run reaches either one BEFORE it
 * has produced anything: answering the run's skills question releases the run,
 * the release dispatches it -- which is the `queued` row -- and the gate it
 * parks at next writes `pending_approval` behind it.
 *
 * `queued` IS THE ONE THE LIVE ROUND CAUGHT, and it is the reason leg 3's green
 * tests did not move the boot. The decision's own round trip returns the moment
 * the dispatch lands, so the refresh the row fires next renders the run at
 * `queued`, not at the `pending_approval` leg 3 modelled: on the boot the run
 * page read the row at 05:55:13.4Z as `queued` with nothing behind it, drew the
 * one-entry rail with Setup lit, and nothing re-rendered the page after the row
 * moved on 1.9s later. The status alone said "this run has run" of a run that
 * had not yet been picked up.
 *
 * THE RECORD ANSWERS FOR BOTH, exactly as it does for the terminal statuses -- a
 * mid-run approval and a re-queued retry each have their own history behind them
 * and still read true, and a run parked or queued before it has produced
 * anything reads false. `running` and `waiting_trigger` are unchanged: each
 * names a run that is IN its execution rather than waiting to be given one.
 *
 * Exported so the regression test can pin the whole table without a DB, a
 * session or a Next.js render.
 */
export function runHasExecutionRecord(params: {
  runStatus: string | null | undefined;
  stepResultCount: number;
  runMessageCount: number;
  streamedTextLength: number;
}): boolean {
  const { runStatus } = params;
  if (runStatus == null || PRE_EXECUTION_RUN_STATUSES.has(runStatus)) return false;
  if (EXECUTING_RUN_STATUSES.has(runStatus)) return true;
  return (
    params.stepResultCount > 0 ||
    params.runMessageCount > 0 ||
    params.streamedTextLength > 0
  );
}

/**
 * IS THE RUN IN THE HANDOFF BETWEEN TWO OF ITS SETUP QUESTIONS?
 * (cinatra#3184 fix leg 4.)
 *
 * `queued` with no record of its own is the one moment the run has been
 * dispatched and has still done nothing: the release CAS wrote it, and the next
 * thing that happens is the run parking at the question it is walking to. It is
 * a second or two wide, and it is precisely the moment the page is rendered at,
 * because the decision's own round trip returns when the dispatch lands and the
 * refresh follows immediately.
 *
 * It is NOT `atInputMoment`: no form is being asked yet, so there is no
 * interrupt to read and nothing may be drawn as though there were. It is only
 * the answer the rail needs -- that the run's later steps are still ahead of it
 * -- and it is asked here, from the run's own row, rather than derived twice.
 *
 * Exported so the regression test can pin it without a DB or a render.
 */
export function runInDispatchHandoff(params: {
  runStatus: string | null | undefined;
  hasExecutionRecord: boolean;
}): boolean {
  return params.runStatus === "queued" && !params.hasExecutionRecord;
}

/**
 * IS THE RUN INSIDE ITS EXECUTION WITH NOTHING PRODUCED YET? (cinatra#3246.)
 *
 * The issue, in the product's own words: right after a person answers the run's
 * skills question and the run starts working, the list of steps beside it
 * "briefly drops down to showing only the Skills entry -- the schedule, review
 * and other steps that were listed a moment ago disappear until the run has
 * actually produced something."
 *
 * `running` is answered from the status above, deliberately and unchanged: the
 * table that decides "has this run run?" is the one cinatra#3184 left, and the
 * step the run detail opens on and the tab the strip lights are still computed
 * from it. But the RAIL asks a narrower question -- may the rows the run has
 * not reached yet still ride? -- and for that question the first render at
 * `running` with no step result, no message and no streamed text behind it is
 * the dispatch handoff one status later: the run is in its execution and its
 * own rows do not exist yet, so stopping the still-to-come rows there takes
 * away entries the reader was shown a moment earlier and puts nothing in their
 * place. The ratified drawing's own loading example -- the run progress card as
 * a placeholder, captioned "Before -- the output has not been generated" --
 * draws a rail whose last entry is an upcoming Review row beside that spinner.
 *
 * THE RUN'S OWN HISTORY STILL STOPS THEM: the moment any of the three counts is
 * non-zero this reads false, the rail's argument is the plain record answer
 * again, and the later rows are the run's real ones.
 *
 * Exported so the regression test can pin it without a DB, a session or a
 * Next.js render.
 */
export function runInExecutionWithoutRecord(params: {
  runStatus: string | null | undefined;
  stepResultCount: number;
  runMessageCount: number;
  streamedTextLength: number;
}): boolean {
  return (
    runHasExecutionRecord(params) &&
    params.stepResultCount === 0 &&
    params.runMessageCount === 0 &&
    params.streamedTextLength === 0
  );
}

/**
 * DO THE RUN'S STILL-TO-COME ROWS RIDE ON THE RAIL? (cinatra#3068 fix leg 3)
 *
 * The ratified drawing: "A resolved gate stays on the rail as read-only history
 * -- its entry keeps its place", "steps already passed sit above it, steps still
 * to come below", "so the rail is the run's whole lifecycle at a glance, not
 * just its live tip."
 *
 * Fix leg 2 drew those rows only while the form was still OPEN. So the moment a
 * person answered the run's first step, four rows became one: the settled entry
 * stood alone and the rail was the live tip again -- the one reading the drawing
 * forbids, measured on the third graded reading of this branch.
 *
 * THE ROWS RIDE FOR AS LONG AS THE RAIL CARRIES THE RUN'S INPUT STEPS, which is
 * exactly the span that includes the answered form the drawing keeps.
 *
 * AND THEY STOP WHERE THE RUN'S OWN HISTORY STARTS. Once the run has produced an
 * execution record its later rows are its REAL ones, drawn by their own steps;
 * appending "not reached yet" placeholders beside them would draw a run steps it
 * has already taken another way, or will never take at all.
 *
 * AND THE GATE STEP CARRIES THEM THE SAME WAY (cinatra#3184 item 1, convergence
 * round). The run's input steps were the only fact these rows rode on, and an
 * agent whose template asks no visible required input carries none: a run held
 * at its skills question with no schedule row of its own drew the gate row and
 * nothing else -- the one-entry rail `screenDrawsPageRail`'s own comment calls
 * the reading the plan does not allow ("a rail holding the gate row alone shows
 * nothing for it to be ahead of"), and the departure cinatra#3184 names. The
 * ninth graded reading of cinatra#3047 read four rows because the run it
 * measured carried a form; the gate is the same kind of fact and rides the same
 * span -- for as long as the run has produced no execution record.
 */
export function railDrawsUpcomingRunSteps(params: {
  inputStepIsOpen: boolean;
  inputStepsInRail: boolean;
  gateStepInRail: boolean;
  hasExecution: boolean;
}): boolean {
  if (params.inputStepIsOpen) return true;
  return (params.inputStepsInRail || params.gateStepInRail) && !params.hasExecution;
}

/**
 * The setup flow's own three steps, in the order the rail draws them -- the same
 * three the schedule screen's rail names.
 */
/**
 * THE STILL-TO-COME ROWS, IN THE DRAWING'S OWN ORDER (order corrected by
 * cinatra#3047 fix leg 8).
 *
 * The Skills entry heads this list because the ratified drawing puts it at the
 * head of the rail — "that question is the run's first gate — the first entry
 * on the step rail, where it is named Skills, ahead of the work steps it would
 * authorize" — and an upcoming row is drawn in the place its step will take.
 * Listing the schedule first is what drew the Skills entry third on a run that
 * also carried an input form, which the eighth proof round photographed.
 */
export const UPCOMING_RUN_RAIL_STEP_KEYS = [
  "recommendation",
  "schedule",
  "review",
] as const;

export type UpcomingRunRailStepKey = (typeof UPCOMING_RUN_RAIL_STEP_KEYS)[number];

/**
 * WHICH of those three the rail still owes, given what it has already drawn.
 *
 * NEVER TWICE: a key the rail already drew -- a live recommendation hold, an
 * armed schedule -- keeps the row it has, so the de-duplication is part of this
 * answer rather than a guard at the call site that a later caller could forget.
 *
 * AND THE LOADING MOMENT KEEPS THEM (cinatra#3246). The issue, in the product's
 * own words: right after a person answers the run's skills question and the run
 * starts working, the list of steps beside it "briefly drops down to showing
 * only the Skills entry -- the schedule, review and other steps that were
 * listed a moment ago disappear until the run has actually produced something."
 * `runHasExecutionRecord` answers `running` from the status alone, so the rail's
 * own answer above turns off at that render while the run's REAL rows do not
 * exist yet, and the reader is left with the settled entry alone.
 *
 * `runCarries` is the run's own answer to both halves of that: whether the rows
 * ride on through that one moment, and -- because a forecast row for a step the
 * run will never take is a row the rail invents, which cinatra#3478's ratified
 * acceptance forbids at every moment -- WHICH of the three this run actually
 * carries, read from its trigger row, its gate list and its recommendation
 * park. Those rows do not change between the render before and the render
 * after, so the two renders filter the same list and the rail's entry count
 * cannot fall between them.
 *
 * ABSENT, THE ANSWER IS WHAT IT HAS ALWAYS BEEN: every existing caller, and
 * every moment the rail already drew, are byte-identical.
 */
export function upcomingRunRailStepKeys(params: {
  drawUpcoming: boolean;
  drawnKeys: readonly string[];
  runCarries?: {
    keys: readonly UpcomingRunRailStepKey[];
    throughTheLoadingMoment: boolean;
  };
}): UpcomingRunRailStepKey[] {
  const carried = params.runCarries;
  const ridesThroughTheLoadingMoment = carried?.throughTheLoadingMoment === true;
  if (!params.drawUpcoming && !ridesThroughTheLoadingMoment) return [];
  const drawn = new Set(params.drawnKeys);
  const carriedKeys = carried ? new Set<string>(carried.keys) : null;
  return UPCOMING_RUN_RAIL_STEP_KEYS.filter(
    (key) => !drawn.has(key) && (carriedKeys === null || carriedKeys.has(key)),
  );
}

/**
 * THE RAIL'S ONE ORDER, COMPUTED ONCE (cinatra#3663): Skills, Schedule, the
 * run's input steps in their index order, the parked trailing gate, Review --
 * so an entry never changes place when the trigger row appears -- and the
 * numerals are then written in that drawn order.
 */
const RUN_RAIL_STEP_KIND_RANK: Readonly<Record<string, number>> = {
  recommendation: 0,
  schedule: 1,
  gate: 3,
  review: 4,
  made: 5,
};

export function orderRunRailSteps<T extends { key: string; row?: ReactNode }>(
  steps: readonly T[],
): T[] {
  const rank = (key: string): [number, number] =>
    key.startsWith("input:")
      ? [2, Number(key.slice("input:".length))]
      // Confirmed context is past work: keep receipt order after inputs,
      // above a later live gate. Unknown keys retain their existing rank.
      : key.startsWith("context:")
        ? [2.5, 0]
        : [RUN_RAIL_STEP_KIND_RANK[key] ?? 4, 0];
  const ordered = steps
    .map((step, at) => ({ step, at, rank: rank(step.key) }))
    .sort((a, b) => a.rank[0] - b.rank[0] || a.rank[1] - b.rank[1] || a.at - b.at)
    .map(({ step }) => step);
  const numerals = runSurfaceRailNumerals(
    ordered.map((step) => step.key as Exclude<RunStepSelection, "detail">),
  );
  return ordered.map((step, index) => {
    const numeral = numerals[index];
    return typeof numeral === "number" &&
      isValidElement<{ displayStep?: number | null }>(step.row) &&
      step.row.props.displayStep !== undefined
      ? { ...step, row: cloneElement(step.row, { displayStep: numeral }) }
      : step;
  });
}

/**
 * THE GATES THAT STAND AFTER THE SKILLS QUESTION — the rail keys whose presence
 * means the run has already moved past the point its skills would be asked at.
 */
const RAIL_GATE_KEYS_AFTER_THE_SKILLS_QUESTION: ReadonlySet<string> = new Set([
  "schedule",
  "review",
  "gate",
]);

/**
 * DOES AN UNREACHED SKILLS ENTRY STILL HEAD THE RAIL? (cinatra#3221 item 3, fix
 * leg 7.)
 *
 * The ratified drawing, the review surface, section II ("The Skills step — the
 * first entry on the rail"): "WHERE a run begins by recommending the skills it
 * proposes to use, that question is the run's first gate — the first entry on
 * the step rail, where it is named Skills, ahead of the work steps it would
 * authorize." The condition is the sentence's own: the entry heads the rail
 * where the run BEGINS there. Section I fixes the other half — "steps already
 * passed sit above it, steps still to come below" — so an entry the run has not
 * reached never stands above the entry it is standing on.
 *
 * WHAT THE THIRD PROOF ROUND MEASURED. At the SCHEDULING reading the rail drew
 * the unreached Skills forecast row above the elected Schedule step: the row was
 * pinned to the absolute head of the rail whatever else had already been drawn
 * (cinatra#3047 fix leg 8, which put it there for the run whose first step is
 * its own input form — the case this keeps unchanged, because an input form is
 * one of "the work steps it would authorize").
 *
 * SO THE RULE IS THE SENTENCE'S CONDITION, not a new ordering: the entry heads
 * the rail while the run has not passed the point it would be asked at, and is
 * NOT DRAWN once the rail already carries a LATER gate the run has reached — its
 * schedule, or the gate it is stopped at. A question the run went past is behind
 * the reader, and a forecast row for it is neither passed work above nor work
 * still to come below.
 *
 * Exported so the regression test can pin the whole table without a DB, a
 * session or a Next.js render.
 */
export function upcomingSkillsEntryHeadsTheRail(
  drawn: readonly { key: string; reached?: boolean }[],
): boolean {
  return !drawn.some(
    (step) =>
      RAIL_GATE_KEYS_AFTER_THE_SKILLS_QUESTION.has(step.key) && step.reached !== false,
  );
}

/**
 * WHICH TAB THE RUN PAGE LIGHTS (cinatra#3068 fix leg 3).
 *
 * The ratified drawing, on a step drawn inside this frame: "A step shown inside
 * the frame selects nothing ... no tab is drawn selected." The run's first step
 * -- the agent's own input form -- is drawn inside the frame on the run's own
 * path, and this page lit Setup under it, so the strip told the reader they were
 * in the body of a tab while what stood there was a step.
 *
 * `"none"` names no trigger the strip carries, so nothing is drawn selected and
 * the strip itself is unchanged: the same tabs on every route, which is the
 * constant frame cinatra#2487 bought. Every other moment on this path keeps the
 * Setup tab it has always lit.
 *
 * AND THE ANSWERED FORM IS STILL THAT STEP (convergence on this leg). The first
 * reading asked only whether the form was OPEN, so the moment a person answered
 * it and pressed its row on the rail, its read-only screen stood in the frame
 * with Setup lit again -- the same contradiction, one press later. The span the
 * answer reads is therefore the whole span in which the rail carries the run's
 * input steps: for as long as the frame is drawing them, the frame is drawing a
 * STEP, and the drawing gives that reading no lit tab. Outside that span --
 * every moment this branch did not add -- the page lights Setup exactly as it
 * always has, so the gate steps tracked elsewhere are left as they are.
 *
 * AND THE SCHEDULE STEP IS A STEP IN THIS FRAME TOO (the merge-forward with
 * cinatra#3182 item 8). Both readings answer the SAME prop -- the run page draws
 * one tab strip -- so the page cannot ask them one at a time. It asks this one,
 * which owns the run's own input span and hands the schedule span to
 * `runPageScheduleStepActiveTab` below, so neither reading is restated here and
 * a step drawn inside the frame lights no tab whichever step it is.
 */
export function runPageActiveTab(params: {
  inputStepIsOpen: boolean;
  inputStepsInRail: boolean;
  scheduleStepInFrame: boolean;
  gateStepInFrame: boolean;
}): "setup" | "none" {
  if (params.inputStepIsOpen || params.inputStepsInRail) return "none";
  if (params.gateStepInFrame) return "none";
  return runPageScheduleStepActiveTab({
    scheduleStepInFrame: params.scheduleStepInFrame,
  });
}

/**
 * AND THE SKILLS GATE IS A STEP IN THIS FRAME TOO (cinatra#3184 item 3).
 *
 * Application Design — Agents, the run view's conditional-tab section: "A step
 * shown inside the frame selects nothing ... no tab is drawn selected: what sits
 * under the strip is that step, not the body of a tab", and "A step drawn inside
 * this frame never lights a tab the strip does not carry". The same section
 * fixes what does NOT move for it: "The frame, the title row and the etched rule
 * are unchanged."
 *
 * The run's own input span and the schedule span each already answer this, and
 * the skills gate is the one step inside this frame neither of them covers: a
 * run held at its skills question drew that step in the frame and the strip lit
 * Setup under it, which is the reading the drawing forbids.
 *
 * THE SPAN, NOT THE MOMENT — the same shape the input span above is written in.
 * The strip's answer is a SERVER prop; the rail's selection is the reader's own
 * client state and changes without a server round trip. An answer scoped to "the
 * gate is open right now" would therefore light Setup again the moment a reader
 * pressed the settled gate's row and its read-only card stood in the frame. The
 * span this reads is the whole span in which the gate's row CAN BE OPENED and
 * the run has produced no execution record, so the held reading and the
 * re-opened settled reading both fall inside it, and every moment outside it
 * keeps the Setup tab this page has always lit.
 *
 * WHY "CAN BE OPENED" AND NOT "HAS AN ENTRY" (convergence round, fix leg 2). A
 * hold that expires undecided leaves a terminal `policy_unresolved` park with no
 * evidence behind it: the entry still reads `settled`, so the rail keeps the
 * row, but `recommendationRailStepOpens` closes it — it is drawn muted, it opens
 * nothing, and what stands in the frame is the run detail, not a step. Reading
 * the ENTRY there would darken the whole strip over a page that is showing no
 * step at all, which is the same contradiction inverted. The page's own
 * "can this row be opened" answer is therefore the fact this rides on, and it is
 * read once above and handed to the rail and to this question alike.
 *
 * WHERE THIS ANSWER STOPS, NAMED. The span ends at the run's own execution
 * record. A reader who opens a run ALREADY UNDER WAY and then presses the
 * settled gate's row is shown the settled card with Setup still lit, because
 * that moment is not answerable from here: `activeTab` is a server-rendered prop
 * on the page layout, while the row press is client state inside the rail's own
 * provider, which wraps the two columns and not the strip above them. Joining
 * them is a page-tree change and is not this leg's.
 *
 * Exported so the regression test can read the rule without a DB or a render.
 */
export function runGateStepInFrame(params: {
  /** The page's own answer that the gate's row opens onto a surface — the
   *  `recommendationRailStepOpens` reading, not the bare entry. */
  gateStepOpens: boolean;
  hasExecution: boolean;
}): boolean {
  return params.gateStepOpens && !params.hasExecution;
}

/**
 * NO TAB IS LIT WHILE THE SCHEDULE STEP STANDS IN THE FRAME (cinatra#3182
 * item 8).
 *
 * Application Design — Agents, the run view's conditional-tab section: "Then the
 * strip is the two-tab reading — Setup and Permissions — and no tab is drawn
 * selected: what sits under the strip is that step, not the body of a tab, so
 * none of the tabs is lit for it. ... A step drawn inside this frame never
 * lights a tab the strip does not carry."
 *
 * The run page drew that step and lit Setup under it, so the strip told the
 * reader they were in the body of the Setup tab while what stood there was the
 * scheduling step. `"none"` names no trigger the strip carries, so nothing is
 * drawn selected and the strip itself is unchanged. Every other moment on this
 * path keeps the Setup tab it has always lit.
 *
 * Exported so the regression test can read the rule without a DB or a render.
 */
export function runPageScheduleStepActiveTab(params: {
  scheduleStepInFrame: boolean;
}): "setup" | "none" {
  return params.scheduleStepInFrame ? "none" : "setup";
}

/**
 * AND THE SAME ANSWER ON THE SCHEDULE ROUTE (cinatra#3182 item 8; this is also
 * the residual cinatra#3168 names).
 *
 * The route mounted the frame on the schedule tab unconditionally. While
 * the run carries a persisted scheduled/recurring row the strip DOES draw that
 * tab and lighting it is right. While it does not — the transient first-step
 * scheduling gate — the route was naming a tab the strip does not render at
 * all: a reference to an absent tab, and a step lighting a tab either way.
 *
 * Exported for the same reason as the reading above.
 */
export function scheduleRouteActiveTab(params: {
  persistentScheduleTab: boolean;
}): "trigger" | "none" {
  return params.persistentScheduleTab ? "trigger" : "none";
}

/**
 * WHICH STEP THE RUN DETAIL OPENS ON (cinatra#2788, S9d).
 *
 * The ratified drawing: "the run detail on the right shows the selected step",
 * and the step the run is paused on is the highlighted one. So a run that is
 * held at its skills question opens on the run detail, where that hold is drawn;
 * a run that has executed opens on its own progress; and a run that has neither
 * — armed, not yet fired, cancelled or expired — opens on the schedule step,
 * which is the only step it has (plan (A) §7.2 step 5).
 */
export function runDetailOpensOnSchedule(params: {
  hasScheduleStep: boolean;
  hasExecution: boolean;
  recommendationHeld: boolean;
}): boolean {
  return params.hasScheduleStep && !params.hasExecution && !params.recommendationHeld;
}

/**
 * Can this run still REACH `pending_trigger`, and therefore still owe the
 * scheduling step? (cinatra#2952)
 *
 * `TriggerStepWatcher` is mounted on exactly this answer, so the run row it
 * polls is read only while the transition it waits for is still possible. Two
 * edges lead into `pending_trigger` (`run-status.ts`): from `pending_input` and
 * from `queued` — and the setup gate's `pending_approval` resumes THROUGH
 * `queued`, which is the path this issue is about. Anything past that —
 * `running`, `waiting_trigger`, `armed`, terminal — can no longer reach it, so
 * the watcher stands down rather than reading the run forever.
 *
 * Two runs never owe the step at all: one that already HOLDS a trigger row (it
 * is past the step — cinatra#2482's re-arm loop), and a CHILD run, whose
 * dispatch is governed by its parent's trigger and which has no step of its own.
 *
 * Exported so the regression test can pin the whole table without a DB.
 */
export function runMayReachTriggerStep(params: {
  runStatus: string | null | undefined;
  hasTriggerRow: boolean;
  isChildRun: boolean;
}): boolean {
  if (params.hasTriggerRow || params.isChildRun) return false;
  return (
    params.runStatus === "pending_input" ||
    params.runStatus === "pending_approval" ||
    params.runStatus === "queued"
  );
}

/**
 * WHICH STEP THE RUN DETAIL OPENS ON, over BOTH gate steps (cinatra#2790, S9f).
 *
 * The S9d answer above is unchanged and is still the schedule's own half; this
 * is the whole ladder, in the order the rail draws the steps. Plan (A) §6.2 puts
 * the recommendation "at the trigger position, the top entry on the step rail,
 * ahead of the work steps it would authorize", and the drawing highlights the
 * step the run is PAUSED on — so a LIVE hold is the open step, ahead of a
 * schedule the run cannot have reached yet. A decided hold opens nothing of its
 * own: the run detail returns to what the run page otherwise shows, and the row
 * stays in the rail as the resolved-gate history row.
 *
 * Exported so the regression test can pin the whole table without a DB, a
 * session or a Next.js render.
 */
export function runDetailInitialStep(params: {
  hasRecommendationStep: boolean;
  recommendationHeld: boolean;
  hasScheduleStep: boolean;
  hasExecution: boolean;
  /**
   * THE RUN'S OWN INPUT FORM, WHERE ONE IS BEING ASKED (cinatra#3068).
   *
   * It heads the ladder because it heads the rail: a run standing at its input
   * form is standing at the step the drawing highlights, and the form is that
   * step's screen. `null` — which is every moment no form is open, including a
   * run that has not been dispatched yet — leaves the S9d/S9f ladder below
   * exactly as it was.
   */
  openInputStepKey?: RunInputStepKey | null;
  /**
   * IS THE RUN STOPPED AT A GATE THAT ARRIVES AS A TRAILING ENTRY?
   * (cinatra#3221, acceptance item 1.) Read by `runParkedAtTrailingGate` below,
   * and passed in rather than re-derived so the step the rail ELECTS and the
   * entry the rail DRAWS are one answer.
   */
  parkedGateStep?: boolean;
  /**
   * The first input step the run still owes, where its Skills question is
   * decided and it is in the dispatch handoff or inside its execution with
   * nothing yet; absent or `null`, the ladder reads exactly as before.
   */
  inputStepAfterRelease?: RunInputStepKey | null;
}): RunStepSelection {
  // THE RUN'S FIRST GATE OPENS FIRST (cinatra#3047 fix leg 8). The rail lists
  // the Skills entry above the run's own input forms because the drawing puts
  // it there, and the step the detail opens on is the step the rail
  // highlights — so a held Skills question wins over an open form, exactly as
  // it wins the place above it. Once that question is no longer held the form
  // opens as cinatra#3068 shipped it.
  if (params.hasRecommendationStep && params.recommendationHeld) return "recommendation";
  if (params.openInputStepKey) return params.openInputStepKey;
  // AND THE GATE THE RUN IS STOPPED AT, WHERE NO ENTRY ABOVE IS THAT GATE
  // (cinatra#3221, fix leg 2). The ratified drawing: "The step the run is paused
  // on is highlighted." The two rungs above are themselves gates and each has an
  // entry of its own; a human-in-the-loop screen the agent opened mid-run had
  // none, so this ladder fell through to "detail" -- a selection no row carries
  // -- and the rail elected nothing at all while the gate's own card stood in
  // the detail beside it. It ranks BELOW those two for the same reason they
  // rank above each other: a run is stopped at one place, and where two gates
  // could both read as open the one the rail draws first is the one the reader
  // is standing on.
  if (params.parkedGateStep) return "gate";
  // The released run's current entry is the form it walks to, never no entry at all (cinatra#3285).
  if (
    params.hasRecommendationStep &&
    !params.recommendationHeld &&
    params.inputStepAfterRelease
  ) {
    return params.inputStepAfterRelease;
  }
  if (
    runDetailOpensOnSchedule({
      hasScheduleStep: params.hasScheduleStep,
      hasExecution: params.hasExecution,
      recommendationHeld: params.recommendationHeld,
    })
  ) {
    return "schedule";
  }
  return "detail";
}

/**
 * IS THE RUN STOPPED AT A GATE THE RAIL CARRIES NOWHERE ELSE? (cinatra#3221.)
 *
 * The ratified drawing names four gate entries -- the skills question, the
 * schedule, a review to decide, and "a list to pick one thing from". The first
 * three head the rail under a word of their own and are elected by the ladder
 * above; the fourth is a human-in-the-loop screen the agent opens MID-RUN, and
 * it had no entry, so nothing was elected on it.
 *
 * THE DISCRIMINATOR IS THE RECORDED MOMENT, NEVER THE STATUS -- a setup pause, a
 * review gate and a mid-run screen are all `pending_approval`, so the status
 * alone would put this entry under a reviewer's decision and draw a second row
 * for a gate the spine already carries. The moment itself is READ BY THE ONE
 * CLASSIFIER and only asked here (`runStandsAtMidRunScreenMoment`, fix leg 3):
 * this rule composes the rail's own facts -- the status, a usable gate context,
 * and the two entries that outrank it -- with the classifier's answer, and it
 * never learns how a moment is spelled. PLAN (B) section 6: "no screen
 * re-derives a moment."
 *
 * AND ONLY WHERE NO ENTRY ABOVE IS ALREADY THAT GATE: a held skills question
 * and an open input form each have their own row, and a second row for the same
 * pause would be one gate drawn twice.
 *
 * Fails CLOSED: a run whose gate context could not be derived states nothing
 * here, and the rail is exactly what it was.
 *
 * AND "DERIVED" MEANS USABLE, NOT MERELY NON-NULL (convergence round, fix leg
 * 2). `deriveRunHitlContext` has a synthetic last resort for a WayFlow gate
 * whose interrupt is gone and whose durable row lost its renderer: it returns a
 * context with an EMPTY `xRenderer` and an empty schema. That context is not a
 * gate anyone can answer -- the panel's own "has xRenderer" check refuses it and
 * draws nothing -- so electing a row for it would open the empty column the
 * ruling forbids, on the very reading this fix exists to repair. The caller
 * passes the renderer's presence, not the context's.
 *
 * Exported so the regression test can pin the whole table without a DB, a
 * session or a Next.js render.
 */
export function runParkedAtTrailingGate(params: {
  runStatus: string | null | undefined;
  lifecycleMoment: string | null | undefined;
  gateContextUsable: boolean;
  recommendationHeld: boolean;
  openInputStepKey?: RunInputStepKey | null;
}): boolean {
  if (params.runStatus !== "pending_approval") return false;
  if (!params.gateContextUsable) return false;
  if (!runStandsAtMidRunScreenMoment(params.lifecycleMoment)) return false;
  if (params.recommendationHeld) return false;
  if (params.openInputStepKey) return false;
  return true;
}

/**
 * DOES THE PAGE FOLLOW THE RUN TO THE STOP IT MAKES? (cinatra#3246.) Only a page
 * composed while the run works -- dispatched or running -- with no gate entry
 * and no open form on its rail; a follower mounted there refreshes the page
 * once when the run's own row names a stop.
 */
export function runPageFollowsTheRunToItsStop(params: {
  runStatus: string | null | undefined;
  parkedGateStep: boolean;
  openInputStepKey: RunInputStepKey | null;
}): boolean {
  if (params.parkedGateStep || params.openInputStepKey) return false;
  return params.runStatus === "queued" || params.runStatus === "running";
}

/**
 * THE TWO STATUSES A RUN WAITS AT ITS SCHEDULE IN (cinatra#3221, fix leg 8).
 *
 * The coordinator's own park: `pending_trigger` while the person's choice is
 * outstanding, `armed` once the choice named an instant. Named here as the
 * statuses the RAIL reads, beside the moment it reads them with, so the screen
 * never spells a moment of its own.
 */
const RUN_SCHEDULE_PARK_STATUSES: ReadonlySet<string> = new Set([
  "pending_trigger",
  "armed",
]);

/**
 * IS THE RUN STOPPED AT ITS SCHEDULE STEP? (cinatra#3221, fix leg 8.)
 *
 * The ratified drawing, the step rail: "The step the run is paused on is
 * highlighted; steps already passed sit above it, steps still to come below."
 *
 * WHAT THE FOURTH PROOF ROUND MEASURED. Two of the drawing's gate classes were
 * closed by legs 6 and 7. The third -- the SCHEDULING gate -- still elected
 * nothing: on the run route the reading measured zero elected entries while the
 * schedule form stood in the detail beside the rail, and the still-to-come
 * Skills row was drawn ABOVE the step the run was stopped at.
 *
 * The cause is the same shape as the other two, through a third road. The rail
 * drew a schedule ROW only for a run that already holds a trigger row
 * (`scheduleRailRef`), because that row is what the schedule CARD opens onto. A
 * run parked at `pending_trigger` has not chosen its trigger yet, so it holds no
 * such row -- and the very run standing at the schedule step was the one run
 * with no entry for it. Its step was drawn instead as a still-to-come forecast
 * row, which no election can elect.
 *
 * SO THE ROW IS READ FROM THE RUN'S OWN ROW, not from the trigger table: the
 * moment the coordinator recorded when it parked the run there
 * (`runStandsAtScheduleMoment`) plus the status the park uses. The step it
 * elects opens the run detail, where the schedule form the reader is answering
 * already stands -- never a second mount of it.
 *
 * AND ONLY WHERE NO ENTRY ABOVE IS ALREADY THAT GATE, for the reason the
 * trailing-gate predicate above states: a held skills question and an open input
 * form each have their own row, and a run standing at one of them is not
 * standing here.
 *
 * Exported so the regression test can pin the whole table without a DB, a
 * session or a Next.js render.
 */
export function runParkedAtScheduleGate(params: {
  runStatus: string | null | undefined;
  lifecycleMoment: string | null | undefined;
  recommendationHeld: boolean;
  openInputStepKey?: RunInputStepKey | null;
}): boolean {
  if (typeof params.runStatus !== "string") return false;
  if (!RUN_SCHEDULE_PARK_STATUSES.has(params.runStatus)) return false;
  if (!runStandsAtScheduleMoment(params.lifecycleMoment)) return false;
  if (params.recommendationHeld) return false;
  if (params.openInputStepKey) return false;
  return true;
}

/**
 * THE RAIL WITHOUT A SKILLS ENTRY THE RUN HAS ALREADY GONE PAST (cinatra#3221
 * item 3, fix leg 8).
 *
 * Leg 7 wrote this rule for the run page's own forecast rows and the fourth
 * proof round found the SCHEDULING reading still breaking it on the trigger
 * route, where the rail is composed from the setup steps themselves rather than
 * from the forecast list: the unreached Skills entry was drawn above the elected
 * Schedule step, which is neither passed work above nor work still to come
 * below.
 *
 * ONE RULE, ASKED WHEREVER THE ROWS ARE ASSEMBLED: an UNREACHED Skills entry is
 * not drawn once the rail carries a later gate the run has reached. A Skills
 * entry the run DID reach keeps its place either way -- it is the run's own
 * history, and the drawing keeps a resolved gate on the rail.
 */
export function railStepsWithoutAnUnreachedSkillsEntry<
  T extends { key: string; reached?: boolean },
>(steps: readonly T[]): T[] {
  const laterGateReached = !upcomingSkillsEntryHeadsTheRail(
    steps.filter((step) => step.key !== "recommendation"),
  );
  if (!laterGateReached) return [...steps];
  return steps.filter(
    (step) => !(step.key === "recommendation" && step.reached === false),
  );
}

/**
 * The word the context selector's own card falls back on when the gate names
 * neither a slot nor a field (`context-selector-renderer.tsx`). Held here so
 * the rail row and the card fall back on ONE word.
 */
export const PARKED_GATE_RAIL_STEP_FALLBACK_LABEL = "Context";

/**
 * WHAT THE PARKED GATE'S ROW SAYS (cinatra#3221).
 *
 * "The rail lists the run's steps in order" -- so the row names what the step
 * SHOWS, and the gate's own screen is what it shows. The card titles itself by
 * humanizing the context slot the gate is selecting for, falling back to the
 * gate's field name and then to one word; this reads the same three, in the same
 * order, from the gate context the screen already derived, so the row on the
 * rail and the title on the card cannot drift.
 *
 * THE WIRING PLACEHOLDER IS NOT A NAME (cinatra#2541): `hitl-field` is a
 * DOM-id and registry key the single-field panels pass when the interrupt
 * carries no field identity, and humanizing it produces "Hitl Field" -- the
 * defect that issue reports. It is skipped rather than humanized.
 */
export function parkedGateRailStepLabel(params: {
  values?: Record<string, unknown> | null;
  fieldName?: string | null;
}): string {
  const slotId = contextSlotIdInGateValues(params.values);
  if (slotId) return humanizeFieldName(slotId);
  const fieldName = params.fieldName?.trim();
  if (fieldName && fieldName !== HITL_PLACEHOLDER_FIELD_NAME) {
    return humanizeFieldName(fieldName);
  }
  return PARKED_GATE_RAIL_STEP_FALLBACK_LABEL;
}

/**
 * The context slot a gate's values are selecting for, where they carry one.
 *
 * READ AT THE TOP LEVEL, WHICH IS WHERE THE PAYLOAD PUTS IT (convergence round,
 * fix leg 2). The context-selection payload is SPREAD into the interrupt's
 * values, so `slotMeta` sits beside `candidates` and `selectedRefs` on the
 * values record itself -- `execution.ts` recognises a context gate by exactly
 * that shape (`parsed["slotMeta"]`), `hitl-gate-submit.ts` lifts the trusted
 * slot from exactly that place (`vals["slotMeta"]`), and the card reads
 * `v.slotMeta?.slotId` off the one value the panel hands it. A scan one level
 * DOWN, through each value in the record, matches none of those: a real gate
 * carrying `slotMeta.slotId = "draftContext"` would have found nothing, and the
 * rail row would have said "Context" while the card beside it said "Draft
 * Context" -- the exact drift this leaf exists to prevent.
 */
function contextSlotIdInGateValues(
  values: Record<string, unknown> | null | undefined,
): string | null {
  if (!values || typeof values !== "object") return null;
  const slotMeta = (values as { slotMeta?: unknown }).slotMeta;
  if (!slotMeta || typeof slotMeta !== "object") return null;
  const slotId = (slotMeta as { slotId?: unknown }).slotId;
  if (typeof slotId === "string" && slotId.trim().length > 0) return slotId.trim();
  return null;
}

export type ScreenProps = {
  agentId: string;          // template slug from URL
  instanceId: string;       // runId or "new"
  searchParams?: Record<string, string | string[] | undefined>;
  /**
   * The scope base this screen is mounted under (cinatra#2809, epic #2806) —
   * `/teams/<id>`, `/organizations/<id>`, `/projects/<id>`, `/workspace`,
   * `/personal`, or absent on the bare global route.
   *
   * The screens need it for exactly two things, and for nothing else: to send a
   * freshly created run to its own scope's address, and to decide — AFTER the
   * access door below has cleared — whether the reader is looking at the
   * instance's canonical home or at another address for it.
   */
  scopeBase?: string | null;
  /**
   * The scope this screen is mounted under, as the vantage itself rather than
   * as its route (cinatra#2809). The launcher mints the run's launch anchor
   * from it — the ONE caller that knows which vantage the person was standing
   * on when they pressed Run.
   */
  launchScope?: ScopeSurfaceRef | null;
  /**
   * The scope's own name, read by the scoped route behind that scope's read
   * gate (cinatra#2809 fix leg 2), as the read's typed answer (cinatra#4453).
   * The crumb draws what the drawing draws for each answer; absent, it draws
   * the scope's fixed word, never any part of the id.
   */
  scopeTitle?: ScopeSurfaceNameInput;
};

/**
 * The header's "this run came from extension X" link, which addresses the
 * marketplace listing under `/configuration` — admin-only since cinatra#2700
 * (epic #2699). `viewerIsAdmin` is therefore required: a member sees the run
 * screen unchanged, minus a link that would land on not-authorized.
 */
function buildExtensionHeaderLink(
  packageName: string | null | undefined,
  viewerIsAdmin: boolean,
) {
  if (!packageName || !viewerIsAdmin) return null;
  const match = /^@([^/]+)\/(.+)$/.exec(packageName);
  if (!match) return null;
  return {
    extensionIdentifier: packageName,
    extensionHref: `/configuration/marketplace/${encodeURIComponent(match[1])}/${encodeURIComponent(match[2])}`,
  };
}

/**
 * THE HOME CHECK OF AN INSTANCE SUB-ROUTE (cinatra#3693) — the run page's own
 * check, asked by a screen mounted BELOW the instance. It compares this
 * screen's own address (its scope base plus its own sub-path) with the run's
 * canonical home plus the SAME sub-path, both built from the same instance id:
 * comparing a bare path with a scoped one would redirect for ever. Asked AFTER
 * the screen's access door, before any instance content.
 */
function subRouteHomeRedirect(input: {
  agentId: string;
  instanceId: string;
  scopeBase?: string | null;
  launchScopeAnchor: unknown;
  subPath: "trigger" | "permissions";
}): string | null {
  const suffix = `/${input.subPath}`;
  return homeRedirectFor(
    `${buildAgentInstancePath(input.agentId, input.instanceId, { scopeBase: input.scopeBase ?? null })}${suffix}`,
    `${canonicalRunPath({
      agentPackageName: input.agentId,
      instanceId: input.instanceId,
      anchor: parseLaunchScopeAnchor(input.launchScopeAnchor),
    })}${suffix}`,
  );
}

/**
 * The owner label a run's crumb carries beside its name (cinatra#3693), or
 * null. cinatra#2809: PERSONAL-anchored runs "stay on the bare routes, labeled
 * ... Personal (owner)" — `/personal` means "mine" to whoever reads it, so the
 * run's page says whose it is. Only that label is drawn here; Global and
 * Legacy would relabel every existing bare run page.
 */
function personalOwnerLabel(launchScopeAnchor: unknown): string | null {
  const label = launchScopeInstanceLabel(readLaunchScopeAnchor(launchScopeAnchor), {});
  return label === "Personal (owner)" ? label : null;
}

/**
 * THE LAUNCHER A SUCCESSOR OPENS, read from the RUN rather than from the route
 * (cinatra#3786). "Start fresh" on a failed or stopped run and "Start new run"
 * on a finished one used to be handed this page's own `scopeBase`, which is
 * null for a user-anchored run because that run is addressed bare by design. So
 * they opened the bare launcher, which mints no anchor, and a personal run's
 * successor was written with none: it lost the owner words on its trail and the
 * personal Executions list did not hold it.
 *
 * Answered from the run's own anchor, so it cannot disagree with the record the
 * successor inherits. For a team, project, organization or workspace run it is
 * the same base the addresses take; for an unanchored run it is null and
 * nothing moves; for a user-anchored run it is `/personal`, the one launcher
 * that mints a `user` anchor.
 */
function successorLaunchBaseForRun(launchScopeAnchor: unknown): string | null {
  return successorLaunchBase(parseLaunchScopeAnchor(launchScopeAnchor));
}

async function resolveTemplateForActor(agentId: string) {
  const session = await getAuthSession();
  // admin-parity P4 (cinatra#1129): resolve the actor's admin-standing bag so a
  // platform_admin / owning-org admin can open a non-published template, not
  // just its creator.
  return readAgentTemplateBySlug(
    agentId,
    await resolveTemplateVisibilityActor(session),
  );
}

// ---------------------------------------------------------------------------
// SetupScreen uses a single code path for pre-run and mid-run user interaction:
// the agent-builder dispatcher emits AG-UI INTERRUPTs for missing fields and
// the AgenticRunPanel renders them inline via fieldRendererRegistry.
//
//  - /new does not auto-create a run: the user must explicitly click
//    "Start new run".
//  - The Setup tab is a distinct view from Run. It renders a read-only
//    summary of required fields from inputSchema (showing the values
//    already collected in run.inputParams), not the AgenticRunPanel. The
//    Run tab owns AgenticRunPanel; Setup remains a calm pre-run surface.
// Serialize AgentRunMessageRecord rows for the client panels (Date → ISO
// string). Shared by SetupScreen (executed-run output, cinatra#831) and
// RunScreen.
function serializeRunMessages(
  rawMessages: Awaited<ReturnType<typeof readAgentRunMessages>>,
): SerializedAgentRunMessage[] {
  return rawMessages.map((m) => ({
    id: m.id,
    runId: m.runId,
    sequence: m.sequence,
    role: m.role,
    messageType: m.messageType,
    toolCallId: m.toolCallId,
    toolName: m.toolName,
    body: m.body,
    createdAt: m.createdAt instanceof Date ? m.createdAt.toISOString() : (m.createdAt as string),
  }));
}

/**
 * THE ORGANIZATION A SCOPED LAUNCH CREATES ITS RUN IN (cinatra#3693).
 *
 * The owner's decision: "A run started from the Agents tab of an organization's,
 * team's or project's scope belongs to **that scope's organization**, whatever
 * the session's active organization is." So those three kinds resolve the
 * scope's organization as the scope's own Agents tab resolves it — through the
 * reader's membership-fenced vantage, which answers nothing for a scope the
 * reader reaches no member organization from; the launcher then answers
 * not-found and creates nothing. The create still mints the member authority in
 * that organization itself, unchanged. The workspace and personal scopes and
 * the bare launcher keep the session's active organization.
 *
 * The read travels behind `await import(...)`: it reaches the membership
 * stores, and only a launch from one of those three scopes needs it.
 */
async function launchOrganizationFor(
  launchScope: ScopeSurfaceRef | null,
  activeOrganizationId: string | null,
): Promise<string | null> {
  if (
    launchScope?.kind === "organization" ||
    launchScope?.kind === "team" ||
    launchScope?.kind === "project"
  ) {
    const { readScopeSurfaceOrganizationId } = await import(
      "@/lib/scope-surface-eligibility.server"
    );
    return readScopeSurfaceOrganizationId(launchScope);
  }
  return activeOrganizationId;
}

/** The rail names the same actor-readable artifact the review header names.
 * The gate's own frozen target identifies it; no run output, type or object ID
 * is invented as a title. Multi-target legacy gates keep their existing label:
 * the approved rail draws one reviewed target and defines no aggregate name. */
export async function readRunReviewRailGates(
  gates: readonly Pick<ReviewGateRow, "id" | "orgId" | "reviewTaskId" | "status" | "disposition" | "createdAt" | "pinnedTargets">[],
  ctx: { orgId: string | null; actor: PrimitiveActorContext; roleHints?: ActorRoleHints },
): Promise<RailGate[]> {
  const rows: RailGate[] = gates.map((gate) => ({
    gateId: gate.id, reviewTaskId: gate.reviewTaskId, status: gate.status,
    disposition: gate.disposition, createdAt: gate.createdAt,
  }));
  const named = gates.map((gate, index) => ({ gate, index })).filter(({ gate }) =>
    gate.orgId === ctx.orgId && gate.pinnedTargets?.length === 1 &&
    (gate.status === "pending" || reviewSettledOutcomeFromDisposition(gate.disposition) !== null),
  );
  if (named.length === 0) return rows;
  // These are the review header's existing readers: both enforce ownership and
  // object.read, and only the settled reading allows a tombstoned pinned target.
  // Keep registration and its stores off the page's no-gate path.
  const readers = await import("@/lib/artifacts/artifact-service").catch(() => null);
  if (!readers) return rows;
  const actor = buildActorContextFromPrimitive(ctx.actor, ctx.orgId, ctx.roleHints);
  for (const { gate, index } of named) {
    try {
      const read = gate.status === "resolved"
        ? readers.readArtifactForSettledReview
        : readers.readArtifactForDetail;
      const access = read({ artifactId: gate.pinnedTargets[0].artifactId, orgId: ctx.orgId, actor });
      if (access.kind === "ok" && access.artifact.title?.trim()) {
        rows[index].artifactName = access.artifact.title;
      }
    } catch {
      // A lost/denied title never loses the gate's historical generic row.
    }
  }
  return rows;
}

export async function SetupScreen({
  agentId,
  instanceId,
  scopeBase,
  launchScope,
  scopeTitle,
  // THE STEP THE ADDRESS NAMES (cinatra#3693). A reader sent to one review
  // arrives at this run's address with the step on it, and the run detail has to
  // open there on FIRST render or the reader lands on whatever step the run
  // would otherwise have elected. Read below, beside the election it overrides.
  searchParams,
}: ScreenProps) {
  const session = await getAuthSession();
  const actorUserId = session?.user?.id ?? null;

  // Fast path: fetch session + template once, pass them directly to the core
  // run-creation logic — avoids the two redundant re-fetches that the slug-based
  // public variant would perform.
  if (instanceId === "new") {
    if (!actorUserId) notFound();
    // orgId is required at agent_runs insert time.
    // createAndTriggerRunWithContext takes (userId, orgId, template) — we
    // resolve orgId here from the same session we already have in scope, or,
    // for a launch made from an organization's, a team's or a project's scope,
    // from that scope (cinatra#3693).
    const actorOrgId = await launchOrganizationFor(
      launchScope ?? null,
      session?.session?.activeOrganizationId ?? null,
    );
    if (!actorOrgId) notFound();
    const template = await readAgentTemplateBySlug(agentId, await resolveTemplateVisibilityActor(session));
    if (!template) notFound();
    // STAMPED FROM THE EXACT LAUNCH ROUTE (cinatra#2809): the vantage this
    // launcher is mounted under, minted through the one function that
    // validates the union. A launcher on the bare global route mints nothing,
    // and its run is unanchored — the honest record of a launch made from no
    // vantage.
    const result = await createAndTriggerRunWithContext(
      actorUserId,
      actorOrgId,
      template,
      launchScopeAnchorForScope(launchScope ?? null, actorUserId),
    );
    if (result.ok) {
      // THROUGH THE HELPER (cinatra#2809), never a hand-written route: a run
      // launched from a vantage belongs to it, so the fresh run's address is
      // this launcher's own scope base plus the one agent-path grammar.
      redirect(
        buildAgentInstancePath(agentId, encodeURIComponent(result.runId), {
          scopeBase: scopeBase ?? null,
        }),
      );
    }
    if (result.installRefusal?.kind === "missing-required-dependency") {
      return <RunStartRefusedPanel
        agentName={template.name} missing={result.installRefusal.missing}
        requirementsHref={buildExtensionHeaderLink(template.packageName, isPlatformAdmin(session))?.extensionHref ?? null}
        agentsHref={`${scopeBase ?? ""}/agents`}
        crumbEntries={[
          ...(launchScope ? scopeSurfaceCrumbEntries(launchScope, "agents", scopeTitle) : []),
          { prefix: buildAgentWorkspacePath(agentId, { scopeBase: scopeBase ?? null }), label: "Agent run" },
        ]}
      />;
    }
    if (result.connectorConfigurationRefusal) {
      // Whether THIS reader may open the connector's setup page is read here,
      // on the page: the run-start core is reachable from four ratchet-locked
      // routes (run-actions.ts), so the setup identity module stays off them and
      // off this page's other roads, loaded lazily inside this branch only. A
      // connector outside the catalog with no such page links to all connectors.
      const refusal = result.connectorConfigurationRefusal;
      const route = connectorSetupRoute(refusal.packageId);
      let displayName = refusal.displayName;
      let settingsHref: string | null = null;
      try {
        const actor = await getActorContext();
        if (actor && actor.principalType === "HumanUser"
          && actor.principalId === actorUserId && actor.organizationId === actorOrgId) {
          if (route) {
            const { resolveConnectorRouteIdentity } = await import("@/lib/connector-route-identity.server");
            const identity = await resolveConnectorRouteIdentity({ vendor: route.vendor, slug: route.slug, subroute: "setup" }, actor);
            if (identity.kind === "identity" && identity.packageId === refusal.packageId) {
              displayName = identity.displayName.trim() || displayName;
              settingsHref = route.settingsHref;
            }
          }
          // A package without a vendor has no setup address of its own.
          if (!settingsHref && result.settingsHref === "/connectors") settingsHref = "/connectors";
        }
      } catch {
        // An unreadable actor or setup policy never grants a setup link; the
        // refusal and the connector's declared name stay.
      }
      return <RunStartNeedsConnectionPanel
        agentName={template.name} connector={{ packageId: refusal.packageId, displayName, settingsHref }}
        agentsHref={`${scopeBase ?? ""}/agents`}
        crumbEntries={[
          ...(launchScope ? scopeSurfaceCrumbEntries(launchScope, "agents", scopeTitle) : []),
          { prefix: buildAgentWorkspacePath(agentId, { scopeBase: scopeBase ?? null }), label: "Agent run" },
        ]}
      />;
    }
    notFound();
  }

  // Better Auth stores role as "user,admin" for multi-role users; naive
  // === "admin" misses them.
  const isAdmin = isPlatformAdmin(session);
  const template = await readAgentTemplateBySlug(agentId, await resolveTemplateVisibilityActor(session));
  if (!template) notFound();

  // Pass actor + roles so readAgentRunById
  // enforces effectivePolicy (runDataVisibility) in addition to ownership.
  // Without actor context, the policy gate is skipped and a co-owner on a
  // template with runDataVisibility:"admin" could view run data via SSR.
  // Access denial is surfaced as AuthzError and mapped to notFound() below.
  const { actor: setupActor, roles: setupRoles } = await runReaderFromSession(session);
  let run: Awaited<ReturnType<typeof readAgentRunById>> = null;
  if (instanceId !== "new") {
    try {
      run = await readAgentRunById(instanceId, setupActor, setupRoles);
      if (!run) notFound();
    } catch (err) {
      const answer = runScreenAccessAnswer(err);
      if (answer === "not-found") notFound();
      if (answer === "not-authorized")
        return (
          <RunNotAuthorizedPanel surface="Setup" conformanceId="run-not-authorized" />
        );
      throw err;
    }
    // ONE CANONICAL HOME (cinatra#2809, epic #2806). A run launched from a
    // vantage lives at that vantage's address, and every other address for it —
    // the bare global route, another scope's route — sends the reader there.
    //
    // AFTER THE ACCESS DOOR ABOVE, and before ANY instance content is rendered:
    // redirecting first would tell an unauthorized reader that the run exists
    // and where it lives, and rendering first would draw the instance twice.
    // An unanchored, legacy, A2A or PERSONAL-anchored run answers null here and
    // stays exactly where it is — `/personal` is actor-relative, and a run can
    // have other authorized viewers.
    const home = homeRedirectFor(
      buildAgentInstancePath(agentId, instanceId, { scopeBase: scopeBase ?? null }),
      canonicalRunPath({
        agentPackageName: agentId,
        instanceId,
        // Decoded HERE, at the surface that addresses the instance: the
        // column is surfaced as stored, and anything this build cannot vouch
        // for — an unknown version, an unknown kind, a missing id, a workspace
        // arm carrying one — reads UNANCHORED and stays on the bare route.
        anchor: parseLaunchScopeAnchor(run.launchScopeAnchor),
      }),
    );
    // AND THE STEP THE ADDRESS NAMED SURVIVES THE HOP (cinatra#3693, convergence
    // round 1, finding 3). The home check compares PATHS and answers a path, so
    // a reader sent to one review at a bare address — which is what a caller that
    // reads no run anchor mints, the admin console among them — arrived at the
    // run's scoped home with the gate forgotten and had to find the review
    // themselves. The selection travels with the redirect.
    //
    // ONLY THE STEP, and only a step this build's own vocabulary admits: the
    // value is re-read through the same closed parse the page reads it with, so
    // no other query and no unrecognised value is carried anywhere.
    if (home) {
      const named = parseRunStepSelection(searchParams?.[RUN_STEP_QUERY_KEY]);
      redirect(named ? buildRunStepPath(home, named) : home);
    }
  }

  const { readVisibleStartedRuns } = await import("./visible-started-runs");
  const startedRuns = run ? await readVisibleStartedRuns(run, setupActor, setupRoles) : [];

  // cinatra#2933 — the window's own access answer for this run. `true` with no
  // run: there is nothing to ask, and the screen keeps the box it has today.
  const canRespondInWindow = run ? await canRespondInRunWindow(run.id) : true;

  // Defensive: inputSchema is typed as Record<string, unknown> on the
  // template record; narrow it here for the summary render below.
  const inputSchema = (template.inputSchema ?? {}) as {
    properties?: Record<string, { title?: string } & Record<string, unknown>>;
    required?: string[];
  };
  const required = inputSchema.required ?? [];
  const properties = inputSchema.properties ?? {};
  const inputParams = (run?.inputParams ?? {}) as Record<string, unknown>;
  const setupComplete = required.every((f) =>
    Object.prototype.hasOwnProperty.call(inputParams, f),
  );

  // Only real HITL renderer gates appear in the stepper — steps with an
  // xRenderer that are NOT #839 metadata-only phantom gateSteps (a FlowNode
  // review gateStep whose subflow fires no runtime pause). Shared predicate
  // keeps this walk in lockstep with the live resolver (execution.ts) and the
  // replay submission map (run-actions.ts); a mismatch shifts every prompt→step
  // mapping by one slot.
  // The renderer/gate fields are part of the shared rail policy projection.
  // Widen the stored record structurally without replacing its runtime values.
  const policySteps: ReadonlyArray<RunStepperPolicyStep> = template.approvalPolicy?.steps ?? [];
  // Shared with the agent-run review surface via buildRunStepperSteps (cinatra#2063)
  // so both surfaces render the identical step list in lockstep.
  const hitlSteps = buildRunStepperSteps(policySteps, {
    // The run's own record of each step, for a declaration that names nothing
    // (cinatra#3226): a work step is named by its work, never by an ordinal.
    stepResults: (run?.stepResults ?? null) as readonly unknown[] | null,
  });

  // Batch-fetch sub-agent descriptions for tooltip content.
  const childPackages = Array.from(new Set(
    hitlSteps.map(s => s.childAgentPackageName).filter((p): p is string => Boolean(p))
  ));
  const subAgentDescriptionMap = new Map<string, string>();
  if (childPackages.length > 0) {
    await Promise.all(childPackages.map(async (pkg) => {
      const matches = await readAgentTemplates({ packageName: pkg, limit: 1 });
      const desc = matches.items[0]?.description;
      if (desc) subAgentDescriptionMap.set(pkg, desc);
    }));
  }

  const stepperSteps = [
    ...hitlSteps.map(({ _policyDescription, childAgentPackageName, ...s }) => ({
      ...s,
      childAgentPackageName,
      description:
        (childAgentPackageName ? subAgentDescriptionMap.get(childAgentPackageName) : undefined) ??
        _policyDescription ??
        undefined,
    })),
  ];

  // Server-side build of submission map for completed-step replay.
  // First paint is server-rendered (no client fetch on initial load); the stepper
  // re-fetches via server action on interruptContext non-null → null transitions.
  //
  // Skip the call entirely when
  // template.packageName is null instead of passing "" — an empty-string
  // agentId silently runs a meaningless `WHERE agent_id = ''` query and
  // hides the trail for legacy / external templates without surfacing the
  // condition. Mirrors the client-side guard at orchestrator-stepper-panel.tsx
  // (`agentPackageName && ...`) so server-render and client-refetch agree.
  // Where the walk stopped without a proven owner for the next answer
  // (cinatra#3035); the rail reads it before it ties a gate to a marked step.
  const submissionWalkReport: { stoppedAtStepNumber?: number } = {};
  const submissionMap: SubmissionMapEntries =
    run && template.packageName
      ? await buildSubmissionMapByStepIndex(
          run.id,
          template.packageName,
          policySteps as ReadonlyArray<{ stepNumber: number; gateCount?: number; hitlOwnedBy?: string; xRenderer?: string; firesRendererGate?: boolean }>,
          hitlSteps.map((h) => ({ index: h.index, stepNumber: h.stepNumber })),
          submissionWalkReport,
        )
      : [];

  // Trigger gate: if no trigger row exists, replace workspace content
  // with the first-step trigger form.
  const trigger = run ? await readRunTriggerByRunId(run.id) : null;
  // ── §VI's card, reached through the run page's SCHEDULE STEP ──────────────
  // (cinatra#2788, epic #2784 S9d)
  //
  // WHERE IT DRAWS. Plan (A) §7.2 step 5: "On the run page and the review page
  // the schedule is a **dedicated step in the step rail on the left, above
  // '1 Review'**: open that step to see the configuration or change it. The
  // schedule is never drawn as a card among the review cards." §9's table row
  // makes it this slice's work: "no schedule step in the rail today; the armed
  // schedule has Cancel / Release on a Trigger tab → S9d makes the schedule a
  // dedicated step above '1 Review'". So the card no longer sits in the trigger
  // screen's body — it is a ROW of this page's left rail, the first of the rows
  // that carry a NUMERAL (the Skills entry heads the rail ahead of it and takes
  // none, cinatra#3047), and the rail renumbers itself around it (`stepOffset`).
  //
  // ONLY FOR A RUN THAT HAS A SCHEDULE. A run with no trigger row has nothing
  // for the step to open onto — the card would resolve `absent` and draw no DOM
  // — so no step is drawn at all rather than an empty one. Presence is all this
  // decides; WHAT the step may show is re-resolved against the live reader on
  // the endpoint, which answers `absent` for a run this reader did not confirm a
  // proposal for. A run that cannot mint a ref (no app secret) draws none either.
  //
  // AND ONLY WHERE THE STEP OPENS ONTO SOMETHING (cinatra#3004). The card the
  // step mounts draws no DOM at all for a row its resolver answers `absent`
  // for, so a step offered for such a row is a rail row that opens an empty
  // column. The picker reads the resolver's own allow-list; the one row it
  // cannot decide from the trigger type alone is a run created by confirming a
  // schedule stated in a CONVERSATION, whose card is drawn whatever kind it
  // settled into — so that one fact is read, and only when it can change the
  // answer.
  const scheduleFromProposal =
    run && trigger && !shouldShowPersistentTab(trigger)
      ? (await readProposalConsumeByRunId(run.id)) !== null
      : false;
  const scheduleRailRef =
    run &&
    runScheduleAdapterFor({
      screen: "run_detail",
      trigger,
      fromProposal: scheduleFromProposal,
    }) === "rail_step"
      ? encodeScheduleRunRef({ runId: run.id })
      : null;
  // AND WHETHER THE RUN CARRIES A SCHEDULE AT ALL IS A DIFFERENT QUESTION
  // (cinatra#3478, the re-cut's first leg).
  //
  // `scheduleRailRef` above answers which CARD the schedule step opens onto,
  // and it is null for a run dispatched with "Run right after setup" that no
  // conversation proposed: that row resolves to no card. The rail's own
  // question is the run's history — the ratified drawing, section I: "Where the
  // run carries a schedule, the rail's first entry is Schedule", and "A run set
  // to Run right after setup or Schedule for later is spent when it fires: its
  // Schedule entry settles on the rail". A run dispatched on a schedule carries
  // one whatever kind it was, so the trigger ROW is the whole answer, and the
  // third proof round of this pull request counted the omission: the merged
  // rail drew no Schedule entry for exactly that run.
  const runCarriesScheduleStep = trigger !== null;
  // SPENT, OR STILL THE READER'S TO CHANGE — the predicate the screen already
  // reads for the same rule (cinatra#2980), asked once more rather than
  // restated: everything that is not recurring is a one-off, and a one-off is
  // frozen by its own fired stamp.
  const scheduleStepSettled = shouldFreezeFiredOneOffSchedule(trigger);
  // cinatra#2487: ONE predicate for the strip on every route (was an inline
  // duplicate of shouldShowPersistentTab here, `!!run` on /trigger, and nothing
  // at all on /permissions — so the strip's contents changed between tabs).
  const showTriggerTab = shouldShowPersistentTab(trigger);

  // `completed` is ambiguous (cinatra#831): genuine setup-success awaiting
  // trigger configuration (the /trigger redirect flow, cinatra#580) vs a
  // fully EXECUTED run. Execution evidence — persisted step results, run
  // messages, or streamed text — marks the latter: those runs must keep
  // their output reachable on the base run URL instead of redirecting to
  // the scheduler, which is a dead end for them (a completed run has no
  // legal transition back into the trigger lifecycle). Messages are loaded
  // only for completed runs — the watcher's panel needs them to render the
  // executed output (LangGraph runs persist output as message rows).
  const completedRunMessages =
    run && run.status === "completed" ? await readAgentRunMessages(run.id) : [];
  const runHasExecuted =
    run !== null &&
    run.status === "completed" &&
    ((run.stepResults?.length ?? 0) > 0 ||
      completedRunMessages.length > 0 ||
      (run.streamedText ?? "") !== "");

  // HAS THE AGENT RUN AT ALL? A gate step is the run detail's first paint while
  // it has not (cinatra#2788, S9d; cinatra#2790, S9f) -- there is no progress to
  // show, and plan (A) SS7.2 step 5 forbids showing one with the schedule.
  // READ ONCE, ASKED THREE TIMES (cinatra#3068 fix leg 3; cinatra#3184 fix leg
  // 4): the step the run detail opens on, whether the rail still owes the run's
  // later steps, and -- since leg 4 -- whether the run is still inside its own
  // setup span at all are questions about ONE fact, so the fact is read here,
  // above every reading that asks it, rather than derived apart and able to
  // disagree.
  const runHasExecution = runHasExecutionRecord({
    runStatus: run?.status ?? null,
    stepResultCount: run?.stepResults?.length ?? 0,
    runMessageCount: completedRunMessages.length,
    streamedTextLength: (run?.streamedText ?? "").length,
  });
  // AND THE SAME MOMENT ONE STATUS LATER -- the run picked up, working, and
  // with none of its own rows written yet (cinatra#3246). Read here, beside the
  // other two, because it is a question about the same one fact.
  const runInsideExecutionWithNothingYet = runInExecutionWithoutRecord({
    runStatus: run?.status ?? null,
    stepResultCount: run?.stepResults?.length ?? 0,
    runMessageCount: completedRunMessages.length,
    streamedTextLength: (run?.streamedText ?? "").length,
  });
  // AND THE SECOND OR TWO IN WHICH IT HAS BEEN DISPATCHED AND DONE NOTHING --
  // the moment the page is rendered at right after the skills question is
  // answered (cinatra#3184 fix leg 4).
  // The loading moment one status later is still between the run's setup questions, so the owed Setup entry rides through it too (cinatra#3246).
  const runBetweenSetupQuestions =
    runInDispatchHandoff({
      runStatus: run?.status ?? null,
      hasExecutionRecord: runHasExecution,
    }) || runInsideExecutionWithNothingYet;

  // THE GATE, DERIVED BEFORE THE PAGE IS SERVED (cinatra#2729 defect 2).
  //
  // A paused run's form used to appear only after the client's first stream
  // frame or poll tick, so the same run showed the formless "awaiting human
  // approval" banner or its actionable setup-field form depending on which
  // entry path the reader took and how fast that path hydrated. Everything the
  // derivation needs is already loaded here, so the panel is handed the gate
  // for its first paint and every entry path renders the same screen.
  //
  // Best-effort and read-only: the derivation reads the run's latest interrupt,
  // so a Redis hiccup must degrade to the previous client-hydrated behaviour,
  // never to a failed page render. `deriveRunHitlContext` itself returns null
  // for any run that is not paused.
  const initialHitlContext = run
    ? await deriveRunHitlContext(run, { template }).catch(() => null)
    : null;

  // Confirmed past context answers are independent of the live interrupt and
  // renderer-policy cursor. Unavailable persistence never fabricates history.
  let answeredContextHistory: AnsweredContextRailReading[] = [];
  if (run) {
    try { answeredContextHistory = await readAnsweredContextHistory(run.id); }
    catch { /* Optional unavailable history never invents a settled answer. */ }
  }

  // ── THE RUN'S OWN INPUT STEPS (cinatra#3068) ─────────────────────────────
  //
  // The first step a person meets on this page is the agent's own input form,
  // and it was the ONE moment of the run that did not read as a step: it was
  // drawn inside a step-less "Agentic Run Progress" panel with no step list
  // beside it, while every later moment is an entry in the rail with its own
  // screen in the detail column. The forms are named here, from the template's
  // declared inputs and what the run already carries — the same walk the setup
  // loop makes — so the rail can carry them from this page's FIRST render.
  //
  // WHICH form is open is the run's own answer, and the discriminator is the
  // interrupt rather than the status: a setup-loop pause and a mid-run review
  // gate are both `pending_approval`.
  //
  // AND THE WHOLE DESCRIPTOR IS HANDED OVER, not the task id alone (cinatra#2928).
  // The moment is read by the one classifier every other surface asks, and that
  // reader needs the run's own recorded moment beside the derived gate context
  // — the same pair the status badge is handed. Narrowing this to a review-task
  // id would leave the rail re-deriving the moment from the retired `setup-`
  // prefix, so a run that STATES it waits at a field, and a setup payload
  // carried as a field name, would draw no first step while the badge beside it
  // already read "Awaiting input".
  //
  // THE RESOLVED SCHEMA, not the stored one: `execution.ts` walks
  // `resolveTemplateInputSchema(template)`, which derives the fields from the
  // installed agent's OAS when the row's own schema is empty. Reading
  // `template.inputSchema` here would name no step for precisely the agents
  // whose form the loop still asks (cinatra#3068 convergence).
  const resolvedInputSchema = await resolveTemplateInputSchema(template);
  const runLifecycleMoment = run?.lifecycleMoment ?? null;
  const atInputMoment = runAtInputMoment({
    runStatus: run?.status ?? null,
    interrupt:
      initialHitlContext === null && runLifecycleMoment === null
        ? null
        : { ...(initialHitlContext ?? {}), lifecycleMoment: runLifecycleMoment },
  });
  const runInputSteps = buildRunInputSteps({
    required: resolvedInputSchema.required,
    properties: resolvedInputSchema.properties,
    inputParams,
    atInputMoment,
  });
  // AND ONLY WHILE THE RUN IS AT ITS INPUT. Once every form is answered the run
  // has left its first step behind and this rail is the schedule /
  // recommendation / review rail it has always been — and a run that never
  // answered its form but failed, was cancelled, or is paused at a mid-run
  // review gate is not at its input either, so it keeps the surface it had.
  // AND ACROSS THE DISPATCH HANDOFF (cinatra#3184 fix leg 4): a run released by
  // its skills question and not yet parked at the next one has answered no form
  // and is asked none, so both clauses above said the rail carries nothing --
  // and the row the drawing keeps "still to come" went with them.
  const inputStepsInRail = runCarriesInputSteps(
    runInputSteps,
    atInputMoment,
    runBetweenSetupQuestions,
  );
  const openInputStepKey = openRunInputStepKey(runInputSteps);
  // A run stopped at a later gate after its trigger row keeps the forms it answered on the rail, above that gate (cinatra#3246).
  const inputStepsHeldAboveALaterStop =
    run?.status === "pending_approval" && trigger !== null && runHasAnsweredInputStep(runInputSteps);
  // TWO FACTS, NOT ONE (cinatra#3068 fix leg 2). Since the rail keeps an
  // ANSWERED form as read-only history, "the rail carries an input row" and
  // "this panel is drawing the input form" stopped being the same fact. The
  // panels are told the SECOND one: the step-less heading and the run-progress
  // reading retire only while the form is the step being drawn, so a run that
  // has moved on keeps the progress panel -- and its status badge -- it had.
  const inputStepIsOpen = openInputStepKey !== null;

  // Pre-generate a unique run name so the title shows immediately on load.
  // Only runs that have started (not pending_input) get a name here; abandoned
  // pending_input runs skip auto-naming to avoid wasting numbered slots. The
  // skills pane names the run with the same read, which reads the run's own
  // template by its id, not the template this route resolved (cinatra#4453).
  const runIdentity = run ? await readRunCrumbIdentity(run) : null;
  const runName = runIdentity?.runName ?? "";
  const extensionHeaderLink = buildExtensionHeaderLink(
    template.packageName,
    isPlatformAdmin(await getAuthSession().catch(() => null)),
  );

  // ── Canonical run view LEFT RAIL (cinatra#2066, C1) ──────────────────────
  // ONE run-detail contract for BOTH template classes: the merged step rail on
  // the left, the run detail (stepper / transcript panel) on the right. The rail
  // merges the three step sources (template-derived steps + captured submissions;
  // transcript messages; stepResults JSON) and weaves in the run's review gates
  // from C0's `listReviewGatesForRun` — INCLUDING resolved gates as read-only
  // history. Access is already enforced above (readAgentRunById with the actor);
  // `listReviewGatesForRun` is a plain run-scoped read behind that door.
  const railGates = run ? await listReviewGatesForRun(run.id) : [];
  const reviewRailGates = run
    ? await readRunReviewRailGates(railGates, { orgId: run.orgId, actor: setupActor, roleHints: setupRoles })
    : [];
  // cinatra#2047 D-5: the run's LIFECYCLE POLICY DECISIONS, read from the run's own
  // produced-event outbox rows. A fired decision already renders as its gate above;
  // a SKIPPED one had no rendering at all before this — so an org-forbidden /
  // default-skip / manifest-skip review was indistinguishable from no lifecycle
  // machinery running. Plain run-scoped read behind the access door already cleared.
  const railLifecycleDecisions = run ? await readLifecycleDecisionsForRun(run.id) : [];
  // cinatra#6415: the tolerated failures of the steps the run's agents declared
  // optional. Each stays on the rail as a terminal "skipped" row. Plain
  // run-scoped read behind the access door already cleared. The rows are
  // history the page shows, not a state the run depends on, so a read that
  // fails leaves them out and the page still draws; the failure is logged by
  // its kind only.
  const railOptionalStepFailures = run
    ? await readOptionalStepFailuresForRun(run.id).catch((err: unknown) => {
        console.error(`[run-page] skipped steps not read: ${err instanceof Error ? err.name : "unknown"}`);
        return [];
      })
    : [];
  // S4 (cinatra#2042): the run's post-change verification records, keyed to their
  // gate — woven into the rail as "Audit" entries beneath each gate.
  const railVerifications = railGates.length
    ? await readVerificationRecordsForGates(railGates.map((g) => g.id))
    : [];
  const gateTaskById = new Map(railGates.map((g) => [g.id, g.reviewTaskId]));
  const railTemplateSteps = hitlSteps.map((h) => ({
    index: h.index,
    stepNumber: h.stepNumber,
    label: h.label,
    // The step the policy marks as the one that opens its review (cinatra#3035):
    // its review gate is drawn in this step's place on the rail.
    marksReview: policySteps.some((p) => {
      const step = p as { stepNumber?: unknown; artifactReviewTargetsInput?: unknown };
      return (
        step.stepNumber === h.stepNumber &&
        typeof step.artifactReviewTargetsInput === "string" &&
        step.artifactReviewTargetsInput.length > 0
      );
    }),
    // How many times the step pauses; the rail places a marked step's gates by
    // position only when each marked step pauses once (cinatra#3035).
    gateCount: (() => {
      const step = policySteps.find((p) => (p as { stepNumber?: unknown }).stepNumber === h.stepNumber);
      const count = (step as { gateCount?: unknown } | undefined)?.gateCount;
      return typeof count === "number" && count > 0 ? count : undefined;
    })(),
  }));
  const railStepResults = (run?.stepResults ?? []) as unknown[];
  // Transcript only forms the rail spine for a single-agent/leaf run — no policy
  // steps AND no stepResults. Skip the extra read for orchestrator-shaped runs.
  const transcriptFormsSpine = railTemplateSteps.length === 0 && railStepResults.length === 0;
  const railMessages: RailMessage[] =
    run && transcriptFormsSpine
      ? (await readAgentRunMessages(run.id)).map((m) => ({
          id: m.id,
          sequence: m.sequence,
          role: m.role,
          messageType: m.messageType,
          text:
            m.body && (m.body.messageType === "text" || m.body.messageType === "final")
              ? m.body.text
              : null,
        }))
      : [];
  const rail = run
    ? buildRunStepRail({
        templateSteps: railTemplateSteps,
        submissions: railSubmissions(submissionMap, run?.status),
        submissionsStoppedAtStep: submissionWalkReport.stoppedAtStepNumber,
        messages: railMessages,
        stepResults: railStepResults,
        gates: reviewRailGates,
        verifications: railVerifications
          .filter((v) => gateTaskById.has(v.gateId))
          .map((v) => ({
            gateId: v.gateId,
            reviewTaskId: gateTaskById.get(v.gateId)!,
            outcome: v.outcome,
          })),
        lifecycleDecisions: railLifecycleDecisions.map((d) => ({
          eventId: d.eventId,
          artifactId: d.artifactId,
          outcome: d.outcome,
          gateId: d.gateId,
          decidedBy: d.decidedBy,
          latticeOutcome: d.latticeOutcome,
          reason: d.reason,
          createdAt: d.createdAt,
        })),
        optionalStepFailures: railOptionalStepFailures,
      })
    : { entries: [], activeOrdinal: null };
  // Under the run's own scope base (cinatra#3693): after the home check above,
  // `scopeBase` IS the run's canonical base, and null for a flat run.
  const reviewHrefBase = run
    ? `${buildAgentInstancePath(agentId, encodeURIComponent(run.id), { scopeBase: scopeBase ?? null })}/review`
    : "";
  // ── §VII's audit card, on the `run_card` host (cinatra#2789, epic #2784 S9e) ──
  //
  // THE MOUNT. The rail above already weaves an "Audit" ENTRY beneath
  // each gate that has a verification record — a link into the review page's
  // `?view=verification`. That entry is navigation; it is not the reading. This
  // is the reading, drawn on the run page itself under its own
  // `LifecycleCardSurfaceProvider host="run_card"`, so the person looking at the
  // run can see what the audit found without leaving it.
  //
  // ONE REF PER RECORD, AND ONLY WHERE A RECORD EXISTS. The refs are minted
  // from the records this run actually has (`railVerifications`, already read
  // above for the rail — no second query), keyed to the gate's own
  // `reviewTaskId`, so a run with no post-change audit mounts NOTHING and pays
  // for nothing. The card is still the authority on whether it draws: the
  // resolver re-runs the reader's run access and answers `absent` for anyone who
  // may not read the record, and `absent` draws no DOM at all.
  //
  // A RUN THAT CANNOT MINT A REF DRAWS NO CARD, rather than a second
  // composition. An instance with no app secret is a configuration fault to
  // fix, not a reason to fork §VII.
  const verificationCardRefs = run
    ? railVerifications
        .map((v) => gateTaskById.get(v.gateId))
        .filter((reviewTaskId): reviewTaskId is string => Boolean(reviewTaskId))
        .map((reviewTaskId) => ({
          reviewTaskId,
          ref: encodeLifecycleGateRef({ runId: run.id, reviewTaskId }),
        }))
        .filter(
          (entry): entry is { reviewTaskId: string; ref: string } => entry.ref !== null,
        )
    : [];
  // ── THE RUN'S REVIEW SLOT, ON THE RUN PAGE (cinatra#2997) ────────────────
  //
  // "On the run page, the same is true": the run panel below is a placeholder
  // for the review screen while the agent works, and becomes that screen when
  // the work opens one. So this screen answers the question server-side and
  // hands the panel the answer, rather than making the reader watch a spinner
  // for one client read on a page that already knows.
  //
  // BOTH ANSWERS COME FROM THE ONE READER, and the rail's own gate list is NOT
  // used as a shortcut for either. A run can owe a SECOND review — its first
  // gate decided, another artifact produced, its outbox row still pending — and
  // deriving `awaiting` from "does a gate exist" would answer `false` for
  // exactly that run, so the panel would stop looking and sit on the settled
  // card while the next review opened behind it. One extra run-scoped read is
  // the price of an answer that cannot be wrong in that direction.
  const runReviewSlot = run ? await readRunReviewSlot(run.id) : null;
  const initialReviewGate = run
    ? {
        // After "Allow" the end of the run is drawn, not the review decided before it (cinatra#7954).
        ref: runReviewSlot?.reviewTaskId && !runReviewSlot.endedAfterAllow
          ? encodeLifecycleGateRef({
              runId: run.id,
              reviewTaskId: runReviewSlot.reviewTaskId,
            })
          : null,
        awaiting: Boolean(runReviewSlot?.awaiting),
        // AND WHETHER THE RUN IS PARKED ON THIS REVIEW (cinatra#3046). The page
        // already knows — it read the run and it read the slot — so the panel is
        // handed the answer rather than made to discover it, exactly as the two
        // facts beside it are. A run parked on its produced output's review
        // therefore draws that review on its FIRST paint here, with no frame of
        // the question it already answered in front of it.
        producedReviewPark: isParkedOnProducedReview(run),
        // Stable metadata only; the opaque ref remains the action ticket.
        reviewTaskId: runReviewSlot?.reviewTaskId ?? null,
        // The rail's earlier query is authoritative for what it actually drew.
        // A gate may open before this later slot read in the SAME render.
        railReviewTaskIds: railGates.map((gate) => gate.reviewTaskId),
        railCurrentReviewTaskId: electCurrentReviewGate(reviewRailGates)?.reviewTaskId ?? null,
      }
    : null;
  // ── THE REVIEW ROWS' OWN STEPS, ON THIS PAGE (cinatra#3693) ──────────────
  //
  // The rail has always carried a run's review gates and their audits as
  // entries, and those entries were the one kind that NAVIGATED: a settled gate
  // opened the review's own page, and an Audit row deep-linked into that page's
  // verification reading. The ratified drawing gives neither a page of its own:
  // "a pending review renders the review gate in the run detail, under the same
  // rail, never as a standalone document", and "there is no review page view
  // outside the run's route".
  //
  // So each of those entries becomes a SELECTION with a surface, keyed by its
  // review task (`runReviewGateStepKey`, `runReviewAuditStepKey`). The rows are
  // unchanged and are still drawn where they always were — by the rail's own
  // entry component, from the gate list above — so these steps carry NO row:
  // the frame draws a row only where one exists, and a second row here would be
  // the same entry twice.
  //
  // THE PENDING GATE IS NOT AMONG THEM. A run is paused at one place and that
  // gate is already the run detail's own reading (`initialReviewGate`, handed to
  // the panel before first paint), so its row selects the detail and this list
  // is the gates the run has PASSED.
  //
  // THE SETTLED READING IS THE SHIPPED CARD, not a second drawing. It is the
  // same `ReviewGateCard`, addressed by the same server-minted ref over
  // (runId, reviewTaskId), on the same `run_card` host this page already
  // declares — the reading the review page drew, read here instead.
  const settledGateSelectionSteps: RunSurfaceRailStep[] = run
    ? railGates
        .filter((gate) => gate.status === "resolved")
        .map((gate) => ({
          reviewTaskId: gate.reviewTaskId,
          ref: encodeLifecycleGateRef({ runId: run.id, reviewTaskId: gate.reviewTaskId }),
        }))
        // A run whose instance cannot mint a ref draws no card, so the step is
        // not composed at all rather than opening an empty column — the same
        // rule the audit cards above are minted under.
        .filter((entry): entry is { reviewTaskId: string; ref: string } => entry.ref !== null)
        .map((entry) => ({
          key: runReviewGateStepKey(entry.reviewTaskId),
          row: null,
          // The run has been through this gate, so the reader may open it
          // wherever the run now stands.
          reached: true,
          settled: true,
          surface: (
            <section
              className="rounded-[12px] border border-line bg-surface-strong px-[20px] py-[18px] flex flex-col gap-4"
              data-run-review-slot="review"
            >
              <LifecycleCardSurfaceProvider host="run_card">
                <ReviewGateCard
                  view={{
                    viewType: "artifact_review_gate",
                    schemaVersion: LIFECYCLE_VIEW_SCHEMA_VERSION,
                    ref: entry.ref,
                  }}
                  // §VI — the gate's conversational prompt window keeps its
                  // exchange with the RUN (cinatra#3141 item 1), so the mount that
                  // names the gate names the run it opened on too.
                  runId={run.id}
                />
              </LifecycleCardSurfaceProvider>
            </section>
          ),
        }))
    : [];
  // AND THE AUDIT ROW OPENS THE ONE RECORD IT NAMES. The run detail already
  // draws every record this run carries, in one column; the row stands for ONE
  // of them, so its step draws that one and not the column — which is what
  // "selecting a step opens that step's page in the run detail" asks of it.
  const auditSelectionSteps: RunSurfaceRailStep[] = verificationCardRefs.map((entry) => ({
    key: runReviewAuditStepKey(entry.reviewTaskId),
    row: null,
    reached: true,
    settled: true,
    surface: (
      <LifecycleCardSurfaceProvider host="run_card">
        <VerificationSummaryCard
          view={{
            viewType: "verification_summary",
            schemaVersion: LIFECYCLE_VIEW_SCHEMA_VERSION,
            ref: entry.ref,
          }}
        />
      </LifecycleCardSurfaceProvider>
    ),
  }));
  // AND A STEP THAT FAILED AND WAS SKIPPED OPENS ITS OWN STEP DETAIL
  // (cinatra#6415). The rail draws its row; this step is what selecting the row
  // opens: the title, the failed pill reading "Skipped", the sentence and the
  // code, read-only. It travels with the review rows' steps because it is drawn
  // and numbered the same way: a row the rail entry draws, no row of its own.
  const optionalStepFailureSelectionSteps: RunSurfaceRailStep[] = railOptionalStepFailures.map((failure) => ({
    key: runOptionalStepFailureStepKey(failure.id),
    row: null,
    reached: true,
    settled: true,
    surface: (
      <OptionalStepFailureDetail
        title={failure.title}
        sentence={failure.sentence}
        errorCode={failure.errorCode}
      />
    ),
  }));
  // cinatra#2739 — the merged rail's NON-SPINE entries: review gates, their
  // verifications, lifecycle policy decisions, and any surplus stepResult row
  // past the policy spine. On the stepper branch the panel's own LIVE column is
  // the rail and it draws the spine itself — from the same `hitlSteps`
  // projection this rail's spine is built from — so only these trailing rows
  // were missing from it. They travel down and the page-level rail stands down.
  //
  // "Non-spine" is decided by KEY, not by kind: the spine entries are exactly
  // `step:<stepNumber>` for the step numbers the panel renders. A surplus
  // stepResult row is also `kind: "step"` and is NOT on the spine, so it must
  // come along — dropping it would lose a step the merged rail showed.
  const spineEntryKeys = new Set(stepperSteps.map((s) => `step:${s.stepNumber}`));
  const railExtras = rail.entries.filter((e) => !spineEntryKeys.has(e.key));

  // ── Run-start recommendation hold — through the ONE card (cinatra#2573) ───
  //
  // WHAT USED TO BE HERE. This screen was a FOURTH renderer of the
  // recommendation interaction: its own park read, its own actor-scoped
  // candidate prefetch, its own decided-summary derivation, and a DIRECT
  // `RunRecommendationChipRow` mount. S4 (cinatra#2568) made
  // `RecommendationHoldCard` THE renderer of `recommendation_hold` — host-gated,
  // and resolved by ONE authoritative server action that re-runs the run-access
  // door and intersects the candidate set against the VIEWER (cinatra#2148) —
  // and moved the run panel and the stepper's dev preview onto it. All of that
  // machinery is deleted here rather than kept in parallel: a second read of the
  // same park, computing the same states through a different code path, is how
  // the two drift and how a held run ends up drawn twice, differently.
  //
  // WHAT THE PARK READ IS STILL FOR, AND ONLY THAT. The Run button is withheld
  // while a hold is LIVE — the human decides the skills first, and it is the
  // confirm/skip inside the card that dispatches the run. That is a property of
  // the run's DISPATCHABILITY, not a rendering of the interaction, so it stays
  // server-side and reads nothing but the park's status. Nothing is prefetched,
  // no candidates are resolved, and no decision state is derived here.
  //
  // THE PARK ROW IS ALSO WHAT SAYS THERE IS A STEP (cinatra#2790, S9f). A rail
  // entry for a run that never held would be a step onto an empty surface — the
  // card draws no DOM at all in that case — so the row's existence is the run's
  // own evidence that this question was ever asked, and its STATUS is the row's
  // reading: live is the step the run is paused on, decided is the history row.
  const recommendationPark = run ? await readRecommendationParkForRun(run.id) : null;
  const recommendationHeld = recommendationPark?.status === "parked";

  // WHICH panel the right column mounts. See `runDetailPanelKind`.
  const runDetailPanel = runDetailPanelKind({
    runStatus: run?.status ?? null,
    templateType: template.type,
    sourceType: template.sourceType,
    stepperStepCount: stepperSteps.length,
    // cinatra#2952: a run that already holds a trigger row is past the
    // scheduling step; only a run that owes it gets the step drawn.
    hasTriggerRow: trigger !== null,
  });

  // IS THERE AN ENTRY, AND HOW DOES IT READ? The ratified run-surface drawing:
  // "A resolved gate stays on the rail as read-only history — its entry keeps
  // its place and records how it was settled." The run's own park row is the
  // whole reading (cinatra#2790, S9f — R6; cinatra#3047): a live hold is the
  // step the run is paused on, a decided one is the history row, and both open
  // the ONE card this screen mounts.
  const recommendationEntry = recommendationRailEntry({
    hasPark: recommendationPark !== null,
    held: recommendationHeld,
  });
  const hasRecommendationStep = recommendationEntry !== "none";

  // The run's record row is reached once the run is past its work and no review
  // holds it (cinatra#3046).
  const recordReached =
    run != null &&
    (isTerminalRunStatus(run.status) || initialReviewGate?.producedReviewPark === true) &&
    !railGates.some((g) => g.status === "pending") &&
    initialReviewGate?.awaiting !== true;

  // THE FINISHED DECLARED STEPS (cinatra#7474). Only the step panel can draw
  // their stored answer, so no other panel gets a row that opens.
  const {
    rows: pageRailEntries,
    selections: declaredSelectionSteps,
    replays: stepReplays,
  } = run && runDetailPanel === "stepper"
    ? buildDeclaredStepReplays(rail.entries, stepperSteps, submissionMap, railStepResults,
        stepRailLeadsBack(run.status, recordReached, rail))
    : { rows: rail.entries, selections: [], replays: {} };
  const reviewSelectionSteps: RunSurfaceRailStep[] = [
    ...settledGateSelectionSteps,
    ...auditSelectionSteps,
    ...optionalStepFailureSelectionSteps,
  ];

  /**
   * IS THE TWO-COLUMN RUN FRAME DRAWN BESIDE THE DETAIL COLUMN?
   * (cinatra#3047 fix leg 8.)
   *
   * The frame is drawn whenever the rail has an entry to list, which is the
   * same facts the rail is built from below -- FOUR of them since cinatra#3221
   * fix leg 2 added the trailing gate entry. A parked context gate mounts the
   * rail on its own, so a frame answer that did not count it told both panel
   * branches "no frame" while the frame was standing, and the panel drew its own
   * section plate around a gate card that already has the page: the second
   * stacked card this very contract forbids. The panels in that column
   * need it because the drawing gives the step's own card the whole page —
   * "One page per gate — the step's own card, and nothing else ... two cards
   * are never stacked in one detail" — so a panel that draws its own section
   * plate inside the frame stacks a second card around the gate. Read once
   * here rather than re-derived in each panel.
   */
  // THE GATE THE RUN IS STOPPED AT, AS A TRAILING RAIL ENTRY (cinatra#3221, fix
  // leg 2). READ ONCE, ASKED THREE TIMES: the frame the panels are told about,
  // the step the rail ELECTS and the row the rail DRAWS are three questions
  // about one fact, so the fact is read here -- above the frame answer, which is
  // why it stands this early -- and handed to all three rather than derived
  // separately and able to disagree, which is exactly how a rail comes to elect
  // a step it never drew.
  const parkedGateStep = runParkedAtTrailingGate({
    runStatus: run?.status ?? null,
    lifecycleMoment: runLifecycleMoment,
    // A gate with no renderer is not a gate a reader can answer; see the
    // predicate's own note.
    gateContextUsable: (initialHitlContext?.xRenderer ?? "").length > 0,
    recommendationHeld,
    openInputStepKey,
  });
  const parkedGateStepLabel = parkedGateStep
    ? parkedGateRailStepLabel({
        values: initialHitlContext?.currentValues ?? null,
        fieldName: initialHitlContext?.fieldName ?? null,
      })
    : null;
  // THE SCHEDULE STEP THE RUN IS STOPPED AT (cinatra#3221, fix leg 8). READ
  // ONCE, ASKED THREE TIMES, exactly as the trailing gate above: the frame, the
  // step the rail ELECTS and the row the rail DRAWS are three questions about
  // one fact.
  const parkedScheduleStep = runParkedAtScheduleGate({
    runStatus: run?.status ?? null,
    lifecycleMoment: runLifecycleMoment,
    recommendationHeld,
    openInputStepKey,
  });
  // Forecast identities precede their storage rows, but only while this run
  // still owes setup. Already-answered inputs do not imply an absent schedule
  // is ahead. A child never owes its parent's scheduling choice.
  const runStillOwesInput = runInputSteps.some((step) => !step.answered);
  // A declared or pending Review stays ahead even when this run asks no input.
  const runStillOwesReview =
    policySteps.some((step) => step.xRenderer === "cinatra/review" && step.firesRendererGate !== false) ||
    railGates.some((gate) => gate.status === "pending") ||
    initialReviewGate?.awaiting === true;
  const runCarriesStillToComeKeys =
    runInsideExecutionWithNothingYet &&
    (inputStepsInRail || hasRecommendationStep)
      ? {
          keys: [
            ...(hasRecommendationStep ? (["recommendation"] as const) : []),
            ...(runCarriesScheduleStep || parkedScheduleStep ||
            (runStillOwesInput && run !== null && !run.parentRunId)
              ? (["schedule"] as const)
              : []),
            ...(railGates.some((gate) => gate.status === "pending") ||
            initialReviewGate?.awaiting === true ||
            policySteps.some((step) => step.xRenderer === "cinatra/review" && step.firesRendererGate !== false)
              ? (["review"] as const)
              : []),
          ],
          throughTheLoadingMoment: runStillOwesInput || (runInputSteps.length === 0 && runStillOwesReview),
        }
      // Keep child forecasts restricted before dispatch too. The parent's
      // schedule is never a step this run will take, and a review with neither
      // declaration nor stored gate must not be invented for it.
      : run?.parentRunId
        ? {
            keys: [
              "recommendation" as const,
              ...(runCarriesScheduleStep || parkedScheduleStep ? (["schedule"] as const) : []),
              ...(policySteps.some((step) => step.xRenderer === "cinatra/review" && step.firesRendererGate !== false) ||
                railGates.some((gate) => gate.status === "pending") || initialReviewGate?.awaiting === true
                ? (["review"] as const) : []),
            ],
            throughTheLoadingMoment: false,
          }
      : undefined;
  const railFramesTheRunDetail =
    inputStepsInRail ||
    hasRecommendationStep ||
    scheduleRailRef !== null ||
    parkedScheduleStep ||
    parkedGateStep ||
    // AND A REVIEW ROW THAT OPENS IN PLACE NEEDS THE FRAME TO OPEN INTO
    // (cinatra#3693). The settled-gate and Audit rows select a step of the run
    // detail, and the selection only exists inside the frame: without it the
    // rows fall back to the deep link they used to carry and the reader is taken
    // off the run page again. A run whose rail carries one of those entries
    // therefore frames its detail, exactly as a run carrying any other gate
    // entry does.
    reviewSelectionSteps.length > 0;
  // WAS THE QUESTION ANSWERED? Passed DOWN to the run panel, which draws no
  // skill picker inside itself for a run whose skills were decided on the card
  // ("The agentic run progress card appears once the skills are decided; no
  // skill inside it can be selected"; in a conversation turn the bound design's
  // §V supersedes the first half, cinatra#3062). The panel used to read this off a
  // recommendation card of its own; that mount is gone (cinatra#3047), so the
  // host that draws the card answers for it — here, from the run's own row.
  //
  // ASKED OF THE CARD'S OWN MODULE, not derived here. "Decided" is defined by
  // one ladder — a selection set on file, or a skip record, behind a terminal
  // park — and that ladder lives beside the resolver that draws the settled
  // reading (`recommendationDecidedForRun`). A screen that read the park's
  // STATUS alone would be a second definition and a wrong one: the status and
  // the evidence are not written atomically, so a confirm or skip that races the
  // TTL sweeper leaves a `policy_unresolved` park with a real decision behind it
  // — decided to the card, undecided to a status test, and the forbidden picker
  // back on the page.
  const recommendationDecided = run
    ? recommendationDecidedForRun({
        runId: run.id,
        parkStatus: recommendationPark?.status ?? null,
      })
    : false;

  // AND WHAT DOES THE SETTLED STEP SAY? — the page's OWN reading of the run's
  // recorded decision (cinatra#3047, review point C, the re-shoot round).
  //
  // WHAT WAS MISSING, precisely. This page projected the decision as ONE BOOLEAN
  // and nothing else: `recommendationDecided` above, which the run panel needs
  // and which says only THAT the question was answered. The decision's ROWS —
  // which skill the run kept and which the reader cleared — were never projected
  // to this page at all, so the settled Skills step had exactly one source: a
  // client round trip the card makes for itself after hydration, drawing NO DOM
  // until it lands. A round trip that does not land therefore left the step's
  // column EMPTY, which is what the re-shoot photographed, and the frame around
  // it cannot catch that — a surface that is an ELEMENT is a non-null value
  // however the component later resolves (`run-surface-rail-step.ts`).
  //
  // So the page resolves the settled reading itself, through the SAME core the
  // card resolves with and behind the access door this screen already cleared,
  // and hands it to the card as its first paint. The card still resolves for
  // itself and its own answer still wins the moment it lands — this is the
  // reading a person sees until then, and after a fresh page load.
  //
  // ONLY ON THE SETTLED BRANCH. A live hold's offer is the card's own read and
  // is not duplicated here; a run that never held resolves nothing at all, so an
  // ordinary run page pays for none of this.
  const recommendationSettledReading =
    run && recommendationEntry === "settled" && actorUserId
      ? await resolveRecommendationHoldStateForActor({
          runId: run.id,
          who: { actor: setupActor, roleHints: setupRoles },
        })
          // ONE RETRY, THEN THE READING IS GIVEN UP (cinatra#3047,
          // convergence). A refusal is an answer and it repeats; a torn read of
          // the run, the park or the offer is a moment, and a page that gives
          // the whole reading up on the first of those puts the reader back in
          // front of the empty column this leg exists to close. A second ask
          // costs one round trip on a path that already failed, never the page.
          .catch(async () =>
            resolveRecommendationHoldStateForActor({
              runId: run.id,
              who: { actor: setupActor, roleHints: setupRoles },
            }).catch(() => null),
          )
      : null;

  // CAN THE SKILLS ROW BE OPENED? ONE answer, read once and handed to the rail
  // AND to the row (cinatra#3047, convergence): the row is this page own, so the
  // frame refusal does not reach it by itself.
  const recommendationRailStepReached = recommendationRailStepOpens({
    entry: recommendationEntry,
    parkStatus: recommendationPark?.status,
    decided: recommendationDecided,
    // AND THE READING THIS PAGE NOW HOLDS. A hold released with no selection and
    // no skip on file resolves to `none` — the card draws no DOM for it — and
    // the park status alone would open that step over the empty column this leg
    // exists to close. A reading that failed to resolve states nothing here.
    settledReadingIsEmpty: recommendationSettledReading?.state === "none",
  });

  // Has the agent run at all? A gate step is the run detail's first paint while
  // it has not (cinatra#2788, S9d; cinatra#2790, S9f) — there is no progress to
  // show, and plan (A) §7.2 step 5 forbids showing one with the schedule.
  // READ ONCE, ASKED TWICE (cinatra#3068 fix leg 3): the step the run detail
  // opens on, and whether the rail still owes the run's later steps, are two
  // questions about the same fact -- so the fact is read here and handed to
  // both, rather than derived twice and able to disagree.
  // WHAT THIS RUN MADE (cinatra#3029, acceptance item 5). Read HERE, in the
  // screen's async body, because the rail below is composed synchronously and
  // the step's rows are a database read. A run that is not over yet has not
  // finished making anything, so the ROWS are read only on a TERMINAL run — and
  // they are read even when the run made nothing, because the drawing gives the
  // empty case its own reading rather than an empty panel.
  //
  // THE ROWS AND THE RAIL ROW ARE TWO QUESTIONS (cinatra#3478, third leg). The
  // rail also carries the record as a step STILL TO COME while a gate holds the
  // run in front of it, and that row is unreached, so it opens nothing: this
  // read stays where it is rather than paying for a list the reader cannot
  // reach.
  //
  // AND A RUN HELD BY ITS PRODUCED-REVIEW PARK (cinatra#3046) has finished
  // making what it made: the rail draws its record reached once the review is
  // decided, before the release writes the withheld terminal status, so the
  // rows are read for it too rather than opening that step on an empty record.
  const runMadeRows: RunMadeArtifactRow[] =
    run && (isTerminalRunStatus(run.status) || isParkedOnProducedReview(run))
      ? await (async () => {
          const { listRunMadeArtifacts } = await import(
            "@/lib/artifacts/run-made-artifacts"
          );
          return listRunMadeArtifacts({ orgId: run.orgId, runId: run.id });
        })()
      : [];

  // The form the released run walks to, named only at the handoff and the loading moment (cinatra#3285).
  const firstOwedInputStepKey = runInputSteps.find((step) => !step.answered)?.key ?? null;
  const inputStepAfterRelease = runBetweenSetupQuestions ? firstOwedInputStepKey : null;
  // THE STEP THE ADDRESS NAMES WINS OVER THE PAGE'S OWN ELECTION
  // (cinatra#3693). A reader sent to one review arrives here with the step on the
  // address, and the run detail has to open on it at FIRST render — the frame
  // takes this as its `initialSelection`, so there is no paint on the elected
  // step and no click for the reader to make.
  //
  // IT IS NOT TRUSTED, only read. `parseRunStepSelection` is closed over the
  // rail's own vocabulary and answers `null` for anything else, and the frame
  // then asks `resolveRunSurfaceSelection` whether the named step can be opened
  // at all — so an address naming a review this run does not carry falls back to
  // the election below exactly as a refused press does.
  //
  // AND A GATE THE RUN IS STILL HOLDING IS DRAWN BY THE RUN DETAIL, not by a
  // step of its own (the convergence round's finding 2). Both roads that mint
  // this address -- the run engine's interrupt and a review notification -- mint
  // it while the gate is PENDING, and a pending gate's in-place home IS the
  // detail. One rule, in one place: `runStepDrawingTheAddressedGate`.
  const addressedStep = runStepDrawingTheAddressedGate(
    parseRunStepSelection(searchParams?.[RUN_STEP_QUERY_KEY]),
    railGates.filter((gate) => gate.status !== "resolved").map((gate) => gate.reviewTaskId),
  );
  const electedStep = runDetailInitialStep({
    openInputStepKey,
    hasRecommendationStep,
    recommendationHeld,
    // THE STEP EXISTS WHEN THE RUN IS STANDING AT IT (cinatra#3221, fix leg 8),
    // not only when the run already holds a trigger row: a run parked at
    // `pending_trigger` has not chosen its trigger yet and is exactly the run
    // whose schedule step the reader is looking at.
    hasScheduleStep: scheduleRailRef !== null || parkedScheduleStep,
    hasExecution: runHasExecution,
    parkedGateStep,
    inputStepAfterRelease,
  });
  const initialStep = addressedStep ?? electedStep;
  // The step the frame moves to the instant a held Skills question is answered: the same election, for the released run at its handoff (cinatra#3285).
  const releasedStep = recommendationHeld
    ? runDetailInitialStep({
        openInputStepKey: null,
        hasRecommendationStep,
        recommendationHeld: false,
        hasScheduleStep: scheduleRailRef !== null || parkedScheduleStep,
        hasExecution: false,
        parkedGateStep: false,
        inputStepAfterRelease: firstOwedInputStepKey,
      })
    : undefined;

  // The scheduling step's duration banner, computed ONLY on the branch that
  // draws it (cinatra#2952). `estimateRunDuration` falls through to an LLM
  // analysis when a template has too little run history, so the ordinary run
  // page must never pay for it. Best-effort: the form draws NO duration line at
  // all for a null estimate (cinatra#3182 item 5), which is a better page than
  // a failed render.
  const triggerStepDurationEstimate =
    runDetailPanel === "trigger"
      ? await estimateRunDuration({
          template: { id: template.id },
          compiledOas: { triggerMode: template.triggerMode ?? undefined },
          skillMd: (template.taskSpec ?? "") as string,
        }).catch(() => null)
      : null;

  return (
    <Main className="min-h-screen">
      <AgentPageLayout
        agentId={agentId}
        instanceId={instanceId}
        // THE SCOPE THIS PAGE IS READ UNDER (cinatra#2809). The layout owns the
        // page's one crumb publish, so the scope base and the scope's own
        // crumbs are handed to it rather than published beside it: the bus
        // keeps ONE route-scoped snapshot and every publish replaces it whole.
        scopeBase={scopeBase ?? null}
        scopeCrumbEntries={
          launchScope
            ? scopeSurfaceCrumbEntries(launchScope, "agents", scopeTitle)
            : undefined
        }
        ownerLabel={run ? personalOwnerLabel(run.launchScopeAnchor) : null}
        activeTab={runPageActiveTab({
          inputStepIsOpen,
          inputStepsInRail,
          scheduleStepInFrame: runDetailPanel === "trigger",
          gateStepInFrame: runGateStepInFrame({
            gateStepOpens: recommendationRailStepReached,
            hasExecution: runHasExecution,
          }),
        })}
        templateName={template.name}
        initialRunName={runName}
        runFallbackName={runIdentity?.fallbackName}
        runId={run?.id ?? null}
        isPublished={template.status === "published"}
        showTriggerTab={showTriggerTab}
        extensionIdentifier={extensionHeaderLink?.extensionIdentifier}
        extensionHref={extensionHeaderLink?.extensionHref}
        actions={
          run && run.status === "pending_input" && !recommendationHeld ? (
            <RunAgentButton
              runId={run.id}
              templateSlug={agentId}
              agentName={template.name}
              allStepsComplete={true}
              runStatus={run.status}
              redirectTo={buildAgentInstancePath(agentId, encodeURIComponent(run.id), {
                scopeBase: scopeBase ?? null,
              })}
            />
          ) : undefined
        }
      >
        {run ? (
          // Canonical run view (cinatra#2066, C1): the merged step rail on the
          // LEFT (owner ruling 2026-07-25), the run detail on the RIGHT — one
          // contract for both template classes.
          //
          // Declared body role (Application Design — Agents §III, row "Setup —
          // hosting live run progress"): this is monitoring output, not a form,
          // so it takes the FRAME width. Same tab as the configuration form,
          // different panel — which is exactly why the width is declared here
          // and not looked up from `activeTab`.
          <AgentPanelBody role="frame">
          {/* THE RUN PAGE'S CHROME OWNS THE ONE PROMPT WINDOW (cinatra#3487),
              AND IT WRAPS THE DETAIL COLUMN, never the whole two-column
              contract: the chrome draws its window after its children, so
              wrapped around the contract it would land beneath BOTH columns.
              The rail frame below draws the chrome inside its own detail
              column; the branch without a frame wraps its detail column here. */}
          <div className="flex items-start gap-6 max-[620px]:flex-col max-[620px]:items-stretch" data-run-detail-contract="" data-conformance-id="run-surface">
            {(() => {
              // THE ONE `recommendation_hold` MOUNT ON THIS PAGE (cinatra#3047),
              // and it is used in exactly ONE slot: the Skills step's own
              // surface. No branch of `runDetailPanelKind` withholds it and none
              // adds one — the run-progress panel used to mount a second copy on
              // the `agentic` branch, and the run detail carried a third
              // placement of the same node under every later card, so the row
              // had three homes between them. Both of those are gone: the step
              // opens the row, the detail column draws the step the reader
              // selected, and there is no moment at which the two are on screen
              // together.
              const recommendationCardNode = (
                <LifecycleCardSurfaceProvider host="run_card">
                  <RecommendationHoldCard
                    runId={run.id}
                    agentPackageName={template.packageName ?? ""}
                    wireRef={null}
                    // THE PAGE'S OWN READING OF A SETTLED STEP — see
                    // `recommendationSettledReading`. `null` for a live hold and
                    // for a run that never held, which leaves the card's own
                    // resolve as the only reading, exactly as before.
                    initialState={recommendationSettledReading}
                  />
                </LifecycleCardSurfaceProvider>
              );
              // A COLUMN with a GAP, not a margin on the row above. A flex gap
              // only ever applies BETWEEN rendered children, which is the
              // spacing that was actually meant for a column whose members each
              // decide for themselves whether they draw anything.
              //
              // THE SKILLS ROW IS NOT IN IT (cinatra#3047, review point D).
              // "Every HITL shows on its own dedicated page. Do not show skills
              // on top of a HITL card. Do not show the skills on top of the
              // review card or the schedule card or any other card either."
              //
              // The row used to stand HERE as well as on its own step, so the
              // detail column drew it above whatever else the run's moment put
              // in that column — the HITL card, the review card, the scheduling
              // step. It is now ONLY the Skills step's own surface: the detail
              // column shows the selected step and nothing else, and the rail
              // still carries the Skills step, settled, for a reader who wants
              // to see what was decided. Selecting that step is what opens the
              // row, which is the same press every other step answers to.
              //
              // AND IT IS COMPOSED BEFORE THE RAIL (cinatra#3068). The rail's
              // own steps are asked whether they can be opened, and that
              // question is answered against the run detail they fall back to —
              // so the detail has to exist before the steps are built. It reads
              // nothing from them, so the move is an ordering only.
              const detailNode = (
                <>
              {/* §VII's audit card (cinatra#2789, S9e) — the run page's own
                  reading of what the post-change analysis found, drawn by the
                  SAME component the chat transcript and the review page mount.
                  One per verification record this run carries; none at all when
                  it carries none, and none for a reader the resolver answers
                  `absent`. */}
              {/* An opened finished step is a page of its own (cinatra#7474). */}
              <HiddenWhileStepReplayOpen>
              {verificationCardRefs.length > 0 ? (
                <LifecycleCardSurfaceProvider host="run_card">
                  {verificationCardRefs.map((entry) => (
                    <VerificationSummaryCard
                      key={entry.reviewTaskId}
                      view={{
                        viewType: "verification_summary",
                        schemaVersion: LIFECYCLE_VIEW_SCHEMA_VERSION,
                        ref: entry.ref,
                      }}
                    />
                  ))}
                </LifecycleCardSurfaceProvider>
              ) : null}
              {/* THE SCHEDULING STEP, ON THE RUN PAGE ITSELF (cinatra#2952).

                  A run on `pending_trigger` has finished setup and owes the
                  trigger step. It used to be served the settled setup card
                  instead, whose only control re-submitted an approval the
                  server refuses — a dead end with no trigger row at its end.
                  The standard scheduling step is drawn here instead, and it is
                  the SAME component the /trigger route mounts, so there is one
                  scheduling step in the product rather than two.

                  Agents Lifecycle (A) §7, kept in force: the step opens to the
                  RIGHT of the steps (the page-level rail is beside it, see
                  `screenHostsStepRail`), and NO agentic run progress card is
                  shown with it — a run that has not executed has no progress to
                  show. It declares its own body role: a single column of form
                  controls is Narrow (Agents §III). */}
              </HiddenWhileStepReplayOpen>
              {runDetailPanel === "trigger" ? (
                <AgentPanelBody role="narrow">
                  <TriggerScreenClient
                    statedSchedule={run?.statedSchedule ?? null}
                    agentId={agentId}
                    instanceId={instanceId}
                    templateId={template.id}
                    isAdmin={isAdmin}
                    runId={run?.id ?? null}
                    canRespondInWindow={canRespondInWindow}
                    inputParams={inputParams}
                    requiredFields={required}
                    properties={properties}
                    setupComplete={setupComplete}
                    durationEstimate={triggerStepDurationEstimate}
                    // The declared step count, for the Estimated run duration
                    // line of a run with no history (cinatra#3224).
                    declaredStepCount={policySteps.length}
                    // WHAT THE ROW STATES, FOR THE RUNNER'S SCHEDULE DEFAULT
                    // (cinatra#2936). The step opens on the row that decision
                    // names, and presence is one of its two inputs. The reading
                    // itself is `schedulePresenceForRun` above.
                    humanPresent={schedulePresenceForRun(run)}
                    scopeBase={scopeBase ?? null}
                  />
                </AgentPanelBody>
              ) : null}
              {/* Render setup INTERRUPT events inline on the Setup tab.
                  Only rendered once the run has been triggered (status !== pending_input),
                  and never on the scheduling step above. */}
              {/* The live page follows the run into that step (cinatra#2952).
                  The panel below is a client component that stays mounted while
                  the run leaves `pending_approval`, and `pending_trigger` is not
                  an AG-UI event, so without this the person who just answered
                  the setup gate goes on looking at the settled setup card. Only
                  where it is needed: the setup branch of a run that owes its
                  trigger step. The `agentic` branch already carries this through
                  `SetupCompletionWatcher`. */}
              {runDetailPanel === "stepper" ? (
                <TriggerStepWatcher
                  runId={run.id}
                  enabled={runMayReachTriggerStep({
                    runStatus: run.status,
                    hasTriggerRow: trigger !== null,
                    isChildRun: run.parentRunId != null,
                  })}
                />
              ) : null}
              {runDetailPanel !== "none" && runDetailPanel !== "trigger" && (
                runDetailPanel === "stepper" ? (
                  <OrchestratorStepperPanel
                    runId={run.id}
                    canRespondInWindow={canRespondInWindow}
                    initialStatus={run.status}
                    initialError={run.error ?? null}
                    agUiEnabled={run.agUiEnabled ?? null}
                    agentPackageName={template.packageName ?? undefined}
                    inputParams={(run.inputParams ?? undefined) as Record<string, unknown> | undefined}
                    stepperSteps={stepperSteps}
                    agentId={agentId}
                    templateId={template.id}
                    templateName={template.name}
                    submissionMap={submissionMap}
                    stepReplays={stepReplays}
                    initialReviewGate={initialReviewGate}
                    policySteps={policySteps as ReadonlyArray<{ stepNumber: number; gateCount?: number; hitlOwnedBy?: string; xRenderer?: string; firesRendererGate?: boolean }>}
                    // cinatra#2739: this panel's column is THE step rail on this
                    // branch, so the merged rail's trailing rows — review gates,
                    // verifications, lifecycle decisions — ride down into it
                    // instead of being drawn by a second column beside it.
                    railExtras={railExtras}
                    reviewHrefBase={reviewHrefBase}
                    inputStepInRail={inputStepIsOpen}
                    // AND THE SCHEDULE ENTRY FRAMES IT TOO (cinatra#3478):
                    // the rail draws a Schedule row for the schedule the run
                    // CARRIES, not only for the one that opens a card, so a run
                    // whose rail is that row and its work steps still stands
                    // this panel's own column down — or the page draws two
                    // rails again.
                    railDrawsTheFrame={railFramesTheRunDetail || runCarriesScheduleStep}
                    // NOT `scopeBase`: this panel's successor controls open a
                    // LAUNCHER, and the launcher of a user-anchored run is
                    // `/personal` while its every address stays bare
                    // (cinatra#3786).
                    launchBase={successorLaunchBaseForRun(run.launchScopeAnchor)}
                  />
                ) : (
                  <SetupCompletionWatcher
                    runId={run.id}
                    agentId={agentId}
                    instanceId={instanceId}
                    scopeBase={scopeBase ?? null}
                    // …and the LAUNCHER its panel's successor controls open,
                    // which is not the address base above for a user-anchored
                    // run (cinatra#3786).
                    launchBase={successorLaunchBaseForRun(run.launchScopeAnchor)}
                    // cinatra#2933 (lifecycle-b W5b) -- the run page is one of
                    // the five windows, and this watcher is the panel it is
                    // drawn by. Both halves travel together: the template the
                    // window's turns are addressed to, and the answer this
                    // page already resolved once from the RUN's own access, so
                    // the box appears for a person the run would answer and for
                    // nobody else. Same two values the other four windows on
                    // this page are given.
                    templateId={template.id}
                    canRespondInWindow={canRespondInWindow}
                    initialStatus={run.status}
                    initialError={run.error ?? null}
                    initialMessages={serializeRunMessages(completedRunMessages)}
                    agUiEnabled={run.agUiEnabled}
                    agentPackageName={agentId}
                    traceId={run.traceId ?? undefined}
                    requiredFields={required}
                    initialInputParams={(run.inputParams ?? {}) as Record<string, unknown>}
                    noRedirect={template.type === "orchestrator" || template.type === "flow" || !!run.parentRunId}
                    runHasExecuted={runHasExecuted}
                    // cinatra#2482: the trigger step is already done for this
                    // run, so the watcher must stop bouncing the run view back
                    // to /trigger. That bounce is the immediate-trigger loop:
                    // Continue persists the `immediate` row and routes here,
                    // and the watcher sent the user straight back.
                    triggerConfigured={trigger !== null}
                    initialStreamedText={run.streamedText ?? ""}
                    initialHitlContext={initialHitlContext}
                    initialReviewGate={initialReviewGate}
                    // WHAT THE PANEL NEEDS FROM THE SKILLS ROW, now that it
                    // draws none (cinatra#3047): whether the question was
                    // answered, so no pressable skill list appears inside it for
                    // a run whose skills were already decided. Read above, from
                    // the run's own park row, before the first paint.
                    recommendationDecided={recommendationDecided}
                    inputStepInRail={inputStepIsOpen}
                    // AND THE SCHEDULE ENTRY FRAMES IT TOO (cinatra#3478):
                    // the rail draws a Schedule row for the schedule the run
                    // CARRIES, not only for the one that opens a card, so a run
                    // whose rail is that row and its work steps still stands
                    // this panel's own column down — or the page draws two
                    // rails again.
                    railDrawsTheFrame={railFramesTheRunDetail || runCarriesScheduleStep}
                  />
                )
              )}
                </>
              );
              // AND IT IS HANDED ON ONLY WHERE IT DRAWS SOMETHING (cinatra#3243).
              // The rail's rows fall back to this node when they carry no
              // surface of their own, and the frame opens it for the selection
              // no row carries. A fragment whose every child is withheld would
              // register with the frame as something to draw and open an empty
              // column, so the page answers what the frame cannot see -- see
              // `runDetailDrawsSomething`.
              const runDetailFallback = runDetailDrawsSomething({
                panel: runDetailPanel,
                verificationCardCount: verificationCardRefs.length,
              })
                ? detailNode
                : null;
              // THE GATE STEPS THAT HEAD THE RAIL, in the order the plan puts
              // them: the recommendation at the trigger position (plan (A) §6.2
              // — "the top entry on the step rail, ahead of the work steps it
              // would authorize"), then the schedule "above '1 Review'" (§7.2
              // step 5). Built before the rail below, because the rail renumbers
              // around however many there are.
              const railSteps: RunSurfaceRailStep[] = [];
              if (hasRecommendationStep) {
                railSteps.push({
                  key: "recommendation",
                  row: (
                    <RecommendationRailStepRow
                      settled={recommendationEntry === "settled"}
                      // AND THE ROW SAYS THE SAME THING THE FRAME DOES
                      // (cinatra#3047, convergence). `reached` below refuses the
                      // SELECTION, and this row is the page own custom row — the
                      // rail decorates only its generic rows on the way through.
                      // Handed nothing, it named `open-recommendation-step` and
                      // carried a click handler for a step the frame would
                      // refuse, so one row stated two different things about
                      // itself. ONE answer, read once, given to both.
                      openable={recommendationRailStepReached}
                    />
                  ),
                  // THE SAME MOUNT the run detail draws below — not a second
                  // one. Only one of the two slots is ever rendered, so the chip
                  // row the step opens is the chip row this screen hosts. It is
                  // handed over BARE: the card is the whole surface of this step
                  // (§V — "the row is the whole card"), and a wrapper would be a
                  // new anchor on a surface whose closed set is ratified.
                  //
                  // AND ON EVERY BRANCH (cinatra#3047), settled or live alike:
                  // this step used to open onto NOTHING where the run-progress
                  // panel drew a copy of the row inside itself, which is how one
                  // row came to have two placements. There is one owner now, so
                  // the step always opens the row it names.
                  surface: recommendationCardNode,
                  // AND IT DOES NOT OPEN OVER NOTHING (cinatra#3047, review
                  // point C). A terminal park is not the same as a DECIDED one:
                  // the TTL sweeper's fail-closed `policy_unresolved` leaves a
                  // park behind that nobody answered, and the reading for such a
                  // run is `none` — no rows to draw, and no page reading either.
                  // The setup run page has refused to open that row since
                  // cinatra#2970; this page did not, and a row that opens onto a
                  // card with nothing to say is the empty column the ruling
                  // forbids. ONE definition of "opens", asked here rather than
                  // restated: `recommendationRailStepOpens`, with the same
                  // `decided` ladder the panel above is handed.
                  reached: recommendationRailStepReached,
                });
              }
              // THE RUN'S SCHEDULE HEADS THE RAIL (cinatra#3478, the
              // re-cut's first leg).
              //
              // The ratified drawing, section I: "Where the run carries a
              // schedule, the rail's first entry is Schedule, above the run's
              // work steps and above Review." The third proof round of this
              // pull request counted two departures from that in one rail:
              //
              //   • the entry was composed AFTER the run's input steps, so
              //     where it was drawn at all it stood beneath the work it
              //     comes before;
              //   • and for the run that was actually photographed — dispatched
              //     with "Run right after setup" — it was not composed at all,
              //     because the presence test was the ref that names the card
              //     rather than the schedule the run carries.
              //
              // IT OPENS ONTO NOTHING IT CANNOT DRAW. Where the step has a card
              // (`scheduleRailRef`), it opens it, exactly as it always has.
              // Where it has none, the surface is nullish and the frame falls
              // back to the run detail — the same fallback the parked schedule
              // step below takes, and never an empty column.
              if (runCarriesScheduleStep) {
                const scheduleRailStep: RunSurfaceRailStep = {
                  key: "schedule",
                  // THE RUN HAS BEEN THROUGH IT: the schedule is how the run
                  // was dispatched, so the reader may open it wherever the run
                  // now stands.
                  reached: true,
                  settled: scheduleStepSettled,
                  surface: scheduleRailRef ? (
                    <ScheduleStepSurface
                      host="run_card"
                      cardRef={scheduleRailRef}
                      promptWindowTemplateId={template.id}
                      // cinatra#2933 -- the window under this scheduler is the
                      // RUN's conversation, gated on the run's own access.
                      runId={run?.id ?? null}
                      canRespondInWindow={canRespondInWindow}
                    />
                  ) : null,
                  row: null,
                };
                railSteps.push({
                  ...scheduleRailStep,
                  row: (
                    <ScheduleRailStepRow
                      host="run_card"
                      // THE NUMERAL IS THE RAIL'S RULE, not this list's length
                      // (cinatra#3047). The Skills entry above draws the
                      // drawing's own glyph and consumes no numeral, so the
                      // schedule is "1" whether or not it is the second gate
                      // row — which is exactly what the drawing shows.
                      displayStep={
                        runSurfaceRailNumberedCount(railSteps.map((step) => step.key)) + 1
                      }
                      settled={scheduleStepSettled}
                    />
                  ),
                });
              }
              // AND THE RUN'S OWN INPUT FORMS BENEATH IT (cinatra#3068, order
              // corrected by cinatra#3047 fix leg 8). One entry per form the
              // agent asks, in the order it asks them; each opens the run
              // detail beside it, where the panel draws the form itself, and a
              // form the run has not reached yet is drawn muted and opens
              // nothing. cinatra#3068 put these AHEAD of the Skills entry on
              // the strength of a sentence in its own issue. The ratified
              // drawing says the opposite in the section that governs this
              // rail: the Skills question "is the run's first gate — the first
              // entry on the step rail, where it is named Skills, ahead of the
              // work steps it would authorize", and an input form is one of
              // the work steps it would authorize. The drawing carves out no
              // exception for it — it names no input step anywhere — so there
              // is no second drawn sentence to weigh, and the Skills entry
              // stands above these.
              // A forecast Schedule has the same fixed place as a real one
              // (§I; #3679), ahead of input work. Add it before mapping the
              // input rows so their numerals count it exactly once.
              if (
                !railSteps.some((step) => step.key === "schedule") &&
                !parkedScheduleStep &&
                !run?.parentRunId &&
                (railDrawsUpcomingRunSteps({
                  inputStepIsOpen,
                  inputStepsInRail,
                  gateStepInRail: hasRecommendationStep,
                  hasExecution: runHasExecution,
                }) || (runInsideExecutionWithNothingYet && runStillOwesInput))
              ) {
                railSteps.push(...buildSetupRailSteps([
                  { key: "schedule", reached: false, settled: false, surface: null },
                ], runSurfaceRailNumberedCount(railSteps.map((step) => step.key))));
              }
              if (inputStepsInRail || inputStepsHeldAboveALaterStop) {
                // BENEATH THE SCHEDULE, AND NUMBERED AFTER IT (cinatra#3478).
                // These rows number themselves from their own index, so an
                // entry standing above them has to be counted here, or two rows
                // carry the numeral 1.
                const railRowsAboveTheInputSteps = runSurfaceRailNumberedCount(railSteps.map((step) => step.key));
                const inputStepWalkedTo = initialStep === inputStepAfterRelease ? inputStepAfterRelease : null;
                railSteps.push(...buildRunInputRailSteps(runInputSteps, runDetailFallback, railRowsAboveTheInputSteps, inputStepWalkedTo));
              }
              railSteps.push(...buildAnsweredContextRailSteps(answeredContextHistory,
                runSurfaceRailNumberedCount(railSteps.map(step=>step.key))));
              // AND THE SCHEDULE STEP THE RUN IS STOPPED AT, WHERE IT HOLDS NO
              // TRIGGER ROW YET (cinatra#3221, fix leg 8).
              //
              // The block above draws the schedule step for a run whose trigger
              // row the step's CARD opens onto. A run parked at its schedule has
              // not chosen a trigger yet, so it holds no such row -- and the one
              // run standing at the schedule step was therefore the one run with
              // no entry for it: the fourth proof round measured zero elected
              // entries on that reading, with the schedule drawn as a
              // still-to-come forecast row below a Skills row it had already
              // gone past.
              //
              // IT OPENS ONTO THE RUN DETAIL, for the reason the gate row below
              // states: the schedule form the reader is answering already stands
              // there, and a surface of its own would be a second mount of it.
              // A nullish surface falls back to that detail.
              // AND ONLY WHERE THE BLOCK ABOVE DREW NONE (cinatra#3478, the
              // re-cut first leg, convergence round 1). This block is written
              // for the run that holds NO trigger row yet — its own words, two
              // paragraphs up. Its guard asked that as "no schedule CARD", and a
              // run dispatched with "Run right after setup" holds a trigger row
              // while resolving to no card, so with the entry above now composed
              // from the trigger row the two blocks could push the key
              // "schedule" twice for one run — a rail with two Schedule rows,
              // both answering the same selection. The question is asked of the
              // trigger row, which is what the paragraph above always meant.
              if (!scheduleRailRef && !runCarriesScheduleStep && parkedScheduleStep) {
                const parkedScheduleRailStep: RunSurfaceRailStep = {
                  key: "schedule",
                  reached: true,
                  settled: false,
                  surface: null,
                  row: null,
                };
                railSteps.push({
                  ...parkedScheduleRailStep,
                  row: (
                    <RunSurfaceRailRow
                      selectionKey="schedule"
                      label={RUN_SURFACE_RAIL_LABELS.schedule}
                      displayStep={
                        runSurfaceRailNumberedCount(railSteps.map((step) => step.key)) + 1
                      }
                      reached
                      settled={false}
                      selectable={isRunSurfaceStepSelectable(parkedScheduleRailStep, runDetailFallback)}
                      conformanceId="run-surface-rail-step"
                      indicatorConformanceId="run-surface-rail-indicator"
                      action="open-schedule-step"
                    />
                  ),
                });
              }
              // AND THE GATE THE RUN IS STOPPED AT, AT THE RUN'S LIVE TIP
              // (cinatra#3221, fix leg 2).
              //
              // The ratified drawing, the step rail: the rail lists "the
              // ordinary work steps, and -- inline at the point the run reached
              // it -- a gate entry (a Skills step to answer, a list to pick one
              // thing from, a review to decide). The step the run is paused on
              // is highlighted; steps already passed sit above it, steps still
              // to come below."
              //
              // The three gate entries above are the first, the second and the
              // fourth of those. The THIRD -- a human-in-the-loop screen the
              // agent opens mid-run -- was on no rail at all, so a run stopped
              // in front of its Continue drew a rail with nothing highlighted:
              // the first proof round photographed exactly that, in both
              // palettes. It is pushed HERE, after the steps the run has passed
              // and before the ones still to come, because that is where the run
              // reached it.
              //
              // IT OPENS ONTO THE RUN DETAIL, not a surface of its own: the
              // gate's card is already what the detail beside this rail draws
              // ("a gate step opens the gate's own surface in place ... right
              // here in the run detail, under the same rail"), so handing this
              // step a surface would be a second mount of the one renderer. A
              // nullish surface falls back to that detail, which is the right
              // thing and not an empty column.
              if (parkedGateStep && parkedGateStepLabel) {
                const parkedGateRailStep: RunSurfaceRailStep = {
                  key: "gate",
                  reached: true,
                  settled: false,
                  surface: null,
                  row: null,
                };
                railSteps.push({
                  ...parkedGateRailStep,
                  row: (
                    <RunSurfaceRailRow
                      selectionKey="gate"
                      label={parkedGateStepLabel}
                      displayStep={
                        runSurfaceRailNumberedCount(railSteps.map((step) => step.key)) + 1
                      }
                      reached
                      settled={false}
                      selectable={isRunSurfaceStepSelectable(parkedGateRailStep, runDetailFallback)}
                      conformanceId="run-surface-rail-step"
                      indicatorConformanceId="run-surface-rail-indicator"
                      action="open-gate-step"
                    />
                  ),
                });
              }
              // THE STEPS STILL TO COME (cinatra#3068 fix leg 2). The
              // ratified drawing puts the run's later steps BELOW the
              // highlighted one -- "so the rail is the run's whole lifecycle at
              // a glance, not just its live tip" -- and the graded picture of
              // the input moment drew ONE row with nothing beneath it. These
              // are the setup flow's own three steps, the same three the
              // schedule screen's rail names, drawn as steps the run has NOT
              // reached: muted, opening nothing, because the plan draws no "not
              // reached yet" screen and none is invented for them.
              //
              // FOR AS LONG AS THE RAIL CARRIES THE RUN'S INPUT STEPS (fix
              // leg 3), which includes the ANSWERED form the drawing keeps --
              // "its entry keeps its place ... steps already passed sit above
              // it, steps still to come below". Leg 2 drew them only while the
              // form was open, so answering it collapsed four rows to one. They
              // stop where the run's own history starts, and never draw twice:
              // both answers are `railDrawsUpcomingRunSteps` and
              // `upcomingRunRailStepKeys` above.
              const upcomingRailStepKeys = upcomingRunRailStepKeys({
                drawUpcoming: railDrawsUpcomingRunSteps({
                  inputStepIsOpen,
                  inputStepsInRail,
                  gateStepInRail: hasRecommendationStep,
                  hasExecution: runHasExecution,
                }),
                drawnKeys: railSteps.map((step) => step.key),
                // AND THE ROWS RIDE THROUGH THE LOADING MOMENT, FILTERED TO
                // WHAT THIS RUN CARRIES (cinatra#3246). The rail's own answer
                // above is untouched -- its four arguments, its rule and the
                // plain execution reading it takes all stand, and so do the
                // other two readings of `runHasExecution`, the step the detail
                // opens on and the tab the strip lights.
                runCarries: runCarriesStillToComeKeys,
              }).filter((key) =>
                // The persisted rail already carries the real reviews, pending
                // or settled. A second generic forecast inserts an extra row
                // before that history and changes its place (#3679).
                key !== "review" || !rail.entries.some((entry) => entry.kind === "gate"),
              );
              // AND THE SKILLS PLACEHOLDER KEEPS THE HEAD OF THE RAIL, LIKE
              // THE STEP IT STANDS FOR (cinatra#3047 fix leg 8, convergence).
              //
              // An upcoming row is drawn where its step will stand, and the
              // drawing stands the Skills question first — "the first entry on
              // the step rail ... ahead of the work steps it would authorize".
              // Ordering the KEYS was not enough: this whole block runs after
              // the input forms were pushed, so a run with no live park drew
              // Setup, then Skills — the Skills entry second, which is exactly
              // what the eighth proof round photographed. The row that draws
              // the glyph goes to the FRONT; the numbered ones continue the
              // series beneath, and because the glyph row carries no numeral
              // the series is unchanged by the move.
              const upcomingHeadKeys = upcomingRailStepKeys.filter((key) =>
                runSurfaceStepDrawsGlyph(key),
              );
              const upcomingNumberedKeys = upcomingRailStepKeys.filter(
                (key) => !runSurfaceStepDrawsGlyph(key),
              );
              const asUpcomingStep = (key: UpcomingRunRailStepKey) => ({
                key,
                reached: false,
                settled: false,
                surface: null,
              });
              // AND ONLY WHILE THE RUN HAS NOT PASSED IT (cinatra#3221 item 3,
              // fix leg 7). The head row is the drawing's own placement for the
              // run's FIRST gate; once the rail carries a later gate the run has
              // reached — its schedule, or the gate it is stopped at — the
              // question is behind the reader and the forecast row is not drawn
              // at all. See `upcomingSkillsEntryHeadsTheRail`.
              if (upcomingHeadKeys.length > 0 && upcomingSkillsEntryHeadsTheRail(railSteps)) {
                railSteps.unshift(
                  ...buildSetupRailSteps(upcomingHeadKeys.map(asUpcomingStep), 0),
                );
              }
              const upcomingRowsAboveWork = upcomingNumberedKeys.filter((key) => key !== "review");
              if (upcomingRowsAboveWork.length > 0) {
                railSteps.push(
                  ...buildSetupRailSteps(
                    upcomingRowsAboveWork.map(asUpcomingStep),
                    // THE OFFSET IS THE RAIL'S OWN NUMERAL RULE (cinatra#3047),
                    // not this list's length. The Skills entry above draws the
                    // drawing's glyph and consumes no numeral, so the steps
                    // still to come continue the series the rows above actually
                    // carry rather than counting a row that shows no number.
                    runSurfaceRailNumberedCount(railSteps.map((step) => step.key)),
                  ),
                );
              }
              // THE HEAD LIST IN THE RAIL'S ONE ORDER, numbered in that order (cinatra#3663).
              railSteps.splice(0, railSteps.length, ...orderRunRailSteps(railSteps));
              // The page's OWN rail rows. The gate rows above are drawn by
              // their own step components rather than by this rail, because the
              // frame composes them (and, where the frame draws none, the live
              // orchestrator column is the rail on the flow branch —
              // `screenHostsStepRail`), and the plan puts both gate steps above
              // the run's steps on every branch — not only the one where the
              // server-rendered rail happens to draw.
              // AND THE RUN'S OWN RECORD IS ONE OF THE FRAME'S ROWS TOO
              // (cinatra#3478). It is composed BELOW this answer, because its
              // numeral counts the page's rows — but it makes the frame draw a
              // rail column exactly as every other row does. A terminal run
              // that carries nothing else would otherwise answer "no frame
              // column" here, stand the panel's column down all the same, and
              // draw its work steps in neither.
              //
              // AND A RUN HELD AT ITS REVIEW GATE CARRIES IT AS A STEP STILL TO
              // COME (cinatra#3478, third leg). The third proof round measured
              // this row drawn as a step already PASSED — the completed circle,
              // reached and settled — on a run that was waiting at its review
              // gate to be told whether to file the work at all. The ratified
              // drawing's step rail: "The step the run is paused on is
              // highlighted; steps already passed sit above it, steps still to
              // come below." So the two questions are separated here:
              //
              //   • WHETHER the rail carries the row — it does from the moment
              //     the run has work to record, which includes the run held in
              //     front of the gate that decides that work's fate, so the
              //     reader can see what is still to come beneath the pause;
              //   • and whether the run has REACHED it — it has not while a
              //     gate is still holding it, whatever the run's own status
              //     reads at that instant, because the record row is the step
              //     AFTER the gate.
              //
              // An unreached row is closed by `isRunSurfaceStepSelectable`
              // (`reached: false`), which is what first paint and every press
              // ask, so the empty rows read for a run that is not over yet are
              // not opened onto: while the run is not terminal the row is
              // unreached at every paint of the page, so no press can have
              // opened it. The row states its place in the series and nothing
              // else, which is what an upcoming row is.
              //
              // AND WHAT "HELD AT ITS REVIEW GATE" IS READ FROM (the third
              // leg's convergence round, finding 1). `initialReviewGate.awaiting`
              // is NOT that question: `readRunReviewSlot` answers it from a
              // still-`pending` `artifact_produced_outbox` row — the seconds
              // between the run producing something and the sweeper opening a
              // gate on it — and it goes back to `false` the moment the gate
              // ROW EXISTS, answered or not. The run the third proof round
              // measured is exactly the run that reads `false` there: its gate
              // was open and undecided. So the OPEN GATE ITSELF is read, from
              // the rail's own gate list (`railGates`, `pending` until a
              // decision is committed to it), and the outbox window is kept
              // beside it for the moment in which the gate row does not exist
              // yet.
              const runHasAnUndecidedReviewGate = railGates.some((g) => g.status === "pending");
              const runParkedAtReviewGate =
                runHasAnUndecidedReviewGate || initialReviewGate?.awaiting === true;
              // AND THE RUN HELD BY ITS PRODUCED-REVIEW PARK (cinatra#3046). Such a run is
              // past its work: it stays `pending_approval` only until the release writes
              // the withheld terminal status, and once no gate holds it any more it has
              // reached its record.
              const runHeldByProducedReviewPark = initialReviewGate?.producedReviewPark === true;
              const runReachedItsRecord = recordReached;
              const railCarriesMadeStep =
                run != null &&
                (isTerminalRunStatus(run.status) ||
                  runParkedAtReviewGate ||
                  runHeldByProducedReviewPark);
              const railDraws = screenDrawsPageRail({
                runStatus: run.status,
                railEntryCount: rail.entries.length,
                // AND THE REVIEW ROWS' OWN STEPS COUNT TOO (cinatra#3693). They
                // draw no row of their own, but they DO make the frame draw a
                // rail column — so the page's own rows have to come back into
                // that column, exactly as they do for every other frame row, or
                // a run whose only gate entry is a settled review draws its work
                // steps in neither column.
                gateStepCount:
                  railSteps.length +
                  (upcomingNumberedKeys.includes("review") ? 1 : 0) +
                  (railCarriesMadeStep ? 1 : 0) +
                  reviewSelectionSteps.length,
                panel: runDetailPanel,
                stepperStepCount: stepperSteps.length,
              });
              const railNode = railDraws ? (
                <RunStepRailPanel
                  entries={pageRailEntries}
                  activeOrdinal={rail.activeOrdinal}
                  reviewHrefBase={reviewHrefBase}
                  // AND THE WORK STEPS START AFTER THE NUMBERED GATE ROWS
                  // ONLY (cinatra#3047). The Skills entry is unnumbered, so a
                  // run paused on its skills question numbers its first work
                  // step "1" — the drawing's own rail — instead of the "2" the
                  // re-shoot photographed.
                  stepOffset={runSurfaceRailNumberedCount(railSteps.map((step) => step.key))}
                  runPaused={run.status === "pending_approval"}
                  runRunning={run.status === "running"}
                />
              ) : null;
              // Review is a forecast after the work, never a head row above
              // it (§I; #3679). The existing frame tail preserves selection
              // and separator semantics. Count only work rows actually drawn.
              if (upcomingNumberedKeys.includes("review")) {
                railSteps.push(...buildSetupRailSteps(
                  [asUpcomingStep("review")],
                  runSurfaceRailNumberedCount(railSteps.map((step) => step.key)) +
                    (railDraws ? rail.entries.length : 0),
                ).map((step) => ({ ...step, tail: true })));
              }
              // THE RUN'S LAST STEP CLOSES THE RAIL (cinatra#3029, fix leg 2).
              //
              // The ratified drawing's artifact review, section I.2: "The
              // rail's last entry is the run's own record." It is composed
              // AFTER the page's own rail above, and its row is marked `tail`,
              // for two reasons the first proof round measured together:
              //
              //   • the row itself has to stand LAST. Pushed with the gate
              //     steps it was drawn above the page's rows, so the trailing
              //     Review row landed BENEATH the run's record and the rail
              //     read as two rails, one of them ending on somebody else's
              //     step;
              //   • and its NUMERAL has to continue the series the reader can
              //     see. Composed first, this step consumed a numeral the
              //     page's own rows were then offset by, which numbered the
              //     work steps after the record they come before.
              //
              // The reorder moves nothing about the pre-dispatch suppression,
              // and it does move the OTHER reading of the same count
              // (cinatra#3478): `gateStepCount` is also how the screen knows
              // the frame will draw a rail column, and this row makes it draw
              // one — which is why `railCarriesMadeStep` is decided above the
              // answer and only pushed here. `screenDrawsPageRail`
              // reads `gateStepCount` to keep a pre-dispatch run's rail
              // suppressed (`pending_input`), and neither run that carries this
              // step — the one at a TERMINAL status, and the one held at its
              // review gate over work it has already produced — is ever at that
              // status.
              if (run && railCarriesMadeStep) {
                const madeRailStep: RunSurfaceRailStep = {
                  key: "made",
                  reached: runReachedItsRecord,
                  settled: runReachedItsRecord,
                  tail: true,
                  surface: (
                    <RunMadeStepSurface rows={runMadeRows} reading={runMadeReading(runMadeRows)} />
                  ),
                  row: null,
                };
                railSteps.push({
                  ...madeRailStep,
                  row: (
                    <RunSurfaceRailRow
                      selectionKey="made"
                      label={RUN_MADE_STEP_LABEL}
                      displayStep={
                        runSurfaceRailNumberedCount(railSteps.map((step) => step.key)) +
                        (railDraws ? rail.entries.length : 0) +
                        1
                      }
                      reached={runReachedItsRecord}
                      settled={runReachedItsRecord}
                      selectable={isRunSurfaceStepSelectable(madeRailStep, runDetailFallback)}
                      conformanceId="run-surface-rail-step"
                      indicatorConformanceId="run-surface-rail-indicator"
                      action="open-made-step"
                    />
                  ),
                });
              }
              // AND THE REVIEW ROWS' OWN STEPS GO IN LAST (cinatra#3693).
              // LAST, and deliberately: every numeral above is computed from the
              // keys in this list, and these steps draw no row and carry no
              // numeral. Pushed anywhere earlier they would consume one, and the
              // rows a reader can see would be numbered around an entry that
              // shows no number.
              railSteps.push(...reviewSelectionSteps);
              // A finished step opens in a frame that stands anyway and never
              // makes one: without a frame the step panel draws its own list,
              // which follows the run and opens its finished steps itself.
              if (railSteps.length > 0) railSteps.push(...declaredSelectionSteps);
              // THE TWO COLUMNS. With a gate step, the frame owns them: the
              // steps head the rail and they open ON THE RIGHT, in the run
              // detail, never under their own row (plan (A) §6.2 and §7.2 step 5,
              // and the ratified drawing `design-run-surface-rail-and-gate.png`
              // — "a gate step opens the gate's own surface in place … right here
              // in the run detail, under the same rail"). Without one, the
              // surface is what it always was.
              if (railSteps.length > 0) {
                return (
                  <>
                  <RunSurfaceRail
                    key={run.id}
                    steps={railSteps}
                    rail={railNode}
                    detail={runDetailFallback}
                    initialSelection={initialStep}
                    releasedSelection={releasedStep}
                  />
                  {/* A page composed while the run works follows it to the gate it stops at (cinatra#3246). */}
                  {runPageFollowsTheRunToItsStop({
                    runStatus: run.status,
                    parkedGateStep,
                    openInputStepKey,
                  }) ? (
                    <RunStopFollower runId={run.id} />
                  ) : null}
                  </>
                );
              }
              return (
                <>
                  {railNode ? (
                    <div className="flex shrink-0 flex-col gap-2 pt-1">{railNode}</div>
                  ) : null}
                  <div className="flex min-w-0 flex-1 flex-col gap-4">
                    <RunPageChrome>{runDetailFallback}</RunPageChrome>
                  </div>
                </>
              );
            })()}
          </div>
          <RunStartedRuns rows={startedRuns} />
          </AgentPanelBody>
        ) : (
          // An empty-state notice is neither a form nor a control stack, so it
          // takes the frame width (Application Design — Agents §III).
          <AgentPanelBody role="frame">
            <div className="soft-panel rounded-card p-6">
              <p className="text-sm text-muted-foreground">No run selected.</p>
            </div>
          </AgentPanelBody>
        )}
      </AgentPageLayout>
    </Main>
  );
}

// cinatra#2066 C1 / AC-4: `RunScreen` (the old `instanceRun` mapping) was the
// transcript-only run screen with NO consuming route. The canonical run view is
// now `SetupScreen` above — ONE run-detail contract with the left step rail for
// BOTH template classes — so this dead screen and its dead mapping are removed
// (see agentPluginScreens in screens.tsx).

export async function PermissionsScreen({
  agentId,
  instanceId,
  scopeBase,
  launchScope,
  scopeTitle,
}: ScreenProps) {
  const template = await resolveTemplateForActor(agentId);
  if (!template) notFound();
  const extensionHeaderLink = buildExtensionHeaderLink(
    template.packageName,
    isPlatformAdmin(await getAuthSession().catch(() => null)),
  );

  const session = await getAuthSession();
  const actorUserId = session?.user?.id ?? null;
  // Comma-split admin parser.
  const isAdmin = isPlatformAdmin(session);

  // Defense-in-depth org check. resolveTemplateForActor only
  // filters by actorUserId — a template owned by another org but published
  // would still be reachable here. When the template carries an orgId and
  // the session has an activeOrganizationId, require they match (admins
  // override).
  const activeOrgId = session?.session?.activeOrganizationId ?? null;
  if (
    !isAdmin &&
    template.orgId &&
    activeOrgId &&
    template.orgId !== activeOrgId
  ) {
    notFound();
  }

  // Empty state when no specific run is selected. The Permissions tab is
  // per-run; no template-level default policy is rendered here.
  if (!instanceId || instanceId === "new") {
    return (
      <Main className="min-h-screen">
        <AgentPageLayout
          agentId={agentId}
          instanceId={instanceId}
          activeTab="permissions"
          templateName={template.name}
          initialRunName=""
          runId={null}
          isPublished={template.status === "published"}
          extensionIdentifier={extensionHeaderLink?.extensionIdentifier}
          extensionHref={extensionHeaderLink?.extensionHref}
        >
          <AgentPanelBody role="frame">
            <div className="soft-panel rounded-card p-6 flex flex-col gap-2">
              <h2 className="text-base font-semibold text-foreground">
                No run selected
              </h2>
              <p className="text-sm text-muted-foreground">
                Start a run to view or configure its access policy.
              </p>
            </div>
          </AgentPanelBody>
        </AgentPageLayout>
      </Main>
    );
  }

  // Pass actor + roles so readAgentRunById enforces effectivePolicy
  // (runDataVisibility). Access denial is surfaced as AuthzError and mapped to
  // notFound() below.
  const { actor: permActor, roles: permRoles } = await runReaderFromSession(session);
  let run: Awaited<ReturnType<typeof readAgentRunById>>;
  try {
    run = await readAgentRunById(instanceId, permActor, permRoles);
    if (!run) notFound();
  } catch (err) {
    const answer = runScreenAccessAnswer(err);
    if (answer === "not-found") notFound();
    if (answer === "not-authorized")
      return (
        <RunNotAuthorizedPanel surface="Permissions" conformanceId="run-not-authorized" />
      );
    throw err;
  }
  // ONE CANONICAL HOME (cinatra#3693), after the access door above.
  const permissionsHome = subRouteHomeRedirect({
    agentId,
    instanceId,
    scopeBase,
    launchScopeAnchor: run.launchScopeAnchor,
    subPath: "permissions",
  });
  if (permissionsHome) redirect(permissionsHome);

  // Resolve co-owner status for canEdit check below (readAgentRunById already
  // loaded co-owners internally for enforcement; re-read here for the UI flag).
  const isOwner = Boolean(run.runBy && run.runBy === actorUserId);
  let isCoOwner = false;
  if (!isOwner && !isAdmin && actorUserId) {
    const coOwnerRows = await readRunCoOwners(run.id);
    isCoOwner = coOwnerRows.some((c) => c.userId === actorUserId);
  }

  const effectivePolicy = resolveEffectivePolicy(run, template);
  const source: "template-default" | "run-override" =
    run.authPolicy !== null ? "run-override" : "template-default";
  // Co-owners have full equal rights to the original owner.
  const canEdit = Boolean(
    actorUserId && (isOwner || isCoOwner || isAdmin),
  );

  // ScopeReason: compute the inline explanation for why
  // the actor can see this run. Owners see null (no reason shown — they own it).
  // currentUserId is used here to determine ownership; it is also forwarded to
  // PermissionsTabClient for the RunSharingPanel.
  const isOwnerView = run.runBy === actorUserId;

  // -------------------------------------------------------------------------
  // Resolve availableScopes for the hierarchical Select. The client never
  // queries Better Auth tables; all directory data is server-resolved and
  // passed as props.
  //
  // Multi-org: readOrgsWithTeamsForUserActiveOnly returns every active
  // (non-archived) org the actor belongs to, with their teams nested — a UI
  // scope picker, so archived orgs are excluded (cinatra#1942 archive V1,
  // Decision 4).
  // -------------------------------------------------------------------------

  const orgs = actorUserId
    ? await readOrgsWithTeamsForUserActiveOnly(actorUserId)
    : [];

  const activeOrgIdForScopes =
    session?.session?.activeOrganizationId ?? null;

  const projects =
    actorUserId && activeOrgIdForScopes
      ? await readProjectsForUser(actorUserId, activeOrgIdForScopes)
      : [];

  // Widen the workspace UI gate to match the kernel rule
  // `platform_admin || org_admin || org_owner` (auth-policy.ts:465).
  // The server still enforces authoritatively via AgentAuthPolicySchema +
  // policyAllows; this keeps UX permission availability aligned with server
  // enforcement.
  const orgRole =
    session?.user?.id
      ? await resolveOrgRoleForSession({ user: { id: session.user.id }, session: session.session })
      : undefined;
  const canGrantWorkspace =
    isAdmin ||
    orgRole === "org_owner" ||
    orgRole === "org_admin";

  const availableScopes: AvailableScopes = {
    orgs,
    projects,
    canGrantWorkspace,
  };

  // Containment (cinatra#1607 §6.4): narrow the agent_run permissions form to
  // scopes within the parent agent_template's policy via the picker's FIRST-CLASS
  // `allowedScopes` prop — not a per-site data pre-filter. `AccessCombobox` runs
  // the same §VI containment algebra as every other picker; this replaces the old
  // `filterAvailableScopesForParentPolicy` data narrowing (which is now the
  // internal, equivalence-proven core of `allowedScopeIdentitiesFromPolicy`).
  // The result is a serializable typed `{ kind, id }[]` — a predicate cannot
  // cross the Server → Client boundary, an identity list can. Authoritative
  // rejection still lives server-side in `saveExtensionAccessPolicy`
  // (assertAgentRunPolicyContainedByTemplate); this is DISPLAY input only (§6.8).
  // Read-side policy resolution stays unchanged — grandfathered runs remain
  // readable.
  const { allowedScopeIdentitiesFromPolicy } = await import("@cinatra-ai/extensions/scope-containment-filter");
  const runScopeAllowedScopes = allowedScopeIdentitiesFromPolicy(
    availableScopes,
    template.agentAuthPolicy ?? {
      runListVisibility: ["owner"],
      runDataVisibility: ["owner"],
      runExecuteVisibility: ["owner"],
      allowRunSharing: false,
    },
    template.orgId ?? null,
  );

  // -------------------------------------------------------------------------
  // Resolve coOwners. Read run_co_owners then enrich with
  // Better Auth user display info via a single inArray batch.
  // -------------------------------------------------------------------------
  const coOwnerRows = await readRunCoOwners(run.id);
  const coOwnerUserIds = coOwnerRows.map((r) => r.userId);

  const allOwnerIds = [
    ...(run.runBy ? [run.runBy] : []),
    ...coOwnerUserIds,
  ];

  let coOwners: CoOwnerView[] = [];
  let runOwner: CoOwnerView | null = null;
  if (allOwnerIds.length > 0) {
    const userRows = await betterAuthDb
      .select({
        id: betterAuthUsers.id,
        name: betterAuthUsers.name,
        email: betterAuthUsers.email,
        image: betterAuthUsers.image,
      })
      .from(betterAuthUsers)
      .where(inArray(betterAuthUsers.id, allOwnerIds));

    const byId = new Map(userRows.map((u) => [u.id, u]));

    if (run.runBy) {
      const u = byId.get(run.runBy);
      runOwner = {
        userId: run.runBy,
        name: u?.name ?? u?.email ?? "Unknown",
        email: u?.email ?? "",
        image: u?.image ?? null,
      };
    }

    coOwners = coOwnerRows.map((row) => {
      const u = byId.get(row.userId);
      return {
        userId: row.userId,
        name: u?.name ?? u?.email ?? "Unknown",
        email: u?.email ?? "",
        image: u?.image ?? null,
      };
    });
  }

  // Derive scope reason for non-owner viewers. Source org/team names from
  // already-resolved `orgs` (no extra round-trip).
  const activeOrgForReason =
    orgs.find((o) => o.id === (session?.session?.activeOrganizationId ?? null)) ?? orgs[0] ?? null;
  // Multi-scope W1: runListVisibility is a token array; the scope-reason banner
  // reads the first token (W3 renders the multi-scope summary).
  const visibility = effectivePolicy.runListVisibility[0];
  const teamIdInVisibility = typeof visibility === "string" && visibility.startsWith("team:")
    ? visibility.slice("team:".length)
    : null;
  const teamForReason = teamIdInVisibility
    ? activeOrgForReason?.teams.find((t) => t.id === teamIdInVisibility) ?? null
    : null;
  const scopeReason = isOwnerView
    ? null
    : buildScopeReason(visibility, {
        orgName: activeOrgForReason?.name,
        teamName: teamForReason?.name,
      });

  // cinatra#2487: the strip is part of the constant frame, so /permissions must
  // resolve the Trigger tab with the SAME predicate the other routes use —
  // previously it passed nothing, so switching Setup → Permissions dropped the
  // Trigger tab and shifted the strip and the etched rule's start point.
  const permissionsTrigger = await readRunTriggerByRunId(run.id);

  return (
    <Main className="min-h-screen">
      <AgentPageLayout
        agentId={agentId}
        instanceId={instanceId}
        activeTab="permissions"
        scopeBase={scopeBase ?? null}
        scopeCrumbEntries={
          launchScope
            ? scopeSurfaceCrumbEntries(launchScope, "agents", scopeTitle)
            : undefined
        }
        ownerLabel={personalOwnerLabel(run.launchScopeAnchor)}
        templateName={template.name}
        initialRunName={run.title ?? ""}
        runId={run.id}
        isPublished={template.status === "published"}
        showTriggerTab={shouldShowPersistentTab(permissionsTrigger)}
        extensionIdentifier={extensionHeaderLink?.extensionIdentifier}
        extensionHref={extensionHeaderLink?.extensionHref}
      >
        {scopeReason && (
          <p className="text-xs text-muted-foreground">
            {scopeReason}
          </p>
        )}
        {/*
          Declared body role (Application Design — Agents §III, row
          "Permissions — the access / ownership controls"): "Narrow where the
          controls are authored as one column; FRAME WIDTH where the panel
          presents rows with per-row controls." PermissionsForm's Ownership
          section is exactly the latter — a <ul> of owner/co-owner rows each
          carrying its own remove control (permissions-form.tsx) — so this panel
          takes the frame width, which is also what it renders at today.
        */}
        <AgentPanelBody role="frame">
        <ExtensionPermissionsClient
          kind="agent_run"
          resourceId={run.id}
          canEdit={canEdit}
          initialPolicy={effectivePolicy}
          owner={runOwner}
          coOwners={coOwners}
          availableScopes={availableScopes}
          allowedScopes={runScopeAllowedScopes}
          currentUserId={actorUserId}
          allowSharing={canEdit ? true : effectivePolicy.allowRunSharing}
          removeOwner={async () => {
            "use server";
            return removeRunOwner(run.id);
          }}
        />
        </AgentPanelBody>
      </AgentPageLayout>
    </Main>
  );
}

export async function DataScreen({ agentId, instanceId, scopeBase }: ScreenProps) {
  const agentPath = agentId.includes("/")
    ? agentId.split("/").map(encodeURIComponent).join("/")
    : encodeURIComponent(agentId);
  // Stays INSIDE the scope it was reached from (cinatra#2809): a retired
  // sub-route that walked the reader out to the global route would be a
  // silent scope change dressed up as a redirect.
  redirect(
    buildAgentInstancePath(agentPath, encodeURIComponent(instanceId), {
      scopeBase: scopeBase ?? null,
    }),
  );
}

/**
 * HOW A RUN SURFACE ANSWERS A REFUSED READER (cinatra#2934; the refusal answer
 * of cinatra#3697 stands).
 *
 * Every authorization refusal is answered with the flat not-found, exactly as
 * the scoped run pages answer it: a run stays under its scope, and a reader the
 * access door refuses learns nothing of it — not even that it exists. The
 * earlier reading of this mapping, which drew the not-authorized panel for a
 * 403 refusal, is superseded by cinatra#3697.
 *
 * Anything that is not an authorization refusal is handed back to be rethrown: a
 * store that fell over is not a permission answer and must not be drawn as one.
 */
export function runScreenAccessAnswer(
  err: unknown,
): "not-found" | "not-authorized" | "rethrow" {
  if (!(err instanceof AuthzError)) return "rethrow";
  return "not-found";
}

export async function TriggerScreen({
  agentId,
  instanceId,
  scopeBase,
  launchScope,
  scopeTitle,
}: ScreenProps) {
  const session = await getAuthSession();
  // Admin override for cross-screen consistency.
  // Hoisted ahead of the ownership check for the releaseTriggerNow
  // defense-in-depth check.
  const isAdmin = isPlatformAdmin(session);
  const template = await readAgentTemplateBySlug(agentId, await resolveTemplateVisibilityActor(session));
  if (!template) notFound();
  const extensionHeaderLink = buildExtensionHeaderLink(
    template.packageName,
    isPlatformAdmin(await getAuthSession().catch(() => null)),
  );

  // Pass actor + roles so readAgentRunById
  // enforces effectivePolicy (runDataVisibility). The manual co-owner gate
  // is replaced by enforceRunAccess("read") inside readAgentRunById.
  const { actor: triggerActor, roles: triggerRoles } = await runReaderFromSession(session);
  let run: Awaited<ReturnType<typeof readAgentRunById>> = null;
  if (instanceId !== "new") {
    try {
      run = await readAgentRunById(instanceId, triggerActor, triggerRoles);
      if (!run) notFound();
    } catch (err) {
      const answer = runScreenAccessAnswer(err);
      if (answer === "not-found") notFound();
      if (answer === "not-authorized")
        return (
          <RunNotAuthorizedPanel surface="Schedule" conformanceId="run-not-authorized" />
        );
      throw err;
    }
    // ONE CANONICAL HOME (cinatra#3693), after the access door above.
    const scheduleHome = subRouteHomeRedirect({
      agentId,
      instanceId,
      scopeBase,
      launchScopeAnchor: run.launchScopeAnchor,
      subPath: "trigger",
    });
    if (scheduleHome) redirect(scheduleHome);
  }

  // cinatra#2933 — the window's own access answer for this run. `true` with no
  // run: there is nothing to ask, and the screen keeps the box it has today.
  const canRespondInWindow = run ? await canRespondInRunWindow(run.id) : true;

  const inputSchema = (template.inputSchema ?? {}) as {
    properties?: Record<string, { title?: string } & Record<string, unknown>>;
    required?: string[];
  };
  const required = inputSchema.required ?? [];
  const properties = inputSchema.properties ?? {};

  const inputParams = (run?.inputParams ?? {}) as Record<string, unknown>;
  const setupComplete = required.every((f) =>
    Object.prototype.hasOwnProperty.call(inputParams, f),
  );

  // Server-side compute of the duration estimate so the
  // client component renders the banner deterministically. The estimator
  // returns null for start-only/dynamic agents or when LLM analysis fails;
  // the client falls back to the "unavailable" copy in that case.
  const compiledOas: { triggerMode?: "full" | "start-only" } = {
    triggerMode: template.triggerMode ?? undefined,
  };
  const skillMd = (template.taskSpec ?? "") as string;
  const durationEstimate = await estimateRunDuration({
    template: { id: template.id },
    compiledOas,
    skillMd,
  });

  // Visibility rule:
  //   - row exists AND triggerType IN ('scheduled','recurring') → the schedule
  //     surface, which IS the schedule form (cinatra#3004)
  //   - otherwise → first-step form
  const trigger = run ? await readRunTriggerByRunId(run.id) : null;
  const showPersistentTab = shouldShowPersistentTab(trigger);
  // THE SURFACE IS THE FORM (cinatra#3004). The schedule this run carries is
  // drawn by the one renderer every other surface uses, addressed by the RUN —
  // the same ref the run detail's schedule step is opened on, so the two read
  // one schedule and cannot disagree about its state. A run that cannot mint a
  // ref falls back to the first-step form below, exactly as a run with no
  // schedule does.
  const scheduleTabSurface =
    runScheduleAdapterFor({ screen: "schedule_tab", trigger }) === "schedule_tab";
  const scheduleTabRef =
    run && scheduleTabSurface ? encodeScheduleRunRef({ runId: run.id }) : null;
  // A fired one-off cannot be changed (cinatra#2980, plan (A) §7.2 item 4), so
  // the standalone form below is drawn as a reading rather than as a control,
  // and the notice above it says which of the two facts hold.
  const scheduleFrozen = shouldFreezeFiredOneOffSchedule(trigger);
  const finishedNotice = finishedRunNoticeCopy({
    finished: run ? shouldShowFinishedRunNotice(trigger, run.status) : false,
    frozen: scheduleFrozen,
  });

  // Server-rendered admin role flag is hoisted to the top of TriggerScreen
  // so the ownership check can apply the admin override. Same comma-split
  // parser as `isPlatformAdmin`.
  // Defense-in-depth alongside the releaseTriggerNow server-action role
  // check.

  // NO SERVER-RENDERED SCHEDULE SUMMARY, AND NO HELD-STEPS TREE (cinatra#3004).
  // The retired drawing needed both: a cron sentence for its "Trigger
  // configuration" rows and the template's gated steps for its tree. The form
  // draws the schedule in its own option rows, read back from the installed row
  // by the resolver, so neither is computed here any more.

  // ── WHAT HAS THIS RUN GOT TO SHOW FOR THESE STEPS? (cinatra#2970) ───────
  //
  // The rail says which steps a person can open, so it must READ that off the
  // run — and the reading has to be the one the rest of the product already
  // makes, or the same run says two different things on two screens.
  //
  // WHAT WENT WRONG, PHOTOGRAPHED (cells C10 and C11 of the #2939 proof set).
  // Both rows were answered WITHOUT reading the run:
  //
  //   • the skills row closed on the pre-execution STATUS SET, which is the
  //     opposite of the question it was asked. A recommendation hold parks its
  //     run at `pending_input` — so the row was CLOSED exactly when the card had
  //     something to draw, and OPEN exactly when it had nothing. Two presses
  //     from the scheduler reached an empty run detail.
  //   • the review row was composed with no surface at all, unconditionally, so
  //     `isRunSurfaceStepSelectable` closed it for every run there has ever
  //     been. The review step could not be opened on this screen.
  //
  // BOTH ARE THE RUN'S OWN ROWS NOW, through the readers that already own those
  // questions — no third derivation, and nothing inferred from a status.
  //
  // THE SKILLS STEP: `recommendationRailEntry` (cinatra#2790), the same
  // predicate the run page's rail asks. A run with a LIVE hold opens the card; a
  // run whose hold was DECIDED opens the settled reading the same one renderer
  // draws ("a resolved gate stays on the rail as read-only history — its entry
  // keeps its place and records how it was settled"); a run that never held has
  // no entry, and its row is closed and muted.
  //
  // READING THE PARK IS THE RAIL'S, NOT THE CARD'S. cinatra#2573 makes the card
  // the one authority on the INTERACTION, and nothing here draws or decides it:
  // this asks only whether the run ever held, which is what decides that the row
  // exists at all. That is exactly the read the run page's own rail makes
  // (`recommendation-rail-entry.ts`), and it is a plain run-scoped read behind
  // the access door `readAgentRunById` cleared above.
  const recommendationPark = run ? await readRecommendationParkForRun(run.id) : null;
  const recommendationEntry = recommendationRailEntry({
    hasPark: recommendationPark !== null,
    held: recommendationPark?.status === "parked",
  });
  // AND CAN IT BE OPENED? A terminal park is not the same as a DECIDED one: the
  // TTL sweeper's fail-closed `policy_unresolved` leaves a park behind that
  // nobody answered, and the card draws nothing for it. This page has no run
  // detail to fall back to, so such a row is closed and muted rather than
  // openable over an empty column.
  const recommendationStepOpens = recommendationRailStepOpens({
    entry: recommendationEntry,
    parkStatus: recommendationPark?.status,
    // AND A DECISION THAT RACED THE SWEEPER IS STILL A DECISION (cinatra#3047,
    // convergence). `policy_unresolved` with evidence on file is a run the card
    // draws a settled row for; the status alone would close this step over it.
    // One definition of "decided", asked here rather than restated.
    decided: run
      ? recommendationDecidedForRun({ runId: run.id, parkStatus: recommendationPark?.status })
      : false,
  });
  // AND HOW DOES THE ROW READ once the question has been answered
  // (cinatra#2975)? The ratified drawing: "A resolved gate stays on the rail as
  // read-only history — its entry keeps its place and records how it was
  // settled." The run page's own recommendation row has drawn that since
  // cinatra#2790 — the completed circle in place of the numeral — and this
  // page's rows did not, so a run came back from its own Confirm still numbered.
  //
  // A TERMINAL PARK IS NOT A DECIDED ONE, here for the reason it is not above:
  // `policy_unresolved` reads as `settled` for the ENTRY — the row keeps its
  // place — and nobody answered it, so there is nothing for a completed circle
  // to record. That is the same read `recommendationRailStepOpens` just made
  // (for a settled entry it IS `status === "released"`), so it is asked once
  // rather than derived a second time from the park.
  const recommendationSettled =
    recommendationEntry === "settled" && recommendationStepOpens;
  //
  // THE REVIEW STEP: `readRunReviewSlot` (cinatra#2997), the same reader the run
  // page's panel asks, and `runReviewStepReading` for the step from its two
  // facts to the three readings. A run reaches this screen with a review on file
  // more often than it looks — a finished immediate run being given a recurring
  // schedule is exactly that — and a run parked on its own review gate is
  // another.
  const runReviewSlot = run ? await readRunReviewSlot(run.id) : null;
  const reviewStepReading = runReviewStepReading(runReviewSlot);
  // AND WAS THAT GATE ANSWERED? The rail's history reading again — plan (A) §4.2
  // keeps a decided review "on the run's audit trail and on the rail as
  // read-only history". The slot names WHICH gate is the run's; the gate's own
  // row says whether it was answered, which is the same shape the recommendation
  // row above reads its park's status in. Read only where the slot named a gate,
  // and behind the same access door `readAgentRunById` already cleared: it is a
  // plain run-scoped read, and only the row's status is taken from it — the
  // decision's evidence belongs to the card (cinatra#2573).
  //
  // AND ONLY THE BRANCH THAT DRAWS THE RAIL PAYS FOR IT — the same discipline
  // `triggerStepDurationEstimate` follows on the run page (cinatra#2952), where
  // a computation is made on the branch that draws it and nowhere else. Since
  // cinatra#3004 that branch is EVERY run on this route: arming a schedule no
  // longer hands the screen to a second drawing of the same facts, it fills
  // this rail's schedule step, so the only screen here with no rail at all is
  // `/trigger` reached with `new` — which has no run to read a row off in the
  // first place, and the `run` guard already answers that.
  const reviewGate =
    run && runReviewSlot?.reviewTaskId
      ? await readReviewGate(run.id, runReviewSlot.reviewTaskId)
      : null;
  const reviewStepSettled = runReviewStepSettled({
    reading: reviewStepReading,
    gateStatus: reviewGate?.status,
  });

  // ── THE SCHEDULE STEP'S OWN SURFACE (cinatra#2970, cinatra#3004) ─────────
  //
  // TWO READINGS OF ONE STEP, and which one it draws is decided by the schedule
  // the run actually carries:
  //
  //   • NO SCHEDULE YET — the scheduling form exactly as it is today, in its
  //     first-shown state, with the same Continue that arms the trigger. Not
  //     one prop of it changes here; what changes is only WHERE it is drawn —
  //     one step of the run surface below, opened in the run detail beside the
  //     rail, instead of standing alone in the middle of a single-column page.
  //
  //   • A SCHEDULE ON FILE — that schedule, drawn by the one renderer every
  //     other surface uses (cinatra#3004): "The schedule surface on the agent's
  //     page shows the schedule form itself in its respective state — never a
  //     'Trigger configuration' card — the same form as in the chat and on the
  //     run page."
  //
  // AND THE PRESS THAT ARMS ONE STAYS IN THIS STEP (cinatra#3004). Continue on
  // a scheduled or recurring kind navigates nowhere — it re-renders this route
  // — so the run comes straight back to this step with its armed schedule in
  // it. What happened before was that the whole screen was handed to a second
  // drawing of the same facts, and the rail the reader pressed from went with
  // it.
  //
  // Both readings keep the declared body role: a single column of form controls
  // is Narrow (Application Design — Agents §III), and Narrow is an inset that
  // sits inside whatever frame holds it.
  const scheduleFormSurface = (
    <AgentPanelBody role="narrow">
      {/*
        CONTEXT ABOVE THE FORM (cinatra#2482), and since cinatra#2980 the
        truth about what the form can still do.

        The reported repro ends on this screen with no idea that the run is
        over, so the state has to be said out loud. The earlier cut said it
        and then promised a route it also kept open — "you can still give it
        a recurring schedule below" — on a run whose own one-off schedule had
        already fired. Plan (A) §7.2 item 4: "once a one-off has fired it
        cannot be changed". `setRunTriggerForActor` refuses it, so the screen
        stops offering it: the copy names the action that works instead, and
        the form is mounted as a reading.
      */}
      {finishedNotice ? (
        <div
          className="soft-panel rounded-2xl mb-4 flex flex-col items-start gap-2 p-4"
          data-run-finished-notice=""
        >
          <h2 className="text-sm font-semibold text-foreground">
            {finishedNotice.heading}
          </h2>
          <p className="text-sm text-muted-foreground">{finishedNotice.body}</p>
          <Link
            href={buildAgentInstancePath(agentId, encodeURIComponent(instanceId), {
              scopeBase: scopeBase ?? null,
            })}
            className="text-sm font-medium text-primary underline-offset-4 hover:underline"
            data-action="open-finished-run"
          >
            View this run
          </Link>
        </div>
      ) : null}
      {/*
        THE SAME FORM, AS A READING (cinatra#2980).
        design@c73c68f5e39e `specs/app-components.html` § "Standard
        scheduling step", the "Configured schedule step" reading: "Once a
        *Run right after setup* or *Schedule for later* schedule has fired it
        cannot be changed any more: the form stays as a **read-only** reading
        with no controls at all." The form is not hidden — it is the reading
        of the schedule this run had — and it carries nothing to press.

        AND IT NEVER OFFERS TO ARM A SCHEDULE THIS RUN ALREADY HAS
        (cinatra#3004). This reading is also where a run whose schedule could
        not mint a card ref lands. That run HAS a schedule — the step's other
        reading would have drawn it — so the first-step form is drawn as a
        reading here too. Offering Continue would let a person replace a
        schedule they cannot currently see. That schedule is not the time that
        was stated at the start, so the form gets the stated time only while the
        run has none (cinatra#7454).
      */}
      <TriggerScreenClient
        statedSchedule={trigger === null ? (run?.statedSchedule ?? null) : null}
        agentId={agentId}
        instanceId={instanceId}
        templateId={template.id}
        isAdmin={isAdmin}
        runId={run?.id ?? null}
        canRespondInWindow={canRespondInWindow}
        inputParams={inputParams}
        requiredFields={required}
        properties={properties}
        setupComplete={setupComplete}
        durationEstimate={durationEstimate}
        declaredStepCount={template.approvalPolicy?.steps?.length ?? 0}
        readOnly={scheduleFrozen || scheduleTabSurface}
        scopeBase={scopeBase ?? null}
      />
    </AgentPanelBody>
  );

  // THE SCHEDULE THIS RUN CARRIES, in the state it is in (cinatra#3004). The
  // one renderer, addressed by the RUN — the same ref the run detail's schedule
  // step is opened on, so the two surfaces read one schedule and cannot
  // disagree about its state. `runScheduleAdapterFor` above is what picked it,
  // and it picks exactly one adapter per screen: this step is the schedule tab's
  // adapter, and the run detail's rail step is the other.
  const scheduleStepSurface = scheduleTabRef ? (
    <AgentPanelBody role="narrow">
      <RunScheduleTab
        cardRef={scheduleTabRef}
        promptWindowTemplateId={template.id}
        // cinatra#2933 (lifecycle-b W5b) -- this step's window is one of the
        // five, so it is the RUN's conversation and it is gated on the run's
        // own access, exactly like the other four. The schedule's own state
        // still decides whether there is a form to edit at all: the composer
        // is withdrawn once the schedule is over (cinatra#3004), which this
        // component measures off the card and is unchanged.
        //
        // Read optionally rather than asserted: `scheduleTabRef` is minted
        // only for a run, so this reading always has one, but that is a fact
        // about the ref's derivation that the compiler cannot see -- and the
        // window's own rule for a host with no run is already "no run, nothing
        // to hold a conversation about".
        runId={run?.id ?? null}
        canRespondInWindow={canRespondInWindow}
      />
    </AgentPanelBody>
  ) : (
    scheduleFormSurface
  );

  // ── THE REVIEW STEP'S OWN SURFACE (cinatra#2970; plan (A) §4.2) ──────────
  //
  // The maintainer's words for this slot, which the run page's panel already
  // draws and which this step now draws the same way: the card is "a temporary
  // placeholder for the review screen" while the agent works, and "once the
  // agent is done and the output generated" it "is being automatically replaced
  // with the 'Review requested' screen".
  //
  // ONE BOX, TWO READINGS, and the box says which it is drawing
  // (`data-run-review-slot`) — the swap is the ruled property, so a proof has to
  // be able to see the placeholder go and the review screen arrive in the same
  // slot. The card is the SHIPPED `ReviewGateCard`, addressed by a server-minted
  // ref over (runId, reviewTaskId) exactly as the run page's own seed is, and it
  // re-authorizes itself against that ref.
  //
  // WHAT THIS DOES NOT CLOSE, said rather than left to be found: the card draws
  // nothing at all for a reader its own resolve refuses, so the slot box can be
  // drawn around nothing. The box is still there — the column is never blank —
  // and closing the gap needs the card's resolved state, which belongs to the
  // card. It is the same residual the run page's panel carries.
  const reviewStepSurface = (() => {
    if (!run || reviewStepReading === "none") return null;
    // The gate's ref is minted HERE, from the run and the gate the slot named —
    // never taken from a client, and never invented for a run that has no gate.
    const gateRef = runReviewSlot?.reviewTaskId
      ? encodeLifecycleGateRef({
          runId: run.id,
          reviewTaskId: runReviewSlot.reviewTaskId,
        })
      : null;
    return (
      <section
        className="rounded-card border border-line bg-surface-strong px-6 py-5 flex flex-col gap-4"
        data-run-review-slot={gateRef ? "review" : "working"}
      >
        {gateRef ? (
          <LifecycleCardSurfaceProvider host="run_card">
            <ReviewGateCard
              view={{
                viewType: "artifact_review_gate",
                schemaVersion: LIFECYCLE_VIEW_SCHEMA_VERSION,
                ref: gateRef,
              }}
              // §VI — the gate's conversational prompt window keeps its exchange
              // with the RUN (cinatra#3141 item 1), so the mount that names the
              // gate names the run it opened on too.
              runId={run.id}
            />
          </LifecycleCardSurfaceProvider>
        ) : (
          <ReviewGatePlaceholder />
        )}
      </section>
    );
  })();

  // ── THE SETUP RUN PAGE'S STEP RAIL (cinatra#2970, epic #2784) ────────────
  //
  // The setup run page shows the series of steps that set the run up — the
  // scheduler among them, and the skills recommendation and the review beside
  // it (cinatra#2970). The ratified drawing
  // `design-run-surface-rail-and-gate.png` draws EVERY run-page state as the
  // same two-column frame — "a step rail down the left names the run's ordered
  // steps, and the run detail on the right shows the selected step" — and the
  // setup flow was the one run-page screen that drew a single centred column
  // instead.
  //
  // THE THREE STEPS ARE THE SETUP FLOW'S OWN, and no fourth is invented: the
  // skills recommendation (plan (A) §6), the schedule (§7) and the review (§4).
  // Each keeps EXACTLY the surface it has today — the scheduling form, and the
  // one shipped renderer of the recommendation card. A step the run has not
  // reached draws nothing: the plan draws no "not reached yet" screen, so none
  // is invented for it, and the run detail simply has nothing in it until the
  // step is reached.
  //
  // AND NO RUN PROGRESS IS DRAWN BESIDE ANY OF THEM. This page is served for a
  // run that has not executed, so there is no progress to show — plan (A) §7.2
  // step 5 for the schedule step, §6.2 for the recommendation step.
  // The steps THEMSELVES, before their rows: the row a step gets depends on
  // whether it can be opened, and that is the frame's own predicate rather than
  // a second rule written here (`setup-run-surface-steps.tsx`).
  const setupSteps: SetupRailStep[] = run
    ? [
        // THE SKILLS QUESTION IS THE RAIL'S FIRST ENTRY (cinatra#3047, the
        // standing review point). The ratified drawing at the capture
        // contract's pin puts it at "the top entry on the step rail, ahead of
        // the work steps it would authorize" (plan (A) 6.2), and acceptance 2
        // of the issue states it in one line: "the recommendation entry stays
        // first on the rail". The run page's rail and the review page's
        // composition already build the series that way; this screen listed the
        // schedule first, so one series read two ways in one product and the
        // re-shoot photographed "1 Schedule / Skills / 2 Review" here. The
        // NUMERALS follow on their own: the entry draws its own glyph and takes
        // none, so the schedule stays "1" and the review stays "2".
        {
          key: "recommendation",
          // HAS THIS RUN GOT A RECOMMENDATION AT ALL? A live hold opens the
          // card, a decided one opens the settled reading the same renderer
          // draws, and a run that never held has nothing for this step — so its
          // row is closed and muted rather than opening an empty column.
          reached: recommendationStepOpens,
          // AND ONCE IT IS ANSWERED the row is the rail's read-only history row:
          // the completed circle in place of the numeral, the title
          // unhighlighted. The row keeps its place either way.
          settled: recommendationSettled,
          // The ONE renderer of this interaction (cinatra#2573), on the host
          // this screen declares. It is handed over only where the run has a
          // recommendation the card will actually draw: an element of a card
          // that resolves to nothing is still an element, so a rail handed one
          // unconditionally cannot tell that the column will come up blank —
          // which is what shipped.
          surface: !recommendationStepOpens ? null : (
              <LifecycleCardSurfaceProvider host="run_card">
                <RecommendationHoldCard
                  runId={run.id}
                  agentPackageName={template.packageName ?? ""}
                  wireRef={null}
                />
              </LifecycleCardSurfaceProvider>
            ),
        },
        {
          key: "schedule",
          // AND NO SETTLED READING FOR THIS ONE (cinatra#2975), which is a
          // finding rather than an omission. The drawing's history row is a
          // resolved GATE's, and a schedule is not a gate: plan (A) §7.2 step 5
          // opens this step "to see the configuration or change it", and draws
          // the line itself — "a trigger decides *when* the agent runs, and a
          // review card exists only after the agent has run". Nor is a fired
          // schedule finished: §7.2 keeps a recurring one editable after it
          // fires, and puts the fired one-off's read-only reading in the FORM —
          // "the form stays as a read-only reading with no controls at all",
          // which the step's own surface above already draws. The run page's
          // schedule row draws no settled reading either, and inventing one here
          // would make the same step read two ways on two screens.
          surface: scheduleStepSurface,
        },
        {
          key: "review",
          // The run's own review slot, read by the same reader the run page's
          // panel reads it with. A run with nothing to review has nothing for
          // this step, and its row is closed and muted — the plan draws no "no
          // review yet" screen and none is invented here.
          reached: reviewStepReading !== "none",
          // A DECIDED gate is history on the rail the same way, and what its row
          // opens is unchanged: the card draws its own settled reading from its
          // own state ladder.
          settled: reviewStepSettled,
          surface: reviewStepSurface,
        },
      ]
    : [];

  // AND THEIR ROWS. The shared run-surface row (cinatra#2970): the numeral, the
  // word, and the closed treatment for a step that has nothing to open. The
  // schedule and recommendation steps on the RUN page draw their own rows
  // instead, because those carry anchors of their own; these three carry none.
  //
  // ── THE RUN'S ANSWERED INPUT STEPS, KEPT ON THE RAIL (cinatra#3068 fix leg 2)
  //
  // The run's FIRST step is the agent's own input form, and this screen is
  // where a run arrives once that form has been answered. The ratified drawing:
  // "A resolved gate stays on the rail as read-only history -- its entry keeps
  // its place and records how it was settled ... so the rail is the run's whole
  // lifecycle at a glance, not just its live tip." It did not keep its place:
  // the answered entry left the rail and the schedule renumbered to 1, so the
  // step the person had just taken was drawn nowhere at all. It stays now,
  // settled, opening its own read-only reading, and the three steps below it
  // renumber around however many stand above them.
  //
  // THE RESOLVED SCHEMA, the same one the run page reads and the setup loop
  // walks: a stored schema that is empty names no step for exactly the agents
  // whose form the loop still asks.
  const triggerInputSchema = await resolveTemplateInputSchema(template);
  const runInputSteps = run
    ? buildRunInputSteps({
        required: triggerInputSchema.required,
        properties: triggerInputSchema.properties,
        inputParams,
        // This screen is never the input moment -- a run reaches it by having
        // answered -- so no form is open here and every answered one is history.
        atInputMoment: false,
      })
    : [];
  const inputRailSteps: RunSurfaceRailStep[] = runCarriesInputSteps(
    runInputSteps,
    false,
  )
    ? buildRunInputRailSteps(runInputSteps, null)
    : [];
  // AND NO SKILLS ENTRY THE RUN HAS ALREADY GONE PAST (cinatra#3221 item 3, fix
  // leg 8). This screen composes its rail from the setup steps themselves, so
  // leg 7's rule -- written for the run page's forecast rows -- never reached
  // it: the fourth proof round measured the unreached Skills entry drawn ABOVE
  // the elected Schedule step here, on the very route the schedule is elected
  // on. One rule, asked wherever the rows are assembled.
  const setupStepsOnTheRail: SetupRailStep[] =
    railStepsWithoutAnUnreachedSkillsEntry(setupSteps);
  const setupRailSteps: RunSurfaceRailStep[] = buildSetupRailSteps(setupStepsOnTheRail, inputRailSteps.length);
  // The same one order as the run page, so the settled Setup entry stands below Skills and Schedule (cinatra#3663).
  const railSteps: RunSurfaceRailStep[] = orderRunRailSteps([...inputRailSteps, ...setupRailSteps]);

  return (
    <Main className="min-h-screen">
      <AgentPageLayout
        agentId={agentId}
        instanceId={instanceId}
        activeTab={scheduleRouteActiveTab({ persistentScheduleTab: showPersistentTab })}
        scopeBase={scopeBase ?? null}
        scopeCrumbEntries={
          launchScope
            ? scopeSurfaceCrumbEntries(launchScope, "agents", scopeTitle)
            : undefined
        }
        ownerLabel={run ? personalOwnerLabel(run.launchScopeAnchor) : null}
        templateName={template.name}
        initialRunName={run?.title ?? ""}
        runId={run?.id ?? null}
        isPublished={template.status === "published"}
        // cinatra#2487: the SAME predicate as the other routes (was `!!run`,
        // which put a Trigger tab in the strip on /trigger that /setup and
        // /permissions did not show for the same run — a strip that changed
        // between tabs, i.e. the defect this issue exists to remove).
        //
        // Consequence, deliberate: while a run is in the TRANSIENT first-step
        // trigger form (no persistent scheduled/recurring trigger row yet) the
        // strip carries no Trigger tab, so no tab renders selected. That form is
        // a step in the run-start flow rather than a persistent tab, and the
        // documented product rule for the tab is unchanged: it appears only for
        // a scheduled/recurring trigger. The frame says so now too: see
        // `scheduleRouteActiveTab` above, which stops this route naming a tab
        // the strip does not carry.
        showTriggerTab={showPersistentTab}
        extensionIdentifier={extensionHeaderLink?.extensionIdentifier}
        extensionHref={extensionHeaderLink?.extensionHref}
      >
        {/*
          Declared body role (Application Design — Agents §III, row "Trigger —
          the schedule form"): "A single-column schedule / control stack. Narrow
          is §VII's stated home for exactly this shape." Both readings of the
          schedule step — the first-step schedule form and the schedule this run
          already carries — are that shape, so both declare Narrow. Narrow is an
          inset: it sits flush-left INSIDE the frame and never resizes the frame,
          which is what lets either of them stand in the two-column frame below.
        */}
        {run ? (
          /* THE SETUP RUN PAGE, AS THE TWO-COLUMN RUN SURFACE (cinatra#2970) —
             AND IT STAYS THE SCREEN ONCE A SCHEDULE IS ARMED (cinatra#3004).
             The steps on the left, the selected step's surface on the right —
             the same frame every other run-page state draws, and the same
             column anchors the capture recorder measures on them.

             THE SCHEDULE IS A READING INSIDE THE SCHEDULE STEP, never a screen
             of its own: the retired drawing took the whole page — a summary of
             the configuration, a tree of held steps, and a Cancel that DELETED
             the trigger row, which took the run's own ending with it since every
             refusal the service makes reads that row. What the step draws now is
             the schedule form in the state the run's schedule is in, whose
             ending is **Cancel schedule** — it stops the schedule and leaves the
             record standing. So the reader who presses Continue here comes back
             to this rail with the armed form in the step they pressed, and the
             tab strip's Schedule row keeps naming the surface they are on.

             The surface takes the FRAME width because it is a two-column frame,
             not a form; the schedule step inside it declares Narrow for itself. */
          <AgentPanelBody role="frame">
            {/* THE RUN PAGE'S CHROME OWNS THE ONE PROMPT WINDOW (cinatra#3487). */}
            <RunPageChrome>
              <div
                className="flex items-start gap-6 max-[620px]:flex-col max-[620px]:items-stretch"
                data-run-detail-contract=""
                data-conformance-id="run-surface"
              >
                <RunSurfaceRail steps={railSteps} initialSelection="schedule" />
              </div>
            </RunPageChrome>
          </AgentPanelBody>
        ) : (
          /* No run to name steps for (`/trigger` reached with `new`): the form
             stands alone, and the page's chrome still owns its one prompt
             window (cinatra#3487): the schedule screen lends its window to the
             nearest chrome, so without one here the pre-run window that fills
             this form from a sentence would not be drawn at all. */
          <RunPageChrome>{scheduleFormSurface}</RunPageChrome>
        )}
      </AgentPageLayout>
    </Main>
  );
}
