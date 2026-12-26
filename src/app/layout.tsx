import type { Metadata } from "next";
import { cookies } from "next/headers";
import localFont from "next/font/local";
import { getGoogleOAuthSettings } from "@cinatra-ai/google-oauth-connection";
import { AppShell } from "@/components/app-shell";
import { CrumbEpochProvider } from "@/components/crumb-epoch-context";
import { ViewerAdminProvider } from "@/components/crumb-epoch-context";
import { buildCanDoOptsFromSession, getAuthSession, isPlatformAdmin } from "@/lib/auth-session";
import { crumbEpoch as crumbEpochValue } from "@/lib/crumb-epoch";
import { canDo } from "@/lib/authz";
import { hasAnyBetterAuthUsers } from "@/lib/auth";
import { isRegistrationClosed, isSingleOrgMode } from "@/lib/authz/instance-mode";
import { userCanCreateTeams } from "@/lib/better-auth-db";
import { evaluateSetupGate, type SetupGateState } from "@/lib/setup-wizard";
import { getUserAccentColor } from "@/lib/accent-color-store";
import type { ExtensionAccent } from "@/lib/extension-accent";
import { Providers } from "@/app/providers";
import { STORED_MODE_MIGRATION_SCRIPT, THEME_PACK_COOKIE } from "@/lib/mode";
import { BrandingProvider } from "@/components/branding-slot";
import { readOperatorTheme } from "@/lib/theme/operator-theme-store";
import { operatorIconsOf } from "@/lib/theme/operator-theme";
import { OPERATOR_THEME_STYLE_ID, renderOperatorThemeCss, themePackOf } from "@/lib/theme/render-operator-theme";
import "./globals.css";
// drizzle-cube styles + Cinatra --dc-* overrides live inside
// `@cinatra-ai/dashboards` (the only package that declares drizzle-cube as
// a direct dep). The DashboardsClientShell loads them so they only paint when
// a dashboard route mounts.

// Cinatra is an auth-gated app where every page renders per-user DB-backed
// content — there's nothing to prerender statically. Forcing dynamic at the
// root layout skips Next's static-prerender pass (which would otherwise try
// to hit Postgres during `next build` with no DB available, e.g. inside the
// Docker image build). Pages that legitimately want static rendering can
// still override this locally with `export const dynamic = "force-static"`.
export const dynamic = "force-dynamic";

// The fonts come from files in this repository (`src/app/fonts/`, each with
// its licence), so neither the build nor a visitor sends a request to a font
// host (cinatra#4729). Each family sets one variable on the root. The pack
// picks the faces from these variables in `packages/design/src/fonts.css`:
// the default pack sets Geist and Geist Mono, the retro pack sets Inter,
// Archivo and JetBrains Mono. A component names a role (`font-sans`,
// `font-display`, `font-mono`), never a face.
//
// Only the default pack's faces are preloaded. A browser downloads a retro
// face only when the retro pack draws it.
const geist = localFont({
  src: "./fonts/geist/Geist-Variable.woff2",
  weight: "100 900",
  variable: "--font-geist",
  display: "swap",
});

const geistMono = localFont({
  src: "./fonts/geist/GeistMono-Variable.woff2",
  weight: "100 900",
  variable: "--font-geist-mono",
  display: "swap",
});

const inter = localFont({
  src: "./fonts/inter/inter-latin-wght-normal.woff2",
  weight: "100 900",
  variable: "--font-inter",
  display: "swap",
  preload: false,
});

const archivo = localFont({
  src: "./fonts/archivo/archivo-latin-wght-normal.woff2",
  weight: "100 900",
  variable: "--font-archivo",
  display: "swap",
  preload: false,
});

const jetbrainsMono = localFont({
  src: "./fonts/jetbrains-mono/jetbrains-mono-latin-wght-normal.woff2",
  weight: "100 800",
  variable: "--font-jetbrains-mono",
  display: "swap",
  preload: false,
});

const DESCRIPTION =
  "Cinatra is The Open Source Agentic Teams Workspace. Orchestrate agents, workflows, data, content, connectors, and analytics from one shared workspace.";

/** The title as shipped. Tests read the template string from this source. */
const DEFAULT_TITLE: Metadata["title"] = {
  default: "Cinatra",
  template: "%s | Cinatra",
};

