// The one grammar of a test file path (cinatra#5528), shared by the pinned-tests
// checker (scripts/audit/ci-pinned-tests-exist.mjs, which reads a workflow pin
// with it) and the required-only suite runner (scripts/ci/required-only-root-suite.mjs,
// which reads a member of its single-file list with it), so that every path the
// checker can read as a pin can also be listed.
//
// A QUOTED shell word reaches the runner literally, so it may carry `[`/`]` (a
// Next.js dynamic route, `[id]`), `(`/`)` (a route group) and `@` (a parallel
// route slot). An UNQUOTED word is read without `[ ] ( )`: `[id]` is a shell
// glob there and `(` is shell syntax.

const EXT = String.raw`\.test\.(?:tsx|ts|mjs|mts|js)`;

/** A pin token as the shell passes it quoted: the literal character set. */
export const QUOTED_TEST_PATH_RE = new RegExp(String.raw`^[\w@./()[\]-]+${EXT}$`);

/** A pin token as the shell passes it unquoted. */
export const BARE_TEST_PATH_RE = new RegExp(String.raw`^[\w@./-]+${EXT}$`);

/**
 * Is `path` a repository-relative test file path a list may name? It has the
 * quoted pin grammar above and is a plain relative path: not absolute, no
 * leading `-` (an argv that reads as a flag), no empty, `.` or `..` segment.
 * Control characters and spaces never match the character set.
 */
export function isRepoTestPath(path) {
  if (typeof path !== "string" || !QUOTED_TEST_PATH_RE.test(path)) return false;
  if (path.startsWith("/") || path.startsWith("-")) return false;
  return path.split("/").every((seg) => seg !== "" && seg !== "." && seg !== "..");
}
