import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { Client } from "pg";
import { isPlaceholderDbUrl } from "@/lib/test-support/placeholder-db-url";

const url = process.env.SUPABASE_DB_URL ?? "";
const hasDb = !!url && !isPlaceholderDbUrl(url);
const dedicated = process.env.CINATRA_EXTENSION_TABLES_REALDB === "1";
if (!hasDb && dedicated) {
  throw new Error("The connection identity tests require a live SUPABASE_DB_URL.");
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
    client = new Client({ connectionString: url });
    await client.connect();
    await client.query(`DROP SCHEMA IF EXISTS ${quotedSchema} CASCADE`);
    fixture = await import("./app-connection-fixture");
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
    await client.query(`DELETE FROM ${quotedSchema}.extension_access_policy WHERE resource_kind = 'connection'`);
    connector = fixture.setupConnector();
  });

  afterEach(() => { vi.restoreAllMocks(); });

  it("keeps a team grant across both save paths", async () => {
    const { actor, expectUse } = fixture;
    const { save, dialog } = connector;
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
      const original = await narrow("old");
      await expectUse("old", "first");
      // Without an organization only a platform administrator may use the dialog for everybody.
      Object.assign(actor, { user, org, platformAdmin: org === null });
      if (road === "dialog") expect((await connector.dialog(id)).status).toBe(201);
      else expect(await connector.save(id)).toBe("saved");
      if (id === "old") expect((await snapshot()).rows).toMatchObject([{ id: original }]);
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
    fixture.actor.user = "second";
    await connector.save("app");
    await expectUse("mine", "first");
    await connector.save("replaced");
    expect(await fixture.access()).toEqual({ mine: ["first"], replaced: workspace });
  });

  it("does not widen a narrowed grant through two concurrent connector saves", async () => {
    const { narrow } = fixture;
    await connector.save("before");
    await narrow("before");
    // The first save waits at the locked record until the second has written.
    const saves: Promise<unknown>[] = [];
    await client.query("BEGIN");
    try {
      await client.query(`SELECT id FROM ${quotedSchema}.nango_connection FOR UPDATE`);
      for (const next of ["one", "two"]) {
        saves.push(connector.save(next));
        await vi.waitFor(() => {
          expect(connector.surface.listSavedNangoConnections()).toMatchObject([{ connectionId: next }]);
        });
      }
    } finally {
      await client.query("COMMIT");
    }
    await Promise.all(saves);
    expect(await fixture.access()).toEqual({ before: ["first"], two: ["first"] });
  });

  it("leaves the records alone when a save without a session replaces the connection during a wait", async () => {
    await connector.save("before");
    await fixture.narrow("before");
    const before = await snapshot();
    vi.spyOn(console, "error").mockImplementation(() => {});
    let waiting!: Promise<unknown>;
    await client.query("BEGIN");
    try {
      await client.query(`SELECT id FROM ${quotedSchema}.nango_connection FOR UPDATE`);
      waiting = connector.save("one");
      await vi.waitFor(async () => {
        const { rows } = await client.query("SELECT 1 FROM pg_locks WHERE NOT granted");
        expect(rows).not.toEqual([]);
      });
      fixture.actor.session = "throws";
      await connector.save("two");
    } finally {
      await client.query("COMMIT");
    }
    await waiting;
    expect(await snapshot()).toEqual(before);
    expect(await fixture.access()).toEqual({ before: ["first"] });
  });

  it("changes nothing when the connection is replaced after the records were written", async () => {
    await connector.save("before");
    await fixture.narrow("before");
    const before = await snapshot();
    let reads = 0;
    connector.controls.onRead = () => { if (++reads === 2) connector.replacePointer("later"); };
    await connector.save("one");
    expect(reads).toBe(2);
    expect(await snapshot()).toEqual(before);
  });

  it("repairs a missing policy without widening access on a same-id save", async () => {
    await connector.save("same");
    const [{ id }] = (await snapshot()).rows;
    await client.query(`DELETE FROM ${quotedSchema}.extension_access_policy WHERE resource_id = $1`, [id]);
    expect(await fixture.access()).toEqual({ same: ["first"] });
    await connector.save("same");
    expect((await snapshot()).policies).toMatchObject([{ resource_id: id, policy: { seededDefault: true } }]);
    expect(await fixture.access()).toEqual({ same: ["first"] });
  });

  it("keeps multiple app connections independent", async () => {
    connector.definition.multiple = true;
    await connector.save("one");
    await fixture.narrow("one");
    await connector.save("two");
    expect(await fixture.access()).toEqual({ one: ["first"], two: workspace });
  });

  it("keeps an unknown earlier row when the pre-save list reads as empty", async () => {
    connector.definition.multiple = true;
    await connector.save("unknown");
    await fixture.narrow("unknown");
    connector.definition.multiple = false;
    connector.controls.readable = false;
    connector.controls.afterWrite = () => { connector.controls.readable = true; };
    expect((await connector.dialog("new")).status).toBe(201);
    expect(await fixture.access()).toEqual({ unknown: ["first"], new: ["first"] });
  });

  it.each(["superseded", "unreadable"])("leaves records alone when the pointer is %s", async (mode) => {
    await connector.save("before");
    await fixture.narrow("before");
    const before = await snapshot();
    connector.controls.afterWrite = () => {
      if (mode === "unreadable") connector.controls.readable = false;
      else connector.replacePointer("later");
    };
    expect((await connector.dialog("stale")).status).toBe(201);
    expect(await snapshot()).toEqual(before);
    expect(await fixture.access()).toEqual({ before: ["first"] });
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

  async function snapshot() {
    const rows = await client.query(`SELECT * FROM ${quotedSchema}.nango_connection ORDER BY id`);
    const policies = await client.query(`SELECT * FROM ${quotedSchema}.extension_access_policy
      WHERE resource_kind = 'connection' ORDER BY resource_id`);
    return { rows: rows.rows, policies: policies.rows };
  }

  it.each([
    ["move", "BEFORE UPDATE OF connection_id", "nango_connection"],
    ["insert", "BEFORE INSERT", "nango_connection"],
    ["seed", "BEFORE INSERT", "extension_access_policy"],
    ["retire", "BEFORE UPDATE OF deleted_at", "nango_connection"],
    ["commit", "AFTER UPDATE", "nango_connection"],
  ].flatMap((row) => ["failed", "next"].map((retry) => [...row, retry])))("rolls back a failed %s (%s on %s) and never widens access when %s is saved after it", async (step, event, table, retry) => {
    const { actor, access, narrow } = fixture;
    await connector.save("old");
    await narrow("old");
    expect(await access()).toEqual({ old: ["first"] });
    if (step !== "move" && step !== "commit") actor.org = "other";
    const before = await snapshot();
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    await client.query(`CREATE OR REPLACE FUNCTION ${quotedSchema}.fail_write() RETURNS trigger
      LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'write refused'; END $$;
      CREATE ${step === "commit" ? "CONSTRAINT" : ""} TRIGGER fail_write ${event} ON ${quotedSchema}.${table}
      ${step === "commit" ? "DEFERRABLE INITIALLY DEFERRED" : ""} FOR EACH ROW EXECUTE FUNCTION ${quotedSchema}.fail_write()`);
    try {
      expect(await connector.save("failed")).toBe("saved");
      expect(log).toHaveBeenCalledTimes(1);
      expect(await snapshot()).toEqual(before);
    } finally {
      await client.query(`DROP TRIGGER fail_write ON ${quotedSchema}.${table}`);
    }
    await connector.save(retry);
    expect(await access()).toEqual({ old: ["first"], [retry]: ["first"] });
  });

  it("shares a connection with nobody when an earlier save of it failed", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    await connector.save("old");
    await client.query(`CREATE OR REPLACE FUNCTION ${quotedSchema}.fail_write() RETURNS trigger
      LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'write refused'; END $$;
      CREATE TRIGGER fail_write BEFORE UPDATE OF connection_id ON ${quotedSchema}.nango_connection
      FOR EACH ROW EXECUTE FUNCTION ${quotedSchema}.fail_write()`);
    try {
      await connector.save("new");
    } finally {
      await client.query(`DROP TRIGGER fail_write ON ${quotedSchema}.nango_connection`);
    }
    fixture.actor.user = "second";
    await connector.save("new");
    expect(await fixture.access()).toEqual({ old: workspace, new: ["second"] });
  });

  const roads = ["save", "dialog"] as const;
  it.each(roads)("continues %s without logging identifiers when noting fails", async (road) => {
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    connector.controls.failNote = true;
    if (road === "dialog") expect((await connector.dialog("sensitive-id")).status).toBe(201);
    else expect(await connector.save("sensitive-id")).toBe("saved");
    expect(await fixture.access()).toEqual({ "sensitive-id": workspace });
    expect(log).toHaveBeenCalledTimes(1);
    expect(log.mock.calls.flat().map(String).join(" ")).not.toMatch(/sensitive-id|sample/);
  });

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
    ["second", "workspace", ["second"]],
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
    expect(await access()).toEqual({ old: ["first"], new: allowed });
  });

  it("logs only the error class when the connector saves another person's id", async () => {
    await connector.save("sensitive-id");
    await fixture.narrow("sensitive-id");
    fixture.actor.user = "second";
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    expect(await connector.save("sensitive-id")).toBe("saved");
    expect(log).toHaveBeenCalledWith(expect.any(String), "ConnectionIdentityConflictError");
    expect(log.mock.calls.flat().map(String).join(" ")).not.toMatch(/sensitive-id|sample/);
    expect(await fixture.access()).toEqual({ "sensitive-id": ["first"] });
  });

  it("keeps the record when its owner saves the same id without an organization", async () => {
    await connector.save("same");
    const before = await snapshot();
    Object.assign(fixture.actor, { org: null, platformAdmin: true });
    expect((await connector.dialog("same")).status).toBe(201);
    expect(await snapshot()).toEqual(before);
  });

  it("keeps the sharing in force when an id comes back that has an old record", async () => {
    connector.definition.multiple = true;
    await connector.save("returning");
    await connector.save("current");
    const id = await fixture.narrow("current");
    connector.definition.multiple = false;
    connector.replacePointer("current");
    expect(await fixture.access()).toEqual({ returning: workspace, current: ["first"] });
    await connector.save("returning");
    expect(await fixture.access()).toEqual({ returning: ["first"] });
    expect((await snapshot()).rows.filter((row) => !row.deleted_at)).toMatchObject([{ id }]);
  });

  it("keeps a returning id for its saver when the first try failed, until it is shared again", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    connector.definition.multiple = true;
    await connector.save("returning");
    await connector.save("current");
    await fixture.narrow("current");
    connector.definition.multiple = false;
    connector.replacePointer("current");
    await client.query(`CREATE OR REPLACE FUNCTION ${quotedSchema}.fail_write() RETURNS trigger
      LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'write refused'; END $$;
      CREATE TRIGGER fail_write BEFORE UPDATE OF connection_id ON ${quotedSchema}.nango_connection
      FOR EACH ROW EXECUTE FUNCTION ${quotedSchema}.fail_write()`);
    try {
      await connector.save("returning");
    } finally {
      await client.query(`DROP TRIGGER fail_write ON ${quotedSchema}.nango_connection`);
    }
    await connector.save("returning");
    expect(await fixture.access()).toEqual({ current: ["first"], returning: ["first"] });

    const { id } = (await snapshot()).rows.find((row) => row.connection_id === "returning" && !row.deleted_at);
    const { writeExtensionAccessPolicy } = await import("@cinatra-ai/extensions/permissions-store");
    await writeExtensionAccessPolicy("connection", id, {
      runListVisibility: ["workspace"], runDataVisibility: ["workspace"],
      runExecuteVisibility: ["workspace"], allowRunSharing: false,
    });
    await connector.save("returning");
    expect(await fixture.access()).toEqual({ current: ["first"], returning: workspace });
  });

  it.each(["save", "dialog"] as const)("does not carry the sharing over a disconnect when the list fails before a %s", async (road) => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    await connector.save("old");
    connector.disconnect();
    connector.controls.failNote = true;
    if (road === "save") await connector.save("new");
    else expect((await connector.dialog("new")).status).toBe(201);
    expect(await fixture.access()).toEqual({ old: workspace, new: ["first"] });
  });

  it.each(["first", "second"])("shares a new connection of %s after a disconnect with nobody", async (user) => {
    await connector.save("old");
    connector.disconnect();
    fixture.actor.user = user;
    await connector.save("new");
    expect(await fixture.access()).toEqual({ old: workspace, new: [user] });
  });

  it("rejects a foreign destination without retiring the previous row", async () => {
    await connector.save("before");
    const store = await import("@cinatra-ai/extensions/connection-identity-store");
    await store.insertNangoConnection({
      connectorKey: "sample", connectorPackageId: fixture.packageId,
      connectionId: "taken", ownerUserId: "second", organizationId: "workspace",
    });
    const before = await snapshot();
    connector.controls.overrideId = "taken";
    expect((await connector.dialog("requested")).status).toBe(409);
    expect(await snapshot()).toEqual(before);
  });
});
