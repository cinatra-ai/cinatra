"use client";

// ---------------------------------------------------------------------------
// `ReviewGateCard` — THE renderer of `artifact_review_gate` (cinatra#2566, epic
// #2564 S2). Design: design@6c20871b4108176c1d0193f19ecd2947f6c6355f
// `specs/app-lifecycle-cards.html` §II (the card in the thread), §III (what the
// target shows), §IV (the review states), §IX (where each card appears).
//
// ONE RENDERER, EVERY HOST — INCLUDING THE WIDGET (corrected 2026-08-11;
// cinatra#2577 + #2575, owner ruling). The same component draws the review in
// the chat thread, in the run card, in the review page's gate region and in the
// site widget. That is the epic's structural rule, and it is why this file is
// the only place the review interaction is composed: S1's registry dispatches
// `artifact_review_gate` here, the run panel mounts it where the display-only
// redirect card used to be, the review page mounts it where its own target-panel
// + decision-bar composition used to be, and the embed mounts it inside its own
// host declaration. The HOST supplies a frame (spacing, a credential, and on the
// page a bound decision action); it never supplies a second drawing.
//
// WHAT WAS REMOVED HERE, AND WHY. This file used to hold a `FIRST_PARTY_HOSTS`
// set that made the widget draw nothing, on the premise that a widget reader may
// not mount a renderer and must pass a fresh confirmation window before any
// decision. That premise was invented: the widget session IS the person's own
// cinatra authentication (hosted PKCE sign-in, cinatra#407), so through the
// widget they have the same rights and the same experience as inside Cinatra —
// the renderer island, the live floor, the same states. The restriction that
// remains is the one that was always real and is surface-independent: the AI
// transport may show and propose, and can never decide, schedule or mutate.
//
// THE DECISION TRAVELS ON THE HOST'S OWN CREDENTIAL. A first-party host posts
// same-origin with its cookie; the widget posts the broker headers it already
// proves its resolve with, at `credentials: "omit"`. That is not a second
// decision path — it is the same endpoint and the same core decision module,
// entered with the proof the surface actually has. On the widget the omission is
// load-bearing: the embed is same-origin to the app, so an ambient cookie would
// record the decision against a different person entirely.
//
// IT REUSES THE SHIPPED REVIEW COMPONENTS, IT DOES NOT RESTYLE THEM. The spec
// page was SPLICED from the ratified `Agent run & review` drawings — §II's floor
// is that page's §VI decision bar, §III's three tiers are that page's §V target,
// §IV's states are that page's §VII. So the card mounts `ReviewDecisionBar`,
// `ReviewGateLoading` and `ReviewGateBlocked` verbatim, and renders the target
// through the ISLAND, which server-renders the very `ReviewTargetPanel` the page
// has always used. No pixel here is invented.
//
// WHY THE TARGET ARRIVES IN AN ISLAND. §III's ladder — a build-time renderer, a
// runtime renderer, or the never-blank metadata floor — is resolved by SERVER
// components (`ReviewTargetMount`, `ExtensionRendererSlot`), while a chat
// transcript is client-rendered. The card therefore embeds a same-origin,
// authenticated, DISPLAY-ONLY island that renders the ladder server-side.
//
// THE FRAME IS A RENDERING MECHANISM, NOT AN ISOLATION BOUNDARY, and nothing
// here relies on it being one. `sandbox="allow-scripts allow-same-origin
// allow-downloads"` with the first two tokens set is not isolation: the framed
// document shares this origin, can reach the parent DOM, and could remove its
// own sandbox and reload. What the sandbox does buy is the withholding of the
// capabilities the island has no use for — top-level navigation, form
// submission, popups, pointer lock — so a fault inside a type renderer cannot
// navigate the app away from the conversation. `allow-downloads` is the one
// capability the island does use: the download links its targets draw (the pdf
// shell's download floor, the download card) are dead without it. The owner
// decided that one permission and nothing more (cinatra#3459).
// The renderer trust model is UNCHANGED from the review page: the island runs
// the same first-party code the page runs, against the same authorization. If
// renderer isolation ever becomes a requirement, it needs a separate origin, not
// a sandbox attribute, and that is a decision for the slice that requires it.
//
// The AUTHORIZATION is the island's own: it re-decodes the ref, re-runs the
// reader's run access, and renders an empty document when the reader may not
// read the target. `frame-ancestors 'self'` (next.config.ts) keeps a hostile
// site from framing it at all, and `Cache-Control: no-store` keeps a shared
// cache from holding a reader-scoped document.
//
// SEVEN OUTCOMES, AND THE TWO ABSENCES ARE HELD APART. The card resolves its
// state through S1's authoritative refetch and then draws exactly one of:
//   loading    → the shipped skeleton;
//   pending    → target(s) + the live floor;
//   restricted → target(s) + the floor with the terminal affordances disabled
//                and the reason on screen (§IV: a withheld card must never be
//                drawn as a disabled one);
//   settled    → the DECIDED reading: the reviewed target(s), kept read-only in
//                the same island, under the line that records who decided and
//                how — and no decision controls at all. A gate whose disposition
//                this build cannot read falls back to "This review is no longer
//                open", with a Refresh instead of a stale decision;
//   advisory   → nothing. A review gate has no advisory reading (that is §VII's
//                verification card); drawing one here would put a card with no
//                floor where a decision is expected. Fail closed.
//   absent     → NO card DOM at all — the reader may not read the target, so the
//                turn carries only its prose;
//   not-present→ NO card DOM at all either, for a different reason: no host
//                declared itself, so this subtree is not a lifecycle surface.
//                The two absences are separate branches on purpose — one is
//                "you may not see this", the other is "nothing here draws
//                lifecycle cards".
//
// What the two absences guarantee, precisely: neither produces card DOM, and
// neither is ever drawn as the OTHER or as a disabled card. They are not
// indistinguishable to an observer of the page's own network activity — the
// surface-absence issues no resolve at all, the reader-absence issues one and is
// answered `absent`. That difference leaks nothing about a row: whether a
// subtree declares a lifecycle host is a static, public property of the surface,
// and the resolve itself is the endpoint that already collapses "no access" and
// "no such row" into one 200 `absent`. The oracle the design forbids is "does
// this gate exist / may this reader see it", and neither branch answers it.
//
// SUGGESTION CHIPS ARE PART OF THIS ONE RENDERER (cinatra#2572, epic #2564 S6c;
// spec §VIII). The chips are not a second component mounted per host — they are
// drawn HERE, between §III's target and §II's floor, which is what makes "page
// and card, one component" true by construction rather than by convention: the
// review page's gate region and the run card and the chat thread all mount this
// file, so there is exactly one place a chip can come from.
//
// A MARK IS LOCAL; THE DECISION IS THE ACT. §VIII: "the chips carry no submit of
// their own — the review card's floor is the terminal act". So this component
// holds the marks in React state, and the ONLY way they leave the browser is as
// the `suggestionDecisions` field of the one decision the floor submits (S6b's
// partition, folded into the decision fingerprint). There is no per-item request
// on any host, which is the #2047-row-8 rule the whole epic is built on.
//
// THE COMPOSER BINDS TO A CARD, NOT TO "THE" GATE (cinatra#2566's composer-focus
// deliverable). On a host that has a chat composer, this card registers its gate
// with the surface's focus store — but ONLY when the server's own answer says
// this reader may comment on it — and draws which review a typed message will
// reach. What the composer then calls is the card's OWN comment action, the same
// closure the floor's Comment button calls, so there is one comment path rather
// than a second one that could drift. With several reviews open and none chosen,
// nothing routes at all and the cards say so: a comment on a single-target
// automatic gate resolves as `changes_requested`, so guessing which review a
// message belongs to would send the wrong run into a repair.
//
// NO NEW DECISION PRIMITIVE. A decision leaves through a seam that already
// exists: the page passes the route-bound server action it has always used, and
// a card with no host action posts its OPAQUE ref to the gate-scoped endpoint,
// which decodes the ref server-side and calls the SAME decision helper with the
// SAME validation order (access before gate read → pending re-check → pinned-set
// membership → provenance re-derivation → the gate CAS). Single-decision safety
// is the CAS, never the route the decision came in on.
// ---------------------------------------------------------------------------

import { renderRunWindowMarkdown } from "./run-window-markdown";
import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ReactElement,
} from "react";
import { useRouter } from "next/navigation";
import {
  ArrowRight,
  Check,
  CircleX,
  ClipboardCheck,
  MessageSquare,
  RotateCcw,
} from "lucide-react";

import {
  LIFECYCLE_VIEW_SCHEMA_VERSION,
  REVIEW_TARGET_ISLAND_PATH,
  composeReviewIslandAddress,
  reviewGateTargetDrawing,
  reviewGateTargetPairKeys,
  reviewIslandAddressCredential,
  reviewIslandAddressIdentity,
  reviewIslandComposedCredential,
  reviewIslandFrameKey,
  reviewTargetHeaderKey,
  reviewTargetIslandAddressOf,
  reviewTargetPairKey,
  reviewTargetRevisionMarker,
  sameReviewTargetIslandAddresses,
  type LifecycleCardHost,
  type LifecycleCardState,
  type LifecycleSuggestion,
  type LifecycleTargetDisplay,
  type LifecycleTargetHeader,
  type ReviewTargetIslandAddresses,
  type ReviewTargetKey,
} from "@cinatra-ai/agent-ui-protocol/renderable-views";
import { Button } from "@/components/ui/button";
import type { SuggestionDecisionPartition, TickedRowsOfRevision } from "@/lib/artifacts/artifact-review-decision";
import {
  REGENERATE_MULTI_TARGET_REASON,
  reviewGateHeaderTitle,
  reviewSettledOutcomeFromDisposition,
} from "@/lib/artifacts/review-surface-model";
import type {
  ReviewDecisionPermissions,
  ReviewFloorAction,
  ReviewFloorSubmission,
  ReviewSettledOutcome,
  ReviewSubmitOutcome,
} from "@/lib/artifacts/review-surface-model";

import {
  useComposerFocusBinding,
  useCookieSessionSurface,
  useLifecycleCardAuth,
  useLifecycleCardColorScheme,
  useLifecycleCardFrame,
  useInsideConversation,
  useLifecycleCardHost,
  useLifecycleCardResolve,
  useLifecycleCardSettleBus,
  useLifecycleCardSettleSignal,
  type ComposerCommentAction,
  type ComposerCommentResult,
  type ComposerFocusBinding,
  type LifecycleCardFrame,
  type LifecycleColorScheme,
} from "./lifecycle-card-runtime";
// The request-time credential check of a lifecycle request (#3051).
import { lifecycleRequestCredential } from "./lifecycle-card-runtime";
import { ReviewDecisionBar, type SubmitReviewDecisionAction } from "./review-decision-bar";
import { useIslandOpenRecordRoad } from "./review-island-open-record";
import { ReviewTickedRowsContext, useIslandTickedRowsRoad } from "./review-island-ticked-rows";
import {
  ReviewGateBlocked,
  ReviewGateLoading,
  ReviewGateSettled,
} from "./review-gate-states";
import {
  useRunWindowScreen,
} from "./run-window-screen-context";
import { useRunWindowConversation } from "./use-run-window-conversation";

// Re-exported so a HOST that mounts the card does not have to reach into the
// protocol package for the one constant it needs to name a payload. The card is
// already the module that knows the wire shape; a second import edge from a
// widely-reachable surface (the run panel) would only widen that surface's graph.
export { LIFECYCLE_VIEW_SCHEMA_VERSION };

/** The authenticated, display-only island that server-renders §III's ladder.
 *  Its address is composed ONLY by the review target's projection module
 *  (`review-target-projection` in the protocol's lifecycle cards), and is
 *  re-exported here for the hosts and suites that name it. */
export { REVIEW_TARGET_ISLAND_PATH };

/**
 * The island URL for one gate ref, on one host (cinatra#2577).
 *
 * FIRST-PARTY: the ref and nothing else. The island's only ancestor is the page
 * itself, and its wall stays `frame-ancestors 'self'`.
 *
 * EMBEDDED: the host's two frame disambiguators ride along — the SAME
 * `assistant` + `instanceId` the embed page already carries. They let the
 * SERVER re-derive the one registered site origin that is genuinely an ancestor
 * here, so the island can admit exactly that chain instead of refusing to
 * render (which is what a `'self'`-only wall does inside a widget, and what
 * made the island blank there). They are opaque selectors: no origin, no URL,
 * nothing a caller writes can put into a policy.
 *
 * CROSS-SITE: the resolve answer carries a SERVER-MINTED island URL, and its
 * credential is taken from there (cinatra#2754). A frame load on a third-party
 * page sends no cookie, so without it the island is authenticated by nothing
 * and paints blank; the client cannot mint one, and it never invents one. A
 * same-site host receives no such URL and this composes exactly what it
 * composed before.
 *
 * EVERY HOST, THE PALETTE IT IS PAINTING IN (cinatra#2931). The island is a
 * nested document, so it cannot see the surface around it; left to itself it
 * resolves a palette from its OWN theme state. On a first-party page that store
 * is the app's own and the answer came out right by coincidence; inside a
 * third-party application it is a partitioned store nothing writes, so the
 * island painted the DEFAULT palette — a light panel inside a dark widget, which
 * is the defect this closes. The scheme rides here for EVERY host, from the same
 * read, so no host is a special case and the widget is not a patch. A host whose
 * document declares no palette names none, and the island keeps the resolution
 * it always had.
 *
 * THE FINAL ADDRESS IS BOUNDED HERE, where it is composed (cinatra#4129). The
 * server proves only the address it mints; the card adds its own frame
 * selectors and palette, so the address the `<iframe src>` receives is checked
 * against the island address bound (`LIFECYCLE_ISLAND_SRC_MAX_LENGTH`) by the
 * projection module that composes it. An address that no longer fits is a
 * NAMED refusal there and `null` here, which the card draws as the island's
 * failed state, never a frame on a longer URL.
 */
export function reviewTargetIslandSrc(
  ref: string,
  frame: LifecycleCardFrame | null,
  serverIslandSrc?: string | null,
  colorScheme?: LifecycleColorScheme | null,
): string | null {
  const address = composeReviewIslandAddress({
    ref,
    credential: reviewIslandAddressCredential(serverIslandSrc, ref),
    frame,
    colorScheme,
  });
  return address.ok ? address.value : null;
}

/** The gate-scoped decision entry — decodes the ref, calls the SAME core. */
export const LIFECYCLE_VIEW_DECIDE_PATH = "/api/lifecycle-views/decide";

/**
 * The per-host FRAME — the closed list of hosts (§IX) mapped to spacing only.
 *
 * "Presence is not layout": §IX fixes WHETHER a card appears, and the section
 * that draws the card fixes HOW. So a host may change the box the card sits in
 * and nothing else — the thread gives it the vertical rhythm of a turn's
 * content slot, the run card and the page gate region are already inside their
 * own spacing. Keeping this a total map over `LifecycleCardHost` is what makes
 * "one renderer, host-specific frame" checkable rather than aspirational: a new
 * host cannot be added without deciding its frame here.
 */
const HOST_FRAME: Record<LifecycleCardHost, string> = {
  chat_thread: "my-3 flex w-full flex-col gap-3",
  run_card: "flex w-full flex-col gap-3",
  page_gate_region: "flex w-full flex-col gap-3",
  site_widget: "my-3 flex w-full flex-col gap-3",
};

/**
 * THE FRAME'S FLOOR — the height it holds while the island has said nothing.
 *
 * §III of the ratified artifact-review drawing gives the target no height
 * control: "a wide representation scrolls inside its own container rather than
 * widening the page". The frame is that container; the Expand / Collapse toggle
 * that used to sit under it was a control the surface added of its own, which
 * §IV forbids. This is not a control either — it is the box a document that has
 * not yet reported gets, and it is the ONLY number this side chooses.
 */
const ISLAND_MIN_HEIGHT = 380;

/** The box of a panel whose island settled EMPTY on a host that draws that
 *  reading (`onSettledEmpty`): the frame of the panel, with nothing in it
 *  (design `specs/app-lifecycle-cards.html` XV.1, `publish-row-items-empty`). */
const ISLAND_EMPTY_HEIGHT = 36;

/**
 * THE FRAME ENDS WHERE THE LAST BODY ENDS (the twelfth proof round's counted
 * defect on cinatra#3143, 2026-09-10).
 *
 * The tenth round's fix made the frame a constant PER PINNED TARGET, and the
 * twelfth round measured what a constant costs from both sides at once: on the
 * review route the island drew about 508 px of EMPTY panel below the last
 * target's body, and on the run route the sixth target's body was CLIPPED
 * mid-sentence at the frame's bottom edge with no scroll. §IV gives every target
 * "the single region into which the artifact's type renderer mounts" — half a
 * panel of nothing and a body cut in two break that sentence from opposite
 * sides, and no single constant avoids both.
 *
 * So the height is MEASURED, and it is measured where the work is: the island
 * document reports its own rendered height out of the frame
 * (`src/app/lifecycle/review-island/island-height-report.ts`) and the card sizes
 * the frame from that number, with the floor above while nothing has arrived.
 * There is still no control on the surface — nothing here is pressable and no
 * Expand came back; the frame simply stops guessing.
 *
 * WHAT THIS DOES NOT WEAKEN. The message carries ONE NUMBER, in one direction.
 * It is not content, not a selector and not a callback, the card checks its
 * shape on arrival, and it is accepted only from the window of the frame this
 * component is sizing — so the island is exactly as display-only as it was, and
 * a document that never reports keeps the floor rather than a wrong constant.
 */
const REVIEW_ISLAND_HEIGHT_MESSAGE_TYPE = "cinatra.review-island.height";

/** The reported height in a message, or `null` for "not that message". The
 *  server half is `parseReviewIslandHeight` in the module named above, and the
 *  two are pinned to each other by this side's suite and by the island's. */
function islandReportedHeight(raw: unknown): number | null {
  if (typeof raw !== "object" || raw === null) return null;
  const message = raw as { type?: unknown; height?: unknown };
  if (message.type !== REVIEW_ISLAND_HEIGHT_MESSAGE_TYPE) return null;
  const height = message.height;
  if (typeof height !== "number" || !Number.isFinite(height) || height <= 0) return null;
  return Math.ceil(height);
}

/**
 * The island address WITHOUT the palette it is painted in — the identity of the
 * DOCUMENT the frame is showing (the tenth proof round's counted defect 1 on
 * cinatra#3143: "all four dark frames ... draw grey skeleton pulse bars and
 * nothing else").
 *
 * The load-state bag and the iframe's key used to be keyed on the whole `src`.
 * The palette is a parameter ON that address, so a reader switching the surface
 * to dark changed the string, which remounted the frame, which reset the bag to
 * `loading` — and the card painted its skeleton over work it had already drawn.
 * Every dark proof frame caught exactly that window.
 *
 * A palette change is a REPAINT of the same target, not a new one. Keying on
 * this identity leaves the frame mounted and lets the `src` attribute navigate
 * it: the painted document stays on screen until the newly-painted one commits,
 * and the skeleton is drawn only where it was meant to be — the first arrival of
 * a target that has never painted. §XI: "the display draws the named gap in the
 * missing thing's place, never a blank plate".
 */
function islandTargetIdentity(src: string): string {
  return reviewIslandAddressIdentity(src);
}

/** One pinned target's island as a pair frames it: its address, and whether
 *  that address carries a single-use credential. */
export type ReviewTargetIslandAddress = { src: string; credentialed: boolean };

/** ONE pair of a gate drawn as pairs: its pinned target's key, and that
 *  target's own island, or `null` for a refused pair. */
