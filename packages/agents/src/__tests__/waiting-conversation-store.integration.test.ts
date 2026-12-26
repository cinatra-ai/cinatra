/**
 * cinatra#5989 — REAL-store proofs of the kept conversation of a waiting run, against the canonical bootstrap DDL and
 * the migration twin: encrypted, used once, only by its own run, and gone when the run ends, is stopped or is deleted.
 *
 * DB-gated: self-skips unless a real SUPABASE_DB_URL is provided. Run with:
 *   CINATRA_TEST_DB_URL=postgres://postgres:postgres@localhost:5634/postgres \
 *     pnpm --filter @cinatra-ai/agents test:integration waiting-conversation-store
 */
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { randomUUID } from "node:crypto";
import { Client } from "pg";

import { isPlaceholderDbUrl } from "@/lib/test-support/placeholder-db-url";
import { WAITING_CONVERSATION_MAX_AGE_DAYS } from "../run-status";
import { endPublishDecisionSuite } from "./__fixtures__/publish-decision-suite-teardown";

const TEST_SCHEMA = "cinatra_test_waiting_conversation_5989";
const DB_URL = process.env.SUPABASE_DB_URL ?? "";
const PRIOR_SCHEMA = process.env.SUPABASE_SCHEMA;
const HAS_DB = DB_URL !== "" && !isPlaceholderDbUrl(DB_URL);
const TABLE = `"${TEST_SCHEMA}"."agent_run_waiting_conversations"`;
const RUNS = `"${TEST_SCHEMA}"."agent_runs"`;
const ORG = "org-5989";
const FLOW = "a".repeat(64);
const TEXT = "the step answered: a private sentence";

let store: typeof import("../waiting-conversation-store");
let transitions: typeof import("../run-transition");
let dbMod: typeof import("../db");
let admin: Client;

/** A run that executes the leg whose question is about to be kept, as the host holds it then. */
async function seedRun(over: { status?: string; taskId?: string | null } = {}) {
  const runId = `run-${randomUUID()}`;
  const key = { runId, contextId: `ctx-${runId}`, flowSha256: FLOW };
  await admin.query(
    `INSERT INTO ${RUNS} (id, template_id, org_id, status, input_params, a2a_context_id, a2a_task_id) VALUES ($1, $2, $3, $4, '{}', $5, $6)`,
    [runId, `tpl-${randomUUID()}`, ORG, over.status ?? "running", key.contextId, over.taskId ?? null],
  );
  return key;
}
const rowsOf = async (runId: string) => (await admin.query(`SELECT * FROM ${TABLE} WHERE run_id = $1`, [runId])).rows;
const keep = (key: Awaited<ReturnType<typeof seedRun>>, over = {}) =>
  store.keepWaitingConversation({ ...key, taskId: "task-1", conversation: TEXT, ...over });

beforeAll(async () => {
  if (!HAS_DB) return;
  process.env.SUPABASE_SCHEMA = TEST_SCHEMA;
  vi.stubEnv("CINATRA_ENCRYPTION_KEY", "1".repeat(64));
  admin = new Client({ connectionString: DB_URL });
  await admin.connect();
  await admin.query(`DROP SCHEMA IF EXISTS "${TEST_SCHEMA}" CASCADE`);
  await admin.query(`CREATE SCHEMA "${TEST_SCHEMA}"`);
  const { buildCreateStoreSchemaQueries } = await import("@/lib/drizzle-store");
  const { replayStoreSchema } = await import("@/lib/test-support/store-schema-replay");
  await replayStoreSchema(admin, buildCreateStoreSchemaQueries(TEST_SCHEMA));
  (globalThis as { __cinatraPostgresSchemaInitialized?: boolean }).__cinatraPostgresSchemaInitialized = true;
  await admin.query(`INSERT INTO public."organization" (id, name, slug, "createdAt") VALUES ($1, $1, $1, now()) ON CONFLICT (id) DO NOTHING`, [ORG]);
  store = await import("../waiting-conversation-store");
  dbMod = await import("../db");
  transitions = await import("../run-transition");
}, 90_000);

afterAll(async () => {
  if (!HAS_DB) return;
  vi.unstubAllEnvs();
  await endPublishDecisionSuite({
    pool: dbMod?.agentBuilderPool,
    admin,
    dropSchemaSql: `DROP SCHEMA IF EXISTS "${TEST_SCHEMA}" CASCADE`,
    priorSchema: PRIOR_SCHEMA,
  });
});

