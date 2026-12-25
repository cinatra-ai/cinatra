import * as React from "react";
import Link from "next/link";
import { Button } from "@/components/ui/button";
// cn: intentionally the EXTENDED tailwind-merge from sdk-ui, not "@/lib/utils".
// The default app cn strips the custom design-token size utilities
// (`text-page-title-*` / `text-listing-title` / `text-badge-*`) whenever a
// text-COLOR class follows in the same merge (tailwind-merge classifies
// unknown `text-*` classes as colors). The app-wide cn fix requires the
// vendored-primitive refresh cascade (src/lib/utils.ts is a registry source
// vendored into extension repos), tracked with the arbitrary-value lint gate.
import { cn } from "@cinatra-ai/sdk-ui/lib/utils";
import { ExtensionCardIconImage } from "@/components/extension-card-icon-image";
import {
  ACCENT_PALETTE,
  type ExtensionAccent,
} from "@/lib/extension-accent";

/**
 * ExtensionCard — the canonical presentation for an extension instance.
 *
 * One card. Emblem (left) — a fixed type icon or vendor brand logo,
 * wrapped in a white pill so brand colour reads against any ground.
 * Indicator (right) — a live state pill (Connected, Scheduled, Updating…).
 * Background colour — drawn at random from the palette accents at
 * creation time. Persist `accentColor` on the row in DB; do not pick
 * fresh on each render.
 *
 * Two render modes:
 *   - Button mode (default): the whole card is a clickable <button>.
 *     Used for running-agent / installed-extension lists where callers
 *     depend on stable button markup.
 *   - Shell mode (when `footer`/`description` provided OR `interactive=false`):
 *     renders a <div> with the accent chip on top and a presentation body
 *     (description, meta, footer) beneath it. Used by the marketplace, where
 *     each tile carries badges + an Install/Update/Restore CTA <form> that
 *     cannot legally nest inside a <button>.
 *
 * Palette source-of-truth lives in `@/lib/extension-accent`. Avatar reads the
 * same `ACCENT_PALETTE` so the two components cannot diverge on hex values.
 *
 * Usage:
 *   <ExtensionCard
 *     name="Email Outreach Agent"
 *     accentColor="plum"
 *     emblem={<BotIcon />}
 *     indicator={{ label: "Daily 9am", dotColour: "var(--success)" }}
 *   />
 */

export type { ExtensionAccent };

export type ExtensionIndicator = {
  label: string;
  dotColour?: string;     // CSS colour string; defaults to success green
  spinning?: boolean;     // small spinner instead of a dot (e.g. "Updating")
};

export type ExtensionCardProps = {
  name: string;
  accentColor: ExtensionAccent;
  emblem: React.ReactNode;
  indicator?: ExtensionIndicator;
  onClick?: () => void;
  className?: string;
  /** Shell-mode body slots — presence triggers the <div> shell. */
  description?: React.ReactNode;
  meta?: React.ReactNode;
  footer?: React.ReactNode;
  /** Replaces the indicator in the chip top-right (e.g. kind + visibility badges). */
  badges?: React.ReactNode;
  /**
   * `"listing"`-variant byline slot (design spec 0.5.0 §I): the `{Kind} by
   * {Vendor}` line rendered beneath the name inside the coloured banner. Ignored
   * by the `"chip"` variant. See `ExtensionCardListingBanner`'s `byline`.
   */
  byline?: React.ReactNode;
  /** Force render mode. Defaults to true (button) unless body slots are present. */
  interactive?: boolean;
  /**
   * Banner variant for the SHELL-mode header (no effect in button mode):
   *   - `"chip"` (default) — the §V running-agent chip: emblem-left, indicator/
   *     badges top-right, name BELOW the emblem. Used by the agent-run grid and
   *     every other shell-mode list.
   *   - `"listing"` — the §IV marketplace listing banner: a 46×46 SQUARE icon
   *     tile + the name INSIDE the banner (Archivo italic-800, line-clamp 3),
   *     with the icon resolving `iconUrl` → `emblem`. The marketplace storefront
   *     opts in explicitly so no other shell caller is restyled.
   */
  variant?: "chip" | "listing";
  /**
   * Hosted square-icon URL for the `"listing"` variant (marketplace spec §IV).
   * When present the banner renders this image in the 46×46 tile; absent → the
   * `emblem` (the caller resolves icon → vendor-logo → kind-emblem before
   * passing `iconUrl`/`emblem`). Ignored by the `"chip"` variant.
   */
  iconUrl?: string | null;
};

