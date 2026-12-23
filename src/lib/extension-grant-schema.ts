// Extracted bootstrap-DDL string leaves for `drizzle-store.ts`.
//
// This module is a small collection of pure string builders with ZERO imports
// (a synchronous leaf, safe for `drizzle-store.ts`'s synchronous `require()`
// composition; see the postgres-sync-leaf-imports test). Each exported function
// returns DDL `{ text }[]` spread into `buildCreateStoreSchemaQueries` so a fresh
// DB provisions the shape (per migrations/README.md). The DDL lives HERE rather
// than inline because drizzle-store.ts is a baselined file-size-ratchet
// bottleneck at its ceiling — AND because keeping every such leaf in ONE already
// route-graph-counted module (rather than one file per concern) keeps the locked
// routes' reachable first-party graph UNCHANGED (no new node per DDL extraction).
// The file name is retained (not renamed) so the `**/extension-*grant*`
// high-risk-path glob keeps covering the grant DDL below.
//
// Contents:
//   - capabilityOwnershipGrantSchemaQueries — the S0 capability-ownership grant
//     table + anti-squat indexes (a NET-NEW table; additive, no migration).
//   - widgetStreamMetadataGrantSchemaQueries — the widget-stream metadata grant
//     table + anti-squat indexes (widget-stream runtime trust, slice 1; a
//     NET-NEW table; additive, no migration — same precedent as S0 above).
//   - versionIdentitySchemaQueries — the cinatra#1040 S1 version-identity
//     evolution of installed_extension + extension_install_ops (transformational;
//     ships with migrations/core/core__0022 — see that function's own note).
//   - projectDispatchSchemaQueries — the cinatra#1032 dynamic-dispatch
//     primitive's dispatch-attempt ledger + project lease (NET-NEW tables;
//     additive, ships with migrations/core/core__0024 per the core__0007
//     keep-paths-aligned precedent).
//   - dependencyEdgeSchemaQueries — the cinatra#1040 S2 extension_dependency_edge
//     table + the jsonb→edge-rows migration mirror (transformational; ships with
//     migrations/core/core__0025 — see that function's own note).
//   - projectInstancesSchemaQueries — the cinatra#1032 deliverable-3
//     project-instance registry (NET-NEW table; additive, ships with
//     migrations/core/core__0026 per the core__0007/core__0024 precedent).
//   - installedConnectorDeclarationSchemaQueries — the cinatra#5317 column for a
//     connector's declared connection fields on installed_extension (additive,
//     ships with migrations/core/core__0145).
//   - extensionCreationRequestSchemaQueries — the cinatra#6304 proposal table of
//     artifact types and skill packages (NET-NEW table; additive, no migration).

/** DDL for the admin-approved `extension_capability_ownership_grant` table +
 * its anti-squat partial unique indexes. Spread into
 * `buildCreateStoreSchemaQueries`. */
