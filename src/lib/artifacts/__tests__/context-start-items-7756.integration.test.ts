/**
 * ITEMS CHOSEN FOR AN AGENT WHEN IT IS STARTED, ON A REAL POSTGRES (cinatra#7756).
 *
 * The whole `agent_run` handler makes the run, the check of the items is the
 * product's own, and the answer of the context card comes from the real route,
 * with the run's own token. Substituted: the user directory (who is a member, in
 * which teams, with which projects), the probe of the flow runtime, the job
 * queue, and the secret between the flow runtime and the route.
 */
import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { isPlaceholderDbUrl } from "@/lib/test-support/placeholder-db-url";
import { replayStoreSchema } from "@/lib/test-support/store-schema-replay";

/** This file makes and drops a schema of its own. Set before the product code reads it. */
const SCHEMA = vi.hoisted(() => {
  const own = `cinatra_context_start_items_${process.pid}_${Date.now()}`;
  process.env.SUPABASE_SCHEMA = own;
  return own;
});

const directory = vi.hoisted(() => ({
  org: "",
  teams: [] as string[],
  projects: [] as { projectId: string; role: "read" | "write" }[],
}));
vi.mock("@/lib/agent-run-actor-resolve", () => ({
  resolveAgentRunMcpActor: async () => ({ platformRole: "member" }),
}));
vi.mock("@/lib/better-auth-db", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  readTeamsForUser: async () => directory.teams.map((id) => ({ id })),
  readOrgsWithTeamsForUser: async () => [{ id: directory.org, teams: directory.teams.map((id) => ({ id })) }],
  readProjectGrantsForUser: async () => directory.projects,
}));
vi.mock("@/lib/auth-session", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  getAuthSession: async () => null,
  resolveOrgRoleForUser: async () => "member",
}));
const enqueued = vi.hoisted(() => [] as string[]);
vi.mock("@/lib/agent-run-enqueue", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  enqueueAgentRun: async ({ runId }: { runId: string }) => {
    enqueued.push(runId);
    return { runId, jobId: runId, status: "queued" };
  },
}));
vi.mock("../../../../packages/agents/src/wayflow-preflight", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  preflightWayflowAgent: async () => ({ code: "OK" }),
}));
vi.mock("@/lib/wayflow-bridge-auth", () => ({ isAuthorizedBridgeRequest: () => true }));

const DB_URL = process.env.SUPABASE_DB_URL ?? "";
const HAS_DB = DB_URL !== "" && !isPlaceholderDbUrl(DB_URL);
if (process.env.CINATRA_EXTENSION_TABLES_REALDB === "1" && !HAS_DB) {
  throw new Error("the items chosen at a start are proven on a live Postgres: set SUPABASE_DB_URL");
}
const describeDb = HAS_DB ? describe : describe.skip;

const S = `"${SCHEMA}"`;
const VOICE = "@example/start-voice-artifact";
const IDEA = "@example/start-idea-artifact";
const WRITER = "@example/start-writer-agent";
const ORG = `org-${randomUUID()}`;
const PERSON = `usr-${randomUUID()}`;
const TEAM = `team-${randomUUID()}`;
const SECOND_TEAM = `team-second-${randomUUID()}`;
const PROJECT = `project-${randomUUID()}`;
const SLOTS = [
  { slotId: "brandVoice", acceptedArtifactExtensions: [VOICE], selectionMode: "interactive", resolutionMode: "override" },
  { slotId: "ideas", acceptedArtifactExtensions: [IDEA], selectionMode: "autonomous", resolutionMode: "accumulate", maxItems: 2 },
];

type Owner = { level: "user" | "team" | "organization" | "workspace"; id: string; project?: string; org?: string };
type Answer = { runId?: string; status?: string; error?: string };
type Card = { selectedRefs: { artifactId: string }[]; selectionMode: string; candidates: { artifactId: string }[]; allocationToken: string; resolutionMode: string };

let admin: Client;
let dataRoot: string;
let schemaMade = false;
const madePublic: string[] = [];

