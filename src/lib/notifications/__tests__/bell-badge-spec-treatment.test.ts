import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import path from "node:path";

import { contrastAgainst } from "@/lib/color-contrast";

// ---------------------------------------------------------------------------
// Bell badge — spec §IV treatment contract (cinatra#2460).
//
// The ratified notifications design spec (app-notifications.html §IV "The
// bell — badge + link, no flyout", `.bell .badge`) pins the bell count badge
// to ONE treatment: a solid red pill (`background: var(--red)`) with light
// text (`color: var(--surface-strong)`), mono bold digits, 16px min geometry,
// and a 2px page-background ring (`box-shadow: 0 0 0 2px var(--paper)`). In
// app tokens that is `bg-destructive` (--destructive = --cinatra-red = the
// spec's --red #a6384f, theme-invariant) with `text-attention-foreground`
// (white in both retro blocks, deliberately NOT the theme-varying
// --destructive-foreground; the default pack reads the raised ground there,
// because its destructive fill changes with the mode, cinatra#5902) and
// `ring-background` (--background = the spec's --paper).
//
// The size of the pill and of the digits is the one of the shared CountBadge
// (cinatra#7940): src/components/__tests__/count-badge.test.tsx holds it, and
// calculates that the digits stand in the middle. The colours, the ring and
// the place live at the CALL SITE, not as a Badge variant: badge.tsx is
// a design-registry primitive vendored byte-for-byte into companion extension
// repos (vendor-extension-primitives provenance gate), so changing it
// obligates the multi-repo re-vendor choreography. This suite pins both the
// call-site treatment AND badge.tsx staying variant-free of it.
//
// Same source-contract style as scope-badge.test.tsx: these assertions pin
// the class treatment at the source seam, where a jsdom render would only
// re-serialize the identical strings.
// ---------------------------------------------------------------------------

const providerSrc = readFileSync(
  path.join(
    __dirname,
    "../../../../packages/notifications/src/notifications-provider.tsx",
  ),
  "utf8",
);

const badgeSrc = readFileSync(
  path.join(__dirname, "../../../components/ui/badge.tsx"),
  "utf8",
);

const fixtureSrc = readFileSync(
  path.join(
    __dirname,
    "../../../app/design-fixtures/conformance/notifications-conformance-fixtures.tsx",
  ),
  "utf8",
);

/** The stylesheet as the app composes it: the one token source
 *  (the design package, cinatra#4726), then the host's own rules. */
const globalsSrc = [
  "packages/design/src/tokens.css",
  "packages/design/src/theme.css",
  "src/app/globals.css",
]
  .map((rel) => readFileSync(path.join(__dirname, "../../../..", rel), "utf8"))
  .join("\n");

const countBadgeSrc = readFileSync(
  path.join(__dirname, "../../../components/count-badge.tsx"),
  "utf8",
);

const BELL_BADGE_CALL = /<CountBadge className="(absolute [^"]+)">/;

describe("NotificationsBellTrigger badge — steady-state count (spec §IV)", () => {
  const classes = providerSrc.match(BELL_BADGE_CALL)?.[1];

  it("renders the count as the SOLID red pill with the invariant always-white text", () => {
    expect(classes).toBeDefined();
    expect(classes).toContain("bg-destructive");
    expect(classes).toContain("text-attention-foreground");
    // The solid fill, never the tinted status treatment.
    expect(classes).not.toContain("bg-destructive/10");
    // Never the primary (navy) fill this fix removes.
    expect(classes).not.toContain("bg-primary");
  });

  it("takes the §IV geometry + type from the shared CountBadge: 16px pill, mono bold digits, 4px x-padding", () => {
    const shared = countBadgeSrc.match(/cn\("([^"]+)", className\)/)?.[1]?.split(" ");
    expect(shared).toEqual(
      expect.arrayContaining(["h-4", "min-w-4", "px-1", "font-mono", "font-bold", "text-micro", "leading-4"]),
    );
    // The call site states no size of its own, so it cannot move the digits.
    const own = classes!.split(" ").filter((c) => /^-?(h|min-h|w|min-w|size|p[xytrbl]?|m[xytrbl]?|text-badge|text-micro|leading|border|font)-/.test(c));
    expect(own).toEqual([]);
  });

  it("carries the §IV ring: box-shadow 0 0 0 2px var(--paper) → ring-2 ring-background", () => {
    expect(classes).toContain("ring-2 ring-background");
  });

  it("overrides the default variant's primary hover inside the bell link", () => {
    // The badge sits inside the bell <a>; without this the default variant's
    // `[a]:hover:bg-primary/80` survives tailwind-merge and flashes blue.
    expect(classes).toContain("[a]:hover:bg-destructive/80");
  });

  it("stays anchored top-right of the bell and keeps the 99+ clamp", () => {
    expect(classes).toContain("absolute -right-1 -top-1");
    expect(providerSrc).toMatch(/totalForBadge > 99 \? "99\+" : totalForBadge/);
  });
});

