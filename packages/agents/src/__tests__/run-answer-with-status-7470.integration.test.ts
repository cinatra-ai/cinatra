import { randomUUID } from "node:crypto";
import { PgDatabase, PgTransaction } from "drizzle-orm/pg-core";
import { Client } from "pg";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { isPlaceholderDbUrl } from "@/lib/test-support/placeholder-db-url";
import { LIFECYCLE_REVIEW_ORCHESTRATION_ENV } from "@/lib/lifecycle/lifecycle-activation";

vi.mock("@/lib/background-jobs", () => ({ enqueueBackgroundJob: vi.fn(async () => undefined) }));
vi.mock("@/lib/artifacts/run-artifact-materializer", () => ({ materializeRunArtifacts: async () => [] }));
vi.mock("../skill-autosave", () => ({ runSkillAutosaveOnRunCompletion: async () => undefined }));
vi.mock("@cinatra-ai/agent-ui-protocol/server", async (orig) => ({
  ...await orig<typeof import("@cinatra-ai/agent-ui-protocol/server")>(),
  publishAgUiEvent: vi.fn(async () => undefined),
}));
vi.mock("@cinatra-ai/a2a", async (orig) => ({
  ...await orig<typeof import("@cinatra-ai/a2a")>(),
  expireRunStream: vi.fn(async () => undefined),
}));

const schema = `cinatra_test_run_answer_7470_${process.pid}`;
const url = process.env.SUPABASE_DB_URL ?? "";
const hasDb = url !== "" && !isPlaceholderDbUrl(url);
const orgId = "org-answer-7470";
const authority = { orgId, can: () => true };
let client: Client;
let hold: typeof import("../run-produced-review-hold");
let execution: typeof import("../execution");
let store: typeof import("../store");
let dbMod: typeof import("../db");

beforeAll(async () => {
  if (!hasDb) return;
  process.env.SUPABASE_SCHEMA = schema;
  process.env[LIFECYCLE_REVIEW_ORCHESTRATION_ENV] = "on";
  client = new Client({ connectionString: url });
  await client.connect();
  await client.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
  await client.query(`CREATE SCHEMA "${schema}"`);
  const { buildCreateStoreSchemaQueries } = await import("@/lib/drizzle-store");
  const { replayStoreSchema } = await import("@/lib/test-support/store-schema-replay");
  await replayStoreSchema(client, buildCreateStoreSchemaQueries(schema), { additionalHeads: ["DO $$ "] });
  await client.query(
    `INSERT INTO public."organization" (id, name, slug, "createdAt")
     VALUES ($1, $1, $1, now()) ON CONFLICT (id) DO NOTHING`, [orgId],
  );
  (globalThis as { __cinatraPostgresSchemaInitialized?: boolean }).__cinatraPostgresSchemaInitialized = true;
  dbMod = await import("../db");
  hold = await import("../run-produced-review-hold");
  store = await import("../store");
  execution = await import("../execution");
}, 120_000);

afterAll(async () => {
  if (!hasDb) return;
  await client.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
  await client.end();
  await dbMod?.agentBuilderPool.end();
});

async function seed() {
  const id = randomUUID();
  await client.query(
    `INSERT INTO "${schema}".agent_runs (id, template_id, org_id, status, input_params, run_by)
     VALUES ($1, $2, $3, 'running', '{}', 'user-7470')`, [id, randomUUID(), orgId],
  );
  await client.query(
    `INSERT INTO "${schema}".artifact_produced_outbox
       (event_id, org_id, artifact_id, representation_revision_id, event_kind, emitter,
        producer_run_id, origin_kind, destination_class, continuation_mode, status)
     VALUES ($1, $2, $3, $4, 'artifact_produced', 'createSemanticArtifact', $5,
             'agent_produced', 'none', 'async_effects_gated', 'pending')`,
    [randomUUID(), orgId, randomUUID(), randomUUID(), id],
  );
  return id;
}

async function settle(id: string) {
  await client.query(
    `UPDATE "${schema}".artifact_produced_outbox SET status = 'processed' WHERE producer_run_id = $1`, [id],
  );
}

