// Chat-thread tenant-access store (vertical slice extracted from
// src/lib/database.ts). The legacy `chat_threads` JSON "sync" table has NO
// org_id column, so authorization is derived from each thread payload's own
// `ownerUserId` / `teamId` fields plus the trusted auth-derived actor. This
// module owns the tenant-scoped reads/predicates used by the authenticated chat
// HTTP routes; the pure allow/deny decision lives in
// `src/lib/chat-thread-access.ts` and is applied by the route.
//
// Imports only SYNC LEAF primitives (postgres-sync / postgres-config /
// postgres-schema-init) and the SQL builder of drizzle, and inlines a local JSON
// parse, so it never reaches an async-root module. `readChatForFile` runs on a
// connection that its caller gives.
import { sql } from "drizzle-orm";
import { runPostgresQueriesSync } from "@/lib/postgres-sync";
import type { AuthReadExecutor } from "@/lib/better-auth-db";
import { getPostgresConnectionString, postgresSchema } from "@/lib/postgres-config";
import { ensurePostgresSchema } from "@/lib/postgres-schema-init";
import { getAssistantThread, reconstructThreadPayload } from "@/lib/assistant-thread-store";
import { LAST_CHAT_MESSAGES, lastChatMessagesSql } from "@/lib/chat-thread-access";

/**
 * May `actorUserId` access team `teamId`'s chat thread? A team chat is visible
 * to every member of the ORGANIZATION that owns the team — matching the product
 * model in `fetchUserTeams` (packages/chat/src/actions.ts), which lists a team
 * for a user when they hold a direct `teamMember` row OR any membership in the
 * team's org (an org owner who has not joined the team can still open its chat).
 * Org membership is therefore the correct tenant boundary: a user who is NOT a
 * member of the team's org is denied (closing the cross-tenant hole), while
 * same-org members keep the access the UI already grants them.
 *
 * Better Auth shape: `public."team" (id, organizationId)` joined to
 * `public."member" (organizationId, userId)`.
 */
function isActorMemberOfTeamOrg(teamId: string, actorUserId: string): boolean {
  const [memberRes] = runPostgresQueriesSync({
    connectionString: getPostgresConnectionString(),
    queries: [
      {
        text: `SELECT 1
               FROM public."team" t
               JOIN public."member" m ON m."organizationId" = t."organizationId"
               WHERE t.id = $1
                 AND m."userId" = $2
               LIMIT 1`,
        values: [teamId, actorUserId],
      },
    ],
  });
  return Boolean(memberRes?.rows && memberRes.rows.length > 0);
}

export type ChatThreadAccessInputs = {
  ownerUserId: string | null;
  teamId: string | null;
  isActorTeamMember: boolean;
};

/**
 * Tenant-safe single-thread loader for the authenticated HTTP read path
 * (GET /api/chat/thread/[threadId]).
 *
 * Fetches the payload and, only on the branch that needs it, resolves the
 * actor's membership in the team's owning org, returning the raw inputs. The
 * pure decision itself lives in `evaluateChatThreadAccess`
 * (src/lib/chat-thread-access.ts); the route applies it (which keeps the
 * decision helper unit-testable without a database).
 *
 * Returns `null` only when the row does not exist; access is decided by the
 * caller so a denial can be surfaced as a 404 (existence not disclosed).
 */
export function loadChatThreadForActorAccess(input: {
  threadId: string;
  actorUserId: string;
  isPlatformAdmin: boolean;
}): ChatThreadAccessInputs | null {
  // PR2 CUTOVER (cinatra#1037 P5.6): the ownership axes come from the structured
  // mirror (getAssistantThread), NOT the legacy chat_threads.payload. A missing
  // mirror row is "absent" (caller surfaces a 404, existence not disclosed).
  const thread = getAssistantThread(input.threadId);
  if (!thread) return null;
  const ownerUserId = thread.ownerUserId;
  const teamId = thread.teamId;

  // Resolve team membership only on the branch that consults it (team-owned,
  // non-admin, non-owner), so the DB round-trip is avoided everywhere else. The
  // truthy guards narrow teamId to non-null for the lookup call.
  let isActorTeamMember = false;
  if (!input.isPlatformAdmin && !ownerUserId && teamId) {
    isActorTeamMember = isActorMemberOfTeamOrg(teamId, input.actorUserId);
  }

  return { ownerUserId, teamId, isActorTeamMember };
}

export type ChatForFile = ChatThreadAccessInputs & {
  orgId: string | null;
  projectId: string | null;
  /** The project that `projectId` names, or `null` if it is not stored. */
  project: { id: string; orgId: string | null; archivedAt: Date | string | null } | null;
  /** Is the actor a platform administrator now? */
  isPlatformAdmin: boolean;
  /** May the actor write for the team of the chat in the active organization? */
  mayWriteForTeam: boolean;
  /** The last messages, or none if they may not go with a file of this actor. */
  messages: Array<Record<string, unknown>>;
};

/**
 * The chat that a file is added in: its place, the rights of the actor in it and the
 * messages that may go with the file, or `null` if no such chat is stored.
 *
 * ONE statement, so all of it is one state of the database, the role of the actor
 * included: a caller names the person, never a right of theirs. It runs on `exec`,
 * the caller's transaction, which reads the grants of a project beside it. It reads
 * the messages only for the actor's own chat in the active organization and for the
 * chat of a team that the actor sees and may write for. The file of a project
 * carries none, because a project is open to more people than the chat; neither does
 * a chat with an id that the signals of the file cannot hold. As in the
 * loader above, the caller decides with `evaluateChatThreadAccess` whether the actor
 * sees the chat.
 */
