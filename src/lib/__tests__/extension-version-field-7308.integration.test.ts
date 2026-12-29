import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from "vitest";
import { randomUUID } from "node:crypto";
import { Client } from "pg";
import { isPlaceholderDbUrl } from "@/lib/test-support/placeholder-db-url";

// The package's index needs the app's sign-in settings. The install lock is the
// real one; every extension counts as used, so an uninstall archives it.
vi.mock("@cinatra-ai/agents", async () => ({
  withInstallLock: (await import("@cinatra-ai/agents/materialize-agent-package")).withInstallLock,
  readAgentTemplateByPackageName: async () => ({ id: "template-7308" }),
  countRunsForTemplate: async () => 1,
  readAgentTemplatesDependingOn: async () => [],
}));
// The reinstall action runs without a browser session and without a registry.
vi.mock("@/lib/auth-session", () => ({ requireAdminSession: async () => ({ user: { id: "u-7308" }, session: {} }) }));
vi.mock("../../../packages/extensions/src/handler-bootstrap", () => ({}));
vi.mock("../../../packages/extensions/src/utils", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  resolveExtensionPackageForLifecycle: async () => ({ resolvedVersion: "3.0.0", typeId: "agent" }),
}));

// The real store, except that a test can let the next reads of a package fail.
// The database promises no order, so a test can also ask for the side versions first.
const failing = vi.hoisted(() => ({ reads: 0, sideFirst: false }));
vi.mock("@cinatra-ai/extensions/canonical-store", async (importOriginal) => {
  const real = await importOriginal<typeof import("@cinatra-ai/extensions/canonical-store")>();
  return {
    ...real,
    readInstalledExtensionsByPackageName: async (packageName: string) => {
      if (failing.reads > 0) {
        failing.reads -= 1;
        throw new Error("the database did not answer");
      }
      const rows = await real.readInstalledExtensionsByPackageName(packageName);
      return failing.sideFirst ? rows.sort((a, b) => Number(a.isDefault) - Number(b.isDefault)) : rows;
    },
  };
});

const TEST_SCHEMA = "cinatra_test_version_field_7308";
const DB_URL = process.env.SUPABASE_DB_URL ?? "";
const HAS_DB = DB_URL !== "" && !isPlaceholderDbUrl(DB_URL);
const q = (s: string) => s.replaceAll('"', '""');

const ORG = "org-2696-a";
const OTHER_ORG = "org-2696-b";
const PKG = "@cinatra-ai/version-field-7308";

let canonicalStore: typeof import("@cinatra-ai/extensions/canonical-store");
let lifecycle: typeof import("@cinatra-ai/extensions/lifecycle-primitive");
let anchors: typeof import("@cinatra-ai/extensions/install-access-target");
let contract: typeof import("@cinatra-ai/extensions/install-access-target");
let client: Client;

type RawRow = Record<string, unknown>;

async function rawRows(packageName: string): Promise<RawRow[]> {
  const res = await client.query(
    `SELECT * FROM "${q(TEST_SCHEMA)}"."installed_extension" WHERE package_name = $1 ORDER BY id`,
    [packageName],
  );
  return res.rows as RawRow[];
}

function source(version = "1.0.0") {
  return {
    type: "verdaccio" as const,
    registryUrl: "http://localhost:4873",
    packageName: PKG,
    version,
    integrity: "sha512-real-2696",
  };
}

