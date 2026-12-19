// core__0146 — the stored extension source kind `github` becomes the host-neutral
// kind `git`, which carries its host (cinatra#5070). The repository's one store of
// a source is `installed_extension.source` (jsonb); its `type` is the kind.
//
// WHY. A source kind that names one hosting site made core name that site. The
// kind is now `git` and the host is a field of the row (`host`, a bare host name),
// filled from what the reader of the link parsed, never defaulted in a core type.
//
// WHAT CHANGES. Every row whose `source.type` is `github` is rewritten to
// `source.type = 'git'` and gets `source.host = 'github.com'`: that is the one host
// the kind could ever stand for, so this migration is the one place that writes it
// as a literal. Every other field of the source (repo, ref, resolvedSha, path,
// contentDigest, activeDigest, integrity, contentHash) is kept as it was. Rows of
// the other kinds are not touched. After this runs no reader accepts `github`:
// the validators refuse it with a message naming this migration, so there is no
// second reader to keep.
//
// IDEMPOTENT. The statement selects only rows still of the old kind, so a re-run
// changes nothing.
//
// TRANSACTION. One UPDATE in node-pg-migrate's default single transaction.
// Unqualified name resolves to the app schema on the runner's search_path.
//
// DOWN. Reversible for the rows this migration wrote: a `git` row whose host is
// `github.com` goes back to `github` and loses `host`. A `git` row with any other
// host was never a `github` row and is left as it is. A `git` row on `github.com`
// that was installed AFTER up() cannot be told from a row up() wrote, so down()
// reverts it too.
//
// SEQ 0146: 0145 is the highest sequence on main (2026-12-19).

export const INSTALLED_EXTENSION_TABLE = "installed_extension";

const escId = (s) => s.replaceAll('"', '""');
const table = (schema) => (schema ? `"${escId(schema)}"."${INSTALLED_EXTENSION_TABLE}"` : INSTALLED_EXTENSION_TABLE);

/** installed_extension.source: type 'github' -> type 'git' + host 'github.com'. */
export function buildUpSql(schema) {
  return [
    `UPDATE ${table(schema)} SET source = jsonb_set(source, '{type}', '"git"'::jsonb) || jsonb_build_object('host', 'github.com') WHERE source->>'type' = 'github'`,
  ];
}

/** The reversible down SQL: a git row on github.com goes back to the old kind. */
export function buildDownSql(schema) {
  return [
    `UPDATE ${table(schema)} SET source = jsonb_set(source - 'host', '{type}', '"github"'::jsonb) WHERE source->>'type' = 'git' AND source->>'host' = 'github.com'`,
  ];
}

/** @param {import("node-pg-migrate").MigrationBuilder} pgm */
export function up(pgm) {
  for (const sql of buildUpSql()) pgm.sql(`${sql};`);
}

/** @param {import("node-pg-migrate").MigrationBuilder} pgm */
export function down(pgm) {
  for (const sql of buildDownSql()) pgm.sql(`${sql};`);
}
