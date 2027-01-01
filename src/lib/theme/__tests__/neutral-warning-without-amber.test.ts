// Since the 0.4.0 build of its pack the warning colours of the default theme
// are ink on a grey ground. A warning reads from its icon and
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

describe("the warning colours of the default theme are grey", () => {
  it.each(["light", "dark"] as const)("the warning tokens of the %s block are grey", (mode) => {
    const names = ["--warning", "--warning-foreground", "--warning-soft", "--mustard-ink"];
    const values = [...neutralBlock(mode).matchAll(/^\s*(--[\w-]+):\s*([^;]+);/gm)].filter((match) => names.includes(match[1]));
    expect(values.map((match) => match[1]).sort()).toEqual([...names].sort());
    // An oklch value with chroma 0; a var() reference or any other form fails.
    const grey = /^oklch\(\s*[\d.]+%?\s+0(?:\.0+)?\s+[\d.]+(?:\s*\/\s*[\d.]+%?)?\s*\)$/;
    expect(values.filter((match) => !grey.test(match[2].trim())).map((match) => `${match[1]}: ${match[2]}`)).toEqual([]);
  });
});

describe("the partial chip of the permission matrix", () => {
  it("writes its name in the text colour, not in the ink for a full warning fill", () => {
    const page = read("src/app/configuration/permissions/page.tsx");
    expect(page).toContain('"border-warning/35 bg-warning/10 text-foreground"');
    expect(page).not.toContain("text-warning-foreground");
  });
});
