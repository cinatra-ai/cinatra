/**
 * Test helper: what a person sees for an extension accent under a theme pack.
 *
 * The accent palette (`src/lib/extension-accent.ts`) holds token references
 * only, so the inline style of a card or an avatar reads `var(--…)`. A test
 * that checks the drawn colour therefore needs two readings: the element
 * names the tokens of its accent, and the pack gives those tokens a value.
 * This helper gives the second reading. It reads the pack through
 * `packValues`, which reads the token snapshot that
 * `node scripts/design/snapshot-tokens.mjs --check` keeps in step with
 * `packages/design/src/tokens.css`.
 */
import { ACCENT_PALETTE, type AccentTone, type ExtensionAccent } from "@/lib/extension-accent";
import { packValues, resolveTokenValue } from "@/lib/theme/theme-pack-values";

export const PACKS = ["retro", "neutral"] as const;
export const PACK_MODES = ["light", "dark"] as const;
export type Pack = (typeof PACKS)[number];
export type PackMode = (typeof PACK_MODES)[number];

/** `var(--name)` gives `--name`. Any other text is an error. */
export function tokenOf(reference: string): string {
  const match = reference.match(/^var\((--[a-z0-9-]+)\)$/);
  if (!match) throw new Error(`"${reference}" is not one token reference`);
  return match[1];
}

/** The literal value of one token reference under one pack and mode. */
export function seenValue(pack: Pack, mode: PackMode, reference: string): string {
  const value = resolveTokenValue(packValues(pack, mode), tokenOf(reference));
  if (value === null) throw new Error(`${reference} does not resolve under ${pack} ${mode}`);
  return value.toLowerCase();
}

/** The three literal values of one accent under one pack and mode. */
export function seenAccent(pack: Pack, mode: PackMode, accent: ExtensionAccent): AccentTone {
  const tone = ACCENT_PALETTE[accent];
  return {
    bg: seenValue(pack, mode, tone.bg),
    fg: seenValue(pack, mode, tone.fg),
    mark: seenValue(pack, mode, tone.mark),
  };
}
