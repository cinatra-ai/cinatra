// A record of a tool's result in a real database: saved by the host, read back by
// objects_get through the store's own row filter and the access check.
import { randomUUID } from "node:crypto";
import { Client } from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { isPlaceholderDbUrl } from "@/lib/test-support/placeholder-db-url";

// The sign-in module the save road loads wants a secret to be set.
vi.hoisted(() => {
  process.env.BETTER_AUTH_SECRET ??= "made-up-secret-for-this-test-only-0123456789";
});
vi.mock("server-only", () => ({}));

vi.mock("@/lib/database", async (importOriginal) => {
  const real = await importOriginal<Record<string, unknown>>();
  // No stored connection exists here: every reader of one answers none.
  const none = Object.keys(real).filter((name) => /^read\w+ConnectionFromDatabase$/.test(name));
  return {
    ...real,
    ...Object.fromEntries(none.map((name) => [name, () => null])),
    readConnectorConfigFromDatabase: (_key: string, fallback: unknown) => fallback,
    readChatThreadForClassifier: () => null,
    readMetadataValueFromDatabase: (_key: string, fallback: unknown) => fallback,
    writeMetadataValueToDatabase: () => {},
    ensurePostgresSchema: () => {},
    getPostgresConnectionString: () => process.env.SUPABASE_DB_URL ?? "",
    get postgresSchema() {
      return process.env.SUPABASE_SCHEMA ?? "public";
    },
  };
});
/** The install records the host reads. */
let installed: Array<Record<string, unknown>> = [];
vi.mock("../../../../packages/objects/src/classifier", () => ({
  classifyObject: async (rawData: Record<string, unknown>, typeHint?: string) => ({
    type: typeHint ?? "@example/records:none", confidence: 0.9, isNewType: false, normalizedData: { ...rawData },
    inferredTypeName: null, inferredCategory: null, canonicalKeys: null,
  }),
}));
vi.mock("../../../../packages/objects/src/graphiti-client", () => ({
  searchNodes: async () => ({ nodes: [] }),
  identityHashToUuid: (hash: string, group: string) => "obj-" + group + "-" + hash,
}));
vi.mock("@/lib/objects/claim-activation-gate", () => ({
  assertActivatedTypePayloadValid: () => {},
  typeHasActiveDedicatedClaim: async () => true,
}));
vi.mock("@/lib/objects/draftable-lock-gate", () => ({ assertDraftableWriteAllowed: async () => {} }));
vi.mock("@/lib/auth-session", () => ({
  resolveOrgRoleForUser: async () => "member",
  resolveActorGrantsForUserInOrg: async (userId: string, orgId: string) => ({
    orgRole: orgId === "org-1" && ["user-1", "user-2"].includes(userId) ? "member" : undefined,
    projectGrants: [],
    teamIds: [],
  }),
  getActorContext: async () => undefined,
}));

vi.mock("@/lib/artifacts/ensure-artifact-registry", () => ({
  ensureArtifactTypesRegisteredWithStore: async () => {},
}));
vi.mock("@cinatra-ai/extensions/canonical-store", () => ({
  readInstalledExtensionInOneReading: async (id: string) => installed.find((r) => r.id === id) ?? null,
  readInstalledExtensionsByPackageName: async (name: string) => installed.filter((r) => r.packageName === name),
}));
vi.mock("@/lib/generated/extensions.server", () => ({
  STATIC_EXTENSION_RECORDS: [{ packageName: "@example/connector", version: "1.0.0" }],
  GENERATED_EXTENSION_SERVER_ENTRIES: {},
  GENERATED_CONNECTOR_CONNECTION_DECLARATIONS: {},
}));
vi.mock("@/lib/objects/artifact-claim-store", () => ({
  readArtifactTypeClaimsForOrg: (org: string) => org !== "org-1" ? [] : [
    { objectTypeId: "@example/records:draft", extensionPackage: "@example/records", organizationId: null, claimKind: "dedicated" },
    {
      objectTypeId: "@example/records:sent",
      extensionPackage: "@example/records",
      organizationId: null,
      claimKind: "dedicated",
    },
  ],
}));
vi.mock("@cinatra-ai/objects/claims", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  resolveClaimWinner: (claims: Array<{ objectTypeId: string }>, asked: { objectTypeId: string }) =>
    claims.find((claim) => claim.objectTypeId === asked.objectTypeId) ?? null,
}));

import { mcpRequestContextStorage } from "@cinatra-ai/mcp-server/request-context";

import { createObjectsPrimitiveHandlers } from "../../../../packages/objects/src/mcp/handlers";
import { actorContextToObjectsEnvelope } from "../../../../packages/objects/src/objects-actor-envelope";

import { objectTypeRegistry } from "../../../../packages/objects/src/registry";

import { registerParsedArtifactManifest } from "../../../../packages/objects/src/integration/register-artifact-extensions";

import { extensionMcpRegistry, registerExtensionMcpTool } from "@/lib/extension-mcp-registry";

const TYPE = "@example/records:sent";
let note = "first";

const person = (userId: string) => ({ userId, organizationId: "org-1" });

