// cinatra#5114: what the database decides when a registration that was left behind
// goes to the person who connects next. The registrations, their sharing, the
// people and the installed connector are real rows in the database that the config of this suite
// creates (7169.global-setup.ts).
import { randomUUID } from "node:crypto";
import { Client } from "pg";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import {
  insertNangoConnection,
  readNangoConnectionByNaturalKey,
  replaceConnectionOwner,
  softDeleteNangoConnection,
} from "@cinatra-ai/extensions/connection-identity-store";
import {
  installExtensionManifest,
  recordExtensionConnectorConnectionDeclaration,
} from "@cinatra-ai/extensions/lifecycle-primitive";
import { readExtensionAccessPolicy, writeExtensionAccessPolicy } from "@cinatra-ai/extensions/permissions-store";
import { ConnectionIdentityConflictError, registerSavedConnectionIdentity } from "@/lib/connection-identity-seam";
import { buildCreateStoreSchemaQueries } from "@/lib/drizzle-store";
import { replayStoreSchema } from "@/lib/test-support/store-schema-replay";

const DB_URL = process.env.SUPABASE_DB_URL ?? "";
if (!DB_URL && process.env.CINATRA_CONNECTION_USE_FOR_CALL_REALDB === "1") {
  throw new Error("SUPABASE_DB_URL is required for the connection-use real-database suite.");
}
const SCHEMA = process.env.SUPABASE_SCHEMA ?? "cinatra_x7169";
const PACKAGE = "@example/made-up-connector";
const KEY = "madeUp";
const [ORGANIZATION, ADMIN_A, ADMIN_B, ADMIN_C] = Array.from({ length: 4 }, () => randomUUID());
let db: Client;

const register = (connectionId: string, ownerUserId: string, leftRegistrationId?: string) =>
  registerSavedConnectionIdentity({
    connectorKey: KEY, connectionId, ownerUserId, organizationId: ORGANIZATION, seed: "workspace", leftRegistrationId,
  });

/** Every registration of a connection, the ended ones too. */
async function registrations(connectionId: string) {
  const { rows } = await db.query(
    `SELECT id, owner_user_id AS owner, organization_id AS organization, deleted_at IS NULL AS live FROM "${SCHEMA}".nango_connection
      WHERE connection_id = $1 ORDER BY live, created_at`,
    [connectionId],
  );
  return rows as Array<{ id: string; owner: string; organization: string; live: boolean }>;
}

