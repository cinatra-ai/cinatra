// THE PACK'S OWN VALUES (cinatra#4730).
//
// The validator measures an override against the values the pack keeps for the
// tokens the operator did not change, and the admin screen shows the pack
// value beside each override. Both read the two baselines the design gates
// already keep in step with `packages/design/src/tokens.css`:
//
//   - scripts/design/baselines/token-names.json    the 241 pinned names
//   - scripts/design/baselines/tokens-snapshot.json the value of every token
//                                                    per scope (`pnpm design:tokens:check`)
//
// Reading the baselines keeps ONE token source (cinatra#4726): no second copy
// of a value is written here. Each pack is `:root` with the pack's block for
// the mode on top, as the cascade composes them on the root (cinatra#4728):
//
//   retro    light `:root` + the `.cinatra` scope, dark `:root` + `.dark`
//            (the retro blocks keep those two names in their selector lists);
//   neutral  light `:root` + NEUTRAL_LIGHT_SCOPE, dark `:root` + NEUTRAL_DARK_SCOPE.
//
// Two more sources hold values that no pack block carries: the status tint of
// the mode (tokens.css, the same in each pack) and the retro pack rule
// (retro.css). Their names are not pinned, so no operator can set them.
//
// The validator, the operator layer and the builder all read the pack the
// instance runs through `packValues(pack, mode)`.

import tokenNames from "../../../scripts/design/baselines/token-names.json";
import tokensSnapshot from "../../../scripts/design/baselines/tokens-snapshot.json";
import type { Mode } from "@cinatra-ai/sdk-ui/use-mode";
import type { ThemePack } from "./operator-theme";
import { isFontRoleToken } from "./operator-fonts";

type Scopes = Record<string, readonly string[]>;
type Rules = Record<string, Record<string, string>>;

const SCOPES = (tokenNames as { scopes: Scopes }).scopes;
const RULES = (tokensSnapshot as { rules: Rules }).rules;

/** The neutral pack's two blocks, by the selector each block lists first. */
export const NEUTRAL_LIGHT_SCOPE = ':root[data-theme="neutral"]:not([data-mode="dark"])';
export const NEUTRAL_DARK_SCOPE = ':root[data-theme="neutral"][data-mode="dark"]';

/** The status tint of each mode, by the selector its block lists first. */
const TINT_SCOPE: Record<Mode, string> = { light: ":where(:root)", dark: ":where(.dark)" };
/** The pack rule of the retro stylesheet. */
const RETRO_RULE_SCOPE = '[data-theme="retro"]';

/** The scopes whose names are raw tokens an operator may address. The neutral
 *  blocks declare only names these scopes already pin (the pin test holds it). */
const RAW_SCOPES = [":root", ".cinatra", ".dark"] as const;
/** The Tailwind binding scope: utility names, never set directly. */
const BINDING_SCOPE = "@theme inline";

/** Every pinned token name, over all scopes. */
export const PINNED_TOKEN_NAMES: ReadonlySet<string> = new Set(
  Object.values(SCOPES).flat(),
);

/** The raw token names (the `:root`, `.cinatra` and `.dark` scopes). */
export const RAW_TOKEN_NAMES: ReadonlySet<string> = new Set(
  RAW_SCOPES.flatMap((scope) => SCOPES[scope] ?? []),
);

/** The `@theme inline` binding names (`--color-*`, `--text-*`, ...). */
export const BINDING_TOKEN_NAMES: ReadonlySet<string> = new Set(SCOPES[BINDING_SCOPE] ?? []);

export type TokenKind =
  /** A colour: the palette, the grounds, the inks, the status colours. */
  | "colour"
  /** A corner radius. */
  | "radius"
  /** A box shadow (expert mode only). */
  | "shadow"
  /** A font role (`--font-sans`, `--font-display`, `--font-mono`): one of the bundled families (cinatra#6708). */
  | "font"
  /** The type scale: sizes, line heights, tracking. Never settable. */
  | "type"
  /** A Tailwind binding name. Never settable: set the raw token it binds. */
  | "binding"
  /** Not a pinned name. */
  | "unknown";

const RADIUS_TOKENS = new Set(["--radius", "--r-card", "--r-panel", "--r-control", "--r-chip"]);
const SHADOW_TOKENS = new Set([
  "--cinatra-shadow-soft",
  "--cinatra-shadow-strong",
  "--control-highlight",
]);
const TYPE_TOKEN_RE =
  /^--(page-title-|listing-title-|modal-title-|rating-average-|kicker-tracking|page-label-tracking|picker-prefix-tracking|badge-text-|badge-tracking|title-tracking-|font-|text-|leading-|tracking-)/;

export function tokenKind(name: string): TokenKind {
  // The three font roles are bindings in `@theme inline`; an operator sets
  // them from an allowlist, and the renderer writes the pack face they read.
  if (isFontRoleToken(name) && PINNED_TOKEN_NAMES.has(name)) return "font";
  if (BINDING_TOKEN_NAMES.has(name) && !RAW_TOKEN_NAMES.has(name)) return "binding";
  if (!RAW_TOKEN_NAMES.has(name)) return "unknown";
  if (RADIUS_TOKENS.has(name)) return "radius";
  if (SHADOW_TOKENS.has(name)) return "shadow";
  if (TYPE_TOKEN_RE.test(name)) return "type";
  return "colour";
}

/** The raw tokens of one kind, sorted. */
export function tokensOfKind(kind: TokenKind): string[] {
  return [...RAW_TOKEN_NAMES].filter((name) => tokenKind(name) === kind).sort();
}

const PACK_SCOPES: Record<ThemePack, Record<Mode, readonly string[]>> = {
  neutral: {
    light: [":root", NEUTRAL_LIGHT_SCOPE, TINT_SCOPE.light],
    dark: [":root", NEUTRAL_DARK_SCOPE, TINT_SCOPE.dark],
  },
  retro: {
    light: [":root", ".cinatra", TINT_SCOPE.light, RETRO_RULE_SCOPE],
    dark: [":root", ".dark", TINT_SCOPE.dark, RETRO_RULE_SCOPE],
  },
};

/**
 * The pack's declared values for one mode: later scopes win, as in the
 * cascade. Values are as written (`var(--surface)` stays a reference).
 */
export function packValues(pack: ThemePack, mode: Mode): Readonly<Record<string, string>> {
  const out: Record<string, string> = {};
  for (const scope of PACK_SCOPES[pack][mode]) {
    Object.assign(out, RULES[scope] ?? {});
  }
  return out;
}

const VAR_RE = /^var\(\s*(--[a-z0-9-]+)\s*(?:,\s*([^)]*))?\)$/i;

/**
 * Follow `var(--x)` references inside one value table until a literal is
 * reached. Returns `null` on a cycle or a dangling reference. A value that is
 * not a plain `var()` (a `color-mix()`, a shadow list) is returned as written.
 */
export function resolveTokenValue(
  values: Readonly<Record<string, string>>,
  token: string,
  depth = 0,
): string | null {
  const raw = values[token];
  if (raw === undefined) return null;
  const ref = raw.trim().match(VAR_RE);
  if (!ref) return raw.trim();
  if (depth > 12) return null;
  const resolved = resolveTokenValue(values, ref[1], depth + 1);
  if (resolved !== null) return resolved;
  return ref[2] !== undefined ? ref[2].trim() : null;
}
