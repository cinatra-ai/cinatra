// The scope filter trigger of a list toolbar (AccessCombobox in multiple
// mode, used by ScopeFilterCombobox) is filled and has no border: the
// components drawing draws a picker trigger with the Input chrome (the input
// colour at 50%, a transparent border at rest), as the access picker does.
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { retroRemap } from "../ui/__tests__/retro-stylesheet-rules";

const SRC = readFileSync(resolve(process.cwd(), "packages/sdk-ui/src/access-combobox.tsx"), "utf8");

describe("AccessCombobox multiple-mode trigger", () => {
  it("is filled with the input colour at 50% and has a transparent border", () => {
    const trigger = SRC.match(/const triggerButton = \(\s*<Button\b[\s\S]*?>/);
    expect(trigger).not.toBeNull();
    // The ghost button: the transparent border of the button base and no
    // ground of its own, in light and dark mode (the outline button has a
    // border and a dark:bg-transparent ground).
    expect(trigger![0]).toMatch(/variant="ghost"/);
    const m = trigger![0].match(/className="([^"]+)"/);
    expect(m).not.toBeNull();
    const c = m![1].split(/\s+/);
    expect(c).toEqual(expect.arrayContaining(["bg-input/50", "font-normal"]));
    expect(c).not.toContain("bg-surface-strong");
  });

  it("is the same filled trigger in single mode (the form picker)", () => {
    // The components drawing: every picker trigger has the Input chrome.
    const trigger = SRC.match(/<PopoverTrigger asChild>\s*<Button\b[\s\S]*?>/);
    expect(trigger).not.toBeNull();
    expect(trigger![0]).toMatch(/variant="ghost"/);
    const m = trigger![0].match(/className="([^"]+)"/);
    expect(m).not.toBeNull();
    const c = m![1].split(/\s+/);
    expect(c).toEqual(expect.arrayContaining(["w-full", "bg-input/50", "font-normal"]));
    expect(c).not.toContain("border-line");
    expect(c).not.toContain("rounded-control");
  });

  it("opens a popover with the 2xl radius and a filled search field", () => {
    // The components drawing: the open popover has the 2xl radius; its
    // search field is the filled Input (no white ground of its own).
    const contents = SRC.match(/<PopoverContent\b[\s\S]*?>/g) ?? [];
    expect(contents.length).toBe(2);
    for (const c of contents) expect(c).toMatch(/className="[^"]*\brounded-2xl\b[^"]*"/);
    expect(SRC).not.toContain('className="bg-surface-strong h-8 pr-7"');
    expect(SRC).toMatch(/placeholder="Search…"[\s\S]*?className="h-8 pr-7"/);
  });

  it("keeps the retro popover corner on the 2xl popover of the picker", () => {
    // The picker popovers carry rounded-2xl; the retro pack draws every
    // popover with its 8px corner (--radius-lg), on the 3xl stock class and
    // on this one.
    expect(retroRemap("popover-content", "rounded-3xl")).toBe("border-radius: var(--radius-lg);");
    expect(retroRemap("popover-content", "rounded-2xl")).toBe("border-radius: var(--radius-lg);");
  });
});
