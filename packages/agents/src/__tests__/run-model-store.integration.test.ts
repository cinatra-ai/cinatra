/**
 * cinatra#6978: a run keeps the providers and models of its first calls. REAL store, real DDL.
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

describe.skipIf(!HAS_DB)("cinatra#6978: what a run keeps", () => {
  it("is the first value under each key, for this run only", async () => {
    const id = await run();
    expect(await store.readRunModels(id)).toEqual({ providers: {}, models: {} });
    expect(await store.keepForRun(id, { providers: { "/": "one" } })).toEqual({ providers: { "/": "one" }, models: {} });
    await store.keepForRun(id, { providers: { "/": "two" } });
    await store.keepForRun(id, { providers: { "two/": "two" } });
    await store.keepForRun(id, { models: { one: "big-1" } });
    const kept = { providers: { "/": "one", "two/": "two" }, models: { one: "big-1" } };
    expect(await store.keepForRun(id, { models: { one: "big-2" } })).toEqual(kept);
    expect(await store.readRunModels(id)).toEqual(kept);
    expect((await store.keepForRun(await run(), { models: { one: "big-2" } })).models).toEqual({ one: "big-2" });
  });

  it("is one value per key for calls that arrive at once, and none of them is lost", async () => {
    // A lock on the table keeps every insert waiting until all calls have been sent.
    const id = await run();
    const gate = new Client({ connectionString: DB_URL });
    await gate.connect();
    await gate.query("BEGIN");
    await gate.query(`LOCK TABLE ${T("agent_run_models")} IN SHARE MODE`);
    // A default request and one that names the provider, each with another default model, and another provider beside them.
    const calls = [
      store.keepForRun(id, { providers: { "/": "one" } }),
      store.keepForRun(id, { providers: { "one/": "one" } }),
      store.keepForRun(id, { models: { one: "big-1" } }),
      store.keepForRun(id, { models: { one: "big-2" } }),
      store.keepForRun(id, { models: { one: "big-3" } }),
      store.keepForRun(id, { models: { two: "other-1" } }),
    ];
    for (let waiting = 0; waiting < calls.length; ) {
      const { rows } = await gate.query(
        `SELECT count(*)::int AS n FROM pg_locks WHERE NOT granted AND relation = '${T("agent_run_models")}'::regclass`,
      );
      waiting = rows[0].n;
    }
    await gate.query("COMMIT");
    await gate.end();
    const answers = await Promise.all(calls);
    const model = answers[2]!.models.one;
    expect(answers.slice(2, 5).map((answer) => answer.models.one)).toEqual([model, model, model]);
    expect(await store.readRunModels(id)).toEqual({
      providers: { "/": "one", "one/": "one" },
      models: { one: model, two: "other-1" },
    });
  });

  it("goes with its run", async () => {
    const id = await run();
    await store.keepForRun(id, { models: { one: "big-1" } });
    await query(`DELETE FROM ${T("agent_runs")} WHERE id = $1`, [id]);
    expect((await query(`SELECT 1 FROM ${T("agent_run_models")} WHERE run_id = $1`, [id])).rows).toEqual([]);
  });
});
