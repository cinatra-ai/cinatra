/**
 * cinatra#6468: the held calls of an agent run, against a real Postgres and the canonical bootstrap DDL: what a held
 * call records, what makes two calls the same, its limits, and who reaches it.
 *
 * DB-gated: self-skips unless a real SUPABASE_DB_URL is provided. Run with:
 *   CINATRA_TEST_DB_URL=postgres://postgres:postgres@localhost:5634/postgres \
 *     pnpm --filter @cinatra-ai/agents test:integration run-held-calls-6468
 */
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { randomUUID } from "node:crypto";
import { Client } from "pg";

import { isPlaceholderDbUrl } from "@/lib/test-support/placeholder-db-url";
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
let dbMod: typeof import("../db");
let runs: typeof import("../store");
let admin: Client;

async function seedRun(over: { status?: string; templateId?: string; orgId?: string } = {}): Promise<string> {
  const id = `run-${randomUUID()}`;
  await admin.query(
    `INSERT INTO ${RUNS} (id, template_id, org_id, status, input_params, execution_attempt_id) VALUES ($1, $2, $3, $4, '{}', $5)`,
    [id, over.templateId ?? `tpl-${randomUUID()}`, over.orgId ?? ORG, over.status ?? "running", ATTEMPT]);
  return id;
}

type ParkInput = Parameters<typeof store.parkRunToolCall>[0];
type Visit = ParkInput["visit"];
const visitOf = (runId: string, over: Partial<Visit> = {}): Visit => ({
  orgId: ORG, runId, generation: 0, attemptId: ATTEMPT, stepId: "write_step", stepCallId: "visit-1", ...over,
});
const call = (runId: string, { visit, ...over }: Partial<Omit<ParkInput, "visit">> & { visit?: Partial<Visit> } = {}): ParkInput => ({
  visit: visitOf(runId, visit), toolName: "record_update",
  args: { id: "rec-1", name: "A made-up name" }, owner: OWNER, inputSchema: { type: "object" },
  markings: { title: "Update a record", readOnlyHint: false }, userId: USER, ...over,
});

