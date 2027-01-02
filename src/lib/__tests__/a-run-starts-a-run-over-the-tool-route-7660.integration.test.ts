/**
 * A run calls `agent_run` over the real tool route, on a real database (cinatra#7660).
 *
 * The run signs its call with its own token and the proof of its running step. The new run takes
 * the start place from the row of that run; the arguments of the call do not name it.
 *
 * Stand-ins: the job queue, the request headers of the framework, and an agent runtime that
 * answers the question whether the agent is loaded. All names are made up.
 */
import { generateKeyPairSync, randomUUID } from "node:crypto";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { Client } from "pg";
import { afterAll, beforeAll, expect, it, describe, vi } from "vitest";
import { buildCreateStoreSchemaQueries } from "@/lib/drizzle-store";
import { isPlaceholderDbUrl } from "@/lib/test-support/placeholder-db-url";
import { replayStoreSchema } from "@/lib/test-support/store-schema-replay";

const queued = vi.hoisted(() => [] as string[]);
vi.mock("next/headers", () => ({
  headers: async () => new Headers(),
  cookies: async () => ({ get: () => undefined, getAll: () => [] }),
}));
vi.mock("@/lib/agent-run-enqueue", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  enqueueAgentRun: async ({ runId }: { runId: string }) => {
    queued.push(runId);
    return { runId, jobId: runId, status: "queued" };
  },
}));

const DB_URL = process.env.SUPABASE_DB_URL ?? "";
const HAS_DB = DB_URL !== "" && !isPlaceholderDbUrl(DB_URL);
if (process.env.CINATRA_LIFECYCLE_MOMENT_REALDB === "1" && !HAS_DB && process.env.X2928_ALLOW_SKIP !== "1") {
  throw new Error("test:lifecycle-moment needs SUPABASE_DB_URL");
}
/**
 * The throwaway schema of this tier (vitest/integration/2928.config.ts), and the only one this
 * file drops: the name stands here and never comes from the environment.
 */
const SCHEMA = "cinatra_x2928";
/** The product code writes to the schema of the environment. Any other one may hold real data. */
function refuseAnyOtherSchema(bound: string | undefined): void {
  if (bound === SCHEMA) return;
  throw new Error(
    `This test drops the schema it works in. It runs only with SUPABASE_SCHEMA=${SCHEMA} (pnpm test:lifecycle-moment), not with ${bound ?? "none set"}.`,
  );
}
if (HAS_DB) refuseAnyOtherSchema(process.env.SUPABASE_SCHEMA);
const RUNS = `"${SCHEMA}"."agent_runs"`;
const ORG = "org-tool-route-7660";
const PERSON = "person-tool-route-7660";
const PACKAGE = "@test-7660/tool-route-agent";
const TEAM = "team-tool-route-7660";
const TEAM_PACKAGE = "@test-7660/team-agent";
const STEP = "ask";
/** The place of a run of the organization, and of a personal run. */
const OF_ORG = [{ tier: "organization", id: ORG }];
const OF_PERSON = [{ tier: "user", id: PERSON }, { tier: "organization", id: ORG }];
const TEAM_PLACE = { v: 1, kind: "team", id: "team-7660" };

const node = (id: string, type: string, more: object = {}) => ({ component_type: type, id, name: id, ...more });
const FLOW = JSON.stringify({
  component_type: "Flow",
  agentspec_version: "26.1.0",
  id: "flow",
  name: "flow",
  start_node: { $component_ref: "start" },
  nodes: ["start", STEP, "end"].map((id) => ({ $component_ref: id })),
  control_flow_connections: [],
  data_flow_connections: [],
  $referenced_components: {
    start: node("start", "StartNode"),
    [STEP]: node(STEP, "ApiNode", { url: "{{CINATRA_BASE_URL}}/api/llm-bridge", http_method: "POST", data: {}, metadata: {} }),
    end: node("end", "EndNode"),
  },
});

const runtime = createServer((_request, response) => {
  response.setHeader("content-type", "application/json");
  response.end("{}");
});
let db: Client;
let templateId: string;
let teamTemplateId: string;