export function ExtensionCard({
  name,
  accentColor,
  emblem,
  indicator,
  onClick,
  className,
  description,
  meta,
  footer,
  badges,
  byline,
  interactive,
  variant = "chip",
  iconUrl,
}: ExtensionCardProps) {
  // Shell mode whenever the card carries body content (CTA forms can't nest in
  // a <button>) or the caller explicitly opts out of the clickable button.
  const isShell =
    interactive === false ||
    description !== undefined ||
    meta !== undefined ||
    footer !== undefined;

  if (!isShell) {
    return (
      <Button
        type="button"
        variant="ghost"
        onClick={onClick}
        data-slot="extension-card"
        data-accent={accentColor}
        // `aria-label` is explicit so axe-core picks up the accessible name
        // even when the visible name uses `font-display` italic-800, which
        // some scrapers treat as decorative.
        aria-label={name}
        className={cn(
          // Reset the Button base/ghost chrome so this stays the full-bleed
          // card it was as a raw <button>: block layout (not inline-flex
          // centred), auto height, no inner padding/font/whitespace clamp,
          // and no ghost hover background (the card owns its own hover lift).
          // rounded-[var(--radius-card)] (not the rounded-card token) so
          // tailwind-merge recognizes the radius group and deterministically
          // drops the Button base's rounded-lg — same computed radius as
          // rounded-card, but order-independent.
          // The card draws the Card primitive of the default theme: the card
          // radius, a 1px ring at foreground 5% in place of the border and
          // shadow-sm; on hover the same ground and a deeper shadow
          // (shadow-md), no lift. The retro pack rule (retro.css) sets the
          // retro values through the --extension-card-* variables: the 1px
          // border-line, no ring, no shadow, the 1px lift and shadow-strong
          // on hover.
          "block h-auto p-0 text-sm font-normal whitespace-normal hover:bg-transparent hover:text-inherit",
          "group/extension relative w-full overflow-hidden rounded-[var(--radius-card)] border-[length:var(--extension-card-border-width,0px)] border-line bg-surface-strong text-left ring-[length:var(--extension-card-ring-width,1px)] ring-foreground/5 shadow-[var(--extension-card-shadow,var(--shadow-sm))] transition-all hover:-translate-y-[var(--extension-card-hover-lift,0px)] hover:shadow-[var(--extension-card-hover-shadow,var(--shadow-md))] focus-visible:ring-3 focus-visible:ring-ring/40 outline-none",
          className,
        )}
      >
        <ExtensionCardChip
          name={name}
          accentColor={accentColor}
          emblem={emblem}
          indicator={indicator}
        />
      </Button>
    );
  }

  return (
    <div
      data-slot="extension-card"
      data-accent={accentColor}
      className={cn(
        "flex h-full flex-col overflow-hidden rounded-card border-[length:var(--extension-card-border-width,0px)] border-line bg-surface ring-[length:var(--extension-card-ring-width,1px)] ring-foreground/5 shadow-[var(--extension-card-shadow,var(--shadow-sm))]",
        className,
      )}
    >
      {variant === "listing" ? (
        <ExtensionCardListingBanner
          name={name}
          accentColor={accentColor}
          emblem={emblem}
          iconUrl={iconUrl}
          byline={byline}
          badges={badges}
        />
      ) : (
        <ExtensionCardChip
          name={name}
          accentColor={accentColor}
          emblem={emblem}
          indicator={indicator}
          badges={badges}
        />
      )}
      <div className="flex flex-1 flex-col gap-3 bg-surface px-[var(--extension-body-pad-x,14px)] py-[var(--extension-body-pad-y,12px)]">
        {description && (
          <p className="text-sm leading-relaxed text-muted-foreground">
            {description}
          </p>
        )}
        {meta && <div className="text-xs text-muted-foreground">{meta}</div>}
        {footer && <div className="mt-auto">{footer}</div>}
      </div>
    </div>
  );
}

