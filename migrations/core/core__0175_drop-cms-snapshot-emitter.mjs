// core__0175 — the produced-event outbox no longer admits the emitter of the
// CMS page snapshot capture (cinatra#4847).
//
// The only writer of `object_cms_snapshot_capture` left core in cinatra#4597
// (cinatra#3862 leg 7), and no pinned extension writes it. The same change
// removes it from the closed emitter set and from the fresh-install DDL
// (src/lib/artifacts/artifact-review-gate-schema.ts).
//
// ROWS. Rows of this emitter are deleted, not carried over: the narrower CHECK
// does not accept them. No table has a foreign key to the outbox.
//
// IDEMPOTENT. Runs in the runner's transaction; unqualified names ride its
// search_path (the app schema).
//
// DOWN. The CHECK admits the emitter again. Deleted rows are not restored.

/** @param {import("node-pg-migrate").MigrationBuilder} pgm */
export function up(pgm) {
  pgm.sql(`
  DELETE FROM artifact_produced_outbox WHERE emitter = 'object_cms_snapshot_capture';
  ALTER TABLE artifact_produced_outbox DROP CONSTRAINT IF EXISTS artifact_produced_outbox_emitter_check;
  ALTER TABLE artifact_produced_outbox ADD CONSTRAINT artifact_produced_outbox_emitter_check
    CHECK (emitter IN ('createSemanticArtifact','dashboard_twin_writer','object_snapshot_mint','artifact_revision_append'));
`);
}

/** @param {import("node-pg-migrate").MigrationBuilder} pgm */
export function down(pgm) {
  pgm.sql(`
  ALTER TABLE artifact_produced_outbox DROP CONSTRAINT IF EXISTS artifact_produced_outbox_emitter_check;
  ALTER TABLE artifact_produced_outbox ADD CONSTRAINT artifact_produced_outbox_emitter_check
    CHECK (emitter IN ('createSemanticArtifact','dashboard_twin_writer','object_cms_snapshot_capture','object_snapshot_mint','artifact_revision_append'));
`);
}
