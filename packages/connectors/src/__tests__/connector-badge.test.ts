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

  it("exports ConnectorBadge with the {connected,label,iconOnly} contract", () => {
    expect(SRC).toMatch(
      /export function ConnectorBadge\(\{\s*connected,\s*label,\s*iconOnly = false,\s*\}: \{\s*connected: boolean;\s*label\?: string;\s*iconOnly\?: boolean;\s*\}\)/,
    );
  });

  it("draws the icon-only tile badge from the --tile-badge-* pack tokens", () => {
    // The default pack holds the round icon-only badge of spec section I;
    // the retro pack keeps the stock pill (tokens.css core block, retro.css
    // pack rule).
    const shape = SRC.match(/const ICON_ONLY_BADGE =\s*"([^"]+)";/);
    expect(shape).not.toBeNull();
    expect(shape![1].split(/\s+/)).toEqual([
      "h-[var(--tile-badge-height,1.5rem)]",
      "w-[var(--tile-badge-width,1.5rem)]",
      "rounded-[var(--tile-badge-radius,calc(infinity*1px))]",
      "p-[var(--tile-badge-padding,0px)]",
      "has-data-[icon=inline-start]:pl-[var(--tile-badge-padding-start,0px)]",
      "[&>svg]:size-[var(--tile-badge-icon,0.875rem)]!",
    ]);
    expect(SRC).toMatch(/const ICON_ONLY_LABEL = "\[display:var\(--tile-badge-label,none\)\]";/);
    expect(SRC).toMatch(/const shape = iconOnly \? ICON_ONLY_BADGE : undefined;/);
  });

  it("the retro pack rule sets the stock pill; outside it the fallbacks draw the section I badge", () => {
    // The fallbacks sit in ICON_ONLY_BADGE (above). The retro values sit in
    // the pack rule of retro.css, in the base layer. A default in an
    // unlayered token file would win against that rule, so there is none.
    const retro = readFileSync(join(__dirname, "..", "..", "..", "design", "src", "retro.css"), "utf8");
    const tokens = readFileSync(join(__dirname, "..", "..", "..", "design", "src", "tokens.css"), "utf8");
    const value = (css: string, name: string) => new RegExp(`${name}:\\s*([^;]+);`).exec(css)?.[1];
    const pill = { height: "1.25rem", width: "fit-content", radius: "var(--radius-4xl)", padding: "0.125rem 0.5rem", "padding-start": "0.375rem", icon: "0.75rem", label: "inline" };
    for (const [key, v] of Object.entries(pill)) {
      expect(value(retro, `--tile-badge-${key}`)).toBe(v);
      expect(tokens).not.toContain(`--tile-badge-${key}:`);
    }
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

  it("keeps the connection-count label alongside the connected plug; the icon-only badge shows it per pack", () => {
    expect(SRC).toMatch(/<PlugConnected[\s\S]*?\{label \? \(\s*<span aria-hidden="true" className=\{iconOnly \? ICON_ONLY_LABEL : undefined\}>/);
  });

  it("declares the sdk-ui glyph dependency explicitly (cinatra#2356 AC)", () => {
    // The joined-plug glyph is imported from @cinatra-ai/sdk-ui, so this
    // package OWNS that workspace edge — an undeclared (phantom) dependency
    // would resolve only by hoisting accident.
    expect(PKG.dependencies?.["@cinatra-ai/sdk-ui"]).toBe("workspace:*");
  });

  it("labels the badge for assistive tech (connected count / not connected)", () => {
    expect(SRC).toMatch(/aria-label=\{label \? `Connected \(\$\{label\}\)` : "Connected"\}/);
    expect(SRC).toContain('aria-label="Not connected"');
  });

  describe("the badge uses the stock variant tint, with no colour override (replaces cinatra#1014)", () => {
    // The only className is the icon-only shape. It sets geometry, never a
    // colour, so the stock tone renders unchanged.
    it("the icon-only shape carries no colour class", () => {
      const shape = SRC.match(/const ICON_ONLY_BADGE =\s*"([^"]+)";/);
      expect(shape).not.toBeNull();
      expect(shape![1]).not.toMatch(/(^|\s)(dark:)?(bg|text|border|ring)-(?!\[)/);
    });

    it("gives the connected StatusBadge only the shape className", () => {
      const openTag = SRC.match(/<StatusBadge\s+variant="success"[\s\S]*?>/);
      expect(openTag).not.toBeNull();
      expect(openTag![0]).toContain("className={shape}");
      expect(openTag![0].match(/className=/g)).toHaveLength(1);
    });

    it("gives the disconnected Badge only the shape className", () => {
      const openTag = SRC.match(/<Badge\s+variant="destructive"[\s\S]*?>/);
      expect(openTag).not.toBeNull();
      expect(openTag![0]).toContain("className={shape}");
      expect(openTag![0].match(/className=/g)).toHaveLength(1);
    });

    it("draws no solid chip at the call site", () => {
      expect(SRC).not.toContain("text-success-foreground");
      expect(SRC).not.toContain("text-destructive-foreground");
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
