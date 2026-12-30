// @vitest-environment jsdom
// The open menu behind the plus of the prompt field, against its drawing: specs/shadcn-neutral/app-lifecycle-cards.html,
// section I. These tests hold what can be read without a browser: the parts of the menu with their classes, the rules of
// the retro theme that match its rows, and the place that the positioning code gives the menu. They calculate no place of
// a word, an icon or a switch: the picture of the open menu shows that.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { ExternalLinkIcon, PaperclipIcon } from "lucide-react";
import { PromptField } from "@cinatra-ai/sdk-ui/prompt-field";

import { DropdownMenu, DropdownMenuCheckboxItem, DropdownMenuContent, DropdownMenuGroup, DropdownMenuItem } from "../dropdown-menu";
import { Switch } from "../switch";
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

/** The menu as the drawing states it, "In a chat with a remote assistant", from the stock components. */
function openDrawing() {
  render(
    <DropdownMenu open>
      <DropdownMenuContent side="top" align="start" sideOffset={12} className="w-56">
        <DropdownMenuGroup>
          <DropdownMenuItem><PaperclipIcon />Upload files</DropdownMenuItem>
          <DropdownMenuItem><ExternalLinkIcon />Remote chat</DropdownMenuItem>
          <DropdownMenuCheckboxItem
            checked={false}
            className="pr-1.5 pl-8 [&_[data-slot='dropdown-menu-checkbox-item-indicator']]:hidden"
          >
            Skills autosave
            <Switch checked={false} tabIndex={-1} aria-hidden="true" className="ml-auto" />
          </DropdownMenuCheckboxItem>
        </DropdownMenuGroup>
      </DropdownMenuContent>
    </DropdownMenu>,
  );
  return screen.getByRole("menu");
}

/** An element as one line: its classes, its own styles and its data attributes, which the classes of the stock components
 *  answer to; below it, indented, its texts and its elements. `data-highlighted` is left out: it follows the focus. */
function lines(node: Node, indent = ""): string[] {
  if (!(node instanceof Element)) return [`${indent}"${node.textContent}"`];
  const drawn = [...node.attributes].filter(({ name }) => /^(class|style|data-(?!highlighted$).+)$/.test(name)).map(({ name, value }) => `${name}=${value}`);
  const inside = node.localName === "svg" ? [] : [...node.childNodes].flatMap((child) => lines(child, `${indent}  `));
  return [`${indent}${drawn.sort().join(" | ")}`, ...inside];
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
  ])("gets its left edge in line with the plus button and its place 12px above it, in a window of $windowWidth px", async ({ windowWidth, plusLeft }) => {
    layOut(windowWidth, plusLeft);
    const wrapper = openMenu().closest<HTMLElement>("[data-radix-popper-content-wrapper]")!;
    await waitFor(() => expect(wrapper.style.transform).toBe(`translate(${plusLeft}px, ${PLUS.top - 12 - MENU.height}px)`));
  });

  it("carries the parts of the drawing and no other: the same rows, words, icons and switch, in the same order and with the same classes", () => {
    const drawing = lines(openDrawing());
    cleanup();
    expect(lines(openMenu({ label: "Remote chat", href: "https://example.com" }))).toEqual(drawing);
  });

  it("has in the retro stylesheet the paddings and the gap of that theme, and 28px of left padding for the row with the switch", () => {
    document.documentElement.dataset.theme = "retro";
    const menu = openMenu();
    // Every inline padding and gap in the rules of the retro stylesheet that name this menu and match the row, in source
    // order. Which of them wins in a browser is not read here.
    const given = (row: Element) =>
      RETRO_RULES.filter(({ selector }) => selector.includes("dropdown-menu-") && row.matches(selector))
        .flatMap(({ declarations }) => declarations.split(/; ?/))
        .filter((declaration) => /^(padding(?!-block|-top|-bottom)|(column-)?gap)/.test(declaration));
    expect(given(within(menu).getByRole("menuitem", { name: "Upload files" }))).toEqual([
      "gap: calc(var(--spacing) * 1.5)",
      "padding-inline: calc(var(--spacing) * 1.5)",
    ]);
    expect(given(within(menu).getByRole("menuitemcheckbox"))).toEqual([
      "gap: calc(var(--spacing) * 1.5)",
      "padding-left: calc(var(--spacing) * 7)",
    ]);
  });
});
