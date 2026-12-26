import "server-only";

// ---------------------------------------------------------------------------
// The trigger schedule proposal CARD resolver (cinatra#2569, epic #2564 S5).
// Design: design@6c20871b4108176c1d0193f19ecd2947f6c6355f
// `specs/app-lifecycle-cards.html` §VI.
//
// S1 fixed the rule the whole epic travels on: the wire payload is a ref, never
// content, so every fact a card shows is resolved here, server-side, against
// the reader, on mount and focus and reload. This module is that resolution for
// §VI's card — it answers with S1's STATE (the ladder every lifecycle card
// shares) and, when there is something to draw, the typed BODY §VI specifies.
//
// TWO ANSWERS, ONE RESOLVE. Splitting state from body is not decoration: the
// state ladder is the epic's contract and must stay identical across the four
// interaction kinds, while the drawn body is per-kind and belongs to the
// section that specifies it. Resolving them together means a card can never
// show a `pending` floor over a `settled` body.
//
// THE REF IS THE PROPOSAL. Unlike the review and verification kinds — whose
// refs address a database row — a proposal ref IS the proposal: a signed,
// opaque, expiring token, because §VI's "nothing exists until the reader
// confirms" leaves no row to address. It is still not a capability. Verifying
// it proves the server minted it for THIS reader in THIS org, and nothing
// about whether they may still act on it; that is re-resolved on every call and
// again at Confirm.
//
// ABSENT SWALLOWS EVERYTHING, exactly as S1's resolver does. A malformed ref, a
// proposal minted for someone else, a template that has since vanished, a store
// that threw — all answer `absent`, and an `absent` card draws no DOM at all,
// so the surface cannot be used to probe what exists.
// ---------------------------------------------------------------------------

import type { PrimitiveActorContext } from "@cinatra-ai/mcp-client";
import type { ActorRoleHints } from "@cinatra-ai/agents";
import type { LifecycleCardState } from "@cinatra-ai/agent-ui-protocol/renderable-views";
// THE ROW A HELD SCHEDULE'S CARD OPENS ON (cinatra#2936). One decision, applied
// here as it is on the run page's scheduling step: `scheduleScreenSelection`
// applies `scheduleDefaultForLaunch`, which
// `@cinatra-ai/agents/lifecycle-coordinator` declares and exports.
import { scheduleScreenSelection } from "@cinatra-ai/agent-ui-protocol/renderable-views";
import type { TriggerScheduleProposalViewBody } from "@cinatra-ai/agent-ui-protocol/renderable-views/trigger-schedule-proposal-view";
import {
  TRIGGER_SCHEDULE_PROPOSAL_VIEW_VERSION,
  proposedScheduleSchema,
} from "@cinatra-ai/agent-ui-protocol/renderable-views/trigger-schedule-proposal-view";
import {
  resolveProposalForReader,
  resolveProposalForRun,
  describeProposalSchedule,
} from "@cinatra-ai/agents/trigger-schedule-proposal-service";
import { judgeRecurrence } from "@cinatra-ai/agents/trigger-recurrence";
import { decodeScheduleRunRef } from "./lifecycle-card-ref";

const ABSENT: LifecycleCardState = { state: "absent" };

/**
 * The schedule card's "Estimated run duration" row, memoised per template.
 *
 * WHICH TIER, AND WHY ONLY THAT ONE. The estimator has two: this template's own
 * completed-run HISTORY, and — where there is not enough of it — a reading of
 * the agent's task text by a model. The card takes the first and stops there,
 * for two reasons that are the same reason twice:
 *
 *   · the task text is read through a module that sits INSIDE the org-write
 *     perimeter, so reaching it from here would either widen that perimeter or
 *     put a writer module statically on the four route graphs this file is
 *     locked onto. Neither is a price a duration row gets to charge;
 *   · a card re-resolves on mount and on every window focus, and a model read
 *     per redraw is a cost the plan does not ask for.
 *
 * The history tier is also the tier the plan's "range" is actually about: it IS
 * how long this agent has taken. Where there is not enough history the row keeps
 * the run page's own shipped "Unavailable." — named as a deviation.
 *
 * MEMOISED, AND BEST-EFFORT ALWAYS. One aggregate per template per window rather
 * than one per redraw; and every failure — a store that is down, an estimator
 * that throws — costs this ONE row and is drawn as the row's own "Unavailable.".
 * A schedule the person can still confirm is never withheld because a duration
 * could not be worked out.
 *
 * DEFERRED IMPORTS, like every other edge this slice adds: nothing is pulled in
 * for a resolve of a card that is not a live proposal.
 */
const DURATION_COPY_TTL_MS = 5 * 60 * 1000;

/**
 * AND IT IS BOUNDED, not only aged (convergence, finding 3).
 *
 * A time-to-live alone expires a VALUE and never removes its KEY, so a
 * long-lived server process that resolved a proposal for many templates kept one
 * entry per template it had ever seen, for the life of the process. The window
 * is what makes an entry stale; this cap is what makes the table finite. On a
 * full table the expired entries go first — they are already worthless — and
 * only if none of them is does the oldest live one go, which insertion order
 * gives for nothing.
 */
export const DURATION_COPY_MEMO_MAX = 256;
const durationCopyMemo = new Map<string, { copy: string; at: number }>();

