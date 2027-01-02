import "server-only";
import { createHash } from "node:crypto";
import { runPostgresQueriesSync } from "@/lib/postgres-sync";
import {
  getPostgresConnectionString,
  ensurePostgresSchema,
  postgresSchema,
} from "@/lib/database";
import { SEMANTIC_ARTIFACT_OBJECT_TYPE } from "@cinatra-ai/artifacts";
import { readAdmissibleArtifactTypeIdsForOrg } from "./resolve-bound-artifact-type";
import { artifactWriterWitnessExistsSql } from "./artifact-writer-witness";
import type { ActorContext } from "@/lib/authz/actor-context";
// Canonical `object.*` row authorization (cinatra#1428 RBAC matrix): the
// artifact surface enforces the SAME object authorization the objects
// surface routes through `enforceResourceAccess` — this sync core IS that
// decision (single implementation, no drift) — plus its own surface gating.
import {
  decideResourceAccessForActorContext,
  type ResourceForAccessCheck,
} from "@/lib/authz/enforce-resource-access";
import { normalizeOwnerLevel } from "@/lib/authz/resource-ref";
import { getObjectById, listObjectsByFilter, type ObjectRecord } from "@/lib/objects-store";
import {
  objectTypeRegistry,
  isDispositionGovernedType,
  resolveTypeProjectionDisposition,
} from "@cinatra-ai/objects/registry";
import { registerAllObjectTypes } from "@/lib/register-all-object-types";

import previewClassCapsMb from "./preview-transport-class-caps-mb.json";

// The artifact type set, the canonical `object.*` row gate and the authorised
// row read of `getArtifact` (`./artifact-service`) live here, in a module that
// reaches no artifact creation code, so a read that needs only the row can
// take the same checks without the service (cinatra#4893).

// The artifact object-types registry is populated only by
// registerAllObjectTypes() through the artifact extension registration
// bridge. The UI/MCP read paths don't transitively trigger it, so list/get
// would see an empty registry in a fresh process. Idempotent (registry is
// replace-by-id); guarded so it runs at most once per process.
//
// list/get filter on the generic SEMANTIC_ARTIFACT_OBJECT_TYPE (legacy rows,
// until the #1785 A6 purge) PLUS every registered isArtifact pack type read
// from the in-process registry — the A3 writer now stamps a row's EXACT
// declared pack type (`pdf-artifact:document`, …) into `objects.type` instead
// of the retired generic base, so a read filter pinned to the generic literal
// alone would strand every pack-typed row (invisible in the library, 404 in
// get/detail). Reading `objectTypeRegistry.listArtifacts()` keeps the surface
// pluggable: a newly-installed artifact pack appears with zero per-type
// branches here.
let _artifactRegistryReady = false;
export function ensureArtifactRegistry(): void {
  if (_artifactRegistryReady) return;
  registerAllObjectTypes();
  _artifactRegistryReady = true;
}

// The admissible artifact object-type id set. Three sources, unioned:
//   1. the generic base (legacy rows, retired by the A6 purge);
//   2. every registered `isArtifact` pack type (the descriptor path — a
//      `kind:"artifact"` extension's first-class type);
//   3. every DISPOSITION-GOVERNED type whose type-driven projection resolves to
//      `artifact-safe` — a claim-backed HOST type (e.g. `@cinatra-ai/email:body`)
//      that ships an artifact-safe disposition WITHOUT an `isArtifact` descriptor
//      (cinatra#1867). Under the #1854/#1785 claim-based model a type can be
//      artifact-safe by DISPOSITION without being an artifact by DESCRIPTOR; the
//      library keyed only on the descriptor, so a fully-materialized
//      `email:body` row was library-invisible ("No artifacts yet"). This admits
//      it through the SAME #1785 A1 seam (`isDispositionGovernedType` +
//      `resolveTypeProjectionDisposition`) the projector / rebuild / recall use,
//      so the library agrees with those four surfaces on exactly which types are
//      artifact-safe/faceted. THIS disposition lane admits nothing more: a
//      `none`-projection sensitive type (e.g. `email:recipient`) and a
//      `raw`-projection data type are both excluded (only `"artifact-safe"`
//      passes), and an ungoverned data object (no declared disposition) never
//      enters. (Source 2 is independent: an `isArtifact` descriptor type stays
//      admitted regardless of any disposition it also declares.) Admissibility
//      is a TYPE filter only: every row it lets through still passes the
//      unchanged per-row SQL ownership filter AND the canonical `object.read`
//      kernel decision below, so the surface denies exactly what the objects
//      surface denies.
//
// Warms the registry first (idempotent) so the set is complete in a fresh
// process, and reads it at CALL time (never a frozen module-load snapshot) so a
// hot-installed pack/claim is admitted immediately.
export function artifactObjectTypeIds(): Set<string> {
  ensureArtifactRegistry();
  const ids = new Set<string>([SEMANTIC_ARTIFACT_OBJECT_TYPE]);
  for (const def of objectTypeRegistry.listArtifacts()) ids.add(def.type);
  for (const def of objectTypeRegistry.list()) {
    if (
      isDispositionGovernedType(def.type) &&
      resolveTypeProjectionDisposition(def.type) === "artifact-safe"
    ) {
      ids.add(def.type);
    }
  }
  return ids;
}

