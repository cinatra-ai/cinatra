/** What `String.prototype.trim` takes off. PostgreSQL's `[[:space:]]` depends on the locale, so the characters are named. */
const ROLE_TRIM_CHARS =
  "\u0009\u000a\u000b\u000c\u000d\u0020\u00a0\u1680" +
  "\u2000\u2001\u2002\u2003\u2004\u2005\u2006\u2007\u2008\u2009\u200a" +
  "\u2028\u2029\u202f\u205f\u3000\ufeff";

const trimEscapes = Array.from(ROLE_TRIM_CHARS, (c) =>
  `\\u${c.charCodeAt(0).toString(16).padStart(4, "0")}`,
).join("");

/**
 * Reads a stored membership's comma-separated roles as `storedMembershipRoles` does: does it
 * hold one the product knows? SQL text, because it is asked inside the statement that writes.
 */
export const holdsMembershipRoleSql = (role: string): string =>
  `EXISTS (SELECT 1 FROM unnest(string_to_array(${role}, ',')) AS roles(word) ` +
  `WHERE btrim(word, E'${trimEscapes}') IN ('owner', 'admin', 'member'))`;
