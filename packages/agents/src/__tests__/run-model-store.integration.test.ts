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
  it("is the first provider of each request and the first model of each provider, for this run only", async () => {
    const id = await run();
    expect(await store.readRunModels(id)).toEqual({ providers: {}, models: {} });
    const first = { provider: "one", model: "big-1" };
    expect(await store.keepForRun(id, "/", first)).toEqual(first);
    // The default is a newer model, then another provider, whose model the run never used.
    expect(await store.keepForRun(id, "/", { provider: "one", model: "big-2" })).toEqual(first);
    expect(await store.keepForRun(id, "/", { provider: "two", model: "other-1" })).toEqual(first);
    // Another request leads to the same provider, and one to another provider.
    expect(await store.keepForRun(id, "one/", { provider: "one", model: "big-2" })).toEqual(first);
    const other = { provider: "two", model: "other-2" };
    expect(await store.keepForRun(id, "/native_mcp", other)).toEqual(other);
    expect(await store.readRunModels(id)).toEqual({
      providers: { "/": "one", "one/": "one", "/native_mcp": "two" },
      models: { one: "big-1", two: "other-2" },
    });
    const later = { provider: "one", model: "big-2" };
    expect(await store.keepForRun(await run(), "/", later)).toEqual(later);
  });

  it("is one choice for calls that arrive at once, and no choice is lost", async () => {
    // A lock on the table keeps every insert waiting until all calls have been sent.
    const id = await run();
    const gate = new Client({ connectionString: DB_URL });
    await gate.connect();
    await gate.query("BEGIN");
    await gate.query(`LOCK TABLE ${T("agent_run_models")} IN SHARE MODE`);
    // Default requests that find different defaults, and requests that name a provider, each with another model.
    const calls = [
      store.keepForRun(id, "/", { provider: "one", model: "big-1" }),
      store.keepForRun(id, "/", { provider: "two", model: "other-1" }),
      store.keepForRun(id, "/", { provider: "one", model: "big-2" }),
      store.keepForRun(id, "one/", { provider: "one", model: "big-3" }),
      store.keepForRun(id, "two/", { provider: "two", model: "other-2" }),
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
    const kept = await store.readRunModels(id);
    expect(Object.keys(kept.providers).sort()).toEqual(["/", "one/", "two/"]);
    const keptFor = (request: string) => {
      const provider = kept.providers[request]!;
      return { provider, model: kept.models[provider] };
    };
    expect(answers).toEqual(["/", "/", "/", "one/", "two/"].map(keptFor));
  });

  it("goes with its run", async () => {
    const id = await run();
    await store.keepForRun(id, "/", { provider: "one", model: "big-1" });
    await query(`DELETE FROM ${T("agent_runs")} WHERE id = $1`, [id]);
    expect((await query(`SELECT 1 FROM ${T("agent_run_models")} WHERE run_id = $1`, [id])).rows).toEqual([]);
  });
});
