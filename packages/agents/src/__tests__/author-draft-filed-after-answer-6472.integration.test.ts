/**
 * cinatra#6472 — THE AUTHOR AGENT'S DRAFT IS FILED AFTER THE PERSON'S ANSWER ON A PAUSED STEP, ON A REAL DATABASE AND REDIS.
 *
 * Real: the passthrough route, the run and its bound flow, the signed step proof, the record of the model step's answer,
 * the pause the host stores, the recorded answers, the draft checks, the handler that saves the proposal with its limits,
 * and the single use of the answer. In the cases that press or resume, also that road down to the message the flow
 * service receives; the flow service's double then files, as the flow does. Doubles: the bridge token check, the
 * sign-ins, the actor builder, the audit writer, the model review of a proposal, and the build and the package registry
 * the saved proposal is published to.
 *
 * DB-gated: self-skips unless a real SUPABASE_DB_URL is provided. Run with CINATRA_TEST_DB_URL and REDIS_URL set:
 *   pnpm --filter @cinatra-ai/agents test:integration author-draft-filed-after-answer-6472
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createHmac, randomUUID } from "node:crypto";
import { Client } from "pg";

import { requireAgentRole } from "../agent-roles";
import { isPlaceholderDbUrl } from "@/lib/test-support/placeholder-db-url";
import { endPublishDecisionSuite } from "./__fixtures__/publish-decision-suite-teardown";

const TEST_SCHEMA = "cinatra_test_author_answer_6472";
const DB_URL = process.env.SUPABASE_DB_URL ?? "";
const PRIOR_SCHEMA = process.env.SUPABASE_SCHEMA;
const HAS_DB = DB_URL !== "" && !isPlaceholderDbUrl(DB_URL);
const S = `"${TEST_SCHEMA}"`;
const ORG = "org-6472-answer";
const USER = "user-6472-answer";
const KEY = "step-attest-key-under-test";
const TOOL = "agent_creation_request_propose";
const AUTHOR_AGENT = requireAgentRole("agent-author");
const AUTHORITY = { orgId: ORG, can: () => true } as never;
const mac = (text: string) => createHmac("sha256", KEY).update(text).digest("hex");

const h = vi.hoisted(() => ({
  duringReview: null as null | (() => Promise<unknown>),
  flowGoesOn: null as null | (() => Promise<unknown>),
}));

vi.mock("../agent-creation-review", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../agent-creation-review")>()), handleAgentCreationReview: async () => {
    await h.duringReview?.();
    return { ok: true, blockers: [], warnings: [], suggestions: [], findings: [] };
  } }));
vi.mock("../validate-agent-json", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../validate-agent-json")>()), validateOasAgentJson: () => [] }));
vi.mock("../mcp/agent-source-review-checks", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../mcp/agent-source-review-checks")>()),
  runDeterministicReview: () => ({ blockers: [], warnings: [], suggestions: [], findings: [] }) }));
vi.mock("../agent-template-identity", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../agent-template-identity")>()), preflightAgentPublishClaim: async () => null }));
vi.mock("../verdaccio/client", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../verdaccio/client")>()),
  publishAgentPackageFromGitDir: async (input: { agentDir: string;
    beforeRegistryWrite?: (p: { packageName: string; packageVersion: string; integrity: string }) => Promise<void> }) => {
    const { readFile } = await import("node:fs/promises");
    const pkg = JSON.parse(await readFile(`${input.agentDir}/package.json`, "utf8")) as { name: string; version: string };
    const written = { packageName: pkg.name, packageVersion: pkg.version, integrity: "sha512-Zml4dHVyZS1ieXRlcw==" };
    await input.beforeRegistryWrite?.(written);
    return { ...written, registryUrl: "http://registry.fixture.test", published: true, alreadyPublished: false };
  },
}));
vi.mock("@cinatra-ai/extensions/license-detection", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@cinatra-ai/extensions/license-detection")>()),
  detectSpdxLicense: async () => ({ tier: "permissive", spdxId: "Apache-2.0" }) }));
vi.mock("@cinatra-ai/extensions/destination-resolver", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()), resolvePublishDestination: async () => ({ token: "t" }) }));
vi.mock("@/lib/instance-identity-store", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()), readInstanceIdentity: () => ({ instanceNamespace: "example-org" }) }));
vi.mock("@/lib/extension-trust-config", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()), isMarketplaceRegistryHost: () => false }));
vi.mock("@/lib/wayflow-bridge-auth", () => ({ isAuthorizedBridgeRequest: () => true }));
vi.mock("@/lib/authz/audit", () => ({ logAuditEvent: vi.fn(async () => undefined), logAuditEventStrict: vi.fn(async () => ({ id: "audit-1" })) }));
vi.mock("@/lib/authz/build-actor-context-from-run", () => ({
  buildActorContextFromRun: vi.fn(async (run: { orgId: string }) => ({ principalType: "HumanUser",
    principalId: "user-6472-answer", organizationId: run.orgId, platformRole: "member", authSource: "a2a", policyVersion: "current" })),
  resolveRunOwnerMembershipOrgRole: vi.fn(async () => "member"),
}));
// The roads of an answer: who is signed in, and the flow service that receives it.
vi.mock("@/lib/auth-session", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  requireAuthSession: async () => ({ user: { id: "user-6472-answer" }, session: { activeOrganizationId: "org-6472-answer" } }),
  requireActorContext: async () => ({ principalType: "HumanUser", principalId: "user-6472-answer", organizationId: "org-6472-answer" }),
}));
vi.mock("@/lib/lifecycle/widget-lifecycle-actor", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  resolveWidgetLifecycleActorContext: async () => ({ ok: true, claims: { userId: "user-6472-answer", orgId: "org-6472-answer" },
    actorCtx: { actor: { actorType: "human", source: "ui", userId: "user-6472-answer", orgId: "org-6472-answer" }, roleHints: { orgRole: "owner" } } }),
}));
vi.mock("@/lib/assistant-widget-handles", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()), resolveAssistantWidgetBinding: () => ({ agentSlug: "made-up" }) }));
vi.mock("../../../a2a/src/external-client", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  createExternalA2AClient: async () => ({ sendTask: async (sent: { message: { contextId: string } }) => {
    await h.flowGoesOn?.();
    return { id: `task-${crypto.randomUUID()}`, contextId: sent.message.contextId, status: { state: "completed" },
      history: [{ role: "agent", parts: [{ kind: "text", text: "done" }] }] };
  } }) }));

const ref = (key: string) => ({ $component_ref: key });
const inputs = (...titles: string[]) => titles.map((title) => ({ title, type: "string" }));
const DECLARED = { filesAfterAnswer: { decision: "send" } };
type Wire = [from: string, output: string, to: string, input: string];
const WIRES: Wire[] = [["author", "whatItDoes", "draft_gate", "whatItDoes"], ["start", "agent_run_id", "propose", "agent_run_id"]];
const flowOf = (declared: Record<string, unknown>, ...drafts: Wire[]) => {
  const nodes = {
    start: { component_type: "StartNode", id: "start", name: "start" },
    author: { component_type: "ApiNode", id: "author", name: "author", url: "{{CINATRA_BASE_URL}}/api/llm-bridge", data: {} },
    draft_gate: { component_type: "InputMessageNode", id: "draft_gate", name: "draft_gate", inputs: inputs("whatItDoes"), outputs: inputs("userResponse"),
      metadata: { cinatra: { surfaceGateInputs: true, inputMessageSchema: { type: "object", required: ["decision"], properties: {
        whatItDoes: { type: "string", readOnly: true },
        decision: { type: "string", title: "Decision", "x-required": true,
          oneOf: [{ const: "send", title: "Send to the administrator" }, { const: "do_not_send", title: "Do not send" }] } } } } } },
    wrap: { component_type: "PluginTemplateNode", id: "wrap", name: "wrap", inputs: inputs("draft") },
    propose: { component_type: "ApiNode", id: "propose", name: "propose", url: "{{CINATRA_BASE_URL}}/api/agents/passthrough", http_method: "POST",
      data: { tool: TOOL, input: { draft: "{{ draft }}" }, agent_run_id: "{{ agent_run_id }}" }, metadata: { cinatra: declared } },
    end: { component_type: "EndNode", id: "end", name: "end" },
  };
  const order = Object.keys(nodes);
  return JSON.stringify({ component_type: "Flow", agentspec_version: "26.1.0", id: AUTHOR_AGENT, name: "flow",
    metadata: { cinatra: { type: "node", packageName: AUTHOR_AGENT } }, inputs: [], outputs: [], start_node: ref("start"),
    nodes: order.map(ref), $referenced_components: nodes,
    control_flow_connections: order.slice(1).map((to, at) => ({ component_type: "ControlFlowEdge", name: `to-${to}`,
      from_node: ref(order[at]!), to_node: ref(to) })),
    data_flow_connections: [...WIRES, ...drafts].map(([from, output, to, input]) => ({ component_type: "DataFlowEdge", name: `${from}-${to}-${input}`,
      source_node: ref(from), source_output: output, destination_node: ref(to), destination_input: input })) });
};
const DRAFT_EDGE: Wire = ["author", "draft", "propose", "draft"];
const FLOW = flowOf(DECLARED, DRAFT_EDGE);
const THROUGH_ANOTHER_STEP = flowOf(DECLARED, ["author", "draft", "wrap", "draft"], ["wrap", "output", "propose", "draft"]);
const TWO_DRAFTS = flowOf(DECLARED, DRAFT_EDGE, ["author", "whatItDoes", "propose", "note"]);

const packageJson = { name: "@example-org/summary-agent", version: "0.1.0", description: "Summarise one web page.", license: "Apache-2.0",
  cinatra: { apiVersion: "cinatra.ai/v1", kind: "agent", dependencies: [] } };
const DRAFT = { package: packageJson, skills: [] as unknown[], oas: { agentspec_version: "26.1.0", component_type: "Flow", id: "summary-agent",
  name: "Summary", metadata: { cinatra: { type: "node", packageName: "@example-org/summary-agent" } } } };
const OTHER_DRAFT = { ...DRAFT, package: { ...packageJson, description: "Something else." } };
/** The text the flow service hands on for the same object: other spaces and another order of the fields. */
const rendered = (draft: typeof DRAFT) => JSON.stringify({ oas: draft.oas, skills: draft.skills, package: draft.package }, null, 1);

