// ---------------------------------------------------------------------------
// The EXACT-SCOPE TUPLE rule (cinatra#2813 S1, epic #2812).
//
// Skills and context artifacts are assigned to an agent PER SCOPE. Both stores
// key their rows on the same two columns — `scope_kind` and `scope_id` — and
// the authorization resolver decides on the same pair. Written three times,
// that rule would drift three ways, so it is written HERE once and the three
// consume it: the stores validate through `assertAssignmentScope`, the DDL of
// both tables (in both of their homes) is built from `assignmentScopeCheckSql`,
// and the resolver refuses anything this module refuses.
//
// THE RULE, in one sentence: a `workspace` row carries the sentinel
// `__workspace__` and nothing else; every other kind carries a non-empty real
// id and never the sentinel.
//
// WHY A SENTINEL AT ALL. The workspace is the one scope with no id to point
// at — it is the instance itself. A nullable `scope_id` would express that, but
// it would also make the primary key nullable on one of its columns, which
// Postgres does not allow, and it would make every uniqueness question about
// workspace rows answer "unknown". A sentinel keeps the key total. The cost is
// that the sentinel must never appear under another kind, which is exactly what
// the CHECK and this module both refuse.
//
// This module is a PURE leaf: no imports, no `server-only`. The DDL builders
// are consumed by synchronous schema composition, and the resolver is consumed
// by both server and test code.
// ---------------------------------------------------------------------------

/** The five scopes an assignment can be made at, coarse to fine. */
export const ASSIGNMENT_SCOPE_KINDS = [
  "workspace",
  "organization",
  "team",
  "project",
  "user",
] as const;

export type AssignmentScopeKind = (typeof ASSIGNMENT_SCOPE_KINDS)[number];

/**
 * The `scope_id` a workspace row carries.
 *
 * Double-underscored on both sides so it cannot collide with a generated id:
 * every id this system mints is prefixed and alphanumeric.
 */
export const WORKSPACE_SCOPE_SENTINEL = "__workspace__";

/** One exact scope: the pair both assignment stores key on. */
export type AssignmentScope = {
  scopeKind: AssignmentScopeKind;
  scopeId: string;
};

export type AssignmentScopeRefusal =
  | "unknown-scope-kind"
  | "workspace-requires-sentinel"
  | "sentinel-outside-workspace"
  | "missing-scope-id";

export type AssignmentScopeVerdict =
  | { ok: true; scope: AssignmentScope }
  | { ok: false; reason: AssignmentScopeRefusal };

/** Thrown by `assertAssignmentScope`; carries the refusal so a caller can map
 *  it to its own vocabulary without re-deriving why. */
export class AssignmentScopeError extends Error {
  readonly reason: AssignmentScopeRefusal;

  constructor(reason: AssignmentScopeRefusal) {
    super(`assignment scope refused: ${reason}`);
    this.name = "AssignmentScopeError";
    this.reason = reason;
  }
}

function isAssignmentScopeKind(value: unknown): value is AssignmentScopeKind {
  return (
    typeof value === "string" &&
    (ASSIGNMENT_SCOPE_KINDS as readonly string[]).includes(value)
  );
}

/**
 * The rule, as a decision. Trims the id (a scope id arriving from a form must
 * not become a different row because of a trailing space) and never throws.
 */
export function evaluateAssignmentScope(input: {
  scopeKind: string | null | undefined;
  scopeId: string | null | undefined;
}): AssignmentScopeVerdict {
  const scopeKind = input.scopeKind;
  if (!isAssignmentScopeKind(scopeKind)) return { ok: false, reason: "unknown-scope-kind" };

  const scopeId = typeof input.scopeId === "string" ? input.scopeId.trim() : "";

  if (scopeKind === "workspace") {
    // Anything but the sentinel — a real org id, an empty string — is a caller
    // that has not decided whether this row is the workspace's or someone's.
    if (scopeId !== WORKSPACE_SCOPE_SENTINEL) {
      return { ok: false, reason: "workspace-requires-sentinel" };
    }
    return { ok: true, scope: { scopeKind, scopeId } };
  }

  if (scopeId === WORKSPACE_SCOPE_SENTINEL) {
    return { ok: false, reason: "sentinel-outside-workspace" };
  }
  if (scopeId.length === 0) return { ok: false, reason: "missing-scope-id" };
  return { ok: true, scope: { scopeKind, scopeId } };
}

