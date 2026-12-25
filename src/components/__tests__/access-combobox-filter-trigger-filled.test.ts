// The scope filter trigger of a list toolbar (AccessCombobox in multiple
// mode, used by ScopeFilterCombobox) is filled and has no border: the
// components drawing draws a picker trigger with the Input chrome (the input
// colour at 50%, a transparent border at rest), as the access picker does.
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";

const SRC = readFileSync(resolve(process.cwd(), "packages/sdk-ui/src/access-combobox.tsx"), "utf8");

describe("AccessCombobox multiple-mode trigger", () => {
  it("is filled with the input colour at 50% and has a transparent border", () => {
    const trigger = SRC.match(/const triggerButton = \(\s*<Button\b[\s\S]*?>/);
    expect(trigger).not.toBeNull();
    const m = trigger![0].match(/className="([^"]+)"/);
    expect(m).not.toBeNull();
    const c = m![1].split(/\s+/);
    expect(c).toEqual(expect.arrayContaining(["border-transparent", "bg-input/50", "dark:bg-input/50", "font-normal"]));
    expect(c).not.toContain("bg-surface-strong");
  });
});
