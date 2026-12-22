"use client";

import Link from "next/link";
import { usePathname, useRouter } from "next/navigation";
import { Fragment, useMemo } from "react";
import { useCallback, useEffect, useRef, useState } from "react";
import { LoadingSpinner } from "@cinatra-ai/sdk-ui";
import { isChatPathname } from "@cinatra-ai/chat/chat-path-codec";
import { CreateOrganizationDialog } from "@daveyplate/better-auth-ui";
import { authClient } from "@/lib/auth-client";
import {
  getCurrentChatThreadTitle,
  CHAT_TITLE_CHANGED_EVENT,
} from "@/lib/chat-shell-bus";
import { ThemeSwitch } from "@/components/theme-switch";
import { IconButton } from "@/components/icon-button";
import { SidebarInset, SidebarProvider, SidebarTrigger } from "@/components/ui/sidebar";
import { BoundedDropdownMenuContent, BoundedPopoverContent } from "@/components/bounded-overlays";
import { Popover, PopoverTrigger } from "@/components/ui/popover";
import { Separator } from "@/components/ui/separator";
import {
  Breadcrumb,
  BreadcrumbEllipsis,
  BreadcrumbItem,
  BreadcrumbLink,
  BreadcrumbList,
  BreadcrumbPage,
  BreadcrumbSeparator,
} from "@/components/ui/breadcrumb";
import {
  PAGE_NOT_FOUND_CRUMB_LABEL,
  agentInstanceTabLabel,
  connectorRouteTabLabel,
  isConnectorDispatchPathname,
  buildBreadcrumbTrail,
  breadcrumbCrumbKey,
  humanizePathSegment,
  isIdLikeSegmentAt,
  type BreadcrumbCrumb,
  documentTitleLabelFromTrail,
  documentTitleLabelForAgentInstance,
} from "@/lib/breadcrumb-trail";
import {
  isPageNotFound,
  selectCrumbContributions,
  CRUMB_CONTRIBUTIONS_EVENT,
} from "@/lib/breadcrumb-contributions";
import { Building2, FolderKanban, MessageSquare, Play, Plus, TriangleAlert, UsersRound, Wrench } from "lucide-react";
import { toast } from "@/lib/cinatra-toast";
import { DropdownMenu, DropdownMenuItem, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";
import { Button } from "@/components/ui/button";
import { Label } from "@/components/ui/label";
import { Switch } from "@/components/ui/switch";
import { cn } from "@/lib/utils";
import {
  isTrustedEmbedOrigin,
  parseAllowedEmbedOrigins,
  sanitizeEmbedSection,
} from "@/lib/client-trust";
import { AppSidebar } from "@/components/app-sidebar";
import { ConfigurationTopbarCog } from "@/components/configuration-topbar-cog";
import {
  NotificationsBellTrigger,
  NotificationsProvider,
} from "@cinatra-ai/notifications/client";

function EmbedMessageListener() {
  useEffect(() => {
    // Trust boundary for cross-frame commands: only an allowlisted origin may
    // drive the embedded shell. Same-origin (self-embedding) is always
    // trusted; additional cross-origin embedders are declared via
    // NEXT_PUBLIC_CINATRA_EMBED_ORIGINS (build-time inlined). Without this,
    // any parent frame could force-submit the active form.
    const allowedOrigins = [
      ...(typeof window !== "undefined" ? [window.location.origin] : []),
      ...parseAllowedEmbedOrigins(process.env.NEXT_PUBLIC_CINATRA_EMBED_ORIGINS),
    ];
    function handleMessage(e: MessageEvent) {
      if (!isTrustedEmbedOrigin(e.origin, allowedOrigins)) return;
      // Defense in depth: only the immediate parent frame may command us.
      if (e.source !== window.parent) return;
      if (e.data === "cinatra:embed:submit") {
        const form = document.querySelector("form");
        if (form) {
          const btn = form.querySelector<HTMLButtonElement>('button[type="submit"]');
          if (btn) btn.click();
          else form.requestSubmit();
        }
      }
    }
    window.addEventListener("message", handleMessage);
    return () => window.removeEventListener("message", handleMessage);
  }, []);
  return null;
}

// The notifications bell is a badge + link (no flyout — retired in the E8
// cutover, cinatra#1558). The Provider (packages/notifications) owns the E6
// store poll/SSE + per-route mark-read; the BellTrigger renders the badge and
// links to `/notifications`.

function deriveDocumentTitle(pathname: string, explicitTitle?: string) {
  if (explicitTitle) {
    return `${explicitTitle} | Cinatra`;
  }

  const segments = pathname.split("/").filter(Boolean);
  if (segments.length === 0) {
    return "Personal | Cinatra";
  }

  const preferredSegment = segments[segments.length - 1] === "edit" || segments[segments.length - 1] === "new" || segments[segments.length - 1] === "review" || segments[segments.length - 1] === "send"
    ? segments.slice(-2).join(" ")
    : segments[segments.length - 1];

  return `${humanizePathSegment(preferredSegment)} | Cinatra`;
}

const pageHeaders = [
  // Pages whose layouts manage their own PageHeader component
  // only package pages that cannot yet import PageHeader remain here
  {
    match: (pathname: string) =>
      pathname === "/setup" ||
      pathname.startsWith("/setup/") ||
      pathname === "/configuration/llm/initial-setup",
    title: "Setup",
  },
  {
    match: (pathname: string) =>
      pathname === "/configuration/llm/openai-skills" ||
      pathname === "/configuration/apps/openai-skills",
    title: "OpenAI API Skills",
  },
  {
    match: (pathname: string) =>
      pathname === "/configuration/llm/gmail" ||
      pathname === "/configuration/apps/gmail",
    title: "Google OAuth",
  },
  {
    match: (pathname: string) =>
      pathname === "/configuration/llm/apollo" ||
      pathname === "/configuration/apps/apollo",
    title: "Apollo API",
  },
];

/**
 * How long the shell waits before re-deriving an INDETERMINATE setup gate
 * (cinatra#2503). Long enough that a container still warming up has a chance to
 * answer, short enough that a user does not sit in a fail-open shell.
 */
export const SETUP_GATE_RETRY_MS = 3_000;

/**
 * Recover from an INDETERMINATE setup gate (cinatra#2503).
 *
 * When the root layout could not read setup completeness it renders the shell
 * (fail-open) rather than bouncing the user to `/setup`, which is what the
 * `/ ↔ /setup` loop was. But a root layout is not re-rendered by ordinary
 * client navigation, so that guess would persist in the router cache until a
 * hard reload. One `router.refresh()` re-runs it against a backend that has
 * very likely recovered by then.
 *
 * Fires at most ONCE: an unconditional refresh against a still-broken backend
 * would be a poll loop, and trading a redirect loop for a request loop is not a
 * fix. One retry, then the operator's own reload.
 *
 * The ref is claimed INSIDE the timer, not when the timer is scheduled. Under
 * StrictMode's simulated remount the effect runs, is cleaned up (cancelling the
 * timer), then runs again — a schedule-time claim would be spent by the
 * cancelled first pass and the second pass would bail, so the refresh would
 * never happen at all. Claiming it at fire time also returns the retry when a
 * cleanup comes from a dependency change rather than consuming it.
 *
 * Exported so the behavior is testable without mounting the whole shell.
 */
export function useSetupGateRecovery(
  indeterminate: boolean,
  refresh: () => void,
  delayMs: number = SETUP_GATE_RETRY_MS,
): void {
  const refreshed = useRef(false);
  useEffect(() => {
    if (!indeterminate || refreshed.current) return;
    const timer = setTimeout(() => {
      if (refreshed.current) return;
      refreshed.current = true;
      refresh();
    }, delayMs);
    return () => clearTimeout(timer);
  }, [indeterminate, refresh, delayMs]);
}

/**
 * A FRESH, server-side answer to "is setup complete?" (cinatra#2544).
 *
 *   `pending`     — not asked yet, or the answer is still in flight.
 *   `complete`    — the server read the gate and it is complete.
 *   `incomplete`  — the server read the gate and steps genuinely remain.
 *   `unavailable` — no usable answer (transport failure, non-2xx, or the
 *                   server's own gate came back `indeterminate`). Deliberately
 *                   NOT folded into `incomplete`: that conflation is the whole
 *                   family of bugs #2503 and this issue belong to.
 */
export type SetupGateConfirmation = "pending" | "complete" | "incomplete" | "unavailable";

/**
 * The fresh-state endpoint the shell reconciles against. Already public in the
 * auth route guard (src/lib/auth-route-guard.ts) and already derives the SAME
 * gate the root layout does — this is the reconciliation source the #2544
 * report points at, not a new surface.
 */
export const SETUP_GATE_STATUS_PATH = "/api/app/route-guard-status";

/** Default transport for {@link useSetupRedirectGate}; injected in tests. */
export async function fetchSetupGateConfirmation(
  signal: AbortSignal,
): Promise<Exclude<SetupGateConfirmation, "pending">> {
  try {
    const response = await fetch(SETUP_GATE_STATUS_PATH, {
      signal,
      cache: "no-store",
      credentials: "same-origin",
      headers: { accept: "application/json" },
    });
    if (!response.ok) return "unavailable";
    const body: unknown = await response.json();
    const gate = (body as { setupGate?: unknown } | null)?.setupGate;
    // Only the two DETERMINATE states are answers. `indeterminate`, a missing
    // field (an older server), or anything unexpected is "could not find out".
    return gate === "complete" || gate === "incomplete" ? gate : "unavailable";
  } catch {
    return "unavailable";
  }
}

/**
 * Decide whether the shell may act on `connectionReady` (cinatra#2544).
 *
 * THE DEFECT. `connectionReady` is a SERVER SNAPSHOT taken during the last full
 * document load. The App Router does not re-render a root layout on client
 * (soft) navigation, so the shell keeps that value for the life of the
 * document. At the end of onboarding it is reliably WRONG: the layout last
 * rendered while setup was genuinely incomplete, setup then completed, and
 * every subsequent client navigation still hands the shell `false`.
 *
 * That stale `false` IS the loop:
 *   /chat → shell reads stale false → router.replace("/setup")
 *         → /setup re-derives FRESH, reads "complete", redirect("/")
 *         → /    → redirect("/chat")
 *         → shell reads the same stale false → …forever
 * Only a full reload re-runs the layout, which is exactly the reported
 * "it fixes itself after a hard refresh".
 *
 * WHY #2503 DID NOT COVER IT. #2503 stopped an ERRORED read from being spelled
 * "incomplete" and re-derives an `indeterminate` gate once
 * ({@link useSetupGateRecovery}). Both halves are about a gate that was never
 * determinate. This snapshot was perfectly correct when taken; it just went
 * stale — the ordinary end of onboarding, no backend fault anywhere.
 *
 * THE RULE. The snapshot is a FIRST-PAINT HINT; it is never the redirect
 * authority. Before the shell bounces anyone to `/setup` it asks the server for
 * a fresh verdict, and that verdict decides:
 *
 *   pending      → withhold the shell (the existing interstitial), redirect
 *                  nothing. One round trip, and only on the path that was
 *                  about to redirect anyway.
 *   complete     → the snapshot is stale. NEVER redirect; repair the snapshot
 *                  with a single `router.refresh()` so the layout stops lying
 *                  to everything downstream.
 *   incomplete   → a fresh, authoritative "steps remain". Redirect, as before.
 *   unavailable  → could not find out. Redirect ONCE PER DOCUMENT, then fall
 *                  open. The single redirect keeps the wizard reachable on a
 *                  first run whose probe merely hiccuped (the primary flow);
 *                  refusing the SECOND one is what makes a loop impossible,
 *                  because a loop needs at least two bounces.
 *
 * COST. Nothing is asked on an ordinary navigation: the probe fires only while
 * the snapshot says "not ready" AND the route is not a setup route — i.e. only
 * where the old code was already about to redirect. A healthy, set-up instance
 * makes zero extra requests.
 *
 * STALENESS OF THE CONFIRMATION ITSELF. The answer is dropped whenever the
 * predicate goes false — which includes every visit to `/setup`. Without that
 * reset the hook would cache "incomplete" from BEFORE the wizard ran and
 * rebuild the very loop it exists to prevent the moment the user finished.
 *
 * NOT COVERED, on purpose: the mirror case (a stale `ready` snapshot on an
 * instance that has since become incomplete). Detecting it would mean probing
 * on every navigation, and it does not loop — the app's own per-route guards
 * still apply, and the next full load re-derives.
 *
 * Exported so the behavior is testable without mounting the whole shell.
 */
export function useSetupRedirectGate(
  snapshotSaysIncomplete: boolean,
  actions: { replaceToSetup: () => void; refresh: () => void },
  confirm: (
    signal: AbortSignal,
  ) => Promise<Exclude<SetupGateConfirmation, "pending">> = fetchSetupGateConfirmation,
): { confirmation: SetupGateConfirmation; withholdShell: boolean } {
  const [confirmation, setConfirmation] = useState<SetupGateConfirmation>("pending");
  // Per-DOCUMENT, never reset: the one-shot that makes an unconfirmable gate
  // terminate instead of bouncing.
  const unconfirmedRedirectSpent = useRef(false);
  // Per-DOCUMENT, never reset: repairing the snapshot once is enough, and an
  // unguarded refresh against a disagreeing server would be a request loop.
  const snapshotRepaired = useRef(false);

  const { replaceToSetup, refresh } = actions;

  // Drop the answer the moment the episode ends — the shell went ready, or the
  // route became a setup route. See STALENESS above: a verdict cached from
  // BEFORE the wizard ran rebuilds the exact loop this hook exists to prevent.
  //
  // Adjusted DURING RENDER, React's own pattern for "reset state when an input
  // changes", not in an effect: an effect would commit the stale verdict for
  // one paint first — long enough for the act-on-the-verdict effect below to
  // fire a redirect off it.
  const [episode, setEpisode] = useState(snapshotSaysIncomplete);
  if (episode !== snapshotSaysIncomplete) {
    setEpisode(snapshotSaysIncomplete);
    setConfirmation("pending");
  }

  // Ask, once per "the snapshot wants to redirect" episode.
  useEffect(() => {
    if (!snapshotSaysIncomplete) return;
    if (confirmation !== "pending") return;
    const controller = new AbortController();
    let cancelled = false;
    void confirm(controller.signal).then((result) => {
      // The state guard, not a ref claimed at call time: under StrictMode the
      // first pass is cleaned up (aborted) before it can resolve, so a
      // schedule-time claim would be spent by a request whose answer never
      // arrives and the second pass would bail forever (the #2503 trap).
      if (cancelled) return;
      setConfirmation(result);
    });
    return () => {
      cancelled = true;
      controller.abort();
    };
  }, [snapshotSaysIncomplete, confirmation, confirm]);

  // Act on the verdict.
  useEffect(() => {
    if (!snapshotSaysIncomplete) return;
    if (confirmation === "incomplete") {
      replaceToSetup();
      return;
    }
    if (confirmation === "unavailable" && !unconfirmedRedirectSpent.current) {
      unconfirmedRedirectSpent.current = true;
      replaceToSetup();
      return;
    }
    if (confirmation === "complete" && !snapshotRepaired.current) {
      snapshotRepaired.current = true;
      refresh();
    }
  }, [snapshotSaysIncomplete, confirmation, replaceToSetup, refresh]);

  // The shell is withheld only while a redirect is genuinely expected: the
  // verdict is still in flight, or it came back as a real "steps remain". A
  // confirmed `complete` renders the app immediately — waiting on the refresh
  // would show "Redirecting to setup…" to someone who is NOT being redirected.
  //
  // `unavailable` also renders rather than withholding. Its one-shot redirect
  // may still fire from the effect above (a brief flash of the shell before it
  // lands on /setup), and that is the deliberate trade: deriving the withhold
  // from the spent-latch would mean READING A REF DURING RENDER, whose value
  // React is free to disagree with across a re-render — a much worse property
  // than a flash on a degraded first run.
  const withholdShell =
    snapshotSaysIncomplete && (confirmation === "pending" || confirmation === "incomplete");

  return { confirmation, withholdShell };
}

/**
 * The widget sign-in popup (cinatra#2674 follow-up). A 460×680 top-level window
 * the embed frame opens on the Cinatra origin to complete the credential
 * exchange; NOT a page of the app.
 */
export const WIDGET_AUTH_POPUP_PATH = "/widget-auth";

/** The MCP OAuth handshake pages, driven by external MCP clients. */
export function isMcpHandshakePathname(pathname: string): boolean {
  return (
    pathname.startsWith("/api/mcp/auth/") ||
    pathname.startsWith("/api/mcp/account/") ||
    pathname === "/api/mcp/consent"
  );
}

/**
 * WHICH PATHNAMES RENDER WITHOUT THE APP SHELL — no sidebar, no topbar, no
 * breadcrumbs, no notifications bell. Exported as a pure function so both
 * contexts can be pinned by a test that does not have to mount the whole shell.
 *
 * EVERY ARM IS A PATHNAME. Nothing here reads a query parameter, a header or any
 * other request-borne value, and that is the anti-spoof property: no URL a
 * caller can construct turns an ordinary app route into a chromeless one, and
 * none turns `/sign-in` into anything other than what it already is. (The one
 * remaining query-driven bypass, the LEGACY `?embed=1` section-embed mode, is
 * composed at the call site and predates this; it is not reachable from any
 * route below.)
 */
export function bypassesAppShellForPathname(pathname: string): boolean {
  return (
    // Auth surfaces — these already rendered chromeless before the widget popup
    // joined the list, and this function must keep them byte-identical.
    pathname === "/permissions" ||
    pathname.startsWith("/permissions/") ||
    pathname === "/sign-in" ||
    pathname === "/sign-up" ||
    isMcpHandshakePathname(pathname) ||
    // The first-run setup wizard owns its own frame.
    pathname === "/setup" ||
    pathname.startsWith("/setup/") ||
    // cinatra#1221 S5 Lane B (§2/§3) — the Cinatra-served embed page is framed by
    // a cross-origin CMS as the SOLE AG-UI session owner. It MUST render
    // CHROMELESS: no sidebar/topbar and no user-derived shell state. Its own
    // hardened postMessage bridge (embed-bridge.client) is the ONLY parent<->frame
    // channel. Bypassing the shell keeps the page dataless before its bootstrap
    // (identical posture to the other bypassed public pages).
    pathname === "/embed/assistant" ||
    // cinatra#2566 (epic #2564 S2) — the review-target ISLAND is a same-origin,
    // authenticated, display-only document embedded INSIDE a review card. It is a
    // fragment, not a page, and a sidebar inside a card's iframe would be
    // nonsense. It is NOT public — the bypass is presentation only; the island's
    // own session + per-row access checks are what authorize it.
    pathname === "/lifecycle/review-island" ||
    // cinatra#4731. The theme builder's PREVIEW FRAME is the design fixtures
    // page as a same-origin document inside the appearance screen, which paints
    // the draft palette into it. A sidebar inside that frame would be a second
    // app inside the first. NOT public: the page carries its own
    // requireAdminSession gate, and the bypass is presentation only.
    pathname === "/configuration/appearance/preview" ||
    // OWNER RULING 2026-08-13 — the widget sign-in popup shows the sign-in form
    // and nothing else. A sidebar, a breadcrumb bar and a notifications bell
    // inside a login window are chrome for an app the person is not in yet, and
    // the bell links somewhere the popup must never navigate.
    //
    // Keyed on the pathname of a DEDICATED route. `/sign-in` is a different route
    // and no query a caller appends to it reaches this arm; `/widget-auth` cannot
    // serve the normal app sign-in, because the page renders nothing but a
    // neutral error card unless `?txn=` resolves to a live, SERVER-HELD
    // transaction created by `/api/widget-auth/frame/init`. The flow marker is
    // server-verified before any sign-in surface renders at all; this arm only
    // decides whether the shell wraps it.
    pathname === WIDGET_AUTH_POPUP_PATH
  );
}

export function AppShell({
  children,
  connectionReady,
  setupGateIndeterminate = false,
  canCreateProjects = false,
  canCreateTeams = false,
  canCreateOrganizations = false,
  isAdmin = false,
  userAccentColor = null,
  singleOrg = false,
  hiddenNavTitles,
  pendingApprovalsTotal = 0,
  crumbEpoch = "anon",
}: {
  children: React.ReactNode;
  connectionReady: boolean;
  /**
   * cinatra#2503 — the root layout could not determine setup completeness (a
   * backend read failed), so `connectionReady` above is a fail-OPEN guess
   * rather than a verdict. A root layout is not re-rendered by ordinary client
   * navigation, so that guess would otherwise sit in the router cache until a
   * hard reload; this flag triggers ONE re-derivation instead.
   */
  setupGateIndeterminate?: boolean;
  canCreateProjects?: boolean;
  canCreateTeams?: boolean;
  canCreateOrganizations?: boolean;
  isAdmin?: boolean;
  userAccentColor?: import("@/lib/extension-accent").ExtensionAccent | null;
  // Server-resolved nav gating.
  singleOrg?: boolean;
  hiddenNavTitles?: string[];
  /**
   * Session/org fence for crumb contributions (cinatra#1737): resolved
   * server-side in layout.tsx as `<userId>:<activeOrgId>`. A parked crumb
   * snapshot from another session or org is never applied — the layout
   * re-renders on org switch/login, handing this a new value.
   */
  crumbEpoch?: string;
  /**
   * The viewer's Inbox-actionable approval count across the ApprovalSource
   * registry (resolved server-side in layout.tsx). Feeds the notifications bell
   * badge's approvals contribution (spec §IV) — the standalone sidebar Approvals
   * pill was removed in the E8 cutover (cinatra#1558) and this count moved to the
   * bell. 0 when not signed in / no org / every source reports 0.
   */
  pendingApprovalsTotal?: number;
}) {
  const pathname = usePathname();
  const router = useRouter();
  authClient.useSession();
  // The pathname-keyed chromeless surfaces — auth pages, the MCP handshake, the
  // setup wizard, the embed frame, the review island and the widget sign-in
  // popup — live in `bypassesAppShellForPathname` above, where each arm carries
  // its own reason. The two flags below are the ones OTHER code in this
  // component still needs individually.
  const isMcpHandshakePath = isMcpHandshakePathname(pathname);
  const isEmbedAssistantPath = pathname === "/embed/assistant";
  const [isEmbedMode] = useState(() => {
    if (typeof window !== "undefined") {
      return new URLSearchParams(window.location.search).get("embed") === "1";
    }
    return false;
  });
  // Harden against a caller appending `?embed=1` to the embed URL: the LEGACY
  // section-embed mode + its `cinatra:embed:submit` message listener must NEVER
  // activate on /embed/assistant (its own hardened bridge is the only channel).
  // The path still bypasses the shell (below) via isEmbedAssistantPath regardless.
  const legacyEmbedMode = isEmbedMode && !isEmbedAssistantPath;
  // The notifications bell (badge + link) reads the E6 store via
  // <NotificationsProvider>.
  const [devToolsOpen, setDevToolsOpen] = useState(false);
  const [bypassSetupStepGates, setBypassSetupStepGates] = useState(() =>
    typeof window !== "undefined" && window.localStorage.getItem("__cinatra_dev_bypass_step_gates") === "true",
  );
  const [developmentToolsPending, setDevelopmentToolsPending] = useState(false);
  const [developmentToolsMessage, setDevelopmentToolsMessage] = useState<string | null>(null);
  // The skills Library tab owns repository recreation state.
  const [createOrganizationOpen, setCreateOrganizationOpen] = useState(false);
  const [defaultLlmProvider, setDefaultLlmProvider] = useState<string | null>(null);
  const [llmProviderPending, setLlmProviderPending] = useState(false);
  const [scrollOffset, setScrollOffset] = useState(0);
  const [chatThreadTitle, setChatThreadTitle] = useState<string | null>(null);
  // Broadcast page title (from <PageHeader>) for the breadcrumb leaf crumb.
  const [pageTitle, setPageTitle] = useState<{ title: string; pathname: string } | null>(null);
  // Crumb-contributions bus version (cinatra#1737): bumped by the changed
  // event; the selection itself is computed in the memo below (the bus holds
  // the parked snapshot, so a consumer mounting late still sees it).
  const [crumbBusVersion, setCrumbBusVersion] = useState(0);
  const pageContentRef = useRef<HTMLDivElement | null>(null);

  const isSetupPath =
    pathname === "/permissions" ||
    pathname.startsWith("/permissions/") ||
    pathname === "/sign-in" ||
    pathname === "/sign-up" ||
    pathname === "/setup" ||
    pathname.startsWith("/setup/") ||
    pathname === "/configuration/llm/initial-setup" ||
    pathname === "/configuration/llm/openai" ||
    pathname === "/configuration/apps/openai" ||
    isMcpHandshakePath;
  // cinatra#2544 — the NAME says what this is: a snapshot-derived SUSPICION,
  // not a verdict. `connectionReady` is whatever the root layout resolved at
  // the last full document load, and a root layout is not re-rendered by client
  // navigation, so after onboarding completes this is reliably a stale `false`.
  // `useSetupRedirectGate` below confirms it against the server before anyone
  // is bounced anywhere.
  const snapshotSaysSetupIncomplete = !connectionReady && !isSetupPath;
  const activeHeader = pageHeaders.find((entry) => entry.match(pathname));
  const hideShellPageHeader = pathname === "/chat" || pathname.startsWith("/chat/");
  const shouldBypassShell = bypassesAppShellForPathname(pathname) || isEmbedMode;

  useEffect(() => {
    const onScroll = () => setScrollOffset(document.body.scrollTop || document.documentElement.scrollTop);
    document.addEventListener("scroll", onScroll, { passive: true });
    return () => document.removeEventListener("scroll", onScroll);
  }, []);

  useEffect(() => {
    // Seed from the bus FIRST: ChatPage (a descendant) publishes its thread
    // title in a commit-phase effect that runs BEFORE this ancestor effect,
    // so on a direct-load of /chat/<uuid> the one-shot event is already gone
    // by the time this listener attaches. Reading the parked value captures
    // it; the listener then keeps the breadcrumb live for fresh-create +
    // thread-switch.
    setChatThreadTitle(getCurrentChatThreadTitle());
    function handleTitleChanged(e: Event) {
      const detail = (e as CustomEvent<{ title: string | null }>).detail;
      setChatThreadTitle(detail.title);
    }
    window.addEventListener(CHAT_TITLE_CHANGED_EVENT, handleTitleChanged);
    return () => window.removeEventListener(CHAT_TITLE_CHANGED_EVENT, handleTitleChanged);
  }, []);

  useEffect(() => {
    function handlePageTitle(e: Event) {
      const detail = (e as CustomEvent<{ title: string | null; pathname: string }>).detail;
      if (detail.title) {
        setPageTitle({ title: detail.title, pathname: detail.pathname });
      } else {
        // Only clear if the unmounting page is still the active one — guards
        // against an old page's cleanup nulling the incoming page's title.
        setPageTitle((prev) => (prev && prev.pathname === detail.pathname ? null : prev));
      }
    }
    window.addEventListener("cinatra:page:title", handlePageTitle);
    return () => window.removeEventListener("cinatra:page:title", handlePageTitle);
  }, []);

  // Crumb contributions (cinatra#1737): the ONE channel for entity-name
  // resolution across every crumb — replaces the former agent instance-name
  // fetch + `cinatra:agent:name-changed` event pair (two divergent writers).
  // The gated route publishes; this consumer seeds from the parked snapshot
  // and stays live via the changed event.
  useEffect(() => {
    const onCrumbsChanged = () => setCrumbBusVersion((v) => v + 1);
    window.addEventListener(CRUMB_CONTRIBUTIONS_EVENT, onCrumbsChanged);
    // Effects run bottom-up: descendant publisher islands fire before this
    // ancestor subscribes, so seed once to pick up the already-parked
    // snapshot instead of waiting for the next publication.
    onCrumbsChanged();
    return () => window.removeEventListener(CRUMB_CONTRIBUTIONS_EVENT, onCrumbsChanged);
  }, []);

  const crumbContributions = useMemo(
    () => selectCrumbContributions(pathname, crumbEpoch),
    // crumbBusVersion invalidates the memo when the bus content changes.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [pathname, crumbEpoch, crumbBusVersion],
  );

  // The 404 boundary's own mark (cinatra#2934, fix leg 10) — read off the same
  // bus, and invalidated by the same version counter the contributions are.
  const pageNotFound = useMemo(
    () => isPageNotFound(pathname),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [pathname, crumbBusVersion],
  );

  const breadcrumbSegments = useMemo<BreadcrumbCrumb[]>(
    () =>
      buildBreadcrumbTrail(pathname, {
        pageTitle,
        chatThreadTitle,
        contributions: crumbContributions,
        notFound: pageNotFound,
      }),
    [pathname, chatThreadTitle, pageTitle, crumbContributions, pageNotFound],
  );

  const refreshRoute = useCallback(() => router.refresh(), [router]);
  const replaceToSetup = useCallback(() => router.replace("/setup"), [router]);
  // cinatra#2544 — the shell no longer redirects off the layout snapshot. It
  // confirms with the server first; a stale `false` (the ordinary end of
  // onboarding) resolves to "complete" and never bounces. See the hook.
  const setupRedirectActions = useMemo(
    () => ({ replaceToSetup, refresh: refreshRoute }),
    [replaceToSetup, refreshRoute],
  );
  const { withholdShell: requiresSetupRedirect } = useSetupRedirectGate(
    snapshotSaysSetupIncomplete,
    setupRedirectActions,
  );

  // cinatra#2503 — recover from an INDETERMINATE setup gate (see the hook).
  useSetupGateRecovery(setupGateIndeterminate, refreshRoute);

  useEffect(() => {
    // A /chat thread route (cinatra#1878 W3): the URL now carries
    // `/chat/<vendor>/<slug>[/<instance>]/<titleSlug>`, so the old UUID regex is
    // retired. `chatThreadTitle` is published over the chat bus ONLY while a
    // thread is active, so gating the document-title override on it keeps a
    // new/empty chat (no title) on the route's own "Chat" tab title.
    const isChatThread = isChatPathname(pathname);
    const segments = pathname.split("/").filter(Boolean);
    // THE AGENT INSTANCE'S OWN LABEL (cinatra#2809): read through the trail's
    // own rule, so the tab mirrors the trail on the bare tree and under every
    // scope base alike. A null leaves the title to the branches below. This
    // reader REPLACES the pair this branch carried (the published-contribution
    // label and the trail reader beside it): it reads the very trail already
    // drawn above the page, guards the id abbreviation the same way, and does
    // it under every scope base rather than the bare tree alone — so cinatra#2934
    // fix leg 9's rule (the tab mirrors the trail's LEAF, never the run's name
    // on a sub-route) is the rule it applies.
    // THE ID GUARD STANDS IN FRONT OF THE LEAF (forward resolution, main
    // merged). Main's reader gave this branch the scope bases and reads the
    // trail's own leaf, which is the rule this slice wanted. What it does not
    // carry is this slice's second rule — the drawing's "an id-bearing route
    // never shows a raw id in the tab", under which the eight characters of an
    // id and an ellipsis are still an id. So the leaf is read through the one
    // guarded helper, which answers null where nothing can be said without an
    // identifier and leaves the route's own server title standing.
    const agentLabel = agentInstanceTabLabel(pathname, breadcrumbSegments);
    const agentTabLabel =
      agentLabel === null
        ? null
        : documentTitleLabelForAgentInstance(agentLabel, breadcrumbSegments);
    const connectorLabel = connectorRouteTabLabel(pathname, crumbContributions);
    let resolved: string | null = null;
    if (pageNotFound) {
      // A PAGE THAT IS NOT FOUND HAS NO HIERARCHY (cinatra#2934, fix leg 11).
      // Its trail is the single crumb "Page not found", so the tab is that one
      // word too - before every branch below, because none of them can name a
      // page the reader never reached.
      resolved = `${PAGE_NOT_FOUND_CRUMB_LABEL} | Cinatra`;
    } else if (isChatThread && chatThreadTitle) {
      resolved = `${chatThreadTitle} | Cinatra`;
    } else if (agentTabLabel) {
      resolved = `${agentTabLabel} | Cinatra`;
    } else if (connectorLabel) {
      resolved = `${connectorLabel} | Cinatra`;
    } else if (isConnectorDispatchPathname(pathname)) {
      // Until the server-authorized publisher lands, preserve its metadata.
      // Neither the selected tab nor a raw connector slug is a title source.
      resolved = null;
    } else if (segments.some((_seg, i) => isIdLikeSegmentAt(segments, i))) {
      // Id-bearing route (cinatra#1737): the gate-repeating `generateMetadata`
      // on the route owns the tab title — clobbering it here would replace a
      // correct server title with humanized hex. Deliberately no write. Read
      // by position (cinatra#4295): a seed scope id (`/teams/team-rob-hardware`)
      // counts, a seed-shaped slug at any other position does not.
      resolved = null;
    } else {
      // THE TAB MIRRORS THE RESOLVED TRAIL HERE TOO (cinatra#2934, fix leg 11).
      // This branch derived its own words from the PATH, which is a second
      // reading of the same route and drifts from the first the moment the two
      // disagree: on the run-starting page the trail appends the page's own
      // title beneath the area crumb ("Agents > Agent run") while the derived
      // word stayed the area segment ("Agents"), and the proof round measured
      // exactly that. So the trail already drawn above the page decides, and the
      // path-derived word remains only as the floor for a trail with nothing
      // safe to say.
      const mirrored = documentTitleLabelFromTrail(breadcrumbSegments);
      resolved = mirrored
        ? `${mirrored} | Cinatra`
        : deriveDocumentTitle(pathname, activeHeader?.title);
    }
    if (!resolved) return;
    const apply = () => {
      if (document.title !== resolved) document.title = resolved;
    };
    apply();
    // THE ROUTE'S OWN METADATA CAN LAND AFTER US (cinatra#2809). On a client
    // transition — the launch redirect above all, which replaces the launcher
    // address with the created instance's own — React commits the route's
    // `<title>` from `generateMetadata` after this effect has already run, and
    // the resolved title we just wrote is replaced by the route's generic one
    // while the trail beside it goes on naming the run. The tab has to keep
    // mirroring the trail, so re-assert when that commit lands. The guard above
    // makes the re-assert a no-op once the two agree, so this cannot loop.
    const head = document.head;
    if (!head || typeof MutationObserver === "undefined") return;
    const observer = new MutationObserver(apply);
    observer.observe(head, { childList: true, subtree: true, characterData: true });
    return () => observer.disconnect();
  }, [activeHeader?.title, pathname, chatThreadTitle, breadcrumbSegments, crumbContributions, pageNotFound]);

  // <NotificationsProvider> (packages/notifications) owns the E6 store's
  // polling / SSE / per-route mark-read that feed the bell badge.

  if (requiresSetupRedirect) {
    // Show a minimal loading screen instead of a blank page. Returning null
    // here produces a completely blank/white page during that brief window,
    // which users report as "the entire app disappearing". A visible state is
    // better UX and also makes it easier to diagnose if the redirect fails.
    //
    // cinatra#2544 — this now also covers the round trip that CONFIRMS the
    // redirect (the `pending` verdict). It is deliberately still the same
    // interstitial: a redirect is what the shell currently expects, and a
    // second distinct "checking…" screen would flash for one RTT. The window
    // ends either in the redirect this text promises, or — when the snapshot
    // turns out to be stale — in the app rendering with no navigation at all.
    return (
      <div
        style={{
          display: "flex",
          alignItems: "center",
          justifyContent: "center",
          height: "100vh",
          background: "var(--background, #fff)",
          color: "var(--foreground, #000)",
          fontFamily: "system-ui, sans-serif",
          fontSize: "0.875rem",
          opacity: 0.6,
        }}
      >
        Redirecting to setup…
      </div>
    );
  }

  if (shouldBypassShell) {
    // Section-level embedding: ?embed=1&section=audience shows only that section.
    // The raw param is only interpolated into the <style> selector below after
    // sanitizeEmbedSection() confirms it is a plain identifier — otherwise a
    // crafted value could break out of the selector and inject style rules.
    const rawEmbedSection = legacyEmbedMode && typeof window !== "undefined"
      ? new URLSearchParams(window.location.search).get("section")
      : null;
    const embedSection = sanitizeEmbedSection(rawEmbedSection);
    // A section was explicitly requested but did not pass sanitization: fail
    // closed (hide the section content) rather than falling through to showing
    // the whole embed.
    const embedSectionInvalid = rawEmbedSection !== null && embedSection === null;

    return (
      <>
        {legacyEmbedMode && (
          <>
            <style>{`
              body { background: white !important; overflow-x: hidden !important; }
              main { padding: 0.75rem !important; min-height: auto !important; }
            `}</style>
            <EmbedMessageListener />
          </>
        )}
        {embedSection && (
          <style>{`
            /* Hide everything by default in section embed mode */
            main > * { display: none !important; }
            /* But show the form/container that has our target section */
            main > *:has([data-section="${embedSection}"]) { display: block !important; }
            /* Inside that container, hide all siblings of the target */
            [data-section] { display: none !important; }
            [data-section="${embedSection}"] { display: block !important; }
            /* Hide page chrome: titles, tabs, step nav, submit buttons, nav links */
            [data-embed-hide] { display: none !important; }
            form > button[type="submit"] { display: none !important; }
            a[href*="choose-recipients"] { display: none !important; }
            a[href*="provide-context"] { display: none !important; }
            /* Hide step navigation cards */
            [class*="step-navigation"], nav { display: none !important; }
          `}</style>
        )}
        {embedSectionInvalid && (
          <style>{`
            /* Invalid section request: fail closed — hide all section content
               and page chrome instead of revealing the full embed. */
            [data-section] { display: none !important; }
            [data-embed-hide] { display: none !important; }
            form > button[type="submit"] { display: none !important; }
          `}</style>
        )}
        {children}
      </>
    );
  }

  // <NotificationsBellTrigger> derives the unread badge count from the E6 store
  // and links to `/notifications` (`packages/notifications/notifications-provider.tsx`).

  // The /configuration/skills Library tab owns the Recreate-Library action.

  async function purgeAPILogs() {
    setDevelopmentToolsPending(true);
    setDevelopmentToolsMessage(null);

    try {
      const response = await fetch("/api/development/logs", {
        method: "DELETE",
        headers: {
          Accept: "application/json",
        },
      });
      const payload = (await response.json().catch(() => null)) as { error?: string } | null;
      if (!response.ok) {
        throw new Error(payload?.error || "Unable to purge API logs.");
      }
      setDevelopmentToolsMessage("API logs purged.");
      router.refresh();
    } catch (error) {
      setDevelopmentToolsMessage(error instanceof Error ? error.message : "Unable to purge API logs.");
    } finally {
      setDevelopmentToolsPending(false);
    }
  }

  async function handleSwitchProvider(provider: "openai" | "anthropic") {
    setLlmProviderPending(true);
    try {
      const res = await fetch("/api/admin/default-llm-provider", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ provider }),
      });
      if (res.ok) {
        setDefaultLlmProvider(provider);
        toast.success("Default LLM provider saved.");
      } else {
        toast.error("Could not save the default LLM provider.");
      }
    } catch {
      toast.error("Could not save the default LLM provider.");
    } finally {
      setLlmProviderPending(false);
    }
  }

  return (
    <NotificationsProvider approvalsNeedsActionCount={pendingApprovalsTotal}>
    {/* NotificationsProvider owns two now-decoupled concerns: the public
        NotificationContext (consumed by useNotify() purely to fire form-save
        toasts — it no longer writes any bell-visible state) and the E6 client
        store (server-polled/SSE rows). The bell badge below combines the store's
        derived unread count with the server-resolved actionable-approvals count
        (approvalsNeedsActionCount) so "what needs the viewer" — including a
        pending approval decision — is always signalled (spec §IV).
        It is only provided in the main shell path — bypass/redirect paths
        do not render forms that call useNotify(). */}
    <SidebarProvider>
      <AppSidebar
        connectionReady={connectionReady}
        userAccentColor={userAccentColor}
        singleOrg={singleOrg}
        hiddenNavTitles={hiddenNavTitles}
      />
      <SidebarInset className="min-w-0">
        {/* Spacer: pushes the sticky header (and all page content) into normal flow
            below the impersonation banner so the flow position matches the visual sticky position. */}
        <div aria-hidden style={{ height: "var(--banner-height, 0px)" }} className="shrink-0" />
        <header
          data-testid="app-shell-topbar"
          style={{ top: "var(--banner-height, 0px)" }}
          className={cn(
            "sticky z-[140] h-16 w-full border-b border-sidebar-border bg-background transition-shadow",
            scrollOffset > 10 ? "shadow-sm" : "shadow-none",
          )}
        >
          {/* cinatra#1284: the top-bar chrome anchors at the true viewport edges,
              NOT the centred max-w-7xl content stage (reverses #1091 / PR #1153,
              per owner direction). The control row spans the full available width
              (the SidebarInset area = viewport minus the persistent sidebar) with
              only the standard edge gutters (px-5 → sm:px-8): the left element sits
              flush to the far-left edge + gutter, the right element flush to the
              far-right edge − gutter, independent of the content cap. The header
              itself stays full-bleed (border-b spans edge to edge). Content BELOW
              the bar keeps its capped/centred max-w-7xl stage (unchanged). */}
          <div
            data-testid="app-shell-topbar-row"
            className="flex h-full w-full items-center gap-3 px-5 sm:gap-4 sm:px-8"
          >
            {/* cinatra#2934 — the drawing names the top-bar's left element and
                it is this one: "The breadcrumb is the top-bar's left element
                and moves with the bar — it anchors at that far-left edge."
                The row carries only the standard edge gutters, so the trail
                begins at the gutter and nothing is drawn to its left. The
                sidebar toggle and its divider used to sit here and pushed the
                trail 92px inside the sidebar's inner edge where 32px is drawn;
                they now lead the right-hand cluster instead, so the control is
                still one click away at every viewport while the left edge
                belongs to the trail alone. Desktop collapse also remains on
                the sidebar's own rail. */}
            {/* Below `sm` the trail is not drawn: the right-hand cluster then
                spans the row (`max-sm:flex-1`) and its first child, the one
                sidebar toggle, stands at the row's left gutter
                (`max-sm:mr-auto`), where the primary navigation control has
                always been. At `sm` and up the same toggle leads the
                right-hand cluster, so the trail alone sits at the gutter the
                drawing names. The toggle is mounted ONCE: a second copy hidden
                by a class would still be in the document at every width. */}
            <Breadcrumb data-testid="app-shell-topbar-left" className="hidden sm:flex">
              <BreadcrumbList>
                {breadcrumbSegments.map((crumb, i) => (
                  <Fragment key={breadcrumbCrumbKey(crumb, i)}>
                    {i > 0 && <BreadcrumbSeparator />}
                    <BreadcrumbItem>
                      {crumb.ellipsis ? (
                        <BreadcrumbEllipsis />
                      ) : i === breadcrumbSegments.length - 1 ? (
                        <BreadcrumbPage>{crumb.label}</BreadcrumbPage>
                      ) : crumb.nonNavigable ? (
                        <span className="font-normal text-muted-foreground">
                          {crumb.label}
                        </span>
                      ) : (
                        <BreadcrumbLink asChild>
                          <Link href={crumb.href}>{crumb.label}</Link>
                        </BreadcrumbLink>
                      )}
                    </BreadcrumbItem>
                  </Fragment>
                ))}
              </BreadcrumbList>
            </Breadcrumb>
            <div data-testid="app-shell-topbar-right" className="ml-auto flex items-center gap-3 max-sm:flex-1">
            <SidebarTrigger
              variant="outline"
              className="max-md:scale-125 max-sm:mr-auto"
            />
            <Separator orientation="vertical" className="h-6 shrink-0 max-sm:hidden" />
            {process.env.NODE_ENV === "development" && <Popover open={devToolsOpen} onOpenChange={(open) => {
              setDevToolsOpen(open);
              if (open) {
                void fetch("/api/admin/default-llm-provider", { method: "GET", cache: "no-store" })
                  .then((res) => res.json())
                  .then((data: { provider?: string }) => {
                    if (data.provider) setDefaultLlmProvider(data.provider);
                  })
                  .catch(() => {
                    // Ignore load failures.
                  });
              }
            }}>
              <PopoverTrigger asChild>
                <IconButton
                  aria-label="Open development tools"
                  className="text-warning hover:bg-warning/10 hover:text-warning data-[state=open]:bg-warning/10 data-[state=open]:text-warning"
                >
                  <Wrench className="h-5 w-5 fill-warning/10" />
                </IconButton>
              </PopoverTrigger>
              <BoundedPopoverContent align="end" className="z-[200] w-[20rem] rounded-control border border-warning/30 bg-warning/10 p-2 shadow-[0_24px_48px_rgba(15,23,42,0.16)] backdrop-blur-xl">
                <div className="px-3 py-2">
                  <p className="text-sm font-semibold text-warning">Development tools</p>
                </div>
                <div className="px-1 pb-3">
                  <p className="mb-2 px-2 text-xs font-medium text-warning">Default LLM provider</p>
                  <div className="flex gap-2 px-1">
                    {/* Claude deactivated — to re-enable: restore ["openai", "anthropic"] */}
                    {(["openai"] as const).map((id) => (
                      <Button
                        key={id}
                        type="button"
                        variant="outline"
                        disabled={llmProviderPending}
                        onClick={() => void handleSwitchProvider(id)}
                        className={cn(
                          "flex-1 rounded-control border px-[0.75rem] py-2 text-sm font-medium transition",
                          defaultLlmProvider === id
                            ? "border-foreground bg-foreground text-background"
                            : "border-line bg-surface-muted text-foreground hover:bg-surface-strong",
                        )}
                      >
                        OpenAI
                      </Button>
                    ))}
                  </div>
                </div>
                <Separator className="mx-1 my-1 border-warning/20" />
                <div className="px-1 py-2">
                  <p className="mb-2 px-2 text-xs font-medium text-warning">Agent setup</p>
                  <Label className="flex cursor-pointer items-center justify-between rounded-control px-2 py-1.5 hover:bg-warning/15">
                    <span className="text-sm text-warning">Dev stepper view</span>
                    <Switch
                      checked={bypassSetupStepGates}
                      onCheckedChange={(checked) => {
                        setBypassSetupStepGates(checked);
                        window.localStorage.setItem("__cinatra_dev_bypass_step_gates", String(checked));
                        window.dispatchEvent(new StorageEvent("storage", { key: "__cinatra_dev_bypass_step_gates", newValue: String(checked) }));
                      }}
                    />
                  </Label>
                </div>
                <Separator className="mx-1 my-1 border-warning/20" />
                <div className="px-1 py-1">
                  <p className="mb-2 flex items-center gap-1.5 px-2 text-xs font-medium text-warning"><TriangleAlert className="h-3 w-3" /> Purge actions</p>
                  <div className="px-1 pb-1">
                    <Button
                      type="button"
                      variant="outline"
                      onClick={() => void purgeAPILogs()}
                      disabled={developmentToolsPending}
                      className="w-full justify-between border-destructive/30 bg-destructive/10 font-semibold text-destructive hover:bg-destructive/20 hover:text-destructive"
                    >
                      <span>API logs</span>
                      {developmentToolsPending ? <LoadingSpinner className="h-4 w-4" /> : null}
                    </Button>
                    {developmentToolsMessage ? (
                      <p className={cn("mt-3 px-2 text-sm", developmentToolsMessage === "API logs purged." ? "text-success" : "text-destructive")}>
                        {developmentToolsMessage}
                      </p>
                    ) : null}
                    {/* Development tools intentionally omit the misleadingly named
                        "Skills GitHub repo" button. A "purge" label is misleading for an action that force-pushes
                        LOCAL state up to GitHub (potentially populating, not purging,
                        the remote). The Library-tab Recreate-Library action under
                        /configuration/skills is the correct destination for both
                        local wipe and optional empty-state push. */}
                  </div>
                </div>
                {/* `/configuration/development` is admin-only (cinatra#2700,
                    epic #2699), so the development toolbar offers this link to
                    platform admins only — the toolbar itself still renders in a
                    development build for everyone, minus the link that would
                    bounce. Discoverability only; the page's own gate decides. */}
                {isAdmin ? (
                <div className="mt-1 border-t border-warning/20 px-1 pt-1">
                  <Link
                    href="/configuration/development"
                    className="flex w-full items-center rounded-control px-2 py-1.5 text-sm text-warning hover:bg-warning/15 hover:text-warning"
                    onClick={() => setDevToolsOpen(false)}
                  >
                    All development administration →
                  </Link>
                </div>
                ) : null}
              </BoundedPopoverContent>
            </Popover>}
            <DropdownMenu>
              <DropdownMenuTrigger asChild>
                <IconButton aria-label="Create new">
                  <Plus className="h-5 w-5" />
                </IconButton>
              </DropdownMenuTrigger>
              <BoundedDropdownMenuContent align="end" className="z-[200] w-44">
                <DropdownMenuItem asChild>
                  <Link href="/chat" className="flex items-center gap-2">
                    <MessageSquare className="h-4 w-4" />
                    Start chat
                  </Link>
                </DropdownMenuItem>
                <DropdownMenuItem asChild>
                  {/* cinatra#1007: /agents/run removed (not redirected) — the
                      run-agent picker moved to /agents ("All Agents" tab). */}
                  <Link href="/agents" className="flex items-center gap-2">
                    <Play className="h-4 w-4" />
                    Run agent
                  </Link>
                </DropdownMenuItem>
                <DropdownMenuItem asChild>
                  <Link href="/chat?mode=create-agent" className="flex items-center gap-2">
                    <Plus className="h-4 w-4" />
                    Create agent
                  </Link>
                </DropdownMenuItem>
                {/* Top-bar "Create workflow" item removed (cinatra#609) —
                    redundant with the "Build a workflow" chat badge, which is
                    now the single conversational creation entry point
                    (→ /chat?mode=create-workflow). */}
                {canCreateProjects ? (
                  <DropdownMenuItem asChild>
                    <Link href="/projects/new" className="flex items-center gap-2">
                      <FolderKanban className="h-4 w-4" />
                      Create project
                    </Link>
                  </DropdownMenuItem>
                ) : null}
                {canCreateTeams ? (
                  <DropdownMenuItem asChild>
                    <Link href="/teams/new" className="flex items-center gap-2">
                      <UsersRound className="h-4 w-4" />
                      Create team
                    </Link>
                  </DropdownMenuItem>
                ) : null}
                {canCreateOrganizations ? (
                  <DropdownMenuItem
                    className="flex items-center gap-2"
                    onSelect={(event) => {
                      event.preventDefault();
                      setCreateOrganizationOpen(true);
                    }}
                  >
                    <Building2 className="h-4 w-4" />
                    Create organization
                  </DropdownMenuItem>
                ) : null}
              </BoundedDropdownMenuContent>
            </DropdownMenu>
            <CreateOrganizationDialog
              open={createOrganizationOpen}
              onOpenChange={setCreateOrganizationOpen}
            />
            <ThemeSwitch />
            {/* Configuration (cog) → /configuration — admin-only, positioned
                immediately LEFT of the bell (DOM / keyboard order: cog → bell).
                Discoverability only: /configuration stays server-side
                admin-gated (requireAdminSession), so hiding the cog never
                substitutes for that check. Configuration left the sidebar in
                cinatra#1563 (its former "Admin" group is gone as a result). */}
            <ConfigurationTopbarCog isAdmin={isAdmin} />
            {/* Notifications bell — badge + link to /notifications (#1558). */}
            <NotificationsBellTrigger />
            </div>
          </div>
        </header>


        <div ref={pageContentRef} className={hideShellPageHeader ? "" : "pb-4"}>
          {activeHeader?.title && !hideShellPageHeader ? (
            <section className="mx-auto mb-2 w-full max-w-7xl px-5 pt-5 text-left sm:px-8">
              {/* Adopt PageHeader's spec h1 className inline. Dynamic
                  shell header for package pages without their own <PageHeader>;
                  activeHeader.title is computed at runtime
                  and the surrounding chrome differs from a normal page mount. */}
              <h1 className="font-display italic font-extrabold text-page-title-lg text-balance text-foreground text-left">{activeHeader.title}</h1>
            </section>
          ) : null}
          {children}
        </div>

      </SidebarInset>
    </SidebarProvider>
    </NotificationsProvider>
  );
}
