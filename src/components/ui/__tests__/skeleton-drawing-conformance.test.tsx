// @vitest-environment jsdom
//
// Skeleton — the graded checklist for the components drawing's
// specs/app-components.html#Skeleton, "Skeleton / Spinner" section (cinatra#3189, shared-primitives wave, leg 1).
//
//   pnpm exec vitest run src/components/ui/__tests__/skeleton-drawing-conformance.test.tsx
//
// The clauses this primitive is answerable for, quoted verbatim:
//
//   "Skeleton: surface-muted bars"
//   "Skeletons mirror the layout they're replacing; never use a global spinner
//    overlay when a skeleton would do."
//
// The drawing also gives both example bars an explicit 4px corner.
// The component is the stock shadcn file (cinatra#5902): the 4px corner is the
// rule of the retro stylesheet for the stock class `rounded-2xl`.
// Native CSS compilation checks the recipe; the separate browser case reads
// the final cascade in both palettes.
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render } from "@testing-library/react";

import { readFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { dirname, resolve } from "node:path";
import { compile } from "tailwindcss";

import { Skeleton } from "@/components/ui/skeleton";

import { retroRemap } from "./retro-stylesheet-rules";

import { retroRadiusPx } from "./compiled-radius";

afterEach(cleanup);

function renderSkeleton(className?: string) {
  const { container } = render(<Skeleton className={className} />);
  return container.querySelector('[data-slot="skeleton"]') as HTMLElement;
}

describe('clause: "Skeleton: surface-muted bars"', () => {
  it("paints the bar on the muted surface", () => {
    // `bg-muted` resolves through --color-muted to --surface-muted, the token
    // the clause names. This native assertion preserves that semantic role.
    expect(renderSkeleton().className).toContain("bg-muted");
  });

  it("draws a bar — a filled block — rather than an outline", () => {
    const cls = renderSkeleton().className;
    expect(cls).not.toMatch(/(^|\s)border(\s|$)/);
  });
});

describe('clause: "Skeletons mirror the layout they\'re replacing"', () => {
  it("takes its geometry from the caller rather than imposing a size", () => {
    // A skeleton that carried its own width/height could not mirror anything.
    // The graded form is the ABSENCE of an intrinsic box plus the presence of
    // a className seam through which the caller supplies one.
    const bare = renderSkeleton().className;
    expect(bare).not.toMatch(/(^|\s)(w|h|size)-/);
    cleanup();
    const sized = renderSkeleton("h-4 w-40").className;
    expect(sized).toContain("h-4");
    expect(sized).toContain("w-40");
  });
});

describe("the skeleton animates so it reads as pending, not as an empty block", () => {
  it("carries the pulse", () => {
    // Not a sentence of the section, but the form "skeleton" makes: a static
    // muted block is indistinguishable from a disabled surface.
    expect(renderSkeleton().className).toContain("animate-pulse");
  });
});

describe('clause: "never use a global spinner overlay when a skeleton would do"', () => {
  // NOT APPLICABLE at this primitive, with the reason: the sentence rules on
  // which loading affordance a SURFACE picks. The skeleton cannot assert that
  // no other surface reached for a spinner instead.
  it.skip(
    "not applicable at this primitive: the skeleton-vs-overlay choice belongs to the surface, not to this component",
    () => {},
  );
});

// Compile the shipped stylesheet and its cached imports, rather than pretending
// jsdom applies Tailwind. Evaluate only the radius recipe at a 16px rem base;
// the browser test remains responsible for the final live cascade.
let radiusRules: { selector: string; value: string }[];
let paletteRadius: Record<"cinatra" | "dark", number>;
beforeAll(async () => {
  const stylesheet = resolve(process.cwd(), "src/app/globals.css");
  const globals = await readFile(stylesheet, "utf8");
  // The palettes as the app composes them: the one token source
  // (the design package, cinatra#4726), then the host's own rules.
  const paletteSheet = [
    await readFile(resolve(process.cwd(), "packages/design/src/tokens.css"), "utf8"),
    globals,
  ].join("\n");
  const require = createRequire(resolve(process.cwd(), "package.json"));
  const compiled = await compile(globals, {
    base: dirname(stylesheet),
    loadStylesheet: async (id, base) => {
      let path: string;
      if (id === "tw-animate-css") {
        // This dependency exports CSS under the standard style condition.
        const root = resolve(dirname(stylesheet), "../../node_modules", id);
        const manifest = JSON.parse(await readFile(resolve(root, "package.json"), "utf8"));
        path = resolve(root, manifest.exports["."].style);
      } else {
        path = id.startsWith(".") ? resolve(base, id) : require.resolve(id, { paths: [base] });
      }
      return { path, base: dirname(path), content: await readFile(path, "utf8") };
    },
  });
  const css = compiled.build(["rounded-md", "rounded-[4px]", "rounded-none", "rounded-lg"]);
  // A rule counts only when the utility class starts its selector. A retro
  // rule that ends in the class (a slot selector, then `.rounded-lg`) is a
  // rule for another component, and the skeleton does not match it.
  radiusRules = [...css.matchAll(/^\s*(\.rounded[^{}]+)\{([^{}]+)\}/gm)].map((rule) => {
    const value = rule[2].match(/border-radius:\s*([^;]+);/)?.[1];
    if (!value) throw new Error(`Missing compiled radius for ${rule[1]}`);
    return { selector: rule[1].trim(), value };
  });
  paletteRadius = { cinatra: 0, dark: 0 };
  for (const palette of ["cinatra", "dark"] as const) {
    const block = paletteSheet.match(new RegExp(`\\.${palette}\\s*\\{([^}]+)\\}`))?.[1];
    const rem = block?.match(/--radius:\s*([\d.]+)rem;/)?.[1];
    if (!rem) throw new Error(`Missing actual ${palette} radius`);
    paletteRadius[palette] = Number(rem) * 16;
  }
});

function radiusPx(element: HTMLElement, palette: "cinatra" | "dark") {
  const matching = radiusRules.filter((rule) => element.matches(rule.selector));
  expect(matching).toHaveLength(1);
  // The theme holds a stock term and a retro term for each step
  // (cinatra#5927); the palettes of this file are the retro palettes.
  return retroRadiusPx(matching[0].value, paletteRadius[palette]);
}

describe("specs/app-components.html#Skeleton: the default bars have 4px corners", () => {
  for (const palette of ["cinatra", "dark"] as const) {
    it(`keeps explicit caller corner overrides in ${palette}`, () => {
      // A caller's corner class replaces the stock class (tailwind-merge), so
      // the retro rule no longer matches and the caller's corner holds.
      const square = renderSkeleton("rounded-none");
      expect(square.className).not.toContain("rounded-2xl");
      expect(radiusPx(square, palette)).toBe(0);
      const large = renderSkeleton("rounded-lg h-4 w-40");
      expect(large.className).not.toContain("rounded-2xl");
      expect(radiusPx(large, palette)).toBe(paletteRadius[palette]);
    });
  }
  it("resolves the default corner to 4px under the retro pack", () => {
    // One rule for both retro palettes: it names no mode.
    expect(renderSkeleton().className).toContain("rounded-2xl");
    expect(retroRemap("skeleton", "rounded-2xl")).toBe("border-radius: 4px;");
  });
  it("reads the medium step from the one radius base of both retro palettes", () => {
    // The dark palette declared 0.625rem once, so this step read 8px there.
    // The retro pack states one base, 0.5rem, in both modes (cinatra#5874).
    const probe = document.createElement("div");
    probe.className = "rounded-md";
    expect(radiusPx(probe, "cinatra")).toBe(6);
    expect(radiusPx(probe, "dark")).toBe(6);
  });
  it("forwards ordinary div properties and handlers", () => {
    const onClick = vi.fn();
    const { getByTitle } = render(<Skeleton id="pending-row" aria-busy="true" title="Loading row" onClick={onClick} />);
    const bar = getByTitle("Loading row");
    expect(bar.id).toBe("pending-row");
    expect(bar.getAttribute("aria-busy")).toBe("true");
    fireEvent.click(bar);
    expect(onClick).toHaveBeenCalledOnce();
  });
});