export type ReviewTargetPair = {
  target: ReviewTargetKey;
  island: ReviewTargetIslandAddress | null;
};

/**
 * EVERY PAIR'S ISLAND ADDRESS, COMPOSED IN ONE PLACE FOR EVERY HOST
 * (cinatra#4129). A gate that pins several targets draws each target's header
 * directly above its own island frame on every host alike, and this is the one
 * function that addresses those frames. It reads no host: the TRANSPORT of each
 * frame is read from the answer.
 *
 *   • PER-TARGET ADDRESSES (`islandSrcByRevision`): each pair takes the
 *     credential of its OWN entry only, and only when that entry is an island
 *     address for this card's ref that names this pair's own revision. A
 *     missing, failed or mis-bound entry is a REFUSAL for that pair.
 *   • NO CREDENTIAL AT ALL: the reader's own cookie is the transport, and each
 *     pair is the gate's address naming its target — exactly what a cookie host
 *     composed before.
 *   • ONE GATE-WIDE CREDENTIAL and no per-target addresses: the card draws
 *     the gate as its ONE aggregate island on that grant
 *     (`reviewGateTargetDrawing`) and never asks for pairs. Asked anyway, every
 *     pair is a REFUSAL: a single-use grant paints one document, so it is never
 *     shared between frames.
 *
 * Every address is composed, and every entry looked up, by the projection
 * section, from the pair's KEY, which that section alone mints; it also refuses
 * an address past its bound. A refusal is a `null` island, and its pair draws
 * the preview-failed state under its own header and frames nothing. No
 * credential is ever framed twice.
 */
function reviewTargetIslandSrcsForPairs(input: {
  ref: string;
  frame: LifecycleCardFrame | null;
  colorScheme: LifecycleColorScheme | null;
  islandSrc: string | null;
  islandSrcByRevision: ReviewTargetIslandAddresses | null;
  targets: readonly ReviewTargetKey[];
  /** True for a credential this card has framed whose frame no longer holds
   *  it: a pair whose entry carries one is refused. */
  spent: (credential: string) => boolean;
}): ReviewTargetPair[] {
  const { ref, frame, colorScheme, islandSrc, islandSrcByRevision, targets } = input;
  if (islandSrcByRevision === null) {
    // A gate-wide grant with no per-target addresses is drawn as the ONE
    // aggregate island (`reviewGateTargetDrawing`), so the card never asks for
    // pairs over it; every pair is still refused here if it is ever asked.
    if (reviewIslandAddressCredential(islandSrc, ref) !== null) {
      return targets.map((target) => ({ target, island: null }));
    }
    return targets.map((target) => {
      const address = composeReviewIslandAddress({ ref, frame, colorScheme, target });
      return { target, island: address.ok ? { src: address.value, credentialed: false } : null };
    });
  }
  const framed = new Set<string>();
  return targets.map((target) => {
    const entry = reviewTargetIslandAddressOf(islandSrcByRevision, target);
    const credential = reviewIslandAddressCredential(entry, ref, target);
    if (credential === null || framed.has(credential) || input.spent(credential)) {
      return { target, island: null };
    }
    // The FINAL address (the grant, the card's frame selectors, its palette and
    // the target) is composed and bounded by the projection section; a refusal
    // refuses this pair and its grant is not framed.
    const address = composeReviewIslandAddress({ ref, credential, frame, colorScheme, target });
    if (!address.ok) return { target, island: null };
    framed.add(credential);
    return { target, island: { src: address.value, credentialed: true } };
  });
}

/** The island address the card holds, and the gate it was taken for: the
 *  gate-wide address, the per-target set, the palette they were composed in
 *  and the palette last asked for. The card reads it only under `ref`. */
type HeldIslandAddress = {
  ref: string;
  scheme: LifecycleColorScheme | null;
  islandSrc: string | null;
  islandSrcByRevision: ReviewTargetIslandAddresses | null;
  askedFor: LifecycleColorScheme | null | undefined;
};

/** The island credentials ONE mounted card has framed, on every gate, and the
 *  mounted island that holds each one now: `framed` grows when a frame mounts
 *  on a credential and never shrinks while the card is mounted; `holders` maps
 *  a credential to the instance token of the one island whose frame holds it,
 *  and loses it when that island unmounts or moves to another address. */
type IslandFramings = {
  framed: ReadonlySet<string>;
  holders: ReadonlyMap<string, object>;
};

/** Records, in its card's framings, that the island whose instance token is
 *  `frame` has mounted a frame on a credential; the function it returns
 *  releases that holding. */
type RecordIslandFrame = (credential: string, frame: object) => () => void;

/** The card's recorder and its framings, read by every island the card draws.
 *  An island drawn outside a card reads `null`: it records nothing and is
 *  refused nothing. */
const IslandFramingContext = createContext<{
  record: RecordIslandFrame;
  framings: IslandFramings;
} | null>(null);

/** Every credential an answer's island addresses carry for this card's ref —
 *  the gate-wide one and each per-target one — the set the card holds. */
function islandCredentialsOf(
  islandSrc: string | null,
  islandSrcByRevision: ReviewTargetIslandAddresses | null,
  ref: string,
): string[] {
  const credentials: string[] = [];
  for (const src of [islandSrc, ...(islandSrcByRevision?.values() ?? [])]) {
    const credential = reviewIslandAddressCredential(src, ref);
    if (credential !== null) credentials.push(credential);
  }
  return credentials;
}

// ---------------------------------------------------------------------------
// The island's OWN load state (cinatra#2713). The island is a same-origin,
// authenticated iframe — its `load` event is a real network round trip (auth
// ladder + content fetch + decode), never a component mount — so the window
// between mount and that event is not nothing. It is a THIRD axis the §IV
// ladder above does not know about, because it lives entirely inside the
// `pending`/`restricted` branch that already decided to draw the island. A
// bare `<iframe>` left that window painting the page's own white, which is
// what the 333 proof round photographed (the S8e round, V5 vs V6) and what
// this fixes.
// ---------------------------------------------------------------------------

type IslandLoadState = "loading" | "loaded" | "timed-out" | "empty";

/**
 * Bounded wait for the iframe's `load` event before treating a hang as a
 * failure. Long enough that a normal authenticated round trip never misfires
 * into a false timeout; short enough that a genuine failure (an auth loop, a
 * 5xx, a hung renderer) does not strand the reviewer on a skeleton forever.
 * Restarted on every retry and on every new `src` — a different target
 * document gets its own full budget, never the remainder of the last one's.
 *
 * WHERE THE CLOCK STARTS. An eager (credentialed) frame is fetched when it
 * mounts, so its bound starts there. A LAZY frame is fetched when the browser
 * decides to, so its bound starts when the frame first comes into view: a frame
 * that nobody has requested has not failed, and never shows the plate.
 *
 * The clock starts at REAL view, with no margin, on purpose. The browser
 * fetches a lazy frame some way before it is in view, but that distance changes
 * with the connection and the page cannot read it: Chromium 149 fetched up to
 * about 3900 px below the fold on a fast link, 3400 px on 3g and 7900 px on a
 * slow 2g link, in a nested scroller too. A margin above the real distance
 * would start the clock on a frame that is not requested, which is the false
 * plate again. The cost: a frame that was fetched off screen and hung shows the
 * loading state for up to this bound after the reader reaches it.
 *
 * Without an `IntersectionObserver` the bound starts when the frame mounts.
 */
const ISLAND_LOAD_TIMEOUT_MS = 12_000;

/**
 * THE IDLE-PROGRESS BOUND (cinatra#3334) — the second of the card's two bounds.
 *
 * The bound above answers one question only: did the island answer AT ALL? Once
 * it has (the early, data-free `island-ready` the document posts before any
 * panel work), the card stops asking that and starts asking whether the island
 * is still making progress: every panel that mounts posts `panel-mounted`, and
 * every one of them restarts this bound. A gate whose targets keep arriving is
 * therefore never plated, however many it has, while a document that goes quiet
 * — a hung render, a panel that never resolves — still fails inside one bound.
 *
 * Same twelve seconds as the initial bound, for the same reason: long enough
 * that a slow but live step never misfires, short enough that a genuine hang
 * does not strand the reviewer on a skeleton.
 */
const ISLAND_IDLE_PROGRESS_TIMEOUT_MS = 12_000;

/**
 * The island's progress channel and frame-name stamp. MIRRORED from
 * `src/app/lifecycle/review-island/island-height-report.ts`, exactly as the island's
 * `ic` and `scheme` query keys are mirrored here: this package cannot import
 * from the application, and the island's own suite pins the server side of the
 * same two literals.
 */
const REVIEW_ISLAND_PROGRESS_CHANNEL = "cinatra-review-island-progress";
const REVIEW_ISLAND_FRAME_NAME_PREFIX = "cinatra-review-island";

/** The name this card stamps on the frame it is currently showing. The island
 *  reads it as `window.name` and names the attempt back, so the card can tell a
 *  live frame's message from one a replaced frame is still sending — without
 *  putting anything into the island's address. */
function reviewIslandFrameName(attempt: number): string {
  return `${REVIEW_ISLAND_FRAME_NAME_PREFIX}:${attempt}`;
}

/**
 * Narrow an arbitrary `message` payload to one of the island's two signals.
 *
 * The provenance checks (origin, source frame, attempt) are the caller's; this
 * is the shape check, and it is a closed one: an unknown channel, an unknown
 * type or a non-numeric attempt is not a signal. Nothing is read out of the
 * payload beyond these three fields, because the island puts nothing else in
 * one — no ref, no target id, no credential.
 */
function readIslandProgress(
  data: unknown,
): { type: "island-ready" | "panel-mounted"; attempt: number } | null {
  if (typeof data !== "object" || data === null) return null;
  const keys = Object.keys(data);
  if (keys.length !== 3 || !keys.every((key) => ["channel", "type", "attempt"].includes(key))) return null;
  const { channel, type, attempt } = data as {
    channel?: unknown;
    type?: unknown;
    attempt?: unknown;
  };
  if (channel !== REVIEW_ISLAND_PROGRESS_CHANNEL) return null;
  if (type !== "island-ready" && type !== "panel-mounted") return null;
  if (typeof attempt !== "number" || !Number.isSafeInteger(attempt) || attempt < 0) return null;
  return { type, attempt };
}

export type ReviewGateCardView = {
  viewType: "artifact_review_gate";
  schemaVersion: number;
  ref: string;
};

/** What the card falls back to when an answer cannot be trusted. */
const UNREADABLE_OUTCOME: ReviewSubmitOutcome = {
  kind: "error",
  message: "The decision could not be read back.",
};

/**
 * Narrow an unknown body to a `ReviewSubmitOutcome`.
 *
 * EVERY MEMBER'S FIELDS ARE CHECKED, not just the discriminant. A shape whose
 * `kind` says "decided" but carries no `disposition` would otherwise render as a
 * successful REJECT (the notice keys on `disposition === "approve"`), which is
 * the worst possible way to be wrong about a decision. Anything that does not
 * validate becomes a retryable error — the card never reports a landed decision
 * it cannot fully read.
 */
function asSubmitOutcome(body: unknown): ReviewSubmitOutcome {
  if (typeof body !== "object" || body === null) return UNREADABLE_OUTCOME;
  const outcome = (body as { outcome?: unknown }).outcome;
  if (typeof outcome !== "object" || outcome === null) return UNREADABLE_OUTCOME;
  const o = outcome as Record<string, unknown>;
  const str = (v: unknown): v is string => typeof v === "string" && v.length > 0;
  const bool = (v: unknown): v is boolean => typeof v === "boolean";
  switch (o.kind) {
    case "decided":
      return (o.disposition === "approve" ||
        o.disposition === "reject" ||
        o.disposition === "comment") &&
        bool(o.idempotent)
        ? { kind: "decided", disposition: o.disposition, idempotent: o.idempotent }
        : UNREADABLE_OUTCOME;
    case "annotated":
      return { kind: "annotated" };
    case "changes-requested":
      return (o.status === "requested" || o.status === "escalated") && bool(o.idempotent)
        ? { kind: "changes-requested", status: o.status, idempotent: o.idempotent }
        : UNREADABLE_OUTCOME;
    case "blocked":
      // The blocked axis is a closed set; an unknown reason is not a block the
      // shipped panel has copy for, so it is not a block this card will draw.
      return o.reason === "no-longer-pending" ||
        o.reason === "targets-mismatch" ||
        o.reason === "revision-not-live"
        ? { kind: "blocked", reason: o.reason }
        : UNREADABLE_OUTCOME;
    case "not-permitted":
      return str(o.message) ? { kind: "not-permitted", message: o.message } : UNREADABLE_OUTCOME;
    case "error":
      return str(o.message) ? { kind: "error", message: o.message } : UNREADABLE_OUTCOME;
    default:
      return UNREADABLE_OUTCOME;
  }
}

/**
 * Say back, in one line, what a COMPOSER comment did (cinatra#2566).
 *
 * The composer surface has no decision chrome of its own — it appends a line to
 * a conversation — so the outcome the decision bar draws as a notice has to
 * become a sentence here. It is written in this file because this is where the
 * review's copy lives; the card runtime deliberately never learns the review
 * vocabulary.
 *
 * IDENTIFIER-FREE, LIKE EVERY OTHER REFUSAL. The lines below name what happened
 * to the reader's own message and nothing about the gate, the target or the run:
 * this text is persisted into the transcript, which is LLM-visible.
 */
function composerCommentResult(outcome: ReviewSubmitOutcome): ComposerCommentResult {
  switch (outcome.kind) {
    case "changes-requested":
      // The comment RESOLVED the gate into a repair (#2566's single-target
      // automatic-gate rule) — the strongest thing a comment can do, and the
      // reader must be told it was terminal rather than an annotation.
      return {
        ok: true,
        message:
          outcome.status === "escalated"
            ? "Changes requested. This review needs a person to pick it up."
            : "Changes requested. The agent is working on a revision.",
      };
    case "decided":
      return { ok: true, message: "Your comment was recorded with the decision." };
    case "annotated":
      return { ok: true, message: "Comment added to the review. It is still open." };
    case "blocked":
      return {
        ok: false,
        message: "This review is no longer open, so the comment was not added.",
      };
    case "not-permitted":
    case "error":
      return { ok: false, message: outcome.message };
  }
}

/**
 * The REVIEW card. `view` is S1's wire payload — a viewType, a schemaVersion and
 * an opaque ref, and nothing else; every fact drawn below is resolved from the
 * server against the live reader.
 */
