import { randomUUID } from "node:crypto";
import { Client } from "pg";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import type { PrimitiveActorContext } from "@cinatra-ai/mcp-client";
import { isPlaceholderDbUrl } from "@/lib/test-support/placeholder-db-url";

vi.mock("@/lib/database", () => ({
  readChatThreadForClassifier: () => null,
  readMetadataValueFromDatabase: (_key: string, fallback: unknown) => fallback,
  writeMetadataValueToDatabase: () => {},
  readConnectorConfigFromDatabase: () => null,
  writeConnectorConfigToDatabase: () => {},
  ensurePostgresSchema: () => {},
  getPostgresConnectionString: () => process.env.SUPABASE_DB_URL ?? "",
  get postgresSchema() { return process.env.SUPABASE_SCHEMA; },
}));
// The connectors register against settings that this file does not need.
vi.mock("@/lib/register-host-connector-services", () => ({ registerHostConnectorServices: () => {} }));
vi.mock("@/lib/register-all-object-types", () => ({ registerAllObjectTypes: () => {} }));

const DB_URL = process.env.SUPABASE_DB_URL ?? "";
const HAS_REAL_DB = !!DB_URL && !isPlaceholderDbUrl(DB_URL);
if (process.env.CINATRA_LIFECYCLE_C_W4_REALDB === "1" && !HAS_REAL_DB) {
  throw new Error("This tier needs SUPABASE_DB_URL to name a scratch database (#7766).");
}
const suffix = randomUUID().replaceAll("-", "");
const schema = `cinatra_test_7766_${suffix}`;
const orgId = `org-7766-${suffix}`;
const type = "@cinatra-ai/artifact:object";
const authority = { orgId, can: () => true };
const owner = { userId: "personal-owner", orgRole: "member" } as const;
const admin = { userId: "admin", orgRole: "org_admin" } as const;
const people = [
  owner, { userId: "other-member", orgRole: "member" },
  admin, { userId: "org-owner", orgRole: "org_owner" },
] as const;
const ways = [
  "objects_update", "objects_delete", "objects_save", "artifact delete",
  "artifact type confirmation", "object_version_restore",
  "MCP undo update", "MCP undo creation", "MCP undo deletion",
  "page undo update", "page undo creation", "page undo deletion",
] as const;
type Case = {
  way: typeof ways[number];
  person: typeof people[number];
  scope: string;
  allowed: boolean;
  run?: boolean;
  ceiling?: boolean;
};
const cases: Case[] = ways.flatMap((way) =>
  people.map((person) => ({ way, person, scope: "private", allowed: person === owner })),
);
for (const person of [owner, admin]) {
  for (const ceiling of [false, true]) {
    cases.push({
      way: "objects_update", person, run: true, ceiling, allowed: person === owner,
      scope: ceiling ? "run with organization ceiling" : "run",
    });
  }
}
for (const scope of ["opened", "project", "team", "organization"]) {
  cases.push({ way: "objects_update", person: admin, scope, allowed: true });
}
cases.push({ way: "objects_update", person: admin, scope: "unknown visibility", allowed: false });
for (const way of ["MCP undo update", "page undo update"] as const) {
  cases.push({ way, person: admin, scope: "opened", allowed: true });
  cases.push({ way, person: admin, scope: "project", allowed: true });
  cases.push({ way, person: owner, scope: "transferred", allowed: false });
}
for (const way of ["artifact delete", "artifact type confirmation"] as const) {
  cases.push({ way, person: admin, scope: "opened", allowed: true });
}

