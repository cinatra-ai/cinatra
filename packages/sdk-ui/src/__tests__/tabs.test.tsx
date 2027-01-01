import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";

// The sdk-ui vitest env is `node` (no DOM render — see vitest.config.ts). Like
// the connectors-grid design-system contract tests, this is a module-load smoke
// + source-text contract over the portable tabs: the accessible tab SEMANTICS
// are delegated to Radix (roles / aria-selected / roving arrow-key focus / tab
// order), so the contract we assert here is (a) that delegation, (b) that the
// four tab components are the stock shadcn file of the host (cinatra#5902),
// (c) portability + connector-agnostic invariants, and (d) the consumer export
// wiring. `TabsListRow` is a composition of the application and lives in
// `src/tabs.tsx`, the module of the `./tabs` subpath.

const SRC_DIR = join(__dirname, "..");
const PKG_DIR = join(SRC_DIR, "..");
const tabsSrc = readFileSync(join(SRC_DIR, "ui", "tabs.tsx"), "utf8");
const rowSrc = readFileSync(join(SRC_DIR, "tabs.tsx"), "utf8");
const hostTabsSrc = readFileSync(join(PKG_DIR, "..", "..", "src", "components", "ui", "tabs.tsx"), "utf8");
const withoutImports = (source: string) => source.replace(/^import[\s\S]*?from\s+["'][^"']+["'];?[ \t]*$/gm, "");
const marketplaceSrc = readFileSync(join(SRC_DIR, "marketplace.ts"), "utf8");
const pkg = JSON.parse(readFileSync(join(PKG_DIR, "package.json"), "utf8")) as {
  exports: Record<string, string>;
};

describe("sdk-ui Tabs primitive — module load", () => {
  it("loads in node without throwing and exports the four parts", async () => {
    const mod = await import("../tabs");
    for (const name of ["Tabs", "TabsList", "TabsListRow", "TabsTrigger", "TabsContent"]) {
      expect(typeof (mod as Record<string, unknown>)[name]).toBe("function");
    }
  });
});

