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

type Entries = {
  workspace: PersistedSkill | null;
  own: PersistedSkill | null;
  workspace_live: boolean;
  platform_live: boolean;
  own_live: boolean;
  has_null_entries: boolean;
};

// Null selects the shared row. Undefined means the required entry is missing.
function selectEntry(orgId: string | null, entries: Entries | null) {
  if (!entries) return null;
  const instance = entries.has_null_entries ? entries.workspace ?? undefined : null;
  if (entries.workspace_live) return instance;
  if (orgId && entries.own_live) return entries.own ?? undefined;
  if (entries.platform_live) return instance;
  return (orgId ? entries.own : null) ?? entries.workspace ?? undefined;
}

export function chooseRunSkill(name: string, orgId: string | null, entries: Entries | null) {
  const skill = selectEntry(orgId, entries);
  if (skill === undefined) throw new SkillNotInstalledError(name);
  return skill;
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
  return skill.packageId?.startsWith("verdaccio:") ? skill.packageId : `verdaccio:${prefix}`;
}

export async function missingRunSkillIds(skills: SkillKey[], orgId: string | null) {
  const missing = new Set<string>();
  for (const [skill, entries] of await readEntries(skills, orgId)) {
    if (selectEntry(orgId, entries) === undefined) missing.add(skill.id);
  }
  return missing;
}

// Null means the run uses the shared catalog.
export async function runSkillEntry(skill: SkillKey, actorOrgId?: string | null) {
  const orgId = runSkillOrganization(actorOrgId);
  const rows = await readEntries([skill], orgId);
  return chooseRunSkill(skill.name ?? skill.id, orgId, rows.get(skill) ?? null);
}

async function readEntries(skills: SkillKey[], orgId: string | null) {
  const rows = new Map<SkillKey, Entries>();
  const requested = skills.flatMap(skill => {
    const packageId = packageFor(skill);
    return packageId ? [{ skill, packageId }] : [];
  });
  if (!requested.length) return rows;
  const { getPostgresConnectionString, postgresSchema } = await import("@/lib/postgres-config");
  const { runPostgresQueriesAsync } = await import("@/lib/postgres-async");
  const schema = `"${postgresSchema.replaceAll('"', '""')}"`;
  const [result] = await runPostgresQueriesAsync({
    connectionString: getPostgresConnectionString(),
    queries: [{
      text: `SELECT r.idx, w.payload AS workspace, o.payload AS own,
        EXISTS (SELECT FROM ${schema}.skill_installation_entries e
          WHERE e.package_id = r.package_id AND e.organization_id IS NULL) AS has_null_entries,
        live.*
      FROM unnest($1::text[], $2::text[], $3::text[]) WITH ORDINALITY
        AS r(package_id, package_name, skill_id, idx)
      LEFT JOIN ${schema}.skill_installation_entries w ON w.package_id = r.package_id
        AND w.skill_id = r.skill_id AND w.organization_id IS NULL
      LEFT JOIN ${schema}.skill_installation_entries o ON o.package_id = r.package_id
        AND o.skill_id = r.skill_id AND o.organization_id = $4
      CROSS JOIN LATERAL (
        SELECT bool_or(organization_id IS NULL AND owner_level = 'workspace') AS workspace_live,
          bool_or(organization_id IS NULL AND owner_level = 'platform') AS platform_live,
          bool_or(organization_id = $4) AS own_live
        FROM ${schema}.installed_extension
        WHERE package_name = r.package_name AND status IN ('active', 'locked')
      ) live
      WHERE EXISTS (SELECT FROM ${schema}.skill_installation_entries e WHERE e.package_id = r.package_id)`,
      values: [
        requested.map(r => r.packageId),
        requested.map(r => r.packageId.slice("verdaccio:".length)),
        requested.map(r => r.skill.id),
        orgId,
      ],
    }],
  });
  for (const row of result.rows) {
    rows.set(requested[Number(row.idx) - 1].skill, row as Entries);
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
  packageId: string;
  orgId: string | null;
  skills: readonly { id: string }[];
} | { packageId: string; remove: true };

export function installationQueries(schema: string, change?: InstallationChange) {
  if (!change) return [];
  const table = `"${schema.replaceAll('"', '""')}"."skill_installation_entries"`;
  if ("remove" in change) {
    return [{ text: `DELETE FROM ${table} WHERE package_id = $1`, values: [change.packageId] }];
  }
  const scope = [change.packageId, change.orgId];
  return [
    { text: `DELETE FROM ${table} WHERE package_id = $1 AND organization_id IS NOT DISTINCT FROM $2`, values: scope },
    ...change.skills.map(skill => ({
      text: `INSERT INTO ${table} (package_id, organization_id, skill_id, payload) VALUES ($1,$2,$3,$4)`,
      values: [...scope, skill.id, JSON.stringify(skill)],
    })),
  ];
}

// Keep shared rows represented by any installation after this write.
export function pruneCatalog(schema: string, table: "skills" | "skill_packages", ids: string[]) {
  const namespace = `"${schema.replaceAll('"', '""')}"`;
  return {
    text: `DELETE FROM ${namespace}."${table}" c WHERE c.id <> ALL($1::text[])
      AND NOT EXISTS (SELECT FROM ${namespace}."skill_installation_entries" e
        WHERE e.${table === "skills" ? "skill_id" : "package_id"} = c.id)`,
    values: [ids],
  };
}

// Preserve enabled uploads across a reinstall.
export function uploadEnabledIds(skills: readonly PersistedSkill[], packageId: string) {
  return new Set(skills
    .filter(skill => skill.packageId === packageId && skill.allowAnthropicUpload === true && typeof skill.id === "string")
    .map(skill => skill.id));
}