function rememberDurationCopy(templateId: string, copy: string): void {
  if (durationCopyMemo.size >= DURATION_COPY_MEMO_MAX) {
    const cutoff = Date.now() - DURATION_COPY_TTL_MS;
    for (const [key, entry] of durationCopyMemo) {
      if (entry.at <= cutoff) durationCopyMemo.delete(key);
    }
    // Still full: every entry is live, so the oldest one goes. `Map` iterates in
    // insertion order, so the first key is that one.
    if (durationCopyMemo.size >= DURATION_COPY_MEMO_MAX) {
      const oldest = durationCopyMemo.keys().next();
      if (!oldest.done) durationCopyMemo.delete(oldest.value);
    }
  }
  durationCopyMemo.set(templateId, { copy, at: Date.now() });
}

async function proposalDurationCopy(templateId: string): Promise<string | null> {
  if (typeof templateId !== "string" || templateId.length === 0) return null;
  const cached = durationCopyMemo.get(templateId);
  if (cached && Date.now() - cached.at < DURATION_COPY_TTL_MS) return cached.copy;
  try {
    const [{ estimateFromHistory }, { durationCopyFor }] = await Promise.all([
      import("@cinatra-ai/agents/trigger-duration-estimate"),
      import("@cinatra-ai/agents/duration-copy"),
    ]);
    const estimate = await estimateFromHistory(templateId);
    // NO ESTIMATE DRAWS NO LINE (cinatra#3174 fix leg 1): the drawing gives no
    // wording for a missing estimate, so none is invented here either.
    if (!estimate) return null;
    const copy = durationCopyFor(estimate);
    rememberDurationCopy(templateId, copy);
    return copy;
  } catch {
    // The row alone. See the doc above.
    return null;
  }
}

export type TriggerScheduleProposalCard = {
  state: LifecycleCardState;
  view: TriggerScheduleProposalViewBody | null;
  /**
   * THE DURABLE FIRED SIGNAL, BESIDE THE BODY AND NEVER IN IT (cinatra#3174,
   * moved out by cinatra#3193). The resolver already reads it off the trigger
   * row's own stamps for the floor; the card needs it too, because "Fired,
   * recurring" is a reading of its own and nothing else the settled body
   * carries can tell it from "Configured" once the schedule has been stopped.
   *
   * It is not a field of the version-1 body because it cannot be: that schema
   * is `.strict()` and its version is a `z.literal`, so a new key blanks the
   * card on every bundle still running the shipped schema and a version bump
   * blanks every card on all of them. Omission - the compromise `superseded`
   * and `stopped` take - narrows that harm to a rare state, and a schedule that
   * has fired is the COMMON state. So the reading rides the resolve ANSWER, as
   * a sibling of the body, on the seam that already tolerates one (see
   * `parseLifecycleResolveEnvelope`, which reads the answer by name and ignores
   * every other key). `false` for every phase but `settled`.
   */
  firedOnce: boolean;
  /**
   * THE ESTIMATED-DURATION LINE FOR THE SETTLED READING (cinatra#3174 fix leg
   * 1), beside the body on the same seam and for the same reason as
   * `firedOnce`. `null` for every phase but `settled`, and for a settled card
   * whose template has no history to estimate from — which draws no line.
   */
  durationCopy: string | null;
};

/** The one "nothing to draw" answer. */
export const ABSENT_PROPOSAL_CARD: TriggerScheduleProposalCard = {
  state: ABSENT,
  view: null,
  firedOnce: false,
  durationCopy: null,
};

/**
 * Resolve one proposal card for one reader. NEVER throws.
 *
 * The reader's identity comes from the CALLER's live session, never from the
 * ref: the token is bound to a (user, org) pair, and this call answers `absent`
 * unless the caller can present exactly that pair. Which is also why §IX marks
 * this card first-party only — the widget branch authenticates a principal
 * through a broker and its own slice owns whether that principal may ever hold
 * a proposal at all.
 */
