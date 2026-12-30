/**
 * THE DB-LAYER PROOF of the row-identity lifecycle (cinatra#2694 / S4 #2698) —
 * update, archive, restore and reinstall driven against a REAL Postgres through
 * the REAL addressing rule, the REAL canonical store and the REAL lifecycle
 * primitive.
 *
 * The unit suites pin the addressing rule and each threading hop. This suite
 * answers what they cannot: after each operation, is the row still the SAME
 * row — same `(organization_id, owner_level, owner_id)` — and is the OTHER row
 * for the same package still byte-identical?
 *
 * Asserted here (S4's acceptance, at the DB layer):
 *   - update / archive / restore / reinstall each round-trip a WORKSPACE-anchored
 *     row without re-anchoring it (one fixture per operation);
 *   - the same four operations on an ORG-anchored row are byte-identical to
 *     today (regression fixtures, run through the SAME code path);
 *   - THE EFFECTIVE ROW (owner ruling 2026-08-16): a live workspace row
 *     supersedes every organization row — a platform admin resolves it with no
 *     selector at all, an organization owner resolves nothing, and an archived
 *     organization row is never a candidate;
 *   - SUPERSESSION ON INSTALL: the organization row is archived IN PLACE, with
 *     its id, anchor, provenance, dependency edges and access policy retained
 *     (byte-level column comparison) — the ordinary uninstall/teardown hooks
 *     never run;
 *   - REVERSE INSTALLS REFUSED: the install boundary refuses an
 *     organization-anchored install while a live workspace row exists;
 *   - NO AUTOMATIC REVIVAL: removing the workspace install leaves the
 *     organization row archived, and only then addressable for an ordinary
 *     guarded restore;
 *   - the SERVER-MINTED anchor-tier selector still separates a product-installed
 *     workspace row from a bundled platform anchor at the same org-NULL scope —
 *     the one genuine same-scope identity ambiguity that survives.
 *
 * Each operation is expressed exactly as the dispatcher expresses it:
 *   archive   → transitionExtensionLifecycle(resolvedRow.id, "archive")
 *   restore   → transitionExtensionLifecycle(resolvedRow.id, "activate")
 *   update    → sourceSwitchExtension(resolvedRow.id, newSource) — "identity
 *               preserved, provenance replaced", with lifecycleRowAnchor
 *               asserted to be the row's own tuple
 *   reinstall → deleteScopedCanonicalRow(resolvedRow.id) then a fresh install at
 *               the CAPTURED anchor (uninstall-then-install, anchor threaded)
 * — and the row is always found through `resolveLifecycleTargetRow`, the same
 * IO wrapper the dispatcher calls, so nothing here re-implements the rule.
 *
 * DB-gated: self-skips unless a real SUPABASE_DB_URL is provided. Run with:
 *   SUPABASE_DB_URL=postgres://postgres:postgres@127.0.0.1:5634/postgres \
 *     pnpm test:install-semantics
 */
import { describe, it, expect, beforeAll, afterAll, afterEach, beforeEach, vi } from "vitest";
import { AsyncLocalStorage } from "node:async_hooks";
import { randomUUID } from "node:crypto";
import { Client } from "pg";
import type { Actor } from "@cinatra-ai/extension-types";
import { isPlaceholderDbUrl } from "@/lib/test-support/placeholder-db-url";

const TEST_SCHEMA = "cinatra_test_install_semantics_2698";
const DB_URL = process.env.SUPABASE_DB_URL ?? "";
const HAS_DB = DB_URL !== "" && !isPlaceholderDbUrl(DB_URL);
const q = (s: string) => s.replaceAll('"', '""');

const ORG = "org-2698-a";
const PKG = "@cinatra-ai/ws-artifact-2698";
const PKG_BUNDLED = "@cinatra-ai/bundled-artifact-2698";
const PKG_DEPENDENT = "@cinatra-ai/dependent-artifact-2698";
const ALL_PKGS = [PKG, PKG_BUNDLED, PKG_DEPENDENT];

let canonicalStore: typeof import("@cinatra-ai/extensions/canonical-store");
let lifecycle: typeof import("@cinatra-ai/extensions/lifecycle-primitive");
let resolver: typeof import("@cinatra-ai/extensions/lifecycle-target-resolver");
let client: Client;

type RawRow = Record<string, unknown>;

/** The PLATFORM ADMIN who installed at "Workspace: All" — with an active
 *  organization, which is the session such an install is made from. */
const platformAdmin: Actor = {
  actorType: "human",
  source: "ui",
  userId: "u-2698",
  orgId: ORG,
  platformRole: "platform_admin",
} as Actor;

/** An organization owner — no platform standing. */
const orgOwner: Actor = {
  actorType: "human",
  source: "ui",
  userId: "u-2698-org",
  orgId: ORG,
  orgRole: "org_owner",
} as Actor;

const WORKSPACE_ANCHOR = {
  ownerLevel: "workspace",
  ownerId: "__platform__",
  organizationId: null,
} as const;
const ORG_ANCHOR = {
  ownerLevel: "organization",
  ownerId: ORG,
  organizationId: ORG,
} as const;
const PLATFORM_ANCHOR = {
  ownerLevel: "platform",
  ownerId: "__platform__",
  organizationId: null,
} as const;

async function rawRows(packageName: string): Promise<RawRow[]> {
  const res = await client.query(
    `SELECT * FROM "${q(TEST_SCHEMA)}"."installed_extension" WHERE package_name = $1 ORDER BY id`,
    [packageName],
  );
  return res.rows as RawRow[];
}

async function rawRowById(id: string): Promise<RawRow | null> {
  const res = await client.query(
    `SELECT * FROM "${q(TEST_SCHEMA)}"."installed_extension" WHERE id = $1`,
    [id],
  );
  return (res.rows[0] as RawRow | undefined) ?? null;
}

/** The identity triple — what "without re-anchoring it" means, exactly. */
function anchorOf(raw: RawRow | null): unknown {
  return raw === null
    ? null
    : {
        owner_level: raw.owner_level,
        organization_id: raw.organization_id,
        owner_id: raw.owner_id,
      };
}

function source(packageName: string, version: string) {
  return {
    type: "verdaccio" as const,
    registryUrl: "http://localhost:4873",
    packageName,
    version,
    integrity: "sha512-real-2698",
  };
}

