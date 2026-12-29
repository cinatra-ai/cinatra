/**
 * cinatra#6472 — THE AUTHOR AGENT'S DRAFT IS FILED AFTER THE PERSON'S SEND, ON A REAL DATABASE AND REDIS.
 *
 * The flow drafts, asks the person on a paused step, and files. Real: the passthrough route, the run and its bound flow,
 * the signed step proof, the pause the host stores for the paused step, the recorded answers of the person, the draft
 * checks, the handler that saves the proposal with its limits, the saved row, the single use of the send, and the
 * short-lived records in Redis (the model step's answer, the signed pause, the run's events). Doubles: the bridge token
 * check, the actor builder, the audit writer, the model review of a proposal, and the build and the package registry the
 * saved proposal is published to.
 *
 * DB-gated: self-skips unless a real SUPABASE_DB_URL is provided. Run with:
 *   CINATRA_TEST_DB_URL=postgres://user:pass@localhost:5432/db REDIS_URL=redis://localhost:6379 \
 *     pnpm --filter @cinatra-ai/agents test:integration author-draft-filed-after-send-6472
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createHmac, randomUUID } from "node:crypto";
import { Client } from "pg";

import { requireAgentRole } from "../agent-roles";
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
const AUTHOR_AGENT = requireAgentRole("agent-author");
const AUTHORITY = { orgId: ORG, can: () => true } as never;
const mac = (text: string) => createHmac("sha256", KEY).update(text).digest("hex");

const h = vi.hoisted(() => ({
  duringReview: null as null | (() => Promise<void>),
  rightBeforeTheSave: null as null | { text: string; values: string[] },
}));

// The save is real. Before it, one statement can change the run, as another process would.
vi.mock("@/lib/agent-creation-requests-store", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/agent-creation-requests-store")>();
  const { runPostgresQueriesSync } = await vi.importActual<typeof import("@/lib/postgres-sync")>("@/lib/postgres-sync");
  return { ...actual, createAgentCreationRequest: (input: never) => {
    const change = h.rightBeforeTheSave;
    h.rightBeforeTheSave = null;
    if (change) runPostgresQueriesSync({ connectionString: process.env.SUPABASE_DB_URL!, queries: [change] });
    return actual.createAgentCreationRequest(input);
  } };
});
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
    principalId: "user-6472-send", organizationId: run.orgId, platformRole: "platform_admin", authSource: "a2a", policyVersion: "current" })),
  resolveRunOwnerMembershipOrgRole: vi.fn(async () => "member"),
}));

const ref = (key: string) => ({ $component_ref: key });
const inputs = (...titles: string[]) => titles.map((title) => ({ title, type: "string" }));
/** A paused step that shows these texts read-only and asks for the decision, as the author agent's own. */
const question = (id: string, ...shown: string[]) => ({ component_type: "InputMessageNode", id, name: id, inputs: inputs(...shown), outputs: inputs("decision"),
  metadata: { cinatra: { surfaceGateInputs: true, inputMessageSchema: { type: "object", required: ["decision"], properties: {
    ...Object.fromEntries(shown.map((title) => [title, { type: "string", readOnly: true }])),
    decision: { type: "string", title: "Decision", "x-required": true,
      oneOf: [{ const: "send", title: "Send to the administrator" }, { const: "do_not_send", title: "Do not send" }] } } } } } });
