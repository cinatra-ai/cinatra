import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const read = (file: string) => readFileSync(join(process.cwd(), "packages/design/src", file), "utf8");

describe("scope dashboard type", () => {
  const theme = read("theme.css");
  const retro = read("retro.css");
  it.each([
    ["caption", "14px", "1.5", '[data-slot="scope-caption"]', "13px"],
    ["empty-title", "14px", "1.4", '[data-slot="scope-empty"] p:first-child', "12.5px"],
    ["empty-help", "12px", "1.5", '[data-slot="scope-empty"] p + p', "11px"],
  ])("pins the default and retro %s values", (name, size, leading, selector, oldSize) => {
    const token = `--text-scope-${name}`;
    expect(theme).toContain(`${token}: ${size};`);
    expect(theme).toContain(`${token}--line-height: ${leading};`);
    expect(retro).toContain(`[data-theme="retro"] ${selector} {\n  font-size: ${oldSize};`);
    // The theme's own value would win over a token set for the retro pack.
    expect(retro).not.toContain(`${token}:`);
  });
});
