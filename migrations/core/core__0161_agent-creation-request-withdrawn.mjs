// core__0161 — an agent proposal can be withdrawn by its author (cinatra#6427).
// The status check of `agent_creation_request` takes the new final status
// `withdrawn`.
//
// WHY. An author may take their own open proposal back. The row moves from
// `proposed` to `withdrawn`; the check `acr_status_chk` named the five statuses
// before, so the update would be refused.
//
// WHAT CHANGES. The check is dropped and added again with `withdrawn` among the
// allowed values. It only widens: every row the old check admitted is admitted.
// No row is rewritten and nothing is deleted.
//
// IDEMPOTENT. The statement runs only when the check does not name `withdrawn`
// yet, so a re-run (or the schema ensure that carries the same statement)
// changes nothing.
//
// TRANSACTION. One DO block in node-pg-migrate's default single transaction.
// Unqualified name resolves to the app schema on the runner's search_path.
//
// DOWN. The check is added again without `withdrawn`, NOT VALID: rows already
// withdrawn are kept as they are (nothing is rewritten or deleted) and new
// writes are held to the old five statuses again.
//
// SEQ 0161: a number above the highest on main (0151) and above those other open changes hold (the gate asks for a sequence above the highest shipped one).

export const AGENT_CREATION_REQUEST_TABLE = "agent_creation_request";
export const STATUS_CHECK = "acr_status_chk";

const OLD_STATUSES = ["draft", "proposed", "approved", "rejected", "published"];
const NEW_STATUSES = [...OLD_STATUSES, "withdrawn"];

const escId = (s) => s.replaceAll('"', '""');
const table = (schema) =>
  schema ? `"${escId(schema)}"."${AGENT_CREATION_REQUEST_TABLE}"` : AGENT_CREATION_REQUEST_TABLE;
const regclass = (schema) => table(schema).replaceAll("'", "''");
const inList = (statuses) => statuses.map((s) => `'${s}'`).join(",");

/** The status check takes `withdrawn`, once. */
export function buildUpSql(schema) {
  return [
    `DO $$ BEGIN IF NOT EXISTS (SELECT 1 FROM pg_constraint c WHERE c.conrelid = '${regclass(schema)}'::regclass AND c.conname = '${STATUS_CHECK}' AND pg_get_constraintdef(c.oid) LIKE '%withdrawn%') THEN ALTER TABLE ${table(schema)} DROP CONSTRAINT IF EXISTS ${STATUS_CHECK}; ALTER TABLE ${table(schema)} ADD CONSTRAINT ${STATUS_CHECK} CHECK (status IN (${inList(NEW_STATUSES)})); END IF; END $$`,
  ];
}

/** The old check again, NOT VALID: withdrawn rows are kept. */
export function buildDownSql(schema) {
  return [
    `ALTER TABLE ${table(schema)} DROP CONSTRAINT IF EXISTS ${STATUS_CHECK}`,
    `ALTER TABLE ${table(schema)} ADD CONSTRAINT ${STATUS_CHECK} CHECK (status IN (${inList(OLD_STATUSES)})) NOT VALID`,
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
