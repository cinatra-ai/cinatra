import { describe, it, expect, beforeAll, afterAll, afterEach, beforeEach, vi } from "vitest";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { Client } from "pg";
import { isPlaceholderDbUrl } from "@/lib/test-support/placeholder-db-url";

// The package's index needs the app's sign-in settings. The install lock is the real one.
vi.mock("@cinatra-ai/agents", async () => ({
  withInstallLock: (await import("@cinatra-ai/agents/materialize-agent-package")).withInstallLock,
}));

// The real store. The database promises no order, so the versions beside come first here.
vi.mock("@cinatra-ai/extensions/canonical-store", async (importOriginal) => {
  const real = await importOriginal<typeof import("@cinatra-ai/extensions/canonical-store")>();
  return {
    ...real,
    readInstalledExtensionsByPackageName: async (packageName: string) =>
      (await real.readInstalledExtensionsByPackageName(packageName)).sort((a, b) => Number(a.isDefault) - Number(b.isDefault)),
  };
});

// What the image carries: the generated list, unless a test names one package of its own.
const image = vi.hoisted(() => ({ records: null as unknown[] | null }));
vi.mock("@/lib/generated/extensions.server", async (importOriginal) => {
  const real = await importOriginal<typeof import("@/lib/generated/extensions.server")>();
  return { ...real, get STATIC_EXTENSION_RECORDS() { return image.records ?? real.STATIC_EXTENSION_RECORDS; } };
});

const TEST_SCHEMA = "cinatra_test_version_field_7308";
const DB_URL = process.env.SUPABASE_DB_URL ?? "";
const HAS_DB = DB_URL !== "" && !isPlaceholderDbUrl(DB_URL);
const q = (s: string) => s.replaceAll('"', '""');

const ORG = "org-2696-a";
const PKG = "@cinatra-ai/version-field-7308";

