/**
 * cinatra#6468: the held calls of an agent run, against a real Postgres and the canonical bootstrap DDL: what a held
 * call records, its limits, and that every end of a run closes the calls that still wait.
 *
 * DB-gated: self-skips unless a real SUPABASE_DB_URL is provided. Run with:
 *   CINATRA_TEST_DB_URL=postgres://postgres:postgres@localhost:5634/postgres \
 *     pnpm --filter @cinatra-ai/agents test:integration run-held-calls-6468
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { randomUUID } from "node:crypto";
import { Client } from "pg";

import { isPlaceholderDbUrl } from "@/lib/test-support/placeholder-db-url";
import { TERMINAL_RUN_STATUSES, __LEGAL_TRANSITIONS__ } from "../run-status";
import type { AgentRunStatus } from "../run-status";
import { endPublishDecisionSuite } from "./__fixtures__/publish-decision-suite-teardown";

const TEST_SCHEMA = "cinatra_test_run_held_calls_6468";
const DB_URL = process.env.SUPABASE_DB_URL ?? "";
const PRIOR_SCHEMA = process.env.SUPABASE_SCHEMA;
const HAS_DB = DB_URL !== "" && !isPlaceholderDbUrl(DB_URL);
const HOLDS = `"${TEST_SCHEMA}"."connector_instance_pending_call"`;
const RUNS = `"${TEST_SCHEMA}"."agent_runs"`;
const ORG = "org-6468";
const USER = "user-6468";
const ATTEMPT = "attempt-1";
const OWNER = { kind: "extension", packageName: "@acme/made-up-connector", version: "1.2.0", name: "record_update" };

let store: typeof import("@/lib/connector-instance-pending-call-store");
let transitions: typeof import("../run-transition");
let dbMod: typeof import("../db");
let admin: Client;

const authority = { orgId: ORG, can: () => true } as never;

async function seedRun(over: { status?: string; templateId?: string } = {}): Promise<string> {
  const id = `run-${randomUUID()}`;
  await admin.query(
    `INSERT INTO ${RUNS} (id, template_id, org_id, status, input_params, execution_attempt_id) VALUES ($1, $2, $3, $4, '{}', $5)`,
    [id, over.templateId ?? `tpl-${randomUUID()}`, ORG, over.status ?? "running", ATTEMPT]);
  return id;
}

type ParkInput = Parameters<typeof store.parkRunToolCall>[0];
const call = (runId: string, over: Partial<ParkInput> = {}): ParkInput => ({
  runId, stepId: "write_step", stepCallId: "visit-1", attemptId: ATTEMPT, toolName: "record_update",
  args: { id: "rec-1", name: "A made-up name" }, owner: OWNER, inputSchema: { type: "object" },
  markings: { title: "Update a record", readOnlyHint: false }, userId: USER, orgId: ORG, ...over,
});

async function hold(runId: string, over: Partial<ParkInput> = {}): Promise<string> {
  const parked = await store.parkRunToolCall(call(runId, over));
  if (parked.outcome !== "parked") throw new Error(`not parked: ${parked.outcome}`);
  return parked.id;
}

async function row(id: string): Promise<Record<string, unknown> | undefined> {
  return (await admin.query(`SELECT * FROM ${HOLDS} WHERE id = $1`, [id])).rows[0];
}

beforeAll(async () => {
  if (!HAS_DB) return;
  process.env.SUPABASE_SCHEMA = TEST_SCHEMA;
  admin = new Client({ connectionString: DB_URL });
  await admin.connect();
  await admin.query(`DROP SCHEMA IF EXISTS "${TEST_SCHEMA}" CASCADE`);
  await admin.query(`CREATE SCHEMA "${TEST_SCHEMA}"`);
  const { buildCreateStoreSchemaQueries } = await import("@/lib/drizzle-store");
  const { replayStoreSchema } = await import("@/lib/test-support/store-schema-replay");
  await replayStoreSchema(admin, buildCreateStoreSchemaQueries(TEST_SCHEMA));
  (globalThis as { __cinatraPostgresSchemaInitialized?: boolean }).__cinatraPostgresSchemaInitialized = true;
  await admin.query(`INSERT INTO public."organization" (id, name, slug, "createdAt") VALUES ($1, $1, $1, now()) ON CONFLICT (id) DO NOTHING`, [ORG]);
  store = await import("@/lib/connector-instance-pending-call-store");
  dbMod = await import("../db");
  transitions = await import("../run-transition");
}, 90_000);

afterAll(async () => {
  if (!HAS_DB) return;
  await endPublishDecisionSuite({
    pool: dbMod?.agentBuilderPool,
    admin,
    dropSchemaSql: `DROP SCHEMA IF EXISTS "${TEST_SCHEMA}" CASCADE`,
    priorSchema: PRIOR_SCHEMA,
  });
});

describe.skipIf(!HAS_DB)("a held call of an agent run", () => {
  it("records its run, step, call, tool, arguments, registration and attempt, and waits without end", async () => {
    const runId = await seedRun();
    const id = await hold(runId);
    const [held] = await store.listPendingRunHolds({ runId, stepId: "write_step" });
    expect(held).toMatchObject({
      id, toolName: "record_update", args: { id: "rec-1", name: "A made-up name" }, status: "pending",
      surface: "agent_run", callKind: "tool", connectorKey: OWNER.packageName, expiresAt: null,
      targetFingerprint: store.computeOutwardTargetFingerprint(OWNER),
      run: { runId, stepId: "write_step", stepCallId: "visit-1", attemptId: ATTEMPT, generation: 0 },
    });
    expect(held!.toolFingerprint).toBe(store.computeRunToolFingerprint({
      name: "record_update", inputSchema: { type: "object" }, markings: { title: "Update a record", readOnlyHint: false } }));
  });

  it("is one row for the same call twice in one visit, and a new row for another visit of the step", async () => {
    const runId = await seedRun();
    const first = await hold(runId);
    expect(await store.parkRunToolCall(call(runId))).toEqual({ outcome: "parked", id: first, reused: true });
    expect(await hold(runId, { stepCallId: "visit-2" })).not.toBe(first);
  });

  it("is one row when the same call arrives twice at the same time", async () => {
    const runId = await seedRun();
    const both = await Promise.all([store.parkRunToolCall(call(runId)), store.parkRunToolCall(call(runId))]);
    expect(new Set(both.map((r) => (r.outcome === "parked" ? r.id : r.outcome))).size).toBe(1);
    expect(await store.listPendingRunHolds({ runId, stepId: "write_step" })).toHaveLength(1);
  });

  it("lists fifty calls of one step in the order they were made and refuses the next one; another step has its own fifty", async () => {
    const runId = await seedRun();
    const ids: string[] = [];
    for (let n = 0; n < 50; n++) ids.push(await hold(runId, { args: { n } }));
    expect((await store.listPendingRunHolds({ runId, stepId: "write_step" })).map((h) => h.id)).toEqual(ids);
    expect(await store.parkRunToolCall(call(runId, { args: { n: 50 } }))).toEqual({ outcome: "cap_exceeded", pendingCount: 50 });
    await hold(runId, { stepId: "other_step", args: { n: 50 } });
  });

  it("refuses arguments that the step's card could not show in full, counted over the whole step", async () => {
    const runId = await seedRun();
    const text = "x".repeat(30 * 1024);
    await hold(runId, { args: { text } });
    expect((await store.parkRunToolCall(call(runId, { args: { text: `${text}y` } }))).outcome).toBe("args_too_large");
    expect((await store.parkRunToolCall(call(runId, { args: { text: text + text } }))).outcome).toBe("args_too_large");
    expect(await store.listPendingRunHolds({ runId, stepId: "write_step" })).toHaveLength(1);
  });

  it("counts and keeps an argument named __proto__ like any other", async () => {
    const runId = await seedRun();
    const parse = (text: string) => JSON.parse(text) as Record<string, unknown>;
    const big = parse(`{"__proto__": {"text": "${"x".repeat(60 * 1024)}"}}`);
    expect((await store.parkRunToolCall(call(runId, { args: big }))).outcome).toBe("args_too_large");
    const text = '{"nested": {"__proto__": [1]}, "__proto__": {"text": "a made-up text"}}';
    const id = await hold(runId, { args: parse(text) });
    expect(await hold(runId, { args: {} })).not.toBe(id);
    expect(await hold(runId, { args: { nested: {} } })).not.toBe(id);
    const { rows } = await admin.query(`SELECT args::text AS args, args_bytes, args_preview FROM ${HOLDS} WHERE id = $1`, [id]);
    expect(rows[0].args).toBe('{"nested": {"__proto__": [1]}, "__proto__": {"text": "a made-up text"}}');
    expect(rows[0].args_bytes).toBe(Buffer.byteLength(JSON.stringify(parse(text))));
    expect(rows[0].args_preview).toContain("a made-up text");
  });

  it.each([
    ["a run that does not run", { status: "pending_approval" }, {}],
    ["another attempt", {}, { attemptId: "attempt-0" }],
    ["another organization", {}, { orgId: "org-other" }],
  ])("writes nothing for %s", async (_name, run, over) => {
    const runId = await seedRun(run);
    expect(await store.parkRunToolCall(call(runId, over))).toEqual({ outcome: "run_not_running" });
    expect((await admin.query(`SELECT 1 FROM ${HOLDS} WHERE run_id = $1`, [runId])).rowCount).toBe(0);
  });

  it("is no card of the person's chat", async () => {
    await hold(await seedRun());
    expect(await store.listPendingCallsForViewer({ orgId: ORG, userId: USER })).toEqual([]);
  });

  it("closes with its visit when the step's request is sent again, and leaves another visit waiting", async () => {
    const runId = await seedRun();
    const first = await hold(runId);
    const other = await hold(runId, { stepCallId: "visit-2" });
    expect(await store.cancelRunStepCallHolds({ runId, stepCallId: "visit-1" })).toBe(1);
    expect(await row(first)).toMatchObject({ status: "cancelled", args: null });
    expect((await store.listPendingRunHolds({ runId, stepId: "write_step" })).map((h) => h.id)).toEqual([other]);
  });
});

const TERMINAL_EDGES = [...__LEGAL_TRANSITIONS__]
  .map((edge) => edge.split("->") as [AgentRunStatus, AgentRunStatus])
  .filter(([, to]) => TERMINAL_RUN_STATUSES.has(to));

describe.skipIf(!HAS_DB)("the end of a run closes its waiting calls", () => {
  it("reads the edges from the product's own list", () => {
    expect(TERMINAL_EDGES.length).toBeGreaterThan(10);
    expect(new Set(TERMINAL_EDGES.map(([, to]) => to))).toEqual(TERMINAL_RUN_STATUSES);
  });

  /** A run with one waiting call, moved to `from` as a stored row; another run's waiting call beside it. */
  async function waitingAt(from: string): Promise<{ runId: string; id: string; bystander: string }> {
    const runId = await seedRun();
    const id = await hold(runId);
    await admin.query(`UPDATE ${RUNS} SET status = $2 WHERE id = $1`, [runId, from]);
    return { runId, id, bystander: await hold(await seedRun()) };
  }
  async function expectClosed(ids: { id: string; bystander: string }): Promise<void> {
    expect(await row(ids.id)).toMatchObject({ status: "cancelled", args: null });
    expect(await row(ids.bystander)).toMatchObject({ status: "pending" });
  }

  it.each(TERMINAL_EDGES)("%s to %s", async (from, to) => {
    const at = await waitingAt(from);
    await transitions.transitionRunStatus(at.runId, from, to, { completedAt: new Date() }, authority);
    await expectClosed(at);
  });

  it("running to completed with the output captured", async () => {
    const at = await waitingAt("running");
    await transitions.transitionRunStatus(at.runId, "running", "completed", {
      completedAt: new Date(),
      derivationOutbox: { orgId: ORG, templateId: "tpl", packageVersion: null, createdBy: null, content: "done", contentIsJson: false, contentHash: "h" },
    }, authority);
    await expectClosed(at);
  });

  it("the retry's reset, failed to pending_input", async () => {
    const at = await waitingAt("failed");
    await transitions.transitionRunStatus(at.runId, "failed", "pending_input", { resetGeneration: 0 }, authority);
    await expectClosed(at);
  });

  it("the settle of an expired archive lease", async () => {
    const org = `org-6468-${randomUUID()}`;
    await admin.query(`INSERT INTO public."organization" (id, name, slug, "createdAt", "archivedAt", "archiveEpoch") VALUES ($1, $1, $1, now(), now(), 1)`, [org]);
    const at = await waitingAt("running");
    await admin.query(`UPDATE ${RUNS} SET org_id = $2 WHERE id = $1`, [at.runId, org]);
    await admin.query(
      `INSERT INTO "${TEST_SCHEMA}"."org_archive_lease" (org_id, archive_epoch, run_id, execution_attempt_id, acquired_at, expires_at)
       VALUES ($1, 1, $2, $3, now(), now() - interval '1 minute')`, [org, at.runId, ATTEMPT]);
    try {
      expect(await transitions.finalizeExpiredLeaseRun(org, at.runId)).toMatchObject({ outcome: "settled", won: true });
      await expectClosed(at);
    } finally {
      await admin.query(`DELETE FROM public."organization" WHERE id = $1`, [org]);
    }
  });

  it("a pause for a person leaves the call waiting", async () => {
    const at = await waitingAt("running");
    await transitions.transitionRunStatus(at.runId, "running", "pending_approval", {}, authority);
    expect(await row(at.id)).toMatchObject({ status: "pending" });
  });

  it("a call that is being recorded while the run is stopped is closed too, or never written", async () => {
    for (let n = 0; n < 10; n++) {
      const runId = await seedRun();
      await Promise.all([
        store.parkRunToolCall(call(runId)),
        transitions.transitionRunStatus(runId, "running", "stopped", { completedAt: new Date() }, authority),
      ]);
      const { rows } = await admin.query(`SELECT status FROM ${HOLDS} WHERE run_id = $1`, [runId]);
      expect(rows.filter((r: { status: string }) => r.status === "pending")).toEqual([]);
    }
  });

  it("the force delete of an agent's runs deletes their calls and no other", async () => {
    const templateId = `tpl-${randomUUID()}`;
    const id = await hold(await seedRun({ templateId }));
    const bystander = await hold(await seedRun());
    const { removeReferencingRunRows } = await import("../store-force-delete-runs");
    await removeReferencingRunRows(templateId);
    expect(await row(id)).toBeUndefined();
    expect(await row(bystander)).toBeDefined();
  });

  async function seedTemplate(): Promise<{ templateId: string; packageName: string }> {
    const templateId = `tpl-${randomUUID()}`;
    const packageName = `@acme/made-up-${randomUUID()}`;
    await admin.query(
      `INSERT INTO "${TEST_SCHEMA}"."agent_templates" (id, name, source_nl, compiled_plan, input_schema, approval_policy, package_name) VALUES ($1, 'Made up', '', '[]', '{}', '{}', $2)`,
      [templateId, packageName]);
    return { templateId, packageName };
  }

  it("the purge of an agent package deletes its runs' calls", async () => {
    const { templateId, packageName } = await seedTemplate();
    const id = await hold(await seedRun({ templateId }));
    const { purgeAgentTemplateAtomic } = await import("../store");
    expect(await purgeAgentTemplateAtomic(packageName)).toMatchObject({ deleted: true });
    expect(await row(id)).toBeUndefined();
  });

  it.each([
    ["the force delete of an agent's runs", async (at: { templateId: string }) => {
      const { removeReferencingRunRows } = await import("../store-force-delete-runs");
      await removeReferencingRunRows(at.templateId);
    }],
    ["the purge of an agent package", async (at: { packageName: string }) => {
      const { purgeAgentTemplateAtomic } = await import("../store");
      await purgeAgentTemplateAtomic(at.packageName);
    }],
  ])("%s also deletes a call that is being recorded at the same moment", async (_name, remove) => {
    const at = await seedTemplate();
    const runId = await seedRun({ templateId: at.templateId });
    const recorder = new Client({ connectionString: DB_URL });
    await recorder.connect();
    try {
      // The recording holds the run and has written its row, but has not committed when the delete starts.
      let deleting: Promise<unknown> | undefined;
      const parked = await store.parkRunToolCall(call(runId), {
        transaction: async (fn) => {
          await recorder.query("BEGIN");
          const result = await fn(async (text, values) => (await recorder.query(text, values ? [...values] : undefined)).rows as never);
          deleting = remove(at);
          await expect.poll(async () => (await admin.query(`SELECT count(*)::int AS n FROM pg_locks WHERE NOT granted`)).rows[0].n,
            { timeout: 10_000 }).toBeGreaterThan(0);
          await recorder.query("COMMIT");
          return result;
        },
      });
      await deleting;
      if (parked.outcome !== "parked") throw new Error(`not parked: ${parked.outcome}`);
      expect((await admin.query(`SELECT 1 FROM ${RUNS} WHERE id = $1`, [runId])).rowCount).toBe(0);
      expect(await row(parked.id)).toBeUndefined();
    } finally {
      await recorder.end();
    }
  });
});
