import * as React from "react";

/**
 * ConnectorLogoTile — the white tile a connector's declared logo sits on
 * (design spec `app-connectors` §I, cinatra#5714; cinatra#4517).
 *
 * ONE element drawn by every surface that shows a declared logo: the
 * /connectors card and the AI provider step of setup. The tile is white in
 * every palette (`bg-logo-tile`), so a logo declared in a fixed black stays
 * visible in dark mode, and it carries the navy ink (`text-brand-navy`) so a
 * `currentColor` mark stays legible on the white. The declared mark is drawn
 * contained at the 20px glyph size and is decoration beside the connector's
 * name (`alt=""`, `aria-hidden`).
 *
 * The component takes the logo and nothing that names a connector. A caller
 * that has no declared logo may pass its own fallback mark as `children`.
 *
 * Reached through the `@cinatra-ai/sdk-ui/icons` subpath (which re-exports it);
 * it is NOT added to the root barrel.
 */

// The two sizes the surfaces draw today, each a complete class list so the
// Tailwind scanner reads every utility literally.
const TILE_CLASS = {
  // The /connectors card: 40px, the spec's tile, with the 14px corner of the
  // default theme (the retro pack rule sets --connector-logo-radius to its
  // control radius).
  card: "flex h-10 w-10 items-center justify-center rounded-[var(--connector-logo-radius,var(--radius-xl))] border border-line bg-logo-tile text-brand-navy",
  // The setup provider card: 32px, beside the provider's name.
  step: "flex size-8 shrink-0 items-center justify-center rounded-md border border-line bg-logo-tile text-brand-navy",
} as const;

// The letter of a tile without a logo (spec app-extensions §I): the display
// face, italic, 800, at 26/56 of the tile, the ratio of the spec's avatar tile.
const LETTER_CLASS = {
  card: "font-display text-[19px] font-extrabold italic leading-none",
  step: "font-display text-[15px] font-extrabold italic leading-none",
} as const;

export interface ConnectorLogoTileProps extends Omit<React.HTMLAttributes<HTMLElement>, "className"> {
  /** The declared logo (the sanitised inline data URI the manifest holds). */
  logo?: string | null;
  size?: keyof typeof TILE_CLASS;
  /** The root element: `span` inside phrasing content (a button), else `div`. */
  as?: "div" | "span";
  /** Drawn in place of the logo when none is declared. */
  children?: React.ReactNode;
  /** With no logo and no `children`, the tile shows the first letter of this name. */
  name?: string;
}

export function ConnectorLogoTile({
  logo,
  size = "card",
  as: Tag = "span",
  children,
  name,
  ...rest
}: ConnectorLogoTileProps) {
  const letter = name?.match(/\p{L}/u)?.[0].toUpperCase();
  return (
    <Tag data-slot="connector-logo-tile" className={TILE_CLASS[size]} {...rest}>
      {logo ? (
        // cinatra#1482: `object-contain` makes the aspect-ratio contract
        // EXPLICIT rather than relying on the asset's own viewBox /
        // preserveAspectRatio — a self-declared logo comes from the extension
        // author, so a non-square mark must be letterboxed in the 20px box,
        // never stretched to fill it (`fill` is the CSS initial value).
        // eslint-disable-next-line @next/next/no-img-element -- bounded, sanitized inline-SVG data URI (no remote fetch); Next <Image> is unnecessary
        <img src={logo} alt="" aria-hidden="true" className="size-5 object-contain" />
      ) : (
        (children ?? (letter ? <span className={LETTER_CLASS[size]}>{letter}</span> : null))
      )}
    </Tag>
  );
}