export function capabilityOwnershipGrantSchemaQueries(schemaName: string): { text: string }[] {
  return [
    // Runtime installer — admin-approved CAPABILITY-OWNERSHIP grants (the
    // capability-ownership grant, S0). Decides WHICH runtime-installed package
    // OWNS a credential-store token key (`connector_config:<token_config_key>`,
    // e.g. the widget-auth store). A package self-declaring
    // `cinatra.widgetStream.auth.tokenConfigKey` does NOT, by that declaration
    // alone, become the trusted owner — ownership is an admin-approved grant
    // (auto-approved ONLY for a `trusted-signed` install, the same capability
    // split as host ports / host DDL). manifest_binding_hash resets an approval
    // to pending when the declared claim changes; status gates resolution.
    // Modeled on `extension_host_port_grant` — no net-new crypto.
    { text: `CREATE TABLE IF NOT EXISTS "${schemaName.replaceAll('"', '""')}"."extension_capability_ownership_grant" (
      id text PRIMARY KEY DEFAULT gen_random_uuid()::text,
      package_name text NOT NULL,
      org_id text,
      token_config_key text NOT NULL,
      manifest_binding_hash text NOT NULL,
      status text NOT NULL DEFAULT 'pending',
      approved_by text,
      created_at timestamptz NOT NULL DEFAULT now(),
      updated_at timestamptz NOT NULL DEFAULT now(),
      UNIQUE (package_name, org_id, token_config_key)
    )` },
    { text: `CREATE INDEX IF NOT EXISTS extension_capability_ownership_grant_token_idx ON "${schemaName.replaceAll('"', '""')}"."extension_capability_ownership_grant" (token_config_key, org_id)` },
    // Global-scope (org_id IS NULL) uniqueness of a package's grant per token
    // key: the table UNIQUE(package_name, org_id, token_config_key) does NOT
    // dedupe NULL org_id (SQL NULLs are distinct), so a partial index enforces one
    // global row per (package, token key).
    { text: `CREATE UNIQUE INDEX IF NOT EXISTS extension_capability_ownership_grant_pkg_token_global_uniq ON "${schemaName.replaceAll('"', '""')}"."extension_capability_ownership_grant" (package_name, token_config_key) WHERE org_id IS NULL` },
    // ANTI-SQUATTING (the capability-ownership grant design headline): at most
    // ONE approved owner per (token key, org). Two approved owners for the same
    // token store is a write-time impossibility — a squatting approval fails with
    // a unique violation, never a silent second owner. A plain partial index does
    // NOT constrain org_id IS NULL (NULLs are distinct), so the global scope has
    // its own approved-uniqueness index below.
    { text: `CREATE UNIQUE INDEX IF NOT EXISTS extension_capability_ownership_grant_approved_token_uniq ON "${schemaName.replaceAll('"', '""')}"."extension_capability_ownership_grant" (token_config_key, org_id) WHERE status = 'approved' AND org_id IS NOT NULL` },
    { text: `CREATE UNIQUE INDEX IF NOT EXISTS extension_capability_ownership_grant_approved_token_global_uniq ON "${schemaName.replaceAll('"', '""')}"."extension_capability_ownership_grant" (token_config_key) WHERE status = 'approved' AND org_id IS NULL` },
    { text: `DO $$
      BEGIN
        IF NOT EXISTS (
          SELECT 1 FROM information_schema.table_constraints
          WHERE table_schema = '${schemaName.replaceAll("'", "''")}'
            AND table_name = 'extension_capability_ownership_grant'
            AND constraint_name = 'extension_capability_ownership_grant_status_check'
        ) THEN
          ALTER TABLE "${schemaName.replaceAll('"', '""')}"."extension_capability_ownership_grant"
            ADD CONSTRAINT extension_capability_ownership_grant_status_check
            CHECK (status IN ('pending', 'approved', 'revoked'));
        END IF;
      END $$;` },
  ];
}

/** DDL for the admin-approved `extension_widget_stream_metadata_grant` table
 * (widget-stream runtime trust, slice 1) + its anti-squat partial unique
 * indexes. Spread into `buildCreateStoreSchemaQueries`. */
export function widgetStreamMetadataGrantSchemaQueries(schemaName: string): { text: string }[] {
  const q = schemaName.replaceAll('"', '""');
  return [
    // Runtime installer — admin-approved WIDGET-STREAM METADATA grants (the
    // sibling of `extension_capability_ownership_grant` above; same mechanism
    // shape, distinct capability discriminator: the AGENT SLUG). Decides which
    // runtime-installed package may serve a widget-stream agent slug, at
    // EXACTLY which approved definition: `binding_hash_v2` is sha256 over the
    // strict canonical v:2 canon (slug, module/factory, relay target, skill
    // capability, context fields, label/subjectNoun, auth incl. the pinned
    // requireUserToken:true) — ANY canon change re-pends. NEVER auto-approved
    // (no trust tier bypasses the admin); a `revoked` row is a durable
    // tombstone an install can never resurrect; approval is a CAS on the exact
    // displayed hash. `canon_json` is stored for admin display; the hash
    // comparison is authoritative. `row_version` feeds the point-of-use
    // re-assert descriptor of the runtime resolver arm (a later slice).
    { text: `CREATE TABLE IF NOT EXISTS "${q}"."extension_widget_stream_metadata_grant" (
      id text PRIMARY KEY DEFAULT gen_random_uuid()::text,
      package_name text NOT NULL,
      org_id text,
      agent_slug text NOT NULL,
      binding_hash_v2 text NOT NULL,
      canon_json text NOT NULL,
      status text NOT NULL DEFAULT 'pending',
      approved_by text,
      revoked_by text,
      revoked_at timestamptz,
      row_version integer NOT NULL DEFAULT 1,
      created_at timestamptz NOT NULL DEFAULT now(),
      updated_at timestamptz NOT NULL DEFAULT now(),
      CONSTRAINT extension_widget_stream_metadata_grant_status_check
        CHECK (status IN ('pending', 'approved', 'revoked')),
      UNIQUE (package_name, org_id, agent_slug)
    )` },
    { text: `CREATE INDEX IF NOT EXISTS extension_widget_stream_metadata_grant_slug_idx ON "${q}"."extension_widget_stream_metadata_grant" (agent_slug, org_id)` },
    // Global-scope (org_id IS NULL) uniqueness of a package's grant per slug:
    // the table UNIQUE(package_name, org_id, agent_slug) does NOT dedupe NULL
    // org_id (SQL NULLs are distinct), so a partial index enforces one global
    // row per (package, slug) — the DURABLE grant identity a revocation
    // tombstone lives on.
    { text: `CREATE UNIQUE INDEX IF NOT EXISTS extension_widget_stream_metadata_grant_pkg_slug_global_uniq ON "${q}"."extension_widget_stream_metadata_grant" (package_name, agent_slug) WHERE org_id IS NULL` },
    // ANTI-SQUATTING: at most ONE approved metadata grant per (slug, org
    // scope) — REGARDLESS of package (the runtime resolver serves by slug). A
    // squatting approval fails with a unique violation, never a silent second
    // server. A plain partial index does NOT constrain org_id IS NULL (NULLs
    // are distinct), so the global scope has its own index.
    { text: `CREATE UNIQUE INDEX IF NOT EXISTS extension_widget_stream_metadata_grant_approved_slug_uniq ON "${q}"."extension_widget_stream_metadata_grant" (agent_slug, org_id) WHERE status = 'approved' AND org_id IS NOT NULL` },
    { text: `CREATE UNIQUE INDEX IF NOT EXISTS extension_widget_stream_metadata_grant_approved_slug_global_uniq ON "${q}"."extension_widget_stream_metadata_grant" (agent_slug) WHERE status = 'approved' AND org_id IS NULL` },
  ];
}

