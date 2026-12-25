"use client";

// What a logo tile draws when an extension has no usable logo: the first letter
// of its name (cinatra#4517, design `specs/app-extensions.html` §I.2). The
// declared logo is drawn as the extension gives it: no filter, no mask and no
// recolouring.

import { useState, type ReactNode } from "react";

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
 * The letter of a name; `fallback` for a name without a letter. The type is that
 * of the default theme; the colour is that of the tile. The name stands beside
 * the tile, so the letter is decoration.
 */
export function ExtensionNameLetter({ name, fallback }: { name: string; fallback: ReactNode }) {
  const letter = firstLetterOf(name);
  if (!letter) return <>{fallback}</>;
  return (
    <span aria-hidden="true" data-slot="extension-card-letter" className="font-sans text-xl leading-none font-semibold">
      {letter}
    </span>
  );
}

/** The declared logo; the letter of the name when there is none or it does not load. */
export function LogoOrLetter({ src, name, fallback }: { src?: string | null; name: string; fallback: ReactNode }) {
  const [failed, setFailed] = useState<string | null>(null);
  if (!src || failed === src) return <ExtensionNameLetter name={name} fallback={fallback} />;
  return (
    // eslint-disable-next-line @next/next/no-img-element -- bounded, sanitized inline data URI (no remote fetch); Next <Image> is unnecessary
    <img
      key={src}
      // A picture that failed before the page took over sends no second error event.
      ref={(img) => {
        if (img?.complete) img.decode?.().catch(() => setFailed(src));
      }}
      src={src}
      alt=""
      aria-hidden="true"
      // cinatra#1482: a mark that is not square is letterboxed, never stretched.
      className="size-5 object-contain"
      onError={() => setFailed(src)}
    />
  );
}
