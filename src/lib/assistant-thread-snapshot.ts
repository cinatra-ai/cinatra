import "server-only";

import {
  mapAssistantThreadRow,
  mapAssistantThreadSummaryRow,
  readerIsAdmitted,
  RESERVED_LEGACY_MIRROR_TURN_ID_PREFIX,
  schemaIdent,
  threadContentQueries,
  threadPayloadFromRows,
  threadRowQuery,
  UUID_RE,
  type AssistantThread,
  type AssistantThreadSummary,
  type ThreadReader,
} from "@/lib/assistant-thread-store";
import { getPostgresAsyncPool, runPostgresQueriesAsync } from "@/lib/postgres-async";
import { getPostgresConnectionString } from "@/lib/postgres-config";
import { ensurePostgresSchema } from "@/lib/postgres-schema-init";

/**
 * ONE thread for ONE reader (cinatra#7807). The permission is asked about the row
 * whose messages are returned: in one `REPEATABLE READ` transaction the row is
 * read, the reader's rule is asked about it, and only after a yes are the
 * messages read, from the same snapshot.
 *
 * Returns null for a thread that is absent, refused or without durable content.
 */
export async function readAssistantThreadSnapshot(
  threadId: string,
  reader: ThreadReader,
): Promise<Record<string, unknown> | null> {
  ensurePostgresSchema();
  const schema = schemaIdent();
  const client = await getPostgresAsyncPool(getPostgresConnectionString()).connect();
  const run = async (query: { text: string; values: unknown[] }) =>
    (await client.query(query.text, query.values)).rows as Array<Record<string, unknown>>;
  try {
    await client.query("BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY");
    const [row] = await run(threadRowQuery(schema, threadId, reader));
    let payload: Record<string, unknown> | null = null;
    if (row && readerIsAdmitted(reader, row)) {
      const [turns, pause] = threadContentQueries(schema, threadId);
      payload = threadPayloadFromRows(row, await run(turns), await run(pause));
    }
    await client.query("COMMIT");
    client.release();
    return payload;
  } catch (error) {
    // Destroying the client ends the open transaction with it.
    client.release(true);
    throw error;
  }
}

// ---------------------------------------------------------------------------
// The lists of chats and the read of a chat by its id (cinatra#9008). They are
// awaited, because a synchronous read stops the whole server until it is answered
// or its time limit ends. While a snapshot above is open, a second process that
// starts wants to alter the table and waits for the snapshot; a synchronous read
// then waits behind that process, and the stopped server cannot end its own
// snapshot, so all of them stand still until the limit.
// ---------------------------------------------------------------------------

async function rowsOf(query: { text: string; values: unknown[] }): Promise<Array<Record<string, unknown>>> {
  ensurePostgresSchema();
  const [result] = await runPostgresQueriesAsync({
    connectionString: getPostgresConnectionString(),
    queries: [query],
  });
  return result?.rows ?? [];
}

/** A thread is listed only when it has a stored message: at least one turn of the
 *  legacy mirror with content, the rule of `listAssistantThreadIdsWithDurableContent`. */
const hasDurableContent = (schema: string) => `EXISTS (
        SELECT 1 FROM "${schema}"."assistant_turns" tt
        WHERE tt.thread_id = at.id
          AND tt.content IS NOT NULL
          AND tt.run_id IS NULL
          AND tt.id LIKE '${RESERVED_LEGACY_MIRROR_TURN_ID_PREFIX}%')`;

const SUMMARY_COLUMNS =
  "at.id, at.owner_user_id, at.team_id, at.origin, at.title, at.assistant_package, at.instance_id, at.title_slug, at.created_at, at.updated_at";

