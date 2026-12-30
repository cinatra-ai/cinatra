// The start's refresh of built-in install records against a real database: the image's version
// is written with the source, and the dependencies an install record holds stay as they are. Runs in the install-semantics tier (pnpm test:install-semantics);
// self-skips without a database.
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { Client } from "pg";

import { connect, createTestSchema, dropSchema } from "./integration/_fixture";

const image = vi.hoisted(() => ({
  records: [] as Record<string, unknown>[],
  /** The records the start tried to write a source to. */
  writes: [] as string[],
  /** The records the start tried to move a version column of. */
  follows: [] as string[],
  /** Runs once, right after the start has read the records of this package. */
  afterRead: null as null | { packageName: string; run: () => Promise<unknown> },
}));

vi.mock("@/lib/generated/extensions.server", () => ({
  STATIC_EXTENSION_RECORDS: image.records,
  GENERATED_EXTENSION_SERVER_ENTRIES: {},
  GENERATED_CONNECTOR_CONNECTION_DECLARATIONS: {},
}));
vi.mock("@/lib/bundled-digests", () => ({ readRecordedBundledDigests: () => new Map() }));
vi.mock("@cinatra-ai/extensions/lifecycle-primitive", async (importOriginal) => {
  const real = await importOriginal<typeof import("@cinatra-ai/extensions/lifecycle-primitive")>();
  return {
    ...real,
    followSourceVersion: (...args: Parameters<typeof real.followSourceVersion>) => {
      image.follows.push(args[0]);
      return real.followSourceVersion(...args);
    },
    sourceSwitchExtension: (...args: Parameters<typeof real.sourceSwitchExtension>) => {
      image.writes.push(args[0]);
      return real.sourceSwitchExtension(...args);
    },
  };
});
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
      // The database promises no order, so the start reads the adverse one: the default record last.
      return [...rows].sort((a, b) => Number(a.isDefault) - Number(b.isDefault));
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
/** What a record declared before this image, so that its loss would show. */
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
    image.afterRead = null;
    image.writes.length = 0;
    image.follows.length = 0;
  });

  afterAll(async () => {
    if (prevSchemaEnv === undefined) delete process.env.SUPABASE_SCHEMA;
    else process.env.SUPABASE_SCHEMA = prevSchemaEnv;
    if (schema) await dropSchema(client, schema);
    await client.end();
  });

  type Level = "platform" | "workspace" | "organization" | "team" | "user";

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
      /** The owner level; without it, organization for an organization record, else platform. */
      level: Level;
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
      ownerLevel: over.level ?? (over.organizationId ? "organization" : "platform"),
      ownerId: over.level === "team" || over.level === "user" ? over.level + "-1" : (over.organizationId ?? null),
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
  /** The line for a record left as it is, not the line of a failed write. */
  const SIBLING = "the package has another record without an organization";

  /** The start's lines that name this record. */
  async function said(id: string) {
    const logged = vi.spyOn(console, "error").mockImplementation(() => {});
    const result = await start();
    const lines = logged.mock.calls.map((call) => String(call[0])).filter((line) => line.includes(id));
    logged.mockRestore();
    return { result, lines };
  }

  it("moves a row version that is behind its own source, and a second start writes nothing", async () => {
    const id = await installed("@edge-test/stale-version", { version: "1.0.0", sourceVersion: "2.0.0" });
    image.records.push(inImage("@edge-test/stale-version", [needs("@edge-test/new")]));
    await start();
    expect(await row(id)).toEqual(["2.0.0", OLD]);
    expect([image.writes, image.follows]).toEqual([[], [id]]);
    image.follows.length = 0;
    const second = await said(id);
    expect([second.lines, second.result.refreshFailed]).toEqual([[], []]);
    expect([image.writes, image.follows]).toEqual([[], []]);
  });

  it("adopts a platform row and gives it the image's version, not its dependencies", async () => {
    const id = await installed("@edge-test/adopted", { fromRegistry: true });
    image.records.push(inImage("@edge-test/adopted"));
    await start();
    expect(await row(id)).toEqual(["2.0.0", OLD]);
    expect((await sourceOf(id)).type).toBe("bundled");
  });

  it("gives an adopted archived record the version its new source names", async () => {
    const id = await installed("@edge-test/retired", { fromRegistry: true, status: "archived" });
    image.records.push(inImage("@edge-test/retired"));
    await start();
    expect((await sourceOf(id)).version).toBe("2.0.0");
    expect(await row(id)).toEqual(["2.0.0", OLD]);
  });

  it("writes nothing for an image record without a version", async () => {
    const id = await installed("@edge-test/no-version", { version: "1.5.0", sourceVersion: "0.0.0" });
    image.records.push({ ...inImage("@edge-test/no-version"), version: null });
    await start();
    expect([image.writes, image.follows]).toEqual([[], []]);
    expect(await row(id)).toEqual(["1.5.0", OLD]);
  });

  it.each(["2.0.0", "3.0.0"])("leaves the column beside another platform record of version %s, and says so at each start that would move it", async (version) => {
    const name = "@edge-test/beside-" + version[0];
    const anchor = await installed(name, { id: "iext_anchor_" + version[0] });
    const sibling = await installed(name, { id: "iext_beside_" + version[0], version, fromRegistry: true, isDefault: false });
    image.records.push(inImage(name));
    for (const run of [1, 2]) {
      const { result, lines } = await said(anchor);
      expect([run, result.refreshFailed]).toEqual([run, []]);
      expect(lines).toEqual([expect.stringContaining(SIBLING)]);
    }
    expect((await sourceOf(anchor)).version).toBe("2.0.0");
    expect(await row(anchor)).toEqual(["1.0.0", OLD]);
    expect(await row(sibling)).toEqual([version, OLD]);
  });

  // Which records can stand beside a built-in one, and what each does to its column.
  // A built-in record is at the platform or the workspace level.
  //
  //   built-in    beside it                    column
  //   platform    platform                     stays
  //   platform    workspace                    stays
  //   platform    organization, team, user     moves
  //   workspace   platform                     stays
  //   workspace   workspace                    stays
  //   workspace   organization, team, user     moves
  it.each<[Level, Level, "stays" | "moves"]>([
    ["platform", "platform", "stays"],
    ["platform", "workspace", "stays"],
    ["platform", "organization", "moves"],
    ["platform", "team", "moves"],
    ["platform", "user", "moves"],
    ["workspace", "platform", "stays"],
    ["workspace", "workspace", "stays"],
    ["workspace", "organization", "moves"],
    ["workspace", "team", "moves"],
    ["workspace", "user", "moves"],
  ])("a %s built-in record beside a %s record: the column %s", async (level, other, column) => {
    const tag = level + "-" + other;
    const name = "@edge-test/pair-" + tag;
    const anchor = await installed(name, { id: "iext_pair_" + tag, level });
    const sibling = await installed(name, {
      id: "iext_pair_other_" + tag,
      level: other,
      organizationId: other === "platform" || other === "workspace" ? undefined : "org-1",
      version: "3.0.0",
      fromRegistry: true,
      // One default record per owner: the second record of the same owner is not it.
      isDefault: level !== other,
    });
    image.records.push(inImage(name));
    const { result, lines } = await said(anchor);
    expect(result.refreshFailed).toEqual([]);
    expect((await sourceOf(anchor)).version).toBe("2.0.0");
    expect(await row(anchor)).toEqual([column === "stays" ? "1.0.0" : "2.0.0", OLD]);
    expect(lines.filter((line) => line.includes(SIBLING))).toHaveLength(column === "stays" ? 1 : 0);
    expect(await row(sibling)).toEqual(["3.0.0", OLD]);
  });

  // A record of the image that is seeded in the same start binds its dependency while the
  // records stand as they did: the built-in record, not a workspace record with an earlier id.
  it("leaves a newly seeded dependent bound to the built-in record beside a workspace record", async () => {
    const name = "@edge-test/picked";
    const workspace = await installed(name, { id: "iext_a_picked", level: "workspace", version: "3.0.0", fromRegistry: true });
    const builtIn = await installed(name, { id: "iext_z_picked" });
    const dependent = "@edge-test/picks";
    image.records.push(inImage(name), inImage(dependent, [needs(name, "^1.0.0")]));
    const result = await start();
    expect([result.failed, result.refreshFailed]).toEqual([[], []]);
    const { readInstalledExtensionsByPackageName } = await import("@cinatra-ai/extensions/canonical-store");
    const [seeded] = await readInstalledExtensionsByPackageName(dependent);
    expect(seeded.dependencyEdges!.map((edge) => edge.resolvedInstallId)).toEqual([builtIn]);
    expect([await row(builtIn), await row(workspace)]).toEqual([["1.0.0", OLD], ["3.0.0", OLD]]);
  });

  it("keeps the new source when another record appears after the read", async () => {
    const anchor = await installed("@edge-test/late-sibling", { id: "iext_late_anchor" });
    image.records.push(inImage("@edge-test/late-sibling"));
    image.afterRead = {
      packageName: "@edge-test/late-sibling",
      run: () =>
        installed("@edge-test/late-sibling", { id: "iext_late_sibling", version: "2.0.0", fromRegistry: true, isDefault: false }),
    };
    const { result, lines } = await said(anchor);
    expect(result.refreshFailed).toEqual([]);
    expect(lines).toEqual([expect.stringContaining(SIBLING)]);
    expect((await sourceOf(anchor)).version).toBe("2.0.0");
    expect(await row(anchor)).toEqual(["1.0.0", OLD]);
  });

  /** Waits until this many stand in line for the lock of the package. */
  const waiting = (name: string, count: number) =>
      vi.waitFor(async () => {
        // The waits for this package's lock in this database only.
        const found = await client.query(
          "SELECT count(*)::int AS n FROM pg_locks WHERE locktype = 'advisory' AND NOT granted AND objsubid = 2 " +
            "AND database = (SELECT oid FROM pg_database WHERE datname = current_database()) " +
            "AND classid = hashtext('cinatra-installed-extension')::oid AND objid = hashtext($1)::oid",
          [name],
        );
        expect(found.rows[0].n).toBe(count);
      }, { timeout: 10_000, interval: 20 });

  it("waits for a record that is being moved to the workspace before it moves the version", async () => {
    const name = "@edge-test/being-moved";
    const anchor = await installed(name, { id: "iext_move_anchor", version: "1.0.0", sourceVersion: "2.0.0" });
    const sibling = await installed(name, { id: "iext_move_sibling", version: "3.0.0", organizationId: "org-1", fromRegistry: true, isDefault: false });
    const { _internalFollowSourceVersion } = await import("@cinatra-ai/extensions/canonical-store");
    const { reanchorInstallRow } = await import("@cinatra-ai/extensions/lifecycle-primitive");
    await client.query("BEGIN");
    let move: Promise<unknown> | undefined;
    let follow: Promise<unknown> | undefined;
    try {
      await client.query("SELECT pg_advisory_xact_lock(hashtext('cinatra-installed-extension'), hashtext($1))", [name]);
      move = reanchorInstallRow({
        rowId: sibling,
        resourceKind: "skill",
        destination: { ownerLevel: "workspace", ownerId: null, organizationId: null },
        policy: {},
      });
      await waiting(name, 1);
      // A move that waits for the package lock holds no row of the package yet.
      await client.query(`SELECT 1 FROM "${schema}".installed_extension WHERE id = $1 FOR UPDATE NOWAIT`, [sibling]);
      follow = _internalFollowSourceVersion(anchor, "2.0.0");
      await waiting(name, 2);
    } finally {
      await client.query("COMMIT");
    }
    await move;
    expect(await follow).toBeNull();
    expect(await row(anchor)).toEqual(["1.0.0", OLD]);
  });

  it("leaves the column beside an archived record without an organization, and at a version the source does not name", async () => {
    const { _internalFollowSourceVersion } = await import("@cinatra-ai/extensions/canonical-store");
    const name = "@edge-test/beside-archived";
    const anchor = await installed(name, { id: "iext_arch_anchor", version: "1.0.0", sourceVersion: "2.0.0" });
    await installed(name, { id: "iext_arch_sibling", version: "3.0.0", level: "workspace", status: "archived", fromRegistry: true, isDefault: false });
    expect(await _internalFollowSourceVersion(anchor, "2.0.0")).toBeNull();
    const alone = await installed("@edge-test/other-version", { id: "iext_alone", version: "1.0.0", sourceVersion: "2.0.0" });
    expect(await _internalFollowSourceVersion(alone, "3.0.0")).toBeNull();
    expect([await row(anchor), await row(alone)]).toEqual([["1.0.0", OLD], ["1.0.0", OLD]]);
  });

  it("waits for a record that is being created before it moves the version", async () => {
    const name = "@edge-test/being-created";
    const anchor = await installed(name, { id: "iext_wait_anchor", version: "1.0.0", sourceVersion: "2.0.0" });
    const { _internalFollowSourceVersion } = await import("@cinatra-ai/extensions/canonical-store");
    // The lock of the package, held here so that the creation and then the move stand in line.
    await client.query("BEGIN");
    let created: Promise<string> | undefined;
    let moved: Promise<unknown> | undefined;
    try {
      await client.query("SELECT pg_advisory_xact_lock(hashtext('cinatra-installed-extension'), hashtext($1))", [name]);
      created = installed(name, { id: "iext_wait_sibling", version: "3.0.0", fromRegistry: true, isDefault: false });
      await waiting(name, 1);
      moved = _internalFollowSourceVersion(anchor, "2.0.0");
      await waiting(name, 2);
    } finally {
      await client.query("COMMIT");
    }
    await created;
    expect(await moved).toBeNull();
    expect(await row(anchor)).toEqual(["1.0.0", OLD]);
  });

  // Which record the start takes over is unchanged: the platform record it reads first. A newly
  // seeded dependent binds it, also where its range is for the version of the image.
  it("takes over the platform record read first, and the closure check at boot passes as before", async () => {
    const name = "@edge-test/two-platform";
    const first = await installed(name, { id: "iext_b_two", version: "0.0.0", fromRegistry: true, isDefault: false });
    const byDefault = await installed(name, { id: "iext_a_two", fromRegistry: true });
    const dependent = "@edge-test/needs-two";
    image.records.push(inImage(name), inImage(dependent, [needs(name, "^2.0.0")]));
    expect((await start()).failed).toEqual([]);
    expect([(await sourceOf(first)).type, (await sourceOf(byDefault)).type]).toEqual(["bundled", "verdaccio"]);
    expect(await row(first)).toEqual(["0.0.0", OLD]);
    const { readInstalledExtensionsByPackageNames } = await import("@cinatra-ai/extensions/canonical-store");
    const { buildClosureBootReport } = await import("@/lib/extension-closure-boot-gate");
    const rows = await readInstalledExtensionsByPackageNames([name, dependent]);
    const { edgesOf } = await import("@cinatra-ai/extensions/dependency-closure");
    const held = rows.get(dependent)!;
    expect(held).toHaveLength(1);
    expect(edgesOf(held[0]!)).toEqual([expect.objectContaining({ packageName: name, requirement: "required", resolvedInstallId: first })]);
    expect((await buildClosureBootReport([...rows.values()].flat())).brokenClosures).toEqual([]);
  });

  it("leaves the column of a record of an organization", async () => {
    const { _internalFollowSourceVersion } = await import("@cinatra-ai/extensions/canonical-store");
    // As a record stands that was moved into an organization after the start had read it.
    const moved = await installed("@edge-test/in-organization", { id: "iext_in_org", sourceVersion: "2.0.0", organizationId: "org-1" });
    expect(await _internalFollowSourceVersion(moved, "2.0.0")).toBeNull();
    expect(await row(moved)).toEqual(["1.0.0", OLD]);
  });

});