function policyFor(...tokens: string[]) {
  return {
    runListVisibility: tokens,
    runDataVisibility: tokens,
    runExecuteVisibility: tokens,
    allowRunSharing: false,
  };
}

/** Install a canonical row AT AN EXACT ANCHOR — the real primitive, the same
 *  call `syncCanonicalManifestInstall` makes. */
async function installAtAnchor(
  anchor: { ownerLevel: string; ownerId: string | null; organizationId: string | null },
  over: { packageName?: string; version?: string } = {},
): Promise<string> {
  const packageName = over.packageName ?? PKG;
  const id = `iext_${randomUUID().slice(0, 12)}`;
  await lifecycle.installExtensionManifest(
    {
      id,
      packageName,
      ownerLevel: anchor.ownerLevel as never,
      ownerId: anchor.ownerId,
      organizationId: anchor.organizationId,
      kind: "artifact" as never,
      source: source(packageName, over.version ?? "1.0.0") as never,
      requiredInProd: false,
      dependencies: [],
      manifestHash: null,
      status: "active",
    } as never,
    { actor: { source: "dispatcher", userId: "u-2698" }, reason: "cinatra#2698 fixture" },
  );
  return id;
}

// ---------------------------------------------------------------------------
// The four operations, expressed as the dispatcher expresses them — each one
// resolving its target through `resolveLifecycleTargetRow` first.
// ---------------------------------------------------------------------------

async function archiveOp(
  actor: Actor,
  selector?: { ownerLevel: string } | null,
): Promise<string> {
  const row = await resolver.resolveLifecycleTargetRow(PKG, actor, selector as never);
  await lifecycle.transitionExtensionLifecycle(row.id, "archive", {
    actor: { source: "dispatcher", userId: actor.userId },
    reason: resolver.lifecycleTransitionLabel(actor, "archive", row),
  });
  return row.id;
}

async function restoreOp(
  actor: Actor,
  selector?: { ownerLevel: string } | null,
): Promise<string> {
  const row = await resolver.resolveLifecycleTargetRow(PKG, actor, selector as never);
  await lifecycle.transitionExtensionLifecycle(row.id, "activate", {
    actor: { source: "dispatcher", userId: actor.userId },
    reason: resolver.lifecycleTransitionLabel(actor, "activate", row),
  });
  return row.id;
}

/** UPDATE — the recreate that must preserve the row's OWN anchor. The
 *  dispatcher re-runs the real-integrity pipeline against the row it resolved
 *  and rewrites that row's provenance in place; `sourceSwitchExtension` is the
 *  primitive that expresses exactly that ("identity preserved, provenance
 *  replaced"), so the fixture drives the update through it. The anchor the
 *  dispatcher would hand the pipeline (`lifecycleRowAnchor`) is asserted to be
 *  the row's own, before and after. */
async function updateOp(
  actor: Actor,
  version: string,
  selector?: { ownerLevel: string } | null,
): Promise<string> {
  const row = await resolver.resolveLifecycleTargetRow(PKG, actor, selector as never);
  const anchor = resolver.lifecycleRowAnchor(row);
  expect(anchor).toEqual({
    ownerLevel: row.ownerLevel,
    ownerId: row.ownerId,
    organizationId: row.organizationId,
  });
  await lifecycle.sourceSwitchExtension(row.id, source(PKG, version) as never, {
    actor: { source: "dispatcher", userId: actor.userId },
    reason: "cinatra#2698 update",
  });
  return row.id;
}

/** REINSTALL — uninstall THEN install. The install leg lands at the anchor
 *  CAPTURED from the row before it was removed (never the actor's scope). */
async function reinstallOp(
  actor: Actor,
  version: string,
  selector?: { ownerLevel: string } | null,
): Promise<string> {
  const row = await resolver.resolveLifecycleTargetRow(PKG, actor, selector as never);
  const anchor = resolver.lifecycleRowAnchor(row);
  await lifecycle.deleteScopedCanonicalRow(row.id);
  return installAtAnchor(anchor, { version });
}

beforeAll(async () => {
  if (!HAS_DB) return;
  process.env.SUPABASE_SCHEMA = TEST_SCHEMA;

  const admin = new Client({ connectionString: DB_URL });
  await admin.connect();
  await admin.query(`DROP SCHEMA IF EXISTS "${q(TEST_SCHEMA)}" CASCADE`);
  await admin.query(`CREATE SCHEMA "${q(TEST_SCHEMA)}"`);
  const { buildCreateStoreSchemaQueries } = await import("@/lib/drizzle-store");
  const { replayStoreSchema } = await import("@/lib/test-support/store-schema-replay");
  await replayStoreSchema(admin, buildCreateStoreSchemaQueries(TEST_SCHEMA));
  await admin.end();
  (globalThis as { __cinatraPostgresSchemaInitialized?: boolean }).__cinatraPostgresSchemaInitialized = true;

  canonicalStore = await import("@cinatra-ai/extensions/canonical-store");
  lifecycle = await import("@cinatra-ai/extensions/lifecycle-primitive");
  resolver = await import("@cinatra-ai/extensions/lifecycle-target-resolver");

  client = new Client({ connectionString: DB_URL });
  await client.connect();
}, 120_000);

afterAll(async () => {
  if (!HAS_DB) return;
  await client?.end().catch(() => {});
  const admin = new Client({ connectionString: DB_URL });
  await admin.connect();
  await admin.query(`DROP SCHEMA IF EXISTS "${q(TEST_SCHEMA)}" CASCADE`).catch(() => {});
  await admin.end().catch(() => {});
  delete (globalThis as { __cinatraPostgresSchemaInitialized?: boolean }).__cinatraPostgresSchemaInitialized;
});

beforeEach(async () => {
  if (!HAS_DB) return;
  // Per-test cleanup THROUGH THE PRIMITIVE — never a raw write against
  // installed_extension (the canonical-gate drift guard confines those to the
  // store + DDL).
  for (const pkg of ALL_PKGS) {
    for (const row of await canonicalStore.readInstalledExtensionsByPackageName(pkg)) {
      await lifecycle.deleteScopedCanonicalRow(row.id);
    }
  }
});

