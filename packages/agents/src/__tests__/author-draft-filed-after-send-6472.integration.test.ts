/**
 * cinatra#6472 — THE AUTHOR AGENT'S DRAFT IS FILED AFTER THE PERSON'S SEND, ON A REAL DATABASE.
 *
 * The flow drafts, asks the person on a paused step, and files. Real: the passthrough route, the run and its bound flow,
 * the signed step proof, the recorded answers of the person, the draft checks and the single use of the send. Doubles:
 * the two short-lived records in Redis (the model step's answer, the signed pause), the bridge token check, the actor
 * builder, the audit writer, and the handler that saves a proposal.
 *
 * DB-gated: self-skips unless a real SUPABASE_DB_URL is provided. Run with:
 *   CINATRA_TEST_DB_URL=postgres://user:pass@localhost:5432/db \
 *     pnpm --filter @cinatra-ai/agents test:integration author-draft-filed-after-send-6472
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createHmac, randomUUID } from "node:crypto";
import { Client } from "pg";

import { isPlaceholderDbUrl } from "@/lib/test-support/placeholder-db-url";
import { endPublishDecisionSuite } from "./__fixtures__/publish-decision-suite-teardown";

const TEST_SCHEMA = "cinatra_test_author_send_6472";
const DB_URL = process.env.SUPABASE_DB_URL ?? "";
const PRIOR_SCHEMA = process.env.SUPABASE_SCHEMA;
const HAS_DB = DB_URL !== "" && !isPlaceholderDbUrl(DB_URL);
const S = `"${TEST_SCHEMA}"`;
const ORG = "org-6472-send";
const USER = "user-6472-send";
const KEY = "step-attest-key-under-test";
const TOOL = "agent_creation_request_propose";
const AUTHORITY = { orgId: ORG, can: () => true } as never;
const mac = (text: string) => createHmac("sha256", KEY).update(text).digest("hex");

const h = vi.hoisted(() => ({
  filed: [] as Array<{ input: Record<string, unknown>; actor: Record<string, unknown> }>,
  answers: new Map<string, Map<string, string>>(),
  pauses: new Map<string, unknown>(),
}));

vi.mock("@cinatra-ai/a2a", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@cinatra-ai/a2a")>()),
  rememberModelStepAnswer: async (context: string, attempt: string, step: string, _invocation: string, digests: Record<string, string>) => {
    h.answers.set([context, attempt, step].join("/"), new Map(Object.entries(digests)));
    return true;
  },
  readModelStepAnswer: async (context: string, attempt: string, step: string) => h.answers.get([context, attempt, step].join("/")) ?? null,
  resolveWayflowGateNodeClaim: async (run: string, task: string) => h.pauses.get(`${run}/${task}`) ?? null,
}));
vi.mock("../mcp/agent-creation-request-handlers", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../mcp/agent-creation-request-handlers")>()),
  handleAgentCreationRequestPropose: async (request: (typeof h.filed)[number]) => {
    h.filed.push(request);
    return { structuredContent: { request: { id: `request-${h.filed.length}`, status: "proposed" } } };
  },
}));
vi.mock("@/lib/wayflow-bridge-auth", () => ({ isAuthorizedBridgeRequest: () => true }));
vi.mock("@/lib/authz/audit", () => ({ logAuditEvent: vi.fn(async () => undefined) }));
vi.mock("@/lib/authz/build-actor-context-from-run", () => ({
  buildActorContextFromRun: vi.fn(async (run: { orgId: string }) => ({ principalType: "HumanUser",
    principalId: "user-6472-send", organizationId: run.orgId, platformRole: "platform_admin", authSource: "a2a", policyVersion: "current" })),
  resolveRunOwnerMembershipOrgRole: vi.fn(async () => "member"),
}));

const ref = (key: string) => ({ $component_ref: key });
const NODES = {
  start: { component_type: "StartNode", id: "start", name: "start" },
  author: { component_type: "ApiNode", id: "author", name: "author", url: "{{CINATRA_BASE_URL}}/api/llm-bridge", data: {} },
  draft_gate: { component_type: "InputMessageNode", id: "draft_gate", name: "draft_gate" },
  other_gate: { component_type: "InputMessageNode", id: "other_gate", name: "other_gate" },
  draft_branch: { component_type: "BranchingNode", id: "draft_branch", name: "draft_branch", mapping: { send: "send" } },
  propose: { component_type: "ApiNode", id: "propose", name: "propose", url: "{{CINATRA_BASE_URL}}/api/agents/passthrough", http_method: "POST",
    data: { tool: TOOL, input: { draft: "{{ draft }}" }, agent_run_id: "{{ agent_run_id }}" } },
  end: { component_type: "EndNode", id: "end", name: "end" },
};
const flowOf = (ways: Array<[string, string]>) => JSON.stringify({ component_type: "Flow", agentspec_version: "26.1.0", id: "flow", name: "flow",
  start_node: ref("start"), nodes: Object.keys(NODES).map(ref), $referenced_components: NODES,
  control_flow_connections: ways.map(([from, to]) => ({ component_type: "ControlFlowEdge", name: `${from}-${to}`, from_node: ref(from), to_node: ref(to) })),
  data_flow_connections: [{ component_type: "DataFlowEdge", name: "draft", source_node: ref("author"), source_output: "draft",
    destination_node: ref("propose"), destination_input: "draft" }] });
const WAYS: Array<[string, string]> = [["start", "author"], ["author", "draft_gate"], ["draft_gate", "draft_branch"],
  ["draft_branch", "propose"], ["draft_branch", "end"], ["propose", "end"]];
const FLOW = flowOf(WAYS);

const packageJson = { name: "@example-org/summary-agent", version: "0.1.0", description: "Summarise one web page.", license: "Apache-2.0",
  cinatra: { apiVersion: "cinatra.ai/v1", kind: "agent", dependencies: [] } };
const DRAFT = { package: packageJson, skills: [] as unknown[], oas: { agentspec_version: "26.1.0", component_type: "Flow", id: "summary-agent",
  name: "Summary", metadata: { cinatra: { type: "node", packageName: "@example-org/summary-agent" } } } };
/** The text the flow service hands on for the same object: other spaces and another order of the fields. */
const rendered = (draft: typeof DRAFT) => JSON.stringify({ oas: draft.oas, skills: draft.skills, package: draft.package }, null, 1);

