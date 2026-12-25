// cinatra#6747: the card token is the radius of the stock Card (24px) in the
// default theme. A small box that is not a card does not read that token: a
// notice takes the radius of the Alert, and each other box keeps its 14px.
// The retro theme draws both as before.

import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

const read = (rel: string) => readFileSync(join(process.cwd(), rel), "utf8");

const NOTICES: Array<[string, string]> = [
  ["packages/agents/src/orchestrator-stepper-panel.tsx", "rounded-2xl border border-warning/30 bg-warning/10 p-3"],
  ["packages/agents/src/orchestrator-stepper-panel.tsx", "rounded-2xl border border-warning/30 bg-warning/10 p-6"],
  ["packages/agents/src/instance-screens.tsx", "soft-panel rounded-2xl mb-4"],
  ["packages/agents/src/screens.tsx", "soft-panel rounded-2xl px-6 py-4 text-sm"],
  ["packages/agents/src/publish-decision-card-view.tsx", "rounded-2xl border border-line bg-surface px-3 py-2"],
  ["packages/extensions/src/screens/extension-resolution-panel.tsx", "soft-panel rounded-2xl p-3"],
];

describe("the corners of the boxes that are not cards", () => {
  it.each(NOTICES)("the notice in %s takes the radius of the Alert", (file, classes) => {
    expect(read("src/components/ui/alert.tsx")).toContain("rounded-2xl");
    expect(read(file)).toContain(classes);
  });

  it("each box that keeps its corner writes 14px, and retro.css gives it the retro card corner", () => {
    const files = execFileSync("git", ["grep", "-l", "data-corner=", "--", "src/**/*.tsx", "packages/**/*.tsx", ":!*__tests__*"], { encoding: "utf8" })
      .trim()
      .split("\n");
    expect(files.length).toBeGreaterThan(9);
    for (const file of files) expect(read(file), file).toContain("rounded-xl");
    expect(read("packages/design/src/retro.css")).toMatch(
      /\[data-theme="retro"\] \[data-corner="box"\] \{\s*border-radius: var\(--radius-card\);/,
    );
  });
});
