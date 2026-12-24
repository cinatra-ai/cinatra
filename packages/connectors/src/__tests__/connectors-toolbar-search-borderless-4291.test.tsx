// @vitest-environment jsdom
/**
 * The /connectors toolbar search is the toolbar's own borderless search pill
 * (cinatra#4291, under cinatra#3189).
 *
 *   pnpm exec vitest run --config vitest.config.ts --no-coverage packages/connectors/src/__tests__/connectors-toolbar-search-borderless-4291.test.tsx
 *
 * The drawing (design specs/app-components.html §Toolbar) says "embedded
 * controls: borderless" and "The search field keeps its white interactive
 * surface"; specs/app-connectors.html §I draws this search as a white 7px pill,
 * 34px tall, with the search glyph leading and no border. The page mounted a
 * standalone bordered <Input> instead. This test mounts the real
 * <ConnectorsClient>, finds the search field inside its toolbar, and reads the
 * rendered class lists. Tailwind is not compiled under jsdom, so the rendered
 * class list is the reading: it is what survives `cn()`/tailwind-merge and
 * reaches the DOM.
 */
import "@/components/__tests__/access-picker-jsdom-shims";
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";

import { retroRemap, retroRemapOn } from "@/components/ui/__tests__/retro-stylesheet-rules";

vi.mock("next/navigation", () => ({
  useRouter: () => ({ push: () => {}, refresh: () => {} }),
  usePathname: () => "/connectors",
  useSearchParams: () => new URLSearchParams(""),
}));

import { ConnectorsClient } from "../connectors-client";

afterEach(cleanup);

const BORDER_TOKEN = /^border(-|$)/;

function renderSearch(): { field: HTMLInputElement; toolbar: HTMLElement } {
  render(
    <ConnectorsClient
      cards={[]}
      scopeValue={[]}
      scopes={{ orgs: [], projects: [], canGrantWorkspace: false }}
      canReachMarketplace={false}
    />,
  );
  const field = screen.getByPlaceholderText("Search connectors") as HTMLInputElement;
  const toolbar = field.closest<HTMLElement>('[role="toolbar"]');
  if (!toolbar) throw new Error("the connectors search field is not inside a toolbar");
  return { field, toolbar };
}

function classes(el: Element): string[] {
  return el.className.split(/\s+/).filter(Boolean);
}

function pillOf(field: HTMLElement): HTMLElement {
  const pill = field.closest<HTMLElement>('[data-slot="input-group"]');
  if (!pill) throw new Error("the search field has no toolbar search pill around it");
  return pill;
}

describe("cinatra#4291 — /connectors: the toolbar search is the borderless toolbar search pill", () => {
  it("sits inside the Connectors filters toolbar", () => {
    const { toolbar } = renderSearch();
    expect(toolbar.getAttribute("aria-label")).toBe("Connectors filters");
  });

  it("mounts the toolbar's own search input, not a standalone Input", () => {
    const { field } = renderSearch();
    // The toolbar search is the stock input group inside the toolbar's wrapper.
    expect(field.getAttribute("data-slot")).toBe("input-group-control");
    expect(pillOf(field).parentElement?.getAttribute("data-slot")).toBe("toolbar-search");
  });

  it("the field carries no border, shadow or dark-mode fill of its own", () => {
    const { field } = renderSearch();
    const c = classes(field);
    expect(c).toContain("border-0");
    expect(c).toContain("shadow-none");
    expect(c).not.toContain("shadow-xs");
    expect(c).not.toContain("dark:bg-input-fill/30");
    expect(c).toContain("bg-transparent");
  });

  it("the pill is white, 7px round, 34px tall and has no border (retro)", () => {
    const { field, toolbar } = renderSearch();
    const pill = pillOf(field);
    expect(toolbar.contains(pill)).toBe(true);
    const c = classes(pill);
    // The pill holds the stock classes of the input group. The retro
    // stylesheet gives each of them the value of the drawing.
    expect(c).toEqual(expect.arrayContaining(["bg-input/50", "rounded-2xl", "h-8", "border-transparent"]));
    const group = '[data-slot="toolbar-search"] [data-slot="input-group"]';
    expect(retroRemapOn(group, "bg-input/50")).toBe("background-color: var(--surface-strong);");
    expect(retroRemap("input-group", "rounded-2xl")).toBe("border-radius: 7px;");
    expect(retroRemapOn(group, "h-8")).toBe("height: 34px;");
    expect(retroRemapOn(group, "border-transparent")).toBe("border-color: transparent;");
    expect(c.filter((t) => BORDER_TOKEN.test(t) && t !== "border" && t !== "border-transparent")).toEqual([]);
  });

  it("the pill draws the keyboard focus ring: --ring, at the toolbar buttons' strength", () => {
    const { field } = renderSearch();
    // The stock input group draws the ring when its control has the focus.
    const focus = classes(pillOf(field)).filter((t) => t.startsWith("has-[[data-slot=input-group-control]:focus-visible]:"));
    expect(focus.some((t) => t.endsWith(":ring-3"))).toBe(true);
    expect(focus.some((t) => t.endsWith(":ring-ring/30"))).toBe(true);
  });

  it("the pill leads with the search glyph, hidden from assistive technology", () => {
    const { field } = renderSearch();
    const glyph = pillOf(field).querySelector('svg[class~="lucide-search"]');
    expect(glyph).not.toBeNull();
    expect(glyph?.getAttribute("aria-hidden")).toBe("true");
    expect(pillOf(field).firstElementChild?.contains(glyph)).toBe(true);
  });

  it("draws the field 300px wide at every breakpoint, as the spec does", () => {
    // The design-system spec of the connectors page draws the toolbar search
    // at `width:300px`, in the retro, neutral and shadcn-neutral variants.
    // The spec has no breakpoint for this width.
    const { field } = renderSearch();
    const box = pillOf(field).parentElement?.parentElement as HTMLElement;
    const tokens = classes(box);
    expect(tokens).toEqual(expect.arrayContaining(["relative", "w-[300px]"]));
    expect(tokens.filter((t) => /(^|:)w-/.test(t))).toEqual(["w-[300px]"]);
  });

  it("names the field and keeps it a text field (no second, native clear glyph)", () => {
    const { field } = renderSearch();
    expect(field.getAttribute("aria-label")).toBe("Search connectors");
    expect(field.type).toBe("text");
  });

  it("the ✕ appears only while the field holds text, sits beside the pill (not in its label) and clears it", () => {
    const { field } = renderSearch();
    expect(screen.queryByRole("button", { name: "Clear search" })).toBeNull();
    fireEvent.change(field, { target: { value: "wordpress" } });
    expect(field.value).toBe("wordpress");
    const clear = screen.getByRole("button", { name: "Clear search" });
    const pill = pillOf(field);
    expect(pill.contains(clear)).toBe(false);
    expect(pill.parentElement?.parentElement?.contains(clear)).toBe(true);
    fireEvent.click(clear);
    expect(field.value).toBe("");
    expect(screen.queryByRole("button", { name: "Clear search" })).toBeNull();
  });
});
