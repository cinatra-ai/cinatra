"use client";

import { createContext, useContext, type ReactNode } from "react";
import Link from "next/link";
import { ClipboardCheck, ScanSearch, SkipForward, X } from "lucide-react";

import { StepperIndicator, StepperTitle, StepperTrigger } from "@/components/reui/stepper";
import { StatusPill } from "@/components/ui/status-pill";

import { cn } from "@/lib/utils";
import { reviewGateRailSettlement } from "@/lib/artifacts/review-surface-model";

import type { RunStepRailEntry } from "./run-step-rail";
// THE SELECTION VOCABULARY, AS A TYPE ONLY (cinatra#3478, the click leg).
// `run-surface-rail-step` carries no directive and this import is erased at
// compile time, so reading the run detail's selection here adds no module to
// any route graph -- the rule this file's head states for every declaration it
// holds.
import type {
  RunOptionalStepFailureStepKey,
  RunReviewAuditStepKey,
  RunReviewGateStepKey,
  RunStepSelection,
} from "./run-surface-rail-step";

// ---------------------------------------------------------------------------
// THE RUN PAGE'S RAIL VOCABULARY, IN ONE PLACE (cinatra#3188, forward + fix
// leg 1).
//
// The run page draws its rail rows through three modules -- this one (the
// resolved-gate / verification / lifecycle rows), `run-step-rail-panel` (the
// step rows) and the live rail inside `orchestrator-stepper-panel` -- and all
// three mount the same vendored `Stepper` primitives. The drawing states ONE
// anatomy for the rail, so the three modules read it from one declaration
// here rather than each carrying its own copy: a rule three modules had to
// remember is a rule one of them would forget.
//
// WHY THIS MODULE HOLDS IT AND NOT `run-surface-rail`. Both other modules
// already import `RailExtraEntry` from here, so the declaration reaches them
// over an edge that already exists. Held in the rail FRAME module instead, it
// pulled that frame (and the frame's own step module) into the module graph
// of four route-budgeted routes, which the route-graph ratchet refuses -- the
// rule has to live where the rows already meet.

/**
 * THE GLYPH. The ratified drawing names the entry already passed and the entry
 * still ahead in ONE rule --
 *
 *   ".rail .step.upcoming .glyph, .rail .step.settled .glyph {
 *      background: rgba(92,103,121,0.4); color: var(--paper); }"
 *
 * -- and it is a rule about THE RAIL, not about one component of it. The
 * vendored `StepperIndicator`'s own default puts a COMPLETED step on the indigo
 * fill, which is what the first proof round photographed: "a 24x24 circle,
 * primary-fill background, white check". So both states take the muted ground
 * here and the indigo is left to the ACTIVE state alone -- the entry the reader
 * is standing on.
 *
 * WHY NOT IN THE PRIMITIVE: `StepperIndicator` is vendored and its consumers
 * are not all rails. ONE ROW IS DELIBERATELY LEFT ON THE OLD READING and named
 * rather than quietly changed: the review task screen's own step list draws
 * this same vocabulary and still fills a passed step with the indigo. It is the
 * same defect at a fourth site, it is not the run page this leg proves, and it
 * takes this same class when the surface that shows it is graded.
 *
 * THE GROUND IS THE SYSTEM'S OWN MUTED TOKEN, not the drawing's literal, and
 * the difference is named rather than closed: `--muted` is `#5a6477` =
 * rgb(90,100,119) against the drawing's rgba(92,103,121,0.4), which composes
 * one unit apart per channel. A rail that hard-coded the literal would be the
 * one element on the page that stopped following the theme, where the drawing's
 * own rule reads the paper through `var(--paper)` for exactly that reason.
 */
export const RUN_PAGE_RAIL_INDICATOR_CLASS =
  "data-[state=inactive]:bg-muted-foreground/40 data-[state=inactive]:text-background data-[state=completed]:bg-muted-foreground/40 data-[state=completed]:text-background";

/**
 * THE ROW BOX. ".rail .step { ... padding: 2px 0; ... }" over the 24px circle
 * is a 28px entry and nothing else. `StepperTrigger` renders the design-system
 * `Button`, whose base draws a 1px TRANSPARENT border on every side: invisible,
 * and still in the box. It made each row 30px and put an extra pixel of
 * whitespace above and below every mark -- the surplus the first proof round
 * measured at 7.5px above and 6.5px below the drawing's 4px and 4px. The row
 * keeps its focus indicator: the base's `focus-visible:ring-3` ring is what
 * draws focus here, and a border transparent at rest never drew it.
 *
 * AND THE CIRCLE IS CENTRED IN THE ROW'S OWN BOX (cinatra#3225 item 3, fix leg
 * 10). The drawing states the row's cross-axis alignment itself —
 * ".rail .step { display: flex; align-items: center; gap: 8px; padding: 2px 0 }"
 * — so on a row whose label wraps inside the 208px column (cinatra#3226) the
 * circle sits at the middle of the WHOLE row box. The drawing gives the rail's
 * type its leading in the same sentence — "font-size: 14px; line-height: 1.15" —
 * so a line box is 16.1px and a three-line row is 3 x 16.1 of text over the
 * row's own 2px either side, 52.3px, with its circle's centre at that box's
 * centre.
 *
 * AND THE ROW STARTS AT THE COLUMN'S LEFT EDGE (cinatra#3514). The drawing
 * draws the rail as ONE column -- "The step the run is paused on is
 * highlighted; steps already passed sit above it, steps still to come below" --
 * and nothing in it indents a row. This declaration used to state no horizontal
 * alignment at all, so every row drawn through `StepperTrigger` kept the shared
 * `Button` base's own `justify-center` (`src/components/ui/button.tsx`), and on
 * a row whose wrapper spans the rail column (the `flex w-full min-w-0` row
 * wrapper below) that CENTRED the circle and the label inside the column: half
 * the row's leftover width became a left indent, so the shorter the label the
 * further right the row sat. Measured on a development boot 2026-09-15 on the
 * Email Outreach Agent's run page, in both palettes at a 2880px frame: the gate
 * entries "Account scope", "Review drafts" and "Test & send" stood about 12, 18
 * and 25px right of the plain steps beside them, and the same shift on the List
 * Curator's run page. `justify-start` is the sentence the run-surface rail's own
 * row class next door already states (`RUN_SURFACE_RAIL_ROW_CLASS`), so one
 * rail reads at one edge instead of two.
 *
 * TWO EARLIER READINGS ARE WITHDRAWN HERE. Leg 8 pinned the circle to the
 * label's FIRST line (`items-start` plus a 2px nudge on the label); leg 9 then
 * took the mark out of the flow to keep its gaps even under that reading. The
 * sixth proof round measured what the pair composes on a real run: a circle
 * centre at 286 in a row box running 272..354 — 27px above the box's own
 * centre — and the mark standing INSIDE that row's box with 25px above it and
 * 25px below. The drawing's own sentence needs neither device.
 */
export const RUN_PAGE_RAIL_ROW_CLASS =
  "h-auto w-full min-w-0 items-center justify-start gap-2 border-0 px-0 py-0.5 text-left whitespace-normal";

