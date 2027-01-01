import { cache } from "react";
import { headers } from "next/headers";
import { redirect } from "next/navigation";
import { and, eq } from "drizzle-orm";
import { mapMembershipRoleToOrgRole } from "@cinatra-ai/mcp-server/auth-plugins";
import { auth, ensureGoogleAvatarSync, ensureInitialAdminBootstrap, ensureDefaultOrganizationMembership, ensureAssistantBootstrap } from "@/lib/auth";
import { betterAuthDb, betterAuthMembers, readUserIsPlatformAdminStrict } from "@/lib/better-auth-db";
import { notifPerf, notifPerfNote, notifPerfNow } from "@cinatra-ai/notifications/perf-log";
import { CURRENT_PATH_HEADER, buildSignInPath } from "@/lib/auth-redirect-target";

// Run once per server process to seed any missing built-in assistant users
// (currently just @cinatra). Idempotent
// — each seed checks existence first.
let assistantBootstrapDone: Promise<void> | null = null;
function runAssistantBootstrapOnce(): Promise<void> {
  if (!assistantBootstrapDone) {
    assistantBootstrapDone = ensureAssistantBootstrap().catch(() => {
      assistantBootstrapDone = null; // allow retry on next request if it errored
    }) as Promise<void>;
  }
  return assistantBootstrapDone;
}

let __getAuthSessionCalls = 0;

/**
 * Resolve the caller's Better Auth session snapshot from a request's headers.
 * The full computation — `auth.api.getSession()` → the one-shot enrichment
 * (bootstrap / avatar / org default) → the post-enrichment re-get — runs once
 * per request; `getAuthSession` memoizes the returned promise (see below).
 */
async function resolveAuthSessionSnapshot(
  requestHeaders: Awaited<ReturnType<typeof headers>>,
) {
  const __t0 = notifPerfNow();
  void runAssistantBootstrapOnce();
  const __tS1 = notifPerfNow();
  const session = await auth.api.getSession({
    headers: requestHeaders,
  });
  notifPerf("getAuthSession.getSession#1", __tS1);

  if (!session) {
    notifPerf("getAuthSession.TOTAL(noSession)", __t0);
    return session;
  }

  const hasAvatar = Boolean(String(session.user.image ?? "").trim());
  const hasRole = Boolean(String(session.user.role ?? "").trim()) && session.user.role !== "user";
  const hasActiveOrg = Boolean(session.session?.activeOrganizationId);

  if (hasAvatar && hasRole && hasActiveOrg) {
    notifPerf("getAuthSession.TOTAL(fastPath)", __t0);
    return session;
  }

  const __tE = notifPerfNow();
  // The member_org_user_uniq DB constraint enforces one membership
  // row per (organizationId, userId), so correctness no longer depends on
  // ordering; running ensureInitialAdminBootstrap first is belt-and-suspenders
  // for the promote-to-owner UPDATE timing.
  const bootstrapped = hasRole ? false : await ensureInitialAdminBootstrap(session.user.id);
  const [avatarSynced, orgEnsured] = await Promise.all([
    hasAvatar ? Promise.resolve(false) : ensureGoogleAvatarSync(session.user.id),
    hasActiveOrg ? Promise.resolve(false) : ensureDefaultOrganizationMembership(session.user.id),
  ]);
  notifPerf("getAuthSession.enrichment", __tE);

  if (!bootstrapped && !avatarSynced && !orgEnsured) {
    notifPerf("getAuthSession.TOTAL(enrichNoop)", __t0);
    return session;
  }

  const __tS2 = notifPerfNow();
  const reSession = await auth.api.getSession({
    headers: requestHeaders,
  });
  notifPerf("getAuthSession.getSession#2", __tS2);
  notifPerf("getAuthSession.TOTAL(reGet)", __t0);
  return reSession;
}

