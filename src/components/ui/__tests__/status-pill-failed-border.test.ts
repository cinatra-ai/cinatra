// The Failed and Declined status pills have no visible border in the default
// theme: the components drawing gives .pill.failed "border-color:
// transparent". The retro pack draws the solid chip with its own border
// (--status-chip-destructive, retro.css).
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";

const THEME = readFileSync(resolve(process.cwd(), "packages/design/src/theme.css"), "utf8");

describe("the destructive tint border", () => {
  it("is transparent outside the retro pack", () => {
    expect(THEME).toMatch(/--color-destructive-tint-border: var\(--status-chip-destructive, transparent\);/);
  });
});
