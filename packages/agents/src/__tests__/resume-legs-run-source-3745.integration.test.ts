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
 *   (c) the stopped-orchestrator resume (stopped -> queued -> running, fresh attempt):
 *       its resume must carry the binding to that attempt in the same transaction
 *       as its `queued -> running` claim, or refuse.
 *
 * And, per road, that a stale or foreign attempt is still refused. The routes'
 * own use of the check is pinned in their unit tests; this file reads the check
 * directly, the way the routes do.
 *
 * DB-gated: self-skips unless a real SUPABASE_DB_URL is provided. Run with:
 *   CINATRA_TEST_DB_URL=postgres://user:pass@localhost:5432/db \
 *     pnpm --filter @cinatra-ai/agents test:integration resume-legs-run-source-3745
 */
import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from "vitest";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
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
  onSend: null as null | (() => Promise<unknown>),
  sendError: null as null | Error,
  sends: 0,
  // The attempt each sent message named (cinatra#3745), null when it named none.
  sentAttempts: [] as Array<unknown>,
  // Runs once inside the next carrier call, before the carrier builds its metadata.
  onMint: null as null | (() => Promise<void>),
  beforeEdge: null as null | ((from: string, to: string) => Promise<void>),
  events: [] as Array<Record<string, unknown>>,
  append: vi.fn(async (_id: string, _event: unknown) => "1-0"),
  publish: vi.fn(async () => 1),
  parkedAttempt: null as string | null,
  beforePark: null as null | (() => Promise<void>),
  // The real carrier (real token store and run read) instead of the fixed token.
  realMint: false,
  staleRead: null as unknown,
  mintError: null as null | Error,
  createError: null as null | Error,
  runPatch: null as null | Record<string, unknown>,
}));

vi.mock("@cinatra-ai/a2a", () => ({
  createInProcessA2AClient: vi.fn(),
  xaddRunEvent: h.append,
  readRecentRunEventsReverse: async () => h.events.slice().reverse().map(event => ({ event })),
  createExternalA2AClient: vi.fn(async () => {
    if (h.createError) throw h.createError;
    return {
      sendTask: vi.fn(async (params?: { message?: { metadata?: Record<string, unknown> } }) => {
        h.sends++;
        h.sentAttempts.push(params?.message?.metadata?.["__cinatra_execution_attempt__"] ?? null);
        if (h.onSend) h.callbacks.push(await h.onSend());
        if (h.sendError) throw h.sendError;
        return { id: `task-next-${randomUUID()}`, contextId: h.contextId, status: { state: "completed" } };
      }),
    };
  }),
  resolveRunIdByWayflowTaskId: vi.fn(async () => null),
  resolveLatestWayflowGateTaskId: vi.fn(async () => h.taskId),
  // The terminal edge's best-effort stream expiry (a stop is terminal).
  expireRunStream: vi.fn(async () => undefined),
}));
vi.mock("../execution", () => ({
  handleWayflowTaskState: vi.fn(async (input: { fromStatus: string }) => {
    h.handled.push({ fromStatus: input.fromStatus });
  }),
  handleResumedLegTaskState: vi.fn(async (input: { fromStatus: string }) => {
    h.handled.push({ fromStatus: input.fromStatus });
  }),
}));
vi.mock("../wayflow-run-token-carrier", async (orig) => {
  const actual = await orig<typeof import("../wayflow-run-token-carrier")>();
  return {
    mintResumeRunTokenMetadata: vi.fn(async (...args: Parameters<typeof actual.mintResumeRunTokenMetadata>) => {
      if (h.mintError) throw h.mintError;
      const stall = h.onMint;
      h.onMint = null;
      if (stall) await stall();
      return h.realMint ? actual.mintResumeRunTokenMetadata(...args) : { cinatra_run_token: "token" };
    }),
  };
});
vi.mock("../wayflow-url", () => ({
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
    transitionRunStatus: async (...args: Parameters<typeof actual.transitionRunStatus>) => {
      if (args[1] === "running" && args[2] === "pending_approval" && args[3]?.resumeReopen) {
        h.parkedAttempt = args[3].resumeReopen.executionAttemptId;
      }
      await h.beforeEdge?.(args[1], args[2]);
      if (args[1] === "running" && args[2] === "pending_approval" && h.beforePark) {
        const hook = h.beforePark;
        h.beforePark = null;
        await hook();
      }
      return actual.transitionRunStatus(...args);
    },
    // The real row read, without the session-derived visibility filter. `runPatch`
    // models a caller snapshot taken before another writer moved the row (T11).
    readAgentRunById: async (id: string) => {
      const run = await actual.readAgentRunById(id);
      const patch = h.runPatch;
      h.runPatch = null;
      return run && patch ? { ...run, ...patch } : run;
    },
    // A read taken before another writer moved the run (the race the claim closes).
    readAgentRunByTaskId: async (taskId: string) => {
      const stale = h.staleRead as Awaited<ReturnType<typeof actual.readAgentRunByTaskId>> | null;
      h.staleRead = null;
      return stale ?? actual.readAgentRunByTaskId(taskId);
    },
    readAgentTemplateById: vi.fn(async () => ({
      id: "tpl-3745",
      name: "Resume template",
      packageName: "@cinatra-ai/resume-test-agent",
      sourceType: "internal",
      status: "published",
      type: "leaf",
      agentAuthPolicy: null,
    })),
    readRunCoOwners: vi.fn(async () => []),
    writeHitlPrompt: vi.fn(async () => undefined),
  };
});
vi.mock("../artifact-review-gate-store", async (orig) => ({
  ...(await orig<typeof import("../artifact-review-gate-store")>()),
  listReviewGatesForRun: vi.fn(async () => [
    { runId: h.runId, orgId: ORG, reviewTaskId: `wayflow-${h.taskId}`, status: "resolved",
      pinnedTargets: [{ artifactId: "post", representationRevisionId: "r1" }] },
  ]),
}));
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
vi.mock("next/cache", () => ({ revalidatePath: vi.fn(), revalidateTag: vi.fn() }));
// Exercise the real adapter, including its distinct append and live failure paths.
vi.mock("ioredis", () => ({ Redis: class { publish = h.publish; } }));
vi.mock("@/lib/background-jobs", () => ({
  enqueueBackgroundJob: vi.fn(), BACKGROUND_JOB_NAMES: {}, cancelBackgroundJob: vi.fn(),
}));
vi.mock("@cinatra-ai/agent-ui-protocol/server", async () => ({
  ...await import("../../../agent-ui-protocol/src/ag-ui-adapter"),
  ...await import("../../../agent-ui-protocol/src/ag-ui-subscriber"),
}));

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

