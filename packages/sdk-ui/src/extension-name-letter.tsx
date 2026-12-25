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

// The size of the avatar letter scaled to the tile: 24px on a 56px tile, so 20px
// on the 46px marketplace tile, 17px on the 40px card and 14px on the 32px step.
const SIZE_CLASS = { listing: "text-xl", card: "text-[17px]", step: "text-sm" } as const;

/**
 * The letter of a name; `fallback` for a name without a letter. Face, style and
 * weight are those of the avatar tile on every surface; only the size differs by
 * tile. The retro theme restyles the data slot (retro.css), with its size by
 * `data-tile`. The colour is that of the tile. The name stands beside the tile,
 * so the letter is decoration.
 */
export function ExtensionNameLetter({
  name,
  fallback = null,
  tile = "listing",
}: {
  name: string;
  fallback?: React.ReactNode;
  tile?: keyof typeof SIZE_CLASS;
}) {
  const letter = firstLetterOf(name);
  if (!letter) return <>{fallback}</>;
  return (
    <span
      aria-hidden="true"
      data-slot="extension-card-letter"
      data-tile={tile}
      className={`font-sans ${SIZE_CLASS[tile]} leading-none font-semibold`}
    >
      {letter}
    </span>
  );
}
