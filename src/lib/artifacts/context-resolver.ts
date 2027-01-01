import "server-only";
import { runPostgresQueriesSync } from "@/lib/postgres-sync";
import {
  getPostgresConnectionString,
  ensurePostgresSchema,
  postgresSchema,
} from "@/lib/database";
import { buildOwnershipFilter } from "@/lib/derived-store-ownership";
import { artifactPackSurfaceRegistry, objectTypeRegistry } from "@cinatra-ai/objects/registry";
import { ensureArtifactTypesRegistered } from "./ensure-artifact-registry";
import { readAdmissibleArtifactTypeIdsForOrg } from "./resolve-bound-artifact-type";
import { artifactWriterWitnessExistsSql } from "./artifact-writer-witness";
import { mimeAcceptedByAccepts } from "./upload-artifact-type-map";
// NOTE the RAW `postgresSchema` at the call site: this builder escapes its own
// identifier (the binding-write-path convention), and the local `schema` const is
// ALREADY escaped — passing it would double-escape an embedded quote.
import { bindingIsCurrentWinnerSql } from "@/lib/objects/binding-write-path";
import type { ActorContext } from "@/lib/authz/actor-context";
import type { AgentContextSlot, AgentContextSlotEntry } from "@cinatra-ai/extensions/agent-context-slots-reader";

// ---------------------------------------------------------------------------
// Context Slot Resolver.
//
// Postgres-authoritative resolver for an agent's contextSlots. Walks the
// 4-tier ownership chain (User → Team → Organization → Workspace) plus the
// optional `projectId` refinement, joins assertion × artifact × latest
// representation, filters on `eligibility = 'eligible'` only, expands the
// accepted-extensions list via the single-hop satisfies-graph.
//
// Resolver invariants:
//   - Project refinement uses the canonical `project_id` COLUMN (cinatra#1428
//     — the composite `visibility = 'project:<id>'` encoding is retired; and
//     NOT `owner_level = 'project'` — project is a refinement, not a 5th tier).
//   - Ownership filter is spliced from `buildOwnershipFilter(actor)` rather
//     than reinvented (parity with objects-store.ts).
//   - Per-ref reauth is SKIPPED: `buildOwnershipFilter` already enforces
//     actor visibility at the SQL layer, so the returned set is
//     guaranteed actor-visible.
//   - `sourceScope` derived from `project_id` + `owner_level` (canonical
//     column vocabulary; visibility is the SHARE axis, not the tier).
//   - Satisfies-graph expansion is SINGLE-HOP (interface compatibility,
//     not transitive closure). Cycle protection is by construction (no
//     recursion).
//   - Project-not-in-actor.projectIds → return `[]` fail-closed.
// ---------------------------------------------------------------------------

const SEMANTIC_ARTIFACT_OBJECT_TYPE = "@cinatra-ai/artifact:object";

const conn = (): string => getPostgresConnectionString();
const q = (): string => postgresSchema.replaceAll('"', '""');

/** One row produced by the resolver. */
export type ResolvedContextRef = {
  artifactId: string;
  representationRevisionId: string;
  semanticAssertionId: string;
  extension: string;
  /** Which ownership tier produced this match. Used by the UI
   *  to group refs by source scope. */
  sourceScope: "user" | "team" | "organization" | "workspace" | "project";
  /** The owner_id of the matching row (for UI display only). */
  ownerId: string;
};

/** An installed artifact extension descriptor as the resolver needs it.
 *  The caller passes the FULL installed-extension list from the registry. */
export type InstalledExtensionDescriptor = {
  /** The extension's package name (e.g. `@cinatra-ai/marketing-icp-artifact`). */
  extension: string;
  /** The `satisfies: string[]` slice of the extension's manifest, or `[]`. */
  satisfies: string[];
};

