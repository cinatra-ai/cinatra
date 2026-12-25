// core__0154 — remove, once, every contact and company entry that does not say
// which CRM it belongs to (cinatra#7129).
//
// WHY. An entry is a pointer to a record of a CRM. Its identity is now the
// provider, the workspace and the record's number. An older entry holds the
// number alone, so nobody can say which CRM the number belongs to, and the next
// write of the same record would put a second entry beside it. The record itself
// lives in the CRM and is not touched; the entry comes back, complete, with the
// next create or update of the record through the CRM Connector.
//
// WHAT GOES WITH AN ENTRY. Everything that names it by `object_id`, its change
// history, and the change sets that touched nothing else. A surviving object
// loses its pointer to a removed parent. A list stays and loses the removed
// members.
//
// IDEMPOTENT. A second run, or a fresh database, finds no such entry.
//
// DOWN. Irreversible: the removed rows are not kept.

export const CRM_ENTRY_TYPES = [
  "@cinatra-ai/entity-accounts:account",
  "@cinatra-ai/entity-contacts:contact",
];

/** Tables that name an object row by `object_id`. */
export const OBJECT_ID_REFERENCING_TABLES = [
  "object_content_snapshots",
  "graphiti_projection_outbox",
  "merge_proposal",
  "artifact_promotion_request",
  "artifact_binding_reconcile_queue",
  "object_binding_quarantine",
];

/**
 * The statements in order: capture, dependents, history, lists, entries.
 *
 * @param {string} [schema] qualifies the names; without it they resolve through
 *   the search path, which the runner sets to the app schema.
 * @returns {string[]}
 */
export function buildPurgeSql(schema) {
  const t = (name) => (schema ? `"${schema.replaceAll('"', '""')}"."${name}"` : name);
  const gone = "SELECT id FROM _purge_crm_entry";
  return [
    `CREATE TEMP TABLE _purge_crm_entry ON COMMIT DROP AS
       SELECT id FROM ${t("objects")}
        WHERE type IN (${CRM_ENTRY_TYPES.map((type) => `'${type}'`).join(", ")})
          AND COALESCE(btrim(data->>'external_source'), '') = ''`,
    `CREATE TEMP TABLE _purge_crm_cs ON COMMIT DROP AS
       SELECT DISTINCT change_set_id AS id FROM ${t("object_change_event")} WHERE object_id IN (${gone})`,
    ...OBJECT_ID_REFERENCING_TABLES.map((table) => `DELETE FROM ${t(table)} WHERE object_id IN (${gone})`),
    `DELETE FROM ${t("remote_effect_attempts")} WHERE change_event_id IN (
       SELECT id FROM ${t("object_change_event")} WHERE object_id IN (${gone}))`,
    `DELETE FROM ${t("object_change_event")} WHERE object_id IN (${gone})`,
    `DELETE FROM ${t("change_set")} c
       WHERE c.id IN (SELECT id FROM _purge_crm_cs)
         AND NOT EXISTS (SELECT 1 FROM ${t("object_change_event")} e WHERE e.change_set_id = c.id)`,
    `UPDATE ${t("objects")} SET parent_id = NULL, parent_type = NULL
       WHERE parent_id IN (${gone}) AND id NOT IN (${gone})`,
    `UPDATE ${t("objects")} o
        SET data = jsonb_set(o.data, '{membership,memberRefs}', (
              SELECT COALESCE(jsonb_agg(m.ref ORDER BY m.n), '[]'::jsonb)
                FROM jsonb_array_elements(o.data#>'{membership,memberRefs}') WITH ORDINALITY AS m(ref, n)
               WHERE m.ref->>'objectId' IS NULL OR m.ref->>'objectId' NOT IN (${gone})))
      WHERE o.type = '@cinatra-ai/lists:list'
        AND CASE WHEN jsonb_typeof(o.data#>'{membership,memberRefs}') = 'array' THEN EXISTS (
              SELECT 1 FROM jsonb_array_elements(o.data#>'{membership,memberRefs}') AS m(ref)
               WHERE m.ref->>'objectId' IN (${gone})) ELSE false END`,
    `DELETE FROM ${t("objects")} WHERE id IN (${gone})`,
  ];
}

/** @param {import("node-pg-migrate").MigrationBuilder} pgm */
export function up(pgm) {
  for (const sql of buildPurgeSql()) pgm.sql(`${sql};`);
}

/** @param {import("node-pg-migrate").MigrationBuilder} _pgm */
export function down() {
  throw new Error(
    "core__0154 is irreversible: the removed contact and company entries are not kept. Restore from a backup.",
  );
}
