import "server-only";

import {
  IMPLICIT_DEFAULT_ASSISTANT_PACKAGE,
  isContainerSlugUniqueViolation,
  isImplicitDefaultThreadEligible,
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
  type UnboundThreadActor,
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
// The lists of chats and the reads of a chat by its address (cinatra#9008). They are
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

/**
 * Resolve a thread by its container-scoped title-slug (cinatra#1878 W3) — the
 * read the /chat route uses to turn `/chat/<vendor>/<slug>/[<instance>/]<slug>`
 * back into the durable thread id. The container is `(assistantPackage,
 * instanceId?)`; NULL package/instance collapse to '' exactly like the unique
 * index, so the lookup key matches the mint key. No authorization — the caller
 * applies the actor's audience/thread-access policy (the route guard + the
 * downstream authorized thread load). Returns the thread, or null when no thread
 * in that container carries the slug.
 */
export async function getAssistantThreadBySlug(
  assistantPackage: string | null,
  instanceId: string | null,
  titleSlug: string,
): Promise<AssistantThread | null> {
  const [row] = await rowsOf({
    text: `SELECT id, assistant_user_id, owner_user_id, org_id, project_id, team_id, origin, title, context_id, assistant_package, instance_id, title_slug, created_at, updated_at
           FROM "${schemaIdent()}"."assistant_threads"
           WHERE COALESCE(assistant_package, '') = COALESCE($1, '')
             AND COALESCE(instance_id, '') = COALESCE($2, '')
             AND title_slug = $3
           LIMIT 1`,
    values: [assistantPackage, instanceId, titleSlug],
  });
  return row ? mapAssistantThreadRow(row) : null;
}

// The lookups of an UNBOUND chat, and its repair. Which chat is eligible is decided in
// assistant-thread-store.ts (`isImplicitDefaultThreadEligible`, cinatra#2642).

/**
 * Resolve an UNBOUND thread the ACTOR OWNS by its durable id, as though it sat
 * in the implicit-default container (cinatra#2642). READ-ONLY. Returns null for
 * a non-UUID-shaped value (checked before touching the database, exactly like
 * `getAssistantThreadByIdInContainer`), an absent row, or a row failing
 * {@link isImplicitDefaultThreadEligible}.
 */
export async function getOwnedUnboundAssistantThreadById(
  threadId: string,
  actor: UnboundThreadActor,
): Promise<AssistantThread | null> {
  if (!UUID_RE.test(threadId)) return null;
  const [row] = await rowsOf(threadRowQuery(schemaIdent(), threadId));
  if (!row) return null;
  const thread = mapAssistantThreadRow(row);
  return isImplicitDefaultThreadEligible(thread, actor) ? thread : null;
}

/**
 * The title-slug twin of {@link getOwnedUnboundAssistantThreadById}: resolve an
 * UNBOUND thread the ACTOR OWNS by its `title_slug` (cinatra#2642). READ-ONLY.
 *
 * This class is real: `createAssistantThread` mints a slug at insert whenever a
 * title is supplied (the MCP `assistant_send` path does), while NOTHING on the
 * /chat path ever writes `assistant_package` — so a slugged-but-unbound row is
 * addressed by the client at its slug and was 404-hidden by the exact-container
 * slug lookup.
 *
 * The empty string is NOT a slug (it addresses nothing) and never matches.
 * Ordered LAST by the route guard, so an EXPLICITLY bound thread owning the
 * same slug in the default container always wins the segment.
 */
export async function getOwnedUnboundAssistantThreadBySlug(
  titleSlug: string,
  actor: UnboundThreadActor,
): Promise<AssistantThread | null> {
  if (!titleSlug) return null;
  const [row] = await rowsOf({
    text: `SELECT id, assistant_user_id, owner_user_id, org_id, project_id, team_id, origin, title, context_id, assistant_package, instance_id, title_slug, created_at, updated_at
           FROM "${schemaIdent()}"."assistant_threads"
           WHERE title_slug = $1
             AND COALESCE(assistant_package, '') = ''
             AND COALESCE(instance_id, '') = ''
             AND COALESCE(team_id, '') = ''
             AND owner_user_id = $2
           ORDER BY updated_at DESC, id
           LIMIT 1`,
    values: [titleSlug, actor.userId],
  });
  if (!row) return null;
  const thread = mapAssistantThreadRow(row);
  // Re-apply the PURE decision on the mapped row — defense-in-depth against
  // predicate drift between this SQL and the decision table (the same
  // belt-and-braces the visible-thread list read uses).
  return isImplicitDefaultThreadEligible(thread, actor) ? thread : null;
}

/**
 * Make an eligible unbound thread's IMPLICIT default binding EXPLICIT
 * (cinatra#2642) — the repair half of the alias above.
 *
 * BEST-EFFORT BY CONTRACT. Resolution never depends on it: the two lookups
 * above already address the row read-only, so a failed/raced/refused repair
 * strands nothing. That is what lets this run on a GET render at all — a
 * prefetched or retried render performs an IDEMPOTENT normalization of a row
 * into the container it already logically belongs to, and nothing else.
 *
 * - Takes NO destination package: it writes {@link IMPLICIT_DEFAULT_ASSISTANT_PACKAGE}
 *   and a NULL instance, or nothing.
 * - The full eligibility predicate is RE-ASSERTED in the UPDATE's WHERE clause,
 *   so the write can never outrun a concurrent ownership/binding change (no
 *   TOCTOU window between the read above and this write).
 * - Does NOT bump `updated_at`: a repair is not thread ACTIVITY, and
 *   `updated_at` orders the sidebar/list reads.
 * - EVERY predicate is the SQL twin of {@link isImplicitDefaultThreadEligible},
 *   including its empty-string-is-absent reading of `team_id`/`org_id`, so a row
 *   the pure decision accepts is exactly a row this statement can repair.
 *
 * WHAT THE REPAIR DELIBERATELY CHANGES (codex round-1, MEDIUM — accepted and
 * documented rather than papered over): once the binding is explicit, the row
 * leaves the owner-scoped alias and joins the ORDINARY, container-scoped
 * resolution namespace — where, exactly like every already-bound thread since
 * #1878 W3, route RESOLUTION is not owner-scoped. Another actor in the same
 * assistant audience who addresses that URL therefore gets a resolved route
 * (and, on a slug URL, sees the thread's durable id) instead of a 404, where
 * before the repair the row resolved for nobody at all. That is the platform's
 * established route contract, not a widening of it: the thread's CONTENT stays
 * sealed by the tenant-scoped thread reads (assistant-thread-http.ts), and the
 * repair only puts the row into the state every /chat thread was always meant
 * to be created in. `chat-unbound-thread-repair.integration.test.ts` pins this
 * end-to-end sequence explicitly.
 * - `title_slug = NULLIF(title_slug, '')` normalizes the empty-string slug seen
 *   on rows in the field. '' is not an addressable slug, yet it IS inside the
 *   `WHERE title_slug IS NOT NULL` container-unique index, so two ''-slug rows
 *   repaired into the same container would otherwise collide. A NON-empty slug
 *   is never touched (the slug is stable forever by contract).
 *
 * Returns true iff this call performed the repair.
 */
export async function repairImplicitDefaultThreadBinding(
  threadId: string,
  actor: UnboundThreadActor,
): Promise<boolean> {
  if (!UUID_RE.test(threadId) || !actor.userId) return false;
  try {
    ensurePostgresSchema();
    const schema = schemaIdent();
    const [res] = await runPostgresQueriesAsync({
      connectionString: getPostgresConnectionString(),
      queries: [
        {
          text: `UPDATE "${schema}"."assistant_threads"
                 SET assistant_package = $1,
                     instance_id = NULL,
                     title_slug = NULLIF(title_slug, '')
                 WHERE id = $2
                   AND COALESCE(assistant_package, '') = ''
                   AND COALESCE(instance_id, '') = ''
                   AND COALESCE(team_id, '') = ''
                   AND owner_user_id = $3
                   AND (COALESCE(org_id, '') = '' OR org_id = $4)`,
          values: [IMPLICIT_DEFAULT_ASSISTANT_PACKAGE, threadId, actor.userId, actor.orgId],
        },
      ],
    });
    return (res?.rowCount ?? 0) > 0;
  } catch (err) {
    // A container-slug collision is the one EXPECTED refusal: an explicitly
    // bound thread already owns this slug in the default container (the unique
    // index keys `COALESCE(assistant_package,'')`, so an unbound row and a
    // default-bound row may legally share a slug today). Staying unbound is the
    // correct outcome — the read-only alias still addresses the row, and the
    // bound thread keeps the slug. Anything else is unexpected: surface it in
    // the log (no row data) rather than swallowing it silently.
    if (!isContainerSlugUniqueViolation(err)) {
      console.warn(
        "[assistant-thread-snapshot] implicit-default binding repair failed:",
        err instanceof Error ? err.message : String(err),
      );
    }
    return false;
  }
}