let admin: Client;
let serde: typeof import("../agent-run-serde");
let consumption: typeof import("../run-action-decision-consumption");
let prompts: typeof import("../agent-run-hitl-prompts");
let dbMod: typeof import("../db");
let POST: (req: Request) => Promise<Response>;

type Run = { id: string; ctx: string; attempt: string; task: string; flow: string };
type Story = { flow?: string; draft?: typeof DRAFT; answeredIn?: string; pausedAt?: string; signature?: string; pause?: "unknown";
  waited?: string | null; answers?: Array<Record<string, unknown> | null>; template?: string };

/** A run whose model step answered, that waited for the person, and that runs again after the person's answers. */
async function seedRun(story: Story = {}): Promise<Run> {
  const run = { id: `run-${randomUUID()}`, ctx: `ctx-${randomUUID()}`, attempt: randomUUID(), task: `task-${randomUUID()}`, flow: story.flow ?? FLOW };
  await admin.query(`INSERT INTO ${S}."agent_runs" (id, template_id, org_id, status, input_params, run_by, execution_attempt_id, human_wait_attempt_id,
      a2a_context_id, a2a_task_id, execution_deadline_at) VALUES ($1, $2, $3, 'running', '{}', $4, $5, $6, $7, $8, now() + interval '1 hour')`,
    [run.id, story.template ?? "tpl-author", ORG, USER, run.attempt, story.waited === undefined ? run.attempt : story.waited, run.ctx, run.task]);
  await serde.bindRunStepToolPolicy({ orgId: ORG, runId: run.id, executionAttemptId: run.attempt, authority: AUTHORITY,
    policy: serde.createRunStepToolPolicy({ contextId: run.ctx, rawSource: run.flow }) });
  await consumption.rememberFiledAnswer({ source: run.flow, contextId: run.ctx, executionAttemptId: story.answeredIn ?? run.attempt,
    stepId: "author", invocation: "1", answer: { draft: story.draft ?? DRAFT } });
  if (story.pause !== "unknown") {
    const node = story.pausedAt ?? "draft_gate";
    h.pauses.set(`${run.id}/${run.task}`, { node, attestation: `g1:${story.signature ?? mac(`g1\n${run.ctx}\n${run.task}\n${node}`)}` });
  }
  for (const submittedValues of story.answers ?? [{ decision: "send" }]) await answer(run, submittedValues);
  return run;
}
const answer = (run: Run, submittedValues: Record<string, unknown> | null) =>
  prompts.writeHitlPrompt({ runId: run.id, agentId: "@cinatra-ai/author-agent", stepKey: run.task, message: "", submittedValues, excluded: true });

