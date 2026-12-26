/** Predicate for a row of the unaliased representation table. Revision numbers
 * order all writes to an artifact, including revisions filed during repair. */
export function currentRepresentationSql(schema: string): string {
  return `NOT EXISTS (
    SELECT 1 FROM "${schema.replaceAll('"', '""')}"."representation" successor
    WHERE successor.org_id = representation.org_id
      AND successor.artifact_id = representation.artifact_id
      AND successor.revision > representation.revision
  )`;
}
