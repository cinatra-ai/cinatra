/**
 * cinatra#7854: a run that goes on after it ended keeps its event log (real
 * Postgres, real Redis, the real status compare-and-set).
 *
 * An ended run's log expires after one hour. The page reads a waiting question
 * from that log, so a run that goes on must not lose it.
 *
 *   CINATRA_TEST_DB_URL=... REDIS_URL=... pnpm --filter @cinatra-ai/agents test:integration ended-run-goes-on-keeps-its-log-7854
 */
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { randomUUID } from "node:crypto";
import { Redis } from "ioredis";
import { Client } from "pg";

import { isPlaceholderDbUrl } from "@/lib/test-support/placeholder-db-url";
import { endPublishDecisionSuite } from "./__fixtures__/publish-decision-suite-teardown";
import { LEGAL_TRANSITIONS, TERMINAL_RUN_STATUSES, type AgentRunStatus } from "../run-status";

const TEST_SCHEMA = "cinatra_test_run_log_7854";
const DB_URL = process.env.SUPABASE_DB_URL ?? "";
const PRIOR_SCHEMA = process.env.SUPABASE_SCHEMA;
const HAS_DB = DB_URL !== "" && !isPlaceholderDbUrl(DB_URL);
const S = `"${TEST_SCHEMA}"`;
const ORG = "org-7854";
const USER = "user-7854";
const SESSION = { orgId: ORG, can: () => true } as never;
const QUESTION = { type: "INTERRUPT", question: "Which page?" };
const NO_EXPIRY = -1;
const NO_LOG = -2;

vi.mock("@/lib/authz/audit", () => ({ logAuditEvent: vi.fn(async () => undefined) }));
vi.mock("@/lib/auth-session", () => ({
  requireAuthSession: vi.fn(async () => ({ user: { id: USER }, session: { activeOrganizationId: ORG } })),
}));
vi.mock("@/lib/org-write/authority", async (orig) => ({
  ...(await orig<typeof import("@/lib/org-write/authority")>()),
  verifySessionAuthority: vi.fn(async () => ({ orgId: ORG, can: () => true })),
}));
vi.mock("../agent-run-serde", async (orig) => ({
  ...(await orig<typeof import("../agent-run-serde")>()),
  assertAgentRunDispatchAuthorized: vi.fn(async () => undefined),
}));
vi.mock("../run-wait-notifier", async (orig) => ({
  ...(await orig<typeof import("../run-wait-notifier")>()),
  dispatchRunWaitTransition: vi.fn(async () => undefined),
}));

/** Holds the next change of the expiry of this kind back, as a slow process does. `landed` is the expiry it left. */
const slow = vi.hoisted(() => ({
  next: null as "keep" | "expire" | null,
  go: null as (() => void) | null,
  landed: null as number | null,
  /** Every change that is done, in order. */
  done: [] as string[],
}));
// The module itself, not the package: loading the package loads the run transition too, with the real functions.
vi.mock("../../../a2a/src/event-log", async (orig) => {
  const actual = await orig<typeof import("../../../a2a/src/event-log")>();
  const held = (kind: "keep" | "expire", change: (runId: string) => Promise<void>) => async (runId: string) => {
    const late = slow.next === kind;
    if (late) {
      slow.next = null;
      await new Promise<void>((go) => (slow.go = go));
    }
    await change(runId);
    // Read before the caller goes on, so before anything can correct it.
    if (late) slow.landed = await redis.ttl(logKey(runId));
    slow.done.push(`${kind} ${runId}`);
  };
  return { ...actual, keepRunStream: held("keep", actual.keepRunStream), expireRunStream: held("expire", actual.expireRunStream) };
});

const runs: string[] = [];
let admin: Client;
let redis: Redis;
let log: typeof import("@cinatra-ai/a2a");
let dbMod: typeof import("../db");
let transitionRunStatus: typeof import("../run-transition").transitionRunStatus;
let resetAgentRun: typeof import("../run-actions").resetAgentRun;

const logKey = (runId: string) => `cinatra:a2a:events:${runId}`;
const waitForTtl = (runId: string, check: (ttl: number) => void) =>
  vi.waitFor(async () => check(await redis.ttl(logKey(runId))), { timeout: 3_000, interval: 20 });

async function statusOf(runId: string) {
  return (await admin.query(`SELECT status FROM ${S}.agent_runs WHERE id = $1`, [runId])).rows[0].status;
}