/** This run is at its step now; the answer is the token that the step calls its tools with. */
async function atItsStep(runId: string): Promise<string> {
  const { bindRunStepToolPolicy, createRunStepToolPolicy } = await import("../../../packages/agents/src/agent-run-serde");
  const { issueAgentRunMcpActorToken } = await import("@/lib/agent-run-mcp-actor-token");
  const contextId = `ctx-${randomUUID()}`;
  const executionAttemptId = randomUUID();
  const { rows } = await db.query(
    `UPDATE ${RUNS} SET status = 'running', execution_attempt_id = $2, a2a_context_id = $3,
       execution_deadline_at = now() + interval '1 hour' WHERE id = $1 RETURNING obo_ceiling`,
    [runId, executionAttemptId, contextId],
  );
  const policy = createRunStepToolPolicy({ contextId, rawSource: FLOW });
  await bindRunStepToolPolicy({ orgId: ORG, runId, executionAttemptId, policy, authority: { orgId: ORG, can: () => true } as never });
  return issueAgentRunMcpActorToken({
    delegation: "agent_run",
    userId: PERSON,
    orgId: ORG,
    runId,
    platformRole: "member",
    oboCeiling: JSON.parse(rows[0].obo_ceiling),
    executionAttemptId,
    verifiedStepId: STEP,
    verifiedExecutedSource: {
      contextId,
      stepId: STEP,
      executionAttemptId,
      sourceSha256: policy.sourceSha256,
      executedSourceSha256: policy.executedSourceSha256,
      declarationSourceSha256: policy.declarationSourceSha256,
    },
  } as never);
}

/** The run calls `agent_run`; the answer is the row of the run it started. */
async function startsARun(runId: string, more: object = {}) {
  const { POST } = await import("@/app/api/mcp/route");
  const token = await atItsStep(runId);
  const audience = JSON.parse(Buffer.from(token.split(".")[1]!, "base64url").toString()).aud as string;
  const response = await POST(
    new Request(audience, {
      method: "POST",
      headers: {
        authorization: `Bearer ${token}`,
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: { name: "agent_run", arguments: { packageName: PACKAGE, ...more } },
      }),
    }) as never,
  );
  const body = await response.text();
  const started = JSON.parse(body).result?.structuredContent?.runId as string | undefined;
  expect(started, body).toBeTruthy();
  expect(queued).toContain(started);
  const { rows } = await db.query(
    `SELECT id, launch_producer, started_by_run_id, launch_scope_anchor FROM ${RUNS} WHERE id = $1`,
    [started],
  );
  expect(rows).toHaveLength(1);
  return rows[0] as { id: string };
}

async function firstRun(place: object | null, ceiling: object[] = OF_ORG): Promise<string> {
  const id = `run-${randomUUID()}`;
  await db.query(
    `INSERT INTO ${RUNS} (id, template_id, org_id, run_by, input_params, status, launch_scope_anchor, obo_ceiling)
     VALUES ($1, $2, $3, $4, '{}', 'running', $5, $6)`,
    [id, templateId, ORG, PERSON, place && JSON.stringify(place), JSON.stringify(ceiling)],
  );
  return id;
}

/** The real issue of the right to run a command, with the real readers of the run and its agent. */
async function commandVoucher(runId: string) {
  const { mintExecutionSession, sealExecutionSession } = await import("@cinatra-ai/llm/execution-plane");
  const { createCommandVoucherMinter, createEd25519VoucherSigner } = await import("@/lib/execution/execution-voucher-mint");
  const { readAgentRunById, readAgentTemplateById } = await import("../../../packages/agents/src/store");
  const secret = "test-only";
  return createCommandVoucherMinter({
    aud: "urn:test",
    signer: createEd25519VoucherSigner(generateKeyPairSync("ed25519").privateKey),
    livenessProbe: async () => "alive",
    readRun: async (id) => (await readAgentRunById(id)) as never,
    readTemplate: async (id) => (await readAgentTemplateById(id)) as never,
    resolveEgressPolicy: () => ({ mode: "none" }),
    audit: () => {},
    carrierSecret: secret,
  })({
    sessionCarrier: sealExecutionSession(mintExecutionSession({ orgId: ORG, userId: PERSON, surface: "agent_run", runId }), { secret, nowMs: Date.now() }),
    jobId: "job",
    command: "true",
    commandId: "command",
  });
}

