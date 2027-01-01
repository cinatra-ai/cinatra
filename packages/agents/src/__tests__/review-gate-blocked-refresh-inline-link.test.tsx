// @vitest-environment jsdom
//
// ---------------------------------------------------------------------------
// THE BLOCKED CARD'S REFRESH IS AN INLINE LINK (cinatra#3238).
// ---------------------------------------------------------------------------
// The ratified drawing draws the blocked card's second sentence and its escape
// hatch as ONE paragraph. Agent run & review §VII, the `review-gate-blocked`
// example, and Lifecycle cards §IV, "No longer open", carry the same line:
//
//   <p style="margin:5px 0 0;font-size:11.5px;color:var(--muted);line-height:1.5;">
//     The gate was already decided or the run moved on.
//     <a class="btn link" style="padding:0;font-size:11.5px;cursor:pointer;">Refresh</a>
//   </p>
//
// and the link rule those two words are drawn by:
//
//   .btn.link { background: transparent; border-color: transparent;
//               color: var(--blue); text-decoration: underline;
//               text-underline-offset: 3px; padding: 7px 4px; }
//
// The sentence and the affordance share the paragraph. The affordance is
// phrasing content at the END of the sentence — the reader's eye finishes the
// line and the way out is right there — and it is a LINK: underlined, in the
// accent the palette calls a link. What shipped instead was the same `Button`
// rendered as a SIBLING block under the paragraph (`className="mt-1"`), which
// opens a line box of its own, and whose underline appears only on hover — so
// at rest it reads as a plain word rather than as a link.
//
// WHAT THIS FILE MEASURES, AND WHAT IT LEAVES TO THE PROOF.
// jsdom lays nothing out: it has no line boxes and no cascade, so a computed
// `color` or a measured line count would be a number this file invented. What
// it CAN measure, and does, is (1) the DOM the layout is made of — the control
// is phrasing content inside the sentence's own paragraph and carries no
// display or margin utility that would give it a box of its own — and (2) that
// the tokens it is drawn with are DECLARED in the token source the app imports
// (`packages/design/src/tokens.css`, cinatra#4726), and
// declared in root/default and dark blocks. That half is a declaration reading,
// not a contrast measurement and not a visual check: nothing here resolves a
// cascade. The live reading of both palettes on the running application is the
// proof this issue asks for at close.
//
// THE LINK IS THE STOCK SMALL LINK BUTTON in the default pack, as both drawings
// draw it today. The retro pack keeps the former link, in its own stylesheet;
// the companion Playwright pin reads its computed styles there.
// Native success does not claim that browser execution or a stale-gate grade.
//
// Run:
//   cd packages/agents && pnpm exec vitest run \
//     src/__tests__/review-gate-blocked-refresh-inline-link.test.tsx
import { readFileSync } from "node:fs";
import path from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render } from "@testing-library/react";

import { Button } from "@/components/ui/button";
import { reviewBlockedCopy } from "@/lib/artifacts/review-surface-model";

import { ReviewGateBlocked } from "../review-gate-states";

const nav = vi.hoisted(() => ({ refresh: vi.fn() }));

vi.mock("next/navigation", () => ({
  useRouter: () => ({ refresh: nav.refresh, push: vi.fn(), replace: vi.fn() }),
}));

afterEach(() => {
  cleanup();
  nav.refresh.mockClear();
});

const COPY = reviewBlockedCopy("no-longer-pending");
const REFRESH = '[data-action="refresh-gate -> live-gate"]';
const PANEL = '[data-conformance-id="review-gate-blocked"]';

/** Two native case/declaration guards. The light case reads .cinatra declarations; the dark case reads .dark.
 *  Root fallback models declaration inheritance only, never computed cascade.
 *  App-owned actual .cinatra/.dark computed proof remains owed. */
const PALETTES = [
  { palette: "light", selector: ".cinatra" },
  { palette: "dark", selector: ".dark" },
] as const;

/** The stylesheet as the app composes it: the one token source
 *  (the design package, cinatra#4726), then the host's own rules. */
const GLOBALS = [
  "packages/design/src/tokens.css",
  "packages/design/src/theme.css",
  "src/app/globals.css",
]
  .map((rel) => readFileSync(path.resolve(__dirname, "../../../..", rel), "utf8"))
  .join("\n");

/** The `@theme inline` block is where a `--color-*` utility becomes real: a
 *  `text-x` whose token is not registered there emits no rule at all and the
 *  text silently falls back to the inherited ink. */
function registersColourToken(name: string): boolean {
  return new RegExp(`--color-${name}\\s*:`).test(GLOBALS);
}

/** One palette's declaration block, read out of the shipped stylesheet. */
function paletteBlock(selector: string): string {
  const open = GLOBALS.indexOf(`\n${selector} {`);
  expect(open, `${selector} is declared in the token source`).toBeGreaterThan(-1);
  const start = open + selector.length + 3;
  const close = GLOBALS.indexOf("\n}", start);
  expect(close, `${selector} closes`).toBeGreaterThan(start);
  return GLOBALS.slice(start, close);
}

/** Follow var(--x) hops within the selected source declaration block only.
 *  This does not resolve actual inherited theme values or a browser cascade. */
