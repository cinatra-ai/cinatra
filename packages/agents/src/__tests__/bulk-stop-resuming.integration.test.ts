/**
 * cinatra#4245 — bulk stop and a live send (spec 4.6, E1). REAL store: a run whose
 * answer is on the wire is not stopped and is counted as `resuming`; the others stop.
 *
 * DB-gated: self-skips unless a real SUPABASE_DB_URL is provided.
 */
import { describe, it, expect, beforeAll, afterAll, vi } from "vitest";
import { randomUUID } from "node:crypto";
import { Client } from "pg";
import { isPlaceholderDbUrl } from "@/lib/test-support/placeholder-db-url";

vi.mock("@cinatra-ai/a2a", async (orig) => ({ ...(await orig<Record<string, unknown>>()) }));
vi.unmock("@/lib/authz");
vi.unmock("@/lib/authz/audit");

const TEST_SCHEMA = "cinatra_test_bulk_stop_4245";
const DB_URL = process.env.SUPABASE_DB_URL ?? "";
const HAS_DB = DB_URL !== "" && !isPlaceholderDbUrl(DB_URL);
const q = (s: string) => s.replaceAll('"', '""');
const ORG = "org-4245-bulk";
const SESSION = { orgId: ORG, can: () => true } as never;

let store: typeof import("../store");
let claims: typeof import("../run-pause-claim");
let dbMod: typeof import("../db");

beforeAll(async () => {
  if (!HAS_DB) return;
  process.env.SUPABASE_SCHEMA = TEST_SCHEMA;
  const admin = new Client({ connectionString: DB_URL });
  await admin.connect();
  await admin.query(`DROP SCHEMA IF EXISTS "${q(TEST_SCHEMA)}" CASCADE`);
  await admin.query(`CREATE SCHEMA "${q(TEST_SCHEMA)}"`);
  const { buildCreateStoreSchemaQueries } = await import("@/lib/drizzle-store");
  const { replayStoreSchema } = await import("@/lib/test-support/store-schema-replay");
  await replayStoreSchema(admin, buildCreateStoreSchemaQueries(TEST_SCHEMA));
  await admin.end();
  (globalThis as { __cinatraPostgresSchemaInitialized?: boolean }).__cinatraPostgresSchemaInitialized = true;
  store = await import("../store");
  claims = await import("../run-pause-claim");
  dbMod = await import("../db");
  await dbMod.agentBuilderPool.query(
    `INSERT INTO public."organization" (id, name, slug, "createdAt") VALUES ($1, $1, $1, now()) ON CONFLICT (id) DO NOTHING`,
    [ORG],
  );
}, 90_000);

afterAll(async () => {
  if (!HAS_DB) return;
  await globalThis.__cinatraAuditPool?.end();
  globalThis.__cinatraAuditPool = undefined;
  await dbMod?.agentBuilderPool?.end().catch(() => {});
  const admin = new Client({ connectionString: DB_URL });
  await admin.connect();
  await admin.query(`DROP SCHEMA IF EXISTS "${q(TEST_SCHEMA)}" CASCADE`).catch(() => {});
  await admin.end().catch(() => {});
  delete (globalThis as { __cinatraPostgresSchemaInitialized?: boolean }).__cinatraPostgresSchemaInitialized;
});

async function stop(input: { templateId?: string; runIds?: string[] } | { runId: string }, boundId?: string) {
  const { createAgentBuilderPrimitiveHandlers } = await import("../mcp/handlers");
  const primitiveName = "runId" in input ? "agent_run_stop" : "agent_runs_stop";
  return createAgentBuilderPrimitiveHandlers()[primitiveName]({
    primitiveName, mode: "deterministic", input,
    actor: {
      actorType: "human", source: "ui", userId: "user-a", orgId: ORG,
      orgRole: "member", platformRole: "member",
      teamIds: [], projectGrants: [], orgWriteAuthority: { orgId: ORG, can: () => true, runId: boundId },
    },
  });
}

async function records(ids: string[]) {
  const { rows } = await dbMod.agentBuilderPool.query(
    `SELECT operation, decision, resource_id, run_id, metadata FROM "${TEST_SCHEMA}".audit_events
     WHERE resource_type = 'agent_run' AND operation IN ('stop', 'bulk_stop')
       AND (run_id = ANY($1::text[]) OR metadata::jsonb->'runIds' ?| $1::text[])`,
    [ids],
  );
  return rows;
}