/**
 * Per-request memo for the session snapshot, keyed on the request's headers
 * object. `next/headers` `headers()` returns the SAME sealed headers instance
 * for the whole request store (its own `CachedHeaders` WeakMap) — in Route
 * Handlers, Server Components, AND Server Actions alike — so that object is a
 * stable, request-unique identity. Entries are collected automatically when the
 * request ends (WeakMap), and concurrent requests carry distinct headers
 * objects, so there is no cross-request leakage.
 *
 * Why not React `cache()`: React's `cache()` only memoizes inside the RSC
 * render tree, where Next installs the cache dispatcher (`ReactSharedInternals.A`).
 * Route Handlers (`app/api/**` / `route.ts`) run OUTSIDE that dispatcher — the
 * app-route runtime ships no `getCacheForType` — so `cache()` there degrades to
 * a plain pass-through and would NOT dedupe the double-read. That is exactly the
 * path this fix must cover: the MCP mount (`mcp-server.ts` `getSession:
 * getAuthSession`) calls `getSession()` multiple times inside one `/api/mcp`
 * Route Handler request. Keying on the request headers object closes the TOCTOU
 * uniformly across every request scope, not just RSC render.
 */
const authSessionSnapshotByRequest = new WeakMap<
  object,
  ReturnType<typeof resolveAuthSessionSnapshot>
>();

export async function getAuthSession() {
  // Auth-session performance instrumentation. The call# counter exposes how
  // many getAuthSession() call SITES a single request hits; the underlying
  // better-auth round-trip now runs at most once per request via the
  // per-request memo below, so a high call# no longer implies redundant
  // round-trips.
  notifPerfNote("getAuthSession.call#", ++__getAuthSessionCalls);

  // The awaited headers object is the per-request memo key. This also preserves
  // getAuthSession()'s inherent request dependency: OUTSIDE a request scope
  // (background jobs / workers) `headers()` throws — the pre-existing failure
  // mode that non-request callers already tolerate (`email-system.ts` via
  // `.catch(() => null)`, `notifications.ts:resolveSessionUserId` via try/catch).
  // No new failure mode is introduced. The genuinely session-free path
  // (`resolveUserContextForUserId`, MCP-OAuth / background) never calls
  // getAuthSession() at all; it builds a synthetic session directly.
  const __tH = notifPerfNow();
  const requestHeaders = await headers();
  notifPerf("getAuthSession.headers", __tH);

  const cached = authSessionSnapshotByRequest.get(requestHeaders);
  if (cached) return cached;

  // Store the in-flight promise (not the resolved value) so concurrent call
  // sites in the same request share ONE round-trip and observe the IDENTICAL
  // snapshot — closing the double-read TOCTOU where authorization and delegation
  // read the session independently and a concurrent org-switch / sign-out could
  // otherwise land between the two reads.
  const snapshot = resolveAuthSessionSnapshot(requestHeaders);
  authSessionSnapshotByRequest.set(requestHeaders, snapshot);
  return snapshot;
}

/**
 * Resolves the `/sign-in` redirect target, preserving the current request's
 * path as `?next=` (cinatra#2359) so a successful login returns the caller to
 * where they were headed. Reads the path forwarded by `guardAppRoute`
 * (src/lib/auth-route-guard.ts) via `CURRENT_PATH_HEADER`; falls back to a
 * bare `/sign-in` outside a request scope or when the header was never set
 * (e.g. a request that predates this change reaching a stale edge cache).
 *
 * Shared by every gated surface — the app-wide `requireAuthSession()` below
 * and the ad hoc `getAuthSession()` + bare-redirect call sites (the artifacts
 * page, the agent-review page, the extension action guard, the dashboard
 * screens) — so a caller need only replace `redirect("/sign-in")` with
 * `redirect(await signInRedirectTarget())`.
 *
 * Deliberately returns a STRING rather than performing the redirect itself:
 * `redirect()` is typed `never`, and TypeScript only narrows a preceding
 * `if (!x)` check away when `redirect(...)` is called DIRECTLY at the call
 * site — narrowing does not propagate through an intermediate async wrapper
 * that calls `redirect()` on the caller's behalf.
 */
export async function signInRedirectTarget(): Promise<string> {
  const requestHeaders = await headers();
  return buildSignInPath(requestHeaders.get(CURRENT_PATH_HEADER));
}

export async function requireAuthSession() {
  const session = await getAuthSession();

  if (!session) {
    redirect(await signInRedirectTarget());
  }

  return session;
}

export async function requireAdminSession() {
  const session = await requireAuthSession();
  const roles = String(session.user.role ?? "")
    .split(",")
    .map((value) => value.trim())
    .filter(Boolean);

  if (!roles.includes("admin")) {
    redirect("/not-authorized");
  }

  return session;
}

