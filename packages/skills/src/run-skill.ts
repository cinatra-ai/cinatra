import { AsyncLocalStorage } from "node:async_hooks";
import type { PersistedSkill } from "./skills-store";

const key = Symbol.for("cinatra.run-skill-organization");
const holder = globalThis as typeof globalThis & { [key]?: AsyncLocalStorage<string | null> };
const organization = holder[key] ??= new AsyncLocalStorage<string | null>();

export function withRunSkillOrganization<T>(orgId: string | null | undefined, work: () => T): T {
  return organization.run(orgId ?? null, work);
}

export function runSkillOrganization(actorOrgId?: string | null) {
  const scope = organization.getStore();
  return scope === undefined ? actorOrgId ?? null : scope;
}

export function runSkillOptions() {
  const runOrgId = organization.getStore();
  return runOrgId === undefined ? {} : { runOrgId };
}

export class SkillNotInstalledError extends Error {
  readonly code = "SKILL_NOT_INSTALLED";
  constructor(name: string) {
    super(`The skill ${name} is not installed for this organization. Install it for this organization or for the workspace, then run it again.`);
    this.name = "SkillNotInstalledError";
  }
}

// The in-process MCP transport reconstructs errors from their code and message.
export function isSkillNotInstalled(error: unknown): error is SkillNotInstalledError {
  return error instanceof Error && "code" in error && error.code === "SKILL_NOT_INSTALLED";
}

type InstallRow = {
  id: string;
  status: string;
  organizationId: string | null;
  ownerLevel: string;
  ownerId: string | null;
  isDefault: boolean;
  source: { type?: string } | null;
  has_entries: boolean;
  payload: PersistedSkill | null;
  shared_from_installation: boolean;
};

type Pickers = Pick<
  typeof import("@/lib/extension-install-anchor"),
  "pickSingleActiveRow" | "pickSingleWorkspaceAnchoredActiveRow"
>;

/** The installation that applies to an organization, by the order of every run-time reader:
 * the live workspace installation, then the organization's own, then the shipped record. */
export function applicableInstallation<T extends Omit<InstallRow, "has_entries" | "payload" | "shared_from_installation">>(
  rows: readonly T[], orgId: string | null, pickers: Pickers,
) {
  return pickers.pickSingleWorkspaceAnchoredActiveRow(rows)
    ?? (orgId ? pickers.pickSingleActiveRow(rows, orgId) : null)
    ?? pickers.pickSingleActiveRow(rows, null);
}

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

/** Null selects the shared row. Undefined means that the skill is not installed here. */
export function selectEntry(rows: readonly InstallRow[], orgId: string | null, pickers: Pickers) {
  const row = applicableInstallation(rows, orgId, pickers);
  if (row?.payload) return row.payload;
  if (row ? row.has_entries : rows.some(r => r.has_entries)) return undefined;
  // The shared row holds the text of an installation, and not of this one.
  if (row?.shared_from_installation) return undefined;
  return null;
}

export function overlayRunSkill<T extends SkillKey>(shared: T, entry: PersistedSkill) {
  const { content, sourcePath, source, name, description } = entry;
  return { ...shared, content, sourcePath, source, name, description };
}

type SkillKey = { id: string; name?: string; packageId?: string };

function packageFor(skill: SkillKey) {
  const separator = skill.id.indexOf(":");
  if (separator < 1) return null;
  const prefix = skill.id.slice(0, separator);
  // A bundled registration can also carry a scoped package's stable id.
  if (skill.packageId && !skill.packageId.startsWith("verdaccio:") && !prefix.startsWith("@")) return null;
  return skill.packageId?.startsWith("verdaccio:") ? skill.packageId.slice("verdaccio:".length) : prefix;
}

export async function missingRunSkillIds(skills: SkillKey[], orgId: string | null) {
  const entries = await readEntries(skills, orgId);
  return new Set(skills.filter(skill => entries.get(skill) === undefined).map(skill => skill.id));
}

// Null means the run uses the shared catalog.
export async function runSkillEntry(skill: SkillKey, actorOrgId?: string | null) {
  const entry = (await readEntries([skill], runSkillOrganization(actorOrgId))).get(skill);
  if (entry === undefined) throw new SkillNotInstalledError(skill.name ?? skill.id);
  return entry;
}

async function readEntries(skills: SkillKey[], orgId: string | null) {
  const entries = new Map<SkillKey, PersistedSkill | null | undefined>();
  const rows = await readInstallations(skills);
  if (!rows.size) return new Map(skills.map(skill => [skill, null]));
  const pickers = await import("@/lib/extension-install-anchor");
  for (const skill of skills) entries.set(skill, selectEntry(rows.get(skill) ?? [], orgId, pickers));
  return entries;
}

