import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import path from "node:path";

describe("ScopeBadge component contract", () => {
  const src = readFileSync(
    path.join(__dirname, "scope-badge.tsx"),
    "utf8",
  );

  it("exports the ScopeBadge component", () => {
    expect(src).toMatch(/export function ScopeBadge/);
  });

  it("exports the ScopeLevel type with all 5 variants", () => {
    expect(src).toMatch(/export type ScopeLevel\s*=/);
    expect(src).toMatch(/"user"/);
    expect(src).toMatch(/"team"/);
    expect(src).toMatch(/"organization"/);
    expect(src).toMatch(/"workspace"/);
    expect(src).toMatch(/"project"/);
  });

  it("uses cva from class-variance-authority", () => {
    expect(src).toMatch(/from "class-variance-authority"/);
    expect(src).toMatch(/cva\(/);
  });

  it("uses the extended cn from @cinatra-ai/sdk-ui (custom size tokens survive tailwind-merge)", () => {
    expect(src).toMatch(/from "@cinatra-ai\/sdk-ui\/lib\/utils"/);
    expect(src).toMatch(/\bcn\(/);
  });

  it("draws the user level in the action colour (primary/30, primary/10, primary)", () => {
    expect(src).toMatch(/border-primary\/30/);
    expect(src).toMatch(/bg-primary\/10/);
    expect(src).toMatch(/text-primary/);
  });

  it("draws the team level in the success tint (success/30, success/10, success)", () => {
    expect(src).toMatch(/border-success\/30/);
    expect(src).toMatch(/bg-success\/10/);
    expect(src).toMatch(/text-success/);
  });

  it("draws the organization level in the fourth chart colour (chart-4/30, chart-4/10, chart-4)", () => {
    expect(src).toMatch(/border-chart-4\/30/);
    expect(src).toMatch(/bg-chart-4\/10/);
    expect(src).toMatch(/text-chart-4/);
  });

  it("draws the workspace level in the warning tint with its ink (warning/40, warning/15, mustard-ink)", () => {
    expect(src).toMatch(/border-warning\/40/);
    expect(src).toMatch(/bg-warning\/15/);
    expect(src).toMatch(/text-mustard-ink/);
  });

  it("includes the project level using semantic tokens (border-line + bg-surface-strong)", () => {
    expect(src).toMatch(/border-line/);
    expect(src).toMatch(/bg-surface-strong/);
    expect(src).toMatch(/text-foreground/);
  });

  it("uses the canonical badge wrapper classes from UI-SPEC", () => {
    // Per 202-UI-SPEC §Component Inventory — must include these exact utility classes
    expect(src).toMatch(/inline-flex/);
    expect(src).toMatch(/items-center/);
    expect(src).toMatch(/rounded-full/);
    expect(src).toMatch(/px-2\.5/);
    expect(src).toMatch(/py-0\.5/);
    expect(src).toMatch(/text-badge-xs/); // 10px badge size via the named design token
    expect(src).toMatch(/label-weight-600/); // the small label of the theme: capitals in the retro pack only
    expect(src).toMatch(/label-case/);
    expect(src).toMatch(/tracking-badge/); // --badge-tracking (0.14em) via the named design token, cinatra#886
  });
});
