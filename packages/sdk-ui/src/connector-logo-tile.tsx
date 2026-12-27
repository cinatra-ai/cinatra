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
 * visible in dark mode. The declared mark is a picture: it is drawn as the
 * connector gives it (the tile's text colour does not reach into an `<img>`),
 * contained at the 20px glyph size, and is decoration beside the connector's
 * name (`alt=""`, `aria-hidden`). The letter of a tile without a logo has its
 * own ink (`text-logo-tile-foreground`); the tile's navy ink (`text-brand-navy`)
 * is that of a mark a caller passes as `children`.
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
  return <ExtensionNameLetter name={name} tile={size} fallback={fallback} />;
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
