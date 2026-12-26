/**
 * Single source of truth for the seven extension accents used by
 * `<ExtensionCard>` and the persisted Avatar accent: burgundy / red /
 * green / rust / olive / plum / clay, the categorical accent set of the
 * design source (cinatra#988 item 7 reconciliation).
 *
 * The palette holds token references, not colour values: the theme pack of
 * the design package declares the colours (cinatra#5613). The retro pack
 * declares the seven categorical colours. The default pack declares the
 * stock grey pair for all seven.
 *
 * Avatar and ExtensionCard share this module so their accent palettes
 * cannot drift apart. The accent names are also the source for the
 * `CHECK` constraint on the DB columns (`public."user".accent_color` and
 * `cinatra.extension_accent_color`).
 *
 * Adding or removing an accent requires updating `ACCENT_PALETTE`, the
 * tokens of each pack and the DB CHECK constraint via a new migration (see
 * `migrations/core/core__0016_accent-palette-spec-categorical.mjs` for
 * the reconciliation migration + persisted-value remap).
 *
 * BrandMark and ExtensionCard consume this lower-level palette.
 */

export const EXTENSION_ACCENTS = [
  "red",
  "burgundy",
  "green",
  "rust",
  "olive",
  "plum",
  "clay",
] as const;

export type ExtensionAccent = (typeof EXTENSION_ACCENTS)[number];

export type AccentTone = {
  /** The accent ground: a reference to the theme token of the accent. */
  bg: string;
  /** The ink on the accent ground: a reference to its theme token. */
  fg: string;
  /**
   * The accent as an ink on a plain surface, for example the emblem on its
   * white tile: a reference to its theme token.
   */
  mark: string;
};

/**
 * The palette holds no colour value. Each entry names three theme tokens of
 * the design package: `--extension-accent-<name>` (the ground),
 * `--extension-accent-<name>-foreground` (the ink on the ground) and
 * `--extension-accent-<name>-mark` (the accent as an ink on a plain surface).
 * Each theme pack declares the 21 tokens, so a theme decides the colours:
 * the retro pack declares the seven categorical colours of the design
 * source, and the default pack declares the stock grey pair for all seven
 * (cinatra#5613). Do not add an accent by hand: extend the
 * `EXTENSION_ACCENTS` tuple, declare its three tokens in each pack, AND
 * update the DB CHECK constraint with a new migration.
 */
function tone(accent: ExtensionAccent): AccentTone {
  return {
    bg: `var(--extension-accent-${accent})`,
    fg: `var(--extension-accent-${accent}-foreground)`,
    mark: `var(--extension-accent-${accent}-mark)`,
  };
}

export const ACCENT_PALETTE: Record<ExtensionAccent, AccentTone> = {
  red: tone("red"),
  burgundy: tone("burgundy"),
  green: tone("green"),
  rust: tone("rust"),
  olive: tone("olive"),
  plum: tone("plum"),
  clay: tone("clay"),
};

/**
 * Type-narrowing helper: returns `value` typed as `ExtensionAccent` when
 * it matches the union, else `null`. Use this when reading the raw text
 * value out of the DB (the column is `text` with a CHECK constraint —
 * defence-in-depth in case someone hand-edits the column).
 */
export function asExtensionAccent(
  value: string | null | undefined,
): ExtensionAccent | null {
  if (!value) return null;
  if ((EXTENSION_ACCENTS as readonly string[]).includes(value)) {
    return value as ExtensionAccent;
  }
  return null;
}

/**
 * Derive a STABLE accent from a seed string (e.g. a package name) for
 * surfaces that have no persisted `accentColor` yet — the marketplace
 * lists not-yet-installed packages, so §V's "random accent at creation"
 * is approximated by a deterministic hash so a given package always draws
 * the same accent across renders/sessions.
 */
export function deriveExtensionAccent(seed: string): ExtensionAccent {
  const total = Array.from(seed).reduce(
    (sum, character) => sum + character.charCodeAt(0),
    0,
  );
  return EXTENSION_ACCENTS[total % EXTENSION_ACCENTS.length];
}