let admin: Client;
let serde: typeof import("../agent-run-serde");
let store: typeof import("../store");
let execution: typeof import("../execution");
let consumption: typeof import("../run-action-decision-consumption");
let prompts: typeof import("../agent-run-hitl-prompts");
let dbMod: typeof import("../db");
let POST: (req: Request) => Promise<Response>;

type Run = { id: string; ctx: string; attempt: string; task: string; flow: string };
type Giver = "person" | "service" | undefined;
type Story = { flow?: string; draft?: typeof DRAFT; draftMade?: "after the question"; template?: string;
  /** What is recorded for the question, in this order. */
  answers?: Array<[Record<string, unknown> | null, Giver]> };
const SEND = { decision: "send" };
const NO = { decision: "do_not_send" };

/** The model step of the run is called and answers with this draft. */
async function modelAnswers(run: Run, draft: typeof DRAFT): Promise<void> {
  const { openModelStepAnswer } = await import("@cinatra-ai/a2a");
  await consumption.rememberFiledAnswer({ source: run.flow, contextId: run.ctx, executionAttemptId: run.attempt, stepId: "author",
    invocation: await openModelStepAnswer(run.ctx, run.attempt, "author"), answer: { draft, whatItDoes: "Summarises a page." } });
}
/** The flow stops at its question: the host stores the pause and parks the run. */
async function pause(run: Run): Promise<void> {
  await execution.handleFirstDispatchTaskState({ runId: run.id, run: (await store.readAgentRunById(run.id))!, fromStatus: "running",
    authority: AUTHORITY, task: { id: run.task, contextId: run.ctx, status: { state: "input-required" }, history: [{ role: "agent",
      parts: [{ kind: "text", text: JSON.stringify({ whatItDoes: "Summarises a page." }) }],
      metadata: { cinatra_gate_node: { node: "draft_gate", attestation: `g1:${mac(`g1\n${run.ctx}\n${run.task}\ndraft_gate`)}` } } }] } } as never);
  expect((await admin.query(`SELECT status, a2a_task_id FROM ${S}."agent_runs" WHERE id = $1`, [run.id])).rows)
    .toEqual([{ status: "pending_approval", a2a_task_id: run.task }]);
}
const goesOn = (run: Run) => admin.query(`UPDATE ${S}."agent_runs" SET status = 'running' WHERE id = $1`, [run.id]);
const record = (run: Run, submittedValues: Record<string, unknown> | null, answeredBy: Giver) =>
  prompts.writeHitlPrompt({ runId: run.id, agentId: AUTHOR_AGENT, stepKey: run.task, message: "", submittedValues, excluded: true, answeredBy });

