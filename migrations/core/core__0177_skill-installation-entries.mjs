export function up(pgm) {
  pgm.sql(`CREATE TABLE IF NOT EXISTS skill_installation_entries (
  install_id text NOT NULL REFERENCES installed_extension(id) ON DELETE CASCADE,
  skill_id text NOT NULL,
  payload jsonb NOT NULL,
  PRIMARY KEY (install_id, skill_id)
)`);
  pgm.sql("CREATE INDEX IF NOT EXISTS skill_installation_entries_skill_id_idx ON skill_installation_entries (skill_id)");
}

export function down(pgm) {
  pgm.sql("DROP TABLE IF EXISTS skill_installation_entries");
}
