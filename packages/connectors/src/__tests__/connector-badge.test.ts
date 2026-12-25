/**
 * ConnectorBadge — shared connection-status badge contract.
 *
 * The badge was extracted from `connectors-client.tsx` into a SHARED component
 * so both the `/connectors` card grid AND the host-injected connector
 * setup-page header (the dispatch route `page.tsx`) render the SAME badge —
 * visual parity is structural, not copy-paste. Like the other connectors-package
 * tests this is a source-text assertion suite (the root vitest env is "node";
 * no DOM render), locking the design-system decisions the badge carries.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, it, expect } from "vitest";

const SRC = readFileSync(join(__dirname, "..", "connector-badge.tsx"), "utf8");
const PKG = JSON.parse(
  readFileSync(join(__dirname, "..", "..", "package.json"), "utf8"),
) as { dependencies?: Record<string, string> };
const BADGE_UI_SRC = readFileSync(
  join(__dirname, "..", "..", "..", "..", "src", "components", "ui", "badge.tsx"),
  "utf8",
);

const STATUS_BADGE_SRC = readFileSync(
  join(__dirname, "..", "..", "..", "..", "src", "components", "status-badge.tsx"),
  "utf8",
);

describe("ConnectorBadge shared component", () => {
  it("is a client component", () => {
    expect(SRC.startsWith('"use client"')).toBe(true);
  });

  it("exports ConnectorBadge with the {connected,label} contract", () => {
    expect(SRC).toMatch(
      /export function ConnectorBadge\(\{ connected, label \}: \{ connected: boolean; label\?: string \}\)/,
    );
  });

  it("uses the design-system Badge with the paired plug glyphs (cinatra#2356)", () => {
    // RE-SPECIFIED by cinatra#2356 (epic #2353; design/specs/app-connectors.html
    // 0.7.0, pinned at design@3d33cc800): the connected mark is the first-party
    // `PlugConnected` glyph — the two halves of `Unplug` with the gap closed —
    // NOT lucide's `PlugZap` (a half plug + a lightning bolt that never paired
    // with the disconnected mark). lucide has no joined-plug icon, so the glyph
    // is defined ONCE in `@cinatra-ai/sdk-ui/icons` (sdk-ui sits BELOW
    // @cinatra-ai/connectors in the dependency graph, declared in this package's
    // package.json) and imported here — never re-drawn per package.
    expect(SRC).toContain('from "@/components/ui/badge"');
    expect(SRC).toMatch(
      /import \{ PlugConnected \} from "@cinatra-ai\/sdk-ui\/icons"/,
    );
    expect(SRC).toContain("Unplug");
    expect(SRC).not.toContain("<PlugZap");
  });

  it("renders the connected state as a success-variant badge wrapping PlugConnected (glyph cinatra#2356)", () => {
    expect(SRC).toMatch(/variant="success"[\s\S]*?<PlugConnected\b/);
  });

  it("renders the disconnected state as a destructive-variant badge wrapping Unplug", () => {
    // `Unplug` IS the disconnected mark; the connected glyph is derived from it.
    expect(SRC).toMatch(/variant="destructive"[\s\S]*?<Unplug\b/);
  });

  it("keeps the connection-count label alongside the connected plug", () => {
    expect(SRC).toMatch(/<PlugConnected[\s\S]*?\{label \? <span/);
  });

  it("declares the sdk-ui glyph dependency explicitly (cinatra#2356 AC)", () => {
    // The joined-plug glyph is imported from @cinatra-ai/sdk-ui, so this
    // package OWNS that workspace edge — an undeclared (phantom) dependency
    // would resolve only by hoisting accident.
    expect(PKG.dependencies?.["@cinatra-ai/sdk-ui"]).toBe("workspace:*");
  });

  it("centres the glyph of an icon-only badge: no data-icon without a text", () => {
    // Stock shadcn sets data-icon on a badge glyph only when a text follows
    // it. The Badge rule `has-data-[icon=inline-start]:pl-1.5` gives 6px left
    // padding against the 8px right padding of `px-2`, so an icon-only badge
    // with data-icon draws its glyph 1px left of the centre.
    const disconnected = SRC.match(/<Badge\s+variant="destructive"[\s\S]*?<\/Badge>/);
    expect(disconnected).not.toBeNull();
    expect(disconnected![0]).toMatch(/<Unplug\b/);
    expect(disconnected![0]).not.toContain("data-icon");
    // The connected badge is icon-only when it has no label: the glyph gets
    // the inline-start slot only when the label text follows.
    expect(SRC).toContain(
      '<PlugConnected data-icon={label ? "inline-start" : undefined} aria-hidden="true" />',
    );
    expect(SRC).not.toContain('<PlugConnected data-icon="inline-start"');
  });

  it("draws the icon-only badge as the round 24px chip of the spec, with a 14px glyph", () => {
    // The spec draws the card status badge as a round icon-only chip: 24px
    // by 24px, no padding, a full radius, and a 14px glyph in the centre.
    // The stock Badge stays: only the size classes are added. The stock
    // `[&>svg]:size-3!` rule is overridden with the same important modifier.
    expect(SRC).toContain('const ICON_ONLY_CHIP = "size-6 p-0 rounded-full [&>svg]:size-3.5!";');
    // The disconnected badge is always icon-only.
    const disconnected = SRC.match(/<Badge\s+variant="destructive"[\s\S]*?>/);
    expect(disconnected).not.toBeNull();
    expect(disconnected![0]).toContain("className={cn(DISCONNECTED_CHIP, ICON_ONLY_CHIP)}");
    // The connected badge is icon-only only without a label. The
    // "Connected (n)" badge with a text keeps the stock size.
    const connected = SRC.match(/<StatusBadge\s+variant="success"[\s\S]*?>/);
    expect(connected).not.toBeNull();
    expect(connected![0]).toContain("className={cn(CONNECTED_CHIP, !label && ICON_ONLY_CHIP)}");
  });

  it("labels the badge for assistive tech: the spec names, with the count after a comma", () => {
    // The connectors drawing names the two states "Connected" and
    // "Not connected". An icon-only badge still says how many connections
    // it stands for: "Connected, 2 connections".
    expect(SRC).toMatch(/aria-label=\{label \? `Connected, \$\{label\}` : "Connected"\}/);
    expect(SRC).not.toContain("Connected (");
    expect(SRC).toContain('aria-label="Not connected"');
  });

  describe("the stock tint in the default theme, the solid chip in the retro pack (replaces cinatra#1014)", () => {
    const RETRO_SRC = readFileSync(
      join(__dirname, "..", "..", "..", "design", "src", "retro.css"),
      "utf8",
    );
    const THEME_SRC = readFileSync(
      join(__dirname, "..", "..", "..", "design", "src", "theme.css"),
      "utf8",
    );
    const TOKENS_SRC = readFileSync(
      join(__dirname, "..", "..", "..", "design", "src", "tokens.css"),
      "utf8",
    ).replace(/\/\*[\s\S]*?\*\//g, "");
    // The PACK rule of the retro stylesheet: the values of the retro root.
    const RETRO_PACK = (/\[data-theme="retro"\]\s*\{([^}]*)\}/.exec(RETRO_SRC.replace(/\/\*[\s\S]*?\*\//g, "")) ?? [])[1] ?? "";

    it("gives the connected StatusBadge the chip class: the tint token, the chip ink, the chip weight", () => {
      const openTag = SRC.match(/<StatusBadge\s+variant="success"[\s\S]*?>/);
      expect(openTag).not.toBeNull();
      expect(openTag![0]).toContain("className={cn(CONNECTED_CHIP, !label && ICON_ONLY_CHIP)}");
      expect(SRC).toContain(
        '"bg-success-tint! text-success-tint-foreground [font-weight:var(--status-chip-weight,var(--font-weight-medium))]!"',
      );
    });

    it("gives the disconnected Badge the chip class: the tint token and the chip ink", () => {
      const openTag = SRC.match(/<Badge\s+variant="destructive"[\s\S]*?>/);
      expect(openTag).not.toBeNull();
      expect(openTag![0]).toContain("className={cn(DISCONNECTED_CHIP, ICON_ONLY_CHIP)}");
      expect(SRC).toContain(
        '"bg-destructive-tint! text-destructive-tint-foreground"',
      );
    });

    it("draws the stock tint in the default theme: each fallback is the stock value", () => {
      // The tint token is 10% of the tone in light mode and 20% in dark mode,
      // the values of `bg-<tone>/10 dark:bg-<tone>/20`. The ink is the tone,
      // the weight is the stock `font-medium`.
      const alphas = [...TOKENS_SRC.matchAll(/([^{}]*)\{[^{}]*--status-tint-alpha:\s*([^;]+);[^{}]*\}/g)].map(
        ([, selectors, alpha]) => [selectors.trim().replace(/\s+/g, " "), alpha.trim()],
      );
      expect(alphas).toEqual([
        [':where(:root), [data-mode="light"]', "10%"],
        [':where(.dark), [data-mode="dark"]', "20%"],
      ]);
      expect(THEME_SRC).toContain(
        "--color-success-tint: var(--status-chip-success, color-mix(in oklab, var(--success) var(--status-tint-alpha), transparent));",
      );
      expect(THEME_SRC).toContain(
        "--color-destructive-tint: var(--status-chip-destructive, color-mix(in oklab, var(--destructive) var(--status-tint-alpha), transparent));",
      );
      expect(THEME_SRC).toContain("--color-success-tint-foreground: var(--status-chip-success-ink, var(--success));");
      expect(THEME_SRC).toContain("--color-destructive-tint-foreground: var(--status-chip-destructive-ink, var(--destructive));");
      // No `dark:` utility in the code (the comments name the stock one).
      expect(SRC.replace(/\/\/.*$/gm, "")).not.toMatch(/\bdark:/);
      expect(SRC).not.toContain("text-success-foreground");
      expect(SRC).not.toContain("text-destructive-foreground");
    });

    it("draws the solid chip of the retro drawing in the retro pack", () => {
      // The frozen retro drawing: the connected chip is the solid green, the
      // disconnected chip the solid red, each with the foreground ink.
      expect(RETRO_PACK).toMatch(/--status-chip-success:\s*var\(--success\);/);
      expect(RETRO_PACK).toMatch(/--status-chip-success-ink:\s*var\(--success-foreground\);/);
      expect(RETRO_PACK).toMatch(/--status-chip-destructive:\s*var\(--destructive\);/);
      expect(RETRO_PACK).toMatch(/--status-chip-destructive-ink:\s*var\(--destructive-foreground\);/);
      expect(RETRO_PACK).toMatch(/--status-chip-weight:\s*var\(--font-weight-semibold\);/);
    });

    it("keeps the stock tint strings in the badge files, with no solid variant", () => {
      // ui/badge.tsx is the stock shadcn file (cinatra#5902). The success
      // tone is a tone of the application and lives in status-badge.tsx.
      expect(STATUS_BADGE_SRC).toContain(
        "bg-success/10 text-success focus-visible:ring-success/20 dark:bg-success/20 dark:focus-visible:ring-success/40 [a]:hover:bg-success/20",
      );
      expect(BADGE_UI_SRC).toContain(
        "bg-destructive/10 text-destructive focus-visible:ring-destructive/20 dark:bg-destructive/20 dark:focus-visible:ring-destructive/40 [a]:hover:bg-destructive/20",
      );
      for (const source of [BADGE_UI_SRC, STATUS_BADGE_SRC]) {
        expect(source).not.toContain("success-solid");
        expect(source).not.toContain("destructive-solid");
      }
    });
  });
});
