"use client";

/**
 * OrchestratorStepperPanel.
 *
 * Three-state client component for local-orchestrator Run tabs:
 *   1. Executing — SpinnerCard with Pause button
 *   2. Review ready — HitlApprovalCard with Approve + Reject
 *   3. Cancelled — CancelledCard with Resume + Start fresh
 *
 * State evaluation order (Pitfall 8 — prevent stale interrupt leaking into
 * Cancelled state): stopped > pending_approval > running. DO NOT reorder.
 *
 * Active-step derivation (Pitfalls 1 + 2):
 *   - highestStepNumberRef tracks the max stepNumber seen so the spinner after
 *     approve doesn't regress to Setup.
 *   - status=pending_approval + stepNumber=N → activeStep = N + 1 (approvalPolicy
 *     step N ⇒ UI step N+1 because UI step 1 is always Setup).
 *   - status=running → activeStep = (highestStepNumberRef + 0) + 2 (highest seen +
 *     1 for Setup-shift + 1 for advancing past the approved step).
 *
 * No message thread is rendered in this panel.
 */

import {
  useCallback,
  useEffect,
  useInsertionEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  useTransition,
  type ComponentType,
  type ReactElement,
  type ReactNode,
} from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { toast } from "@/lib/cinatra-toast";
import { buildAgentWorkspacePath } from "@/lib/agent-url";
import { ArrowRight, Check, Info, Loader2, OctagonXIcon, Pause, X } from "lucide-react";

import {
  Stepper,
  StepperIndicator,
  StepperItem,
  StepperNav,
  StepperSeparator,
  StepperTitle,
  StepperTrigger,
} from "@/components/reui/stepper";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { StatusPill } from "@/components/ui/status-pill";
import {
  Tooltip,
  TooltipContent,
  TooltipProvider,
  TooltipTrigger,
} from "@/components/ui/tooltip";
import { Button } from "@/components/ui/button";
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from "@/components/ui/card";
import { Separator } from "@/components/ui/separator";
import { LoadingSpinner } from "@cinatra-ai/sdk-ui";

import { classifyMidRunHitl, hasMidRunOutputBinding } from "./orchestrator-mid-run-hitl";
import { useRuntimeFieldRendererBindings } from "./use-runtime-field-renderer-bindings";
import { RunWindowWithheldContext, useRunWindowScreen } from "./run-window-screen-context";
import { useRunWindowConversation } from "./use-run-window-conversation";
import { followRunAfterItsEnd, useAgUiRunStream } from "./use-ag-ui-run-stream";
import {
  cancelOrchestratorAction,
  canResumeStoppedOrchestratorAction,
  resumeStoppedOrchestratorAction,
} from "./orchestrator-actions";
import { startDevChildPreviewRun, buildSubmissionMapByStepIndex, type SubmissionMapEntry, type SubmissionMapEntries } from "./run-actions";
import { RunCompletionCard } from "./run-completion-affordances";
import {
  LifecycleCardSurfaceProvider,
  defaultRunReviewSlotReader,
  markedReviewGateCard,
  runCardOwnsLifecycleCopy,
  useLifecycleCardAuth,
  useLifecycleCardHost,
  useRunReviewSlot,
  useRunReviewRailRefresh,
  type RunReviewSlot,
} from "./lifecycle-card-runtime";
// The publish card (cinatra#4150), mounted by the same rule as the agentic panel: one read decides the card and the
// stage card's stand-down.
import {
  PublishDecisionCard,
  publishDecisionIsSettled,
  publishGateIsOpen,
  usePublishDecisionCardRead,
  usePublishDecisionDecide,
} from "./publish-decision-card-view";
// The review screen's PLACEHOLDER (cinatra#2997) — the same one the agentic
// panel draws, so a run's terminal card reads the same on both panels.
// The gate-level BLOCKED state (cinatra#3219) and the review screen's
// PLACEHOLDER — both are the review surface's own states, drawn from the one
// shipped component so this panel restates neither markup nor copy;
// shortRunReference names the run in the muted-stream resolve (cinatra#3007).
import { ReviewGateBlocked, ReviewGatePlaceholder, shortRunReference } from "./review-gate-states";
import { RecommendationHoldCard } from "./run-recommendation-chip-row";
import {
  ReviewGateCard,
  LIFECYCLE_VIEW_SCHEMA_VERSION,
} from "./review-gate-card";
import { ensureOrCheckRunNameAction } from "./run-name-actions";
import { approveReviewTask, readListAgain } from "./hitl-actions";
// cinatra#6267: the one mount of a paused step's A2UI choice surface.
import { DecidedGateSurface, GateSurfaceMount, selectGateSurface, type GateSurfaceSend } from "./agent-hitl-screen-card";
import { a2uiGateSurfaceId, readA2UiFrame } from "@cinatra-ai/agent-ui-protocol";
import { translateFormStepToA2Ui } from "@cinatra-ai/agent-ui-protocol/choice-translator";
import { GateBoxContext, GateContinueHoldContext, readGateBox, SchemaOnlyFloorRenderer, useGateBoxSlot } from "./schema-field-renderer";
// Wrap the legacy `userResponse` text with the WayFlow `user_envelope`
// shape when paperclip attachments are pending. Refs persist attachments
// captured at Suggest time; consumed at gate Continue.
import { applyAttachmentEnvelope } from "./attachment-envelope-payload";
// Shared gate-submit payload builders (cinatra#853) — gate classification,
// the setup-loop primitive wrap, the renderer approvalNote lifts, and the
// #817 context-selector envelope synthesis are shared with
// agentic-run-panel so both surfaces submit byte-identical payloads.
import {
  CHOICE_STOP_RESUME_REFUSAL,
  DECISION_STOP_RESUME_REFUSAL,
  createGateValidityStore,
  buildSchemaFieldGatePayload,
  carryGateAnswer,
  GATE_ANSWER_MISSING_TEXT,
  withGateBoxAnswer,
  gateSubmitFailureText,
  readApproveOutcome,
  gateAwaitsRendererValue,
  hitlRendererFieldName,
  isAlreadyResolvedError,
  hitlGateIdentityKey,
  isGroupedSetupRenderer,
  fallbackGateFieldsSchema,
  isSetupGateTaskId,
  liftRendererApprovalNote,
  midRunBooleanFieldHidesSubmit,
  setupFieldRendererValue,
  withContextSelectorEnvelope,
  withDeclaredRendererValues,
  wrapPrimitiveSetupPayload,
  type GateValidityStore,
  readSchemaFieldGate,
  readSchemaFieldGateForm,
  nameTypedText,
} from "./hitl-gate-submit";
import { readPassthroughStepRefusal } from "./run-status";
// `resolveFieldLabel` joins it for cinatra#3532 fix leg 3: the answered step
// reads back under the SAME label the field was asked under, and it comes from
// the module this file already imports the placeholder token from — no new
// module edge, for the reason the note above `SetupFieldContinue` gives.
import { HITL_PLACEHOLDER_FIELD_NAME, resolveFieldLabel } from "./humanize-field-name";
// `HitlGateContext` is the shape the run's own read answers a gate with
// (cinatra#3532, fix leg 3) — the same one `agentic-run-panel.tsx`'s refetch
// reads, taken from a module this file already imports so the file's module
// edges are unchanged.
import {
  resolveRunSurfaceStatus,
  runStatusBadgeLabel,
  runStatusPillStatus,
  runStreamMayBeMute,
  type HitlGateContext,
} from "./run-surface-status";
import { useRunRowWatch } from "./use-run-row-watch";
import type { LlmAttachmentRef } from "@cinatra-ai/llm";
import { fieldRendererRegistry } from "./field-renderer-registry";
import type { FieldRendererContext, FieldRendererProps } from "./field-renderer-registry";
import {
  ARTIFACT_REVIEW_REDIRECT_RENDERER_ID,
  SCHEMA_FIELD_FALLBACK_RENDERER_ID,
} from "./agent-builder-ids";
import { visibleReplayEntries } from "./run-surface-rail-step";
import type { RunStepRailEntry } from "./run-step-rail";
// DOES THE RUN SURFACE'S FRAME ALREADY DRAW THE RAIL (cinatra#3478)? Asked of
// the composition itself, so this column and the frame's can never both draw.
import {
  electRunRailActiveStep,
  RailExtraEntry,
  RUN_PAGE_RAIL_INDICATOR_CLASS,
  RUN_PAGE_RAIL_ROW_CLASS,
  RUN_PAGE_RAIL_SEP_CLASS,
  RUN_PAGE_RAIL_TITLE_COLOUR_CLASS,
  splitRailExtrasAtSpine,
  useRunSurfaceRailFrame,
  useRunStepSelection,
} from "./run-step-rail-extra-entry";

// Inlined to avoid importing ./orchestrator-execution (server-only chain:
// store → background-jobs → bullmq → worker_threads) into the client bundle.
// Must stay in sync with TERMINAL_STATUSES in orchestrator-execution.ts.
const TERMINAL_STATUSES = new Set(["completed", "failed", "stopped"]);
// Stable empty map — used as the default prop value to avoid creating a new
// Map() on every render (which would cause the sync useEffect to loop).
const EMPTY_SUBMISSION_MAP = new Map<number, SubmissionMapEntry>();
const EMPTY_SUBMISSION_ENTRIES: SubmissionMapEntries = [];
// Stable empty rail-extras list — same reason as above: a fresh [] default on
// every render would be a new prop identity each time.
const EMPTY_RAIL_EXTRAS: readonly RunStepRailEntry[] = [];

// runStatusPillStatus is shared with AgenticRunPanel — see ./run-surface-status.

// `pickLegacyResumeText` / `applyAttachmentEnvelope` live in the leaf module
// `./attachment-envelope-payload` so the precedence rules can be unit-tested
// without dragging this panel's client-only imports.

// cinatra#3219 — THE STALE-GATE REFUSAL IS NO LONGER A MESSAGE TO MATCH.
//
// This panel used to recognise "the gate you opened is gone" by running a
// regular expression over the thrown error's message at each of its three
// submit sites. In a production build that message is not there: Next.js masks
// an ordinary Server Action error, so every match quietly fell through to a
// generic toast — and on the setup-field path the masked framework string was
// rendered verbatim under the field.
//
// `approveReviewTask` now returns a typed outcome instead, and a blocked one
// renders the state the surface already draws for exactly this case:
// `ReviewGateBlocked` with `reason="no-longer-pending"` — "This review is no
// longer open / The gate was already decided or the run moved on.", with a
// Refresh back to the live gate. The drawing fixes it: "A gate that cannot be
// prepared or decided shows a single blocked state naming the reason from the
// closed set: the gate is no longer pending (already decided, or the run moved
// on) ... A blocked gate offers a refresh back to the live gate; it never lets
// a stale decision through."
//
// The old translation kept an optimistic spinner and narrowed itself to
// forward-progress statuses so the spinner could not wait on a frame that would
// never come. The blocked panel has no such dependency — it is terminal for
// this gate and carries its own Refresh — so every current status reads the
// same, which is also what the closed set says.

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export type StepperStep = { index: number; stepNumber: number; label: string; description?: string; xRenderer?: string; childAgentPackageName?: string };

export type OrchestratorStepperPanelProps = {
  runId: string;
  /**
   * THE LAUNCHER THE SUCCESSOR OPENS (cinatra#3693, cinatra#3786): the run's
   * canonical base where it has one, and `/personal` for a user-anchored run,
   * whose own address stays bare. "Start fresh" and "Start new run" open that
   * launcher, so the next run is stamped with the same vantage. Absent for an
   * unanchored run, where both keep today's road.
   *
   * NOT this panel's address base: the run page keeps that to itself and
   * hands this one down separately (`successorLaunchBase`).
   */
  launchBase?: string | null;
  initialStatus: string;
  initialError: string | null;
  agUiEnabled?: boolean | null;
  agentPackageName?: string;
  inputParams?: Record<string, unknown>;
  stepperSteps: StepperStep[];
  agentId: string;
  /** Not read: the server says whether a stopped run can be resumed (cinatra#7462). Callers in tests and fixtures pass it. */
  lgThreadId?: string | null;
  // Agent template ID forwarded into FieldRendererContext so HITL
  // renderers can publish supplemental context for the fill road (cinatra#2934).
  templateId: string;
  /** Human-readable template name used as the base for auto-generated run names. */
  templateName?: string;
  /** When true, render only the stage card (no stepper, no surrounding section).
   *  Used by the Dev Stepper View to inline a child agent's stage card inside
   *  the parent panel. */
  embedMode?: boolean;
  // Completed-step replay data, server-rendered first paint.
  // Map<stepperIndex, { submittedValues, stepKey }>; falls back to new Map().
  submissionMap?: SubmissionMapEntries;
  // Raw approvalPolicy.steps shape, threaded so the client refetch
  // effect can call buildSubmissionMapByStepIndex on interrupt-clear without
  // synthesising stub objects from stepperSteps.
  policySteps?: ReadonlyArray<{
    stepNumber: number;
    gateCount?: number;
    hitlOwnedBy?: string;
    xRenderer?: string;
    // #839: false marks a metadata-only phantom gateStep; the client refetch's
    // buildSubmissionMapByStepIndex reads it via stepFiresRendererGate.
    firesRendererGate?: boolean;
  }>;
  /** cinatra#2739 — the merged rail's NON-spine entries (review gates, their
   *  verifications, lifecycle policy decisions), server-built by
   *  `buildRunStepRail` and threaded down so THIS panel's rail carries the
   *  review deep links the retired page-level rail used to own. */
  railExtras?: readonly RunStepRailEntry[];
  /**
   * May this person type in the run's prompt window? SERVER-DERIVED from the
   * RUN's own access (`respondToHitl`) — cinatra#2933, lifecycle-b W5b: "no
   * window shown to a person whose message it would refuse." Absent ⇒ shown,
   * which keeps every host that does not yet resolve it byte-identical.
   */
  canRespondInWindow?: boolean;
  /** Deep-link base for those rows: `/agents/<slug>/<runId>/review`. */
  reviewHrefBase?: string;
  /**
   * THE RUN'S REVIEW SLOT (cinatra#2997) — "on the run page, the same is true".
   *
   * The run page serves this panel for a flow or orchestrator run, and such a
   * run reaches the SAME moment the agentic panel's card was rebuilt for: it
   * finishes, and the sweeper opens a review on what it produced. So its
   * terminal card becomes the review screen too, from the same server-read slot,
   * kept current by the same shared reader.
   */
  initialReviewGate?: RunReviewSlot | null;
  /**
   * DOES THE PAGE'S RAIL ALREADY CARRY THE RUN'S INPUT STEP? (cinatra#3068)
   *
   * The step-less branch below returns a section titled "Agentic Run Progress"
   * with a status badge and no step list. Over the run's FIRST moment — the
   * agent's own input form, before anything has run — that is a progress panel
   * over a run with no progress, and it is the one moment of the run that did
   * not read as a step. When the screen has given that moment a rail entry of
   * its own, the panel hands the stage card over BARE, exactly as `embedMode`
   * does: the card is the step's screen in the detail column, under the rail
   * that names it.
   *
   * Absent ⇒ the section, its title and its badge are drawn exactly as before,
   * which keeps every other host — the chat thread's run card among them —
   * byte-identical.
   */
  inputStepInRail?: boolean;
  /**
   * THE RAIL BESIDE THIS COLUMN ALREADY DRAWS THE FRAME (cinatra#3047 fix leg
   * 8).
   *
   * The ratified drawing: "One page per gate — the step's own card, and
   * nothing else ... two cards are never stacked in one detail." When the run
   * page draws its two-column frame, the step's card IS the page, so this
   * panel's own `soft-panel` section would be a second card stacked around it.
   *
   * `inputStepInRail` retired that section for ONE moment — the moment the
   * rail carries the run's own input form. Every other step-less gate inside
   * the same frame kept it, which is the doubled wrapper the eighth proof
   * round photographed on a HITL gate. The fact this branch needs is not which
   * moment the run is at but whether the frame is already drawn, which is what
   * this states — the same handover `embedMode` makes, for the same reason.
   */
  railDrawsTheFrame?: boolean;
  /** The finished steps the page's rail opens, by selection key (cinatra#7474). */
  stepReplays?: Record<string, DeclaredStepReplay>;
};

// ---------------------------------------------------------------------------
// SpinnerCard — Executing state (status ∈ {queued, pending_input, running})
//             — Paused state (status = stopped, user triggered pause)
// ---------------------------------------------------------------------------

function SpinnerCard({
  label,
  progressMessage,
  progressError,
  onPause,
  onResume,
  isPaused,
  canResume,
  isPausing,
  isResuming,
  status,
}: {
  label: string;
  progressMessage?: string | null;
  progressError?: string | null;
  onPause: () => void;
  onResume: () => void;
  isPaused: boolean;
  canResume: boolean;
  isPausing: boolean;
  isResuming: boolean;
  status: string;
}) {
  return (
    <Card>
      <CardHeader>
        <CardTitle className="flex items-center gap-3 text-sm font-semibold text-foreground">
          {isPausing ? (
            <span className="relative inline-flex h-5 w-5 items-center justify-center text-muted-foreground">
              <span
                aria-hidden="true"
                className="absolute inset-0 rounded-full bg-current animate-pause-echo"
              />
              <Pause className="relative h-5 w-5" />
            </span>
          ) : !isPaused || isResuming ? (
            <LoadingSpinner className="h-5 w-5 text-foreground" />
          ) : (
            <Pause className="h-5 w-5 text-muted-foreground" />
          )}
          {label}
        </CardTitle>
      </CardHeader>
      <CardContent className="flex flex-col gap-4 p-6 pt-0">
        {(() => {
          const effectiveMessage = isPausing
            ? "Stopping the agent…"
            : isResuming
              ? "Resuming the agent…"
              : progressMessage;
          return effectiveMessage ? (
            <p className="text-sm text-muted-foreground">{effectiveMessage}</p>
          ) : null;
        })()}
        {progressError && (
          <Alert variant="destructive">
            <OctagonXIcon className="h-4 w-4" />
            <AlertDescription>{progressError}</AlertDescription>
          </Alert>
        )}
        <div className="flex items-center gap-2">
          {!isPaused || isResuming ? (
            <Button
              variant="outline"
              size="sm"
              disabled={isPausing}
              onClick={onPause}
            >
              {isPausing ? "Pausing…" : "Pause"}
            </Button>
          ) : canResume ? (
            <Button size="sm" onClick={onResume}>
              Resume
            </Button>
          ) : null}
        </div>
      </CardContent>
    </Card>
  );
}

// ---------------------------------------------------------------------------
// ReviewGateStepCard — the run-DETAIL page's review branch (cinatra#2623)
//
// THE GAP THIS CLOSES. A marked review gate is a pending-approval step whose
// `xRenderer` is `ARTIFACT_REVIEW_REDIRECT_RENDERER_ID`, and that id is
// deliberately NOT registered in the field-renderer registry (the cinatra#1796
// note in `register-default-renderers.ts`) — it is handled inline, host by host.
// This panel routed EVERY pending approval through `HitlApprovalCard`, which
// resolves through that registry, so a marked gate fell all the way to the
// generic "Waiting for input — no renderer configured for this step." A reviewer
// standing on the run-detail page had no way to decide, only the step rail's
// "Review" link, which navigates them off the page.
//
// IT MOUNTS THE ONE CARD, NOT A SECOND RENDERER. S2 (#2566) made `ReviewGateCard`
// THE renderer of `artifact_review_gate` for the chat thread, the run card and
// the review page's gate region; #2623's own words are "mounting the same
// `ReviewGateCard` already used by" those hosts. So this branch supplies a frame
// and nothing else. The host is `run_card`: this IS the run's own progress
// surface, the same host class `AgenticRunPanel` declares — `page_gate_region`
// names the dedicated review PAGE's region, which this is not.
//
// THE CARD IS ADDRESSED BY THE SERVER-MINTED REF, never by ids this panel holds.
// `lifecycleCardRef` is minted (and authenticated-encrypted) at gate emission in
// `execution.ts`; a gate emitted before S2, or an instance whose auth secret
// rotated, carries none. Rather than inventing a client-side handle — or
// dropping back to the generic fallback this issue exists to remove — that case
// gets a GATE-SPECIFIC card naming the review and linking to the decision
// surface (#2623 AC-2's second arm: "a clear, gate-specific way to reach the
// decision surface"). The gap then reads as designed rather than as a missing
// renderer.
//
// NO SECOND RESUME PATH. Exactly as on the run card, the paused run stays in
// `pending_approval` and the decision travels through the one decision core,
// reaching this run via the resume-delivery worker. Nothing here approves a
// review task, and `HitlApprovalCard` — with its field-assist panel, its
// buffered gate values and its `approveReviewTask` submit paths — is not
// mounted at all for this gate, so the gate's interrupt values (the opaque card
// ref included) never reach the assist route's LLM payload.
// ---------------------------------------------------------------------------
function ReviewGateStepCard({
  cardRef,
  reviewSurfaceUrl,
  runId,
}: {
  cardRef: string | null;
  reviewSurfaceUrl: string | null;
  /** The run this step belongs to — the gate's prompt window keeps its exchange
   * with it (cinatra#3141 item 1). */
  runId: string | null;
}) {
  if (cardRef) {
    return (
      // The step rail is the layout; this is its one review .runcard (§I).
      // ReviewGateCard draws content inside the slot, with no second frame.
      <section
        className="rounded-[12px] border border-line bg-surface-strong px-[20px] py-[18px] flex flex-col gap-4"
        data-run-review-slot="review"
      >
        <LifecycleCardSurfaceProvider host="run_card">
          <ReviewGateCard
            view={{
              viewType: "artifact_review_gate",
              schemaVersion: LIFECYCLE_VIEW_SCHEMA_VERSION,
              ref: cardRef,
            }}
            runId={runId}
          />
        </LifecycleCardSurfaceProvider>
      </section>
    );
  }
  return (
    <Card data-review-gate-step="link-only">
      <CardContent className="flex flex-col gap-3 p-6">
        <span className="text-sm font-medium text-foreground">
          This step is waiting on a review
        </span>
        <span className="text-sm text-muted-foreground">
          The review opened before this run could carry its card, so the decision
          is taken on the review surface.
        </span>
        {reviewSurfaceUrl ? (
          <Button asChild size="sm" className="w-fit gap-1.5">
            <Link href={reviewSurfaceUrl}>
              Open the review
              <ArrowRight className="h-3.5 w-3.5" />
            </Link>
          </Button>
        ) : (
          <span className="text-sm text-muted-foreground">
            Open it from the step rail&apos;s Review link.
          </span>
        )}
      </CardContent>
    </Card>
  );
}