async function parked(answer = "draft") {
  const runId = await seed();
  const result = await hold.holdRunForProducedReview({
    runId, orgId, fromStatus: "running", drain: async () => {},
    stepResults: [{ kind: "wayflow_response", output: answer }],
    withheld: { status: "completed", finalResponse: answer },
  }, authority);
  expect(result.held).toBe(true);
  await settle(runId);
  return runId;
}

async function check(id: string, status: string, answer?: string, sequence = 1) {
  expect((await store.readAgentRunById(id))?.status).toBe(status);
  const { rows } = await client.query(
    `SELECT sequence, content FROM "${schema}".agent_run_messages WHERE run_id = $1 AND message_type = 'final'`, [id],
  );
  expect(rows).toEqual(answer === undefined ? [] : [{ sequence, content: answer }]);
}

// The second release queues behind the first on the org lock.
async function waitForBlocked(count: number, pending: Promise<unknown>) {
  let finished = false;
  void pending.then(() => { finished = true; }, () => { finished = true; });
  const deadline = Date.now() + 8_000;
  do {
    if (finished) {
      await pending;
      expect.fail("Writer finished before blocking");
    }
    const { rows } = await client.query(`
      WITH RECURSIVE blocked(pid) AS (
        SELECT pg_backend_pid()
        UNION
        SELECT l.pid FROM pg_locks l JOIN blocked b ON b.pid = ANY(pg_blocking_pids(l.pid))
        WHERE NOT l.granted
      ) SELECT pid FROM blocked WHERE pid <> pg_backend_pid()`);
    if (rows.length === count) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  } while (Date.now() < deadline);
  throw new Error(`Expected ${count} blocked writers`);
}

async function race<T>(id: string, start: () => Promise<T>, stop: boolean) {
  await client.query("BEGIN");
  try {
    await client.query(`SELECT id FROM "${schema}".agent_runs WHERE id = $1 FOR NO KEY UPDATE`, [id]);
    const pending = start();
    await waitForBlocked(stop ? 1 : 2, pending);
    if (stop) await client.query(`UPDATE "${schema}".agent_runs SET status = 'stopped' WHERE id = $1`, [id]);
    await client.query("COMMIT");
    return pending;
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  }
}

// Two writers outside a transaction both look for an answer before one writes; the second then reads its number.
function spreadWriters(id: string) {
  type Select = (this: unknown, fields?: unknown) => { from: (table: unknown) => { where: (by: unknown) => Promise<unknown> } };
  const select = PgDatabase.prototype.select as unknown as Select;
  let readers = 0;
  const until = async (ready: () => boolean | Promise<boolean>) => {
    const deadline = Date.now() + 5_000;
    while (!(await ready()) && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 5));
  };
  const written = async () => (await client.query(
    `SELECT 1 FROM "${schema}".agent_run_messages WHERE run_id = $1 AND message_type = 'final'`, [id],
  )).rows.length > 0;
  return vi.spyOn(PgDatabase.prototype, "select").mockImplementation(function (this: unknown, fields?: Record<string, unknown>) {
    if (this instanceof PgTransaction || !fields || !("highWater" in fields)) return select.call(this, fields);
    const mine = ++readers;
    return { from: (table: unknown) => ({ where: async (by: unknown) => {
      await until(mine === 1 ? () => readers > 1 : written);
      return select.call(this, fields).from(table).where(by);
    } }) };
  } as never);
}

async function failedPark(text: string) {
  const runId = await seed();
  const run = (await store.readAgentRunById(runId))!;
  await client.query(`ALTER TABLE "${schema}".agent_runs ADD CONSTRAINT refuse_park
    CHECK (status <> 'pending_approval') NOT VALID`);
  try {
    const error = await execution.handleWayflowTaskState({
      runId, run, fromStatus: "running", authority,
      task: {
        id: randomUUID(), status: { state: "completed" },
        history: [{ role: "agent", parts: [{ kind: "text", text }] }],
      },
    }).catch((err: unknown) => err);
    if (!(error instanceof execution.ProducedReviewHoldUnpersistedError)) {
      throw error ?? new Error("Expected failed park");
    }
    await settle(runId);
    return { runId, run: { orgId, status: "running" as const }, authority, recovery: error.recovery };
  } finally {
    await client.query(`ALTER TABLE "${schema}".agent_runs DROP CONSTRAINT refuse_park`);
  }
}

