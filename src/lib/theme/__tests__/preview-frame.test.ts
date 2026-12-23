// @vitest-environment jsdom
/**
 * The preview frame of the theme builder (cinatra#4731): the draft is painted
 * into the framed document with the layout's own renderer, the stored set is
 * switched off, and the chosen mode stays on the frame's root.
 *
 *   pnpm exec vitest run src/lib/theme/__tests__/preview-frame.test.ts
 */
import { afterEach, describe, expect, it } from "vitest";

import { emptyOperatorTheme, type OperatorThemeSet } from "../operator-theme";
import {
  APPEARANCE_PREVIEW_PATH,
  PREVIEW_THEME_STYLE_ID,
  paintPreviewDocument,
  watchPreviewDocument,
} from "../preview-frame";
import { OPERATOR_THEME_STYLE_ID, renderOperatorThemeCss } from "../render-operator-theme";

function draftSet(overrides: Partial<OperatorThemeSet["overrides"]> = {}): OperatorThemeSet {
  return {
    ...emptyOperatorTheme(),
    pack: "retro",
    overrides: { shared: {}, light: {}, dark: {}, ...overrides },
  };
}

function draftStyle(): HTMLStyleElement | null {
  return document.getElementById(PREVIEW_THEME_STYLE_ID) as HTMLStyleElement | null;
}

/** Wait until the MutationObserver callbacks of the last writes have run. */
const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

afterEach(() => {
  document.head.innerHTML = "";
  document.documentElement.removeAttribute("data-theme");
  document.documentElement.removeAttribute("data-mode");
  document.documentElement.removeAttribute("style");
});

describe("paintPreviewDocument", () => {
  it("frames an admin route under /configuration", () => {
    expect(APPEARANCE_PREVIEW_PATH).toBe("/configuration/appearance/preview");
  });

  it("writes the draft with the layout's renderer and puts the pack and the mode on the root", () => {
    const set = draftSet({ light: { "--accent-soft": "#e0f2fe" } });
    expect(paintPreviewDocument(document, set, "light")).toBe(true);

    expect(draftStyle()?.textContent).toBe(renderOperatorThemeCss(set));
    expect(draftStyle()?.textContent).toContain("--accent-soft:#e0f2fe");
    expect(document.documentElement.getAttribute("data-theme")).toBe("retro");
    expect(document.documentElement.getAttribute("data-mode")).toBe("light");
    expect(document.documentElement.style.colorScheme).toBe("light");
  });

  it("switches the stored set off and leaves its element as React rendered it", () => {
    const stored = document.createElement("style");
    stored.id = OPERATOR_THEME_STYLE_ID;
    stored.textContent = 'html:root[data-theme="retro"][data-theme]{--primary:#123456}';
    document.head.appendChild(stored);

    paintPreviewDocument(document, draftSet(), "dark");

    expect(stored.sheet?.disabled).toBe(true);
    expect(stored.textContent).toContain("--primary:#123456");
    expect(stored.getAttributeNames()).toEqual(["id"]);
    // A draft without overrides writes no rule, so the frame shows the pack.
    expect(draftStyle()?.textContent).toBe("");
  });

  it("follows the draft on every paint, in one element", () => {
    paintPreviewDocument(document, draftSet({ shared: { "--primary": "#1d4ed8" } }), "light");
    paintPreviewDocument(document, draftSet({ dark: { "--primary": "#93c5fd" } }), "dark");

    expect(document.querySelectorAll(`#${PREVIEW_THEME_STYLE_ID}`)).toHaveLength(1);
    expect(draftStyle()?.textContent).toContain("--primary:#93c5fd");
    expect(draftStyle()?.textContent).not.toContain("#1d4ed8");
    expect(document.documentElement.getAttribute("data-mode")).toBe("dark");
  });

  it("never writes a value the renderer does not admit", () => {
    const set = draftSet({ shared: { "--primary": "red}body{display:none", "--not-a-token": "#ffffff" } });
    paintPreviewDocument(document, set, "light");

    expect(draftStyle()?.textContent).not.toContain("}body");
    expect(draftStyle()?.textContent).not.toContain("--not-a-token");
  });

  it("writes nothing when the paint has nothing to change", async () => {
    const set = draftSet({ light: { "--accent-soft": "#e0f2fe" } });
    paintPreviewDocument(document, set, "light");

    const records: MutationRecord[] = [];
    const observer = new MutationObserver((list) => records.push(...list));
    observer.observe(document.documentElement, { attributes: true, childList: true, subtree: true, characterData: true });
    paintPreviewDocument(document, set, "light");
    await settle();
    observer.disconnect();

    expect(records).toEqual([]);
  });
});

describe("watchPreviewDocument", () => {
  it("puts the chosen mode back when the frame's mode provider writes another", async () => {
    const set = draftSet();
    const repaint = () => paintPreviewDocument(document, set, "dark");
    repaint();
    const stop = watchPreviewDocument(document, repaint);

    document.documentElement.setAttribute("data-mode", "light");
    await settle();
    expect(document.documentElement.getAttribute("data-mode")).toBe("dark");

    document.documentElement.setAttribute("data-theme", "neutral");
    await settle();
    expect(document.documentElement.getAttribute("data-theme")).toBe("retro");

    stop();
    document.documentElement.setAttribute("data-mode", "light");
    await settle();
    expect(document.documentElement.getAttribute("data-mode")).toBe("light");
  });
});
