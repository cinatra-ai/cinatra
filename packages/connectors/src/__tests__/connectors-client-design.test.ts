/**
 * ConnectorsClient — design-system contract test.
 *
 * Like the other component tests in this repo, this is a source-file assertion
 * suite (@testing-library/react isn't available; the root vitest env is "node").
 * It locks the design-system decisions for the connectors grid.
 *
 * SPEC PIN. Every §I claim below is held against
 * `design/specs/app-connectors.html` 0.7.0 at design@3d33cc800 — the exact
 * spec bytes this repo adopted in cinatra#2355 (epic #2353). The adoption is
 * mechanical, never transcribed: the conformance artifact under
 * `tests/e2e/design/conformance/manifests/app-connectors.json` is the
 * generator's VERBATIM output for that commit (sha256 b0aada80a8…,
 * contentHash sha256:9f28d508…), both hashes pinned in
 * `tests/e2e/design/conformance-pins.json`, and the live render is checked
 * against the spec by the design-conformance functional-acceptance suite. What
 * THIS file adds is the source-level half — the decisions a rendered check
 * cannot see (which module a glyph comes from, which predicate a filter uses,
 * what a class name means) — so a regression names itself at the line that
 * caused it rather than as a failed pixel somewhere downstream.
 *
 * A lock re-specified by an epic keeps its ORIGINAL issue number as its
 * heading and records the supersession underneath; the history of a decision
 * is part of the decision. The locks the 0.7.0 adoption re-specified are
 * #605/#683 (the connected glyph), #1092 (its DEFAULT half only) and the
 * empty-state block; #1014's selected-primary prohibition was deliberately NOT
 * re-specified — see #2357 below.
 *
 *   Locked decisions, in the order they were made:
 *
 *   #604  the Connected/Disconnected toggle uses the design-system toggle-group
 *         spec — single outer hairline border + hairline dividers, no gaps,
 *         7px radius — NOT the generic shadcn `outline` variant (grey accent
 *         fill on a grey ground).
 *   #605  connection state renders as a plug icon (green joined plug when
 *         connected, red Unplug when not) instead of a text StatusPill, keeping
 *         the connectedLabel count alongside the green plug when one is
 *         provided. (The connected glyph was `PlugZap` until #2356 below.)
 *   #606  the Cinatra mark in connector cards renders. It is ink only: it
 *         carries no brand colour class and takes the tile's text colour.
 *   #681  the toolbar carries a "+ Connector" button linking to the
 *         marketplace pre-filtered to connectors (?tab=connector).
 *   #682  the per-card connection-state indicator is a state-coloured BACKGROUND
 *         badge (design-system Badge `success`/`destructive` variants) wrapping
 *         the #605 plug icon (+ count).
 *   #683  the toggle items lead with the card plug glyphs and the second item
 *         reads "Disconnected" (its internal `available` value is unchanged).
 *   #1014 (design system §VII "Connectors") the toolbar reorders to filter →
 *         search → scope → +Connector (hairline dividers on both sides) →
 *         spacer → sort (far right); the search placeholder renames to
 *         "Search connectors" and gains a ✕ clear button; each segmented-toggle
 *         item carries its OWN semantic status colour at all times (soft tint
 *         idle, solid + white text/icon selected) instead of the previous grey
 *         idle / indigo-primary selected treatment.
 *   #2356 (epic #2353; design/specs/app-connectors.html version 0.7.0, pinned at
 *         design@3d33cc800) the CONNECTED glyph is re-specified: lucide's
 *         `PlugZap` (a half plug + a lightning bolt) is replaced everywhere the
 *         connected state is drawn by the first-party `PlugConnected` mark —
 *         literally the two halves of the Disconnected `Unplug` glyph with the
 *         gap closed, so the pair reads as one drawing. lucide carries no such
 *         icon, so it is defined ONCE in `@cinatra-ai/sdk-ui/icons` and
 *         imported by every render site (toggle segment, card badge, the setup
 *         page's status badge, the setup form's Connect action). Disconnected
 *         stays `Unplug`; the identity fallback tile
 *         (src/components/connector-brand-icons.tsx) and the extension-kind
 *         emblem are NOT swapped — they are identity/kind glyphs, not status
 *         glyphs (negative locks live in
 *         src/components/__tests__/status-glyph-scope.test.ts).
 *   #2357 (epic #2353; same pinned spec) the filter becomes THREE-state and the
 *         page gains a closing install CTA:
 *           · `FilterType` widens to "all" | "connected" | "available" and the
 *             default becomes "all" — an explicit owner-directed supersession
 *             of #1092's "every visit starts on Connected". #1092's
 *             NON-persistence half is retained verbatim (plain state, no URL,
 *             no storage) and is still locked below.
 *           · The All segment leads the group. It names no connection status,
 *             so it takes neither status colour nor a plug: the page's own
 *             `--ink` navy (`bg-foreground`, solid when selected with a white
 *             icon + label; a soft navy tint idle) and lucide `LayoutGrid` —
 *             the whole grid, every card. It is deliberately NOT the indigo
 *             `--primary`, so the §VII selected-primary prohibition below is
 *             satisfied unchanged rather than re-specified.
 *           · Empty states become a MATRIX with scope-neutral copy (cards are
 *             actor- AND scope-filtered server-side, so zero visible cards is
 *             not evidence that nothing is installed): All+0 → the
 *             "No connectors to show" panel carrying the SINGLE install CTA
 *             (and no button at all without marketplace access); Connected+0 →
 *             the #1092 panel with re-specified scope-neutral copy and its
 *             unchanged "Connect a service" action; Disconnected+0 → no panel.
 *           · A centred `outline`/`sm` "Install more connectors" button closes
 *             the page in every state except All+0 (whose panel already
 *             carries it — one screen never shows the same CTA twice).
 *           · Both install affordances — the toolbar's "+ Connector" and this
 *             CTA — render ONLY for an actor who can reach the marketplace;
 *             the destination is admin-gated, so "+ Connector" was a dead
 *             action for every non-admin and the pair is fixed together.
 *           · The CTA is a sibling of the list, 24px below the last card
 *             row (spec margin 24px 0 4px). The list has no fade band.
 *   #2355 (epic #2353) adopts that spec version into the checking machinery
 *         and owns the rationale of every lock the epic re-specified. Nothing
 *         in this file asserts the artifact — that is the conformance suite's
 *         job (see SPEC PIN above) — but the two must agree, so where a lock
 *         below duplicates a manifest fact it says which side owns it:
 *           · #1092's block records the supersession of its DEFAULT and stops
 *             asserting the old one; the positive default lives in #2357.
 *           · The Connected+0 panel's COPY moved to the #2357 matrix block;
 *             #1092 keeps only the panel's existence and wiring.
 *           · #1014's selected-primary prohibition was examined and left
 *             UNCHANGED — the navy All segment satisfies it (see that lock).
 *           · The four connector-setup surfaces the artifact carries are §II
 *             and belong to sdk-ui's own suites, not this file.
 */
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, it, expect } from "vitest";
import { cn } from "@/lib/utils";

