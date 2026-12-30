import "server-only";
import { drizzle } from "drizzle-orm/node-postgres";
import type { ObjectInsertGuard } from "@/lib/objects-store";
import type { PoolClient } from "pg";
import { deriveScopeOwnership, type ScopeDerivedOwnership } from "@cinatra-ai/mcp-server/obo-ceiling";
import { resolveActorGrantsForUserInOrg } from "@/lib/auth-session";
import { AuthzError } from "@/lib/authz/errors";
import { getPostgresAsyncPool } from "@/lib/db/pooled";
import { getPostgresConnectionString, postgresSchema } from "@/lib/postgres-config";
import { assertProjectWritableForRow } from "@/lib/project-writable";

const schema = postgresSchema.replaceAll('"', '""');

function forbidden(): never {
  throw new AuthzError({ statusCode: 403, reason: "forbidden" });
}

type Chat = {
  owner_user_id: string | null;
  team_id: string | null;
  project_id: string | null;
  org_id: string | null;
};

// A team chat normally has no org_id. Its team supplies the tenant.
function visibleChat(thread: string, user: string, org: string) {
  return `SELECT c.owner_user_id, c.team_id, c.project_id, c.org_id
    FROM "${schema}"."assistant_threads" c
    WHERE c.id = ${thread}
      AND (c.org_id IS NULL OR c.org_id = ${org})
      AND (NULLIF(c.owner_user_id, '') IS NULL OR c.owner_user_id = ${user})
      AND CASE WHEN NULLIF(c.team_id, '') IS NULL
        THEN c.owner_user_id = ${user} AND c.org_id = ${org}
        ELSE EXISTS (
          SELECT 1 FROM public."team" t
          JOIN public."member" m ON m."organizationId" = t."organizationId"
          WHERE t.id = c.team_id AND t."organizationId" = ${org} AND m."userId" = ${user}
        )
      END`;
}

function projectTenant(org: string, inChat: boolean) {
  return inChat ? `organization_id = ${org}` : `(organization_id = ${org} OR organization_id IS NULL)`;
}

// Compare the grant inputs across the permission read. Role evaluation stays
// in the shared resolver. A revoked grant must also invalidate the insert.
function grantInputs(user: string, org: string) {
  return `jsonb_build_array(p.owner_level, p.owner_id,
    (SELECT jsonb_agg(m.role ORDER BY m.role) FROM public."member" m
      WHERE m."userId" = ${user} AND m."organizationId" = ${org}),
    (SELECT jsonb_agg(jsonb_build_array(t.id, to_jsonb(tm)->'role') ORDER BY t.id)
      FROM public."teamMember" tm JOIN public."team" t ON t.id = tm."teamId"
      WHERE tm."userId" = ${user} AND t."organizationId" = ${org}),
    (SELECT jsonb_agg(jsonb_build_array(a.principal_level, a.principal_id, a.role)
                       ORDER BY a.principal_level, a.principal_id)
      FROM "${schema}"."project_access" a WHERE a.project_id = p.id),
    EXISTS (SELECT 1 FROM "${schema}"."project_co_owners" co
      WHERE co.project_id = p.id AND co.user_id = ${user}))`;
}

export type Placement = {
  owner: ScopeDerivedOwnership;
  guard?: ObjectInsertGuard;
  visibleThreadId?: string;
};

async function resolvePlacement(
  client: PoolClient,
  { orgId, createdBy, chatContextSource }: PlacementInput,
  defaults: ScopeDerivedOwnership,
): Promise<Placement> {
  const threadId = chatContextSource?.threadId;
  let chat: Chat | undefined;
  let owner = defaults;
  if (chatContextSource) {
    if (!createdBy) forbidden();
    const result = await client.query<Chat>(visibleChat("$1", "$2", "$3"), [threadId, createdBy, orgId]);
    chat = result.rows[0];
    const teamId = chat?.owner_user_id ? null : chat?.team_id;
    const level = chat?.project_id ? "project" : teamId ? "team" : "user";
    owner = deriveScopeOwnership({
      ownerLevel: level, ownerId: chat?.project_id || teamId || createdBy, orgId,
    }) ?? forbidden();
  }

  const projectId = owner.projectId;
  let grantState: unknown;
  if (projectId) {
    const { rows: [project] } = await client.query<{ id: string; archivedAt: Date | null; grants: unknown }>(
      `SELECT id, archived_at AS "archivedAt", ${chat ? grantInputs("$3", "$2") : "NULL"} AS grants
       FROM "${schema}"."projects" p WHERE id = $1 AND ${projectTenant("$2", !!chat)}`,
      chat ? [projectId, orgId, createdBy] : [projectId, orgId],
    );
    if (!project || project.archivedAt !== null) forbidden();
    if (chat && createdBy) {
      const grants = await resolveActorGrantsForUserInOrg(createdBy, orgId, drizzle(client));
      assertProjectWritableForRow(grants, project, "write");
      grantState = JSON.stringify(project.grants);
    }
  } else if (owner.ownerLevel === "team" && chat?.team_id && createdBy) {
    const grants = await resolveActorGrantsForUserInOrg(createdBy, orgId, drizzle(client));
    if (!grants.teamIds.includes(chat.team_id)) forbidden();
  }

  // Compare only placement fields. A title or activity update can proceed independently.
  const guard: ObjectInsertGuard = (bind) => {
    const checks: string[] = [];
    if (chatContextSource) {
      const current = visibleChat(bind(threadId), bind(createdBy), bind(orgId));
      checks.push(`(SELECT to_jsonb(place) FROM (${current}) place)
        IS NOT DISTINCT FROM ${bind(chat ?? null)}::jsonb`);
      if (chat?.team_id && owner.ownerLevel === "team") {
        checks.push(`EXISTS (SELECT 1 FROM public."teamMember"
          WHERE "teamId" = ${bind(chat.team_id)} AND "userId" = ${bind(createdBy)})`);
      }
    }
    if (projectId) {
      const unchanged = chat
        ? `AND ${grantInputs(bind(createdBy), bind(orgId))} = ${bind(grantState)}::jsonb`
        : "";
      checks.push(`EXISTS (SELECT 1 FROM "${schema}"."projects" p
        WHERE id = ${bind(projectId)} AND ${projectTenant(bind(orgId), !!chat)}
          AND archived_at IS NULL ${unchanged})`);
    }
    return checks.join(" AND ");
  };
  return { owner, guard, visibleThreadId: chat ? threadId : undefined };
}

type PlacementInput = { orgId: string; createdBy: string | null; chatContextSource?: { threadId: string } };

export async function withArtifactPlacement<T>(
  input: PlacementInput,
  owner: ScopeDerivedOwnership,
  write: (place: Placement, client: PoolClient) => Promise<T>,
): Promise<T> {
  const client = await getPostgresAsyncPool(getPostgresConnectionString()).connect();
  let discard = false;
  try {
    await client.query("BEGIN");
    const place = await resolvePlacement(client, input, owner);
    const result = await write(place, client);
    await client.query("COMMIT");
    return result;
  } catch (error) {
    // A timed-out query may still have a response pending on this socket.
    discard = error instanceof Error && error.message === "Query read timeout";
    if (!discard) await client.query("ROLLBACK").catch(() => { discard = true; });
    throw error;
  } finally {
    client.release(discard);
  }
}