// ---------------------------------------------------------------------------
// Canonical object authorization (cinatra#1428 RBAC matrix).
//
// A faceted (artifact-eligible) row is governed by canonical `object.*`
// authorization: the artifact surface layers the SAME kernel decision the
// objects surface enforces (`enforceResourceAccess` → shared sync core) on
// top of the SQL ownership filter it already splices. Cross-surface
// invariant: neither surface returns a row the other would deny.
// ---------------------------------------------------------------------------

/** Lift an objects row into the generic authz envelope (objects have no
 *  co-owner table, so coOwnerUserIds is omitted — mirrors the objects MCP
 *  surface's `buildObjectResourceCheck`). */
function artifactRowResourceCheck(rec: ObjectRecord): ResourceForAccessCheck {
  return {
    resourceType: "object",
    resourceId: rec.id,
    organizationId: rec.orgId ?? null,
    ownerLevel: normalizeOwnerLevel(rec.ownerLevel),
    ownerId: rec.ownerId,
    // The reading rule of a run asks it: "organization" and "public" open the
    // row to its organization, any other value does not. `can()` does not.
    // The rule for a personal result asks it too: "team", "organization" or
    // "public" says its owner opened it to others (cinatra#7766).
    visibility: rec.visibility,
    projectId: rec.projectId,
  };
}

/** Sync canonical `object.*` gate for an artifact row. `true` = allowed.
 *  No actor (internal server-side callers) keeps today's trusted-path
 *  semantics — the SQL ownership filter is also skipped for those. */
export function actorPassesObjectAuthz(
  rec: ObjectRecord,
  actor: ActorContext | undefined,
  op: "object.read" | "object.update" | "object.delete",
): boolean {
  if (!actor) return true;
  return (
    decideResourceAccessForActorContext(
      artifactRowResourceCheck(rec),
      actor,
      op,
    ) === null
  );
}

/** One artifact row, actor-scoped: the row read (with the actor's ownership
 *  filter), the artifact type check and the canonical `object.read` decision,
 *  in that order. Null when the row is absent, not an artifact type or not
 *  readable by the actor. */
export function readArtifactRowForActor(input: {
  artifactId: string;
  orgId: string | null;
  actor?: ActorContext;
  allowDeleted?: boolean;
}): ObjectRecord | null {
  const rec = getObjectById(
    input.artifactId,
    { orgId: input.orgId },
    input.actor,
    { allowDeleted: input.allowDeleted },
  );
  if (!rec) return null;
  ensureArtifactRegistry();
  if (!artifactObjectTypeIds().has(rec.type)) return null;
  // Canonical object authorization (cinatra#1428): the kernel `object.read`
  // decision gates this surface exactly like the objects surface — including
  // the `allowDeleted` pin-override branch, which is a tombstone-visibility
  // carve-out, never an authorization backdoor.
  if (!actorPassesObjectAuthz(rec, input.actor, "object.read")) return null;
  return rec;
}

/** Several artifact rows in one query, each with the same filter, type check and
 *  decision as `readArtifactRowForActor`, in the order of the ids. A row that is
 *  absent, no artifact or not readable by the actor is left out. */