/**
 * Draws a gate's renderer so that its validity reports (cinatra#3562, see
 * `GateValidityStore`) are its own: the renderer reports under an owner that
 * lives as long as it does, and the release drops only that owner's report.
 * Another renderer in its place gets a new owner. The owner is attached and
 * released in a layout effect: a renderer's own layout effects run first, so a
 * report it makes at mount is kept and counts at the attach, in the same commit.
 */
function GateValidityOwner({
  renderer: Renderer,
  store,
  gateKey,
  ...props
}: FieldRendererProps & {
  renderer: ComponentType<FieldRendererProps>;
  store: GateValidityStore;
  gateKey: string;
}): ReactElement {
  const [owner, setOwner] = useState(() => ({ renderer: Renderer }));
  if (owner.renderer !== Renderer) setOwner({ renderer: Renderer });
  useLayoutEffect(() => {
    store.attach(owner);
    return () => store.release(owner);
  }, [store, owner]);
  return <Renderer {...props} onValidityChange={(valid) => store.report(owner, gateKey, valid)} />;
}

// THE IDENTITY OF ONE SETUP GATE (cinatra#3532). Sequential setup gates share
// one xRenderer and arrive with no frame between them, so the renderer alone
// cannot tell one question from the next: the identity is the review task, the
// renderer and the field together. Defined once here because BOTH halves of the
// press road read it — the card, which stages and sends an answer for exactly
// one gate, and the panel, which holds the answered gate while it re-reads the
// run (fix leg 3). The encoding is `hitlGateIdentityKey`, the one gate key of
// every run surface, which is injective (cinatra#3380, cinatra#3562): a
// separator join let two gates share one identity.
function setupGateIdentity(gate: {
  reviewTaskId: string;
  xRenderer: string;
  fieldName?: string;
}): string {
  return hitlGateIdentityKey(gate);
}

// ---------------------------------------------------------------------------
// cinatra#3532 — THE PRODUCT'S OWN CONTINUE FOR A SETUP FIELD THAT DRAWS NONE.
//
// The same control the HITL screen card draws for the same moment — the same
// anchor `data-action="submit-hitl-screen"`, the same copy and the same
// chrome — drawn HERE rather than imported from `agent-hitl-screen-card`.
// WHY IT WAS NOT THE IMPORT: this panel was reachable from locked server route
// entries through the package's bare barrel, and importing that card pulled its
// first-party graph onto `/api/a2a`, `/api/llm-bridge` and `/api/mcp`, which
// `scripts/audit/route-graph-ratchet.mjs` refuses. The barrel no longer
// re-exports this panel (cinatra#6267), and the panel imports the card's step
// surface mount; this control was left as it is. The
// send itself is not restated: the press below runs the one submit core this
// surface's own change road uses, exactly as the card's control runs the
// card's.
// ---------------------------------------------------------------------------
function SetupFieldContinue({
  submitting,
  alreadySent,
  blocked,
  onContinue,
}: {
  submitting: boolean;
  // cinatra#3532 (convergence) — this gate's answer already reached the server.
  // The control stays drawn until the stream advances the card, but it is dead:
  // a second press must never send the same approval twice.
  alreadySent: boolean;
  blocked: boolean;
  onContinue: () => Promise<void>;
}): ReactElement {
  // ONE PRESS IS ONE DRAWN STATE (cinatra#3532, fix leg 3). The control was
  // disabled for the whole press but read its label from `submitting` alone, so
  // it fell back to "Continue" in the window after the answer was accepted —
  // drawn dead and still inviting a press. Disabled and "Continuing…" are the
  // same state, and they are read from the same expression.
  const busy = submitting || alreadySent;
  return (
    <div className="flex justify-end items-center gap-2 pt-2 border-t border-line">
      <Button
        size="sm"
        className="gap-1.5"
        data-action="submit-hitl-screen"
        disabled={busy || blocked}
        onClick={() => void onContinue()}
      >
        {busy ? "Continuing…" : "Continue"}
        <ArrowRight className="h-3.5 w-3.5" />
      </Button>
    </div>
  );
}

// ---------------------------------------------------------------------------
// cinatra#3532 (fix leg 3) — AN ANSWERED SETUP STEP, READ BACK.
//
// THE DRAWING: "this is the SAME page read once the run has started — the same
// pills read-only, with no Continue"
// (tests/e2e/design/conformance/run-step-rail-family.ts), restating the
// ratified sentence "A resolved gate opens read-only: what was decided…". A
// question the run has already been answered on is not a question this surface
// may keep asking: it carries NOTHING to press and no empty box.
//
// WHY THE MARKUP IS DRAWN HERE and not imported from
// `run-input-step-answered-reading.tsx`, which draws the same reading for the
// rail's settled step: this panel is reachable from locked server route entries
// whose first-party module ceilings stand exactly AT the committed baseline in
// `scripts/audit/route-graph-ratchet.baseline.json`, so ONE new import edge
// into this file raises four of them — the same reason `SetupFieldContinue`
// above is local rather than imported. The reading's own anchors are kept
// (`data-conformance-id`, `data-run-input-step-reading`, the per-field
// `data-run-input-answer`) so one conformance walk reads either surface the
// same way.
// ---------------------------------------------------------------------------
function SettledSetupFieldReading({
  fieldName,
  label,
  value,
}: {
  fieldName: string | undefined;
  label: string;
  value: unknown;
}): ReactElement {
  const recorded =
    typeof value === "string"
      ? value
      : value === null || value === undefined
        ? ""
        : typeof value === "number" || typeof value === "boolean"
          ? String(value)
          : JSON.stringify(value, null, 2);
  return (
    <Card>
      <CardContent className="flex flex-col gap-4 p-6">
        <section
          className="flex flex-col gap-3"
          data-conformance-id="run-input-step-answered"
          data-run-input-step-reading="answered"
        >
          <h2 className="text-sm font-semibold text-foreground">{label}</h2>
          <p
            className="text-sm text-foreground whitespace-pre-wrap break-words"
            data-run-input-answer={fieldName ?? HITL_PLACEHOLDER_FIELD_NAME}
          >
            {recorded}
          </p>
        </section>
      </CardContent>
    </Card>
  );
}

// ---------------------------------------------------------------------------
// HitlApprovalCard — Review-ready state
// Adapted from agentic-run-panel.tsx:313–410. Key differences:
//   - NO Cancel button inside (UI-SPEC: hidden during HITL).
//   - Approve/Reject errors go through toast.error (sonner) — no window.alert.
//   - Strip "x-renderer" from schema before rendering (prevents recursion).
// ---------------------------------------------------------------------------

type InterruptCtx = NonNullable<
  ReturnType<typeof useAgUiRunStream>["interruptContext"]
>;