export type ResolveContextSlotInput = {
  actor: ActorContext;
  slot: AgentContextSlot;
  /** Optional project refinement. If absent, project-visibility rows are
   *  EXCLUDED. If present + actor has it in `actor.projectIds`, project-
   *  visibility rows for that project become the narrowest tier. If
   *  present + NOT in actor.projectIds → `[]` fail-closed. */
  projectId?: string;
  installedExtensions: ReadonlyArray<InstalledExtensionDescriptor>;
  /** cinatra#1430: the pins minted/reused by `captureSnapshotsForContextSlot` at
   *  THIS resolution. A CLAIMED row (eligible binding) is emitted ONLY through
   *  its pinned representation — never "latest revision" (an A→B→A content cycle
   *  must resolve to the reused snapshot, and a redaction-blocked row must not be
   *  selectable through an older representation). Claimed rows without a pin are
   *  EXCLUDED (fail-closed). Generic artifacts ignore this and keep the
   *  latest-representation join.
   *
   *  cinatra#2139: a pin is either a policy-keyed content snapshot (the #1430
   *  arm) or a HOST-AUTHORED representation carrying the writer-provenance
   *  witness (the arm that makes a run's own produced artifact pinnable on the
   *  orgs that hold its pack's claim). The name is historical; the SQL below
   *  admits exactly those two and nothing else. */
  snapshotPins?: ReadonlyArray<{
    objectId: string;
    representationRevisionId: string;
    /** The binding assertion the snapshot was captured under: the claimed row
     * is emitted ONLY as this assertion (a binding transition between capture
     * and resolve fails closed — no candidate — instead of pairing an old
     * claimant's snapshot with a new claimant's identity). */
    semanticAssertionId: string;
  }>;
  /**
   * Apply the slot's own `maxItems` cut to the returned list (cinatra#2815 S3
   * part 3). Default TRUE, which is the landed per-slot contract the resolve
   * route serves.
   *
   * The manifest-wide planner asks for FALSE. Its rules apply `maxItems` after
   * the cross-slot dedupe, and a pool already cut to the cap here could not
   * feed that: the earlier slot claims a ref, the later slot's own cut has
   * already discarded everything behind it, and the slot ends empty where the
   * full pool would have filled it.
   */
  applyMaxItems?: boolean;
};

/** Numeric weight for narrow→broad ordering. Lower = narrower. The twin of
 *  `contextScopeWeight` in `context-route-support.ts`; see the sort below. */
function scopeWeight(
  scope: "user" | "team" | "organization" | "workspace" | "project",
): number {
  switch (scope) {
    case "project":
      return 0;
    case "user":
      return 1;
    case "team":
      return 2;
    case "organization":
      return 3;
    case "workspace":
      return 4;
  }
}

/** The resolver's TOTAL narrow-to-broad order. Exported for the parity suite
 *  only, which pins it byte-for-byte against `compareContextRefs`. */
function resolverRefOrder(a: ResolvedContextRef, b: ResolvedContextRef): number {
  const w = scopeWeight(a.sourceScope) - scopeWeight(b.sourceScope);
  if (w !== 0) return w;
  const byArtifact = a.artifactId.localeCompare(b.artifactId);
  if (byArtifact !== 0) return byArtifact;
  const byAssertion = a.semanticAssertionId.localeCompare(b.semanticAssertionId);
  if (byAssertion !== 0) return byAssertion;
  return a.representationRevisionId.localeCompare(b.representationRevisionId);
}

/** @internal test seam for the twin-parity suite. */
export const __resolverRefOrderForTest = resolverRefOrder;

// ---------------------------------------------------------------------------
// Satisfies-graph expansion (pure, no I/O)
// ---------------------------------------------------------------------------

/** Expand the accepted-extensions list via a single-hop satisfies-graph.
 *  An installed extension X is added to the accepted set IFF X.satisfies
 *  intersects the DIRECTLY-accepted set. NO transitive closure.
 *
 *  Implementation note: snapshot the accepted set BEFORE the loop
 *  so iteration order can't accidentally cascade hop-2/hop-3 matches into
 *  the result. Without the snapshot, an `installed` ordering of
 *  `[B (satisfies A), C (satisfies B)]` would cascade C into the expansion
 *  because B had just joined the set during the same loop pass — that's a
 *  transitive closure, not single-hop. */
export function expandAcceptedViaSatisfies(
  accepted: ReadonlyArray<string>,
  installed: ReadonlyArray<InstalledExtensionDescriptor>,
): string[] {
  const directlyAccepted = new Set(accepted);
  const result = new Set(accepted);
  for (const desc of installed) {
    for (const sat of desc.satisfies) {
      // Check against the SNAPSHOT (directlyAccepted), not the growing
      // result set. This enforces single-hop semantics regardless of
      // iteration order.
      if (directlyAccepted.has(sat)) {
        result.add(desc.extension);
        break;
      }
    }
  }
  return [...result];
}

// ---------------------------------------------------------------------------
// What a slot accepts (cinatra#7743)
// ---------------------------------------------------------------------------