describe.skipIf(!HAS_REAL_DB)("personal result writes (#7766)", () => {
  let client: Client;
  const priorSchema = process.env.SUPABASE_SCHEMA;
  const priorInit = globalThis.__cinatraPostgresSchemaInitialized;

  beforeAll(async () => {
    process.env.SUPABASE_SCHEMA = schema;
    client = new Client({ connectionString: DB_URL });
    await client.connect();
    const { buildCreateStoreSchemaQueries } = await import("@/lib/drizzle-store");
    const { replayStoreSchema } = await import("@/lib/test-support/store-schema-replay");
    await replayStoreSchema(client, buildCreateStoreSchemaQueries(schema));
    globalThis.__cinatraPostgresSchemaInitialized = true;
    // A scratch database may lack the shared organization table, or some of its columns.
    await client.query(`CREATE TABLE IF NOT EXISTS public."organization" (id text PRIMARY KEY, name text)`);
    await client.query(`ALTER TABLE public."organization" ADD COLUMN IF NOT EXISTS slug text,
      ADD COLUMN IF NOT EXISTS "createdAt" timestamptz, ADD COLUMN IF NOT EXISTS "archivedAt" timestamptz,
      ADD COLUMN IF NOT EXISTS "archiveEpoch" int`);
    await client.query(
      `INSERT INTO public."organization" (id, name, slug, "createdAt") VALUES ($1, $1, $1, now())`,
      [orgId],
    );
    const { objectTypeRegistry } = await import("@cinatra-ai/objects/registry");
    objectTypeRegistry.register({
      type, category: "report", schema: z.record(z.string(), z.unknown()),
      lifecycle: { sources: ["agent", "user", "import"], mutableBy: ["agent", "user"] },
      renderers: { listRow: null, card: null, detail: null },
      isArtifact: { accepts: { file: { mimeTypes: ["*/*"] } } },
    });
  }, 120_000);

  afterAll(async () => {
    try {
      await client.query(`DELETE FROM public."organization" WHERE id = $1`, [orgId]);
      await client.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
    } finally {
      globalThis.__cinatraPostgresSchemaInitialized = priorInit;
      if (priorSchema === undefined) delete process.env.SUPABASE_SCHEMA;
      else process.env.SUPABASE_SCHEMA = priorSchema;
      await client.end();
    }
  });

  async function snapshot(id: string) {
    const { rows } = await client.query(
      `SELECT data, version::int, deleted_at::text FROM "${schema}".objects WHERE id = $1 AND org_id = $2`,
      [id, orgId],
    );
    expect(rows).toHaveLength(1);
    return rows[0];
  }

  it.each(cases)("$way / $person.userId / $scope", async ({ way, person, scope, allowed, run, ceiling }) => {
    const { handlers, objectIdForIdentity } = await import("@cinatra-ai/objects/mcp-handlers");
    const { upsertObjectAndEnqueue, softDeleteObject } = await import("@/lib/objects-store");
    const actor = {
      actorType: "human", source: run ? "a2a" : "ui", orgId, ...person,
      orgWriteAuthority: authority,
      ...(ceiling ? { oboCeiling: [{ tier: "organization" as const, id: orgId }] } : {}),
    } satisfies PrimitiveActorContext & { orgWriteAuthority: typeof authority };
    const request = (primitiveName: string, input: unknown) =>
      ({ primitiveName, actor, mode: "deterministic" as const, input });

    const data = {
      externalId: randomUUID(), artifactType: "file", title: "original",
      mime: "text/plain", size: 1, originKind: "upload",
    };
    const objectId = objectIdForIdentity(type, data, orgId)!;
    const seed = (title: string) => upsertObjectAndEnqueue({
      operation: "upsert",
      upsertInput: {
        id: objectId, type, orgId, data: { ...data, title },
        ownerLevel: "user", ownerId: owner.userId, visibility: "private", createdBy: owner.userId,
      },
    });
    let changeSetId = seed(data.title).changeSetId;
    if (way.endsWith("undo update") || way === "object_version_restore") {
      changeSetId = seed("changed").changeSetId;
    } else if (way.endsWith("undo deletion")) {
      changeSetId = softDeleteObject(objectId, { orgId }).changeSetId!;
    }
    // Change the current scope independently of the recorded event.
    const scopes: Record<string, (string | null)[]> = {
      opened: ["user", owner.userId, "organization", null],
      project: ["user", owner.userId, "private", "project-7766"],
      team: ["team", "team-7766", "team", null],
      organization: ["organization", orgId, "organization", null],
      transferred: ["user", "new-owner", "private", null],
      "unknown visibility": ["user", owner.userId, "legacy", null],
    };
    if (scopes[scope]) {
      await client.query(
        `UPDATE "${schema}".objects SET owner_level=$2, owner_id=$3, visibility=$4, project_id=$5 WHERE id=$1`,
        [objectId, ...scopes[scope]],
      );
    }
    const before = await snapshot(objectId);
    expect(before.deleted_at !== null).toBe(way.endsWith("undo deletion"));

    async function write() {
      if (way === "objects_update") {
        return handlers.objects_update(request(way, { objectId, data: { title: "new" } }));
      }
      if (way === "objects_delete") return handlers.objects_delete(request(way, { objectId }));
      if (way === "objects_save") {
        return handlers.objects_save(request(way, { typeHint: type, rawData: { ...data, title: "new" } }));
      }
      if (way.startsWith("artifact")) {
        const { kernelActorForRead } = await import("@/lib/authz/enforce-resource-access");
        const { readArtifactForMeaningWrite, tombstoneArtifact } = await import("@/lib/artifacts/artifact-service");
        const input = { artifactId: objectId, orgId, actor: kernelActorForRead(actor, orgId) };
        if (way === "artifact delete") return tombstoneArtifact({ ...input, auditActor: person.userId });
        const access = readArtifactForMeaningWrite(input);
        if (access.kind !== "ok") return access;
        const { assertSemanticType } = await import("@/lib/artifacts/semantic-assertion-store");
        return assertSemanticType({
          orgId, artifactId: objectId, extension: "@cinatra-ai/fixture", assertedBy: "user", principal: person.userId,
        });
      }
      if (way.startsWith("page")) {
        const { loadChangeSet, restoreChangeSet } = await import("@/lib/object-history");
        const { assertChangeSetRestoreAccess } = await import("@/lib/object-history/server-views");
        const loaded = loadChangeSet(changeSetId, { orgId })!;
        expect(loaded.events).toHaveLength(1);
        await assertChangeSetRestoreAccess(loaded.events, actor);
        return restoreChangeSet({
          changeSetId, authority, actor: { actorId: person.userId, actorKind: "user", orgId },
        });
      }
      const { createObjectHistoryPrimitiveHandlers } = await import(
        "../../../../packages/objects/src/mcp/object-history-handlers"
      );
      const history = createObjectHistoryPrimitiveHandlers();
      return way === "object_version_restore"
        ? history.object_version_restore(request(way, { objectId, targetVersion: 1 }))
        : history.change_set_undo(request("change_set_undo", { changeSetId }));
    }

    if (!allowed) {
      if (way === "artifact delete") {
        await expect(write()).rejects.toThrow(`artifact ${objectId} not found or not permitted`);
      } else if (way === "artifact type confirmation") {
        await expect(write()).resolves.toEqual({ kind: "not-found" });
      } else {
        await expect(write()).rejects.toMatchObject({ statusCode: 404, reason: "hidden", message: "Not found." });
      }
      expect(await snapshot(objectId)).toEqual(before);
      return;
    }

    const result = await write();
    if (way === "artifact type confirmation") expect(result).toMatchObject({ inserted: true });
    if (way === "objects_save") expect(result).toMatchObject({ objectId, isNew: false });
    const after = await snapshot(objectId);
    expect(after.version).toBe(before.version + 1);
    const deleted = way === "objects_delete" || way === "artifact delete" || way.endsWith("undo creation");
    expect(after.deleted_at !== null).toBe(deleted);
    const title = way === "objects_update" || way === "objects_save" ? "new" : "original";
    expect(after.data).toEqual({ ...data, title });
  }, 120_000);
});