export function readArtifactRowsForActor(input: {
  artifactIds: readonly string[];
  orgId: string;
  actor: ActorContext;
}): ObjectRecord[] {
  const ids = [...new Set(input.artifactIds)];
  if (ids.length === 0) return [];
  const rows = listObjectsByFilter({ orgId: input.orgId, ids, limit: ids.length }, input.actor);
  ensureArtifactRegistry();
  const types = artifactObjectTypeIds();
  const readable = new Map(
    rows
      .filter((row) => types.has(row.type) && actorPassesObjectAuthz(row, input.actor, "object.read"))
      .map((row) => [row.id, row]),
  );
  return ids.flatMap((id) => readable.get(id) ?? []);
}

// Serve-side resolver. Tenant isolation is enforced HERE: a representation is
// only resolvable when org_id + artifact_id + representation.id all match. Blob
// identity is always tenant/version scoped; sha is never an addressing/authz
// signal.
//
// Resolves through the semantic data model:
// `representation` -> `resource` -> `artifact_blobs`. Returns `storageKey`
// (resource-bound, dedupe-stable) rather than `blobId` so the blob store opens
// by storage key directly.

export type ServeResolution = {
  storageKey: string;
  mime: string;
  sizeBytes: number;
  /** The recorded sha256 of the bytes, for a reader that checks them (cinatra#4893). Never an address or a permission. */
  sha256?: string;
  /** The bytes are the captured record of a typed row, title included, and not a file of its own (cinatra#7745). */
  contentSnapshot?: boolean;
  originKind: string;
};