/** Install a canonical row AT THE ANCHOR the write path resolves — the real primitive. */
async function installAtAnchor(
  anchor: { ownerLevel: string; ownerId: string | null; organizationId: string | null },
  over: { packageName?: string; kind?: string; version?: string } = {},
): Promise<string> {
  const id = `iext_${randomUUID().slice(0, 12)}`;
  await lifecycle.installExtensionManifest(
    {
      id,
      packageName: over.packageName ?? PKG,
      ownerLevel: anchor.ownerLevel as never,
      ownerId: anchor.ownerId,
      organizationId: anchor.organizationId,
      kind: (over.kind ?? "artifact") as never,
      source: { ...source(over.version), packageName: over.packageName ?? PKG } as never,
      requiredInProd: false,
      dependencies: [],
      manifestHash: null,
      status: "active",
    } as never,
    { actor: { source: "dispatcher", userId: "u-2696" }, reason: "cinatra#2696 fixture" },
  );
  return id;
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
  anchors = await import("@cinatra-ai/extensions/install-access-target");
  contract = await import("@cinatra-ai/extensions/install-access-target");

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
  failing.reads = 0;
  failing.sideFirst = false;
  if (!HAS_DB) return;
  // Per-test cleanup THROUGH THE PRIMITIVE — never a raw write against
  // installed_extension (the canonical-gate drift guard confines those to the
  // store + DDL, and this fixture has no reason to be an exception).
  for (const pkg of [PKG, "@cinatra-ai/ws-connector-2696", "@cinatra-ai/org-connector-2696"]) {
    for (const row of await canonicalStore.readInstalledExtensionsByPackageName(pkg)) {
      await lifecycle.deleteScopedCanonicalRow(row.id);
    }
  }
});


const KINDS = ["agent", "skill", "connector"] as const;
const ACTOR = { actor: { source: "dispatcher", userId: "u-7308" }, reason: "cinatra#7308 fixture" };

async function rowsOf() {
  return canonicalStore.readInstalledExtensionsByPackageName(PKG);
}
async function installAt(version: string, kind: string): Promise<string> {
  return installAtAnchor(anchors.actorDerivedRowAnchor(ORG), { version, kind });
}
/** What every registry update does: it writes the source and names no version beside it. */
async function update(id: string, version: string): Promise<void> {
  await lifecycle.sourceSwitchExtension(id, { ...source(version), packageName: PKG } as never, ACTOR);
}
async function versionsOf(id: string) {
  const row = (await rowsOf()).find((r) => r.id === id)!;
  return { field: row.version, source: (row.source as { version?: string }).version };
}
/** An extension that needs exactly `pin` of the installed one, planned against the rows in the database. */
async function planDependency(pin: string, kind: "agent" | "skill" | "connector") {
  const { planDependencyInstall } = await import("@/lib/extension-dependency-plan");
  const { parseManifestDependencyEdges } = await import("@cinatra-ai/extensions/manifest-dependencies");
  const { isAutoInstallableEdge } = await import("@cinatra-ai/extensions/dependency-closure");
  const ROOT = "@cinatra-ai/root-7308";
  const manifest = (name: string, version: string, dependencies: unknown[]) => ({
    name,
    version,
    cinatra: { kind, dependencies },
  });
  const need = {
    packageName: PKG,
    edgeType: "runtime",
    versionConstraint: { kind: "exact", version: pin },
    requirement: "required",
  };
  return planDependencyInstall({ root: { packageName: ROOT, version: "1.0.0" }, orgId: ORG } as never, {
    fetchSummary: async (name: string) => ({
      resolvedVersion: name === ROOT ? "1.0.0" : pin,
      kind,
      manifest: manifest(name, name === ROOT ? "1.0.0" : pin, name === ROOT ? [need] : []),
    }),
    parseEdges: (m, packageName) => parseManifestDependencyEdges(m, { packageName }).edges,
    isAutoInstallableEdge,
    readInstalledRows: () => canonicalStore.listInstalledExtensions({}),
  } as never);
}

const ORG_ADMIN = { actorType: "system", userId: "u-7308", source: "worker", orgId: ORG, orgRole: "org_admin" } as const;
const PLATFORM_ADMIN = { ...ORG_ADMIN, platformRole: "platform_admin" } as const;

const refTo = (version: string) => ({ registryUrl: "http://localhost:4873", packageName: PKG, version });

/** A second version beside the default one, with the owner the side-by-side
 *  installer writes: the organization, or the platform when there is none. */
async function installBeside(id: string, version: string, status = "active"): Promise<void> {
  const table = `"${q(TEST_SCHEMA)}"."installed_extension"`;
  await client.query(
    `INSERT INTO ${table} (id, package_name, owner_level, owner_id, organization_id, kind, status, source, version, is_default, required_in_prod, manifest_hash)
     SELECT $2, package_name, CASE WHEN organization_id IS NULL THEN 'platform' ELSE 'organization' END,
       coalesce(organization_id, '__platform__'), organization_id, kind, $4, jsonb_set(source::jsonb, '{version}', to_jsonb($3::text)), $3, false, required_in_prod, manifest_hash
     FROM ${table} WHERE id = $1`,
    [id, `${id}-beside`, version, status],
  );
}

