// Provisional 0156. Open changes reserve 0152 through 0155.
// Older writers leave NULL, which keeps the call used across releases.
export function up(pgm) {
  pgm.sql("ALTER TABLE artifact_review_action_consumptions ADD COLUMN IF NOT EXISTS outcome text");
}

export function down(pgm) {
  pgm.sql("ALTER TABLE artifact_review_action_consumptions DROP COLUMN IF EXISTS outcome");
}
