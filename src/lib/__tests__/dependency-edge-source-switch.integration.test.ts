// A source switch against a real database: the source and the declared edges land in one
// transaction. Runs in the install-semantics tier (pnpm test:install-semantics);
// self-skips without a database.
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Client } from "pg";

import { connect, createTestSchema, dropSchema } from "./integration/_fixture";

const suite = process.env.SUPABASE_DB_URL ? describe : describe.skip;

suite("a source switch with its dependency edges", () => {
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

  afterAll(async () => {
    if (prevSchemaEnv === undefined) delete process.env.SUPABASE_SCHEMA;
    else process.env.SUPABASE_SCHEMA = prevSchemaEnv;
    if (schema) await dropSchema(client, schema);
    await client.end();
  });

  const VSRC = (pkg: string, version: string) => ({
    type: "verdaccio" as const,
    registryUrl: "http://localhost:4873",
    packageName: pkg,
    version,
    integrity: "sha512-source-switch-test",
  });

  const actor = { actor: { source: "cli" as const }, reason: "source switch integration test" };

  it("a source switch writes the source and the edges together, or neither", async () => {
    const { installExtensionManifest, sourceSwitchExtension } = await import(
      "@cinatra-ai/extensions/lifecycle-primitive"
    );
    const { readInstalledExtensionById } = await import("@cinatra-ai/extensions/canonical-store");
    const edge = (packageName: string) => ({
      packageName,
      edgeType: "runtime" as const,
      versionConstraint: { kind: "semver-range" as const, range: "*" },
      requirement: "optional" as const,
    });
    await installExtensionManifest(
      {
        id: "iext_t_switch",
        packageName: "@edge-test/switch",
        ownerLevel: "platform",
        ownerId: null,
        organizationId: null,
        kind: "skill",
        source: VSRC("@edge-test/switch", "1.0.0"),
        requiredInProd: false,
        dependencies: [edge("@edge-test/old")],
        manifestHash: null,
      },
      actor,
    );
    const state = async () => {
      const row = await readInstalledExtensionById("iext_t_switch");
      return [(row?.source as { version?: string }).version, row?.dependencies.map((d) => d.packageName)];
    };
    const next = (version: string, dependency: string) =>
      sourceSwitchExtension("iext_t_switch", VSRC("@edge-test/switch", version), {
        ...actor,
        dependencies: [edge(dependency)],
      });

    // The store refuses one edge, so that the edge write fails after the source write.
    const at = '"' + schema + '"';
    await client.query(
      "CREATE FUNCTION " + at + ".refuse_edge() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN " +
        "IF NEW.declared_package_name = '@edge-test/refused' THEN RAISE EXCEPTION 'edge refused'; END IF; " +
        "RETURN NEW; END $$",
    );
    await client.query(
      "CREATE TRIGGER refuse_edge BEFORE INSERT ON " + at + ".extension_dependency_edge " +
        "FOR EACH ROW EXECUTE FUNCTION " + at + ".refuse_edge()",
    );
    await expect(next("2.0.0", "@edge-test/refused")).rejects.toThrow();
    expect(await state()).toEqual(["1.0.0", ["@edge-test/old"]]);
    await next("2.0.0", "@edge-test/new");
    expect(await state()).toEqual(["2.0.0", ["@edge-test/new"]]);

    // Archived after the caller read it: a write for a live row is refused whole, and a
    // switch that states no edges moves the source and keeps the retired ones.
    await client.query("UPDATE " + at + ".installed_extension SET status = 'archived' WHERE id = 'iext_t_switch'");
    await expect(
      sourceSwitchExtension("iext_t_switch", VSRC("@edge-test/switch", "3.0.0"), {
        ...actor,
        dependencies: [edge("@edge-test/late")],
        liveOnly: true,
      }),
    ).rejects.toThrow("not live");
    expect(await state()).toEqual(["2.0.0", ["@edge-test/new"]]);
    await sourceSwitchExtension("iext_t_switch", VSRC("@edge-test/switch", "3.0.0"), actor);
    expect(await state()).toEqual(["3.0.0", ["@edge-test/new"]]);
  });
});