/**
 * The file forms that occur in the organization, as they are stored. Which of
 * them an entry takes is decided by the writer's own function, so the search has
 * no second rule for letter case, white space, parameters or families. A form
 * that is stored for the first time after this read is found by the next search.
 * Read only for a slot that names a form.
 *
 * The same read names the types of stored files that this process has not
 * registered. No slot takes their items by a file form (`sensitivePackagesSql`),
 * so the log says it, once for each type.
 */
export function storedFormsForSlot(orgId: string, entries: ReadonlyArray<AgentContextSlotEntry>): string[] {
  if (entries.every((entry) => typeof entry === "string")) return [];
  const [forms, unknown] = runPostgresQueriesSync({
    connectionString: conn(),
    queries: [
      { text: `SELECT DISTINCT mime FROM "${q()}"."resource" WHERE org_id = $1 AND kind = 'blob'`, values: [orgId] },
      {
        text: `SELECT DISTINCT o.type FROM "${q()}"."objects" o
          JOIN "${q()}"."representation" rep ON rep.org_id = o.org_id AND rep.artifact_id = o.id
          JOIN "${q()}"."resource" res ON res.id = rep.resource_id AND res.org_id = rep.org_id AND res.kind = 'blob'
          WHERE o.org_id = $1 AND o.deleted_at IS NULL AND NOT (o.type = ANY($2::text[]))`,
        values: [orgId, registeredTypes().known],
      },
    ],
  });
  for (const { type } of (unknown?.rows ?? []) as Array<{ type: string }>) {
    if (saidUnknown.has(type)) continue;
    saidUnknown.add(type);
    console.warn(
      `[context-resolver] the type ${type} is not registered in this process, so its items are not offered for a file form. ` +
        "This is no setting of the slot: the process may still be starting, or the package of the type is not installed.",
    );
  }
  return ((forms?.rows ?? []) as Array<{ mime: string }>).map((row) => row.mime);
}

const saidUnknown = new Set<string>();

/** The types this process knows, and those that a registration or a package's manifest marks sensitive, with the package that says it. */
function registeredTypes(): { known: string[]; sensitive: Array<{ type: string; by: string; manifest: boolean }> } {
  ensureArtifactTypesRegistered();
  const all = objectTypeRegistry.list();
  return {
    known: [SEMANTIC_ARTIFACT_OBJECT_TYPE, ...all.map((def) => def.type)],
    sensitive: [
      ...all
        .filter((def) => def.dispositions?.sensitivity === "sensitive")
        .map((def) => ({ type: def.type, by: objectTypeRegistry.getRegisteringPackage(def.type) ?? NO_PACKAGE, manifest: false })),
      ...artifactPackSurfaceRegistry.list().flatMap((pack) => (pack.sensitiveTypeIds ?? []).map((type) => ({ type, by: pack.packageName, manifest: true }))),
    ],
  };
}

/** Stands for a mark that no package made. No entry of a slot can name it. */
const NO_PACKAGE = "";

/**
 * The SQL condition "this slot accepts this item". The one place that says it:
 * the resolver below and the snapshot capture that runs before it both use it.
 *
 * Each entry of the slot is an alternative; inside an entry both conditions
 * must be true. The columns the condition reads:
 *   extension  the package of the item's meaning
 *   form       the MIME type of its stored file, NULL for an item without one;
 *              such an item never fits an entry that names a file form. It is
 *              compared with those `storedForms` that the entry takes
 *   sensitive  the packages that mark the item as sensitive
 *              (`sensitivePackagesSql` below)
 *
 * An entry with a file form takes a sensitive item only when it names the
 * package that marks it, and no other package marks it. A package name alone
 * asks nothing about the mark.
 */
export function slotAcceptsItemSql(
  entries: ReadonlyArray<AgentContextSlotEntry>,
  installed: ReadonlyArray<InstalledExtensionDescriptor>,
  storedForms: ReadonlyArray<string>,
  ph: (value: unknown) => string,
  item: { extension: string; form: string; sensitive: string },
): string {
  const ofPackage = (named: string[]) =>
    `${item.extension} = ANY(${ph(expandAcceptedViaSatisfies(named, installed))}::text[])`;
  const alternatives: string[] = [];
  const packages = entries.filter((entry) => typeof entry === "string");
  if (packages.length > 0) alternatives.push(ofPackage(packages));
  for (const entry of entries) {
    if (typeof entry === "string") continue;
    const named = entry.artifact === undefined ? [] : [entry.artifact];
    const taken = storedForms.filter((form) => mimeAcceptedByAccepts(entry.mimeTypes, form));
    alternatives.push(
      [
        `${item.form} = ANY(${ph(taken)}::text[])`,
        `${item.sensitive} <@ ${ph(named)}::text[]`,
        ...(named.length > 0 ? [ofPackage(named)] : []),
      ].join(" AND "),
    );
  }
  return `(${alternatives.map((alternative) => `(${alternative})`).join(" OR ")})`;
}

