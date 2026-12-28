// Writes the catalog entries of an installed skill package that has none, from
// its installation record. An installation made before each installation kept
// its own entries has none, and its runs would read the shared catalog.
import { verdaccioSkillPackageId } from "./skill-package-source";
import { installSkillPackageFromVerdaccio } from "./verdaccio";

export async function writeMissingSkillInstallationEntries(): Promise<void> {
  const { listInstalledExtensions } = await import("@cinatra-ai/extensions/canonical-store");
  const { getPostgresConnectionString, postgresSchema } = await import("@/lib/postgres-config");
  const { runPostgresQueriesAsync } = await import("@/lib/postgres-async");
  const [result] = await runPostgresQueriesAsync({
    connectionString: getPostgresConnectionString(),
    queries: [{
      text: `SELECT DISTINCT package_id, organization_id
        FROM "${postgresSchema.replaceAll('"', '""')}".skill_installation_entries`,
      values: [],
    }],
  });
  const key = (packageId: string, orgId: string | null) => JSON.stringify([packageId, orgId]);
  const written = new Set(result.rows.map(row => key(row.package_id as string, (row.organization_id ?? null) as string | null)));

  for (const row of await listInstalledExtensions({ kind: "skill" })) {
    if ((row.status !== "active" && row.status !== "locked") || row.source?.type === "bundled") continue;
    const orgId = row.organizationId ?? null;
    const scope = key(verdaccioSkillPackageId(row.packageName), orgId);
    if (written.has(scope)) continue;
    written.add(scope);
    try {
      await installSkillPackageFromVerdaccio({ packageName: row.packageName, orgId });
    } catch (error) {
      console.warn(
        `[skills] no catalog entry could be written for ${row.packageName} (${orgId ?? "workspace"}); until then its runs read the shared catalog, or stop when another installation of the package has entries.`,
        error,
      );
    }
  }
}
