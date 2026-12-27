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
import { applyAgentApprovalAccess } from "@cinatra-ai/agents/agent-approval-access";
import { installSuppliedArchiveAction } from "@cinatra-ai/agents/supplied-install-actions";
import { buildStoredZip } from "@cinatra-ai/agents/upload-archive";
import { readInstalledExtensionsByPackageName } from "@cinatra-ai/extensions/canonical-store";
import { isWorkspaceAnchoredRow } from "@cinatra-ai/extensions/canonical-types";
import { recordAgentInstalledFor } from "@cinatra-ai/extensions/install-access-contract";
import { saveExtensionAccessPolicy } from "@cinatra-ai/extensions/permissions-actions";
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
type Level = keyof typeof targets | "approved-team" | "user" | "direct-team" | "direct-project";
const templates = new Map<Level, string>();
let root: string;

vi.mock("@/lib/auth-session", async (importOriginal) => ({
  ...await importOriginal<typeof import("@/lib/auth-session")>(),
  requireAdminSession: async () => ({
    user: { id: admin, role: "admin" }, session: { activeOrganizationId: org },
  }),
  getActorContext: async () => ({
    principalType: "HumanUser", principalId: admin, platformRole: "platform_admin", organizationId: org,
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
  for (const level of [...Object.keys(targets), "approved-team"] as (keyof typeof targets | "approved-team")[]) {
    const name = `@fixture/run-owner-${level}-agent`;
    // An approved proposal is installed for the organization; the approval then names the place.
    const target = level === "approved-team" ? "organization" : level;
    const result = await installSuppliedArchiveAction({
      zipBase64: archive(name), accessTarget: { level: target, id: targets[target] },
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
    if (level === "approved-team") {
      expect(await applyAgentApprovalAccess({
        agentTemplateId: rows[0].id, target: { level: "team", id: team }, userId: admin,
      })).toBeNull();
    }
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

  const places = {
    workspace, organization, team: fromTeam, "another team": { ...fromTeam, id: otherTeam },
    project: fromProject, "another project": { ...fromProject, id: otherProject }, user,
  };
  type Place = keyof typeof places;
  type Expected = [level: string | null, id: string | null, limit?: string | null, limitId?: string | null];
  const every = (owner: Expected): Record<Place, Expected> => ({
    workspace: owner, organization: owner, team: owner, "another team": owner,
    project: owner, "another project": owner, user: owner,
  });
  const toUser: Expected = ["user", starter];
  const fromWorkspace: Record<Place, Expected> = {
    workspace: [null, null], organization: ["organization", otherOrg],
    team: ["team", team], "another team": ["team", otherTeam],
    project: ["project", project], "another project": ["project", otherProject], user: toUser,
  };
  const forTeam: Record<Place, Expected> = {
    ...every(["team", team]), user: toUser,
    project: ["project", project, "team", team], "another project": ["project", otherProject, "team", team],
  };
  const forProject: Record<Place, Expected> = { ...every(["project", project]), user: toUser };
  // Installed for (row) and started from (column): the owner of the run and its limit.
  const table: Record<Level, Record<Place, Expected>> = {
    workspace: fromWorkspace,
    admin: Object.fromEntries(Object.entries(fromWorkspace).map(([place, [level, id]]) =>
      [place, [level, id, level && "workspace_admins"]])) as unknown as Record<Place, Expected>,
    organization: { ...fromWorkspace, workspace: ["organization", org], organization: ["organization", org] },
    team: forTeam, "approved-team": forTeam, "direct-team": forTeam,
    project: forProject, "direct-project": forProject,
    user: every(toUser),
  };

  // Access settings that people change after the install. None of them moves the installation.
  const both = [`team:${team}`, `team:${otherTeam}`] as const;
  const settings = {
    "as installed": null,
    "a second team has access": {
      runListVisibility: [...both], runDataVisibility: [...both], runExecuteVisibility: [...both], allowRunSharing: false,
    },
    "only administrators see the data": {
      runListVisibility: ["workspace"], runDataVisibility: ["admin"], runExecuteVisibility: ["workspace"], allowRunSharing: false,
    },
  } as const;

  for (const [setting, policy] of Object.entries(settings)) {
    describe(setting, () => {
      beforeAll(async () => {
        if (!policy) return;
        for (const id of templates.values()) {
          expect(await saveExtensionAccessPolicy("agent_template", id, policy as never)).toEqual({ ok: true });
        }
      });

      for (const [level, row] of Object.entries(table) as [Level, Record<Place, Expected>][]) {
        for (const [place, [owner_level, owner_id, limit_level = null, limit_id = null]] of Object.entries(row)) {
          for (const pending of [false, true]) {
            it(`${level} from ${place}, ${pending ? "created pending" : "created in full"}`, async () => {
              expect(await start(level, places[place as Place], pending))
                .toMatchObject({ owner_level, owner_id, limit_level, limit_id });
            });
          }
        }
      }
    });
  }

  it("follows the place named by a later install", async () => {
    const id = templates.get("approved-team")!;
    expect(await recordAgentInstalledFor(id, { level: "project", id: project })).toMatchObject({ installedFor: { level: "team", id: team } });
    expect(await start("approved-team", fromTeam)).toMatchObject({ owner_level: "project", owner_id: project });
    // The organization's record is no workspace installation, and an agent without a record keeps none.
    expect(await recordAgentInstalledFor(id, { level: "admin", id: org })).toBeNull();
    expect(await recordAgentInstalledFor("direct-team", { level: "team", id: team })).toBeNull();
  });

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