export async function resolveTriggerScheduleProposalCard(params: {
  ref: string;
  userId: string;
  orgId: string;
  /**
   * The reader's STANDING on the run, for a run-addressed ref whose run came
   * from no proposal (cinatra#3004). A schedule armed on the run's own
   * scheduling step is bound to the RUN rather than to one person, so who may
   * read it is the run's own access question — asked with the same actor and
   * role hints every other run surface asks it with. Omitted, the service falls
   * back to the run's own owner.
   */
  access?: { actor: PrimitiveActorContext; roles?: ActorRoleHints };
}): Promise<TriggerScheduleProposalCard> {
  const { ref, userId, orgId, access } = params;
  if (!userId || !orgId) return ABSENT_PROPOSAL_CARD;

  try {
    // TWO REF FAMILIES, ONE CARD (cinatra#2788, S9d). A conversation addresses
    // this card by the PROPOSAL — the token IS the subject. The run page and
    // the review page hold no token and know a RUN, so they address it by a
    // run-scoped ref whose key label is disjoint from every other ref family's:
    // a gate ref, a proposal token and a schedule run ref can never be mistaken
    // for one another, so the branch below is a decode, not a guess. The run
    // ref is tried FIRST because it is a cheap local decode that either
    // succeeds outright or leaves the token path exactly as it was.
    const runRef = decodeScheduleRunRef(ref);
    // AND WHAT THE REFERENCE RECORDS TRAVELS WITH IT (cinatra#3044). The
    // schedule step the run answered in a conversation is stamped on the sealed
    // reference the moment was opened with, and the service needs it to keep
    // drawing a spent one-off rather than withdrawing the card. Passed
    // explicitly on BOTH roads so the read cannot silently answer one thing here
    // and another on the press.
    const resolved = runRef
      ? await resolveProposalForRun(runRef.runId, { userId, orgId }, access, {
          fromScheduleStep: runRef.fromScheduleStep === true,
        })
      : await resolveProposalForReader(ref, { userId, orgId });

    if (resolved.phase === "absent") return ABSENT_PROPOSAL_CARD;

    // THE RUN IS WAITING FOR ITS SCHEDULE (cinatra#3044).
    //
    // The same body the proposal phase draws — §VI's option rows and the one
    // Confirm floor — because it is the same question, asked about a run that
    // already exists instead of about a token. The plan says so in as many
    // words: "in a conversation the schedule card holding what the person stated
    // — the scheduler form with its rows editable and Confirm".
    //
    // THE ROWS ARE THE SCHEDULE MOMENT'S DEFAULT, APPLIED, through the ONE
    // decision the run page's scheduling step opens on. Nothing was stated in
    // this conversation — the run reached the moment on its own — so the answer
    // is the default row, and a refusal ("nobody is present for this run") draws
    // no card rather than an invented selection.
    //
    // A PERSON IS PRESENT WHENEVER THIS BODY IS BUILT, for the reason the
    // proposal branch below gives: the resolution above answers `absent` for
    // every reader the run's own access control refuses, so a drawn body always
    // has a reader in front of it who may see this run.
    if (resolved.phase === "run_pending") {
      const waitingRows = scheduleScreenSelection({ humanPresent: true });
      if (waitingRows === null) return ABSENT_PROPOSAL_CARD;
      const state: LifecycleCardState = resolved.canConfirm
        ? { state: "pending", canDecide: true, canComment: false }
        : {
            state: "restricted",
            canDecide: false,
            canComment: false,
            reason: resolved.restrictedReason ?? "You can't confirm this schedule.",
          };
      const view: TriggerScheduleProposalViewBody = {
        phase: "proposal",
        version: TRIGGER_SCHEDULE_PROPOSAL_VIEW_VERSION,
        agentName: resolved.agentName,
        schedule: waitingRows,
        // THE DRAWING'S OWN LINE, on the reading the reader meets first
        // (cinatra#3174 fix leg 1, converge round). §VI draws "Estimated run
        // duration" beneath the rows in every one of its five pictures. `null`
        // draws NO line — the section gives no wording for a missing estimate,
        // so none is invented.
        durationCopy: resolved.durationCopy,
        canConfirm: resolved.canConfirm,
        restrictedReason: resolved.restrictedReason,
        // WHICH ROAD THE PRESS TAKES — see the field's own note on the wire.
        runPending: true,
      };
      return { state, view, firedOnce: false, durationCopy: resolved.durationCopy };
    }

    // EXPIRED — a DRAWN reading, never an absence (cinatra#2836; plan (A) §7.2
    // step 2, "an expired card **stays visible**, still editable, with
    // **Confirm** to set the schedule again"; §9.1 row 8).
    //
    // This branch is the fix. The resolver used to collapse an expired token
    // into `absent` together with every forged and foreign one, which deleted
    // the card — and the question it asked — out of the reader's transcript and
    // made a reader whose thirty minutes ran out indistinguishable from one who
    // was never entitled to the proposal at all. §IV reserves `absent` for the
    // second reader, and only for them.
    //
    // NOTHING IS DISCLOSED BY DRAWING IT. The service reaches this arm only for
    // a token that decrypted under this server's key and was minted for exactly
    // this reader in exactly this org; an expired-but-foreign token is refused
    // on the byte-identical path a forged one takes and still answers `absent`.
    // The body is the same projection of the same token the live card already
    // showed the same person.
    //
    // THE STATE IS THE FLOOR, exactly as it is for a live proposal. The expired
    // card's Confirm is pressable — the press re-proposes and confirms the
    // replacement — so the honest rung is `pending`, and a reader the instance
    // would refuse to run this agent for gets `restricted` for the same reason
    // and with the same sentence they would get before it expired.
    if (resolved.phase === "expired") {
      // THE SAME DECISION AS THE LIVE CARD'S, for the same reason: what the
      // reader sees is the schedule they stated, so the card re-opens on their
      // own rows rather than on an empty form.
      const expiredRows = scheduleScreenSelection({
        humanPresent: true,
        statedSchedule: resolved.proposal.schedule,
      });
      if (expiredRows === null) return ABSENT_PROPOSAL_CARD;
      const state: LifecycleCardState = resolved.canConfirm
        ? { state: "pending", canDecide: true, canComment: false }
        : {
            state: "restricted",
            canDecide: false,
            canComment: false,
            reason: resolved.restrictedReason ?? "You can't confirm this schedule.",
          };
      const view: TriggerScheduleProposalViewBody = {
        phase: "expired",
        version: TRIGGER_SCHEDULE_PROPOSAL_VIEW_VERSION,
        agentName: resolved.agentName,
        // The rows the reader last saw, so the expired card re-opens on their
        // own schedule rather than on an empty form.
        schedule: expiredRows,
        // Read back through the ONE renderer the settled card uses, so "what
        // expired" is worded exactly as "what was armed" would have been.
        scheduleCopy: describeProposalSchedule(resolved.proposal.schedule),
      };
      return { state, view, firedOnce: false, durationCopy: resolved.durationCopy };
    }

    if (resolved.phase === "proposal") {
      // THE ROWS ARE THE SCHEDULE MOMENT'S DEFAULT, APPLIED (cinatra#2936).
      // A held schedule IS the "stated" answer — the person stated it in a
      // conversation and is reading it back — so the card's rows come from the
      // one decision rather than from a rule of this module's own, which is
      // what the run page's scheduling step now does too.
      //
      // A PERSON IS PRESENT WHENEVER THIS BODY IS BUILT. The resolution above
      // answers `absent` for every reader the token was not minted for, so a
      // drawn proposal body always has the person who stated it in front of it.
      // The refusal is honoured rather than worked around: no rows, no card.
      const proposalRows = scheduleScreenSelection({
        humanPresent: true,
        statedSchedule: resolved.proposal.schedule,
      });
      if (proposalRows === null) return ABSENT_PROPOSAL_CARD;
      // §IV: `restricted` and `absent` are never drawn for each other. A reader
      // who may SEE the proposal but not confirm it gets a DRAWN card with a
      // disabled floor and the reason on screen — never a silently dropped one.
      const state: LifecycleCardState = resolved.canConfirm
        ? { state: "pending", canDecide: true, canComment: false }
        : {
            state: "restricted",
            canDecide: false,
            canComment: false,
            reason: resolved.restrictedReason ?? "You can't confirm this schedule.",
          };
      const view: TriggerScheduleProposalViewBody = {
        phase: "proposal",
        version: TRIGGER_SCHEDULE_PROPOSAL_VIEW_VERSION,
        agentName: resolved.agentName,
        schedule: proposalRows,
        // ESTIMATED RUN DURATION, WITH A RANGE (cinatra#2853, the picture leg;
        // plan (A) §7.2: "Under them, Estimated run duration with a range").
        //
        // It read no line on every frame, because this line was `null` and had
        // always been. The estimator and its wording both already existed and
        // were both already used — by the SAME row on the run page's scheduling
        // step — so the card was drawing a row the app knows how to fill and
        // declining to fill it.
        //
        // ON THE BRANCH THAT DRAWS IT, AND CACHED. The reason this was withheld
        // is real: a card re-resolves on mount and on focus, and the estimator's
        // second tier reads a model. So it is computed only in the PROPOSAL
        // phase — the one phase that draws the row and can still be confirmed —
        // and behind a short per-template memo, which turns a per-redraw cost
        // into a per-template one. A failure costs the row and never the card,
        // and `null` still draws no line (cinatra#3174 fix leg 1), so a template
        // with no history reads exactly as it does on main.
        durationCopy:
          (await proposalDurationCopy(resolved.proposal.templateId)) ?? resolved.durationCopy,
        canConfirm: resolved.canConfirm,
        restrictedReason: resolved.restrictedReason,
      };
      return { state, view, firedOnce: false, durationCopy: resolved.durationCopy };
    }

    // Settled — §VI: "The settled card is the trigger's chrome." No floor to
    // press: the decision has been made, so S1's `settled` is the honest state
    // and the two quiet controls hang off the body, not off the decision axis.
    const view: TriggerScheduleProposalViewBody = {
      phase: "settled",
      version: TRIGGER_SCHEDULE_PROPOSAL_VIEW_VERSION,
      agentName: resolved.agentName,
      runId: resolved.runId,
      // THE ARMED ROWS. Plan (A) §7.2: after Confirm "the same card, with the
      // same option rows, now shows the armed schedule". The selections come
      // from the resolver's read-back of the INSTALLED row, so the settled card
      // and the run page's schedule step draw one schedule, not two.
      schedule: resolved.schedule,
      triggerType: resolved.triggerType,
      scheduleCopy: resolved.scheduleCopy,
      // OMITTED UNLESS TRUE — a wire omission, deliberately NOT a version bump
      // (cinatra#2874 review). `superseded` is a NEW key, and a client bundle
      // still parsing with the pre-#2859 `.strict()` settled schema rejects any
      // payload that carries it. Making the field optional only helps a NEW
      // parser read an OLD payload; it does nothing for the direction that
      // actually breaks. So emitting `superseded: false` on every ordinary
      // settled card would blank EVERY settled card for a stale tab — to
      // describe a state that card is not even in. Emitting it only when true
      // means a stale client fails on exactly the genuinely superseded card:
      // the new, rare state, which is the honest minimal blast radius.
      //
      // Bumping TRIGGER_SCHEDULE_PROPOSAL_VIEW_VERSION is strictly worse, not
      // safer: `version` is a `z.literal`, so a bump makes every stale client
      // reject every card — the exact harm this avoids — in exchange for a
      // clearer rejection nobody is left to read.
      //
      // `ProposalResolution.superseded` stays an always-boolean internally. Only
      // the emission is conditional, so no reader of the resolution has to start
      // handling `undefined`.
      ...(resolved.superseded ? { superseded: true as const } : {}),
      timezone: resolved.timezone,
      // The held-step tree is a compile-time property of the template, read on
      // the run's own Trigger tab. It is deliberately empty here rather than
      // wrong: S2 mounts the shared step tree, which reads it authoritatively.
      gatedSteps: [],
      // READ BY NO RENDERER, AND STILL SENT (cinatra#3174 fix leg 2). Every
      // §VI reading is keyed on the phase and on whether the schedule has
      // FIRED, never on this gate stamp — see the field's own note in
      // `trigger-schedule-proposal-view.ts` for why, and the one-card gate's
      // contract row for the authorized list it left. The emission stays
      // because a stale bundle's copy of the settled schema declares this a
      // REQUIRED key and would fail the parse without it, exactly as for
      // `canRelease` below.
      //
      // `resolved.released` itself is NOT retired: it is what `canSaveInstalled`
      // refuses a spent one-off's re-save on. Only the wire reading is gone.
      released: resolved.released,
      // OMITTED UNLESS TRUE, for the reason `superseded` is (cinatra#2972).
      ...(resolved.stopped ? { stopped: true as const } : {}),
      arming: resolved.arming,
      // "Save changes … re-arms the trigger" (plan (A) §7.2). The reading is
      // the resolver's — the same predicate the endpoint refuses on — so the
      // card never offers a control the server is already going to refuse.
      canSave: resolved.canSave,
      // OMITTED UNLESS THERE IS ONE, for the reason `stopped` is. A state
      // refusal never travels here at all: that card carries no floor for the
      // sentence to sit on, and its window answers instead (plan (A) §7.2).
      ...(resolved.saveRefusal ? { saveRefusal: resolved.saveRefusal } : {}),
      // CANCEL SCHEDULE IS THE RECURRING SCHEDULE'S CONTROL, AFTER ITS FIRST
      // FIRE, AND NOTHING ELSE'S (cinatra#2972). Plan (A) §7.2 as amended
      // 2026-08-25: "its one control is **Cancel schedule**, shown only for a
      // recurring schedule that has fired once — it stops the recurring
      // schedule and then makes the scheduler non-editable".
      //
      // It used to be "any schedule that has not been released and is not still
      // arming", which put it on a one-off and on a recurring schedule that had
      // never fired. Both are withdrawn: what the control does now is STOP a
      // running schedule, and a schedule that has produced nothing has nothing
      // to stop.
      //
      // An ALREADY-STOPPED schedule answers false, which is what leaves the
      // card with no floor at all — "and then makes the scheduler
      // non-editable".
      // A COMPATIBILITY SHIM, READ BY NOBODY (cinatra#2972, codex round 2).
      // The control is gone and no renderer consults this field; it is still
      // EMITTED, as a constant false, so a stale client bundle whose `.strict()`
      // settled schema still REQUIRES the key can go on parsing settled cards
      // for the length of a rolling deploy. Dropping the emission would blank
      // every settled schedule card on such a tab — a wider harm than one dead
      // boolean on the wire — and emitting `false` cannot bring Run now back:
      // there is no control, no confirm strip and no `release` op left to read
      // it. Removable once no bundle predating this change can still be live.
      canRelease: false,
      // AND IT IS THE OWNER'S CONTROL OR AN ADMINISTRATOR'S, like Save changes
      // beside it (plan (A) §7.1). Read from the resolver's ONE answer, found
      // by the convergence round of this leg: gating Save alone still drew a
      // second person a LIVE Cancel schedule on a fired recurring run, and the
      // write behind it refuses — a control the card offers and the server will
      // not honour is the very thing this leg is closing.
      canCancel:
        resolved.triggerType === "recurring" &&
        resolved.firedOnce &&
        !resolved.stopped &&
        !resolved.arming &&
        // FAIL-CLOSED AND ALWAYS A BOOLEAN: a resolution that does not say
        // whether this reader may act draws no control, and the wire's own
        // schema demands a boolean rather than an absent key.
        resolved.mayAct === true,
    };
    return {
      state: { state: "settled" },
      view,
      firedOnce: resolved.firedOnce,
      durationCopy: resolved.durationCopy,
    };
  } catch {
    // A store/transport failure must not become an existence signal either.
    return ABSENT_PROPOSAL_CARD;
  }
}