/**
 * THE LABEL FITS THE RAIL COLUMN (cinatra#3226, the fourth proof round's
 * follow-up).
 *
 * The rail column is 208px wide and the row is drawn inside it. The shared
 * `Button` the rows render through pins `whitespace-nowrap`, so a work step
 * named by what it did — which is what the drawing asks a rail entry to say,
 * and what this branch made the settled step say — ran straight out of the
 * column and was cut by the detail card beside it: measured on the live boot
 * at 208px of overflow past a 208px column, in both palettes.
 *
 * IT WRAPS, IT DOES NOT TRUNCATE, for the reason the lifecycle reason below
 * already states: a clipped label answers nothing, and the drawing's own rail
 * rows carry their whole name. `min-w-0` is what lets the flex row give the
 * label back to the column instead of growing past it; `break-words` catches a
 * single long token that no wrap point can break.
 *
 * AND IT STATES THE DRAWING'S OWN LINE BOX (cinatra#3225 item 3, fix leg 10).
 * The leading is the drawing's, not a choice made here: ".rail .step" carries
 * "font-size: 14px; line-height: 1.15", so `leading-[1.15]` is that sentence
 * rather than a rounding of it, and each line box measures 16.1px. It is the
 * SAME box the run-surface rail's rows compose, which is one rail with one
 * rhythm rather than two: a one-line row is the 24px circle over the row's own
 * 2px either side, 28px, and a three-line row is 3 x 16.1 over that same
 * padding, 52.3px. THE ROW GROWS BY ITS OWN LINE BOXES AND BY NOTHING ELSE,
 * which is the half of the drawing's rhythm the label owns; the row class above
 * owns the other half and centres the circle in whatever box those lines make.
 *
 * `leading-5` IS WITHDRAWN WITH THE READING IT SERVED. It made every line box
 * 20px — a number the drawing states nowhere — which grew a three-line row to
 * 64px and the pitch beside it to 62px, where the drawing composes 52.3 and 56.
 *
 * The `mt-0.5` leg 8 used to nudge the first line onto the circle is GONE too:
 * it put an extra pixel into every row's height and it only ever existed to
 * serve the first-line reading that leg withdraws.
 */
export const RUN_PAGE_RAIL_TITLE_CLASS =
  "min-w-0 leading-[1.15] break-words whitespace-normal text-start";

/** State both halves of the rail's declared color rule. The native utility
 * contract and the browser's actual computed colors are verified separately. */
export const RUN_PAGE_RAIL_TITLE_COLOUR_CLASS =
  "data-[state=active]:text-foreground data-[state=inactive]:text-muted-foreground data-[state=completed]:text-muted-foreground";

/**
 * THE MARK BETWEEN TWO ENTRIES, which is the whole gap between them:
 *
 *   ".rail .sep { width: 2px; height: 8px; margin: 4px 0 4px 11px;
 *      border-radius: 1px; background: var(--line); }"
 *
 * ONE DEFINITION FOR BOTH RAILS (cinatra#3225). This class used to set the
 * indent, the margins and the height, and neither the mark's width nor its
 * radius, so both fell to the vendored primitive's defaults — while the
 * run-surface rail drew its mark at the drawing's measurements. Measured on a
 * real completed run, the run page's own panel rail composed a 50.0px and then
 * a 45.5px pitch between adjacent circle centres where the run-surface rail
 * composed the drawing's 44.0px. Two compositions of one rail are two rhythms;
 * the mark is declared ONCE, HERE, and both rails read it.
 *
 * AND IT IS A SIBLING IN NORMAL FLOW, WITH THE DRAWING'S OWN MARGINS
 * (cinatra#3225 items 2 and 3, fix leg 10). The drawing composes the rail from
 * siblings — a row box, the mark, the next row box — and its margins are stated
 * against those boxes: "margin: 4px 0 4px 11px" is 4px under the row above and
 * 4px over the row below, whatever height either of them has. Nothing in it
 * reserves a slot for the mark, and nothing takes the mark out of the flow.
 *
 * Leg 9 read the 4px, the 8px mark and the 4px as a 16px SLOT that the row above
 * reserved (`pb-4`), and centred an absolutely-positioned mark inside it. The
 * sixth proof round measured what that composes once a row wraps: the mark at
 * y 323..331 with 25px of margin above and below it, INSIDE the row box that
 * runs 272..354, and pitches of 44 then 82 down one rail. A slot the drawing
 * does not draw cannot be the rule, so the mark is back in the flow:
 *
 *   `!my-1`         the 4px above and the 4px below, measured against the row
 *                   boxes either side. `!` because the vendored
 *                   `StepperSeparator` emits its own `m-0.5`.
 *   `!ml-[11px]`    the drawing's indent, the centre of the 24px circle the
 *                   entries carry, so the marks and the circles read as one
 *                   line down the rail; `!mr-0` clears the same `m-0.5` on the
 *                   other side.
 *   `!h-2`          the vendored `StepperSeparator` sets its vertical height
 *                   through a variant-scoped token emitted AFTER the plain
 *                   utilities, so the drawing's 8px has to win by importance
 *                   there; on the run-surface frame's plain mark the importance
 *                   is inert.
 *
 * ONE RHYTHM FALLS OUT OF THE TWO RULES rather than being asserted on top of
 * them: with the circle centred in its own row box, the pitch between two
 * adjacent circles is half of each box plus the mark's own 16px — 44 for a pair
 * of one-line rows, 56.2 for a one-line row beside a three-line one — and the gap
 * from a row box to the mark is 4px at every pair, whatever the rows weigh.
 *
 * WHY HERE AND NOT IN A LEAF OF ITS OWN. The declaration first landed in a
 * zero-import leaf beside this file. A leaf is still a MODULE: it entered the
 * reachable first-party graph of the four route-budgeted routes that already
 * reach this module, and the route-graph ratchet refuses a locked route that
 * grows. The rule belongs where the rows already meet -- the same reason the
 * indicator and the row classes above are held here and not in the rail frame.
 *
 * THE ROW IS CONTENT-SIZED for the same reason (`h-auto` above): the shared
 * Button pins a fixed `h-8`, a 32px box around a 24px circle, where the
 * drawing's `.rail .step { padding: 2px 0 }` over the circle is 28px.
 */
export const RUN_RAIL_MARK_CLASS =
  "!my-1 !mr-0 !ml-[11px] !h-2 w-0.5 rounded-[1px] bg-line";

/** The run page's own panel rails read the same mark under the rail's name. */
export const RUN_PAGE_RAIL_SEP_CLASS = RUN_RAIL_MARK_CLASS;

/**
 * THE ROW THAT OPENS NOTHING (cinatra#3002, acceptance 3).
 *
 * A run on the agent runtime leaves one step result, and the rail carries it as
 * a row: it IS a thing that happened and it keeps its place. It opens nothing —
 * only gate, verification and lifecycle rows carry a target — so fix leg 6 took
 * the button off it: the row is not a control and takes no pointer cursor.
 *
 * IT CARRIES NO OPACITY (cinatra#3240). The drawing gives every entry the
 * reader is not on the muted ink itself and dims no title and no whole step
 * (section I's rail rules), so neither does this row: an opacity on it painted
 * its muted title paler than the muted token. The row's anatomy — the 24px
 * glyph, the numeral, the title, the 28px box and the marks between the rows —
 * is unchanged.
 */
export const RUN_PAGE_RAIL_INERT_ROW_CLASS = "cursor-default";