async function storeQuestion() {
  const { writeDurableHitlGateArtifact } = await import("../store");
  await writeDurableHitlGateArtifact({
    runId: h.runId, reviewTaskId: `wayflow-${h.taskId}`, xRenderer: "question",
    inputSchema: { type: "object", properties: { note: { type: "string" } } }, values: {},
  });
}

/** A run that dispatched for real: running under attempt A, its graph bound to A
 *  by the real first-dispatch bind, then moved to `toStatus` by the real CAS. */
async function seedDispatchedRun(toStatus: "pending_approval" | "stopped" | "failed") {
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
    policy: attestation().policy, authority: AUTHORITY as never });
  if (toStatus === "stopped") {
    await storeQuestion();
    await transitions.transitionRunStatus(h.runId, "running", "pending_approval", { pauseTaskId: h.taskId }, AUTHORITY as never);
    await transitions.transitionRunStatus(h.runId, "pending_approval", "stopped", undefined, AUTHORITY as never);
  } else {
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
  await admin((c) => c.query(`DROP SCHEMA IF EXISTS "${q(TEST_SCHEMA)}" CASCADE`));
  await dbMod?.agentBuilderPool?.end?.().catch(() => {});
});

async function recordEvent(_id: string, event: unknown) {
  h.events.push(event as Record<string, unknown>);
  return "1-0";
}

beforeEach(() => {
  h.beforePark = null;
  h.parkedAttempt = null;
  h.beforeEdge = null;
  h.events = [];
  h.append.mockReset().mockImplementation(recordEvent);
  h.publish.mockReset();
  h.callbacks = [];
  h.handled = [];
  h.onSend = callback;
  h.sendError = null;
  h.sends = 0;
  h.sentAttempts = [];
  h.onMint = null;
  h.realMint = false;
  h.staleRead = null;
  h.mintError = null;
  h.createError = null;
  h.runPatch = null;
});

