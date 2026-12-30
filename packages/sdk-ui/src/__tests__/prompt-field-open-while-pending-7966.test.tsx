// @vitest-environment jsdom
//
// A person can write the next message while the assistant answers (cinatra#7966).
// `openWhilePending` keeps the field open during that time. The button is Stop as long
// as there is no text, and Send as soon as there is some. A field that does not ask for
// it stays locked, as it always was.

import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { PromptField, type PromptFieldProps } from "../prompt-field";

if (typeof globalThis.ResizeObserver === "undefined") {
  globalThis.ResizeObserver = class {
    observe() {}
    unobserve() {}
    disconnect() {}
  } as unknown as typeof ResizeObserver;
}

afterEach(() => {
  cleanup();
  window.localStorage.clear();
});

const onSubmit = vi.fn();
const onStop = vi.fn();

function draw(props: Partial<PromptFieldProps>) {
  onSubmit.mockReset();
  onStop.mockReset();
  render(
    <PromptField
      storageKey="test-7966" editorTestId="field" submitAriaLabel="Send message" stopAriaLabel="Stop"
      onSubmit={onSubmit} onStop={onStop} {...props}
    />,
  );
}

const field = () => screen.getByTestId("field");
/** The one round button: its name is what a press on it does. */
const button = () => screen.getByRole("button", { name: /^(Send message|Stop)$/ }) as HTMLButtonElement;
const type = (text: string) => {
  field().textContent = text;
  fireEvent.input(field());
};

describe("a text field that stays open while the assistant answers", () => {
  it("takes text, at full strength", () => {
    draw({ pending: true, openWhilePending: true });
    expect(field().getAttribute("contenteditable")).toBe("true");
    expect(field().className).not.toContain("opacity-50");
  });

  it("stops the answer as long as nothing is written, also when there are only spaces", () => {
    draw({ pending: true, openWhilePending: true });
    expect(button().getAttribute("aria-label")).toBe("Stop");
    expect(button().querySelector("rect")).not.toBeNull();
    type("   ");
    fireEvent.click(button());
    expect(onStop).toHaveBeenCalledTimes(1);
    expect(onSubmit).not.toHaveBeenCalled();
  });

  it("stops the answer also where an empty field can be sent at other times", () => {
    draw({ pending: true, openWhilePending: true, canSubmitEmpty: true });
    fireEvent.keyDown(field(), { key: "Enter" });
    expect(onSubmit).not.toHaveBeenCalled();
    fireEvent.click(button());
    expect(onStop).toHaveBeenCalledTimes(1);
    expect(onSubmit).not.toHaveBeenCalled();
  });

  it("sends as soon as there is text, with the button and with Enter", () => {
    draw({ pending: true, openWhilePending: true });
    type("Add a line about delivery.");
    expect(button().getAttribute("aria-label")).toBe("Send message");
    expect(button().querySelector("rect")).toBeNull();
    fireEvent.click(button());
    fireEvent.keyDown(field(), { key: "Enter" });
    expect(onSubmit.mock.calls).toEqual([["Add a line about delivery."], ["Add a line about delivery."]]);
    expect(onStop).not.toHaveBeenCalled();
  });

  it("is the stop button again when the text is gone", () => {
    draw({ pending: true, openWhilePending: true });
    type("Add");
    type("");
    expect(button().getAttribute("aria-label")).toBe("Stop");
    fireEvent.click(button());
    expect(onStop).toHaveBeenCalledTimes(1);
  });

  it("never stops the answer with Enter", () => {
    draw({ pending: true, openWhilePending: true });
    fireEvent.keyDown(field(), { key: "Enter" });
    expect(onStop).not.toHaveBeenCalled();
    expect(onSubmit).not.toHaveBeenCalled();
  });

  it("takes files for the next message", () => {
    draw({ pending: true, openWhilePending: true, onAttachmentsSelected: vi.fn() });
    fireEvent.keyDown(screen.getByRole("button", { name: "Prompt options" }), { key: "Enter" });
    expect(screen.getByRole("menuitem", { name: "Upload files" }).getAttribute("aria-disabled")).toBeNull();
  });
});

describe("a text field that does not ask for it", () => {
  it("is locked while the assistant answers, and its button stops", () => {
    draw({ pending: true, defaultValue: "A text that was there", onAttachmentsSelected: vi.fn() });
    expect(field().getAttribute("contenteditable")).toBe("false");
    expect(field().className).toContain("opacity-50");
    expect(button().getAttribute("aria-label")).toBe("Stop");
    fireEvent.keyDown(field(), { key: "Enter" });
    fireEvent.click(button());
    expect(onSubmit).not.toHaveBeenCalled();
    expect(onStop).toHaveBeenCalledTimes(1);
    fireEvent.keyDown(screen.getByRole("button", { name: "Prompt options" }), { key: "Enter" });
    expect(screen.getByRole("menuitem", { name: "Upload files" }).getAttribute("aria-disabled")).toBe("true");
  });
});
