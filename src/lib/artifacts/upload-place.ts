import "server-only";
import { drizzle } from "drizzle-orm/node-postgres";
import { deriveScopeOwnership, type ScopeDerivedOwnership } from "@cinatra-ai/mcp-server/obo-ceiling";
import { isPlatformAdmin, resolveActorGrantsForUserInOrg } from "@/lib/auth-session";
import { AuthzError } from "@/lib/authz/errors";
import { getPostgresAsyncPool } from "@/lib/db/pooled";
import { getPostgresConnectionString, postgresSchema } from "@/lib/postgres-config";
import { assertProjectWritableForRow, type WritableProjectRow } from "@/lib/project-writable";

const schema = postgresSchema.replaceAll('"', '""');

/** What a chat shares its files with: its project, else the team that owns it, else nobody (both null). */
const SHARED_WITH = `NULLIF(c.project_id, '') AS project_id,
    CASE WHEN NULLIF(c.project_id, '') IS NULL AND NULLIF(c.owner_user_id, '') IS NULL
      THEN NULLIF(c.team_id, '') END AS team_id`;

const SERIALIZATION_FAILURE = "40001";

type SharedWith = { project_id: string | null; team_id: string | null };

export type UploadPlace = {
  owner: ScopeDerivedOwnership;
  /**
   * Goes last into the transaction that writes the file. It locks the chat until
   * that transaction ends and divides by zero if the chat has moved.
   */
  unmoved?: { text: string; values: unknown[] };
  /** Gives the locks back. A second call does nothing. */
  release(): Promise<void>;
};

function refused(): AuthzError {
  return new AuthzError({ statusCode: 403, reason: "forbidden" });
}

type ChatUpload = { threadId: string; userId: string; orgId: string };

/**
 * Decides to whom a file added in a chat belongs, and whether the person may
 * write there. The rows that give the right (membership, project, grants) are
 * read from one snapshot and stay locked until `release`. A later change to one
 * of them waits for the file. A change after the snapshot was taken makes the
 * lock fail, and the decision is taken again on what is stored then.
 *
 * The chat itself is not locked here. Its writers run on the synchronous
 * database road, which stops this process while it waits, so a lock that needs
 * this process to end would never be given back. `unmoved` locks it instead.
 */
export async function lockUploadPlace(chat: ChatUpload): Promise<UploadPlace> {
  for (let attempt = 1; ; attempt++) {
    try {
      return await decide(chat);
    } catch (error) {
      if ((error as { code?: unknown }).code !== SERIALIZATION_FAILURE || attempt === 5) throw error;
    }
  }
}

async function decide({ threadId, userId, orgId }: ChatUpload): Promise<UploadPlace> {
  const client = await getPostgresAsyncPool(getPostgresConnectionString()).connect();
  let held = true;
  async function release(error?: unknown) {
    if (!held) return;
    held = false;
    // A timed-out query may still have an answer pending on this connection.
    const cause = error instanceof Error && error.cause instanceof Error ? error.cause : error;
    const usable = !(cause instanceof Error && cause.message === "Query read timeout");
    // This transaction writes nothing, so there is nothing to commit.
    const ended = usable && (await client.query("ROLLBACK").then(() => true, () => false));
    client.release(!ended);
  }
  async function rows<Row extends object>(text: string, values: unknown[]) {
    return (await client.query<Row>(text, values)).rows;
  }

  async function mayWriteInTeam(teamId: string) {
    const member = await rows(
      `SELECT 1 FROM public."teamMember" tm JOIN public."team" t ON t.id = tm."teamId"
        WHERE t.id = $1 AND t."organizationId" = $2 AND tm."userId" = $3 FOR SHARE`,
      [teamId, orgId, userId],
    );
    if (member.length === 0) throw refused();
  }

  async function mayWriteInProject(projectId: string) {
    const [project] = await rows<WritableProjectRow>(
      `SELECT id, archived_at AS "archivedAt" FROM "${schema}"."projects"
        WHERE id = $1 AND (organization_id = $2 OR organization_id IS NULL) FOR SHARE`,
      [projectId, orgId],
    );
    if (!project) throw refused();
    const teams = await rows<{ id: string }>(
      `SELECT t.id FROM public."teamMember" tm JOIN public."team" t ON t.id = tm."teamId"
        WHERE tm."userId" = $1 AND t."organizationId" = $2 FOR SHARE`,
      [userId, orgId],
    );
    await rows(
      `SELECT 1 FROM "${schema}"."project_access"
        WHERE project_id = $1 AND (principal_user_id = $2 OR principal_org_id = $3
          OR principal_team_id = ANY($4::text[]) OR principal_level = 'workspace') FOR SHARE`,
      [projectId, userId, orgId, teams.map((team) => team.id)],
    );
    await rows(
      `SELECT 1 FROM "${schema}"."project_co_owners" WHERE project_id = $1 AND user_id = $2 FOR SHARE`,
      [projectId, userId],
    );
    const [user] = await rows<{ role: string | null }>(
      `SELECT role FROM public."user" WHERE id = $1 FOR SHARE`, [userId],
    );
    const grants = await resolveActorGrantsForUserInOrg(userId, orgId, drizzle(client));
    assertProjectWritableForRow(
      { ...grants, platformRole: isPlatformAdmin({ user }) ? "platform_admin" : "member" }, project, "write",
    );
  }

  try {
    await client.query("BEGIN ISOLATION LEVEL REPEATABLE READ");
    await rows(`SELECT 1 FROM public."member" WHERE "userId" = $1 AND "organizationId" = $2 FOR SHARE`, [userId, orgId]);
    // A chat the person may not see is answered like one that does not exist.
    // A team chat normally has no org_id: its team names the organization.
    const [chat] = await rows<SharedWith>(
      `SELECT ${SHARED_WITH} FROM "${schema}"."assistant_threads" c
        WHERE c.id = $1
          AND (c.org_id IS NULL OR c.org_id = $3)
          AND (NULLIF(c.owner_user_id, '') IS NULL OR c.owner_user_id = $2)
          AND CASE WHEN NULLIF(c.team_id, '') IS NULL
            THEN c.owner_user_id = $2 AND c.org_id = $3
            ELSE EXISTS (
              SELECT 1 FROM public."team" t
              JOIN public."member" m ON m."organizationId" = t."organizationId"
              WHERE t.id = c.team_id AND t."organizationId" = $3 AND m."userId" = $2
            )
          END`,
      [threadId, userId, orgId],
    );
    if (chat?.project_id) await mayWriteInProject(chat.project_id);
    else if (chat?.team_id) await mayWriteInTeam(chat.team_id);
    else await release();

    const [ownerLevel, ownerId] = chat?.project_id
      ? ["project", chat.project_id]
      : chat?.team_id ? ["team", chat.team_id] : ["user", userId];
    const owner = deriveScopeOwnership({ ownerLevel, ownerId, orgId });
    if (!owner) throw refused();
    return { owner, unmoved: chat && unmoved(threadId, chat), release: () => release() };
  } catch (error) {
    await release(error);
    throw error;
  }
}

function unmoved(threadId: string, chat: SharedWith) {
  return {
    text: `WITH now AS (SELECT ${SHARED_WITH} FROM "${schema}"."assistant_threads" c WHERE c.id = $1 FOR SHARE)
SELECT 1 / CASE WHEN (SELECT project_id FROM now) IS NOT DISTINCT FROM $2::text
  AND (SELECT team_id FROM now) IS NOT DISTINCT FROM $3::text THEN 1 ELSE 0 END`,
    values: [threadId, chat.project_id, chat.team_id],
  };
}
