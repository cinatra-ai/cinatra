// @vitest-environment jsdom
//
// The branding slot (cinatra#4730): the Cinatra marks render unchanged when
// the slot is empty; the operator's mark, name and the fixed "built with
// Cinatra" line render when it is filled.
//
//   pnpm exec vitest run src/components/__tests__/branding-slot.test.tsx
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { cleanup, render, screen } from "@testing-library/react";

import { BrandingProvider, BrandingSlot, BuiltWithCinatra, brandingImages, brandingIsCustomised } from "../branding-slot";

afterEach(cleanup);

describe("BrandingSlot", () => {
  it("renders its children unchanged when no branding is set", () => {
    const { container } = render(
      <BrandingProvider value={{}}>
        <BrandingSlot>
          <span data-testid="lockup">Cinatra lockup</span>
        </BrandingSlot>
      </BrandingProvider>,
    );
    expect(screen.getByTestId("lockup")).toBeTruthy();
    expect(container.querySelector('[data-slot="branding-slot"]')).toBeNull();
    expect(container.querySelector('[data-slot="built-with-cinatra"]')).toBeNull();
  });

  it("renders without a provider as if the slot were empty", () => {
    render(
      <BrandingSlot>
        <span data-testid="lockup">Cinatra lockup</span>
      </BrandingSlot>,
    );
    expect(screen.getByTestId("lockup")).toBeTruthy();
  });

  it("replaces the lockup with the operator's wordmark and always adds the fixed line", () => {
    const { container } = render(
      <BrandingProvider value={{ name: "Nordlicht", wordmarkUrl: "https://cdn.example.test/wordmark.svg", markUrl: "/mark.svg" }}>
        <BrandingSlot size={30}>
          <span data-testid="lockup">Cinatra lockup</span>
        </BrandingSlot>
      </BrandingProvider>,
    );
    expect(screen.queryByTestId("lockup")).toBeNull();
    const img = container.querySelector("img")!;
    expect(img.getAttribute("src")).toBe("https://cdn.example.test/wordmark.svg");
    expect(img.getAttribute("alt")).toBe("Nordlicht");
    expect(img.style.height).toBe("30px");
    const line = container.querySelector('[data-slot="built-with-cinatra"]')!;
    expect(line.textContent).toContain("built with Cinatra");
    expect(line.querySelector("svg")).toBeTruthy();
  });

  it("prefers the mark when asked and shows the name beside it", () => {
    const { container } = render(
      <BrandingProvider value={{ name: "Nordlicht", wordmarkUrl: "/wordmark.svg", markUrl: "/mark.svg" }}>
        <BrandingSlot prefer="mark">
          <span>lockup</span>
        </BrandingSlot>
      </BrandingProvider>,
    );
    expect(container.querySelector("img")!.getAttribute("src")).toBe("/mark.svg");
    expect(container.textContent).toContain("Nordlicht");
  });

  it("renders the name alone when only a name is set, with the fixed line", () => {
    const { container } = render(
      <BrandingProvider value={{ name: "Nordlicht Workspace" }}>
        <BrandingSlot>
          <span>lockup</span>
        </BrandingSlot>
      </BrandingProvider>,
    );
    expect(container.querySelector("img")).toBeNull();
    expect(container.textContent).toContain("Nordlicht Workspace");
    expect(container.textContent).toContain("built with Cinatra");
  });

  it("knows when the slot is customised", () => {
    expect(brandingIsCustomised({})).toBe(false);
    expect(brandingIsCustomised({ name: "x" })).toBe(true);
    expect(brandingIsCustomised({ markUrl: "/m.svg" })).toBe(true);
    expect(brandingIsCustomised({ darkMarkUrl: "/m-dark.svg" })).toBe(true);
    expect(brandingIsCustomised({ darkWordmarkUrl: "/w-dark.svg" })).toBe(true);
  });

  it("keeps the Cinatra lockup when only a favicon is set: the favicon is not part of the lockup", () => {
    const { container } = render(
      <BrandingProvider value={{ faviconUrl: "/favicon.svg" }}>
        <BrandingSlot>
          <span data-testid="lockup">Cinatra lockup</span>
        </BrandingSlot>
      </BrandingProvider>,
    );
    expect(screen.getByTestId("lockup")).toBeTruthy();
    expect(container.querySelector('[data-slot="built-with-cinatra"]')).toBeNull();
  });

  it("renders the light and the dark wordmark, each marked with its mode", () => {
    const { container } = render(
      <BrandingProvider value={{ name: "Nordlicht", wordmarkUrl: "/wordmark.svg", darkWordmarkUrl: "/wordmark-dark.svg" }}>
        <BrandingSlot size={30}>
          <span>lockup</span>
        </BrandingSlot>
      </BrandingProvider>,
    );
    const light = container.querySelector('img[data-branding-mode="light"]')!;
    const dark = container.querySelector('img[data-branding-mode="dark"]')!;
    expect(light.getAttribute("src")).toBe("/wordmark.svg");
    expect(dark.getAttribute("src")).toBe("/wordmark-dark.svg");
    expect(dark.getAttribute("alt")).toBe("Nordlicht");
    expect((dark as HTMLElement).style.height).toBe("30px");
    expect(container.textContent).not.toContain("Nordlicht");
  });

  it("renders one image for both modes when no dark logo is set", () => {
    const { container } = render(
      <BrandingProvider value={{ markUrl: "/mark.svg" }}>
        <BrandingSlot>
          <span>lockup</span>
        </BrandingSlot>
      </BrandingProvider>,
    );
    expect(container.querySelectorAll("img")).toHaveLength(1);
    expect(container.querySelector("[data-branding-mode]")).toBeNull();
  });

  it("shows the name in the light mode only when only a dark logo is set", () => {
    const { container } = render(
      <BrandingProvider value={{ name: "Nordlicht", darkMarkUrl: "/mark-dark.svg" }}>
        <BrandingSlot>
          <span>lockup</span>
        </BrandingSlot>
      </BrandingProvider>,
    );
    expect(container.querySelector('img[data-branding-mode="light"]')).toBeNull();
    expect(container.querySelector('img[data-branding-mode="dark"]')!.getAttribute("src")).toBe("/mark-dark.svg");
    const name = [...container.querySelectorAll("span")].find((node) => node.textContent === "Nordlicht")!;
    expect(name.getAttribute("data-branding-mode")).toBe("light");
  });

  it("globals.css shows the logo of the mode, in the scope of the dark variant", () => {
    const css = readFileSync(join(process.cwd(), "src/app/globals.css"), "utf8");
    const variant = css.match(/@custom-variant dark \(&(:is\([^;]*\))\);/)![1];
    expect(css).toContain(`[data-branding-mode="light"]${variant},\n[data-branding-mode="dark"]:not(${variant}) {\n  display: none;\n}`);
  });

  it("picks the logo of each mode, with the light logo as the dark fallback and never the other way", () => {
    expect(brandingImages({})).toEqual({ light: undefined, dark: undefined });
    expect(brandingImages({ markUrl: "/m.svg" })).toEqual({ light: "/m.svg", dark: "/m.svg" });
    expect(brandingImages({ markUrl: "/m.svg", darkMarkUrl: "/md.svg" })).toEqual({ light: "/m.svg", dark: "/md.svg" });
    expect(brandingImages({ wordmarkUrl: "/w.svg", darkMarkUrl: "/md.svg" })).toEqual({ light: "/w.svg", dark: "/w.svg" });
    expect(brandingImages({ markUrl: "/m.svg", darkWordmarkUrl: "/wd.svg" })).toEqual({ light: "/m.svg", dark: "/wd.svg" });
    expect(brandingImages({ darkMarkUrl: "/md.svg" })).toEqual({ light: undefined, dark: "/md.svg" });
    expect(brandingImages({ wordmarkUrl: "/w.svg", markUrl: "/m.svg", darkMarkUrl: "/md.svg" }, "mark")).toEqual({
      light: "/m.svg",
      dark: "/md.svg",
    });
    expect(brandingImages({ darkWordmarkUrl: "/wd.svg" }, "mark")).toEqual({ light: undefined, dark: undefined });
  });

  it("the fixed line has no prop that removes it", () => {
    const { container } = render(<BuiltWithCinatra />);
    expect(container.textContent).toBe("built with Cinatra");
  });
});
