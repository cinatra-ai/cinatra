// The stale-entry half of the tool-name border (cinatra#4531, cinatra#5058), read by
// src/lib/__tests__/extension-border-tool-names.test.ts. Three further border tests take their
// list of absent packs from pinnedExtensionsNotOnDisk below.
//
// The recorded list's "the crossing is gone" check is decided from the names the
// extensions register, so it can only be decided when every extension the pin files name
// is on disk. With a pinned extension missing (the presence-degraded build keeps only
// `cinatra.extensions`), a name that nobody declares proves nothing, so an entry is
// reported as gone only when its core file no longer holds the name as an exact string
// token. With every pinned extension on disk every stale entry is reported, as before.

import { existsSync } from "node:fs";
import { join } from "node:path";

/** The pinned extensions whose manifest is not on disk (`extensions/<scope>/<name>/package.json`). */
export function missingPinnedExtensions(pinnedNames, hasManifest) {
  const missing = [];
  for (const pkg of pinnedNames) {
    const m = /^@([^/]+)\/(.+)$/.exec(pkg);
    if (!m || !hasManifest(m[1], m[2])) missing.push(pkg);
  }
  return missing.sort();
}

/** The same, read from the tree at `repoRoot`. */
export function pinnedExtensionsNotOnDisk(repoRoot, pinnedNames) {
  return missingPinnedExtensions(pinnedNames, (scope, name) => existsSync(join(repoRoot, "extensions", scope, name, "package.json")));
}

/** The stale entries that can be decided. `readLiterals({file, text})` returns the string
 *  tokens `{ value, line }` of a core file (the border gate's `exactStringLiterals`). */
export function decidableStale(stale, files, missingPinned, readLiterals) {
  if (missingPinned.length === 0) return [...stale];
  const byFile = new Map(files.map((f) => [f.file, f]));
  return stale.filter((r) => {
    const f = byFile.get(r.file);
    return !f || !readLiterals(f).some((t) => t.value === r.name);
  });
}
