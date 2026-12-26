// The default theme holds no amber: since the 0.4.0 build of its pack the
// warning colours are ink on a grey ground. A warning reads from its icon and
// its words.

import { readFileSync } from "node:fs";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

const read = (rel: string) => readFileSync(join(process.cwd(), rel), "utf8");
const TOKENS = read("packages/design/src/tokens.css");

function neutralBlock(mode: "light" | "dark"): string {
  const begin = TOKENS.indexOf(`/* BEGIN GENERATED (shadcn-neutral, ${mode})`);
  const end = TOKENS.indexOf(`/* END GENERATED (shadcn-neutral, ${mode})`);
  expect(begin, `tokens.css holds the ${mode} block`).toBeGreaterThan(-1);
  expect(end).toBeGreaterThan(begin);
  return TOKENS.slice(begin, end);
}

/** True for a yellow, amber or orange: an oklch hue from 40 to 110 with chroma, or a hex with red > green > blue. */
function isAmber(value: string): boolean {
  const oklch = /oklch\(\s*[\d.]+%?\s+([\d.]+)\s+([\d.]+)/.exec(value);
  if (oklch) return Number(oklch[1]) > 0.03 && Number(oklch[2]) >= 40 && Number(oklch[2]) <= 110;
  const hex = /#([0-9a-f]{2})([0-9a-f]{2})([0-9a-f]{2})\b/i.exec(value);
  if (!hex) return false;
  const [r, g, b] = hex.slice(1).map((part) => Number.parseInt(part, 16));
  return r > g && g > b && r - b > 50;
}

describe("the default theme holds no amber", () => {
  it("the reading finds an amber value", () => {
    expect(isAmber("oklch(0.666 0.179 58.318)")).toBe(true);
    expect(isAmber("#9c7434")).toBe(true);
    expect(isAmber("oklch(0.577 0.245 27.325)")).toBe(false);
    expect(isAmber("#44657f")).toBe(false);
  });

  it.each(["light", "dark"] as const)("no token of the %s block is amber", (mode) => {
    const values = [...neutralBlock(mode).matchAll(/^\s*(--[\w-]+):\s*([^;]+);/gm)];
    expect(values.map((match) => match[1])).toEqual(expect.arrayContaining(["--warning", "--warning-soft", "--mustard-ink"]));
    expect(values.filter((match) => isAmber(match[2])).map((match) => match[1])).toEqual([]);
  });
});

describe("the partial chip of the permission matrix", () => {
  it("writes its name in the text colour, not in the ink for a full warning fill", () => {
    const page = read("src/app/configuration/permissions/page.tsx");
    expect(page).toContain('"border-warning/35 bg-warning/10 text-foreground"');
    expect(page).not.toContain("text-warning-foreground");
  });
});
