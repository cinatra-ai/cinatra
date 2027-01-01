/**
 * The common test of cinatra#7659 on a real database: a run belongs to the place
 * it was started from. Two organizations, two teams, a project with a member from
 * outside the teams, and an administrator of the workspace. cinatra#7661 brings the
 * stored owner and the second limit; each later step adds its rows, who may open
 * the run and what it writes.
 *
 * Real agents with the place their install keeps, and real starts through
 * `launchAgentRun`; every expectation is read back from the row.
 *
 * DB-gated like the other suites of this tier: pnpm test:install-semantics
 */
import { randomUUID } from "node:crypto";
import { Client } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { buildLaunchScopeAnchor } from "@/lib/launch-scope-anchor";
import { isPlaceholderDbUrl } from "@/lib/test-support/placeholder-db-url";

const SCHEMA = "cinatra_test_run_owner_7661";
const DB_URL = process.env.SUPABASE_DB_URL ?? "";
const HAS_DB = DB_URL !== "" && !isPlaceholderDbUrl(DB_URL);

const own = (name: string) => `${name}-7661-${randomUUID()}`;
const ORG = own("org");
const OTHER_ORG = own("other-org");
const TEAM = own("team");
const OTHER_TEAM = own("other-team");
const FOREIGN_TEAM = own("foreign-team");
const PROJECT = own("project");
/** Belongs to a person and gives access to no team. */
const UNTIED_PROJECT = own("untied-project");
const FOREIGN_PROJECT = own("foreign-project");
const STARTER = own("starter");
/** In the project, in no team. */
const PROJECT_MEMBER = own("project-member");
const ADMIN = own("admin");
const PEOPLE = [STARTER, PROJECT_MEMBER, ADMIN];

let client: Client;
let store: typeof import("@cinatra-ai/agents/store");
let access: typeof import("@cinatra-ai/extensions/install-access-contract");
let launch: typeof import("@cinatra-ai/agents/lifecycle-coordinator").launchAgentRun;

const place = (kind: string, id?: string) => buildLaunchScopeAnchor({ kind, id });
const PLACES = {
  "the workspace": place("workspace"),
  "the organization": place("organization", ORG),
  "the team": place("team", TEAM),
  "another team": place("team", OTHER_TEAM),
  "the project": place("project", PROJECT),
  "a project without a tie to the team": place("project", UNTIED_PROJECT),
  "the personal area": place("user", STARTER),
  "another organization": place("organization", OTHER_ORG),
  "a team of another organization": place("team", FOREIGN_TEAM),
  "a project of another organization": place("project", FOREIGN_PROJECT),
};
type Place = keyof typeof PLACES;

/** What the install of each agent keeps. The last three keep no place: the template says whose they are. */
const AGENTS = {
  organization: { installedFor: { level: "organization", id: ORG } },
  team: { installedFor: { level: "team", id: TEAM } },
  project: { installedFor: { level: "project", id: PROJECT } },
  workspace: { installedFor: { level: "workspace", id: null } },
  admins: { installedFor: { level: "admin", id: null } },
  "no place, of the organization": { owner: ["organization", ORG] },
  "no place, of a team": { owner: ["team", TEAM] },
  "no place, of a person": { owner: ["user", STARTER] },
} as const;
type Agent = keyof typeof AGENTS;
const templates = {} as Record<Agent, string>;

type Stored = [ownerLevel: string | null, ownerId: string | null, limitLevel?: string, limitId?: string];
const NONE: Stored = [null, null];
const person: Stored = ["user", STARTER];
const everywhere = (owner: Stored) =>
  Object.fromEntries(Object.keys(PLACES).map((one) => [one, owner])) as Record<Place, Stored>;