export function ReviewGateCard({
  view,
  submitAction,
  runId,
}: {
  view: ReviewGateCardView;
  /**
   * The RUN this gate belongs to (cinatra#3141 item 1). The gate's conversational
   * prompt window — the drawing's one channel for requesting changes — keeps its
   * exchange with the run, so the host that mounts the card names the run the
   * same way it already names the gate. A host that cannot name one draws the
   * gate without the window rather than a window with nowhere to send a message.
   */
  runId?: string | null;
  /**
   * The host's own bound decision action. The review PAGE passes the route-bound
   * server action it has always used, so its decision transport is unchanged by
   * the move into this card. Every other host omits it and the card falls back
   * to the gate-scoped, ref-bound endpoint — the same core either way.
   */
  submitAction?: SubmitReviewDecisionAction;
}): ReactElement | null {
  const host = useLifecycleCardHost();
  // The PLACE this card is drawn in, which is what §II's sentence is about: true
  // under the thread's own declaration and under any nested one inside it — the
  // inline run panel declares `run_card` for a card the reader still sees
  // between the thread's turns and its composer (cinatra#3481).
  const insideConversation = useInsideConversation();
  // The host's embedding context, when it has one (cinatra#2577). Only an
  // embedded host declares it; it addresses the island and nothing else.
  const cardFrame = useLifecycleCardFrame();
  // The palette THIS host is painting in (cinatra#2931). It addresses the island
  // and nothing else: the card itself is drawn by the host's own stylesheet and
  // has never needed to know. Read for every host from the one read, so the
  // island cannot follow one host and not another.
  const cardColorScheme = useLifecycleCardColorScheme();
  // The FIRST absence: a subtree that declared no host is not a lifecycle
  // surface at all. Every DECLARED host — the chat thread, the run card, the
  // page gate region and the site widget — draws this card, identically.
  const present = host !== null;
  // The host's credential, when it has one. The first-party hosts declare none
  // and keep the same-origin cookie; the widget declares broker headers with
  // `credentials: "omit"`, and the DECISION must travel on exactly the same
  // proof its resolve does — a decision posted with an ambient cookie from this
  // same-origin iframe would be recorded against whoever else uses the browser.
  const auth = useLifecycleCardAuth();
  const [reloadToken, setReloadToken] = useState(0);
  // §VIII — the reviewer's LOCAL dismissals, keyed by suggestion id, and BOUND
  // to the surface that offered them. A surfaced suggestion is ACCEPTED unless it
  // is named here (§VIII: "a suggestion arrives accepted"), so this is the whole
  // marking state. Never sent on its own; read at submit time into the one
  // decision's partition. See `MarkState` for why the binding exists.
  const [markState, setMarkState] = useState<MarkState>(EMPTY_MARKS);
  // The rows ticked in the reviewed list, as its view last sent them, per version
  // and for this gate only (cinatra#7947). They leave the card with "Continue".
  const [ticks, setTicks] = useState<{ ref: string; ticked: TickedRowsOfRevision[] }>({ ref: view.ref, ticked: [] });
  const onTickedRows = useCallback(
    (item: string, rows: string[]) =>
      setTicks((held) => ({
        ref: view.ref,
        ticked: [
          ...(held.ref === view.ref ? held.ticked.filter((t) => t.representationRevisionId !== item) : []),
          { representationRevisionId: item, rows },
        ],
      })),
    [view.ref],
  );

  // The review kind's envelope carries STATE and no body: §III's target arrives
  // through the island, server-rendered against the reader, so there is nothing
  // for a body to add and a body beside this kind is refused at the parse.
  // THE SAME-SESSION SETTLE (cinatra#2853, the picture leg). A decision taken
  // anywhere but this card's own button used to reach it only on a re-open: the
  // resolve ran on mount and on window focus and on nothing else. The bus adds
  // the third occasion — "this ref was decided" — and it is folded into the
  // reload token rather than into the identity, so the settled answer replaces
  // the pending one with no frame of blankness in between.
  const settleSignal = useLifecycleCardSettleSignal(view.ref);
  const settleBus = useLifecycleCardSettleBus();
  const resolved = useLifecycleCardResolve({
    viewType: "artifact_review_gate",
    ref: view.ref,
    enabled: present,
    reloadToken: reloadToken + settleSignal,
  });
  // #4024: the canonical submit result is already a committed decision. A
  // delayed/failed re-resolve must not leave its old pending header beside a
  // second, local success notice. Bind that result to this ref and credential
  // declaration; any newly resolved envelope takes precedence, including absent
  // or blocked. No decision instant or remote effect is inferred here.
  const [decisionBinding, setDecisionBinding] = useState({ ref: view.ref, auth, generation: 0 });
  let binding = decisionBinding;
  if (binding.ref !== view.ref || binding.auth !== auth) {
    binding = { ref: view.ref, auth, generation: binding.generation + 1 };
    setDecisionBinding(binding);
  }
  const [decisionReading, setDecisionReading] = useState({
    binding, resolved, generation: 0, inFlight: false, outcome: null as ReviewSettledOutcome | null,
  });
  if (decisionReading.binding !== binding || decisionReading.resolved !== resolved) {
    setDecisionReading({
      binding, resolved, inFlight: false, outcome: null,
      generation: decisionReading.generation +
        (decisionReading.binding !== binding || decisionReading.inFlight || decisionReading.outcome !== null ? 1 : 0),
    });
  }
  const serverState = resolved?.state ?? null;
  const state: LifecycleCardState | null =
    serverState?.state === "pending" && decisionReading.outcome !== null &&
    decisionReading.binding === binding && decisionReading.resolved === resolved
      ? { state: "settled", outcome: decisionReading.outcome }
      : serverState;
  // §IV's target header(s), composed for this reader by the resolve answer
  // (cinatra#3141 item 7). The CARD draws them, in every island state, because
  // the island only exists in one of its three.
  const targetHeaders: LifecycleTargetHeader[] | null = resolved?.targetHeaders ?? null;
  // Whether those headers are complete: every target this reader may read, each
  // by its exact pinned revision, and none cut by their bound. Only the answer
  // can say it, and it decides the pairs alone. An answer that did not say it
  // is read as not complete.
  const targetHeadersComplete = resolved?.targetHeadersComplete === true;

  const refresh = useCallback(() => setReloadToken((n) => n + 1), []);

  // THE ADDRESS THE ISLAND IS FRAMED AT — which is not always what the newest
  // answer and the current palette would compose (cinatra#2931).
  //
  // A credentialed island URL is a SINGLE-USE bearer: the grant is spent the
  // moment the frame paints from it. `ReviewTargetIsland` keys the iframe on the
  // `src` STRING, so ANY rewrite after that paint remounts the frame — on a
  // spent grant, or on no grant at all — and the island goes blank in front of
  // the reader. That is a worse defect than the one the palette is here to fix,
  // and it has two ways to happen: the surface repaints, or an answer arrives
  // that carries no grant (the mint can fail while the gate is still perfectly
  // pending). So the card holds the address it framed and lets it move on ONE
  // condition only — a grant it has not seen before.
  //
  //   • A FRESH GRANT adopts the palette in force at that moment. The frame
  //     remounts once, on a grant nothing has spent.
  //   • NOTHING TO SPEND on either side is the cookie-authenticated island: no
  //     grant, no remount cost, so a repaint lands immediately — exactly what
  //     this surface did before the mechanism existed.
  //   • OTHERWISE the held address stands, and a repaint asks ONCE PER PALETTE
  //     for a fresh one. An answer that fails, or that carries no grant, leaves
  //     the island painted as it is rather than blanking it, and the next
  //     palette the reader chooses asks again.
  //
  // THE SAME THREE RULES, READ OVER THE ANSWER'S WHOLE SET (cinatra#4129). A
  // gate drawn as pairs frames one island per pinned target, each at its own
  // address, so what the card holds is the answer's SET of addresses — the
  // gate-wide one and every per-target one. A set carrying any grant the card
  // has not held is adopted WHOLE at once; a set with no grant repaints in
  // place; otherwise the held set stands and a repaint asks once per palette,
  // and the fresh answer brings one fresh grant per target.
  const liveIslandSrc = resolved?.islandSrc ?? null;
  const liveIslandSrcByRevision = resolved?.islandSrcByRevision ?? null;
  const liveCredentials = islandCredentialsOf(liveIslandSrc, liveIslandSrcByRevision, view.ref);
  const liveIslandAddress: HeldIslandAddress = {
    ref: view.ref,
    scheme: cardColorScheme,
    islandSrc: liveIslandSrc,
    islandSrcByRevision: liveIslandSrcByRevision,
    askedFor: undefined,
  };
  // The credentials this card has framed. Each island records its own in a
  // layout effect when its frame mounts on it, under the island's own instance
  // token, and releases it in that effect's cleanup; nothing is written while
  // the card renders, so a render that never commits records nothing, and a
  // StrictMode re-run of the effect releases and records the same holding
  // again.
  const [islandFramings, setIslandFramings] = useState<IslandFramings>(() => ({
    framed: new Set<string>(),
    holders: new Map<string, object>(),
  }));
  const recordIslandFrame = useCallback<RecordIslandFrame>((credential, frame) => {
    setIslandFramings((current) =>
      current.framed.has(credential) && current.holders.get(credential) === frame
        ? current
        : {
            framed: new Set(current.framed).add(credential),
            holders: new Map(current.holders).set(credential, frame),
          },
    );
    return () =>
      setIslandFramings((current) => {
        if (current.holders.get(credential) !== frame) return current;
        const holders = new Map(current.holders);
        holders.delete(credential);
        return { framed: current.framed, holders };
      });
  }, []);
  const islandFraming = useMemo(
    () => ({ record: recordIslandFrame, framings: islandFramings }),
    [recordIslandFrame, islandFramings],
  );
  // A credential this card has framed whose frame no longer holds it: no
  // island of this card frames it again. One that a mounted frame holds is
  // refused, by the island itself, to every island but that one.
  const spent = (credential: string): boolean =>
    islandFramings.framed.has(credential) && !islandFramings.holders.has(credential);
  // ONE HELD OBJECT, BOUND TO ITS GATE. Everything the card holds about the
  // island's address (the gate-wide address, the per-target set, the palette
  // they were composed in and the palette last asked for) is ONE object that
  // carries the ref it was taken for. The card reads it only under that ref.
  // When the card is drawn for another ref, the object is replaced, in that
  // same render, by the live answer for the new ref, the way the decision
  // binding above rebinds on the ref. Nothing held for one gate is therefore
  // read for another: no grant, no set and no palette request. A card drawn for
  // another gate reads that gate's answers, as the resolve gives them, over an
  // object that holds nothing of the gate before.
  //
  // NO CREDENTIAL IS FRAMED TWICE. A credential joins the card's framed set
  // when a frame of this card mounts on it, and the set stays with the card on
  // every gate for as long as the card is mounted. The frame that holds a
  // credential keeps drawing it; every other reading treats it as framed,
  // whatever offers it (a live answer, the held object, or the resolve's
  // earlier answer for a gate the card returns to): a pair over it is refused,
  // the one island over it awaits a fresh grant, and an answer whose grants are
  // all framed is not adopted. So an answer that unmounts the frames and a later
  // answer without a fresh grant never frame those credentials again. A framed
  // credential is held by the mounted island whose frame framed it (its
  // instance, never its position or its target): an island mounted in its
  // place, in the same commit or later, frames nothing on it. Each pair is
  // keyed by its revision, so a pair keeps its island across a header lost or
  // added before it. A retry of a frame that still holds its credential is the
  // island's own retry. A cookie host's answers carry no credential, so the set
  // stays empty and nothing below changes for it.
  //
  // WHAT THE HELD OBJECT FRAMES. "The one island" is the reading of a gate that
  // pins one target and of a settled gate; "the pairs" is the reading of a
  // pending or restricted gate that pins several.
  //   a gate-wide grant     the one island at that grant, in every reading:
  //                         a gate whose headers would draw pairs is drawn
  //                         as the ONE aggregate island on it
  //                         (`reviewGateTargetDrawing`), because one grant
  //                         paints one document.
  //   a per-target set      each pair at its own entry's grant; a pair whose
  //                         entry is null or bound to another target is
  //                         refused. The one island frames nothing: it awaits
  //                         the gate's own grant.
  //   neither               the cookie address: the one island at the gate's
  //                         own, each pair at it naming its own target.
  //
  // WHAT IS HELD AFTER AN ANSWER, per host. A cookie host's answers bring
  // neither a grant nor a set.
  //   THE SAME GATE, an answer that brings
  //   a grant not held      widget: the answer, adopted whole, in the palette
  //   (gate-wide or in a    in force. Cookie host: never sent.
  //   set)
  //   a set of nulls only   widget: the held object while it holds a grant,
  //                         otherwise the answer. Cookie host: never sent.
  //   neither a grant nor   widget: the held object while it holds a grant or
  //   a set                 a set, so a held set with no grant keeps the one
  //                         island awaiting and never frames the cookie
  //                         address; otherwise the answer, at once. Cookie
  //                         host: the answer, at once.
  //   nothing (it failed)   every host: the held object; nothing changes.
  //   one that draws no     every host: the held object. Nothing is drawn, so
  //   frame (absent,        every frame unmounts and releases its slot; a
  //   advisory, loading)    later answer without a fresh grant draws each pair
  //                         over a framed grant refused and the one island over
  //                         it awaiting. Cookie host: nothing to frame.
  //   another number of     every host: the held object, drawn as that number
  //   headers               draws it (the pairs, or the one island awaiting a
  //                         held set). A pair whose target stays keeps its
  //                         island and its frame, whichever header is lost or
  //                         added (first, middle or last); a frame that
  //                         unmounts releases its credential, and its grant is
  //                         not framed again: a target that returns without a
  //                         fresh grant draws its pair refused.
  //   the same targets in   every host: the held object. A pair that keeps its
  //   another order         order among the pairs that stay keeps its frame; a
  //                         pair that would move is a new island (a moved frame
  //                         reloads its address): widget, refused over a framed
  //                         grant until a fresh one; cookie host, the cookie
  //                         address at once.
  //   A DECISION REFUSED    every host: nothing changes; the frames stand.
  //   (blocked)
  //   A REPAINT             every host: holding no grant, and no set the answer
  //                         lacks, the answer in the new palette, at once;
  //                         otherwise the held object, and the card asks once
  //                         per palette for a fresh answer.
  //   ANOTHER GATE (the ref changed)
  //   until it answers      every host: the live answer for the new ref, which
  //                         the resolve holds only once that gate has answered
  //                         on this card; holding none, the card draws nothing.
  //   any answer            every host: that gate's answer read by the rows
  //                         above over an object holding nothing of the gate
  //                         before: a grant is framed, a set frames its pairs,
  //                         a set of nulls refuses them, and neither frames the
  //                         cookie address.
  //   nothing (it failed)   every host: nothing is drawn.
  //   BACK TO A GATE drawn before, whose earlier answer the resolve still holds
  //   until it answers,     widget: that earlier answer, every grant in it
  //   or it fails, or an    framed: each pair refused, the one island awaiting.
  //   answer without a      Cookie host: that answer, at once.
  //   fresh grant
  //   a fresh grant         widget: adopted whole, each grant framed once.
  const [heldIslandAddress, setIslandAddress] = useState<HeldIslandAddress>(liveIslandAddress);
  let islandAddress = heldIslandAddress;
  if (islandAddress.ref !== view.ref) {
    islandAddress = liveIslandAddress;
    setIslandAddress(islandAddress);
  }
  const heldCredential = reviewIslandAddressCredential(islandAddress.islandSrc, view.ref);
  const heldCredentials = islandCredentialsOf(
    islandAddress.islandSrc,
    islandAddress.islandSrcByRevision,
    view.ref,
  );
  const adoptLiveIslandSet = () => setIslandAddress(liveIslandAddress);
  // A held per-target set that carries no grant is still not the gate's own
  // address: an answer that brings neither a grant nor a per-target set leaves
  // it held, so the one island over it goes on awaiting the gate's own grant and
  // never composes the cookie address. A host whose answers carry no per-target
  // set never holds one, so this changes nothing there.
  const heldSetAwaitsGrant =
    islandAddress.islandSrcByRevision !== null && liveIslandSrcByRevision === null;
  if (
    liveCredentials.some(
      (credential) => !heldCredentials.includes(credential) && !islandFramings.framed.has(credential),
    )
  ) {
    adoptLiveIslandSet();
  } else if (heldCredentials.length === 0 && liveCredentials.length === 0 && !heldSetAwaitsGrant) {
    // Nothing to spend on either side: a repaint lands at once, and so does an
    // answer whose set changed shape (a target whose address could not be made).
    if (
      islandAddress.scheme !== cardColorScheme ||
      islandAddress.islandSrc !== liveIslandSrc ||
      !sameReviewTargetIslandAddresses(islandAddress.islandSrcByRevision, liveIslandSrcByRevision)
    ) {
      adoptLiveIslandSet();
    }
  } else if (islandAddress.scheme === cardColorScheme) {
    // Nothing is outstanding — the frame is already in the host's palette. Drop
    // any standing request, so a reader who returns to a palette whose ask went
    // unanswered is asked for again rather than left latched on it.
    if (islandAddress.askedFor !== undefined) {
      setIslandAddress({ ...islandAddress, askedFor: undefined });
    }
  } else if (islandAddress.askedFor !== cardColorScheme) {
    setIslandAddress({ ...islandAddress, askedFor: cardColorScheme });
    refresh();
  }

  // The ref-bound fallback action. Built once per ref so the decision bar's
  // identity is stable across re-resolves.
  const refBoundSubmit = useMemo<SubmitReviewDecisionAction>(() => {
    return async (input: {
      disposition: ReviewFloorSubmission;
      comment: string | null;
      regeneratePrompt?: string | null;
      suggestionDecisions?: SuggestionDecisionPartition | null;
      tickedRows?: TickedRowsOfRevision[] | null;
    }): Promise<ReviewSubmitOutcome> => {
      try {
        // A broker declaration with no widget user token now sends nothing,
        // and the refusal reads as any other (#3051).
        const credential = lifecycleRequestCredential(auth);
        if (credential === null) {
          return {
            kind: "not-permitted",
            message:
              "This decision could not be recorded on this surface. Open the review to continue.",
          };
        }
        const response = await fetch(LIFECYCLE_VIEW_DECIDE_PATH, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            ...credential.headers,
          },
          credentials: credential.credentials,
          body: JSON.stringify({
            ref: view.ref,
            // The floor word as pressed (cinatra#3080) — the decide route
            // resolves it, `approve` included as Continue's alias.
            disposition: input.disposition,
            comment: input.comment,
            // The recorded prompt again, when a Regenerate carried one
            // (cinatra#3080 item 5). Omitted entirely otherwise, so every other
            // press posts the body it posted before the field existed.
            ...(input.regeneratePrompt ? { regeneratePrompt: input.regeneratePrompt } : {}),
            // Omitted entirely when there is no partition, so a gate with no
            // chips posts the body it posted before this slice — and lands the
            // identity-version-1 fingerprint S6b pinned.
            ...(input.suggestionDecisions
              ? { suggestionDecisions: input.suggestionDecisions }
              : {}),
            ...(input.tickedRows ? { tickedRows: input.tickedRows } : {}),
          }),
        });
        if (!response.ok) {
          // A non-2xx is deliberately generic: the endpoint answers the same way
          // for "not yours" and "not there", and the card must not turn a status
          // code into a hint about which.
          return {
            kind: "not-permitted",
            message:
              "This decision could not be recorded on this surface. Open the review to continue.",
          };
        }
        return asSubmitOutcome(await response.json());
      } catch {
        return {
          kind: "error",
          message: "The decision could not be sent.",
        };
      }
    };
  }, [view.ref, auth]);

  // A landed decision RE-RESOLVES the card. Whichever transport carried it, an
  // approve/reject/changes-requested leaves the gate resolved, and the card must
  // then show the server's answer (§IV `settled`) rather than sit on the state it
  // resolved before the decision. The review page got this for free from
  // `router.refresh()` re-running its server component; a card in a transcript
  // has no such re-render, so the refresh is explicit here — and it now applies
  // on the page too, keeping all three hosts identical.
  const submitAndRefresh: SubmitReviewDecisionAction = async (input) => {
    setDecisionReading((current) => current.binding === binding && current.resolved === resolved
      ? { ...current, inFlight: true } : current);
    let outcome: Awaited<ReturnType<SubmitReviewDecisionAction>>;
    try {
      outcome = await (submitAction ?? refBoundSubmit)(input);
    } finally {
      setDecisionReading((current) => current.binding === binding && current.resolved === resolved
        ? { ...current, inFlight: false } : current);
    }
    const settledOutcome = outcome.kind === "decided"
      ? reviewSettledOutcomeFromDisposition(outcome.disposition)
      : outcome.kind === "changes-requested"
        ? reviewSettledOutcomeFromDisposition("changes_requested")
        : null;
    if (settledOutcome !== null) {
      setDecisionReading((current) => current.binding === binding && current.resolved === resolved
        ? { ...current, outcome: settledOutcome }
        : current);
      refresh();
      // AND EVERY OTHER COPY OF THIS CARD (cinatra#2853, the picture leg). One
      // gate can be drawn twice in one page — the run card and the thread card
      // for the same run — and refreshing only the copy that was pressed left
      // the other one offering a decision over a gate that is already resolved.
      settleBus?.announceSettled(view.ref);
    }
    return outcome;
  };

  // THE WINDOW TAKES NO DECISION ACTION AT ALL (cinatra#2934, lifecycle-b
  // W5c). It used to be handed one — a closure that filed whatever was typed
  // as a comment before any assistant read it — and that road is retired with
  // the rest of the typed roads this slice removes: what is typed in the
  // window now goes to the run's own assistant, and a request for changes is
  // filed through the card's OWN Comment control, word for word, under the
  // reader's own credential. The card still hands the window `onGateMoved`,
  // because a turn that PRESSED that control settled the gate and a transcript
  // host has no server component for `router.refresh()` to re-render.

  // #2566's COMPOSER COMMENT — the card's own comment path, published to the
  // composer rather than re-implemented by it.
  //
  // It is `submitAndRefresh`, the same closure the decision bar calls, so it
  // carries this host's credential, lands in the same decision module with the
  // same validation order, and re-resolves the card afterwards — there is no
  // second transport that could drift from the first. It posts the
  // conversation's OWN submission, `conversation-comment`, for this reason:
  // the floor's Note-field Comment only annotates, while the words a person
  // types to the review in its conversation keep the change road they had
  // before the floor (cinatra#2063, #4339). A conversation comment resolving
  // as `changes_requested` settles the card in the transcript, as before.
  //
  // NO SUGGESTION PARTITION, for the reason the bar states in full: a comment
  // does not resolve the gate, so it cannot carry terminal per-item choices. The
  // reader's marks stay on screen and ride the terminal decision they take.
  const composerComment = useCallback<ComposerCommentAction>(
    async (text) => {
      const trimmed = text.trim();
      // A blank comment is not an annotation; it would post an empty rationale
      // and read back as a no-op the reader cannot tell from a lost message.
      if (trimmed.length === 0) {
        return { ok: false, message: "A review comment needs some text." };
      }
      return composerCommentResult(
        await submitAndRefresh({ disposition: "conversation-comment", comment: trimmed }),
      );
    },
    // Keep the composer submit bound to the current transport AND authorized
    // reading, just like the decision bar's submit.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [submitAction, refBoundSubmit, refresh, binding, resolved],
  );

  // The gate takes composer input only while the SERVER says it is open to this
  // reader's comment. `canComment` is the same answer the floor's Comment button
  // is gated on, so a reader who may look but not respond registers nothing and
  // the composer can never bind to a gate that would refuse them.
  const composerEligible =
    state !== null &&
    (state.state === "pending" || state.state === "restricted") &&
    state.canComment;
  const focusBinding = useComposerFocusBinding({
    ref: view.ref,
    eligible: composerEligible,
    comment: composerComment,
  });

  // Nothing renders until an authorized resolve has answered (S1's contract) —
  // not even a skeleton, because a placeholder that appears and then vanishes is
  // itself an existence oracle.
  if (!present || state === null) return null;

  // §VIII — the marks, RE-BOUND to whatever is surfaced right now.
  //
  // A mark is meaningful only against the exact set it was made on, and that set
  // can change under the reviewer between resolves: a snapshot row edited
  // underneath the store stops verifying and surfaces NOTHING, and a transport
  // failure draws no chips either. Two things must not happen when it does.
  //
  // A MARK MUST NOT BE SILENTLY LOST. Intersecting the marks with the new set
  // and submitting the remainder would let an approve land WITHOUT the items the
  // reviewer believes they accepted — an identity-version-1 decision recording
  // nothing, from a reviewer who marked something. So a changed surface CLEARS
  // the marks and says so on screen, before any decision, and the reviewer
  // decides from what they can currently see.
  //
  // A MARK MUST NOT CROSS GATES. A suggestion id derives from (lane, projection
  // digest, op, pointer) and NOT from the gate, so two gates shown the same text
  // legitimately mint the SAME ids. The binding is therefore the REF as well as
  // the id set — a card reused for another gate can never apply the previous
  // gate's marks to identically-named suggestions.
  const surfaced = "suggestions" in state ? (state.suggestions ?? []) : [];
  const surfacedIdentity = `${view.ref} ${surfaced
    .map((s) => s.id)
    .sort()
    .join("")}`;
  let dismissed = markState.dismissed;
  let marksCleared = markState.cleared;
  if (markState.identity !== surfacedIdentity) {
    // React's documented "adjust state when a prop changes" shape, for the same
    // reason the resolve hook uses it: an effect would leave one painted frame
    // in which marks made against the OLD set sit under the new one.
    //
    // THE NOTICE IS STICKY UNTIL THE REVIEWER ACTS. It cannot be recomputed from
    // "were there marks a moment ago", because the second change in a row would
    // then answer no — the first change already emptied them — and the warning
    // would vanish while the loss it reported stood. A transient store failure
    // that drops the chips and then restores them is exactly two changes in a
    // row, and it would otherwise leave the reviewer looking at chips at rest
    // with nothing to say their marks are gone. Only `onToggleMark` clears it.
    //
    // A DIFFERENT GATE STARTS CLEAN, though: the notice is about marks lost on
    // THIS review, and carrying it onto another one would be a warning about
    // nothing.
    const sameGate = markState.ref === view.ref;
    marksCleared = sameGate
      ? markState.cleared || Object.keys(markState.dismissed).length > 0
      : false;
    dismissed = {};
    setMarkState({ ref: view.ref, identity: surfacedIdentity, dismissed, cleared: marksCleared });
  }
  // The partition THIS surface would submit, per floor action (§VIII,
  // cinatra#2852, cinatra#3080). The marks ride the ONE decision that still
  // decides the items under the gate — Continue. Regenerate settles the gate as
  // superseded and Comment settles nothing, so neither carries them; the retired
  // reject's "every surfaced suggestion not taken" partition went with it.
  const suggestionDecisionsFor = (action: ReviewFloorAction) =>
    action === "continue" ? buildPartition(surfaced, dismissed) : null;

  const frame = HOST_FRAME[host];
  // The server-minted island URL, when this answer carried one (cinatra#2754).
  // Only the widget arm ever does; the cookie hosts resolve `null` here and the
  // composed `src` below is byte-identical to the one they composed before.
  //
  // IT KEEPS LIVING IN THE RESOLVE'S STATE, AND THAT IS THE DECIDED ANSWER. The
  // hardening round asked whether the card could drop the credential after the
  // first paint. It cannot, not without redesigning the island's retry machine:
  // `ReviewTargetIsland` keys its iframe (and resets its load-state bag) on the
  // `src` STRING, so a `src` that loses its credential after the paint is a
  // DIFFERENT src — the frame remounts on an uncredentialed address and the
  // island goes blank in front of the reader. The timeout retry depends on the
  // same identity: it re-resolves precisely so a FRESH credentialed src arrives
  // and remounts the frame by itself. The ruling ordered three hardenings and
  // explicitly not a redesign, so what closes the exposure instead is single
  // use: the held copy is spent the moment the island paints from it, which
  // makes the copy in this state — and every other copy of the address — inert
  // rather than merely short-lived.
  // THE HELD ONE, not the newest one — see the address state above. On a cookie
  // host the two are the same `null` and this composes byte-for-byte what it
  // composed before.
  const serverIslandSrc = islandAddress.islandSrc;
  // ONE ISLAND OVER A SET THAT ADDRESSES EACH TARGET ON ITS OWN (cinatra#4129).
  // A held set with per-target addresses and no gate-wide one is the answer a
  // widget reader gets for a gate drawn as pairs: each of its grants is bound to
  // one pinned target, and no cookie authenticates a frame on a third-party
  // page. A reading that draws such a gate as ONE island — the settled reading,
  // when a decision taken on this card settles it before the settled answer
  // arrives — therefore has no address of its own. The island composes none
  // and frames nothing; it draws its loading state until an answer brings the
  // gate's own grant, which the card adopts by the rules above, and its own
  // bound turns a wait that never ends into the failed state, whose retry
  // re-resolves. Every answer without per-target addresses composes exactly
  // what it composed before.
  // A held grant that this card has framed and that no frame holds now is no
  // address either: the island awaits a fresh grant the same way.
  const islandAwaitsAddress =
    (islandAddress.islandSrcByRevision !== null && heldCredential === null) ||
    (heldCredential !== null && spent(heldCredential));
  // EACH PAIR'S OWN ADDRESS (cinatra#4129), composed from the HELD set by the
  // one host-neutral function above, for a gate whose answer names several
  // targets, says its headers are complete, and carries a transport
  // that can address each of them: per-target addresses, or none at all (the
  // reader's cookie). A gate-wide grant with no per-target addresses is drawn
  // as the ONE aggregate island on that grant (`reviewGateTargetDrawing`).
  const pairTargets =
    targetHeaders !== null &&
    reviewGateTargetDrawing({
      targetHeaders,
      targetHeadersComplete,
      islandSrcByRevision: islandAddress.islandSrcByRevision,
      gateWideCredential: heldCredential !== null,
    }) === "pairs"
      ? reviewGateTargetPairKeys(targetHeaders, targetHeadersComplete)
      : null;
  const targetIslands =
    pairTargets !== null
      ? reviewTargetIslandSrcsForPairs({
          ref: view.ref,
          frame: cardFrame,
          colorScheme: islandAddress.scheme,
          islandSrc: islandAddress.islandSrc,
          islandSrcByRevision: islandAddress.islandSrcByRevision,
          targets: pairTargets,
          spent,
        })
      : null;
  // The one aggregate island's address, or `null` when the projection module
  // refuses it (its final address is past the bound): a NAMED refusal the
  // island draws as its failed state.
  const aggregateIslandSrc = islandAwaitsAddress
    ? ""
    : reviewTargetIslandSrc(view.ref, cardFrame, serverIslandSrc, islandAddress.scheme);
  const body = renderState({
    state,
    decisionGeneration: decisionReading.generation,
    targetHeaders,
    targetIslands,
    recordedPrompt: resolved?.recordedPrompt ?? null,
    // NO PROMPT WINDOW INSIDE A CONVERSATION (cinatra#3481). The drawing
    // (`app-lifecycle-cards.html` §II): "A change request is typed into that
    // composer: Agent run & review §VI fixes typing a request as the whole
    // affordance, and inside a conversation the composer at the foot of the
    // thread is where it is typed. No prompt window is drawn inside a
    // conversation — the prompt window is the box outside the chat."
    //
    // So the window is mounted where the drawing puts it — the run detail, the
    // review page's gate region, the widget — and NOT in the thread, where the
    // card would otherwise draw a second box for the same request directly
    // above the composer that already is the request road. The run makes no
    // difference to this: a chat-hosted card that names its run still draws
    // none. The decision floor (Comment · Regenerate · Continue) is untouched
    // on every host, which is what §II fixes as "unchanged by the move into the
    // thread".
    //
    // READ AS CONTAINMENT, NOT AS A HOST (codex round, cinatra#3481). The inline
    // run panel mounts this same card under its own `run_card` declaration while
    // being drawn inside the thread, so a host test alone would have left the
    // forbidden box exactly where the ruling saw it.
    promptWindow:
      runId != null && runId !== "" && !insideConversation
        ? (canComment: boolean) => (
            <ReviewGatePromptWindow
              onGateMoved={refresh}
              canComment={canComment}
              runId={runId}
              boundCardRef={view.ref}
              // The draft is kept per GATE, which is what the reader is looking
              // at — the same gate reached from the run page and from the
              // review page is one review and one unsent request. (Inside a
              // conversation there is no window and so no draft; the thread's
              // composer keeps its own.)
              storageKey={`cinatra_review_prompt_${view.ref}`}
            />
          )
        : null,
    // §VI's "The reviewer's request and the returned revision stay in the run,
    // in order" (cinatra#2934): the decided gate keeps the exchange, read-only,
    // on the same hosts the window is offered on and on no other.
    settledExchange:
      runId != null && runId !== "" && !insideConversation ? (
        <ReviewGateSettledExchange runId={runId} boundCardRef={view.ref} />
      ) : null,
    islandSrc: aggregateIslandSrc ?? "",
    islandRefused: aggregateIslandSrc === null,
    islandCredentialed: heldCredential !== null,
    islandAwaitsAddress,
    submit: submitAndRefresh,
    onRefresh: refresh,
    dismissed,
    marksCleared,
    onToggleMark: (id) =>
      setMarkState((current) => {
        const next = { ...current.dismissed };
        // accepted ⇄ dismissed. TWO states and no third (§VIII, redrawn): a
        // suggestion arrives accepted, one press dismisses it, one press accepts
        // it again. There is no unmarked state to return to and nothing to
        // clear, so the toggle is its own inverse.
        if (next[id]) delete next[id];
        else next[id] = true;
        // The reviewer has looked since the surface changed; the notice has done
        // its job and stops competing with the marks they are making now.
        return { ...current, dismissed: next, cleared: false };
      }),
    suggestionDecisionsFor,
    targetHeadersComplete,
    tickedRows: ticks.ref === view.ref ? ticks.ticked : [],
    focusBinding,
  });
  // The SECOND absence: the reader may not read the target (or there is nothing
  // to read). No panel, no placeholder, no reason — the turn carries only prose.
  if (body === null) return null;
  const reading = reviewStateAnchor({
    host,
    insideConversation,
    state: state.state,
    targetCount: targetHeaders?.length ?? 0,
    targetDisplay: resolved?.targetDisplay ?? null,
    recordedPrompt: resolved?.recordedPrompt ?? null,
    targetKindLabel: targetHeaders?.[0]?.typeLabel ?? null,
    targetDrawnBy: targetHeaders?.[0]?.drawnBy ?? null,
  });

  // THE READING'S ANCHOR HOLDS THE WHOLE READING (cinatra#3033). The drawing
  // puts each reading's id on the element that holds the gate header, the
  // target and the decision floor together, so the grader reads them beneath
  // it. The root already carries `review-gate-card`, so the reading rides one
  // inner element that is ALWAYS drawn, in the same place, on every reading:
  // a gate that settles changes one attribute and remounts nothing, the island
  // included. It draws no box of its own (`contents`): the card's column lays
  // out exactly the children it laid out before.
  return (
    <div
      className={frame}
      data-lifecycle-card="artifact_review_gate"
      data-lifecycle-card-state={state.state}
      data-lifecycle-card-host={host}
      data-conformance-id="review-gate-card"
    >
      <div className="contents" data-conformance-id={reading ?? undefined}>
        <ReviewTickedRowsContext.Provider value={onTickedRows}>
          <IslandFramingContext.Provider value={islandFraming}>{body}</IslandFramingContext.Provider>
        </ReviewTickedRowsContext.Provider>
      </div>
    </div>
  );
}

