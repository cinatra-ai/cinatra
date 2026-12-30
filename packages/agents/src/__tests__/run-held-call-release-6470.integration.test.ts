/**
 * cinatra#6470: the release of a held call of an agent run on a real Postgres and the canonical bootstrap DDL: the
 * call is taken once, by one of two releases at the same time, and its row says how it ended. The tool and the
 * frame are doubles here; `src/lib/__tests__/held-run-call-release-6470.test.ts` runs the real ones.
 *
 * DB-gated: self-skips unless a real SUPABASE_DB_URL is provided. Run with:
 *   CINATRA_TEST_DB_URL=postgres://postgres:postgres@localhost:5634/postgres \
 *     pnpm --filter @cinatra-ai/agents test:integration run-held-call-release-6470
 */
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { randomUUID } from "node:crypto";
import { Client } from "pg";

import { isPlaceholderDbUrl } from "@/lib/test-support/placeholder-db-url";
import { endPublishDecisionSuite } from "./__fixtures__/publish-decision-suite-teardown";

const TEST_SCHEMA = "cinatra_test_run_held_call_release_6470";
const DB_URL = process.env.SUPABASE_DB_URL ?? "";
const PRIOR_SCHEMA = process.env.SUPABASE_SCHEMA;
const HAS_DB = DB_URL !== "" && !isPlaceholderDbUrl(DB_URL);
const HOLDS = `"${TEST_SCHEMA}"."connector_instance_pending_call"`;
const ORG = "org-6470";
const OWNER = { kind: "extension-default", packageName: "@acme/made-up-connector", version: "1.2.0", name: "record_update" };
const REGISTRATION = { inputSchema: { type: "object" }, markings: { readOnlyHint: false }, declaredOutward: { subject: null } };
const ARGS = { id: "rec-1", name: "A made-up name" };

let store: typeof import("@/lib/connector-instance-pending-call-store");
let executor: typeof import("@/lib/connector-instance-pending-call-executor");
let dbMod: typeof import("../db");
let admin: Client;

async function hold(): Promise<{ id: string; runId: string }> {
  const runId = `run-${randomUUID()}`;
  await admin.query(
    `INSERT INTO "${TEST_SCHEMA}"."agent_runs" (id, template_id, org_id, status, input_params, execution_attempt_id)
     VALUES ($1, $2, $3, 'running', '{}', 'attempt-1')`, [runId, `tpl-${randomUUID()}`, ORG]);
  const parked = await store.parkRunToolCall({
    visit: { orgId: ORG, runId, generation: 0, attemptId: "attempt-1", stepId: "write_step", stepCallId: "visit-1" },
    toolName: "record_update", args: ARGS, owner: OWNER, userId: "user-1", ...REGISTRATION });
  if (parked.outcome !== "parked") throw new Error(parked.outcome);
  return { id: parked.id, runId };
}

/** The tool's door: it asks for the registration and the frame as the real one does, then counts the call. */
const door = (registration: object = REGISTRATION) => {
  const reached = vi.fn<(args: unknown) => Promise<object>>(async () => ({ updated: true }));
  const call = async (_name: string, args: unknown, asks: { changedSinceHold: (r: never) => string | null; frameNow: () => Promise<unknown> }) => {
    const code = asks.changedSinceHold({ owner: OWNER, ...registration } as never) ?? ((await asks.frameNow()) ? null : "run_frame_changed");
    return code ? { outcome: "refused", code } : { outcome: "answered", result: await reached(args) };
  };
  return { reached, call };
};
const release = (held: { id: string; runId: string }, call: unknown, over: { runId?: string } = {}, deps: object = {}) =>
  executor.releaseRunToolCall({ pendingCallId: held.id, runId: held.runId, orgId: ORG, decidedBy: "person-1", ...over },
    { callHeldRunPrimitive: call, buildRunFrame: async () => ({ runId: held.runId, orgId: ORG, userId: "user-1" }), audit: async () => {}, ...deps } as never);
