export function up(pgm) {
  pgm.sql(`CREATE TABLE IF NOT EXISTS skill_installation_entries (
  package_id text NOT NULL,
  organization_id text,
  skill_id text NOT NULL,
  payload jsonb NOT NULL,
  UNIQUE NULLS NOT DISTINCT (package_id, organization_id, skill_id)
)`);
}

export function down(pgm) {
  pgm.sql("DROP TABLE IF EXISTS skill_installation_entries");
}
