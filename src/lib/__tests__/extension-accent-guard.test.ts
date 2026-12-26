/**
 * Drift guard for the extension accent palette.
 *
 * The palette in `src/lib/extension-accent.ts` holds no colour value: each
 * accent names three theme tokens of the design package (the ground, the ink
 * on the ground, and the mark, which is the accent as an ink on a plain
 * surface). A theme pack declares the colours (cinatra#5613). This suite
 * holds three things:
 *
 *   1. the palette names exactly the tokens of its accent, and the public
 *      SDK mirror is identical;
 *   2. the retro pack resolves the seven accents to the seven categorical
 *      colours of the design source, in both modes. A palette change in that
 *      pack is a recorded deviation, not a silent edit;
 *   3. the default pack resolves every accent to the pair of the stock avatar
 *      fallback, `muted-foreground` on `muted`, in both modes (owner decision
 *      of 2026-12-18). The test records the ratio of that pair as it is: 5.83
 *      to 1 in dark mode and 4.34 to 1 in light mode, which is under the 4.5
 *      floor of ordinary text.
 *
 * The values are read through `packValues`, which reads the token snapshot
 * that `node scripts/design/snapshot-tokens.mjs --check` keeps in step with
 * `packages/design/src/tokens.css`.
 */

import { describe, expect, it } from "vitest";
import { contrastAgainst } from "@/lib/color-contrast";
import { ACCENT_PALETTE as SDK_ACCENT_PALETTE } from "../../../packages/sdk-ui/src/lib/extension-accent";
import {
  ACCENT_PALETTE,
  EXTENSION_ACCENTS,
  asExtensionAccent,
  type ExtensionAccent,
} from "@/lib/extension-accent";
import { packValues, resolveTokenValue } from "@/lib/theme/theme-pack-values";
import { PACKS, PACK_MODES as MODES, seenAccent as seenTone, tokenOf } from "./accent-in-pack";

/**
 * The ink on the grey ground of the default pack: `muted-foreground`, the ink
 * of the stock avatar fallback (owner decision of 2026-12-18).
 */
const DEFAULT_INK = "--muted-foreground";
/** The measured ratio of the default pair, ink on ground, in each mode. */
const DEFAULT_PAIR_RATIO = { light: 4.34, dark: 5.83 } as const;

describe("extension-accent palette drift guard", () => {
  it("EXTENSION_ACCENTS lists exactly the seven spec categorical colours", () => {
    expect([...EXTENSION_ACCENTS]).toEqual([
      "red",
      "burgundy",
      "green",
      "rust",
      "olive",
      "plum",
      "clay",
    ]);
  });

  it("ACCENT_PALETTE names the three tokens of each accent and holds no colour value", () => {
    expect(Object.keys(ACCENT_PALETTE)).toEqual([...EXTENSION_ACCENTS]);
    for (const accent of EXTENSION_ACCENTS) {
      expect(ACCENT_PALETTE[accent]).toEqual({
        bg: `var(--extension-accent-${accent})`,
        fg: `var(--extension-accent-${accent}-foreground)`,
        mark: `var(--extension-accent-${accent}-mark)`,
      });
    }
  });

  it("keeps the public SDK mirror identical", () => {
    expect(SDK_ACCENT_PALETTE).toEqual(ACCENT_PALETTE);
  });

  it("every pack declares the three tokens of every accent in both modes", () => {
    for (const pack of PACKS) {
      for (const mode of MODES) {
        const declared = packValues(pack, mode);
        for (const accent of EXTENSION_ACCENTS) {
          for (const reference of Object.values(ACCENT_PALETTE[accent])) {
            expect(declared[tokenOf(reference)], `${pack} ${mode} ${reference}`).toBeDefined();
          }
        }
      }
    }
  });

  it("asExtensionAccent narrows valid strings and rejects invalid ones", () => {
    expect(asExtensionAccent("rust")).toBe("rust");
    expect(asExtensionAccent("plum")).toBe("plum");
    // The three retired pre-reconciliation accents are no longer valid:
    // core__0016 remaps persisted rows (indigo/slate to plum, mustard to rust).
    expect(asExtensionAccent("indigo")).toBeNull();
    expect(asExtensionAccent("mustard")).toBeNull();
    expect(asExtensionAccent("slate")).toBeNull();
    expect(asExtensionAccent("not-a-real-accent")).toBeNull();
    expect(asExtensionAccent(null)).toBeNull();
    expect(asExtensionAccent(undefined)).toBeNull();
    expect(asExtensionAccent("")).toBeNull();
  });
});

