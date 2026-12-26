/**
 * cinatra#7240: the time a run waits for a person is not working time (real
 * Postgres, the real status compare-and-set and the real write authority of a run).
 *
 * Without the change an answer after the run's limit leaves it without a write
 * authority, and a waiting run gets an archive lease. Main has no run wait for a
 * held call; the third test takes the shape one needs: lock the run row, set
 * the run running, go on in the same transaction.
 *
 * Needs a database, skipped without one:
 *   CINATRA_TEST_DB_URL=... pnpm --filter @cinatra-ai/agents test:integration human-wait-working-time-7240
 */
import { sql } from "drizzle-orm";
import { liveAttemptSqlCondition, rowsOf, type OrgWriteDb, type OrgWriteTx } from "@cinatra-ai/org-write-kernel";
import { simulateArchiveTransition } from "@cinatra-ai/org-write-kernel/testing";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { randomUUID } from "node:crypto";
import { Client } from "pg";

import { isPlaceholderDbUrl } from "@/lib/test-support/placeholder-db-url";
import { endPublishDecisionSuite } from "./__fixtures__/publish-decision-suite-teardown";

const TEST_SCHEMA = "cinatra_test_working_time_7240";
const DB_URL = process.env.SUPABASE_DB_URL ?? "";
const PRIOR_SCHEMA = process.env.SUPABASE_SCHEMA;
const HAS_DB = DB_URL !== "" && !isPlaceholderDbUrl(DB_URL);
const S = `"${TEST_SCHEMA}"`;
const ORG = "org-7240";
const SESSION = { orgId: ORG, can: () => true } as never;
const TOOL = "example_page_write";
const STEP = "publish_page";
vi.mock("@/lib/authz/audit", () => ({ logAuditEvent: vi.fn(async () => undefined) }));

vi.mock("@cinatra-ai/a2a", async (orig) => {
  const actual = await orig<typeof import("@cinatra-ai/a2a")>();
  return { ...actual, expireRunStream: vi.fn(async () => undefined), publishAgUiEvent: vi.fn(async () => undefined) };
});
vi.mock("../wayflow-run-token-carrier", () => ({
  mintResumeRunTokenMetadata: vi.fn(async () => ({ token: "t" })),
}));
vi.mock("../run-wait-notifier", async (orig) => {
  const actual = await orig<typeof import("../run-wait-notifier")>();
  return { ...actual, dispatchRunWaitTransition: vi.fn(async () => undefined) };
});

const FLOW = JSON.stringify({ component_type: "Flow", agentspec_version: "26.1.0", id: "flow", name: "flow",
  start_node: { $component_ref: "start" }, nodes: ["start", STEP, "end"].map((id) => ({ $component_ref: id })),
  control_flow_connections: [], data_flow_connections: [],
  $referenced_components: {
    start: { component_type: "StartNode", id: "start", name: "start" },
    [STEP]: { component_type: "ApiNode", id: STEP, name: STEP, url: "{{CINATRA_BASE_URL}}/api/llm-bridge", http_method: "POST", data: {},
      metadata: { cinatra: { publishes: true, tools: [TOOL] } } },
    end: { component_type: "EndNode", id: "end", name: "end" } } });

type Run = { id: string; ctx: string; attempt: string };
let transition: typeof import("../run-transition");
let claims: typeof import("../run-pause-claim");
let admin: Client;
let serde: typeof import("../agent-run-serde");
let decisions: typeof import("../publish-decision-store");
let dbMod: typeof import("../db");
let host: typeof import("@/lib/extension-host-context");
let context: typeof import("@cinatra-ai/mcp-server");

