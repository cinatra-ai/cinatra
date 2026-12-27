// cinatra#7661 — run ownership through both coordinator creation paths.
import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { eq } from "drizzle-orm";
import { Client } from "pg";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { db as store } from "@cinatra-ai/agents/db";
import { agentRuns } from "@cinatra-ai/agents/schema";
import { updateAgentRunMeta } from "@cinatra-ai/agents/store";
import { installSuppliedArchiveAction } from "@cinatra-ai/agents/supplied-install-actions";
import { buildStoredZip } from "@cinatra-ai/agents/upload-archive";
import { readInstalledExtensionsByPackageName } from "@cinatra-ai/extensions/canonical-store";
import { isWorkspaceAnchoredRow } from "@cinatra-ai/extensions/canonical-types";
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
const targets = { workspace: org, admin: org, organization: org, team, project };
type Level = keyof typeof targets | "user" | "direct-team" | "direct-project";
const templates = new Map<Level, string>();
let root: string;

vi.mock("@/lib/auth-session", async (importOriginal) => ({
  ...await importOriginal<typeof import("@/lib/auth-session")>(),
  requireAdminSession: async () => ({
    user: { id: admin, role: "admin" }, session: { activeOrganizationId: org },
  }),
}));
vi.mock("../../../packages/agents/src/wayflow-reload-client", () => ({
  triggerWayflowReload: async () => ({ ok: false, reason: "no_base_url" }),
}));

function archive(name: string) {
  const cinatra = {
    kind: "agent", packageType: "agent", manifestVersion: 1, type: "leaf",
    sourceTemplateId: randomUUID(), sourceVersionId: randomUUID(), sourceVersionNumber: 1,
    riskLevel: "low", hasApprovalGates: false, toolAccess: [], ownerOrgId: null,
  };
  const ref = (id: string) => ({ $component_ref: id });
  const edge = (from: string, to: string) => ({
    component_type: "ControlFlowEdge", name: `${from}-${to}`, from_node: ref(from), to_node: ref(to),
  });
  const flow = {
    component_type: "Flow", agentspec_version: "26.1.0", id: "flow", name,
    metadata: { cinatra: { type: "leaf" } }, inputs: [], outputs: [],
    start_node: ref("start"), nodes: ["start", "step", "end"].map(ref),
    control_flow_connections: [edge("start", "step"), edge("step", "end")],
    $referenced_components: {
      start: { component_type: "StartNode", id: "start", name: "Start", inputs: [] },
      step: { component_type: "AgentNode", id: "step", name: "Reply", agent: ref("agent") },
      agent: { component_type: "Agent", id: "agent", name: "Reply", system_prompt: "Reply briefly." },
      end: { component_type: "EndNode", id: "end", name: "End", outputs: [] },
    },
  };
  return Buffer.from(buildStoredZip([
    { name: "package.json", content: JSON.stringify({ name, version: "1.0.0", cinatra }) },
    { name: "cinatra/oas.json", content: JSON.stringify(flow) },
  ])).toString("base64");
}

// scripts/apply-public-schema.mjs provisions the database.
async function setup() {
  await db.connect();
  await db.query(`
    DROP SCHEMA IF EXISTS ${schema} CASCADE;
    CREATE SCHEMA ${schema};
  `);
  await replayStoreSchema(db, buildCreateStoreSchemaQueries(schema), { additionalHeads: ["DO $$ "] });
  vi.stubGlobal("__cinatraPostgresSchemaInitialized", true);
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
  for (const level of Object.keys(targets) as (keyof typeof targets)[]) {
    const name = `@fixture/run-owner-${level}-agent`;
    const result = await installSuppliedArchiveAction({
      zipBase64: archive(name), accessTarget: { level, id: targets[level] },
    });
    if (!result.ok) throw new Error(result.error);
    const { rows } = await db.query(
      `SELECT id, owner_level, owner_id FROM ${schema}.agent_templates WHERE package_name = $1`, [name],
    );
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ owner_level: "organization", owner_id: org });
    if (level === "workspace" || level === "admin") {
      const installs = await readInstalledExtensionsByPackageName(name);
      expect(installs.some(isWorkspaceAnchoredRow)).toBe(true);
    }
    templates.set(level, rows[0].id);
  }

  // The picker has no personal target. The dialog writes team and project owners directly.
  for (const [level, owner, id] of [
    ["user", "user", starter], ["direct-team", "team", team], ["direct-project", "project", project],
  ] as const) {
    await db.query(
      `INSERT INTO ${schema}.agent_templates
        (id, name, package_name, source_nl, compiled_plan, input_schema, approval_policy, org_id, owner_level, owner_id)
       VALUES ($1, $1, '@fixture/' || $1, $1, '{"steps":[]}', '{"type":"object"}', '{"steps":[]}', $2, $3, $4)`,
      [level, org, owner, id],
    );
    templates.set(level, level);
  }
}