const NODES = {
  start: { component_type: "StartNode", id: "start", name: "start" },
  author: { component_type: "ApiNode", id: "author", name: "author", url: "{{CINATRA_BASE_URL}}/api/llm-bridge", data: {} },
  lookup: { component_type: "ApiNode", id: "lookup", name: "lookup", url: "{{CINATRA_BASE_URL}}/api/llm-bridge", data: {} },
  draft_texts_wrap: { component_type: "PluginTemplateNode", id: "draft_texts_wrap", name: "draft_texts_wrap", inputs: inputs("agentName", "whatItDoes") },
  draft_texts: { component_type: "PluginExtractNode", id: "draft_texts", name: "draft_texts", inputs: inputs("text") },
  draft_gate: question("draft_gate", "agentName", "whatItDoes"),
  other_gate: question("other_gate", "place"),
  draft_branch: { component_type: "BranchingNode", id: "draft_branch", name: "draft_branch", mapping: { send: "send" } },
  propose: { component_type: "ApiNode", id: "propose", name: "propose", url: "{{CINATRA_BASE_URL}}/api/agents/passthrough", http_method: "POST",
    data: { tool: TOOL, input: { draft: "{{ draft }}" }, agent_run_id: "{{ agent_run_id }}" } },
  end: { component_type: "EndNode", id: "end", name: "end" },
};
const WIRES = [["author", "agentName", "draft_texts_wrap", "agentName"], ["author", "whatItDoes", "draft_texts_wrap", "whatItDoes"],
  ["draft_texts_wrap", "output", "draft_texts", "text"], ["draft_texts", "agentName", "draft_gate", "agentName"],
  ["draft_texts", "whatItDoes", "draft_gate", "whatItDoes"], ["lookup", "place", "other_gate", "place"], ["author", "draft", "propose", "draft"]] as const;
const flowOf = (ways: Array<[string, string]>) => JSON.stringify({ component_type: "Flow", agentspec_version: "26.1.0", id: AUTHOR_AGENT, name: "flow",
  metadata: { cinatra: { type: "node", packageName: AUTHOR_AGENT } }, inputs: [], outputs: [], start_node: ref("start"), nodes: Object.keys(NODES).map(ref), $referenced_components: NODES,
  control_flow_connections: ways.map(([from, to]) => ({ component_type: "ControlFlowEdge", name: `${from}-${to}`, from_node: ref(from), to_node: ref(to) })),
  data_flow_connections: WIRES.map(([from, output, to, input]) => ({ component_type: "DataFlowEdge", name: `${from}-${to}-${input}`,
    source_node: ref(from), source_output: output, destination_node: ref(to), destination_input: input })) });
const WAYS: Array<[string, string]> = [["start", "author"], ["author", "draft_texts_wrap"], ["draft_texts_wrap", "draft_texts"],
  ["draft_texts", "draft_gate"], ["draft_gate", "draft_branch"],
  ["draft_branch", "propose"], ["draft_branch", "end"], ["propose", "end"]];
const FLOW = flowOf(WAYS);
/** The texts of the question are wired, but the steps that make them never run before it. */
const TEXTS_NOT_MADE = flowOf([["start", "author"], ["author", "draft_gate"], ...WAYS.slice(4)]);
/** The same road, but the question in front of the filing is about another step's answer. */
const OTHER_QUESTION = flowOf([["start", "author"], ["author", "lookup"], ["lookup", "other_gate"], ["other_gate", "draft_branch"],
  ["draft_branch", "propose"], ["draft_branch", "end"], ["propose", "end"]]);

const packageJson = { name: "@example-org/summary-agent", version: "0.1.0", description: "Summarise one web page.", license: "Apache-2.0",
  cinatra: { apiVersion: "cinatra.ai/v1", kind: "agent", dependencies: [] } };
const DRAFT = { package: packageJson, skills: [] as unknown[], oas: { agentspec_version: "26.1.0", component_type: "Flow", id: "summary-agent",
  name: "Summary", metadata: { cinatra: { type: "node", packageName: "@example-org/summary-agent" } } } };
/** The text the flow service hands on for the same object: other spaces and another order of the fields. */
const rendered = (draft: typeof DRAFT) => JSON.stringify({ oas: draft.oas, skills: draft.skills, package: draft.package }, null, 1);

let admin: Client;
let serde: typeof import("../agent-run-serde");
let store: typeof import("../store");
let execution: typeof import("../execution");
let consumption: typeof import("../run-action-decision-consumption");
let prompts: typeof import("../agent-run-hitl-prompts");
let dbMod: typeof import("../db");
let handlers: typeof import("../mcp/agent-creation-request-handlers");
let POST: (req: Request) => Promise<Response>;