const ofTheOrganization: Record<Place, Stored> = {
  ...everywhere(["organization", ORG]),
  "the team": ["team", TEAM],
  "another team": ["team", OTHER_TEAM],
  "the project": ["project", PROJECT],
  "a project without a tie to the team": ["project", UNTIED_PROJECT],
  "the personal area": person,
};
const ofTheTeam: Record<Place, Stored> = {
  ...everywhere(["team", TEAM]),
  "the project": ["project", PROJECT, "team", TEAM],
  "a project without a tie to the team": ["project", UNTIED_PROJECT, "team", TEAM],
  "the personal area": person,
};
type Inside = Exclude<Place, `${string}another organization`>;
const ofTheWorkspace: Record<Inside, Stored> = {
  "the workspace": NONE,
  "the organization": ["organization", ORG],
  "the team": ["team", TEAM],
  "another team": ["team", OTHER_TEAM],
  "the project": ["project", PROJECT],
  "a project without a tie to the team": ["project", UNTIED_PROJECT],
  "the personal area": person,
};
const TABLE: Record<Agent, Partial<Record<Place, Stored>>> = {
  organization: ofTheOrganization,
  team: ofTheTeam,
  project: { ...everywhere(["project", PROJECT]), "the personal area": person },
  workspace: ofTheWorkspace,
  admins: {
    "the workspace": NONE,
    "the organization": ["organization", ORG, "workspace_admins"],
    "the team": ["team", TEAM, "workspace_admins"],
    "another team": ["team", OTHER_TEAM, "workspace_admins"],
    "the project": ["project", PROJECT, "workspace_admins"],
    "a project without a tie to the team": ["project", UNTIED_PROJECT, "workspace_admins"],
    "the personal area": ["user", STARTER, "workspace_admins"],
  },
  "no place, of the organization": ofTheOrganization,
  "no place, of a team": ofTheTeam,
  "no place, of a person": everywhere(person),
};
const ROWS = (Object.keys(TABLE) as Agent[]).flatMap((agent) =>
  (Object.entries(TABLE[agent]) as [Place, Stored][]).map(([from, stored]) => [agent, from, stored] as const));

const COLUMNS = "owner_level, owner_id, limit_level, limit_id";
const row = ([owner_level, owner_id, limit_level, limit_id]: Stored) =>
  ({ owner_level, owner_id, limit_level: limit_level ?? null, limit_id: limit_id ?? null });

async function stored(id: string) {
  const { rows } = await client.query(`SELECT ${COLUMNS} FROM "${SCHEMA}".agent_runs WHERE id = $1`, [id]);
  expect(rows).toHaveLength(1);
  return rows[0];
}

/** A start by a person. An agent for administrators is started by one. */
async function start(agent: Agent, from: unknown, over: { pending?: boolean; startedByRunId?: string } = {}): Promise<string> {
  const runBy = agent === "admins" ? ADMIN : STARTER;
  const input = { templateId: templates[agent], orgId: ORG, runBy, inputParams: {} };
  const { carrier } = await launch({
    producer: over.pending ? "run_page_pending" : "run_page_create_and_trigger",
    frame: { actorType: "human", source: "ui", userId: runBy, orgId: ORG },
    launchScopeAnchor: from,
    create: over.pending
      ? { kind: "pre_dispatch", input }
      : { kind: "full", input: { ...input, id: randomUUID(), startedByRunId: over.startedByRunId } },
    dispatch: over.pending
      ? { kind: "await_trigger", why: "only the stored row is read" }
      : { kind: "caller_dispatches", why: "only the stored row is read" },
  } as Parameters<typeof launch>[0]);
  if (carrier.kind !== "run") throw new Error("expected a run");
  return carrier.run.id;
}

