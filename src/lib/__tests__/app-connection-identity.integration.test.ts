import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { Client } from "pg";
import type { ActorContext } from "@/lib/authz";
import { isPlaceholderDbUrl } from "@/lib/test-support/placeholder-db-url";

const url = process.env.SUPABASE_DB_URL ?? "";
const hasDb = !!url && !isPlaceholderDbUrl(url);
const dedicated = process.env.CINATRA_EXTENSION_TABLES_REALDB === "1";
if (!hasDb && dedicated) {
  throw new Error("The #3031 connection identity tests require a live SUPABASE_DB_URL.");
}

describe.skipIf(!hasDb)("app connection identity", () => {
  // Only reset the scratch schema owned by this serial tier.
  const schema = (dedicated && process.env.SUPABASE_SCHEMA) || "cinatra_x3031";
  const quotedSchema = '"' + schema.replaceAll('"', '""') + '"';
  let client: Client;

  beforeAll(async () => {
    vi.stubEnv("SUPABASE_SCHEMA", schema);
    await import("./app-connection-fixture");
    client = new Client({ connectionString: url });
    await client.connect();
    await client.query(`DROP SCHEMA IF EXISTS ${quotedSchema} CASCADE`);
    await client.query(`CREATE SCHEMA ${quotedSchema}`);
    const { buildCreateStoreSchemaQueries } = await import("@/lib/drizzle-store");
    const { replayStoreSchema } = await import("@/lib/test-support/store-schema-replay");
    await replayStoreSchema(client, buildCreateStoreSchemaQueries(schema));
  });

  afterAll(async () => {
    const { __resetCapabilityRegistry } = await import("@/lib/extension-capabilities-registry");
    __resetCapabilityRegistry();
    vi.unstubAllEnvs();
    if (client) {
      await client.query(`DROP SCHEMA IF EXISTS ${quotedSchema} CASCADE`);
      await client.end();
    }
  });

  it("keeps one shared connection for a teammate until disconnect", async () => {
    const { setupConnector, actor, packageId } = await import("./app-connection-fixture");
    const { save, clear, dialog } = setupConnector();
    const { listNangoConnectionsForScopeFilter } = await import("@cinatra-ai/extensions/connection-identity-store");
    const { readExtensionAccessPolicy, writeExtensionAccessPolicy } = await import("@cinatra-ai/extensions/permissions-store");
    const { decideConnectionUse } = await import("@/lib/connection-use-gate");
    const member = {
      principalType: "HumanUser", principalId: "third", organizationId: actor.org,
      orgRole: "member", teamIds: ["sample"], projectIds: [], projectGrants: [],
      authSource: "ui", policyVersion: "v2",
    } as ActorContext;

    // Use the gate's discovery and grant checks without a remote presence probe.
    async function shared() {
      const rows = await listNangoConnectionsForScopeFilter(actor.org, "third");
      const allowed: typeof rows = [];
      for (const identity of rows) {
        if (identity.connectorPackageId !== packageId || identity.ownerUserId === "third") continue;
        if ((await decideConnectionUse({ identity, actor: member, subjectUserId: "third" })).allowed) {
          allowed.push(identity);
        }
      }
      return allowed;
    }

    await save("old");
    const [first] = await shared();
    expect(first).toMatchObject({ ownerUserId: "first" });
    await writeExtensionAccessPolicy("connection", first.id, {
      runListVisibility: ["team:sample"], runDataVisibility: ["team:sample"],
      runExecuteVisibility: ["team:sample"], allowRunSharing: false,
    });
    actor.user = "second";
    await save("intermediate");
    expect(await shared()).toMatchObject([{ id: first.id, connectionId: "intermediate" }]);
    expect((await dialog("new")).status).toBe(201);
    expect(await shared()).toMatchObject([{ id: first.id, connectionId: "new", ownerUserId: "first" }]);
    expect(await readExtensionAccessPolicy("connection", first.id)).toMatchObject({
      runDataVisibility: ["team:sample"],
    });

    await clear();
    expect(await shared()).toEqual([]);
    await save("new");
    const fresh = await shared();
    expect(fresh).toMatchObject([{ connectionId: "new", ownerUserId: "second" }]);
    expect(fresh[0].id).not.toBe(first.id);
    expect(await readExtensionAccessPolicy("connection", fresh[0].id)).toMatchObject({
      runDataVisibility: ["workspace"], seededDefault: true,
    });
  });

  it("keeps the oldest eligible row unless the destination already exists", async () => {
    const { setupConnector, actor } = await import("./app-connection-fixture");
    const { save, definition } = setupConnector();
    const { listNangoConnectionsByOwner } = await import("@cinatra-ai/extensions/connection-identity-store");
    actor.user = "another-admin";
    definition.multiple = true;
    actor.org = null;
    await save("unassigned");
    actor.org = "other";
    await save("foreign");
    actor.org = "local";
    await save("oldest");
    await save("younger");
    const rows = () => listNangoConnectionsByOwner(actor.user);
    const oldest = (await rows()).find((row) => row.connectionId === "oldest")!;
    definition.multiple = false;
    await save("replacement");
    expect(await rows()).toMatchObject([{ id: oldest.id, connectionId: "replacement" }]);

    definition.multiple = true;
    await save("existing");
    const existing = (await rows()).find((row) => row.connectionId === "existing")!;
    definition.multiple = false;
    await save("existing");
    expect(await rows()).toEqual([existing]);
  });

  it("moves an owner-only row for its owner, never for a different person", async () => {
    const { setupConnector, actor } = await import("./app-connection-fixture");
    const { save } = setupConnector();
    const { listNangoConnectionsForScopeFilter: visible } = await import("@cinatra-ai/extensions/connection-identity-store");
    actor.org = null;
    actor.user = "private-owner";
    await save("private");
    const [original] = await visible(null, actor.user);
    await save("mine");
    expect(await visible(null, actor.user)).toMatchObject([{ id: original.id, connectionId: "mine" }]);
    actor.user = "other-person";
    expect(await visible(null, actor.user)).toEqual([]);
    await save("theirs");
    expect(await visible(null, "private-owner")).toEqual([]);
    const [fresh] = await visible(null, actor.user);
    expect(fresh.id).not.toBe(original.id);
    expect(fresh.connectionId).toBe("theirs");
  });

  it("keeps the oldest former identity at boot including an owner-only one", async () => {
    const { setupConnector, actor } = await import("./app-connection-fixture");
    const { save, definition } = setupConnector();
    const { listNangoConnectionsByOwner } = await import("@cinatra-ai/extensions/connection-identity-store");
    actor.user = "boot-owner";
    actor.org = null;
    definition.multiple = true;
    await save("boot-private");
    const [original] = await listNangoConnectionsByOwner(actor.user);
    actor.org = "workspace";
    await save("boot-shared");
    definition.multiple = false;
    actor.boot = true;
    await save("boot-new");
    expect(await listNangoConnectionsByOwner(actor.user)).toMatchObject([
      { id: original.id, connectionId: "boot-new", organizationId: null },
    ]);
  });

  it("does not resurrect a delayed dialog response across disconnect", async () => {
    const { setupConnector, actor, pauseOnce } = await import("./app-connection-fixture");
    const { save, dialog, clear, delays } = setupConnector();
    const { listNangoConnectionsByOwner } = await import("@cinatra-ai/extensions/connection-identity-store");
    actor.user = "overlap-owner";
    await save("before");
    const pause = pauseOnce();
    delays.afterWrite = pause.wait;
    const pending = dialog("delayed");
    await pause.started;
    await clear();
    expect(await listNangoConnectionsByOwner(actor.user)).toEqual([]);
    await save("after");
    pause.resume();
    expect((await pending).status).toBe(201);
    expect(await listNangoConnectionsByOwner(actor.user)).toMatchObject([{ connectionId: "after" }]);
  });
});