/**
 * Pure predicate for "does this session belong to a platform admin?".
 *
 * Better Auth's admin plugin stores roles as a comma-separated string
 * ("user,admin"), so naive `session.user.role === "admin"` checks miss
 * any user with a multi-role string. This helper reuses the canonical
 * comma-split pattern from `requireAdminSession` above and from
 * `src/lib/authz/enforce.ts:buildActorContext`.
 *
 * Use this everywhere a server action / server component needs to ask
 * "is the caller an admin?" without the side-effect of redirecting.
 */
export function isPlatformAdmin(
  session: { user?: { role?: string | null } | null } | null | undefined,
): boolean {
  return String(session?.user?.role ?? "")
    .split(",")
    .map((value) => value.trim())
    .filter(Boolean)
    .includes("admin");
}

// ---------------------------------------------------------------------------
// Resolve Better Auth's organization plugin `member.role` value into the
// authz kernel's `orgRole` value, then build the `opts` object expected by
// `canDo(session, perm, resource?, opts?)`.
//
// Better Auth writes "owner" | "admin" | "member" to public."member".role, or
// several of them joined by commas (`mapMembershipRoleToOrgRole`).
// The authz kernel (src/lib/authz/enforce.ts:resolveRoles) expects
// "org_owner" | "org_admin" | "member". We perform the mapping in ONE
// place so test fixtures stay aligned with production code.
// ---------------------------------------------------------------------------

type SessionWithUserAndActiveOrg = {
  user: { id: string };
  session?: { activeOrganizationId?: string | null } | null;
};

export type AuthzOrgRole = "org_owner" | "org_admin" | "member";

/**
 * Look up the caller's role in their currently active organization, mapping
 * Better Auth's `member.role` value into the authz kernel's `orgRole` value.
 *
 * Returns `undefined` when:
 *   - The session has no `activeOrganizationId` (no DB query attempted)
 *   - The user has no membership row in the active org
 *   - The role string is unknown (defensive — should not happen in practice)
 */
/**
 * Per-request cached lookup keyed by `(orgId, userId)`. The cache scope is
 * a single React render pass — multiple call sites in one request (server
 * action gate + screen-level admin-button visibility) hit the DB once.
 */
const cachedResolveOrgRole = cache((orgId: string, userId: string) => readOrgRole(orgId, userId, betterAuthDb));

async function readOrgRole(
  orgId: string,
  userId: string,
  exec: AuthReadExecutor,
): Promise<AuthzOrgRole | undefined> {
  const rows = await exec
    .select({ role: betterAuthMembers.role })
    .from(betterAuthMembers)
    .where(
      and(
        eq(betterAuthMembers.organizationId, orgId),
        eq(betterAuthMembers.userId, userId),
      ),
    )
    .limit(1);

  return mapMembershipRoleToOrgRole(rows[0]?.role);
}

export async function resolveOrgRoleForSession(
  session: SessionWithUserAndActiveOrg,
): Promise<AuthzOrgRole | undefined> {
  const orgId = session.session?.activeOrganizationId ?? undefined;
  if (!orgId) return undefined;
  return cachedResolveOrgRole(orgId, session.user.id);
}

/**
 * Resolve the active-org role for a (orgId, userId) pair directly from the
 * membership table — for actor paths that carry ids but no resolved orgRole
 * (e.g. the MCP token context, which carries platformRole only). Per-request
 * cached. The artifact/workflow extension-access gates use this so the
 * owner-aware `admin` tier recognizes org admins/owners on the MCP path.
 * With `tx` it is read on the caller's open transaction, not from the cache.
 */
export async function resolveOrgRoleForUser(
  orgId: string,
  userId: string,
  tx?: AuthReadExecutor,
): Promise<AuthzOrgRole | undefined> {
  return tx ? readOrgRole(orgId, userId, tx) : cachedResolveOrgRole(orgId, userId);
}

/**
 * Convenience wrapper that constructs the `opts` object expected by
 * `canDo(session, perm, resource?, opts?)`. When `resolveOrgRoleForSession`
 * returns undefined, returns an empty object so the kernel falls back to
 * its defaults (no synthetic org_admin role).
 */
export async function buildCanDoOptsFromSession(
  session: SessionWithUserAndActiveOrg,
): Promise<{ orgRole?: AuthzOrgRole }> {
  const orgRole = await resolveOrgRoleForSession(session);
  return orgRole ? { orgRole } : {};
}

// ---------------------------------------------------------------------------
// Actor-context helpers for server actions and page components that must
// resolve a real Principal instead of relying on a process-wide LOCAL_USER_ID
// constant.
// ---------------------------------------------------------------------------

