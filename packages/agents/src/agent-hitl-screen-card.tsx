"use client";

// ---------------------------------------------------------------------------
// `AgentHitlScreenCard` — THE renderer of `agent_hitl_screen`
// (cinatra#2930, lifecycle-b W3). Design: the pause screen in
// `specs/app-components.html`, inside the base page's section-I card chrome
// (`specs/app-artifact-review.html`), which is the chrome every lifecycle card
// in a conversation is drawn in.
//
// WHAT THIS FINISHES. W2a (cinatra#2928) registered the fifth kind so a run
// could STATE that it is paused asking a person for input, and drew nothing.
// W3 (cinatra#2991) gave the kind its substrate: canonical carriage
// `run_state`, the coordinator feeding the outbox when the moment opens, and
// the delivery record. What was left — and what this file is — is the CARD:
// the kind's own identity root, on the three hosts the parity ratchet owes.
//
// IT DRAWS THE SCREEN THAT ALREADY EXISTS. The pause screen is not invented
// here. It is fields and a Continue, and that is what the run panel has
// rendered for as long as a run could pause: the field renderer the gate's
// `x-renderer` selects out of the SHIPPED registry, and the Continue that
// submits the gate's answer through the SHIPPED review-task action. This card
// composes those two, exactly as `ReviewGateCard` composes the shipped
// `ReviewDecisionBar` and `RecommendationHoldCard` composes the shipped
// `RunRecommendationChipRow`. No second renderer, no second submit path.
//
// AND A HOST MAY HAND IN ITS OWN SCREEN. `screen` is how the run page keeps the
// pause screen it already draws, unchanged and with every adjunct that belongs
// to that surface — the skill chips, the field-assist panel, the attachment
// envelope. The run panel passes its own block and this card frames it; a
// conversation passes nothing and this card composes the same two shipped
// pieces. Either way there is ONE card root per host, carrying the kind, the
// host and the state, so a capture reads the same identity on all four.
//
// A HOST-SUPPLIED SCREEN IS HOST-GATED, and that is a rule rather than a
// shortcut. The host that hands in a screen has ALREADY decided the run is
// paused asking — the run panel renders this card only inside its own
// `isPendingApproval && xRenderer` branch — so making the card's own read a
// SECOND gate would let a card withhold a screen its host is drawing. A run
// that pauses without the coordinator having stated the moment (a setup-loop
// gate, or a run that started before the moment was recorded) would then lose
// the screen it has always shown. So `screen` short-circuits the read
// entirely: the card is the identity around a drawing the host owns, and it
// asks the server nothing on that path. Where NO screen is handed in — the
// conversation hosts, which have only a run id — the read is the gate, and a
// run that states no HITL moment draws nothing.
//
// THE THREE RULES IT INHERITS FROM `lifecycle-card-runtime`, restated because
// this card resolves through a server ACTION rather than the `/resolve` route
// (it is an INTERRUPT kind — it has no `DATA_PART` ref envelope to POST):
//
//  1. FAIL-CLOSED SURFACE GATING. A host opts IN via
//     `LifecycleCardSurfaceProvider`. No provider ⇒ no host ⇒ no DOM.
//  2. NOTHING WITHOUT AN AUTHORIZED READ. The read runs the run access door and
//     answers from the run's OWN stated moment. Until it answers this renders
//     nothing — not a skeleton. A transport failure keeps the last authorized
//     answer rather than inventing one.
//  3. A BOUNDED REPEAT. Mount, a change in the run's wire ref, window focus and
//     its own submit landing start a read. While the wire ref is set and the last
//     read brought no form, it is repeated, at most five times for one event.
//
// ONE ANSWER, TWO DOORS — AND THE WIDGET'S CONTINUE ACTS.
//
// The Continue submits the SAME input on every host: the buffered values with
// `approved`, the context-selector envelope filled only when the renderer wrote
// none, the attachment envelope for every gate that is not a setup gate, and
// the setup-loop wrap under the gate's own field name. What differs is only how
// the reader's identity reaches the server.
//
//   · A COOKIE HOST keeps the shipped server action, byte-for-byte unchanged.
//   · A CREDENTIAL-DECLARING HOST — the site widget, whose frame is same-origin
//     to the app — posts to the broker submit route with its OWN `cwu_` and
//     `credentials: "omit"`, so no ambient Cinatra cookie can ride along and
//     answer as whoever else is signed in on that browser. The server hands
//     that answer to the SAME approval core the action calls, under the run's
//     OWN access rules (`run.execute` then `run.approveHitl`) — the in-app
//     checks, no looser — and the run resumes. The card then re-reads and
//     settles, exactly as it does on the run page.
//
// So the widget's Continue is enabled exactly when the in-app one is. Two
// things are still refused, and both fail closed:
//
//   · A HOST THAT DECLARES NEITHER DOOR — a mis-wired provider, a credential
//     the provider rejected. There is no identity to answer with, so the
//     control is drawn and inert and no request is issued.
//   · A GATE WHOSE FIELD RENDERER IS NOT DECLARED SAFE WITHOUT A SESSION. The
//     card's read and submit carry the reader's own credential; a renderer
//     mounted INSIDE the card does not. One that calls its own `"use server"`
//     action, or that resolves further renderers out of the registry, reaches
//     the server on whatever ambient Cinatra session that browser holds — which
//     can belong to a different person. So where there is no cookie session the
//     card mounts ONLY a renderer whose registry entry declares
//     `credentialSafe`; anything else draws no renderer and withholds the
//     Continue, and the card and its fields region are still drawn so the
//     identity a capture is graded on is intact.
//
//     THE ANSWER IS READ OFF THE RESOLVED ENTRY, never off the gate's
//     `x-renderer` string (convergence). A wire id does not determine which
//     component is mounted: a manifest binding maps an arbitrary id onto a host
//     kind, and an extension binding loads a component this repository has never
//     read. Absent means unsafe, so a grouped-setup form — which resolves its
//     own children — and every extension binding are withheld too, without
//     needing to be named. Giving those renderers the host's credential is
//     their own work, not this slice's.
// ---------------------------------------------------------------------------

import {
  useCallback,
  useEffect,
  useEffectEvent,
  useInsertionEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type ReactElement,
  type ReactNode,
  type ComponentProps,
} from "react";
import { ArrowRight } from "lucide-react";

import { Button } from "@/components/ui/button";

import {
  LIFECYCLE_HITL_SCREEN_PATH,
  LIFECYCLE_HITL_SCREEN_SUBMIT_PATH,
  sendAcrossRenewal,
  useAnsweredHitlQuestionRegister,
  useCookieSessionSurface,
  useLifecycleCardAuth,
  useLifecycleCardHost,
  useRunStepSurfaces,
  type LifecycleCardAuth,
} from "./lifecycle-card-runtime";
import {
  AGENT_HITL_SCREEN_NONE,
  parseAgentHitlScreenState,
  type AgentHitlScreenGate,
  type AgentHitlScreenState,
} from "./agent-hitl-screen";
import { getAgentHitlScreenStateAction } from "./agent-hitl-screen-actions";
import { fieldRendererRegistry, type FieldRendererContext } from "./field-renderer-registry";
import { choiceRetryPayload } from "./orchestrator-gate-predicate";
import { hasMidRunHitlBinding, hasMidRunOutputBinding } from "./orchestrator-mid-run-hitl";
import { useRuntimeFieldRendererBindings } from "./use-runtime-field-renderer-bindings";
import { GateBoxContext, GateContinueHoldContext, GateHeldReportContext, readGateBox, useGateBoxSlot, useGateFieldHold } from "./schema-field-renderer";
import { DispatchRenderer, type PresentationHint } from "./result-renderers";
import { approveReviewTask, readListAgain } from "./hitl-actions";
import { toast } from "@/lib/cinatra-toast";
import { getFieldRendererContextForAgentBuilderAction } from "./server-actions";
import {
  A2UI_SURFACE_UNAVAILABLE_TEXT,
  A2UiSurfaceRenderer,
  choiceSurfaceListStepAnchor,
  isA2UiChoiceSurface,
  type A2UiSurfaceAction,
} from "./a2ui-surface-renderer";
import { ReviewGateBlocked } from "./review-gate-states";
import {
  applyAttachmentEnvelopeUserResponseOnly,
  buildChatGateSubmitPayload,
  carryGateAnswer,
  GATE_ANSWER_MISSING_TEXT,
  withGateBoxAnswer,
  GateAnswerMissingError,
  readApproveOutcome,
  choiceGateAnswerFromAction,
  gateAwaitsRendererValue,
  gateDrawingHint,
  hitlGateIdentityKey,
  hitlRendererFieldName,
  isAlreadyResolvedError,
  isGroupedSetupRenderer,
  fallbackGateFieldsSchema,
  isSetupGateTaskId,
  midRunBooleanFieldHidesSubmit,
  readSchemaFieldGateForm,
  setupFieldRendererValue,
  nameTypedText,
  withContextSelectorEnvelope,
  withDeclaredRendererValues,
  wrapPrimitiveSetupPayload,
} from "./hitl-gate-submit";
import { HITL_PLACEHOLDER_FIELD_NAME } from "./humanize-field-name";
import { a2uiGateSurfaceId } from "@cinatra-ai/agent-ui-protocol";
import { FORM_SUBMIT_EVENT, readFormStepAnswer, type FormStep } from "@cinatra-ai/agent-ui-protocol/choice-translator";
import type { LifecycleCardHost } from "@cinatra-ai/agent-ui-protocol/renderable-views";
import type { LlmAttachmentRef } from "@cinatra-ai/llm";

/**
 * The per-host FRAME (§IX: "presence is not layout"), a total map so a new host
 * cannot be added to the epic without deciding its frame here.
 *
 * The bordered plate is the card treatment for a CONVERSATION, where the screen
 * has to separate itself from the turns around it; on the run's own page the
 * same content sits inside the panel's section and is not boxed a second time.
 */
const HOST_FRAME: Record<LifecycleCardHost, string> = {
  chat_thread:
    "my-3 flex w-full min-w-0 flex-col gap-3 rounded-card border border-line bg-surface-strong p-3.5",
  site_widget:
    "my-3 flex w-full min-w-0 flex-col gap-3 rounded-card border border-line bg-surface-strong p-3.5",
  run_card: "flex w-full min-w-0 flex-col gap-3",
  page_gate_region: "flex w-full min-w-0 flex-col gap-3",
};

/**
 * §I INPUT HIERARCHY — WHICH TREATMENT THE CARD'S FIELDS TAKE, PER HOST.
 *
 * The ratified drawing at the contract's pin, §I, under "The rule, wherever a
 * card meets a chat box", verbatim:
 *
 *   "Exactly one primary input is drawn per conversation, and it is the chat
 *    box. Any field a card carries is drawn subordinate to it. Where there is
 *    no chat box to be subordinate to — the run page and the review page — the
 *    card's field is the only input there is and takes the primary treatment
 *    instead. The hierarchy is between the two inputs, not a fixed look for
 *    either one."
 *
 * A TOTAL MAP, so a host cannot be added to the epic without deciding which
 * side of that rule it is on. The two conversation hosts have a chat box below
 * them; the run page and the review page do not.
 */