/** A run that drafted and waits at its question. */
async function waitingRun(story: Story = {}): Promise<Run> {
  const run = { id: `run-${randomUUID()}`, ctx: `ctx-${randomUUID()}`, attempt: randomUUID(), task: `task-${randomUUID()}`, flow: story.flow ?? FLOW };
  const pauseSteps = await execution.compileMountedPauseSteps(run.flow, AUTHOR_AGENT);
  expect(pauseSteps, "the flow compiles, so its pause is stored with its form").toBeDefined();
  await admin.query(`INSERT INTO ${S}."agent_runs" (id, template_id, org_id, status, input_params, run_by, execution_attempt_id,
      a2a_context_id, execution_deadline_at, obo_ceiling) VALUES ($1, $2, $3, 'running', '{}', $4, $5, $6, now() + interval '1 hour', $7)`,
    [run.id, story.template ?? "tpl-author", ORG, USER, run.attempt, run.ctx, JSON.stringify([{ tier: "organization", id: ORG }])]);
  await serde.bindRunStepToolPolicy({ orgId: ORG, runId: run.id, executionAttemptId: run.attempt, authority: AUTHORITY,
    policy: serde.createRunStepToolPolicy({ contextId: run.ctx, rawSource: run.flow }), pauseSteps });
  if (!story.draftMade) await modelAnswers(run, story.draft ?? DRAFT);
  await pause(run);
  if (story.draftMade) await modelAnswers(run, story.draft ?? DRAFT);
  return run;
}
/** The same run after its question: the answers are recorded and the flow goes on. */
async function answeredRun(story: Story = {}): Promise<Run> {
  const run = await waitingRun(story);
  for (const [values, giver] of story.answers ?? [[SEND, "person"]]) await record(run, values, giver);
  await goesOn(run);
  return run;
}

