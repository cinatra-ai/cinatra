/**
 * cinatra#3745 — A RESUMED LEG KEEPS ITS RUN-SOURCE BINDING, ON A REAL DATABASE.
 *
 * A run's step-tool policy is bound to the execution attempt that dispatched it
 * (`bindRunStepToolPolicy`, at the first dispatch). The source checks
 * (`verifyRunExecutedSource`, `isRunExecutedSourceCurrent`) admit a callback only
 * while the run is `running` under that bound attempt; the model bridge and the
 * passthrough road refuse a run's source-bound callback that the check does not
 * admit. This file
 * drives the three resume roads through their REAL status transitions (no mocked
 * "running") and reads the source checks at the moment the resumed leg calls back
 * (inside `sendTask`):
 *
 *   (a) the artifact-review resume delivery (pending_approval -> running, same attempt),
 *   (b) the MCP `agent_run_resume` primitive (pending_approval -> running, same attempt),
 *   (c) the stopped-orchestrator resume (stopped -> queued -> running -> pending_approval).
 *       It carries the binding to a fresh attempt and waits for the person's answer.
 *
 * And, per road, that a stale or foreign attempt is still refused. The routes'
 * own use of the check is pinned in their unit tests; this file reads the check
 * directly, the way the routes do.
 *
 * Requires Redis for the run log.
 * DB-gated: self-skips unless a real SUPABASE_DB_URL is provided. Run with:
 *   CINATRA_TEST_DB_URL=postgres://user:pass@localhost:5432/db \
 *     pnpm --filter @cinatra-ai/agents test:integration resume-legs-run-source-3745
 */
import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach, vi } from "vitest";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { Redis } from "ioredis";
import * as log from "../../../a2a/src/event-log";
import { Client } from "pg";

import { isPlaceholderDbUrl } from "@/lib/test-support/placeholder-db-url";

const TEST_SCHEMA = "cinatra_test_resume_run_source_3745";
const DB_URL = process.env.SUPABASE_DB_URL ?? "";
const HAS_DB = DB_URL !== "" && !isPlaceholderDbUrl(DB_URL);
const q = (s: string) => s.replaceAll('"', '""');
const ORG = "org-3745-resume";
const USER = "user-3745-resume";
const AUTHORITY = { orgId: ORG, can: () => true };
const STEP = "call_llm_bridge";
const RAW_SOURCE = readFileSync(join(__dirname, "fixtures", "synthetic-gemini-agent.json"), "utf-8");

type Callback = {
  admitted: boolean;
  code?: string;
  cause?: string;
  current?: boolean;
  status: string | null;
  runAttempt: string | null;
  boundAttempt: string | null;
};

const h = vi.hoisted(() => ({
  runId: "",
  contextId: "",
  taskId: "",
  callbacks: [] as unknown[],
  handled: [] as Array<{ fromStatus: string }>,
  sends: 0,
  events: [] as Array<Record<string, unknown>>,
  publish: vi.fn(async (_id: string, _event: unknown) => {}),
  runPatch: null as null | Record<string, unknown>,
}));

vi.mock("@cinatra-ai/a2a", async () => ({
  keepRunStream: (await import("../../../a2a/src/event-log")).keepRunStream,
  createInProcessA2AClient: vi.fn(),
  resolveWayflowGateNodeClaim: async () => null,
  readRecentRunEventsReverse: async () => h.events.slice().reverse().map(event => ({ event: { channel: "ag-ui", ...event } })),
  createExternalA2AClient: vi.fn(async () => ({
    sendTask: vi.fn(async () => {
      h.sends++;
      h.callbacks.push(await callback());
      return { id: `task-next-${randomUUID()}`, contextId: h.contextId, status: { state: "completed" } };
    }),
  })),
  resolveRunIdByWayflowTaskId: vi.fn(async () => null),
  resolveLatestWayflowGateTaskId: vi.fn(async () => h.taskId),
  expireRunStream: vi.fn((await import("../../../a2a/src/event-log")).expireRunStream),
}));
vi.mock("../execution", () => ({
  handleWayflowTaskState: vi.fn(async (input: { fromStatus: string }) => {
    h.handled.push({ fromStatus: input.fromStatus });
  }),
  handleResumedLegTaskState: vi.fn(async (input: { fromStatus: string }) => {
    h.handled.push({ fromStatus: input.fromStatus });
  }),
}));
vi.mock("../wayflow-run-token-carrier", () => ({
  mintResumeRunTokenMetadata: vi.fn(async () => ({ cinatra_run_token: "token" })),
}));
vi.mock("../wayflow-url", async (orig) => ({
  ...(await orig<typeof import("../wayflow-url")>()),
  WAYFLOW_UNDICI_TIMEOUT_MS: 60_000,
  WAYFLOW_A2A_TIMEOUT_MS: 86_400_000,
  resolveWayflowUrl: vi.fn(() => "http://wayflow.test"),
  createWayflowFetch: vi.fn(() => globalThis.fetch),
}));
vi.mock("../agent-run-serde", async (orig) => ({
  ...(await orig<typeof import("../agent-run-serde")>()),
  assertAgentRunScopeAuthorized: vi.fn(async () => undefined),
  assertAgentRunDispatchAuthorized: vi.fn(async () => undefined),
}));
vi.mock("../store", async (orig) => {
  const actual = await orig<typeof import("../store")>();
  return {
    ...actual,
    // The real row read, without the session-derived visibility filter. `runPatch`
    // models a caller snapshot taken before another writer moved the row (T11).
    readAgentRunById: async (id: string) => {
      const run = await actual.readAgentRunById(id);
      const patch = h.runPatch;
      h.runPatch = null;
      return run && patch ? { ...run, ...patch } : run;
    },
    readAgentTemplateById: vi.fn(async () => ({
      id: "tpl-3745",
      name: "Resume template",
      packageName: "@example/resume-test-agent",
      sourceType: "internal",
      status: "published",
      type: "leaf",
      agentAuthPolicy: null,
    })),
    readRunCoOwners: vi.fn(async () => []),
    writeHitlPrompt: vi.fn(async () => undefined),
  };
});
vi.mock("@/lib/org-write/agent-run-authority-mint", () => ({
  mintAgentRunExecutionAuthority: () => ({ orgId: ORG, can: () => true }),
}));
vi.mock("@/lib/org-write/authority", async (orig) => ({
  ...(await orig<typeof import("@/lib/org-write/authority")>()),
  sessionAuthorityFromResolvedRole: () => ({ orgId: ORG, can: () => true }),
}));
vi.mock("@/lib/auth-session", () => ({
  getAuthSession: vi.fn(async () => ({
    user: { id: USER, role: "user" },
    session: { id: "s", userId: USER, activeOrganizationId: ORG },
  })),
  requireAuthSession: vi.fn(),
  isPlatformAdmin: vi.fn(() => false),
  resolveOrgRoleForUser: vi.fn(async () => "owner"),
}));
// The real module, with only the access decision replaced.
vi.mock("../auth-policy", async (orig) => ({
  ...(await orig<typeof import("../auth-policy")>()),
  enforceRunAccess: vi.fn(async () => undefined),
}));
vi.mock("../run-log-expiry", async (orig) => {
  const actual = await orig<typeof import("../run-log-expiry")>();
  return { ...actual, settleRunLogExpiry: vi.fn(actual.settleRunLogExpiry) };
});
vi.mock("next/cache", () => ({ revalidatePath: vi.fn(), revalidateTag: vi.fn() }));
vi.mock("@/lib/background-jobs", () => ({
  enqueueBackgroundJob: vi.fn(), BACKGROUND_JOB_NAMES: {}, cancelBackgroundJob: vi.fn(),
}));
vi.mock("@cinatra-ai/agent-ui-protocol/server", async () => ({
  ...await import("../../../agent-ui-protocol/src/ag-ui-subscriber"),
  publishAgUiEvent: h.publish,
}));

const redis = new Redis(process.env.REDIS_URL ?? "redis://localhost:6379", { lazyConnect: true });
const stream = () => `cinatra:a2a:events:${h.runId}`;

let serde: typeof import("../agent-run-serde");
let transitions: typeof import("../run-transition");
let dbMod: typeof import("../db");

async function pool(text: string, values: unknown[] = []) {
  return dbMod.agentBuilderPool.query(text, values);
}

async function admin<T>(fn: (c: Client) => Promise<T>): Promise<T> {
  const c = new Client({ connectionString: DB_URL });
  await c.connect();
  try {
    return await fn(c);
  } finally {
    await c.end().catch(() => {});
  }
}

function attestation() {
  const policy = serde.createRunStepToolPolicy({ contextId: h.contextId, rawSource: RAW_SOURCE });
  return {
    policy,
    attestation: {
      contextId: h.contextId,
      stepId: STEP,
      sourceSha256: policy.sourceSha256,
      executedSourceSha256: policy.executedSourceSha256,
      declarationSourceSha256: policy.declarationSourceSha256,
    },
  };
}

async function rows() {
  const r = await pool(
    `SELECT r.status, r.execution_attempt_id AS run_attempt, b.execution_attempt_id AS bound_attempt
       FROM "${q(TEST_SCHEMA)}"."agent_runs" r
       LEFT JOIN "${q(TEST_SCHEMA)}"."agent_run_outward_action_policies" b ON b.run_id = r.id
      WHERE r.id = $1`,
    [h.runId],
  );
  const row = r.rows[0] as { status: string; run_attempt: string | null; bound_attempt: string | null } | undefined;
  return { status: row?.status ?? null, runAttempt: row?.run_attempt ?? null, boundAttempt: row?.bound_attempt ?? null };
}

