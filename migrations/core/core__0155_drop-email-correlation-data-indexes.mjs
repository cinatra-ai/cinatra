// core__0155 — retire the three indexes for the unused email correlation filter
// (cinatra#4859). The runner sets search_path to the app schema. Rollback
// restores the core__0062 indexes without repeating its data backfill.

/** @param {import("node-pg-migrate").MigrationBuilder} pgm */
export function up(pgm) {
  pgm.sql(`DROP INDEX IF EXISTS objects_data_thread_idx;`);
  pgm.sql(`DROP INDEX IF EXISTS objects_data_campaign_idx;`);
  pgm.sql(`DROP INDEX IF EXISTS objects_data_contact_idx;`);
}

/** @param {import("node-pg-migrate").MigrationBuilder} pgm */
export function down(pgm) {
  pgm.sql(`CREATE INDEX IF NOT EXISTS objects_data_thread_idx ON objects (org_id, (data->>'threadId')) WHERE data->>'threadId' IS NOT NULL;`);
  pgm.sql(`CREATE INDEX IF NOT EXISTS objects_data_campaign_idx ON objects (org_id, (data->>'campaignId')) WHERE data->>'campaignId' IS NOT NULL;`);
  pgm.sql(`CREATE INDEX IF NOT EXISTS objects_data_contact_idx ON objects (org_id, (data->>'connectorId'), (data->>'contactId')) WHERE data->>'contactId' IS NOT NULL;`);
}
