// @vitest-environment jsdom
//
// A toast is drawn in the font of the page, not in the system fonts the toast
// library names in the stylesheet it adds at run time.
//
//   pnpm exec vitest run src/components/ui/__tests__/toast-page-font.test.tsx

import { readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { act, cleanup, render, screen } from "@testing-library/react";

import { Toaster } from "@/components/ui/sonner";
import { toast } from "@/lib/cinatra-toast";

const css = readFileSync(join(process.cwd(), "src/app/globals.css"), "utf8");
/** The rules of the application on the toast library, without the rest of the file. */
const toastRules = (css.match(/^\[data-sonner-[^{]*\{[^}]*\}/gm) ?? []).join("\n");

afterEach(() => {
  toast.dismiss();
  cleanup();
  vi.unstubAllGlobals();
  document.head.querySelectorAll("[data-test-rules]").forEach((el) => el.remove());
});

it("a toast takes the font of the page over the fonts of the library", async () => {
  vi.stubGlobal("matchMedia", () => ({
    matches: false,
    addEventListener() {},
    removeEventListener() {},
  }));
  const style = document.createElement("style");
  style.setAttribute("data-test-rules", "");
  style.textContent = `body { font-family: PageFont; }\n${toastRules}`;
  // First in the document, so the library's own stylesheet comes later.
  document.head.prepend(style);
  render(<Toaster />);
  act(() => { toast("Saved"); });
  const box = (await screen.findByText("Saved")).closest("[data-sonner-toaster]");
  expect(box).not.toBeNull();
  expect(document.head.textContent).toContain("ui-sans-serif");
  expect(getComputedStyle(box!).fontFamily).toMatch(/^(PageFont|inherit)$/);
});