// ---------------------------------------------------------------------------
describe.skipIf(!HAS_DB)("cinatra#2698 — a workspace-anchored row round-trips every operation", () => {
  it("ARCHIVE transitions the workspace row and leaves its anchor alone", async () => {
    const id = await installAtAnchor(WORKSPACE_ANCHOR);
    const before = anchorOf(await rawRowById(id));

    expect(await archiveOp(platformAdmin)).toBe(id);

    const after = await rawRowById(id);
    expect(after?.status).toBe("archived");
    expect(anchorOf(after)).toEqual(before);
    expect(anchorOf(after)).toEqual({
      owner_level: "workspace",
      organization_id: null,
      owner_id: "__platform__",
    });
    // Exactly one row for the package — the archive created nothing.
    expect(await rawRows(PKG)).toHaveLength(1);
  });

  it("RESTORE re-activates the workspace row at its OWN anchor, never the actor's org", async () => {
    const id = await installAtAnchor(WORKSPACE_ANCHOR);
    await archiveOp(platformAdmin);

    expect(await restoreOp(platformAdmin)).toBe(id);

    const after = await rawRowById(id);
    expect(after?.status).toBe("active");
    // The acting session HAS an active organization; the restored row must not
    // have acquired it.
    expect(after?.organization_id).toBeNull();
    expect(after?.owner_level).toBe("workspace");
    expect(await rawRows(PKG)).toHaveLength(1);
  });

  it("UPDATE rewrites the workspace row's version in place — same row, same anchor", async () => {
    const id = await installAtAnchor(WORKSPACE_ANCHOR, { version: "1.0.0" });
    const before = anchorOf(await rawRowById(id));

    expect(await updateOp(platformAdmin, "2.0.0")).toBe(id);

    const rows = await rawRows(PKG);
    // The defect this closes would have FORKED a second, org-anchored row.
    expect(rows).toHaveLength(1);
    const after = await rawRowById(id);
    expect(anchorOf(after)).toEqual(before);
    const stored = await canonicalStore.readInstalledExtensionsByPackageName(PKG);
    expect((stored[0]!.source as { version?: string }).version).toBe("2.0.0");
  });

  it("REINSTALL recreates the row AT THE PRIOR ANCHOR after the uninstall leg", async () => {
    await installAtAnchor(WORKSPACE_ANCHOR, { version: "1.0.0" });

    const newId = await reinstallOp(platformAdmin, "2.0.0");

    const rows = await rawRows(PKG);
    expect(rows).toHaveLength(1);
    expect(anchorOf(rows[0]!)).toEqual({
      owner_level: "workspace",
      organization_id: null,
      owner_id: "__platform__",
    });
    expect(rows[0]!.id).toBe(newId);
    const stored = await canonicalStore.readInstalledExtensionsByPackageName(PKG);
    expect((stored[0]!.source as { version?: string }).version).toBe("2.0.0");
  });
});

// ---------------------------------------------------------------------------
describe.skipIf(!HAS_DB)("cinatra#2698 — an org-anchored row behaves exactly as today", () => {
  it("ARCHIVE / RESTORE keep the org anchor and the org actor's own standing", async () => {
    const id = await installAtAnchor(ORG_ANCHOR);
    const before = anchorOf(await rawRowById(id));

    expect(await archiveOp(orgOwner)).toBe(id);
    expect((await rawRowById(id))?.status).toBe("archived");
    expect(await restoreOp(orgOwner)).toBe(id);

    const after = await rawRowById(id);
    expect(after?.status).toBe("active");
    expect(anchorOf(after)).toEqual(before);
    expect(anchorOf(after)).toEqual({
      owner_level: "organization",
      organization_id: ORG,
      owner_id: ORG,
    });
  });

  it("UPDATE / REINSTALL keep the org anchor", async () => {
    const id = await installAtAnchor(ORG_ANCHOR, { version: "1.0.0" });
    expect(await updateOp(orgOwner, "1.1.0")).toBe(id);
    expect(anchorOf(await rawRowById(id))).toEqual({
      owner_level: "organization",
      organization_id: ORG,
      owner_id: ORG,
    });

    await reinstallOp(orgOwner, "1.2.0");
    const rows = await rawRows(PKG);
    expect(rows).toHaveLength(1);
    expect(anchorOf(rows[0]!)).toEqual({
      owner_level: "organization",
      organization_id: ORG,
      owner_id: ORG,
    });
  });

  it("an org actor is REFUSED the workspace row — it serves every organization", async () => {
    await installAtAnchor(WORKSPACE_ANCHOR);
    await expect(archiveOp(orgOwner)).rejects.toMatchObject({
      code: "NO_ADDRESSABLE_ROW",
    });
    // Nothing moved.
    const rows = await rawRows(PKG);
    expect(rows).toHaveLength(1);
    expect(rows[0]!.status).toBe("active");
  });
});