/** THE RESUMED LEG CALLS BACK: the llm-bridge's own gate (a refusal there is the
 *  route's 403 `run_source_mismatch`), then the declared-tool currency check, and
 *  the three fields the reviewed-action run fence reads. The leg signs the attempt
 *  its own message named: the run's attempt when it was sent (`signedAttempt`,
 *  default the run's attempt now). */
async function callback(signedAttempt?: string | null): Promise<Callback> {
  const state = await rows();
  try {
    const proof = await serde.verifyRunExecutedSource(h.runId, ORG,
      { ...attestation().attestation, executionAttemptId: signedAttempt ?? state.runAttempt ?? "" });
    const current = await serde.isRunExecutedSourceCurrent(h.runId, ORG, proof);
    return { admitted: true, current, ...state };
  } catch (err) {
    return { admitted: false, code: "run_source_mismatch", cause: (err as { code?: string }).code, ...state };
  }
}

async function storeQuestion(decision = false, values: Record<string, unknown> = {}) {
  const { writeDurableHitlGateArtifact } = await import("../store");
  await writeDurableHitlGateArtifact({
    runId: h.runId, reviewTaskId: `wayflow-${h.taskId}`, xRenderer: "question",
    inputSchema: { type: "object", properties: decision
      ? { verdict: { type: "string", "x-required": true, oneOf: [{ const: "keep", title: "Keep" }, { const: "skip", title: "Skip" }] } }
      : { note: { type: "string" } } }, values,
  });
}

/** A run that dispatched for real: running under attempt A, its graph bound to A
 *  by the real first-dispatch bind, then moved to `toStatus` by the real CAS. */
async function seedDispatchedRun(toStatus: "running" | "pending_approval" | "stopped" | "failed", minSelected?: number) {
  h.runId = `run-${randomUUID()}`;
  h.contextId = `ctx-${randomUUID()}`;
  h.taskId = `task-${randomUUID()}`;
  const attemptA = randomUUID();
  await pool(
    `INSERT INTO "${q(TEST_SCHEMA)}"."agent_runs"
       (id, template_id, org_id, status, input_params, run_by, execution_attempt_id, a2a_context_id, a2a_task_id)
     VALUES ($1, 'tpl-3745', $2, 'running', '{}', $3, $4, $5, $6)`,
    [h.runId, ORG, USER, attemptA, h.contextId, h.taskId],
  );
  await serde.bindRunStepToolPolicy({ orgId: ORG, runId: h.runId, executionAttemptId: attemptA,
    policy: attestation().policy, authority: AUTHORITY as never,
    pauseSteps: minSelected === undefined ? undefined : { approvalPolicy: { steps: [{
      stepNumber: 2, choiceGateNode: "pick-quills", choice: {
        rowsFrom: "quills", selection: "one", minSelected, question: "Which quills?",
        submitLabel: "Continue", emptyText: "No quills.", errorText: "Cannot read quills.",
      },
    }] } },
  });
  if (toStatus === "stopped") {
    await storeQuestion();
    await saveConversation();
    await transitions.transitionRunStatus(h.runId, "running", "pending_approval", { pauseTaskId: h.taskId }, AUTHORITY as never);
    await transitions.transitionRunStatus(h.runId, "pending_approval", "stopped", undefined, AUTHORITY as never);
  } else if (toStatus !== "running") {
    await transitions.transitionRunStatus(h.runId, "running", toStatus, undefined, AUTHORITY as never);
  }
  return attemptA;
}

/** A binding held by an attempt the run never carried: a stale or foreign one. */
async function rebindToForeignAttempt() {
  const foreign = randomUUID();
  await pool(
    `UPDATE "${q(TEST_SCHEMA)}"."agent_run_outward_action_policies" SET execution_attempt_id = $2 WHERE run_id = $1`,
    [h.runId, foreign],
  );
  return foreign;
}

/** A resolved gate and its intent, leased to this worker: the delivery reads its
 *  claim columns and writes under that lease (cinatra#3745). */
async function approveIntent() {
  const gateId = `gate-${randomUUID()}`;
  const reviewTaskId = `wayflow-${h.taskId}`;
  const responseText = JSON.stringify({ approved: true });
  await pool(
    `INSERT INTO "${q(TEST_SCHEMA)}"."artifact_review_gates"
       (id, run_id, org_id, review_task_id, status, pinned_targets, disposition, fingerprint, resolved_at)
     VALUES ($1, $2, $3, $4, 'resolved', '[{"artifactId":"post","representationRevisionId":"r1"}]'::jsonb, 'approve', $5, now())`,
    [gateId, h.runId, ORG, reviewTaskId, `fp-${gateId}`],
  );
  await pool(
    `INSERT INTO "${q(TEST_SCHEMA)}"."artifact_review_resume_outbox"
       (gate_id, run_id, review_task_id, kind, response_text, status, attempts, lease_token, lease_expires_at)
     VALUES ($1, $2, $3, 'approve', $4, 'delivering', 1, 'lease-3745', now() + interval '5 minutes')`,
    [gateId, h.runId, reviewTaskId, responseText],
  );
  return {
    gateId,
    runId: h.runId,
    reviewTaskId,
    kind: "approve" as const,
    responseText,
    status: "delivering" as const,
    attempts: 1,
    leaseToken: "lease-3745",
    leaseExpiresAt: new Date(Date.now() + 300_000),
    runClaimedAt: null,
    resumeTaskResult: null,
  };
}

async function resumeByMcp() {
  const { createAgentBuilderPrimitiveHandlers } = await import("../mcp/handlers");
  return (await createAgentBuilderPrimitiveHandlers().agent_run_resume({
    primitiveName: "agent_run_resume",
    input: { runId: h.runId, userResponse: JSON.stringify({ approved: true }) },
    actor: { actorType: "user", source: "mcp", userId: USER },
    mode: "deterministic",
  })) as Record<string, unknown>;
}

beforeAll(async () => {
  if (!HAS_DB) return;
  process.env.SUPABASE_SCHEMA = TEST_SCHEMA;
  await admin(async (c) => {
    await c.query(`DROP SCHEMA IF EXISTS "${q(TEST_SCHEMA)}" CASCADE`);
    await c.query(`CREATE SCHEMA "${q(TEST_SCHEMA)}"`);
    const { buildCreateStoreSchemaQueries } = await import("@/lib/drizzle-store");
    const { replayStoreSchema } = await import("@/lib/test-support/store-schema-replay");
    // The loop this replaced also replayed the heads named here, so they stay.
    await replayStoreSchema(c, buildCreateStoreSchemaQueries(TEST_SCHEMA), {
      additionalHeads: ["DO $$ "],
    });
    await c.query(
      `INSERT INTO public."organization" (id, name, slug, "createdAt")
       VALUES ($1, $1, $1, now()) ON CONFLICT (id) DO NOTHING`,
      [ORG],
    );
  });
  (globalThis as { __cinatraPostgresSchemaInitialized?: boolean }).__cinatraPostgresSchemaInitialized = true;
  serde = await import("../agent-run-serde");
  transitions = await import("../run-transition");
  dbMod = await import("../db");
}, 120_000);

afterAll(async () => {
  if (!HAS_DB) return;
  redis.disconnect();
  await log.__disconnectSharedEventLogPublisher();
  await admin((c) => c.query(`DROP SCHEMA IF EXISTS "${q(TEST_SCHEMA)}" CASCADE`));
  await dbMod?.agentBuilderPool?.end?.().catch(() => {});
});

async function recordEvent(_id: string, event: unknown) {
  h.events.push(event as Record<string, unknown>);
}

beforeEach(() => {
  h.events = [];
  h.publish.mockReset().mockImplementation(recordEvent);
  h.callbacks = [];
  h.handled = [];
  h.sends = 0;
  h.runPatch = null;
});

const race = { ok: false, error: "race condition — run status changed" };
const failed = { ok: false, error: "resume failed" };

async function reopen() {
  const { resumeStoppedOrchestratorAction } = await import("../orchestrator-actions");
  return resumeStoppedOrchestratorAction(h.runId);
}

async function saveConversation(taskId = h.taskId, contextId = h.contextId) {
  const result = await pool(
    `INSERT INTO "${q(TEST_SCHEMA)}".agent_run_waiting_conversations
       (run_id, org_id, context_id, task_id, flow_sha256, ciphertext, iv)
     VALUES ($1, $2, $3, $4, $5, $6, $7) RETURNING *`,
    [h.runId, ORG, contextId, taskId, "a".repeat(64), randomUUID(), randomUUID()],
  );
  expect(result.rows).toHaveLength(1);
  return result.rows[0];
}

async function savedConversation() {
  const result = await pool(`SELECT * FROM "${q(TEST_SCHEMA)}".agent_run_waiting_conversations WHERE run_id = $1`, [h.runId]);
  return result.rows[0];
}

async function expectSaved(status: string, attempt: string, saved: unknown) {
  expect(await rows()).toEqual({ status, runAttempt: attempt, boundAttempt: attempt });
  const result = await pool(
    `SELECT w.* FROM "${q(TEST_SCHEMA)}".agent_run_waiting_conversations w
     JOIN "${q(TEST_SCHEMA)}".agent_runs r ON r.id = w.run_id AND r.a2a_task_id = w.task_id
     WHERE r.id = $1`, [h.runId],
  );
  expect(result.rows).toEqual([saved]);
}

