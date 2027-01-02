import "server-only";

// ---------------------------------------------------------------------------
// The REVIEW-TARGET ISLAND (cinatra#2566, epic #2564 S2). Design:
// design@6c20871b4108176c1d0193f19ecd2947f6c6355f `specs/app-lifecycle-cards.html`
// §III ("what the target shows" — the three-tier ladder and the never-blank
// floor), spliced from `Application Design — Agent run & review` §V.
//
// WHAT IT IS. One authenticated, same-origin, DISPLAY-ONLY document that
// server-renders the pinned targets of ONE review gate: the immutable target
// header, the renderer-provenance chip, and whichever tier of the ladder
// resolves — a build-time renderer the defining extension ships, a runtime
// renderer from an installed extension, or the sanitized metadata floor. It is
// the SAME `ReviewTargetPanel` the review page has always rendered; there is no
// second implementation of the ladder anywhere.
//
// WHY IT EXISTS. §III's ladder is resolved by SERVER components, and two of the
// three hosts that must show it (the chat thread, the run card) are
// client-rendered transcripts. The card embeds this document instead of
// re-implementing the ladder on the client, which would have meant a second
// renderer resolution path — exactly what the epic's one-card rule forbids.
//
// WHAT IT IS NOT. It carries NO decision chrome. The floor lives in the card,
// outside the frame, so a decision is always taken by the first-party document
// the reader is actually looking at and never by something inside an embedded
// context. It also carries no navigation and no links out beyond the ones the
// shipped floor already renders (version-pinned preview / download hrefs
// authorized by the host).
//
// THE FRAME IS CONTAINMENT, NOT A TRUST BOUNDARY. The embedding card sets
// `sandbox="allow-scripts allow-same-origin allow-downloads"`, which — with the
// first two tokens — does not isolate a same-origin document from its opener.
// (`allow-downloads` lets the download links this document draws work; the
// owner decided that one permission, cinatra#3459.) That is deliberate and
// harmless BECAUSE the authorization is here: a reader is required, the ref is
// decoded server-side (it is authenticated-encrypted; a forged one does not
// decode), and `loadReviewGateSurface` re-runs the reader's run access and reads
// the pinned set from the frozen gate. The response also declares
// `frame-ancestors 'self'` (next.config.ts), so a hostile site cannot frame it.
//
// TWO WAYS TO BE A READER (cinatra#2674 scope addition, 2026-08-12).
//
//   • A SESSION COOKIE — the first-party path, unchanged in every respect.
//   • AN ISLAND CREDENTIAL (`?ic=`) — for the widget. The island is same-origin
//     to Cinatra but the PAGE around it is a third-party CMS, and a
//     SameSite-bound session cookie is simply not sent into that frame. So on a
//     genuinely cross-site deployment the cookie path paints nothing, however
//     correct the framing wall is; until this slice, island parity held only on
//     same-site and subdomain deployments. The credential closes that: it is
//     short-lived, ref-bound, derived from the WIDGET principal (never from the
//     parent), and re-checked against the live `cwu_` row at every paint.
//
// THE CREDENTIAL AUTHENTICATES; IT AUTHORIZES NOTHING. Both paths converge on
// the SAME `loadReviewGateSurface` call with a fully-resolved actor, so the
// reader's run access decides what appears, exactly as it always has.
//
// `Cache-Control: no-store` is configured for this path in next.config.ts.
// The MECHANISM, not this exact route, is verified: a minimal reproduction
// using this same headers() configuration on node_modules/next@16.2.10 shows
// the production Next.js server (`next build && next start`) serves a
// next.config.ts-configured Cache-Control header unmodified for a
// force-dynamic App Router page. This route was not independently curled in
// production, and a released image's own proxy/deployment layer was not
// checked either. On `next dev` only, EVERY App Router PAGE response is
// forced to `no-cache, must-revalidate` by the framework itself,
// unconditionally and with no config to opt out (`routeModule.isDev` in
// next/dist/build/templates/app-page.js) — so a dev-server capture of this
// header shows the dev value, not the configured one. That is a `next dev`
// artifact, not evidence the header is unset in production.
//
// ONE DOCUMENT, THE HOST'S PALETTE (cinatra#2931, epic #2926 W4). The island is
// a nested browsing context and cannot see the surface around it, so it used to
// resolve a palette from its OWN theme state. On a first-party page that store
// is the app's own and the island came out matching the page by coincidence;
// inside a third-party application it is a partitioned store nothing writes, so
// the island fell back to the app's default palette and painted a light panel
// inside a dark widget. The card that frames it now NAMES the host's palette on
// this URL, for every host from one read, and this page paints in exactly what
// it was told: the wrapper's `data-mode` gives the tokens to every descendant and the
// full-frame height keeps the document's own ground from showing around them.
// The parameter is a closed two-word enum and authorizes nothing; a request that
// names no palette renders exactly what it rendered before it existed.
//
// ONE DOCUMENT, ITS OWN HEIGHT (cinatra#3091 W3, the twelfth proof round's
// counted defect, 2026-09-10). The frame that holds this document used to be a
// constant tall — one fixed height per pinned target — so a gate whose work was
// shorter drew empty panel beneath the last body and a gate whose work was
// taller had its last body clipped mid-sentence. Neither is the representation
// slot the drawing gives a target. This document now MEASURES ITS OWN WORK and
// names the number to the frame (`island-height-report.ts`), and the card sizes
// the frame from it. One number crosses, in one direction; the island stays
// display-only and hands the host nothing to call.
//
// EVERY DENIAL DRAWS NOTHING. No access, no such gate, a ref that does not
// decode, a gate too damaged to read — all render an empty document. The island
// never says why, because the card above it must be indistinguishable between
// "you may not read this" and "there is nothing here" (the generic refusal
// contract).
//
// A DECIDED GATE IS NOT A DENIAL. "A resolved gate opens read-only: what was
// decided, and the reviewed target(s), kept for the run's audit trail" — so this
// document draws a resolved gate's frozen pinned set exactly as it draws a
// pending one's: the same panels, the same renderers, the same pinned revision.
// The reading is still display-only, and the difference is entirely above the
// frame: the card that mounts this island for a decided gate draws no floor at
// all, so there is nothing to press on either side of the boundary.
// ---------------------------------------------------------------------------

