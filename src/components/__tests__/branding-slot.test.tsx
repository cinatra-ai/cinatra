// @vitest-environment jsdom
//
// The branding slot (cinatra#4730): the Cinatra marks render unchanged when
// the slot is empty; the operator's mark, name and the fixed "built with
// Cinatra" line render when it is filled.
//
//   pnpm exec vitest run src/components/__tests__/branding-slot.test.tsx
import { afterEach, describe, expect, it } from "vitest";
import { cleanup, render, screen } from "@testing-library/react";

import { BrandingProvider, BrandingSlot, BuiltWithCinatra, brandingIsCustomised } from "@/components/branding-slot";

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
  });

  it("the fixed line has no prop that removes it", () => {
    const { container } = render(<BuiltWithCinatra />);
    expect(container.textContent).toBe("built with Cinatra");
  });
});
