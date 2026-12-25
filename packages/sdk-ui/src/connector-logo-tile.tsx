import * as React from "react";
import { ConnectorLogoPicture } from "./connector-logo-picture";
import { ExtensionNameLetter } from "./extension-name-letter";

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
  // The /connectors card: 40px, the spec's tile.
  card: "flex h-10 w-10 items-center justify-center rounded-control border border-line bg-logo-tile text-brand-navy",
  // The setup provider card: 32px, beside the provider's name.
  step: "flex size-8 shrink-0 items-center justify-center rounded-md border border-line bg-logo-tile text-brand-navy",
} as const;

// The letter of a tile without a logo (spec app-extensions §I): the display
// face, italic, 800, at 26/56 of the tile, the ratio of the spec's avatar tile.
const LETTER_CLASS = {
  card: "font-display text-[19px] font-extrabold italic leading-none",
  step: "font-display text-[15px] font-extrabold italic leading-none",
} as const;

/** The letter as a connector tile draws it; also the bracketed mark of a paired tile. */
export function ConnectorLogoLetter({
  name,
  size = "card",
  fallback,
}: {
  name: string;
  size?: keyof typeof TILE_CLASS;
  fallback?: React.ReactNode;
}) {
  return <ExtensionNameLetter name={name} className={LETTER_CLASS[size]} slot="connector-logo-letter" fallback={fallback} />;
}

export interface ConnectorLogoTileProps extends Omit<React.HTMLAttributes<HTMLElement>, "className"> {
  /** The declared logo (the sanitised inline data URI the manifest holds). */
  logo?: string | null;
  size?: keyof typeof TILE_CLASS;
  /** The root element: `span` inside phrasing content (a button), else `div`. */
  as?: "div" | "span";
  /** Drawn in place of the letter when there is no usable logo. */
  children?: React.ReactNode;
  /** With no usable logo and no `children`, the tile shows the first letter of this name. */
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
  return (
    <Tag data-slot="connector-logo-tile" className={TILE_CLASS[size]} {...rest}>
      <ConnectorLogoPicture
        src={logo}
        fallback={children ?? <ConnectorLogoLetter name={name ?? ""} size={size} />}
      />
    </Tag>
  );
}