describe("the retro pack draws the seven categorical colours of the design source", () => {
  // Six entries keep the paper ink. Clay follows the approved rose ground of
  // the extensions screen: #a2666d with a white ink (cinatra#2851).
  const SPEC: Record<ExtensionAccent, { bg: string; fg: string }> = {
    red: { bg: "#a6384f", fg: "#f1f1ed" },
    burgundy: { bg: "#7a2e3a", fg: "#f1f1ed" },
    green: { bg: "#3f6e6b", fg: "#f1f1ed" },
    rust: { bg: "#b0613a", fg: "#f1f1ed" },
    olive: { bg: "#6c6a3a", fg: "#f1f1ed" },
    plum: { bg: "#574a68", fg: "#f1f1ed" },
    clay: { bg: "#a2666d", fg: "#ffffff" },
  };

  for (const mode of MODES) {
    it(`${mode} mode: each ground and ink is the spec value, and the mark is the ground`, () => {
      for (const accent of EXTENSION_ACCENTS) {
        expect(seenTone("retro", mode, accent), accent).toEqual({
          bg: SPEC[accent].bg,
          fg: SPEC[accent].fg,
          mark: SPEC[accent].bg,
        });
      }
    });
  }
});

// The ratio is a native Source contract, not a browser-painted or palette grade.
describe("rose categorical ground contrast in the retro pack (cinatra#2851)", () => {
  it("carries ordinary text at the 4.5 floor with the approved opaque white pairing", () => {
    for (const mode of MODES) {
      const { bg, fg } = seenTone("retro", mode, "clay");
      expect(contrastAgainst(fg, bg)).toBeGreaterThanOrEqual(4.5);
      expect(contrastAgainst(fg, bg)).toBeCloseTo(4.508711, 5);
    }
  });

  it("rejects both the old paper/rose pair and a background-only adoption as below the floor", () => {
    expect(contrastAgainst("#f1f1ed", "#a86b72")).toBeLessThan(4.5);
    expect(contrastAgainst("#f1f1ed", "#a2666d")).toBeLessThan(4.5);
    expect(contrastAgainst("#ffffff", "#a2666d")).toBeGreaterThanOrEqual(4.5);
  });

  it("includes foreground alpha in the reading rather than treating opaque token contrast as painted proof", () => {
    expect(contrastAgainst("rgba(255, 255, 255, 0.9)", "#a2666d")).toBeLessThan(4.5);
  });
});

describe("the default pack draws every accent with one grey set", () => {
  for (const mode of MODES) {
    it(`${mode} mode: all seven accents resolve to one ground, one ink and one mark`, () => {
      const values = packValues("neutral", mode);
      const muted = resolveTokenValue(values, "--muted")!.toLowerCase();
      const ink = resolveTokenValue(values, DEFAULT_INK)!.toLowerCase();
      const mutedInk = resolveTokenValue(values, "--muted-foreground")!.toLowerCase();
      for (const accent of EXTENSION_ACCENTS) {
        expect(seenTone("neutral", mode, accent), accent).toEqual({
          bg: muted,
          fg: ink,
          mark: mutedInk,
        });
      }
    });

    it(`${mode} mode: the ink on the ground has the ratio of the stock pair; the mark on the white tile is readable`, () => {
      const values = packValues("neutral", mode);
      const tile = resolveTokenValue(values, "--surface-strong")!;
      const { bg, fg, mark } = seenTone("neutral", mode, "red");
      // The name of a card and the initials of an avatar. The ratio is a
      // record, not a floor: light mode is under 4.5 to 1. A change of the
      // pair changes this number and must be a decision.
      expect(contrastAgainst(fg, bg)).toBeCloseTo(DEFAULT_PAIR_RATIO[mode], 2);
      expect(contrastAgainst(fg, bg)).toBeGreaterThanOrEqual(3);
      // A glyph: the kind emblem on its tile.
      expect(contrastAgainst(mark, tile)).toBeGreaterThanOrEqual(3);
    });
  }
});