// ---------------------------------------------------------------------------
// WHICH STEP THE RUN DETAIL IS SHOWING (cinatra#3478, the click leg).
//
// THE DEFECT THIS CLOSES. The rail's gate row was a plain link into the
// review's OWN page, and it was that link for the gate the run is PARKED on as
// much as for a settled one: a real pointer press on the step the reader is
// standing at took the browser off the run page altogether. The ratified
// drawing gives the opposite reading twice --
//
//   "Selecting a step opens it on the right ... a gate step opens the gate's
//    own surface in place -- a pending review renders the review gate right
//    here in the run detail, under the same rail, never as a standalone
//    document";
//
//   "A review is a step, and it opens where every step opens ... selecting it
//    opens the review in place, in the run detail."
//
// -- so the parked row selects the step's screen instead of navigating to one.
//
// WHY THE DECLARATION LIVES HERE AND NOT IN THE FRAME. The frame
// (`run-surface-rail`) already imports this module for the rail's own
// vocabulary and for the frame flag beneath this file's foot; a row reaching
// back INTO the frame for the context would close that edge into a cycle and
// pull the frame into the module graph of four route-budgeted routes, which
// the route-graph ratchet refuses -- the same lesson cinatra#3188 wrote at the
// head of this file. The frame PROVIDES the selection (nothing else may) and
// the rows READ it, exactly as they already read whether the frame draws the
// rail at all.
// ---------------------------------------------------------------------------

/** The run detail's selection, and the one road that changes it. */
export type RunStepSelectionHandle = {
  selected: RunStepSelection;
  select: (next: RunStepSelection) => void;
  /** The Skills question was answered on this page, before the refresh lands (cinatra#3285). */
  skillsReleased?: boolean;
  /** Only the owed input elected by a successful Skills release is reached before refresh. */
  releasedInputStep?: RunStepSelection | null;
  /** The chip row's one call on a successful decision. */
  releaseSkills?: () => void;
};

const RunStepSelectionContext = createContext<RunStepSelectionHandle | null>(null);

/** The frame states the selection; nothing else may provide this. */
export const RunStepSelectionProvider = RunStepSelectionContext.Provider;

/**
 * The run detail's selection, for a row drawn anywhere inside the frame.
 *
 * `null` outside a frame -- the default -- which is how a rail mounted without
 * one (a host that composes no run detail) reads exactly as it always has.
 */
export function useRunStepSelection(): RunStepSelectionHandle | null {
  return useContext(RunStepSelectionContext);
}

/**
 * One selection only: while the reader has a step open, `aria-selected` follows
 * it and not the step the run is on (cinatra#7474).
 */
export function openedSelection(selection: { selected: string } | null, marked: boolean) {
  return selection && selection.selected !== "detail" ? { "aria-selected": marked } : {};
}

/**
 * The ink of a row's title on the page's rail. While a row is open, that row is
 * the marked one, whatever the run's own states say. On the run detail the
 * row's own state says it (cinatra#7474).
 */
export function railTitleColour(selection: { selected: string } | null, marked: boolean) {
  if (!selection || selection.selected === "detail") return RUN_PAGE_RAIL_TITLE_COLOUR_CLASS;
  return marked ? "text-foreground" : "text-muted-foreground";
}

/** What stands beside the step panel leaves the page while a finished step is open (cinatra#7474). */
export function HiddenWhileStepReplayOpen({ children }: { children: ReactNode }) {
  const chosen = useRunStepSelection()?.selected;
  return chosen?.startsWith("step:") ? null : <>{children}</>;
}


// ---------------------------------------------------------------------------
// The NON-STEP rail rows — gates ("Review"), verifications ("Audit")
// and lifecycle policy decisions — as ONE implementation (cinatra#2739).
//
// WHY THIS FILE EXISTS. The run detail used to mount TWO step rails for a
// flow/orchestrator run: the page-level `RunStepRailPanel` (which owned the
// review DEEP LINKS) and, inside `OrchestratorStepperPanel`, its own
// `StepperColumn` (which owns the LIVE behaviours — the ⓘ gate tooltips, the
// completed-step replay click, the dev stepper, the pause icon, and the active
// step driven by the run stream). Owner ruling 2026-08-14: exactly ONE rail.
//
// The live column survives — its active step comes from the client run stream
// and cannot be lifted into a server-rendered rail — so it has to carry the
// deep links the page rail owned. Those rows are rendered from HERE by BOTH
// rails rather than copied into the second one: a second copy of the review
// linkage is exactly how the two rails drifted into looking identical-but-not
// in the first place.
//
// Renders the row's INNER content only. The caller owns the `StepperItem`
// (step number, completed flag, separator) because that differs between the
// two rails, and this component must be rendered inside one — `StepperIndicator`
// reads the step-item context.
// ---------------------------------------------------------------------------

