// The ONE comparison of a recorded package integrity with the integrity a
// registry lists (cinatra#6400). Pure and dependency-free: the registry client,
// the host's listing rule and the install pipeline's trust check all go
// through it, so none of them can disagree about what "the same bytes" means.

/**
 * Pick the `sha512-<base64>` SRI token from a (possibly multi-hash, space-
 * separated) SRI string. sha512 is the model-B trust root, so the integrity
 * returned to the installer is always the sha512 token (never sha256). With
 * several sha512 tokens the first one is taken.
 */
export function pickSha512Sri(sri: string): string | undefined {
  for (const part of sri.trim().split(/\s+/)) {
    if (/^sha512-.+/.test(part)) return part;
  }
  return undefined;
}

/**
 * Whether the integrity a registry lists for a version is the integrity this
 * instance recorded for it. `recorded` must itself be one sha512 SRI token.
 * `presented` is what the registry lists: one SRI, or several space-separated
 * ones, of which the first sha512 token is the one that counts (the value the
 * install pipeline resolves). That token must equal the record exactly, byte
 * for byte: no case folding, no padding repair, no other algorithm.
 *
 * Fail-closed: a missing value, an empty string, a value with no sha512 token
 * and any difference at all answer false.
 */
export function sha512SriMatchesRecord(
  recorded: string | null | undefined,
  presented: string | null | undefined,
): boolean {
  if (typeof recorded !== "string" || typeof presented !== "string") return false;
  if (!/^sha512-\S+$/.test(recorded)) return false;
  const picked = pickSha512Sri(presented);
  return picked !== undefined && picked === recorded;
}
