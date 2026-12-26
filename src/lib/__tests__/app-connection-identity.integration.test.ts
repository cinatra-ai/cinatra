import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { Client } from "pg";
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
  let fixture: typeof import("./app-connection-fixture");
  let connector: ReturnType<typeof fixture.setupConnector>;
  const workspace = ["first", "second", "teammate"];

  beforeAll(async () => {
    vi.stubEnv("SUPABASE_SCHEMA", schema);
    fixture = await import("./app-connection-fixture");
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

  beforeEach(async () => {
    await client.query(`DELETE FROM ${quotedSchema}.nango_connection`);
    connector = fixture.setupConnector();
  });

  afterEach(() => { vi.restoreAllMocks(); });

  it("keeps a team grant until disconnect", async () => {
    const { actor, expectUse } = fixture;
    const { save, clear, dialog } = connector;
    const { readExtensionAccessPolicy, writeExtensionAccessPolicy } = await import("@cinatra-ai/extensions/permissions-store");
    const shared = () => fixture.shared("teammate", "workspace", "member");
    await save("old");
    const [first] = await shared();
    expect(first).toMatchObject({ ownerUserId: "first" });
    await writeExtensionAccessPolicy("connection", first.id, {
      runListVisibility: ["team:sample"], runDataVisibility: ["team:sample"],
      runExecuteVisibility: ["team:sample"], allowRunSharing: false,
    });
    actor.user = "second";
    await save("intermediate");
    await expectUse("intermediate", "first", "teammate");
    expect((await dialog("new")).status).toBe(201);
    await expectUse("new", "first", "teammate");
    expect(await shared()).toMatchObject([{ id: first.id, connectionId: "new", ownerUserId: "first" }]);
    expect(await readExtensionAccessPolicy("connection", first.id)).toMatchObject({
      runDataVisibility: ["team:sample"],
    });

    await clear();
    await expectUse("new");
    await save("new");
    await expectUse("new", ...workspace);
    const fresh = await shared();
    expect(fresh).toMatchObject([{ connectionId: "new", ownerUserId: "second" }]);
    expect(fresh[0].id).not.toBe(first.id);
    expect(await readExtensionAccessPolicy("connection", fresh[0].id)).toMatchObject({
      runDataVisibility: ["workspace"], seededDefault: true,
    });
  });

  it("keeps the oldest eligible row unless the destination already exists", async () => {
    const { actor } = fixture;
    const { save, definition } = connector;
    const { listNangoConnectionsByOwner } = await import("@cinatra-ai/extensions/connection-identity-store");
    definition.multiple = true;
    actor.user = "private-admin";
    actor.org = null;
    await save("unassigned");
    actor.user = "another-admin";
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

  for (const road of ["save", "dialog"] as const) {
    it.each([
      ["same id", "first", "workspace", "old", ["first"]],
      ["owner", "first", "workspace", "new", ["first"]],
      ["another admin", "second", "workspace", "new", ["first"]],
      ["another organization", "outsider", "other", "new", ["outsider", "colleague"]],
      ["owner switching organizations", "first", "other", "new", ["first"]],
      ["owner leaving", "first", null, "new", ["first"]],
    ] as const)(road + " by %s after narrowing", async (_, user, org, id, allowed) => {
      const { actor, expectUse, narrow } = fixture;
      await connector.save("old");
      await expectUse("old", ...workspace);
      await narrow("old");
      await expectUse("old", "first");
      // Without an organization only a platform administrator may use the dialog for everybody.
      Object.assign(actor, { user, org, platformAdmin: org === null });
      await connector[road](id);
      await expectUse(id, ...allowed);
      if (id !== "old") await expectUse("old");
    });
  }

  it.each(["other", null])("does not share a workspace grant when the owner switches to %s", async (org) => {
    const { actor, expectUse } = fixture;
    await connector.save("old");
    await expectUse("old", ...workspace);
    actor.org = org;
    await connector.save("new");
    await expectUse("old");
    await expectUse("new", "first");
  });

  it.each(["owner", "joined", "stranger"])("replaces a private record at %s", async (mode) => {
    const { actor, shared, expectUse } = fixture;
    const { definition, save } = connector;
    if (mode === "owner") {
      definition.multiple = true;
      await save("older");
      await expectUse("older", ...workspace);
    }
    actor.org = null;
    await save("private");
    await expectUse("private", "first");
    const original = (await shared("first", null, undefined)).find((row) => row.connectionId === "private")!;
    definition.multiple = false;
    actor.org = "workspace";
    if (mode === "stranger") actor.user = "second";
    await save("new");
    await expectUse("older");
    await expectUse("private");
    if (mode === "stranger") {
      await expectUse("new", ...workspace);
    } else {
      await expectUse("new", "first");
      expect(await shared("first", null, undefined)).toMatchObject([
        { id: original.id, connectionId: "new", organizationId: null },
      ]);
    }
  });

  it("counts personal pointers and leaves their records alone", async () => {
    const { expectUse } = fixture;
    await connector.save("mine", "user");
    await expectUse("mine", "first");
    await connector.save("app");
    await expectUse("mine", "first");
    await expectUse("app", ...workspace);
  });

  it("keeps the narrowed grant through two concurrent connector saves", async () => {
    const { expectUse, narrow, shared } = fixture;
    await connector.save("before");
    const id = await narrow("before");
    await Promise.all([connector.save("one"), connector.save("two")]);
    const [{ connectionId }] = connector.surface.listSavedNangoConnections();
    expect(await shared("first", "workspace", "org_admin")).toMatchObject([{ id, connectionId }]);
    await expectUse(connectionId, "first");
  });

  it.each(["save", "clear"] as const)("does not revive a late dialog record after %s", async (action) => {
    const { expectUse, narrow, pauseOnce } = fixture;
    const { save, dialog, clear, delays } = connector;
    await save("before");
    await narrow("before");
    const pause = pauseOnce();
    delays.afterWrite = pause.wait;
    const pending = dialog("delayed");
    await pause.started;
    await expectUse("before", "first");
    await expectUse("delayed");
    if (action === "clear") {
      await clear();
      await expectUse("before");
      await expectUse("delayed");
    }
    await save("after");
    const allowed = action === "clear" ? workspace : ["first"];
    await expectUse("after", ...allowed);
    pause.resume();
    expect((await pending).status).toBe(201);
    await expectUse("before");
    await expectUse("delayed");
    await expectUse("after", ...allowed);
  });

  it("does not share an unseeded record on a same-id retry", async () => {
    const { expectUse } = fixture;
    const permissions = await import("@cinatra-ai/extensions/permissions-store");
    vi.spyOn(console, "error").mockImplementation(() => {});
    vi.spyOn(permissions, "seedExtensionAccessPolicyIfAbsent").mockRejectedValueOnce(new Error("seed"));
    await connector.save("same");
    await expectUse("same", "first");
    await connector.save("same");
    await expectUse("same", "first");
  });

  it.each([
    ["second", "workspace", ["first"]],
    ["outsider", "other", workspace],
    ["second", null, workspace],
  ] as const)("checks an unpointed record of %s in %s without changing it", async (owner, org, allowed) => {
    const { expectUse, packageId } = fixture;
    const store = await import("@cinatra-ai/extensions/connection-identity-store");
    const { id } = await store.insertNangoConnection({
      connectorKey: "sample", connectorPackageId: packageId,
      connectionId: "unpointed", ownerUserId: owner, organizationId: org,
    });
    await connector.save("new");
    await expectUse("new", ...allowed);
    expect(await store.readNangoConnectionByNaturalKey("sample", "unpointed")).toMatchObject({ id });
  });

  for (const restart of [false, true]) {
    it.each(["move", "register", "seed", "disconnect", "read"])(
      "%s fails, then save " + (restart ? "after restart" : "in process"),
      async (step) => {
        const { actor, expectUse, narrow, shared } = fixture;
        const { save, clear } = connector;
        const store = await import("@cinatra-ai/extensions/connection-identity-store");
        const permissions = await import("@cinatra-ai/extensions/permissions-store");
        await save("old");
        const original = await narrow("old");
        await expectUse("old", "first");
        if (step === "register" || step === "seed") actor.org = "other";
        const failure = new Error(step);
        const log = vi.spyOn(console, "error").mockImplementation(() => {});
        switch (step) {
          case "read":
            vi.spyOn(store, "listNangoConnectionsForScopeFilter").mockRejectedValueOnce(failure);
            break;
          case "register":
            vi.spyOn(store, "insertNangoConnection").mockRejectedValueOnce(failure);
            break;
          case "seed":
            vi.spyOn(permissions, "seedExtensionAccessPolicyIfAbsent").mockRejectedValueOnce(failure);
            break;
          default:
            vi.spyOn(store, "reconcileAppConnectionIdentities").mockRejectedValueOnce(failure);
        }
        if (step === "disconnect") await clear();
        else await save("failed");
        expect(log).toHaveBeenCalledTimes(1);
        await expectUse("old", "first");
        await expectUse("failed", ...(step === "seed" ? ["first"] : []));
        if (restart) vi.resetModules();
        await save("next");
        await expectUse("next", "first");
        await expectUse("failed");
        await expectUse("old", ...(restart ? ["first"] : []));
        const rows = await shared("first", actor.org, "org_admin");
        expect(rows.find((row) => row.id === original)?.connectionId).toBe(
          restart ? "old" : step === "register" || step === "seed" ? undefined : "next",
        );
      },
    );
  }

  const roads = ["save", "dialog", "disconnect"] as const;
  const sessions = ["ok", "missing", "throws"] as const;
  // Whose record stands before an administrator of "workspace" acts, and who may use the connection then and after a save.
  const earlier = [
    { record: "same organization", user: "second", org: "workspace", team: true, before: ["second", "teammate"], after: ["second", "teammate"] },
    { record: "other organization", user: "outsider", org: "other", before: ["outsider", "colleague"], after: workspace },
    { record: "own, private", user: "first", org: null, before: ["first"], after: ["first"] },
    { record: "private of another", user: "second", org: null, before: ["second"], after: workspace },
  ];
  it.each(roads.flatMap((road) => sessions.flatMap((session) => earlier.map((row) => ({ road, session, ...row })))))(
    "$road, session $session, earlier record: $record",
    async ({ road, session, user, org, team, before, after }) => {
      const { actor, access } = fixture;
      vi.spyOn(console, "error").mockImplementation(() => {});
      Object.assign(actor, { user, org });
      await connector.save("old");
      const store = await import("@cinatra-ai/extensions/connection-identity-store");
      if (team) {
        const { writeExtensionAccessPolicy } = await import("@cinatra-ai/extensions/permissions-store");
        const { id } = (await store.readNangoConnectionByNaturalKey("sample", "old"))!;
        await writeExtensionAccessPolicy("connection", id, {
          runListVisibility: ["team:sample"], runDataVisibility: ["team:sample"],
          runExecuteVisibility: ["team:sample"], allowRunSharing: false,
        });
      }
      Object.assign(actor, { user: "first", org: "workspace", session });
      expect(await access()).toEqual({ old: before });
      if (road === "disconnect") {
        await connector.clear();
        expect(await access()).toEqual({});
        return;
      }
      if (road === "save") expect(await connector.save("new")).toBe("saved");
      else if (session === "throws") await expect(connector.dialog("new")).rejects.toThrow("No request");
      else expect((await connector.dialog("new")).status).toBe(session === "ok" ? 201 : 401);
      const written = road === "save" || session === "ok";
      expect(connector.surface.listSavedNangoConnections()).toMatchObject([{ connectionId: written ? "new" : "old" }]);
      // Without a readable session nobody can use the new id, and the old record waits for the next save.
      expect(await access()).toEqual(session === "ok" ? { new: after } : { old: before });
    },
  );

  it.each([
    ["second", "workspace", ["first"]],
    ["outsider", "other", ["outsider", "colleague"]],
  ] as const)("is repaired by %s of %s after a save without a session", async (user, org, allowed) => {
    const { actor, access, narrow } = fixture;
    vi.spyOn(console, "error").mockImplementation(() => {});
    await connector.save("old");
    await narrow("old");
    actor.session = "throws";
    await connector.save("old");
    await connector.save("new");
    expect(await access()).toEqual({ old: ["first"] });
    Object.assign(actor, { session: "ok", user, org });
    await connector.save("new");
    expect(await access()).toEqual({ new: allowed });
  });

  it.each([true, false].flatMap((disconnect) => [true, false].flatMap((firstEndsFirst) =>
    ["workspace", "other"].map((org) => ({ disconnect, firstEndsFirst, org })),
  )))("two dialogs with one id, disconnect between: $disconnect, first ends first: $firstEndsFirst, second from $org", async ({
    disconnect, firstEndsFirst, org,
  }) => {
    const { actor, access, narrow, pauseOnce } = fixture;
    const { save, clear, dialog, delays } = connector;
    await save("old");
    await narrow("old");
    const a = pauseOnce();
    delays.afterWrite = a.wait;
    const first = dialog("same");
    await a.started;
    if (disconnect) await clear();
    Object.assign(actor, { org, user: org === "workspace" ? "first" : "outsider" });
    const b = pauseOnce();
    delays.afterWrite = b.wait;
    const second = dialog("same");
    await b.started;
    if (firstEndsFirst) {
      a.resume();
      expect((await first).status).toBe(201);
      expect(await access()).toEqual(disconnect ? {} : { old: ["first"] });
    }
    b.resume();
    expect((await second).status).toBe(201);
    if (!firstEndsFirst) {
      a.resume();
      expect((await first).status).toBe(201);
    }
    expect(await access()).toEqual({
      same: org === "other" ? ["outsider", "colleague"] : disconnect ? workspace : ["first"],
    });
    await clear();
    expect(await access()).toEqual({});
  });

  it("gives nobody the id of a dialog that writes after a disconnect", async () => {
    const { access, pauseOnce } = fixture;
    await connector.save("old");
    const pause = pauseOnce();
    connector.delays.beforeWrite = pause.wait;
    const pending = connector.dialog("late");
    await pause.started;
    await connector.clear();
    pause.resume();
    expect((await pending).status).toBe(201);
    expect(await access()).toEqual({});
  });

  // The connection service refuses the second dialog when the first one wrote another id meanwhile.
  it.each(["same", "another"].flatMap((wanted) =>
    ["throws", "saves nothing", "still runs"].map((mode) => [wanted, mode] as const),
  ))("handles a later dialog for %s id that %s", async (wanted, mode) => {
    const { access, narrow, pauseOnce } = fixture;
    const { save, dialog, delays } = connector;
    await save("old");
    await narrow("old");
    const a = pauseOnce();
    delays.afterWrite = a.wait;
    const first = dialog("same");
    await a.started;
    const b = pauseOnce();
    delays.beforeWrite = async () => {
      if (mode === "throws") throw new Error("Failed save");
      if (mode === "still runs") await b.wait();
      return false as const;
    };
    const second = dialog(wanted);
    if (mode === "throws") await expect(second).rejects.toThrow("Failed save");
    else if (mode === "saves nothing") expect((await second).status).toBe(400);
    else await b.started;
    a.resume();
    expect((await first).status).toBe(201);
    if (mode === "still runs") {
      expect(await access()).toEqual(wanted === "same" ? { old: ["first"] } : { same: ["first"] });
      b.resume();
      expect((await second).status).toBe(400);
    }
    expect(await access()).toEqual({ same: ["first"] });
  });
});
