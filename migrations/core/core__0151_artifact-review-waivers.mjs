// core__0151 — the review waivers a person gives for the scope a run belongs to,
// and what was not reviewed under them (cinatra#6436).
// Operator-upgrade twin of the fresh-install bootstrap DDL
// (artifactReviewWaiverSchemaQueries in
// src/lib/artifacts/artifact-review-gate-schema.ts), shipped in the SAME change.
//
// WHAT. TWO new tables. `artifact_review_waivers`: one row per waiver, for one
// scope of one organization, naming an agent, an artifact type, or both, with who
// gave it and when; taking it back stamps the row, nothing deletes it.
// `artifact_review_waiver_records`: what a waiver did for one artifact revision of
// one run.
//
// OLDER CODE ON THIS DATABASE. Adding tables only: older code neither reads nor
// writes them, and asks every review as before.
//
// NO EXISTING TABLE'S ROWS OR COLUMNS CHANGE and no foreign key points at an
// existing table, so no lock is taken on one. The schema-migration gate
// classifies this NON-destructive.
//
// IDEMPOTENT. CREATE ... IF NOT EXISTS: a replay, or a run after the bootstrap
// leaf, changes nothing. One default transaction.
//
// DOWN drops both tables: the waivers and their records go with them, and every
// review is asked again.
//
// SEQ 0151: 0149 is the highest sequence on main (2026-12-23) and 0150 is taken by
// an open change. Unqualified names ride the runner's search_path (the app schema).

/** Idempotent DDL mirroring the bootstrap leaf — safe to run after it. */
export const reviewWaiversDdlSql = [
  `CREATE TABLE IF NOT EXISTS artifact_review_waivers (
  id                  text PRIMARY KEY,
  org_id              text NOT NULL,
  scope_kind          text NOT NULL,
  scope_id            text NOT NULL,
  agent_package_name  text,
  agent_flow_digest   text,
  artifact_type       text,
  given_by            text NOT NULL,
  given_at            timestamptz NOT NULL DEFAULT now(),
  given_run_id        text NOT NULL,
  taken_back_by       text,
  taken_back_at       timestamptz,
  CONSTRAINT artifact_review_waivers_scope_kind_chk CHECK (scope_kind IN ('workspace', 'organization', 'team', 'project', 'user')),
  CONSTRAINT artifact_review_waivers_scope_tuple_chk CHECK ((scope_kind = 'workspace' AND scope_id = '__workspace__') OR (scope_kind <> 'workspace' AND scope_id <> '__workspace__' AND scope_id = btrim(scope_id) AND length(scope_id) > 0)),
  CONSTRAINT artifact_review_waivers_subject_chk CHECK (agent_package_name IS NOT NULL OR artifact_type IS NOT NULL),
  CONSTRAINT artifact_review_waivers_digest_chk CHECK ((agent_package_name IS NULL) = (agent_flow_digest IS NULL)),
  CONSTRAINT artifact_review_waivers_taken_back_chk CHECK ((taken_back_by IS NULL) = (taken_back_at IS NULL))
)`,
  `CREATE UNIQUE INDEX IF NOT EXISTS artifact_review_waivers_live_uniq ON artifact_review_waivers (org_id,
  scope_kind, scope_id, COALESCE(agent_package_name, ''), COALESCE(artifact_type, ''))
  WHERE taken_back_at IS NULL`,
  `CREATE TABLE IF NOT EXISTS artifact_review_waiver_records (
  id                          text PRIMARY KEY,
  org_id                      text NOT NULL,
  waiver_id                   text NOT NULL REFERENCES artifact_review_waivers(id),
  run_id                      text NOT NULL,
  artifact_id                 text NOT NULL,
  representation_revision_id  text NOT NULL,
  outcome                     text NOT NULL CHECK (outcome IN ('not_reviewed','asked_agent_changed','asked_check_found')),
  agent_flow_digest           text,
  created_at                  timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT artifact_review_waiver_records_once_uniq UNIQUE (waiver_id, run_id, artifact_id, representation_revision_id, outcome)
)`,
  `CREATE INDEX IF NOT EXISTS artifact_review_waiver_records_run_idx
  ON artifact_review_waiver_records (run_id)`,
];

/** The statements of `down`: only what `up` added, the referencing table first. */
export const reviewWaiversDownSql = [
  `DROP TABLE IF EXISTS artifact_review_waiver_records`,
  `DROP TABLE IF EXISTS artifact_review_waivers`,
];

/** @param {Pick<import("node-pg-migrate").MigrationBuilder, "sql">} pgm */
export function up(pgm) {
  for (const statement of reviewWaiversDdlSql) pgm.sql(statement);
}

/** @param {Pick<import("node-pg-migrate").MigrationBuilder, "sql">} pgm */
export function down(pgm) {
  for (const statement of reviewWaiversDownSql) pgm.sql(statement);
}