function HitlApprovalCard({
  interruptContext,
  runId,
  canRespondInWindow,
  inputParams,
  isLastStep,
  isFirstStep,
  templateId,
  templateName,
  onApproved,
  onApproveRejected,
  onApprovalSubmitted,
  onAutomaticRead,
  onSetupAnswerAccepted,
  embedMode = false,
  surfaces,
}: {
  interruptContext: InterruptCtx;
  runId: string;
  /** The run's A2UI surfaces by surface id (the stream's `a2uiSurfaces`). */
  surfaces?: Readonly<Record<string, unknown>>;
  /** May this person type in the run's prompt window (cinatra#2933)? */
  canRespondInWindow?: boolean;
  inputParams: Record<string, unknown> | undefined;
  isLastStep: boolean;
  isFirstStep: boolean;
  templateId: string;
  templateName: string;
  onApproved?: () => void;
  onApproveRejected?: () => void;
  onAutomaticRead?: () => void;
  /** Called after the approval API call succeeds. Receives the submitted payload,
   *  the schema, and the xRenderer so the stepper can immediately populate the
   *  replay map without waiting for a DB refetch. */
  onApprovalSubmitted?: (values: Record<string, unknown>, schema: Record<string, unknown> | undefined, xRenderer: string) => void;
  /** cinatra#3532 (fix leg 3) — a staged setup answer this gate ACCEPTED, named
   *  by the gate's own identity. The panel holds it while it re-reads the run,
   *  so the question the run is asking now is drawn without a reload. Not
   *  called for a refused or failed send. */
  onSetupAnswerAccepted?: (
    gateKey: string,
    /** What the run recorded for it — the field, the label it was asked
     *  under and the reader's own value — so the closed step can be read
     *  back read-only without asking the question again (fix leg 3). */
    answer: { fieldName: string | undefined; label: string; value: unknown },
  ) => void;
  /** When true, render renderer output without the outer Card wrapper.
   *  Used by Dev Stepper View so the inline preview doesn't double-card the
   *  child agent's HITL form. */
  embedMode?: boolean;
}) {
  const [isApproving, setIsApproving] = useState(false);

  // The drawn blocked state for this gate (cinatra#3219). Set from the typed
  // outcome `approveReviewTask` returns; the reason comes from the review
  // surface's closed blocked set, so the panel names a state rather than
  // authoring a message.
  const [gateBlocked, setGateBlocked] = useState<"no-longer-pending" | null>(null);

  // Pending paperclip attachments are captured at Suggest time, persisted
  // across Suggest invocations, and consumed at gate Continue time. The main
  // `approveReviewTask` site below wraps the legacy `userResponse` text with
  // the envelope. Ref (not state) because the submit path reads at click time,
  // not on render; the panel owns its own visible-state copy.
  const pendingAttachmentsRef = useRef<LlmAttachmentRef[]>([]);

  // Hoisted from useRef so onApply merges trigger a re-render.
  // NOTE (cinatra#853): the card previously also carried a
  // justSubmittedXRendererRef mirroring AgenticRunPanel's stale-gate
  // suppression, but it was write-only here — this panel's re-show guard is
  // the awaitingNextStep state in the parent — so it was removed.
  const [bufferedHitlValue, setBufferedHitlValue] = useState<Record<string, unknown>>({});
  // Reset the per-gate buffer when a new HITL gate opens (xRenderer changes).
  // Without this, gate N+1's handleContinue sends gate N's accumulated values
  // to approveReviewTask, leaking one gate's `userResponse` into the next gate's
  // resume payload.
  //
  // CRITICAL: only reset on a transition between two DISTINCT NON-NULL
  // xRenderers. `interruptContext` can briefly flicker to null on poll ticks
  // while SSE re-derives state.
  // That null flicker wiped the user's in-progress form data mid-gate
  // (trigger-agent: the configure form's `userResponse` got cleared
  // before handleContinue read it, so the resume sent "[Approved by
  // operator]" → persist node got `runId: ""` → WayFlow task failed).
  // The ref only advances on real renderer→renderer transitions; null
  // is treated as "no change" so a flicker is a no-op.
  //
  // The key includes the interrupt's `fieldName` alongside xRenderer (#810):
  // sequential per-field setup gates all reuse the SAME xRenderer
  // (schema-field-fallback), so an xRenderer-only key never fires on a
  // field→field advance (postTitle → blogPostUrl) and field 1's buffered
  // value bleeds into field 2. A pick made for one gate must not read as the
  // next gate's answer either (cinatra#3035).
  //
  // The key is the gate's identity, `hitlGateIdentityKey` (the one gate key of
  // this panel; `setupGateIdentity` reads it too). The review task is part of
  // it (cinatra#3380, cinatra#3562): a mid-run gate carries no fieldName and
  // can repeat its renderer, and a gate of another review task with the same
  // renderer and field (a mid-run list step has no field) starts with an empty
  // buffer, so its Continue never approves it with the earlier task's pick.
  //
  // THE RESET IS DONE IN RENDER, not after it (cinatra#3380, cinatra#3562): a
  // state update of this component during its own render. The next gate's
  // renderer can write its answer from a layout effect when it mounts (a list
  // with nothing to pick answers with a no-pick value), and a reset after the
  // commit would wipe that write and hold the Continue with nothing to press;
  // a renderer also seeds its own state from the first `value` it is given, so
  // a reset after that render would come too late. The previous key is kept
  // only for non-null keys, so a transient null changes nothing.
  const bufferKey =
    interruptContext != null ? hitlGateIdentityKey(interruptContext) : null;
  const [prevBufferKey, setPrevBufferKey] = useState<string | null>(null);
  if (bufferKey !== null && bufferKey !== prevBufferKey) {
    setPrevBufferKey(bufferKey);
    // Real gate→gate transition — clear the previous gate's buffer.
    if (prevBufferKey !== null && Object.keys(bufferedHitlValue).length > 0) {
      setBufferedHitlValue({});
    }
  }
  // THE GATE ON SCREEN, AS OF THE LAST COMMIT (cinatra#3380). A renderer that has
  // been replaced can still call its `onChange` after an await, and the buffer is
  // the gate on screen's: such a write is no answer to it. Each renderer's
  // `onChange` carries the gate it was drawn for and is compared with this. It is
  // set in an insertion effect, which runs in the commit before every layout
  // effect, so the next gate's renderer, writing from its own layout effect when
  // it mounts, already reads its own gate here. A null flicker does not move it,
  // for the reason above.
  const liveBufferKeyRef = useRef<string | null>(bufferKey);
  useInsertionEffect(() => {
    if (bufferKey !== null) liveBufferKeyRef.current = bufferKey;
  }, [bufferKey]);
  const isGateOnScreen = useCallback(
    (forGate: string) => liveBufferKeyRef.current === forGate,
    [],
  );

  // The block belongs to ONE gate, so it is released on GATE IDENTITY — the
  // review-task id alone (cinatra#3219 convergence). An
  // `xRenderer::fieldName` key is one a following gate can repeat
  // exactly: a mid-run WayFlow gate carries no fieldName and often reuses its
  // renderer, so a blocked panel keyed that way would cover a gate that is
  // genuinely open, with no way back but a full reload.
  const prevGateTaskIdRef = useRef<string | null>(null);
  const gateTaskId = interruptContext != null ? interruptContext.reviewTaskId : null;
  if (
    gateTaskId !== null &&
    prevGateTaskIdRef.current !== null &&
    prevGateTaskIdRef.current !== gateTaskId &&
    gateBlocked !== null
  ) {
    queueMicrotask(() => setGateBlocked(null));
  }
  if (gateTaskId !== null) {
    prevGateTaskIdRef.current = gateTaskId;
  }

  // Gate-scoped attachment ref lifetime. Clear `pendingAttachmentsRef`
  // whenever the active gate changes (reviewTaskId transition) OR the gate
  // goes away. Covers the failure paths the success-clear misses:
  // already-resolved branch, external (non-panel) gate resolution, panel close.
  const currentReviewTaskId = interruptContext?.reviewTaskId ?? null;
  useEffect(() => {
    pendingAttachmentsRef.current = [];
  }, [currentReviewTaskId]);

  // This panel has three approveReviewTask submit paths: main handleContinue
  // plus two renderer-owned inline submits. Without wrapping all three,
  // attachments captured by the visible paperclip can be silently dropped if
  // the user submits via a renderer-inline button. This helper applies the same
  // envelope rules at each call site: only enter the wrap on non-setup gates
  // AND attachments.length > 0; PRESERVE renderer-authored userResponse;
  // fallback "[Approved by operator]" mirrors the server default. Returns the
  // possibly modified payload; passes through primitive/array payloads unchanged
  // because those paths emit no userResponse.
  // The person's answer goes into the text the run resumes with first
  // (cinatra#5649), so the envelope is wrapped around it and not the marker.
  const withAnswer = (payload: unknown): unknown =>
    interruptContext
      ? carryGateAnswer({
          reviewTaskId: interruptContext.reviewTaskId,
          schema: interruptContext.schema,
          payload,
        })
      : payload;
  const withAttachmentEnvelope = (handedOver: unknown): unknown => {
    const payload = withAnswer(handedOver);
    if (pendingAttachmentsRef.current.length === 0) return payload;
    if (!interruptContext) return payload;
    if (isSetupGateTaskId(interruptContext.reviewTaskId)) return payload;
    if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
      // Primitive / array payloads are renderer-shaped and don't have
      // a userResponse channel here; attachments captured under this path are
      // intentionally not mirrored into the payload.
      return payload;
    }
    return applyAttachmentEnvelope(
      payload as Record<string, unknown>,
      pendingAttachmentsRef.current,
    );
  };

  // THE WINDOW'S OWN MOUNT (cinatra#3188 item 3). The target used to be
  // `document.querySelector("main")` — the page frame — which put the window at
  // the end of the page and docked it across the whole frame. The ratified
  // drawing puts it under the step's own work, in the same column, so the target
  // is a node rendered exactly there: the composition
  // `schedule-prompt-window.tsx` already uses.
  // Stable suggestion payload threaded into the renderer so it can sync local
  // state via useEffect([aiSuggestions]). Only changes when the user submits
  // the bottom prompt — not on every poll tick.
  const [aiSuggestions, setAiSuggestions] = useState<Record<string, unknown> | undefined>(undefined);
  const [promptPending, setPromptPending] = useState(false);
  // Conversation history for the AI-assist portal — user prompts + assistant replies.
  // Conversation overlay open-state, refs, outside-click handler, auto-scroll,
  // and focus handler are owned by HitlConversationPanel.
  // cinatra#2933 (lifecycle-b W5b) — THE PER-RUN CONVERSATION.
  //
  // What is typed here is a conversation with the assistant about THIS RUN, and
  // it is kept with the run: read on mount, appended server-side per turn, so it
  // is there after a reload and can be read later beside the run. The exchange
  // shown above the field is therefore the STORE's, never local state.
  //
  // The field-assist call below is untouched and still fills the form's own
  // fields; retiring it — and the second model with it — belongs to #2934,
  // which ships the fill mechanism that replaces it. Removing it here would
  // take the fill away before its replacement exists.
  const runWindow = useRunWindowConversation({ runId, surface: "step-by-step" });
  const convIdRef = useRef(0);

  // Parent-side apply handler merges suggestions into the buffer.
  // prev is spread first so unmentioned keys are preserved;
  // suggestion values override matching user edits intentionally —
  // the user pressed Suggest expecting AI to take priority on the keys it returns.
  const handleApply = useCallback((suggestions: Record<string, unknown>) => {
    setBufferedHitlValue(prev => ({ ...prev, ...suggestions }));
  }, []);

  const fieldSchema: Record<string, unknown> = {
    ...(interruptContext.schema ?? {}),
    "x-renderer": interruptContext.xRenderer,
  };
  const context: FieldRendererContext = {
    connectedApps: [],
    allFieldValues: {
      ...(inputParams ?? {}),
      ...(interruptContext.values ?? {}),
    },
    runId,
    templateId,
    xRenderer: interruptContext.xRenderer,
  };
  // RENDERER SELECTION stays on the placeholder key (cinatra#2541). Which
  // renderer a gate resolves to is decided by its `x-renderer` id (and, for a
  // kind with a condition of its own, by the context) — never by the interrupt's
  // field name. Only the rendered field IDENTITY below carries the real name.
  const entry = fieldRendererRegistry.resolve(
    HITL_PLACEHOLDER_FIELD_NAME,
    fieldSchema,
    context,
  );
  const { "x-renderer": _xr, ...renderSchema } = fieldSchema;
  void _xr;

  const isMidRunHitl = classifyMidRunHitl(interruptContext.xRenderer);
  // Narrower classifier than isMidRunHitl: matches output renderers only,
  // excluding input forms. Drives the `data-hitl-output` attribute on the
  // HitlApprovalCard root Card element, which AgentPageLayout's outer wrapper
  // matches via `:has()` to widen the shell symmetrically.
  // cinatra#5444: read off the binding's declared A2UI output translator, not
  // an id suffix.
  const isOutputHitl = hasMidRunOutputBinding(interruptContext.xRenderer);
  const isGroupedSetup = isGroupedSetupRenderer(interruptContext.xRenderer, {
    includeSetupFormSuffix: true,
  });
  // cinatra#3380 — a mid-run gate that declares a value its renderer must
  // produce (`hitl-gate-submit.ts`) keeps its outer Continue unavailable
  // until the renderer has written one. A gate that declares none is held by
  // nothing.
  const continueAwaitsRendererValue =
    isMidRunHitl && gateAwaitsRendererValue(renderSchema, bufferedHitlValue);
  // The gate this card's renderer is drawn for (cinatra#3380).
  const rendererGateKey = hitlGateIdentityKey(interruptContext);

  // Bottom-of-page prompt handler. Sends the message on the ONE ROAD and applies
  // the fill that comes back to the
  // buffer (handleApply), and exposes the suggestion payload to the renderer via
  // aiSuggestions so it can sync local state without using `value` (which
  // re-references on every poll).
  const handlePromptSubmit = async (
    prompt: string,
    attachments?: LlmAttachmentRef[],
  ) => {
    // Capture paperclip attachments into the panel ref so the gate Continue
    // (`handleContinue` below) can wrap the legacy `userResponse` text with the
    // WayFlow envelope.
    if (attachments && attachments.length > 0) {
      pendingAttachmentsRef.current = [
        ...pendingAttachmentsRef.current,
        ...attachments,
      ];
    }
    if (!templateId || !interruptContext.xRenderer) return;
    // THE FILL ROAD (cinatra#2934, lifecycle-b W5c). The plan: "the assistant
    // returns the filled values, the screen writes them into its own fields, and
    // nothing is submitted until you press the button." One road: the message
    // goes to the run's own conversation with the assistant, and what comes back
    // is what THIS screen writes into ITS fields. The field-assist route and its
    // second, hidden model are gone with this block — a message reaches one
    // model now.
    setPromptPending(true);
    try {
      const effect = await runWindow.send(
        prompt,
        attachments as readonly Record<string, unknown>[] | undefined,
      );
      // A TURN THAT PRESSED WRITES NO FIELDS (cinatra#2934, convergence round 3).
      // The fill and the press are two calls, and a fill can land after a press
      // has already sent the form. Nothing is submitted by it — the press reads
      // only what landed before it — but writing it into fields the run has
      // moved past would show values that were never sent. "The card is the
      // visible truth": a turn that pressed makes the screen re-read instead.
      if (effect.fill && !effect.acted) {
        handleApply(effect.fill.values);       // updates parent buffer
        setAiSuggestions(effect.fill.values);  // renderers sync local state
      }
    } finally {
      setPromptPending(false);
    }
  };

  // On the first HITL step: ensure the run has a unique name before proceeding.
  // Returns true if it's safe to continue, false if validation failed.
  const checkRunName = async (): Promise<boolean> => {
    if (!isFirstStep) return true;
    const result = await ensureOrCheckRunNameAction(runId, templateName);
    if (!result.ok) {
      toast.error(
        `A run named "${result.existingName}" already exists. Please choose a different name.`,
      );
      window.dispatchEvent(new CustomEvent("cinatra:agent:edit-name"));
      return false;
    }
    if (result.nameChanged) {
      window.dispatchEvent(
        new CustomEvent("cinatra:agent:name-set", { detail: { name: result.name } }),
      );
    }
    return true;
  };

  // THE GATE A STAGED ANSWER BELONGS TO, and to no other. Sequential setup
  // gates share one xRenderer and arrive with no frame between them (the same
  // reason the renderer's remount key carries the field name, #810), so an
  // answer staged for one field must never be sent for the next question.
  const setupGateKey = setupGateIdentity(interruptContext);
  // THE RENDERER'S OWN READING OF ITS VALUE (cinatra#3562). A renderer may
  // report through `onValidityChange` that what it holds may not be sent (a
  // list step with nothing ticked); each renderer's latest report is kept with
  // its gate, by the gate's identity. While a report for the gate on screen is
  // `false`, the Continue drawn for it (the setup field's or the mid-run one)
  // is unavailable and a press sends nothing. A renderer that never reports
  // blocks nothing, so no undeclared reason ever stops a reader (cinatra#3532).
  // A report is released with the renderer that made it (`GateValidityOwner`).
  // The drawn control subscribes to the store; the press reads it in the same
  // turn, and every send reads it again after the last thing it awaits (the
  // run-name check, a renderer flush) and right before it sends, so a report
  // made while the press waited stops the send too. A renderer's own submit
  // and a grouped form's submit are held the same way.
  const [gateValidity] = useState(createGateValidityStore);
  const gateReportedInvalid = useSyncExternalStore(
    gateValidity.subscribe,
    () => gateValidity.isHeld(setupGateKey),
    () => false,
  );

  // cinatra#6168: the form drawn for the gate answers the mid-run Continue here.
  const [gateBoxRef, putGateBox] = useGateBoxSlot();

  const handleContinue = async () => {
    // Reported unsendable (see `gateValidity`): the press sends nothing, before
    // the run-name check and the optimistic spinner below.
    if (gateValidity.isHeld(setupGateKey)) return;
    // What stands in the drawn form goes with this press (cinatra#6168).
    let answered = bufferedHitlValue;
    if (gateBoxRef.current !== null) {
      const box = await readGateBox(gateBoxRef);
      if (box.kind === "unsendable") {
        toast.error(GATE_ANSWER_MISSING_TEXT);
        return;
      }
      answered = withGateBoxAnswer(bufferedHitlValue, box);
    }
    if (!(await checkRunName())) return;
    // …and again after the run-name check: a report made while it was pending
    // holds this press too. Nothing below awaits before the send.
    if (gateValidity.isHeld(setupGateKey)) return;
    // Optimistically switch to SpinnerCard right away — before the API call starts.
    // onApproveRejected rolls back if the call fails.
    onApproved?.();
    setIsApproving(true);
    // Compute the payload synchronously from current state.
    // Calling approveReviewTask after a setState would risk reading stale `bufferedHitlValue`
    // because React batches updates. handleContinue is terminal (renderer unmounts on success),
    // so no setState is needed here — just capture the merged object as a local.
    let nextBuffered: Record<string, unknown> = {
      ...answered,
      approved: true,
      approvedAt: new Date().toISOString(),
    };
    nextBuffered = withAnswer(nextBuffered) as Record<string, unknown>;
    // Only a declared setup form adds an empty approval note.
    const approvalNoteLift = liftRendererApprovalNote(interruptContext.xRenderer);
    nextBuffered = { ...nextBuffered, ...approvalNoteLift };
    // #817: context-selector gate — synthesize the selection envelope when the
    // renderer emitted none (zero-candidate slot; /api/context-finalize would
    // 422 on the non-JSON value). A real toggle already set
    // bufferedHitlValue.userResponse — the helper PRESERVES it (only fills
    // when absent).
    nextBuffered = withContextSelectorEnvelope(
      interruptContext.xRenderer,
      interruptContext.values,
      nextBuffered,
    );
    // Wrap the legacy `userResponse` text with the WayFlow envelope when
    // paperclip attachments are pending. Skip wrap for setup gates because the
    // server path doesn't read userResponse there; only enter the wrap when
    // attachments.length > 0. PRESERVE any renderer-authored userResponse
    // already on nextBuffered; clobbering it would change WayFlow text.
    // Fallback "[Approved by operator]" mirrors review-task-actions.ts
    // server default when no userResponse text exists.
    const isSetupGate = isSetupGateTaskId(interruptContext.reviewTaskId);
    if (!isSetupGate && pendingAttachmentsRef.current.length > 0) {
      // Share the precedence-and-wrap pure helper with the renderer-inline
      // submits. Server-side precedence userResponse → approvalNote → default
      // is mirrored inside `pickLegacyResumeText`.
      nextBuffered = applyAttachmentEnvelope(
        nextBuffered,
        pendingAttachmentsRef.current,
      );
    }
    // cinatra#3380 — on a mid-run gate, a key the gate declares and the renderer
    // wrote is sent as the renderer wrote it, over approved, approvedAt and every
    // lift and wrap above.
    if (isMidRunHitl) {
      nextBuffered = withDeclaredRendererValues(renderSchema, answered, nextBuffered);
    }
    let didApprove = false;
    try {
      const outcome = readApproveOutcome(await approveReviewTask(interruptContext.reviewTaskId, nextBuffered, undefined, interruptContext.schema as Record<string, unknown> | undefined));
      if (!outcome.ok) {
        // The run moved on before the click landed. Draw the blocked state and
        // stop: the submitted values were never recorded, so nothing is
        // reported as approved.
        //
        // The rollback is NOT optional (cinatra#3219 convergence). This path
        // already called `onApproved?.()` optimistically, and the parent
        // answers it by setting `awaitingNextStep`, which is exactly the
        // condition under which this card is NOT rendered. Without releasing
        // it first, `setGateBlocked` would paint an unmounted card and the
        // reader would sit on the spinner — the same dead end #3219 filed.
        onApproveRejected?.();
        setGateBlocked(outcome.blocked);
        return;
      }
      didApprove = true;
      // Clear on successful submit. Transition, already-resolved, and throw
      // paths clear via the gate-transition useEffect below.
      pendingAttachmentsRef.current = [];
      onApprovalSubmitted?.(nextBuffered, interruptContext.schema as Record<string, unknown> | undefined, interruptContext.xRenderer);
    } catch (err) {
      const msg = err instanceof Error ? err.message : "unknown";
      if (isAlreadyResolvedError(msg)) {
        didApprove = true;
        onApprovalSubmitted?.(nextBuffered, interruptContext.schema as Record<string, unknown> | undefined, interruptContext.xRenderer);
      } else {
        onApproveRejected?.();
        toast.error(gateSubmitFailureText(err));
      }
    } finally {
      setIsApproving(false);
    }
  };

  // A STEP THAT DECLARES A CHOICE (cinatra#6267): the surface the run published
  // for this step is drawn by the shared mount in place of the fields and their
  // Continue, and its answer goes through the same approval as the Continue.
  const gateSurface = selectGateSurface({ runId, gate: interruptContext, surfaces });
  const sendGateSurfaceAnswer = async (send: GateSurfaceSend) => {
    if (send.automatic) {
      const outcome = await readListAgain(interruptContext.reviewTaskId).catch(() => null);
      if (outcome?.ok) onAutomaticRead?.();
      return;
    }
    if (!(await checkRunName())) return;
    onApproved?.();
    setIsApproving(true);
    const schema = interruptContext.schema as Record<string, unknown> | undefined;
    try {
      const outcome = readApproveOutcome(await approveReviewTask(interruptContext.reviewTaskId, send.payload, undefined, schema));
      if (!outcome.ok) {
        onApproveRejected?.();
        setGateBlocked(outcome.blocked);
        return;
      }
      if (send.clearAttachmentsOnSuccess) pendingAttachmentsRef.current = [];
      onApprovalSubmitted?.(send.payload, schema, interruptContext.xRenderer);
    } catch (err) {
      if (isAlreadyResolvedError(err instanceof Error ? err.message : "unknown")) {
        onApprovalSubmitted?.(send.payload, schema, interruptContext.xRenderer);
      } else {
        onApproveRejected?.();
        toast.error(gateSubmitFailureText(err));
      }
    } finally {
      setIsApproving(false);
    }
  };

  const RendererComponent = entry?.renderer;
  // Generic step-confirmation interrupts (no custom xRenderer, object schema with only
  // { approved: boolean }) must bypass the schema-field-fallback renderer: its text-input
  // fallback for object types calls onChange(string) → approveReviewTask(taskId, string)
  // which LangGraph rejects (not isinstance(string, dict)). Show Continue instead so
  // handleContinue sends the correct { approved: true, approvedAt } payload.
  // Only applies when xRenderer mapped to schema-field-fallback (no custom renderer).
  //
  // NOT a setup gate (cinatra#2484). A `setup-` reviewTaskId is the structural
  // identity of the step-0 INPUT gate: it pauses to COLLECT a declared input,
  // so its schema being `{type:"object"}` means "this input is object-typed",
  // never "this is a bare {approved} confirmation". Before #2484 the
  // distinction did not matter — the fallback's object branch was a text box
  // that emitted a string either way, which is precisely the emission this
  // guard was added to prevent — so suppressing the renderer was harmless.
  // It is not harmless now: the object branch renders real sub-fields (or a
  // JSON box) and emits a REAL object, and suppressing it would leave an
  // object-typed setup field with no input at all, so the loop would re-emit
  // the same gate forever. Scope the guard to non-setup gates.
  //
  // AND NOT A GATE THAT DECLARES FIELDS OF ITS OWN (cinatra#4244). A WayFlow
  // InputMessageNode with no renderer of its own reaches this card on the same
  // fallback id with an object schema, but its schema DECLARES the fields it
  // asks for ("Pick the brand voice" declares `brandVoice`). Read as a bare
  // confirmation, its fields were never drawn: the card showed a Continue with
  // nothing to fill in after a Continue (by reading, after a reload too) while
  // the run waited for the answer. `readSchemaFieldGate` tells the three
  // apart. Only a well-formed schema that declares no visible field is the
  // bare confirmation. A gate that declares fields is drawn by the fallback
  // from the reading's `renderSchema`, which owns its one Continue and holds it
  // until the declared required values are written (design V.1), and it
  // submits through `submitSchemaFieldGate` below. A MALFORMED schema fails
  // closed: no renderer and no Continue, only the "no renderer configured"
  // paragraph - an approval is never sent for a gate nobody could read.
  const gateReading = readSchemaFieldGate(interruptContext.schema);
  const onNonSetupFallbackGate =
    interruptContext.xRenderer === SCHEMA_FIELD_FALLBACK_RENDERER_ID &&
    !isSetupGateTaskId(interruptContext.reviewTaskId);
  const isGenericObjectSchema =
    interruptContext.xRenderer === SCHEMA_FIELD_FALLBACK_RENDERER_ID &&
    (interruptContext.schema as { type?: string })?.type === "object" &&
    !isSetupGateTaskId(interruptContext.reviewTaskId) &&
    gateReading.kind === "bare";
  // The run card and the conversation card read the same helper (cinatra#6168).
  const fallbackGateRenderSchema = fallbackGateFieldsSchema({
    xRenderer: interruptContext.xRenderer,
    reviewTaskId: interruptContext.reviewTaskId,
    schema: interruptContext.schema,
  });
  const fallbackGateAsksForFields = fallbackGateRenderSchema !== null;
  const fallbackGateIsMalformed = onNonSetupFallbackGate && gateReading.kind === "malformed";
  // Keep the outer Continue button for last-step gates whose renderer doesn't
  // own a button, including the text-envelope branch in ReviewerAgentOutputRenderer
  // and schema-field-fallback when no renderer matches. The outer Continue is
  // always safe: it reads bufferedHitlValue, adds {approved, approvedAt}, and
  // calls approveReviewTask. Renderers that own their own action surface
  // coexist fine; their inner button still works and the outer button is a
  // redundant alternate.
  const showContinueButton = isGenericObjectSchema || (isMidRunHitl && !isGroupedSetup);

  // ---------------------------------------------------------------------------
  // cinatra#3532 — THE SETUP FIELD THAT DRAWS NO CONTROL OF ITS OWN.
  //
  // This is the surface a `flow`-typed template's run page mounts
  // (`runDetailPanelKind` answers "stepper" for orchestrator/flow, and
  // `instance-screens.tsx` mounts this panel for that answer), so the Email
  // Outreach Agent's wizard is drawn HERE — not by the agentic panel the first
  // leg taught. Its setup-loop branch below submits ON CHANGE, because the
  // renderer's own button was the send. A renderer that declares no submit
  // control (`FieldRendererEntry.drawsOwnSubmit` absent)
  // therefore offered the reader nothing to press:
  // every keystroke went straight to the server and the field could not be
  // passed deliberately at all.
  //
  // THE RULE, in the product's own words: the product draws its own Continue
  // beneath a pack-drawn setup field whenever the package's rendering carries
  // no submit-action control of its own — a field control (a textarea, a
  // select, a text box) is not a submit — and that Continue passes the value
  // the renderer holds. A renderer that declares its own control keeps it and
  // the product draws nothing beside it, so no gate ever offers two Continues.
  //
  // A MID-RUN gate (its own outer Continue above) and a GROUPED-SETUP form (one
  // submit for the whole form) are untouched, and so is the generic-object
  // confirmation and a gate that resolves to no renderer at all.
  const productOwnsSetupSend =
    RendererComponent != null &&
    !isGenericObjectSchema &&
    !isMidRunHitl &&
    !isGroupedSetup &&
    entry?.drawsOwnSubmit !== true;
  // WHAT THE FIELD SHOWS WHILE ITS ANSWER IS STAGED. A field renderer is
  // CONTROLLED by the `value` prop — a controlled textarea reads it and keeps
  // no state of its own — so a staging path that changed nothing here would
  // clear the box after every keystroke and leave the Continue passing the last
  // character. Held as state, because it is drawn; keyed by the gate, so a
  // draft never seeds the next question.
  const [setupDraft, setSetupDraft] = useState<{ key: string; value: unknown } | null>(
    null,
  );
  // Refs, not state: the press below reads them synchronously in the same turn
  // the change road wrote them.
  const setupAnswerRef = useRef<
    { key: string; payload: unknown; payloadFieldName: string | undefined } | null
  >(null);
  const setupFlushRef = useRef<{ key: string; fn: () => Promise<void> } | null>(null);
  const setupPressRef = useRef(false);
  // cinatra#3532 (convergence) — THE GATE WHOSE ANSWER WAS ALREADY ACCEPTED.
  // The submit core returns without throwing for an accepted answer, for the
  // blocked outcome and for an already-resolved gate; in every one of those the
  // gate is decided, so the press is spent. Drawn state, because the control
  // reads it.
  const [setupSentKey, setSetupSentKey] = useState<string | null>(null);
  // cinatra#3532 (convergence) — THE GATE WHOSE LAST PRESS FAILED. A renderer
  // that BUFFERS (SchemaFieldRenderer's text field does not call onChange while
  // typing — it hands its value over through registerFlush alone) reaches the
  // staging road only at a flush, so a correction typed after a failed press
  // would never be staged and the retry would resend the stale value. After a
  // failure the next press asks the field again.
  const setupRetryRef = useRef<string | null>(null);
  const registerSetupFlush = useCallback((key: string, fn: () => Promise<void>) => {
    setupFlushRef.current = { key, fn };
  }, []);

  // THE ONE SUBMIT CORE OF THE SETUP-LOOP PATH (cinatra#3532). Lifted verbatim
  // out of the change road below so the product's Continue and a renderer that
  // still owns its own send submit byte-identical payloads through byte-identical
  // handling — the envelope wrap, the blocked outcome, the already-resolved
  // swallow and the replay-map notification are all this one place.
  // WHAT THE CORE ANSWERS (cinatra#3532, fix leg 3): "accepted" for an answer
  // the run took (an already-resolved gate included — the gate really is gone),
  // "blocked" for the refused outcome the surface draws its own state for. A
  // throw stays a throw. The press road needs the difference: only an ACCEPTED
  // answer sends the surface back to the run to ask what it is asking now.
  const submitSetupFieldPayload = async (
    payload: unknown,
    payloadFieldName: string | undefined,
  ): Promise<"accepted" | "blocked"> => {
    // Wrap setup-loop fallback submit with the attachment envelope.
    // Setup-* gates short-circuit inside the helper because the
    // paperclip is hidden there; for any non-setup path that
    // resolves here we mirror the envelope rather than drop a
    // pending chat-prompt attachment.
    const wrappedPayload = withAttachmentEnvelope(payload);
    try {
      const outcome = readApproveOutcome(
        await approveReviewTask(
          interruptContext.reviewTaskId,
          wrappedPayload,
          payloadFieldName,
          interruptContext.schema as Record<string, unknown> | undefined,
        ),
      );
      if (!outcome.ok) {
        // The setup loop had already moved past this field.
        // The blocked panel replaces the form — it never
        // reaches SchemaFieldRenderer's submitError line.
        setGateBlocked(outcome.blocked);
        return "blocked";
      }
      pendingAttachmentsRef.current = [];
      if (wrappedPayload && typeof wrappedPayload === "object" && !Array.isArray(wrappedPayload)) {
        onApprovalSubmitted?.(wrappedPayload as Record<string, unknown>, interruptContext.schema as Record<string, unknown> | undefined, interruptContext.xRenderer);
      }
      return "accepted";
    } catch (err) {
      const m = err instanceof Error ? err.message : "unknown";
      if (isAlreadyResolvedError(m)) return "accepted";
      throw err;
    }
  };

  // THE SEND OF A NON-SETUP GATE WHOSE FIELDS THE FALLBACK DRAWS (cinatra#4244).
  // The drawn object field owns the gate's one Continue and hands its answer
  // here. The press is the same press the Continue-only card made for this
  // gate: the run-name check, the parent's spinner while the run takes the
  // answer, and the spinner released when the send is refused or fails. A
  // failed send is told the way that card told it (a toast), because the
  // field that pressed was unmounted behind the spinner. The payload is the
  // approval with every declared answer in it (`buildSchemaFieldGatePayload`).
  // ONE SEND PER GATE AT A TIME: the field sets its own `submitting` only after
  // its flush, so two presses in one tick both reach here; the ref (keyed by
  // the gate, so the next gate on this mounted card is never refused) turns
  // the second away synchronously, as the setup press guard does.
  const schemaGateSendRef = useRef<string | null>(null);
  const submitSchemaFieldGate = async (next: unknown): Promise<void> => {
    const gateKey = interruptContext.reviewTaskId;
    if (schemaGateSendRef.current === gateKey) return;
    schemaGateSendRef.current = gateKey;
    try {
      // Built BEFORE the press is taken: an answer JSON cannot carry (a number
      // that is not finite) is refused here, the card stays, nothing is sent.
      let gatePayload: Record<string, unknown>;
      try {
        gatePayload = nameTypedText(interruptContext, buildSchemaFieldGatePayload({ schema: interruptContext.schema, next }));
      } catch (err) {
        toast.error(gateSubmitFailureText(err));
        return;
      }
      if (!(await checkRunName())) return;
      onApproved?.();
      try {
        const outcome = await submitSetupFieldPayload(gatePayload, undefined);
        if (outcome === "blocked") onApproveRejected?.();
      } catch (err) {
        onApproveRejected?.();
        toast.error(gateSubmitFailureText(err));
      }
    } finally {
      if (schemaGateSendRef.current === gateKey) schemaGateSendRef.current = null;
    }
  };

  // THE PRODUCT'S CONTINUE, PRESSED (cinatra#3532). It asks the field for its
  // value the way the renderer's own button would, then submits what the change
  // road staged — nothing more.
  const submitStagedSetupAnswer = async (key: string): Promise<void> => {
    // Reported unsendable (see `gateValidity`): the press sends nothing.
    if (gateValidity.isHeld(key)) return;
    // ONE PRESS AT A TIME, on a ref rather than the rendered `disabled` alone:
    // the flush is asynchronous and `isApproving` is React state, so two presses
    // in one tick would both reach the submit core.
    if (setupPressRef.current) return;
    // ALREADY ACCEPTED: this gate is decided and the press sends nothing.
    if (setupSentKey === key) return;
    setupPressRef.current = true;
    // THE PRESS IS DRAWN FROM ITS FIRST MOMENT (cinatra#3532, fix leg 3). The
    // renderer's flush below is awaited BEFORE anything is sent, so a state set
    // at the send alone left the control enabled and reading "Continue" for the
    // whole flush window. It is set here instead, and released once — in the
    // outer `finally` — so the press is one state from beginning to end.
    setIsApproving(true);
    try {
      // ASK THE FIELD FOR ITS VALUE — but ONLY where it has handed nothing over
      // yet. A registration cannot be withdrawn when its renderer unmounts, so a
      // gate whose renderer was replaced under it (an extension wrapper's loading
      // floor, replaced by the loaded component on the same gate key) still
      // carries the floor's flush; flushing it over an answer the reader has
      // already given would overwrite that answer with the departed renderer's
      // empty one. What is staged is the reader's own input and always wins.
      const alreadyStaged = setupAnswerRef.current;
      const retryingAfterFailure = setupRetryRef.current === key;
      if (alreadyStaged === null || alreadyStaged.key !== key || retryingAfterFailure) {
        const flush = setupFlushRef.current;
        if (flush !== null && flush.key === key) await flush.fn();
      }
      // NOTHING STAGED FOR THIS GATE: nothing is sent at all and the screen is
      // left exactly as it was — the same gate, with its own reading and its own
      // validation, and no second card minted for the field. (The server's half
      // of that rule is the guard in review-task-actions.ts, which refuses to
      // resume on a submission that records nothing.)
      const staged = setupAnswerRef.current;
      if (staged === null || staged.key !== key) return;
      // HELD AGAIN AFTER THE FLUSH (cinatra#3562): a report the renderer made
      // while the flush above was awaited holds this press; nothing is sent.
      if (gateValidity.isHeld(key)) return;
      try {
        const outcome = await submitSetupFieldPayload(
          staged.payload,
          staged.payloadFieldName,
        );
        // ACCEPTED (or blocked, or already resolved): the gate is spent.
        setupRetryRef.current = null;
        setSetupSentKey(key);
        // AND THE SURFACE GOES BACK TO THE RUN (cinatra#3532, fix leg 3). An
        // accepted answer is the moment the run moves to its next question, and
        // this surface's only road to the run is an SSE subscription that may
        // bring no further frame — so the panel is handed the answered gate's
        // own identity and re-reads the run behind it. A REFUSED gate is not
        // handed up: the card draws the blocked state for it and there is
        // nothing to advance to.
        if (outcome === "accepted") {
          // WHAT THE READER ANSWERED, kept for the read-back. The staged
          // payload is the wire shape (`{ [fieldName]: value }` for a
          // primitive field), so the reader's own value is lifted back out of
          // it here rather than re-read from the draft, which is React state
          // and need not have settled in the turn the flush above wrote it.
          const recorded =
            staged.payloadFieldName !== undefined &&
            staged.payload !== null &&
            typeof staged.payload === "object" &&
            !Array.isArray(staged.payload)
              ? (staged.payload as Record<string, unknown>)[staged.payloadFieldName]
              : staged.payload;
          onSetupAnswerAccepted?.(key, {
            fieldName: interruptContext.fieldName,
            label: resolveFieldLabel(
              hitlRendererFieldName(interruptContext.fieldName),
              (interruptContext.schema as { title?: string } | undefined)?.title,
            ),
            value: recorded,
          });
        }
      } catch (err) {
        // The next press asks the field for its value again, so a correction a
        // buffering renderer never handed over is the one that gets sent.
        setupRetryRef.current = key;
        // The staged answer is NOT cleared: the reader is still looking at their
        // own input, so the next press must be able to send it rather than
        // making them retype. It belongs to this gate alone — the key check
        // above is what keeps it off the next one.
        toast.error(gateSubmitFailureText(err));
      }
    } finally {
      setupPressRef.current = false;
      setIsApproving(false);
    }
  };

  // THE SCREEN REGISTERS; THE PAGE OWNS THE WINDOW (cinatra#3487).
  //
  // The ruling of 2026-09-14: "every step screen, the review route and every
  // lifecycle card stop mounting one". The step-by-step screen used to render a
  // mount of its own below its card; it publishes instead, and the page's chrome
  // draws the one window below this screen.
  //
  // REGISTERED ABOVE THE BLOCKED READING'S RETURN, which is what keeps this an
  // unconditional hook — and the blocked reading is exactly a screen with
  // nothing to manipulate, so it publishes `false` and the page draws no window.
  useRunWindowScreen({
    surface: "step-by-step",
    runId: runId ?? null,
    stepId: interruptContext.xRenderer ?? null,
    gateRef: interruptContext.reviewTaskId ?? null,
    canManipulate:
      !gateBlocked &&
      !isGenericObjectSchema &&
      // cinatra#2933 — the run's access decides who sees the box.
      canRespondInWindow !== false &&
      !!templateId,
    storageKey: `cinatra_hitl_assist_${templateId}_${interruptContext.xRenderer}`,
    conversation: runWindow.entries,
    promptPending: promptPending || runWindow.pending,
    onSubmit: handlePromptSubmit,
  });

  const cardBody = gateSurface !== undefined ? (
    <GateSurfaceMount
      surface={gateSurface}
      gate={interruptContext}
      submitting={isApproving}
      readPendingAttachments={() => pendingAttachmentsRef.current}
      onSend={sendGateSurfaceAnswer}
    />
  ) : (
    <>
        {/* The renderer reports this gate's validity as its own. */}
        {RendererComponent && !isGenericObjectSchema && !fallbackGateIsMalformed ? (
          <GateContinueHoldContext.Provider value={fallbackGateAsksForFields}>
          <GateBoxContext.Provider value={isSetupGateTaskId(interruptContext.reviewTaskId) ? null : putGateBox}>
          <GateValidityOwner
            renderer={RendererComponent}
            store={gateValidity}
            gateKey={setupGateKey}
            // Keyed by xRenderer AND fieldName (#810): per-field setup gates
            // share one xRenderer, and the setup loop advances fields without
            // any RUN_STARTED/RESUME frame in between, so the card never
            // unmounts. Without fieldName in the key the renderer (and its
            // internal input state, e.g. SchemaFieldRenderer's localValue)
            // survives the field advance and the previous field's typed text
            // pre-fills the next field. The key is the gate's identity,
            // `hitlGateIdentityKey`, through `setupGateIdentity`: the review
            // task is in it (cinatra#3380, a mid-run gate can repeat its
            // renderer; cinatra#3035, a later gate's renderer starts with no
            // pick; cinatra#3562, a gate of another review task with the
            // same renderer and field gets a new renderer and a new validity
            // owner, never the one that reported on the gate before it).
            key={setupGateKey}
            // The gate's REAL field identity (cinatra#2541). `fieldName` is what
            // the renderer labels itself from (resolveFieldLabel) and ids its
            // input with, so the hardcoded placeholder that used to sit here
            // labelled every per-field setup gate "Hitl Field". The interrupt's
            // own field key was already right here — it keys the remount above
            // and selects the value below. Never re-hardcode the literal: route
            // through hitlRendererFieldName, which falls back to the placeholder
            // only for interrupts that genuinely carry no field name.
            fieldName={hitlRendererFieldName(interruptContext.fieldName)}
            // A gate that declares fields is drawn from its reading's schema
            // (cinatra#4244): no bookkeeping keys, required values folded in.
            schema={fallbackGateRenderSchema ?? renderSchema}
            // An OBJECT-typed setup field gets its OWN value, not the whole
            // values envelope (cinatra#2484) — see setupFieldRendererValue.
            // The staged draft is this field's own reading while it waits for
            // the product's Continue (cinatra#3532); every other case is the
            // expression this surface always used.
            value={
              productOwnsSetupSend &&
              setupDraft !== null &&
              setupDraft.key === setupGateKey
                ? setupDraft.value
                : setupFieldRendererValue(
                    { ...interruptContext.values, ...bufferedHitlValue },
                    interruptContext.fieldName,
                    renderSchema,
                  )
            }
            onChange={
              isMidRunHitl
                ? async (next: unknown) => {
                    // Compute nextBuffered synchronously, pass to
                    // approveReviewTask (if grouped-setup immediate-submit), then setState
                    // for the visual update. Reading `bufferedHitlValue` after `setBufferedHitlValue`
                    // would read stale state because React batches updates.
                    let nextBuffered = bufferedHitlValue;
                    if (next && typeof next === "object" && !Array.isArray(next)) {
                      const newValues = next as Record<string, unknown>;
                      nextBuffered = { ...bufferedHitlValue, ...newValues };
                      // A renderer that has been replaced writes for a gate that
                      // is gone (cinatra#3380): the buffer is the gate on
                      // screen's, so that write does not reach it.
                      if (isGateOnScreen(rendererGateKey)) {
                        setBufferedHitlValue(nextBuffered); // visual update
                      }
                    }
                    if (isGroupedSetup) {
                      // Held (cinatra#3562): the form's own submit sends
                      // nothing while its report is `false`, read before and
                      // again after the run-name check.
                      if (gateValidity.isHeld(setupGateKey)) return;
                      if (!(await checkRunName())) return;
                      if (gateValidity.isHeld(setupGateKey)) return;
                      onApproved?.();
                      try {
                        let approvalPayload: Record<string, unknown> = {
                          ...nextBuffered,
                          approved: true,
                          approvedAt: new Date().toISOString(),
                        };
                        // Only a declared setup form adds an empty approval note.
                        const groupedLift = liftRendererApprovalNote(interruptContext.xRenderer);
                        approvalPayload = withAnswer(approvalPayload) as Record<string, unknown>;
                        if (groupedLift) {
                          approvalPayload = { ...approvalPayload, ...groupedLift };
                        }
                        // Wrap renderer-inline submit with the attachment
                        // envelope. The helper is a no-op on setup-* gates
                        // because the paperclip is hidden there, but guards
                        // against any non-setup grouped-form path where a
                        // chat-prompt attachment could otherwise be dropped.
                        const wrappedApprovalPayload =
                          withAttachmentEnvelope(approvalPayload) as Record<string, unknown>;
                        const outcome = readApproveOutcome(await approveReviewTask(interruptContext.reviewTaskId, wrappedApprovalPayload, undefined, interruptContext.schema as Record<string, unknown> | undefined));
                        if (!outcome.ok) {
                          // Same rollback as handleContinue: this path called
                          // `onApproved?.()` above, so the card is unmounted
                          // behind the parent's spinner until it is released.
                          onApproveRejected?.();
                          setGateBlocked(outcome.blocked);
                          return;
                        }
                        pendingAttachmentsRef.current = [];
                        onApprovalSubmitted?.(wrappedApprovalPayload, interruptContext.schema as Record<string, unknown> | undefined, interruptContext.xRenderer);
                      } catch (err) {
                        const m = err instanceof Error ? err.message : "unknown";
                        if (isAlreadyResolvedError(m)) return;
                        onApproveRejected?.();
                        throw err;
                      }
                    }
                  }
                : async (next: unknown) => {
                    // cinatra#4244 - a non-setup gate whose declared fields the
                    // fallback draws is answered as an approval, never through
                    // the setup-loop wrap below.
                    if (fallbackGateAsksForFields) {
                      await submitSchemaFieldGate(next);
                      return;
                    }
                    // Setup-loop fallback path. The SchemaFieldRenderer for
                    // primitive types (string, number, array, boolean) emits
                    // onChange(primitive). The approveReviewTask handler's
                    // setup-* branch needs either a property-keyed object plus
                    // fieldName, or an object whose keys match inputSchema.properties
                    // for grouped forms. A bare primitive matches neither and
                    // silently drops the input, causing the same gate to repeat
                    // forever. The interrupt fieldName is surfaced in
                    // interruptContext; when present and the value is primitive,
                    // wrap as { [fieldName]: value } and pass fieldName so the
                    // single-field path in the handler runs.
                    // An object-typed setup input emits the whole object; it
                    // still belongs under `fieldName` (cinatra#2484).
                    const setupFieldName = (interruptContext as { fieldName?: string }).fieldName;
                    const { payload, payloadFieldName } = wrapPrimitiveSetupPayload(
                      setupFieldName,
                      next,
                      {
                        objectTypedField:
                          (interruptContext.schema as { type?: string } | undefined)?.type
                            === "object",
                      },
                    );
                    if (productOwnsSetupSend) {
                      // cinatra#3532 — STAGE, do not send. The Continue beneath
                      // the field is this field's send, and it submits exactly
                      // this payload through the same core below.
                      setupAnswerRef.current = {
                        key: setupGateKey,
                        payload,
                        payloadFieldName,
                      };
                      // …and the field goes on showing what the reader typed.
                      setSetupDraft({ key: setupGateKey, value: next });
                      return;
                    }
                    // A renderer that draws its own submit, or a grouped form
                    // (cinatra#3562): its own press sends nothing while its
                    // report is `false`.
                    if (gateValidity.isHeld(setupGateKey)) return;
                    await submitSetupFieldPayload(payload, payloadFieldName);
                  }
            }
            context={context}
            mode="edit"
            // A suggestion applied by a replaced renderer is no answer to the
            // gate on screen either (cinatra#3380).
            onApply={(suggestions: Record<string, unknown>) => {
              if (isGateOnScreen(rendererGateKey)) handleApply(suggestions);
            }}
            aiSuggestions={aiSuggestions}
            // cinatra#3532 — where the product owns the send, the renderer's own
            // submit is not drawn inside the field (the shared props contract
            // says a renderer that draws its own Continue must skip it), and the
            // product's Continue asks the field for its value through the same
            // flush the renderer's own button would have used. A boolean field
            // on a mid-run gate is told the same (cinatra#4310): the outer
            // Continue below is that gate's one control.
            hideSubmit={
              productOwnsSetupSend ||
              midRunBooleanFieldHidesSubmit({
                isMidRun: isMidRunHitl,
                isGroupedSetup,
                fieldSchema: renderSchema,
              })
            }
            registerFlush={
              productOwnsSetupSend
                ? (fn: () => Promise<void>) => registerSetupFlush(setupGateKey, fn)
                : undefined
            }
          />
          </GateBoxContext.Provider>
          </GateContinueHoldContext.Provider>
        ) : !isGenericObjectSchema ? (
          <p className="text-sm text-muted-foreground">
            Waiting for input — no renderer configured for this step.
          </p>
        ) : null}

        {/* cinatra#3532 — the product's Continue for a setup field whose
            renderer declares no submit control of its own: the same control the
            card draws, beneath the field, passing the value the renderer holds.
            Mutually exclusive with the outer Continue below, which is drawn only
            for a generic-object confirmation or a mid-run gate. */}
        {productOwnsSetupSend ? (
          <SetupFieldContinue
            submitting={isApproving}
            alreadySent={setupSentKey === setupGateKey}
            blocked={gateReportedInvalid}
            onContinue={() => submitStagedSetupAnswer(setupGateKey)}
          />
        ) : null}

        {showContinueButton && (
          <div className="flex justify-end pt-2 border-t border-line">
            {/* cinatra#3380: held while the gate's declared renderer value is unwritten. */}
            <Button
              size="sm"
              // Unavailable while the gate's renderer reports its value
              // unsendable (cinatra#3562), while the gate's declared renderer
              // value is unwritten (cinatra#3380).
              disabled={
                isApproving ||
                gateReportedInvalid ||
                continueAwaitsRendererValue
              }
              onClick={handleContinue}
              className="gap-1.5"
            >
              {isApproving ? "Continuing…" : "Continue"}
              <ArrowRight className="h-3.5 w-3.5" />
            </Button>
          </div>
        )}
    </>
  );

  // The gate is gone. Draw the state the surface already draws for it and
  // nothing else: no form to submit into, no framework text, no bare toast.
  if (gateBlocked) {
    return (
      <Card>
        <CardContent className="p-6">
          <ReviewGateBlocked reason={gateBlocked} />
        </CardContent>
      </Card>
    );
  }

  return (
    <>
    <Card data-hitl-output={isOutputHitl ? "true" : undefined}>
      <CardContent className="flex flex-col gap-4 p-6">{cardBody}</CardContent>
    </Card>
    {/* NO WINDOW HERE (cinatra#3487): the page's chrome draws the one window
        below this screen; this screen registered what it is and what it lends
        above. */}
    </>
  );
}