/** A stored text of a type, owned as the test says. */
async function item(extension: string, owner: Owner): Promise<string> {
  const id = `item-${randomUUID()}`;
  const org = owner.org ?? ORG;
  const revision = `${id}-rev`;
  await admin.query(
    `INSERT INTO ${S}."resource" (id, org_id, kind, substance_key, mime, size_bytes, metadata, created_by)
     VALUES ($1,$2,'blob',$1,'text/markdown',1,'{}'::jsonb,'someone')`,
    [`res-${id}`, org],
  );
  await admin.query(
    `INSERT INTO ${S}."representation" (id, org_id, artifact_id, resource_id, revision, form, created_by)
     VALUES ($1,$2,$3,$4,1,'file','someone')`,
    [revision, org, id, `res-${id}`],
  );
  const visibility = { user: "private", team: "team", organization: "organization", workspace: "public" }[owner.level];
  await admin.query(
    `INSERT INTO ${S}."objects" (id, type, data, org_id, created_by, owner_level, owner_id, visibility, project_id, source)
     VALUES ($1,$2,$3::jsonb,$4,'someone',$5,$6,$7,$8,'test')`,
    [id, `${extension}:text`, JSON.stringify({ title: id, mime: "text/markdown", latestRepresentationRevisionId: revision }),
      org, owner.level, owner.id, visibility, owner.project ?? null],
  );
  await admin.query(
    `INSERT INTO ${S}."semantic_assertion" (id, org_id, artifact_id, extension, asserted_by, eligibility, assertion_basis)
     VALUES ($1,$2,$3,$4,'agent','eligible','classic')`,
    [`sa-${id}`, org, id, extension],
  );
  return id;
}

/** What `agent_run` answers a person in a chat. */
async function start(
  contextItems: { slotId: string; artifactId: string }[],
  at: { project?: string } = {},
): Promise<Answer> {
  const { createAgentBuilderPrimitiveHandlers } = await import("../../../../packages/agents/src/mcp/handlers");
  const { mcpRequestContextStorage } = await import("@cinatra-ai/mcp-server/request-context");
  return mcpRequestContextStorage.run(
    { ...(at.project ? { projectContext: { projectId: at.project } } : {}) } as never,
    () =>
      createAgentBuilderPrimitiveHandlers().agent_run({
        primitiveName: "agent_run",
        input: { templateId: "writer", inputParams: "{}", contextItems },
        actor: {
          actorType: "human", source: "mcp", launchOrigin: "chat", userId: PERSON, orgId: ORG, platformRole: "member",
          orgRole: "member", teamIds: directory.teams, projectGrants: directory.projects,
          projectIds: directory.projects.map((grant) => grant.projectId),
        } as never,
        mode: "agentic",
      }),
  ) as Promise<Answer>;
}

/** A call of the context step of the run, with a token of its own. */
async function step(kind: "resolve" | "finalize", runId: string, slotId: string, more: object = {}): Promise<unknown> {
  const { mintRunToken } = await import("@/lib/agent-run-token");
  const { setAgentRunTokenHash } = await import("@cinatra-ai/agents");
  const token = mintRunToken();
  await setAgentRunTokenHash(runId, token.tokenHash);
  const { POST } = await (kind === "resolve"
    ? import("@/app/api/context-resolve/route")
    : import("@/app/api/context-finalize/route"));
  const response = await POST(
    new Request(`http://localhost/api/context-${kind}`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-cinatra-run-token": token.token },
      body: JSON.stringify({ parentRunId: runId, parentPackageName: WRITER, slotId, ...more }),
    }),
  );
  const body = await response.json();
  expect(response.status, JSON.stringify(body)).toBe(200);
  return body;
}

/** What the product answers before the context card is shown. */
const card = (runId: string, slotId: string) => step("resolve", runId, slotId) as Promise<Card>;

/** The items the run has after the person pressed Continue with these ticks. */
async function itemsAfterContinue(runId: string, slotId: string, shown: Card, selectedRefs: object[]) {
  await step("finalize", runId, slotId, {
    selectionMode: shown.selectionMode,
    allocationToken: shown.allocationToken,
    userResponse: JSON.stringify({ slotId, resolutionMode: shown.resolutionMode, selectedRefs }),
  });
  const { listPickedContextItems } = await import("../context-item-read");
  return listPickedContextItems({ orgId: ORG, runId }).map((picked) => picked.artifactId);
}

const ticked = (shown: Card) => shown.selectedRefs.map((ref) => ref.artifactId);
const runs = async () => Number((await admin.query(`SELECT count(*) FROM ${S}."agent_runs"`)).rows[0].count);