export function RailExtraEntry({
  entry,
  reviewHrefBase,
  displayStep,
}: {
  entry: RunStepRailEntry;
  reviewHrefBase: string;
  /** Numeral for a plain STEP row (a surplus stepResult past the policy spine —
   *  the only `kind: "step"` entry that ever reaches this component). Gates,
   *  verifications and lifecycle decisions draw an icon instead. */
  displayStep?: number;
}) {
  const isGate = entry.kind === "gate";
  const isVerification = entry.kind === "verification";
  // cinatra#2047 D-5: a lifecycle POLICY decision that opened no gate.
  const isLifecycle = entry.kind === "lifecycleDecision";
  const lifecycleOutcome = entry.lifecycleDecision?.outcome;
  const isResolved = entry.status === "resolved";
  // THE SETTLED WORD IS THE DRAWING'S, NOT THE WIRE'S (cinatra#3046, fix leg
  // 16). This row used to print `entry.gate.disposition` straight through, so
  // the rail read "APPROVE" beside a Review step whose card, on the same
  // screen, read "Continued" — one settlement in two vocabularies, one of them
  // the decider's verb rather than a reading. Derived from the one closed set
  // the header and the settled line already read.
  const gateSettlement = reviewGateRailSettlement(entry.gate?.disposition);
  const isPending = entry.status === "pending";
  // THE ENTRY IS MARKED THE WAY THE FRAME'S OWN ROWS MARK THEIRS, which is what
  // this file already says it intends below: "one reading of the rail answers
  // for every row of it". An entry the run has not got to yet is not reached;
  // an entry whose state is terminal -- resolved, completed or skipped -- is
  // settled. The vocabulary is `RailStatus`'s own, not a second one.
  const railReached = entry.status !== "upcoming";
  const railSettled =
    entry.status === "resolved" || entry.status === "completed" || entry.status === "skipped";

  // THE GATE THE RUN IS PARKED ON OPENS IN PLACE (cinatra#3478, the click leg).
  // The run detail is where a gate's own surface is drawn, so the row that
  // stands for it SELECTS that step rather than navigating to a page of its
  // own. Where there is no frame around this rail there is no run detail to
  // open into, and the row keeps the deep link it has always carried -- which
  // is also the review's own page, reached from its own navigation, unchanged.
  const selection = useRunStepSelection();
  const gateOpensInTheRunDetail = isGate && isPending && selection !== null;
  // AND WHILE ITS SCREEN IS THE ONE DRAWN, THE ROW READS CURRENT. The run
  // detail is where the parked gate's own surface stands, so a detail-selected
  // frame IS this row's screen being shown -- the reader is standing on this
  // step, and the rail says so in the vocabulary its spine rows already use.
  const gateIsTheOpenScreen = gateOpensInTheRunDetail && selection?.selected === "detail" && entry.gate?.current === true;

  // A STEP THAT FAILED AND WAS SKIPPED (cinatra#6415) draws its own row.
  if (entry.kind === "optionalStepFailure" && entry.optionalStepFailure) {
    return <OptionalStepFailureRailRow entry={entry} failure={entry.optionalStepFailure} />;
  }

  // AND EVERY OTHER REVIEW ROW OPENS IN PLACE TOO (cinatra#3693).
  //
  // The click leg above gave the PARKED gate its in-place control and left the
  // other two rows as links: a settled gate still opened the review's own page,
  // and an Audit row still deep-linked into that page's `?view=verification`
  // reading. The ratified drawing gives neither a page -- "a pending review
  // renders the review gate in the run detail, under the same rail, never as a
  // standalone document", and "there is no review page view outside the run's
  // route" -- so both rows select a step of the run detail instead, keyed by the
  // review task they belong to (`run-surface-rail-step.ts`).
  //
  // WHERE THERE IS NO FRAME THERE IS NO RUN DETAIL, and the row has nothing to
  // select into: a rail mounted without one (a host that composes no run detail)
  // keeps the deep link it has always carried. That is the same condition the
  // parked row states above, asked once more for these two.
  //
  // THE KEYS ARE COMPOSED HERE, AND THE TYPE IS WHAT KEEPS THEM RIGHT. The two
  // constructors live beside their types in `run-surface-rail-step`, and calling
  // them would be a VALUE edge to that module -- which the route-graph ratchet
  // refuses from this file: four locked routes reach it, and each grew by one
  // module when the edge was tried. The types are template literals
  // (`review:${string}`, `audit:${string}`), so an annotation here is checked
  // against the same one declaration a call would have read, and the import stays
  // erased at compile time -- the rule this file's head states for every
  // declaration it holds.
  const settledGateKey: RunReviewGateStepKey | null = entry.gate
    ? `review:${entry.gate.reviewTaskId}`
    : null;
  const settledGateOpensInTheRunDetail = isGate && !isPending && selection !== null;
  const verificationKey: RunReviewAuditStepKey | null = entry.verification
    ? `audit:${entry.verification.reviewTaskId}`
    : null;
  const verificationOpensInTheRunDetail = isVerification && selection !== null;

  // The settled row draws this one text run; its accessible name reads it too.
  const settledGateTitle = `${entry.label} · ${gateSettlement.toLowerCase()}`;

  const titleNode = (
    <StepperTitle
      className={cn(
        RUN_PAGE_RAIL_TITLE_CLASS,
        railTitleColour(selection, selection?.selected === (isGate ? settledGateKey : verificationKey)),
      )}
    >
      {/* Review I.3 draws one text run, including its lowercase settlement. */}
      {isGate && isResolved ? settledGateTitle : entry.label}
      {isVerification ? (
        <span className="ms-1.5 label-weight-400 text-badge-2xs label-case label-tracking-widest text-muted-foreground">
          {entry.verification?.outcome ?? "verified"}
        </span>
      ) : null}
      {isLifecycle ? (
        <>
          <span className="ms-1.5 label-weight-400 text-badge-2xs label-case label-tracking-widest text-muted-foreground">
            {entry.lifecycleDecision?.decidedBy ?? lifecycleOutcome ?? "policy"}
          </span>
          {/* The REASON is the point of the entry: a user must be able to
              tell a deliberately-skipped review from no machinery running.
              It WRAPS inside the narrow rail (never truncates) — a clipped
              reason answers nothing. */}
          <span
            className="mt-0.5 block max-w-36 text-start text-badge-2xs leading-4 break-words whitespace-normal text-muted-foreground"
            data-rail-lifecycle-reason=""
          >
            {entry.lifecycleDecision?.reason}
          </span>
        </>
      ) : null}
    </StepperTitle>
  );

  // Numbered steps and audits separate adjacent spoken words.
  // Settled reviews name their one complete existing visible title.
  const accessibleName = isGate && isResolved
    ? settledGateTitle
    : isVerification
      ? `${entry.label} ${entry.verification?.outcome ?? "verified"}`
      : entry.kind === "step" && displayStep != null
        ? `${displayStep} ${entry.label}`
        : undefined;

  const indicatorNode = (
    <StepperIndicator className={RUN_PAGE_RAIL_INDICATOR_CLASS}>
      {isVerification ? (
        <ScanSearch className="h-3 w-3" />
      ) : isGate ? (
        <ClipboardCheck className="h-3 w-3" />
      ) : isLifecycle ? (
        <SkipForward className="h-3 w-3" />
      ) : (
        displayStep
      )}
    </StepperIndicator>
  );

  return (
    // The rail ANCHORS live on this wrapper, not on StepperTitle: the reui
    // StepperTitle accepts only {children, className} and drops every other
    // prop, so a data-* attribute placed there never reaches the DOM.
    <div
      // EVERY entry's indicator is centred in the row's OWN box (cinatra#3225
      // item 3, fix leg 10) — the drawing's ".rail .step { align-items: center }",
      // stated once on the shared row class above and read here as everywhere
      // else. Leg 8 pinned it to the label's first line instead, which the sixth
      // proof round measured 27px off the row's own centre.
      // The row spans the rail column and may SHRINK inside it, which is what
      // lets a long label wrap instead of running past the column (cinatra#3226).
      className="flex w-full min-w-0 items-center gap-1"
      data-rail-kind={entry.kind}
      data-rail-status={entry.status}
      // The row that opens nothing says so here on BOTH rails, so one reading
      // of the rail answers for both mounts (cinatra#3002).
      data-rail-openable={entry.openable === false ? "false" : undefined}
      data-rail-gated-step={isGate ? "true" : undefined}
      data-rail-gate-history={isGate && isResolved ? "true" : undefined}
      data-rail-gate-settlement={isGate && isResolved ? gateSettlement : undefined}
      data-rail-gate-pending={isGate && isPending ? "true" : undefined}
      data-rail-verification={isVerification ? "true" : undefined}
      data-rail-verification-outcome={isVerification ? entry.verification?.outcome : undefined}
      data-rail-lifecycle-decision={isLifecycle ? lifecycleOutcome : undefined}
      data-rail-lifecycle-decided-by={
        isLifecycle ? entry.lifecycleDecision?.decidedBy ?? undefined : undefined
      }
      title={isLifecycle ? entry.lifecycleDecision?.reason : undefined}
    >
      {isGate && entry.gate && gateOpensInTheRunDetail ? (
        // THE PARKED GATE'S OWN CONTROL. A press selects the step the run is
        // standing on, and the review is drawn as that step's screen in the run
        // detail beside this rail -- "the same detail, under the same rail".
        // The location never leaves the run page, and the rail is untouched by
        // the press: the row was already the entry the run is paused on.
        //
        // IT IS THE ROW THE OTHER STEPS DRAW. `StepperTrigger` is what every
        // spine row of this rail presses through, so the gate row takes the
        // same control, the same box (the shared row class) and the same
        // reading -- only its handlers are its own. `tabIndex={0}` keeps the
        // row reachable from the keyboard, and the key handler below keeps it
        // openable from there, as the link it replaces was.
        <StepperTrigger
          aria-label={accessibleName}
          className={RUN_PAGE_RAIL_ROW_CLASS}
          tabIndex={0}
          data-rail-gate-open={entry.gate.reviewTaskId}
          // THE ROW IS WHERE THE RAIL'S STATE IS MARKED, the way the frame's
          // own rows mark theirs (run-surface-rail): the marks sit on the node
          // that carries the shared row box, not on the box around it, so one
          // reading of the rail finds one row per entry and reads one rhythm
          // down the whole composed rail.
          data-run-surface-rail-step=""
          data-run-surface-rail-reached={railReached ? "true" : "false"}
          data-run-surface-rail-settled={railSettled ? "true" : "false"}
          // THE STEP THE SCREEN BELONGS TO IS MARKED, and marked the way the
          // frame's own rows mark theirs, so one reading of the rail answers
          // for every row of it.
          aria-current={gateIsTheOpenScreen ? "step" : undefined}
          {...openedSelection(selection, gateIsTheOpenScreen)}
          data-run-surface-rail-selected={gateIsTheOpenScreen ? "true" : "false"}
          onClick={() => selection?.select("detail")}
          // AND THE KEY OPENS WHAT THE POINTER OPENS. The control's own
          // keyboard road answers Enter and Space by moving the stepper's
          // active step and stopping the browser's activation there, so the
          // press handler above would never run for a reader on the keyboard
          // and this row would open nothing -- where the link it replaces
          // opened on Enter. The row states its own answer for those two keys.
          onKeyDown={(event) => {
            if (event.key !== "Enter" && event.key !== " ") return;
            event.preventDefault();
            selection?.select("detail");
          }}
        >
          {indicatorNode}
          {titleNode}
        </StepperTrigger>
      ) : isGate && entry.gate && settledGateOpensInTheRunDetail && settledGateKey ? (
        // A SETTLED GATE'S OWN CONTROL (cinatra#3693). The gate the run has
        // passed keeps its place on the rail as read-only history, and pressing
        // it draws the settled reading in the run detail beside the rail --
        // never on a document of its own. Same control, same box and same
        // reading as the parked row above; only the key differs, because a run
        // may have passed several gates and this row stands for one of them.
        <StepperTrigger
          aria-label={accessibleName}
          className={RUN_PAGE_RAIL_ROW_CLASS}
          tabIndex={0}
          // THE ANCHOR THE ROW HAS ALWAYS CARRIED, unchanged: a capture and a
          // suite address this row by the task it settles, and that is the same
          // fact whether the row navigates or selects.
          data-rail-gate-open={entry.gate.reviewTaskId}
          data-run-surface-rail-step=""
          data-run-surface-rail-reached={railReached ? "true" : "false"}
          data-run-surface-rail-settled={railSettled ? "true" : "false"}
          aria-current={selection?.selected === settledGateKey ? "step" : undefined}
          {...openedSelection(selection, selection?.selected === settledGateKey)}
          data-run-surface-rail-selected={
            selection?.selected === settledGateKey ? "true" : "false"
          }
          onClick={() => selection?.select(settledGateKey)}
          // AND THE KEY OPENS WHAT THE POINTER OPENS, for the reason the parked
          // row states: the control's own keyboard road answers Enter and Space
          // by moving the stepper's active step and stopping the activation
          // there, so the row must answer those two keys itself or it opens
          // nothing from the keyboard -- where the link it replaces opened.
          onKeyDown={(event) => {
            if (event.key !== "Enter" && event.key !== " ") return;
            event.preventDefault();
            selection?.select(settledGateKey);
          }}
        >
          {indicatorNode}
          {titleNode}
        </StepperTrigger>
      ) : isGate && entry.gate ? (
        // NO FRAME, NO RUN DETAIL: the deep link the row has always carried.
        // Rendered as a plain Link (not a StepperTrigger button) to avoid a
        // button-in-anchor.
        <Link
          aria-label={accessibleName}
          href={`${reviewHrefBase}/${encodeURIComponent(entry.gate.reviewTaskId)}`}
          // ONE ROW BOX FOR EVERY ROW (cinatra#3225). The row's geometry is the
          // shared declaration above, not a second copy written out here: a
          // gate row that stated its own box is how the rail came to compose
          // two rhythms in the first place.
          className={cn(
            "flex rounded-sm focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
            RUN_PAGE_RAIL_ROW_CLASS,
          )}
          data-rail-gate-link={entry.gate.reviewTaskId}
          // THE ROW IS WHERE THE RAIL'S STATE IS MARKED, the way the frame's
          // own rows mark theirs (run-surface-rail): the marks sit on the node
          // that carries the shared row box, not on the box around it, so one
          // reading of the rail finds one row per entry and reads one rhythm
          // down the whole composed rail.
          data-run-surface-rail-step=""
          data-run-surface-rail-reached={railReached ? "true" : "false"}
          data-run-surface-rail-settled={railSettled ? "true" : "false"}
          // AND -selected IS NEVER ABSENT (cinatra#3449). The parked gate below
          // says whether its screen is the one drawn; every other entry of this
          // rail said NOTHING, so a reading of a drawn entry came back with
          // null for a state mark -- which is neither "current" nor "not". It
          // reads "false", which is what the row draws and what the frame's own
          // rows write for a row the reader is not standing on.
          data-run-surface-rail-selected="false"
        >
          {indicatorNode}
          {titleNode}
        </Link>
      ) : isVerification && entry.verification && verificationOpensInTheRunDetail && verificationKey ? (
        // THE AUDIT ROW'S OWN CONTROL (cinatra#3693). The run detail already
        // draws this record's card (§VII's audit card, one per record the run
        // carries), so the row that stands for it selects that card rather than
        // deep-linking into a reading on another page.
        <StepperTrigger
          aria-label={accessibleName}
          className={RUN_PAGE_RAIL_ROW_CLASS}
          tabIndex={0}
          data-rail-verification-open={entry.verification.reviewTaskId}
          data-run-surface-rail-step=""
          data-run-surface-rail-reached={railReached ? "true" : "false"}
          data-run-surface-rail-settled={railSettled ? "true" : "false"}
          aria-current={selection?.selected === verificationKey ? "step" : undefined}
          {...openedSelection(selection, selection?.selected === verificationKey)}
          data-run-surface-rail-selected={
            selection?.selected === verificationKey ? "true" : "false"
          }
          onClick={() => selection?.select(verificationKey)}
          onKeyDown={(event) => {
            if (event.key !== "Enter" && event.key !== " ") return;
            event.preventDefault();
            selection?.select(verificationKey);
          }}
        >
          {indicatorNode}
          {titleNode}
        </StepperTrigger>
      ) : isVerification && entry.verification ? (
        // NO FRAME, NO RUN DETAIL: the deep link this row has always carried,
        // into the same review surface's VERIFICATION view — the before/after
        // "Audit".
        <Link
          aria-label={accessibleName}
          href={`${reviewHrefBase}/${encodeURIComponent(entry.verification.reviewTaskId)}?view=verification`}
          className={cn(
            "flex rounded-sm focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
            RUN_PAGE_RAIL_ROW_CLASS,
          )}
          data-rail-verification-link={entry.verification.reviewTaskId}
          // THE ROW IS WHERE THE RAIL'S STATE IS MARKED, the way the frame's
          // own rows mark theirs (run-surface-rail): the marks sit on the node
          // that carries the shared row box, not on the box around it, so one
          // reading of the rail finds one row per entry and reads one rhythm
          // down the whole composed rail.
          data-run-surface-rail-step=""
          data-run-surface-rail-reached={railReached ? "true" : "false"}
          data-run-surface-rail-settled={railSettled ? "true" : "false"}
          // AND -selected IS NEVER ABSENT (cinatra#3449). The parked gate below
          // says whether its screen is the one drawn; every other entry of this
          // rail said NOTHING, so a reading of a drawn entry came back with
          // null for a state mark -- which is neither "current" nor "not". It
          // reads "false", which is what the row draws and what the frame's own
          // rows write for a row the reader is not standing on.
          data-run-surface-rail-selected="false"
        >
          {indicatorNode}
          {titleNode}
        </Link>
      ) : entry.openable === false ? (
        // A SURPLUS STEP-RESULT ROW reaches this component from the live rail
        // inside `OrchestratorStepperPanel`, which renders every non-spine
        // entry through here — a `kind: "step"` row past the policy spine
        // included. It opens nothing, so it is not drawn as a control and not
        // drawn at the ink of one; it keeps the geometry of the row it stands
        // beside (`h-auto min-h-8` and the shared row box) so only the
        // affordance differs. Same reading as the page rail's own step rows —
        // one row, one declaration (cinatra#3002).
        <div
          className={cn(
            "flex h-auto min-h-8 items-center",
            RUN_PAGE_RAIL_ROW_CLASS,
            RUN_PAGE_RAIL_INERT_ROW_CLASS
          )}
          data-rail-inert=""
          // THE ROW IS WHERE THE RAIL'S STATE IS MARKED, the way the frame's
          // own rows mark theirs (run-surface-rail): the marks sit on the node
          // that carries the shared row box, not on the box around it, so one
          // reading of the rail finds one row per entry and reads one rhythm
          // down the whole composed rail.
          data-run-surface-rail-step=""
          data-run-surface-rail-reached={railReached ? "true" : "false"}
          data-run-surface-rail-settled={railSettled ? "true" : "false"}
          // AND -selected IS NEVER ABSENT (cinatra#3449). The parked gate below
          // says whether its screen is the one drawn; every other entry of this
          // rail said NOTHING, so a reading of a drawn entry came back with
          // null for a state mark -- which is neither "current" nor "not". It
          // reads "false", which is what the row draws and what the frame's own
          // rows write for a row the reader is not standing on.
          data-run-surface-rail-selected="false"
        >
          {indicatorNode}
          {titleNode}
        </div>
      ) : (
        // The row must be sized by its CONTENT. `StepperTrigger` renders the
        // shared Button, whose default size pins a fixed `h-8` — and a
        // lifecycle reason wraps to several lines inside the narrow rail. A
        // pinned row height cannot contain that: the row CENTRED its
        // overflowing content, so the wrapped text escaped the row box in both
        // directions and printed over the rows around it, while the
        // StepperItem (and so every following row's offset) went on being
        // measured from the fixed 2rem (cinatra#2840). `h-auto` hands the
        // height back to the content so a taller row PUSHES the rail down;
        // `min-h-8` keeps every single-line row at exactly the height it had.
        <StepperTrigger
          aria-label={accessibleName}
          className={cn(
            // The row's own box AND its alignment are the shared row class's
            // (`h-auto`, content sized, `items-center`, cinatra#3225) — no
            // `min-h-8` floor, which held this row at the 32px the drawing does
            // not draw, and no second copy of any alignment rule here: the
            // drawing centres the circle in the row's own box and this row is
            // sized by its content, so a wrapped reason grows the box and takes
            // the circle to its new middle with it.
            RUN_PAGE_RAIL_ROW_CLASS,
          )}
          tabIndex={-1}
          // THE ROW IS WHERE THE RAIL'S STATE IS MARKED, the way the frame's
          // own rows mark theirs (run-surface-rail): the marks sit on the node
          // that carries the shared row box, not on the box around it, so one
          // reading of the rail finds one row per entry and reads one rhythm
          // down the whole composed rail.
          data-run-surface-rail-step=""
          data-run-surface-rail-reached={railReached ? "true" : "false"}
          data-run-surface-rail-settled={railSettled ? "true" : "false"}
          // AND -selected IS NEVER ABSENT (cinatra#3449). The parked gate below
          // says whether its screen is the one drawn; every other entry of this
          // rail said NOTHING, so a reading of a drawn entry came back with
          // null for a state mark -- which is neither "current" nor "not". It
          // reads "false", which is what the row draws and what the frame's own
          // rows write for a row the reader is not standing on.
          data-run-surface-rail-selected="false"
        >
          {indicatorNode}
          {titleNode}
        </StepperTrigger>
      )}
    </div>
  );
}