// ---------------------------------------------------------------------------
// THE EFFECTIVE ROW + SUPERSESSION (cinatra#2698 rework, owner ruling
// 2026-08-16). This block replaces the earlier "coexisting rows: each op hits
// exactly the selected row" fixtures: coexistence is no longer a state the
// product presents, so an operator picking between two rows is no longer a
// behaviour to pin. What is pinned instead is that a live workspace row
// SUPERSEDES the organization rows, that the supersession is an in-place
// archive which retains everything, that a reverse install is refused, and that
// removing the workspace install revives nothing.
// ---------------------------------------------------------------------------
describe.skipIf(!HAS_DB)("cinatra#2698 — a live workspace row is the package's effective row", () => {
  it("a platform admin with an active organization resolves the WORKSPACE row — no selector", async () => {
    const orgRowId = await installAtAnchor(ORG_ANCHOR);
    const wsId = await installAtAnchor(WORKSPACE_ANCHOR);
    const orgBefore = await rawRowById(orgRowId);

    // Before this rework the platform admin's OWN scope (their organization's
    // row) won and reaching the app-wide row required naming a tier. The
    // organization row is superseded now, so the workspace row resolves alone.
    expect(await archiveOp(platformAdmin)).toBe(wsId);

    expect((await rawRowById(wsId))?.status).toBe("archived");
    expect(await rawRowById(orgRowId)).toEqual(orgBefore);
  });

  it("an organization owner is refused — their own row is superseded", async () => {
    const orgRowId = await installAtAnchor(ORG_ANCHOR);
    const wsId = await installAtAnchor(WORKSPACE_ANCHOR);
    const orgBefore = await rawRowById(orgRowId);
    const wsBefore = await rawRowById(wsId);

    await expect(archiveOp(orgOwner)).rejects.toMatchObject({
      code: "NO_ADDRESSABLE_ROW",
    });

    // Nothing moved — the refusal is fail-closed, not a partial op.
    expect(await rawRowById(orgRowId)).toEqual(orgBefore);
    expect(await rawRowById(wsId)).toEqual(wsBefore);
  });

  it("an ARCHIVED organization row is never a candidate either", async () => {
    const orgRowId = await installAtAnchor(ORG_ANCHOR);
    const wsId = await installAtAnchor(WORKSPACE_ANCHOR);
    await lifecycle.transitionExtensionLifecycle(orgRowId, "archive", {
      actor: { source: "dispatcher", userId: "u-2698" },
      reason: "cinatra#2698 fixture — superseded",
    });

    // The org owner cannot restore the superseded row while the workspace row
    // lives — the reverse install, refused at the addressing rule.
    await expect(restoreOp(orgOwner)).rejects.toMatchObject({
      code: "NO_ADDRESSABLE_ROW",
    });
    // And the platform admin still lands on the workspace row, not the archived
    // organization one.
    expect(await archiveOp(platformAdmin)).toBe(wsId);
  });

  it("the selector still separates a WORKSPACE row from a bundled PLATFORM anchor", async () => {
    // The one genuine same-scope identity ambiguity the store permits: the
    // org-NULL identity index keys on owner_level. This is what the selector
    // machinery survives FOR — it is server-minted, never operator-supplied.
    const bundledId = await installAtAnchor(PLATFORM_ANCHOR);
    const wsId = await installAtAnchor(WORKSPACE_ANCHOR);
    const nullOrgAdmin = { ...platformAdmin, orgId: null } as Actor;

    await expect(archiveOp(nullOrgAdmin)).rejects.toMatchObject({
      code: "AMBIGUOUS_LIFECYCLE_TARGET",
    });

    const bundledBefore = await rawRowById(bundledId);
    expect(await archiveOp(nullOrgAdmin, { ownerLevel: "workspace" })).toBe(wsId);
    expect((await rawRowById(wsId))?.status).toBe("archived");
    expect(await rawRowById(bundledId)).toEqual(bundledBefore);
  });
});

// ---------------------------------------------------------------------------
describe.skipIf(!HAS_DB)("cinatra#2698 — supersession on install archives IN PLACE", () => {
  it("archives the organization row keeping id, anchor, provenance and dependency edges", async () => {
    const orgRowId = await installAtAnchor(ORG_ANCHOR, { version: "1.4.2" });
    // Row-bound data the ordinary uninstall path would destroy: an access-policy
    // row and a permission grant, BOTH keyed on installed_extension.id, plus the
    // dependency edge rows the hard delete cascades away.
    await lifecycle.recordExtensionDependencies(
      orgRowId,
      [
        {
          packageName: "@cinatra-ai/dep-2698",
          edgeType: "runtime",
          requirement: "required",
          versionConstraint: { kind: "semver-range", range: "^1.0.0" },
        },
      ] as never,
      { actor: { source: "dispatcher", userId: "u-2698" }, reason: "cinatra#2698 fixture" },
    );
    await client.query(
      `INSERT INTO "${q(TEST_SCHEMA)}"."extension_access_policy" (resource_kind, resource_id, policy)
       VALUES ($1, $2, $3::jsonb)`,
      ["artifact", orgRowId, JSON.stringify({ runListVisibility: ["organization"] })],
    );
    const before = await rawRowById(orgRowId);
    const edgesBefore = (
      await client.query(
        `SELECT * FROM "${q(TEST_SCHEMA)}"."extension_dependency_edge" WHERE dependent_install_id = $1 ORDER BY id`,
        [orgRowId],
      )
    ).rows;
    expect(edgesBefore.length).toBeGreaterThan(0);

    // The workspace install lands, then supersedes.
    const wsId = await installAtAnchor(WORKSPACE_ANCHOR, { version: "2.0.0" });
    const archived = await lifecycle.supersedeOrganizationRowsForWorkspaceInstall(PKG, {
      source: "dispatcher",
      userId: "u-2698",
    });
    expect(archived).toEqual([orgRowId]);

    const after = await rawRowById(orgRowId);
    // SAME ROW: only `status` moved. Everything else is byte-identical, which is
    // what "archived in place, nothing torn down" means at the DB layer.
    expect(after?.id).toBe(orgRowId);
    expect(after?.status).toBe("archived");
    for (const column of Object.keys(before ?? {})) {
      if (column === "status" || column === "updated_at") continue;
      expect({ [column]: after?.[column] }).toEqual({ [column]: before?.[column] });
    }
    // Dependency provenance retained (a hard delete would have cascaded it away).
    const edgesAfter = (
      await client.query(
        `SELECT * FROM "${q(TEST_SCHEMA)}"."extension_dependency_edge" WHERE dependent_install_id = $1 ORDER BY id`,
        [orgRowId],
      )
    ).rows;
    expect(edgesAfter).toEqual(edgesBefore);
    // Access policy retained (it is keyed on the row id the archive preserved).
    const policyAfter = (
      await client.query(
        `SELECT policy FROM "${q(TEST_SCHEMA)}"."extension_access_policy" WHERE resource_id = $1`,
        [orgRowId],
      )
    ).rows;
    expect(policyAfter).toHaveLength(1);
    // And the workspace row is untouched and live.
    expect((await rawRowById(wsId))?.status).toBe("active");
  });

  it("is idempotent — an already-archived organization row is left exactly as it is", async () => {
    const orgRowId = await installAtAnchor(ORG_ANCHOR);
    await lifecycle.transitionExtensionLifecycle(orgRowId, "archive", {
      actor: { source: "dispatcher", userId: "u-2698" },
      reason: "cinatra#2698 fixture",
    });
    const before = await rawRowById(orgRowId);
    await installAtAnchor(WORKSPACE_ANCHOR);

    const archived = await lifecycle.supersedeOrganizationRowsForWorkspaceInstall(PKG, {
      source: "dispatcher",
      userId: "u-2698",
    });

    expect(archived).toEqual([]);
    expect(await rawRowById(orgRowId)).toEqual(before);
  });

  it("no organization rows → nothing happens", async () => {
    await installAtAnchor(WORKSPACE_ANCHOR);
    expect(
      await lifecycle.supersedeOrganizationRowsForWorkspaceInstall(PKG, {
        source: "dispatcher",
        userId: "u-2698",
      }),
    ).toEqual([]);
    expect(await rawRows(PKG)).toHaveLength(1);
  });
});

