/**
 * cinatra#6978: a run keeps the provider and model of its first call. REAL store, real DDL.
 *
 * DB-gated: self-skips unless a real SUPABASE_DB_URL is provided. Run with:
 *   CINATRA_TEST_DB_URL=postgres://... pnpm --filter @cinatra-ai/agents test:integration run-model-store
 */
import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { Client } from "pg";

import { isPlaceholderDbUrl } from "@/lib/test-support/placeholder-db-url";

const TEST_SCHEMA = "cinatra_test_run_model_6978";
const DB_URL = process.env.SUPABASE_DB_URL ?? "";
const HAS_DB = DB_URL !== "" && !isPlaceholderDbUrl(DB_URL);
const T = (table: string) => `"${TEST_SCHEMA}"."${table}"`;

let store: typeof import("../run-model-store");
let dbMod: typeof import("../db");
const query = (text: string, values: unknown[] = []) => dbMod.agentBuilderPool.query(text, values);
const rowsOf = async (runId: string) =>
  (await query(`SELECT requested_provider, provider, model FROM ${T("agent_run_models")} WHERE run_id = $1 ORDER BY requested_provider`, [runId])).rows;

async function run() {
  const id = `run-${randomUUID()}`;
  await query(
    `INSERT INTO ${T("agent_templates")} (id, name, source_nl, compiled_plan, input_schema, approval_policy, package_name)
     VALUES ('made-up-agent', 'made-up-agent', '', '[]', '{}', '{}', '@made-up/agent') ON CONFLICT DO NOTHING`,
  );
  await query(
    `INSERT INTO ${T("agent_runs")} (id, template_id, org_id, status, input_params, run_by) VALUES ($1, 'made-up-agent', 'org-1', 'running', '{}', 'ann')`,
    [id],
  );
  return id;
}

beforeAll(async () => {
  if (!HAS_DB) return;
  process.env.SUPABASE_SCHEMA = TEST_SCHEMA;
  const admin = new Client({ connectionString: DB_URL });
  await admin.connect();
  await admin.query(`DROP SCHEMA IF EXISTS "${TEST_SCHEMA}" CASCADE`);
  await admin.query(`CREATE SCHEMA "${TEST_SCHEMA}"`);
  const { buildCreateStoreSchemaQueries } = await import("@/lib/drizzle-store");
  const { replayStoreSchema } = await import("@/lib/test-support/store-schema-replay");
  await replayStoreSchema(admin, buildCreateStoreSchemaQueries(TEST_SCHEMA));
  await admin.end();
  (globalThis as { __cinatraPostgresSchemaInitialized?: boolean }).__cinatraPostgresSchemaInitialized = true;
  dbMod = await import("../db");
  store = await import("../run-model-store");
}, 90_000);

afterAll(async () => {
  if (!HAS_DB) return;
  await dbMod?.agentBuilderPool?.end().catch(() => {});
  const admin = new Client({ connectionString: DB_URL });
  await admin.connect();
  await admin.query(`DROP SCHEMA IF EXISTS "${TEST_SCHEMA}" CASCADE`).catch(() => {});
  await admin.end().catch(() => {});
  delete (globalThis as { __cinatraPostgresSchemaInitialized?: boolean }).__cinatraPostgresSchemaInitialized;
});

describe.skipIf(!HAS_DB)("cinatra#6978: the model a run keeps", () => {
  it("is the one of its first call, also after a newer one is the default", async () => {
    const id = await run();
    expect(await store.readRunModel(id, null)).toBeNull();
    const first = { provider: "one", model: "big-1" };
    expect(await store.keepRunModel(id, null, first)).toEqual(first);
    expect(await store.keepRunModel(id, null, { provider: "two", model: "big-2" })).toEqual(first);
    expect(await store.readRunModel(id, null)).toEqual(first);
    // A run that starts later takes the default of its own first call.
    expect(await store.keepRunModel(await run(), null, { provider: "one", model: "big-2" })).toEqual({ provider: "one", model: "big-2" });
  });

  it("is one model for calls that arrive at once with different defaults", async () => {
    // A lock on the table keeps every insert waiting until all calls have been sent.
    const id = await run();
    const gate = new Client({ connectionString: DB_URL });
    await gate.connect();
    await gate.query("BEGIN");
    await gate.query(`LOCK TABLE ${T("agent_run_models")} IN SHARE MODE`);
    const calls = Array.from({ length: 6 }, (_, i) => store.keepRunModel(id, null, { provider: "one", model: `big-${i}` }));
    for (let waiting = 0; waiting < calls.length; ) {
      const { rows } = await gate.query(
        `SELECT count(*)::int AS n FROM pg_locks WHERE NOT granted AND relation = '${T("agent_run_models")}'::regclass`,
      );
      waiting = rows[0].n;
    }
    await gate.query("COMMIT");
    await gate.end();
    const answers = await Promise.all(calls);
    expect(new Set(answers.map((a) => a.model)).size).toBe(1);
    expect(await rowsOf(id)).toEqual([{ requested_provider: "", ...answers[0] }]);
  });

  it("is kept per requested provider, and one provider has one model in a run", async () => {
    const id = await run();
    await store.keepRunModel(id, null, { provider: "one", model: "big-1" });
    expect(await store.keepRunModel(id, "two", { provider: "two", model: "other-1" })).toEqual({ provider: "two", model: "other-1" });
    // A step names the provider that is also the default, after a newer model came out.
    expect(await store.keepRunModel(id, "one", { provider: "one", model: "big-2" })).toEqual({ provider: "one", model: "big-1" });
  });

  it("goes with its run", async () => {
    const id = await run();
    await store.keepRunModel(id, null, { provider: "one", model: "big-1" });
    await query(`DELETE FROM ${T("agent_runs")} WHERE id = $1`, [id]);
    expect(await rowsOf(id)).toEqual([]);
  });
});
