import "server-only";
import { drizzle } from "drizzle-orm/node-postgres";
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

async function lockProject(client: PoolClient, id: string, orgId: string) {
  const { rows } = await client.query<{ id: string; archivedAt: Date | null }>(
    `SELECT id, archived_at AS "archivedAt" FROM "${schema}"."projects"
     WHERE id = $1 AND (organization_id = $2 OR organization_id IS NULL) FOR SHARE`,
    [id, orgId],
  );
  if (!rows[0] || rows[0].archivedAt !== null) forbidden();
  return rows[0];
}

async function chatOwnership(client: PoolClient, threadId: string, userId: string, orgId: string) {
  const { rows: [chat] } = await client.query<{
    owner_user_id: string | null;
    team_id: string | null;
    project_id: string | null;
    org_id: string | null;
  }>(
    `SELECT owner_user_id, team_id, project_id, org_id FROM "${schema}"."assistant_threads"
     WHERE id = $1 FOR SHARE`,
    [threadId],
  );
  const scope = (ownerLevel: "user" | "team" | "project", ownerId: string) =>
    deriveScopeOwnership({ ownerLevel, ownerId, orgId }) ?? forbidden();
  const ownChat = chat?.owner_user_id ? chat.owner_user_id === userId : Boolean(chat?.team_id);
  if (!chat || !ownChat || !(chat.project_id || chat.team_id)) {
    return scope("user", userId);
  }
  if (chat.org_id && chat.org_id !== orgId) forbidden();

  const project = chat.project_id ? await lockProject(client, chat.project_id, orgId) : null;
  const grants = await resolveActorGrantsForUserInOrg(userId, orgId, drizzle(client));
  if (project) {
    assertProjectWritableForRow(grants, project, "write");
    return scope("project", project.id);
  }
  if (!chat.team_id || !grants.teamIds.includes(chat.team_id)) forbidden();
  return scope("team", chat.team_id);
}

export async function withArtifactPlacement<T>(
  input: { orgId: string; createdBy: string | null; chatContextSource?: { threadId: string } },
  owner: ScopeDerivedOwnership,
  write: (place: ScopeDerivedOwnership, client: PoolClient) => Promise<T>,
): Promise<T> {
  const client = await getPostgresAsyncPool(getPostgresConnectionString()).connect();
  let discard = false;
  try {
    await client.query("BEGIN");
    let place = owner;
    if (input.chatContextSource) {
      if (!input.createdBy) forbidden();
      place = await chatOwnership(client, input.chatContextSource.threadId, input.createdBy, input.orgId);
    } else if (owner.projectId) {
      await lockProject(client, owner.projectId, input.orgId);
    }
    const result = await write(place, client);
    await client.query("COMMIT");
    return result;
  } catch (error) {
    await client.query("ROLLBACK").catch(() => { discard = true; });
    throw error;
  } finally {
    client.release(discard);
  }
}