// ---------------------------------------------------------------------------
// A STEP THAT FAILED AND WAS SKIPPED (cinatra#6415; the approved drawing,
// Agent run & review 0.36.0, surface `run-step-failed-skipped`).
//
// "The rail keeps the step in its place as a terminal row: the step glyph in the
// failed colour, the step title, the existing failed pill with the word Skipped,
// and beneath the title one plain sentence that says why, then a short error
// code in muted type. The row is read-only history, like a passed step:
// selecting it opens its step detail, which repeats the pill, the sentence and
// the code."
//
// Stock pieces only: the rail's own indicator on the destructive token, the
// shared StatusPill in its failed state with the dot the drawing draws, and the
// muted and mono type the system already has.
// ---------------------------------------------------------------------------

/**
 * The glyph in the failed colour: the rail indicator's own 24px circle on the
 * destructive token, with the cross. It is drawn here rather than through
 * `StepperIndicator`, because that primitive puts the stepper's completed tick
 * in place of its children on every row above the active one, and a skipped
 * step is never ticked. The cross is the destructive foreground token, white in
 * both palettes, as the drawing's glyph ink is (`oklch(1 0 0)`).
 */
export const RUN_PAGE_RAIL_FAILED_INDICATOR_CLASS =
  "relative flex size-6 shrink-0 items-center justify-center overflow-hidden rounded-full bg-destructive text-xs text-destructive-foreground";

