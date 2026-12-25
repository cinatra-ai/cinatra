// What a logo tile draws when an extension has no usable logo: the first letter
// of its name (cinatra#4517, design `specs/app-extensions.html` §I.2). The one
// letter of the marketplace card, the connector tiles and the setup step.

import * as React from "react";

const GRAPHEMES = new Intl.Segmenter("en", { granularity: "grapheme" });
/** A letter that draws something: Unicode counts some invisible fillers as letters. */
const VISIBLE_LETTER = /^(?!\p{Default_Ignorable_Code_Point})\p{L}/u;

/** The first letter of a name as a capital, with its accents; null when it has none. */
export function firstLetterOf(name: string): string | null {
  for (const { segment } of GRAPHEMES.segment(name.toUpperCase().normalize())) {
    if (VISIBLE_LETTER.test(segment)) return segment;
  }
  return null;
}

/**
 * The letter of a name; `fallback` for a name without a letter. Each tile gives
 * its own type; the colour is that of the tile. The name stands beside the tile, so the letter is decoration.
 */
export function ExtensionNameLetter({
  name,
  fallback = null,
  className = "font-sans text-xl leading-none font-semibold",
  slot = "extension-card-letter",
}: {
  name: string;
  fallback?: React.ReactNode;
  className?: string;
  /** The retro theme restyles the default slot, the one of the marketplace card. */
  slot?: string;
}) {
  const letter = firstLetterOf(name);
  if (!letter) return <>{fallback}</>;
  return (
    <span aria-hidden="true" data-slot={slot} className={className}>
      {letter}
    </span>
  );
}