import { Suspense, use } from "react";
import { redirect } from "next/navigation";

import {
  readReviewIslandTargetSelector,
  reviewTargetStreamKey,
  selectReviewIslandTargets,
} from "@cinatra-ai/agent-ui-protocol/renderable-views";

import { getAuthSession, signInRedirectTarget } from "@/lib/auth-session";
import { resolveVerifiedWidgetFrameOrigin } from "@/lib/embed/frame-ancestors.server";
import { loadReviewGateSurface } from "@/app/artifacts/[id]/review-gate-ports";
import { type ReviewTargetStream } from "@/lib/artifacts/review-surface-model";
import {
  decodeLifecycleGateRef,
  decodePublishDecisionIslandRef,
} from "@/lib/lifecycle/lifecycle-card-ref";
// cinatra#4150 W4 C1b — the publish card's artifacts row: a ref of the publish
// family is loaded by its own loader (src/lib/lifecycle/publish-decision-island.ts,
// see its header), imported on that branch only, so a gate paint loads exactly
// the modules it always did.
import type { ReviewTargetHeadersReading } from "@/lib/lifecycle/lifecycle-target-headers";
import { REVIEW_ISLAND_CREDENTIAL_QUERY_PARAM } from "@/lib/lifecycle/review-island-credential";
import {
  ISLAND_SOLE_PDF_FLOOR_CLASSES,
  islandBodyClassName,
  islandDocumentGroundCss,
  islandEmptyClassName,
  parseIslandColorScheme,
  REVIEW_ISLAND_COLOR_SCHEME_PARAM,
  type IslandColorScheme,
} from "./island-color-scheme";
import { resolveIslandCredentialReader } from "@/lib/lifecycle/review-island-serving";
import {
  IslandPanelMountedSignal,
  IslandReadySignal,
} from "./island-height-reporter";
// WAVE 3 of `PLAN: Agents Lifecycle (D) — Review` (cinatra#3091) — the byte
// road. The island is the ONE surface whose reader holds no cookie, so it is
// the one surface that has to name a road at all.
import {
  cookieIslandReviewSurfaceRoads,
  islandReviewSurfaceRoads,
  type ReviewSurfaceRoads,
} from "@/app/artifacts/[id]/review-surface-roads";
import { ReviewGateLoading } from "@cinatra-ai/agents/review-gate-states";
import { ReviewTargetHeader } from "@cinatra-ai/agents/review-target-header";

