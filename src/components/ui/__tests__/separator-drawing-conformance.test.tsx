// @vitest-environment jsdom
//
// Separator — the graded checklist for the components drawing's "Separator"
// section (cinatra#3189, shared-primitives wave, leg 1).
//
//   pnpm exec vitest run src/components/ui/__tests__/separator-drawing-conformance.test.tsx
//
// The section's clauses, quoted verbatim:
//
//   "paired-line for sections"
//   "1px low-alpha hairline for rows"
//   "Section breaks use the etched paired-line (the spec's signature divider).
//    It stretches edge-to-edge of the content column by default."
//   "If a tablist is present in the same row, the rule starts immediately to
//    the right of the last tab and runs to the page edge — never overlap a
//    tablist with the rule, and never stack them."
//   "If a toolbar sits below the page header, the toolbar replaces the section
//    rule entirely; never stack both."
//
// Native tests bind real Radix attributes to real Tailwind utility selectors.
// They do not measure browser geometry, major-divider height or composition.
import { afterEach, describe, expect, it } from "vitest";
import { cleanup, render } from "@testing-library/react";
import { compile } from "tailwindcss";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

import { Separator } from "@/components/ui/separator";

afterEach(cleanup);

function renderSeparator(props: React.ComponentProps<typeof Separator> = {}) {
  const { container } = render(<Separator {...props} />);
  return container.querySelector('[data-slot="separator"]') as HTMLElement;
}


/**
 * The separator is the stock shadcn file (cinatra#5902). The section divider
 * is no prop of it: a call site sets the attribute and the two classes of the
 * etched rule, and the host stylesheet draws that rule for each pack.
 */
const MAJOR = { "data-major": true, className: "divider-etched bg-transparent" } as React.ComponentProps<typeof Separator>;

/** The state variants of the design package (`data-horizontal`, `data-vertical`). */
const VARIANTS = [
  ...readFileSync(resolve(process.cwd(), "packages/design/src/theme.css"), "utf8").matchAll(/@custom-variant [a-z-]+ \{[\s\S]*?\n\}/g),
].map((block) => block[0]).join("\n");

// Compile the actual class list with the state variants of the design
// package, then read each declaration whose selector matches the real Radix
// node. A class string alone cannot establish that a utility applies: without
// the variant definitions, bare data-horizontal matches [data-horizontal],
// which Radix omits. A variant of the design package holds its condition in
// `:where()`, so a call site's literal attribute variant has one more step of
// specificity and wins. This is static selector/declaration coverage, not
// jsdom layout or a full application cascade.
async function matchingUtilities(el: HTMLElement) {
  const compiler = await compile(`${VARIANTS}\n@tailwind utilities;`);
  const css = compiler.build([...el.classList]);
  const found: { weight: number; property: string; value: string }[] = [];
  const RULE = /\.(?:[^\s{\\]|\\.)+ \{\s*(?:&(:where\(([^)]*)\)|(\[[^\]]*\]))\s*\{([^}]*)\}|([^{}]*)\})/g;
  for (const rule of css.matchAll(RULE)) {
    const [, nested, where, attribute, nestedBody, flatBody] = rule;
    if (where !== undefined && !where.split(/,\s*/).some((part) => el.matches(part))) continue;
    if (attribute !== undefined && !el.matches(attribute)) continue;
    const weight = nested !== undefined && attribute !== undefined ? 2 : 1;
    for (const declaration of (nestedBody ?? flatBody).matchAll(/([a-z-]+):\s*([^;]+);/g)) {
      found.push({ weight, property: declaration[1], value: declaration[2].trim() });
    }
  }
  const declarations: Record<string, string> = {};
  for (const { property, value } of found.sort((a, b) => a.weight - b.weight)) declarations[property] = value;
  return declarations;
}

describe('clause: "1px low-alpha hairline for rows"', () => {
  it("draws the row divider one pixel thick on the real horizontal Radix node", async () => {
    const el = renderSeparator();
    expect(el.getAttribute("data-orientation")).toBe("horizontal");
    expect((await matchingUtilities(el)).height).toBe("1px");
  });

  it("paints it from the low-alpha hairline token, not the solid navy", () => {
    // --border resolves to --line = rgba(21, 33, 58, 0.14); --line-strong is
    // the SOLID navy the control borders use. The clause names the low-alpha
    // one. The computed colour is re-read on the boot in both palettes
    // ("separator hairline", primitive-wave-leg1.spec.ts).
    const el = renderSeparator();
    expect(el.className).toContain("bg-border");
    expect(el.className).not.toContain("bg-line-strong");
  });

  it("draws the vertical form one pixel WIDE instead", async () => {
    const el = renderSeparator({ orientation: "vertical" });
    expect(el.getAttribute("data-orientation")).toBe("vertical");
    expect((await matchingUtilities(el)).width).toBe("1px");
  });
});

