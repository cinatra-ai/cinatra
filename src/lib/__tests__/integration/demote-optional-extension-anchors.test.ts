/**
 * The checks of core__0004 and of two required connectors need no database;
 * the root suite runs them. With the flag below and Postgres, the fresh prod
 * fixture proves that the real anchor seeder
 * (ensureStaticBundleLifecycleAnchors) locks exactly the declared required
 * set and leaves a pre-existing optional row unchanged.
 *
 * CI runs this file in the extension-lifecycle-db-tests job (Postgres
 * service container); locally: point SUPABASE_DB_URL at a dev Postgres and
 * run with CINATRA_DB_INTEGRATION_TESTS=1.
 */
import { describe, it, expect, beforeAll, afterAll, vi } from "vitest";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import path from "node:path";
import { Client } from "pg";

import { buildCreateStoreSchemaQueries } from "@/lib/drizzle-store";
import { replayStoreSchema } from "@/lib/test-support/store-schema-replay";
import * as core0004 from "../../../../migrations/core/core__0004_demote-optional-extension-anchors.mjs";
// The ledger every consumer sees is the manifest.json + manifest.d/ union,
// computed by the shared reader (plain runtime ESM, same import form).
import { readManifestUnion } from "../../../../migrations/manifest-reader.mjs";
import { isPlaceholderDbUrl } from "@/lib/test-support/placeholder-db-url";

const dbUrl = process.env.SUPABASE_DB_URL;
const hasDb =
  process.env.CINATRA_DB_INTEGRATION_TESTS === "1" &&
  typeof dbUrl === "string" &&
  dbUrl.length > 0 &&
  !isPlaceholderDbUrl(dbUrl) &&
  !dbUrl.includes("build:build@127.0.0.1:5432/build");

const REPO_ROOT = path.resolve(__dirname, "..", "..", "..", "..");
const rootPkg = JSON.parse(readFileSync(path.join(REPO_ROOT, "package.json"), "utf8"));
const requiredNames: string[] = (rootPkg.cinatra.extensions as string[]).map((e) => {
  const at = e.lastIndexOf("@");
  return at <= 0 ? e : e.slice(0, at);
});
const systemNames: string[] = rootPkg.cinatra.systemExtensions;

/** Image-shaped record set: exactly the declared bootable set, the shape the
 * in-image regenerated maps carry after acquisition. */
function imageShapedRecords() {
  return requiredNames.map((packageName) => ({
    packageName,
    scope: "cinatra-ai",
    kind: packageName.endsWith("-connector")
      ? "connector"
      : packageName.endsWith("-agent")
        ? "agent"
        : packageName.endsWith("-skills")
          ? "skill"
          : "artifact",
    version: "0.1.0",
    sourceDir: `extensions/cinatra-ai/${packageName.split("/")[1]}`,
    serverEntry: packageName.endsWith("-connector") && packageName !== "@cinatra-ai/nango-connector" ? "./register" : null,
    requestedHostPorts: [],
    dependencies: [],
    resolution: systemNames.includes(packageName) ? "required" : "guardedOptional",
  }));
}

// The fresh-prod suite drives the REAL seeder against the mocked generated
// maps (the image presence shape). Hoisted so the factory sees it.
vi.mock("@/lib/generated/extensions.server", () => ({
  STATIC_EXTENSION_RECORDS: imageShapedRecords(),
}));

async function applyStoreDdl(client: Client, schema: string): Promise<void> {
  // The loop this replaced also replayed the heads named here, so they stay.
  await replayStoreSchema(client, buildCreateStoreSchemaQueries(schema), {
    additionalHeads: ["DO $$ ", "DO $$\n", "DELETE", "UPDATE"],
  });
}

const ANCHOR_SOURCE = (pkg: string) =>
  JSON.stringify({ type: "local", path: `static-bundle:${pkg}`, resolvedCommitOrTreeHash: "bundled@0.1.0" });

describe("declared required set (no DB needed)", () => {
  it("holds the email and resend connectors", () => {
    for (const pkg of ["@cinatra-ai/email-connector", "@cinatra-ai/resend-connector"]) {
      expect(systemNames).toContain(pkg);
      expect(requiredNames).toContain(pkg);
    }
  });
});