import { resolveReviewActorContext } from "@/app/agents/[vendor]/[packageName]/[instanceId]/review/[reviewTaskId]/review-actor";
import { ReviewTargetPanel } from "@/app/agents/[vendor]/[packageName]/[instanceId]/review/[reviewTaskId]/review-target-panel";
import { PdfShellFrameProvider } from "@cinatra-ai/sdk-ui/artifacts/pdf-detail-shell";
import { IslandHeightReporter } from "./island-height-reporter";
import { IslandOpenInCmsListener } from "./island-open-link";

/** Never cached, never statically rendered — the reader is resolved per request. */
export const dynamic = "force-dynamic";

type PageProps = {
  searchParams?: Promise<Record<string, string | string[] | undefined>>;
};

/**
 * `?assistant` + `?instanceId` (cinatra#2577) are the SAME two disambiguators
 * `/embed/assistant` carries. They are not read as content and never authorize
 * anything — they only let the server re-derive the registered origin of the
 * frame this document is nested in, which the response's `frame-ancestors` wall
 * must admit for the island to render at all inside the widget.
 */

/**
 * The empty island — the ONE shape every denial and every absence renders.
 *
 * It is built ONCE PER REQUEST and every denial below returns that one object,
 * so "no access", "no such gate", "a ref that does not decode" and "the gate
 * moved on" are not merely similar: they are the same element, and nothing
 * downstream can accidentally make one of them distinguishable from another. It
 * takes the host's palette exactly as the body does — a denial inside a dark
 * card is still a painted rectangle — and every denial takes the same one, so
 * the palette separates schemes and never separates refusals.
 */
function emptyIsland(scheme: IslandColorScheme | null) {
  return (
    <div
      className={islandEmptyClassName(scheme)}
      data-conformance-id="review-target-island-empty"
      data-island-color-scheme={scheme ?? undefined}
      // The pack blocks of the design package match a nested frame by its
      // own `data-mode` (cinatra#4728), and so does the `dark:` variant, so the
      // island paints the document's pack in the host's mode (cinatra#7928).
      data-mode={scheme ?? undefined}
      style={scheme ? { colorScheme: scheme } : undefined}
    >
    </div>
  );
}