export type AssignmentMembershipRefusal =
  | "invalid-scope"
  | "scope-outside-actor-organization"
  | "not-a-team-admin"
  | "not-a-project-admin"
  | "not-self";

/** Assignment reads and recurring launches require membership at the exact
 * scope. Any team role or project grant counts, including read access. */
export function assignmentMembershipRefusal(
  actor: {
    principalId: string;
    organizationId?: string;
    teamIds?: readonly string[];
    projectGrants?: readonly { projectId: string }[];
  },
  scope: { scopeKind: string; scopeId: string },
): AssignmentMembershipRefusal | null {
  const verdict = evaluateAssignmentScope(scope);
  if (!verdict.ok) return "invalid-scope";

  const { scopeKind, scopeId } = verdict.scope;
  switch (scopeKind) {
    case "workspace":
      return null;
    case "organization":
      return actor.organizationId === scopeId ? null : "scope-outside-actor-organization";
    case "team":
      return actor.teamIds?.includes(scopeId) ? null : "not-a-team-admin";
    case "project":
      return actor.projectGrants?.some((g) => g.projectId === scopeId)
        ? null
        : "not-a-project-admin";
    case "user":
      return actor.principalId === scopeId ? null : "not-self";
  }
}

/** The rule, as a precondition. Store writers call this so an invalid tuple
 *  can never reach a statement. */
export function assertAssignmentScope(input: {
  scopeKind: string | null | undefined;
  scopeId: string | null | undefined;
}): AssignmentScope {
  const verdict = evaluateAssignmentScope(input);
  if (!verdict.ok) throw new AssignmentScopeError(verdict.reason);
  return verdict.scope;
}

/**
 * The advisory-lock key for one (namespace, package, exact scope).
 *
 * Serializing per PACKAGE alone would make an organization's assignment write
 * wait behind an unrelated person's, and — worse for correctness — the cap is
 * per exact scope, so a lock any wider than the scope is both slower and no
 * safer. The parts are joined with a separator that cannot occur in a package
 * name, a scope kind or an id, so two different tuples cannot collide into one
 * key. It is a printable byte on purpose: the key is passed to
 * `hashtextextended` as a text parameter, and Postgres refuses a NUL in text.
 */
export function assignmentScopeLockKey(
  namespace: string,
  agentPackageName: string,
  scope: AssignmentScope,
): string {
  return [namespace, agentPackageName, scope.scopeKind, scope.scopeId].join("|");
}

/** A stable, human-readable key for one scope — for map keys and log lines. */
export function assignmentScopeKey(scope: AssignmentScope): string {
  return `${scope.scopeKind}:${scope.scopeId}`;
}

// ---------------------------------------------------------------------------
// The SQL half of the same rule.
//
// Both assignment tables carry these two CHECK constraints, in BOTH of their
// homes (the fresh-install bootstrap and the operator migration). They are
// built here rather than written out per table so a widening of the vocabulary
// is one edit and the parity suites compare identical strings.
// ---------------------------------------------------------------------------

/** `scope_kind IN (...)` over exactly the five kinds. */
export function assignmentScopeKindCheckSql(column = "scope_kind"): string {
  return `${column} IN (${ASSIGNMENT_SCOPE_KINDS.map((k) => `'${k}'`).join(", ")})`;
}

/** The sentinel rule: workspace iff the sentinel, real non-empty id otherwise. */
export function assignmentScopeCheckSql(): string {
  return (
    `((scope_kind = 'workspace' AND scope_id = '${WORKSPACE_SCOPE_SENTINEL}')` +
    ` OR (scope_kind <> 'workspace' AND scope_id <> '${WORKSPACE_SCOPE_SENTINEL}'` +
    // `btrim` mirrors the TypeScript validator's `.trim()`: it rejects an id
    // that is only whitespace AND one that is merely padded, so a writer that
    // bypasses the store cannot land a row the store's own (normalized) reads
    // could never address again.
    ` AND scope_id = btrim(scope_id) AND length(scope_id) > 0))`
  );
}