async function file(run: Run, input: Record<string, unknown> = { draft: rendered(DRAFT) }): Promise<{ status: number; body: Record<string, unknown> }> {
  const expiry = Math.floor(Date.now() / 1000) + 300;
  const policy = serde.createRunStepToolPolicy({ contextId: run.ctx, rawSource: run.flow });
  const proof = `${run.ctx}\npropose\n${run.attempt}\n${policy.sourceSha256}\n${policy.executedSourceSha256}\n${policy.declarationSourceSha256}`;
  const res = await POST(new Request("http://localhost:3000/api/agents/passthrough", { method: "POST",
    headers: { "content-type": "application/json", "x-cinatra-a2a-context-id": run.ctx, "x-cinatra-step-node": "propose",
      "x-cinatra-step-attestation": `s2:${expiry}:${mac(`s2\n${proof}\n${expiry}`)}`, "x-cinatra-execution-attempt": run.attempt,
      "x-cinatra-raw-source": policy.sourceSha256, "x-cinatra-executed-source": policy.executedSourceSha256,
      "x-cinatra-declaration-source": policy.declarationSourceSha256 },
    body: JSON.stringify({ tool: TOOL, input, agent_run_id: run.id }) }));
  return { status: res.status, body: (await res.json()) as Record<string, unknown> };
}
const uses = async (run: Run) =>
  (await admin.query(`SELECT gate_id, step_id, tool_identity FROM ${S}."artifact_review_action_consumptions" WHERE run_id = $1`, [run.id])).rows;

beforeAll(async () => {
  if (!HAS_DB) return;
  process.env.SUPABASE_SCHEMA = TEST_SCHEMA;
  process.env.CINATRA_CONTEXT_ATTEST_KEY = KEY;
  admin = new Client({ connectionString: DB_URL });
  await admin.connect();
  await admin.query(`DROP SCHEMA IF EXISTS ${S} CASCADE`);
  await admin.query(`CREATE SCHEMA ${S}`);
  const { buildCreateStoreSchemaQueries } = await import("@/lib/drizzle-store");
  const { replayStoreSchema } = await import("@/lib/test-support/store-schema-replay");
  await replayStoreSchema(admin, buildCreateStoreSchemaQueries(TEST_SCHEMA), { additionalHeads: ["DO $$ "] });
  (globalThis as { __cinatraPostgresSchemaInitialized?: boolean }).__cinatraPostgresSchemaInitialized = true;
  await admin.query(`INSERT INTO public."organization" (id, name, slug, "createdAt") VALUES ($1, $1, $1, now()) ON CONFLICT (id) DO NOTHING`, [ORG]);
  for (const [id, name] of [["tpl-author", "@cinatra-ai/author-agent"], ["tpl-other", "@example-org/other-agent"]]) {
    await admin.query(`INSERT INTO ${S}."agent_templates" (id, name, package_name, source_nl, compiled_plan, input_schema, output_schema, approval_policy, org_id)
      VALUES ($1, $2, $2, '', '[]', '{}', '{}', '{}', $3)`, [id, name, ORG]);
  }
  serde = await import("../agent-run-serde");
  consumption = await import("../run-action-decision-consumption");
  prompts = await import("../agent-run-hitl-prompts");
  dbMod = await import("../db");
  ({ POST } = await import("@/app/api/agents/passthrough/route"));
}, 120_000);

afterAll(async () => {
  if (!HAS_DB) return;
  await endPublishDecisionSuite({ pool: dbMod?.agentBuilderPool, admin, dropSchemaSql: `DROP SCHEMA IF EXISTS ${S} CASCADE`, priorSchema: PRIOR_SCHEMA });
});
beforeEach(() => { h.filed.length = 0; h.answers.clear(); h.pauses.clear(); });

