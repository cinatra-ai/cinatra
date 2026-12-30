/**
 * Whom the results of a run belong to, on a real database, when another run started
 * it: the place stored on the run, which can be narrower than the place its agent is
 * installed for. The stored places are composed by the function a start uses.
 */
import { randomUUID } from "node:crypto";
import { Client } from "pg";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import {
  composeOboCeilingChain,
  deriveOboCeilingChain,
  resourceWithinCeiling,
  type OboCeilingChain,
} from "@cinatra-ai/mcp-server/obo-ceiling";
import { isPlaceholderDbUrl } from "@/lib/test-support/placeholder-db-url";

const connectionString = process.env.SUPABASE_DB_URL ?? "";
const hasDb = connectionString !== "" && !isPlaceholderDbUrl(connectionString);
if (!hasDb && process.env.CINATRA_LIFECYCLE_C_W8_REALDB === "1") {
  throw new Error("Set SUPABASE_DB_URL to a scratch database for test:lifecycle-c-w8.");
}

const schema = `cinatra_test_started_${randomUUID().replaceAll("-", "")}`;
const orgId = "org-1";
type Owner = readonly [level: string, id: string];
const ORGANIZATION: Owner = ["organization", orgId];
const TEAM: Owner = ["team", "team-1"];
const PERSON: Owner = ["user", "person-1"];
const PROJECT: Owner = ["project", "project-1"];

const row = (ownerLevel: string, ownerId: string, visibility: string, projectId: string | null = null) =>
  ({ ownerLevel, ownerId, visibility, projectId });

function placeOf([ownerLevel, ownerId]: Owner, projectId: string | null = null): OboCeilingChain {
  const place = deriveOboCeilingChain({ ownerLevel, ownerId, orgId, projectId });
  if (!place) throw new Error("no place");
  return place;
}

describe.skipIf(!hasDb)("the results of a run that another run started (real DB)", () => {
  const db = new Client({ connectionString });
  let resolveRunScopeOwnership: typeof import("../run-artifact-materializer").resolveRunScopeOwnership;

  beforeAll(async () => {
    vi.stubEnv("SUPABASE_SCHEMA", schema);
    vi.stubGlobal("__cinatraPostgresSchemaInitialized", true);
    await db.connect();
    await db.query(`CREATE SCHEMA "${schema}"`);
    const { buildCreateStoreSchemaQueries } = await import("@/lib/drizzle-store");
    const { replayStoreSchema } = await import("@/lib/test-support/store-schema-replay");
    await replayStoreSchema(db, buildCreateStoreSchemaQueries(schema));
    ({ resolveRunScopeOwnership } = await import("../run-artifact-materializer"));
  });

  afterAll(async () => {
    await db.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`).catch(() => {});
    await db.end().catch(() => {});
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
  });

  async function ownershipOf(agent: Owner, place: OboCeilingChain | null, projectId: string | null = null) {
    const templateId = randomUUID();
    const runId = randomUUID();
    await db.query(
      `INSERT INTO "${schema}".agent_templates
         (id, org_id, name, source_nl, compiled_plan, input_schema, approval_policy, package_name, owner_level, owner_id)
       VALUES ($1, $2, $1, '', '[]', '{}', 'auto', $3, $4, $5)`,
      [templateId, orgId, `@fixture/agent-${templateId}`, ...agent],
    );
    await db.query(
      `INSERT INTO "${schema}".agent_runs (id, template_id, org_id, input_params, status, project_id, obo_ceiling)
       VALUES ($1, $2, $3, '{}', 'completed', $4, $5)`,
      [runId, templateId, orgId, projectId, place && JSON.stringify(place)],
    );
    return resolveRunScopeOwnership({ templateId, runId, orgId });
  }

  it.each([
    ["an organization agent, by a run of a team", ORGANIZATION, TEAM, row("team", "team-1", "team")],
    ["an organization agent, by a personal run", ORGANIZATION, PERSON, row("user", "person-1", "private")],
    ["an organization agent, by a run of a project", ORGANIZATION, PROJECT, row("organization", orgId, "private", "project-1")],
    ["a team agent, by a personal run", TEAM, PERSON, row("user", "person-1", "private")],
    ["a personal agent, by a run of its team", PERSON, TEAM, row("user", "person-1", "private")],
    ["a team agent, by a run of a project", TEAM, PROJECT, row("team", "team-1", "team", "project-1")],
    ["a team agent, by a run of the organization", TEAM, ORGANIZATION, row("team", "team-1", "team")],
  ] as const)("belong to the narrower place: %s", async (_case, agent, starter, expected) => {
    const composed = composeOboCeilingChain(placeOf(starter), placeOf(agent), [
      { narrower: { tier: "user", id: "person-1" }, wider: { tier: "team", id: "team-1" } },
    ]);
    if (!composed.ok) throw new Error(composed.reason);
    const result = await ownershipOf(agent, composed.chain);
    expect(result).toEqual(expected);
    // So the run can read them back.
    const owner = { tier: result.ownerLevel, id: result.ownerId };
    expect(resourceWithinCeiling({ orgId, owner, projectId: result.projectId }, composed.chain)).toBe(true);
  });

  it("leave a run that a person started in a project as it was", async () => {
    expect(await ownershipOf(ORGANIZATION, placeOf(ORGANIZATION, "project-1"), "project-1"))
      .toEqual(row("organization", orgId, "organization", "project-1"));
  });

  it("follow the agent when the run stores no place", async () => {
    expect(await ownershipOf(TEAM, null)).toEqual(row("team", "team-1", "team"));
  });
});
