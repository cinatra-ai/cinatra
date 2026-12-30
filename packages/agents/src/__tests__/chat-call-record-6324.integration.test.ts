/**
 * cinatra#6324: the pending record of a chat call on a real Postgres and the canonical bootstrap DDL: the same request
 * under the same assistant takes the same card, another assistant gets a new one, two requests at once leave one
 * pending card, and a confirmed card runs its tool once, under the assistant it keeps. The tool is a double here; the
 * end-to-end cases of the chat road in `src/lib/__tests__` run the real boundary and door.
 *
 * DB-gated: self-skips unless a real SUPABASE_DB_URL is provided. Run with:
 *   CINATRA_TEST_DB_URL=postgres://postgres:postgres@localhost:5634/postgres \
 *     pnpm --filter @cinatra-ai/agents test:integration chat-call-record-6324
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { Client } from "pg";

import { isPlaceholderDbUrl } from "@/lib/test-support/placeholder-db-url";
import { endPublishDecisionSuite } from "./__fixtures__/publish-decision-suite-teardown";

const TEST_SCHEMA = "cinatra_test_chat_call_record_6324";
const DB_URL = process.env.SUPABASE_DB_URL ?? "";
const PRIOR_SCHEMA = process.env.SUPABASE_SCHEMA;
const HAS_DB = DB_URL !== "" && !isPlaceholderDbUrl(DB_URL);
const CARDS = `"${TEST_SCHEMA}"."connector_instance_pending_call"`;
const ORG = "org-6324";
const OWNER = { kind: "extension-default", packageName: "@acme/made-up-connector", version: "1.2.0", name: "record_update" };
const OUTWARD = { subject: null };
const ARGS = { id: "rec-1", name: "A made-up name" };

let store: typeof import("@/lib/connector-instance-pending-call-store");
let executor: typeof import("@/lib/connector-instance-pending-call-executor");
let dbMod: typeof import("../db");
let admin: Client;

async function park(assistant?: string) {
  const parked = await store.parkPendingToolCall({
    toolName: "record_update", args: ARGS, owner: OWNER, declaredOutward: OUTWARD, surface: "chat", userId: "user-1",
    orgId: ORG, ...(assistant ? { context: { assistant } } : {}) });
  if (parked.outcome !== "parked") throw new Error(parked.outcome);
  return parked;
}

const cards = async () =>
  (await admin.query(`SELECT id, status, args, context FROM ${CARDS} ORDER BY created_at, id`)).rows;

/** The person's confirmation of one card, on the real record; the tool's registration and run are doubles. */
const confirm = (id: string, invokeTool: (input: { assistant?: string; args: unknown }) => Promise<unknown>) =>
  executor.decidePendingCall(
    { pendingCallId: id, action: "confirm", token: "t", session: { userId: "user-1", orgId: ORG, sessionId: "s1" },
      actor: { principalType: "HumanUser", principalId: "user-1" } as never },
    { verifyToken: (() => ({ pendingCallId: id, userId: "user-1", orgId: ORG, sessionId: "s1", act: "confirm", jti: "j" })) as never,
      audit: async () => {}, readToolIdentity: async () => ({ owner: OWNER, declaredOutward: OUTWARD, generation: 1 }),
      invokeTool },
  );

/** Two parks that really overlap: the table is closed to writes until both wait in the database. */
async function atOnce(assistants: [string, string]) {
  const watcher = new Client({ connectionString: DB_URL });
  await watcher.connect();
  try {
    await admin.query("BEGIN");
    await admin.query(`LOCK TABLE ${CARDS} IN EXCLUSIVE MODE`);
    const both = Promise.all(assistants.map((assistant) => park(assistant)));
    try {
      await vi.waitFor(async () => {
        const { rows } = await watcher.query(
          `SELECT count(*)::int AS n FROM pg_stat_activity WHERE wait_event_type = 'Lock' AND (query LIKE $1 OR query LIKE '%''tool-call:''%')`,
          [`%${TEST_SCHEMA}%`]);
        expect(rows[0].n).toBe(2);
      }, { timeout: 20_000, interval: 50 });
    } finally {
      await admin.query("COMMIT");
    }
    return await both;
  } finally {
    await watcher.end();
  }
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
  store = await import("@/lib/connector-instance-pending-call-store");
  executor = await import("@/lib/connector-instance-pending-call-executor");
  dbMod = await import("../db");
}, 90_000);

beforeEach(async () => {
  if (HAS_DB) await admin.query(`DELETE FROM ${CARDS}`);
});

afterAll(async () => {
  if (!HAS_DB) return;
  await endPublishDecisionSuite({ pool: dbMod?.agentBuilderPool, admin,
    dropSchemaSql: `DROP SCHEMA IF EXISTS "${TEST_SCHEMA}" CASCADE`, priorSchema: PRIOR_SCHEMA });
});

describe.skipIf(!HAS_DB)("the pending record of a chat call", () => {
  it("is the same card for the same request under the same assistant, or under none", async () => {
    for (const assistant of ["assistant-a", undefined]) {
      await admin.query(`DELETE FROM ${CARDS}`);
      const first = await park(assistant);
      expect(await park(assistant)).toMatchObject({ id: first.id, reused: true });
      expect(await cards()).toEqual([
        { id: first.id, status: "pending", args: ARGS, context: assistant ? { assistant } : null }]);
    }
  });

  it("is a new card under another assistant, and under none, and the old one expires", async () => {
    const first = await park("assistant-a");
    const second = await park("assistant-b");
    const third = await park();
    expect([second.reused, third.reused]).toEqual([false, false]);
    expect((await cards()).map(({ id, status, args }) => ({ id, status, args }))).toEqual([
      { id: first.id, status: "expired", args: null },
      { id: second.id, status: "expired", args: null },
      { id: third.id, status: "pending", args: ARGS },
    ]);
  });

  it("is one card for two requests at once under one assistant", async () => {
    const [first, second] = await atOnce(["assistant-a", "assistant-a"]);
    expect(second!.id).toBe(first!.id);
    expect([first!.reused, second!.reused].sort()).toEqual([false, true]);
    expect((await cards()).map((card) => card.status)).toEqual(["pending"]);
  }, 40_000);

  it("leaves one pending card for two requests at once under two assistants", async () => {
    const [first, second] = await atOnce(["assistant-a", "assistant-b"]);
    expect(second!.id).not.toBe(first!.id);
    expect((await cards()).map((card) => card.status).sort()).toEqual(["expired", "pending"]);
  }, 40_000);

  it("runs its tool once for two confirmations at once, with the parked arguments, under the assistant it keeps", async () => {
    const { id } = await park("assistant-a");
    const invokeTool = vi.fn(async () => ({ updated: true }));
    const answers = await Promise.all([confirm(id, invokeTool), confirm(id, invokeTool)]);
    expect(answers.map((answer) => answer.outcome)).toEqual(["decided", "decided"]);
    expect(invokeTool.mock.calls).toEqual([[expect.objectContaining({ assistant: "assistant-a", args: ARGS })]]);
    expect(await cards()).toEqual([{ id, status: "executed", args: null, context: { assistant: "assistant-a" } }]);
    // A new request after the run is a new card.
    expect(await park("assistant-a")).toMatchObject({ reused: false });
  });
});