describe.skipIf(!HAS_DB)("a run belongs to the place it was started from (cinatra#7659)", () => {
  beforeAll(async () => {
    process.env.SUPABASE_SCHEMA = SCHEMA;
    // Read when the auth module loads; nothing here signs or checks anything.
    process.env.BETTER_AUTH_SECRET ??= "run-owner-placeholder";
    client = new Client({ connectionString: DB_URL });
    await client.connect();
    await client.query(`DROP SCHEMA IF EXISTS "${SCHEMA}" CASCADE`);
    await client.query(`CREATE SCHEMA "${SCHEMA}"`);
    const { buildCreateStoreSchemaQueries } = await import("@/lib/drizzle-store");
    const { replayStoreSchema } = await import("@/lib/test-support/store-schema-replay");
    await replayStoreSchema(client, buildCreateStoreSchemaQueries(SCHEMA));
    (globalThis as { __cinatraPostgresSchemaInitialized?: boolean }).__cinatraPostgresSchemaInitialized = true;

    for (const id of [ORG, OTHER_ORG]) {
      await client.query(`INSERT INTO public."organization" (id, name, slug, "createdAt") VALUES ($1, $1, $1, now())`, [id]);
    }
    for (const id of PEOPLE) {
      await client.query(
        `INSERT INTO public."user" (id, username, name, email, "emailVerified", role, "createdAt", "updatedAt")
         VALUES ($1, $1, $1, $1, false, $2, now(), now())`, [id, id === ADMIN ? "admin" : "user"]);
      await client.query(
        `INSERT INTO public."member" (id, "userId", "organizationId", role, "createdAt") VALUES ($1, $2, $3, 'member', now())`,
        [randomUUID(), id, ORG]);
    }
    for (const [id, org] of [[TEAM, ORG], [OTHER_TEAM, ORG], [FOREIGN_TEAM, OTHER_ORG]]) {
      await client.query(
        `INSERT INTO public."team" (id, name, slug, "organizationId", "createdAt") VALUES ($1, $1, $1, $2, now())`, [id, org]);
    }
    for (const id of [TEAM, OTHER_TEAM]) {
      await client.query(
        `INSERT INTO public."teamMember" (id, "teamId", "userId", role) VALUES ($1, $2, $3, 'member')`, [randomUUID(), id, STARTER]);
    }
    for (const [id, level, owner, org] of [
      [PROJECT, "team", TEAM, ORG], [UNTIED_PROJECT, "user", PROJECT_MEMBER, ORG], [FOREIGN_PROJECT, "team", FOREIGN_TEAM, OTHER_ORG],
    ]) {
      await client.query(
        `INSERT INTO "${SCHEMA}".projects (id, name, slug, owner_level, owner_id, organization_id) VALUES ($1, $1, $1, $2, $3, $4)`,
        [id, level, owner, org]);
    }
    await client.query(
      `INSERT INTO "${SCHEMA}".project_access (project_id, principal_level, principal_id, role, granted_by)
       VALUES ($1, 'user', $2, 'read', $3)`, [PROJECT, PROJECT_MEMBER, STARTER]);

    store = await import("@cinatra-ai/agents/store");
    access = await import("@cinatra-ai/extensions/install-access-contract");
    launch = (await import("@cinatra-ai/agents/lifecycle-coordinator")).launchAgentRun;
    for (const [agent, kept] of Object.entries(AGENTS) as [Agent, { installedFor?: never; owner?: readonly [string, string] }][]) {
      const id = randomUUID();
      const [ownerLevel, ownerId] = kept.owner ?? ["organization", ORG];
      await store.createAgentTemplate({
        id, name: id, sourceNl: "", compiledPlan: [], inputSchema: {}, approvalPolicy: { steps: [] },
        packageName: `@example/agent-${id}`, orgId: ORG, ownerLevel, ownerId,
      } as never);
      templates[agent] = id;
      await setAccess(agent, agent === "admins" ? "admin" : "workspace", "workspace", kept.installedFor);
    }
  });

  /** The access setting, and with a place the write of an install. */
  async function setAccess(agent: Agent, start: string, data: string, installedFor?: never) {
    await access.setExtensionInstallAccess({
      kind: "agent_template", resourceId: templates[agent], installedFor, installedByUserId: ADMIN,
      policy: { runListVisibility: [data], runDataVisibility: [data], runExecuteVisibility: [start], allowRunSharing: false } as never,
    });
  }

  afterAll(async () => {
    if (!client) return;
    await client.query(`DROP SCHEMA IF EXISTS "${SCHEMA}" CASCADE`);
    await client.query(`DELETE FROM public."teamMember" WHERE "userId" = ANY($1)`, [PEOPLE]);
    await client.query(`DELETE FROM public."team" WHERE "organizationId" = ANY($1)`, [[ORG, OTHER_ORG]]);
    await client.query(`DELETE FROM public."member" WHERE "userId" = ANY($1)`, [PEOPLE]);
    await client.query(`DELETE FROM public."user" WHERE id = ANY($1)`, [PEOPLE]);
    await client.query(`DELETE FROM public."organization" WHERE id = ANY($1)`, [[ORG, OTHER_ORG]]);
    await client.end();
  });

  it.each(ROWS)("an agent of: %s, started from %s", async (agent, from, expected) => {
    for (const pending of [false, true]) {
      expect(await stored(await start(agent, PLACES[from], { pending }))).toEqual(row(expected));
    }
  });

  it("an access setting for administrators gives no second limit and moves no owner", async () => {
    for (const agent of ["organization", "team", "project", "no place, of a person"] as const) {
      await setAccess(agent, "workspace", "admin");
      for (const from of ["the organization", "the project"] as const) {
        expect(await stored(await start(agent, PLACES[from]))).toEqual(row(TABLE[agent][from]!));
      }
    }
  });

  it("a run without a start place gets no owner", async () => {
    for (const agent of ["organization", "team", "admins"] as const) {
      expect(await stored(await start(agent, null))).toEqual(row(NONE));
    }
  });

  it("a run that another run starts has the owner and the limit of that run, in a chain of three", async () => {
    const first = await start("team", PLACES["the project"]);
    const second = await start("organization", null, { startedByRunId: first });
    const third = await start("no place, of a person", null, { startedByRunId: second });
    for (const id of [first, second, third]) expect(await stored(id)).toEqual(row(["project", PROJECT, "team", TEAM]));
  });

  it("a run that a run without an owner starts has none, and no fresh decision", async () => {
    const first = await start("workspace", PLACES["the workspace"]);
    const second = await start("organization", null, { startedByRunId: first });
    // It has a start place, so a fresh decision would give it to the organization.
    const { rows } = await client.query(`SELECT launch_scope_anchor FROM "${SCHEMA}".agent_runs WHERE id = $1`, [second]);
    expect(rows).toEqual([{ launch_scope_anchor: PLACES["the workspace"] }]);
    expect(await stored(second)).toEqual(row(NONE));
  });

  const change = (id: string, set: string, values: unknown[] = []) =>
    client.query(`UPDATE "${SCHEMA}".agent_runs SET ${set} WHERE id = $1`, [id, ...values]);

  it.each([["with an owner", "the project"], ["without an owner", null]] as const)(
    "a change of the stored owner or the stored limit is refused: a run %s", async (_name, from) => {
      const id = await start("team", from && PLACES[from]);
      const before = await stored(id);
      for (const [column, value] of [
        ["owner_level", "organization"], ["owner_id", ORG], ["limit_level", "workspace_admins"], ["limit_id", OTHER_TEAM],
      ]) {
        await expect(change(id, `${column} = $2`, [value])).rejects.toThrow("are fixed when it is created");
        if (from) await expect(change(id, `${column} = NULL`)).rejects.toThrow("are fixed when it is created");
      }
      expect(await stored(id)).toEqual(before);
    });

  it("an update that writes the same values again passes, and so does every other update", async () => {
    for (const from of [PLACES["the project"], null]) {
      const id = await start("team", from);
      const before = await stored(id);
      await change(id, "owner_level = owner_level, owner_id = owner_id, limit_level = limit_level, limit_id = limit_id, title = 'saved'");
      await store.updateAgentRunMeta(id, { error: "stopped" });
      const { rows } = await client.query(`SELECT title, error, ${COLUMNS} FROM "${SCHEMA}".agent_runs WHERE id = $1`, [id]);
      expect(rows).toEqual([{ title: "saved", error: "stopped", ...before }]);
    }
  });
});
