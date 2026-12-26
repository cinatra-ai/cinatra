// cinatra#6747: the card token is the radius of the stock Card (24px) in the
// default theme. A small box that is not a card does not read that token: a
// notice takes the radius of the Alert, and each other box keeps its 14px.
// The retro theme draws both as before.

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

// Each box by itself: its mark for the retro theme together with its 14px. The
// final row of a transcript sets both apart from each other, so it has two rows.
const BOXES: Array<[string, string]> = [
  ['packages/agents/src/agentic-run-panel.tsx', '? "rounded-xl border border-line bg-surface-strong px-4 py-3"'],
  ['packages/agents/src/agentic-run-panel.tsx', 'data-corner={isFinal ? "box" : undefined}'],
  ['packages/agents/src/import-form.tsx', 'data-corner="box" className="soft-panel flex flex-col gap-3 rounded-xl p-4"'],
  ['packages/agents/src/orchestrator-sub-agent-node.tsx', 'data-corner="box" className="soft-panel rounded-xl flex items-center gap-3 px-4 py-3"'],
  ['packages/agents/src/publish-decision-card-view.tsx', 'data-corner="box" className="mt-1 min-w-0 max-w-full overflow-x-auto rounded-xl border border-line"'],
  ['packages/extensions/src/screens/extension-resolution-panel.tsx', 'data-corner="box" className="soft-panel rounded-xl p-3 flex flex-col gap-2"'],
  ['src/app/configuration/skills/_matches-cron-picker.tsx', 'data-corner="box" className="rounded-xl border border-line bg-surface px-4 py-3"'],
  ['src/app/configuration/webhooks/_components/webhooks-table.tsx', 'data-corner="box" className="overflow-hidden rounded-xl border border-line bg-surface"'],
  ['src/app/design-fixtures/marketplace-detail-modal/modal-fixtures.tsx', 'data-corner="box" className="flex items-center justify-between gap-4 rounded-xl border'],
  ['src/app/design-fixtures/sidebar-fixture.tsx', 'data-corner="box" className="relative w-[280px] overflow-hidden rounded-xl border'],
  ['src/app/design-fixtures/sidebar-fixture.tsx', 'data-corner="box" className="relative w-[72px] overflow-hidden rounded-xl border'],
  ['src/app/design-fixtures/sidebar-fixture.tsx', 'data-corner="box" className="relative w-[288px] overflow-hidden rounded-xl border'],
  ['src/app/setup/model/anthropic-provider-step.tsx', 'data-corner="box" className="mt-4 flex items-start gap-3 rounded-xl border'],
  ['src/components/marketplace-detail-header.tsx', 'data-corner="box" className="relative mt-4 flex min-h-[150px] flex-col justify-between gap-6 overflow-hidden rounded-xl border'],
];

describe("the corners of the boxes that are not cards", () => {
  it.each(NOTICES)("the notice in %s takes the radius of the Alert", (file, classes) => {
    expect(read("src/components/ui/alert.tsx")).toContain("rounded-2xl");
    expect(read(file)).toContain(classes);
  });

  it.each(BOXES)("the box in %s keeps its 14px and its mark: %s", (file, box) => {
    expect(read(file)).toContain(box);
  });

  it("retro.css gives a marked box the retro card corner", () => {
    expect(read("packages/design/src/retro.css")).toMatch(
      /\[data-theme="retro"\] \[data-corner="box"\] \{\s*border-radius: var\(--radius-card\);/,
    );
  });
});