/** The design anchors of the two review readings (cinatra#3033). */
export type ReviewStateAnchorId =
  | "run-review-step-post"
  | "run-review-step-picture"
  | "review-card-post-with-featured-image";

/**
 * THE ANCHOR OF A KIND'S CARD IN A CONVERSATION (cinatra#3092): one card per
 * artifact kind whose display is a pack's own (`app-lifecycle-cards.html`
 * §XIII.2 to §XIII.7), each named `review-card-` and the kind, as the drawing
 * names it: `review-card-cms-page` for the kind the pill reads "CMS page".
 */
export type ReviewKindAnchorId = `review-card-${string}`;

/** The longest kind word an anchor is made of; a longer label claims none. */
const REVIEW_KIND_ANCHOR_MAX = 48;

/**
 * THE KIND'S WORD AS AN ANCHOR (cinatra#3092). The card names no kind: the
 * word is the pill's own text, which the host read from the pack's declared
 * display name, lower-cased with every run of other characters as one hyphen
 * ("CMS page" is `cms-page`). A label that leaves no letter or digit, or one
 * longer than the bound, makes no anchor, so an anchor is never a guess.
 *
 * STATED LIMIT: the anchor is as good as the pack's declared name. A pack whose
 * name differs from the drawing's word draws a card with a different anchor,
 * and the grader then counts the drawing's anchor as absent, which is honest.
 */
export function reviewKindAnchor(kindLabel: string | null | undefined): ReviewKindAnchorId | null {
  if (typeof kindLabel !== "string") return null;
  // Every run of other characters is one hyphen after this replace, so at most
  // one hyphen leads and one trails: they are cut by a test and a slice, not by
  // an alternation of repeated hyphens (linear, same result).
  let word = kindLabel.normalize("NFKD").toLowerCase().replace(/[^a-z0-9]+/g, "-");
  if (word.startsWith("-")) word = word.slice(1);
  if (word.endsWith("-")) word = word.slice(0, -1);
  if (word === "" || word.length > REVIEW_KIND_ANCHOR_MAX) return null;
  return `review-card-${word}`;
}

/**
 * WHICH DRAWN READING THIS CARD IS (cinatra#3033), for the design grader.
 *
 * `app-artifact-review.html` §I.3 draws the run page's review step twice: on
 * the post, "drawn by the markdown display", and on the featured image, "the
 * picture drawn by the image display". `app-lifecycle-cards.html` §II.1 draws
 * the featured image's card in the chat thread. What tells the two apart is
 * the DISPLAY THAT DRAWS THE TARGET: one artifact per gate, drawn by the display
 * the dispatch selects for it. The card reads that display from the resolve
 * answer (`targetDisplay`), which the server decides with the same display
 * resolution the target's preview mounts. It never reads a media type or an
 * artifact type id: the media type alone does not decide the display (an
 * extension artifact's own detail renderer comes first), and core names no
 * type. On the picture the note field also opens carrying the prompt that made
 * it, so the picture needs that prompt as well; on the post it is empty.
 *
 * FAIL CLOSED. A gate that pins several targets, an answer that names no
 * display, any display other than the host's markdown or image display (a
 * pack's own renderer, a floor), a picture with no recorded prompt and a post
 * that carries one all claim NO reading: an absent anchor is honest, a wrong
 * one is not. The one exception is the kind's card inside a conversation
 * (cinatra#3092): a pack's own display that REALLY DRAWS the target there takes
 * the anchor its kind's word makes (`reviewKindAnchor`), and nowhere else. While the answer is loading, and on a settled or absent gate,
 * nothing is claimed either: the answer carries the display and the prompt only
 * for a `pending` or `restricted` gate.
 *
 * THE PLACE, NOT THE NEAREST PROP. The chat reading is any card drawn inside a
 * conversation (the inline run panel included, as for the prompt window). The
 * run page reading is a `run_card` outside one. The review page and the site
 * widget draw neither.
 */
export function reviewStateAnchor(input: {
  host: LifecycleCardHost | null;
  insideConversation: boolean;
  state: LifecycleCardState["state"];
  /** How many target headers the answer carried. */
  targetCount: number;
  /** The display that draws the one target, as the answer names it. */
  targetDisplay: LifecycleTargetDisplay | null;
  recordedPrompt: string | null;
  /** The pill's word of the one target, as its header carries it. Read only
   *  for a card in a conversation drawn by a pack's own display (cinatra#3092). */
  targetKindLabel?: string | null;
  /** The renderer the target's display names itself by, as the answer carries
   *  it beside the header (cinatra#3092). The server reads it only from a pack
   *  display it mounted from the build map and loaded, so it is the proof that
   *  a pack's own display draws the target: a generic floor, a display this
   *  build lacks or needs rebuilt, and a runtime mount all leave it empty. */
  targetDrawnBy?: string | null;
}): ReviewStateAnchorId | ReviewKindAnchorId | null {
  if (input.state !== "pending" && input.state !== "restricted") return null;
  if (input.targetCount !== 1 || input.targetDisplay === null) return null;
  const prompted = input.recordedPrompt !== null && input.recordedPrompt.trim() !== "";
  const picture = input.targetDisplay === "image" && prompted;
  const post = input.targetDisplay === "markdown" && !prompted;
  if (input.insideConversation) {
    if (picture) return "review-card-post-with-featured-image";
    // THE KIND'S CARD (cinatra#3092): the one target is drawn by a pack's own
    // display, which is what §XIII.2 to §XIII.7 draw. `other` alone does not
    // say so: the host names a generic floor, a display this build lacks and a
    // display that needs a rebuild `other` too. A pack's display that was
    // mounted and loaded names its renderer, and nothing else does, so the
    // renderer's name is the mark. The run page and the other hosts draw no
    // kind card, so they claim none.
    const packDraws =
      input.targetDisplay === "other" &&
      typeof input.targetDrawnBy === "string" &&
      input.targetDrawnBy.trim() !== "";
    return packDraws ? reviewKindAnchor(input.targetKindLabel) : null;
  }
  if (input.host !== "run_card") return null;
  if (picture) return "run-review-step-picture";
  return post ? "run-review-step-post" : null;
}

/**
 * §IV's state ladder. Returns `null` for every state that draws nothing, so the
 * caller has exactly one place where "no card DOM at all" is decided.
 */