/**
 * The one answer to "is this item sensitive": the packages that mark its type
 * `sensitivity: sensitive`, as a text[]; empty for an item that is not. A mark
 * counts wherever it stands:
 *   - in a claim on the type, whatever its state is. A claim that another one
 *     dominates, or that is retired, still says what its package said;
 *   - in the registration of the type, also when no claim says it;
 *   - in the manifest of a package this process has registered. Its claim is
 *     refused when another package holds the type, and then no row names it.
 *     This process serves all organizations. So for the type itself the mark
 *     does not count when only other organizations have the package installed.
 * It counts for the item's own type and, for a meaning that names a package
 * only, for any type of that package. A type that this process has not
 * registered cannot be judged, so its items are sensitive, and no entry can name
 * the package that marks them.
 */
export function sensitivePackagesSql(
  schema: string,
  ph: (value: unknown) => string,
  item: { orgId: string; id: string; type: string },
): string {
  const { known, sensitive } = registeredTypes();
  return `ARRAY(
      SELECT mark.package FROM (
        SELECT claim.object_type_id::text AS type, claim.extension_package::text AS package, false AS manifest
        FROM "${schema}"."artifact_type_claims" claim
        WHERE claim.scope IN ('platform', 'org:' || ${item.orgId})
          AND claim.dispositions->>'sensitivity' = 'sensitive'
        UNION ALL
        SELECT * FROM unnest(${ph(sensitive.map(({ type }) => type))}::text[], ${ph(sensitive.map(({ by }) => by))}::text[], ${ph(sensitive.map(({ manifest }) => manifest))}::boolean[])
      ) mark
      WHERE (mark.type = ${item.type} AND NOT (mark.manifest AND COALESCE((
        SELECT bool_and(install.organization_id IS NOT NULL AND install.organization_id <> ${item.orgId})
        FROM "${schema}"."installed_extension" install WHERE install.package_name = mark.package
      ), false))) OR EXISTS (
        SELECT 1 FROM "${schema}"."semantic_assertion" meaning
        WHERE meaning.org_id = ${item.orgId} AND meaning.artifact_id = ${item.id}
          AND meaning.eligibility = 'eligible' AND meaning.assertion_basis <> 'binding'
          AND meaning.extension = mark.package
      )
      UNION
      SELECT ${ph(NO_PACKAGE)}::text WHERE NOT (${item.type} = ANY(${ph(known)}::text[]))
    )`;
}

/** Whether an entry of the slot asks for a file form of any package. */
const asksForFormOnly = (entry: AgentContextSlotEntry): boolean =>
  typeof entry !== "string" && entry.artifact === undefined;

// ---------------------------------------------------------------------------
// SourceScope derivation from the canonical columns (cinatra#1428)
// ---------------------------------------------------------------------------

function deriveSourceScope(
  ownerLevel: string,
  projectId: string | null,
): "user" | "team" | "organization" | "workspace" | "project" {
  // Project refinement is the narrowest tier: a project-tagged row resolved
  // through a project-refined slot groups under 'project'. Truthiness check
  // (not `!== null`) so an absent column (undefined) or '' is NOT a project.
  if (projectId) return "project";
  if (ownerLevel === "user") return "user";
  if (ownerLevel === "team") return "team";
  if (ownerLevel === "organization") return "organization";
  if (ownerLevel === "workspace") return "workspace";
  // Unrecognized → treat as user (defense — should never happen given the
  // canonical owner_level domain).
  return "user";
}

// ---------------------------------------------------------------------------
// Main resolver
// ---------------------------------------------------------------------------

/**
 * Resolve a single context slot for the given actor. Returns ELIGIBLE
 * refs ordered narrow→broad, then `resolutionMode` filtered, then
 * `maxItems` truncated.
 *
 * Throws if `slot.acceptedArtifactExtensions` is empty (caller bug — the
 * parser already rejects empty arrays, but the resolver double-
 * guards). Throws on `actor.organizationId` absent (fail-closed: we
 * never resolve across orgs).
 *
 * Returns `[]` when:
 *   - `projectId` is provided but NOT in `actor.projectIds` (fail-closed)
 *   - no candidates match the MIME / eligibility / ownership filters
 */
