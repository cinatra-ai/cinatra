/**
 * The dim overlay covers the content part of the page: it starts below the
 * 4rem navbar (cinatra#2735) and beside the left sidebar (cinatra#7866).
 *
 *   pnpm exec vitest run src/components/ui/__tests__/modal-overlay-dims-below-navbar.test.ts
 *
 * The header and the sidebar stay bright while a dialog is open. The stock
 * overlay covers the window; the host stylesheet moves its top edge one navbar
 * down and its left edge to the edge of the drawn sidebar.
 *
 * Three arms, read off the shared primitives and the host stylesheet, so no
 * call site can opt out:
 *   1. every dim overlay starts below the header and beside the sidebar;
 *   2. every modal's own content out-stacks its own overlay and the sidebar;
 *   3. no other component draws a ground over the window.
 *
 * Source-text assertions are this directory's convention for the Radix
 * wrappers (the vitest env here has no CSS engine, so a computed z-index is not
 * expressible). The rendered geometry is measured in the browser by
 * tests/e2e/design/conformance/overlay-beside-sidebar.spec.ts.
 */
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";

import { describe, expect, it } from "vitest";

const UI = path.join(process.cwd(), "src", "components", "ui");
const read = (rel: string) => readFileSync(path.join(process.cwd(), rel), "utf8");

/** The numeric z-index of the first `z-[N]` / `z-N` class in a snippet. */
function zIndexOf(snippet: string, label: string): number {
  const bracketed = snippet.match(/\bz-\[(\d+)\]/);
  if (bracketed) return Number(bracketed[1]);
  const bare = snippet.match(/\bz-(\d+)\b/);
  if (!bare) throw new Error(`no z-index class found on ${label}`);
  return Number(bare[1]);
}

/** The class string carrying a z-index on the element with `data-slot="<slot>"`. */
function slotClasses(source: string, slot: string): string {
  const at = [`data-slot="${slot}"`, `data-slot='${slot}'`]
    .map((needle) => source.indexOf(needle))
    .find((i) => i >= 0);
  if (at === undefined) throw new Error(`no element carries data-slot ${slot}`);
  const quoted = source.slice(at).match(/["'`]([^"'`]*\bz-[^"'`]*)["'`]/);
  if (!quoted) throw new Error(`no class string with a z-index follows ${slot}`);
  return quoted[1];
}

/** The layer of the fixed sidebar in the host stylesheet: every dialog lies above it. */
const SIDEBAR_Z = Number(
  read("src/app/globals.css").match(/\n\[data-slot="sidebar-container"\] \{\s*z-index: (\d+);\s*\}/)?.[1],
);

/**
 * The `z-[160]` the portalled popover / dropdown / select content paints at —
 * the number no scrim or dialog panel may reach, or a select opened from
 * inside a dialog would render behind it.
 */
// The popover is the stock shadcn file (cinatra#5902). Its layer above the
// app chrome is a rule of the host stylesheet, which holds in each pack.
const POPOVER_Z = (() => {
  const layer = read("src/app/globals.css").match(
    /\n\[data-slot="popover-content"\]:not\(\[class\*="z-\["\]\) \{\s*z-index: (\d+);\s*\}/,
  );
  if (!layer) throw new Error("src/app/globals.css holds no layer rule for the portalled popover content");
  return Number(layer[1]);
})();

/**
 * The classes of a stock slot as the host stylesheet changes them: the layer
 * rule replaces the stock layer, the header band rule starts the slot one
 * navbar down, and the sidebar edge rule starts it beside the sidebar. The
 * rules are outside the cascade layers, so they win against the stock
 * utilities.
 */