async function hold(runId: string, over: Parameters<typeof call>[1] = {}): Promise<string> {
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

/** The ids of the run's waiting calls, in the order they were made. */
async function waiting(runId: string): Promise<string[]> {
  return (await admin.query(`SELECT id FROM ${HOLDS} WHERE run_id = $1 AND status = 'pending' ORDER BY created_at, id`, [runId]))
    .rows.map((r: { id: string }) => r.id);
}

/** For each part of a visit: a visit that differs in that part alone, its run running under it. */
const OTHER_VISIT: Record<keyof Visit, (runId: string) => Promise<Visit>> = {
  orgId: async (runId) => { await admin.query(`UPDATE ${RUNS} SET org_id = 'org-other' WHERE id = $1`, [runId]); return visitOf(runId, { orgId: "org-other" }); },
  runId: async () => visitOf(await seedRun()),
  generation: async (runId) => { await admin.query(`UPDATE ${RUNS} SET reset_generation = 1 WHERE id = $1`, [runId]); return visitOf(runId, { generation: 1 }); },
  attemptId: async (runId) => { await admin.query(`UPDATE ${RUNS} SET execution_attempt_id = 'attempt-2' WHERE id = $1`, [runId]); return visitOf(runId, { attemptId: "attempt-2" }); },
  stepId: async (runId) => visitOf(runId, { stepId: "other_step" }),
  stepCallId: async (runId) => visitOf(runId, { stepCallId: "visit-2" }),
};
const VISIT_PARTS = Object.keys(OTHER_VISIT) as Array<keyof Visit>;

const AUTHORITY = { orgId: ORG, can: () => true } as never;
type EndMeta = Parameters<typeof runs.transitionRunStatus>[3];
const end = (runId: string, to: "stopped" | "failed" | "completed", meta: EndMeta = {}) =>
  runs.transitionRunStatus(runId, "running", to, { completedAt: new Date(), ...meta }, AUTHORITY);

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
  runs = await import("../store");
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
    const held = await store.readPendingCall(id, undefined, { runId });
    expect(held).toMatchObject({
      id, toolName: "record_update", args: { id: "rec-1", name: "A made-up name" }, status: "pending",
      surface: "agent_run", callKind: "tool", connectorKey: OWNER.packageName, expiresAt: null,
      targetFingerprint: store.computeOutwardTargetFingerprint(OWNER),
      run: visitOf(runId),
    });
    expect(held!.toolFingerprint).toBe(store.computeRunToolFingerprint({
      name: "record_update", inputSchema: { type: "object" }, markings: { title: "Update a record", readOnlyHint: false } }));
  });

  it("is one row for the same call twice in one visit, one after the other and at the same time", async () => {
    const runId = await seedRun();
    const both = await Promise.all([store.parkRunToolCall(call(runId)), store.parkRunToolCall(call(runId))]);
    expect(new Set(both.map((r) => (r.outcome === "parked" ? r.id : r.outcome))).size).toBe(1);
    const [id] = await waiting(runId);
    expect(await store.parkRunToolCall(call(runId))).toEqual({ outcome: "parked", id, reused: true });
    expect(await waiting(runId)).toEqual([id]);
  });

  it.each(VISIT_PARTS)("is another call when only the %s differs, and neither counts for the other's limits", async (part) => {
    const runId = await seedRun();
    const text = "x".repeat(40 * 1024);
    const first = await hold(runId, { args: { text } });
    for (let n = 1; n < store.RUN_HOLD_STEP_CAP; n++) await hold(runId, { args: { n } });
    expect(await store.parkRunToolCall(call(runId, { args: { n: 99 } }))).toEqual({ outcome: "cap_exceeded", pendingCount: 50 });
    const visit = await OTHER_VISIT[part](runId);
    const parked = await store.parkRunToolCall({ ...call(runId, { args: { text } }), visit });
    expect(parked).toMatchObject({ outcome: "parked", reused: false });
    expect(await row(first)).toMatchObject({ status: "pending" });
    if (parked.outcome !== "parked") return;
    expect((await store.readPendingCall(parked.id, undefined, { runId: visit.runId }))?.run).toEqual(visit);
  });

  it("keeps the parts of a visit apart, and needs every one of them", async () => {
    const runId = await seedRun();
    expect(await hold(runId, { visit: { stepId: "a:b", stepCallId: "c" } })).not.toBe(
      await hold(runId, { visit: { stepId: "a", stepCallId: "b:c" } }));
    for (const part of VISIT_PARTS) {
      await expect(store.parkRunToolCall(call(runId, { visit: { [part]: undefined } })), part).rejects.toThrow(`${part} is required`);
    }
  });

  it("refuses arguments that the card could not show in full, counted over the whole visit", async () => {
    const runId = await seedRun();
    const text = "x".repeat(30 * 1024);
    await hold(runId, { args: { text } });
    expect((await store.parkRunToolCall(call(runId, { args: { text: `${text}y` } }))).outcome).toBe("args_too_large");
    expect((await store.parkRunToolCall(call(runId, { args: { text: text + text } }))).outcome).toBe("args_too_large");
    expect(await waiting(runId)).toHaveLength(1);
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
    ["another generation", {}, { generation: 1 }],
    ["another organization", {}, { orgId: "org-other" }],
  ])("writes nothing for %s", async (_name, run, visit) => {
    const runId = await seedRun(run);
    expect(await store.parkRunToolCall(call(runId, { visit }))).toEqual({ outcome: "run_not_running" });
    expect((await admin.query(`SELECT 1 FROM ${HOLDS} WHERE run_id = $1`, [runId])).rowCount).toBe(0);
  });

  it("takes no place among the person's open chat confirmations, and they take none of the visit's", async () => {
    const userId = `user-${randomUUID()}`;
    const runId = await seedRun();
    for (let n = 0; n < store.PENDING_CALL_CAP + 1; n++) await hold(runId, { userId, args: { n } });
    const cards: string[] = [];
    for (let n = 0; n < store.PENDING_CALL_CAP; n++) cards.push(await chat({ userId, args: { n } }));
    expect(await store.parkPendingToolCall(chatCall({ userId, args: { n: 99 } }))).toEqual({
      outcome: "cap_exceeded", pendingCount: store.PENDING_CALL_CAP });
    await hold(runId, { userId, args: { n: 99 } });
    expect((await store.listPendingCallsForViewer({ orgId: ORG, userId })).map((c) => c.id).sort()).toEqual([...cards].sort());
    expect(await waiting(runId)).toHaveLength(store.PENDING_CALL_CAP + 2);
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
});

