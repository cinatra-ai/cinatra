// @vitest-environment jsdom
//
// A person can write the next message while the assistant answers (cinatra#7966).
// `openWhilePending` keeps the field open during that time. The button is Stop as long
// as there is no text, and Send as soon as there is some. A field that does not ask for
// it stays locked, as it always was.
//
// What this file does not see: a real input method, and the picker of files of a browser. The
// keys of a word that is composed are events with the two marks that browsers give them.

import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { ArrowUp } from "lucide-react";
import { PromptField, type PromptFieldProps } from "../prompt-field";

if (typeof globalThis.ResizeObserver === "undefined") {
  globalThis.ResizeObserver = class {
    observe() {}
    unobserve() {}
    disconnect() {}
  } as unknown as typeof ResizeObserver;
}

// The list of names scrolls to the chosen one, and jsdom has no layout.
Element.prototype.scrollIntoView ??= () => {};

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
/** An element with all its attributes and everything in it. */
type Drawn = [tag: string, attributes: Record<string, string>, ...inside: Drawn[]];
const drawn = (element: Element): Drawn =>
  [element.localName, Object.fromEntries(Array.from(element.attributes, ({ name, value }) => [name, value])), ...Array.from(element.children, drawn)];
/** The name of the button and its whole drawing. */
const shown = () => [button().getAttribute("aria-label"), button().textContent, ...Array.from(button().children, drawn)];
// The signs of the drawing at 16px: the small filled square (11 of 24) and the arrow with its line of 2.
const STOP = ["Stop", "", ["svg", { viewBox: "0 0 24 24", fill: "currentColor", class: "size-4" },
  ["rect", { x: "6.5", y: "6.5", width: "11", height: "11", rx: "2" }]]];
const arrow = render(<ArrowUp className="size-4" />);
const SEND = ["Send message", "", drawn(arrow.container.firstElementChild!)];
arrow.unmount();
arrow.container.remove();
const type = (text: string) => {
  field().textContent = text;
  fireEvent.input(field());
};

const picker = () => document.querySelector<HTMLInputElement>('input[type="file"]')!;
/** Press "Upload files" in the menu. True: the field asks the browser for files. */
function asksForFiles(): boolean {
  const asked = vi.fn();
  picker().addEventListener("click", asked);
  fireEvent.keyDown(screen.getByRole("button", { name: "Prompt options" }), { key: "Enter" });
  fireEvent.click(screen.getByRole("menuitem", { name: "Upload files" }));
  return asked.mock.calls.length === 1;
}

describe("a text field that stays open while the assistant answers", () => {
  it("takes text, at full strength", () => {
    draw({ pending: true, openWhilePending: true });
    expect(field().getAttribute("contenteditable")).toBe("true");
    expect(field().className).not.toContain("opacity-50");
  });

  it("stops the answer as long as nothing is written, also when there are only spaces", () => {
    draw({ pending: true, openWhilePending: true });
    expect(shown()).toEqual(STOP);
    type("   ");
    expect(shown()).toEqual(STOP);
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
    expect(shown()).toEqual(SEND);
    fireEvent.click(button());
    fireEvent.keyDown(field(), { key: "Enter" });
    expect(onSubmit.mock.calls).toEqual([["Add a line about delivery."], ["Add a line about delivery."]]);
    expect(onStop).not.toHaveBeenCalled();
  });

  it("is the stop button again when the text is gone", () => {
    draw({ pending: true, openWhilePending: true });
    type("Add");
    type("");
    expect(shown()).toEqual(STOP);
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
    const onAttachmentsSelected = vi.fn();
    draw({ pending: true, openWhilePending: true, onAttachmentsSelected });
    expect(asksForFiles()).toBe(true);
    const files = [new File(["a"], "plan.pdf"), new File(["b"], "list.csv")];
    fireEvent.change(picker(), { target: { files } });
    expect(onAttachmentsSelected.mock.calls).toEqual([[files]]);
    expect(onAttachmentsSelected.mock.calls[0]![0][0]).toBe(files[0]);
  });
});

