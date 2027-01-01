/**
 * `organizations` cube.
 *
 * Platform administrators see their memberships plus the active
 * organization, even without a membership there. For all other callers,
 * the query checks for a current membership on each row. Agent runs
 * require the person's membership and can see only the run's organization.
 *
 * `SecurityContext.accessibleOrgIds` limits the organizations considered.
 * The cube fails closed when that list is empty. The only other data set
 * that reads it, `agent_runs`, has a rule of its own.
 *
 * Per-row computed columns:
 *   - `role` — the caller's role inside that org. Implemented via a
 *     LEFT JOIN to `public."member"` filtered to the caller's userId in
 *     the ON clause. A null role is coalesced to ''.
 *   - `team_names` — comma-separated list of team names in the org.
 *     Inline `string_agg` subquery over `public."team"`.
 *   - `member_count` — total members of the org. Inline `count(*)`
 *     subquery over `public."member"`.
 *   - `lifecycle_status` (cinatra#1942 archive program) — a computed
 *     `CASE WHEN archivedAt IS NULL THEN 'active' ELSE 'archived' END`
 *     dimension. The two literal string values a query can filter/group by
 *     are exactly `'active'` and `'archived'` — no other value is ever
 *     emitted. `archived_at` is the raw-timestamp sibling dimension for
 *     callers that need the underlying predicate instead of the label.
 *     Both are read-only projections of the org's `archivedAt` column —
 *     they do not consult the `org_archive_activation` gate: with the
 *     gate off no org has `archivedAt` set, so these dimensions are
 *     inert-but-correct until S6 lands the real archive transaction.
 *
 * This file (inside the sdk-dashboard adapter directory) is
 * the only place the cube wiring is allowed to talk about Better Auth
 * tables. The host injects live Drizzle table refs at registration time
 * so the canonical bindings stay in `src/lib/better-auth-db.ts`.
 */
import { and, eq, inArray, isNotNull, sql, type AnyColumn, type SQL } from "drizzle-orm";
import type { BaseQueryDefinition, QueryContext } from "drizzle-cube/server";

import type { CubeDescriptor } from "../../../types/cube";
import type { RegisteredCube } from "../types";
import { defineCinatraCube } from "../define-cube";

export type OrganizationsTable = {
  readonly id: AnyColumn;
  readonly name: AnyColumn;
  readonly slug: AnyColumn;
  readonly createdAt: AnyColumn;
  readonly archivedAt: AnyColumn;
};

export type MembersTable = {
  readonly organizationId: AnyColumn;
  readonly userId: AnyColumn;
  readonly role: AnyColumn;
};

export type CreateOrganizationsCubeOptions = {
  readonly tableRef: unknown;
  readonly columns: OrganizationsTable;
  readonly membersTableRef: unknown;
  readonly memberColumns: MembersTable;
};

export const ORGANIZATIONS_CUBE_DESCRIPTOR: CubeDescriptor = {
  id: "organizations",
  version: "1.0.0",
  displayName: "Organizations",
  description:
    "Organizations the caller currently belongs to. Platform administrators " +
    "also see the active organization. Agent runs see only the run's organization " +
    "and require a current membership there. The Role / Teams / Members columns are derived per " +
    "row against public.\"member\" and public.\"team\". lifecycle_status is " +
    "'active' or 'archived' (cinatra#1942); the accessible-org predicate is " +
    "unchanged by archive state — only the DEFAULT list view filters to active.",
  dimensions: [
    { id: "id", displayName: "Organization ID", type: "string" },
    { id: "name", displayName: "Name", type: "string" },
    { id: "slug", displayName: "Slug", type: "string" },
    { id: "role", displayName: "Role", type: "string" },
    { id: "team_names", displayName: "Teams", type: "string" },
    { id: "created_at", displayName: "Created at", type: "date" },
    // cinatra#1942 — see the file-level docblock for the exact semantics.
    { id: "lifecycle_status", displayName: "Lifecycle status", type: "string" },
    { id: "archived_at", displayName: "Archived at", type: "date" },
  ],
  measures: [
    { id: "count", displayName: "Organization count", type: "count" },
    // `max` over a correlated single-value subquery is a valid drizzle-cube
    // measure shape (same pattern as `last_run_at: type: "max"` in the
    // agent_runs cube). The subquery already returns one row per org so
    // the aggregate is a passthrough; we keep the type for the cube's
    // sortability and renderer affordances.
    { id: "member_count", displayName: "Members", type: "max" },
  ],
};