export async function readChatForFile(
  input: { threadId: string; actorUserId: string; activeOrgId: string },
  exec: AuthReadExecutor,
): Promise<ChatForFile | null> {
  ensurePostgresSchema();
  const { threadId, actorUserId, activeOrgId } = input;
  const schema = postgresSchema.replaceAll('"', '""');
  const table = (name: string) => sql.raw(`"${schema}"."${name}"`);
  const { rows } = await exec.execute(sql`
    SELECT chat.owner_user_id, chat.team_id, chat.org_id, chat.project_id,
           project.id AS found_project_id, project.organization_id AS project_org_id, project.archived_at,
           person.is_admin, team.sees, team.writes,
           CASE WHEN ${threadId.length <= LAST_CHAT_MESSAGES.threadIdChars} AND chat.project_id IS NULL AND (
             (chat.owner_user_id = ${actorUserId} AND chat.org_id = ${activeOrgId})
             OR (chat.owner_user_id IS NULL AND (team.sees OR person.is_admin) AND team.writes)
           ) THEN ${sql.raw(lastChatMessagesSql({ schema, threadId: "chat.id" }))} END AS messages
    FROM ${table("assistant_threads")} chat
    LEFT JOIN ${table("projects")} project ON project.id = chat.project_id
    CROSS JOIN LATERAL (
      -- One text with commas, read as by isPlatformAdmin (src/lib/auth-session.ts).
      SELECT EXISTS (
        SELECT 1 FROM public."user" u
        WHERE u.id = ${actorUserId} AND u.role ~ '(^|,)[[:space:]]*admin[[:space:]]*(,|$)'
      ) AS is_admin
    ) person
    CROSS JOIN LATERAL (
      SELECT
        EXISTS (
          SELECT 1 FROM public."team" t
          JOIN public."member" m ON m."organizationId" = t."organizationId"
          WHERE t.id = chat.team_id AND m."userId" = ${actorUserId}
        ) AS sees,
        EXISTS (
          SELECT 1 FROM public."team" t
          WHERE t.id = chat.team_id AND t."organizationId" = ${activeOrgId}
            AND (person.is_admin OR EXISTS (
              SELECT 1 FROM public."teamMember" tm WHERE tm."teamId" = t.id AND tm."userId" = ${actorUserId}
            ))
        ) AS writes
    ) team
    WHERE chat.id = ${threadId}`);
  const row = rows[0] as
    | {
        owner_user_id: string | null;
        team_id: string | null;
        org_id: string | null;
        project_id: string | null;
        found_project_id: string | null;
        project_org_id: string | null;
        archived_at: Date | string | null;
        is_admin: boolean;
        sees: boolean;
        writes: boolean;
        messages: Array<Record<string, unknown>> | null;
      }
    | undefined;
  if (!row) return null;
  return {
    ownerUserId: row.owner_user_id,
    teamId: row.team_id,
    orgId: row.org_id,
    projectId: row.project_id,
    project: row.found_project_id
      ? { id: row.found_project_id, orgId: row.project_org_id, archivedAt: row.archived_at }
      : null,
    isPlatformAdmin: row.is_admin,
    isActorTeamMember: row.sees,
    mayWriteForTeam: row.writes,
    messages: row.messages ?? [],
  };
}

/**
 * Raw payload read for a chat thread by id, WITHOUT authorization — for
 * SERVER-INTERNAL consumers that already hold a verified identity for the
 * thread (the chat-capture detection job re-reads the persisted turn text it
 * was enqueued for, keyed by the ledger-claimed (thread, turn); cinatra#1367).
 * Never expose through a route without an access decision.
 */
export function readChatThreadPayloadById(
  threadId: string,
): ({ id: string } & Record<string, unknown>) | null {
  // PR2 CUTOVER (cinatra#1037 P5.6): reconstruct the payload from the structured
  // store (assistant_threads + durable assistant_turns.content) instead of the
  // legacy chat_threads.payload. A pre-cutover / content-less thread
  // reconstructs to null. Still authorization-free — server-internal callers
  // (chat-capture) already hold a verified (thread, turn) identity.
  const payload = reconstructThreadPayload(threadId);
  if (!payload || typeof payload.id !== "string") return null;
  return payload as { id: string } & Record<string, unknown>;
}

/**
 * Raw ownership-axis lookup for a chat thread by id. Returns the persisted
 * `ownerUserId` / `teamId` (or `null` when the row does not exist) WITHOUT any
 * authorization — the write path (POST /api/assistants/threads) uses this to decide
 * overwrite authorization from the EXISTING row rather than from client-supplied
 * body fields (so the body can never spoof ownership). Distinguishing "missing"
 * from "unauthorized" is intentional here: a missing row is a create, a present
 * row's owner/team axes gate the update.
 */
export function readChatThreadOwnershipById(
  threadId: string,
): { ownerUserId: string | null; teamId: string | null } | null {
  // PR2 CUTOVER (cinatra#1037 P5.6): ownership axes from the structured mirror,
  // NOT chat_threads.payload. A missing mirror row is null == "create" for the
  // write path (POST /api/assistants/threads decides overwrite authz from the
  // EXISTING row; a null result means there is nothing to overwrite yet).
  const thread = getAssistantThread(threadId);
  if (!thread) return null;
  return { ownerUserId: thread.ownerUserId, teamId: thread.teamId };
}

/**
 * Same tenant-scoped predicate as the reader, for the chat-save write path: a
 * caller may only write a team-owned thread when they are a member of the
 * team's owning organization (matching the read-side visibility).
 */
export function isActorTeamMemberForChat(
  teamId: string,
  actorUserId: string,
): boolean {
  ensurePostgresSchema();
  return isActorMemberOfTeamOrg(teamId, actorUserId);
}
