// @vitest-environment jsdom
//
// NativeSelect: the platform `<select>` as a field of the design system
// (cinatra#3189, shared-primitives wave, leg 1; cinatra#5902).
//
//   pnpm exec vitest run src/components/ui/__tests__/native-select-drawing-conformance.test.tsx
//
// The components drawing states no clause for this primitive: its
// "Select / Dropdown" section draws the styled pair (a trigger and a popover
// in the page). The platform select has no trigger of its own and its list is
// drawn by the operating system.
//
// The component is the stock shadcn file (cinatra#5902). It draws the field of
// the default theme. A call site gives layout classes only (width, margin),
// and they are on the wrapper. Under the retro pack the retro stylesheet draws
// one retro field for each native select: the control corner, the line border,
// the surface ground, the wider padding and the arrow of the system.
import { afterEach, describe, expect, it } from "vitest";
import { cleanup, render } from "@testing-library/react";

import { NativeSelect } from "@/components/ui/native-select";

import { retroRemap } from "./retro-stylesheet-rules";

afterEach(cleanup);

function renderNative(className?: string) {
  const { container } = render(
    <NativeSelect aria-label="Scope" className={className}>
      <option value="all">All</option>
      <option value="mine">Mine</option>
    </NativeSelect>,
  );
  return {
    wrapper: container.querySelector('[data-slot="native-select-wrapper"]') as HTMLElement,
    select: container.querySelector("select") as HTMLSelectElement,
    icon: container.querySelector('[data-slot="native-select-icon"]') as SVGElement,
  };
}

describe("it is a real platform select, which is the reason it exists", () => {
  it("renders a native select element with its options", () => {
    const { select } = renderNative();
    expect(select.tagName.toLowerCase()).toBe("select");
    expect(select.getAttribute("data-slot")).toBe("native-select");
    expect(select.querySelectorAll("option")).toHaveLength(2);
  });

  it("gives the form attributes of the call site to the select", () => {
    const { container } = render(
      <NativeSelect name="scope" required defaultValue="mine">
        <option value="all">All</option>
        <option value="mine">Mine</option>
      </NativeSelect>,
    );
    const select = container.querySelector("select") as HTMLSelectElement;
    expect(select.name).toBe("scope");
    expect(select.required).toBe(true);
    expect(select.value).toBe("mine");
  });
});

describe("the stock file draws the field of the default theme", () => {
  it("draws the stock field: the corner, the ground, the height and the chevron", () => {
    const { select, icon } = renderNative();
    for (const stockClass of ["h-8", "rounded-2xl", "border-transparent", "bg-input/50", "appearance-none"]) {
      expect(select.classList.contains(stockClass)).toBe(true);
    }
    expect(icon).not.toBeNull();
  });

  it("puts the class of the call site on the wrapper and not on the select", () => {
    const { wrapper, select } = renderNative("mt-1 w-36");
    expect(wrapper.classList.contains("mt-1")).toBe(true);
    expect(wrapper.classList.contains("w-36")).toBe(true);
    // The width of the call site replaces the stock width of the wrapper.
    expect(wrapper.classList.contains("w-fit")).toBe(false);
    expect(select.classList.contains("w-36")).toBe(false);
    expect(select.classList.contains("w-full")).toBe(true);
  });
});

describe("the retro stylesheet draws one retro field", () => {
  it("gives the control corner, the line border and the surface ground", () => {
    expect(retroRemap("native-select", "rounded-2xl")).toBe("border-radius: var(--radius-control);");
    expect(retroRemap("native-select", "border-transparent")).toBe("border-color: var(--line);");
    expect(retroRemap("native-select", "bg-input/50")).toBe("background-color: var(--surface);");
  });

  it("gives the wider padding and no stated height", () => {
    expect(retroRemap("native-select", "h-8")).toBe("height: auto;");
    expect(retroRemap("native-select", "py-1")).toBe("padding-block: calc(var(--spacing) * 1.5);");
    expect(retroRemap("native-select", "pr-8")).toBe("padding-right: calc(var(--spacing) * 3);");
    expect(retroRemap("native-select", "pl-2.5")).toBe("padding-left: calc(var(--spacing) * 3);");
  });

  it("keeps the arrow of the system", () => {
    expect(retroRemap("native-select", "appearance-none")).toBe("appearance: auto;");
  });
});