type Run = { id: string; ctx: string; attempt: string; task: string; flow: string };
type Story = { flow?: string; draft?: typeof DRAFT; answeredIn?: string; pausedAt?: string; signature?: string; pause?: "unknown" | "not stored";
  inputs?: Record<string, unknown>;
  /** A change of the stored pause, as SQL. */
  stored?: string;
  waited?: string | null; answers?: Array<Record<string, unknown> | null>; template?: string };

/** The model step of the run is called and answers with this draft. */
async function modelAnswers(run: Run, draft: typeof DRAFT, executionAttemptId = run.attempt): Promise<void> {
  const { openModelStepAnswer } = await import("@cinatra-ai/a2a");
  await consumption.rememberFiledAnswer({ source: run.flow, contextId: run.ctx, executionAttemptId, stepId: "author",
    invocation: await openModelStepAnswer(run.ctx, executionAttemptId, "author"),
    answer: { draft, agentName: "Summary", whatItDoes: "Summarises a page." } });
}

/** A run whose model step answered, that waited for the person, and that runs again after the person's answers. */
async function seedRun(story: Story = {}): Promise<Run> {
  const run = { id: `run-${randomUUID()}`, ctx: `ctx-${randomUUID()}`, attempt: randomUUID(), task: `task-${randomUUID()}`, flow: story.flow ?? FLOW };
  const pauseSteps = await execution.compileMountedPauseSteps(run.flow, AUTHOR_AGENT);
  expect(pauseSteps, "the flow compiles, so its pause is stored with its form").toBeDefined();
  await admin.query(`INSERT INTO ${S}."agent_runs" (id, template_id, org_id, status, input_params, run_by, execution_attempt_id, human_wait_attempt_id,
      a2a_context_id, execution_deadline_at) VALUES ($1, $2, $3, 'running', $4, $5, $6, NULL, $7, now() + interval '1 hour')`,
    [run.id, story.template ?? "tpl-author", ORG, JSON.stringify(story.inputs ?? {}), USER, run.attempt, run.ctx]);
  await serde.bindRunStepToolPolicy({ orgId: ORG, runId: run.id, executionAttemptId: run.attempt, authority: AUTHORITY,
    policy: serde.createRunStepToolPolicy({ contextId: run.ctx, rawSource: run.flow }), pauseSteps });
  await modelAnswers(run, story.draft ?? DRAFT, story.answeredIn);
  // The flow pauses, and the host stores the pause and parks the run.
  const node = story.pausedAt ?? "draft_gate";
  const claim = { node, attestation: `g1:${story.signature ?? mac(`g1\n${run.ctx}\n${run.task}\n${node}`)}` };
  const texts = node === "draft_gate" ? { agentName: "Summary", whatItDoes: "Summarises a page." } : { place: "Berlin" };
  await execution.handleFirstDispatchTaskState({ runId: run.id, run: (await store.readAgentRunById(run.id))!, fromStatus: "running",
    authority: AUTHORITY, task: { id: run.task, contextId: run.ctx, status: { state: "input-required" }, history: [{ role: "agent",
      parts: [{ kind: "text", text: JSON.stringify(texts) }], ...(story.pause === "unknown" ? {} : { metadata: { cinatra_gate_node: claim } }) }] } } as never);
  expect((await admin.query(`SELECT status, a2a_task_id, human_wait_attempt_id FROM ${S}."agent_runs" WHERE id = $1`, [run.id])).rows)
    .toEqual([{ status: "pending_approval", a2a_task_id: run.task, human_wait_attempt_id: run.attempt }]);
  if (story.pause === "not stored") await admin.query(`DELETE FROM ${S}."agent_run_hitl_gates" WHERE run_id = $1`, [run.id]);
  if (story.stored) await admin.query(`UPDATE ${S}."agent_run_hitl_gates" SET ${story.stored} WHERE run_id = $1`, [run.id]);
  await admin.query(`UPDATE ${S}."agent_runs" SET status = 'running', human_wait_attempt_id = $2 WHERE id = $1`,
    [run.id, story.waited === undefined ? run.attempt : story.waited]);
  for (const submittedValues of story.answers ?? [{ decision: "send" }]) await answer(run, submittedValues);
  return run;
}
/** Another connection takes the run's lock, waits three seconds, runs `change` and lets the lock go. Gives back how `act` ended. */
async function whileLocked(run: Run, change: string, act: () => unknown): Promise<PromiseSettledResult<unknown>> {
  const holder = new Client({ connectionString: DB_URL });
  await holder.connect();
  try {
    await holder.query("BEGIN");
    await holder.query(`SELECT 1 FROM ${S}."agent_runs" WHERE id = $1 FOR UPDATE`, [run.id]);
    // One message to the database: it lets the lock go by itself, also while the save blocks this process.
    const released = holder.query(`SELECT pg_sleep(3); ${change}; COMMIT`);
    const started = Date.now();
    const [ended] = await Promise.allSettled([(async () => act())()]);
    expect(Date.now() - started, "it waited for the lock, also when it was refused").toBeGreaterThan(2_500);
    await released;
    return ended!;
  } finally {
    await holder.end();
  }
}
const endsSoon = (run: Run) =>
  admin.query(`UPDATE ${S}."agent_runs" SET execution_deadline_at = clock_timestamp() + interval '1500 milliseconds' WHERE id = $1`, [run.id]);