import { buildActorContext } from "@/lib/authz/enforce";
import type { ActorContext, ProjectGrant } from "@/lib/authz/actor-context";
import {
  projectGrantReadersOn,
  readTeamsForUser,
  readProjectGrantsForUser,
  type AuthReadExecutor,
  type ReadErrorOption,
  type TeamMembershipRow,
} from "@/lib/better-auth-db";

/**
 * Map the DB-vocabulary team memberships (`role: 'admin' | 'member'`) to the
 * kernel's `teamRoles` axis (`'team_admin' | 'member'`) — the read-boundary
 * translation for the app-owned `teamMember.role` column (cinatra#1566).
 *
 * Returns `undefined` when NO row carried a role field — i.e. the column is
 * not provisioned on this deployment — preserving the kernel's
 * "undefined means not resolved" degrade (a team-owned implicit grant then
 * stays `{read, team}`, exactly the pre-#1566 behavior). Built on property
 * PRESENCE, not truthiness: a `null` role (out-of-vocabulary value) resolves
 * to 'member' — never over-grants.
 */
function toKernelTeamRoles(
  teams: TeamMembershipRow[],
): Record<string, "team_admin" | "member"> | undefined {
  let resolved = false;
  const map: Record<string, "team_admin" | "member"> = {};
  for (const team of teams) {
    if (team.role === undefined) continue;
    resolved = true;
    map[team.id] = team.role === "admin" ? "team_admin" : "member";
  }
  return resolved ? map : undefined;
}

/**
 * Resolve the canonical project grants AND the caller's active-organization
 * team memberships (+ per-team roles) for a session, in a SINGLE team read,
 * threaded into `buildActorContext` via `opts.projectGrants` + `opts.teamIds`
 * + `opts.teamRoles`.
 *
 * Project resolution in the session lineage gives chat actions / skills pages
 * via `requireActorContext` project visibility. Existing callers that ignore
 * projectIds keep working because the binary `projectIds` shortcut is kept in
 * lockstep; callers that need grants receive them.
 *
 * Hints available in the session lineage:
 *  - `orgRole`  — via `resolveOrgRoleForSession` (active-org-scoped).
 *  - `teamIds`  — via `readTeamsForUser` (active-org-scoped). Needed for
 *    Source 2's `principal_team_id = ANY(teamIds)` UNION branch AND for the
 *    actor's own `teamIds` axis so a #1069 `team:<id>` visibility token can
 *    match in `requireResourceAccess` (#1486; fences #1416 AC7). The SAME
 *    `readTeamsForUser` result feeds both — a session actor resolution
 *    performs exactly ONE team read, no duplicate query.
 *  - `teamRoles` — via the SAME `readTeamsForUser` read: the app-owned
 *    `teamMember.role` column (cinatra#1566) rides the single team query and
 *    is mapped to kernel vocabulary by `toKernelTeamRoles`. On a deployment
 *    where the column is not provisioned yet the rows carry no role and
 *    `teamRoles` stays `undefined`, which degrades a team-owned implicit
 *    grant to `{read, team}` — safe (never over-grants) and preserves the
 *    binary projectIds back-compat (the project still appears in projectGrants
 *    → projectIds).
 *
 * Cross-org isolation: `readTeamsForUser(userId, orgId)` filters on
 * `team.organizationId = activeOrg`, so a membership in ANOTHER organization
 * can never enter `teamIds`.
 *
 * Always returns arrays (possibly `[]` = "resolved, none", NEVER `undefined`).
 * The caller passes them as `opts.projectGrants` / `opts.teamIds` so
 * `buildActorContext` marks the context RESOLVED. When the session has no
 * userId/activeOrganizationId we still return `{ projectGrants: [], teamIds:
 * [] }` (resolved-empty) — the session lineage is a human path that should be
 * marked resolved, just with no grants/teams.
 */
async function resolveSessionGrantsAndTeams(
  session: { user?: { id?: string | null } | null; session?: { activeOrganizationId?: string | null } | null },
): Promise<ResolvedActorGrants> {
  const userId = session.user?.id ?? null;
  const orgId = session.session?.activeOrganizationId ?? null;
  if (!userId || !orgId) return { projectGrants: [], teamIds: [] };
  const resolved = await resolveActorGrantsForUserInOrg(userId, orgId);
  // The session lineage's callers resolve `orgRole` themselves (through
  // `resolveOrgRoleForSession`) and pass it into `buildActorContext`
  // separately, so it is dropped from this return value exactly as before.
  return {
    projectGrants: resolved.projectGrants,
    teamIds: resolved.teamIds,
    ...(resolved.teamRoles ? { teamRoles: resolved.teamRoles } : {}),
  };
}