describe.skipIf(!HAS_DB)("reopening a stopped question", () => {
  const schema = `"${q(TEST_SCHEMA)}"`;
  // Every reader of the log passes over the old end only when a start follows it.
  const start = { type: "RUN_STARTED" };
  const question = () => ({ type: "INTERRUPT", reviewTaskId: `wayflow-${h.taskId}`, xRenderer: "question" });

  async function stop() {
    const { cancelOrchestratorAction } = await import("../orchestrator-actions");
    return cancelOrchestratorAction(h.runId);
  }

  async function storeReview() {
    const reviewTaskId = `wayflow-${h.taskId}#2`;
    await pool(`INSERT INTO ${schema}.artifact_review_gates (id, run_id, org_id, review_task_id, pinned_targets)
      VALUES ($1, $2, $3, $4, '[{"artifactId":"post","representationRevisionId":"r1"}]'::jsonb)`,
      [randomUUID(), h.runId, ORG, reviewTaskId]);
    return reviewTaskId;
  }

  async function prepare(kind: string) {
    const min = kind === "optional choice" ? 0 : kind === "required choice" ? 1 : undefined;
    const running = kind === "gate before parking" || kind === "working";
    await seedDispatchedRun(running ? "running" : "pending_approval", min);
    if (kind === "flow review" || kind === "finished output review") {
      await storeReview();
    } else if (kind !== "working") {
      await storeQuestion(kind === "decision", { stepNumber: 2 });
    }
    if (kind === "open question") {
      vi.stubEnv("CINATRA_ENCRYPTION_KEY", "1".repeat(64));
      const { keepWaitingConversation } = await import("../waiting-conversation-store");
      expect(await keepWaitingConversation({
        runId: h.runId, contextId: h.contextId, taskId: h.taskId, flowSha256: "a".repeat(64), conversation: "first",
      })).toBe(true);
    } else if (kind !== "working") {
      await saveConversation(kind === "earlier task" ? randomUUID() : h.taskId,
        kind === "other context" ? randomUUID() : h.contextId);
    }
    if (kind === "finished output review") {
      await pool(`UPDATE ${schema}.agent_runs SET produced_review_park = '{}' WHERE id = $1`, [h.runId]);
    }
    if (kind === "answered question") {
      await pool(`INSERT INTO ${schema}.agent_run_hitl_prompts (id, run_id, agent_id, step_key, message)
        VALUES ($1, $2, 'tpl-3745', $3, 'Keep')`, [randomUUID(), h.runId, h.taskId]);
    }

    if (kind === "publish decision") {
      await pool(`INSERT INTO ${schema}.agent_run_publish_decisions
        (id, org_id, run_id, node_id, gate_task_id, surfaced_values, expires_at)
        VALUES ($1, $2, $3, 'publish', $4, '{}', now() + interval '1 day')`,
        [randomUUID(), ORG, h.runId, h.taskId]);
    }
    await log.xaddRunEvent(h.runId, { type: "RUN_STARTED" });
    h.publish.mockImplementation(async (id, event) => {
      await log.xaddRunEvent(id, event as Record<string, unknown>);
      await recordEvent(id, event);
    });
  }

  async function expectExpiry(seconds: number) {
    await vi.waitFor(async () => {
      const ttl = await redis.ttl(stream());
      if (seconds === -1) expect(ttl).toBe(-1);
      else {
        expect(ttl).toBeGreaterThan(seconds - 30);
        expect(ttl).toBeLessThanOrEqual(seconds);
      }
    });
  }

  async function answerAndParkAgain() {
    expect(await resumeByMcp()).not.toHaveProperty("error");
    expect((await rows()).status).toBe("running");
    const { takeWaitingConversation, keepWaitingConversation } = await import("../waiting-conversation-store");
    const key = { runId: h.runId, contextId: h.contextId, flowSha256: "a".repeat(64) };
    expect(await takeWaitingConversation(key)).toEqual({ outcome: "found", conversation: "first" });
    h.taskId = randomUUID();
    await storeQuestion();
    expect(await keepWaitingConversation({ ...key, taskId: h.taskId, conversation: "next" })).toBe(true);
    const saved = await savedConversation();
    expect(saved.task_id).toBe(h.taskId);
    await transitions.transitionRunStatus(h.runId, "running", "pending_approval",
      { pauseTaskId: h.taskId }, AUTHORITY as never);
    await log.xaddRunEvent(h.runId, question());
    return saved;
  }

  const archive = () => pool('UPDATE public."organization" SET "archivedAt" = now() WHERE id = $1', [ORG]);
  const stopChild = (id: string) => pool(`UPDATE ${schema}.agent_runs SET status = 'stopped' WHERE id = $1`, [id]);

  it.each([
    // State, event after Stop, kept, can resume, action error
    ["open question", "Resume", true, true, null],
    ["flow review", "Resume", true, true, null],
    ["optional choice", "Resume", true, false, "choice"],
    ["required choice", "Resume", true, false, "choice"],
    ["decision", "Resume", true, false, "decision"],
    ["publish decision", "Resume", true, false, "publish_decision_required"],
    ["gate before parking", "Resume", false, false, "no-context"],
    ["finished output review", "Resume", false, false, "no-context"],
    ["answered question", "Resume", false, false, "no-context"],
    ["working", "Resume", false, false, "no-context"],
    ["earlier task", "Resume", false, false, "no-context"],
    ["other context", "Resume", false, false, "no-context"],
    ["expired", "Resume", true, false, "no-context"],
    ["stopped child", "Resume", true, false, "no-context"],
    ["archived organization", "Resume", true, false, "Forbidden"],
    ["open question", "two Resumes", true, true, null],
    ["open question", "Stop after Resume", true, true, null],
    ["open question", "answer and next question", true, true, null],
    ["open question", "archive before write", true, true, "Forbidden"],
    ["open question", "child Stop before write", true, true, "no-context"],
    ["open question", "publication fails", true, true, null],
  ] as const)("%s — Stop, check, %s", async (kind, event, kept, allowed, error) => {
    const { canResumeStoppedOrchestratorAction: canResume } = await import("../orchestrator-actions");
    const expiry = kept ? 30 * 86400 : 3600;
    vi.stubEnv("BETTER_AUTH_SECRET", randomUUID());
    try {
      await prepare(kind);
      expect(await stop()).toEqual({ ok: true });
      const stopped = await rows();
      expect(stopped.status).toBe("stopped");
      await expectExpiry(expiry);
      if (kind === "expired") {
        await pool(`UPDATE ${schema}.agent_run_waiting_conversations SET created_at = now() - interval '31 days'
          WHERE run_id = $1`, [h.runId]);
      }
      if (kind === "archived organization") await archive();
      if (kind === "stopped child") await stopChild(await seedChild());
      const saved = await savedConversation();
      expect(Boolean(saved)).toBe(kept);
      expect(await canResume(h.runId)).toBe(allowed);
      h.publish.mockClear();
      h.events = [];
      if (event === "archive before write" || event === "child Stop before write") {
        const child = event === "child Stop before write" ? await seedChild() : null;
        vi.mocked(serde.assertAgentRunDispatchAuthorized)
          .mockResolvedValueOnce(undefined)
          .mockImplementationOnce(async () => {
            if (child) await stopChild(child);
            else await archive();
          });
      }
      if (event === "publication fails") h.publish.mockRejectedValueOnce(new Error("offline"));
      if (event === "two Resumes") await concurrentResumes();
      else {
        const { CHOICE_STOP_RESUME_REFUSAL, DECISION_STOP_RESUME_REFUSAL } = await import("../hitl-gate-submit");
        const reason = error === "choice" ? CHOICE_STOP_RESUME_REFUSAL
          : error === "decision" ? DECISION_STOP_RESUME_REFUSAL : error;
        expect(await reopen()).toEqual(reason ? { ok: false, error: reason } : { ok: true });
      }
      expect(await savedConversation()).toEqual(saved);
      expect(h.publish).toHaveBeenCalledTimes(error ? 0 : event === "publication fails" ? 1 : 2);
      if (error) {
        expect(await rows()).toEqual(stopped);
        await expectExpiry(expiry);
        expect(await canResume(h.runId)).toBe(false);
        return;
      }
      const attempt = (await rows()).runAttempt!;
      await expectSaved("pending_approval", attempt, saved);
      if (event !== "answer and next question") await expectExpiry(-1);
      expect(await canResume(h.runId)).toBe(false);
      if (event === "Stop after Resume") {
        expect(await stop()).toEqual({ ok: true });
        await expectSaved("stopped", attempt, saved);
        await expectExpiry(expiry);
        expect(await canResume(h.runId)).toBe(true);
        expect(await reopen()).toEqual({ ok: true });
      }
      if (event === "answer and next question") {
        const next = await answerAndParkAgain();
        await expectSaved("pending_approval", attempt, next);
        await expectExpiry(-1);
      }
    } finally {
      vi.unstubAllEnvs();
      if (kind === "archived organization" || event === "archive before write") {
        await pool('UPDATE public."organization" SET "archivedAt" = NULL WHERE id = $1', [ORG]);
      }
      await redis.del(stream());
    }
  }, 15_000);

  async function seedChild() {
    const id = randomUUID();
    await pool(`INSERT INTO ${schema}.agent_runs (id, template_id, org_id, status, input_params, run_by, parent_run_id)
      VALUES ($1, 'tpl-3745', $2, 'running', '{}', $3, $4)`, [id, ORG, USER, h.runId]);
    return id;
  }

  it("blocks a child stop until Resume commits", async () => {
    await seedDispatchedRun("stopped");
    const child = await seedChild();
    await pool(`CREATE FUNCTION ${schema}.pause_park() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN PERFORM pg_advisory_xact_lock(3745, 7462); RETURN NEW; END; $$;
      CREATE TRIGGER pause_park BEFORE UPDATE ON ${schema}.agent_runs FOR EACH ROW
      WHEN (NEW.status = 'pending_approval') EXECUTE FUNCTION ${schema}.pause_park()`);
    try {
      await admin(async holder => {
        await holder.query("SELECT pg_advisory_lock(3745, 7462)");
        const resumed = reopen();
        let stopping: ReturnType<typeof pool> | undefined;
        try {
          const parked = await vi.waitFor(async () => {
            const waiting = await holder.query(`SELECT pid FROM pg_stat_activity
              WHERE pg_backend_pid() = ANY(pg_blocking_pids(pid)) AND query ILIKE 'update %agent_runs%'`);
            expect(waiting.rows).toHaveLength(1);
            return waiting.rows[0].pid;
          }, { timeout: 3000 });
          const update = `UPDATE ${schema}.agent_runs SET status = 'stopped' WHERE id = $1`;
          stopping = pool(update, [child]);
          await vi.waitFor(async () => {
            const blocked = await holder.query(`SELECT pid FROM pg_stat_activity
              WHERE $1::int = ANY(pg_blocking_pids(pid)) AND query = $2`, [parked, update]);
            expect(blocked.rows).toHaveLength(1);
          }, { timeout: 3000 });
        } finally {
          await holder.query("SELECT pg_advisory_unlock(3745, 7462)");
          expect(await resumed).toEqual({ ok: true });
          if (stopping) expect((await stopping).rowCount).toBe(1);
        }
      });
    } finally {
      await pool(`DROP TRIGGER pause_park ON ${schema}.agent_runs; DROP FUNCTION ${schema}.pause_park()`);
    }
    expect((await rows()).status).toBe("pending_approval");
    expect(h.events).toMatchObject([start, question()]);
  }, 10_000);

  it("preserves the ended leg through Stop, Resume, Stop and starts one leg for the answer", async () => {
    const { runExecutionIsOver } = await import("../run-status");
    const { claimPause } = await import("../run-pause-claim");
    await seedDispatchedRun("pending_approval");
    await storeQuestion();
    await saveConversation();
    await pool(`UPDATE ${schema}.agent_runs SET execution_leg = 4, execution_leg_ended_at = now()
      WHERE id = $1`, [h.runId]);
    async function readLeg() {
      const result = await pool(`SELECT status, execution_attempt_id AS "executionAttemptId",
        execution_leg AS "executionLeg", execution_leg_ended_at AS "executionLegEndedAt",
        pause_generation AS generation FROM ${schema}.agent_runs WHERE id = $1`, [h.runId]);
      return result.rows[0];
    }
    expect(await stop()).toEqual({ ok: true });
    const before = await readLeg();
    const ended = { executionLeg: 4, executionLegEndedAt: before.executionLegEndedAt };
    expect(ended.executionLegEndedAt).not.toBeNull();
    expect(await reopen()).toEqual({ ok: true });
    expect(await readLeg()).toMatchObject({ status: "pending_approval", ...ended });
    expect(await stop()).toEqual({ ok: true });
    const stopped = await readLeg();
    expect(stopped).toMatchObject({ status: "stopped", ...ended });
    expect(runExecutionIsOver({ ...stopped, parkedOnItsOwnWork: false })).toBe(true);

    expect(await reopen()).toEqual({ ok: true });
    const generation = Number((await readLeg()).generation);
    const claim = await claimPause({ runId: h.runId, orgId: ORG, generation }, AUTHORITY as never);
    if (claim.kind !== "claimed") throw new Error(claim.reason);
    await transitions.transitionRunStatus(h.runId, "pending_approval", "running",
      { pauseFence: { token: claim.token, generation } }, AUTHORITY as never);
    expect(await readLeg()).toMatchObject({ status: "running", executionLeg: 5, executionLegEndedAt: null });
  });

  it("publishes the Continue record exactly once after commit", async () => {
    const prior = await seedDispatchedRun("stopped");
    const saved = await savedConversation();
    const { readDurableHitlGateForContinue } = await import("../agent-run-hitl-prompts");
    const gate = await readDurableHitlGateForContinue(h.runId, question().reviewTaskId);
    let atPublish: Awaited<ReturnType<typeof rows>> | undefined;
    h.publish.mockImplementationOnce(async (id, event) => {
      atPublish = await rows(); // another connection sees only committed changes
      await recordEvent(id, event);
    });
    expect(await reopen()).toEqual({ ok: true });
    const after = await rows();
    expect(atPublish).toEqual(after);
    expect(after.runAttempt).toBeTruthy();
    expect(after.runAttempt).not.toBe(prior);
    await expectSaved("pending_approval", after.runAttempt!, saved);
    expect(h.publish).toHaveBeenCalledTimes(2);
    expect(h.events).toMatchObject([start, { ...question(), schema: gate!.inputSchema, values: gate!.values }]);
  });

  it("publishes the pending review sibling that Continue reads", async () => {
    await seedDispatchedRun("stopped");
    await pool(`DELETE FROM ${schema}.agent_run_hitl_gates WHERE run_id = $1`, [h.runId]);
    const reviewTaskId = await storeReview();
    const { readReviewGate } = await import("../artifact-review-gate-store");
    const review = await readReviewGate(h.runId, reviewTaskId);
    expect(review?.status).toBe("pending");
    vi.stubEnv("BETTER_AUTH_SECRET", randomUUID());
    try {
      expect(await reopen()).toEqual({ ok: true });
      expect(h.events).toMatchObject([start, { type: "INTERRUPT", reviewTaskId, values: {
        reviewTaskId, reviewSurfaceUrl: `/agents/example/resume-test-agent/${h.runId}?step=${encodeURIComponent(`review:${reviewTaskId}`)}`,
      } }]);
      expect(await readReviewGate(h.runId, reviewTaskId)).toEqual(review);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  async function stoppedAtReview() {
    const attempt = await seedDispatchedRun("stopped");
    await pool(`DELETE FROM ${schema}.agent_run_hitl_gates WHERE run_id = $1`, [h.runId]);
    vi.stubEnv("BETTER_AUTH_SECRET", randomUUID());
    return attempt;
  }

  async function deliver(intent: { gateId: string }) {
    const { deliverArtifactReviewResumeIntent } = await import("../artifact-review-resume-delivery");
    return deliverArtifactReviewResumeIntent(intent as never);
  }

  async function readIntent(gateId: string) {
    const result = await pool(`SELECT status, attempts, lease_token FROM ${schema}.artifact_review_resume_outbox WHERE gate_id = $1`, [gateId]);
    return result.rows[0];
  }

  /** The sweep's own claim, then the delivery: the answer reaches the flow once. */
  async function expectDeliveredOnce(gateId: string) {
    const { claimPendingResumeIntents } = await import("../artifact-review-gate-store");
    expect(h.sends).toBe(0);
    const claimed = (await claimPendingResumeIntents()).filter(intent => intent.runId === h.runId);
    expect(claimed.map(intent => intent.gateId)).toEqual([gateId]);
    expect(await deliver(claimed[0])).toBe("delivered");
    expect((await claimPendingResumeIntents()).filter(intent => intent.runId === h.runId)).toEqual([]);
    expect(h.sends).toBe(1);
  }

  it.each(["closed by the delivery", "not read by the delivery yet", "held by a delivery that finishes late"])(
    "Resume hands over a review decided during the stop: %s", async state => {
      await stoppedAtReview();
      try {
        const intent = await approveIntent();
        if (state === "closed by the delivery") {
          expect(await deliver(intent)).toBe("already-advanced");
          expect((await readIntent(intent.gateId)).status).toBe("done");
        } else if (state === "not read by the delivery yet") {
          await pool(`UPDATE ${schema}.artifact_review_resume_outbox SET status = 'pending', attempts = 0,
            lease_token = NULL, lease_expires_at = NULL WHERE gate_id = $1`, [intent.gateId]);
        }
        const { canResumeStoppedOrchestratorAction } = await import("../orchestrator-actions");
        expect(await canResumeStoppedOrchestratorAction(h.runId)).toBe(true);
        expect(await reopen()).toEqual({ ok: true });
        expect((await rows()).status).toBe("pending_approval");
        expect(h.events).toMatchObject([start, { type: "INTERRUPT", reviewTaskId: intent.reviewTaskId }]);
        expect(await readIntent(intent.gateId)).toEqual({ status: "pending", attempts: 0, lease_token: null });
        if (state === "held by a delivery that finishes late") {
          expect(await deliver(intent)).toBe("lease-lost");
        }
        await expectDeliveredOnce(intent.gateId);
      } finally {
        vi.unstubAllEnvs();
      }
    });

  it("Resume takes a decision made between its check and its write", async () => {
    await stoppedAtReview();
    const open = await storeReview();
    let gateId = "";
    vi.mocked(serde.assertAgentRunDispatchAuthorized)
      .mockResolvedValueOnce(undefined)
      .mockImplementationOnce(async () => {
        await pool(`DELETE FROM ${schema}.artifact_review_gates WHERE run_id = $1 AND review_task_id = $2`, [h.runId, open]);
        const intent = await approveIntent();
        gateId = intent.gateId;
        expect(await deliver(intent)).toBe("already-advanced");
      });
    try {
      expect(await reopen()).toEqual({ ok: true });
      await expectDeliveredOnce(gateId);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("a delivery that read the stop waits for Resume and does not close the decision", async () => {
    await stoppedAtReview();
    await storeReview();
    await pool(`CREATE FUNCTION ${schema}.pause_park() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN PERFORM pg_advisory_xact_lock(3745, 7462); RETURN NEW; END; $$;
      CREATE TRIGGER pause_park BEFORE UPDATE ON ${schema}.agent_runs FOR EACH ROW
      WHEN (NEW.status = 'pending_approval') EXECUTE FUNCTION ${schema}.pause_park()`);
    let gateId = "";
    let delivered: ReturnType<typeof deliver> | undefined;
    try {
      await admin(async holder => {
        await holder.query("SELECT pg_advisory_lock(3745, 7462)");
        const resumed = reopen();
        try {
          const parked = await vi.waitFor(async () => {
            const waiting = await holder.query(`SELECT pid FROM pg_stat_activity
              WHERE pg_backend_pid() = ANY(pg_blocking_pids(pid)) AND query ILIKE 'update %agent_runs%'`);
            expect(waiting.rows).toHaveLength(1);
            return waiting.rows[0].pid;
          }, { timeout: 3000 });
          // Resume has read the open review; the last open leg is decided now.
          await pool(`DELETE FROM ${schema}.artifact_review_gates WHERE run_id = $1`, [h.runId]);
          const intent = await approveIntent();
          gateId = intent.gateId;
          delivered = deliver(intent);
          await vi.waitFor(async () => {
            const behind = await holder.query(
              "SELECT pid FROM pg_stat_activity WHERE $1::int = ANY(pg_blocking_pids(pid))", [parked]);
            expect(behind.rows).toHaveLength(1);
          }, { timeout: 3000 });
        } finally {
          await holder.query("SELECT pg_advisory_unlock(3745, 7462)");
          expect(await resumed).toEqual({ ok: true });
        }
      });
      expect(await delivered).toBe("delivered");
      expect(h.sends).toBe(1);
      expect((await readIntent(gateId)).status).toBe("done");
    } finally {
      await pool(`DROP TRIGGER pause_park ON ${schema}.agent_runs; DROP FUNCTION ${schema}.pause_park()`);
      vi.unstubAllEnvs();
    }
  }, 10_000);

  it("a decision the flow already took is not handed over again", async () => {
    const attempt = await stoppedAtReview();
    try {
      const intent = await approveIntent();
      await pool(`UPDATE ${schema}.artifact_review_resume_outbox SET status = 'done', resume_task_result = '{}' WHERE gate_id = $1`,
        [intent.gateId]);
      expect(await reopen()).toEqual({ ok: false, error: "no-context" });
      expect(await rows()).toMatchObject({ status: "stopped", runAttempt: attempt });
      expect((await readIntent(intent.gateId)).status).toBe("done");
    } finally {
      vi.unstubAllEnvs();
    }
  });

  // State of the change request, can Resume, is the new version's decision handed over
  it.each([
    ["the artifact is being made again", true, false],
    ["its new version is decided", true, true],
    ["the change request ended the pause", false, false],
    ["the change request ended the pause, another review is open", false, false],
  ] as const)("a review sent back for changes: %s", async (state, allowed, handedOver) => {
    await stoppedAtReview();
    try {
      const reviewTaskId = await storeReview();
      const changed = (await pool(`UPDATE ${schema}.artifact_review_gates
        SET status = 'resolved', disposition = 'changes_requested', fingerprint = 'fp-changes', resolved_at = now()
        WHERE run_id = $1 RETURNING id`, [h.runId])).rows[0].id as string;
      let successor: string | null = null;
      if (handedOver) {
        successor = (await approveIntent()).gateId;
        await pool(`UPDATE ${schema}.artifact_review_gates SET review_task_id = $2 WHERE id = $1`, [successor, `lifecycle-review:${successor}`]);
        await pool(`UPDATE ${schema}.artifact_review_resume_outbox SET status = 'done' WHERE gate_id = $1`, [successor]);
      }
      await pool(`INSERT INTO ${schema}.lifecycle_repair
        (id, lineage_id, gate_id, org_id, producer_run_id, base_artifact_id, base_representation_revision_id, expected_base_revision_id,
         findings, continuation_mode, attempt, route, status, successor_gate_id, idempotency_key, paused_run_generation)
        VALUES ($1, $2, $2, $3, $4, 'post', 'r1', 'r1', '[]', 'checkpointed', 1, 'producer_repair', $5, $6, $7, $8)`,
        [randomUUID(), changed, ORG, h.runId, successor ? "repaired" : "requested", successor, randomUUID(),
          state.startsWith("the change request ended the pause") ? 1 : null]);
      if (state.endsWith("another review is open")) {
        await pool(`INSERT INTO ${schema}.artifact_review_gates (id, run_id, org_id, review_task_id, pinned_targets)
          VALUES ($1, $2, $3, $4, '[{"artifactId":"other","representationRevisionId":"r1"}]'::jsonb)`,
          [randomUUID(), h.runId, ORG, `wayflow-${h.taskId}`]);
      }
      expect(await reopen()).toEqual(allowed ? { ok: true } : { ok: false, error: "no-context" });
      expect((await rows()).status).toBe(allowed ? "pending_approval" : "stopped");
      if (allowed) expect(h.events).toMatchObject([start, { type: "INTERRUPT", reviewTaskId }]);
      if (successor) expect((await readIntent(successor)).status).toBe("pending");
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it.each([false, true])("no gate row means no-context even with an event-only question (%s)", async logged => {
    const prior = await seedDispatchedRun("stopped");
    const saved = await savedConversation();
    await pool(`DELETE FROM ${schema}.agent_run_hitl_gates WHERE run_id = $1`, [h.runId]);
    if (logged) {
      h.events.push({ channel: "ag-ui", ...question(), schema: {}, values: {} });
      const { readLatestAgUiInterrupt } = await import("@cinatra-ai/agent-ui-protocol/server");
      expect(await readLatestAgUiInterrupt(h.runId)).toMatchObject({ reviewTaskId: question().reviewTaskId });
    }
    const { canResumeStoppedOrchestratorAction } = await import("../orchestrator-actions");
    expect(await canResumeStoppedOrchestratorAction(h.runId)).toBe(false);
    expect(await reopen()).toEqual({ ok: false, error: "no-context" });
    await expectSaved("stopped", prior, saved);
    expect(h.publish).not.toHaveBeenCalled();
  });

  it.each(["queued", "running", "pending_approval", "commit"])("rolls back a failure at %s", async stage => {
    const prior = await seedDispatchedRun("stopped");
    const saved = await savedConversation();
    const deferred = stage === "commit";
    await pool(`CREATE FUNCTION ${schema}.reject_edge() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN RAISE EXCEPTION 'edge failed'; END; $$;
      CREATE ${deferred ? "CONSTRAINT" : ""} TRIGGER reject_edge AFTER UPDATE ON ${schema}.agent_runs
      ${deferred ? "DEFERRABLE INITIALLY DEFERRED" : ""} FOR EACH ROW
      WHEN (NEW.status = '${deferred ? "pending_approval" : stage}') EXECUTE FUNCTION ${schema}.reject_edge()`);
    try {
      expect(await reopen()).toEqual(failed);
      await expectSaved("stopped", prior, saved);
      expect(h.publish).not.toHaveBeenCalled();
    } finally {
      await pool(`DROP TRIGGER reject_edge ON ${schema}.agent_runs; DROP FUNCTION ${schema}.reject_edge()`);
    }
  });

  it("loses a stale task claim without touching the current task", async () => {
    const prior = await seedDispatchedRun("stopped");
    const saved = await savedConversation();
    const current = h.taskId;
    h.taskId = randomUUID();
    await storeQuestion();
    h.runPatch = { a2aTaskId: h.taskId };
    h.taskId = current;
    expect(await reopen()).toEqual({ ok: false, error: "no-context" });
    await expectSaved("stopped", prior, saved);
    expect(h.publish).not.toHaveBeenCalled();
  });

  async function concurrentResumes() {
    await pool(`CREATE FUNCTION ${schema}.pause_park() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN PERFORM pg_advisory_xact_lock(3745, 7462); RETURN NEW; END; $$;
      CREATE TRIGGER pause_park BEFORE UPDATE ON ${schema}.agent_runs FOR EACH ROW
      WHEN (NEW.status = 'pending_approval') EXECUTE FUNCTION ${schema}.pause_park()`);
    try {
      await admin(async holder => {
        await holder.query("SELECT pg_advisory_lock(3745, 7462)");
        const first = reopen();
        let second: ReturnType<typeof reopen> | undefined;
        try {
          let parked = 0;
          await vi.waitFor(async () => {
            const waiting = await holder.query(`SELECT pid FROM pg_stat_activity
              WHERE pg_backend_pid() = ANY(pg_blocking_pids(pid)) AND query ILIKE 'update %agent_runs%'`);
            expect(waiting.rows).toHaveLength(1);
            parked = waiting.rows[0].pid;
          }, { timeout: 3000 });
          // The second Resume reads "stopped" while the first is uncommitted,
          // and then waits for the first one's own backend.
          second = reopen();
          await vi.waitFor(async () => {
            const behind = await holder.query(
              "SELECT pid FROM pg_stat_activity WHERE $1::int = ANY(pg_blocking_pids(pid))", [parked]);
            expect(behind.rows).toHaveLength(1);
          }, { timeout: 3000 });
        } finally {
          await holder.query("SELECT pg_advisory_unlock(3745, 7462)");
        }
        expect(await first).toEqual({ ok: true });
        expect(await second).toEqual(race);
      });
    } finally {
      await pool(`DROP TRIGGER pause_park ON ${schema}.agent_runs; DROP FUNCTION ${schema}.pause_park()`);
    }
    expect(h.events).toMatchObject([start, question()]);
  }

  it("a hung publication leaves the wait committed and the lock free", async () => {
    await seedDispatchedRun("stopped");
    const saved = await savedConversation();
    h.publish.mockImplementationOnce(async () => {
      await new Promise<void>(() => {});
    });
    expect(await reopen()).toEqual({ ok: true });
    expect(h.publish).toHaveBeenCalledTimes(1);
    await expectSaved("pending_approval", (await rows()).runAttempt!, saved);
    await admin(c => c.query(`SELECT id FROM ${schema}.agent_runs WHERE id = $1 FOR UPDATE NOWAIT`, [h.runId]));
  }, 12_000);

  it("Stop during the park sees stopped and changes nothing", async () => {
    const prior = await seedDispatchedRun("stopped");
    const saved = await savedConversation();
    await pool(`CREATE FUNCTION ${schema}.pause_park() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN PERFORM pg_advisory_xact_lock(3745, 7462); RETURN NEW; END; $$;
      CREATE TRIGGER pause_park BEFORE UPDATE ON ${schema}.agent_runs FOR EACH ROW
      WHEN (NEW.status = 'pending_approval') EXECUTE FUNCTION ${schema}.pause_park()`);
    try {
      await admin(async holder => {
        await holder.query("SELECT pg_advisory_lock(3745, 7462)");
        const resumed = reopen();
        try {
          await vi.waitFor(async () => {
            const waiting = await holder.query(`SELECT pid FROM pg_stat_activity
              WHERE pg_backend_pid() = ANY(pg_blocking_pids(pid)) AND query ILIKE 'update %agent_runs%'`);
            expect(waiting.rows).toHaveLength(1);
          }, { timeout: 3000 });
          expect(await stop()).toEqual({ ok: true });
          await expectSaved("stopped", prior, saved);
          expect(h.publish).not.toHaveBeenCalled();
        } finally {
          await holder.query("SELECT pg_advisory_unlock(3745, 7462)");
          expect(await resumed).toEqual({ ok: true });
        }
        await expectSaved("pending_approval", (await rows()).runAttempt!, saved);
        expect(h.events).toMatchObject([start, question()]);
      });
    } finally {
      await pool(`DROP TRIGGER pause_park ON ${schema}.agent_runs; DROP FUNCTION ${schema}.pause_park()`);
    }
  }, 10_000);

  it("a log whose Stop sets the expiry after the Resume keeps no expiry", async () => {
    await prepare("question");
    const { expireRunStream } = await import("@cinatra-ai/a2a");
    let set: (() => void) | undefined;
    vi.mocked(expireRunStream).mockImplementationOnce(async (id, seconds) => {
      await new Promise<void>(go => (set = go));
      await log.expireRunStream(id, seconds);
      expect(await redis.ttl(stream())).toBeGreaterThan(0);
      set = undefined;
    });
    try {
      expect(await stop()).toEqual({ ok: true });
      expect(await reopen()).toEqual({ ok: true });
      set!();
      await vi.waitFor(() => expect(set).toBeUndefined());
      await expectExpiry(-1);
    } finally {
      await redis.del(stream());
    }
  });

  describe("who is told of a review that waits again", () => {
    const coOwner = `${USER}-co-owner`;
    const told = async () => (await pool(
      `SELECT user_id FROM ${schema}.notifications WHERE dedupe_key = $1 ORDER BY user_id`, [`run-awaiting-human:${h.runId}`],
    )).rows.map(row => row.user_id);

    beforeEach(async () => {
      for (const id of [USER, coOwner]) {
        await pool(`INSERT INTO public."user" (id, name, email, "emailVerified", "createdAt", "updatedAt")
          VALUES ($1, $1, $2, true, now(), now()) ON CONFLICT DO NOTHING`, [id, `${id}@example.test`]);
        await pool(`INSERT INTO public."member" (id, "organizationId", "userId", role, "createdAt")
          VALUES ($1, $2, $3, 'member', now()) ON CONFLICT DO NOTHING`, [`m-${id}`, ORG, id]);
      }
      vi.stubEnv("BETTER_AUTH_SECRET", randomUUID());
      const { runWaitNotifier } = await import("@/lib/agent-run-wait-notifications");
      (await import("../run-wait-notifier")).setRunWaitNotifier(runWaitNotifier);
      await prepare("flow review");
      await pool(`INSERT INTO ${schema}.extension_co_owners (resource_kind, resource_id, user_id, granted_by)
        VALUES ('agent_run', $1, $2, $3)`, [h.runId, coOwner, USER]);
      await (await import("../store")).addRunCoOwner(h.runId, coOwner, USER);
      expect(await stop()).toEqual({ ok: true });
      expect(h.events).toMatchObject([{ type: "RUN_FINISHED", status: "stopped" }]);
      expect(await told()).toEqual([]);
    });
    afterEach(async () => {
      (await import("../run-wait-notifier")).setRunWaitNotifier(null);
      vi.unstubAllEnvs();
      await redis.del(stream());
      await pool(`DELETE FROM public."member" WHERE "organizationId" = $1`, [ORG]);
      await pool(`DELETE FROM public."user" WHERE id = ANY($1)`, [[USER, coOwner]]);
    });

    it("the starter and the co-owner are told after the Resume", async () => {
      expect(await reopen()).toEqual({ ok: true });
      expect(await told()).toEqual([USER, coOwner]);
    });

    it("a Resume that is rolled back tells nobody and writes nothing to the log", async () => {
      await pool(`CREATE FUNCTION ${schema}.refuse_park() RETURNS trigger LANGUAGE plpgsql AS $$
        BEGIN RAISE EXCEPTION 'refused'; END; $$;
        CREATE TRIGGER refuse_park BEFORE UPDATE ON ${schema}.agent_runs FOR EACH ROW
        WHEN (NEW.status = 'pending_approval') EXECUTE FUNCTION ${schema}.refuse_park()`);
      try {
        expect(await reopen()).toMatchObject({ ok: false });
      } finally {
        await pool(`DROP TRIGGER refuse_park ON ${schema}.agent_runs; DROP FUNCTION ${schema}.refuse_park()`);
      }
      expect((await rows()).status).toBe("stopped");
      expect(h.events).toMatchObject([{ type: "RUN_FINISHED", status: "stopped" }]);
      expect(await told()).toEqual([]);
    });
  });

  // What happens to the reopened run before its question is announced, what the log gets
  it.each([
    ["nothing", null, null, [start, { type: "INTERRUPT" }]],
    ["the delivery takes it on with a decision", "running", null, [start]],
    // A start written now would hide the next question, which can be in the log by then.
    ["an answer takes it on to its next question", "pending_approval", "task-next", []],
    ["a person stops it again", "stopped", null, []],
  ] as const)("announces the reopened run as it is then: %s", async (_what, status, task, announced) => {
    await seedDispatchedRun("stopped");
    // The reopened run is committed by then, and the announcement takes its connection next.
    const { settleRunLogExpiry } = await import("../run-log-expiry");
    vi.mocked(settleRunLogExpiry).mockImplementationOnce(() => {
      const connections = (globalThis as unknown as { __cinatraAgentBuilderPool: { connect(): Promise<unknown> } }).__cinatraAgentBuilderPool;
      const connect = connections.connect.bind(connections);
      vi.spyOn(connections, "connect").mockImplementationOnce(async () => {
        if (status) await admin(c => c.query(`UPDATE ${schema}.agent_runs SET status = $2, a2a_task_id = coalesce($3, a2a_task_id) WHERE id = $1`, [h.runId, status, task]));
        return connect();
      });
    });
    expect(await reopen()).toEqual({ ok: true });
    expect(h.events).toHaveLength(announced.length);
    expect(h.events).toMatchObject(announced);
  });

  it("Stop waits on the publishing backend and emits its stopped frame last", async () => {
    await seedDispatchedRun("stopped");
    const saved = await savedConversation();
    let stopping: ReturnType<typeof stop> | undefined;
    let blockedPid: number | undefined;
    h.publish.mockImplementationOnce(async (id, event) => {
      const holder = await pool(`SELECT a.pid FROM pg_stat_activity a JOIN pg_locks l USING (pid)
        WHERE l.relation = $1::regclass AND l.mode = 'RowShareLock' AND l.granted
          AND a.state = 'idle in transaction' AND a.query ILIKE '%agent_runs%for update%'`,
        [`${schema}.agent_runs`]);
      expect(holder.rows).toHaveLength(1);
      const pid = holder.rows[0].pid;
      stopping = stop();
      await vi.waitFor(async () => {
        const waiting = await pool(`SELECT pid FROM pg_stat_activity WHERE datname = current_database()
          AND $1::int = ANY(pg_blocking_pids(pid)) AND query ILIKE 'update %agent_runs%set %'`, [pid]);
        expect(waiting.rows).toHaveLength(1);
        blockedPid = waiting.rows[0].pid;
      }, { timeout: 3000 });
      await recordEvent(id, event);
    });
    expect(await reopen()).toEqual({ ok: true });
    expect(await stopping).toEqual({ ok: true });
    expect(blockedPid).toBeDefined();
    expect(h.events).toMatchObject([start, question(), { type: "RUN_FINISHED", status: "stopped" }]);
    await expectSaved("stopped", (await rows()).runAttempt!, saved);
  }, 10_000);
});

describe.skipIf(!HAS_DB)("(a) the artifact-review resume delivery", () => {
  it("resumes the run under its bound attempt, so the approved callback is admitted", async () => {
    const attemptA = await seedDispatchedRun("pending_approval");
    const { deliverArtifactReviewResumeIntent } = await import("../artifact-review-resume-delivery");
    expect(await deliverArtifactReviewResumeIntent((await approveIntent()) as never)).toBe("delivered");
    expect(h.callbacks).toEqual([{ admitted: true, current: true, status: "running", runAttempt: attemptA, boundAttempt: attemptA }]);
    expect(h.handled).toEqual([{ fromStatus: "running" }]);
  });

  it("still refuses the callback when the binding belongs to a stale or foreign attempt", async () => {
    await seedDispatchedRun("pending_approval");
    const foreign = await rebindToForeignAttempt();
    const { deliverArtifactReviewResumeIntent } = await import("../artifact-review-resume-delivery");
    await deliverArtifactReviewResumeIntent((await approveIntent()) as never);
    expect(h.callbacks).toHaveLength(1);
    expect(h.callbacks[0]).toMatchObject({ admitted: false, code: "run_source_mismatch",
      cause: "step_tool_run_source_inactive", boundAttempt: foreign });
  });
});

describe.skipIf(!HAS_DB)("(b) the MCP agent_run_resume primitive", () => {
  it("resumes the run under its bound attempt, so the approved callback is admitted", async () => {
    const attemptA = await seedDispatchedRun("pending_approval");
    const result = await resumeByMcp();
    expect(result).not.toHaveProperty("error");
    expect(h.callbacks).toEqual([{ admitted: true, current: true, status: "running", runAttempt: attemptA, boundAttempt: attemptA }]);
    expect(h.handled).toEqual([{ fromStatus: "running" }]);
  });

  it("still refuses the callback when the binding belongs to a stale or foreign attempt", async () => {
    await seedDispatchedRun("pending_approval");
    const foreign = await rebindToForeignAttempt();
    await resumeByMcp();
    expect(h.callbacks).toHaveLength(1);
    expect(h.callbacks[0]).toMatchObject({ admitted: false, code: "run_source_mismatch",
      cause: "step_tool_run_source_inactive", boundAttempt: foreign });
  });
});

describe.skipIf(!HAS_DB)("(c) the stopped-orchestrator resume", () => {
  it("claims a fresh attempt and carries the bound graph to it before the dispatch, so the approved callback is admitted", async () => {
    const attemptA = await seedDispatchedRun("stopped");
    const { resumeStoppedOrchestratorAction } = await import("../orchestrator-actions");
    expect(await resumeStoppedOrchestratorAction(h.runId)).toEqual({ ok: true });
    expect(h.sends).toBe(0);
    expect((await rows()).status).toBe("pending_approval");
    const { readDurableHitlGateForContinue } = await import("../agent-run-hitl-prompts");
    expect(await readDurableHitlGateForContinue(h.runId, `wayflow-${h.taskId}`)).toMatchObject({
      runId: h.runId, reviewTaskId: `wayflow-${h.taskId}`, xRenderer: "question",
    });
    await resumeByMcp();
    expect(h.callbacks).toHaveLength(1);
    const cb = h.callbacks[0] as Callback;
    expect(cb).toMatchObject({ admitted: true, current: true, status: "running" });
    expect(cb.runAttempt).not.toBe(attemptA);
    expect(cb.boundAttempt).toBe(cb.runAttempt);
    expect(await rows()).toEqual({ status: "running", runAttempt: cb.runAttempt, boundAttempt: cb.runAttempt });
  });

  it("a proof minted under the old attempt is no longer current after the resume", async () => {
    const attemptA = await seedDispatchedRun("stopped");
    const oldProof = { ...attestation().attestation, executionAttemptId: attemptA };
    const { resumeStoppedOrchestratorAction } = await import("../orchestrator-actions");
    await resumeStoppedOrchestratorAction(h.runId);
    expect(await serde.isRunExecutedSourceCurrent(h.runId, ORG, oldProof)).toBe(false);
  });

  // cinatra#3745 pre-1 finding 1: a task of the old attempt still running after the stop
  // signs its old attempt; after the resume moved the run and its binding to a fresh
  // attempt, that callback is refused, though the binding and the digests match.
  it("refuses a callback that the task of the old attempt signs after the resume", async () => {
    const attemptA = await seedDispatchedRun("stopped");
    const { resumeStoppedOrchestratorAction } = await import("../orchestrator-actions");
    expect(await resumeStoppedOrchestratorAction(h.runId)).toEqual({ ok: true });
    const state = await rows();
    expect(state.runAttempt).not.toBe(attemptA);
    expect(state.boundAttempt).toBe(state.runAttempt);
    await resumeByMcp();
    expect(await callback(attemptA)).toMatchObject({ admitted: false, code: "run_source_mismatch",
      cause: "step_tool_run_source_inactive" });
    expect(await callback()).toMatchObject({ admitted: true, current: true });
  });

  // cinatra#3745: the policy a run's tool call is checked against is read in the
  // same statement that proves its proof current, so an old attempt never reads it.
  it("the current policy read refuses a proof minted under the old attempt and returns the bound policy to the current one", async () => {
    const attemptA = await seedDispatchedRun("stopped");
    const { policy, attestation: pair } = attestation();
    const { resumeStoppedOrchestratorAction } = await import("../orchestrator-actions");
    await resumeStoppedOrchestratorAction(h.runId);
    await resumeByMcp();
    const { runAttempt } = await rows();
    expect(runAttempt).not.toBe(attemptA);
    await expect(serde.readCurrentRunStepToolPolicy(h.runId, ORG, { ...pair, executionAttemptId: attemptA }))
      .rejects.toMatchObject({ code: "step_tool_run_source_inactive" });
    expect(await serde.readCurrentRunStepToolPolicy(h.runId, ORG, { ...pair, executionAttemptId: runAttempt! }))
      .toEqual(policy);
  });

  it("never admits a callback under a binding held by a foreign attempt", async () => {
    await seedDispatchedRun("stopped");
    const foreign = await rebindToForeignAttempt();
    const { resumeStoppedOrchestratorAction } = await import("../orchestrator-actions");
    await resumeStoppedOrchestratorAction(h.runId);
    for (const cb of h.callbacks) expect(cb).toMatchObject({ admitted: false, code: "run_source_mismatch" });
    expect(await callback()).toMatchObject({ admitted: false, code: "run_source_mismatch", boundAttempt: foreign });
  });
});

describe.skipIf(!HAS_DB)("the claim's other exits", () => {
  it("(c) a foreign binding leaves the run stopped and sends nothing", async () => {
    await seedDispatchedRun("stopped");
    const foreign = await rebindToForeignAttempt();
    const { canResumeStoppedOrchestratorAction, resumeStoppedOrchestratorAction } = await import("../orchestrator-actions");
    expect(await canResumeStoppedOrchestratorAction(h.runId)).toBe(false);
    expect(await resumeStoppedOrchestratorAction(h.runId)).toEqual({ ok: false, error: "resume failed" });
    expect(h.sends).toBe(0);
    expect(await rows()).toMatchObject({ status: "stopped", boundAttempt: foreign });
  });

  it("(c) a run that was never bound stays unbound: the resume is not a first bind", async () => {
    h.runId = `run-${randomUUID()}`;
    h.contextId = `ctx-${randomUUID()}`;
    h.taskId = randomUUID();
    await pool(
      `INSERT INTO "${q(TEST_SCHEMA)}"."agent_runs"
         (id, template_id, org_id, status, input_params, run_by, execution_attempt_id, a2a_context_id, a2a_task_id)
       VALUES ($1, 'tpl-3745', $2, 'stopped', '{}', $3, $4, $5, $6)`,
      [h.runId, ORG, USER, randomUUID(), h.contextId, h.taskId],
    );
    await storeQuestion();
    await saveConversation();
    const { resumeStoppedOrchestratorAction } = await import("../orchestrator-actions");
    expect(await resumeStoppedOrchestratorAction(h.runId)).toEqual({ ok: true });
    expect(h.sends).toBe(0);
    await resumeByMcp();
    expect(h.callbacks).toMatchObject([{ admitted: false, code: "run_source_mismatch", boundAttempt: null }]);
  });
});

describe.skipIf(!HAS_DB)("a failed run retried under a fresh attempt (reset, then run again)", () => {
  /** A dispatched run that failed, was reset (`failed -> pending_input`) and run again (`-> queued`), now
   *  claimed `queued -> running` by the canonical dispatch under a fresh attempt B, before its select and bind. */
  async function retried() {
    const attemptA = await seedDispatchedRun("failed");
    // The reset names the reset generation it read (cinatra#4150), as resetAgentRun does.
    const read = await pool(`SELECT reset_generation FROM "${q(TEST_SCHEMA)}"."agent_runs" WHERE id = $1`, [h.runId]);
    const resetGeneration = (read.rows[0] as { reset_generation: number }).reset_generation;
    await transitions.transitionRunStatus(h.runId, "failed", "pending_input", { resetGeneration }, AUTHORITY as never);
    await transitions.transitionRunStatus(h.runId, "pending_input", "queued", undefined, AUTHORITY as never);
    const attemptB = randomUUID();
    await transitions.transitionRunStatus(h.runId, "queued", "running", { dispatch: { attemptId: attemptB } }, AUTHORITY as never);
    return { attemptA, attemptB };
  }
  const otherGraph = () => {
    const graph = JSON.parse(RAW_SOURCE) as { $referenced_components: Record<string, Record<string, unknown>> };
    graph.$referenced_components[STEP]!.metadata = { cinatra: { tools: ["objects_get"] } };
    return JSON.stringify(graph);
  };

  it("the identical graph moves to the new attempt, so the retry dispatches and its callback is admitted", async () => {
    const { attemptA, attemptB } = await retried();
    expect(await rows()).toEqual({ status: "running", runAttempt: attemptB, boundAttempt: attemptA });
    await serde.bindRunStepToolPolicy({ orgId: ORG, runId: h.runId, executionAttemptId: attemptB,
      policy: attestation().policy, authority: AUTHORITY as never });
    expect(await rows()).toEqual({ status: "running", runAttempt: attemptB, boundAttempt: attemptB });
    expect(await callback()).toMatchObject({ admitted: true, current: true });
  });

  it("another graph is refused, and the binding stays on the attempt that dispatched it", async () => {
    const { attemptA, attemptB } = await retried();
    const other = serde.createRunStepToolPolicy({ contextId: h.contextId, rawSource: otherGraph() });
    await expect(serde.bindRunStepToolPolicy({ orgId: ORG, runId: h.runId, executionAttemptId: attemptB,
      policy: other, authority: AUTHORITY as never })).rejects.toThrow("step_tool_dispatch_rebind_refused");
    expect(await rows()).toEqual({ status: "running", runAttempt: attemptB, boundAttempt: attemptA });
    expect(await callback()).toMatchObject({ admitted: false, code: "run_source_mismatch" });
  });
});

describe.skipIf(!HAS_DB)("the dispatch transaction carries the bound graph, or refuses and commits nothing", () => {
  /** A dispatched run, stopped and re-queued for resume: the next `queued -> running` carries. */
  async function queuedForResume() {
    const attemptA = await seedDispatchedRun("stopped");
    await transitions.transitionRunStatus(h.runId, "stopped", "queued", undefined, AUTHORITY as never);
    return attemptA;
  }
  const dispatch = (attemptId: string) =>
    transitions.transitionRunStatus(h.runId, "queued", "running",
      { dispatch: { attemptId, carryBoundStepToolPolicy: true } }, AUTHORITY as never);

  it("carries the binding from the locked prior attempt to the dispatching one, once", async () => {
    await queuedForResume();
    const attemptB = randomUUID();
    await dispatch(attemptB);
    expect(await rows()).toEqual({ status: "running", runAttempt: attemptB, boundAttempt: attemptB });
    await expect(dispatch(randomUUID())).rejects.toMatchObject({ code: "stale_from_status" });
    expect((await rows()).boundAttempt).toBe(attemptB);
  });

  it("refuses a foreign or other-org binding, and commits neither the CAS nor the move", async () => {
    await queuedForResume();
    const foreign = await rebindToForeignAttempt();
    await expect(dispatch(randomUUID())).rejects.toThrow("step_tool_dispatch_rebind_refused");
    expect(await rows()).toMatchObject({ status: "queued", boundAttempt: foreign });
    const attemptA = await queuedForResume();
    await pool(`UPDATE "${q(TEST_SCHEMA)}"."agent_run_outward_action_policies" SET org_id = 'org-other' WHERE run_id = $1`, [h.runId]);
    await expect(dispatch(randomUUID())).rejects.toThrow("step_tool_dispatch_rebind_refused");
    expect(await rows()).toEqual({ status: "queued", runAttempt: attemptA, boundAttempt: attemptA });
  });

  it("refuses an equal, empty or missing prior attempt, and leaves the binding where it was", async () => {
    const attemptA = await queuedForResume();
    await expect(dispatch(attemptA)).rejects.toThrow("step_tool_dispatch_rebind_refused");
    await expect(dispatch("")).rejects.toThrow("step_tool_dispatch_binding_mismatch");
    expect(await rows()).toEqual({ status: "queued", runAttempt: attemptA, boundAttempt: attemptA });
    await pool(`UPDATE "${q(TEST_SCHEMA)}"."agent_runs" SET execution_attempt_id = NULL WHERE id = $1`, [h.runId]);
    await expect(dispatch(randomUUID())).rejects.toThrow("step_tool_dispatch_rebind_refused");
    expect(await rows()).toEqual({ status: "queued", runAttempt: null, boundAttempt: attemptA });
  });

  it("refuses a binding whose graph names another context", async () => {
    const attemptA = await queuedForResume();
    await pool(`UPDATE "${q(TEST_SCHEMA)}"."agent_runs" SET a2a_context_id = $2 WHERE id = $1`, [h.runId, `ctx-${randomUUID()}`]);
    await expect(dispatch(randomUUID())).rejects.toThrow("step_tool_dispatch_rebind_refused");
    expect(await rows()).toMatchObject({ status: "queued", boundAttempt: attemptA });
  });

  it("leaves an unbound run unbound", async () => {
    await queuedForResume();
    await pool(`DELETE FROM "${q(TEST_SCHEMA)}"."agent_run_outward_action_policies" WHERE run_id = $1`, [h.runId]);
    const attemptB = randomUUID();
    await dispatch(attemptB);
    expect(await rows()).toEqual({ status: "running", runAttempt: attemptB, boundAttempt: null });
  });
});

/** Barrier: a backend is blocked on a row lock of the binding table (never a sleep alone).
 * `c` is the lock holder, inside its open transaction. Postgres reads the activity of all sessions once per
 * transaction, at the first access, and shows that same snapshot until the transaction ends, so every poll first
 * discards the snapshot; without that the barrier only ever sees the sessions as they were at its first poll. */
async function waitForBindingLockWaiter(c: Client) {
  for (let i = 0; i < 200; i++) {
    await c.query("SELECT pg_stat_clear_snapshot()");
    const r = await c.query(
      `SELECT count(*)::int AS n FROM pg_stat_activity
        WHERE wait_event_type = 'Lock' AND pid <> pg_backend_pid()
          AND query ILIKE '%agent_run_outward_action_policies%'`,
    );
    if ((r.rows[0] as { n: number }).n > 0) return;
    await new Promise((res) => setTimeout(res, 50));
  }
  throw new Error("barrier: no backend ever waited on the binding lock");
}

describe.skipIf(!HAS_DB)("a resumed dispatch moves its step-tool binding in the same transaction", () => {
  it("T10 (c) the dispatch claim and the binding move commit together", async () => {
    const attemptA = await seedDispatchedRun("stopped");
    const holder = new Client({ connectionString: DB_URL });
    await holder.connect();
    try {
      await holder.query("BEGIN");
      await holder.query(
        `SELECT 1 FROM "${q(TEST_SCHEMA)}"."agent_run_outward_action_policies" WHERE run_id = $1 FOR UPDATE`, [h.runId]);
      const { resumeStoppedOrchestratorAction } = await import("../orchestrator-actions");
      const resumed = resumeStoppedOrchestratorAction(h.runId);
      await waitForBindingLockWaiter(holder);
      const seen = await admin(async (c) => (await c.query(
        `SELECT r.status, b.execution_attempt_id AS bound
           FROM "${q(TEST_SCHEMA)}"."agent_runs" r
           JOIN "${q(TEST_SCHEMA)}"."agent_run_outward_action_policies" b ON b.run_id = r.id
          WHERE r.id = $1`, [h.runId])).rows[0] as { status: string; bound: string });
      // Never `running` while the binding still names the prior attempt.
      expect({ status: seen.status, boundToPrior: seen.bound === attemptA }).not.toEqual({ status: "running", boundToPrior: true });
      await holder.query("COMMIT");
      expect(await resumed).toEqual({ ok: true });
      const after = await rows();
      expect(after.status).toBe("pending_approval");
      expect(after.runAttempt).not.toBe(attemptA);
      expect(after.boundAttempt).toBe(after.runAttempt);
    } finally {
      await holder.query("ROLLBACK").catch(() => {});
      await holder.end().catch(() => {});
    }
  });

  it("T11 (c) a stale attempt cannot claim the locked row", async () => {
    const attemptB = await seedDispatchedRun("stopped");
    const saved = await savedConversation();
    const { canResumeStoppedOrchestratorAction } = await import("../orchestrator-actions");
    const stale = { executionAttemptId: randomUUID() };
    h.runPatch = stale;
    expect(await canResumeStoppedOrchestratorAction(h.runId)).toBe(false);
    h.runPatch = stale;
    expect(await reopen()).toEqual(race);
    await expectSaved("stopped", attemptB, saved);
    expect(h.publish).not.toHaveBeenCalled();
  });
});
