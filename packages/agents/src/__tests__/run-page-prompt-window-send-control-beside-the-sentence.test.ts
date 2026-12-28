import { existsSync, readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

import { RUN_WINDOW_PLACEHOLDERS } from "../hitl-conversation-panel";

function repoFile(relative: string): string {
  const cwd = process.cwd();
  for (const candidate of [`${cwd}/${relative}`, `${cwd}/../../${relative}`]) {
    if (existsSync(candidate)) return readFileSync(candidate, "utf8");
  }
  throw new Error(`file not found: ${relative}`);
}

describe("the send control clears the review sentence", () => {
  it("keeps the send button beside the flexible grid", () => {
    const field = repoFile("packages/sdk-ui/src/prompt-field.tsx");
    expect(field).toContain("flex items-end gap-2.5");
    expect(field).toContain("grid min-w-0 flex-1");
    const [before, send] = field.split('data-slot="prompt-field-send"');
    expect(before).toContain('data-slot="prompt-field-placeholder"');
    expect(before).toContain('data-slot="prompt-field-text"');
    expect(send?.split("</Button>")[0]).not.toMatch(/absolute|fixed/);
    const retro = repoFile("packages/design/src/retro.css");
    expect(retro).toMatch(/:is\(\[data-slot="prompt-field-text"\], \[data-slot="prompt-field-placeholder"\]\) \{\s*padding: 12px 56px 12px 16px/);
  });

  it("is the reading whose sentence is long enough to reach the control", () => {
    const sentences = Object.values(RUN_WINDOW_PLACEHOLDERS);
    const review = RUN_WINDOW_PLACEHOLDERS.review;
    expect(review).toBe("Ask Cinatra about this review, or ask for changes to the work…");
    expect(Math.max(...sentences.map((s) => s.length))).toBe(review.length);
  });
});
