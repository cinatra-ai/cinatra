// THE OPERATOR'S FONT CHOICE (cinatra#6708).
//
// An operator may set the family of each of the three font roles:
//
//   --font-sans     body text (in the default pack also the headings)
//   --font-display  headlines of the retro pack, the price on a marketplace card
//   --font-mono     code, IDs (in the retro pack also the table headers)
//
// The allowed families are ONLY the families the application already bundles
// and serves from its own origin (`src/app/layout.tsx`, `next/font/local`,
// with the files in `src/app/fonts/`). `packages/design/src/fonts.css` names
// each family behind one variable. So a choice never makes a request to a
// third-party font host, and no font file is uploaded. A role with no choice
// keeps the face of the pack ("pack default").
//
// The stored value is the variable of the family, for example
// `var(--font-inter)`. The role tokens are `@theme inline` bindings, so
// Tailwind writes their value into each utility; a value on the role token
// would not reach a `font-sans` class. The renderer therefore writes the
// choice on the pack face that the role reads (`--font-pack-sans`,
// `--font-pack-display`, `--font-pack-mono`). The fallback chain of the role
// stays as shipped.
//
// To change the allowlist, edit FONT_FAMILIES and FONT_ROLE_FAMILIES. A test
// (`operator-fonts.test.ts`) holds that every family is bundled in the layout
// and named in `fonts.css`.
//
// This module is plain TypeScript with no import, so the validator, the
// renderer and the admin screen share it.

/** The three font role tokens an operator may set. */
export const FONT_ROLE_TOKENS = ["--font-sans", "--font-display", "--font-mono"] as const;
export type FontRoleToken = (typeof FONT_ROLE_TOKENS)[number];

export type FontFamily = {
  /** A stable id for the admin screen. */
  id: string;
  /** The name shown to the operator. */
  label: string;
  /** The stored value: the variable `fonts.css` names the family behind. */
  value: string;
};

/** Every family the application bundles and self-hosts. */
export const FONT_FAMILIES: readonly FontFamily[] = [
  { id: "geist", label: "Geist", value: "var(--font-geist)" },
  { id: "inter", label: "Inter", value: "var(--font-inter)" },
  { id: "archivo", label: "Archivo", value: "var(--font-archivo)" },
  { id: "geist-mono", label: "Geist Mono", value: "var(--font-geist-mono)" },
  { id: "jetbrains-mono", label: "JetBrains Mono", value: "var(--font-jetbrains-mono)" },
];

/** The families each role may take, by id. A monospace face is offered for code only. */
export const FONT_ROLE_FAMILIES: Readonly<Record<FontRoleToken, readonly string[]>> = {
  "--font-sans": ["geist", "inter", "archivo"],
  "--font-display": ["geist", "inter", "archivo"],
  "--font-mono": ["geist-mono", "jetbrains-mono"],
};

/** The pack face each role reads (`packages/design/src/theme.css`). The renderer writes the choice here. */
export const FONT_ROLE_PACK_FACE: Readonly<Record<FontRoleToken, string>> = {
  "--font-sans": "--font-pack-sans",
  "--font-display": "--font-pack-display",
  "--font-mono": "--font-pack-mono",
};

/** The name of each role on the admin screen. */
export const FONT_ROLE_LABEL: Readonly<Record<FontRoleToken, string>> = {
  "--font-sans": "Text",
  "--font-display": "Display",
  "--font-mono": "Code",
};

export function isFontRoleToken(name: string): name is FontRoleToken {
  return (FONT_ROLE_TOKENS as readonly string[]).includes(name);
}

/** The families a role may take, in the order of FONT_FAMILIES. */
export function fontFamiliesFor(token: FontRoleToken): FontFamily[] {
  const allowed = FONT_ROLE_FAMILIES[token];
  return FONT_FAMILIES.filter((family) => allowed.includes(family.id));
}

/** The allowed family a stored value names for a role, or undefined. */
export function fontFamilyOf(token: string, value: string | undefined): FontFamily | undefined {
  if (!isFontRoleToken(token) || value === undefined) return undefined;
  return fontFamiliesFor(token).find((family) => family.value === value.trim());
}

/** Why a value is not an allowed family for the role, or null when it is. */
export function fontValueProblem(token: string, value: string): string | null {
  if (!isFontRoleToken(token)) return "this token is not a font role";
  if (fontFamilyOf(token, value)) return null;
  const names = fontFamiliesFor(token).map((family) => `${family.label} (${family.value})`);
  return `not a family this instance bundles for this role; choose one of: ${names.join(", ")}`;
}

/**
 * The declaration the renderer writes for one stored font choice: the pack
 * face and the family variable. Null when the value is not on the allowlist,
 * so a hand-edited row never writes a family.
 */
export function fontFaceDeclaration(token: string, value: string): readonly [property: string, value: string] | null {
  const family = fontFamilyOf(token, value);
  if (!family || !isFontRoleToken(token)) return null;
  return [FONT_ROLE_PACK_FACE[token], family.value];
}
