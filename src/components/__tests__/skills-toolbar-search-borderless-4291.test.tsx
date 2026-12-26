// @vitest-environment jsdom
/**
 * The /skills toolbar search is the toolbar's own borderless search pill
 * (cinatra#4291, under cinatra#3189).
 *
 *   pnpm exec vitest run --config vitest.config.ts --no-coverage src/components/__tests__/skills-toolbar-search-borderless-4291.test.tsx
 *
 * The test lives under the root include, beside the other toolbar render
 * tests that run under jsdom; it imports the real <SkillsToolbar> from
 * packages/skills by path.
 *
 * The drawing (design specs/app-components.html §Toolbar) says "embedded
 * controls: borderless" and "The search field keeps its white interactive
 * surface", and draws the search as a white 7px pill, 34px tall, with the
 * search glyph leading and no border. The page mounted a standalone bordered
 * <Input> instead. This test mounts the real <SkillsToolbar>, finds the search
 * field inside its toolbar, and reads the rendered class lists. Tailwind is not
 * compiled under jsdom, so the rendered class list is the reading: it is what
 * survives `cn()`/tailwind-merge and reaches the DOM.
 */
import "./access-picker-jsdom-shims";
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";

import { retroRemap, retroRemapOn } from "@/components/ui/__tests__/retro-stylesheet-rules";

vi.mock("next/navigation", () => ({
  useRouter: () => ({ push: () => {}, replace: () => {}, refresh: () => {} }),
  usePathname: () => "/skills",
  useSearchParams: () => new URLSearchParams(""),
}));

import { SkillsToolbar } from "../../../packages/skills/src/skills-toolbar";

afterEach(cleanup);

const BORDER_TOKEN = /^border(-|$)/;

function renderSearch(): { field: HTMLInputElement; toolbar: HTMLElement } {
  render(
    <SkillsToolbar
      basePath="/skills"
      query=""
      view="cards"
      scopeValue={[]}
      scopes={{ orgs: [], projects: [], canGrantWorkspace: false }}
      showAdmin={false}
    />,
  );
  const field = screen.getByPlaceholderText("Search skills or extensions") as HTMLInputElement;
  const toolbar = field.closest<HTMLElement>('[role="toolbar"]');
  if (!toolbar) throw new Error("the skills search field is not inside a toolbar");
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

describe("cinatra#4291 — /skills: the toolbar search is the borderless toolbar search pill", () => {
  it("sits inside the Skills filters toolbar", () => {
    const { toolbar } = renderSearch();
    expect(toolbar.getAttribute("aria-label")).toBe("Skills filters");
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

  it("keeps the field's width (180px, 260px from the lg breakpoint)", () => {
    const { field } = renderSearch();
    const box = pillOf(field).parentElement?.parentElement as HTMLElement;
    expect(classes(box)).toEqual(expect.arrayContaining(["w-[180px]", "lg:w-[260px]"]));
  });

  it("names the field and keeps it a search field", () => {
    const { field } = renderSearch();
    expect(field.getAttribute("aria-label")).toBe("Search skills or extensions");
    expect(field.type).toBe("search");
  });

  it("still takes typed text", () => {
    const { field } = renderSearch();
    fireEvent.change(field, { target: { value: "pdf" } });
    expect(field.value).toBe("pdf");
  });
});
