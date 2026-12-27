"use client";

import { CINATRA_LOCKUP, CINATRA_LOGO, CINATRA_WORDMARK } from "@/lib/cinatra-brand";
import { cn } from "@/lib/utils";

/**
 * BrandMark: the horizontal lockup (the mark + the outlined "Cinatra"
 * wordmark) as a SINGLE <svg>. The geometry comes from the shared logo data
 * (`@/lib/cinatra-brand`, which re-exports packages/design/src/brand/logo.ts).
 *
 * The lockup rule (baked into CINATRA_LOCKUP, not re-derived here):
 *   - The box of the mark and the box of the wordmark have the same height H.
 *   - The gap between the two boxes is 0.328 H. The box of the wordmark has a
 *     clear space around its letters, so from ink to ink the gap is 0.439 H.
 *   - C = the cap height of the wordmark = 0.772 H (the mark is 1.295 C high).
 *
 * Ink only: mark and wordmark fill with currentColor, one colour. The default
 * tone is the text colour (`text-foreground`); no theme and no mode gives the
 * logo a brand colour.
 *
 * `size` (default 29.6) is the font size in CSS px that the wordmark would
 * have as text. The rendered cap height is CAP_PER_EM × size, and the mark is
 * 0.888 × size high: 29.6 draws a mark of 26.3px (the sidebar), 31.7 one of
 * 28.2px (the sign-in page, the setup).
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
// lockup's C unit.
const CAP_PER_EM = 0.686;

export function BrandMark({ tone = "ink", size = 29.6, className, ariaLabel = "Cinatra" }: BrandMarkProps) {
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