/** Every installation of each skill's package, with its entry for the skill. */
export async function readInstallations(skills: SkillKey[]) {
  const rows = new Map<SkillKey, InstallRow[]>();
  const requested = skills.flatMap(skill => {
    const packageName = packageFor(skill);
    return packageName ? [{ skill, packageName }] : [];
  });
  if (!requested.length) return rows;
  const { getPostgresConnectionString, postgresSchema } = await import("@/lib/postgres-config");
  const { runPostgresQueriesAsync } = await import("@/lib/postgres-async");
  const schema = `"${postgresSchema.replaceAll('"', '""')}"`;
  const [result] = await runPostgresQueriesAsync({
    connectionString: getPostgresConnectionString(),
    queries: [{
      text: `SELECT r.idx, i.id, i.status, i.organization_id AS "organizationId", i.owner_level AS "ownerLevel",
        i.owner_id AS "ownerId", i.is_default AS "isDefault", i.source, e.payload,
        EXISTS (SELECT FROM ${schema}.skill_installation_entries any_entry WHERE any_entry.install_id = i.id) AS has_entries,
        EXISTS (SELECT FROM ${schema}.skills s WHERE s.id = r.skill_id
          AND s.payload::jsonb->>'packageId' = 'verdaccio:' || r.package_name) AS shared_from_installation
      FROM unnest($1::text[], $2::text[]) WITH ORDINALITY AS r(package_name, skill_id, idx)
      JOIN ${schema}.installed_extension i ON i.package_name = r.package_name
      LEFT JOIN ${schema}.skill_installation_entries e ON e.install_id = i.id AND e.skill_id = r.skill_id`,
      values: [requested.map(r => r.packageName), requested.map(r => r.skill.id)],
    }],
  });
  for (const row of result.rows) {
    const { skill } = requested[Number(row.idx) - 1];
    rows.set(skill, [...(rows.get(skill) ?? []), row as InstallRow]);
  }
  return rows;
}

// An explicit mount can name a directory absent from the shared catalog.
export async function installedSkillAtPath(sourcePath: string) {
  const { getPostgresConnectionString, postgresSchema } = await import("@/lib/postgres-config");
  const { runPostgresQueriesAsync } = await import("@/lib/postgres-async");
  const [result] = await runPostgresQueriesAsync({
    connectionString: getPostgresConnectionString(),
    queries: [{
      text: `SELECT skill_id FROM "${postgresSchema.replaceAll('"', '""')}".skill_installation_entries
        WHERE payload->>'sourcePath' = $1 LIMIT 1`,
      values: [sourcePath],
    }],
  });
  return result.rows[0]?.skill_id as string | undefined;
}

export type InstallationChange = {
  installId: string;
  skills: readonly { id: string }[];
} | { removePackage: string };

export function installationQueries(schema: string, change?: InstallationChange) {
  if (!change) return [];
  const namespace = `"${schema.replaceAll('"', '""')}"`;
  const table = `${namespace}."skill_installation_entries"`;
  if ("removePackage" in change) {
    return [{
      text: `DELETE FROM ${table} WHERE install_id IN
        (SELECT id FROM ${namespace}."installed_extension" WHERE package_name = $1)`,
      values: [change.removePackage],
    }];
  }
  return [
    { text: `DELETE FROM ${table} WHERE install_id = $1`, values: [change.installId] },
    ...change.skills.map(skill => ({
      text: `INSERT INTO ${table} (install_id, skill_id, payload) VALUES ($1,$2,$3)`,
      values: [change.installId, skill.id, JSON.stringify(skill)],
    })),
  ];
}

// Keep shared rows represented by any installation after this write.
export function pruneCatalog(schema: string, table: "skills" | "skill_packages", ids: string[]) {
  const namespace = `"${schema.replaceAll('"', '""')}"`;
  return {
    text: `DELETE FROM ${namespace}."${table}" c WHERE c.id <> ALL($1::text[])
      AND NOT EXISTS (SELECT FROM ${namespace}."skill_installation_entries" e
        WHERE ${table === "skills" ? "e.skill_id" : "e.payload->>'packageId'"} = c.id)`,
    values: [ids],
  };
}

// Preserve enabled uploads across a reinstall.
export function uploadEnabledIds(skills: readonly PersistedSkill[], packageId: string) {
  return new Set(skills
    .filter(skill => skill.packageId === packageId && skill.allowAnthropicUpload === true && typeof skill.id === "string")
    .map(skill => skill.id));
}