function readAccessibleOrgIds(ctx: QueryContext): readonly string[] | null {
  const raw = ctx.securityContext?.accessibleOrgIds;
  if (
    Array.isArray(raw) &&
    raw.length > 0 &&
    raw.every((v) => typeof v === "string" && v.length > 0)
  ) {
    return raw as readonly string[];
  }
  return null;
}

function readUserId(ctx: QueryContext): string {
  const id = ctx.securityContext?.userId;
  if (typeof id !== "string" || id.length === 0) {
    throw new Error(
      "organizations cube: SecurityContext.userId is required but missing or empty",
    );
  }
  return id;
}

export function createOrganizationsCube(
  opts: CreateOrganizationsCubeOptions,
): RegisteredCube {
  const { tableRef, columns, membersTableRef, memberColumns } = opts;
  return defineCinatraCube(ORGANIZATIONS_CUBE_DESCRIPTOR, {
    buildSql: (ctx): BaseQueryDefinition => {
      const visible = readAccessibleOrgIds(ctx);
      const userId = readUserId(ctx);
      const visibilityPredicate: SQL<unknown> =
        visible === null
          ? sql`false`
          : (inArray(columns.id, visible as string[]) as SQL<unknown>);
      return {
        from: tableRef as unknown as BaseQueryDefinition["from"],
        where: ctx.securityContext?.isPlatformAdmin === true
          ? visibilityPredicate
          : and(visibilityPredicate, isNotNull(memberColumns.userId)),
        // LEFT JOIN the caller's own membership row for each visible org
        // so the `role` dimension can read `m.role` directly. The userId
        // ride in the ON clause via a literal parameter binding — captures
        // the actor's userId at query time even though `dimensionSql` is
        // static at definition time.
        joins: [
          {
            table: membersTableRef as unknown as BaseQueryDefinition["from"],
            // `and(a, b)` may type as `SQL | undefined` (per drizzle's
            // overloads); both args are always present here so the cast
            // is safe and avoids a `!` non-null assertion on the union.
            on: and(
              eq(memberColumns.organizationId, columns.id),
              eq(memberColumns.userId, userId),
            ) as SQL<unknown>,
            type: "left",
          },
        ],
      };
    },
    dimensionSql: {
      id: columns.id,
      name: columns.name,
      slug: columns.slug,
      role: sql<string>`coalesce(${memberColumns.role}, '')`,
      // Aggregated comma-separated team names in THIS organization. Inline
      // subquery — doesn't need actor context.
      team_names: sql<string>`coalesce((
        SELECT string_agg(t.name, ', ' ORDER BY t.name)
        FROM public."team" t
        WHERE t."organizationId" = ${columns.id}
      ), '')`,
      created_at: columns.createdAt,
      // cinatra#1942 — literal 'active'/'archived' strings, never anything
      // else (matches the seed-config default filter's `values: ["active"]`
      // and the fixed Archived-section's `values: ["archived"]`).
      lifecycle_status: sql<string>`CASE WHEN ${columns.archivedAt} IS NULL THEN 'active' ELSE 'archived' END`,
      archived_at: columns.archivedAt,
    },
    measureSql: {
      count: columns.id,
      member_count: sql<number>`(
        SELECT count(*) FROM public."member" m
        WHERE m."organizationId" = ${columns.id}
      )`,
    },
  });
}
