/**
 * cinatra#6437 — against a real database: every owner of a waiting run holds one
 * notification, a repeat writes no second one, the end of the wait clears them all,
 * and a run a schedule starts tells the co-owners it carried.
 *
 * The production host writer, the real co-owner reads, the real access check, the
 * real membership read and the real release job run; only the launch is given a seam
 * (what happens while the tick prepares) and the execution queue is a double.
 *
 * DB-gated: self-skips unless a real SUPABASE_DB_URL is provided.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { randomUUID } from "node:crypto";
import { Client } from "pg";

import { isPlaceholderDbUrl } from "@/lib/test-support/placeholder-db-url";
import type { AgentAuthPolicy } from "../auth-policy-types";
import { setRunWaitNotifier } from "../run-wait-notifier";

const seam = vi.hoisted(() => ({ onLaunch: null as (() => Promise<void>) | null, enqueued: [] as string[] }));
vi.mock("../lifecycle-coordinator", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../lifecycle-coordinator")>();
  return {
    ...actual,
    launchAgentRun: async (input: Parameters<typeof actual.launchAgentRun>[0]) => {
      await seam.onLaunch?.();
      return actual.launchAgentRun(input);
    },
  };
});
vi.mock("@/lib/agent-run-enqueue", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/agent-run-enqueue")>()),
  enqueueAgentRun: vi.fn(async ({ runId }: { runId: string }) => {
    seam.enqueued.push(runId);
  }),
}));

const TEST_SCHEMA = "cinatra_test_run_owners_told_6437";
const DB_URL = process.env.SUPABASE_DB_URL ?? "";
const HAS_DB = DB_URL !== "" && !isPlaceholderDbUrl(DB_URL);
const TAG = `t6437-${randomUUID().slice(0, 8)}`;
const ORG = `${TAG}-org`;
const [STARTER, CO_1, CO_2, LEFT] = ["starter", "co1", "co2", "left"].map((n) => `${TAG}-${n}`) as [
  string,
  string,
  string,
  string,
];
const SHARING_ON = JSON.stringify({
  runListVisibility: ["org"],
  runDataVisibility: ["org"],
  runExecuteVisibility: ["org"],
  allowRunSharing: true,
} satisfies AgentAuthPolicy);

let host: typeof import("@/lib/agent-run-wait-notifications");
let store: typeof import("../store");
let dbMod: typeof import("../db");
let c: Client;

describe.skipIf(!HAS_DB)("cinatra#6437 — every owner of a waiting run is told, on a real database", () => {
  beforeAll(async () => {
    process.env.SUPABASE_SCHEMA = TEST_SCHEMA;
    c = new Client({ connectionString: DB_URL });
    await c.connect();
    await c.query(`DROP SCHEMA IF EXISTS "${TEST_SCHEMA}" CASCADE`);
    await c.query(`CREATE SCHEMA "${TEST_SCHEMA}"`);
    const { buildCreateStoreSchemaQueries } = await import("@/lib/drizzle-store");
    const { replayStoreSchema } = await import("@/lib/test-support/store-schema-replay");
    await replayStoreSchema(c, buildCreateStoreSchemaQueries(TEST_SCHEMA), { additionalHeads: ["DO $$ "] });
    (globalThis as { __cinatraPostgresSchemaInitialized?: boolean }).__cinatraPostgresSchemaInitialized = true;

    await c.query(
      `INSERT INTO public."organization" (id, name, slug, "createdAt") VALUES ($1, $1, $1, now())`,
      [ORG],
    );
    for (const id of [STARTER, CO_1, CO_2, LEFT]) {
      await c.query(
        `INSERT INTO public."user" (id, name, email, "emailVerified", "createdAt", "updatedAt")
         VALUES ($1, $1, $2, true, now(), now())`,
        [id, `${id}@example.test`],
      );
      if (id === LEFT) continue;
      await c.query(
        `INSERT INTO public."member" (id, "organizationId", "userId", role, "createdAt")
         VALUES ($1, $2, $3, 'member', now())`,
        [`m-${id}`, ORG, id],
      );
    }
    host = await import("@/lib/agent-run-wait-notifications");
    store = await import("../store");
    dbMod = await import("../db");
  }, 90_000);

  afterAll(async () => {
    await dbMod?.agentBuilderPool?.end().catch(() => {});
    await c.query(`DELETE FROM public."member" WHERE "organizationId" = $1`, [ORG]).catch(() => {});
    await c.query(`DELETE FROM public."user" WHERE id = ANY($1)`, [[STARTER, CO_1, CO_2, LEFT]]).catch(() => {});
    await c.query(`DELETE FROM public."organization" WHERE id = $1`, [ORG]).catch(() => {});
    await c.query(`DROP SCHEMA IF EXISTS "${TEST_SCHEMA}" CASCADE`).catch(() => {});
    await c.end().catch(() => {});
    delete (globalThis as { __cinatraPostgresSchemaInitialized?: boolean }).__cinatraPostgresSchemaInitialized;
  });

  beforeEach(() => setRunWaitNotifier(host.runWaitNotifier));
  afterEach(() => {
    setRunWaitNotifier(null);
    seam.onLaunch = null;
    seam.enqueued.length = 0;
  });

  /** A run that waits at a gate it reached while running. Without the external task id the pause
   *  reads as the setup question a run asks its starter before it starts. */
  async function seedRun(runBy: string | null, templateId = `${TAG}-tpl-${randomUUID()}`) {
    const runId = `${TAG}-run-${randomUUID()}`;
    await c.query(
      `INSERT INTO "${TEST_SCHEMA}"."agent_runs" (id, template_id, org_id, status, input_params, run_by, a2a_task_id)
       VALUES ($1, $2, $3, 'pending_approval', '{}', $4, $5)`,
      [runId, templateId, ORG, runBy, `task-${runId}`],
    );
    return runId;
  }
  const addCoOwners = async (runId: string, userIds: string[]) => {
    for (const userId of userIds) await store.addRunCoOwner(runId, userId, STARTER);
  };
  const told = async (runId: string, key = `run-awaiting-human:${runId}`) =>
    (
      await c.query(
        `SELECT user_id FROM "${TEST_SCHEMA}"."notifications" WHERE dedupe_key = $1 ORDER BY user_id`,
        [key],
      )
    ).rows.map((row: { user_id: string }) => row.user_id);

  it("each owner holds one row, a repeat adds none, and the end of the wait clears them all", async () => {
    const runId = await seedRun(STARTER);
    await addCoOwners(runId, [STARTER, CO_1, CO_2, LEFT]);

    await host.runWaitNotifier.onEnterHumanWait({ runId, reason: "pending_approval" });
    await host.runWaitNotifier.onEnterHumanWait({ runId, reason: "pending_approval" });
    expect(await told(runId)).toEqual([CO_1, CO_2, STARTER].sort());

    await host.runWaitNotifier.onLeaveHumanWait({ runId });
    expect(await told(runId)).toEqual([]);
  });

  it("a run with no recorded starter tells its co-owners", async () => {
    const runId = await seedRun(null);
    await addCoOwners(runId, [CO_1]);
    await host.runWaitNotifier.onEnterHumanWait({ runId, reason: "pending_approval" });
    expect(await told(runId)).toEqual([CO_1]);
  });

  it("a run that leaves its wait while a co-owner's row is being written leaves no row behind", async () => {
    const runId = await seedRun(STARTER);
    await addCoOwners(runId, [CO_1]);
    const mover = new Client({ connectionString: DB_URL });
    await mover.connect();
    try {
      const { pid } = (await mover.query("SELECT pg_backend_pid() AS pid")).rows[0] as { pid: number };
      await mover.query("BEGIN");
      await mover.query(`UPDATE "${TEST_SCHEMA}"."agent_runs" SET status = 'running' WHERE id = $1`, [runId]);

      // The status change is not committed, so the emit still reads a waiting run.
      let finished = false;
      const entering = Promise.resolve(
        host.runWaitNotifier.onEnterHumanWait({ runId, reason: "pending_approval" }),
      ).then(() => { finished = true; });
      const waitsForTheMove = async () =>
        (await c.query(`SELECT 1 FROM pg_stat_activity WHERE $1 = ANY(pg_blocking_pids(pid))`, [pid])).rows.length > 0;
      let held = false;
      for (let i = 0; i < 400 && !finished && !(held = await waitsForTheMove()); i++) {
        await new Promise((resolve) => setTimeout(resolve, 25));
      }
      expect({ held, finished }).toEqual({ held: true, finished: false });

      await mover.query("COMMIT");
      await host.runWaitNotifier.onLeaveHumanWait({ runId });
      await entering;
      expect(await told(runId)).toEqual([]);
    } finally {
      await mover.query("ROLLBACK").catch(() => {});
      await mover.end().catch(() => {});
    }
  });

  it("a parked run that fails on the review of its output tells every owner that it failed", async () => {
    const runId = await seedRun(STARTER);
    await addCoOwners(runId, [CO_1, LEFT]);
    await c.query(
      `UPDATE "${TEST_SCHEMA}"."agent_runs" SET produced_review_park = $2 WHERE id = $1`,
      [runId, JSON.stringify({ status: "completed" })],
    );
    await host.runWaitNotifier.onEnterHumanWait({ runId, reason: "pending_approval" });
    // The review has its own notification, so no co-owner holds a row under the run's key.
    expect(await told(runId)).toEqual([STARTER]);

    // The terminal write of a rejected review, as the release makes it.
    await store.transitionRunStatus(
      runId,
      "pending_approval",
      "failed",
      { stepResults: [], producedReviewPark: null, error: "the output was not accepted" },
      { orgId: ORG, can: () => true },
    );
    expect(await told(runId)).toEqual([]);
    expect(await told(runId, `run-failed:${runId}`)).toEqual([CO_1, STARTER].sort());
  });

  /** A run that defines a recurring schedule, on an agent whose policy lets a person be added. */
  async function seedSchedule() {
    const templateId = `${TAG}-tpl-${randomUUID()}`;
    await c.query(
      `INSERT INTO "${TEST_SCHEMA}"."agent_templates" (id, name, package_name, source_nl, compiled_plan, input_schema, approval_policy, org_id, owner_level, owner_id, agent_auth_policy)
       VALUES ($1, $1, $1, '', '[]', '{}', '{}', $2, 'organization', $2, $3)`,
      [templateId, ORG, SHARING_ON],
    );
    await c.query(
      `INSERT INTO "${TEST_SCHEMA}"."extension_access_policy" (resource_kind, resource_id, policy)
       VALUES ('agent_template', $1, $2)`,
      [templateId, SHARING_ON],
    );
    const runId = await seedRun(STARTER, templateId);
    const { createOrUpdateRunTrigger } = await import("../trigger-store");
    await createOrUpdateRunTrigger({
      runId,
      triggerType: "recurring",
      cronExpression: "0 9 * * MON",
      timezone: "UTC",
      enabled: true,
      jobSchedulerId: `trigger-release-${runId}`,
    });
    return runId;
  }
  /** The real release job; answers the run it started. */
  async function fire(definingRunId: string) {
    const { runAgentRunTriggerReleaseJob } = await import("../trigger-release-job");
    await runAgentRunTriggerReleaseJob({ runId: definingRunId }, `job-${randomUUID()}`);
    expect(seam.enqueued).toHaveLength(1);
    return seam.enqueued[0]!;
  }

  it("a scheduled run carries the defining run's co-owners, and they are told about it", async () => {
    const definingRunId = await seedSchedule();
    await addCoOwners(definingRunId, [CO_1, LEFT]);

    const newRunId = await fire(definingRunId);

    expect((await store.readRunCoOwners(newRunId)).map((row) => row.userId)).toEqual([CO_1]);
    await c.query(
      `UPDATE "${TEST_SCHEMA}"."agent_runs" SET status = 'pending_approval', a2a_task_id = $2 WHERE id = $1`,
      [newRunId, `task-${newRunId}`],
    );
    await host.runWaitNotifier.onEnterHumanWait({ runId: newRunId, reason: "pending_approval" });
    expect(await told(newRunId)).toEqual([CO_1, STARTER].sort());
  });

  it("a co-owner removed while the schedule's tick prepares the new run gets no right on it", async () => {
    const definingRunId = await seedSchedule();
    await addCoOwners(definingRunId, [CO_1, CO_2]);
    seam.onLaunch = () => store.removeRunCoOwner(definingRunId, CO_1);

    const newRunId = await fire(definingRunId);

    expect((await store.readRunCoOwners(newRunId)).map((row) => row.userId)).toEqual([CO_2]);
  });
});