function renderState(args: {
  state: LifecycleCardState;
  decisionGeneration: number;
  /** §IV's header(s) for the pinned target(s), or `null` when the answer
   * carried none — see `ReviewTargetHeaders`. */
  targetHeaders: LifecycleTargetHeader[] | null;
  /** Each pinned target's key and own island when the gate is drawn as
   * pairs, in `targetHeaders` order (a `null` island for a refused pair), or
   * `null` when it is not. */
  targetIslands: ReadonlyArray<ReviewTargetPair> | null;
  recordedPrompt: string | null;
  /** §VI's prompt window, bound to the run, or `null` on a host that named no
   * run and anywhere inside a conversation, where the thread's own composer is
   * the request road (cinatra#3481). Taken as a factory so the one permission
   * answer the card already read decides whether it is offered. */
  promptWindow: ((canComment: boolean) => ReactElement) | null;
  /** The run's stored exchange drawn read-only under a gate decided as changes
   * requested, or `null` where the window itself would be `null`. */
  settledExchange: ReactElement | null;
  islandSrc: string;
  /** The projection module refused the one island's address (cinatra#4129):
   *  the island draws its failed state and frames nothing. */
  islandRefused: boolean;
  islandCredentialed: boolean;
  /** The one island has no address yet: the held set addresses each pinned
   * target on its own and carries none for the gate (see the card above). */
  islandAwaitsAddress: boolean;
  submit: SubmitReviewDecisionAction;
  onRefresh: () => void;
  dismissed: Readonly<Record<string, true>>;
  marksCleared: boolean;
  onToggleMark: (id: string) => void;
  suggestionDecisionsFor: (action: ReviewFloorAction) => SuggestionDecisionPartition | null;
  /** True when `targetHeaders` name every item of the gate (cinatra#7947). */
  targetHeadersComplete: boolean;
  tickedRows: TickedRowsOfRevision[];
  focusBinding: ComposerFocusBinding;
}): ReactElement | null {
  const {
    state,
    decisionGeneration,
    targetHeaders,
    targetIslands,
    recordedPrompt,
    promptWindow,
    settledExchange,
    islandSrc,
    islandRefused,
    islandCredentialed,
    islandAwaitsAddress,
    submit,
    onRefresh,
    dismissed,
    marksCleared,
    onToggleMark,
    suggestionDecisionsFor,
    targetHeadersComplete,
    tickedRows,
    focusBinding,
  } = args;

  switch (state.state) {
    case "loading":
      return (
        <>
          <ReviewGateHeader pending />
          <ReviewGateLoading />
        </>
      );

    case "settled":
      // THE DECIDED READING KEEPS WHAT WAS REVIEWED. "A resolved gate opens
      // read-only: what was decided, and the reviewed target(s), kept for the
      // run's audit trail." So this is the pending reading with the decision
      // taken out of it and the decision itself put in its place:
      //
      //   THE TARGET STAYS, drawn by its own renderer, in the SAME island, from
      //     the SAME ref. That is what makes it the revision that was decided
      //     rather than whatever the artifact says now — the gate froze the
      //     pinned set and the island prepares that set ("You approve exactly
      //     what you saw ... a later re-materialization of the artifact can
      //     never silently change what was approved"). A decision line over an
      //     empty box records who pressed a button; it does not keep the work.
      //
      //   NO DECISION CONTROLS, ANYWHERE. No Approve, no Reject, no Comment, no
      //     rationale field, and no composer binding: there is nothing left to
      //     decide, and a control that cannot act is a control that fails on
      //     press. §II's settled schedule reading is this same shape — the form,
      //     read-only, "with no controls at all". The header loses its
      //     awaiting-your-decision pill for the same reason.
      //
      //   THE DISPOSITION READS DISTINCTLY. Approve, reject and changes-
      //     requested are three outcomes and are named as three ("Reject is not
      //     a quiet approve" — a rejection "can never be mistaken for or routed
      //     as an approval"; a change request "is neither approve nor reject").
      //     `ReviewGateSettled` draws the recorded one and its decider where one
      //     can be named — and, when the gate carried suggestions, the partition
      //     RECORDED against them, in the same chips with no live affordance.
      //
      // TWO READINGS, AND THE RESOLVER PICKS (cinatra#2855; plan §4.2).
      //
      //   WITH an outcome — the decided reading above, and NO Refresh. The
      //     button existed to resolve an ambiguity ("decided, or the run moved
      //     on?") that a named outcome has already resolved; leaving it there
      //     would offer a re-pull that can only return the same answer.
      //
      //   WITHOUT one — byte-for-byte what shipped before: the generic "This
      //     review is no longer open", its one line naming both possibilities,
      //     and the Refresh. A gate resolved before the outcome travelled, and a
      //     disposition this build cannot read, both land here, and neither is a
      //     card that may guess. Neither may present a target as decided either,
      //     when it cannot say what the decision was — so that reading draws the
      //     panel it always drew, and no island.
      return state.outcome ? (
        <>
          <ReviewGateHeader pending={false} outcome={state.outcome} />
          {/* MERGE: the settled header keeps the recorded outcome it names, and
              keeps the target header over the reviewed work: a settled gate
              names what was reviewed whether or not its read-only preview has
              painted.
              §III — the reviewed target(s), read-only, exactly as the pending
              reading drew them: the header over one island, inside ONE bordered
              panel when the gate pins one target (cinatra#3441), the renderer
              resolved from the artifact's own type. The island carries no
              decision chrome on either reading. A gate that pins several,
              settled on this card while the widget holds only its per-target
              addresses, draws this island without a frame until the settled
              answer's own grant arrives (`awaiting`). */}
          <ReviewTargetFrame
            headers={targetHeaders}
            headersComplete={targetHeadersComplete}
            islandSrc={islandSrc}
            islandCredentialed={islandCredentialed}
            refused={islandRefused}
            awaiting={islandAwaitsAddress}
            onRetryResolve={onRefresh}
          />
          {/* §VIII — the RECORDED partition, in the place it annotated: between
              the target it is about and the decision it rode on. */}
          {state.suggestions && state.suggestions.length > 0 ? (
            <SuggestionChips suggestions={state.suggestions} recorded />
          ) : null}
          {/* §XIII.1's ONE settled marker — "Continued is the only settled
              reading; there is no second status after it". It names nobody
              (§VI); the disposition rides the element as a record. */}
          <ReviewGateSettled outcome={state.outcome} />
          {/* §VI — a typed request settled this gate: the request and its reply
              stay, in order, read-only. Nothing can be typed into a decided
              gate, so no field, no send and no permission to ask for. */}
          {state.outcome === "changes_requested" ? settledExchange : null}
        </>
      ) : (
        <>
          {state.suggestions && state.suggestions.length > 0 ? (
            <SuggestionChips suggestions={state.suggestions} recorded />
          ) : null}
          <ReviewGateBlocked reason="no-longer-pending" onRefresh={onRefresh} />
        </>
      );

    case "pending":
    case "restricted": {
      // The floor's permissions are the SERVER's answer, carried through
      // unchanged. §IV's `restricted` is exactly `canDecide: false` with the
      // reason the shipped bar already renders — the card adds no judgement of
      // its own, and a reader who may comment keeps a live Comment.
      const permissions: ReviewDecisionPermissions = {
        canDecide: state.canDecide,
        canComment: state.canComment,
      };
      const suggestions = state.suggestions ?? [];
      // PAIRS ONLY OVER COMPLETE HEADERS AND A TRANSPORT THAT ADDRESSES EACH
      // TARGET (cinatra#4129): the card composed `targetIslands` exactly when
      // the projection module drew this gate as pairs. Headers that stop at
      // their bound or do not carry a pin's id exactly, and a gate-wide grant
      // with no per-target addresses, keep the gate's one aggregate island,
      // which renders every pinned target.
      const pairTargets = targetIslands !== null;
      return (
        <>
          <ReviewGateHeader pending />
          {/* §IV — the immutable target header(s): "Every target opens with a
              header that names what is under review and fixes it in place".
              Drawn HERE, by the card, so it survives every state of the island
              below it — the skeleton while the preview is still arriving and the
              recovery panel when it never did. Inert: no control, no revision
              picker, because the target is versioned and frozen.
              §III — the target(s). A gate that pins ONE target draws its header
              and the island inside ONE bordered panel (cinatra#3441) — see
              `ReviewTargetFrame`. A gate opened before one review per artifact
              can pin several: it draws that same panel once per pinned target,
              one target after another in pinned order, each header directly
              above the island that draws its own target alone (cinatra#4129,
              `PairedReviewTargets`). Each frame's transport — the reader's
              cookie or that target's own single-use credential — is read from
              the answer, never from the host. The decision below stays ONE,
              all-or-nothing across the whole gate. The two readings fill two
              sibling slots, the frame FIRST, so the frame of every other reading
              stands in the very place the settled reading draws it in and a gate
              that settles keeps its painted island. */}
          {pairTargets ? null : (
            <ReviewTargetFrame
              headers={targetHeaders}
              headersComplete={targetHeadersComplete}
              islandSrc={islandSrc}
              islandCredentialed={islandCredentialed}
              refused={islandRefused}
              awaiting={islandAwaitsAddress}
              onRetryResolve={onRefresh}
            />
          )}
          {pairTargets && targetHeaders !== null ? (
            <PairedReviewTargets
              headers={targetHeaders}
              pairs={targetIslands ?? []}
              onRetryResolve={onRefresh}
            />
          ) : null}
          {/* §VIII — the per-item chips, between the target they annotate and
              the floor that decides them. Marks are LIVE only for a reader who
              may take the terminal decision they would ride on: a reader with
              respond access alone may read the suggestions (they may read the
              target) and mark none, because a mark that could never be
              submitted is a control that fails on press. */}
          <SuggestionChips
            suggestions={suggestions}
            dismissed={dismissed}
            marksCleared={marksCleared}
            onToggleMark={state.canDecide ? onToggleMark : undefined}
          />
          {/* #2566 — the composer binding, drawn immediately above the floor it
              mirrors: typing in the chat box is the same act as typing in the
              rationale field and pressing Comment. */}
          <ComposerFocusRow binding={focusBinding} />
          {/* §II/§IV — ONE gate-level decision floor, however many targets. */}
          <ReviewDecisionBar
            key={decisionGeneration}
            permissions={permissions}
            submitAction={submit}
            recordedPrompt={recordedPrompt}
            // ITEM 4 — A LEGACY GATE THAT STILL PINS MORE THAN ONE TARGET
            // REFUSES REGENERATE, and says so before it is pressed. The sentence
            // is the surface model's, the same one the decision operation
            // refuses with.
            regenerateRefusal={(targetHeaders?.length ?? 0) > 1 ? REGENERATE_MULTI_TARGET_REASON : null}
            suggestionDecisionsFor={suggestionDecisionsFor}
            tickedRows={tickedRows}
            suggestionSummary={
              state.canDecide && suggestions.length > 0
                ? {
                    accepted: suggestions.filter((s) => !dismissed?.[s.id]).length,
                    total: suggestions.length,
                  }
                : undefined
            }
          />
          {/* §VI — the conversational prompt window, beneath the decision bar,
              which is exactly where the drawing draws it: "Beneath the decision
              bar the run detail carries a conversational prompt window … Typing
              a change request into it is how a reviewer requests changes; there
              is no dedicated 'request changes' button."

              IT IS PART OF THE GATE, NOT OF A PAGE. Drawing it here is what
              makes the sentence true on every surface the gate opens on
              OUTSIDE a conversation — the run detail, the review page and the
              widget — rather than on the one route that happened to mount it.
              Inside a conversation the thread's composer IS the request road
              and the card draws no box of its own (cinatra#3481). And
              because there is exactly one card per gate, there is exactly one
              window per gate: the review page cannot draw a second.

              OFFERED ON THE SERVER'S OWN PERMISSION ANSWER, unchanged: a reader
              who may not comment is offered no channel, which is the same rule
              the page mounted it under. */}
          {promptWindow ? promptWindow(state.canComment) : null}
        </>
      );
    }

    case "advisory":
      // Not a review state (§VII owns it). Fail closed rather than draw a card
      // that asks for a decision it has no floor for.
      return null;

    case "absent":
      return null;
  }
}

// ---------------------------------------------------------------------------
// The COMPOSER BINDING (cinatra#2566's composer-focus deliverable)
// ---------------------------------------------------------------------------

/**
 * "Where does what I type go?" — answered on the card, next to the floor.
 *
 * THE CARD NAMES THE TARGET, WHICH IS THE WHOLE POINT. #2566: "Typing in the
 * chat requests changes — and the card names WHICH item your message goes to."
 * A composer that silently forwarded a message to whichever gate happened to
 * register last would be routing a real decision-module call on a guess, so the
 * binding is drawn where the reader can see it and take it back.
 *
 * THREE STATES, AND THEY ARE THE RESOLVER'S. Bound (a typed message comments on
 * THIS review), unbound-and-ambiguous (several reviews are open, nothing routes
 * until one is chosen), unbound-and-quiet (the binding is elsewhere, or the
 * reader gave it back). None of them is invented here: each is a branch of
 * `resolveComposerTarget`, which is also what the composer itself reads, so the
 * sentence on screen and the behaviour on send cannot disagree.
 *
 * THE BINDING IS ALWAYS REFUSABLE. A single open review binds the composer with
 * no press at all (#2566), and one press gives it back — because a lone review
 * would otherwise turn every chat message into a comment, and on a single-target
 * automatic gate a comment resolves as `changes_requested`. The reader must be
 * able to say "not this" without deciding anything.
 *
 * NOTHING AT ALL WITHOUT A COMPOSER. `available` is false on every surface with
 * no composer to bind — the review page, the run-detail page — and on a gate
 * this reader may not comment on. A control that named a composer that is not
 * there, or a comment that would be refused, is a control that fails on press.
 */
export function ComposerFocusRow({ binding }: { binding: ComposerFocusBinding }): ReactElement | null {
  if (!binding.available) return null;
  return (
    <div
      data-conformance-id="review-composer-focus"
      data-composer-bound={binding.bound ? "true" : "false"}
      data-composer-ambiguous={binding.ambiguous ? "true" : "false"}
      className="flex flex-wrap items-center gap-2 rounded-control border border-line bg-surface-strong px-4 py-3"
    >
      <Button
        type="button"
        variant={binding.bound ? "secondary" : "ghost"}
        size="sm"
        // §I NAMES THE CONTROL BY THE READING IT IS DRAWN IN, and the name is
        // read by the functional-acceptance driver, so it carries the outcome as
        // well as the act. One control, two names — the same shape §VIII gives a
        // suggestion chip: bound, the press GIVES THE BINDING BACK; not bound, the
        // press TAKES IT. One name for both readings said the opposite of what
        // the press does in one of them.
        data-action={
          binding.bound ? "release-review-composer -> unbound" : "focus-review-composer -> bound"
        }
        aria-pressed={binding.bound}
        onClick={binding.toggleFocus}
      >
        <MessageSquare aria-hidden="true" className="size-3.5" />
        {binding.bound ? "Replying to this review" : "Reply from the chat box"}
      </Button>
      {binding.bound ? (
        <span
          data-conformance-id="review-composer-bound"
          className="text-xs leading-relaxed text-muted-foreground"
        >
          {
            "Your next chat message goes to Cinatra, which can use this review's own controls for you. Press again to chat normally."
          }
        </span>
      ) : binding.ambiguous ? (
        // The refusal the composer will give, said BEFORE the reader types it.
        <span
          role="status"
          data-conformance-id="review-composer-ambiguous"
          // THE STATE COLOUR, and a real token (cinatra#2853, the picture leg).
          // The drawing turns this line mustard while — and only while — more
          // than one review is waiting to be chosen. It was written
          // `text-mustard-ink`, which names nothing the theme declares, so the
          // utility was never emitted and the line inherited the body ink: the
          // one state that is supposed to look different looked identical.
          // `warning` is the status palette's own mustard (`--warning`, the same
          // hex the brand mustard carries and the one status semantics own), so
          // the state reads as a state on both palettes.
          className="text-xs leading-relaxed text-warning"
        >
          More than one review is waiting. Choose the one you want to reply to — chat messages
          are not routed until you do.
        </span>
      ) : (
        <span
          data-conformance-id="review-composer-unbound"
          className="text-xs leading-relaxed text-muted-foreground"
        >
          Chat messages are not going to this review.
        </span>
      )}
    </div>
  );
}

// ---------------------------------------------------------------------------
// §VIII — the suggestion chips
// ---------------------------------------------------------------------------

/**
 * The reviewer's DISMISSALS, and the surface they were made against.
 *
 * §VIII's marking is a two-state toggle that starts ACCEPTED, so the only thing
 * worth holding is which surfaced suggestions the reviewer has pressed away:
 * everything surfaced and not named here is accepted, and there is no third
 * state to represent.
 *
 * `identity` is the ref plus the sorted surfaced id set. It is what makes a mark
 * meaningful: a mark belongs to the exact set that offered it, so a set that
 * changes underneath the reviewer invalidates the marks rather than silently
 * narrowing the decision they would ride on, and a card reused for another gate
 * cannot apply the previous gate's marks to identically-named suggestions.
 *
 * `cleared` is one bit of TRUTH OWED TO THE READER: their dismissals were
 * dropped — the row is back to all-accepted — and they have not looked since. It
 * is never used to alter a decision, only to say so on screen before they take
 * one.
 */
type MarkState = {
  /** The gate the marks belong to, held apart from `identity` so the notice can
   * be sticky WITHIN a gate and absent on a different one. */
  ref: string;
  identity: string;
  /** The ids pressed to DISMISSED. Absence from this map is acceptance. */
  dismissed: Readonly<Record<string, true>>;
  cleared: boolean;
};

const EMPTY_MARKS: MarkState = { ref: "", identity: "", dismissed: {}, cleared: false };

/**
 * Derive the decision partition from what is on screen (§VIII, cinatra#2852).
 *
 * ACCEPTED BY DEFAULT. Every surfaced suggestion lands in exactly one side: the
 * ones the reviewer pressed away are dismissed, all the rest are accepted. That
 * is the drawn state read back out — a reviewer who touches nothing accepts what
 * they were shown, which is what the redraw says the row means.
 *
 * Iterated over the SURFACED list, so what rides the decision is exactly what is
 * on screen; the dismissals have already been re-bound to that list, so this
 * cannot quietly carry an id the reader can no longer see.
 *
 * Returns `null` only when NOTHING is surfaced. A gate with no chips submits the
 * decision it submitted before any of this existed — no partition key, hence the
 * identity-version-1 fingerprint, byte for byte.
 */
function buildPartition(
  surfaced: ReadonlyArray<LifecycleSuggestion>,
  dismissed: Readonly<Record<string, true>>,
): SuggestionDecisionPartition | null {
  if (surfaced.length === 0) return null;
  const accepted: string[] = [];
  const notTaken: string[] = [];
  for (const s of surfaced) {
    if (dismissed[s.id]) notTaken.push(s.id);
    else accepted.push(s.id);
  }
  return { accepted, dismissed: notTaken };
}

/**
 * §VIII's TWO drawn readings, plus the one HISTORY reading a settled gate can
 * still need.
 *
 * `accepted` and `dismissed` are the whole live vocabulary: the redrawn section
 * states "two states, and no third … there is no unmarked state to return to and
 * nothing to clear". Dismissed is carried by the muted ground and the dashed
 * edge ALONE — never a strike, which would pile a second marker on a pill that
 * is already marked.
 *
 * `unrecorded` is NOT a third live state and is unreachable on a pending gate.
 * It exists because a gate decided BEFORE this slice legitimately recorded a
 * mark for only the items the reviewer touched, and drawing those untouched ids
 * as either accepted or dismissed would report a choice nobody made.
 */
const CHIP_STATE = {
  accepted: {
    conformanceId: "suggestion-accepted",
    // The pill WITH its fill — accepted is where a suggestion starts, so the
    // resting Artifacts pill deepened is the accepted reading (§VIII, "Borrowed,
    // then extended").
    block: "border-solid border-warning/40 bg-warning/[0.07]",
    pill: "border-solid border-warning/60 bg-warning/25 text-warning",
    after: "border-warning/40 bg-surface-strong",
    body: "text-foreground",
    action: "dismiss-suggestion -> dismissed",
  },
  dismissed: {
    conformanceId: "suggestion-dismissed",
    // The resting pill's dashed edge over a muted ground, with the fill removed.
    // NO STRIKE-THROUGH.
    block: "border-dashed border-line-strong bg-transparent",
    pill: "border-dashed border-line-strong bg-transparent text-muted-foreground",
    after: "border-line bg-surface",
    body: "text-muted-foreground",
    action: "accept-suggestion -> accepted",
  },
  unrecorded: {
    conformanceId: "suggestion-unrecorded",
    block: "border-dashed border-line bg-transparent",
    pill: "border-dashed border-line bg-transparent text-muted-foreground",
    after: "border-line bg-surface",
    body: "text-muted-foreground",
    action: "none",
  },
} as const;

type ChipState = keyof typeof CHIP_STATE;

const CHIP_ICON: Record<ChipState, typeof Check> = {
  accepted: Check,
  dismissed: RotateCcw,
  unrecorded: MessageSquare,
};

/** What the pill's accessible name says the next press will do. */
const CHIP_PRESS_LABEL: Record<ChipState, string> = {
  accepted: "press to dismiss",
  dismissed: "press to accept",
  unrecorded: "no choice recorded",
};