export function resolveArtifactVersionForServe(input: {
  orgId: string;
  artifactId: string;
  representationRevisionId: string;
  // The deleted-allowed pin override is ROUTE-only, gated by the route's
  // actor-visibility check. Internal callers (LLM bridge, agent runs) pass
  // `liveOnly: true` so they CANNOT replay a tombstoned-pinned representation:
  // the LLM bridge does not currently enforce per-actor visibility, and the
  // pin override must not widen the bridge's read surface.
  liveOnly?: boolean;
}): ServeResolution | null {
  ensurePostgresSchema();
  const schema = postgresSchema.replaceAll('"', '""');
  // The ADMISSIBLE artifact types for THIS organisation (read at CALL time —
  // never a frozen module-load snapshot): the registered isArtifact pack types
  // TOGETHER WITH the org's live, artifact-safe claim-winner types. A
  // pack-typed row's DIRECT (uploaded/latest, non-snapshot) representation must
  // serve; the generic-literal gate alone 404s it (epic #1785 wave A4).
  //
  // cinatra#3603: the registered list ALONE was a different source of truth
  // from the writer's. A CLAIM-BACKED HOST-REGISTERED type (the claiming pack's
  // name is not the type's namespace, so the artifact bridge never registers it
  // and the host registrar attaches no `isArtifact`) can never be on it, so
  // bytes this host's own artifact writer authored were refused here forever.
  // The helper warms the registry and applies the WRITER's own arbitration.
  const artifactTypeIds = readAdmissibleArtifactTypeIdsForOrg(input.orgId);
  const [res] = runPostgresQueriesSync({
    connectionString: getPostgresConnectionString(),
    queries: [
      {
        // Semantic-model serve path.
        //  - `representation` is the immutable pin (replay-safe);
        //  - `resource` is the substance-keyed dedupe layer (storage_key
        //    + blob_id stored in metadata jsonb — see createSemanticArtifact);
        //  - `artifact_blobs` is the physical-bytes registry.
        //
        // Deleted-allowed serve replay: a tombstoned-but-pinned-by-`artifact_refs`
        // representation MUST stay resolvable until physical GC reclaims the
        // resource. The OR-clause below mirrors the invariant:
        // `o.deleted_at IS NULL` OR a pinning artifact_refs row exists on
        // (artifact, representation).
        text: `SELECT b.storage_key, b.sha256, r.mime, r.size_bytes,
  EXISTS (
    SELECT 1 FROM "${schema}"."object_content_snapshots" own
    WHERE own.org_id = rep.org_id AND own.object_id = rep.artifact_id
      AND own.representation_revision_id = rep.id
  ) AS content_snapshot
FROM "${schema}"."representation" rep
JOIN "${schema}"."resource" r
  ON r.id = rep.resource_id AND r.org_id = rep.org_id
LEFT JOIN "${schema}"."artifact_blobs" b
  ON b.id = (r.metadata->>'blobId') AND b.org_id = r.org_id
JOIN "${schema}"."objects" o
  ON o.id = rep.artifact_id AND o.org_id = rep.org_id
WHERE rep.id = $1 AND rep.artifact_id = $2 AND rep.org_id = $3
  AND r.kind = 'blob'
  AND (
    o.type = $4
    -- cinatra#1430: a typed row's CONTENT SNAPSHOT representation serves by
    -- its IMMUTABLE object_content_snapshots row — never by the row's
    -- CURRENT binding state. Replay-safety: a pinned selection must keep
    -- serving after binding retirement/reclassification (the pin +
    -- retention machinery governs lifetime), and a REPLACEMENT binding
    -- must not indiscriminately admit another claimant's snapshots — the
    -- admission is per-representation, keyed to the exact snapshot row.
    OR EXISTS (
      SELECT 1 FROM "${schema}"."object_content_snapshots" snap
      WHERE snap.org_id = rep.org_id AND snap.object_id = rep.artifact_id
        AND snap.representation_revision_id = rep.id
    )
    -- epic #1785 wave A4: a registered isArtifact PACK-typed row serves its
    -- DIRECT (uploaded/latest, non-snapshot) representation — the A3 writer
    -- stamps the exact pack type into objects.type instead of the retired
    -- generic base. Guarded by NOT-claimed: a CLAIMED row (any eligible
    -- binding) keeps serving ONLY through its content snapshot above
    -- (cinatra#1430 claimant-isolation/redaction preserved), never its
    -- latest representation.
    --
    -- ...EXCEPT a representation THIS HOST'S ARTIFACT WRITER authored
    -- (cinatra#2047 OBS-1). A4's not-claimed guard was written when the A3
    -- writer minted NO binding, so "pack-typed AND claimed" could only mean a
    -- TYPED-DATA row — a row with no bytes of its own, whose only legitimate
    -- content is the policy-keyed object_content_snapshots representation #1430
    -- mints from objects.data (that IS the claimant-isolation/redaction surface:
    -- one claimant must not serve another claimant's snapshot of the SAME row
    -- data). cinatra#1868 then made createSemanticArtifact compose the binding
    -- reconcile into Tx2, so a genuine FILE artifact written on an org that
    -- HOLDS the pack's claim now carries an eligible binding too — and this
    -- guard stranded it: serve -> null, review target "revision-not-member",
    -- typed changes-request BLOCKED on a tombstoned-base witness (the #2047
    -- re-acceptance repro).
    --
    -- The admission is keyed to WRITER PROVENANCE OF THE EXACT REPRESENTATION,
    -- never to caller-supplied data. SCOPE, stated exactly: the predicate admits
    -- representations authored by a HOST ARTIFACT WRITER — createSemanticArtifact
    -- (the artifact write CHOKE POINT the lifecycle contract names and every
    -- materializer calls) and the other host writers, each emitting the
    -- 'create' artifact_audit row carrying this representation_revision_id inside
    -- the SAME transaction as the representation it describes. The table is
    -- append-only and NO objects/MCP write path, route, extension DB port,
    -- migration or trigger can reach it. It is a TRUST-BOUNDARY witness, not a
    -- DB-enforced one: trusted server code or direct SQL could mint it, the same
    -- trust boundary every server-only store already sits behind.
    --
    -- (An objects.data marker such as data.artifactType would NOT do:
    -- objects_save/objects_update merge caller-supplied fields into objects.data,
    -- so a claimed typed-DATA row could forge it and serve unredacted row content
    -- — the codex round caught exactly that; the forgery control in
    -- claimed-production-write-serve-review-2047.integration.test.ts pins it.)
    --
    -- Such a representation has NO snapshot policy to bypass: its bytes ARE its
    -- authored content, not a rendering of the mutable object row, so admitting it
    -- neither reads objects.data as content nor crosses a claimant boundary. A
    -- typed-DATA row keeps the strict snapshot-only path unchanged.
    --
    -- The witness predicate is the SHARED one (artifact-writer-witness.ts), the
    -- same fragment the context-candidate rule, the resolver and both
    -- selection-finalizer statements test — a writer and a reader cannot drift
    -- into "authored bytes no read path admits". The former gap here (the two CMS
    -- capture writers minted form='file' representations WITHOUT the audit row,
    -- so a future claim over either type would have stranded them) is CLOSED:
    -- the preview-capture store emits the witness from that same builder, inside
    -- its own capture transaction, and the page snapshot writer left (#3862).
    OR (
      o.type = ANY($5::text[])
      AND (
        NOT EXISTS (
          SELECT 1 FROM "${schema}"."semantic_assertion" bnd
          WHERE bnd.org_id = rep.org_id AND bnd.artifact_id = rep.artifact_id
            AND bnd.assertion_basis = 'binding' AND bnd.eligibility = 'eligible'
        )
        OR ${artifactWriterWitnessExistsSql(schema, {
          orgId: "rep.org_id",
          artifactId: "rep.artifact_id",
          representationRevisionId: "rep.id",
        })}
      )
    )
  )
  AND (
    o.deleted_at IS NULL
    ${input.liveOnly ? "" : `OR EXISTS (
      SELECT 1 FROM "${schema}"."artifact_refs" ar
      WHERE ar.org_id = rep.org_id
        AND ar.artifact_id = rep.artifact_id
        AND ar.representation_revision_id = rep.id
    )`}
  )
LIMIT 1`,
        values: [
          input.representationRevisionId,
          input.artifactId,
          input.orgId,
          SEMANTIC_ARTIFACT_OBJECT_TYPE,
          artifactTypeIds,
        ],
      },
    ],
  });
  const row = res?.rows?.[0] as
    | {
        storage_key: string | null;
        sha256?: string | null;
        mime: string;
        size_bytes: string | number;
        content_snapshot?: boolean;
      }
    | undefined;
  if (!row || !row.storage_key) return null;
  return {
    storageKey: row.storage_key,
    ...(row.sha256 ? { sha256: row.sha256 } : {}),
    mime: row.mime,
    sizeBytes:
      typeof row.size_bytes === "number"
        ? row.size_bytes
        : Number(row.size_bytes),
    ...(row.content_snapshot === true ? { contentSnapshot: true } : {}),
    // `originKind` is decorative in the serve resolver and is not validated
    // downstream by attachment-resolver ports. Use a static value; semantic
    // identity lives in `semantic_assertion`, and per-row originKind is on
    // `objects.data.originKind` for callers that need it.
    originKind: "upload",
  };
}