/**
 * DDL for the version-identity evolution of `installed_extension` and
 * `extension_install_ops` (cinatra#1040 S1). Spread into
 * `buildCreateStoreSchemaQueries` AFTER both tables' CREATE statements (every
 * statement references its table by name).
 *
 * This bootstrap mirrors migration `migrations/core/core__0022_extension-version-identity.mjs`
 * idempotently: a FRESH database is born at the target shape (and ledger-fakes
 * the migration chain), and an UPGRADED database converges through this pass
 * before the runner executes 0022 as a no-op. Every statement is IF [NOT] EXISTS
 * / guarded, so re-running on any lineage is a no-op. The change is
 * transformational (a NOT NULL column + new unique indexes over tables that
 * already hold rows), so it ALSO ships the core__0022 runner module + its
 * manifest entry — the schema-migration / upgrade-proof gates' required artifact.
 */
export function versionIdentitySchemaQueries(schemaName: string): { text: string }[] {
  const q = schemaName.replaceAll('"', '""'); // identifier-position quote
  return [
    // -------------------------------------------------------------------------
    // installed_extension — VERSION becomes part of the storage identity, and
    // is_default marks the one version that owns the package's unversioned
    // global name (cinatra#1040 S1).
    // -------------------------------------------------------------------------
    // version: additive nullable first (safe on a populated table), backfilled
    // from the source's own version, then constrained NOT NULL. verdaccio /
    // bundled sources carry `source.version`; git / local sources carry NONE
    // — the COALESCE floor '0.0.0' for those is LOAD-BEARING (a NULL version
    // could never satisfy the NOT NULL identity column).
    { text: `ALTER TABLE "${q}"."installed_extension" ADD COLUMN IF NOT EXISTS version text` },
    { text: `UPDATE "${q}"."installed_extension" SET version = COALESCE(source->>'version', '0.0.0') WHERE version IS NULL` },
    { text: `ALTER TABLE "${q}"."installed_extension" ALTER COLUMN version SET NOT NULL` },
    // is_default: NOT NULL DEFAULT true self-backfills every existing row to the
    // default (each is the sole row for its identity today — see the one-default
    // index note below), so no separate backfill statement is needed.
    { text: `ALTER TABLE "${q}"."installed_extension" ADD COLUMN IF NOT EXISTS is_default boolean NOT NULL DEFAULT true` },
    // Identity now includes version: drop the pre-#1040 identity indexes (keyed
    // on org/owner/package WITHOUT version) and recreate them WITH version under
    // new names (a same-name CREATE IF NOT EXISTS would skip the rebuild on an
    // upgraded DB that still carries the old-shape index).
    { text: `DROP INDEX IF EXISTS "${q}".installed_extension_identity_org_idx` },
    { text: `DROP INDEX IF EXISTS "${q}".installed_extension_identity_platform_idx` },
    { text: `CREATE UNIQUE INDEX IF NOT EXISTS installed_extension_identity_org_v_idx
  ON "${q}"."installed_extension"
    (organization_id, owner_level, owner_id, package_name, version)
  WHERE organization_id IS NOT NULL` },
    { text: `CREATE UNIQUE INDEX IF NOT EXISTS installed_extension_identity_platform_v_idx
  ON "${q}"."installed_extension"
    (owner_level, owner_id, package_name, version)
  WHERE organization_id IS NULL` },
    // ONE DEFAULT PER (org, owner, package): at most one is_default row per
    // identity-minus-version. SAFE to build on existing data because the
    // pre-#1040 identity indexes were unique on (org, owner, package) WITHOUT
    // version, so every existing row is the SOLE row for its identity and its
    // self-backfilled is_default=true can never collide. Postgres treats NULLs
    // as distinct under a plain unique, so the org-NULL scope needs its own twin.
    { text: `CREATE UNIQUE INDEX IF NOT EXISTS installed_extension_one_default_org_idx
  ON "${q}"."installed_extension"
    (organization_id, owner_level, owner_id, package_name)
  WHERE is_default AND organization_id IS NOT NULL` },
    { text: `CREATE UNIQUE INDEX IF NOT EXISTS installed_extension_one_default_platform_idx
  ON "${q}"."installed_extension"
    (owner_level, owner_id, package_name)
  WHERE is_default AND organization_id IS NULL` },
    // -------------------------------------------------------------------------
    // extension_install_ops — re-key the append-only finalized-anchor
    // uniqueness (cinatra#158 / core__0005) to include version (cinatra#1040 S1),
    // so one finalized op is the anchor PER (package, org, version).
    // -------------------------------------------------------------------------
    // NOT NULL DEFAULT '0.0.0' (no source column to derive from). A NULLABLE
    // version would be a correctness trap: SQL treats NULLs as distinct under a
    // unique index, so two NULL-version finalized rows for one scope would BOTH
    // be admitted — defeating the single-anchor invariant. The '0.0.0' floor
    // preserves it and matches the installed_extension floor.
    { text: `ALTER TABLE "${q}"."extension_install_ops" ADD COLUMN IF NOT EXISTS version text NOT NULL DEFAULT '0.0.0'` },
    { text: `DROP INDEX IF EXISTS "${q}".extension_install_ops_one_finalized` },
    { text: `DROP INDEX IF EXISTS "${q}".extension_install_ops_one_finalized_global` },
    { text: `CREATE UNIQUE INDEX IF NOT EXISTS extension_install_ops_one_finalized_v
  ON "${q}"."extension_install_ops" (package_name, org_id, version) WHERE phase = 'finalized'` },
    { text: `CREATE UNIQUE INDEX IF NOT EXISTS extension_install_ops_one_finalized_v_global
  ON "${q}"."extension_install_ops" (package_name, version) WHERE phase = 'finalized' AND org_id IS NULL` },
  ];
}