async function file(run: Run, draft = DRAFT): Promise<{ status: number; body: Record<string, unknown> }> {
  const expiry = Math.floor(Date.now() / 1000) + 300;
  const policy = serde.createRunStepToolPolicy({ contextId: run.ctx, rawSource: run.flow });
  const proof = `${run.ctx}\npropose\n${run.attempt}\n${policy.sourceSha256}\n${policy.executedSourceSha256}\n${policy.declarationSourceSha256}`;
  const res = await POST(new Request("http://localhost:3000/api/agents/passthrough", { method: "POST",
    headers: { "content-type": "application/json", "x-cinatra-a2a-context-id": run.ctx, "x-cinatra-step-node": "propose",
      "x-cinatra-step-attestation": `s2:${expiry}:${mac(`s2\n${proof}\n${expiry}`)}`, "x-cinatra-execution-attempt": run.attempt,
      "x-cinatra-raw-source": policy.sourceSha256, "x-cinatra-executed-source": policy.executedSourceSha256,
      "x-cinatra-declaration-source": policy.declarationSourceSha256 },
    body: JSON.stringify({ tool: TOOL, input: { draft: rendered(draft) }, agent_run_id: run.id }) }));
  return { status: res.status, body: (await res.json()) as Record<string, unknown> };
}
const REFUSED = { status: 403, body: { code: "proposal_needs_a_released_decision",
  error: "A drafted agent is filed only after a person sends it on the paused step that asks about it, or releases it on the run's publish card." } };