/**
 * ONE suggestion, drawn as §VIII draws it: the pill and the change class on top,
 * the before/after panel beneath.
 *
 * THE PANEL IS THE POINT. A label plus a change class cannot tell a reader what
 * accepting does, so the row shows the change itself — the current content beside
 * the suggested content, text-valued, on the shared surface and line tokens.
 *
 * ABSENCE DRAWS NOTHING. A snapshot from before the pair existed, a `remove`
 * (there is no one value to show) and an `add` of the empty string all carry no
 * values, and the row is then the pill and the class alone — never an empty
 * panel, which would read as "this change is blank".
 */
function SuggestionPanel({
  suggestion,
  spec,
}: {
  suggestion: LifecycleSuggestion;
  spec: (typeof CHIP_STATE)[ChipState];
}): ReactElement | null {
  const { before, after } = suggestion;
  if (before === undefined && after === undefined) return null;
  return (
    <div
      data-conformance-id="suggestion-before-after"
      className="grid gap-2 sm:grid-cols-[minmax(0,1fr)_20px_minmax(0,1fr)] sm:items-stretch"
    >
      {before !== undefined ? (
        <div
          data-suggestion-panel="before"
          className="min-w-0 rounded-control border border-line bg-surface px-2.5 py-2"
        >
          <div className="mb-1 font-mono text-badge-2xs uppercase tracking-widest text-muted-foreground">
            Now
          </div>
          <p className={`m-0 whitespace-pre-wrap break-words text-xs leading-relaxed ${spec.body}`}>
            {before}
          </p>
        </div>
      ) : null}
      {before !== undefined && after !== undefined ? (
        <div aria-hidden="true" className="hidden place-items-center text-muted-foreground sm:grid">
          <ArrowRight className="size-3.5" />
        </div>
      ) : null}
      {after !== undefined ? (
        <div
          data-suggestion-panel="after"
          className={`min-w-0 rounded-control border px-2.5 py-2 ${spec.after}`}
        >
          <div className="mb-1 font-mono text-badge-2xs uppercase tracking-widest text-muted-foreground">
            Suggested
          </div>
          <p className={`m-0 whitespace-pre-wrap break-words text-xs leading-relaxed ${spec.body}`}>
            {after}
          </p>
        </div>
      ) : null}
    </div>
  );
}

/**
 * THE suggestion-chip row (spec §VIII, redrawn at
 * design@60b27dfbb8a2a1594e6e88333cc5c048c244e640), drawn once for every host
 * this card appears on.
 *
 * ONE CONTROL PER SUGGESTION, TWO DRAWN STATES. A suggestion arrives ACCEPTED;
 * one press dismisses it, one press accepts it again. The toggle is its own
 * inverse — there is no unmarked state to return to and nothing to clear — and
 * no second affordance exists that the drawing does not show.
 *
 * WHAT A SUGGESTION SAYS. The readable pointer into the reviewed document as the
 * label, the transform class in the mono slot the drawing gives a secondary
 * datum, and beneath them the change itself: the current content beside the
 * suggested content. The values come from the SAME disclosed projection the
 * target panel above already renders to this reader, so the row discloses
 * nothing the card did not already show — it only puts the two side by side.
 *
 * READ-ONLY IS A DIFFERENT ELEMENT, NOT A DISABLED BUTTON. A reader who may not
 * decide, and a gate that has already been decided, both get plain elements with
 * no press target at all. A disabled button would read as "you could do this,
 * later"; neither of these is that.
 */
export function SuggestionChips({
  suggestions,
  dismissed,
  marksCleared = false,
  onToggleMark,
  recorded = false,
}: {
  suggestions: ReadonlyArray<LifecycleSuggestion>;
  /** The reader's LOCAL dismissals (pending gate). Ignored when `recorded`. */
  dismissed?: Readonly<Record<string, true>>;
  /**
   * The surfaced set changed and the reader's dismissals were dropped. Drawn
   * even when there is nothing left to draw a suggestion for — a reviewer who
   * pressed something and then finds the row empty is owed the reason, not a
   * silence.
   */
  marksCleared?: boolean;
  /** Omitted ⇒ read-only: the reader may see the suggestions and mark none. */
  onToggleMark?: (id: string) => void;
  /** Draw the RECORDED partition of a gate that has already been decided. */
  recorded?: boolean;
}): ReactElement | null {
  if (suggestions.length === 0 && !marksCleared) return null;
  const interactive = !recorded && onToggleMark !== undefined;
  const stateOf = (s: LifecycleSuggestion): ChipState =>
    recorded
      ? (s.mark ?? "unrecorded")
      : dismissed?.[s.id]
        ? "dismissed"
        : "accepted";
  return (
    <div
      data-conformance-id="suggestion-chips"
      data-suggestion-chips-mode={recorded ? "recorded" : interactive ? "live" : "read-only"}
      className="flex flex-col gap-2.5 rounded-control border border-line bg-surface-strong px-4 py-3"
    >
      {/* #2042's labelling rule: a CORE lane is chrome, never an agent. The
          producer deliberately left this string to the surface that draws it. */}
      <div className="font-mono text-badge-2xs uppercase tracking-widest text-muted-foreground">
        Audit · Suggestions
      </div>
      {suggestions.map((s) => {
        const chipState = stateOf(s);
        const spec = CHIP_STATE[chipState];
        const Icon = CHIP_ICON[chipState];
        const pill = `inline-flex h-auto items-center gap-1.5 rounded-full border px-2.5 py-1 text-xs font-semibold ${spec.pill}`;
        const name = `${s.label} — ${s.message} (${chipState}${
          interactive ? `; ${CHIP_PRESS_LABEL[chipState]}` : ""
        })`;
        return (
          <div
            key={s.id}
            data-conformance-id={spec.conformanceId}
            data-suggestion-state={chipState}
            data-action={spec.action}
            className={`grid gap-2 rounded-control border px-3 py-2.5 ${spec.block}`}
          >
            <div className="flex flex-wrap items-center gap-2">
              {interactive ? (
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  className={pill}
                  title={s.message}
                  aria-pressed={chipState === "accepted"}
                  aria-label={name}
                  onClick={() => onToggleMark(s.id)}
                >
                  <Icon aria-hidden="true" className="size-3" />
                  {s.label}
                </Button>
              ) : (
                <span className={pill} title={s.message} aria-label={name}>
                  <Icon aria-hidden="true" className="size-3" />
                  {s.label}
                </span>
              )}
              <span className="font-mono text-badge-2xs uppercase tracking-widest text-muted-foreground">
                {s.op}
              </span>
            </div>
            <SuggestionPanel suggestion={s} spec={spec} />
          </div>
        );
      })}
      {marksCleared ? (
        // The surface moved under the reviewer. Said BEFORE the decision, and
        // said out loud: the alternative — deciding against a row that quietly
        // went back to all-accepted — lands a decision the reviewer did not make.
        <p
          role="status"
          data-conformance-id="suggestion-marks-cleared"
          className="text-xs leading-relaxed text-mustard-ink"
        >
          The suggestions changed while you were reviewing, so your marks were cleared. Check
          them again before you decide.
        </p>
      ) : null}
      {suggestions.length > 0 ? (
        <p className="text-xs leading-relaxed text-muted-foreground">
          {recorded
            ? "These are the per-item choices this review recorded."
            : interactive
              ? "Press a suggestion to dismiss it, press it again to accept it. Nothing is recorded until you press Continue or Regenerate below."
              : "Deciding these needs approve access on this run."}
        </p>
      ) : null}
    </div>
  );
}

/**
 * §I/§II — the gate header the review page has always drawn ("Review requested"
 * + the awaiting-your-decision pill), now owned by the card so all three hosts
 * show the same thing. Markup and tokens are the page's, unchanged.
 */
function ReviewGateHeader({
  pending,
  outcome,
}: {
  pending: boolean;
  /** The recorded outcome, for a settled gate that has one. Absent on every
   *  other reading, which keeps the request wording it always had. The title
   *  itself is `reviewGateHeaderTitle`, shared with the settled line below so
   *  the two cannot say different things about one gate (cinatra#3046). */
  outcome?: ReviewSettledOutcome | null;
}): ReactElement {
  return (
    <div className="flex flex-wrap items-center gap-2.5">
      <span className="grid size-7 flex-none place-items-center rounded-chip bg-brand-mustard/[0.16] text-mustard-ink">
        <ClipboardCheck aria-hidden="true" className="size-4" />
      </span>
      <span className="font-sans text-sm font-bold text-foreground">
        {reviewGateHeaderTitle(outcome)}
      </span>
      {pending ? (
        <span className="inline-flex items-center gap-1.5 rounded-full border border-brand-mustard/40 bg-brand-mustard/15 px-2.5 py-0.5 text-xs font-semibold text-mustard-ink">
          <span className="size-[7px] rounded-full bg-brand-mustard" aria-hidden="true" />
          Awaiting your decision
        </span>
      ) : null}
    </div>
  );
}

/**
 * The island frame: a same-origin, authenticated, DISPLAY-ONLY iframe holding
 * the server-rendered §III ladder, scrolling inside its own container, with NO
 * height control of any kind — §IV: "the review surface adds no per-type
 * controls of its own around it". The height is the one the island document
 * reports (see `ISLAND_MIN_HEIGHT` above): the frame ends where the last body
 * ends, so a card in a transcript is exactly as tall as the work it is showing
 * and never taller — which is the reason the height is not a constant and also
 * the reason it is not a control.
 *
 * cinatra#2713 — the region draws THREE states while the iframe's own document
 * loads, layered over the same clamped box so the card never resizes under the
 * reviewer: a skeleton (the shipped `ReviewGateLoading` bar motif, extended
 * into this taller box — no dedicated island mockup exists in
 * `specs/app-lifecycle-cards.html` or `app-components.html`'s Skeleton/Spinner
 * section for THIS iframe's own load window, only the generic bar-skeleton
 * language this reuses); the painted iframe once `onLoad` fires; and, past the
 * bound, a retry panel. The panel deliberately does NOT mount the shipped
 * `ReviewGateBlocked` component: that component's `ReviewBlockedReason` is a
 * closed set about the GATE's own lifecycle (no longer pending / mismatched /
 * revision not live) that `review-surface-model.ts` shares with the review
 * page server-side — none of its three reasons is true here (the gate is
 * exactly as open as it was; only the PREVIEW failed to arrive), and drawing
 * one anyway would tell the reviewer something false. What IS reused,
 * verbatim, is that component's established VISUAL shape — the destructive
 * icon circle, the title/body pairing, the `link` retry button — so the card
 * still has exactly one "this didn't work" drawing language, just not the
 * gate-scoped component whose props don't fit.
 *
 * Applies identically on every host this card mounts on: nothing here reads
 * `host`, so the chat thread, the run card, the page gate region and the site
 * widget all get the same three states from the one code path.
 */
