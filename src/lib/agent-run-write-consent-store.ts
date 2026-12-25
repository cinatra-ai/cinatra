import "server-only";

// The standing write consent of agent runs (cinatra#6433): given for one
// connector in one scope of a run, read at the moment a run's write would need
// a person's confirmation, and taken back.
//
// THE RUN'S SCOPES are the ones it recorded when it was created
// (`agent_runs.assignment_scope_snapshot`), never the present membership of a
// person or the present place of a thread: moving either never widens a consent.
//
// THE WORKSPACE is the instance itself (`@/lib/assignment-scope`): one open
// consent there covers the runs of every organization, and taking it back ends
// it for all of them, whichever organization it was given in. Every other scope
// holds in the organization the consent was given in, a person's own included.

import { randomUUID } from "node:crypto";

import { sql, type SQL } from "drizzle-orm";
import { readAssignmentScopeSnapshot } from "@cinatra-ai/agents/assignment-scope-snapshot";
import {
  AGENT_RUN_WRITE_CONSENT_TABLE,
  assertAssignmentScope,
  WORKSPACE_SCOPE_SENTINEL,
  type AssignmentScope,
  type AssignmentScopeKind,
} from "@/lib/assignment-scope";
import { getPooledDb } from "@/lib/db/pooled";

export type WriteConsent = Readonly<{
  id: string;
  orgId: string;
  scope: AssignmentScope;
  connectorPackage: string;
  givenBy: string;
  givenAt: string;
}>;

export type WriteConsentRefusal =
  /** The run does not exist in this organization. */
  | "run_not_found"
  /** The scope is not one the run recorded. */
  | "scope_not_of_run"
  /** A personal scope belongs to another person. */
  | "scope_of_another_person";

type Query = <T>(text: string, values: readonly unknown[]) => Promise<T[]>;
export type WriteConsentDeps = { query?: Query; schema?: string };

async function pooledQuery<T>(text: string, values: readonly unknown[]): Promise<T[]> {
  const pool = await getPooledDb({ name: "agent-run-write-consent" });
  return (await pool.query(text, [...values])).rows as T[];
}

function resolve(deps?: WriteConsentDeps): { query: Query; consents: string; runs: string } {
  const schema = (deps?.schema ?? (process.env.SUPABASE_SCHEMA?.trim() || "cinatra")).replaceAll('"', '""');
  return {
    query: deps?.query ?? pooledQuery,
    consents: `"${schema}"."${AGENT_RUN_WRITE_CONSENT_TABLE}"`,
    runs: `"${schema}"."agent_runs"`,
  };
}

type Row = {
  id: string;
  org_id: string;
  scope_kind: string;
  scope_id: string;
  connector_package: string;
  given_by: string;
  given_at: Date | string;
};

const COLUMNS = "id, org_id, scope_kind, scope_id, connector_package, given_by, given_at";

function toConsent(row: Row): WriteConsent {
  return Object.freeze({
    id: row.id,
    orgId: row.org_id,
    scope: assertAssignmentScope({ scopeKind: row.scope_kind, scopeId: row.scope_id }),
    connectorPackage: row.connector_package,
    givenBy: row.given_by,
    givenAt: new Date(row.given_at).toISOString(),
  });
}

function requireText(value: unknown, name: string): string {
  const text = typeof value === "string" ? value.trim() : "";
  if (text === "") throw new Error(`write consent: ${name} is required`);
  return text;
}

/** The scopes a run recorded, finest first. A record that cannot be read vouches for no scope, and neither does one that
 *  names another organization than the run's own. */
function recordedScopes(raw: unknown, orgId: string): AssignmentScope[] {
  const { snapshot, usedFallback } = readAssignmentScopeSnapshot(raw, { durableOrgId: orgId });
  if (usedFallback || snapshot.orgId !== orgId) return [];
  const scopes: Array<[AssignmentScopeKind, string]> = [
    ...(snapshot.originatingHumanUserId ? [["user", snapshot.originatingHumanUserId] as [AssignmentScopeKind, string]] : []),
    ...(snapshot.projectId ? [["project", snapshot.projectId] as [AssignmentScopeKind, string]] : []),
    ...snapshot.teamIds.map((id) => ["team", id] as [AssignmentScopeKind, string]),
    ["organization", snapshot.orgId],
    ["workspace", WORKSPACE_SCOPE_SENTINEL],
  ];
  return scopes.map(([scopeKind, scopeId]) => assertAssignmentScope({ scopeKind, scopeId }));
}

/**
 * The open consent that covers a write of a run through this connector, or null. When more than one scope of the run
 * has a consent, the finest scope is the one named.
 *
 * It takes the transaction that holds the run and read it live, and reads through it alone: a consent admits a write
 * only of a run that runs while the consent is open. The rows are locked, so one that is being taken back at this
 * moment is waited for and then not found.
 */