const singleRecord = (id: string, decision: string) => expect.objectContaining({
  operation: "stop", decision, resource_id: id, run_id: id,
  ...(decision === "allowed" ? { metadata: { stopped: true } } : {}),
});
const one = { stopped: 1, alreadyTerminal: 0, resuming: 0, total: 1 };
const selections = ["templateId", "runIds"];
const selectRuns = (selection: string, templateId: string, runIds: string[]) =>
  selection === "templateId" ? { templateId } : { runIds };
const stoppedAnswer = (runId: string) => ({
  runId, status: "stopped", message: "Run marked stopped. The background job will halt after its current step.",
});

async function seed(status: string, templateId: string, runBy = "user-a") {
  const id = `run-bulk-${randomUUID()}`;
  await dbMod.agentBuilderPool.query(
    `INSERT INTO "${q(TEST_SCHEMA)}"."agent_runs" (id, template_id, org_id, input_params, status, run_by) VALUES ($1,$2,$3,'{}',$4,$5)`,
    [id, templateId, ORG, status, runBy],
  );
  return id;
}
const statusOf = async (id: string) =>
  (await dbMod.agentBuilderPool.query(`SELECT status FROM "${q(TEST_SCHEMA)}"."agent_runs" WHERE id=$1`, [id])).rows[0].status as string;

async function seedTemplate() {
  const id = `tmpl-${randomUUID()}`;
  await dbMod.agentBuilderPool.query(
    `INSERT INTO "${q(TEST_SCHEMA)}"."agent_templates" (id, org_id, owner_level, owner_id, name, source_nl, compiled_plan, input_schema, approval_policy, package_name)
     VALUES ($1,$2,'organization',$2,'seed','seed','[]','{}','{}',$3)`,
    [id, ORG, `@cinatra-ai/seed-${id}`],
  );
  return id;
}

/** A run with its answer on the wire: claimed and fenced, by the real writers. */
async function seedSending(templateId: string) {
  const id = await seed("pending_approval", templateId);
  const claim = await claims.claimPause({ runId: id, orgId: ORG, generation: 0 }, SESSION);
  if (claim.kind !== "claimed") throw new Error("the seed's claim was refused");
  await store.transitionRunStatus(id, "pending_approval", "running", { pauseFence: { token: claim.token, generation: claim.generation } }, SESSION);
  return id;
}