// ---------------------------------------------------------------------------
// THE NON-FILE REVISION READER (enabler 0.10 of `PLAN: Agents Lifecycle (C)`,
// cinatra#3027 / epic #3023).
//
// THE ENABLER, IN THE PLAN'S OWN WORDS: "The non-file revision reader: a
// membership-and-projection reader for resources that are not files verifies the
// exact organization, artifact and representation-revision tuple and returns its
// form and the pinned configuration record; the file-serving read stays
// file-only, and non-file props carry no preview or download address."
//
// WHAT IT FIXES, IN THE PLAN'S OWN WORDS: "the review path serves file-backed
// resources only, so a non-file artifact floors before any renderer runs,
// however good the renderer, and a revision of it carries nothing pinned to
// draw."
//
// WHY IT IS A SECOND READER AND NOT A WIDENING OF THE FIRST. The resolver above
// exists to answer "which BYTES may be streamed" — it joins `artifact_blobs`,
// it returns a storage key, and every caller of it hands that key to the blob
// store. A dashboard revision has no bytes and no storage key; widening that
// query to admit it would put a null storage key on a serving path and make
// every byte caller carry a branch it must never take. The plan says so
// directly: "the file-serving read stays file-only". So this is a sibling
// reader with the SAME tenant rule and a different projection.
//
// THE TENANT RULE IS IDENTICAL, and deliberately copied rather than shared:
// org_id + artifact_id + representation.id must all match, the object must be an
// artifact type, and a tombstoned object is refused unless a pinning
// `artifact_refs` row keeps it alive (the historical reading of enabler 0.9).
// A reader that quietly used a laxer rule than the byte reader would be a
// tenant-isolation hole with no bytes to make it obvious.
//
// THE PINNED CONFIGURATION RECORD lives on the REVISION, under the reserved
// `pinnedConfiguration` key of `representation.classifier_signals` — the only
// per-revision jsonb the substrate carries. That location is this slice's own
// call and is recorded as a deviation: the plan fixes that the record is
// "written by the owning system's twin writer on every upsert" and per-revision,
// but names no column, and a new column would be a migration this slice's issue
// says it does not expect. The dashboard twin writer that fills it is the
// sibling plan's ("the dashboard's is the first, wired in the sibling plan"), so
// TODAY this reader returns a null configuration for every existing dashboard
// revision — and says so honestly rather than inventing one.
// ---------------------------------------------------------------------------