const SRC = readFileSync(
  join(__dirname, "..", "connectors-client.tsx"),
  "utf8",
);

// The white logo tile is ONE shared component (cinatra#4517), shared with the
// setup AI provider step. The self-declared-logo locks below read the logo's
// markup in the tile's source (`TILE_SRC`) and the card's use of the tile in
// `SRC`: the markup moved out of this file, the rules stayed.
const TILE_PATH = join(__dirname, "..", "..", "..", "sdk-ui", "src", "connector-logo-tile.tsx");
const TILE_SRC = existsSync(TILE_PATH) ? readFileSync(TILE_PATH, "utf8") : "";

// The connection-status badge was EXTRACTED into the shared
// `connector-badge.tsx` (consumed by both the card grid here and the
// host-injected setup-page header). The #605/#682 badge-shape assertions now
// read the shared component source; the toggle / +Connector / mustard
// assertions stay on `connectors-client.tsx` (`SRC`).
const BADGE_SRC = readFileSync(
  join(__dirname, "..", "connector-badge.tsx"),
  "utf8",
);

describe("the toolbar replaces the page-header rule on the connectors page", () => {
  // The components drawing: "A toolbar replaces the header rule". The
  // connectors toolbar sits directly below the page head, so the page head
  // draws no rule (divider={false}).
  const PAGES = readFileSync(join(__dirname, "..", "pages.tsx"), "utf8");
  it("opts the connectors page head out of its divider", () => {
    const head = PAGES.match(/<PageHeader\b[\s\S]*?\/>/);
    expect(head).not.toBeNull();
    expect(head![0]).toContain('title="Connectors"');
    expect(head![0]).toMatch(/divider=\{false\}/);
  });
});