/** The two constraints, named, ready to splice into a CREATE TABLE body. */
export function assignmentScopeConstraintsSql(tablePrefix: string): string {
  return (
    `CONSTRAINT ${tablePrefix}_scope_kind_chk CHECK (${assignmentScopeKindCheckSql()}),\n` +
    `    CONSTRAINT ${tablePrefix}_scope_tuple_chk CHECK ${assignmentScopeCheckSql()}`
  );
}

/** How an assignment row came to exist. `manual` is a person's choice;
 *  `recommended` is an accepted in-run recommendation. */
export const ASSIGNMENT_SOURCES = ["manual", "recommended"] as const;
export type AssignmentSource = (typeof ASSIGNMENT_SOURCES)[number];

export function assignmentSourceCheckSql(column = "source"): string {
  return `${column} IN (${ASSIGNMENT_SOURCES.map((s) => `'${s}'`).join(", ")})`;
}

// ---------------------------------------------------------------------------
// The RUN's own scope column, as DDL.
//
// A run freezes the scopes it was created under into
// `agent_runs.assignment_scope_snapshot`; the sole reader of that payload is
// `packages/agents/src/assignment-scope-snapshot.ts`. The statement lives HERE,
// beside the rest of this slice's SQL, rather than inline in the module that
// composes it: `src/lib/drizzle-store.ts` is at its file-size ceiling, which
// may only ever shrink, so DDL that can live outside it does — and this leaf is
// ALREADY what that composition reaches for the slice's other SQL, so the move
// costs the route graph nothing new.
//
// The thread twin of the same column is built the same way in
// `src/lib/assistant-thread-schema.ts`; the operator-upgrade twin of both is
// `migrations/core/core__0100_per-scope-assignment-stores.mjs`, and the two
// halves are pinned against each other by the parity suites.
//
// ADDITIVE AND NULLABLE. A row that predates the column reads NULL, which the
// reader resolves to workspace plus the durable organization and nothing else.
// There is deliberately no backfill: inventing a scope for a historical run
// would be recording an assignment nobody made. On replay the statement is a
// no-op (ADD COLUMN IF NOT EXISTS) and it writes to no existing row.
// ---------------------------------------------------------------------------

/** The bootstrap statement for `agent_runs.assignment_scope_snapshot`. */
export function agentRunAssignmentScopeSchemaQueries(
  schemaName: string,
): { text: string }[] {
  const s = schemaName.replaceAll('"', '""');
  return [
    { text: `ALTER TABLE "${s}"."agent_runs" ADD COLUMN IF NOT EXISTS assignment_scope_snapshot jsonb` },
  ];
}

// ---------------------------------------------------------------------------
// The STANDING WRITE CONSENT of agent runs (cinatra#6433), as DDL: a person no
// longer wants to be asked before a run writes through one connector in one
// scope. Its store is `src/lib/agent-run-write-consent-store.ts`; the statement
// lives here for the reason given above.
//
// ONE ROW is one consent: the exact scope it holds in, the connector, who gave
// it and when, and, once it was taken back, by whom and when. A row is never
// deleted or given again: a new consent is a new row, so the record of a write
// can name the consent it relied on. `org_id` is the organization the consent
// was given in; it covers runs of that organization only, a personal, project
// or team scope included. The workspace is the instance itself, so a consent
// there covers the runs of every organization and is one record for all of them:
// its `org_id` says where it was given, never where it holds.
//
// NET-NEW table, so it lives in the idempotent bootstrap alone and needs no
// numbered migration (migrations/README.md).
// ---------------------------------------------------------------------------

export const AGENT_RUN_WRITE_CONSENT_TABLE = "agent_run_write_consent";