export { describeProposalSchedule };

// ---------------------------------------------------------------------------
// The card's DECISIONS (cinatra#2788, epic #2784 S9d).
//
// §VI's card operates four things. In a CONVERSATION: Confirm on the proposal
// floor, and Save changes on the armed one — the two the plan puts there, and
// the only two. On the RUN PAGE and the REVIEW PAGE, where §VI's card is the
// SCHEDULE STEP in the rail, the same Save changes plus the ONE operation
// **Cancel schedule** (`cancel-trigger-schedule`), and only for a recurring
// schedule that has fired once. **Run now** (`release-trigger-now`) is gone
// with its whole action path — plan (A) §7.2 as amended 2026-08-25, "there is
// no Run now" (cinatra#2972). `adjust` is the re-propose the two Confirms compose with; it is
// no longer a control of its own, because the rows are editable as they stand.
// Until this slice the confirm/adjust pair were cookie-bound server actions with
// zero UI callers and the cancel/release pair existed only on the run page's
// Trigger tab — so a card drawn in the widget could show a floor it could never
// press.
//
// THIS FUNCTION IMPLEMENTS NONE OF THEM. Each op is handed to the canonical
// path that already owns it, with an ACTOR the caller resolved from a real
// credential. What this module adds is the one thing those paths cannot do for
// themselves: turn the REF the card was drawn with into the subject the op acts
// on, server-side, so the client never names a token's template or a trigger's
// run.
//
// DYNAMIC IMPORTS ON THE MUTATION PATHS, deliberately. The resolve route
// imports this module for `resolveTriggerScheduleProposalCard`; a static edge
// from here to the confirm transaction, the install outbox and the trigger
// service would put all three on that route's graph for code no resolve ever
// runs. `trigger-schedule-proposal-actions.ts` defers for exactly this reason
// and says so.
//
// AN AUTHORIZATION DENIAL IS THE SAME SENTENCE EVERY TIME. A ref that does not
// decode, a proposal minted for someone else, a run the reader may not touch —
// all answer `not-permitted` with one fixed string, so the endpoint cannot be
// used to tell those apart. A STATE refusal (the proposal already expired, the
// moment has passed, the agent cannot run) is different in kind: it is UI copy
// the reader needs in order to act, and the service already writes it as such.
// ---------------------------------------------------------------------------

