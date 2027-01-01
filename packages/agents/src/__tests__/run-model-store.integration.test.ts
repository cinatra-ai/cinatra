/**
 * cinatra#6978: a run keeps, per provider, the model of its first call. REAL store, real DDL.
 *
 * DB-gated: self-skips unless a real SUPABASE_DB_URL is provided. Run with:
 *   CINATRA_TEST_DB_URL=postgres://... pnpm --filter @cinatra-ai/agents test:integration run-model-store
 */
import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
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

describe.skipIf(!HAS_DB)("cinatra#6978: the model a run keeps", () => {
  const is = (model: string) => async () => model;
  const rowOf = async (id: string) => (await query(`SELECT models FROM ${T("agent_run_models")} WHERE run_id = $1`, [id])).rows;

  it("is the first one of each provider, for this run only", async () => {
    const id = await run();
    expect(await store.keepRunModel(id, "one", is("big-1"))).toBe("big-1");
    const newer = vi.fn(is("big-2"));
    expect(await store.keepRunModel(id, "one", newer)).toBe("big-1");
    expect(newer).not.toHaveBeenCalled();
    expect(await store.keepRunModel(id, "two", is("other-1"))).toBe("other-1");
    expect(await store.keepRunModel(id, "one", is("big-3"))).toBe("big-1");
    expect(await rowOf(id)).toEqual([{ models: { one: "big-1", two: "other-1" } }]);
    expect(await store.keepRunModel(await run(), "one", is("big-2"))).toBe("big-2");
  });

  it("is not made when the current default cannot be found", async () => {
    const id = await run();
    await expect(store.keepRunModel(id, "one", () => Promise.reject(new Error("made up")))).rejects.toThrow("made up");
    expect(await rowOf(id)).toEqual([]);
  });

  it("is one per provider for calls that arrive at once, and none is lost", async () => {
    // A lock on the table keeps every insert waiting until all calls have been sent; reads go on.
    const id = await run();
    const gate = new Client({ connectionString: DB_URL });
    await gate.connect();
    await gate.query("BEGIN");
    await gate.query(`LOCK TABLE ${T("agent_run_models")} IN SHARE MODE`);
    const providers = ["one", "two", "one", "one", "two"];
    const calls = providers.map((provider, i) => store.keepRunModel(id, provider, is(`${provider}-${i}`)));
    try {
      const until = Date.now() + 10_000;
      for (let waiting = 0; waiting < calls.length; ) {
        if (Date.now() > until) throw new Error(`only ${waiting} of ${calls.length} inserts reached the lock`);
        const { rows } = await gate.query(
          `SELECT count(*)::int AS n FROM pg_locks WHERE NOT granted AND relation = '${T("agent_run_models")}'::regclass`,
        );
        waiting = rows[0].n;
      }
    } finally {
      await gate.query("COMMIT");
      await gate.end();
    }
    const answers = await Promise.all(calls);
    const [{ models }] = await rowOf(id);
    expect(Object.keys(models).sort()).toEqual(["one", "two"]);
    expect(answers).toEqual(providers.map((provider) => models[provider]));
  });

  it("goes with its run", async () => {
    const id = await run();
    await store.keepRunModel(id, "one", is("big-1"));
    await query(`DELETE FROM ${T("agent_runs")} WHERE id = $1`, [id]);
    expect(await rowOf(id)).toEqual([]);
  });
});