const FIELD_PRESENTATION: Record<LifecycleCardHost, HitlFieldPresentation> = {
  chat_thread: "subordinate",
  site_widget: "subordinate",
  run_card: "primary",
  page_gate_region: "primary",
};

export type HitlFieldPresentation = "subordinate" | "primary";

/**
 * THE ONE PLACE THE TREATMENT IS APPLIED — the card's FIELDS REGION, which is
 * the single element every field renderer this card can mount is drawn inside.
 *
 * WHY HERE AND NOT PER RENDERER. The card mounts whatever the gate's renderer
 * resolves to: a host-internal kind, a manifest binding onto a host kind, an
 * extension binding loading a component this repository has never read, the
 * grouped-setup form that resolves its own children, or the generic dispatch
 * renderer a presentation hint short-circuits to. A rule that each of those had
 * to opt into would reach the ones that were edited and silently miss the rest,
 * and could not reach an extension component at all. A scope on the REGION
 * reaches every one of them by containment, so a renderer that has never heard
 * of §I is still drawn subordinate inside a conversation.
 *
 * WHAT IT CANNOT REACH, stated rather than implied: anything a renderer draws
 * OUTSIDE this subtree — a popover or dialog portalled to `document.body`, or a
 * field inside a nested browsing context or a shadow root. Nothing shipped in
 * this repository draws a HITL field that way; an extension could, and that
 * would be its own work.
 *
 * The subordinate rules themselves live in the app stylesheet beside the other
 * cross-package card chrome (`src/app/globals.css`,
 * `.lifecycle-fields-subordinate`) — the same place `soft-panel` is defined,
 * which this region has always used.
 */
export const HITL_FIELDS_REGION_CLASS: Record<HitlFieldPresentation, string> = {
  // PRIMARY — the run card and the review page's gate region. §V.1 places the
  // fields "in their own detail region without a second outer box", so the
  // region draws no box, ground or inset of its own: the host's detail region
  // is the only frame. The fields keep the primary treatment of §I, because
  // nothing here gives up their weight (that is the subordinate class below).
  primary: "flex w-full min-w-0 flex-col gap-4",
  // SUBORDINATE — the region gives up the box and the fill (the class carries
  // the same give-ups down to every field inside it), and the card's own frame
  // around it is unchanged: §I takes the weight off the FIELD, not off the card.
  subordinate: "lifecycle-fields-subordinate flex w-full min-w-0 flex-col gap-4",
};

/**
 * The §I treatment this host's fields take. Exported so the run panel's own
 * host-supplied screen declares the SAME answer for the host it draws on rather
 * than a second opinion about it.
 */
export function hitlFieldPresentationFor(host: LifecycleCardHost): HitlFieldPresentation {
  return FIELD_PRESENTATION[host];
}

/** A setup gate's answer, as the renderer handed it out and the core takes it,
 *  with the gate it was written for (`hitlGateKey`). */
type SetupAnswer = { gateKey: string | null; payload: unknown; fieldName: string | undefined };

/**
 * The identity of the question on screen — the review task, the renderer and the
 * field it names. What is typed into one gate, and what a renderer offers to
 * hand back, belong to that gate and to no other.
 *
 * INJECTIVE, and it has to be. A separator-joined key is not: a review task id
 * ending in the separator and a renderer id beginning with it produce the same
 * string as a different pair, and this key is what decides whether a staged
 * answer or a registered flush still belongs to the gate on screen. Two gates
 * that collide would let one question be answered with the other's field. All
 * three parts are unconstrained strings that arrive from a run's own row, so the
 * encoding carries the boundaries rather than a chosen separator.
 */
export function hitlGateKey(gate: AgentHitlScreenGate): string {
  return hitlGateIdentityKey(gate);
}

/**
 * §I "NO SEND" — WHOSE CONTROL THE SEND IS, ON A SETUP GATE IN A CONVERSATION.
 *
 * The same clause that decides the treatment decides this, because it is one
 * sentence: where the field is drawn SUBORDINATE it gives up "the enclosing
 * box, the raised ground and the send affordance", and §I's own example draws
 * that field with no button at all. A send drawn INSIDE the subordinate field
 * is the second primary input the rule exists to forbid — it does not stop
 * being one because the component that drew it is a field renderer.
 *
 * On a SETUP gate the card drew no Continue of its own, so the renderer's own
 * button WAS the send and it sat inside the region. That is the shape this
 * moves: on a conversation host the card draws its own Continue outside the
 * region, and the renderer's own submit is not drawn inside it.
 *
 * TWO SHAPES ARE DELIBERATELY LEFT ALONE, and both are stated rather than
 * hidden:
 *
 *   · a MID-RUN gate, where the card ALREADY draws its own Continue and the
 *     renderer keeps whatever control it has. Nothing about that screen moves
 *     here. A mid-run renderer that draws its own send inside the region on a
 *     conversation host is a §I hole this does not close, and closing it means
 *     changing a screen this is not measuring;
 *   · a GROUPED-SETUP form, which owns ONE submit for the whole form and
 *     resolves its own children, so the card draws no Continue for it on any
 *     host and cannot take the form's over. Giving the card that form's send
 *     means the form handing its whole validated value out on demand, which is
 *     its own work.
 *
 * On the run page and the review page the field is the primary input and the
 * renderer keeps its own control — UNLESS IT HAS NONE (cinatra#3532). A
 * renderer whose registry entry declares no submit control of its own
 * (`FieldRendererEntry.drawsOwnSubmit`) leaves the reader nothing to press
 * there, which is not a hierarchy question at all: it is a field that cannot be
 * passed. The wizard's second field, drawn by a pack's own renderer, was exactly
 * that, and no run could be started through it. So on a primary host the card
 * takes the send for that field and only for that field — the fallback field,
 * which draws its own Continue, declares one and keeps it.
 */
export function cardOwnsTheSetupSend(
  host: LifecycleCardHost,
  gate: AgentHitlScreenGate,
  /** Does the renderer this gate mounts draw a submit control of its own? The
   *  default is the answer a caller that cannot say leaves behind: on a primary
   *  host the renderer keeps the send, exactly as before #3532. */
  rendererDrawsOwnSubmit: boolean = true,
): boolean {
  const { isMidRun, isGroupedSetup } = classifyHitlGate(gate);
  if (isMidRun || isGroupedSetup) return false;
  if (hitlFieldPresentationFor(host) === "subordinate") return true;
  return !rendererDrawsOwnSubmit;
}

/** One shared empty buffer, so "nothing typed yet" is one identity rather than
 *  a fresh object every render. */
const EMPTY_BUFFER: Record<string, unknown> = Object.freeze({});

/** The BROKER read, for a host that proves itself with its own credential. */
async function readHitlScreenThroughBroker(
  runId: string,
  auth: LifecycleCardAuth,
  ended?: AbortSignal,
): Promise<AgentHitlScreenState | null> {
  try {
    // cinatra#4217 fold 3: a read refused while the host's renewal was on its
    // way, or after it replaced the credential, is sent once more with the
    // renewed credential before its refusal is believed (`sendAcrossRenewal`).
    // Without it the card was taken away below for a refusal that said nothing
    // about the reader. `ended` (the card's read went stale) ends the wait, and
    // nothing more is sent.
    const response = await sendAcrossRenewal(
      auth,
      () =>
        fetch(LIFECYCLE_HITL_SCREEN_PATH, {
          method: "POST",
          headers: { "Content-Type": "application/json", ...auth.headers() },
          body: JSON.stringify({ runId }),
          credentials: auth.credentials,
          // The next event ends this read, so a request that hangs keeps no later read waiting.
          signal: ended,
        }),
      ended,
    );
    if (response === null) return null;
    // A REFUSAL IS AN ANSWER, NOT A FAILURE (convergence finding). The read
    // caches the last authorized answer so a transient 5xx does not blank a
    // question mid-edit — but a credential that was revoked or replaced while
    // the card stayed mounted comes back 401/403, and treating THAT as a
    // failure would leave the old question, and its current values, on screen
    // for a reader who may no longer see them. So an authorization refusal
    // collapses to the same silence a run that was never parked produces, and
    // the card goes away.
    if (response.status === 401 || response.status === 403) {
      return AGENT_HITL_SCREEN_NONE;
    }
    if (!response.ok) return null;
    return parseAgentHitlScreenState((await response.json()) as unknown);
  } catch {
    return null;
  }
}

/**
 * THE BROKER SUBMIT, for a host that proves itself with its own credential.
 *
 * The SAME answer the cookie door sends, addressed by the run as well as the
 * gate: a credential-declaring surface names its card by a run id off the
 * transcript, so the server re-derives that run's own gate and refuses an id
 * that is not it. Nothing here is trusted — the route re-authorizes from
 * scratch and runs the run's own access rules.
 *
 * Returns whether the answer LANDED. A refusal is not a landing: the screen
 * stays exactly as it was with the answer still in hand, which is what the
 * cookie door does when the action throws.
 */
async function submitHitlScreenThroughBroker(input: {
  runId: string;
  reviewTaskId: string;
  readListAgain?: true;
  values?: unknown;
  fieldName?: string;
  auth: LifecycleCardAuth;
}): Promise<boolean> {
  try {
    const response = await fetch(LIFECYCLE_HITL_SCREEN_SUBMIT_PATH, {
      method: "POST",
      headers: { "Content-Type": "application/json", ...input.auth.headers() },
      body: JSON.stringify({
        runId: input.runId,
        reviewTaskId: input.reviewTaskId,
        readListAgain: input.readListAgain,
        values: input.values,
        ...(input.fieldName !== undefined ? { fieldName: input.fieldName } : {}),
      }),
      credentials: input.auth.credentials,
    });
    if (!response.ok) return false;
    const body = (await response.json()) as { outcome?: { ok?: unknown } };
    return body?.outcome?.ok === true;
  } catch {
    return false;
  }
}

/**
 * THE SCREEN'S OWN STATE, KEPT BY THE CONTAINER THAT MOVES IT (cinatra#3193).
 *
 * A conversation may have to MOVE this card between two containers: the turn
 * that carries a settled schedule card draws the agent's own next screen in a
 * marked place of its own rather than beside the card, and which of the two
 * that is becomes known only when the schedule settles - which can be long
 * after a person started typing into the screen. The two placements have
 * different parents, so React reconciles them as different trees: the instance
 * that was on screen is unmounted and a new one is mounted in its place.
 *
 * What that costs, without this, is everything the instance was holding: the
 * authorized answer it had already read (so the screen BLANKS for as long as
 * the re-read takes) and the half-typed answer the person had not sent yet (so
 * their words are simply gone). Neither is acceptable for a card that exists to
 * be answered.
 *
 * So the state that must outlive the move is held by the container that CAUSES
 * the move, in a box it passes down, and this card reads it on mount and writes
 * it on every change. It is deliberately NOT a module-level cache: the box
 * belongs to one container and one run, it dies with the turn that owns it, and
 * a card whose host passes none behaves exactly as it always did.
 *
 * NOTHING HERE IS AN AUTHORIZATION. The carried state is an answer this very
 * card already resolved for this reader in this tab, re-read from scratch on
 * mount like every other mount; it shortens the blank, it never stands in for a
 * read.
 */
