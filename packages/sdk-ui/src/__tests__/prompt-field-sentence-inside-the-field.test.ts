import { readFileSync } from "node:fs";
import path from "node:path";
import { expect, it } from "vitest";

const SOURCE = readFileSync(path.join(__dirname, "..", "prompt-field.tsx"), "utf8");

it("sizes one grid cell to the taller of the sentence and editor", () => {
  const area = SOURCE.slice(SOURCE.indexOf('<div className="relative grid'), SOURCE.indexOf('data-slot="prompt-field-send"'));
  expect(area).toContain('grid min-w-0 flex-1');
  expect(area.indexOf('data-slot="prompt-field-placeholder"')).toBeLessThan(area.indexOf('data-slot="prompt-field-text"'));
  for (const slot of ["placeholder", "text"]) {
    const classes = area.split(`data-slot="prompt-field-${slot}"`)[1]?.split('className={cn(')[1]?.split(')}')[0];
    expect(classes).toContain("col-start-1 row-start-1");
    expect(classes).toContain("py-[var(--prompt-field-pad-y,11.5px)] text-sm leading-[21px]");
    expect(classes).not.toMatch(/absolute|fixed|truncate|ellipsis|overflow-hidden|nowrap|line-clamp|\bp[lrxy]?-\d/);
  }
  expect(area).toContain("pointer-events-none");
  expect(area).toContain("select-none");
  expect(area).toContain("min-h-[calc(var(--prompt-field-rows)*1lh+2*var(--prompt-field-pad-y,11.5px))]");
  expect(SOURCE).toContain("MAX_AUTO_HEIGHT_PX = 240");
});