/** The two non-file representation forms the substrate admits
 *  (`representation_form_chk`: 'file' | 'connectorRef' | 'dashboard'). */
export type NonFileRepresentationForm = "connectorRef" | "dashboard";

/** The reserved key the per-revision configuration record is written under. */
export const PINNED_CONFIGURATION_SIGNAL_KEY = "pinnedConfiguration";

export type NonFileRevisionResolution = {
  /** The form the substrate recorded for this revision — never a caller claim. */
  form: NonFileRepresentationForm;
  /** The resource's mime (e.g. `application/vnd.cinatra.dashboard+json`). */
  mime: string;
  /** The pinned configuration record for THIS revision, or null when the owning
   *  system's twin writer has not written one for it. */
  configuration: unknown | null;
  /** A stable digest of that record — the value a data capability is sealed to
   *  (enabler 0.12) — or null when there is no record. */
  configurationDigest: string | null;
};

/** Canonical JSON: object keys sorted at every depth, so two structurally equal
 *  configurations always digest identically. */
function canonicalJson(value: unknown): string {
  const norm = (v: unknown): unknown => {
    if (v === null || typeof v !== "object") return v;
    if (Array.isArray(v)) return v.map(norm);
    const o = v as Record<string, unknown>;
    const out: Record<string, unknown> = {};
    for (const k of Object.keys(o).sort()) out[k] = norm(o[k]);
    return out;
  };
  return JSON.stringify(norm(value));
}

/** The digest a data capability seals and the content channel carries. */
export function pinnedConfigurationDigest(configuration: unknown): string {
  return createHash("sha256").update(canonicalJson(configuration), "utf8").digest("hex");
}

/**
 * Resolve ONE non-file representation revision: verify the exact
 * (organization, artifact, representation-revision) tuple and project the
 * revision's form plus its pinned configuration record.
 *
 * `null` for every failure — a tuple that does not match, a FILE revision
 * (which belongs to the byte reader), a row in another tenant, or a tombstoned
 * object with no pin. One answer, so nothing here is an existence oracle.
 *
 * `liveOnly` defaults to TRUE, the safe reading: only the run-/gate-authorized
 * HISTORICAL reader of enabler 0.9 passes `false`, and it does so only after the
 * gate has vouched for the exact revision.
 */