// ---------------------------------------------------------------------------
describe.skipIf(!HAS_DB)("cinatra#2698 — reverse installs are refused", () => {
  it("the install boundary refuses an ORGANIZATION anchor while a live workspace row exists", async () => {
    await installAtAnchor(WORKSPACE_ANCHOR);
    const rows = await canonicalStore.readInstalledExtensionsByPackageName(PKG);

    expect(() => resolver.assertNoWorkspaceSupersession(PKG, rows, ORG_ANCHOR)).toThrow(
      /already installed for the whole workspace/,
    );
    try {
      resolver.assertNoWorkspaceSupersession(PKG, rows, ORG_ANCHOR);
    } catch (err) {
      expect((err as { code?: string }).code).toBe("WORKSPACE_INSTALL_SUPERSEDES");
    }
    // The workspace install itself passes through untouched.
    expect(() =>
      resolver.assertNoWorkspaceSupersession(PKG, rows, WORKSPACE_ANCHOR),
    ).not.toThrow();
  });

  it("an ARCHIVED workspace row supersedes nothing — the organization install is allowed again", async () => {
    const wsId = await installAtAnchor(WORKSPACE_ANCHOR);
    await lifecycle.transitionExtensionLifecycle(wsId, "archive", {
      actor: { source: "dispatcher", userId: "u-2698" },
      reason: "cinatra#2698 fixture",
    });
    const rows = await canonicalStore.readInstalledExtensionsByPackageName(PKG);
    expect(() => resolver.assertNoWorkspaceSupersession(PKG, rows, ORG_ANCHOR)).not.toThrow();
  });
});