/**
 * The real dispatcher over the real store. The activate hook stands for the
 * install pipeline: it records the provenance of the version it is asked for on
 * the row of the scope it is given, the way the pipeline does.
 */
async function wireDispatcher(kind: string, stored: string[], onUpdate: () => Promise<void>) {
  const { extensionRegistry, setExtensionActivateHook } = await import("@cinatra-ai/extensions");
  extensionRegistry.register({
    typeId: kind,
    install: async () => {},
    update: onUpdate,
    uninstall: async () => {},
    archive: async () => {},
    restore: async () => {},
  } as never);
  setExtensionActivateHook((async (_name: string, orgId: string | null, version: string) => {
    const row = (await rowsOf()).find((r) => (r.organizationId ?? null) === orgId && r.isDefault !== false)!;
    await update(row.id, version);
    stored.push(version);
    return { finalized: true, activated: false };
  }) as never);
  return { extensionRegistry };
}

describe.skipIf(!HAS_DB)("cinatra#7308 — the source and the version field name the same version", () => {
  it.each(KINDS)("two updates in a row: the second one finds the version the first one left (%s)", async (kind) => {
    const { resolveLiveInstalledVersionForCas } = await import("@cinatra-ai/extensions");
    const id = await installAt("1.0.0", kind);
    await update(id, "2.0.0");
    expect(await versionsOf(id)).toEqual({ field: "2.0.0", source: "2.0.0" });
    expect(resolveLiveInstalledVersionForCas(await rowsOf(), ORG)).toBe("2.0.0");
    await update(id, "3.0.0");
    expect(await versionsOf(id)).toEqual({ field: "3.0.0", source: "3.0.0" });
  });

  it("an install that needs an older version of an updated dependency is refused, naming both versions", async () => {
    const id = await installAt("2.0.0", "connector");
    await update(id, "2.2.0");
    const refused = planDependency("2.1.0", "connector");
    await expect(refused).rejects.toThrow(/2\.2\.0/);
    await expect(planDependency("2.1.0", "connector")).rejects.toThrow(/NEWER than 2\.1\.0 — refusing to downgrade/);
  });

  it.each(["agent", "skill"])(
    "an update that fails after the new version is stored is undone in both places (%s)",
    async (kind) => {
      const id = await installAt("1.0.0", kind);
      const during: unknown[] = [];
      const stored: string[] = [];
      const { extensionRegistry } = await wireDispatcher(kind, stored, async () => {
        during.push(await versionsOf(id));
        throw new Error("the handler of the new version fails");
      });
      await expect(
        extensionRegistry.update(kind, refTo("2.0.0"), ORG_ADMIN),
      ).rejects.toThrow(/the handler of the new version fails/);
      expect(during).toEqual([{ field: "2.0.0", source: "2.0.0" }]);
      expect(stored).toEqual(["2.0.0", "1.0.0"]);
      expect(await versionsOf(id)).toEqual({ field: "1.0.0", source: "1.0.0" });
    },
  );

  it.each(["agent", "skill"].flatMap((kind) => [[kind, "active"], [kind, "archived"]] as const))(
    "a failed update goes back to the version of the default row, not to one beside it (%s, the other one %s)",
    async (kind, status) => {
      const id = await installAt("1.0.0", kind);
      await installBeside(id, "2.0.0", status);
      failing.sideFirst = true;
      const beside = (await rawRows(PKG)).find((r) => r.id === `${id}-beside`);
      const stored: string[] = [];
      const { extensionRegistry } = await wireDispatcher(kind, stored, async () => {
        throw new Error("the handler of the new version fails");
      });
      await expect(
        extensionRegistry.update(kind, refTo("3.0.0"), ORG_ADMIN),
      ).rejects.toThrow("the handler of the new version fails");
      expect(stored).toEqual(["3.0.0", "1.0.0"]);
      expect(await versionsOf(id)).toEqual({ field: "1.0.0", source: "1.0.0" });
      expect((await rawRows(PKG)).find((r) => r.id === `${id}-beside`)).toEqual(beside);
    },
  );

  it.each(KINDS)("an update to a version installed beside it is refused before anything is written (%s)", async (kind) => {
    const id = await installAt("1.0.0", kind);
    await installBeside(id, "3.0.0");
    const stored: string[] = [];
    const handled = vi.fn(async () => {});
    const { extensionRegistry } = await wireDispatcher(kind, stored, handled);
    await expect(
      extensionRegistry.update(kind, refTo("3.0.0"), ORG_ADMIN),
    ).rejects.toThrow(/3\.0\.0 is already installed beside it/);
    expect(stored).toEqual([]);
    expect(handled).not.toHaveBeenCalled();
    expect(await versionsOf(id)).toEqual({ field: "1.0.0", source: "1.0.0" });
  });

  it.each(KINDS)(
    "the check reads the row that is updated, not the organization of the person who updates (%s)",
    async (kind) => {
      const id = await installAtAnchor(contract.WORKSPACE_ANCHOR_ROW_OWNERSHIP, { version: "1.0.0", kind });
      await installBeside(id, "3.0.0");
      const stored: string[] = [];
      const handled = vi.fn(async () => {});
      const { extensionRegistry } = await wireDispatcher(kind, stored, handled);
      await expect(
        extensionRegistry.update(kind, refTo("3.0.0"), PLATFORM_ADMIN),
      ).rejects.toThrow(/3\.0\.0 is already installed beside it/);
      expect(stored).toEqual([]);
      expect(handled).not.toHaveBeenCalled();
      expect(await versionsOf(id)).toEqual({ field: "1.0.0", source: "1.0.0" });
    },
  );

  it.each(KINDS)("a read that fails once does not let that update through (%s)", async (kind) => {
    const id = await installAt("1.0.0", kind);
    await installBeside(id, "3.0.0");
    const stored: string[] = [];
    const handled = vi.fn(async () => {});
    const { extensionRegistry } = await wireDispatcher(kind, stored, handled);
    failing.reads = 1;
    await expect(
      extensionRegistry.update(kind, refTo("3.0.0"), ORG_ADMIN),
    ).rejects.toThrow(/3\.0\.0 is already installed beside it/);
    expect(failing.reads).toBe(0);
    expect(stored).toEqual([]);
    expect(handled).not.toHaveBeenCalled();
    expect(await versionsOf(id)).toEqual({ field: "1.0.0", source: "1.0.0" });
  });

  // An install of a package that is already there can run the pipeline on its default row.
  it.each(KINDS.flatMap((kind) => [[kind, "active"], [kind, "archived"]] as const))(
    "an install of a version that stands beside is refused before anything is written (%s, default row %s)",
    async (kind, status) => {
      const id = await installAt("1.0.0", kind);
      await installBeside(id, "3.0.0");
      if (status === "archived") await lifecycle.transitionExtensionLifecycle(id, "archive", ACTOR as never);
      const before = await rawRows(PKG);
      const stored: string[] = [];
      const { extensionRegistry } = await wireDispatcher(kind, stored, async () => {});
      await expect(
        extensionRegistry.install(kind, refTo("3.0.0"), ORG_ADMIN),
      ).rejects.toThrow(/3\.0\.0 is already installed beside it/);
      expect(stored).toEqual([]);
      expect(await rawRows(PKG)).toEqual(before);
    },
  );

  it.each(["agent", "skill"])("the same holds for an installation of the platform, which has no organization (%s)", async (kind) => {
    const id = await installAtAnchor(anchors.actorDerivedRowAnchor(null), { version: "1.0.0", kind });
    await installBeside(id, "3.0.0");
    const before = await rawRows(PKG);
    const stored: string[] = [];
    const { extensionRegistry } = await wireDispatcher(kind, stored, async () => {});
    await expect(
      extensionRegistry.install(kind, refTo("3.0.0"), { ...PLATFORM_ADMIN, orgId: null }),
    ).rejects.toThrow(/3\.0\.0 is already installed beside it/);
    expect(stored).toEqual([]);
    expect(await rawRows(PKG)).toEqual(before);
  });

  // Without an organization a default row belongs to the workspace or to the platform;
  // a version beside either of them belongs to the platform.
  // A connector is never the platform's.
  const NO_ORG_KINDS = ["agent", "skill", "artifact"] as const;
  const NO_ORG_ADMIN = { ...PLATFORM_ADMIN, orgId: null } as const;
  const WORKSPACE = () => ({ rowOwnership: contract.WORKSPACE_ANCHOR_ROW_OWNERSHIP });
  const owners = [
    ["workspace", "platform"],
    ["platform", "workspace"],
  ] as const;

  it.each(NO_ORG_KINDS.flatMap((kind) => owners.map(([first, second]) => [kind, first, second] as const)))(
    "a version beside the default one of one owner is refused as the new default one of the other (%s, %s first, then %s)",
    async (kind, first, second) => {
      const id = await installAtAnchor(
        first === "workspace" ? contract.WORKSPACE_ANCHOR_ROW_OWNERSHIP : anchors.actorDerivedRowAnchor(null),
        { version: "1.0.0", kind },
      );
      await installBeside(id, "3.0.0");
      const before = await rawRows(PKG);
      const stored: string[] = [];
      const { extensionRegistry } = await wireDispatcher(kind, stored, async () => {});
      await expect(
        extensionRegistry.install(kind, refTo("3.0.0"), NO_ORG_ADMIN, second === "workspace" ? WORKSPACE() : undefined),
      ).rejects.toThrow(/3\.0\.0 is already installed beside it/);
      expect(stored).toEqual([]);
      expect(await rawRows(PKG)).toEqual(before);
    },
  );

  // The person who updates has no organization, or works in one.
  const people = [["no organization", NO_ORG_ADMIN], ["an organization", PLATFORM_ADMIN]] as const;
  const updates = NO_ORG_KINDS.flatMap((kind) =>
    (["active", "archived"] as const).flatMap((status) =>
      people.map(([where, person]) => [kind, status, where, person] as const)));

  it.each(updates)(
    "an update of the workspace's default row leaves the platform's version beside it as it is (%s, that one %s, person in %s)",
    async (kind, status, _where, person) => {
      const id = await installAtAnchor(contract.WORKSPACE_ANCHOR_ROW_OWNERSHIP, { version: "1.0.0", kind });
      await installBeside(id, "2.0.0", status);
      const beside = (await rawRows(PKG)).find((r) => r.id === `${id}-beside`);
      const { extensionRegistry } = await wireDispatcher(kind, [], async () => {});
      await extensionRegistry.update(kind, refTo("3.0.0"), person);
      expect(await versionsOf(id)).toEqual({ field: "3.0.0", source: "3.0.0" });
      expect((await rawRows(PKG)).filter((r) => r.id !== id)).toEqual([beside]);
    },
  );

  it.each(updates)(
    "an update without a default row is refused, and the version that is left stays as it is (%s, %s, person in %s)",
    async (kind, status, _where, person) => {
      const id = await installAtAnchor(anchors.actorDerivedRowAnchor(null), { version: "1.0.0", kind });
      await installBeside(id, "2.0.0", status);
      await lifecycle.deleteScopedCanonicalRow(id);
      const before = await rawRows(PKG);
      const stored: string[] = [];
      const { extensionRegistry } = await wireDispatcher(kind, stored, async () => {});
      await expect(
        extensionRegistry.update(kind, refTo("3.0.0"), person),
      ).rejects.toThrow(/has no default version here to update/);
      expect(stored).toEqual([]);
      expect(await rawRows(PKG)).toEqual(before);
    },
  );

  it("where the organization has only a version beside one, a platform administrator updates the platform's default row", async () => {
    const own = await installAt("1.0.0", "agent");
    await installBeside(own, "2.0.0");
    await lifecycle.deleteScopedCanonicalRow(own);
    const [beside] = await rawRows(PKG);
    const id = await installAtAnchor(anchors.actorDerivedRowAnchor(null), { version: "1.0.0", kind: "agent" });
    const { extensionRegistry } = await wireDispatcher("agent", [], async () => {});
    await extensionRegistry.update("agent", refTo("3.0.0"), PLATFORM_ADMIN);
    expect(await versionsOf(id)).toEqual({ field: "3.0.0", source: "3.0.0" });
    expect((await rawRows(PKG)).filter((r) => r.id !== id)).toEqual([beside]);
  });

  it.each(NO_ORG_KINDS)("an install without a default row makes one and leaves the version beside it as it is (%s)", async (kind) => {
    const id = await installAtAnchor(anchors.actorDerivedRowAnchor(null), { version: "1.0.0", kind });
    await installBeside(id, "2.0.0", "archived");
    await lifecycle.deleteScopedCanonicalRow(id);
    const [beside] = await rawRows(PKG);
    const { extensionRegistry } = await wireDispatcher(kind, [], async () => {});
    await extensionRegistry.install(kind, refTo("3.0.0"), NO_ORG_ADMIN);
    const rows = await rawRows(PKG);
    expect(rows.find((r) => r.id === beside!.id)).toEqual(beside);
    expect(rows.filter((r) => r.id !== beside!.id).map((r) => [r.version, r.is_default])).toEqual([["3.0.0", true]]);
  });

  it.each(["active", "archived"])("the owner of an update is the one of the default row, with a version beside it that is %s", async (status) => {
    const { resolveUpdateScope } = await import("@cinatra-ai/extensions/lifecycle-target-resolver");
    const { makeDefaultInstallBatchSagaDeps } = await import("@/lib/extension-install-batch");
    const { updateFindsRow } = await makeDefaultInstallBatchSagaDeps();
    const id = await installAtAnchor(contract.WORKSPACE_ANCHOR_ROW_OWNERSHIP, { version: "1.0.0", kind: "agent" });
    await installBeside(id, "2.0.0", status);
    expect(resolveUpdateScope(await rowsOf(), NO_ORG_ADMIN)).toMatchObject({ ok: true, row: { id } });
    expect(await updateFindsRow!(PKG, NO_ORG_ADMIN)).toBe(true);
    await lifecycle.deleteScopedCanonicalRow(id);
    expect(resolveUpdateScope(await rowsOf(), NO_ORG_ADMIN)).toMatchObject({ ok: false, code: "no_addressable_row" });
    expect(await updateFindsRow!(PKG, NO_ORG_ADMIN)).toBe(false);
  });

  it("a side installation that starts during a reinstall waits, and the extension stays installed", async () => {
    const { withInstallLock } = await import("@cinatra-ai/agents");
    const { reinstallLatestExtensionPackage } = await import("@cinatra-ai/extensions/actions");
    const id = await installAt("1.0.0", "agent");
    const { extensionRegistry } = await wireDispatcher("agent", [], async () => {});
    const started = Promise.withResolvers<void>();
    // Registered here, so it does not run inside the lock of the reinstall.
    const side = started.promise.then(() => withInstallLock(PKG, () => installBeside(id, "3.0.0")));
    const settled = Promise.allSettled([side]);
    const uninstall = extensionRegistry.uninstall.bind(extensionRegistry);
    const spy = vi.spyOn(extensionRegistry, "uninstall").mockImplementationOnce(async (...args) => {
      started.resolve();
      await new Promise((done) => setImmediate(done));
      return uninstall(...args);
    });
    const res = await reinstallLatestExtensionPackage(PKG, PLATFORM_ADMIN as never);
    spy.mockRestore();
    expect(res).toEqual({ success: true });
    // The version is the default one now, so the database refuses it beside.
    expect((await settled)[0]).toMatchObject({ status: "rejected", reason: { code: "23505" } });
    expect((await rowsOf()).map((r) => [r.status, r.version, r.isDefault])).toEqual([["active", "3.0.0", true]]);
  });

  it("a version installed beside another organization's row does not stop this one's update", async () => {
    const own = await installAt("1.0.0", "agent");
    const other = await installAtAnchor(anchors.actorDerivedRowAnchor(OTHER_ORG), { version: "1.0.0", kind: "agent" });
    await installBeside(other, "3.0.0");
    const stored: string[] = [];
    const { extensionRegistry } = await wireDispatcher("agent", stored, async () => {});
    await extensionRegistry.update("agent", refTo("3.0.0"), ORG_ADMIN);
    expect(stored).toEqual(["3.0.0"]);
    expect(await versionsOf(own)).toEqual({ field: "3.0.0", source: "3.0.0" });
  });
});
