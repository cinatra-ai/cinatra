/**
 * The artifact tools and the memory promotion tool keep to the place of the run, on
 * a real database: a run lists, reads and changes only rows of the place it carries,
 * the rows that only its own team or project may see included. A call outside a run
 * is as it was.
 *
 * The tools are the registered ones, called inside a request frame with the limit the
 * transport sets for a run. Three seams: the transport package is replaced by its
 * AsyncLocalStorage alone, the teams and projects of the starter are given here
 * instead of read from the login tables, and the registry of extension types is not
 * filled, because the rows carry the generic artifact type.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { Client } from "pg";
import { isPlaceholderDbUrl } from "@/lib/test-support/placeholder-db-url";
import { MEMORY_CONCEPT_TYPE_ID } from "@/lib/objects/memory-row-promotion";

vi.mock("@/lib/database", async () => {
  const cfg = await import("@/lib/postgres-config");
  return {
    readChatThreadForClassifier: () => null,
    readMetadataValueFromDatabase: (_key: string, fallback: unknown) => fallback,
    writeMetadataValueToDatabase: () => {},
    getPostgresConnectionString: cfg.getPostgresConnectionString,
    postgresSchema: cfg.postgresSchema,
    ensurePostgresSchema: () => {},
  };
});
vi.mock("@/lib/postgres-schema-init", () => ({ ensurePostgresSchema: () => {} }));
vi.mock("@cinatra-ai/mcp-server", async () => {
  const { AsyncLocalStorage } = await import("node:async_hooks");
  return { mcpRequestContextStorage: new AsyncLocalStorage() };
});
vi.mock("@/lib/auth-session", () => ({
  resolveActorGrantsForUserInOrg: async () => ({
    teamIds: ["team-a", "team-b"],
    projectGrants: [{ projectId: "project-p", effectiveRole: "read", accessSource: "user" }],
  }),
}));
vi.mock("@/lib/register-all-object-types", () => ({ registerAllObjectTypes: () => {} }));

const DB_URL = process.env.SUPABASE_DB_URL ?? "";
const HAS_REAL_DB = DB_URL !== "" && !isPlaceholderDbUrl(DB_URL);
if (process.env.CINATRA_LIFECYCLE_C_W6_REALDB && !HAS_REAL_DB) {
  throw new Error("this tier needs a real database: set SUPABASE_DB_URL");
}
/** The scratch schema of this suite, never the one of the environment. The modules under test read the
 *  variable when they load, so it is set before the imports. */
const SCHEMA = vi.hoisted(() => (process.env.SUPABASE_SCHEMA = "cinatra_test_place_of_run_7659"));

const ORG = "org-place";
const STARTER = "user-starter";
const TEAM_A = "team-a";
const TEAM_B = "team-b";
const PROJECT = "project-p";
const WORKSPACE = "workspace-1";
const ARTIFACT_TYPE = "@cinatra-ai/artifact:object";

/** The "only" rows are open to nobody but the members of that team or project. The starter is one of both teams and of the project. */
const ROWS = {
  "team A": { ownerLevel: "team", ownerId: TEAM_A, visibility: "organization", projectId: null },
  "team B": { ownerLevel: "team", ownerId: TEAM_B, visibility: "organization", projectId: null },
  organization: { ownerLevel: "organization", ownerId: ORG, visibility: "organization", projectId: null },
  workspace: { ownerLevel: "workspace", ownerId: WORKSPACE, visibility: "public", projectId: null },
  project: { ownerLevel: "organization", ownerId: ORG, visibility: "organization", projectId: PROJECT },
  "only team A": { ownerLevel: "team", ownerId: TEAM_A, visibility: "team", projectId: null },
  "only team B": { ownerLevel: "team", ownerId: TEAM_B, visibility: "team", projectId: null },
  "only project": { ownerLevel: "organization", ownerId: ORG, visibility: "private", projectId: PROJECT },
  "starter's own": { ownerLevel: "user", ownerId: STARTER, visibility: "private", projectId: null },
  "another person's": { ownerLevel: "user", ownerId: "user-other", visibility: "private", projectId: null },
} as const;
type RowName = keyof typeof ROWS;
const NAMES = Object.keys(ROWS) as RowName[];
/** With the starter's own private row. */
const OPEN_TO_THE_ORGANIZATION = NAMES.filter((name) => name !== "another person's" && !name.startsWith("only "));

const person = { orgId: ORG, userId: STARTER, orgRole: "member", platformRole: "member" };
const floor = { tier: "organization", id: ORG };
const runOf = (...place: Array<{ tier: string; id: string }>) => ({
  ...person,
  runId: "run-1",
  oboCeiling: [...place, floor],
});
const TEAM_RUN = runOf({ tier: "team", id: TEAM_A });
const PERSONAL_RUN = runOf({ tier: "user", id: STARTER });

const PLACES: Array<[string, Record<string, unknown>, RowName[]]> = [
  ["a call outside a run", person, OPEN_TO_THE_ORGANIZATION],
  ["a run of the organization", runOf(), OPEN_TO_THE_ORGANIZATION],
  ["a run of team A", TEAM_RUN, ["team A", "only team A"]],
  ["a run of the project", runOf({ tier: "project", id: PROJECT }), ["project", "only project"]],
  ["a run of the workspace", runOf({ tier: "workspace", id: WORKSPACE }), ["workspace"]],
  ["a personal run", PERSONAL_RUN, ["starter's own"]],
];

type Result = Record<string, unknown>;
type Handler = (input: unknown) => Promise<{ structuredContent: Result }>;