/**
 * The title's ink, by the drawing's two rail rules: ".rail .step { color: var(--muted-foreground) }" and
 * ".rail .step.active { color: var(--foreground) }". The drawn row is the step whose detail is open, so it reads the
 * foreground while selected and the rail's muted ink otherwise. Stated on the row's own selection, not the stepper's
 * state: a settled row sits before the stepper's active step and would read muted even while its detail is open.
 */
export function optionalStepFailureTitleColour(selected: boolean): string {
  return selected ? "text-foreground" : "text-muted-foreground";
}

/** The word on the failed pill of a step that failed and was skipped. */
export const OPTIONAL_STEP_SKIPPED_WORD = "Skipped";

function OptionalStepFailureRailRow({
  entry,
  failure,
}: {
  entry: RunStepRailEntry;
  failure: NonNullable<RunStepRailEntry["optionalStepFailure"]>;
}) {
  const selection = useRunStepSelection();
  // The key is composed here as the review rows compose theirs: the type keeps
  // it right and the import stays erased (no value edge to the step module).
  const stepKey: RunOptionalStepFailureStepKey = `skipped:${failure.failureId}`;
  const selected = selection?.selected === stepKey;
  const content = (
    <>
      <span data-slot="stepper-indicator" data-rail-failed-glyph="" className={RUN_PAGE_RAIL_FAILED_INDICATOR_CLASS}>
        <X className="h-3 w-3" aria-hidden="true" />
      </span>
      <span className="grid min-w-0 gap-1 pt-1">
        <StepperTitle className={cn(RUN_PAGE_RAIL_TITLE_CLASS, optionalStepFailureTitleColour(selected))}>
          {entry.label}
        </StepperTitle>
        <StatusPill status="failed" glyph="dot" className="justify-self-start">
          {OPTIONAL_STEP_SKIPPED_WORD}
        </StatusPill>
        <span
          className="text-xs font-normal leading-[1.4] break-words whitespace-normal text-muted-foreground"
          data-rail-optional-step-sentence=""
        >
          {failure.sentence}
        </span>
        <span
          className="font-mono text-xs font-normal break-all whitespace-normal text-muted-foreground"
          data-rail-optional-step-code=""
        >
          {failure.errorCode}
        </span>
      </span>
    </>
  );
  const marks = {
    "data-run-surface-rail-step": "",
    "data-run-surface-rail-reached": "true",
    "data-run-surface-rail-settled": "true",
    "aria-current": selected ? ("step" as const) : undefined,
    ...openedSelection(selection, selected),
    "data-run-surface-rail-selected": selected ? "true" : "false",
  };
  return (
    <div
      className="flex w-full min-w-0 items-start gap-1"
      data-rail-kind={entry.kind}
      data-rail-status={entry.status}
      data-rail-optional-step-failure={failure.failureId}
      data-conformance-id="run-step-failed-skipped"
      data-state="error"
      data-action="open-run-step -> step-detail"
    >
      {selection !== null ? (
        // INSIDE THE FRAME the row opens its step detail in place, as every
        // settled row of this rail does; it changes nothing about the run.
        <StepperTrigger
          aria-label={`${entry.label} · ${OPTIONAL_STEP_SKIPPED_WORD.toLowerCase()}`}
          className={cn(RUN_PAGE_RAIL_ROW_CLASS, "items-start")}
          tabIndex={0}
          {...marks}
          onClick={() => selection.select(stepKey)}
          onKeyDown={(event) => {
            if (event.key !== "Enter" && event.key !== " ") return;
            event.preventDefault();
            selection.select(stepKey);
          }}
        >
          {content}
        </StepperTrigger>
      ) : (
        // NO FRAME, NO RUN DETAIL: the row is history and opens nothing.
        <div
          className={cn("flex", RUN_PAGE_RAIL_ROW_CLASS, RUN_PAGE_RAIL_INERT_ROW_CLASS, "items-start")}
          data-rail-inert=""
          {...marks}
        >
          {content}
        </div>
      )}
    </div>
  );
}