describe("ConnectorsClient design-system contract", () => {
  it("is a client component", () => {
    expect(SRC.startsWith('"use client"')).toBe(true);
  });

  describe("#604 Connected/Available toggle matches the toggle-group spec", () => {
    it("does not apply the generic shadcn outline toggle variant", () => {
      // The <ToggleGroup …> opening tag must not carry variant="outline" (the
      // grey-accent-on-grey treatment the spec replaces). Scope the check to
      // the ToggleGroup element so the unrelated sort <Button variant="outline">
      // is not mistaken for it.
      const openTag = SRC.match(/<SegmentedToggleGroup\b[\s\S]*?>/);
      expect(openTag).not.toBeNull();
      expect(openTag![0]).not.toMatch(/variant\s*=\s*"outline"/);
    });

    it("composes a single outer hairline border and no gaps; the radius is the 2xl radius in the default pack, 7px in retro", () => {
      // The default-theme toolbar draws the filter group with the 2xl
      // radius (18px). The retro pack rule sets --connector-filter-radius
      // to its 7px.
      expect(SRC).toContain("rounded-[var(--connector-filter-radius,var(--radius-2xl))]");
      expect(SRC).not.toContain("rounded-[7px]");
      const retro = readFileSync(join(__dirname, "..", "..", "..", "design", "src", "retro.css"), "utf8");
      expect(retro).toMatch(/\[data-theme="retro"\] \{[^}]*--connector-filter-radius: 7px;[^}]*\}/);
      expect(SRC).toContain("border border-line");
      // The connectors drawing has no hairline between the segments
      // (app-connectors.html: each segment has "border: 0").
      expect(SRC).not.toContain("[&>*:not(:first-child)]:border-l");
    });

    it("draws each segment as the connectors drawing: 10px side padding, 6px gap, 13px glyph, tints 15% and 12%", () => {
      const groupStart = SRC.indexOf("<SegmentedToggleGroup");
      const groupEnd = SRC.indexOf("</SegmentedToggleGroup>");
      const block = SRC.slice(groupStart, groupEnd);
      const items = block.match(/<ToggleGroupItem\b[\s\S]*?<\/ToggleGroupItem>/g) ?? [];
      expect(items).toHaveLength(3);
      // The classes a segment gets: the ToggleGroupItem base, the toggle
      // base and sm size (toggle.tsx), then the call-site classes, merged
      // with cn() as ToggleGroupItem does. A call-site class must survive
      // the merge, or the ToggleGroupItem class that holds the same place
      // wins in the browser (it has the higher specificity).
      const UI = join(__dirname, "..", "..", "..", "..", "src", "components", "ui");
      const groupItemSrc = readFileSync(join(UI, "toggle-group.tsx"), "utf8");
      const toggleSrc = readFileSync(join(UI, "toggle.tsx"), "utf8");
      const itemBase = groupItemSrc.match(/data-slot="toggle-group-item"[\s\S]*?cn\(\s*"([^"]+)"/)![1];
      const toggleBase = toggleSrc.match(/cva\(\s*"([^"]+)"/)![1];
      const toggleSm = toggleSrc.match(/\bsm:\s*"([^"]+)"/)![1];
      for (const item of items) {
        const own = item.match(/className="([^"]+)"/)![1];
        const merged = cn(itemBase, toggleBase, toggleSm, own).split(/\s+/);
        // 10px each side, also with a leading glyph; 6px gap; the full
        // height of the 32px group.
        expect(merged).toContain("group-data-[spacing=0]/toggle-group:px-2.5");
        expect(merged).toContain("group-data-[spacing=0]/toggle-group:has-data-[icon=inline-start]:pl-2.5");
        expect(merged).not.toContain("group-data-[spacing=0]/toggle-group:px-2");
        expect(merged).not.toContain("group-data-[spacing=0]/toggle-group:has-data-[icon=inline-start]:pl-1.5");
        expect(merged).toContain("gap-1.5");
        expect(merged).not.toContain("gap-1");
        expect(merged).toContain("h-full");
        expect(merged).not.toContain("h-7");
        // The focus ring is drawn inside the segment, so the group (which
        // clips its segments to its radius) does not cut it off.
        expect(merged).toContain("focus-visible:ring-inset");
        // The hover tint is the status tint at 20%, not the stock muted ground.
        expect(merged).not.toContain("hover:bg-muted");
        expect(item).toMatch(/<(LayoutGrid|PlugConnected|Unplug) className="size-\[13px\]"/);
      }
      // The group is 32px high with its border (border-box), as the toolbar
      // controls of the components drawing. The retro pack sets 34px.
      // The group tag holds an arrow function (=>), so read its className.
      const groupClass = block.match(/aria-label="Filter by connection state"\s*className="([^"]+)"/)![1];
      expect(groupClass).toContain("h-[var(--connector-filter-height,calc(var(--spacing)*8))]");
      const retro = readFileSync(join(__dirname, "..", "..", "..", "design", "src", "retro.css"), "utf8");
      expect(retro).toMatch(/\[data-theme="retro"\] \{[^}]*--connector-filter-height: 34px;[^}]*\}/);
      const [all, connected, disconnected] = items;
      expect(all).toContain("bg-foreground/10");
      expect(connected).toContain("bg-success/15");
      expect(connected).toContain("hover:bg-success/20");
      expect(disconnected).toContain("hover:bg-destructive/20");
      expect(connected).not.toContain("bg-success/10");
      expect(disconnected).toContain("bg-destructive/12");
      expect(disconnected).not.toContain("bg-destructive/10");
    });

    it("cinatra#1014: no longer renders rest (idle) segments in slate — each keeps its own status colour", () => {
      const groupStart = SRC.indexOf("<SegmentedToggleGroup");
      const groupEnd = SRC.indexOf("</SegmentedToggleGroup>") + "</SegmentedToggleGroup>".length;
      const toggleBlock = SRC.slice(groupStart, groupEnd);
      expect(toggleBlock).not.toContain("text-muted-foreground");
    });
  });

  describe("#605 connection state is a plug icon, not a StatusPill", () => {
    it("no longer imports or renders the StatusPill component", () => {
      // No import of the status-pill module and no <StatusPill …> element.
      expect(SRC).not.toMatch(/from\s+"@\/components\/ui\/status-pill"/);
      expect(SRC).not.toMatch(/<StatusPill\b/);
    });

    it("pairs the first-party joined plug with the lucide Unplug (cinatra#2356)", () => {
      // RE-SPECIFIED by cinatra#2356: the connected mark is no longer lucide's
      // `PlugZap` (a half plug + a lightning bolt, which never paired with
      // `Unplug`) but the first-party `PlugConnected` glyph — literally the two
      // halves of `Unplug` with the gap closed. lucide carries no such icon, so
      // it is defined ONCE in `@cinatra-ai/sdk-ui/icons` (sdk-ui sits BELOW this
      // package in the dependency graph) and imported here — never re-drawn
      // locally, which is what a per-package twin would be.
      expect(SRC).toContain("PlugConnected");
      expect(SRC).toContain("Unplug");
      expect(SRC).toMatch(
        /import \{ PlugConnected \} from "@cinatra-ai\/sdk-ui\/icons"/,
      );
      expect(SRC).not.toContain("PlugZap");
    });

    it("renders the connected plug in a success-variant badge (glyph re-specified by #2356)", () => {
      // The connected branch is a <StatusBadge variant="success"> wrapping
      // <PlugConnected>, in the stock tint (the tint token, solid in the
      // retro pack). The badge lives in the shared connector-badge.tsx.
      expect(BADGE_SRC).toMatch(/variant="success"[\s\S]*?<PlugConnected\b/);
      expect(BADGE_SRC).not.toContain("text-success-foreground");
    });

    it("renders the disconnected plug in a destructive-variant badge", () => {
      // The disconnected branch is a <Badge variant="destructive"> wrapping
      // <Unplug>, in the stock tint (the tint token, solid in the retro pack).
      expect(BADGE_SRC).toMatch(/variant="destructive"[\s\S]*?<Unplug\b/);
      expect(BADGE_SRC).not.toContain("text-destructive-foreground");
    });

    it("keeps the connectedLabel count alongside the connected plug", () => {
      // label is rendered inside the connected branch (after the plug icon)
      expect(BADGE_SRC).toMatch(/<PlugConnected[\s\S]*?\{label \? <span/);
    });
  });

  describe("#606 Cinatra mark renders in the tile's ink", () => {
    it("renders CinatraLogo in the card without a brand colour class", () => {
      expect(SRC).toMatch(/<CinatraLogo\b/);
      expect(SRC).not.toMatch(/<CinatraLogo[^>]*text-brand-mustard/);
    });
  });

  describe("#682 per-card connection state is a coloured-background badge", () => {
    // The badge component is shared (connector-badge.tsx); the card grid
    // imports it rather than defining the Badge inline.
    it("the card grid consumes the shared ConnectorBadge component", () => {
      expect(SRC).toContain('from "./connector-badge"');
      expect(SRC).toMatch(/<ConnectorBadge\b/);
    });

    it("threads each card's live connection state + count into the badge", () => {
      // Lock the per-card wiring, not just the element: a regression that
      // hardcoded `connected={true}` (or dropped the count) would still import
      // and render <ConnectorBadge> but break the card's real status.
      expect(SRC).toMatch(
        /<ConnectorBadge\s+connected=\{connector\.connected\}\s+label=\{connector\.connectedLabel\}\s*\/>/,
      );
    });

    it("uses the design-system Badge component", () => {
      expect(BADGE_SRC).toContain('from "@/components/ui/badge"');
      expect(BADGE_SRC).toMatch(/<Badge\b/);
    });

    it("renders the connected state as a stock success-tint badge", () => {
      // The stock badge has no success variant (cinatra#5902): the status
      // tone comes from the host component StatusBadge. The chip class reads
      // the tint token, so the default theme draws the stock tint and the
      // retro pack the solid chip (replaces cinatra#1014).
      expect(BADGE_SRC).toMatch(/<StatusBadge\s+variant="success"[^>]*className=\{cn\(CONNECTED_CHIP\b/);
      expect(BADGE_SRC).toMatch(/const CONNECTED_CHIP =\s*"bg-success-tint! /);
    });

    it("renders the disconnected state as a stock destructive-tint badge", () => {
      expect(BADGE_SRC).toMatch(/<Badge\s+variant="destructive"[^>]*className=\{cn\(DISCONNECTED_CHIP\b/);
      expect(BADGE_SRC).toMatch(/const DISCONNECTED_CHIP =\s*"bg-destructive-tint! /);
    });
  });

  describe("#683 toggle items carry plug glyphs and the Disconnected label", () => {
    it("renames the second toggle option from Available to Disconnected", () => {
      expect(SRC).not.toContain(">\n              Available\n");
      expect(SRC).toContain("Disconnected");
    });

    it("keeps the internal filter value 'available' for the Disconnected segment", () => {
      // The visible label is "Disconnected" but the toggle's internal `value`
      // (and the `connected` vs `!connected` filter semantics) stay "available".
      expect(SRC).toMatch(/value="available"/);
    });

    it("leads each toggle item with the matching card plug glyph", () => {
      // connected item → PlugConnected before the label; disconnected → Unplug.
      // RE-SPECIFIED by cinatra#2356: the segment draws the same first-party
      // joined plug the card badge draws (it was `PlugZap`), so the toggle and
      // the cards keep speaking ONE glyph language.
      expect(SRC).toMatch(
        /value="connected"[\s\S]*?<PlugConnected[\s\S]*?Connected/,
      );
      expect(SRC).toMatch(/value="available"[\s\S]*?<Unplug[\s\S]*?Disconnected/);
    });
  });

  // -------------------------------------------------------------------------
  // cinatra#1092 — the connection filter is EPHEMERAL, and the Connected view
  // answers for itself when it has nothing to show.
  //
  // RE-SPECIFIED IN PART by epic cinatra#2353 (issue #2357, adopted here by
  // #2355 at design@3d33cc800 specs/app-connectors.html version 0.7.0). #1092 made two
  // decisions and this epic touches exactly one of them:
  //
  //   SUPERSEDED — the DEFAULT. "Every visit starts on Connected" is now
  //     "every visit starts on All", an explicit owner-directed supersession
  //     (the spec: "All first and selected on arrival"). This block therefore
  //     asserts the old default is GONE; the positive lock on the new one
  //     lives in the #2357 block, so exactly one place states what the default
  //     is.
  //   RETAINED, verbatim — NON-PERSISTENCE. The filter is plain component
  //     state: never written to the URL, never to storage, so a returning
  //     reader always lands on the default rather than on a stale selection.
  //     A three-state filter does not weaken that reasoning, so nothing here
  //     changes.
  //   EVOLVED — the Connected+0 panel. #1092's panel stands, and its ACTION is
  //     untouched ("Connect a service" → the Disconnected list). What 0.7.0
  //     re-specified is its COPY: the old title asserted the reader had
  //     connected nothing, which stopped being true once zero visible cards
  //     became reachable through scope and visibility filtering as well. The
  //     copy lock lives with the rest of the matrix in the #2357 block; what
  //     this block keeps is the panel's EXISTENCE and its wiring, which are
  //     #1092's decisions and are still in force.
  // -------------------------------------------------------------------------
  describe("cinatra#1092 filter is ephemeral; Connected+0 answers for itself (DEFAULT half superseded by epic #2353)", () => {
    it("no longer defaults filterType to \"connected\" — epic #2353 lands on \"all\"", () => {
      // Negative by design: this block's job is to record that the #1092
      // default is gone. Asserting the NEW default here too would put the same
      // decision in two places, and the next supersession would have to find
      // both.
      expect(SRC).not.toMatch(/useState<FilterType>\("connected"\)/);
    });

    it("no longer persists the connection filter to localStorage", () => {
      // The RETAINED half of #1092, untouched by the epic.
      expect(SRC).not.toContain("window.localStorage");
      expect(SRC).not.toContain('"cinatra:connectors:filter"');
      expect(SRC).not.toContain("FILTER_STORAGE_KEY");
    });

    it("keeps the Connected+0 panel and its \"Connect a service\" action (copy re-specified by epic #2353)", () => {
      // The panel's EXISTENCE and its wiring are #1092's decisions and survive
      // the epic intact: it keys off the SERVER-resolved cards (never the
      // search-narrowed list — see the #2357 matrix block), and its action
      // switches the filter to the Disconnected list rather than silently
      // falling back to it. Only the panel's title and body text were
      // re-specified; those are asserted in the #2357 block, so this lock does
      // not restate copy it no longer owns.
      expect(SRC).toMatch(/showConnectedEmptyState/);
      expect(SRC).toMatch(/const hasConnectedConnectors = cards\.some/);
      expect(SRC).toContain("Connect a service");
      expect(SRC).toMatch(/onClick=\{\(\) => setFilterType\("available"\)\}/);
    });
  });

  describe("#681 toolbar carries a + Connector action", () => {
    it("renders a Button-as-Link to the connector-filtered marketplace", () => {
      expect(SRC).toContain('from "next/link"');
      expect(SRC).toMatch(/<Link href="\/configuration\/marketplace\?tab=connector"/);
    });

    it("labels the action 'Connector' with a leading Plus icon", () => {
      expect(SRC).toMatch(/<Plus[\s\S]*?Connector/);
    });
  });

  describe("cinatra#1014 — toolbar reorder + search rename/clear + segmented-toggle colours (design system §VII)", () => {
    it("orders the toolbar: filter leads → search → scope → +Connector → spacer → sort (far right)", () => {
      const toggleIdx = SRC.indexOf("<SegmentedToggleGroup");
      const searchIdx = SRC.indexOf('placeholder="Search connectors"');
      const scopeIdx = SRC.indexOf("<ScopeFilterCombobox");
      const connectorIdx = SRC.indexOf('href="/configuration/marketplace?tab=connector"');
      const spacerIdx = SRC.indexOf('<div aria-hidden className="flex-1" />');
      const sortIdx = SRC.indexOf("<SlidersHorizontal");

      for (const idx of [toggleIdx, searchIdx, scopeIdx, connectorIdx, spacerIdx, sortIdx]) {
        expect(idx).toBeGreaterThan(-1);
      }
      expect(toggleIdx).toBeLessThan(searchIdx);
      expect(searchIdx).toBeLessThan(scopeIdx);
      expect(scopeIdx).toBeLessThan(connectorIdx);
      expect(connectorIdx).toBeLessThan(spacerIdx);
      expect(spacerIdx).toBeLessThan(sortIdx);
    });

    it("puts a hairline ToolbarSeparator between the scope dropdown and + Connector", () => {
      const scopeIdx = SRC.indexOf("<ScopeFilterCombobox");
      const sepBeforeIdx = SRC.indexOf("<ToolbarSeparator />", scopeIdx);
      const connectorIdx = SRC.indexOf('href="/configuration/marketplace?tab=connector"');

      expect(sepBeforeIdx).toBeGreaterThan(scopeIdx);
      expect(sepBeforeIdx).toBeLessThan(connectorIdx);
    });

    it("draws ONE divider between + Connector and the sort control, after the spacer", () => {
      // Two dividers around the flex-1 spacer stand next to each other when
      // the spacer is narrow and read as a double line. Only the divider
      // before the sort control stays.
      const connectorIdx = SRC.indexOf('href="/configuration/marketplace?tab=connector"');
      const spacerIdx = SRC.indexOf('<div aria-hidden className="flex-1" />');
      const sortIdx = SRC.indexOf("<SlidersHorizontal");
      const between = SRC.slice(connectorIdx, sortIdx);
      expect(between.match(/<ToolbarSeparator \/>/g) ?? []).toHaveLength(1);
      expect(SRC.indexOf("<ToolbarSeparator />", connectorIdx)).toBeGreaterThan(spacerIdx);
    });

    it("also flanks the flex-1 spacer with a hairline ToolbarSeparator before the sort control (§VII)", () => {
      // §VII divides EVERY toolbar gap, including both sides of the spacer —
      // not just around +Connector.
      const spacerIdx = SRC.indexOf('<div aria-hidden className="flex-1" />');
      const sortIdx = SRC.indexOf("<SlidersHorizontal");
      const sepAfterSpacerIdx = SRC.indexOf("<ToolbarSeparator />", spacerIdx);

      expect(sepAfterSpacerIdx).toBeGreaterThan(spacerIdx);
      expect(sepAfterSpacerIdx).toBeLessThan(sortIdx);
    });

    it("draws + Connector and the sort control at the 32px default size of the toolbar drawing", () => {
      // The components drawing: toolbar controls are 32px pills with 12px
      // of side padding; the + glyph of a toolbar action is 13px.
      const connector = SRC.match(/<Button asChild variant="ghost"[^>]*>\s*<Link href="\/configuration\/marketplace\?tab=connector">[\s\S]*?<\/Link>/);
      expect(connector).not.toBeNull();
      expect(connector![0]).not.toMatch(/size="sm"/);
      expect(connector![0]).toMatch(/<Plus className="size-\[13px\]" aria-hidden="true" \/>/);
      const sort = SRC.match(/<Button\s+variant="ghost"[^>]*aria-label="Sort connectors"/);
      expect(sort).not.toBeNull();
      expect(sort![0]).not.toMatch(/size="sm"/);
    });

    it("gives the search field the 300px of the connectors drawing and lets it shrink so no control is cut", () => {
      // The toolbar does not wrap (components drawing). The search group
      // starts at 300px and is the one group that shrinks, so the sort
      // control stays in view in a narrow window.
      const group = SRC.match(/<ToolbarGroup className="([^"]+)">\s*\{\/\*[\s\S]*?\*\/\}\s*<div className="relative ([^"]+)">\s*<ToolbarSearchInput/);
      expect(group).not.toBeNull();
      // The group stops at 192px (min-w-48): the magnifier, its insets and
      // the whole "Search connectors" placeholder (16px below md) stay
      // visible, and a
      // narrower toolbar scrolls instead of letting the field run under the
      // separator and the picker beside it.
      expect(group![1].split(/\s+/)).toEqual(["min-w-48", "shrink", "basis-[300px]"]);
      expect(group![2].split(/\s+/)).toEqual(["w-full", "min-w-0"]);
    });

    it("draws both empty panels as the stock Empty with its dashed border", () => {
      // The components drawing, Empty: centred, a dashed border, 48px of
      // padding, the 3xl radius, an 18px title at 500, a 14px muted
      // description. The stock Empty draws these; `border` gives the 1px
      // dashed line.
      expect(SRC).toMatch(/import \{[^}]*\bEmpty\b[^}]*\} from "@\/components\/ui\/empty"/);
      for (const id of ['data-testid="connectors-empty-panel"', 'data-testid="connectors-connected-empty-panel"']) {
        const at = SRC.indexOf(id);
        expect(at).toBeGreaterThan(-1);
        const open = SRC.lastIndexOf("<", at);
        expect(SRC.slice(open, open + 6)).toBe("<Empty");
        const tag = SRC.slice(open, SRC.indexOf(">", at) + 1);
        expect(tag).toMatch(/className="mt-4 border"/);
        expect(tag).not.toMatch(/soft-panel|rounded-card|py-16/);
      }
      expect(SRC).toMatch(/<EmptyTitle role="heading" aria-level=\{2\}>No connectors to show<\/EmptyTitle>/);
      expect(SRC).toMatch(/<EmptyTitle role="heading" aria-level=\{2\}>No connected services in this view<\/EmptyTitle>/);
      expect(SRC).not.toMatch(/<h2 className="text-lg font-semibold">/);
    });

    it("renames the search placeholder to 'Search connectors'", () => {
      expect(SRC).toContain('placeholder="Search connectors"');
      expect(SRC).not.toContain("Filter connectors...");
    });

    it("shows a ✕ clear button on the toolbar search only while it holds a query", () => {
      expect(SRC).toMatch(/searchTerm \? \(/);
      expect(SRC).toMatch(/onClick=\{\(\) => setSearchTerm\(""\)\}/);
      expect(SRC).toContain('aria-label="Clear search"');
    });

    it("gives each segmented-toggle item its own semantic status colour at idle (soft tint), never grey", () => {
      const groupStart = SRC.indexOf("<SegmentedToggleGroup");
      const groupEnd = SRC.indexOf("</SegmentedToggleGroup>") + "</SegmentedToggleGroup>".length;
      const toggleBlock = SRC.slice(groupStart, groupEnd);
      // `(?!-)` after the token guards against a regression that dropped the
      // idle `text-success`/`text-destructive` class and left only the
      // selected `-foreground` variant — `-` alone satisfies a bare `\b`.
      expect(toggleBlock).toMatch(/value="connected"[\s\S]*?bg-success\/15[\s\S]*?text-success(?!-)\b/);
      expect(toggleBlock).toMatch(/value="available"[\s\S]*?bg-destructive\/12[\s\S]*?text-destructive(?!-)\b/);
    });

    it("uses the SOLID status colour + white text/icon on the selected segment, not primary/indigo", () => {
      // DELIBERATELY NOT RE-SPECIFIED by epic cinatra#2353 (#2355 scope 3
      // scoped this lock "re-specified only if the spec's All-segment styling
      // requires it"). It does not: the prohibition below is file-WIDE, and
      // the 0.7.0 All segment answers it by taking the page's own `--ink`
      // navy (`bg-foreground`) rather than the indigo `--primary` — the spec
      // is explicit that the primary "stays reserved for the action of record
      // on a page and a filter segment is never that". So the third segment
      // SATISFIES this lock as written instead of relaxing it, which is why
      // the assertions are untouched. The narrower per-segment form is
      // asserted again in the #2357 block so a local regression names itself.
      expect(SRC).toContain("data-[state=on]:bg-success");
      expect(SRC).toContain("data-[state=on]:text-success-foreground");
      expect(SRC).toContain("data-[state=on]:bg-destructive");
      expect(SRC).toContain("data-[state=on]:text-destructive-foreground");
      expect(SRC).not.toMatch(/data-\[state=on\]:bg-primary\b/);
      expect(SRC).not.toMatch(/data-\[state=on\]:text-primary\b/);
    });
  });

  // -------------------------------------------------------------------------
  // cinatra#2357 — three-state All-default filter · empty-state matrix ·
  // closing install CTA · shared marketplace-access gating · CTA clearance.
  // -------------------------------------------------------------------------

  describe("cinatra#2357 three-state filter, All first and default", () => {
    it("widens FilterType to all | connected | available", () => {
      expect(SRC).toMatch(
        /type FilterType = "all" \| "connected" \| "available";/,
      );
    });

    it("lands on \"all\" on every mount", () => {
      expect(SRC).toMatch(/useState<FilterType>\("all"\)/);
    });

    it("gives \"all\" a PASS-ALL predicate — it narrows nothing", () => {
      // The status branches must stay `c.connected` / `!c.connected`; only the
      // "all" arm is unconditional. A regression that made "all" fall through
      // to one of the status arms would drop cards silently.
      expect(SRC).toMatch(
        /filterType === "all" \? true : filterType === "connected" \? c\.connected : !c\.connected/,
      );
    });

    it("orders the segments All → Connected → Disconnected, All FIRST", () => {
      const allIdx = SRC.indexOf('value="all"');
      const connectedIdx = SRC.indexOf('value="connected"');
      const availableIdx = SRC.indexOf('value="available"');
      for (const idx of [allIdx, connectedIdx, availableIdx]) {
        expect(idx).toBeGreaterThan(-1);
      }
      expect(allIdx).toBeLessThan(connectedIdx);
      expect(connectedIdx).toBeLessThan(availableIdx);
      // …and all three live inside the ONE ToggleGroup (not a stray literal
      // elsewhere in the file).
      const groupStart = SRC.indexOf("<SegmentedToggleGroup");
      const groupEnd = SRC.indexOf("</SegmentedToggleGroup>");
      expect(allIdx).toBeGreaterThan(groupStart);
      expect(availableIdx).toBeLessThan(groupEnd);
    });

    it("leads the All segment with the four-square LayoutGrid, never a plug", () => {
      // The plug family stays exclusive to STATUS: All draws the whole grid.
      expect(SRC).toMatch(/import \{[^}]*\bLayoutGrid\b[^}]*\} from "lucide-react"/);
      expect(SRC).toMatch(/value="all"[\s\S]*?<LayoutGrid[\s\S]*?All\n/);
      // Between the All item and the Connected item there is no plug glyph.
      const allIdx = SRC.indexOf('value="all"');
      const connectedIdx = SRC.indexOf('value="connected"');
      const allSegment = SRC.slice(allIdx, connectedIdx);
      expect(allSegment).not.toContain("<PlugConnected");
      expect(allSegment).not.toContain("<Unplug");
    });

    it("gives the connector card the 16px padding of the Card primitive; the retro pack keeps 20px", () => {
      const card = SRC.match(/data-testid="connector-card"[\s\S]*?className="([^"]+)"/);
      expect(card).not.toBeNull();
      const c = card![1].split(/\s+/);
      expect(c).toContain("p-[var(--connector-card-padding,calc(var(--spacing)*4))]");
      expect(c).not.toContain("p-5");
      const retro = readFileSync(join(__dirname, "..", "..", "..", "design", "src", "retro.css"), "utf8");
      expect(retro).toMatch(/\[data-theme="retro"\] \{[^}]*--connector-card-padding: calc\(var\(--spacing\) \* 5\);[^}]*\}/);
    });

    it("dresses All in the page's own navy — solid selected, soft tint idle", () => {
      const allIdx = SRC.indexOf('value="all"');
      const connectedIdx = SRC.indexOf('value="connected"');
      const allSegment = SRC.slice(allIdx, connectedIdx);
      // idle: soft navy tint + navy ink (never grey — #604/#1014 forbid
      // text-muted-foreground anywhere in the group, asserted above).
      expect(allSegment).toContain("bg-foreground/10");
      expect(allSegment).toMatch(/text-foreground(?!-)\b/);
      // selected: SOLID navy with a white icon + label.
      expect(allSegment).toContain("data-[state=on]:bg-foreground");
      expect(allSegment).toContain("data-[state=on]:text-surface-strong");
      // and NOT the indigo primary — the §VII prohibition above holds for the
      // whole file, so the All segment must satisfy it rather than re-specify
      // it. Assert the narrower fact here too so a local regression names
      // itself.
      expect(allSegment).not.toContain("bg-primary");
      expect(allSegment).not.toContain("text-primary");
    });
  });

  describe("cinatra#2357 empty-state matrix (scope-neutral copy)", () => {
    it("keys BOTH panels off the server-resolved cards, never the search-narrowed list", () => {
      // A client-side search miss is not a scope/visibility/nothing-installed
      // cause, so it must leave a bare list rather than a panel asserting one.
      expect(SRC).toMatch(
        /const showAllEmptyState = filterType === "all" && cards\.length === 0/,
      );
      expect(SRC).toMatch(
        /const showConnectedEmptyState = filterType === "connected" && !hasConnectedConnectors/,
      );
    });

    it("All+0 renders the scope-neutral panel, never asserting nothing is installed", () => {
      expect(SRC).toContain("No connectors to show");
      // All three causes are named and each gets its remedy.
      expect(SRC).toContain(
        "installed here yet, that what is installed sits outside the scope",
      );
      expect(SRC).toContain("outside what you are allowed");
      expect(SRC).toContain(
        "Try a wider scope, ask for access to what you cannot see,",
      );
      // and it never claims the flat negative the old Connected copy did.
      expect(SRC).not.toContain("You have not connected any services yet");
    });

    it("All+0 WITHOUT marketplace access keeps the panel, swaps the last clause, and renders NO button", () => {
      expect(SRC).toContain(
        "Try a wider scope, or ask an administrator for access —",
      );
      expect(SRC).toContain("or for an install.");
      // The panel's own button is inside a canReachMarketplace branch, so the
      // no-access variant has no action at all.
      const panelStart = SRC.indexOf('data-testid="connectors-empty-panel"');
      const panelEnd = SRC.indexOf("showConnectedEmptyState ?", panelStart);
      const panel = SRC.slice(panelStart, panelEnd);
      expect(panel).toMatch(
        /canReachMarketplace \? \([\s\S]*?Install more connectors[\s\S]*?\) : null/,
      );
    });

    it("Connected+0 adopts the spec's re-specified scope-neutral copy", () => {
      expect(SRC).toContain("No connected services in this view");
      expect(SRC).toContain(
        "Nothing here is connected. Either nothing is installed in this scope",
      );
      expect(SRC).not.toContain("No connected services yet");
    });

    it("Disconnected+0 has NO panel branch — the grid area is simply bare", () => {
      // Exactly two empty panels exist, and neither is reachable from the
      // disconnected segment: the only `filterType ===` guards on the panels
      // are "all" and "connected".
      const panelGuards = SRC.match(
        /const show(?:All|Connected)EmptyState = filterType === "(\w+)"/g,
      );
      expect(panelGuards).toHaveLength(2);
      expect(SRC).not.toMatch(/filterType === "available" &&[\s\S]{0,80}Empty/);
    });
  });

  describe("cinatra#2357 closing install CTA", () => {
    it("is a centred outline/sm Button-as-Link to the marketplace connector tab", () => {
      expect(SRC).toMatch(
        /<div className="mt-6 flex justify-center[^"]*">[\s\S]*?variant="outline"[\s\S]*?size="sm"[\s\S]*?href="\/configuration\/marketplace\?tab=connector"[\s\S]*?Install more connectors/,
      );
    });

    it("carries NO leading glyph — the plug family belongs to status", () => {
      const ctaIdx = SRC.indexOf('data-testid="connectors-install-cta"');
      expect(ctaIdx).toBeGreaterThan(-1);
      const cta = SRC.slice(ctaIdx, SRC.indexOf("</div>", ctaIdx));
      expect(cta).not.toMatch(/<(Plus|PlugConnected|Unplug|LayoutGrid)\b/);
    });

    it("renders in every state EXCEPT All+0, where the panel already carries it", () => {
      // Read the WHOLE declaration and pin it exactly: All+0 is the only
      // suppression case. Connected+0 is NOT one — that panel's action is a
      // different one, so the bottom button keeps rendering beneath it — and a
      // regression that added it here would change this statement.
      const decl = SRC.match(/const showInstallCta = [^;]+;/);
      expect(decl).not.toBeNull();
      expect(decl![0]).toBe(
        "const showInstallCta = canReachMarketplace && !showAllEmptyState;",
      );
    });
  });

  describe("cinatra#2357 shared marketplace-access gating", () => {
    it("takes the access decision as a REQUIRED prop (no permissive default)", () => {
      expect(SRC).toMatch(/canReachMarketplace: boolean;/);
      expect(SRC).not.toMatch(/canReachMarketplace\s*=\s*true/);
      expect(SRC).toMatch(/canReachMarketplace,\n\}: ConnectorsClientProps/);
    });

    it("gates the toolbar's + Connector action AND its leading divider", () => {
      // Both live inside the same branch, so hiding the action never leaves a
      // doubled hairline behind it.
      expect(SRC).toMatch(
        /\{canReachMarketplace \? \(\s*<>\s*<ToolbarSeparator \/>\s*<ToolbarGroup>[\s\S]*?href="\/configuration\/marketplace\?tab=connector"/,
      );
    });

    it("gates the closing CTA on the SAME fact, so the pair is never split", () => {
      expect(SRC).toMatch(/showInstallCta = canReachMarketplace &&/);
    });
  });

  describe("the spec's 24px clearance above the closing CTA", () => {
    // The spec draws the grid with no bottom padding and the CTA row with
    // `margin: 24px 0 4px`, so the CTA sits 24px below the last card row.
    // The grid does not scroll (it has no bounded height), so a fade band
    // over its bottom gutter draws nothing and the gutter is only empty
    // space. The list has no fade and no bottom gutter.
    const listClass = () => {
      const m = SRC.match(/data-conformance-id="connector-grid"\s*className="([^"]*)"/);
      expect(m).not.toBeNull();
      return m![1];
    };

    it("gives the list no fade band and no bottom gutter", () => {
      expect(listClass()).not.toContain("faded-bottom");
      expect(listClass()).not.toMatch(/\b(md:)?pb-\d+/);
    });

    it("puts the CTA 24px below the list and 4px above the page end", () => {
      expect(SRC).toContain('<div className="mt-6 flex justify-center mb-1">');
    });

    it("places the CTA OUTSIDE the list, and wraps neither in a positioned parent", () => {
      const ulClose = SRC.indexOf("</ul>");
      const ctaIdx = SRC.indexOf('data-testid="connectors-install-cta"');
      expect(ulClose).toBeGreaterThan(-1);
      expect(ctaIdx).toBeGreaterThan(ulClose);
      const between = SRC.slice(ulClose, ctaIdx);
      expect(between).not.toMatch(/className="[^"]*\b(relative|absolute|fixed|sticky)\b/);
    });
  });

  describe("cinatra#1482 — a self-declared cinatra.logo is contained, never stretched", () => {
    it("renders the manifest logo in the 20px tile with an EXPLICIT object-fit", () => {
      // The logo bytes come from the EXTENSION author, not from this repo, so
      // the aspect-ratio contract cannot rest on the asset's own viewBox /
      // preserveAspectRatio: `fill` is the CSS initial value, and a non-square
      // mark under it is stretched to the box. `object-contain` letterboxes it.
      // red-first-expect: expected null not to be null
      const img = TILE_SRC.match(/<img\s+src=\{logo\}[\s\S]*?\/>/);
      expect(img).not.toBeNull();
      expect(img![0]).toMatch(/className="size-5 object-contain"/);
    });

    it("hands the host icon map's mark to the logo tile as its child", () => {
      // The wiring only. That the tile draws this child for a connector with no
      // cinatra.logo, and never beside a declared one, is proven by rendering:
      // connector-logo-tile-shared-4517 and connectors-logo-tile-anchors-5714.
      // red-first-expect: to match
      expect(SRC).toMatch(
        /<ConnectorLogoTile[^>]*\blogo=\{connector\.logo\}[^>]*>\s*\{iconForSlug\(connector\.slug\)\}\s*<\/ConnectorLogoTile>/,
      );
    });
  });
});

