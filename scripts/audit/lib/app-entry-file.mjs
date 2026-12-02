// The framework entry files under `src/app` that the product serves, read the same way by
// every border check (cinatra#5363). A route or page is product code whatever its folder is
// called, so a folder named `test` does not leave it out.
//
// Entry extensions are the framework default (`ts`, `tsx`, `js`, `jsx`): next.config.ts sets
// no `pageExtensions`, so a `page.mts` is a plain helper, not an entry. A `.test.` or `.spec.`
// file never has an entry name, so each check's own test filter leaves it out.

const ENTRY_NAME_RE =
  /^(?:page|route|layout|template|loading|error|global-error|not-found|default)\.(?:ts|tsx|js|jsx)$/;
const TEST_DOUBLE_DIRS = new Set(["__tests__", "__fixtures__", "__mocks__", "__stubs__"]);

/**
 * How a border check reads the repo-relative path `rel`:
 * - `"read"`: a framework entry file under `src/app`;
 * - `"left-out"`: an entry file name inside a test double folder;
 * - `null`: not an entry file under `src/app`; the check's own filters decide.
 */
export function appEntryReading(rel) {
  if (!rel.startsWith("src/app/")) return null;
  const parts = rel.split("/");
  if (!ENTRY_NAME_RE.test(parts[parts.length - 1])) return null;
  return parts.slice(0, -1).some((p) => TEST_DOUBLE_DIRS.has(p)) ? "left-out" : "read";
}
