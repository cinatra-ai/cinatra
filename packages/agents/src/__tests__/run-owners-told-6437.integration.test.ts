/**
 * cinatra#6437 — against a real database: every owner of a waiting run holds one
 * notification, a repeat writes no second one, the end of the wait clears them all,
 * and a run a schedule starts tells the co-owners it carried.
 *
 * The production host writer, the real co-owner reads, the real access check, the
 * real membership read and the real release job run; the execution queue is a double.
 *
 * DB-gated: self-skips unless a real SUPABASE_DB_URL is provided.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { randomUUID } from "node:crypto";
import { Client } from "pg";

import { isPlaceholderDbUrl } from "@/lib/test-support/placeholder-db-url";
import type { AgentAuthPolicy } from "../auth-policy-types";
import { setRunWaitNotifier } from "../run-wait-notifier";

const seam = vi.hoisted(() => ({ enqueued: [] as string[] }));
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
const [STARTER, CO_1, CO_2, THIRD, LEFT] = ["starter", "co1", "co2", "third", "left"].map((n) => `${TAG}-${n}`) as [
  string,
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
    for (const id of [STARTER, CO_1, CO_2, THIRD, LEFT]) {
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
    await c.query(`DELETE FROM public."user" WHERE id = ANY($1)`, [[STARTER, CO_1, CO_2, THIRD, LEFT]]).catch(() => {});
    await c.query(`DELETE FROM public."organization" WHERE id = $1`, [ORG]).catch(() => {});
    await c.query(`DROP SCHEMA IF EXISTS "${TEST_SCHEMA}" CASCADE`).catch(() => {});
    await c.end().catch(() => {});
    delete (globalThis as { __cinatraPostgresSchemaInitialized?: boolean }).__cinatraPostgresSchemaInitialized;
  });

  beforeEach(() => setRunWaitNotifier(host.runWaitNotifier));
  afterEach(() => {
    setRunWaitNotifier(null);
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
  /** As an add by hand leaves it: on the shared table and on the run's own list. */
  const addCoOwners = async (runId: string, userIds: string[]) => {
    for (const userId of userIds) {
      await c.query(
        `INSERT INTO "${TEST_SCHEMA}"."extension_co_owners" (resource_kind, resource_id, user_id, granted_by)
         VALUES ('agent_run', $1, $2, $3)`,
        [runId, userId, STARTER],
      );
      await store.addRunCoOwner(runId, userId, STARTER);
    }
  };
  /** The person's right on the run, in both places. */
  const rightsOn = async (runId: string) => ({
    shared: (
      await c.query(
        `SELECT user_id FROM "${TEST_SCHEMA}"."extension_co_owners"
          WHERE resource_kind = 'agent_run' AND resource_id = $1 ORDER BY user_id`,
        [runId],
      )
    ).rows.map((row: { user_id: string }) => row.user_id),
    own: (await store.readRunCoOwners(runId)).map((row) => row.userId).sort(),
  });
  /**
   * Run `work` while another transaction has made `change` and not committed it. The
   * work must come to a stop at that change; then the change is committed.
   */
  async function whileUncommitted(
    change: string,
    values: unknown[],
    work: () => Promise<void>,
    { beforeCommit, afterCommit }: { beforeCommit?: [string, unknown[]]; afterCommit?: () => Promise<void> } = {},
  ) {
    const mover = new Client({ connectionString: DB_URL });
    await mover.connect();
    try {
      const { pid } = (await mover.query("SELECT pg_backend_pid() AS pid")).rows[0] as { pid: number };
      await mover.query("BEGIN");
      await mover.query(change, values);
      let finished = false;
      const working = work().finally(() => { finished = true; });
      working.catch(() => {});
      const waitsForTheChange = async () =>
        (await c.query(`SELECT 1 FROM pg_stat_activity WHERE $1 = ANY(pg_blocking_pids(pid))`, [pid])).rows.length > 0;
      let held = false;
      for (let i = 0; i < 400 && !finished && !(held = await waitsForTheChange()); i++) {
        await new Promise((resolve) => setTimeout(resolve, 25));
      }
      expect({ held, finished }).toEqual({ held: true, finished: false });
      if (beforeCommit) await mover.query(...beforeCommit);
      await mover.query("COMMIT");
      await afterCommit?.();
      await working;
    } finally {
      await mover.query("ROLLBACK").catch(() => {});
      await mover.end().catch(() => {});
    }
  }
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

  it.each([
    ["the starter's", STARTER, []],
    ["a co-owner's", null, [CO_1]],
  ])("a run that leaves its wait while %s row is being written leaves no row behind", async (_who, runBy, coOwners) => {
    const runId = await seedRun(runBy);
    await addCoOwners(runId, coOwners);
    // Until the status change is committed, the emit still reads a waiting run.
    await whileUncommitted(
      `UPDATE "${TEST_SCHEMA}"."agent_runs" SET status = 'running' WHERE id = $1`,
      [runId],
      async () => host.runWaitNotifier.onEnterHumanWait({ runId, reason: "pending_approval" }),
      { afterCommit: async () => host.runWaitNotifier.onLeaveHumanWait({ runId }) },
    );
    expect(await told(runId)).toEqual([]);
  });

  /** A running run that parks on the review of its output, through the real transition. */
  async function parkOnOutput(reviewTaskId: string) {
    const runId = await seedRun(STARTER);
    await addCoOwners(runId, [CO_1, LEFT]);
    await c.query(`UPDATE "${TEST_SCHEMA}"."agent_runs" SET status = 'running' WHERE id = $1`, [runId]);
    const { emitArtifactReviewGate } = await import("../artifact-review-gate-store");
    await emitArtifactReviewGate({
      runId,
      orgId: ORG,
      reviewTaskId,
      targets: [{ artifactId: `art-${randomUUID()}`, representationRevisionId: `rev-${randomUUID()}` }],
    });
    if (reviewTaskId.startsWith("auto-review:")) {
      const { dispatchAutoGateOpen } = await import("../run-wait-notifier");
      await dispatchAutoGateOpen({ runId, reviewTaskId });
    }
    await store.transitionRunStatus(
      runId,
      "running",
      "pending_approval",
      { stepResults: [], producedReviewPark: JSON.stringify({ status: "completed" }) },
      { orgId: ORG, can: () => true },
    );
    return runId;
  }
  /** Every notification about the run, whatever its key. */
  const everyRowAbout = async (runId: string) =>
    (
      await c.query(
        `SELECT user_id FROM "${TEST_SCHEMA}"."notifications" WHERE strpos(dedupe_key, $1) > 0 ORDER BY user_id`,
        [runId],
      )
    ).rows.map((row: { user_id: string }) => row.user_id);

  it("the review of what a run produced tells the starter and the co-owner once each", async () => {
    const reviewTaskId = `auto-review:evt-${randomUUID()}`;
    const runId = await parkOnOutput(reviewTaskId);
    expect(await everyRowAbout(runId)).toEqual([CO_1, STARTER].sort());
    expect(await told(runId, `run-awaiting-human:auto:${runId}:${reviewTaskId}`)).toEqual([CO_1, STARTER].sort());
  });

  it("output that waits on a review step the flow declared tells them once each too, under the run's key", async () => {
    // That step opens with no notification of its own.
    const runId = await parkOnOutput(`wayflow-${randomUUID()}`);
    expect(await everyRowAbout(runId)).toEqual([CO_1, STARTER].sort());
    expect(await told(runId)).toEqual([CO_1, STARTER].sort());
  });

  it("a parked run that fails on the review of its output tells every owner that it failed", async () => {
    const runId = await parkOnOutput(`auto-review:evt-${randomUUID()}`);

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

    expect(await rightsOn(newRunId)).toEqual({ shared: [CO_1], own: [CO_1] });
    await c.query(
      `UPDATE "${TEST_SCHEMA}"."agent_runs" SET status = 'pending_approval', a2a_task_id = $2 WHERE id = $1`,
      [newRunId, `task-${newRunId}`],
    );
    await host.runWaitNotifier.onEnterHumanWait({ runId: newRunId, reason: "pending_approval" });
    expect(await told(newRunId)).toEqual([CO_1, STARTER].sort());
  });

  it("a co-owner whose removal reached only one of the two places is not carried", async () => {
    const definingRunId = await seedSchedule();
    await addCoOwners(definingRunId, [CO_1, CO_2, THIRD]);
    // The removal by hand, whose copy to the run's own list failed; and the reverse.
    await c.query(`DELETE FROM "${TEST_SCHEMA}"."extension_co_owners" WHERE resource_id = $1 AND user_id = $2`, [definingRunId, CO_1]);
    await store.removeRunCoOwner(definingRunId, THIRD);

    expect(await rightsOn(await fire(definingRunId))).toEqual({ shared: [CO_2], own: [CO_2] });
  });

  const ofRun = (table: string) => `"${TEST_SCHEMA}"."${table}"`;
  it.each([
    [
      "the person is removed",
      `DELETE FROM ${ofRun("extension_co_owners")} WHERE resource_id = $1 AND user_id = '${CO_1}'`,
      [CO_2],
    ],
    [
      "the person leaves the organization",
      `DELETE FROM public."member" WHERE "userId" = '${CO_1}' AND $1::text IS NOT NULL`,
      [CO_2],
    ],
    [
      "sharing is switched off for the agent",
      `UPDATE ${ofRun("extension_access_policy")} SET policy = policy || '{"allowRunSharing": false}'
        WHERE resource_kind = 'agent_template' AND resource_id = (SELECT template_id FROM ${ofRun("agent_runs")} WHERE id = $1)`,
      [],
    ],
    [
      "sharing is switched off for the defining run",
      `UPDATE ${ofRun("extension_access_policy")} SET policy = policy || '{"allowRunSharing": false}'
        WHERE resource_kind = 'agent_run' AND resource_id = $1`,
      [],
    ],
  ])("no right is written when %s between the reading and the write", async (_what, change, carried) => {
    const definingRunId = await seedSchedule();
    await addCoOwners(definingRunId, [CO_1, CO_2]);
    await c.query(
      `INSERT INTO ${ofRun("extension_access_policy")} (resource_kind, resource_id, policy) VALUES ('agent_run', $1, $2)`,
      [definingRunId, SHARING_ON],
    );
    let newRunId = "";
    try {
      // The readings see the state before the change; the write comes to a stop at it.
      await whileUncommitted(change, [definingRunId], async () => { newRunId = await fire(definingRunId); });
    } finally {
      await c.query(
        `INSERT INTO public."member" (id, "organizationId", "userId", role, "createdAt")
         VALUES ($1, $2, $3, 'member', now()) ON CONFLICT DO NOTHING`,
        [`m-${CO_1}`, ORG, CO_1],
      );
    }
    expect(await rightsOn(newRunId)).toEqual({ shared: carried, own: carried });
  });

  it("a deletion of the person's account and the grant take turns, and neither is broken off", async () => {
    const definingRunId = await seedSchedule();
    await addCoOwners(definingRunId, [CO_1, CO_2]);
    let newRunId = "";
    // As the deletion goes: the account's row first, then the rows that hang on it.
    await whileUncommitted(
      `SELECT id FROM public."user" WHERE id = $1 FOR UPDATE`,
      [CO_1],
      async () => { newRunId = await fire(definingRunId); },
      { beforeCommit: [`DELETE FROM ${ofRun("extension_co_owners")} WHERE user_id = $1`, [CO_1]] },
    );
    expect(await rightsOn(newRunId)).toEqual({ shared: [CO_2], own: [CO_2] });
  });

  it("two runs that carry from one defining run at the same time both get every co-owner", async () => {
    const definingRunId = await seedSchedule();
    await addCoOwners(definingRunId, [CO_1, CO_2, THIRD]);
    const { carryCoOwnersToRun } = await import("../run-co-owners-store");
    const newRuns = await Promise.all(Array.from({ length: 6 }, () => seedRun(STARTER)));
    await Promise.all(newRuns.map((runId) => carryCoOwnersToRun(definingRunId, runId)));
    const everyone = [CO_1, CO_2, THIRD].sort();
    for (const runId of newRuns) expect(await rightsOn(runId)).toEqual({ shared: everyone, own: everyone });
  });
});
