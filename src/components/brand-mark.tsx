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
 * `size` (default 28) sets the height of the mark in CSS px, which is
 * MARK_PER_SIZE × size: 28 draws a mark of 26.3px (the sidebar), 30 one of
 * 28.2px (the sign-in page, the setup). The gap and the word follow from the
 * lockup, so a correction of the lockup does not change the mark of a call
 * site.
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

// The height of the mark, which is the height of the lockup, for one unit of
// `size`.
const MARK_PER_SIZE = 0.94;

export function BrandMark({ tone = "ink", size = 28, className, ariaLabel = "Cinatra" }: BrandMarkProps) {
  // The mark fills the height of the lockup; the width follows the lockup's
  // fixed proportions.
  const renderHeight = MARK_PER_SIZE * size;
  const renderWidth = (CINATRA_LOCKUP.width / CINATRA_LOCKUP.height) * renderHeight;

  return (
    <svg
      role="img"
      aria-label={ariaLabel}
      width={renderWidth}
      height={renderHeight}
      viewBox={CINATRA_LOCKUP.viewBox}
      fill="currentColor"
      fillRule={CINATRA_LOGO.fillRule}
      // The last letter ends at the edge of the box, and the browser cuts an
      // svg at a whole pixel: without the class it loses up to half a pixel.
      className={cn("inline-block overflow-visible align-middle", TONE_CLASS[tone], className)}
    >
      <path d={CINATRA_LOGO.mark} transform={CINATRA_LOCKUP.markTransform} />
      <path d={CINATRA_WORDMARK.path} transform={CINATRA_LOCKUP.wordmarkTransform} />
    </svg>
  );
}