// ---------------------------------------------------------------------------
// FailedCard — Failed state
// ---------------------------------------------------------------------------

/** The launcher "Start fresh" opens: the run's own launch base when it has
 *  one, which is `/personal` for a user-anchored run (cinatra#3786). */
function startFreshPath(agentId: string, launchBase?: string | null): string {
  return launchBase
    ? buildAgentWorkspacePath(agentId, { scopeBase: launchBase })
    : `/agents/${agentId}/new`;
}

function FailedCard({
  agentId,
  errorMessage,
  launchBase,
}: {
  agentId: string;
  errorMessage: string | null;
  launchBase?: string | null;
}) {
  const router = useRouter();
  return (
    <Card>
      <CardContent className="flex flex-col gap-4 p-6">
        <div className="flex flex-col gap-1">
          <span className="text-sm font-semibold text-foreground">Run failed</span>
          {errorMessage && (
            <p className="text-sm leading-6 text-muted-foreground">{errorMessage}</p>
          )}
        </div>
        <div>
          <Button
            variant="outline"
            size="sm"
            onClick={() => router.push(startFreshPath(agentId, launchBase))}
          >
            Start fresh
          </Button>
        </div>
      </CardContent>
    </Card>
  );
}

// ---------------------------------------------------------------------------
// CancelledCard — Stopped state (hard cancel, not user-paused)
// ---------------------------------------------------------------------------

function resumeErrorMessage(error: string): string {
  return error === CHOICE_STOP_RESUME_REFUSAL || error === DECISION_STOP_RESUME_REFUSAL
    ? error
    : "Could not resume this run. Try again or start fresh.";
}