beforeAll(async () => {
  if (!HAS_DB) return;
  process.env.SUPABASE_SCHEMA = TEST_SCHEMA;
  admin = new Client({ connectionString: DB_URL });
  await admin.connect();
  await admin.query(`DROP SCHEMA IF EXISTS ${S} CASCADE`);
  await admin.query(`CREATE SCHEMA ${S}`);
  const { buildCreateStoreSchemaQueries } = await import("@/lib/drizzle-store");
  const { replayStoreSchema } = await import("@/lib/test-support/store-schema-replay");
  await replayStoreSchema(admin, buildCreateStoreSchemaQueries(TEST_SCHEMA), { additionalHeads: ["DO $$ "] });
  (globalThis as { __cinatraPostgresSchemaInitialized?: boolean }).__cinatraPostgresSchemaInitialized = true;
  await admin.query(`INSERT INTO public."organization" (id, name, slug, "createdAt") VALUES ($1, $1, $1, now())
    ON CONFLICT (id) DO UPDATE SET "archivedAt" = NULL`, [ORG]);
  transition = await import("../run-transition");
  claims = await import("../run-pause-claim");
  serde = await import("../agent-run-serde");
  decisions = await import("../publish-decision-store");
  dbMod = await import("../db");
  host = await import("@/lib/extension-host-context");
  context = await import("@cinatra-ai/mcp-server");
}, 120_000);

afterAll(async () => {
  if (!HAS_DB) return;
  await endPublishDecisionSuite({ pool: dbMod?.agentBuilderPool, admin, dropSchemaSql: `DROP SCHEMA IF EXISTS ${S} CASCADE`, priorSchema: PRIOR_SCHEMA });
});

async function dispatch(seconds = 3600): Promise<Run> {
  const id = randomUUID(), ctx = randomUUID(), attempt = randomUUID();
  await admin.query(`INSERT INTO ${S}.agent_runs (id, template_id, org_id, status, input_params, run_by, a2a_context_id, timeout_seconds)
    VALUES ($1, 'tpl-7240', $2, 'queued', '{}', 'user-7240', $3, $4)`, [id, ORG, ctx, seconds]);
  await transition.transitionRunStatus(id, "queued", "running", { dispatch: { attemptId: attempt } }, SESSION);
  return { id, ctx, attempt };
}

async function row(id: string) {
  return (await admin.query(`SELECT *, extract(epoch FROM execution_deadline_at - clock_timestamp())::float8 AS remaining
    FROM ${S}.agent_runs WHERE id = $1`, [id])).rows[0];
}

/** Stands for hours going by: the row's own limit moves that far into the past. */
function timePasses(runId: string, hours: number) {
  return admin.query(`UPDATE ${S}.agent_runs SET execution_deadline_at = execution_deadline_at - $2 * interval '1 hour' WHERE id = $1`, [runId, hours]);
}

const park = (id: string) => transition.transitionRunStatus(id, "running", "pending_approval", { pauseTaskId: `task-${id}` }, SESSION);

async function waitForAnswer(seconds = 3600) {
  const run = await dispatch(seconds);
  await park(run.id);
  await timePasses(run.id, 30);
  return run;
}

async function claim(id: string) {
  const generation = Number((await row(id)).pause_generation);
  const result = await claims.claimPause({ runId: id, orgId: ORG, generation }, SESSION);
  if (result.kind !== "claimed") throw new Error(result.reason);
  return { token: result.token, generation: result.generation };
}

async function answer(id: string, fence?: Awaited<ReturnType<typeof claim>>) {
  return transition.transitionRunStatus(id, "pending_approval", "running", { pauseFence: fence ?? await claim(id) }, SESSION);
}

/** The write authority a call of the run gets, by the mint the tool transport uses. */
async function authority({ id, attempt }: Run) {
  const { mintRunWriteAuthorityForMcp } = await import("@/lib/org-write/run-authority-mint");
  return mintRunWriteAuthorityForMcp({ runId: id, orgId: ORG, executionAttemptId: attempt });
}

function liveRunQuery(id: string) {
  return sql`SELECT r.id FROM ${sql.identifier(TEST_SCHEMA)}.agent_runs r
    WHERE r.id = ${id} AND ${sql.raw(liveAttemptSqlCondition("r"))} FOR UPDATE`;
}

async function expectWrite(run: Run) {
  expect((await authority(run))?.can("content.write"), "missing write authority").toBe(true);
}