export function resolveNonFileArtifactRevision(input: {
  orgId: string;
  artifactId: string;
  representationRevisionId: string;
  liveOnly?: boolean;
}): NonFileRevisionResolution | null {
  ensurePostgresSchema();
  const schema = postgresSchema.replaceAll('"', '""');
  // cinatra#3603: the same source the serve arm above uses — the registered
  // artifact types plus this organisation's artifact-safe claim winners.
  const artifactTypeIds = readAdmissibleArtifactTypeIdsForOrg(input.orgId);
  const liveOnly = input.liveOnly !== false;
  const [res] = runPostgresQueriesSync({
    connectionString: getPostgresConnectionString(),
    queries: [
      {
        text: `SELECT rep.form, r.mime, rep.classifier_signals
FROM "${schema}"."representation" rep
JOIN "${schema}"."resource" r
  ON r.id = rep.resource_id AND r.org_id = rep.org_id
JOIN "${schema}"."objects" o
  ON o.id = rep.artifact_id AND o.org_id = rep.org_id
WHERE rep.id = $1 AND rep.artifact_id = $2 AND rep.org_id = $3
  AND rep.form <> 'file'
  AND r.kind <> 'blob'
  AND (o.type = $4 OR o.type = ANY($5::text[]))
  AND (
    o.deleted_at IS NULL
    ${liveOnly ? "" : `OR EXISTS (
      SELECT 1 FROM "${schema}"."artifact_refs" ar
      WHERE ar.org_id = rep.org_id
        AND ar.artifact_id = rep.artifact_id
        AND ar.representation_revision_id = rep.id
    )`}
  )
LIMIT 1`,
        values: [
          input.representationRevisionId,
          input.artifactId,
          input.orgId,
          SEMANTIC_ARTIFACT_OBJECT_TYPE,
          artifactTypeIds,
        ],
      },
    ],
  });
  const row = res?.rows?.[0] as
    | { form: string; mime: string; classifier_signals: unknown }
    | undefined;
  if (!row) return null;
  if (row.form !== "connectorRef" && row.form !== "dashboard") return null;

  let signals: Record<string, unknown> | null = null;
  const raw = row.classifier_signals;
  if (typeof raw === "string") {
    try {
      const parsed: unknown = JSON.parse(raw);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        signals = parsed as Record<string, unknown>;
      }
    } catch {
      signals = null;
    }
  } else if (raw && typeof raw === "object" && !Array.isArray(raw)) {
    signals = raw as Record<string, unknown>;
  }
  const configuration =
    signals && Object.hasOwn(signals, PINNED_CONFIGURATION_SIGNAL_KEY)
      ? (signals[PINNED_CONFIGURATION_SIGNAL_KEY] ?? null)
      : null;

  return {
    form: row.form,
    mime: row.mime,
    configuration,
    configurationDigest: configuration === null ? null : pinnedConfigurationDigest(configuration),
  };
}

// The host SAFE-TRANSPORT FORMAT SET — the text forms a build-bundled SYSTEM base
// may inline-serve WITHOUT naming them itself. It only shrinks (cinatra#4847): a
// system base that names a form exactly on its own `preview` renderer is bound to
// it from that declaration, so such a form needs no line here.
//
// ROLE (cinatra#1630 AC-2, the preview-serving decoupling): this set is NO LONGER
// the preview route's eligibility gate. Preview eligibility now resolves through
// the effective representation-provider CAPABILITY (`isInlineTransportEligible`,
// `src/app/artifacts/[id]/renderer-resolution.ts`) — so an admitted marketplace
// preview provider can add a previewable type WITHOUT a host edit, and an
// archived/retired provider fails closed. What this set still does is BOUND the
// system bases together with their own declarations: the boot registrar
// (`system-artifact-renderer-registrar.ts`) binds a base only to a form that stands
// here or that the base names exactly on its `preview` renderer, and never to one
// that can run script or whose transport class the preview route does not serve. So
// a raw wildcard can never claim a row the byte transport cannot safely render
// (e.g. `image/bmp`, `audio/midi`, `video/quicktime`). A moderated marketplace
// provider's exact forms are trusted as declared + admitted.
//
// The download route NEVER consults this set — it always serves
// `Content-Disposition: attachment`. `downloadDispositionFor` + `previewDispositionFor`
// stay two distinct helpers so neither can be subverted into the other's behaviour;
// they are unit-paired in `__tests__/dispositions.test.ts`.
//
// HTML is absent because it would execute scripts even under the preview sandbox
// (metadata-card fallback, not an inline render). The set stays exact-string (NO
// wildcard matching).
const PREVIEW_INLINE_MIME_ALLOWLIST: ReadonlySet<string> = new Set([
  "text/markdown",
  "text/x-markdown",
  "text/plain",
  // Required text/JSON bases (epic #1883 A1): non-executable text formats that
  // render safely under the same preview sandbox CSP + `nosniff` as text/plain
  // (no script surface). text-artifact's `text/csv` is served inline by this line
  // alone; json-artifact also names `application/json` on its own `preview`. Their
  // detail renderers (a sandboxed text frame / the collapsible JSON tree) fetch
  // `urls.preview`, which 415s a form that neither this set nor a package names.
  "text/csv",
  "application/json",
]);