const race = { ok: false, error: "race condition — run status changed" };
const failed = { ok: false, error: "resume failed" };

async function reopen() {
  const { resumeStoppedOrchestratorAction } = await import("../orchestrator-actions");
  return resumeStoppedOrchestratorAction(h.runId);
}

async function saveConversation() {
  const result = await pool(
    `INSERT INTO "${q(TEST_SCHEMA)}".agent_run_waiting_conversations
       (run_id, org_id, context_id, task_id, flow_sha256, ciphertext, iv)
     VALUES ($1, $2, $3, $4, $5, $6, $7) RETURNING *`,
    [h.runId, ORG, h.contextId, h.taskId, "a".repeat(64), randomUUID(), randomUUID()],
  );
  expect(result.rows).toHaveLength(1);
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

async function expectReopened(previous: string, saved: unknown) {
  expect(await reopen()).toEqual({ ok: true });
  const { runAttempt } = await rows();
  expect(runAttempt).toBeTruthy();
  expect(runAttempt).not.toBe(previous);
  await expectSaved("pending_approval", runAttempt!, saved);
  expect(h.append).toHaveBeenLastCalledWith(h.runId, expect.objectContaining({
    channel: "ag-ui", type: "INTERRUPT", reviewTaskId: `wayflow-${h.taskId}`,
  }));
}

describe.skipIf(!HAS_DB)("reopening a stopped question", () => {
  it("1 refuses the missing session again without writing", async () => {
    const attempt = await seedDispatchedRun("stopped");
    const saved = await saveConversation();
    const { getAuthSession } = await import("@/lib/auth-session");
    for (let i = 0; i < 2; i++) {
      vi.mocked(getAuthSession).mockResolvedValueOnce(null);
      expect(await reopen()).toEqual({ ok: false, error: "Unauthenticated" });
      await expectSaved("stopped", attempt, saved);
    }
  });

  it.each(["stopped", "queued"])("2/4 a late %s claim cannot replace the next cycle's task", async from => {
    await seedDispatchedRun("stopped");
    const next = randomUUID();
    let saved: unknown;
    h.beforeEdge = async (source) => {
      if (source !== from) return;
      h.beforeEdge = null;
      const move = transitions.transitionRunStatus;
      const auth = AUTHORITY as never;
      if (from === "stopped") await move(h.runId, "stopped", "queued", undefined, auth);
      await move(h.runId, "queued", "running", {
        dispatch: { attemptId: next, carryBoundStepToolPolicy: true },
      }, auth);
      h.taskId = `task-${randomUUID()}`;
      await storeQuestion();
      await move(h.runId, "running", "pending_approval", { pauseTaskId: h.taskId }, auth);
      saved = await saveConversation();
      await move(h.runId, "pending_approval", "stopped", undefined, auth);
      if (from === "queued") await move(h.runId, "stopped", "queued", undefined, auth);
    };
    expect(await reopen()).toEqual(race);
    await expectSaved(from, next, saved);
  });

  it("4 a different task alone invalidates the queued claim", async () => {
    const attempt = await seedDispatchedRun("stopped");
    let saved: unknown;
    h.beforeEdge = async (_, to) => {
      if (to !== "running") return;
      h.taskId = `task-${randomUUID()}`;
      await pool(`UPDATE "${q(TEST_SCHEMA)}".agent_runs SET a2a_task_id = $2 WHERE id = $1`, [h.runId, h.taskId]);
      saved = await saveConversation();
    };
    expect(await reopen()).toEqual(race);
    await expectSaved("queued", attempt, saved);
  });

  it.each(["2b claim", "3 second check", "4b dispatch", "5 park", "6 append"])("%s fails and retries", async step => {
    const prior = await seedDispatchedRun("stopped");
    const saved = await saveConversation();
    const { getAuthSession } = await import("@/lib/auth-session");
    let expected: string = prior;
    h.beforeEdge = async (from, to) => {
      if (from === "running") expected = (await rows()).runAttempt!;
      if (step === "3 second check" && to === "queued") vi.mocked(getAuthSession).mockResolvedValueOnce(null);
      if ((step === "2b claim" && to === "queued") || (step === "4b dispatch" && to === "running") ||
          (step === "5 park" && to === "pending_approval")) throw new Error(step);
    };
    if (step === "6 append") h.append.mockRejectedValueOnce(new Error(step));
    if (step === "2b claim") await expect(reopen()).rejects.toThrow(step);
    else expect(await reopen()).toEqual(step === "3 second check" ? { ok: false, error: "Unauthenticated" } : failed);
    h.beforeEdge = null;
    if (step === "5 park" || step === "6 append") expect(expected).not.toBe(prior);
    await expectSaved("stopped", expected, saved);
    await expectReopened(expected, saved);
  });

  it("6b a failed live publish leaves the question in the log", async () => {
    const prior = await seedDispatchedRun("stopped");
    const saved = await saveConversation();
    h.publish.mockRejectedValueOnce(new Error("offline"));
    await expectReopened(prior, saved);
    expect(h.publish).toHaveBeenCalledTimes(1);
    expect(h.append).toHaveBeenCalledTimes(1);
  });

  it("7 a failed return leaves the rolled-back run running until Stop", async () => {
    const prior = await seedDispatchedRun("stopped");
    const saved = await saveConversation();
    h.append.mockRejectedValueOnce(new Error("append"));
    h.beforeEdge = async (_, to) => { if (to === "stopped") throw new Error("stop"); };
    expect(await reopen()).toEqual(failed);
    const attempt = (await rows()).runAttempt!;
    expect(attempt).not.toBe(prior);
    expect(await reopen()).toEqual({ ok: false, error: "run is not in stopped state" });
    await expectSaved("running", attempt, saved);
    h.beforeEdge = null;
    await transitions.transitionRunStatus(h.runId, "running", "stopped", { resumeReopen: { a2aTaskId: h.taskId, executionAttemptId: attempt } }, AUTHORITY as never);
    await expectReopened(attempt, saved);
  });
});

describe.skipIf(!HAS_DB)("stopped question crossings", () => {
  const ok = { ok: true };
  const stopped = { type: "RUN_FINISHED", status: "stopped" };
  const question = () => ({ type: "INTERRUPT", reviewTaskId: `wayflow-${h.taskId}`, xRenderer: "question" });

  async function start(withRow = true) {
    const prior = await seedDispatchedRun("stopped");
    const saved = await saveConversation();
    if (!withRow) await pool(`DELETE FROM "${q(TEST_SCHEMA)}".agent_run_hitl_gates WHERE run_id = $1`, [h.runId]);
    return async (status: string, events: unknown[], kept = true, dispatched = true) => {
      const attempt = h.parkedAttempt ?? prior;
      if (dispatched) expect(attempt).not.toBe(prior);
      else expect(attempt).toBe(prior);
      expect(await rows()).toEqual({ status, runAttempt: attempt, boundAttempt: attempt });
      const run = await pool(`SELECT a2a_task_id FROM "${q(TEST_SCHEMA)}".agent_runs WHERE id = $1`, [h.runId]);
      expect(run.rows).toEqual([{ a2a_task_id: h.taskId }]);
      const conversations = await pool(`SELECT * FROM "${q(TEST_SCHEMA)}".agent_run_waiting_conversations WHERE run_id = $1`, [h.runId]);
      expect(conversations.rows).toEqual(kept ? [saved] : []);
      expect(h.events).toMatchObject(events);
    };
  }

  async function stop() {
    const { cancelOrchestratorAction } = await import("../orchestrator-actions");
    return cancelOrchestratorAction(h.runId);
  }

  it.each(["queued", "running"])("Stop wins while %s before the park", async phase => {
    const end = await start();
    let result: unknown;
    h.beforeEdge = async (from, to) => {
      if (from !== phase || to === "stopped") return;
      h.beforeEdge = null;
      result = await stop();
    };
    expect(await reopen()).toEqual(race);
    expect(result).toEqual(ok);
    await end("stopped", [stopped], false, phase === "running");
  });

  it("Stop waits for the park lock and publishes last", async () => {
    const end = await start();
    let stopping: ReturnType<typeof stop> | undefined;
    h.append.mockImplementationOnce(async (id, event) => {
      stopping = stop();
      // Wait for PostgreSQL to observe the blocked writer, never for Stop itself.
      await vi.waitFor(async () => {
        // Stop may wait on the organization's write lock or on the row itself.
        const waiting = await pool(`SELECT 1 FROM pg_stat_activity
          WHERE datname = current_database() AND cardinality(pg_blocking_pids(pid)) > 0`);
        expect(waiting.rows.length).toBeGreaterThan(0);
      }, { timeout: 3000 });
      return recordEvent(id, event);
    });
    const result = await reopen();
    expect(await stopping).toEqual(ok);
    expect(result).toEqual(ok);
    await end("stopped", [question(), stopped]);
  });

  it("Stop after the park keeps the conversation", async () => {
    const end = await start();
    expect(await reopen()).toEqual(ok);
    expect(await stop()).toEqual(ok);
    await end("stopped", [question(), stopped]);
  });

  it("an answer during the park still sees running", async () => {
    const end = await start();
    let answer: unknown;
    h.append.mockImplementationOnce(async (id, event) => {
      answer = await resumeByMcp();
      return recordEvent(id, event);
    });
    expect(await reopen()).toEqual(ok);
    expect(answer).toMatchObject({ error: expect.stringContaining("status: running") });
    expect(h.sends).toBe(0);
    await end("pending_approval", [question()]);
  });

  it("an answer after the park claims the question and the browser follows completion", async () => {
    const end = await start();
    expect(await reopen()).toEqual(ok);
    const { handleResumedLegTaskState } = await import("../execution");
    const { publishAgUiEvent } = await import("@cinatra-ai/agent-ui-protocol/server");
    // End the mocked worker's completed reply through the real fenced terminal edge.
    vi.mocked(handleResumedLegTaskState).mockImplementationOnce(async ({ pauseClaimToken }) => {
      await transitions.transitionRunStatus(h.runId, "running", "completed",
        { sendFence: { token: pauseClaimToken! } }, AUTHORITY as never);
      await publishAgUiEvent(h.runId, {
        type: "RUN_FINISHED", status: "completed", runId: h.runId, threadId: h.runId, timestamp: Date.now(),
      });
    });
    expect(await resumeByMcp()).toMatchObject({ status: "completed" });
    expect(h.sends).toBe(1);
    await end("completed", [question(), { type: "RUN_FINISHED", status: "completed" }], false);
  });

  it("a new question in the same attempt survives the old park and compensation", async () => {
    const end = await start();
    h.beforePark = async () => {
      h.taskId = `task-${randomUUID()}`;
      await pool(`UPDATE "${q(TEST_SCHEMA)}".agent_runs SET a2a_task_id = $2 WHERE id = $1`, [h.runId, h.taskId]);
      await storeQuestion();
    };
    expect(await reopen()).toEqual(race);
    await end("running", []);
  });

  it("two Resumes that read stopped race for a single question", async () => {
    const end = await start();
    let second: unknown;
    h.beforeEdge = async from => {
      if (from !== "stopped") return;
      h.beforeEdge = null;
      second = await reopen();
    };
    expect(await reopen()).toEqual(race);
    expect(second).toEqual(ok);
    await end("pending_approval", [question()]);
  });

  it("reopens the frame behind Stop when the row is absent", async () => {
    const end = await start(false);
    const frame = { ...question(), schema: { type: "object" }, values: { colour: "blue" }, fieldName: "colour" };
    h.events.push({ channel: "ag-ui", ...frame }, { channel: "ag-ui", ...stopped });
    const { readLatestAgUiInterrupt } = await import("@cinatra-ai/agent-ui-protocol/server");
    expect(await readLatestAgUiInterrupt(h.runId)).toBeNull();
    expect(await reopen()).toEqual(ok);
    await end("pending_approval", [frame, stopped, frame]);
  });

  it.each([{ type: "RUN_ERROR" }, { type: "RUN_FINISHED", status: "completed" }, { type: "RUN_FINISHED" }])(
    "Resume cannot reach an interrupt across %j", async terminal => {
      const end = await start(false);
      h.events.push(...[question(), terminal, stopped].map(event => ({ channel: "ag-ui", ...event })));
      expect(await reopen()).toEqual({ ok: false, error: "no-context" });
      await end("stopped", [question(), terminal, stopped], true, false);
    },
  );

  it("refuses a missing row with no frame", async () => {
    const end = await start(false);
    h.events.push({ channel: "ag-ui", ...stopped });
    expect(await reopen()).toEqual({ ok: false, error: "no-context" });
    await end("stopped", [stopped], true, false);
  });

  it("an append failure rolls back the park before returning to stopped", async () => {
    const end = await start();
    h.append.mockRejectedValueOnce(new Error("append failed"));
    expect(await reopen()).toEqual(failed);
    await end("stopped", []);
  });

  it("a deferred commit failure after append closes the question in the log", async () => {
    const end = await start();
    const schema = `"${q(TEST_SCHEMA)}"`;
    await pool(`CREATE FUNCTION ${schema}.reject_park() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN RAISE EXCEPTION 'park commit failed'; END; $$;
      CREATE CONSTRAINT TRIGGER reject_park AFTER UPDATE ON ${schema}.agent_runs
      DEFERRABLE INITIALLY DEFERRED FOR EACH ROW
      WHEN (NEW.status = 'pending_approval') EXECUTE FUNCTION ${schema}.reject_park()`);
    try {
      expect(await reopen()).toEqual(failed);
      await end("stopped", [question(), stopped]);
    } finally {
      await pool(`DROP TRIGGER reject_park ON ${schema}.agent_runs; DROP FUNCTION ${schema}.reject_park()`);
    }
  });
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

  it.each([false, true])("a delayed park cannot claim or stop a later attempt (fault=%s)", async fault => {
    await seedDispatchedRun("stopped");
    const { resumeStoppedOrchestratorAction } = await import("../orchestrator-actions");
    let attemptB: string | null = null;
    let second: unknown;
    h.beforePark = async () => {
      attemptB = (await rows()).runAttempt;
      await transitions.transitionRunStatus(h.runId, "running", "stopped", undefined, AUTHORITY as never);
      second = await resumeStoppedOrchestratorAction(h.runId);
      if (fault) throw new Error("park failed");
    };
    expect(await resumeStoppedOrchestratorAction(h.runId)).toEqual({
      ok: false, error: fault ? "resume failed" : "race condition — run status changed",
    });
    expect(second).toEqual({ ok: true });
    const after = await rows();
    expect(after.status).toBe("pending_approval");
    expect(after.runAttempt).not.toBe(attemptB);
    expect(after.boundAttempt).toBe(after.runAttempt);
    expect(h.sends).toBe(0);
    h.realMint = true;
    h.onSend = () => callback((h.sentAttempts.at(-1) as string | null) ?? "");
    await resumeByMcp();
    expect(h.sends).toBe(1);
    expect(h.sentAttempts).toEqual([after.runAttempt]);
    expect(h.callbacks).toEqual([{ admitted: true, current: true, ...after, status: "running" }]);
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
  it("(c) a binding held by a foreign attempt sends nothing and puts the run back to stopped", async () => {
    await seedDispatchedRun("stopped");
    const foreign = await rebindToForeignAttempt();
    const { canResumeStoppedOrchestratorAction, resumeStoppedOrchestratorAction } = await import("../orchestrator-actions");
    expect(await canResumeStoppedOrchestratorAction(h.runId)).toBe(false);
    expect(await resumeStoppedOrchestratorAction(h.runId)).toEqual({ ok: false, error: "resume failed" });
    expect(h.sends).toBe(0);
    expect(await rows()).toMatchObject({ status: "stopped", boundAttempt: foreign });
  });

  it("(c) a failed park puts the run back to stopped, and its binding stays on the attempt that dispatched", async () => {
    await seedDispatchedRun("stopped");
    h.beforePark = async () => { throw new Error("park failed"); };
    const { resumeStoppedOrchestratorAction } = await import("../orchestrator-actions");
    expect(await resumeStoppedOrchestratorAction(h.runId)).toEqual({ ok: false, error: "resume failed" });
    const after = await rows();
    expect(after.status).toBe("stopped");
    expect(after.boundAttempt).toBe(after.runAttempt);
    // A second resume carries it forward again from that attempt.
    expect(await resumeStoppedOrchestratorAction(h.runId)).toEqual({ ok: true });
    expect(h.sends).toBe(0);
    await resumeByMcp();
    expect(h.callbacks.at(-1)).toMatchObject({ admitted: true, current: true, status: "running" });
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
    const saved = await saveConversation();
    h.runPatch = { executionAttemptId: randomUUID() };
    expect(await reopen()).toEqual(race);
    await expectSaved("stopped", attemptB, saved);
  });
});