const proposals = async () => (await admin.query(`SELECT * FROM ${S}."agent_creation_request" ORDER BY created_at`)).rows;
const uses = async (run: Run) =>
  (await admin.query(`SELECT gate_id, step_id, tool_identity FROM ${S}."artifact_review_action_consumptions" WHERE run_id = $1`, [run.id])).rows;
/** Nothing was written: no proposal, and the answer is not used. */
const nothingFiled = async (run: Run) => expect([await proposals(), await uses(run)]).toEqual([[], []]);

beforeAll(async () => {
  if (!HAS_DB) return;
  process.env.SUPABASE_SCHEMA = TEST_SCHEMA;
  process.env.CINATRA_CONTEXT_ATTEST_KEY = KEY;
  process.env.WAYFLOW_BASE_URL = "http://wayflow.fixture.test";
  admin = new Client({ connectionString: DB_URL });
  await admin.connect();
  await admin.query(`DROP SCHEMA IF EXISTS ${S} CASCADE`);
  await admin.query(`CREATE SCHEMA ${S}`);
  const { buildCreateStoreSchemaQueries } = await import("@/lib/drizzle-store");
  const { replayStoreSchema } = await import("@/lib/test-support/store-schema-replay");
  await replayStoreSchema(admin, buildCreateStoreSchemaQueries(TEST_SCHEMA), { additionalHeads: ["DO $$ "] });
  (globalThis as { __cinatraPostgresSchemaInitialized?: boolean }).__cinatraPostgresSchemaInitialized = true;
  await admin.query(`INSERT INTO public."organization" (id, name, slug, "createdAt") VALUES ($1, $1, $1, now()) ON CONFLICT (id) DO NOTHING`, [ORG]);
  await admin.query(`INSERT INTO public."user" (id, name, email, "emailVerified", "createdAt", "updatedAt")
    VALUES ($1, $1, $1 || '@example.test', false, now(), now()) ON CONFLICT (id) DO NOTHING`, [USER]);
  await admin.query(`INSERT INTO public."member" (id, "organizationId", "userId", role, "createdAt")
    VALUES ('m-' || $2, $1, $2, 'owner', now()) ON CONFLICT (id) DO NOTHING`, [ORG, USER]);
  for (const [id, name] of [["tpl-author", AUTHOR_AGENT], ["tpl-other", "@example-org/other-agent"]]) {
    await admin.query(`INSERT INTO ${S}."agent_templates" (id, name, package_name, source_nl, compiled_plan, input_schema, output_schema, approval_policy, org_id,
      owner_level, owner_id) VALUES ($1, $2, $2, '', '[]', '{}', '{}', '{}', $3, 'organization', $3)`, [id, name, ORG]);
  }
  serde = await import("../agent-run-serde");
  store = await import("../store");
  execution = await import("../execution");
  consumption = await import("../run-action-decision-consumption");
  prompts = await import("../agent-run-hitl-prompts");
  dbMod = await import("../db");
  ({ POST } = await import("@/app/api/agents/passthrough/route"));
}, 120_000);