/** The one refusal for every authorization denial on this card's operations. */
export const SCHEDULE_DECISION_REFUSAL =
  "You can't take this action on this schedule.";

export type ScheduleDecisionOp =
  | "confirm"
  | "adjust"
  /** Re-arm an ALREADY-armed trigger from the card's own rows — plan (A) §7.2
   *  "Save changes, which re-arms the trigger". Not a second arming path: it
   *  delegates to `updateRunTriggerScheduleForActor`, which delegates in turn to
   *  the one `setRunTriggerForActor`. */
  | "save"
  /** STOP a recurring schedule that has fired — plan (A) §7.2's **Cancel
   *  schedule**. It stops the schedule; it never deletes it and never pauses
   *  the run (cinatra#2972). */
  | "cancel";

export type ScheduleDecisionOutcome =
  | { kind: "confirmed"; runId: string; alreadyConfirmed: boolean }
  /** Adjust RE-PROPOSES: the card swaps to the new ref and stays on its floor.
   *  Nothing was armed and nothing was written. */
  | { kind: "reproposed"; ref: string; expiresAt: number }
  /** Save changes landed: the trigger is re-armed on the rows just saved, and
   *  the card re-resolves rather than drawing the new schedule optimistically. */
  | { kind: "saved"; runId: string }
  /** The recurring schedule is stopped. The row stays and the card re-resolves
   *  onto read-only rows with no floor. */
  | { kind: "cancelled" }
  | { kind: "not-permitted"; message: string }
  | { kind: "error"; message: string };

