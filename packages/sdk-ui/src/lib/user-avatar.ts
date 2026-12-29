/**
 * User avatar helper: the accent ground and the initials of a person's avatar
 * fallback (cinatra#4292).
 *
 * The drawing (specs/app-components.html, Avatar): "User avatars carry the
 * user's initials in Archivo italic 800 on a random categorical accent (never
 * indigo or navy)". The accent comes from the categorical palette in
 * `./extension-accent`, which holds neither indigo nor navy. A valid persisted
 * accent (`user.accent_color`) wins; otherwise the accent is derived from the
 * first present of the user id, the e-mail and the name (else the empty
 * string), so one person draws the same accent on every render of a surface
 * that passes the same fields.
 *
 * The app-side `src/lib/user-avatar.ts` re-exports this module so that app
 * code can import it. In the app, the owner lists
 * (`src/components/resource-ownership-panel.tsx`,
 * `src/components/permissions-form-draft.tsx`) and the permissions page's
 * member list (`src/app/configuration/permissions/page.tsx`) use it; the app's
 * other avatars do not yet. The other users are
 * `packages/sdk-ui/src/permissions-panel.tsx`,
 * `packages/sdk-ui/src/prompt-field.tsx` and
 * `packages/chat/src/chat-messages-view.tsx`.
 */

import {
  ACCENT_PALETTE,
  asExtensionAccent,
  deriveExtensionAccent,
  type ExtensionAccent,
} from "./extension-accent";

export type UserAvatarSource = {
  /** The stable user id. It seeds the accent first when no valid accent is stored. */
  id?: string | null;
  /** The persisted accent (`user.accent_color`); ignored when not a palette name. */
  accentColor?: string | null;
  name?: string | null;
  email?: string | null;
};

/** The accent ground of a user's avatar: the valid persisted accent, else one derived from `id || email || name || ""`. */
export function userAvatarAccent(user: UserAvatarSource): ExtensionAccent {
  return (
    asExtensionAccent(user.accentColor) ??
    deriveExtensionAccent(user.id || user.email || user.name || "")
  );
}

/** A word's first Unicode letter (\p{L}), upper-cased to one character; "" when it has none. */
function firstLetterOf(word: string): string {
  const letter = /\p{L}/u.exec(word)?.[0] ?? "";
  return Array.from(letter.toUpperCase())[0] ?? "";
}

/**
 * The first letter of the first and of the last word that hold a letter (one
 * letter for one such word). Words without a letter ("-", U+200B, digits,
 * punctuation) are skipped, so the result holds only letters or is "".
 */
function initialsOf(words: string[]): string {
  const letters = words.map(firstLetterOf).filter(Boolean);
  if (letters.length === 0) return "";
  return letters.length > 1 ? letters[0] + letters[letters.length - 1] : letters[0];
}

/**
 * A user's initials, taken only from letters: from the name, then from the
 * e-mail's local part (split at ".", "_", "-" and "+"). Returns `fallback`
 * when neither gives a letter, so an avatar never draws a blank or a
 * non-letter initial.
 */
export function userInitials(user: UserAvatarSource, fallback = "?"): string {
  const fromName = initialsOf((user.name ?? "").split(/\s+/));
  if (fromName) return fromName;
  const local = (user.email ?? "").trim().split("@")[0] ?? "";
  const fromEmail = initialsOf(local.split(/[._+-]+/));
  return fromEmail || fallback;
}

/**
 * The props that paint an avatar fallback in an accent: the ground and the
 * text colour of the palette, and the name of the accent. The app's avatar is
 * the stock shadcn file (cinatra#5902) and has no accent prop, so a call site
 * spreads these props on `AvatarFallback`. No accent gives no props: the
 * fallback keeps its muted ground.
 */
export function avatarAccentProps(accent: ExtensionAccent | null | undefined): {
  "data-accent"?: ExtensionAccent;
  style?: { background: string; color: string };
} {
  if (!accent) return {};
  return {
    "data-accent": accent,
    style: { background: ACCENT_PALETTE[accent].bg, color: ACCENT_PALETTE[accent].fg },
  };
}

/**
 * The class of an `AvatarFallback` that holds a logo in place of initials
 * (Cinatra, an AI provider, a sign-in provider): the logo takes two thirds of
 * the circle, in each size of the avatar (16px in 24, 21px in 32, 27px in 40;
 * cinatra#7940), and it is drawn in the text colour of the page, not in the muted
 * colour of the initials. A logo with colours of its own keeps them.
 *
 * It stands on the fallback and not on the logo. The fallback has the size of
 * the avatar, so the share follows that size, and the class wins over a size
 * that the logo brings itself. So a call site gives the logo no size. The class
 * does not change initials: the avatar file gives them their size, 14/32 of the
 * circle (10.5px in 24, 14px in 32, 17.5px in 40).
 * `src/components/__tests__/avatar-logo.test.tsx` checks this class, and that
 * the chat and the account page use it.
 */
export const AVATAR_LOGO_CLASS = "[&>svg]:size-2/3 [&>svg]:text-foreground";