describe.skipIf(!hasDb)("run answers", () => {
  it("releases once", async () => {
    const id = await parked();
    const spy = spreadWriters(id);
    try {
      const results = await race(id, () => Promise.all([
        hold.releaseHeldRun(id, authority), hold.releaseHeldRun(id, authority),
      ]), false);
      expect(results.filter((r) => r.released)).toHaveLength(1);
      await check(id, "completed", "draft");
    } finally {
      spy.mockRestore();
    }
  }, 20_000);

  it("stops before release", async () => {
    const id = await parked();
    const result = await race(id, () => hold.releaseHeldRun(id, authority), true);
    expect(result).toEqual({ released: false, reason: "stale-from-status" });
    await check(id, "stopped");
  }, 20_000);

  it("recovers 100 KB", async () => {
    const text = "x".repeat(100 * 1024);
    const args = await failedPark(text);
    expect(Buffer.byteLength(JSON.stringify(args.recovery))).toBeLessThan(execution.PRODUCED_REVIEW_RECOVERY_PAYLOAD_MAX_BYTES);
    expect(args.recovery.withheld).not.toHaveProperty("finalResponse");
    expect(args.recovery.stepResults?.[0]).toMatchObject({ kind: "wayflow_response", output: text });
    await execution.recoverProducedReviewHold(args);
    await check(args.runId, "completed", text);
  }, 20_000);

  it("stops before recovery", async () => {
    const args = await failedPark("draft");
    await race(args.runId, () => execution.recoverProducedReviewHold(args), true);
    await check(args.runId, "stopped");
  }, 20_000);

  it("retries after a window message", async () => {
    const { appendRunWindowMessage } = await import("../run-window-conversation-store");
    const id = await parked("retry");
    await client.query(`
      CREATE FUNCTION "${schema}".wait_for_window() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN
        PERFORM pg_advisory_xact_lock(hashtext(NEW.run_id));
        RETURN NEW;
      END; $$;
      CREATE TRIGGER wait_for_window BEFORE INSERT ON "${schema}".agent_run_messages
        FOR EACH ROW WHEN (NEW.message_type = 'final' AND NEW.content = 'retry')
        EXECUTE FUNCTION "${schema}".wait_for_window()`);
    await client.query("BEGIN");
    let release: ReturnType<typeof hold.releaseHeldRun>;
    try {
      await client.query("SELECT pg_advisory_xact_lock(hashtext($1))", [id]);
      release = hold.releaseHeldRun(id, authority);
      await waitForBlocked(1, release);
      const window = await appendRunWindowMessage({ runId: id, surface: "run-page", role: "user", text: "hello" });
      expect(window.sequence).toBe(1);
    } finally {
      await client.query("ROLLBACK");
    }
    expect((await release).released).toBe(true);
    await check(id, "completed", "retry", 2);
  }, 20_000);

  it("completes despite a failed insert", async () => {
    const id = await parked("private words");
    const warned = vi.spyOn(console, "warn").mockImplementation(() => {});
    await client.query(`ALTER TABLE "${schema}".agent_run_messages ADD CONSTRAINT refuse_final
      CHECK (message_type <> 'final') NOT VALID`);
    try {
      expect((await hold.releaseHeldRun(id, authority)).released).toBe(true);
      await check(id, "completed");
      const logged = warned.mock.calls.flat().map(String).join(" ");
      expect(warned).toHaveBeenCalledWith(
        "[run-final-response-receipt] run=%s could not store the answer: %s", id, "23514",
      );
      expect(logged).not.toContain("private words");
    } finally {
      warned.mockRestore();
      await client.query(`ALTER TABLE "${schema}".agent_run_messages DROP CONSTRAINT refuse_final`);
    }
  });
});