export default async function ReviewTargetIslandPage({ searchParams }: PageProps) {
  const sp = (await searchParams) ?? {};
  const rawRef = sp.ref;
  const ref = typeof rawRef === "string" ? rawRef : null;
  const one = (v: string | string[] | undefined) => (typeof v === "string" ? v : null);
  const rawCredential = sp[REVIEW_ISLAND_CREDENTIAL_QUERY_PARAM];
  const credential = typeof rawCredential === "string" ? rawCredential : null;
  // The HOST's palette, named by the card that frames this document. Read before
  // the first refusal below, because a refusal is painted too.
  const scheme = parseIslandColorScheme(one(sp[REVIEW_ISLAND_COLOR_SCHEME_PARAM]));
  const groundCss = islandDocumentGroundCss(scheme);
  const empty = emptyIsland(scheme);
  // The ONE pinned target this frame draws, when the card framed each target
  // of a gate that pins several under its own header (cinatra#4129). A closed
  // selector over the gate's own frozen set, read back by the review target's
  // projection section and used only below. An ABSENT parameter names no
  // target, and the frame draws the gate's whole set. A PRESENT one must be ONE
  // name that section accepts as an exact selector, the very rule the card and
  // the route address a pair under: a repeated parameter, an empty one, `.` or
  // `..`, ill-formed text and one past the key bound are REFUSED. A refused
  // selector is never read as "no selector": it draws the one empty document
  // every denial draws.
  const selector = readReviewIslandTargetSelector(sp);

  // Is this a VERIFIED widget frame? Resolved server-side from the SAME closed
  // binding the island's `frame-ancestors` wall uses, so the header and this
  // page cannot disagree (cinatra#2577). Nothing here is authorization: it only
  // decides which SHAPE a denial takes on the COOKIE path below.
  const widgetFrame = resolveVerifiedWidgetFrameOrigin({
    assistant: one(sp.assistant),
    instanceId: one(sp.instanceId),
  });

  // THE WIDGET PATH FIRST, and it never redirects. A frame on a third-party CMS
  // has no session to fall back to and must not be sent to a sign-in page it
  // cannot usefully render inside an embedded card: a credential that does not
  // resolve draws the empty island, like every other refusal here.
  let actorCtx: Awaited<ReturnType<typeof resolveReviewActorContext>> = null;
  let runId: string;
  let reviewTaskId: string;
  // THE PUBLISH ROW THIS FRAME PAINTS, or null for a review gate (cinatra#4150
  // W4 C1b). Set from the credential on that branch (proven equal to the ref
  // there) and from the ref's own family on the cookie branch.
  let publishRow: { decisionId: string; input: string; versions: string } | null = null;
  // THE ROAD THIS PAINT IS ON (wave 3). The sealed roads are set only on the
  // credential branch, because only that branch has a principal to seal
  // capabilities to: a same-site first-party frame reaching the cookie branch
  // below keeps the session addresses, which work there and are the narrower
  // grant. The cookie branch names the session DATA road and the dashboard
  // live address reader (cinatra#4311): its reader carries the cookie both are
  // reached with.
  let roads: ReviewSurfaceRoads | null = null;
  // WHO THE RESOLVER PROVED THIS READER TO BE (cinatra#3459). Set only from a
  // reader the resolver returned, which is always a widget site's principal:
  // the page branches on that proven fact below, never on the query value.
  let widgetReader = false;
  if (credential) {
    const reader = await resolveIslandCredentialReader({ credential, ref });
    if (!reader) return empty;
    widgetReader = true;
    actorCtx = reader.actorCtx;
    // The GATE COMES FROM THE CREDENTIAL, not from a second decode of the ref.
    // The two were proven equal inside the resolver; reading the ref again here
    // would be a place for them to stop being equal.
    runId = reader.runId;
    reviewTaskId = reader.reviewTaskId;
    // THE READER NAMES ITS KIND (cinatra#4150 W4 C1b): `null` for a review
    // gate, the row for a publish decision. A reader that names neither is not
    // one this page reads, so it draws the one empty island rather than being
    // taken for a gate.
    const named: unknown = reader.publishDecision;
    if (
      named !== null &&
      !(
        typeof named === "object" &&
        typeof (named as { decisionId?: unknown }).decisionId === "string" &&
        typeof (named as { input?: unknown }).input === "string"
      )
    ) {
      return empty;
    }
    publishRow = reader.publishDecision;
    // The reader this resolver just proved, carried into the road. Every
    // address the surface below hands out is sealed to exactly these bindings
    // and to this gate, and the serving path re-proves every one of them
    // before a byte is read — so naming the road here grants nothing that the
    // credential did not already carry.
    // A PUBLISH ROW GETS THE SAME SEALED ROADS (cinatra#4738 round 2). A reader
    // inside a third-party site holds no Cinatra cookie, so the session
    // addresses would load no picture, document or capture pair there. The
    // road is the gate's, sealed to the same principal and run, with the row's
    // SUBJECT KEY (proven equal to the ref inside the resolver) in the gate's
    // slot and the publish kind sealed beside it: the serving paths then prove
    // each target against THIS row's own set, never against a gate's.
    const built = reader.principal
      ? islandReviewSurfaceRoads({
          principal: reader.principal,
          runId: reader.runId,
          reviewTaskId: reader.reviewTaskId,
          ...(publishRow ? { subject: "publish-decision" as const } : {}),
        })
      : null;
    // A ROAD THAT CANNOT MINT IS NOT A ROAD. The byte minter is exercised once
    // here, with the same closure every panel will use, so an unsealable
    // principal falls back to the session addresses — the narrower grant — at
    // the top of the page, rather than reaching the reader as a blank plate
    // inside somebody else's website.
    // The probe names a form ON the road, because the minter now refuses a form
    // off it: probing with a form it would decline for its own good reason
    // would read as an unsealable principal and drop the whole surface to the
    // session addresses.
    roads =
      built?.byteMinter?.({
        artifactId: "unmintable-probe",
        representationRevisionId: "unmintable-probe",
        mime: "image/png",
      })?.preview
        ? built
        : null;
  } else {
    // THE FIRST-PARTY COOKIE PATH. A session is required, and first-party that
    // is the ONE branch that is not an empty island: an unauthenticated frame
    // lands on sign-in exactly like any other first-party page, rather than
    // silently rendering blank forever.
    //
    // INSIDE A WIDGET IT DRAWS NOTHING INSTEAD (cinatra#2577, codex round 1,
    // finding 4). The redirect there would put Cinatra's interactive sign-in
    // form inside chrome a third-party site controls — the shape of a
    // credential-phishing surface — and the reader has no way to tell it apart
    // from the real thing. It is also pointless: the widget reader's own sign-in
    // is the frame-owned popup flow (cinatra#2674), not a form in a nested
    // frame. So on that surface an absent session, an expired or revoked one,
    // and an unresolvable actor all draw the SAME empty island every other
    // denial here draws. A widget deployment that IS same-site still reaches
    // this branch when it sends no `?ic=`, which is why the guard stays even
    // though the credential path above is the widget's real answer.
    const session = await getAuthSession();
    if (!session) {
      if (widgetFrame) return empty;
      redirect(await signInRedirectTarget());
    }
    actorCtx = await resolveReviewActorContext();
    if (!actorCtx) {
      if (widgetFrame) return empty;
      redirect(await signInRedirectTarget());
    }

    if (!ref) return empty;
    // The ref is authenticated-encrypted: a forged or tampered one does not
    // decode, and a replayed one still has to pass the access checks below.
    // A gate ref first, exactly as before; a ref of the publish-decision family
    // (cinatra#4150 W4 C1b) otherwise. The two families are sealed under
    // disjoint keys, so a ref decodes as at most one of them.
    const payload = decodeLifecycleGateRef(ref);
    if (payload) {
      runId = payload.runId;
      reviewTaskId = payload.reviewTaskId;
    } else {
      const publish = decodePublishDecisionIslandRef(ref);
      if (!publish) return empty;
      runId = publish.runId;
      reviewTaskId = "";
      publishRow = { decisionId: publish.decisionId, input: publish.input, versions: publish.versions };
    }
    // THE SESSION DATA ROAD AND THE DASHBOARD LIVE ADDRESS READER
    // (cinatra#4311). This reader was authenticated by its session cookie, so
    // its displays read live series from the application's own route with that
    // cookie, and a dashboard target's live address is read through the
    // dashboard's read gate with the same session. Every other road of this
    // branch is unchanged: the session byte addresses, the content channel's
    // named absence and the first-party capture pair.
    roads = cookieIslandReviewSurfaceRoads();
  }
  if (!selector.ok) return empty;

  // WHAT THIS FRAME DRAWS: a gate's pinned set through the gate loader, or a
  // publish row's proven set through its own loader (cinatra#4150 W4 C1b).
  // Both answer the same streaming targets, and everything below draws them
  // the same way; a refusal from either is the one empty document.
  let surface: {
    targets: ReviewTargetStream[];
    agentSummary: string | null;
    decided: boolean;
  };
  if (publishRow) {
    const { loadPublishDecisionIslandSurface } = await import("@/lib/lifecycle/publish-decision-island");
    const publish = await loadPublishDecisionIslandSurface({
      runId,
      decisionId: publishRow.decisionId,
      input: publishRow.input,
      versions: publishRow.versions,
      actorCtx,
      ...(roads ? { roads } : {}),
    });
    if (publish.kind !== "ready") return empty;
    surface = { targets: publish.targets, agentSummary: null, decided: publish.decided };
  } else {
    const gate = await loadReviewGateSurface({
      runId,
      reviewTaskId,
      actorCtx,
      // OMITTED, not passed as null, on every path that named no road: the call
      // into this loader is then byte-identical to what it always was, so nothing
      // about those surfaces can have changed by this wave.
      ...(roads ? { roads } : {}),
    });
    // `not-authorized` and `blocked` draw nothing here — see the header. It is one
    // empty document either way, so a reader still cannot tell WHY it is empty.
    // `settled` draws: a decided gate keeps its reviewed target(s) read-only.
    if (gate.kind !== "ready" && gate.kind !== "settled") return empty;
    surface = { targets: gate.targets, agentSummary: gate.agentSummary, decided: gate.kind === "settled" };
  }
  const decided = surface.decided;

  // ONE TARGET PER FRAME (cinatra#4129). A frame that names a target draws the
  // pinned target whose revision it names, and no other; a frame that names
  // none draws the gate's whole set, exactly as before. The name must answer
  // to EXACTLY ONE pinned target: two pins of different artifacts may share
  // one revision id, and a name that answers to both stands for no one target,
  // so it draws neither. The loader started every target's work, so a target
  // this frame does not draw has its promises observed here — a failure there
  // is the other frame's to show, never an unhandled rejection in this one. A
  // name the gate does not pin, or pins twice, draws the one empty document
  // every denial draws: the selector is no oracle.
  const selection = selectReviewIslandTargets(selector.target, surface.targets);
  const drawn = selection.ok ? selection.value : [];
  for (const stream of surface.targets) {
    if (drawn.includes(stream)) continue;
    void stream.prepared.catch(() => undefined);
  }
  if (!selection.ok) return empty;

  // THE PDF FLOOR IS THE WHOLE DOCUMENT (§XI.4's floor drawing). Where this
  // document draws one target and nothing else, and that target stands on the
  // shared pdf shell's floor, the body draws no plate of its own around it: no
  // padding and the panel's own fill, so the floor sits straight under the
  // card's target header, one surface with its own rule. Every other document
  // keeps its body exactly as before.
  const soleFloor = drawn.length === 1 && !surface.agentSummary;
  // THE ITEMS OF A PUBLISH CARD (Lifecycle cards XV.1): each stands in a frame of its own under its own header, and the
  // card draws neither. The headers are read for this reader, as the card's own are.
  const publishItems = publishRow !== null;
  const readHeader = publishItems
    ? (await import("@/lib/lifecycle/lifecycle-target-headers")).readPinnedTargetHeaders
    : null;
  return (
    <div
      className={
        publishItems
          ? islandBodyClassName(scheme, true)
          : soleFloor ? `${islandBodyClassName(scheme)} ${ISLAND_SOLE_PDF_FLOOR_CLASSES}` : islandBodyClassName(scheme)
      }
      data-conformance-id="review-target-island-body"
      // WHICH READING this document is: the gate's own state, named for the
      // conformance check and for nothing else. Both readings draw the same
      // panels from the same frozen set; neither carries decision chrome.
      data-review-reading={decided ? "decided" : "pending"}
      data-target-count={drawn.length}
      data-island-color-scheme={scheme ?? undefined}
      // The pack blocks of the design package match a nested frame by its
      // own `data-mode` (cinatra#4728), and so does the `dark:` variant, so the
      // island paints the document's pack in the host's mode (cinatra#7928).
      data-mode={scheme ?? undefined}
      style={scheme ? { colorScheme: scheme } : undefined}
    >
      {/* The document's own ground, which a wrapper cannot reach: the frame's
          scrollbar and the canvas an overscroll exposes. Composed from the
          closed enum, never from the request's text. */}
      {groundCss ? <style>{groundCss}</style> : null}

      {/* cinatra#3334 — the EARLY answer, before any panel work: it tells the
          card that this document is alive, so the card stops watching for a
          first response and starts watching for progress instead. It carries
          nothing (see `island-height-report.ts`) and renders nothing. */}
      <IslandReadySignal />

      {/* §II — the producing agent's one-line summary when the gate carried one.
          Part of the target's context, not of the decision. */}
      {surface.agentSummary ? (
        <p className="max-w-[66ch] text-xs leading-relaxed text-muted-foreground">
          <span className="label-font label-weight-400 text-badge-2xs label-case label-tracking-widest text-muted-foreground">
            Agent summary
          </span>{" "}
          {surface.agentSummary}
        </p>
      ) : null}

      {/* §II/§III — every pinned target as a sibling panel, in gate order. The
          card below the frame carries ONE floor for all of them, because the
          decision is all-or-nothing across the gate. */}
      {/* Keyed by POSITION as well as by target, so the same target pinned
          twice still draws two panels. */}
      {/* THIS DOCUMENT IS ONLY EVER SERVED INTO THE CARD'S SANDBOXED FRAME, where
          the browser will not run its PDF viewer. Declaring it lets the shared
          pdf shell paint its download floor on the server render, so the frame
          never shows an empty embed before the page hydrates; once it runs, the
          shell reads the real frame.
          WHETHER THE FLOOR MAY OFFER A DOWNLOAD is declared here too, because
          only this page knows which addresses it handed out. The first-party
          card's session addresses take a download link. A widget frame does
          not: its sealed byte addresses refuse a link navigation, and the CMS
          frame around it withholds downloads; so there the floor keeps its
          words and draws no download control. */}
      <PdfShellFrameProvider
        frame="sandboxed"
        downloads={widgetReader || widgetFrame ? "none" : "link"}
      >
        {drawn.map((stream, index) => (
          <Suspense
            key={reviewTargetStreamKey(index, stream.target)}
            fallback={<ReviewGateLoading />}
          >
            <StreamedReviewTarget
              prepared={stream.prepared}
              // ONE BORDER PER TARGET (cinatra#3441). A document that draws ONE
              // target is framed by the CARD — that target's header over this
              // document inside one panel — so a border here too would be the
              // nested body card §IV does not draw. That is a gate that pins one
              // target, and each frame of a gate the card draws as pairs, which
              // names its one target (cinatra#4129). Only a document that still
              // draws several targets frames each of its panels here, as before.
              framed={!publishItems && drawn.length > 1}
              header={readHeader?.([stream.target], actorCtx, false) ?? null}
              // The TRUSTED organization scope, from the reader this island just
              // authorized — never from the query string and never from the
              // display props. The form rung reads the pinned bytes under it.
              orgId={actorCtx.orgId}
            />
          </Suspense>
        ))}
      </PdfShellFrameProvider>

      {/* cinatra#3092 — hands a click on a display's open-in-the-CMS link to the
          card. Draws nothing. */}
      <IslandOpenInCmsListener />

      {/* THE HEIGHT THIS DOCUMENT ACTUALLY DREW, named to the frame that holds
          it. Last, and drawing nothing: `hidden` keeps it out of the flex flow,
          so the work it measures is not moved by its being there. */}
      <IslandHeightReporter />
    </div>
  );
}