// ---------------------------------------------------------------------------
// Dynamic-dispatch primitive storage (cinatra#1032 deliverable 2).
// Two brand-new ADDITIVE tables (companion migration core__0024 ships the same
// DDL for the operator-upgrade path per the core__0007 precedent; the Drizzle
// mirrors live in packages/agents/src/schema.ts):
//   project_dispatch_attempts — the dispatch-attempt LEDGER: one row per
//   deliberate dispatch attempt, UNIQUE (org_id, item_natural_key,
//   action_version); written AHEAD of createAgentRun with the deterministically
//   derived idempotency_key passed VERBATIM, so a crashed tick re-converges
//   onto the SAME child run instead of dispatching a duplicate. run_id is
//   provenance only — deliberately NO foreign key (the ledger is append-only
//   history that outlives the operational run row). The immutable attempt
//   identity includes the worker binding (role, package, version-constraint
//   fingerprint).
//   project_leases — the project-level lease (single active tick per PM
//   project scope), keyed (org_id, project_ref), heartbeat/expiry columns and
//   a fencing `version` bumped on every (re)acquisition.
// ---------------------------------------------------------------------------

/** project_dispatch_attempts + project_leases CREATE TABLE / CREATE INDEX DDL.
 * Spread into buildCreateStoreSchemaQueries after the agent_run_pm_links
 * block. */