function ExtensionCardChip({
  name,
  accentColor,
  emblem,
  indicator,
  badges,
}: {
  name: string;
  accentColor: ExtensionAccent;
  emblem: React.ReactNode;
  indicator?: ExtensionIndicator;
  badges?: React.ReactNode;
}) {
  const { bg, fg, mark } = ACCENT_PALETTE[accentColor];
  return (
    <div
      className="flex min-h-[150px] flex-col justify-between gap-3 p-[18px]"
      style={{ background: bg, color: fg }}
    >
      <div className="flex items-start justify-between gap-3">
        {/* Emblem badge — white pill, fixed 42px circle */}
        <span
          className="inline-grid h-[42px] w-[42px] shrink-0 place-items-center rounded-full bg-surface-strong shadow-sm"
          style={{ color: mark }}
        >
          {emblem}
        </span>
        {badges ? (
          <div className="flex flex-wrap items-center justify-end gap-1.5">
            {badges}
          </div>
        ) : indicator ? (
          <Indicator
            label={indicator.label}
            dotColour={indicator.dotColour ?? "var(--success)"}
            spinning={indicator.spinning}
          />
        ) : null}
      </div>
      <div className="font-display text-page-title-sm font-extrabold italic leading-tight tracking-tight">
        {name}
      </div>
    </div>
  );
}

/**
 * Marketplace listing-card banner (design spec 0.5.0 §I). The coloured banner
 * area (category colour, min-h 88px) lays the 46×46 SQUARE icon tile beside a
 * name + byline column — the human-readable name (Archivo italic-800, 18px,
 * line-clamp 2) with the `{Kind} by {Vendor}` `byline` slot directly beneath it
 * (0.5.0 moved the byline off the body/middle panel into this coloured ground,
 * recoloured to match the name). Both live INSIDE the banner, not beneath the
 * emblem (that is the running-agent chip). The icon tile resolves a fallback chain: a hosted
 * square icon URL → else the kind/vendor `emblem` (the caller resolves
 * icon → vendor-logo → kind-emblem before passing `iconUrl`/`emblem`). The
 * tile never goes blank even when the resolved URL is present but the image
 * fails to LOAD (a dead/expired asset) — `ExtensionCardIconImage` degrades to
 * the `emblem` on a load error, so the kind-emblem tail of the chain is
 * always reachable (cinatra#1003).
 *
 * `badges` (kind + commerce) overlay the top-right corner so the icon+name row
 * stays the §IV layout; the name reserves right padding when badges are present
 * so a long (line-clamped) name never renders underneath them. The visible name
 * uses `font-display` italic-800; the shell-mode card is a plain `<div>` so the
 * visible name stays in the accessibility tree (the button-mode card carries an
 * explicit `aria-label`).
 *
 * EXPORTED (cinatra#948): the Installed-extensions card reuses this exact mark
 * as its LEFT PANEL (the design system's installed-extensions card reuses the
 * ListingCard mark at listing-card width) — `className` lets that caller
 * constrain width/height without duplicating the mark's markup.
 */
