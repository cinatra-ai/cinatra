/**
 * cinatra#6472 — A RUN FILES ONE AGENT PROPOSAL, ON A REAL DATABASE.
 *
 * The filing step of a run takes the run's one claim before it files. The claim is bound to the run's current attempt
 * and source and to the step that calls the tool, one of two concurrent calls gets it, a restarted run does not get a
 * second one, and only the call that took it gives it back, whether or not the run still runs.
 *
 * DB-gated: self-skips unless a real SUPABASE_DB_URL is provided. Run with:
 *   CINATRA_TEST_DB_URL=postgres://user:pass@localhost:5432/db \
 *     pnpm --filter @cinatra-ai/agents test:integration author-proposal-once-per-run-6472
 */
// red-first-expect: claimRunCallOnce is not a function
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { randomUUID } from "node:crypto";
import { Client } from "pg";

import { isPlaceholderDbUrl } from "@/lib/test-support/placeholder-db-url";
import { endPublishDecisionSuite } from "./__fixtures__/publish-decision-suite-teardown";

const TEST_SCHEMA = "cinatra_test_author_once_6472";
const DB_URL = process.env.SUPABASE_DB_URL ?? "";
const PRIOR_SCHEMA = process.env.SUPABASE_SCHEMA;
const HAS_DB = DB_URL !== "" && !isPlaceholderDbUrl(DB_URL);
const S = `"${TEST_SCHEMA}"`;
const ORG = "org-6472-once";
const AUTHORITY = { orgId: ORG, can: () => true } as never;
const TOOL = "agent_creation_request_propose";
const ref = (id: string) => ({ $component_ref: id });
const FLOW = JSON.stringify({ component_type: "Flow", agentspec_version: "26.1.0", id: "flow", name: "flow",
  start_node: ref("start"), nodes: ["start", "propose", "other", "end"].map(ref), control_flow_connections: [],
  data_flow_connections: [], $referenced_components: {
    start: { component_type: "StartNode", id: "start", name: "start" },
    ...Object.fromEntries([["propose", TOOL], ["other", "trigger_config_set"]].map(([id, tool]) => [id, { component_type: "ApiNode",
      id, name: id, url: "{{CINATRA_BASE_URL}}/api/agents/passthrough", http_method: "POST", data: { tool, input: {} } }])),
    end: { component_type: "EndNode", id: "end", name: "end" } } });

let admin: Client;
let serde: typeof import("../agent-run-serde");
let store: typeof import("../run-action-decision-consumption");
let dbMod: typeof import("../db");

type Run = { id: string; ctx: string; attempt: string };
const policyOf = (ctx: string) => serde.createRunStepToolPolicy({ contextId: ctx, rawSource: FLOW });
async function seedRun(): Promise<Run> {
  const run = { id: `run-${randomUUID()}`, ctx: `ctx-${randomUUID()}`, attempt: randomUUID() };
  await admin.query(`INSERT INTO ${S}."agent_runs" (id, template_id, org_id, status, input_params, run_by, execution_attempt_id, a2a_context_id, execution_deadline_at)
    VALUES ($1, 'tpl-6472', $2, 'running', '{}', 'user-1', $3, $4, now() + interval '1 hour')`, [run.id, ORG, run.attempt, run.ctx]);
  await serde.bindRunStepToolPolicy({ orgId: ORG, runId: run.id, executionAttemptId: run.attempt, authority: AUTHORITY, policy: policyOf(run.ctx) });
  return run;
}
function claimOf(run: Run, over: { step?: string; attempt?: string; org?: string } = {}) {
  const { sourceSha256, executedSourceSha256, declarationSourceSha256 } = policyOf(run.ctx);
  return { orgId: over.org ?? ORG, runId: run.id, authority: AUTHORITY, toolName: TOOL, proof: { contextId: run.ctx,
    stepId: over.step ?? "propose", executionAttemptId: over.attempt ?? run.attempt, sourceSha256, executedSourceSha256, declarationSourceSha256 } };
}
const returnOf = (run: Run, claimId: string) => ({ orgId: ORG, runId: run.id, authority: AUTHORITY, toolName: TOOL, claimId });
const claims = async (run: Run) =>
  (await admin.query(`SELECT gate_id FROM ${S}."artifact_review_action_consumptions" WHERE run_id = $1`, [run.id])).rowCount;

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
  await admin.query(`INSERT INTO public."organization" (id, name, slug, "createdAt") VALUES ($1, $1, $1, now()) ON CONFLICT (id) DO NOTHING`, [ORG]);
  await admin.query(`INSERT INTO ${S}."agent_templates" (id, name, package_name, source_nl, compiled_plan, input_schema, output_schema, approval_policy, org_id)
    VALUES ('tpl-6472', 'Example author', '@example/author-agent', '', '[]', '{}', '{}', '{}', $1)`, [ORG]);
  serde = await import("../agent-run-serde");
  store = await import("../run-action-decision-consumption");
  dbMod = await import("../db");
}, 120_000);
afterAll(async () => {
  if (!HAS_DB) return;
  await endPublishDecisionSuite({ pool: dbMod?.agentBuilderPool, admin, dropSchemaSql: `DROP SCHEMA IF EXISTS ${S} CASCADE`, priorSchema: PRIOR_SCHEMA });
});