export function resolveContextSlot(
  input: ResolveContextSlotInput,
): ResolvedContextRef[] {
  if (input.slot.acceptedArtifactExtensions.length === 0) {
    throw new Error(
      "[context-resolver] slot.acceptedArtifactExtensions is empty (resolver invariant)",
    );
  }
  if (!input.actor.organizationId) {
    throw new Error(
      "[context-resolver] actor.organizationId is required (fail-closed)",
    );
  }

  // projectId fail-closed gate: if the actor doesn't carry this project,
  // refuse — never expose project-scoped refs to actors that don't have
  // membership. The same gate exists in buildOwnershipFilter (it filters
  // by actor.projectIds at the SQL layer), but we also fail FAST here so
  // a caller mis-using projectId gets a clear `[]` instead of relying on
  // the SQL no-match.
  if (input.projectId !== undefined) {
    const actorProjects = input.actor.projectIds ?? [];
    if (!actorProjects.includes(input.projectId)) {
      return [];
    }
  }

  ensurePostgresSchema();
  const schema = q();

  // Splice the canonical ownership filter from derived-store-ownership.
  const ownership = buildOwnershipFilter(input.actor);

  // Build the parameter list:
  //   - ownership.params (positional $1..$N)
  //   - then what the slot accepts (`slotAcceptsItemSql`)
  //   - then org_id (one positional)
  //   - then (when projectId set) the project visibility literal
  const params: unknown[] = [...ownership.params];
  // The buildOwnershipFilter SQL is already parameterized at the actor's
  // positions; we need to APPEND ours.
  const ph = (v: unknown) => {
    params.push(v);
    return `$${params.length}`;
  };
  const acceptsItem = slotAcceptsItemSql(
    input.slot.acceptedArtifactExtensions,
    input.installedExtensions,
    storedFormsForSlot(input.actor.organizationId, input.slot.acceptedArtifactExtensions),
    ph,
    { extension: "sa.extension", form: "r.file_form", sensitive: "o.sensitive_packages" },
  );
  const orgIdPh = ph(input.actor.organizationId);
  // The generic semantic-artifact object type literal (the default-artifact
  // floor's base type). cinatra#1430: this is no longer the ONLY admissible
  // type — a CLAIMED typed row carrying an eligible BINDING assertion is also a
  // context candidate (its snapshot representation + binding assertion complete
  // the triple). The type predicate below admits the generic type OR any row
  // bearing an eligible binding; the assertion join + accepted-extension filter
  // remain the real gate on WHICH extensions resolve.
  const artifactTypePh = ph(SEMANTIC_ARTIFACT_OBJECT_TYPE);

  // epic #1785 wave A4: the registered isArtifact PACK types (read at query-
  // build time — never a frozen module-load snapshot). A pack-typed row created
  // by the A3 writer carries its exact declared type in objects.type (not the
  // retired generic base). A RUN-PRODUCED pack row also carries a producer
  // CLASSIC assertion (extension = the producing ext), so the assertion JOIN +
  // accepted-extension filter + the (assertionId, extension) triple below stay
  // the real gate on WHICH extensions resolve — this predicate only admits the
  // row into the visible set. An UPLOADED (assertion-less) pack row is admitted
  // here but produces no candidate (no eligible assertion an accepted extension
  // matches) — identical to an assertion-less generic row, not a regression.
  // cinatra#3603: the ADMISSIBLE set for this organisation — the registered
  // artifact types PLUS its live, artifact-safe claim winners, the same set the
  // writer admits. (The helper warms the registry itself: the context read
  // paths do not transitively trigger boot registration, so a cold process
  // would otherwise see an empty artifact-type set.)
  const artifactTypeIdsPh = ph(
    readAdmissibleArtifactTypeIdsForOrg(input.actor.organizationId),
  );

  // The project-narrowing clause. When projectId is set, we ADDITIONALLY
  // require the row to be tagged for THIS project (canonical `project_id`
  // column — cinatra#1428). Combined with the ownership filter (which already
  // includes project-tagged rows the actor has access to), this narrows to
  // the specific project the parent agent's context slot pointed at.
  const projectNarrow =
    input.projectId !== undefined
      ? ` AND o.project_id = ${ph(input.projectId)}`
      : "";

  // Both `objects` and `semantic_assertion` carry `org_id`, and
  // `buildOwnershipFilter` emits an UNQUALIFIED `org_id` predicate
  // designed for single-table reads. Splicing the helper into the joined
  // query would crash on ambiguous column reference. Resolve the
  // visible-object set in a CTE FIRST so the helper's `org_id` resolves
  // against ONLY the `objects` row, then join `semantic_assertion` +
  // `representation` on the de-ambiguated artifact-id list.
  //
  // When `projectId` is ABSENT, exclude project-tagged rows.
  // buildOwnershipFilter naturally admits any project
  // row the actor has via `actor.projectIds`; an UNREFINED slot should
  // NOT receive those rows. The `project_id IS NULL` clause inside the
  // CTE applies only when no projectId is set (otherwise the projectNarrow
  // clause already pins to the specific project).
  const projectExcludeWhenUnset =
    input.projectId === undefined ? " AND o.project_id IS NULL" : "";

  // cinatra#1430: snapshot pins for claimed rows (empty arrays when the
  // caller passed none — every claimed row is then excluded, fail-closed).
  const pins = input.snapshotPins ?? [];
  const pinObjectIdsPh = ph(pins.map((p) => p.objectId));
  const pinRepIdsPh = ph(pins.map((p) => p.representationRevisionId));
  const pinAssertionIdsPh = ph(pins.map((p) => p.semanticAssertionId));

  // cinatra#1896 / epic #1883 §D8 (v1): DASHBOARD-FORM rows are excluded from
  // attachment-hydrated context candidates. A dashboards-artifact twin (§D7)
  // carries the dashboard twin type (the type that declares the core record `dashboard`)
  // (which IS in listArtifacts(), so the type predicate above admits it) and its
  // substrate substance is the published dashboard envelope — a `representation.form =
  // 'dashboard'` row, NOT ingestible file bytes. Such a row can never be
  // hydrated as an LLM attachment (there is no file body to upload to a
  // provider), so were it ever to carry an eligible assertion an accepted
  // extension matches (a user meaning-assertion on a dashboard-typed row, or a
  // future pack meaning assertion) it would resolve as a doomed candidate. Fail
  // closed at the CANDIDATE query: exclude any object holding a dashboard-form
  // representation. Form 'dashboard' is written ONLY by the dashboards twin
  // writer, so this never touches a file-form artifact. This is v1 defense in
  // depth — independent of whether a dashboard row currently acquires an
  // eligible accepted assertion.
  const dashboardFormExclude = `
        AND NOT EXISTS (
          SELECT 1 FROM "${schema}"."representation" rdash
          WHERE rdash.org_id = o.org_id AND rdash.artifact_id = o.id
            AND rdash.form = 'dashboard'
        )`;

  const sql = `
    WITH visible_objects AS (
      SELECT id, org_id, type, owner_level, owner_id, visibility, project_id,
        EXISTS (
          SELECT 1 FROM "${schema}"."semantic_assertion" b
          WHERE b.org_id = o.org_id AND b.artifact_id = o.id
            AND b.assertion_basis = 'binding' AND b.eligibility = 'eligible'
        ) AS is_claimed,
        ${sensitivePackagesSql(schema, ph, { orgId: "o.org_id", id: "o.id", type: "o.type" })} AS sensitive_packages
      FROM "${schema}"."objects" o
      WHERE o.org_id = ${orgIdPh}
        AND (
          o.type = ${artifactTypePh}
          OR o.type = ANY(${artifactTypeIdsPh}::text[])
          OR EXISTS (
            SELECT 1 FROM "${schema}"."semantic_assertion" b
            WHERE b.org_id = o.org_id AND b.artifact_id = o.id
              AND b.assertion_basis = 'binding' AND b.eligibility = 'eligible'
          )
        )
        AND o.deleted_at IS NULL${dashboardFormExclude}
        AND (${ownership.sql})${projectNarrow}${projectExcludeWhenUnset}
    ),
    pins AS (
      SELECT * FROM unnest(${pinObjectIdsPh}::text[], ${pinRepIdsPh}::text[], ${pinAssertionIdsPh}::text[])
        AS p(object_id, rep_id, assertion_id)
    )
    SELECT
      o.id AS artifact_id,
      o.owner_level,
      o.owner_id,
      o.visibility,
      o.project_id,
      sa.id AS semantic_assertion_id,
      sa.extension,
      r.id AS representation_revision_id,
      r.revision
    FROM visible_objects o
    JOIN "${schema}"."semantic_assertion" sa
      ON sa.org_id = o.org_id AND sa.artifact_id = o.id
    JOIN LATERAL (
      -- Generic artifacts: the latest representation revision (unchanged).
      -- CLAIMED rows: ONLY the representation pinned at THIS resolution
      -- (cinatra#1430) — no pin, no candidate — AND that pin must be one of the
      -- two things a claimed row is ever allowed to expose (cinatra#2139):
      --   * its policy-keyed object_content_snapshots representation, or
      --   * a representation THIS HOST'S ARTIFACT WRITER authored, attested by
      --     the shared append-only writer-provenance witness.
      -- The pins are host-derived (captureSnapshotsForContextSlot computes them
      -- immediately before this call and no caller supplies them), so this is
      -- DEFENCE IN DEPTH, not the primary gate: it makes the pin's admissibility
      -- a property of the SQL rather than of the caller, so the candidate rule,
      -- this resolver and both selection-finalizer statements state the same
      -- invariant and cannot drift into a pin that resolves here but is refused
      -- at finalization (or, worse, one that resolves an arbitrary revision of a
      -- claimed row).
      SELECT rep.id, rep.revision, (
        -- The form of the STORED FILE. A snapshot of a row's data is no file of
        -- the item, so it has none.
        SELECT res.mime FROM "${schema}"."resource" res
        WHERE res.id = rep.resource_id AND res.org_id = rep.org_id AND res.kind = 'blob'
          AND NOT EXISTS (
            SELECT 1 FROM "${schema}"."object_content_snapshots" taken
            WHERE taken.org_id = rep.org_id AND taken.object_id = rep.artifact_id
              AND taken.representation_revision_id = rep.id
          )
      ) AS file_form
      FROM "${schema}"."representation" rep
      WHERE rep.org_id = o.org_id AND rep.artifact_id = o.id
        AND (
          (NOT o.is_claimed AND rep.revision = (
            SELECT MAX(r2.revision) FROM "${schema}"."representation" r2
            WHERE r2.org_id = o.org_id AND r2.artifact_id = o.id
          ))
          OR (o.is_claimed AND rep.id = (
            SELECT p.rep_id FROM pins p WHERE p.object_id = o.id LIMIT 1
          ) AND (
            EXISTS (
              SELECT 1 FROM "${schema}"."object_content_snapshots" snap
              WHERE snap.org_id = rep.org_id AND snap.object_id = rep.artifact_id
                AND snap.representation_revision_id = rep.id
            )
            OR (
              -- The witness arm carries the SAME two predicates the candidate
              -- rule and both finalizer statements carry (codex rounds 1 and 2),
              -- so a pin that resolves here is a pin that finalizes and serves:
              --   * the registered-isArtifact PACK-type gate the serve arm also
              --     applies — without it a row whose type changed after its pin
              --     was computed would still resolve and then be refused
              --     everywhere downstream;
              --   * WINNER IDENTITY on the binding this row is resolved AS,
              --     because an eligible binding is not necessarily the live
              --     winner while the reconcile queue is draining.
              o.type = ANY(${artifactTypeIdsPh}::text[])
              AND ${bindingIsCurrentWinnerSql(postgresSchema, {
                orgId: "o.org_id",
                objectId: "o.id",
                objectType: "o.type",
                binding: "sa",
              })}
              AND ${artifactWriterWitnessExistsSql(schema, {
                orgId: "rep.org_id",
                artifactId: "rep.artifact_id",
                representationRevisionId: "rep.id",
              })}
            )
          ))
        )
      LIMIT 1
    ) r ON true
    WHERE sa.eligibility = 'eligible'
      AND ${acceptsItem}
      -- A claimed row's context identity is its BINDING assertion — classic
      -- assertions on a claimed row never resolve as candidates
      -- (claimant-isolation; codex round-2 finding) — and specifically the
      -- EXACT binding the snapshot pin was captured under (codex round-3:
      -- a binding transition between capture and resolve yields NO candidate,
      -- never a mixed old-snapshot/new-identity triple).
      AND (NOT o.is_claimed OR (
        sa.assertion_basis = 'binding'
        AND sa.id = (SELECT p.assertion_id FROM pins p WHERE p.object_id = o.id LIMIT 1)
      ))
    -- A TOTAL row order (cinatra#2815 S3 part 3). Without it the plan decides,
    -- and two eligible assertions on one artifact arrive in whichever order
    -- the plan produced. The JavaScript comparator below is total too; this
    -- makes the INPUT to it total as well, so a reader of the raw statement
    -- sees the same rule the code states.
    ORDER BY o.id, sa.id, r.id
  `;

  const [res] = runPostgresQueriesSync({
    connectionString: conn(),
    queries: [{ text: sql, values: params }],
  });
  type Row = {
    artifact_id: string;
    owner_level: string;
    owner_id: string;
    visibility: string;
    project_id: string | null;
    semantic_assertion_id: string;
    extension: string;
    representation_revision_id: string;
    revision: number;
  };
  const rows = (res?.rows ?? []) as Row[];

  // Map to refs + derive sourceScope from the canonical columns.
  const refs: ResolvedContextRef[] = rows.map((r) => ({
    artifactId: r.artifact_id,
    representationRevisionId: r.representation_revision_id,
    semanticAssertionId: r.semantic_assertion_id,
    extension: r.extension,
    sourceScope: deriveSourceScope(r.owner_level, r.project_id),
    ownerId: r.owner_id,
  }));

  // Sort narrow -> broad (project < user < team < org < workspace), and make
  // the order TOTAL.
  //
  // Scope and artifact id alone left rows TIED: one artifact can carry two
  // eligible assertions from two accepted extensions, and both land at the same
  // tier under the same artifact id. The database returns those in whatever
  // order the plan produced, so an override slot took whichever came first and
  // a later re-plan could take the other, reporting drift against data nobody
  // touched. The tiebreak below finishes the order on the ref's own unique
  // triple, and the statement above orders on it too, so neither layer can
  // leave the choice to chance.
  //
  // A DELIBERATE TWIN of `compareContextRefs` in `context-route-support.ts`,
  // which the pure planner uses. Importing that leaf from here would add it to
  // the chat route's reachable graph, whose locked module budget may only ever
  // shrink; `context-resolver-order-parity.test.ts` pins that the two agree on
  // every axis, so the copy cannot drift in silence.
  refs.sort(resolverRefOrder);

  // An entry that asks for a file form of any package fits every meaning an
  // item has. The item is one item all the same: its first ref stands for it.
  const seen = new Set<string>();
  const items = input.slot.acceptedArtifactExtensions.some(asksForFormOnly)
    ? refs.filter((r) => !seen.has(r.artifactId) && seen.add(r.artifactId))
    : refs;

  // Apply resolutionMode:
  //  - "override" → keep ONLY the rows from the narrowest tier that
  //    produced any match. This is a CANDIDATE set: the FINAL single-ref
  //    collapse happens in the context agent when selectionMode is
  //    "autonomous". When selectionMode is "interactive", the HITL renderer
  //    picks from these candidates. The resolver returns candidates ordered
  //    narrow→broad with deterministic tie-break (artifactId localeCompare)
  //    so the UI / autonomous picker has a stable surface.
  //  - "accumulate" → keep all rows narrow→broad.
  let filtered: ResolvedContextRef[];
  if (input.slot.resolutionMode === "override") {
    if (items.length === 0) {
      filtered = [];
    } else {
      const narrowestScope = items[0].sourceScope;
      filtered = items.filter((r) => r.sourceScope === narrowestScope);
    }
  } else {
    filtered = items;
  }

  // maxItems truncation. minItems is a CALLER concern (the runtime decides
  // what to do when too few candidates are present — typically prompt the
  // user via the interactive selector). A caller that plans across the whole
  // manifest opts out and applies the cap after its own dedupe.
  if (
    input.applyMaxItems !== false &&
    typeof input.slot.maxItems === "number" &&
    filtered.length > input.slot.maxItems
  ) {
    filtered = filtered.slice(0, input.slot.maxItems);
  }
  return filtered;
}

// ---------------------------------------------------------------------------
// Reject `ownerLevel: "project"` at the boundary
// ---------------------------------------------------------------------------

/**
 * Validation helper — explicit assertion that project is NOT a 5th
 * ownership tier. Caller should invoke this at any input
 * boundary where a typed `ownerLevel` is accepted, BEFORE invoking
 * `resolveContextSlot`. Throws on `ownerLevel === "project"`.
 *
 * Exported separately so tests can assert the resolver
 * has a project-not-a-tier guard even if no resolver call path passes
 * `ownerLevel`.
 */
export function rejectProjectAsOwnerLevel(ownerLevel: unknown): void {
  if (ownerLevel === "project") {
    throw new Error(
      "[context-resolver] ownerLevel:'project' is forbidden — project is a refinement, not an ownership tier",
    );
  }
}