/** The person's other answer to the same question, as SQL. */
const otherAnswer = (run: Run) => `INSERT INTO ${S}."agent_run_hitl_prompts" (id, run_id, agent_id, step_key, message, submitted_values, excluded)
  VALUES ('${randomUUID()}', '${run.id}', '${AUTHOR_AGENT}', '${run.task}', '', '{"decision":"do_not_send"}', true)`;
const answer = (run: Run, submittedValues: Record<string, unknown> | null) =>
  prompts.writeHitlPrompt({ runId: run.id, agentId: AUTHOR_AGENT, stepKey: run.task, message: "", submittedValues, excluded: true });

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

const proposals = async () => (await admin.query(`SELECT * FROM ${S}."agent_creation_request" ORDER BY created_at`)).rows;
const openProposal = async (n: number) => {
  const { createAgentCreationRequest } = await import("@/lib/agent-creation-requests-store");
  return createAgentCreationRequest({ orgId: ORG, authorId: USER, packageSlug: `earlier-${n}`,
  packageName: `@example-org/earlier-${n}`, packageVersion: "0.1.0", proposalSnapshot: { oas: {}, packageJson: {} } });
};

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
  for (const [id, name] of [["tpl-author", AUTHOR_AGENT], ["tpl-other", "@example-org/other-agent"]]) {
    await admin.query(`INSERT INTO ${S}."agent_templates" (id, name, package_name, source_nl, compiled_plan, input_schema, output_schema, approval_policy, org_id)
      VALUES ($1, $2, $2, '', '[]', '{}', '{}', '{}', $3)`, [id, name, ORG]);
  }
  serde = await import("../agent-run-serde");
  store = await import("../store");
  execution = await import("../execution");
  consumption = await import("../run-action-decision-consumption");
  prompts = await import("../agent-run-hitl-prompts");
  dbMod = await import("../db");
  handlers = await import("../mcp/agent-creation-request-handlers");
  ({ POST } = await import("@/app/api/agents/passthrough/route"));
}, 120_000);

afterAll(async () => {
  if (!HAS_DB) return;
  await endPublishDecisionSuite({ pool: dbMod?.agentBuilderPool, admin, dropSchemaSql: `DROP SCHEMA IF EXISTS ${S} CASCADE`, priorSchema: PRIOR_SCHEMA });
});
beforeEach(async () => {
  h.duringReview = null;
  h.rightBeforeTheSave = null;
  delete (globalThis as { __cinatraAgentCreationInFlight?: unknown }).__cinatraAgentCreationInFlight;
  if (HAS_DB) await admin.query(`DELETE FROM ${S}."agent_creation_request"`);
});