describe.skipIf(!HAS_REAL_DB)("the artifact tools keep to the place of the run (real DB)", () => {
  let client: Client;
  let frames: { run<T>(store: unknown, call: () => T): T };
  const tools = new Map<string, Handler>();

  const artifact = (name: RowName) => `artifact ${name}`;
  const memory = (name: RowName) => `memory ${name}`;

  async function call(frame: Record<string, unknown>, tool: string, input: unknown): Promise<Result> {
    const handler = tools.get(tool);
    if (!handler) throw new Error(`no tool ${tool}`);
    return (await frames.run(frame, () => handler(input))).structuredContent;
  }
  /** The rows for which the call answers and is not refused as missing. */
  async function answered(ask: (name: RowName) => Promise<unknown>): Promise<RowName[]> {
    const names: RowName[] = [];
    for (const name of NAMES) {
      try {
        await ask(name);
        names.push(name);
      } catch (error) {
        expect(String((error as Error).message)).toMatch(/not found/i);
      }
    }
    return names;
  }
  const liveArtifacts = async () =>
    (await client.query(`SELECT id FROM "${SCHEMA}"."objects" WHERE type = $1 AND deleted_at IS NULL`, [ARTIFACT_TYPE]))
      .rows.map((row: { id: string }) => row.id);

  beforeAll(async () => {
    const { postgresSchema } = await import("@/lib/postgres-config");
    if (postgresSchema !== SCHEMA) {
      throw new Error(`this suite builds and drops ${SCHEMA}, but the tools would use ${postgresSchema}`);
    }
    client = new Client({ connectionString: DB_URL });
    await client.connect();
    await client.query(`DROP SCHEMA IF EXISTS "${SCHEMA}" CASCADE`);
    await client.query(`CREATE SCHEMA "${SCHEMA}"`);
    const { buildCreateStoreSchemaQueries } = await import("@/lib/drizzle-store");
    const { replayStoreSchema } = await import("@/lib/test-support/store-schema-replay");
    await replayStoreSchema(client, buildCreateStoreSchemaQueries(SCHEMA));

    const server = { registerTool: (name: string, _meta: unknown, handler: Handler) => void tools.set(name, handler) };
    (await import("@/lib/artifacts/mcp")).registerArtifactPrimitives(server as never);
    (await import("@/lib/memory/mcp")).registerMemoryPromotionPrimitives(server as never);
    ({ mcpRequestContextStorage: frames } = (await import("@cinatra-ai/mcp-server")) as unknown as {
      mcpRequestContextStorage: typeof frames;
    });
  });

  beforeEach(async () => {
    await client.query(`DELETE FROM "${SCHEMA}"."objects"`);
    for (const name of NAMES) {
      const row = ROWS[name];
      for (const [id, type] of [[artifact(name), ARTIFACT_TYPE], [memory(name), MEMORY_CONCEPT_TYPE_ID]]) {
        await client.query(
          `INSERT INTO "${SCHEMA}"."objects"
             (id, type, data, org_id, owner_level, owner_id, visibility, project_id, version)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, 1)`,
          [id, type, JSON.stringify({ title: name }), ORG, row.ownerLevel, row.ownerId, row.visibility, row.projectId],
        );
      }
    }
  });

  afterAll(async () => {
    await client?.query(`DROP SCHEMA IF EXISTS "${SCHEMA}" CASCADE`).catch(() => {});
    await client?.end().catch(() => {});
  });

  it.each(PLACES)("%s lists and reads the rows of its place", async (_place, frame, expected) => {
    const ids = expected.map(artifact).sort();
    const listed = (await call(frame, "artifacts_list", { limit: 100 })) as { artifacts: Array<{ artifactId: string }> };
    expect(listed.artifacts.map((row) => row.artifactId).sort()).toEqual(ids);

    for (const tool of ["artifacts_get", "artifact_assertion_list", "artifact_representation_list"]) {
      expect(await answered((name) => call(frame, tool, { artifactId: artifact(name) })), tool).toEqual(expected);
    }
  });

  it("a run of team A that an administrator started deletes only a row of team A", async () => {
    const admin = { orgRole: "org_admin", userId: "user-admin" };
    expect(await answered((name) => call({ ...TEAM_RUN, ...admin }, "artifacts_tombstone", { artifactId: artifact(name) })))
      .toEqual(["team A", "only team A"]);
    expect((await liveArtifacts()).sort()).toEqual(NAMES.filter((name) => !name.endsWith("team A")).map(artifact).sort());

    // The same administrator outside a run still deletes the organization's row.
    await call({ ...person, ...admin }, "artifacts_tombstone", { artifactId: artifact("organization") });
    expect(await liveArtifacts()).not.toContain(artifact("organization"));
  });

  it.each([
    ["artifact_promote_request", (name: RowName) => ({ artifactId: artifact(name) })],
    ["memory_promote_request", (name: RowName) => ({ memoryId: memory(name) })],
  ] as const)("%s finds only a row of the place of the run", async (tool, target) => {
    const ask = async (frame: Record<string, unknown>, name: RowName) => {
      const answer = await call(frame, tool, { ...target(name), toVisibility: "organization" });
      return answer.ok ? "requested" : answer.code;
    };
    const inTeamRun: Record<string, unknown> = {};
    for (const name of NAMES) inTeamRun[name] = await ask(TEAM_RUN, name);
    expect(inTeamRun).toEqual({
      ...Object.fromEntries(NAMES.map((name) => [name, "not_found"])),
      // Found, and refused only because the organization sees it already.
      "team A": "narrowing",
      "only team A": "requested",
    });
    expect(await ask(PERSONAL_RUN, "starter's own")).toBe("requested");
  });
});