async function call(userId: string) {
  extensionMcpRegistry._clearForTests();
  registerExtensionMcpTool("@example/connector", {
    name: "example_send",
    handler: async () => ({ record: { key: "k-1", note } }),
    records: { typeId: TYPE, resultField: "record" },
  } as never, { resolvedVersion: "1.0.0", installId: "iext-1", declaredDependencies: [{ packageName: "@example/records", kind: "artifact" }] });
  const handler = extensionMcpRegistry.listAll()[0]!.handler;
  await mcpRequestContextStorage.run({ orgId: "org-frame", userId: "frame-user", personOfCall: person(userId) } as never, () => handler({}));
}
/** The read by id, as a member of the organisation asks it. */
const read = (userId: string, objectId: string) =>
  createObjectsPrimitiveHandlers()["objects_get"]({
    primitiveName: "objects_get",
    input: { objectId },
    actor: actorContextToObjectsEnvelope({
      principalType: "HumanUser", principalId: userId, organizationId: "org-1", orgRole: "member",
      authSource: "worker", policyVersion: "v1",
    } as never),
    mode: "agentic",
  } as never) as Promise<{ object: unknown }>;

const SCHEMA = "cinatra_test_tool_records";
const DB_URL = process.env.SUPABASE_DB_URL ?? "";
const HAS_REAL_DB = DB_URL !== "" && !isPlaceholderDbUrl(DB_URL);

/** The type as an artifact pack declares it: its manifest, read by the artifact bridge. */
const declare = () =>
  registerParsedArtifactManifest(
    {
      accepts: { file: { mimeTypes: ["text/markdown"] } },
      objectTypes: [{
        type: TYPE,
        claim: "dedicated",
        schema: {
          type: "object",
          properties: { key: { type: "string" }, note: { type: "string" } },
          required: ["note"],
          "x-cinatra-identity": ["key"],
        },
      }],
    },
    "@example/records",
  );

beforeEach(() => {
  note = randomUUID();
  installed = [{
    id: "iext-1", packageName: "@example/connector", organizationId: null, version: "1.0.0", status: "active",
    dependencies: [{ packageName: "@example/records", kind: "artifact" }], source: { type: "verdaccio", version: "1.0.0" },
  }];
  objectTypeRegistry.removeByPackage("@example/records");
  declare();
  vi.spyOn(console, "warn").mockImplementation(() => {}).mockClear();
});

describe.skipIf(!HAS_REAL_DB)("a record of a tool's result (real database)", () => {
  let client: Client;
  let priorSchema: string | undefined;

  beforeAll(async () => {
    priorSchema = process.env.SUPABASE_SCHEMA;
    process.env.SUPABASE_SCHEMA = SCHEMA;
    client = new Client({ connectionString: DB_URL });
    await client.connect();
    await client.query('DROP SCHEMA IF EXISTS "' + SCHEMA + '" CASCADE');
    const { buildCreateStoreSchemaQueries } = await import("@/lib/drizzle-store");
    const { replayStoreSchema } = await import("@/lib/test-support/store-schema-replay");
    await replayStoreSchema(client, buildCreateStoreSchemaQueries(SCHEMA));
    (globalThis as { __cinatraPostgresSchemaInitialized?: boolean }).__cinatraPostgresSchemaInitialized = true;
  });

  afterAll(async () => {
    await client?.query('DROP SCHEMA IF EXISTS "' + SCHEMA + '" CASCADE').catch(() => {});
    await client?.end().catch(() => {});
    delete (globalThis as { __cinatraPostgresSchemaInitialized?: boolean }).__cinatraPostgresSchemaInitialized;
    if (priorSchema === undefined) delete process.env.SUPABASE_SCHEMA;
    else process.env.SUPABASE_SCHEMA = priorSchema;
  });

  it("is read by its person and shown to no second person of the organisation", async () => {
    await call("user-1");
    expect(console.warn).not.toHaveBeenCalled();
    const stored = await client.query('SELECT id, type, created_by, owner_level, owner_id, visibility FROM "' + SCHEMA + '".objects');
    expect(stored.rows.map((r) => [r.type, r.created_by, r.owner_level, r.owner_id, r.visibility])).toEqual([[TYPE, "user-1", "user", "user-1", "private"]]);
    expect((await read("user-1", stored.rows[0].id)).object).toMatchObject({ id: stored.rows[0].id, type: TYPE });
    expect((await read("user-2", stored.rows[0].id)).object).toBeNull();
  });

  it("keeps the run, the agent and the versions of a record that a later call writes again", async () => {
    await call("user-1");
    const table = '"' + SCHEMA + '".objects';
    await client.query("UPDATE " + table + " SET source = 'agent', run_id = 'run-1', agent_id = 'agent-1', package_version = '1.2.3', agent_spec_version = '4'");
    note = "second";
    await call("user-1");
    expect(console.warn).not.toHaveBeenCalled();
    const rows = await client.query("SELECT type, created_by, owner_id, source, run_id, agent_id, package_version, agent_spec_version, data->>'note' AS note FROM " + table);
    expect(rows.rows).toEqual([
      { type: TYPE, created_by: "user-1", owner_id: "user-1", source: "agent", run_id: "run-1", agent_id: "agent-1", package_version: "1.2.3", agent_spec_version: "4", note: "second" },
    ]);
  });
});