function withHostRules(classes: string, slot: string): string {
  const css = read("src/app/globals.css");
  const layer = css.match(new RegExp(`\\n\\[data-slot="${slot}"\\] \\{\\s*z-index: (\\d+);\\s*\\}`));
  const band = css.match(new RegExp(`\\n\\[data-slot="${slot}"\\]:where\\([^{]*\\) \\{\\s*top: calc\\(4rem \\+ var\\(--banner-height, 0px\\)\\);`));
  let out = classes;
  if (layer) out = out.replace(/(^|\s)z-50(?=\s|$)/, `$1z-[${layer[1]}]`);
  if (band) out = out.replace(/(^|\s)inset-0(?=\s|$)/, "$1inset-x-0 bottom-0 top-16");
  const beside = [...css.matchAll(/\n((?:\[data-slot="[a-z-]+"\],?\s)+)\{\s*left: var\(--app-sidebar-edge, 0px\);[^}]*\}/g)]
    .some((rule) => rule[1].includes(`[data-slot="${slot}"]`));
  if (beside) out = out.replace(/(^|\s)inset-x-0(?=\s|$)/, "$1right-0 beside-the-sidebar");
  return out;
}

/** The three modal families that paint a dim scrim. */
const MODALS = [
  // The dialog is the stock shadcn file too (`host: true`).
  { name: "Dialog", file: "dialog.tsx", overlay: "dialog-overlay", content: "dialog-content", host: true },
  {
    name: "AlertDialog",
    file: "alert-dialog.tsx",
    overlay: "alert-dialog-overlay",
    content: "alert-dialog-content",
    host: true,
  },
  // The sheet is the stock shadcn file (cinatra#5902): the host stylesheet
  // holds its layers and its start below the app header (`host: true`).
  { name: "Sheet", file: "sheet.tsx", overlay: "sheet-overlay", content: "sheet-content", host: true },
] as const;

describe("the sidebar's own stacking level is the number to beat", () => {
  // red-first-pin: reads a real z-index off the fixed sidebar
  it("reads a real z-index off the fixed sidebar", () => {
    expect(SIDEBAR_Z).toBeGreaterThan(0);
  });
});

describe.each(MODALS)(
  "the overlay dims the content part only — $name",
  (modal) => {
    const { file, overlay, content } = modal;
    const source = readFileSync(path.join(UI, file), "utf8");
    const fromHost = "host" in modal && modal.host;
    const overlayClasses = fromHost ? withHostRules(slotClasses(source, overlay), overlay) : slotClasses(source, overlay);
    const contentClasses = fromHost ? withHostRules(slotClasses(source, content), content) : slotClasses(source, content);

    // red-first-expect: to deeply equal
    it("leaves the navbar and the sidebar bright: the scrim starts below one and beside the other", () => {
      expect(overlayClasses.split(/\s+/)).toEqual(
        expect.arrayContaining(["top-16", "bottom-0", "right-0", "beside-the-sidebar"]),
      );
      // A dialog wider than the content part lies over the sidebar.
      expect(zIndexOf(contentClasses, content)).toBeGreaterThan(SIDEBAR_Z);
    });

    it("keeps its own content above its own scrim", () => {
      expect(zIndexOf(contentClasses, content)).toBeGreaterThan(
        zIndexOf(overlayClasses, overlay),
      );
    });

    it("stays BELOW the portalled popover band, so a select inside it still opens", () => {
      // The band is bounded on BOTH sides: a scrim raised above the app chrome
      // could just as easily bury the popover / dropdown / select
      // content a dialog's own form portals out to.
      expect(
        zIndexOf(contentClasses, content),
        `${content} must not out-stack the portalled popover band (z-${POPOVER_Z})`,
      ).toBeLessThan(POPOVER_Z);
    });
  },
);

/**
 * Whether one class string lays its element over the whole window: it is
 * `fixed` and reaches both sides and the floor. What it paints does not count.
 * A class behind a variant (`sm:`) holds in one state only and is not read.
 */