describe.skipIf(!HAS_DB)("cinatra#6472: a run's one filing", () => {
  it("is taken once: of two calls at once one gets it, and a later one is refused", async () => {
    const run = await seedRun();
    const both = await Promise.allSettled([1, 2].map(async () => store.claimRunCallOnce(claimOf(run))));
    expect(both.map((r) => r.status).sort()).toEqual(["fulfilled", "rejected"]);
    await expect(store.claimRunCallOnce(claimOf(run))).rejects.toMatchObject({ code: "run_call_already_made" });
    expect(await claims(run)).toBe(1);
    await expect(store.claimRunCallOnce(claimOf(await seedRun()))).resolves.toEqual(expect.any(String));
  });

  it("is not taken again by a later attempt of the same run", async () => {
    const run = await seedRun();
    await store.claimRunCallOnce(claimOf(run));
    const attempt = randomUUID();
    await admin.query(`UPDATE ${S}."agent_runs" SET execution_attempt_id = $2, reset_generation = 1 WHERE id = $1`, [run.id, attempt]);
    await serde.bindRunStepToolPolicy({ orgId: ORG, runId: run.id, executionAttemptId: attempt, authority: AUTHORITY, policy: policyOf(run.ctx) });
    await expect(store.claimRunCallOnce(claimOf(run, { attempt }))).rejects.toMatchObject({ code: "run_call_already_made" });
  });

  it("is refused to an earlier attempt, a stopped run, another organization and a step that calls another tool", async () => {
    const run = await seedRun();
    await expect(store.claimRunCallOnce(claimOf(run, { attempt: "attempt-old" }))).rejects.toMatchObject({ code: "action_run_source_stale" });
    await expect(store.claimRunCallOnce(claimOf(run, { step: "other" }))).rejects.toMatchObject({ code: "passthrough_step_tool_not_listed" });
    await expect(store.claimRunCallOnce(claimOf(run, { org: "org-other" }))).rejects.toMatchObject({ code: expect.any(String) });
    await admin.query(`UPDATE ${S}."agent_runs" SET status = 'stopped' WHERE id = $1`, [run.id]);
    await expect(store.claimRunCallOnce(claimOf(run))).rejects.toMatchObject({ code: "action_run_source_stale" });
    expect(await claims(run)).toBe(0);
  });

  it("is given back by the call that took it, and by no other", async () => {
    const [run, other] = [await seedRun(), await seedRun()];
    const claimId = await store.claimRunCallOnce(claimOf(run));
    const foreign = await store.claimRunCallOnce(claimOf(other));
    await store.returnRunCallOnce(returnOf(run, foreign));
    await store.returnRunCallOnce(returnOf(run, "claim-invented"));
    expect([await claims(run), await claims(other)]).toEqual([1, 1]);
    await store.returnRunCallOnce(returnOf(run, claimId));
    expect([await claims(run), await claims(other)]).toEqual([0, 1]);
    const next = await store.claimRunCallOnce(claimOf(run));
    // The first holder comes back late: the claim is the next call's now.
    await store.returnRunCallOnce(returnOf(run, claimId));
    expect(await claims(run)).toBe(1);
    expect(next).not.toBe(claimId);
  });

  it("is given back after the run stopped or passed its deadline, and the restarted attempt files", async () => {
    for (const ended of ["status = 'stopped'", "execution_deadline_at = now() - interval '1 minute'"]) {
      const run = await seedRun();
      const claimId = await store.claimRunCallOnce(claimOf(run));
      await admin.query(`UPDATE ${S}."agent_runs" SET ${ended} WHERE id = $1`, [run.id]);
      await store.returnRunCallOnce(returnOf(run, claimId));
      expect(await claims(run), ended).toBe(0);
      const attempt = randomUUID();
      await admin.query(`UPDATE ${S}."agent_runs" SET status = 'running', execution_attempt_id = $2, reset_generation = 1,
        execution_deadline_at = now() + interval '1 hour' WHERE id = $1`, [run.id, attempt]);
      await serde.bindRunStepToolPolicy({ orgId: ORG, runId: run.id, executionAttemptId: attempt, authority: AUTHORITY, policy: policyOf(run.ctx) });
      await expect(store.claimRunCallOnce(claimOf(run, { attempt })), ended).resolves.toEqual(expect.any(String));
    }
  });
});
