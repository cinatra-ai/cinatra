/**
 * The object tools find the rows that only the team of a run may see, on a real
 * database. The tools are the registered ones, called inside a request frame with the
 * place the transport sets for a run. Three seams: the transport package is replaced
 * by its AsyncLocalStorage alone, the teams of the person are given here instead of
 * read from the login tables, and the registry of extension types is not filled.
 */
import { Client } from "pg";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { isPlaceholderDbUrl } from "@/lib/test-support/placeholder-db-url";

vi.mock("@/lib/postgres-schema-init", () => ({ ensurePostgresSchema: () => {} }));
vi.mock("@/lib/register-all-object-types", () => ({ registerAllObjectTypes: () => {} }));
vi.mock("@cinatra-ai/mcp-server", async () => {
  const { AsyncLocalStorage } = await import("node:async_hooks");
  return { mcpRequestContextStorage: new AsyncLocalStorage() };
});
vi.mock("@/lib/auth-session", () => ({
  resolveActorGrantsForUserInOrg: async () => ({ teamIds: ["team-a", "team-b"], projectGrants: [] }),
}));

const connectionString = process.env.SUPABASE_DB_URL ?? "";
const hasDb = connectionString !== "" && !isPlaceholderDbUrl(connectionString);
if (!hasDb && process.env.CINATRA_EXTENSION_TABLES_REALDB === "1") {
  throw new Error("this tier needs a real database: set SUPABASE_DB_URL");
}
/** The scratch schema of this suite, never the one of the environment. The modules under test read the
 *  variable when they load, so it is set before the imports. */
const SCHEMA = vi.hoisted(() => (process.env.SUPABASE_SCHEMA = "cinatra_test_object_team_7659"));

const ORG = "org-1";
const TYPE = "@cinatra-ai/artifact:object";
const ROWS = [
  ["team A", "team", "team-a", "team"],
  ["team B", "team", "team-b", "team"],
  ["organization", "organization", ORG, "organization"],
] as const;

const person = { orgId: ORG, userId: "person-1", orgRole: "member", platformRole: "member" };
const floor = { tier: "organization", id: ORG };
const TEAM_A_RUN = { ...person, runId: "run-1", oboCeiling: [{ tier: "team", id: "team-a" }, floor] };

type Handler = (input: unknown) => Promise<{ structuredContent: Record<string, unknown> }>;

describe.skipIf(!hasDb)("the object tools and the team of a run (real DB)", () => {
  const db = new Client({ connectionString });
  const tools = new Map<string, Handler>();
  let frames: { run<T>(store: unknown, call: () => T): T };

  const call = async (frame: unknown, tool: string, input: unknown) =>
    (await frames.run(frame, () => tools.get(tool)!(input))).structuredContent;
  const listed = async (frame: unknown) =>
    ((await call(frame, "objects_list", { type: TYPE, limit: 50 })) as { items: Array<{ id: string }> }).items
      .map((item) => item.id).sort();

  beforeAll(async () => {
    const { postgresSchema } = await import("@/lib/postgres-config");
    if (postgresSchema !== SCHEMA) throw new Error(`this suite drops ${SCHEMA}, but the tools would use ${postgresSchema}`);
    (globalThis as Record<string, unknown>).__cinatraPostgresSchemaInitialized = true;
    await db.connect();
    await db.query(`DROP SCHEMA IF EXISTS "${SCHEMA}" CASCADE`);
    await db.query(`CREATE SCHEMA "${SCHEMA}"`);
    const { buildCreateStoreSchemaQueries } = await import("@/lib/drizzle-store");
    const { replayStoreSchema } = await import("@/lib/test-support/store-schema-replay");
    await replayStoreSchema(db, buildCreateStoreSchemaQueries(SCHEMA));
    for (const [id, level, owner, visibility] of ROWS) {
      await db.query(
        `INSERT INTO "${SCHEMA}".objects (id, type, data, org_id, owner_level, owner_id, visibility, version)
         VALUES ($1, $2, '{}', $3, $4, $5, $6, 1)`,
        [id, TYPE, ORG, level, owner, visibility],
      );
    }
    const { registerObjectsPrimitives } = await import("@cinatra-ai/objects");
    registerObjectsPrimitives({ registerTool: (name: string, _meta: unknown, handler: Handler) => tools.set(name, handler) } as never);
    ({ mcpRequestContextStorage: frames } = (await import("@cinatra-ai/mcp-server")) as never);
  });

  afterAll(async () => {
    await db.query(`DROP SCHEMA IF EXISTS "${SCHEMA}" CASCADE`).catch(() => {});
    await db.end().catch(() => {});
  });

  it("a run of team A lists and reads the row that only team A may see and the one open to the organization, and not that of team B", async () => {
    expect(await listed(TEAM_A_RUN)).toEqual(["organization", "team A"]);
    expect(await call(TEAM_A_RUN, "objects_get", { objectId: "team A" })).toMatchObject({ object: { id: "team A" } });
    expect(await call(TEAM_A_RUN, "objects_get", { objectId: "organization" })).toMatchObject({ object: { id: "organization" } });
    expect(await call(TEAM_A_RUN, "objects_get", { objectId: "team B" })).toEqual({ object: null });
  });

  it.each([
    ["a call outside a run", person],
    ["a run of the organization", { ...person, runId: "run-1", oboCeiling: [floor] }],
  ])("%s lists what it listed before", async (_case, frame) => {
    expect(await listed(frame)).toEqual(["organization"]);
  });
});
