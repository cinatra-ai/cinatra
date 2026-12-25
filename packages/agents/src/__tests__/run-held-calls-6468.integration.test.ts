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

/** A chat call of the same person, tool and connector as `call`. */
const chatCall = (over: object = {}) => ({
  toolName: "record_update", args: { id: "rec-1", name: "A made-up name" }, owner: OWNER, declaredOutward: true,
  surface: "chat", userId: USER, orgId: ORG, ...over,
});

async function chat(over: object = {}): Promise<string> {
  const parked = await store.parkPendingToolCall(chatCall(over));
  if (parked.outcome !== "parked") throw new Error(`not parked: ${parked.outcome}`);
  return parked.id;
}

/** The store's transaction with `change` run once it has begun: what a caller can do while the recording waits. */
const changedMeanwhile = (change: () => void) => ({
  transaction: async (fn: (tx: never) => Promise<never>) => {
    await admin.query("BEGIN");
    try {
      change();
      const result = await fn((async (text: string, values?: readonly unknown[]) =>
        (await admin.query(text, values ? [...values] : undefined)).rows) as never);
      await admin.query("COMMIT");
      return result;
    } catch (error) {
      await admin.query("ROLLBACK");
      throw error;
    }
  },
}) as never;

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

  it("is a row of its own for another step or another attempt, also under the same visit id", async () => {
    const runId = await seedRun();
    const [first, other] = await Promise.all([hold(runId), hold(runId, { stepId: "other_step" })]);
    expect(other).not.toBe(first);
    expect((await store.listPendingRunHolds({ runId, stepId: "write_step" })).map((h) => h.id)).toEqual([first]);
    expect((await store.listPendingRunHolds({ runId, stepId: "other_step" })).map((h) => h.id)).toEqual([other]);
    // The parts of the key never run into each other.
    expect(await hold(runId, { stepId: "a:b", stepCallId: "c" })).not.toBe(await hold(runId, { stepId: "a", stepCallId: "b:c" }));
    await admin.query(`UPDATE ${RUNS} SET execution_attempt_id = 'attempt-2' WHERE id = $1`, [runId]);
    const later = await hold(runId, { attemptId: "attempt-2" });
    expect(later).not.toBe(first);
    expect(await row(later)).toMatchObject({ run_attempt_id: "attempt-2", status: "pending" });
  });

  it("is a row of its own for another run of the same person", async () => {
    const [one, two] = [await seedRun(), await seedRun()];
    const [first, other] = [await hold(one), await hold(two)];
    expect(other).not.toBe(first);
    expect(await store.cancelRunStepCallHolds({ runId: one, stepId: "write_step", stepCallId: "visit-1" })).toBe(1);
    expect(await row(other)).toMatchObject({ status: "pending" });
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

  it("takes no place among the person's open chat confirmations, and they take none of the step's", async () => {
    const userId = `user-${randomUUID()}`;
    const runId = await seedRun();
    for (let n = 0; n < store.PENDING_CALL_CAP + 1; n++) await hold(runId, { userId, args: { n } });
    const cards: string[] = [];
    for (let n = 0; n < store.PENDING_CALL_CAP; n++) cards.push(await chat({ userId, args: { n } }));
    expect(await store.parkPendingToolCall(chatCall({ userId, args: { n: 99 } }))).toEqual({
      outcome: "cap_exceeded", pendingCount: store.PENDING_CALL_CAP });
    await hold(runId, { userId, args: { n: 99 } });
    expect((await store.listPendingCallsForViewer({ orgId: ORG, userId })).map((c) => c.id).sort()).toEqual([...cards].sort());
    expect(await store.listPendingRunHolds({ runId, stepId: "write_step" })).toHaveLength(store.PENDING_CALL_CAP + 2);
  });

  it("is reached by its id only together with its run; a chat call only without one", async () => {
    const runId = await seedRun();
    const id = await hold(runId);
    const card = await chat({ userId: `user-${randomUUID()}` });
    for (const [callId, wrong] of [[id, undefined], [id, await seedRun()], [card, runId]] as const) {
      expect(await store.readPendingCall(callId, undefined, { runId: wrong })).toBeNull();
      expect(await store.consumePendingCall(callId, { decidedBy: USER, runId: wrong })).toBeNull();
      expect(await store.denyPendingCall(callId, { decidedBy: USER, as: "denied", runId: wrong })).toBeNull();
    }
    expect(await row(id)).toMatchObject({ status: "pending", decided_by: null });
    expect(await store.readPendingCall(card)).toMatchObject({ id: card, status: "pending" });
    expect(await store.readPendingCall(id, undefined, { runId })).toMatchObject({ id, status: "pending" });
    expect(await store.consumePendingCall(id, { decidedBy: USER, runId })).toMatchObject({ id, status: "executing" });
    expect((await store.recordOutcome(id, { status: "executed" }))?.record).toMatchObject({ id, status: "executed", args: null });
    const denied = await hold(runId, { args: { n: 2 } });
    expect(await store.denyPendingCall(denied, { decidedBy: USER, as: "denied", runId })).toMatchObject({ status: "denied", args: null });
  });

  it("goes with the other old decided calls, and an old waiting one stays", async () => {
    const runId = await seedRun();
    const old = [await hold(runId, { args: { n: 1 } }), await chat({ userId: `user-${randomUUID()}` })];
    const waiting = await hold(runId, { args: { n: 2 } });
    await admin.query(`UPDATE ${HOLDS} SET status = 'cancelled', args = NULL, updated_at = now() - interval '5 years' WHERE id = ANY($1)`, [old]);
    await admin.query(`UPDATE ${HOLDS} SET updated_at = now() - interval '5 years' WHERE id = $1`, [waiting]);
    await hold(runId, { args: { n: 3 } });
    expect(await Promise.all(old.map(row))).toEqual([undefined, undefined]);
    expect(await row(waiting)).toMatchObject({ status: "pending" });
  });

  it("keeps the arguments, the registration and the context as they were when the call was made", async () => {
    const original = () => ({ id: "rec-1", at: new Date(0), nested: { list: [1] } }) as Record<string, unknown>;
    const expected = { id: "rec-1", at: "1970-01-01T00:00:00.000Z", nested: { list: [1] } };
    const roads: Array<[string, (args: Record<string, unknown>, change: () => void) => Promise<string>]> = [
      ["run", async (args, change) => {
        const input = call(await seedRun(), { args, context: { proof: "p" } });
        const deps = changedMeanwhile(() => {
          change();
          Object.assign(input.context!, { proof: "changed" });
          Object.assign(input, { toolName: "changed", inputSchema: {}, markings: {}, owner: { ...OWNER, version: "9.9.9" } });
        });
        const parked = await store.parkRunToolCall(input, deps);
        if (parked.outcome !== "parked") throw new Error(parked.outcome);
        expect(await row(parked.id)).toMatchObject({ tool_name: "record_update", context: { proof: "p" },
          tool_fingerprint: store.computeRunToolFingerprint({ name: "record_update", inputSchema: { type: "object" },
            markings: { title: "Update a record", readOnlyHint: false } }),
          target_fingerprint: store.computeOutwardTargetFingerprint(OWNER) });
        return parked.id;
      }],
      ["chat tool", async (args, change) => {
        const context = { proof: "p" };
        const input = chatCall({ userId: `user-${randomUUID()}`, args, context });
        const parked = await store.parkPendingToolCall(input, changedMeanwhile(() => { change(); context.proof = "changed"; }));
        if (parked.outcome !== "parked") throw new Error(parked.outcome);
        expect(await row(parked.id)).toMatchObject({ context: { proof: "p" } });
        return parked.id;
      }],
      ["chat connector", async (args, change) => {
        const parked = await store.parkPendingCall({ connectorKey: "made-up", instanceId: "i", serverId: "s", toolName: "record_update",
          args, endpointUrl: "https://example.test/", derivedClass: "destructive", surface: "chat",
          userId: `user-${randomUUID()}`, orgId: ORG }, changedMeanwhile(change));
        if (parked.outcome !== "parked") throw new Error(parked.outcome);
        return parked.id;
      }],
    ];
    for (const [road, park] of roads) {
      const args = original();
      const id = await park(args, () => { args.id = "x".repeat(60 * 1024); (args.nested as { list: number[] }).list.push(2); });
      const stored = (await row(id))!;
      expect(stored.args, road).toEqual(expected);
      expect({ hash: stored.args_hash, bytes: stored.args_bytes }, road).toEqual(store.computeArgsDigest(expected));
      expect(JSON.parse(stored.args_preview as string), road).toEqual(expected);
    }
  });

  it("is no card of the person's chat", async () => {
    await hold(await seedRun());
    expect(await store.listPendingCallsForViewer({ orgId: ORG, userId: USER })).toEqual([]);
  });

  it("closes with its visit when the step's request is sent again, and leaves another visit waiting", async () => {
    const runId = await seedRun();
    const first = await hold(runId);
    const other = await hold(runId, { stepCallId: "visit-2" });
    const otherStep = await hold(runId, { stepId: "other_step" });
    expect(await store.cancelRunStepCallHolds({ runId, stepId: "write_step", stepCallId: "visit-1" })).toBe(1);
    expect(await row(first)).toMatchObject({ status: "cancelled", args: null });
    expect((await store.listPendingRunHolds({ runId, stepId: "write_step" })).map((h) => h.id)).toEqual([other]);
    expect(await row(otherStep)).toMatchObject({ status: "pending" });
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
    const { pid } = (await recorder.query(`SELECT pg_backend_pid() AS pid`)).rows[0];
    try {
      // The recording holds the run and has written its row, but has not committed when the delete starts.
      let deleting: Promise<unknown> | undefined;
      const parked = await store.parkRunToolCall(call(runId), {
        transaction: async (fn) => {
          await recorder.query("BEGIN");
          const result = await fn(async (text, values) => (await recorder.query(text, values ? [...values] : undefined)).rows as never);
          deleting = remove(at);
          // The delete waits for this recording and for nothing else.
          await expect.poll(async () => (await admin.query(
            `SELECT query FROM pg_stat_activity WHERE pg_blocking_pids(pid) = ARRAY[$1::int]`, [pid])).rows.map((r) => r.query).join(),
            { timeout: 10_000 }).toContain("agent_runs");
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
