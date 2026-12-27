import { describe, it, expect, beforeAll, afterAll, beforeEach } from "vitest";
import { randomUUID } from "node:crypto";
import { Client } from "pg";
import { isPlaceholderDbUrl } from "@/lib/test-support/placeholder-db-url";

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

  it("the way back after a failed update names the earlier version in both places", async () => {
    const id = await installAt("1.0.0", "agent");
    await update(id, "2.0.0");
    await update(id, "1.0.0");
    expect(await versionsOf(id)).toEqual({ field: "1.0.0", source: "1.0.0" });
  });

  it.each(KINDS)("an update to a version installed beside it is refused before anything is written (%s)", async (kind) => {
    const { assertUpdateDoesNotBreakDependents } = await import("@cinatra-ai/extensions/dependency-closure");
    const id = await installAt("1.0.0", kind);
    // A second version of the same installation that is not the default one.
    const table = `"${q(TEST_SCHEMA)}"."installed_extension"`;
    await client.query(
      `INSERT INTO ${table} (id, package_name, owner_level, owner_id, organization_id, kind, status, source, version, is_default, required_in_prod, manifest_hash)
       SELECT $2, package_name, owner_level, owner_id, organization_id, kind, status, jsonb_set(source::jsonb, '{version}', '"3.0.0"'), '3.0.0', false, required_in_prod, manifest_hash
       FROM ${table} WHERE id = $1`,
      [id, `${id}-beside`],
    );
    const rows = await canonicalStore.listInstalledExtensions({});
    expect(() => assertUpdateDoesNotBreakDependents(PKG, "3.0.0", rows, { organizationId: ORG })).toThrow(
      /3\.0\.0 is already installed beside it/,
    );
    expect(() => assertUpdateDoesNotBreakDependents(PKG, "2.0.0", rows, { organizationId: ORG })).not.toThrow();
    expect(await versionsOf(id)).toEqual({ field: "1.0.0", source: "1.0.0" });
  });
});