export function projectDispatchSchemaQueries(schemaName: string): { text: string }[] {
  const q = schemaName.replaceAll('"', '""');
  return [
    {
      text: `CREATE TABLE IF NOT EXISTS "${q}"."project_dispatch_attempts" (
      id text PRIMARY KEY,
      org_id text NOT NULL,
      project_ref text NOT NULL,
      item_natural_key text NOT NULL,
      action_version integer NOT NULL,
      worker_role text NOT NULL,
      worker_package text NOT NULL,
      worker_version_constraint text NOT NULL,
      idempotency_key text NOT NULL,
      run_id text,
      status text NOT NULL DEFAULT 'pending',
      error text,
      version integer NOT NULL DEFAULT 0,
      created_at timestamptz NOT NULL DEFAULT now(),
      updated_at timestamptz NOT NULL DEFAULT now(),
      CONSTRAINT project_dispatch_attempts_status_check
        CHECK (status IN ('pending', 'dispatched', 'failed')),
      CONSTRAINT project_dispatch_attempts_action_version_check
        CHECK (action_version >= 0)
    )`,
    },
    {
      text: `CREATE UNIQUE INDEX IF NOT EXISTS project_dispatch_attempts_item_action_uniq ON "${q}"."project_dispatch_attempts" (org_id, item_natural_key, action_version)`,
    },
    {
      text: `CREATE INDEX IF NOT EXISTS project_dispatch_attempts_project_idx ON "${q}"."project_dispatch_attempts" (org_id, project_ref)`,
    },
    {
      text: `CREATE TABLE IF NOT EXISTS "${q}"."project_leases" (
      org_id text NOT NULL,
      project_ref text NOT NULL,
      holder_id text NOT NULL,
      acquired_at timestamptz NOT NULL DEFAULT now(),
      heartbeat_at timestamptz NOT NULL DEFAULT now(),
      expires_at timestamptz NOT NULL,
      version integer NOT NULL DEFAULT 1,
      PRIMARY KEY (org_id, project_ref)
    )`,
    },
  ];
}

/**
 * DDL for the `extension_dependency_edge` table (cinatra#1040 S2): dependency
 * edges move OFF the `installed_extension.dependencies` row jsonb into
 * first-class rows carrying the declared edge (package / kind / edgeType /
 * versionConstraint / requirement, declared order) PLUS the write-time
 * resolution (`resolved_install_id` — WHICH installed row satisfied the edge —
 * and a free-form `resolution_reason` provenance note). Spread into
 * `buildCreateStoreSchemaQueries` AFTER the installed_extension CREATE (the
 * FKs reference it).
 *
 * This bootstrap mirrors migration `migrations/core/core__0025_extension-dependency-edge.mjs`
 * idempotently (the S1 convention): a FRESH database is born at the target
 * shape — edge table present, NO `dependencies` jsonb column (the
 * installed_extension CREATE above no longer declares it) — and ledger-fakes
 * the chain; an UPGRADED database converges through the guarded DO block below
 * (preflight-validate → backfill with per-declaring-row scoped resolution →
 * drop the jsonb column) before the runner executes 0025 as a no-op. The
 * block only runs while the legacy column exists, so re-running on any
 * lineage is a no-op. The change is transformational (a backfill + a column
 * drop over a table that already holds rows), so it ALSO ships the core__0025
 * runner module + manifest entry — the schema-migration / upgrade-proof
 * gates' required artifact.
 *
 * Resolution rule (the SINGLE rule, mirrored by the canonical store's
 * write-time resolver and the closure engine's name-lookup fallback): the
 * DECLARING row's own-org live (active|locked) row first, then the platform
 * row — a platform-scoped dependent binds only platform rows — preferring the
 * DEFAULT version, deterministic id tie-break. A missing target backfills
 * UNRESOLVED (NULL) so the gates' name-fallback keeps pre-S2 healing
 * semantics.
 */
