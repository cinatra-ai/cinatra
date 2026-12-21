"use client";

import { CINATRA_LOCKUP, CINATRA_LOGO, CINATRA_WORDMARK } from "@/lib/cinatra-brand";
import { cn } from "@/lib/utils";

/**
 * BrandMark: the horizontal lockup (the mark + the outlined "Cinatra"
 * wordmark) as a SINGLE <svg>. The geometry comes from the shared logo data
 * (`@/lib/cinatra-brand`, which re-exports packages/design/src/brand/logo.ts).
 *
 * The lockup rule (baked into CINATRA_LOCKUP, not re-derived here):
 *   - C = the cap height of the wordmark. Everything is keyed to it.
 *   - The mark is 1.37 C high and centred on the C.
 *   - The gap from the mark to the wordmark is 0.328 of the mark height.
 *
 * Ink only: mark and wordmark fill with currentColor, one colour. The default
 * tone is the text colour (`text-foreground`); no theme and no mode gives the
 * logo a brand colour.
 *
 * `size` (default 28) keeps its historical meaning: the wordmark font-size
 * equivalent in CSS px. The rendered cap height is CAP_PER_EM × size, so
 * existing call sites keep their wordmark at about the same visual size.
 */

export type BrandMarkProps = {
  tone?: "ink" | "paper";
  size?: number;
  className?: string;
  ariaLabel?: string;
};

const TONE_CLASS = {
  ink: "text-foreground",
  paper: "text-background",
} as const satisfies Record<NonNullable<BrandMarkProps["tone"]>, string>;

// Cap height per em that maps the `size` prop (a font-size in px) to the
// lockup's C unit. The value is the one the earlier lockup used, so a call
// site keeps the cap height it had.
const CAP_PER_EM = 0.686;

export function BrandMark({ tone = "ink", size = 28, className, ariaLabel = "Cinatra" }: BrandMarkProps) {
  // C (cap height) in CSS px for this `size`; the rendered box follows the
  // lockup's fixed proportions.
  const capPx = CAP_PER_EM * size;
  const pxPerUnit = capPx / CINATRA_LOCKUP.cap;
  const renderWidth = CINATRA_LOCKUP.width * pxPerUnit;
  const renderHeight = CINATRA_LOCKUP.height * pxPerUnit;

  return (
    <svg
      role="img"
      aria-label={ariaLabel}
      width={renderWidth}
      height={renderHeight}
      viewBox={CINATRA_LOCKUP.viewBox}
      fill="currentColor"
      fillRule={CINATRA_LOGO.fillRule}
      className={cn("inline-block align-middle", TONE_CLASS[tone], className)}
    >
      <path d={CINATRA_LOGO.mark} transform={CINATRA_LOCKUP.markTransform} />
      <path d={CINATRA_WORDMARK.path} transform={CINATRA_LOCKUP.wordmarkTransform} />
    </svg>
  );
}
