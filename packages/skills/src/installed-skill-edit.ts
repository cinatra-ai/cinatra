import { randomUUID } from "node:crypto";
import { cp, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { applicableInstallation, readInstallations, selectEntry, type SkillKey } from "./run-skill";
import type { PersistedSkill } from "./skills-store";

/** The installation whose skill a person would edit, and whether that person administers it. */
export async function installationToEdit(
  skill: SkillKey,
  actor: { orgId: string | null; orgRole?: "org_owner" | "org_admin" | "member"; platformRole?: string },
) {
  const rows = (await readInstallations([skill])).get(skill) ?? [];
  const pickers = await import("@/lib/extension-install-anchor");
  const installation = applicableInstallation(rows, actor.orgId, pickers);
  const { actorHasWriteStandingOverRow } = await import("@cinatra-ai/extensions/lifecycle-target-resolver");
  return {
    installation,
    entry: selectEntry(rows, actor.orgId, pickers),
    administers: !installation || actorHasWriteStandingOverRow(actor as never, installation.organizationId),
  };
}

/** The files of an installation's edited skills. The package store holds the files of a
 * version for every installation of it, so an edit never changes a file there. */
async function editedFilesRoot(installId: string) {
  const { getSkillStoreRootPath } = await import("./skills-store");
  return path.join(path.resolve(getSkillStoreRootPath()), "installations", encodeURIComponent(installId));
}

/** Another version, or none, replaces the edited texts of an installation. */
export async function removeEditedSkillFiles(installId: string) {
  await rm(await editedFilesRoot(installId), { recursive: true, force: true });
}

/**
 * Changes the text and the description of a skill for one installation. Every other
 * installation, the shared catalog row and the files of the package stay as they are.
 * Null when the installation, its place or its skill changed since it was read.
 */
export async function editInstalledSkill(input: {
  installation: { id: string; organizationId: string | null; payload: PersistedSkill };
  content: string;
  description?: string;
}): Promise<PersistedSkill | null> {
  const { installation, content } = input;
  const before = installation.payload;
  if (!before.sourcePath) return null;
  const { assertSkillFilePathInsideRoot } = await import("./skills-store");
  const { computeSkillSourceRevision } = await import("./skill-source");
  assertSkillFilePathInsideRoot(before.sourcePath);
  const folder = path.dirname(before.sourcePath);
  const root = await editedFilesRoot(installation.id);
  const target = path.join(root, randomUUID(), path.basename(folder));
  const sourcePath = path.join(target, "SKILL.md");
  let saved = false;
  try {
    await cp(folder, target, { recursive: true });
    await writeFile(sourcePath, content, "utf8");
    const entry: PersistedSkill = {
      ...before,
      content,
      description: input.description?.trim() || before.description,
      sourcePath,
      source: before.source && {
        ...before.source,
        revision: { ...before.source.revision, value: computeSkillSourceRevision(content) },
      },
    };
    const { getPostgresConnectionString, postgresSchema } = await import("@/lib/postgres-config");
    const { runPostgresQueriesAsync } = await import("@/lib/postgres-async");
    const schema = `"${postgresSchema.replaceAll('"', '""')}"`;
    const [result] = await runPostgresQueriesAsync({
      connectionString: getPostgresConnectionString(),
      queries: [{
        text: `UPDATE ${schema}.skill_installation_entries e SET payload = $4 FROM ${schema}.installed_extension i
          WHERE i.id = e.install_id AND i.status IN ('active', 'locked') AND i.organization_id IS NOT DISTINCT FROM $5
            AND e.install_id = $1 AND e.skill_id = $2 AND e.payload->>'sourcePath' = $3
          RETURNING e.skill_id`,
        values: [installation.id, before.id, before.sourcePath, JSON.stringify(entry), installation.organizationId],
      }],
    });
    saved = result.rows.length === 1;
    return saved ? entry : null;
  } finally {
    const obsolete = saved ? path.dirname(folder) : path.dirname(target);
    if (obsolete.startsWith(root + path.sep)) await rm(obsolete, { recursive: true, force: true });
  }
}
