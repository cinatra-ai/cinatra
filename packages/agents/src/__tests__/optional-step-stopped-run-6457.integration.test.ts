/**
 * cinatra#6457: a person stops a run while one of its optional steps runs, on a real database.
 *
 * The flow runtime goes on past the failure of a step declared optional only after the host recorded that failure
 * (answer 204); docker/wayflow/tests/test_optional_step_runtime.py shows that a refusal (403) ends the run there, with
 * a made-up host. This file shows the host's own answer: the real route, the signed step, the store, the run's bound
 * flow, and the Stop of agent_run_stop from its access check on. Doubles: the bridge
 * token check, the access of the person who stops, and the first running row of each run.
 * The flow is the loader's own output, docker/wayflow/tests/__fixtures__/optional-step-wrapped-6415.json: `read_site`,
 * then `use_child` with `child_read` inside, all declared optional.
 *
 * DB-gated: self-skips unless a real SUPABASE_DB_URL is provided. Run with:
 *   CINATRA_TEST_DB_URL=postgres://user:pass@localhost:5432/db \
 *     pnpm --filter @cinatra-ai/agents test:integration optional-step-stopped-run-6457
 */
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { createHmac, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import path from "node:path";
import { Client } from "pg";

import { isPlaceholderDbUrl } from "@/lib/test-support/placeholder-db-url";
import { endPublishDecisionSuite } from "./__fixtures__/publish-decision-suite-teardown";

vi.mock("@/lib/wayflow-bridge-auth", () => ({ isAuthorizedBridgeRequest: () => true }));

// A name of its own for each run: the end of the file drops only what this run made.
const TEST_SCHEMA = `cinatra_test_optional_stop_${randomUUID().slice(0, 8)}`;
const DB_URL = process.env.SUPABASE_DB_URL ?? "";
const PRIOR_SCHEMA = process.env.SUPABASE_SCHEMA;
const PRIOR_KEY = process.env.CINATRA_CONTEXT_ATTEST_KEY;
const HAS_DB = DB_URL !== "" && !isPlaceholderDbUrl(DB_URL);
const S = `"${TEST_SCHEMA}"`;
const ORG = `org-6457-stop-${randomUUID()}`;
const KEY = "step-attest-key-under-test";
const AUTHORITY = { orgId: ORG, can: () => true } as never;
const FLOW = JSON.stringify((JSON.parse(readFileSync(
  path.join(__dirname, "../../../../docker/wayflow/tests/__fixtures__/optional-step-wrapped-6415.json"), "utf8")) as { wrapped: unknown }).wrapped);
const RECORDED = { status: 204, error: null };
const NOT_RUNNING = { status: 403, error: "run_not_running" };

let admin: Client;
/** The organizations this suite wrote itself; the end deletes these rows and no other. */
let written: Array<{ id: string }> = [];
/** Drops the schema, once this suite has made it. */
let dropSchemaSql = "SELECT 1";
let serde: typeof import("../agent-run-serde");
let stop: typeof import("../run-resume-under-claim").stopRunRespectingPauseClaim;
let store: typeof import("../store");
let dbMod: typeof import("../db");
let POST: (req: Request) => Promise<Response>;

type Run = { id: string; ctx: string; attempt: string };
const policyOf = (run: Run) => serde.createRunStepToolPolicy({ contextId: run.ctx, rawSource: FLOW });
const bind = (run: Run) => serde.bindRunStepToolPolicy({ orgId: ORG, runId: run.id, executionAttemptId: run.attempt,
  authority: AUTHORITY, policy: policyOf(run) });

/** A run whose flow is dispatched and executes. */
async function startRun(): Promise<Run> {
  const run = { id: `run-${randomUUID()}`, ctx: `ctx-${randomUUID()}`, attempt: randomUUID() };
  await admin.query(`INSERT INTO ${S}."agent_runs" (id, template_id, org_id, status, input_params, execution_attempt_id, a2a_context_id, execution_deadline_at)
    VALUES ($1, 'tpl-6457-stop', $2, 'running', '{}', $3, $4, now() + interval '1 hour')`, [run.id, ORG, run.attempt, run.ctx]);
  await bind(run);
  return run;
}

type FailureKind = "could_not_run" | "reported_failure";
const CODE = "http_503";
const SENTENCE = "The step could not run.";

/** What the runtime sends when a call inside an optional step could not run: may the run go on? */
async function stepFails(run: Run, node: string, kind: FailureKind = "could_not_run"): Promise<{ status: number; error: string | null }> {
  const policy = policyOf(run);
  const expiry = Math.floor(Date.now() / 1000) + 300;
  const signed = createHmac("sha256", KEY).update(`s2\n${run.ctx}\n${node}\n${run.attempt}\n${policy.sourceSha256}\n` +
    `${policy.executedSourceSha256}\n${policy.declarationSourceSha256}\n${expiry}`).digest("hex");
  const res = await POST(new Request("http://localhost:3000/api/agents/optional-step-failure", {
    method: "POST",
    headers: {
      "content-type": "application/json", "x-cinatra-a2a-context-id": run.ctx, "x-cinatra-step-node": node,
      "x-cinatra-step-attestation": `s2:${expiry}:${signed}`, "x-cinatra-execution-attempt": run.attempt,
      "x-cinatra-raw-source": policy.sourceSha256, "x-cinatra-executed-source": policy.executedSourceSha256,
      "x-cinatra-declaration-source": policy.declarationSourceSha256,
    },
    body: JSON.stringify({ kind, code: CODE, sentence: SENTENCE }),
  }));
  return { status: res.status, error: res.status === 204 ? null : ((await res.json()) as { error: string }).error };
}

/** The host's check of a model step's call: does the run still run under this attempt and flow? */
const nextCallAllowed = (run: Run, node: string) => {
  const { sourceSha256, executedSourceSha256, declarationSourceSha256 } = policyOf(run);
  return serde.isRunExecutedSourceCurrent(run.id, ORG, { contextId: run.ctx, stepId: node, executionAttemptId: run.attempt,
    sourceSha256, executedSourceSha256, declarationSourceSha256 });
};

const personStops = (run: Run) => stop({ runId: run.id, fromStatus: "running", authority: AUTHORITY,
  readRun: () => store.readAgentRunById(run.id) });
const statusOf = async (run: Run) =>
  (await admin.query(`SELECT status FROM ${S}."agent_runs" WHERE id = $1`, [run.id])).rows[0]?.status as string;
/** The failures the run keeps, with every value the store writes but the row's own id and time. */
const recordedOf = async (run: Run) =>
  (await admin.query(`SELECT node_id, step_id, execution_attempt_id, org_id, kind, error_code, sentence
    FROM ${S}."agent_run_optional_step_failures" WHERE run_id = $1 ORDER BY node_id`, [run.id])).rows;
/** The row of one failure: the call that failed, and the optional step it belongs to. */
const failureOf = (run: Run, node: string, step = node, kind: FailureKind = "could_not_run") =>
  ({ node_id: node, step_id: step, execution_attempt_id: run.attempt, org_id: ORG, kind, error_code: CODE, sentence: SENTENCE });

/** The answer to the step's failure when `write` changes the run while the failure is being recorded. */
async function failsDuring(run: Run, write: string, values: string[] = []) {
  const other = new Client({ connectionString: DB_URL });
  await other.connect();
  try {
    // The change is written and not committed: the record reads the run as it was, then waits for it.
    await other.query("BEGIN");
    await other.query(`UPDATE ${S}."agent_runs" SET ${write} WHERE id = $1`, [run.id, ...values]);
    const answer = stepFails(run, "read_site");
    await vi.waitFor(async () => {
      const { rows } = await admin.query(`SELECT 1 FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock' AND query ILIKE $1`,
        [`%${TEST_SCHEMA}%for share%`]);
      expect(rows).toHaveLength(1);
    }, { timeout: 15_000, interval: 50 });
    await other.query("COMMIT");
    return await answer;
  } finally {
    await other.end();
  }
}

beforeAll(async () => {
  if (!HAS_DB) return;
  process.env.SUPABASE_SCHEMA = TEST_SCHEMA;
  process.env.CINATRA_CONTEXT_ATTEST_KEY = KEY;
  admin = new Client({ connectionString: DB_URL });
  await admin.connect();
  await admin.query(`CREATE SCHEMA ${S}`);
  dropSchemaSql = `DROP SCHEMA ${S} CASCADE`;
  const { buildCreateStoreSchemaQueries } = await import("@/lib/drizzle-store");
  const { replayStoreSchema } = await import("@/lib/test-support/store-schema-replay");
  await replayStoreSchema(admin, buildCreateStoreSchemaQueries(TEST_SCHEMA), { additionalHeads: ["DO $$ "] });
  (globalThis as { __cinatraPostgresSchemaInitialized?: boolean }).__cinatraPostgresSchemaInitialized = true;
  written = (await admin.query(`INSERT INTO public."organization" (id, name, slug, "createdAt") VALUES ($1, $1, $1, now()) RETURNING id`, [ORG])).rows;
  await admin.query(`INSERT INTO ${S}."agent_templates" (id, name, package_name, source_nl, compiled_plan, input_schema, output_schema, approval_policy, org_id)
    VALUES ('tpl-6457-stop', 'Example agent', '@example/optional-agent', '', '[]', '{}', '{}', '{}', $1)`, [ORG]);
  serde = await import("../agent-run-serde");
  store = await import("../store");
  dbMod = await import("../db");
  ({ stopRunRespectingPauseClaim: stop } = await import("../run-resume-under-claim"));
  ({ POST } = await import("@/app/api/agents/optional-step-failure/route"));
}, 120_000);

afterAll(async () => {
  if (!HAS_DB) return;
  if (PRIOR_KEY === undefined) delete process.env.CINATRA_CONTEXT_ATTEST_KEY;
  else process.env.CINATRA_CONTEXT_ATTEST_KEY = PRIOR_KEY;
  try {
    for (const { id } of written) await admin.query(`DELETE FROM public."organization" WHERE id = $1`, [id]);
  } finally {
    await endPublishDecisionSuite({ pool: dbMod?.agentBuilderPool, admin, dropSchemaSql, priorSchema: PRIOR_SCHEMA });
  }
});

describe.skipIf(!HAS_DB)("a person's Stop while an optional step runs", () => {
  it("nobody stops the run: the failed optional step is recorded and the next step may call", async () => {
    const run = await startRun();
    expect(await stepFails(run, "read_site")).toEqual(RECORDED);
    expect(await recordedOf(run)).toEqual([failureOf(run, "read_site")]);
    expect(await nextCallAllowed(run, "child_read")).toBe(true);
    // Only the step around the child tolerates a reported failure, so the failure belongs to that step.
    expect(await stepFails(run, "child_read", "reported_failure")).toEqual(RECORDED);
    expect(await recordedOf(run)).toEqual([failureOf(run, "child_read", "use_child", "reported_failure"), failureOf(run, "read_site")]);
    expect(await statusOf(run)).toBe("running");
  });

  it("the optional step fails after the Stop: the failure is not tolerated, no next step may call, and the run stays stopped", async () => {
    const run = await startRun();
    expect(await personStops(run)).toBeNull();
    expect(await stepFails(run, "read_site")).toEqual(NOT_RUNNING);
    expect(await recordedOf(run)).toEqual([]);
    expect(await nextCallAllowed(run, "child_read")).toBe(false);
    // The end the runtime reports later, whichever it is, does not replace the person's Stop.
    for (const late of ["failed", "completed"] as const) {
      await expect(store.transitionRunStatus(run.id, "running", late, undefined, AUTHORITY)).rejects.toMatchObject({ code: "stale_from_status" });
    }
    expect(await statusOf(run)).toBe("stopped");
  });

  it("the Stop lands while the failure is being recorded: the failure is not tolerated", async () => {
    const run = await startRun();
    expect(await failsDuring(run, "status = 'stopped'")).toEqual(NOT_RUNNING);
    expect(await recordedOf(run)).toEqual([]);
  });

  it("the run ends in another way while the failure is being recorded: the failure is not tolerated", async () => {
    const run = await startRun();
    expect(await failsDuring(run, "status = 'failed'")).toEqual(NOT_RUNNING);
    expect(await recordedOf(run)).toEqual([]);
  });

  it("the stopped run starts again while the failure is being recorded: the failure of the old attempt is not tolerated", async () => {
    const run = await startRun();
    expect(await failsDuring(run, "execution_attempt_id = $2", [randomUUID()])).toEqual(NOT_RUNNING);
    expect(await recordedOf(run)).toEqual([]);
  });

  it("the Stop lands after the failure was recorded: the next step may not call, and its own failure is not tolerated", async () => {
    const run = await startRun();
    expect(await stepFails(run, "read_site")).toEqual(RECORDED);
    expect(await personStops(run)).toBeNull();
    expect(await nextCallAllowed(run, "child_read")).toBe(false);
    expect(await stepFails(run, "child_read")).toEqual(NOT_RUNNING);
    expect(await recordedOf(run)).toEqual([failureOf(run, "read_site")]);
    expect(await statusOf(run)).toBe("stopped");
  });

  it("the stopped run is started again: a late failure of the stopped attempt is not tolerated, one of the new attempt is", async () => {
    const run = await startRun();
    expect(await personStops(run)).toBeNull();
    const again = { ...run, attempt: randomUUID() };
    await admin.query(`UPDATE ${S}."agent_runs" SET status = 'running', execution_attempt_id = $2 WHERE id = $1`, [run.id, again.attempt]);
    await bind(again);
    expect(await stepFails(run, "read_site")).toEqual(NOT_RUNNING);
    expect(await nextCallAllowed(run, "child_read")).toBe(false);
    expect(await recordedOf(run)).toEqual([]);
    expect(await stepFails(again, "read_site")).toEqual(RECORDED);
    expect(await recordedOf(run)).toEqual([failureOf(again, "read_site")]);
    expect(await nextCallAllowed(again, "child_read")).toBe(true);
  });
});
