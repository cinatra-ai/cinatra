// core__0145 — record a connector's DECLARED connection fields on its canonical
// installed_extension row (cinatra#5317, step 1). The operator-upgrade twin of
// the fresh-install bootstrap DDL (the `connector_connection_declaration` ADD
// COLUMN in src/lib/drizzle-store.ts, shipped in the SAME change). A fresh
// install (bootstrap) and an upgraded operator (this migration) converge to an
// IDENTICAL schema.
//
// WHY. Core learns of a connector only from what is installed, on every
// installation type and road. The install record therefore carries what the
// connector's own manifest declares about its tools and its connection
// (`cinatra.mcpPrimitivePrefixes`, `cinatra.consumesConnectionFrom`,
// `cinatra.connectionConfigurationOnly`, `cinatra.connectionKeys`), values as
// written, stamped where the access declaration is stamped: the install
// finalize seam, the boot registration of the built-in connectors and the dev
// setup. NULL for every other kind, for a connector that declares none of the
// fields, and for a row written before this column (stamped again on its next
// install, boot or dev setup).
//
// ADDITIVE + IDEMPOTENT — one brand-new NULLABLE jsonb column, `IF NOT EXISTS`
// guarded, no backfill. Older code neither reads nor writes it.
//
// TRANSACTION. The single ADD COLUMN runs in node-pg-migrate's default single
// transaction. Unqualified name resolves to the app schema on the runner's
// search_path.
//
// DOWN. Reversible: drops the added column; the declarations are stamped again
// on the next boot, install or dev setup.
//
// SEQ 0145: 0144 is the highest sequence on main (2026-12-18).

export const INSTALLED_EXTENSION_TABLE = "installed_extension";

const escId = (s) => s.replaceAll('"', '""');

/** installed_extension.connector_connection_declaration jsonb (nullable, no backfill). */
export function buildUpSql(schema) {
  const t = (name) => (schema ? `"${escId(schema)}"."${name}"` : name);
  return [`ALTER TABLE ${t(INSTALLED_EXTENSION_TABLE)} ADD COLUMN IF NOT EXISTS connector_connection_declaration jsonb`];
}

/** The reversible down SQL: drop the added column. */
export function buildDownSql(schema) {
  const t = (name) => (schema ? `"${escId(schema)}"."${name}"` : name);
  return [`ALTER TABLE ${t(INSTALLED_EXTENSION_TABLE)} DROP COLUMN IF EXISTS connector_connection_declaration`];
}

/** @param {import("node-pg-migrate").MigrationBuilder} pgm */
export function up(pgm) {
  for (const sql of buildUpSql()) pgm.sql(`${sql};`);
}

/** @param {import("node-pg-migrate").MigrationBuilder} pgm */
export function down(pgm) {
  for (const sql of buildDownSql()) pgm.sql(`${sql};`);
}