/** Lets the change held back go, and waits until it has reached the store. */
async function letGo(): Promise<number> {
  slow.landed = null;
  slow.go!();
  return vi.waitFor(() => {
    if (slow.landed === null) throw new Error("the change held back is not done");
    return slow.landed;
  }, { timeout: 3_000, interval: 5 });
}

/** A run that asked its question and then ended: its log has the expiry of an ended run. */
async function endedRun(status: AgentRunStatus): Promise<string> {
  const runId = randomUUID();
  runs.push(runId);
  await admin.query(
    `INSERT INTO ${S}.agent_runs (id, template_id, org_id, status, input_params, run_by) VALUES ($1, 'tpl-7854', $2, 'running', '{}', $3)`,
    [runId, ORG, USER],
  );
  await log.xaddRunEvent(runId, QUESTION);
  await transitionRunStatus(runId, "running", status, undefined, SESSION);
  await waitForTtl(runId, (ttl) => expect(ttl).toBeGreaterThan(0));
  return runId;
}

beforeAll(async () => {
  if (!HAS_DB) return;
  process.env.SUPABASE_SCHEMA = TEST_SCHEMA;
  redis = new Redis(process.env.REDIS_URL!);
  admin = new Client({ connectionString: DB_URL });
  await admin.connect();
  await admin.query(`DROP SCHEMA IF EXISTS ${S} CASCADE`);
  await admin.query(`CREATE SCHEMA ${S}`);
  const { buildCreateStoreSchemaQueries } = await import("@/lib/drizzle-store");
  const { replayStoreSchema } = await import("@/lib/test-support/store-schema-replay");
  await replayStoreSchema(admin, buildCreateStoreSchemaQueries(TEST_SCHEMA), { additionalHeads: ["DO $$ "] });
  (globalThis as { __cinatraPostgresSchemaInitialized?: boolean }).__cinatraPostgresSchemaInitialized = true;
  await admin.query(
    `INSERT INTO public."organization" (id, name, slug, "createdAt") VALUES ($1, $1, $1, now()) ON CONFLICT (id) DO NOTHING`,
    [ORG],
  );
  log = await import("@cinatra-ai/a2a");
  dbMod = await import("../db");
  ({ transitionRunStatus } = await import("../run-transition"));
  ({ resetAgentRun } = await import("../run-actions"));
}, 120_000);

afterAll(async () => {
  if (!HAS_DB) return;
  if (runs.length > 0) await redis?.del(runs.map(logKey));
  await redis?.quit();
  await log?.__disconnectSharedEventLogPublisher();
  await endPublishDecisionSuite({ pool: dbMod?.agentBuilderPool, admin, dropSchemaSql: `DROP SCHEMA IF EXISTS ${S} CASCADE`, priorSchema: PRIOR_SCHEMA });
});