export function dependencyEdgeSchemaQueries(schemaName: string): { text: string }[] {
  const q = schemaName.replaceAll('"', '""'); // identifier-position quote
  const lit = schemaName.replaceAll("'", "''"); // literal-position quote
  return [
    { text: `CREATE TABLE IF NOT EXISTS "${q}"."extension_dependency_edge" (
  id text PRIMARY KEY,
  dependent_install_id text NOT NULL REFERENCES "${q}"."installed_extension"(id) ON DELETE CASCADE,
  declared_package_name text NOT NULL,
  declared_kind text,
  declared_role text CONSTRAINT extension_dependency_edge_declared_role_chk CHECK (declared_role IS NULL OR declared_role IN ('matcher','authoring')),
  edge_type text NOT NULL CHECK (edge_type IN ('runtime','install-time','peer')),
  requirement text NOT NULL CHECK (requirement IN ('required','optional')),
  version_constraint jsonb NOT NULL,
  declared_index integer NOT NULL DEFAULT 0,
  resolved_install_id text REFERENCES "${q}"."installed_extension"(id) ON DELETE SET NULL,
  resolution_reason text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
)` },
    // cinatra#2090 S3 — the declared edge ROLE. ADDITIVE and nullable; the
    // CREATE above only fires on a fresh schema, so an already-created table
    // needs this ALTER (the operator-upgrade twin ships as
    // migrations/core/core__0086). NULL = no role, which is what every edge
    // persisted before the vocabulary existed means.
    //
    // The CREATE names its inline CHECK `..._declared_role_chk`, the SAME name
    // the guarded ALTER below looks for, so a FRESH install ends up with ONE
    // constraint and an UPGRADED install with an identical one — an anonymous
    // inline CHECK would leave a fresh schema carrying two equivalent
    // constraints while an upgrade carried one (codex round 2).
    { text: `ALTER TABLE "${q}"."extension_dependency_edge" ADD COLUMN IF NOT EXISTS declared_role text` },
    { text: `DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'extension_dependency_edge_declared_role_chk'
      AND conrelid = '"${lit}"."extension_dependency_edge"'::regclass
  ) THEN
    ALTER TABLE "${q}"."extension_dependency_edge"
      ADD CONSTRAINT extension_dependency_edge_declared_role_chk
      CHECK (declared_role IS NULL OR declared_role IN ('matcher','authoring'));
  END IF;
END $$` },
    // One row per manifest-array position (NOT a semantic-dedupe constraint —
    // duplicate declared packages stay representable; the manifest reader owns
    // dedupe). Doubles as the hydration index (dependent, declared order).
    { text: `CREATE UNIQUE INDEX IF NOT EXISTS extension_dependency_edge_dependent_pos_uniq
  ON "${q}"."extension_dependency_edge" (dependent_install_id, declared_index)` },
    // The archive/GC direction: "which edges resolve to THIS install row".
    { text: `CREATE INDEX IF NOT EXISTS extension_dependency_edge_resolved_idx
  ON "${q}"."extension_dependency_edge" (resolved_install_id)` },
    // Transformational mirror of core__0025 (guarded: runs ONLY while the
    // legacy jsonb column still exists — i.e. exactly once per upgraded DB).
    { text: `DO $$
DECLARE bad record;
BEGIN
  IF EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_schema = '${lit}' AND table_name = 'installed_extension'
      AND column_name = 'dependencies'
  ) THEN
    -- Preflight: FAIL LOUD on malformed legacy edges BEFORE any destructive
    -- work (silently skipping them and then dropping the source column would
    -- silently weaken the closure gates). STRICT MIRROR of the TS writer's
    -- validateExtensionDependencyShape (manifest-dependencies.ts): non-empty
    -- packageName, no self-edge, enum-valid edgeType/requirement/kind, and a
    -- discriminant-valid versionConstraint ({} or an unknown kind would
    -- hydrate as a constraint that silently bypasses range enforcement).
    -- IS DISTINCT FROM catches MISSING keys (jsonb_typeof(NULL) evades <>).
    SELECT ie.id AS dependent_id, (d.ord - 1)::int AS declared_index INTO bad
    FROM "${q}"."installed_extension" ie
    CROSS JOIN LATERAL jsonb_array_elements(ie.dependencies) WITH ORDINALITY AS d(elem, ord)
    WHERE jsonb_typeof(d.elem) IS DISTINCT FROM 'object'
       OR jsonb_typeof(d.elem->'packageName') IS DISTINCT FROM 'string'
       OR coalesce(d.elem->>'packageName', '') = ''
       OR (d.elem->>'packageName') = ie.package_name
       OR (d.elem->>'edgeType') IS NULL
       OR (d.elem->>'edgeType') NOT IN ('runtime','install-time','peer')
       OR (d.elem->>'requirement') IS NULL
       OR (d.elem->>'requirement') NOT IN ('required','optional')
       OR (d.elem ? 'kind' AND ((d.elem->>'kind') IS NULL
           OR (d.elem->>'kind') NOT IN ('agent','connector','artifact','skill')))
       OR jsonb_typeof(d.elem->'versionConstraint') IS DISTINCT FROM 'object'
       OR ((
            ((d.elem->'versionConstraint'->>'kind') = 'semver-range'
              AND jsonb_typeof(d.elem->'versionConstraint'->'range') = 'string'
              AND (d.elem->'versionConstraint'->>'range') <> '')
         OR ((d.elem->'versionConstraint'->>'kind') = 'exact'
              AND jsonb_typeof(d.elem->'versionConstraint'->'version') = 'string'
              AND (d.elem->'versionConstraint'->>'version') <> '')
         OR ((d.elem->'versionConstraint'->>'kind') = 'git-ref'
              AND jsonb_typeof(d.elem->'versionConstraint'->'ref') = 'string'
              AND (d.elem->'versionConstraint'->>'ref') <> '')
       ) IS NOT TRUE)
    LIMIT 1;
    IF FOUND THEN
      RAISE EXCEPTION 'extension_dependency_edge backfill: malformed dependency edge on installed_extension % (declared index %) — repair the row jsonb before upgrading', bad.dependent_id, bad.declared_index;
    END IF;
    INSERT INTO "${q}"."extension_dependency_edge"
      (id, dependent_install_id, declared_package_name, declared_kind, edge_type,
       requirement, version_constraint, declared_index, resolved_install_id, resolution_reason)
    SELECT
      'iede_' || md5(ie.id || ':' || (d.ord - 1)::text),
      ie.id,
      d.elem->>'packageName',
      d.elem->>'kind',
      d.elem->>'edgeType',
      d.elem->>'requirement',
      d.elem->'versionConstraint',
      (d.ord - 1)::int,
      r.id,
      CASE WHEN r.id IS NULL THEN NULL
           WHEN r.organization_id IS NOT NULL THEN 'backfill:org'
           ELSE 'backfill:platform' END
    FROM "${q}"."installed_extension" ie
    CROSS JOIN LATERAL jsonb_array_elements(ie.dependencies) WITH ORDINALITY AS d(elem, ord)
    LEFT JOIN LATERAL (
      SELECT t.id, t.organization_id
      FROM "${q}"."installed_extension" t
      WHERE t.package_name = d.elem->>'packageName'
        AND t.status IN ('active','locked')
        AND (t.organization_id IS NULL OR t.organization_id = ie.organization_id)
      ORDER BY (t.organization_id IS NOT NULL) DESC, t.is_default DESC, t.id
      LIMIT 1
    ) r ON TRUE;
    ALTER TABLE "${q}"."installed_extension" DROP COLUMN dependencies;
  END IF;
END $$;` },
  ];
}