const removePeople = async () => {
  await db.query(`DELETE FROM public."teamMember" WHERE "teamId" = $1`, [TEAM]);
  await db.query(`DELETE FROM public."team" WHERE id = $1`, [TEAM]);
  await db.query(`DELETE FROM public."member" WHERE "organizationId" = $1`, [ORG]);
  await db.query(`DELETE FROM public."organization" WHERE id = $1`, [ORG]);
  await db.query(`DELETE FROM public."user" WHERE id = $1`, [PERSON]);
};

it.each([undefined, "", "cinatra", "cinatra_x2928_other"])("refuses to run with the schema %j", (bound) => {
  expect(() => refuseAnyOtherSchema(bound)).toThrow("It runs only with SUPABASE_SCHEMA=cinatra_x2928");
});

describe.skipIf(!HAS_DB)("a run starts a run over the tool route (cinatra#7660)", () => {
  beforeAll(async () => {
    await new Promise<void>((ready) => runtime.listen(0, "localhost", ready));
    vi.stubEnv("WAYFLOW_BASE_URL", `http://localhost:${(runtime.address() as AddressInfo).port}`);
    db = new Client({ connectionString: DB_URL });
    await db.connect();
    await db.query(`DROP SCHEMA IF EXISTS "${SCHEMA}" CASCADE`);
    await replayStoreSchema(db, buildCreateStoreSchemaQueries(SCHEMA));
    await removePeople();
    await db.query(`INSERT INTO public."organization" (id, name, slug, "createdAt") VALUES ($1, $1, $1, now())`, [ORG]);
    await db.query(
      `INSERT INTO public."user" (id, name, email, "emailVerified", role) VALUES ($1, $1, $1 || '@example.test', false, 'user')`,
      [PERSON],
    );
    await db.query(
      `INSERT INTO public."member" (id, "organizationId", "userId", "createdAt", role) VALUES ($1, $2, $1, now(), 'member')`,
      [PERSON, ORG],
    );
    await db.query(`INSERT INTO public."team" (id, name, slug, "organizationId", "createdAt") VALUES ($1, $1, $1, $2, now())`, [TEAM, ORG]);
    await db.query(`INSERT INTO public."teamMember" (id, "teamId", "userId", role) VALUES ($1, $1, $2, 'member')`, [TEAM, PERSON]);
    await import("@/lib/authz/owner-containment-resolver");
    templateId = `t_${randomUUID()}`;
    const { createAgentTemplate } = await import("../../../packages/agents/src/store");
    const agent = (id: string, packageName: string, ownerLevel: string, ownerId: string) => createAgentTemplate({
      id,
      name: packageName,
      packageName,
      status: "published",
      sourceNl: "test",
      compiledPlan: [],
      inputSchema: {},
      approvalPolicy: { steps: [] },
      orgId: ORG,
      creatorId: PERSON,
      ownerLevel,
      ownerId,
    } as never);
    await agent(templateId, PACKAGE, "organization", ORG);
    teamTemplateId = `t_${randomUUID()}`;
    await agent(teamTemplateId, TEAM_PACKAGE, "team", TEAM);
  });

  afterAll(async () => {
    vi.unstubAllEnvs();
    runtime.close();
    await removePeople();
    await db.query(`DROP SCHEMA IF EXISTS "${SCHEMA}" CASCADE`);
    await db.end();
  });

  it("the new run takes the start place of the run that called, and so does the next one", async () => {
    const first = await firstRun(TEAM_PLACE);
    const second = await startsARun(first);
    expect(second).toMatchObject({ launch_producer: "chat_or_widget_dispatch", started_by_run_id: first, launch_scope_anchor: TEAM_PLACE });
    const third = await startsARun(second.id);
    expect(third).toMatchObject({ started_by_run_id: second.id, launch_scope_anchor: TEAM_PLACE });
  });

  it("a personal run starts the agent of a team; the new run stores both places and gets its voucher (cinatra#7659)", async () => {
    const started = await startsARun(await firstRun(null, OF_PERSON), { packageName: TEAM_PACKAGE });
    const { rows } = await db.query(`SELECT obo_ceiling FROM ${RUNS} WHERE id = $1`, [started.id]);
    expect(JSON.parse(rows[0].obo_ceiling)).toEqual(expect.arrayContaining([
      { tier: "user", id: PERSON, within: [{ tier: "team", id: TEAM }] },
      { tier: "organization", id: ORG },
    ]));
    expect(await commandVoucher(started.id)).toMatchObject({ ok: true, claims: { runId: started.id } });
  });

  it.each(["agent_as_tool", "external_a2a_invocation"])("a start by %s that hands over the place of a personal run stores both places (cinatra#7659)", async (producer) => {
    const { launchAgentRun } = await import("../../../packages/agents/src/lifecycle-coordinator");
    const id = `run-${randomUUID()}`;
    await launchAgentRun({
      producer, frame: null, authority: { orgId: ORG, can: () => true },
      dispatch: { kind: "caller_dispatches", why: "the test looks at the creation" },
      create: { kind: "full", input: { id, templateId: teamTemplateId, orgId: ORG, inputParams: {}, runBy: PERSON, parentOboCeiling: OF_PERSON } },
    } as never);
    const { rows } = await db.query(`SELECT obo_ceiling::json AS place FROM ${RUNS} WHERE id = $1`, [id]);
    expect(rows[0].place).toContainEqual({ tier: "user", id: PERSON, within: [{ tier: "team", id: TEAM }] });
  });

  it("a flow step of that run makes a dashboard for the person, and none for the team, which is outside its place (cinatra#7659)", async () => {
    const started = await startsARun(await firstRun(null, OF_PERSON), { packageName: TEAM_PACKAGE });
    await atItsStep(started.id);
    const { registerDashboardArtifactTwinWriter } = await import("@/lib/dashboards/dashboard-artifact-twin-writer");
    registerDashboardArtifactTwinWriter();
    const { readAgentRunById } = await import("../../../packages/agents/src/store");
    const { runDashboardCreate } = await import("@/app/api/agents/passthrough/run-dashboard-create");
    const run = (await readAgentRunById(started.id))!;
    const dashboardOf = (ownerLevel: string, ownerId: string) => runDashboardCreate({
      binding: { runId: run.id, executionAttemptId: run.executionAttemptId },
      run,
      input: { name: "Example", ownerLevel, ownerId, config: { portlets: [], layoutMode: "grid", grid: { cols: 12, rowHeight: 50, minW: 3, minH: 4 } } },
    });
    expect(await dashboardOf("user", PERSON)).toMatchObject({ ok: true });
    expect(await dashboardOf("team", TEAM)).toMatchObject({ ok: false, error: { code: "forbidden", message: expect.stringContaining("dashboards.create forbidden") } });
    // The step names no role in the team, which is refused as well. So the check itself is asked with that role: only the place is left to refuse.
    const { resolveDashboardAccess } = await import("../../../packages/dashboards/src/permissions");
    const administrator = { userId: PERSON, organizationId: ORG, teamIds: [TEAM], teamRoles: { [TEAM]: "admin" as const } };
    const ofTheTeam = { organizationId: ORG, ownerLevel: "team", ownerId: TEAM, entityType: "team", projectId: null } as Parameters<typeof resolveDashboardAccess>[0];
    expect(resolveDashboardAccess(ofTheTeam, administrator).canWrite).toBe(true);
    expect(resolveDashboardAccess(ofTheTeam, { ...administrator, oboCeiling: run.oboCeiling! }).canWrite).toBe(false);
  });

  it("a calling run without a start place gives none, whatever the call says", async () => {
    const first = await firstRun(null);
    const place = { v: 1, kind: "workspace" };
    const started = await startsARun(first, { launchScopeAnchor: place, inputParams: JSON.stringify({ launchScopeAnchor: place }) });
    expect(started).toMatchObject({ started_by_run_id: first, launch_scope_anchor: null });
  });
});