// ---------------------------------------------------------------------------
// The dispatcher, the canonical store and the lifecycle primitive are the real
// ones; the pipeline and the kind's handler are stand-ins that write what the
// real ones write, or fail.
describe.skipIf(!HAS_DB)("a registry install over an archived record that fails leaves the record as it was", () => {
  const by = { actor: { source: "dispatcher", userId: "u-2698" }, reason: "fixture" } as const;
  const edge = (packageName: string) => ({
    packageName,
    edgeType: "runtime" as const,
    versionConstraint: { kind: "semver-range" as const, range: "^1.0.0" },
    requirement: "optional" as const,
  });
  let ext: typeof import("@cinatra-ai/extensions");

  beforeAll(async () => {
    // The dispatcher loads the sign-in configuration, which does not start without a secret.
    vi.stubEnv("BETTER_AUTH_SECRET", "x".repeat(32));
    ext = await import("@cinatra-ai/extensions");
  });
  afterAll(() => {
    vi.unstubAllEnvs();
  });
  afterEach(() => {
    ext.setExtensionActivateHook(null);
    ext.extensionRegistry._resetForTesting();
  });

  /** Registers a handler of the kind that refuses, or accepts, every package. */
  function handlerThat(refuses: boolean) {
    const run = async () => {
      if (refuses) throw new Error("the handler refused");
    };
    ext.extensionRegistry.register({ typeId: "artifact", install: run, update: run } as never);
  }

  it.each([
    ["install", "the pipeline does not finish", false, false],
    ["install", "the handler refuses", true, true],
    ["update", "the pipeline does not finish", false, false],
    ["update", "the handler refuses", true, true],
  ] as const)("%s: %s", async (op, _when, finalized, handlerRefuses) => {
    const id = await installAtAnchor(ORG_ANCHOR, { version: "1.0.0" });
    await lifecycle.recordExtensionDependencies(id, [edge("@cinatra-ai/old-dep-2698")] as never, by);
    await lifecycle.transitionExtensionLifecycle(id, "archive", by);
    const before = await canonicalStore.readInstalledExtensionById(id);
    expect(before).toMatchObject({ status: "archived", version: "1.0.0", dependencies: [{ packageName: "@cinatra-ai/old-dep-2698" }] });

    const seen: unknown[] = [];
    ext.setExtensionActivateHook(async (packageName, _orgId, version) => {
      seen.push((await rawRowById(id))?.status);
      if (!finalized) return { activated: false, finalized: false, reason: "refused" };
      await lifecycle.sourceSwitchExtension(id, source(packageName, version!) as never, { ...by, version });
      await lifecycle.recordExtensionDependencies(id, [edge("@cinatra-ai/new-dep-2698")] as never, by);
      await lifecycle.recordExtensionWidgetAuthTokenKeys(id, ["new.key"], by);
      return { activated: false, finalized: true };
    });
    handlerThat(handlerRefuses);

    const outcome = await ext.extensionRegistry[op](
      "artifact",
      { registryUrl: "http://localhost:4873", packageName: PKG, version: "2.0.0" } as never,
      platformAdmin,
    ).catch((err: Error) => err);

    // The attempt did take the record over, and it did fail.
    expect(seen).toEqual(["active"]);
    expect(String(outcome)).toMatch(finalized ? /the handler refused/ : /did not finalize/);
    const after = await canonicalStore.readInstalledExtensionById(id);
    expect({ ...after, updatedAt: null }).toEqual({ ...before, updatedAt: null });
    expect(await rawRows(PKG)).toHaveLength(1);
  });

  it("the installer's own writer names the version, and the handler refuses", async () => {
    const id = await installAtAnchor(ORG_ANCHOR, { version: "1.0.0" });
    await lifecycle.transitionExtensionLifecycle(id, "archive", by);
    const before = await canonicalStore.readInstalledExtensionById(id);
    const { makeCanonicalRowInstallDeps } = await import("@/lib/extension-install-canonical-row-deps");
    const installer = makeCanonicalRowInstallDeps({ provenanceRegistryUrl: (url) => url, mirrorCurrentDigest: false });
    ext.setExtensionActivateHook(async (packageName, orgId, version) => {
      await installer.recordProvenance({ ...source(packageName, version!), contentHash: "new", orgId } as never);
      expect((await installer.readCurrentSource(packageName, orgId ?? null))?.version).toBe("2.0.0");
      return { activated: false, finalized: true };
    });
    handlerThat(true);

    const outcome = await ext.extensionRegistry
      .install("artifact", { registryUrl: "http://localhost:4873", packageName: PKG, version: "2.0.0" } as never, platformAdmin)
      .then(() => "installed", (err: Error) => err.message);

    expect(outcome).toContain("the handler refused");
    expect({ ...(await canonicalStore.readInstalledExtensionById(id)), updatedAt: null }).toEqual({ ...before, updatedAt: null });
  });

  // The install lock holds inside one process. The other process is played by the real
  // writer, called outside the attempt: nothing of the attempt reaches it.
  const upload = { type: "local", path: "snapshots/new.tgz", contentDigest: "c".repeat(64) };
  describe.each([
    ["registry", {}],
    ["upload", { provenance: upload }],
  ])("another process changes the record during the attempt (%s)", (_road, given) => {
    it.each([
      ["before the pipeline refuses", "refuses", false],
      ["before the pipeline writes the version it installed", "writes", false],
      ["after the pipeline wrote, before the handler refuses", "writes", true],
    ] as const)("%s: its record stays, and the attempt says so", async (_when, pipeline, changedInHandler) => {
      const id = await installAtAnchor(ORG_ANCHOR, { version: "1.0.0" });
      await lifecycle.transitionExtensionLifecycle(id, "archive", by);
      const outsideTheAttempt = AsyncLocalStorage.snapshot();
      let theirs: RawRow | null = null;
      const otherProcess = async () => {
        expect((await rawRowById(id))?.status).toBe("active");
        await outsideTheAttempt(() => lifecycle.sourceSwitchExtension(id, source(PKG, "3.0.0") as never, { ...by, version: "3.0.0" }));
        theirs = await rawRowById(id);
      };
      ext.setExtensionActivateHook(async (packageName, _orgId, version) => {
        if (!changedInHandler) await otherProcess();
        if (pipeline === "refuses") return { activated: false, finalized: false, reason: "refused" };
        try {
          await lifecycle.sourceSwitchExtension(id, source(packageName, version!) as never, { ...by, version });
        } catch (err) {
          return { activated: false, finalized: false, reason: String(err) };
        }
        return { activated: false, finalized: true };
      });
      const run = async () => {
        await otherProcess();
        throw new Error("the handler refused");
      };
      ext.extensionRegistry.register({ typeId: "artifact", install: run, update: run } as never);

      const outcome = await ext.extensionRegistry
        .install("artifact", { registryUrl: "http://localhost:4873", packageName: PKG, version: "2.0.0", ...given } as never, platformAdmin)
        .catch((err: Error) => err);

      expect(theirs).toMatchObject({ status: "active", version: "3.0.0" });
      expect(await rawRowById(id)).toEqual(theirs);
      expect(String(outcome)).toMatch(changedInHandler ? /the handler refused/ : /did not finalize/);
      expect(String(outcome)).toContain(`record '${id}' was changed by another operation in the meantime`);
    });
  });

  // The record is held locked until both writers wait for it, the other process first. So
  // the attempt has read the record as its own, and writes it after the other process did.
  it("does not write its dependencies over the same version that another process installed meanwhile", async () => {
    const id = await installAtAnchor(ORG_ANCHOR, { version: "1.0.0" });
    await lifecycle.transitionExtensionLifecycle(id, "archive", by);
    const outsideTheAttempt = AsyncLocalStorage.snapshot();
    const table = `"${q(TEST_SCHEMA)}"."installed_extension"`;
    const untilWaiting = (writers: number) =>
      vi.waitFor(async () => {
        // Sessions that wait for this record: for this connection's transaction, or behind one that does.
        const { rows } = await client.query(
          `SELECT count(DISTINCT pid)::int AS n FROM pg_locks
            WHERE NOT granted AND (relation = $1::regclass OR transactionid = pg_current_xact_id()::xid)`,
          [table],
        );
        expect(rows[0].n).toBe(writers);
      }, 5_000);
    let theirs: unknown;
    ext.setExtensionActivateHook(async (packageName, _orgId, version) => {
      const installed = source(packageName, version!) as never;
      await lifecycle.sourceSwitchExtension(id, installed, { ...by, version });
      let other: Promise<unknown> | undefined;
      let own: Promise<unknown> | undefined;
      await client.query("BEGIN");
      try {
        await client.query(`SELECT 1 FROM ${table} WHERE id = $1 FOR UPDATE`, [id]);
        other = outsideTheAttempt(() => lifecycle.sourceSwitchExtension(id, installed, { ...by, version }));
        await untilWaiting(1);
        own = lifecycle.recordExtensionDependencies(id, [edge("@cinatra-ai/new-dep-2698")] as never, by).catch((err) => err);
        await untilWaiting(2);
      } finally {
        await client.query("ROLLBACK");
        await Promise.allSettled([other, own]);
      }
      theirs = await other;
      const refused = await own;
      return refused instanceof Error
        ? { activated: false, finalized: false, reason: refused.message }
        : { activated: false, finalized: true };
    });
    handlerThat(true);

    const outcome = await ext.extensionRegistry
      .install("artifact", { registryUrl: "http://localhost:4873", packageName: PKG, version: "2.0.0" } as never, platformAdmin)
      .catch((err: Error) => err);

    expect(theirs).toMatchObject({ status: "active", version: "2.0.0", dependencies: [] });
    expect(await canonicalStore.readInstalledExtensionById(id)).toEqual(theirs);
    expect(String(outcome)).toContain(`record '${id}' was changed by another operation in the meantime`);
  });

  it("sees a change that another process makes in the same millisecond", async () => {
    const id = await installAtAnchor(ORG_ANCHOR, { version: "1.0.0" });
    await lifecycle.transitionExtensionLifecycle(id, "archive", by);
    const outsideTheAttempt = AsyncLocalStorage.snapshot();
    let theirs: unknown;
    ext.setExtensionActivateHook(async (packageName, _orgId, version) => {
      vi.useFakeTimers({ toFake: ["Date"] }); // the clock stands still for both writes
      try {
        await lifecycle.sourceSwitchExtension(id, source(packageName, version!) as never, { ...by, version });
        theirs = await outsideTheAttempt(() =>
          lifecycle.recordExtensionDependencies(id, [edge("@cinatra-ai/new-dep-2698")] as never, by),
        );
      } finally {
        vi.useRealTimers();
      }
      return { activated: false, finalized: false, reason: "refused" };
    });
    handlerThat(false);

    const outcome = await ext.extensionRegistry
      .install("artifact", { registryUrl: "http://localhost:4873", packageName: PKG, version: "2.0.0" } as never, platformAdmin)
      .catch((err: Error) => err);

    expect(theirs).toMatchObject({ status: "active", version: "2.0.0", dependencies: [{ packageName: "@cinatra-ai/new-dep-2698" }] });
    expect(await canonicalStore.readInstalledExtensionById(id)).toEqual(theirs);
    expect(String(outcome)).toContain(`record '${id}' was changed by another operation in the meantime`);
  });

  it.each([
    ["stays bound to the same installation when the organization got its own since", "kept"],
    ["is bound to nothing when that installation was removed since", "removed"],
    ["is bound to nothing when that installation belongs to another organization since", "moved"],
  ] as const)("puts the dependency back as it was: it %s", async (_what, since) => {
    const dependency = await installAtAnchor(WORKSPACE_ANCHOR, { packageName: PKG_BUNDLED });
    const id = await installAtAnchor(ORG_ANCHOR, { version: "1.0.0" });
    await lifecycle.recordExtensionDependencies(id, [edge(PKG_BUNDLED)] as never, by);
    await lifecycle.transitionExtensionLifecycle(id, "archive", by);
    const before = (await canonicalStore.readInstalledExtensionById(id))!.dependencyEdges;
    expect(before).toMatchObject([{ resolvedInstallId: dependency, resolutionReason: "scoped:platform" }]);
    ext.setExtensionActivateHook(async () => {
      // The new version does not need it, so nothing holds it.
      if (since !== "kept") await lifecycle.recordExtensionDependencies(id, [], by);
      if (since === "removed") {
        await lifecycle.deleteScopedCanonicalRow(dependency);
        expect(await rawRowById(dependency)).toBeNull();
      } else if (since === "moved") {
        await lifecycle.reanchorInstallRow({
          rowId: dependency,
          resourceKind: "artifact",
          destination: { ownerLevel: "organization", ownerId: "org-2698-b", organizationId: "org-2698-b" } as never,
          policy: policyFor("org:org-2698-b"),
        });
        expect((await rawRowById(dependency))?.organization_id).toBe("org-2698-b");
      } else await installAtAnchor(ORG_ANCHOR, { packageName: PKG_BUNDLED });
      return { activated: false, finalized: false, reason: "refused" };
    });
    handlerThat(false);

    const outcome = await ext.extensionRegistry
      .install("artifact", { registryUrl: "http://localhost:4873", packageName: PKG, version: "2.0.0" } as never, platformAdmin)
      .catch((err: Error) => err);

    expect(String(outcome)).toContain("archived again, as it was before");
    const after = await canonicalStore.readInstalledExtensionById(id);
    expect(after).toMatchObject({ status: "archived", version: "1.0.0" });
    expect(after!.dependencyEdges).toEqual(since === "kept" ? before : [{ ...before![0], resolvedInstallId: null }]);
  });

  it("binds the dependency to nothing when its installation is on the way to another organization", async () => {
    const dependency = await installAtAnchor(WORKSPACE_ANCHOR, { packageName: PKG_BUNDLED });
    const id = await installAtAnchor(ORG_ANCHOR, { version: "1.0.0" });
    await lifecycle.recordExtensionDependencies(id, [edge(PKG_BUNDLED)] as never, by);
    await lifecycle.transitionExtensionLifecycle(id, "archive", by);
    const before = (await canonicalStore.readInstalledExtensionById(id))!.dependencyEdges;
    // The move locks its record, reads which records depend on it, and then waits for this one.
    const dependent = await installAtAnchor(WORKSPACE_ANCHOR, { packageName: PKG_DEPENDENT });
    await lifecycle.recordExtensionDependencies(dependent, [edge(PKG_BUNDLED)] as never, by);
    const waiting = async (writers: number) =>
      vi.waitFor(async () => {
        const { rows } = await client.query(
          `SELECT count(DISTINCT l.pid)::int AS n FROM pg_locks l JOIN pg_stat_activity USING (pid)
            WHERE NOT granted AND datname = current_database()`,
        );
        expect(rows[0].n).toBe(writers);
      }, 5_000);
    let move: Promise<unknown> = Promise.resolve();
    let hookEnds = () => {};
    const hookRan = new Promise<void>((resolve) => { hookEnds = resolve; });
    ext.setExtensionActivateHook(async () => {
      await lifecycle.recordExtensionDependencies(id, [], by); // the new version does not need it
      await client.query("BEGIN");
      await client.query(`SELECT 1 FROM "${q(TEST_SCHEMA)}"."installed_extension" WHERE id = $1 FOR UPDATE`, [dependent]);
      move = lifecycle.reanchorInstallRow({
        rowId: dependency,
        resourceKind: "artifact",
        destination: { ownerLevel: "organization", ownerId: "org-2698-b", organizationId: "org-2698-b" } as never,
        policy: policyFor("org:org-2698-b"),
      });
      await waiting(1).finally(hookEnds);
      return { activated: false, finalized: false, reason: "refused" };
    });
    handlerThat(false);

    const attempt = ext.extensionRegistry
      .install("artifact", { registryUrl: "http://localhost:4873", packageName: PKG, version: "2.0.0" } as never, platformAdmin)
      .then(() => "installed", (err: Error) => err.message);
    // The undo waits for the move. An undo that does not wait ends before the move does.
    await hookRan;
    await Promise.race([attempt, waiting(2)]).finally(() => client.query("ROLLBACK"));
    await move;

    expect(await attempt).toContain("archived again, as it was before");
    expect((await rawRowById(dependency))?.organization_id).toBe("org-2698-b");
    expect((await canonicalStore.readInstalledExtensionById(id))!.dependencyEdges).toEqual([
      { ...before![0], resolvedInstallId: null },
    ]);
  });

  it("puts back what the database holds, also a JSON null that reads like an empty column", async () => {
    const id = await installAtAnchor(ORG_ANCHOR, { version: "1.0.0" });
    await lifecycle.transitionExtensionLifecycle(id, "archive", by);
    await client.query(
      `ALTER TABLE "${q(TEST_SCHEMA)}"."installed_extension" ALTER COLUMN connector_connection_declaration
         TYPE jsonb USING coalesce(connector_connection_declaration, 'null'::jsonb)`,
    );
    const stateOf = async () => (await canonicalStore.readStoredConnectionDeclarations(PKG)).get(id)?.state;
    expect(await stateOf()).toBe("malformed");
    ext.setExtensionActivateHook(async () => ({ activated: false, finalized: false, reason: "refused" }));
    handlerThat(false);

    const outcome = await ext.extensionRegistry
      .install("artifact", { registryUrl: "http://localhost:4873", packageName: PKG, version: "2.0.0" } as never, platformAdmin)
      .then(() => "installed", (err: Error) => err.message);

    expect(outcome).toContain("archived again, as it was before");
    expect(await stateOf()).toBe("malformed");
  });

  // The write of a package that depends on this one holds such a lock on this record. Two
  // packages that depend on each other would otherwise wait for each other.
  it("does not wait for the lock that another package's dependency holds on the record", async () => {
    const id = await installAtAnchor(ORG_ANCHOR, { version: "1.0.0" });
    await lifecycle.transitionExtensionLifecycle(id, "archive", by);
    let first: unknown;
    ext.setExtensionActivateHook(async () => {
      await client.query("BEGIN");
      let write: Promise<unknown> | undefined;
      try {
        await client.query(`SELECT 1 FROM "${q(TEST_SCHEMA)}"."installed_extension" WHERE id = $1 FOR KEY SHARE`, [id]);
        write = lifecycle.recordExtensionDependencies(id, [edge("@cinatra-ai/new-dep-2698")] as never, by);
        first = await Promise.race([write.then(() => "written"), new Promise((r) => setTimeout(r, 3_000, "waits"))]);
      } finally {
        await client.query("ROLLBACK");
        await write;
      }
      return { activated: false, finalized: true };
    });
    handlerThat(false);

    await ext.extensionRegistry.install(
      "artifact", { registryUrl: "http://localhost:4873", packageName: PKG, version: "2.0.0" } as never, platformAdmin,
    );

    expect(first).toBe("written");
  });

  // The installer looks the live record up for each write, so it finds the new one.
  it.each([
    ["the version it installed", "removed the record"],
    ["the dependencies", "removed the record"],
    ["the version it installed", "moved the record to another organization"],
    ["the dependencies", "moved the record to another organization"],
  ] as const)(
    "does not write %s on a new record: another process %s and installed the package anew",
    async (what, how) => {
      const id = await installAtAnchor(ORG_ANCHOR, { version: "1.0.0" });
      await lifecycle.transitionExtensionLifecycle(id, "archive", by);
      const outsideTheAttempt = AsyncLocalStorage.snapshot();
      const { makeCanonicalRowInstallDeps } = await import("@/lib/extension-install-canonical-row-deps");
      const installer = makeCanonicalRowInstallDeps({ provenanceRegistryUrl: (url) => url, mirrorCurrentDigest: false });
      let theirs: unknown;
      ext.setExtensionActivateHook(async (packageName, orgId, version) => {
        const writes = {
          "the version it installed": () =>
            installer.recordProvenance({ ...source(packageName, version!), contentHash: "new", orgId } as never),
          "the dependencies": () =>
            installer.persistDependencyEdges({ packageName, orgId, dependencies: [edge("@cinatra-ai/new-dep-2698")] } as never),
        };
        if (what === "the dependencies") await writes["the version it installed"]();
        if (how === "removed the record") await outsideTheAttempt(() => lifecycle.deleteScopedCanonicalRow(id));
        else {
          // Inside the attempt, for the install lock of this process; it notes no write of the attempt.
          await lifecycle.reanchorInstallRow({
            rowId: id,
            resourceKind: "artifact",
            destination: { ownerLevel: "organization", ownerId: "org-2698-b", organizationId: "org-2698-b" } as never,
            policy: policyFor("org:org-2698-b"),
          });
        }
        const anew = await outsideTheAttempt(() => installAtAnchor(ORG_ANCHOR, { version: "3.0.0" }));
        theirs = await canonicalStore.readInstalledExtensionById(anew);
        const refused = await writes[what as keyof typeof writes]().then(() => null, (err: Error) => err);
        return refused ? { activated: false, finalized: false, reason: refused.message } : { activated: false, finalized: true };
      });
      handlerThat(false);

      const outcome = await ext.extensionRegistry
        .install("artifact", { registryUrl: "http://localhost:4873", packageName: PKG, version: "2.0.0" } as never, platformAdmin)
        .then(() => "installed", (err: Error) => err.message);

      expect(theirs).toMatchObject({ status: "active", version: "3.0.0", dependencies: [] });
      const { id: anew } = theirs as { id: string };
      expect(await canonicalStore.readInstalledExtensionById(anew)).toEqual(theirs);
      expect(outcome).toContain(`another operation installed ${PKG} anew in the meantime (install record '${anew}')`);
    },
  );

  it("does not take over a record that another process changed after it was read", async () => {
    const id = await installAtAnchor(ORG_ANCHOR, { version: "1.0.0" });
    await lifecycle.transitionExtensionLifecycle(id, "archive", by);
    const { updatedAt: unchangedSince } = (await canonicalStore.readInstalledExtensionById(id))!;
    await lifecycle.sourceSwitchExtension(id, source(PKG, "3.0.0") as never, { ...by, version: "3.0.0" });
    const theirs = await rawRowById(id);

    const outcome = await lifecycle.transitionExtensionLifecycle(id, "activate", { ...by, unchangedSince } as never).catch((err) => err);

    expect(outcome).toMatchObject({ code: "ROW_CHANGED" });
    expect(await rawRowById(id)).toEqual(theirs);
  });
});