/**
 * The org/team/project axes for ONE (userId, orgId) pair — the single
 * resolution lineage every permission-bearing surface reads.
 *
 * Extracted (cinatra#2574, epic #2564 S8a) from `resolveSessionGrantsAndTeams`
 * without a behaviour change, because the widget's lifecycle reads have to
 * resolve the SAME axes for the SAME person and "the same" must be a fact about
 * the code rather than a claim in a comment. The session lineage calls it with
 * the session's active org; the `cwu_` lineage calls it with the org the token
 * is bound to. One function, one set of queries, one option shape — so a widget
 * read and an in-app read of the same row cannot disagree because one of them
 * forgot an axis.
 *
 * Deliberately carries NO platform role: platform standing is the caller's to
 * decide (a session reads it off the session; the widget floors it to `member`),
 * and folding it in here would let a surface acquire it by accident.
 *
 * Always returns arrays (`[]` = "resolved, none", never `undefined`), so the
 * kernel marks the context RESOLVED rather than degrading to "not resolved".
 *
 * With `tx`, every axis is read on the caller's open transaction and nothing is
 * taken from the per-request cache.
 */
export type ResolvedActorGrants = {
  projectGrants: ProjectGrant[];
  teamIds: string[];
  teamRoles?: Record<string, "team_admin" | "member">;
  orgRole?: AuthzOrgRole;
};

export async function resolveActorGrantsForUserInOrg(
  userId: string,
  orgId: string,
  tx?: AuthReadExecutor,
  /** The pages list the own projects of every organization; a tool call reads those of `orgId` only. Not together with `tx`. */
  readProjectGrants: typeof readProjectGrantsForUser = readProjectGrantsForUser,
  /** Every read fails loudly but the one whether team roles exist; this makes that one fail loudly too. */
  opts: ReadErrorOption = {},
): Promise<ResolvedActorGrants> {
  if (!userId || !orgId) return { projectGrants: [], teamIds: [] };
  const orgRole = tx ? await readOrgRole(orgId, userId, tx) : await cachedResolveOrgRole(orgId, userId);
  const teams = tx || opts.throwOnReadError
    ? await readTeamsForUser(userId, orgId, tx, opts)
    : await readTeamsForUser(userId, orgId);
  const teamIds = teams.map((t) => t.id);
  const teamRoles = toKernelTeamRoles(teams);
  const projectGrants = await readProjectGrants(userId, orgId, {
    teamIds,
    ...(teamRoles ? { teamRoles } : {}),
    ...(orgRole ? { orgRole } : {}),
  }, ...(tx ? [projectGrantReadersOn(tx)] : []));
  return {
    projectGrants,
    teamIds,
    ...(teamRoles ? { teamRoles } : {}),
    ...(orgRole ? { orgRole } : {}),
  };
}

/**
 * The same person with the rights of this moment, for work that opens one thing
 * after another. Every axis is read from the database, none from the
 * per-request cache. The person never gets more than `actor` carries, so an
 * actor that is held narrow (a chat window on a website) stays narrow.
 * `undefined` when `actor` is no person of an organization, or the person has
 * left it and is no platform administrator.
 *
 * A failed reading is an error here and never the answer "no": on a transaction
 * every lookup asks the database itself and throws.
 * All lookups see one state of the database, so no right is put together from two
 * moments: a team before the person left it and what that team was given later.
 */
