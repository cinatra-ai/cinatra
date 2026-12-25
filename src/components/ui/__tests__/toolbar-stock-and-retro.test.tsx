// @vitest-environment jsdom
//
// Toolbar: a composite of stock parts (cinatra#5902).
//
//   pnpm exec vitest run src/components/ui/__tests__/toolbar-stock-and-retro.test.tsx
//
// Two things are held here. The stock form: each part of the toolbar is a
// registry component (button, separator, input group, badge) with its stock
// classes, and the bar adds stock classes only. The retro form: the ground,
// the sizes and the type of the retro drawing are rules of the retro
// stylesheet on those stock classes.
import { afterEach, describe, expect, it } from "vitest";
import { cleanup, render } from "@testing-library/react";

import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Separator } from "@/components/ui/separator";
import {
  Toolbar,
  ToolbarButton,
  ToolbarChild,
  ToolbarCount,
  ToolbarGroup,
  ToolbarSearchGroup,
  ToolbarSearchInput,
  ToolbarSeparator,
} from "@/components/ui/toolbar";
import { RETRO_DARK, RETRO_RULES, retroAdditive, retroRemap, retroRemapOn } from "./retro-stylesheet-rules";

afterEach(cleanup);

const tokens = (el: Element) => el.getAttribute("class")!.split(/\s+/).filter(Boolean).sort();
const stock = (ui: React.ReactElement) => {
  const { container } = render(ui);
  const out = tokens(container.firstElementChild as Element);
  cleanup();
  return out;
};

function bar() {
  return render(
    <div>
      <Toolbar aria-label="Library">
        <ToolbarGroup>
          <ToolbarButton active>
            All <ToolbarCount active>12</ToolbarCount>
          </ToolbarButton>
          <ToolbarButton>
            Drafts <ToolbarCount>3</ToolbarCount>
          </ToolbarButton>
          <ToolbarButton asChild>
            <a href="/upload">Upload</a>
          </ToolbarButton>
        </ToolbarGroup>
        <ToolbarSeparator />
        <ToolbarSearchGroup>
          <ToolbarSearchInput aria-label="Search the library" placeholder="Search" />
        </ToolbarSearchGroup>
      </Toolbar>
      <ToolbarChild level={2} aria-label="Drafts">
        <ToolbarButton active>Mine</ToolbarButton>
        <ToolbarSearchInput aria-label="Search the drafts" />
      </ToolbarChild>
      <ToolbarChild level={3} aria-label="Mine">
        <ToolbarButton>Recent</ToolbarButton>
      </ToolbarChild>
    </div>,
  );
}