// ---------------------------------------------------------------------------
// Project-instance registry (cinatra#1032 deliverable 3).
// One brand-new ADDITIVE table (companion migration core__0026 ships the same
// DDL for the operator-upgrade path; the Drizzle mirror lives in
// packages/agents/src/schema.ts):
//   project_instances — the STICKY instantiation-time binding record, keyed
//   (org_id, project_ref): which installed package's project template the
//   project was instantiated from (template_package/template_id), the PM SEAT
//   (pm_agent_package — the pm-work-store capability binding proven at
//   instantiation; only this agent's tick runs may dispatch the project's
//   workers), and the PM work-store provider chosen ONCE at instantiation
//   (provider_id/provider_mode — configured wins; auto only when exactly one
//   connected; fail-closed on none/several). No runtime path re-runs provider
//   selection; a project can never silently migrate between PM tools.
// ---------------------------------------------------------------------------

/** project_instances CREATE TABLE DDL. Spread into
 * buildCreateStoreSchemaQueries after the project-dispatch block. */
export function projectInstancesSchemaQueries(schemaName: string): { text: string }[] {
  const q = schemaName.replaceAll('"', '""');
  return [
    {
      text: `CREATE TABLE IF NOT EXISTS "${q}"."project_instances" (
      org_id text NOT NULL,
      project_ref text NOT NULL,
      project_id text,
      template_package text NOT NULL,
      template_id text NOT NULL,
      template_digest text NOT NULL,
      pm_agent_package text NOT NULL,
      provider_id text NOT NULL,
      provider_mode text NOT NULL,
      created_at timestamptz NOT NULL DEFAULT now(),
      updated_at timestamptz NOT NULL DEFAULT now(),
      PRIMARY KEY (org_id, project_ref),
      CONSTRAINT project_instances_provider_mode_check
        CHECK (provider_mode IN ('configured', 'auto'))
    )`,
    },

  ];
}

