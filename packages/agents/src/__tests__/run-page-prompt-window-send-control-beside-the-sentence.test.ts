/**
 * THE SEND CONTROL STANDS BESIDE THE SENTENCE, NOT ON TOP OF IT (cinatra#3222
 * item 3, fix leg 8).
 *
 * The ratified drawing, agent run and review surface, §X — "One window, five
 * readings":
 *
 *   "on every one of them it is the same window: the same panel above the
 *    field, the same field, the same send control, in the same place under the
 *    work it belongs to. One thing is read per surface — the sentence in the
 *    empty field, which names what the window does where it stands."
 *
 * WHAT THE FOURTH PROOF ROUND MEASURED. On the REVIEW reading the send control
 * stood ON the sentence: the field's editable box reserves the control's own
 * corner (`pr-14`), and the floating sentence beside it reserved NOTHING — it
 * carried the left inset and no right one — so the review reading's sentence,
 * the longest of the drawing's five, ran its last line under the round control.
 * A sentence a control sits on is not the sentence the drawing reads.
 *
 * WHAT IS PINNED HERE: the sentence's own box clears the control's corner, by
 * the SAME reservation the field's editable box makes, and that reservation is
 * at least the corner the control actually occupies — all three read from the
 * field's own tokens rather than typed in, so a change to the control's size or
 * place fails here instead of agreeing with a literal.
 *
 * Run:
 *   cd packages/agents && npx vitest run \
 *     src/__tests__/run-page-prompt-window-send-control-beside-the-sentence.test.ts
 */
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

const FIELD = repoFile("packages/sdk-ui/src/prompt-field.tsx");

describe.each(["plain", "primary", "run"])("%s field clears its send control", (form) => {
  const index = form === "run" ? 1 : 2;
  const control = FIELD.match(/runWindow\s*\? "(absolute [^"]+)"\s*: "(absolute [^"]+)"/)?.[index];
  const padding = FIELD.match(/const textPadding = runWindow \? "([^"]+)" : "([^"]+)"/)?.[index];

  function pixels(classes: string | undefined, property: string) {
    const match = classes?.split(" ").find(token => token.startsWith(property + "-"));
    expect(match, "the classes state " + property).toBeDefined();
    const value = match!.slice(property.length + 1);
    return value.startsWith("[") ? Number(value.slice(1, -3)) : Number(value) * 4;
  }

  it("reserves the same corner and left inset on both boxes", () => {
    const corner = pixels(control, "right") + pixels(control, "w");
    expect(pixels(padding, "pr") - corner).toBe(form === "run" ? 10 : 16);
    for (const marker of ["{isEmpty && placeholder && (", "ref={editorRef}"]) {
      const start = FIELD.indexOf("className={cn(", FIELD.indexOf(marker));
      expect(FIELD.slice(start, FIELD.indexOf(")}", start))).toMatch(/textPadding,[\s\S]*leftPadding,/);
    }
  });

  it("is the reading whose sentence is long enough to reach the control", () => {
    const sentences = Object.values(RUN_WINDOW_PLACEHOLDERS);
    const review = RUN_WINDOW_PLACEHOLDERS.review;
    expect(review).toBe("Ask Cinatra about this review, or ask for changes to the work…");
    expect(Math.max(...sentences.map((s) => s.length))).toBe(review.length);
  });
});
