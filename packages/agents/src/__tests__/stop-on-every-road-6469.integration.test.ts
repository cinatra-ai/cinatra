/**
 * cinatra#6469: a stop for held calls is read on every road that hands over an answer of the runtime: the pass of a waived
 * review, Continue, Publish, the resume tool, and the delivery of a review decision with its two replays. Each
 * road runs as it is, on a real Postgres and Redis; only the runtime, the sign-in and the template are made up.
 *
 * DB-gated: self-skips unless a real SUPABASE_DB_URL is provided. Run with a Redis of its own in REDIS_URL and:
 *   CINATRA_TEST_DB_URL=postgres://postgres:postgres@localhost:5634/postgres \
 *     pnpm --filter @cinatra-ai/agents test:integration stop-on-every-road-6469
 */
import { createHmac, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { Client } from "pg";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";

import { isPlaceholderDbUrl } from "@/lib/test-support/placeholder-db-url";
import { endPublishDecisionSuite } from "./__fixtures__/publish-decision-suite-teardown";
import { signedStepOutputs } from "./__fixtures__/signed-step-outputs";

const TEST_SCHEMA = "cinatra_test_stop_every_road_6469";
const DB_URL = process.env.SUPABASE_DB_URL ?? "";
const PRIOR_SCHEMA = process.env.SUPABASE_SCHEMA;
const HAS_DB = DB_URL !== "" && !isPlaceholderDbUrl(DB_URL);
const T = (table: string) => `"${TEST_SCHEMA}"."${table}"`;
const ORG = "org-6469-roads";
const USER = "user-6469-roads";
const AUTHORITY = { orgId: ORG, can: () => true } as never;
const KEY = "attest-key-6469-roads";
const STEP = "call_llm_bridge";
const SOURCE = readFileSync(join(__dirname, "fixtures", "synthetic-gemini-agent.json"), "utf-8");
const NOTE = { artifactId: "note-1", representationRevisionId: "note-1-rev-1" };

const wire = vi.hoisted(() => ({ sendTask: vi.fn() }));
vi.mock("@/lib/auth-session", async (orig) => ({
  ...(await orig<typeof import("@/lib/auth-session")>()),
  getAuthSession: async () => ({ user: { id: "user-6469-roads", role: "user" }, session: { id: "s", userId: "user-6469-roads", activeOrganizationId: "org-6469-roads" } }),
  isPlatformAdmin: () => false, resolveOrgRoleForUser: async () => "org_owner",
}));
vi.mock("../auth-policy", async (orig) => ({ ...(await orig<typeof import("../auth-policy")>()), enforceRunAccess: async () => undefined }));
vi.mock("../agent-run-serde", async (orig) => ({ ...(await orig<typeof import("../agent-run-serde")>()),
  assertAgentRunScopeAuthorized: async () => undefined, assertAgentRunDispatchAuthorized: async () => undefined }));
vi.mock("next/cache", () => ({ revalidatePath: () => undefined, revalidateTag: () => undefined }));
vi.mock("../../../a2a/src/external-client", async (orig) => ({ ...(await orig<Record<string, unknown>>()), createExternalA2AClient: async () => ({ sendTask: wire.sendTask }) }));
vi.mock("../wayflow-url", async (orig) => ({ ...(await orig<Record<string, unknown>>()), resolveWayflowUrl: () => "http://wayflow.test" }));
vi.mock("../wayflow-run-token-carrier", async (orig) => ({ ...(await orig<Record<string, unknown>>()), mintResumeRunTokenMetadata: async () => ({}) }));
/** The one step of the made-up agent: a question that is a review of its input `notes`. */
const REVIEW_STEP = { stepNumber: 1, nodeType: "input_message", requiresApproval: true, hitlOwnedBy: "self", xRenderer: "@example-org/made-up-agent:review", artifactReviewTargetsInput: "notes" };

let admin: Client;
let calls: typeof import("@/lib/connector-instance-pending-call-store");
let serde: typeof import("../agent-run-serde");
let store: typeof import("../store");
let transition: typeof import("../run-transition");
let execution: typeof import("../execution");
let decisions: typeof import("../publish-decision-store");
let gate: typeof import("../publish-decision-actions");
let delivery: typeof import("../artifact-review-resume-delivery");
let jobs: typeof import("@/lib/background-jobs");
let hold: typeof import("../run-produced-review-hold");
let a2a: typeof import("@cinatra-ai/a2a");
let dbMod: typeof import("../db");
const seam = globalThis as { __cinatraArtifactReviewGateSeam?: unknown };

beforeAll(async () => {
  if (!HAS_DB) return;
  process.env.SUPABASE_SCHEMA = TEST_SCHEMA;
  vi.stubEnv("CINATRA_CONTEXT_ATTEST_KEY", KEY);
  admin = new Client({ connectionString: DB_URL });
  await admin.connect();
  await admin.query(`DROP SCHEMA IF EXISTS "${TEST_SCHEMA}" CASCADE`);
  await admin.query(`CREATE SCHEMA "${TEST_SCHEMA}"`);
  const { buildCreateStoreSchemaQueries } = await import("@/lib/drizzle-store");
  const { replayStoreSchema } = await import("@/lib/test-support/store-schema-replay");
  await replayStoreSchema(admin, buildCreateStoreSchemaQueries(TEST_SCHEMA), { additionalHeads: ["DO $$ "] });
  (globalThis as { __cinatraPostgresSchemaInitialized?: boolean }).__cinatraPostgresSchemaInitialized = true;
  await admin.query(`INSERT INTO public."organization" (id, name, slug, "createdAt") VALUES ($1, $1, $1, now()) ON CONFLICT (id) DO NOTHING`, [ORG]);
  await admin.query(`INSERT INTO ${T("agent_templates")} (id, org_id, owner_level, owner_id, name, source_nl, compiled_plan, input_schema, approval_policy, package_name, status)
    VALUES ('tpl', $1, 'organization', $1, 'Made-up agent', 'made up', '[]', '{}', $2, '@example-org/made-up-agent', 'published')`, [ORG, JSON.stringify({ steps: [REVIEW_STEP] })]);
  calls = await import("@/lib/connector-instance-pending-call-store");
  serde = await import("../agent-run-serde");
  store = await import("../store");
  transition = await import("../run-transition");
  execution = await import("../execution");
  decisions = await import("../publish-decision-store");
  gate = await import("../publish-decision-actions");
  delivery = await import("../artifact-review-resume-delivery");
  jobs = await import("@/lib/background-jobs");
  hold = await import("../run-produced-review-hold");
  a2a = await import("@cinatra-ai/a2a");
  dbMod = await import("../db");
}, 120_000);
afterEach(() => { delete seam.__cinatraArtifactReviewGateSeam; wire.sendTask.mockReset(); });
afterAll(async () => {
  if (!HAS_DB) return;
  vi.unstubAllEnvs();
  await endPublishDecisionSuite({ pool: dbMod?.agentBuilderPool, admin, dropSchemaSql: `DROP SCHEMA IF EXISTS "${TEST_SCHEMA}" CASCADE`, priorSchema: PRIOR_SCHEMA });
});

const one = async (text: string, values: unknown[]) => (await admin.query(text, values)).rows[0] as Record<string, unknown>;
const rowOf = (runId: string) => one(`SELECT status, error, a2a_task_id AS task, execution_leg AS leg, execution_attempt_id AS attempt FROM ${T("agent_runs")} WHERE id = $1`, [runId]);
const callOf = async (runId: string) => (await one(`SELECT status FROM ${T("connector_instance_pending_call")} WHERE run_id = $1`, [runId]))?.status;
/** What the decision of a stop says: the leg it belongs to, and the task it stands at. */
const stopsOf = async (runId: string) => (await admin.query(`SELECT held_calls_leg AS leg, gate_task_id AS task, status FROM ${T("agent_run_publish_decisions")} WHERE run_id = $1 AND held_calls_leg IS NOT NULL`, [runId])).rows;
const intentOf = async (runId: string) => (await one(`SELECT status, dead_lettered_at IS NOT NULL AS dead FROM ${T("artifact_review_resume_outbox")} WHERE run_id = $1`, [runId]));

/** A run in its third leg, its flow bound to its attempt, moved to `status` by the store. Its question is the task `task-<run>`. */
async function seed(status: "running" | "pending_approval") {
  const runId = `run-${randomUUID()}`;
  const attemptId = `attempt-${randomUUID()}`;
  await admin.query(`INSERT INTO ${T("agent_runs")} (id, template_id, org_id, status, input_params, run_by, execution_attempt_id, a2a_context_id, a2a_task_id, execution_leg, execution_deadline_at)
    VALUES ($1, 'tpl', $2, 'running', $3, $4, $5, 'ctx-' || $1, 'task-' || $1, 3, now() + interval '5 minutes')`, [runId, ORG, JSON.stringify({ notes: [NOTE] }), USER, attemptId]);
  await serde.bindRunStepToolPolicy({ orgId: ORG, runId, executionAttemptId: attemptId, policy: serde.createRunStepToolPolicy({ contextId: `ctx-${runId}`, rawSource: SOURCE }), authority: AUTHORITY });
  if (status !== "running") await transition.transitionRunStatus(runId, "running", status, undefined, AUTHORITY);
  return runId;
}

/** The AI step leaves one call waiting, and the runtime stops behind it: its answer, signed for the attempt the run has now. `made`: the work its finished steps handed over. */
async function stopped(runId: string, { says, made }: { says?: string; made?: string } = {}) {
  const attemptId = (await rowOf(runId)).attempt as string;
  const parked = await calls.parkRunToolCall({ visit: { orgId: ORG, runId, generation: 0, attemptId, stepId: STEP, stepCallId: "visit-1" }, toolName: "record_update", args: { n: 1 },
    owner: { kind: "extension", packageName: "@acme/made-up-connector", version: "1.2.0", name: "record_update" }, userId: USER });
  expect(parked.outcome).toBe("parked");
  const task = `stop-${runId}`;
  const attestation = says ?? `h1:${createHmac("sha256", KEY).update(`h1\nctx-${runId}\n${task}\n${STEP}\n${attemptId}`).digest("hex")}`;
  return { id: task, kind: "task", contextId: `ctx-${runId}`, status: { state: "input-required" }, history: [{ role: "agent", parts: [], metadata: { cinatra_gate_node: { node: STEP, attestation }, ...(made && signedStepOutputs(KEY, runId, made)) } }] };
}

/** The decision on a review, and its delivery: not sent yet, or sent, with the answer in its record. */
async function decided(runId: string, sent?: { answer: unknown; attempts: number }) {
  const gateId = `gate-${runId}`;
  await admin.query(`INSERT INTO ${T("artifact_review_gates")} (id, run_id, org_id, review_task_id, status, pinned_targets, disposition, fingerprint, resolved_at)
    VALUES ($1, $2, $3, 'wayflow-task-' || $2, 'resolved', $4, 'approve', 'fp-' || $1, now())`, [gateId, runId, ORG, JSON.stringify([NOTE])]);
  await admin.query(`INSERT INTO ${T("artifact_review_resume_outbox")} (gate_id, run_id, review_task_id, kind, response_text, status, attempts, max_attempts, lease_token, lease_expires_at, run_claimed_at, resume_task_result)
    VALUES ($1, $2, 'wayflow-task-' || $2, 'approve', '{"approved":true}', $3, $4, 20, $5, CASE WHEN $5::text IS NULL THEN NULL ELSE now() - interval '1 second' END, CASE WHEN $5::text IS NULL THEN NULL ELSE now() END, $6)`,
    [gateId, runId, sent ? "delivering" : "pending", sent?.attempts ?? 0, sent ? "lease-before" : null, sent ? JSON.stringify(sent.answer) : null]);
}
const sweep = () => delivery.sweepArtifactReviewResumeIntents();
/** The steps whose work is stored for the run. */
const outputsOf = async (runId: string) => (await admin.query(`SELECT node_id FROM ${T("agent_run_step_snapshots")} WHERE run_id = $1 AND NOT ambiguous ORDER BY node_id`, [runId])).rows.map((row) => row.node_id);
/** The runtime's next answer. */
const answers = (runId: string, over?: { says?: string; made?: string }) => wire.sendTask.mockImplementationOnce(() => stopped(runId, over));

/** Runs `road` while no move out of `running` and no park can be written; `queued`: the jobs it left behind. */
async function whileNoMoveIsWritten(road: () => Promise<unknown>): Promise<{ answer: unknown; queued: Array<{ runId: string; producedReviewHold: { stop?: unknown; attempt?: unknown } }> }> {
  const jobsSpy = vi.spyOn(jobs, "enqueueBackgroundJob").mockResolvedValue(undefined as never);
  const { transitionRunStatus } = transition;
  const spies = [jobsSpy,
    vi.spyOn(transition, "transitionRunStatus").mockImplementation((id, from, to, ...rest) =>
      from === "running" && to !== "pending_approval" || to === "pending_approval" && rest[0]?.inTransaction ? Promise.reject(new Error("connection lost")) : transitionRunStatus(id, from, to, ...rest)),
    vi.spyOn(hold, "parkRunForItsEnd").mockResolvedValue({ held: false, reason: "unpersisted" } as never),
    vi.spyOn(hold, "isUnpersistedHold").mockReturnValueOnce(true)];
  const answer = await road().finally(() => { for (const spy of spies.slice(1)) spy.mockRestore(); });
  const queued = jobsSpy.mock.calls.map((call) => JSON.parse(JSON.stringify(call[1]))).filter((job) => job.producedReviewHold);
  jobsSpy.mockRestore();
  return { answer, queued };
}
/** The one later try that `queued` holds carries the stop of this leg and attempt, and once it runs, the run waits at that stop. */
async function finishesTheStop(runId: string, queued: Awaited<ReturnType<typeof whileNoMoveIsWritten>>["queued"], leg: number) {
  const { attempt } = await rowOf(runId);
  expect(queued).toEqual([expect.objectContaining({ runId, producedReviewHold: expect.objectContaining({ attempt: { executionAttemptId: attempt },
    stop: expect.objectContaining({ leg, attemptGeneration: 0, report: expect.objectContaining({ taskId: `stop-${runId}`, contextId: `ctx-${runId}` }) }) }) })]);
  await execution.runAgentBuilderExecutionJob(queued[0] as never, "job-6469-later");
  expect(await rowOf(runId)).toMatchObject({ status: "pending_approval", task: `stop-${runId}`, leg });
  expect(await stopsOf(runId)).toEqual([{ leg, task: `stop-${runId}`, status: "parked" }]);
  expect(await callOf(runId)).toBe("pending");
}

const PERSON = { actorType: "human", source: "ui", userId: USER } as never;
/** The roads that send a message: each starts a leg, and the runtime answers that message with its stop. */
const RESUMES: Array<[string, (runId: string) => Promise<unknown>]> = [
  ["Continue", async (runId) => (await import("../review-task-actions")).approveReviewTaskInternal(`wayflow-task-${runId}`, USER, { userResponse: "Go on." })],
  ["Publish", async (runId) => {
    const { decision } = await decisions.insertParkedDecision({ orgId: ORG, runId, nodeId: "send_mail", gateTaskId: `task-${runId}`, a2aContextId: `ctx-${runId}`, declaredRows: [{ label: "Title", input: "title" }], surfacedValues: { title: "A title" } });
    seam.__cinatraArtifactReviewGateSeam = { hasPendingProducedReview: async () => false, listReviewsOfRevisions: async () => [], releaserMayReadArtifacts: async () => true,
      listReviews: async () => [{ id: "review", status: "resolved", disposition: "approve", runGeneration: 0, fingerprint: "e".repeat(64), resolvedBy: "reviewer", successorGateId: null, createdAt: new Date() }] };
    return gate.approvePublishDecision({ runId, decisionId: decision.id, actorContext: PERSON, roleHints: { orgRole: "member", actorOrganizationId: ORG } } as never);
  }],
  ["the resume tool", async (runId) => (await import("../mcp/handlers")).createAgentBuilderPrimitiveHandlers().agent_run_resume({
    primitiveName: "agent_run_resume", input: { runId, userResponse: "Go on." }, actor: { actorType: "user", source: "mcp", userId: USER }, mode: "deterministic" } as never)],
  ["the delivery of a review decision", async (runId) => { await decided(runId); return sweep(); }],
];

describe.skipIf(!HAS_DB)("a stop for held calls on a road that resumes the run", () => {
  it.each(RESUMES)("%s: the stop is recorded for the leg this road started", async (_road, resume) => {
    const runId = await seed("pending_approval");
    answers(runId);
    await resume(runId);
    expect(wire.sendTask).toHaveBeenCalledTimes(1);
    expect(await rowOf(runId)).toMatchObject({ status: "pending_approval", error: null, task: `stop-${runId}`, leg: 4 });
    expect(await stopsOf(runId)).toEqual([{ leg: 4, task: `stop-${runId}`, status: "parked" }]);
    expect(await callOf(runId)).toBe("pending");
  });

  it.each(RESUMES)("%s: what the finished steps handed over is stored with the stop", async (_road, resume) => {
    const runId = await seed("pending_approval");
    answers(runId, { made: "made up" });
    await resume(runId);
    expect([(await rowOf(runId)).status, await outputsOf(runId)]).toEqual(["pending_approval", ["cinatra:segment-receipt", "write"]]);
  });

  it.each(RESUMES)("%s: a stop nobody signed ends the run as failed, and the call is closed", async (_road, resume) => {
    const runId = await seed("pending_approval");
    answers(runId, { says: "h1:made-up" });
    await resume(runId);
    expect(await rowOf(runId)).toMatchObject({ status: "failed", error: expect.stringMatching(/^publish_gate_unverified: /) });
    expect(await stopsOf(runId)).toEqual([]);
    expect(await callOf(runId)).not.toBe("pending");
  });

  /** Runs `resume` while its edge into `running` does not say which leg it starts. */
  const withNoLegTold = async (resume: () => Promise<unknown>) => {
    const { transitionRunStatus } = transition;
    const spy = vi.spyOn(transition, "transitionRunStatus").mockImplementation((id, from, to, meta, ...rest) =>
      transitionRunStatus(id, from, to, meta && { ...meta, onLegStarted: undefined } as never, ...rest));
    const storeSpy = vi.spyOn(store, "transitionRunStatus").mockImplementation(((id: string, from: never, to: never, meta: object | undefined, ...rest: never[]) =>
      transitionRunStatus(id, from, to, meta && { ...meta, onLegStarted: undefined } as never, ...(rest as [never]))) as never);
    await resume().finally(() => { spy.mockRestore(); storeSpy.mockRestore(); });
  };
  it.each(RESUMES)("%s: when the road does not say which leg it started, the run ends as failed and the record of the person's answer stays", async (road, resume) => {
    const runId = await seed("pending_approval");
    answers(runId);
    await withNoLegTold(() => resume(runId));
    expect(await rowOf(runId)).toMatchObject({ status: "failed", error: expect.stringMatching(/^publish_decision_unrecorded: /), leg: 4 });
    expect(await callOf(runId)).not.toBe("pending");
    if (road === "Continue" || road === "the resume tool") {
      expect((await admin.query(`SELECT 1 FROM ${T("agent_run_hitl_prompts")} WHERE run_id = $1`, [runId])).rowCount).toBe(1);
    }
    if (road === "Publish") expect((await decisions.readLatestDecisionForRun(runId))?.status).toBe("released");
    if (road === "the delivery of a review decision") {
      expect(await intentOf(runId)).toEqual({ status: "done", dead: false });
      expect((await one(`SELECT disposition FROM ${T("artifact_review_gates")} WHERE run_id = $1`, [runId])).disposition).toBe("approve");
    }
  });

  it.each(RESUMES)("%s: the run that was stopped again before the answer came keeps its state, and a road that answers its sender says that nothing was applied", async (road, resume) => {
    const runId = await seed("pending_approval");
    let before: unknown;
    wire.sendTask.mockImplementationOnce(async () => {
      const answer = await stopped(runId);
      await admin.query(`UPDATE ${T("agent_runs")} SET status = 'stopped' WHERE id = $1`, [runId]);
      before = await rowOf(runId);
      return answer;
    });
    const told = await resume(runId);
    expect([await rowOf(runId), await stopsOf(runId)]).toEqual([before, []]);
    if (road === "the resume tool") expect(told).toMatchObject({ status: "stopped", error: expect.stringContaining("the reply was not applied") });
  });

  it.each(RESUMES)("%s: the run runs in a newer leg when the answer comes: that leg goes on, and nothing of the answer is stored", async (road, resume) => {
    const runId = await seed("pending_approval");
    let before: unknown;
    wire.sendTask.mockImplementationOnce(async () => {
      const answer = await stopped(runId, { made: "made up" });
      await admin.query(`UPDATE ${T("agent_runs")} SET execution_leg = execution_leg + 1, execution_attempt_id = 'newer-' || id WHERE id = $1`, [runId]);
      before = await rowOf(runId);
      return answer;
    });
    const told = await resume(runId);
    expect(before).toMatchObject({ status: "running", leg: 5 });
    expect([await rowOf(runId), await stopsOf(runId), await outputsOf(runId), await callOf(runId)]).toEqual([before, [], [], "pending"]);
    if (road === "the resume tool") expect(told).toMatchObject({ status: "running", error: expect.stringContaining("the reply was not applied") });
  });

  it("the resume tool: the run is stopped again after a first try of its stop was rolled back: the sender learns that nothing was applied", async () => {
    const runId = await seed("pending_approval");
    answers(runId);
    const broken = vi.spyOn(a2a, "rememberWayflowGateNodeClaim").mockRejectedValueOnce(new Error("connection lost"));
    const between: Array<Promise<unknown>> = [];
    const warned = vi.spyOn(console, "warn").mockImplementation((text: unknown) => {
      if (String(text).includes("could not be written, attempt 1")) between.push(admin.query(`UPDATE ${T("agent_runs")} SET status = 'stopped' WHERE id = $1`, [runId]));
    });
    const told = await RESUMES[2]![1](runId).finally(() => { broken.mockRestore(); warned.mockRestore(); });
    await Promise.all(between);
    expect([between.length, (await rowOf(runId)).status, await stopsOf(runId)]).toEqual([1, "stopped", []]);
    expect(told).toMatchObject({ status: "stopped", error: expect.stringContaining("the reply was not applied") });
  });

  // No stop ends a leg, also when the task that carries it says that it ended.
  it.each(RESUMES)("%s: no end of the leg is recorded for a task that names a stop and says it ended", async (_road, resume) => {
    const runId = await seed("pending_approval");
    await admin.query(`UPDATE ${T("agent_runs")} SET execution_leg_ended_at = now() WHERE id = $1`, [runId]);
    wire.sendTask.mockImplementationOnce(async () => ({ ...await stopped(runId), status: { state: "completed" } }));
    await resume(runId);
    expect(await rowOf(runId)).toMatchObject({ status: "failed", leg: 4 });
    expect((await one(`SELECT execution_leg_ended_at AS at FROM ${T("agent_runs")} WHERE id = $1`, [runId])).at).toBeNull();
  });

  it("the resume tool answers that the run waits when its stop is recorded, and that it failed when the stop cannot be verified", async () => {
    const [recorded, refused] = [await seed("pending_approval"), await seed("pending_approval")];
    const tool = RESUMES[2]![1];
    answers(recorded);
    expect(await tool(recorded)).toMatchObject({ runId: recorded, status: "pending_approval" });
    answers(refused, { says: "h1:made-up" });
    expect(await tool(refused)).toMatchObject({ runId: refused, status: "failed" });
  });

  it.each(RESUMES)("%s: a stop that can be neither recorded nor ended now is left to a later try, which finishes it, and the run is not taken for one nobody works on", async (road, resume) => {
    const runId = await seed("pending_approval");
    answers(runId);
    const { answer, queued } = await whileNoMoveIsWritten(() => resume(runId));
    expect(await rowOf(runId)).toMatchObject({ status: "running", leg: 4 });
    if (road === "the resume tool") expect(answer).toEqual({ runId, status: "running" });
    if (road === "the delivery of a review decision") expect(await intentOf(runId)).toEqual({ status: "done", dead: false });
    expect((await one(`SELECT pause_send_alive_at AS at FROM ${T("agent_runs")} WHERE id = $1`, [runId])).at).toBeNull();
    await finishesTheStop(runId, queued, 4);
  });
});

describe.skipIf(!HAS_DB)("a run that a person stops while it waits at its stop for held calls", () => {
  it("is not resumed: nothing is sent, no leg starts and no question is opened", async () => {
    const runId = await seed("pending_approval");
    answers(runId);
    await RESUMES[0]![1](runId);
    expect(await stopsOf(runId)).toEqual([{ leg: 4, task: `stop-${runId}`, status: "parked" }]);
    const { cancelOrchestratorAction, resumeStoppedOrchestratorAction } = await import("../orchestrator-actions");
    expect(await cancelOrchestratorAction(runId)).toEqual({ ok: true });
    const before = await rowOf(runId);
    expect(before).toMatchObject({ status: "stopped", leg: 4 });
    wire.sendTask.mockClear();
    expect(await resumeStoppedOrchestratorAction(runId)).toEqual({ ok: false, error: "publish_decision_required" });
    expect(wire.sendTask).not.toHaveBeenCalled();
    expect(await rowOf(runId)).toEqual(before);
  });
});

describe.skipIf(!HAS_DB)("a stop for held calls in the recorded answer to a review decision", () => {
  it.each([["that is delivered again", 1], ["whose attempts are used up", 20]])("an answer %s: the stop is recorded for the leg the run is in, and what the finished steps handed over is stored", async (_what, attempts) => {
    const runId = await seed("running");
    await decided(runId, { answer: await stopped(runId, { made: "made up" }), attempts });
    await sweep();
    expect(wire.sendTask).not.toHaveBeenCalled();
    expect(await rowOf(runId)).toMatchObject({ status: "pending_approval", task: `stop-${runId}`, leg: 3 });
    expect(await stopsOf(runId)).toEqual([{ leg: 3, task: `stop-${runId}`, status: "parked" }]);
    expect(await outputsOf(runId)).toEqual(["cinatra:segment-receipt", "write"]);
    expect(await intentOf(runId)).toEqual({ status: "done", dead: false });
  });

  it.each([["that is delivered again", 1], ["whose attempts are used up", 20]])("an answer %s: a stop that cannot be verified ends the run, and no later pass takes it up again", async (_what, attempts) => {
    const runId = await seed("running");
    await decided(runId, { answer: await stopped(runId, { says: "h1:made-up" }), attempts });
    await sweep();
    const ended = await rowOf(runId);
    expect(ended).toMatchObject({ status: "failed", error: expect.stringMatching(/^publish_gate_unverified: /) });
    expect(await intentOf(runId)).toEqual({ status: "done", dead: false });
    await sweep();
    expect([await rowOf(runId), await intentOf(runId)]).toEqual([ended, { status: "done", dead: false }]);
    expect(wire.sendTask).not.toHaveBeenCalled();
  });
});

describe.skipIf(!HAS_DB)("a stop for held calls that is left to a later try", () => {
  it("is not put back to the question it has left when the attempts of its delivery are used up, and the later try finishes it", async () => {
    const runId = await seed("running");
    await decided(runId, { answer: await stopped(runId), attempts: 20 });
    const { queued } = await whileNoMoveIsWritten(sweep);
    expect(await rowOf(runId)).toMatchObject({ status: "running", task: `task-${runId}`, leg: 3 });
    expect(await intentOf(runId)).toEqual({ status: "done", dead: false });
    expect(await callOf(runId)).toBe("pending");
    await finishesTheStop(runId, queued, 3);
  });
});

describe.skipIf(!HAS_DB)("a stop for held calls behind a review that is waived", () => {
  // Only the worker's first dispatch passes a waived review; every other road keeps the question for a person.
  const dispatched = async (runId: string, became: string[]) => {
    seam.__cinatraArtifactReviewGateSeam = { decideDeclaredReview: async () => ({ review: false, waived: true, reason: "waived" }),
      emit: async () => ({ ok: true }), emitFamily: async () => ({ ok: true }), readGate: async () => null, listGates: async () => [] };
    // The worker read the run before its leg began.
    const attemptId = (await rowOf(runId)).attempt as string;
    await execution.handleFirstDispatchTaskState({ runId, run: { ...(await store.readAgentRunById(runId))!, status: "queued", executionLeg: 2 }, fromStatus: "running", authority: AUTHORITY, leg: 3, attemptGeneration: 0, attemptId, reviewWaiver: { executionAttemptId: attemptId },
      onStopForHeldCalls: (outcome) => { became.push(outcome); },
      task: { id: `task-${runId}`, contextId: `ctx-${runId}`, status: { state: "input-required" }, history: [{ role: "agent", parts: [{ kind: "text", text: "Ready." }] }] } });
  };
  it("the stop is recorded for the leg of the dispatch that passed the review, that dispatch learns it, and no end of its leg is recorded", async () => {
    const runId = await seed("running");
    answers(runId);
    const became: string[] = [];
    await dispatched(runId, became);
    expect(wire.sendTask).toHaveBeenCalledTimes(1);
    expect(became).toEqual(["recorded"]);
    expect(await rowOf(runId)).toMatchObject({ status: "pending_approval", task: `stop-${runId}`, leg: 3 });
    expect(await stopsOf(runId)).toEqual([{ leg: 3, task: `stop-${runId}`, status: "parked" }]);
    expect(await callOf(runId)).toBe("pending");
    expect((await one(`SELECT execution_leg_ended_at AS at FROM ${T("agent_runs")} WHERE id = $1`, [runId])).at).toBeNull();
  });
  it("a stop that can be neither recorded nor ended now is left to a later try, which finishes it", async () => {
    const runId = await seed("running");
    answers(runId);
    const became: string[] = [];
    const { queued } = await whileNoMoveIsWritten(() => expect(dispatched(runId, became)).rejects.toMatchObject({ name: "ProducedReviewHoldUnpersistedError", delivered: true }));
    expect([became, (await rowOf(runId)).status]).toEqual([["owed"], "running"]);
    await finishesTheStop(runId, queued, 3);
  });
});
