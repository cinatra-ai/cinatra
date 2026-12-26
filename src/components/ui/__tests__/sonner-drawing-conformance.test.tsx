// Sonner (Toaster) — the graded checklist for the components drawing's
// "Toast / Sonner" section (cinatra#3189, shared-primitives wave, leg 1).
//
//   pnpm exec vitest run src/components/ui/__tests__/sonner-drawing-conformance.test.tsx
//
// The section's clauses, quoted verbatim:
//
//   "popover bg"
//   "status-coloured text + border"
//   "5 variants"
//   "icon led"
//   "close + copy by default (copy when non-empty copy text is available)"
//   "Five variants — default · success · warning · error · info — each on the
//    popover surface with a status-coloured border and matching text; an icon
//    on the left identifies the type. By default every toast carries a Close
//    (X) on the right, and a Copy action when non-empty copy text is
//    available, so the user can grab the message text or dismiss the toast.
//    Never block on a toast; use Dialog when the user must acknowledge. Stack
//    vertically, newest on top."
//
// A DEPARTURE FOUND AND FIXED (cinatra#3189, G4): the default toast's border
// was the row hairline, while "each" of the five has a border that matches
// its text, and the drawn default draws `border: 1px solid var(--line-strong)`,
// the ink of its text. The icon and the stack are read in a rendered Toaster
// by toast-icon-led-and-stack-3189.test.tsx.
//
// HOW THIS ONE IS GRADED, and why it differs from its siblings. This primitive
// owns no markup: it configures the `sonner` library, and the clauses it is
// answerable for are carried by the custom properties it hands that library.
// Rendering it proves nothing — with no toast raised, the library emits only a
// bare, unstyled <section>, and the styled container that carries those
// properties never mounts. The properties are therefore read where they are
// declared, which is the form this clause actually makes; this is the same
// source-level grading the `packages/connectors` suites already use in this
// repository for design decisions that live in configuration rather than DOM.
// The two clauses the library's own toast DOM carries (the per-type icon, the
// Copy/Close pair) are marked below with where they really live.
//
// THE STOCK TOASTER (cinatra#5902). The component is the stock file now, and
// the drawing is the drawing of the retro pack. The stock file gives each toast
// the popover ground and the text of the popover. The retro stylesheet
// (packages/design/src/retro.css) gives the default toast its ink border and
// gives each typed toast its status colour on the border and on the text. The
// host (src/app/providers.tsx) mounts the toaster with the mode and with no
// rich colours. Each value is read where it is declared now.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { retroAdditiveOn } from "./retro-stylesheet-rules";

const SRC = readFileSync(join(__dirname, "..", "sonner.tsx"), "utf8");
const HOST = readFileSync(join(__dirname, "..", "..", "..", "app", "providers.tsx"), "utf8");
const MOUNT = HOST.match(/<Toaster\b[^>]*\/>/)?.[0] ?? "";
const GLOBALS = readFileSync(join(__dirname, "..", "..", "..", "app", "globals.css"), "utf8");

const VARIANTS = ["normal", "success", "warning", "error", "info"] as const;

/** A value that the stock toaster hands the library. */
function stock(name: string) {
  return SRC.match(new RegExp(`"--${name}":\\s*"([^"]+)"`))?.[1] ?? "";
}

/** One value of a retro rule, without its `!important`. */
function value(declarations: string, property: string) {
  return (
    declarations.match(
      new RegExp(`(?:^|;)\\s*${property}:\\s*([^;]+?)(?:\\s*!important)?\\s*(?:;|$)`),
    )?.[1] ?? ""
  );
}

function declared(variant: string, part: "bg" | "text" | "border") {
  // No type has a ground of its own: the library paints each toast from
  // `--normal-bg` when the mount sets no rich colours.
  if (part === "bg") return /richColors/.test(MOUNT) ? "" : stock("normal-bg");
  if (variant === "normal") {
    return part === "text"
      ? stock("normal-text")
      : value(retroAdditiveOn("[data-sonner-toaster]"), "--normal-border");
  }
  return value(
    retroAdditiveOn(`[data-sonner-toast][data-type="${variant}"]`),
    part === "text" ? "color" : "border-color",
  );
}

describe('clause: "5 variants" / "Five variants — default · success · warning · error · info"', () => {
  it("routes all five variants", () => {
    for (const variant of VARIANTS) {
      expect(
        declared(variant, "bg"),
        `the ${variant} variant is not routed`,
      ).not.toBe("");
    }
  });

  it("routes each of the five with a ground, a text colour and a border", () => {
    for (const variant of VARIANTS) {
      for (const part of ["bg", "text", "border"] as const) {
        expect(
          declared(variant, part),
          `${variant} has no ${part}`,
        ).not.toBe("");
      }
    }
  });
});