export function ExtensionCardListingBanner({
  name,
  accentColor,
  emblem,
  iconUrl,
  iconRender,
  byline,
  badges,
  nameTrailingReserve,
  className,
  muted = false,
  detailHref,
  onActivate,
  activateLabel,
  inert = false,
}: {
  name: string;
  accentColor: ExtensionAccent;
  emblem: React.ReactNode;
  iconUrl?: string | null;
  /**
   * Fully-resolved icon-tile content (cinatra#1325). When provided it renders
   * inside the 46×46 tile INSTEAD of the `iconUrl ? <img> : emblem` block — the
   * caller owns the whole fallback chain (the marketplace card threads its
   * `manifest.logo → client-icon-map → catalog → vendor → kind-emblem` resolver
   * through here via `<MarketplaceCardIcon>`). Every other caller omits it and
   * keeps the single-`iconUrl` path, byte-identical.
   */
  iconRender?: React.ReactNode;
  /**
   * The `{Kind} by {Vendor}` byline (current ratified card spec §I/§III/§IV): renders
   * directly BENEATH the name, inside the coloured banner. The caller supplies
   * the slot content already shaped for its surface (§I carries the vendor
   * link; §III/§IV a plain vendor span). Text colour INHERITS the banner
   * ground — `currentColor` (white `fg`) on an active card, muted-grey on
   * the `muted` (archived) variant — so the byline recolours to match the name
   * automatically; callers must not hard-code a text colour on the slot.
   */
  byline?: React.ReactNode;
  badges?: React.ReactNode;
  /**
   * Trailing space, in px, reserved on the name + byline column for a control
   * the CALLER overlays on the band's top-right corner (cinatra#2737: the §I.1
   * install face's close X). The `badges` slot reserves its own room through
   * `pr-20` on the name; an overlaid control is not a badge — it is not in the
   * banner's flow at all — so the caller states the footprint it occupies and
   * the column keeps the title's box out of it. Omitted by every other caller,
   * whose banner stays byte-identical.
   */
  nameTrailingReserve?: number;
  className?: string;
  /**
   * Archived / fully-greyed variant (design system SVI, cinatra#957): the
   * accent category ground desaturates to the light-grey `muted` token and
   * the mark renders muted-foreground — an archived extension must read as
   * inactive at a glance. Active cards keep their category colour.
   */
  muted?: boolean;
  /**
   * cinatra#1121 — /agents accent-panel detail affordance. When set, the panel
   * root renders as an `<a href={detailHref}>` (a pointer-cursor click target
   * with a subtle hover wash + focus-visible ring). `href` is the no-JS
   * full-page-detail fallback; `onActivate` (when provided) intercepts the click
   * to open the §V detail modal IN PLACE. Only the /agents All-Agents card
   * passes this — the marketplace listing card and the §VI installed-extensions
   * card omit it and the panel stays a presentational `<div>`, byte-identical.
   */
  detailHref?: string;
  onActivate?: () => void;
  /** Accessible name for the accent link, e.g. `View details for {name}`. */
  activateLabel?: string;
  /**
   * No detail target (external A2A / unscoped agents): render the panel inert
   * but drop the default text (I-beam) cursor the coloured `<div>` would show.
   * Only the /agents card passes this; every other caller leaves the panel
   * untouched.
   */
  inert?: boolean;
}) {
  const { bg, fg, mark } = ACCENT_PALETTE[accentColor];
  const interactive = detailHref != null;
  const commonClassName = cn(
    // min-h 88px (design spec 0.5.0 §I: 96→88 now the byline shares the banner).
    "relative flex min-h-[88px] items-center gap-3 p-[14px]",
    muted && "bg-muted text-muted-foreground",
    // Interactive accent (cinatra#1121): pointer cursor, a focus-visible ring
    // painted INSIDE the panel (the card clips overflow, so an outset ring would
    // be cropped), and a `group` so the hover wash below can react.
    interactive &&
      "group/accent cursor-pointer outline-none focus-visible:ring-3 focus-visible:ring-ring/50 focus-visible:ring-inset",
    inert && !interactive && "cursor-default",
    className,
  );
  const style = muted ? undefined : { background: bg, color: fg };
  const inner = (
    <>
      {/* Hover wash for the interactive accent (app-extensions §IV.3):
          `brand-navy` is the retro light ink held in both palettes (cinatra#5613), so the
          same five-percent navy preserves name contrast on both grounds. `pointer-events-none` so clicks pass to
          the anchor; the content below is `relative` so it paints above it. */}
      {interactive && (
        <span
          aria-hidden
          data-slot="extension-card-accent-hover"
          className="pointer-events-none absolute inset-0 bg-brand-navy/5 opacity-0 transition-opacity duration-150 group-hover/accent:opacity-100"
        />
      )}
      {/* Square icon tile — 46×46, 11px radius, white ground, soft shadow,
          icon colour matching the banner (spec §IV). A hosted icon image
          renders cover-fit inside the tile (degrading to the kind/vendor
          emblem on a load failure, never a blank square — cinatra#1003);
          absent a URL, the emblem renders directly. */}
      {/* Muted variant: the tile keeps its white ground but the emblem inks
          muted-foreground instead of the accent (SVI "logo tile muted"). */}
      <span
        data-slot="extension-card-icon"
        className={cn(
          "grid h-[46px] w-[46px] shrink-0 place-items-center overflow-hidden rounded-[var(--extension-tile-radius,var(--radius-xl))] bg-surface-strong shadow-sm",
          // `relative` only when the hover wash exists, so it paints behind the
          // tile — non-interactive callers stay byte-identical (no extra class).
          interactive && "relative",
          muted && "text-muted-foreground",
        )}
        style={muted ? undefined : { color: mark }}
      >
        {iconRender != null ? (
          // Caller-owned full icon chain (cinatra#1325: the marketplace card's
          // manifest.logo → client-icon-map → catalog → vendor → kind-emblem
          // resolver). The tile styling is unchanged; only the resolution moves
          // to the caller.
          iconRender
        ) : iconUrl ? (
          // An arbitrary remote marketplace asset host; not a build-time-known
          // image, so the Next <Image> loader/allowlist does not apply. The URL
          // is a sanitized hosted asset (the marketplace rasterizes; never a raw
          // SVG blob). `key={iconUrl}` resets the client component's load-error
          // state when the resolved URL changes (cinatra#1003).
          <ExtensionCardIconImage key={iconUrl} src={iconUrl} emblem={emblem} />
        ) : (
          // No logo (the extensions drawing, rule of the card without a
          // logo): the tile shows the capital first letter of the name in the
          // avatar type (upright sans, 600, 20px on the 46px tile) and the
          // colour the glyph takes. The retro pack rule hides the letter and
          // keeps the kind emblem (--extension-tile-letter: none,
          // --extension-tile-emblem: contents).
          <>
            <span
              aria-hidden="true"
              data-slot="extension-card-letter"
              className="[display:var(--extension-tile-letter,block)] font-sans [font-style:normal] font-semibold text-[20px] leading-none"
            >
              {name.trim().charAt(0).toLocaleUpperCase()}
            </span>
            <span className="[display:var(--extension-tile-emblem,none)]">{emblem}</span>
          </>
        )}
      </span>
      {/* Name + byline column (design spec 0.5.0 §I): 5px apart, both inside the
          coloured banner. `relative` (interactive case) lifts the whole column
          above the hover wash. The byline slot inherits the banner ground colour
          (white / muted) so it recolours to match the name. */}
      <div
        className={cn(
          "flex min-w-0 flex-col gap-[5px]",
          interactive && "relative",
        )}
        // The reserve rides the COLUMN, not the name itself: the name carries
        // `italic-overhang-safe`, whose negative margin hands its own padding
        // back to the layout, so a reserve added there would be given straight
        // back and the title would keep its collision.
        style={
          nameTrailingReserve != null
            ? { paddingInlineEnd: `${nameTrailingReserve}px` }
            : undefined
        }
      >
        <div
          data-slot="extension-card-name"
          className={cn(
            // Name clamps at 2 lines (0.5.0 §I: was 3) — the byline now takes
            // the third line's room beneath it.
            "line-clamp-2 min-w-0 font-display text-listing-title [font-weight:var(--extension-name-weight,var(--font-weight-medium))] [font-style:var(--extension-name-style,normal)]",
            // Reserve room for the top-right badge overlay so a long, line-clamped
            // name never runs underneath the badges. Without badges, the italic
            // overhang safe-area (cinatra#2409) keeps the final right-leaning
            // glyph clear of `line-clamp`'s overflow clip; the badge reservation
            // is a superset of that safe-area, so exactly one of the two applies.
            badges ? "pr-20" : "italic-overhang-safe",
          )}
          // Native always-on hover title (cinatra#2363): a `line-clamp-2`
          // name still exposes its full text on hover, matching the vendor
          // byline's truncation-hover contract.
          title={name}
        >
          {name}
        </div>
        {byline}
      </div>
      {badges && (
        <div className="absolute right-[14px] top-[14px] flex flex-wrap items-center justify-end gap-1.5">
          {badges}
        </div>
      )}
    </>
  );

  // Interactive accent → a real Next <Link> anchor: natively keyboard-focusable
  // and Enter-activatable, and its `href` is the no-JS full-page-detail fallback
  // (JS intercepts the click to open the §V modal in place — the same pattern as
  // the modal's own "More details" link trigger). No interactive descendants
  // live inside the panel, so this nests no controls illegally.
  if (interactive) {
    return (
      <Link
        href={detailHref}
        data-slot="extension-card-banner"
        data-accent-detail=""
        data-muted={muted ? "" : undefined}
        aria-label={activateLabel}
        aria-haspopup="dialog"
        className={commonClassName}
        style={style}
        onClick={
          onActivate
            ? (event) => {
                event.preventDefault();
                onActivate();
              }
            : undefined
        }
      >
        {inner}
      </Link>
    );
  }

  return (
    <div
      data-slot="extension-card-banner"
      data-muted={muted ? "" : undefined}
      className={commonClassName}
      style={style}
    >
      {inner}
    </div>
  );
}

function Indicator({
  label,
  dotColour,
  spinning,
}: { label: string; dotColour: string; spinning?: boolean }) {
  return (
    <span className="inline-flex shrink-0 items-center gap-1.5 rounded-full bg-surface-strong px-2.5 py-0.5 text-badge-2xs font-bold uppercase text-foreground shadow-sm">
      {spinning ? (
        <svg
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          strokeWidth="2.2"
          strokeLinecap="round"
          strokeLinejoin="round"
          className="h-2.5 w-2.5 animate-spin"
          style={{ color: dotColour }}
        >
          <path d="M21 12a9 9 0 1 1-6.219-8.56" />
        </svg>
      ) : (
        <span
          className="h-1.5 w-1.5 rounded-full"
          style={{ background: dotColour }}
        />
      )}
      {label}
    </span>
  );
}
