// cinatra#2631 — THE HOSTED WIDGET LOGIN HAS NO SECOND STEP.
//
// Owner ruling (2026-08-10): "treat sign in as consent." The consent
// interstitial cinatra#407 shipped — a card headed "Continue to the assistant"
// with a Continue button a signed-in member had to press — is removed. Nothing
// now stands between arriving at this page and the code going back to the site:
// where a sign-in is needed the sign-in authorizes, and where a Cinatra session
// already exists that session does.
//
// A removal is only as durable as the thing that notices it coming back, and
// this one would come back plausibly: the natural way to add a SECOND grant
// later is to add a screen that asks about it. So this bar is drawn around the
// whole hosted widget-auth surface and, like the AC-3 bar it is modelled on, it
// fails in both directions:
//
//   • the bar — no production module in the surface may render a step between
//     the sign-in and the return, nor consume the consent-CSRF the step needed;
//   • the bar's PREMISE — the surface must still contain the sign-in screen, the
//     return component and the one server action, so deleting the flow cannot
//     quietly turn this suite into a test that asserts nothing.

import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import path from "node:path";

import { describe, expect, it } from "vitest";

const REPO_ROOT = path.resolve(__dirname, "../../../..");

/** Every production module of the hosted widget-auth surface. */
const SURFACE_ROOTS = ["src/app/widget-auth", "src/components/widget-auth"];

function walk(dir: string): string[] {
  const abs = path.join(REPO_ROOT, dir);
  const out: string[] = [];
  const visit = (current: string) => {
    for (const entry of readdirSync(current)) {
      const full = path.join(current, entry);
      if (statSync(full).isDirectory()) {
        if (entry === "__tests__") continue; // the bar governs production code
        visit(full);
        continue;
      }
      if (/\.tsx?$/.test(entry)) out.push(full);
    }
  };
  visit(abs);
  return out;
}