async function expectRefused(answer: Answer, names: string, before: number) {
  expect(answer.error, JSON.stringify(answer)).toContain(names);
  expect(answer).not.toHaveProperty("runId");
  expect(await runs()).toBe(before);
  expect(enqueued).toEqual([]);
}

describeDb("items chosen for an agent when it is started (cinatra#7756)", () => {
  beforeAll(async () => {
    dataRoot = await mkdtemp(join(tmpdir(), "context-start-items-"));
    process.env.CINATRA_EXTENSION_DATA_ROOT = dataRoot;
    admin = new Client({ connectionString: DB_URL });
    await admin.connect();
    const { postgresSchema } = await import("@/lib/postgres-config");
    if (postgresSchema !== SCHEMA) throw new Error(`the product code uses the schema ${postgresSchema}, not this file's own`);
    await admin.query(`CREATE SCHEMA ${S}`);
    schemaMade = true;
    for (const [name, columns] of [
      ["user", `id text PRIMARY KEY, username text, name text NOT NULL, email text NOT NULL, "emailVerified" boolean NOT NULL`],
      ["organization", `id text PRIMARY KEY, slug text NOT NULL, name text NOT NULL, "createdAt" timestamptz NOT NULL, "archivedAt" timestamptz, "archiveEpoch" int`],
      ["team", `id text PRIMARY KEY, "organizationId" text, name text`],
      ["teamMember", `id text PRIMARY KEY, "teamId" text, "userId" text`],
      ["member", `id text PRIMARY KEY, "organizationId" text, "userId" text, "createdAt" timestamptz, role text`],
      ["oauthClient", `id text PRIMARY KEY, "clientId" text`],
    ]) {
      const { rows } = await admin.query("SELECT to_regclass($1) AS known", [`public."${name}"`]);
      if (rows[0].known) continue;
      await admin.query(`CREATE TABLE public."${name}" (${columns})`);
      madePublic.push(name);
    }
    await admin.query(`INSERT INTO public."organization" (id, name, slug, "createdAt") VALUES ($1,$1,$1,now())`, [ORG]);
    const { buildCreateStoreSchemaQueries } = await import("@/lib/drizzle-store");
    await replayStoreSchema(admin, buildCreateStoreSchemaQueries(SCHEMA));
    await admin.query(
      `INSERT INTO ${S}."projects" (id, name, slug, owner_level, owner_id, organization_id)
       VALUES ($1,'Example project',$1,'user','someone',$2)`,
      [PROJECT, ORG],
    );

    const { objectTypeRegistry } = await import("@cinatra-ai/objects/registry");
    for (const extension of [VOICE, IDEA]) {
      objectTypeRegistry.register(
        {
          type: `${extension}:text`,
          category: "content",
          schema: z.record(z.string(), z.unknown()),
          lifecycle: { states: ["active"], initial: "active", transitions: {} },
          renderers: {},
          isArtifact: true,
        } as never,
        extension,
      );
    }
    await admin.query(
      `INSERT INTO ${S}."agent_templates"
         (id, name, description, source_nl, compiled_plan, input_schema, approval_policy, status, package_name, org_id, owner_level, owner_id)
       VALUES ('writer','writer','','','[]','{}','{"steps":[]}','published',$1,$2,'organization',$2)`,
      [WRITER, ORG],
    );
    const flow = join(dataRoot, ".agent-mount", "example", "start-writer-agent", "cinatra");
    await mkdir(flow, { recursive: true });
    await writeFile(join(flow, "oas.json"), JSON.stringify({ metadata: { cinatra: { contextSlots: SLOTS } } }));
    await import("@/lib/register-context-start-picks");
  }, 180_000);

  afterAll(async () => {
    delete process.env.CINATRA_EXTENSION_DATA_ROOT;
    if (dataRoot) await rm(dataRoot, { recursive: true, force: true });
    if (!admin) return;
    if (schemaMade) await admin.query(`DROP SCHEMA ${S} CASCADE`);
    await admin.query(`DELETE FROM public."organization" WHERE id = $1`, [ORG]);
    for (const name of madePublic) await admin.query(`DROP TABLE public."${name}"`);
    await admin.end();
  });

  beforeEach(() => {
    directory.org = ORG;
    directory.teams = [TEAM];
    directory.projects = [{ projectId: PROJECT, role: "write" }];
    enqueued.length = 0;
  });

  // red-first-expect: the chosen item is ticked
  it("starts an agent with an item for a slot, and the context card shows that item ticked", async () => {
    const other = await item(IDEA, { level: "organization", id: ORG });
    const chosen = await item(IDEA, { level: "organization", id: ORG });
    const { runId } = await start([{ slotId: "ideas", artifactId: chosen }]);
    const shown = await card(runId!, "ideas");
    expect(ticked(shown), "the chosen item is ticked").toEqual([chosen]);
    expect(shown.selectionMode).toBe("interactive");
    expect(shown.candidates.map((ref) => ref.artifactId)).toEqual(expect.arrayContaining([other, chosen]));
  });

  // red-first-expect: after Continue
  it("gives the run the ticked item when the person continues, and nothing when the person takes the tick away", async () => {
    const chosen = await item(IDEA, { level: "organization", id: ORG });
    for (const keeps of [true, false]) {
      const { runId } = await start([{ slotId: "ideas", artifactId: chosen }]);
      const shown = await card(runId!, "ideas");
      const has = await itemsAfterContinue(runId!, "ideas", shown, keeps ? shown.selectedRefs : []);
      expect(has, "after Continue").toEqual(keeps ? [chosen] : []);
    }
  });

  // red-first-expect: to contain
  it("refuses an unreadable item, a misfit and one too many, names it, and creates no run", async () => {
    const unreadable = await item(VOICE, { level: "user", id: "someone-else" });
    const misfit = await item(IDEA, { level: "organization", id: ORG });
    const voices = [await item(VOICE, { level: "organization", id: ORG }), await item(VOICE, { level: "organization", id: ORG })];
    const before = await runs();
    await expectRefused(await start([{ slotId: "brandVoice", artifactId: unreadable }]), `Item ${unreadable} cannot be used`, before);
    await expectRefused(await start([{ slotId: "brandVoice", artifactId: misfit }]), `Item ${misfit} cannot be used`, before);
    await expectRefused(
      await start(voices.map((artifactId) => ({ slotId: "brandVoice", artifactId }))),
      `Item ${voices[1]} is one too many`,
      before,
    );
  });

  // red-first-expect: of every scope
  it("takes an item of each scope the person reads, and refuses the same scope of others", async () => {
    const scopes: { scope: string; project?: string; mine: Owner; others: Owner }[] = [
      { scope: "personal", mine: { level: "user", id: PERSON }, others: { level: "user", id: "someone-else" } },
      { scope: "team", mine: { level: "team", id: TEAM }, others: { level: "team", id: "team-of-others" } },
      { scope: "organization", mine: { level: "organization", id: ORG }, others: { level: "organization", id: "org-of-others", org: "org-of-others" } },
      { scope: "workspace", mine: { level: "workspace", id: "workspace" }, others: { level: "workspace", id: "workspace", project: "project-of-others" } },
      { scope: "project", project: PROJECT, mine: { level: "organization", id: ORG, project: PROJECT }, others: { level: "organization", id: ORG, project: "project-of-others" } },
    ];
    for (const { scope, project, mine, others } of scopes) {
      const readable = await item(IDEA, mine);
      const foreign = await item(IDEA, others);
      const before = await runs();
      await expectRefused(await start([{ slotId: "ideas", artifactId: foreign }], { project }), `Item ${foreign} cannot be used`, before);
      const started = await start([{ slotId: "ideas", artifactId: readable }], { project });
      expect(started.error, `of every scope: ${scope}`).toBeUndefined();
      expect(ticked(await card(started.runId!, "ideas")), scope).toEqual([readable]);
      enqueued.length = 0;
    }
  });

  // red-first-expect: to contain
  it("refuses an item outside the scope of the agent, though the person can read it", async () => {
    directory.teams = [TEAM, SECOND_TEAM];
    const outside = await item(IDEA, { level: "team", id: SECOND_TEAM });
    const inside = await item(IDEA, { level: "team", id: TEAM });
    await admin.query(`UPDATE ${S}."agent_templates" SET owner_level = 'team', owner_id = $1`, [TEAM]);
    await expectRefused(await start([{ slotId: "ideas", artifactId: outside }]), `Item ${outside} cannot be used`, await runs());
    const started = await start([{ slotId: "ideas", artifactId: inside }]);
    expect(ticked(await card(started.runId!, "ideas"))).toEqual([inside]);
  });
});