/** Test-only export so unit tests + the boot registrar can reason about the
 * host safe-transport format set without importing the production constant
 * directly (keeps the production set private-by-convention). These are the forms
 * a system base need not name itself (see the constant's doc) — NOT the preview route's
 * eligibility gate, which resolves through the representation-provider capability. */
export const PREVIEW_INLINE_MIME_ALLOWLIST_FOR_TESTS = PREVIEW_INLINE_MIME_ALLOWLIST;

// Byte caps by TRANSPORT CLASS (the MIME's top-level type) — host safe-transport
// policy applied WITHOUT naming concrete MIMEs (cinatra#1630 AC-2). These values
// reproduce the prior per-MIME caps exactly (every image was 25MB, every audio
// 100MB, every video 500MB, text 10MB, pdf/application 100MB) — a same-class
// format now deliberately inherits the class cap. The preview path is for inline
// rendering, not unbounded transport; the download route is uncapped (and always
// `attachment`) so a user can still grab large artifacts wholesale. Media
// (audio/video) is range-served (never buffered wholesale), so the cap bounds
// which artifacts are previewable — not per-request transfer size.
//
// THE ONE LIST of the classes the preview route serves (cinatra#4847) is
// `preview-transport-class-caps-mb.json` (class to MB): the route reads it for the
// cap, the system registrar binds no form outside it, and the two display audits
// under scripts/audit/ load the same file.
const ONE_MB = 1024 * 1024;
const PREVIEW_CLASS_CAPS_MB: Readonly<Record<string, number>> = previewClassCapsMb;

/** The transport class (top-level MIME type) a byte cap is keyed by. */
function transportClassOf(mime: string): string {
  const slash = mime.indexOf("/");
  return slash > 0 ? mime.slice(0, slash) : mime;
}

/** The preview route's byte cap for `mime`, or undefined when its transport
 * class is not served (the route then answers 415). */
export function previewByteCapFor(mime: string): number | undefined {
  const transportClass = transportClassOf(mime);
  return Object.hasOwn(PREVIEW_CLASS_CAPS_MB, transportClass)
    ? PREVIEW_CLASS_CAPS_MB[transportClass] * ONE_MB
    : undefined;
}

function sanitizeFilename(filename: string): string {
  return filename.replace(/[^\w.\- ]+/g, "_").slice(0, 120) || "artifact";
}

/**
 * Disposition header for the DOWNLOAD route. ALWAYS `attachment` — never
 * `inline`, regardless of MIME type. Used by
 * `src/app/api/artifacts/[artifactId]/versions/[versionId]/content/route.ts`.
 *
 * Guardrail: this helper and `previewDispositionFor` do NOT share
 * a code path that could be subverted by a future MIME-allowlist edit. Any
 * change here must keep the always-`attachment` contract intact (proven
 * by `dispositions.test.ts`).
 */
export function downloadDispositionFor(_mime: string, filename: string): string {
  return `attachment; filename="${sanitizeFilename(filename)}"`;
}

/**
 * Disposition header for the PREVIEW route. Returns `inline` when the caller
 * has resolved the representation as inline-transport eligible (through the
 * representation-provider capability — see `isInlineTransportEligible`),
 * otherwise `attachment` as the safe default. Takes the RESOLVED eligibility
 * boolean rather than the MIME so the disposition can never re-derive a stale
 * concrete-MIME allowlist (cinatra#1630 AC-2): eligibility is decided once, at
 * the capability, and the route 415s an ineligible representation before this
 * helper is reached — so on the served path this is always `inline`.
 *
 * Guardrail: this helper and `downloadDispositionFor` stay two distinct
 * helpers (unit-paired in `dispositions.test.ts`) so a preview refactor can
 * never make the download route serve `inline`.
 *
 * Used by
 * `src/app/api/artifacts/[artifactId]/versions/[versionId]/preview/route.ts`.
 */
export function previewDispositionFor(inlineEligible: boolean, filename: string): string {
  const safe = sanitizeFilename(filename);
  return inlineEligible
    ? `inline; filename="${safe}"`
    : `attachment; filename="${safe}"`;
}