/** Strip comments so prose ABOUT the removed screen never trips the bar. */
function code(source: string): string {
  return source
    .replace(/\/\*[\s\S]*?\*\//g, " ")
    .replace(/(^|[^:])\/\/.*$/gm, "$1");
}

const SURFACE_FILES = SURFACE_ROOTS.flatMap(walk);
const sourceOf = (file: string) => code(readFileSync(file, "utf8"));
const rel = (file: string) => path.relative(REPO_ROOT, file);

describe("the bar's premise", () => {
  it("covers the whole hosted widget-auth surface", () => {
    // An empty file list would make every assertion below vacuously true.
    expect(SURFACE_FILES.length).toBeGreaterThanOrEqual(4);
  });

  it("the flow still exists: a sign-in screen, a return step and ONE action", () => {
    const names = SURFACE_FILES.map((f) => path.basename(f)).sort();
    expect(names).toContain("widget-auth-login.tsx");
    expect(names).toContain("widget-auth-grant.tsx");
    expect(names).toContain("widget-auth-success.tsx");
    expect(names).toContain("actions.ts");
    expect(names).toContain("page.tsx");
  });

  it("and those files are REACHED, not merely present", () => {
    // A filename check alone could be satisfied by orphans while the real flow
    // moved somewhere this bar does not cover (codex rework round 0, finding 4).
    // Pin the import edges the flow actually runs through.
    const page = sourceOf(path.join(REPO_ROOT, "src/app/widget-auth/page.tsx"));
    expect(page).toContain("widget-auth/widget-auth-login");
    expect(page).toContain("widget-auth/widget-auth-grant");
    expect(page).toContain("<WidgetAuthLogin");
    expect(page).toContain("<WidgetAuthGrant");

    const grant = sourceOf(
      path.join(REPO_ROOT, "src/components/widget-auth/widget-auth-grant.tsx"),
    );
    expect(grant).toContain("widget-auth/widget-auth-success");
    expect(grant).toContain("issueWidgetAuthCodeAction");
  });
});

describe("no step stands between the sign-in and the return", () => {
  it("the consent component is gone from the tree", () => {
    expect(
      existsSync(
        path.join(REPO_ROOT, "src/components/widget-auth/widget-auth-consent.tsx"),
      ),
    ).toBe(false);
  });

  it("nothing in the surface renders the interstitial's heading or its button", () => {
    const offenders = SURFACE_FILES.filter((file) => {
      const src = sourceOf(file);
      return (
        src.includes("Continue to the assistant") ||
        /WidgetAuthConsent/.test(src) ||
        /"Continuing…"|Continuing…/.test(src)
      );
    });
    expect(offenders.map(rel)).toEqual([]);
  });

  it("no production module asks the person to press ANYTHING", () => {
    // Not just the old button: any affordance. The grant is fired unattended, so
    // this whole surface renders no button, no click handler and no form — a
    // differently named "Authorize" step would trip this even though it shares no
    // wording with the screen that was removed (codex rework round 0, finding 4).
    // The sign-in form itself lives inside the shared AuthView component, which
    // is not part of this surface.
    const offenders = SURFACE_FILES.filter((file) => {
      const src = sourceOf(file);
      return (
        /<form\b/.test(src) ||
        /<button\b/i.test(src) ||
        /<Button\b/.test(src) ||
        /onClick\s*=/.test(src) ||
        /type="submit"/.test(src) ||
        /role="button"/.test(src) ||
        /useFormStatus|useActionState/.test(src)
      );
    });
    expect(offenders.map(rel)).toEqual([]);
  });

  it("the consent CSRF is gone — it guarded a screen that no longer exists", () => {
    // The displayed-scope binding (a single-use CSRF token signed over the scope
    // set the consent screen showed) protected one thing: a submission
    // authorizing a grant whose sentence was never displayed. With no submission
    // and no second screen there is nothing left for it to protect, so it is
    // removed rather than left as decoration that implies a guarantee.
    const offenders = SURFACE_FILES.filter((file) =>
      /ConsentCsrfToken|consent_csrf|widgetConsentRequestId/.test(sourceOf(file)),
    );
    expect(offenders.map(rel)).toEqual([]);
  });

  it("widgetConsentRequestId no longer exists anywhere in the product", () => {
    const scope = readFileSync(
      path.join(REPO_ROOT, "src/lib/widget-lifecycle-scope.ts"),
      "utf8",
    );
    expect(code(scope)).not.toContain("widgetConsentRequestId");
  });
});

describe("the sign-in itself carries the grant", () => {
  const pageSrc = sourceOf(path.join(REPO_ROOT, "src/app/widget-auth/page.tsx"));
  const actionSrc = sourceOf(path.join(REPO_ROOT, "src/app/widget-auth/actions.ts"));

  // OWNER RULING 2026-08-13 REPLACED THIS BAR, and the replacement is written
  // here rather than the old one being deleted, because what changed is a
  // ratified property and the record should say so.
  //
  // WAS: the signed-out screen had to render, below the form, a sentence per
  // granted scope generated from the vocabulary — "a grant cannot reach a token
  // without its sentence being on this screen".
  //
  // IS: the popup shows the sign-in form and nothing else. The owner ruled the
  // prose off this 460×680 login window, so the bar can no longer be "the
  // sentences are displayed" — that would be a test asserting something the
  // product deliberately does not do. It is inverted instead: NO prose may come
  // back onto this screen, which is the property the ruling actually created and
  // the one that will decay if it is not pinned. Everything the record-side of
  // the old bar guaranteed is unchanged and still pinned by the cases below.
  it("the signed-out screen renders the form and NOTHING else", () => {
    // Bound the slice at the member branch, then take the LAST return in it:
    // the earlier one is the neutral mixed-version error card, not the screen.
    const signedOut = pageSrc.slice(
      pageSrc.indexOf("if (!session)"),
      pageSrc.indexOf("const userId"),
    );
    const returned = signedOut.slice(signedOut.lastIndexOf("return ("));
    // The one child of the shell is the sign-in view.
    expect(returned).toContain("<WidgetAuthLogin");
    // No scope list, no consent paragraph, no marketing, no sign-up prompt — the
    // vocabulary's display copy is not reachable from this page at all.
    expect(pageSrc).not.toContain("SignInGrantNotice");
    expect(pageSrc).not.toContain("consentCopy");
    expect(pageSrc).not.toContain("WIDGET_EXTENSION_SCOPES");
    expect(pageSrc).not.toContain("WIDGET_SIGNIN_GRANTED_SCOPES.map");
    // ...and nothing else renders text beside the form on that branch. The only
    // JSX elements the signed-out return may contain are the shell and the view.
    const elements = [...returned.matchAll(/<([A-Za-z][\w.]*)/g)].map((m) => m[1]);
    expect([...new Set(elements)].sort()).toEqual(["Shell", "WidgetAuthLogin"]);
  });

  it("the grant still comes from the vocabulary, recorded by the server", () => {
    // The half of the old bar that the ruling did NOT touch: the set is still a
    // server constant, still written onto the transaction by the signed-out
    // branch, and still the only thing the action can record.
    const signedOut = pageSrc.slice(
      pageSrc.indexOf("if (!session)"),
      pageSrc.indexOf("const userId"),
    );
    expect(signedOut).toContain("widgetDisplayedScopesToken(WIDGET_SIGNIN_GRANTED_SCOPES)");
    expect(actionSrc).toContain("grantedScopes: WIDGET_SIGNIN_GRANTED_SCOPES");
  });

  it("the member branch goes straight to the return step", () => {
    const memberBranch = pageSrc.slice(pageSrc.lastIndexOf("resolveOrgRoleForSession"));
    expect(memberBranch).toContain("<WidgetAuthGrant");
    expect(memberBranch).not.toContain("Continue");
  });

  it("the recorded grant comes from the server constant and nothing else", () => {
    expect(actionSrc).toContain("grantedScopes: WIDGET_SIGNIN_GRANTED_SCOPES");
    // No request-borne channel: no FormData and no body parsing. The displayed
    // set the action DOES receive is compared, never recorded — it appears only
    // in the agreement check.
    expect(actionSrc).not.toMatch(/FormData|formData/);
    expect(actionSrc).not.toMatch(/grantedScopes:\s*displayedScopes/);
  });

  it("the SERVER records what the sign-in screen displayed, and the action reads it there", () => {
    // The comparison is only trustworthy if the record cannot be removed by
    // whoever controls the popup's URL (codex rework round 1, finding 1). The
    // sign-in branch writes it onto the transaction; the action reads it off the
    // transaction and nowhere else.
    const signedOut = pageSrc.slice(
      pageSrc.indexOf("if (!session)"),
      pageSrc.indexOf("const userId"),
    );
    expect(signedOut).toContain("recordDisplayedScopesForTransaction");
    expect(signedOut).toContain("widgetDisplayedScopesToken(WIDGET_SIGNIN_GRANTED_SCOPES)");
    // The action reads the RECORD off the transaction it loaded, through the one
    // admission test both ends share.
    expect(actionSrc).toContain("screenRecordAdmitsArrival(txn,");
    // ...and the second argument is not a claim about the flow. It is this
    // arrival's NONCE, which the action immediately hashes and compares against
    // what the server stored (round 7, finding 1): there is still no request
    // field naming a scope, a displayed set or a grant.
    expect(actionSrc).toMatch(
      /issueWidgetAuthCodeAction\(\s*txnId: string,\s*screenNonce: string,\s*\)/,
    );
    expect(actionSrc).toContain("presentedNonceHash: widgetScreenNonceHash(screenNonce)");
    expect(actionSrc).not.toMatch(/displayedScopes\s*[:=]\s*screenNonce/);
    expect(pageSrc).not.toContain("&s=");
  });

  it("the URL carries a SECRET, never a statement about what was displayed", () => {
    // codex rework round 7, finding 1. The one search parameter this page reads
    // besides the transaction id is the nonce, and it enters the decision only
    // by being HASHED and compared with a stored value — the shape round 1
    // established for anything browser-held: strippable, unforgeable, and unable
    // to turn a mismatch into an admission.
    expect(pageSrc).toContain("widgetScreenNonceHash(presentedNonce)");
    expect(pageSrc).toContain("widgetScreenNonceMatches(");
    // The nonce is MINTED by the server on the hop, never invented by the page
    // out of anything the request said.
    expect(pageSrc).toContain("redirect(urlFor(mintWidgetScreenNonce()))");
    // What is ever STORED is the hash, never the value the request carried.
    expect(pageSrc).not.toMatch(/recordDisplayedScopesForTransaction\([^)]*presentedNonce[^H]/);
    // The hop is the ONLY redirect, and it happens before anything is written
    // (round 8, finding 2) — so a 307 that never lands leaves the transaction
    // claimable rather than burning its write-once record.
    expect(pageSrc.match(/^\s*redirect\(/gm)?.length).toBe(1);
    const beforeHop = pageSrc.slice(0, pageSrc.indexOf("redirect(urlFor("));
    expect(beforeHop).not.toContain("recordDisplayedScopesForTransaction(");
  });

  it("the no-screen sentinel is written only where it is PROVED, never at creation", () => {
    // codex rework round 3, finding 1. The sentinel is the one value that lets a
    // grant through without any displayed set, so where it is written IS the
    // security property: only the member branch writes it, and only behind the
    // proof that the session already existed when the transaction was created.
    const memberBranch = pageSrc.slice(pageSrc.lastIndexOf("resolveOrgRoleForSession"));
    expect(memberBranch).toContain("sessionRowPredatesTransaction(");
    expect(memberBranch).toContain("recordDisplayedScopesForTransaction(");
    expect(memberBranch).toContain("noScreenToken,");
    expect(memberBranch).toContain("widgetNoSignInScreenToken(");
    expect(memberBranch).toContain("screenRecordAdmitsArrival(record,");
    expect(memberBranch).toContain("expectedNoScreenToken: noScreenToken,");
    // ...and the sentinel the ACTION admits is derived from ITS OWN session, so
    // the two ends of the flow name the same arrival or the grant refuses
    // (rework round 5, finding 1).
    // …AND from the set THIS build would grant (cinatra#2683, codex round 1,
    // finding 1), so a sentinel earned under a smaller set — the one an older
    // node writes mid-rollout — cannot admit the larger one.
    expect(actionSrc).toContain(
      "widgetNoSignInScreenToken(\n        widgetSessionFingerprint(session.session?.id),\n        WIDGET_SIGNIN_GRANTED_SCOPES,\n      )",
    );
    // The transaction is created carrying the value that asserts NOTHING, and
    // the engine that creates it never builds a sentinel at all.
    const store = code(
      readFileSync(path.join(REPO_ROOT, "src/lib/widget-user-auth.ts"), "utf8"),
    );
    expect(store).toContain("WIDGET_SIGNIN_SCREEN_UNCLASSIFIED");
    expect(store).not.toContain("widgetNoSignInScreenToken");
    expect(store).not.toContain("(no-screen");
  });
});
