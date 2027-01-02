/**
 * The common test of cinatra#7659 on a real database: a run belongs to the place
 * it was started from. Two organizations, two teams, a project with a member from
 * outside the teams, and an administrator of the workspace. cinatra#7661 brings the
 * stored owner and the second limit, cinatra#7632 the owner of the artifacts a run
 * writes; each later step adds its rows.
 *
 * Real agents with the place their install keeps, and real starts through
 * `launchAgentRun`; every expectation is read back from the row.
 *
 * DB-gated like the other suites of this tier: pnpm test:install-semantics
 */
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "pg";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import type { ActorContext } from "@/lib/authz/actor-context";
import { buildLaunchScopeAnchor } from "@/lib/launch-scope-anchor";
import { isPlaceholderDbUrl } from "@/lib/test-support/placeholder-db-url";

// The suite registers its one artifact type itself, and no matcher runs.
vi.mock("@/lib/register-all-object-types", () => ({ registerAllObjectTypes: () => {} }));
vi.mock("@/lib/artifacts/matcher-enqueue", () => ({ enqueueArtifactMatchRun: async () => {} }));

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

/** What the install of each agent keeps. The last four keep no place: the template says whose they are. */
const AGENTS = {
  organization: { installedFor: { level: "organization", id: ORG } },
  team: { installedFor: { level: "team", id: TEAM } },
  project: { installedFor: { level: "project", id: PROJECT } },
  workspace: { installedFor: { level: "workspace", id: null } },
  admins: { installedFor: { level: "admin", id: null } },
  "no place, of the organization": { owner: ["organization", ORG] },
  "no place, of a team": { owner: ["team", TEAM] },
  "no place, of a project": { owner: ["project", PROJECT] },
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
  "no place, of a project": { ...everywhere(["project", PROJECT]), "the personal area": person },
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
async function start(
  agent: Agent, from: unknown, over: { pending?: boolean; startedByRunId?: string; projectId?: string } = {},
): Promise<string> {
  const runBy = agent === "admins" ? ADMIN : STARTER;
  const input = { templateId: templates[agent], orgId: ORG, runBy, inputParams: {}, projectId: over.projectId };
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

/** An artifact row: its owner, who may open it, and its project. */
type Filed = [ownerLevel: string, ownerId: string, visibility: string, projectId: string | null];
const toTheOrganization: Filed = ["organization", ORG, "organization", null];
const toTheTeam: Filed = ["team", TEAM, "team", null];
const toTheProject: Filed = ["organization", ORG, "private", PROJECT];
const toTheStarter: Filed = ["user", STARTER, "private", null];
const toTheAdmin: Filed = ["user", ADMIN, "private", null];
const all = (filed: Filed) => Object.fromEntries(Object.keys(PLACES).map((one) => [one, filed])) as Record<Place, Filed>;

const fromTheOrganization: Record<Place, Filed> = {
  ...all(toTheOrganization),
  "the team": toTheTeam,
  "another team": ["team", OTHER_TEAM, "team", null],
  "the project": toTheProject,
  "a project without a tie to the team": ["organization", ORG, "private", UNTIED_PROJECT],
  "the personal area": toTheStarter,
};
const fromTheTeam: Record<Place, Filed> = {
  ...all(toTheTeam),
  // Until an artifact carries the second limit of its run (cinatra#7663): a project has members from outside the team.
  "the project": toTheStarter,
  "a project without a tie to the team": toTheStarter,
  "the personal area": toTheStarter,
};
const fromTheWorkspace: Record<Place, Filed> = {
  ...fromTheOrganization,
  // The run belongs to a place outside its own organization, and the artifact is a row of that organization.
  "another organization": toTheStarter,
  "a team of another organization": toTheStarter,
  "a project of another organization": toTheStarter,
};
/** To whom the artifacts of a run belong, for each agent and each start. */
const ARTIFACTS: Record<Exclude<Agent, `no place${string}`>, Record<Place, Filed>> = {
  organization: fromTheOrganization,
  team: fromTheTeam,
  project: { ...all(toTheProject), "the personal area": toTheStarter },
  // This install keeps the place and leaves the owner of the template, the organization, as it is.
  workspace: fromTheWorkspace,
  // Until an artifact carries the second limit of its run (cinatra#7663): no row says "administrators only".
  admins: all(toTheAdmin),
};
const ARTIFACT_ROWS = (Object.keys(ARTIFACTS) as (keyof typeof ARTIFACTS)[]).flatMap((agent) =>
  (Object.entries(ARTIFACTS[agent]) as [Place, Filed][]).map(([from, filed]) => [agent, from, filed] as const));

const EXTENSION = "@fixture/run-owner-artifact";
const TYPE = `${EXTENSION}:artifact`;
const MIME = "text/plain";
const TARGET = { objectTypeId: TYPE, acceptedFileMimeTypes: [MIME] };
let blobs: string;
let authoring: typeof import("@/lib/artifacts/artifact-authoring");
let filing: typeof import("@/lib/artifacts/first-artifact-filing");
let materializer: typeof import("@/lib/artifacts/run-artifact-materializer");
let service: typeof import("@/lib/artifacts/artifact-service");

async function prepareWriters() {
  blobs = mkdtempSync(join(tmpdir(), "run-owner-"));
  process.env.CINATRA_ARTIFACT_DATA_ROOT = blobs;
  const { objectTypeRegistry } = await import("@cinatra-ai/objects/registry");
  objectTypeRegistry.register({
    type: TYPE, category: "report", schema: z.record(z.string(), z.unknown()),
    lifecycle: { sources: ["agent", "user", "import"], mutableBy: ["agent", "user"] },
    renderers: { listRow: null, card: null, detail: null },
    isArtifact: { accepts: { file: { mimeTypes: [MIME] } }, skills: { authoring: [`${EXTENSION}:write`] } },
    dispositions: { projection: "artifact-safe" },
  } as never, EXTENSION);
  for (const org of [ORG, OTHER_ORG]) {
    await client.query(
      `INSERT INTO "${SCHEMA}".artifact_type_claims
         (id, scope, object_type_id, claim_kind, extension_package, extension_version, status, generation, dispositions)
       VALUES ($1, $2, $3, 'dedicated', $4, '1.0.0', 'active', 1, '{"projection":"artifact-safe"}')`,
      [randomUUID(), `org:${org}`, TYPE, EXTENSION]);
  }
  authoring = await import("@/lib/artifacts/artifact-authoring");
  filing = await import("@/lib/artifacts/first-artifact-filing");
  materializer = await import("@/lib/artifacts/run-artifact-materializer");
  service = await import("@/lib/artifacts/artifact-service");
}

const viewer = (principalId: string, teamIds: string[] = [], projectIds: string[] = []): ActorContext => ({
  principalType: "HumanUser", principalId, organizationId: ORG, orgRole: "member", platformRole: "member",
  authSource: "ui", policyVersion: "v2", teamIds, projectIds,
  projectGrants: projectIds.map((projectId) => ({ projectId, effectiveRole: "read", accessSource: "user" })),
});

/** The artifact tool of an assistant or an agent; without a run it serves a chat. */
async function emit(runId: string | null): Promise<string> {
  const result = await authoring.authorArtifact({
    orgId: ORG, actor: viewer(STARTER), extension: EXTENSION, content: `written ${randomUUID()}`, declaredMime: MIME, title: "Result", runId,
  });
  if (!result.ok) throw new Error(JSON.stringify(result));
  return result.artifactId;
}

/** The three writers of a run: its declared outputs, the picture and page capture tools, and the artifact tool. */
const WRITERS: Record<string, (runId: string) => Promise<string>> = {
  async "declared output"(runId) {
    const result = await materializer.writeClaimedArtifact({
      orgId: ORG, runId, outputId: "output", nodeId: null, path: "end_node_binding", createdBy: STARTER, title: "Result",
      extension: EXTENSION, content: `output ${runId}`, mime: MIME, mimeDescription: "output", resolvedTarget: TARGET,
      ownership: await materializer.resolveRunScopeOwnership({ orgId: ORG, runId }),
    });
    if (!result.ok) throw new Error(JSON.stringify(result));
    return result.artifactId;
  },
  async "picture or page capture"(runId) {
    const result = await filing.fileFirstArtifactWrite({
      tool: "test", run: { orgId: ORG, runId, nodeId: "picture", extension: EXTENSION },
      bytes: new TextEncoder().encode(`picture ${runId}`), mime: MIME, target: TARGET,
      writerFields: () => ({ createdBy: STARTER, title: "Result" }), additionalTx2Ops: () => [],
      resolveOwnership: () => materializer.resolveRunScopeOwnership({ orgId: ORG, runId }),
      readStored: () => { throw new Error("no earlier write"); },
      texts: { pathCollision: () => "collision", dataRejected: "rejected", writeFailed: "failed" }, logFields: () => ({}),
    });
    if (result.kind !== "filed") throw new Error(JSON.stringify(result));
    return result.artifactId;
  },
  "artifact tool": emit,
};

async function filed(id: string): Promise<Filed> {
  const { rows } = await client.query(`SELECT owner_level, owner_id, visibility, project_id FROM "${SCHEMA}".objects WHERE id = $1`, [id]);
  expect(rows).toHaveLength(1);
  return [rows[0].owner_level, rows[0].owner_id, rows[0].visibility, rows[0].project_id];
}

/** A later step of the run adds a revision to an artifact: its number, or why it was refused. */
async function revise(runId: string, artifactId: string): Promise<number | string> {
  const { rows: [base] } = await client.query(
    `SELECT id FROM "${SCHEMA}".representation WHERE artifact_id = $1 ORDER BY revision DESC LIMIT 1`, [artifactId]);
  const { appendArtifactRevision } = await import("@/lib/artifacts/artifact-revision-append");
  const result = await appendArtifactRevision({
    orgId: ORG, runId, nodeId: "revise", artifactId, baseRepresentationRevisionId: base.id,
    content: `revised ${randomUUID()}`, mime: MIME, createdBy: STARTER, extension: EXTENSION,
  });
  return result.ok ? result.revision : result.reason;
}

/** Every writer files for the expected owner, and the same run can revise what it filed. */
async function expectFiled(runId: string, expected: Filed) {
  for (const [writer, write] of Object.entries(WRITERS)) {
    const id = await write(runId);
    expect([writer, ...await filed(id)]).toEqual([writer, ...expected]);
    expect([writer, await revise(runId, id)]).toEqual([writer, 2]);
    expect([writer, ...await filed(id)]).toEqual([writer, ...expected]);
  }
}

const mayOpen = (artifactId: string, actor: ActorContext) =>
  service.readArtifactForDetail({ orgId: ORG, artifactId, actor }).kind === "ok";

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
    await prepareWriters();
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
    if (blobs) rmSync(blobs, { recursive: true, force: true });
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

  it.each(ARTIFACT_ROWS)("the artifacts of an agent of: %s, started from %s", async (agent, from, expected) => {
    await expectFiled(await start(agent, PLACES[from]), expected);
  });

  it("the artifacts of a run without a start place belong to the place the agent is installed for", async () => {
    for (const [agent, expected] of [
      ["organization", toTheOrganization], ["team", toTheTeam], ["project", toTheProject], ["admins", toTheAdmin],
      ["workspace", toTheOrganization],
      ["no place, of the organization", toTheOrganization], ["no place, of a team", toTheTeam], ["no place, of a person", toTheStarter],
    ] as const) {
      await expectFiled(await start(agent, null), expected);
    }
  });

  it("the project of a run without a start place marks an artifact only where that opens it to nobody new", async () => {
    for (const [agent, expected] of [
      ["organization", ["organization", ORG, "organization", PROJECT]],
      ["workspace", ["organization", ORG, "organization", PROJECT]],
      ["project", toTheProject],
      ["team", toTheTeam],
      ["no place, of a team", toTheTeam],
      ["no place, of a person", toTheStarter],
      ["admins", toTheAdmin],
    ] as [Agent, Filed][]) {
      await expectFiled(await start(agent, null, { projectId: PROJECT }), expected);
    }
  });

  it("a run in a project revises what it filed for the team, and no longer once it was moved", async () => {
    const runId = await start("team", null, { projectId: PROJECT });
    for (const moved of [["team", OTHER_TEAM, null], ["team", TEAM, UNTIED_PROJECT], ["user", PROJECT_MEMBER, null]]) {
      const id = await emit(runId);
      expect(await filed(id)).toEqual(toTheTeam);
      await client.query(`UPDATE "${SCHEMA}".objects SET owner_level = $2, owner_id = $3, project_id = $4 WHERE id = $1`, [id, ...moved]);
      expect([moved, await revise(runId, id)]).toEqual([moved, "artifact_not_found"]);
    }
  });

  it("the artifacts of a run that another run starts stay inside what its own agent is installed for", async () => {
    const first = await start("organization", PLACES["the organization"]);
    await expectFiled(await start("organization", null, { startedByRunId: first }), toTheOrganization);
    await expectFiled(await start("workspace", null, { startedByRunId: first }), toTheOrganization);
    // Until cinatra#7663: the run belongs to the organization, its agent only to the team, the project or administrators.
    await expectFiled(await start("team", null, { startedByRunId: first }), toTheStarter);
    await expectFiled(await start("project", null, { startedByRunId: first }), toTheStarter);
    await expectFiled(await start("admins", null, { startedByRunId: first }), toTheAdmin);
    const limited = await start("team", PLACES["the project"]);
    await expectFiled(await start("organization", null, { startedByRunId: limited }), toTheStarter);
  });

  it("the people of the place open the artifacts of a run, and nobody else", async () => {
    const people = {
      "the organization": viewer("anybody"), "the team": viewer("teammate", [TEAM]),
      "the project": viewer(PROJECT_MEMBER, [], [PROJECT]), "the personal area": viewer(STARTER, [TEAM], [PROJECT]),
    };
    for (const [agent, from, readers] of [
      ["organization", "the organization", ["the organization", "the team", "the project", "the personal area"]],
      ["organization", "the team", ["the team", "the personal area"]],
      ["organization", "the project", ["the project", "the personal area"]],
      ["organization", "the personal area", ["the personal area"]],
      ["team", "the organization", ["the team", "the personal area"]],
      ["team", "the project", ["the personal area"]],
    ] as [Agent, Place, string[]][]) {
      const runId = await start(agent, PLACES[from]);
      for (const write of Object.values(WRITERS)) {
        const id = await write(runId);
        expect([agent, from, Object.entries(people).filter(([, actor]) => mayOpen(id, actor)).map(([who]) => who)])
          .toEqual([agent, from, readers]);
      }
    }
  });

  it.each([
    // The stored scope of these runs names the team or the project, and no row of a person lies in it. So until
    // cinatra#7663 the artifact stays where the agent is installed, and a later step of the run still has it.
    ["no place, of a team", "the project", toTheTeam],
    ["no place, of a team", "the personal area", toTheTeam],
    ["no place, of a project", "the personal area", toTheProject],
    // And the same starts of agents whose scope is the organization.
    ["team", "the project", toTheStarter],
    ["team", "the personal area", toTheStarter],
    ["project", "the personal area", toTheStarter],
  ] as [Agent, Place, Filed][])("a run of an agent of: %s, started from %s, reads and updates its own artifacts", async (agent, from, expected) => {
    const runId = await start(agent, PLACES[from]);
    await expectFiled(runId, expected);
    const { rows: [run] } = await client.query(`SELECT obo_ceiling, run_by FROM "${SCHEMA}".agent_runs WHERE id = $1`, [runId]);
    const ofRun = { ...viewer(run.run_by, [TEAM], [PROJECT]), oboCeiling: JSON.parse(run.obo_ceiling) };
    // A member changes its own rows. To change those of a team or a project takes a person who may do that.
    const mayChange = { ...ofRun, orgRole: expected[0] === "user" ? "member" : "org_admin" } as typeof ofRun;
    const { rows } = await client.query(
      `SELECT DISTINCT artifact_id AS id FROM "${SCHEMA}".representation WHERE created_by_run_id = $1`, [runId]);
    expect(rows).toHaveLength(3);
    const { createSessionObjectsClient } = await import("@cinatra-ai/objects");
    for (const { id } of rows) {
      expect(mayOpen(id, ofRun)).toBe(true);
      await createSessionObjectsClient(mayChange).update({ objectId: id, data: { note: "a later step" } });
      const { rows: [after] } = await client.query(`SELECT data->>'note' AS note FROM "${SCHEMA}".objects WHERE id = $1`, [id]);
      expect(after.note).toBe("a later step");
      expect(await filed(id)).toEqual(expected);
    }
  });

  it("an artifact of a run takes no project from the request, and one of a chat without a run does", async () => {
    const { mcpRequestContextStorage } = await import("@cinatra-ai/mcp-server");
    const inProject = <T>(write: () => Promise<T>) => mcpRequestContextStorage.run({ projectContext: { projectId: PROJECT } }, write);
    const runId = await start("organization", PLACES["the team"]);
    await inProject(() => expectFiled(runId, toTheTeam));
    expect(await filed(await emit(null))).toEqual(toTheOrganization);
    expect(await filed(await inProject(() => emit(null)))).toEqual(["organization", ORG, "organization", PROJECT]);
  });

  it.each([
    ["without a stored scope", "organization", "obo_ceiling = NULL"],
    ["with an unreadable stored scope", "organization", "obo_ceiling = '{'"],
    ["with the scope of another organization", "organization", `obo_ceiling = '[{"tier":"organization","id":"${OTHER_ORG}"}]'`],
    ["that no person started, where only a person may have it", "admins", "run_by = NULL"],
  ] as const)("a run %s stores no artifact", async (_name, agent, set) => {
    const runId = await start(agent, PLACES["the organization"]);
    await change(runId, set);
    const count = async () => (await client.query(`SELECT count(*) FROM "${SCHEMA}".objects`)).rows;
    const before = await count();
    for (const write of Object.values(WRITERS)) await expect(write(runId)).rejects.toThrow("the scope of the run does not hold");
    expect(await count()).toEqual(before);
  });

  it("a run stores no artifact in an archived project", async () => {
    const runId = await start("organization", PLACES["a project without a tie to the team"]);
    const archive = (at: string) => client.query(`UPDATE "${SCHEMA}".projects SET archived_at = ${at} WHERE id = $1`, [UNTIED_PROJECT]);
    await archive("now()");
    try {
      await expect(WRITERS["declared output"](runId)).rejects.toThrow(/archived/);
    } finally {
      await archive("NULL");
    }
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
