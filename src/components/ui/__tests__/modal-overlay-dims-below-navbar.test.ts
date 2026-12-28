// @vitest-environment jsdom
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
 * Two arms, for each component in `MODALS`:
 *   1. the overlay starts below the header and beside the sidebar;
 *   2. the modal's own content out-stacks its overlay and the sidebar.
 *
 * Each component is rendered, and the classes are read off its own elements.
 * The rules of the host stylesheet are read from its text, because this test
 * environment does not apply them. A component that draws a ground over the
 * window by itself is not covered here. The rendered geometry is measured in
 * the browser by tests/e2e/design/conformance/overlay-beside-sidebar.spec.ts.
 */
import { readFileSync } from "node:fs";
import path from "node:path";
import { createElement as h, type ReactElement } from "react";

import { cleanup, render } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";

import { AlertDialog, AlertDialogContent, AlertDialogTitle } from "@/components/ui/alert-dialog";
import { Dialog, DialogContent, DialogTitle } from "@/components/ui/dialog";
import { Sheet, SheetContent, SheetTitle } from "@/components/ui/sheet";
import * as sdkAlertDialog from "../../../../packages/sdk-ui/src/ui/alert-dialog";
import * as sdkDialog from "../../../../packages/sdk-ui/src/ui/dialog";

afterEach(cleanup);

const read = (rel: string) => readFileSync(path.join(process.cwd(), rel), "utf8");

/** The numeric z-index of the first `z-[N]` / `z-N` class in a snippet. */
function zIndexOf(snippet: string, label: string): number {
  const bracketed = snippet.match(/\bz-\[(\d+)\]/);
  if (bracketed) return Number(bracketed[1]);
  const bare = snippet.match(/\bz-(\d+)\b/);
  if (!bare) throw new Error(`no z-index class found on ${label}`);
  return Number(bare[1]);
}

/** The classes of the drawn element with `data-slot="<slot>"`. */
function slotClasses(open: ReactElement, slot: string): string {
  render(open);
  const drawn = document.querySelectorAll(`[data-slot="${slot}"]`);
  expect(drawn, slot).toHaveLength(1);
  return drawn[0].className;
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
  if (layer) out = out.replace(/(^|\s)z-\S+/, `$1z-[${layer[1]}]`);
  if (band) out = out.replace(/(^|\s)inset-0(?=\s|$)/, "$1inset-x-0 bottom-0 top-16");
  const beside = [...css.matchAll(/\n((?:\[data-slot="[a-z-]+"\],?\s)+)\{\s*left: var\(--app-sidebar-edge, 0px\);[^}]*\}/g)]
    .some((rule) => rule[1].includes(`[data-slot="${slot}"]`));
  if (beside) out = out.replace(/(^|\s)inset-x-0(?=\s|$)/, "$1right-0 beside-the-sidebar");
  return out;
}

/**
 * The shared dialogs and side panels, open. The dialog frame of the SDK
 * (`AppDialog`) draws its ground in the same slot; its own test covers it:
 * packages/sdk-ui/src/__tests__/app-dialog-backdrop.test.tsx.
 */
const MODALS = [
  {
    name: "Dialog",
    open: h(Dialog, { open: true }, h(DialogContent, { "aria-describedby": undefined }, h(DialogTitle, null, "Title"))),
    overlay: "dialog-overlay",
    content: "dialog-content",
  },
  {
    name: "AlertDialog",
    open: h(AlertDialog, { open: true }, h(AlertDialogContent, { "aria-describedby": undefined }, h(AlertDialogTitle, null, "Title"))),
    overlay: "alert-dialog-overlay",
    content: "alert-dialog-content",
  },
  {
    name: "Sheet",
    open: h(Sheet, { open: true }, h(SheetContent, { "aria-describedby": undefined }, h(SheetTitle, null, "Title"))),
    overlay: "sheet-overlay",
    content: "sheet-content",
  },
  {
    name: "Dialog of the SDK",
    open: h(sdkDialog.Dialog, { open: true }, h(sdkDialog.DialogContent, { "aria-describedby": undefined }, h(sdkDialog.DialogTitle, null, "Title"))),
    overlay: "dialog-overlay",
    content: "dialog-content",
  },
  {
    name: "AlertDialog of the SDK",
    open: h(sdkAlertDialog.AlertDialog, { open: true }, h(sdkAlertDialog.AlertDialogContent, { "aria-describedby": undefined }, h(sdkAlertDialog.AlertDialogTitle, null, "Title"))),
    overlay: "alert-dialog-overlay",
    content: "alert-dialog-content",
  },
] as const;

describe("the sidebar's own stacking level is the number to beat", () => {
  // red-first-pin: reads a real z-index off the fixed sidebar
  it("reads a real z-index off the fixed sidebar", () => {
    expect(SIDEBAR_Z).toBeGreaterThan(0);
  });
});

describe.each(MODALS)(
  "the overlay dims the content part only — $name",
  ({ open, overlay, content }) => {
    const classesOf = (slot: string) => {
      cleanup();
      return withHostRules(slotClasses(open, slot), slot);
    };

    // red-first-expect: to deeply equal
    it("leaves the navbar and the sidebar bright: the scrim starts below one and beside the other", () => {
      expect(classesOf(overlay).split(/\s+/)).toEqual(
        expect.arrayContaining(["top-16", "bottom-0", "right-0", "beside-the-sidebar"]),
      );
      // A dialog wider than the content part lies over the sidebar.
      expect(zIndexOf(classesOf(content), content)).toBeGreaterThan(SIDEBAR_Z);
    });

    // red-first-pin: keeps its own content above its own scrim
    it("keeps its own content above its own scrim", () => {
      expect(zIndexOf(classesOf(content), content)).toBeGreaterThan(
        zIndexOf(classesOf(overlay), overlay),
      );
    });

    // red-first-pin: stays BELOW the portalled popover band, so a select inside it still opens
    it("stays BELOW the portalled popover band, so a select inside it still opens", () => {
      // The band is bounded on BOTH sides: a scrim raised above the app chrome
      // could just as easily bury the popover / dropdown / select
      // content a dialog's own form portals out to.
      expect(
        zIndexOf(classesOf(content), content),
        `${content} must not out-stack the portalled popover band (z-${POPOVER_Z})`,
      ).toBeLessThan(POPOVER_Z);
    });
  },
);