function CancelledCard({
  runId,
  agentId,
  canResume,
  launchBase,
}: {
  runId: string;
  agentId: string;
  /** Null until the server has answered: the card then says neither. */
  canResume: boolean | null;
  launchBase?: string | null;
}) {
  const router = useRouter();
  const [isPending, startTransition] = useTransition();

  const description = canResume
    ? "You stopped this run during review. You can resume from the last checkpoint or start fresh."
    : canResume === false
      ? "You stopped this run mid-execution. Start a fresh run to continue."
      : null;

  const handleResume = () =>
    startTransition(async () => {
      try {
        const r = await followRunAfterItsEnd(runId, () => resumeStoppedOrchestratorAction(runId));
        if (!r.ok) {
          if (r.error === "no-context") {
            toast.error(
              "This run can't be resumed. Start a fresh run instead.",
            );
          } else {
            toast.error(resumeErrorMessage(r.error));
          }
        }
      } catch {
        toast.error("Could not resume this run. Try again or start fresh.");
      }
    });

  const handleStartFresh = () => {
    router.push(startFreshPath(agentId, launchBase));
  };

  return (
    <Card>
      <CardHeader>
        <CardTitle className="text-sm font-semibold text-foreground">
          Run stopped
        </CardTitle>
        {description && (
          <CardDescription className="text-sm leading-6 text-muted-foreground">
            {description}
          </CardDescription>
        )}
      </CardHeader>
      <CardContent className="flex flex-col gap-4 p-6 pt-0">
        <div className="flex items-center gap-2">
          {canResume && (
            <Button size="sm" disabled={isPending} onClick={handleResume}>
              {isPending ? (
                <>
                  <Loader2 className="mr-2 h-4 w-4 animate-spin" />
                  Resuming…
                </>
              ) : (
                "Resume"
              )}
            </Button>
          )}
          <Button
            variant="outline"
            size="sm"
            disabled={isPending}
            onClick={handleStartFresh}
          >
            Start fresh
          </Button>
        </div>
      </CardContent>
    </Card>
  );
}

// ---------------------------------------------------------------------------
// StepperColumn helper — THE run detail's step rail (cinatra#2739)
//
// This column is the ONE step rail on a flow/orchestrator run detail. It used to
// be the second: the screen mounted the page-level `RunStepRailPanel` beside the
// panel, and both drew the same policy-step spine (both project it through
// `buildRunStepperSteps`), so the run detail showed five steps twice, side by
// side. Owner ruling 2026-08-14: exactly one column.
//
// WHY THIS ONE SURVIVED — verified in code, not assumed. Its `activeStep`,
// `isPaused`, `isResuming` and `status` come from the panel's LIVE run stream
// state; the ⓘ tooltip, the completed-step replay click, the active-step exit
// click and the dev stepper are all client handlers wired to that state. A
// server-rendered rail cannot carry any of it. What the page rail owned that
// this one did not — the review DEEP LINKS (gates, verifications, lifecycle
// decisions) — travels down as `railExtras` and renders through the SAME
// `RailExtraEntry` component the page rail uses. So the surviving rail carries
// the union.
// ---------------------------------------------------------------------------

function StepperColumn({
  stepperSteps,
  activeStep,
  status,
  isPaused = false,
  isResuming = false,
  devStepperMode = false,
  onDevStepClick,
  onCompletedStepClick,
  onActiveStepClick,
  railExtras = EMPTY_RAIL_EXTRAS,
  reviewHrefBase = "",
}: {
  stepperSteps: StepperStep[];
  activeStep: number;
  status: string;
  isPaused?: boolean;
  isResuming?: boolean;
  devStepperMode?: boolean;
  onDevStepClick?: (step: StepperStep) => void;
  // Read-only HITL replay — invoked when the user clicks a completed step (s.index < activeStep)
  // so the parent can open the read-only replay surface. Takes precedence over
  // dev preview-run; never both.
  onCompletedStepClick?: (step: StepperStep) => void;
  // Read-only HITL replay — invoked when the user clicks the active step while in replay
  // mode, allowing them to exit replay and return to the live HITL gate.
  onActiveStepClick?: (step: StepperStep) => void;
  // The merged rail's NON-spine entries (cinatra#2739): review gates, their
  // verifications, and lifecycle policy decisions — the rows that carry the
  // deep links into the run-embedded review surface.
  railExtras?: readonly RunStepRailEntry[];
  reviewHrefBase?: string;
}) {
  const isLoadingStatus =
    status === "running" || status === "pending_input" || status === "queued";

  // Nothing to draw ⇒ NO rail element at all. The dev-preview child panel mounts
  // this component with an empty step list, and an empty rail element would put
  // a second `data-run-step-rail` in the DOM — the very defect this closes.
  if (stepperSteps.length === 0 && railExtras.length === 0) return null;

  // A review gate that stands in a declared step's place is drawn THERE, with
  // its verification after it; only the rest trail the spine (cinatra#3035).
  const { onSpine, trailing } = splitRailExtrasAtSpine(railExtras);

  return (
    <TooltipProvider delayDuration={200}>
      <div
        data-run-step-rail=""
        data-conformance-id="run-step-rail"
        data-action="open-run-step -> step-detail"
        aria-label="Agent run steps"
        className="flex w-[196px] shrink-0 flex-col pt-1"
      >
        <Stepper
          value={activeStep}
          orientation="vertical"
          indicators={{ completed: <Check className="h-3 w-3" /> }}
        >
          <StepperNav>
            {stepperSteps.map((s, i) => {
              const isActive = s.index === activeStep;
              const isCompleted = s.index < activeStep;
              const isLoading = isActive && (isLoadingStatus || isResuming);
              const isLast = i === stepperSteps.length - 1 && trailing.length === 0;
              const inPlace = onSpine.filter((entry) => entry.onStep === s.stepNumber);
              if (inPlace.length > 0) {
                // ONE LIVE ROW PER STEP (cinatra#3035). Several gates may stand
                // in one step's place (one pause opens one gate per artifact,
                // all pending at first). Only the step's first unsettled entry
                // takes the step's own value, so it alone can be the active row,
                // as on the run-frame rail; every other entry takes a value of
                // its own a fraction past the step, so no two rows share a
                // value, and the one the run is past reads completed and the one
                // still to come reads inactive.
                const current = inPlace.findIndex(
                  (entry) => entry.status !== "resolved" && entry.status !== "completed",
                );
                return inPlace.map((entry, j) => (
                  <StepperItem
                    key={entry.key}
                    step={j === current ? s.index : s.index + (j + 1) / (inPlace.length + 1)}
                    completed={
                      entry.status === "resolved" ||
                      entry.status === "completed" ||
                      s.index < activeStep
                    }
                    className="items-start !flex-none"
                  >
                    <RailExtraEntry
                      entry={entry}
                      reviewHrefBase={reviewHrefBase}
                      displayStep={s.index}
                    />
                    {!(isLast && j === inPlace.length - 1) && (
                      <StepperSeparator className={RUN_PAGE_RAIL_SEP_CLASS} />
                    )}
                  </StepperItem>
                ));
              }
              const showPauseIcon = isPaused && !isCompleted && !isResuming;
              // The replay affordance this row actually carries — asserted by
              // the single-rail regression test (cinatra#2739).
              const replayAffordance = isCompleted && onCompletedStepClick
                ? "open"
                : isActive && onActiveStepClick
                  ? "exit"
                  : undefined;
              return (
                <StepperItem
                  key={s.index}
                  step={s.index}
                  completed={isCompleted}
                  loading={isLoading}
                  disabled={devStepperMode ? false : s.index > activeStep}
                  // NOTHING RESERVES A SLOT FOR THE MARK (cinatra#3225 items 2
                  // and 3, fix leg 10). The mark stands between two rows as a
                  // sibling in normal flow, carrying the drawing's own 4px above
                  // and 4px below; leg 9's pair box reserved a 16px slot the
                  // drawing does not draw, and on a wrapped row the mark landed
                  // inside the row's own box. `items-start` is the COLUMN's
                  // cross axis — the row and the mark line up on the left — and
                  // is not the row's own `align-items`, which the shared row
                  // class states as the drawing does.
                  className="items-start !flex-none"
                >
                  <div
                    className="flex items-center gap-1"
                    data-rail-kind="step"
                    data-rail-step-number={s.stepNumber}
                    data-rail-status={isCompleted ? "completed" : isActive ? "pending" : "upcoming"}
                    data-rail-replay={replayAffordance}
                  >
                    <StepperTrigger
                      className={RUN_PAGE_RAIL_ROW_CLASS}
                      // THE ROW IS WHERE THE RAIL'S STATE IS MARKED
                      // (cinatra#3449), in the rail's one vocabulary and
                      // derived as the rail's other rows derive it
                      // (`run-step-rail-extra-entry`): a step still ahead is
                      // not reached, a completed one is settled. This mount's
                      // spine rows carried no mark at all, so a reading of THIS
                      // rail answered for its trailing entries only.
                      data-run-surface-rail-step=""
                      data-run-surface-rail-reached={isCompleted || isActive ? "true" : "false"}
                      data-run-surface-rail-settled={isCompleted ? "true" : "false"}
                      data-run-surface-rail-selected={isActive ? "true" : "false"}
                      aria-label={`${s.index} ${s.label}`}
                      // Read-only HITL replay — completed steps open replay; active step exits replay.
                      tabIndex={isCompleted || (isActive && onActiveStepClick) ? 0 : -1}
                      onClick={
                        isCompleted && onCompletedStepClick
                          ? () => onCompletedStepClick(s)
                          : isActive && onActiveStepClick
                            ? () => onActiveStepClick(s)
                            : devStepperMode && onDevStepClick
                              ? () => onDevStepClick(s)
                              : undefined
                      }
                    >
                      <StepperIndicator className={RUN_PAGE_RAIL_INDICATOR_CLASS}>
                        {showPauseIcon ? <Pause className="h-3 w-3" /> : s.index}
                      </StepperIndicator>
                      <StepperTitle className={RUN_PAGE_RAIL_TITLE_COLOUR_CLASS}>
                        {s.label}
                      </StepperTitle>
                    </StepperTrigger>
                    {s.description && (
                      <Tooltip>
                        <TooltipTrigger asChild>
                          <span
                            role="button"
                            tabIndex={-1}
                            data-rail-step-info=""
                            className="shrink-0 text-muted-foreground/50 hover:text-muted-foreground transition-colors cursor-default"
                            onClick={(e) => e.stopPropagation()}
                          >
                            <Info className="h-3.5 w-3.5" />
                          </span>
                        </TooltipTrigger>
                        <TooltipContent side="right" className="max-w-[220px] whitespace-normal text-left">
                          {s.description}
                        </TooltipContent>
                      </Tooltip>
                    )}
                  </div>
                  {!isLast && <StepperSeparator className={RUN_PAGE_RAIL_SEP_CLASS} />}
                </StepperItem>
              );
            })}
            {/* The merged rail's trailing rows (cinatra#2739) — review gates,
                their verifications, and lifecycle policy decisions. These are
                the DEEP LINKS the page-level rail used to be mounted for; they
                render here through the shared `RailExtraEntry`, which is why
                retiring that second mount loses nothing. They trail the spine
                in the exact order `buildRunStepRail` sorted them into. */}
            {trailing.map((entry, i) => {
              const displayStep = stepperSteps.length + i + 1;
              const isLast = i === trailing.length - 1;
              return (
                <StepperItem
                  key={entry.key}
                  step={displayStep}
                  completed={entry.status === "completed" || entry.status === "resolved"}
                  data-rail-skipped={entry.status === "skipped" ? "true" : undefined}
                  // NOTHING RESERVES A SLOT FOR THE MARK (cinatra#3225 items 2
                  // and 3, fix leg 10). The mark stands between two rows as a
                  // sibling in normal flow, carrying the drawing's own 4px above
                  // and 4px below; leg 9's pair box reserved a 16px slot the
                  // drawing does not draw, and on a wrapped row the mark landed
                  // inside the row's own box. `items-start` is the COLUMN's
                  // cross axis — the row and the mark line up on the left — and
                  // is not the row's own `align-items`, which the shared row
                  // class states as the drawing does.
                  className="items-start !flex-none"
                >
                  <RailExtraEntry
                    entry={entry}
                    reviewHrefBase={reviewHrefBase}
                    displayStep={displayStep}
                  />
                  {!isLast && <StepperSeparator className={RUN_PAGE_RAIL_SEP_CLASS} />}
                </StepperItem>
              );
            })}
          </StepperNav>
        </Stepper>
      </div>
    </TooltipProvider>
  );
}

// ---------------------------------------------------------------------------
// ReadOnlyHitlReplay — Read-only HITL replay
// Read-only replay surface for completed HITL gates. Four states:
//   - loading: Loader2 spinner + "Loading submission…"
//   - error:   "Couldn't load this submission. Refresh to retry."
//   - empty:   "No captured submission for this step" (submittedValues === null)
//   - loaded:  fieldRendererRegistry rendered with mode="view" inside <fieldset disabled>
// Copy strings are LOCKED — do not edit without design sign-off.
// ---------------------------------------------------------------------------

/** The stored answer or result of one finished step, ready to draw (cinatra#7474). */
export type DeclaredStepReplay = {
  submittedValues: Record<string, unknown>;
  replayFacts?: Record<string, string>;
  schema: Record<string, unknown> | undefined;
  xRenderer: string | undefined;
};

export function ReadOnlyHitlReplay(props: {
  replayFacts?: Record<string, string>;
  submittedValues: Record<string, unknown> | null;
  xRenderer: string | undefined;
  schema: Record<string, unknown> | undefined;
  isLoading: boolean;
  error: string | null;
  runId: string;
  templateId: string;
}) {
  useRuntimeFieldRendererBindings(Boolean(props.xRenderer && props.schema));
  if (props.isLoading) {
    return (
      <div
        className="soft-panel flex items-center gap-2 py-6 text-sm text-muted-foreground"
        aria-busy="true"
        aria-live="polite"
      >
        <Loader2 className="h-4 w-4 animate-spin" />
        <span>Loading submission…</span>
      </div>
    );
  }
  if (props.error) {
    return (
      <div className="soft-panel py-6 text-sm text-destructive">
        Couldn&rsquo;t load this submission. Refresh to retry.
      </div>
    );
  }
  if (props.submittedValues === null) {
    return (
      <div className="soft-panel py-6 text-sm text-muted-foreground">
        No captured submission for this step
      </div>
    );
  }

  const form = readSchemaFieldGateForm({
    schema: props.schema,
    values: props.replayFacts ?? {},
    replayAnswers: props.submittedValues,
    reviewTaskId: "replay",
  });
  const decision = form?.fields.find(field => field.kind === "decision");
  if (form && decision) {
    const answer = props.submittedValues[decision.name];
    const messages = translateFormStepToA2Ui(a2uiGateSurfaceId(props.runId, "replay"), form);
    if (messages && typeof answer === "string" && decision.options.some(option => option.value === answer)) {
      return (
        <Card>
          <CardContent className="flex flex-col gap-4 p-6">
            <DecidedGateSurface
              frames={messages.map(message => readA2UiFrame(message, props.runId))}
              decision={answer}
            />
          </CardContent>
        </Card>
      );
    }
  }

  // schema_snapshot is persisted. Use the field-renderer path (mode="view"
  // inside <fieldset disabled>) when both xRenderer and schema are available.
  // Older rows (schema_snapshot IS NULL) fall through to key-value.
  if (props.xRenderer && props.schema) {
    const fieldSchema: Record<string, unknown> = {
      ...props.schema,
      "x-renderer": props.xRenderer,
    };
    const ctx: FieldRendererContext = {
      connectedApps: [],
      allFieldValues: props.submittedValues,
      runId: props.runId,
      templateId: props.templateId,
      xRenderer: props.xRenderer,
    };
    const entry = fieldRendererRegistry.resolve(
      HITL_PLACEHOLDER_FIELD_NAME,
      fieldSchema,
      ctx,
    );
    const RendererComponent = entry?.renderer;
    // Where the generic form draws the question, its schema is read as the live
    // gate reads it (cinatra#4244, cinatra#5988): only the fields the agent
    // declared. A step that declared none has nothing to draw as a form, and a
    // bare value is not told apart in the stored answer: both take the
    // key-value road below.
    const asked = RendererComponent === SchemaOnlyFloorRenderer ? readSchemaFieldGate(props.schema) : null;
    if (RendererComponent && (asked === null || asked.kind === "fields")) {
      const { "x-renderer": _xr, ...renderSchema } =
        asked !== null ? { "x-renderer": undefined, ...asked.renderSchema } : fieldSchema;
      void _xr;
      return (
        <Card>
          <CardContent className="flex flex-col gap-4 p-6">
            <fieldset disabled>
              <RendererComponent
                // Read-only replay of an ALREADY-SUBMITTED gate: this surface
                // reads a persisted `{submittedValues, schemaSnapshot}` row and
                // no field name is captured on it, so unlike the live gate above
                // there is no real identity to pass (cinatra#2541). The
                // placeholder is therefore correct here — and
                // `resolveFieldLabel`'s placeholder guard keeps it from
                // surfacing as "Hitl Field": the label falls back to the
                // snapshot's schema title, then to a neutral label.
                fieldName={HITL_PLACEHOLDER_FIELD_NAME}
                schema={renderSchema}
                // A text shown for reading was not sent back, so it comes from the question.
                value={{ ...props.submittedValues, ...props.replayFacts }}
                disabled={true}
                mode="view"
                // Nothing is sent from an answered question, so no renderer
                // draws a Continue here (design: a resolved gate is read-only).
                hideSubmit
                onChange={() => undefined}
                context={ctx}
              />
            </fieldset>
          </CardContent>
        </Card>
      );
    }
  }

  // Fallback: key-value summary for older submissions (schema_snapshot IS NULL)
  // or when no renderer is registered for this xRenderer.
  const displayEntries = visibleReplayEntries(props.submittedValues);

  if (displayEntries.length === 0) {
    return (
      <div className="soft-panel py-6 text-sm text-muted-foreground">
        No captured submission for this step
      </div>
    );
  }

  return (
    <div className="soft-panel flex flex-col gap-3 p-4">
      {displayEntries.map(([key, val]) => (
        <div key={key} className="flex flex-col gap-0.5">
          <span className="text-xs font-medium text-muted-foreground capitalize">
            {key.replace(/([A-Z])/g, " $1").trim()}
          </span>
          <span className="text-sm text-foreground break-words">
            {typeof val === "string" ? val : JSON.stringify(val)}
          </span>
        </div>
      ))}
    </div>
  );
}

// ---------------------------------------------------------------------------
// DevPreviewRecommendationRow (cinatra#2148 finding 2; poll retired by #2568 AC-1)
//
// The Dev-Stepper child preview consults the run-start recommendation hold, so a
// preview run whose checkpoint fires PARKS at pending_input instead of
// dispatching. Without a decision affordance the embedded card would sit on
// "Queueing agent…" forever, so the dev preview mounts the hold card. Renders
// NOTHING for an unheld preview, which is every preview that did not park — so
// the unheld path is visually byte-unchanged.
//
// IT MIRRORED THE PANEL'S 4-SECOND POLL, AND FOLLOWS IT INTO RETIREMENT.
// `RecommendationHoldCard` resolves the same authoritative action on mount, on
// focus and when its own decision lands. That covers this surface exactly: the
// preview run is created BEFORE this row mounts and the create result already
// reports whether it parked, so the hold is never "not there yet"; and the only
// transition out of the hold is the confirm/skip taken IN the row, which the
// card is told about directly. `wireRef` is null here on purpose — the embedded
// `OrchestratorStepperPanel` beside this row already owns the child run's SSE
// subscription, and a second EventSource for the same run would buy nothing.
// ---------------------------------------------------------------------------
function DevPreviewRecommendationRow({
  runId,
  agentPackageName,
}: {
  runId: string;
  agentPackageName: string;
}) {
  return (
    <LifecycleCardSurfaceProvider host="run_card">
      <RecommendationHoldCard
        runId={runId}
        agentPackageName={agentPackageName}
        wireRef={null}
      />
    </LifecycleCardSurfaceProvider>
  );
}

// ---------------------------------------------------------------------------
// OrchestratorStepperPanel (main component)
// ---------------------------------------------------------------------------