/**
 * ONE TARGET, UNDER ITS OWN BOUNDARY (cinatra#3334).
 *
 * The boundaries around the targets used to be decoration: the page awaited the
 * whole prepared set before it built them, so nothing inside one could still be
 * pending. The surface now hands this document a promise per target, and THIS
 * is what waits on it — inside the boundary, one target at a time — so a target
 * that is ready paints while its siblings are still being prepared, and a gate
 * over several targets stops spending the card's whole load bound before its
 * first body can stream.
 *
 * It is the SAME `ReviewTargetPanel` the review page has always rendered, fed
 * the same prepared value. Nothing about the ladder,
 * the floor or the trusted organization scope moves.
 */
function StreamedReviewTarget({
  prepared,
  framed,
  header,
  orgId,
}: {
  prepared: ReviewTargetStream["prepared"];
  /** Whether this panel draws its own frame (cinatra#3441) — see the caller. */
  framed: boolean;
  /** The reading of this item's own header, or `null` where the card draws it. */
  header: Promise<ReviewTargetHeadersReading> | null;
  orgId: string;
}) {
  const target = use(prepared);
  const named = header ? use(header).headers?.[0] : undefined;
  // cinatra#3092 — which item this panel is: its pinned revision, on the host's own wrapper, for the open-in-the-CMS
  // listener. A plain block, so the island still measures its height from a child that has a box.
  const panel = (
    <div data-island-target-key={target.target.representationRevisionId}>
      <ReviewTargetPanel prepared={target} orgId={orgId} framed={framed} />
    </div>
  );
  return (
    <>
      {header ? (
        <div
          data-slot="review-target-frame"
          className="overflow-hidden rounded-2xl border border-line bg-surface-strong"
        >
          {named ? <ReviewTargetHeader header={named} inPanel /> : null}
          {panel}
        </div>
      ) : panel}
      {/* The card's idle-progress bound restarts on this: a gate that is still
          streaming panels is never painted over with a failure plate. */}
      <IslandPanelMountedSignal />
    </>
  );
}
