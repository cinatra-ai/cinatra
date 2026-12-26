/**
 * Extension accent palette: the seven categorical accents shared by
 * `<ExtensionCard>` and the persisted Avatar accent. Mirrored from the
 * cinatra-app's `src/lib/extension-accent.ts`; this is the sdk-ui-side copy
 * so consumers outside the cinatra-app (e.g. the Cinatra Marketplace public
 * app) can render extensions with the same accent semantics.
 *
 * The palette holds token references, not colour values. The theme pack of
 * the design package declares the colours, so a consumer must load the
 * token style sheet of the design package from the same release.
 * Keep this file in sync with the cinatra-app copy and with the DB CHECK
 * constraints on `public."user".accent_color` and
 * `cinatra.extension_accent_color`.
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
 * it matches the union, else `null`.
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
 * Derive a stable accent from a seed string (e.g. a package name) for
 * surfaces that have no persisted `accentColor` yet — the marketplace lists
 * not-yet-installed packages, so the §V "random accent at creation" is
 * approximated by a deterministic hash so a given package always draws the
 * same accent across renders/sessions.
 */
export function deriveExtensionAccent(seed: string): ExtensionAccent {
  const total = Array.from(seed).reduce(
    (sum, character) => sum + character.charCodeAt(0),
    0,
  );
  return EXTENSION_ACCENTS[total % EXTENSION_ACCENTS.length];
}