function resolveToken(block: string, name: string, depth = 0): string {
  const pattern = new RegExp(`^\\s*--${name}:\\s*([^;]+);`, "m");
  const declared = pattern.exec(block) ?? pattern.exec(paletteBlock(":root"));
  expect(declared, `--${name} is declared in this palette`).not.toBeNull();
  const value = declared![1].trim();
  const hop = /^var\(\s*--([a-z0-9-]+)\s*\)$/.exec(value);
  if (hop && depth < 8) return resolveToken(block, hop[1], depth + 1);
  return value;
}

function classTokens(el: Element): string[] {
  return (el.getAttribute("class") ?? "").split(/\s+/).filter(Boolean);
}

/** Tag the dark DOM case; no stylesheet or rendered palette cascade is supplied. */
function renderBlocked(palette: string, onRefresh?: () => void) {
  const { container } = render(
    <div className={palette === "dark" ? "dark" : undefined}>
      <ReviewGateBlocked reason="no-longer-pending" onRefresh={onRefresh} />
    </div>,
  );
  const panel = container.querySelector<HTMLElement>(PANEL);
  expect(panel, "the blocked panel is drawn").not.toBeNull();
  const control = panel!.querySelector<HTMLElement>(REFRESH);
  expect(control, "the refresh affordance is drawn").not.toBeNull();
  const body = Array.from(panel!.querySelectorAll("p")).find((p) =>
    (p.textContent ?? "").startsWith(COPY.body),
  );
  expect(body, "the second sentence is drawn").toBeDefined();
  return { panel: panel!, control: control!, body: body! };
}

// ---------------------------------------------------------------------------
// Acceptance 1 — "Refresh sits inline at the end of the second sentence, inside
// the same paragraph (one line box, not two)".
// ---------------------------------------------------------------------------
describe("the Refresh affordance sits inside the sentence it ends", () => {
  for (const { palette } of PALETTES) {
    it(`${palette} — it is phrasing content in the body paragraph, not a block after it`, () => {
      const { body, control } = renderBlocked(palette);

      expect(body.contains(control)).toBe(true);
      expect(control.parentElement).toBe(body);
      // The whole reading is ONE paragraph: the ratified sentence, then the way
      // out, in that order and with a single space between them.
      expect(body.textContent).toBe(`${COPY.body} Refresh`);
      expect(control.textContent).toBe("Refresh");
    });

    it(`${palette} — it is the stock small link button, with no class of its own`, () => {
      const { control } = renderBlocked(palette);
      const stock = render(<Button variant="link" size="xs" />, { container: document.createElement("div") });
      // red-first-expect: the stock link
      expect(control.className, "the stock link").toBe(stock.container.querySelector("button")!.className);
      expect(control.getAttribute("data-variant")).toBe("link");
    });
  }
});

// ---------------------------------------------------------------------------
// Acceptance 2 structural/declaration controls only: shared link Button and
// resting underline and registered drawing link colour. These native controls
// do not resolve a browser cascade; the companion browser pin must run hosted.
// ---------------------------------------------------------------------------
describe("the Refresh affordance is drawn as the design system's link button", () => {
  for (const { palette, selector } of PALETTES) {
    it(`${palette} — the retro pack keeps the link of the sentence: its size, its accent and its underline`, () => {
      const css = readFileSync(path.resolve(__dirname, "../../../design/src/retro.css"), "utf8");
      const rule = /\[data-conformance-id="review-gate-blocked"\] \[data-slot="button"\] \{([^}]*)\}/.exec(css);
      // red-first-expect: the retro link
      expect(rule, "the retro link").not.toBeNull();
      for (const line of ["display: inline;", "height: auto;", "padding: 0;", "font-size: inherit;", "color: var(--indigo-ink);",
        "text-decoration-line: underline;", "text-underline-offset: 3px;"]) {
        expect(rule![1]).toContain(line);
      }
      expect(registersColourToken("indigo-ink")).toBe(true);
    });

    it(`${palette} — the link accent is not the ink the paragraph is drawn in`, () => {
      const { body } = renderBlocked(palette);
      expect(classTokens(body)).toContain("text-muted-foreground");

      const block = paletteBlock(selector);
      const accent = resolveToken(block, "indigo-ink");
      const paragraphInk = resolveToken(block, "muted-foreground");
      const bodyInk = resolveToken(block, "foreground");

      for (const value of [accent, paragraphInk, bodyInk]) {
        expect(value, "a palette value resolves to a colour").toMatch(/^(#|oklch|rgb|hsl)/);
      }
      expect(accent).toBe("#364e81");
      expect(accent).not.toBe(paragraphInk);
      expect(accent).not.toBe(bodyInk);
    });
  }
});

// ---------------------------------------------------------------------------
// The card-local refresh seam survives the move (the component's own contract:
// "on the review PAGE the Refresh still re-renders the route (unchanged
// default), but a card sitting in a chat transcript must re-resolve ITSELF").
// ---------------------------------------------------------------------------
describe("the refresh seam, from inside the paragraph", () => {
  it("calls the card-local onRefresh and never the route refresh", () => {
    const onRefresh = vi.fn();
    const { control } = renderBlocked("light", onRefresh);

    fireEvent.click(control);

    expect(onRefresh).toHaveBeenCalledTimes(1);
    expect(nav.refresh).not.toHaveBeenCalled();
  });

  it("falls back to the route refresh when the host gives no seam", () => {
    const { control } = renderBlocked("light");

    fireEvent.click(control);

    expect(nav.refresh).toHaveBeenCalledTimes(1);
  });
});
