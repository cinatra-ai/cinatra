// The start's refresh of built-in install records against a real database: the image's version
// is always written, and its dependencies one record at a time, each judged by the closure gate's
// own function on real rows. Runs in the install-semantics tier (pnpm test:install-semantics);
// self-skips without a database.
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { Client } from "pg";

import { connect, createTestSchema, dropSchema } from "./integration/_fixture";

const image = vi.hoisted(() => ({
  records: [] as Record<string, unknown>[],
  requiredInProd: new Set<string>(),
  /** Runs once, right after the start has read the records of this package. */
  afterRead: null as null | { packageName: string; run: () => Promise<unknown> },
}));

vi.mock("@/lib/generated/extensions.server", () => ({
  STATIC_EXTENSION_RECORDS: image.records,
  GENERATED_EXTENSION_SERVER_ENTRIES: {},
  GENERATED_CONNECTOR_CONNECTION_DECLARATIONS: {},
}));
vi.mock("@/lib/bundled-digests", () => ({ readRecordedBundledDigests: () => new Map() }));
vi.mock("@cinatra-ai/extensions/required-in-prod", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  isPackageRequiredInProd: (name: string) => image.requiredInProd.has(name),
}));
vi.mock("@cinatra-ai/extensions/canonical-store", async (importOriginal) => {
  const store = await importOriginal<typeof import("@cinatra-ai/extensions/canonical-store")>();
  return {
    ...store,
    readInstalledExtensionsByPackageName: async (packageName: string) => {
      const rows = await store.readInstalledExtensionsByPackageName(packageName);
      if (image.afterRead?.packageName === packageName) {
        const { run } = image.afterRead;
        image.afterRead = null;
        await run();
      }
      return rows;
    },
  };
});

const actor = { actor: { source: "cli" as const }, reason: "built-in records integration test" };

const suite = process.env.SUPABASE_DB_URL ? describe : describe.skip;

const needs = (packageName: string, range = "*", requirement: "required" | "optional" = "required") => ({
  packageName,
  kind: "skill" as const,
  edgeType: "runtime" as const,
  versionConstraint: { kind: "semver-range" as const, range },
  requirement,
});
/** What a record declared before this image: an optional edge, so its loss would show. */
const before = [needs("@edge-test/before", "*", "optional")];

const inImage = (packageName: string, dependencies: unknown[] = [], version = "2.0.0") => ({
  packageName,
  kind: "skill",
  version,
  serverEntry: "./register",
  requestedHostPorts: [],
  sdkAbiRange: null,
  dependencies,
});