afterAll(async () => {
  if (!HAS_DB) return;
  await admin.query(`DELETE FROM public."member" WHERE "userId" = $1`, [USER]);
  await admin.query(`DELETE FROM public."user" WHERE id = $1`, [USER]);
  await endPublishDecisionSuite({ pool: dbMod?.agentBuilderPool, admin, dropSchemaSql: `DROP SCHEMA IF EXISTS ${S} CASCADE`, priorSchema: PRIOR_SCHEMA });
});
beforeEach(async () => {
  h.duringReview = null;
  h.flowGoesOn = null;
  delete (globalThis as { __cinatraAgentCreationInFlight?: unknown }).__cinatraAgentCreationInFlight;
  if (!HAS_DB) return;
  await admin.query(`DELETE FROM ${S}."agent_creation_request"`);
  await admin.query(`DELETE FROM ${S}."metadata" WHERE key = 'connector_config:extension_submissions'`);
});

describe.skipIf(!HAS_DB)("the author agent's draft (cinatra#6472)", () => {
  it("is filed after the person's send, as a proposal that waits", async () => {
    const run = await answeredRun();
    const answer = await file(run);
    const rows = await proposals();
    expect(rows).toHaveLength(1);
    expect(answer).toMatchObject({ status: 200, body: { requestId: rows[0].id, status: "proposed" } });
    expect(rows[0]).toMatchObject({ org_id: ORG, author_id: USER, status: "proposed", decided_by: null, package_name: packageJson.name });
    expect(rows[0].proposal_snapshot).toMatchObject({ packageJson, oas: DRAFT.oas, skillMd: null });
    expect(await uses(run)).toEqual([{ gate_id: `sent_draft:${run.id}/wayflow-${run.task}`, step_id: "propose", tool_identity: { toolName: TOOL } }]);
  });

  it("is not filed a second time for the same answer", async () => {
    const run = await answeredRun();
    expect((await file(run)).status).toBe(200);
    expect(await file(run)).toEqual(REFUSED);
    expect(await proposals()).toHaveLength(1);
  });

  it("a screen that reads the stored question does not get what was stored for the filing", async () => {
    const run = await answeredRun();
    const [stored] = (await admin.query(`SELECT input_schema FROM ${S}."agent_run_hitl_gates" WHERE run_id = $1`, [run.id])).rows;
    expect(JSON.stringify(stored)).toContain("x-gate-drafts-to-file");
    expect(JSON.stringify(await store.readLatestDurableHitlGateArtifact(run.id))).not.toContain("x-gate-drafts-to-file");
    expect(JSON.stringify(await prompts.readDurableHitlGateForContinue(run.id, `wayflow-${run.task}`).then((gate) => gate?.inputSchema))).not.toContain("x-gate-drafts-to-file");
  });

  it("is filed once when two calls come at the same moment", async () => {
    const run = await answeredRun();
    // Both calls are past the first check before either of them saves.
    let waiting = 0;
    let both = () => {};
    const met = new Promise<void>((resolve) => { both = resolve; });
    h.duringReview = async () => { if (++waiting === 2) both(); await met; };
    const answers = await Promise.all([file(run), file(run)]);
    expect(answers.map(({ status }) => status).sort()).toEqual([200, 403]);
    expect(await proposals()).toHaveLength(1);
  });

  it.each<[string, Story]>([
    ["the question has no answer", { answers: [] }],
    ["the person answered not to send", { answers: [[NO, "person"]] }],
    ["the person went on without a decision", { answers: [[null, "person"]] }],
    ["the last answer is not to send", { answers: [[SEND, "person"], [NO, "person"]] }],
    ["a service gave the answer", { answers: [[SEND, "service"]] }],
    ["nobody is recorded as the giver of the answer", { answers: [[SEND, undefined]] }],
    ["a service gave the last answer", { answers: [[SEND, "person"], [SEND, "service"]] }],
    ["the filing step declares no answer", { flow: flowOf({}, DRAFT_EDGE) }],
    ["the filing step declares two answers", { flow: flowOf({ filesAfterAnswer: { decision: "send", other: "yes" } }, DRAFT_EDGE) }],
    ["the draft was made after the question", { draftMade: "after the question" }],
    ["the draft reaches the filing step through another step", { flow: THROUGH_ANOTHER_STEP }],
    ["two outputs of the model step reach the filing step", { flow: TWO_DRAFTS }],
  ])("is not filed when %s", async (_why, story) => {
    const run = await answeredRun(story);
    expect(await file(run)).toEqual(REFUSED);
    await nothingFiled(run);
  });

  it("is not filed when the call brings another draft than the one stored with the question", async () => {
    const run = await answeredRun();
    await modelAnswers(run, OTHER_DRAFT);
    expect(await file(run, OTHER_DRAFT)).toEqual(REFUSED);
    await nothingFiled(run);
    expect((await file(run)).status, "the stored one is still filed").toBe(200);
  });

  it("is not filed when the run asked another question after the send", async () => {
    const run = await answeredRun();
    await pause({ ...run, task: `task-${randomUUID()}` });
    await goesOn(run);
    expect(await file(run)).toEqual(REFUSED);
    await nothingFiled(run);
  });

  it("is not filed when the run paused again after the send and that pause has no stored question", async () => {
    const run = await answeredRun();
    // The move a review pause makes: the run takes the task of that pause, and no question is stored for it.
    await store.transitionRunStatus(run.id, "running", "pending_approval", { pauseTaskId: `task-${randomUUID()}` }, AUTHORITY);
    await goesOn(run);
    expect(await file(run)).toEqual(REFUSED);
    await nothingFiled(run);
  });

  it("is not filed after a retry of the run for an answer given before it", async () => {
    const run = await answeredRun();
    const attempt = randomUUID();
    await admin.query(`UPDATE ${S}."agent_runs" SET execution_attempt_id = $2 WHERE id = $1`, [run.id, attempt]);
    await admin.query(`UPDATE ${S}."agent_run_outward_action_policies" SET execution_attempt_id = $2 WHERE run_id = $1`, [run.id, attempt]);
    expect(await file({ ...run, attempt })).toEqual(REFUSED);
    await nothingFiled(run);
  });

  it("is not filed for the send of another run", async () => {
    const [own, other] = [await answeredRun({ answers: [] }), await answeredRun()];
    expect(await file(own)).toEqual(REFUSED);
    await nothingFiled(own);
    await nothingFiled(other);
  });

  it("leaves the send unused when the limit on open proposals is reached", async () => {
    const { createAgentCreationRequest } = await import("@/lib/agent-creation-requests-store");
    await createAgentCreationRequest({ orgId: ORG, authorId: USER, packageSlug: "earlier", packageName: "@example-org/earlier",
      packageVersion: "0.1.0", proposalSnapshot: { oas: {}, packageJson: {} } });
    const run = await answeredRun();
    // The limit is reached while the proposal is reviewed, so the save is what refuses.
    h.duringReview = () => admin.query(`INSERT INTO ${S}."metadata" (key, value) VALUES ('connector_config:extension_submissions', '{"openPerPerson":1}')`);
    expect(await file(run)).toMatchObject({ status: 422, body: { error: expect.stringContaining("waiting for a decision") } });
    expect(await uses(run)).toEqual([]);
    h.duringReview = null;
    await admin.query(`UPDATE ${S}."agent_creation_request" SET status = 'rejected'`);
    expect((await file(run)).status).toBe(200);
    expect(await uses(run)).toHaveLength(1);
  });

  it.each<[string, (run: Run) => Promise<unknown>]>([
    ["the person answered not to send", (run) => record(run, NO, "person")],
    ["the run was stopped", (run) => admin.query(`UPDATE ${S}."agent_runs" SET status = 'stopped' WHERE id = $1`, [run.id])],
    ["the run's time was over", (run) => admin.query(`UPDATE ${S}."agent_runs" SET execution_deadline_at = now() - interval '1 second' WHERE id = $1`, [run.id])],
  ])("is not filed when, while the proposal was reviewed, %s", async (_why, change) => {
    const run = await answeredRun();
    h.duringReview = () => change(run);
    expect(await file(run)).toEqual(REFUSED);
    await nothingFiled(run);
  });

  it("is not filed when another answer is being stored at the moment of the save", async () => {
    const run = await answeredRun();
    const other = new Client({ connectionString: DB_URL });
    await other.connect();
    try {
      let committed: Promise<unknown> | undefined;
      h.duringReview = async () => {
        await other.query("BEGIN");
        await other.query(`INSERT INTO ${S}."agent_run_hitl_prompts" (id, run_id, agent_id, step_key, message, submitted_values, answered_by)
          VALUES ($1, $2, $3, $4, '', $5, 'person')`, [randomUUID(), run.id, AUTHOR_AGENT, run.task, JSON.stringify(NO)]);
        committed = other.query("SELECT pg_sleep(1); COMMIT");
      };
      expect(await file(run)).toEqual(REFUSED);
      await committed;
      await nothingFiled(run);
    } finally {
      await other.end();
    }
  });

  it.each<[string, Story, typeof DRAFT, number, string]>([
    ["a draft that ships a skill", { draft: { ...DRAFT, skills: [{ relPath: "skills/summary/SKILL.md", contents: "# Summary" }] } },
      { ...DRAFT, skills: [{ relPath: "skills/summary/SKILL.md", contents: "# Summary" }] }, 422, "agent_package_ships_a_skill"],
    ["a run of another agent", { template: "tpl-other" }, DRAFT, 403, "not_the_author_agent"],
  ])("leaves the send unused for %s", async (_what, story, draft, status, code) => {
    const run = await answeredRun(story);
    expect(await file(run, draft)).toMatchObject({ status, body: { code } });
    await nothingFiled(run);
  });

  const values = { userResponse: JSON.stringify(SEND) };
  const pressInTheApp = async (run: Run) => {
    const { approveReviewTask } = await import("../hitl-actions");
    expect(await approveReviewTask(`wayflow-${run.task}`, values)).toEqual({ ok: true });
  };
  const pressInAnotherApplication = async (run: Run) => {
    const { POST: submit } = await import("@/app/api/lifecycle-views/hitl-screen/submit/route");
    const res = await submit(new Request("http://localhost/api/lifecycle-views/hitl-screen/submit", { method: "POST",
      headers: { "Content-Type": "application/json", "X-Cinatra-Widget-User-Token": "made-up", "X-Cinatra-Assistant": "made-up" },
      body: JSON.stringify({ runId: run.id, reviewTaskId: `wayflow-${run.task}`, values }) }));
    expect(await res.json()).toEqual({ outcome: { ok: true } });
  };
  const assistantAnswers = async (run: Run) => {
    const { createAgentBuilderPrimitiveHandlers } = await import("../mcp/handlers");
    const answer = (await createAgentBuilderPrimitiveHandlers().agent_run_resume({ primitiveName: "agent_run_resume", input: { runId: run.id, ...values },
      actor: { actorType: "human", source: "ui", userId: USER, orgId: ORG, organizationId: ORG }, mode: "deterministic" } as never)) as { error?: string };
    expect(answer.error).toBeUndefined();
  };
  it.each<[string, (run: Run) => Promise<void>, number]>([
    ["is filed by the flow after a press in the app", pressInTheApp, 200],
    ["is filed by the flow after a press in the chat window of another application", pressInAnotherApplication, 200],
    ["is not filed by the flow after an assistant answered for the person", assistantAnswers, 403],
  ])("%s", async (_what, give, status) => {
    const run = await waitingRun();
    let filed: Awaited<ReturnType<typeof file>> | undefined;
    h.flowGoesOn = async () => { filed = await file(run); };
    await give(run);
    expect(filed?.status).toBe(status);
    expect(await proposals()).toHaveLength(status === 200 ? 1 : 0);
  }, 60_000);
});