export function OrchestratorStepperPanel(props: OrchestratorStepperPanelProps) {
  const {
    runId,
    initialStatus,
    initialError: _initialError,
    agUiEnabled,
    agentPackageName,
    inputParams,
    stepperSteps,
    agentId,
    templateId,
    templateName = "",
    embedMode = false,
    submissionMap: initialSubmissionEntries = EMPTY_SUBMISSION_ENTRIES,
    policySteps,
    railExtras = EMPTY_RAIL_EXTRAS,
    reviewHrefBase = "",
    initialReviewGate,
    canRespondInWindow,
    inputStepInRail = false,
    railDrawsTheFrame = false,
    stepReplays,
    launchBase,
  } = props;
  // The step the reader opened on the page's rail, when it has a stored answer.
  const chosenStep = useRunStepSelection()?.selected;
  const openedStep = chosenStep ? stepReplays?.[chosenStep] : undefined;

  // THE RAIL THIS PANEL DRAWS, AND WHEN IT DOES NOT (cinatra#3478).
  //
  // `StepperColumn` below is THE step rail on this branch (cinatra#2739), and
  // it was drawn unconditionally. The run surface's own frame draws a rail
  // column too — whenever the screen hands it a rail step: a schedule, an
  // input form, the gate the run is stopped at, the run's own record — and
  // that column is NOT the page-level rail the 2739 answer stands down. So a
  // run carrying any of those drew two live rail columns side by side, which
  // is what three run pages photographed on 2026-09-13.
  //
  // THE FRAME'S COLUMN IS THE ONE THAT SURVIVES, and it is not a preference:
  // the frame swaps its right-hand slot for the surface of a step that owns
  // one, so a rail drawn inside that slot — this one — disappears the moment
  // such a step is selected. The rows this column would have drawn are drawn
  // in the frame's column by the page-level rail, which the screen mounts
  // there for exactly this branch (`screenDrawsPageRail`).
  const railFrameDrawsTheRail = useRunSurfaceRailFrame();

  const router = useRouter();

  // SOURCE B binding registration (cinatra#151 Stage 5): fetch + register the
  // bindings of RUNTIME-installed agent packages; re-renders on arrival so
  // registry resolution + classifyMidRunHitl pick them up.
  useRuntimeFieldRendererBindings();

  // Completed-step replay state.
  // initialSubmissionEntries is server-rendered (instance-screens.tsx) so first
  // paint after reload has data without a client fetch. liveSubmissionMap
  // tracks the same data plus refetch results on interrupt-clear transitions.
  // Entries array (not Map) crosses the RSC/server-action boundary reliably.
  const [replayStepIndex, setReplayStepIndex] = useState<number | null>(null);
  const [liveSubmissionMap, setLiveSubmissionMap] =
    useState<Map<number, SubmissionMapEntry>>(() => new Map(initialSubmissionEntries));
  const liveSubmissionMapRef = useRef(liveSubmissionMap);
  liveSubmissionMapRef.current = liveSubmissionMap;
  const [replayLoading, setReplayLoading] = useState<boolean>(false);
  const [replayError, setReplayError] = useState<string | null>(null);

  // Sync server-rendered prop to state when the prop reference changes
  // (e.g. parent re-renders with a fresh entries array). The first-paint
  // hydration is also handled by the initial useState value above.
  useEffect(() => {
    setLiveSubmissionMap(new Map(initialSubmissionEntries));
  }, [initialSubmissionEntries]);

  // Mount-time pre-fetch: covers the case where the page was
  // loaded before any submissions existed (SSR map is empty) and the user
  // later navigates back to a run that now has completed steps. Without this,
  // clicking a completed step always shows "Loading submission…" for a
  // same-session run because onApprovalSubmitted already populated the map
  // in memory — but if the page is refreshed mid-run, that in-memory state
  // is lost and only the (now empty) SSR map remains.
  // The fetch is gated on: non-queued status (implies ≥1 submission possible),
  // empty SSR map, and at least one xRenderer step in the policy.
  const mountPreFetchFiredRef = useRef(false);
  useEffect(() => {
    if (mountPreFetchFiredRef.current) return;
    mountPreFetchFiredRef.current = true;
    if (!runId || !agentPackageName || !policySteps) return;
    if (initialSubmissionEntries.length > 0) return; // SSR already has data
    if (!(policySteps as ReadonlyArray<{ xRenderer?: string }>).some((s) => Boolean(s.xRenderer))) return;
    buildSubmissionMapByStepIndex(
      runId,
      agentPackageName,
      policySteps,
      stepperSteps.map((s) => ({ index: s.index, stepNumber: s.stepNumber })),
    )
      .then((entries) => { if (entries.length > 0) setLiveSubmissionMap(new Map(entries)); })
      .catch((e) => console.warn("[OrchestratorStepperPanel] mount pre-fetch failed", e));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const [devStepperMode, setDevStepperMode] = useState(false);

  useEffect(() => {
    setDevStepperMode(localStorage.getItem("__cinatra_dev_bypass_step_gates") === "true");
    const handleStorage = (e: StorageEvent) => {
      if (e.key === "__cinatra_dev_bypass_step_gates") {
        setDevStepperMode(e.newValue === "true");
      }
    };
    window.addEventListener("storage", handleStorage);
    return () => window.removeEventListener("storage", handleStorage);
  }, []);

  // Dev-mode inline preview: when user clicks a step in dev stepper view, we
  // spawn a fresh run of that step's child agent and render its stage card
  // inline (replacing the parent's stage card) so the parent's stepper stays
  // visible alongside. The HITL prompt window naturally renders to the parent
  // page's <main> portal target — outside the embedded panel.
  const [devActiveChild, setDevActiveChild] = useState<{
    stepIndex: number;
    label: string;
    runId: string;
    templateId: string;
    agentSlug: string;
    templateName: string;
    packageName: string;
    agUiEnabled: boolean;
    /** cinatra#2148: the preview PARKED at the run-start recommendation hold,
     * so it is pending_input awaiting the chip-row decision — not queued. */
    held: boolean;
  } | null>(null);
  const [devLoading, setDevLoading] = useState(false);

  // Reset the dev preview if the user toggles dev mode off.
  useEffect(() => {
    if (!devStepperMode) {
      setDevActiveChild(null);
      setDevLoading(false);
    }
  }, [devStepperMode]);

  const handleDevStepClick = useCallback(async (step: StepperStep) => {
    // Self-owned HITL steps (e.g. step 0 StartNode "Setup" or InputMessageNode
    // gates with no backing AgentNode) have no childAgentPackageName because
    // the parent agent renders them directly. For dev preview, fall back to
    // spawning a fresh run of the parent itself — its own renderer will draw
    // the form. createAgentRunPendingInput always creates an independent
    // AgentRun row, so the existing parent run is unaffected.
    const previewPackageName = step.childAgentPackageName ?? agentPackageName;
    if (!previewPackageName) {
      toast.info("This step has no preview target (no child agent and no parent package name available).");
      return;
    }
    setDevLoading(true);
    setDevActiveChild(null);
    try {
      const result = await startDevChildPreviewRun(previewPackageName);
      if (result.ok) {
        setDevActiveChild({
          stepIndex: step.index,
          label: step.label,
          runId: result.runId,
          templateId: result.templateId,
          agentSlug: result.agentSlug,
          templateName: result.templateName,
          packageName: result.packageName,
          agUiEnabled: result.agUiEnabled,
          held: result.heldForRecommendation === true,
        });
      } else {
        toast.error(`Could not start dev preview: ${result.error}`);
      }
    } finally {
      setDevLoading(false);
    }
  }, [agentPackageName]);

  const streamEnabled = agUiEnabled === true;
  const stream = useAgUiRunStream(runId, {
    enabled: streamEnabled,
    initialStatus,
  });
  // THE STATUS THIS PAGE DRAWS (cinatra#3007, fix leg 9).
  //
  // It was `stream.status`, raw. cinatra#3046 established why that is wrong for
  // exactly one shape and wrote the rule that corrects it — a run parked on its
  // produced output's review announces nothing, so the stream's last word stays
  // `running` for the whole park — and gave the rule to the conversation's
  // panel, which had a tick of its own to read the row with. This surface had
  // none, so it kept the raw reading: it drew a working run through the whole of
  // a park, and the ONE shared review-slot reader below never took a single
  // look, because that reader looks only under `completed` or the parked status
  // and this page reported neither. The eighth graded reading measured it as an
  // absence with its own window: no run page swapped its review card in, in
  // either run, across 899 s, while the page followed the run onto its next step.
  //
  // So the row is read for exactly the window in which the stream cannot speak,
  // and the same pure resolver both surfaces already share decides when it may
  // overrule. Nothing else about this panel's reading of the stream changes.
  const streamedStatus = stream.status;
  const { rowStatus, rowProducedReviewPark, heardFromRun } = useRunRowWatch(runId, {
    enabled: runStreamMayBeMute(streamEnabled, streamedStatus),
    starts: stream.starts,
  });
  const status = resolveRunSurfaceStatus({
    streamEnabled,
    streamedStatus,
    // This surface has no poll-derived status of its own: the stream IS its
    // fallback, so `resolveStreamFirst` inside the resolver returns exactly the
    // reading this line had before.
    polledStatus: streamedStatus,
    rowStatus,
  });
  const interruptContext = stream.interruptContext;
  const rawError = stream.error ?? _initialError;
  const runError = (rawError && readPassthroughStepRefusal(rawError)?.sentence) ?? rawError;

  // Review consensus #3: belt-and-suspenders against stale SSE interrupt data.
  // When the run is stopped, suppress any lingering interruptContext so the
  // state-machine ordering (stopped > pending_approval) can never be bypassed
  // by a late-arriving SSE frame after Cancel.
  const streamInterruptContext =
    status === "stopped" ? null : interruptContext;

  // -------------------------------------------------------------------------
  // cinatra#3532 (fix leg 3) — THE ANSWERED SETUP GATE GIVES WAY TO THE
  // QUESTION THE RUN IS ASKING NOW.
  //
  // This surface had no road back to the run. Its gate comes from
  // `useAgUiRunStream` alone, which is an SSE subscription and nothing else —
  // its result carries no poll, no re-read and no handle a caller could turn —
  // so when the product's Continue beneath a pack-drawn setup field was
  // accepted, the panel asked the run nothing and went on drawing whatever gate
  // the last frame left, which is the gate that was just answered.
  //
  // THE ROAD IS THE ONE `agentic-run-panel.tsx` ALREADY TAKES, mirrored here:
  // that surface holds the answered gate (`answeredGateLedgerRef`, armed by
  // its own gate submit) and re-reads the run on a tick (`refetchDerivedContext`
  // on its 5s pending-approval schedule), through the run's own read whose
  // `hitlContext` is the shared `HitlGateContext` shape.
  //
  // WHAT IS HELD IS THE GATE'S IDENTITY, NOT THE RENDERER'S: sequential setup
  // fields share one xRenderer, so a renderer-keyed hold could not tell the
  // answered question from the next one. The hold is released when a gate of
  // another identity arrives — from the re-read or from the stream itself — and
  // it is never armed for a refused or a failed send, which the card draws its
  // own blocked state and its own retry for.
  // -------------------------------------------------------------------------
  const [answeredSetupGateKeys, setAnsweredSetupGateKeys] = useState<string[]>([]);
  // THE GATE THIS SURFACE WAS ANSWERED ON LAST — AND THE ONES BEFORE IT. Both
  // are needed (convergence): the frame the stream is stuck on carries a gate
  // this surface answered, and after a SECOND answer it carries the OLDER one,
  // so "the stream is not handing me the gate I just answered" is no proof that
  // the run moved on. Read instead as "a gate this surface has already been
  // answered on", the stuck frame is recognised whichever of them it carries,
  // and the page never falls back to the question before last.
  const answeredSetupGateKey = answeredSetupGateKeys.at(-1) ?? null;
  // WHAT WAS ANSWERED, for the read-back (cinatra#3532, fix leg 3). Held
  // beside the identity and released with it.
  const [answeredSetupReading, setAnsweredSetupReading] = useState<{
    key: string;
    fieldName: string | undefined;
    label: string;
    value: unknown;
  } | null>(null);
  // THE RUN'S OWN READING, beside the gate it was taken for: the question the
  // run is asking now, and the run's own status — which is what says whether
  // there is any point in asking it again.
  const [setupGateReRead, setSetupGateReRead] = useState<{
    forKey: string;
    next: InterruptCtx | null;
    runStatus: string | null;
  } | null>(null);
  const streamGateKey =
    streamInterruptContext !== null
      ? setupGateIdentity(streamInterruptContext)
      : null;
  const streamGateAnswered =
    streamGateKey !== null && answeredSetupGateKeys.includes(streamGateKey);
  // THE HOLD ENDS THE MOMENT THE STREAM ITSELF ASKS SOMETHING THIS SURFACE HAS
  // NOT BEEN ANSWERED ON — derived in the render that reads the new frame, never
  // written back from an effect: a hold whose gate has been replaced by a live
  // question is simply not held any more, and the re-read below stops with it.
  const holdActive =
    answeredSetupGateKey !== null &&
    (streamGateKey === null || streamGateAnswered);
  const activeAnsweredGateKey = holdActive ? answeredSetupGateKey : null;
  const reReadForAnsweredGate =
    activeAnsweredGateKey !== null &&
    setupGateReRead !== null &&
    setupGateReRead.forKey === activeAnsweredGateKey
      ? setupGateReRead
      : null;
  // Until the re-read answers, the answered gate is still drawn — with its
  // control spent, which is what the card already draws for it. Once the run has
  // answered, the run's own reading is what the surface draws: the next gate, or
  // nothing (the waiting reading this panel already draws for a run with no gate
  // of its own). The reading is drawn even where the stream has dropped its
  // frame altogether, or a question already fetched would be held and nothing
  // drawn in its place (convergence).
  const effectiveInterruptContext =
    reReadForAnsweredGate !== null
      ? reReadForAnsweredGate.next
      : streamInterruptContext;

  // THE ANSWERED STEP, ONCE THE RUN HAS MOVED PAST IT. The run's own read has
  // answered that it is asking nothing — the step is answered and closed — so
  // the surface draws what was recorded for it, read-only. It is drawn from
  // the answer this surface itself sent, which is why it is never a guess.
  // NOT for a run that has FINISHED (convergence): a finished run's own card is
  // the reading that belongs to it, and an answered step must never stand in
  // front of it.
  const settledSetupStepReading =
    effectiveInterruptContext === null &&
    !TERMINAL_STATUSES.has(status) &&
    reReadForAnsweredGate !== null &&
    reReadForAnsweredGate.next === null &&
    answeredSetupReading !== null &&
    answeredSetupReading.key === activeAnsweredGateKey
      ? answeredSetupReading
      : null;

  // THE RE-READ. It runs while a gate this surface has been answered on is the
  // one the stream is still handing it, and it stops on exactly two readings:
  // the run asking a question this surface has NOT been answered on (the page
  // has moved on, and the frame that brings the one after it will come from the
  // stream or from a press), and a run that has finished. A run BETWEEN two
  // questions is NOT a stopping reading (convergence): `queued` is the very
  // status the answered run was read in, and the question after this one has
  // not been asked yet — stopping there left the page on the answered step for
  // good.
  useEffect(() => {
    if (activeAnsweredGateKey === null) return;
    const reading =
      setupGateReRead !== null && setupGateReRead.forKey === activeAnsweredGateKey
        ? setupGateReRead
        : null;
    if (
      reading !== null &&
      (reading.next !== null ||
        (reading.runStatus !== null && TERMINAL_STATUSES.has(reading.runStatus)))
    ) {
      return;
    }
    let cancelled = false;
    // ONE READ AT A TIME: the tick never lays a second read on top of a slow
    // one (convergence).
    let inFlight = false;
    const readTheRun = async () => {
      if (inFlight) return;
      inFlight = true;
      try {
        const response = await fetch(
          `/api/agents/runs/${encodeURIComponent(runId)}`,
          { cache: "no-store" },
        );
        if (cancelled || !response.ok) return;
        const data = (await response.json()) as {
          status?: string;
          hitlContext?: HitlGateContext | null;
        };
        if (cancelled) return;
        const gate = data?.hitlContext ?? null;
        const runStatus = typeof data?.status === "string" ? data.status : null;
        const next: InterruptCtx | null =
          runStatus === "pending_approval" && gate !== null
            ? {
                schema: gate.inputSchema,
                xRenderer: gate.xRenderer,
                values: gate.currentValues,
                reviewTaskId: gate.reviewTaskId,
                fieldName: gate.fieldName,
              }
            : null;
        // STILL A QUESTION THIS SURFACE HAS BEEN ANSWERED ON: the run has not
        // moved past the answer yet, so nothing is drawn differently and the
        // next tick asks again.
        if (
          next !== null &&
          answeredSetupGateKeys.includes(setupGateIdentity(next))
        ) {
          return;
        }
        // THE SAME READING TWICE CHANGES NOTHING — and writing it again would
        // restart this effect on every tick.
        setSetupGateReRead((prev) =>
          prev !== null &&
          prev.forKey === activeAnsweredGateKey &&
          prev.runStatus === runStatus &&
          (prev.next === null ? null : setupGateIdentity(prev.next)) ===
            (next === null ? null : setupGateIdentity(next))
            ? prev
            : { forKey: activeAnsweredGateKey, next, runStatus },
        );
      } catch (e) {
        console.warn("[OrchestratorStepperPanel] run re-read after a setup answer failed", e);
      } finally {
        inFlight = false;
      }
    };
    void readTheRun();
    const id = window.setInterval(() => {
      void readTheRun();
    }, 5000);
    return () => {
      cancelled = true;
      window.clearInterval(id);
    };
  }, [activeAnsweredGateKey, answeredSetupGateKeys, setupGateReRead, runId]);

  // Close the replay surface only when a genuinely NEW live HITL
  // interrupt arrives (identity change by xRenderer key), so SSE heartbeats that
  // recreate the interruptContext object without changing the gate don't clear
  // a user-selected replay step.
  const prevInterruptKeyForReplayRef = useRef<string | null | undefined>(undefined);
  useEffect(() => {
    const key =
      effectiveInterruptContext != null
        ? ((effectiveInterruptContext as { xRenderer?: string }).xRenderer ?? "__interrupt__")
        : null;
    const prev = prevInterruptKeyForReplayRef.current;
    prevInterruptKeyForReplayRef.current = key;
    // Only clear replay on null→non-null or old-key→new-key transitions.
    if (prev !== undefined && prev !== key && key !== null) {
      setReplayStepIndex(null);
    }
  }, [effectiveInterruptContext]);

  // Fetch-on-click: when the user selects a completed step, refresh
  // the submission map from the DB. Shows a loading spinner when the entry is
  // not already in the in-memory map (e.g. user clicks a step during the brief
  // window between onApproved() and onApprovalSubmitted() firing).
  useEffect(() => {
    if (replayStepIndex === null) return;
    if (!runId || !agentPackageName || !policySteps) return;
    const shouldShowLoading = !liveSubmissionMapRef.current.has(replayStepIndex);
    if (shouldShowLoading) setReplayLoading(true);
    setReplayError(null);
    buildSubmissionMapByStepIndex(
      runId,
      agentPackageName,
      policySteps,
      stepperSteps.map((s) => ({ index: s.index, stepNumber: s.stepNumber })),
    )
      .then((entries) => { if (entries.length > 0) setLiveSubmissionMap(new Map(entries)); })
      .catch((e) => {
        console.warn("[OrchestratorStepperPanel] on-click fetch failed", e);
        if (shouldShowLoading) setReplayError("fetch-failed");
      })
      .finally(() => { if (shouldShowLoading) setReplayLoading(false); });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [replayStepIndex]);

  // Refetch the submission map on interruptContext non-null → null
  // transitions (i.e. user just submitted a HITL gate; the new row landed in
  // agent_run_hitl_prompts). This keeps same-session UX fresh without an
  // in-memory ref overlay.
  const prevInterruptRef = useRef<typeof effectiveInterruptContext>(null);
  useEffect(() => {
    const prev = prevInterruptRef.current;
    prevInterruptRef.current = effectiveInterruptContext;
    if (
      prev !== null &&
      effectiveInterruptContext === null &&
      runId &&
      agentPackageName &&
      policySteps
    ) {
      // Only show the loading spinner if the user is already viewing a completed step —
      // if replayStepIndex is null the refetch is a silent background map refresh.
      if (replayStepIndex !== null) setReplayLoading(true);
      setReplayError(null);
      buildSubmissionMapByStepIndex(
        runId,
        agentPackageName,
        policySteps,
        stepperSteps.map((s) => ({ index: s.index, stepNumber: s.stepNumber })),
      )
        .then((entries) => { if (entries.length > 0) setLiveSubmissionMap(new Map(entries)); })
        .catch((e) => {
          console.warn("[OrchestratorStepperPanel] submission-map refetch failed", e);
          setReplayError("refetch-failed");
        })
        .finally(() => setReplayLoading(false));
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [effectiveInterruptContext, runId, agentPackageName]);

  // LIMITATION: highestStepNumberRef is a render-local heuristic that resets on
  // page refresh. This is acceptable because the stepper is visual-only; the
  // authoritative run state lives in the `agent_runs` DB row and the runtime
  // checkpoint. On refresh the stepper briefly shows "Step 1" then advances as
  // soon as the next SSE frame or poll arrives. Future enhancement: persist
  // lastStepNumber in run.metadata so it survives refreshes.
  const highestStepNumberRef = useRef(0);
  const currentStepNumber =
    typeof (effectiveInterruptContext?.values as { stepNumber?: number } | undefined)
      ?.stepNumber === "number"
      ? (effectiveInterruptContext!.values as { stepNumber: number }).stepNumber
      : null;
  if (
    currentStepNumber !== null &&
    currentStepNumber > highestStepNumberRef.current
  ) {
    highestStepNumberRef.current = currentStepNumber;
  }

  // Show SpinnerCard immediately after the user clicks Continue, before the SSE
  // frame with the next interrupt arrives.
  const [awaitingNextStep, setAwaitingNextStep] = useState(false);

  // Reset when a new HITL interrupt arrives (effectiveInterruptContext gets a new value).
  useEffect(() => {
    if (effectiveInterruptContext !== null) setAwaitingNextStep(false);
  }, [effectiveInterruptContext]);

  // Reset when the run leaves pending_approval entirely.
  useEffect(() => {
    if (status !== "pending_approval") setAwaitingNextStep(false);
  }, [status]);

  // Detect unexpected early completion: if the run completed while there were still
  // steps remaining in the stepper (e.g. WayFlow sub-flows ran without HITL pauses).
  useEffect(() => {
    if (status !== "completed") return;
    const lastStep = stepperSteps.length > 0 ? stepperSteps[stepperSteps.length - 1] : null;
    const lastSeen = highestStepNumberRef.current;
    if (lastStep !== null && lastSeen > 0 && lastSeen !== lastStep.stepNumber) {
      toast.error(
        "The agent run finished before all review steps were completed. Some steps may have been skipped — check the run output.",
      );
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [status]);

  // Map policy stepNumber (from SSE) to the sequential display index (1, 2, 3…).
  // Background steps are filtered out so policy step numbers may have gaps.
  // stepNumber 0 = StartNode implied HITL; handled like any other step via find().
  const toDisplayIndex = (policyStepNum: number): number =>
    stepperSteps.find((s) => s.stepNumber === policyStepNum)?.index ?? policyStepNum;

  const activeStep = (() => {
    // THE STEP THE RUN IS PAUSED ON IS HIGHLIGHTED (cinatra#3221). The election
    // lives in `run-step-rail-extra-entry.tsx`, pure, and is read against the
    // ratified
    // drawing there: a gate the run is parked on — on the spine or as one of
    // the trailing rows below — is the one highlighted entry, and a rail with
    // nothing pending highlights none. The display indices are the rail's own:
    // the spine takes 1..N and the trailing rows continue from N+1.
    // A gate standing in a spine step's place (cinatra#3035) is elected as that
    // step; only the rest are trailing rows.
    const { onSpine, trailing } = splitRailExtrasAtSpine(railExtras);
    return electRunRailActiveStep({
      status,
      currentStepNumber,
      awaitingNextStep,
      highestStepNumber: highestStepNumberRef.current,
      spine: stepperSteps,
      railExtras: trailing,
      spineGates: onSpine.flatMap((entry) => {
        const step = stepperSteps.find((s) => s.stepNumber === entry.onStep);
        return entry.kind === "gate" && step ? [{ index: step.index, status: entry.status }] : [];
      }),
    });
  })();

  // ---------------------------------------------------------------------------
  // Spinner label — always shows the step the user is currently waiting for.
  // Step 1 is not always a hardcoded "Setup" placeholder with the first real
  // agent step at index 2. The parent's own InputMessageNode setup gate can be
  // step 1 (e.g. email-outreach "Campaign setup"), so on a fresh
  // queued/pending_input run the spinner must surface step 1, not step 2.
  // ---------------------------------------------------------------------------
  const spinnerStepIndex = (() => {
    // queued/pending_input: agent hasn't started; spinner reflects step 1
    // (the first stepperStep — typically the parent's setup/InputMessageNode).
    if (status === "queued" || status === "pending_input") {
      return 1;
    }
    // pending_approval + null interrupt (transitioning between steps): advance past last seen
    if (status === "pending_approval" && currentStepNumber === null) {
      return toDisplayIndex(highestStepNumberRef.current || 0) + 1;
    }
    // paused (stopped): show the step we paused on
    if (status === "stopped") {
      return toDisplayIndex(highestStepNumberRef.current || 0) + 1;
    }
    // running / pending_approval+interrupt: activeStep already points to next
    return activeStep;
  })();

  // ---------------------------------------------------------------------------
  // Pause / Resume wiring
  // ---------------------------------------------------------------------------
  // What a Pause or a Resume of this page leaves on it belongs to the run as it was then: a start that follows a stop
  // ends it (cinatra#7462). So it is kept with the restarts read by then and only compared, and no order of frames,
  // renders and answers can leave it standing. No transitions: React ends all that are under way together.
  // It is local: after a reload a stopped run shows CancelledCard.
  const { restarts } = stream;
  const [pause, setPause] = useState<{ restarts: number; answered: boolean } | null>(null);
  const [resume, setResume] = useState<{ restarts: number } | null>(null);
  const ownPause = pause !== null && pause.restarts === restarts ? pause : null;
  const isPaused = ownPause !== null && ownPause.answered;
  const isPausing = ownPause !== null && !ownPause.answered && status !== "stopped";
  const isResuming = resume !== null && resume.restarts === restarts;

  // cinatra#7462: the server says whether this stopped run can be resumed, by the check the resume itself makes. Both
  // stopped cards use this one answer: null until it is there, false when it cannot be read.
  const isStopped = isPaused || status === "stopped";
  const [resumable, setResumable] = useState<boolean | null>(null);
  useEffect(() => {
    if (!isStopped) return;
    let asking = true;
    canResumeStoppedOrchestratorAction(runId).catch(() => false).then((answer) => {
      if (asking) setResumable(answer);
    });
    return () => {
      asking = false;
      setResumable(null);
    };
  }, [runId, isStopped]);

  // When the user paused mid-run, cap the stepper's active step at the last
  // step actually reached so unexecuted steps don't render as completed.
  const pausedActiveStep =
    isPaused && status === "stopped"
      ? toDisplayIndex(highestStepNumberRef.current) + 1
      : activeStep;

  const handlePause = async () => {
    const sent = { restarts, answered: false };
    setPause(sent);
    const ok = await cancelOrchestratorAction(runId).then((r) => r.ok, () => false);
    setPause((now) => (now !== sent ? now : ok ? { restarts, answered: true } : null));
    if (!ok) toast.error("Could not pause this run. Try again.");
  };

  const handleResume = async () => {
    const sent = { restarts };
    setResume(sent);
    try {
      const r = await followRunAfterItsEnd(runId, () => resumeStoppedOrchestratorAction(runId));
      if (!r.ok) {
        if (r.error === "no-context") {
          toast.error("This run can't be resumed — no checkpoint found.");
        } else {
          toast.error(resumeErrorMessage(r.error));
        }
      } else {
        // The pause it was pressed on, never a later one.
        setPause((now) => (now === pause ? null : now));
      }
    } catch {
      toast.error("Could not resume this run. Try again or start fresh.");
    }
    setResume((now) => (now === sent ? null : now));
  };

  // ---------------------------------------------------------------------------
  // Elapsed-time tracker — drives cycling progress messages
  // ---------------------------------------------------------------------------
  const [elapsed, setElapsed] = useState(0);

  useEffect(() => {
    const isActive =
      status === "running" ||
      status === "queued" ||
      status === "pending_input" ||
      (status === "pending_approval" && effectiveInterruptContext === null);

    if (!isActive) {
      setElapsed(0);
      return;
    }
    setElapsed(0);
    const id = window.setInterval(() => setElapsed(prev => prev + 1), 1000);
    return () => window.clearInterval(id);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [status, effectiveInterruptContext === null]);

  // ---------------------------------------------------------------------------
  // State-discriminated card — ORDER MATTERS (Pitfall 8): check stopped FIRST.
  // ---------------------------------------------------------------------------
  // THE RUN'S REVIEW SLOT (cinatra#2997), through the ONE shared reader both run
  // panels use, so the run page cannot hold two answers about the same run. This
  // panel is served only on the run page, which is first-party and same-origin,
  // so it takes the default reader.
  const slotReader = useMemo(() => defaultRunReviewSlotReader(runId), [runId]);
  const {
    slot: reviewSlot,
    mayStillOpen: reviewMayStillOpen,
    stillReading: reviewStillReading,
  } = useRunReviewSlot({
    runId,
    status,
    initial: initialReviewGate,
    read: slotReader,
    // AND NOW THERE IS LIVENESS EVIDENCE TO PASS (cinatra#3007, fix leg 9).
    //
    // Leg 6 stated the omission rather than leaving it silent: this panel had no
    // read of its own to offer, because a frame that never arrives is not
    // evidence that anything is alive. The row watch above is that read — a look
    // at this run, on this surface, that ANSWERED — so the reader's failure belt
    // gets the same way back here that the conversation's panel has always had.
    liveSignal: heardFromRun,
    // AND THE EDGE THE STATUS COLUMN CANNOT SHOW, on this surface too. The run
    // shape this defect was measured on parks onto a row that is already in the
    // waiting status, so the only edge is the step the person was answering
    // going away — which on this page is the stream's own interrupt being
    // retired by its RESUME. Reading it raw, exactly as the conversation's panel
    // reads its own.
    stepOnFile: effectiveInterruptContext !== null,
  });

  // IS THIS RUN HELD ON THE REVIEW OF WHAT IT PRODUCED (cinatra#3007, fix leg
  // 6)? The same reading the agentic panel takes, off the same shared reader,
  // because it is the same run on the same page: the row's own answer beside
  // the status, and the two together are what the park is.
  //
  // WHY THIS PANEL NEEDED IT. It draws the run page for a flow run, and its
  // stage card is chosen by a ladder that has no arm for this state. A run
  // parked on its produced output's review sits in `pending_approval` carrying
  // the interrupt of the question it ALREADY answered, so the ladder reaches
  // the approval branch, hands that spent interrupt to the approval card, and
  // the card - which has nothing live to draw for a gate that is resolved -
  // draws nothing. The rail beside it says Step 1 and Review; the column says
  // nothing at all. Photographed on the fifth capture in both themes: "an empty
  // block with no card, no spinner, no identity, no text".
  //
  // AND THE ROW'S OWN WORD IS READ BESIDE THE SLOT'S (cinatra#3046, fix leg 12).
  // This line took the SLOT's answer alone. The conversation's panel has always
  // ORed the row's word with it, for the reason its own comment gives: a slot
  // answer is a second read on its own schedule, and between the park landing
  // and that reader's next look the slot says nothing. On this surface the gap
  // is not a gap but the whole window — the tenth graded reading measured the
  // conversation landing the card 4.3 s and 4.7 s after the gate row while this
  // page drew no card across 567 one-second polls in either palette. The row
  // watch above was already reading the route that serves the park and throwing
  // the field away; it hands it on now, so this reading is the same two halves,
  // in the same order, that the conversation's panel takes.
  const parkedOnProducedReview =
    status === "pending_approval" &&
    (rowProducedReviewPark || reviewSlot.producedReviewPark === true);
  // A MARKED GATE'S CARD, and its identity (cinatra#3035): of the interrupt's
  // gate and the slot's gate of the same pause, the one not known to be resolved
  // (`markedReviewGateCard`). The pause announced one interrupt for all of its
  // gates, so after the gate it names is decided the interrupt names a decided
  // gate while the run waits on the next; and the slot, a read on its own
  // schedule, can be the older answer. The run rail's own resolved gates are the
  // resolution this panel already reads, so the rule reads them too.
  const railResolvedReviewTaskIds = useMemo(
    () =>
      new Set(
        railExtras.flatMap((entry) =>
          entry.kind === "gate" && entry.gate?.resolved === true ? [entry.gate.reviewTaskId] : [],
        ),
      ),
    [railExtras],
  );
  const markedInterruptValues =
    effectiveInterruptContext?.xRenderer === ARTIFACT_REVIEW_REDIRECT_RENDERER_ID
      ? (effectiveInterruptContext.values ?? {})
      : null;
  const markedGate =
    markedInterruptValues !== null
      ? markedReviewGateCard({
          interruptRef:
            typeof markedInterruptValues.lifecycleCardRef === "string" &&
            markedInterruptValues.lifecycleCardRef.length > 0
              ? markedInterruptValues.lifecycleCardRef
              : null,
          interruptReviewTaskId: markedInterruptValues.reviewTaskId,
          slot: reviewSlot,
          resolvedReviewTaskIds: railResolvedReviewTaskIds,
        })
      : null;
  // Follow the card branch: the produced-output park wins over its spent
  // interrupt, and only a discovered card carries a stable rail identity.
  const reviewTaskId = parkedOnProducedReview
    ? reviewSlot.ref !== null
      ? reviewSlot.reviewTaskId
      : null
    : status === "pending_approval" &&
    !awaitingNextStep &&
    markedGate !== null
      ? markedGate.reviewTaskId
      : status === "completed"
        ? reviewSlot.reviewTaskId
        : null;
  useRunReviewRailRefresh({
    runId,
    reviewTaskId,
    initialReviewTaskIds: initialReviewGate?.railReviewTaskIds,
    railCurrentReviewTaskId: initialReviewGate?.railCurrentReviewTaskId,
    refresh: embedMode ? undefined : router.refresh,
  });

  // cinatra#3035: INSIDE THE RUN FRAME THE RAIL IS SERVER-RENDERED, so a live
  // advance to a gate this panel has not shown yet asks for one server render.
  // The first gate a run shows here is the one the server drew, so it only
  // seeds the set; the set is the run's own and starts again for another run.
  // A review gate's refresh is the hook's above (#3942), which reads the
  // server's own rail list; this asks only for the gates that hook does not
  // read, so one advance asks for at most one render.
  const liveGateTaskId = effectiveInterruptContext?.reviewTaskId ?? null;
  const gatesShownRef = useRef<{ runId: string; shown: Set<string> | null }>({ runId, shown: null });
  useEffect(() => {
    if (gatesShownRef.current.runId !== runId) gatesShownRef.current = { runId, shown: null };
    if (!railFrameDrawsTheRail || liveGateTaskId === null) return;
    const seen = gatesShownRef.current;
    if (seen.shown === null) {
      seen.shown = new Set([liveGateTaskId]);
      return;
    }
    if (seen.shown.has(liveGateTaskId)) return;
    seen.shown.add(liveGateTaskId);
    if (reviewTaskId != null) return;
    router.refresh();
  }, [railFrameDrawsTheRail, liveGateTaskId, reviewTaskId, router, runId]);


  // -------------------------------------------------------------------------
  // A READER TAB THAT LOST THE RACE DRAWS THE CARD, NEVER AN EMPTY PANEL
  // (cinatra#3423).
  //
  // The tab that presses Continue and loses the race is answered: the decision
  // road refuses it with the typed no-longer-pending outcome and the submit
  // paths above draw the blocked state from it. The tab that was ASLEEP while
  // the gate was decided somewhere else is answered by nobody. It wakes holding
  // a gate that is gone, its own gate read comes back empty, and the surface had
  // nothing to draw for "parked, with no gate": the reader is left in front of a
  // region that says nothing and never resolves.
  //
  // So the surface re-reads on RESUME — the two events that mean the reader came
  // back, a window focus and a visibility change — and when the answer is still
  // "no gate" it draws the state the surface already draws for a gate that is no
  // longer open, ratified copy and Refresh and all.
  //
  // A tab that never slept fires neither event, so the ordinary flicker of the
  // gate context (the poll tick that briefly nulls it while the stream re-derives
  // state) is never mistaken for a decided gate; and the moment a gate is
  // drawable again the reading is released.
  //
  // AND ONLY FOR A TAB THAT ACTUALLY HELD THE GATE. A null interrupt context does
  // not mean "there is no gate": the server synthesizes a context for every
  // paused run, so a surface holding null was told NOTHING YET — the state of
  // every healthy first paint, and of the tick between one gate being answered
  // and the next one arriving. Those keep the waiting spinner they have always
  // had: a gate that has not ARRIVED is not a gate that "was already settled or
  // the run moved on", and drawing the settled state over one would be the stale
  // reading the drawing's section IV exists to prevent. So the resume reading is
  // armed only once this surface has actually drawn a gate for this run.
  const heldAGateRef = useRef(false);
  useEffect(() => {
    if (effectiveInterruptContext !== null) heldAGateRef.current = true;
  }, [effectiveInterruptContext]);
  const parkedWithNoGate =
    status === "pending_approval" &&
    effectiveInterruptContext === null &&
    heldAGateRef.current;
  const [gateGoneOnResume, setGateGoneOnResume] = useState(false);
  useEffect(() => {
    if (!parkedWithNoGate) {
      setGateGoneOnResume(false);
      return;
    }
    const onResume = () => {
      if (document.visibilityState === "hidden") return;
      setGateGoneOnResume(true);
    };
    window.addEventListener("focus", onResume);
    document.addEventListener("visibilitychange", onResume);
    return () => {
      window.removeEventListener("focus", onResume);
      document.removeEventListener("visibilitychange", onResume);
    };
  }, [parkedWithNoGate]);

  // A PUBLISH GATE IS NOT A GENERIC APPROVAL, ON THIS PANEL TOO (cinatra#4150). A publishing FLOW run is served by
  // this panel, and its publish gate parks the run in `pending_approval` with no interrupt and no generic review task
  // (publish-decision-actions.ts, `holdRunAtPublishGate`), so the ladder below fell through to the waiting spinner and
  // said "Processing response…" for a decision nobody was shown. The rule is the agentic panel's, read the same way:
  // ONE read decides both the card and the stand-down, and only a read that POSITIVELY answers `pending` swaps the
  // card in; a read not landed, failed or answering `none` keeps today's ladder and draws no card.
  //
  // THE READ'S CHANGE SIGNAL IS PER GATE, from this panel's own readings: the gate the stream hands it, the
  // produced-review park, and, at a pause with no gate context (the publish gate's own shape), each answered look of
  // the row watch, so a run that moves between two pauses with no status change any reading sees is re-read.
  const ambientLifecycleHost = useLifecycleCardHost();
  const ambientLifecycleAuth = useLifecycleCardAuth();
  const panelMountsPublishCard = runCardOwnsLifecycleCopy(ambientLifecycleHost);
  const publishReadSignal =
    status !== "pending_approval"
      ? status
      : effectiveInterruptContext
        ? `${status}:gate:${effectiveInterruptContext.reviewTaskId ?? ""}:${effectiveInterruptContext.xRenderer}:${effectiveInterruptContext.fieldName ?? ""}`
        : parkedOnProducedReview
          ? `${status}:produced-review`
          : `${status}:no-gate:${heardFromRun}`;
  const publishRead = usePublishDecisionCardRead({
    runId: panelMountsPublishCard ? runId : "",
    auth: ambientLifecycleAuth,
    wireRef: publishReadSignal,
    runStatus: status,
  });
  // ONE HELD-RUN CARD: a run parked at its publish gate is parked there and nowhere else, so while the read POSITIVELY
  // answers `pending` a gate reading the stream still holds is stale and the publish card is the stage card, the same
  // rule the agentic panel and the conversation turn apply.
  // The read alone decides it, never also this panel's status (the agentic panel's rule: the decision is written before
  // the run's status moves, so a `running` status beside a `pending` read is the same pause).
  const parkedAtPublishGate = publishGateIsOpen(publishRead, status);
  // THE NAME OF THE STEP THAT RUNS, NEVER A NUMBER (cinatra#7954). A listed step has the name of the list. After "Allow"
  // the run works on the allowed step, which is no entry of the list, so from then on neither the title nor the message
  // of the box names a listed step. Without a name the title reads "Running" or "Paused" by the same local state as the
  // icon, message and button, so they agree between a click on Pause or Resume and the stream's answer.
  const listedStep =
    publishRead.state?.state === "approved" ? undefined : stepperSteps.find((s) => s.index === spinnerStepIndex);
  const spinnerLabel = listedStep?.label.trim() || (isPaused && !isResuming ? "Paused" : "Running");

  // ---------------------------------------------------------------------------
  // Progress message — shown below spinner label in SpinnerCard
  // ---------------------------------------------------------------------------
  const subAgentRaw = listedStep?.childAgentPackageName?.split("/").pop() ?? null;
  // "email-outreach-agent" → "email outreach agent"
  const subAgentName = subAgentRaw
    ? subAgentRaw.replace(/-agent$/, "").replace(/-/g, " ")
    : null;

  const progressMessage = (() => {
    if (isPaused) return "Agent paused at current step.";
    if (awaitingNextStep) return "Processing response…";
    if (status === "queued" || status === "pending_input") return "Queueing agent…";
    if (status === "pending_approval" && effectiveInterruptContext === null) {
      return "Processing response…";
    }
    if (status === "running") {
      if (elapsed < 5) {
        return subAgentName ? `Spawning ${subAgentName}…` : "Starting agent…";
      }
      if (elapsed < 20) {
        return subAgentName ? `${subAgentName} is running…` : "Agent is running…";
      }
      if (elapsed < 60) {
        return subAgentName ? `${subAgentName} still running…` : "Still running…";
      }
      return "This is taking a while — still running…";
    }
    return null;
  })();

  // THE DECIDE DOOR (cinatra#4758) for this panel's transport: Allow and Do not allow go live for a reader who may decide.
  const publishDecide = usePublishDecisionDecide(ambientLifecycleAuth);
  // Keyed by the run alone under this panel's own `run_card` declaration; it draws nothing with no decision.
  const publishCard = panelMountsPublishCard ? (
    <LifecycleCardSurfaceProvider host="run_card">
      <PublishDecisionCard runId={runId} read={publishRead} decide={publishDecide} />
    </LifecycleCardSurfaceProvider>
  ) : null;

  let stageCard: ReactNode = null;

  // THE PUBLISH ARM IS ASKED FIRST (cinatra#4150). The publish card IS this pause's one surface: never the waiting
  // spinner's "Processing response…", never the resume reading's "no longer open", never a produced-review park or ref
  // the shared reader still retains, a marked review gate or an approval card (all stale while the read POSITIVELY
  // answers `pending`). Any other publish reading leaves the ladder exactly as it was.
  if (parkedAtPublishGate) {
    stageCard = publishCard;
  } else if (parkedOnProducedReview && (reviewSlot.ref !== null || reviewStillReading)) {
    // THE PARK'S OWN ARM, first of the arms after the publish arm because every arm below it is about a different
    // state and two of them would swallow this one. It is the same two halves
    // the agentic panel draws, in the same order and from the same reader: the
    // review card once the gate row exists, and until then the quiet
    // placeholder - "the card frame, and a spinning icon", in the box the
    // review screen will fill. Never an empty column.
    //
    // AND THE PLACEHOLDER HALF CARRIES THE READER'S OWN BOUNDS (cinatra#3007,
    // fix leg 6, convergence). This panel's only liveness evidence is the row
    // watch above (fix leg 9), so its failure belt has a way back but its read
    // ceiling still ends. A spinner drawn on `ref === null` alone would
    // outlive them: the last answer this reader ever got still says the run is
    // parked, so the arm would hold a spinning icon for the life of the tab
    // after the reader had stopped looking for the row that would end it. That
    // is the spinner nothing can end. So the placeholder half is held only
    // while someone is still reading for it, and once the bounds are spent the
    // run page falls back to the ladder below - the rendering it had before
    // this leg - rather than to a wait with nobody behind it. The card half is
    // unconditional: a gate row this reader has already seen does not stop
    // existing because the reader stopped looking.
    stageCard = reviewSlot.ref ? (
      <ReviewGateStepCard cardRef={reviewSlot.ref} reviewSurfaceUrl={null} runId={runId} />
    ) : (
      <Card className="rounded-[12px] border border-line bg-surface-strong ring-0" data-run-review-slot="working">
        <CardContent className="p-6">
          {/* NAMED, and it stops when the wait does (fix leg 7). The sixth
              reading took this exact box on both themes and found "a large
              blank inner box and no run identity anywhere in the card". The run
              page's title names the AGENT; two runs of one agent draw the same
              page, and this box is the one that says which run is being waited
              on. The settled reading is false here by construction - this arm is
              only reached while the run is parked - and is passed explicitly so
              the reading is stated rather than defaulted. */}
          <ReviewGatePlaceholder runRef={shortRunReference(runId)} settled={false} />
        </CardContent>
      </Card>
    );
  } else if (status === "failed") {
    stageCard = <FailedCard agentId={agentId} errorMessage={runError} launchBase={launchBase} />;
  } else if (isPaused && status === "stopped" && resumable !== false) {
    // User explicitly paused — show SpinnerCard in paused state so they can resume inline.
    stageCard = (
      <SpinnerCard
        label={spinnerLabel}
        progressMessage="Agent paused at current step."
        progressError={null}
        onPause={handlePause}
        onResume={handleResume}
        isPaused={true}
        canResume={resumable === true}
        isPausing={isPausing}
        isResuming={isResuming}
        status={status}
      />
    );
  } else if (status === "stopped") {
    stageCard = (
      <CancelledCard runId={runId} agentId={agentId} canResume={resumable} launchBase={launchBase} />
    );
  } else if (
    status === "pending_approval" &&
    effectiveInterruptContext !== null &&
    !awaitingNextStep &&
    effectiveInterruptContext.xRenderer === ARTIFACT_REVIEW_REDIRECT_RENDERER_ID
  ) {
    // cinatra#2623 — a MARKED artifact-review gate. It comes BEFORE the generic
    // approval branch below because that branch resolves through the field-
    // renderer registry, where this id is deliberately unregistered — the run
    // detail page's whole defect was the gate falling through to "no renderer
    // configured for this step". Branching HERE (at the call site, not inside
    // `HitlApprovalCard`) keeps the two subtrees separate components, so no
    // approval-form state, hook or submit path is constructed for a gate that
    // has no fields to fill.
    const reviewValues = effectiveInterruptContext.values ?? {};
    // The gate the run waits on now (cinatra#3035; `markedGate` above).
    const cardRef = markedGate?.ref ?? null;
    const reviewSurfaceUrl =
      typeof reviewValues.reviewSurfaceUrl === "string" &&
      reviewValues.reviewSurfaceUrl.startsWith("/")
        ? reviewValues.reviewSurfaceUrl
        : null;
    stageCard = (
      <ReviewGateStepCard cardRef={cardRef} reviewSurfaceUrl={reviewSurfaceUrl} runId={runId} />
    );
  } else if (status === "pending_approval" && effectiveInterruptContext !== null && !awaitingNextStep) {
    // Go directly to approval card — no SkillsPreviewCard interstitial (req 4).
    const lastStep = stepperSteps.length > 0 ? stepperSteps[stepperSteps.length - 1] : null;
    const isLastHitlStep = lastStep !== null && currentStepNumber === lastStep.stepNumber;
    // The first HITL interrupt fires with stepNumber === 0 (the setup/trigger step).
    const isFirstHitlStep = currentStepNumber === 0;
    stageCard = (
      <HitlApprovalCard
        canRespondInWindow={canRespondInWindow}
        interruptContext={effectiveInterruptContext}
        runId={runId}
        surfaces={stream.a2uiSurfaces}
        inputParams={inputParams}
        isLastStep={isLastHitlStep}
        isFirstStep={isFirstHitlStep}
        templateId={templateId}
        templateName={templateName}
        onAutomaticRead={() => {
          if (prevInterruptRef.current?.reviewTaskId === effectiveInterruptContext.reviewTaskId) setAwaitingNextStep(true);
          if (!embedMode) router.refresh();
        }}
        onApproved={() => setAwaitingNextStep(true)}
        onApproveRejected={() => setAwaitingNextStep(false)}
        onSetupAnswerAccepted={(gateKey, answer) => {
          setAnsweredSetupGateKeys((prev) =>
            prev.includes(gateKey) ? prev : [...prev, gateKey],
          );
          setSetupGateReRead(null);
          setAnsweredSetupReading({ key: gateKey, ...answer });
        }}
        onApprovalSubmitted={(values, schema, xRenderer) => {
          if (!embedMode) router.refresh();
          const entry = stepperSteps.find((s) => (s as { xRenderer?: string }).xRenderer === xRenderer);
          if (entry) {
            setLiveSubmissionMap((prev) => new Map([...prev, [entry.index, {
              submittedValues: values,
              schemaSnapshot: schema ?? null,
              stepKey: "",
            }]]));
          }
        }}
        embedMode={embedMode}
      />
    );
  } else if (settledSetupStepReading !== null) {
    // cinatra#3532 (fix leg 3) — the step this surface was answered on, and
    // which the run is no longer asking. It is drawn BEFORE the two readings
    // below because both would say the wrong thing about it: "This review is
    // no longer open" is the reading for a gate nobody answered, and the
    // waiting spinner asks the reader to watch a question they have already
    // passed.
    stageCard = (
      <SettledSetupFieldReading
        fieldName={settledSetupStepReading.fieldName}
        label={settledSetupStepReading.label}
        value={settledSetupStepReading.value}
      />
    );
  } else if (parkedWithNoGate && gateGoneOnResume && !awaitingNextStep) {
    // cinatra#3423 — the reader came back to a gate this surface was holding and
    // that is no longer here. Drawn INSTEAD of the waiting spinner below, whose
    // "Processing response…" says "working" about a gate nobody is going to
    // answer and which therefore never resolves. `awaitingNextStep` is excluded
    // because that is this tab's OWN answer being processed, which the spinner is
    // right about.
    stageCard = (
      <Card>
        <CardContent className="p-6">
          <ReviewGateBlocked reason="no-longer-pending" />
        </CardContent>
      </Card>
    );
  } else if (
    awaitingNextStep ||
    status === "queued" ||
    status === "pending_input" ||
    status === "running" ||
    (status === "pending_approval" && effectiveInterruptContext === null)
  ) {
    stageCard = (
      <SpinnerCard
        label={spinnerLabel}
        progressMessage={progressMessage}
        progressError={runError ?? null}
        onPause={handlePause}
        onResume={handleResume}
        // Forward the parent's local isPaused state so SpinnerCard can render
        // the pausing-in-progress icon (Pause glyph + echo ring) the moment
        // the user clicks Pause, before the SSE stream flips status to
        // "stopped".
        isPaused={isPaused}
        canResume={resumable === true}
        isPausing={isPausing}
        isResuming={isResuming}
        status={status}
      />
    );
  } else if (TERMINAL_STATUSES.has(status)) {
    // cinatra#2482: `completed` is the only terminal status still unhandled at
    // this point (failed / stopped were taken by the branches above), and it
    // used to render NOTHING — while `activeStep` simultaneously marks every
    // step complete. That is the immediate-trigger dead end: a frozen "Step 1
    // completed" with no output and no way forward. The completion card names
    // the outcome and carries the next action.
    //
    // outputHint: "steps" tells the card "your output is behind the step
    // rail, click a completed step to review it" — a TRUE statement only when
    // there IS a step rail. When stepperSteps is empty this panel renders no
    // rail at all (see the `stepperSteps.length === 0` branch below), so that
    // copy would point at a "select a completed step" affordance that isn't
    // on the page (coderabbit finding, cinatra#2519). "no-steps" gets the
    // same step-result evidence without the dead pointer.
    //
    // cinatra#2997 — AND THE REVIEW SCREEN TAKES THIS CARD'S PLACE when the
    // finished work opened one. "On the run page, the same is true": a flow run
    // reaches `completed` and the shipped sweeper opens the review on what it
    // produced, exactly as an agentic run does, so the terminal card here
    // becomes the SAME 'Review requested' screen rather than a completion notice
    // beside a review nobody is shown. While the review is still being opened
    // the card is the placeholder — the same one the agentic panel draws.
    //
    // The completion notice stays for the reading the request does not cover: a
    // run that finished with nothing reviewable.
    //
    // AND THE DRAWING KEEPS IT THAT WAY (cinatra#3002 fix leg 1). A completed
    // run whose gates were decided draws the review's own page here, not a
    // completion notice over it: "One page per gate — the step's own card, and
    // nothing else. Selecting a step opens that step's page in the run detail,
    // and the page carries the one card of the step it belongs to". What the drawing gives a
    // finished run INSTEAD is a step of its own — "A finished run says what it
    // made. The rail's last entry is the run's own record, and its page lists
    // the run's work" — an entry this surface does not carry yet. That entry is
    // the run's completion reading here; this card is not, and mounting it in
    // the review's place would stack two readings in one detail.
    stageCard =
      status === "completed" ? (
        reviewSlot.ref ? (
          <ReviewGateStepCard cardRef={reviewSlot.ref} reviewSurfaceUrl={null} runId={runId} />
        ) : reviewMayStillOpen ? (
          <Card className="rounded-[12px] border border-line bg-surface-strong ring-0" data-run-review-slot="working">
            <CardContent className="p-6">
              <ReviewGatePlaceholder />
            </CardContent>
          </Card>
        ) : (
          <RunCompletionCard
            runId={runId}
            agentId={agentId}
            launchBase={launchBase}
            outputHint={stepperSteps.length === 0 ? "no-steps" : "steps"}
          />
        )
      ) : null;
  }

  // AND NO PAUSED RUN LEAVES AN EMPTY COLUMN (cinatra#3007, fix leg 6). The
  // ladder above is a chain of states, and a state it does not recognise leaves
  // `stageCard` at its initial null - which on this panel is not "draw nothing",
  // it is a bare rounded region beside a step rail that says the run is waiting
  // for a review. The park's own arm covers the reading that was measured; this
  // covers the class, so the next unrecognised pause draws the placeholder
  // rather than a hole. It holds only while the slot's reader is still looking,
  // for the same reason every other wordless box on this page does.
  if (stageCard === null && status === "pending_approval" && reviewStillReading) {
    stageCard = (
      <Card className="rounded-[12px] border border-line bg-surface-strong ring-0" data-run-review-slot="working">
        <CardContent className="p-6">
          {/* NAMED, and it stops when the wait does (fix leg 7). The sixth
              reading took this exact box on both themes and found "a large
              blank inner box and no run identity anywhere in the card". The run
              page's title names the AGENT; two runs of one agent draw the same
              page, and this box is the one that says which run is being waited
              on. The settled reading is false here by construction - this arm is
              only reached while the run is parked - and is passed explicitly so
              the reading is stated rather than defaulted. */}
          <ReviewGatePlaceholder runRef={shortRunReference(runId)} settled={false} />
        </CardContent>
      </Card>
    );
  }

  // A SETTLED publish decision (approved, declined, expired) keeps its reading above whatever the run draws next, as on
  // the agentic panel; with no decision the card draws nothing, so every other state is unchanged.
  if (!parkedAtPublishGate && publishCard !== null && publishDecisionIsSettled(publishRead)) {
    stageCard = (
      <>
        {publishCard}
        {stageCard}
      </>
    );
  }

  // Embed mode: render only the stage card. Used by the parent panel's Dev
  // Stepper View to inline a child agent's stage card without rendering the
  // child's stepper, header, or section chrome. The stage card's own Card
  // (HitlApprovalCard / FailedCard / CancelledCard / SpinnerCard) IS the
  // cream surface we want inside the amber dev-preview wrapper, so render it
  // as-is — no visual-stripping overrides. (Earlier overrides flattened the
  // Card to bg-transparent, which removed the cream `bg-card`
  // surface and left only the inner renderer's panel borders visible.)
  if (embedMode) {
    return <>{stageCard}</>;
  }

  if (stepperSteps.length === 0) {
    // THE RUN'S FIRST STEP IS A STEP (cinatra#3068). The page's rail names this
    // moment now, so the section that used to stand in for a step list retires
    // and the stage card IS the step's screen — the same handover `embedMode`
    // makes above, for the same reason: the chrome belongs to whoever draws the
    // frame, and here that is the rail beside this column.
    if (inputStepInRail || railDrawsTheFrame) {
      return <>{stageCard}</>;
    }
    return (
      <section className="soft-panel rounded-card px-6 py-5 flex flex-col gap-4">
        <div className="flex items-center justify-between">
          <h2 className="text-sm font-semibold text-foreground">Agentic Run Progress</h2>
          {/* A setup-field INPUT pause must not read as "pending approval" —
              the discriminator is the interrupt itself, never the status. */}
          {/* The design system's status-pill family, with the dot the ratified
              drawing draws on the run detail (cinatra#3002, fix leg 3). This is
              the SAME header AgenticRunPanel draws on the other run-detail
              branch, so it takes the same shared mapping — two run-detail hosts
              can never drift into two pill families again. */}
          <StatusPill status={runStatusPillStatus(status)} glyph="dot">
            {runStatusBadgeLabel(status, effectiveInterruptContext)}
          </StatusPill>
        </div>
        {status === "pending_approval" && effectiveInterruptContext !== null && !parkedAtPublishGate && (
          <Separator />
        )}
        {stageCard}
      </section>
    );
  }

  let rightColumn: ReactNode;
  if (devActiveChild) {
    rightColumn = (
      <div className="flex flex-col gap-3 rounded-2xl border border-warning/30 bg-warning/10 p-3 text-warning">
        <div className="flex items-center justify-between text-xs font-medium">
          <span>
            Dev preview · <span className="font-semibold">{devActiveChild.label}</span>
          </span>
          <Button
            variant="ghost"
            size="sm"
            className="h-6 w-6 p-0 text-warning hover:bg-warning/20 hover:text-warning"
            onClick={() => setDevActiveChild(null)}
            aria-label="Close dev preview"
          >
            <X className="h-3.5 w-3.5" />
          </Button>
        </div>
        {/* cinatra#2148 finding 2: a dev-preview run that PARKED at the
            run-start recommendation interception is decided right here — the
            same confirm/adjust/skip that releases the park and dispatches.
            Renders nothing for an unheld preview. */}
        <DevPreviewRecommendationRow
          runId={devActiveChild.runId}
          agentPackageName={devActiveChild.packageName}
        />
        <OrchestratorStepperPanel
          key={devActiveChild.runId}
          embedMode
          runId={devActiveChild.runId}
          initialStatus={devActiveChild.held ? "pending_input" : "queued"}
          initialError={null}
          agUiEnabled={devActiveChild.agUiEnabled}
          agentPackageName={devActiveChild.packageName}
          inputParams={{}}
          stepperSteps={[]}
          agentId={devActiveChild.agentSlug}
          templateId={devActiveChild.templateId}
          templateName={devActiveChild.templateName}
        />
      </div>
    );
  } else if (devLoading) {
    rightColumn = (
      <div className="flex items-center gap-3 rounded-2xl border border-warning/30 bg-warning/10 p-6 text-warning">
        <LoadingSpinner className="h-5 w-5" />
        <span className="text-sm">Starting dev preview…</span>
      </div>
    );
  } else if (replayStepIndex !== null && !parkedOnProducedReview && !parkedAtPublishGate) {
    // Read-only HITL replay — read-only replay surface for a completed HITL gate.
    // The effectiveInterruptContext effect clears replayStepIndex when a new
    // interrupt arrives, so replay can coexist with pending_approval status.
    const entry = liveSubmissionMap.get(replayStepIndex);
    const stepperEntry = stepperSteps.find((s) => s.index === replayStepIndex);
    // A question the run drew with another renderer than its step names says so
    // in its stored schema (cinatra#5988, `asOrdinaryQuestion`); the step's
    // policy entry still names the one the agent asked for.
    const drawnWith = entry?.schemaSnapshot?.["x-renderer"];
    rightColumn = (
      <ReadOnlyHitlReplay
        // One step's answer never stands in the fields of another's.
        key={replayStepIndex}
        submittedValues={entry?.submittedValues ?? null}
        replayFacts={entry?.replayFacts}
        xRenderer={typeof drawnWith === "string" ? drawnWith : stepperEntry?.xRenderer}
        schema={entry?.schemaSnapshot ?? undefined}
        isLoading={replayLoading && !liveSubmissionMap.has(replayStepIndex)}
        error={replayError}
        runId={runId}
        templateId={templateId}
      />
    );
  } else {
    rightColumn = stageCard;
  }

  // ONE RAIL ON THE RUN PAGE (cinatra#3478). Inside the run surface's frame the
  // rail is the frame's column, so this panel is the run DETAIL and nothing
  // else — the same handover `embedMode` and the step-less branch above already
  // make, for the same reason: the chrome belongs to whoever draws the frame.
  //
  // The frame opens stored steps and returns to the current step. Its rows
  // follow the server render. Dev controls, tooltips and the pause glyph
  // stay in the local column.
  if (railFrameDrawsTheRail) {
    return (
      <div className="flex min-w-0 flex-1 flex-col gap-6">
        {openedStep ? (
          <ReadOnlyHitlReplay
            key={chosenStep}
            {...openedStep}
            isLoading={false}
            error={null}
            runId={runId}
            templateId={templateId}
          />
        ) : null}
        {/* The live question stays mounted, so an answer not yet sent is kept. */}
        {/* Nothing under an opened step may act through the window. */}
        <RunWindowWithheldContext.Provider value={Boolean(openedStep)}>
          <div className={openedStep ? "hidden" : "contents"}>{rightColumn}</div>
        </RunWindowWithheldContext.Provider>
      </div>
    );
  }

  return (
    <div className="flex items-start gap-6 max-[620px]:flex-col max-[620px]:items-stretch" data-run-frame="">
      <StepperColumn
        stepperSteps={stepperSteps}
        activeStep={pausedActiveStep}
        status={status}
        isPaused={isPaused}
        isResuming={isResuming}
        devStepperMode={devStepperMode}
        onDevStepClick={handleDevStepClick}
        onCompletedStepClick={(s) => {
          setDevActiveChild(null);
          setDevLoading(false);
          setReplayStepIndex(s.index);
        }}
        onActiveStepClick={replayStepIndex !== null ? () => setReplayStepIndex(null) : undefined}
        railExtras={railExtras}
        reviewHrefBase={reviewHrefBase}
      />
      <div className="flex min-w-0 flex-1 flex-col gap-6">{rightColumn}</div>
    </div>
  );
}