/** List the durable-content thread SUMMARIES owned by one user within one org
 *  (cinatra#1037 P5.6 PR2 CUTOVER) — the structured replacement for the flat
 *  /chat list's `readChatThreadsFromDatabase()` scan on the #134 org+owner
 *  audience seam (handleListAssistantThreads / users/[userId] / fetchChatThreads).
 *  Scoped in BOTH axes via the structured mirror's `org_id` + `owner_user_id`
 *  anchors (chat_threads carries neither): only rows the caller OWNS AND anchored
 *  to the acting org. A person's own thread that names a team is listed with
 *  `forOwner` only (cinatra#7807): where its org anchor is the acting org, or,
 *  without an anchor, where the team's organization is. The person's chat
 *  lists ask for that; the profile box does not. Excludes
 *  PRE-CUTOVER threads — a thread is listable iff it
 *  has >=1 legacy-mirror content turn (`hasDurableContent`). Team threads
 *  (owner_user_id NULL, team_id set) never enter an owner-scoped list. Ordered
 *  createdAt DESC to match the PINNED legacy sidebar ordering (#1037 PR2). */
export async function listAssistantThreadSummariesForOwnerInOrg(
  orgId: string,
  ownerUserId: string,
  limit = 200,
  { forOwner = false }: { forOwner?: boolean } = {},
): Promise<AssistantThreadSummary[]> {
  const schema = schemaIdent();
  const rows = await rowsOf({
    text: `SELECT ${SUMMARY_COLUMNS}
      FROM "${schema}"."assistant_threads" at
      WHERE at.owner_user_id = $2
        AND ((at.org_id = $1 AND ($4::boolean OR at.team_id IS NULL))
             OR ($4::boolean AND at.org_id IS NULL AND at.team_id IN
                 (SELECT t.id FROM public."team" t WHERE t."organizationId" = $1)))
        AND ${hasDurableContent(schema)}
      ORDER BY at.created_at DESC, at.id
      LIMIT $3`,
    values: [orgId, ownerUserId, limit, forOwner],
  });
  return rows.map(mapAssistantThreadSummaryRow);
}

/** The threads in a platform administrator's own list: their own, of every
 *  organization and with or without a team, and those without an owner, except a
 *  team's. No owner is null or the empty string; blanks count as somebody, as in
 *  `evaluateChatThreadAccess`. Another person's thread is never read. No limit. */
export async function listAssistantThreadSummariesForAdmin(adminUserId: string): Promise<AssistantThreadSummary[]> {
  const schema = schemaIdent();
  const rows = await rowsOf({
    text: `SELECT ${SUMMARY_COLUMNS}
      FROM "${schema}"."assistant_threads" at
      WHERE (at.owner_user_id = $1
             OR (COALESCE(at.owner_user_id, '') = '' AND COALESCE(at.team_id, '') = ''))
        AND ${hasDurableContent(schema)}
      ORDER BY at.created_at DESC, at.id`,
    values: [adminUserId],
  });
  return rows.map(mapAssistantThreadSummaryRow);
}

/**
 * Resolve a thread by its durable id, scoped to the EXACT container
 * (assistantPackage, instanceId) — the /chat route guard's pre-slug fallback
 * (cinatra#2562): a thread is addressable by id before its title-slug mints,
 * so `pushChatUrl` builds `/chat/<vendor>/<slug>/[<instance>/]<id>` in that
 * window, and the guard tries this lookup FIRST (before the slug lookup — see
 * the allocator note in `assistant-thread-store.ts` on why id-first is safe: no
 * stored title_slug is ever UUID-shaped, so this only ever matches a real id).
 * Container-scoped
 * so an id belonging to a different assistant/instance never resolves as
 * though this route addressed it — mirrors `getAssistantThreadBySlug`'s
 * scoping. Returns null for a non-UUID-shaped value (checked before touching
 * the database — a non-UUID param would otherwise throw a Postgres "invalid
 * input syntax for type uuid" error), an absent thread, or a container
 * mismatch. No authorization beyond the container match — the caller applies
 * the actor's audience/thread-access policy exactly like the slug lookup.
 */
export async function getAssistantThreadByIdInContainer(
  assistantPackage: string | null,
  instanceId: string | null,
  threadId: string,
): Promise<AssistantThread | null> {
  if (!UUID_RE.test(threadId)) return null;
  const [row] = await rowsOf(threadRowQuery(schemaIdent(), threadId));
  if (!row) return null;
  const thread = mapAssistantThreadRow(row);
  if ((thread.assistantPackage ?? null) !== (assistantPackage ?? null)) return null;
  if ((thread.instanceId ?? null) !== (instanceId ?? null)) return null;
  return thread;
}