export async function actorAsOfNow(actor: ActorContext): Promise<ActorContext | undefined> {
  const { platformRole, orgRole, teamRoles, projectGrants, projectIds: _derived, ...person } = actor;
  void _derived;
  if (actor.principalType !== "HumanUser" || !actor.organizationId) return undefined;
  const { principalId, organizationId } = actor;
  const { now, platformAdmin } = await betterAuthDb.transaction(async (tx) => ({
    now: await resolveActorGrantsForUserInOrg(principalId, organizationId, tx),
    platformAdmin: platformRole === "platform_admin" && (await readUserIsPlatformAdminStrict(principalId, tx)),
  }), { isolationLevel: "repeatable read", accessMode: "read only" });
  // Without a role of the organization to begin with, a membership found now is a new one.
  if (!(orgRole && now.orgRole) && !platformAdmin) return undefined;
  const teamIds = now.teamIds.filter((id) => actor.teamIds?.includes(id));
  const grants = now.projectGrants.flatMap((grant) => {
    const before = projectGrants?.find((g) => g.projectId === grant.projectId);
    return before ? [before.effectiveRole === grant.effectiveRole ? grant : { ...grant, effectiveRole: "read" as const }] : [];
  });
  return {
    ...person,
    teamIds,
    ...(platformRole ? { platformRole: platformAdmin ? "platform_admin" : "member" } : {}),
    // A role that has changed counts as the lowest one, here and for a team or a project.
    ...(orgRole && now.orgRole ? { orgRole: orgRole === now.orgRole ? orgRole : "member" } : {}),
    ...(teamRoles
      ? {
          teamRoles: Object.fromEntries(
            teamIds.map((id) => [id, teamRoles[id] === now.teamRoles?.[id] ? (teamRoles[id] ?? "member") : "member"]),
          ),
        }
      : {}),
    ...(projectGrants ? { projectGrants: grants, projectIds: grants.map((g) => g.projectId) } : {}),
  };
}

/**
 * The person of a turn, for work that opens one thing after another. The rights
 * are read once here, when the turn starts, and again at each call: a right
 * counts when the person has it at both times. The promise is settled when the
 * first reading is done, so nothing of the turn happens before it. The first reading is needed,
 * because `actor` itself says `member` also for a person who is none.
 */
export async function personOfTurn(actor: ActorContext): Promise<() => Promise<ActorContext | undefined>> {
  const atStart = actorAsOfNow(actor);
  await atStart.catch(() => {}); // A failed reading is told to each caller below.
  return async () => {
    const person = await atStart;
    return person && actorAsOfNow(person);
  };
}

/**
 * Resolve an ActorContext for the caller. Returns `undefined` when the
 * request has no auth session.
 */
export async function getActorContext(): Promise<ActorContext | undefined> {
  const session = await getAuthSession();
  if (!session) return undefined;
  const orgRole = await resolveOrgRoleForSession(session);
  const { projectGrants, teamIds, teamRoles } =
    await resolveSessionGrantsAndTeams(session);
  return buildActorContext(session, {
    teamIds,
    ...(teamRoles ? { teamRoles } : {}),
    ...(orgRole ? { orgRole } : {}),
    projectGrants,
  });
}

/**
 * Resolve an ActorContext for the caller; redirects to `/sign-in` when no
 * session exists.
 */
export async function requireActorContext(): Promise<ActorContext> {
  const session = await requireAuthSession();
  const orgRole = await resolveOrgRoleForSession(session);
  const { projectGrants, teamIds, teamRoles } =
    await resolveSessionGrantsAndTeams(session);
  return buildActorContext(session, {
    teamIds,
    ...(teamRoles ? { teamRoles } : {}),
    ...(orgRole ? { orgRole } : {}),
    projectGrants,
  });
}

// ---------------------------------------------------------------------------
// Cookie-less context resolution
//
// For callers authenticated via a non-cookie mechanism (e.g. MCP OAuth Bearer
// JWT resolved to a userId upstream), reconstruct the session-shape that
// buildActorContext expects. Used by chat_thread_send so it can drive the
// chat orchestration in-process without a second HTTP roundtrip through
// /api/chat (which only authenticates via cookie).
// ---------------------------------------------------------------------------

import { betterAuthUsers, betterAuthSessions } from "@/lib/better-auth-db";

export type ResolvedUserContext = {
  actorContext: ActorContext;
  platformRole: "platform_admin" | "member";
  sessionOrgId: string | null;
};

export type ResolveUserContextOpts = {
  /**
   * Override for the active organization. When provided, skip the DB lookup
   * and use this value directly. Callers that already have the user's
   * verified active org from the same request (e.g. MCP transport context,
   * better-auth session) should pass it here to avoid picking an arbitrary
   * session row from the DB.
   */
  activeOrganizationId?: string | null;
  /**
   * Override for platform role. Same rationale as activeOrganizationId.
   */
  platformRole?: "platform_admin" | "member";
};

