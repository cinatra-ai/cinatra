// The list member key is recorded when the filing claims its ledger row.
export function up(pgm) {
  pgm.sql("SET LOCAL lock_timeout = '5s'");
  pgm.sql("ALTER TABLE artifact_materializations ADD COLUMN IF NOT EXISTS member_key text");
}

export function down(pgm) {
  pgm.sql("ALTER TABLE artifact_materializations DROP COLUMN IF EXISTS member_key");
}