describe.skipIf(!HAS_DB)("cinatra#4245 — bulk stop and a live send (real store)", () => {
  it("stops and counts the only live run among 70,000 ids", async () => {
    const live = await seed("running", await seedTemplate());
    const ids = Array.from({ length: 69_999 }, (_, i) => `missing-${i}`);
    ids.push(live);
    const result = await store.bulkStopAgentRuns(ids, SESSION);
    expect(result).toEqual({ failedRunIds: [], stopped: 1, alreadyTerminal: 0, resuming: 0, total: 1 });
    expect(await statusOf(live)).toBe("stopped");
  });

  it("E1: by ids, the sending run is counted as resuming and stays running; the others stop", async () => {
    const t = await seedTemplate();
    const sending = await seedSending(t);
    const other = await seed("running", t);
    const finished = await seed("completed", t);
    const result = await store.bulkStopAgentRuns([sending, other, finished], SESSION);
    expect(result).toEqual({ failedRunIds: [], stopped: 1, alreadyTerminal: 1, resuming: 1, total: 3 });
    expect(await statusOf(sending)).toBe("running");
    expect(await statusOf(other)).toBe("stopped");
  });

  it("E1: by template, the same", async () => {
    const t = await seedTemplate();
    const sending = await seedSending(t);
    const other = await seed("pending_approval", t);
    await seed("completed", t);
    await seed("running", await seedTemplate());
    const ids = await store.readStoppableRunIdsByTemplate(t);
    expect(ids.sort()).toEqual([sending, other].sort());
    const result = await store.bulkStopAgentRuns(ids, SESSION);
    expect(result).toMatchObject({ failedRunIds: [], stopped: 1, alreadyTerminal: 0, resuming: 1, total: 2 });
    expect(await statusOf(sending)).toBe("running");
    expect(await statusOf(other)).toBe("stopped");
  });

  it("agent_runs_stop leaves both runs running with an empty list and stops both by template alone", async () => {
    const templateId = await seedTemplate();
    const ids = [await seed("running", templateId), await seed("running", templateId)];

    expect(await stop({ templateId, runIds: [] })).toEqual({
      stopped: 0, alreadyTerminal: 0, resuming: 0, total: 0,
    });
    expect(await Promise.all(ids.map(statusOf))).toEqual(["running", "running"]);

    expect(await stop({ templateId })).toEqual({
      stopped: 2, alreadyTerminal: 0, resuming: 0, total: 2,
    });
    expect(await Promise.all(ids.map(statusOf))).toEqual(["stopped", "stopped"]);
  });

  it("records three individual denials and one bulk stop for the caller's two runs", async () => {
    const templateId = await seedTemplate();
    const own = [await seed("running", templateId), await seed("running", templateId)];
    const other = await Promise.all(Array.from({ length: 3 }, () => seed("running", templateId, "user-b")));

    expect(await stop({ templateId })).toEqual({ stopped: 2, alreadyTerminal: 0, resuming: 0, total: 2 });
    await vi.waitFor(async () => {
      const { rows } = await dbMod.agentBuilderPool.query(
        `SELECT operation, decision, resource_id, run_id, metadata FROM "${q(TEST_SCHEMA)}"."audit_events"
         WHERE resource_type = 'agent_run' AND resource_id = ANY($1::text[])
           AND operation IN ('stop', 'bulk_stop')`,
        [[templateId, ...own, ...other]],
      );
      expect(rows).toHaveLength(4);
      expect(rows).toEqual(expect.arrayContaining(other.map(id => expect.objectContaining({
        operation: "stop", decision: "denied", resource_id: id, run_id: id,
      }))));
      const allowed = rows.filter(row => row.decision === "allowed");
      expect(allowed).toMatchObject([{ operation: "bulk_stop", resource_id: templateId }]);
      expect(allowed[0].metadata.runIds.sort()).toEqual([...own].sort());
    }, { timeout: 5_000 });
  });

  it("stops 600 runs and records all 600 IDs in one allowed bulk stop", async () => {
    const templateId = await seedTemplate();
    const runIds = Array.from({ length: 600 }, () => randomUUID());
    await dbMod.agentBuilderPool.query(
      `INSERT INTO "${q(TEST_SCHEMA)}"."agent_runs" (id, template_id, org_id, input_params, status, run_by)
       SELECT id, $2, $3, '{}', 'running', 'user-a' FROM unnest($1::text[]) AS runs(id)`,
      [runIds, templateId, ORG],
    );

    expect(await stop({ runIds })).toEqual({ stopped: 600, alreadyTerminal: 0, resuming: 0, total: 600 });
    const stopped = await dbMod.agentBuilderPool.query(
      `SELECT id FROM "${q(TEST_SCHEMA)}"."agent_runs" WHERE template_id = $1 AND status = 'stopped'`,
      [templateId],
    );
    expect(stopped.rowCount).toBe(600);
    await vi.waitFor(async () => {
      const { rows } = await dbMod.agentBuilderPool.query(
        `SELECT metadata FROM "${q(TEST_SCHEMA)}"."audit_events"
         WHERE resource_type = 'agent_run' AND resource_id = 'run_ids'
           AND operation = 'bulk_stop' AND decision = 'allowed' AND metadata::jsonb->'runIds' ? $1`,
        [runIds[0]],
      );
      expect(rows).toEqual([{ metadata: { runIds } }]);
    }, { timeout: 5_000 });
  }, 120_000);

  it.each(selections)("by %s, only the bound run stops and each other run has a denial", async selection => {
    const t = await seedTemplate();
    const ids = [await seed("running", t), await seed("running", t), await seed("running", t)];
    const bound = ids[1]!;
    expect(await stop(selectRuns(selection, t, ids), bound)).toEqual(one);
    expect(await Promise.all(ids.map(statusOf))).toEqual(["running", "stopped", "running"]);
    await vi.waitFor(async () => {
      const rows = await records(ids);
      expect(rows).toHaveLength(3);
      expect(rows).toEqual(expect.arrayContaining([
        singleRecord(ids[0]!, "denied"), singleRecord(ids[2]!, "denied"),
        expect.objectContaining({
          operation: "bulk_stop", decision: "allowed", resource_id: selection === "templateId" ? t : "run_ids",
          metadata: { runIds: [bound] },
        }),
      ]));
    }, { timeout: 5_000 });
  });

  it.each(selections)("by %s, a failed middle stop leaves the other two stopped", async selection => {
    const t = await seedTemplate();
    const ids = [await seed("running", t), await seed("running", t), await seed("running", t)];
    const middle = ids[1]!;
    const pool = dbMod.agentBuilderPool;
    await pool.query(`
      CREATE FUNCTION "${TEST_SCHEMA}".fail_stop() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN
        RAISE EXCEPTION 'stop unavailable';
      END; $$;
      CREATE TRIGGER fail_stop BEFORE UPDATE OF status ON "${TEST_SCHEMA}".agent_runs
        FOR EACH ROW WHEN (OLD.id = '${middle}' AND NEW.status = 'stopped')
        EXECUTE FUNCTION "${TEST_SCHEMA}".fail_stop();
    `);
    try {
      expect(await stop(selectRuns(selection, t, ids))).toEqual({
        ...one, stopped: 2, total: 3, failed: 1, error: expect.stringMatching(/^Bulk stop failed for 1 of 3 runs: .+/),
      });
      expect(await Promise.all(ids.map(statusOf))).toEqual(["stopped", "running", "stopped"]);
      await vi.waitFor(async () => {
        const rows = await records(ids);
        expect(rows).toMatchObject([{ operation: "bulk_stop", decision: "allowed", metadata: { failedRunIds: [middle] } }]);
        expect(rows[0].metadata.runIds.sort()).toEqual([...ids].sort());
      }, { timeout: 5_000 });
    } finally {
      await pool.query(`DROP TRIGGER fail_stop ON "${TEST_SCHEMA}".agent_runs;
                        DROP FUNCTION "${TEST_SCHEMA}".fail_stop()`);
    }
  });

  it.each(selections)("by %s, single and list stops keep their answers when records cannot be written", async selection => {
    const t = await seedTemplate();
    const single = await seed("running", t);
    const list = await seed("running", t);
    const other = await seed("running", t, "user-b");
    const pool = dbMod.agentBuilderPool;
    await pool.query(`ALTER TABLE "${TEST_SCHEMA}".audit_events RENAME TO saved_events`);
    try {
      expect(await stop({ runId: other })).toEqual({ error: "Run access denied." });
      expect(await stop({ runId: single })).toEqual(stoppedAnswer(single));
      expect(await stop(selectRuns(selection, t, [other, list]))).toEqual(one);
      expect(await Promise.all([single, list, other].map(statusOf))).toEqual(["stopped", "stopped", "running"]);
      await vi.waitFor(() => {
        const audit = globalThis.__cinatraAuditPool!;
        expect(audit.waitingCount).toBe(0);
        expect(audit.idleCount).toBe(audit.totalCount);
      }, { timeout: 5_000 });
    } finally {
      await pool.query(`ALTER TABLE "${TEST_SCHEMA}".saved_events RENAME TO audit_events`);
    }
    expect(await records([single, list, other])).toEqual([]);
  });

  it("single stops record a refusal and a successful stop", async () => {
    const t = await seedTemplate();
    const own = await seed("running", t);
    const other = await seed("running", t, "user-b");
    expect(await stop({ runId: other })).toEqual({ error: "Run access denied." });
    expect(await stop({ runId: own })).toEqual(stoppedAnswer(own));
    expect(await statusOf(other)).toBe("running");
    expect(await statusOf(own)).toBe("stopped");
    await vi.waitFor(async () => {
      const rows = await records([own, other]);
      expect(rows).toHaveLength(2);
      expect(rows).toEqual(expect.arrayContaining([singleRecord(other, "denied"), singleRecord(own, "allowed")]));
    }, { timeout: 5_000 });
  });

  it("no ids: the empty answer carries the new count", async () => {
    expect(await store.bulkStopAgentRuns([], SESSION)).toEqual({ failedRunIds: [], stopped: 0, alreadyTerminal: 0, resuming: 0, total: 0 });
  });
});
