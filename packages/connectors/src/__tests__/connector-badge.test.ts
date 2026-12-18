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

  it("renders the connected state as a SOLID success-variant badge wrapping PlugConnected (cinatra#1014, glyph #2356)", () => {
    // Still `variant="success"` (the shared ui/badge.tsx primitive is
    // vendored verbatim into 5 extension repos and stays untouched — see the
    // #1014 describe block below), but with a `className` override that
    // replaces the variant's default soft bg-success/10 tint with a SOLID
    // bg-success + white text-success-foreground chip. #2356 changed the GLYPH
    // inside the chip only; the #1014 solid treatment is unchanged.
    expect(SRC).toMatch(/variant="success"[\s\S]*?<PlugConnected\b/);
  });

  it("renders the disconnected state as a SOLID destructive-variant badge wrapping Unplug (cinatra#1014)", () => {
    // Untouched by #2356: `Unplug` IS the disconnected mark, and the new
    // connected glyph is derived from it.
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

  it("labels the badge for assistive tech (connected count / not connected)", () => {
    expect(SRC).toMatch(/aria-label=\{label \? `Connected \(\$\{label\}\)` : "Connected"\}/);
    expect(SRC).toContain('aria-label="Not connected"');
  });

  describe("cinatra#1014 — the badge is SOLID via a className override, not a shared-primitive edit", () => {
    it("overrides the connected badge to a filled bg-success + white text-success-foreground chip", () => {
      // The success tone is a tone of the application: `StatusBadge` holds it
      // (cinatra#5902 made ui/badge.tsx the stock shadcn file).
      const openTag = SRC.match(/<StatusBadge\s+variant="success"[\s\S]*?>/);
      expect(openTag).not.toBeNull();
      expect(openTag![0]).toMatch(/className="[^"]*\bbg-success\b[^"]*"/);
      expect(openTag![0]).toMatch(/className="[^"]*\btext-success-foreground\b[^"]*"/);
      expect(openTag![0]).toMatch(/className="[^"]*\bdark:bg-success\b[^"]*"/);
    });

    it("overrides the disconnected badge to a filled bg-destructive + white text-destructive-foreground chip", () => {
      const openTag = SRC.match(/<Badge\s+variant="destructive"[\s\S]*?>/);
      expect(openTag).not.toBeNull();
      expect(openTag![0]).toMatch(/className="[^"]*\bbg-destructive\b[^"]*"/);
      expect(openTag![0]).toMatch(/className="[^"]*\btext-destructive-foreground\b[^"]*"/);
      expect(openTag![0]).toMatch(/className="[^"]*\bdark:bg-destructive\b[^"]*"/);
    });

    it("adds no solid variant to the badge files: the solid look is a class of this call site", () => {
      // ui/badge.tsx is the stock shadcn file (cinatra#5902). The soft success
      // tone is a tone of the application and lives in status-badge.tsx. #1014
      // makes the solid look with a `className` at the connector-badge.tsx
      // call site, so no badge file has a solid variant.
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