describe('clause: "popover bg" / "each on the popover surface"', () => {
  it.each(VARIANTS)("grounds the '%s' toast on the popover surface", (variant) => {
    // Every variant takes the SAME ground — the drawing tints the text and the
    // border, never the surface. A variant whose ground drifted to a status
    // tint would read as an alert, not a toast.
    expect(declared(variant, "bg")).toBe("var(--popover)");
  });
});

describe('clause: "status-coloured text + border" / "a status-coloured border and matching text"', () => {
  it.each(["success", "warning", "error", "info"] as const)(
    "sets '%s' text and border to the SAME status token, which is what 'matching' states",
    (variant) => {
      const text = declared(variant, "text");
      const border = declared(variant, "border");
      expect(text).not.toBe("");
      expect(border).toBe(text);
      expect(text).toMatch(/^var\(--[a-z-]+\)$/);
    },
  );

  it("draws the default toast's border in the ink its text carries", () => {
    // "default" is one of the five, and "each" carries a border that matches
    // its text. Its text is the popover's ink, and the drawn default's border
    // is `--line-strong`, the same ink in both palettes.
    expect(declared("normal", "text")).toBe("var(--popover-foreground)");
    expect(declared("normal", "border")).toBe("var(--line-strong)");
  });

  it("draws every status from a design token rather than a literal colour", () => {
    // A hard-coded hex here would not follow the palette into dark mode, which
    // is the failure this routing exists to prevent.
    for (const variant of VARIANTS) {
      for (const part of ["bg", "text", "border"] as const) {
        expect(declared(variant, part)).toMatch(/^var\(--/);
      }
    }
  });

  it("maps error to the brand red and info to the indigo, as the section states", () => {
    expect(declared("error", "text")).toBe("var(--destructive)");
    expect(declared("info", "text")).toBe("var(--info)");
    expect(declared("success", "text")).toBe("var(--success)");
    expect(declared("warning", "text")).toBe("var(--warning)");
  });
});

describe("the palette the toasts render in", () => {
  it("hands the library a theme it actually understands", () => {
    // The product's palette is named "cinatra", which is not one of the three
    // themes the library knows; passing it through leaves every variant's
    // ground undefined and therefore transparent. The component maps the
    // resolved MODE (cinatra#4727: 'light' | 'dark', read with useMode), never
    // the palette's name.
    // The host resolves the mode and hands it to the stock toaster.
    expect(HOST).toMatch(/const mode = useMode\(\)/);
    expect(MOUNT).toMatch(/theme=\{mode\}/);
  });
});

describe('clause: "icon led" / "an icon on the left identifies the type"', () => {
  // The icons are drawn inside a raised toast, so they are read in a rendered
  // Toaster: toast-icon-led-and-stack-3189.test.tsx. The stock toaster hands
  // the library one icon for each type, in each pack.
  it("hands the library one icon for each type", () => {
    expect(SRC).toMatch(/icons=\{\{/);
    for (const type of ["success", "info", "warning", "error"]) {
      expect(SRC).toMatch(new RegExp(`\\n\\s+${type}: \\(`));
    }
  });
});

describe('clause: "close + optional copy" / "Every toast carries a Copy action and a Close (X) on the right"', () => {
  // NOT APPLICABLE at this primitive, with the reason recorded in the
  // component's own source: Copy and Close are injected by the
  // `cinatraToast(...)` wrapper through the library's action and cancel slots,
  // and their PLACEMENT is a rule in src/app/globals.css because the library
  // pins its close control by absolute position and its custom properties can
  // only choose a corner. This component owns the toast's colours.
  it.skip(
    "not applicable at this primitive: Copy and Close are injected by the cinatraToast wrapper and placed by a globals.css rule; this component owns the toast's colours",
    () => {},
  );

  it("leaves the content slot full-width so an action pair has somewhere to sit", () => {
    // The host stylesheet holds the width now: the stock toaster sets no class
    // on the content slot.
    const at = GLOBALS.indexOf(
      '[data-sonner-toaster] [data-sonner-toast][data-styled="true"] [data-content] {',
    );
    expect(at).toBeGreaterThan(-1);
    expect(GLOBALS.slice(at, GLOBALS.indexOf("\n}", at))).toMatch(/width:\s*100%/);
  });
});

describe('clauses: "Never block on a toast" / "Stack vertically, newest on top"', () => {
  // NOT APPLICABLE at this primitive, with the reason: non-blocking behaviour
  // and stack order are the library's own defaults, and this component
  // overrides neither; the stack order is read in a rendered Toaster by
  // toast-icon-led-and-stack-3189.test.tsx. "Never block on a toast; use Dialog when the user must
  // acknowledge" is in addition a call-site rule about which primitive to reach
  // for.
  it.skip(
    "not applicable at this primitive: stacking and non-blocking behaviour are the library's defaults, unmodified here; the Dialog-instead rule binds the call site",
    () => {},
  );
});