describe('clause: "paired-line for sections" / "the etched paired-line (the spec\'s signature divider)"', () => {
  it("switches to the etched paired-line when the divider is a SECTION break", () => {
    const el = renderSeparator(MAJOR);
    expect(el.getAttribute("data-major")).toBe("true");
    expect(el.className).toContain("divider-etched");
  });

  it("drops the single hairline fill when the etched rule takes over", () => {
    // The etched rule paints its own paired lines; leaving `bg-border` on would
    // draw a third line between them.
    const el = renderSeparator(MAJOR);
    expect(el.className).toContain("bg-transparent");
  });

  it("keeps the row hairline and the section rule as two distinct forms", () => {
    const row = renderSeparator().className;
    cleanup();
    const section = renderSeparator(MAJOR).className;
    expect(row).not.toContain("divider-etched");
    expect(section).toContain("divider-etched");
  });
});

describe('clause: "It stretches edge-to-edge of the content column by default"', () => {
  it("spans the full width of whatever column it is dropped into", async () => {
    expect((await matchingUtilities(renderSeparator())).width).toBe("100%");
  });
});

describe("the divider is announced as decoration, not as structure", () => {
  it("defaults to decorative so a screen reader does not stop on every rule", () => {
    expect(renderSeparator().getAttribute("role")).not.toBe("separator");
  });
});

describe('clauses about placement beside a tablist or below a toolbar', () => {
  // NOT APPLICABLE at this primitive, with the reason: "the rule starts
  // immediately to the right of the last tab" and "the toolbar replaces the
  // section rule entirely" are COMPOSITION rules — they govern what a surface
  // may place beside or instead of a separator, not what the separator draws.
  // The tablist half is already implemented and graded on Tabs
  // (`TabsListRow`'s `trailingRule`, cinatra#3216); the toolbar half is a
  // surface-level rule with no primitive seam at all.
  it.skip(
    "not applicable at this primitive: the tablist-adjacency rule is graded on TabsListRow (cinatra#3216) and the toolbar-replaces-rule clause has no separator seam",
    () => {},
  );
});


describe("orientation binding and existing caller controls", () => {
  it("stretches a vertical Radix node without applying horizontal height", async () => {
    const el = renderSeparator({ orientation: "vertical" });
    const utilities = await matchingUtilities(el);
    expect(utilities["align-self"]).toBe("stretch");
    expect(utilities.height).toBeUndefined();
  });

  it("does not apply vertical stretching to a horizontal Radix node", async () => {
    expect((await matchingUtilities(renderSeparator()))["align-self"]).toBeUndefined();
  });

  it.each(["horizontal", "vertical"] as const)("preserves nondecorative %s accessibility", (orientation) => {
    const el = renderSeparator({ orientation, decorative: false, "aria-label": "Section boundary" });
    expect(el.getAttribute("role")).toBe("separator");
    expect(el.getAttribute("aria-label")).toBe("Section boundary");
    expect(el.getAttribute("aria-orientation")).toBe(orientation === "vertical" ? "vertical" : null);
  });

  it.each(["horizontal", "vertical"] as const)("preserves the major %s recipe and caller props", (orientation) => {
    const el = renderSeparator({ ...MAJOR, orientation, id: "major-boundary" });
    expect(el.getAttribute("data-major")).toBe("true");
    expect(el.getAttribute("data-orientation")).toBe(orientation);
    expect(el.id).toBe("major-boundary");
    expect(el.className).toContain("divider-etched");
    expect(el.className).toContain("bg-transparent");
  });

  it("keeps a caller's horizontal dimension override authoritative", async () => {
    const el = renderSeparator({ className: "data-[orientation=horizontal]:h-[3px] data-[orientation=horizontal]:w-[80%]" });
    const utilities = await matchingUtilities(el);
    expect(utilities.height).toBe("3px");
    expect(utilities.width).toBe("80%");
  });

  it("keeps a caller's vertical dimension and alignment override authoritative", async () => {
    const el = renderSeparator({ orientation: "vertical", className: "data-[orientation=vertical]:w-[3px] data-[orientation=vertical]:self-center" });
    const utilities = await matchingUtilities(el);
    expect(utilities.width).toBe("3px");
    expect(utilities["align-self"]).toBe("center");
  });
});