function ReviewTargetIsland({
  src,
  credentialed,
  refused = false,
  awaiting = false,
  onRetryResolve,
  inPanel = false,
  onSettledEmpty,
  onLoadState,
  headers,
  headersComplete,
}: {
  /** The headers over this island: whose record addresses it may open (cinatra#3092). */
  headers: readonly LifecycleTargetHeader[] | null;
  /** True when `headers` name every item this frame draws (cinatra#7947). */
  headersComplete: boolean;
  src: string;
  /** True when this `src` carries a server-minted, expiring credential. */
  credentialed: boolean;
  /** True for a pair whose own address is missing, failed or bound to another
   * target (cinatra#4129): the island draws its failed state at once and mounts
   * no frame, and its retry re-resolves for fresh addresses. */
  refused?: boolean;
  /** True while the island has no address it may frame (cinatra#4129): it
   * draws its loading state and mounts no frame, its bound turns that into the
   * failed state, and its retry re-resolves for the address. */
  awaiting?: boolean;
  /** Re-resolve the card, so a retry gets a FRESH island URL (cinatra#2754). */
  onRetryResolve: () => void;
  /** Drawn inside the target's one panel (cinatra#3441), whose border is the
   *  frame: the island then draws no border and no rounding of its own. */
  inPanel?: boolean;
  /** See `ReviewTargetFrame`: the host draws the island's empty document as
   *  an empty panel, and is told when the island settles that way. */
  onSettledEmpty?: (empty: boolean) => void;
  /** Told the island's reading each time it changes (the publish card's Allow waits for it, cinatra#5203). */
  onLoadState?: (state: "loading" | "loaded" | "timed-out" | "empty") => void;
}): ReactElement {
  // One state bag KEYED BY `src`, reset IN-RENDER rather than in an effect —
  // the same shape `useLifecycleCardState` uses above for the identical
  // reason: an effect-based reset would leave one committed frame in which
  // the PREVIOUS target's loaded/timed-out verdict paints under the new src.
  // KEYED BY THE TARGET, NOT BY THE PALETTE. `islandTargetIdentity` drops the
  // scheme parameter, so repainting the surface navigates the frame that is
  // already up instead of resetting this bag and blanking the work — and, since
  // cinatra#3334, without throwing away the protocol state the frame that is
  // already up has reported.
  const identity = islandTargetIdentity(src);
  // THE FRAME INSTANCE. A credential the card has framed is held by the one
  // mounted island whose frame framed it, named by this token, never by a
  // position or a target. An island mounted in its place, in the same commit
  // or later, reads the credential as framed by another island and frames
  // nothing: it waits, as an island without an address does, until the card
  // reads the credential as spent (its holder unmounted) or brings a fresh one.
  const [frameInstance] = useState<object>(() => ({}));
  const islandFraming = useContext(IslandFramingContext);
  const frameCredential =
    credentialed && !refused && !awaiting ? reviewIslandComposedCredential(src) : null;
  const heldByAnotherIsland =
    frameCredential !== null &&
    islandFraming !== null &&
    islandFraming.framings.framed.has(frameCredential) &&
    islandFraming.framings.holders.get(frameCredential) !== frameInstance;
  const waits = awaiting || heldByAnotherIsland;
  const [load, setLoad] = useState({
    identity,
    attempt: 0,
    loaded: false,
    timedOut: false,
    /** Has the island answered at all yet (`island-ready`)? */
    ready: false,
    /** Has this attempt's lazy frame come into view yet? */
    seen: false,
    /** How many panels it has reported since — the idle bound's restart count. */
    progress: 0,
    /** The frame served the island's one empty document, on a host that draws
     *  that reading as an empty panel (`onSettledEmpty`). */
    empty: false,
  });
  if (load.identity !== identity) {
    setLoad({ identity, attempt: 0, loaded: false, timedOut: false, ready: false, seen: false, progress: 0, empty: false });
  }

  const frameRef = useRef<HTMLIFrameElement | null>(null);
  const protocolClock = useRef({ navigation: 0, progress: 0 });
  // The callback runs when React assigns this mounted frame and its src,
  // including a lazy frame. An effect may run later; it must not grant another
  // twelve seconds after navigation has already begun. A lazy frame moves this
  // start to the moment it comes into view (below).
  const attachFrame = useCallback((node: HTMLIFrameElement | null) => {
    frameRef.current = node;
    if (node) protocolClock.current.navigation = Date.now();
  }, []);

  /**
   * THE ISLAND'S ORIGIN — the only origin whose messages this card reads. On a
   * first-party page it is this document's own; inside the widget the card is
   * on a third-party CMS page and the island is still Cinatra's, so it is
   * resolved from the address the frame was actually pointed at rather than
   * assumed to be either one.
   */
  const islandOrigin = useMemo(() => {
    if (typeof window === "undefined") return null;
    try {
      return new URL(src, window.location.href).origin;
    } catch {
      return null;
    }
  }, [src]);

  // THE ISLAND'S OWN PROGRESS (cinatra#3334). Three checks, all of them
  // required, before a message may touch a bound: it came from the ISLAND'S
  // ORIGIN, it came from the FRAME THIS CARD IS SHOWING (never a sibling frame
  // on the same origin), and it names THIS ATTEMPT (a frame the card has
  // already replaced cannot hold the live one open). The payload itself is
  // data-free, so accepting one grants nothing but the timer it restarts.
  useEffect(() => {
    const onMessage = (event: MessageEvent) => {
      if (islandOrigin === null || event.origin !== islandOrigin) return;
      const frame = frameRef.current;
      if (!frame || event.source !== frame.contentWindow) return;
      const progress = readIslandProgress(event.data);
      if (!progress || progress.attempt !== load.attempt) return;
      setLoad((current) => {
        if (current.loaded || current.attempt !== progress.attempt) return current;
        if (progress.type === "island-ready") {
          if (current.ready) return current;
          protocolClock.current.progress = Date.now();
          return { ...current, ready: true };
        }
        // Only island-ready cancels the initial-response bound. An unsolicited
        // panel message before that cannot manufacture a ready document.
        if (!current.ready) return current;
        protocolClock.current.progress = Date.now();
        return { ...current, progress: current.progress + 1 };
      });
    };
    window.addEventListener("message", onMessage);
    return () => window.removeEventListener("message", onMessage);
  }, [islandOrigin, load.attempt]);

  // A LAZY FRAME NOT YET IN VIEW has no running bound: the browser may not have
  // requested it. The first intersection of an attempt starts its clock, once;
  // leaving the view and coming back does not start it again. A frame that
  // answers before that (`island-ready` or `load`) needs no start.
  const unseen =
    !credentialed && !refused && !waits && !load.seen && !load.ready && !load.loaded;
  useEffect(() => {
    const frame = frameRef.current;
    if (!unseen || !frame || typeof IntersectionObserver === "undefined") return;
    const observer = new IntersectionObserver((entries) => {
      if (!entries.some((entry) => entry.isIntersecting)) return;
      observer.disconnect();
      protocolClock.current.navigation = Date.now();
      setLoad((current) => ({ ...current, seen: true }));
    });
    observer.observe(frame);
    return () => observer.disconnect();
  }, [unseen, load.identity, load.attempt]);

  // THE TWO BOUNDS, as one restarting timer (cinatra#3334). Before
  // `island-ready` it is the INITIAL-RESPONSE bound, running from the moment
  // the card pointed the frame at the island, or for a lazy frame from the
  // moment it came into view. `island-ready` cancels it and starts the
  // IDLE-PROGRESS bound in its place, and every `panel-mounted` restarts that
  // one. The plate is painted ONLY when a bound expires, and the frame's own
  // `load` still cancels whichever is running and heals the plate. An island
  // that awaits its address has no frame to start the clock, so its bound runs
  // from the moment it began to wait, and again from each retry.
  const bound = load.ready ? ISLAND_IDLE_PROGRESS_TIMEOUT_MS : ISLAND_LOAD_TIMEOUT_MS;
  useEffect(() => {
    if (load.loaded || refused) return;
    if (unseen && typeof IntersectionObserver !== "undefined") return;
    const started = waits
      ? Date.now()
      : load.ready
        ? protocolClock.current.progress
        : protocolClock.current.navigation;
    const remaining = Math.max(0, bound - (Date.now() - started));
    const timer = setTimeout(() => {
      setLoad((current) =>
        current.loaded || current.timedOut ? current : { ...current, timedOut: true },
      );
    }, remaining);
    return () => clearTimeout(timer);
  }, [load.identity, load.attempt, load.loaded, load.ready, load.progress, bound, refused, waits, unseen]);

  // THE HEIGHT THE ISLAND REPORTED, KEYED BY THE TARGET — the same identity the
  // load bag is keyed on, and for the same reason: a palette repaint is the SAME
  // document navigating, so the height it already reported still describes the
  // work on screen and must survive the repaint. A genuinely new target starts
  // from the floor again and reports its own.
  const [measured, setMeasured] = useState<{ identity: string; height: number | null; fits: boolean }>({
    identity,
    height: null,
    fits: false,
  });
  if (measured.identity !== identity) {
    setMeasured({ identity, height: null, fits: false });
  }

  const palette = useLifecycleCardColorScheme();
  const previousPalette = useRef(palette);
  const announcePalette = useCallback(() => {
    const current = frameRef.current;
    if (!current?.contentWindow || palette === null) return;
    // Kept beside the sender, like the height message above; the DOM tests pin
    // this fixed shape to the island listener. No selector or grant crosses.
    current.contentWindow.postMessage(
      { type: "cinatra.review-island.palette", scheme: palette },
      new URL(current.src).origin,
    );
  }, [palette]);
  useEffect(() => {
    if (previousPalette.current === palette) return;
    previousPalette.current = palette;
    announcePalette();
  }, [palette, announcePalette]);

  useEffect(() => {
    const onMessage = (event: MessageEvent) => {
      // ONLY THIS FRAME'S OWN DOCUMENT. The island is same-origin, so the origin
      // check is exact; the source check is what stops any other document on the
      // page — or the page itself — from naming this frame's height.
      if (event.origin !== window.location.origin) return;
      const current = frameRef.current;
      if (!current || !current.contentWindow || event.source !== current.contentWindow) return;
      const reported = islandReportedHeight(event.data);
      if (reported === null) return;
      const fits = islandFrameDrawsThePdfFloor(current);
      setMeasured((held) =>
        held.identity === identity && held.height === reported && held.fits === fits
          ? held
          : { identity, height: reported, fits },
      );
    };
    window.addEventListener("message", onMessage);
    return () => window.removeEventListener("message", onMessage);
  }, [identity]);

  // THE OPEN-IN-THE-CMS ROAD (cinatra#3092): the frame names an item, this card
  // opens the address the server gave for it. The sandbox stays as it is.
  useIslandOpenRecordRoad(frameRef, headers);
  // The ticked rows of a list, kept by the review this island stands in (cinatra#7947).
  useIslandTickedRowsRoad(frameRef, headers, headersComplete);

  const state: IslandLoadState = refused
    ? "timed-out"
    : load.loaded
      ? load.empty
        ? "empty"
        : "loaded"
      : load.timedOut
        ? "timed-out"
        : "loading";
  // A document that draws the pdf floor is exactly as tall as it reports: the
  // floor is a short block that ends the panel, and the box below it would be a
  // blank plate. Every other document keeps the floor height beneath it.
  const height =
    measured.fits && measured.height !== null
      ? measured.height
      : Math.max(ISLAND_MIN_HEIGHT, measured.height ?? ISLAND_MIN_HEIGHT);
  // The host learns ONE bit: the island stands settled empty, or it does not.
  // The empty document is the same element for every denial and every absence,
  // so this tells the host nothing about why.
  const settledEmpty = state === "empty";
  useEffect(() => {
    onSettledEmpty?.(settledEmpty);
  }, [onSettledEmpty, settledEmpty]);
  // A refused island and one that awaits its address mount no frame at all.
  const framed = !refused && !waits;
  // A frame that mounts on a credential records it in its card's framings under
  // this island's instance token, and releases it when the island unmounts or
  // moves to another address.
  const recordFrame = islandFraming?.record ?? null;
  const recordedCredential = framed ? frameCredential : null;
  useLayoutEffect(() => {
    if (recordFrame === null || recordedCredential === null) return;
    return recordFrame(recordedCredential, frameInstance);
  }, [recordFrame, recordedCredential, frameInstance]);

  // THE ISLAND'S SINGLE-USE GRANT IN EVERY FRAME OFF A COOKIE SESSION. On a
  // first-party host the island document is authenticated by the page's own
  // session, which is the reader's. On every other host (the site widget,
  // whose reader is proven by a broker token, never by a cookie) the
  // server-minted credential is the only proof of the reader the island
  // receives, so an address without one is not framed at all. The region keeps
  // its place in the host's palette and draws nothing: no target content and
  // no explanation. An answer that brings a credential frames the island from
  // the card's held address, and an answer that brings none never moves a
  // frame that already holds one (the held address above). Inside the
  // one-target panel the region, like the island, draws no frame of its own.
  // A refused target and one that awaits its address are not this region:
  // neither mounts a frame, and each keeps its own state below, the failed
  // state with its retry or the loading state.
  // Read after every hook of this component, so the hook order is the same
  // on every render.
  const cookieSession = useCookieSessionSurface();
  // What is DRAWN is what the host is told: an address with no credential off a cookie session draws the empty region.
  const unframed = !credentialed && !cookieSession && !refused && !awaiting;
  const drawnState: IslandLoadState = unframed ? "empty" : state;
  useEffect(() => {
    onLoadState?.(drawnState);
  }, [onLoadState, drawnState]);
  if (unframed) {
    return (
      <div
        data-conformance-id="review-target-island"
        data-island-load-state="empty"
        className={
          inPanel
            ? "relative overflow-hidden bg-surface-strong"
            : "relative overflow-hidden rounded-control border border-line bg-surface-strong"
        }
        style={{ height: ISLAND_MIN_HEIGHT }}
      />
    );
  }

  return (
    <div
      data-conformance-id="review-target-island"
      data-island-load-state={state}
      className={
        inPanel
          ? "relative overflow-hidden bg-surface-strong"
          : "relative overflow-hidden rounded-control border border-line bg-surface-strong"
      }
      // An island settled empty keeps the panel's frame and draws nothing in it.
      // The frame stays mounted underneath, so the same row is never loaded twice.
      style={settledEmpty ? { height: ISLAND_EMPTY_HEIGHT } : undefined}
    >
      {!framed ? null : (
        <iframe
          // Keyed by src+attempt so a retry (or a genuinely new target) forces a
          // real remount — a re-render alone would leave the SAME iframe element
          // sitting on whatever connection already stalled or failed.
          key={reviewIslandFrameKey(load.identity, load.attempt)}
          ref={attachFrame}
          src={src}
          // THE ATTEMPT STAMP (cinatra#3334). A frame's `name` is readable as
          // `window.name` inside the document it holds, so the island can name
          // this attempt back to the card without anything being added to the
          // island's ADDRESS — which stays the ref and, where there is one, the
          // server's credential, and nothing else.
          name={reviewIslandFrameName(load.attempt)}
          title="Review target"
          // NOT an isolation boundary — see the module header. These tokens
          // withhold top-navigation, form submission and popups from a document
          // that needs none of them, and grant the downloads its links offer;
          // the authorization is the island's own.
          sandbox="allow-scripts allow-same-origin allow-downloads"
          referrerPolicy="same-origin"
          // A CREDENTIALED src is a perishable bearer: it is minted by the resolve
          // this render came from and dies shortly after, so it cannot wait for a
          // scroll — a lazily-fetched frame below the fold would present an
          // expired credential and paint the refusal. A cookie-authenticated src
          // has no such clock and keeps `lazy`, which is what lets a thread mount
          // several of these off screen without fetching them all.
          loading={credentialed ? "eager" : "lazy"}
          className={`w-full border-0 bg-surface-strong transition-opacity duration-200 ${
            load.loaded && !load.empty ? "opacity-100" : "pointer-events-none opacity-0"
          }`}
          style={{ height }}
          onLoad={(event) => {
            announcePalette();
            // READ THE FRAME NOW, inside the handler (cinatra#4188). React sets
            // `event.currentTarget` only while it dispatches the event and nulls
            // it afterwards, but a state updater runs whenever React next
            // renders this island. When another update is already queued here
            // (for example the height the island reported just before), that
            // render comes after the dispatch, and a read inside the updater got
            // `null`: the denial was then taken for a drawn target.
            const servedTheDenial = islandFrameServedTheDenial(event.currentTarget);
            const emptyIsSettled = onSettledEmpty !== undefined;
            setLoad((current) =>
              current.identity === identity
                ? // LOADED IS NOT THE SAME AS DREW (cinatra#2853, the picture
                  // leg). Every denial this island serves is an EMPTY painted
                  // rectangle — that is the shape §IV requires, so that a reader
                  // who may not see the item is indistinguishable from one looking
                  // at an item that is not there. But `onLoad` fires for that
                  // document exactly as it does for a drawn target, so the
                  // skeleton came down and the reader was left looking at a flat
                  // panel: no content, no skeleton and no reason. Plan (A) §4.1:
                  // the card "always shows you something; it is never blank".
                  //
                  // ONLY THE DENIAL TURNS IT, and nothing else: a document this
                  // card cannot read is left exactly where it always was, so the
                  // one thing that changes is the one case that produced a blank
                  // panel. A preview that is not there is drawn as a preview that
                  // is not there, which is a state that HAS a drawing.
                  //
                  // A HOST WHOSE DRAWING HAS AN EMPTY READING (`onSettledEmpty`,
                  // the publish card's items row, cinatra#4738) draws that same
                  // document as its empty panel: it is settled, not failed, and
                  // it has nothing to retry. A frame that never answers still
                  // reaches the failed state through the bound above.
                  servedTheDenial
                  ? emptyIsSettled
                    ? { ...current, loaded: true, timedOut: false, empty: true }
                    : { ...current, loaded: false, timedOut: true, empty: false }
                  : { ...current, loaded: true, empty: false }
                : current,
            );
          }}
        />
      )}
      {/* Overlays the iframe's own box exactly (same height) — never the
          footer below, so neither state changes the card's footprint. The
          iframe stays mounted underneath while timed out: a late `onLoad`
          self-heals the display instead of leaving a reviewer stuck on a
          retry panel for content that did, eventually, arrive. */}
      {state !== "loaded" && state !== "empty" ? (
        // An island with no frame has nothing to overlay, so its panel holds the box.
        <div className={framed ? "absolute inset-x-0 top-0" : undefined} style={{ height }}>
          {state === "loading" ? (
            <IslandLoadingSkeleton />
          ) : (
            <IslandLoadTimedOut
              onRetry={() => {
                // A RETRY RE-RESOLVES FIRST (cinatra#2754). A credentialed src
                // that failed has very likely expired, and remounting the frame
                // on the same URL would present the same dead credential; the
                // re-resolve mints a fresh one and the new `src` remounts the
                // frame by itself. The attempt bump stays for the cookie arm,
                // where the URL does not change and the remount is the retry.
                onRetryResolve();
                setLoad((current) => ({
                  ...current,
                  attempt: current.attempt + 1,
                  loaded: false,
                  timedOut: false,
                  // A fresh frame is a fresh protocol: the new attempt has not
                  // answered yet, and the old one's messages no longer name it.
                  ready: false,
                  seen: false,
                  progress: 0,
                  empty: false,
                }));
              }}
            />
          )}
        </div>
      ) : null}
    </div>
  );
}

/**
 * The island's loading skeleton (cinatra#2713). Extends the SHIPPED
 * `ReviewGateLoading` bar language (review-gate-states.tsx) — `bg-surface-muted`
 * bars in the same card tokens — into the island's taller box, with a minimal
 * `animate-pulse`: no dedicated island mockup exists to draw from (checked
 * `specs/app-components.html`'s Skeleton/Spinner section and
 * `specs/app-lifecycle-cards.html`'s own card drawings), so this reuses the
 * one bar-skeleton language the card family already ships rather than
 * inventing a second one.
 */
/**
 * Did the frame's own document serve the island's DENIAL — the empty painted
 * rectangle every refusal draws?
 *
 * The frame is same-origin by construction (the island is this app's own route,
 * and the sandbox carries `allow-same-origin`), so the card can ask. It asks one
 * question, about one marker: no reading of content, no traversal, no message
 * channel, and nothing that could tell one refusal from another — the denial is
 * ONE element for every reason there could be, and this reads only that it is
 * the denial.
 *
 * FAILS TOWARDS THE SHIPPED BEHAVIOUR. Anything this cannot read — a
 * cross-origin document, a document that has not parsed yet, an accessor that
 * throws — answers `false` and leaves the card exactly where it has always
 * been. Only a document that positively SAYS it is the denial changes anything,
 * so the one case that changes is the one that drew a flat empty panel.
 */
export function islandFrameServedTheDenial(frame: HTMLIFrameElement | null): boolean {
  try {
    const doc = frame?.contentDocument;
    if (!doc) return false;
    // Single-quoted: this READS the island's marker; it renders no anchor of this card.
    return doc.querySelector(`[data-conformance-id='${REVIEW_ISLAND_EMPTY_MARKER}']`) !== null;
  } catch {
    return false;
  }
}

/**
 * Does the frame's own document draw the shared pdf shell's DOWNLOAD FLOOR?
 *
 * The review island never runs the browser's PDF viewer (its frame is
 * sandboxed), so a pdf target there is always the floor: a sentence and a
 * download, a short block that ends the panel (specs/app-artifact-review.html
 * §XI preamble: "only an embedded viewer takes its height from the surface",
 * and "never a blank plate"). Such a document is sized to exactly the height it
 * reports instead of the frame's floor height.
 *
 * The same one-marker question as the denial reading above, and the same
 * failure direction: anything unreadable answers `false` and keeps the frame's
 * floor height.
 */
function islandFrameDrawsThePdfFloor(frame: HTMLIFrameElement | null): boolean {
  try {
    const doc = frame?.contentDocument;
    if (!doc) return false;
    // Single-quoted: this READS the shell's marker; it renders no anchor of this card.
    return doc.querySelector("[data-artifact-renderer='pdf-shell'][data-floor]") !== null;
  } catch {
    return false;
  }
}

/** The marker the island's DENIAL carries. The server half of this literal lives
 *  on the island route, and the two are pinned to each other by this card's own
 *  suite. */
export const REVIEW_ISLAND_EMPTY_MARKER = "review-target-island-empty";

function IslandLoadingSkeleton(): ReactElement {
  return (
    <div
      aria-busy="true"
      data-conformance-id="review-target-island-skeleton"
      className="h-full animate-pulse space-y-4 p-4"
    >
      <div className="space-y-1.5 border-b border-line pb-3">
        <div className="h-2.5 w-1/3 rounded bg-surface-muted" />
        <div className="h-1.5 w-1/4 rounded bg-surface-muted" />
      </div>
      <div className="space-y-2">
        <div className="h-1.5 w-11/12 rounded bg-surface-muted" />
        <div className="h-1.5 w-4/5 rounded bg-surface-muted" />
        <div className="h-1.5 w-full rounded bg-surface-muted" />
        <div className="h-1.5 w-2/3 rounded bg-surface-muted" />
        <div className="h-1.5 w-3/4 rounded bg-surface-muted" />
      </div>
    </div>
  );
}

/**
 * The island's past-the-bound presentation (cinatra#2713) — reuses
 * `ReviewGateBlocked`'s exact visual shape (icon circle, title/body, `link`
 * retry) rather than the component itself; see the doc above
 * `ReviewTargetIsland` for why the reason enum does not fit. The decision
 * floor below is untouched and still live — a preview that did not load is
 * never drawn as a reason the reviewer cannot decide.
 */
function IslandLoadTimedOut({ onRetry }: { onRetry: () => void }): ReactElement {
  return (
    <div
      data-conformance-id="review-target-island-timeout"
      className="grid h-full place-items-center px-4 text-center"
    >
      <div>
        <div className="mx-auto mb-2.5 grid size-9 place-items-center rounded-lg bg-destructive/10 text-destructive">
          <CircleX aria-hidden="true" className="size-[18px]" />
        </div>
        <p className="font-sans text-sm font-semibold text-foreground">The preview did not load</p>
        <p className="mx-auto mt-1 max-w-[46ch] text-xs text-muted-foreground">
          This does not block your decision below — try again, or continue without it.
        </p>
        <Button
          type="button"
          variant="link"
          size="sm"
          className="mt-1"
          data-action="retry-review-target-island -> reload"
          onClick={onRetry}
        >
          Try again
        </Button>
      </div>
    </div>
  );
}


// ---------------------------------------------------------------------------
// THE REVIEWED TARGET'S HEADER, DRAWN BY THE CARD (cinatra#3141 item 7).
//
// §IV of the ratified review drawing: "Every target opens with a header that
// names what is under review and fixes it in place: the artifact's display
// title over a mono meta line carrying its type, the pinned representation
// revision (shown as a mono revision id with a pinned marker), and the
// read-only row facts the host authorized — owner level / visibility, MIME, and
// updated time. The header is inert: it exposes no edit control and no revision
// picker, because the target is versioned and frozen."
//
// WHY IT MOVED OUT OF THE ISLAND. The header used to be server-rendered inside
// the island document — the same document the representation renders in — and
// the card frames that document in an iframe it cannot see into. So the header
// existed only in the island's LOADED state: while the frame was still fetching
// the card drew a bar skeleton, and past the island's bounded wait it drew the
// preview-recovery panel, and NEITHER carried a title, a type or a revision. A
// pending gate on the run page drew with no header at all, which is what the
// graded proof frames showed (heading elements 0, revision pin none).
//
// Drawing it HERE fixes that by construction rather than by timing: the card is
// drawn in every island state, so the header is too. What the island keeps is
// the part that genuinely needs the server — the representation itself.
//
// ONE HEADER PER PINNED TARGET, and the card is the only place one can come
// from now, so a loaded island cannot stack a second header under the first.
//
// IT IS INERT, AND IT HAS NOTHING TO DECIDE. No control, no link, no revision
// picker — exactly the drawing's sentence. It reads values the resolve answer
// composed for this reader and words none of them itself.
// ---------------------------------------------------------------------------

/**
 * The header for ONE target. Drawn above the island, inside the gate's frame.
 *
 * `inPanel` (cinatra#3441): drawn as the first child of the target's one panel
 * (`ReviewTargetFrame`), whose border is the frame — the header then draws only
 * the rule that separates it from the work beneath it, as §IV's markup does.
 */
export function ReviewTargetHeader({
  header,
  inPanel = false,
}: {
  header: LifecycleTargetHeader;
  inPanel?: boolean;
}): ReactElement {
  const revision = reviewTargetRevisionMarker(header.revisionId);
  return (
    <div
      data-conformance-id="review-target-header"
      className={
        inPanel
          ? "border-b border-line px-4 py-3"
          : "rounded-control border border-line bg-surface-strong px-4 py-3"
      }
    >
      <div className="flex flex-wrap items-center gap-2">
        <span className="font-sans text-sm font-bold text-foreground">{header.title}</span>
        <span
          data-review-target-type={header.typeLabel}
          className="inline-flex items-center rounded-full border border-info/30 bg-info/10 px-2 py-0.5 text-xs font-semibold text-info"
        >
          {header.typeLabel}
        </span>
      </div>
      <p className="mt-1 font-mono text-badge-xs tracking-tight text-muted-foreground">
        {header.objectType ? <span>{header.objectType} · </span> : null}
        {/* THE RENDERER, where the display names itself (cinatra#3092,
            lifecycle-cards §XIII.7): right after the type, as the artifact's
            own page draws it. A pack's text, drawn as text, and a long name
            breaks inside the line rather than widening the card. */}
        {header.drawnBy ? (
          <span data-review-target-drawn-by={header.drawnBy} className="break-words">
            drawn by {header.drawnBy} ·{" "}
          </span>
        ) : null}
        <span data-review-target-revision={revision.full} title={revision.full}>
          revision {revision.short}
        </span>
        {/* The one fact the drawing highlights on an otherwise muted line. */}
        <span className="text-mustard-ink"> · pinned</span>
        {header.facts.length > 0 ? <>{` · ${header.facts.join(" · ")}`}</> : null}
      </p>
    </div>
  );
}