export function agentRunWriteConsentSchemaQueries(schemaName: string): { text: string }[] {
  const s = schemaName.replaceAll('"', '""');
  return [
    {
      text: `CREATE TABLE IF NOT EXISTS "${s}"."agent_run_write_consent" (
      id text PRIMARY KEY,
      org_id text NOT NULL,
      scope_kind text NOT NULL,
      scope_id text NOT NULL,
      connector_package text NOT NULL,
      given_by text NOT NULL,
      given_at timestamptz NOT NULL DEFAULT now(),
      ended_by text,
      ended_at timestamptz,
      CONSTRAINT agent_run_write_consent_ended_chk CHECK ((ended_by IS NULL) = (ended_at IS NULL)),
      ${assignmentScopeConstraintsSql(AGENT_RUN_WRITE_CONSENT_TABLE)}
    )`,
    },
    {
      // At most one open consent per organization, scope and connector; at the workspace scope one for the instance.
      text: `CREATE UNIQUE INDEX IF NOT EXISTS agent_run_write_consent_open_idx ON "${s}"."agent_run_write_consent" (connector_package, scope_kind, scope_id, (CASE WHEN scope_kind = 'workspace' THEN '' ELSE org_id END)) WHERE ended_at IS NULL`,
    },
  ];
}

/** The persisted shape's version. A reader that does not know a version treats
 *  the row as unanchored rather than guessing at its fields. */
export const LAUNCH_SCOPE_ANCHOR_VERSION = 1 as const;

/** The five vantages a launch can be made from, coarse to fine. */
export const LAUNCH_SCOPE_ANCHOR_KINDS = [
  "workspace",
  "organization",
  "team",
  "project",
  "user",
] as const;

export type LaunchScopeAnchorKind = (typeof LAUNCH_SCOPE_ANCHOR_KINDS)[number];

/**
 * The CLOSED persisted union. `id` is required for the four id-bearing kinds
 * and forbidden on the workspace, which is the instance itself and has no id
 * to point at. The user id is the ORIGINATING human.
 */
export type LaunchScopeAnchorV1 =
  | { readonly v: 1; readonly kind: "workspace" }
  | {
      readonly v: 1;
      readonly kind: "organization" | "team" | "project" | "user";
      readonly id: string;
    };

export function isLaunchScopeAnchorKind(value: unknown): value is LaunchScopeAnchorKind {
  return (
    typeof value === "string" &&
    (LAUNCH_SCOPE_ANCHOR_KINDS as readonly string[]).includes(value)
  );
}

/**
 * THE read. Takes the parsed object (a jsonb column) or the JSON text (a
 * caller that read the column as text). ONE argument on purpose: a decoder
 * that could be handed a second column could be asked to repair a row with it.
 */
export function parseLaunchScopeAnchor(raw: unknown): LaunchScopeAnchorV1 | null {
  if (raw == null) return null;
  let value: unknown = raw;
  if (typeof value === "string") {
    try {
      value = JSON.parse(value) as unknown;
    } catch {
      return null;
    }
  }
  if (typeof value !== "object" || value === null || Array.isArray(value)) return null;
  const obj = value as Record<string, unknown>;
  if (obj.v !== LAUNCH_SCOPE_ANCHOR_VERSION) return null;
  if (!isLaunchScopeAnchorKind(obj.kind)) return null;
  if (obj.kind === "workspace") {
    // THE UNION'S WORKSPACE ARM HAS NO `id` FIELD, so a stored payload that
    // carries the key at all — `null` included — is one no mint on this build
    // can have produced. Fail closed: read it as unanchored rather than
    // canonicalizing an instance under /workspace on a payload we cannot
    // vouch for.
    return Object.prototype.hasOwnProperty.call(obj, "id")
      ? null
      : { v: LAUNCH_SCOPE_ANCHOR_VERSION, kind: "workspace" };
  }
  if (typeof obj.id !== "string") return null;
  const id = obj.id.trim();
  if (id.length === 0 || id === WORKSPACE_SCOPE_SENTINEL) return null;
  return { v: LAUNCH_SCOPE_ANCHOR_VERSION, kind: obj.kind, id };
}
