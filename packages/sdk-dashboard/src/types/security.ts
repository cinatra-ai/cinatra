/**
 * Ownership levels are user, team, organization, and workspace.
 * Project is NOT an ownership level - it is a bounded execution space whose ownership
 * lives at one of these four levels. Dashboard ownership uses exactly this enum.
 */
export type OwnerLevel = "user" | "team" | "organization" | "workspace";

/**
 * Cinatra's typed SecurityContext. The drizzle-cube adapter internally widens this to
 * drizzle-cube/server's `{ [key: string]: unknown }` shape; consumers of sdk-dashboard
 * only ever see this Cinatra DTO.
 *
 * `accessibleOrgIds` lists every organization the user is a member of
 * (including the active `organizationId`). Cube SQL predicates use this for
 * multi-org row visibility alongside each cube's access settings. Defaults to
 * `[organizationId]` when no membership query has been run.
 */
export type SecurityContext = {
  readonly userId: string;
  readonly organizationId: string;
  readonly workspaceId: string;
  readonly teamIds: readonly string[];
  readonly ownerLevel: OwnerLevel;
  readonly accessibleOrgIds: readonly string[];
  /**
   * Runs the caller may read under the run and agent access settings. Null when
   * they could not be read: the agent runs data set then answers with an error.
   */
  readonly readableRunIds?: readonly string[] | null;
  /**
   * Pre-computed visibility-id lists used by the projects / teams /
   * artifacts cubes to filter rows at the SQL predicate layer via
   * `WHERE id IN (...)`. The host computes these via the existing scope
   * helpers (`actor.projectGrants`, `readTeamsForUser`, `listArtifacts`)
   * BEFORE query execution so each cube's `buildSql` stays synchronous and
   * never re-implements sealed-room / project_access / ownership-tier
   * authz inside the cube.
   *
   * An undefined or empty list yields no rows for its cube.
   */
  readonly visibleProjectIds?: readonly string[];
  readonly visibleTeamIds?: readonly string[];
  readonly visibleArtifactIds?: readonly string[];
  /**
   * Whether the caller is a platform admin. The `llm_usage` cube reads this
   * as its SOLE visibility gate: `usage_events` carries no per-org owner
   * column, so cost/usage data is platform-wide operational data visible
   * only to platform admins. The cube fails closed (zero rows) whenever the
   * flag is missing or not exactly `true`.
   *
   * The host decorates the SecurityContext with this flag at every
   * transport boundary: the HTTP cubejs route via `isPlatformAdmin(session)`
   * and the MCP cube tools via a DB role lookup keyed on the actor's userId
   * (the MCP identity chain carries only userId/orgId, never a role).
   * When omitted, the `organizations` cube requires a current membership.
   */
  readonly isPlatformAdmin?: boolean;
};