async function waitForBlockedTransition(pid: number) {
  for (let i = 0; i < 200; i++) {
    const blocked = await admin.query("SELECT 1 FROM pg_stat_activity WHERE $1 = ANY (pg_blocking_pids(pid))", [pid]);
    if (blocked.rowCount) return;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error(`No transition blocked on the run row held by backend ${pid}`);
}

async function blockTransition(id: string, start: () => Promise<void>, whileBlocked: () => Promise<void>) {
  const holder = new Client({ connectionString: DB_URL });
  let pending: Promise<void> | undefined;
  try {
    await holder.connect();
    await holder.query("BEGIN");
    let beforeCommit: string;
    try {
      const { rows } = await holder.query(`SELECT id, pg_backend_pid() AS pid FROM ${S}.agent_runs WHERE id = $1 FOR UPDATE`, [id]);
      pending = start();
      void pending.catch(() => undefined);
      await waitForBlockedTransition(rows[0].pid);
      await whileBlocked();
      beforeCommit = (await holder.query("SELECT clock_timestamp()::text AS at_release")).rows[0].at_release;
      await holder.query("COMMIT");
    } catch (error) {
      await holder.query("ROLLBACK");
      throw error;
    }
    await pending;
    return beforeCommit;
  } finally {
    await holder.end();
    await pending?.catch(() => undefined);
  }
}

describe.skipIf(!HAS_DB)("human waits preserve working time", () => {
  // red-first-expect: missing publish authority
  it("uses a publish decision released after 30 hours", async () => {
    const run = await dispatch();
    const { id, ctx, attempt } = run;
    const org = ORG;
    const policy = serde.createRunStepToolPolicy({ contextId: ctx, rawSource: FLOW });
    await serde.bindRunStepToolPolicy({ orgId: org, runId: id, executionAttemptId: attempt, policy, authority: SESSION });
    const [itemId, revisionId, resourceId] = [`art-${randomUUID()}`, `rev-${randomUUID()}`, `res-${randomUUID()}`];
    await admin.query(`INSERT INTO ${S}."objects" (id, type, data, org_id) VALUES ($1, '@example/page:draft', '{}'::jsonb, $2)`, [itemId, org]);
    await admin.query(`INSERT INTO ${S}."resource" (id, org_id, kind, substance_key, mime, size_bytes, created_by, metadata)
      VALUES ($1, $2, 'blob', $3, 'text/plain', 1, NULL, '{}'::jsonb)`, [resourceId, org, `blob:${itemId}`]);
    await admin.query(`INSERT INTO ${S}."representation" (id, org_id, artifact_id, resource_id, revision, form, created_by_run_id)
      VALUES ($1, $2, $3, $4, 1, 'file', $5)`, [revisionId, org, itemId, resourceId, id]);
    const { decision } = await decisions.insertParkedDecision({ orgId: org, runId: id, nodeId: STEP, gateTaskId: `task-${id}`, a2aContextId: ctx,
      declaredRows: [{ label: "Title", input: "title" }, { label: "Page", kind: "artifacts", input: "pages" }] as never,
      surfacedValues: { title: "A released title", pages: [{ artifactId: itemId, representationRevisionId: revisionId }] } });
    await park(id);
    await timePasses(id, 30);
    await decisions.decide(decision.id, { from: "parked", to: "released", actor: "reviewer" } as never);
    await answer(id);
    const orgWriteAuthority = await authority(run);
    expect(orgWriteAuthority, "missing publish authority").toBeDefined();
    const frame = { runId: id, orgId: org, userId: "user-7240", verifiedStepId: STEP, orgWriteAuthority,
      verifiedPublishDecisionId: decision.id, verifiedExecutedSource: { contextId: ctx, stepId: STEP, executionAttemptId: attempt,
        sourceSha256: policy.sourceSha256, executedSourceSha256: policy.executedSourceSha256, declarationSourceSha256: policy.declarationSourceSha256 } };
    await context.mcpRequestContextStorage.run(frame as never, () => host.consumePassthroughOutwardCall(TOOL, {}));
    expect((await admin.query(`SELECT gate_id FROM ${S}.artifact_review_action_consumptions WHERE run_id = $1`, [id])).rowCount).toBe(1);
  });

  // red-first-expect: missing write authority
  it("can write inside the task resumed by a late form answer", async () => {
    const run = await waitForAnswer();
    const { readAgentRunById } = await import("../store");
    const { resumeWayflowUnderPauseClaim } = await import("../run-resume-under-claim");
    const readRun = () => readAgentRunById(run.id);
    const sendTask = vi.fn(async () => {
      await expectWrite(run);
      return { id: "next", contextId: run.ctx, status: { state: "input-required" } };
    });
    await resumeWayflowUnderPauseClaim({ run: await readRun() as never, client: { sendTask }, readRun,
      resumeText: "continue", prompt: { agentId: "agent-7240", message: "continue", submittedValues: null }, authority: SESSION });
    expect(sendTask).toHaveBeenCalledOnce();
  });

  // red-first-expect: no live run inside the transaction
  it("rolls back a locked answer and retries it on the caller's transaction", async () => {
    const run = await waitForAnswer();
    const { id } = run;
    const pauseFence = await claim(id);
    const before = await row(id);
    const { guardedRunWrite } = await import("../org-write-run-seam");
    const move = (rollback: boolean) => guardedRunWrite(SESSION, { orgId: ORG, runId: id, capability: "run.execute" }, async (tx) => {
      await tx.execute(sql`SELECT id FROM ${sql.identifier(TEST_SCHEMA)}.agent_runs WHERE id = ${id} FOR UPDATE`);
      expect(await transition.updateAgentRunStatusConditional(id, "pending_approval", "running", undefined, ORG, tx, { pauseFence })).toBe(true);
      if (rollback) throw new Error("undo answer");
      const live = await tx.execute(liveRunQuery(id));
      expect(rowsOf(live), "no live run inside the transaction").toEqual([{ id }]);
    });
    await expect(move(true)).rejects.toThrow("undo answer");
    const after = await row(id);
    expect(after.status).toBe("pending_approval");
    expect(after.execution_deadline_at).toEqual(before.execution_deadline_at);
    expect(after.execution_seconds_left).toBe(before.execution_seconds_left);
    await move(false);
    await expectWrite(run);
    expect(before.execution_seconds_left).toBeGreaterThan(0);
  });

  // red-first-expect: an exhausted run has a limit inside the transaction
  it("keeps an exhausted run out of the live set while answering", async () => {
    const run = await dispatch();
    const { id } = run;
    await timePasses(id, 2);
    await park(id);
    const pauseFence = await claim(id);
    const { guardedRunWrite } = await import("../org-write-run-seam");
    await guardedRunWrite(SESSION, { orgId: ORG, runId: id, capability: "run.execute" }, async (tx) => {
      await tx.execute(sql`SELECT id FROM ${sql.identifier(TEST_SCHEMA)}.agent_runs WHERE id = ${id} FOR UPDATE`);
      await tx.execute(sql`SELECT pg_sleep(0.05)`);
      await transition.updateAgentRunStatusConditional(id, "pending_approval", "running", undefined, ORG, tx, { pauseFence });
      const live = await tx.execute(liveRunQuery(id));
      expect(rowsOf(live), "an exhausted run has a limit inside the transaction").toEqual([]);
      const resumed = await tx.execute(sql`SELECT status, execution_deadline_at FROM ${sql.identifier(TEST_SCHEMA)}.agent_runs WHERE id = ${id}`);
      expect(rowsOf(resumed), "an exhausted run has a limit inside the transaction").toEqual([{ status: "running", execution_deadline_at: null }]);
    });
    expect(await authority(run)).toBeUndefined();
  });

  // red-first-expect: parking saved seconds that ran out during the wait for the row
  it("charges the wait for the row before parking", async () => {
    const run = await dispatch();
    const { id } = run;
    await admin.query(`UPDATE ${S}.agent_runs SET execution_deadline_at = clock_timestamp() + interval '2 seconds' WHERE id = $1`, [id]);
    await blockTransition(id, () => park(id), async () => {
      const { remaining } = await row(id);
      expect(remaining).toBeGreaterThan(0);
      await admin.query("SELECT pg_sleep($1)", [remaining + 0.05]);
      expect((await row(id)).remaining).toBeLessThan(0);
    });
    expect((await row(id)).execution_seconds_left, "parking saved seconds that ran out during the wait for the row").toBe(0);
    await answer(id);
    expect(await authority(run)).toBeUndefined();
  }, 15_000);

  // red-first-expect: the answer lost working time to the wait for the row
  it("restores the full saved time after the answer gets the row", async () => {
    const run = await waitForAnswer(600);
    const { id } = run;
    const saved = (await row(id)).execution_seconds_left;
    const fence = await claim(id);
    const beforeCommit = await blockTransition(id, () => answer(id, fence), async () => {
      await admin.query("SELECT pg_sleep(1.5)");
    });
    const { rows } = await admin.query(`SELECT execution_deadline_at >= $2::timestamptz + make_interval(secs => $3) AS restored
      FROM ${S}.agent_runs WHERE id = $1`, [id, beforeCommit, saved]);
    expect(rows[0].restored, "the answer lost working time to the wait for the row").toBe(true);
    await expectWrite(run);
  }, 15_000);

  // red-first-pin: an attempt already out of time stays out of time
  it("an attempt already out of time stays out of time", async () => {
    const run = await dispatch();
    await timePasses(run.id, 2);
    await park(run.id);
    await answer(run.id);
    expect(await authority(run)).toBeUndefined();
  });

  // red-first-expect: missing write authority
  it("restores only the ten minutes left before the wait", async () => {
    const run = await dispatch();
    await timePasses(run.id, 50 / 60);
    await park(run.id);
    await timePasses(run.id, 30);
    await answer(run.id);
    await expectWrite(run);
    const { remaining } = await row(run.id);
    expect(remaining).toBeGreaterThan(570);
    expect(remaining).toBeLessThanOrEqual(600);
    await timePasses(run.id, 10 / 60);
    expect(await authority(run)).toBeUndefined();
  });

  // red-first-expect: missing write authority
  it("spends the saved seconds once when two answers race", async () => {
    const run = await waitForAnswer(600);
    const { id } = run;
    const saved = (await row(id)).execution_seconds_left;
    const fence = await claim(id);
    const results = await Promise.allSettled([answer(id, fence), answer(id, fence)]);
    expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
    expect(results.find((r) => r.status === "rejected")).toMatchObject({ reason: { code: "stale_from_status" } });
    await expectWrite(run);
    const resumed = await row(id);
    expect(resumed.remaining).toBeGreaterThan(saved - 30);
    expect(resumed.remaining).toBeLessThanOrEqual(saved);
    expect(resumed.execution_seconds_left).toBeNull();
  });

  // red-first-expect: missing write authority
  it("charges work between an answer and its put-back", async () => {
    const run = await waitForAnswer();
    const { id } = run;
    const first = (await row(id)).execution_seconds_left;
    await answer(id);
    await timePasses(id, 0.5);
    await park(id);
    await timePasses(id, 30);
    await answer(id);
    await expectWrite(run);
    expect((await row(id)).remaining).toBeLessThanOrEqual(first - 1800);
  });

  // red-first-expect: to be null
  it("refuses time saved by another attempt", async () => {
    const run = await dispatch();
    await park(run.id);
    await admin.query(`UPDATE ${S}.agent_runs SET human_wait_attempt_id = 'other' WHERE id = $1`, [run.id]);
    await answer(run.id);
    expect((await row(run.id)).execution_deadline_at).toBeNull();
    expect(await authority(run)).toBeUndefined();
  });

  // red-first-expect: to have a length of 0
  it("leases only active work and copies the new deadline after unarchive", async () => {
    const waiting = await dispatch(), running = await dispatch();
    await park(waiting.id);
    const change = (to: "active" | "archived") => simulateArchiveTransition(dbMod.db as unknown as OrgWriteDb<OrgWriteTx>,
      { schema: TEST_SCHEMA, orgId: ORG, to });
    const leases = async (id: string) => (await admin.query(`SELECT l.expires_at = r.execution_deadline_at AS matches
      FROM ${S}.org_archive_lease l JOIN ${S}.agent_runs r ON r.id = l.run_id WHERE l.run_id = $1`, [id])).rows;
    try {
      await change("archived");
      expect(await leases(waiting.id)).toHaveLength(0);
      expect(await leases(running.id)).toEqual([{ matches: true }]);
      await timePasses(waiting.id, 30);
      expect(await transition.finalizeExpiredLeaseRun(ORG, waiting.id)).toMatchObject({ reason: "lease-gone" });
      expect((await row(waiting.id)).status).toBe("pending_approval");
      await change("active");
      await answer(waiting.id);
      await expectWrite(waiting);
      await change("archived");
      expect(await leases(waiting.id)).toEqual([{ matches: true }]);
    } finally {
      await change("active");
    }
  });
});