// ---------------------------------------------------------------------------
describe.skipIf(!HAS_DB)("cinatra#2698 — removing the workspace install revives nothing", () => {
  it("the organization row stays archived, and only THEN becomes restorable", async () => {
    const orgRowId = await installAtAnchor(ORG_ANCHOR);
    const wsId = await installAtAnchor(WORKSPACE_ANCHOR);
    await lifecycle.supersedeOrganizationRowsForWorkspaceInstall(PKG, {
      source: "dispatcher",
      userId: "u-2698",
    });
    expect((await rawRowById(orgRowId))?.status).toBe("archived");

    // Remove the workspace install — a row-scoped archive, exactly as the
    // dispatcher performs it.
    expect(await archiveOp(platformAdmin)).toBe(wsId);

    // NO AUTOMATIC REVIVAL: the organization row is still archived.
    expect((await rawRowById(orgRowId))?.status).toBe("archived");

    // It is now addressable again, so an authorized admin restores it through
    // the ORDINARY guarded path — nothing special, no supersession bookkeeping.
    expect(await restoreOp(orgOwner)).toBe(orgRowId);
    expect((await rawRowById(orgRowId))?.status).toBe("active");
    // And the workspace row stayed archived — the restore touched one row.
    expect((await rawRowById(wsId))?.status).toBe("archived");
  });
});