/**
 * The step detail of a step that failed and was skipped: the step title with
 * the failed pill reading "Skipped", the plain sentence, and the error code in
 * muted mono. Read-only.
 */
export function OptionalStepFailureDetail({
  title,
  sentence,
  errorCode,
}: {
  title: string;
  sentence: string;
  errorCode: string;
}) {
  return (
    <section
      className="flex flex-col rounded-[12px] border border-line bg-surface-strong px-[20px] py-[18px]"
      data-run-optional-step-failure-detail=""
    >
      <div className="mb-2.5 flex flex-wrap items-center gap-2.5">
        <span className="text-sm font-medium text-foreground">{title}</span>
        <StatusPill status="failed" glyph="dot">
          {OPTIONAL_STEP_SKIPPED_WORD}
        </StatusPill>
      </div>
      <p className="mb-1.5 text-xs leading-normal text-foreground" data-run-optional-step-sentence="">
        {sentence}
      </p>
      <p className="font-mono text-xs text-muted-foreground" data-run-optional-step-code="">
        {errorCode}
      </p>
    </section>
  );
}

// ---------------------------------------------------------------------------
// THE ENTRY THE RUN IS PARKED ON (cinatra#3221).
//
// The ratified drawing, agent run and review surface, "The step rail -- merged
// steps and gate entries": "The step the run is paused on is highlighted; steps
// already passed sit above it, steps still to come below" -- "so the rail is
// the run's whole lifecycle at a glance, not just its live tip."
//
// The run page's live rail elects its highlighted entry from ONE number, the
// stepper's `value`, and every row -- the template spine's rows and the
// trailing rows a gate arrives on -- is capable of taking it. The number used
// to be derived from the run's status and the live interrupt's spine step
// alone, so a gate that arrives as a TRAILING entry (a context-selection gate,
// a review gate past the spine) was never its target: with no spine step number
// the election fell through to the first row, with `awaitingNextStep` it
// pointed one past the row the run was parked on, and a finished run pointed
// one past the spine -- which is the FIRST trailing row. On a gate reading
// nothing highlighted; on a finished rail the wrong thing could.
//
// The election is PURE, so the rail's one number can be read against the
// drawing's sentence without mounting the panel. It lives in THIS module and
// not in a leaf of its own for the reason the mark above states: its only
// caller, the live rail in `orchestrator-stepper-panel`, already imports the
// rail vocabulary from here, so the election reaches it over an edge that
// already exists -- where a leaf of its own is one more module in the
// reachable graph of four route-budgeted routes.
// ---------------------------------------------------------------------------

/** A spine row: its display index and the policy step number it stands for. */
export type RailSpineStep = { index: number; stepNumber: number };

/** A trailing row: only its status matters to the election. */
export type RailTrailingEntry = { status: string };

export type RailActiveStepInput = {
  /** The run's live status. */
  status: string;
  /** The live interrupt's policy step number, or null when it carries none. */
  currentStepNumber: number | null;
  /** True between a Continue press and the next interrupt's arrival. */
  awaitingNextStep: boolean;
  /** The highest policy step number the stream has reported so far. */
  highestStepNumber: number;
  /** The template spine, in display order. */
  spine: ReadonlyArray<RailSpineStep>;
  /** The trailing rows, in the order the rail draws them after the spine. */
  railExtras: ReadonlyArray<RailTrailingEntry>;
  /** The gates that stand in a spine step's place (cinatra#3035): that step's
   *  display index and the gate's status. */
  spineGates?: ReadonlyArray<{ index: number; status: string }>;
};

/**
 * THE RAIL'S NON-SPINE ENTRIES, SPLIT AT THE SPINE (cinatra#3035).
 *
 * A review gate raised at the one step its template marks stands in that step's
 * place — the builder gives it (and its verification) the step's number as
 * `onStep` — so a rail drawing the spine itself draws those entries there, and
 * only the rest trail the spine, in their order.
 */
export function splitRailExtrasAtSpine<E extends { onStep?: number }>(
  railExtras: ReadonlyArray<E>,
): { onSpine: E[]; trailing: E[] } {
  const onSpine: E[] = [];
  const trailing: E[] = [];
  for (const entry of railExtras) {
    if (entry.onStep !== undefined) onSpine.push(entry);
    else trailing.push(entry);
  }
  return { onSpine, trailing };
}

