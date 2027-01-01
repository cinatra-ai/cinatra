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

const doc = document as unknown as {
  caretRangeFromPoint?: (x: number, y: number) => Range | null;
  caretPositionFromPoint?: (x: number, y: number) => { offsetNode: Node; offset: number } | null;
};

afterEach(() => {
  cleanup();
  window.localStorage.clear();
  window.getSelection()?.removeAllRanges();
  delete doc.caretRangeFromPoint;
  delete doc.caretPositionFromPoint;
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

/** A press beside the text, on no control. */
const press = (editor: HTMLElement, clientX = 500) =>
  fireEvent.mouseDown(editor.parentElement!, { button: 0, clientX, clientY: 10 });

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

  it("reads the place from a browser that names a position and no range", () => {
    const editor = draw(DRAFT);
    doc.caretPositionFromPoint = () => ({ offsetNode: editor.firstChild!, offset: 5 });
    press(editor);
    expect(beforeCaret(editor)).toBe("Write");
  });

  it("reads the place before the text takes the focus, and the focus leaves the text where it is", () => {
    const editor = draw(DRAFT);
    const focused = vi.spyOn(editor, "focus");
    let focusedBeforeThePlace = -1;
    doc.caretRangeFromPoint = () => {
      focusedBeforeThePlace = focused.mock.calls.length;
      return null;
    };
    press(editor);
    expect(focused).toHaveBeenCalledWith({ preventScroll: true });
    expect(focusedBeforeThePlace).toBe(0);
  });

  it("puts the caret on the pressed side of a name chip, never inside it", () => {
    const editor = draw("ask @anna now");
    const chip = editor.querySelector('[data-mention-handle="anna"]')!;
    chip.getBoundingClientRect = () => ({ left: 40, right: 100 }) as DOMRect;
    doc.caretRangeFromPoint = () => {
      const range = document.createRange();
      range.setStart(chip.lastElementChild!.firstChild!, 2);
      return range;
    };
    press(editor, 45);
    expect(beforeCaret(editor)).toBe("ask ");
    press(editor, 95);
    expect(beforeCaret(editor)).toBe(`ask ${chip.textContent}`);
  });
});