// The connector card draws the Card primitive of the default theme (the
// connectors drawing, section I, and the components drawing, Card): the 24px
// card radius, a 1px ring at foreground 5% in place of a border, the
// shadow-sm, a name at 18px / 500 with -0.012em tracking, a 14px logo tile
// corner, a 14px grid gap and auto-fill columns of at least 300px. On hover
// the ground stays and the shadow deepens to shadow-md. Each value that the
// retro pack draws differently is a variable whose fallback is the default
// value; the ONE retro pack rule sets the retro value, so retro does not
// change.
describe("the connector card draws the Card primitive", () => {
  const RETRO = readFileSync(join(__dirname, "..", "..", "..", "design", "src", "retro.css"), "utf8");
  const TOKENS = readFileSync(join(__dirname, "..", "..", "..", "design", "src", "tokens.css"), "utf8");
  const PACK = RETRO.match(/\n  \[data-theme="retro"\] \{([^}]*)\}/)?.[1] ?? "";
  const card = (SRC.match(/data-testid="connector-card"[\s\S]*?className="([^"]+)"/)?.[1] ?? "").split(/\s+/);
  const grid = (SRC.match(/data-conformance-id="connector-grid"\s*className="([^"]+)"/)?.[1] ?? "").split(/\s+/);
  const name = (SRC.match(/<h3 data-slot="connector-card-name" className="([^"]+)"/)?.[1] ?? "").split(/\s+/);
  // The paired tile is drawn in this file; the single tile is the card size of
  // the shared ConnectorLogoTile (cinatra#4517).
  const tile = [
    ...[...SRC.matchAll(/className="([^"]*bg-logo-tile[^"]*)"/g)].map((m) => m[1]),
    ...[...TILE_SRC.matchAll(/\bcard: "([^"]*bg-logo-tile[^"]*)"/g)].map((m) => m[1]),
  ].map((c) => c.split(/\s+/));

  it("takes the card radius token (--r-card) of the pack, and retro keeps 16px", () => {
    // The card reads rounded-card, the --r-card token of the pack. The
    // default-pack value (24px, the stock Card) comes with the token change
    // of its own PR; this card does not depend on the value.
    expect(card).toContain("rounded-card");
    expect(card.some((c) => /^rounded-(?!card$)/.test(c))).toBe(false);
    const retro = TOKENS.match(/:root\[data-theme="retro"\]:not\(\[data-mode="dark"\]\),[\s\S]*?--r-card: ([^;]+);/)?.[1];
    expect(retro).toBe("1rem");
  });

  it("draws a ring in place of the border; retro keeps the 1px border and no ring", () => {
    expect(card).toEqual(expect.arrayContaining([
      "border-[length:var(--connector-card-border-width,0px)]",
      "border-line",
      "ring-[length:var(--connector-card-ring-width,1px)]",
      "ring-foreground/5",
      "shadow-sm",
      "bg-surface",
    ]));
    expect(card).not.toContain("border");
    expect(PACK).toContain("--connector-card-border-width: 1px;");
    expect(PACK).toContain("--connector-card-ring-width: 0px;");
  });

  it("keeps the ground on hover and deepens the shadow; retro keeps its hover", () => {
    const hover = card.filter((c) => c.startsWith("hover:"));
    expect(hover).toEqual([
      "hover:border-foreground/30",
      "hover:bg-[var(--connector-card-hover-ground,var(--color-surface))]",
      "hover:shadow-[var(--connector-card-hover-shadow,var(--shadow-md))]",
    ]);
    expect(PACK).toContain("--connector-card-hover-ground: var(--color-surface-muted);");
    expect(PACK).toContain("--connector-card-hover-shadow: var(--shadow-sm);");
  });

  it("keeps the 16px card padding of 6742 (no 20px)", () => {
    expect(card).toContain("p-[var(--connector-card-padding,calc(var(--spacing)*4))]");
    expect(card).not.toContain("p-5");
  });

  it("draws the name at 18px / 500 with -0.012em tracking; retro keeps 16px / 600", () => {
    expect(name).toEqual([
      "[font-size:var(--connector-name-size,var(--text-lg))]",
      "[line-height:var(--connector-name-leading,1.5)]",
      "[letter-spacing:var(--connector-name-tracking,-0.012em)]",
      "[font-weight:var(--connector-name-weight,var(--font-weight-medium))]",
      "text-foreground",
    ]);
    expect(PACK).toContain("--connector-name-size: var(--text-base);");
    expect(PACK).toContain("--connector-name-leading: var(--text-base--line-height);");
    expect(PACK).toContain("--connector-name-tracking: normal;");
    expect(PACK).toContain("--connector-name-weight: var(--font-weight-semibold);");
  });

  it("gives every logo tile the 14px corner; retro keeps the control radius", () => {
    expect(tile.length).toBe(2);
    for (const t of tile) {
      expect(t).toContain("rounded-[var(--connector-logo-radius,var(--radius-xl))]");
      expect(t).not.toContain("rounded-control");
    }
    expect(PACK).toContain("--connector-logo-radius: var(--r-control);");
  });

  it("lays the grid out as auto-fill columns of at least 300px with a 14px gap; retro keeps 1-5 columns and 16px", () => {
    expect(grid).toEqual([
      "grid",
      "gap-[var(--connector-grid-gap,calc(var(--spacing)*3.5))]",
      "pt-4",
      "grid-cols-[var(--connector-grid-cols,repeat(auto-fill,minmax(min(300px,100%),1fr)))]",
      "md:grid-cols-[var(--connector-grid-cols-md,repeat(auto-fill,minmax(min(300px,100%),1fr)))]",
      "lg:grid-cols-[var(--connector-grid-cols-lg,repeat(auto-fill,minmax(min(300px,100%),1fr)))]",
      "xl:grid-cols-[var(--connector-grid-cols-xl,repeat(auto-fill,minmax(min(300px,100%),1fr)))]",
      "2xl:grid-cols-[var(--connector-grid-cols-2xl,repeat(auto-fill,minmax(min(300px,100%),1fr)))]",
    ]);
    // The list does not clip, so the ring and the shadow show at every edge.
    expect(grid).not.toContain("overflow-auto");
    expect(PACK).toContain("--connector-grid-gap: calc(var(--spacing) * 4);");
    expect(PACK).toContain("--connector-grid-cols: repeat(1, minmax(0, 1fr));");
    expect(PACK).toContain("--connector-grid-cols-md: repeat(2, minmax(0, 1fr));");
    expect(PACK).toContain("--connector-grid-cols-lg: repeat(3, minmax(0, 1fr));");
    expect(PACK).toContain("--connector-grid-cols-xl: repeat(4, minmax(0, 1fr));");
    expect(PACK).toContain("--connector-grid-cols-2xl: repeat(5, minmax(0, 1fr));");
  });

  it("keeps the count of a connected badge visible (2 connections)", () => {
    expect(SRC).toMatch(/<ConnectorBadge\s+connected=\{connector\.connected\}\s+label=\{connector\.connectedLabel\}\s*\/>/);
    expect(BADGE_SRC).toMatch(/\{label \? <span aria-hidden="true">\{label\}<\/span> : null\}/);
  });
});