/** Wait until so many releases wait for the row `admin` holds, then let them go. */
async function whenWaiting(count: number, then: () => void = () => {}) {
  const watcher = new Client({ connectionString: DB_URL });
  await watcher.connect();
  try {
    await vi.waitFor(async () => {
      const { rows } = await watcher.query(
        `SELECT count(*)::int AS n FROM pg_stat_activity WHERE wait_event_type = 'Lock' AND query LIKE '%SET status = ''executing''%' AND query LIKE $1`,
        [`%${TEST_SCHEMA}%`]);
      expect(rows[0].n).toBe(count);
    }, { timeout: 20_000, interval: 50 });
    then();
  } finally {
    await admin.query("COMMIT");
    await watcher.end();
  }
}
const row = async (id: string) => (await admin.query(`SELECT status, args, decided_by, failure_code, executed_at FROM ${HOLDS} WHERE id = $1`, [id])).rows[0];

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
  executor = await import("@/lib/connector-instance-pending-call-executor");
  dbMod = await import("../db");
}, 90_000);

afterAll(async () => {
  if (!HAS_DB) return;
  await endPublishDecisionSuite({ pool: dbMod?.agentBuilderPool, admin,
    dropSchemaSql: `DROP SCHEMA IF EXISTS "${TEST_SCHEMA}" CASCADE`, priorSchema: PRIOR_SCHEMA });
});

describe.skipIf(!HAS_DB)("the release of a held call of a run", () => {
  it("reaches the tool once with the held arguments, and the row says who released it", async () => {
    const held = await hold();
    const { reached, call } = door();
    expect(await release(held, call)).toEqual({ outcome: "executed", result: { updated: true } });
    expect(reached.mock.calls).toEqual([[ARGS]]);
    expect(await row(held.id)).toMatchObject({ status: "executed", args: null, decided_by: "person-1", failure_code: null, executed_at: expect.any(Date) });
    expect(await release(held, call)).toEqual({ outcome: "already_decided", status: "executed", failureCode: null });
    expect(reached).toHaveBeenCalledTimes(1);
  });

  it("is done by one of two releases that wait for the same row", async () => {
    const held = await hold();
    const { reached, call } = door();
    await admin.query("BEGIN");
    await admin.query(`SELECT 1 FROM ${HOLDS} WHERE id = $1 FOR UPDATE`, [held.id]);
    const both = Promise.all([release(held, call), release(held, call)]);
    await whenWaiting(2);
    expect((await both).map((r) => r.outcome).sort()).toEqual(["already_decided", "executed"]);
    expect(reached).toHaveBeenCalledTimes(1);
  }, 40_000);

  it("is refused when the person's place in the organization ends while the release waits for the row", async () => {
    const held = await hold();
    const { reached, call } = door();
    let member = true;
    const buildRunFrame = async () => (member ? { runId: held.runId, orgId: ORG, userId: "user-1" } : null);
    await admin.query("BEGIN");
    await admin.query(`SELECT 1 FROM ${HOLDS} WHERE id = $1 FOR UPDATE`, [held.id]);
    const waiting = release(held, call, {}, { buildRunFrame });
    await whenWaiting(1, () => { member = false; });
    expect(await waiting).toEqual({ outcome: "failed", failureCode: "run_frame_changed", refused: true });
    expect(await row(held.id)).toMatchObject({ status: "failed", args: null, failure_code: "run_frame_changed", executed_at: null });
    expect(reached).not.toHaveBeenCalled();
  }, 40_000);

  it("is refused for good when the registration changed since the hold", async () => {
    const held = await hold();
    const changed = door({ ...REGISTRATION, markings: { readOnlyHint: true } });
    expect(await release(held, changed.call)).toEqual({ outcome: "failed", failureCode: "tool_changed", refused: true });
    expect(await row(held.id)).toMatchObject({ status: "failed", args: null, failure_code: "tool_changed", executed_at: null });
    const same = door();
    expect(await release(held, same.call)).toEqual({ outcome: "already_decided", status: "failed", failureCode: "tool_changed" });
    expect([...changed.reached.mock.calls, ...same.reached.mock.calls]).toEqual([]);
  });

  it("leaves the call waiting when another run is named", async () => {
    const held = await hold();
    const { reached, call } = door();
    expect(await release(held, call, { runId: (await hold()).runId })).toEqual({ outcome: "not_released", reason: "not_found" });
    expect(await row(held.id)).toMatchObject({ status: "pending", args: ARGS, decided_by: null });
    expect(reached).not.toHaveBeenCalled();
  });
});
