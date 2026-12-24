// The page-header rule sits 14px below the page head in the default theme
// (the components drawing: the rule has "margin-top: 14px"). The retro pack
// keeps its 24px: the retro pack rule of retro.css sets
// --page-header-rule-gap.
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";

const RULE = readFileSync(resolve(process.cwd(), "src/components/page-header-rule.tsx"), "utf8");
const RETRO = readFileSync(resolve(process.cwd(), "packages/design/src/retro.css"), "utf8");

describe("PageHeaderRule gap", () => {
  it("is 14px in the default pack, through a variable that a pack can set", () => {
    const m = RULE.match(/<Separator data-major decorative className="([^"]+)"/);
    expect(m).not.toBeNull();
    const c = m![1].split(/\s+/);
    expect(c).toContain("mt-[var(--page-header-rule-gap,calc(var(--spacing)*3.5))]");
    expect(c).not.toContain("mt-6");
  });

  it("stays 24px in the retro pack", () => {
    expect(RETRO).toMatch(/\[data-theme="retro"\] \{[^}]*--page-header-rule-gap: calc\(var\(--spacing\) \* 6\);[^}]*\}/);
  });
});
