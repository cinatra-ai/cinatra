// cinatra#7661 — run ownership through both coordinator creation paths.
import { randomUUID } from "node:crypto";
import { Client } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { launchAgentRun } from "@cinatra-ai/agents/lifecycle-coordinator";
import { buildCreateStoreSchemaQueries } from "@/lib/drizzle-store";
import { isPlaceholderDbUrl } from "@/lib/test-support/placeholder-db-url";
import { replayStoreSchema } from "@/lib/test-support/store-schema-replay";

const url = process.env.SUPABASE_DB_URL ?? "";
const live = Boolean(url) && !isPlaceholderDbUrl(url);
if (!live && process.env.CINATRA_NAMED_AGENT_START_REALDB === "1") {
  throw new Error("test:named-agent-start requires a live SUPABASE_DB_URL");
}

const schema = "cinatra_x2935";
const db = new Client({ connectionString: url });
const org = randomUUID();
const otherOrg = randomUUID();
const starter = randomUUID();
// Later issues in the epic add reads as the project member and admin.
const projectMember = randomUUID();
const admin = randomUUID();
const team = randomUUID();
const otherTeam = randomUUID();
const project = randomUUID();
const otherProject = randomUUID();
const installations = { organization: org, team, project, user: starter };
type Level = keyof typeof installations;
const templateId = (level: Level, adminsOnly: boolean) => `run-owner-${level}-${adminsOnly ? "admin" : "member"}`;

// scripts/apply-public-schema.mjs provisions the database.
async function setup() {
  await db.connect();
  await db.query(`
    DROP SCHEMA IF EXISTS ${schema} CASCADE;
    CREATE SCHEMA ${schema};
  `);
  await replayStoreSchema(db, buildCreateStoreSchemaQueries(schema), { additionalHeads: ["DO $$ "] });
  for (const id of [org, otherOrg]) {
    await db.query(`INSERT INTO public.organization (id, name, slug, "createdAt") VALUES ($1, $1, $1, now())`, [id]);
  }
  for (const id of [starter, projectMember, admin]) {
    await db.query(
      `INSERT INTO public."user" (id, username, name, email, "emailVerified", role, "createdAt", "updatedAt")
       VALUES ($1, $1, $1, $1, false, $2, now(), now())`, [id, id === admin ? "admin" : "user"],
    );
    await db.query(
      `INSERT INTO public.member (id, "userId", "organizationId", role, "createdAt")
       VALUES ($1, $2, $3, 'member', now())`, [randomUUID(), id, org],
    );
  }
  for (const id of [team, otherTeam]) {
    await db.query(
      `INSERT INTO public.team (id, name, slug, "organizationId", "createdAt") VALUES ($1, $1, $1, $2, now())`, [id, org],
    );
    await db.query(
      `INSERT INTO public."teamMember" (id, "teamId", "userId", role) VALUES ($1, $2, $3, 'member')`, [randomUUID(), id, starter],
    );
  }
  for (const id of [project, otherProject]) {
    await db.query(
      `INSERT INTO ${schema}.projects (id, name, slug, owner_level, owner_id, organization_id)
       VALUES ($1, $1, $1, 'user', $2, $3)`, [id, starter, org],
    );
    await db.query(
      `INSERT INTO ${schema}.project_access (project_id, principal_level, principal_id, role, granted_by)
       VALUES ($1, 'user', $2, 'read', $3)`, [id, projectMember, starter],
    );
  }
  for (const level of Object.keys(installations) as Level[]) {
    for (const adminsOnly of [false, true]) {
      const policy = {
        runListVisibility: ["owner"],
        runDataVisibility: adminsOnly ? ["admin"] : ["owner", "admin"],
        runExecuteVisibility: ["org"],
        allowRunSharing: false,
      };
      await db.query(
        `INSERT INTO ${schema}.agent_templates
          (id, name, package_name, source_nl, compiled_plan, input_schema, approval_policy,
           org_id, owner_level, owner_id, agent_auth_policy)
         VALUES ($1, $1, '@fixture/' || $1, $1, '{"steps":[]}', '{"type":"object"}', '{"steps":[]}', $2, $3, $4, $5)`,
        [templateId(level, adminsOnly), org, level, installations[level], JSON.stringify(policy)],
      );
    }
  }
}