describe.skipIf(!HAS_DB)("the waiting calls of a run that ends (cinatra#6469)", () => {
  const closed = { status: "cancelled", args: null };
  const RECORD = { orgId: ORG, templateId: "tpl", packageVersion: null, createdBy: null, content: "done", contentIsJson: false, contentHash: "hash" };

  it.each<[string, Parameters<typeof end>[1], EndMeta]>([
    ["stopped", "stopped", {}],
    ["failed", "failed", { error: "made-up" }],
    ["completed", "completed", {}],
    ["completed with a record of its output", "completed", { derivationOutbox: RECORD }],
  ])("are closed with it when it ends as %s, and only those", async (_name, to, meta) => {
    const [runId, other] = [await seedRun(), await seedRun()];
    const [first, second, taken, theirs] = [
      await hold(runId), await hold(runId, { visit: { stepId: "other_step" } }), await hold(runId, { args: { id: "rec-2" } }), await hold(other)];
    await store.consumePendingCall(taken, { decidedBy: USER, runId });
    await end(runId, to, meta);
    expect(await row(first)).toMatchObject(closed);
    expect(await row(second)).toMatchObject(closed);
    expect(await store.consumePendingCall(first, { decidedBy: USER, runId })).toBeNull();
    // A call that a person already confirmed is being made: its own outcome closes it.
    expect(await row(taken)).toMatchObject({ status: "executing", args: { id: "rec-2" } });
    expect(await waiting(other)).toEqual([theirs]);
  });

  it("are closed with it when its time under an archived organization is over, and only those", async () => {
    const orgId = `org-${randomUUID()}`;
    await admin.query(`INSERT INTO public."organization" (id, name, slug, "createdAt") VALUES ($1, $1, $1, now())`, [orgId]);
    try {
      const [runId, other] = [await seedRun({ orgId }), await seedRun({ orgId })];
      const [id, theirs] = [await hold(runId, { visit: { orgId } }), await hold(other, { visit: { orgId } })];
      await admin.query(`UPDATE public."organization" SET "archivedAt" = now(), "archiveEpoch" = 1 WHERE id = $1`, [orgId]);
      await admin.query(
        `INSERT INTO "${TEST_SCHEMA}"."org_archive_lease" (org_id, archive_epoch, run_id, execution_attempt_id, acquired_at, expires_at)
         VALUES ($1, 1, $2, $3, now(), now() - interval '1 minute')`, [orgId, runId, ATTEMPT]);
      const { finalizeExpiredLeaseRun } = await import("../run-transition");
      expect(await finalizeExpiredLeaseRun(orgId, runId)).toMatchObject({ outcome: "settled", mode: "run-and-lease", won: true });
      expect(await row(id)).toMatchObject(closed);
      expect(await waiting(other)).toEqual([theirs]);
    } finally {
      await admin.query(`DELETE FROM public."organization" WHERE id = $1`, [orgId]);
    }
  });

  it("stay when the run pauses and when the move that would end it is refused, and go when the paused run is stopped", async () => {
    const runId = await seedRun();
    const id = await hold(runId);
    await runs.transitionRunStatus(runId, "running", "pending_approval", undefined, AUTHORITY);
    await expect(end(runId, "stopped")).rejects.toMatchObject({ code: "stale_from_status" });
    expect(await waiting(runId)).toEqual([id]);
    await runs.transitionRunStatus(runId, "pending_approval", "stopped", { completedAt: new Date() }, AUTHORITY);
    expect(await row(id)).toMatchObject(closed);
  });

  it("cannot stay behind: a run whose calls cannot be closed is not ended", async () => {
    const runId = await seedRun();
    const id = await hold(runId);
    const fn = `"${TEST_SCHEMA}".refuse_closing_6469`;
    await admin.query(`CREATE FUNCTION ${fn}() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'made-up refusal'; END $$`);
    try {
      await admin.query(`CREATE TRIGGER refuse_closing_6469 BEFORE UPDATE ON ${HOLDS} FOR EACH ROW EXECUTE FUNCTION ${fn}()`);
      await expect(end(runId, "stopped")).rejects.toThrow();
      expect((await admin.query(`SELECT status FROM ${RUNS} WHERE id = $1`, [runId])).rows).toEqual([{ status: "running" }]);
      expect(await waiting(runId)).toEqual([id]);
    } finally {
      await admin.query(`DROP FUNCTION ${fn}() CASCADE`);
    }
    await end(runId, "stopped");
    expect(await row(id)).toMatchObject(closed);
  });

  it("include a call that is being left while the run ends, and none is left after it", async () => {
    const runId = await seedRun();
    const leaving = new Client({ connectionString: DB_URL });
    await leaving.connect();
    try {
      const pid = (await leaving.query("SELECT pg_backend_pid() AS pid")).rows[0].pid as number;
      let written!: () => void;
      let commit!: () => void;
      const isWritten = new Promise<void>((done) => { written = done; });
      const mayCommit = new Promise<void>((done) => { commit = done; });
      // The store's own transaction, kept open after its last statement.
      const parked = store.parkRunToolCall(call(runId), {
        transaction: async (fn: (tx: never) => Promise<unknown>) => {
          await leaving.query("BEGIN");
          const result = await fn((async (text: string, values?: readonly unknown[]) =>
            (await leaving.query(text, values ? [...values] : undefined)).rows) as never);
          written();
          await mayCommit;
          await leaving.query("COMMIT");
          return result;
        },
      } as never);
      // A call that could not be written ends the test with its own error.
      await Promise.race([isWritten, parked]);
      let ended = false;
      const ending = end(runId, "stopped").finally(() => { ended = true; });
      // The commit comes only when Postgres says that the end waits for this transaction.
      await vi.waitFor(async () => {
        expect(ended, "the run ended without waiting for the call").toBe(false);
        expect((await admin.query("SELECT 1 FROM pg_stat_activity WHERE $1 = ANY (pg_blocking_pids(pid))", [pid])).rows).toHaveLength(1);
      }, { timeout: 20_000, interval: 20 }).finally(commit);
      const left = await parked;
      await ending;
      if (left.outcome !== "parked") throw new Error(`not parked: ${left.outcome}`);
      expect(await row(left.id)).toMatchObject(closed);
    } finally {
      await leaving.end();
    }
    expect(await store.parkRunToolCall(call(runId))).toEqual({ outcome: "run_not_running" });
  });
});