describe("`--attention-foreground` token: white in retro, the raised ground in the default pack", () => {
  const declared = (name: string) =>
    (globalsSrc.match(new RegExp(`^\\s*--${name}:\\s*([^;]+);`, "gm")) ?? []).map((line) =>
      line.replace(new RegExp(`^\\s*--${name}:\\s*`), "").replace(/;$/, "").trim(),
    );

  it("is declared in every pack block and never in :root (cinatra#5613)", () => {
    // `:root` carries no colour, so each of the four pack blocks (retro light
    // and dark, default light and dark) declares the digit ink. Retro holds
    // it white in both modes: its red fill does not change with the mode. The
    // default pack reads the raised ground, as the drawing of the default look
    // does: its destructive fill changes with the mode, and a white digit on
    // the dark fill is 2.89:1 (cinatra#5915).
    expect(declared("attention-foreground")).toEqual(["#ffffff", "#ffffff", "var(--surface-strong)", "var(--surface-strong)"]);
    const rootBlock = /(^|\n):root\s*\{([\s\S]*?)\n\}/.exec(globalsSrc)?.[2] ?? "";
    expect(rootBlock).not.toMatch(/--attention-foreground:/);
  });

  it("is bound to the text-attention-foreground utility via @theme", () => {
    expect(globalsSrc).toMatch(
      /--color-attention-foreground:\s*var\(--attention-foreground\);/,
    );
  });

  it("retro: the red fill does not change with the mode, and the white digit holds 4.5:1 on it", () => {
    // The bell draws `bg-destructive` under the digit. Retro maps
    // --destructive to the brand red --cinatra-red in both of its blocks, so
    // the digit never needs to flip.
    expect(declared("destructive").filter((value) => value === "var(--cinatra-red)").length).toBe(2);
    const reds = declared("cinatra-red").filter((value) => !value.startsWith("var("));
    expect(reds.length).toBeGreaterThan(0);
    for (const red of reds) expect(red).toBe("#a6384f");
    expect(contrastAgainst("#ffffff", "#a6384f")).toBeGreaterThanOrEqual(4.5);
  });

  it("the default pack: no brand red, the shadcn destructive fill, and a digit that holds 4.5:1 in both modes (cinatra#5902, cinatra#5915)", () => {
    // The default pack holds no Cinatra brand colour: `--cinatra-red` reads
    // the destructive colour there. The fill is the shadcn destructive of
    // each mode (red 600, red 400). The digit reads the raised ground, which
    // reads `--popover`: white in light, neutral 900 in dark.
    expect(declared("cinatra-red").filter((value) => value.startsWith("var("))).toEqual(["var(--destructive)", "var(--destructive)"]);
    const fills = declared("destructive").filter((value) => value !== "var(--cinatra-red)");
    expect(fills).toEqual(["oklch(0.577 0.245 27.325)", "oklch(0.704 0.191 22.216)"]);
    expect(declared("surface-strong").slice(-2)).toEqual(["var(--popover)", "var(--popover)"]);
    const inks = declared("popover").slice(-2);
    expect(inks).toEqual(["oklch(1 0 0)", "oklch(0.205 0 0)"]);
    expect(contrastAgainst(inks[0]!, fills[0]!)).toBeGreaterThanOrEqual(4.5);
    expect(contrastAgainst(inks[1]!, fills[1]!)).toBeGreaterThanOrEqual(4.5);
    // The reading a white digit has on the dark fill: the reason for the flip.
    expect(contrastAgainst("#ffffff", fills[1]!)).toBeLessThan(4.5);
  });
});

describe("badge.tsx stays a vendored primitive without the attention treatment", () => {
  it("carries NO attention variant (vendored byte-for-byte into companion repos — provenance-gated)", () => {
    // Re-adding the treatment as a Badge variant would re-trip the
    // vendor-extension-primitives provenance gate across every companion
    // extension repo that vendors badge.tsx. The treatment lives at the bell
    // call site instead.
    expect(badgeSrc).not.toContain("attention");
  });

  it("keeps the tinted `destructive` status variant unchanged (distinct treatment)", () => {
    expect(badgeSrc).toMatch(/destructive:\s*\n?\s*"bg-destructive\/10 text-destructive/);
  });
});

describe("NotificationsBellTrigger badge — error state is retired (spec §IV)", () => {
  it("no longer branches the treatment on error-kind unread rows (§IV defines ONE treatment)", () => {
    // The pre-#2460 bell flipped to the TINTED `destructive` variant when any
    // unread row was kind === "error" — a per-kind bell variant §IV does not
    // define, and (post-fix) a WEAKER treatment than the steady state. Error
    // semantics live on the /notifications rows, not on the bell.
    expect(providerSrc).not.toContain("unreadHasError");
    expect(providerSrc).not.toMatch(/variant=\{[^}]*\?/);
    expect(providerSrc).not.toMatch(/variant="destructive"/);
  });
});

describe("§IV conformance fixture parity (notifications-bell)", () => {
  it("the harness bell example renders the SAME Badge treatment as the live trigger", () => {
    const live = providerSrc.match(BELL_BADGE_CALL);
    const fixture = fixtureSrc.match(BELL_BADGE_CALL);
    expect(live).not.toBeNull();
    expect(fixture).not.toBeNull();
    expect(fixture![1]).toBe(live![1]);
  });
});