/**
 * The display index of the entry the run is parked on — the stepper's `value`.
 *
 * Display indices are 1-based: the spine takes `1..spine.length` and the
 * trailing rows continue from `spine.length + 1`, exactly as the rail numbers
 * them. A number past every row highlights nothing.
 */
export function electRunRailActiveStep(input: RailActiveStepInput): number {
  const { status, currentStepNumber, awaitingNextStep, highestStepNumber, spine, railExtras, spineGates } = input;
  const spineLength = spine.length;
  const pastTheEnd = spineLength + railExtras.length + 1;
  const toDisplayIndex = (policyStepNumber: number): number =>
    spine.find((s) => s.stepNumber === policyStepNumber)?.index ?? policyStepNumber;
  const onSpine = (policyStepNumber: number): boolean =>
    spine.some((s) => s.stepNumber === policyStepNumber);

  // THE PARKED TRAILING ROW: the first trailing entry still pending is the gate
  // the run is waiting on, and its display index is its own.
  const parkedTrailingIndex = railExtras.findIndex((entry) => entry.status === "pending");
  const parkedTrailingStep = parkedTrailingIndex === -1 ? null : spineLength + parkedTrailingIndex + 1;
  // A GATE STANDING IN A SPINE STEP'S PLACE IS THAT STEP (cinatra#3035): a run
  // parked at it stands on that step, never past the whole spine. It comes
  // before every trailing row, so it wins over a trailing gate wherever a
  // parked gate wins.
  const parkedSpineStep = spineGates?.find((gate) => gate.status === "pending")?.index ?? null;

  if (status === "pending_input" || status === "queued") return 1;

  // THE RUN PARKED AT ITS SCHEDULE (cinatra#3221, fix leg 8). The scheduling
  // gate is the drawing's second gate entry and it parks on two statuses of its
  // own -- `pending_trigger` while the choice is outstanding, `armed` once the
  // choice named an instant. Neither was a branch here, so a run standing at
  // its schedule fell through to the function's last line and elected the FIRST
  // row: the fourth proof round measured exactly that, nothing highlighted on
  // the very step the reader was standing at. The gate's own trailing row wins,
  // the same rule the review gate above takes; with no trailing row of its own
  // the rail is left exactly as it was.
  if (status === "pending_trigger" || status === "armed") {
    return parkedTrailingStep ?? 1;
  }

  if (status === "pending_approval") {
    if (parkedSpineStep !== null) return parkedSpineStep;
    // THE GATE THE RUN IS PARKED AT WINS, WHATEVER STEP PRODUCED THE WORK
    // (cinatra#3221, fix leg 7). A gate that arrives as a trailing entry is its
    // own row, and that row is where the run stands: "The step the run is
    // paused on is highlighted." The spine test used to be asked first, so a
    // WORK REVIEW gate — which opens at a marked step and therefore arrives
    // with that step's number on the live interrupt — elected the settled work
    // step instead of the review entry the reader was standing at, and the
    // third proof round measured exactly that: nothing elected on the gate.
    // The spine reading below is unchanged for the gates that have no trailing
    // row of their own.
    if (parkedTrailingStep !== null) return parkedTrailingStep;
    // A gate that arrives ON the spine is the row the live interrupt names.
    if (currentStepNumber !== null && onSpine(currentStepNumber) && !awaitingNextStep) {
      return toDisplayIndex(currentStepNumber);
    }
    if (currentStepNumber !== null) {
      return awaitingNextStep ? toDisplayIndex(currentStepNumber) + 1 : toDisplayIndex(currentStepNumber);
    }
    return 1;
  }

  if (status === "running") {
    return toDisplayIndex(highestStepNumber || 0) + 1;
  }

  if (status === "completed" || status === "stopped") {
    // A gate reached on a stopped run is still where the run stands, in a
    // spine step's place or trailing (cinatra#3035); a run with nothing pending
    // stands past EVERY row, spine and trailing alike.
    return parkedSpineStep ?? parkedTrailingStep ?? pastTheEnd;
  }

  if (status === "failed") {
    // Show the step that was active when the run failed, not "all done".
    return toDisplayIndex(highestStepNumber) || 1;
  }

  return 1;
}

// ---------------------------------------------------------------------------
// IS THIS SUBTREE DRAWN INSIDE THE RUN SURFACE'S OWN RAIL FRAME? (cinatra#3478)
//
// THE DEFECT THIS CLOSES. `screenHostsStepRail` (cinatra#2739) suppressed the
// page-level `RunStepRailPanel` on the branch where `OrchestratorStepperPanel`
// raises a column of its own, and that answer was correct for the ONE rail it
// knew about. It was never asked about the SECOND one: the run surface's own
// frame (`RunSurfaceRail`) draws a rail column whenever the screen hands it any
// rail step — a schedule, an input form, the gate the run is stopped at, the
// run's own record — and nothing suppressed that column. So a run on the
// stepper branch that also carried any such row drew TWO live rail columns side
// by side: the frame's at the left, the panel's beside it, then the detail. It
// was measured on three run pages on 2026-09-13 — a rail at x≈464, a second at
// x≈583 — and the ratified drawing gives ONE: "a two-column frame: a step rail
// down the left names the run's ordered steps, and the run detail on the right".
//
// WHY A CONTEXT AND NOT A SECOND PREDICATE. The frame's column is drawn from a
// list the screen composes LAST — after the run detail (and the panel inside it)
// is already built — so a prop would have to restate, ahead of time, exactly
// when that list ends up non-empty. A second derivation of the same fact is how
// this page came to draw two rails in the first place: `screenHostsStepRail`
// answered for one column and nothing answered for the other. The composition
// itself is the fact, and it is read where it is true: inside the frame.
//
// The frame provides it; the run panel asks it and stands its own column down,
// exactly as the page-level rail already stands down for the panel. What the
// panel's column carried alone -- the deep links that travel as `railExtras` --
// is drawn by the page-level rail inside the frame's column, which the screen
// mounts there for this branch (`screenDrawsPageRail`).
// ---------------------------------------------------------------------------
//
// WHY THIS MODULE HOLDS IT. Both sides of the question -- the frame in
// run-surface-rail.tsx that answers it, and the run panel in
// orchestrator-stepper-panel.tsx that asks it -- already import the rail
// vocabulary from here, so the declaration reaches them over edges that
// already exist. Held in a module of its own it added one module to four
// route-budgeted route graphs, which the route-graph ratchet refuses (the
// same lesson cinatra#3188 wrote at the head of this file): the rule lives
// where the rows already meet.
// ---------------------------------------------------------------------------

const RunSurfaceRailFrameContext = createContext<boolean>(false);

/** The frame states it draws the rail; nothing else may provide this. */
export const RunSurfaceRailFrameProvider = RunSurfaceRailFrameContext.Provider;

/**
 * Does the run surface's own frame draw the step rail around this subtree?
 *
 * `false` outside a frame — the default — so every host that is not composed by
 * `RunSurfaceRail` reads exactly as it always has.
 */
export function useRunSurfaceRailFrame(): boolean {
  return useContext(RunSurfaceRailFrameContext);
}