async function start(level: Level, launchScopeAnchor: unknown, pending = false) {
  // An agent for "Workspace: Admins only" is started by an administrator of the workspace.
  const person = level === "admin" ? admin : starter;
  const input = { orgId: org, runBy: person, templateId: templates.get(level)!, inputParams: {} };
  const { carrier } = await launchAgentRun({
    producer: pending ? "run_page_pending" : "run_page_create_and_trigger",
    frame: { actorType: "human", source: "ui", userId: person, orgId: org },
    launchScopeAnchor,
    create: pending
      ? { kind: "pre_dispatch", input }
      : { kind: "full", input: { ...input, id: randomUUID() } },
    dispatch: pending
      ? { kind: "await_trigger", why: "inspect the pending row" }
      : { kind: "caller_dispatches", why: "inspect the queued row" },
  });
  if (carrier.kind !== "run") throw new Error("Expected a run");
  return readRun(carrier.run.id);
}

async function readRun(id: string) {
  const { rows } = await db.query(
    `SELECT id, owner_level, owner_id, limit_level, limit_id, obo_ceiling FROM ${schema}.agent_runs WHERE id = $1`,
    [id],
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
    root = await mkdtemp(join(tmpdir(), "run-owner-"));
    vi.stubEnv("CINATRA_EXTENSION_DATA_ROOT", root);
    vi.stubEnv("CINATRA_GATEKEPT_INSTALL", "false");
    vi.stubEnv("CINATRA_DEPLOYMENT_REGISTRY_ALLOW_FIXTURE", "true");
    // Fail the optional skill-match enqueue at URL parsing, before any connection.
    vi.stubEnv("REDIS_URL", "redis://[offline");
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
      vi.unstubAllGlobals();
      vi.unstubAllEnvs();
      await Promise.all([db.end(), root && rm(root, { recursive: true, force: true })]);
    }
  });

  const workspaceCases = [
    [workspace, null, null],
    [organization, "organization", otherOrg],
    [fromTeam, "team", team],
    [fromProject, "project", project],
    [user, "user", starter],
  ] as const;
  for (const [place, owner_level, owner_id] of workspaceCases) {
    for (const level of ["workspace", "admin"] as const) {
      it(`${level} from ${place.kind}`, async () => {
        expect(await start(level, place, level === "admin")).toMatchObject({
          owner_level, owner_id, limit_level: level === "admin" && owner_level ? "workspace_admins" : null,
          limit_id: null,
        });
      });
    }
  }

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
    const levels: Level[] = [level];
    if (level === "team" || level === "project") levels.push(`direct-${level}`);
    for (const installation of levels) {
      it(`${installation} from ${other ? "another " : ""}${place.kind}`, async () => {
        expect(await start(installation, place)).toMatchObject({ owner_level, owner_id, limit_level, limit_id });
      });
    }
  }

  it("keeps the same OBO ceiling without a start place", async () => {
    const anchored = await start("team", fromProject, true);
    expect(anchored).toMatchObject({
      owner_level: "project", owner_id: project, limit_level: "team", limit_id: team,
    });
    expect(anchored.obo_ceiling).not.toBeNull();
    expect(await start("team", undefined, true)).toMatchObject({
      owner_level: null, owner_id: null, limit_level: null, limit_id: null, obo_ceiling: anchored.obo_ceiling,
    });
  });

  it("preserves ownership through metadata, Drizzle and same-value updates", async () => {
    const run = await start("team", fromProject);
    await updateAgentRunMeta(run.id, { error: "example" });
    await store.update(agentRuns).set({ streamedText: "reply" }).where(eq(agentRuns.id, run.id));
    const { rows } = await db.query(
      `UPDATE ${schema}.agent_runs SET owner_level = owner_level, owner_id = owner_id,
       limit_level = limit_level, limit_id = limit_id WHERE id = $1 RETURNING error, streamed_text`, [run.id],
    );
    expect(rows).toEqual([{ error: "example", streamed_text: "reply" }]);
    expect(await readRun(run.id)).toEqual(run);
  });

  for (const place of [fromProject, undefined]) {
    it(`refuses changes to all four columns ${place ? "with" : "without"} an owner`, async () => {
      const run = await start("team", place);
      for (const [column, value] of Object.entries({
        owner_level: "user", owner_id: starter, limit_level: "workspace_admins", limit_id: otherTeam,
      })) {
        await expect(db.query(
          `UPDATE ${schema}.agent_runs SET ${column} = $1 WHERE id = $2`, [value, run.id],
        )).rejects.toThrow("the owner and the limit of a run are fixed when it is created");
      }
      expect(await readRun(run.id)).toEqual(run);
    });
  }
});