export async function findWriteConsent(
  tx: { execute(query: SQL): Promise<unknown> },
  input: { orgId: string; assignmentScopeSnapshot: unknown; connectorPackage: string },
): Promise<WriteConsent | null> {
  const scopes = recordedScopes(input.assignmentScopeSnapshot, input.orgId);
  if (scopes.length === 0) return null;
  const { rows } = (await tx.execute(sql`SELECT ${sql.raw(COLUMNS)} FROM ${sql.raw(resolve().consents)}
      WHERE connector_package = ${input.connectorPackage} AND ended_at IS NULL
        AND (org_id = ${input.orgId} OR scope_kind = 'workspace')
        AND (scope_kind, scope_id) IN (${sql.join(scopes.map((s) => sql`(${s.scopeKind}, ${s.scopeId})`), sql`, `)})
      ORDER BY given_at ASC, id ASC
      FOR SHARE`)) as { rows: Row[] };
  const open = rows.map(toConsent);
  for (const scope of scopes) {
    const match = open.find((c) => c.scope.scopeKind === scope.scopeKind && c.scope.scopeId === scope.scopeId);
    if (match) return match;
  }
  return null;
}

/**
 * Record a person's consent for one connector in one scope of a run. The caller has established that this person may
 * answer the run's confirmation; here the scope must be one the run recorded, and a personal scope only its own
 * person's. A consent that is already open in that scope stays as it is and is returned.
 */
export async function giveWriteConsent(
  input: { runId: string; orgId: string; scope: { scopeKind: string; scopeId: string }; connectorPackage: string; person: string },
  deps?: WriteConsentDeps,
): Promise<{ ok: true; consent: WriteConsent } | { ok: false; reason: WriteConsentRefusal }> {
  const person = requireText(input.person, "person");
  const connectorPackage = requireText(input.connectorPackage, "connectorPackage");
  const scope = assertAssignmentScope(input.scope);
  const { query, consents, runs } = resolve(deps);
  // The record is written once, when the run is created, so it is the same at the insert below.
  const [run] = await query<{ snapshot: unknown }>(
    `SELECT assignment_scope_snapshot AS snapshot FROM ${runs} WHERE id = $1 AND org_id = $2`,
    [input.runId, input.orgId],
  );
  if (!run) return { ok: false, reason: "run_not_found" };
  if (!recordedScopes(run.snapshot, input.orgId).some((s) => s.scopeKind === scope.scopeKind && s.scopeId === scope.scopeId)) {
    return { ok: false, reason: "scope_not_of_run" };
  }
  if (scope.scopeKind === "user" && scope.scopeId !== person) return { ok: false, reason: "scope_of_another_person" };

  // The no-op update returns the open row to a second person who gives the same consent; giver and time stay the first's.
  const [row] = await query<Row>(
    `INSERT INTO ${consents} (id, org_id, scope_kind, scope_id, connector_package, given_by)
     VALUES ($1, $2, $3, $4, $5, $6)
     ON CONFLICT (connector_package, scope_kind, scope_id, (CASE WHEN scope_kind = 'workspace' THEN '' ELSE org_id END)) WHERE ended_at IS NULL
       DO UPDATE SET connector_package = EXCLUDED.connector_package
     RETURNING ${COLUMNS}`,
    [`arwc_${randomUUID().replaceAll("-", "")}`, input.orgId, scope.scopeKind, scope.scopeId, connectorPackage, person],
  );
  return { ok: true, consent: toConsent(row!) };
}

/** The open consents of one scope, oldest first. */
export async function listWriteConsents(
  input: { orgId: string; scope: { scopeKind: string; scopeId: string } },
  deps?: WriteConsentDeps,
): Promise<WriteConsent[]> {
  const scope = assertAssignmentScope(input.scope);
  const { query, consents } = resolve(deps);
  const rows = await query<Row>(
    `SELECT ${COLUMNS} FROM ${consents}
      WHERE scope_kind = $1 AND scope_id = $2 AND ended_at IS NULL AND (org_id = $3 OR scope_kind = 'workspace')
      ORDER BY given_at ASC, id ASC`,
    [scope.scopeKind, scope.scopeId, input.orgId],
  );
  return rows.map(toConsent);
}

/** Take a consent of this scope back. False when it is not open there. The next write asks again. */
export async function endWriteConsent(
  input: { id: string; orgId: string; scope: { scopeKind: string; scopeId: string }; person: string },
  deps?: WriteConsentDeps,
): Promise<boolean> {
  const person = requireText(input.person, "person");
  const scope = assertAssignmentScope(input.scope);
  const { query, consents } = resolve(deps);
  const rows = await query<{ id: string }>(
    `UPDATE ${consents} SET ended_by = $5, ended_at = now()
      WHERE id = $1 AND scope_kind = $2 AND scope_id = $3 AND ended_at IS NULL
        AND (org_id = $4 OR scope_kind = 'workspace')
      RETURNING id`,
    [input.id, scope.scopeKind, scope.scopeId, input.orgId, person],
  );
  return rows.length === 1;
}