describe("the stock form of the toolbar", () => {
  it("the bar and each child bar are toolbars with a name and stock classes only", () => {
    const { getByRole } = bar();
    for (const name of ["Library", "Drafts", "Mine"]) {
      const el = getByRole("toolbar", { name });
      for (const token of tokens(el)) {
        expect(token, `${name}: ${token}`).not.toMatch(/\[|toolbar|chip|surface|line|display|mono/);
      }
    }
    expect(getByRole("toolbar", { name: "Library" }).getAttribute("data-slot")).toBe("toolbar");
    expect(getByRole("toolbar", { name: "Drafts" }).getAttribute("data-level")).toBe("2");
    expect(getByRole("toolbar", { name: "Mine" }).getAttribute("data-level")).toBe("3");
  });

  it("the bar is the toolbar ground of the components drawing: the muted ground, no border, 48px, 8px inside", () => {
    // The components drawing: "ground var(--toolbar)", "no border", 48px
    // high. In the neutral pack --toolbar is --surface-muted, the ground of
    // the stock bg-muted. p-2 and the 32px controls give 48px.
    const { getByRole } = bar();
    const t = tokens(getByRole("toolbar", { name: "Library" }));
    expect(t).toEqual(expect.arrayContaining(["bg-muted", "min-h-12", "p-2"]));
    expect(t).not.toContain("border");
    expect(t).not.toContain("bg-background");
  });

  it("the bar and each child bar have the 2xl radius of the components drawing", () => {
    // The components drawing gives the toolbar "2xl radius" (18px in the
    // default pack). rounded-2xl is the stock class of that radius.
    const { getByRole } = bar();
    for (const name of ["Library", "Drafts", "Mine"]) {
      const el = getByRole("toolbar", { name });
      expect(tokens(el), name).toContain("rounded-2xl");
      expect(tokens(el), name).not.toContain("rounded-lg");
    }
  });

  it("a child bar sits below its parent, one step in for each level", () => {
    const { getByRole } = bar();
    expect(tokens(getByRole("toolbar", { name: "Drafts" }))).toEqual(expect.arrayContaining(["mt-1.5", "ml-5"]));
    expect(tokens(getByRole("toolbar", { name: "Mine" }))).toEqual(expect.arrayContaining(["mt-1.5", "ml-10"]));
  });

  it("a control is the stock ghost button; the selected control is the stock secondary button", () => {
    const ghost = stock(<Button variant="ghost" />);
    const secondary = stock(<Button variant="secondary" />);
    const { getByRole } = bar();
    const selected = getByRole("button", { name: /All/ });
    const plain = getByRole("button", { name: /Drafts/ });
    expect(tokens(selected)).toEqual(secondary);
    expect(tokens(plain)).toEqual(ghost);
    expect(selected.getAttribute("data-slot")).toBe("toolbar-button");
    expect(selected.getAttribute("data-active")).toBe("true");
    expect(selected.getAttribute("aria-pressed")).toBe("true");
    expect(plain.hasAttribute("data-active")).toBe(false);
  });

  it("a control of a child bar is the small stock button", () => {
    const small = stock(<Button variant="secondary" size="sm" />);
    const { getByRole } = bar();
    expect(tokens(getByRole("button", { name: "Mine" }))).toEqual(small);
    expect(getByRole("button", { name: "Recent" }).getAttribute("data-size")).toBe("sm");
  });

  it("`asChild` draws the child as the control, with the stock button classes", () => {
    const ghost = stock(<Button variant="ghost" />);
    const { getByRole } = bar();
    const link = getByRole("link", { name: "Upload" });
    expect(tokens(link)).toEqual(ghost);
    expect(link.getAttribute("data-slot")).toBe("toolbar-button");
    expect(link.hasAttribute("aria-pressed")).toBe(false);
  });

  it("the separator is the stock separator, upright and centred, in the foreground at 22%", () => {
    // The components drawing draws the toolbar separator in the foreground
    // colour at 22% ("oklch(0.145 0 0 / .22)"), not in the border colour.
    const { container } = bar();
    const el = container.querySelector('[data-slot="toolbar-separator"]') as HTMLElement;
    expect(el.getAttribute("data-orientation")).toBe("vertical");
    const base = stock(<Separator orientation="vertical" />).filter((t) => t !== "data-vertical:self-stretch" && t !== "bg-border");
    expect(tokens(el)).toEqual([...base, "bg-foreground/22", "mx-2", "data-vertical:h-6", "data-vertical:self-center"].sort());
  });

  it("the search field is the stock input group with a search icon and a named search box", () => {
    const { getByRole, container } = bar();
    const box = getByRole("searchbox", { name: "Search the library" });
    expect(box.getAttribute("data-slot")).toBe("input-group-control");
    const group = box.closest('[data-slot="input-group"]') as HTMLElement;
    expect(group).not.toBeNull();
    expect(group.querySelector('[data-slot="input-group-addon"] svg.lucide-search')).not.toBeNull();
    // The components drawing: a 15px magnifier 10px inside the field, the
    // text 8px after it.
    const icon = group.querySelector('[data-slot="input-group-addon"] svg.lucide-search') as SVGElement;
    expect(tokens(icon)).toContain("size-[15px]");
    expect(tokens(group.querySelector('[data-slot="input-group-addon"]') as HTMLElement)).toContain("pl-2.5");
    expect(tokens(group)).toContain("has-[>[data-align=inline-start]]:[&>input]:pl-2");
    expect(tokens(group)).not.toContain("has-[>[data-align=inline-start]]:[&>input]:pl-1.5");
    const wrapper = group.parentElement as HTMLElement;
    expect(wrapper.getAttribute("data-slot")).toBe("toolbar-search");
    expect(tokens(wrapper)).toEqual(["contents"]);
    // The field of a child bar is one step lower.
    const child = getByRole("searchbox", { name: "Search the drafts" }).closest('[data-slot="input-group"]') as HTMLElement;
    expect(tokens(child)).toContain("h-7");
    expect(tokens(group)).toContain("h-8");
    expect(container.querySelectorAll('[data-slot="toolbar-search"]').length).toBe(2);
  });

  it("the count is the stock badge: secondary, and default on the selected control", () => {
    const selected = stock(<Badge variant="default" />);
    const plain = stock(<Badge variant="secondary" />);
    const { getByText } = bar();
    expect(tokens(getByText("12"))).toEqual(selected);
    expect(tokens(getByText("3"))).toEqual(plain);
    expect(getByText("3").getAttribute("data-slot")).toBe("toolbar-count");
  });
});

describe("the retro form of the toolbar", () => {
  const mix = (token: string, percent: number) => `color-mix(in oklab, var(--${token}) ${percent}%, transparent)`;

  it("the bar is the toolbar ground with no border, 48px high, 7px inside", () => {
    expect(retroRemap("toolbar", "bg-muted")).toBe("background-color: var(--toolbar);");
    expect(retroRemap("toolbar", "rounded-2xl")).toBe("border-radius: var(--radius-chip);");
    expect(retroRemap("toolbar", "min-h-12")).toBe("min-height: calc(var(--spacing) * 12);");
    expect(retroRemap("toolbar", "p-2")).toBe("padding: 7px;");
  });

  it("each child level has its own ground, height and inner space", () => {
    const level = (n: number) => `[data-slot="toolbar-child"]:is([data-level="${n}"])`;
    expect(retroRemapOn(level(2), "bg-background")).toBe("background-color: var(--toolbar-l2);");
    expect(retroRemapOn(level(2), "min-h-9")).toBe("min-height: 42px;");
    expect(retroRemapOn(level(2), "p-1")).toBe("padding: 6px;");
    expect(retroRemapOn(level(3), "bg-background")).toBe("background-color: var(--toolbar-l3);");
    expect(retroRemapOn(level(3), "min-h-9")).toBe("min-height: calc(var(--spacing) * 10);");
    expect(retroRemapOn(level(3), "p-1")).toBe("padding: 5px;");
    expect(retroRemap("toolbar-child", "border")).toBe("border-width: 0;");
    expect(retroRemap("toolbar-child", "rounded-2xl")).toBe("border-radius: var(--radius-chip);");
  });

  it("a control is 34px high (30px in a child bar), 7px round, 12.5px on the line height of the face", () => {
    expect(retroRemap("toolbar-button", "h-8")).toBe("height: 34px;");
    expect(retroRemap("toolbar-button", "h-7")).toBe("height: 30px;");
    expect(retroRemap("toolbar-button", "rounded-2xl")).toBe("border-radius: 7px;");
    expect(retroRemap("toolbar-button", "text-sm")).toBe("font-size: 12.5px; line-height: normal;");
  });

  it("hover and the selected state change the ground only: the ink stays muted", () => {
    expect(retroAdditive("toolbar-button")).toBe("color: var(--muted-foreground);");
    expect(retroRemap("toolbar-button", "hover:bg-muted", ":hover")).toBe(`background-color: ${mix("foreground", 6)};`);
    expect(retroRemap("toolbar-button", "hover:text-foreground", ":hover")).toBe("color: var(--muted-foreground);");
    expect(retroRemap("toolbar-button", "bg-secondary")).toBe(`background-color: ${mix("primary", 14)};`);
    expect(retroRemap("toolbar-button", "text-secondary-foreground")).toBe("color: var(--muted-foreground);");
  });

  it("the separator is the strong line at a fifth, and the line in dark mode", () => {
    expect(retroRemap("toolbar-separator", "bg-foreground/22")).toBe(`background-color: ${mix("line-strong", 20)};`);
    expect(retroRemap("toolbar-separator", "bg-foreground/22", RETRO_DARK)).toBe("background-color: var(--line);");
    expect(retroRemap("toolbar-separator", "mx-2")).toBe("margin-inline: 7px;");
  });

  it("the search field is the one light field: no border, the height of a control, 12.5px", () => {
    const group = '[data-slot="toolbar-search"] [data-slot="input-group"]';
    expect(retroRemapOn(group, "border-transparent")).toBe("border-color: transparent;");
    expect(retroRemapOn(group, "bg-input/50")).toBe("background-color: var(--surface-strong);");
    expect(retroRemapOn(group, "h-8")).toBe("height: 34px;");
    expect(retroRemapOn(group, "h-7")).toBe("height: 30px;");
    expect(retroRemapOn('[data-slot="toolbar-search"] [data-slot="input-group-control"]', "text-base")).toBe("font-size: 12.5px; line-height: normal;");
    // The light ground holds in dark mode.
    const dark = RETRO_RULES.find((rule) => rule.selector === `:where([data-theme="retro"]) [data-slot="input-group"]:where([data-slot="toolbar-search"] *):where(${RETRO_DARK})`);
    expect(dark?.declarations).toBe("background-color: var(--surface-strong);");
  });

  it("the count is a small mono figure; the count of the selected control is in the primary colour", () => {
    expect(retroAdditive("toolbar-count")).toBe("font-family: var(--font-mono);");
    expect(retroRemap("toolbar-count", "text-xs")).toBe("font-size: 10px; line-height: var(--tw-leading, inherit);");
    expect(retroRemap("toolbar-count", "bg-primary")).toBe(`background-color: ${mix("primary", 15)};`);
    expect(retroRemap("toolbar-count", "text-primary-foreground")).toBe("color: var(--primary);");
  });
});