const NOT_PERMITTED: ScheduleDecisionOutcome = {
  kind: "not-permitted",
  message: SCHEDULE_DECISION_REFUSAL,
};

function recurringError(input: unknown) {
  const schedule = input as { kind?: unknown; selection?: unknown; timezone?: unknown } | null;
  if (schedule?.kind !== "recurring" || !schedule.selection) return null;
  const result = judgeRecurrence({ selection: schedule.selection }, schedule.timezone, Date.now());
  return "error" in result ? result.error : null;
}

/**
 * Operate one schedule-proposal card for one reader. NEVER throws.
 *
 * The actor is the CALLER's — resolved from a cookie session on a first-party
 * host or from the widget's own broker token — and every op re-derives its
 * subject from the ref against that actor before it acts.
 */
export async function decideTriggerScheduleProposal(params: {
  ref: string;
  op: ScheduleDecisionOp;
  /** §VI's selections, for `adjust` only. */
  schedule?: unknown;
  userId: string;
  orgId: string;
  role: string | null;
  /**
   * The reader's STANDING on the run, for a run-addressed ref (cinatra#3004).
   * The same value the read took, so a control a reader can see is a control
   * they can press. It authorizes nothing by itself — every op below re-checks
   * the actor against the run it reaches.
   */
  access?: { actor: PrimitiveActorContext; roles?: ActorRoleHints };
}): Promise<ScheduleDecisionOutcome> {
  const { ref, op, userId, orgId, role, access } = params;
  if (!userId || !orgId) return NOT_PERMITTED;

  try {
    if (op === "confirm") {
      // TWO SUBJECTS, TWO ROADS, ONE PRESS (cinatra#3044). A run-addressed ref
      // names a run that ALREADY EXISTS and is waiting to be given a schedule.
      // The confirm transaction below is the wrong road for it twice over: it
      // verifies a proposal TOKEN, which this ref is not, and it CREATES a run,
      // which would leave two where the person is looking at one.
      const runRef = decodeScheduleRunRef(ref);
      if (runRef) {
        return await confirmScheduleForWaitingRun({
          runId: runRef.runId,
          schedule: params.schedule,
          userId,
          orgId,
          role,
          access,
          fromScheduleStep: runRef.fromScheduleStep === true,
        });
      }
      // The token IS the subject and it is re-verified against this actor
      // INSIDE the confirm transaction — this frame passes it through and adds
      // no check of its own that could drift from that one.
      const { confirmTriggerScheduleProposal } = await import(
        "@cinatra-ai/agents/trigger-schedule-proposal-service"
      );
      const result = await confirmTriggerScheduleProposal(
        { userId, orgId, role },
        ref,
      );
      return result.ok
        ? {
            kind: "confirmed",
            runId: result.runId,
            alreadyConfirmed: result.alreadyConfirmed,
          }
        : { kind: "error", message: result.error };
    }

    if (op === "adjust") {
      // THE SUBJECT COMES FROM THE VERIFIED TOKEN, never from the body. A card
      // on four hosts must not be able to re-point a proposal at another agent,
      // so this path hands `adjustTriggerSchedule` the REF the card was drawn
      // with and nothing else: the service re-verifies that token against this
      // reader and takes the template off it.
      //
      // `priorToken` rather than a template id, and the difference is the
      // safety property (cinatra#2859): the replacement inherits the adjusted-
      // away proposal's consume identity, so the whole family is one row in the
      // consume table and at most one member can ever become a run. Handing a
      // template id would mint a fresh identity and leave the old card
      // spendable for the rest of its TTL — two runs, one on the schedule the
      // reader had just corrected away from.
      const {
        resolveProposalForReader,
        adjustTriggerSchedule,
        reproposeExpiredSchedule,
        PROPOSAL_REFUSALS,
      } = await import("@cinatra-ai/agents/trigger-schedule-proposal-service");
      const resolved = await resolveProposalForReader(ref, { userId, orgId });
      // Adjust re-opens the rows of a proposal that is still a proposal — or of
      // an EXPIRED one, which is the Confirm press on the expired card
      // (cinatra#2836; plan (A) §7.2 step 2). A settled one has a run; an absent
      // one is not this reader's.
      //
      // WHY THE EXPIRED CARD'S CONFIRM ARRIVES AS AN `adjust`. The expired token
      // is unspendable, so its floor cannot be a bare confirm: the press
      // re-proposes and confirms the replacement, which is the SAME composite an
      // EDITED live proposal already performs, on the same endpoint and under
      // the same authorization. One press, one meaning, no second op on the wire.
      if (resolved.phase !== "proposal" && resolved.phase !== "expired") {
        return NOT_PERMITTED;
      }
      const problem = recurringError(params.schedule);
      if (problem) return { kind: "error", message: problem };
      const parsed = proposedScheduleSchema.safeParse(params.schedule);
      if (!parsed.success) {
        return { kind: "error", message: PROPOSAL_REFUSALS.invalid };
      }
      // TWO NAMED PATHS, EACH REFUSING EXACTLY WHAT IT SHOULD. The live card's
      // Adjust must keep treating an expired token as a refusal — widening it
      // would have made every one of its other callers start accepting a closed
      // window. Both demand the identical authority: a token authentically
      // minted for THIS reader in THIS org, with everything else, an
      // expired-but-foreign ref included, refused outright.
      const repropose =
        resolved.phase === "expired" ? reproposeExpiredSchedule : adjustTriggerSchedule;
      const proposed = await repropose({
        priorToken: ref,
        userId,
        orgId,
        schedule: parsed.data,
      });
      return proposed.ok
        ? { kind: "reproposed", ref: proposed.token, expiresAt: proposed.expiresAt }
        : { kind: "error", message: PROPOSAL_REFUSALS.invalid };
    }

    // Save and Cancel both act on the RUN the card settled into — resolved
    // here, never named by the caller.
    const settled = await resolveSettledRunForReader(ref, { userId, orgId }, access);
    if (!settled) return NOT_PERMITTED;

    if (op === "save") {
      // SAVE CHANGES (plan (A) §7.2). The selections are validated against the
      // SAME closed vocabulary Adjust is — there is no cron field to put an
      // expression in — and the run comes from the ref, so a caller cannot
      // re-point a save at somebody else's trigger.
      const problem = recurringError(params.schedule);
      if (problem) return { kind: "error", message: problem };
      const parsed = proposedScheduleSchema.safeParse(params.schedule);
      if (!parsed.success) {
        const { PROPOSAL_REFUSALS } = await import(
          "@cinatra-ai/agents/trigger-schedule-proposal-service"
        );
        return { kind: "error", message: PROPOSAL_REFUSALS.invalid };
      }
      const { updateRunTriggerScheduleForActor } = await import(
        "@cinatra-ai/agents/trigger-service"
      );
      const result = await updateRunTriggerScheduleForActor(
        { userId, role, source: "ui" },
        { runId: settled, schedule: parsed.data },
      );
      if (result.ok) {
        // AND THE PRESS RECORDS WHAT IT COMMITTED, exactly as the window's own
        // save does (cinatra#2934, the convergence round of the fourth fix
        // leg). The rows this button just saved ARE the placements the window
        // put into them, so those placements are spent; without the receipt a
        // later bare ask carries them again and re-applies them over rows that
        // have moved on. Never allowed to fail the press: a receipt that will
        // not append leaves the timestamp boundary standing, which is where the
        // road was before receipts existed.
        try {
          const { readRunWindowPendingPlacementSequences, recordRunWindowPlacementsSaved } =
            await import("@cinatra-ai/agents/run-window-conversation-store");
          const sameForm = (rowRef: string) =>
            rowRef === ref || decodeScheduleRunRef(rowRef)?.runId === settled;
          const sequences = await readRunWindowPendingPlacementSequences(settled, {
            placedBy: userId,
            refMatches: sameForm,
          });
          if (sequences.length > 0) {
            await recordRunWindowPlacementsSaved({
              runId: settled,
              surface: "armed-trigger",
              ref,
              savedBy: userId,
              sequences,
            });
          }
        } catch {
          // See above: the boundary degrades, the press does not.
        }
        return { kind: "saved", runId: result.runId };
      }
      return result.error === "forbidden" || result.error === "unauthorized"
        ? NOT_PERMITTED
        : { kind: "error", message: result.error };
    }

    // CANCEL SCHEDULE STOPS, IT DOES NOT DELETE (cinatra#2972). Plan (A) §7.2
    // as amended 2026-08-25: it "stops the recurring schedule and then makes
    // the scheduler non-editable". `deleteRunTriggerForActor` — which this op
    // used to call — removes the row AND flips an armed run to `stopped`, i.e.
    // exactly the two things the amendment says this control never does. The
    // Trigger tab's own Cancel trigger still calls that path; this one does not.
    const { stopRecurringTriggerForActor } = await import(
      "@cinatra-ai/agents/trigger-service"
    );
    const result = await stopRecurringTriggerForActor(
      { userId, role, source: "ui" },
      { runId: settled },
    );
    // The service's own refusals are authorization refusals ("forbidden",
    // "unauthorized") and are collapsed; anything else is state the reader
    // can act on.
    if (result.ok) return { kind: "cancelled" };
    return result.error === "forbidden" || result.error === "unauthorized"
      ? NOT_PERMITTED
      : { kind: "error", message: result.error };
  } catch {
    // A store or transport failure is not an existence signal either.
    return { kind: "error", message: "That didn't go through. Try again." };
  }
}