async function start(level: Level, launchScopeAnchor: unknown, adminsOnly = false, pending = false) {
  const input = { orgId: org, runBy: starter, templateId: templateId(level, adminsOnly), inputParams: {} };
  const { carrier } = await launchAgentRun({
    producer: pending ? "run_page_pending" : "run_page_create_and_trigger",
    frame: { actorType: "human", source: "ui", userId: starter, orgId: org },
    launchScopeAnchor,
    create: pending
      ? { kind: "pre_dispatch", input }
      : { kind: "full", input: { ...input, id: randomUUID() } },
    dispatch: pending
      ? { kind: "await_trigger", why: "inspect the pending row" }
      : { kind: "caller_dispatches", why: "inspect the queued row" },
  });
  if (carrier.kind !== "run") throw new Error("Expected a run");
  const { rows } = await db.query(
    `SELECT owner_level, owner_id, limit_level, limit_id, obo_ceiling FROM ${schema}.agent_runs WHERE id = $1`,
    [carrier.run.id],
  );
  expect(rows).toHaveLength(1);
  return rows[0];
}

const workspace = { v: 1, kind: "workspace" };
const organization = { v: 1, kind: "organization", id: otherOrg };
const fromTeam = { v: 1, kind: "team", id: team };
const fromProject = { v: 1, kind: "project", id: project };
const user = { v: 1, kind: "user", id: starter };

describe.skipIf(!live)("stored run ownership", () => {
  beforeAll(async () => {
    expect(process.env.SUPABASE_SCHEMA).toBe(schema);
    await setup();
  });

  afterAll(async () => {
    if (process.env.SUPABASE_SCHEMA !== schema) return;
    try {
      await db.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
      await db.query('DELETE FROM public."teamMember" WHERE "teamId" IN ($1, $2)', [team, otherTeam]);
      await db.query("DELETE FROM public.team WHERE id IN ($1, $2)", [team, otherTeam]);
      await db.query('DELETE FROM public.member WHERE "organizationId" = $1', [org]);
      await db.query('DELETE FROM public."user" WHERE id IN ($1, $2, $3)', [starter, projectMember, admin]);
      await db.query("DELETE FROM public.organization WHERE id IN ($1, $2)", [org, otherOrg]);
    } finally {
      await db.end();
    }
  });

  const cases = [
    ["organization", workspace, "organization", org],
    ["organization", organization, "organization", org],
    ["organization", fromTeam, "team", team],
    ["organization", fromProject, "project", project],
    ["organization", user, "user", starter],
    ["team", workspace, "team", team],
    ["team", organization, "team", team],
    ["team", fromTeam, "team", team],
    ["team", { ...fromTeam, id: otherTeam }, "team", team],
    ["team", fromProject, "project", project, "team", team],
    ["team", user, "user", starter],
    ["project", workspace, "project", project],
    ["project", organization, "project", project],
    ["project", fromTeam, "project", project],
    ["project", fromProject, "project", project],
    ["project", { ...fromProject, id: otherProject }, "project", project],
    ["project", user, "user", starter],
    ["user", workspace, "user", starter],
    ["user", organization, "user", starter],
    ["user", fromTeam, "user", starter],
    ["user", fromProject, "user", starter],
    ["user", { ...user, id: projectMember }, "user", starter],
  ] as const;

  for (const [level, place, owner_level, owner_id, limit_level = null, limit_id = null] of cases) {
    const other = "id" in place && (place.id === otherTeam || place.id === otherProject);
    it(`${level} from ${other ? "another " : ""}${place.kind}`, async () => {
      expect(await start(level, place)).toMatchObject({ owner_level, owner_id, limit_level, limit_id });
    });
  }

  for (const [level, place, owner_level, owner_id] of [
    ["organization", fromTeam, "team", team],
    ["team", workspace, "team", team],
    ["team", fromProject, "project", project],
    ["project", user, "user", starter],
    ["user", fromProject, "user", starter],
  ] as const) {
    it(`stores admins only for ${level} from ${place.kind} before dispatch`, async () => {
      expect(await start(level, place, true, true)).toMatchObject({
        owner_level, owner_id, limit_level: "workspace_admins", limit_id: null,
      });
    });
  }

  it("keeps the same OBO ceiling without a start place", async () => {
    const anchored = await start("team", fromProject, false, true);
    expect(anchored).toMatchObject({
      owner_level: "project", owner_id: project, limit_level: "team", limit_id: team,
    });
    expect(anchored.obo_ceiling).not.toBeNull();
    expect(await start("team", undefined, false, true)).toEqual({
      owner_level: null, owner_id: null, limit_level: null, limit_id: null, obo_ceiling: anchored.obo_ceiling,
    });
  });
});