describe("core__0004 (no DB needed)", () => {
  it("sends no statement, up or down", async () => {
    // Records a call at any depth, also pgm.db.query().
    const record = vi.fn();
    const pgm = new Proxy(record, { get: (): unknown => pgm });
    for (const run of [core0004.up, core0004.down]) await Reflect.apply(run, undefined, [pgm]);
    expect(record).not.toHaveBeenCalled();
  });

  it("ships its append-only ledger entry (union ledger seq 0004 — manifest.json + manifest.d/ fragments)", () => {
    const { entries, errors } = readManifestUnion(path.join(REPO_ROOT, "migrations")) as {
      entries: Array<{ seq: string; file: string; destructive: boolean; tables: string[] }>;
      errors: string[];
    };
    expect(errors).toEqual([]);
    const entry = entries.find((m) => m.seq === "0004");
    expect(entry).toBeDefined();
    expect(entry?.file).toBe("core/core__0004_demote-optional-extension-anchors.mjs");
    expect(entry?.destructive).toBe(true);
    expect(entry?.tables).toEqual(["installed_extension"]);
  });
});

describe.skipIf(!hasDb)("fresh prod DB — seeding creates ONLY the shrunk required set (DB-gated)", () => {
  let client: Client;
  let schema: string;
  const prevSchemaEnv = process.env.SUPABASE_SCHEMA;
  const prevModeEnv = process.env.CINATRA_RUNTIME_MODE;

  beforeAll(async () => {
    client = new Client({ connectionString: dbUrl });
    await client.connect();
    schema = `cinatra_fresh_${randomUUID().replace(/-/g, "").slice(0, 12)}`;
    await client.query(`CREATE SCHEMA "${schema}"`);
    await applyStoreDdl(client, schema);
    // The canonical store reads SUPABASE_SCHEMA at module load; the seeder
    // imports it lazily at call time, so setting the env here (before the
    // first call) pins all canonical writes to the per-test schema.
    process.env.SUPABASE_SCHEMA = schema;
    // prod semantics: required-in-prod anchors must seed LOCKED
    process.env.CINATRA_RUNTIME_MODE = "production";

    // Pre-existing OPTIONAL row whose package left the bundle (post-shrink
    // image): the records-driven seeder must never consult, touch, or
    // resurrect it.
    await client.query(
      // version NOT NULL since cinatra#1040 S1; version-less local source
      // floors to '0.0.0'.
      `INSERT INTO "${schema}".installed_extension
       (id, package_name, owner_level, owner_id, organization_id, kind, status, source, required_in_prod, manifest_hash, version)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8::jsonb,$9,$10,'0.0.0')`,
      [
        "iext_optional_blog",
        "@cinatra-ai/blog-connector",
        "platform",
        "__platform__",
        null,
        "connector",
        "active",
        ANCHOR_SOURCE("@cinatra-ai/blog-connector"),
        false,
        "mh_blog_1",
      ],
    );
  });

  afterAll(async () => {
    if (prevSchemaEnv === undefined) delete process.env.SUPABASE_SCHEMA;
    else process.env.SUPABASE_SCHEMA = prevSchemaEnv;
    if (prevModeEnv === undefined) delete process.env.CINATRA_RUNTIME_MODE;
    else process.env.CINATRA_RUNTIME_MODE = prevModeEnv;
    if (schema) await client.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
    await client.end();
  });

  it("anchors exactly the declared required set, locked; the stale optional row is untouched", async () => {
    const blogBefore = (
      await client.query(`SELECT * FROM "${schema}".installed_extension WHERE id = 'iext_optional_blog'`)
    ).rows[0];

    // the REAL seeder over the image-shaped (mocked) generated records
    const { ensureStaticBundleLifecycleAnchors } = await import("@/lib/static-bundle-lifecycle");
    const result = await ensureStaticBundleLifecycleAnchors();
    expect(result.failed).toEqual([]);
    expect(result.seededLive.sort()).toEqual([...requiredNames].sort());

    const res = await client.query(
      `SELECT package_name, status, required_in_prod, source FROM "${schema}".installed_extension`,
    );
    const requiredRows = res.rows.filter((r) => r.required_in_prod === true);
    expect(requiredRows.map((r) => r.package_name).sort()).toEqual([...requiredNames].sort());
    for (const r of requiredRows) {
      // prod coercion: required-in-prod can never start unlocked
      expect({ pkg: r.package_name, status: r.status }).toEqual({ pkg: r.package_name, status: "locked" });
      // cinatra#792: the seeder writes the TYPED bundled discriminant — the
      // stringly `static-bundle:<name>` path encoding is retired.
      const src = r.source as { type?: string; packageName?: string; path?: string };
      expect(src.type).toBe("bundled");
      expect(src.packageName).toBe(r.package_name);
      expect(src.path).toBeUndefined();
    }
    // nothing beyond the declared set + the pre-existing optional row
    expect(res.rows).toHaveLength(requiredNames.length + 1);

    // the optional row was never consulted (records-driven seeder)
    const blogAfter = (
      await client.query(`SELECT * FROM "${schema}".installed_extension WHERE id = 'iext_optional_blog'`)
    ).rows[0];
    expect(blogAfter).toEqual(blogBefore);
  });
});