describe("the button in every state of the field", () => {
  // Without an answer the button sends, with one it stops. Only an open field with a text in it
  // sends while an answer runs. A button without anything to do is disabled.
  // answer runs | open while it runs | disabled | text | what the button is, with onStop | without onStop
  const table = `
    no  | no  | no  | no  | send, disabled | send, disabled
    no  | no  | no  | yes | send           | send
    no  | no  | yes | no  | send, disabled | send, disabled
    no  | no  | yes | yes | send, disabled | send, disabled
    no  | yes | no  | no  | send, disabled | send, disabled
    no  | yes | no  | yes | send           | send
    no  | yes | yes | no  | send, disabled | send, disabled
    no  | yes | yes | yes | send, disabled | send, disabled
    yes | no  | no  | no  | stop           | stop, disabled
    yes | no  | no  | yes | stop           | stop, disabled
    yes | no  | yes | no  | stop           | stop, disabled
    yes | no  | yes | yes | stop           | stop, disabled
    yes | yes | no  | no  | stop           | stop, disabled
    yes | yes | no  | yes | send           | send
    yes | yes | yes | no  | stop           | stop, disabled
    yes | yes | yes | yes | stop           | stop, disabled`;
  const states = table.trim().split("\n").flatMap((line) => {
    const [pending, openWhilePending, disabled, text, withStop, withoutStop] = line.split("|").map((cell) => cell.trim());
    const props = { pending: pending === "yes", openWhilePending: openWhilePending === "yes", disabled: disabled === "yes", defaultValue: text === "yes" ? "Hello" : "" };
    return [[line.trim(), "onStop", props, withStop], [line.trim(), "no onStop", { ...props, onStop: undefined }, withoutStop]] as const;
  });

  it("knows all 32 states", () => {
    expect(new Set(states.map(([, , props]) => JSON.stringify([props.pending, props.openWhilePending, props.disabled, props.defaultValue, "onStop" in props]))).size).toBe(32);
  });

  it.each(states)("%s (%s)", (_line, _stop, props, is) => {
    draw(props);
    expect(shown()).toEqual(is!.startsWith("send") ? SEND : STOP);
    expect(button().disabled).toBe(is!.endsWith("disabled"));
    fireEvent.click(button());
    expect([onSubmit.mock.calls, onStop.mock.calls.length]).toEqual([is === "send" ? [["Hello"]] : [], is === "stop" ? 1 : 0]);
    // Enter does what Send does, and never what Stop does.
    onSubmit.mockReset();
    onStop.mockReset();
    fireEvent.keyDown(field(), { key: "Enter" });
    expect([onSubmit.mock.calls, onStop.mock.calls.length]).toEqual([is === "send" ? [["Hello"]] : [], 0]);
  });
});

describe("a word that is still being composed", () => {
  const roads = [["at other times", {}], ["while the assistant answers", { pending: true, openWhilePending: true }]] as const;
  const marks = [["most browsers", { isComposing: true }], ["Safari", { keyCode: 229 }]] as const;
  const cases = roads.flatMap(([when, props]) => marks.map(([browser, mark]) => [when, browser, props, mark] as const));

  it.each(cases)("is confirmed with Enter and not sent, %s, in %s", (_when, _browser, props, mark) => {
    draw(props);
    type("かな");
    expect(fireEvent.keyDown(field(), { key: "Enter", ...mark }), "the browser gets the key").toBe(true);
    expect([onSubmit.mock.calls, onStop.mock.calls]).toEqual([[], []]);
    expect(fireEvent.keyDown(field(), { key: "Enter" })).toBe(false);
    expect([onSubmit.mock.calls, onStop.mock.calls]).toEqual([[["かな"]], []]);
  });

  it.each(cases)("does not pick a name from the open list, %s, in %s", (_when, _browser, props, mark) => {
    const name = (id: string, handle: string) => ({ id, handle, displayName: handle, type: "assistant" as const });
    draw({ ...props, mentionables: [name("u-1", "writer"), name("u-2", "reader")] });
    field().textContent = "@";
    window.getSelection()!.collapse(field().firstChild, 1);
    fireEvent.input(field());
    const names = () => screen.queryAllByRole("option").map((option) => [option.textContent, option.getAttribute("aria-selected")]);
    const open = [["Wwriter", "true"], ["Rreader", "false"]];
    expect(names()).toEqual(open);
    for (const key of ["ArrowDown", "Enter", "Tab"]) expect(fireEvent.keyDown(field(), { key, ...mark }), key).toBe(true);
    expect([names(), field().textContent, onSubmit.mock.calls]).toEqual([open, "@", []]);
    fireEvent.keyDown(field(), { key: "Enter" });
    expect([names(), onSubmit.mock.calls]).toEqual([[], []]);
    fireEvent.keyDown(field(), { key: "Enter" });
    expect(onSubmit.mock.calls).toEqual([["@writer "]]);
  });
});

describe("a text field that does not ask for it", () => {
  it("is dimmed while it is locked and nothing can stop the answer", () => {
    draw({ pending: true, defaultValue: "A text that was there", onStop: undefined });
    expect(field().getAttribute("contenteditable")).toBe("false");
    expect(field().className).toContain("opacity-50");
  });

  it("is locked while the assistant answers, and its button stops", () => {
    draw({ pending: true, defaultValue: "A text that was there", onAttachmentsSelected: vi.fn() });
    expect(field().getAttribute("contenteditable")).toBe("false");
    // The text keeps its full strength where the button can stop the answer.
    expect(field().className).not.toContain("opacity-50");
    expect(shown()).toEqual(STOP);
    fireEvent.keyDown(field(), { key: "Enter" });
    fireEvent.click(button());
    expect(onSubmit).not.toHaveBeenCalled();
    expect(onStop).toHaveBeenCalledTimes(1);
    expect(asksForFiles()).toBe(false);
  });
});