/**
 * CONFIRM ON A RUN THAT IS ALREADY WAITING (cinatra#3044).
 *
 * The plan's sentence this implements: Confirm "configures and advances that
 * same run through the existing run-trigger path". So the whole of it is a
 * re-resolve, a phase check, and a delegation to `armRunScheduleForActor` —
 * which maps §VI's selections onto the ONE `setRunTriggerForActor` the run
 * page's own scheduling step submits to. Nothing here arms anything itself, and
 * nothing here creates a run: the run is the subject, not the result.
 *
 * THE RE-RESOLVE IS THE AUTHORIZATION, taken against the live reader with the
 * standing the caller presented — the same call the READ took, so a floor a
 * reader can see is a floor they can press, and a ref replayed by anybody else
 * answers the one refusal every denial on this card answers.
 *
 * IDEMPOTENT BY THE PHASE, not by a lock. A retry, a double press and a second
 * tab all re-resolve; the first press moved the run to `settled`, and a settled
 * run answers "already confirmed" having written nothing. A press that arrives
 * after the run has moved on somewhere else resolves `absent` and is refused —
 * which is the same answer the screen gives, because an `absent` card draws no
 * floor to press in the first place.
 *
 * THE ROWS COME FROM THE PRESS, OR FROM THE CARD'S OWN DEFAULT. An unedited
 * Confirm carries none, and the honest reading of that is the row the card was
 * drawn on — the schedule moment's one stated default — rather than a refusal
 * for a form the reader never touched.
 */