describe("sdk-ui Tabs primitive — under-header paired rule (design spec §Tabs)", () => {
  it("exports TabsListRow — the tablist row that pairs with the etched rule", () => {
    expect(rowSrc).toMatch(/function TabsListRow/);
    expect(rowSrc).toMatch(/export \{[^}]*\bTabsListRow\b[^}]*\}/);
  });

  it("lays the row out as tabs-left / rule-right (grid auto,1fr) and drops the list hairline", () => {
    // The tablist takes the left (auto) portion; the rule fills the 1fr to the
    // page edge. In the row the list drops its own bottom hairline so only the
    // etched paired-line reads (spec §Dividers: never stack two rules).
    expect(rowSrc).toContain("grid-cols-[auto_1fr]");
    // `border-b-0` is one class of the list's own class string; others may stand beside it.
    expect(rowSrc).toMatch(/TabsList className=\{cn\("(?:[^"]* )?border-b-0[ "]/);
    // Unseen room after the list gives the last tab its place when the row is too narrow for its tabs.
    expect(rowSrc).toMatch(/TabsList className=\{cn\("(?:[^"]* )?after:w-1[ "]/);
  });

  it("draws the rule with the design etched paired-line, not a plain hairline", () => {
    expect(rowSrc).toContain("divider-etched");
  });

  it("keeps the rule decorative (role=none / aria-hidden — it is not a tab stop)", () => {
    expect(rowSrc).toMatch(/role="none"/);
    expect(rowSrc).toMatch(/aria-hidden/);
  });

  it("stays dependency-light: the rule is inlined, NOT the host `@/` Separator", () => {
    // Portability contract for bundled-react connectors — the host composes
    // TabsListRow from a Separator component (an `@/components/ui/separator`
    // import), which this package cannot reach. The etched utility is inlined,
    // so there is no such import and no rendered <Separator/> JSX element (a
    // rendered one would require the forbidden import guarded here).
    expect(rowSrc).not.toMatch(/from ["']@\/components\/ui\/separator["']/);
    expect(rowSrc).not.toMatch(/<Separator[ />]/);
  });
});

describe("sdk-ui Tabs primitive — accessible semantics via Radix", () => {
  it("delegates tab semantics to the Radix Tabs primitive", () => {
    expect(tabsSrc).toMatch(/from "radix-ui"/);
    expect(tabsSrc).toMatch(/TabsPrimitive\.Root/);
    expect(tabsSrc).toMatch(/TabsPrimitive\.List/);
    expect(tabsSrc).toMatch(/TabsPrimitive\.Trigger/);
    expect(tabsSrc).toMatch(/TabsPrimitive\.Content/);
  });

  it("marks each part with a data-slot for styling hooks", () => {
    for (const slot of ["tabs", "tabs-list", "tabs-trigger", "tabs-content"]) {
      expect(tabsSrc).toContain(`data-slot="${slot}"`);
    }
  });
});

describe("sdk-ui Tabs primitive — the stock file of the host", () => {
  it("is the stock shadcn file that the host has, with relative import paths", () => {
    // A theme reaches the tabs through the stock classes and the slot names.
    // The retro stylesheet draws the underline tabs of the design system for
    // them (tabs-drawing-conformance.test.tsx holds those rules).
    expect(withoutImports(tabsSrc)).toBe(withoutImports(hostTabsSrc));
  });

  it("keeps a visible keyboard focus ring", () => {
    expect(tabsSrc).toMatch(/focus-visible:ring/);
  });
});

describe("sdk-ui Tabs primitive — portability + connector-agnostic invariants", () => {
  it("imports only within the package (no host `@/` app-local alias, no root barrel)", () => {
    for (const source of [tabsSrc, rowSrc]) {
      expect(source).not.toMatch(/from ["']@\//);
      expect(source).not.toMatch(/from ["']\.\.?\/index["']/);
    }
    expect(tabsSrc).toContain('from "../lib/utils"');
    expect(rowSrc).toContain('from "./lib/utils"');
    expect(rowSrc).toContain('from "./ui/tabs"');
  });

  it("names no connector (pure UI infra — the extension owns content + Help policy)", () => {
    for (const connector of [
      "github",
      "gmail",
      "google-calendar",
      "wordpress",
      "openai",
      "anthropic",
      "help",
      "Setup",
    ]) {
      expect(tabsSrc.toLowerCase()).not.toContain(connector.toLowerCase() + '"');
      expect(rowSrc.toLowerCase()).not.toContain(connector.toLowerCase() + '"');
    }
  });
});

describe("sdk-ui Tabs primitive — consumer export wiring", () => {
  it("has a dedicated `./tabs` subpath export (NOT added to the ratchet-locked root barrel)", () => {
    expect(pkg.exports["./tabs"]).toBe("./src/tabs.tsx");
    const indexSrc = readFileSync(join(SRC_DIR, "index.ts"), "utf8");
    expect(indexSrc).not.toMatch(/from ["']\.\/(ui\/)?tabs["']/);
  });

  it("is NOT re-exported from the marketplace barrel (keeps it off the app-route graph / route-graph ratchet)", () => {
    // Re-exporting Tabs from /marketplace would add it to the reachable-module
    // graph of every app route that transitively imports the barrel (via a
    // connector), tripping the no-new-rot ratchet. It ships only from ./tabs.
    expect(marketplaceSrc).not.toMatch(/from "\.\/(ui\/)?tabs"/);
    expect(marketplaceSrc).not.toMatch(/export \{[^}]*Tabs[^}]*\}/);
  });

  it("README documents Tabs as the deliberate export (and drops it from the NOT-vendored list)", () => {
    const readme = readFileSync(join(PKG_DIR, "README.md"), "utf8");
    // The stance is reconciled: Tabs is documented as the one exported primitive.
    expect(readme).toMatch(/deliberately-exported primitive:\s*`Tabs`/);
    expect(readme).toContain(
      'import { Tabs, TabsList, TabsTrigger, TabsContent } from "@cinatra-ai/sdk-ui/tabs";',
    );
    // The "NOT vendored" bullet must no longer name Tabs (else it self-contradicts).
    const notVendored = readme
      .split("\n")
      .find((l) => l.includes("are NOT vendored here"));
    expect(notVendored).toBeTruthy();
    expect(notVendored).not.toMatch(/`Tabs`/);
  });
});

describe("sdk-ui Tabs primitive — the rule starts immediately right of the last tab (cinatra#3216)", () => {
  // Ratified drawing, Dividers: "If a tablist is present in the same row, the
  // rule starts immediately to the right of the last tab and runs to the page
  // edge". The mirror carried `gap-7` (28 CSS px) on the row grid, the whole of
  // the hole between the last tab and the start of the rule.
  const rowClassName = (() => {
    const match = rowSrc.match(/<div className="(grid grid-cols-\[auto_1fr\][^"]*)">/);
    if (!match) throw new Error("no TabsListRow grid wrapper found in the SDK mirror");
    return match[1];
  })();

  it("declares no horizontal gap between the tablist column and the rule column", () => {
    const gaps = rowClassName
      .split(/\s+/)
      .filter((c) => /^(gap|gap-x|column-gap|space-x)-/.test(c));
    expect(
      gaps,
      `the row grid carries ${gaps.join(" ")}, which pushes the rule that far right of the last tab`,
    ).toEqual([]);
  });

  it("keeps the row end-aligned so the rule still closes the row on its baseline", () => {
    expect(rowClassName).toContain("items-end");
  });
});