export type AgentHitlScreenCarry = {
  /** The run the carried state belongs to. A box holding another run's answer
   *  is not this card's answer and is ignored. */
  runId: string;
  /** The last authorized answer, or `null` if none has landed yet. */
  state: AgentHitlScreenState | null;
  /** The signal that answer was read for (cinatra#7673). */
  wireRef: string | null;
  /** The gate the buffer below was typed into (`hitlGateKey`), so a buffer that
   *  belongs to a question no longer on screen is dropped exactly as it is
   *  inside one instance's lifetime. */
  gateKey: string | null;
  /** What the person typed and has not sent. */
  buffered: Record<string, unknown>;
};

/** The box itself — a ref the moving container owns. */
export type AgentHitlScreenCarrier = { current: AgentHitlScreenCarry | null };

const HITL_READ_RETRY_MS = 3_000;
const HITL_READ_MAX_RETRIES = 5;

/** Every event starts a read. While the signal is present and the last read brought no form, it is repeated, at most
 *  five times for one event; not after a failure when the form of this signal, or the form just answered here, is on the
 *  screen. Keep the last authorized state on failure. */
export function useAgentHitlScreenState(params: {
  runId: string;
  wireRef: string | null;
  /** Raised when the answer given on this card was sent. */
  reloadToken: number;
  auth: LifecycleCardAuth | null;
  /** The answer a previous instance of this same card already held for this
   *  same run (cinatra#3193). Seeds the first frame so a card that was MOVED
   *  rather than opened does not blank while it re-reads. */
  carried?: Pick<AgentHitlScreenCarry, "state" | "wireRef"> | null;
  /** Where to put every answer this hook lands, so it outlives the move. */
  onResolved?: (state: AgentHitlScreenState, wireRef: string | null) => void;
}): AgentHitlScreenState | null {
  const { runId, wireRef, reloadToken, auth, carried, onResolved } = params;
  const [resolved, setResolved] = useState<{ runId: string; state: AgentHitlScreenState } | null>(
    () => (runId && carried?.state ? { runId, state: carried.state } : null),
  );
  const [focusToken, setFocusToken] = useState(0);
  // The read that is open, kept across restarts of the effect below: a server
  // action cannot be cancelled, so the next read starts when this one has ended.
  const openRead = useRef<Promise<void>>(Promise.resolve());
  // The signal whose form is on the screen. A card that was moved brings both along.
  const formOf = useRef(carried?.state?.state === "asking" ? { runId, wireRef: carried.wireRef } : null);
  // The last sending a read was started for.
  const sending = useRef(reloadToken);

  useEffect(() => {
    if (typeof window === "undefined") return;
    const onFocus = () => setFocusToken((n) => n + 1);
    window.addEventListener("focus", onFocus);
    return () => window.removeEventListener("focus", onFocus);
  }, []);

  useEffect(() => {
    if (!runId) return;
    // Each start of this effect is one event, and each event has its own further reads.
    const sent = sending.current !== reloadToken;
    sending.current = reloadToken;
    let retries = 0;
    let timer: ReturnType<typeof setTimeout> | undefined;
    // Ends a broker read's wait across the host's renewal (cinatra#4217 fold 3)
    // when this read goes stale.
    const ended = new AbortController();
    async function read() {
      const state = auth
        ? await readHitlScreenThroughBroker(runId, auth, ended.signal)
        : await getAgentHitlScreenStateAction({ runId }).catch(() => null);
      if (ended.signal.aborted) return;
      if (state !== null) {
        setResolved({ runId, state });
        onResolved?.(state, wireRef);
        formOf.current = state.state === "asking" ? { runId, wireRef } : null;
      }
      // A failed read leaves the form where it is. When it is the form of this signal, or the one just answered
      // (for whichever signal it was read), a repeat could only take it away.
      const formStands = formOf.current?.runId === runId && (sent || formOf.current.wireRef === wireRef);
      if (wireRef !== null && !formStands && retries < HITL_READ_MAX_RETRIES) {
        retries += 1;
        timer = setTimeout(start, HITL_READ_RETRY_MS);
      }
    }
    function start() {
      openRead.current = openRead.current
        .then(() => (ended.signal.aborted ? undefined : read()))
        .catch(() => undefined);
    }
    start();
    return () => {
      clearTimeout(timer);
      ended.abort();
    };
    // `onResolved` is deliberately NOT a dependency: it is a write-through into
    // the host's box, and re-issuing an authorized read because a callback
    // identity changed would be a second request for nothing.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [runId, wireRef, reloadToken, focusToken, auth]);

  // An answer that belongs to a DIFFERENT run is not this card's answer.
  return resolved && resolved.runId === runId ? resolved.state : null;
}

/**
 * THE FIELDS — the shipped renderer the gate's own `x-renderer` selects.
 *
 * The resolution is the run panel's, not a second one: the same registry, the
 * same placeholder key for SELECTION, the same real field identity for the
 * rendered label, and the same `x-renderer` strip before the schema reaches the
 * renderer (so a renderer that re-resolves internally cannot recurse).
 */
/**
 * WHICH KIND OF GATE THIS IS — the run panel's own classification, read from the
 * same shipped helpers rather than guessed here (convergence finding).
 *
 * A first version branched on the VALUE the renderer handed back — an object
 * buffered, a primitive submitted — and that is not the rule the panel applies.
 * The panel decides by the gate's RENDERER: a mid-run gate (an output step,
 * or one whose manifest declares `midRunHitl`) buffers into the outer
 * Continue, and everything else takes the setup-loop path, where the value is
 * wrapped under the gate's own field name and submitted. An OBJECT-typed setup
 * field is exactly where the two disagree: the panel submits it as
 * `{ [fieldName]: object }` with the field name beside it, and a card that
 * spread it into its buffer would submit top-level keys with no field name —
 * merging into the wrong inputs, or leaving the setup loop paused for ever.
 *
 * An output step is one whose binding declares an A2UI mid-run translator
 * (cinatra#5444), never one whose id ends in `:output`. The run panel still
 * reads that suffix; every first-party output binding declares the
 * translator, so the two agree on today's agents.
 */
function classifyHitlGate(gate: AgentHitlScreenGate): {
  isMidRun: boolean;
  isGroupedSetup: boolean;
} {
  return {
    isMidRun: hasMidRunOutputBinding(gate.xRenderer) || hasMidRunHitlBinding(gate.xRenderer),
    isGroupedSetup: isGroupedSetupRenderer(gate.xRenderer),
  };
}

/**
 * The DRAWING HINT of a step during the run, read as the panel reads it
 * (`gateDrawingHint`, cinatra#5951): from the pause's own road, never from its
 * current values, and none for a question about one of the outer agent's
 * inputs. The same short-circuit through the generic dispatch renderer when
 * one is present.
 */
function presentationHintOf(gate: AgentHitlScreenGate): PresentationHint | null {
  return gateDrawingHint(gate) as PresentationHint | null;
}

/**
 * "Nothing is connected" — the honest starting point, and the whole answer on a
 * surface that cannot ask. Frozen so it is one identity rather than a new
 * object per render.
 */
const NO_CONNECTED_APPS: FieldRendererContext = Object.freeze({ connectedApps: [] });

/**
 * THE READER'S CONNECTED SENDING ACCOUNTS, on a host that can ask for them.
 *
 * WHY THE CARD HAS TO LOAD THIS. A renderer's condition or its component may
 * read the reader's connectivity, and inside a conversation the run panel
 * STANDS DOWN in favour of this card. The panel loads this context for its own
 * screen; without the card loading it too, the two surfaces would hand the same
 * renderer a different context for the same reader. So it is loaded through the
 * SAME shipped action the panel calls.
 *
 * ONLY WHERE THERE IS A SESSION TO ASK WITH. The action is cookie-bound. On a
 * credential-declaring host it is never called — that is the ambient-cookie
 * hazard this card's containment exists for — and the context stays "nothing is
 * connected", which is not a guess: it is the truthful statement that this
 * surface cannot see the reader's connections, and it makes a connectivity-gated
 * renderer decline to match rather than draw against connectivity it cannot
 * prove.
 */
function useFieldRendererContext(runId: string, cookieSession: boolean): FieldRendererContext {
  const [loaded, setLoaded] = useState<{ connectedApps: string[] } | null>(null);
  useEffect(() => {
    if (!cookieSession) return;
    let live = true;
    void getFieldRendererContextForAgentBuilderAction()
      .then((data) => {
        if (live) setLoaded({ connectedApps: data.connectedApps });
      })
      .catch(() => {
        // A context that could not be read is not a context: the card keeps the
        // empty one, which declines connectivity-gated renderers rather than
        // matching them on a guess.
      });
    return () => {
      live = false;
    };
  }, [cookieSession]);
  return useMemo<FieldRendererContext>(() => {
    if (!cookieSession || loaded === null) return NO_CONNECTED_APPS;
    return {
      connectedApps: loaded.connectedApps,
      runId,
    };
  }, [cookieSession, loaded, runId]);
}

/**
 * The registry entry a gate resolves to, and whether it may be mounted without
 * a cookie session.
 *
 * Resolved the way `AgentHitlScreenFields` resolves it — the same registry, the
 * same placeholder key, the same schema with the gate's `x-renderer` on it — so
 * the card's decision and the region's rendering can never disagree about which
 * component is in question.
 *
 * A PRESENTATION HINT short-circuits to `true`: that path draws the card's OWN
 * `DispatchRenderer` and reaches no registry entry at all.
 */
function gateRendererIsSessionFree(runId: string, gate: AgentHitlScreenGate): boolean {
  if (presentationHintOf(gate) !== null) return true;
  // ABSENT MEANS UNSAFE — including "no entry at all", which draws nothing
  // anyway and must not be reported as a mountable renderer.
  return resolveHitlGateEntry(runId, gate)?.credentialSafe === true;
}

/**
 * CAN THE CARD ACTUALLY ANSWER FOR THIS GATE? — the other half of the takeover,
 * because taking a send away without being able to deliver one strands the
 * reader, which is the regression `agentic-run-panel.tsx` records from the last
 * time a surface hid the submit.
 *
 * The card answers through the renderer's `onChange`, which is the SAME channel
 * the renderer's own button uses — that button has no other way to submit
 * either. So the takeover holds exactly where the region mounts a renderer this
 * card hands `onChange` to: a resolved registry entry, and no presentation hint
 * (that path draws the card's own `DispatchRenderer`, which is given neither
 * `onChange` nor a flush).
 *
 * WHAT IT STILL CANNOT SEE, stated rather than claimed away: a renderer that
 * HONOURS `hideSubmit`, registers no flush, and calls `onChange` only from the
 * button it has just been told not to draw. That renderer has opted into being
 * driven by its host while offering the host no way to drive it. One that
 * ignores `hideSubmit` keeps its own control and keeps working.
 */
function gateMountsAnAnsweringRenderer(runId: string, gate: AgentHitlScreenGate): boolean {
  if (presentationHintOf(gate) !== null) return false;
  return resolveHitlGateEntry(runId, gate) !== null;
}

/**
 * DOES THE RENDERER THIS GATE MOUNTS DRAW A SUBMIT CONTROL OF ITS OWN?
 * (cinatra#3532.) The entry's own declaration, resolved the way the region
 * resolves it — absent means it declares none, and the card's Continue is then
 * this field's only way forward. A PRESENTATION HINT draws the card's own
 * `DispatchRenderer`, which the card hands no `onChange`, so it is reported as
 * carrying its own control and the takeover does not reach it (the condition it
 * rides on withholds it anyway).
 */
function gateRendererDrawsOwnSubmit(runId: string, gate: AgentHitlScreenGate): boolean {
  if (presentationHintOf(gate) !== null) return true;
  return resolveHitlGateEntry(runId, gate)?.drawsOwnSubmit === true;
}

/** The field-renderer registry's version, as a React value (cinatra#5849). A
 *  runtime-installed package's bindings are registered after the first paint
 *  by the run panel that fetched them; in a conversation this card is drawn
 *  beside that panel, not inside it. A reader that keeps a registry
 *  resolution lists this value among its inputs, so it resolves again when
 *  the registry changes, wherever the registration came from. */
export function useFieldRendererRegistryVersion(): number {
  return useSyncExternalStore(
    fieldRendererRegistry.subscribe,
    fieldRendererRegistry.getVersion,
    fieldRendererRegistry.getVersion,
  );
}

/** The registry entry this gate resolves to, or null — resolved the way
 *  `AgentHitlScreenFields` resolves it, so the card's decisions and the region's
 *  rendering can never disagree about which component is in question. */
function resolveHitlGateEntry(runId: string, gate: AgentHitlScreenGate) {
  const fieldSchema: Record<string, unknown> = {
    ...gate.inputSchema,
    "x-renderer": gate.xRenderer,
  };
  const context: FieldRendererContext = {
    // REQUIRED, AND THE ASSERTION THAT HID IT IS GONE (convergence). The
    // registry evaluates every entry's condition by priority, and a shipped
    // condition reads `context.connectedApps` before anything narrows to its
    // own renderer — so an omitted field is not a missing hint, it is a throw
    // on the way to an unrelated gate's renderer. The empty list is the type's
    // own documented default and it is the TRUTH here: this card knows nothing
    // about which apps the reader has connected, and a condition gated on one
    // must therefore not match.
    connectedApps: [],
    runId,
    allFieldValues: gate.currentValues,
    xRenderer: gate.xRenderer,
  };
  return (
    fieldRendererRegistry.resolve(HITL_PLACEHOLDER_FIELD_NAME, fieldSchema, context) ?? null
  );
}

export function AgentHitlScreenFields({
  runId,
  host,
  gate,
  buffered,
  onBuffer,
  onSubmitField,
  onSubmitBuffer,
  withholdRenderer,
  rendererContext,
  hideRendererSubmit,
  registerFlush,
  gateKey,
}: {
  runId: string;
  /** THE HOST THIS REGION IS DRAWN ON — §I's hierarchy is a fact about the
   *  surface, not about the field, so the card hands its host to the field it
   *  mounts and the region decides the treatment once, for every renderer. */
  host: LifecycleCardHost;
  gate: AgentHitlScreenGate;
  buffered: Record<string, unknown>;
  onBuffer: (next: Record<string, unknown>) => void;
  onSubmitField: (payload: unknown, payloadFieldName: string | undefined) => Promise<void>;
  /** The grouped-setup form owns its own submit — this is what it lands on. */
  onSubmitBuffer: (next: Record<string, unknown>) => Promise<void>;
  /** This renderer talks to the server on its OWN cookie and this host has no
   *  session — see the header. The region is drawn; the renderer is not. */
  withholdRenderer?: boolean;
  /** The reader's connected sending accounts, where the host could ask for
   *  them. Empty on a host that cannot — see `useFieldRendererContext`. */
  rendererContext?: FieldRendererContext;
  /** §I "no send" — the CARD owns the send on this host, so the renderer's own
   *  submit is not drawn inside the field. Carried through the SHARED renderer
   *  props contract (`hideSubmit`, which every field renderer receives and
   *  which says in as many words that a renderer drawing its own Continue must
   *  skip it), never through a per-renderer flag, so it reaches a component
   *  this repository has never read. The stylesheet scope below it is the
   *  containment backstop for one that ignores the contract. */
  hideRendererSubmit?: boolean;
  /** How the card asks the renderer for what is in it. The shipped renderers
   *  hold the reader's text locally and hand it out through this — which is the
   *  SAME call their own Continue makes — so the card's Continue submits
   *  exactly what that button submitted. Tagged with the gate the region drew,
   *  so a registration cannot outlive the question it belongs to. */
  registerFlush?: (key: string, fn: () => Promise<void>) => void;
  /** The gate identity a registration is tagged with. */
  gateKey?: string;
}): ReactElement {
  // Drawn again when the registry changes, so the entry below is current.
  useFieldRendererRegistryVersion();
  const { isMidRun, isGroupedSetup } = classifyHitlGate(gate);
  const hint = presentationHintOf(gate);
  const fieldSchema: Record<string, unknown> = {
    ...gate.inputSchema,
    "x-renderer": gate.xRenderer,
  };
  const context: FieldRendererContext = {
    // The HOST'S context — the reader's connected sending accounts where the
    // host could ask for them, and the honest empty list where it could not.
    // `connectedApps` is REQUIRED and the assertion that hid its absence is
    // gone: the registry evaluates every condition by priority, and a shipped
    // one reads it before anything narrows to its own renderer.
    ...(rendererContext ?? NO_CONNECTED_APPS),
    runId,
    allFieldValues: { ...gate.currentValues, ...buffered },
    xRenderer: gate.xRenderer,
  };
  const entry =
    hint || withholdRenderer === true
      ? null
      : fieldRendererRegistry.resolve(HITL_PLACEHOLDER_FIELD_NAME, fieldSchema, context);
  const { "x-renderer": _xr, ...renderSchema } = fieldSchema;
  void _xr;
  const Renderer = entry?.renderer ?? null;
  // cinatra#6168 - a paused gate whose declared fields the fallback draws is
  // drawn as the stepper draws it (`fallbackGateFieldsSchema`): from its
  // reading's schema, inside the hold, so one frame holds the declared fields
  // and the Continue waits until every declared value is written (design V.1).
  const fallbackFieldsSchema = fallbackGateFieldsSchema({
    xRenderer: gate.xRenderer,
    reviewTaskId: gate.reviewTaskId,
    schema: gate.inputSchema,
  });

  const presentation = hitlFieldPresentationFor(host);
  const flushKey = gateKey ?? hitlGateKey(gate);
  // WHAT THE FIELD SHOWS WHILE THE CARD HOLDS ITS ANSWER (cinatra#3532,
  // convergence finding 1). Where the card owns the send, a setup field's
  // change is staged rather than sent, and a renderer controlled by `value`
  // (a controlled textarea reads it and keeps no state of its own) would
  // otherwise clear itself after every keystroke. Keyed by the gate, so a
  // draft never seeds the next question.
  const [setupDraft, setSetupDraft] = useState<{ key: string; value: unknown } | null>(
    null,
  );
  const registerRendererFlush = registerFlush
    ? (fn: () => Promise<void>) => registerFlush(flushKey, fn)
    : undefined;

  return (
    <div
      className={HITL_FIELDS_REGION_CLASS[presentation]}
      data-conformance-id="hitl-screen-fields"
      // §I, READABLE OFF THE DOM. A capture is graded on what the picture shows,
      // so the region says which side of the hierarchy it is on rather than
      // leaving a reader to infer it from a class list.
      data-field-presentation={presentation}
      // §I "no send", READABLE OFF THE DOM and the hook the stylesheet's own
      // backstop hangs on: the region says the card owns the send rather than
      // leaving a reader to infer it from the absence of a button.
      {...(hideRendererSubmit === true ? { "data-send-affordance": "card" } : {})}
    >
      {withholdRenderer === true ? (
        // WITHHELD, not broken: the region is the anchor a capture is graded
        // on, so it is drawn — empty — rather than the card losing its shape.
        // The Continue beside it is withheld for the same reason.
        null
      ) : hint !== null ? (
        // Presentation-first, exactly as the panel reads it: a gate that
        // embedded a hint is drawn through the generic dispatch renderer rather
        // than through a per-renderer resolution.
        <DispatchRenderer
          // A new instance for each gate (cinatra#3380), as the registry
          // renderer below.
          key={hitlGateKey(gate)}
          hint={hint}
          mode="edit"
        />
      ) : Renderer === null ? (
        <p className="text-sm text-muted-foreground">
          Waiting for input — no renderer configured for this step.
        </p>
      ) : (
        <GateContinueHoldContext.Provider value={fallbackFieldsSchema !== null}>
        <Renderer
          // The full gate identity (review task, renderer, field), as the buffer
          // is keyed (cinatra#3380, cinatra#3035): a later gate remounts with no pick.
          key={hitlGateKey(gate)}
          fieldName={hitlRendererFieldName(gate.fieldName ?? undefined)}
          schema={fallbackFieldsSchema ?? renderSchema}
          value={
            hideRendererSubmit === true &&
            setupDraft !== null &&
            setupDraft.key === flushKey
              ? setupDraft.value
              : setupFieldRendererValue(
                  { ...gate.currentValues, ...buffered },
                  gate.fieldName ?? undefined,
                  renderSchema,
                )
          }
          onChange={
            isMidRun
              ? async (next: unknown) => {
                  // MID-RUN: buffer into the outer Continue. A grouped-setup
                  // form owns its own submit, so it approves immediately and
                  // the reader only ever sees one Continue.
                  let nextBuffered = buffered;
                  if (next && typeof next === "object" && !Array.isArray(next)) {
                    nextBuffered = { ...buffered, ...(next as Record<string, unknown>) };
                    onBuffer(nextBuffered);
                  }
                  if (isGroupedSetup) await onSubmitBuffer(nextBuffered);
                }
              : async (next: unknown) => {
                  // SETUP-LOOP: the value belongs UNDER the gate's own field
                  // name — including an object-typed one — because the server
                  // merge keys off `fieldName` to know which input slot to
                  // fill, and a raw value with no field name silently no-ops
                  // and re-emits the same gate for ever.
                  const { payload, payloadFieldName } = wrapPrimitiveSetupPayload(
                    gate.fieldName ?? undefined,
                    next,
                    {
                      objectTypedField:
                        (renderSchema as { type?: string } | undefined)?.type === "object",
                    },
                  );
                  // The field goes on showing what the reader put in it while
                  // the card holds the send (cinatra#3532, finding 1).
                  if (hideRendererSubmit === true) {
                    setSetupDraft({ key: flushKey, value: next });
                  }
                  await onSubmitField(nameTypedText({ reviewTaskId: gate.reviewTaskId, schema: gate.inputSchema, xRenderer: gate.xRenderer }, payload), payloadFieldName);
                }
          }
          context={context}
          mode="edit"
          // A boolean field on a mid-run gate is told the same (cinatra#4310):
          // the card's own Continue beneath this region is that gate's one
          // control. `data-send-affordance` above is unchanged by it.
          hideSubmit={
            hideRendererSubmit === true ||
            midRunBooleanFieldHidesSubmit({ isMidRun, isGroupedSetup, fieldSchema: renderSchema })
          }
          registerFlush={registerRendererFlush}
        />
        </GateContinueHoldContext.Provider>
      )}
    </div>
  );
}

/**
 * THE CONTINUE — the one control the screen offers, and the same answer the run
 * panel submits: `{…buffered, approved, approvedAt}`, the context-selector
 * envelope filled only when the renderer wrote none, and the attachment
 * envelope applied for every gate that is not a setup gate.
 */
function HitlContinueControl({
  submitting,
  blocked,
  held = false,
  awaitingRendererValue = false,
  answered = false,
  onPress,
}: {
  /** The question is answered and only read: nothing is left to send. */
  answered?: boolean;
  submitting: boolean;
  blocked: boolean;
  /** The gate's renderer reports its value unsendable: inert, with no credential title. */
  held?: boolean;
  /** cinatra#3380 — the gate declares a value its renderer must produce and the
   *  renderer has written none yet. Unavailable, with no title: `blocked` keeps
   *  its credential meaning and its sentence. */
  awaitingRendererValue?: boolean;
  onPress: () => Promise<void>;
}): ReactElement | null {
  if (answered) return null;
  return (
    <div className="flex justify-end items-center gap-2 pt-2 border-t border-line">
      <Button
        size="sm"
        className="gap-1.5"
        data-action="submit-hitl-screen"
        disabled={submitting || blocked || held || awaitingRendererValue}
        {...(blocked
          ? {
              title:
                "Continue this run where you are signed in to Cinatra — this surface carries no credential for the decision.",
            }
          : {})}
        onClick={() => void onPress()}
      >
        {submitting ? "Continuing…" : "Continue"}
        <ArrowRight className="h-3.5 w-3.5" />
      </Button>
    </div>
  );
}

export function AgentHitlScreenContinue({
  gate,
  buffered,
  submitting,
  blocked,
  onContinue,
}: {
  gate: AgentHitlScreenGate;
  buffered: Record<string, unknown>;
  submitting: boolean;
  /** This host has NO identity to answer with — neither a cookie session nor a
   *  declared credential. The control is drawn and inert rather than firing a
   *  request the server would have to guess the caller of. */
  blocked: boolean;
  onContinue: (payload: Record<string, unknown>) => Promise<void>;
}): ReactElement {
  return (
    <HitlContinueControl
      submitting={submitting}
      blocked={blocked}
      // cinatra#3380 — the same rule the run panel and the stepper apply to
      // their mid-run Continue (`hitl-gate-submit.ts`): a gate that declares
      // a value its renderer must produce waits for the renderer to write one.
      // A gate that carries a presentation hint is drawn through the generic
      // dispatch renderer, which writes nothing, so it is out of the rule.
      awaitingRendererValue={
        presentationHintOf(gate) === null && gateAwaitsRendererValue(gate.inputSchema, buffered)
      }
      onPress={async () => {
        let payload: Record<string, unknown> = {
          ...buffered,
          approved: true,
          approvedAt: new Date().toISOString(),
        };
        if (!isSetupGateTaskId(gate.reviewTaskId)) {
          payload = applyAttachmentEnvelopeUserResponseOnly(payload, []);
        }
        payload = withContextSelectorEnvelope(gate.xRenderer, gate.currentValues, payload);
        // cinatra#3380 — a key the gate declares and the renderer wrote is sent as
        // the renderer wrote it, over approved, approvedAt and the wraps above.
        if (presentationHintOf(gate) === null) {
          payload = withDeclaredRendererValues(gate.inputSchema, buffered, payload);
        }
        await onContinue(payload);
      }}
    />
  );
}

/**
 * THE CARD'S CONTINUE ON A SETUP GATE — the same control, the same anchor, and
 * the SAME submit the renderer's own button made.
 *
 * A setup-loop gate submits ON CHANGE: the renderer's button calls `onChange`
 * with what the reader typed, the card wraps it under the gate's own field name
 * with the shipped `wrapPrimitiveSetupPayload`, and hands it to the one submit
 * core. This control changes NOTHING about that path. It asks the renderer for
 * its value through the shared props contract's own flush — which is the same
 * call the renderer's button makes — and then submits what came back, wrapped
 * by the same helper, through the same core.
 *
 * WHY IT EXISTS. §I forbids a send inside the subordinate field, and on a
 * conversation host that button was the only way forward. Taking it away
 * without putting the card's own control in its place would strand the reader —
 * which is exactly the regression `agentic-run-panel.tsx` records from the last
 * time a surface hid it. So the send MOVES rather than disappearing: out of the
 * field, onto the card, where §I says the card's own control belongs.
 */
export function AgentHitlScreenSetupContinue({
  submitting,
  blocked,
  held,
  onContinue,
}: {
  submitting: boolean;
  blocked: boolean;
  held?: boolean;
  onContinue: () => Promise<void>;
}): ReactElement {
  return (
    <HitlContinueControl submitting={submitting} blocked={blocked} held={held} onPress={onContinue} />
  );
}

/**
 * THE HITL SCREEN CARD. `runId` is the run the host's transcript or panel
 * already names; every fact drawn below comes from the authorized read, and the
 * card renders nothing at all until one lands.
 */
export function AgentHitlScreenCard({
  runId,
  wireRef,
  screen,
  carrier,
}: {
  runId: string;
  /**
   * The run's own wire ref for this moment, when the host has a stream. A pure
   * CHANGE SIGNAL: nothing is read out of it, and a forged one buys nothing,
   * because the read below re-authorizes from scratch.
   */
  wireRef?: string | null;
  /**
   * The pause screen this host already draws. Given, it is framed as-is — which
   * is how the run page keeps its screen and every adjunct that belongs to that
   * surface. Absent, the card composes the shipped fields and Continue itself.
   */
  screen?: ReactNode;
  /**
   * WHERE THIS CARD'S STATE LIVES WHEN THE HOST MOVES IT (cinatra#3193). See
   * `AgentHitlScreenCarry`: a host that draws this card in two different
   * containers passes a box of its own, and the card reads it on mount and
   * writes it on every change, so neither the authorized answer nor the
   * person's half-typed one is lost to the relocation. Omitted - which is every
   * host that never moves the card - the card keeps its state exactly where it
   * always did.
   */
  carrier?: AgentHitlScreenCarrier;
}): ReactElement | null {
  const host = useLifecycleCardHost();
  const auth = useLifecycleCardAuth();
  const cookieSession = useCookieSessionSurface();
  // The body below keeps its registry reads; a runtime binding registered
  // after they ran (by a run panel beside this card) changes this value.
  const registryVersion = useFieldRendererRegistryVersion();
  // The review page and a chat turn draw this card with no run panel, so the
  // card loads the runtime bindings itself where there is a session cookie
  // (one request, shared with a panel mounted beside it). Without a cookie
  // (the widget) it loads none, as before: the action answers [] there.
  useRuntimeFieldRendererBindings(cookieSession);
  const answeredRegister = useAnsweredHitlQuestionRegister();
  const rendererContext = useFieldRendererContext(runId, cookieSession);
  const present = host !== null;

  const [reloadToken, setReloadToken] = useState(0);
  // THE BOX'S OWN CONTENTS, READ ONCE, ON MOUNT. A box holding another run's
  // state is not this card's state, so it is ignored rather than adopted.
  const carriedRef = useRef<AgentHitlScreenCarry | null>(
    carrier?.current?.runId === runId ? carrier.current : null,
  );
  const writeCarry = useCallback(
    (patch: Partial<Omit<AgentHitlScreenCarry, "runId">>) => {
      if (!carrier) return;
      const base: AgentHitlScreenCarry =
        carrier.current?.runId === runId
          ? carrier.current
          : { runId, state: null, wireRef: null, gateKey: null, buffered: EMPTY_BUFFER };
      carrier.current = { ...base, ...patch, runId };
    },
    [carrier, runId],
  );
  // THE BUFFER AND THE GATE IT WAS WRITTEN FOR ARE ONE VALUE (cinatra#3380). The
  // renderer can write from a layout effect when it mounts (a list with nothing
  // to pick answers with a no-pick value), which runs before the card's own
  // gate-change effect. A write that says its gate survives that effect, and a
  // buffer of another gate is simply not read.
  const [bufferedFor, setBufferedFor] = useState<{
    gateKey: string | null;
    values: Record<string, unknown>;
  }>(() => ({
    // SEEDED FROM THE BOX (cinatra#3193), so a card that was MOVED mid-answer
    // knows which question the words it is holding were typed into. A card with
    // no box starts where it always did: holding nothing, for no gate.
    gateKey: carriedRef.current?.gateKey ?? null,
    values: carriedRef.current?.buffered ?? EMPTY_BUFFER,
  }));
  const setBuffered = useCallback(
    (forGate: string | null, next: Record<string, unknown>) => {
      setBufferedFor({ gateKey: forGate, values: next });
      writeCarry({ gateKey: forGate, buffered: next });
    },
    [writeCarry],
  );
  // A LANDING CLEARS ONLY ITS OWN GATE'S BUFFER (cinatra#3380). A submit can stay
  // in flight until the run has reached its next gate, and that gate's renderer
  // can already have written its answer when the old request lands. The check is
  // on the buffer as it is then, not as the submit saw it, for the state and for
  // the box alike.
  const clearBufferOf = useCallback(
    (forGate: string | null) => {
      setBufferedFor((held) =>
        held.gateKey === forGate ? { gateKey: forGate, values: EMPTY_BUFFER } : held,
      );
      if (carrier?.current?.runId === runId && carrier.current.gateKey === forGate) {
        writeCarry({ buffered: EMPTY_BUFFER });
      }
    },
    [carrier, runId, writeCarry],
  );
  const [submitting, setSubmitting] = useState(false);

  // THE SETUP GATE'S ANSWER, HELD BETWEEN THE FIELD AND THE CARD'S CONTINUE.
  //
  // A setup-loop gate has always submitted ON CHANGE, because the renderer's own
  // button was the send. On a conversation host §I moves that send onto the card
  // (`cardOwnsTheSetupSend`), so the same `onChange` now STAGES what it would have
  // submitted — byte for byte, the same `wrapPrimitiveSetupPayload` output under
  // the same field name — and the card's Continue submits it through the same
  // core. A ref rather than state on purpose: the flush below calls `onChange`
  // synchronously, and a state write would not be readable in the same turn.
  const setupAnswerRef = useRef<SetupAnswer | null>(null);
  // How the card asks the field for what is in it, through the shared renderer
  // props contract. The shipped renderers hold the reader's text locally and
  // hand it out here — the SAME call their own Continue makes.
  //
  // KEYED BY THE GATE, and for the same reason the buffer is: a renderer that
  // has been replaced can still be holding the previous question's text, and a
  // flush called on it would answer the NEW question with the OLD field. It
  // cannot be CLEARED on a gate change instead, because a child's effect runs
  // before its parent's — the renderer registers for the new gate first and the
  // parent would then throw that registration away.
  const flushRef = useRef<null | { key: string; fn: () => Promise<void> }>(null);
  const registerRendererFlush = useCallback((key: string, fn: () => Promise<void>) => {
    flushRef.current = { key, fn };
  }, []);

  // THE HOST OWNS THE GATE WHEN IT OWNS THE DRAWING. See the header: a host that
  // hands in a screen has already decided the run is asking, so the card asks
  // the server nothing on that path and can never withhold what its host draws.
  //
  // AND ONLY WHERE THERE IS A SESSION TO DRAW IT WITH (convergence). The
  // production topology already only supplies a screen from the run panel,
  // which declares a cookie host — but the invariant belongs on the card's own
  // boundary rather than on a fact about today's callers, because a screen
  // handed in from a credential-declaring host would be exactly the unaudited
  // subtree this card's containment exists to keep off that surface. Where it
  // does not hold the card composes its own body instead, under the rules
  // above, rather than drawing nothing.
  const hostSuppliesScreen = screen !== undefined && cookieSession;

  // Hooks run unconditionally (rules of hooks); a surface with no declared host —
  // or one that supplies its own screen — asks for nothing, because the empty
  // run id short-circuits the read.
  const onResolvedState = useCallback(
    (next: AgentHitlScreenState, readFor: string | null) => writeCarry({ state: next, wireRef: readFor }),
    [writeCarry],
  );
  const state = useAgentHitlScreenState({
    runId: present && !hostSuppliesScreen ? runId : "",
    wireRef: wireRef ?? null,
    reloadToken,
    auth,
    carried: carriedRef.current,
    onResolved: onResolvedState,
  });

  const gate = state !== null && state.state === "asking" ? state.gate : null;
  // A STEP THAT DECLARES A CHOICE (cinatra#6267): the surface its run published
  // for the step the server says is asking, relayed by the run panel beside this
  // card. It takes the place of the fields and their Continue, as on the run page.
  const runSurfaces = useRunStepSurfaces(present && !hostSuppliesScreen ? runId : "");
  const gateSurface = useMemo(
    () => (gate === null ? undefined : selectGateSurface({ runId, gate, surfaces: runSurfaces })),
    [gate, runId, runSurfaces],
  );

  // THE BUFFER BELONGS TO ONE GATE, AND ONLY TO IT.
  //
  // What the reader typed is held here until the Continue submits it, and the
  // buffer used to be cleared on this card's OWN successful submit alone. That
  // is not the only way a gate ends: the same run can be advanced from the
  // composer, from the run page, or from another tab, and the next read then
  // replaces `gate` while the previous gate's half-typed values are still in
  // hand — and the next submit would merge them into a question that never
  // asked for them. So the buffer is KEYED by the gate it was typed into: a
  // buffer whose key does not match the gate on screen is not this gate's
  // answer and is not read, and the check below drops it.
  const gateKey = gate === null ? null : hitlGateKey(gate);
  // cinatra#6168: the form drawn for the gate answers the mid-run Continue here.
  const [gateBoxRef, putGateBox] = useGateBoxSlot();
  // cinatra#6168: where the card draws a gate's Continue, the gate's own form
  // reports its hold here (`GateHeldReportContext`), for this gate only.
  const [fieldsHeld, reportFieldsHeld] = useGateFieldHold(gateKey);
  // THE GATE ON SCREEN, AS OF THE LAST COMMIT (cinatra#3380). A write or a press
  // made for one gate can arrive after the next gate has been committed: a
  // flush that took its time, or a replaced renderer that still calls its
  // `onChange` after an await. Each of them carries the gate it was made for
  // and is compared with this. It is set in an insertion effect, which runs in
  // the commit before every layout effect: the next gate's renderer, writing
  // from its own layout effect when it mounts, already reads its own gate here,
  // and nothing that resumes after the commit can read the previous one. NO GATE
  // ON SCREEN IS RECORDED TOO: the card holds its last authorized answer while a
  // read is in flight, so a null gate here is a run that is not asking (the gate
  // was answered elsewhere, or the run moved on), and a press or a write made for
  // the gate that left answers nothing.
  const liveGateKeyRef = useRef<string | null>(gateKey);
  useInsertionEffect(() => {
    liveGateKeyRef.current = gateKey;
  }, [gateKey]);
  const isGateOnScreen = useCallback(
    (forGate: string | null) => liveGateKeyRef.current === forGate,
    [],
  );
  const onBuffer = useCallback(
    (next: Record<string, unknown>) => {
      // A renderer that has been replaced writes for a gate that is gone.
      if (!isGateOnScreen(gateKey)) return;
      setBuffered(gateKey, next);
    },
    [gateKey, isGateOnScreen, setBuffered],
  );
  // Dropped while rendering, not in an effect: nothing between this render and
  // the next can read the old values, and a mount-time write by the renderer of
  // the new gate lands after it. A gate returning to the screen starts empty.
  if (gateKey !== null && bufferedFor.gateKey !== gateKey) {
    setBufferedFor({ gateKey, values: EMPTY_BUFFER });
  }
  useEffect(() => {
    // NO GATE ON SCREEN IS NOT A DIFFERENT GATE (cinatra#3193). `gate` is null
    // on every first frame - the read has not landed yet - and on any frame the
    // run is not asking. Treating that as a gate change threw away the words a
    // moved card was carrying before its own re-read could say they still
    // belonged to the question on screen. What ends a buffer is another gate
    // taking the screen, which the comparison below still catches the moment
    // one does.
    if (gateKey === null) return;
    if (carrier?.current?.runId === runId && carrier.current.gateKey !== gateKey) {
      writeCarry({ gateKey, buffered: EMPTY_BUFFER });
    }
    // THE STAGED SETUP ANSWER BELONGS TO ONE GATE TOO, and it says which, so
    // only another gate's answer is dropped here. This effect runs after the
    // gate's field is drawn: that field can already have written, from its own
    // effect or from a pick made as it appeared, and that write is the answer.
    if (setupAnswerRef.current !== null && setupAnswerRef.current.gateKey !== gateKey) {
      setupAnswerRef.current = null;
    }
  }, [carrier, gateKey, runId, writeCarry]);
  // Read in the SAME render the key changed in, so a submit that lands before
  // the effect runs cannot carry the previous gate's values either.
  const activeBuffered = bufferedFor.gateKey === gateKey ? bufferedFor.values : EMPTY_BUFFER;
  // ASKING, on both paths: the host's own gate, or the authorized read's answer.
  const asking = hostSuppliesScreen || gate !== null;

  const submit = useCallback(
    async (handedOver: unknown, payloadFieldName: string | undefined, onNotLanded?: () => void, automatic = false) => {
      if (!gate) return;
      // NO IDENTITY, NO REQUEST. A host that declares neither a cookie session
      // nor a credential has nothing to answer with, and firing either door
      // from it would be asking the server to guess who is calling. This is the
      // same silence the Continue's `blocked` state draws.
      if (!auth && !cookieSession) return;
      if (automatic) {
        const { reviewTaskId, xRenderer, fieldName } = gate;
        const accepted = auth
          ? await submitHitlScreenThroughBroker({ runId, reviewTaskId, readListAgain: true, auth })
          : await readListAgain(reviewTaskId).then(result => result.ok, () => false);
        if (!accepted) return;
        // Also when the list has left the screen: the return to the window reads the screen too, and that read can find
        // the run between its two pauses. Without this read the new rows would not be drawn.
        const attempt = answeredRegister?.announceAnswered(runId, { reviewTaskId, xRenderer, fieldName });
        answeredRegister?.acceptAnswered(attempt ?? null);
        clearBufferOf(gateKey);
        setReloadToken(n => n + 1);
        return;
      }
      // The person's answer is put into the text the run resumes with
      // (cinatra#5649), for every road into this submit and on both doors.
      const payload = carryGateAnswer({
        reviewTaskId: gate.reviewTaskId,
        schema: gate.inputSchema,
        payload: handedOver,
      });
      setSubmitting(true);
      // THE RUN PANEL BESIDE THIS CARD IS TOLD AT THE PRESS (cinatra#4375,
      // cinatra#4011). Inside a conversation this card owns the question
      // and its Continue, so the panel learns of the answer only here. It is
      // told BEFORE the request, exactly as the panel's own Continue arms its
      // key before its own request: the request can stay in flight until the
      // run has reached its next gate (32 s on the widget), and the panel must
      // hold its working slot for all of that, not only after the answer. This
      // press is ONE ATTEMPT: below, it settles only itself, so a second press
      // of the same question (a double press, a card that moved and was pressed
      // again) can never erase the other's answer.
      const attempt =
        answeredRegister?.announceAnswered(runId, {
          reviewTaskId: gate.reviewTaskId,
          xRenderer: gate.xRenderer,
          fieldName: gate.fieldName,
        }) ?? null;
      let landed: boolean;
      // ACCEPTED, as opposed to LANDED (cinatra#4375): only this submit's own
      // accepted answer. On the cookie door "already resolved" and "no longer
      // pending" settle the screen as landings, but they say the gate was
      // answered elsewhere or has moved on, so they are not accepted. (The
      // broker door's server already answers "already resolved" as accepted.)
      let accepted = false;
      if (auth) {
        // THE BROKER DOOR. The reader's own credential, and never the ambient
        // cookie of a frame that is same-origin to the app. Its landing is
        // already only an accepted outcome (`outcome.ok === true`).
        landed = await submitHitlScreenThroughBroker({
          runId,
          reviewTaskId: gate.reviewTaskId,
          values: payload,
          fieldName: payloadFieldName,
          auth,
        });
        accepted = landed;
      } else {
        // THE COOKIE DOOR, unchanged.
        landed = true;
        try {
          const outcome = readApproveOutcome(
            await approveReviewTask(gate.reviewTaskId, payload, payloadFieldName),
          );
          // cinatra#3219 — a gate that is no longer pending arrives as a typed
          // outcome now, not a throw. It settles the same way "already
          // resolved" does below: the question IS answered (elsewhere, or the
          // run moved past it), so the screen settles and re-reads rather than
          // holding an answer for a gate that is gone.
          landed = outcome.ok || outcome.blocked === "no-longer-pending";
          accepted = outcome.ok === true;
        } catch (error) {
          if (error instanceof GateAnswerMissingError) toast.error(error.message);
          // "already resolved" is the expected race (a double press, the same
          // gate answered on another surface). Every other failure leaves the
          // screen exactly as it was, with the answer still in hand.
          landed = isAlreadyResolvedError(
            error instanceof Error ? error.message : String(error),
          );
        }
      }
      // NOT ACCEPTED, NOT ANSWERED: this press's attempt is taken back before
      // the card draws its Continue again; the record goes only if no other
      // attempt for it is in flight and none was accepted, and then the panel
      // returns to the question. An accepted answer keeps it, and the panel
      // holds its working slot until the server resumes, exactly as after its
      // own Continue.
      if (accepted) answeredRegister?.acceptAnswered(attempt);
      else answeredRegister?.withdrawAnswered(attempt);
      setSubmitting(false);
      // WHAT WAS TYPED SURVIVES A REFUSAL and is cleared by a landing. A
      // refusal leaves the screen exactly as it was, with the answer in hand.
      if (landed) clearBufferOf(gateKey);
      else onNotLanded?.();
      // THE CARD RE-READS EITHER WAY (convergence). A landing is
      // obviously a moment the answer changed — but so is a REFUSAL: the most
      // common reason a submit is refused is that the gate was already answered
      // somewhere else, and re-deriving found the run no longer asking. Not
      // re-reading there left the stale question on screen until the next focus
      // or remount, which on the review-page mount (no wire ref, so no change
      // signal) could be a long time. Re-reading is authorized and cheap, and
      // it is what makes the card settle on the truth rather than on the
      // outcome of one request.
      setReloadToken((n) => n + 1);
    },
    [gate, gateKey, auth, cookieSession, runId, answeredRegister, clearBufferOf],
  );

  // Both Continues check the form. Setup sends the staged answer.
  const readFormForContinue = useCallback(async () => {
    const box = await readGateBox(gateBoxRef);
    if (box.kind === "unsendable") {
      toast.error(GATE_ANSWER_MISSING_TEXT);
      return null;
    }
    return box;
  }, [gateBoxRef]);

  const onContinue = useCallback(
    async (payload: Record<string, unknown>) => {
      const box = await readFormForContinue();
      if (box === null) return;
      await submit(withGateBoxAnswer(payload, box), undefined);
    },
    [submit, readFormForContinue],
  );

  // WHERE THE CARD OWNS THE SEND, the setup field's own change STAGES instead of
  // submitting. Nothing about the payload changes — it is the same wrap under
  // the same field name — only who presses.
  const stageSetupAnswer = useCallback(
    async (payload: unknown, fieldName: string | undefined) => {
      // A flush left over from the previous gate can answer after that gate has
      // gone (cinatra#3380): what it hands over is not an answer to this one.
      if (liveGateKeyRef.current !== gateKey) return;
      setupAnswerRef.current = { gateKey, payload, fieldName };
    },
    [gateKey],
  );

  /** Take what is staged for this gate, and leave nothing behind. */
  const takeSetupAnswer = useCallback((forGate: string | null): SetupAnswer | null => {
    const staged = setupAnswerRef.current;
    if (staged === null || staged.gateKey !== forGate) return null;
    setupAnswerRef.current = null;
    return staged;
  }, []);

  /** ONE PRESS AT A TIME — see `onContinueSetup`. */
  const setupPressRef = useRef(false);

  // THE CARD'S CONTINUE ON A SETUP GATE. Ask the field for its value the way the
  // field's own button asks it, then submit exactly that through the one core.
  // A renderer that hands nothing back (a required box left empty says so
  // itself, in its own words, inside the field) leaves the screen as it was.
  const onContinueSetup = useCallback(async () => {
    // ONE PRESS AT A TIME, guarded on a ref rather than on the rendered
    // `disabled` alone: the flush below is asynchronous and `submitting` is
    // React state, so two presses in the same tick would both get past the
    // button and both reach the submit core with the same answer.
    if (setupPressRef.current) return;
    setupPressRef.current = true;
    // The gate this press is made on, read when it is made.
    const pressedFor = gateKey;
    setSubmitting(true);
    try {
      if ((await readFormForContinue()) === null) return;
      // ASK THE FIELD FOR ITS VALUE, the way the field's own button asks it.
      //
      // WHAT IS ALREADY STAGED IS NOT THROWN AWAY FIRST. A renderer that emits
      // `onChange` as the reader types and registers no flush has ALREADY handed
      // its answer over — that is exactly what its own button would have
      // submitted — and clearing the stage before asking again would leave that
      // renderer with no way to answer at all. Where a flush IS registered it
      // simply overwrites the stage with the same renderer's current value.
      const flush = flushRef.current;
      if (flush !== null && flush.key === pressedFor) await flush.fn();
      // THE GATE CAN CHANGE, OR LEAVE THE SCREEN, DURING THE FLUSH (cinatra#3380).
      // This press answers the gate it was made on, so it stops here: it takes
      // nothing the next gate may have staged, and it submits nothing.
      if (liveGateKeyRef.current !== pressedFor) return;
      const staged = takeSetupAnswer(pressedFor);
      // Nothing to submit: a required box the renderer refused to hand over says
      // so itself, in its own words, inside the field. The screen is left
      // exactly as it was and nothing is sent.
      if (staged === null) return;
      await submit(staged.payload, staged.fieldName, () => {
        // A SEND THAT DID NOT LAND KEEPS THE ANSWER, as the run page keeps it:
        // the field still shows the pick, and a field with no flush cannot be
        // asked for it again. A newer write wins, and a field with a flush of its
        // own is asked again at the next press.
        if (flush?.key !== pressedFor && setupAnswerRef.current === null) {
          setupAnswerRef.current = staged;
        }
      });
    } finally {
      setSubmitting(false);
      setupPressRef.current = false;
    }
  }, [submit, gateKey, takeSetupAnswer, readFormForContinue]);

  // The grouped-setup form's own submit lands here: the SAME approved envelope
  // the Continue builds, from the buffer the form just wrote.
  const onSubmitBuffer = useCallback(
    async (next: Record<string, unknown>) => {
      await submit({ ...next, approved: true, approvedAt: new Date().toISOString() }, undefined);
    },
    [submit],
  );

  const body = useMemo<ReactNode>(() => {
    // Every registry read below is redone when the registry changes.
    void registryVersion;
    if (hostSuppliesScreen) return screen;
    // No declared host, no fields region: the treatment §I asks for is a fact
    // about the surface, and there is no surface to read it off.
    if (host === null || !gate) return null;
    // The step's own surface is the screen, answered through this card's submit.
    if (gateSurface !== undefined) {
      return (
        <GateSurfaceMount
          surface={gateSurface}
          gate={gate}
          submitting={submitting}
          presentation={hitlFieldPresentationFor(host)}
          onSend={(send) => submit(send.payload, undefined, undefined, send.automatic)}
        />
      );
    }
    // THE CONTINUE IS DRAWN WHERE THE PANEL DRAWS IT: on a mid-run gate that is
    // not a grouped-setup form. A grouped-setup form carries its own submit, and
    // a setup-loop field submits on change — a second Continue on either would
    // be a control the run page does not offer.
    const { isMidRun, isGroupedSetup } = classifyHitlGate(gate);
    // A renderer that is not declared safe without a session is withheld
    // wherever there is no session — see the header. The condition is the
    // ABSENCE of a session rather than the presence of a credential, so a host
    // that declares neither is covered by it too.
    const withholdRenderer = !cookieSession && !gateRendererIsSessionFree(runId, gate);
    // §I "NO SEND" — see `cardOwnsTheSetupSend` and
    // `gateMountsAnAnsweringRenderer`. On a conversation host the SETUP gate's
    // send is the CARD'S: the card draws its own Continue outside the region and
    // the renderer's own submit is not drawn inside it. BOTH HALVES RIDE ONE
    // CONDITION, so a send is never taken away from a screen the card cannot
    // answer for — a withheld renderer, a presentation hint, or a gate that
    // resolves to no renderer at all keeps whatever control it has, and the card
    // draws none of its own there.
    const cardOwnsSetupSend =
      cardOwnsTheSetupSend(host, gate, gateRendererDrawsOwnSubmit(runId, gate)) &&
      !withholdRenderer &&
      gateMountsAnAnsweringRenderer(runId, gate);
    return (
      <>
        <GateBoxContext.Provider value={isSetupGateTaskId(gate.reviewTaskId) ? null : putGateBox}>
        <GateHeldReportContext.Provider value={cardOwnsSetupSend ? reportFieldsHeld : null}>
        <AgentHitlScreenFields
          runId={runId}
          host={host}
          gate={gate}
          buffered={activeBuffered}
          onBuffer={onBuffer}
          onSubmitField={cardOwnsSetupSend ? stageSetupAnswer : submit}
          onSubmitBuffer={onSubmitBuffer}
          withholdRenderer={withholdRenderer}
          rendererContext={rendererContext}
          hideRendererSubmit={cardOwnsSetupSend}
          registerFlush={cardOwnsSetupSend ? registerRendererFlush : undefined}
          gateKey={gateKey ?? ""}
        />
        </GateHeldReportContext.Provider>
        </GateBoxContext.Provider>
        {isMidRun && !isGroupedSetup ? (
          <AgentHitlScreenContinue
            gate={gate}
            buffered={activeBuffered}
            submitting={submitting}
            blocked={(!cookieSession && auth === null) || withholdRenderer}
            onContinue={onContinue}
          />
        ) : cardOwnsSetupSend ? (
          <AgentHitlScreenSetupContinue
            submitting={submitting}
            blocked={!cookieSession && auth === null}
            held={fieldsHeld}
            onContinue={onContinueSetup}
          />
        ) : null}
      </>
    );
  }, [
    hostSuppliesScreen,
    screen,
    gate,
    gateSurface,
    runId,
    host,
    activeBuffered,
    onBuffer,
    submit,
    submitting,
    cookieSession,
    rendererContext,
    auth,
    onContinue,
    onContinueSetup,
    onSubmitBuffer,
    registerRendererFlush,
    stageSetupAnswer,
    registryVersion,
    putGateBox,
    fieldsHeld,
    reportFieldsHeld,
  ]);

  // Nothing before an authorized read, and NO DOM AT ALL for `none` — the
  // collapse of every denial, exactly as the audit card's `absent` is. A
  // host-supplied screen is past both: its host already decided.
  if (!present || !asking) return null;

  return (
    <div
      className={HOST_FRAME[host]}
      data-lifecycle-card="agent_hitl_screen"
      data-lifecycle-card-state="asking"
      data-lifecycle-card-host={host}
      data-conformance-id="agent-hitl-screen-card"
    >
      {body}
    </div>
  );
}

// ---------------------------------------------------------------------------
// THE GATE'S SURFACE: ONE MOUNT FOR EVERY SCREEN THAT DRAWS A PAUSED STEP
// (cinatra#5649). A paused step that publishes a choice surface (cinatra#5785),
// or a form surface that asks a decision (cinatra#6390), is drawn by the
// surface renderer (`a2ui-surface-renderer.tsx`) as the card's
// body, under the card's own Continue (cinatra#5943): the surface draws no
// send of its own and supplies only the answer; the card's Continue sends it.
// The choice of the surface, the answer read from the pressed action and the
// region it is drawn in are this one copy; each screen hands in only its own
// send core (today the run panel is the one screen that mounts it). A step
// without such a surface is not drawn here and keeps its screen.
// ---------------------------------------------------------------------------

/**
 * A paused step as a screen that draws it holds it. Its schema and values are
 * read under the names the screen holds them by: the run stream's interrupt
 * (`schema`, `values`) or the step card's gate (`inputSchema`,
 * `currentValues`). A form surface is drawn only for a step that gives them.
 */
export type GateSurfaceGate = {
  reviewTaskId: string;
  xRenderer: string;
  fieldName?: string | null;
  schema?: unknown;
  values?: unknown;
  inputSchema?: unknown;
  currentValues?: unknown;
};

/** The surface a paused step is drawn as; a form carries the step's form it was built from. */
export type GateSurface = { kind: "choice"; frames: unknown } | { kind: "form"; frames: unknown; step: FormStep };

function latestSurfaceModel(frames: unknown) {
  if (!Array.isArray(frames)) return null;
  let data: Record<string, unknown> | null = null;
  for (const frame of frames as unknown[]) {
    const message = (frame as { message?: { updateDataModel?: { path?: unknown; value?: unknown } } } | null)?.message;
    const model = message?.updateDataModel;
    if (model && (model.path === undefined || model.path === "/")) data = model.value as Record<string, unknown> | null;
  }
  return data;
}

function emptyChoiceRetry(surface: GateSurface): string | null {
  const data = surface.kind === "choice" ? latestSurfaceModel(surface.frames) : null;
  return data?.read === "ok" && Array.isArray(data.rows) && data.rows.length === 0 &&
    typeof data.retry === "string" && data.retry.length > 0 ? data.retry : null;
}

/**
 * The step's form when the step's form surface asks a decision: the step's
 * schema gives a form with a decision (`readSchemaFieldGateForm`, the reader
 * the run built the surface with), and the surface names exactly its fields.
 * Null otherwise: a form that asks no decision keeps the step's generic form.
 */
function decisionFormOf(gate: GateSurfaceGate, frames: unknown): FormStep | null {
  const schema = gate.schema ?? gate.inputSchema;
  if (schema === undefined) return null;
  const step = readSchemaFieldGateForm({ schema, values: gate.values ?? gate.currentValues ?? {}, reviewTaskId: gate.reviewTaskId });
  if (step === null || !step.fields.some((f) => f.kind === "decision")) return null;
  const names = latestSurfaceModel(frames)?.names;
  const same = Array.isArray(names) && names.length === step.fields.length && step.fields.every((f, i) => names[i] === f.name);
  return same ? step : null;
}

/**
 * The surface of the paused step, from the run's surfaces by surface id (the
 * run stream's `a2uiSurfaces`), or undefined. A choice surface, and a form
 * surface that asks a decision (`decisionFormOf`), take the step over: the
 * same id also carries the surfaces of other steps (a form with no decision, a
 * table, an output's review), and those steps keep their own screen and
 * Continue. This is the one place a screen's surface is chosen.
 */
export function selectGateSurface(args: {
  runId: string;
  gate: GateSurfaceGate | null | undefined;
  surfaces: Readonly<Record<string, unknown>> | undefined;
}): GateSurface | undefined {
  const { gate, surfaces } = args;
  if (!gate || !surfaces) return undefined;
  const surfaceId = a2uiGateSurfaceId(args.runId, gate.reviewTaskId);
  if (!Object.prototype.hasOwnProperty.call(surfaces, surfaceId)) return undefined;
  const frames = surfaces[surfaceId];
  if (isA2UiChoiceSurface(frames)) return { kind: "choice", frames };
  const step = decisionFormOf(gate, frames);
  return step === null ? undefined : { kind: "form", frames, step };
}

/** What a surface's pressed action sends: the step's payload, and whether a success consumes pending attachments. */
export type GateSurfaceSend = { automatic?: boolean; payload: Record<string, unknown>; clearAttachmentsOnSuccess: boolean };

/**
 * The answer of a pressed action on the step's surface. A choice answers with
 * the picked row ids and their titles, read from the pressed action alone
 * (`choiceGateAnswerFromAction`), as a step approval. A failed read's Try again
 * answers with exactly the value the step declares for it (cinatra#6050); it
 * carries no pending attachment, which stays for the answer. A form answers
 * with its asked fields and its decision's one answer, read with the step's
 * form (`readFormStepAnswer`, with the form the surface carries, `form`); its
 * facts are never sent. Null: the action carries no selection and no retry, or
 * is not the form's submit, and nothing is sent. "refused": the answer cannot
 * be read; nothing is sent and the line for a view that cannot be drawn takes
 * the surface's place.
 */
export function gateSurfaceAnswer(args: {
  surface: GateSurface["kind"];
  /** The step's form of a form surface (`GateSurface`); a form surface without it reads no answer. */
  form?: FormStep;
  gate: GateSurfaceGate;
  action: A2UiSurfaceAction;
  pendingAttachments: ReadonlyArray<LlmAttachmentRef>;
}): GateSurfaceSend | "refused" | null {
  const { action, gate } = args;
  let answer: Record<string, unknown> | null;
  if (args.surface === "form") {
    if (action.name !== FORM_SUBMIT_EVENT) return null;
    if (args.form === undefined) return "refused";
    const read = readFormStepAnswer(args.form, {
      name: action.name,
      context: Object.entries(action.context).map(([key, value]) => ({ key, value })),
      fields: Object.entries(action.fields ?? {}).map(([path, value]) => ({ path, value })),
    });
    if (!read.ok) return "refused";
    answer = read.answer;
  } else {
    if (!Object.prototype.hasOwnProperty.call(action.context, "selected")) {
      const retry = Object.prototype.hasOwnProperty.call(action.context, "retry") ? action.context.retry : undefined;
      return typeof retry === "string" ? { payload: choiceRetryPayload(retry), clearAttachmentsOnSuccess: false } : null;
    }
    answer = choiceGateAnswerFromAction(action);
    if (answer === null) return "refused";
  }
  const { payload } = buildChatGateSubmitPayload({
    reviewTaskId: gate.reviewTaskId,
    value: answer,
    buffered: {},
    pendingAttachments: args.pendingAttachments,
  });
  return { payload, clearAttachmentsOnSuccess: true };
}

// The create frame of each surface drawn, by identity, numbered in the order it
// is first seen. The run stream hook starts a surface's frame list with its
// createSurface frame and keeps that frame object while the surface lives; a
// repeated createSurface replaces the list, so the first frame is a new object.
const createFrameNumbers = new WeakMap<object, number>();
let createFramesSeen = 0;

/** The number of the surface's creation (its first frame's identity); "none" for frames that hold no frame object. */
function surfaceCreationKey(frames: unknown): string {
  const first: unknown = Array.isArray(frames) ? frames[0] : undefined;
  if (first === null || typeof first !== "object") return "none";
  let n = createFrameNumbers.get(first);
  if (n === undefined) {
    createFramesSeen += 1;
    n = createFramesSeen;
    createFrameNumbers.set(first, n);
  }
  return String(n);
}

/**
 * The step's surface, drawn in the host's field region (the run card's unless
 * the host passes its own treatment): the blocked state
 * when the step is gone, the line for a view that cannot be drawn after a
 * refused answer, else the surface, disabled while the answer is being sent.
 * The renderer is a new instance for each step and for each creation of the
 * surface, so no pick or input value carries over to a surface created again
 * under the same id.
 */
export function GateSurfaceMount({
  surface,
  gate,
  submitting,
  blocked = null,
  readPendingAttachments,
  onSend,
  presentation = hitlFieldPresentationFor("run_card"),
}: {
  surface: GateSurface;
  gate: GateSurfaceGate;
  submitting: boolean;
  /** The host's field treatment (cinatra#6267): a conversation card passes its own; default the run card's. */
  presentation?: HitlFieldPresentation;
  blocked?: Parameters<typeof ReviewGateBlocked>[0]["reason"] | null;
  /** The screen's pending attachments, read when the action is pressed; none when absent. */
  readPendingAttachments?: () => ReadonlyArray<LlmAttachmentRef>;
  onSend: (send: GateSurfaceSend) => void | Promise<void>;
}) {
  const gateKey = hitlGateIdentityKey(gate);
  const [refusedGate, setRefusedGate] = useState<string | null>(null);
  const retry = emptyChoiceRetry(surface);
  const reading = useRef(false);
  const readAgain = useEffectEvent(async () => {
    if (retry === null || submitting || blocked || reading.current) return;
    reading.current = true;
    try {
      await onSend({ automatic: true, payload: {}, clearAttachmentsOnSuccess: false });
    } finally {
      reading.current = false;
    }
  });
  useEffect(() => {
    if (retry === null) return;
    const focus = () => void readAgain();
    const visible = () => { if (document.visibilityState === "visible") focus(); };
    focus();
    window.addEventListener("focus", focus);
    document.addEventListener("visibilitychange", visible);
    return () => {
      window.removeEventListener("focus", focus);
      document.removeEventListener("visibilitychange", visible);
    };
  }, [gateKey, retry]);
  return (
    <div
      className={HITL_FIELDS_REGION_CLASS[presentation]}
      data-conformance-id="hitl-screen-fields"
      data-field-presentation={presentation}
      data-a2ui-gate-surface=""
    >
      {blocked ? (
        <ReviewGateBlocked reason={blocked} />
      ) : refusedGate === gateKey ? (
        <p className="text-sm text-muted-foreground" data-a2ui-surface="unavailable">
          {A2UI_SURFACE_UNAVAILABLE_TEXT}
        </p>
      ) : (
        <A2UiSurfaceRenderer
          key={JSON.stringify([gateKey, surfaceCreationKey(surface.frames)])}
          frames={surface.frames}
          onAction={(action) => {
            const answer = gateSurfaceAnswer({
              surface: surface.kind,
              form: surface.kind === "form" ? surface.step : undefined,
              gate,
              action,
              pendingAttachments: readPendingAttachments?.() ?? [],
            });
            if (answer === null) return;
            if (answer === "refused") {
              setRefusedGate(gateKey);
              return;
            }
            void onSend(answer);
          }}
          disabled={submitting}
          // The list step's anchor of the artifact review spec (section I)
          // for the reading drawn: several picks, or a list not read.
          conformanceId={choiceSurfaceListStepAnchor(surface.frames) ?? undefined}
          // cinatra#5943: the card's own control floor. The surface fills only
          // the card's body and draws no send of its own; the card's Continue
          // sends its answer once, and is unavailable while that answer cannot
          // be sent (an empty list and a failed read included) and while it is
          // being sent, as the surface was.
          floor={({ held, press }) => (
            <HitlContinueControl submitting={false} blocked={false} held={held || submitting} onPress={async () => press()} />
          )}
        />
      )}
    </div>
  );
}

/**
 * An answered decision, read again (cinatra#7474): the form that asked it with
 * the saved pick. The Continue of this card stands down, because a resolved gate
 * is read-only.
 */
export function DecidedGateSurface({
  frames,
  decision,
}: {
  frames: ComponentProps<typeof A2UiSurfaceRenderer>["frames"];
  decision: string;
}): ReactElement {
  return (
    <A2UiSurfaceRenderer
      frames={frames}
      disabled={true}
      replayDecision={decision}
      onAction={() => undefined}
      floor={({ held, press }) => (
        <HitlContinueControl answered submitting={false} blocked={false} held={held} onPress={async () => press()} />
      )}
    />
  );
}

export { AGENT_HITL_SCREEN_NONE };
export type { AgentHitlScreenState };
