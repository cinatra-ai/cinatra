/**
 * ITEMS CHOSEN FOR AN AGENT WHEN IT IS STARTED, ON A REAL POSTGRES (cinatra#7756).
 *
 * The whole `agent_run` handler makes the run and the check of the items is the
 * product's own. The card is followed over its real edges: the answer of the
 * resolve route goes over the edges and the message of the flow runtime's own
 * context template into core's step, which makes the values of the card. An
 * untouched Continue sends those values through the product's own envelope to
 * the finalize route, and the run's items are read back. A repair run is made by
 * the product's own dispatch of a stored repair. Substituted: the user
 * directory (who is a member, in which teams, with which projects), the probe of
 * the flow runtime, the job queue, the event stream that carries the card, and
 * the secret between the flow runtime and the route.
 */
import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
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
const cards = vi.hoisted(() => [] as [Record<string, unknown>, string, Record<string, unknown>, string][]);
vi.mock("@cinatra-ai/agent-ui-protocol/server", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  readLatestAgUiInterrupt: async () => {
    const last = cards.at(-1);
    return last ? { schema: last[0], xRenderer: last[1], values: last[2], reviewTaskId: last[3] } : null;
  },
  DualAdapterDispatch: class {
    onInterrupt = (...card: (typeof cards)[number]) => void cards.push(card);
    onText() {}
    onTextChunk() {}
    onToolCall() {}
    onState() {}
    onError() {}
    onFinish() {}
    onResume() {}
  },
}));
vi.mock("@cinatra-ai/a2a", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  rememberLatestWayflowGateTask: async () => undefined,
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

type Owner = { level: "user" | "team" | "organization" | "workspace"; id: string; project?: string; org?: string; open?: boolean };
type Answer = { runId?: string; status?: string; error?: string };
type Refs = { artifactId: string }[];
type Resolved = Record<string, unknown> & { selectionMode: string; allocationToken: string };
type Card = { renderer: string; values: { selectedRefs: Refs; candidates: Refs } & Record<string, unknown>; resolved: Resolved };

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
  const visibility = owner.open
    ? "organization"
    : { user: "private", team: "team", organization: "organization", workspace: "public" }[owner.level];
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

type Node = { id?: string; message?: string };
type Edge = { source_output: string; destination_node: { $component_ref: string }; destination_input: string };

/** The message the context step of the flow sends, from the template the flow runtime adds to every agent. */
async function messageOfTheFlow(resolved: Resolved): Promise<string> {
  const template = JSON.parse(
    await readFile(join(process.cwd(), "docker/wayflow/context_subflow_template.json"), "utf8"),
  ) as object;
  const nodes: Node[] = [];
  const edges: Edge[] = [];
  const collect = (value: unknown): void => {
    if (typeof value !== "object" || value === null) return;
    if ("message" in value) nodes.push(value as Node);
    if ("destination_input" in value) edges.push(value as unknown as Edge);
    Object.values(value).forEach(collect);
  };
  collect(template);
  const emit = nodes.find((node) => node.id?.endsWith("-emit_context_payload"));
  const into = new Map(
    edges
      .filter((edge) => edge.destination_node.$component_ref === emit?.id)
      .map((edge) => [edge.destination_input, resolved[edge.source_output]]),
  );
  return emit!.message!
    .replace(/\{#.*?#\}/g, "")
    .replace(/\{\{ (\w+) \| tojson \}\}/g, (_all, name: string) => JSON.stringify(into.get(name)));
}

/** The context card of the run, as core makes it when the flow stops at its context step. */
async function card(runId: string, slotId: string): Promise<Card> {
  const resolved = (await step("resolve", runId, slotId)) as Resolved;
  await admin.query(`UPDATE ${S}."agent_runs" SET status = 'running' WHERE id = $1`, [runId]);
  const { readAgentRunById } = await import("@cinatra-ai/agents");
  const { handleWayflowTaskState } = await import("../../../../packages/agents/src/execution");
  cards.length = 0;
  await handleWayflowTaskState({
    authority: { orgId: ORG, can: () => true } as never,
    runId,
    run: (await readAgentRunById(runId))!,
    fromStatus: "running",
    task: {
      id: `task-${randomUUID()}`, contextId: runId, status: { state: "input-required", message: { parts: [] } }, metadata: {},
      history: [{ role: "agent", parts: [{ kind: "text", text: await messageOfTheFlow(resolved) }] }],
    } as never,
  });
  expect(cards).toHaveLength(1);
  return { renderer: cards[0]![1], values: cards[0]![2] as Card["values"], resolved };
}

/** The items the run has after Continue: pressed on the untouched card, or with these ticks. */
async function itemsAfterContinue(runId: string, slotId: string, shown: Card, ticks?: object[]) {
  const { withContextSelectorEnvelope } = await import("../../../../packages/agents/src/hitl-gate-submit");
  const values = ticks ? { ...shown.values, selectedRefs: ticks } : shown.values;
  const { userResponse } = withContextSelectorEnvelope(shown.renderer, values, {});
  await step("finalize", runId, slotId, {
    selectionMode: shown.resolved.selectionMode,
    allocationToken: shown.resolved.allocationToken,
    userResponse,
  });
  const { listPickedContextItems } = await import("../context-item-read");
  return listPickedContextItems({ orgId: ORG, runId }).map((picked) => picked.artifactId);
}

/** The run that the product's dispatch makes for a repair of this run. */
async function repairOf(runId: string): Promise<string> {
  const id = `repair-${randomUUID()}`;
  await admin.query(
    `INSERT INTO ${S}."lifecycle_repair"
       (id, lineage_id, gate_id, org_id, producer_run_id, base_artifact_id, base_representation_revision_id,
        expected_base_revision_id, findings, continuation_mode, attempt, route, status, idempotency_key)
     VALUES ($1,$1,$1,$2,$3,$1,$1,$1,'[]'::jsonb,'async_effects_gated',1,'producer_repair','requested',$1)`,
    [id, ORG, runId],
  );
  const { dispatchPendingProducerRepairs, repairRunId } = await import(
    "../../../../packages/agents/src/lifecycle-repair-dispatch-store"
  );
  expect(await dispatchPendingProducerRepairs()).toMatchObject({ dispatched: 1, failed: 0, escalated: 0 });
  return repairRunId(id);
}

/** An item that the slot does not offer without a choice, chosen and confirmed; then what a repair of that run takes. */
async function repairAfterChoosing(slotId: string, items: string[]) {
  const planned = idsOf(((await step("resolve", (await start([])).runId!, slotId)) as { plannedRefs: Refs }).plannedRefs);
  const chosen = items.find((id) => !planned.includes(id))!;
  const runId = (await start([{ slotId, artifactId: chosen }])).runId!;
  expect(await itemsAfterContinue(runId, slotId, await card(runId, slotId))).toEqual([chosen]);
  const resolved = (await step("resolve", await repairOf(runId), slotId)) as Resolved & { plannedRefs: Refs };
  return { chosen, takes: idsOf(resolved.plannedRefs), mode: resolved.selectionMode };
}

const idsOf = (refs: Refs) => refs.map((ref) => ref.artifactId);
const ticked = (shown: Card) => idsOf(shown.values.selectedRefs);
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
    // Where the module is not there yet, the cases fail one by one.
    await import("@/lib/register-context-start-picks").catch(() => undefined);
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

  /** Three items the person can read, and nothing else that the slot takes. */
  async function threeIdeas(): Promise<[string, string, string]> {
    await admin.query(`UPDATE ${S}."objects" SET deleted_at = now() WHERE type = $1`, [`${IDEA}:text`]);
    const owner: Owner = { level: "organization", id: ORG };
    return [await item(IDEA, owner), await item(IDEA, owner), await item(IDEA, owner)];
  }
  const chooseIdea = async (artifactId: string) => (await start([{ slotId: "ideas", artifactId }])).runId!;

  it("starts an agent with an item for a slot, and the context card shows that item ticked", async () => {
    for (const chosen of await threeIdeas()) {
      const shown = await card(await chooseIdea(chosen), "ideas");
      expect(ticked(shown), "the chosen item is ticked").toEqual([chosen]);
      // The slot takes two items: the card offers the chosen one and one more.
      expect(idsOf(shown.values.candidates)).toHaveLength(2);
      expect(idsOf(shown.values.candidates)).toContain(chosen);
    }
  });

  it("gives the run the chosen item and no other after an untouched Continue, and nothing when the tick is taken away", async () => {
    const [, chosen] = await threeIdeas();
    for (const keeps of [true, false]) {
      const runId = await chooseIdea(chosen);
      const shown = await card(runId, "ideas");
      const has = await itemsAfterContinue(runId, "ideas", shown, keeps ? undefined : []);
      expect(has, "after Continue").toEqual(keeps ? [chosen] : []);
    }
  });

  it("ticks nothing and gives the run nothing when the chosen item is deleted before the card opens", async () => {
    const [, chosen] = await threeIdeas();
    const runId = await chooseIdea(chosen);
    await admin.query(`UPDATE ${S}."objects" SET deleted_at = now() WHERE id = $1`, [chosen]);
    const shown = await card(runId, "ideas");
    expect(ticked(shown), "no other item is ticked").toEqual([]);
    expect(idsOf(shown.values.candidates)).toHaveLength(2);
    expect(await itemsAfterContinue(runId, "ideas", shown)).toEqual([]);
  });

  it("ticks nothing when the chosen item has a new revision before the card opens", async () => {
    const [, chosen] = await threeIdeas();
    const runId = await chooseIdea(chosen);
    await admin.query(
      `INSERT INTO ${S}."representation" (id, org_id, artifact_id, resource_id, revision, form, created_by)
       VALUES ($1,$2,$3,$4,2,'file','someone')`,
      [`${chosen}-rev-2`, ORG, chosen, `res-${chosen}`],
    );
    await admin.query(
      `UPDATE ${S}."objects" SET data = jsonb_set(data, '{latestRepresentationRevisionId}', to_jsonb($2::text)) WHERE id = $1`,
      [chosen, `${chosen}-rev-2`],
    );
    const shown = await card(runId, "ideas");
    expect(shown.values.candidates).toContainEqual(expect.objectContaining({ artifactId: chosen, representationRevisionId: `${chosen}-rev-2` }));
    expect(ticked(shown), "no item is ticked").toEqual([]);
  });

  it("leaves a run without a choice as it was: every item the card offers is ticked", async () => {
    await admin.query(`UPDATE ${S}."objects" SET deleted_at = now() WHERE type = $1`, [`${VOICE}:text`]);
    const voice = await item(VOICE, { level: "organization", id: ORG });
    const runId = (await start([])).runId!;
    const shown = await card(runId, "brandVoice");
    expect(ticked(shown)).toEqual([voice]);
    expect(shown.values.selectedRefs).toEqual(shown.values.candidates);
    expect(await itemsAfterContinue(runId, "brandVoice", shown)).toEqual([voice]);
  });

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

  it("takes an item of each scope the person reads, and refuses a personal, team, organization and project item of others", async () => {
    const scopes: { scope: string; project?: string; mine: Owner; others?: Owner }[] = [
      { scope: "personal", mine: { level: "user", id: PERSON }, others: { level: "user", id: "someone-else" } },
      { scope: "team", mine: { level: "team", id: TEAM }, others: { level: "team", id: "team-of-others" } },
      { scope: "organization", mine: { level: "organization", id: ORG }, others: { level: "organization", id: "org-of-others", org: "org-of-others" } },
      { scope: "workspace", mine: { level: "workspace", id: "workspace" } },
      { scope: "project", project: PROJECT, mine: { level: "organization", id: ORG, project: PROJECT }, others: { level: "organization", id: ORG, project: "project-of-others" } },
    ];
    for (const { scope, project, mine, others } of scopes) {
      const readable = await item(IDEA, mine);
      if (others) {
        const foreign = await item(IDEA, others);
        const before = await runs();
        await expectRefused(await start([{ slotId: "ideas", artifactId: foreign }], { project }), `Item ${foreign} cannot be used`, before);
      }
      const started = await start([{ slotId: "ideas", artifactId: readable }], { project });
      expect(started.error, `of every scope: ${scope}`).toBeUndefined();
      expect(ticked(await card(started.runId!, "ideas")), scope).toEqual([readable]);
      enqueued.length = 0;
    }
  });

  it("refuses an item outside the scope of the agent, though the person can read it", async () => {
    directory.teams = [TEAM, SECOND_TEAM];
    const outside = await item(IDEA, { level: "team", id: SECOND_TEAM });
    const inside = await item(IDEA, { level: "team", id: TEAM });
    await admin.query(`UPDATE ${S}."agent_templates" SET owner_level = 'team', owner_id = $1`, [TEAM]);
    await expectRefused(await start([{ slotId: "ideas", artifactId: outside }]), `Item ${outside} cannot be used`, await runs());
    const started = await start([{ slotId: "ideas", artifactId: inside }]);
    expect(ticked(await card(started.runId!, "ideas"))).toEqual([inside]);
  });

  it("gives a repair the item chosen at the start, in a slot for one item", async () => {
    await admin.query(`UPDATE ${S}."objects" SET deleted_at = now() WHERE type = $1`, [`${VOICE}:text`]);
    const voices = [await item(VOICE, { level: "organization", id: ORG }), await item(VOICE, { level: "organization", id: ORG })];
    const { chosen, takes, mode } = await repairAfterChoosing("brandVoice", voices);
    expect(takes, "the repair takes the chosen item").toEqual([chosen]);
    expect(mode, "without asking again").toBe("autonomous");
  });

  it("gives a repair the item chosen at the start, in a slot whose maximum would leave it out", async () => {
    const { chosen, takes, mode } = await repairAfterChoosing("ideas", await threeIdeas());
    expect(takes, "the repair takes the chosen item").toEqual([chosen]);
    expect(mode, "without asking again").toBe("autonomous");
  });

  it("takes for a personal, a team and an organization agent what its run may read, and refuses the rest", async () => {
    directory.teams = [TEAM, SECOND_TEAM];
    const items = {
      own: await item(IDEA, { level: "user", id: PERSON }),
      team: await item(IDEA, { level: "team", id: TEAM }),
      secondTeam: await item(IDEA, { level: "team", id: SECOND_TEAM }),
      secondTeamOpen: await item(IDEA, { level: "team", id: SECOND_TEAM, open: true }),
      organization: await item(IDEA, { level: "organization", id: ORG }),
      workspace: await item(IDEA, { level: "workspace", id: "workspace" }),
      ofOthers: await item(IDEA, { level: "user", id: "someone-else" }),
    };
    const table: { level: Owner["level"]; id: string; takes: (keyof typeof items)[] }[] = [
      { level: "user", id: PERSON, takes: ["own", "team", "secondTeam", "secondTeamOpen", "organization", "workspace"] },
      { level: "team", id: TEAM, takes: ["team", "secondTeamOpen", "organization", "workspace"] },
      { level: "organization", id: ORG, takes: ["own", "team", "secondTeam", "secondTeamOpen", "organization", "workspace"] },
    ];
    for (const { level, id, takes } of table) {
      await admin.query(`UPDATE ${S}."agent_templates" SET owner_level = $1, owner_id = $2`, [level, id]);
      const taken: string[] = [];
      for (const [name, artifactId] of Object.entries(items)) {
        const before = await runs();
        const started = await start([{ slotId: "ideas", artifactId }]);
        enqueued.length = 0;
        if (started.error) {
          await expectRefused(started, `Item ${artifactId} cannot be used`, before);
          continue;
        }
        taken.push(name);
        const shown = await card(started.runId!, "ideas");
        expect(ticked(shown), `${level}: ${name}`).toEqual([artifactId]);
        expect(await itemsAfterContinue(started.runId!, "ideas", shown), `${level}: ${name}`).toEqual([artifactId]);
      }
      expect(taken, `an agent of the scope ${level}`).toEqual(takes);
    }
  });
});