// agent_templates run-gate + artifact-binding columns — the
// buildCreateStoreSchemaQueries leaf for that one cohesive column group, on the
// same seam idiom as projectInstancesSchemaQueries above and folded in beside
// it rather than given a module of its own, which would add a node to every
// locked route graph that reaches drizzle-store (cinatra#3208 ratchets).
// Pure strings, no db handle. The statements are returned in their original
// order and spread back in at the position they have always held, so the
// bootstrap DDL sequence is byte-identical.
export function agentTemplateRunGateSchemaQueries(schemaName: string): { text: string }[] {
  return [
    // trigger_mode + gated_steps on agent_templates (read by execution.ts and the Trigger tab UI). has_artifact_bindings (cinatra#2498) is the locally-persisted binding-presence authority the run-completion materializer consults BEFORE any registry read, so a registry outage only fails a run whose package declares bindings; NULLABLE — null (legacy, no backfill) reads exactly like the pre-#2498 fail-closed posture. Full rationale on the column in packages/agents/src/schema.ts; operator-upgrade twin in migrations/core/core__0091.
    { text: `ALTER TABLE "${schemaName.replaceAll('"', '""')}"."agent_templates" ADD COLUMN IF NOT EXISTS trigger_mode text` },
    { text: `ALTER TABLE "${schemaName.replaceAll('"', '""')}"."agent_templates" ADD COLUMN IF NOT EXISTS gated_steps text` },
    { text: `ALTER TABLE "${schemaName.replaceAll('"', '""')}"."agent_templates" ADD COLUMN IF NOT EXISTS has_artifact_bindings boolean` },
    // artifact_bindings (cinatra#3208): the EXECUTED artifact-binding declaration
    // as JSON-as-text — the normalized bindings the compile that produced this
    // template version found plus the typed produces refs they were validated
    // against. The run-completion materializer reads it INSTEAD of re-reading the
    // package registry, so a run is never materialized against a declaration it
    // did not execute. NULLABLE, three-valued like has_artifact_bindings: null =
    // unknown (legacy row / no readable sibling manifest) and falls through to the
    // pre-#3208 registry read. Operator-upgrade twin in migrations/core/core__0101.
    { text: `ALTER TABLE "${schemaName.replaceAll('"', '""')}"."agent_templates" ADD COLUMN IF NOT EXISTS artifact_bindings text` },
    // publishing_steps (cinatra#4150): the nodes the compiled OAS declares
    // `publishes: true`, JSON-as-text. NULLABLE, no default, no backfill: null =
    // unknown: a row written before the column existed, or by a writer that does
    // not take the list from a compile. Operator-upgrade twin in
    // migrations/core/core__0118.
    { text: `ALTER TABLE "${schemaName.replaceAll('"', '""')}"."agent_templates" ADD COLUMN IF NOT EXISTS publishing_steps text` },
    // publish_rows (cinatra#4150): the publish card's rows per declared node,
    // JSON-as-text. NULLABLE, no default, no backfill: null = unknown.
    // Operator-upgrade twin in migrations/core/core__0130.
    { text: `ALTER TABLE "${schemaName.replaceAll('"', '""')}"."agent_templates" ADD COLUMN IF NOT EXISTS publish_rows text` },
  ];
}

/** The connection fields a connector's own manifest DECLARES (cinatra#5317,
 * step 1), values as written, on its installed_extension row; NULL for other
 * kinds and for a connector that declares none. Additive → this bootstrap ADD
 * COLUMN + its twin migration core__0145. Spread into
 * `buildCreateStoreSchemaQueries` after the installed_extension CREATE. */
export function installedConnectorDeclarationSchemaQueries(schemaName: string): { text: string }[] {
  const q = schemaName.replaceAll('"', '""'); // identifier-position quote
  return [{ text: `ALTER TABLE "${q}"."installed_extension" ADD COLUMN IF NOT EXISTS connector_connection_declaration jsonb` }];
}

/** The proposal table of artifact types and skill packages made in the chat
 * (cinatra#6304). NET-NEW, so purely additive: under migrations/README.md a new
 * table needs no numbered migration, the idempotent bootstrap carries it onto
 * existing deployments at the next boot.
 *
 * extension_creation_request — one row per proposed package of the kinds
 * `artifact` and `skill`. It is the agent road's `agent_creation_request` for
 * these two kinds, in its own table so that no reader of the agent table (the
 * approvals list, the decide, the publish retry) ever meets a row of another
 * kind. `files` holds EVERY file of the proposed package as
 * `[{ path, content }]`; nothing of it is written to the live source tree or
 * the registry by a proposal. State machine as on the agent road: proposed →
 * approved → published, plus rejected → (author edits) → proposed. */
export function extensionCreationRequestSchemaQueries(schemaName: string): { text: string }[] {
  const s = schemaName.replaceAll('"', '""');
  return [
    { text: `CREATE TABLE IF NOT EXISTS "${s}"."extension_creation_request" (
      id               text PRIMARY KEY,
      org_id           text NOT NULL,
      author_id        text NOT NULL,
      kind             text NOT NULL,
      package_name     text NOT NULL,
      package_version  text NOT NULL,
      status           text NOT NULL,
      files            jsonb NOT NULL,
      snapshot_hash    text NOT NULL,
      review_report    jsonb,
      decided_by       text,
      decided_at       timestamptz,
      rejection_reason text,
      created_at       timestamptz NOT NULL DEFAULT now(),
      updated_at       timestamptz NOT NULL DEFAULT now(),
      CONSTRAINT ecr_kind_chk CHECK (kind IN ('artifact','skill')),
      CONSTRAINT ecr_status_chk CHECK (status IN ('proposed','approved','rejected','published'))
    )` },
    { text: `CREATE INDEX IF NOT EXISTS extension_creation_request_org_kind_status_idx ON "${s}"."extension_creation_request" (org_id, kind, status)` },
    { text: `CREATE INDEX IF NOT EXISTS extension_creation_request_author_idx ON "${s}"."extension_creation_request" (author_id, kind, status)` },
  ];
}