async function confirmScheduleForWaitingRun(params: {
  runId: string;
  schedule?: unknown;
  userId: string;
  orgId: string;
  role: string | null;
  access?: { actor: PrimitiveActorContext; roles?: ActorRoleHints };
  /** What the reference this press came from records — see the read above. */
  fromScheduleStep?: boolean;
}): Promise<ScheduleDecisionOutcome> {
  const { runId, userId, orgId, role, access } = params;
  const { resolveProposalForRun, PROPOSAL_REFUSALS } = await import(
    "@cinatra-ai/agents/trigger-schedule-proposal-service"
  );
  const resolved = await resolveProposalForRun(runId, { userId, orgId }, access, {
    fromScheduleStep: params.fromScheduleStep === true,
  });
  if (resolved.phase === "settled") {
    return { kind: "confirmed", runId: resolved.runId, alreadyConfirmed: true };
  }
  if (resolved.phase !== "run_pending") return NOT_PERMITTED;
  // A restricted floor is drawn but dead; a press that reaches the server anyway
  // is answered with the reader's own reason rather than the uniform refusal —
  // it is a STATE the reader can act on, not an authorization denial.
  if (!resolved.canConfirm) {
    return {
      kind: "error",
      message: resolved.restrictedReason ?? SCHEDULE_DECISION_REFUSAL,
    };
  }
  const problem = recurringError(params.schedule);
  if (problem) return { kind: "error", message: problem };
  const rows =
    params.schedule === undefined
      ? scheduleScreenSelection({ humanPresent: true })
      : (() => {
          const parsed = proposedScheduleSchema.safeParse(params.schedule);
          return parsed.success ? parsed.data : null;
        })();
  if (rows === null) return { kind: "error", message: PROPOSAL_REFUSALS.invalid };
  const { armRunScheduleForActor } = await import("@cinatra-ai/agents/trigger-service");
  const result = await armRunScheduleForActor(
    { userId, role, source: "ui" },
    { runId, schedule: rows },
  );
  if (result.ok) {
    // `alreadyArmed` is the arming path's own answer to "somebody already
    // answered this question" — a retry, a double press, a second tab. It is a
    // success that wrote nothing, and it reaches the card as the same
    // `alreadyConfirmed` the proposal road reports for a spent token.
    return {
      kind: "confirmed",
      runId: result.runId,
      alreadyConfirmed: result.alreadyArmed,
    };
  }
  return result.error === "forbidden" || result.error === "unauthorized"
    ? NOT_PERMITTED
    : { kind: "error", message: result.error };
}

/**
 * The run a settled card's controls act on — `null` when this reader has no
 * settled card for this ref.
 *
 * BOTH REF FAMILIES, ONE ANSWER. A conversation's card holds the proposal token;
 * the run page's and the review page's hold the run-scoped ref. Either way the
 * run is the resolver's answer, taken against the live reader, so the two hosts
 * cannot reach different runs from the same press.
 *
 * THE SAME STANDING THE READ TOOK (cinatra#3004). A run that came from no
 * proposal is resolved under the RUN's own access control, so this call has to
 * present what the read presented — otherwise a control a reader can SEE would
 * answer "not permitted" when they press it. It grants nothing on its own: the
 * service behind each op re-checks the actor against the run it reaches.
 */
async function resolveSettledRunForReader(
  ref: string,
  actor: { userId: string; orgId: string },
  access?: { actor: PrimitiveActorContext; roles?: ActorRoleHints },
): Promise<string | null> {
  const { resolveProposalForReader, resolveProposalForRun } = await import(
    "@cinatra-ai/agents/trigger-schedule-proposal-service"
  );
  const runRef = decodeScheduleRunRef(ref);
  const resolved = runRef
    ? await resolveProposalForRun(runRef.runId, actor, access, {
        fromScheduleStep: runRef.fromScheduleStep === true,
      })
    : await resolveProposalForReader(ref, actor);
  return resolved.phase === "settled" ? resolved.runId : null;
}