let canonicalStore: typeof import("@cinatra-ai/extensions/canonical-store");
let lifecycle: typeof import("@cinatra-ai/extensions/lifecycle-primitive");
let anchors: typeof import("@cinatra-ai/extensions/install-access-target");
let client: Client;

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
  // store + DDL, and this fixture has no reason to be an exception).
  for (const pkg of [PKG]) {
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
/** What the install pipeline does for a registry version: its own writer of the source. */
async function update(version: string): Promise<void> {
  const { makeCanonicalRowInstallDeps } = await import("@/lib/extension-install-canonical-row-deps");
  await makeCanonicalRowInstallDeps({ provenanceRegistryUrl: (url) => url, mirrorCurrentDigest: false }).recordProvenance({
    packageName: PKG, orgId: ORG, version, registryUrl: "http://localhost:4873",
    integrity: `sha512-${version}`, contentHash: "", digest: `digest-${version}`,
  });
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
const refTo = (version: string) => ({ registryUrl: "http://localhost:4873", packageName: PKG, version });

/** A second version beside the default one. */
async function installBeside(version: string, kind: string): Promise<string> {
  const id = `iext_${randomUUID().slice(0, 12)}`;
  await lifecycle.installExtensionManifest(
    {
      id, packageName: PKG, ownerLevel: "organization", ownerId: ORG, organizationId: ORG, kind,
      source: source(version), version, isDefault: false, requiredInProd: false, dependencies: [], manifestHash: null,
    } as never,
    ACTOR,
  );
  return id;
}

/**
 * The real dispatcher over the real store. The activate hook stands for the install
 * pipeline: it records the version it is asked for with the pipeline's own writer, and
 * an error becomes the reason, as in the host.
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
  setExtensionActivateHook((async (_name: string, _orgId: string | null, version: string) => {
    try {
      await update(version);
    } catch (err) {
      return { finalized: false, activated: false, reason: (err as Error).message };
    }
    stored.push(version);
    return { finalized: true, activated: true };
  }) as never);
  return { extensionRegistry };
}

describe.skipIf(!HAS_DB)("the source and the version field of a record name the same version (cinatra#7308)", () => {
  it.each(KINDS)("a second automatic update finds the version the first one left (%s)", async (kind) => {
    const id = await installAt("1.0.0", kind);
    const stored: string[] = [];
    const { extensionRegistry } = await wireDispatcher(kind, stored, async () => {});
    const outcomes: unknown[] = [];
    for (const version of ["2.0.0", "3.0.0"]) {
      // The automatic update expects the version that the source names.
      const expectedInstalledVersion = (await versionsOf(id)).source;
      outcomes.push(
        await extensionRegistry.update(kind, refTo(version), ORG_ADMIN, { expectedInstalledVersion })
          .then(() => `updated to ${version}`, (err: Error) => err.message),
      );
    }
    expect(outcomes).toEqual(["updated to 2.0.0", "updated to 3.0.0"]);
    expect(stored).toEqual(["2.0.0", "3.0.0"]);
    expect(await versionsOf(id)).toEqual({ field: "3.0.0", source: "3.0.0" });
  });

  it("the tools an agent brings are bound to its updated version", async () => {
    const { bindParentInstall } = await import("@/lib/extension-tool-install-binding");
    const id = await installAt("1.0.0", "agent");
    await update("2.0.0");
    const bound = await bindParentInstall({ installId: id, packageName: PKG, packageVersion: "2.0.0", orgId: ORG });
    // The record is accepted. The next check looks for the installed files, which this test has not.
    expect(bound).toEqual({ ok: false, code: "parent-not-materialized" });
  });

  it("an install that needs an older version of an updated dependency is refused, naming both versions", async () => {
    await installAt("2.0.0", "connector");
    await update("2.2.0");
    const refused = await planDependency("2.1.0", "connector").catch((err: Error) => err);
    expect(String(refused)).toMatch(/2\.2\.0/);
    expect(String(refused)).toMatch(/NEWER than 2\.1\.0 — refusing to downgrade/);
  });

  it.each(["agent", "skill"])("a failed update is undone in both places (%s)", async (kind) => {
    const id = await installAt("1.0.0", kind);
    const during: unknown[] = [];
    const stored: string[] = [];
    const { extensionRegistry } = await wireDispatcher(kind, stored, async () => {
      during.push(await versionsOf(id));
      throw new Error("the handler of the new version fails");
    });
    await expect(extensionRegistry.update(kind, refTo("2.0.0"), ORG_ADMIN)).rejects.toThrow(/the handler of the new version fails/);
    expect(during).toEqual([{ field: "2.0.0", source: "2.0.0" }]);
    expect(stored).toEqual(["2.0.0", "1.0.0"]);
    expect(await versionsOf(id)).toEqual({ field: "1.0.0", source: "1.0.0" });
  });

  it.each(KINDS)("an update to a version that stands beside the default one says so and changes neither (%s)", async (kind) => {
    const beside = await installBeside("3.0.0", kind);
    const id = await installAt("1.0.0", kind);
    const { extensionRegistry } = await wireDispatcher(kind, [], async () => {});
    await expect(extensionRegistry.update(kind, refTo("3.0.0"), ORG_ADMIN)).rejects.toThrow(
      `version 3.0.0 of ${PKG} is already installed beside this one`,
    );
    expect(await versionsOf(id)).toEqual({ field: "1.0.0", source: "1.0.0" });
    expect(await versionsOf(beside)).toEqual({ field: "3.0.0", source: "3.0.0" });
  });

  it("a failed update goes back to the version of the default one, not to one beside it", async () => {
    const beside = await installBeside("2.0.0", "agent");
    const id = await installAt("1.0.0", "agent");
    const stored: string[] = [];
    const { extensionRegistry } = await wireDispatcher("agent", stored, async () => { throw new Error("the handler fails"); });
    await expect(extensionRegistry.update("agent", refTo("3.0.0"), ORG_ADMIN)).rejects.toThrow("the handler fails");
    expect(stored).toEqual(["3.0.0", "1.0.0"]);
    expect(await versionsOf(id)).toEqual({ field: "1.0.0", source: "1.0.0" });
    expect(await versionsOf(beside)).toEqual({ field: "2.0.0", source: "2.0.0" });
  });

  it.each(["agent", "skill"])("an update leaves the version beside the default one alone (%s)", async (kind) => {
    const beside = await installBeside("2.0.0", kind);
    const id = await installAt("1.0.0", kind);
    const { extensionRegistry } = await wireDispatcher(kind, [], async () => {});
    await extensionRegistry.update(kind, refTo("3.0.0"), ORG_ADMIN);
    expect(await versionsOf(id)).toEqual({ field: "3.0.0", source: "3.0.0" });
    expect(await versionsOf(beside)).toEqual({ field: "2.0.0", source: "2.0.0" });
  });
});

describe.skipIf(!HAS_DB)("the check of the required extensions after a start of the application", () => {
  const required = async () => import("@cinatra-ai/extensions/required-in-prod");

  /** A live built-in record at 1.0.0, then a start with an image that carries `bundled`. */
  async function startWith(bundled: string, archivedBeside?: string) {
    const { staticBundleAnchorSource } = await import("@cinatra-ai/extensions/static-bundle-anchor");
    const record = {
      packageName: PKG, ownerLevel: "platform", ownerId: null, organizationId: null, kind: "skill",
      requiredInProd: false, dependencies: [], manifestHash: null,
    };
    const id = `iext_${randomUUID().slice(0, 12)}`;
    await lifecycle.installExtensionManifest(
      { ...record, id, source: staticBundleAnchorSource(PKG, "1.0.0"), status: "active" } as never, ACTOR as never,
    );
    if (archivedBeside) {
      const beside = `iext_${randomUUID().slice(0, 12)}`;
      await lifecycle.installExtensionManifest(
        { ...record, id: beside, source: source(archivedBeside), version: archivedBeside, isDefault: false, status: "active" } as never,
        ACTOR as never,
      );
      await lifecycle.transitionExtensionLifecycle(beside, "archive", ACTOR as never);
    }
    image.records = [{ packageName: PKG, kind: "skill", version: bundled, serverEntry: "./register", requestedHostPorts: [], sdkAbiRange: null, dependencies: [] }];

    const { readRequiredInProdEntries, _resetCachedRequiredForTesting } = await required();
    _resetCachedRequiredForTesting();
    const dir = mkdtempSync(join(tmpdir(), "required-7308-"));
    writeFileSync(join(dir, "package.json"), JSON.stringify({ cinatra: { extensions: [`${PKG}@^1.0.0`] } }));
    readRequiredInProdEntries(join(dir, "package.json"));
    rmSync(dir, { recursive: true });

    const { ensureStaticBundleLifecycleAnchors } = await import("@/lib/static-bundle-lifecycle");
    const started = await ensureStaticBundleLifecycleAnchors();
    // The loader starts the image's copy of each package with this status.
    const status = (await canonicalStore.readEffectiveStatusByPackageNames([PKG])).get(PKG);
    const { buildClosureBootReport } = await import("@/lib/extension-closure-boot-gate");
    const { verification } = await buildClosureBootReport(await canonicalStore.listInstalledExtensions({}));
    return { started, status, verification, versions: await versionsOf(id) };
  }

  afterEach(async () => {
    image.records = null;
    (await required())._resetCachedRequiredForTesting();
    vi.restoreAllMocks();
  });

  it("a built-in record that could not follow the image does not pass with its old version", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const { started, status, verification, versions } = await startWith("2.0.0", "2.0.0");
    // The archived version holds the place, so the record stays, and the image's copy starts.
    expect(started.refreshFailed).toEqual([PKG]);
    expect(versions).toEqual({ field: "1.0.0", source: "1.0.0" });
    expect(status).toBe("active");
    expect(verification).toMatchObject({
      ok: false,
      mismatched: [{ packageName: PKG, requiredRange: "^1.0.0", installedVersion: "2.0.0" }],
    });
  });

  it("a built-in record that could not follow the image passes when the image's version is in range", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const { started, verification } = await startWith("1.1.0", "1.1.0");
    expect(started.refreshFailed).toEqual([PKG]);
    expect(verification).toMatchObject({ ok: true, installed: [PKG] });
  });

  // red-first-pin: a built-in record that follows the image to 1.0.0 passes
  it.each([["1.0.0", []], ["1.1.0", [PKG]]])("a built-in record that follows the image to %s passes", async (bundled, refreshed) => {
    const { started, status, verification, versions } = await startWith(bundled);
    expect(started.refreshed).toEqual(refreshed);
    expect(versions).toEqual({ field: bundled, source: bundled });
    expect(status).toBe("active");
    expect(verification).toMatchObject({ ok: true, installed: [PKG] });
  });
});