/**
 * The title carries the operator's product name when the branding slot holds
 * one (cinatra#4730); the Cinatra name otherwise. The favicon of the slot
 * becomes the icon of the page; without one, Next keeps the static Cinatra
 * icons. The read is the same cached, never-throwing store read the layout
 * body uses.
 */
export async function generateMetadata(): Promise<Metadata> {
  const branding = readOperatorTheme()?.branding;
  const name = branding?.name;
  const icons = operatorIconsOf(branding);
  return {
    title: name ? { default: name, template: `%s | ${name}` } : DEFAULT_TITLE,
    description: DESCRIPTION,
    ...(icons ? { icons } : {}),
  };
}

export default async function RootLayout({
  children,
}: Readonly<{
  children: React.ReactNode;
}>) {
  // Wrap in try/catch so a transient Postgres timeout or Nango API error does
  // NOT propagate as an unhandled root-layout exception (which produces a blank
  // white page when there is no global-error.tsx to catch it). Fall back to
  // safe defaults so the app stays visible. (A root layout is not re-rendered
  // by ordinary client navigation, so "the next navigation retries" is NOT
  // true; the setup gate's own recovery is wired explicitly below.)
  // cinatra#2503 — three states, defaulting to INDETERMINATE. The old `false`
  // default meant "any failure anywhere in this try block ⇒ show the setup
  // wizard", which bounced a working instance into the `/ ↔ /setup` loop on a
  // transient DB refusal. Only a successfully-read "steps remain" redirects now.
  let setupGate: SetupGateState = "indeterminate";
  let googleOAuthSettings: { clientId?: string; clientSecret?: string } = {};
  let canCreateProjects = false;
  let canCreateTeams = false;
  let canCreateOrganizations = false;
  let isAdmin = false;
  let userAccentColor: ExtensionAccent | null = null;
  // Server-resolved nav gating.
  let singleOrg = false;
  // D7 — suppress the sign-up surface in the root AuthUIProvider when
  // registration is closed AND the instance is past bootstrap (≥1 human user).
  // Defaults to true (sign-up shown) on any resolution error so an open
  // instance never wrongly hides sign-up.
  let signUpEnabled = true;
  const hiddenNavTitles: string[] = [];
  // The notifications bell badge's approvals contribution (E8 cutover,
  // cinatra#1558, spec §IV): the viewer's Inbox-actionable approval count across
  // the ApprovalSource registry. The standalone sidebar "Approvals" nav item was
  // removed (§VII); this SAME count now rides the bell badge (combined with the
  // E6 store's unread notifications) so "what needs the viewer" — including a
  // pending approval that needs their decision — is never signal-less. Defaults
  // to 0 on any resolution error.
  let pendingApprovalsTotal = 0;
  // Session/org fence for crumb contributions (cinatra#1737) — see AppShell.
  let crumbEpoch = "anon";
  try {
    const [
      setupGateResult,
      googleOAuthSettingsResult,
      session,
      singleOrgResult,
      registrationClosedResult,
      hasUsersResult,
    ] = await Promise.all([
      // cinatra#2503 — `evaluateSetupGate()` is the ONLY member of this batch
      // that cannot reject: it converts its own read failure into the
      // `indeterminate` state internally. It used to be the only member NOT
      // guarded here, which meant a single DB blip rejected the whole
      // `Promise.all` and dropped the gate to its `false` default.
      evaluateSetupGate(),
      // Per-call .catch so one DB-dependent read failing does NOT reject the
      // whole Promise.all and discard the others. Critically, a failing
      // getGoogleOAuthSettings()/getAuthSession() must NOT wipe out the
      // CINATRA_E2E_SETUP_BYPASS-driven "complete" gate — otherwise the gate
      // falls back to its default and the app renders the first-run setup
      // wizard instead of the requested route (this is exactly what broke the
      // prod-standalone /design-fixtures pixel-diff: no DB → both reads threw →
      // Promise.all rejected → setup wizard rendered). Mirrors the existing
      // isSingleOrgMode().catch(); the post-Promise.all session reads are already
      // individually .catch-guarded below.
      getGoogleOAuthSettings().catch(() => ({})),
      getAuthSession().catch(() => null),
      isSingleOrgMode().catch(() => false),
      // Fails to CLOSED, matching the reader itself: an unreadable
      // registration setting never leaves the sign-up link advertised. A
      // failing user-count read still keeps the bootstrap path open, since
      // sign-up is only hidden once BOTH say so.
      isRegistrationClosed().catch(() => true),
      hasAnyBetterAuthUsers().catch(() => false),
    ]);
    setupGate = setupGateResult;
    googleOAuthSettings = googleOAuthSettingsResult;
    singleOrg = singleOrgResult;
    // Hide sign-up only when the instance is past bootstrap (a human exists)
    // AND registration is closed. Zero humans → always show sign-up (bootstrap).
    signUpEnabled = !(registrationClosedResult && hasUsersResult);
    if (session) {
      const canDoOpts = await buildCanDoOptsFromSession(session).catch(() => ({}));
      canCreateProjects = canDo(session, "project.create", undefined, canDoOpts);
      canCreateTeams = await userCanCreateTeams(session.user.id, session.user.role).catch(() => false);
      // Single-org mode blocks org creation for everyone (the underlying
      // scope model is untouched; create paths only).
      canCreateOrganizations = !singleOrg && canDo(session, "organization.create", undefined, canDoOpts);
      // Persisted Avatar accent falls back to null (muted-ground Avatar) when
      // the column is absent or unset.
      userAccentColor = await getUserAccentColor(session.user.id).catch(() => null);
      // Hide nav targets the actor can't read. Analytics (cost/usage metrics)
      // is admin-tier; hide for non-admins rather than relying on a 403 at
      // the page.
      if (!canDo(session, "metric.read", undefined, canDoOpts)) {
        hiddenNavTitles.push("Analytics");
      }
    } else {
      // No session — hide the admin-tier nav target.
      hiddenNavTitles.push("Analytics");
    }
    isAdmin = isPlatformAdmin(session);
    // The inbound-webhook registry moved under Configuration (cinatra#696) — it
    // no longer has its own sidebar nav title to hide. The page itself
    // (/configuration/webhooks) re-enforces with requireAdminSession().
    const orgId = session?.session?.activeOrganizationId ?? null;
    crumbEpoch = crumbEpochValue(session?.user.id, orgId);
    if (session && orgId) {
      try {
        // IMPORT-LIGHT nav registry ONLY (cinatra#1283) — never the heavy
        // `sources/registry`, whose decide/render graph (→
        // `@cinatra-ai/agents/mcp-handlers` + the client decision-action
        // components) would be compiled into EVERY route via this root layout
        // and OOM `next build`. The nav registry enumerates the same source
        // list, so the count still reflects a new source with no edit here.
        // Post-#1558 the resolved `total` feeds the BELL badge (spec §IV), not
        // a sidebar pill; `visible` is unused (the bell always renders).
        //
        // EXACTNESS BOUND (carried over verbatim from the retired sidebar pill —
        // NOT introduced here): `summary.total` is the import-light sum of each
        // available source's `counts().inbox`. For the v1 local sources the inbox
        // applies only to viewers who can decide, so total == the §IV
        // viewer-eligibility ("Needs action") count. It CAN diverge only if a
        // source begins emitting PER-ROW eligibility (a marketplace row a viewer
        // may see but not decide): the /notifications feed row-filters those out
        // of "Needs action" (`feed-view-model.ts` — both `can_approve` and
        // `can_reject` false), whereas this light inbox count cannot without
        // pulling per-row eligibility into the root-layout graph (the exact thing
        // the import-light split forbids). No source emits per-row eligibility
        // today, so the counts match now; reconciling the bell badge with the
        // feed's row-level "Needs action" once one does is E11 conformance
        // (#1561 — badge⇔feed parity), not resolvable in this layout pass.
        const [{ availableNavSources }, { summarizeApprovalsNav }] = await Promise.all([
          import("@/lib/approvals/sources/nav-registry"),
          import("@/lib/approvals/nav-summary"),
        ]);
        const viewer = { userId: session.user.id, orgId, isAdmin };
        const summary = await summarizeApprovalsNav(await availableNavSources(viewer), viewer);
        pendingApprovalsTotal = summary.total;
      } catch {
        // Soft-fail — the bell's approvals contribution stays 0.
      }
    }
  } catch (err) {
    console.error("[layout] Failed to evaluate setup or OAuth state — using defaults:", err);
    // cinatra#2503 — reaching here means something AFTER the guarded batch
    // threw. `setupGate` already holds whatever the gate resolved to (the
    // assignment is the first statement after the `Promise.all`), or stays
    // `indeterminate` if the batch itself somehow rejected. Either way this
    // path no longer manufactures a "not set up" verdict out of an error.
  }
  // Only a REAL, successfully-read "steps remain" withholds the app shell.
  // `indeterminate` renders the app rather than bouncing the user between `/`
  // and `/setup`.
  //
  // This IS a fail-open onboarding gate, deliberately, and it is worth being
  // precise about what that does and does not mean. It is not an authorization
  // decision: every app route keeps its own `requireAuthSession` /
  // `requireAdminSession` guard, and a sessionless caller is stopped there
  // exactly as before. What an unconfigured instance can get during a backend
  // blip is a shell over pages that have nothing to show — a degraded render,
  // not access it should not have.
  //
  // Nor does it self-correct on its own: a root layout is not re-rendered by an
  // ordinary client navigation, so this verdict would otherwise persist in the
  // router cache until a refresh. `setupGateIndeterminate` below hands that to
  // AppShell, which performs ONE `router.refresh()` to re-derive against a
  // (hopefully) recovered backend.
  const connectionReady = setupGate !== "incomplete";
  const setupGateIndeterminate = setupGate === "indeterminate";
  const googleEnabled = Boolean(googleOAuthSettings.clientId && googleOAuthSettings.clientSecret);

  // The operator layer (cinatra#4730): the instance's validated override set,
  // read once per request from the cached connector-config store (null when
  // nothing is stored or the row does not pass the validator). Its CSS is
  // rendered inline in <head> before first paint; with no override the style
  // element is absent and the document is unchanged.
  const operatorTheme = readOperatorTheme();
  const operatorThemeCss = renderOperatorThemeCss(operatorTheme);
  // The pack on the root (cinatra#4728): the person's own choice (a cookie, so
  // the first paint already carries it), else the instance's stored pack, else
  // the default pack, neutral.
  const personThemePack = (await cookies()).get(THEME_PACK_COOKIE)?.value ?? null;

  return (
    <html
      lang="en"
      className={`${geist.variable} ${geistMono.variable} ${inter.variable} ${archivo.variable} ${jetbrainsMono.variable}`}
      // The theme pack axis (cinatra#4727). The mode axis, `data-mode`, is
      // written by the provider in <Providers>; the pack is the person's
      // choice, else the instance's stored one (cinatra#4730), else neutral.
      data-theme={themePackOf(operatorTheme, personThemePack)}
      suppressHydrationWarning
    >
      <head>
        {/* A stored `cinatra` preference reads as `light` (cinatra#4727). This
            runs before next-themes' own inline script reads the key. */}
        <script dangerouslySetInnerHTML={{ __html: STORED_MODE_MIGRATION_SCRIPT }} />
        {operatorThemeCss ? (
          <style id={OPERATOR_THEME_STYLE_ID} dangerouslySetInnerHTML={{ __html: operatorThemeCss }} />
        ) : null}
      </head>
      <body>
        {/* The viewer's platform-admin standing, published to the whole client
            tree (cinatra#2701). It wraps <Providers> deliberately: the command
            menu and the undo-toast host mount INSIDE Providers, and both are
            producers of `/configuration` links that must not be offered to a
            non-admin. Discoverability only — the server-side gates on
            `/configuration` (S1, #2700) remain the boundary. */}
        <ViewerAdminProvider value={isAdmin}>
        <BrandingProvider value={operatorTheme?.branding ?? {}}>
        <Providers googleEnabled={googleEnabled} signUpEnabled={signUpEnabled}>
          <CrumbEpochProvider value={crumbEpoch}>
          <AppShell
            connectionReady={connectionReady}
            setupGateIndeterminate={setupGateIndeterminate}
            canCreateProjects={canCreateProjects}
            canCreateTeams={canCreateTeams}
            canCreateOrganizations={canCreateOrganizations}
            isAdmin={isAdmin}
            userAccentColor={userAccentColor}
            singleOrg={singleOrg}
            hiddenNavTitles={hiddenNavTitles}
            pendingApprovalsTotal={pendingApprovalsTotal}
            crumbEpoch={crumbEpoch}
          >
            {children}
          </AppShell>
          </CrumbEpochProvider>
        </Providers>
        </BrandingProvider>
        </ViewerAdminProvider>
      </body>
    </html>
  );
}
