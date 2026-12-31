// ---------------------------------------------------------------------------
// THE ASSISTANT DELIVERY SEAM (cinatra#2815 S3, epic #2812).
//
// An assignment made for an assistant on a scope page used to reach nothing:
// the assistant execution branch derived required, declared-edge and
// personal-delta members only. This is the missing channel — and it is
// deliberately the SAME channel the agent-run path uses, not a parallel one:
//
//   * the same per-scope assignment store,
//   * the same resolution-time assignability REVALIDATION,
//   * the same effective-5 chain (project -> user -> team(s) -> organization ->
//     workspace) over an IMMUTABLE snapshot,
//   * the same injection ceiling of 8, applied by the injection contract above.
//
// The only thing that differs is WHERE the snapshot comes from: an agent run
// carries its own, an assistant turn resolves the THREAD's. It resolves through
// the thread id the surface vetted as the session — never through
// `assistant_threads.project_id`, which is mutable, and never through the live
// membership of the person typing. The stored project counts only while that
// person can read it.
//
// ASSISTANTS TAKE NO CONTEXT ARTIFACTS. There is no artifact read here and the
// injection contract has no context port, so there is no path for one to arrive
// through; the epic's "assistants Skills-only" line holds structurally rather
// than by discipline.
//
// FAIL-CLOSED, NEVER FATAL — the same posture as the agent tier it delegates
// to: every arm that cannot prove a set yields the EMPTY one and the turn
// proceeds. A conversation that loses its assigned skills is degraded; a
// conversation that ENDS because a thread row was briefly unreadable is an
// outage.
// ---------------------------------------------------------------------------
import "server-only";

import { parseAssignmentScopeSnapshot } from "@cinatra-ai/agents/assignment-scope-snapshot";
import { resolveAssignedSkillTier } from "@/lib/agent-assigned-skills-injection";
import { resolveActorGrantsForUserInOrg } from "@/lib/auth-session";
import { AuthzError } from "@/lib/authz/errors";
import { runPostgresQueriesSync } from "@/lib/postgres-sync";
import { getPostgresConnectionString, postgresSchema } from "@/lib/postgres-config";
import { ensurePostgresSchema } from "@/lib/postgres-schema-init";
import { assertProjectReadAccess } from "@/lib/sealed-room";

// ---------------------------------------------------------------------------
// The THREAD's frozen assignment scopes, as a read (cinatra#2815 S3, epic
// #2812).
//
// `assistant_threads.assignment_scope_snapshot` is the immutable twin of
// `agent_runs.assignment_scope_snapshot`: the scopes a conversation was created
// under, decided ONCE. It exists because `assistant_threads.project_id` is
// MUTABLE — a person can move a thread into another project, and if assignment
// scope were read from that column the move would silently re-point the
// conversation at skills nobody gave it. So this read never touches that
// column, and the delivery seam never reads anything else.
//
// It lives HERE rather than as one more function on the assistant-thread store
// for two reasons: the store is a large sync module every chat surface reaches
// and this read is wanted on the assistant DELIVERY path only, and the four
// route graphs that reach this seam have locked module counts which may only
// ever shrink — so the seam and the one read it needs are one module, not two.
// It uses exactly the thread store's own sync primitives, so it is callable
// from the same places.
//
// Returns the RAW payload. The version rule, the shape rule and the sole legacy
// fallback belong to `@cinatra-ai/agents/assignment-scope-snapshot`, and a
// second interpretation here would be a second authority.
// ---------------------------------------------------------------------------
export type ThreadAssignmentScope = {
  /** The raw `assignment_scope_snapshot` payload, or null when the row carries none. */
  snapshot: unknown;
  /** The thread's own organization — the legacy fallback's organization floor. */
  orgId: string | null;
};

/**
 * Read one thread's frozen assignment scopes, or `null` when there is no such
 * thread.
 *
 * NEVER THROWS. The assistant delivery seam is fail-closed: a thread read that
 * fails must degrade a turn's assigned skills, not end the conversation. `null`
 * therefore means "this build cannot vouch for any scope here", which the chain
 * resolves to its narrowest answer.
 */
