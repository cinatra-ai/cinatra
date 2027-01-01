/**
 * The layers of the shared dialogs (cinatra#2735, cinatra#7866).
 *
 *   pnpm exec vitest run src/components/ui/__tests__/modal-overlay-dims-below-navbar.test.ts
 *
 * The dim ground of a dialog covers the content part of the page: it starts
 * below the navbar and beside the left sidebar. This test does not hold that
 * place. It holds what the header rule of the host says for the ground, and the
 * layers, for each component in `MODALS`:
 *   1. the content lies above the sidebar, because a dialog can be wider than
 *      the content part;
 *   2. the content lies above its own ground;
 *   3. the content lies below the popovers, so a select in a dialog opens.
 *
 * The classes are read from the source text of each component, with the layer
 * rule of the host stylesheet applied.
 */
import { readFileSync } from "node:fs";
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
 * rule replaces the stock layer. It is outside the cascade layers, so it wins
 * against the stock utility.
 */
function withHostRules(classes: string, slot: string): string {
  const css = read("src/app/globals.css");
  const layer = css.match(new RegExp(`\\n\\[data-slot="${slot}"\\] \\{\\s*z-index: (\\d+);\\s*\\}`));
  return layer ? classes.replace(/(^|\s)z-50(?=\s|$)/, `$1z-[${layer[1]}]`) : classes;
}

/** The top edge that the header rule of the host stylesheet gives a slot. */
function headerRuleTop(slot: string): string | undefined {
  return read("src/app/globals.css").match(
    new RegExp(`\\n\\[data-slot="${slot}"\\]:where\\(\\[data-state\\]\\) \\{\\s*top: ([^;]+);\\s*\\}`),
  )?.[1];
}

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
  // holds its layers (`host: true`).
  { name: "Sheet", file: "sheet.tsx", overlay: "sheet-overlay", content: "sheet-content", host: true },
] as const;

describe("the sidebar's own stacking level is the number to beat", () => {
  it("reads a real z-index off the fixed sidebar", () => {
    expect(SIDEBAR_Z).toBeGreaterThan(0);
  });
});

describe.each(MODALS)(
  "the layers of a shared dialog — $name",
  (modal) => {
    const { file, overlay, content } = modal;
    const source = readFileSync(path.join(UI, file), "utf8");
    const fromHost = "host" in modal && modal.host;
    const overlayClasses = fromHost ? withHostRules(slotClasses(source, overlay), overlay) : slotClasses(source, overlay);
    const contentClasses = fromHost ? withHostRules(slotClasses(source, content), content) : slotClasses(source, content);

    // The value holds the navbar and the impersonation banner; on a page without
    // the app shell it holds no navbar (host-slot-rules-pack-scope.test.ts).
    // red-first-expect: var(--app-header-edge)
    it("has a header rule that starts its ground at the lower edge of the navbar", () => {
      expect(headerRuleTop(overlay)).toBe("var(--app-header-edge)");
    });

    // red-first-pin: the layers of a shared dialog — 'Dialog' lies above the sidebar, because a dialog can be wider than the content part
    // red-first-pin: the layers of a shared dialog — 'AlertDialog' lies above the sidebar, because a dialog can be wider than the content part
    // red-first-pin: the layers of a shared dialog — 'Sheet' lies above the sidebar, because a dialog can be wider than the content part
    it("lies above the sidebar, because a dialog can be wider than the content part", () => {
      expect(zIndexOf(contentClasses, content)).toBeGreaterThan(SIDEBAR_Z);
    });

    it("keeps its own content above its own scrim", () => {
      expect(zIndexOf(contentClasses, content)).toBeGreaterThan(
        zIndexOf(overlayClasses, overlay),
      );
    });

    it("stays BELOW the portalled popover band, so a select inside it still opens", () => {
      // The band is bounded on BOTH sides: a dialog raised above the app
      // chrome could just as easily bury the popover / dropdown / select
      // content a dialog's own form portals out to.
      expect(
        zIndexOf(contentClasses, content),
        `${content} must not out-stack the portalled popover band (z-${POPOVER_Z})`,
      ).toBeLessThan(POPOVER_Z);
    });
  },
);