describe.skipIf(!HAS_DB)("the kept conversation of a waiting run, on Postgres", () => {
  it("the migration twin is a no-op on a bootstrapped schema, and makes the same table on one without it", async () => {
    const mod = (await import("../../../../migrations/core/core__0144_agent-run-waiting-conversations.mjs")) as unknown as {
      waitingConversationsDdlSql: string[];
      waitingConversationsDownSql: string[];
    };
    const shape = async () =>
      (
        await admin.query(
          `SELECT column_name, data_type, is_nullable, column_default FROM information_schema.columns
           WHERE table_schema = $1 AND table_name = 'agent_run_waiting_conversations' ORDER BY column_name`,
          [TEST_SCHEMA],
        )
      ).rows;
    const bootstrapped = await shape();
    expect(bootstrapped).toHaveLength(8);
    await admin.query(`SET search_path TO "${TEST_SCHEMA}"`);
    for (const statement of mod.waitingConversationsDdlSql) await admin.query(statement);
    for (const statement of mod.waitingConversationsDownSql) await admin.query(statement);
    expect(await shape()).toEqual([]);
    for (const statement of mod.waitingConversationsDdlSql) await admin.query(statement);
    await admin.query("RESET search_path");
    expect(await shape()).toEqual(bootstrapped);
  });

  it("keeps the text encrypted, gives it back once, and to its own conversation only", async () => {
    const key = await seedRun({ taskId: "task-1" });
    expect(await keep(key)).toBe(true);
    const [row] = await rowsOf(key.runId);
    expect(row.org_id).toBe(ORG);
    expect(JSON.stringify(row)).not.toContain("private sentence");
    expect(Buffer.from(row.ciphertext, "base64").toString("utf8")).not.toContain("private sentence");
    expect(await store.takeWaitingConversation(key)).toEqual({ outcome: "found", conversation: TEXT });
    expect(await rowsOf(key.runId)).toEqual([]);
    expect(await store.takeWaitingConversation(key)).toEqual({ outcome: "none" });

    expect(await keep(key, { contextId: "ctx-of-another-run" })).toBe(false);
    expect(await keep(key)).toBe(true);
    expect(await store.takeWaitingConversation({ ...key, contextId: "ctx-of-another-run" })).toEqual({ outcome: "none" });
  });

  it("a row moved to another run does not decrypt", async () => {
    const [from, to] = [await seedRun(), await seedRun()];
    await keep(from);
    await admin.query(`UPDATE ${TABLE} SET run_id = $2, context_id = $3 WHERE run_id = $1`, [from.runId, to.runId, to.contextId]);
    await expect(store.takeWaitingConversation(to)).rejects.toThrow();
  });

  it("says when the flow changed, and gives nothing then", async () => {
    const key = await seedRun();
    await keep(key);
    expect(await store.takeWaitingConversation({ ...key, flowSha256: "b".repeat(64) })).toEqual({ outcome: "changed" });
    expect(await rowsOf(key.runId)).toEqual([]);
  });

  it("never gives back an earlier question than the one the run waits at", async () => {
    const key = await seedRun({ taskId: "task-2" });
    await keep(key, { taskId: "task-1" });
    expect(await store.takeWaitingConversation(key)).toEqual({ outcome: "none" });
    await keep(key, { taskId: "task-1" });
    await keep(key, { taskId: "task-2", conversation: "the second question" });
    expect(await store.takeWaitingConversation(key)).toEqual({ outcome: "found", conversation: "the second question" });
  });

  it.each(["completed", "failed", "stopped"])("keeps nothing for a %s run", async (status) => {
    const key = await seedRun({ status });
    expect(await keep(key)).toBe(false);
    expect(await rowsOf(key.runId)).toEqual([]);
  });

  it.each(["failed", "stopped"] as const)("goes in the transaction that makes the run %s; a wait leaves it", async (to) => {
    const key = await seedRun();
    await keep(key);
    const authority = { orgId: ORG, can: () => true };
    await transitions.transitionRunStatus(key.runId, "running", "pending_approval", undefined, authority);
    expect(await rowsOf(key.runId)).toHaveLength(1);
    await transitions.transitionRunStatus(key.runId, "pending_approval", to, { error: "ended" }, authority);
    expect(await rowsOf(key.runId)).toEqual([]);
  });

  it("keeps the encrypted conversation of the exact stopped pause for its later answer", async () => {
    const taskId = `task-${randomUUID()}`; // unique across runs
    const key = await seedRun({ taskId });
    await keep(key, { taskId });
    const authority = { orgId: ORG, can: () => true };
    await transitions.transitionRunStatus(key.runId, "running", "pending_approval", { pauseTaskId: taskId }, authority);
    await transitions.transitionRunStatus(key.runId, "pending_approval", "stopped", undefined, authority);
    expect(await rowsOf(key.runId)).toHaveLength(1);
    await admin.query(`UPDATE ${RUNS} SET status = 'pending_approval' WHERE id = $1`, [key.runId]);
    expect(await store.takeWaitingConversation(key)).toEqual({ outcome: "found", conversation: TEXT });
    expect(await store.takeWaitingConversation(key)).toEqual({ outcome: "none" });
  });

  it("goes with its run", async () => {
    const key = await seedRun();
    await keep(key);
    await admin.query(`DELETE FROM ${RUNS} WHERE id = $1`, [key.runId]);
    expect(await rowsOf(key.runId)).toEqual([]);
  });

  it("past the longest age it is neither given back nor kept", async () => {
    const [old, young] = [await seedRun(), await seedRun()];
    const age = (runId: string, days: number) =>
      admin.query(`UPDATE ${TABLE} SET created_at = now() - make_interval(days => $2) WHERE run_id = $1`, [runId, days]);
    await keep(old);
    await age(old.runId, WAITING_CONVERSATION_MAX_AGE_DAYS + 1);
    expect(await store.takeWaitingConversation(old)).toEqual({ outcome: "none" });
    await keep(old);
    await age(old.runId, WAITING_CONVERSATION_MAX_AGE_DAYS + 1);
    await keep(young);
    await age(young.runId, WAITING_CONVERSATION_MAX_AGE_DAYS - 1);
    expect(await transitions.dropOldWaitingConversations()).toBe(1);
    expect(await rowsOf(old.runId)).toEqual([]);
    expect(await rowsOf(young.runId)).toHaveLength(1);
  });
});