export function readThreadAssignmentScope(
  threadId: string,
  preview?: (row: { owner_user_id: string | null; org_id: string | null }) => string | null,
): ThreadAssignmentScope | null {
  // The id is used exactly as the caller checked it. A changed id could name a
  // thread that nobody checked.
  if (typeof threadId !== "string" || threadId === "") return null;
  try {
    ensurePostgresSchema();
    const schema = postgresSchema.replaceAll('"', '""');
    const [res] = runPostgresQueriesSync({
      connectionString: getPostgresConnectionString(),
      queries: [
        {
          text: `SELECT assignment_scope_snapshot, org_id, owner_user_id,
                        assignment_scope_snapshot IS NULL AS can_freeze
                   FROM "${schema}"."assistant_threads" WHERE id = $1 LIMIT 1`,
          values: [threadId],
        },
      ],
    });
    const row = res?.rows?.[0] as Record<string, unknown> | undefined;
    if (!row) return null;
    const orgId =
      typeof row.org_id === "string" && row.org_id.trim() !== "" ? row.org_id : null;
    // SQL NULL and JSON null both decode to null. Only SQL NULL permits a freeze.
    const snapshot = preview && row.can_freeze === true
      ? preview({
          owner_user_id: typeof row.owner_user_id === "string" ? row.owner_user_id : null,
          org_id: orgId,
        })
      : row.assignment_scope_snapshot;
    return { snapshot, orgId };
  } catch (err) {
    console.warn(
      "[assistant-assignment-scope] thread scope read failed — the delivery seam " +
        "resolves its narrowest answer (fail-closed); the turn proceeds. cause:",
      err instanceof Error ? err.message : err,
    );
    return null;
  }
}

export type AssistantAssignedSkillsDeps = {
  /** The thread's frozen scopes. Default = the real (fail-closed) read. */
  readThreadScope?: (threadId: string) => ThreadAssignmentScope | null;
  /** The shared assigned-skill tier. Default = the real one. NEVER re-derived. */
  resolveTier?: typeof resolveAssignedSkillTier;
  /** The person's current grants in one organization. Default = the real read. */
  readGrants?: typeof resolveActorGrantsForUserInOrg;
};

/** The person whose turn it is. */
type TurnPerson = { userId: string; platformRole: "platform_admin" | "member" };

/**
 * The stored scopes, without the project unless the person can read it now.
 * A read of the grants that fails leaves the project out too; the other scopes
 * stay as they were stored.
 */
async function scopesForPerson(
  snapshot: unknown,
  { userId, platformRole }: TurnPerson,
  readGrants: typeof resolveActorGrantsForUserInOrg,
): Promise<unknown> {
  const scopes = parseAssignmentScopeSnapshot(snapshot);
  if (!scopes?.projectId) return snapshot;
  const { projectId, ...others } = scopes;
  try {
    const projectGrants =
      platformRole === "platform_admin" ? [] : (await readGrants(userId, scopes.orgId)).projectGrants;
    assertProjectReadAccess({ projectGrants, platformRole }, projectId);
    return snapshot;
  } catch (err) {
    if (!(err instanceof AuthzError)) {
      console.warn(
        "[assistant-assignment-scope] the person's rights could not be read; the turn " +
          "proceeds without the project's skills. cause:",
        err instanceof Error ? err.message : err,
      );
    }
    return others;
  }
}

/**
 * The assigned skill ids one assistant turn receives.
 *
 * `agentId` is the assistant's own package, read from its own record
 * (`AssistantRuntimeConfig.assistantPackageName`): already the key the
 * assignments are stored under. It is therefore handed to the tier as
 * resolved. The tier's own lookup turns a run's raw agent reference into a
 * package through the INSTALLED agents, and the built-in assistant is not one
 * of them (its boot-seeded record is a draft with no install row), so that
 * lookup would refuse the very name its settings page writes.
 *
 * `sessionId` is the session the surface vetted. When it names a durable thread
 * the thread's frozen snapshot is what the chain walks; when it names a
 * per-turn binding (the runtime mints one when the surface bound no thread)
 * there is no thread and therefore no snapshot, and the chain resolves its
 * narrowest answer rather than inventing scopes for a conversation that has
 * none. That is the same rule the run path applies to an unattributable
 * dispatch.
 *
 * `userId` and `platformRole` are the person whose turn it is: the skills of
 * the stored project are offered only while this person can read the project.
 */
export async function resolveAssistantAssignedSkillIds(
  input: { agentId: string; sessionId: string } & TurnPerson,
  deps: AssistantAssignedSkillsDeps = {},
): Promise<string[]> {
  // Blank names are refused; every other id goes on exactly as it was checked.
  const { agentId, sessionId } = input;
  if (!agentId?.trim() || !sessionId?.trim()) return [];

  const scope = (deps.readThreadScope ?? readThreadAssignmentScope)(sessionId);
  const snapshot = await scopesForPerson(
    scope?.snapshot,
    input,
    deps.readGrants ?? resolveActorGrantsForUserInOrg,
  );

  const outcome = await (deps.resolveTier ?? resolveAssignedSkillTier)(agentId, null, {
    resolveAgentPackage: async () => ({ ok: true, packageName: agentId, via: "exact" }),
    runScope: {
      snapshot: snapshot ?? undefined,
      // The thread's own organization is the fallback's organization floor —
      // the one layer every conversation in this instance has always had. It is
      // read from the SAME row as the snapshot, so a thread cannot end up
      // floored on an organization it does not belong to.
      durableOrgId: scope?.orgId ?? null,
    },
  });
  return outcome.skillIds;
}