function coversTheWindow(classes: string): boolean {
  const words = classes.split(/\s+/);
  const has = (one: RegExp) => words.some((word) => one.test(word));
  const sideToSide = has(/^(inset|inset-x)-0$|^w-(screen|dvw|svw|lvw)$/) || ((has(/^left-/) || has(/^w-full$/)) && has(/^right-0$/));
  const toFloor = has(/^(inset|inset-y|bottom)-0$|^h-(screen|dvh|svh|lvh)$/);
  const tall = has(/^(inset|inset-y)-0$|^top-|^h-(full|screen|dvh|svh|lvh)$/);
  return words.includes("fixed") && sideToSide && toFloor && tall;
}

/**
 * The files whose class strings lay an element over the window, once per
 * string. Read: the string literals of the .tsx files of the application and
 * of its packages, tests left out.
 */
function windowGrounds(): string[] {
  const packages = readdirSync(path.join(process.cwd(), "packages")).map((name) => `packages/${name}/src`);
  const found: string[] = [];
  for (const root of ["src", ...packages]) {
    let files: string[];
    try {
      files = readdirSync(path.join(process.cwd(), root), { recursive: true, encoding: "utf8" });
    } catch {
      continue;
    }
    for (const file of files) {
      const rel = `${root}/${file.split(path.sep).join("/")}`;
      if (!rel.endsWith(".tsx") || /\.test\.tsx$|\/__tests__\/|\/node_modules\//.test(rel)) continue;
      const text = read(rel);
      if (!text.includes("fixed")) continue;
      for (const literal of text.matchAll(/"([^"\n]*)"|'([^'\n]*)'|`([^`]*)`/g)) {
        if (coversTheWindow(literal[1] ?? literal[2] ?? literal[3])) found.push(rel);
      }
    }
  }
  return found.sort();
}

describe("a dialog brings no ground of its own", () => {
  // red-first-pin: reads a ground over the window, whatever it paints
  it("reads a ground over the window, whatever it paints", () => {
    for (const classes of [
      "fixed inset-0 bg-slate-950/50",
      "fixed inset-0 z-50 bg-black/30",
      "fixed inset-0 bg-scrim",
      "fixed inset-x-0 bottom-0 top-16 bg-black/50",
      "fixed top-0 left-0 h-screen w-screen bg-black/50",
      "fixed top-16 right-0 bottom-0 left-12 bg-black/50",
    ]) expect(coversTheWindow(classes), classes).toBe(true);
  });

  // red-first-pin: passes what covers a part of the window only
  it("passes what covers a part of the window only", () => {
    for (const [name, classes] of [
      ["a button in a corner", "fixed bottom-0 right-0 size-12 bg-black/50"],
      ["a bar at the floor", "fixed inset-x-0 bottom-0 h-12 bg-black/50"],
      ["a bar at the top", "fixed inset-x-0 top-0 h-12 w-full bg-warning/30"],
      ["a panel at one side", "fixed inset-y-0 right-0 h-svh w-80 bg-black/50"],
      ["a dialog in the middle", "fixed top-1/2 left-1/2 w-full -translate-x-1/2 -translate-y-1/2"],
      ["a ground inside its own box", "absolute inset-0 bg-black/50"],
    ]) expect(coversTheWindow(classes), name).toBe(false);
  });

  // red-first-pin: finds the grounds of the shared components and no other
  it("finds the grounds of the shared components and no other", () => {
    expect(
      windowGrounds(),
      "use the overlay of dialog, alert-dialog or sheet: the host stylesheet starts it below the header and beside the sidebar",
    ).toEqual([
      // The scrim of the dialog that is not modal. It carries the slot of the
      // dialog overlay, so the same rules place it.
      "packages/sdk-ui/src/app-dialog.tsx",
      "packages/sdk-ui/src/ui/alert-dialog.tsx",
      "packages/sdk-ui/src/ui/dialog.tsx",
      "src/components/ui/alert-dialog.tsx",
      "src/components/ui/dialog.tsx",
      "src/components/ui/sheet.tsx",
    ]);
  });
});