describe.skipIf(!DB_URL)("a registration that was left behind, in the database", () => {
  beforeAll(async () => {
    db = new Client({ connectionString: DB_URL });
    await db.connect();
    const { rows } = await db.query("SELECT current_database() AS name");
    if (!rows[0].name.startsWith("connection_use_")) {
      throw new Error("This suite runs only in the database its own config creates for it.");
    }
    await replayStoreSchema(db, buildCreateStoreSchemaQueries(SCHEMA));
    await db.query('INSERT INTO public."organization"(id, slug, name, "createdAt") VALUES ($1, $1, $1, now())', [ORGANIZATION]);
    for (const user of [ADMIN_A, ADMIN_B, ADMIN_C]) {
      await db.query('INSERT INTO public."user"(id, name, email, "emailVerified") VALUES ($1, $1, $2, false)', [user, `${user}@example.test`]);
    }
    const change = { actor: { source: "dispatcher" as const, userId: ADMIN_A }, reason: "the connector of this suite" };
    const connector = await installExtensionManifest(
      {
        id: randomUUID(), packageName: PACKAGE, kind: "connector",
        ownerLevel: "workspace", ownerId: "__platform__", organizationId: null,
        source: { type: "verdaccio", packageName: PACKAGE, version: "1.0.0", registryUrl: "https://registry.example.test", integrity: "sha512-made-up" },
        requiredInProd: false, dependencies: [], manifestHash: null,
      },
      change,
    );
    await recordExtensionConnectorConnectionDeclaration(connector.id, { connectionKeys: [KEY] }, change);
  });

  afterAll(async () => {
    await db?.end();
  });

  it("goes to one of two people who connect at the same moment, and the other one is refused", async () => {
    const connection = randomUUID();
    const left = await register(connection, ADMIN_A);
    // Both have looked at the registration and wait for its row before either changes it.
    const holder = new Client({ connectionString: DB_URL });
    await holder.connect();
    let saves: Promise<PromiseSettledResult<unknown>[]>;
    try {
      await holder.query("BEGIN");
      await holder.query(`SELECT id FROM "${SCHEMA}".nango_connection WHERE id = $1 FOR UPDATE`, [left.id]);
      saves = Promise.allSettled([register(connection, ADMIN_B, left.id), register(connection, ADMIN_C, left.id)]);
      await vi.waitFor(async () => {
        const { rows } = await db.query(
          "SELECT count(*)::int AS waiting FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock'",
        );
        expect(rows[0].waiting).toBe(2);
      }, { timeout: 20_000, interval: 50 });
    } finally {
      await holder.query("COMMIT").finally(() => holder.end());
    }
    const results = await saves;
    const registered = results.flatMap((result) => (result.status === "fulfilled" ? [result.value] : []));
    const refused = results.flatMap((result) => (result.status === "rejected" ? [result.reason] : []));
    expect(refused).toEqual([expect.any(ConnectionIdentityConflictError)]);
    expect(registered).toEqual([expect.objectContaining({ created: true })]);
    const [{ id, ownerUserId }] = registered as Array<{ id: string; ownerUserId: string }>;
    expect([ADMIN_B, ADMIN_C]).toContain(ownerUserId);
    expect(await registrations(connection)).toEqual([
      { id: left.id, owner: ADMIN_A, organization: ORGANIZATION, live: false },
      { id, owner: ownerUserId, organization: ORGANIZATION, live: true },
    ]);
    expect(await readExtensionAccessPolicy("connection", id)).toMatchObject({ runDataVisibility: ["workspace"] });
  });

  it("stays with its owner when it belongs to another connector", async () => {
    const connection = randomUUID();
    const left = await insertNangoConnection({
      connectorKey: KEY, connectionId: connection, ownerUserId: ADMIN_A, organizationId: ORGANIZATION,
      connectorPackageId: "@example/another-connector",
    });
    const shared = await register(randomUUID(), ADMIN_A);
    await writeExtensionAccessPolicy("connection", left.id, (await readExtensionAccessPolicy("connection", shared.id))!);
    await expect(register(connection, ADMIN_B, left.id)).rejects.toBeInstanceOf(ConnectionIdentityConflictError);
    expect(await registrations(connection)).toEqual([{ id: left.id, owner: ADMIN_A, organization: ORGANIZATION, live: true }]);
  });

  it("is not replaced once it has ended", async () => {
    const connection = randomUUID();
    const left = await register(connection, ADMIN_A);
    await softDeleteNangoConnection(left.id);
    expect(await replaceConnectionOwner(left.id, ADMIN_B)).toBeNull();
    expect(await registrations(connection)).toEqual([{ id: left.id, owner: ADMIN_A, organization: ORGANIZATION, live: false }]);
  });

  it("stays with its owner when the new registration cannot be written", async () => {
    const connection = randomUUID();
    const left = await register(connection, ADMIN_A);
    // The table refuses a registration without an owner, after the former one was ended.
    const write = replaceConnectionOwner(left.id, null as unknown as string);
    await expect(write).rejects.toMatchObject({ code: "23502", column: "owner_user_id" });
    expect(await readNangoConnectionByNaturalKey(KEY, connection)).toMatchObject({ id: left.id, ownerUserId: ADMIN_A });
    expect(await registrations(connection)).toHaveLength(1);
  });
});
