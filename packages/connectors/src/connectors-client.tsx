"use client";

import type { ReactNode } from "react";
import { useState } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { ArrowDownAZ, ArrowLeftRight, ArrowUpAZ, Check, LayoutGrid, Plus, SlidersHorizontal, Unplug, X } from "lucide-react";
// The Connected mark is the first-party joined plug (cinatra#2356) — the two
// halves of `Unplug` with the gap closed. It is defined ONCE in sdk-ui (which
// sits BELOW this package in the dependency graph) so the toggle segment, the
// card badge and the setup surfaces all draw the identical glyph.
import { PlugConnected } from "@cinatra-ai/sdk-ui/icons";
import { ConnectorBadge } from "./connector-badge";
// Paired-logo brand marks (the bidirectional assistant connectors render a
// `[brand] ⇄ [Cinatra]` pair, not a single mark). The single-mark map lives in
// the shared `@/components/connector-brand-icons` leaf (cinatra#1325).
import SiWordpress from "@icons-pack/react-simple-icons/icons/SiWordpress.mjs";
import SiDrupal from "@icons-pack/react-simple-icons/icons/SiDrupal.mjs";
import { Button } from "@/components/ui/button";
import { BoundedDropdownMenuContent } from "@/components/bounded-overlays";
import { DropdownMenu, DropdownMenuItem, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";
import { SegmentedToggleGroup } from "@/components/segmented-toggle-group";
import { ToggleGroupItem } from "@/components/ui/toggle-group";
import {
  Toolbar,
  ToolbarGroup,
  ToolbarSearchInput,
  ToolbarSeparator,
} from "@/components/ui/toolbar";
import { iconForSlug } from "@/components/connector-brand-icons";
import { CinatraLogo } from "@/app/cinatra-logo";
import { ScopeFilterCombobox } from "@/components/scope-filter-combobox";
import type { AvailableScopes } from "@/components/access-combobox";
import { Empty, EmptyDescription, EmptyHeader, EmptyTitle } from "@/components/ui/empty";

// ---------------------------------------------------------------------------
// Public catalog-driven shape: cards keep their look while the boolean-prop
// surface is replaced by a single `cards` array.
// ---------------------------------------------------------------------------

export type ConnectorCardData = {
  slug: string;
  name: string;
  /**
   * Sanitized inline-SVG data URI from the extension's own manifest
   * (`cinatra.logo`). When null the card falls back to the host `ICON_BY_SLUG`
   * map, so a bundled connector keeps its existing icon and a marketplace
   * connector can render its own logo with no host edit.
   */
  logo?: string | null;
  connected: boolean;
  connectedLabel?: string;
  href: string;
};

type ConnectorsClientProps = {
  cards: ConnectorCardData[];
  /**
   * Scope filter state — server-resolved from the URL `?scope=` token and the
   * actor's accessible scopes. The client component only displays the picker
   * (which writes the token back to the URL); the server is what filters the
   * cards.
   */
  /** The active scope selection (server-resolved by the canonical parser). */
  scopeValue: string[];
  /** The actor's accessible scopes, used to populate the scope picker. */
  scopes: AvailableScopes;
  /**
   * Whether this actor can actually reach the in-app marketplace — the
   * destination BOTH install affordances lead to (cinatra#2357, spec §I: "Both
   * this button and the toolbar's + Connector appear only for a reader who can
   * actually reach the marketplace — where that access is absent, neither is
   * rendered. A control that leads nowhere is never shown.").
   *
   * `/configuration/marketplace` is `requireAdminSession`-gated, so the server
   * resolves this from the SAME platform-admin fact that gate reads. Required
   * (no default) so every mount decides explicitly rather than silently
   * rendering a dead action.
   */
  canReachMarketplace: boolean;
};

// cinatra#2357 (epic #2353): the filter is THREE-state and lands on "all".
// "available" stays the disconnected segment's internal value (its visible
// label has read "Disconnected" since #683) so the existing `connected` vs
// `!connected` semantics are untouched; "all" is the new pass-all predicate.
type FilterType = "all" | "connected" | "available";
type SortOrder = "asc" | "desc";

// ---------------------------------------------------------------------------
// Paired logos — the bidirectional assistant connectors render
// `[brand] ⇄ [Cinatra]` in the card's logo area instead of the single brand
// mark. (The plain MCP connectors keep their single mark via ICON_BY_SLUG.)
// ---------------------------------------------------------------------------

const PAIRED_BRAND_BY_SLUG = new Map<string, { brand: string; icon: ReactNode }>([
  ["drupal-assistant-connector", { brand: "Drupal", icon: <SiDrupal size={20} color="default" aria-hidden="true" /> }],
  ["wordpress-assistant-connector", { brand: "WordPress", icon: <SiWordpress size={20} color="default" aria-hidden="true" /> }],
]);

function PairedConnectorLogo({ brand, icon }: { brand: string; icon: ReactNode }) {
  return (
    <div
      role="img"
      aria-label={`${brand} connects to Cinatra`}
      data-slot="connector-logo-tile"
      className="inline-flex h-10 items-center gap-1.5 rounded-[var(--connector-logo-radius,var(--radius-xl))] border border-line bg-logo-tile px-2.5 text-brand-navy"
    >
      {icon}
      {/* The arrow inks the tile's own navy, softened: on the white tile a
          `text-muted-foreground` arrow would turn light in the dark palette. */}
      <ArrowLeftRight className="size-4 text-brand-navy/60" aria-hidden="true" />
      {/* The Cinatra mark is ink only: `CinatraLogo` fills with currentColor,
          so it takes the tile's own text colour, as the brand icon beside it. */}
      <CinatraLogo className="size-5" />
    </div>
  );
}

// ---------------------------------------------------------------------------
// "Install more connectors" — the spec's 32px height (cinatra#2407)
// ---------------------------------------------------------------------------
//
// Spec §I draws this control at the same SIZE wherever it lands: the OUTLINE
// variant at the small size, **32px tall**, no leading glyph. It renders either
// below the grid or inside the All+0 empty panel — never both on one screen —
// so both placements carry this class and their height moves together. Only
// the height is shared: each placement keeps its own spacing (the closing CTA's
// 24px of clearance is its own `mt-6`; the panel spaces its children itself).
//
// The 32px is an explicit `h-8` rather than a change to the shared Button `sm`
// scale, whose height is 28px. The shared scale is NOT the place to fix this:
// `size="sm"` is used at ~245 call sites across the app, and raising it to 32px
// would collapse `sm` into `default` and move every one of them off its own
// spec'd height. Keeping `size="sm"` also keeps the label on the spec's small
// type step (0.8rem, nearest the spec's 12.5px) and keeps the `data-size="sm"`
// the design-conformance driver asserts. `cn()` merges through tailwind-merge,
// so `h-8` REPLACES the variant's `h-7` deterministically at merge time rather
// than depending on stylesheet order.
const INSTALL_CTA_HEIGHT = "h-8";

// ---------------------------------------------------------------------------
// Main client component
// ---------------------------------------------------------------------------
//
// The per-card connection-status badge is the SHARED `ConnectorBadge`
// (`./connector-badge`), the same component the host injects into the connector
// setup-page header — so the card badge and the setup-page badge stay
// byte-identical.

export function ConnectorsClient({
  cards,
  scopeValue,
  scopes,
  canReachMarketplace,
}: ConnectorsClientProps) {
  const router = useRouter();
  const [searchTerm, setSearchTerm] = useState("");
  const [filterType, setFilterType] = useState<FilterType>("all");
  const [sort, setSort] = useState<SortOrder>("asc");
  // cinatra#1092 (DEFAULT half superseded by epic cinatra#2353 / #2357): every
  // visit now starts on "all" — the widest view — not "connected". The
  // NON-PERSISTENCE half of #1092 is retained exactly: the filter is plain
  // component state, never written to the URL or to storage, so a returning
  // user always lands back on the default rather than on a stale selection.

  const filteredConnectors = [...cards]
    .sort((a, b) => sort === "asc" ? a.name.localeCompare(b.name) : b.name.localeCompare(a.name))
    // cinatra#2357: "all" is the PASS-ALL predicate — it names no connection
    // status and therefore narrows nothing.
    .filter((c) => filterType === "all" ? true : filterType === "connected" ? c.connected : !c.connected)
    .filter((c) => c.name.toLowerCase().includes(searchTerm.toLowerCase()));

  // ---------------------------------------------------------------------
  // Empty-state matrix (cinatra#2357 scope 2; spec §I "An empty grid is a
  // real state under every segment, and each has its own answer").
  //
  // Both panels key off the SERVER-resolved `cards` — never the
  // search-narrowed list. Their copy names scope / visibility / nothing-
  // installed as the causes, and a client-side search miss is none of those:
  // a query that matches nothing must leave a bare list, not a panel
  // asserting "nothing is connected".
  //
  //   All + 0          → the scope-neutral "No connectors to show" panel,
  //                      carrying the SINGLE install CTA (and no button at
  //                      all for an actor who cannot reach the marketplace).
  //   Connected + 0    → the "No connected services in this view" panel with
  //                      its own "Connect a service" action.
  //   Disconnected + 0 → no panel: an empty Disconnected list asks nothing of
  //                      the reader, so the grid area is simply bare.
  // ---------------------------------------------------------------------
  const hasConnectedConnectors = cards.some((c) => c.connected);
  const showConnectedEmptyState = filterType === "connected" && !hasConnectedConnectors;
  const showAllEmptyState = filterType === "all" && cards.length === 0;
  // The bottom CTA renders wherever the page renders EXCEPT the All+0 panel,
  // whose own button IS the single CTA — one screen never shows the same call
  // to action twice (spec §I). Under Connected+0 it is NOT suppressed: that
  // panel's action ("Connect a service") is a different one. Gated on the same
  // marketplace access as the toolbar's "+ Connector".
  const showInstallCta = canReachMarketplace && !showAllEmptyState;

  return (
    <>
      {/* Toolbar layout (cinatra#1014, design system §VII "Connectors"):
          connection-state ToggleGroup LEADS · search · scope-filter Select ·
          + Connector (hairline dividers before AND after it) · flex-1 spacer ·
          sort dropdown anchored far right. The Toolbar replaces the section
          rule under PageHeader, so the page head passes divider={false}
          (components drawing: "A toolbar replaces the header rule"). */}
      <Toolbar aria-label="Connectors filters">
        <ToolbarGroup>
          {/* Design-system Toggle / Toggle-group spec (#604, refined #1014):
              one outer hairline border, no hairline between the segments
              (the connectors drawing gives each segment "border: 0"), no
              gaps. Each segment has 10px of side padding, a 6px gap and a
              13px glyph. The padding classes carry the variant of the
              ToggleGroupItem padding (group-data-[spacing=0]/toggle-group:),
              so cn() replaces that class; a class with a shorter variant
              would lose in the browser. The group is 32px high with its
              border, the toolbar control height of the components drawing;
              the segments fill it. The retro pack sets 34px. The radius is the 2xl radius of the default
              theme toolbar; the retro pack rule (retro.css) sets
              --connector-filter-radius to its 7px. Each segment carries its OWN
              semantic status colour at all times — never grey (§VII): the
              idle state is a muted tint of that colour and the selected
              state is the SOLID colour with a white icon + label (replacing
              the prior indigo/primary soft-tint selection). Labels stay
              `font-medium` (not bold) in both states. */}
          <SegmentedToggleGroup
            type="single"
            size="sm"
            value={filterType}
            onValueChange={(v) => v && setFilterType(v as FilterType)}
            aria-label="Filter by connection state"
            className="h-[var(--connector-filter-height,calc(var(--spacing)*8))] overflow-hidden rounded-[var(--connector-filter-radius,var(--radius-2xl))] border border-line"
          >
            {/* Each STATUS item leads with the SAME plug glyph the cards use
                (#605): connected → PlugConnected (cinatra#2356 — the joined
                plug that pairs with the disconnected mark), disconnected →
                Unplug. The disconnected item's
                visible label is "Disconnected" (#683), but its `value` stays
                "available" so the filter semantics (`connected` vs
                `!connected`) are unchanged.

                cinatra#2357: "All" leads the group. It names NO connection
                status, so it takes neither status colour and neither plug: the
                page's own `--ink` navy (solid selected with a white icon +
                label, a soft navy tint idle) and the four-square
                `LayoutGrid` — the whole grid, every card — so the plug family
                stays exclusive to status. Deliberately NOT `bg-primary`: the
                indigo primary is reserved for a page's action of record and a
                filter segment is never that (the §VII selected-primary
                prohibition below holds unchanged), and deliberately not grey,
                which this system does not use for an idle control. */}
            <ToggleGroupItem
              value="all"
              data-conformance-id="connector-connection-filter"
              className="rounded-none h-full gap-1.5 focus-visible:ring-inset group-data-[spacing=0]/toggle-group:px-2.5 group-data-[spacing=0]/toggle-group:has-data-[icon=inline-start]:pl-2.5 bg-foreground/10 text-foreground hover:bg-foreground/15 data-[state=on]:bg-foreground data-[state=on]:text-surface-strong data-[state=on]:hover:bg-foreground"
            >
              <LayoutGrid className="size-[13px]" data-icon="inline-start" aria-hidden="true" />
              All
            </ToggleGroupItem>
            <ToggleGroupItem
              value="connected"
              className="rounded-none h-full gap-1.5 focus-visible:ring-inset group-data-[spacing=0]/toggle-group:px-2.5 group-data-[spacing=0]/toggle-group:has-data-[icon=inline-start]:pl-2.5 bg-success/15 text-success hover:bg-success/20 data-[state=on]:bg-success data-[state=on]:text-success-foreground data-[state=on]:hover:bg-success"
            >
              <PlugConnected className="size-[13px]" data-icon="inline-start" aria-hidden="true" />
              Connected
            </ToggleGroupItem>
            <ToggleGroupItem
              value="available"
              className="rounded-none h-full gap-1.5 focus-visible:ring-inset group-data-[spacing=0]/toggle-group:px-2.5 group-data-[spacing=0]/toggle-group:has-data-[icon=inline-start]:pl-2.5 bg-destructive/12 text-destructive hover:bg-destructive/20 data-[state=on]:bg-destructive data-[state=on]:text-destructive-foreground data-[state=on]:hover:bg-destructive"
            >
              <Unplug className="size-[13px]" data-icon="inline-start" aria-hidden="true" />
              Disconnected
            </ToggleGroupItem>
          </SegmentedToggleGroup>
        </ToolbarGroup>
        <ToolbarSeparator />
        <ToolbarGroup className="min-w-48 shrink basis-[300px]">
          {/* Search field (§VII): renamed placeholder + a small ✕ that clears
              the query, shown only while the field holds text. It is the
              toolbar's own filled search field (the components drawing:
              "embedded controls: borderless"), not a standalone bordered
              Input. `type="text"` keeps the browser's own search clear glyph
              off, so only this ✕ shows. The toolbar does not wrap, so the
              search group is the one group that shrinks: it starts at the
              300px of the connectors drawing and gives way first, and every
              other control stays in view in a narrow window. It stops at
              192px (min-w-48), where the magnifier and the whole placeholder
              still show (also at the 16px text below md); a narrower
              toolbar scrolls. */}
          <div className="relative w-full min-w-0">
            <ToolbarSearchInput
              type="text"
              placeholder="Search connectors"
              aria-label="Search connectors"
              className="pr-4"
              value={searchTerm}
              onChange={(e) => setSearchTerm(e.target.value)}
            />
            {searchTerm ? (
              <Button
                type="button"
                variant="ghost"
                size="icon-xs"
                onClick={() => setSearchTerm("")}
                aria-label="Clear search"
                className="absolute top-1/2 right-1 -translate-y-1/2 text-muted-foreground"
              >
                <X aria-hidden="true" />
              </Button>
            ) : null}
          </div>
        </ToolbarGroup>
        <ToolbarSeparator />
        <ToolbarGroup>
          <ScopeFilterCombobox
            id="connectors-scope-filter"
            value={scopeValue}
            scopes={scopes}
          />
        </ToolbarGroup>
        {/* "+ Connector" action (#681): jump to the marketplace pre-filtered
            to connectors. `?tab=connector` is honoured by the marketplace
            client (extensions-marketplace-client: searchParams.get("tab") →
            the "connector" tab). §VII moves it next to the scope dropdown,
            with a hairline divider on both sides.

            cinatra#2357 scope 4: the action and ITS LEADING DIVIDER render
            only for an actor who can reach the marketplace. The destination is
            `requireAdminSession`-gated, so this button was a dead action for
            every non-admin — it is fixed as a PAIR with the bottom install CTA
            (spec §I: "A control that leads nowhere is never shown."). The
            divider rides inside the same branch so a hidden action never
            leaves a doubled hairline behind it. */}
        {canReachMarketplace ? (
          <>
            <ToolbarSeparator />
            <ToolbarGroup>
              {/* The 32px default size and a 13px + glyph, with 12px of
                  side padding: the toolbar action of the components
                  drawing. */}
              <Button asChild variant="ghost">
                <Link href="/configuration/marketplace?tab=connector">
                  <Plus className="size-[13px]" aria-hidden="true" />
                  Connector
                </Link>
              </Button>
            </ToolbarGroup>
          </>
        ) : null}
        {/* One divider before the sort control. A second divider in front of
            the spacer would stand next to it when the spacer is narrow and
            read as a double line. */}
        <div aria-hidden className="flex-1" />
        <ToolbarSeparator />
        {/* Sort control anchors the FAR right of the toolbar (§VII). */}
        <ToolbarGroup>
          <DropdownMenu>
            <DropdownMenuTrigger asChild>
              <Button
                variant="ghost"
                className="text-muted-foreground"
                aria-label="Sort connectors"
              >
                <SlidersHorizontal className="size-4" />
              </Button>
            </DropdownMenuTrigger>
            <BoundedDropdownMenuContent align="end">
              <DropdownMenuItem onClick={() => setSort("asc")}>
                <ArrowUpAZ />
                <span className="flex-1">Ascending</span>
                {sort === "asc" && <Check />}
              </DropdownMenuItem>
              <DropdownMenuItem onClick={() => setSort("desc")}>
                <ArrowDownAZ />
                <span className="flex-1">Descending</span>
                {sort === "desc" && <Check />}
              </DropdownMenuItem>
            </BoundedDropdownMenuContent>
          </DropdownMenu>
        </ToolbarGroup>
      </Toolbar>

      {showAllEmptyState ? (
        // All + 0 (cinatra#2357). Scope-neutral by construction: cards are
        // actor- AND scope-filtered server-side, so a workspace with
        // connectors installed can still show none. The copy therefore NEVER
        // asserts that nothing is installed — it names all three causes
        // (nothing installed here, outside the selected scope, outside what
        // the reader may see) and offers the remedy for each. This panel
        // carries the SINGLE install CTA; the bottom button is suppressed
        // beneath it (see `showInstallCta`).
        // The stock Empty of the components drawing: centred, the 1px dashed
        // border (`border` on the stock border-dashed), 48px of padding, the
        // 3xl radius, an 18px title at 500 and a 14px muted description.
        <Empty
          data-conformance-id="connector-empty-panel"
          data-state="empty"
          data-testid="connectors-empty-panel"
          className="mt-4 border"
        >
          <EmptyHeader>
            <EmptyTitle role="heading" aria-level={2}>No connectors to show</EmptyTitle>
            {canReachMarketplace ? (
              <EmptyDescription>
                Nothing is visible in this view. It may be that nothing is
                installed here yet, that what is installed sits outside the scope
                you have selected, or that it sits outside what you are allowed
                to see. Try a wider scope, ask for access to what you cannot see,
                or install a connector from the marketplace.
              </EmptyDescription>
            ) : (
              // Same panel, no button: the gating that hides both install
              // buttons hides this one too, and the final clause swaps the
              // install remedy for the one this reader can actually act on. An
              // empty panel whose only action leads nowhere would be worse than
              // none.
              <EmptyDescription>
                Nothing is visible in this view. It may be that nothing is
                installed here yet, that what is installed sits outside the scope
                you have selected, or that it sits outside what you are allowed
                to see. Try a wider scope, or ask an administrator for access —
                or for an install.
              </EmptyDescription>
            )}
          </EmptyHeader>
          {canReachMarketplace ? (
            <Button
              asChild
              variant="outline"
              size="sm"
              className={INSTALL_CTA_HEIGHT}
            >
              <Link href="/configuration/marketplace?tab=connector">
                Install more connectors
              </Link>
            </Button>
          ) : null}
        </Empty>
      ) : showConnectedEmptyState ? (
        // Connected + 0. The #1092 panel stands, held to the same scope-neutral
        // discipline (cinatra#2357): its title and body no longer claim the
        // reader has connected nothing — what is connected may simply sit
        // outside this scope. Its action is unchanged and is NOT the install
        // CTA, so the bottom button keeps rendering beneath it.
        <Empty
          data-testid="connectors-connected-empty-panel"
          className="mt-4 border"
        >
          <EmptyHeader>
            <EmptyTitle role="heading" aria-level={2}>No connected services in this view</EmptyTitle>
            <EmptyDescription>
              Nothing here is connected. Either nothing is installed in this scope
              yet, or what is connected sits outside it. Connect a service to
              start using it across your agents and skills.
            </EmptyDescription>
          </EmptyHeader>
          <Button type="button" onClick={() => setFilterType("available")}>
            <Plus data-icon="inline-start" aria-hidden="true" />
            Connect a service
          </Button>
        </Empty>
      ) : (
      // The spec draws the grid with no bottom padding: the closing CTA
      // sits 24px (its own `mt-6`) below the last card row. The grid has no
      // bounded height and does not scroll, so it carries no fade band and
      // no bottom gutter.
      <ul
        // Conformance stable-id contract (cinatra#2355, testid-contract.json):
        // the LIST CONTAINER itself is identified, not just its cards. The
        // All+0 panel REPLACES this element rather than emptying it, and
        // "replaced" is only assertable if the container can be named — a
        // count of zero cards would pass against a panel rendered ABOVE a
        // still-present empty grid.
        // The grid of the connectors drawing: auto-fill columns of at least
        // 300px with a 14px gap (min() keeps one column inside a narrower
        // window). The retro pack rule sets its 1 to 5 columns per
        // breakpoint and its 16px gap through the variables. The list does
        // not clip, so the ring and the shadow of the cards show at every
        // edge.
        data-testid="connectors-grid-list"
        data-conformance-id="connector-grid"
        className="grid gap-[var(--connector-grid-gap,calc(var(--spacing)*3.5))] pt-4 grid-cols-[var(--connector-grid-cols,repeat(auto-fill,minmax(min(300px,100%),1fr)))] md:grid-cols-[var(--connector-grid-cols-md,repeat(auto-fill,minmax(min(300px,100%),1fr)))] lg:grid-cols-[var(--connector-grid-cols-lg,repeat(auto-fill,minmax(min(300px,100%),1fr)))] xl:grid-cols-[var(--connector-grid-cols-xl,repeat(auto-fill,minmax(min(300px,100%),1fr)))] 2xl:grid-cols-[var(--connector-grid-cols-2xl,repeat(auto-fill,minmax(min(300px,100%),1fr)))]"
      >
        {filteredConnectors.map((connector) => {
          const paired = PAIRED_BRAND_BY_SLUG.get(connector.slug);
          return (
            <li
              key={connector.slug}
              // Conformance stable-id contract (cinatra#986, testid-contract.json):
              // the card root carries its slug + connection state so the
              // functional-acceptance suite can assert exact counts, the
              // manifest displayName binding, and the fail-soft error card.
              data-testid="connector-card"
              data-connector-slug={connector.slug}
              data-connected={connector.connected ? "" : undefined}
              // The Card primitive of the default theme: the card radius
              // (24px), a 1px ring at foreground 5% in place of the border,
              // shadow-sm, 16px padding. On hover the ground stays and the
              // shadow deepens. The retro pack rule sets the 1px border, no
              // ring, its muted hover ground and the shadow-sm on hover.
              className="group flex flex-col gap-4 rounded-card border-[length:var(--connector-card-border-width,0px)] border-line bg-surface p-[var(--connector-card-padding,calc(var(--spacing)*4))] shadow-sm ring-[length:var(--connector-card-ring-width,1px)] ring-foreground/5 transition hover:border-foreground/30 hover:bg-[var(--connector-card-hover-ground,var(--color-surface))] hover:shadow-[var(--connector-card-hover-shadow,var(--shadow-md))] cursor-pointer"
              onClick={() => router.push(connector.href)}
            >
              <div className="flex items-start justify-between gap-3">
                {paired ? (
                  <PairedConnectorLogo brand={paired.brand} icon={paired.icon} />
                ) : (
                  // Spec §I: each connector's real brand logo sits "on a white
                  // tile". `bg-logo-tile` stays white in both palettes, so a logo
                  // declared in a fixed black stays visible in dark mode, and the
                  // navy ink keeps a `currentColor` mark legible on that white.
                  <div
                    data-slot="connector-logo-tile"
                    className="flex h-10 w-10 items-center justify-center rounded-[var(--connector-logo-radius,var(--radius-xl))] border border-line bg-logo-tile text-brand-navy"
                  >
                    {connector.logo ? (
                      // eslint-disable-next-line @next/next/no-img-element -- bounded, sanitized inline-SVG data URI (no remote fetch); Next <Image> is unnecessary
                      // cinatra#1482: `object-contain` makes the aspect-ratio
                      // contract EXPLICIT rather than relying on the asset's own
                      // viewBox/preserveAspectRatio — a self-declared logo comes
                      // from the extension author, so a non-square mark must be
                      // letterboxed in the 20px box, never stretched to fill it
                      // (`fill` is the CSS initial value). No-op for the square
                      // 24×24 glyphs this rollout ships.
                      <img
                        src={connector.logo}
                        alt=""
                        aria-hidden="true"
                        className="size-5 object-contain"
                      />
                    ) : (
                      iconForSlug(connector.slug)
                    )}
                  </div>
                )}
                <ConnectorBadge
                  connected={connector.connected}
                  label={connector.connectedLabel}
                />
              </div>
              <div>
                {/* Conformance field binding: the card name renders the
                    connector manifest displayName (never the slug) — see
                    packages/connectors/src/pages.tsx card assembly. */}
                {/* The name is 18px / 500 with -0.012em tracking in the
                    default theme; the retro pack rule sets its 16px / 600. */}
                <h3 data-slot="connector-card-name" className="[font-size:var(--connector-name-size,var(--text-lg))] [line-height:var(--connector-name-leading,1.5)] [letter-spacing:var(--connector-name-tracking,-0.012em)] [font-weight:var(--connector-name-weight,var(--font-weight-medium))] text-foreground">
                  {connector.name}
                </h3>
              </div>
            </li>
          );
        })}
      </ul>
      )}

      {/* The page's closing CTA (cinatra#2357 scope 3; spec §I). Centred,
          `outline` at the SMALL size, no leading glyph — the plug family
          belongs to status, and the toolbar's "+ Connector" is already the
          compact repeat of this same destination. Deliberately not the primary
          button: the work of this page is connecting what is already
          installed, and installing more is the way out of the page rather than
          its main act.

          It is a SIBLING of the list and carries the spec's 24px of
          clearance (`mt-6`) above it and 4px (`mb-1`) below it. */}
      {showInstallCta ? (
        <div className="mt-6 flex justify-center mb-1">
          <Button
            asChild
            variant="outline"
            size="sm"
            className={INSTALL_CTA_HEIGHT}
            data-conformance-id="connector-install-cta"
            data-testid="connectors-install-cta"
          >
            <Link href="/configuration/marketplace?tab=connector">
              Install more connectors
            </Link>
          </Button>
        </div>
      ) : null}
    </>
  );
}