describe.skipIf(!HAS_DB)("the author agent's draft (cinatra#6472)", () => {
  it("is filed once after the person's send, and waits for the administrator", async () => {
    const run = await seedRun({ answers: [{ decision: "send", agentName: "Summary", whatItDoes: "Summarises a page." }] });
    const first = await file(run);
    const rows = await proposals();
    expect(rows).toHaveLength(1);
    expect(first).toMatchObject({ status: 200, body: { requestId: rows[0].id, status: "proposed" } });
    // The run's owner filed it. The owner is an administrator here, and still nothing is decided for them.
    expect(rows[0]).toMatchObject({ org_id: ORG, author_id: USER, status: "proposed", decided_by: null, decided_at: null,
      package_name: packageJson.name, package_version: "0.1.0", publish_result: { stage: "proposal", packageName: packageJson.name } });
    expect(rows[0].proposal_snapshot).toMatchObject({ packageJson, oas: DRAFT.oas, skillMd: null });
    // It is on the list an administrator decides from.
    const listed = (await handlers.handleAgentCreationRequestList({ primitiveName: "agent_creation_request_list", mode: "deterministic",
      input: { status: "proposed" }, actor: { actorType: "human", source: "ui", userId: "user-6472-admin", organizationId: ORG,
        platformRole: "platform_admin" } } as never)) as { structuredContent: { requests: Array<{ id: string }> } };
    expect(listed.structuredContent.requests.map(({ id }) => id)).toEqual([rows[0].id]);
    expect(await uses(run)).toEqual([{ gate_id: `person_send:${run.id}/${run.task}`, step_id: "propose",
      tool_identity: { toolName: TOOL, decisionNodeId: "draft_gate", personSend: true } }]);

    expect(await file(run)).toEqual({ status: 403, body: { code: "passthrough_step_answer_already_filed", error: expect.stringContaining("already filed") } });
    expect(await proposals()).toHaveLength(1);
  });

  it("is filed on a later try when the first one was refused before anything was saved", async () => {
    for (let n = 0; n < 5; n += 1) await openProposal(n);
    const run = await seedRun();
    expect(await file(run)).toMatchObject({ status: 422, body: { error: expect.stringContaining("waiting for a decision") } });
    expect(await proposals()).toHaveLength(5);
    expect(await uses(run)).toEqual([]);

    await admin.query(`UPDATE ${S}."agent_creation_request" SET status = 'rejected' WHERE package_slug = 'earlier-0'`);
    expect(await file(run)).toMatchObject({ status: 200, body: { status: "proposed" } });
    expect(await uses(run)).toHaveLength(1);
    expect((await file(run)).body.code).toBe("passthrough_step_answer_already_filed");
    expect(await proposals()).toHaveLength(6);
  });

  it("is not filed, and the send not used, when the run stops while the proposal is reviewed", async () => {
    const run = await seedRun();
    h.duringReview = async () => { await admin.query(`UPDATE ${S}."agent_runs" SET status = 'stopped' WHERE id = $1`, [run.id]); };
    expect((await file(run)).status).toBe(403);
    expect(await proposals()).toEqual([]);
    expect(await uses(run)).toEqual([]);
  });

  it.each([
    ["the run stopped", "action_run_source_stale", (run: Run) => ({
      text: `UPDATE ${S}."agent_runs" SET status = 'stopped' WHERE id = $1`, values: [run.id] })],
    ["the run's time ran out", "action_run_source_stale", (run: Run) => ({
      text: `UPDATE ${S}."agent_runs" SET execution_deadline_at = now() - interval '1 second' WHERE id = $1`, values: [run.id] })],
    ["the send was used", "passthrough_step_answer_already_filed", (run: Run) => ({
      text: `INSERT INTO ${S}."artifact_review_action_consumptions" (gate_id, run_id, org_id, step_id, tool_identity, executed_source_sha256)
        VALUES ($1, $2, $3, 'propose', '{}', 'another call')`, values: [`person_send:${run.id}/${run.task}`, run.id, ORG] })],
    ["the person answered that it is not to be sent", "passthrough_step_answer_not_sent", (run: Run) => ({ text: otherAnswer(run), values: [] })],
  ])("says why nothing was filed when, right before the save, %s", async (_why, code, change) => {
    const { passthroughStepRefusalText } = await import("../run-status");
    const run = await seedRun();
    h.rightBeforeTheSave = change(run);
    expect(await file(run)).toEqual({ status: 403, body: { code, error: passthroughStepRefusalText(code) } });
    expect(h.rightBeforeTheSave).toBeNull();
    expect(await proposals()).toEqual([]);
  });

  it("the save writes the proposal and the use of the send together, or neither", async () => {
    const { usedSendSql } = consumption;
    const { createAgentCreationRequest } = await import("@/lib/agent-creation-requests-store");
    const run = await seedRun();
    const use = { gateId: `person_send:${run.id}/${run.task}`, runId: run.id, orgId: ORG, taskId: run.task, stepId: "propose",
      shown: ["agentName", "whatItDoes"], executionAttemptId: run.attempt, toolIdentity: { toolName: TOOL }, executedSourceSha256: "a".repeat(64) };
    const save = (change: Partial<typeof use> = {}) => createAgentCreationRequest({ orgId: ORG, authorId: USER, packageSlug: "x",
      packageName: "@example-org/x", packageVersion: "0.1.0", proposalSnapshot: { oas: {}, packageJson: {} }, onlyWith: usedSendSql({ ...use, ...change }) });
    for (const change of [{ taskId: "another-pause" }, { executionAttemptId: "an-earlier-attempt" }, { orgId: "another-org" }]) {
      expect(save(change)).toBeNull();
    }
    expect([await proposals(), await uses(run)]).toEqual([[], []]);
    expect(save()).toMatchObject({ status: "proposed", packageSlug: "x" });
    expect(save()).toBeNull();
    expect(await proposals()).toHaveLength(1);
    expect(await uses(run)).toHaveLength(1);
  });

  it.each([
    ["the run's time was over", async (run: Run) => { await endsSoon(run); return "SELECT 1"; }],
    ["the person had answered that it is not to be sent", async (run: Run) => otherAnswer(run)],
  ])("the save writes nothing when it got the run's lock only after %s", async (_when, prepare) => {
    const { createAgentCreationRequest } = await import("@/lib/agent-creation-requests-store");
    const run = await seedRun();
    const onlyWith = consumption.usedSendSql({ gateId: `person_send:${run.id}/${run.task}`, runId: run.id, orgId: ORG, taskId: run.task,
      shown: ["agentName", "whatItDoes"], stepId: "propose", executionAttemptId: run.attempt, toolIdentity: { toolName: TOOL },
      executedSourceSha256: "a".repeat(64) });
    expect(await whileLocked(run, await prepare(run), () => createAgentCreationRequest({ orgId: ORG, authorId: USER, packageSlug: "x",
      packageName: "@example-org/x", packageVersion: "0.1.0", proposalSnapshot: { oas: {}, packageJson: {} }, onlyWith }))).toEqual({ status: "fulfilled", value: null });
    expect([await proposals(), await uses(run)]).toEqual([[], []]);
  });

  it("the run is not taken as running when its lock came only after its time was over", async () => {
    const run = await seedRun();
    const { sourceSha256, executedSourceSha256, declarationSourceSha256 } = serde.createRunStepToolPolicy({ contextId: run.ctx, rawSource: run.flow });
    const { parseVerifiedExecutedRunSource } = await import("@cinatra-ai/sdk-extensions");
    const proof = parseVerifiedExecutedRunSource({ contextId: run.ctx, stepId: "propose", executionAttemptId: run.attempt,
      sourceSha256, executedSourceSha256, declarationSourceSha256 })!;
    const lock = () => dbMod.db.transaction((tx) => consumption.lockCurrentRunSource(tx as never, { orgId: ORG, runId: run.id, proof }));
    await expect(lock()).resolves.toMatchObject({ run: { id: run.id } });
    await endsSoon(run);
    expect(await whileLocked(run, "SELECT 1", lock)).toMatchObject({ status: "rejected", reason: { code: "action_run_source_stale" } });
  });

  it("is filed once when the step calls twice at the same time", async () => {
    const run = await seedRun();
    const answers = await Promise.all([file(run), file(run)]);
    expect(answers.map((a) => a.status).sort()).toEqual([200, 403]);
    expect(await proposals()).toHaveLength(1);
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
    ["the question was about something else", { flow: OTHER_QUESTION, pausedAt: "other_gate" }, NOT_SENT],
    ["the steps that make the shown texts did not run", { flow: TEXTS_NOT_MADE }, NOT_SENT],
    ["the answer holds a field the question does not have", { answers: [{ decision: "send", place: "Berlin" }] }, NOT_SENT],
    ["the step that asked is not known", { pause: "unknown" }, NOT_SENT],
    ["the pause is not stored", { pause: "not stored" }, NOT_SENT],
    ["a shown text is missing in the stored pause", { stored: "gate_values = gate_values - 'whatItDoes'" }, NOT_SENT],
    ["a shown text is missing in the stored pause and an input of the run has its name",
      { stored: "gate_values = gate_values - 'whatItDoes'", inputs: { whatItDoes: "Something else." } }, NOT_SENT],
    ["a shown text is null in the stored pause", { stored: "gate_values = jsonb_set(gate_values, '{agentName}', 'null')" }, NOT_SENT],
    ["a shown text is blank in the stored pause", { stored: `gate_values = jsonb_set(gate_values, '{agentName}', '"  "')` }, NOT_SENT],
    ["the stored form has the titles of its answers swapped", { stored: `input_schema = jsonb_set(input_schema, '{properties,decision,oneOf}',
      '[{"const":"send","title":"Do not send"},{"const":"do_not_send","title":"Send to the administrator"}]')` }, NOT_SENT],
    ["the stored form has one more answer", { stored: `input_schema = jsonb_set(input_schema, '{properties,decision,oneOf,2}',
      '{"const":"later","title":"Ask me later"}', true)` }, NOT_SENT],
    ["the stored form gives a shown text another title", { stored: `input_schema = jsonb_set(input_schema, '{properties,agentName,title}',
      '"What It Does"', true)` }, NOT_SENT],
    ["an input of the run answered the decision in advance", { inputs: { decision: "send" } }, NOT_SENT],
    ["the step that asked is not signed", { signature: "0".repeat(64) }, NOT_SENT],
    ["the flow has a way past the person", { flow: flowOf([...WAYS, ["author", "propose"]]) }, NOT_SENT],
    ["the draft is not the recorded one", {}, NOT_RECORDED, { draft: rendered(changed) }],
    ["the draft was recorded in an earlier attempt", { answeredIn: "an-earlier-attempt" }, NOT_RECORDED],
    ["the call carries one more argument", {}, NOT_RECORDED, { draft: rendered(DRAFT), accessTarget: "org" }],
  ])("is not filed when %s", async (_why, story, code, input) => {
    const run = await seedRun(story);
    expect(await file(run, input)).toEqual({ status: 403, body: { code, error: expect.stringMatching(/^[A-Z][^_]{20,}\.$/) } });
    expect(await proposals()).toEqual([]);
    expect(await uses(run)).toEqual([]);
  });

  it("files the draft the person was asked about, and no later answer of the same step", async () => {
    const run = await seedRun();
    await modelAnswers(run, changed);
    expect(await file(run, { draft: rendered(changed) })).toMatchObject({ status: 403, body: { code: NOT_RECORDED } });
    expect([await proposals(), await uses(run)]).toEqual([[], []]);
    expect((await file(run)).status).toBe(200);
    expect((await proposals())[0].proposal_snapshot).toMatchObject({ packageJson });
  });

  it("does not use up the send for a draft the host refuses, or for another agent's run", async () => {
    const withSkill = { ...DRAFT, skills: [{ relPath: "skills/summary/SKILL.md", contents: "# Summary" }] };
    for (const [story, status, code] of [[{ draft: withSkill }, 422, "agent_package_ships_a_skill"], [{ template: "tpl-other" }, 403, "not_the_author_agent"]] as const) {
      const run = await seedRun(story);
      expect(await file(run, { draft: rendered("draft" in story ? story.draft : DRAFT) })).toMatchObject({ status, body: { code } });
      expect(await uses(run)).toEqual([]);
    }
    expect(await proposals()).toEqual([]);
  });

  it("does not take the send of another run", async () => {
    const [own, other] = [await seedRun({ answers: [] }), await seedRun()];
    expect((await file(own)).body.code).toBe(NOT_SENT);
    expect((await file(other)).status).toBe(200);
  });
});
