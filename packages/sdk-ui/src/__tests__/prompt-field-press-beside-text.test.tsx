// @vitest-environment jsdom
//
// A press inside the edge of the prompt box, beside the text, puts the caret into the text.
// Where it goes decides what the person types next: at the place of the text nearest to the
// press, and at the end where the browser cannot say. Never at the start of a kept draft.
//
// What this file does not see: the layout of a browser. The browser test of the box presses
// there and types.

import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { PromptField } from "../prompt-field";

if (typeof globalThis.ResizeObserver === "undefined") {
  globalThis.ResizeObserver = class {
    observe() {}
    unobserve() {}
    disconnect() {}
  } as unknown as typeof ResizeObserver;
}

const doc = document as unknown as { caretRangeFromPoint?: (x: number, y: number) => Range | null };

afterEach(() => {
  cleanup();
  window.localStorage.clear();
  window.getSelection()?.removeAllRanges();
  delete doc.caretRangeFromPoint;
});

const DRAFT = "Write a headline for";

function draw(text: string) {
  render(
    <PromptField
      storageKey="test-press" editorTestId="field" submitAriaLabel="Send message" onSubmit={() => {}}
      defaultValue={text}
      mentionables={[{ id: "1", handle: "anna", displayName: "Anna" }]}
    />,
  );
  return screen.getByTestId("field");
}

/** A press on the edge of the box, on no control. */
const press = (editor: HTMLElement) =>
  fireEvent.mouseDown(editor.closest('[data-slot="prompt-field"]')!, { button: 0, clientX: 500, clientY: 10 });

/** The text of the box that stands in front of the caret; null with no caret in the box. */
function beforeCaret(editor: HTMLElement): string | null {
  const selection = window.getSelection();
  if (!selection || selection.rangeCount === 0 || !editor.contains(selection.anchorNode)) return null;
  const range = document.createRange();
  range.selectNodeContents(editor);
  range.setEnd(selection.anchorNode!, selection.anchorOffset);
  return range.toString();
}

describe("a press beside the text of the prompt box", () => {
  it("puts the caret at the end of a kept draft where the browser cannot say the place", () => {
    const editor = draw(DRAFT);
    press(editor);
    expect(beforeCaret(editor)).toBe(DRAFT);
  });

  it("puts the caret at the place of the text nearest to the press", () => {
    const editor = draw(DRAFT);
    editor.getBoundingClientRect = () => ({ left: 10, right: 110, top: 0, bottom: 46 }) as DOMRect;
    const asked = vi.fn<(x: number, y: number) => Range>(() => {
      const range = document.createRange();
      range.setStart(editor.firstChild!, 5);
      return range;
    });
    doc.caretRangeFromPoint = asked;
    press(editor);
    // The press is right of the text: the place asked for is the last one inside its right edge.
    expect(asked).toHaveBeenCalledWith(109, 10);
    expect(beforeCaret(editor)).toBe("Write");
  });

  it("puts the caret in front of a name chip, never inside it", () => {
    const editor = draw("ask @anna now");
    const chip = editor.querySelector('[data-mention-handle="anna"]')!;
    doc.caretRangeFromPoint = () => {
      const range = document.createRange();
      range.setStart(chip.lastElementChild!.firstChild!, 2);
      return range;
    };
    press(editor);
    expect(beforeCaret(editor)).toBe("ask ");
  });
});
