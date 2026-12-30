// @vitest-environment jsdom
// The open menu behind the plus of the prompt field, against its drawing: specs/shadcn-neutral/app-lifecycle-cards.html,
// section I. The place of the menu is computed by the real positioning code from a plus button
// of a given place and size; the paddings are read from the classes. No browser draws anything here.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { PromptField } from "@cinatra-ai/sdk-ui/prompt-field";

import { RETRO_RULES } from "./retro-stylesheet-rules";

vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });

const PLUS = { width: 32, height: 32, top: 700 };
const MENU = { width: 224, height: 100 };

/** Gives the page a size, the plus button its place, and the menu its size. */
function layOut(windowWidth: number, plusLeft: number) {
  vi.spyOn(document.documentElement, "clientWidth", "get").mockReturnValue(windowWidth);
  vi.spyOn(document.documentElement, "clientHeight", "get").mockReturnValue(800);
  const isPlus = (element: Element) => element.getAttribute("aria-label") === "Prompt options";
  const isMenu = (element: Element) => element.hasAttribute("data-radix-popper-content-wrapper") || element.getAttribute("role") === "menu";
  vi.spyOn(Element.prototype, "getBoundingClientRect").mockImplementation(function (this: Element) {
    if (isPlus(this)) return new DOMRect(plusLeft, PLUS.top, PLUS.width, PLUS.height);
    if (isMenu(this)) return new DOMRect(0, 0, MENU.width, MENU.height);
    return new DOMRect(0, 0, 0, 0);
  });
  vi.spyOn(HTMLElement.prototype, "offsetWidth", "get").mockImplementation(function (this: HTMLElement) {
    return isMenu(this) ? MENU.width : isPlus(this) ? PLUS.width : 0;
  });
  vi.spyOn(HTMLElement.prototype, "offsetHeight", "get").mockImplementation(function (this: HTMLElement) {
    return isMenu(this) ? MENU.height : isPlus(this) ? PLUS.height : 0;
  });
}

function openMenu(remoteChat?: { label: string; href: string }) {
  render(
    <PromptField
      storageKey="test-8745"
      onSubmit={() => {}}
      onAttachmentsSelected={() => {}}
      autosave={{ enabled: false, canToggle: true, onToggle: () => {} }}
      remoteChat={remoteChat}
    />,
  );
  fireEvent.keyDown(screen.getByRole("button", { name: "Prompt options" }), { key: "Enter" });
  return screen.getByRole("menu");
}

/** What a row draws, in order: its icon, its words and its switch. The hidden place of the check mark is left out. */
function parts(row: Element): string[] {
  return [...row.childNodes]
    .filter((node) => !(node instanceof HTMLElement && node.dataset.slot === "dropdown-menu-checkbox-item-indicator"))
    .filter((node) => !(node instanceof HTMLInputElement))
    .map((node) => (node instanceof SVGElement ? "icon" : node instanceof HTMLElement && node.dataset.slot === "switch" ? "switch" : (node.textContent ?? "")));
}

/** A size that a class or a rule states in spacing steps. Any other form (pixels, a missing value) fails here: without a
 *  number there is nothing to compare. */
function steps(value: string | undefined): number {
  expect(value, "a size in spacing steps").toMatch(/^\d+(\.\d+)?$/);
  return Number(value);
}

beforeEach(() => window.localStorage.clear());
afterEach(() => {
  cleanup();
  delete document.documentElement.dataset.theme;
  vi.restoreAllMocks();
});

describe("the open menu behind the plus (#8745)", () => {
  it.each([
    { windowWidth: 1440, plusLeft: 345 },
    { windowWidth: 360, plusLeft: 25 },
  ])("puts its left edge in line with the plus button, 12px above it, in a window of $windowWidth px", async ({ windowWidth, plusLeft }) => {
    layOut(windowWidth, plusLeft);
    const wrapper = openMenu().closest<HTMLElement>("[data-radix-popper-content-wrapper]")!;
    await waitFor(() => expect(wrapper.style.transform).toBe(`translate(${plusLeft}px, ${PLUS.top - 12 - MENU.height}px)`));
  });

  it("draws the rows of the drawing, each switch after its words", () => {
    const rows = openMenu({ label: "Remote chat", href: "https://example.com" }).querySelectorAll("[role^='menuitem']");
    expect([...rows].map(parts)).toEqual([
      ["icon", "Upload files"],
      ["icon", "Remote chat"],
      ["Skills autosave", "switch"],
    ]);
  });

  it("pushes the switch to the right end of its row, 6px from its edge", () => {
    const row = within(openMenu()).getByRole("menuitemcheckbox");
    expect(row.querySelector("[data-slot='switch']")!.classList).toContain("ml-auto");
    expect(row.className.match(/(?<=^|\s)(flex|p[rx]-\S+)(?=\s|$)/g)).toEqual(["flex", "pr-1.5"]);
  });

  it("starts the words beside the switch where the words beside an icon start", () => {
    const menu = openMenu();
    const spacing = (row: Element, pattern: RegExp) => steps(pattern.exec(row.className)?.[1]);
    const withIcon = within(menu).getByRole("menuitem", { name: "Upload files" });
    const wordsAfterIcon =
      spacing(withIcon, /(?:^|\s)px-(\S+)/) + spacing(withIcon, /\]:size-(\S+)/) + spacing(withIcon, /(?:^|\s)gap-(\S+)/);
    const withSwitch = within(menu).getByRole("menuitemcheckbox");
    expect(withSwitch.className.match(/(?<=^|\s)p[lx]-\S+/g)).toEqual([`pl-${wordsAfterIcon}`]);
  });

  it("starts them on one line in the retro theme too", () => {
    document.documentElement.dataset.theme = "retro";
    const menu = openMenu();
    // The last rule of the retro stylesheet that matches the row and sets the property, in whatever form it does.
    const ruled = (row: Element, property: RegExp) => {
      const values = RETRO_RULES.filter(({ selector }) => selector.includes("dropdown-menu-") && row.matches(selector))
        .flatMap(({ declarations }) => declarations.split(";").map((line) => line.split(/:(.*)/).map((part) => part.trim())))
        .filter(([name]) => property.test(name));
      return steps(/^calc\(var\(--spacing\) \* (\S+)\)$/.exec(values.at(-1)?.[1] ?? "")?.[1]);
    };
    const left = /^padding(-left|-inline|-inline-start)?$/;
    const gap = /^(column-)?gap$/;
    const withIcon = within(menu).getByRole("menuitem", { name: "Upload files" });
    const icon = steps(/\]:size-(\S+)/.exec(withIcon.className)?.[1]);
    const withSwitch = within(menu).getByRole("menuitemcheckbox");
    expect(ruled(withSwitch, left)).toBe(ruled(withIcon, left) + icon + ruled(withIcon, gap));
  });
});