describe.skipIf(!HAS_DB)("a run that goes on after it ended keeps its event log", () => {
  it("Retry clears the expiry and the question stays in the log", async () => {
    const runId = await endedRun("failed");
    expect(await resetAgentRun({ runId })).toEqual({ ok: true });
    await waitForTtl(runId, (ttl) => expect(ttl).toBe(NO_EXPIRY));
    expect((await log.readRecentRunEventsReverse(runId, 5)).map((entry) => entry.event)).toEqual([QUESTION]);
  });

  // Read from the transition table, so a way added later is held too.
  const waysOn = [...LEGAL_TRANSITIONS]
    .map((edge) => edge.split("->") as [AgentRunStatus, AgentRunStatus])
    .filter(([from, to]) => TERMINAL_RUN_STATUSES.has(from) && !TERMINAL_RUN_STATUSES.has(to));

  it("knows Retry and Resume as ways on", () => {
    expect(waysOn).toEqual(expect.arrayContaining([["failed", "pending_input"], ["stopped", "queued"]]));
  });

  it.each(waysOn)("%s -> %s clears the expiry", async (from, to) => {
    const runId = await endedRun(from);
    // A reset names the generation it read; every other way on takes no such value.
    await transitionRunStatus(runId, from, to, to === "pending_input" ? { resetGeneration: 0 } : undefined, SESSION);
    await waitForTtl(runId, (ttl) => expect(ttl).toBe(NO_EXPIRY));
  });

  it("a run that ends again gets the expiry again", async () => {
    const runId = await endedRun("stopped");
    await transitionRunStatus(runId, "stopped", "queued", undefined, SESSION);
    await waitForTtl(runId, (ttl) => expect(ttl).toBe(NO_EXPIRY));
    await transitionRunStatus(runId, "queued", "stopped", undefined, SESSION);
    await waitForTtl(runId, (ttl) => expect(ttl).toBeGreaterThan(0));
  });

  it("a run that ended again expires, also when the change of the Resume before comes last", async () => {
    const runId = await endedRun("stopped");
    slow.next = "keep";
    await transitionRunStatus(runId, "stopped", "queued", undefined, SESSION);
    await transitionRunStatus(runId, "queued", "stopped", undefined, SESSION);
    await vi.waitFor(() => expect(slow.done.filter((change) => change === `expire ${runId}`)).toHaveLength(2));
    // The late change took the expiry away, and then it is set again.
    expect(await letGo()).toBe(NO_EXPIRY);
    await waitForTtl(runId, (ttl) => expect(ttl).toBeGreaterThan(0));
  });

  it("the log of a deleted run expires, also when the change of the Resume before comes last", async () => {
    const runId = await endedRun("stopped");
    slow.next = "keep";
    await transitionRunStatus(runId, "stopped", "queued", undefined, SESSION);
    await transitionRunStatus(runId, "queued", "stopped", undefined, SESSION);
    await vi.waitFor(() => expect(slow.done.filter((change) => change === `expire ${runId}`)).toHaveLength(2));
    await admin.query(`DELETE FROM ${S}.agent_runs WHERE id = $1`, [runId]);
    // The late change took the expiry away, and with no row left it is set again.
    expect(await letGo()).toBe(NO_EXPIRY);
    await waitForTtl(runId, (ttl) => expect(ttl).toBeGreaterThan(0));
  });

  it("a run that goes on again is kept, also when the change of the stop before comes last", async () => {
    const runId = await endedRun("stopped");
    await transitionRunStatus(runId, "stopped", "queued", undefined, SESSION);
    await waitForTtl(runId, (ttl) => expect(ttl).toBe(NO_EXPIRY));
    slow.next = "expire";
    await transitionRunStatus(runId, "queued", "stopped", undefined, SESSION);
    await transitionRunStatus(runId, "stopped", "queued", undefined, SESSION);
    await vi.waitFor(() => expect(slow.done.filter((change) => change === `keep ${runId}`)).toHaveLength(2));
    // The late change set the expiry, and then it is taken away again.
    expect(await letGo()).toBeGreaterThan(0);
    await waitForTtl(runId, (ttl) => expect(ttl).toBe(NO_EXPIRY));
  });

  it("Retry works when the log is gone already, and the new log has no expiry", async () => {
    const runId = await endedRun("failed");
    await redis.del(logKey(runId));
    expect(await resetAgentRun({ runId })).toEqual({ ok: true });
    expect(await statusOf(runId)).toBe("pending_input");
    await vi.waitFor(() => expect(slow.done).toContain(`keep ${runId}`));
    expect(await redis.ttl(logKey(runId))).toBe(NO_LOG);
    await log.xaddRunEvent(runId, QUESTION);
    expect(await redis.ttl(logKey(runId))).toBe(NO_EXPIRY);
    expect((await log.readRecentRunEventsReverse(runId, 5)).map((entry) => entry.event)).toEqual([QUESTION]);
  });

  it("a force-delete sets the expiry on the logs of the runs it deletes, ended or not", async () => {
    const [waiting, ended] = [randomUUID(), randomUUID()];
    runs.push(waiting, ended);
    for (const [runId, status] of [[waiting, "pending_input"], [ended, "failed"]] as const) {
      await admin.query(
        `INSERT INTO ${S}.agent_runs (id, template_id, org_id, status, input_params, run_by) VALUES ($1, 'tpl-7854-gone', $2, $3, '{}', $4)`,
        [runId, ORG, status, USER],
      );
      await log.xaddRunEvent(runId, QUESTION);
      expect(await redis.ttl(logKey(runId))).toBe(NO_EXPIRY);
    }
    const { removeReferencingRunRows } = await import("../store-force-delete-runs");
    expect((await removeReferencingRunRows("tpl-7854-gone")).agent_runs).toBe(2);
    for (const runId of [waiting, ended]) await waitForTtl(runId, (ttl) => expect(ttl).toBeGreaterThan(0));
  });
});
