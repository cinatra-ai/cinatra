// The grammar of a test file path that the pinned-tests checker
// (scripts/audit/ci-pinned-tests-exist.mjs) reads as a workflow pin
// (cinatra#5528). Its own module so that a list of test files elsewhere can
// read its members with the same grammar.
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