export async function resolveUserContextForUserId(
  userId: string,
  opts?: ResolveUserContextOpts,
): Promise<ResolvedUserContext> {
  const userRows = await betterAuthDb
    .select({ id: betterAuthUsers.id, role: betterAuthUsers.role })
    .from(betterAuthUsers)
    .where(eq(betterAuthUsers.id, userId))
    .limit(1);

  const user = userRows[0];
  if (!user) {
    throw new Error(`resolveUserContextForUserId: user ${userId} not found`);
  }

  let activeOrganizationId: string | null = opts?.activeOrganizationId ?? null;
  if (!activeOrganizationId) {
    // Prefer a real session row (matches cookie-path behaviour); fall back to
    // default-org bootstrap so first-time MCP callers get a usable org.
    const sessionRows = await betterAuthDb
      .select({ activeOrganizationId: betterAuthSessions.activeOrganizationId })
      .from(betterAuthSessions)
      .where(eq(betterAuthSessions.userId, userId))
      .limit(1);
    activeOrganizationId = sessionRows[0]?.activeOrganizationId ?? null;
    if (!activeOrganizationId) {
      await ensureDefaultOrganizationMembership(userId);
      const memberRows = await betterAuthDb
        .select({ organizationId: betterAuthMembers.organizationId })
        .from(betterAuthMembers)
        .where(eq(betterAuthMembers.userId, userId))
        .limit(1);
      activeOrganizationId = memberRows[0]?.organizationId ?? null;
    }
  }

  const syntheticSession = {
    user: { id: user.id, role: user.role ?? null },
    session: { activeOrganizationId },
  };

  const platformRole: "platform_admin" | "member" =
    opts?.platformRole ?? (isPlatformAdmin(syntheticSession) ? "platform_admin" : "member");

  const orgRole = activeOrganizationId
    ? await cachedResolveOrgRole(activeOrganizationId, userId)
    : undefined;

  // Resolve project grants for this user in the supplied active org.
  // Background runs (skill-autosave) pass run.orgId in
  // `opts.activeOrganizationId`, so Sources 2+3 (project_access /
  // co-owner) are scoped to the run's org (NOT an arbitrary default-org
  // fallback). If `activeOrganizationId` is unavailable here we cannot
  // safely resolve Sources 2+3 (no org anchor → stale-membership guard +
  // active-org predicate cannot fire), so we FAIL CLOSED for those and
  // return only Source 1 (implicit owned via readProjectGrantsForUser's
  // self-anchored owner clauses). The caller of resolveUserContextForUserId
  // is responsible for supplying an authoritative active org.
  let projectGrants: ProjectGrant[] = [];
  // The person's team ids in the active org, from the SAME single team read
  // that feeds the team roles and the project grants, threaded into the
  // actor's own `teamIds` axis exactly as the cookie session lineage does
  // (`resolveSessionGrantsAndTeams`). Without an org anchor it stays `[]`
  // ("resolved, none"), never `undefined`. The run page's window builds its
  // actor here and the chat composer builds it through `requireActorContext`;
  // both hand it to the same runtime, so the two must agree (cinatra#3487).
  let teamIds: string[] = [];
  let teamRoles: Record<string, "team_admin" | "member"> | undefined;
  if (activeOrganizationId) {
    const teams = await readTeamsForUser(userId, activeOrganizationId);
    teamIds = teams.map((t) => t.id);
    // Same read-boundary mapping as the cookie session path — without it,
    // MCP/Bearer-authenticated humans would never surface as team admins.
    teamRoles = toKernelTeamRoles(teams);
    projectGrants = await readProjectGrantsForUser(userId, activeOrganizationId, {
      teamIds,
      ...(teamRoles ? { teamRoles } : {}),
      ...(orgRole ? { orgRole } : {}),
    });
  } else {
    // No active-org anchor → only Source 1 can run safely. The default
    // `listAccessibleOrgIdsForUser` check would short-circuit Sources 2+3
    // anyway, but we surface this explicitly so the failure mode is
    // documented (callers that observe `[]` for a real user know to supply
    // an org).
    projectGrants = await readProjectGrantsForUser(userId, "", {});
  }

  const actorContext = buildActorContext(syntheticSession, {
    teamIds,
    ...(teamRoles ? { teamRoles } : {}),
    ...(orgRole ? { orgRole } : {}),
    projectGrants,
  });

  return { actorContext, platformRole, sessionOrgId: activeOrganizationId };
}