suite("built-in install records at start", () => {
  let client: Client;
  let schema = "";
  let prevSchemaEnv: string | undefined;

  beforeAll(async () => {
    client = await connect();
    schema = await createTestSchema(client);
    // The canonical store reads SUPABASE_SCHEMA at module load; every store import
    // below is dynamic, after this assignment.
    prevSchemaEnv = process.env.SUPABASE_SCHEMA;
    process.env.SUPABASE_SCHEMA = schema;
  });

  beforeEach(() => {
    image.records.length = 0;
    image.requiredInProd.clear();
    image.afterRead = null;
  });

  afterAll(async () => {
    if (prevSchemaEnv === undefined) delete process.env.SUPABASE_SCHEMA;
    else process.env.SUPABASE_SCHEMA = prevSchemaEnv;
    if (schema) await dropSchema(client, schema);
    await client.end();
  });

  /** A record as an earlier start or an install left it. */
  async function installed(
    packageName: string,
    over: Partial<{
      id: string;
      version: string;
      sourceVersion: string;
      dependencies: ReturnType<typeof needs>[];
      status: "active" | "archived";
      organizationId: string;
      isDefault: boolean;
      fromRegistry: boolean;
    }> = {},
  ): Promise<string> {
    const { installExtensionManifest } = await import("@cinatra-ai/extensions/lifecycle-primitive");
    const { staticBundleAnchorSource } = await import("@cinatra-ai/extensions/static-bundle-anchor");
    const version = over.version ?? "1.0.0";
    const sourceVersion = over.sourceVersion ?? version;
    const id = over.id ?? `iext_${packageName.split("/")[1]}`;
    await installExtensionManifest({
      id,
      packageName,
      kind: "skill",
      ownerLevel: over.organizationId ? "organization" : "platform",
      ownerId: over.organizationId ?? null,
      organizationId: over.organizationId ?? null,
      version,
      isDefault: over.isDefault ?? true,
      requiredInProd: false,
      manifestHash: null,
      dependencies: over.dependencies ?? before,
      source: over.fromRegistry
        ? { type: "verdaccio", registryUrl: "http://localhost:4873", packageName, version: sourceVersion, integrity: "sha512-x" }
        : staticBundleAnchorSource(packageName, sourceVersion),
    }, actor);
    if (over.status === "archived") await archive(id);
    return id;
  }

  async function archive(id: string) {
    const { transitionExtensionLifecycle } = await import("@cinatra-ai/extensions/lifecycle-primitive");
    await transitionExtensionLifecycle(id, "archive", actor);
  }

  /** The version, and the packages the edges name, as the row has them now. */
  async function row(id: string) {
    const { readInstalledExtensionById } = await import("@cinatra-ai/extensions/canonical-store");
    const found = (await readInstalledExtensionById(id))!;
    return [found.version, found.dependencies.map((d) => d.packageName)];
  }

  async function sourceOf(id: string) {
    const { readInstalledExtensionById } = await import("@cinatra-ai/extensions/canonical-store");
    return (await readInstalledExtensionById(id))!.source as { type: string; version: string };
  }

  async function start() {
    const { ensureStaticBundleLifecycleAnchors } = await import("@/lib/static-bundle-lifecycle");
    return ensureStaticBundleLifecycleAnchors();
  }

  const OLD = ["@edge-test/before"];

  it("moves a row version that is behind its own source", async () => {
    const id = await installed("@edge-test/stale-version", { version: "1.0.0", sourceVersion: "2.0.0" });
    image.records.push(inImage("@edge-test/stale-version", before));
    await start();
    expect(await row(id)).toEqual(["2.0.0", OLD]);
  });

  it("writes the dependencies when another installed version than the default one satisfies them", async () => {
    await installed("@edge-test/twice", { id: "iext_twice_1", version: "1.0.0", fromRegistry: true, dependencies: [] });
    await installed("@edge-test/twice", {
      id: "iext_twice_2",
      version: "2.0.0",
      fromRegistry: true,
      isDefault: false,
      dependencies: [],
    });
    const id = await installed("@edge-test/wants-two");
    image.records.push(inImage("@edge-test/wants-two", [needs("@edge-test/twice", "^2.0.0")]));
    const result = await start();
    expect(await row(id)).toEqual(["2.0.0", ["@edge-test/twice"]]);
    expect(result.refreshFailed).toEqual([]);
  });

  it("seeds a dependency of which only an organization holds a copy, and then writes the edge to it", async () => {
    await installed("@edge-test/org-held", { id: "iext_org_copy", organizationId: "org-1", fromRegistry: true, dependencies: [] });
    const id = await installed("@edge-test/wants-org-held");
    image.records.push(
      inImage("@edge-test/wants-org-held", [needs("@edge-test/org-held")]),
      inImage("@edge-test/org-held"),
    );
    const result = await start();
    expect(result.seededLive).toEqual(["@edge-test/org-held"]);
    expect(await row(id)).toEqual(["2.0.0", ["@edge-test/org-held"]]);
  });

  it("keeps the edges of a record whose new dependency could not be seeded", async () => {
    await client.query(
      `CREATE FUNCTION "${schema}".refuse_seed() RETURNS trigger LANGUAGE plpgsql AS $f$` +
        `BEGIN IF NEW.package_name = '@edge-test/unseedable' THEN RAISE EXCEPTION 'refused'; END IF; RETURN NEW; END $f$`,
    );
    await client.query(
      `CREATE TRIGGER refuse_seed BEFORE INSERT ON "${schema}".installed_extension ` +
        `FOR EACH ROW EXECUTE FUNCTION "${schema}".refuse_seed()`,
    );
    const id = await installed("@edge-test/wants-unseedable");
    image.records.push(
      inImage("@edge-test/wants-unseedable", [needs("@edge-test/unseedable")]),
      inImage("@edge-test/unseedable"),
    );
    const result = await start();
    expect(result.failed).toEqual(["@edge-test/unseedable"]);
    expect(result.refreshFailed).toEqual(["@edge-test/wants-unseedable"]);
    expect(await row(id)).toEqual(["2.0.0", OLD]);
  });

  it("keeps the edges of a record whose new dependency is archived", async () => {
    await installed("@edge-test/retired", { status: "archived", dependencies: [] });
    const id = await installed("@edge-test/wants-retired");
    image.records.push(inImage("@edge-test/wants-retired", [needs("@edge-test/retired")]));
    const result = await start();
    expect(result.refreshFailed).toEqual(["@edge-test/wants-retired"]);
    expect(await row(id)).toEqual(["2.0.0", OLD]);
  });

  it("writes them for a package required in production, which the closure gate then reports", async () => {
    await installed("@edge-test/retired-too", { status: "archived", dependencies: [] });
    const id = await installed("@edge-test/required");
    image.requiredInProd.add("@edge-test/required");
    image.records.push(inImage("@edge-test/required", [needs("@edge-test/retired-too")]));
    await start();
    expect(await row(id)).toEqual(["2.0.0", ["@edge-test/retired-too"]]);
    const { listInstalledExtensions } = await import("@cinatra-ai/extensions/canonical-store");
    const { buildClosureBootReport } = await import("@/lib/extension-closure-boot-gate");
    const report = await buildClosureBootReport(await listInstalledExtensions());
    expect(report.brokenClosures.map((b) => b.packageName)).toContain("@edge-test/required");
  });

  it("tries a rolled back record again after the record it needed", async () => {
    const first = await installed("@edge-test/first");
    const later = await installed("@edge-test/later", { dependencies: [needs("@edge-test/gone")] });
    image.records.push(inImage("@edge-test/first", [needs("@edge-test/later")]), inImage("@edge-test/later"));
    const result = await start();
    expect(result.refreshFailed).toEqual([]);
    expect(await row(first)).toEqual(["2.0.0", ["@edge-test/later"]]);
    expect(await row(later)).toEqual(["2.0.0", []]);
  });

  it("adopts a platform row and gives it the image's version and dependencies", async () => {
    const id = await installed("@edge-test/adopted", { fromRegistry: true });
    image.records.push(inImage("@edge-test/adopted", []));
    await start();
    expect(await row(id)).toEqual(["2.0.0", []]);
  });

  it("writes nothing to a record that is archived between the read and the write", async () => {
    await installed("@edge-test/present", { dependencies: [] });
    const id = await installed("@edge-test/leaving", { version: "2.0.0" });
    image.records.push(inImage("@edge-test/leaving", [needs("@edge-test/present")]));
    image.afterRead = { packageName: "@edge-test/leaving", run: () => archive(id) };
    const result = await start();
    expect(result.refreshFailed).toEqual(["@edge-test/leaving"]);
    expect(await row(id)).toEqual(["2.0.0", OLD]);
  });

  it("moves source and dependencies when a second record already holds the image's version", async () => {
    await installed("@edge-test/present-too", { dependencies: [] });
    const anchor = await installed("@edge-test/two-records", { id: "iext_two_anchor" });
    const sibling = await installed("@edge-test/two-records", {
      id: "iext_two_sibling",
      version: "2.0.0",
      fromRegistry: true,
      isDefault: false,
    });
    image.records.push(inImage("@edge-test/two-records", [needs("@edge-test/present-too")]));
    const logged = vi.spyOn(console, "error").mockImplementation(() => {});
    const result = await start();
    const lines = logged.mock.calls.map((call) => String(call[0])).join(" ");
    logged.mockRestore();
    expect(result.refreshFailed).toEqual([]);
    expect((await sourceOf(anchor)).version).toBe("2.0.0");
    // The version column stays: the identity is unique with its version.
    expect(await row(anchor)).toEqual(["1.0.0", ["@edge-test/present-too"]]);
    expect(await row(sibling)).toEqual(["2.0.0", OLD]);
    expect(lines).toContain("@edge-test/two-records");
    expect(lines).toContain(anchor);
    expect(lines).toContain(sibling);
    // The held record is as the image wants it: the next start writes nothing to it.
    expect((await start()).refreshed).toEqual([]);
  });

  it.each([
    // [package, the default record's status, the other record's status, which one is taken over]
    ["@edge-test/both-live", "active", "active", "default"],
    ["@edge-test/sibling-archived", "active", "archived", "default"],
    ["@edge-test/default-archived", "archived", "active", "other"],
    ["@edge-test/none-live", "archived", "archived", "default"],
  ] as const)("adopts the live default record, else a live one, else the default: %s", async (name, ofDefault, ofOther, taken) => {
    const short = name.split("/")[1];
    // The record that is not the default has the image's version and is read first.
    const other = await installed(name, {
      id: "iext_o_" + short,
      version: "2.0.0",
      fromRegistry: true,
      isDefault: false,
      status: ofOther,
    });
    const byDefault = await installed(name, { id: "iext_d_" + short, fromRegistry: true, status: ofDefault });
    image.records.push(inImage(name));
    const result = await start();
    expect(result.failed).toEqual([]);
    expect((await sourceOf(taken === "default" ? byDefault : other)).type).toBe("bundled");
    expect((await sourceOf(taken === "default" ? other : byDefault)).type).toBe("verdaccio");
  });

  it("writes no new source to a record archived after the start read it", async () => {
    const id = await installed("@edge-test/leaving-early");
    image.records.push(inImage("@edge-test/leaving-early", before));
    image.afterRead = { packageName: "@edge-test/leaving-early", run: () => archive(id) };
    const result = await start();
    expect(result.refreshFailed).toEqual(["@edge-test/leaving-early"]);
    expect((await sourceOf(id)).version).toBe("1.0.0");
    expect(await row(id)).toEqual(["1.0.0", OLD]);
  });

  it("writes no new source to a record archived while the update statement waits for it", async () => {
    const id = await installed("@edge-test/leaving-late");
    image.records.push(inImage("@edge-test/leaving-late", before));
    // Another session holds the row's lock. An archive queues on it first and the start's
    // write behind the archive, while every read of the start still sees the row live.
    const other = await connect();
    await other.query("BEGIN");
    await other.query("SELECT 1 FROM " + schema + ".installed_extension WHERE id = $1 FOR UPDATE", [id]);
    const waiterOn = async (holder: number) => {
      let waiter = 0;
      await vi.waitFor(
        async () => {
          const waiting = await client.query(
            "SELECT pid FROM pg_stat_activity WHERE $1::int = ANY(pg_blocking_pids(pid))",
            [holder],
          );
          expect(waiting.rowCount).toBeGreaterThan(0);
          waiter = waiting.rows[0].pid;
        },
        { timeout: 30_000, interval: 50 },
      );
      return waiter;
    };
    const holder = (await other.query("SELECT pg_backend_pid() AS pid")).rows[0].pid;
    const archiving = archive(id);
    const archiver = await waiterOn(holder);
    const run = start();
    await waiterOn(archiver);
    await other.query("COMMIT");
    await other.end();
    await archiving;
    expect((await run).refreshFailed).toEqual(["@edge-test/leaving-late"]);
    expect((await sourceOf(id)).version).toBe("1.0.0");
    expect(await row(id)).toEqual(["1.0.0", OLD]);
  });
});