/**
 * Every pinned target's header, in gate order — the reading the card draws
 * above the one island that renders all of them. An answer that carried no
 * headers draws NOTHING: a header the card cannot source is a header it would
 * have to invent, and naming the wrong artifact over a review is worse than
 * naming none.
 */
export function ReviewTargetHeaders({
  headers,
}: {
  headers: readonly LifecycleTargetHeader[] | null;
}): ReactElement | null {
  if (!headers || headers.length === 0) return null;
  // Keyed by POSITION as well as by target (cinatra#4129): two pins of
  // different artifacts may share one revision id and one object type, and
  // that answer is drawn here, as the one aggregate island's headers. A key of
  // the revision and the type alone would give both the same identity.
  return (
    <>
      {headers.map((header, index) => (
        <ReviewTargetHeader
          key={reviewTargetHeaderKey(index, header)}
          header={header}
        />
      ))}
    </>
  );
}

/**
 * ONE BORDERED PANEL PER TARGET (cinatra#3441).
 *
 * §IV of the ratified review drawing (`specs/app-artifact-review.html`) draws a
 * target as ONE container: "Every target opens with a header that names what is
 * under review … Beneath the header sits the representation slot", in markup
 * that is one bordered, rounded box whose first child is the header (carrying
 * the rule that separates it from the work) and whose second is the slot.
 *
 * The card drew the header as its own bordered card and the island as a second
 * bordered card beneath it, and the island's document drew a third border round
 * the representation inside that — measured on a real run as concentric boxes.
 * A gate that pins ONE target (every gate minted under one review per artifact)
 * now draws its header and the island inside ONE border, and neither half draws
 * a frame of its own; the island's document draws no panel frame for a
 * document that draws one target (`framed` on the review route's
 * `ReviewTargetPanel`).
 *
 * THE HEADER STAYS THE CARD'S (#3141 item 7): it is the island's sibling inside
 * the panel, never inside the frame that can fail, so it survives the skeleton
 * and the recovery panel exactly as before.
 *
 * A pending gate opened before one review per artifact that still pins several
 * targets draws THIS panel once per target (cinatra#4129, `PairedReviewTargets`):
 * `pair` names the pinned revision the panel draws, and `refused` marks a pair
 * whose own address is missing, failed or bound to another target. Every other
 * reading is drawn as before. An answer that carried no header draws the island
 * alone in its own frame (a header the card cannot source is one it would have
 * to invent), and the settled reading of a gate that pins several keeps its
 * headers over its one framed island. `awaiting` marks an island that has no
 * address it may frame yet (a gate that pins several, settled on the card while
 * the widget holds only its per-target addresses): it draws its loading state
 * with no frame until the settled answer's own grant arrives.
 *
 * ONE ELEMENT HOLDS THE ISLAND ON EVERY READING. The island is a live frame: its
 * load state, its bound, the height its document reported, the focus inside it
 * and, on the widget, an address that is spent the moment it paints. A later
 * answer for the SAME gate may carry another number of headers (a header read
 * that failed answers none), so a panel drawn round the one-header reading
 * alone would move the island to another parent whenever a refresh moved the
 * count across one, and React would mount the island, and its document, again.
 * So the same element always stands round the header slot and the island, in
 * the same place, and only its classes change: the one panel for an answer that
 * carried exactly one header, and for every other answer a box that draws
 * nothing (`contents`), so the header(s) and the island sit in the card's own
 * column exactly as before.
 */
export function ReviewTargetFrame({
  headers,
  headersComplete = false,
  islandSrc,
  islandCredentialed,
  onRetryResolve,
  refused = false,
  awaiting = false,
  paired = false,
  onSettledEmpty,
  onLoadState,
}: {
  headers: readonly LifecycleTargetHeader[] | null;
  /** True when `headers` name every item the island draws: a gate can pin more
   *  items than an answer has headers for (cinatra#7947). */
  headersComplete?: boolean;
  islandSrc: string;
  islandCredentialed: boolean;
  onRetryResolve: () => void;
  /** Given by a host whose drawing has an EMPTY reading (the publish card's
   *  items row, cinatra#4738): the island's one empty document is then drawn
   *  as the panel's frame with nothing in it, and this is told whether the
   *  island currently stands settled empty. Absent (the review gate), that
   *  document stays a preview that did not arrive, as it always was. */
  onSettledEmpty?: (empty: boolean) => void;
  /** Told the island's reading as it changes (loading, loaded, timed-out, empty). */
  onLoadState?: (state: "loading" | "loaded" | "timed-out" | "empty") => void;
  /** This pair's own address is missing, failed or bound to another target
   *  (cinatra#4129): its island draws the failed state and frames nothing. */
  refused?: boolean;
  /** The island has no address it may frame yet (cinatra#4129): it draws its
   *  loading state and frames nothing until an answer brings one. */
  awaiting?: boolean;
  /** This panel is one pair of a gate drawn as pairs. The marker names no
   *  target: the pair's header names it. */
  paired?: boolean;
}): ReactElement {
  const only = headers && headers.length === 1 ? headers[0] : null;
  // NO CONFORMANCE ID OF ITS OWN: the review surfaces render only the drawing's
  // closed anchor set (`review-surface-conformance`), and the drawing's
  // `review-target` anchor stays where the island's document draws it. The frame
  // is marked for its own suites by a plain data attribute, on the one-header
  // reading only.
  //
  // THE SAME ELEMENT IN THE SAME PLACE (see above): its first child is the header
  // slot and its second is ALWAYS the island, so a change in the header count
  // draws the header slot again and never moves the island.
  return (
    <div
      data-review-target-frame={only ? "" : undefined}
      data-review-target-pair={paired ? "" : undefined}
      className={
        only
          ? "overflow-hidden rounded-control border border-line bg-surface-strong"
          : "contents"
      }
    >
      {only ? (
        <ReviewTargetHeader header={only} inPanel />
      ) : (
        <ReviewTargetHeaders headers={headers} />
      )}
      <ReviewTargetIsland
        headers={headers}
        headersComplete={headersComplete}
        src={islandSrc}
        credentialed={islandCredentialed}
        refused={refused}
        awaiting={awaiting}
        onRetryResolve={onRetryResolve}
        inPanel={Boolean(only)}
        onSettledEmpty={onSettledEmpty}
        onLoadState={onLoadState}
      />
    </div>
  );
}

/** The React key of each pair, in the headers' order, and the targets they
 *  were placed for. */
type PairPlacement = {
  targets: readonly ReviewTargetKey[];
  keys: readonly string[];
  minted: number;
};

/**
 * EACH PAIR'S KEY, STABLE AS LONG AS ITS FRAME NEED NOT MOVE. A pair's frame
 * may hold a single-use credential, and a frame that is moved in the document
 * reloads its address, so a pair keeps its key, and its mounted frame, for as
 * long as its target stays among the headers in the order it had: a header
 * lost or added before it, or after it, moves no frame that stays. A pair whose
 * target would now come before one it followed (the same targets in another
 * order) gets a new key: it is a new island, which frames no credential the
 * island it replaces framed. The key names the target, never a position.
 */
function placePairs(previous: PairPlacement | null, targets: readonly ReviewTargetKey[]): PairPlacement {
  let minted = previous?.minted ?? 0;
  let reached = -1;
  const keys = targets.map((target) => {
    const at = previous === null ? -1 : previous.targets.indexOf(target, reached + 1);
    if (previous !== null && at >= 0) {
      reached = at;
      return previous.keys[at];
    }
    minted += 1;
    return reviewTargetPairKey(target, minted);
  });
  return { targets, keys, minted };
}

/**
 * EACH HEADER ABOVE ITS OWN BODY (cinatra#4129). A gate opened before reviews
 * became one per artifact, and still pending, can pin several targets; the
 * drawing pairs every target's header with its own representation slot, so
 * such a gate draws one target after another, in the answer's order, each as
 * the ONE bordered panel a gate that pins one target draws (`ReviewTargetFrame`,
 * cinatra#3441): its header, then ONE island frame that names that header's
 * pinned revision. The one decision floor stays below them all. The header
 * stays the card's, outside the frame that can fail, so it is drawn while its
 * body loads and when the body cannot be shown. This is the one reading on
 * EVERY host: each frame's address comes from `pairs` — the reader's cookie,
 * or that target's own single-use credential, as the answer gave it — and a
 * pair whose own address is missing, failed or bound to another target draws
 * its preview-failed state under its own header and frames nothing, never
 * another target's address.
 */
export function PairedReviewTargets({
  headers,
  pairs,
  onRetryResolve,
}: {
  headers: readonly LifecycleTargetHeader[];
  /** Each pair's target and own island, in `headers` order; a `null` island
   *  refuses that pair. */
  pairs: ReadonlyArray<ReviewTargetPair>;
  onRetryResolve: () => void;
}): ReactElement {
  const targets = pairs.map((pair) => pair.target);
  const [placedPairs, setPlacedPairs] = useState<PairPlacement>(() => placePairs(null, targets));
  let placement = placedPairs;
  if (
    placement.targets.length !== targets.length ||
    placement.targets.some((target, index) => target !== targets[index])
  ) {
    placement = placePairs(placement, targets);
    setPlacedPairs(placement);
  }
  return (
    <>
      {headers.map((header, index) => {
        const island = pairs[index]?.island ?? null;
        return (
          <ReviewTargetFrame
            key={placement.keys[index]}
            headers={[header]}
            headersComplete
            islandSrc={island?.src ?? ""}
            islandCredentialed={island?.credentialed ?? false}
            refused={island === null}
            paired
            onRetryResolve={onRetryResolve}
          />
        );
      })}
    </>
  );
}

// ---------------------------------------------------------------------------
// §VI — THE CONVERSATIONAL PROMPT WINDOW
// ---------------------------------------------------------------------------

/**
 * IT IS PART OF THE GATE, ON EVERY SURFACE THE GATE OPENS ON (cinatra#3141
 * item 1). The drawing puts this window inside the gate's own frame — "Inside
 * the run detail, the gate opens with a gate header …, then the review target,
 * then the decision bar and the conversational prompt window (§VI)" — and the
 * window was mounted by the review ROUTE alone, at page level, outside the card.
 * So the run page's own review gate carried no window at all: its decision bar
 * worked, and the one channel the drawing designates for asking for changes was
 * not on that surface, with no button offered instead ("there is no dedicated
 * 'request changes' button"). It therefore lives beside the card that draws the
 * gate, mounted BY that card, so every host that draws the gate draws the window
 * — once, and in the same place.
 *
 * IT PORTALS INTO A SLOT THE WINDOW ITSELF OWNS, not into the page's <main>.
 * The window used to be sticky at the foot of the review document, which is the
 * only shape a page-level mount can take; inside the gate's frame the drawing
 * draws it beneath the decision bar, where the reader is already looking. The
 * panel keeps its own markup unchanged — only the element it lands in moved.
 *
 * AND WHAT IS TYPED HERE GOES TO THE ASSISTANT (cinatra#2934, lifecycle-b W5c).
 * From the plan (PLAN: Agents Lifecycle (B), §4):
 *
 *   "On the review page, what you type goes to the assistant — and only a
 *    request for changes requests changes. Today the box under a review is not a
 *    conversation. Whatever you type there is filed at once, with no model
 *    reading it, as a request for changes: the review closes and the work goes
 *    back for repair — a question is treated exactly like an instruction …
 *    When you ask for a change — 'tighten the opening paragraph' — the assistant
 *    files it through the card's own Comment control, word for word, exactly as
 *    pressing Comment with that text does today, and the work goes back for
 *    repair. When you ask a question, you get an answer and nothing is filed.
 *    The card's own buttons — Approve, Reject, Comment — keep working as they do
 *    today, with no assistant in the way."
 *
 * WHAT WENT, AND WHAT REPLACED IT. The direct filing this window used to do on
 * every send — the typed sentence handed straight to the review's decision
 * action, before any model saw it — is GONE, with the platform outcome lines it
 * composed. The filing now happens through the card's OWN Comment control,
 * operated by the conversation's assistant under the person's own credential,
 * with the person's own words read out of the server-held grant
 * (`src/lib/lifecycle/lent-action-mcp.ts`). So a question is answered and files
 * nothing, and a request for changes lands word for word.
 *
 * THE EXCHANGE IS NOT LOST BY THE RE-READ, which is what let the refresh move.
 * The ruling this window carried — "the EXCHANGE must stay visible" — was met
 * before by refusing to re-resolve, because the outcome line lived only in this
 * component's own state. Since W5b the exchange is the RUN's, stored server side
 * per turn and read back on mount (cinatra#2933), so a turn that PRESSED the
 * Comment control can settle the card and the reader's own words are still on
 * screen afterwards. A turn that only answered presses nothing and moves
 * nothing.
 *
 * The decision bar is untouched: this is not a fourth affordance.
 */
export function ReviewGatePromptWindow({
  onGateMoved,
  storageKey,
  canComment,
  runId,
  boundCardRef,
}: {
  /**
   * The turn PRESSED a control of this gate — it asked for changes in so many
   * words and the assistant filed it — so the surface has to go back to the
   * server for the live answer. A turn that only answered moves nothing. Given
   * by the card so the re-resolve reaches a transcript host as well, where
   * `router.refresh()` has no server component to re-render.
   */
  onGateMoved?: () => void;
  storageKey: string;
  canComment: boolean;
  /** The run this review belongs to — the conversation is kept with it (cinatra#2933).
   * A host that cannot name its run draws no window: the exchange has nowhere to
   * be kept, and a window whose message goes nowhere is a control that fails on
   * press. */
  runId: string;
  /**
   * The gate's own server-minted reference, carried with the message as W5a's
   * CLAIM so the runtime can re-resolve it under this reader's access. The page
   * concludes nothing from it.
   */
  boundCardRef?: string | null;
}) {
  const router = useRouter();
  // cinatra#2933 (lifecycle-b W5b) — the exchange is the RUN's, stored server
  // side per turn and read on mount, so it is there after a reload.
  const runWindow = useRunWindowConversation({
    runId,
    surface: "review",
    ...(boundCardRef
      ? { boundCard: { candidateRefs: [boundCardRef], focusedRef: boundCardRef } }
      : {}),
  });

  const handleSubmit = async (prompt: string) => {
    const effect = await runWindow.send(prompt);
    // THE CARD RE-READS ITSELF. A turn that pressed Comment resolved the gate and
    // sent the work back for repair, so the surface must show the state the
    // server now holds. A turn that only answered moves nothing.
    if (effect.acted) {
      if (onGateMoved) onGateMoved();
      else router.refresh();
    }
  };

  // THE SCREEN REGISTERS; THE PAGE OWNS THE WINDOW (cinatra#3487).
  //
  // The ruling of 2026-09-14 reads the drawing the other way round from what
  // shipped here: "THE PROMPT WINDOW IS NEVER PART OF A LIFECYCLE SCREEN AND
  // NEVER INSIDE A LIFECYCLE CARD, IN ANY HOST." So this component draws NOTHING
  // — no anchor, no field, no send control — and instead hands the run page's
  // chrome what the screen is and what it lends. The chrome mounts the one
  // window, below the screen, in the page's own column.
  //
  // THE APPLYING ROAD IS UNCHANGED: `handleSubmit` above is still the one road —
  // the run's conversation plus the EXISTING Comment path, which on a fenced
  // single-target lifecycle gate resolves as `changes_requested`. Nothing new is
  // reachable and no parallel endpoint exists; only the box moved.
  //
  // NO CHANNEL AT ALL FOR A READER WHO MAY NOT COMMENT, unchanged in substance:
  // the permission is the SERVER's own answer for this reader and this gate, and
  // it is what the screen publishes as "nothing to manipulate" — so the page
  // draws no window rather than a control that fails on press.
  //
  // AND NO WINDOW WHERE THERE IS NO CHROME: a card drawn inside a chat thread or
  // inside the third-party island registers with nothing, so nothing appears.
  useRunWindowScreen({
    surface: "review",
    runId,
    gateRef: boundCardRef ?? null,
    canManipulate: canComment,
    storageKey,
    conversation: runWindow.entries,
    promptPending: runWindow.pending,
    onSubmit: handleSubmit,
  });

  return null;
}

/**
 * THE DECIDED GATE KEEPS ITS EXCHANGE, READ-ONLY (cinatra#2934, CELL10).
 *
 * The drawing, `specs/app-artifact-review.html` §VI: "The reviewer's request
 * and the returned revision stay in the run, in order". A typed request that
 * settles the gate re-reads the card, the resolver answers `settled`, and the
 * window above leaves with the pending reading — although the run's store still
 * holds the exchange. So the settled reading draws that exchange here: the same
 * run's entries, read the way the window reads them, in the same order and the
 * same markup as the panel above the window's field, WITHOUT the field and
 * WITHOUT the send control. It registers no composer binding and never sends,
 * and it asks for no permission: nothing can be typed into a decided gate.
 * It carries no `review-prompt-window` anchor, because it is not the window: a
 * settled gate carries no window.
 */
export function ReviewGateSettledExchange({
  runId,
  boundCardRef,
}: {
  runId: string;
  boundCardRef?: string | null;
}): ReactElement | null {
  const runWindow = useRunWindowConversation({
    runId,
    surface: "review",
    ...(boundCardRef
      ? { boundCard: { candidateRefs: [boundCardRef], focusedRef: boundCardRef } }
      : {}),
  });
  // THE SETTLED EXCHANGE HOLDS ITS NEWEST TURN IN VIEW (cinatra#2934, §IX:
  // "The panel scrolls at its own cap and holds itself at the bottom, so the
  // newest turn is the one in view"). This is that panel's exchange drawn
  // read-only, so it holds the same way: the capped area is brought to its end
  // when it mounts with the stored exchange and whenever the newest turn
  // changes, before paint. The reader's own scroll is no dependency: a
  // re-render that adds nothing leaves the area where the reader put it.
  // Declared before the empty-exchange return, so the hooks run in one order.
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const lastEntry = runWindow.entries[runWindow.entries.length - 1];
  const lastEntryId = lastEntry?.id;
  const lastEntryContent = lastEntry?.content;
  useLayoutEffect(() => {
    if (scrollRef.current) {
      scrollRef.current.scrollTop = scrollRef.current.scrollHeight;
    }
  }, [runWindow.entries.length, lastEntryId, lastEntryContent]);
  if (runWindow.entries.length === 0) return null;
  return (
    <div data-review-settled-exchange="" className="px-5 pb-4 pt-6">
      <div className="mx-auto max-w-3xl">
        <div className="rounded-panel border border-line bg-surface p-3 shadow-sm">
          <div ref={scrollRef} className="flex max-h-52 flex-col gap-2 overflow-y-auto">
            {runWindow.entries.map((entry) => (
              <div
                key={entry.id}
                className={`flex ${entry.role === "user" ? "justify-end" : "justify-start"}`}
              >
                {entry.role === "user" ? (
                  // The person's own line stays their own characters.
                  <div
                    data-run-window-entry="person"
                    className="rounded-control px-3 py-2 text-sm max-w-[80%] whitespace-pre-wrap bg-primary text-primary-foreground"
                  >
                    {entry.content}
                  </div>
                ) : (
                  // The assistant's line is drawn through the window's own
                  // escaping renderer, exactly as the panel draws it.
                  <div
                    data-run-window-entry="assistant"
                    className="rounded-control px-3 py-2 text-sm max-w-[80%] bg-surface-muted text-foreground [&>:first-child]:mt-0 [&>:last-child]:mb-0"
                    dangerouslySetInnerHTML={{ __html: renderRunWindowMarkdown(entry.content) }}
                  />
                )}
              </div>
            ))}
          </div>
        </div>
      </div>
    </div>
  );
}