describe.skipIf(!HAS_DB)("the author agent's draft (cinatra#6472)", () => {
  it("is filed once after the person's send, and waits for the administrator", async () => {
    const run = await seedRun();
    const first = await file(run);
    expect(first).toMatchObject({ status: 200, body: { requestId: "request-1", status: "proposed" } });
    expect(h.filed).toHaveLength(1);
    expect(h.filed[0]!.input).toMatchObject({ packageJson, oas: DRAFT.oas, skillMd: null });
    // The run's owner files it; an administrator's own grant is withheld.
    expect(h.filed[0]!.actor).toMatchObject({ userId: USER, delegatedRestricted: true });
    expect(await uses(run)).toEqual([{ gate_id: `person_send:${run.id}/${run.task}`, step_id: "propose",
      tool_identity: { toolName: TOOL, decisionNodeId: "draft_gate", personSend: true } }]);

    expect(await file(run)).toEqual({ status: 403, body: { code: "passthrough_step_answer_already_filed", error: expect.stringContaining("already filed") } });
    expect(h.filed).toHaveLength(1);
  });

  it("is filed once when the step calls twice at the same time", async () => {
    const run = await seedRun();
    const answers = await Promise.all([file(run), file(run)]);
    expect(answers.map((a) => a.status).sort()).toEqual([200, 403]);
    expect(h.filed).toHaveLength(1);
  });

  const NOT_SENT = "passthrough_step_answer_not_sent";
  const NOT_RECORDED = "passthrough_step_answer_not_recorded";
  const changed = { ...DRAFT, package: { ...packageJson, description: "Something else." } };
  it.each<[string, Story, string, Record<string, unknown>?]>([
    ["the person has not answered", { answers: [] }, NOT_SENT],
    ["the person chose not to send", { answers: [{ decision: "do_not_send" }] }, NOT_SENT],
    ["the person went on without a decision", { answers: [null] }, NOT_SENT],
    ["one of two answers is no send", { answers: [{ decision: "send" }, { decision: "do_not_send" }] }, NOT_SENT],
    ["the run waited in an earlier attempt only", { waited: "an-earlier-attempt" }, NOT_SENT],
    ["the run never waited for a person", { waited: null }, NOT_SENT],
    ["the person was asked on another step", { pausedAt: "other_gate" }, NOT_SENT],
    ["the step that asked is not known", { pause: "unknown" }, NOT_SENT],
    ["the step that asked is not signed", { signature: "0".repeat(64) }, NOT_SENT],
    ["the flow has a way past the person", { flow: flowOf([...WAYS, ["author", "propose"]]) }, NOT_SENT],
    ["the draft is not the recorded one", {}, NOT_RECORDED, { draft: rendered(changed) }],
    ["the draft was recorded in an earlier attempt", { answeredIn: "an-earlier-attempt" }, NOT_RECORDED],
    ["the call carries one more argument", {}, NOT_RECORDED, { draft: rendered(DRAFT), accessTarget: "org" }],
  ])("is not filed when %s", async (_why, story, code, input) => {
    const run = await seedRun(story);
    expect(await file(run, input)).toEqual({ status: 403, body: { code, error: expect.stringMatching(/^[A-Z][^_]{20,}\.$/) } });
    expect(h.filed).toEqual([]);
    expect(await uses(run)).toEqual([]);
  });

  it("does not use up the send for a draft the host refuses, or for another agent's run", async () => {
    const withSkill = { ...DRAFT, skills: [{ relPath: "skills/summary/SKILL.md", contents: "# Summary" }] };
    for (const [story, status, code] of [[{ draft: withSkill }, 422, "agent_package_ships_a_skill"], [{ template: "tpl-other" }, 403, "not_the_author_agent"]] as const) {
      const run = await seedRun(story);
      expect(await file(run, { draft: rendered("draft" in story ? story.draft : DRAFT) })).toMatchObject({ status, body: { code } });
      expect(await uses(run)).toEqual([]);
    }
    expect(h.filed).toEqual([]);
  });

  it("does not take the send of another run", async () => {
    const [own, other] = [await seedRun({ answers: [] }), await seedRun()];
    expect((await file(own)).body.code).toBe(NOT_SENT);
    expect((await file(other)).status).toBe(200);
  });
});
